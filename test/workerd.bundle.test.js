/*
  Bundle the Worker entry the way workerd sees it: import.meta.url is missing,
  and Node-only packages are aliased. Importing the bundle must not throw.
  astro dev does not catch this — it renders in Node, where import.meta.url exists.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import esbuild from 'esbuild';
import { buildPlugins } from '../bin/buildPlugins.js';
import PersonWorker from '../lib/PersonWorker.js';
import { SqlApiKeyStore } from '../auth/index.js';
import { ensureRoleSegments, roleSegmentId } from '../auth/roles.js';
import { getPluginUUID } from '../lib/utilities.js';
import { applyContactEdition, ensurePluginRow } from './helpers/applySchemas.js';
import { makeLegacyPersonNames } from './helpers/legacyPersonNames.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const packageJson = require(path.join(root, 'package.json'));

const unavailableModule = path.join(root, 'cloudflare/unavailable-module.js');
/*
  Package-root aliases only. Subpaths (checkUnicode.js, langs/en.json) stay on
  the real packages. Keep in sync with cloudflare/README.md and wrangler.jsonc.example.
*/
const rootAliases = {
  '@engine9/input-tools': path.join(root, 'cloudflare/input-tools-shim.js'),
  knex: unavailableModule,
  mysql2: unavailableModule,
  'mysql2/promise': unavailableModule,
  'better-sqlite3': unavailableModule,
  // Resolved from where @engine9/schemas resolves it (a sibling checkout keeps its own node_modules).
  'i18n-iso-countries': createRequire(require.resolve('@engine9/schemas/package.json')).resolve(
    'i18n-iso-countries/index.js'
  )
};

function resolveSelf(specifier, aliases = {}) {
  if (aliases[specifier]) return aliases[specifier];
  if (specifier !== '@engine9/core' && !specifier.startsWith('@engine9/core/')) return null;
  const key = specifier === '@engine9/core' ? '.' : `.${specifier.slice('@engine9/core'.length)}`;
  const exp = packageJson.exports[key];
  if (!exp) return null;
  const target = typeof exp === 'string' ? exp : exp.workerd || exp.worker || exp.import || exp.default;
  if (typeof target !== 'string') return null;
  return path.join(root, target);
}

/** @param {Record<string, string>} aliases extra specifier → absolute file (e.g. the site plugin registry) */
const selfPackage = (aliases = {}) => ({
  name: 'self-package',
  setup(build) {
    build.onResolve({ filter: /^@engine9\/core(\/|$)/ }, (args) => {
      const resolved = resolveSelf(args.path, aliases);
      if (!resolved) return { errors: [{ text: `No export for ${args.path}` }] };
      return { path: resolved };
    });
    for (const [specifier, target] of Object.entries(rootAliases)) {
      const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      build.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({ path: target }));
    }
  }
});

async function bundleWorkerd(entry) {
  const dir = await mkdtemp(path.join(tmpdir(), 'e9-workerd-'));
  const outfile = path.join(dir, 'worker.cjs');
  const shared = {
    absWorkingDir: root,
    nodePaths: [path.join(root, 'node_modules')],
    bundle: true,
    /*
      CJS so Node can evaluate debug's require("tty") inside the bundle.
      workerd provides that builtin; esbuild's ESM shim does not. import.meta.url
      is still rewritten to undefined below, which is the Workers failure mode.
    */
    format: 'cjs',
    platform: 'node',
    target: 'es2022',
    outfile,
    splitting: false,
    logLevel: 'silent',
    conditions: ['workerd', 'worker', 'import', 'default'],
    plugins: [selfPackage(entry.aliases)],
    define: {
      'import.meta.url': 'undefined',
      'import.meta.dirname': 'undefined'
    }
  };
  const result = await esbuild.build(
    entry.contents
      ? {
          ...shared,
          stdin: {
            contents: entry.contents,
            resolveDir: root,
            sourcefile: entry.sourcefile || 'entry.js'
          }
        }
      : { ...shared, entryPoints: [entry] }
  );
  if (result.errors?.length) {
    await rm(dir, { recursive: true, force: true });
    throw new Error(result.errors.map((e) => e.text).join('\n'));
  }
  let source = await readFile(outfile, 'utf8');
  source = source.replaceAll('import.meta.url', 'undefined').replaceAll('import.meta.dirname', 'undefined');
  await writeFile(outfile, source);
  return { dir, href: pathToFileURL(outfile).href };
}

function exportOf(mod, name) {
  if (typeof mod[name] === 'function') return mod[name];
  if (mod.default && typeof mod.default[name] === 'function') return mod.default[name];
  return mod[name] || (mod.default && mod.default[name]);
}

test('Cloudflare worker entry evaluates with no import.meta.url', async () => {
  const built = await bundleWorkerd(path.join(root, 'cloudflare/worker.js'));
  try {
    const mod = await import(built.href);
    const fetch = exportOf(mod, 'fetch') || mod.default?.default?.fetch || mod.default?.fetch;
    assert.equal(typeof fetch, 'function');
    const db = {
      prepare() {
        const stmt = {
          bind() {
            return stmt;
          },
          async all() {
            return { results: [{ ok: 1 }] };
          }
        };
        return stmt;
      }
    };
    const response = await fetch(new Request('https://example.test/api/ok'), { DB: db });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  } finally {
    await rm(built.dir, { recursive: true, force: true });
  }
});

test('package entry evaluates with no import.meta.url', async () => {
  const built = await bundleWorkerd({
    contents: "export { createApi, PersonWorker } from '@engine9/core';\n",
    sourcefile: 'barrel-entry.js'
  });
  try {
    const mod = await import(built.href);
    assert.equal(typeof exportOf(mod, 'createApi'), 'function');
    assert.equal(typeof exportOf(mod, 'PersonWorker'), 'function');
  } finally {
    await rm(built.dir, { recursive: true, force: true });
  }
});

test('bundled plugin registry compiles plugins, transforms, and schemas with no filesystem', async () => {
  // What wrangler's build step produces for a site whose plugins are every schema plugin.
  const siteDir = await mkdtemp(path.join(tmpdir(), 'e9-site-registry-'));
  const registryFile = path.join(siteDir, 'engine9.plugins.js');
  buildPlugins({ cwd: root, packages: ['@engine9/schemas'], out: registryFile });
  const built = await bundleWorkerd({
    aliases: { '@engine9/core/plugins/site': registryFile },
    contents: `
      import PersonWorker from '@engine9/core/PersonWorker';
      import pluginEntries, { packageVersions } from '@engine9/core/plugins/site';
      import { createPluginRegistry, loadRegistrySchema } from '@engine9/core/pluginRegistry';
      export async function run() {
        const plugins = createPluginRegistry(pluginEntries, { packageVersions });
        const worker = new PersonWorker({ accountId: 't', d1: { prepare() { throw new Error('no db'); } }, plugins });
        const person = await worker.compilePlugin({ path: '@engine9/schemas/person' });
        const step = await worker.resolveTransform({ path: '@engine9/schemas/person_email:transforms:extractEmailHashes' });
        const schema = await loadRegistrySchema(plugins, '@engine9/schemas/person_email');
        const errors = {};
        try { await worker.compilePlugin({ path: '@engine9/plugins/e9email' }); } catch (e) { errors.notDeclared = e.code; }
        try { await worker.compilePlugin({ path: '@engine9/schemas/persn' }); } catch (e) { errors.notFound = e.message; }
        return {
          personPath: person.path,
          inbound: person.metadata?.inbound,
          transform: typeof step.transform,
          tables: schema.tables.map((t) => t.name),
          paths: await worker.listAvailable(),
          schemasVersion: await plugins.packageVersion('@engine9/schemas'),
          errors
        };
      }
    `,
    sourcefile: 'registry-entry.js'
  });
  try {
    const mod = await import(built.href);
    const out = await exportOf(mod, 'run')();
    assert.equal(out.personPath, '@engine9/schemas/person');
    assert.ok(out.inbound, 'person declares inbound steps');
    assert.equal(out.transform, 'function');
    assert.ok(out.tables.includes('person_email'));
    assert.ok(out.paths.includes('@engine9/schemas/event'));
    assert.ok(out.schemasVersion, 'baked packageVersions includes @engine9/schemas');
    assert.equal(out.errors.notDeclared, 'PLUGIN_PACKAGE_NOT_DECLARED');
    assert.match(out.errors.notFound, /compiled into this build.*nearby: @engine9\/schemas\/person/);
  } finally {
    await rm(built.dir, { recursive: true, force: true });
    await rm(siteDir, { recursive: true, force: true });
  }
});

/* A D1Database stand-in over a SQLite file: prepare / bind / all / run. */
function sqliteD1(file) {
  const db = new DatabaseSync(file);
  return {
    db,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...values) {
          args = values;
          return stmt;
        },
        async all() {
          return { results: db.prepare(sql).all(...args) };
        },
        async run() {
          const r = db.prepare(sql).run(...args);
          return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
        }
      };
      return stmt;
    }
  };
}

test('Cloudflare worker: POST /api/admin/upgrade moves person names on D1, then signups write person_name', async () => {
  const siteDir = await mkdtemp(path.join(tmpdir(), 'e9-site-upgrade-'));
  const registryFile = path.join(siteDir, 'engine9.plugins.js');
  const dbFile = path.join(siteDir, 'engine9.db');
  buildPlugins({ cwd: root, packages: ['@engine9/schemas'], out: registryFile });
  const accountId = 'cf-site';
  const pluginId = getPluginUUID(accountId, 'website');
  const setupWorker = new PersonWorker({ accountId, auth: { database_connection: `sqlite://${dbFile}` } });
  let adminKey;
  let publicKey;
  try {
    await makeLegacyPersonNames(setupWorker);
    await ensurePluginRow(setupWorker, { id: pluginId, path: 'website', name: 'Website' });
    // An admin from before person_login: the upgrade copies their address into it.
    await ensureRoleSegments({ worker: setupWorker, accountId });
    const [adminPid] = (await setupWorker.processPeople({ pluginId, remoteInputId: 'crm', inputType: 'api', batch: [{ email: 'boss@example.com' }] })).personIds;
    await setupWorker.upsertArray({ table: 'person_segment', array: [{ person_id: adminPid, segment_id: roleSegmentId(accountId, 'admin') }] });
    await setupWorker.drop({ table: 'person_login' });
    const keyStore = new SqlApiKeyStore({ worker: setupWorker });
    await keyStore.deploy();
    adminKey = (await keyStore.create({ name: 'admin', scopes: ['admin'] })).key;
    publicKey = (await keyStore.create({ name: 'public', scopes: ['public'] })).key;
  } finally {
    await setupWorker.destroy();
  }
  const built = await bundleWorkerd({
    aliases: { '@engine9/core/plugins/site': registryFile },
    contents: "export { default } from '@engine9/core/cloudflare/worker';\n",
    sourcefile: 'site-worker.js'
  });
  const d1 = sqliteD1(dbFile);
  try {
    const mod = await import(built.href);
    const fetch = mod.default?.fetch || mod.default?.default?.fetch;
    const env = { DB: d1, E9_ACCOUNT_ID: accountId };
    const call = (route, key, body) =>
      fetch(
        new Request(`https://www.example.test/api${route}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify(body)
        }),
        env
      );

    const before = await call('/people', publicKey, { people: [{ email: 'ada@example.com', given_name: 'Ada', family_name: 'Lovelace' }] });
    assert.equal(before.status, 200, await before.clone().text());
    assert.equal(d1.db.prepare('select given_name from person where given_name is not null').get().given_name, 'Ada', 'pre-upgrade signup still lands on person');

    const denied = await call('/admin/upgrade', publicKey, {});
    assert.equal(denied.status, 403);
    const upgraded = await call('/admin/upgrade', adminKey, {});
    const body = await upgraded.json();
    assert.equal(upgraded.status, 200, JSON.stringify(body));
    assert.equal(body.upgrades.find((u) => u.id === 'person_name').copied, 1);
    assert.equal(body.upgrades.find((u) => u.id === 'person_name_columns').status, 'opt_in');
    const logins = body.upgrades.find((u) => u.id === 'person_login');
    assert.equal(logins.status, 'applied', JSON.stringify(logins));
    assert.equal(logins.role_holders, 1);
    assert.deepEqual(
      d1.db.prepare("select type, how, state from person_login").all().map((r) => ({ ...r })),
      [{ type: 'email', how: 'backfill', state: 'active' }],
      'the admin keeps signing in on D1'
    );

    const columns = () => d1.db.prepare('pragma table_info(person)').all().map((c) => c.name);
    assert.ok(columns().includes('given_name'), 'the default upgrade keeps the person columns');
    const after = await call('/people', publicKey, { people: [{ email: 'grace@example.com', given_name: 'Grace', family_name: 'Hopper' }] });
    assert.equal(after.status, 200, await after.clone().text());
    const names = d1.db.prepare('select given_name, family_name from person_name order by person_id').all();
    assert.deepEqual(names.map((n) => ({ ...n })), [
      { given_name: 'Ada', family_name: 'Lovelace' },
      { given_name: 'Grace', family_name: 'Hopper' }
    ]);

    const dropped = await (await call('/admin/upgrade', adminKey, { drop_name_columns: true })).json();
    assert.deepEqual(dropped.upgrades.find((u) => u.id === 'person_name_columns').dropped, ['person.given_name', 'person.family_name']);
    assert.deepEqual(columns(), ['id', 'created_at', 'modified_at']);
  } finally {
    d1.db.close();
    await rm(built.dir, { recursive: true, force: true });
    await rm(siteDir, { recursive: true, force: true });
  }
});

test('Cloudflare worker: GET /api/admin/status, the plugin_history drop, and retire_stacks run on D1 inside the bundle', async () => {
  const siteDir = await mkdtemp(path.join(tmpdir(), 'e9-site-status-'));
  const registryFile = path.join(siteDir, 'engine9.plugins.js');
  const dbFile = path.join(siteDir, 'engine9.db');
  buildPlugins({ cwd: root, packages: ['@engine9/schemas'], out: registryFile });
  const accountId = 'cf-site';
  const setupWorker = new PersonWorker({ accountId, auth: { database_connection: `sqlite://${dbFile}` } });
  let adminKey;
  let publicKey;
  try {
    await applyContactEdition(setupWorker);
    await setupWorker.query('create table plugin_history (id char(36) primary key, plugin_id char(36), path varchar(255))');
    const keyStore = new SqlApiKeyStore({ worker: setupWorker });
    await keyStore.deploy();
    adminKey = (await keyStore.create({ name: 'site-admin', scopes: ['admin'] })).key;
    publicKey = (await keyStore.create({ name: 'site-public', scopes: ['public'] })).key;
  } finally {
    await setupWorker.destroy();
  }
  const built = await bundleWorkerd({
    aliases: { '@engine9/core/plugins/site': registryFile },
    contents: "export { default } from '@engine9/core/cloudflare/worker';\n",
    sourcefile: 'site-worker.js'
  });
  const d1 = sqliteD1(dbFile);
  const info = console.info;
  const audited = [];
  console.info = (line) => audited.push(line);
  try {
    const mod = await import(built.href);
    const fetch = mod.default?.fetch || mod.default?.default?.fetch;
    const env = { DB: d1, E9_ACCOUNT_ID: accountId, E9_ADMIN_API_KEY: adminKey, E9_PUBLIC_API_KEY: publicKey };
    const call = (method, route, body) =>
      fetch(
        new Request(`https://www.example.test/api${route}`, {
          method,
          headers: { authorization: `Bearer ${adminKey}`, ...(body ? { 'content-type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined
        }),
        env
      );
    const status = await (await call('GET', '/admin/status')).json();
    assert.equal(status.ok, true, JSON.stringify(status.checks.filter((c) => c.status === 'fail')));
    assert.equal(status.schema_read, 'batched');
    assert.equal(status.checks.find((c) => c.id === 'keys.public').status, 'pass');
    assert.equal(status.checks.find((c) => c.id === 'upgrade.plugin_history').status, 'skip');
    assert.equal(status.checks.find((c) => c.id === 'audit.configured').status, 'warn');

    d1.db.exec("update plugin set transforms=null where path='@engine9/schemas/person_email'");
    const stale = await (await call('GET', '/admin/status?plugin=@engine9/schemas/person_email')).json();
    assert.equal(stale.checks.find((c) => c.id === 'plugin.inbound_snapshot').status, 'warn');
    assert.equal(stale.checks.find((c) => c.id === 'plugin.inbound_snapshot').fix, 'npx e9core upgrade --url https://www.example.test');

    // The two no-key routes, with login on: the status page and the Login button.
    const withLogin = { ...env, SESSION_SECRET: '0123456789abcdef'.repeat(4) };
    const page = await fetch(new Request('https://www.example.test/api/admin/status', { headers: { accept: 'text/html' } }), withLogin);
    assert.equal(page.status, 302, await page.clone().text());
    assert.equal(page.headers.get('location'), '/api/auth/start?returnTo=%2Fapi%2Fadmin%2Fstatus');
    const button = await fetch(new Request('https://www.example.test/api/auth/login.js'), withLogin);
    assert.equal(button.status, 200);
    assert.match(button.headers.get('content-type'), /javascript/);
    assert.ok((await button.text()).includes(publicKey), 'the Worker serves the button with E9_PUBLIC_API_KEY');

    // A database from before editions: the contact edition's row under its old stacks/ path.
    d1.db.exec("update plugin set path='@engine9/schemas/stacks/standard', name='@engine9/schemas/stacks/standard' where path='@engine9/schemas/editions/contact'");
    const upgraded = await call('POST', '/admin/upgrade', { drop_plugin_history: true });
    const body = await upgraded.json();
    assert.equal(upgraded.status, 200, JSON.stringify(body));
    assert.deepEqual(body.upgrades.find((u) => u.id === 'plugin_history').dropped, ['plugin_history']);
    assert.deepEqual(body.upgrades.find((u) => u.id === 'retire_stacks').renamed, ['@engine9/schemas/editions/contact']);
    assert.ok(d1.db.prepare("select id from plugin where path='@engine9/schemas/editions/contact'").get());
    assert.ok(!d1.db.prepare("select id from plugin where path like '@engine9/schemas/stacks/%'").get());
    assert.ok(!d1.db.prepare("select name from sqlite_master where name='plugin_history'").get());

    // A hand-made install: api_key without its trigger, setting.id an integer.
    d1.db.exec(`drop trigger api_key_modified_at_auto_update;
      alter table setting rename to setting_old;
      create table setting (
        id integer not null primary key autoincrement,
        plugin_id char(36), name varchar(255), value text,
        created_at datetime not null default CURRENT_TIMESTAMP,
        modified_at datetime not null default CURRENT_TIMESTAMP
      );
      insert into setting (plugin_id, name, value) select plugin_id, name, value from setting_old;
      drop table setting_old;
      create unique index uidx_setting_plugin_id_name on setting (plugin_id, name);
      create trigger setting_modified_at_auto_update after update on setting for each row
        when NEW.modified_at is OLD.modified_at
        begin update setting set modified_at = CURRENT_TIMESTAMP where rowid = NEW.rowid; end;`);
    const handMade = await (await call('GET', '/admin/status')).json();
    assert.deepEqual(handMade.checks.find((c) => c.id === 'core.triggers').data.tables, ['api_key']);
    const settingSchema = handMade.checks.find((c) => c.id === 'plugin.schema' && c.plugin === '@engine9/schemas/plugin');
    assert.match(settingSchema.detail, /setting\.id differs/);
    assert.ok(settingSchema.sql.length, 'the warning carries the SQL');

    assert.equal((await call('POST', '/admin/upgrade', {})).status, 200);
    assert.ok(d1.db.prepare("select name from sqlite_master where name='api_key_modified_at_auto_update'").get(), 'the upgrade puts the api_key trigger back');
    assert.equal(d1.db.prepare('pragma table_info(setting)').all().find((c) => c.name === 'id').type, 'INTEGER', 'the upgrade leaves setting.id alone');

    d1.db.exec(settingSchema.sql.map((s) => `${s};`).join('\n'));
    const repaired = await (await call('GET', '/admin/status')).json();
    assert.equal(repaired.checks.find((c) => c.id === 'core.triggers').status, 'pass');
    assert.equal(repaired.checks.find((c) => c.id === 'plugin.schema' && c.plugin === '@engine9/schemas/plugin').status, 'pass');
    const records = audited.map((line) => JSON.parse(line)).filter((r) => r.engine9_audit);
    assert.ok(records.some((r) => r.action === 'upgrade'), 'with no AUDIT_BUCKET the upgrade is in the Worker log');
  } finally {
    console.info = info;
    d1.db.close();
    await rm(built.dir, { recursive: true, force: true });
    await rm(siteDir, { recursive: true, force: true });
  }
});

test('Cloudflare worker: POST /api/admin/upgrade runs segment_remote_load on D1 inside the bundle', async () => {
  const siteDir = await mkdtemp(path.join(tmpdir(), 'e9-site-segment-'));
  const registryFile = path.join(siteDir, 'engine9.plugins.js');
  const dbFile = path.join(siteDir, 'engine9.db');
  buildPlugins({ cwd: root, packages: ['@engine9/schemas'], out: registryFile });
  const accountId = 'cf-site';
  const site = getPluginUUID('engine9.test', 'remote-bot');
  const setupWorker = new PersonWorker({ accountId, auth: { database_connection: `sqlite://${dbFile}` } });
  let adminKey;
  try {
    await applyContactEdition(setupWorker);
    // A segment table from before load_counts / load_people.
    await setupWorker.query('alter table segment drop column load_counts');
    await setupWorker.query('alter table segment drop column load_people');
    const rows = [
      ['remote people', 'remote', 'r1', null],
      ['remote counts', 'remote_count', 'r2', null],
      ['old definition', 'search', null, '{"and":[]}'],
      ['imported remote', 'search', 'r3', null],
      ['blank', '', null, null]
    ];
    for (const [name, buildType, remoteId, definition] of rows) {
      await setupWorker.query({
        sql: 'insert into segment (id, plugin_id, name, build_type, remote_segment_id, definition) values (?, ?, ?, ?, ?, ?)',
        values: [crypto.randomUUID(), site, name, buildType, remoteId, definition]
      });
    }
    const keyStore = new SqlApiKeyStore({ worker: setupWorker });
    await keyStore.deploy();
    adminKey = (await keyStore.create({ name: 'site-admin', scopes: ['admin'] })).key;
  } finally {
    await setupWorker.destroy();
  }
  const built = await bundleWorkerd({
    aliases: { '@engine9/core/plugins/site': registryFile },
    contents: "export { default } from '@engine9/core/cloudflare/worker';\n",
    sourcefile: 'site-worker.js'
  });
  const d1 = sqliteD1(dbFile);
  const info = console.info;
  console.info = () => {};
  try {
    const mod = await import(built.href);
    const fetch = mod.default?.fetch || mod.default?.default?.fetch;
    const env = { DB: d1, E9_ACCOUNT_ID: accountId, E9_ADMIN_API_KEY: adminKey };
    const upgrade = async (body) => {
      const res = await fetch(
        new Request('https://www.example.test/api/admin/upgrade', {
          method: 'POST',
          headers: { authorization: `Bearer ${adminKey}`, 'content-type': 'application/json' },
          body: JSON.stringify(body)
        }),
        env
      );
      const json = await res.json();
      assert.equal(res.status, 200, JSON.stringify(json));
      return json.upgrades.find((u) => u.id === 'segment_remote_load');
    };

    const dry = await upgrade({ dry_run: true });
    assert.equal(dry.status, 'pending');
    assert.deepEqual(dry.moves, {
      remote_people: 1,
      remote_count: 1,
      search_definition: 1,
      scheduled_search: 0,
      search_remote: 1,
      search_list: 0,
      blank_definition: 0,
      blank_list: 1
    });

    assert.equal((await upgrade({})).status, 'applied');
    const segments = Object.fromEntries(
      d1.db
        .prepare('select name, build_type, load_counts, load_people from segment where plugin_id = ?')
        .all(site)
        .map((r) => [r.name, [r.build_type, Number(r.load_counts), Number(r.load_people)]])
    );
    assert.deepEqual(segments, {
      'remote people': ['remote', 0, 1],
      'remote counts': ['remote', 1, 0],
      'old definition': ['definition', 0, 0],
      'imported remote': ['remote', 0, 0],
      blank: ['list', 0, 0]
    });
    assert.equal((await upgrade({})).status, 'current');
  } finally {
    console.info = info;
    d1.db.close();
    await rm(built.dir, { recursive: true, force: true });
    await rm(siteDir, { recursive: true, force: true });
  }
});

test('Cloudflare worker: a site that pins the deprecated E9_PLUGIN_ID writes people under it', async () => {
  const siteDir = await mkdtemp(path.join(tmpdir(), 'e9-site-pinned-'));
  const registryFile = path.join(siteDir, 'engine9.plugins.js');
  const dbFile = path.join(siteDir, 'engine9.db');
  buildPlugins({ cwd: root, packages: ['@engine9/schemas'], out: registryFile });
  const accountId = 'cf-pinned';
  const pinned = '6e1f8877-0000-5000-8000-000000000002';
  assert.notEqual(pinned, getPluginUUID(accountId, 'website'));
  const setupWorker = new PersonWorker({ accountId, auth: { database_connection: `sqlite://${dbFile}` } });
  let publicKey;
  try {
    await applyContactEdition(setupWorker);
    await ensurePluginRow(setupWorker, { id: pinned, path: 'website', name: 'Website' });
    const keyStore = new SqlApiKeyStore({ worker: setupWorker });
    await keyStore.deploy();
    publicKey = (await keyStore.create({ name: 'public', scopes: ['public'] })).key;
  } finally {
    await setupWorker.destroy();
  }
  const built = await bundleWorkerd({
    aliases: { '@engine9/core/plugins/site': registryFile },
    contents: "export { default } from '@engine9/core/cloudflare/worker';\n",
    sourcefile: 'site-worker.js'
  });
  const d1 = sqliteD1(dbFile);
  try {
    const mod = await import(built.href);
    const fetch = mod.default?.fetch || mod.default?.default?.fetch;
    const res = await fetch(
      new Request('https://www.example.test/api/people', {
        method: 'POST',
        headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ people: [{ email: 'pinned@example.com' }] })
      }),
      { DB: d1, E9_ACCOUNT_ID: accountId, E9_PLUGIN_ID: pinned }
    );
    assert.equal(res.status, 200, await res.clone().text());
    const ids = d1.db.prepare('select distinct plugin_id from input').all().map((r) => r.plugin_id);
    assert.deepEqual(ids, [pinned]);
  } finally {
    d1.db.close();
    await rm(built.dir, { recursive: true, force: true });
    await rm(siteDir, { recursive: true, force: true });
  }
});
