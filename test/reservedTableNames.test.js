/*
  transaction is a reserved word in SQLite and D1, so a statement that names
  that table must quote it. MySQL accepts it bare.
*/
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import PersonWorker from '../lib/PersonWorker.js';
import mysqlDialect from '../lib/sql/dialects/MySQL.js';
import sqliteDialect from '../lib/sql/dialects/SQLite.js';
import sqlShared, { quoteTable } from '../lib/sql/shared.js';
import { SqlApiKeyStore } from '../auth/index.js';
import { createApi } from '../api/index.js';
import { getVersionedUUID } from '../lib/utilities.js';
import transactionPlugin from '@engine9/schemas/transaction/core/index.js';
import { applyContactEdition, applySchemaPlugin, ensurePluginRow } from './helpers/applySchemas.js';
import { strictD1 } from './helpers/strictD1.js';

const TRANSACTIONS = '@engine9/schemas/transaction/core';

const databases = {
  D1: () => ({ d1: strictD1() }),
  'Node SQLite': () => ({ auth: { database_connection: 'sqlite://:memory:' } })
};

const opened = [];
after(() => Promise.all(opened.map((worker) => worker.destroy())));

async function site(options) {
  const worker = new PersonWorker({ accountId: 'reserved-names', ...options });
  opened.push(worker);
  await applyContactEdition(worker);
  await applySchemaPlugin(worker, TRANSACTIONS);
  const plugin = await ensurePluginRow(worker, { path: 'workerbots.ApiTest', name: 'Reserved names' });
  const all = async () => (await worker.query('select * from "transaction" order by remote_entry_id')).data;
  return { worker, plugin, all };
}

const transactions = (n, more = {}) =>
  Array.from({ length: n }, (_, i) => ({
    id: getVersionedUUID(),
    ts: '2026-12-01T00:00:00.000Z',
    input_id: '00000000-0000-4000-8000-000000000001',
    entry_type_id: 10,
    person_id: i + 1,
    amount: 25,
    remote_entry_id: `t${String(i).padStart(4, '0')}`,
    ...more
  }));

for (const [name, options] of Object.entries(databases)) {
  describe(`the transaction table on ${name}`, () => {
    test('insertArray, insertOne, and upsertArray', async () => {
      const { worker, all } = await site(options());
      const rows = transactions(700, { remote_page_name: 'x'.repeat(200) });
      await worker.insertArray({ table: 'transaction', array: rows.slice(0, 350) });
      assert.equal((await all()).length, 350);
      await worker.upsertArray({ table: 'transaction', array: rows.map((r) => ({ ...r, amount: 40 })) });
      const stored = await all();
      assert.equal(stored.length, 700, 'rows already there were updated, not added again');
      assert.ok(stored.every((r) => Number(r.amount) === 40));
      await worker.insertOne({ table: 'transaction', row: transactions(1, { remote_entry_id: 'one' })[0] });
      assert.equal((await all()).length, 701);
    });

    test('the people pipeline writes them, and the same rows again add none', async () => {
      const { worker, plugin, all } = await site(options());
      const batch = () =>
        Array.from({ length: 120 }, (_, i) => ({
          email: `donor${i}@example.com`,
          ts: '2026-12-01T00:00:00.000Z',
          entry_type: 'TRANSACTION',
          remote_entry_id: `gift-${i}`,
          amount: 10 + i
        }));
      const post = () =>
        worker.processPeople({
          pluginId: plugin.id,
          remoteInputId: 'gifts',
          inputType: 'transaction',
          extraTransforms: { upsert: [{ path: `${TRANSACTIONS}:transforms:upsert` }] },
          batch: batch()
        });
      const { personIds } = await post();
      assert.equal((await all()).length, 120);
      await post();
      const stored = await all();
      assert.equal(stored.length, 120);
      assert.deepEqual(new Set(stored.map((r) => r.person_id)), new Set(personIds));
    });

    test('a transform binding and a configured read select from it', async () => {
      const { worker, plugin } = await site(options());
      await worker.insertArray({ table: 'transaction', array: transactions(3) });
      const { boundItems } = await worker.resolveBindings({
        bindings: transactionPlugin.transforms.appendTransactionSummary.bindings,
        path: TRANSACTIONS,
        batch: [{ person_id: 1 }, { person_id: 2 }]
      });
      assert.equal(boundItems.allTransactions.length, 2);

      const keyStore = new SqlApiKeyStore({ worker });
      await keyStore.deploy();
      const { key } = await keyStore.create({ name: 'site', scopes: ['data:read'] });
      const api = createApi({
        worker,
        keyStore,
        config: { pluginId: plugin.id, reads: { gifts: { table: 'transaction', columns: ['amount'], personColumn: 'person_id' } } }
      });
      const read = await api.handle({
        method: 'GET',
        path: '/read/gifts',
        query: { person_id: '2' },
        headers: { authorization: `Bearer ${key}` }
      });
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.equal(read.body.records, 1);
    });

    test('truncate, createView, and drop', async () => {
      const { worker, all } = await site(options());
      await worker.insertArray({ table: 'transaction', array: transactions(3) });
      await worker.truncate({ table: 'transaction' });
      assert.equal((await all()).length, 0);
      await worker.drop({ table: 'transaction' });
      await assert.rejects(worker.describe({ table: 'transaction' }), { code: 'DOES_NOT_EXIST' });
      await worker.createView({ table: 'transaction', sql: 'select 1 as id' });
      await worker.createView({ table: 'transaction', sql: 'select 2 as id', replace: true });
      assert.equal((await worker.query('select id from "transaction"')).data[0].id, 2);
    });
  });
}

describe('quoteTable', () => {
  const insert = (dialect, table) =>
    sqlShared.buildInsertSql.call(
      { dialect, escapeColumn: dialect.escapeColumn },
      { table, columns: [{ name: 'id' }], rows: ['(1)'] }
    );

  test('SQLite and D1 quote a plain name, and leave one already quoted or qualified', () => {
    assert.match(insert(sqliteDialect, 'transaction'), /into "transaction" \(/);
    for (const table of ['"transaction"', '`transaction`', 'main."transaction"']) {
      assert.equal(quoteTable({ dialect: sqliteDialect }, table), table);
    }
  });

  test('MySQL statements are unchanged, with or without a database prefix', () => {
    assert.match(insert(mysqlDialect, 'transaction'), /into transaction \(/);
    assert.match(insert(mysqlDialect, 'other_db.transaction'), /into other_db\.transaction \(/);
  });
});
