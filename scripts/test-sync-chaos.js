'use strict';
/* ============================================================
   Corte Comigo – scripts/test-sync-chaos.js
   Testes de caos do motor de sync (backend/sync.js):

     1) CORRIDA: muta a mesma linha e cria outra DURANTE a escrita
        (writeCol artificialmente lento via CC_SYNC_TEST_DELAY_MS).
        Espera: nenhuma alteração perdida (memória == PostgreSQL).
     2) FALHA + RETRY: simula banco fora (global.__CC_TEST_FALHAR_SYNC),
        NÃO chama salvar() de novo e espera o timer periódico sincronizar.

   Uso: node scripts/test-sync-chaos.js
   Usa uma linha temporária em platform_settings e apaga no final.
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

const { verificar, prepararAmbiente } = require('./test-sync-consistency');

const espera = ms => new Promise(r => setTimeout(r, ms));

async function valorNoBanco(pool, tabela, chave) {
  const r = await pool.asAdmin(trx => trx(tabela).where({ chave }).first());
  return r ? r.valor : null;
}

(async () => {
  const ctx = prepararAmbiente();
  const DB = ctx.DB;
  const pool = ctx.pool;
  await DB.init();

  const sufixo = crypto.randomUUID().slice(0, 8);
  const chaveA = '__teste_sync_a_' + sufixo;
  const chaveB = '__teste_sync_b_' + sufixo;
  const db = DB._d();
  db.platform_settings = db.platform_settings || [];

  const falhas = [];
  const checar = (cond, msg) => {
    console.log((cond ? '  [ok] ' : '  [FALHOU] ') + msg);
    if (!cond) falhas.push(msg);
  };

  try {
    /* linha base, já persistida */
    const rowA = { chave: chaveA, valor: { n: 0 }, updated_at: new Date().toISOString() };
    db.platform_settings.push(rowA);
    DB.salvar();
    let fl = await DB.flush({ timeoutMs: 10000 });
    checar(fl.ok, 'linha de teste inicial persistida');

    /* ---------------- Cenário 1: corrida durante a escrita ---------------- */
    console.log('\n[1] Corrida: mutação + inserção durante o await da escrita');
    process.env.CC_SYNC_TEST_DELAY_MS = '250';

    rowA.valor.n = 1;
    DB.salvar();                         // inicia passada; writeCol fica 250ms parado

    await espera(40);                    // no meio da escrita:
    rowA.valor.n = 2;                    //   muta a MESMA linha
    const rowB = { chave: chaveB, valor: { novo: true }, updated_at: new Date().toISOString() };
    db.platform_settings.push(rowB);     //   e insere uma linha NOVA
    DB.salvar();

    fl = await DB.flush({ timeoutMs: 15000 });
    delete process.env.CC_SYNC_TEST_DELAY_MS;
    checar(fl.ok, 'flush concluiu sem erro');

    const noBancoA = await valorNoBanco(pool, 'platform_settings', chaveA);
    const noBancoB = await valorNoBanco(pool, 'platform_settings', chaveB);
    checar(noBancoA && noBancoA.n === 2, 'mutação feita durante a escrita chegou ao banco (n=2), valor=' + JSON.stringify(noBancoA));
    checar(!!noBancoB, 'linha inserida durante a escrita chegou ao banco');

    /* ---------------- Cenário 2: falha + retry automático ---------------- */
    console.log('\n[2] Falha de banco + retry sem novo salvar()');
    process.env.CC_SYNC_RETRY_TICK_MS = process.env.CC_SYNC_RETRY_TICK_MS || '5000';
    global.__CC_TEST_FALHAR_SYNC = true;
    rowA.valor.n = 3;
    DB.salvar();
    await espera(2500);
    const stFalha = DB.statusSync();
    checar(stFalha.colecoesComErro.some(c => c.colecao === 'platform_settings'),
      'falha registrada em statusSync().colecoesComErro');
    const bancoDuranteFalha = await valorNoBanco(pool, 'platform_settings', chaveA);
    checar(bancoDuranteFalha && bancoDuranteFalha.n === 2, 'durante a falha o banco permanece no valor anterior (n=2)');

    global.__CC_TEST_FALHAR_SYNC = false;   // "banco voltou"
    /* NÃO chamar DB.salvar(): o timer de retry tem que resolver sozinho */
    let sincronizou = false;
    const limite = Date.now() + 20000;
    while (Date.now() < limite) {
      await espera(500);
      const v = await valorNoBanco(pool, 'platform_settings', chaveA);
      if (v && v.n === 3) { sincronizou = true; break; }
    }
    checar(sincronizou, 'retry periódico sincronizou sozinho (sem novo salvar)');
    checar(DB.statusSync().colecoesComErro.length === 0, 'erro limpo do statusSync após sucesso');
  } finally {
    delete process.env.CC_SYNC_TEST_DELAY_MS;
    global.__CC_TEST_FALHAR_SYNC = false;
    /* limpeza */
    try {
      const db2 = DB._d();
      db2.platform_settings = (db2.platform_settings || []).filter(r => r.chave !== chaveA && r.chave !== chaveB);
      DB.salvar();
      await DB.flush({ timeoutMs: 10000 });
    } catch (e) { console.error('[chaos] limpeza:', e && e.message); }
  }

  /* ---------------- consistência final ---------------- */
  console.log('\n[3] Verificação espelho x PostgreSQL');
  const r = await verificar({ ctx, tables: ['platform_settings'] });
  checar(r.ok, 'platform_settings consistente (divergências=' + r.totalDivergencias + ')');

  console.log(falhas.length ? '\nCHAOS FALHOU: ' + falhas.length + ' item(ns)' : '\nCHAOS OK: todos os cenários passaram');
  process.exit(falhas.length ? 1 : 0);
})().catch(e => { console.error('[test-sync-chaos] erro inesperado:', e && (e.stack || e)); process.exit(2); });
