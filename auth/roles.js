/*
  Privileged groups as segments.

  Every human is a person. A "user" is a person whose person_segment row puts
  them in a role segment. The role registry passed to createDelegateAuth
  (`roles: { [segmentId]: { name, scopes, requiredAuth } }`) decides what
  that membership allows. This module manages the membership itself:

    - ensureRoleSegment        create the segment row for a role (idempotent)
    - setMembershipPolicy      who may add/remove themselves or others
    - addPeopleToSegment       add people by email or person_id
    - removePeopleFromSegment  remove people by email or person_id
    - listSegmentMembers       who is in the segment, with sign-in hashes and any stored emails
    - personHasRole            one membership check

  The *Segment functions take any segment id; a role is just a segment
  the registry names.

  Email is the key, through the login table. Adding an email to a role
  segment (one the `roles` plugin made, or `login: true`) names a login:
  the address gets a `granted` row in person_login (auth/logins.js): on the
  person that address already signs in as, else on a new person, never on a
  record found by the address. Whoever signs in with that verified address holds the
  role. Before `e9core upgrade` creates person_login, on a database with no
  sign-in (no @engine9/schemas/login), and for any other segment, an email is
  found or created through the inbound pipeline. Without sign-in nobody
  signs in to use the role; turning sign-in on copies the role holders.

  Roles are account-scoped. Every role segment belongs to the account's
  `roles` plugin, rolesPluginId(accountId) = getPluginUUID(accountId, 'roles'),
  and roleSegmentId(accountId, name) = uuidv5(`role:<name>`, that plugin id).
  Any process that knows the account id can compute a role's segment id
  with no lookup, in core sites and on the engine9 server alike.

  The `accountId` argument here is the account's *handle*: the permanent
  string these ids are namespaced under (worker.accountHandle, which
  defaults to worker.accountId when no handle is configured). It must never
  change once a role segment exists -- a different value computes a
  different segment, and every member of it would silently lose the role.
  The account id a site or operator sees (worker.accountId) is allowed to
  change; functions here never read it on their own.

  `pluginId` in this module is the plugin people are created under when an
  email is new (the site plugin). It does not affect segment ids.
*/
import { v5 as uuidv5 } from 'uuid';
import { getPluginUUID } from '../lib/utilities.js';
import { STANDARD_ROLES } from './roleNames.js';
import { normalizeMembershipPolicy } from './segmentAccess.js';
import { isMissingTable, loginMode, loginTableReady, personForGrant, personForLoginEmail, loginRoleIdsForEmail } from './logins.js';

export { ROLE_NAMES, STANDARD_ROLES } from './roleNames.js';

/** `plugin.path` of the per-account plugin that owns role segments. */
export const ROLES_PLUGIN_PATH = 'roles';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return email && EMAIL_RE.test(email) ? email : '';
}

function emailList(emails) {
  const out = [];
  for (const raw of Array.isArray(emails) ? emails : []) {
    const email = normalizeEmail(raw);
    if (!email) throw new Error(`Not an email address: ${raw}`);
    if (!out.includes(email)) out.push(email);
  }
  return out;
}

function personIdList(personIds) {
  const out = [];
  for (const raw of Array.isArray(personIds) ? personIds : []) {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) throw new Error(`Not a person_id: ${raw}`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function requireWorker(worker, fn) {
  if (!worker || typeof worker.query !== 'function') {
    throw new Error(`${fn} requires a worker (PersonWorker or SQLWorker)`);
  }
}

function requireAccountId(accountId, worker, fn) {
  const id =
    typeof accountId === 'string' && accountId.trim()
      ? accountId.trim()
      : worker?.accountHandle ?? worker?.accountId;
  if (!id) throw new Error(`${fn} requires accountId`);
  return id;
}

/** Plugin id that owns every role segment in an account. */
export function rolesPluginId(accountId) {
  if (!accountId) throw new Error('rolesPluginId requires accountId');
  return getPluginUUID(accountId, ROLES_PLUGIN_PATH);
}

/** Deterministic segment id for a role name in an account. */
export function roleSegmentId(accountId, name) {
  const roleName = typeof name === 'string' ? name.trim() : '';
  if (!roleName) throw new Error('roleSegmentId requires a role name');
  return uuidv5(`role:${roleName}`, rolesPluginId(accountId));
}

/**
 * Role registry for createDelegateAuth / createApi without touching the
 * database: { [segmentId]: { name, scopes, requiredAuth } }. Ids are
 * roleSegmentId(accountId, name), so this matches what ensureRoleSegments
 * creates. Pass `roles: 'standard'` to createApi to use this.
 */
export function standardRoleRegistry(accountId, roles = STANDARD_ROLES) {
  if (!accountId) throw new Error('standardRoleRegistry requires accountId');
  const registry = {};
  for (const role of roles) {
    registry[roleSegmentId(accountId, role.name)] = {
      name: role.name,
      scopes: Array.isArray(role.scopes) ? [...role.scopes] : [],
      requiredAuth: role.requiredAuth && typeof role.requiredAuth === 'object' ? { ...role.requiredAuth } : {}
    };
  }
  return registry;
}

/** Segment id for a role name in a registry (or the id itself when already a key). */
export function roleIdByName(registry, nameOrId) {
  if (!registry || !nameOrId) return null;
  if (registry[nameOrId]) return nameOrId;
  const wanted = String(nameOrId).trim().toLowerCase();
  for (const [id, role] of Object.entries(registry)) {
    if (String(role?.name || '').trim().toLowerCase() === wanted) return id;
  }
  return null;
}

/** Create the account's `roles` plugin row if missing. Returns its id. */
export async function ensureRolesPlugin({ worker, accountId } = {}) {
  requireWorker(worker, 'ensureRolesPlugin');
  const account = requireAccountId(accountId, worker, 'ensureRolesPlugin');
  const id = rolesPluginId(account);
  const { data } = await worker.query({ sql: 'select id from plugin where id=?', values: [id] });
  if (!data[0]) {
    await worker.insertArray({
      table: 'plugin',
      array: [{ id, path: ROLES_PLUGIN_PATH, name: 'Roles', table_prefix: '' }]
    });
  }
  return id;
}

/**
 * Create the segment row for a role if it does not exist.
 * Returns { id, name, created }.
 */
/**
 * Set who may join, leave, and manage a segment (any segment, not only
 * roles). Admin-side call; the HTTP surface has no route for this.
 */
export async function setMembershipPolicy({ worker, segmentId, joinMinLevel, leaveMinLevel, managerRoleId } = {}) {
  requireWorker(worker, 'setMembershipPolicy');
  if (!segmentId) throw new Error('setMembershipPolicy requires segmentId');
  const stored = normalizeMembershipPolicy({ joinMinLevel, leaveMinLevel, managerRoleId });
  await worker.query({
    sql: 'update segment set join_min_level=?, leave_min_level=?, manager_role_id=? where id=?',
    values: [stored.join_min_level, stored.leave_min_level, stored.manager_role_id, segmentId]
  });
  return stored;
}

/**
 * Create the segment row for a role if it does not exist. `policy` (join,
 * leave, manager) is written only when the row is created; an existing
 * row keeps whatever an admin set. Use setMembershipPolicy to change it.
 * Returns { id, name, created }.
 */
export async function ensureRoleSegment({ worker, accountId, name, description, policy } = {}) {
  requireWorker(worker, 'ensureRoleSegment');
  const account = requireAccountId(accountId, worker, 'ensureRoleSegment');
  const roleName = typeof name === 'string' ? name.trim() : '';
  if (!roleName) throw new Error('ensureRoleSegment requires name');
  const segmentId = roleSegmentId(account, roleName);
  const stored = policy ? normalizeMembershipPolicy(policy) : normalizeMembershipPolicy({});
  const { data } = await worker.query({
    sql: 'select id, name from segment where id=?',
    values: [segmentId]
  });
  if (data[0]) return { id: segmentId, name: data[0].name, created: false };
  const pluginId = await ensureRolesPlugin({ worker, accountId: account });
  await worker.insertArray({
    table: 'segment',
    array: [
      {
        id: segmentId,
        plugin_id: pluginId,
        remote_segment_id: `role:${roleName}`,
        name: description ? `${roleName} (${description})` : roleName,
        category: 'role',
        build_type: 'manual',
        join_min_level: stored.join_min_level,
        leave_min_level: stored.leave_min_level,
        manager_role_id: stored.manager_role_id
      }
    ]
  });
  return { id: segmentId, name: roleName, created: true };
}

/**
 * Create segments for a list of role definitions and return the registry
 * shape createDelegateAuth expects: { [segmentId]: { name, scopes, requiredAuth } }.
 * Defaults to STANDARD_ROLES.
 */
function policyForRole(account, role) {
  return {
    joinMinLevel: role.joinMinLevel ?? null,
    leaveMinLevel: role.leaveMinLevel ?? null,
    managerRoleId: role.managerRole ? roleSegmentId(account, role.managerRole) : null
  };
}

/**
 * The standard role (STANDARD_ROLES) whose segment id this is in the account,
 * or null. Accepts the id or the role name.
 */
export function standardRoleFor(accountId, segmentIdOrName) {
  const value = typeof segmentIdOrName === 'string' ? segmentIdOrName.trim() : '';
  if (!accountId || !value) return null;
  const lower = value.toLowerCase();
  return STANDARD_ROLES.find((role) => role.name === lower || roleSegmentId(accountId, role.name) === value) || null;
}

/**
 * Create a standard role's segment row (and its manager role's) if missing,
 * with the role's standard policy. What `e9core segment add` and an admin
 * `POST /auth/segments` do before the first member is added.
 */
export async function ensureStandardRoleSegment({ worker, accountId, name } = {}) {
  const account = requireAccountId(accountId, worker, 'ensureStandardRoleSegment');
  const role = STANDARD_ROLES.find((r) => r.name === name);
  if (!role) throw new Error(`${name} is not a standard role`);
  if (role.managerRole) await ensureRoleSegment({ worker, accountId: account, name: role.managerRole });
  return ensureRoleSegment({ worker, accountId: account, name: role.name, policy: policyForRole(account, role) });
}

export async function ensureRoleSegments({ worker, accountId, roles = STANDARD_ROLES } = {}) {
  const account = requireAccountId(accountId, worker, 'ensureRoleSegments');
  for (const role of roles) {
    await ensureRoleSegment({
      worker,
      accountId: account,
      name: role.name,
      description: role.description,
      policy: policyForRole(account, role)
    });
  }
  return standardRoleRegistry(account, roles);
}

/** person_ids already known for these emails (no creation). Map of email → person_id. */
export async function lookupPersonIdsByEmail({ worker, emails } = {}) {
  requireWorker(worker, 'lookupPersonIdsByEmail');
  const list = emailList(emails);
  if (!list.length) return {};
  const { data } = await worker.query({
    sql: `select person_id, lower(email) as email from person_email where lower(email) in (${list.map(() => '?').join(',')})`,
    values: list
  });
  const found = {};
  for (const row of data) {
    if (!found[row.email]) found[row.email] = row.person_id;
  }
  return found;
}

/**
 * person_ids for emails, creating people through the inbound pipeline when
 * they do not exist. Map of email → person_id. `pluginId` is the plugin new
 * people are recorded under.
 */
export async function personIdsForEmails({
  worker,
  pluginId,
  emails,
  remoteInputId = 'roles',
  inputType = 'api',
  create = true
} = {}) {
  requireWorker(worker, 'personIdsForEmails');
  const list = emailList(emails);
  if (!list.length) return {};
  const known = await lookupPersonIdsByEmail({ worker, emails: list });
  const missing = list.filter((email) => !known[email]);
  if (!missing.length || !create) return known;
  if (!pluginId) throw new Error('personIdsForEmails requires pluginId to create people');
  if (typeof worker.processPeople !== 'function') {
    throw new Error('personIdsForEmails requires a PersonWorker to create people');
  }
  const summary = await worker.processPeople({
    pluginId,
    remoteInputId,
    inputType,
    batch: missing.map((email) => ({ email }))
  });
  missing.forEach((email, index) => {
    const personId = summary.personIds?.[index];
    if (personId) known[email] = personId;
  });
  const failed = missing.filter((email) => !known[email]);
  if (failed.length) throw new Error(`Could not create people for: ${failed.join(', ')}`);
  return known;
}

/* A role segment: made by the account's roles plugin. Membership of it is a grant to a login. */
async function isRoleSegment(worker, segmentId) {
  try {
    const { data } = await worker.query({
      sql: 'select p.path from segment s join plugin p on p.id=s.plugin_id where s.id=?',
      values: [segmentId]
    });
    return data[0]?.path === ROLES_PLUGIN_PATH;
  } catch {
    return false;
  }
}

async function resolveTargets({ worker, pluginId, emails, personIds, create, remoteInputId, login = false }) {
  const ids = personIdList(personIds);
  let byEmail;
  const notes = [];
  if (login && (await loginTableReady(worker))) {
    byEmail = {};
    for (const email of emailList(emails)) {
      if (create) {
        const grant = await personForGrant({ worker, pluginId, email, remoteInputId });
        byEmail[email] = grant.personId;
        if (grant.note) notes.push(grant.note);
      } else {
        // A removal: the person this address signs in as, else whoever dedupe files it under.
        const personId = (await personForLoginEmail(worker, email)) ?? (await lookupPersonIdsByEmail({ worker, emails: [email] }))[email];
        if (personId) byEmail[email] = personId;
      }
    }
  } else {
    byEmail = await personIdsForEmails({ worker, pluginId, emails, create, remoteInputId });
  }
  const resolved = new Set(ids);
  for (const id of Object.values(byEmail)) resolved.add(id);
  return { personIds: [...resolved].sort((a, b) => a - b), byEmail, notes };
}

/**
 * Add people to a segment (a role segment or any other). Emails not yet
 * known become people first (recorded under `pluginId`).
 * Returns { segmentId, personIds, byEmail, added }.
 */
export async function addPeopleToSegment({
  worker,
  pluginId,
  segmentId,
  emails = [],
  personIds = [],
  remoteInputId = 'roles',
  login
} = {}) {
  requireWorker(worker, 'addPeopleToSegment');
  if (!segmentId) throw new Error('addPeopleToSegment requires segmentId');
  // Only on a database with person_login, and only for a role segment, is membership a grant to a login.
  const asLogin = login ?? (emailList(emails).length > 0 && (await loginTableReady(worker)) && (await isRoleSegment(worker, segmentId)));
  const targets = await resolveTargets({ worker, pluginId, emails, personIds, create: true, remoteInputId, login: asLogin });
  if (!targets.personIds.length) throw new Error('addPeopleToSegment requires at least one email or person_id');
  const { data: existing } = await worker.query({
    sql: `select person_id from person_segment where segment_id=? and person_id in (${targets.personIds.map(() => '?').join(',')})`,
    values: [segmentId, ...targets.personIds]
  });
  const already = new Set(existing.map((row) => Number(row.person_id)));
  const added = targets.personIds.filter((id) => !already.has(id));
  if (added.length) {
    await worker.upsertArray({
      table: 'person_segment',
      array: added.map((person_id) => ({ person_id, segment_id: segmentId }))
    });
  }
  return { segmentId, personIds: targets.personIds, byEmail: targets.byEmail, added, ...(targets.notes.length ? { notes: targets.notes } : {}) };
}

/**
 * Remove people from a segment. Unknown emails are ignored (nothing to
 * remove). Returns { segmentId, personIds, removed }.
 */
export async function removePeopleFromSegment({ worker, segmentId, emails = [], personIds = [], login } = {}) {
  requireWorker(worker, 'removePeopleFromSegment');
  if (!segmentId) throw new Error('removePeopleFromSegment requires segmentId');
  // Only on a database with person_login, and only for a role segment, is membership a grant to a login.
  const asLogin = login ?? (emailList(emails).length > 0 && (await loginTableReady(worker)) && (await isRoleSegment(worker, segmentId)));
  const targets = await resolveTargets({ worker, emails, personIds, create: false, login: asLogin });
  if (!targets.personIds.length) return { segmentId, personIds: [], removed: [] };
  const { data: existing } = await worker.query({
    sql: `select person_id from person_segment where segment_id=? and person_id in (${targets.personIds.map(() => '?').join(',')})`,
    values: [segmentId, ...targets.personIds]
  });
  const removed = existing.map((row) => Number(row.person_id)).sort((a, b) => a - b);
  if (removed.length) {
    await worker.query({
      sql: `delete from person_segment where segment_id=? and person_id in (${removed.map(() => '?').join(',')})`,
      values: [segmentId, ...removed]
    });
  }
  return { segmentId, personIds: targets.personIds, removed };
}

/** Members of a segment: [{ person_id, emails: [] }]. */
export async function listSegmentMembers({ worker, segmentId } = {}) {
  requireWorker(worker, 'listSegmentMembers');
  if (!segmentId) throw new Error('listSegmentMembers requires segmentId');
  const { data } = await worker.query({
    sql: 'select person_id from person_segment where segment_id=? order by person_id',
    values: [segmentId]
  });
  const members = new Map();
  for (const row of data) {
    const id = Number(row.person_id);
    if (!members.has(id)) members.set(id, { person_id: id, emails: [], login_hashes: [] });
  }
  const ids = [...members.keys()];
  // Membership is person_segment alone. Addresses are extra and optional: a
  // PII-free account has no person_email, and an account before its sign-in
  // upgrade has no person_login.
  for (let i = 0; i < ids.length; i += 1000) {
    const chunk = ids.slice(i, i + 1000);
    const marks = chunk.map(() => '?').join(',');
    // The sign-in addresses (hashes) that admit the person: all a PII-free account keeps.
    try {
      const { data: logins } = await worker.query({
        sql: `select person_id, value_hash from person_login
          where type='email' and state<>'retired' and person_id in (${marks}) order by person_id, value_hash`,
        values: chunk
      });
      for (const row of logins) members.get(Number(row.person_id))?.login_hashes.push(row.value_hash);
    } catch (e) {
      if (!isMissingTable(e)) throw e;
    }
    // Addresses as data, when the account stores them.
    try {
      const { data: emails } = await worker.query({
        sql: `select person_id, email from person_email where person_id in (${marks}) order by person_id, preference_order, email`,
        values: chunk
      });
      for (const row of emails) {
        const member = members.get(Number(row.person_id));
        const email = normalizeEmail(row.email);
        if (member && email && !member.emails.includes(email)) member.emails.push(email);
      }
    } catch (e) {
      if (!isMissingTable(e)) throw e;
    }
  }
  return [...members.values()];
}

export async function personHasRole({ worker, personId, roleId } = {}) {
  requireWorker(worker, 'personHasRole');
  if (!personId || !roleId) return false;
  const { data } = await worker.query({
    sql: 'select person_id from person_segment where segment_id=? and person_id=? limit 1',
    values: [roleId, personId]
  });
  return data.length > 0;
}

/**
 * Role ids (segment ids) held by the login for this email, limited to
 * `roleIds`; used by hosts that only know an email (the engine9 server
 * checking an account database at login). With person_login: an active email
 * login only (it never reads person_email or dedupe); pass `subject` when
 * known. Before the upgrade: the person who owns the email. A database with
 * no @engine9/schemas/login after the upgrade has no sign-in: no roles.
 */
export async function rolesForEmail({ worker, email, roleIds, subject } = {}) {
  requireWorker(worker, 'rolesForEmail');
  const mail = normalizeEmail(email);
  const ids = Array.isArray(roleIds) ? roleIds.filter(Boolean) : [];
  if (!mail || !ids.length) return [];
  const mode = await loginMode(worker);
  if (mode === 'off') return [];
  if (mode === 'on') return loginRoleIdsForEmail({ worker, email: mail, subject, roleIds: ids });
  const { data } = await worker.query({
    sql: `select distinct ps.segment_id
      from person_email pe
      join person_segment ps on ps.person_id=pe.person_id
      where lower(pe.email)=? and ps.segment_id in (${ids.map(() => '?').join(',')})`,
    values: [mail, ...ids]
  });
  const found = new Set(data.map((row) => row.segment_id));
  return ids.filter((id) => found.has(id));
}

/** Role ids (segment ids) this person holds from the given registry keys. */
export async function rolesForPerson({ worker, personId, roleIds } = {}) {
  requireWorker(worker, 'rolesForPerson');
  const ids = Array.isArray(roleIds) ? roleIds.filter(Boolean) : [];
  if (!personId || !ids.length) return [];
  const { data } = await worker.query({
    sql: `select segment_id from person_segment where person_id=? and segment_id in (${ids.map(() => '?').join(',')})`,
    values: [personId, ...ids]
  });
  const found = new Set(data.map((row) => row.segment_id));
  return ids.filter((id) => found.has(id));
}

export default {
  ROLES_PLUGIN_PATH,
  normalizeEmail,
  rolesPluginId,
  roleSegmentId,
  standardRoleRegistry,
  roleIdByName,
  ensureRolesPlugin,
  ensureRoleSegment,
  ensureRoleSegments,
  ensureStandardRoleSegment,
  standardRoleFor,
  setMembershipPolicy,
  lookupPersonIdsByEmail,
  personIdsForEmails,
  addPeopleToSegment,
  removePeopleFromSegment,
  listSegmentMembers,
  personHasRole,
  rolesForEmail,
  rolesForPerson
};
