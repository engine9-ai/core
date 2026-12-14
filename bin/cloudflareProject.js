/*
  Which Cloudflare CLI a site uses, and the site's Cloudflare config.

  Cloudflare is replacing wrangler with `cf` (https://developers.cloudflare.com/cf/).
  A cf project is configured by cloudflare.config.ts; a wrangler project by
  wrangler.jsonc. e9core supports both while sites move over:

    cloudflare.config.ts in the folder   → cf
    wrangler.jsonc / .json / .toml       → wrangler (deprecated: a notice says how to move)
    neither (a new project)              → cf

  E9_CLOUDFLARE_CLI=cf|wrangler, or `setup --cli`, overrides the choice.

  The wrangler path is unchanged and lives where it always did (setup.js,
  setupKeys.js, status.js, temporaryKey.js, wranglerProject.js); the cf path
  calls bin/cfCli.js. When wrangler support ends, the wrangler branches are
  deleted and nothing else changes. docs/cloudflare-cli.md is the user guide.
*/
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { wranglerProject } from './wranglerProject.js';

export const CLI_ENV = 'E9_CLOUDFLARE_CLI';
export const CF_CONFIG_FILES = ['cloudflare.config.ts', 'cloudflare.config.mts', 'cloudflare.config.js', 'cloudflare.config.mjs'];
export const WRANGLER_CONFIG_FILES = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'];
export const CLOUDFLARE_CLI_GUIDE = 'node_modules/@engine9/core/docs/cloudflare-cli.md';

/** The cf config file in `cwd` (its name), or ''. */
export function cfConfigFile(cwd) {
  return CF_CONFIG_FILES.find((name) => existsSync(path.join(cwd, name))) || '';
}

/** The wrangler config file in `cwd` (its name), or ''. */
export function wranglerConfigFile(cwd) {
  return WRANGLER_CONFIG_FILES.find((name) => existsSync(path.join(cwd, name))) || '';
}

/**
 * 'cf' or 'wrangler' for the project in `cwd`. `cli` (setup --cli) wins, then
 * E9_CLOUDFLARE_CLI, then the config file in the folder; a folder with
 * neither is a new project, which gets cf.
 */
export function cloudflareTool(cwd, { cli, env = process.env } = {}) {
  const chosen = String(cli || env?.[CLI_ENV] || '').trim().toLowerCase();
  if (chosen === 'cf' || chosen === 'wrangler') return chosen;
  if (chosen) throw new Error(`${cli ? '--cli' : CLI_ENV} must be cf or wrangler, not "${chosen}".`);
  if (cfConfigFile(cwd)) return 'cf';
  if (wranglerConfigFile(cwd)) return 'wrangler';
  return 'cf';
}

/** One line for a run that used wrangler. */
export function wranglerDeprecationNote(cwd) {
  const file = wranglerConfigFile(cwd) || 'wrangler';
  return [
    `Deprecated: this project uses wrangler (${file}). Cloudflare is replacing wrangler with cf, and a future @engine9/core release drops wrangler.`,
    `  Move with: npm install --save-dev cf && npx cf migrate. Steps: ${CLOUDFLARE_CLI_GUIDE}`
  ].join('\n');
}

/*
  cloudflare.config.ts is TypeScript, and it may be a function of the mode.
  A child Node process imports it (Node strips the types) and prints the
  production config as JSON, so every caller stays synchronous. Its import of
  "cf/config" resolves from the site's node_modules.
*/
const READ_CONFIG = `
import { pathToFileURL } from 'node:url';
const ctx = { mode: 'production', isPreview: false };
const resolve = async (value) => (typeof value === 'function' ? value(ctx) : value);
const mod = await import(pathToFileURL(process.argv[1]).href);
const cfg = { ...(await resolve(mod.default)) };
if (cfg.worker) cfg.worker = await resolve(cfg.worker);
process.stdout.write(JSON.stringify(cfg));
`;

const configCache = new Map();

/** The evaluated cloudflare.config.ts in `cwd`, or null when there is none. */
export function readCfConfig(cwd, { file = cfConfigFile(cwd) } = {}) {
  if (!file) return null;
  const full = path.join(cwd, file);
  if (configCache.has(full)) return configCache.get(full);
  const ran = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', READ_CONFIG, full], {
    cwd,
    encoding: 'utf8'
  });
  if (ran.status !== 0) {
    const detail = (ran.stderr || ran.stdout || '').trim().split('\n').slice(-4).join('\n');
    const hint = /cf\/config/.test(detail)
      ? ' Install cf in this project: npm install --save-dev cf.'
      : /Unknown file extension|ERR_UNKNOWN_FILE_EXTENSION|strip/i.test(detail)
        ? ' Reading cloudflare.config.ts needs Node 22.18 or later (cf itself needs 22.23 or 24.22).'
        : '';
    throw new Error(`Could not read ${file}.${hint}\n${detail}`);
  }
  const cfg = JSON.parse(ran.stdout || '{}');
  configCache.set(full, cfg);
  return cfg;
}

/** Forget cached configs (setup writes a new one, tests write several). */
export function clearCfConfigCache() {
  configCache.clear();
}

function domainName(entry) {
  if (typeof entry === 'string') return entry;
  return entry?.domain || entry?.hostname || entry?.pattern || entry?.name || '';
}

/**
 * The cf project in `cwd`, in the shape wranglerProject returns:
 * { tool, cfg, file, workerName, vars, databaseName, databaseId, url, accountId }.
 * `--env` is a wrangler idea (cf has modes); a cf project has none.
 */
export function cfProject(cwd, env) {
  const file = cfConfigFile(cwd);
  if (!file) return null;
  if (env) {
    throw new Error(
      `--env ${env} names a wrangler environment. This project uses cf (${file}), which has modes instead; e9core does not support a second cf deployment yet. Run without --env, or see ${CLOUDFLARE_CLI_GUIDE}.`
    );
  }
  const cfg = readCfConfig(cwd, { file });
  const worker = cfg.worker || {};
  const vars = {};
  let db = null;
  for (const [name, binding] of Object.entries(worker.env || {})) {
    if (typeof binding === 'string') vars[name] = binding;
    else if (binding?.type === 'text' || binding?.type === 'plain_text' || binding?.type === 'json') vars[name] = binding.value;
    else if (name === 'DB' && binding?.type === 'd1') db = binding;
  }
  const domains = (worker.domains || []).map(domainName).filter(Boolean);
  return {
    tool: 'cf',
    cfg,
    file,
    workerName: worker.name || null,
    vars,
    databaseName: db?.name || null,
    databaseId: db?.id || null,
    url: domains.length === 1 ? `https://${domains[0].replace(/\/.*$/, '')}` : null,
    accountId: cfg.accountId || null
  };
}

/** The project in `cwd` for whichever CLI it uses, or null. */
export function cloudflareProject(cwd, env, { tool = cloudflareTool(cwd) } = {}) {
  if (tool === 'cf') return cfProject(cwd, env);
  const project = wranglerProject(cwd, env);
  return project ? { tool: 'wrangler', accountId: project.cfg.account_id || null, ...project } : null;
}

/* ------------------------------------------------- new cf project files */

const q = (value) => JSON.stringify(String(value));

/**
 * cloudflare.config.ts for a new site: the same Worker setup writes to
 * wrangler.jsonc, in cf's format (what `cf migrate` makes of it).
 */
export function cfConfigSource({ name, main, compatibilityDate, databaseName, databaseId, accountVar, accountId, domain, superadminsFromEnv = false }) {
  const lines = [
    'import { bindings, defineConfig } from "cf/config";',
    '',
    '// Written by `npx e9core setup`. Edit freely: setup only reads this file once it exists.',
    'export default defineConfig({'
  ];
  if (accountId) lines.push(`\taccountId: ${q(accountId)},`);
  lines.push(
    '\tworker: {',
    `\t\tname: ${q(name)},`,
    `\t\tcompatibilityDate: ${q(compatibilityDate)},`,
    '\t\tcompatibilityFlags: ["nodejs_compat"],',
    `\t\tentrypoint: ${q(main)},`
  );
  if (domain) lines.push(`\t\tdomains: [${q(domain)}],`);
  lines.push('\t\tenv: {');
  if (accountVar) lines.push(`\t\t\tE9_ACCOUNT_ID: bindings.text(${q(accountVar)}),`);
  if (superadminsFromEnv) {
    // Read where the deploy runs (a CI secret, or the shell); empty means none.
    lines.push('\t\t\t// Emails that act as admin, from the environment of the deploy (CI: the E9_SUPERADMINS secret).');
    lines.push('\t\t\tE9_SUPERADMINS: bindings.text(process.env.E9_SUPERADMINS ?? ""),');
  }
  lines.push(
    `\t\t\tDB: bindings.d1({ name: ${q(databaseName)}, id: ${q(databaseId)} }),`,
    '\t\t},',
    '\t},',
    '});',
    ''
  );
  return lines.join('\n');
}

/**
 * wrangler.config.ts: the bundler settings cf hands to wrangler's bundler
 * (the aliases the Worker needs and the step that writes engine9.plugins.js).
 */
export function wranglerBundlerConfigSource({ alias, buildCommand }) {
  const lines = [
    'import { defineWranglerConfig } from "wrangler/experimental-config";',
    '',
    '// Written by `npx e9core setup`: what cf\'s build needs to bundle @engine9/core.',
    'export default defineWranglerConfig({',
    '\talias: {'
  ];
  for (const [from, to] of Object.entries(alias)) lines.push(`\t\t${q(from)}: ${q(to)},`);
  lines.push('\t},', '\tbuild: {', `\t\tcommand: ${q(buildCommand)},`, '\t},', '});', '');
  return lines.join('\n');
}
