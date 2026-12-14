# @engine9/core

`@engine9/core` gives a website a **people database** and the **HTTP API**
that reads and writes it. Install it, run one setup command, and you have:

- standard tables (`person`, `person_email`, `segment`, `timeline`, …) in the
  database you already use — SQLite, Cloudflare D1, or MySQL
- `/api/people` for signup forms, plus upserts and segment-gated reads
- API keys (hashed, scoped, rotatable)
- optional **login** through [delegate](https://delegate.network), the
  default identity provider, with `@engine9/id` in the browser

It runs on **Cloudflare Workers** (D1) or on **any Node.js server** (SQLite or
MySQL). Same code, same tables, same API. This package is
[MIT licensed](./LICENSE).

engine9 is the standard those tables, fields, pipeline, and scopes follow.
Other libraries that speak it:

| Library                                                        | What it is                                                                                                               |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| [`@engine9/schemas`](https://github.com/engine9-ai/schemas)    | Published schemas and inbound transforms, installed beside core. Setup installs the required ones; `e9core install` adds the rest |
| [`@engine9/id`](https://github.com/engine9-ai/id)              | Browser library: login button, Identity Levels, content gates. Posts Identity Tokens to core's `/auth/login`             |
| [`demo-festival`](https://github.com/engine9-ai/demo-festival) | Astro site using core and id together (SQLite locally, D1 in production)                                                 |
| [`demo-id`](https://github.com/engine9-ai/demo-id)             | Browser-only demo of id, no core                                                                                         |

Release notes (what changed, what was retired, and what a site changes at each
release): [CHANGELOG.md](CHANGELOG.md).

`@engine9/schemas` is a peer of this package. Install both in the site.
`@engine9/schemas` publishes on its own; upgrade it and redeploy (the
Cloudflare build rebuilds the plugin registry as part of the deploy). A core release is for
changes to core. Details: [docs/deploy.md](docs/deploy.md#schemas).

## Pick a platform

| Your production site will run on…                                                        | Database             | Start here                                                       |
| ---------------------------------------------------------------------------------------- | -------------------- | ---------------------------------------------------------------- |
| **Cloudflare** (Workers + D1)                                                            | D1                   | [Install on Cloudflare](#install-on-cloudflare)                  |
| **Your own server** — a VPS, Docker, Render, Fly, Heroku, or a Node process behind nginx | SQLite file or MySQL | [Install on your own server](#install-on-your-own-server-nodejs) |

Either way the local setup runs on your development machine first. You need
Node.js 18 or newer. Setup writes tables, API keys, and a `.env` for you; you
do not create keys or copy ids into config files by hand.

If you only want a login button and Level-based content on a static page,
and no database, you do not need this package. Use
[`@engine9/id`](https://github.com/engine9-ai/id) alone.

## Install on Cloudflare

You need a Cloudflare account, and Node.js 22.23+ or 24.22+ for Cloudflare's
CLI, `cf`. In your project folder:

```bash
npm install @engine9/core @engine9/schemas
npx cf auth login                 # once; the default permissions are enough
npx e9core setup --step plugins   # start with the contact edition (recommended)
npx e9core setup
npx e9core serve
```

- `setup --step plugins` records which plugins the site starts with (below).
- `setup` writes `cloudflare.config.ts` (Worker, D1 binding, database id) and
  `wrangler.config.ts` (bundler settings), installs `cf` and `wrangler` as
  devDependencies, creates the tables in local D1, and writes `.env` with API
  keys, `SESSION_SECRET`, and a one-time setup token.
- A project that already has `wrangler.jsonc` keeps using wrangler, which is
  deprecated: Cloudflare is replacing it with `cf`. Moving takes a few
  commands: [docs/cloudflare-cli.md](docs/cloudflare-cli.md).
- `serve` starts a local site and prints a `/setup?token=…` URL. Open it. The
  wizard checks your Cloudflare login, starts a local preview, lets you try a
  signup, and can deploy production.

**Which plugins?** `setup --step plugins` records the **contact edition** in
`package.json` (`"engine9": { "install": [...] }`), and setup installs it in
every database it creates, production included: people's names, email,
phone, and postal address, plus `timeline` and transactions. That is what
signup, login, and adding admins by email expect, so start there. The setup
wizard asks the same question. A site where people sign in also adds the
login plugin (`@engine9/schemas/login`) on purpose; see
[Add login](#add-login) below.

Advanced: another edition, or only the [required plugins](#the-required-plugins),
changes what the site can do. Without the contact edition the site keeps no
names or email addresses: it cannot email people, signups keep less, and
admins cannot be added by email. Read the `@engine9/schemas` README and
understand what you give up before you choose.

Deploy production from the wizard, or:

```bash
npx e9core setup --remote                          # production D1 + secrets + deploy
npx e9core setup --remote --domain www.example.com # also attach a hostname
```

`--remote` creates the production D1 database and its tables when they are
missing. It gives production its own admin key, `SESSION_SECRET` (which
turns on login), and `AGENT_CREDENTIALS_SECRET`, stores them as Cloudflare
secrets, and runs `cf deploy` (`wrangler deploy` on a wrangler project). It decides from what production already
has, never from local files, so it is the same command on a laptop, in CI,
or in an agent session, and a second run changes nothing. The Worker it
deploys is [`cloudflare/worker.js`](cloudflare/worker.js): pages and `/api`
on one hostname, wizard not included.

No terminal at all, only GitHub and Cloudflare in a browser:
[docs/no-command-line.md](docs/no-command-line.md). A GitHub Actions workflow
([`cloudflare/github-deploy.yml.example`](cloudflare/github-deploy.yml.example))
sets up, deploys, and upgrades on every push. Admins check the site at
`/api/admin/status` in a browser.

`cloudflare.config.ts` is yours to edit; setup only reads it once it exists.
Do not add a `.dev.vars` file (the local dev server prefers it and would
ignore `.env`). Running `setup` again is safe; it keeps the database and keys
you already have.

Technical notes (bundler aliases, KV caches, R2 logs):
[cloudflare/README.md](cloudflare/README.md).

## Install on your own server (Node.js)

```bash
npm install @engine9/core @engine9/schemas
npx e9core setup --step plugins   # start with the contact edition (recommended)
npx e9core setup --node
npx e9core serve
```

- `setup --node` creates `engine9.db` (SQLite) and `.env` with API keys and
  `SESSION_SECRET`. Nothing Cloudflare-related is touched.
- `setup --step plugins` records the contact edition, the recommended start
  (see **Which plugins?** under [Install on Cloudflare](#install-on-cloudflare)).
- `serve` serves your HTML from `./public` (or safe files in the project
  folder) and the API at `/api` on one port (default 8787), and prints the
  `/setup?token=…` wizard URL.

MySQL instead of SQLite:

```bash
npx e9core setup --step plugins
npx e9core setup --node --db mysql://user:pass@host/dbname
```

For production, run the same thing under your process manager
(`ENGINE9_DATABASE_CONNECTION` and the `.env` values as environment
variables), or mount the API inside the app you already have:

```js
import express from "express";
import {
  PersonWorker,
  SqlApiKeyStore,
  JsonlFileLogger,
  createApi,
} from "@engine9/core";

const worker = new PersonWorker({
  accountId: "my-site",
  auth: { database_connection: process.env.ENGINE9_DATABASE_CONNECTION }, // sqlite://… or mysql://…
});

const api = createApi({
  worker,
  keyStore: new SqlApiKeyStore({ worker }),
  logger: new JsonlFileLogger({ directory: "./logs" }), // people data
  audit: new JsonlFileLogger({ directory: "./logs/audit", prefix: "engine9-audit" }), // schema, plugins, roles
  // Login with delegate. Leave out `delegate` to run the people API alone.
  delegate: { sessionSecret: process.env.SESSION_SECRET },
  config: {
    upsertTables: [
      "person_name",
      "person_email",
      "person_phone",
      "person_address",
      "person_segment",
    ],
    roles: {
      // "<segment-uuid>": { name: "Member", scopes: ["data:read"], requiredAuth: { minLevel: 2 } },
    },
    reads: {
      // content: { table: "member_content", segmentId: "<segment uuid>" },
    },
  },
});

const app = express();
app.use(express.static("public"));
app.use("/api", express.json(), api.expressHandler());
app.listen(8787);
```

`api.handleFetch(request)` is the same thing for any `fetch`-style runtime.
Keep `.env` out of git; `setup` adds it to `.gitignore`.

Already have a database? Install only the tables. `upgrade` installs the
[required plugins](#the-required-plugins) into a database that does not have
them, and `install` adds the plugins the site needs on top:

```bash
npx e9core upgrade --db mysql://user:pass@host/dbname
npx e9core install --plugin @engine9/schemas/editions/contact --db mysql://user:pass@host/dbname
```

## Try it

With `serve` (or the Worker) running:

```bash
curl http://localhost:8787/api/ok

curl -X POST http://localhost:8787/api/people \
  -H "Authorization: Bearer PASTE_E9_PUBLIC_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"people":[{"given_name":"Alex","family_name":"Rivera","email":"alex@example.com","email_type":"Personal"}]}'
```

`E9_PUBLIC_API_KEY` (`e9publickey_…`) is in `.env`. It may appear in page
JavaScript; it only allows signups and login. `E9_ADMIN_API_KEY` (`e9key_…`)
never leaves the server.

A plain HTML form that posts to `/api/people` on the same origin is the
whole integration for signups. The setup page shows a copy-paste snippet.
With the public key, a row cannot point itself at a record: fields such as
`person_id` and `identifiers` are removed and listed in `warnings`, and
the rest goes through dedupe as for any row. Nothing a form writes changes
who someone signs in as. A one-click form in an email (nothing typed)
posts the sender's link token to name the recipient
([docs/link-tokens.md](docs/link-tokens.md)).

## Add login

Login is optional. Saving people needs only the API key. When visitors
should log in, the browser talks to **delegate** and core verifies the
result. No OAuth client id, no callback route to write.

**Database: sign-in needs the login plugin.** A site where people sign in
needs `@engine9/schemas/login` in its database: the `person_login` table,
the list of who can sign in and as which person. It is not a
[required plugin](#the-required-plugins) and no edition includes it: a site
adds it on purpose. Without it, core refuses every sign-in and the Login
button says the site has no sign-in yet. A new site lists it in `package.json` after the edition, so setup puts
it in every database it creates:

```json
"engine9": { "install": ["@engine9/schemas/editions/contact", "@engine9/schemas/login"] }
```

Add it to an existing database, and copy today's admins (and everyone who
has signed in before) into it, with:

```bash
npx e9core upgrade --plugin @engine9/schemas/login --url https://www.example.com
```

A first sign-in with no login is a new person, even when the address is on
file. For people on file to reach their own record (imported donors or
members), add `--all-addresses` to that command once, or link an address
before inviting the person: `npx e9core signin link --email <address>
--person <id>` ([docs/sign-in.md](docs/sign-in.md#who-is-signing-in)).
`npx e9core signin invite --email <address> --url <site>` makes a link
that signs them in once, without Delegate, for you to email
([docs/sign-in.md](docs/sign-in.md#sign-in-links)).

**Server:** already done if `SESSION_SECRET` is set. `e9core setup` writes it
to `.env`; `setup --remote` makes production's own and stores it in Cloudflare. The shipped Worker and
`e9core serve` turn on `/auth/*` when they see it. Your own `createApi` call
passes `delegate: { sessionSecret }` as above.

**Delegate:** ask the operator of your delegate to allow your **Domain**
(`www.example.com`, or `localhost:8787` while testing). `localhost:3000`–`3003`
are pre-allowed on the public delegate.

**Browser: add the Login button.** This is the first thing to do once the
server side is ready, and it is the same button
[`demo-festival`](https://github.com/engine9-ai/demo-festival) has in its
header. One button shows **Login** or who is signed in, and one dialog logs
in, switches the email address the site sees, and logs out. Put these two
lines in the header of every page:

```html
<span data-e9-login-widget></span>
<script src="/api/auth/login.js" defer></script>
```

That is all. Core serves `/api/auth/login.js` with the site's own public key
(the `E9_PUBLIC_API_KEY` secret), so there is nothing to copy. That matters
on a site set up only in GitHub and Cloudflare, where no person ever sees the
key. The script loads [`@engine9/id`](https://github.com/engine9-ai/id) and
runs its login widget with `core: { session: "cookie" }`: core sets its
HttpOnly `e9_session` cookie, the same session its one-link sign-in
(`/api/auth/start`) sets, so the server gate (`requireRole`) sees the person
however they signed in. The name on the dialog and on Delegate's sign-in page
is `config.signIn.brand.name` (`E9_SIGN_IN` on the shipped Worker), else the
hostname.

It is optional: nothing changes until a page includes the script, and
`config.signIn.loginButton: false` turns the route off. When the site needs
more (roles in the dialog, its own `onLogin`), call `loginWidget` from its
own code instead: [docs/sign-in.md](docs/sign-in.md#2-add-the-login-button).

Do not make the Login button a plain link to `/api/auth/start` or a bare
`<button data-e9-login>`. Both sign in, but neither lets the person see who
they are signed in as, switch email, or log out. The link is the no-JavaScript
fallback and the place core's gate sends signed-out visitors.

What happens: `id` asks core to begin the sign-in (`POST /api/auth/begin`
returns a nonce bound to this browser); delegate issues an Identity Token
for your Domain carrying that nonce; `id` verifies it in the browser;
`id.core.login()` posts the token to `/api/auth/login` with `cookie: true`;
core checks the nonce and the page's `Origin`, verifies the signature
against delegate's public keys, finds the `person_id` in your database by the
token's confirmed email (else its Domain UNID; see
[auth/README.md](auth/README.md#who-is-signing-in-credential-identity-deduplication)),
and sets the `e9_session` cookie. From then on every request from the page
carries that session, and core, and your own `requireRole` gate, can refuse
it with a real 403.

Core takes the token's Domain (JWT `aud`) from the request itself: the page
`Origin`, else the API `Host`. That is right whenever pages and `/api` share a
hostname. If the API lives on another host, set `E9_DOMAIN=www.example.com`
(or `delegate.domain` in `createApi`).

**Pages that need a role** are gated on the server with `requireRole`
(`@engine9/core/auth/gate`), whichever way the person signed in. A signed-out
visitor who opens one is sent to `/api/auth/start` and comes back signed in;
the Login button above is still how people sign in on purpose. What core ships, what
`@engine9/id` is for, and what a site should not build itself:
[docs/sign-in.md](docs/sign-in.md).

The permission levels (visitor, site role, admin, superadmin), the
requirements sites are reviewed against, and how to convert or upgrade an
existing site are in [PERMISSIONS.md](PERMISSIONS.md). Code that puts admins into
an account's database from another system follows
[docs/admin-provisioning.md](docs/admin-provisioning.md).

Roles are segments. Add them in `config.roles` keyed by segment UUID, with
`scopes` and an optional `requiredAuth.minLevel`, or set `roles: 'standard'`
for the canonical `admin` role. A **superadmin** is a verified email in a
file (`npx e9core superadmin add --email …`) that acts as `admin` on every
account the process serves; see [docs/roles.md](docs/roles.md). Other role
names are per-deployment — not shipped or recommended by core. Who may add or remove
themselves, and which role may add or remove others, is on the segment row
(`join_min_level`, `leave_min_level`, `manager_role_id`). Grant and revoke by
email with `npx e9core segment add|remove` (`--db`, or `--url` for a deployed
site), or over HTTP with `POST /auth/segments`. Details: [docs/segments.md](docs/segments.md),
[docs/identityProviders/delegate.md](docs/identityProviders/delegate.md) and
[auth/README.md](auth/README.md).

## The project database

The database this package deploys is the **primary database for the project**.
One SQLite file, one D1 database, or one MySQL database holds the engine9
tables and the rest of the project's tables. Application code (an Astro site,
a Next.js app, another schema) reads and writes that same database.

**Table names are the engine9 standard, and they are immutable.**
Those published names are the contract. `person` stays `person`. `event` stays
`event`. Columns on those tables stay as published. Other engine9 libraries
join on these names.

People are matched by identifier: an email hash, a phone hash, a plugin's
`remote_person_id`, or the identity provider's id (`delegate`). Each type has
its own lookup table, `person_id_<id_type>` (`person_id_email_hash_v1`,
`person_id_phone_hash_v1`, `person_id_remote_person_id`,
`person_id_delegate`), holding a 16-byte hash of the value and the
`person_id`. This is the same on SQLite, D1, and MySQL. Installing the
required plugins records it as the core setting `identifier_store_kind=compact`.

### The required plugins

Every engine9 database has the required plugins, whatever else it installs.
Core reads and writes their tables itself:

| Plugin | Tables | Why core needs it |
| --- | --- | --- |
| `@engine9/schemas/plugin` | `plugin`, `setting` | Every install records itself here |
| `@engine9/schemas/person` | `person` | The id and timestamps of a person; the first step of the people pipeline |
| `@engine9/schemas/segment` | `segment`, `person_segment` | Admins and site roles ([PERMISSIONS.md](PERMISSIONS.md)) |
| `@engine9/schemas/source_code` | `source_code_dictionary` | The people pipeline adds a `source_code_id` to every load |

`REQUIRED_PLUGINS` (`@engine9/core/requiredPlugins`) is that list, and
`PluginWorker.installRequiredPlugins()` installs it with the `api_key` table.
`e9core setup` runs it, and `e9core upgrade` installs any that a database is
missing. Nothing else is installed by default.

The list stays slim. `person` holds only the id and timestamps; names and
contact details are in their own plugins (`person_name`, `person_email`,
`person_phone`, `person_address`), so an account that must not store them
leaves them out. Those plugins are never required.

A site installs the rest after setup, one plugin at a time or as an
**edition** from `@engine9/schemas`: a plugin whose `include` list names the
plugins a kind of site adds to the required ones.

- **Start with the contact edition** (`@engine9/schemas/editions/contact`).
  It adds names, email, phone, postal address, `timeline`, and
  `transaction`: what signup, login, and adding admins by email expect. The
  setup wizard's plugins step and `setup --step plugins` choose it, and record
  it in `package.json` `"engine9": { "install": [...] }` so setup installs it
  in every database it creates.
- **Advanced: other editions have real costs.** The pii-free edition
  (`@engine9/schemas/editions/pii-free`) stores hashed email and phone
  instead of plaintext. It is not a free upgrade in privacy: the site keeps
  no names or email addresses, so it cannot email people or show them their
  details, and admins cannot be added by email. It does not include
  `@engine9/schemas/login` either (hashes only, so a PII-free site may add
  it). Choose it, or plugins one at a time, only when
  the site must not hold contact details and you have checked what it gives
  up. The `@engine9/schemas` README lists the editions.
- **Sign-in is the `login` plugin** (`@engine9/schemas/login`). A site where
  people sign in adds it on purpose; a data-only database leaves it out and
  core refuses every sign-in there. No edition includes it.

```bash
npx e9core install --plugin @engine9/schemas/editions/contact --url https://www.example.com
```

`exclude_pii` on `@engine9/schemas/utilities/limited-pii` makes an account
PII-free: core refuses the plaintext contact plugins, and any plugin that
includes one. It installs nothing by itself.

A local schema may live in the same database. Its table names must differ
from every published engine9 table (`person`, `event`, `message`,
`transaction`, `segment`, `plugin`, `timeline`, `input`, `api_key`, and the
rest of the catalog in `@engine9/schemas`).

### Choosing a table

When a new build needs storage, decide in this order:

1. **Use a published schema plugin.** Look through `@engine9/schemas` for a
   schema plugin that already describes the thing. An event is
   `@engine9/schemas/event` (`event`, `person_event`). It is not part of
   any edition, so install it when the project needs it
   (`e9core install --plugin @engine9/schemas/event`). Keep the published
   table names.

2. **Build an engine9 package when the feature is a primary extension of
   engine9.** If no schema plugin matches, and other engine9 projects should
   share the same contract, publish it. Shared tables are a schema plugin
   (`@engine9/schemas/<name>`). A deployable integration (workers, inbound
   transforms, a vendor) is a plugin (`@engine9/plugins/<name>`). The table
   names you publish there join the standard and stay fixed.

3. **Self-scope tables that belong only to this project or a third-party
   plugin.** A blog, a CMS, or a vendor package names tables with a stable
   company+use-case stem: `acme_blog_post`, `cms_page`, `content_blog`. That
   stem lives in the schema table names; leave `metadata.prefix` unset so
   install keeps an empty `plugin.table_prefix` and SQL can use the fixed
   names. Core does not enforce stems today; pick one you can keep (prefixes
   may need registration later). See the create-engine9-plugin skill for the
   third-party recommendation. Do not use `metadata.prefix` unless you need
   multi-instance hex isolation (`{prefix}_{hex}_`, as with `person_custom`).

## What is in `.env`

| Name                 | What it is                                                                    |
| -------------------- | ----------------------------------------------------------------------------- |
| `E9_ADMIN_API_KEY`   | Full access (`e9key_…`). Server and scripts only                              |
| `E9_PUBLIC_API_KEY`  | Signup forms and login (`e9publickey_…`). Safe in the browser                 |
| `SESSION_SECRET`     | HMAC key for Core Sessions. Present = login on. Setup writes it; 64 random hex characters, nothing else is accepted |
| `AGENT_CREDENTIALS_SECRET` | HMAC key for AI agent access tokens (`@engine9/core-agent-credentials`). Setup writes it, same form |
| `E9_SETUP_TOKEN`     | Opens the local `/setup` wizard until you finish. Not used in production      |
| `E9_ALLOWED_ORIGINS` | Optional. Browser origins allowed to call the API from another host (CORS)    |
| `E9_DOMAIN`          | Optional. JWT `aud` when the API host differs from the page host              |
| `DELEGATE_URL`       | Optional. Your own delegate deployment. Default `https://delegate.network`    |

`npx e9core setup --rotate` replaces the local keys and secrets;
`setup-keys --remote --rotate` replaces production's. Production has its own admin
key and secrets (`.env.production` when this machine made them); the public
key is the same everywhere, and the setup token stays local. The optional
values are plain configuration: on Node they are environment variables; on
Cloudflare put them under `vars` in `wrangler.jsonc`.

## Reference

### The `e9core` CLI

`@engine9/core` publishes npm `bin.e9core` → [`bin/e9core.js`](bin/e9core.js).

| Command                                                      | What it does                                                                                                                                                                                                                                           |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npx e9core setup`                                           | Local Cloudflare project: `cloudflare.config.ts` (`wrangler.jsonc` on a wrangler project), local D1 tables, `.env`                                                                                                                                                                                    |
| `npx e9core setup --remote [--domain host]`                  | Production D1, secrets, deploy. Adds only what production lacks; safe to re-run in CI                                                                                                                                                                 |
| `npx e9core setup --node [--db url]`                         | SQLite (or MySQL) tables and `.env`, no Wrangler                                                                                                                                                                                                       |
| `npx e9core serve [--api-only] [--setup]`                    | Local site + `/api`; `--setup` reopens the wizard                                                                                                                                                                                                      |
| `npx e9core install --plugin <path> --db <url>` or `--url <site>` | One plugin (and the plugins it includes) into any SQLite, D1 file, or MySQL database: plugin row, then tables; `--url` uses `POST /api/admin/install` with the admin key, so it reaches D1 |
| `npx e9core create-api-key --db <url> --name n --scopes a,b` | One key; plaintext printed once                                                                                                                                                                                                                        |
| `npx e9core setup-keys [--remote [--env staging]]`           | Regenerate `.env` keys; `--remote` gives that Cloudflare environment its own admin key and `SESSION_SECRET` (in `.env.production` or `.env.<env>`) and stores them as secrets                                                                          |
| `npx e9core sqlite-ddl --schema @engine9/schemas/person`     | Print one schema's SQL                                                                                                                                                                                                                                 |
| `npx e9core upgrade --url <site>` or `--db <url>`            | Run after every deploy of a new core or schemas: the upgrades the schema plugins declare, then any missing required plugin and a reinstall of the installed schema plugins (`--url` uses `POST /api/admin/upgrade`, so it reaches D1; `--remote` does the same with a temporary admin key, for CI); `--dry-run` shows the plan. See [docs/upgrading.md](docs/upgrading.md) |
| `npx e9core upgrade --plugin <path> --url <site>`            | Run one plugin's upgrades, then reinstall it (any package; `upgrade` alone touches `@engine9/schemas` only). Plugins declare their own upgrades ([docs/plugin-upgrades.md](docs/plugin-upgrades.md)); `--failed` retries every failed install; `--dry-run --sql` shows the statements |
| `npx e9core status --url <site>` or `--db <url>`             | Read-only: does the database match the deployed code? Keys, account, upgrades, and every plugin's schema and last install, each with its fix. See [docs/status.md](docs/status.md) |
| `npx e9core build-plugins [--check]`                         | Write the Cloudflare plugin registry; the Cloudflare build runs this (see below)                                                                                                                                                                 |
| `npx e9core catalog build --package <name> --out <dir>`      | Each plugin's catalog entry, its published surface for plugin catalogs, secrets, and task callers; `catalog validate <file>` checks one. See [docs/plugin-catalog.md](docs/plugin-catalog.md) |
| `npx e9core segment list\|members\|add\|remove --url <site>` or `--db <url>` | Segment membership, including the first admin (`add --segment admin --email …`). `--url` uses the site's API with the admin key, so it reaches D1. See [docs/segments.md](docs/segments.md) |

Commands take a database URL (`--db` or `ENGINE9_DATABASE_CONNECTION`).
`npx e9core setup --help` lists every flag. People with an existing
engine9-capable database and the private server use a different program,
`e9`.

### Authentication

Three layers. API keys are the generic auth for non-session callers (signup
and payment forms, inbound people, other HTTP APIs). Scopes decide access.

```
Request
  → 1. API key          (required on every route except GET /ok, the sign-in
                          links, and the admin status page)
  → 2. Role             (role_id === segment_id UUID)
  → 3. Identity Level   (on the Core Session or Identity Token, when login is on)
  → handler
```

**Layer 1 — API key.** `Authorization: Bearer e9key_…` or `X-API-Key: e9key_…`.
Keys are SHA-256 hashed at rest (`SqlApiKeyStore` in the `api_key` table). Fields: `scopes` (required,
non-empty), `default_role_id`, `active`, `expires_at`. `store.rotate()`
creates a new key and revokes the old one. A rejected key is a 401 with
`kind: "api_key"` and a `reason` (`missing_key`, `unknown_key`,
`inactive_key`, `expired_key`): the site's key failed, not the person
([what to check](docs/deploy.md#when-the-api-answers-unauthorized)).

| Scope                          | Surface                 | Allows                                                      |
| ------------------------------ | ----------------------- | ----------------------------------------------------------- |
| `people:write`                 | `POST /people`          | Inbound people pipeline                                     |
| `tables:write`                 | `POST /upsert/:table`   | Allowlisted table upserts                                   |
| `data:read`                    | `GET /read/:name`       | Configured reads                                            |
| `tasks:read`, `tasks:schedule` | Private server Task API | Flows and task runs on an engine9-capable database          |
| `admin`                        | Any                     | All scopes                                                  |
| `public`                       | Signup forms, `/auth/*` | Public ingest and login; keys use the `e9publickey_` prefix |

Empty scopes deny every check. Constants: `SCOPES` from `@engine9/core`.

**Layer 2 — Role (`role_id` = `segment_id`).** Roles are segments.

```js
roles: {
  '<segment-uuid>': {
    name: 'Admin',
    scopes: ['admin'],                        // or people:write, data:read, …
    requiredAuth: { minLevel: 3, twoFactor: false }
  }
}
```

Effective scopes are the intersection of the key and the active role; the
key is always the ceiling; `admin` on one side means that side does not
constrain. Who may add or remove people in each segment is on the segment row
and enforced by `POST /auth/segments` and `POST /auth/role`
([docs/segments.md](docs/segments.md)). Soft **declared
roles** with the same `requiredAuth` shape live in
[`@engine9/id`](https://github.com/engine9-ai/id/blob/main/docs/declared-roles.md)
for browser-only personalization.

**Layer 3 — Identity provider.** Optional. Production defaults to delegate:
[docs/identityProviders/delegate.md](docs/identityProviders/delegate.md).
After core verifies an Identity Token, the Core Session carries `level`
and `auth`. `resolveAuthContext` (from `@engine9/core/auth`)
enforces `requiredAuth` when a role is active. Identity **Levels** (0–7) are
confidence, not permission: a Level 4 User may still have no role.

A **Core Session** is an HMAC token the host delivers (`Cookie` via
`createSessionCookieHeaders`, or `X-Engine9-Session`). It is a cache of the
verified identity plus `personId` and `roles`, so later requests skip the
provider. The browser can instead send the Identity Token as
`Authorization: Bearer` on each request together with `X-API-Key`. Full
account: [auth/README.md](auth/README.md).

The `roles` in a session are a copy of `person_segment` made when the token
was minted, so use them for what to show. A privileged decision in your own
code (an admin page, an admin action) reads membership at that moment with
`auth.rolesForSession(session)`, which also includes superadmins
(`rolesForPerson(personId)` reads the database only). Core's own membership
routes already do. Details: [Permissions](auth/README.md#permissions) and
[PERMISSIONS.md](PERMISSIONS.md).

### Endpoints

| Endpoint              | Purpose                                                                                                                                                    | Needs                                                             |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `GET /ok`             | Health check                                                                                                                                               | nothing                                                           |
| `POST /people`        | `{ people: [...] }` through the inbound person pipeline. With a `public` key, fields that point a row at a record (`person_id` other than the signed-in person's own, `identifiers`, Domain UNIDs, hashes, `confirmation_status`, another system's `remote_person_id`) are removed and listed in `warnings`. `options.linkToken` files a one-click row on the email's recipient ([docs/link-tokens.md](docs/link-tokens.md)) | `people:write` or `public`                                        |
| `POST /upsert/:table` | `{ rows: [...] }` into an allowlisted person-related table                                                                                                 | `tables:write`                                                    |
| `GET /read/:name`     | Configured read, optionally gated by `person_segment`. With a session it reads the signed-in person; another `?person_id=` needs `admin`                   | `data:read`                                                       |
| `GET /auth/start`     | `302` to Delegate (`?returnTo=/path`, `login_hint`, `prompt=select`). One link, no script; see [auth/README.md](auth/README.md#one-link-sign-in-authstart-authcallback) | nothing; 501 until `SESSION_SECRET` / `delegate` is set           |
| `GET /auth/callback`  | Checks the return, sets the `e9_session` cookie, `302` to `returnTo` (`?login_error=` on failure)                                                          | nothing (a signed `e9_login` cookie from `/auth/start`)           |
| `GET /auth/link`, `POST /auth/link` | A sign-in link from `e9core signin invite`: GET shows a Sign in button and changes nothing; POST from that page signs in once (Level 2), sets `e9_session`, `303` to its return path | nothing (the signed link) |
| `POST /auth/login`    | `{ delegate_token }` → `{ session, token }`                                                                                                                | API key; 501 until `SESSION_SECRET` / `delegate` is set           |
| `POST /auth/add-address` | `{ delegate_token, state }`: the Login button's Add a sign-in address (a second Delegate account signs in as the signed-in person) | API key + cookie session |
| `POST /auth/retire-address` | `{ email }`: stop signing in with one of your own addresses (never the last one) | API key + session |
| `POST /admin/logins` | `{ action, email?, subject?, person_id? }`: `e9core signin` through the site (list, explain, link, lock, unlock, retire, invite) | `admin` |
| `GET /auth/me`        | `{ personId, roles, level, domainUnid, fields? }`                                                                                                          | API key + session or Identity Token                               |
| `POST /auth/logout`   | `{ loggedOut, revoked }` (clears the `e9_session` cookie; `revoked` with `delegate.sessionRevocations`)                                                        | API key                                                           |
| `POST /auth/role`     | `{ role_id, person_id?, exclusive? }` — switch the active role and get a re-signed session; same membership rules as `/auth/segments`                      | API key + session/token matching `person_id`, or `admin`          |
| `POST /auth/segments` | `{ add?, remove? }` — an entry is a segment id (yourself) or `{ segment_id, person_id \| email }` (someone else); `segment_id` may be a role name, and an `admin` key creates a missing standard role row. See [docs/segments.md](docs/segments.md) | API key; session for yourself; manager role or `admin` for others |
| `POST /admin/install` | `{ path }` — install one plugin and the plugins it includes; the same as `e9core install` | `admin` |
| `GET /admin/segments` | Every segment with its role name and membership policy, plus standard roles with no row yet                                                              | `admin`                                                           |
| `GET /admin/segments/:segment/members` | Members of a segment (id or role name, e.g. `admin`) with their emails                                                              | `admin`                                                           |
| `GET /admin/status`   | Does the database match the deployed code ([docs/status.md](docs/status.md)). Opened in a browser with no key: the same report as a page                                                                  | `admin`; the page: a signed-in admin (role or superadmin, Level 3+) |
| `POST /admin/upgrade` | `{ dry_run?, refresh?, plugins?, …upgrade options }` — run the upgrades plugins declare (`PluginWorker.upgrade`), e.g. `drop_name_columns`, against this site's database          | `admin`                                                           |
| `POST /admin/erase`   | `{ person_ids, dry_run?, keep? }` — erase people (`PersonWorker.erasePeople`); returns rows per table                                                     | `admin`                                                           |

Everything under `/api` in the shipped Worker and `serve`.

A request may pick its acting role with `role_id` (query or body) only when
it holds that role: the session's `roles`, or the key's `default_role_id`. An
unknown or unheld `role_id` is a 403, not the key's own scopes.

### Erasing a person

`POST /api/admin/erase` (or `worker.erasePeople({ personIds })`) deletes
every row with those `person_id`s, in every table that has a `person_id`
column (found when it runs, so tables a later release adds are included),
then the `person` row. Their identifiers go too, so a later sign-in with the
same email or Domain UNID makes a new person. Send `dry_run: true` first to
see the row counts. `keep: ["transaction"]` leaves tables you must retain.
Person ids are not reused after deletion. Records already shipped to a
modification log sink or an export are outside the database; erase them
there.

### Plugin paths

`@engine9/core/pluginPaths` treats plugin rows and `include` / `exclude`
lists as **package identity only** (`@engine9/schemas/person`).
The plugin registry maps that identity to a module. Paths match exactly.

### How plugins are loaded

Plugins are every `index.js` directory and `*.plugin.js` file inside the
packages listed in `package.json` `engine9.pluginPackages`; Node imports them
from `node_modules` when the process starts, Cloudflare compiles them into the
bundle when it deploys.

```json
{
  "engine9": {
    "pluginPackages": ["@engine9/schemas"]
  }
}
```

With no `engine9` setting, that list is `["@engine9/schemas"]`. An
`engine9.plugins` list of exact identities bundles only those, plus the
required plugins and every plugin they include. List the edition the site
installs there too.

Which plugins _run_ is still decided per account at run time: the inbound
weaver reads the `plugin` rows, picks the steps, and looks each plugin up in
the registry.

**Node** (`e9core serve`, the CLI, `@engine9/server`): `@engine9/core/plugins/node`
walks the listed packages once at startup. Restart after adding or editing a
plugin; `npm install` after adding a package. A Node project may also list
`dynamicPluginPackages`; those are re-read from disk on every use, so a new or
edited plugin is live on the next call. That is for small, stateless
per-account plugins (old module instances are never freed), and it is Node
only.

```js
import { createNodePluginRegistry } from "@engine9/core/plugins/node";
import { setDefaultPluginRegistry } from "@engine9/core/pluginRegistry";

setDefaultPluginRegistry(createNodePluginRegistry({ cwd: process.cwd() }));
```

**Cloudflare**: workerd has no filesystem, and a bundler includes only literal
imports, so the same discovery runs at build time. `e9core setup` puts
`npx e9core build-plugins` in the bundler's `build.command` (`wrangler.config.ts`,
or `wrangler.jsonc` on a wrangler project) and aliases
`@engine9/core/plugins/site` to the `engine9.plugins.js` it writes (a gitignored
build artifact, like the bundle). Every `cf dev` and `cf deploy` (or
`wrangler dev` / `wrangler deploy`) regenerates it; nobody runs it by hand. A project that lists
`dynamicPluginPackages` cannot build a bundle; `build-plugins` says so.

The bundler resolves each import through the plugin package's `exports`, so
`build-plugins` writes only paths the package exports: `<dir>/index.js`, or
`<dir>` when only that is exported. `schema.js` and `settings.js` are left out
when not exported, and the registry reads `schema` and `settings` from the
plugin's `index.js` instead, so a plugin package with `exports` should
re-export both there. A plugin the package does not export at all stops the
build with `PLUGIN_CONFIG_INVALID`. A package without `exports` exposes every
file.

Errors carry a `code` from `@engine9/core/pluginRegistry`:

| Code                          | Meaning                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `PLUGIN_CONFIG_INVALID`       | a listed package is not installed, a package is in both lists, or no registry is configured                         |
| `PLUGIN_PACKAGE_NOT_DECLARED` | the path's package is in neither list; the message prints the lists                                                 |
| `PLUGIN_NOT_FOUND`            | package declared, no such plugin; the message says restart / redeploy / the file it looked for, plus nearby plugins |
| `PLUGIN_IMPORT_FAILED`        | plugin found, importing it threw; the original error is `cause`                                                     |

Absolute paths and `install({ source })` are not supported anywhere. Put the
plugin in a package the project lists.

The **registry** answers "which module is this plugin path?" The **catalog
entry** is what the plugin publishes about itself for other tools (name,
publisher, credentials, settings, the methods callers may run):
[docs/plugin-catalog.md](docs/plugin-catalog.md). Build and check entries with
`e9core catalog build` / `catalog validate`, or import
`@engine9/core/pluginCatalog`. A site that only installs and runs plugins does
not need either command.

### Package entry points

Import `@engine9/core` only through the names below, the ones in
`package.json` `exports`. Each is supported: a release that removes one
deprecates it first, says so in [CHANGELOG.md](CHANGELOG.md), and removes it
no sooner than the next minor release. Any other file in the package
(`bin/`, `lib/`, a `node_modules/@engine9/core/...` path or URL) is internal
and can change in any release. When you need one of those, use the
`e9core` command that does the job, or ask for an entry point.

| Import | What it is |
| --- | --- |
| `@engine9/core` | The root: workers, the pipeline, SQL and schema helpers, API keys (`SqlApiKeyStore`), and most of the names below |
| `@engine9/core/api` | `createApi`: the HTTP endpoints, served with its `handleFetch` or `expressHandler` |
| `@engine9/core/auth` | API keys (`SqlApiKeyStore`, `generateApiKey`), scopes, and key verification ([auth/README.md](auth/README.md)) |
| `@engine9/core/auth/delegate` | The default identity provider (`createDelegateAuth`) ([delegate.md](docs/identityProviders/delegate.md)) |
| `@engine9/core/auth/gate` | `requireRole`: the page gate for a site's own Worker ([docs/sign-in.md](docs/sign-in.md)) |
| `@engine9/core/auth/signIn` | Cookie names, return paths, and the Core Session cookie used by sign-in |
| `@engine9/core/auth/loginButton` | The Login button script that `GET /api/auth/login.js` serves |
| `@engine9/core/auth/policy` | Identity Level checks (`meetsRequiredAuth`) |
| `@engine9/core/auth/roles` | Role registries and role-segment membership (`addPeopleToSegment`, `removePeopleFromSegment`) |
| `@engine9/core/auth/segmentAccess` | Who may add or remove people in a segment |
| `@engine9/core/auth/superadmins` | Reading a superadmins list (`superadminsFromText`, `isSuperadmin`) |
| `@engine9/core/superadmins/node` | The superadmins file on Node |
| `@engine9/core/auth/hmac` | HMAC-signed token helpers |
| `@engine9/core/PersonWorker` | The person worker: `processPeople` and the people tables |
| `@engine9/core/PluginWorker` | Plugin rows, installs, `installRequiredPlugins` |
| `@engine9/core/SchemaWorker` | Standardize, diff, and deploy plugin schemas |
| `@engine9/core/SQLWorker` | Queries and upserts over D1, SQLite, or MySQL |
| `@engine9/core/peoplePipeline` | The inbound people pipeline ([lib/peoplePipeline/README.md](lib/peoplePipeline/README.md)) |
| `@engine9/core/id` | Person identifier stores, and `PersonIdentifierDO` for a Worker that binds `PERSON_IDS` |
| `@engine9/core/logging` | The data log and the audit log: file, batch, R2, and S3 loggers |
| `@engine9/core/pluginRegistry` | The registry interface and its error codes ([How plugins are loaded](#how-plugins-are-loaded)) |
| `@engine9/core/plugins/site` | The plugins compiled into a Cloudflare bundle (aliased to `engine9.plugins.js`) |
| `@engine9/core/plugins/node` | The Node plugin registry (`createNodePluginRegistry`) |
| `@engine9/core/plugins/build` | What `e9core build-plugins` runs |
| `@engine9/core/pluginPaths` | Plugin identities ([Plugin paths](#plugin-paths)) |
| `@engine9/core/pluginSettings` | Plugin settings and their forms |
| `@engine9/core/pluginCatalog` | Build, check, and bundle plugin catalog entries ([docs/plugin-catalog.md](docs/plugin-catalog.md)); the JSON Schema is `@engine9/core/pluginCatalog.schema.json` |
| `@engine9/core/requiredPlugins` | `REQUIRED_PLUGINS`: what every engine9 database has |
| `@engine9/core/pluginIncludes` | A plugin's include and exclude lists |
| `@engine9/core/utilities` | Shared helpers with no platform dependency, including `getPluginUUID` (plugin ids) |
| `@engine9/core/sql/shared` | The table upsert logic every dialect shares |
| `@engine9/core/sql/sqlIndexName` | Index names that fit MySQL's 64-character limit |
| `@engine9/core/sql/dialects/SQLite`, `@engine9/core/sql/dialects/MySQL` | The SQL dialects (SQLite serves D1) |
| `@engine9/core/cloudflare/worker` | The Worker core ships ([cloudflare/README.md](cloudflare/README.md)) |
| `@engine9/core/cloudflare/input-tools-shim`, `@engine9/core/cloudflare/unavailable-module` | Bundler aliases for a Worker build |

Jobs that only a file inside the package used to do have commands:

| Job | Command |
| --- | --- |
| The SQL for an API key row | `npx e9core create-api-key --print-sql --name <name> --scopes <scopes>` |
| A deployed environment's keys and signing secrets | `npx e9core setup-keys --remote [--env <name>]` |
| The engine9 tables in a new D1 database | `npx e9core setup` (local) or `npx e9core setup --remote [--env <name>]` |
| One schema plugin's SQLite DDL | `npx e9core sqlite-ddl --schema @engine9/schemas/<name>` |
| Schema changes in an existing database | `npx e9core upgrade` ([docs/upgrading.md](docs/upgrading.md)) |

### Package layout

Where the code lives, for reading it. These are not import paths: import
through the [entry points](#package-entry-points).

- `lib/utilities.js` — shared environment-agnostic utilities
- `lib/sql/shared.js` — canonical table upsert logic
- `lib/sql/dialects/` — MySQL and SQLite dialects (SQLite serves D1)
- `lib/sql/sqliteDDL.js` — native SQLite/D1 DDL generation (no knex needed)
- `lib/sql/standardizeSchema.js` — dialect-aware column standardization
- `lib/SQLWorker.js` — query, upsert, DDL over D1, better-sqlite3, or mysql2; API-key helpers
- `lib/SchemaWorker.js` — standardize / diff / deploy plugin schemas
- `lib/PluginWorker.js` — plugin rows, install (following include lists), `installRequiredPlugins`, `bootstrapAccount`; optional `metadata.prefix` hex allocator (third-party plugins should self-scope table names instead)
- `lib/requiredPlugins.js` — `REQUIRED_PLUGINS`, the one list of plugins core keeps
- `lib/pluginPaths.js`, `lib/pluginRegistry.js`, `lib/pluginIncludes.js` — plugin identity, the registry interface and error codes (no filesystem); compile attaches `settings` and `credentials`
- `lib/pluginCatalog.js` — build, validate, and bundle a plugin's published catalog entry ([docs/plugin-catalog.md](docs/plugin-catalog.md)); `bin/catalog.js` is `e9core catalog`
- `lib/pluginSettings.js` — settings declarations from the catalog entry and the package
- `bin/nodePluginRegistry.js` (`@engine9/core/plugins/node`) — Node registry: static packages at start, dynamic packages per use
- `bin/buildPlugins.js` (`e9core build-plugins`) — the same discovery serialized for a Cloudflare bundle
- `lib/PersonWorker.js`, `lib/peoplePipeline/` — inbound person pipeline. See [lib/peoplePipeline/README.md](lib/peoplePipeline/README.md)
- `lib/id/` — person identifier stores (`person_id_<id_type>` tables, Durable Objects)
- `auth/` — API keys, policy, HMAC helpers. See [auth/README.md](auth/README.md)
- `auth/delegate.js` — default identity provider. See [docs/identityProviders/delegate.md](docs/identityProviders/delegate.md)
- `api/` — framework-agnostic endpoint handlers (`handleFetch`, `expressHandler`)
- `logging/` — the data log and the audit log (never mixed): JSONL file logger, batch logger, R2 and S3 sinks, console fallback for audit records
- `lib/status/` — `e9core status` checks ([docs/status.md](docs/status.md))
- `cloudflare/` — Worker, wrangler example, input-tools shim. See [cloudflare/README.md](cloudflare/README.md)
- `bin/` — the `e9core` CLI, `serve`, and the setup wizard

### Tests

```bash
npm test
```

Runs the SQLite-backed suite: SQL round trips, the standard schema tables,
the person pipeline, the API surface (auth, scopes, segment gating, logs),
and a workerd-style bundle of the Worker entry.

## License

[MIT](./LICENSE). Use, copy, modify, and distribute this code as-is.
