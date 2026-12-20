'use strict';
/* ============================================================
   Corte Comigo – observability.js (Pessoa C)
   Métricas leves em memória: RPS, latência p50/p95/p99, 5xx, 429
   e event loop lag (perf_hooks.monitorEventLoopDelay).

   API:
     onRequest(req, res)               -> pluga no server.js (/metrics)
     registrar(req, status, duracaoMs) -> registra uma requisição
     snapshot()                        -> objeto com as métricas
     reset()                           -> zera contadores
     renderMetrics()                   -> texto Prometheus (/metrics)
   ============================================================ */

const { monitorEventLoopDelay } = require('perf_hooks');

const MAX_AMOSTRAS = 5000;
let _inicio = Date.now();

let _total = 0;
let _status5xx = 0;
let _status429 = 0;
let _erroRede = 0;
let _status = new Map();
let _rotas = new Map();
let _durs = [];
let _cursor = 0;

const _lag = monitorEventLoopDelay({ resolution: 20 });
try { _lag.enable(); } catch (e) { /* ambiente sem suporte */ }

function _bucketRota(url) {
  const s = String(url || '/');
  const p = s.split('?')[0];
  if (p === '/api/rpc') return '/api/rpc';
  if (p.startsWith('/api/super-admin/')) return '/api/super-admin/*';
  if (p.startsWith('/api/')) return '/api/*';
  const ext = (p.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
  if (['.js', '.css', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.ico'].includes(ext)) return 'estatico' + ext;
  return '/';
}

function registrar(req, status, duracaoMs) {
  try {
    const st = Number(status) || 0;
    const dur = Math.max(0, Number(duracaoMs) || 0);
    _total++;
    if (st >= 500) _status5xx++;
    if (st === 429) _status429++;
    _status.set(st, (_status.get(st) || 0) + 1);

    const rota = _bucketRota(req && req.url);
    let r = _rotas.get(rota);
    if (!r) { r = { total: 0, s5xx: 0, s429: 0, somaMs: 0 }; _rotas.set(rota, r); }
    r.total++;
    if (st >= 500) r.s5xx++;
    if (st === 429) r.s429++;
    r.somaMs += dur;

    if (_durs.length < MAX_AMOSTRAS) _durs.push(dur);
    else { _durs[_cursor] = dur; _cursor = (_cursor + 1) % MAX_AMOSTRAS; }
  } catch (e) { /* métrica nunca derruba requisição */ }
}

function onRequest(req, res) {
  const inicio = process.hrtime.bigint();
  let fim = false;
  const concluir = () => {
    if (fim) return;
    fim = true;
    const ms = Number(process.hrtime.bigint() - inicio) / 1e6;
    registrar(req, res.statusCode, ms);
  };
  res.once('finish', concluir);
  res.once('close', () => {
    if (!res.writableFinished) { _erroRede++; concluir(); }
  });
}

function _percentil(ordenado, p) {
  if (!ordenado.length) return 0;
  const idx = Math.min(ordenado.length - 1, Math.max(0, Math.ceil((p / 100) * ordenado.length) - 1));
  return ordenado[idx];
}

function _lagMs() {
  try {
    const ms = v => (Number.isFinite(v) ? v / 1e6 : 0);
    return {
      p50: Number(ms(_lag.percentile(50)).toFixed(3)),
      p95: Number(ms(_lag.percentile(95)).toFixed(3)),
      p99: Number(ms(_lag.percentile(99)).toFixed(3)),
      max: Number(ms(_lag.max).toFixed(3))
    };
  } catch (e) {
    return { p50: 0, p95: 0, p99: 0, max: 0 };
  }
}

function snapshot() {
  const agora = Date.now();
  const decorridoMs = Math.max(1, agora - _inicio);
  const ordenado = _durs.slice().sort((a, b) => a - b);
  const lat = {
    p50: Number(_percentil(ordenado, 50).toFixed(2)),
    p95: Number(_percentil(ordenado, 95).toFixed(2)),
    p99: Number(_percentil(ordenado, 99).toFixed(2)),
    max: Number((ordenado[ordenado.length - 1] || 0).toFixed(2))
  };
  const lag = _lagMs();
  const status = {};
  for (const [k, v] of _status) status[k] = v;
  return {
    uptimeSec: Number((decorridoMs / 1000).toFixed(1)),
    rps: Number((_total / (decorridoMs / 1000)).toFixed(2)),
    total: _total,
    status5xx: _status5xx,
    status429: _status429,
    s5xx: _status5xx,
    s429: _status429,
    errosRede: _erroRede,
    p50: lat.p50,
    p95: lat.p95,
    p99: lat.p99,
    latencia: lat,
    eventLoopLagP99Ms: lag.p99,
    eventLoopLag: lag,
    status,
    rotas: Object.fromEntries(Array.from(_rotas.entries()).map(([k, v]) => [k, {
      total: v.total, s5xx: v.s5xx, s429: v.s429,
      mediaMs: Number((v.somaMs / Math.max(1, v.total)).toFixed(2))
    }])),
    memoriaMB: Number((process.memoryUsage().rss / 1048576).toFixed(1))
  };
}

function reset() {
  _inicio = Date.now();
  _total = 0; _status5xx = 0; _status429 = 0; _erroRede = 0;
  _status = new Map();
  _rotas = new Map();
  _durs = [];
  _cursor = 0;
  try { _lag.reset(); } catch (e) { /* opcional */ }
}

function renderMetrics() {
  const s = snapshot();
  const linhas = [
    '# HELP cc_uptime_seconds Tempo desde o boot/reset.',
    '# TYPE cc_uptime_seconds gauge',
    'cc_uptime_seconds ' + s.uptimeSec,
    '# HELP cc_requests_total Total de requisições registradas.',
    '# TYPE cc_requests_total counter',
    'cc_requests_total ' + s.total,
    '# HELP cc_requests_rps Requisições por segundo (média).',
    '# TYPE cc_requests_rps gauge',
    'cc_requests_rps ' + s.rps,
    '# HELP cc_responses_5xx_total Respostas 5xx.',
    '# TYPE cc_responses_5xx_total counter',
    'cc_responses_5xx_total ' + s.status5xx,
    '# HELP cc_responses_429_total Respostas 429.',
    '# TYPE cc_responses_429_total counter',
    'cc_responses_429_total ' + s.status429,
    '# HELP cc_request_duration_ms Latência das requisições em ms.',
    '# TYPE cc_request_duration_ms gauge',
    'cc_request_duration_ms{quantile="0.5"} ' + s.latencia.p50,
    'cc_request_duration_ms{quantile="0.95"} ' + s.latencia.p95,
    'cc_request_duration_ms{quantile="0.99"} ' + s.latencia.p99,
    'cc_request_duration_ms{quantile="1"} ' + s.latencia.max,
    '# HELP cc_event_loop_lag_ms Event loop lag em ms.',
    '# TYPE cc_event_loop_lag_ms gauge',
    'cc_event_loop_lag_ms{quantile="0.5"} ' + s.eventLoopLag.p50,
    'cc_event_loop_lag_ms{quantile="0.95"} ' + s.eventLoopLag.p95,
    'cc_event_loop_lag_ms{quantile="0.99"} ' + s.eventLoopLag.p99,
    'cc_event_loop_lag_ms{quantile="1"} ' + s.eventLoopLag.max,
    '# HELP cc_memory_rss_mb Memória RSS em MB.',
    '# TYPE cc_memory_rss_mb gauge',
    'cc_memory_rss_mb ' + s.memoriaMB
  ];
  for (const [rota, r] of Object.entries(s.rotas)) {
    const label = String(rota).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    linhas.push('cc_route_requests_total{route="' + label + '"} ' + r.total);
    linhas.push('cc_route_responses_5xx_total{route="' + label + '"} ' + r.s5xx);
  }
  return linhas.join('\n') + '\n';
}

module.exports = {
  onRequest,
  registrar,
  snapshot,
  reset,
  renderMetrics
};
