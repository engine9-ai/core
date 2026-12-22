/*
  Shared SQL building blocks for Engine9 workers.

  These functions are the canonical implementation of the Engine9 table upsert
  logic.  They are written as prototype-assignable functions (they use `this`
  for worker state: dialect, escaping, describe, query) so both the
  @engine9/server SQLWorker and the @engine9/core SQLWorker use the exact
  same code:

    Worker.prototype.stringToType = sqlShared.stringToType;
    Worker.prototype.buildInsertSql = sqlShared.buildInsertSql;
    Worker.prototype.upsertArray = sqlShared.upsertArray;
    ...

  Required worker surface: this.dialect, this.escapeColumn, this.escapeValue,
  this.escapeTable, this.describe, this.query, this.tables (for error logging).
*/
import { Buffer } from 'node:buffer';
import debug$0 from 'debug';
import JSON5 from 'json5';
import { bool, chunkArray, diffObjectKeysAcrossSamples, getVersionedUUID } from '../utilities.js';

const debug = debug$0('SQLWorker');
const info = debug$0('info:SQLWorker');

/*
  Cloudflare's limits on one D1 query. SQLite itself allows far more, so a
  statement over these passes on Node SQLite and fails on D1.
  https://developers.cloudflare.com/d1/platform/limits/
*/
const D1_STATEMENT_LIMITS = { maxParameters: 100, maxStatementBytes: 100000 };
const NO_STATEMENT_LIMITS = { maxParameters: Infinity, maxStatementBytes: Infinity };

/** The most one statement may carry on this worker's database: `{ maxParameters, maxStatementBytes }`. */
export function statementLimits(worker) {
  return worker?.d1 ? D1_STATEMENT_LIMITS : NO_STATEMENT_LIMITS;
}

/**
 * Split `items` so that each part binds no more parameters than the database
 * allows. `perItem`: parameters one item binds. `reserved`: parameters the
 * statement binds besides. `max`: the most items in a part on any database.
 */
export function chunkByParameters(worker, items, { perItem = 1, reserved = 0, max = Infinity } = {}) {
  const size = Math.min(max, Math.max(1, Math.floor((statementLimits(worker).maxParameters - reserved) / perItem)));
  if (items.length <= size) return items.length ? [items] : [];
  return chunkArray(items, size);
}

/**
 * Rows of a select with an `in (...)` list, in as few queries as the database
 * allows. `sql(marks)` returns the statement for that many placeholders;
 * `valuesAfter` are the parameters that follow the list.
 */
export async function selectInChunks(worker, { items, sql, valuesAfter = [] }) {
  const rows = [];
  for (const chunk of chunkByParameters(worker, items, { reserved: valuesAfter.length })) {
    const { data } = await worker.query({ sql: sql(chunk.map(() => '?').join(',')), values: [...chunk, ...valuesAfter] });
    for (const row of data || []) rows.push(row);
  }
  return rows;
}

/**
 * Run the parts of one write. On D1, where the limits above split it, the
 * parts go as one batch: all of them apply or none do, as with one statement.
 */
export async function runWriteParts(worker, statements) {
  if (worker.d1 && statements.length > 1) {
    await worker.runAtomically(statements);
    return;
  }
  for (const statement of statements) await worker.query(statement);
}

/** One insert per group of `rows` (SQL text) that fits in a statement; one insert where there is no limit. */
export function buildInsertStatements(worker, { rows, ...options }) {
  const { maxStatementBytes } = statementLimits(worker);
  const insert = (part) => worker.buildInsertSql({ ...options, rows: part });
  if (maxStatementBytes === Infinity) return [insert(rows)];
  const room = maxStatementBytes - Buffer.byteLength(insert([]));
  const parts = [];
  let used = Infinity;
  for (const row of rows) {
    const bytes = Buffer.byteLength(row) + 1; // and its comma
    if (used + bytes > room) {
      parts.push([]);
      used = 0;
    }
    parts[parts.length - 1].push(row);
    used += bytes;
  }
  return parts.map(insert);
}

function isGeneratedIdColumn(column) {
  return Boolean(column?.auto_increment || column?.type === 'id_uuid');
}

export function onDuplicate() {
  if (this.dialect?.onDuplicate) return this.dialect.onDuplicate();
  return 'on duplicate key update';
}

export function onDuplicateFieldValue(f) {
  if (this.dialect?.onDuplicateFieldValue) return this.dialect.onDuplicateFieldValue(f);
  return `VALUES(${f})`;
}

/**
 * A table name as a statement on this worker's database must write it.
 * SQLite and D1 need quotes: `transaction` is a reserved word there. A
 * dialect with no `quoteTable` (MySQL) takes the name as given. It does not
 * validate; pass a name through `escapeTable` first when a caller supplied it.
 */
export function quoteTable(worker, table) {
  return worker.dialect?.quoteTable ? worker.dialect.quoteTable(table) : table;
}

export function buildInsertSql(options) {
  const worker = this;
  const {
    table,
    columns,
    rows,
    upsert = false,
    ignoreDupes = false,
    // So, returning has an issue in that not all SQL engines support it
    returning = []
  } = options;
  if (columns.length === 0) throw new Error(`no columns provided for table ${table} before createInsert was called`);
  let sql = 'INSERT';
  if (bool(ignoreDupes, false)) {
    sql += ` ${worker.dialect?.insertIgnoreModifier || 'ignore'} `;
  }
  sql += ` into ${quoteTable(worker, table)} (${columns.map((v) => worker.escapeColumn(v.name)).join(',')}) values ${rows.join(',')}`;
  if (bool(upsert, false)) {
    // Do not rewrite generated primary keys on conflict (auto_increment / id_uuid)
    const updateColumns = columns.filter((column) => !isGeneratedIdColumn(column));
    if (updateColumns.length === 0) {
      const n = worker.escapeColumn(columns[0].name);
      sql += ` ${worker.onDuplicate()} ${n}=${n}`;
    } else {
      sql += ` ${worker.onDuplicate()} ${updateColumns
        .map((column) => {
          const n = worker.escapeColumn(column.name);
          return `${n}=${worker.onDuplicateFieldValue(n)}`;
        })
        .filter(Boolean)
        .join(',')}`;
    }
    // Not everything supports returning fields, but if it does ...
    if (returning?.length > 0) sql += ` returning ${returning.map((d) => this.escapeColumn(d))}`;
  }
  return sql;
}

export function stringToType(_v, _t, length, nullable, defaultValue, nullAsString) {
  const worker = this;
  let t = _t;
  let v = _v;
  t = t.toLowerCase();
  let dt = null;
  switch (t) {
    case 'date':
      if (nullable) {
        if (v === null || v === '') return null;
      }
      dt = new Date(v);
      if (Number.isNaN(dt.getTime())) return null;
      return dt.toISOString().slice(0, 10);
    case 'time':
    case 'datetime':
    case 'datetime2':
    case 'datetimeoffset':
    case 'smalldatetime':
    case 'timestamp':
    case 'timestamp_ntz':
    case 'timestamp without time zone':
      if (v === null && nullable) return null;
      if (v === '' && nullable) return null;
      // this is commented because an undefined date or time is usually a bug on the input
      // if (v === undefined && nullable) return null;
      dt = new Date(v);
      if (Number.isNaN(dt.getTime())) return null;
      return dt.toISOString().slice(0, -5);
    case 'bit':
    case 'int':
    case 'integer':
    case 'bigint':
    case 'smallint':
      if (typeof v === 'bigint') v = Number(v);
      if (v === 0) {
        // we're good
        break;
      }
      if (v === '' || v === undefined || v === 'NULL' || v === null) {
        if (nullable) {
          v = null;
        } else {
          v = defaultValue !== undefined ? defaultValue : 0;
        }
      }
      if (typeof v === 'string') v = v.replace(/[,$]/g, '');
      if (v === parseFloat(v)) v = parseFloat(v);
      break;
    case 'tinyint':
      // blank or undefined is null, or 0 if not nullable
      if (v === '' || v === undefined || v === 'NULL') {
        if (!nullable) v = 0;
        else v = null;
      }
      if (typeof v === 'string') {
        v = v.replace(/[,$]/g, '');
      }
      // for tinyint, it could be a number, so try that first
      if (v === parseFloat(v)) v = parseFloat(v);
      // otherwise it could be a boolean value
      else if (v) {
        v = bool(v);
        // tinyint supports 0 & 1
        v = v ? 1 : 0;
      }
      break;
    case 'text':
    case 'mediumtext':
    case 'enum':
    case 'ntext':
    case 'char':
    case 'varchar':
    case 'nvarchar':
    case 'nvarchar2':
    case 'varchar2':
    case 'character varying': // this is for PostgreSQL
      if (v === '' || v === undefined || (v === 'NULL' && !nullAsString)) {
        if (!nullable) {
          v = '';
        } else v = null;
      } else if (v && length) {
        const type = typeof v;
        if (type === 'object') {
          v = JSON.stringify(v);
        } else if (type === 'string') {
          // it's fine
        } else {
          v = String(v);
        }
        if (v.length > length) {
          if (worker.do_not_slice) {
            /*
                        This is typically used because the Node.js, and MySQL length() functions
                        use a different length for unicode than the column definition,
                        which uses the char_length() variety.
                        */
          } else if (worker.error_on_slice) {
            throw new Error(`Value too long, should be ${length} characters but is ${v.length}:${v}`);
          } else {
            v = v.slice(0, length);
          }
        }
      }
      break;
    case 'decimal':
    case 'float':
    case 'money':
    case 'numeric':
    case 'smallmoney':
    case 'real':
    case 'double':
      if (v === 0) return 0;
      if (v === '' || v === undefined || v === 'NULL') {
        if (!nullable) return 0;
        return null;
      }
      if (typeof v === 'string') v = v.replace(/[,$]/g, '');
      v = parseFloat(v) || 0;
      break;
    case 'jsonb':
      v = typeof v === 'object' ? JSON.stringify(v) : v;
      break;
    default:
  }
  return v;
}

export function getSQLName(n) {
  return n
    .trim()
    .replace(/[^0-9a-zA-Z_-]/g, '_')
    .toLowerCase();
}

/*
  Some standard tables have an id field that is used to increment
*/
export async function upsertArray({ table, array }) {
  if (!Array.isArray(array)) throw new Error('an array is required to upsert');
  if (array.length === 0) return [];
  const desc = await this.describe({ table });
  if (!desc.columns?.length) {
    debug(desc);
    debug('Exising tables:', await this.tables());
    throw new Error(`Error describing ${table}, no columns`);
  }
  // Assign UUID primary keys when callers omit them (same pattern as insertOne / API POST)
  const idUuidColumns = desc.columns.filter((c) => c.type === 'id_uuid');
  if (idUuidColumns.length > 0) {
    array.forEach((o) => {
      idUuidColumns.forEach((col) => {
        if (o[col.name] === undefined || o[col.name] === null || o[col.name] === '') {
          o[col.name] = getVersionedUUID();
        }
      });
    });
  }
  // Use the first object to define the columns we're trying to upsert
  // Otherwise we have to do much less efficient per-item updates.
  // If you need to only specify some values, a previous deduplication
  // run should pre-populate the correct values
  const ignore = ['created_at', 'modified_at']; // these are handled by the database, should not be upserted
  const candidateColumns = desc.columns
    .filter((f) => f.name.indexOf('_hidden_') !== 0)
    .filter((f) => ignore.indexOf(f.name) < 0);
  const includedColumnNamesBySample = diffObjectKeysAcrossSamples(array, {
    includeKeys: candidateColumns.map((c) => c.name)
  });
  const includedColumns = candidateColumns.filter((c) => includedColumnNamesBySample.baselineKeys.indexOf(c.name) >= 0);
  if (includedColumnNamesBySample.mismatches.length > 0) {
    info(
      JSON5.stringify(
        {
          table,
          inconsistentIncludedColumnsSamples: includedColumnNamesBySample.samples.map((sample) => ({
            index: sample.index,
            includedColumns: sample.keys,
            object: sample.object
          }))
        },
        null,
        4
      )
    );
    throw new Error(
      `Inconsistent upsert columns for table '${table}'. Upserting objects have different column names, which could lead to inconsistent results. Column differences across sample records: ${JSON.stringify(includedColumnNamesBySample.mismatches)}`
    );
  }
  if (includedColumns.length === 0) {
    debug('Table columns:', desc.columns.map((d) => d.name).join(), 'data columns:', Object.keys(array[0]).join(','));
    throw new Error('The incoming data does not have any attributes that match column names in the database');
  }
  const rows = array.map((o) => {
    const values = includedColumns.map((def) => {
      const val = o[def.name];
      // Auto-increment columns must be NULL (not 0) for the engine to assign
      // an id -- MySQL treats both as "assign next", but SQLite/D1 insert a
      // literal 0, colliding subsequent rows on primary key 0.
      if (def.auto_increment && (val === null || val === undefined || val === '')) return 'NULL';
      let v = null;
      try {
        v = this.stringToType(val, def.column_type, def.length, def.nullable, def.default_value);
        if (v === undefined) throw new Error('undefined returned');
      } catch (e) {
        info(e);
        info('First record used for included columns:', array[0]);
        throw new Error(
          `Error mapping string to value:  Column '${def.name}', type='${def.column_type}': ${e}, attempted val=${val}, object=${JSON.stringify(o, (_k, value) => (typeof value === 'bigint' ? value.toString() : value))}`
        );
      }
      const s = this.escapeValue(v);
      return String(s).replace(/\?/g, '\\u003F');
    });
    return `(${values.join(',')})`;
  });
  const statements = buildInsertStatements(this, {
    table,
    columns: includedColumns,
    rows,
    upsert: true
    // Returning has an issue in that not all sql engines support it
    // Disable it, you need to get resulting ids in a different way
    // returning,
  });
  try {
    await runWriteParts(this, statements.map((sql) => ({ sql, merge: false })));
    return array;
  } catch (e) {
    info({
      table,
      includedColumns,
      rows,
      statements
    });
    throw e;
  }
}

export async function upsertTables({ tablesToUpsert }) {
  return Promise.all(
    Object.keys(tablesToUpsert).map((table) => {
      const array = tablesToUpsert[table];
      return this.upsertArray({ table, array });
    })
  );
}

export function isSqliteConnectionString(connectionString) {
  return typeof connectionString === 'string' && connectionString.indexOf('sqlite://') === 0;
}

export function isDuplicateKeyError(err) {
  return (
    err?.code === 'ER_DUP_ENTRY' ||
    err?.errno === 1062 ||
    (typeof err?.sqlMessage === 'string' && err.sqlMessage.includes('Duplicate entry')) ||
    (typeof err?.code === 'string' && err.code.indexOf('SQLITE_CONSTRAINT') === 0) ||
    (typeof err?.message === 'string' &&
      (err.message.includes('UNIQUE constraint failed') || err.message.includes('PRIMARY KEY constraint failed')))
  );
}

/** Missing column from MySQL (ER_BAD_FIELD_ERROR) or SQLite / D1. */
export function isMissingColumnError(err) {
  if (!err) return false;
  if (err.code === 'ER_BAD_FIELD_ERROR' || err.errno === 1054) return true;
  return /no such column|unknown column|has no column named/i.test(String(err.message || err.sqlMessage || ''));
}

/** Missing relation from MySQL, SQLite, Postgres, or engine9 describe(). */
export function isMissingTableError(err) {
  if (!err) return false;
  if (err.does_not_exist === true) return true;
  const code = err.code;
  if (code === 'DOES_NOT_EXIST' || code === 'ER_NO_SUCH_TABLE') return true;
  if (err.errno === 1146) return true;
  const message = String(err.message || err.sqlMessage || '');
  return /no such table|unknown table|doesn't exist|could not find table|relation .+ does not exist/i.test(
    message
  );
}

export default {
  onDuplicate,
  onDuplicateFieldValue,
  buildInsertSql,
  stringToType,
  getSQLName,
  upsertArray,
  upsertTables,
  isSqliteConnectionString,
  isDuplicateKeyError,
  isMissingTableError
};
