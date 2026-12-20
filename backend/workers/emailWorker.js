'use strict';
const { Worker } = require('bullmq');
const nodemailer = require('nodemailer');
const { getBullConnection } = require('../redis');

/* Worker de e-mail (BullMQ). Só sobe com Redis. O envio de e-mail do
   boot (código de verificação, link mágico, onboarding) NÃO depende
   deste worker: é feito direto pelo mailer.js. */

function renderTemplate(template, data) {
  return String(template).replace(/\{\{(\w+)\}\}/g, (match, key) => (data && data[key]) || '');
}

function stripHtml(html) {
  return String(html || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

function start() {
  const connection = getBullConnection();
  if (!connection) return null;

  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: process.env.SMTP_PORT || 587,
    secure: process.env.SMTP_SECURE === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  });

  const worker = new Worker('emails', async (job) => {
    const { to, subject, html, text, template, templateData } = job.data;
    let emailHtml = html;
    let emailText = text;
    if (template && templateData) {
      emailHtml = renderTemplate(template, templateData);
      emailText = stripHtml(emailHtml);
    }
    const info = await transporter.sendMail({
      from: process.env.EMAIL_FROM || 'noreply@cortecerto.com',
      to, subject, html: emailHtml, text: emailText
    });
    return { messageId: info.messageId };
  }, {
    connection,
    concurrency: 3,
    limiter: { max: 50, duration: 60000 }
  });

  worker.on('completed', (job) => console.log('[Email] Job enviado para:', job && job.data && job.data.to));
  worker.on('failed', (job, err) => console.error('[Email] Job falhou:', err && err.message));
  worker.on('error', (err) => console.error('[Email] Erro no worker:', err && err.message));
  return worker;
}

module.exports = { start };
