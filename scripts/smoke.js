#!/usr/bin/env node
'use strict';

const BASE_URL = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');

async function check(name, fn) {
  try {
    const r = await fn();
    console.log('OK  ' + name + (r && r.note ? ' - ' + r.note : ''));
    return { name, ok: true };
  } catch (e) {
    console.error('ERR ' + name + ' - ' + (e && e.message ? e.message : e));
    return { name, ok: false, error: String(e && e.message || e) };
  }
}

async function get(path, opts) {
  const res = await fetch(BASE_URL + path, Object.assign({ method: 'GET' }, opts || {}));
  const text = await res.text();
  return { res, text };
}

async function main() {
  const results = [];

  results.push(await check('GET /health -> 200', async () => {
    const { res } = await get('/health');
    if (res.status !== 200) throw new Error('status ' + res.status);
  }));

  results.push(await check('GET /health/redis -> 200 (estado visivel)', async () => {
    const { res, text } = await get('/health/redis');
    if (res.status !== 200) throw new Error('status ' + res.status + ' body=' + text.slice(0, 200));
  }));

  results.push(await check('GET /api/versao -> 200', async () => {
    const { res, text } = await get('/api/versao');
    if (res.status !== 200) throw new Error('status ' + res.status);
    return { note: text.slice(0, 80) };
  }));

  results.push(await check('Catalogo publico -> 200', async () => {
    const { res, text } = await get('/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'listarLojasPublicas', args: {} }) });
    if (res.status !== 200) throw new Error('status ' + res.status + ' body=' + text.slice(0, 200));
  }));

  results.push(await check('RPC leitura -> 200', async () => {
    const { res, text } = await get('/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'getLoja', args: { id: 1 } }) });
    if (res.status !== 200 && res.status !== 404) throw new Error('status inesperado ' + res.status + ' body=' + text.slice(0, 200));
    return { note: 'status ' + res.status + ' (200/404 aceitavel)' };
  }));

  results.push(await check('Webhook assinatura invalida -> 4xx', async () => {
    const { res, text } = await get('/webhooks/mercadopago', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': 'invalid', 'x-request-id': 'smoke-test' },
      body: JSON.stringify({ type: 'payment', data: { id: '1' } })
    });
    if (res.status < 400 || res.status >= 500) throw new Error('esperava 4xx, veio ' + res.status + ' body=' + text.slice(0, 200));
    return { note: 'status ' + res.status };
  }));

  const failed = results.filter(r => !r.ok);
  console.log('');
  console.log((results.length - failed.length) + '/' + results.length + ' checks passaram');
  if (failed.length) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
