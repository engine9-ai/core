import { test } from 'node:test';
import assert from 'node:assert';
import PersonWorker from '../lib/PersonWorker.js';
import { applyWebsitePlugins } from './helpers/applySchemas.js';
import {
  ROLE_NAMES,
  addPeopleToSegment,
  ensureRoleSegment,
  listSegmentMembers,
  normalizeEmail,
  roleSegmentId,
  rolesForEmail,
  rolesPluginId
} from '../auth/roles.js';

// The recipe in docs/admin-provisioning.md, run against a database with no
// site plugin (an account that core never deployed, like a server account).
async function provisionAdmins({ worker, accountId, emails }) {
  await ensureRoleSegment({ worker, accountId, name: ROLE_NAMES.ADMIN, description: 'Administrative access to this account' });
  return addPeopleToSegment({
    worker,
    pluginId: rolesPluginId(accountId),
    segmentId: roleSegmentId(accountId, ROLE_NAMES.ADMIN),
    emails
  });
}

test('admin provisioning: creates the role, the people and the membership, and is safe to repeat', async () => {
  const accountId = 'acme';
  const worker = new PersonWorker({ accountId, auth: { database_connection: 'sqlite://:memory:' } });
  try {
    await applyWebsitePlugins(worker);
    const roleId = roleSegmentId(accountId, ROLE_NAMES.ADMIN);

    const listed = ['  Owner@Example.com ', 'sam@example.com', 'not an email', 'OWNER@example.com'];
    const emails = [...new Set(listed.map(normalizeEmail).filter(Boolean))];
    assert.deepEqual(emails, ['owner@example.com', 'sam@example.com'], 'invalid dropped, case and padding folded');
    await assert.rejects(provisionAdmins({ worker, accountId, emails: ['not an email'] }), /Not an email address/);

    const first = await provisionAdmins({ worker, accountId, emails });
    assert.equal(first.added.length, 2);
    assert.deepEqual(await rolesForEmail({ worker, email: 'owner@example.com', roleIds: [roleId] }), [roleId]);
    assert.deepEqual(await rolesForEmail({ worker, email: 'nobody@example.com', roleIds: [roleId] }), []);

    const again = await provisionAdmins({ worker, accountId, emails });
    assert.deepEqual(again.added, [], 'a second run changes nothing');
    assert.deepEqual(again.personIds, first.personIds, 'and resolves the same people');

    const members = await listSegmentMembers({ worker, segmentId: roleId });
    assert.deepEqual(members.flatMap((m) => m.emails).sort(), ['owner@example.com', 'sam@example.com']);
  } finally {
    await worker.destroy();
  }
});

test('admin provisioning: a new address is Subscribed; one on file keeps its status; a worker that cannot file people leaves none', async () => {
  const accountId = 'acme';
  const worker = new PersonWorker({ accountId, auth: { database_connection: 'sqlite://:memory:' } });
  try {
    await applyWebsitePlugins(worker);
    await ensureRoleSegment({ worker, accountId, name: ROLE_NAMES.ADMIN });
    const people = [
      { email: 'left@example.com', subscription_status: 'Unsubscribed' },
      { email: 'reader@example.com', subscription_status: 'Subscribed' }
    ];
    await worker.processPeople({ pluginId: rolesPluginId(accountId), remoteInputId: 'crm', inputType: 'api', batch: people });

    const { byEmail } = await provisionAdmins({ worker, accountId, emails: ['new@example.com', 'left@example.com', 'reader@example.com'] });
    const statuses = async (email) =>
      (await worker.query({ sql: 'select person_id, subscription_status from person_email where email=?', values: [email] })).data;
    assert.deepEqual((await statuses('new@example.com')).map((r) => r.subscription_status), ['Subscribed']);
    assert.deepEqual((await statuses('left@example.com')).map((r) => r.subscription_status), ['Unsubscribed', 'Unsubscribed']);
    assert.deepEqual((await statuses('reader@example.com')).map((r) => r.subscription_status), ['Subscribed', 'Subscribed']);
    assert.ok((await statuses('left@example.com')).some((r) => Number(r.person_id) === byEmail['left@example.com']));

    const count = async () => Number((await worker.query('select count(*) as c from person')).data[0].c);
    const before = await count();
    const noPipeline = Object.assign(Object.create(worker), { processPeople: undefined });
    await assert.rejects(provisionAdmins({ worker: noPipeline, accountId, emails: ['other@example.com'] }), /requires a PersonWorker/);
    assert.equal(await count(), before);
  } finally {
    await worker.destroy();
  }
});
