'use strict';
/**
 * Remove TODAS as barbearias do banco (dados de teste) + desvincula usuarios.
 * RODE COM O SERVIDOR PARADO (o server espelha o PG em memoria e ressincroniza).
 * Uso: node scripts/limpar-todas-barbearias.js
 */
require('dotenv').config();
const knexfile = require('../knexfile');
const env = process.env.NODE_ENV || 'development';
const knexConfig = knexfile[env] || knexfile.development || knexfile;
const knex = require('knex')(knexConfig);

async function main() {
  const counts = {};
  const tables = ['barbershops','users','appointments','services','professionals','clients'];
  for (const t of tables) {
    const r = await knex(t).count('* as n').catch(() => [{n:'?'}]);
    counts[t] = r[0].n;
  }
  console.log('Antes:', counts);

  await knex.transaction(async (trx) => {
    const shops = await trx('barbershops').select('id');
    const ids = shops.map(s => s.id);
    console.log('Barbearias a remover:', ids.length);

    const hasCol = async (table, col) => {
      const r = await trx('information_schema.columns').where({ table_name: table, column_name: col }).first();
      return !!r;
    };
    const safe = async (label, fn) => {
      const sp = 'sp_' + label.replace(/[^a-zA-Z0-9]/g,'_').slice(0,40);
      try {
        await trx.raw('SAVEPOINT ' + sp);
        const n = await fn();
        await trx.raw('RELEASE SAVEPOINT ' + sp);
        console.log(' -', label, ':', n);
      } catch (e) {
        await trx.raw('ROLLBACK TO SAVEPOINT ' + sp);
        console.log(' -', label, ': pulado (' + e.message.split('\n')[0] + ')');
      }
    };
    const delWhereIn = async (label, table, col) => {
      if (!ids.length) { console.log(' -', label, ': 0'); return; }
      if (!(await hasCol(table, col))) { console.log(' -', label, ': pulado (sem coluna)'); return; }
      await safe(label, () => trx(table).whereIn(col, ids).del());
    };

    // filhos por appointment/service/professional
    if (ids.length && await hasCol('appointment_services','appointment_id')) {
      await safe('appointment_services(por appointment)', () => trx('appointment_services')
        .whereIn('appointment_id', trx('appointments').select('id').whereIn('barbershop_id', ids)).del());
    } else { console.log(' - appointment_services(por appointment) : 0/pulado'); }
    if (ids.length && await hasCol('appointment_services','service_id')) {
      await safe('appointment_services(por service)', () => trx('appointment_services')
        .whereIn('service_id', trx('services').select('id').whereIn('barbershop_id', ids)).del());
    }

    await delWhereIn('appointments','appointments','barbershop_id');
    await delWhereIn('reviews','reviews','barbershop_id');
    await delWhereIn('gallery_images','gallery_images','barbershop_id');
    await delWhereIn('notifications','notifications','barbershop_id');
    await delWhereIn('tickets(salao_id)','tickets','salao_id');
    await delWhereIn('tickets(barbershop_id)','tickets','barbershop_id');
    await delWhereIn('payments','payments','barbershop_id');
    await delWhereIn('subscriptions','subscriptions','barbershop_id');
    await delWhereIn('schedule_exceptions','schedule_exceptions','barbershop_id');
    await delWhereIn('working_hours','working_hours','barbershop_id');

    if (ids.length && await hasCol('professional_services','professional_id')) {
      await safe('professional_services(por prof)', () => trx('professional_services')
        .whereIn('professional_id', trx('professionals').select('id').whereIn('barbershop_id', ids)).del());
    }
    if (ids.length && await hasCol('professional_services','service_id')) {
      await safe('professional_services(por serv)', () => trx('professional_services')
        .whereIn('service_id', trx('services').select('id').whereIn('barbershop_id', ids)).del());
    }

    await delWhereIn('professionals','professionals','barbershop_id');
    await delWhereIn('services','services','barbershop_id');
    await delWhereIn('clients','clients','barbershop_id');
    await delWhereIn('blocked_clients','blocked_clients','barbershop_id');
    await delWhereIn('relatorios_diarios','relatorios_diarios','barbershop_id');
    await delWhereIn('reports(target_barbershop_id)','reports','target_barbershop_id');
    await delWhereIn('reports(barbershop_id)','reports','barbershop_id');
    await delWhereIn('reembolsos','reembolsos','barbershop_id');
    await delWhereIn('bot_chats(loja_id)','bot_chats','loja_id');
    await delWhereIn('bot_chats(barbershop_id)','bot_chats','barbershop_id');
    await delWhereIn('bot_history','bot_history','barbershop_id');
    await delWhereIn('bot_config','bot_config','barbershop_id');

    await safe('users.barbershop_id=NULL', () => trx('users').whereNotNull('barbershop_id').update({ barbershop_id: null }));
    if (ids.length) await safe('barbershops', () => trx('barbershops').whereIn('id', ids).del());
    else console.log(' - barbershops : 0');
  });

  const after = {};
  for (const t of ['barbershops','users','appointments','services','professionals','clients']) {
    const r = await knex(t).count('* as n').catch(() => [{n:'?'}]);
    after[t] = r[0].n;
  }
  console.log('Depois:', after);
  console.log('OK. Reinicie o servidor para recarregar o espelho em memoria.');
}

main().catch(e => { console.error('ERRO:', e.message); process.exit(1); }).finally(() => knex.destroy());
