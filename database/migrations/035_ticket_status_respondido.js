'use strict';
/* ============================================================
   Corte Comigo - 035_ticket_status_respondido.js
   O Super Admin (suporte-sa.js) e a API (saResponderTicket)
   usam o status `respondido` ao responder um chamado, mas o
   ENUM tik_status criado na 001 só tinha
   ('aberto', 'em_andamento', 'resolvido', 'fechado').
   Resultado: o UPDATE em tickets falhava no PostgreSQL com
   "invalid input value for enum tik_status: respondido" e a
   resposta do Super Admin nunca era persistida no banco.

   Adiciona `respondido` ao ENUM de forma idempotente. Roda fora
   de transação porque ALTER TYPE ... ADD VALUE não pode executar
   no mesmo bloco de transação (especialmente em PG < 12).
   ============================================================ */

exports.config = { transaction: false };

exports.up = async function (knex) {
  await knex.raw(`ALTER TYPE tik_status ADD VALUE IF NOT EXISTS 'respondido';`);
};

exports.down = async function () {
  /* Remover valor de ENUM exige recriar o tipo e migrar a coluna;
     não fazemos rollback destrutivo de status existentes. */
};
