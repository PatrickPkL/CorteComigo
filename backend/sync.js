'use strict';
/* ============================================================
   Corte Comigo – backend/sync.js
   Motor de persistência do espelho em memória -> PostgreSQL.

   Extraído de db.js para poder evoluir sem misturar com as regras
   do espelho. Responsabilidades:

     - agendar as passadas de sync (notify) sem sobrepor execuções
     - escrever em chunks (limite de parâmetros do PostgreSQL)
     - retry com backoff + timer periódico (uma falha NÃO depende de
       um novo salvar() para ser retentada)
     - ceder o event loop (setImmediate) entre coleções
     - flush() para shutdown / write-through e status() para /health

   Contrato com o espelho (backend/db.js):
     DB.snapshotParaSync(colecao) -> { rev, upsert:[clones], removed:[clones] } | null
     DB.confirmarSync(colecao, rev, upsert, removed)

   O snapshot é tirado (e clonado) ANTES do await da escrita; o _orig do
   espelho só avança para as linhas que foram de fato commitadas. Assim,
   qualquer alteração feita durante a escrita continua diferente do _orig
   e é pega pela passada seguinte — nunca é perdida.

   O motor é "best effort" na inicialização: se o espelho ainda não
   carregou (init em andamento), notify()/flush() são no-op.
   ============================================================ */

const { asAdmin } = require('./pool');
const pg_map = require('./pg_map');

const CHUNK = Number(process.env.CC_SYNC_CHUNK || 500);
const RETRY_BASE_MS = Number(process.env.CC_SYNC_RETRY_BASE_MS || 1000);
const RETRY_MAX_MS = Number(process.env.CC_SYNC_RETRY_MAX_MS || 60000);
const RETRY_TICK_MS = Number(process.env.CC_SYNC_RETRY_TICK_MS || 5000);

let _queue = Promise.resolve();
let _pendente = false;
let _emAndamento = false;
let _passesIniciadas = 0;
let _passesConcluidas = 0;
let _ultimoOkEm = null;
let _ultimoErro = null;
let _errosPorColecao = {}; // colecao -> { tentativas, proximaTentativaEm, ultimoErro }
let _flushWaiters = [];
let _timerRetry = null;
let processadasNaUltima = 0;

function _db() { return global.DB; }
function _tick() { return new Promise(function (r) { setImmediate(r); }); }
function _carregado() {
  const DB = _db();
  return !!(DB && typeof DB.estaCarregado === 'function' && DB.estaCarregado());
}

/* ---------------- conversão de valores para o PostgreSQL ---------------- */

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

function _pkCols(pk) {
  return Array.isArray(pk) ? pk : [pk];
}

/* ---------------- escrita no PostgreSQL (em chunks) ---------------- */

async function _writeColTrx(trx, m, snap) {
  const rows = snap.upsert || [];
  const removed = snap.removed || [];
  if (!rows.length && !removed.length) return;

  /* Ganchos exclusivos de teste (scripts/test-sync-chaos.js).
     Em produção ficam desligados (variável/flag ausente). */
  if (global.__CC_TEST_FALHAR_SYNC) throw new Error('falha simulada de banco (teste)');
  const _delayTeste = Number(process.env.CC_SYNC_TEST_DELAY_MS || 0);
  if (_delayTeste > 0) await new Promise(r => setTimeout(r, _delayTeste));

  {
    const pkCols = _pkCols(m.pk);
    const casts = (pg_map.CASTS && pg_map.CASTS[m.tabela]) || {};
    /* PKs de texto (ex.: platform_settings.chave) não podem receber cast ::uuid */
    const PK_TEXTO = { chave: true, key: true, slug: true, codigo: true };
    const elemTipo = c => ((casts[c] === 'text' || PK_TEXTO[c]) ? 'text' : 'uuid');

    /* DELETE em lotes */
    for (let i = 0; i < removed.length; i += CHUNK) {
      const lote = removed.slice(i, i + CHUNK);
      let sql, binds;
      if (pkCols.length === 1) {
        sql = 'DELETE FROM "' + m.tabela + '" WHERE "' + pkCols[0] + '" = ANY(?::' + elemTipo(pkCols[0]) + '[])';
        binds = [lote.map(r => String(r[pkCols[0]]))];
      } else {
        const tpl = pkCols.map(c => '?::' + elemTipo(c)).join(', ');
        sql = 'DELETE FROM "' + m.tabela + '" WHERE ("' + pkCols.join('", "') + '") IN (' +
          lote.map(() => '(' + tpl + ')').join(', ') + ')';
        binds = lote.flatMap(r => pkCols.map(c => String(r[c])));
      }
      await trx.raw(sql, binds);
    }

    /* UPSERT em lotes (chunk seguro para o limite de parâmetros do PG) */
    if (rows.length) {
      const conflictTarget = pkCols.map(c => '"' + c + '"').join(', ');
      const cols = Object.keys(m.toPg(rows[0]));
      const updateSet = cols.filter(c => !pkCols.includes(c))
        .map(c => '"' + c + '" = EXCLUDED."' + c + '"').join(', ');
      for (let i = 0; i < rows.length; i += CHUNK) {
        const lote = rows.slice(i, i + CHUNK);
        /* Converte cada linha para o formato PostgreSQL UMA vez (antes toPg()
           rodava duas vezes por linha, dobrando JSON/criptografia). */
        const pares = lote.map(function (row) {
          const rowPg = m.toPg(row);
          const vals = cols.map(col => _val(casts[col], rowPg[col]));
          return {
            sql: '(' + vals.map(v => v.sql).join(', ') + ')',
            binds: vals.reduce((acc, v) => acc.concat(v.binds), [])
          };
        });
        const placeholders = pares.map(p => p.sql).join(', ');
        const allRowBinds = [];
        pares.forEach(p => { allRowBinds.push.apply(allRowBinds, p.binds); });

        const sql = 'INSERT INTO "' + m.tabela + '" ("' + cols.join('", "') + '") VALUES ' +
          placeholders + ' ON CONFLICT (' + conflictTarget + ') DO UPDATE SET ' + updateSet;
        await trx.raw(sql, allRowBinds);
      }
    }
  }
}

async function _writeCol(m, snap) {
  await asAdmin(async function (trx) {
    await _writeColTrx(trx, m, snap);
  });
}

/* ---------------- agendamento das passadas ---------------- */

function notify() {
  if (!_carregado()) return;
  if (_pendente) return;
  _pendente = true;
  _queue = _queue.then(_passada).catch(function (e) {
    console.error('[db][sync]', e && e.stack ? e.stack : e);
  });
}

function _errosDaPassada() {
  return Object.keys(_errosPorColecao).map(function (c) {
    const e = _errosPorColecao[c];
    return { colecao: c, erro: e.ultimoErro, tentativas: e.tentativas };
  });
}

/* Escreve as coleções coletadas na passada.
   - 1 coleção: caminho antigo (um único _writeCol/transação), sem overhead.
   - 2+ coleções: uma única transação com SAVEPOINT por coleção. Antes cada
     coleção abria BEGIN/COMMIT próprio (um flush WAL por coleção no banco
     remoto); agora há um só commit. O SAVEPOINT mantém o isolamento de
     falhas: se uma coleção falhar, só ela é revertida e entra em backoff;
     as demais seguem e são confirmadas no commit. */
async function _writeLote(trabalhos) {
  const resultados = new Array(trabalhos.length);
  for (let i = 0; i < trabalhos.length; i++) resultados[i] = null;
  if (!trabalhos.length) return resultados;

  if (trabalhos.length === 1) {
    try {
      await _writeCol(trabalhos[0].m, trabalhos[0].snap);
      resultados[0] = { ok: true };
    } catch (e) {
      resultados[0] = { ok: false, erro: e };
    }
    return resultados;
  }

  /* Resultados parciais dentro da transação: só valem depois do COMMIT.
     Se o COMMIT falhar (conexão caiu no meio, constraint adiada etc.),
     nenhuma coleção pode ser confirmada no espelho como persistida. */
  const parciais = new Array(trabalhos.length);
  for (let i = 0; i < trabalhos.length; i++) parciais[i] = null;
  try {
    await asAdmin(async function (trx) {
      for (let i = 0; i < trabalhos.length; i++) {
        const t = trabalhos[i];
        const sp = 'cc_sync_' + i;
        try {
          await trx.raw('SAVEPOINT ' + sp);
          await _writeColTrx(trx, t.m, t.snap);
          parciais[i] = { ok: true };
        } catch (e) {
          try { await trx.raw('ROLLBACK TO SAVEPOINT ' + sp); } catch (e2) { /* conexão caiu */ }
          parciais[i] = { ok: false, erro: e };
        }
      }
    });
    for (let i = 0; i < trabalhos.length; i++) {
      resultados[i] = parciais[i] || { ok: false, erro: new Error('transação não confirmou a escrita') };
    }
  } catch (e) {
    /* falha de transação (conexão/BEGIN/COMMIT): nada do lote foi confirmado. */
    for (let i = 0; i < trabalhos.length; i++) {
      resultados[i] = { ok: false, erro: e };
    }
  }
  return resultados;
}

async function _passada() {
  /* Libera a marca ANTES de iterar: escritas que ocorrerem durante a
     passada agendam a próxima, em vez de ficarem pendentes sem fila. */
  _pendente = false;
  if (!_carregado()) return;
  const DB = _db();
  _passesIniciadas++;
  const idPassada = _passesIniciadas;
  _emAndamento = true;
  let houveFalha = false;
  let processadas = 0;

  function registrarFalha(m, e) {
    houveFalha = true;
    const anterior = _errosPorColecao[m.colecao] || { tentativas: 0 };
    const tentativas = anterior.tentativas + 1;
    const espera = Math.min(RETRY_BASE_MS * Math.pow(2, tentativas - 1), RETRY_MAX_MS);
    const msg = (e && (e.message || e.code)) || (e && String(e)) || String(e);
    _errosPorColecao[m.colecao] = {
      tentativas,
      proximaTentativaEm: Date.now() + espera,
      ultimoErro: msg
    };
    _ultimoErro = { colecao: m.colecao, mensagem: msg, em: new Date().toISOString(), tentativas };
    console.error('[db][sync] falha persistindo coleção "' + m.colecao + '" (tentativa ' +
      tentativas + ', retry em ' + espera + 'ms): ' + msg);
  }

  try {
    /* Só percorre coleções realmente alteradas desde o último sync. Antes
       toda escrita varria as 31 tabelas (e o snapshot de cada uma) mesmo
       quando só uma linha de uma coleção tinha mudado. */
    let sujas = null;
    try {
      if (typeof DB.colecoesSujas === 'function') sujas = new Set(DB.colecoesSujas());
    } catch (e) { sujas = null; }

    /* 1ª fase: tira os snapshots (síncrono no espelho, com yield entre
       lotes grandes). Escritas que chegarem depois entram na próxima
       passada porque _sujaRev fica com rev maior que snap.rev. */
    const trabalhos = [];
    for (const m of pg_map.MAP) {
      const est = _errosPorColecao[m.colecao];
      if (sujas && !sujas.has(m.colecao) && !est) continue;
      /* respeita o backoff: coleção que falhou só é retentada na hora certa */
      if (est && est.proximaTentativaEm && Date.now() < est.proximaTentativaEm) continue;

      try {
        const revAntes = (typeof DB.rev === 'function') ? DB.rev() : null;
        const snap = await DB.snapshotParaSync(m.colecao);
        if (!snap || (!snap.upsert.length && !snap.removed.length)) {
          if (est) delete _errosPorColecao[m.colecao];
          try { if (typeof DB.limparSuja === 'function') DB.limparSuja(m.colecao, revAntes); } catch (e) { /* opcional */ }
        } else {
          trabalhos.push({ m: m, snap: snap });
        }
      } catch (e) {
        registrarFalha(m, e);
      }
      /* respira entre coleções com trabalho para não segurar o event loop */
      await _tick();
    }

    /* 2ª fase: grava tudo (1 transação quando há várias coleções) e só
       confirma no espelho o que o commit realmente persistiu. */
    const resultados = await _writeLote(trabalhos);
    for (let i = 0; i < trabalhos.length; i++) {
      const t = trabalhos[i];
      const r = resultados[i];
      if (r && r.ok) {
        try {
          DB.confirmarSync(t.m.colecao, t.snap.rev, t.snap.upsert, t.snap.removed);
          delete _errosPorColecao[t.m.colecao];
          processadas++;
        } catch (e) {
          registrarFalha(t.m, e);
        }
      } else {
        registrarFalha(t.m, r && r.erro);
      }
    }
    if (!houveFalha) _ultimoOkEm = new Date().toISOString();
  } finally {
    _emAndamento = false;
    processadasNaUltima = processadas;
    if (idPassada > _passesConcluidas) _passesConcluidas = idPassada;
    _resolverWaiters();
    _agendarRetry();
  }
}

/* ---------------- retry periódico ---------------- */

function _agendarRetry() {
  if (_timerRetry) return;
  if (!Object.keys(_errosPorColecao).length) return;
  _timerRetry = setInterval(function () {
    if (!Object.keys(_errosPorColecao).length) {
      clearInterval(_timerRetry);
      _timerRetry = null;
      return;
    }
    const agora = Date.now();
    const vencida = Object.keys(_errosPorColecao).some(function (c) {
      const e = _errosPorColecao[c];
      return e && (!e.proximaTentativaEm || agora >= e.proximaTentativaEm);
    });
    if (vencida) notify();
  }, RETRY_TICK_MS);
  if (_timerRetry.unref) _timerRetry.unref();
}

/* ---------------- flush() / status() ---------------- */

function flush(options) {
  const timeoutMs = (options && options.timeoutMs) || 5000;
  return new Promise(function (resolve) {
    if (!_carregado()) return resolve({ ok: true, erros: [] });
    const alvo = _passesIniciadas + 1; // a próxima passada a INICIAR inclui o que já foi salvo
    const waiter = { alvo: alvo, resolve: resolve, done: false, timer: null };
    waiter.timer = setTimeout(function () {
      if (waiter.done) return;
      waiter.done = true;
      _flushWaiters = _flushWaiters.filter(w => w !== waiter);
      resolve({
        ok: false,
        timeout: true,
        erros: [{ erro: 'timeout aguardando sync (' + timeoutMs + 'ms)' }],
        status: status()
      });
    }, timeoutMs);
    if (waiter.timer.unref) waiter.timer.unref();
    _flushWaiters.push(waiter);
    notify();
  });
}

function _resolverWaiters() {
  if (!_flushWaiters.length) return;
  const restantes = [];
  for (const w of _flushWaiters) {
    if (w.done) continue;
    if (w.alvo <= _passesConcluidas) {
      w.done = true;
      clearTimeout(w.timer);
      const erros = _errosDaPassada();
      w.resolve({ ok: erros.length === 0, erros: erros });
    } else {
      restantes.push(w);
    }
  }
  _flushWaiters = restantes;
}

function status() {
  const colecoesComErro = Object.keys(_errosPorColecao).map(function (c) {
    const e = _errosPorColecao[c];
    return {
      colecao: c,
      tentativas: e.tentativas,
      proximaTentativaEm: e.proximaTentativaEm ? new Date(e.proximaTentativaEm).toISOString() : null,
      ultimoErro: e.ultimoErro
    };
  });
  let sujas = [];
  try {
    const DBs = _db();
    if (DBs && typeof DBs.colecoesSujas === 'function') sujas = DBs.colecoesSujas();
  } catch (e) { /* opcional */ }
  return {
    emAndamento: _emAndamento,
    filaPendente: _pendente,
    pendentes: colecoesComErro.length + ((_emAndamento || _pendente) ? 1 : 0),
    colecoesComErro: colecoesComErro,
    colecoesSujas: sujas,
    ultimoErroEm: _ultimoErro,
    ultimoOkEm: _ultimoOkEm,
    passadas: _passesConcluidas,
    processadas: processadasNaUltima,
    chunk: CHUNK
  };
}

/* Chamado por DB.reset(): descarta estados de retry/erro depois que o
   espelho foi esvaziado (não cancela passada em andamento — reset faz
   flush antes). */
function reset() {
  _errosPorColecao = {};
  _ultimoErro = null;
  if (_timerRetry) { clearInterval(_timerRetry); _timerRetry = null; }
}

module.exports = {
  notify,
  flush,
  status,
  reset,
  /* expostos para testes/inspeção */
  _writeCol,
  _CHUNK: CHUNK
};
