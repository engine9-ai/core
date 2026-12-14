/*
  `e9core status`: does the database match the code that is deployed, and if
  not, what failed and what fixes it. Read-only. Checks are in lib/status;
  docs/status.md lists every check id.

  It uses every source it can reach:

    --db <connection>   the database directly (Node, MySQL, local SQLite)
    --url <site>        GET /api/admin/status inside the deployed site, which
                        compares the database with the deployed bundle; plus
                        a request with the public key, and the key the live
                        page sends
    --remote            the same, with a temporary admin key written through
                        wrangler (bin/temporaryKey.js), for a machine that
                        holds no admin key. --url defaults to the one
                        custom-domain route in wrangler.jsonc
    wrangler            in a Cloudflare project (wrangler.jsonc): the
                        Cloudflare account, the Worker's secrets, and the
                        keys in .env files. When --url is not given or the
                        site refuses the admin key, it also copies the D1
                        schema (d1 export --no-data) plus the rows status
                        reads into a temporary SQLite file and checks that
                        copy against this folder's node_modules. This is the
                        path that works when the API's keys are broken.
*/
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import PluginWorker from '../lib/PluginWorker.js';
import { summarize } from '../lib/status/index.js';
import { ensureNodePluginRegistry } from './nodePluginRegistry.js';
import { adminKey, callSite, siteEndpoint } from './upgrade.js';
import { readEnvValue, remoteEnvPath, ENV_SESSION_SECRET, ENV_AGENT_CREDENTIALS_SECRET } from './setupKeys.js';
import { signingSecretProblem, signingSecretMessage } from '../auth/index.js';
import { LEGACY_SCHEMA_FILE } from './setup.js';
import { cliAccount } from './cliAccount.js';
import { parseWranglerJson, wranglerProject } from './wranglerProject.js';
import { remoteSiteUrl, withTemporaryAdminKey } from './temporaryKey.js';
import { cfProject, cloudflareTool, wranglerDeprecationNote } from './cloudflareProject.js';
import { cfD1Get, cfD1Query, cfD1SchemaSql, cfRunner, cfSecretNames, cfWhoami } from './cfCli.js';

export { parseWranglerJson };

const ENV_PUBLIC_KEY = 'E9_PUBLIC_API_KEY';
const ENV_ADMIN_KEY = 'E9_ADMIN_API_KEY';
const REQUIRED_SECRETS = [ENV_ADMIN_KEY, ENV_PUBLIC_KEY, 'SESSION_SECRET'];

function check(area, id, status, title, extra = {}) {
  return { id, area, status, title, ...extra };
}

function defaultExec(args, cwd) {
  return spawnSync('npx', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function output(result) {
  return `${result?.stdout || ''}\n${result?.stderr || ''}`.trim();
}

function readText(file) {
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

/** Cloudflare account ids (32 hex) in `wrangler whoami` output. */
export function accountIdsFromWhoami(text) {
  return [...new Set(String(text || '').match(/\b[0-9a-f]{32}\b/g) || [])];
}

function statusProject(cwd, env) {
  const project = wranglerProject(cwd, env);
  return project ? { ...project, databaseName: project.databaseName || 'engine9' } : null;
}

/* ---------------------------------------------------------- wrangler */

function accountChecks({ exec, cwd, project, envFlag }) {
  const checks = [];
  const who = exec(['wrangler', 'whoami'], cwd);
  if (!who || who.status !== 0 || /not authenticated|You are not logged in/i.test(output(who))) {
    checks.push(check('account', 'account.logged_in', 'fail', 'Wrangler is not logged in to Cloudflare', { fix: 'npx wrangler login' }));
    return { checks, ok: false };
  }
  const ids = accountIdsFromWhoami(output(who));
  const pinned = project.cfg.account_id || null;
  checks.push(check('account', 'account.logged_in', 'pass', `Wrangler is logged in (${ids.length} account${ids.length === 1 ? '' : 's'})`, { data: { accounts: ids } }));
  if (pinned && ids.length && !ids.includes(pinned)) {
    checks.push(
      check('account', 'account.pinned', 'fail', `account_id ${pinned} in ${project.file} is not an account this login can use`, {
        fix: 'npx wrangler login with a user on that account'
      })
    );
  } else if (!pinned && ids.length > 1) {
    checks.push(
      check('account', 'account.pinned', 'warn', `${ids.length} Cloudflare accounts are reachable and ${project.file} has no account_id`, {
        detail: 'Wrangler may run a command against the wrong account.',
        fix: `Add "account_id": "<the account that owns the database>" to ${project.file}`,
        data: { accounts: ids }
      })
    );
  } else {
    checks.push(check('account', 'account.pinned', 'pass', pinned ? `account_id is pinned (${pinned})` : 'One Cloudflare account is reachable'));
  }
  const info = exec(['wrangler', 'd1', 'info', project.databaseName, ...envFlag], cwd);
  if (!info || info.status !== 0) {
    checks.push(
      check('account', 'account.owns_database', 'fail', `The logged-in account cannot see D1 database "${project.databaseName}"${project.databaseId ? ` (${project.databaseId})` : ''}`, {
        detail: output(info).split('\n').slice(-3).join(' '),
        fix: `Log in to the account that owns it (npx wrangler login), and pin it with account_id in ${project.file}`
      })
    );
    return { checks, ok: false };
  }
  checks.push(check('account', 'account.owns_database', 'pass', `The logged-in account owns D1 database "${project.databaseName}"`));
  return { checks, ok: true };
}

function secretChecks({ exec, cwd, envFlag }) {
  const listed = exec(['wrangler', 'secret', 'list', ...envFlag], cwd);
  const parsed = listed?.status === 0 ? parseWranglerJson(listed.stdout) : null;
  if (!Array.isArray(parsed)) {
    return [check('secrets', 'secrets.list', 'skip', 'Could not list the Worker secrets', { detail: output(listed).split('\n').slice(-2).join(' ') })];
  }
  const names = new Set(parsed.map((s) => s?.name).filter(Boolean));
  const checks = REQUIRED_SECRETS.map((name) =>
    names.has(name)
      ? check('secrets', `secrets.${name}`, 'pass', `${name} is a Worker secret`)
      : check('secrets', `secrets.${name}`, 'warn', `${name} is not a Worker secret`, { fix: 'npx e9core setup-keys --remote' })
  );
  if (names.has('E9_SETUP_TOKEN')) {
    checks.push(
      check('secrets', 'secrets.E9_SETUP_TOKEN', 'warn', 'E9_SETUP_TOKEN is a Worker secret; production does not use it', {
        fix: `npx wrangler secret delete E9_SETUP_TOKEN${envFlag.length ? ` ${envFlag.join(' ')}` : ''}`
      })
    );
  }
  return checks;
}

/*
  Signing secrets in this folder's .env files must have the shape setup-keys
  writes. The Worker's copies are checked by the site (--url); this catches a
  value someone typed before it is deployed. Only a bad value is reported.
*/
function envFileSecretChecks(cwd, files) {
  const checks = [];
  for (const file of files) {
    const text = readText(path.join(cwd, file));
    if (!text) continue;
    for (const name of [ENV_SESSION_SECRET, ENV_AGENT_CREDENTIALS_SECRET]) {
      const value = readEnvValue(text, name);
      const problem = value ? signingSecretProblem(value) : null;
      if (!problem) continue;
      checks.push(
        check('secrets', `secrets.${file === '.env' ? 'local' : file.slice(5)}.${name}`, 'fail', `${name} in ${file} ${problem}`, {
          detail: signingSecretMessage(name, problem),
          fix: file === '.env' ? 'npx e9core setup-keys' : `npx e9core setup-keys --remote${file === '.env.production' ? '' : ` --env ${file.slice(5)}`}`,
          data: { file }
        })
      );
    }
  }
  return checks;
}

function legacyFileCheck(cwd) {
  return existsSync(path.join(cwd, LEGACY_SCHEMA_FILE))
    ? check('project', 'schema_file.legacy', 'warn', `${LEGACY_SCHEMA_FILE} is in wrangler's migrations folder`, {
        detail: 'wrangler d1 migrations list shows it as pending forever, and migrations apply re-runs it (table api_key already exists).',
        fix: 'Delete it, or run npx e9core setup, which deletes it'
      })
    : check('project', 'schema_file.legacy', 'pass', `No engine9 schema file in migrations/`);
}

/* Rows status reads. Setting values other than these stay behind: they can be plugin credentials. */
const COPY_QUERIES = [
  ['plugin', 'select * from plugin'],
  [
    'setting',
    "select id, plugin_id, name, case when name in ('exclude_pii', 'identifier_store_kind') then value else null end as value from setting"
  ],
  ['api_key', 'select id, name, key_hash, scopes, default_role_id, active, expires_at from api_key']
];

function loadCopy(file, schemaSql, tables) {
  const db = new DatabaseSync(file);
  try {
    db.exec(schemaSql);
    for (const [table, rows] of Object.entries(tables)) {
      for (const row of rows) {
        const cols = Object.keys(row);
        if (!cols.length) continue;
        db.prepare(`insert or replace into "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) values (${cols.map(() => '?').join(', ')})`).run(
          ...cols.map((c) => (row[c] !== null && typeof row[c] === 'object' ? JSON.stringify(row[c]) : row[c]))
        );
      }
    }
  } finally {
    db.close();
  }
}

async function wranglerCopyStatus({ exec, cwd, project, envFlag, keys, plugins, fixTarget }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'e9-status-'));
  try {
    const exportFile = path.join(dir, 'schema.sql');
    const exported = exec(['wrangler', 'd1', 'export', project.databaseName, '--remote', '--no-data', '--output', exportFile, ...envFlag], cwd);
    if (!exported || exported.status !== 0 || !existsSync(exportFile)) {
      return { checks: [check('database', 'database.copy', 'fail', 'Could not export the D1 schema', { detail: output(exported).split('\n').slice(-3).join(' ') })] };
    }
    const schemaSql = readFileSync(exportFile, 'utf8');
    const present = new Set([...schemaSql.matchAll(/create table (?:if not exists )?[`"[]?([A-Za-z0-9_]+)/gi)].map((m) => m[1]));
    const queries = COPY_QUERIES.filter(([table]) => present.has(table));
    const tables = {};
    if (queries.length) {
      const ran = exec(['wrangler', 'd1', 'execute', project.databaseName, '--remote', '--json', ...envFlag, '--command', queries.map(([, sql]) => sql).join('; ')], cwd);
      const results = ran?.status === 0 ? parseWranglerJson(ran.stdout) : null;
      if (!Array.isArray(results)) {
        return { checks: [check('database', 'database.copy', 'fail', 'Could not read plugin, setting, and api_key rows from D1', { detail: output(ran).split('\n').slice(-3).join(' ') })] };
      }
      queries.forEach(([table], i) => {
        tables[table] = results[i]?.results || [];
      });
    }
    return await statusOfCopy({ dir, cwd, project, schemaSql, tables, keys, plugins, fixTarget, source: 'wrangler copy' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* Loads the copied schema and rows into SQLite in `dir` and checks them against this folder's node_modules. */
async function statusOfCopy({ dir, cwd, project, schemaSql, tables, keys, plugins, fixTarget, source }) {
  const dbFile = path.join(dir, 'copy.db');
  loadCopy(dbFile, schemaSql, tables);
  ensureNodePluginRegistry({ cwd });
  // The same account id, handle, and plugin id the deployed Worker uses
  // (cloudflare/worker.js), so the handle checks compare like with like.
  const vars = project.vars || {};
  const accountId = vars.E9_ACCOUNT_ID || 'cloudflare';
  const worker = new PluginWorker({
    accountId,
    accountHandle: vars.E9_ACCOUNT_HANDLE || accountId,
    auth: { database_connection: `sqlite://${dbFile}` }
  });
  try {
    const report = await worker.status({
      upgrades: 'schema_only',
      sitePluginId: vars.E9_PLUGIN_ID || undefined,
      keys,
      plugins,
      source,
      fixTarget,
      checks: [check('database', 'database.copy', 'pass', `Checked a copy of D1 "${project.databaseName}" (schema, plugin, setting, api_key) against this folder's node_modules`)]
    });
    return { checks: report.checks, report };
  } finally {
    await worker.destroy();
  }
}

/* --------------------------------------------------------------- cf */

/*
  The same checks on a cf project (cloudflare.config.ts), through bin/cfCli.js.
  cf has no `d1 export`; the schema comes from sqlite_master.
*/
function cfAccountChecks({ run, project }) {
  const checks = [];
  const who = cfWhoami(run);
  if (!who.ok) {
    checks.push(check('account', 'account.logged_in', 'fail', 'cf is not logged in to Cloudflare', { fix: 'npx cf auth login' }));
    return { checks, ok: false };
  }
  const ids = who.accounts.map((a) => a.id);
  const pinned = project.accountId || process.env.CLOUDFLARE_ACCOUNT_ID || null;
  checks.push(check('account', 'account.logged_in', 'pass', `cf is logged in (${ids.length} account${ids.length === 1 ? '' : 's'})`, { data: { accounts: ids } }));
  if (pinned && ids.length && !ids.includes(pinned)) {
    checks.push(
      check('account', 'account.pinned', 'fail', `accountId ${pinned} is not an account this login can use`, { fix: 'npx cf auth login with a user on that account' })
    );
  } else if (!pinned && ids.length > 1) {
    checks.push(
      check('account', 'account.pinned', 'warn', `${ids.length} Cloudflare accounts are reachable and ${project.file} has no accountId`, {
        detail: 'cf may run a command against the wrong account.',
        fix: `Add accountId: "<the account that owns the database>" to ${project.file}`,
        data: { accounts: ids }
      })
    );
  } else {
    checks.push(check('account', 'account.pinned', 'pass', pinned ? `accountId is pinned (${pinned})` : 'One Cloudflare account is reachable'));
  }
  try {
    if (!project.databaseId) throw new Error(`${project.file} has no DB binding`);
    cfD1Get(run, project.databaseId);
  } catch (err) {
    checks.push(
      check('account', 'account.owns_database', 'fail', `The logged-in account cannot see D1 database "${project.databaseName}"${project.databaseId ? ` (${project.databaseId})` : ''}`, {
        detail: String(err?.message || err),
        fix: `Log in to the account that owns it (npx cf auth login), and pin it with accountId in ${project.file}`
      })
    );
    return { checks, ok: false };
  }
  checks.push(check('account', 'account.owns_database', 'pass', `The logged-in account owns D1 database "${project.databaseName}"`));
  return { checks, ok: true };
}

function cfSecretChecks({ run, project }) {
  let listed;
  try {
    listed = cfSecretNames(run, project.workerName);
  } catch (err) {
    return [check('secrets', 'secrets.list', 'skip', 'Could not list the Worker secrets', { detail: String(err?.message || err) })];
  }
  const checks = REQUIRED_SECRETS.map((name) =>
    listed.names.has(name)
      ? check('secrets', `secrets.${name}`, 'pass', `${name} is a Worker secret`)
      : check('secrets', `secrets.${name}`, 'warn', `${name} is not a Worker secret`, { fix: 'npx e9core setup --remote' })
  );
  if (listed.names.has('E9_SETUP_TOKEN')) {
    checks.push(
      check('secrets', 'secrets.E9_SETUP_TOKEN', 'warn', 'E9_SETUP_TOKEN is a Worker secret; production does not use it', {
        fix: `npx cf workers secrets delete E9_SETUP_TOKEN --worker ${project.workerName}`
      })
    );
  }
  return checks;
}

async function cfCopyStatus({ run, cwd, project, keys, plugins, fixTarget }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'e9-status-'));
  try {
    let schemaSql;
    try {
      schemaSql = cfD1SchemaSql(run, project.databaseId);
    } catch (err) {
      return { checks: [check('database', 'database.copy', 'fail', 'Could not read the D1 schema', { detail: String(err?.message || err) })] };
    }
    const present = new Set([...schemaSql.matchAll(/create table (?:if not exists )?[`"[]?([A-Za-z0-9_]+)/gi)].map((m) => m[1]));
    const queries = COPY_QUERIES.filter(([table]) => present.has(table));
    const tables = {};
    if (queries.length) {
      let results;
      try {
        results = cfD1Query(run, project.databaseId, queries.map(([, sql]) => sql).join('; '));
      } catch (err) {
        return { checks: [check('database', 'database.copy', 'fail', 'Could not read plugin, setting, and api_key rows from D1', { detail: String(err?.message || err) })] };
      }
      queries.forEach(([table], i) => {
        tables[table] = results[i]?.results || [];
      });
    }
    return await statusOfCopy({ dir, cwd, project, schemaSql, tables, keys, plugins, fixTarget, source: 'cf copy' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* --------------------------------------------------------------- url */

async function liveKeyChecks({ url, publicKey, fetchImpl }) {
  const checks = [];
  if (!publicKey) return checks;
  try {
    const res = await fetchImpl(siteEndpoint(url, '/auth/me'), { headers: { authorization: `Bearer ${publicKey}` } });
    const body = await res.json().catch(() => ({}));
    checks.push(
      res.status === 401 && body?.kind === 'api_key'
        ? check('keys', 'keys.live_public', 'fail', `The site refuses the public key from .env (${body.reason})`, { detail: body.hint, fix: 'npx e9core setup-keys --remote' })
        : res.status === 401 && /^unauthorized: \w+_key$/.test(String(body?.error || ''))
          ? check('keys', 'keys.live_public', 'fail', `The site refuses the public key from .env (${body.error})`, { fix: 'npx e9core setup-keys --remote' })
          : check('keys', 'keys.live_public', 'pass', 'The site accepts the public key from .env')
    );
  } catch (e) {
    checks.push(check('keys', 'keys.live_public', 'fail', `Could not reach ${url}`, { detail: String(e.message || e) }));
    return checks;
  }
  try {
    const page = await fetchImpl(url);
    const html = await page.text();
    const sent = [...new Set(html.match(/e9publickey_[A-Za-z0-9_-]+/g) || [])];
    if (sent.length) {
      checks.push(
        sent.includes(publicKey)
          ? check('keys', 'keys.page_matches', 'pass', 'The live page sends the public key in .env')
          : check('keys', 'keys.page_matches', 'warn', 'The live page sends a different public key than .env', {
              detail: 'Checks against .env do not describe what visitors send. Run status where .env has the deployed key, or redeploy.'
            })
      );
    }
  } catch {
    // The page itself is optional; the API probe above already answered.
  }
  return checks;
}

/* ------------------------------------------------------------ render */

const MARK = { pass: '✔', warn: '⚠', fail: '✖', skip: '·' };
const AREAS = ['account', 'project', 'secrets', 'audit', 'database', 'handle', 'core', 'keys', 'upgrades', 'plugins'];

export function renderStatus(report) {
  const lines = [`engine9 status: ${report.sources.join(' + ')}`];
  if (report.core_version || report.schemas_version) {
    lines.push(`@engine9/core ${report.core_version || '?'}, @engine9/schemas ${report.schemas_version || '?'}`);
  }
  const byArea = new Map();
  for (const c of report.checks) {
    if (!byArea.has(c.area)) byArea.set(c.area, []);
    byArea.get(c.area).push(c);
  }
  const order = [...AREAS.filter((a) => byArea.has(a)), ...[...byArea.keys()].filter((a) => !AREAS.includes(a))];
  for (const area of order) {
    const checks = byArea.get(area);
    lines.push('', area[0].toUpperCase() + area.slice(1));
    const shown = area === 'plugins' ? checks.filter((c) => c.status !== 'pass') : checks;
    for (const c of shown) {
      lines.push(`  ${MARK[c.status] || '?'} ${c.title}`);
      if (c.status !== 'pass' && c.detail) lines.push(`      ${c.detail}`);
      if (c.status !== 'pass' && c.fix) lines.push(`      fix: ${c.fix}`);
      if (c.status !== 'pass' && c.sql) lines.push('', ...c.sql.map((s) => `${s};`), '');
    }
    if (area === 'plugins') {
      const plugins = new Set(checks.map((c) => c.plugin));
      const bad = new Set(checks.filter((c) => c.status === 'fail' || c.status === 'warn').map((c) => c.plugin));
      lines.push(`  ${MARK.pass} ${plugins.size - bad.size} of ${plugins.size} plugins match the code`);
    }
  }
  const { summary } = report;
  lines.push('', `${summary.fail} failed, ${summary.warn} warnings, ${summary.pass} passed${summary.skip ? `, ${summary.skip} skipped` : ''}`);
  return lines.join('\n');
}

/* ----------------------------------------------------------- command */

/**
 * @returns {Promise<object>} the combined report: { ok, summary, sources, checks, ... }
 */
export async function runStatusCommand(args, { cwd = process.cwd(), exec = defaultExec, cfRun, fetchImpl = fetch } = {}) {
  // cloudflare.config.ts → cf checks; wrangler.jsonc → wrangler checks (cloudflareProject.js).
  const tool = cloudflareTool(cwd);
  const env = args.env && args.env !== true ? String(args.env) : undefined;
  const envFlag = env ? ['--env', env] : [];
  const plugins = args.plugin && args.plugin !== true ? String(args.plugin).split(',').map((p) => p.trim()).filter(Boolean) : undefined;
  const remote = args.remote === true;
  const url = remote
    ? remoteSiteUrl({ url: args.url && args.url !== true ? String(args.url) : undefined, cwd, env })
    : args.url && args.url !== true ? String(args.url) : undefined;
  const db = args.db && args.db !== true ? String(args.db) : process.env.ENGINE9_DATABASE_CONNECTION;
  const localEnv = readText(path.join(cwd, '.env'));
  const publicKey = readEnvValue(localEnv, ENV_PUBLIC_KEY) || '';
  const sources = [];
  const checks = [];
  let report = null;

  if (db && !url) {
    ensureNodePluginRegistry({ cwd });
    // With no account id from --account or .env, the handle checks would
    // compare against a guess, so they are skipped.
    const { accountId, accountHandle, configured } = cliAccount(args, { cwd, fallback: 'client' });
    const worker = new PluginWorker({
      accountId,
      accountHandle,
      auth: { database_connection: db }
    });
    try {
      const keys = {};
      if (publicKey) keys.public = { value: publicKey, source: '.env' };
      const admin = readEnvValue(localEnv, ENV_ADMIN_KEY);
      if (admin) keys.admin = { value: admin, source: '.env' };
      report = await worker.status({
        keys,
        plugins,
        handleChecks: configured,
        sitePluginId: process.env.E9_PLUGIN_ID || readEnvValue(localEnv, 'E9_PLUGIN_ID') || undefined,
        source: 'database',
        fixTarget: `--db ${db}`, keysFix: `npx e9core setup-keys --db ${db}` });
      sources.push(`database ${db}`);
      checks.push(...report.checks);
    } finally {
      await worker.destroy();
    }
    checks.push(...envFileSecretChecks(cwd, ['.env']));
    return { ...summarize(checks), sources, core_version: report.core_version, schemas_version: report.schemas_version, checks };
  }

  let siteAnswered = false;
  if (url) {
    sources.push(`site ${url}`);
    const explicit = args.key && args.key !== true ? String(args.key) : undefined;
    const ask = (key) => callSite({ url, key, method: 'GET', route: '/admin/status', query: { plugin: plugins?.join(',') }, fetchImpl });
    // --remote: a temporary admin key written through wrangler (bin/temporaryKey.js).
    const run = (wranglerArgs) => {
      const ran = exec(['wrangler', ...wranglerArgs], cwd);
      if (!ran || ran.status !== 0) throw new Error(output(ran) || `wrangler ${wranglerArgs.join(' ')} failed`);
      return ran.stdout || '';
    };
    try {
      report = remote && !explicit
        ? await withTemporaryAdminKey({ cwd, env, run, cfRun }, ask)
        : await ask(adminKey({ key: explicit, target: env, url, cwd }));
      siteAnswered = true;
      checks.push(...report.checks);
    } catch (e) {
      const refused = e?.body?.kind === 'api_key';
      checks.push(
        check('keys', 'keys.admin_live', 'fail', refused ? `The site refuses the admin key (${e.body.reason})` : `GET /api/admin/status failed`, {
          detail: refused ? e.body.hint : String(e.message || e),
          fix: refused ? 'npx e9core setup-keys --remote' : undefined
        })
      );
    }
    checks.push(...(await liveKeyChecks({ url, publicKey, fetchImpl })));
  }

  const skipCloudflare = args.wrangler === false || args['no-wrangler'] === true;
  const cf = !skipCloudflare && tool === 'cf' ? cfProject(cwd, env) : null;
  if (cf) {
    const runCf = cfRun || cfRunner(cwd, { accountId: cf.accountId });
    sources.push(`cf (D1 "${cf.databaseName}")`);
    checks.push(legacyFileCheck(cwd));
    const account = cfAccountChecks({ run: runCf, project: cf });
    checks.push(...account.checks);
    if (account.ok) {
      checks.push(...cfSecretChecks({ run: runCf, project: cf }));
      if (!siteAnswered) {
        const keys = {};
        if (publicKey) keys.public = { value: publicKey, source: '.env' };
        const admin = readEnvValue(readText(remoteEnvPath(cwd)), ENV_ADMIN_KEY);
        if (admin) keys.admin = { value: admin, source: path.basename(remoteEnvPath(cwd)) };
        const copied = await cfCopyStatus({ run: runCf, cwd, project: cf, keys, plugins, fixTarget: url ? `--url ${url}` : '--url <site>' });
        checks.push(...copied.checks);
        report = report || copied.report;
      }
    }
  }
  const project = skipCloudflare || tool === 'cf' ? null : statusProject(cwd, env);
  if (project) {
    // `skip`, not `warn`: the notice shows, and `status --strict` in CI does not start failing.
    checks.push(
      check('project', 'cloudflare.cli', 'skip', 'This project uses wrangler, which Cloudflare is replacing with cf', {
        detail: wranglerDeprecationNote(cwd).split('\n')[0],
        fix: 'npm install --save-dev cf && npx cf migrate (node_modules/@engine9/core/docs/cloudflare-cli.md)'
      })
    );
    sources.push(`wrangler (D1 "${project.databaseName}"${env ? `, --env ${env}` : ''})`);
    checks.push(legacyFileCheck(cwd));
    const account = accountChecks({ exec, cwd, project, envFlag });
    checks.push(...account.checks);
    if (account.ok) {
      checks.push(...secretChecks({ exec, cwd, envFlag }));
      if (!siteAnswered) {
        const keys = {};
        if (publicKey) keys.public = { value: publicKey, source: '.env' };
        const admin = readEnvValue(readText(remoteEnvPath(cwd, env)), ENV_ADMIN_KEY);
        if (admin) keys.admin = { value: admin, source: path.basename(remoteEnvPath(cwd, env)) };
        const copied = await wranglerCopyStatus({ exec, cwd, project, envFlag, keys, plugins, fixTarget: url ? `--url ${url}` : '--url <site>' });
        checks.push(...copied.checks);
        report = report || copied.report;
      }
    }
  }

  if (sources.length) checks.push(...envFileSecretChecks(cwd, ['.env', path.basename(remoteEnvPath(cwd, env))]));
  if (!sources.length) {
    throw new Error('Nothing to check: pass --url <site> or --db <connection>, or run in a folder with cloudflare.config.ts or wrangler.jsonc');
  }
  return {
    ...summarize(checks),
    sources,
    core_version: report?.core_version || null,
    schemas_version: report?.schemas_version || null,
    checks
  };
}
