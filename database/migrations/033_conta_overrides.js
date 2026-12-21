'use strict';
/* ============================================================
   Corte Comigo – 033_conta_overrides.js
   Migração reservada (no-op). Não altera o schema: os campos de
   conta (free_access / discount_percent) já são aplicados de forma
   idempotente no boot (database/migrations/001 + 030) e mapeados em
   backend/pg_map.js. Mantida para alinhar o histórico do knex com
   os ambientes onde o nome já consta em knex_migrations.
   ============================================================ */

exports.up = async function up() {};

exports.down = async function down() {};
