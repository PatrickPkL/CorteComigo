'use strict';
/* ============================================================
   Corte Comigo – backend/queue.js
   Filas BullMQ (fonte única) — sem QueueScheduler (removido no v5).

   Contrato (docs/REDIS-CONTRATO.md):
     getQueue(nome)                    -> Queue | null (fail-open)
     enqueue(nome, dados, opcoes)      -> Job | null
     addWebhookJob / addEmailJob / addReminderJob / addReportJob
     closeQueues()                     -> void

   Redis fora/desligado = getQueue() -> null; nada lança no boot.
   ============================================================ */

const crypto = require('crypto');
const { Queue } = require('bullmq');
const { getBullConnection } = require('./redis');

const defaultJobOptions = {
  removeOnComplete: 100,
  removeOnFail: 500,
  attempts: 3,
  backoff: { type: 'exponential', delay: 2000 }
};

const _queues = new Map();

function getQueue(nome) {
  const n = String(nome || '').trim();
  if (!n) return null;
  if (_queues.has(n)) return _queues.get(n);
  const connection = getBullConnection();
  if (!connection) return null;
  try {
    const q = new Queue(n, { connection, defaultJobOptions });
    q.on('error', (e) => console.warn('[queue:' + n + ']', (e && e.message) || e));
    _queues.set(n, q);
    return q;
  } catch (e) {
    console.warn('[queue:' + n + '] indisponível:', (e && e.message) || e);
    return null;
  }
}

async function enqueue(nome, dados, opcoes) {
  const q = getQueue(nome);
  if (!q) return null;
  const o = Object.assign({}, opcoes || {});
  const jobName = o.jobName || o.name || 'job';
  delete o.jobName;
  delete o.name;
  try {
    return await q.add(jobName, dados, Object.assign({}, defaultJobOptions, o));
  } catch (e) {
    console.warn('[queue:' + nome + '] enqueue falhou:', (e && e.message) || e);
    return null;
  }
}

function idDoEvento(data) {
  if (data && (data.eventId || data.event_id || data.id)) return String(data.eventId || data.event_id || data.id);
  return crypto.createHash('sha1').update(JSON.stringify(data || {})).digest('hex');
}

async function addWebhookJob(data, options) {
  /* jobId determinístico = idempotência: o mesmo webhook 2x processa 1x. */
  return enqueue('webhooks', data, Object.assign({
    jobName: 'process-webhook',
    jobId: 'wh-' + idDoEvento(data)
  }, options || {}));
}

async function addEmailJob(data, options) {
  return enqueue('emails', data, Object.assign({ jobName: 'send-email' }, options || {}));
}

async function addReportJob(data, options) {
  return enqueue('reports', data, Object.assign({ jobName: 'generate-report' }, options || {}));
}

async function addReminderJob(data, options) {
  return enqueue('reminders', data, Object.assign({ jobName: 'send-reminder' }, options || {}));
}

async function closeQueues() {
  const filas = Array.from(_queues.values());
  _queues.clear();
  await Promise.all(filas.map(q => {
    try { return q.close(); } catch (e) { return null; }
  }));
}

function queuesStats() {
  return { filas: Array.from(_queues.keys()), total: _queues.size };
}

module.exports = {
  defaultJobOptions,
  getQueue,
  enqueue,
  addWebhookJob,
  addEmailJob,
  addReportJob,
  addReminderJob,
  closeQueues,
  queuesStats,
  get webhookQueue() { return getQueue('webhooks'); },
  get emailQueue() { return getQueue('emails'); },
  get reportQueue() { return getQueue('reports'); },
  get reminderQueue() { return getQueue('reminders'); },
  get redis() { return getBullConnection(); }
};
