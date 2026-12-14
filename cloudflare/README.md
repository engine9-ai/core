# `@engine9/core` on Cloudflare

First-time setup (plain language, including D1): [docs/deploy.md](../docs/deploy.md).
This file is the shorter technical reference.

`@engine9/core` is a standalone library. On Cloudflare it creates an
engine9-standard database in D1 and serves the standard endpoints from a
Worker. That D1 database is the project's primary database. Astro, Next.js,
and other schemas add their tables in the same D1 database when the names do
not collide with the engine9 tables. Published table names are immutable; they
are the standard. How to choose a table:
[docs/deploy.md](../docs/deploy.md#the-project-database). The schemas it
installs come from the public
[`@engine9/schemas`](https://github.com/engine9-ai/schemas) package.

Call `PersonWorker.installRequiredPlugins()` (or `e9core upgrade` from
[`bin/e9core.js`](../bin/e9core.js)) to deploy the
[required plugins](../README.md#the-required-plugins)' rows and tables, then
`install` (`e9core install --plugin <path>`) for anything else, or
generate SQL for one schema plugin with `e9core sqlite-ddl --schema …` and load
it with `cf d1 query` (or `wrangler d1 execute --file`). Then serve the people,
upsert, and read API from a Worker.

> Cloudflare is replacing wrangler with `cf`. New projects use `cf`
> (`cloudflare.config.ts`); a project with `wrangler.jsonc` keeps wrangler,
> which is deprecated. Both work with every `e9core` command. Moving, and the
> commands side by side: [docs/cloudflare-cli.md](../docs/cloudflare-cli.md).

> These `e9core …` commands are this package’s CLI. The private server’s
> WorkerRunner is `e9`, for databases that are already engine9-capable.
> See [The e9core CLI](../README.md#the-e9core-cli).

## What runs where

| Piece | Cloudflare service |
| --- | --- |
| engine9 database | D1 (SQLite dialect) |
| API endpoints | Worker (`api.handleFetch`) |
| API keys | The `api_key` D1 table (`SqlApiKeyStore`) |
| Revoked Core Sessions | KV `SESSION_REVOCATIONS` (optional) |
| Modification logs | R2 batch objects (`BatchLogger` + `r2Sink`), flushed via `ctx.waitUntil` |
| Audit log | Its own R2 binding, `AUDIT_BUCKET` (schema, plugin, and role changes); the Worker log without it |

`person_id`, identifiers, and segment membership are read from D1 on every
request. Nothing caches them in KV.

## Install

The usual path writes `cloudflare.config.ts` for you, including the D1 database id:

```bash
npm install @engine9/core @engine9/schemas
npx cf auth login
npx e9core setup
npx e9core setup --remote
```

See [docs/deploy.md](../docs/deploy.md). The steps below are the same work,
one piece at a time.

1. **Install the library**

   ```bash
   npm install @engine9/core @engine9/schemas
   ```

2. **Create the D1 database**

   ```bash
   npx cf d1 create --name engine9          # prints its uuid; wrangler: wrangler d1 create engine9
   ```

3. **Generate the schema migration**

   Live plugin install deploys plugin rows and tables:

   ```bash
   npx e9core upgrade --db sqlite://./engine9.db
   npx e9core install --plugin @engine9/schemas/editions/contact --db sqlite://./engine9.db
   ```

   Or print SQLite DDL for one schema plugin and load it. `sqlite-ddl` emits
   `modified_at` triggers; D1's `/query` accepts them (it used to reject the
   statement after a trigger body, code 7500, until Cloudflare fixed it;
   checked 2026-12-14). See
   [Applying schema SQL to D1](../AGENTS.md#applying-schema-sql-to-d1).

   ```bash
   npx e9core sqlite-ddl --schema @engine9/schemas/plugin > engine9-plugin.sql
   npx cf d1 query <database id> --sql="$(cat engine9-plugin.sql)"
   # wrangler: wrangler d1 execute engine9 --remote --file engine9-plugin.sql
   ```

   > The people pipeline is woven from the `plugin` rows. DDL-only migrations
   > create tables but no rows, so an install (which writes the rows and
   > their `transforms.inbound` snapshot) is required before people writes.
   > A deploy does not change D1. After upgrading `@engine9/core` or
   > `@engine9/schemas`, deploy, then run `npx e9core upgrade --url https://<site>`.
   > It posts to `POST /api/admin/upgrade` with `E9_ADMIN_API_KEY`, and the
   > Worker upgrades its own D1: release data upgrades first, then a reinstall
   > of the installed schema plugins (new tables, columns, and snapshots).
   > Add `--dry-run` to see the plan. See [docs/upgrading.md](../docs/upgrading.md).

4. **Create the plugin row and an API key**

   Every people write is attributed to a plugin (your website). Insert a site
   plugin row after installing the required plugins (or after applying plugin-table DDL),
   then create an API key:

   ```bash
   # keys are stored in the api_key table
   npx e9core create-api-key --db sqlite://./local-copy.db --name website --scopes people:write,tables:write,data:read
   ```

   The plaintext key (`e9key_...`) is printed once; only its SHA-256 hash is
   stored.

5. **Configure the Worker**

   `npx e9core setup` writes `cloudflare.config.ts` (Worker entry,
   `nodejs_compat`, the D1 binding, and `E9_ACCOUNT_ID`) and
   `wrangler.config.ts` (the aliases and build step below; `cf` bundles with
   wrangler's bundler). A wrangler project gets all of it in `wrangler.jsonc`.
   Copy from `wrangler.jsonc.example` only when you want the optional KV or R2
   bindings (on a cf project, add them as `bindings.kv(…)` / `bindings.r2(…)`
   in `cloudflare.config.ts`). The important parts:

   - `compatibility_flags = ["nodejs_compat"]` (the library uses `node:crypto`
     and `node:buffer`)
   - the bundler aliases below. `astro dev` runs SSR in Node and will not
     show a missing alias; the failure appears in `cf dev` / `wrangler dev` / a workerd
     bundle. Copy the same map into Vite `resolve.alias` when Astro bundles
     the Worker.

   The Worker reads these bindings and variables:

   | Name | Kind | Purpose |
   | --- | --- | --- |
   | `DB` | D1 binding | The project database |
   | `E9_ACCOUNT_ID` | var | Written by setup. Role ids and the site's plugin id (people writes) derive from it, unless `E9_ACCOUNT_HANDLE` is set |
   | `E9_ACCOUNT_HANDLE` | var, optional | The permanent string those ids are namespaced under. Set it only when `E9_ACCOUNT_ID` has changed since launch; never otherwise |
   | `SESSION_SECRET` | secret | Generated by `setup --remote`; turns on `/api/auth/*` (login) |
   | `AGENT_CREDENTIALS_SECRET` | secret | Generated by `setup --remote`; signs AI agent access tokens when the site uses `@engine9/core-agent-credentials` |
   | `DELEGATE_URL` | var, optional | Your own delegate. Default `https://delegate.network` |
   | `E9_DOMAIN` | var, optional | JWT `aud` when pages and `/api` are on different hosts |
   | `E9_ALLOWED_ORIGINS` | var, optional | Browser origins allowed to call the API (CORS) |

   With `SESSION_SECRET` set, the Worker also serves the Delegate Login
   button at `/api/auth/login.js`. A page adds
   `<span data-e9-login-widget></span>` and
   `<script src="/api/auth/login.js" defer></script>`. Use it rather than a
   sign-in of the site's own ([docs/sign-in.md](../docs/sign-in.md)).

   Deploying from GitHub Actions, with no terminal: copy
   [`github-deploy.yml.example`](github-deploy.yml.example) to
   `.github/workflows/deploy.yml` ([docs/no-command-line.md](../docs/no-command-line.md)).
   It runs `e9core setup --remote`, `cf deploy` (`wrangler deploy` on a
   wrangler project), and `e9core upgrade --remote` on every push.

### Bundler aliases

| Specifier | Target | Why |
| --- | --- | --- |
| `@engine9/input-tools` | `@engine9/core/cloudflare/input-tools-shim` | The package root pulls AWS SDK, archiver, and googleapis. `@engine9/schemas` transforms import `mergeIntoQueue` from that root. The shim re-exports the portable helpers, including `mergeIntoQueue` from `@engine9/input-tools/mergeIntoQueue.js`. |
| `knex` | `@engine9/core/cloudflare/unavailable-module` | Optional peer for SQLWorker's Node connection modes. D1 does not use it. |
| `mysql2` | `@engine9/core/cloudflare/unavailable-module` | Same. The MySQL dialect imports it. |
| `mysql2/promise` | `@engine9/core/cloudflare/unavailable-module` | Same. Knex loads this entry. |
| `better-sqlite3` | `@engine9/core/cloudflare/unavailable-module` | Same. Node SQLite only. |
| `i18n-iso-countries` | `i18n-iso-countries/index.js` | `@engine9/schemas/person_address` imports the package root. That root is the Node build, which `require()`s every locale while the module is evaluated. `index.js` is the browser build (`"browser": "index"` in that package). |

`npx e9core setup` writes these aliases into `wrangler.config.ts` (a cf
project) or `wrangler.jsonc` (a wrangler project).

### Plugins

The Worker runs the plugins compiled into the bundle: every plugin in the
packages listed in `package.json` `engine9.pluginPackages` (default
`@engine9/schemas`). workerd has no filesystem, so the discovery that Node
does at startup runs at build time instead: `e9core build-plugins` writes
`engine9.plugins.js` with a literal `import()` per plugin. See
[How plugins are loaded](../README.md#how-plugins-are-loaded).

`npx e9core setup` wires this so nothing is run by hand. It puts the command
in the bundler's build step (`wrangler.config.ts` on a cf project, which `cf`
hands to wrangler's bundler; `wrangler.jsonc` on a wrangler project) and
aliases the Worker's registry import to the file:

```jsonc
{
  "build": { "command": "npx e9core build-plugins" },
  "alias": { "@engine9/core/plugins/site": "./engine9.plugins.js" }
}
```

Every `cf dev` and `cf deploy` (or `wrangler dev` and `wrangler deploy`) regenerates the file; it is
gitignored. `npx e9core build-plugins --check` fails in CI when a committed
copy is out of date. Without the alias the Worker has no registry and the
first plugin use fails with `PLUGIN_CONFIG_INVALID`; a plugin outside the
listed packages is `PLUGIN_PACKAGE_NOT_DECLARED`, and a missing one is
`PLUGIN_NOT_FOUND`. `dynamicPluginPackages` (Node-only disk loading) cannot
be bundled; `build-plugins` refuses it.

```toml
[alias]
"@engine9/input-tools" = "@engine9/core/cloudflare/input-tools-shim"
"knex" = "@engine9/core/cloudflare/unavailable-module"
"mysql2" = "@engine9/core/cloudflare/unavailable-module"
"mysql2/promise" = "@engine9/core/cloudflare/unavailable-module"
"better-sqlite3" = "@engine9/core/cloudflare/unavailable-module"
"i18n-iso-countries" = "i18n-iso-countries/index.js"
```

Vite (Astro `vite.resolve.alias`) uses the same keys. Match the package root only — a prefix alias also rewrites `@engine9/input-tools/checkUnicode.js` and `i18n-iso-countries/langs/en.json`, which must keep resolving to the real packages. In Vite, an exact match is `{ find: /^i18n-iso-countries$/, replacement: ... }`. Point that replacement at `i18n-iso-countries/index.js` if the bare specifier still resolves to the Node entry.

6. **Deploy**

   `worker.js` in this directory is a complete example fetch handler. Either
   point `main` at it or wrap `createApi(...)` in your own Worker:

   ```bash
   npx cf deploy        # wrangler project: npx wrangler deploy
   ```

## Using the API

```bash
# health
curl https://your-worker.example.workers.dev/api/ok

# create/update a person (the standard inbound people pipeline)
curl -X POST https://your-worker.example.workers.dev/api/people \
  -H "Authorization: Bearer e9key_..." -H "Content-Type: application/json" \
  -d '{"people":[{"email":"alice@example.com","given_name":"Alice","source_code":"WEB_SIGNUP"}]}'

# person-related upsert (event attendance, segment membership, ...)
curl -X POST https://your-worker.example.workers.dev/api/upsert/person_segment \
  -H "Authorization: Bearer e9key_..." -H "Content-Type: application/json" \
  -d '{"rows":[{"segment_id":"<uuid>","person_id":123}]}'

# segment-gated read; person_id supplied by the caller (for example after login)
curl "https://your-worker.example.workers.dev/api/read/content?person_id=123" \
  -H "Authorization: Bearer e9key_..."
```

## Logs

Two logs, never mixed. `LOG_BUCKET` holds people data. `AUDIT_BUCKET` holds
changes to the database's structure, plugins, keys, settings, and who holds a
role, under `audit/` ([docs/status.md](../docs/status.md#the-audit-log)).
Give them separate buckets, so people who review the audit log never get
access to people data. Without `AUDIT_BUCKET`, each audit record is one JSON
line in the Worker log, and `e9core status` warns.

### Modification logs

Every successful write is committed to D1 first, then appended to the
modification log. With the R2 sink, each request's batch is written as a
timestamped `.jsonl` object under `modifications/` for long-term storage and
downstream processing by any library that reads the engine9 standard,
including the private server when this D1 database is engine9-capable.
