/*
  Engine9 client SQL worker.

  A slim, portable SQL layer sharing the exact table upsert logic used by the
  Engine9 server (see ./sql/shared.js).  Supports three connection modes:

    1. Cloudflare D1:      new SQLWorker({ accountId, d1: env.DB })
    2. SQLite (node):      new SQLWorker({ accountId, auth: { database_connection: 'sqlite:///path/db.sqlite' } })
    3. MySQL (node):       new SQLWorker({ accountId, auth: { database_connection: 'mysql://user:pass@host/db' } })

  D1 and sqlite:// use the shared SQLite dialect; everything else uses MySQL.
  knex/better-sqlite3/mysql2 are optional peers only needed for node modes.
*/
import debug$0 from 'debug';
import sqliteDialect from './sql/dialects/SQLite.js';
import sqlShared, { buildInsertStatements, isSqliteConnectionString, quoteTable, runWriteParts } from './sql/shared.js';
import { sqlIndexName } from './sql/sqlIndexName.js';
import { ObjectError, bool, parseRegExp, getVersionedUUID } from './utilities.js';
import { SqlApiKeyStore } from '../auth/index.js';

const debug = debug$0('client:SQLWorker');
const info = debug$0('info:client:SQLWorker');

const SELECTISH = /^\s*(select|with|pragma|explain|show)\b/i;

/* Wraps a Cloudflare D1Database binding with a knex.raw-compatible surface,
   returning better-sqlite3 shaped results so the SQLite dialect's
   parseQueryResults works unchanged. */
class D1Connection {
  constructor(d1) {
    this.d1 = d1;
    this.sqlVersion = 'sqlite-d1';
  }
  async raw(sql, values = []) {
    let stmt = this.d1.prepare(sql);
    if (values && values.length > 0) stmt = stmt.bind(...values);
    if (SELECTISH.test(sql)) {
      const { results } = await stmt.all();
      return results || [];
    }
    const r = await stmt.run();
    return {
      changes: r?.meta?.changes ?? 0,
      lastInsertRowid: r?.meta?.last_row_id
    };
  }
}

function dialectFromConnectionString(connectionString) {
  if (isSqliteConnectionString(connectionString)) {
    return sqliteDialect;
  }
  return null;
}

function Worker(config = {}) {
  this.accountId = config.accountId || 'client';
  // The account's permanent handle: every id namespaced under an account
  // (role segments, non-schema plugin ids, the Durable Object store) is
  // computed from this, never from accountId. Defaults to accountId so an
  // account that has never set a handle gets byte-identical ids to before
  // this existed; once set, a handle must never change (see auth/roles.js).
  this.accountHandle = config.accountHandle || this.accountId;
  this.accountName = config.accountName || config.name || null;
  // Optional Durable Object namespace for compact person-id lookups (wrangler PERSON_IDS)
  this.personIds = config.personIds || config.PERSON_IDS || null;
  // Optional override for identifier_store_kind (normally read from setting table)
  if (config.identifier_store_kind != null) {
    this.identifier_store_kind = config.identifier_store_kind;
  }
  // Build-time plugin registry (lib/pluginRegistry.js); else the process default.
  if (config.plugins) this.plugins = config.plugins;
  if (config.d1) {
    this.d1 = config.d1;
    this.dialect = sqliteDialect;
    this.connection = new D1Connection(config.d1);
  } else if (config.knex) {
    this.knex = config.knex;
    this.connection = config.knex;
    this.auth = config.auth || {};
    this.dialect = config.dialect || dialectFromConnectionString(this.auth.database_connection);
  } else {
    const resolvedAccount =
      typeof Worker.resolveAccount === 'function' ? Worker.resolveAccount(config.accountId) : null;
    const auth =
      config.auth?.database_connection
        ? { ...config.auth }
        : resolvedAccount?.auth?.database_connection
          ? { ...resolvedAccount.auth }
          : typeof Worker.resolveAccountAuth === 'function'
            ? Worker.resolveAccountAuth(config.accountId)
            : null;
    if (!auth?.database_connection) {
      throw new Error('SQLWorker requires one of: d1 (Cloudflare binding), knex, or auth.database_connection');
    }
    this.auth = { ...auth };
    if (!this.accountName && resolvedAccount?.name) {
      this.accountName = resolvedAccount.name;
    }
    this.dialect = dialectFromConnectionString(this.auth.database_connection);
    // MySQL dialect is loaded lazily in connect() -- it requires mysql2
  }
}

Worker.prototype.info = function () {
  return {
    driver: this.dialect?.driver || (this.dialect?.name === 'MySQL' ? 'mysql' : 'unknown'),
    dialect: this.dialect
  };
};

Worker.prototype.connect = async function () {
  if (this.connection) {
    if (!this.dialect) {
      const { default: mysqlDialect } = await import('./sql/dialects/MySQL.js');
      this.dialect = mysqlDialect;
    }
    return this.connection;
  }
  const s = this.auth?.database_connection;
  if (!s) throw new Error('No database_connection configured');
  if (s.match(/[#{}]+/)) throw new Error('Invalid connection string, contains some unescaped characters');
  const { default: Knex } = await import('knex');
  if (!this.dialect) {
    const { default: mysqlDialect } = await import('./sql/dialects/MySQL.js');
    this.dialect = mysqlDialect;
  }
  const knex = Knex(this.dialect.getKnexConfig(s));
  knex.sqlVersion = await this.dialect.getSqlVersion(knex);
  this.connection = knex;
  this.knex = knex;
  return knex;
};

Worker.prototype.destroy = async function () {
  if (this.knex?.destroy) await this.knex.destroy();
  this.connection = null;
  this.knex = null;
};
Worker.prototype.destroyAll = Worker.prototype.destroy;

Worker.prototype.parseQueryResults = function ({ sql, results, includeColumns }) {
  if (this.dialect?.parseQueryResults) {
    const o = this.dialect.parseQueryResults({ sql, results, includeColumns });
    if (results && !Array.isArray(results) && results.lastInsertRowid !== undefined) {
      o.lastInsertRowid = results.lastInsertRowid;
    }
    return o;
  }
  // MySQL via knex
  let data;
  let records;
  let modified;
  if (Array.isArray(results)) {
    [data] = results;
    if (Array.isArray(data)) {
      records = data.length;
    } else {
      // OkPacket
      records = data.affectedRows;
      modified = data.changedRows;
      const lastInsertRowid = data.insertId;
      data = [];
      return { data, records, modified, lastInsertRowid };
    }
  } else {
    data = [];
    records = results?.changes;
    modified = results?.changes;
  }
  return { data, records, modified };
};

const columnNameMatch = /^[a-zA-Z0-9_]+$/;
Worker.prototype.escapeColumn = function (f) {
  if (!f.match(columnNameMatch)) throw new Error(`Invalid field name: ${f}`);
  return this.dialect.escapeColumn(f);
};
Worker.prototype.escapeValue = function (t) {
  return this.dialect.escapeValue(t);
};
const tableNameMatch = /^[a-zA-Z0-9_]+$/;
Worker.prototype.escapeTable = function (t) {
  if (!t.match(tableNameMatch)) throw new Error(`Invalid table name: ${t}`);
  return t;
};
Worker.prototype.addLimit = function (sql, limit, offset) {
  return this.dialect.addLimit(sql, limit, offset);
};

Worker.prototype.query = async function (options) {
  let opts = options;
  if (typeof options === 'string') opts = { sql: options };
  if (!opts.sql) throw new Error('No sql provided');
  const connection = await this.connect();
  try {
    const results = await connection.raw(opts.sql, opts.values || []);
    return this.parseQueryResults({ sql: opts.sql, results, includeColumns: opts.includeColumns });
  } catch (e) {
    info('Error running query for account:', this.accountId, opts.sql?.slice(0, 500), e.message);
    throw e;
  }
};

/*
  Run statements ([{ sql, values }]) so that either all of them apply or none do, and return one
  parsed result per statement. D1 has no transaction that spans several calls, so it gets a single
  batch, which D1 runs as one transaction. Everything else (MySQL, SQLite, and any knex dialect a
  plugin adds) runs them in one knex transaction on one connection.
*/
Worker.prototype.runAtomically = async function (statements = []) {
  if (!statements.length) return [];
  const connection = await this.connect();
  if (this.d1) {
    const prepared = statements.map((s) => {
      const stmt = this.d1.prepare(s.sql);
      return s.values?.length ? stmt.bind(...s.values) : stmt;
    });
    const results = await this.d1.batch(prepared);
    return results.map((r) => ({
      data: r?.results || [],
      records: r?.meta?.changes ?? 0,
      modified: r?.meta?.changes ?? 0
    }));
  }
  if (typeof connection?.transaction !== 'function') {
    throw new Error('runAtomically needs a knex connection or a D1 binding');
  }
  return connection.transaction(async (trx) => {
    const out = [];
    for (const s of statements) {
      const results = await trx.raw(s.sql, s.values || []);
      out.push(this.parseQueryResults({ sql: s.sql, results }));
    }
    return out;
  });
};

Worker.prototype.ok = async function () {
  const { data } = await this.query('select 1 as ok');
  return data[0];
};

function normalizeCreateApiKeyOptions(opts = {}) {
  let { scopes } = opts;
  if (typeof scopes === 'string') scopes = scopes.split(',');
  return {
    name: opts.name || '',
    scopes,
    defaultRoleId: opts.defaultRoleId ?? opts.default_role_id ?? opts['default-role-id'] ?? null,
    expiresAt: opts.expiresAt ?? opts.expires_at ?? opts['expires-at'] ?? null,
    key: opts.key || null
  };
}

function normalizeApiKeyIdOptions(opts = {}) {
  return { id: opts.id || opts.key_id || null };
}

function normalizeListApiKeyOptions(opts = {}) {
  return {
    includeInactive: opts.includeInactive ?? opts.include_inactive ?? true,
    name: opts.name || null,
    id: opts.id || opts.key_id || null,
    active: opts.active
  };
}

function normalizeUpdateApiKeyOptions(opts = {}) {
  let { scopes } = opts;
  if (typeof scopes === 'string') scopes = scopes.split(',');
  const out = {
    id: opts.id || opts.key_id || null
  };
  if (opts.name !== undefined) out.name = opts.name;
  if (scopes !== undefined) out.scopes = scopes;
  if (opts.defaultRoleId !== undefined || opts.default_role_id !== undefined) {
    out.defaultRoleId = opts.defaultRoleId ?? opts.default_role_id;
  }
  if (opts.expiresAt !== undefined || opts.expires_at !== undefined) {
    out.expiresAt = opts.expiresAt ?? opts.expires_at;
  }
  if (opts.active !== undefined) out.active = opts.active;
  return out;
}

async function apiKeyStore(worker) {
  const store = new SqlApiKeyStore({ worker });
  await store.deploy();
  return store;
}

/* Deploy api_key if missing, then SqlApiKeyStore.create. Plaintext key once. */
Worker.prototype.createApiKey = async function (opts = {}) {
  return (await apiKeyStore(this)).create(normalizeCreateApiKeyOptions(opts));
};
Worker.prototype.createApiKey.metadata = {
  description:
    'Deploy the api_key table if missing, then create a hashed Engine9 API key. The plaintext key is returned once.',
  options: {
    name: { description: 'Human-readable key name' },
    scopes: {
      required: true,
      description: 'Comma-separated or array of scopes (e.g. tasks:read,tasks:schedule or admin)'
    },
    defaultRoleId: { description: 'Optional default role (segment UUID)' },
    expiresAt: { description: 'Optional expiration datetime' }
  }
};

Worker.prototype.listApiKeys = async function (opts = {}) {
  return (await apiKeyStore(this)).list(normalizeListApiKeyOptions(opts));
};
Worker.prototype.listApiKeys.metadata = {
  description: 'List API keys for this account (no plaintext, no key_hash).',
  options: {
    includeInactive: { description: 'Include revoked keys (default true)' },
    name: { description: 'Optional exact name filter' },
    id: { description: 'Optional key id filter' },
    active: { description: 'Optional active flag filter' }
  }
};

Worker.prototype.getApiKey = async function (opts = {}) {
  return (await apiKeyStore(this)).get(normalizeApiKeyIdOptions(opts));
};
Worker.prototype.getApiKey.metadata = {
  description: 'Load one API key record by id (no plaintext).',
  options: {
    id: { required: true, description: 'api_key.id UUID' }
  }
};

Worker.prototype.updateApiKey = async function (opts = {}) {
  return (await apiKeyStore(this)).update(normalizeUpdateApiKeyOptions(opts));
};
Worker.prototype.updateApiKey.metadata = {
  description: 'Update key name, scopes, default role, expiration, or active flag without rotating the secret.',
  options: {
    id: { required: true, description: 'api_key.id UUID' },
    name: { description: 'Human-readable key name' },
    scopes: { description: 'Replacement scopes list (comma-separated or array)' },
    defaultRoleId: { description: 'Default role (segment UUID), or empty to clear' },
    expiresAt: { description: 'Expiration datetime, or empty to clear' },
    active: { description: 'true to enable, false to disable' }
  }
};

Worker.prototype.revokeApiKey = async function (opts = {}) {
  return (await apiKeyStore(this)).revoke(normalizeApiKeyIdOptions(opts));
};
Worker.prototype.revokeApiKey.metadata = {
  description: 'Deactivate an API key. The secret cannot be recovered.',
  options: {
    id: { required: true, description: 'api_key.id UUID' }
  }
};

Worker.prototype.rotateApiKey = async function (opts = {}) {
  const store = await apiKeyStore(this);
  const { id } = normalizeApiKeyIdOptions(opts);
  const created = normalizeCreateApiKeyOptions(opts);
  return store.rotate({
    id,
    name: opts.name !== undefined ? created.name : undefined,
    scopes: opts.scopes !== undefined ? created.scopes : undefined,
    defaultRoleId:
      opts.defaultRoleId !== undefined || opts.default_role_id !== undefined
        ? created.defaultRoleId
        : undefined,
    expiresAt: opts.expiresAt !== undefined || opts.expires_at !== undefined ? created.expiresAt : undefined
  });
};
Worker.prototype.rotateApiKey.metadata = {
  description:
    'Create a new key (copying metadata when omitted), revoke the old one, and return the new plaintext once.',
  options: {
    id: { required: true, description: 'api_key.id of the key to revoke' },
    name: { description: 'Optional new name' },
    scopes: { description: 'Optional new scopes' },
    defaultRoleId: { description: 'Optional new default role' },
    expiresAt: { description: 'Optional new expiration' }
  }
};

Worker.prototype.tables = async function (options = {}) {
  let d;
  if (this.dialect?.introspection?.tableNames) {
    d = await this.dialect.introspection.tableNames(this, options);
  } else {
    // MySQL/MariaDB: honor type so callers like truncate({ type: 'table' }) do not
    // attempt TRUNCATE on views (*_summary and similar).
    let sql = 'select TABLE_NAME from information_schema.tables where table_schema=database()';
    if (options.type === 'view') {
      sql += " and table_type='VIEW'";
    } else if (options.type === 'table') {
      sql += " and table_type='BASE TABLE'";
    }
    const { data } = await this.query(sql);
    d = data.map((t) => t.TABLE_NAME || t.table_name);
  }
  d.sort((a, b) => (a < b ? -1 : 1));
  if (options.filter) {
    const filters = options.filter.split(',').map((r) => parseRegExp(r));
    d = d.filter((t) => filters.some((r) => t.match(r)));
  }
  if (!bool(options.includeTemp, false)) {
    d = d.filter((t) => t.indexOf('temp_') !== 0);
  }
  return { tables: d, records: d.length };
};

Worker.prototype.describe = async function (opts) {
  const { table } = opts;
  if (!table) throw new Error(`No table provided to describe with opts ${Object.keys(opts)}`);
  await this.connect();
  if (this.dialect?.introspection?.describe) {
    return this.dialect.introspection.describe(this, opts);
  }
  // MySQL information_schema path
  const sql = `select database() as DB,
  COLUMN_NAME,COLUMN_TYPE,DATA_TYPE,IS_NULLABLE,COLUMN_DEFAULT,CHARACTER_MAXIMUM_LENGTH,EXTRA
   FROM information_schema.columns WHERE table_schema = Database() AND table_name = '${this.escapeTable(table)}' order by ORDINAL_POSITION`;
  const r = await this.query({ sql });
  const cols = r.data;
  if (cols.length === 0) throw new ObjectError({ message: `Could not find table ${table}`, code: 'DOES_NOT_EXIST' });
  // MariaDB stores JSON as LONGTEXT with a column-level json_valid() CHECK;
  // the dialect reads that CHECK to report the column as json. MySQL 8.x
  // CHECK_CONSTRAINTS has neither LEVEL nor TABLE_NAME, so only MariaDB asks.
  let constraints = [];
  if (this.dialect?.supportsColumnLevelCheckConstraints?.(this.connection?.sqlVersion)) {
    const { data } = await this.query({
      sql: `select CONSTRAINT_NAME, CHECK_CLAUSE from information_schema.check_constraints
        where CONSTRAINT_SCHEMA = database() and LEVEL = 'COLUMN' and TABLE_NAME = '${this.escapeTable(table)}'`,
      logQueries: false
    });
    constraints = (data || []).map((c) => ({
      name: c.CONSTRAINT_NAME ?? c.constraint_name,
      clause: c.CHECK_CLAUSE ?? c.check_clause
    }));
  }
  cols.forEach((c) => {
    Object.keys(c).forEach((k) => {
      c[k.toUpperCase()] = c[k];
    });
  });
  const results = { table, database: cols[0].DB };
  results.columns = cols.map((d) => {
    let defaultValue = d.COLUMN_DEFAULT;
    if (defaultValue === 'NULL') defaultValue = null;
    else if (defaultValue === null) defaultValue = undefined;
    else if (typeof defaultValue === 'string') {
      // MySQL/MariaDB information_schema returns numeric defaults as strings.
      // dialectToStandard also coerces; do it here so TINYINT(1) → boolean first.
      const type = String(d.COLUMN_TYPE || '').toUpperCase();
      let v = defaultValue;
      if (v.match(/^'.*'$/)) v = v.slice(1, -1);
      if (type === 'TINYINT(1)') {
        defaultValue = v === '1';
      } else if ((type.indexOf('INT') === 0 || type.indexOf('BIGINT') === 0) && /^-?\d+$/.test(v)) {
        defaultValue = parseInt(v, 10);
      } else if (
        (type.indexOf('FLOAT') === 0 || type.indexOf('DOUBLE') === 0 || type.indexOf('DECIMAL') === 0) &&
        v !== '' &&
        !Number.isNaN(Number(v))
      ) {
        defaultValue = parseFloat(v);
      }
    }
    const o = {
      name: d.COLUMN_NAME,
      column_type: d.COLUMN_TYPE,
      length: d.CHARACTER_MAXIMUM_LENGTH,
      nullable: d.IS_NULLABLE.toUpperCase() === 'YES',
      extra: d.EXTRA,
      default_value: defaultValue,
      auto_increment: (d.EXTRA || '').toUpperCase().indexOf('AUTO_INCREMENT') >= 0,
      constraints: constraints.find((con) => con.name === d.COLUMN_NAME)?.clause || ''
    };
    return this.dialect.dialectToStandard(o, {});
  });
  return results;
};

Worker.prototype.indexes = async function ({ table, unique, primary }) {
  await this.connect();
  if (this.dialect?.introspection?.indexes) {
    return this.dialect.introspection.indexes(this, { table, unique, primary });
  }
  let sql = `SELECT index_name,group_concat(column_name order by seq_in_index) as columns, not(non_unique) as \`unique\`
    FROM INFORMATION_SCHEMA.STATISTICS where TABLE_SCHEMA = database()
    and table_name='${this.escapeTable(table)}'`;
  if (bool(unique, false)) sql += ' and non_unique=0';
  if (bool(primary, false)) sql += " and index_name='PRIMARY'";
  sql += ' group by table_name,index_name,`unique`';
  const { data } = await this.query(sql);
  return data.map((i) => ({
    index_name: i.INDEX_NAME || i.index_name,
    columns: (i.columns || '').split(','),
    primary: (i.INDEX_NAME || i.index_name) === 'PRIMARY',
    unique: !!i.unique
  }));
};

Worker.prototype.tableType = async function (options) {
  await this.connect();
  const sql = this.dialect?.introspection?.getTypeQuery
    ? this.dialect.introspection.getTypeQuery(this, options.table)
    : `SELECT TABLE_TYPE as type FROM information_schema.tables where table_schema = Database() AND table_name = ${this.escapeValue(options.table)}`;
  const { data } = await this.query(sql);
  if (!data[0]) {
    const error = new Error(`tableType: Could not find type of table ${options.table}`);
    error.does_not_exist = true;
    throw error;
  }
  const test = data[0].type || data[0].TYPE;
  switch (test) {
    case 'BASE TABLE':
    case 'TABLE':
      return 'table';
    case 'VIEW':
      return 'view';
    default:
      throw new Error(`tableType does not recognize type ${test}`);
  }
};

Worker.prototype.drop = async function ({ table }) {
  if (!table) throw new Error('table is required');
  try {
    const type = await this.tableType({ table });
    return await this.query(`drop ${type} if exists ${quoteTable(this, this.escapeTable(table))}`);
  } catch (e) {
    if (e.does_not_exist) return e;
    throw e;
  }
};

Worker.prototype.truncate = async function ({ table }) {
  if (!table) throw new Error('table is required');
  if (this.dialect?.getTruncateSQL) {
    return this.query(this.dialect.getTruncateSQL(this.escapeTable(table)));
  }
  return this.query(`truncate table ${this.escapeTable(table)}`);
};

/*
  DDL. A dialect with `ddl` hooks writes its own statements (SQLite and D1);
  otherwise knex.schema changes the table (MySQL).
*/
Worker.prototype.createTable = async function (opts) {
  const { table, columns, indexes = [] } = opts;
  if (!columns || columns.length === 0) throw new Error('columns are required to createTable');
  await this.connect();
  const statements = this.dialect.ddl?.createTableStatements?.({ table, columns, indexes });
  if (statements) {
    for (const sql of statements) {
      await this.query(sql);
    }
    return { created: true, table };
  }
  const knex = this.knex;
  if (!knex) throw new Error('createTable requires a knex connection');
  await knex.schema.createTable(table, (t) => {
    this.dialect.applyTableCharacterSet?.(t, opts);
    columns.forEach((c) => {
      const { method, args, nullable, unsigned, default_value, defaultRaw } = this.dialect.standardToKnex(
        c,
        knex.sqlVersion
      );
      const column = t[method].apply(t, [c.name, ...args]);
      if (unsigned) column.unsigned();
      if (nullable) column.nullable();
      else column.notNullable();
      if (defaultRaw !== undefined) column.defaultTo(knex.raw(defaultRaw));
      else if (default_value !== undefined) column.defaultTo(default_value);
    });
    (indexes || []).forEach((x) => {
      const cols = typeof x.columns === 'string' ? x.columns.split(',').map((c) => c.trim()) : x.columns;
      const indexName = sqlIndexName(table, cols, { unique: Boolean(x.unique || x.primary), name: x.name });
      if (x.primary) {
        const autoIncrement = columns.find((c) => c.auto_increment);
        if (!autoIncrement || cols.join(',') !== autoIncrement.name) t.primary(cols, indexName);
      } else if (x.unique) t.unique(cols, indexName);
      else t.index(cols, indexName);
    });
  });
  return { created: true, table };
};

/*
  Change one column's declared type, keeping its rows. deploy never changes a
  column's type, so a plugin upgrade calls this. MySQL: ALTER TABLE … MODIFY
  COLUMN, which restates only the type. SQLite and D1: rebuild the table with
  the column declared as `type`, keeping indexes and triggers.
*/
Worker.prototype.changeColumnType = async function ({ table, column, type }) {
  if (!table || !column || !type) throw new Error('changeColumnType requires table, column, and type');
  const statements = await this.changeColumnTypeStatements({ table, types: { [column]: type } });
  try {
    for (const sql of statements) await this.query(sql);
  } catch (err) {
    throw new Error(`Cannot change the type of ${table}.${column}: ${err?.message || err}`);
  }
  return { altered: true, table };
};

/*
  The statements that change these columns' types, without running them:
  what changeColumnType runs, for several columns of one table at once.
  `types`: { column: declared type, or a standardized schema column }. Null
  when the dialect cannot declare a schema column's type as text.
*/
Worker.prototype.changeColumnTypeStatements = async function ({ table, types }) {
  await this.connect();
  const declared = {};
  for (const [column, type] of Object.entries(types)) {
    declared[column] = typeof type === 'string' ? type : this.dialect.declaredColumnType?.(type);
    if (!declared[column]) return null;
  }
  if (this.dialect.ddl?.changeColumnTypeStatements) {
    return this.dialect.ddl.changeColumnTypeStatements(this, { table, types: declared });
  }
  return Object.entries(declared).map(
    ([column, type]) => `alter table ${this.escapeTable(table)} modify column ${this.escapeColumn(column)} ${type}`
  );
};

Worker.prototype.alterTable = async function (opts) {
  const { table, columns = [], indexes = [] } = opts;
  await this.connect();
  if (this.dialect.ddl?.alterTablePlan) {
    const plan = await this.dialect.ddl.alterTablePlan(this, { table, columns, indexes });
    try {
      for (const sql of plan.statements) {
        await this.query(sql);
      }
    } catch (err) {
      if (!plan.failureHint) throw err;
      throw new Error(`Cannot update table ${table} on this database. ${plan.failureHint} ${err?.message || err}`);
    }
    if (plan.skipped.length > 0) debug(`alterTable ${table}: skipped in-place column modifications`, plan.skipped);
    return { altered: true, table, rebuilt: Boolean(plan.rebuilt), skipped: plan.skipped };
  }
  const knex = this.knex;
  if (!knex) throw new Error('alterTable requires a knex connection');
  await knex.schema.alterTable(table, (t) => {
    columns.forEach((c) => {
      const { method, args, nullable, unsigned, default_value, defaultRaw } = this.dialect.standardToKnex(
        c,
        knex.sqlVersion
      );
      const column = t[method].apply(t, [c.name, ...args]);
      if (unsigned) column.unsigned();
      if (nullable) column.nullable();
      else column.notNullable();
      if (defaultRaw !== undefined) column.defaultTo(knex.raw(defaultRaw));
      else if (default_value !== undefined) column.defaultTo(default_value);
      if (c.differences !== 'new') column.alter();
    });
    (indexes || []).forEach((x) => {
      const cols = typeof x.columns === 'string' ? x.columns.split(',').map((c) => c.trim()) : x.columns;
      const indexName = sqlIndexName(table, cols, { unique: Boolean(x.unique || x.primary), name: x.name });
      if (x.primary) t.primary(cols, indexName);
      else if (x.unique) t.unique(cols, indexName);
      else t.index(cols, indexName);
    });
  });
  return { altered: true, table };
};

Worker.prototype.createView = async function (options) {
  const table = options.name || options.table;
  const view = quoteTable(this, table);
  let { sql } = options;
  if (!sql) throw new Error('createView requires sql');
  if (bool(options.replace, false)) {
    if (this.dialect?.replaceViewRequiresDrop) {
      await this.query(`drop view if exists ${view}`);
      sql = `CREATE VIEW ${view} AS ${sql}`;
    } else {
      sql = `CREATE OR REPLACE VIEW ${view} AS ${sql}`;
    }
  } else {
    sql = `CREATE VIEW ${view} AS ${sql}`;
  }
  await this.query(sql);
  return { table };
};

/* Insert an array of rows (optionally upserting).  Uses the shared
   buildInsertSql/stringToType logic so SQL output matches the server. */
Worker.prototype.insertArray = async function ({ table, array, upsert = false, batchSize = 300 }) {
  if (!Array.isArray(array)) throw new Error('insertArray requires an array');
  if (array.length === 0) return { table, records: 0 };
  const desc = await this.describe({ table });
  // Same as upsertArray / server insertFromStream: omitted id_uuid PKs must be filled
  // before INSERT (MySQL uuid columns have no DEFAULT under strict mode).
  const idUuidColumns = desc.columns.filter((c) => c.type === 'id_uuid');
  if (idUuidColumns.length > 0) {
    for (const o of array) {
      for (const col of idUuidColumns) {
        if (o[col.name] === undefined || o[col.name] === null || o[col.name] === '') {
          o[col.name] = getVersionedUUID();
        }
      }
    }
  }
  const ignore = ['created_at', 'modified_at'];
  let records = 0;
  for (let i = 0; i < array.length; i += batchSize) {
    const batch = array.slice(i, i + batchSize);
    const columns = desc.columns.filter((f) => {
      if (ignore.indexOf(f.name) >= 0) return false;
      return batch[0][f.name] !== undefined;
    });
    if (columns.length === 0) {
      throw new Error(
        `insertArray to table ${table}: No columns found in object with keys ${Object.keys(batch[0])} matching table columns ${desc.columns.map((d) => d.name).join(',')}`
      );
    }
    const rows = batch.map((o) => {
      const values = columns.map((def) => {
        const v = this.stringToType(o[def.name], def.column_type, def.length, def.nullable, def.default_value);
        return String(this.escapeValue(v)).replace(/\?/g, '\\u003F');
      });
      return `(${values.join(',')})`;
    });
    const statements = buildInsertStatements(this, { table: this.escapeTable(table), columns, rows, upsert });
    await runWriteParts(this, statements.map((sql) => ({ sql })));
    records += batch.length;
  }
  return { table, records };
};

/* Insert a single row and return the auto-increment id (when applicable) */
Worker.prototype.insertOne = async function ({ table, row, data }) {
  row = row || data;
  if (!row || typeof row !== 'object') throw new Error('insertOne requires row (or data)');
  const desc = await this.describe({ table });
  const ignore = ['created_at', 'modified_at'];
  // Assign omitted id_uuid primary keys (same as insertArray / upsertArray)
  for (const col of desc.columns) {
    if (col.type !== 'id_uuid') continue;
    if (row[col.name] === undefined || row[col.name] === null || row[col.name] === '') {
      row[col.name] = getVersionedUUID();
    }
  }
  const columns = desc.columns.filter((f) => ignore.indexOf(f.name) < 0 && row[f.name] !== undefined);
  if (columns.length === 0) {
    // e.g. `insert into person (id) values (null)` -- pick the auto-increment column
    const autoCol = desc.columns.find((c) => c.auto_increment);
    if (!autoCol) throw new Error(`insertOne to ${table}: no matching columns and no auto_increment column`);
    const r = await this.query(
      `insert into ${quoteTable(this, this.escapeTable(table))} (${this.escapeColumn(autoCol.name)}) values (NULL)`
    );
    return { id: r.lastInsertRowid };
  }
  const rows = [
    `(${columns
      .map((def) => {
        const v = this.stringToType(row[def.name], def.column_type, def.length, def.nullable, def.default_value);
        return String(this.escapeValue(v)).replace(/\?/g, '\\u003F');
      })
      .join(',')})`
  ];
  const sql = this.buildInsertSql({ table: this.escapeTable(table), columns, rows, upsert: false });
  const r = await this.query({ sql });
  return { id: r.lastInsertRowid };
};

/* The exact shared upsert logic used by the server */
Worker.prototype.onDuplicate = sqlShared.onDuplicate;
Worker.prototype.onDuplicateFieldValue = sqlShared.onDuplicateFieldValue;
Worker.prototype.buildInsertSql = sqlShared.buildInsertSql;
Worker.prototype.stringToType = sqlShared.stringToType;
Worker.prototype.getSQLName = sqlShared.getSQLName;
Worker.prototype.upsertArray = sqlShared.upsertArray;
Worker.prototype.upsertTables = sqlShared.upsertTables;

export default Worker;
export { isSqliteConnectionString };
