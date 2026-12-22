'use strict';

const { monitorEventLoopDelay } = require('perf_hooks');

const histogram = monitorEventLoopDelay({ resolution: 20 });
histogram.enable();

const state = {
  startedAt: Date.now(),
  total: 0,
  errors5xx: 0,
  status429: 0,
  durations: []
};

const MAX_SAMPLES = 5000;

function registrar(req, status, duracaoMs) {
  state.total += 1;
  if (status >= 500) state.errors5xx += 1;
  if (status === 429) state.status429 += 1;
  const dur = Number(duracaoMs);
  if (Number.isFinite(dur) && dur >= 0) {
    state.durations.push(dur);
    if (state.durations.length > MAX_SAMPLES) {
      state.durations.splice(0, state.durations.length - MAX_SAMPLES);
    }
  }
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return +sorted[idx].toFixed(3);
}

function snapshot() {
  const now = Date.now();
  const uptimeSec = Math.max(0.001, (now - state.startedAt) / 1000);
  const sorted = state.durations.slice().sort((a, b) => a - b);
  const eventLoopLagP99Ms = +(histogram.percentile(99) / 1e6).toFixed(3);
  return {
    uptimeSec: +uptimeSec.toFixed(3),
    rps: +(state.total / uptimeSec).toFixed(3),
    total: state.total,
    errors5xx: state.errors5xx,
    status429: state.status429,
    p50_ms: percentile(sorted, 50),
    p95_ms: percentile(sorted, 95),
    p99_ms: percentile(sorted, 99),
    eventLoopLagP99Ms,
    samples: sorted.length,
    since: new Date(state.startedAt).toISOString()
  };
}

function reset() {
  state.startedAt = Date.now();
  state.total = 0;
  state.errors5xx = 0;
  state.status429 = 0;
  state.durations.length = 0;
  histogram.reset();
}

module.exports = { registrar, snapshot, reset };
