/**
 * One-command engine9 database and Worker setup (`npx e9core setup`).
 *
 * Recommended (same platform — content + API together):
 *
 *   Cloudflare (cf, Cloudflare's CLI):
 *     npm install @engine9/core @engine9/schemas
 *     npx cf auth login
 *     npx e9core setup
 *     npx cf dev
 *
 *   Node.js:
 *     npx e9core setup --node
 *     npx e9core serve
 *
 *   Then open the /setup URL that `npx e9core serve` prints.
 *
 * Production Cloudflare: npx e9core setup --remote. The same command on a
 * laptop, in CI, or in an agent session: it decides from the target (the D1
 * tables, `wrangler secret list`), creates only what is missing, and
 * touches no local database or .env.
 *
 * The command writes cloudflare.config.ts and wrangler.config.ts (a new
 * project, which uses cf) or wrangler.jsonc (a project that already uses
 * wrangler, deprecated), plus .env, .gitignore, and engine9.db. Which CLI:
 * bin/cloudflareProject.js; the user guide is docs/cloudflare-cli.md. Do not paste ids into those files. Do not add
 * .dev.vars. The SQL it loads into D1 is built in a temporary folder and
 * deleted after the load.
 *
 * Flags are listed in SETUP_HELP (`npx e9core setup --help`).
 */

import { loginButtonSnippet } from '../auth/loginButton.js';
import { REQUIRED_PLUGINS } from '../lib/requiredPlugins.js';
import { readEngine9Config } from './buildPlugins.js';
import { CONTACT_EDITION } from '../api/setupSteps.js';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import JSON5 from 'json5';
import { getPluginUUID } from '../lib/utilities.js';
import { quoteIdent } from '../lib/sql/sqliteDDL.js';
import { ensureGitignore, setupKeys, readEnvValue, ENV_ACCOUNT_ID } from './setupKeys.js';
import { sqliteD1 } from './sqliteD1.js';
import { d1Rows } from './wranglerProject.js';
import {
  cfConfigFile,
  cfConfigSource,
  cfProject,
  clearCfConfigCache,
  CLOUDFLARE_CLI_GUIDE,
  cloudflareTool,
  wranglerBundlerConfigSource,
  wranglerDeprecationNote
} from './cloudflareProject.js';
import { cfD1Create, cfD1Load, cfD1TableNames, cfDeploy, cfRunner, cfWhoami } from './cfCli.js';

const WORKER_MAIN = 'node_modules/@engine9/core/cloudflare/worker.js';
const PLUGINS_MODULE = 'engine9.plugins.js';
const PLUGINS_BUILD_COMMAND = 'npx e9core build-plugins';
/* Same table as cloudflare/README.md "Bundler aliases". */
const WORKER_ALIASES = {
  '@engine9/input-tools': '@engine9/core/cloudflare/input-tools-shim',
  knex: '@engine9/core/cloudflare/unavailable-module',
  mysql2: '@engine9/core/cloudflare/unavailable-module',
  'mysql2/promise': '@engine9/core/cloudflare/unavailable-module',
  'better-sqlite3': '@engine9/core/cloudflare/unavailable-module',
  'i18n-iso-countries': 'i18n-iso-countries/index.js'
};

export const SETUP_HELP = `Write the engine9 database, config, and .env for a new project.

Recommended: content (HTML/CSS) and engine9 on the same platform.
The first wizard question is where the production site will run.
The wizard and these local commands run on the development machine.
Production Cloudflare deploy is --remote, or the deploy step.

  Cloudflare (production on Cloudflare; develop locally):
    npm install @engine9/core @engine9/schemas
    npx cf auth login          (once; cf is Cloudflare's CLI, setup installs it)
    npx e9core setup
    npx cf dev
    Open the wizard: npx e9core serve  (prints /setup?token=…).
    A project that has wrangler.jsonc keeps using wrangler (deprecated).
    Moving it to cf: node_modules/@engine9/core/docs/cloudflare-cli.md

  Your own servers (production on Node.js you run; develop locally):
    npm install @engine9/core @engine9/schemas
    npx e9core setup --node
    npx e9core serve
    Open the setup URL serve prints. Node serves your pages and /api together.

Production Cloudflare (a laptop, CI, or an agent session; the same command):
  npx e9core setup --remote
  It reads what production already has (D1 tables, Worker secrets) and adds
  only what is missing, so it is safe to re-run on a fresh machine.

Advanced: HTML on one host and the API on another — see docs/deploy.md
(independent hosts). You will need ENGINE9_API on the page and allowed origins.

Options most people use:

  --name <worker>     Worker name, and a new project's account id. Default: the
                      name in cloudflare.config.ts or wrangler.jsonc, else my-site.
                      A project that already has E9_ACCOUNT_ID keeps it
  --remote            Production database, Cloudflare secrets, and deploy.
                      Touches no local database and no .env
  --domain <host>     Custom domain. Use together with --remote
  --node              SQLite file and .env only. No Cloudflare (use with serve)

Other flags:

  --d1 <database>     D1 name. Default: the DB binding in the project file, else engine9
  --cli cf|wrangler   Cloudflare CLI for a new project. Default: cf. wrangler is
                      deprecated (E9_CLOUDFLARE_CLI does the same)
  --no-deploy         With --remote, update the database and secrets but do not deploy
  --refresh-schema    Load tables again. Only safe on an empty database
  --rotate            Replace the API keys and signing secrets (with --remote:
                      production's; everyone signed in signs in again)
  --db <url>          sqlite:// file used before the data is copied to D1
                      With --node, mysql://user:pass@host/dbname also works

setup writes the Cloudflare project file (cloudflare.config.ts, or
wrangler.jsonc on a wrangler project), .env (including API keys and
E9_SETUP_TOKEN), and the database. It keeps a database id that is already
filled in. The local database needs knex and better-sqlite3; setup installs
them if they are missing. --remote needs neither.
Do not add .dev.vars (Wrangler prefers that file over .env).

The HTML wizard and an agent use the same steps. Ask with:
  npx e9core setup --help
Each answer is: npx e9core setup --step <id>
`;

export function parseDatabaseId(text) {
  const match = String(text || '').match(
    /database_id["']?\s*[:=]\s*["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
  );
  return match ? match[1] : '';
}

export function findDatabaseId(listText, name) {
  let rows;
  try {
    rows = JSON.parse(listText);
  } catch {
    return parseDatabaseId(listText);
  }
  const list = Array.isArray(rows) ? rows : rows?.result || rows?.d1 || [];
  const hit = list.find((row) => row.name === name || row.database_name === name);
  return hit?.uuid || hit?.database_id || '';
}

export function sqlLiteral(value) {
  if (value == null) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString('hex')}'`;
  return `'${String(value).replaceAll("'", "''")}'`;
}

const DUMP_HEADER = '-- generated by e9core setup';
/*
  Setups before 1.17.0 kept the schema here, which is wrangler's default
  migrations folder. It was never in d1_migrations, so `d1 migrations list`
  reported it pending forever, and `d1 migrations apply` ran it again and
  failed with `table api_key already exists`.
*/
export const LEGACY_SCHEMA_FILE = path.join('migrations', '0001_engine9.sql');

/** Deletes the schema file an earlier setup kept in migrations/. Returns a note, or ''. */
export function removeLegacySchemaFile(cwd) {
  const legacy = path.join(cwd, LEGACY_SCHEMA_FILE);
  if (!existsSync(legacy)) return '';
  if (!readFileSync(legacy, 'utf8').startsWith(DUMP_HEADER)) {
    return `${LEGACY_SCHEMA_FILE} is in wrangler's migrations folder. If it holds engine9 tables, delete it: never load it with wrangler d1 migrations apply.`;
  }
  rmSync(legacy);
  return `Deleted ${LEGACY_SCHEMA_FILE}, the schema an earlier setup kept in wrangler's migrations folder. If it was committed, commit the deletion.`;
}

/**
 * Installs the default plugins into a new SQLite file in a temporary folder,
 * dumps it, and hands the SQL file and its statements to
 * load(path, statements). The folder is deleted afterwards, whatever load
 * does. Returns the tables the SQL creates.
 */
async function withFreshSchemaSql({ cwd, pluginId, name, account }, load) {
  const dir = mkdtempSync(path.join(tmpdir(), 'e9core-schema-'));
  try {
    const dbFile = path.join(dir, 'build.db');
    // Built the way the Worker builds it (D1 over SQLite), so it needs no
    // knex or better-sqlite3 in the site.
    const d1 = sqliteD1(dbFile);
    try {
      await installSchema({ cwd, d1, pluginId, name, account });
    } finally {
      d1.close();
    }
    const statements = dumpSqliteStatements(dbFile);
    const sql = dumpSql(statements);
    const sqlPath = path.join(dir, 'schema.sql');
    writeFileSync(sqlPath, sql);
    await load(sqlPath, statements);
    return [...sql.matchAll(/^CREATE TABLE (?:IF NOT EXISTS )?["`]?(\w+)/gim)].map((m) => m[1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Schema + rows, without PRAGMA/BEGIN lines D1 rejects.
 * Includes modified_at triggers. A wrangler project loads it with
 * `wrangler d1 execute --file` (D1 import); a cf project sends the statements
 * to /query (bin/cfCli.js), which accepts the triggers since Cloudflare fixed
 * its statement splitter (checked 2026-12-14; AGENTS.md).
 */
export function dumpSqliteFile(filePath) {
  return dumpSql(dumpSqliteStatements(filePath));
}

function dumpSql(statements) {
  return [DUMP_HEADER, ...statements, ''].join('\n');
}

/** The dump as whole statements (a trigger with its body is one), each ending in `;`. */
export function dumpSqliteStatements(filePath) {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    const objects = db.prepare(
      `SELECT type, name, sql FROM sqlite_master
       WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
       ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name`
    ).all();
    const lines = [];
    for (const obj of objects) {
      if (obj.type === 'table') {
        lines.push(`${obj.sql};`);
        const info = db.prepare(`PRAGMA table_info(${quoteIdent(obj.name)})`).all();
        const colNames = info.map((col) => col.name);
        const rows = db.prepare(`SELECT * FROM ${quoteIdent(obj.name)}`).all();
        for (const row of rows) {
          const cols = colNames.map(quoteIdent).join(', ');
          const vals = colNames.map((name) => sqlLiteral(row[name])).join(', ');
          lines.push(`INSERT INTO ${quoteIdent(obj.name)} (${cols}) VALUES (${vals});`);
        }
      } else if (obj.sql) {
        lines.push(`${obj.sql};`);
      }
    }
    return lines;
  } finally {
    db.close();
  }
}

export function mergeWranglerConfig(existing, patch) {
  const cfg = existing && typeof existing === 'object' ? { ...existing } : {};
  cfg.name = cfg.name || patch.name;
  cfg.main = cfg.main || WORKER_MAIN;
  cfg.compatibility_date = cfg.compatibility_date || '2026-07-01';
  const flags = new Set(cfg.compatibility_flags || []);
  flags.add('nodejs_compat');
  cfg.compatibility_flags = [...flags];
  /*
    Plugins: wrangler regenerates ./engine9.plugins.js from package.json
    "engine9.pluginPackages" on every dev/deploy, and the Worker imports it
    through the plugins/site alias. Nothing to run or check in by hand.
  */
  cfg.alias = {
    ...(cfg.alias || {}),
    ...WORKER_ALIASES,
    '@engine9/core/plugins/site': `./${PLUGINS_MODULE}`
  };
  const existingBuild = cfg.build && typeof cfg.build === 'object' ? cfg.build : {};
  const command = String(existingBuild.command || '').trim();
  cfg.build = {
    ...existingBuild,
    command: command.includes(PLUGINS_BUILD_COMMAND)
      ? command
      : [PLUGINS_BUILD_COMMAND, command].filter(Boolean).join(' && ')
  };
  const databases = Array.isArray(cfg.d1_databases) ? [...cfg.d1_databases] : [];
  const index = databases.findIndex((db) => db.binding === 'DB' || db.database_name === patch.databaseName);
  const entry = {
    ...(index >= 0 ? databases[index] : {}),
    binding: 'DB',
    database_name: patch.databaseName,
    database_id: patch.databaseId || (index >= 0 ? databases[index].database_id : '')
  };
  if (index >= 0) databases[index] = entry;
  else databases.push(entry);
  cfg.d1_databases = databases;
  // E9_PLUGIN_ID is deprecated: never written here, but an existing one is
  // kept, because the site's rows (and often its own code) depend on it.
  // An existing E9_ACCOUNT_ID is never replaced: every derived id depends on
  // it. accountId is omitted for a project that already runs without one.
  cfg.vars = { ...(cfg.vars || {}) };
  if (!cfg.vars.E9_ACCOUNT_ID && patch.accountId) cfg.vars.E9_ACCOUNT_ID = patch.accountId;
  if (patch.domain) {
    const routes = Array.isArray(cfg.routes) ? [...cfg.routes] : [];
    if (!routes.some((route) => route.pattern === patch.domain)) {
      routes.push({ pattern: patch.domain, custom_domain: true });
    }
    cfg.routes = routes;
  }
  return cfg;
}

/*
  The account a setup run works under. An account id the project already has
  always wins, so a rerun (or the wizard, which never passes --name) cannot
  move a site onto other ids:
  - Cloudflare: E9_ACCOUNT_ID in wrangler.jsonc. A project that already has a
    D1 database but no E9_ACCOUNT_ID runs on the Worker's "cloudflare"
    default, and keeps running on it (nothing is added to wrangler.jsonc).
  - Node: E9_ACCOUNT_ID in .env.
  --name (default my-site) is the account id of a new project only.
*/
export function projectAccount({ cwd, wranglerPath = path.join(cwd, 'wrangler.jsonc'), node = false, name = 'my-site' }) {
  const envPath = path.join(cwd, '.env');
  const dotenv = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  if (node) {
    const accountId = readEnvValue(dotenv, ENV_ACCOUNT_ID) || name;
    return {
      accountId,
      accountHandle: readEnvValue(dotenv, 'E9_ACCOUNT_HANDLE') || accountId,
      pluginId: readEnvValue(dotenv, 'E9_PLUGIN_ID') || '',
      writeAccountId: true
    };
  }
  const cfg = readJsonc(wranglerPath) || {};
  const vars = cfg.vars || {};
  const hasDatabase = (cfg.d1_databases || []).some(
    (db) => db.binding === 'DB' && db.database_id && !String(db.database_id).includes('PASTE')
  );
  const accountId = vars.E9_ACCOUNT_ID || (hasDatabase ? 'cloudflare' : name);
  return {
    accountId,
    accountHandle: vars.E9_ACCOUNT_HANDLE || accountId,
    pluginId: vars.E9_PLUGIN_ID || '',
    writeAccountId: Boolean(vars.E9_ACCOUNT_ID) || !hasDatabase
  };
}

function readJsonc(file) {
  if (!existsSync(file)) return null;
  return JSON5.parse(readFileSync(file, 'utf8'));
}

export function accountFromWhoami(text) {
  const raw = String(text || '');
  const email = raw.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  if (email) return email[0];
  const line = raw.split(/\r?\n/).map((s) => s.trim()).find((s) => s && !/^wrangler/i.test(s));
  return line || '';
}

function defaultExec(args, cwd) {
  return spawnSync('npx', args, { cwd, encoding: 'utf8' });
}

/*
  Whether `name` resolves from this package (core's own folder up to the
  root), checked on disk. Not with import(): Node remembers a package that
  failed to resolve for the rest of the process, so after the install below
  the database code's own `import 'knex'` failed, and a new site's first
  setup stopped with "Cannot find package …/knex/index.js".
*/
export function packageInstalled(name, from = path.dirname(fileURLToPath(import.meta.url))) {
  let dir = from;
  for (;;) {
    if (existsSync(path.join(dir, 'node_modules', name, 'package.json'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/** knex and the SQL driver are optional peers. Install them into the site if missing. */
export async function ensureDatabaseDrivers(cwd, dbUrl) {
  const mysql = /^mysql/i.test(String(dbUrl || ''));
  const names = mysql ? ['knex', 'mysql2'] : ['knex', 'better-sqlite3'];
  const missing = names.filter((name) => !packageInstalled(name));
  if (!missing.length) return missing;
  const result = spawnSync('npm', ['install', '--save', ...missing], {
    cwd,
    encoding: 'utf8'
  });
  if (!result || result.status !== 0) {
    const detail = (result?.stderr || result?.stdout || '').trim();
    throw new Error(`Could not install ${missing.join(' ')}. ${detail}`.trim());
  }
  return missing;
}

function execOk(result, what) {
  if (!result || result.status !== 0) {
    const detail = (result?.stderr || result?.stdout || '').trim();
    throw new Error(detail || `${what} failed`);
  }
  return `${result.stdout || ''}\n${result.stderr || ''}`;
}

/**
 * @param {{
 *   cwd?: string,
 *   name?: string,
 *   d1?: string,
 *   remote?: boolean,
 *   env?: string,
 *   deploy?: boolean,
 *   domain?: string,
 *   node?: boolean,
 *   db?: string,
 *   rotate?: boolean,
 *   refreshSchema?: boolean,
 *   skipInstall?: boolean,
 *   skipKeys?: boolean,
 *   exec?: (args: string[], cwd: string) => { status: number|null, stdout?: string, stderr?: string }
 * }} options
 */
export async function setup(options = {}) {
  const cwd = options.cwd || process.cwd();
  // A cf project (cloudflareProject.js decides: cloudflare.config.ts, or a new
  // project) takes the cf path. Everything below is the wrangler path.
  if (!options.node && !/^mysql/i.test(String(options.db || '')) && cloudflareTool(cwd, { cli: options.cli }) === 'cf') {
    return setupWithCf({ ...options, cwd });
  }
  const exec = options.exec || defaultExec;
  const wranglerPath = path.join(cwd, 'wrangler.jsonc');
  const existingCfg = options.node ? null : readJsonc(wranglerPath);
  // The site's own wrangler.jsonc names the Worker and the database; the
  // defaults are for a new project only.
  const name = options.name || existingCfg?.name || 'my-site';
  const envName = options.env ? String(options.env) : '';
  const bindingName = (scope) => scope?.d1_databases?.find((db) => db.binding === 'DB')?.database_name || '';
  const databaseName = options.d1 || bindingName(existingCfg) || 'engine9';
  // The database a --env run loads and keys: that environment's own.
  const targetDatabaseName = options.d1 || (envName ? bindingName(existingCfg?.env?.[envName]) : '') || databaseName;
  const account = projectAccount({ cwd, wranglerPath, node: Boolean(options.node), name });
  const { accountId } = account;
  // A project that already pins the deprecated E9_PLUGIN_ID keeps its
  // website row under that id; setup never adds the variable itself.
  const pluginId = account.pluginId || getPluginUUID(account.accountHandle, 'website');
  const notes = [];
  const statePath = path.join(cwd, '.e9core', 'setup.json');
  const state = existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, 'utf8'))
    : {};

  mkdirSync(path.join(cwd, '.e9core'), { recursive: true });
  const gitignorePath = path.join(cwd, '.gitignore');
  const gitignore = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '';
  writeFileSync(
    gitignorePath,
    ensureGitignore(gitignore, [
      '.env',
      '.env.*',
      '!.env.example',
      '.dev.vars',
      '.e9core',
      'engine9.db',
      '.wrangler',
      PLUGINS_MODULE
    ])
  );

  if (options.node) {
    const db = options.db || 'sqlite://./engine9.db';
    notes.push('Same-platform Node path: database file and .env. Next: npx e9core serve');
    if (!options.skipInstall) {
      const installed = await ensureDatabaseDrivers(cwd, db);
      if (installed.length) notes.push(`Installed ${installed.join(' ')}.`);
      await installLocalDatabase({ cwd, db, pluginId, name, account });
      notes.push('Created the required plugins\' tables in the database.');
      notes.push(pluginsNote(`--db ${db}`, setupInstallList(cwd)));
    }
    if (!options.skipKeys) {
      await withDatabase(cwd, db, account, async (worker) => {
        const keys = await setupKeys({
          cwd,
          accountId,
          rotate: options.rotate === true,
          skipWrangler: true,
          applySql: async (sql) => {
            await worker.query({ sql });
          }
        });
        notes.push(...keys.notes);
      });
      notes.push(loginButtonNote());
    }
    return { notes, pluginId, databaseId: '' };
  }

  if (options.db && /^mysql/i.test(options.db)) {
    throw new Error('MySQL is the Node path: npx e9core setup --node --db mysql://user:pass@host/dbname');
  }

  notes.push(wranglerDeprecationNote(cwd));
  let cfg = existingCfg || {};
  const envFlag = envName ? ['--env', envName] : [];
  if (envName && !options.remote) {
    throw new Error('--env names a deployed wrangler environment; use it together with --remote.');
  }
  if (envName && !cfg.env?.[envName]?.d1_databases?.some((db) => db.binding === 'DB')) {
    throw new Error(
      `wrangler.jsonc has no env.${envName} with a DB binding. Add that environment (its own D1 database) first; setup does not create one.`
    );
  }
  let databaseId = cfg.d1_databases?.find((db) => db.binding === 'DB')?.database_id || '';
  if (!databaseId || databaseId.includes('PASTE')) databaseId = '';

  if (!databaseId) {
    const who = exec(['wrangler', 'whoami'], cwd);
    const account = who?.status === 0 ? accountFromWhoami(`${who.stdout || ''}\n${who.stderr || ''}`) : '';
    if (account) notes.push(`Creating the D1 database on the Cloudflare account logged in as ${account}.`);
    let createdText = '';
    const created = exec(['wrangler', 'd1', 'create', databaseName], cwd);
    createdText = `${created.stdout || ''}\n${created.stderr || ''}`;
    databaseId = parseDatabaseId(createdText);
    if (!databaseId) {
      const listed = exec(['wrangler', 'd1', 'list', '--json'], cwd);
      const listText = `${listed.stdout || ''}\n${listed.stderr || ''}`;
      databaseId = findDatabaseId(listText, databaseName);
    }
    if (!databaseId) {
      throw new Error(
        `Could not create the D1 database. Log in once with: npx wrangler login\n${createdText.trim()}`
      );
    }
    notes.push(`D1 database "${databaseName}" is ${databaseId}. Saved in wrangler.jsonc.`);
  } else {
    notes.push(`Using the D1 database already in wrangler.jsonc (${databaseId}).`);
  }

  cfg = mergeWranglerConfig(cfg, {
    name,
    databaseName,
    databaseId,
    accountId: account.writeAccountId ? accountId : undefined,
    domain: options.domain || ''
  });
  writeFileSync(wranglerPath, `${JSON.stringify(cfg, null, 2)}\n`);

  const removed = removeLegacySchemaFile(cwd);
  if (removed) notes.push(removed);
  // --remote works on the deployed target only: no local database, no .env.
  const needLocal = !options.remote && !options.skipInstall && (options.refreshSchema || !state.schemaLocal);
  let needRemote = false;
  if (options.remote && !options.skipInstall) {
    if (options.refreshSchema) needRemote = true;
    else {
      const tables = remoteTableNames(exec, cwd, targetDatabaseName, envFlag);
      needRemote = !tables.has('plugin');
      if (!needRemote) {
        notes.push(
          `${envName || 'production'} D1 "${targetDatabaseName}" already has engine9 tables; loaded nothing. New tables come with: npx e9core upgrade --remote`
        );
      }
    }
  }
  if (needLocal) {
    // The local database e9core serve (and the wizard's try-signup) uses.
    const dbUrl = options.db || 'sqlite://./engine9.db';
    const installed = await ensureDatabaseDrivers(cwd, dbUrl);
    if (installed.length) notes.push(`Installed ${installed.join(' ')}.`);
    await installLocalDatabase({ cwd, db: dbUrl, pluginId, name, account });
  }
  if (needLocal || needRemote) {
    // D1 gets a fresh install of the required plugins every time, never a copy of engine9.db
    // (which may hold test people). Nothing is kept: rerun setup to load again.
    const tables = await withFreshSchemaSql({ cwd, pluginId, name, account }, (sqlPath) => {
      if (needLocal) {
        execOk(exec(['wrangler', 'd1', 'execute', databaseName, '--local', '--file', sqlPath], cwd), 'load local D1');
      }
      if (needRemote) {
        execOk(
          exec(['wrangler', 'd1', 'execute', targetDatabaseName, '--remote', ...envFlag, '--file', sqlPath], cwd),
          `load ${envName || 'production'} D1`
        );
      }
    });
    const where = [needLocal && 'local D1', needRemote && `${envName || 'production'} D1`].filter(Boolean).join(' and ');
    notes.push(`Loaded ${tables.length} tables into ${where}: ${tables.join(', ')}.`);
    notes.push(pluginsNote(needRemote ? '--remote' : `--db ${options.db || 'sqlite://./engine9.db'}`, setupInstallList(cwd)));
    if (needLocal) state.schemaLocal = true;
  }

  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

  if (!options.skipKeys) {
    const keys = await setupKeys({
      cwd,
      accountId,
      d1: targetDatabaseName,
      remote: options.remote === true,
      env: envName || undefined,
      rotate: options.rotate === true
    });
    notes.push(...keys.notes);
    notes.push(loginButtonNote());
  }

  if (options.remote && options.deploy !== false) {
    execOk(exec(['wrangler', 'deploy', ...envFlag], cwd), 'wrangler deploy');
    notes.push(envName ? `Deployed the ${envName} Worker.` : 'Deployed the Worker.');
  }

  return { notes, pluginId, databaseId };
}

/* ------------------------------------------------------------- cf path */

/* What setup writes for a cf project: the bundler files and the local state cf keeps. */
const CF_GITIGNORE = ['.cloudflare'];
const CF_PACKAGES = ['cf', 'wrangler'];

/* The account a cf project runs under: the same rules as projectAccount, read from cloudflare.config.ts. */
export function cfProjectAccount(project, name = 'my-site') {
  const vars = project?.vars || {};
  const hasDatabase = Boolean(project?.databaseId);
  const accountId = vars.E9_ACCOUNT_ID || (hasDatabase ? 'cloudflare' : name);
  return {
    accountId,
    accountHandle: vars.E9_ACCOUNT_HANDLE || accountId,
    pluginId: vars.E9_PLUGIN_ID || '',
    writeAccountId: Boolean(vars.E9_ACCOUNT_ID) || !hasDatabase
  };
}

/* cf runs the build with wrangler's bundler (wrangler.config.ts). Both are the site's devDependencies. */
export function ensureCfPackages(cwd, { spawn = spawnSync } = {}) {
  const missing = CF_PACKAGES.filter((name) => !existsSync(path.join(cwd, 'node_modules', name, 'package.json')));
  if (!missing.length) return missing;
  const result = spawn('npm', ['install', '--save-dev', ...missing], { cwd, encoding: 'utf8' });
  if (!result || result.status !== 0) {
    const detail = (result?.stderr || result?.stdout || '').trim();
    throw new Error(`Could not install ${missing.join(' ')}. Install them yourself: npm install --save-dev ${missing.join(' ')}\n${detail}`.trim());
  }
  return missing;
}

/* Folders whose .js files "type" does not change for Node: dependencies, tool state, browser files. */
const NOT_NODE_SOURCE = new Set(['node_modules', '.git', '.e9core', '.wrangler', '.cloudflare', 'public', 'dist', 'build']);

/* The project's own .js files (not generated ones), a few folders deep. */
export function ownJsFiles(cwd, depth = 3) {
  const found = [];
  const walk = (dir, level) => {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= 5) return;
      if (entry.isDirectory()) {
        if (level < depth && !NOT_NODE_SOURCE.has(entry.name)) walk(path.join(dir, entry.name), level + 1);
      } else if (/\.js$/.test(entry.name) && entry.name !== PLUGINS_MODULE) {
        found.push(path.relative(cwd, path.join(dir, entry.name)));
      }
    }
  };
  walk(cwd, 0);
  return found;
}

/*
  cf loads cloudflare.config.ts (that exact name) as an ES module, so the
  project's package.json needs "type": "module". `npm init -y` writes
  "type": "commonjs", so a new project nearly always starts there: setup
  switches it when the project has no .js files of its own that the switch
  would change. Otherwise the choice is the site's, and setup stops first.
*/
export function ensureModulePackage(cwd) {
  const file = path.join(cwd, 'package.json');
  const pkg = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (pkg.type === 'module') return '';
  if (pkg.type === 'commonjs') {
    const own = ownJsFiles(cwd);
    if (own.length) {
      throw new Error(
        `package.json says "type": "commonjs", and cf needs "type": "module" (it loads cloudflare.config.ts as an ES module). Setup does not change it, since Node would read ${own.join(', ')} differently. Rename those to .cjs (or convert them) and set "type": "module", or keep wrangler for now: npx e9core setup --cli wrangler`
      );
    }
  }
  const was = pkg.type;
  pkg.type = 'module';
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
  return `Set "type": "module" in package.json${was ? ` (it was "${was}")` : ''}: cf loads cloudflare.config.ts as an ES module.`;
}

function cfLoginHelp(detail) {
  return `cf is not logged in to Cloudflare. Log in once (it opens a browser): npx cf auth login${detail ? `\n${detail}` : ''}`;
}

/*
  The account cf commands run under. One account on the login: that one (and
  a new cloudflare.config.ts pins it). Several: CLOUDFLARE_ACCOUNT_ID or the
  config's accountId must say which, since a guess could put the database on
  the wrong account.
*/
function cfAccountFor(who, project, env = process.env) {
  if (project?.accountId) return project.accountId;
  if (env.CLOUDFLARE_ACCOUNT_ID) return env.CLOUDFLARE_ACCOUNT_ID;
  if (who.accounts.length === 1) return who.accounts[0].id;
  const list = who.accounts.map((a) => `  ${a.id}  ${a.name}`).join('\n');
  throw new Error(
    `This Cloudflare login can use ${who.accounts.length} accounts. Say which one owns the site, then run setup again:\n  CLOUDFLARE_ACCOUNT_ID=<id> npx e9core setup\n${list}`
  );
}

/**
 * The cf path of `setup`: the same steps as the wrangler path, with
 * cloudflare.config.ts in place of wrangler.jsonc and `cf` in place of
 * wrangler. `options.cfRun` replaces the cf runner (tests).
 */
async function setupWithCf(options) {
  const { cwd } = options;
  if (options.env) {
    throw new Error(
      `--env ${options.env} names a wrangler environment. A cf project has one deployment in e9core for now; run without --env. Projects with wrangler environments keep wrangler until then (see ${CLOUDFLARE_CLI_GUIDE}).`
    );
  }
  let project = cfConfigFile(cwd) ? cfProject(cwd) : null;
  const name = options.name || project?.workerName || 'my-site';
  // A new cf project's database is named after its Worker, so two sites on one
  // account never share one (wrangler projects default to "engine9").
  const databaseName = options.d1 || project?.databaseName || name;
  const account = cfProjectAccount(project, name);
  const { accountId } = account;
  const pluginId = account.pluginId || getPluginUUID(account.accountHandle, 'website');
  const notes = [];
  const statePath = path.join(cwd, '.e9core', 'setup.json');
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};

  mkdirSync(path.join(cwd, '.e9core'), { recursive: true });
  const gitignorePath = path.join(cwd, '.gitignore');
  const gitignore = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '';
  writeFileSync(
    gitignorePath,
    ensureGitignore(gitignore, ['.env', '.env.*', '!.env.example', '.dev.vars', '.e9core', 'engine9.db', ...CF_GITIGNORE, PLUGINS_MODULE])
  );

  if (!options.cfRun) {
    const installed = ensureCfPackages(cwd);
    if (installed.length) notes.push(`Installed ${installed.join(' and ')} (devDependencies).`);
  }
  let run = options.cfRun || cfRunner(cwd, { accountId: project?.accountId });

  let databaseId = project?.databaseId || '';
  if (!databaseId) {
    // Everything that can stop a new project is checked before the database is created.
    const typeNote = project ? '' : ensureModulePackage(cwd);
    if (typeNote) notes.push(typeNote);
    const who = cfWhoami(run);
    // CI logs in with an API token and names the account; that is enough even
    // when the token may not read the user (whoami).
    const tokenLogin = Boolean(process.env.CLOUDFLARE_API_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID);
    if (!who.ok && !tokenLogin) throw new Error(cfLoginHelp(who.detail));
    const cloudflareAccount = cfAccountFor(who, project);
    if (!options.cfRun && !project?.accountId) run = cfRunner(cwd, { accountId: cloudflareAccount });
    const label = who.accounts.find((a) => a.id === cloudflareAccount)?.name || cloudflareAccount;
    notes.push(`Cloudflare account: ${label}${who.email ? ` (logged in as ${who.email})` : ''}.`);
    const made = cfD1Create(run, databaseName);
    databaseId = made.id;
    if (project) {
      throw new Error(
        `${project.file} has no D1 binding named DB. The database "${databaseName}" is ${databaseId}${made.created ? ' (just created)' : ''}. Add it under worker.env, then run setup again:\n  DB: bindings.d1({ name: "${databaseName}", id: "${databaseId}" }),`
      );
    }
    const config = mergeWranglerConfig({}, { name, databaseName, databaseId, domain: options.domain || '' });
    writeFileSync(
      path.join(cwd, 'cloudflare.config.ts'),
      cfConfigSource({
        name,
        main: config.main,
        compatibilityDate: config.compatibility_date,
        databaseName,
        databaseId,
        accountVar: account.writeAccountId ? accountId : '',
        accountId: cloudflareAccount,
        domain: options.domain || '',
        superadminsFromEnv: true
      })
    );
    if (!existsSync(path.join(cwd, 'wrangler.config.ts'))) {
      writeFileSync(path.join(cwd, 'wrangler.config.ts'), wranglerBundlerConfigSource({ alias: config.alias, buildCommand: config.build.command }));
    }
    clearCfConfigCache();
    project = cfProject(cwd);
    notes.push(
      `${made.created ? 'Created' : 'Using'} D1 database "${databaseName}" (${databaseId}). Wrote cloudflare.config.ts and wrangler.config.ts.`
    );
  } else {
    notes.push(`Using the D1 database in ${project.file} (${databaseId}).`);
    const domain = options.domain ? String(options.domain) : '';
    if (domain && project.url !== `https://${domain}`) {
      notes.push(`Add the custom domain to ${project.file} (setup does not edit an existing file): worker.domains: ["${domain}"]`);
    }
  }

  const removed = removeLegacySchemaFile(cwd);
  if (removed) notes.push(removed);
  const needLocal = !options.remote && !options.skipInstall && (options.refreshSchema || !state.schemaLocal);
  let needRemote = false;
  if (options.remote && !options.skipInstall) {
    if (options.refreshSchema) needRemote = true;
    else {
      needRemote = !cfD1TableNames(run, databaseId).has('plugin');
      if (!needRemote) {
        notes.push(`Production D1 "${databaseName}" already has engine9 tables; loaded nothing. New tables come with: npx e9core upgrade --remote`);
      }
    }
  }
  if (needLocal) {
    const dbUrl = options.db || 'sqlite://./engine9.db';
    const installed = await ensureDatabaseDrivers(cwd, dbUrl);
    if (installed.length) notes.push(`Installed ${installed.join(' ')}.`);
    await installLocalDatabase({ cwd, db: dbUrl, pluginId, name, account });
  }
  if (needLocal || needRemote) {
    const tables = await withFreshSchemaSql({ cwd, pluginId, name, account }, (sqlPath, statements) => {
      if (needLocal) cfD1Load(run, databaseId, statements, { local: true });
      if (needRemote) cfD1Load(run, databaseId, statements);
    });
    const where = [needLocal && 'local D1', needRemote && 'production D1'].filter(Boolean).join(' and ');
    notes.push(`Loaded ${tables.length} tables into ${where}: ${tables.join(', ')}.`);
    notes.push(pluginsNote(needRemote ? '--remote' : `--db ${options.db || 'sqlite://./engine9.db'}`, setupInstallList(cwd)));
    if (needLocal) state.schemaLocal = true;
  }

  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

  let pendingSecrets = {};
  if (!options.skipKeys) {
    const keys = await setupKeys({
      cwd,
      accountId,
      d1: options.d1 || undefined,
      remote: options.remote === true,
      rotate: options.rotate === true,
      tool: 'cf',
      cfRun: run
    });
    pendingSecrets = keys.pendingSecrets || {};
    notes.push(...keys.notes);
    notes.push(loginButtonNote());
  }

  if (options.remote && options.deploy !== false) {
    cfDeploy(run, { secrets: pendingSecrets });
    notes.push('Deployed the Worker.');
  } else if (Object.keys(pendingSecrets).length) {
    notes.push(
      `The Worker is not deployed yet, so ${Object.keys(pendingSecrets).join(', ')} go up with its first deploy: npx e9core setup --remote`
    );
  }

  return { notes, pluginId, databaseId, tool: 'cf' };
}

/*
  Login is on once setup has made SESSION_SECRET. Optional for the site: a
  page that should let people log in adds these two lines. No key to copy;
  core serves the button with the site's public key (auth/loginButton.js).
*/
/** What setup installed, and the recommended next step when the site chose nothing yet. */
export function pluginsNote(target, install = []) {
  const required = `the required plugins (${REQUIRED_PLUGINS.join(', ')})`;
  if (install.length) return `Installed ${required} and ${install.join(', ')} (package.json "engine9.install").`;
  return [
    `Installed ${required}. Nothing else is installed yet.`,
    `  Next, install the contact edition (recommended: names, email, phone, address; what signup, login, and adding admins by email expect):`,
    `    npx e9core install --plugin ${CONTACT_EDITION} ${target}`,
    '  Advanced: another edition, or none, changes what the site can do. Read the @engine9/schemas README before choosing one.'
  ].join('\n');
}

export function loginButtonNote() {
  return [
    'Optional, when visitors should log in: put the Delegate Login button in your page header.',
    loginButtonSnippet().replace(/^/gm, '    '),
    '  Nothing to copy or configure: core serves it with this site\'s public key. Sign-in needs @engine9/schemas/login in the database (no edition includes it): npx e9core upgrade --plugin @engine9/schemas/login. Details: node_modules/@engine9/core/docs/sign-in.md'
  ].join('\n');
}

async function withDatabase(cwd, db, { accountId, accountHandle }, fn) {
  await ensureDatabaseDrivers(cwd, db);
  const { default: PluginWorker } = await import('../lib/PluginWorker.js');
  const { createNodePluginRegistry } = await import('./nodePluginRegistry.js');
  const worker = new PluginWorker({
    accountId,
    accountHandle,
    auth: { database_connection: db },
    plugins: createNodePluginRegistry({ cwd })
  });
  try {
    return await fn(worker);
  } finally {
    await worker.destroy();
  }
}

/* package.json "engine9.install": what setup installs after the required plugins. */
export function setupInstallList(cwd) {
  return readEngine9Config(cwd).install;
}

async function installRequiredSchema(worker, { pluginId, name, install = [] }) {
  // The required plugins and the api_key table, then the plugins the site
  // chose (package.json "engine9.install", written by the wizard's plugins step).
  await worker.installRequiredPlugins();
  for (const path of install) await worker.install({ path });
  // Plain select-then-insert: the same SQL on SQLite, D1, and MySQL.
  const { data } = await worker.query({ sql: 'select id from plugin where id=?', values: [pluginId] });
  if (!data?.[0]) {
    await worker.insertArray({ table: 'plugin', array: [{ id: pluginId, path: 'website', name, table_prefix: '' }] });
  }
}

async function installLocalDatabase({ cwd, db, pluginId, name, account }) {
  const install = setupInstallList(cwd);
  await withDatabase(cwd, db, account, (worker) => installRequiredSchema(worker, { pluginId, name, install }));
}

async function installSchema({ cwd, d1, pluginId, name, account }) {
  const { default: PluginWorker } = await import('../lib/PluginWorker.js');
  const { createNodePluginRegistry } = await import('./nodePluginRegistry.js');
  const worker = new PluginWorker({
    accountId: account.accountId,
    accountHandle: account.accountHandle,
    d1,
    plugins: createNodePluginRegistry({ cwd })
  });
  try {
    await installRequiredSchema(worker, { pluginId, name, install: setupInstallList(cwd) });
  } finally {
    await worker.destroy();
  }
}

/*
  The tables the target D1 database already has. Setup decides from this,
  not from a file on this machine, whether to load the schema: a fresh CI
  runner and a laptop make the same decision.
*/
export function remoteTableNames(exec, cwd, databaseName, envFlag = []) {
  const ran = exec(
    ['wrangler', 'd1', 'execute', databaseName, '--remote', ...envFlag, '--json', '--command', "SELECT name FROM sqlite_master WHERE type = 'table'"],
    cwd
  );
  const text = execOk(ran, `read the tables of D1 database "${databaseName}"`);
  return new Set(d1Rows(text).map((row) => row.name).filter(Boolean));
}
