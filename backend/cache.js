'use strict';
/* ============================================================
   Corte Comigo – backend/cache.js (STUB D1)
   Cache com prefixo cc:v1:. Fallback em memória quando Redis off.
   ============================================================ */

const redis = require('./redis');

const PREFIXO = 'cc:v1:';
const _mem = new Map(); // chave -> { valor, expiraEm }

function _chave(key) { return PREFIXO + key; }

function _limparMemoria() {
  const agora = Date.now();
  for (const [k, v] of _mem) {
    if (v.expiraEm && agora >= v.expiraEm) _mem.delete(k);
  }
  if (_mem.size > 1000) {
    for (const k of [..._mem.keys()].slice(0, _mem.size - 1000)) _mem.delete(k);
  }
}

async function cacheGet(key) {
  _limparMemoria();
  const cli = redis.getRedis();
  if (cli) {
    try {
      const raw = await cli.get(_chave(key));
      if (raw === null) return null;
      try { return JSON.parse(raw); } catch (e) { return null; }
    } catch (e) { /* fallback */ }
  }
  const entry = _mem.get(_chave(key));
  return entry ? entry.valor : null;
}

async function cacheSet(key, valor, ttlSegundos) {
  const cli = redis.getRedis();
  if (cli) {
    try {
      const ttl = Number(ttlSegundos) || 0;
      const payload = typeof valor === 'string' ? valor : JSON.stringify(valor);
      if (ttl > 0) await cli.set(_chave(key), payload, 'EX', ttl);
      else await cli.set(_chave(key), payload);
      return true;
    } catch (e) { /* fallback */ }
  }
  _mem.set(_chave(key), {
    valor: valor,
    expiraEm: ttlSegundos ? Date.now() + Number(ttlSegundos) * 1000 : null
  });
  return true;
}

async function cacheDel(key) {
  const cli = redis.getRedis();
  if (cli) {
    try { await cli.del(_chave(key)); } catch (e) { /* fallback */ }
  }
  _mem.delete(_chave(key));
  return true;
}

async function cacheWrap(key, ttl, loaderFn) {
  const emAndamento = cacheWrap._emAndamento || (cacheWrap._emAndamento = new Map());
  const existente = emAndamento.get(key);
  if (existente) return existente;

  const promessa = (async () => {
    const cache = await cacheGet(key);
    if (cache != null) return cache;
    const valor = await loaderFn();
    await cacheSet(key, valor, ttl);
    return valor;
  })().finally(() => emAndamento.delete(key));

  emAndamento.set(key, promessa);
  return promessa;
}

module.exports = { cacheGet, cacheSet, cacheDel, cacheWrap };
