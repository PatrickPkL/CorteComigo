'use strict';
/* Remove os agendamentos criados por scripts/seed-10k.js (notes='[seed-10k]'). */
const path = require('path');
const fs = require('fs');
(function carregarEnv() {
  try {
    const conteudo = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
    conteudo.split(/\r?\n/).forEach(linha => {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(linha);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    });
  } catch (e) { /* sem .env */ }
})();
(async () => {
  global.window = global;
  global.localStorage = require('../backend/store');
  require('../backend/db.js');
  const DB = global.DB;
  await DB.init();
  const db = DB._d();
  const antes = db.appointments.length;
  const ids = new Set(db.appointments.filter(a => a.notes === '[seed-10k]').map(a => a.id));
  db.appointments = db.appointments.filter(a => a.notes !== '[seed-10k]');
  db.appointment_services = (db.appointment_services || []).filter(s => !ids.has(s.appointment_id));
  DB.salvar();
  const r = await DB.flush({ timeoutMs: 120000 });
  console.log('[limpar-seed-10k] removidos ' + (antes - db.appointments.length) + ' agendamentos; flush.ok=' + r.ok);
  process.exit(r.ok === false ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
