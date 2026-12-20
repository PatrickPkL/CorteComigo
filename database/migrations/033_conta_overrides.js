'use strict';
/* ============================================================
   033_conta_overrides
   ------------------------------------------------------------
   Esta migração ficou REGISTRADA no banco de produção
   (knex_migrations), mas o arquivo original se perdeu no
   repositório. Sem ele, o Knex recusa o boot com:

     "The migration directory is corrupt, the following files
      are missing: 033_conta_overrides.js"

   A estrutura que ela criou já existe no banco, então este
   arquivo é intencionalmente um no-op: serve só para o Knex
   voltar a reconhecer o histórico. NÃO reaplique nada aqui.

   Se algum dia a estrutura de conta_overrides precisar ser
   recriada do zero, crie uma migração NOVA (034_...) com o
   schema.
   ============================================================ */

exports.up = async function up() {
  /* já aplicada em produção — nada a fazer */
};

exports.down = async function down() {
  /* nada a desfazer */
};
