# Agent Guide

## License

`@engine9/core` is MIT licensed. See [LICENSE](LICENSE). Use, copy, modify, and
distribute this code as-is. No further permission is required.

`@engine9/schemas`, `@engine9/id`, `demo-festival`, and `demo-id` are also
MIT. The private repositories `delegate` and `server` are not open source.
Do not copy code from those repositories under this license.

## Deploy docs

First-time deployment setup (id vs core, Cloudflare + D1): [docs/deploy.md](docs/deploy.md).
No terminal (an owner in the GitHub and Cloudflare web pages, or an agent
with no Cloudflare login): [docs/no-command-line.md](docs/no-command-line.md).
Browser-only identity: [`id/docs/deploy.md`](../id/docs/deploy.md).

## Scripting language

Node.js, not Python, is the preferred scripting language for deploying and
operating a site with core. Use an `e9core` command first, then a small
Node.js script. Do not write Python helper scripts for setup, deploy, import,
or upgrade. See [docs/deploy.md](docs/deploy.md#scripting-use-nodejs-not-python).

## Setup wizard

People should use the HTML wizard (`npx e9core serve`, then the printed
`/setup?token=…` URL). When you walk someone through setup yourself, ask the
**same questions in the same order** and pass each answer to the **same
function** the wizard calls: `runSetupStep` in [bin/setupFlow.js](bin/setupFlow.js).

The prompts live in [api/setupSteps.js](api/setupSteps.js) (`SETUP_STEPS`). The
wizard page renders those strings. Do not invent a second questionnaire, and
do not call Wrangler or write `.env` by hand for these steps.

The wizard only collects answers. It does not contain a separate setup
implementation.

Ask, then run:

| Step | Ask | Command |
| --- | --- | --- |
| `choose` | Where will the production site run? **Cloudflare** or **Your own servers** | `npx e9core setup --step choose --host cloudflare` or `--host node` |
| `whoami` | Which Cloudflare account is logged in on this development machine? | `npx e9core setup --step whoami` |
| `login` | Log in to Cloudflare on this development machine? | `npx e9core setup --step login` |
| `plugins` | Which plugins should this site start with? The contact edition is recommended. | `npx e9core setup --step plugins` (the contact edition), `--plugin <path>`, or `--none` |
| `setup-cloudflare` | Create the local Cloudflare project? This does not deploy production. | `npx e9core setup --step setup-cloudflare` |
| `setup-node` | Create the local development database? This does not deploy production. | `npx e9core setup --step setup-node` |
| `preview` | Start a local Cloudflare preview on this development machine? | `npx e9core setup --step preview` |
| `deploy` | Deploy the production site to Cloudflare? Optional hostname. | `npx e9core setup --step deploy --domain www.example.com` |
| `write-config` | Write engine9-config.js for local development? | `npx e9core setup --step write-config` |
| `try-signup` | Save a test person on the local development site? Need an email and a name. | `npx e9core setup --step try-signup --email alex@example.com --given-name Alex` |
| `origins` | Independent hosts only: which origins may call the API? Include the local preview and the production site. | `npx e9core setup --step origins --origins https://www.example.com` |
| `rotate-public` | Replace the public key? | `npx e9core setup --step rotate-public` |
| `finish` | Finish setup and close the wizard on this development machine? | `npx e9core setup --step finish` |

`choose` is where the **production** site will run. The wizard itself always runs on this development machine. `setup-cloudflare` and `setup-node` create the local project only. `deploy` is the production Cloudflare deploy. `whoami`, `login`, `setup-cloudflare`, `preview`, and `deploy` follow a Cloudflare answer. `setup-node` follows your own servers. `plugins` comes before `setup-cloudflare` or `setup-node`, so every database setup creates gets the chosen plugins. `try-signup` needs `npx e9core serve` already running.

`--host cloudflare` or `--host node` without `--step` records that choice and
then runs the matching create step (`setup` or `setup --node`).

The production Worker does not mount `/setup`. Do not add the wizard to the
Worker. Finish removes `E9_SETUP_TOKEN`. Reopen only with
`npx e9core serve --setup`.

Do not start HTTP servers unless the person asked to open the wizard or try
the site.

`npx e9core setup --remote` is the one production setup path, on a laptop,
in CI, and in an agent session. It decides from the target (the D1 tables,
the Worker's secret list), creates only what is missing, never replaces an
existing key or secret without `--rotate`, and touches no local database or
`.env`. Do not write a guard script around it, run it in a scratch folder,
or add a fallback that makes a secret. When a site has no terminal, use the
workflow in [docs/no-command-line.md](docs/no-command-line.md).

## Project

`@engine9/core` is a standalone library that creates an engine9-standard
database and HTTP endpoints. The database it deploys is the project's primary
database. Astro, Next.js, and other schemas use that same database when their
table names do not collide with engine9 tables. engine9 is the standard
(tables, fields, pipeline, scopes) as well as the code. Public libraries that
share it include [`@engine9/schemas`](../schemas) and
[`@engine9/id`](../id); the festival [`demo-festival`](../demo-festival) is a
site built on both. The private `server` repo is for people who already have
an engine9-capable database.

Table names are immutable. The published names are the standard. Keep
`person`, `event`, and the rest as published in `@engine9/schemas`.

When a new build needs a table, decide in this order:

1. Use a matching schema plugin from `@engine9/schemas` (an event is
   `@engine9/schemas/event`: `event`, `person_event`).
2. If none matches and the feature is a primary extension of engine9, add
   a schema plugin (`@engine9/schemas/<name>`) for shared tables or a plugin
   (`@engine9/plugins/<name>`) for a deployable integration. Those table names
   join the standard and stay fixed.
3. Otherwise self-scope project-local or third-party plugin tables with a
   stable company+use-case stem in the schema names (`acme_blog_post`,
   `cms_page`). Do not set `metadata.prefix` for ordinary third-party
   plugins; leave `table_prefix` empty so SQL can use fixed names. The hex
   allocator (`metadata.prefix` → `{prefix}_{hex}_`) stays for multi-instance
   cases only.

Human-facing writeup: [docs/deploy.md](docs/deploy.md#the-project-database)
and [README.md](README.md#the-project-database).

## Applying schema SQL to D1

Database triggers are an anti-pattern here. They are hard to see, hard to
change, and they do not belong in business logic. Do not add one.

The only trigger is a SQLite stand-in for a column default. MySQL keeps
`modified_at` current with `ON UPDATE CURRENT_TIMESTAMP` on the column.
SQLite has no such clause, so `getPostCreateStatements` in
[lib/sql/dialects/SQLite.js](lib/sql/dialects/SQLite.js) emits one
`AFTER UPDATE` trigger per `modified_at` column. Its body is the only
`begin`/`end` block this package writes. `BEGIN` elsewhere is a transaction
(`BEGIN` / `BEGIN TRANSACTION`), which `dumpSqliteFile` strips because D1
rejects those lines. Upserts already omit `modified_at`; the database fills
it. Do not put other rules in that trigger or copy it for a new behavior.

`dumpSqliteFile` ([bin/setup.js](bin/setup.js)) and `e9core sqlite-ddl` both
emit that trigger when the schema has `modified_at`. `npx e9core setup`
builds a fresh default install in a temporary folder, loads its dump, and
deletes it. Setup keeps no schema file. How it loads depends on the
project's Cloudflare CLI ([Cloudflare CLI](#cloudflare-cli-cf-and-wrangler)):

- cf: the dump's statements go to D1 `/query` (`cf d1 query`, or
  `cf d1 raw --local`) in requests of whole statements up to 90 KB
  (`dumpSqliteStatements`, `cfD1Load`).
- wrangler: `wrangler d1 execute <database> --file` (D1's import API).

D1 `/query` used to treat the `;` inside `CREATE TRIGGER … begin … end` as
the end of the statement, so a statement after a trigger body arrived as a
fragment: `incomplete input: SQLITE_ERROR [code: 7500]`. That is why setup
used `--file`, and why `d1 migrations apply` (which appends a
`d1_migrations` insert and posts to `/query`) failed on these files
([developer-platform#15](https://github.com/cloudflare/developer-platform/issues/15),
[#113](https://github.com/cloudflare/developer-platform/issues/113)).
Cloudflare has fixed it: on 2026-12-14 a remote D1 database took setup's
whole dump (10 `modified_at` triggers, lowercase `begin`) in one
`cf d1 query`, and took `d1 migrations apply` with a trigger in the file
through both cf and wrangler; the triggers fire. Do not rewrite the trigger
to work around a 7500. If one comes back, collect the SQL and the request
and report it there; a wrangler project can load the same file with
`--file`.

## Cloudflare CLI (cf and wrangler)

Cloudflare is replacing wrangler with `cf`. Core supports both while sites
move; the user guide is [docs/cloudflare-cli.md](docs/cloudflare-cli.md).

- [bin/cloudflareProject.js](bin/cloudflareProject.js) decides which a
  project uses (`cloudflare.config.ts` → cf, `wrangler.jsonc` → wrangler,
  neither → cf; `E9_CLOUDFLARE_CLI` or `setup --cli` overrides), reads
  `cloudflare.config.ts` (a child Node process imports it and prints JSON, so
  callers stay synchronous), and writes it for a new project.
- [bin/cfCli.js](bin/cfCli.js) is every cf command core runs. Each takes
  `run(args, input)`; tests pass a fake (`test/cloudflareCli.test.js`).
- The wrangler code is unchanged in setup.js, setupKeys.js, status.js,
  temporaryKey.js, and wranglerProject.js, behind a `cf` branch. It prints a
  deprecation notice (`wranglerDeprecationNote`). When wrangler support ends,
  delete those branches; nothing else changes.
- cf names D1 databases by id. It has no `d1 execute --file` and no
  `d1 export`. Pass SQL as `--sql=<text>` (cf reads a value starting with
  `--` as a flag). A Worker that was never deployed cannot take a secret
  through `cf workers secrets`; setupKeys returns those as `pendingSecrets`
  and `setup --remote` sends them with the first `cf deploy --secrets-file`.
  Secret values go on stdin or in that temporary file, never in argv.
- `--env` is wrangler-only. A cf project has one deployment in core for now.

## Schemas

`@engine9/schemas` is a peer of this package. A site installs both, as
siblings. The copy the site installed is the one core reads. Each directory
in it with an `index.js` is a schema plugin (`@engine9/schemas/person`); its
table definitions are that directory's `schema.js`.

When you deploy or set up a site, install both:

```
npm install @engine9/core @engine9/schemas
```

`@engine9/schemas` publishes on its own. When its tables or transforms change,
upgrade it in the site and redeploy:

```
npm install @engine9/schemas@latest
npx cf deploy          # npx wrangler deploy on a wrangler project
npx e9core upgrade --url https://www.example.com
```

Leave `@engine9/core`'s version alone when only `@engine9/schemas` changed,
including when it ships a new upgrade: upgrades live in the schema plugins.

## Required plugins and editions

`REQUIRED_PLUGINS` ([lib/requiredPlugins.js](lib/requiredPlugins.js)) is the
one list of plugins core keeps: `@engine9/schemas/plugin`, `person`,
`segment`, and `source_code`, whose tables core reads and writes itself.
Every database gets them (`installRequiredPlugins`, from setup and from
`e9core upgrade`). Keep it slim. Never add a plugin that stores contact
details (`person_name`, `person_email`, `person_phone`, `person_address`):
a PII-free account cannot install it.

Core installs nothing else by default. There is no default set, no
`installDefaultPlugins`, and no setting that picks one. A site installs what
it needs after setup with `e9core install --plugin <path>`. An **edition** is
a plugin in `@engine9/schemas` (`editions/contact`, `editions/pii-free`) whose
`include` list adds to the required plugins. Core's logic never names an
edition and never treats a plugin with an `include` list as special: install,
build-plugins, status, and upgrade follow `include` the same way for any
plugin. Do not bring back the word "stack".

New sites start with the **contact edition**, so a first install just
works: signup, login, and adding admins by email expect it. The wizard's
`plugins` step (before `setup-cloudflare`/`setup-node`) recommends it and
records the choice in `package.json` `"engine9": { "install": [...] }`; setup
installs those plugins after the required ones in every database it creates.
When you walk someone through setup, recommend the contact edition. Do not
offer the pii-free edition to a new user. If they ask for something else, say
first that another edition, or none, changes what the site can do (no names
or email addresses: no email to people, no admins added by email; and no
sign-in without `@engine9/schemas/login`), and only then take
`--plugin <path>` or `--none`.

Sign-in is the `@engine9/schemas/login` plugin (`person_login`). It is not
required, and no edition includes it: a site that signs people in adds it
on purpose (`"engine9": { "install": [..., "@engine9/schemas/login"] }`, or
`upgrade --plugin`). Core never installs it on its own outside an upgrade: the plugin's
`person_login` upgrade turns it on where people sign in (`sign_in` from the
site, a `roles` row, or `upgrade --plugin @engine9/schemas/login`). `loginMode` ([auth/logins.js](auth/logins.js)) is
`on`, `legacy` (not yet upgraded: the earlier lookup), or `off` (no
sign-in: every sign-in stops with `sign_in_off`). Do not add a dedupe
fallback for `off`, do not add the plugin to `REQUIRED_PLUGINS` or to an
edition, and keep login code out of the people pipeline, dedupe, and
`POST /people`: only sign-in routes, role grants by email, status, and the
`signin` commands read `person_login`. Outside `on`, sessions and roles
behave exactly as before the plugin existed, except that sign-in starts at
Identity Level 2 in every mode.

`exclude_pii` only refuses plaintext contact plugins, and any plugin that
includes one. It never chooses what to install.

## Upgrades

Install, deploy, then `e9core upgrade`, for every release and every database.
A deploy never changes the database. Full process: [docs/upgrading.md](docs/upgrading.md).

`e9core upgrade` runs `PluginWorker.upgrade` (`lib/upgrades`): the upgrade
window, then the upgrades the `@engine9/schemas` plugins declare, then any
missing required plugin and a reinstall of the installed `@engine9/schemas`
plugins (`@engine9/schemas/plugin` first). Each real run writes one `upgrade` record
to the audit log; there is no ledger in the database, because every run
asks every upgrade again. Each install records itself in the
`last_install*` columns of its `plugin` row. Do not keep upgrade or install
records in `setting`: settings are what people set. `--url` posts to the site's
`POST /api/admin/upgrade` (admin key), so a Cloudflare site upgrades its own
D1 inside the Worker. `--remote` does the same with an admin key that exists
for that one command (bin/temporaryKey.js); CI uses it. `--db` runs locally. The server uses
`e9 pluginworker upgrade -a <account_id>` or MCP `plugin` `upgrade`.

Core holds the upgrade machinery only, never an upgrade. `lib/upgrades` is
the runner, discovery (`declared.js`), the window (`window.js`), named
runs (`plugins.js`), and the audit record. Do not add a file there that knows
about a particular table or plugin. A plugin change that removes, renames, or
moves a column, changes a column's type, or changes an inbound step that
saved snapshots name ships an upgrade in that plugin, in the same release
([docs/plugin-upgrades.md](docs/plugin-upgrades.md)):

- `upgrades: [{ id, since, description, optIn?, options?, shouldUpgrade, run }]`
  on the plugin's default export, in an `upgrades.js` beside its `index.js`
  (never an `upgrades/index.js`, which would be a plugin).
- `shouldUpgrade(ctx)` answers from `ctx.snapshot` (the schema) and the
  `plugin` and `setting` rows only. Never read people tables there.
- `run(ctx)` must be safe to re-run and must use only `sqlWorker.query`,
  `describe`, `list`, `install`, `tableType`, and `changeColumnType`, so
  the same code runs on D1, SQLite, and MySQL.
- An upgrade may change other plugins' tables. A plugin can carry only
  upgrades and run by name without a plugin row.
- New code must still work on a database that has not been upgraded.
- For `@engine9/schemas`: add `docs/upgrade-<version>.md` here and tests on
  SQLite and the bundled Worker.

Upgrades are only run by `e9core upgrade` and checked by `e9core status`.
Never call `shouldUpgrade` or `run` from an install, a request, or the
people pipeline.

Upgrade windows replace a forever-growing list. `CORE_UPGRADE_FROM`
(`lib/version.js`) and each plugin's `upgradeFrom` name the oldest version
a database can be upgraded from directly. To retire an upgrade, raise the
window past its `since` and delete it. Do not keep an upgrade below its
package's window.

Do not use `d1 migrations` (cf or wrangler) for engine9 tables (see below).
Additive changes need no upgrade; the reinstall step deploys them.

`e9core upgrade` runs the upgrades of, and reinstalls, only `@engine9/schemas`
plugins. Do not widen it to every installed plugin. Any other plugin is
upgraded by name (`upgrade --plugin <path>`), and `e9core status` reports
when one is behind or has an upgrade that applies
([docs/status.md](docs/status.md)). `e9core upgrade` passes flags it does not
read to the upgrades; do not add a plugin's option to core's CLI.

There are two logs and they never mix: the data log (`logger`, people data,
large) and the audit log (`audit`: schema, plugins, keys, settings, role
membership; no people data beyond a role grant's subject). A new admin or
schema action writes to `audit`, never `logger`.

Plugin paths match exactly. Do not add alias spellings or prefixes for them.

## Plugins

Plugins are every `index.js` directory and `*.plugin.js` file inside the
packages listed in `package.json` `engine9.pluginPackages`; Node imports them
from `node_modules` when the process starts, Cloudflare compiles them into the
bundle when it deploys.

- `lib/pluginRegistry.js` is the registry interface and the error codes
  (`PLUGIN_CONFIG_INVALID`, `PLUGIN_PACKAGE_NOT_DECLARED`, `PLUGIN_NOT_FOUND`,
  `PLUGIN_IMPORT_FAILED`). Nothing under `lib/` reads plugin code from disk.
  `compileRegistryPlugin` attaches `settings` and `credentials` from the
  module onto the compiled plugin object.
- `bin/nodePluginRegistry.js` (`@engine9/core/plugins/node`) is the Node
  registry. `dynamicPluginPackages` (re-read on every use) is Node only.
- `bin/buildPlugins.js` (`e9core build-plugins`) serializes the same discovery
  for a bundle. `e9core setup` puts it in wrangler's `build.command`; do not
  tell people to run it by hand, and do not commit `engine9.plugins.js`.
- `lib/pluginCatalog.js` (`@engine9/core/pluginCatalog`) is the published
  surface of one plugin (name, publisher, credentials, settings, methods):
  build, validate, bundle, and the secrets definition derived from
  `credentials`. The standard is [docs/plugin-catalog.md](docs/plugin-catalog.md);
  the JSON Schema is [docs/plugin-catalog.schema.json](docs/plugin-catalog.schema.json)
  (`@engine9/core/pluginCatalog.schema.json`). `e9core catalog build` /
  `catalog validate` produce and check entries the same way install discovers
  plugins. Core has no catalog of its own; a host may supply entries through
  `PluginWorker.getPluginCatalogEntry`.
- Settings are not credentials. Credentials belong in the entry's
  `credentials` (or a package `credentials` export); settings are warehouse
  `setting` rows. See `lib/pluginSettings.js`.
- No `install({ source })`, no absolute plugin paths, no second loader. A
  plugin that is not in a listed package is an error with one of the codes
  above. In this
repository, tests use the sibling checkout (`file:../schemas` in
devDependencies). Keep that path. The peer range in package.json is what a
deployed site must satisfy.

An identity provider is optional. Production defaults to delegate
([docs/identityProviders/delegate.md](docs/identityProviders/delegate.md)).
Local development does not require one.

## Sign-in on a site built with core

When a site adds login, check first that its database has the login plugin
(`@engine9/schemas/login`, which no edition includes). Without it,
every sign-in stops. Then build the **Login button**,
the button in `demo-festival`'s header. The default is two lines in the
header of every page; core serves the script (`GET /api/auth/login.js`,
[auth/loginButton.js](auth/loginButton.js)) with the site's public key:

```html
<span data-e9-login-widget></span>
<script src="/api/auth/login.js" defer></script>
```

Never ask the owner for the public key or paste it into a page for this; a
site set up only in GitHub has no way to read it. Only a site that needs
roles in the dialog or its own `onLogin` calls `loginWidget` itself
([docs/sign-in.md](docs/sign-in.md#2-add-the-login-button)). The button is
optional: a site without login leaves it out, and
`config.signIn.loginButton: false` turns the route off.

- Do not make a plain link to `/api/auth/start`, or a bare
  `<button data-e9-login>`, the site's Login control. Both sign in, but the
  person cannot see who they are signed in as, switch email, or log out.
  The link is the no-JavaScript fallback and where `requireRole` sends
  signed-out visitors.
- Do not build a header of text links (the email, "Use a different email",
  "Log out"). The Login button shows the email, and its dialog has Switch
  email, Role, and Log out.
- Do not write a sign-in route, a callback, or a session of the site's own.
  Gate private pages with `requireRole`.
- Any doc in this repository that shows how to sign in leads with this
  button. Keep the README, `docs/sign-in.md`, `docs/deploy.md`,
  `docs/no-command-line.md`, `docs/identityProviders/delegate.md`, the setup
  output (`loginButtonNote` in `bin/setup.js`), and the setup wizard showing
  the same two lines (`loginButtonSnippet()`).

## Tests

```
npm test
```

Auth-related only:

```
npm run test:auth
```

One file:

```
node --import ./test/setup-plugins.js --test test/<name>.test.js
```

Always run tests through an npm script or with `--import
./test/setup-plugins.js`. That file registers the Node plugin registry. Without
it, any test that loads a worker fails with `PluginLoadError: Plugin
@engine9/schemas/plugin cannot load: no plugin registry is configured`. That
error means the test was started without the import, not that the code under
test is broken. Do not "fix" it in `lib/`.

Do not start HTTP servers unless asked.

## Permission levels

[PERMISSIONS.md](PERMISSIONS.md) is the normative description of the permission
levels (visitor, site role, admin, superadmin) and the requirements PL-1 to
PL-13 that outside security checks measure sites against. Read it before
changing roles, scopes, keys, sessions, or the superadmins file. A change that
alters any requirement updates that page in the same change. There are two
administrator tiers only: `admin` (database, `person_segment`) and
`superadmin` (a file, never a database). Do not add an `operator` role, a
third tier, or any API that edits the superadmins list. Admin definitions are
a core feature ([docs/admin-provisioning.md](docs/admin-provisioning.md)).
Migrating another system's admin list is that system's job: do not add a
migration, importer, or sync for an outside access list to core, and do not
add one to `server`.

## Identity

An identity provider is optional. People writes need an API key only.
Production defaults to delegate. Provider-specific terms (including UNID)
belong in [docs/identityProviders/delegate.md](docs/identityProviders/delegate.md),
not in setup docs.

- Vocabulary in core docs: **User**, **Domain**, **Identity Token**, **Identity Level**.
  The JWT claim remains `aud`.
- Do not invent OpenID Connect discovery, `id_token` aliases, or extra OIDC claims.
- A Core Session is an optional HMAC token the **host** delivers (cookie or
  `X-Engine9-Session`). Never required for authentication. The env name is
  `SESSION_SECRET`. It is the local authenticator so later requests skip the
  identity provider. Documented in [auth/README.md](auth/README.md).
- `SESSION_SECRET` and `AGENT_CREDENTIALS_SECRET` are made by a machine,
  never chosen by a person or by you: `npx e9core setup` / `setup-keys`
  (and `--remote`) on Cloudflare, `openssl rand -hex 32` on own servers. Do
  not ask someone for a value, invent one, or have someone paste one into a
  CI secret. Missing: `npx e9core setup-keys --remote` (never deploys; the
  deploy workflow's setup step does the same). Set but malformed, or leaked:
  `setup-keys --remote --rotate`. Core accepts only 64 hex characters
  (`signingSecretProblem` in [auth/hmac.js](auth/hmac.js)); do not loosen it.
- Roles may set `requiredAuth.minLevel`; that is authorization policy, not
  an identity level itself.
- Who a sign-in is comes from `person_login` only (`personForSignIn` in
  [auth/logins.js](auth/logins.js), PERMISSIONS.md PL-13). Do not find a
  person for sign-in, an admin check, or an agent through dedupe
  (`person_email`, the identifier store, `processPeople`): public forms write
  those. Do not add a writer of `person_login` outside `auth/logins.js` and
  the `person_login` upgrade, and do not delete its rows (retire them).
- Sign-in starts at Identity Level 2. Core never asks Delegate for less
  (`signInMinLevel` raises `signIn.minLevel`), refuses a token below it
  (`level_too_low`, before any read or write, in every `loginMode`), and
  treats a session below it as no session. Do not bring back a Level 0/1
  visitor path or self-join roles below Level 2. People who do not sign in
  are high volume (an email to millions) and are joined by what they send:
  imports and forms, through dedupe. Never route them through Delegate.
- Link tokens ([auth/linkTokens.js](auth/linkTokens.js),
  [docs/link-tokens.md](docs/link-tokens.md)) are an outside sender's ES256
  JWT (`typ: e9-link+jwt`) naming the person an email went to. They file
  one `POST /people` row that names no address or phone on that person
  (`applyLinkToken`), and nothing else: never a session, a role, a read, or
  a sign-in. The site lists public keys only. Do not let a link token join
  an identifier, apply to more than one row, or sign anyone in.
- Sign-in links (`e9core signin invite`, `POST /admin/logins`
  `action: invite`) are the one sign-in without Delegate. Core alone makes
  them, with `SESSION_SECRET`; never accept one from an outside sender.
  Only for an address with an active login (link, then invite); `GET
  /auth/link` changes nothing; one use, by `POST /auth/link` from that
  page; the session is Level 2. Do not raise that level or add a setting
  for it.
- A first sign-in with no login is a new person: never a record found by
  its address or its Domain UNID (do not bring back an "own visitor record"
  lookup; a people:write import can file a Domain UNID anywhere). A grant by
  email with no login is a new person. Never let a sign-in or a grant reach an existing record by
  its address, and do not bring back adoption, a "someone else signs in as
  this person" stop, or "This isn't me". Two rules that are each safe
  (dedupe joins by phone; sign-in finds by address) combine into a
  takeover. A login reaches an existing record only through an admin's
  link (`e9core signin link`), the login plugin's one-time copy, or a merge
  tool that follows [docs/merge-tools.md](docs/merge-tools.md). Do not add
  a merge tool or bulk linker to core.
- Sign-in stops (`login_reassigned`, `login_locked`, `sign_in_off`), Add a
  sign-in address, Switch email,
  and Log out live in the Login button's dialog only. Do not build a site
  link or page for any of them; `/api/auth/callback` is the no-JavaScript
  fallback.

Do not git commit unless the user asks.

## Documentation: README versus release notes

[README.md](README.md) and `docs/` describe the current best practice only.
Write them as if nothing used to be different. What changed, what was
retired, and what a site must change at each release goes in
[CHANGELOG.md](CHANGELOG.md). Every version bump adds a section there with a
"what a site changes" table naming the variable, option, or code to change.

A temporary notice (a retired host, a deprecation window) is allowed in the
README only between `<!-- REMOVE-AFTER <date> -->` and
`<!-- END REMOVE-AFTER <date> -->` comments, with the removal date one week
after the retirement. Remove the block on that date.
