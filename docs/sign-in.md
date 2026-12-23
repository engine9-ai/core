# Sign-in on a site: the recommended way

**This is the recommended way to sign people in on any site that uses
`@engine9/core` for authentication.** One session, the HttpOnly `e9_session`
cookie, set by core however the person signs in, and one gate,
`requireRole`, on the server. The site writes no sign-in route, keeps no
session of its own, and makes no access decision in the browser.

The reference implementation is
[`demo-festival`](https://github.com/engine9-ai/demo-festival). Copy it.

Core already handles the cases that are easy to get wrong. The worst of
those is a signed-in person who lacks access and is sent back to sign in.
Delegate remembers the address they shared, returns the same one at once,
and they go round with nothing on screen.

**If the site uses Delegate login, use the default Login button**
([step 2](#2-add-the-login-button)): two lines in the page header, served by
core with the site's own key. It is what `demo-festival` ships, and every
case below is already handled in it. Build your own only for a need the button
cannot meet. If you do, follow [If you build your own](#if-you-build-your-own).

**Sign-in needs the login plugin in the site's database.** Core decides who
someone is from `@engine9/schemas/login`: the `person_login` table, the
list of who can sign in and as which person. It is not one of the required
plugins, because a data-only database never signs anyone in, and no
edition includes it: a site that signs people in adds it on purpose.
Without it, core refuses every sign-in (`sign_in_off`): `/api/auth/start`
shows "This site does not have sign-in yet", the Login button says the same,
and `e9core status` fails `login.table`. A new site lists it in `package.json` after the edition, so setup puts
it in every database it creates:

```json
"engine9": { "install": ["@engine9/schemas/editions/contact", "@engine9/schemas/login"] }
```

Add it to an existing database, and copy today's admins into it, with:

```bash
npx e9core upgrade --plugin @engine9/schemas/login --url https://www.example.com
```

A site set up in GitHub only runs the deploy workflow by hand with command
`upgrade` and options `--plugin @engine9/schemas/login`.

**Sign-in starts at Identity Level 2**, a confirmed email address or phone.
Core always asks Delegate for at least Level 2 (a lower
`signIn.minLevel` is raised to 2) and refuses a token or a session below
it (`level_too_low`). Delegate is for people who sign in. People who do
not sign in never go there, even in large numbers: when an email asks two
million people to sign a petition, the email provider's plugin imports
each send and click with the address (or the provider's id for it), and
the petition form posts the address with the public key. Dedupe files all
three on the same person, with no sign-in and no call to Delegate. A
one-click petition, where nobody types an address, carries a link token
from the sender ([link-tokens.md](link-tokens.md)).

**How recent a sign-in counts** is `signIn.maxAge`, in seconds. A person
stays signed in to Delegate for up to 30 days; a site that sets nothing
accepts a Delegate sign-in up to 8 hours old, and anyone older goes through
Google (or their provider) again on the way back. Set less for a site that
should see a recent sign-in (`3600` for an admin tool), more for one whose
visitors return now and then (`2592000`, 30 days, for a campaign). Delegate
keeps it between 300 seconds and 30 days. It applies when core sends someone
to Delegate; a core session already set lasts `signIn.sessionTtlSeconds`.

## Who does what

| Layer | Owns | Never does |
| --- | --- | --- |
| **Delegate** | Who the person is: the provider sign-in, which address they share with your Domain (the Grant), the share screen. Signs the Identity Token | Know your people, roles, or pages |
| **`@engine9/core`** (your server) | Turning a sign-in into a `person_id` and roles. The session cookie (`e9_session`). Deciding access: signed out (401), signed in without access (403), allowed. The links that fix each one | Show your site's UI |
| **`@engine9/id`** (the browser) | UI: the Login widget, soft `data-e9-*` content by Identity Level, the "Change your Delegate information" button. With `core.session: 'cookie'`, it asks core to start and finish each sign-in | Decide access, or hold a session token. Anything it hides is layout, not security |
| **Your site** | Mounting core's routes, calling the gate before serving private pages and API routes, and rendering what the gate returns | Re-implement any row above |

The rule of thumb: **the server decides, the browser shows.** If a page or
an API route must be private, core's gate runs before it on the server. If
the browser needs to know whether to show an Admin link, it reads
`/api/auth/me`. It does not make the decision itself.

## The recommended setup

### 1. Mount core

Mount core under `/api` on the same host as your pages, with
`delegate: { sessionSecret }` (or your own `delegateAuth`), your roles
(`roles: 'standard'` gives you `admin`), and what Delegate should ask for in
`config.signIn`:

```js
createApi({
  worker,
  keyStore,
  delegate: { sessionSecret: env.SESSION_SECRET },
  config: {
    roles: 'standard',
    signIn: { minLevel: 2, fields: ['display_name', 'email'], brand: { name: 'My Site' } },
  },
});
```

That serves every route below. Nothing in this guide needs a route of your
own.

### 2. Add the Login button

**Do this first.** The `@engine9/id` Login widget is the default way to use
Delegate, and the button in `demo-festival`'s header. One button shows
**Login** or who is signed in; one dialog logs in, switches the email
address the site sees, changes role, and logs out. Put it in the header of
every page:

```html
<span data-e9-login-widget></span>
<script src="/api/auth/login.js" defer></script>
```

Core serves `GET /api/auth/login.js` (no API key; a script tag cannot send
one). It loads `@engine9/id` from unpkg, unless the page already loaded
`window.engine9Id`, and calls `loginWidget` on a client with
`core: { session: 'cookie' }`. Its `onLogin` calls `id.core.login()`, so core
sets `e9_session`. A visitor already signed in (another tab, or the link in
step 3) shows as signed in, from `/api/auth/me`.

- **The public key** comes from the site's own environment
  (`E9_PUBLIC_API_KEY`), so no one copies it. A site set up only in GitHub and
  Cloudflare never sees its keys ([no-command-line.md](no-command-line.md));
  this is how its pages get one. It is the same key any page using
  `@engine9/id` carries: it adds people and logs in, nothing else.
- **What Delegate asks for** is `config.signIn`, the same settings as
  `/api/auth/start`: `minLevel` (2 or more), `maxAge`, `fields`, `optionalFields`,
  `loginLevel`, `loginProviders`, and `brand` (on the shipped Worker, the
  `E9_SIGN_IN` JSON). The dialog's name is `brand.name`, else the hostname, or set
  `signIn.loginButton: { siteName }`.
- **Optional.** Nothing appears until a page includes the script.
  `signIn.loginButton: false` turns the route off (404).
  `loginButton: { idScript: 'https://…' }` loads `@engine9/id` from your own
  host instead of unpkg.
- When something is wrong (login off, no public key), the script still loads
  and says what to fix in the browser console.
- `window.engine9Login` holds `{ id, widget }`, and the page gets an
  `engine9:login-ready` event, for a link that opens the dialog
  (`engine9Login.widget.open()`).

**When the site needs more**, such as roles in the dialog or its own
`onLogin`, call the widget from its own code instead of the script. With a
bundler (Vite, Astro, Next, and so on):

```js
import { createEngine9Id } from '@engine9/id';
import { loginWidget } from '@engine9/id/widget';

const id = createEngine9Id({
  core: { apiUrl: '/api', publicApiKey: 'e9publickey_…', session: 'cookie' },
});
loginWidget({
  id,
  siteName: 'My Site', // the name on the dialog and on Delegate's sign-in page
  async onLogin() {
    const { session } = await id.core.login(); // core sets e9_session
    return { email: session.email, level: session.level };
  },
  onLoggedOut() {
    location.reload(); // server-rendered pages follow the cookie
  },
});
```

`session: 'cookie'` is what makes this the recommended path. Without it, the
widget's session lives in the browser, and your server gate cannot see it.
Roles go in `roles` with an `onRoleChange` that calls
`id.core.changeRole(roleId)`; branding goes in `brand` on `createEngine9Id`.
Both are in `demo-festival`'s
[`Layout.astro`](https://github.com/engine9-ai/demo-festival/blob/main/src/layouts/Layout.astro).

### 3. The link: a fallback, and where the gate sends people

```html
<a href="/api/auth/start?returnTo=/members">Log in</a>
```

`/api/auth/start` sends the browser to Delegate with a signed
`e9_login_<state>` cookie (state and nonce). Each sign-in has its own, so two
tabs can sign in at once. `/api/auth/callback` checks both, sets
`e9_session`, and returns to `returnTo`. A failure comes back to `returnTo`
with `?login_error=<reason>`. Build the link with `signInUrl(path)` from
`@engine9/core/auth/signIn`.

It sets the same `e9_session` as the button, so the gate sees the person
whichever they used. Use it as the `href` behind the Login button for
browsers without JavaScript, and let the gate (step 4) send signed-out
visitors to it. Do not make it the site's only Login control: it gives the
person no way to see who they are signed in as, switch email, or log out.

### 4. Gate every private page and API route

```js
import { requireRole } from '@engine9/core/auth/gate';

// In your fetch handler, before serving /admin or /api/admin/*:
const gate = await requireRole({ auth: api.delegateAuth, request, role: 'admin' });
if (!gate.ok) return gate.response;
// gate.session.personId, gate.session.email, gate.roles
```

`role` may be a list (`['VIP', 'admin']`): holding any one is enough.

`gate.response` is the right answer every time:

| Case | Page load | `fetch()` from page code |
| --- | --- | --- |
| Signed out | 302 to `/api/auth/start?returnTo=<this page>` | 401 `{ error, reason: 'sign_in_required', signInUrl }` |
| Signed in, not in the role | 403 page: "You are signed in as …", with **Use a different email or account** | 403 `{ error, reason: 'role_not_held', role, email, changeUrl }` |
| In the role, but signed in too weakly for it (`requiredAuth`) | 403 page that says so | 403 `{ …, reason: 'auth_not_met' }` |

The role is read from the database on each request, not from the cookie, so
removing someone takes effect at once. The gate tells a page load from
`fetch()` by `Sec-Fetch-Mode`. Pass `page: true` or `page: false` to
override it.

`changeUrl` on a 403 is
`/api/auth/start?returnTo=…&prompt=select&reason=access_denied`.
`reason=access_denied` makes Delegate show a notice, in its own words, that
your Domain did not let the person in with the address they shared. To use
your own look for the 403, render `gate.email`, `gate.role`, `gate.reason`,
and `gate.changeUrl` (demo-festival's `/denied` does).

### 5. Change email and log out: already in the Login button

Once someone is signed in, the Login button shows their email (and role),
and its dialog has **Switch email** and **Log out**. Do not add a separate
"signed in as", "Use a different email", or "Log out" to the header; that
row of text links is what a site ends up with when it skips step 2.

Switch email opens Delegate's share screen (`prompt=select`) so the person
can pick another address, add one, or use a different account. Without
JavaScript, the same thing is a link to `changeSignInUrl(path)`
(`/api/auth/start?returnTo=…&prompt=select`).

With `session: 'cookie'`, the widget's Log out (`id.logout()`) also ends
core's session: `POST /api/auth/logout` clears the cookie and revokes the
session when `sessionRevocations` is set. Reload or navigate in the widget's
`onLoggedOut`, which runs after every logout request has finished. Without
`@engine9/id`, call `POST /api/auth/logout` with the public key
(`X-API-Key: e9publickey_…`).

### 6. When sign-in stops: also in the Login button

Who someone is when they sign in comes from the site's list of logins
(`person_login`), never from addresses a form wrote ([Who is signing
in](#who-is-signing-in)). Three answers stop a sign-in, and the Login button
shows each one in its dialog:

| The person sees | Why | Choices in the dialog |
| --- | --- | --- |
| This address was used here before with a different Delegate account | The person has more than one Delegate account that shares this address, or the address now belongs to someone else | **Use a different account** (straight to Delegate's account picker), or **Sign in with a different address**; an administrator fixes the rest |
| This sign-in is turned off. Ask the site's administrator | An administrator locked it, or the person was offboarded | **Sign in with a different address** |
| This site does not have sign-in yet | The database has no `@engine9/schemas/login` ([Add login](../README.md#add-login)) | None; for the site's owner |

The dialog also has **Add a sign-in address**: a signed-in person proves a
second Delegate account, and both sign in as them from then on. It then
offers to stop using the old address. With `@engine9/id` 1.21.0 and later,
**Switch email** to an address on another Delegate account asks first and
offers the same thing, because a switch to an account that was not added
signs in as a separate person.

These are the Login button's, and only the Login button's. Do not add a
"wrong account" page or a way to add an address anywhere else on the site.
Without JavaScript, `/api/auth/callback` shows the same message and choice;
that page is core's, not the site's.

<a id="who-is-signing-in"></a>

**Who is signing in.** The rules are in
[auth/README.md](../auth/README.md#who-is-signing-in-logins-people-deduplication):
the Delegate account's login first, then the address's login. A first
sign-in with neither is a new person. It is never a record found by the
address, even when that address is on file: forms join addresses to records
through other details, such as a phone, so an address on a record does not
show who owns the record.

To have someone sign in to a record that already exists (a donor, a
member, a staff member), link the address to it before they sign in, then
invite them:

```bash
npx e9core signin explain --email dana@example.org        # names the record the address is on
npx e9core signin link --email dana@example.org --person 1234
```

Their first sign-in with a verified copy of that address lands on person
1234. To send the invitation as a link that signs them in without Delegate,
see [Sign-in links](#sign-in-links). The invitation email is only a message; the proof is Delegate's check
of the address. To grant a role on that record, link first, then grant.
Linking is an admin action (`POST /api/admin/logins` with `action: "link"`
on a deployed site). Tools that join records or link logins in bulk follow
[docs/merge-tools.md](merge-tools.md).

Admins manage logins with `e9core signin` (list, explain, link, lock,
unlock, retire).

<a id="sign-in-links"></a>

## Sign-in links (no Delegate)

An admin can email someone a link that signs them in, for sites or people
that do not use Delegate. Link first, then invite:

```bash
npx e9core signin link   --email dana@example.org --person 1234 --url https://www.example.org
npx e9core signin invite --email dana@example.org --url https://www.example.org [--hours 24] [--return-to /members]
```

`invite` prints a URL (`/api/auth/link?t=…`). Send it in your own email.

- **Only for an address that already has a login.** `invite` never makes
  one, so a link reaches only a record an admin chose with `link` or a
  grant.
- **Opening it changes nothing.** The page shows the address and a **Sign
  in** button. Email security scanners open every link; only the button
  (a POST from that page) signs in.
- **It works once.** Using it, or any later sign-in with that address,
  ends it. It expires after 24 hours by default (`--hours`, at most 7
  days). Make another to resend.
- **Identity Level 2**, like Delegate's emailed code. Roles that need Level
  3, including `admin` and superadmins, do not apply; admins use Delegate or
  the admin key.
- A locked or retired login cannot use one. Each `invite` writes the audit
  log (`login.signin_link`).

Core makes and checks these links with the site's `SESSION_SECRET`; no
outside sender can make one. They are not [link tokens](link-tokens.md),
which only file a form row.

## How the widget sign-in is kept safe

Setting a cookie from a `fetch()` needs more care than setting one from a
redirect. With `core.session: 'cookie'`:

1. Before Delegate opens, `@engine9/id` calls `POST /api/auth/begin`. Core
   returns a fresh `state` and `nonce` and keeps them in the signed
   `e9_login_<state>` cookie, one for each sign-in in progress. The popup opens empty inside the click and goes to Delegate once
   core answers, so popup blockers allow it.
2. Delegate signs an Identity Token carrying that nonce.
3. `id.core.login()` posts `{ delegate_token, state, cookie: true }` to
   `/api/auth/login`. Core refuses it unless:
   - `state` and the token's nonce match that sign-in's cookie. A token from
     anywhere else (another browser, a log, an older attempt) cannot be
     exchanged for a session;
   - the request's `Origin` is this site's own. Another site cannot sign a
     visitor in as someone else (login CSRF).
4. Core sets `e9_session` and answers `{ session }`. The session token is
   never in the body, so injected script cannot carry it away.

`POST /api/auth/role` from a cookie session re-signs the cookie the same way.

## A single-page app

The same rules apply. A server route behind `requireRole` (for example the
`/api/admin/*` your admin screens call) answers `fetch()` with JSON. The app
does this with it:

- **401**: send the browser to `body.signInUrl`.
- **403**: show a message on the page, with `body.email` and a link to
  `body.changeUrl`. **Do not redirect to your login page.** That is the
  loop.
- Serve the app's HTML through the gate too when you can. Then a person
  without access gets the 403 page before any of your code runs.

To show "Signed in as …" and the Admin link, call `id.core.me()` (or
`GET /api/auth/me` with the public key; a same-origin `fetch()` sends the
cookie by itself). It returns `personId`, `roles`, `email`, and `level`, or
401 when no one is signed in. That is for display. The gate makes the
decision.

## Do not

These are the mistakes that turn a missing role into a silent loop or a
blank page. Each one has a core feature that replaces it.

| Do not | Use instead |
| --- | --- |
| Send a signed-in person who lacks access to `/login` or `/api/auth/start` | The gate's 403 and its `changeUrl` |
| Write your own `/auth/callback` | Core's `/api/auth/callback` |
| Write your own route that takes the widget's token and sets a session | `core: { session: 'cookie' }` and `id.core.login()` |
| Keep the session in `localStorage` or `sessionStorage` on a site whose server gates pages | `session: 'cookie'`. Your server cannot see browser storage, so the gate reads "signed out" |
| Have one route sign people in and a separate admin route check a different cookie | One session (`e9_session`) and `requireRole` everywhere |
| Read `session.roles` from the cookie for an access decision | `requireRole`, or `auth.rolesForSession(session)` |
| Build a "wrong account" or "add an address" link or page | The Login button's dialog (step 6) |
| Add the Login button to a site whose database has no `@engine9/schemas/login` | `npx e9core upgrade --plugin @engine9/schemas/login` first. Without it every sign-in stops |
| Answer every failure the same way | 401 for signed out, 403 for signed in without access |
| Hide the address the person is signed in with | Show `email`. The fix is usually another address |
| Build the header's sign-in from text links ("Log in", the email, "Use a different email", "Log out") | The Login button (step 2). It shows the email and has Switch email and Log out in its dialog |
| Navigate away in the widget's `onLogout` | `onLoggedOut`, after the logout requests finish |
| Auto-redirect `/login` to Delegate with no way to stop | Send people to `/api/auth/start` from a link or a gate. If `/login` auto-starts, show the change link once someone is signed in |

## `session: 'token'`: only without a server

`@engine9/id`'s default, `session: 'token'`, keeps the Core Session token in
browser storage and sends it as `X-Engine9-Session`. Use it only on a site
with no server routes of its own, where core's API is the only thing to
protect. Do not mix the two on one site: a session held in the browser is
invisible to a server gate.

**Not inside a frame on another site.** Do not serve a Login widget into
someone else's page in an `<iframe>` (a feedback panel, a comments box):
Delegate will not be framed, a popup cannot go straight to Google, and your
cookie is a third-party cookie there. Run the widget on that page itself, or
link to a page on your own site. See `@engine9/id`'s
[Not inside a frame on another site](../../id/README.md#not-inside-a-frame-on-another-site).

## If you build your own

Try the default Login button first. Most sites that roll their own sign-in
rebuild part of it, and get the loop above wrong. Core does not forbid
it. If your site needs its own sign-in flow, a custom session, or its own
403 page, keep these rules:

1. Start sign-in with `auth.beginLogin()` (a redirect) or
   `auth.beginLoginRequest()` (page JavaScript), and finish it with
   `auth.finishLogin()`. They bind the return to the browser that started it
   (state and nonce). Check the `Origin` before setting a cookie from a POST.
2. Decide access on the server with `requireRole`, or with
   `auth.rolesForSession(session)` and `meetsRequiredAuth`. Do not use the
   roles copied into a token.
3. Tell signed out (401) from signed in without access (403). Never answer a
   403 with a sign-in redirect.
4. On every access-denied message, show who the person is signed in as and
   link to `changeSignInUrl(path, { reason: 'access_denied' })`, or call
   `auth.identityUrl({ …, prompt: 'select', reason: 'access_denied' })`.
   `requireRole` returns `reason`, `email`, `role`, and `changeUrl`, so a
   custom 403 page only has to render them.
5. Keep the Login button (step 2) for the header even with your own flow; its
   Switch email and Log out cover this. Without it, put a change-email link
   (`changeSignInUrl(path)`) next to Log out.

Delegate stops a silent loop on its own: a browser that gets two silent
tokens for your Domain within two minutes sees the share screen on the
third request. That is a safety net, not a design. A person who reaches it
has already been sent round twice.
