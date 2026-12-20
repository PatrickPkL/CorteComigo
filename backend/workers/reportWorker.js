'use strict';
/* Worker de relatórios em PDF — DESLIGADO neste sprint (item adiado).
   O relatório diário do painel NÃO depende dele: server.js chama
   API.gerarDiariosParaData(), que grava o snapshot no PostgreSQL.
   start() devolve null de propósito; para reativar, instale pdfkit e
   remova o return null. */

const { Worker } = require('bullmq');
const { getBullConnection } = require('../redis');

function start() {
  /* Adiado no sprint: worker PDF desligado. */
  return null;
}

module.exports = { start };
