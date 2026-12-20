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
       volta ao PostgreSQL (upsert + delete) via fila assíncrona.

   Mantém a API pública original: _d / salvar / proximoId / reset /
   helpers de data / criptografar / descriptografar.
   ============================================================ */

window.DB = (function () {
  'use strict';

  const crypto = require('crypto');
  const { asAdmin } = require('./pool');
  const crypt = require('./crypt');
  const pg_map = require('./pg_map');

  const DB_VERSION = 7;

  var _loaded = false;
  var db = null;              // working copy (memória)
  var _orig = {};             // snapshot por coleção (detecção de mudanças)
  var _origJson = {};         // JSON do último snapshot (fast-path por coleção)
  var _jsonPorLinha = new WeakMap(); // último JSON por objeto de linha
  var _queue = Promise.resolve();
  var _syncPendente = false;  // agrupa vários salvar() num único syncAll
  var _syncTimer = null;      // debounce 150 ms / teto 400 ms
  var _syncPrimeiroEm = 0;
  var _lastSyncRev = -1;      // evita sync quando nada mudou
  var _versoes = {};          // versão por coleção (invalida índices de memória)
  var _rev = 0;               // revisão global: sobe a cada salvar() (invalida caches)

  var SYNC_DEBOUNCE_MS = 150;
  var SYNC_MAX_MS = 400;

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

  function salvar() {
    if (!_loaded) return;
    _rev++;
    _scheduleSync();
  }

  function _scheduleSync() {
    /* Debounce 150 ms com teto de 400 ms: várias chamadas a salvar()
       viram UM único syncAll, mas nenhuma escrita fica esperando mais
       que 400 ms. O diff é por estado (compara com _orig), então
       agrupar não perde escrita nenhuma. */
    if (_syncPendente) return;
    _syncPendente = true;
    const agora = Date.now();
    if (!_syncPrimeiroEm) _syncPrimeiroEm = agora;
    if (_syncTimer) clearTimeout(_syncTimer);
    const espera = Math.max(0, Math.min(
      SYNC_DEBOUNCE_MS,
      SYNC_MAX_MS - (agora - _syncPrimeiroEm)));
    _syncTimer = setTimeout(_flushSync, espera);
  }

  function _flushSync() {
    if (_syncTimer) { clearTimeout(_syncTimer); _syncTimer = null; }
    _syncPrimeiroEm = 0;
    _syncPendente = false;
    _queue = _queue.then(syncAll).catch(e => {
      console.error('[db][sync]', e && e.stack ? e.stack : e);
    });
    return _queue;
  }

  /* Usado no graceful shutdown: força a gravação do que está pendente. */
  function flush() {
    if (_syncPendente) return _flushSync();
    return _queue;
  }

  function _keyOf(m, row) {
    return _pkCols(m.pk).map(c => String(row[c] == null ? '' : row[c])).join('|');
  }

  /* Diff incremental por linha: devolve as linhas a dar upsert (novas ou
     alteradas) e as removidas, comparando a coleção em memória com o
     snapshot _orig. Evita reescrever a tabela inteira a cada salvar(). */
  function diffCol(m, prevRows, curRows) {
    const prevByKey = new Map();
    for (const r of (prevRows || [])) prevByKey.set(_keyOf(m, r), r);
    const curByKey = new Map();
    for (const r of (curRows || [])) curByKey.set(_keyOf(m, r), r);

    const upsert = [];
    for (const r of (curRows || [])) {
      const p = prevByKey.get(_keyOf(m, r));
      const s = JSON.stringify(r);
      const anterior = _jsonPorLinha.get(r);
      if (p === undefined || anterior !== s) upsert.push(r);
      _jsonPorLinha.set(r, s);
    }
    const removed = [];
    for (const r of (prevRows || [])) {
      if (!curByKey.has(_keyOf(m, r))) removed.push(r);
    }
    return { upsert, removed, prevByKey };
  }

  /* Novo snapshot de _orig: só as linhas alteradas são clonadas em profundidade.
     As demais reaproveitam o objeto do snapshot anterior, que já é uma cópia
     isolada de conteúdo idêntico. Equivale a _deep(cur), mas custa o que mudou
     em vez da coleção inteira. */
  function snapshotCol(m, curRows, prevByKey, upsert) {
    const mudou = new Set(upsert.map(r => _keyOf(m, r)));
    const out = new Array(curRows.length);
    for (let i = 0; i < curRows.length; i++) {
      const r = curRows[i];
      const k = _keyOf(m, r);
      out[i] = mudou.has(k) ? _deep(r) : (prevByKey.get(k) || _deep(r));
    }
    return out;
  }

  async function syncAll() {
    if (!_loaded) return;
    /* Nada mudou desde o último sync: O(1). */
    if (_rev === _lastSyncRev) return;
    const revNoInicio = _rev;

    // [FIXBug6] Uma falha em UMA coleção (ex.: violação de constraint)
    // NÃO pode abortar o lote: senão pagamentos/assinaturas/agendamentos
    // escritos no mesmo ciclo se perdem para sempre (e o restart volta
    // ao estado antigo). Cada coleção é persistida isoladamente; a que
    // falhar fica pendente (não atualiza _orig) e retenta no próximo salvar.
    for (const m of pg_map.MAP) {
      const cur = db[m.colecao] || [];
      const prev = _orig[m.colecao] || [];

      try {
        /* Fast-path: se a coleção inteira não mudou, pula sem diff por
           linha (a maioria das 27 coleções não muda em cada salvar()). */
        const curJson = JSON.stringify(cur);
        if (curJson === _origJson[m.colecao]) continue;

        const { upsert, removed, prevByKey } = diffCol(m, prev, cur);
        if (upsert.length || removed.length) {
          await writeCol(m, upsert, removed);
          _orig[m.colecao] = snapshotCol(m, cur, prevByKey, upsert);
          _origJson[m.colecao] = curJson;
          _versoes[m.colecao] = (_versoes[m.colecao] || 0) + 1;
        } else {
          _origJson[m.colecao] = curJson;
        }
      } catch (e) {
        console.error('[db][sync] falha persistindo coleção "' + m.colecao + '":',
          (e && (e.message || e.code)) || e);
      }
    }
    _lastSyncRev = revNoInicio;
  }

  /* ---------------- escrita no PostgreSQL ---------------- */

  function _iso(v) {
    if (v == null) return null;
    const d = v instanceof Date ? v : new Date(v);
    return isNaN(d.getTime()) ? String(v) : d.toISOString();
  }

  function _val(colType, v) {
    if (v === null || v === undefined) return { sql: 'NULL', binds: [] };
    switch (colType) {
      case 'uuid': return { sql: '?::uuid', binds: [String(v)] };
      case 'jsonb': return { sql: '?::jsonb', binds: [typeof v === 'string' ? v : JSON.stringify(v)] };
      case 'jsonb[]': {
        const arr = v || [];
        if (!arr.length) return { sql: 'ARRAY[]::jsonb[]', binds: [] };
        return {
          sql: 'ARRAY[' + arr.map(() => '?::jsonb').join(',') + ']',
          binds: arr.map(x => (typeof x === 'string' ? x : JSON.stringify(x)))
        };
      }
      case 'text[]': return { sql: '?::text[]', binds: [v || []] };
      case 'time': return { sql: '?::time', binds: [String(v)] };
      case 'timestamptz': return { sql: '?::timestamptz', binds: [_iso(v)] };
      case 'inet': return { sql: '?::inet', binds: [String(v)] };
      case 'numeric':
      case 'int':
      case 'boolean':
      default: return { sql: '?', binds: [v] };
    }
  }

  function _pkWhere(pk, row) {
    if (Array.isArray(pk)) {
      return pk.map(c => `"${c}" = ?::uuid`).join(' AND ');
    }
    return `"${pk}" = ?::uuid`;
  }
  function _pkBinds(pk, row) {
    return Array.isArray(pk) ? pk.map(c => String(row[c])) : [String(row[pk])];
  }
  function _pkCols(pk) {
    return Array.isArray(pk) ? pk : [pk];
  }

  async function writeCol(m, rows, removedRows) {
    // rmRows/rows já vêm do diff incremental (writeCol só escreve o que mudou)
    const removed = removedRows || [];

    const CHUNK = 500;
    await asAdmin(async trx => {
      if (removed.length) {
        const pkCols = _pkCols(m.pk);
        const casts = (pg_map.CASTS[m.tabela] || {});
        // escolhe o cast do elemento para o array de pk (padrão uuid;
        // pk de texto — ex.: platform_settings.chave — sem cast)
        const elemTipo = c => (casts[c] === 'text' ? 'text' : 'uuid');
        for (let i = 0; i < removed.length; i += CHUNK) {
          const lote = removed.slice(i, i + CHUNK);
          let sql, binds;
          if (pkCols.length === 1) {
            sql = `DELETE FROM "${m.tabela}" WHERE "${pkCols[0]}" = ANY(?::${elemTipo(pkCols[0])}[])`;
            binds = [lote.map(r => String(r[pkCols[0]]))];
          } else {
            const tpl = pkCols.map(c => '?::' + elemTipo(c)).join(', ');
            sql = `DELETE FROM "${m.tabela}" WHERE ("${pkCols.join('", "')}") IN (${lote.map(() => '(' + tpl + ')').join(', ')})`;
            binds = lote.flatMap(r => pkCols.map(c => String(r[c])));
          }
          await trx.raw(sql, binds);
        }
      }

      if (!rows.length) return;

      const cols = Object.keys(m.toPg(rows[0]));
      const conflictTarget = _pkCols(m.pk).map(c => `"${c}"`).join(', ');
      const updateSet = cols.filter(c => !_pkCols(m.pk).includes(c))
        .map(c => `"${c}" = EXCLUDED."${c}"`).join(', ');

      /* Chunks de 500 linhas: evita um único SQL gigante (memória/parse). */
      for (let i = 0; i < rows.length; i += CHUNK) {
        const lote = rows.slice(i, i + CHUNK);
        const placeholders = [];
        const binds = [];
        lote.forEach(row => {
          const rowPg = m.toPg(row);
          const vals = cols.map(col => _val((pg_map.CASTS[m.tabela] || {})[col], rowPg[col]));
          placeholders.push('(' + vals.map(v => v.sql).join(', ') + ')');
          vals.forEach(v => binds.push(...v.binds));
        });

        const sql = `INSERT INTO "${m.tabela}" ("${cols.join('", "')}")
          VALUES ${placeholders.join(', ')}
          ON CONFLICT (${conflictTarget}) DO UPDATE SET ${updateSet}`;
        await trx.raw(sql, binds);
      }
    });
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
    _origJson = {};
    _jsonPorLinha = new WeakMap();
    pg_map.MAP.forEach(m => {
      _orig[m.colecao] = _deep(db[m.colecao]);
      _origJson[m.colecao] = JSON.stringify(db[m.colecao]);
    });
    _orig.favorites = [];
    _lastSyncRev = _rev;

    _loaded = true;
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
    _origJson = {};
    _jsonPorLinha = new WeakMap();
    pg_map.MAP.forEach(m => {
      _orig[m.colecao] = [];
      _origJson[m.colecao] = '[]';
    });
    _orig.favorites = [];
    _lastSyncRev = _rev;
  }

  /* ---------------- API pública ---------------- */

  return {
    init,
    _d: () => db,
    salvar,
    flush,
    syncAll,
    proximoId: nextId,
    reset,
    versao: colecao => (_versoes[colecao] || 0),
    rev: () => _rev,

    // datas/horas
    hojeISO, addDiasISO, parseISO, diaSemana, agoraMinutos,
    hhmmToMin, minToHHMM, pad2,
    fmtDataBR, fmtBRL, iniciais,

    // criptografia
    criptografar, descriptografar
  };
})();
