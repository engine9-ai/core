/*
  The segment_remote_load upgrade (@engine9/schemas/segment/upgrades.js) on
  SQLite: a database from before segment.load_counts / load_people, with
  rows in every retired build_type, is brought to the current values.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import PluginWorker from '../lib/PluginWorker.js';
import { getPluginUUID } from '../lib/utilities.js';
import { upgradeSegmentRemoteLoad } from '@engine9/schemas/segment/upgrades.js';

const SITE = getPluginUUID('engine9.test', 'remote-bot');

function newWorker() {
  return new PluginWorker({ accountId: 'test', auth: { database_connection: 'sqlite://:memory:' } });
}

/* A database whose segment table predates the two flags. */
async function legacySegments(worker) {
  await worker.installRequiredPlugins();
  await worker.query('alter table segment drop column load_counts');
  await worker.query('alter table segment drop column load_people');
  const rows = [
    ['remote people', 'remote', 'r1', null, null],
    ['remote counts', 'remote_count', 'r2', null, null],
    ['old definition', 'search', null, '{"and":[]}', null],
    ['old scheduled', 'scheduled_search', null, null, '@acme/x:segments:y'],
    ['imported remote', 'search', 'r3', null, null],
    ['empty search', 'search', null, null, null],
    ['blank definition', '', null, null, '@acme/x:segments:z'],
    ['blank', '', null, null, null],
    ['manual role', 'manual', null, null, null]
  ];
  for (const [name, buildType, remoteId, definition, definitionPath] of rows) {
    await worker.query({
      sql: `insert into segment (id, plugin_id, name, build_type, remote_segment_id, definition, definition_path)
            values (?, ?, ?, ?, ?, ?, ?)`,
      values: [crypto.randomUUID(), SITE, name, buildType, remoteId, definition, definitionPath]
    });
  }
}

async function segments(worker) {
  const { data } = await worker.query('select name, build_type, load_counts, load_people from segment order by name');
  return Object.fromEntries(
    data.map((r) => [r.name, [r.build_type, Number(r.load_counts), Number(r.load_people)]])
  );
}

const find = (result) => result.upgrades.find((u) => u.id === 'segment_remote_load');

test('segment_remote_load adds the flags and moves retired build_types', async () => {
  const worker = newWorker();
  try {
    await legacySegments(worker);

    const dry = find(await worker.upgrade({ dry_run: true, refresh: false }));
    assert.equal(dry.status, 'pending');
    assert.equal(dry.since, '1.17.0');
    assert.deepEqual(dry.moves, {
      remote_people: 1,
      remote_count: 1,
      search_definition: 1,
      scheduled_search: 1,
      search_remote: 1,
      search_list: 1,
      blank_definition: 1,
      blank_list: 1
    });
    const { columns } = await worker.describe({ table: 'segment' });
    assert.ok(!columns.some((c) => c.name === 'load_counts'), 'a dry run changes nothing');

    const done = find(await worker.upgrade({ refresh: false }));
    assert.equal(done.status, 'applied');
    assert.deepEqual(await segments(worker), {
      'blank definition': ['definition', 0, 0],
      blank: ['list', 0, 0],
      'empty search': ['list', 0, 0],
      'imported remote': ['remote', 0, 0],
      'manual role': ['manual', 0, 0],
      'old definition': ['definition', 0, 0],
      'old scheduled': ['scheduled_definition', 0, 0],
      'remote counts': ['remote', 1, 0],
      'remote people': ['remote', 0, 1]
    });

    const again = find(await worker.upgrade({ refresh: false }));
    assert.equal(again.status, 'current');
  } finally {
    await worker.destroy();
  }
});

test('segment_remote_load run finishes a partial run without giving moved remote_count rows load_people', async () => {
  const worker = newWorker();
  try {
    await legacySegments(worker);
    // A run that added the flags, flagged the remote rows, moved remote_count, then stopped.
    await worker.install({ path: '@engine9/schemas/segment', unique: true });
    await worker.query("update segment set load_people=1 where build_type='remote'");
    await worker.query("update segment set build_type='remote', load_counts=1 where build_type='remote_count'");

    // On SQLite the flags now exist, so shouldUpgrade is false; MySQL keeps
    // it true until the enum is narrowed. run itself picks up where it stopped.
    const result = await upgradeSegmentRemoteLoad({ sqlWorker: worker, dryRun: false });
    assert.equal(result.changed, true);
    assert.equal(result.moved.remote_count, undefined);
    assert.equal(result.moved.remote_people, undefined, 'only the run that adds the flags sets load_people');
    assert.equal(result.moved.search_remote, 1);
    const rows = await segments(worker);
    assert.deepEqual(rows['remote counts'], ['remote', 1, 0]);
    assert.deepEqual(rows['remote people'], ['remote', 0, 1]);
    assert.deepEqual(rows['imported remote'], ['remote', 0, 0]);

    const again = await upgradeSegmentRemoteLoad({ sqlWorker: worker, dryRun: true });
    assert.equal(again.pending, false);
  } finally {
    await worker.destroy();
  }
});

test('a current database does not need segment_remote_load', async () => {
  const worker = newWorker();
  try {
    await worker.installRequiredPlugins();
    const dry = find(await worker.upgrade({ dry_run: true, refresh: false }));
    assert.equal(dry.status, 'current');
  } finally {
    await worker.destroy();
  }
});

test('segment_remote_load on MySQL widens the enum, moves rows, then narrows it', async () => {
  const OLD = ['list', 'search', 'scheduled_search', 'remote_count', 'remote', 'manual'];
  const { upgrades } = await import('@engine9/schemas/segment/upgrades.js');
  const [upgrade] = upgrades;
  const steps = [];
  let values = OLD;
  let hasFlags = false;
  const columns = () => [
    { name: 'build_type', type: 'enum', values },
    ...(hasFlags ? [{ name: 'load_counts' }, { name: 'load_people' }] : [])
  ];
  const worker = {
    describe: async () => ({ columns: columns() }),
    install: async ({ path }) => {
      steps.push(`install ${path}`);
      hasFlags = true;
    },
    changeColumnType: async ({ column, type }) => {
      steps.push(`type ${column} ${type}`);
      values = type.match(/'([^']+)'/g).map((v) => v.slice(1, -1)).filter((v, i, a) => a.indexOf(v) === i);
    },
    query: async (sql) => {
      if (sql.startsWith('update')) steps.push(sql.replace(/\s+/g, ' '));
      // One row for each move; nothing left outside the current values.
      return { data: [{ n: sql.includes('not in') ? 0 : 1 }] };
    }
  };
  const snapshot = { hasTable: () => true, describe: worker.describe };

  assert.equal(await upgrade.shouldUpgrade({ snapshot }), true);
  const result = await upgrade.run({ sqlWorker: worker, dryRun: false });
  assert.equal(result.changed, true);
  assert.equal(steps[0], 'install @engine9/schemas/segment');
  assert.match(steps[1], /^type build_type enum\('list','definition','scheduled_definition','remote','manual','search','scheduled_search','remote_count'\) not null default 'list'$/);
  assert.equal(steps[2], "update segment set load_people=1 where build_type='remote'");
  assert.match(steps[3], /build_type='remote', load_counts=1 where build_type='remote_count'/);
  assert.equal(steps.at(-1), "type build_type enum('list','definition','scheduled_definition','remote','manual') not null default 'list'");
  assert.deepEqual(result.build_type_values, ['list', 'definition', 'scheduled_definition', 'remote', 'manual']);
  assert.equal(await upgrade.shouldUpgrade({ snapshot }), false, 'current once narrowed');
});
