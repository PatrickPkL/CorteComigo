/* ============================================================
   Corte Comigo – db.js  (PRD v2 · Seção 5 / Seção 7)
   Persistência cuja FONTE DE VERDADE é o PostgreSQL.

   [SEGURANÇA] Dados sensíveis (email/telefone) são descriptografados no boot
   e ficam em memória. Em caso de memory dump, PII pode vazar.
   Mitigação futura: descriptografar sob demanda (lazy) no getter.

   Estratégia "espelho PG->memória":
     - init() carrega todas as tabelas do PostgreSQL para a memória
       (formato compatível com api.js/auth.js), descriptografando
       dados sensíveis.
     - A lógica de negócio continua SÍNCRONA lendo de _d().
     - Em cada salvar() as coleções alteradas são sincronizadas de
       volta ao PostgreSQL (upsert + delete) via fila assíncrona
       (motor em backend/sync.js).

   Contrato com o motor de sync:
     - snapshotParaSync(colecao): compara memória x _orig (Map por PK,
       comparação campo a campo — sem stringify da coleção inteira),
       devolve linhas JÁ CLONADAS para gravação.
     - confirmarSync(colecao, rev, upsert, removed): avança _orig
       SOMENTE para o que foi commitado. Alteração feita durante o
       await da escrita continua diferente do _orig e é pega na
       próxima passada (nunca se perde).
     - flush()/statusSync(): delegam para sync.js.

   Mantém a API pública original: _d / salvar / proximoId / reset /
   helpers de data / criptografar / descriptografar.
   ============================================================ */

window.DB = (function () {
  'use strict';

  const crypto = require('crypto');
  const { asAdmin } = require('./pool');
  const crypt = require('./crypt');
  const pg_map = require('./pg_map');
  const Sync = require('./sync');

  const DB_VERSION = 7;
  const YIELD_A_CADA = 2000;  // linhas entre cada pausa (setImmediate) no diff

  var _loaded = false;
  var db = null;              // working copy (memória)
  var _orig = {};             // snapshot por coleção: Map pk -> linha clonada (o que está no PG)
  var _versoes = {};          // versão por coleção (invalida índices de memória)
  var _rev = 0;               // revisão global: sobe a cada salvar() (invalida caches)
  var _revDados = 0;          // sobe só quando coleções de dados público mudam (cache público)
  var _sujas = new Set();     // coleções com alteração local ainda não confirmada no PG
  var _sujaRev = {};          // coleção -> rev do salvar() mais recente

  /* Coleções "voláteis" (sessões, códigos, logs...) não invalidam o cache
     das leituras públicas. Antes qualquer DB.salvar() (até login/auditoria)
     limpava o cache inteiro do catálogo/salão. */
  const VOLATEIS = new Set([
    'sessions', 'sms_codes', 'magic_tokens', 'superadmin_sessions',
    'audit_log', 'notifications', 'tickets', 'reports', 'reembolsos',
    'referral_visits', 'referral_attributions', 'referral_commissions'
  ]);

  /* Recarga de configuração direto do PostgreSQL (sem reiniciar) */
  var _recarregandoConfig = null;
  var _configStatus = {
    ultimaEm: null,
    ultimaOkEm: null,
    ultimoErroEm: null,
    ultimoErro: null,
    alteracoes: null,
    pulou: false
  };

  /* ---------------- helpers de data (hora local, mata DT-11) ---------------- */

  function pad2(n) { return String(n).padStart(2, '0'); }

  function hojeISO() {
    const d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function agoraMinutos() {
    const d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  }

  function addDiasISO(n, base) {
    const d = base ? parseISO(base) : new Date();
    d.setDate(d.getDate() + n);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function parseISO(iso) {
    const [y, m, d] = String(iso).split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  function diaSemana(iso) { return parseISO(iso).getDay(); }

  function hhmmToMin(hhmm) {
    if (!hhmm) return null;
    const [h, m] = String(hhmm).split(':').map(Number);
    return h * 60 + m;
  }

  function minToHHMM(t) { return pad2(Math.floor(t / 60)) + ':' + pad2(t % 60); }

  function fmtDataBR(iso) {
    if (!iso) return '';
    const [y, m, d] = String(iso).split('-');
    return d + '/' + m + '/' + y;
  }

  function fmtBRL(v) {
    return 'R$ ' + Number(v || 0).toFixed(2).replace('.', ',');
  }

  function iniciais(nome) {
    return (nome || '?').trim().split(/\s+/).slice(0, 2)
      .map(p => p[0].toUpperCase()).join('');
  }

  /* ---------------- criptografia ---------------- */

  function criptografar(texto) { return crypt.criptografar(texto); }
  function descriptografar(texto) { return crypt.descriptografar(texto); }

  /* ---------------- estado ---------------- */

  function nextId() {
    // ids agora são UUID (colunas UUID no PostgreSQL)
    return crypto.randomUUID();
  }

  function _deep(v) { return JSON.parse(JSON.stringify(v)); }

  /* salvar() sem argumento continua marcando TODAS as coleções (seguro para
     chamadas antigas). salvar('appointments') / salvar(['appointments','clients'])
     marca só as coleções alteradas: o sync deixa de varrer as 31 tabelas a
     cada escrita e o cache público só é invalidado quando dados públicos
     realmente mudam. */
  function salvar(colecaoOuLista) {
    if (!_loaded) return;
    _rev++;
    let tocouDados = false;
    if (typeof colecaoOuLista === 'string' || Array.isArray(colecaoOuLista)) {
      const lista = Array.isArray(colecaoOuLista) ? colecaoOuLista : [colecaoOuLista];
      for (const col of lista) {
        if (!col || !pg_map.BY_COLECAO[col] || !pg_map.BY_COLECAO[col].tabela) continue;
        _sujas.add(col);
        _sujaRev[col] = _rev;
        if (!VOLATEIS.has(col)) tocouDados = true;
      }
    } else {
      for (const m of pg_map.MAP) {
        _sujas.add(m.colecao);
        _sujaRev[m.colecao] = _rev;
      }
      tocouDados = true;
    }
    if (tocouDados) _revDados++;
    Sync.notify();
  }

  function _keyOf(m, row) {
    return _pkCols(m.pk).map(c => String(row[c] == null ? '' : row[c])).join('|');
  }

  function _pkCols(pk) {
    return Array.isArray(pk) ? pk : [pk];
  }

  /* Comparação barata de campos: primitivos por ===; objetos (jsonb,
     array) caem para JSON só NAQUELE campo — nunca na linha/coleção toda. */
  function _campoIgual(x, y) {
    if (x === y) return true;
    if (x == null || y == null) return x == null && y == null;
    if (typeof x !== 'object' && typeof y !== 'object') return x === y;
    try { return JSON.stringify(x) === JSON.stringify(y); } catch (e) { return false; }
  }

  function _linhasIguais(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    for (const k in a) { if (!_campoIgual(a[k], b[k])) return false; }
    for (const k in b) { if (!(k in a) && b[k] != null) return false; }
    return true;
  }

  /* ---------------- contrato com o motor de sync ---------------- */

  /* Tira o snapshot do que precisa ser gravado, JÁ CLONADO. O diff é feito
     contra o Map de _orig (o que está no PG) com comparação campo a campo.
     Cede o event loop a cada YIELD_A_CADA linhas para não travar o site. */
  async function snapshotParaSync(colecao) {
    if (!_loaded) return null;
    const m = pg_map.BY_COLECAO[colecao];
    if (!m || !m.tabela) return null;
    /* rev do INÍCIO do snapshot: se algo mudar durante os yields, a marca
       de suja continua com rev maior e a próxima passada pega a mudança. */
    const revSnapshot = _rev;
    const cur = (db && db[colecao]) || [];
    const origMap = _orig[colecao] || new Map();
    const vistos = new Set();
    const upsert = [];
    let desdeYield = 0;

    for (let i = 0; i < cur.length; i++) {
      const r = cur[i];
      const k = _keyOf(m, r);
      vistos.add(k);
      const orig = origMap.get(k);
      if (orig === undefined || !_linhasIguais(orig, r)) upsert.push(_deep(r));
      if (++desdeYield >= YIELD_A_CADA) {
        desdeYield = 0;
        await new Promise(res => setImmediate(res));
      }
    }

    const removed = [];
    for (const [k, orig] of origMap) {
      if (!vistos.has(k)) removed.push(orig);
    }
    if (!upsert.length && !removed.length) return null;
    return { rev: revSnapshot, upsert, removed };
  }

  /* Avança _orig SOMENTE para o que foi commitado (as linhas clonadas que
     foram enviadas ao PG). Nunca usa o estado atual da memória aqui. */
  function confirmarSync(colecao, rev, upsert, removed) {
    const m = pg_map.BY_COLECAO[colecao];
    if (!m) return;
    let map = _orig[colecao];
    if (!map) { map = new Map(); _orig[colecao] = map; }
    for (const r of (upsert || [])) map.set(_keyOf(m, r), r);
    for (const r of (removed || [])) map.delete(_keyOf(m, r));
    _versoes[colecao] = (_versoes[colecao] || 0) + 1;
    /* Limpa a marca de "suja" somente se nenhum salvar() dessa coleção
       aconteceu depois do snapshot (rev mais novo continua pendente). */
    if (_sujaRev[colecao] != null && _sujaRev[colecao] <= rev) {
      _sujas.delete(colecao);
      delete _sujaRev[colecao];
    }
  }

  function colecoesSujas() {
    if (!_sujas.size) return [];
    const out = [];
    for (const m of pg_map.MAP) if (_sujas.has(m.colecao)) out.push(m.colecao);
    return out;
  }

  /* Usado quando o snapshot não encontrou diferenças (salvar sem mudança
     real). Só limpa se nenhum salvar() mais novo tocou a coleção. */
  function limparSuja(colecao, revLimite) {
    if (_sujaRev[colecao] == null) { _sujas.delete(colecao); return; }
    if (revLimite == null || _sujaRev[colecao] <= revLimite) {
      _sujas.delete(colecao);
      delete _sujaRev[colecao];
    }
  }

  /* ---------------- recarga de configuração a partir do PostgreSQL ----------------
     Permite alterar direto no banco (hPanel/SQL) sem reiniciar o site:
       - platform_settings e plans: recarregados inteiros;
       - users: apenas free_access, discount_percent e discount_updated_at.
     Antes de aplicar, espera o sync drenar e aborta se a memória mudou
     durante a leitura (rev diferente) — nunca sobrescreve escrita pendente. */

  const CONFIG_COLECOES = ['platform_settings', 'plans'];
  const USERS_CONFIG_COLS = ['free_access', 'discount_percent', 'discount_updated_at'];

  function _normalizarConfigUser(r) {
    return {
      free_access: r.free_access ? 1 : 0,
      discount_percent: r.discount_percent == null ? 0 : Number(r.discount_percent),
      discount_updated_at: pg_map.toMemDate(r.discount_updated_at, 'iso')
    };
  }

  function _syncOcioso() {
    try {
      const st = Sync.status();
      return !st.emAndamento && !st.filaPendente && !(st.colecoesComErro && st.colecoesComErro.length);
    } catch (e) { return false; }
  }

  function _aplicarColecaoConfig(colecao, rowsPg) {
    const m = pg_map.BY_COLECAO[colecao];
    if (!m) return 0;
    const novas = rowsPg.map(r => m.toMem(r));
    const antes = db[colecao] || [];
    const mapAntes = new Map();
    for (const r of antes) mapAntes.set(_keyOf(m, r), r);
    const mapNovas = new Map();
    for (const r of novas) mapNovas.set(_keyOf(m, r), r);

    let alteracoes = 0;
    for (const [k, r] of mapNovas) {
      const a = mapAntes.get(k);
      if (!a || !_linhasIguais(a, r)) alteracoes++;
    }
    for (const k of mapAntes.keys()) if (!mapNovas.has(k)) alteracoes++;

    db[colecao] = novas;
    const orig = new Map();
    for (const r of novas) orig.set(_keyOf(m, r), _deep(r));
    _orig[colecao] = orig;
    return alteracoes;
  }

  function _aplicarUsersConfig(rowsPg) {
    const m = pg_map.BY_COLECAO.users;
    const porId = new Map();
    for (const r of rowsPg) porId.set(String(r.id), r);
    const atuais = db.users || [];
    const orig = _orig.users || new Map();
    let alteracoes = 0;

    for (const u of atuais) {
      const r = porId.get(String(u.id));
      if (!r) continue; /* linha criada/removida direto no banco: não mexe aqui */
      const origRow = orig.get(_keyOf(m, u));
      if (!origRow) continue;
      const novos = _normalizarConfigUser(r);
      for (const c of USERS_CONFIG_COLS) {
        /* Só aplica se a memória está igual ao _orig (sem alteração local
           pendente naquele campo). */
        if (!_campoIgual(u[c], origRow[c])) continue;
        if (!_campoIgual(u[c], novos[c])) {
          u[c] = novos[c];
          origRow[c] = novos[c];
          alteracoes++;
        }
      }
    }
    return alteracoes;
  }

  async function _executarRecargaConfig() {
    _configStatus.ultimaEm = new Date().toISOString();
    _configStatus.pulou = false;
    try {
      /* Barreira: espera o sync drenar e confirma que nada mudou na memória
         durante o flush. Se mudou, repete (até 3 tentativas). Em operação
         normal (sync ocioso) nem chama flush(), evitando varredura extra. */
      let revAlvo = 0;
      for (let tentativa = 0; tentativa < 3; tentativa++) {
        revAlvo = _rev;
        if (!_syncOcioso()) {
          const fl = await Sync.flush({ timeoutMs: 5000 });
          const errosRelevantes = ((fl && fl.erros) || []).filter(e =>
            e && (e.colecao === 'users' || CONFIG_COLECOES.indexOf(e.colecao) >= 0));
          if (!fl || (fl.ok === false && (fl.timeout || errosRelevantes.length))) {
            const detalhe = fl && fl.timeout
              ? 'timeout aguardando sync'
              : 'sync com erro em configuração: ' + JSON.stringify(errosRelevantes);
            throw new Error(detalhe);
          }
        }
        if (_rev === revAlvo) break;
        if (tentativa === 2) {
          _configStatus.pulou = true;
          _configStatus.ultimaOkEm = new Date().toISOString();
          _configStatus.alteracoes = 0;
          return { ok: true, pulou: true, alteracoes: 0, motivo: 'escritas em andamento; recarga adiada' };
        }
      }

      const lidos = await asAdmin(async (trx) => {
        const out = {};
        for (const col of CONFIG_COLECOES) {
          const m = pg_map.BY_COLECAO[col];
          out[col] = await trx(m.tabela).select('*');
        }
        out.users = await trx('users').select('id').select(USERS_CONFIG_COLS);
        return out;
      });

      if (_rev !== revAlvo) {
        _configStatus.pulou = true;
        _configStatus.ultimaOkEm = new Date().toISOString();
        _configStatus.alteracoes = 0;
        return { ok: true, pulou: true, alteracoes: 0, motivo: 'escrita em andamento; recarga adiada' };
      }

      /* Aplicação síncrona (sem await): nenhuma requisição altera a memória
         no meio do swap. */
      const porColecao = {};
      let total = 0;
      for (const col of CONFIG_COLECOES) {
        porColecao[col] = _aplicarColecaoConfig(col, lidos[col]);
        total += porColecao[col];
      }
      porColecao.users = _aplicarUsersConfig(lidos.users);
      total += porColecao.users;

      if (total > 0) {
        _rev++;
        _revDados++;
        for (const col of CONFIG_COLECOES.concat(['users'])) {
          if (porColecao[col] > 0) _versoes[col] = (_versoes[col] || 0) + 1;
        }
      }

      _configStatus.ultimaOkEm = new Date().toISOString();
      _configStatus.ultimoErroEm = null;
      _configStatus.ultimoErro = null;
      _configStatus.alteracoes = total;
      return { ok: true, alteracoes: total, porColecao, rev: _rev };
    } catch (e) {
      const msg = (e && (e.message || e.code)) || String(e);
      _configStatus.ultimoErroEm = new Date().toISOString();
      _configStatus.ultimoErro = msg;
      return { ok: false, erro: msg };
    }
  }

  /* Single-flight: chamadas simultâneas (job + endpoint) compartilham a
     mesma execução. Nunca lança: devolve { ok, alteracoes, ... } ou { ok:false, erro }. */
  function recarregarConfig() {
    if (!_loaded) return Promise.resolve({ ok: false, erro: 'espelho ainda não carregado' });
    if (_recarregandoConfig) return _recarregandoConfig;
    _recarregandoConfig = _executarRecargaConfig().finally(() => { _recarregandoConfig = null; });
    return _recarregandoConfig;
  }

  function statusConfig() {
    return {
      emAndamento: !!_recarregandoConfig,
      ultimaEm: _configStatus.ultimaEm,
      ultimaOkEm: _configStatus.ultimaOkEm,
      ultimoErroEm: _configStatus.ultimoErroEm,
      ultimoErro: _configStatus.ultimoErro,
      alteracoes: _configStatus.alteracoes,
      pulou: _configStatus.pulou
    };
  }

  /* ---------------- carga do PostgreSQL ---------------- */

  async function init() {
    if (_loaded) return;
    const tInicio = Date.now();
    const obj = { v: DB_VERSION, meta: { seq: 2000 } };
    pg_map.BY_COLECAO.favorites = null;

    /* Carga em paralelo: antes cada tabela abria a própria transação
       (BEGIN/SET ROLE/SELECT/COMMIT) — 31 tabelas = dezenas de idas ao
       banco antes de o site abrir. Agora cada trabalhador abre UMA
       transação e lê várias tabelas nela, com 8 trabalhadores em paralelo:
       o boot remoto cai de ~8s para poucos segundos. */
    const fila = pg_map.MAP.slice();
    const _nConc = parseInt(process.env.CC_BOOT_CONCURRENCY, 10);
    const CONCORRENCIA = Number.isFinite(_nConc) ? Math.max(1, Math.min(16, _nConc)) : 8;
    async function trabalhador() {
      await asAdmin(async (trx) => {
        while (fila.length) {
          const m = fila.shift();
          const rows = await trx(m.tabela).select('*');
          obj[m.colecao] = rows.map(r => m.toMem(r));
        }
      });
    }
    await Promise.all(Array.from(
      { length: Math.min(CONCORRENCIA, fila.length) }, trabalhador));

    // coleções presentes no modelo antigo mas sem tabela própria
    obj.favorites = [];
    obj.sessions = obj.sessions || [];
    obj.sms_codes = obj.sms_codes || [];

    // normaliza coleções ausentes (seed vazio)
    pg_map.MAP.forEach(m => { obj[m.colecao] = obj[m.colecao] || []; });

    db = obj;
    _orig = {};
    pg_map.MAP.forEach(m => {
      const map = new Map();
      for (const r of db[m.colecao]) map.set(_keyOf(m, r), _deep(r));
      _orig[m.colecao] = map;
    });
    _orig.favorites = new Map();

    _loaded = true;
    Sync.reset();
    console.log('[db] carga ' + (Date.now() - tInicio) + 'ms (' + pg_map.MAP.length + ' tabelas)');

    /* Purga de sessões/códigos expirados NÃO segura o boot: são DELETEs que
       não influenciam o app (a expiração já é checada em memória). Antes,
       essas idas ao banco entravam no caminho crítico do "abrir o site". */
    purgePersistidos().catch(e => console.error('[db][purge]', e && (e.message || e)));
  }

  async function purgePersistidos() {
    const now = new Date();
    await asAdmin(async trx => {
      await trx('sessions').where('expires_at', '<=', now).del();
      await trx('sms_codes').where('used', true).orWhere('expires_at', '<=', now).del();
      await trx('magic_tokens').where('used', true).orWhere('expires_at', '<=', now).del();
      await trx('superadmin_sessions').where('expires_at', '<=', now).del();
    });
  }

  /* reset: esvazia tudo (dev/tests) */
  async function reset() {
    if (!_loaded) { await init(); }
    /* drena o sync antes de truncar para não haver escrita concorrente */
    try { await Sync.flush({ timeoutMs: 15000 }); } catch (e) { /* best effort */ }
    await asAdmin(async trx => {
      const tabelas = [
        'reembolsos',
        'relatorios_diarios',
        'blocked_clients', 'reports', 'superadmin_sessions', 'audit_log', 'tickets', 'gallery_images', 'reviews',
        'notifications', 'magic_tokens', 'sms_codes', 'sessions', 'appointment_services',
        'appointments', 'payments', 'subscriptions', 'plans', 'clients',
        'schedule_exceptions', 'working_hours', 'professional_services', 'professionals',
        'services', 'barbershops', 'users'
      ];
      for (const t of tabelas) await trx.raw(`TRUNCATE TABLE "${t}" CASCADE;`);
    });
    db = { v: DB_VERSION, meta: { seq: 1 } };
    pg_map.MAP.forEach(m => { db[m.colecao] = []; });
    db.favorites = [];
    _orig = {};
    pg_map.MAP.forEach(m => { _orig[m.colecao] = new Map(); });
    _orig.favorites = new Map();
    _versoes = {};
    _sujas = new Set();
    _sujaRev = {};
    Sync.reset();
  }

  /* ---------------- API pública ---------------- */

  return {
    init,
    _d: () => db,
    salvar,
    proximoId: nextId,
    reset,
    versao: colecao => (_versoes[colecao] || 0),
    rev: () => _rev,
    revDados: () => _revDados,
    colecoesSujas,
    limparSuja,
    estaCarregado: () => _loaded,

    /* write-through / shutdown / observabilidade */
    flush: (opts) => Sync.flush(opts),
    statusSync: () => Sync.status(),

    /* recarga de configuração direto do PostgreSQL (plans,
       platform_settings e free_access/desconto de users) */
    recarregarConfig,
    statusConfig,

    /* contrato interno com backend/sync.js */
    snapshotParaSync,
    confirmarSync,

    // datas/horas
    hojeISO, addDiasISO, parseISO, diaSemana, agoraMinutos,
    hhmmToMin, minToHHMM, pad2,
    fmtDataBR, fmtBRL, iniciais,

    // criptografia
    criptografar, descriptografar
  };
})();
