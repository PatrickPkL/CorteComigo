#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const BASE_URL = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const outPath = process.env.OUT || path.join(__dirname, '..', 'docs', 'carga-2026-12-19.md');

function runAutocannon(name, args) {
  const cmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const full = ['-y', 'autocannon', ...args];
  console.log('== ' + name);
  console.log([cmd, ...full].join(' '));
  const r = spawnSync(cmd, full, { encoding: 'utf8', env: process.env });
  const out = (r.stdout || '') + (r.stderr || '');
  if (r.status !== 0) {
    return { name, ok: false, error: 'exit ' + r.status, output: out.slice(-4000) };
  }
  return { name, ok: true, output: out };
}

async function getMetrics() {
  try {
    const res = await fetch(BASE_URL + '/metrics');
    const text = await res.text();
    return { status: res.status, body: text.slice(0, 4000) };
  } catch (e) {
    return { status: 0, error: String(e && e.message || e) };
  }
}

function nowIso() { return new Date().toISOString(); }

(async () => {
  const scenarios = [];
  scenarios.push(runAutocannon('Leve 50 RPS / 3 min', ['-c', '20', '-d', '180', '-R', '50', BASE_URL + '/api/versao']));
  scenarios.push(runAutocannon('Pico 200 RPS / 2 min', ['-c', '50', '-d', '120', '-R', '200', BASE_URL + '/api/versao']));
  scenarios.push(runAutocannon('Webhook 50 RPS / 1 min', ['-c', '20', '-d', '60', '-R', '50', '-m', 'POST', '-H', 'content-type=application/json', '-H', 'x-signature=invalid', '-b', '{"type":"payment","data":{"id":"1"}}', BASE_URL + '/webhooks/mercadopago']));

  const metrics = await getMetrics();
  const lines = [];
  lines.push('# Relatorio de Carga');
  lines.push('');
  lines.push('- Data: ' + nowIso());
  lines.push('- Base URL: ' + BASE_URL);
  lines.push('- Ferramenta: autocannon (npx)');
  lines.push('');
  for (const sc of scenarios) {
    lines.push('## ' + sc.name);
    lines.push('');
    lines.push('- Status: ' + (sc.ok ? 'OK' : 'FALHOU'));
    if (sc.error) lines.push('- Erro: ' + sc.error);
    lines.push('');
    lines.push('```');
    lines.push((sc.output || '').trim().slice(-8000));
    lines.push('```');
    lines.push('');
  }
  lines.push('## /metrics (snapshot apos carga)');
  lines.push('');
  lines.push('- Status: ' + metrics.status);
  lines.push('');
  lines.push('```');
  lines.push((metrics.body || metrics.error || '').trim());
  lines.push('```');
  lines.push('');
  lines.push('## Observacoes');
  lines.push('- Coletar p50/p95/p99, RPS, 5xx, 429 e eventLoopLag p99 do /metrics quando disponivel.');
  lines.push('- Se /metrics nao existir (antes da integracao com server.js), registrar como pendente.');

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, lines.join('\n'), 'utf8');
  console.log('Relatorio salvo em: ' + outPath);

  if (scenarios.some(s => !s.ok)) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
