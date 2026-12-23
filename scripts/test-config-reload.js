'use strict';
/* ============================================================
   Corte Comigo – scripts/test-config-reload.js
   Verifica a recarga de configuração direto do PostgreSQL:
     - alterações feitas via SQL em plans, platform_settings e
       free_access/discount_percent de users aparecem na memória
       ao chamar DB.recarregarConfig() (sem reiniciar);
     - DB.rev() e DB.versao() sobem (invalidam caches/índices);
     - nenhuma escrita pendente da memória é perdida (flush antes);
     - recarga sem mudanças não altera rev;
     - espelho continua idêntico ao PostgreSQL após a recarga.

   Uso (banco de teste isolado, NUNCA produção):
     DATABASE_URL=postgres://.../cortecerto_cc_test node scripts/test-config-reload.js
   ============================================================ */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

(function carregarEnv() {
  try {
    const conteudo = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
    conteudo.split(/\r?\n/).forEach(linha => {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(linha);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    });
  } catch (e) { /* sem .env */ }
})();

const { verificar } = require('./test-sync-consistency');

function falhar(msg) {
  throw new Error('ASSERT: ' + msg);
}

(async () => {
  if (!/test/i.test(String(process.env.DATABASE_URL || ''))) {
    throw new Error('Este teste só roda apontando DATABASE_URL para um banco de teste (nome com "test").');
  }

  global.window = global;
  global.localStorage = require('../backend/store');
  const { asAdmin, knex } = require('../backend/pool');
  require('../backend/db.js');
  require('../backend/api.js');
  const DB = global.DB;
  const API = global.API;

  const userId = crypto.randomUUID();
  await asAdmin(async (trx) => {
    await trx('users').insert({
      id: userId, role: 'cliente', name: 'Teste Config Reload',
      free_access: false, discount_percent: 0
    });
    await trx('platform_settings').insert({
      chave: 'site_gratis', valor: JSON.stringify({ ativo: false })
    }).onConflict('chave').merge();
  });

  await DB.init();

  const plano = DB._d().plans[0];
  if (!plano) falhar('banco de teste sem plano para testar');
  const precoAntes = Number(plano.price_monthly);
  const precoNovo = Math.round((precoAntes + 777.77) * 100) / 100;
  const revAntes = DB.rev();
  const versoesAntes = {
    plans: DB.versao('plans'),
    platform_settings: DB.versao('platform_settings'),
    users: DB.versao('users')
  };

  /* 1) Alterações direto no banco (simula hPanel/SQL) */
  await asAdmin(async (trx) => {
    await trx('plans').where({ id: plano.id }).update({ price_monthly: precoNovo });
    await trx('platform_settings').where({ chave: 'site_gratis' })
      .update({ valor: JSON.stringify({ ativo: true }), updated_at: new Date() });
    await trx('users').where({ id: userId })
      .update({ free_access: true, discount_percent: 15, discount_updated_at: new Date() });
  });

  /* 2) Recarga sem reiniciar */
  const r1 = await DB.recarregarConfig();
  if (!r1.ok) falhar('recarga falhou: ' + r1.erro);
  if (r1.pulou) falhar('recarga foi pulada sem motivo');
  if (!(r1.alteracoes >= 3)) falhar('esperava >= 3 alterações, veio ' + r1.alteracoes);
  if (r1.porColecao.plans !== 1) falhar('plans deveria ter 1 alteração, veio ' + r1.porColecao.plans);
  if (r1.porColecao.platform_settings !== 1) falhar('platform_settings deveria ter 1 alteração, veio ' + r1.porColecao.platform_settings);
  if (r1.porColecao.users !== 3) falhar('users deveria ter 3 campos alterados, veio ' + r1.porColecao.users);

  const planoMem = DB._d().plans.find(p => p.id === plano.id);
  if (!planoMem || Math.abs(Number(planoMem.price_monthly) - precoNovo) > 0.001) {
    falhar('preço do plano não atualizou na memória: ' + (planoMem && planoMem.price_monthly));
  }
  const cfgMem = DB._d().platform_settings.find(s => s.chave === 'site_gratis');
  if (!cfgMem || !cfgMem.valor || cfgMem.valor.ativo !== true) {
    falhar('site_gratis não atualizou na memória');
  }
  const uMem = DB._d().users.find(u => u.id === userId);
  if (!uMem || uMem.free_access !== 1 || Number(uMem.discount_percent) !== 15 || !uMem.discount_updated_at) {
    falhar('campos de acesso/desconto do usuário não atualizaram: ' + JSON.stringify(uMem));
  }
  if (API.saObterConfig().site_gratis !== true) falhar('API.saObterConfig não refletiu site_gratis=true');

  if (!(DB.rev() > revAntes)) falhar('DB.rev() não subiu');
  for (const col of ['plans', 'platform_settings', 'users']) {
    if (!(DB.versao(col) > versoesAntes[col])) falhar('versão da coleção não subiu: ' + col);
  }

  const st = DB.statusConfig();
  if (!st.ultimaOkEm || st.ultimoErro) falhar('statusConfig inesperado: ' + JSON.stringify(st));

  let v = await verificar({ ctx: { DB, pg_map: require('../backend/pg_map'), pool: require('../backend/pool') }, tables: ['plans', 'platform_settings', 'users'], flush: false });
  if (!v.ok) falhar('divergência memória x banco após recarga: ' + JSON.stringify(v.relatorio));

  /* 3) Recarga sem mudanças não mexe em rev */
  const rev2 = DB.rev();
  const r2 = await DB.recarregarConfig();
  if (!r2.ok || r2.pulou) falhar('segunda recarga falhou/pulou: ' + JSON.stringify(r2));
  if (r2.alteracoes !== 0) falhar('segunda recarga deveria ter 0 alterações, veio ' + r2.alteracoes);
  if (DB.rev() !== rev2) falhar('DB.rev() subiu sem alterações');

  /* 4) Escrita pendente na memória + alteração direta no banco:
        recarga drena o sync e preserva os dois lados. */
  const precoPendente = Math.round((precoNovo + 111.11) * 100) / 100;
  API.saEditarPlano(plano.id, { price_monthly: precoPendente }); /* DB.salvar() -> sync pendente */
  await asAdmin(async (trx) => {
    await trx('platform_settings').where({ chave: 'site_gratis' })
      .update({ valor: JSON.stringify({ ativo: false }), updated_at: new Date() });
    await trx('users').where({ id: userId })
      .update({ free_access: false, discount_percent: 20, discount_updated_at: new Date() });
  });
  const r3 = await DB.recarregarConfig();
  if (!r3.ok || r3.pulou) falhar('terceira recarga falhou/pulou: ' + JSON.stringify(r3));
  const planoMem3 = DB._d().plans.find(p => p.id === plano.id);
  if (Math.abs(Number(planoMem3.price_monthly) - precoPendente) > 0.001) {
    falhar('escrita pendente do plano foi perdida: ' + planoMem3.price_monthly);
  }
  const planoPg = await asAdmin(trx => trx('plans').where({ id: plano.id }).first('price_monthly'));
  if (Math.abs(Number(planoPg.price_monthly) - precoPendente) > 0.001) {
    falhar('escrita pendente não foi gravada no PG antes da recarga: ' + planoPg.price_monthly);
  }
  if (API.saObterConfig().site_gratis !== false) falhar('site_gratis deveria voltar para false');
  const uMem3 = DB._d().users.find(u => u.id === userId);
  if (uMem3.free_access !== 0 || Number(uMem3.discount_percent) !== 20) {
    falhar('desconto/access do usuário não refletiu a segunda alteração: ' + JSON.stringify(uMem3));
  }

  v = await verificar({ ctx: { DB, pg_map: require('../backend/pg_map'), pool: require('../backend/pool') }, tables: ['plans', 'platform_settings', 'users'], flush: false });
  if (!v.ok) falhar('divergência memória x banco após recarga com escrita pendente: ' + JSON.stringify(v.relatorio));

  /* Limpeza das linhas de teste */
  await asAdmin(async (trx) => {
    await trx('users').where({ id: userId }).del();
    await trx('platform_settings').where({ chave: 'site_gratis' }).del();
  });

  console.log('OK: recarga de configuração (plans/platform_settings/users) validada; alterações=' +
    r1.alteracoes + ', rev ' + revAntes + '->' + DB.rev());
  await knex.destroy();
  process.exit(0);
})().catch(async (e) => {
  console.error('[test-config-reload] FALHOU:', e && (e.stack || e.message || e));
  try { const { knex } = require('../backend/pool'); await knex.destroy(); } catch (x) { /* ignore */ }
  process.exit(1);
});
