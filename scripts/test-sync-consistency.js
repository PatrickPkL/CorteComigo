'use strict';
/* ============================================================
   Corte Comigo – scripts/test-sync-consistency.js
   Verificador: compara o espelho em memória (DB._d()) com o PostgreSQL
   tabela por tabela (linhas por PK, campo a campo).

   Uso:
     node scripts/test-sync-consistency.js
     node scripts/test-sync-consistency.js --tables=appointments,sessions
   Saída: relatório + exit code 1 se houver divergência.
   Requer DATABASE_URL/DB_ENCRYPT_KEY no .env (ou ambiente).
   ============================================================ */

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

function prepararAmbiente() {
  global.window = global;
  global.localStorage = require('../backend/store');
  require('../backend/db.js');
  const pg_map = require('../backend/pg_map');
  const pool = require('../backend/pool');
  return { DB: global.DB, pg_map, pool };
}

function chaveDe(m, row) {
  const pk = Array.isArray(m.pk) ? m.pk : [m.pk];
  return pk.map(c => String(row[c] == null ? '' : row[c])).join('|');
}

function canonico(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(canonico);
  if (typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canonico(v[k]);
    return out;
  }
  if (typeof v === 'number' && Number.isNaN(v)) return null;
  return v;
}

function iguais(a, b) {
  return JSON.stringify(canonico(a)) === JSON.stringify(canonico(b));
}

async function verificar(opcoes) {
  opcoes = opcoes || {};
  const { DB, pg_map, pool } = opcoes.ctx || prepararAmbiente();
  if (!DB.estaCarregado()) await DB.init();
  if (opcoes.flush !== false && typeof DB.flush === 'function') {
    try { await DB.flush({ timeoutMs: 15000 }); } catch (e) { /* reporta abaixo */ }
  }

  const filtro = opcoes.tables && opcoes.tables.length ? new Set(opcoes.tables) : null;
  const relatorio = [];
  let totalDivergencias = 0;

  for (const m of pg_map.MAP) {
    if (filtro && !filtro.has(m.colecao)) continue;
    const rowsDb = await pool.asAdmin(trx => trx(m.tabela).select('*'));
    const mem = (DB._d()[m.colecao] || []).map(r => m.toMem(r));
    const banco = rowsDb.map(r => m.toMem(r));

    const mapBanco = new Map();
    for (const r of banco) mapBanco.set(chaveDe(m, r), r);
    const mapMem = new Map();
    for (const r of mem) mapMem.set(chaveDe(m, r), r);

    const divergencias = [];
    for (const [k, rMem] of mapMem) {
      const rBanco = mapBanco.get(k);
      if (!rBanco) { divergencias.push({ pk: k, tipo: 'so_na_memoria' }); continue; }
      if (!iguais(rMem, rBanco)) {
        const campos = [];
        const chaves = new Set([...Object.keys(rMem), ...Object.keys(rBanco)]);
        for (const c of chaves) {
          if (!iguais(rMem[c], rBanco[c])) {
            campos.push({ campo: c, memoria: rMem[c], banco: rBanco[c] });
          }
        }
        divergencias.push({ pk: k, tipo: 'conteudo_diferente', campos: campos.slice(0, 5) });
      }
    }
    for (const k of mapBanco.keys()) {
      if (!mapMem.has(k)) divergencias.push({ pk: k, tipo: 'so_no_banco' });
    }

    totalDivergencias += divergencias.length;
    relatorio.push({
      colecao: m.colecao, memoria: mapMem.size, banco: mapBanco.size,
      divergencias: divergencias.slice(0, 10), totalDivergencias: divergencias.length
    });
  }

  return { ok: totalDivergencias === 0, totalDivergencias, relatorio };
}

module.exports = { verificar, prepararAmbiente };

if (require.main === module) {
  (async () => {
    const arg = process.argv.find(a => a.startsWith('--tables='));
    const tables = arg ? arg.split('=')[1].split(',').map(s => s.trim()).filter(Boolean) : null;
    const r = await verificar({ tables });
    for (const t of r.relatorio) {
      const marca = t.totalDivergencias ? 'DIVERGENTE' : 'ok';
      console.log(`[${marca}] ${t.colecao}: memória=${t.memoria} banco=${t.banco}` +
        (t.totalDivergencias ? ` divergências=${t.totalDivergencias}` : ''));
      for (const d of t.divergencias) console.log('   ', JSON.stringify(d));
    }
    console.log(r.ok ? '\nCONSISTENTE: espelho == PostgreSQL' : `\nFALHOU: ${r.totalDivergencias} divergência(s)`);
    process.exit(r.ok ? 0 : 1);
  })().catch(e => { console.error('[test-sync-consistency] erro:', e && (e.stack || e)); process.exit(2); });
}
