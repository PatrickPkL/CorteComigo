'use strict';
/* ============================================================
   Corte Comigo - 036_referral_links_delete_cascade.js
   O Super Admin pode excluir um link de indicação em definitivo.
   A 032 criou referral_attributions.link_id e
   referral_commissions.link_id com ON DELETE RESTRICT, então o
   DELETE do link falhava no PostgreSQL se houvesse histórico.
   Aqui trocamos essas FKs (qualquer que seja o nome) para
   ON DELETE CASCADE. O backend também remove as linhas filhas do
   espelho em memória antes de salvar, então a exclusão chega ao
   banco de forma consistente.
   Idempotente: pode rodar mais de uma vez sem erro.
   ============================================================ */

const TABELAS_FILHAS = ['referral_attributions', 'referral_commissions'];

function _sqlTrocarFks(tabela, acao) {
  return `
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class src ON src.oid = c.conrelid
      JOIN pg_class dst ON dst.oid = c.confrelid
      JOIN pg_namespace n ON n.oid = src.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
     WHERE c.contype = 'f'
       AND n.nspname = current_schema()
       AND src.relname = '${tabela}'
       AND dst.relname = 'referral_links'
       AND a.attname = 'link_id'
  LOOP
    EXECUTE format('ALTER TABLE "${tabela}" DROP CONSTRAINT %I', r.conname);
  END LOOP;

  ALTER TABLE "${tabela}"
    ADD CONSTRAINT "${tabela}_link_id_fkey"
    FOREIGN KEY (link_id) REFERENCES referral_links(id) ON DELETE ${acao};
END $$;`;
}

exports.up = async function (knex) {
  for (const tabela of TABELAS_FILHAS) {
    await knex.raw(_sqlTrocarFks(tabela, 'CASCADE'));
  }
};

exports.down = async function (knex) {
  for (const tabela of TABELAS_FILHAS) {
    await knex.raw(_sqlTrocarFks(tabela, 'RESTRICT'));
  }
};
