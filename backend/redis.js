'use strict';
/* ============================================================
   Corte Comigo – backend/redis.js
   Cliente Redis ÚNICO (ioredis) com contrato fail-open.

   Regras do contrato (docs/REDIS-CONTRATO.md):
   - REDIS_ENABLED != "1"  -> getRedis() retorna null na hora (sem conexão).
   - Redis fora/erro       -> NUNCA lança exceção para o chamador;
                              cache/rate limit caem no fallback em memória.
   - Circuit breaker       -> ~5 falhas seguidas = indisponível por ~5 s.
   - BullMQ                -> conexão própria com maxRetriesPerRequest: null.
   ============================================================ */

const Redis = require('ioredis');

const PREFIX = 'cc:v1:';
const BREAKER_FAILS = 5;
const BREAKER_MS = 5000;
const CONNECT_TIMEOUT_MS = 1500;

function enabled() {
  return String(process.env.REDIS_ENABLED || '0') === '1';
}

function url() {
  return process.env.REDIS_URL || 'redis://127.0.0.1:6379';
}

let _client = null;
let _bull = null;
let _fails = 0;
let _breakerUntil = 0;
let _warnedOff = false;

function breakerOpen() {
  return Date.now() < _breakerUntil;
}

function baseOptions(extra) {
  return Object.assign({
    lazyConnect: true,
    connectTimeout: CONNECT_TIMEOUT_MS,
    enableOfflineQueue: false,
    enableReadyCheck: true,
    maxRetriesPerRequest: 1,
    keepAlive: 30000,
    retryStrategy(times) {
      // jitter para evitar "thundering herd" quando o Redis volta
      return Math.min(times * 200 + Math.floor(Math.random() * 300), 3000);
    }
  }, extra || {});
}

function attachLogs(client, nome) {
  client.on('ready', () => {
    _fails = 0;
    _breakerUntil = 0;
    console.log('[Redis] ready (' + nome + ')');
  });
  client.on('error', (err) => {
    const code = String((err && (err.code || err.message)) || '');
    const conexao = /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|EPIPE|NR_CLOSED/.test(code);
    if (conexao) {
      _fails++;
      if (_fails >= BREAKER_FAILS) {
        _breakerUntil = Date.now() + BREAKER_MS;
        if (_fails === BREAKER_FAILS) {
          console.warn('[Redis] indisponível — fallback em memória por ' + BREAKER_MS + 'ms');
        }
      }
    }
    // listener SEMPRE tratado: sem isto o processo cai em erro de conexão
    if (process.env.REDIS_DEBUG === '1') {
      console.warn('[Redis] error:', (err && err.message) || err);
    }
  });
}

function getRedis() {
  if (!enabled()) {
    if (!_warnedOff) {
      _warnedOff = true;
      console.log('[Redis] REDIS_ENABLED=0 — usando fallback em memória');
    }
    return null;
  }
  if (breakerOpen()) return null;

  if (!_client) {
    _client = new Redis(url(), baseOptions());
    attachLogs(_client, 'app');
  }
  if (_client.status === 'wait') {
    _client.connect().catch(() => { /* fail-open */ });
  }
  return _client;
}

function isRedisReady() {
  return !!(enabled() && !breakerOpen() && _client && _client.status === 'ready');
}

/* Conexão dedicada do BullMQ. BullMQ exige maxRetriesPerRequest: null. */
function getBullConnection() {
  if (!enabled()) return null;
  if (!_bull) {
    _bull = new Redis(url(), baseOptions({
      lazyConnect: false,
      maxRetriesPerRequest: null,
      enableOfflineQueue: true,
      enableReadyCheck: false
    }));
    attachLogs(_bull, 'bullmq');
  }
  return _bull;
}

function aguardarReady(c, ms) {
  return new Promise((resolve) => {
    if (!c || c.status === 'ready') return resolve(!!c);
    let done = false;
    const fim = setTimeout(() => { if (!done) { done = true; resolve(false); } }, ms);
    c.once('ready', () => { if (!done) { done = true; clearTimeout(fim); resolve(true); } });
  });
}

async function connect() {
  const c = getRedis();
  if (!c) return null;
  if (c.status === 'wait') {
    try { await c.connect(); } catch (e) { /* fail-open */ }
  }
  await aguardarReady(c, CONNECT_TIMEOUT_MS + 500);
  return c;
}

async function disconnect() {
  const fechar = async (c) => {
    if (!c) return;
    try { await c.quit(); } catch (e) { try { c.disconnect(); } catch (e2) { /* noop */ } }
  };
  await fechar(_client);
  await fechar(_bull);
  _client = null;
  _bull = null;
}

async function healthCheck() {
  if (!isRedisReady()) return false;
  try {
    const pong = await Promise.race([
      _client.ping(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 800))
    ]);
    return pong === 'PONG';
  } catch (e) {
    return false;
  }
}

async function getMemoryInfo() {
  if (!isRedisReady()) return null;
  try {
    const info = await _client.info('memory');
    const pick = (re) => { const m = info.match(re); return m ? m[1] : 'unknown'; };
    return {
      used: pick(/used_memory_human:(\S+)/),
      peak: pick(/used_memory_peak_human:(\S+)/),
      max: pick(/maxmemory_human:(\S+)/),
      fragmentationRatio: parseFloat(pick(/mem_fragmentation_ratio:(\S+)/))
    };
  } catch (e) {
    return null;
  }
}

function stats() {
  return {
    enabled: enabled(),
    ready: isRedisReady(),
    breakerOpen: breakerOpen(),
    failures: _fails,
    status: _client ? _client.status : 'off'
  };
}

/* Inicia a conexão em background quando o Redis está ligado: o boot não
   espera, mas na primeira requisição o cliente já costuma estar "ready". */
if (enabled()) {
  try { getRedis(); } catch (e) { /* fail-open */ }
}

module.exports = {
  PREFIX,
  getRedis,
  isRedisReady,
  getBullConnection,
  connect,
  disconnect,
  healthCheck,
  getMemoryInfo,
  stats,
  createRedisClient: (options) => new Redis(url(), baseOptions(options)),
  get redis() { return getRedis(); }
};
