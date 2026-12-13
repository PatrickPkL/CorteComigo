'use strict';
/* ============================================================
   Corte Comigo – 032_referral_links.js
   Links de indicação criados pelo Super Admin para barbeiros.
   Fluxo: visita (com consentimento de marketing) -> cadastro de
   novo dono -> comissão sobre cada pagamento real da loja.

   Tabelas globais (não pertencem a um salão) → sem RLS; apenas
   grants para os papéis da aplicação, como platform_settings.
   ============================================================ */

exports.up = async function (knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS referral_links (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      code VARCHAR(20) NOT NULL UNIQUE,
      name VARCHAR(120) NOT NULL,
      commission_pct NUMERIC(5,2) NOT NULL
        CHECK (commission_pct >= 20 AND commission_pct <= 30),
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS referral_visits (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      link_id UUID NOT NULL REFERENCES referral_links(id) ON DELETE CASCADE,
      visitor_hash CHAR(64) NOT NULL,
      consent_version VARCHAR(32) NOT NULL,
      visited_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS referral_attributions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      link_id UUID NOT NULL REFERENCES referral_links(id) ON DELETE RESTRICT,
      user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      barbershop_id UUID NOT NULL UNIQUE REFERENCES barbershops(id) ON DELETE CASCADE,
      visitor_hash CHAR(64) NOT NULL,
      first_click_at TIMESTAMPTZ NOT NULL,
      attributed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS referral_commissions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      payment_id UUID NOT NULL UNIQUE REFERENCES payments(id) ON DELETE CASCADE,
      link_id UUID NOT NULL REFERENCES referral_links(id) ON DELETE RESTRICT,
      barbershop_id UUID NOT NULL REFERENCES barbershops(id) ON DELETE CASCADE,
      plan_id UUID REFERENCES plans(id) ON DELETE SET NULL,
      base_amount_cents INT NOT NULL CHECK (base_amount_cents >= 0),
      commission_pct NUMERIC(5,2) NOT NULL,
      commission_cents INT NOT NULL CHECK (commission_cents >= 0),
      status VARCHAR(16) NOT NULL DEFAULT 'pendente'
        CHECK (status IN ('pendente', 'paga', 'cancelada')),
      paid_at TIMESTAMPTZ,
      paid_by VARCHAR(255),
      canceled_at TIMESTAMPTZ,
      cancel_reason VARCHAR(120),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_referral_visits_link_data ON referral_visits (link_id, visited_at DESC);`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_referral_visits_link_visitor ON referral_visits (link_id, visitor_hash);`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_referral_attributions_link ON referral_attributions (link_id);`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_referral_commissions_link_status ON referral_commissions (link_id, status);`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_referral_commissions_shop ON referral_commissions (barbershop_id);`);

  await knex.raw(`
    DROP TRIGGER IF EXISTS trg_referral_links_updated_at ON referral_links;
    CREATE TRIGGER trg_referral_links_updated_at
      BEFORE UPDATE ON referral_links
      FOR EACH ROW EXECUTE FUNCTION atualizar_updated_at();
  `);
  await knex.raw(`
    DROP TRIGGER IF EXISTS trg_referral_commissions_updated_at ON referral_commissions;
    CREATE TRIGGER trg_referral_commissions_updated_at
      BEFORE UPDATE ON referral_commissions
      FOR EACH ROW EXECUTE FUNCTION atualizar_updated_at();
  `);

  for (const tabela of ['referral_links', 'referral_visits', 'referral_attributions', 'referral_commissions']) {
    await knex.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${tabela} TO cortecerto_app;`);
    await knex.raw(`GRANT SELECT ON ${tabela} TO cortecerto_readonly;`);
    await knex.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${tabela} TO cortecerto_admin;`);
  }
};

exports.down = async function (knex) {
  for (const tabela of ['referral_commissions', 'referral_attributions', 'referral_visits', 'referral_links']) {
    await knex.raw(`DROP TABLE IF EXISTS ${tabela};`);
  }
};
