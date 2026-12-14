#!/usr/bin/env node
/*
  @engine9/core bin.e9core → bin/e9core.js

  Core-only helpers against a database connection (--db / ENGINE9_DATABASE_CONNECTION).
  No accounts.d, no WorkerRunner.

  This is not the server CLI. @engine9/server publishes bin.e9, which points at
  server/bin/e9 (WorkerRunner: `e9 pluginworker install -a …`).
  See core/README.md "The e9core CLI" and server/README.md.

    e9core create-api-key --db sqlite://./engine9.db --name "website" --scopes people:write,data:read,tasks:read,tasks:schedule [--default-role-id <segment-uuid>]
        Core-only wrapper around SQLWorker.createApiKey.
        The plaintext key is printed once and only the hash is stored.
        --scopes is required (comma-separated). Use scope "admin" for full
        access. Optional --default-role-id sets the default role (segment UUID).
        On an Engine9 server account use:
          e9 sqlworker createApiKey -a <account_id> --name … --scopes …

    e9core setup [--name my-site] [--remote [--env staging]] [--domain example.com] [--node] [--cli cf|wrangler]
        Writes the Cloudflare project file, the engine9 database, and .env
        (API keys, SESSION_SECRET, AGENT_CREDENTIALS_SECRET, E9_SETUP_TOKEN).
        Keys are part of setup.
        Cloudflare CLI: a new project uses cf and gets cloudflare.config.ts
        (log in once: npx cf auth login). A project with wrangler.jsonc keeps
        wrangler, which is deprecated; move with npx cf migrate
        (docs/cloudflare-cli.md). --cli or E9_CLOUDFLARE_CLI overrides.
        --remote works on production only (no local database, no .env): it
        loads production D1 when it has no engine9 tables, adds the Cloudflare
        secrets the Worker does not have yet, and deploys. It decides from the
        target, so it is safe to re-run anywhere (a laptop, CI, an agent).
        Production gets its own admin key and signing secrets (.env.production).
        --env targets that wrangler environment instead (.env.<env>); it must
        already be in wrangler.jsonc with a DB binding.
        --node skips Cloudflare (SQLite + .env); then use: e9core serve
        Do not add .dev.vars (Wrangler prefers it over .env).

    e9core serve [--port 8787] [--host 127.0.0.1] [--setup] [--db sqlite://./engine9.db] [--api-only]
        Local website plus the setup wizard at /setup. Listens on 127.0.0.1.
        --setup reopens the wizard after it has been finished.

    e9core setup-keys [--d1 <name>] [--remote [--env staging]] [--rotate]
        Create/reuse site keys and E9_SETUP_TOKEN (normally done by setup).
        The D1 database is the one with binding DB in wrangler.jsonc
        (that environment's, with --env) unless --d1 names another.
        Writes plaintext to .env only (gitignored). Do not add .dev.vars;
        Wrangler prefers that file and ignores the same names in .env.
        Stores only hashes in local D1. A SESSION_SECRET or
        AGENT_CREDENTIALS_SECRET that is not 64 random hex characters is
        replaced. --remote gives production its own admin key and signing
        secrets (saved in .env.production, or .env.<env>
        with --env), stores the hashes in that D1 database, and saves them as
        that environment's Cloudflare secrets. The public key is shared.

    e9core create-api-key --print-sql --name "website" --scopes ... [--default-role-id <uuid>]
        No database: generate a key and print the INSERT statement for the
        api_key table -- useful for D1 migration files (cf d1 query, wrangler d1 execute).

    e9core sqlite-ddl --schema @engine9/schemas/person
        Print the SQLite/D1 create statements for a schema. Load the file
        with npx cf d1 query <database-id> --sql="$(cat file.sql)" (cf), or
        wrangler d1 execute <database> --file file.sql (wrangler).

    e9core install --plugin <path> --db sqlite://./engine9.db
    e9core install --plugin <path> --url https://www.example.com [--key e9key_... | --remote] [--env staging]
        Install one plugin: its plugin row, then create/alter its tables. A
        plugin with an include list installs those plugins after it. Setup
        already installed the required plugins (plugin, person, segment,
        source_code); this is how a site adds anything else, such as the
        plugins that store contact details. --url runs inside a deployed site
        (D1 included) through POST /api/admin/install with the admin key.

    e9core upgrade --db sqlite://./engine9.db [--dry-run] [--no-refresh] [--<upgrade option> …]
    e9core upgrade --url https://www.example.com [--key e9key_... | --remote] [--env staging] [--dry-run] [--no-refresh] [--<upgrade option> …]
        Run after every deploy that changes @engine9/core or @engine9/schemas
        (PluginWorker.upgrade, docs/upgrading.md). Runs the upgrades the
        @engine9/schemas plugins declare (each one's shouldUpgrade looks at
        the schema first), then reinstalls the installed @engine9/schemas
        plugins so new tables, columns, and inbound snapshots reach the
        database. Refuses a database older than this release's upgrade
        window. --db runs against that database. --url runs inside a
        deployed site (Cloudflare D1 included) through POST
        /api/admin/upgrade, using --key, or E9_ADMIN_API_KEY from the
        environment, then .env.<--env> (or .env.production for a non-local
        URL), then ./.env. Deploy the new code first.
        Safe to re-run. Exits 1 when an upgrade is blocked or a plugin fails.
        --remote (with --url, or the one custom-domain route in wrangler.jsonc)
        uses a temporary admin key written to the site's D1 through cf (or
        wrangler) and deleted afterwards, for a machine with no admin key (CI). The
        same --remote works on status, segment, and install.
        Any other flag is an option of the plugins' upgrades, such as an
        opt-in removal: --drop-name-columns is drop_name_columns. A dry run
        lists each opt-in upgrade and its option; unused_options names a
        flag no upgrade reads (docs/plugin-upgrades.md).

    e9core upgrade --plugin <path>[,<path>] (--url … | --db …) [--dry-run] [--sql] [--<upgrade option> …]
    e9core upgrade --failed (--url … | --db …) [--dry-run] [--sql]
        Run only the named plugins: each one's own upgrades, then a
        reinstall. Upgrade touches only @engine9/schemas plugins; this is how
        any other plugin gets its upgrades and schema changes. A plugin that
        only carries upgrades runs without a plugin row. --failed reinstalls
        every plugin whose last install failed. Reports each plugin's diff
        before and after, the step that failed, and the error. --dry-run
        changes nothing; --sql adds the statements the diff would run
        (SQLite and D1).

    e9core status [--url https://www.example.com] [--db … [--account <id>] [--handle <handle>]] [--env staging] [--plugin <path>] [--json] [--strict] [--no-wrangler]
        Read-only: does the database match the deployed code, and if not,
        what fixes it (docs/status.md). Uses every source it can reach:
        --url asks the deployed site (GET /api/admin/status, admin key found
        like upgrade --url) and tries the public key from .env; --db reads a
        database directly; in a folder with cloudflare.config.ts (cf) or
        wrangler.jsonc it also checks the Cloudflare account and Worker
        secrets and, when the site cannot answer, a copy of the D1 schema. Exits 1 on a
        failed check (--strict: also on a warning).

    e9core build-plugins [--out engine9.plugins.js] [--plugins a,b] [--packages a,b] [--check]
        Write the plugin registry module a Cloudflare Worker is bundled with.
        `e9core setup` puts this in wrangler's build step; it is not run by hand.
        Reads "engine9.pluginPackages" (or legacy "engine9.plugins") from package.json.
        --check exits non-zero when the file is out of date (for CI).

    e9core catalog build (--plugin <path>[,<path>] | --package <name>) [--out <dir>]
    e9core catalog validate <file.json> [...]
        A plugin's catalog entry: its published surface (name, publisher,
        credentials, settings, methods) for plugin catalogs, secrets, and
        task callers (docs/plugin-catalog.md). build reads the plugins
        through package.json "engine9", as install does. Both exit 1 when an
        entry does not meet the standard.

    e9core link-token keys --name <sender>
        A key pair for a sender of link tokens (one-click forms in email).
        The sender keeps privateKey; the site adds issuer to
        E9_LINK_ISSUERS (config.linkIssuers). docs/link-tokens.md
    e9core link-token make --key <private key file> --issuer <sender> --audience <account handle>
                           --person <id> [--src <source code>] [--days 90]
        One token, for a test.

    e9core signin list    --person <id> | --email <address> | --subject <Domain UNID>
    e9core signin explain --email <address> [--subject <Domain UNID>]
    e9core signin link    --email <address> | --subject <Domain UNID>  --person <id>
    e9core signin lock    --email … | --subject … | --person <id>
    e9core signin unlock  --email … | --subject … | --person <id>
    e9core signin retire  --email … | --subject … | --person <id>
    e9core signin invite  --email <address> --url <site> [--hours 24] [--return-to /path]
                          A sign-in link for an address that has a login, for
                          you to email. Works once; Identity Level 2.
        Who can sign in, and as which person (the person_login table). list
        and explain only read. link gives a person a login (or moves one
        there); lock stops a login; unlock turns it back on; retire is
        offboarding: a new account with a retired address gets a new person.
        Each change writes the audit log. --db, or --url <site> with the
        admin key (POST /api/admin/logins), as for segment.

    e9core segment list    [--db ...] [--account <id>] [--handle <handle>]
    e9core segment members --segment <role name | segment id>
    e9core segment add     --segment admin --email a@x.org[,b@y.org] [--emails file.txt] [--person-id 12]
    e9core segment remove  --segment admin --email a@x.org
    e9core segment policy  --segment <id> [--join 0-7|none] [--leave 1-7|none] [--manager <role name | id>|none]
        Membership of any segment. --segment takes a standard role name
        (admin; ids derive from the account handle, below) or any segment id.
        --account (E9_ACCOUNT_ID) is the account's own, possibly mutable,
        id; --handle (E9_ACCOUNT_HANDLE) is the permanent string role and
        plugin ids are namespaced under. Pass --handle only for a database
        whose account id has changed since its handle was set; otherwise
        leave it out and --account also serves as the handle.
        `add` creates a standard role's segment row if missing, and any people
        who do not exist yet (under the site plugin, derived from the
        account; --plugin-id overrides), so an email can be granted before its owner ever signs
        in. Email is the key: a later Delegate login with that verified email
        lands on the same person. `policy` sets who may add or remove
        themselves (join, leave: Identity Level) and which role may add or
        remove others (manager). Omitted flags keep their current value.
        These commands write directly; no membership check runs.

    e9core segment list    --url https://www.example.com [--key e9key_... | --env staging]
    e9core segment members --url … --segment admin
    e9core segment add     --url … --segment admin --email a@x.org
    e9core segment remove  --url … --segment admin --email a@x.org
        The same actions on a deployed site (Cloudflare D1 included), through
        its API with the admin key (found like upgrade --url). list and
        members use GET /api/admin/segments[/<segment>/members]; add and
        remove use POST /api/auth/segments, which creates a missing standard
        role row (admin) first, as add does with --db. The site's own account
        id names the role, so --account is not used. policy is --db only.

    e9core superadmin list
    e9core superadmin add    --email a@x.org[,b@y.org] [--emails file.txt] [--file engine9.superadmins.json]
    e9core superadmin remove --email a@x.org
        The superadmins file: verified emails that act as the admin role of
        every account this site serves, kept in a file and never in a
        database. Default engine9.superadmins.json in the current directory,
        or E9_SUPERADMINS_FILE. `e9core serve` reads it on each request.
        On Cloudflare set the E9_SUPERADMINS variable (comma-separated) in
        the Worker's config. A superadmin signs in at Identity Level 3 or
        higher with that verified email.

  --db may be omitted when ENGINE9_DATABASE_CONNECTION is set.

  Every --db command works under one account: --account and --handle, else
  E9_ACCOUNT_ID and E9_ACCOUNT_HANDLE from the environment, else from .env in
  the current directory. The handle defaults to the account id. With none
  set, segment uses "local" and the other commands "client".

  Plugins are every index.js directory and *.plugin.js file in the packages
  listed in package.json "engine9.pluginPackages" (default: @engine9/schemas).
  These Node commands read them from node_modules when they start.
*/
import PluginWorker from '../lib/PluginWorker.js';
import { loadRegistrySchema } from '../lib/pluginRegistry.js';
import { ensureNodePluginRegistry } from './nodePluginRegistry.js';
import { buildPlugins } from './buildPlugins.js';
import {
  generateApiKey, hashApiKey,
  assertValidKeyScopes,
} from '../auth/index.js';
import { buildCreateTable } from '../lib/sql/sqliteDDL.js';
import { standardizeSchema } from '../lib/sql/standardizeSchema.js';
import sqliteDialect from '../lib/sql/dialects/SQLite.js';
import { setupKeys, readEnvValue } from './setupKeys.js';
import { SETUP_HELP, setup } from './setup.js';
import { serve, parseServeArgs } from './serve.js';
import { runSetupStep } from './setupFlow.js';
import { adminKey, callSite, installSite, upgradeSite } from './upgrade.js';
import { remoteSiteUrl, withTemporaryAdminKey } from './temporaryKey.js';
import { renderStatus, runStatusCommand } from './status.js';
import { catalogCommand } from './catalog.js';
import { ConsoleLogger, JsonlFileLogger } from '../logging/index.js';
import { SETUP_STEPS } from '../api/setupSteps.js';
import PersonWorker from '../lib/PersonWorker.js';
import { loginMode, LOGIN_PLUGIN_PATH, listLogins, explainLogin, linkLogin, lockLogin, unlockLogin, retireLogin } from '../auth/logins.js';
import { getPluginUUID, getStringArray } from '../lib/utilities.js';
import {
  STANDARD_ROLES,
  standardRoleRegistry,
  roleIdByName,
  ensureStandardRoleSegment,
  setMembershipPolicy,
  addPeopleToSegment,
  removePeopleFromSegment,
  listSegmentMembers
} from '../auth/roles.js';
import { membershipPolicyFromRow } from '../auth/segmentAccess.js';
import { readSuperadminsFile, addSuperadmins, removeSuperadmins } from './superadminsFile.js';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { cliAccount } from './cliAccount.js';
import { generateLinkIssuer, createLinkToken } from '../auth/linkTokens.js';

function emailsFromArgs(args) {
  const out = [];
  const push = (value) => {
    for (const part of String(value).split(/[\s,;]+/)) {
      const email = part.trim();
      if (email && !email.startsWith('#') && !out.includes(email)) out.push(email);
    }
  };
  if (args.email && args.email !== true) push(args.email);
  if (args.emails && args.emails !== true) {
    const file = path.resolve(process.cwd(), String(args.emails));
    if (!existsSync(file)) {
      console.error(`--emails file not found: ${file}`);
      process.exit(1);
    }
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const text = line.replace(/#.*$/, '').trim();
      if (text) push(text);
    }
  }
  return out;
}

/** `--join 3`, `--leave none`. Returns undefined when the flag is absent. */
function levelFlag(value) {
  if (value === undefined || value === true) return undefined;
  const text = String(value).trim().toLowerCase();
  if (text === 'none' || text === 'null' || text === '') return null;
  return Number(text);
}

function printSegmentList({ account_id: accountId, segments, missing_roles: missing }) {
  const byId = Object.fromEntries(segments.map((row) => [row.id, row]));
  console.log(`account ${accountId}`);
  console.log(`${'name'.padEnd(24)} ${'id'.padEnd(36)} join  leave  manager`);
  for (const row of segments) {
    const policy = membershipPolicyFromRow(row);
    const manager = policy.managerRoleId ? byId[policy.managerRoleId]?.role || byId[policy.managerRoleId]?.name || policy.managerRoleId : '-';
    const label = row.role ? `${row.role} (role)` : row.name;
    console.log(`${String(label).padEnd(24)} ${row.id}  ${String(policy.joinMinLevel ?? '-').padEnd(5)} ${String(policy.leaveMinLevel ?? '-').padEnd(6)} ${manager}`);
  }
  if (missing.length) {
    console.log(`\nStandard roles with no segment row yet (created on first add): ${missing.join(', ')}`);
  }
}

function envArg(args) {
  return args.env && args.env !== true ? String(args.env) : undefined;
}

/* The deployed site a --url (or --remote) command talks to, or undefined. */
function siteUrlArg(args) {
  const url = args.url && args.url !== true ? String(args.url) : undefined;
  if (args.remote !== true) return url;
  return remoteSiteUrl({ url, cwd: process.cwd(), env: envArg(args) });
}

/*
  Runs fn(key) with the admin key for a deployed site: --key; with --remote,
  a temporary key written through wrangler (bin/temporaryKey.js); otherwise
  the files adminKey reads (.env.production, .env).
*/
async function withSiteAdminKey(args, url, fn) {
  const explicit = args.key && args.key !== true ? String(args.key) : undefined;
  if (args.remote === true && !explicit) return withTemporaryAdminKey({ cwd: process.cwd(), env: envArg(args) }, fn);
  return fn(adminKey({ key: explicit, target: envArg(args), url }));
}

/** `e9core link-token keys | make`: link tokens for one-click forms (auth/linkTokens.js). */
async function linkTokenCommand(args) {
  const [, action] = args._;
  const value = (name) => (args[name] && args[name] !== true ? String(args[name]).trim() : undefined);
  try {
    if (action === 'keys') {
      const { privateKey, issuer } = await generateLinkIssuer({ name: value('name') });
      console.log(JSON.stringify({ privateKey, issuer }, null, 2));
      console.error('The sender keeps privateKey secret. The site adds issuer to E9_LINK_ISSUERS (a JSON array).');
      return;
    }
    if (action === 'make') {
      const file = value('key');
      if (!file) throw new Error('--key <file> holds the private key (the privateKey of e9core link-token keys)');
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const days = Number(value('days') || 90);
      console.log(
        await createLinkToken({
          privateKey: parsed.privateKey || parsed,
          issuer: value('issuer'),
          audience: value('audience'),
          personId: value('person'),
          sourceCode: value('src'),
          expiresIn: Math.round(days * 86400)
        })
      );
      return;
    }
    console.error('Usage: e9core link-token keys --name <sender> | make --key <file> --issuer <sender> --audience <handle> --person <id> [--src <code>] [--days 90]');
    process.exit(1);
  } catch (e) {
    console.error(String(e.message || e));
    process.exit(1);
  }
}

/** `e9core signin <action>`: person_login, through --db or a deployed site (--url). */
const SIGNIN_ACTIONS = ['list', 'explain', 'link', 'lock', 'unlock', 'retire', 'invite'];

function signinArgs(args) {
  const value = (name) => (args[name] && args[name] !== true ? String(args[name]).trim() : undefined);
  return { email: value('email'), subject: value('subject'), person_id: value('person') ?? value('person-id') };
}

async function signinCommand(args) {
  const [, action] = args._;
  if (!SIGNIN_ACTIONS.includes(action)) {
    console.error(`Usage: e9core signin <${SIGNIN_ACTIONS.join('|')}> --email <address> | --subject <Domain UNID> | --person <id>  (--db … or --url …)`);
    process.exit(1);
  }
  const target = signinArgs(args);
  if (!target.email && !target.subject && !target.person_id) {
    console.error('Name a login or a person: --email <address>, --subject <Domain UNID>, or --person <id>.');
    process.exit(1);
  }
  let url;
  try {
    url = siteUrlArg(args);
  } catch (e) {
    console.error(String(e.message || e));
    process.exit(1);
  }
  if (action === 'invite' && !url) {
    console.error('e9core signin invite makes a link on the site itself: pass --url <site> (http://localhost:8787 for a local preview).');
    process.exit(1);
  }
  const extra =
    action === 'invite'
      ? {
          ...(args.hours && args.hours !== true ? { hours: Number(args.hours) } : {}),
          ...(args['return-to'] && args['return-to'] !== true ? { return_to: String(args['return-to']) } : {})
        }
      : {};
  try {
    if (url) {
      const result = await withSiteAdminKey(args, url, (key) =>
        callSite({ url, key, method: 'POST', route: '/admin/logins', body: { action, ...target, ...extra } })
      );
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const db = args.db || process.env.ENGINE9_DATABASE_CONNECTION;
    if (!db) {
      console.error('Provide --db <connection>, --url <site> (a deployed site, D1 included), or set ENGINE9_DATABASE_CONNECTION');
      process.exit(1);
    }
    const { accountId, accountHandle } = cliAccount(args, { fallback: 'local' });
    ensureNodePluginRegistry({ cwd: process.cwd() });
    const worker = new PersonWorker({ accountId, accountHandle, auth: { database_connection: db } });
    worker.audit = cliAudit();
    try {
      const mode = await loginMode(worker);
      if (mode !== 'on') {
        console.error(
          mode === 'off'
            ? `This database has no sign-in (no person_login table). To turn it on: npx e9core upgrade --plugin ${LOGIN_PLUGIN_PATH}`
            : 'This database has no person_login table yet. Run npx e9core upgrade first.'
        );
        process.exit(1);
      }
      const opts = { worker, email: target.email, subject: target.subject, personId: target.person_id, actor: { by: 'cli' } };
      const run = {
        list: () => listLogins(opts),
        explain: () => explainLogin({ ...opts, roleIds: Object.keys(standardRoleRegistry(accountHandle)) }),
        link: () => linkLogin(opts),
        lock: () => lockLogin(opts),
        unlock: () => unlockLogin(opts),
        retire: () => retireLogin(opts)
      }[action];
      console.log(JSON.stringify(await run(), null, 2));
    } finally {
      await worker.destroy?.();
    }
  } catch (e) {
    console.error(String(e.message || e));
    process.exit(1);
  }
}

/** `e9core segment … --url`: the same actions through a deployed site's API (D1 included). */
async function remoteSegmentCommand(args, action, url) {
  return withSiteAdminKey(args, url, (key) => remoteSegmentWithKey(args, action, url, key));
}

async function remoteSegmentWithKey(args, action, url, key) {
  const call = (method, route, body) => callSite({ url, key, method, route, body });
  const segment = args.segment ?? args.role;
  const segmentValue = segment && segment !== true ? String(segment).trim() : '';
  if (action === 'list' || !action) {
    printSegmentList(await call('GET', '/admin/segments'));
    return;
  }
  if (!segmentValue) {
    console.error('--segment is required: a role name (admin) or a segment id');
    process.exit(1);
  }
  if (action === 'members') {
    const result = await call('GET', `/admin/segments/${encodeURIComponent(segmentValue)}/members`);
    console.log(JSON.stringify({ role: result.role || undefined, segment_id: result.segment_id, members: result.members }, null, 2));
    return;
  }
  if (action === 'policy') {
    console.error('segment policy works only with --db: the site API has no route that changes a membership policy.');
    process.exit(1);
  }
  if (action !== 'add' && action !== 'remove') {
    console.error(`Unknown segment action '${action}'. Use list, members, add, or remove with --url.`);
    process.exit(1);
  }
  const emails = emailsFromArgs(args);
  const personIds = args['person-id'] && args['person-id'] !== true
    ? String(args['person-id']).split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  if (!emails.length && !personIds.length) {
    console.error(`segment ${action} requires --email <a@x.org[,b@y.org]>, --emails <file>, or --person-id <id>`);
    process.exit(1);
  }
  const entries = [
    ...emails.map((email) => ({ segment_id: segmentValue, email })),
    ...personIds.map((id) => ({ segment_id: segmentValue, person_id: Number(id) }))
  ];
  console.log(JSON.stringify(await call('POST', '/auth/segments', { [action]: entries }), null, 2));
}

async function segmentCommand(args) {
  const [, action] = args._;
  let url;
  try {
    url = siteUrlArg(args);
  } catch (e) {
    console.error(String(e.message || e));
    process.exit(1);
  }
  if (url) {
    try {
      await remoteSegmentCommand(args, action, url);
    } catch (e) {
      console.error(String(e.message || e));
      process.exit(1);
    }
    return;
  }
  const db = args.db || process.env.ENGINE9_DATABASE_CONNECTION;
  if (!db) {
    console.error('Provide --db <connection>, --url <site> (a deployed site, D1 included), or set ENGINE9_DATABASE_CONNECTION');
    process.exit(1);
  }
  // Role and plugin ids are namespaced under the account's permanent handle,
  // never the account id (see auth/roles.js). The handle defaults to the
  // account id: a database that has never set a handle keeps its ids.
  const { accountId, accountHandle } = cliAccount(args, { fallback: 'local' });
  const pluginId = args['plugin-id'] || process.env.E9_PLUGIN_ID || getPluginUUID(accountHandle, 'website');
  const registry = standardRoleRegistry(accountHandle);
  const roleNames = STANDARD_ROLES.map((r) => r.name).join(', ');
  // A role name or a raw segment id.
  const resolveSegment = (value) => {
    if (!value || value === true) return null;
    return roleIdByName(registry, value) || String(value).trim();
  };

  ensureNodePluginRegistry({ cwd: process.cwd() });
  const worker = new PersonWorker({ accountId, accountHandle, auth: { database_connection: db } });
  try {
    if (action === 'list' || !action) {
      const { data } = await worker.query(
        'select id, name, category, build_type, join_min_level, leave_min_level, manager_role_id from segment order by category, name'
      );
      const present = new Set(data.map((row) => row.id));
      printSegmentList({
        account_id: accountId,
        segments: data.map((row) => ({ ...row, role: registry[row.id]?.name || null })),
        missing_roles: Object.entries(registry).filter(([id]) => !present.has(id)).map(([, r]) => r.name)
      });
      if (!action) console.log('\nActions: list | members | add | remove | policy (see --help)');
      return;
    }

    const segmentId = resolveSegment(args.segment ?? args.role);
    if (!segmentId) {
      console.error(`--segment is required: a standard role name (${roleNames}) or a segment id`);
      process.exit(1);
    }
    const roleName = registry[segmentId]?.name || null;
    const label = roleName ? { role: roleName, segment_id: segmentId } : { segment_id: segmentId };

    if (action === 'members') {
      const list = await listSegmentMembers({ worker, segmentId });
      console.log(JSON.stringify({ ...label, members: list }, null, 2));
      return;
    }

    if (action === 'policy') {
      const { data } = await worker.query({ sql: 'select * from segment where id=?', values: [segmentId] });
      if (!data.length) {
        console.error(`No segment ${segmentId} in this database.`);
        process.exit(1);
      }
      const current = membershipPolicyFromRow(data[0]);
      const join = levelFlag(args.join);
      const leave = levelFlag(args.leave);
      let manager;
      if (args.manager !== undefined && args.manager !== true) {
        const text = String(args.manager).trim().toLowerCase();
        manager = text === 'none' || text === 'null' || text === '' ? null : resolveSegment(args.manager);
      }
      if (join === undefined && leave === undefined && manager === undefined) {
        console.log(JSON.stringify({ ...label, name: data[0].name, ...current }, null, 2));
        return;
      }
      let stored;
      try {
        stored = await setMembershipPolicy({
          worker,
          segmentId,
          joinMinLevel: join === undefined ? current.joinMinLevel : join,
          leaveMinLevel: leave === undefined ? current.leaveMinLevel : leave,
          managerRoleId: manager === undefined ? current.managerRoleId : manager
        });
      } catch (e) {
        console.error(String(e.message || e));
        process.exit(1);
      }
      await cliAudit().log({
        accountId,
        action: 'segment.policy',
        meta: { segment_id: segmentId, role: roleName, name: data[0].name, before: current, after: stored, by: 'cli' }
      });
      console.log(JSON.stringify({ ...label, name: data[0].name, ...stored }, null, 2));
      return;
    }

    if (action !== 'add' && action !== 'remove') {
      console.error(`Unknown segment action '${action}'. Use list, members, add, remove, or policy.`);
      process.exit(1);
    }
    const emails = emailsFromArgs(args);
    const personIds = args['person-id'] && args['person-id'] !== true
      ? String(args['person-id']).split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    // Who holds a role is audited; membership of any other segment is people data.
    const auditRoleChange = async (actionName) => {
      if (!roleName) return;
      await cliAudit().log({
        accountId,
        action: actionName,
        meta: {
          by: 'cli',
          changes: [
            ...emails.map((email) => ({ segment_id: segmentId, role: roleName, email })),
            ...personIds.map((id) => ({ segment_id: segmentId, role: roleName, person_id: Number(id) }))
          ]
        }
      });
    };
    if (!emails.length && !personIds.length) {
      console.error(`segment ${action} requires --email <a@x.org[,b@y.org]>, --emails <file>, or --person-id <id>`);
      process.exit(1);
    }
    if (action === 'add') {
      const { data: pluginRows } = await worker.query({ sql: 'select id from plugin where id=?', values: [pluginId] });
      if (!pluginRows.length) {
        console.error(`No plugin row ${pluginId} in this database. Run npx e9core setup first, or pass --plugin-id <uuid> for the site plugin.`);
        process.exit(1);
      }
      if (roleName) {
        await ensureStandardRoleSegment({ worker, accountId: accountHandle, name: roleName });
      } else {
        const { data } = await worker.query({ sql: 'select id from segment where id=?', values: [segmentId] });
        if (!data.length) {
          console.error(`No segment ${segmentId} in this database. Standard role names are ${roleNames}.`);
          process.exit(1);
        }
      }
      const { segmentId: _a, ...result } = await addPeopleToSegment({ worker, pluginId, segmentId, emails, personIds });
      await auditRoleChange('role.grant');
      console.log(JSON.stringify({ ...label, ...result }, null, 2));
      return;
    }
    const { segmentId: _r, ...result } = await removePeopleFromSegment({ worker, segmentId, emails, personIds });
    await auditRoleChange('role.revoke');
    console.log(JSON.stringify({ ...label, ...result }, null, 2));
  } finally {
    await worker.destroy();
  }
}

/** `e9core superadmin list|add|remove`: the file-based list (auth/superadmins.js). */
function superadminCommand(args) {
  const [, action = 'list'] = args._;
  const file = args.file && args.file !== true ? String(args.file) : undefined;
  try {
    if (action === 'list') {
      console.log(JSON.stringify(readSuperadminsFile({ file }), null, 2));
      return;
    }
    if (action !== 'add' && action !== 'remove') {
      console.error(`Unknown superadmin action '${action}'. Use list, add, or remove.`);
      process.exit(1);
    }
    const emails = emailsFromArgs(args);
    if (!emails.length) {
      console.error(`superadmin ${action} requires --email <a@x.org[,b@y.org]> or --emails <file>`);
      process.exit(1);
    }
    const result = action === 'add' ? addSuperadmins(emails, { file }) : removeSuperadmins(emails, { file });
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(String(e.message || e));
    process.exit(1);
  }
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.indexOf('--') === 0) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.indexOf('--') === 0) args[key] = true;
      else {
        args[key] = next;
        i += 1;
      }
    } else args._.push(a);
  }
  return args;
}

/* Audit log for --db commands: ./logs/audit when ./logs exists (as e9core serve), else stderr. */
function cliAudit() {
  const logs = path.join(process.cwd(), 'logs');
  if (existsSync(logs)) return new JsonlFileLogger({ directory: path.join(logs, 'audit'), prefix: 'engine9-audit' });
  return new ConsoleLogger({ write: (line) => process.stderr.write(`${line}\n`) });
}

function getPluginWorker(args) {
  const db = args.db || process.env.ENGINE9_DATABASE_CONNECTION;
  if (!db) {
    console.error('Provide --db <connection> or set ENGINE9_DATABASE_CONNECTION');
    process.exit(1);
  }
  ensureNodePluginRegistry({ cwd: process.cwd() });
  const { accountId, accountHandle } = cliAccount(args, { fallback: 'client' });
  return new PluginWorker({
    accountId,
    accountHandle,
    auth: { database_connection: db },
    audit: cliAudit()
  });
}

/* Flags `e9core upgrade` reads itself; the rest go to the plugins' upgrades. */
const UPGRADE_CLI_FLAGS = new Set(['url', 'remote', 'key', 'env', 'db', 'account', 'handle', 'plugin', 'failed', 'sql', 'dry-run', 'no-refresh']);

function listArg(value) {
  if (!value || value === true) return undefined;
  return getStringArray(String(value));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [command] = args._;
  switch (command) {
    case 'setup': {
      if (args.help) {
        console.log(SETUP_HELP);
        console.log('');
        console.log('Wizard steps (same questions as /setup). Pass one answer at a time:');
        for (const step of SETUP_STEPS) {
          const when = step.when ? ` [${step.when}]` : '';
          console.log(`  --step ${step.id}${when}`);
          console.log(`    ${step.prompt}`);
        }
        break;
      }
      if (args.step && args.step !== true) {
        const result = await runSetupStep({
          action: String(args.step),
          host: args.host && args.host !== true ? String(args.host) : undefined,
          domain: args.domain && args.domain !== true ? String(args.domain) : undefined,
          origins: args.origins && args.origins !== true ? String(args.origins) : undefined,
          email: args.email && args.email !== true ? String(args.email) : undefined,
          givenName: args['given-name'] && args['given-name'] !== true ? String(args['given-name']) : undefined,
          plugin: args.plugin && args.plugin !== true ? String(args.plugin) : undefined,
          none: args.none === true
        }, {
          cwd: process.cwd(),
          db: args.db && args.db !== true ? String(args.db) : undefined
        });
        console.log(JSON.stringify(result, null, 2));
        break;
      }
      if (args.host && args.host !== true) {
        const host = String(args.host);
        await runSetupStep({ action: 'choose', host }, { cwd: process.cwd() });
        if (host === 'node') args.node = true;
      }
      const result = await setup({
        cwd: process.cwd(),
        name: args.name && args.name !== true ? String(args.name) : undefined,
        d1: args.d1 && args.d1 !== true ? String(args.d1) : undefined,
        db: args.db && args.db !== true ? String(args.db) : undefined,
        domain: args.domain && args.domain !== true ? String(args.domain) : undefined,
        remote: args.remote === true,
        env: args.env && args.env !== true ? String(args.env) : undefined,
        deploy: args['no-deploy'] ? false : undefined,
        node: args.node === true,
        rotate: args.rotate === true,
        refreshSchema: args['refresh-schema'] === true,
        cli: args.cli && args.cli !== true ? String(args.cli) : undefined
      });
      for (const note of result.notes) console.log(note);
      const envPath = path.join(process.cwd(), '.env');
      const setupToken = existsSync(envPath)
        ? readEnvValue(readFileSync(envPath, 'utf8'), 'E9_SETUP_TOKEN')
        : '';
      if (args.node) {
        console.log('Local Node setup is done. Start the same-platform site with:');
        console.log('  npx e9core serve');
        if (setupToken) {
          console.log(`Then open the wizard printed by: npx e9core serve`);
        }
      } else if (!args.remote) {
        console.log('Local Cloudflare setup is done. Open the wizard with:');
        console.log('  npx e9core serve');
        console.log('Choose Cloudflare there to preview and deploy.');
      }
      break;
    }
    case 'serve': {
      const serveArgs = parseServeArgs(process.argv.slice(3));
      const result = await serve({
        cwd: process.cwd(),
        port: serveArgs.port && serveArgs.port !== true ? Number(serveArgs.port) : undefined,
        host: serveArgs.host && serveArgs.host !== true ? String(serveArgs.host) : undefined,
        db: serveArgs.db && serveArgs.db !== true ? String(serveArgs.db) : undefined,
        apiOnly: serveArgs['api-only'] === true,
        reopenSetup: serveArgs.setup === true,
        staticRoot: serveArgs.root && serveArgs.root !== true ? String(serveArgs.root) : undefined
      });
      for (const note of result.notes) console.log(note);
      break;
    }
    case 'setup-keys': {
      const worker = args.db ? getPluginWorker(args) : null;
      try {
        const result = await setupKeys({
          cwd: process.cwd(),
          d1: args.d1 && args.d1 !== true ? String(args.d1) : undefined,
          remote: args.remote === true,
          env: args.env && args.env !== true ? String(args.env) : undefined,
          rotate: args.rotate === true,
          applySql: worker
            ? async (sql) => {
              await worker.query({ sql });
            }
            : undefined
        });
        if (result.reused) {
          console.log('Keys already in .env. Pass --rotate to replace them.');
        } else {
          console.log('Saved keys in .env (not committed). Do not add .dev.vars.');
          if (result.created.admin) console.log('  E9_ADMIN_API_KEY — server only');
          if (result.created.public) console.log('  E9_PUBLIC_API_KEY — signup forms / browser');
          if (result.created.session) console.log('  SESSION_SECRET — signs the login cookie');
          if (result.created.agentCredentials) console.log('  AGENT_CREDENTIALS_SECRET — signs AI agent access tokens (@engine9/core-agent-credentials)');
          if (result.created.setupToken) console.log('  E9_SETUP_TOKEN — local wizard only');
        }
        for (const note of result.notes) console.log(note);
        if (!args.remote) {
          console.log('When you deploy: npx e9core setup-keys --remote');
        }
      } finally {
        if (worker) await worker.destroy();
      }
      break;
    }
    case 'create-api-key': {
      if (!args.scopes || args.scopes === true) {
        console.error('create-api-key requires --scopes <list>');
        console.error('  Examples: --scopes tasks:read,tasks:schedule');
        console.error('            --scopes admin');
        process.exit(1);
      }
      let scopes;
      try {
        scopes = assertValidKeyScopes(String(args.scopes).split(','));
      } catch (e) {
        console.error(e.message);
        process.exit(1);
      }
      const defaultRoleId = args['default-role-id'] || null;
      if (args['print-sql']) {
        const key = generateApiKey({ scopes });
        const id = crypto.randomUUID();
        console.error('API key created (store this now -- it cannot be recovered):');
        console.error(JSON.stringify({ id, name: args.name || '', scopes, default_role_id: defaultRoleId, key }, null, 2));
        const esc = (s) => String(s).replaceAll("'", "''");
        const roleSql = defaultRoleId ? `'${esc(defaultRoleId)}'` : 'NULL';
        console.log(`INSERT INTO api_key (id, name, key_hash, scopes, default_role_id, active) VALUES ('${id}', '${esc(args.name || '')}', '${hashApiKey(key)}', '${esc(JSON.stringify(scopes))}', ${roleSql}, 1);`);
        break;
      }
      const worker = getPluginWorker(args);
      try {
        const created = await worker.createApiKey({
          name: args.name || '',
          scopes,
          defaultRoleId
        });
        console.log('API key created (store this now -- it cannot be recovered):');
        console.log(JSON.stringify(created, null, 2));
      } finally {
        await worker.destroy();
      }
      break;
    }
    case 'sqlite-ddl': {
      if (!args.schema || args.schema === true) {
        console.error('sqlite-ddl requires --schema <package>');
        console.error('  Example: e9core sqlite-ddl --schema @engine9/schemas/person');
        process.exit(1);
      }
      let schema;
      try {
        schema = await loadRegistrySchema(ensureNodePluginRegistry({ cwd: process.cwd() }), String(args.schema));
      } catch (e) {
        console.error(e.message);
        process.exit(1);
      }
      const standard = standardizeSchema(schema, sqliteDialect);
      console.log(`-- ${args.schema}`);
      for (const table of standard.tables || []) {
        if (table.type === 'view') continue;
        const { statements } = buildCreateTable({
          table: table.name,
          columns: table.columns,
          indexes: table.indexes || []
        });
        statements.forEach((s) => console.log(`${s};`));
      }
      break;
    }
    case 'install': {
      const path = args.plugin && args.plugin !== true ? String(args.plugin).trim() : '';
      if (!path) {
        console.error('install requires --plugin <path>');
        console.error('  Example: e9core install --plugin @engine9/schemas/event --url https://www.example.com');
        process.exit(1);
      }
      const siteUrl = siteUrlArg(args);
      if (siteUrl) {
        const result = await withSiteAdminKey(args, siteUrl, (key) => installSite({ url: siteUrl, key, path }));
        console.log(JSON.stringify(result, null, 2));
        break;
      }
      const worker = getPluginWorker(args);
      try {
        const result = await worker.install({ path });
        console.log(JSON.stringify(result, null, 2));
      } finally {
        await worker.destroy();
      }
      break;
    }
    case 'upgrade': {
      // Every other flag is an option of the plugins' upgrades: --drop-name-columns -> drop_name_columns.
      const pluginOptions = Object.fromEntries(
        Object.entries(args)
          .filter(([k]) => k !== '_' && !UPGRADE_CLI_FLAGS.has(k))
          .map(([k, v]) => [k.replace(/-/g, '_'), v])
      );
      const options = {
        ...pluginOptions,
        dry_run: args['dry-run'] === true,
        refresh: args['no-refresh'] !== true,
        ...(listArg(args.plugin) ? { plugins: listArg(args.plugin) } : {}),
        ...(args.failed === true ? { failed: true } : {}),
        ...(args.sql === true ? { sql: true } : {})
      };
      let result;
      const siteUrl = siteUrlArg(args);
      if (siteUrl) {
        result = await withSiteAdminKey(args, siteUrl, (key) => upgradeSite({ url: siteUrl, key, options }));
      } else {
        const worker = getPluginWorker(args);
        try {
          result = await worker.upgrade({ ...options, actor: { by: 'cli' }, ...(options.plugins || options.failed ? { trigger: 'cli' } : {}) });
        } finally {
          await worker.destroy();
        }
      }
      console.log(JSON.stringify(result, null, 2));
      if (result.ok === false) process.exitCode = 1;
      break;
    }
    case 'status': {
      let report;
      try {
        report = await runStatusCommand({ ...args, wrangler: args['no-wrangler'] !== true });
      } catch (e) {
        console.error(String(e.message || e));
        process.exitCode = 1;
        break;
      }
      console.log(args.json === true ? JSON.stringify(report, null, 2) : renderStatus(report));
      if (!report.ok || (args.strict === true && report.summary.warn > 0)) process.exitCode = 1;
      break;
    }
    case 'segment':
    case 'role': {
      if (command === 'role') console.error('e9core role is now e9core segment (--segment replaces --role).');
      await segmentCommand(args);
      break;
    }
    case 'superadmin': {
      superadminCommand(args);
      break;
    }
    case 'signin': {
      await signinCommand(args);
      break;
    }
    case 'link-token': {
      await linkTokenCommand(args);
      break;
    }
    case 'build-plugins': {
      const result = buildPlugins({
        cwd: process.cwd(),
        out: args.out && args.out !== true ? String(args.out) : undefined,
        plugins: listArg(args.plugins),
        packages: listArg(args.packages),
        check: args.check === true
      });
      const rel = path.relative(process.cwd(), result.out);
      if (args.check) console.log(`${rel} is current (${result.count} plugins).`);
      else console.log(`${result.changed ? 'Wrote' : 'Unchanged'} ${rel} (${result.count} plugins).`);
      break;
    }
    case 'catalog': {
      if (!(await catalogCommand(args))) process.exitCode = 1;
      break;
    }
    default:
      if (!command || args.help) console.log(SETUP_HELP);
      console.log(
        'Other commands: e9core <serve|setup-keys|create-api-key|segment|signin|link-token|sqlite-ddl|install|upgrade|status|build-plugins|catalog>'
      );
      console.log('Flags for setup: npx e9core setup --help');
      process.exit(command ? 1 : 0);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
