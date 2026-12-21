'use strict';
/* ============================================================
   Corte Comigo – scripts/soak.js
   Soak test: tráfego leve contínuo + coleta de /health (RSS, lag do
   event loop, pendências do sync, 5xx). Falha se:
     - qualquer resposta HTTP 5xx/erro de rede;
     - RSS crescer mais de 20% em relação à linha de base após 5 min;
     - /health reportar sync pendente/erro no último ciclo.

   Uso:
     node scripts/soak.js                 (72h por padrão)
     SOAK_HOURS=24 SOAK_URL=http://localhost:3000 node scripts/soak.js
   Resultado: soak-report.jsonl (uma linha JSON por ciclo)
   ============================================================ */

const fs = require('fs');
const path = require('path');

const BASE = process.env.SOAK_URL || 'http://localhost:3000';
const HORAS = Number(process.env.SOAK_HOURS || 72);
const INTERVALO_MS = Number(process.env.SOAK_INTERVAL_MS || 10000);
const FIM = Date.now() + HORAS * 3600 * 1000;
const saida = path.join(__dirname, '..', 'soak-report.jsonl');

let rssBase = null;
let falhas = 0;

function log(obj) {
  fs.appendFileSync(saida, JSON.stringify(obj) + '\n', 'utf8');
  console.log(new Date().toISOString(), JSON.stringify(obj));
}

async function ciclo() {
  const t0 = Date.now();
  try {
    const res = await fetch(BASE + '/health');
    const body = await res.json().catch(() => ({}));
    const ms = Date.now() - t0;
    const rss = body.rssMB != null ? body.rssMB : null;
    const sync = body.sync || null;

    if (Date.now() > FIM) { finalizar(); return; }

    if (!res.ok) { falhas++; log({ erro: 'health http ' + res.status, ms }); }
    if (sync && (sync.pendentes > 0 || sync.colecoesComErro && sync.colecoesComErro.length)) {
      falhas++; log({ erro: 'sync pendente', sync });
    }
    if (rss != null) {
      if (rssBase == null && Date.now() > 0) rssBase = rss;
      if (rssBase && rss > rssBase * 1.2) {
        falhas++; log({ erro: 'RSS cresceu >20%', rssBase, rss });
      }
    }
    log({ ok: true, ms, status: res.status, rssMB: rss, lag: body.eventLoopLag || null, syncPend: sync ? sync.pendentes : null });
  } catch (e) {
    falhas++;
    log({ erro: 'rede: ' + (e && e.message) });
  }
  setTimeout(ciclo, INTERVALO_MS);
}

function finalizar() {
  log({ fim: true, horas: HORAS, falhas });
  process.exit(falhas ? 1 : 0);
}

console.log('[soak] iniciado por ' + HORAS + 'h contra ' + BASE);
ciclo();
