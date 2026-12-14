# Cloudflare's CLI: `cf` and wrangler

Cloudflare has replaced wrangler with a new command-line tool, `cf`
([cf docs](https://developers.cloudflare.com/cf/)). `cf` 1.0 shipped on
December 8, 2026. Cloudflare keeps fixing wrangler for 18 months after the
`cf` beta ends, then stops.

From release 1.23, `@engine9/core` works with both:

| Your project has | `e9core` uses | |
| --- | --- | --- |
| Nothing yet (a new project) | `cf` | The default. `setup` writes `cloudflare.config.ts` |
| `cloudflare.config.ts` | `cf` | Also a project you moved with `cf migrate` |
| `wrangler.jsonc` and no `cloudflare.config.ts` | wrangler | **Deprecated.** Every command still works, and prints how to move |

To override that choice, set `E9_CLOUDFLARE_CLI=cf` or
`E9_CLOUDFLARE_CLI=wrangler`. For a new project you can also pass
`setup --cli wrangler`.

Every `e9core` command works the same with either tool: `setup`,
`setup --remote`, `setup-keys`, `upgrade --remote`, `install --remote`,
`status`, and the setup wizard.

## A new project

You need Node.js 22.23 or later, or 24.22 or later, because `cf` requires it.

```bash
npm install @engine9/core @engine9/schemas
npx cf auth login                  # once; opens a browser
npx e9core setup --step plugins    # start with the contact edition (recommended)
npx e9core setup
npx cf dev                         # local site and API, local D1
npx e9core setup --remote          # production: D1 tables, secrets, deploy
```

**Logging in.** `cf auth login` opens Cloudflare's consent page. Accept it as
it is. The two switches under **Sensitive scopes** ("Account API Token
Provisioning", "API Tokens Write") can stay off. `e9core` never creates API
tokens.

**Several Cloudflare accounts.** If your login can use more than one
account, setup stops and lists them. Choose the account that should own the
site, then run setup again:

```bash
CLOUDFLARE_ACCOUNT_ID=<account id> npx e9core setup
```

**What setup writes:**

- `cloudflare.config.ts`: the Worker name, the account, the D1 database
  (binding `DB`), `E9_ACCOUNT_ID`, and the custom domain if you passed
  `--domain`. This file is yours. Setup writes it once and only reads it
  after that.
- `wrangler.config.ts`: the bundler settings `@engine9/core` needs. `cf`
  builds this kind of Worker with wrangler's bundler, so `cf` and `wrangler`
  are both devDependencies. Setup installs them if they are missing.
- `"type": "module"` in `package.json`. `cf` loads `cloudflare.config.ts` as
  an ES module. `npm init` writes `"type": "commonjs"`. Setup switches that
  to `"module"` when the project has no `.js` files of its own that the switch
  would affect. Otherwise it stops and tells you which files those are.
- `.env`, `engine9.db`, and the local D1 tables, the same as before. `cf`
  keeps local data in `.cloudflare/`. Setup adds that folder to `.gitignore`.

**Adding a custom domain later.** Setup does not edit an existing
`cloudflare.config.ts`. Add the domain yourself:

```ts
worker: {
  domains: ["www.example.com"],
  // ...
}
```

## Moving a wrangler project to cf

`npx e9core status` and every `setup` run on a wrangler project print this
notice:

```
Deprecated: this project uses wrangler (wrangler.jsonc). Cloudflare is replacing wrangler with cf, and a future @engine9/core release drops wrangler.
  Move with: npm install --save-dev cf && npx cf migrate. Steps: node_modules/@engine9/core/docs/cloudflare-cli.md
```

To move a project:

1. **Install cf and log in.** Check your Node version first (see above).

   ```bash
   npm install --save-dev cf
   npx cf auth login
   ```

2. **Convert the config.** `cf migrate` writes `cloudflare.config.ts` and
   `wrangler.config.ts` from `wrangler.jsonc`. It keeps the Worker name, the
   D1 database, the variables, and the routes. Preview the changes first:

   ```bash
   npx cf migrate --dry-run
   npx cf migrate
   ```

   Then resolve any TODO comments it leaves in `cloudflare.config.ts`.

3. **Delete `wrangler.jsonc`.** Once `cloudflare.config.ts` exists, `cf` and
   `e9core` both ignore `wrangler.jsonc`. Keeping it means two configs that
   can drift apart.

4. **Keep your local data.** wrangler kept local D1 in `.wrangler/state`; `cf`
   keeps it in `.cloudflare/state`. The layout is the same, so copy it across:

   ```bash
   mkdir -p .cloudflare/state && cp -R .wrangler/state/v3 .cloudflare/state/
   ```

5. **Change what deploys.**
   - In `package.json` scripts and CI workflows, replace `wrangler deploy`
     with `cf deploy`, and `wrangler dev` with `cf dev`.
   - Workers Builds (deploys on push): in the Cloudflare dashboard, open
     the Worker, then **Settings → Builds**, and set the deploy command to
     `npx cf deploy`. The build needs the same Node version as `cf`; set
     `NODE_VERSION` in the build variables if its default is older.
   - CI that logs in with `CLOUDFLARE_API_TOKEN` keeps the same token:
     `cf` reads the same variable.

6. **Check.**

   ```bash
   npx e9core setup           # adds .cloudflare to .gitignore
   npx e9core status --remote
   ```

**Projects that use wrangler environments** (`--env staging`, an `env`
block in `wrangler.jsonc`) should keep wrangler for now. `cf` has modes
instead, and `e9core` does not support a second `cf` deployment yet. A
`--env` on a `cf` project stops with that message.

## Command equivalents

| wrangler | cf |
| --- | --- |
| `wrangler login` | `cf auth login` |
| `wrangler whoami` | `cf auth whoami` |
| `wrangler dev` | `cf dev` |
| `wrangler deploy` | `cf deploy` |
| `wrangler tail` | `cf observability tail --worker <name>` (needs Workers Logs on) |
| `wrangler secret put NAME` | `cf workers secrets update --worker <name> --name NAME --type secret_text` (value on stdin) |
| `wrangler secret list` | `cf workers secrets list --worker <name>` |
| `wrangler d1 list` | `cf d1 list` |
| `wrangler d1 info <name>` | `cf d1 get <database id>` |
| `wrangler d1 execute <name> --remote --command "…"` | `cf d1 query <database id> --sql="…"` |
| `wrangler d1 execute <name> --local --command "…"` | `cf d1 raw <database id> --local --sql="…"` |
| `wrangler d1 execute <name> --remote --file x.sql` | `cf d1 query <database id> --sql="$(cat x.sql)"` (small files; see below) |
| `wrangler d1 export` | none yet |
| `wrangler rollback` | `cf workers deployments create` with an earlier version at 100% |
| `wrangler types` | `cf workers types` |

`cf` names a D1 database by its id, never by its name. The id is in
`cloudflare.config.ts`, and `cf d1 list` shows it.

## D1 and the schema SQL

- **Setup loads the schema through `/query`.** `cf` has no
  `d1 execute --file`. Setup sends its schema dump to D1's `/query` endpoint
  instead, as whole statements in requests of up to 90 KB.
- **Triggers now work there.** D1's `/query` endpoint used to reject
  statements that followed a `CREATE TRIGGER … begin … end` body
  (`incomplete input: SQLITE_ERROR [code: 7500]`). It now accepts them. We
  checked on 2026-12-14: setup's dump, including the `modified_at` triggers,
  loaded in one request, and so did `d1 migrations apply` with a trigger in
  the file, through both `cf` and wrangler. Earlier releases of this package
  said that to load trigger SQL, you had to use `--file`. A wrangler project
  still does that.
- **Passing SQL to `cf`.** Use `--sql="…"`, with the `=`: `cf` reads a value
  that starts with `--` (such as an SQL comment) as another flag. Linux
  limits one argument to 128 KB. For a bigger file, split it at statement
  boundaries, or use D1's import API
  ([import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)).
- **The dump `status` checks.** `e9core status` used `wrangler d1 export`
  for its copy of the schema. On a `cf` project it reads `sqlite_master`
  instead.

## What happens to wrangler support

The wrangler path in `@engine9/core` is unchanged, and still tested. A
future major release removes it. `CHANGELOG.md` will announce that release
in advance. Until then, a wrangler project needs no changes, apart from
the notice above.

## When something goes wrong

| Message | Fix |
| --- | --- |
| `cf is not logged in` | `npx cf auth login` |
| `This Cloudflare login can use 2 accounts` | `CLOUDFLARE_ACCOUNT_ID=<id> npx e9core setup` |
| `Cannot use import statement outside a module` (from `cf`) | Set `"type": "module"` in `package.json` |
| `package.json says "type": "commonjs"` (from setup) | Rename the listed files to `.cjs`, or keep wrangler for now: `npx e9core setup --cli wrangler` |
| `cloudflare.config.ts is required` | `cf` only reads that exact file name. Rename a `.mts` or `.js` config |
| `Could not read cloudflare.config.ts … cf/config` | `npm install --save-dev cf` |
| `EBADENGINE … cf` during `npm install` | Use Node 22.23 or later, or 24.22 or later |
| `--env staging names a wrangler environment` | That project keeps wrangler for now. See [Moving a wrangler project to cf](#moving-a-wrangler-project-to-cf) |
