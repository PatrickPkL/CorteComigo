'use strict';
/* ============================================================
   Corte Comigo – backend/ratelimit.js
   Rate limit atômico (janela deslizante) com Redis + fallback em memória.

   Contrato (docs/REDIS-CONTRATO.md):
     rateLimit({ chave, max, janelaSegundos })
       -> { permitido, restante, resetEmMs, contagem }
     rateLimitPeek({ chave, max, janelaSegundos })
       -> mesmo formato, mas NÃO incrementa (consulta).
     resetLimit(chave) -> void

   Nunca lança. Redis fora = fallback em memória (por processo).
   ============================================================ */

const crypto = require('crypto');
const { getRedis, isRedisReady, PREFIX } = require('./redis');

const SCRIPT_CHECK = `
local key = KEYS[1]
local agora = tonumber(ARGV[1])
local janela = tonumber(ARGV[2])
local max = tonumber(ARGV[3])
local member = ARGV[4]
redis.call('ZREMRANGEBYSCORE', key, 0, agora - janela)
local n = redis.call('ZCARD', key)
if n >= max then
  local ttl = redis.call('PTTL', key)
  if ttl < 0 then ttl = janela end
  return {0, n, ttl}
end
redis.call('ZADD', key, agora, member)
redis.call('PEXPIRE', key, janela)
return {1, n + 1, janela}
`;

const SCRIPT_PEEK = `
local key = KEYS[1]
local agora = tonumber(ARGV[1])
local janela = tonumber(ARGV[2])
local max = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', key, 0, agora - janela)
local n = redis.call('ZCARD', key)
local ttl = redis.call('PTTL', key)
if ttl < 0 then ttl = janela end
return {n < max and 1 or 0, n, ttl}
`;

/* Fallback em memória: chave -> array de timestamps (ms). */
const _mem = new Map();

function memPrune(k, janelaMs, agora) {
  const arr = _mem.get(k);
  if (!arr) return [];
  let i = 0;
  while (i < arr.length && arr[i] <= agora - janelaMs) i++;
  if (i) arr.splice(0, i);
  if (!arr.length) _mem.delete(k);
  return arr;
}

function memCheck(k, max, janelaMs) {
  const agora = Date.now();
  const arr = memPrune(k, janelaMs, agora);
  if (arr.length >= max) {
    const resetEmMs = Math.max(0, arr[0] + janelaMs - agora);
    return { permitido: false, contagem: arr.length, restante: 0, resetEmMs };
  }
  arr.push(agora);
  _mem.set(k, arr);
  return { permitido: true, contagem: arr.length, restante: Math.max(0, max - arr.length), resetEmMs: janelaMs };
}

function memPeek(k, max, janelaMs) {
  const agora = Date.now();
  const arr = memPrune(k, janelaMs, agora);
  return {
    permitido: arr.length < max,
    contagem: arr.length,
    restante: Math.max(0, max - arr.length),
    resetEmMs: arr.length ? Math.max(0, arr[0] + janelaMs - agora) : janelaMs
  };
}

function normalizar(opcoes) {
  const o = opcoes || {};
  return {
    chave: String(o.chave || o.key || 'anon'),
    max: Math.max(1, Number(o.max) || 1),
    janelaMs: Math.max(1000, (Number(o.janelaSegundos || o.windowSegundos) || 60) * 1000)
  };
}

async function executar(script, opcoes, incrementa) {
  const { chave, max, janelaMs } = normalizar(opcoes);
  const k = PREFIX + 'ratelimit:' + chave;
  const agora = Date.now();

  const cliente = getRedis();
  if (cliente) {
    try {
      const args = incrementa
        ? [String(agora), String(janelaMs), String(max), agora + '-' + crypto.randomUUID()]
        : [String(agora), String(janelaMs), String(max)];
      const r = await cliente.eval(script, 1, k, ...args);
      const permitido = Number(r[0]) === 1;
      const contagem = Number(r[1]) || 0;
      const resetEmMs = Math.max(0, Number(r[2]) || 0);
      return { permitido, contagem, restante: Math.max(0, max - contagem), resetEmMs };
    } catch (e) {
      /* fail-open para memória */
    }
  }

  return incrementa ? memCheck(k, max, janelaMs) : memPeek(k, max, janelaMs);
}

async function rateLimit(opcoes) {
  return executar(SCRIPT_CHECK, opcoes, true);
}

async function rateLimitPeek(opcoes) {
  return executar(SCRIPT_PEEK, opcoes, false);
}

async function resetLimit(chaveOriginal) {
  const k = PREFIX + 'ratelimit:' + String(chaveOriginal);
  _mem.delete(k);
  if (isRedisReady()) {
    try { await getRedis().del(k); } catch (e) { /* fail-open */ }
  }
}

/* Compatibilidade com a API antiga (janela em ms). */
async function checkLimit(chave, max, windowMs) {
  const r = await rateLimit({ chave, max, janelaSegundos: Math.ceil((Number(windowMs) || 60000) / 1000) });
  return {
    allowed: r.permitido,
    count: r.contagem,
    remaining: r.restante,
    resetTime: Date.now() + r.resetEmMs,
    max,
    windowMs
  };
}

module.exports = {
  rateLimit,
  rateLimitPeek,
  resetLimit,
  checkLimit
};
