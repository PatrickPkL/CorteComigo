'use strict';
/* ============================================================
   Corte Comigo – backend/queue.js
   Fila de e-mails (BullMQ) — ATIVADA SOMENTE com CC_MAIL_QUEUE=1
   e REDIS_URL definidos. Usa o cliente Redis único de backend/redis.js.
   Sem Redis / REDIS_ENABLED=0 -> addEmailJob resolve `false` e o
   chamador (backend/mailqueue.js) envia direto pelo Mailer como antes.
   ============================================================ */

const redis = require('./redis');

let _queue = null;
let _tentou = false;

function filaHabilitada() {
  return process.env.CC_MAIL_QUEUE === '1' && !!process.env.REDIS_URL && process.env.REDIS_ENABLED !== '0';
}

function getQueue() {
  if (!filaHabilitada()) return null;
  if (_tentou) return _queue;
  _tentou = true;
  try {
    const { Queue } = require('bullmq');
    const cli = redis.getRedis();
    if (!cli) return null;
    /* Conexão própria para BullMQ: maxRetriesPerRequest: null
       (fila não deve desistir de entregas por retry exaurido). */
    _queue = new Queue('emails', { connection: cli });
    console.log('[queue] fila de e-mails (BullMQ) ativada');
  } catch (e) {
    console.warn('[queue] BullMQ/Redis indisponível — envio direto:', e && e.message);
    _queue = null;
  }
  return _queue;
}

async function addEmailJob(tipo, dados) {
  const q = getQueue();
  if (!q) return false;
  try {
    await q.add('send-email', { tipo: tipo, dados: dados }, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: 100,
      removeOnFail: 100
    });
    return true;
  } catch (e) {
    console.error('[queue] falha ao enfileirar e-mail (' + tipo + '):', e && e.message);
    return false;
  }
}

module.exports = { getQueue, addEmailJob, filaHabilitada };
