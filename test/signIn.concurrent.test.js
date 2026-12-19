/*
  Several sign-ins in progress in one browser (two tabs): each has its own
  cookie, so they finish in any order, and one that fails or is replayed
  leaves the others alone.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import PersonWorker from '../lib/PersonWorker.js';
import { createApi } from '../api/index.js';
import { createDelegateAuth, createSessionToken, LOGIN_REQUEST_TOKEN_TYPE } from '../auth/delegate.js';
import { getPluginUUID } from '../lib/utilities.js';
import { applyWebsitePlugins, ensurePluginRow } from './helpers/applySchemas.js';
import { cookieJar } from './helpers/cookieJar.js';

const DELEGATE_URL = 'https://delegate.network';
const HOST = 'site.example.com';
const SITE = `https://${HOST}`;
const SECRET = '0123456789abcdef'.repeat(4);
const unid = (name) => `${HOST}:${Buffer.from(name).toString('hex').padEnd(64, '0').slice(0, 64)}`;
const ORDERS = [
  [0, 1],
  [1, 0]
];

async function setup(t) {
  const worker = new PersonWorker({ accountId: 'concurrent', auth: { database_connection: 'sqlite://:memory:' } });
  t.after(() => worker.destroy());
  await applyWebsitePlugins(worker);
  const pluginId = getPluginUUID(worker.accountHandle, 'website');
  await ensurePluginRow(worker, { id: pluginId, path: 'website', name: 'Website' });
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k', alg: 'ES256', use: 'sig' };
  const sign = ({ nonce, name = 'ada' }) =>
    new SignJWT({ level: 2, nonce, auth: {}, fields: { email: `${name}@example.com`, email_verified: true } })
      .setProtectedHeader({ alg: 'ES256', kid: 'k', typ: 'JWT' })
      .setIssuer(DELEGATE_URL)
      .setAudience(HOST)
      .setSubject(unid(name))
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
  const delegateAuth = createDelegateAuth({
    worker, delegateUrl: DELEGATE_URL, sessionSecret: SECRET, pluginId, roles: 'standard', jwks: { keys: [jwk] }
  });
  const keyStore = { verify: async () => ({ valid: true, key: { id: 'k1', scopes: ['public'] } }) };
  const api = createApi({ worker, keyStore, delegateAuth, config: { pluginId, roles: 'standard' } });

  const jar = cookieJar();
  async function request(method, path, { body, origin = SITE } = {}) {
    const headers = { cookie: jar.header(), authorization: 'Bearer e9publickey_test' };
    if (method === 'POST') Object.assign(headers, { origin, 'content-type': 'application/json' });
    const res = await api.handleFetch(
      new Request(`${SITE}/api${path}`, { method, headers, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })
    );
    jar.store(res.headers.getSetCookie());
    return res;
  }
  async function start(returnTo) {
    const q = new URL((await request('GET', `/auth/start?returnTo=${returnTo}`)).headers.get('location')).searchParams;
    return { state: q.get('state'), nonce: q.get('nonce'), returnTo };
  }
  const begin = async () => (await request('POST', '/auth/begin')).json();
  const callback = async ({ state, nonce }) =>
    request('GET', `/auth/callback?${new URLSearchParams({ state, delegate_token: await sign({ nonce }) })}`);
  const login = async ({ state, nonce }, { name, origin } = {}) =>
    request('POST', '/auth/login', { origin, body: { state, delegate_token: await sign({ nonce, name }), cookie: true } });
  /** True when `res` signed the browser in. */
  const signedIn = (res) => res.headers.getSetCookie().some((c) => /^e9_session=[^;]/.test(c));
  return { delegateAuth, jar, sign, request, start, begin, callback, login, signedIn };
}

for (const order of ORDERS) {
  const label = order[0] === 0 ? 'first one first' : 'second one first';

  test(`redirect: two started, both finish (${label}); a replay fails`, async (t) => {
    const s = await setup(t);
    const started = [await s.start('/one'), await s.start('/two')];
    for (const i of order) {
      const res = await s.callback(started[i]);
      assert.equal(res.headers.get('location'), started[i].returnTo);
      assert.ok(s.signedIn(res));
    }
    assert.deepEqual(s.jar.names('e9_login'), []);
    for (const one of started) {
      const replay = await s.callback(one);
      assert.equal(replay.headers.get('location'), '/');
      assert.ok(!s.signedIn(replay));
    }
  });

  test(`begin and login: two started, both finish (${label}); a replay fails`, async (t) => {
    const s = await setup(t);
    const started = [await s.begin(), await s.begin()];
    for (const i of order) {
      const res = await s.login(started[i]);
      assert.equal(res.status, 200, await res.clone().text());
      assert.ok(s.signedIn(res));
    }
    assert.deepEqual(s.jar.names('e9_login'), []);
    for (const one of started) {
      const replay = await s.login(one);
      assert.equal(replay.status, 401);
      assert.equal((await replay.json()).reason, 'state_mismatch');
      assert.ok(!s.signedIn(replay));
    }
  });

  test(`add-address: two started, both finish (${label}); a replay fails`, async (t) => {
    const s = await setup(t);
    const { session } = await (await s.login(await s.begin())).json();
    const started = [
      { ...(await s.begin()), name: 'ada-home' },
      { ...(await s.begin()), name: 'ada-work' }
    ];
    const add = async ({ state, nonce, name }) =>
      s.request('POST', '/auth/add-address', { body: { state, delegate_token: await s.sign({ nonce, name }) } });
    for (const i of order) {
      const res = await add(started[i]);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal((await res.json()).person_id, session.personId);
    }
    assert.deepEqual(s.jar.names('e9_login'), []);
    for (const one of started) {
      const replay = await add(one);
      assert.equal(replay.status, 401);
      assert.equal((await replay.json()).reason, 'state_mismatch');
    }
  });
}

test('a return that matches no sign-in, or fails, clears no other sign-in', async (t) => {
  const s = await setup(t);
  const waiting = await s.start('/waiting');
  const name = `e9_login_${waiting.state}`;

  const strangers = [undefined, '', 'x', 'A'.repeat(22), 'x; Domain=example.com', 'a\r\nSet-Cookie: b=1'];
  for (const state of strangers) {
    const q = state === undefined ? {} : { state };
    for (const extra of [{}, { error: 'access_denied' }, { delegate_token: await s.sign({ nonce: waiting.nonce }) }]) {
      const res = await s.request('GET', `/auth/callback?${new URLSearchParams({ ...q, ...extra })}`);
      assert.equal(res.headers.get('location'), '/');
      assert.deepEqual(res.headers.getSetCookie(), []);
    }
    const body = { ...q, delegate_token: await s.sign({ nonce: waiting.nonce }), cookie: true };
    assert.equal((await s.request('POST', '/auth/login', { body })).status, 401);
    assert.equal((await s.request('POST', '/auth/login', { body, origin: 'https://evil.example' })).status, 403);
  }
  assert.ok(s.jar.has(name));

  // Declined, and a wrong nonce: each ends its own sign-in only.
  const declined = await s.start('/declined');
  const back = await s.request('GET', `/auth/callback?state=${declined.state}&error=access_denied`);
  assert.equal(back.headers.get('location'), '/declined?login_error=access_denied');
  const wrongNonce = await s.begin();
  assert.equal((await s.login({ ...wrongNonce, nonce: waiting.nonce })).status, 401);
  const wrongOrigin = await s.begin();
  assert.equal((await s.login(wrongOrigin, { origin: 'https://evil.example' })).status, 403);
  assert.deepEqual(s.jar.names('e9_login'), [name]);

  assert.ok(s.signedIn(await s.callback(waiting)));
});

test('sign-ins in progress are limited: the oldest is dropped, the newest 5 finish', async (t) => {
  const s = await setup(t);
  const started = [];
  for (let i = 0; i < 7; i += 1) started.push(i % 2 ? { ...(await s.begin()), popup: true } : await s.start(`/${i}`));
  assert.deepEqual(s.jar.names('e9_login'), started.slice(2).map(({ state }) => `e9_login_${state}`));
  for (const one of started) {
    const res = await (one.popup ? s.login(one) : s.callback(one));
    assert.equal(s.signedIn(res), started.indexOf(one) >= 2);
  }
});

test('long return paths do not grow the Cookie header without limit', async (t) => {
  const s = await setup(t);
  let last;
  for (let i = 0; i < 4; i += 1) {
    last = await s.start(`/${String(i).repeat(1900)}`);
    assert.ok(s.jar.header().length <= 4200, `${s.jar.header().length}`);
  }
  assert.ok(s.signedIn(await s.callback(last)), 'the newest always finishes');
});

test('cookies that are not sign-ins in progress: unreadable ones are dropped, others are left alone', async (t) => {
  const s = await setup(t);
  s.jar.set(`e9_login_${'B'.repeat(22)}`, 'junk');
  s.jar.set('e9_login_other', 'mine');
  s.jar.set('e9_loginx', 'mine');
  const { state } = await s.begin();
  assert.deepEqual(s.jar.names('e9_login'), ['e9_login_other', 'e9_loginx', `e9_login_${state}`]);
});

test('a sign-in started before the deploy (one e9_login cookie) finishes once, beside a new one', async (t) => {
  const s = await setup(t);
  const old = { state: 'C'.repeat(22), nonce: 'old-nonce' };
  const issue = () =>
    s.jar.set('e9_login', createSessionToken({ ...old, data: { next: '/old' } }, { secret: SECRET, ttlSeconds: 600, typ: LOGIN_REQUEST_TOKEN_TYPE }));
  issue();
  const fresh = await s.start('/fresh');
  assert.ok(s.signedIn(await s.callback(fresh)));
  assert.ok(s.jar.has('e9_login'), 'the new sign-in leaves it alone');
  const done = await s.callback(old);
  assert.equal(done.headers.get('location'), '/old');
  assert.ok(s.signedIn(done));
  assert.ok(!s.jar.has('e9_login'));
  assert.ok(!s.signedIn(await s.callback(old)), 'a replay fails');
  issue();
  assert.equal((await s.login(old)).status, 200, 'the popup flow too');
});

test('cookieName: two sign-ins under a site\'s own name, read and finished with the same option', async (t) => {
  const { delegateAuth, sign } = await setup(t);
  const jar = cookieJar();
  const cookieName = '__Host-acme';
  const options = { returnTo: `${SITE}/cb`, cookieName };
  const begin = (data) => {
    const started = delegateAuth.beginLogin({ ...options, data, cookie: jar.header() });
    jar.store(started.cookies);
    return started;
  };
  const started = [begin(1), begin(2)];
  assert.deepEqual(jar.names(), started.map(({ state }) => `__Host-acme_${state}`));
  const read = delegateAuth.readLoginRequest({ cookie: jar.header(), state: started[0].state, cookieName, secure: true });
  assert.equal(read.data, 1);
  assert.match(read.clearCookie, /; HttpOnly; Secure$/);
  assert.equal(delegateAuth.readLoginRequest({ cookie: jar.header(), state: started[0].state }), null, 'another name');
  for (const { state, nonce } of started) {
    const done = await delegateAuth.finishLogin(await sign({ nonce }), { ...options, state, cookie: jar.header(), secure: true });
    assert.ok(done.token);
    jar.store([done.clearCookie]);
  }
  assert.deepEqual(jar.names(), []);
});
