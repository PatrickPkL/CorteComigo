'use strict';
/* ============================================================
   Corte Comigo – backend/cache.js
   Cache de leitura com Redis + fallback em memória (fail-open).

   Contrato (docs/REDIS-CONTRATO.md):
   - cacheGet(chave)                  -> valor | null (nunca lança)
   - cacheSet(chave, valor, ttlSeg)   -> void
   - cacheDel(chave)                  -> void
   - cacheWrap(chave, ttlSeg, loader) -> valor (single-flight)
   ============================================================ */

const { getRedis, isRedisReady, PREFIX } = require('./redis');

const PREFIXO = PREFIX;
const MEM_MAX = 1000;

const _mem = new Map();          // chave -> { exp, valor }
const _emVoo = new Map();        // chave -> Promise (single-flight)

function chave(k) {
  return PREFIXO + String(k);
}

function memGet(k) {
  const item = _mem.get(k);
  if (!item) return undefined;
  if (Date.now() >= item.exp) { _mem.delete(k); return undefined; }
  return item.valor;
}

function memSet(k, valor, ttlSeg) {
  if (_mem.size >= MEM_MAX) {
    // remove o mais antigo (Map preserva ordem de inserção)
    const primeira = _mem.keys().next();
    if (!primeira.done) _mem.delete(primeira.value);
  }
  _mem.set(k, { exp: Date.now() + Math.max(1, Number(ttlSeg) || 60) * 1000, valor });
}

function memDel(k) {
  _mem.delete(k);
}

async function cacheGet(chaveOriginal) {
  const k = chave(chaveOriginal);
  const r = getRedis();
  if (r) {
    try {
      const bruto = await r.get(k);
      if (bruto !== null && bruto !== undefined) {
        try { return JSON.parse(bruto); } catch (e) { /* valor corrompido: ignora */ }
      }
      return null;
    } catch (e) {
      /* cai no fallback em memória */
    }
  }
  const local = memGet(k);
  return local === undefined ? null : local;
}

async function cacheSet(chaveOriginal, valor, ttlSegundos) {
  if (valor === undefined) return;
  const k = chave(chaveOriginal);
  const ttl = Math.max(1, Number(ttlSegundos) || 60);
  memSet(k, valor, ttl);
  const r = getRedis();
  if (r) {
    try {
      await r.set(k, JSON.stringify(valor), 'EX', ttl);
    } catch (e) { /* fail-open */ }
  }
}

async function cacheDel(chaveOriginal) {
  const k = chave(chaveOriginal);
  memDel(k);
  const r = getRedis();
  if (r) {
    try { await r.del(k); } catch (e) { /* fail-open */ }
  }
}

async function cacheDelPattern(padrao) {
  const alvo = chave(padrao);
  for (const k of Array.from(_mem.keys())) {
    if (k.startsWith(alvo.replace(/\*$/, ''))) memDel(k);
  }
  const r = getRedis();
  if (r) {
    try {
      let cursor = '0';
      do {
        const [novo, keys] = await r.scan(cursor, 'MATCH', alvo, 'COUNT', 200);
        cursor = novo;
        if (keys.length) await r.del(...keys);
      } while (cursor !== '0');
    } catch (e) { /* fail-open */ }
  }
}

async function cacheWrap(chaveOriginal, ttlSegundos, loader) {
  const emCache = await cacheGet(chaveOriginal);
  if (emCache !== null) return emCache;

  const k = chave(chaveOriginal);
  if (_emVoo.has(k)) return _emVoo.get(k);

  const promessa = (async () => {
    try {
      const valor = await loader();
      if (valor !== undefined) await cacheSet(chaveOriginal, valor, ttlSegundos);
      return valor;
    } finally {
      _emVoo.delete(k);
    }
  })();

  _emVoo.set(k, promessa);
  return promessa;
}

function cacheStats() {
  return { ready: isRedisReady(), prefixo: PREFIXO, memoria: _mem.size, emVoo: _emVoo.size };
}

/* Compatibilidade com a API antiga (nomes em inglês). */
const TTL = {
  CATALOG: 300,
  PLANS: 300,
  AVAILABILITY: 30,
  SEARCH: 60,
  DEFAULT: 60
};

module.exports = {
  PREFIX: PREFIXO,
  TTL,
  cacheGet,
  cacheSet,
  cacheDel,
  cacheDelPattern,
  cacheWrap,
  cacheStats,
  get: cacheGet,
  set: cacheSet,
  del: cacheDel,
  deletePattern: cacheDelPattern,
  getOrSet: cacheWrap
};
