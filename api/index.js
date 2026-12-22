/*
  Engine9 client API.

  Framework-agnostic endpoint handlers deployable as a Cloudflare Worker
  (fetch handler), inside Express, or any other HTTP layer.  Endpoints:

    GET  /ok                    -- health check (no auth)
    POST /people                -- run records through the inbound person
                                   pipeline (same flow as server loadPeople)
                                   body: { people: [...], options?: {...} }
    POST /upsert/:table         -- table upsert using the shared upsert logic
                                   body: { rows: [...] }
    GET  /read/:name            -- read a configured table; optionally gated
                                   by person_segment membership
    GET  /auth/start            -- no API key. Redirect to Delegate (sign in with Google, one
                                   link, no script). ?returnTo=/path on this site, optional
                                   login_hint=<email>, prompt=select, reason=access_denied
                                   or different_account
                                   (implies prompt=select). Needs delegateAuth.
    GET  /auth/callback         -- no API key. Delegate's return: checks this browser started
                                   the sign-in, sets the Core Session cookie (e9_session),
                                   clears the login cookie, redirects to returnTo. A failure
                                   redirects there with ?login_error=<reason>.
    GET  /auth/login.js         -- no API key. The Delegate Login button as a script:
                                   <span data-e9-login-widget></span>
                                   <script src="/api/auth/login.js" defer></script>
                                   (@engine9/id loginWidget, session: 'cookie', the site's
                                   public key from E9_PUBLIC_API_KEY). Off with
                                   config.signIn.loginButton: false. auth/loginButton.js
    POST /auth/begin            -- start a popup sign-in bound to this browser: sets the
                                   signed e9_login cookie, returns { state, nonce } for the
                                   popup request (@engine9/id does this with session: 'cookie')
    POST /auth/login            -- exchange delegate_token (requires API key + delegateAuth).
                                   With { cookie: true, state }: the recommended browser
                                   login. Checks this browser began it (POST /auth/begin:
                                   state and nonce) and that it comes from this site's own
                                   pages (Origin), then sets the e9_session cookie and
                                   returns { session } with no token.
    GET  /auth/me               -- current User from session or Identity Token
    POST /auth/logout           -- { loggedOut, revoked }; revokes the Core Session when
                                   delegate.sessionRevocations is set. Cookie clear is the host's job
    POST /auth/role             -- change the caller's role (requires delegateAuth). A caller
                                   signed in by cookie gets the re-signed cookie, no token
                                   body: { role_id, person_id?, exclusive?, session_token? }
                                   Same membership rules as /auth/segments, then
                                   returns a re-signed session token.
    POST /auth/segments         -- add or remove people in segments
                                   body: { add?: [...], remove?: [...] }
                                   an entry is a segment id (yourself) or
                                   { segment_id, person_id | email } (someone else);
                                   segment_id may be a role name. With admin
                                   scope a missing standard role row (admin)
                                   is created first. See docs/segments.md.
    POST /admin/install         -- install one plugin, and the plugins it includes (admin scope)
                                   body: { path }  Same as PluginWorker.install / e9core install.
    POST /admin/upgrade         -- run the upgrades plugins declare (admin scope)
                                   body: { dry_run?, refresh?, plugins?, failed?, sql?,
                                           …the upgrades' own options (drop_name_columns) }
                                   Same as PluginWorker.upgrade / e9core upgrade.
    GET  /admin/status          -- read-only: does the database match the deployed
                                   code? (admin scope) ?plugin=<path>[,<path>]
                                   Same as PluginWorker.status / e9core status --url.
                                   Opened in a browser with no API key: the same
                                   report as a page, for a person signed in with
                                   the admin role (requireRole: person_segment or
                                   a superadmin, and the role's requiredAuth).
    GET  /admin/segments        -- every segment and its membership policy (admin scope)
    GET  /admin/segments/:id/members
                                -- members of a segment (id or role name, e.g. admin)
                                   with their emails (admin scope)
    POST /admin/erase           -- erase people from every person_id table (admin scope)
                                   body: { person_ids, dry_run?, keep? }
                                   Same as PersonWorker.erasePeople.

  Auth layers (see package README):
    1. API key (required on all routes except /ok, the sign-in
       navigations (/auth/start, /auth/callback, /auth/link), the Login
       button script, and the read-only status page)
    2. Role (role_id = segment UUID; scopes from role registry ∩ key scopes)
    3. Delegate credential level (session.auth + session.level; requiredAuth on roles)

  Identity: X-Engine9-Session (HMAC Core Session) and/or Authorization Bearer JWT
  (Identity Token; not e9key_/e9publickey_). person_id is always read from SQL.

  Usage:
    const api = createApi({
      worker,           // client PersonWorker
      keyStore,         // SqlApiKeyStore
      logger,           // data log: JsonlFileLogger | BatchLogger | NullLogger
      audit,            // audit log (schema, plugins, roles); default ConsoleLogger
      environment,      // the site's env (Worker env / process.env), read by GET /admin/status
      delegateAuth,     // optional createDelegateAuth() — enables /auth/*
      config: {
        pluginId,         // optional; default getPluginUUID(worker.accountHandle, 'website'),
                          // the plugin row `e9core setup` creates for the site
        defaultRemoteInputId: 'website',
        upsertTables: ['person_name', 'person_email', 'person_phone', 'person_address', 'person_segment'],
        roles: { '<segment-uuid>': { name: 'VIP', scopes: ['data:read'] } },
                          // or roles: 'standard' (auth/roleNames.js, ids from worker.accountHandle)
        superadmins: ['ops@example.com'],
                          // optional: verified emails (Level 3+) that act as this
                          // account's admin role. An array, or a function read on
                          // each request (@engine9/core/superadmins/node).
        reads: {
          content: { table: 'content', segmentId: null, columns: ['*'] }
        },
        linkIssuers: [{ name, publicKey }],
                          // optional: senders whose link tokens (options.linkToken
                          // on POST /people) file a one-click row on the email's
                          // recipient. auth/linkTokens.js; E9_LINK_ISSUERS
        signIn: {                  // optional: GET /auth/start and /auth/callback
          minLevel: 2,             // default 2, and never lower
          maxAge: 28800,           // optional: oldest Delegate sign-in accepted, in
                                   // seconds (Delegate's default is 8 hours)
          fields: ['email'],       // default ['email']
          brand: { name: 'My Site', color: '#7a1fa2' },
          loginProviders: ['google'],
          sessionCookie: 'e9_session',
          loginButton: { siteName: 'My Site' }   // GET /auth/login.js; false turns it off
        }
      }
    });
*/
import debug$0 from 'debug';
import { ConsoleLogger, NullLogger } from '../logging/index.js';
import {
  resolveAuthContext,
  hasScope as scopesAllow,
  ADMIN_SCOPE,
  PUBLIC_SCOPE
} from '../auth/policy.js';
import {
  createDelegateAuth,
  normalizeRoleRegistry,
  resolveDelegateLogin,
  isDelegateIdentityJwt,
  domainFromUrl,
  resolveRoleId,
  createDelegateLoginFailure,
  returnReason
} from '../auth/delegate.js';
import {
  loginTableReady,
  loginMode,
  LOGIN_PLUGIN_PATH,
  SIGN_IN_OFF_MESSAGE,
  forgetLoginTable,
  loginRow,
  loginsOfPerson,
  listLogins,
  explainLogin,
  linkLogin,
  lockLogin,
  unlockLogin,
  retireLogin
} from '../auth/logins.js';
import { canEditSegmentMembership, loadMembershipPolicies } from '../auth/segmentAccess.js';
import {
  addPeopleToSegment,
  removePeopleFromSegment,
  listSegmentMembers,
  roleIdByName,
  roleSegmentId,
  standardRoleFor,
  ensureStandardRoleSegment,
  STANDARD_ROLES
} from '../auth/roles.js';

export const DEFAULT_DELEGATE_URL = 'https://delegate.network';
import {
  DEFAULT_SESSION_COOKIE,
  clearSessionCookie,
  plausibleEmail,
  safeReturnPath,
  sessionCookie,
  sessionTokenFromCookie,
  withQueryParam,
  changeSignInUrl,
  loginStopPage,
  signInMinLevel,
  signInLinkPage,
  signInLinkProblemPage
} from '../auth/signIn.js';
import { parseOriginList } from './origins.js';
import { filterPublicRows, applyLinkToken, isSignInInput } from './publicRows.js';
import { parseLinkIssuers, verifyLinkToken } from '../auth/linkTokens.js';
import { extractApiKey, hashApiKey, isEngine9ApiKeyToken, signingSecretProblem, signingSecretMessage } from '../auth/index.js';
import { getPluginUUID } from '../lib/utilities.js';
import { quoteTable } from '../lib/sql/shared.js';
import { requireRole } from '../auth/gate.js';
import { isPageRequest } from '../auth/signIn.js';
import { loginButtonScript, loginButtonUnavailable } from '../auth/loginButton.js';
import { messagePage, renderStatusPage } from './statusPage.js';

/*
  Layer 1 failures. `kind: 'api_key'` marks the site's own key, not the person
  signing in: signing in again never fixes one. `error` keeps its
  `unauthorized: <reason>` text for callers that match on it.
*/
const API_KEY_HINTS = {
  missing_key: 'The request sent no API key. Send the site key as Authorization: Bearer or X-API-Key.',
  unknown_key:
    "No row in this site's api_key table matches the key this request sent. If it is the site's own key (E9_PUBLIC_API_KEY or E9_ADMIN_API_KEY), the database the deployed site uses is missing that row. This is a site setup problem, not a sign-in problem.",
  inactive_key: 'This key was turned off, usually by a key rotation. Use the current key for this site.',
  expired_key: 'This key has expired. Use the current key for this site.'
};

function apiKeyRejection(reason) {
  return {
    error: `unauthorized: ${reason}`,
    reason,
    kind: 'api_key',
    ...(API_KEY_HINTS[reason] ? { hint: API_KEY_HINTS[reason] } : {})
  };
}

/* One Worker log line per rejected key (wrangler tail), never the key itself. */
function logApiKeyRejection(req, reason) {
  if (reason === 'missing_key') return;
  const key = extractApiKey(req.original || req);
  const origin = getHeader(req.headers, 'Origin') || '';
  console.warn(
    `engine9 api key rejected: ${reason} key_hash=${key ? hashApiKey(key).slice(0, 12) : '-'} path=/${String(req.path || '').replace(/^\/+/, '')}${origin ? ` origin=${origin}` : ''}`
  );
}

function extractBearer(headers) {
  const auth = getHeader(headers, 'Authorization');
  if (auth && String(auth).indexOf('Bearer ') === 0) {
    return String(auth).slice('Bearer '.length).trim();
  }
  return null;
}

const debug = debug$0('client:api');

/** Sign-in stops (auth/logins.js): the Login button shows each one. */
const STOP_REASONS = new Set(['login_reassigned', 'login_locked', 'sign_in_off']);

const SCOPES = {
  PEOPLE_WRITE: 'people:write',
  TABLES_WRITE: 'tables:write',
  DATA_READ: 'data:read',
  /** List/read flows, flow runs, and task run status (Task API) */
  TASKS_READ: 'tasks:read',
  /** Schedule tasks / create flow runs (Task API → scheduleTasks) */
  TASKS_SCHEDULE: 'tasks:schedule',
  /** Full access — same string as ADMIN_SCOPE in auth/policy.js */
  ADMIN: ADMIN_SCOPE,
  /** Inbound / public forms — same string as PUBLIC_SCOPE; keys use e9publickey_ prefix */
  PUBLIC: PUBLIC_SCOPE
};

function json(status, body, extra = {}) {
  return { status, body, contentType: 'application/json', ...extra };
}

/* A result whose body is sent as is (an HTML page, a script), not as JSON. */
export function isRawBody(result) {
  return Boolean(result?.contentType) && String(result.contentType).indexOf('application/json') !== 0;
}

function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  return headers[name.toLowerCase()] || headers[name] || null;
}

/*
  Domain (JWT `aud`, host[:port]) implied by the request itself, used when the
  login body and createDelegateAuth do not name one. `@engine9/id` sets `aud`
  to the page's Domain, so the page `Origin` comes first; on a same-platform
  site that equals the API `Host`.
*/
export function requestDomain(headers) {
  const origin = getHeader(headers, 'Origin');
  const fromOrigin = origin && origin !== 'null' ? domainFromUrl(origin) : null;
  if (fromOrigin) return fromOrigin;
  const forwardedHost = getHeader(headers, 'X-Forwarded-Host');
  const host = String(forwardedHost || getHeader(headers, 'Host') || '')
    .split(',')[0]
    .trim();
  if (!host) return undefined;
  // Normalizes case and drops an explicit default port (`:443`).
  return domainFromUrl(`https://${host}`) || undefined;
}

/**
 * @param {{
 *   worker: object,
 *   keyStore: object,
 *   logger?: object,
 *   audit?: object,
 *   environment?: Record<string, unknown>,
 *   delegateAuth?: object | null,
 *   delegate?: {
 *     sessionSecret?: string,
 *     delegateUrl?: string,
 *     domain?: string,
 *     sessionTtlSeconds?: number,
 *     sessionRevocations?: { get(key: string): Promise<unknown>, put(key: string, value: string, opts?: object): Promise<unknown> } | null,
 *     fetchImpl?: typeof fetch
 *   } | null,
 *   config?: Record<string, unknown>
 * }} opts
 *
 * Login (`/auth/*`) is on when `delegateAuth` is passed, or when
 * `delegate.sessionSecret` is set — then createApi builds the default
 * delegate provider itself using `config.pluginId` and `config.roles`.
 *
 * `config.pluginId` defaults to the site's own plugin,
 * `getPluginUUID(worker.accountHandle, 'website')`. Pass it only when people
 * writes belong to a different plugin row.
 * Without either, `/auth/*` answers 501 and every other route still works.
 *
 * `config.allowedOrigins` (CORS) is a comma-separated string, an array, or a
 * function returning either, read on each request. Origins are configuration
 * (`E9_ALLOWED_ORIGINS`), never read from the database.
 */
/** True for an HTML form's body (application/x-www-form-urlencoded). */
export function isFormBody(contentType) {
  return /^application\/x-www-form-urlencoded\b/i.test(String(contentType || ''));
}

export function createApi({
  worker,
  keyStore,
  logger = new NullLogger(),
  audit = null,
  environment = {},
  delegateAuth = null,
  delegate = null,
  config = {}
}) {
  if (!worker) throw new Error('createApi requires a worker (client PersonWorker)');
  if (!keyStore) throw new Error('createApi requires a keyStore (see @engine9/core/auth)');
  // Two logs, never mixed (logging/index.js): `logger` for people data,
  // `auditLog` for schema, plugin, and role changes. Installs inside the
  // worker write to the same audit log.
  const auditLog = audit || worker.audit || new ConsoleLogger();
  worker.audit = auditLog;
  const {
    // People writes are recorded under this plugin. The default is the site's
    // own plugin row, which `e9core setup` creates from the account's handle.
    pluginId = getPluginUUID(worker.accountHandle, 'website'),
    defaultRemoteInputId = 'website',
    defaultInputType = 'api',
    upsertTables = ['person_name', 'person_email', 'person_phone', 'person_address', 'person_segment'],
    reads = {},
    maxBatchSize = 500,
    maxReadLimit = 1000,
    roles: configRoles,
    superadmins: configSuperadmins = null,
    allowedOrigins: configAllowedOrigins = [],
    signIn: configSignIn = {},
    // Senders whose link tokens POST /people accepts (auth/linkTokens.js), and
    // the audience they sign for (default: the account handle).
    linkIssuers: configLinkIssuers = [],
    linkAudience = worker.accountHandle || worker.accountId
  } = config;
  const linkIssuers = parseLinkIssuers(configLinkIssuers);
  const signIn = configSignIn || {};
  const sessionCookieName = signIn.sessionCookie || DEFAULT_SESSION_COOKIE;

  // A SESSION_SECRET a person chose can be guessed offline from any session
  // token. Login stays off with it; every other route still works.
  let loginOffMessage =
    'login is not enabled: SESSION_SECRET is not set. Setup makes it (npx e9core setup-keys --remote; the deploy workflow runs setup); never choose one yourself';
  const sessionSecretProblem =
    !delegateAuth && delegate?.sessionSecret ? signingSecretProblem(delegate.sessionSecret) : null;
  if (sessionSecretProblem) {
    loginOffMessage = `login is not enabled: ${signingSecretMessage('SESSION_SECRET', sessionSecretProblem)}`;
  } else if (!delegateAuth && delegate?.sessionSecret) {
    delegateAuth = createDelegateAuth({
      worker,
      delegateUrl: delegate.delegateUrl || DEFAULT_DELEGATE_URL,
      domain: delegate.domain || undefined,
      sessionSecret: delegate.sessionSecret,
      sessionTtlSeconds: delegate.sessionTtlSeconds,
      sessionRevocations: delegate.sessionRevocations || null,
      pluginId,
      roles: configRoles,
      superadmins: configSuperadmins,
      ...(delegate.fetchImpl ? { fetchImpl: delegate.fetchImpl } : {})
    });
  }

  const fixedOrigins =
    typeof configAllowedOrigins === 'function' ? null : parseOriginList(configAllowedOrigins);
  const allowedOrigins = () => fixedOrigins || parseOriginList(configAllowedOrigins());

  function corsHeaders(reqHeaders, { includeOrigin = true } = {}) {
    const requestOrigin = getHeader(reqHeaders, 'Origin');
    const headers = {
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'Authorization, Content-Type, X-API-Key, X-Engine9-Session',
      'access-control-max-age': '86400'
    };
    if (!includeOrigin || !requestOrigin) return headers;
    const origins = allowedOrigins();
    if (origins.includes(requestOrigin) || origins.includes('*')) {
      headers['access-control-allow-origin'] = requestOrigin === '*' ? '*' : requestOrigin;
      headers.vary = 'Origin';
    }
    return headers;
  }

  function withCors(result, reqHeaders) {
    const headers = { ...(result.headers || {}), ...corsHeaders(reqHeaders) };
    return { ...result, headers };
  }

  const rolesRegistry =
    delegateAuth?.roleRegistry ||
    normalizeRoleRegistry({
      roles: configRoles,
      accountId: worker?.accountHandle
    });

  function authContextFor({ apiKey, query, body, session }) {
    const requested =
      body?.role_id ||
      body?.roleId ||
      query?.role_id ||
      query?.roleId ||
      null;
    const roleId = requested ? resolveRoleId(rolesRegistry, requested) || requested : null;
    return resolveAuthContext({
      apiKey,
      roleId,
      session,
      rolesRegistry
    });
  }

  function requireAnyScope(ctx, scopes) {
    if (ctx.roleDenied) {
      return json(403, {
        error:
          ctx.roleDenied === 'unknown_role'
            ? `role_id '${ctx.roleId}' is not a configured role`
            : `role_id '${ctx.roleId}' is not held by this session`,
        reason: ctx.roleDenied
      });
    }
    if (!ctx.authSatisfied) {
      return json(403, { error: 'delegate credential level does not meet role requiredAuth' });
    }
    if (!scopes.some((scope) => scopesAllow(ctx.scopes, scope))) {
      return json(403, { error: `missing scope ${scopes.join(' or ')}` });
    }
    return null;
  }

  function requireScope(ctx, scope) {
    return requireAnyScope(ctx, [scope]);
  }

  /* The caller's roles for membership policy: through its login when the table exists. */
  async function heldRoleIdsForSession(session) {
    if (!session?.personId) return [];
    if (typeof delegateAuth?.heldRolesForSession === 'function' && (await loginTableReady(worker))) {
      return delegateAuth.heldRolesForSession(session);
    }
    return heldRoleIds(session.personId);
  }

  /* null when this database has person_login; otherwise the 409 that says why not and how to fix it. */
  async function loginsUnavailable() {
    const mode = await loginMode(worker);
    if (mode === 'on') return null;
    return mode === 'off'
      ? json(409, { error: SIGN_IN_OFF_MESSAGE, reason: 'sign_in_off', fix: `npx e9core upgrade --plugin ${LOGIN_PLUGIN_PATH}` })
      : json(409, { error: 'This site has not run e9core upgrade yet.', fix: 'npx e9core upgrade' });
  }

  async function heldRoleIds(personId) {
    if (!personId) return [];
    const { data } = await worker.query({
      sql: 'select segment_id from person_segment where person_id=?',
      values: [personId]
    });
    return (data || []).map((row) => row.segment_id);
  }

  function callerFrom({ ctx, session, roleIds }) {
    return {
      isAdmin: scopesAllow(ctx.scopes, SCOPES.ADMIN),
      level: session?.level ?? 0,
      personId: session?.personId ?? null,
      roleIds: roleIds || [],
      scopes: ctx.scopes || [],
      twoFactor: Boolean(session?.auth?.twoFactor)
    };
  }

  function segmentIdsOnPeople(people, options) {
    const ids = [];
    const push = (value) => {
      if (value == null || value === '') return;
      for (const part of String(value).split(',')) {
        const id = part.trim();
        if (id && !ids.includes(id)) ids.push(id);
      }
    };
    push(options?.segmentIds);
    push(options?.segment_ids);
    for (const person of Array.isArray(people) ? people : []) {
      push(person?.segment_ids);
      push(person?.segmentIds);
    }
    return ids;
  }

  async function logModification(entry) {
    try {
      await logger.log({ accountId: worker.accountId, ...entry });
    } catch (e) {
      // A failed log write should not fail the (already committed) request,
      // but it must be loudly visible.
      debug('MODIFICATION LOG WRITE FAILED:', e);
    }
  }

  async function logAudit(entry) {
    const record = { accountId: worker.accountId, ...entry };
    try {
      await auditLog.log(record);
    } catch (e) {
      // The action already happened. Keep the record in the Worker log.
      console.error(JSON.stringify({ engine9_audit_write_failed: String(e?.message || e), ...record }));
    }
  }

  function isPublicKey(apiKey) {
    const scopes = Array.isArray(apiKey?.scopes) ? apiKey.scopes : String(apiKey?.scopes || '').split(',');
    return scopes.map((x) => String(x).trim()).includes(SCOPES.PUBLIC);
  }

  async function personExists(personId) {
    const { data } = await worker.query({ sql: 'select id from person where id=?', values: [personId] });
    return data.length > 0;
  }

  async function postPeople({ body, apiKey, query, session }) {
    const ctx = authContextFor({ apiKey, query, body, session });
    // `public` (e9publickey_) is the signup-form scope; it may add people and
    // nothing else. `people:write` is the server-side equivalent.
    const denied = requireAnyScope(ctx, [SCOPES.PEOPLE_WRITE, SCOPES.PUBLIC]);
    if (denied) return denied;
    const people = body?.people || body?.batch;
    if (!Array.isArray(people) || people.length === 0) {
      return json(400, { error: 'body.people must be a non-empty array' });
    }
    if (people.length > maxBatchSize) return json(400, { error: `body.people exceeds max batch size ${maxBatchSize}` });
    const options = body.options || {};
    // A key a browser holds: remove the fields that point a row at a record
    // (api/publicRows.js). A pure filter; the pipeline runs as for any key.
    const publicKey = isPublicKey(apiKey);
    const warnings = [];
    let batch = people;
    let remoteInputId = options.remoteInputId;
    if (publicKey) {
      const filtered = filterPublicRows(people, { session });
      batch = filtered.rows;
      warnings.push(...filtered.warnings);
      if (isSignInInput(remoteInputId)) {
        remoteInputId = undefined;
        warnings.push({ field: 'options.remoteInputId', reason: 'reserved for sign-in' });
      }
    }
    // A link token from an email (auth/linkTokens.js): one row, filed on the
    // recipient when the row names nobody (api/publicRows.js, applyLinkToken).
    let linkUsed = null;
    if (options.linkToken) {
      let link = await verifyLinkToken(String(options.linkToken), { issuers: linkIssuers, audience: linkAudience });
      if (link.ok && !(await personExists(link.personId))) link = { ok: false, reason: 'the link token names a person this site does not have' };
      if (!link.ok) warnings.push({ field: 'options.linkToken', reason: link.reason });
      const applied = applyLinkToken(batch, link, { defaultSourceCode: options.sourceCode });
      batch = applied.rows;
      warnings.push(...applied.warnings);
      if (link.ok) linkUsed = { issuer: link.issuer, filed: applied.filed };
    }
    const requestedSegments = segmentIdsOnPeople(people, options);
    if (requestedSegments.length) {
      // The people in the batch are not signed in, whatever session the
      // caller has, so a session cannot attach a self-service role to
      // someone else's email. Only join_min_level 0 (public lists) passes.
      const policies = await loadMembershipPolicies(worker, requestedSegments, rolesRegistry);
      const caller = callerFrom({ ctx, session: null, roleIds: [] });
      for (const segmentId of requestedSegments) {
        const decision = canEditSegmentMembership({
          policy: policies[segmentId] || null,
          operation: 'add',
          caller,
          targetPersonId: null
        });
        if (!decision.allowed) return json(403, { error: decision.reason, segment_id: segmentId, subject: decision.subject });
      }
    }
    if (!pluginId && !options.doNotUpsert) return json(500, { error: 'api is not configured with a pluginId' });
    let summary;
    try {
      summary = await worker.processPeople({
        pluginId,
        remoteInputId: remoteInputId || defaultRemoteInputId,
        inputType: options.inputType || defaultInputType,
        defaultSourceCode: options.sourceCode,
        defaultEntryType: options.entryType,
        doNotUpsert: options.doNotUpsert,
        batch
      });
    } catch (e) {
      debug('postPeople error:', e);
      return json(422, { error: String(e.message || e) });
    }
    if (!options.doNotUpsert) {
      await logModification({
        action: 'people.process',
        records: summary.records,
        personIds: summary.personIds,
        apiKeyId: apiKey?.id,
        roleId: ctx.roleId,
        meta: {
          remoteInputId: remoteInputId || defaultRemoteInputId,
          ...(linkUsed ? { link_issuer: linkUsed.issuer, link_filed: linkUsed.filed } : {}),
          ...(warnings.length ? { warnings: warnings.length } : {})
        }
      });
    }
    return json(200, {
      records: summary.records,
      recordsWithPersonIds: summary.recordsWithPersonIds,
      personIds: summary.personIds,
      ...(warnings.length ? { warnings } : {})
    });
  }

  async function postUpsert({ table, body, apiKey, query, session }) {
    const ctx = authContextFor({ apiKey, query, body, session });
    const denied = requireScope(ctx, SCOPES.TABLES_WRITE);
    if (denied) return denied;
    if (!table || upsertTables.indexOf(table) < 0) {
      return json(403, { error: `table '${table}' is not in the configured upsert allowlist` });
    }
    const rows = body?.rows || body?.array;
    if (!Array.isArray(rows) || rows.length === 0) return json(400, { error: 'body.rows must be a non-empty array' });
    if (rows.length > maxBatchSize) return json(400, { error: `body.rows exceeds max batch size ${maxBatchSize}` });
    if (table === 'person_segment' && !scopesAllow(ctx.scopes, SCOPES.ADMIN)) {
      // A tables:write key may bulk-add people only to segments people could
      // add themselves to (join_min_level is not null). Segments with no
      // join_min_level (including both standard roles) need admin scope or
      // POST /auth/segments as a manager.
      const segmentIds = [];
      for (const row of rows) {
        const segmentId = row?.segment_id == null ? '' : String(row.segment_id).trim();
        if (!segmentId) return json(400, { error: 'person_segment rows require segment_id' });
        if (!segmentIds.includes(segmentId)) segmentIds.push(segmentId);
      }
      const policies = await loadMembershipPolicies(worker, segmentIds, rolesRegistry);
      for (const segmentId of segmentIds) {
        const policy = policies[segmentId];
        if (!policy) return json(403, { error: 'unknown segment', segment_id: segmentId });
        if (policy.joinMinLevel == null) {
          return json(403, {
            error: `cannot add other people to ${policy.name ? `'${policy.name}'` : 'this segment'} by upsert: join_min_level is not set, so this needs admin scope (or POST /auth/segments as its manager)`,
            segment_id: segmentId,
            subject: 'other'
          });
        }
      }
    }
    try {
      await worker.upsertArray({ table, array: rows });
    } catch (e) {
      debug('postUpsert error:', e);
      return json(422, { error: String(e.message || e) });
    }
    await logModification({
      action: 'table.upsert',
      table,
      records: rows.length,
      apiKeyId: apiKey?.id,
      roleId: ctx.roleId
    });
    return json(200, { table, records: rows.length });
  }

  async function postAdminErase({ body, apiKey, query, session }) {
    const ctx = authContextFor({ apiKey, query, body, session });
    const denied = requireScope(ctx, SCOPES.ADMIN);
    if (denied) return denied;
    const dryRun = Boolean(body?.dry_run);
    let result;
    try {
      result = await worker.erasePeople({
        personIds: body?.person_ids,
        keep: Array.isArray(body?.keep) ? body.keep : [],
        dryRun
      });
    } catch (e) {
      debug('postAdminErase error:', e);
      return json(422, { error: String(e.message || e) });
    }
    if (!dryRun) {
      await logModification({
        action: 'people.erase',
        apiKeyId: apiKey?.id,
        roleId: ctx.roleId,
        personIds: result.personIds,
        meta: { tables: result.tables }
      });
    }
    return json(200, { person_ids: result.personIds, dry_run: result.dryRun, tables: result.tables });
  }

  async function postAdminInstall({ body, apiKey, query, session }) {
    const ctx = authContextFor({ apiKey, query, body, session });
    const denied = requireScope(ctx, SCOPES.ADMIN);
    if (denied) return denied;
    const path = typeof body?.path === 'string' ? body.path.trim() : '';
    if (!path) return json(400, { error: 'body.path is required: the plugin to install' });
    let result;
    try {
      result = await worker.install({ path });
    } catch (e) {
      debug('postAdminInstall error:', e);
      return json(422, { error: String(e.message || e) });
    }
    await logAudit({
      action: 'plugins.install',
      apiKeyId: apiKey?.id,
      roleId: ctx.roleId,
      meta: { path, included: result?.included || [] }
    });
    return json(200, result ?? { ok: true });
  }

  async function postAdminUpgrade({ body, apiKey, query, session }) {
    const ctx = authContextFor({ apiKey, query, body, session });
    const denied = requireScope(ctx, SCOPES.ADMIN);
    if (denied) return denied;
    let result;
    try {
      // The upgrade writes its own audit record; actor comes from the key, never the body.
      // The site's configured roles are role holders for the person_login backfill,
      // and a site with sign-in turns on @engine9/schemas/login (sign_in).
      const roleSegments = Object.keys(rolesRegistry || {});
      result = await worker.upgrade({
        ...(roleSegments.length ? { role_segments: roleSegments } : {}),
        ...(delegateAuth ? { sign_in: true } : {}),
        ...(body || {}),
        actor: { apiKeyId: apiKey?.id, roleId: ctx.roleId }
      });
      forgetLoginTable(worker);
    } catch (e) {
      debug('postAdminUpgrade error:', e);
      return json(422, { error: String(e.message || e) });
    }
    return json(200, result);
  }

  const SECRETS_WEB_FIX = 'Run the deploy workflow again: its setup step adds the secrets the Worker does not have';
  const ROTATE_WEB_FIX = 'Run the deploy workflow by hand with "rotate" checked: it replaces the value (everyone signed in signs in again)';

  /*
    What only the running site can see: its secrets (by name, never by value;
    the keys are checked by hash) and whether the audit log has a sink.
  */
  function environmentChecks() {
    const env = environment || {};
    const has = (name) => typeof env[name] === 'string' && env[name] !== '';
    const checks = [];
    const secret = (name, why) =>
      checks.push(
        has(name)
          ? { id: `secrets.${name}`, area: 'secrets', status: 'pass', title: `${name} is set` }
          : { id: `secrets.${name}`, area: 'secrets', status: 'warn', title: `${name} is not set`, detail: why, fix: 'npx e9core setup-keys --remote', fix_web: SECRETS_WEB_FIX }
      );
    // Signing secrets must also have the shape e9core setup-keys writes.
    // AGENT_CREDENTIALS_SECRET is checked only when the site sets it.
    const signingSecret = (name, why, { optional = false } = {}) => {
      if (!has(name)) {
        if (!optional) secret(name, why);
        return;
      }
      const problem = signingSecretProblem(env[name]);
      checks.push(
        problem
          ? { id: `secrets.${name}`, area: 'secrets', status: 'fail', title: `${name} ${problem}`, detail: signingSecretMessage(name, problem), fix: 'npx e9core setup-keys --remote --rotate', fix_web: ROTATE_WEB_FIX }
          : { id: `secrets.${name}`, area: 'secrets', status: 'pass', title: `${name} is set` }
      );
    };
    signingSecret('SESSION_SECRET', 'Login (/auth/*) is off without it.');
    signingSecret('AGENT_CREDENTIALS_SECRET', '', { optional: true });
    secret('E9_PUBLIC_API_KEY', 'The site cannot check that its public key is in the database.');
    secret('E9_ADMIN_API_KEY', 'The site cannot check that its admin key is in the database.');
    checks.push(
      auditLog.fallback
        ? {
            id: 'audit.configured',
            area: 'audit',
            status: 'warn',
            title: 'No audit log sink: schema, plugin, and role changes go only to the Worker log',
            fix: 'Bind an R2 bucket as AUDIT_BUCKET (cloudflare.config.ts: AUDIT_BUCKET: bindings.r2({ name: "<bucket>" }); wrangler.jsonc: r2_buckets), or pass audit to createApi (Node)',
            fix_web: 'Create an R2 bucket (Cloudflare dashboard: R2, Create bucket). In cloudflare.config.ts add AUDIT_BUCKET: bindings.r2({ name: "<that bucket>" }) under worker.env, or in wrangler.jsonc add "r2_buckets": [{ "binding": "AUDIT_BUCKET", "bucket_name": "<that bucket>" }] (GitHub can edit either in the browser), and commit; the deploy workflow does the rest'
          }
        : { id: 'audit.configured', area: 'audit', status: 'pass', title: 'The audit log has its own sink' }
    );
    const keys = {};
    if (has('E9_PUBLIC_API_KEY')) keys.public = { value: env.E9_PUBLIC_API_KEY, source: 'E9_PUBLIC_API_KEY secret' };
    if (has('E9_ADMIN_API_KEY')) keys.admin = { value: env.E9_ADMIN_API_KEY, source: 'E9_ADMIN_API_KEY secret' };
    return { checks, keys };
  }

  function siteOrigin(apiBase) {
    try {
      return apiBase ? new URL(apiBase).origin : '<site>';
    } catch {
      return '<site>';
    }
  }

  async function siteStatusReport({ query, apiBase }) {
    const { checks, keys } = environmentChecks();
    return worker.status({
      plugins: query?.plugin,
      keys,
      checks,
      source: 'site',
      sitePluginId: pluginId,
      fixTarget: `--url ${siteOrigin(apiBase)}`,
      webFixes: true,
      signIn: Boolean(delegateAuth)
    });
  }

  async function getAdminStatus({ apiKey, query, session, apiBase }) {
    const ctx = authContextFor({ apiKey, query, session });
    const denied = requireScope(ctx, SCOPES.ADMIN);
    if (denied) return denied;
    try {
      return json(200, await siteStatusReport({ query, apiBase }));
    } catch (e) {
      debug('getAdminStatus error:', e);
      return json(500, { error: String(e.message || e) });
    }
  }

  function htmlResult(status, body, headers = {}) {
    return {
      status,
      body,
      contentType: 'text/html; charset=utf-8',
      headers: {
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        ...headers
      }
    };
  }

  /* A Fetch Request for requireRole, from a Worker Request or an Express-style request. */
  function pageRequest(req) {
    if (req.original && typeof req.original.headers?.get === 'function' && req.original.url) return req.original;
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers || {})) {
      if (typeof value === 'string') headers.set(name, value);
      else if (Array.isArray(value)) headers.set(name, value.join(', '));
    }
    const url = new URL(`${req.apiBase || 'http://localhost/api'}/admin/status`);
    for (const [name, value] of Object.entries(req.query || {})) url.searchParams.set(name, String(value));
    return new Request(url, { method: 'GET', headers });
  }

  /*
    GET /admin/status opened in a browser, with no API key: the status report
    as a page for a person signed in with the admin role. A page load cannot
    send a key; the gate is the same requireRole a site's admin pages use
    (person_segment or a superadmin, and the role's requiredAuth, PL-2 and
    PL-8). Read-only: a GET that changes nothing, so a cross-site request
    gains nothing. Every other admin route still needs the admin key.
  */
  async function getAdminStatusPage(req) {
    if (!delegateAuth) {
      return htmlResult(501, messagePage('Sign-in is off on this site', [
        loginOffMessage,
        'Without a sign-in, the status page cannot tell who you are. Run the deploy workflow again (docs/no-command-line.md); its setup step makes SESSION_SECRET.'
      ]));
    }
    const request = pageRequest(req);
    const base = new URL(req.apiBase || 'http://localhost/api').pathname.replace(/\/+$/, '');
    let gate;
    try {
      gate = await requireRole({ auth: delegateAuth, request, role: 'admin', cookieName: sessionCookieName, startPath: `${base}/auth/start`, page: true });
    } catch (e) {
      debug('getAdminStatusPage gate error:', e);
      return htmlResult(501, messagePage('This site has no admin role', [
        "Set roles: 'standard' in createApi, or list superadmins (E9_SUPERADMINS), so the status page knows who may see it."
      ]));
    }
    if (!gate.ok) {
      const response = gate.response;
      if (response.status === 302) return json(302, null, { headers: { location: response.headers.get('location'), 'cache-control': 'no-store' } });
      return htmlResult(response.status, await response.text());
    }
    try {
      const report = await siteStatusReport({ query: req.query || {}, apiBase: req.apiBase });
      return htmlResult(200, renderStatusPage(report, { email: gate.session?.email || null, site: siteOrigin(req.apiBase) }));
    } catch (e) {
      debug('getAdminStatusPage error:', e);
      return htmlResult(500, messagePage('Could not read the status', [String(e.message || e)]));
    }
  }

  function roleNameOf(segmentId) {
    return rolesRegistry?.[segmentId]?.name || standardRoleFor(worker.accountHandle, segmentId)?.name || null;
  }

  /** Every segment with its membership policy, and standard roles with no row yet. */
  async function getAdminSegments({ apiKey, query, session }) {
    const ctx = authContextFor({ apiKey, query, body: null, session });
    const denied = requireScope(ctx, SCOPES.ADMIN);
    if (denied) return denied;
    const { data } = await worker.query(
      'select id, name, category, build_type, join_min_level, leave_min_level, manager_role_id from segment order by category, name'
    );
    const segments = data.map((row) => ({ ...row, role: roleNameOf(row.id) }));
    const present = new Set(segments.map((row) => row.id));
    const missingRoles = STANDARD_ROLES.filter((role) => !present.has(roleSegmentId(worker.accountHandle, role.name))).map(
      (role) => role.name
    );
    return json(200, { account_id: worker.accountId, segments, missing_roles: missingRoles });
  }

  /** Members of one segment (id or role name), each with their emails. */
  async function getAdminSegmentMembers({ segment, apiKey, query, session }) {
    const ctx = authContextFor({ apiKey, query, body: null, session });
    const denied = requireScope(ctx, SCOPES.ADMIN);
    if (denied) return denied;
    const segmentId = resolveSegmentId(decodeURIComponent(segment || ''));
    if (!segmentId) return json(400, { error: 'a segment id or role name is required' });
    const members = await listSegmentMembers({ worker, segmentId });
    return json(200, { account_id: worker.accountId, segment_id: segmentId, role: roleNameOf(segmentId), members });
  }

  async function getRead({ name, query, apiKey, session }) {
    const ctx = authContextFor({ apiKey, query, body: null, session });
    const denied = requireScope(ctx, SCOPES.DATA_READ);
    if (denied) return denied;
    const read = reads[name];
    if (!read) return json(404, { error: `no configured read named '${name}'` });
    const requestedPersonId = query.person_id ? parseInt(query.person_id, 10) : null;
    const sessionPersonId = Number.isInteger(session?.personId) ? session.personId : null;
    if (
      sessionPersonId != null &&
      requestedPersonId != null &&
      requestedPersonId !== sessionPersonId &&
      !scopesAllow(ctx.scopes, SCOPES.ADMIN)
    ) {
      return json(403, { error: 'person_id does not match session' });
    }
    // With a session the person is the session's; without one, a server-held
    // key names the person.
    const personId = sessionPersonId ?? requestedPersonId;
    if (read.segmentId) {
      if (!personId) return json(401, { error: 'person_id is required for segment-gated content' });
      const { data: membership } = await worker.query({
        sql: 'select person_id from person_segment where segment_id=? and person_id=?',
        values: [read.segmentId, personId]
      });
      if (membership.length === 0) return json(403, { error: 'person is not a member of the required segment' });
    }
    const limit = Math.min(parseInt(query.limit, 10) || 100, maxReadLimit);
    const offset = parseInt(query.offset, 10) || 0;
    const columns = (read.columns || ['*']).map((c) => (c === '*' ? '*' : worker.escapeColumn(c))).join(',');
    let sql = `select ${columns} from ${quoteTable(worker, worker.escapeTable(read.table))}`;
    const conditions = [];
    const values = [];
    if (read.where) conditions.push(read.where); // static, from trusted config
    if (read.personColumn && personId) {
      conditions.push(`${worker.escapeColumn(read.personColumn)}=?`);
      values.push(personId);
    }
    if (conditions.length > 0) sql += ` where ${conditions.join(' and ')}`;
    if (read.orderBy) sql += ` order by ${worker.escapeColumn(read.orderBy)}${read.orderByDesc ? ' desc' : ''}`;
    sql = worker.addLimit(sql, limit, offset);
    try {
      const { data } = await worker.query({ sql, values });
      return json(200, { name, records: data.length, data });
    } catch (e) {
      debug('getRead error:', e);
      return json(422, { error: String(e.message || e) });
    }
  }

  async function sessionFromIdentityToken(jwt, headers) {
    const delegateUser = await delegateAuth.verifyIdentityToken(jwt, {
      fallbackDomain: requestDomain(headers)
    });
    // person_id changes (imports, merges, erase), so it is read from SQL on
    // every request and never cached outside the database.
    const { personId } = await resolveDelegateLogin({
      worker,
      delegateUser,
      pluginId,
      remoteInputId: 'delegate',
      inputType: defaultInputType
    });
    const roles = await delegateAuth.heldRolesForSession({
      personId,
      domainUnid: delegateUser.domainUnid,
      email: delegateUser.email,
      level: delegateUser.level
    });
    const session = {
      personId,
      roles,
      domainUnid: delegateUser.domainUnid,
      email: delegateUser.email,
      auth: delegateUser.auth || {},
      level: delegateUser.level,
      fields: delegateUser.fields
    };
    return typeof delegateAuth.withSuperadmin === 'function' ? delegateAuth.withSuperadmin(session) : session;
  }

  /* ---------------------------------------------------------------------
     Server-side sign-in: one link, no script.

       <a href="/api/auth/start?returnTo=/members">Log in</a>

     /auth/start sends the browser to Delegate (one provider opens itself).
     /auth/callback checks
     that this browser started the sign-in (signed e9_login cookie, state and
     nonce), logs the person in, sets the Core Session cookie, and redirects to
     returnTo. Neither route takes an API key: a browser following a link cannot
     send one. Everything that chooses what Delegate asks for is `config.signIn`,
     never the query string, except returnTo (a path on this site), login_hint,
     prompt=select, and reason=access_denied (from an access-denied page) or
     different_account (from a login_reassigned stop); both imply
     prompt=select. changeSignInUrl() in auth/signIn.js builds that link.
  --------------------------------------------------------------------- */

  const sessionMaxAge = signIn.sessionTtlSeconds || delegate?.sessionTtlSeconds || 86400;

  function redirect(location, cookies = []) {
    return json(302, null, {
      headers: { location, 'cache-control': 'no-store' },
      cookies
    });
  }

  /* /auth/* without login: name the missing secret and the path that makes it. */
  function loginOffBody() {
    // A secret that is set but malformed is kept by a plain setup run (its
    // value cannot be read back), so the fix replaces it.
    if (sessionSecretProblem) {
      return {
        error: loginOffMessage,
        reason: 'login_off',
        invalid: 'SESSION_SECRET',
        fix: 'npx e9core setup-keys --remote --rotate',
        fix_web: 'Run the deploy workflow by hand with "rotate" checked (docs/no-command-line.md)'
      };
    }
    return {
      error: loginOffMessage,
      reason: 'login_off',
      missing: 'SESSION_SECRET',
      fix: 'npx e9core setup-keys --remote',
      fix_web: 'Run the deploy workflow again: its setup step makes SESSION_SECRET (docs/no-command-line.md)'
    };
  }

  function notConfigured() {
    return json(501, loginOffBody());
  }

  /* GET /auth/login.js: the Delegate Login button (auth/loginButton.js). */
  function getLoginButton() {
    if (signIn.loginButton === false) {
      return json(404, { error: 'the Login button is off on this site (config.signIn.loginButton: false)' });
    }
    // Always a script, even when it cannot work: a failed script tag says
    // nothing, a console error says what to fix.
    const script = (status, body, cache) => ({
      status,
      body,
      contentType: 'text/javascript; charset=utf-8',
      headers: { 'cache-control': cache, 'x-content-type-options': 'nosniff' }
    });
    if (!delegateAuth) {
      const off = loginOffBody();
      return script(200, loginButtonUnavailable(`${off.error}. Fix: ${off.fix} (or: ${off.fix_web}).`), 'no-store');
    }
    const publicApiKey = environment?.E9_PUBLIC_API_KEY;
    if (typeof publicApiKey !== 'string' || !publicApiKey.startsWith('e9publickey_')) {
      return script(
        200,
        loginButtonUnavailable(
          'This site has no E9_PUBLIC_API_KEY in its environment, so the Login button cannot sign in. Fix: npx e9core setup-keys --remote (or run the deploy workflow again). A site that calls createApi itself passes its env as `environment`.'
        ),
        'no-store'
      );
    }
    return script(
      200,
      loginButtonScript({
        publicApiKey,
        delegateUrl: delegateAuth.delegateUrl || delegate?.delegateUrl || DEFAULT_DELEGATE_URL,
        signIn
      }),
      // Short: a rotated public key reaches pages within minutes.
      'public, max-age=300'
    );
  }

  async function getAuthStart({ query, headers, apiBase }) {
    if (!delegateAuth) return notConfigured();
    if (!apiBase) return json(500, { error: 'cannot tell this site\'s address; pass apiBase to handle()' });
    // No @engine9/schemas/login: say so before sending anyone to Delegate.
    if ((await loginMode(worker)) === 'off') {
      return { status: 403, body: loginStopPage({ reason: 'sign_in_off' }), contentType: 'text/html; charset=utf-8', headers: { 'cache-control': 'no-store' } };
    }
    const origin = new URL(apiBase).origin;
    const next = safeReturnPath(query.returnTo ?? query.return_to, { origin });
    const reason = returnReason(query.reason);
    const callback = `${apiBase}/auth/callback`;
    const { url, cookies } = delegateAuth.beginLogin({
      returnTo: callback,
      cookie: getHeader(headers, 'Cookie'),
      data: { next },
      secure: callback.startsWith('https:'),
      minLevel: signInMinLevel(signIn),
      maxLevel: signIn.maxLevel,
      maxAge: signIn.maxAge,
      fields: signIn.fields ?? ['email'],
      optionalFields: signIn.optionalFields,
      // From a stop or an access-denied page, offer an emailed code too, so a
      // person who does not know which Google account holds the address can
      // still sign in with it (Delegate ignores it where Level 3 is required).
      loginLevel: reason ? signIn.loginLevel ?? 2 : signIn.loginLevel,
      loginProviders: signIn.loginProviders,
      brand: signIn.brand,
      loginHint: plausibleEmail(query.login_hint),
      // The page to come back to, so Delegate can name it (several sign-in tabs look alike otherwise).
      page: `${origin}${next}`,
      // A reason comes from an access-denied page or a stop. With prompt=select
      // a Delegate that does not know it still shows the share screen.
      prompt: query.prompt === 'select' || reason ? 'select' : undefined,
      reason
    });
    return redirect(url, cookies);
  }

  async function getAuthCallback({ query, headers, apiBase }) {
    if (!delegateAuth) return notConfigured();
    if (!apiBase) return json(500, { error: 'cannot tell this site\'s address; pass apiBase to handle()' });
    const origin = new URL(apiBase).origin;
    const secure = apiBase.startsWith('https:');
    const cookie = getHeader(headers, 'Cookie');
    // The sign-in this return belongs to. One that matches none clears no cookie.
    const known = delegateAuth.readLoginRequest({ cookie, state: query.state, secure });
    const knownNext = safeReturnPath(known?.data?.next, { origin });
    const clearLogin = known?.clearCookie ? [known.clearCookie] : [];

    // Delegate answered with an error (declined, no level, bad request).
    if (query.error) {
      return redirect(
        known ? withQueryParam(knownNext, 'login_error', String(query.error).slice(0, 64)) : '/',
        clearLogin
      );
    }
    if (!query.delegate_token) return redirect('/', clearLogin);

    let result;
    try {
      result = await delegateAuth.finishLogin(query.delegate_token, {
        state: query.state,
        cookie,
        secure,
        returnTo: `${apiBase}/auth/callback`,
        fallbackDomain: requestDomain(headers)
      });
    } catch (e) {
      debug('getAuthCallback error:', e);
      // A return this browser did not start: sign in again is the answer, not an error.
      if (e.reason === 'state_mismatch') return redirect('/', clearLogin);
      if (STOP_REASONS.has(e.reason)) {
        // The Login button's dialog, for a browser without JavaScript.
        const startPath = `${new URL(apiBase).pathname}/auth/start`;
        const differentUrl = changeSignInUrl(knownNext, { startPath, reason: 'access_denied' });
        // Known here under another Delegate account: picking another address would not reach it.
        const accountUrl =
          e.reason === 'login_reassigned' ? changeSignInUrl(knownNext, { startPath, reason: 'different_account' }) : undefined;
        return {
          status: 403,
          body: loginStopPage({ reason: e.reason, differentUrl, accountUrl }),
          contentType: 'text/html; charset=utf-8',
          headers: { 'cache-control': 'no-store' },
          cookies: clearLogin
        };
      }
      return redirect(withQueryParam(knownNext, 'login_error', String(e.reason || 'login_failed')), clearLogin);
    }
    return redirect(knownNext, [
      sessionCookie(result.token, { cookieName: sessionCookieName, maxAge: sessionMaxAge, secure }),
      result.clearCookie
    ]);
  }

  /* ---------------------------------------------------------------------
     Sign-in links (no Delegate): an admin makes one with
     `e9core signin invite` and emails it.

       GET  /auth/link?t=…   a page with a Sign in button; changes nothing
                             (email scanners open every link)
       POST /auth/link  t=…  from that page (Origin is this site): uses the
                             link once, sets e9_session, 303 to its return path
  --------------------------------------------------------------------- */

  function htmlPage(status, body) {
    return {
      status,
      body,
      contentType: 'text/html; charset=utf-8',
      headers: { 'cache-control': 'no-store', 'referrer-policy': 'same-origin' }
    };
  }

  function getAuthLink({ query, apiBase }) {
    if (!delegateAuth?.readSignInLink) return notConfigured();
    if (!apiBase) return json(500, { error: 'cannot tell this site\'s address; pass apiBase to handle()' });
    const link = delegateAuth.readSignInLink(query.t);
    if (!link) return htmlPage(400, signInLinkProblemPage(createDelegateLoginFailure('link_invalid').userMessage));
    return htmlPage(200, signInLinkPage({ email: link.email, action: `${new URL(apiBase).pathname.replace(/\/$/, '')}/auth/link`, token: query.t }));
  }

  async function postAuthLink({ body, headers, apiBase }) {
    if (!delegateAuth?.finishSignInLink) return notConfigured();
    if (!apiBase) return json(500, { error: 'cannot tell this site\'s address; pass apiBase to handle()' });
    if (!sameSiteOrigin(headers, apiBase)) {
      return htmlPage(403, signInLinkProblemPage('Open the link from your email, then press Sign in on that page.'));
    }
    const secure = apiBase.startsWith('https:');
    let result;
    try {
      result = await delegateAuth.finishSignInLink(body?.t);
    } catch (e) {
      debug('postAuthLink error:', e);
      const message = e.userMessage || createDelegateLoginFailure('link_invalid').userMessage;
      return htmlPage(e.reason === 'login_locked' ? 403 : 400, signInLinkProblemPage(message));
    }
    const next = safeReturnPath(result.next, { origin: new URL(apiBase).origin });
    return json(303, null, {
      headers: { location: next, 'cache-control': 'no-store' },
      cookies: [sessionCookie(result.token, { cookieName: sessionCookieName, maxAge: sessionMaxAge, secure })]
    });
  }

  /* ---------------------------------------------------------------------
     Browser sign-in that ends in the Core Session cookie: the recommended way
     for page JavaScript (the @engine9/id widget, a popup) to sign in.

       POST /auth/begin                  -> { state, nonce } + e9_login cookie
       (the popup asks Delegate with that state and nonce)
       POST /auth/login { delegate_token, state, cookie: true }
                                         -> { session } + e9_session cookie

     The same session the redirect sign-in (/auth/start, /auth/callback) sets,
     so requireRole and every API route see it however the person signed in.
     Three checks make it safe to set a cookie from a POST:
       - the nonce comes from core, not the page, so an Identity Token from
         anywhere else (another browser, a log, an older attempt) is refused;
       - `state` and the signed e9_login cookie must match: this browser began it;
       - the Origin is this site's own, so another site cannot sign a visitor
         in as someone else (login CSRF).
     The session token is never in the response body: page script cannot read
     the HttpOnly cookie, so XSS cannot take the session away with it.
  --------------------------------------------------------------------- */

  function postAuthBegin({ headers, apiBase }) {
    if (!delegateAuth) return notConfigured();
    if (!apiBase) return json(500, { error: 'cannot tell this site\'s address; pass apiBase to handle()' });
    const { state, nonce, cookies } = delegateAuth.beginLoginRequest({
      cookie: getHeader(headers, 'Cookie'),
      secure: apiBase.startsWith('https:')
    });
    return json(200, { state, nonce }, { headers: { 'cache-control': 'no-store' }, cookies });
  }

  /** True when the request comes from a page on this site (the Origin's host is the API's). */
  function sameSiteOrigin(headers, apiBase) {
    const origin = getHeader(headers, 'Origin');
    if (!origin || origin === 'null') return false;
    try {
      return new URL(origin).host === new URL(apiBase).host;
    } catch {
      return false;
    }
  }

  async function postAuthLoginCookie({ token, body, headers, apiBase }) {
    if (!apiBase) return json(500, { error: 'cannot tell this site\'s address; pass apiBase to handle()' });
    const secure = apiBase.startsWith('https:');
    const cookie = getHeader(headers, 'Cookie');
    // Only the sign-in this request names; another tab's goes on.
    const known = delegateAuth.readLoginRequest({ cookie, state: body?.state, secure });
    const clearLogin = known?.clearCookie ? [known.clearCookie] : [];
    if (!sameSiteOrigin(headers, apiBase)) {
      return json(
        403,
        {
          error: 'A cookie sign-in must come from this site\'s own pages (the Origin header is missing or another site\'s).',
          reason: 'origin_mismatch'
        },
        { cookies: clearLogin }
      );
    }
    try {
      const result = await delegateAuth.finishLogin(token, {
        state: body?.state,
        cookie,
        secure,
        returnTo: body?.return_to || body?.returnTo,
        domain: body?.domain,
        fallbackDomain: requestDomain(headers)
      });
      return json(
        200,
        { session: result.session },
        {
          headers: { 'cache-control': 'no-store' },
          cookies: [
            sessionCookie(result.token, { cookieName: sessionCookieName, maxAge: sessionMaxAge, secure }),
            result.clearCookie
          ]
        }
      );
    } catch (e) {
      debug('postAuthLogin (cookie) error:', e);
      if (STOP_REASONS.has(e.reason)) {
        // The Login button shows the stop and its choices.
        return json(
          403,
          { error: e.userMessage, reason: e.reason },
          { headers: { 'cache-control': 'no-store' }, cookies: clearLogin }
        );
      }
      const status = e.reason === 'invalid_domain' ? 400 : e.kind === 'configuration' ? 503 : 401;
      const error =
        e.reason === 'state_mismatch'
          ? 'This sign-in was not started in this browser, or it was already used. Start it with POST /auth/begin (@engine9/id does this with session: \'cookie\'), then sign in again.'
          : e.userMessage || String(e.message || e);
      return json(status, { error, reason: e.reason }, { cookies: clearLogin });
    }
  }

  async function postAuthLogin({ body, headers, apiBase }) {
    if (!delegateAuth) {
      return json(501, loginOffBody());
    }
    const token = body?.delegate_token;
    if (!token) {
      return json(400, { error: 'delegate_token is required' });
    }
    if (body?.cookie === true) return postAuthLoginCookie({ token, body, headers, apiBase });
    const returnTo = body?.return_to || body?.returnTo;
    try {
      const result = await delegateAuth.login(token, {
        returnTo,
        domain: body?.domain,
        fallbackDomain: requestDomain(headers)
      });
      return json(200, { session: result.session, token: result.token });
    } catch (e) {
      debug('postAuthLogin error:', e);
      const status = STOP_REASONS.has(e.reason) ? 403 : e.reason === 'invalid_domain' ? 400 : e.kind === 'configuration' ? 503 : 401;
      return json(status, { error: e.userMessage || String(e.message || e), reason: e.reason });
    }
  }

  /*
    POST /auth/add-address { delegate_token, state }: the Login button's "Add
    a sign-in address". The browser is signed in (cookie) and began a second
    sign-in (POST /auth/begin, then the popup with prompt=select).
  */
  async function postAuthAddAddress({ body, headers, session, apiBase }) {
    if (!delegateAuth) return notConfigured();
    if (!apiBase) return json(500, { error: 'cannot tell this site\'s address; pass apiBase to handle()' });
    if (!session?.personId) return json(401, { error: 'sign in first' });
    if (!sameSiteOrigin(headers, apiBase)) return json(403, { error: 'must come from this site\'s own pages', reason: 'origin_mismatch' });
    if (!body?.delegate_token) return json(400, { error: 'delegate_token is required' });
    const secure = apiBase.startsWith('https:');
    try {
      const result = await delegateAuth.finishAddAddress(body.delegate_token, {
        state: body.state,
        cookie: getHeader(headers, 'Cookie'),
        secure,
        session,
        returnTo: body.return_to || body.returnTo,
        domain: body.domain,
        fallbackDomain: requestDomain(headers)
      });
      const { clearCookie, ...out } = result;
      return json(out.ok ? 200 : 409, out, { headers: { 'cache-control': 'no-store' }, cookies: [clearCookie] });
    } catch (e) {
      debug('postAuthAddAddress error:', e);
      return json(401, { error: e.userMessage || String(e.message || e), reason: e.reason }, { cookies: e.clearCookie ? [e.clearCookie] : [] });
    }
  }

  /*
    POST /auth/retire-address { email }: the signed-in person stops signing
    in with one of their own addresses (offered after Add a sign-in address).
    Never the last active address. This session goes on through its Delegate
    account's login.
  */
  async function postAuthRetireAddress({ body, session }) {
    if (!session?.personId) return json(401, { error: 'sign in first' });
    const unavailable = await loginsUnavailable();
    if (unavailable) return unavailable;
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!email) return json(400, { error: 'body.email is required' });
    const row = await loginRow(worker, 'email', email);
    if (!row || row.person_id !== session.personId || row.state !== 'active') return json(404, { error: 'not one of your sign-in addresses' });
    const active = (await loginsOfPerson(worker, session.personId)).filter((r) => r.state === 'active' && r.type === 'email');
    if (active.length < 2) return json(409, { error: 'this is your only sign-in address' });
    await retireLogin({ worker, email, actor: { by: 'self', person_id: session.personId } });
    return json(200, { retired: email });
  }

  /*
    POST /admin/logins { action, email?, subject?, person_id? } (admin): the
    `e9core signin` commands through a deployed site. `invite`
    ({ email, hours?, return_to? }) answers { url, email, person_id,
    expires_at }: a sign-in link for the admin to email.
  */
  async function makeSignInLink({ body, apiBase, actor }) {
    if (!delegateAuth?.createSignInLink) throw new Error('sign-in links need login turned on (SESSION_SECRET)');
    if (!apiBase) throw new Error("cannot tell this site's address; pass apiBase to handle()");
    const hours = Number(body?.hours);
    const next = body?.return_to ? safeReturnPath(String(body.return_to), { origin: new URL(apiBase).origin }) : undefined;
    const link = await delegateAuth.createSignInLink({
      email: body?.email,
      next,
      ttlSeconds: Number.isFinite(hours) && hours > 0 ? hours * 3600 : undefined,
      audit: auditLog,
      actor
    });
    return { url: `${apiBase}/auth/link?t=${encodeURIComponent(link.token)}`, email: link.email, person_id: link.person_id, expires_at: link.expires_at };
  }

  async function postAdminLogins({ body, apiKey, query, session, apiBase }) {
    const ctx = authContextFor({ apiKey, query, body: null, session });
    const denied = requireScope(ctx, SCOPES.ADMIN);
    if (denied) return denied;
    const unavailable = await loginsUnavailable();
    if (unavailable) return unavailable;
    const action = String(body?.action || '');
    const args = {
      worker,
      email: body?.email || undefined,
      subject: body?.subject || undefined,
      personId: body?.person_id ?? body?.personId ?? undefined,
      actor: { apiKeyId: apiKey?.id, roleId: ctx.roleId }
    };
    const actions = {
      list: () => listLogins(args),
      explain: () => explainLogin({ ...args, roleIds: Object.keys(rolesRegistry || {}) }),
      link: () => linkLogin(args),
      lock: () => lockLogin(args),
      unlock: () => unlockLogin(args),
      retire: () => retireLogin(args),
      invite: () => makeSignInLink({ body, apiBase, actor: args.actor })
    };
    if (!actions[action]) return json(400, { error: `body.action must be one of ${Object.keys(actions).join(', ')}` });
    try {
      return json(200, await actions[action]());
    } catch (e) {
      debug('postAdminLogins error:', e);
      return json(422, { error: String(e.message || e) });
    }
  }

  function getAuthMe({ session }) {
    if (!session || !Number.isInteger(session.personId)) {
      return json(401, { error: 'session or identity token required' });
    }
    const me = {
      personId: session.personId,
      roles: session.roles || [],
      // The confirmed address of this sign-in, for "signed in as". Null without one.
      email: session.email ?? null,
      level: session.level ?? null,
      domainUnid: session.domainUnid,
      auth: session.auth || {}
    };
    if (session.fields) me.fields = session.fields;
    return json(200, me);
  }

  async function postAuthLogout({ body, headers, apiBase }) {
    // With sessionRevocations configured, the session token also stops working.
    // The e9_session cookie (set by /auth/callback) is cleared here; a host that
    // delivered its own cookie clears it itself.
    const cookie = getHeader(headers, 'Cookie');
    const cookieToken = sessionTokenFromCookie(cookie, sessionCookieName);
    const sessionToken =
      body?.session_token ||
      getHeader(headers, 'X-Engine9-Session') ||
      getHeader(headers, 'x-engine9-session') ||
      cookieToken;
    const revoked =
      sessionToken && typeof delegateAuth?.logout === 'function' ? await delegateAuth.logout(sessionToken) : false;
    const secure = Boolean(apiBase && apiBase.startsWith('https:'));
    return json(200, { loggedOut: true, revoked }, {
      cookies: cookieToken ? [clearSessionCookie({ cookieName: sessionCookieName, secure })] : []
    });
  }

  function readSessionToken(token) {
    return typeof delegateAuth.verifySession === 'function'
      ? delegateAuth.verifySession(token)
      : delegateAuth.verify(token);
  }

  async function postAuthRole({ body, apiKey, headers, session, query, sessionFromCookie = false, apiBase }) {
    if (!delegateAuth) {
      return json(501, { error: 'change-role requires delegateAuth on createApi' });
    }
    const roleId = body?.role_id || body?.roleId;
    if (!roleId) return json(400, { error: 'body.role_id is required' });

    if (!session) {
      const sessionToken =
        body?.session_token ||
        body?.sessionToken ||
        getHeader(headers, 'X-Engine9-Session') ||
        getHeader(headers, 'x-engine9-session');
      if (sessionToken) {
        session = await readSessionToken(sessionToken);
        if (!session) return json(401, { error: 'invalid session' });
        if (typeof delegateAuth.refreshSession === 'function') session = await delegateAuth.refreshSession(session);
      }
    }

    // body.role_id is the role to grant, not the role the caller acts as.
    const ctx = authContextFor({ apiKey, query, body: null, session });
    if (ctx.roleDenied) return requireAnyScope(ctx, []);
    const isAdmin = scopesAllow(ctx.scopes, SCOPES.ADMIN);
    const requestedPersonId = body?.person_id || body?.personId;
    const requestedNum = requestedPersonId != null ? Number(requestedPersonId) : null;

    if (!session && !isAdmin) {
      return json(401, { error: 'session or identity token required' });
    }
    if (
      session &&
      requestedNum != null &&
      Number.isFinite(requestedNum) &&
      requestedNum !== Number(session.personId) &&
      !isAdmin
    ) {
      return json(403, { error: 'person_id does not match session' });
    }

    const personId = requestedPersonId || session?.personId;
    if (!personId) return json(400, { error: 'person_id or session is required' });

    const exclusive = body?.exclusive !== undefined ? Boolean(body.exclusive) : true;
    const resolvedRoleId = resolveRoleId(rolesRegistry, roleId) || roleId;
    if (!isAdmin) {
      if (!session?.personId) return json(401, { error: 'session or identity token required' });
      const held = await heldRoleIdsForSession(session);
      const caller = callerFrom({ ctx, session, roleIds: held });
      const policies = await loadMembershipPolicies(worker, [resolvedRoleId, ...held], rolesRegistry);
      const add = canEditSegmentMembership({
        policy: policies[resolvedRoleId] || null,
        operation: 'add',
        caller,
        targetPersonId: session.personId
      });
      if (!add.allowed) return json(403, { error: add.reason, segment_id: resolvedRoleId, subject: add.subject });
      if (exclusive) {
        for (const heldId of held) {
          if (heldId === resolvedRoleId) continue;
          const remove = canEditSegmentMembership({
            policy: policies[heldId] || null,
            operation: 'remove',
            caller,
            targetPersonId: session.personId
          });
          if (!remove.allowed) return json(403, { error: remove.reason, segment_id: heldId, subject: remove.subject });
        }
      }
    }
    try {
      const result = await delegateAuth.changeRole({
        personId,
        roleId: resolvedRoleId,
        exclusive,
        session
      });
      await logModification({
        action: 'auth.change_role',
        personIds: [personId],
        apiKeyId: apiKey?.id,
        roleId: result.roles[0] || roleId
      });
      // Signed in by cookie, changing their own role: the cookie is the session,
      // so it is re-signed and the token stays out of the body.
      if (sessionFromCookie && Number(personId) === Number(session?.personId)) {
        const secure = Boolean(apiBase && apiBase.startsWith('https:'));
        return json(
          200,
          { roles: result.roles, session: result.session },
          { cookies: [sessionCookie(result.token, { cookieName: sessionCookieName, maxAge: sessionMaxAge, secure })] }
        );
      }
      return json(200, {
        roles: result.roles,
        token: result.token,
        session: result.session
      });
    } catch (e) {
      debug('postAuthRole error:', e);
      const msg = String(e.message || e);
      if (msg.indexOf('Unknown role') === 0) return json(400, { error: msg });
      return json(422, { error: msg });
    }
  }

  /**
   * A segment id, or a role name: a configured role's name, else a standard
   * role name (admin) resolved with this account's id.
   */
  function resolveSegmentId(value) {
    const id = String(value || '').trim();
    if (!id) return id;
    const configured = roleIdByName(rolesRegistry, id);
    if (configured) return configured;
    const standard = standardRoleFor(worker.accountHandle, id);
    return standard ? roleSegmentId(worker.accountHandle, standard.name) : id;
  }

  /**
   * Parse one list of membership edits. An entry is either a segment id
   * string (the session person) or { segment_id, person_id? | email? }.
   * No person_id and no email also means the session person.
   */
  function membershipEdits(value, label) {
    if (value == null) return [];
    if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
    return value.map((item) => {
      if (typeof item === 'string') {
        const segmentId = resolveSegmentId(item);
        if (!segmentId) throw new Error(`${label} entries require segment_id`);
        return { segmentId, email: '', personId: null, self: true };
      }
      if (!item || typeof item !== 'object') throw new Error(`${label} entries must be a segment id or an object`);
      const segmentId = resolveSegmentId(item.segment_id || item.segmentId);
      const email = item.email == null ? '' : String(item.email).trim();
      const rawPerson = item.person_id ?? item.personId;
      const personId = rawPerson == null || rawPerson === '' ? null : Number(rawPerson);
      if (!segmentId) throw new Error(`${label} entries require segment_id`);
      if (rawPerson != null && rawPerson !== '' && !Number.isInteger(personId)) {
        throw new Error(`${label} person_id must be an integer`);
      }
      return { segmentId, email, personId: Number.isInteger(personId) ? personId : null, self: !email && personId == null };
    });
  }

  /**
   * Add or remove people in segments. One rule, `canEditSegmentMembership`,
   * decides every entry before anything is written. Yourself: governed by
   * join_min_level / leave_min_level. Someone else: manager_role_id or
   * admin scope. Adding by email creates the person (people:write or admin,
   * and pluginId).
   */
  async function postAuthSegments({ body, apiKey, query, session }) {
    const ctx = authContextFor({ apiKey, query, body, session });
    if (ctx.roleDenied) return requireAnyScope(ctx, []);
    const isAdmin = scopesAllow(ctx.scopes, SCOPES.ADMIN);
    if (body && (body.join !== undefined || body.leave !== undefined)) {
      return json(400, { error: 'join and leave are not accepted; use add and remove with a bare segment id for yourself' });
    }
    let adds;
    let removes;
    try {
      adds = membershipEdits(body?.add, 'add');
      removes = membershipEdits(body?.remove, 'remove');
    } catch (e) {
      return json(400, { error: String(e.message || e) });
    }
    const edits = [
      ...adds.map((item) => ({ ...item, operation: 'add' })),
      ...removes.map((item) => ({ ...item, operation: 'remove' }))
    ];
    if (!edits.length) return json(400, { error: 'body must include add or remove' });

    const selfEdits = edits.filter((item) => item.self);
    const otherEdits = edits.filter((item) => !item.self);
    if (selfEdits.length && !session?.personId) {
      return json(401, {
        error: 'an entry with no person_id or email means yourself, which requires a session or identity token',
        subject: 'self'
      });
    }
    if (otherEdits.length && !session?.personId && !isAdmin) {
      return json(401, { error: 'changing other people requires a session or admin scope', subject: 'other' });
    }
    const emailEdits = otherEdits.some((item) => item.email);
    if (emailEdits && !isAdmin && !scopesAllow(ctx.scopes, SCOPES.PEOPLE_WRITE)) {
      return json(403, { error: 'entries with email require people:write or admin scope', subject: 'other' });
    }
    if (adds.some((item) => item.email) && !pluginId) return json(500, { error: 'api is not configured with a pluginId' });

    // Self entries are the session person. Other entries carry the target
    // id, or -1 when only an email is known: still "someone else".
    for (const item of edits) {
      item.targetPersonId = item.self ? session.personId : (item.personId ?? -1);
    }
    const held = session?.personId ? await heldRoleIdsForSession(session) : [];
    const caller = callerFrom({ ctx, session, roleIds: held });
    const segmentIds = edits.map((item) => item.segmentId);
    let policies = await loadMembershipPolicies(worker, segmentIds, rolesRegistry);
    if (isAdmin) {
      // The first admin on a new database: a standard role's row is created
      // with its standard policy, as `e9core segment add` does.
      const missing = adds.filter((item) => !policies[item.segmentId]);
      const creatable = missing.filter((item) => standardRoleFor(worker.accountHandle, item.segmentId));
      if (creatable.length && creatable.length === missing.length) {
        for (const name of new Set(creatable.map((item) => standardRoleFor(worker.accountHandle, item.segmentId).name))) {
          await ensureStandardRoleSegment({ worker, accountId: worker.accountHandle, name });
        }
        policies = await loadMembershipPolicies(worker, segmentIds, rolesRegistry);
      }
    }
    for (const item of edits) {
      const decision = canEditSegmentMembership({
        policy: policies[item.segmentId] || null,
        operation: item.operation,
        caller,
        targetPersonId: item.targetPersonId
      });
      if (!decision.allowed) {
        return json(403, {
          error: decision.reason,
          segment_id: item.segmentId,
          operation: item.operation,
          subject: decision.subject
        });
      }
    }

    try {
      for (const item of edits) {
        const args = {
          worker,
          segmentId: item.segmentId,
          emails: item.email ? [item.email] : [],
          personIds: item.email ? [] : [item.targetPersonId]
        };
        // A configured role is a grant to a login, whichever plugin made its segment.
        const login = Boolean(rolesRegistry?.[item.segmentId] || standardRoleFor(worker.accountHandle, item.segmentId)) || undefined;
        if (item.operation === 'add') await addPeopleToSegment({ ...args, pluginId, login });
        else await removePeopleFromSegment({ ...args, login });
      }
    } catch (e) {
      debug('postAuthSegments error:', e);
      const msg = String(e.message || e);
      const status = /not an email/i.test(msg) ? 400 : 422;
      return json(status, { error: msg });
    }
    // Who holds a role is admin behavior (audit log); any other segment is people data.
    const isRole = (segmentId) => Boolean(rolesRegistry?.[segmentId] || standardRoleFor(worker.accountHandle, segmentId));
    const roleEdits = edits.filter((item) => isRole(item.segmentId));
    const dataEdits = edits.filter((item) => !isRole(item.segmentId));
    if (dataEdits.length) {
      await logModification({
        action: 'segment.membership',
        apiKeyId: apiKey?.id,
        roleId: ctx.roleId,
        personIds: [...new Set(dataEdits.map((item) => item.targetPersonId).filter((id) => id > 0))],
        meta: {
          add: dataEdits.filter((item) => item.operation === 'add').length,
          remove: dataEdits.filter((item) => item.operation === 'remove').length,
          self: dataEdits.filter((item) => item.self).length
        }
      });
    }
    for (const operation of ['add', 'remove']) {
      const changed = roleEdits.filter((item) => item.operation === operation);
      if (!changed.length) continue;
      await logAudit({
        action: operation === 'add' ? 'role.grant' : 'role.revoke',
        apiKeyId: apiKey?.id,
        roleId: ctx.roleId,
        meta: {
          by_person_id: session?.personId ?? null,
          changes: changed.map((item) => ({
            segment_id: item.segmentId,
            role: roleNameOf(item.segmentId),
            ...(item.email ? { email: item.email } : { person_id: item.targetPersonId }),
            self: Boolean(item.self)
          }))
        }
      });
    }
    const describe = (item) => ({
      segment_id: item.segmentId,
      person_id: item.email ? undefined : item.targetPersonId,
      ...(item.email ? { email: item.email } : {}),
      subject: item.self ? 'self' : 'other'
    });
    return json(200, {
      add: edits.filter((item) => item.operation === 'add').map(describe),
      remove: edits.filter((item) => item.operation === 'remove').map(describe)
    });
  }

  /* Core dispatch on a normalized request:
     { method, path, query, body, headers, apiBase? } -- path relative to the api root */
  async function handle(req) {
    const method = (req.method || 'GET').toUpperCase();
    const parts = (req.path || '/').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);

    if (method === 'OPTIONS') {
      return withCors(json(204, null), req.headers);
    }

    if (method === 'GET' && (parts[0] === 'ok' || parts.length === 0)) {
      try {
        await worker.ok();
        return withCors(json(200, { ok: true }), req.headers);
      } catch (e) {
        return withCors(json(503, { ok: false, error: String(e.message || e) }), req.headers);
      }
    }
    // Browser navigations: a link cannot send an API key. These two routes
    // change nothing a caller could abuse without the signed login cookie.
    if (method === 'GET' && parts[0] === 'auth' && parts.length === 2 && (parts[1] === 'start' || parts[1] === 'callback')) {
      const route = parts[1] === 'start' ? getAuthStart : getAuthCallback;
      return route({ query: req.query || {}, headers: req.headers, apiBase: req.apiBase });
    }
    // A sign-in link from an email: a link cannot send an API key. Opening it
    // changes nothing; its button (a POST from that page) signs in.
    if (parts[0] === 'auth' && parts[1] === 'link' && parts.length === 2 && (method === 'GET' || method === 'POST')) {
      return method === 'GET'
        ? getAuthLink({ query: req.query || {}, apiBase: req.apiBase })
        : postAuthLink({ body: req.body, headers: req.headers, apiBase: req.apiBase });
    }
    // The Login button script: a script tag cannot send an API key either.
    if (method === 'GET' && parts[0] === 'auth' && parts.length === 2 && parts[1] === 'login.js') {
      return getLoginButton();
    }
    // The status page: a browser opening /admin/status sends no key.
    if (
      method === 'GET' &&
      parts[0] === 'admin' &&
      parts[1] === 'status' &&
      parts.length === 2 &&
      !extractApiKey(req.original || req) &&
      isPageRequest(pageRequest(req))
    ) {
      return getAdminStatusPage(req);
    }
    // Everything else requires a valid API key (layer 1)
    const verification = await keyStore.verify(req.original || req);
    if (!verification.valid) {
      logApiKeyRejection(req, verification.reason);
      return withCors(json(401, apiKeyRejection(verification.reason)), req.headers);
    }
    const apiKey = verification.key;

    let session = null;
    let sessionFromCookie = false;
    if (delegateAuth) {
      const explicitToken =
        req.body?.session_token ||
        getHeader(req.headers, 'X-Engine9-Session') ||
        getHeader(req.headers, 'x-engine9-session');
      const cookieToken = explicitToken
        ? null
        : sessionTokenFromCookie(getHeader(req.headers, 'Cookie'), sessionCookieName);
      const sessionToken = explicitToken || cookieToken;
      if (sessionToken) session = await readSessionToken(sessionToken);
      // With person_login, the token's copy of the roles is never used: read them through the login now.
      if (session && typeof delegateAuth.refreshSession === 'function') session = await delegateAuth.refreshSession(session);
      sessionFromCookie = Boolean(session && cookieToken);

      if (!session) {
        const bearer = extractBearer(req.headers);
        if (
          bearer &&
          !isEngine9ApiKeyToken(bearer) &&
          isDelegateIdentityJwt(bearer) &&
          typeof delegateAuth.verifyIdentityToken === 'function'
        ) {
          try {
            session = await sessionFromIdentityToken(bearer, req.headers);
          } catch (e) {
            return withCors(
              json(401, {
                error: e.userMessage || 'invalid identity token',
                reason: e.reason || 'invalid_identity_token'
              }),
              req.headers
            );
          }
        }
      }
    }

    let result;
    if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'begin') {
      result = postAuthBegin({ headers: req.headers, apiBase: req.apiBase });
    } else if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'login') {
      result = await postAuthLogin({ body: req.body, apiKey, headers: req.headers, apiBase: req.apiBase });
    } else if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'add-address') {
      result = await postAuthAddAddress({ body: req.body, headers: req.headers, session, apiBase: req.apiBase });
    } else if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'retire-address') {
      result = await postAuthRetireAddress({ body: req.body, session });
    } else if (method === 'POST' && parts[0] === 'admin' && parts[1] === 'logins') {
      result = await postAdminLogins({ body: req.body, apiKey, query: req.query || {}, session, apiBase: req.apiBase });
    } else if (method === 'GET' && parts[0] === 'auth' && parts[1] === 'me') {
      result = await getAuthMe({ session });
    } else if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'logout') {
      result = await postAuthLogout({ body: req.body, headers: req.headers, apiBase: req.apiBase });
    } else if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'segments') {
      result = await postAuthSegments({
        body: req.body,
        apiKey,
        query: req.query || {},
        session
      });
    } else if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'role') {
      result = await postAuthRole({
        body: req.body,
        apiKey,
        headers: req.headers,
        session,
        query: req.query || {},
        sessionFromCookie,
        apiBase: req.apiBase
      });
    } else if (method === 'POST' && parts[0] === 'people') {
      result = await postPeople({ body: req.body, apiKey, query: req.query || {}, session });
    } else if (method === 'POST' && parts[0] === 'upsert') {
      result = await postUpsert({
        table: parts[1],
        body: req.body,
        apiKey,
        query: req.query || {},
        session
      });
    } else if (method === 'POST' && parts[0] === 'admin' && parts[1] === 'erase') {
      result = await postAdminErase({ body: req.body, apiKey, query: req.query || {}, session });
    } else if (method === 'POST' && parts[0] === 'admin' && parts[1] === 'install') {
      result = await postAdminInstall({ body: req.body, apiKey, query: req.query || {}, session });
    } else if (method === 'POST' && parts[0] === 'admin' && parts[1] === 'upgrade') {
      result = await postAdminUpgrade({ body: req.body, apiKey, query: req.query || {}, session });
    } else if (method === 'GET' && parts[0] === 'admin' && parts[1] === 'status' && parts.length === 2) {
      result = await getAdminStatus({ apiKey, query: req.query || {}, session, apiBase: req.apiBase });
    } else if (method === 'GET' && parts[0] === 'admin' && parts[1] === 'segments' && parts.length === 2) {
      result = await getAdminSegments({ apiKey, query: req.query || {}, session });
    } else if (
      method === 'GET' &&
      parts[0] === 'admin' &&
      parts[1] === 'segments' &&
      parts[3] === 'members' &&
      parts.length === 4
    ) {
      result = await getAdminSegmentMembers({ segment: parts[2], apiKey, query: req.query || {}, session });
    } else if (method === 'GET' && parts[0] === 'read') {
      result = await getRead({ name: parts[1], query: req.query || {}, apiKey, session });
    } else {
      result = json(404, { error: `no route for ${method} /${parts.join('/')}` });
    }
    return withCors(result, req.headers);
  }

  /* Cloudflare Workers adapter.  basePath is stripped from the URL. */
  /** @param {Request} request
      @param {{ basePath?: string, ctx?: { waitUntil?: (p: Promise<unknown>) => void } }} [options] */
  async function handleFetch(request, { basePath = '/api', ctx } = {}) {
    const url = new URL(request.url);
    let path = url.pathname;
    if (basePath && path.indexOf(basePath) === 0) path = path.slice(basePath.length) || '/';
    let body = null;
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS') {
      try {
        // A plain HTML form (the sign-in link's button) posts urlencoded; everything else is JSON.
        body = isFormBody(request.headers.get('content-type'))
          ? Object.fromEntries(new URLSearchParams(await request.text()))
          : await request.json();
      } catch {
        return new Response(JSON.stringify({ error: 'invalid JSON body' }), {
          status: 400,
          headers: { 'content-type': 'application/json' }
        });
      }
    }
    const query = Object.fromEntries(url.searchParams.entries());
    const apiBase = `${url.origin}${basePath || ''}`.replace(/\/$/, '') || url.origin;
    const result = await handle({
      method: request.method,
      path,
      query,
      body,
      headers: request.headers,
      original: request,
      apiBase
    });
    // flush batch logs without blocking the response when a ctx is available
    const flushed = Promise.all([logger.flush(), auditLog.flush()]);
    if (ctx?.waitUntil) ctx.waitUntil(flushed);
    else await flushed;
    const headers = new Headers({
      'content-type': result.contentType || 'application/json',
      ...(result.headers || {})
    });
    // One Set-Cookie header per cookie (a plain object holds only one).
    for (const cookie of result.cookies || []) headers.append('set-cookie', cookie);
    if (result.status === 204 || result.status === 302) {
      return new Response(null, { status: result.status, headers });
    }
    const payload = isRawBody(result) ? result.body : JSON.stringify(result.body);
    return new Response(payload, { status: result.status, headers });
  }

  /* Express adapter: app.use('/api', api.expressHandler()) */
  function expressHandler() {
    return async (req, res) => {
      try {
        const host = req.get?.('host') || req.headers?.host || 'localhost';
        const proto = req.protocol || 'http';
        const base = `${proto}://${host}${req.baseUrl || '/api'}`.replace(/\/$/, '');
        const result = await handle({
          method: req.method,
          path: req.path,
          query: req.query,
          body: req.body,
          headers: req.headers,
          original: req,
          apiBase: base
        });
        await Promise.all([logger.flush(), auditLog.flush()]);
        for (const [name, value] of Object.entries(result.headers || {})) {
          res.setHeader(name, value);
        }
        for (const cookie of result.cookies || []) res.append('Set-Cookie', cookie);
        if (result.status === 204 || result.status === 302) {
          res.status(result.status).end();
          return;
        }
        if (isRawBody(result)) {
          res.status(result.status).type(result.contentType).send(result.body);
          return;
        }
        res.status(result.status).json(result.body);
      } catch (e) {
        debug('api error:', e);
        res.status(500).json({ error: 'internal error' });
      }
    };
  }

  // `delegateAuth` is exposed so a site's own routes can gate pages (@engine9/core/auth/gate).
  return { handle, handleFetch, expressHandler, delegateAuth };
}

export { SCOPES };
export default { createApi, SCOPES };
