'use strict';
/* ============================================================
   Corte Comigo – backend/metrics.js
   Métricas leves de processo para /health e para os testes de carga:
     - atraso do event loop (monitorEventLoopDelay)
     - RSS / heap
     - contadores de requisições e erros 5xx
     - uptime
   Sem dependências externas.
   ============================================================ */

const { monitorEventLoopDelay } = require('perf_hooks');

let _lag = null;
try {
  _lag = monitorEventLoopDelay({ resolution: 20 });
  _lag.enable();
} catch (e) { _lag = null; }

const _req = { total: 0, erros5xx: 0 };

function contarRequisicao(status) {
  _req.total++;
  if (Number(status) >= 500) _req.erros5xx++;
}

function snapshot() {
  let lag = null;
  if (_lag) {
    try {
      lag = {
        p50ms: Number((_lag.percentile(50) / 1e6).toFixed(1)),
        p99ms: Number((_lag.percentile(99) / 1e6).toFixed(1)),
        maxMs: Number((_lag.max / 1e6).toFixed(1))
      };
    } catch (e) { lag = null; }
  }
  const mem = process.memoryUsage();
  return {
    uptimeS: Math.round(process.uptime()),
    rssMB: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
    heapUsedMB: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
    eventLoopLag: lag,
    requisicoes: _req.total,
    erros5xx: _req.erros5xx
  };
}

module.exports = { snapshot, contarRequisicao };
