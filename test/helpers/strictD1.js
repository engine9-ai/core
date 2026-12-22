/*
  A D1 stand-in over an in-memory SQLite database. It refuses what D1 refuses
  and Node SQLite allows: too many bound parameters, too long a statement.
*/
import Database from 'better-sqlite3';

export const MAX_PARAMETERS = 100;
export const MAX_STATEMENT_BYTES = 100000;

/* `refuse(sql)` may return an error for a statement, to fail a step on purpose. */
export function strictD1() {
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
