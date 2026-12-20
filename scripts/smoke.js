#!/usr/bin/env node
'use strict';
/* ============================================================
   Corte Comigo – scripts/smoke.js
   Smoke test pós-deploy / pós-rollback (Node 18+ fetch, sem deps).

   Uso:
     node scripts/smoke.js
     BASE_URL=https://app.exemplo.com node scripts/smoke.js
     node scripts/smoke.js https://app.exemplo.com

   Sai com código 0 se todos os checks passarem; 1 caso contrário.
   Redis fora NÃO derruba o smoke: /health continua 200 e /health/redis
   mostra o estado (ready:false) — é o comportamento fail-open esperado.
   ============================================================ */

const BASE = String(process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const TIMEOUT_MS = Math.max(1000, Number(process.env.SMOKE_TIMEOUT_MS || 8000));
const resultados = [];

function log(msg) { process.stdout.write(msg + '\n'); }

async function req(metodo, caminho, opcoes) {
  const o = Object.assign({ method: metodo, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'manual' }, opcoes || {});
  const resp = await fetch(BASE + caminho, o);
  const texto = await resp.text();
  let json = null;
  try { json = JSON.parse(texto); } catch (e) { /* não-JSON */ }
  return { status: resp.status, headers: resp.headers, texto, json };
}

async function check(nome, fn) {
  const t = Date.now();
  try {
    const r = await fn();
    const ok = !!(r && r.ok);
    resultados.push({ nome, ok, detalhe: (r && r.detalhe) || '', ms: Date.now() - t });
    log((ok ? 'PASS' : 'FAIL') + '  ' + nome + '  (' + (Date.now() - t) + 'ms)' + (r && r.detalhe ? ' — ' + r.detalhe : ''));
  } catch (e) {
    resultados.push({ nome, ok: false, detalhe: (e && e.message) || String(e), ms: Date.now() - t });
    log('FAIL  ' + nome + '  — ' + ((e && e.message) || e));
  }
}

(async () => {
  log('Smoke Corte Comigo → ' + BASE);
  log('');

  await check('1. GET /health → 200', async () => {
    const r = await req('GET', '/health');
    return { ok: r.status === 200 && r.json && r.json.ok === true, detalhe: 'status=' + r.status };
  });

  await check('2. GET /health/redis → 200 (estado visível)', async () => {
    const r = await req('GET', '/health/redis');
    const j = r.json || {};
    const visivel = typeof j.enabled === 'boolean' && typeof j.ready === 'boolean';
    return {
      ok: r.status === 200 && visivel,
      detalhe: 'status=' + r.status + ' enabled=' + j.enabled + ' ready=' + j.ready + ' fallback=' + j.fallback
    };
  });

  await check('3. GET /api/versao → 200', async () => {
    const r = await req('GET', '/api/versao');
    const j = r.json || {};
    return { ok: r.status === 200 && !!j.deploy, detalhe: 'status=' + r.status + ' versao=' + (j.versao || '?') };
  });

  await check('4. Catálogo público → 200', async () => {
    let r = await req('GET', '/catalogo');
    if (r.status === 404) r = await req('GET', '/public/catalogo.html');
    const tipoOk = String(r.headers.get('content-type') || '').includes('text/html');
    return { ok: (r.status === 200 || r.status === 304) && tipoOk, detalhe: 'status=' + r.status };
  });

  await check('5. RPC de leitura pública → 200', async () => {
    const body = JSON.stringify({ method: 'listarLojasPublicas', args: [] });
    let r = await req('POST', '/api/rpc', { headers: { 'Content-Type': 'application/json' }, body });
    if (r.status === 429) {
      await new Promise(res => setTimeout(res, 1200));
      r = await req('POST', '/api/rpc', { headers: { 'Content-Type': 'application/json' }, body });
    }
    return { ok: r.status === 200 && r.json && r.json.ok === true, detalhe: 'status=' + r.status };
  });

  await check('6. Webhook com assinatura inválida → 4xx (fail-closed)', async () => {
    const body = JSON.stringify({ type: 'payment', data: { id: 'smoke-invalido' } });
    const r = await req('POST', '/webhooks/mercadopago', {
      headers: {
        'Content-Type': 'application/json',
        'x-signature': 'ts=' + Math.floor(Date.now() / 1000) + ',v1=0000000000000000000000000000000000000000000000000000000000000000',
        'x-request-id': 'smoke-' + Date.now()
      },
      body
    });
    const erro = (r.json && r.json.error) || '';
    const failClosedSemSegredo = r.status === 503 && /não configurado/i.test(erro);
    return {
      ok: (r.status >= 400 && r.status < 500) || failClosedSemSegredo,
      detalhe: 'status=' + r.status + (failClosedSemSegredo ? ' (segredo do webhook não configurado — fail-closed)' : '')
    };
  });

  const falhas = resultados.filter(x => !x.ok);
  log('');
  log('Resultado: ' + (resultados.length - falhas.length) + '/' + resultados.length + ' verdes' +
    (falhas.length ? ' — FALHAS: ' + falhas.map(f => f.nome).join('; ') : ''));
  process.exit(falhas.length ? 1 : 0);
})().catch(e => {
  console.error('Smoke abortado:', (e && e.message) || e);
  process.exit(1);
});
