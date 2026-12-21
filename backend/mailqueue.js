'use strict';
/* ============================================================
   Corte Comigo – backend/mailqueue.js
   Fachada única de envio de e-mail usada pelos call-sites de api.js/auth.js.

   Com CC_MAIL_QUEUE=1 + REDIS_URL: enfileira no BullMQ (fora do request).
   Sem isso (default): chama o Mailer direto, fire-and-forget, exatamente
   como o app sempre fez — o request nunca espera o Gmail.

   Uso:
     MailQueue.enviar('lembrete', { email, contexto }, () => Mailer.enviarLembrete(email, contexto))
   ============================================================ */

const _queue = require('./queue');

function enviar(tipo, dados, chamarDireto) {
  let p;
  try { p = _queue.addEmailJob(tipo, dados); } catch (e) { p = Promise.resolve(false); }
  return Promise.resolve(p).then(function (enfileirado) {
    if (enfileirado) return;
    return Promise.resolve().then(chamarDireto).catch(function (e) {
      console.error('[mailqueue] falha no envio direto (' + tipo + '):', e && e.message ? e.message : e);
    });
  }).catch(function () { /* e-mail é best-effort */ });
}

module.exports = { enviar };
