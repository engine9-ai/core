/*
  The cf path (bin/cloudflareProject.js, bin/cfCli.js): which CLI a project
  uses, cloudflare.config.ts written and read back, and setup, setup-keys,
  the temporary key, and status run through `cf`.

  The fake cf below answers like cf 1.1.0 does (JSON on stdout, the boxed
  APIError on failure) and runs D1 SQL against two local SQLite files: one is
  "remote" D1, one is the local copy `cf d1 raw --local` uses. A stub
  "cf/config" package makes the generated cloudflare.config.ts importable.
*/
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  cfConfigSource,
  cfProject,
  clearCfConfigCache,
  cloudflareTool,
  wranglerBundlerConfigSource,
  wranglerDeprecationNote
} from '../bin/cloudflareProject.js';
import { chunkStatements, cfD1Load, cfSecretNames, normalizeD1Results } from '../bin/cfCli.js';
import { setup } from '../bin/setup.js';
import { withTemporaryAdminKey, TEMPORARY_KEY_NAME } from '../bin/temporaryKey.js';
import { runStatusCommand } from '../bin/status.js';
import { hashApiKey } from '../auth/index.js';

const DB_ID = '22222222-2222-4222-8222-222222222222';
const ACCOUNT = 'a'.repeat(32);

function project() {
  const cwd = mkdtempSync(path.join(tmpdir(), 'e9-cf-'));
  const stub = path.join(cwd, 'node_modules', 'cf');
  mkdirSync(stub, { recursive: true });
  writeFileSync(path.join(stub, 'package.json'), JSON.stringify({ name: 'cf', type: 'module', exports: { './config': './config.mjs' } }));
  writeFileSync(
    path.join(stub, 'config.mjs'),
    'export const defineConfig = (c) => c;\nexport const bindings = { text: (value) => ({ type: "text", value }), d1: (o) => ({ type: "d1", ...o }) };\n'
  );
  writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'site' }));
  clearCfConfigCache();
  return cwd;
}

/* Statements a request carries: plain selects come back one result each; anything else runs as a script. */
function runSql(file, sql) {
  const db = new DatabaseSync(file);
  try {
    const parts = sql.split(/;\s*/).map((s) => s.trim()).filter(Boolean);
    if (parts.every((s) => /^select\b/i.test(s))) return parts.map((s) => db.prepare(s).all());
    db.exec(sql);
    return [[]];
  } finally {
    db.close();
  }
}

function fakeCf(cwd, { accounts = [{ id: ACCOUNT, name: 'Acme' }], workerExists = false, loggedIn = true } = {}) {
  const remoteDb = path.join(cwd, 'remote-d1.db');
  const localDb = path.join(cwd, 'local-d1.db');
  const state = { databases: [], secrets: new Map(), workerExists, deploys: [] };
  const calls = [];
  const fail = (code, message) => {
    throw new Error(`APIError [${code}] ${message}`);
  };
  const run = (args, input) => {
    calls.push(args.join(' '));
    const [a, b, c] = args;
    const flag = (name) => args[args.indexOf(name) + 1];
    if (a === 'auth' && b === 'whoami') {
      return JSON.stringify(loggedIn ? { authenticated: true, email: 'dev@example.com', accounts } : { authenticated: false, error: 'Not logged in' });
    }
    if (a === 'd1' && b === 'list') return JSON.stringify(state.databases.filter((d) => d.name === flag('--name')));
    if (a === 'd1' && b === 'create') {
      const db = { uuid: DB_ID, name: flag('--name') };
      state.databases.push(db);
      return JSON.stringify(db);
    }
    if (a === 'd1' && b === 'get') return c === DB_ID ? JSON.stringify({ uuid: DB_ID }) : fail(7404, `The database ${c} could not be found`);
    if (a === 'd1' && (b === 'query' || b === 'raw')) {
      const sql = args.find((x) => x.startsWith('--sql=')).slice('--sql='.length);
      const local = args.includes('--local');
      const results = runSql(local ? localDb : remoteDb, sql);
      return JSON.stringify(
        results.map((rows) =>
          local
            ? { results: { columns: rows[0] ? Object.keys(rows[0]) : [], rows: rows.map((r) => Object.values(r)) }, success: true }
            : { results: rows, success: true }
        )
      );
    }
    if (a === 'workers' && b === 'secrets') {
      if (!state.workerExists) fail(10007, 'This Worker does not exist on your account.');
      if (c === 'list') return JSON.stringify([...state.secrets.keys()].map((name) => ({ name, type: 'secret_text' })));
      if (c === 'update') {
        state.secrets.set(flag('--name'), input);
        return '{}';
      }
    }
    if (a === 'deploy') {
      const file = args.includes('--secrets-file') ? flag('--secrets-file') : '';
      const secrets = file ? JSON.parse(readFileSync(file, 'utf8')) : {};
      state.deploys.push({ secrets, file });
      state.workerExists = true;
      for (const [name, value] of Object.entries(secrets)) state.secrets.set(name, value);
      return '';
    }
    throw new Error(`unexpected cf ${args.join(' ')}`);
  };
  return { run, calls, state, remoteDb, localDb };
}

describe('which Cloudflare CLI', () => {
  it('a new project gets cf; wrangler.jsonc keeps wrangler; cloudflare.config.ts wins', () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'e9-cf-tool-'));
    try {
      assert.equal(cloudflareTool(cwd, { env: {} }), 'cf');
      writeFileSync(path.join(cwd, 'wrangler.jsonc'), '{}');
      assert.equal(cloudflareTool(cwd, { env: {} }), 'wrangler');
      assert.match(wranglerDeprecationNote(cwd), /Deprecated: this project uses wrangler \(wrangler\.jsonc\).*\n.*npx cf migrate/);
      writeFileSync(path.join(cwd, 'cloudflare.config.ts'), 'export default {}\n');
      assert.equal(cloudflareTool(cwd, { env: {} }), 'cf', 'after cf migrate both files exist; cf is the one in use');
      assert.equal(cloudflareTool(cwd, { env: { E9_CLOUDFLARE_CLI: 'wrangler' } }), 'wrangler');
      assert.equal(cloudflareTool(cwd, { cli: 'wrangler', env: { E9_CLOUDFLARE_CLI: 'cf' } }), 'wrangler', '--cli wins');
      assert.throws(() => cloudflareTool(cwd, { cli: 'wrangle', env: {} }), /must be cf or wrangler/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('reads back the cloudflare.config.ts setup writes', () => {
    const cwd = project();
    try {
      writeFileSync(
        path.join(cwd, 'cloudflare.config.ts'),
        cfConfigSource({
          name: 'festival',
          main: 'node_modules/@engine9/core/cloudflare/worker.js',
          compatibilityDate: '2026-07-01',
          databaseName: 'engine9',
          databaseId: DB_ID,
          accountVar: 'festival',
          accountId: ACCOUNT,
          domain: 'www.example.com'
        })
      );
      const read = cfProject(cwd);
      assert.equal(read.tool, 'cf');
      assert.equal(read.workerName, 'festival');
      assert.equal(read.databaseName, 'engine9');
      assert.equal(read.databaseId, DB_ID);
      assert.equal(read.accountId, ACCOUNT);
      assert.deepEqual(read.vars, { E9_ACCOUNT_ID: 'festival' });
      assert.equal(read.url, 'https://www.example.com');
      assert.throws(() => cfProject(cwd, 'staging'), /--env staging names a wrangler environment/);
      const bundler = wranglerBundlerConfigSource({ alias: { knex: '@engine9/core/cloudflare/unavailable-module' }, buildCommand: 'npx e9core build-plugins' });
      assert.match(bundler, /"knex": "@engine9\/core\/cloudflare\/unavailable-module"/);
      assert.match(bundler, /command: "npx e9core build-plugins"/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('a config that is a function of the mode is read for production', () => {
    const cwd = project();
    try {
      writeFileSync(
        path.join(cwd, 'cloudflare.config.ts'),
        `export default ({ mode }: { mode: string }) => ({ worker: { name: \`site-\${mode}\`, env: { DB: { type: 'd1', name: 'engine9', id: '${DB_ID}' } } } });\n`
      );
      assert.equal(cfProject(cwd).workerName, 'site-production');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('cf D1 helpers', () => {
  it('chunks keep every statement whole, a trigger body included', () => {
    const trigger = 'create trigger "t_mod" after update on "t" for each row\nbegin\n  update "t" set modified_at = CURRENT_TIMESTAMP where rowid = NEW.rowid;\nend;';
    const statements = ['CREATE TABLE "t" (id integer);', trigger, ...Array.from({ length: 50 }, (_, i) => `INSERT INTO "t" (id) VALUES (${i});`)];
    const chunks = chunkStatements(statements, 200);
    assert.ok(chunks.length > 1);
    assert.equal(chunks.join('\n'), statements.join('\n'), 'nothing lost or reordered');
    assert.ok(chunks.some((chunk) => chunk.includes(trigger)), 'the trigger stays in one request');
    assert.deepEqual(chunkStatements(['select 1;', '  ', ''], 200), ['select 1;']);
  });

  it('local and remote answers come back as wrangler\'s --json shape', () => {
    assert.deepEqual(normalizeD1Results([{ results: [{ name: 'plugin' }], success: true }]), [{ results: [{ name: 'plugin' }] }]);
    assert.deepEqual(normalizeD1Results([{ results: { columns: ['name', 'n'], rows: [['plugin', 1]] } }]), [{ results: [{ name: 'plugin', n: 1 }] }]);
  });

  it('sends SQL as --sql=… so the dump header is not read as a flag', () => {
    const calls = [];
    const count = cfD1Load((args) => {
      calls.push(args);
      return '[]';
    }, DB_ID, ['-- generated by e9core setup', 'CREATE TABLE t (id integer);']);
    assert.equal(count, 1);
    assert.deepEqual(calls[0].slice(0, 3), ['d1', 'query', DB_ID]);
    assert.ok(calls[0][3].startsWith('--sql=-- generated'));
  });

  it('a Worker that was never deployed has no secrets; any other failure stops setup', () => {
    assert.deepEqual(cfSecretNames(() => { throw new Error('APIError [10007] This Worker does not exist on your account.'); }, 'site'), { exists: false, names: new Set() });
    assert.throws(() => cfSecretNames(() => { throw new Error('APIError [10000] Authentication error'); }, 'site'), /cannot tell which exist/);
  });
});

describe('setup with cf', () => {
  it('a new project: creates D1 through cf and writes cloudflare.config.ts and wrangler.config.ts', async () => {
    const cwd = project();
    const cf = fakeCf(cwd);
    try {
      const result = await setup({ cwd, name: 'festival', skipInstall: true, skipKeys: true, cfRun: cf.run });
      assert.equal(result.tool, 'cf');
      assert.equal(result.databaseId, DB_ID);
      assert.ok(cf.calls.includes('d1 create --name festival'), 'a new cf project\'s database is named after its Worker');
      const read = cfProject(cwd);
      assert.equal(read.databaseId, DB_ID);
      assert.equal(read.workerName, 'festival');
      assert.equal(read.accountId, ACCOUNT, 'the one account on the login is pinned');
      assert.equal(read.vars.E9_ACCOUNT_ID, 'festival');
      assert.equal(read.vars.E9_SUPERADMINS, '', 'read from the environment of the deploy; empty here');
      assert.match(readFileSync(path.join(cwd, 'cloudflare.config.ts'), 'utf8'), /E9_SUPERADMINS: bindings\.text\(process\.env\.E9_SUPERADMINS \?\? ""\)/);
      assert.match(readFileSync(path.join(cwd, 'wrangler.config.ts'), 'utf8'), /e9core build-plugins/);
      assert.equal(JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')).type, 'module');
      assert.ok(!existsSync(path.join(cwd, 'wrangler.jsonc')), 'no wrangler.jsonc on a cf project');
      assert.match(readFileSync(path.join(cwd, '.gitignore'), 'utf8'), /^\.cloudflare$/m);
      assert.doesNotMatch(result.notes.join('\n'), /Deprecated/);

      const again = await setup({ cwd, skipInstall: true, skipKeys: true, cfRun: cf.run });
      assert.equal(again.databaseId, DB_ID);
      assert.equal(cf.calls.filter((c) => c.startsWith('d1 create')).length, 1, 'a rerun uses the database in the config');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('"type": "commonjs" from npm init: switched on a new project, refused before any database is made when it has .js files', async () => {
    const cwd = project();
    const cf = fakeCf(cwd);
    try {
      writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'site', type: 'commonjs' }));
      mkdirSync(path.join(cwd, 'public'));
      writeFileSync(path.join(cwd, 'public', 'app.js'), '// a browser file: "type" does not touch it\n');
      const result = await setup({ cwd, skipInstall: true, skipKeys: true, cfRun: cf.run });
      assert.equal(JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')).type, 'module');
      assert.match(result.notes.join('\n'), /it was "commonjs"/);

      const other = project();
      const otherCf = fakeCf(other);
      try {
        writeFileSync(path.join(other, 'package.json'), JSON.stringify({ name: 'site', type: 'commonjs' }));
        mkdirSync(path.join(other, 'src'));
        writeFileSync(path.join(other, 'src', 'server.js'), "module.exports = require('x');\n");
        await assert.rejects(setup({ other, cwd: other, skipInstall: true, skipKeys: true, cfRun: otherCf.run }), /src\/server\.js[\s\S]*--cli wrangler/);
        assert.equal(JSON.parse(readFileSync(path.join(other, 'package.json'), 'utf8')).type, 'commonjs', 'left as it was');
        assert.ok(!otherCf.calls.some((c) => c.startsWith('d1 create')), 'no database made for a setup that stops');
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('a login with several accounts must say which one', async () => {
    const cwd = project();
    const cf = fakeCf(cwd, { accounts: [{ id: ACCOUNT, name: 'Acme' }, { id: 'b'.repeat(32), name: 'Other' }] });
    const saved = process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    try {
      await assert.rejects(setup({ cwd, skipInstall: true, skipKeys: true, cfRun: cf.run }), /can use 2 accounts[\s\S]*CLOUDFLARE_ACCOUNT_ID/);
      assert.ok(!cf.calls.some((c) => c.startsWith('d1 create')));
    } finally {
      if (saved !== undefined) process.env.CLOUDFLARE_ACCOUNT_ID = saved;
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('not logged in: says how to log in', async () => {
    const cwd = project();
    try {
      await assert.rejects(setup({ cwd, skipInstall: true, skipKeys: true, cfRun: fakeCf(cwd, { loggedIn: false }).run }), /npx cf auth login/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('--env is a wrangler idea', async () => {
    const cwd = project();
    try {
      await assert.rejects(setup({ cwd, remote: true, env: 'staging', cfRun: fakeCf(cwd).run }), /--env staging names a wrangler environment/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('--remote loads the schema with its triggers through /query, and the first deploy carries the secrets', async () => {
    const cwd = project();
    const cf = fakeCf(cwd);
    try {
      await setup({ cwd, name: 'festival', skipInstall: true, skipKeys: true, cfRun: cf.run });
      const result = await setup({ cwd, remote: true, cfRun: cf.run });
      const notes = result.notes.join('\n');
      assert.match(notes, /Loaded \d+ tables into production D1: .*\bapi_key\b.*\bplugin\b/);

      const remote = new DatabaseSync(cf.remoteDb);
      try {
        const triggers = remote.prepare("select name from sqlite_master where type = 'trigger'").all();
        assert.ok(triggers.length > 0, 'the modified_at triggers are loaded');
        const adminKey = readFileSync(path.join(cwd, '.env.production'), 'utf8').match(/E9_ADMIN_API_KEY=(\S+)/)[1];
        const row = remote.prepare('select name from api_key where key_hash = ?').get(hashApiKey(adminKey));
        assert.equal(row?.name, 'site-admin', 'production has its own admin key');
      } finally {
        remote.close();
      }
      assert.equal(cf.state.deploys.length, 1);
      const [deploy] = cf.state.deploys;
      assert.deepEqual(Object.keys(deploy.secrets).sort(), ['AGENT_CREDENTIALS_SECRET', 'E9_ADMIN_API_KEY', 'E9_PUBLIC_API_KEY', 'SESSION_SECRET']);
      assert.ok(!existsSync(deploy.file), 'the secrets file is deleted after the deploy');
      assert.ok(!deploy.file.startsWith(cwd), 'and never written inside the project');
      assert.ok(!cf.calls.some((c) => c.includes('secrets update')), 'a Worker that does not exist gets its secrets with the deploy');
      assert.ok(!cf.calls.some((c) => /E9_ADMIN_API_KEY=|e9key_/.test(c)), 'no secret value is ever in a command line');
      assert.match(notes, /not deployed yet: .*go up with its first deploy/);
      assert.match(notes, /Deployed the Worker\./);

      const rerun = await setup({ cwd, remote: true, cfRun: cf.run });
      assert.match(rerun.notes.join('\n'), /already has engine9 tables; loaded nothing/);
      assert.doesNotMatch(rerun.notes.join('\n'), /Saved .* Cloudflare secrets|go up with its first deploy/, 'the Worker has them all');
      assert.ok(!cf.calls.some((c) => c.includes('secrets update')), 'nothing is sent again');
      assert.equal(cf.state.deploys.at(-1).file, '', 'a rerun deploys without a secrets file');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('a secret for a deployed Worker goes in through cf workers secrets, on stdin', async () => {
    const cwd = project();
    const cf = fakeCf(cwd, { workerExists: true });
    try {
      await setup({ cwd, name: 'festival', skipInstall: true, skipKeys: true, cfRun: cf.run });
      await setup({ cwd, remote: true, deploy: false, cfRun: cf.run });
      const updates = cf.calls.filter((c) => c.startsWith('workers secrets update'));
      assert.ok(updates.some((c) => c === 'workers secrets update --worker festival --name SESSION_SECRET --type secret_text'));
      assert.match(cf.state.secrets.get('SESSION_SECRET'), /^[0-9a-f]{64}$/);
      assert.equal(cf.state.deploys.length, 0, '--no-deploy');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('--remote and status on a cf project', () => {
  async function deployedSite() {
    const cwd = project();
    const cf = fakeCf(cwd);
    await setup({ cwd, name: 'festival', domain: 'www.example.com', skipInstall: true, skipKeys: true, cfRun: cf.run });
    await setup({ cwd, remote: true, cfRun: cf.run });
    return { cwd, cf };
  }

  it('the temporary admin key is written and deleted through cf d1 query', async () => {
    const { cwd, cf } = await deployedSite();
    try {
      let seen = 0;
      await withTemporaryAdminKey({ cwd, cfRun: cf.run }, async (key) => {
        const db = new DatabaseSync(cf.remoteDb);
        try {
          seen = db.prepare('select count(*) as n from api_key where name = ? and key_hash = ?').get(TEMPORARY_KEY_NAME, hashApiKey(key)).n;
        } finally {
          db.close();
        }
      });
      assert.equal(seen, 1);
      const db = new DatabaseSync(cf.remoteDb);
      try {
        assert.equal(db.prepare('select count(*) as n from api_key where name = ?').get(TEMPORARY_KEY_NAME).n, 0, 'deleted afterwards');
      } finally {
        db.close();
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('status checks the cf login, the database, the secrets, and a copy of D1', async () => {
    const { cwd, cf } = await deployedSite();
    try {
      const report = await runStatusCommand({}, { cwd, cfRun: cf.run, exec: () => assert.fail('no wrangler on a cf project') });
      const byId = (id) => report.checks.find((c) => c.id === id);
      assert.deepEqual(report.sources, ['cf (D1 "festival")']);
      assert.equal(byId('account.logged_in').status, 'pass');
      assert.equal(byId('account.pinned').status, 'pass');
      assert.equal(byId('account.owns_database').status, 'pass');
      assert.equal(byId('secrets.E9_ADMIN_API_KEY').status, 'pass');
      assert.equal(byId('database.copy').status, 'pass', JSON.stringify(byId('database.copy')));
      assert.equal(byId('cloudflare.cli'), undefined, 'no deprecation notice on a cf project');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
