'use strict';
/* ============================================================
   Corte Comigo – backend/ratelimit.js (REAL A5)
   Rate limit: { permitido, restante, resetEmMs }.
   Script Lua atômico quando Redis disponível; fallback em memória
   quando Redis off/erro (nunca lança).
   ============================================================ */

const redis = require('./redis');

const _mem = new Map(); // chave -> { count, resetEm }

function _limparMemoria() {
  const agora = Date.now();
  for (const [k, v] of _mem) {
    if (agora >= v.resetEm) _mem.delete(k);
  }
}

async function rateLimit({ chave, max, janelaSegundos }) {
  const janelaMs = Number(janelaSegundos) * 1000;
  const agora = Date.now();
  const resetEm = agora + janelaMs;

  const cli = redis.getRedis();
  if (cli) {
    try {
      const nowMs = String(agora);
      const membro = nowMs + '-' + Math.random().toString(36).slice(2);
      const resultado = await cli.eval(
        'redis.call("ZREMRANGEBYSCORE", KEYS[1], 0, tonumber(ARGV[1]) - tonumber(ARGV[2])) ' +
        'local n = redis.call("ZCARD", KEYS[1]) ' +
        'if n >= tonumber(ARGV[3]) then return {0, n, redis.call("PTTL", KEYS[1])} end ' +
        'redis.call("ZADD", KEYS[1], ARGV[1], ARGV[4]) ' +
        'redis.call("PEXPIRE", KEYS[1], ARGV[2]) ' +
        'return {1, n + 1, tonumber(ARGV[2])}',
        1, chave, nowMs, janelaMs, String(max), membro
      );
      const permitido = Number(resultado[0]) === 1;
      const restante = Math.max(0, Number(max) - Number(resultado[1]));
      return { permitido, restante, resetEmMs: resetEm };
    } catch (e) { /* fallback em memória */ }
  }

  _limparMemoria();
  const rec = _mem.get(chave) || { count: 0, resetEm };
  if (agora >= rec.resetEm) {
    rec.count = 0;
    rec.resetEm = resetEm;
  }
  rec.count++;
  const permitido = rec.count <= Number(max);
  const restante = Math.max(0, Number(max) - rec.count);
  _mem.set(chave, rec);
  return { permitido, restante, resetEmMs: rec.resetEm };
}

module.exports = { rateLimit };
