'use strict';
/* ============================================================
   Corte Comigo - 037_token_hash_columns.js
   A fase 2 da auditoria passou a gravar tokens sensiveis como
   HMAC-SHA256 no formato "h1:<64 hex>" (67 caracteres) em
   sessions.token, magic_tokens.token, superadmin_sessions.token
   e sms_codes.code. As colunas originais eram VARCHAR(64) e
   sms_codes.code VARCHAR(6), entao o INSERT/UPDATE falhava com
   "value too long for type character varying", travando o sync
   da colecao e, por consequencia, o write-through do RPC.

   Alarga apenas essas colunas para VARCHAR(128). Idempotente:
   rodar de novo nao altera nada.
   ============================================================ */

const COLUNAS = [
  ['sessions', 'token'],
  ['magic_tokens', 'token'],
  ['superadmin_sessions', 'token'],
  ['sms_codes', 'code']
];

exports.up = async function (knex) {
  for (const [tabela, coluna] of COLUNAS) {
    await knex.raw(
      'ALTER TABLE IF EXISTS "' + tabela + '" ALTER COLUMN "' + coluna + '" TYPE VARCHAR(128)'
    );
  }
};

exports.down = async function () {
  /* Nao encolhe de volta: valores hash h1 (67 chars) ja persistidos
     seriam truncados/rejeitados. Reverter exige migrar os dados antes. */
};