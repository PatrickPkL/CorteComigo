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

  /* ---- A6: _scheduleSync — debounce 150 ms / teto 400 ms ---- */
  var _timerSyncDebounce = null;
  var _tempoPrimeiroSalvar = 0;
  var _syncAgendado = false;

  /* ---- A6: WeakMap por linha — último JSON stringificado (1 stringify por linha alterada) ---- */
  var _ultimoJsonPorLinha = new WeakMap();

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

  /* Retorna o JSON stringificado da linha, cacheado no WeakMap.
     Uma mesma linha (mesmo objeto) é stringificada apenas 1 vez. */
  function _jsonDaLinha(r) {
    let json = _ultimoJsonPorLinha.get(r);
    if (json === undefined) {
      json = JSON.stringify(r);
      _ultimoJsonPorLinha.set(r, json);
    }
    return json;
  }

  function salvar() {
    if (!_loaded) return;
    _rev++;
    _scheduleSync();
  }

  /* Agenda uma passada de sync com debounce de 150 ms e teto de 400 ms.
     Vários salvar() em burst disparam uma única passada; se houver
     salvar() contínuos além de 400 ms, a passada é forçada no teto. */
  function _scheduleSync() {
    const agora = Date.now();
    if (_tempoPrimeiroSalvar === 0) _tempoPrimeiroSalvar = agora;

    if (_timerSyncDebounce) clearTimeout(_timerSyncDebounce);

    /* Teto: se já passou do teto desde o primeiro salvar, dispara já. */
    if (agora - _tempoPrimeiroSalvar >= 400) {
      _tempoPrimeiroSalvar = 0;
      _syncAgendado = false;
      Sync.notify();
      return;
    }

    /* Debounce: agenda para daqui a 150 ms. */
    if (!_syncAgendado) {
      _syncAgendado = true;
      _timerSyncDebounce = setTimeout(function () {
        _timerSyncDebounce = null;
        _syncAgendado = false;
        _tempoPrimeiroSalvar = 0;
        Sync.notify();
      }, 150);
      if (_timerSyncDebounce.unref) _timerSyncDebounce.unref();
    }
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
      if (orig === undefined || !_linhasIguais(orig, r)) upsert.push(JSON.parse(_jsonDaLinha(r)));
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
    return { rev: _rev, upsert, removed };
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
    /* Após confirmar gravação no PG, invalida o cache de JSON do WeakMap
       para não reusar JSON desatualizado na próxima passada. */
    if ((upsert && upsert.length) || (removed && removed.length)) {
      _ultimoJsonPorLinha = new WeakMap();
    }
  }

  /* ---------------- carga do PostgreSQL ---------------- */

  async function init() {
    if (_loaded) return;
    const tInicio = Date.now();
    const obj = { v: DB_VERSION, meta: { seq: 2000 } };
    pg_map.BY_COLECAO.favorites = null;

    /* Carga em paralelo: cada tabela custa uma transação (BEGIN/SET ROLE/
       SELECT/COMMIT). Em série, 25 tabelas = ~100 idas ao banco antes de
       o site abrir. Com 8 trabalhadores o boot termina em ~1/4 do tempo. */
    const fila = pg_map.MAP.slice();
    const CONCORRENCIA = 8;
    async function trabalhador() {
      while (fila.length) {
        const m = fila.shift();
        const rows = await asAdmin(trx => trx(m.tabela).select('*'));
        obj[m.colecao] = rows.map(r => m.toMem(r));
      }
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
    estaCarregado: () => _loaded,

    /* write-through / shutdown / observabilidade */
    flush: (opts) => Sync.flush(opts),
    statusSync: () => Sync.status(),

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
