'use strict';
/* ============================================================
   Corte Comigo – 034_users_conta_overrides.js
   Garante as colunas de override por conta na tabela users
   (free_access, discount_percent, discount_updated_at), usadas pelo
   super-admin "Contas", por backend/pg_map.js e pela recarga de
   configuração direto do PostgreSQL (backend/db.js).

   A 033 ficou registrada em produção como no-op; em bancos novos as
   colunas nunca eram criadas. ADD COLUMN IF NOT EXISTS é idempotente
   e não altera dados existentes em produção.
   ============================================================ */

exports.up = async function (knex) {
  await knex.raw(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS free_access BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS discount_percent NUMERIC(5,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS discount_updated_at TIMESTAMPTZ;
  `);
};

exports.down = async function (knex) {
  await knex.raw(`
    ALTER TABLE users
      DROP COLUMN IF EXISTS discount_updated_at,
      DROP COLUMN IF EXISTS discount_percent,
      DROP COLUMN IF EXISTS free_access;
  `);
};
