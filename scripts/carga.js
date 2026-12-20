#!/usr/bin/env node
'use strict';
/* ============================================================
   Corte Comigo – scripts/carga.js
   Roda 3 cenários com autocannon e gera relatório Markdown em docs/.

   Uso:
     BASE_URL=http://127.0.0.1:3000 node scripts/carga.js
     node scripts/carga.js https://app.exemplo.com

   Durações (default = sprint):
     CARGA_LEVE_S=180  CARGA_PICO_S=120  CARGA_WEBHOOK_S=60
   Para fumaça rápida: CARGA_LEVE_S=5 CARGA_PICO_S=5 CARGA_WEBHOOK_S=3

   Cenários:
     Leve    : GET  /api/versao          50 RPS
     Pico    : GET  /api/versao         200 RPS
     Webhook : POST /webhooks/mercadopago 50 RPS (assinatura inválida;
               esperado 4xx/503 fail-closed, nunca 2xx nem 5xx inesperado)
   Coleta p50/p95/p99, RPS, 5xx, 429 e eventLoopLag p99 via /metrics.
   ============================================================ */

const fs = require('fs');
const path = require('path');
const autocannon = require('autocannon');

const BASE = String(process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const RAIZ = path.join(__dirname, '..');
const DATA = new Date().toISOString().slice(0, 10);
const RELATORIO = process.env.CARGA_REPORT || path.join(RAIZ, 'docs', 'carga-' + DATA + '.md');

function envSeg(nome, padrao) {
  const v = Number(process.env[nome]);
  return Number.isFinite(v) && v > 0 ? v : padrao;
}

function n(v, casas) {
  const x = Number(v);
  if (!Number.isFinite(x)) return 'n/d';
  return x.toFixed(casas == null ? 2 : casas);
}

async function lerMetricas() {
  try {
    const r = await fetch(BASE + '/metrics', { signal: AbortSignal.timeout(5000) });
    if (r.status !== 200) return null;
    const txt = await r.text();
    const pick = (nome) => {
      const m = txt.match(new RegExp('^' + nome + '\\{quantile="([^"]+)"\\}\\s+([0-9.eE+-]+)', 'm'));
      return m ? Number(m[2]) : null;
    };
    return {
      lagP99: pick('cc_event_loop_lag_ms'),
      p99: pick('cc_request_duration_ms'),
      total: Number((txt.match(/^cc_requests_total\s+([0-9.eE+-]+)/m) || [])[1] || NaN),
      s5xx: Number((txt.match(/^cc_responses_5xx_total\s+([0-9.eE+-]+)/m) || [])[1] || NaN),
      s429: Number((txt.match(/^cc_responses_429_total\s+([0-9.eE+-]+)/m) || [])[1] || NaN)
    };
  } catch (e) {
    return null;
  }
}

function rodar(opcoes) {
  return new Promise((resolve, reject) => {
    const inst = autocannon(opcoes, (err, result) => {
      if (err) return reject(err);
      resolve(result);
    });
    inst.on('error', () => { /* capturado no callback */ });
  });
}

function contarStatus(result) {
  const out = {};
  const stats = result.statusCodeStats || {};
  for (const k of Object.keys(stats)) {
    if (stats[k] && stats[k].count != null) out[k] = stats[k].count;
  }
  return out;
}

(async () => {
  const cenarios = [
    {
      nome: 'Leve', metodo: 'GET', caminho: '/api/versao',
      rps: 50, conexoes: 10, duracao: envSeg('CARGA_LEVE_S', 180), corpo: null,
      esperado: '2xx (0 5xx).'
    },
    {
      nome: 'Pico', metodo: 'GET', caminho: '/api/versao',
      rps: 200, conexoes: 20, duracao: envSeg('CARGA_PICO_S', 120), corpo: null,
      esperado: '2xx (0 5xx); p95 < 800 ms; eventLoopLag p99 < 50 ms.'
    },
    {
      nome: 'Webhook', metodo: 'POST', caminho: '/webhooks/mercadopago',
      rps: 50, conexoes: 5, duracao: envSeg('CARGA_WEBHOOK_S', 60),
      corpo: JSON.stringify({ type: 'payment', data: { id: 'carga-invalido' } }),
      cabecalhos: {
        'content-type': 'application/json',
        'x-signature': 'ts=' + Math.floor(Date.now() / 1000) + ',v1=' + '0'.repeat(64),
        'x-request-id': 'carga-' + Date.now()
      },
      esperado: 'Assinatura inválida: 4xx (ou 503 fail-closed sem segredo); 0 5xx inesperado.'
    }
  ];

  const linhas = [];
  linhas.push('# Relatório de carga — Corte Comigo');
  linhas.push('');
  linhas.push('- **Data:** ' + new Date().toISOString());
  linhas.push('- **Alvo:** `' + BASE + '`');
  let versaoAc = '?';
  try { versaoAc = require('autocannon/package.json').version || '?'; } catch (e) { /* export map */ }
  linhas.push('- **Ferramenta:** autocannon ' + versaoAc);
  linhas.push('- **Node:** ' + process.version);
  linhas.push('');

  const antes = await lerMetricas();
  if (!antes) linhas.push('> `/metrics` indisponível no alvo — eventLoopLag p99 não coletado.');
  linhas.push('');

  const resumos = [];
  for (const c of cenarios) {
    const mAntes = await lerMetricas();
    process.stdout.write('[' + c.nome + '] ' + c.metodo + ' ' + c.caminho + ' @ ' + c.rps + ' RPS por ' + c.duracao + 's...\n');
    const opts = {
      url: BASE + c.caminho,
      method: c.metodo,
      connections: c.conexoes,
      duration: c.duracao,
      overallRate: c.rps,
      timeout: 15,
      headers: Object.assign({ 'accept-encoding': 'identity' }, c.cabecalhos || {})
    };
    if (c.corpo) opts.body = c.corpo;
    const result = await rodar(opts);
    const mDepois = await lerMetricas();
    const status = contarStatus(result);
    const lat = result.latency || {};
    /* autocannon expõe p50/p90/p97.5/p99 (não p95): usamos p97,5 como
       aproximação conservadora para o p95, documentada no relatório. */
    const p95 = lat.p95 != null ? lat.p95 : lat.p97_5;
    const s5xxMetrica = (mAntes && mDepois && Number.isFinite(mAntes.s5xx) && Number.isFinite(mDepois.s5xx))
      ? Math.max(0, mDepois.s5xx - mAntes.s5xx) : null;
    const s429Metrica = (mAntes && mDepois && Number.isFinite(mAntes.s429) && Number.isFinite(mDepois.s429))
      ? Math.max(0, mDepois.s429 - mAntes.s429) : null;
    const lagP99 = mDepois && mDepois.lagP99 != null ? mDepois.lagP99 : null;

    const resumo = {
      nome: c.nome, rota: c.caminho, alvoRps: c.rps, duracao: c.duracao,
      rpsMedio: result.requests && result.requests.average,
      total: result.requests && result.requests.total,
      p50: lat.p50,
      p90: lat.p90,
      p95,
      p95Exato: lat.p95 != null,
      p99: lat.p99,
      non2xx: result.non2xx,
      s4xx: result['4xx'],
      s5xxAuto: result['5xx'],
      erros: result.errors,
      timeouts: result.timeouts,
      status, s5xxMetrica, s429Metrica, lagP99
    };
    resumos.push(resumo);

    linhas.push('## ' + c.nome);
    linhas.push('');
    linhas.push('- Alvo: ' + c.metodo + ' `' + c.caminho + '` a **' + c.rps + ' RPS** por **' + c.duracao + 's** (' + c.conexoes + ' conexões).');
    linhas.push('- Esperado: ' + c.esperado);
    linhas.push('');
    linhas.push('| Métrica | Valor |');
    linhas.push('|---|---|');
    linhas.push('| RPS médio (alcançado) | ' + n(resumo.rpsMedio) + ' |');
    linhas.push('| Requisições totais | ' + (resumo.total != null ? resumo.total : 'n/d') + ' |');
    linhas.push('| Latência p50 | ' + n(resumo.p50) + ' ms |');
    linhas.push('| Latência p90 | ' + n(resumo.p90) + ' ms |');
    linhas.push('| Latência p95 | ' + n(resumo.p95) + ' ms' + (resumo.p95Exato ? '' : ' (aprox.: p97,5 do autocannon)') + ' |');
    linhas.push('| Latência p99 | ' + n(resumo.p99) + ' ms |');
    linhas.push('| non2xx (autocannon) | ' + (resumo.non2xx != null ? resumo.non2xx : 'n/d') + ' (4xx=' + (resumo.s4xx != null ? resumo.s4xx : 'n/d') + ', 5xx=' + (resumo.s5xxAuto != null ? resumo.s5xxAuto : 'n/d') + ') |');
    linhas.push('| 5xx (delta /metrics) | ' + (s5xxMetrica != null ? s5xxMetrica : 'n/d') + ' |');
    linhas.push('| 429 (delta /metrics) | ' + (s429Metrica != null ? s429Metrica : 'n/d') + ' |');
    linhas.push('| eventLoopLag p99 | ' + (lagP99 != null ? n(lagP99, 3) + ' ms' : 'n/d') + ' |');
    linhas.push('| Erros / timeouts / resets | ' + (resumo.erros || 0) + ' / ' + (resumo.timeouts || 0) + ' / ' + (result.resets || 0) + ' |');
    linhas.push('| Status HTTP | ' + (Object.keys(status).length ? Object.keys(status).map(k => k + '=' + status[k]).join(', ') : 'n/d') + ' |');
    linhas.push('');
    process.stdout.write('  → RPS ' + n(resumo.rpsMedio) + ' | p50 ' + n(resumo.p50) + 'ms | p95~ ' + n(resumo.p95) +
      'ms | p99 ' + n(resumo.p99) + 'ms | non2xx ' + resumo.non2xx + ' (4xx ' + resumo.s4xx + ', 5xx ' + resumo.s5xxAuto +
      ') | lagP99 ' + (lagP99 != null ? n(lagP99, 3) + 'ms' : 'n/d') + '\n');
  }

  linhas.push('## Resumo');
  linhas.push('');
  linhas.push('| Cenário | Alvo RPS | RPS médio | p50 (ms) | p95 (ms)* | p99 (ms) | non2xx (4xx/5xx) | 5xx /metrics | 429 | lag p99 (ms) |');
  linhas.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of resumos) {
    linhas.push('| ' + r.nome + ' | ' + r.alvoRps + ' | ' + n(r.rpsMedio) + ' | ' + n(r.p50) + ' | ' + n(r.p95) + ' | ' +
      n(r.p99) + ' | ' + (r.non2xx != null ? r.non2xx : 'n/d') + ' (' + (r.s4xx != null ? r.s4xx : 'n/d') + '/' + (r.s5xxAuto != null ? r.s5xxAuto : 'n/d') + ')' +
      ' | ' + (r.s5xxMetrica != null ? r.s5xxMetrica : 'n/d') +
      ' | ' + (r.s429Metrica != null ? r.s429Metrica : 'n/d') + ' | ' + (r.lagP99 != null ? n(r.lagP99, 3) : 'n/d') + ' |');
  }
  linhas.push('');
  linhas.push('\\* O autocannon não expõe p95 nativo; a coluna usa p97,5 (aproximação conservadora).');
  linhas.push('> Observação: o Webhook usa assinatura inválida de propósito (fail-closed). Respostas 4xx são o resultado esperado;');
  linhas.push('> se o segredo não estiver configurado no alvo, o retorno é 503 "Webhook não configurado" (também fail-closed).');
  linhas.push('');

  try {
    fs.mkdirSync(path.dirname(RELATORIO), { recursive: true });
    fs.writeFileSync(RELATORIO, linhas.join('\n'), 'utf8');
    process.stdout.write('\nRelatório salvo em ' + RELATORIO + '\n');
  } catch (e) {
    console.error('Falha ao salvar relatório:', (e && e.message) || e);
    process.exitCode = 1;
  }
})().catch(e => {
  console.error('Carga abortada:', (e && e.stack) || e);
  process.exit(1);
});
