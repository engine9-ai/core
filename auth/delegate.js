/*
  Delegate authentication for core deployments (auth layer 3 + role helpers).

  "Delegate" is the shared, cross-organization identity service. A core host
  never talks to the identity provider itself. Preferred path:

    1. Browser obtains a delegate-signed Identity Token (JWT, ES256) via
       /identity/authorize or /identity/bridge
    2. The host verifies the JWT with JWKS (`verifyDelegateIdentityToken`) — no
       shared secret. Claims: sub (Domain UNID), level, fields,
       auth, merged_from; aud is the Domain (host[:port])
    3. Maps the Domain UNID → person_id (`resolveDelegatePersonId`) and
       optionally mints a local HMAC Core Session (`createSessionToken`)

  Roles (auth layer 2): role_id === segment_id (UUID). The host supplies a
  UUID-keyed `roles` registry (display name, scopes, requiredAuth including
  minLevel). Session `roles` is an array of those segment UUIDs.

  Engine9 API hosts sign their own operator session with SESSION_SECRET.
  That is not this protocol.
*/
import crypto from 'node:crypto';
import { jwtVerify, createLocalJWKSet, errors as joseErrors } from 'jose';
import {
  base64urlEncode,
  base64urlDecode,
  signPayload,
  verifySignedPayload,
  splitSignedToken,
  signingSecretProblem,
  signingSecretMessage
} from './hmac.js';
import {
  standardRoleRegistry,
  roleSegmentId,
  ensureRoleSegments,
  addPeopleToSegment,
  removePeopleFromSegment,
  listSegmentMembers
} from './roles.js';
import { ROLE_NAMES } from './roleNames.js';
import { isSuperadmin } from './superadmins.js';
import {
  loginMode,
  loginTableReady,
  personForSignIn,
  loginRoleIds,
  addSignInAddress,
  identityLevel,
  signInLinkTarget,
  useSignInLink,
  LOGIN_MIN_LEVEL,
  SIGN_IN_OFF_MESSAGE
} from './logins.js';

/** In-memory JWKS (createLocalJWKSet) keyed by delegateUrl. */
const delegateJwksCache = new Map();

/*
  Classify delegate login failures for end-user messaging.

  configuration — site/deployment misconfiguration; retrying sign-in will not help
  auth          — normal sign-in flow failure; the user can try again
*/
const DELEGATE_LOGIN_ERRORS = {
  person_resolution_failed: {
    kind: 'configuration',
    message:
      'Sign-in cannot be completed because this site could not create or look up your person record. Contact the site operator.'
  },
  missing_session_secret: {
    kind: 'configuration',
    message:
      'Sign-in cannot be completed because this site is misconfigured: SESSION_SECRET is not set. Contact the site operator.'
  },
  login_failed: {
    kind: 'auth',
    message:
      'Sign-in did not finish on this site after Delegate sent you back. Please try signing in again.'
  },
  plugin_registry_missing: {
    kind: 'configuration',
    message:
      'Sign-in cannot be completed because this site was deployed without its schema plugins. The Worker must alias @engine9/core/plugins/site to the file written by e9core build-plugins, then be deployed again. Retrying sign-in will not fix it.'
  },
  schema_update_failed: {
    kind: 'configuration',
    message:
      'Sign-in cannot be completed because this site could not update its database while installing schema plugins. D1 cannot add a column whose default is CURRENT_TIMESTAMP; that table has to be rebuilt. Retrying sign-in will not fix it.'
  },
  database_error: {
    kind: 'configuration',
    message:
      'Sign-in cannot be completed because this site\'s database returned an error while finishing sign-in. Retrying sign-in will not fix it. The detail is the database message for the site operator.'
  },
  invalid_identity_token: {
    kind: 'auth',
    message: 'Your sign-in token is invalid or expired. Please sign in again.'
  },
  invalid_domain: {
    kind: 'auth',
    message: 'This identity token is not valid for this domain. Please sign in again.'
  },
  // The sign-in stops (auth/logins.js). The Login button shows each with its choices.
  login_reassigned: {
    kind: 'auth',
    message:
      'This address was used here before with a different Delegate account. If that account is yours too, use it to sign in. If it is not, ask the site\'s administrator.'
  },
  login_locked: {
    kind: 'auth',
    message: 'This sign-in is turned off. Ask the site\'s administrator.'
  },
  // Core signs nobody in below Identity Level 2 and never asks Delegate for
  // less, so this is a token from somewhere else or an old session.
  level_too_low: {
    kind: 'auth',
    message: 'This site signs you in with a confirmed email address or phone. Please sign in again.'
  },
  // Sign-in links (an admin emails one; no Delegate).
  link_invalid: {
    kind: 'auth',
    message: 'This sign-in link is not valid or has expired. Ask the person who sent it for a new one.'
  },
  link_used: {
    kind: 'auth',
    message: 'This sign-in link was already used, or you have signed in since it was sent. Ask for a new one.'
  },
  // The database has no @engine9/schemas/login: the site has no sign-in.
  sign_in_off: {
    kind: 'configuration',
    message: SIGN_IN_OFF_MESSAGE
  },
  // Not an expiry: the return belongs to a sign-in this browser did not start
  // (another browser, an old tab, a link someone sent). Start sign-in again.
  state_mismatch: {
    kind: 'auth',
    message: 'Please sign in again.'
  }
};

/** Map unexpected Error messages to a known delegate login reason when possible. */
function inferLoginReasonFromMessage(message) {
  const text = String(message || '').toLowerCase();
  if (!text) return null;
  if (text.includes('sessionsecret') || text.includes('session_secret')) {
    return 'missing_session_secret';
  }
  if (text.includes('person resolution') || text.includes('processpeople')) {
    return 'person_resolution_failed';
  }
  if (
    text.includes('no plugin registry') ||
    text.includes('plugin_config_invalid') ||
    text.includes('e9core build-plugins')
  ) {
    return 'plugin_registry_missing';
  }
  if (text.includes('non-constant default') || text.includes('has to be rebuilt')) {
    return 'schema_update_failed';
  }
  if (text.includes('d1_error') || text.includes('sqlite_error')) {
    return 'database_error';
  }
  return null;
}

/**
 * Build login failure metadata for a delegate login reason code.
 * @returns {{ reason: string, kind: 'configuration' | 'auth', userMessage: string }}
 */
function loginErrorForReason(reason) {
  const key = String(reason || 'login_failed').trim();
  const known = DELEGATE_LOGIN_ERRORS[key];
  if (known) return { reason: key, kind: known.kind, userMessage: known.message };

  const statusMatch = /^status_(\d+)$/.exec(key);
  if (statusMatch) {
    const status = Number(statusMatch[1]);
    if (status >= 500) {
      return {
        reason: key,
        kind: 'configuration',
        userMessage:
          'Sign-in cannot be completed because the delegate service is unavailable. If this keeps happening, contact the site operator.'
      };
    }
    if (status === 404) {
      return {
        reason: key,
        kind: 'auth',
        userMessage: 'Your sign-in link expired or was already used. Please sign in again.'
      };
    }
    if (status >= 400) {
      return {
        reason: key,
        kind: 'configuration',
        userMessage:
          'Sign-in cannot be completed because Delegate rejected the request. Contact the site operator.'
      };
    }
  }

  const unknownMessage = DELEGATE_LOGIN_ERRORS.login_failed.message;
  return {
    reason: key,
    kind: 'auth',
    userMessage: `${unknownMessage} (code: ${key})`
  };
}

/**
 * Normalize any thrown value into a DelegateLoginFailure for UI redirects.
 * Preserves structured failures; maps common Error text to known reasons.
 */
export function normalizeDelegateLoginFailure(err, { detail } = {}) {
  const candidate = err && typeof err === 'object' ? err : {};
  if (candidate.userMessage && candidate.reason && candidate.kind) {
    const failure = createDelegateLoginFailure(candidate.reason, {
      detail: detail || candidate.message
    });
    failure.userMessage = candidate.userMessage;
    if (candidate.status) failure.status = candidate.status;
    return failure;
  }

  const message = detail || candidate.message || String(err || '');
  const reason =
    candidate.reason ||
    inferLoginReasonFromMessage(message) ||
    (candidate.status ? `status_${candidate.status}` : 'login_failed');
  const failure = createDelegateLoginFailure(reason, { detail: message });
  if (candidate.status) failure.status = candidate.status;
  return failure;
}

/**
 * Create a delegate login failure error with user-facing text on `userMessage`.
 * Callback handlers can forward `reason`, `kind`, and `userMessage` to the UI.
 */
export function createDelegateLoginFailure(reason, { detail } = {}) {
  const described = loginErrorForReason(reason);
  const error = new Error(detail || `delegate login failed: ${described.reason}`);
  error.reason = described.reason;
  error.kind = described.kind;
  error.userMessage = described.userMessage;
  return error;
}

/**
 * Identity Token lifetime core asks for. A host exchanges the token for its
 * own Core Session at once, and with response_mode=query the token rides in
 * the return URL (logs, history, Referer), so it should not outlive the hop.
 */
export const LOGIN_TOKEN_TTL_SECONDS = 300;

/** A `reason` Delegate knows (why the site sends a person back), or undefined. */
export function returnReason(value) {
  return value === 'access_denied' || value === 'different_account' ? value : undefined;
}

/**
 * Browser URL that starts Identity Token authorize. `min_level` is always 2
 * or more: core signs nobody in below Level 2, so it never asks for less.
 */
export function delegateIdentityUrl({
  delegateUrl,
  domain,
  returnTo,
  prompt,
  reason,
  minLevel,
  maxLevel,
  maxAge,
  fields,
  optionalFields,
  loginLevel,
  loginProviders,
  brand,
  loginHint,
  page,
  nonce,
  state,
  responseMode = 'query',
  expiresIn = LOGIN_TOKEN_TTL_SECONDS
}) {
  if (!delegateUrl) throw new Error('delegateIdentityUrl requires delegateUrl');
  if (!domain) throw new Error('delegateIdentityUrl requires domain (JWT aud / host[:port])');
  if (!returnTo) throw new Error('delegateIdentityUrl requires returnTo');
  const url = new URL('/identity/authorize', delegateUrl);
  url.searchParams.set('domain', domain);
  url.searchParams.set('return_to', returnTo);
  if (prompt) url.searchParams.set('prompt', prompt);
  // Why the site sends a signed-in person back. access_denied: Delegate shows
  // its share screen with a notice in its own words. different_account: it
  // goes straight to picking another account.
  if (returnReason(reason)) url.searchParams.set('reason', reason);
  url.searchParams.set('min_level', String(Math.max(LOGIN_MIN_LEVEL, Number(minLevel) || 0)));
  if (maxLevel !== undefined) url.searchParams.set('max_level', String(maxLevel));
  // How recent a Delegate sign-in this site accepts, in seconds. Omitted:
  // Delegate's default (8 hours). Delegate clamps it to [300, 30 days].
  const age = Math.floor(Number(maxAge));
  if (maxAge != null && Number.isFinite(age) && age > 0) url.searchParams.set('max_age', String(age));
  if (fields) url.searchParams.set('fields', Array.isArray(fields) ? fields.join(',') : fields);
  if (optionalFields) {
    url.searchParams.set(
      'optional_fields',
      Array.isArray(optionalFields) ? optionalFields.join(',') : optionalFields
    );
  }
  // Delegate sign-in screen: 2 adds an email sign-in link; default is trusted providers.
  if (loginLevel !== undefined) url.searchParams.set('login_level', String(loginLevel));
  // Sign-in buttons Delegate offers, in order. Default is Google only; Delegate
  // drops any provider its operator has not enabled.
  const providers = Array.isArray(loginProviders) ? loginProviders.join(',') : loginProviders;
  if (typeof providers === 'string' && providers.trim()) {
    url.searchParams.set('login_providers', providers.trim());
  }
  // Sign-in page and email branding. Delegate stores none of it.
  if (brand?.name) url.searchParams.set('brand_name', brand.name);
  if (brand?.color) url.searchParams.set('brand_color', brand.color);
  if (brand?.logo) url.searchParams.set('brand_logo', brand.logo);
  if (brand?.wordmark) url.searchParams.set('brand_wordmark', brand.wordmark);
  if (brand?.background) url.searchParams.set('brand_background', brand.background);
  if (brand?.text) url.searchParams.set('brand_text', brand.text);
  if (brand?.card) url.searchParams.set('brand_card', brand.card);
  if (brand?.cardText) url.searchParams.set('brand_card_text', brand.cardText);
  if (brand?.font) url.searchParams.set('brand_font', brand.font);
  if (brand?.google) url.searchParams.set('brand_google', brand.google);
  // The visitor's email when the site knows it; Google can skip its account chooser.
  if (typeof loginHint === 'string' && loginHint.trim()) {
    url.searchParams.set('login_hint', loginHint.trim());
  }
  // The page on this site the person returns to after the sign-in. Delegate
  // shows its path (never follows it) so several sign-in tabs can be told apart.
  if (typeof page === 'string' && page) url.searchParams.set('page', page);
  if (nonce) url.searchParams.set('nonce', nonce);
  if (state) url.searchParams.set('state', state);
  if (responseMode) url.searchParams.set('response_mode', responseMode);
  // null leaves the lifetime to Delegate (8 hours by default).
  if (expiresIn != null) url.searchParams.set('expires_in', String(expiresIn));
  return url.toString();
}

/**
 * Normalize site role config to a UUID-keyed registry.
 *
 * Preferred:
 *   roles: { '<segment-uuid>': { name, scopes?, requiredAuth? } }
 *
 * Standard names (auth/roleNames.js), ids derived from the account id:
 *   roles: 'standard'            (requires accountId)
 */
export function normalizeRoleRegistry({ roles, accountId } = {}) {
  const out = {};
  if (roles === 'standard') {
    if (!accountId) throw new Error("roles: 'standard' requires accountId");
    Object.assign(out, standardRoleRegistry(accountId));
  } else if (roles && typeof roles === 'object') {
    for (const [key, cfg] of Object.entries(roles)) {
      if (typeof cfg === 'string') {
        // Accidental legacy shape inside `roles`: name -> uuid
        out[cfg] = { name: key, scopes: [], requiredAuth: {} };
        continue;
      }
      const entry = cfg && typeof cfg === 'object' ? cfg : {};
      out[key] = {
        name: entry.name || key,
        scopes: Array.isArray(entry.scopes) ? entry.scopes : [],
        requiredAuth: entry.requiredAuth && typeof entry.requiredAuth === 'object' ? entry.requiredAuth : {}
      };
    }
  }
  return out;
}

/** Resolve a role_id (UUID) or display name to a registry key. */
export function resolveRoleId(registry, roleIdOrName) {
  if (!roleIdOrName) return null;
  if (registry[roleIdOrName]) return roleIdOrName;
  const needle = String(roleIdOrName).toLowerCase();
  const match = Object.entries(registry).find(
    ([, cfg]) => String(cfg.name || '').toLowerCase() === needle
  );
  return match ? match[0] : null;
}

/** Full origin from an absolute URL, or null when unparseable. */
export function siteOriginFromUrl(value) {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * Login domain for JWT `aud` and DOMAINS_KV keys: host, or host:port when the
 * URL port is non-empty (same as delegate rootPath).
 */
export function domainFromUrl(value) {
  if (!value) return null;
  try {
    const u = new URL(value);
    const host = u.hostname.toLowerCase();
    if (!host) return null;
    return u.port ? `${host}:${u.port}` : host;
  } catch {
    return null;
  }
}

/** True when token looks like a JWT (eyJ header + three segments). */
export function isDelegateIdentityJwt(token) {
  return typeof token === 'string' && token.startsWith('eyJ') && token.split('.').length === 3;
}

/** Classify a login token. Identity Tokens are JWTs; anything else is unknown. */
export function classifyDelegateLoginToken(token) {
  if (isDelegateIdentityJwt(token)) return 'jwt';
  return 'unknown';
}

async function loadDelegateJwks(delegateUrl, { jwks, fetchImpl = fetch } = {}) {
  if (jwks) {
    const set = jwks.keys ? jwks : { keys: Array.isArray(jwks) ? jwks : [jwks] };
    return createLocalJWKSet(set);
  }
  const cacheKey = String(delegateUrl);
  const cached = delegateJwksCache.get(cacheKey);
  if (cached) return cached;
  const url = new URL('/.well-known/jwks.json', delegateUrl).toString();
  const response = await fetchImpl(url);
  if (!response.ok) {
    throw createDelegateLoginFailure('invalid_identity_token', {
      detail: `JWKS fetch failed: ${response.status}`
    });
  }
  let body;
  try {
    body = await response.json();
  } catch {
    throw createDelegateLoginFailure('invalid_identity_token', {
      detail: 'JWKS response is not valid JSON'
    });
  }
  if (!body?.keys) {
    throw createDelegateLoginFailure('invalid_identity_token', {
      detail: 'JWKS response missing keys'
    });
  }
  const local = createLocalJWKSet(body);
  delegateJwksCache.set(cacheKey, local);
  return local;
}

function mapJoseVerifyError(err) {
  if (err instanceof joseErrors.JWTClaimValidationFailed && err.claim === 'aud') {
    return createDelegateLoginFailure('invalid_domain', { detail: err.message });
  }
  return createDelegateLoginFailure('invalid_identity_token', {
    detail: err?.message || 'identity token verification failed'
  });
}

/**
 * Verify a delegate Identity Token (JWT, ES256) via JWKS.
 * Fetches `{delegateUrl}/.well-known/jwks.json` unless `jwks` is passed.
 * Checks alg ES256, iss (default delegateUrl origin), aud === domain, exp (±60s),
 * and `nonce` when one is passed (the value this browser put in the
 * authorize URL; a mismatch is `state_mismatch`).
 *
 * `sub` is the Domain UNID (`domain:hex`): the person on this Domain, and the
 * id an Engine9 API host stores. `fields` holds the values the User shared.
 * `merged_from` is an earlier Domain UNID for the same person.
 */
export async function verifyDelegateIdentityToken({
  token,
  delegateUrl,
  domain,
  jwks,
  issuer,
  nonce,
  fetchImpl = fetch
} = {}) {
  if (!token || typeof token !== 'string') {
    throw createDelegateLoginFailure('invalid_identity_token', {
      detail: 'verifyDelegateIdentityToken requires a token'
    });
  }
  if (!delegateUrl) {
    throw createDelegateLoginFailure('invalid_identity_token', {
      detail: 'verifyDelegateIdentityToken requires delegateUrl'
    });
  }
  if (!domain) {
    throw createDelegateLoginFailure('invalid_domain', {
      detail: 'verifyDelegateIdentityToken requires domain (JWT aud / host[:port])'
    });
  }

  const iss = issuer || siteOriginFromUrl(delegateUrl);
  if (!iss) {
    throw createDelegateLoginFailure('invalid_identity_token', {
      detail: 'verifyDelegateIdentityToken could not determine issuer from delegateUrl'
    });
  }

  const verifyOpts = {
    algorithms: ['ES256'],
    issuer: iss,
    audience: domain,
    clockTolerance: 60
  };

  let keySet;
  try {
    keySet = await loadDelegateJwks(delegateUrl, { jwks, fetchImpl });
  } catch (err) {
    if (err?.reason) throw err;
    throw createDelegateLoginFailure('invalid_identity_token', {
      detail: err?.message || 'JWKS load failed'
    });
  }

  let payload;
  try {
    payload = (await jwtVerify(token, keySet, verifyOpts)).payload;
  } catch (err) {
    if (!jwks && err?.code === 'ERR_JWKS_NO_MATCHING_KEY') {
      delegateJwksCache.delete(String(delegateUrl));
      try {
        const retryKeys = await loadDelegateJwks(delegateUrl, { fetchImpl });
        payload = (await jwtVerify(token, retryKeys, verifyOpts)).payload;
      } catch (retryErr) {
        throw mapJoseVerifyError(retryErr);
      }
    } else {
      throw mapJoseVerifyError(err);
    }
  }

  if (nonce !== undefined && payload?.nonce !== nonce) {
    throw createDelegateLoginFailure('state_mismatch', {
      detail: 'identity token nonce does not match the sign-in this browser started'
    });
  }

  const domainPrefix = `${domain}:`;
  const domainUnid = typeof payload?.sub === 'string' ? payload.sub : '';
  if (!domainUnid.startsWith(domainPrefix) || domainUnid.length === domainPrefix.length) {
    throw createDelegateLoginFailure('invalid_identity_token', {
      detail: 'identity token sub is not a Domain UNID for this domain'
    });
  }
  const mergedFrom =
    typeof payload.merged_from === 'string' &&
    payload.merged_from.startsWith(domainPrefix) &&
    payload.merged_from !== domainUnid
      ? payload.merged_from
      : undefined;

  const rawAuth = payload.auth && typeof payload.auth === 'object' ? payload.auth : {};
  const fields = payload.fields && typeof payload.fields === 'object' ? payload.fields : undefined;
  const emailVerified = fields?.email_verified === true;
  const email = emailVerified && fields?.email ? String(fields.email) : undefined;
  const level = typeof payload.level === 'number' ? payload.level : undefined;
  const amr = Array.isArray(rawAuth.amr) ? rawAuth.amr : [];
  const signInSecondFactor =
    rawAuth.sign_in_second_factor ||
    rawAuth.signInSecondFactor ||
    (amr.includes('mfa') || amr.includes('swk')
      ? amr.find((method) => method === 'mfa' || method === 'swk')
      : undefined);

  const delegateUser = {
    domainUnid,
    mergedFrom,
    email,
    emailVerified,
    auth: {
      signInProvider: rawAuth.provider || rawAuth.signInProvider,
      twoFactor: Boolean(rawAuth.two_factor ?? rawAuth.twoFactor),
      signInSecondFactor,
      authTime: rawAuth.auth_time ?? rawAuth.authTime
    },
    level,
    fields
  };
  return delegateUser;
}


/*
  The address Delegate confirmed for this login, or undefined: only an
  address with email_verified. Level 2 alone can mean a verified phone.
*/
export function delegateConfirmedEmail(delegateUser) {
  return delegateUser?.emailVerified === true && delegateUser.email ? String(delegateUser.email) : undefined;
}

/*
  Find the person a Delegate login signs in as.

  Sign-in starts at Identity Level 2. A token below it stops with
  level_too_low before anything is read or written, in every mode: people
  who do not sign in are never sent to Delegate.

  With person_login (after `e9core upgrade` creates it), the login table
  decides, never dedupe: see auth/logins.js. A first sign-in with no login
  is a new person. A sign-in
  can stop with login_reassigned or login_locked; the thrown failure
  carries `reason`.

  Before the upgrade (loginMode 'legacy'), the lookup from earlier
  releases: a confirmed email through the people pipeline, else the Domain
  UNID (person_id_delegate) with `mergedFrom`. A database with no
  @engine9/schemas/login after the upgrade (loginMode 'off') has no sign-in:
  it stops with sign_in_off and never falls back to dedupe.

  Returns the person_id. See auth/README.md, "Who is signing in".
*/
export async function resolveDelegateLogin({
  worker,
  delegateUser,
  pluginId,
  remoteInputId = 'delegate',
  inputType = 'api',
  person = {},
  readOnly = false
}) {
  if (!worker) throw new Error('resolveDelegatePersonId requires a worker (PersonWorker)');
  if (!delegateUser?.domainUnid) throw new Error('resolveDelegatePersonId requires delegateUser.domainUnid');
  const email = delegateConfirmedEmail(delegateUser);
  if (identityLevel({ level: delegateUser.level, email }) < LOGIN_MIN_LEVEL) {
    throw createDelegateLoginFailure('level_too_low', { detail: `Identity Level ${delegateUser.level ?? 'none'}` });
  }
  const mode = await loginMode(worker);
  if (mode === 'off') throw createDelegateLoginFailure('sign_in_off');
  if (mode === 'on') {
    try {
      return await personForSignIn({
        worker,
        pluginId,
        identity: { subject: delegateUser.domainUnid, mergedFrom: delegateUser.mergedFrom, email, level: delegateUser.level },
        person,
        readOnly,
        remoteInputId,
        inputType
      });
    } catch (e) {
      if (!e?.loginStop) throw e;
      throw createDelegateLoginFailure(e.reason, { detail: e.message });
    }
  }
  if (readOnly) throw new Error('readOnly sign-in lookups need person_login: run e9core upgrade');
  const record = { ...person };
  if (email) {
    record.email = email;
  } else {
    record.delegate_id = delegateUser.domainUnid;
    if (delegateUser.mergedFrom && delegateUser.mergedFrom !== delegateUser.domainUnid) {
      record.delegate_merged_from = delegateUser.mergedFrom;
    }
  }
  const summary = await worker.processPeople({
    pluginId,
    remoteInputId,
    inputType,
    batch: [record]
  });
  const personId = summary.personIds?.[0];
  if (!personId) {
    throw createDelegateLoginFailure('person_resolution_failed', {
      detail: 'delegate person resolution did not produce a person_id'
    });
  }
  return { personId: Number(personId), how: null, foundBy: 'legacy' };
}

/** resolveDelegateLogin, returning the person_id only. */
export async function resolveDelegatePersonId(options) {
  return (await resolveDelegateLogin(options)).personId;
}

/* ---------------------------------------------------------------------------
   Signed local sessions.

   Core has no server-side session storage; the session is a compact
   HMAC-SHA256-signed token in an HttpOnly cookie. The payload carries the
   person_id plus the credential level reported by delegate.

   Every token names its purpose (`typ`). A reader accepts only its own
   purpose, so a sign-in cookie, or anything else a host signs with the same
   secret, is never read as a session.
--------------------------------------------------------------------------- */

export const SESSION_TOKEN_TYPE = 'e9.session';
export const LOGIN_REQUEST_TOKEN_TYPE = 'e9.login';
/** A sign-in link an admin emails (createSignInLink). Never accepted as a session. */
export const SIGN_IN_LINK_TOKEN_TYPE = 'e9.signin_link';
/** How long a sign-in link works by default, and at most. */
export const SIGN_IN_LINK_SECONDS = 24 * 3600;
export const SIGN_IN_LINK_MAX_SECONDS = 7 * 24 * 3600;

function randomToken() {
  return crypto.randomBytes(16).toString('base64url');
}

/**
 * Create a signed token. `payload` is any JSON-serializable object; `typ`,
 * `iat` and `exp` (unix ms) are added, and a session also gets a random `sid`.
 */
export function createSessionToken(payload, { secret, ttlSeconds = 86400, typ = SESSION_TOKEN_TYPE }) {
  if (!secret) throw new Error('createSessionToken requires a secret');
  const now = Date.now();
  const body = { ...payload, typ, iat: now, exp: now + ttlSeconds * 1000 };
  if (typ === SESSION_TOKEN_TYPE && !body.sid) body.sid = randomToken();
  const encoded = base64urlEncode(JSON.stringify(body));
  return `${encoded}.${signPayload(encoded, secret)}`;
}

/**
 * Verify a signed token of one purpose; returns the payload or null when
 * invalid, expired, or of another purpose (a token without `typ` has none).
 */
export function verifySessionToken(token, { secret, typ = SESSION_TOKEN_TYPE }) {
  if (!secret) throw new Error('verifySessionToken requires a secret');
  const parts = splitSignedToken(token);
  if (!parts) return null;
  if (!verifySignedPayload(parts.encoded, parts.signature, [secret])) return null;
  let payload;
  try {
    payload = JSON.parse(base64urlDecode(parts.encoded));
  } catch {
    return null;
  }
  if (!payload || typeof payload.exp !== 'number' || payload.exp <= Date.now()) return null;
  if (payload.typ !== typ) return null;
  return payload;
}

/** One cookie's value from a Cookie request header, or null. */
export function readCookie(cookieHeader, name) {
  for (const part of String(cookieHeader || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/**
 * Set-Cookie header value for a host-delivered Core Session.
 * Cookie clear on logout is the host's job (this helper only mints).
 */
export function createSessionCookieHeaders(
  token,
  { cookieName = 'session', maxAge = 86400, secure, sameSite = 'lax', path = '/' } = {}
) {
  const parts = [
    `${cookieName}=${token}`,
    `Max-Age=${maxAge}`,
    `Path=${path}`,
    `SameSite=${sameSite}`,
    'HttpOnly'
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/* ---------------------------------------------------------------------------
   Session shape helpers (pure -- no worker or secrets required).

   A delegate session payload is:
     { personId, roles: [role_id...], domainUnid, email?, level?,
       auth: { signInProvider?, twoFactor?, signInSecondFactor?, authTime? },
       typ, sid, iat, exp }

   `roles` is an array of role_id values (segment UUIDs) copied from
   person_segment when the token was minted. Helpers below only inspect that
   copy: use them for what to show, and rolesForPerson() for a privileged
   decision (see auth/README.md, "Permissions").
--------------------------------------------------------------------------- */

/** True when the session holds any of the given role_ids (segment UUIDs). */
export function sessionHasRole(session, ...roleIds) {
  if (!session || !Array.isArray(session.roles)) return false;
  return roleIds.some((roleId) => session.roles.includes(roleId));
}

/** First role_id from the site's roleOrder present on the session, or null. */
export function sessionPrimaryRole(session, roleOrder = []) {
  if (!session || !Array.isArray(session.roles)) return null;
  return roleOrder.find((roleId) => session.roles.includes(roleId)) ?? null;
}

/** Logged in, but the site has not assigned any roles on this session yet. */
export function sessionNeedsRole(session) {
  return Boolean(session && Array.isArray(session.roles) && session.roles.length === 0);
}

/*
  Everything a core deployment needs for delegate authentication, bundled:

    const auth = createDelegateAuth({
      worker,                      // PersonWorker bound to the deployment DB
      delegateUrl,                 // e.g. https://delegate.network
      domain,                    // JWT aud host[:port] (optional; else domainFromUrl(returnTo))
      sessionSecret,               // HMAC key for the local session cookie
      pluginId,                    // plugin used for person pipeline writes
      remoteInputId: 'delegate',   // input the delegate logins record under
      // Preferred — role_id === segment UUID:
      roles: {
        '<segment-uuid>': { name: 'Admin', scopes: ['admin'], requiredAuth: { minLevel: 2 } }
      },
      superadmins,                 // optional: emails (array, or a function read on each
                                   // request) that act as this account's admin role
      sessionTtlSeconds: 86400,
      sessionRevocations: null     // KV-like { get, put } for logout()
    });

    auth.beginLogin({ returnTo, cookie?, ... })   // { url, cookies, cookie, state, nonce }
    auth.beginLoginRequest({ cookie?, secure? })  // { cookies, cookie, state, nonce }: the same, no URL (popup)
    await auth.finishLogin(token, { state, cookie })  // checks state + nonce
    auth.identityUrl({ returnTo, prompt?, reason?, minLevel?, maxAge?, loginLevel?, loginProviders?, brand?, loginHint? })
    await auth.login(token, { nonce? })     // Identity Token JWT
    await auth.verifyIdentityToken(jwt)
    auth.verify(sessionToken)               // signature, purpose, expiry
    await auth.verifySession(sessionToken)  // + revocation
    await auth.logout(sessionToken)         // revoke until it would expire
    auth.issueToken(session)
    await auth.rolesForPerson(id)           // role_ids from person_segment, now
    await auth.rolesForSession(session)     // the same, plus admin for a superadmin
    await auth.grantRole(id, roleId, opts?)
    await auth.changeRole({ personId, roleId, exclusive?, session? })
    await auth.ensureSegments()             // create segment rows for the registry
    await auth.addPeople({ role, emails?, personIds? })     // membership by email
    await auth.removePeople({ role, emails?, personIds? })
    await auth.members({ role })            // [{ person_id, emails }]
    auth.roleRegistry                       // normalized UUID-keyed map

    roles: 'standard' uses the canonical names in auth/roleNames.js
    (admin) with ids derived from worker.accountHandle
    (see auth/roles.js). Other role names are site-specific.

  loadRolesOnLogin (default true): when false, login() always returns
  session.roles = [] so the site can re-prompt role selection every login.

  A session's roles are a copy made when the token was minted. Removing
  someone from a role does not change a token they already hold, so a
  privileged decision reads person_segment with rolesForPerson().
*/
export function createDelegateAuth({
  worker,
  delegateUrl,
  sessionSecret,
  sessionTtlSeconds = 86400,
  pluginId,
  remoteInputId = 'delegate',
  inputType = 'api',
  roles,
  superadmins = null,
  loadRolesOnLogin = true,
  sessionRevocations = null,
  fetchImpl = fetch,
  domain,
  issuer,
  jwks
}) {
  if (!worker) throw new Error('createDelegateAuth requires a worker (PersonWorker)');
  if (!sessionSecret) throw new Error('createDelegateAuth requires a sessionSecret');
  const secretProblem = signingSecretProblem(sessionSecret);
  if (secretProblem) throw new Error(signingSecretMessage('sessionSecret (SESSION_SECRET)', secretProblem));
  // Role and admin-segment ids are namespaced under the account's permanent
  // handle, never the mutable account id (see auth/roles.js).
  const accountId = worker.accountHandle;
  const roleRegistry = normalizeRoleRegistry({ roles, accountId });
  /* Superadmins act as this account's `admin` role. Make sure the registry
     knows that role even when the site listed its own roles. */
  const superadminRoleId = superadmins && accountId ? roleSegmentId(accountId, ROLE_NAMES.ADMIN) : null;
  if (superadminRoleId && !roleRegistry[superadminRoleId]) {
    roleRegistry[superadminRoleId] = {
      name: ROLE_NAMES.ADMIN,
      scopes: ['admin'],
      requiredAuth: { minLevel: 3 }
    };
  }
  const roleIds = Object.keys(roleRegistry);

  /* A superadmin (a verified email on the list, Identity Level 3 or more)
     holds the admin role first in `roles`. Re-evaluated on every verify,
     and never written to person_segment or into a token, so removing an
     email from the list ends it on the next request. */
  function withSuperadmin(session) {
    if (!session || !superadminRoleId) return session;
    if (!isSuperadmin(superadmins, session.email, session.level)) return session;
    const roles = Array.isArray(session.roles) ? session.roles : [];
    const held = roles.filter((id) => id !== superadminRoleId);
    // `superadmin` marks the role as granted by the list (not person_segment)
    // so issueToken leaves it out of the token.
    return {
      ...session,
      roles: [superadminRoleId, ...held],
      superadmin: !roles.includes(superadminRoleId) || session.superadmin === true
    };
  }

  function requireRoleId(roleIdOrName, fn) {
    const roleId = resolveRoleId(roleRegistry, roleIdOrName);
    if (!roleId) {
      throw new Error(
        `${fn}: unknown role '${roleIdOrName}' -- configured roles: ${
          roleIds.map((id) => `${roleRegistry[id].name} (${id})`).join(', ') || '(none)'
        }`
      );
    }
    return roleId;
  }

  /* Membership management. A "user" is a person in a role segment; these
     add or remove that membership by email (creating the person when new)
     or by person_id. Emails are the key: Delegate login with a verified
     email later merges into the same person. */
  async function addPeople({ role, emails, personIds } = {}) {
    const segmentId = requireRoleId(role, 'addPeople');
    return addPeopleToSegment({ worker, pluginId, segmentId, emails, personIds, remoteInputId, login: true });
  }

  async function removePeople({ role, emails, personIds } = {}) {
    const segmentId = requireRoleId(role, 'removePeople');
    return removePeopleFromSegment({ worker, segmentId, emails, personIds, login: true });
  }

  async function members({ role } = {}) {
    const segmentId = requireRoleId(role, 'members');
    return listSegmentMembers({ worker, segmentId });
  }

  /* Create the segment rows behind the registry (idempotent). Only the
     standard registry has account-derived ids; explicit registries name
     segments the site created itself. */
  async function ensureSegments() {
    if (roles !== 'standard') {
      throw new Error("ensureSegments applies to roles: 'standard'; explicit registries own their segment rows");
    }
    await ensureRoleSegments({ worker, accountId });
    return roleRegistry;
  }

  async function rolesForPerson(personId) {
    if (roleIds.length === 0) return [];
    const { data } = await worker.query({
      sql: `select segment_id from person_segment where person_id=? and segment_id in (${roleIds.map(() => '?').join(',')})`,
      values: [personId, ...roleIds]
    });
    const found = new Set(data.map((row) => row.segment_id));
    return roleIds.filter((id) => found.has(id));
  }

  /* Roles this session holds now: person_segment, plus the admin role when
     its verified email is a superadmin. Use this, not rolesForPerson, for a
     privileged decision on a session. */
  /* person_segment roles this session holds now, without the superadmin list. */
  async function heldRolesForSession(session) {
    if (!session || !Number.isInteger(session.personId)) return [];
    // With person_login, roles come through the login this session signed in
    // with. Without it (not upgraded, or no login plugin), as before: the
    // person's person_segment rows.
    return (await loginTableReady(worker)) ? loginRoleIds({ worker, session, roleIds }) : rolesForPerson(session.personId);
  }

  async function rolesForSession(session) {
    if (!session) return [];
    return withSuperadmin({ ...session, roles: await heldRolesForSession(session) }).roles;
  }

  /*
    A session read from a token, with its roles read again now (PL-8, PL-9):
    the copy inside the token is never used for a decision. A Core Session
    lasts a day; a locked or retired login, or a removed role, takes effect
    on the next request.

    Only on a database with person_login (@engine9/schemas/login). Without
    it the session is returned unchanged, as before that plugin existed, so
    a site without sign-in, and a host that issues its own Core Sessions
    there, see no difference.
  */
  async function refreshSession(session) {
    if (!session) return session;
    if (!(await loginTableReady(worker))) return session;
    const { superadmin: _s, ...rest } = session;
    return withSuperadmin({ ...rest, roles: await heldRolesForSession(session) });
  }

  async function grantRole(personId, roleIdOrName, { exclusive = false } = {}) {
    const roleId = resolveRoleId(roleRegistry, roleIdOrName);
    if (!roleId) {
      throw new Error(
        `Unknown role '${roleIdOrName}' -- configured role_ids: ${roleIds.join(', ') || '(none)'}`
      );
    }
    if (exclusive) {
      const otherIds = roleIds.filter((id) => id !== roleId);
      if (otherIds.length > 0) {
        await worker.query({
          sql: `delete from person_segment where person_id=? and segment_id in (${otherIds.map(() => '?').join(',')})`,
          values: [personId, ...otherIds]
        });
      }
    }
    await worker.upsertArray({
      table: 'person_segment',
      array: [{ person_id: personId, segment_id: roleId }]
    });
    return rolesForPerson(personId);
  }

  function issueToken(session) {
    const { typ: _typ, sid: _sid, iat: _iat, exp: _exp, superadmin, ...rest } = session || {};
    if (superadmin && superadminRoleId && Array.isArray(rest.roles)) {
      rest.roles = rest.roles.filter((id) => id !== superadminRoleId);
    }
    return createSessionToken(rest, { secret: sessionSecret, ttlSeconds: sessionTtlSeconds });
  }

  function verify(token) {
    const payload = verifySessionToken(token, { secret: sessionSecret });
    if (!payload || !Number.isInteger(payload.personId)) return null;
    // A sign-in below Level 2 (from an earlier release) is not a sign-in.
    if (typeof payload.level === 'number' && payload.level < LOGIN_MIN_LEVEL) return null;
    return withSuperadmin({
      personId: payload.personId,
      roles: Array.isArray(payload.roles) ? payload.roles.filter((id) => typeof id === 'string') : [],
      domainUnid: payload.domainUnid,
      email: payload.email,
      auth: payload.auth && typeof payload.auth === 'object' ? payload.auth : {},
      sid: payload.sid,
      iat: payload.iat,
      exp: payload.exp,
      level: payload.level
    });
  }

  const revokedKey = (sid) => `e9:revoked-session:${sid}`;

  /** verify(), then null when the session was logged out (sessionRevocations). */
  async function verifySession(token) {
    const session = verify(token);
    if (!session) return null;
    if (sessionRevocations && session.sid && (await sessionRevocations.get(revokedKey(session.sid)))) {
      return null;
    }
    return session;
  }

  /** Record the session as ended until it would have expired. No-op without sessionRevocations. */
  async function logout(token) {
    const session = verify(token);
    if (!session?.sid || !sessionRevocations) return false;
    const ttl = Math.max(60, Math.ceil((session.exp - Date.now()) / 1000));
    await sessionRevocations.put(revokedKey(session.sid), '1', { expirationTtl: ttl });
    return true;
  }

  /*
    `opts.domain` overrides; else the constructor `domain`; else
    `opts.fallbackDomain` (the request's Origin/Host, supplied by createApi so
    a same-platform site needs no domain configuration).
  */
  async function verifyIdentityToken(token, opts = {}) {
    return verifyDelegateIdentityToken({
      token,
      delegateUrl,
      domain: opts.domain || domain || opts.fallbackDomain,
      jwks: opts.jwks || jwks,
      issuer: opts.issuer || issuer,
      fetchImpl
    });
  }

  /**
   * Change the person's role (person_segment + optional re-signed session).
   * roleId must be a configured segment UUID (or legacy display name).
   */
  async function changeRole({ personId, roleId, exclusive = true, session = null } = {}) {
    if (!personId) throw new Error('changeRole requires personId');
    if (!roleId) throw new Error('changeRole requires roleId');
    const nextRoles = await grantRole(personId, roleId, { exclusive });
    const nextSession = session
      ? { ...session, personId, roles: nextRoles }
      : { personId, roles: nextRoles, auth: {} };
    return {
      roles: nextRoles,
      session: nextSession,
      token: issueToken(nextSession)
    };
  }

  function identityUrl({
    returnTo,
    prompt,
    reason,
    minLevel,
    maxLevel,
    maxAge,
    fields,
    optionalFields,
    loginLevel,
    loginProviders,
    brand,
    loginHint,
    page,
    nonce,
    state,
    responseMode,
    expiresIn
  } = {}) {
    return delegateIdentityUrl({
      delegateUrl,
      domain: domain || domainFromUrl(returnTo),
      returnTo,
      prompt,
      reason,
      minLevel,
      maxLevel,
      maxAge,
      fields,
      optionalFields,
      loginLevel,
      loginProviders,
      brand,
      loginHint,
      page,
      nonce,
      state,
      responseMode,
      ...(expiresIn !== undefined ? { expiresIn } : {})
    });
  }

  const LOGIN_REQUEST_TTL_SECONDS = 600;
  // Sign-ins one browser can have in progress. The size limit keeps the Cookie
  // header far below what servers accept (16 KB in Node) with long return paths.
  const MAX_LOGIN_REQUESTS = 5;
  const MAX_LOGIN_REQUESTS_LENGTH = 4096;
  // What randomToken() makes. `state` comes back in a URL and names a cookie,
  // so nothing else may reach a Set-Cookie header.
  const LOGIN_STATE = /^[A-Za-z0-9_-]{22}$/;

  function clearCookieHeader(cookieName, secure) {
    return `${cookieName}=; Max-Age=0; Path=/; SameSite=Lax; HttpOnly${secure ? '; Secure' : ''}`;
  }

  function openLoginRequest(raw) {
    return raw ? verifySessionToken(raw, { secret: sessionSecret, typ: LOGIN_REQUEST_TOKEN_TYPE }) : null;
  }

  /*
    The sign-in in progress that `state` names, and the Set-Cookie header that
    ends it. Each sign-in has its own cookie, `<cookieName>_<state>`, so
    several tabs can sign in at once. A cookie named `cookieName` alone is one
    an earlier release issued. With no match, `pending` is null and
    `clearCookie` touches no other sign-in's cookie.
  */
  function findLoginRequest({ cookie, state, cookieName, secure }) {
    const ownName = `${cookieName}_${LOGIN_STATE.test(state) ? state : ''}`;
    for (const name of [ownName, cookieName]) {
      const pending = openLoginRequest(readCookie(cookie, name));
      if (pending && state && pending.state === state) {
        return { pending, clearCookie: clearCookieHeader(name, Boolean(secure)) };
      }
    }
    return { pending: null, clearCookie: clearCookieHeader(ownName, Boolean(secure)) };
  }

  /* Set-Cookie headers that end the oldest sign-ins in progress, so a new cookie of `length` fits the limits. */
  function trimLoginRequests({ cookie, cookieName, secure, length }) {
    const requests = [];
    for (const part of String(cookie || '').split(';')) {
      const text = part.trim();
      const name = text.slice(0, Math.max(text.indexOf('='), 0));
      if (!name.startsWith(`${cookieName}_`) || !LOGIN_STATE.test(name.slice(cookieName.length + 1))) continue;
      requests.push({ name, length: text.length, iat: openLoginRequest(text.slice(name.length + 1))?.iat ?? 0 });
    }
    // Newest first. Browsers send older cookies first, which settles a tie.
    requests.reverse().sort((a, b) => b.iat - a.iat);
    let total = length;
    let full = false;
    return requests
      .filter((request, i) => {
        total += request.length;
        full ||= !request.iat || i + 1 >= MAX_LOGIN_REQUESTS || total > MAX_LOGIN_REQUESTS_LENGTH;
        return full;
      })
      .map(({ name }) => clearCookieHeader(name, secure));
  }

  /*
    A sign-in request bound to this browser, without a Delegate URL: a fresh
    state and nonce, and `cookie`, the Set-Cookie header that holds them
    (signed and tagged so nothing else reads as one). The Identity Token that
    finishes it must carry this nonce, so a token from anywhere else (another
    browser, a log, an older attempt) cannot be exchanged for a session.

    beginLogin adds the URL for a redirect. `POST /auth/begin` returns
    `state` and `nonce` to page JavaScript (`@engine9/id`), which puts them
    on its popup request; `POST /auth/login` with `cookie: true` finishes it.

    Pass the request's Cookie header as `cookie` to limit how many sign-ins
    pile up, and send every header in `cookies`: the new sign-in's (also
    `cookie`), then one for each old sign-in that is dropped.
  */
  function beginLoginRequest({ cookie: cookieHeader, cookieName = 'e9_login', secure = false, data } = {}) {
    const state = randomToken();
    const nonce = randomToken();
    // `data` (JSON) rides in the signed cookie and comes back from finishLogin, so a
    // callback can know where to send the browser without trusting its query string.
    const value = createSessionToken(
      { state, nonce, ...(data === undefined ? {} : { data }) },
      { secret: sessionSecret, ttlSeconds: LOGIN_REQUEST_TTL_SECONDS, typ: LOGIN_REQUEST_TOKEN_TYPE }
    );
    const name = `${cookieName}_${state}`;
    const isSecure = Boolean(secure);
    const cookie = createSessionCookieHeaders(value, {
      cookieName: name,
      maxAge: LOGIN_REQUEST_TTL_SECONDS,
      secure: isSecure
    });
    const dropped = trimLoginRequests({
      cookie: cookieHeader,
      cookieName,
      secure: isSecure,
      length: name.length + 1 + value.length
    });
    return { state, nonce, cookie, cookies: [cookie, ...dropped] };
  }

  /*
    Start a redirect sign-in bound to this browser. Send the browser to `url`
    with `cookies` as its Set-Cookie headers.
  */
  function beginLogin({ returnTo, cookie, cookieName = 'e9_login', secure, data, ...urlOptions } = {}) {
    const isSecure = secure ?? String(returnTo || '').startsWith('https:');
    const request = beginLoginRequest({ cookie, cookieName, secure: isSecure, data });
    return {
      url: identityUrl({ ...urlOptions, returnTo, state: request.state, nonce: request.nonce }),
      ...request
    };
  }

  /*
    The sign-in this browser started, from its cookie and the return's `state`:
    `{ data, clearCookie }` (what beginLogin kept, and the Set-Cookie header
    that ends this sign-in), or null when there is none or `state` is not one
    this browser started. Reads only; it does not finish anything.
    Used for a return that carries `error=` instead of a token.
  */
  function readLoginRequest({ cookie, state, cookieName = 'e9_login', secure } = {}) {
    const { pending, clearCookie } = findLoginRequest({ cookie, state, cookieName, secure });
    return pending ? { data: pending.data, clearCookie } : null;
  }

  /*
    Finish a sign-in from the return URL's `delegate_token` and `state`, and
    the request's Cookie header. A return this browser did not start (no
    cookie, other state, other nonce) throws `state_mismatch`: send the
    browser to sign in again, do not show an error. Always send
    `clearCookie` (also on the thrown error) so the request is used once; it
    never ends another sign-in this browser has in progress.
  */
  async function finishLogin(token, { state, cookie, cookieName = 'e9_login', secure, ...loginOptions } = {}) {
    const { pending, clearCookie } = findLoginRequest({ cookie, state, cookieName, secure });
    if (!pending) {
      const failure = createDelegateLoginFailure('state_mismatch', {
        detail: 'this browser has no sign-in in progress with this state'
      });
      failure.clearCookie = clearCookie;
      throw failure;
    }
    try {
      const result = await login(token, { ...loginOptions, nonce: pending.nonce });
      return { ...result, clearCookie, data: pending.data };
    } catch (err) {
      if (err && typeof err === 'object') err.clearCookie = clearCookie;
      throw err;
    }
  }

  /*
    Add a sign-in address (the Login button's "Add a sign-in address"). The
    signed-in `session` proves the current account; the token, from a
    sign-in this browser started (state, nonce, e9_login cookie, as
    finishLogin), proves the new one. Both logins of the new account go on
    the session's person. Returns { ok, person_id } or { refused, error }.
  */
  async function finishAddAddress(token, { state, cookie, cookieName = 'e9_login', secure, session, returnTo, domain: domainOverride, fallbackDomain } = {}) {
    const { pending, clearCookie } = findLoginRequest({ cookie, state, cookieName, secure });
    if (!pending) {
      const failure = createDelegateLoginFailure('state_mismatch', { detail: 'this browser has no sign-in in progress with this state' });
      failure.clearCookie = clearCookie;
      throw failure;
    }
    const mode = await loginMode(worker);
    if (mode === 'off') return { refused: 'sign_in_off', error: SIGN_IN_OFF_MESSAGE, clearCookie };
    if (mode !== 'on') return { refused: 'not_upgraded', error: 'This site has not run e9core upgrade yet.', clearCookie };
    const delegateUser = await verifyDelegateIdentityToken({
      token,
      delegateUrl,
      domain: domainOverride || domain || domainFromUrl(returnTo) || fallbackDomain,
      jwks,
      issuer,
      nonce: pending.nonce,
      fetchImpl
    });
    const result = await addSignInAddress({
      worker,
      session,
      identity: {
        subject: delegateUser.domainUnid,
        email: delegateConfirmedEmail(delegateUser),
        level: delegateUser.level
      }
    });
    return { ...result, clearCookie };
  }

  /*
    Login from an Identity Token JWT. aud is `domain` (login option, else the
    constructor), else domainFromUrl(returnTo), else `fallbackDomain` (the
    request's own Origin/Host — what `@engine9/id` used as the Domain when the
    page and the API share one origin).
  */
  async function login(
    token,
    { person = {}, returnTo, domain: domainOverride, fallbackDomain, nonce } = {}
  ) {
    if (classifyDelegateLoginToken(token) !== 'jwt') {
      throw createDelegateLoginFailure('invalid_identity_token', {
        detail: 'login requires an Identity Token'
      });
    }
    const jwtDomain = domainOverride || domain || domainFromUrl(returnTo) || fallbackDomain;
    const delegateUser = await verifyDelegateIdentityToken({
      token,
      delegateUrl,
      domain: jwtDomain,
      jwks,
      issuer,
      nonce,
      fetchImpl
    });

    const { personId } = await resolveDelegateLogin({
      worker,
      delegateUser,
      pluginId,
      remoteInputId,
      inputType,
      person
    });
    const base = { personId, domainUnid: delegateUser.domainUnid, email: delegateUser.email, level: delegateUser.level };
    const sessionRoles = loadRolesOnLogin
      ? (await loginTableReady(worker))
        ? await loginRoleIds({ worker, session: base, roleIds })
        : await rolesForPerson(personId)
      : [];
    const session = {
      personId,
      roles: sessionRoles,
      domainUnid: delegateUser.domainUnid,
      email: delegateUser.email,
      auth: {
        signInProvider: delegateUser.auth?.signInProvider,
        twoFactor: delegateUser.auth?.twoFactor,
        signInSecondFactor: delegateUser.auth?.signInSecondFactor,
        authTime: delegateUser.auth?.authTime
      },
      level: delegateUser.level
    };
    // The token carries person_segment roles only; the superadmin role is
    // added on the returned session and on every later verify().
    return { session: withSuperadmin(session), token: issueToken(session), delegateUser };
  }

  /*
    Sign-in links: an admin emails a person a link that signs them in
    without Delegate. Core makes and checks it with SESSION_SECRET (it is
    core's own, never an outside sender's); `login: true` and its own token
    type keep it apart from sessions and link tokens. It works once, for an
    address with an active login (auth/logins.js, signInLinkTarget), and
    the session is Identity Level 2.
  */
  async function createSignInLink({ email, next, ttlSeconds = SIGN_IN_LINK_SECONDS, audit, actor } = {}) {
    const seconds = Math.min(Math.max(Math.floor(Number(ttlSeconds) || SIGN_IN_LINK_SECONDS), 60), SIGN_IN_LINK_MAX_SECONDS);
    const expiresAt = new Date(Date.now() + seconds * 1000).toISOString();
    const target = await signInLinkTarget({ worker, email, audit, actor, expiresAt });
    const token = createSessionToken(
      { login: true, email: target.email, after: target.stamp, ...(next ? { next: String(next) } : {}) },
      { secret: sessionSecret, ttlSeconds: seconds, typ: SIGN_IN_LINK_TOKEN_TYPE }
    );
    return { token, email: target.email, person_id: target.personId, expires_at: expiresAt };
  }

  /** A sign-in link's contents ({ email, next? }) when it is genuine and unexpired, else null. Reads nothing. */
  function readSignInLink(token) {
    const link = token ? verifySessionToken(String(token), { secret: sessionSecret, typ: SIGN_IN_LINK_TOKEN_TYPE }) : null;
    return link && link.login === true && typeof link.email === 'string' ? link : null;
  }

  /** Use a sign-in link: { session, token, next }. Throws a login failure with `reason`. */
  async function finishSignInLink(token) {
    const link = readSignInLink(token);
    if (!link) throw createDelegateLoginFailure('link_invalid');
    let personId;
    try {
      ({ personId } = await useSignInLink({ worker, email: link.email, stamp: link.after ?? null }));
    } catch (e) {
      if (e?.reason) throw createDelegateLoginFailure(e.reason, { detail: e.message });
      throw e;
    }
    const session = {
      personId,
      roles: [],
      email: link.email,
      auth: { signInProvider: 'email_link', twoFactor: false },
      level: LOGIN_MIN_LEVEL
    };
    if (loadRolesOnLogin) session.roles = await loginRoleIds({ worker, session, roleIds });
    return { session: withSuperadmin(session), token: issueToken(session), next: link.next };
  }

  return {
    /** The Delegate host this provider verifies tokens from (the browser must use the same). */
    delegateUrl,
    identityUrl,
    beginLogin,
    beginLoginRequest,
    finishLogin,
    finishAddAddress,
    readLoginRequest,
    createSignInLink,
    readSignInLink,
    finishSignInLink,
    login,
    verify,
    verifySession,
    logout,
    verifyIdentityToken,
    issueToken,
    withSuperadmin,
    rolesForSession,
    heldRolesForSession,
    refreshSession,
    rolesForPerson,
    grantRole,
    changeRole,
    addPeople,
    removePeople,
    members,
    ensureSegments,
    roleRegistry
  };
}

export default {
  createDelegateLoginFailure,
  normalizeDelegateLoginFailure,
  delegateIdentityUrl,
  verifyDelegateIdentityToken,
  isDelegateIdentityJwt,
  classifyDelegateLoginToken,
  siteOriginFromUrl,
  domainFromUrl,
  resolveDelegatePersonId,
  delegateConfirmedEmail,
  createSessionToken,
  verifySessionToken,
  readCookie,
  createSessionCookieHeaders,
  sessionHasRole,
  sessionPrimaryRole,
  sessionNeedsRole,
  normalizeRoleRegistry,
  resolveRoleId,
  createDelegateAuth
};
