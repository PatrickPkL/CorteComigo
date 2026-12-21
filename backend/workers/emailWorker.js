'use strict';
/* ============================================================
   Corte Comigo – backend/workers/emailWorker.js
   Worker BullMQ que consome a fila 'emails' e chama o Mailer FORA do
   request. Só inicia com CC_MAIL_QUEUE=1 + REDIS_URL (mesma regra de
   backend/queue.js); caso contrário fica inativo.
   ============================================================ */

const Mailer = require('../mailer');

function executar(tipo, dados) {
  switch (tipo) {
    case 'lembrete': return Mailer.enviarLembrete(dados.email, dados.contexto);
    case 'novoAgendamento': return Mailer.enviarNovoAgendamento(dados.email, dados.contexto);
    case 'confirmacaoAgendamento': return Mailer.enviarConfirmacaoAgendamento(dados.email, dados.contexto);
    case 'linkMagico': return Mailer.enviarLinkMagico(dados.email, dados.token, dados.nome);
    case 'codigoExclusao': return Mailer.enviarCodigoExclusao(dados.email, dados.code);
    case 'boasVindas': return Mailer.enviarBoasVindas(dados);
    case 'codigoVerificacao': return Mailer.enviarCodigoVerificacao(dados.email, dados.code);
    case 'codigoRecuperacao': return Mailer.enviarCodigoRecuperacao(dados.email, dados.code, dados.nome);
    case 'notificacaoReembolsoAdmin': return Mailer.enviarNotificacaoReembolsoAdmin(dados);
    case 'email': return Mailer.enviarEmail(dados);
    default: throw new Error('tipo de e-mail desconhecido: ' + tipo);
  }
}

let _worker = null;

function iniciarEmailWorker() {
  if (_worker) return _worker;
  if (!(process.env.CC_MAIL_QUEUE === '1' && process.env.REDIS_URL)) return null;
  let Worker, IORedis;
  try {
    ({ Worker } = require('bullmq'));
    IORedis = require('ioredis');
  } catch (e) {
    console.warn('[emailWorker] desativado (dependências ausentes):', e && e.message);
    return null;
  }
  try {
    const connection = new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
    connection.on('error', (e) => console.error('[emailWorker][redis]', e.message));
    _worker = new Worker('emails', async function (job) {
      const d = job.data || {};
      await executar(d.tipo, d.dados || {});
    }, { connection: connection, concurrency: 5 });
    _worker.on('failed', (job, err) => {
      console.error('[emailWorker] job falhou', job && job.id, err && err.message);
    });
    console.log('[emailWorker] consumindo a fila de e-mails');
  } catch (e) {
    console.error('[emailWorker] falha ao iniciar:', e && e.message);
    _worker = null;
  }
  return _worker;
}

module.exports = { executar, iniciarEmailWorker };
