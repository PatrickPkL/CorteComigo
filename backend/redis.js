'use strict';
/* ============================================================
   Corte Comigo – backend/redis.js (REAL)
   Cliente Redis único (ioredis), nunca lança exceção.
   Circuit breaker: ~5 falhas seguidas → indisponível ~5 s;
   evento 'ready' zera o breaker. REDIS_ENABLED=0 → null.
   ============================================================ */

const CIRCUIT_FALHAS_LIMITE = 5;
const CIRCUIT_INDISPONIVEL_MS = 5000;

let _cliente = null;
let _pronto = false;
let _tentou = false;
let _falhasSeguidas = 0;
let _indisponivelAte = 0;

function _registrarFalha() {
  _falhasSeguidas++;
  if (_falhasSeguidas >= CIRCUIT_FALHAS_LIMITE) {
    _indisponivelAte = Date.now() + CIRCUIT_INDISPONIVEL_MS;
  }
}

function _zerarBreaker() {
  _falhasSeguidas = 0;
  _indisponivelAte = 0;
  _pronto = true;
}

function _circuitoAberto() {
  return Date.now() < _indisponivelAte;
}

function _criarCliente() {
  const IORedis = require('ioredis');
  const cli = new IORedis(process.env.REDIS_URL || 'redis://localhost:6379', {
    lazyConnect: true,
    connectTimeout: 1500,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    retryStrategy: (t) => Math.min(t * 200 + Math.random() * 300, 3000)
  });

  cli.on('ready', () => {
    _zerarBreaker();
    _pronto = true;
  });

  cli.on('error', () => {
    /* Listener sempre tratado: nunca deixa o processo cair por erro do Redis. */
    _registrarFalha();
    _pronto = false;
  });

  cli.on('close', () => {
    _pronto = false;
  });

  return cli;
}

function getRedis() {
  if (process.env.REDIS_ENABLED === '0') return null;
  if (_circuitoAberto()) return null;

  if (!_tentou) {
    _tentou = true;
    try {
      _cliente = _criarCliente();
      /* connect() retorna promise; capturar rejeição para nunca deixar
         unhandled rejection quando a porta está morta / Redis off. */
      _cliente.connect().catch(() => {
        _registrarFalha();
        _pronto = false;
      });
    } catch (e) {
      _cliente = null;
      _pronto = false;
      _registrarFalha();
    }
  }

  return _cliente;
}

function isRedisReady() {
  return _pronto && !_circuitoAberto();
}

module.exports = { getRedis, isRedisReady };
