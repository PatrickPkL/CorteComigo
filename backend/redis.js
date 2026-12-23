'use strict';
/* ============================================================
   Corte Comigo – backend/redis.js (STUB D1)
   Cliente Redis único (ioredis), nunca lança exceção.
   Quando REDIS_ENABLED=0 ou Redis indisponível -> getRedis() retorna null.
   ============================================================ */

let _cliente = null;
let _pronto = false;
let _tentou = false;

function getRedis() {
  if (process.env.REDIS_ENABLED === '0') return null;
  if (!_tentou) {
    _tentou = true;
    try {
      const IORedis = require('ioredis');
      _cliente = new IORedis(process.env.REDIS_URL || 'redis://localhost:6379', {
        lazyConnect: true,
        connectTimeout: 1500,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
        retryStrategy: (t) => Math.min(t * 200 + Math.random() * 300, 3000)
      });
      _cliente.on('ready', () => { _pronto = true; });
      _cliente.on('error', () => { /* nunca lança */ });
      _cliente.connect();
    } catch (e) {
      _cliente = null;
      _pronto = false;
    }
  }
  return _cliente;
}

function isRedisReady() {
  return _pronto;
}

module.exports = { getRedis, isRedisReady };
