/*
  Account upgrades: what an account needs after a new @engine9/core or
  @engine9/schemas is deployed. PluginWorker.upgrade runs this; `e9core
  upgrade --db`, `e9core upgrade --url` (POST /admin/upgrade inside the
  deployed site), the server's `e9 pluginworker upgrade`, and MCP `plugin`
  upgrade all call it.

  Core declares no upgrades. Plugins do (./declared.js, docs/plugin-upgrades.md).

  0. Window: a database last upgraded with a core older than
     CORE_UPGRADE_FROM is refused before anything runs (./window.js).
  1. Upgrades: the `upgrades` of every @engine9/schemas plugin in the build,
     in order (core plugin first). Each one's shouldUpgrade looks at the
     schema; only then does run() inspect the data and change it. An upgrade
     is safe to re-run after a partial run. A blocked upgrade throws; that
     stops its plugin's later upgrades, not the run: the other plugins'
     upgrades still run, the refresh (step 2) is skipped, and the result has
     ok: false.
     An upgrade with `optIn` (a step that removes something code may still
     read) runs only when that option is true; otherwise the run reports it
     as `opt_in` and changes nothing.
  2. Refresh: install any required plugin (lib/requiredPlugins.js) the
     database does not have, then reinstall every installed @engine9/schemas
     plugin from the deployed package. That adds new tables and columns and
     refreshes each plugin's inbound snapshot. The core plugin goes first
     (every install records itself on its plugin row), then the other
     required plugins, then plugins with an include list, so a plugin that
     now includes another installs it.

  Any other plugin's upgrades run when it is named (`plugins`, ./plugins.js).

  There is no ledger in the database: every run asks every upgrade again. A
  real run writes one `upgrade` (or `upgrade.plugins`) record to the audit log
  (worker.audit), with what it applied and who ran it (options.actor). Each
  install also records itself on its plugin row.
*/
import { bool } from '../utilities.js';
import { pluginRegistryFor } from '../pluginRegistry.js';
import { CORE_PLUGIN_PATH } from '../corePluginSettings.js';
import { REQUIRED_PLUGINS } from '../requiredPlugins.js';
import { API_KEY_SCHEMA } from '../../auth/index.js';
import { runPluginUpgrades } from './plugins.js';
import { applyUpgrades, isRefreshedByUpgrade, unusedOptions, upgradeSources } from './declared.js';
import { coreWindow } from './window.js';
import { auditUpgrade } from './audit.js';

export { isRefreshedByUpgrade };


async function schemasVersion(worker) {
  try {
    return (await pluginRegistryFor(worker)?.packageVersion('@engine9/schemas')) || null;
  } catch {
    return null;
  }
}

async function refreshSchemaPlugins(worker, rows, { dryRun, skip }) {
  const installedPaths = new Set(rows.map((row) => row.path));
  // A required plugin with no row is installed like one that has a row.
  const missingRequired = REQUIRED_PLUGINS.filter((path) => !installedPaths.has(path));
  const refreshable = [
    ...rows.filter((row) => isRefreshedByUpgrade(row.path) && !skip.has(row.path)),
    ...missingRequired.map((path) => ({ id: undefined, path }))
  ];
  // The core plugin first: its tables (plugin, setting) are where every other
  // install records itself. Then the other required plugins, in their order,
  // then plugins that include others, so their new includes install.
  const ranks = new Map();
  for (const row of refreshable) {
    if (ranks.has(row.path)) continue;
    const required = REQUIRED_PLUGINS.indexOf(row.path);
    if (required >= 0) ranks.set(row.path, required);
    else ranks.set(row.path, (await worker.loadPluginIncludes(row.path)).include.length ? REQUIRED_PLUGINS.length : REQUIRED_PLUGINS.length + 1);
  }
  refreshable.sort((a, b) => ranks.get(a.path) - ranks.get(b.path) || a.path.localeCompare(b.path));
  const skipped = [...skip];
  const required = missingRequired.length ? { required_missing: missingRequired } : {};
  if (dryRun) return { dry_run: true, plugins: [...new Set(refreshable.map((row) => row.path))], failed: [], ...required, ...(skipped.length ? { skipped } : {}) };
  const refreshed = new Set();
  const viaIncludes = new Set();
  const failed = [];
  if (missingRequired.length === REQUIRED_PLUGINS.length) {
    // A database with none of them is new: install them the way setup does
    // (the api_key table and the identifier store setting too).
    await worker.installRequiredPlugins({ trigger: 'upgrade' });
    REQUIRED_PLUGINS.forEach((path) => {
      viaIncludes.add(path);
      refreshed.add(path);
    });
  }
  for (const row of refreshable) {
    if (viaIncludes.has(row.path)) continue;
    try {
      const result = await worker.install({ id: row.id, path: row.path, trigger: 'upgrade' });
      refreshed.add(row.path);
      (result.included || []).forEach((p) => {
        viaIncludes.add(p);
        refreshed.add(p);
      });
    } catch (e) {
      failed.push({ path: row.path, id: row.id, error: String(e?.message || e), ...(e?.code ? { code: e.code } : {}) });
    }
  }
  // The api_key table is core's own; a database that never had it gets it here.
  await worker.deploy({ schema: API_KEY_SCHEMA });
  return { plugins: [...refreshed], failed, ...required, ...(skipped.length ? { skipped } : {}) };
}

/**
 * options: dry_run (report, change nothing), refresh (default true; false
 * skips the reinstall step), and the options plugins' upgrades declare
 * (opt-in switches such as drop_name_columns, and others such as
 * discard_names). plugins (paths) or failed run only those plugins instead
 * (./plugins.js), with sql for the statements. actor goes on the audit record.
 */
export async function runUpgrades(worker, options = {}) {
  if ((options.plugins != null && [].concat(options.plugins).length) || bool(options.failed, false)) {
    return runPluginUpgrades(worker, options);
  }
  const dryRun = bool(options.dryRun ?? options.dry_run, false);
  const refresh = bool(options.refresh, true);
  const version = await schemasVersion(worker);
  const rows = await worker.list({ fields: '*' });

  const window = coreWindow(rows.filter((row) => isRefreshedByUpgrade(row.path)));
  if (window.status === 'too_old') {
    return {
      ok: false,
      dry_run: dryRun,
      schemas_version: version,
      window,
      blocked: window.reason,
      upgrades: [],
      refresh: { skipped: true, plugins: [], failed: [] }
    };
  }

  const sources = await upgradeSources(worker, { rows });
  const { upgrades, held } = await applyUpgrades(worker, sources, { options, dryRun });
  // A real run with a blocked upgrade reinstalls nothing: a reinstall may
  // depend on the upgrade that stopped, in its own plugin or another one.
  const stopped = !dryRun && upgrades.some((u) => u.status === 'blocked' && !u.window);
  // Listed again: an upgrade may have installed a plugin.
  const refreshed = !refresh
    ? { skipped: true, plugins: [], failed: [] }
    : stopped
      ? { skipped: true, reason: 'an upgrade is blocked', plugins: [], failed: [] }
      : await refreshSchemaPlugins(worker, await worker.list(), { dryRun, skip: held });
  const ok = refreshed.failed.length === 0 && !upgrades.some((u) => u.status === 'blocked');
  const unused = unusedOptions(sources, options);
  if (!dryRun) {
    await auditUpgrade(
      worker,
      'upgrade',
      {
        upgrades: upgrades.filter((u) => u.status === 'applied').map((u) => ({ plugin: u.plugin, id: u.id })),
        blocked: upgrades.filter((u) => u.status === 'blocked').map((u) => ({ plugin: u.plugin, id: u.id })),
        refreshed: refreshed.plugins,
        failed: refreshed.failed.map((f) => f.path),
        schemas: version
      },
      options.actor
    );
  }
  return {
    ok,
    dry_run: dryRun,
    schemas_version: version,
    window,
    upgrades,
    refresh: refreshed,
    ...(unused.length ? { unused_options: unused } : {})
  };
}
