'use strict';
const { Worker } = require('bullmq');
const { getBullConnection } = require('../redis');
const { addEmailJob } = require('../queue');

/* Worker de lembretes (BullMQ). Só sobe com Redis. Os lembretes de
   e-mail do dia-a-dia NÃO dependem deste worker: server.js chama
   API.gerarLembretesAmanha(), que usa o mailer direto. */

function getSubject(type, service) {
  const subjects = {
    '24h': `Lembrete: Seu agendamento de ${service || 'serviço'} é amanhã`,
    '1h': `Lembrete: Seu agendamento de ${service || 'serviço'} começa em 1 hora`,
    'cancelled': `Seu agendamento de ${service || 'serviço'} foi cancelado`,
    'rescheduled': `Seu agendamento de ${service || 'serviço'} foi reagendado`
  };
  return subjects[type] || 'Lembrete do seu agendamento';
}

function getTemplate(type, data) {
  const d = data || {};
  const hora = d.appointmentTime || '';
  const data_ = d.appointmentDate || '';
  const servico = d.serviceName || 'serviço';
  const templates = {
    '24h': `<h2>Olá, ${d.clientName || ''}!</h2><p>Lembramos que seu agendamento de <strong>${servico}</strong> é amanhã, dia ${data_} às ${hora}.</p><p>Por favor, chegue com 10 minutos de antecedência.</p>`,
    '1h': `<h2>Olá, ${d.clientName || ''}!</h2><p>Seu agendamento de <strong>${servico}</strong> começa em 1 hora (${data_} às ${hora}).</p><p>Estamos te esperando!</p>`,
    'cancelled': `<h2>Olá, ${d.clientName || ''}!</h2><p>Seu agendamento de <strong>${servico}</strong> (${data_} às ${hora}) foi cancelado.</p><p>Entre em contato para reagendar.</p>`,
    'rescheduled': `<h2>Olá, ${d.clientName || ''}!</h2><p>Seu agendamento de <strong>${servico}</strong> foi reagendado para ${data_} às ${hora}.</p>`
  };
  return templates[type] || `<p>Lembrete sobre ${servico}.</p>`;
}

function start() {
  const connection = getBullConnection();
  if (!connection) return null;

  const worker = new Worker('reminders', async (job) => {
    const { clientEmail, clientName, serviceName, appointmentDate, appointmentTime, reminderType } = job.data;
    await addEmailJob({
      to: clientEmail,
      subject: getSubject(reminderType, serviceName),
      html: getTemplate(reminderType, { clientName, serviceName, appointmentDate, appointmentTime })
    });
    return { sent: true, type: reminderType };
  }, {
    connection,
    concurrency: 10,
    limiter: { max: 200, duration: 60000 }
  });

  worker.on('completed', (job) => console.log('[Reminder] Job enviado:', job && job.id));
  worker.on('failed', (job, err) => console.error('[Reminder] Job falhou:', err && err.message));
  worker.on('error', (err) => console.error('[Reminder] Erro no worker:', err && err.message));
  return worker;
}

module.exports = { start };
