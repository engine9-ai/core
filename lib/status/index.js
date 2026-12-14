/*
  `e9core status`: does this database match the code that is deployed, and if
  not, what failed and what fixes it. Read-only.

  runStatus compares the database with the build's plugin registry:

    core      plugin, setting, and api_key tables; the core plugin row; the
              modified_at kept current (ON UPDATE, a trigger on SQLite
              and D1); the required plugins
    keys      the site keys the caller passes, by hash (never the key)
    upgrades  the upgrade window, then the upgrades plugins declare
              (lib/upgrades/declared.js): shouldUpgrade against the schema,
              and a dry run of each that applies. A schema-only copy
              (`upgrades: 'schema_only'`) stops at shouldUpgrade
    plugins   for every installed plugin row: its code is in the build, its
              schema diff, declared settings, inbound snapshot, dependencies,
              duplicate rows, the last install, whether the code changed since,
              and the plugin's own `status` hook

  The schema is read once (lib/sql/schemaSnapshot.js), so a Worker request
  stays inside its D1 query budget. Callers add what only they can see
  (Cloudflare account, secrets, the audit sink) as `checks`.

  Every check: { id, area, status: pass|warn|fail|skip, title, detail?, fix?,
  fix_web?, sql?, plugin?, data? }. `id` is stable; docs/status.md lists them.
  `fix` is a command. `fix_web` (with `webFixes`, which the site's own
  GET /admin/status sets) is the same fix for someone with no terminal: the
  deploy workflow in docs/no-command-line.md, or a file edited on GitHub.
  `sql` is statements the fix asks a person to run by hand.
*/
import { hashApiKey } from '../../auth/index.js';
import { createSchemaSnapshot } from '../sql/schemaSnapshot.js';
import { pluginRegistryFor, compileRegistryPlugin } from '../pluginRegistry.js';
import { packageNameOf } from '../pluginPaths.js';
import { normalizePluginSettings } from '../pluginSettings.js';
import { normalizeInboundSpec } from '../peoplePipeline/getInboundTransforms.js';
import { pluginDependencyFailures } from '../pluginDependencies.js';
import { CORE_PLUGIN_PATH } from '../corePluginSettings.js';
import { REQUIRED_PLUGINS } from '../requiredPlugins.js';
import { STANDARD_PLUGIN_DEFAULTS } from '../standardPluginDefaults.js';
import { getPluginUUID, parseJSONValue, resolvePluginInstallUnique, stableStringify } from '../utilities.js';
import { ROLE_NAMES, ROLES_PLUGIN_PATH, roleSegmentId } from '../../auth/roles.js';
import { lastInstallOf } from '../installLedger.js';
import { loginMode, LOGIN_PLUGIN_PATH } from '../../auth/logins.js';
import { schemaHash } from '../schemaHash.js';
import { isRefreshedByUpgrade, upgradeSources, upgradeAccount, upgradeContext, describeUpgrade } from '../upgrades/declared.js';
import { coreWindow, pluginWindow } from '../upgrades/window.js';
import { CORE_VERSION } from '../version.js';

const STATUSES = new Set(['pass', 'warn', 'fail', 'skip']);
const HOOK_TIMEOUT_MS = 5000;

function check(area, id, status, title, extra = {}) {
  return { id, area, status, title, ...extra };
}

async function selectRows(worker, sql, values) {
  const { data } = await worker.query(values ? { sql, values } : sql);
  return data || [];
}

async function withTimeout(promise, ms, what) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000}s`)), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------- handle */
/*
  internal/plans/account-handles.md: every id namespaced under an account
  (role segments, the roles/website plugins, e9console/e9workers/e9forms)
  is computed from worker.accountHandle, which defaults to worker.accountId
  when no handle has been set. A handle must never change once it has
  produced rows. handle.default reports (as a pass) a site running on one
  of core's generic fallbacks, which is then its permanent handle;
  handle.fingerprint warns when the configured account id/handle does not
  match the ids already in this database -- most likely an old
  E9_PLUGIN_ID, or a handle set to the wrong value.
*/
const ACCOUNT_FALLBACKS = new Set(['client', 'cloudflare', 'local', 'my-site']);

const FINGERPRINT_PLUGIN_PATHS = [
  { path: ROLES_PLUGIN_PATH, expected: (h) => getPluginUUID(h, ROLES_PLUGIN_PATH) },
  { path: 'website', expected: (h) => getPluginUUID(h, 'website') },
  { path: '@engine9/plugins/e9console', expected: (h) => getPluginUUID(`engine9.${h}`, '@engine9/plugins/e9console') },
  { path: '@engine9/plugins/e9workers', expected: (h) => getPluginUUID(`engine9.${h}`, '@engine9/plugins/e9workers') },
  { path: '@engine9/plugins/e9forms', expected: (h) => getPluginUUID(`engine9.${h}`, '@engine9/plugins/e9forms') }
];

// sitePluginId: the plugin id this site writes people under, when it is
// pinned rather than derived (the deprecated E9_PLUGIN_ID).
async function accountHandleChecks(worker, snapshot, rows, { sitePluginId } = {}) {
  const out = [];
  const accountId = worker.accountId;
  const accountHandle = worker.accountHandle;
  const handleIsSet = accountHandle !== accountId;

  // A pass, not a warn: a site already running on a fallback has produced
  // its ids from it, so the fallback is that site's permanent handle and
  // there is nothing for its developer to do.
  if (!handleIsSet && ACCOUNT_FALLBACKS.has(accountId)) {
    out.push(
      check('handle', 'handle.default', 'pass', `Account handle is core's "${accountId}" default`, {
        detail:
          `E9_ACCOUNT_ID was never set, so this site's ids are computed from "${accountId}". ` +
          'That is fine: it is this site\'s permanent handle. If E9_ACCOUNT_ID is set later, ' +
          `also set E9_ACCOUNT_HANDLE=${accountId} so the ids stay the same.`,
        data: { account_id: accountId, account_handle: accountHandle }
      })
    );
  }

  // Evidence that can only exist if these rows were created under a
  // particular handle: compare what config says against what the
  // database already holds.
  const mismatches = [];
  const matches = [];
  for (const { path, expected } of FINGERPRINT_PLUGIN_PATHS) {
    const row = rows.find((r) => r.path === path);
    if (!row) continue;
    const expectedId = path === 'website' && sitePluginId ? sitePluginId : expected(accountHandle);
    if (row.id === expectedId) matches.push(path);
    else mismatches.push({ path, found: row.id, expected: expectedId });
  }
  if (snapshot.hasTable('segment')) {
    const [adminRow] = await selectRows(worker, "select id from segment where remote_segment_id='role:admin'");
    if (adminRow) {
      // remote_segment_id is a fixed label (auth/roles.js), independent of
      // the account, so this is a stable row to key the comparison on.
      const expectedId = roleSegmentId(accountHandle, ROLE_NAMES.ADMIN);
      if (adminRow.id === expectedId) matches.push('segment:admin');
      else mismatches.push({ path: 'segment:admin', found: adminRow.id, expected: expectedId });
    }
  }

  if (mismatches.length) {
    out.push(
      check(
        'handle',
        'handle.fingerprint',
        'warn',
        `${mismatches.length} id${mismatches.length > 1 ? 's' : ''} in this database do not match account id "${accountId}"${
          handleIsSet ? ` / handle "${accountHandle}"` : ''
        }`,
        {
          detail:
            'These rows were created under a different account id or handle than this process is configured with. ' +
            'Every write under the current configuration goes to a different plugin or segment than the one already ' +
            'holding this account\'s data -- for example, admins stop matching the admin segment. Set accountHandle ' +
            '(E9_ACCOUNT_HANDLE) to whichever value made these rows; do not change the rows themselves.',
          data: { account_id: accountId, account_handle: accountHandle, mismatches }
        }
      )
    );
  } else if (matches.length) {
    out.push(
      check(
        'handle',
        'handle.fingerprint',
        'pass',
        `${matches.length} id${matches.length > 1 ? 's' : ''} in this database match account id "${accountId}"${
          handleIsSet ? ` / handle "${accountHandle}"` : ''
        }`,
        { data: { account_id: accountId, account_handle: accountHandle, matches } }
      )
    );
  }
  // No plugin or segment evidence either way (a new or very empty
  // account): nothing to report.

  return out;
}

/* ---------------------------------------------------------------- core */

async function coreChecks(worker, snapshot, rows, fixes) {
  const out = [];
  const missingTables = ['plugin', 'setting', 'api_key'].filter((t) => !snapshot.hasTable(t));
  out.push(
    missingTables.length
      ? check('core', 'core.tables', 'fail', `Missing core table${missingTables.length > 1 ? 's' : ''}: ${missingTables.join(', ')}`, {
          fix: fixes.upgrade,
          ...(missingTables.length === 3 ? { fix_web: WEB_FIXES.tables } : {})
        })
      : check('core', 'core.tables', 'pass', 'plugin, setting, and api_key tables exist')
  );
  const corePlugin = rows.find((r) => r.path === CORE_PLUGIN_PATH);
  out.push(
    corePlugin
      ? check('core', 'core.core_plugin', 'pass', `${CORE_PLUGIN_PATH} is installed`)
      : check('core', 'core.core_plugin', 'fail', `${CORE_PLUGIN_PATH} has no plugin row`, { fix: fixes.upgrade })
  );

  // Every dialect describes a kept-current modified_at as an ON UPDATE default
  // (SQLite and D1 keep it with a <table>_modified_at_auto_update trigger).
  const missingOnUpdate = [];
  for (const table of snapshot.tableNames()) {
    if (snapshot.tableType(table) !== 'table') continue;
    const { columns } = await snapshot.describe({ table });
    for (const c of columns) {
      if (c.name === 'modified_at' && !/on update/i.test(String(c.default_value ?? ''))) missingOnUpdate.push(table);
    }
  }
  out.push(
    missingOnUpdate.length
      ? check('core', 'core.triggers', 'warn', `modified_at is not kept current on ${missingOnUpdate.length} table${missingOnUpdate.length > 1 ? 's' : ''}`, {
          detail: `No ON UPDATE on modified_at (on SQLite and D1, the <table>_modified_at_auto_update trigger): ${missingOnUpdate.join(', ')}. An import that stopped partway can leave a table without it. The upgrade puts it back on api_key and @engine9/schemas tables; for another plugin's table, upgrade that plugin by name (--plugin <path>).`,
          fix: fixes.upgrade,
          data: { tables: missingOnUpdate }
        })
      : check('core', 'core.triggers', 'pass', 'Every modified_at column is kept current')
  );

  if (snapshot.hasTable('plugin')) {
    const installed = new Set(rows.map((r) => r.path));
    const missing = REQUIRED_PLUGINS.filter((p) => !installed.has(p));
    out.push(
      missing.length
        ? check('core', 'core.required_plugins', 'fail', `${missing.length} required plugin${missing.length > 1 ? 's' : ''} not installed`, {
            detail: `Every engine9 database has ${REQUIRED_PLUGINS.join(', ')}. Missing: ${missing.join(', ')}. e9core upgrade installs them.`,
            fix: fixes.upgrade,
            data: { missing }
          })
        : check('core', 'core.required_plugins', 'pass', 'The required plugins are installed')
    );
  }
  return out;
}

/* -------------------------------------------------------------- logins */

const STALE_DAYS = 90;

/*
  Sign-in (person_login, @engine9/schemas/login, auth/logins.js). Before the
  upgrade (loginMode 'legacy'), sign-in works as in earlier releases;
  login.table says so plainly. After it, a database without the plugin has
  no sign-in ('off'): that fails only when the site has sign-in set up
  (signIn, which the site passes), warns when someone holds a role and the
  caller cannot tell, and is silent on a data-only database.
*/
async function loginChecks(worker, snapshot, rows, fixes, signIn) {
  if (!snapshot.hasTable('person')) return [];
  if (!snapshot.hasTable('person_login')) {
    const mode = await loginMode(worker);
    if (mode === 'legacy') {
      if (signIn === false) return [];
      return [
        check('logins', 'login.table', 'fail', 'Sign-in is still using the old rules: run the upgrade', {
          detail:
            'This release keeps a list of who can sign in, and as which person (the person_login table, in the login plugin). The upgrade creates it and copies every admin\'s addresses into it, so admins keep signing in as before. Until then, sign-in works as it did, without the new protection.',
          fix: fixes.upgrade
        })
      ];
    }
    const fix = fixes.plugin(LOGIN_PLUGIN_PATH);
    const detail =
      'Sign-in needs the login plugin (@engine9/schemas/login, the person_login table: who can sign in, and as which person). Without it the site refuses every sign-in. Adding it copies every admin\'s addresses into it.';
    if (signIn === true) {
      return [check('logins', 'login.table', 'fail', 'Sign-in is set up, but the login plugin is not installed', { detail, fix })];
    }
    if (signIn === undefined && rows.some((r) => r.path === ROLES_PLUGIN_PATH)) {
      return [check('logins', 'login.table', 'warn', 'People hold roles, but this database has no sign-in', { detail, fix })];
    }
    return [];
  }
  const out = [check('logins', 'login.table', 'pass', 'Sign-in uses person_login')];
  if (!snapshot.hasTable('person_segment') || !snapshot.hasTable('segment')) return out;
  const holders = await selectRows(
    worker,
    `select distinct ps.person_id from person_segment ps
      join segment s on s.id=ps.segment_id
      join plugin p on p.id=s.plugin_id
      where p.path=? and s.join_min_level is null
        and not exists (select 1 from person_login l where l.person_id=ps.person_id and l.state='active')`,
    [ROLES_PLUGIN_PATH]
  );
  out.push(
    holders.length
      ? check('logins', 'login.review', 'warn', `${holders.length} role holder${holders.length > 1 ? 's have' : ' has'} no way to sign in`, {
          detail:
            'Each of these people holds a role but has no active login. Usually they sign in through Facebook or Microsoft without a confirmed email, or an address was shared by two role holders when the upgrade ran. e9core signin explain --person <id> shows each one; e9core signin link --email <address> --person <id> gives them a login.',
          fix: 'npx e9core signin list --person <id>, then e9core signin link',
          data: { person_ids: holders.map((r) => Number(r.person_id)) }
        })
      : check('logins', 'login.review', 'pass', 'Every role holder can sign in')
  );
  const cutoff = new Date(Date.now() - STALE_DAYS * 86400000).toISOString().slice(0, 19).replace('T', ' ');
  const stale = await selectRows(
    worker,
    `select distinct l.person_id from person_login l
      join person_segment ps on ps.person_id=l.person_id
      join segment s on s.id=ps.segment_id
      join plugin p on p.id=s.plugin_id
      where p.path=? and s.join_min_level is null and l.state='active'
        and coalesce(l.last_sign_in_at, l.created_at) < ?
        and not exists (select 1 from person_login r where r.person_id=l.person_id and r.state='active' and coalesce(r.last_sign_in_at, r.created_at) >= ?)`,
    [ROLES_PLUGIN_PATH, cutoff, cutoff]
  );
  out.push(
    stale.length
      ? check('logins', 'login.stale', 'warn', `${stale.length} role holder${stale.length > 1 ? 's have' : ' has'} not signed in for ${STALE_DAYS} days`, {
          detail: 'Check whether they still need access. Offboarding: e9core signin retire --person <id>, then remove the role.',
          fix: 'npx e9core signin retire --person <id> (only for people who left)',
          data: { person_ids: stale.map((r) => Number(r.person_id)) }
        })
      : check('logins', 'login.stale', 'pass', `Every role holder signed in within ${STALE_DAYS} days`)
  );
  return out;
}

/* ---------------------------------------------------------------- keys */

async function keyChecks(worker, snapshot, keys, fixes) {
  const out = [];
  const entries = Object.entries(keys || {}).filter(([, k]) => k && k.value);
  if (!entries.length) return out;
  if (!snapshot.hasTable('api_key')) {
    return entries.map(([name, k]) =>
      check('keys', `keys.${name}`, 'fail', `The ${name} key cannot be checked: there is no api_key table`, {
        detail: `From ${k.source}.`,
        fix: fixes.keys
      })
    );
  }
  for (const [name, k] of entries) {
    const hash = hashApiKey(k.value);
    const [row] = await selectRows(worker, 'select name, active, expires_at from api_key where key_hash=?', [hash]);
    const data = { source: k.source, key_hash: hash.slice(0, 12) };
    const active = row && (row.active === true || row.active === 1 || row.active === '1');
    const expired = row?.expires_at && new Date(row.expires_at) < new Date();
    if (!row) {
      out.push(
        check('keys', `keys.${name}`, 'fail', `The ${name} key (${k.source}) has no row in api_key`, {
          detail: `Every request with this key is refused with unauthorized: unknown_key. key_hash ${data.key_hash}.`,
          fix: fixes.keys,
          data
        })
      );
    } else if (!active || expired) {
      out.push(
        check('keys', `keys.${name}`, 'fail', `The ${name} key (${k.source}) is ${expired ? 'expired' : 'turned off'} in api_key`, {
          detail: `Row "${row.name}". Requests with this key are refused with unauthorized: ${expired ? 'expired_key' : 'inactive_key'}.`,
          fix: `Use the current key, or rotate: ${fixes.keys} --rotate`,
          data
        })
      );
    } else {
      out.push(check('keys', `keys.${name}`, 'pass', `The ${name} key (${k.source}) is active ("${row.name}")`, { data }));
    }
  }
  return out;
}

/* ------------------------------------------------------------ upgrades */

const kebab = (name) => String(name).replace(/_/g, '-');

function windowCheck(window, fixes) {
  if (window.status === 'too_old') {
    return check('upgrades', 'upgrades.window', 'fail', 'This database is older than this release upgrades', {
      detail: window.reason,
      fix: window.fix,
      data: window
    });
  }
  if (window.status === 'unrecorded') {
    return check('upgrades', 'upgrades.window', 'warn', 'The plugins have no install records, so the database version is unknown', {
      detail: `They were last installed by @engine9/core ${window.last}. This release upgrades databases from ${window.from}, so it can upgrade this one; the upgrade records each install.`,
      fix: fixes.upgrade,
      data: window
    });
  }
  return check('upgrades', 'upgrades.window', 'pass', window.last ? `Last upgraded with @engine9/core ${window.last} (this release upgrades from ${window.from})` : 'No plugins to upgrade yet', { data: window });
}

/* The plugins whose upgrades status checks: the main package's, every installed plugin's, or the named ones. */
async function upgradeSourcePaths(registry, rows, only) {
  if (only) return [...only];
  const main = registry ? (await registry.paths()).filter(isRefreshedByUpgrade) : [];
  return [...new Set([...main, ...rows.map((r) => String(r.path || ''))])];
}

function upgradeCheck(entry, result, mode, fixes) {
  const id = `upgrade.${entry.id}`;
  const fix = isRefreshedByUpgrade(entry.plugin) ? fixes.upgrade : fixes.plugin(entry.plugin);
  const base = { plugin: entry.plugin, ...(entry.plugin_id ? { plugin_id: entry.plugin_id } : {}) };
  const optInFix = entry.opt_in ? fixes.optIn(fix, kebab(entry.opt_in)) : null;
  if (mode === 'schema_only') {
    if (entry.opt_in) return check('upgrades', id, 'skip', `${entry.id}: opt-in (${entry.opt_in}), may apply`, { ...base, detail: entry.description, fix: optInFix });
    return check('upgrades', id, 'warn', `${entry.id}: applies to this schema`, {
      ...base,
      detail: `${entry.description} The copy has no data rows, so the plan is not known.`,
      fix: `${fix} --dry-run`
    });
  }
  const data = result.plan?.length ? { plan: result.plan } : undefined;
  if (entry.opt_in && result.pending) return check('upgrades', id, 'skip', `${entry.id}: opt-in (${entry.opt_in}), not run`, { ...base, detail: entry.description, fix: optInFix, data });
  if (result.blocked) return check('upgrades', id, 'fail', `${entry.id}: blocked`, { ...base, detail: result.blocked, fix: 'Resolve the reason above, then run the upgrade', data });
  if (result.pending) return check('upgrades', id, 'warn', `${entry.id}: pending`, { ...base, detail: entry.description, fix, data });
  return check('upgrades', id, 'pass', `${entry.id}: current`, base);
}

/*
  shouldUpgrade (the schema) decides which upgrades apply; only those dry-run
  against the data. A schema-only copy (mode 'schema_only') stops at
  shouldUpgrade. Upgrades that do not apply fold into one check.
*/
async function upgradeChecks(worker, ctx, mode, fixes) {
  const { registry, snapshot, rows, only } = ctx;
  const out = [];
  if (!only) out.push(windowCheck(coreWindow(rows.filter((r) => isRefreshedByUpgrade(r.path))), fixes));
  let account;
  try {
    account = await upgradeAccount(worker);
  } catch (e) {
    out.push(check('upgrades', 'upgrades.account', 'fail', 'Could not read the account settings upgrades need', { detail: String(e.message || e) }));
    return out;
  }
  let checked = 0;
  for (const path of await upgradeSourcePaths(registry, rows, only)) {
    let sources;
    try {
      sources = await upgradeSources(worker, { rows, paths: [path] });
    } catch (e) {
      out.push(check('upgrades', 'upgrades.declaration', 'fail', `${path}: its upgrades cannot be read`, { plugin: path, detail: String(e.message || e) }));
      continue;
    }
    for (const source of sources) {
      // Outside its window: plugin.upgrade_window reports it, and its upgrades may no longer cover it.
      if (source.row && pluginWindow(source.row, source.compiled)?.status === 'too_old') continue;
      for (const upgrade of source.upgrades) {
        checked += 1;
        const entry = describeUpgrade(source, upgrade);
        const upgradeCtx = upgradeContext(worker, { snapshot, source, account, options: {} });
        try {
          if (!(await withTimeout(Promise.resolve(upgrade.shouldUpgrade(upgradeCtx)), HOOK_TIMEOUT_MS, `${path} ${upgrade.id} shouldUpgrade()`))) continue;
          const result = mode === 'schema_only' ? {} : (await upgrade.run({ ...upgradeCtx, dryRun: true })) || {};
          out.push(upgradeCheck(entry, result, mode, fixes));
        } catch (e) {
          out.push(check('upgrades', `upgrade.${upgrade.id}`, 'fail', `${upgrade.id}: the check failed`, { plugin: path, detail: String(e.message || e) }));
        }
      }
    }
  }
  if (!out.some((c) => c.id.startsWith('upgrade.'))) {
    out.push(check('upgrades', 'upgrades.none', 'pass', checked ? `No upgrades apply (${checked} checked)` : 'No plugin declares upgrades'));
  }
  return out;
}

/* ------------------------------------------------------------- plugins */

function describeDiff(tables, prefix) {
  const failures = [];
  const warnings = [];
  for (const t of tables) {
    const name = `${t.prefix === false ? '' : prefix}${t.name}`;
    const diffs = Array.isArray(t.differences) ? t.differences : [t.differences];
    if (diffs.includes('missing')) {
      failures.push(`table ${name} is missing`);
      continue;
    }
    for (const c of t.columns || []) {
      if (c.differences === 'new') failures.push(`${name}.${c.name} is missing`);
      else warnings.push(`${name}.${c.name} differs (${Object.keys(c.differences || {}).join(', ')})`);
    }
    for (const x of t.indexes || []) {
      const cols = Array.isArray(x.columns) ? x.columns.join(',') : x.columns;
      warnings.push(`${name} is missing ${x.primary ? 'its primary key' : x.unique ? 'unique index' : 'index'} (${cols})`);
    }  }
  return { failures, warnings };
}

/*
  A column whose type differs is not changed by an upgrade: a reinstall never
  changes a column's type. The statements that change it, for the person to
  read and run, or null when this database cannot show them.
*/
async function columnTypeSql(worker, tables, prefix) {
  const sql = [];
  for (const t of tables) {
    const changed = (t.columns || []).filter(
      (c) => c.differences && c.differences !== 'new' && ('column_type' in c.differences || 'auto_increment' in c.differences)
    );
    if (!changed.length) continue;
    const table = `${t.prefix === false ? '' : prefix}${t.name}`;
    const statements = await worker.changeColumnTypeStatements({ table, types: Object.fromEntries(changed.map((c) => [c.name, c])) });
    if (!statements) return null;
    sql.push(...statements);
  }
  return sql.length ? sql : null;
}

async function pluginHookChecks(worker, compiled, row, base) {
  if (typeof compiled?.status !== 'function') return [];
  try {
    const results = await withTimeout(
      Promise.resolve(compiled.status({ sqlWorker: worker, plugin: { id: row.id, path: row.path, tablePrefix: row.table_prefix ?? '' }, account: { id: worker.accountId, name: worker.accountName || worker.accountId } })),
      HOOK_TIMEOUT_MS,
      `${row.path} status()`
    );
    return (Array.isArray(results) ? results : [])
      .filter((r) => r && r.id)
      .map((r) =>
        check('plugins', `plugin.custom.${r.id}`, STATUSES.has(r.status) ? r.status : 'warn', String(r.title || r.id), {
          ...base,
          ...(r.detail ? { detail: String(r.detail) } : {}),
          ...(r.fix ? { fix: String(r.fix) } : {}),
          ...(r.data ? { data: r.data } : {})
        })
      );
  } catch (e) {
    return [check('plugins', 'plugin.custom.error', 'fail', `${row.path}: its status() hook failed`, { ...base, detail: String(e.message || e) })];
  }
}

async function onePluginChecks(worker, ctx, row) {
  const { registry, snapshot, settingsByPlugin, pathCounts, fixes } = ctx;
  const path = String(row.path || '');
  const base = { plugin: path, plugin_id: row.id };
  const out = [];
  const pluginFix = isRefreshedByUpgrade(path) ? fixes.upgrade : fixes.plugin(path);
  const prefix = row.table_prefix ?? '';

  let compiled = STANDARD_PLUGIN_DEFAULTS[path] || null;
  const inBuild = !compiled && registry ? await registry.has(path) : false;
  if (inBuild) {
    try {
      compiled = await compileRegistryPlugin(registry, path);
    } catch (e) {
      out.push(check('plugins', 'plugin.code_present', 'fail', `${path}: its code is in the build but does not load`, { ...base, detail: String(e.message || e), data: e?.code ? { code: e.code } : undefined }));
      return out;
    }
  }
  const isPackagePath = path.startsWith('@') || path.includes('/');
  // A row with no code in the build is not a problem: many plugin rows carry
  // only settings, a third-party tool, or the site's own attribution id. Core
  // checks what it can (the stored schema, the last install) and says nothing
  // about the missing code.
  if (compiled && isPackagePath) out.push(check('plugins', 'plugin.code_present', 'pass', `${path}: code is in the build`, base));

  const storedSchema = parseJSONValue(row.schema);
  const schema = (compiled?.schema && typeof compiled.schema === 'object' ? compiled.schema : null) || storedSchema;
  if (schema) {
    try {
      const { tables } = await worker.diff({ schema, prefix, snapshot });
      const { failures, warnings } = describeDiff(tables, prefix);
      if (failures.length) {
        const all = [...failures, ...warnings];
        out.push(check('plugins', 'plugin.schema', 'fail', `${path}: ${failures[0]}${all.length > 1 ? ` (and ${all.length - 1} more)` : ''}`, { ...base, ...(all.length > 1 ? { detail: all.join('; ') } : {}), fix: pluginFix, data: { tables } }));
      } else if (warnings.length) {
        const sql = await columnTypeSql(worker, tables, prefix);
        const fix = sql
          ? { fix: SQL_FIX, fix_web: SQL_FIX_WEB, sql }
          : { fix: pluginFix };
        out.push(check('plugins', 'plugin.schema', 'warn', `${path}: ${warnings.length} schema difference${warnings.length > 1 ? 's' : ''}`, { ...base, detail: warnings.join('; '), ...fix, data: { tables } }));
      } else {
        out.push(check('plugins', 'plugin.schema', 'pass', `${path}: tables match its schema`, base));
      }
    } catch (e) {
      out.push(check('plugins', 'plugin.schema', 'fail', `${path}: its schema could not be compared`, { ...base, detail: String(e.message || e) }));
    }
  }

  const settings = settingsByPlugin.get(row.id) || new Map();
  if (compiled) {
    const declared = normalizePluginSettings(compiled.settings).map((d) => d.name);
    const missing = declared.filter((n) => !settings.has(n));
    if (declared.length) {
      out.push(
        missing.length
          ? check('plugins', 'plugin.settings', 'warn', `${path}: ${missing.length} declared setting${missing.length > 1 ? 's have' : ' has'} no row`, { ...base, detail: missing.join(', '), fix: pluginFix })
          : check('plugins', 'plugin.settings', 'pass', `${path}: every declared setting has a row`, base)
      );
    }

    try {
      const expected = normalizeInboundSpec(compiled.metadata?.inbound, { path, transforms: compiled.transforms });
      const stored = parseJSONValue(row.transforms)?.inbound || null;
      if (expected || stored) {
        out.push(
          stableStringify(expected) === stableStringify(stored)
            ? check('plugins', 'plugin.inbound_snapshot', 'pass', `${path}: inbound snapshot matches the code`, base)
            : check('plugins', 'plugin.inbound_snapshot', 'warn', `${path}: the people pipeline uses an older inbound snapshot`, {
                ...base,
                detail: `Stored ${stableStringify(stored)}; the code declares ${stableStringify(expected)}.`,
                fix: pluginFix
              })
        );
      }
    } catch (e) {
      out.push(check('plugins', 'plugin.inbound_snapshot', 'fail', `${path}: metadata.inbound is invalid`, { ...base, detail: String(e.message || e) }));
    }

    const failures = await pluginDependencyFailures(worker, { dependencies: compiled.metadata?.dependencies });
    if (failures.length) {
      out.push(check('plugins', 'plugin.dependencies', 'fail', `${path}: unmet dependencies`, { ...base, detail: failures.join('; ') }));
    }

    const unique = resolvePluginInstallUnique({ path, metadata: compiled.metadata, unique: false, pluginConfiguration: compiled });
    if (unique && pathCounts.get(path) > 1 && !ctx.reportedDuplicates.has(path)) {
      ctx.reportedDuplicates.add(path);
      out.push(check('plugins', 'plugin.duplicates', 'warn', `${path}: ${pathCounts.get(path)} plugin rows for a plugin that installs once`, { ...base, detail: 'Install refuses until the extra rows are removed.' }));
    }
  }

  const last = lastInstallOf(row);
  if (last?.status === 'failed') {
    out.push(
      check('plugins', 'plugin.last_install', 'fail', `${path}: the last install failed${last.step ? ` at ${last.step}` : ''}`, {
        ...base,
        detail: `${last.at || ''} ${last.trigger ? `(${last.trigger}) ` : ''}${last.error || ''}`.trim(),
        fix: `${fixes.plugin(path)} (add --dry-run --sql to see the statements first)`,
        data: last
      })
    );
  } else if (last) {
    out.push(check('plugins', 'plugin.last_install', 'pass', `${path}: last installed ${last.at || ''}`.trim(), { ...base, data: last }));
  }

  if (last && compiled) {
    const nowHash = schemaHash(schema, prefix);
    const version = registry ? await registry.packageVersion(packageNameOf(path)).catch(() => null) : null;
    const reasons = [];
    if (last.schema_hash !== undefined && nowHash !== (last.schema_hash ?? null)) reasons.push('its schema changed');
    if (version && last.version && version !== last.version) reasons.push(`${packageNameOf(path)} is ${version}, installed from ${last.version}`);
    out.push(
      reasons.length
        ? check('plugins', 'plugin.code_changed', 'warn', `${path}: the deployed code changed since the last install`, {
            ...base,
            detail: `${reasons.join('; ')}.${isRefreshedByUpgrade(path) ? '' : ' e9core upgrade does not reinstall plugins outside @engine9/schemas; name it.'}`,
            fix: pluginFix
          })
        : check('plugins', 'plugin.code_changed', 'pass', `${path}: installed from the deployed code`, base)
    );
  }

  const window = compiled ? pluginWindow(row, compiled) : null;
  if (window?.status === 'too_old') {
    out.push(check('plugins', 'plugin.upgrade_window', 'fail', `${path}: older than this build upgrades`, { ...base, detail: window.reason, fix: window.fix, data: window }));
  } else if (window?.status === 'ok') {
    out.push(check('plugins', 'plugin.upgrade_window', 'pass', `${path}: installed from ${window.last}, upgrades from ${window.from}`, { ...base, data: window }));
  }

  out.push(...(await pluginHookChecks(worker, compiled, row, base)));
  return out;
}

/* ------------------------------------------------------------- report */

/*
  The deploy workflow (docs/no-command-line.md) runs `e9core setup --remote`
  and then `e9core upgrade --remote` on every push; run by hand, it takes a
  command, extra options, and "rotate".
*/
const RUN_BY_HAND = 'Run the deploy workflow by hand (GitHub: Actions, Deploy, Run workflow)';
const SQL_FIX =
  'No upgrade changes a column\'s type. Back up the database, save the SQL below as a file, and run it once: npx cf d1 query <database id> --sql="$(cat <file>)" (D1 with cf; wrangler: npx wrangler d1 execute <database> --remote --file <file>), sqlite3 <file.db> < <file> (SQLite), or mysql <database> < <file> (MySQL). Then run status again.';
const SQL_FIX_WEB =
  'No upgrade changes a column\'s type. In the Cloudflare dashboard (D1, this database, Console), run the SQL below once, then reload this page.';
const WEB_FIXES = {
  upgrade: 'Run the deploy workflow again (GitHub: Actions, Deploy, Run workflow). Its last step runs this upgrade.',
  plugin: (path) => `${RUN_BY_HAND} with options: --plugin ${path}`,
  optIn: (option) => `${RUN_BY_HAND} with options: --${option} --dry-run, read the result, then again with --${option}. Only once nothing reads what it removes.`,
  tables: 'Run the deploy workflow again: its setup step loads the engine9 tables into a database that has none.',
  keys: 'Run the deploy workflow again: its setup step stores the key rows it can. If this still fails, run it by hand with "rotate" checked (everyone signed in signs in again).'
};

function fixesFor(target = '--url <site>', keysFix = 'npx e9core setup-keys --remote') {
  // fix -> fix_web, for the checks that use one of these fixes.
  const web = new Map();
  const pair = (fix, webFix) => {
    web.set(fix, webFix);
    return fix;
  };
  return {
    upgrade: pair(`npx e9core upgrade ${target}`, WEB_FIXES.upgrade),
    plugin: (path) => pair(`npx e9core upgrade --plugin ${path} ${target}`, WEB_FIXES.plugin(path)),
    optIn: (fix, option) => pair(`${fix} --${option} (only once nothing reads what it removes; add --dry-run first)`, WEB_FIXES.optIn(option)),
    keys: pair(keysFix, WEB_FIXES.keys),
    web
  };
}

/** Totals and `ok` (no failures) for a list of checks. */
export function summarize(checks) {
  const summary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) summary[c.status] = (summary[c.status] || 0) + 1;
  return { ok: summary.fail === 0, summary };
}

/**
 * @param {object} worker a PluginWorker
 * @param {{
 *   upgrades?: 'dry_run' | 'schema_only',
 *   keys?: Record<string, { value: string, source: string }>,
 *   checks?: object[],
 *   source?: string,
 *   fixTarget?: string,
 *   keysFix?: string,
 *   webFixes?: boolean,
 *   plugins?: string[],
 *   signIn?: boolean
 * }} [options] `plugins` limits the plugin checks to those paths.
 * `signIn`: whether the site has sign-in set up (the site passes it; the
 * command line cannot tell and leaves it out).
 * `webFixes` adds `fix_web` to each check whose fix the deploy workflow can run.
 */
export async function runStatus(worker, options = {}) {
  const fixes = fixesFor(options.fixTarget, options.keysFix);
  const registry = pluginRegistryFor(worker);
  const snapshot = await createSchemaSnapshot(worker);
  const rows = snapshot.hasTable('plugin') ? await selectRows(worker, 'select * from plugin') : [];
  const checks = [...(options.checks || [])];
  if (options.handleChecks !== false) {
    checks.push(...(await accountHandleChecks(worker, snapshot, rows, { sitePluginId: options.sitePluginId })));
  }
  checks.push(...(await coreChecks(worker, snapshot, rows, fixes)));
  checks.push(...(await loginChecks(worker, snapshot, rows, fixes, options.signIn)));
  checks.push(...(await keyChecks(worker, snapshot, options.keys, fixes)));

  const settingsByPlugin = new Map();
  if (snapshot.hasTable('setting')) {
    for (const s of await selectRows(worker, 'select plugin_id, name, value from setting')) {
      if (!settingsByPlugin.has(s.plugin_id)) settingsByPlugin.set(s.plugin_id, new Map());
      settingsByPlugin.get(s.plugin_id).set(s.name, s.value);
    }
  }
  const pathCounts = new Map();
  for (const r of rows) pathCounts.set(r.path, (pathCounts.get(r.path) || 0) + 1);
  const only = options.plugins?.length ? new Set(options.plugins) : null;
  if (snapshot.hasTable('plugin') && snapshot.hasTable('setting')) {
    checks.push(...(await upgradeChecks(worker, { registry, snapshot, rows, only }, options.upgrades || 'dry_run', fixes)));
  }
  if (only) {
    for (const p of only) {
      if (pathCounts.has(p)) continue;
      // A plugin that only carries upgrades needs no row; its upgrades were checked above.
      if (registry && (await registry.has(p)) && (await upgradeSources(worker, { rows, paths: [p] }).catch(() => [])).some((s) => s.upgrades.length)) continue;
      checks.push(check('plugins', 'plugin.installed', 'fail', `${p} is not installed`, { plugin: p, fix: fixes.plugin(p) }));
    }
  }
  const ctx = { registry, snapshot, settingsByPlugin, pathCounts, fixes, reportedDuplicates: new Set() };
  const sorted = [...rows].sort((a, b) => String(a.path).localeCompare(String(b.path)));
  for (const row of sorted) {
    if (only && !only.has(row.path)) continue;
    checks.push(...(await onePluginChecks(worker, ctx, row)));
  }

  if (options.webFixes) {
    for (const c of checks) {
      if (c.fix && !c.fix_web && fixes.web.has(c.fix)) c.fix_web = fixes.web.get(c.fix);
    }
  } else {
    for (const c of checks) delete c.fix_web;
  }

  let schemasVersion = null;
  try {
    schemasVersion = (await registry?.packageVersion('@engine9/schemas')) || null;
  } catch {
    schemasVersion = null;
  }
  return {
    ...summarize(checks),
    generated_at: new Date().toISOString(),
    source: options.source || 'database',
    core_version: CORE_VERSION,
    schemas_version: schemasVersion,
    schema_read: snapshot.batched ? 'batched' : 'per_table',
    checks
  };
}
