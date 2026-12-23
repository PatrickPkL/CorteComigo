'use strict';
/* ============================================================
   Corte Comigo – backend/queue.js (STUB D1)
   Fila BullMQ ligada ao cliente Redis único de backend/redis.js.
   Sem Redis / REDIS_ENABLED=0 -> getQueue() retorna null.
   ============================================================ */

const redis = require('./redis');

let _queue = null;
let _tentou = false;

function filaHabilitada() {
  return process.env.CC_MAIL_QUEUE === '1' && !!process.env.REDIS_URL && process.env.REDIS_ENABLED !== '0';
}

function getQueue(nome = 'emails') {
  if (!filaHabilitada()) return null;
  if (_tentou) return _queue;
  _tentou = true;
  try {
    const { Queue } = require('bullmq');
    const cli = redis.getRedis();
    if (!cli) return null;
    _queue = new Queue(nome, { connection: cli });
    console.log('[queue] fila (BullMQ) ativada: ' + nome);
  } catch (e) {
    console.warn('[queue] BullMQ indisponível:', e && e.message);
    _queue = null;
  }
  return _queue;
}

async function enqueue(nome, dados, opcoes = {}) {
  const q = getQueue(nome);
  if (!q) return false;
  try {
    await q.add('job', dados, {
      jobId: opcoes.jobId || undefined,
      attempts: opcoes.attempts ?? 3,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: 100,
      removeOnFail: 100,
      limiter: opcoes.limiter
    });
    return true;
  } catch (e) {
    console.error('[queue] falha ao enfileirar (' + nome + '):', e && e.message);
    return false;
  }
}

module.exports = { getQueue, enqueue, filaHabilitada };
