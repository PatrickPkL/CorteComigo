'use strict';
/* ============================================================
   Corte Comigo – scripts/smoke.js
   Smoke test pós-integração Redis (sprint redis-core).
   Verifica que os módulos carregam, o fallback funciona sem Redis
   e não há erros não tratados.
   ============================================================ */

process.env.REDIS_ENABLED = '0';
process.env.REDIS_URL = 'redis://localhost:6379';

let erros = [];
function ok(nome) { console.log('[smoke] PASS: ' + nome); }
function falha(nome, e) {
  erros.push(nome + ': ' + (e && (e.stack || e.message)) || e);
  console.error('[smoke] FALHA: ' + nome + ' — ' + (e && (e.message || e)));
}

async function main() {
  /* 1. Módulos carregam sem lançar */
  try {
    require('../backend/redis');
    ok('backend/redis carrega');
  } catch (e) { falha('backend/redis', e); }

  try {
    require('../backend/cache');
    ok('backend/cache carrega');
  } catch (e) { falha('backend/cache', e); }

  try {
    require('../backend/ratelimit');
    ok('backend/ratelimit carrega');
  } catch (e) { falha('backend/ratelimit', e); }

  try {
    require('../backend/queue');
    ok('backend/queue carrega');
  } catch (e) { falha('backend/queue', e); }

  /* 2. Cache: get/set com fallback em memória (Redis off) */
  try {
    const cache = require('../backend/cache');
    await cache.cacheSet('smoke:teste', { ok: true }, 10);
    const v = await cache.cacheGet('smoke:teste');
    if (v && v.ok === true) ok('cache get/set (mem fallback)');
    else throw new Error('valor inesperado: ' + JSON.stringify(v));
    const wrap = await cache.cacheWrap('smoke:wrap', 10, async () => ({ x: 1 }));
    if (wrap && wrap.x === 1) ok('cacheWrap single-flight');
    else throw new Error('cacheWrap inesperado: ' + JSON.stringify(wrap));
  } catch (e) { falha('cache get/set/wrap', e); }

  /* 3. Rate limit: max=2 → 3ª negada */
  try {
    const rl = require('../backend/ratelimit');
    const r1 = await rl.rateLimit({ chave: 'smoke:rl', max: 2, janelaSegundos: 60 });
    const r2 = await rl.rateLimit({ chave: 'smoke:rl', max: 2, janelaSegundos: 60 });
    const r3 = await rl.rateLimit({ chave: 'smoke:rl', max: 2, janelaSegundos: 60 });
    if (r1.permitido && r2.permitido && !r3.permitido) ok('rate limit max=2 (3ª negada)');
    else throw new Error('rate limit inesperado: ' + JSON.stringify({ r1, r2, r3 }));
  } catch (e) { falha('rate limit', e); }

  /* 4. Queue: getQueue retorna null sem Redis ativo (CC_MAIL_QUEUE=0) */
  try {
    const q = require('../backend/queue');
    if (q.getQueue() === null) ok('queue getQueue null sem Redis');
    else throw new Error('esperava null, obteve fila');
  } catch (e) { falha('queue getQueue', e); }

  console.log('');
  if (erros.length) {
    console.error('[smoke] ' + erros.length + ' falha(s):');
    erros.forEach(e => console.error('  - ' + e));
    process.exit(1);
  } else {
    console.log('[smoke] TODOS OS TESTES PASSARAM');
    process.exit(0);
  }
}

main().catch(e => {
  console.error('[smoke] ERRO FATAL:', e && (e.stack || e.message) || e);
  process.exit(1);
});
