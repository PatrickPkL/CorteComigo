'use strict';
/* ============================================================
   032_referral_links
   ------------------------------------------------------------
   Esta migração ficou REGISTRADA no banco de produção
   (knex_migrations), mas o arquivo original se perdeu no
   repositório. Sem ele, o Knex recusa o boot com:

     "The migration directory is corrupt, the following files
      are missing: 032_referral_links.js"

   A estrutura que ela criou já existe no banco, então este
   arquivo é intencionalmente um no-op: serve só para o Knex
   voltar a reconhecer o histórico. NÃO reaplique nada aqui.

   Se algum dia a tabela referral_links precisar ser recriada
   do zero, crie uma migração NOVA (033_...) com o schema.
   ============================================================ */

exports.up = async function up() {
  /* já aplicada em produção — nada a fazer */
};

exports.down = async function down() {
  /* nada a desfazer */
};
