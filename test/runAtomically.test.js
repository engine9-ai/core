import assert from 'node:assert';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import SQLWorker from '../lib/SQLWorker.js';

/* A D1Database stand-in over better-sqlite3: prepare/bind/all/run, and batch as one transaction. */
function fakeD1() {
  const db = new Database(':memory:');
  const prepare = (sql) => {
    const make = (values = []) => ({
      bind: (...v) => make(v),
      all: async () => ({ results: db.prepare(sql).all(...values) }),
      run: async () => {
        const r = db.prepare(sql).run(...values);
        return { meta: { changes: r.changes, last_row_id: r.lastInsertRowid } };
      },
      _exec: () => {
        const stmt = db.prepare(sql);
        if (stmt.reader) return { results: stmt.all(...values), meta: { changes: 0 } };
        const r = stmt.run(...values);
        return { results: [], meta: { changes: r.changes } };
      }
    });
    return make();
  };
  return {
    db,
    prepare,
    batch: async (stmts) => db.transaction(() => stmts.map((s) => s._exec()))()
  };
}

async function exercise(worker) {
  await worker.query('create table t (id integer primary key, v text)');
  const out = await worker.runAtomically([
    { sql: 'insert into t (id,v) values (?,?)', values: [1, 'a'] },
    { sql: 'insert into t (id,v) values (?,?)', values: [2, 'b'] }
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].records, 1);
  await assert.rejects(
    worker.runAtomically([
      { sql: 'delete from t where id=?', values: [1] },
      { sql: 'insert into t (id,v) values (?,?)', values: [2, 'duplicate'] }
    ])
  );
  const { data } = await worker.query('select id,v from t order by id');
  assert.deepEqual(
    data.map((r) => [Number(r.id), r.v]),
    [
      [1, 'a'],
      [2, 'b']
    ],
    'a failed statement leaves the earlier ones undone'
  );
  assert.deepEqual(await worker.runAtomically([]), []);
}

describe('runAtomically', () => {
  it('applies all statements or none on SQLite (knex transaction)', async () => {
    const worker = new SQLWorker({
      accountId: 'atomic',
      auth: { database_connection: 'sqlite://:memory:' }
    });
    try {
      await exercise(worker);
    } finally {
      await worker.destroy();
    }
  });

  it('applies all statements or none on D1 (batch)', async () => {
    const d1 = fakeD1();
    const worker = new SQLWorker({ accountId: 'atomic', d1 });
    await exercise(worker);
  });
});
