'use strict';
/* ============================================================
   Corte Comigo – scripts/seed-10k.js
   Gera volume de teste (~10 mil agendamentos) clonando um agendamento
   existente, para os testes de carga/capacidade (Dev C).

   Uso (SOMENTE dev/staging):
     node scripts/seed-10k.js 10000

   - Recusa rodar com NODE_ENV=production sem FORCE_SEED=1.
   - Não cria appointments se não existir pelo menos 1 agendamento
     (use o app/demo para criar um) — evita montar payload inválido.
   - Os registros ficam marcados com notes='[seed-10k]'.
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

if (process.env.NODE_ENV === 'production' && process.env.FORCE_SEED !== '1') {
  console.error('[seed-10k] recusado em produção (use FORCE_SEED=1 para forçar)');
  process.exit(1);
}

(async () => {
  const N = Math.max(1, Math.min(100000, Number(process.argv[2] || 10000)));
  global.window = global;
  global.localStorage = require('../backend/store');
  require('../backend/db.js');
  const DB = global.DB;
  await DB.init();

  const db = DB._d();
  const base = (db.appointments || [])[0];
  if (!base) {
    console.error('[seed-10k] nenhum agendamento existente para clonar. Crie um agendamento antes.');
    process.exit(1);
  }

  console.log('[seed-10k] inserindo ' + N + ' agendamentos a partir do modelo ' + base.id + '...');
  const t0 = Date.now();
  const antes = (db.appointments || []).length;
  const diaBase = new Date(base.starts_at.slice(0, 10) + 'T12:00:00');
  for (let i = 0; i < N; i++) {
    const d = new Date(diaBase.getTime());
    d.setDate(d.getDate() - (1 + (i % 3650))); // espalha até ~10 anos atrás (não polui a agenda futura)
    const dia = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const hhmm = base.starts_at.slice(11, 16);
    const endsHhmm = base.ends_at.slice(11, 16);
    const clone = JSON.parse(JSON.stringify(base));
    clone.id = crypto.randomUUID();
    clone.starts_at = dia + 'T' + hhmm;
    clone.ends_at = dia + 'T' + endsHhmm;
    clone.status = 'concluido';
    clone.notes = '[seed-10k]';
    clone.client_name = 'Seed ' + i;
    db.appointments.push(clone);
  }
  DB.salvar();
  const r = await DB.flush({ timeoutMs: 120000 });
  const depois = db.appointments.length;
  console.log('[seed-10k] ' + (depois - antes) + ' linhas adicionadas em ' + (Date.now() - t0) + 'ms; flush.ok=' + r.ok);
  if (r.ok === false) console.error('[seed-10k] erros:', JSON.stringify(r.erros || []));

  console.log('[seed-10k] limpando com: node scripts/limpar-seed-10k.js');
  process.exit(r.ok === false ? 1 : 0);
})().catch(e => { console.error('[seed-10k] erro:', e && (e.stack || e)); process.exit(2); });
