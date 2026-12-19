/*
  Cloudflare D1 refuses a statement with more than 100 bound parameters or
  more than 100 KB of SQL. Node SQLite allows far more, so these tests use a
  D1 stand-in that refuses what D1 refuses.
*/
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import PersonWorker from '../lib/PersonWorker.js';
import { PersonIdentifierDO } from '../lib/id/index.js';
import { buildInsertStatements, chunkByParameters } from '../lib/sql/shared.js';
import { loadMembershipPolicies } from '../auth/segmentAccess.js';
import { applyContactEdition, deployLegacyIdentifierTable, ensurePluginRow } from './helpers/applySchemas.js';

const MAX_PARAMETERS = 100;
const MAX_STATEMENT_BYTES = 100000;

/* `refuse(sql)` may return an error for a statement, to fail a step on purpose. */
function strictD1() {
  const db = new Database(':memory:');
  const d1 = { db, refuse: null, maxParameters: 0, maxBytes: 0 };
  const run = (sql, values) => {
    const bytes = Buffer.byteLength(sql);
    d1.maxParameters = Math.max(d1.maxParameters, values.length);
    d1.maxBytes = Math.max(d1.maxBytes, bytes);
    if (values.length > MAX_PARAMETERS) throw new Error('D1_ERROR: too many SQL variables: SQLITE_ERROR');
    if (bytes > MAX_STATEMENT_BYTES) throw new Error('D1_ERROR: statement too long: SQLITE_TOOBIG');
    const refused = d1.refuse?.(sql);
    if (refused) throw refused;
    const stmt = db.prepare(sql);
    if (stmt.reader) return { results: stmt.all(...values), meta: { changes: 0 } };
    const r = stmt.run(...values);
    return { results: [], meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } };
  };
  d1.prepare = (sql) => {
    const make = (values) => ({
      bind: (...v) => make(v),
      all: async () => run(sql, values),
      run: async () => run(sql, values),
      exec: () => run(sql, values)
    });
    return make([]);
  };
  d1.batch = async (statements) => db.transaction(() => statements.map((s) => s.exec()))();
  return d1;
}

async function site(options = {}) {
  const d1 = strictD1();
  const worker = new PersonWorker({ accountId: 'd1-limits', d1, ...options });
  await applyContactEdition(worker);
  const plugin = await ensurePluginRow(worker, { path: 'workerbots.ApiTest', name: 'D1 limits' });
  const count = (table) => d1.db.prepare(`select count(*) as n from ${table}`).get().n;
  const post = (batch, more = {}) =>
    worker.processPeople({ pluginId: plugin.id, remoteInputId: 'signup', inputType: 'form', batch, ...more });
  return { d1, worker, plugin, count, post };
}

const emails = (n, prefix = 'p') => Array.from({ length: n }, (_, i) => ({ email: `${prefix}${i}@example.com` }));

/* Every contact field, and a different source code and input on every row. */
const fullRows = (n) =>
  Array.from({ length: n }, (_, i) => ({
    email: `full${i}@example.com`,
    phone: `+1202555${String(i).padStart(4, '0')}`,
    given_name: `Given ${i}`,
    family_name: `Family ${i} ${'é'.repeat(60)}`,
    street_1: `${i} ${'Long Street Name '.repeat(8)}`,
    city: 'Springfield',
    region: 'IL',
    postal_code: '62701',
    remote_person_id: `crm.${i}`,
    remote_input_id: `form-${i}`,
    source_code: `CODE_${i}`
  }));

describe('people batches within the D1 statement limits', () => {
  for (const size of [50, 51, 120, 500]) {
    test(`${size} new emails, then the same ${size} again`, async () => {
      const { d1, count, post } = await site();
      const first = await post(emails(size));
      assert.equal(new Set(first.personIds).size, size);
      const second = await post(emails(size));
      assert.deepEqual(second.personIds, first.personIds, 'the second batch finds the same people');
      for (const table of ['person', 'person_id_email_hash_v1', 'person_email']) assert.equal(count(table), size, table);
      assert.ok(d1.maxParameters <= MAX_PARAMETERS);
    });
  }

  test('500 people with every contact field, inputs, and source codes', async () => {
    const { d1, count, post } = await site();
    const first = await post(fullRows(500));
    const second = await post(fullRows(500));
    assert.equal(new Set(first.personIds).size, 500);
    assert.deepEqual(second.personIds, first.personIds);
    for (const table of ['person', 'person_name', 'person_email', 'person_phone', 'person_address', 'person_remote']) {
      assert.equal(count(table), 500, table);
    }
    assert.ok(d1.maxBytes > MAX_STATEMENT_BYTES / 2, 'the upserts were large enough to be split');
    assert.equal(d1.db.prepare("select family_name from person_name where given_name='Given 499'").get().family_name, `Family 499 ${'é'.repeat(60)}`);
  });

  test('500 new people with the single person_identifier table', async () => {
    const { worker, count, post } = await site({ identifier_store_kind: 'legacy' });
    await deployLegacyIdentifierTable(worker);
    const first = await post(emails(500));
    assert.deepEqual((await post(emails(500))).personIds, first.personIds);
    assert.equal(count('person'), 500);
    assert.equal(count('person_identifier'), 500);
  });

  test('insertArray, erasePeople, and segment policies take long lists', async () => {
    const { d1, worker, plugin, count, post } = await site();
    const { personIds } = await post(emails(250));
    const segments = Array.from({ length: 300 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      plugin_id: plugin.id,
      name: `Segment ${i} ${'x'.repeat(200)}`,
      description: 'y'.repeat(400)
    }));
    await worker.insertArray({ table: 'segment', array: segments });
    const policies = await loadMembershipPolicies(worker, segments.map((s) => s.id));
    assert.equal(Object.keys(policies).length, 300);
    const erased = await worker.erasePeople({ personIds });
    assert.equal(erased.tables.person, 250);
    assert.equal(count('person_email'), 0);
    assert.ok(d1.maxParameters <= MAX_PARAMETERS);
  });

  test('a split upsert applies whole or not at all', async () => {
    const { d1, worker, count } = await site();
    const rows = Array.from({ length: 500 }, (_, i) => ({ person_id: i + 1, given_name: `G${i}`, family_name: 'f'.repeat(250) }));
    d1.refuse = (sql) => (sql.includes("'G499'") ? new Error('D1_ERROR: refused') : null);
    await assert.rejects(worker.upsertArray({ table: 'person_name', array: rows }), /refused/);
    assert.equal(count('person_name'), 0);
    d1.refuse = null;
    await worker.upsertArray({ table: 'person_name', array: rows });
    assert.equal(count('person_name'), 500);
  });
});

describe('a failure saving identifiers', () => {
  test('leaves no blank person, and the same rows can be sent again', async () => {
    const { d1, count, post } = await site();
    d1.refuse = (sql) => (/^insert .*into person_id_email/i.test(sql) ? new Error('D1_ERROR: refused') : null);
    const batch = emails(120);
    await assert.rejects(post(batch), /refused/);
    assert.equal(count('person'), 0);
    assert.ok(batch.every((row) => row.person_id === undefined));
    d1.refuse = null;
    const summary = await post(batch);
    assert.equal(new Set(summary.personIds).size, 120);
    assert.equal(count('person'), 120);
    assert.equal(count('person_email'), 120);
  });

  test('keeps a person one of whose identifiers was saved', async () => {
    const { d1, count, post } = await site();
    d1.refuse = (sql) => (/^insert .*into person_id_phone/i.test(sql) ? new Error('D1_ERROR: refused') : null);
    const rows = () => [{ email: 'both@example.com', phone: '+12025550100' }, { phone: '+12025550101' }];
    await assert.rejects(post(rows()), /refused/);
    const [{ person_id: kept }] = d1.db.prepare('select person_id from person_id_email_hash_v1').all();
    assert.deepEqual(d1.db.prepare('select id from person').all(), [{ id: kept }]);
    d1.refuse = null;
    assert.equal((await post(rows())).personIds[0], kept, 'a retry finds the person that was kept');
    assert.equal(count('person'), 2);
  });

  test('keeps every person when the owners cannot be read', async () => {
    const { d1, count, post } = await site();
    let failed = false;
    d1.refuse = (sql) => {
      if (/^insert .*into person_id_email/i.test(sql)) failed = true;
      return failed && /person_id_email/.test(sql) ? new Error('D1_ERROR: refused') : null;
    };
    await assert.rejects(post(emails(3)), /refused/);
    assert.equal(count('person'), 3);
  });
});

test('the Durable Object store reads at most 128 keys at a time', async () => {
  const stored = new Map(Array.from({ length: 500 }, (_, i) => [`email_hash_v1:${i}`, i + 1]));
  const storage = {
    async get(keys) {
      if (keys.length > 128) throw new RangeError('Maximum number of keys is 128.');
      return new Map(keys.filter((k) => stored.has(k)).map((k) => [k, stored.get(k)]));
    }
  };
  const response = await new PersonIdentifierDO({ storage }).fetch(
    new Request('https://person-ids/find', { method: 'POST', body: JSON.stringify({ keys: [...stored.keys(), 'email_hash_v1:none'] }) })
  );
  assert.equal((await response.json()).entries.length, 500);
});

test('only D1 splits a statement: MySQL and Node SQLite keep one', () => {
  const ids = Array.from({ length: 5000 }, (_, i) => i);
  const buildInsertSql = ({ rows }) => `insert into t values ${rows.join(',')}`;
  const rows = ids.map((i) => `(${i},'${'x'.repeat(100)}')`);
  assert.equal(chunkByParameters({ buildInsertSql }, ids).length, 1);
  assert.equal(buildInsertStatements({ buildInsertSql }, { rows }).length, 1);
  assert.deepEqual(chunkByParameters({ d1: {} }, ids.slice(0, 250), { reserved: 1 }).map((c) => c.length), [99, 99, 52]);
  assert.ok(buildInsertStatements({ d1: {}, buildInsertSql }, { rows }).length > 1);
});
