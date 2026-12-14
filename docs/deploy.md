# Deploy `@engine9/core` on a website

**engine9** is a set of standards for a people database and the endpoints that
read and write it, and libraries that implement those standards.
`@engine9/core` creates that database and HTTP API for your site: standard
tables (`person`, `person_email`, segments), a way to add people, and optional
login through an **identity provider**.

If your site today is only HTML and CSS, you are not adding a mysterious second
“Node host.” You are choosing how the **website** and **engine9** relate:

1. **Content and engine9 on the same platform (recommended)** — one website.
   Pages and `/api` share one origin. A server that used to only serve HTML
   becomes a **Node.js** (or Cloudflare) process that serves the pages **and**
   the engine9 API.
2. **Content and engine9 independently (advanced)** — HTML stays on one host;
   the API runs elsewhere. The page points at the API with `ENGINE9_API`, and
   you allow that page’s origin for CORS.

API keys are created by `npx e9core setup` (or `setup --node`). You do not
generate them by hand for a normal install.

Local development does not need an identity provider. Production defaults to
[delegate](identityProviders/delegate.md).

Public libraries that share the standard:

| Library | Role |
| --- | --- |
| [`@engine9/schemas`](https://github.com/engine9-ai/schemas) | Schemas and transforms. Install this beside core; see [Schemas](#schemas) |
| [`@engine9/id`](https://github.com/engine9-ai/id/blob/main/docs/deploy.md) | Browser library. Identity Tokens, and login against these endpoints |
| [`demo-festival`](https://github.com/engine9-ai/demo-festival) | Festival site (Astro + D1) using both |

The private **server** repository is for people who already have an
engine9-capable database. A new website uses `e9core`, from this package.

## Schemas

`@engine9/schemas` is a separate package. Install it in the same project
as `@engine9/core`. Core lists it as a peer, so the site chooses the
`@engine9/schemas` version and upgrades it on its own schedule.

```bash
npm install @engine9/core @engine9/schemas
```

`e9core install`, `e9core upgrade`, and `e9core sqlite-ddl` read the
`@engine9/schemas` package that this install resolved. When you upgrade it, install the new
version, deploy, then upgrade each database:

```bash
npm install @engine9/schemas@latest
npx cf deploy                                         # npx wrangler deploy on a wrangler project
npx e9core upgrade --url https://www.example.com      # production Cloudflare site (D1)
npx e9core upgrade --url http://localhost:8787        # local cf dev (local D1)
npx e9core upgrade --db sqlite://./engine9.db         # the local database file, or a Node site's database
```

Node commands read plugins from `node_modules` when they start. The Worker
bundle is rebuilt by the Cloudflare build step (`e9core setup` put
`npx e9core build-plugins` there), so the deploy picks up the new schema
plugins. The deploy does not change the database. `e9core upgrade` does: it
runs the data upgrades the schema plugins declare, then reinstalls the installed
schema plugins so new tables, columns, and inbound pipelines reach D1. Add
`--dry-run` to see the plan first. It is safe to run again.

Read the release guide first. The process, CI, and rollback are in
[upgrading.md](upgrading.md); 1.10.1 (person names move to `person_name`) is
[upgrade-1.10.md](upgrade-1.10.md).

## The project database

The database you deploy here is the **primary database for the project**.
Setup writes the engine9 tables into that one SQLite file, D1 database, or
MySQL database. The site's other code uses the same database. An Astro site,
a Next.js app, or another schema adds its tables there when those names do
not collide with engine9 tables.

**Table names are immutable. The names are the engine9 standard.**
`person`, `person_email`, `segment`, `timeline`, `transaction`, and the rest
of the tables from
[`@engine9/schemas`](https://github.com/engine9-ai/schemas) stay under
those names. `person` stays `person`. Columns on those tables stay as
published. Other engine9 libraries join on these names. A project-local table
uses a different name from every published engine9 table (`person`, `event`,
`message`, `transaction`, `segment`, `plugin`, `timeline`, `input`, `api_key`,
and the rest of that catalog).

### Choosing a table

Before creating a table, decide in this order:

1. **Use a published schema plugin.** Look through `@engine9/schemas` for a
   schema plugin that already describes the thing. An event is
   `@engine9/schemas/event`: tables `event` and `person_event`. It is
   not a required plugin and no edition includes it, so install it when the
   project needs events (`npx e9core install --plugin @engine9/schemas/event`).
   Keep those table names. Every plugin in the
   packages listed in `package.json` `engine9.pluginPackages` is available;
   the default is every `@engine9/schemas` plugin
   ([details](../README.md#how-plugins-are-loaded)).
2. **Build an engine9 package when the feature is a primary extension of
   engine9.** If no schema plugin matches, and other engine9 projects should
   share the same contract, publish it. Shared tables are a schema plugin
   (`@engine9/schemas/<name>`). A deployable integration — workers, inbound
   transforms, a vendor — is a plugin (`@engine9/plugins/<name>`). The table
   names you publish there join the standard and stay fixed.
3. **Self-scope tables that belong only to this project or a third-party
   plugin.** Name them with a stable company+use-case stem in the schema
   (`acme_blog_post`, `cms_page`, `content_blog`). Leave `metadata.prefix`
   unset so `plugin.table_prefix` stays empty and SQL can use those fixed
   names. Core does not enforce stems; choose one you can keep (registration
   may be required later). Reserve `metadata.prefix` for multi-instance hex
   isolation only.

The same rule is in the [core README](../README.md#the-project-database).

## Words used here

| Word | Meaning |
| --- | --- |
| **engine9** | The product and standard (tables, fields, pipeline, scopes) — always written lowercase |
| **Same platform** | HTML/CSS and the engine9 API are one website / one origin |
| **Independent hosts** | HTML on one host, API on another, linked by page constants + CORS |
| **Domain** | Host or `host:port` for JWT `aud`, e.g. `www.example.com` (not a full `https://` origin) |
| **person_id** | The number **your database** assigns (`person.id`) |
| **API key** | Secret the caller sends. `e9key_…` stays on the server. `e9publickey_…` may be in the browser (`public` scope only) |
| **Setup wizard** | Local HTML at `/setup` on `e9core serve`. Not part of the production site |
| **Identity provider** | Optional login service. Production defaults to delegate |
| **Core Session** | Optional cookie your site sets after login |
| **Identity Level** | Confidence (0–7), not permission |

The CLI is `e9core`. The private server’s program is `e9` (different tool).

## id vs core

|                  | **id**                                                  | **core**                                                              |
| ---------------- | ------------------------------------------------------- | --------------------------------------------------------------------- |
| Runs             | In the visitor’s browser                                | On your site (same platform) or as a separate API (advanced)          |
| Stores data      | A token in the browser                                  | People, emails, segments in **your** database                         |
| Login            | Talks to the identity provider                          | Verifies the token that provider already issued                       |
| “Roles”          | **Declared roles**: show different copy. Easy to bypass | **Segment roles**: membership in the database. The API can return 403 |
| You need it when | You want Level 0 / Level 1 behavior on a page           | You want saved people, or pages that actually stay private            |

You can ship **id first** and add **core** later without renaming form fields.

---

## 1. Content and engine9 on the same platform (recommended)

One process serves your pages and the engine9 API. Signup forms call `/api/people`
on the **same origin**. You do not set a separate browser “environment variable”
for the API URL. After setup, open the printed **setup page** and copy the
same-platform snippet (relative `/api` + public key).

### Cloudflare (local, then production)

You need a Cloudflare account and Node.js 22.23+ or 24.22+ (what Cloudflare's
CLI, `cf`, needs). In the project folder:

```bash
npm install @engine9/core @engine9/schemas
npx cf auth login        # once; opens a browser. The default permissions are enough
npx e9core setup
```

That command:

- writes `cloudflare.config.ts` (the Worker, and the D1 database with its id)
  and `wrangler.config.ts` (bundler settings), and installs `cf` and
  `wrangler` as devDependencies
- creates the people tables in local D1
- creates API keys **and** `E9_SETUP_TOKEN`, writes them to `.env`

Do not copy ids into `cloudflare.config.ts` by hand; setup fills them in. Do
not add `.dev.vars`. If that file exists, the local dev server prefers it and
ignores `.env`.

A project that already has `wrangler.jsonc` keeps using wrangler (deprecated)
and keeps working; [cloudflare-cli.md](cloudflare-cli.md) shows how to move it
to `cf` and lists the commands side by side.

Try it on your machine. The wizard runs locally and is not part of the deployed Worker:

```bash
npx e9core serve
```

Choose **Cloudflare** when that is where the production site will run. The wizard itself stays on this development machine: it checks the Cloudflare login here, creates the local project, starts a local preview, and can deploy production. The address it prints looks like `http://127.0.0.1:8787/setup?token=…`.

To deploy production, use **Deploy the production site to Cloudflare** in the wizard, or:

```bash
npx e9core setup --remote
```

That works on production only. It loads the tables into production D1 when
it has none, adds the keys and signing secrets the Worker does not have yet,
and deploys the Worker. It reads what production already has, not files on
this machine, so it is the same command on a laptop, in CI, and in an agent
session, and re-running it changes nothing. It touches no local database and
no `.env`. Attach a hostname with `--domain www.example.com`.

No terminal at all (an owner in the GitHub and Cloudflare web pages, or an
agent with no Cloudflare login): [no-command-line.md](no-command-line.md).
A GitHub Actions workflow runs these commands on every push.

### Your own servers (Node.js)

If the site is (or should become) a Node process that serves HTML and the API:

```bash
npm install @engine9/core @engine9/schemas
npx e9core setup --node
npx e9core serve
```

`setup --node` creates `engine9.db` and `.env` (keys included).
`serve` is the same-platform local website: static files from `./public` (or
safe files in the project folder) **and** `/api` on one port. It prints the
setup URL. Put `index.html` in `./public` (or the project root) so the form and
API share one origin.

MySQL instead of SQLite:

```bash
npx e9core setup --node --db mysql://user:pass@host/dbname
```

For production on your own host, run the same Node app (or mount `createApi` in
Express/Astro/etc. as in the [README quick start](../README.md#install-on-your-own-server-nodejs)).
Keep `.env` off git. Production needs its own `SESSION_SECRET` and
`AGENT_CREDENTIALS_SECRET`, not the ones in this `.env`: give each the output
of `openssl rand -hex 32` in your host's secret store. Core refuses any other
form.

---

## 2. Content and engine9 independently (advanced)

Use this only when the HTML host cannot run the API (static CDN, separate
artifact preview, etc.).

1. Stand up engine9 with Cloudflare (`e9core setup` + `cf dev` / `--remote`)
   or Node (`e9core setup --node` + `e9core serve --api-only`).
2. Open the local wizard (`npx e9core serve`) and answer where the **production** site will run: Cloudflare or your own servers. Independent hosts is under Advanced.
3. Copy the **independent hosts** snippet into the page:
   - `ENGINE9_API` — full URL of the API (whatever host and port is actually
     running; any port is fine if this matches). This is a **constant in your
     HTML/JS**, not a server environment variable you export in a shell.
   - `ENGINE9_PUBLIC_KEY` — the public key from setup (`e9publickey_…`)
   - `ENGINE9_SOURCE` — optional tag for signups
4. On the setup page, save the **content site’s origin** (scheme + host + port)
   so the browser may call the API (CORS). Example:
   `http://localhost:8768` or `https://www.example.com`.
5. Finish setup so the page stops showing the public key.

Never put `E9_ADMIN_API_KEY` (`e9key_…`) in page JavaScript.

---

## API keys (created by setup)

`npx e9core setup` and `setup --node` write `.env`. You normally do not run a
separate key command.

| Name in `.env` | What it is |
| --- | --- |
| `E9_ADMIN_API_KEY` | Full access. Server and scripts only. Never put this in page JavaScript |
| `E9_PUBLIC_API_KEY` | Signup forms. Safe to show to the browser (`e9publickey_…`) |
| `SESSION_SECRET` | HMAC key for a Core Session after login. Production has its own (see below) |
| `AGENT_CREDENTIALS_SECRET` | HMAC key for AI agent access tokens, when the site uses `@engine9/core-agent-credentials`. Production has its own |
| `E9_SETUP_TOKEN` | Opens the local `/setup` wizard until you finish. Not used by the production Worker |
| `E9_ALLOWED_ORIGINS` | Optional comma-separated origins (independent hosts). The wizard's origins step writes it here; the API reads only this value |

`.env` is for this development machine. `npx e9core setup --remote` gives
production its own admin key, `SESSION_SECRET`, and `AGENT_CREDENTIALS_SECRET`, saves them in
`.env.production`, and stores them as Cloudflare secrets. The public key is the
same everywhere, because it is already in page JavaScript. A leaked laptop
`.env` therefore cannot call production as admin or mint production sessions.
`.env.*` files are ignored by git.

What production already has decides what `setup --remote` does. It asks
Cloudflare for the Worker's secret names. A secret the Worker has is kept,
even when `.env.production` is missing (a fresh CI runner, a new laptop).
Its value cannot be read back, so it is not written to that file. Only a
missing secret is made. A folder with no `.env` takes the public key from
`.env.production` or the committed `public/engine9-config.js`, so a fresh
clone does not make a second one.

Never choose `SESSION_SECRET` or `AGENT_CREDENTIALS_SECRET` yourself. A
machine makes them: `e9core setup` (or `setup-keys`) here, and
`openssl rand -hex 32` on your own servers. Each is 32 random bytes as 64 hex
characters. Core refuses login with anything else, and `e9core status` fails
the check. `setup-keys` (and `--remote`) replaces a value of any other form
in `.env` or `.env.production`. One that is only on the Worker is replaced
with `--rotate`.

For another wrangler environment, add `--env staging`. It gets `.env.staging`,
its own keys, and the `DB` binding under `env.staging` in `wrangler.jsonc`.
This is wrangler only: a `cf` project has one deployment in `e9core` for now
([cloudflare-cli.md](cloudflare-cli.md#moving-a-wrangler-project-to-cf)).
`e9core upgrade --url … --env staging` reads its admin key from that file.

To replace them: `npx e9core setup --rotate` (local), and
`npx e9core setup-keys --remote --rotate` (production). Rotating turns the old
keys off in that database, and everyone signed in signs in again.

Sites set up by an earlier release copied the local admin key and
`SESSION_SECRET` to production. The next `setup --remote` (or
`setup-keys --remote`) gives production its own, turns the old admin key off
there, and signs out everyone signed in to production.

`public` allows signup. It is not `admin`.

### Options most people use

| Command | What it does |
| --- | --- |
| `npx e9core setup` | Local Cloudflare database and `.env` |
| `npx e9core setup --remote` | Production D1, secrets, and deploy |
| `npx e9core setup --node` | SQLite (or MySQL) + `.env`; then `e9core serve` |
| `npx e9core serve` | Same-platform local site (HTML + `/api`) |
| `npx e9core setup --name festival` | Worker name for a new project. Its database is still called `engine9` |
| `npx e9core setup --remote --domain www.example.com` | Also attaches that hostname |

Run `setup` again anytime. It keeps the database and the keys you already have.
Every flag is also printed by `npx e9core setup --help`.

### Try a signup (same platform)

With the API running, prefer the wizard at `/setup`. Example with curl:

```bash
curl -X POST http://localhost:8787/api/people \
  -H "Authorization: Bearer PASTE_E9_PUBLIC_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"people":[{"given_name":"Alex","family_name":"Rivera","email":"alex@example.com","email_type":"Personal"}]}'
```

Field names are `given_name`, `family_name`, `email`, and `email_type`
(`Personal`, `Work`, or `Other`).

`GET /api/ok` needs no key.

### Login

Saving people only needs the API key. When visitors should log in, the
identity provider is delegate, and the server side is already done: the
Worker and `e9core serve` turn on `/api/auth/*` because setup wrote
`SESSION_SECRET`. Two things remain:

1. Allow your Domain on delegate (`localhost:3000`–`3003` already are).
2. Add the **Login button** to the header of every page, the same button
   `demo-festival` has: one button and one dialog that logs in, switches
   email, and logs out.

   ```html
   <span data-e9-login-widget></span>
   <script src="/api/auth/login.js" defer></script>
   ```

   Core serves the script with the site's public key, so there is nothing
   to copy, on a laptop or in a site set up only in GitHub. Setup prints
   these lines too. Do not use a plain link to `/api/auth/start` as the
   Login button; that link is the no-JavaScript fallback.

Both are optional: a site with no login skips this section.

Details: [sign-in.md](sign-in.md) and
[identityProviders/delegate.md](identityProviders/delegate.md).

---

## More control

Use these when the automatic command is not what you want. You still should
not paste ids into config files by hand; pass flags, or run the smaller
commands below.

| Flag | Effect |
| --- | --- |
| `--name <worker>` | Cloudflare Worker name, and a new project's `E9_ACCOUNT_ID`. Default: the name in `cloudflare.config.ts` (or `wrangler.jsonc`), else `my-site`. Setup never changes an `E9_ACCOUNT_ID` the project already has |
| `--d1 <database>` | D1 name. Default: the `DB` binding in `cloudflare.config.ts` (or `wrangler.jsonc`), else `engine9` |
| `--cli cf\|wrangler` | Cloudflare CLI for a new project. Default `cf`; wrangler is deprecated. `E9_CLOUDFLARE_CLI` does the same |
| `--domain <host>` | Adds a custom domain, then use with `--remote`. On a cf project setup writes it into a new `cloudflare.config.ts` only; add it to an existing one yourself |
| `--no-deploy` | With `--remote`, update the database and secrets but do not deploy |
| `--refresh-schema` | Load tables again (only safe on an empty database) |
| `--rotate` | Replace the API keys, signing secrets, and setup token in `.env`. With `--remote`, replace that environment's keys and secrets instead, even those only the Worker holds |
| `--env <name>` | With `--remote`, target that wrangler environment (wrangler projects only). Keys go to `.env.<name>` |
| `--db sqlite://./engine9.db` | The local database `e9core serve` uses. D1 never gets a copy of it |
| `--node` | Skip Cloudflare. Tables and keys go to the SQLite file only |

```bash
npx e9core upgrade --db sqlite://./engine9.db
npx e9core install --plugin @engine9/schemas/editions/contact --db sqlite://./engine9.db
npx e9core setup-keys
npx e9core setup-keys --remote
npx e9core create-api-key --db sqlite://./engine9.db --name website --scopes public
```

`upgrade` installs the [required plugins](../README.md#the-required-plugins)
into a database that lacks them, and `install` adds one plugin (an edition
includes several). For D1, `setup` installs the required plugins into a new
file in a temporary folder,
loads its dump (`cf d1 query` on a cf project, `wrangler d1 execute --file`
on a wrangler project), prints the tables it loaded, and deletes it, so test people in `engine9.db` never reach D1.
With `--remote`, it loads production only when production D1 has no
engine9 tables (no `plugin` table); after that, `e9core upgrade` adds new
tables. Building that file needs neither knex nor better-sqlite3.
Tables without their plugin rows will not accept people writes.

Setup installs the [required plugins](../README.md#the-required-plugins),
then the plugins `package.json` lists in `"engine9": { "install": [...] }`.
Start with the **contact edition**: names, email, phone, postal address,
`timeline`, and transactions, which is what signup, login, and adding admins
by email expect. The wizard's plugins step records it, or:

```bash
npx e9core setup --step plugins   # writes "install": ["@engine9/schemas/editions/contact"]
```

Choose before `setup` creates the databases, and every one of them gets it:
`engine9.db`, local D1, and production D1 on its first load (from CI too,
because `package.json` is committed). A database that already has its tables
gets it with `npx e9core install --plugin @engine9/schemas/editions/contact`
(`--db sqlite://./engine9.db` locally, `--remote` for production).

Advanced: another edition, or only the required plugins, changes what the
site can do. Without the contact edition the site keeps no names or email
addresses: it cannot email people, signups keep less, and admins cannot be
added by email. Read the `@engine9/schemas` README and understand what you
give up before you choose.

**Sign-in needs the login plugin.** A site where people sign in adds
`@engine9/schemas/login` on purpose; no edition includes it. List it after
the edition, before `setup` creates the databases:

```json
"engine9": { "install": ["@engine9/schemas/editions/contact", "@engine9/schemas/login"] }
```

A database that already has its tables gets it, with today's admins copied
in, from `npx e9core upgrade --plugin @engine9/schemas/login`. Without it,
core refuses every sign-in ([sign-in.md](sign-in.md)).

`--url https://www.example.com` with the admin key works the same way. A site run from
GitHub alone runs the deploy workflow by hand with the command `install` and
the options `--plugin <path>` ([no-command-line.md](no-command-line.md)).

The Worker that `setup` points at is
[`cloudflare/worker.js`](../cloudflare/worker.js). Optional KV and R2 bindings
are in [`cloudflare/wrangler.jsonc.example`](../cloudflare/wrangler.jsonc.example).

Wire `createApi` into your HTTP app. A short sketch is in the
[core README quick start](../README.md#install-on-your-own-server-nodejs).

---

## Scripting: use Node.js, not Python

Write deploy, seed, import, and maintenance scripts in Node.js. Python is not
the preferred scripting language here.

- You already have Node.js. `npx e9core`, Wrangler, and `@engine9/core` all
  need it, so a script adds no second runtime to install, pin, or deploy.
- Scripts can `import` the same packages the site uses (`@engine9/core`,
  `@engine9/schemas`, `@engine9/id`). They get the same table definitions,
  the same SQL dialects (D1, SQLite, MySQL), and the same plugin registry
  with no re-implementation.
- Cloudflare Workers, CI, and your own servers run JavaScript the same way.
  A Python script has nothing to share with the Worker and is one more thing
  to keep in step with a schema change.

Prefer, in this order:

1. An `e9core` command (`setup`, `upgrade`, `create-api-key`, …). Do not
   script what a command already does. CI runs the same commands: `setup
   --remote` is safe to re-run, and `--remote` gives `upgrade` an admin key
   for one run ([no-command-line.md](no-command-line.md)). Do not write a
   guard that checks D1 before running setup, or a fallback that makes a
   secret.
2. A small Node.js script (ES modules, `node script.js`) that calls the
   core library or the site's HTTP API (`POST /api/people`, …).
3. Python only when a task truly needs a Python-only library, and then keep
   it out of the deploy path: have it write a file or call the HTTP API, and
   let Node.js do the loading.

```js
// scripts/add-person.js — node scripts/add-person.js
const res = await fetch(`${process.env.SITE_URL}/api/people`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    authorization: `Bearer ${process.env.E9_API_KEY}`,
  },
  body: JSON.stringify({ people: [{ email: 'alex@example.com', given_name: 'Alex' }] }),
});
if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
console.log(await res.json());
```

---

## After it is up

| Task                | Call                                        |
| ------------------- | ------------------------------------------- |
| Health              | `GET /api/ok`                               |
| Database matches the code | `npx e9core status --url <site>`, or open `/api/admin/status` in a browser as an admin ([status.md](status.md)) |
| Setup wizard (local) | `GET /setup?token=…` on `e9core serve` only |
| Signup              | `POST /api/people` with `{ people: [ … ] }` |
| Who is logged in    | `GET /api/auth/me` (after identity-provider login) |
| Change segment role | `POST /api/auth/role`                       |

Browser login steps: [with-core.md](https://github.com/engine9-ai/id/blob/main/docs/with-core.md).

### When sign-in fails after Delegate

Delegate can succeed and the site can still fail while it installs schema
plugins and writes the person. The login page shows a reason code and the detail.
Configuration failures are not fixed by signing in again.

| Detail | Reason | What is happening | What to do |
| --- | --- | --- | --- |
| `no plugin registry is configured` | `plugin_registry_missing` | The Worker bundle did not include `@engine9/schemas`. `@engine9/core/plugins/site` is an empty stub until the build aliases it. | Run `e9core build-plugins` before the bundle, alias `@engine9/core/plugins/site` to `engine9.plugins.js`, deploy again. On Astro, the Vite alias has to point at that file too, because Vite bundles before Wrangler. |
| `Cannot add a column with non-constant default` | `schema_update_failed` | An install tried to `ALTER TABLE ... ADD COLUMN` with `DEFAULT CURRENT_TIMESTAMP`. D1 rejects that. A new `created_at` or `modified_at` on a table that already exists is the usual case. | Current core rebuilds that table (create, copy, rename) instead of `ADD COLUMN`. An older core needs a migration that rebuilds the table the same way. `wrangler d1 execute --file` can apply a file that contains the `modified_at` trigger. `wrangler d1 migrations apply` cannot: it splits the trigger on the semicolon. |
| other `D1_ERROR` / `SQLITE_ERROR` | `database_error` | The database rejected some other statement while finishing sign-in (missing table, constraint, and so on). | Read the detail. Fix the schema or the data, then deploy. |
| `SESSION_SECRET is not set` | `missing_session_secret`; `login_off` (501 from `/auth/*`, with `missing`) | The site cannot mint its session cookie. | `npx e9core setup-keys --remote`, or run the deploy workflow again ([no-command-line.md](no-command-line.md)). Do not choose a value yourself. |
| `SESSION_SECRET is not 64 hex characters` | `login_off` (501 from `/auth/*`, with `invalid`) | Someone typed the secret. Login stays off; a typed value can be guessed from any session. | `npx e9core setup-keys --remote --rotate`, or the deploy workflow with `rotate` checked. |
| invalid or expired token | `invalid_identity_token` | The Identity Token did not verify. | Sign in again. |

### When the API answers `unauthorized`

Every route except `GET /api/ok` checks the API key first. A rejected key is
a 401 with `kind: "api_key"`:

```json
{ "error": "unauthorized: unknown_key", "reason": "unknown_key", "kind": "api_key", "hint": "…" }
```

`kind: "api_key"` means the site's key was refused, not the person. Signing in
again never fixes it, and `POST /api/auth/login` fails the same way. The
Worker also logs one line per rejected key, which `npx cf observability tail --worker <name>` (or `npx wrangler tail`) shows:
`engine9 api key rejected: unknown_key key_hash=3f9a0c… path=/auth/login origin=…`.
`key_hash` is the first 12 characters of the key's SHA-256, never the key.

| Reason | What is happening | What to do |
| --- | --- | --- |
| `missing_key` | The request sent no key | Send `E9_PUBLIC_API_KEY` (pages) or the admin key (scripts) as `Authorization: Bearer` or `X-API-Key` |
| `unknown_key` | No row in the deployed database's `api_key` table has this key's hash | Check the key below. Usually the database is missing the site's row |
| `inactive_key` | The row exists but was turned off, usually by `setup --rotate` | Send the current key. A page that still sends an old public key needs a redeploy |
| `expired_key` | The row's `expires_at` has passed | Send the current key |

`npx e9core status --url <site>`, run in the site's repository, checks all of
this: the account, the Worker's secrets, both keys by hash, and whether the
site accepts the public key ([status.md](status.md)). It still works when the
site refuses the admin key, through `cf` (or wrangler). By hand, on a cf
project (the database id is in `cloudflare.config.ts`):

```bash
npx cf auth whoami                  # the account that owns the database?
npx cf d1 get <database id>         # fails on the wrong account
node --env-file=.env -e "console.log(require('node:crypto').createHash('sha256').update(process.env.E9_PUBLIC_API_KEY).digest('hex'))"
npx cf d1 query <database id> --sql="SELECT name, active, substr(key_hash, 1, 12) AS key_hash FROM api_key"
```

On a wrangler project: `npx wrangler whoami`, `npx wrangler d1 info engine9`,
and `npx wrangler d1 execute engine9 --remote --command "…"`.

The public key's hash should be in the list with `active` 1. For the admin
key, hash `E9_ADMIN_API_KEY` from `.env.production` the same way. A rejected
admin key also stops `e9core upgrade --url` and `e9core segment --url`, so fix
the keys first.

If a key's row is missing, put both rows back without changing either key:

```bash
npx e9core setup-keys --remote      # add --env staging for another environment
```

It sends the keys in `.env.production`, and the public key, to that D1
database (the one with binding `DB` in `cloudflare.config.ts` or `wrangler.jsonc`) again (rows that are already there are left alone) and saves any
secret the Worker lacks. Keys are read from the database on every request, so
no redeploy is needed. The public key comes from `.env`, else
`.env.production`, else the committed `public/engine9-config.js`: check that
it is the one the live page sends. When the admin key exists only as a Worker
secret, its row cannot be put back without the key: replace it with
`npx e9core setup-keys --remote --rotate`.

If the login can use more than one account, pin the one that owns the
database: `accountId: "<id>"` in `cloudflare.config.ts` (setup writes it for a
new project), or `"account_id": "<id>"` in `wrangler.jsonc`.

`npm install @engine9/schemas@latest` then `npx cf deploy` (or
`npx wrangler deploy`) is how a
new `@engine9/schemas` version reaches the Worker. Leave the `@engine9/core`
version as it is when only `@engine9/schemas` changed. The deploy rebuilds
`engine9.plugins.js` from the `@engine9/schemas` package this project has
installed. Then run `npx e9core upgrade --url <site>` ([upgrading.md](upgrading.md)).

Technical reference (KV caches, R2 logs, endpoint table):
[cloudflare/README.md](../cloudflare/README.md) and the
[core README](../README.md).
