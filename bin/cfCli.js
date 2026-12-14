/*
  The Cloudflare `cf` CLI commands e9core runs on a cf project
  (bin/cloudflareProject.js decides which projects those are).

  Every function takes `run(args, input)`: runs `npx cf <args>` and returns
  stdout, throwing an Error with cf's message on a non-zero exit. cf prints
  JSON on stdout and progress on stderr.

  D1 notes (checked against Cloudflare on 2026-12-14, cf 1.1.0):
  - cf names a database by its id, never its name or binding.
  - There is no `d1 execute --file`. SQL goes to D1's /query endpoint
    (`cf d1 query`, or `cf d1 raw --local`), several statements per request.
    /query used to reject statements after a CREATE TRIGGER body (code 7500);
    it now takes setup's dump, modified_at triggers included.
  - The SQL is passed as `--sql=<text>`: cf would read a value starting with
    `--` (the dump's header comment) as a flag. Linux limits one argument to
    128 KiB, so a long script is sent in chunks of whole statements.
*/
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const CF_SQL_CHUNK_BYTES = 90_000;

/* The Worker has never been deployed. */
export const CF_NO_WORKER = /\[10007\]|does not exist|not found/i;

/** A runner for `npx cf` in `cwd`. `accountId` pins the account for a login that has several. */
export function cfRunner(cwd, { accountId, env = process.env } = {}) {
  const childEnv = accountId && !env.CLOUDFLARE_ACCOUNT_ID ? { ...env, CLOUDFLARE_ACCOUNT_ID: accountId } : env;
  return (args, input) => {
    const result = spawnSync('npx', ['cf', ...args], {
      cwd,
      env: childEnv,
      encoding: 'utf8',
      input: input ?? undefined,
      maxBuffer: 64 * 1024 * 1024
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const detail = cfErrorText(`${result.stderr || ''}\n${result.stdout || ''}`);
      throw new Error(detail || `cf ${args[0]} ${args[1] || ''} failed`.trim());
    }
    return result.stdout || '';
  };
}

/** cf's boxed error (┌ APIError │ [code] message └) as one line. */
export function cfErrorText(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\s│┌└]+/, '').trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

/** cf's JSON answer. */
export function cfJson(text) {
  const s = String(text || '').trim();
  try {
    return JSON.parse(s);
  } catch {
    const start = s.search(/^[[{]/m);
    if (start >= 0) {
      try {
        return JSON.parse(s.slice(start));
      } catch {
        // fall through
      }
    }
    throw new Error(`cf did not answer with JSON: ${s.slice(0, 200)}`);
  }
}

/* ------------------------------------------------------------ account */

/** { ok, email, accounts: [{ id, name }] } for the cf login, or ok: false. */
export function cfWhoami(run) {
  let answer;
  try {
    answer = cfJson(run(['auth', 'whoami']));
  } catch (err) {
    return { ok: false, email: '', accounts: [], detail: String(err?.message || err) };
  }
  if (!answer?.authenticated) return { ok: false, email: '', accounts: [], detail: answer?.error || 'Not logged in' };
  return {
    ok: true,
    email: answer.email || '',
    accounts: (answer.accounts || []).map((a) => ({ id: a.id, name: a.name })).filter((a) => a.id)
  };
}

export const CF_LOGIN_ARGS = ['auth', 'login'];

export function cfDevArgs(port) {
  return ['dev', '--port', String(port)];
}

/* ----------------------------------------------------------------- D1 */

/** The id of the D1 database named `name`, or ''. */
export function cfD1Find(run, name) {
  const rows = cfJson(run(['d1', 'list', '--name', name]));
  const hit = (Array.isArray(rows) ? rows : []).find((row) => row.name === name);
  return hit?.uuid || '';
}

/** Creates the D1 database `name` (or finds the one that already exists) and returns its id. */
export function cfD1Create(run, name) {
  const found = cfD1Find(run, name);
  if (found) return { id: found, created: false };
  const made = cfJson(run(['d1', 'create', '--name', name]));
  if (!made?.uuid) throw new Error(`cf d1 create did not return an id: ${JSON.stringify(made).slice(0, 200)}`);
  return { id: made.uuid, created: true };
}

/** The database's details; throws when this login cannot see it. */
export function cfD1Get(run, id) {
  return cfJson(run(['d1', 'get', id]));
}

/*
  `cf d1 query` (remote) answers [{ results: [row objects], success, meta }];
  `cf d1 raw --local` answers [{ results: { columns, rows }, ... }]. Both come
  back as wrangler's `d1 execute --json` shape, [{ results: [row objects] }],
  one entry per statement.
*/
export function normalizeD1Results(answer) {
  const list = Array.isArray(answer) ? answer : [answer];
  return list.map((entry) => {
    const r = entry?.results;
    if (Array.isArray(r)) return { results: r };
    if (r && Array.isArray(r.columns) && Array.isArray(r.rows)) {
      return { results: r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))) };
    }
    return { results: [] };
  });
}

/** Runs `sql` (one or more statements) on the database; `local` runs it on the local copy. */
export function cfD1Query(run, id, sql, { local = false } = {}) {
  if (!id) throw new Error('This cf project has no D1 database id (a DB binding in cloudflare.config.ts).');
  const args = local ? ['d1', 'raw', id, '--local', `--sql=${sql}`] : ['d1', 'query', id, `--sql=${sql}`];
  return normalizeD1Results(cfJson(run(args)));
}

/** Whole statements, joined into requests of at most `maxBytes` each. */
export function chunkStatements(statements, maxBytes = CF_SQL_CHUNK_BYTES) {
  const chunks = [];
  let current = [];
  let size = 0;
  for (const raw of statements) {
    const statement = String(raw || '').trim();
    if (!statement) continue;
    const bytes = Buffer.byteLength(statement) + 1;
    if (current.length && size + bytes > maxBytes) {
      chunks.push(current.join('\n'));
      current = [];
      size = 0;
    }
    current.push(statement);
    size += bytes;
  }
  if (current.length) chunks.push(current.join('\n'));
  return chunks;
}

/** Loads statements (setup's schema dump) into the database. Returns the number of requests. */
export function cfD1Load(run, id, statements, { local = false, maxBytes = CF_SQL_CHUNK_BYTES } = {}) {
  const chunks = chunkStatements(statements, maxBytes);
  for (const sql of chunks) cfD1Query(run, id, sql, { local });
  return chunks.length;
}

/** The table names in the database. */
export function cfD1TableNames(run, id, { local = false } = {}) {
  const [first] = cfD1Query(run, id, "SELECT name FROM sqlite_master WHERE type = 'table'", { local });
  return new Set((first?.results || []).map((row) => row.name).filter(Boolean));
}

/*
  The schema as SQL (what `wrangler d1 export --no-data` gives status): every
  table, index, trigger, and view, minus SQLite's and D1's own.
*/
export function cfD1SchemaSql(run, id) {
  const [first] = cfD1Query(
    run,
    id,
    "SELECT type, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name"
  );
  return (first?.results || []).map((row) => `${row.sql};`).join('\n');
}

/* ------------------------------------------------------------ secrets */

/**
 * Names of the Worker's secrets. `exists` is false for a Worker that has never
 * been deployed (it has none). Any other failure throws: setup must not guess
 * that a secret is missing, or it would replace one that is there.
 */
export function cfSecretNames(run, worker) {
  let text;
  try {
    text = run(['workers', 'secrets', 'list', '--worker', worker]);
  } catch (err) {
    if (CF_NO_WORKER.test(String(err?.message || err))) return { exists: false, names: new Set() };
    throw new Error(`Could not list the Worker's secrets, so setup cannot tell which exist: ${String(err?.message || err)}`);
  }
  const parsed = String(text || '').trim() ? cfJson(text) : [];
  if (!Array.isArray(parsed)) throw new Error(`Could not read cf workers secrets list output: ${String(text).slice(0, 200)}`);
  return { exists: true, names: new Set(parsed.map((s) => s?.name).filter(Boolean)) };
}

/** Sets one secret on a deployed Worker. The value goes on stdin, never in the command line. */
export function cfPutSecret(run, worker, name, value) {
  run(['workers', 'secrets', 'update', '--worker', worker, '--name', name, '--type', 'secret_text'], value);
}

/* ------------------------------------------------------------- deploy */

/**
 * `cf deploy`. `secrets` ({ NAME: value }) go up with the new version, which
 * is how a Worker that does not exist yet gets its first secrets; the file
 * holding them is written to a private temporary folder and deleted.
 */
export function cfDeploy(run, { secrets } = {}) {
  const entries = Object.entries(secrets || {});
  if (!entries.length) return run(['deploy']);
  const dir = mkdtempSync(path.join(tmpdir(), 'e9core-secrets-'));
  const file = path.join(dir, 'secrets.json');
  try {
    writeFileSync(file, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
    return run(['deploy', '--secrets-file', file]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
