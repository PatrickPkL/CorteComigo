'use strict';
/* Sobe os workers BullMQ de forma opcional e fail-open.
   - WORKERS_ENABLED=1 e Redis disponível -> tenta subir email/reminder/webhook.
   - Qualquer falha é logada e o servidor HTTP continua normalmente.
   - reportWorker fica desligado neste sprint (item adiado). */

const { isRedisReady } = require('../redis');

let _workers = [];

function startWorkers() {
  if (String(process.env.WORKERS_ENABLED || '0') !== '1') return [];
  if (!isRedisReady()) {
    console.log('[workers] Redis indisponível — workers não iniciados (fail-open)');
    return [];
  }
  const nomes = ['emailWorker', 'reminderWorker', 'webhookWorker'];
  for (const nome of nomes) {
    try {
      const mod = require('./' + nome);
      const w = mod && typeof mod.start === 'function' ? mod.start() : null;
      if (w) _workers.push(w);
    } catch (e) {
      console.warn('[workers] falha ao iniciar ' + nome + ':', (e && e.message) || e);
    }
  }
  console.log('[workers] ativos: ' + _workers.length);
  return _workers;
}

async function stopWorkers() {
  const atuais = _workers;
  _workers = [];
  await Promise.all(atuais.map(w => {
    try { return w.close(); } catch (e) { return null; }
  }));
}

module.exports = { startWorkers, stopWorkers, workers: () => _workers };
