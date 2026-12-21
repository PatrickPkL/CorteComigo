'use strict';
/* ============================================================
   Corte Comigo – backend/queue.js
   Fila de e-mails (BullMQ) — ATIVADA SOMENTE com CC_MAIL_QUEUE=1
   e REDIS_URL definidos. Sem isso, addEmailJob resolve `false` e o
   chamador (backend/mailqueue.js) envia direto pelo Mailer como antes.

   Por que opt-in: em produção sem Redis alcançável, um Queue do BullMQ
   bufferiza comandos e o e-mail ficaria parado na fila sem ninguém
   consumir. O default seguro é o envio direto; quem tem Redis liga a flag.
   ============================================================ */

let _queue = null;
let _tentou = false;

function filaHabilitada() {
  return process.env.CC_MAIL_QUEUE === '1' && !!process.env.REDIS_URL;
}

function getQueue() {
  if (!filaHabilitada()) return null;
  if (_tentou) return _queue;
  _tentou = true;
  try {
    const { Queue } = require('bullmq');
    const IORedis = require('ioredis');
    const connection = new IORedis(process.env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      connectTimeout: 5000
    });
    connection.on('error', (e) => console.error('[queue][redis]', e.message));
    _queue = new Queue('emails', { connection });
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
