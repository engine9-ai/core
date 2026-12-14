# Run a site with no command line

This page is for a site whose owner works only in the GitHub and Cloudflare
web pages, and for an AI agent working in a hosted session with no Cloudflare
login. Neither has a terminal that keeps files between runs. In that setup
the only place a command runs is CI. Here that is a GitHub Actions workflow.

The setup commands are the same ones a laptop uses. `npx e9core setup
--remote` reads what production already has, meaning the D1 tables and the
Worker's secrets. It creates only what is missing. A second run, on a fresh
runner, changes nothing. Nobody copies a key or a secret by hand.

## What the owner sets

Three repository secrets (GitHub: **Settings**, **Secrets and variables**,
**Actions**, **New repository secret**):

| Secret | Value |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | A Cloudflare API token (Cloudflare dashboard: **My Profile**, **API Tokens**, **Create Token**). Start from the **Edit Cloudflare Workers** template, add **Account**, **D1**, **Edit**, and limit it to the one account |
| `CLOUDFLARE_ACCOUNT_ID` | The account that owns the Worker and its D1 database (Cloudflare dashboard: **Workers & Pages**, right-hand column) |
| `E9_SUPERADMINS` | Comma-separated emails that act as this site's admin, such as `owner@example.com`. Each must be a named person's address. Optional when the site already has admins in its database |

Two optional repository **variables**:

- `SITE_NAME`: the Worker name for a new site, such as `festival`
  (default `my-site`). Choose it before the first run and keep it: the
  site's ids derive from it, and its D1 database gets the same name.
- `SITE_URL` (`https://www.example.com`), when the site has no single custom
  domain in its project file, so the upgrade step can reach the site.

That is all. The API keys, `SESSION_SECRET`, and `AGENT_CREDENTIALS_SECRET`
are made by the workflow and stored as Worker secrets. Never choose one
yourself, and never paste one into a GitHub secret.

## The workflow

Copy [`cloudflare/github-deploy.yml.example`](../cloudflare/github-deploy.yml.example)
to `.github/workflows/deploy.yml` (GitHub can create the file in the browser:
**Add file**, **Create new file**). On every push to `main` it runs:

1. `npx e9core setup --remote --no-deploy`. It creates the D1 database and
   loads its tables when they are missing. It adds the API keys and signing
   secrets the Worker does not have yet. It never replaces one that exists.
2. `npx cf deploy`, with `E9_SUPERADMINS` from the repository secret
   (`npx wrangler deploy` on a site that still has `wrangler.jsonc`, which is
   deprecated: [cloudflare-cli.md](cloudflare-cli.md)).
3. `npx e9core upgrade --remote`. It upgrades the database to the code just
   deployed ([upgrading.md](upgrading.md)). `--remote` writes an admin key to
   D1 that expires after 15 minutes and is deleted when the step ends. No
   admin key is stored anywhere for this.

A deploy never changes the database by itself. Step 3 does that, every time.

**Start with the contact edition.** Before the first push, add one line to
`package.json` in GitHub (edit the file in the browser):

```json
"engine9": { "install": ["@engine9/schemas/editions/contact"] }
```

(Keep any other keys already in `"engine9"`.) Step 1 then installs it with
the tables: names, email, phone, postal address, timeline, and transactions,
which is what signup, login, and adding admins by email expect. A site whose
database already exists runs the workflow by hand (below) once, with command
`install` and options `--plugin @engine9/schemas/editions/contact`.

Advanced: another edition, or only the required plugins, changes what the
site can do. Without the contact edition the site keeps no names or email
addresses: it cannot email people, signups keep less, and admins cannot be
added by email.

**Sign-in needs the login plugin** (`@engine9/schemas/login`), which no
edition includes. For a new site, add it to the same line:
`"install": ["@engine9/schemas/editions/contact", "@engine9/schemas/login"]`.
A site whose database already exists runs the workflow by hand with command
`upgrade` and options `--plugin @engine9/schemas/login`. Read the `@engine9/schemas` README and
understand what you give up before you choose.

Run by hand (**Actions**, **Deploy**, **Run workflow**), it takes three
inputs:

| Input | Use |
| --- | --- |
| `command` | `upgrade` (default), or `install` to add a plugin or an edition to the site |
| `options` | Extra flags for that command: `--dry-run`, `--plugin <path>` (`install` needs it, e.g. `--plugin @engine9/schemas/editions/contact`), or an opt-in upgrade such as `--drop-name-columns` |
| `rotate` | Replace production's API keys and signing secrets. Everyone signed in signs in again. Use it when a key or secret leaked, or when the status page says so |

## Administering the site

Sign in as a superadmin, or as a member of the site's `admin` role, at
Identity Level 3 or higher (Google, for example; an emailed link is not
enough). Then open:

```
https://www.example.com/api/admin/status
```

The page checks whether the database matches the deployed code
([status.md](status.md)). It is read-only. A signed-out visit goes to sign-in
and comes back. A person without the role gets a 403 that offers another
account.

Each failing check names a fix that needs no terminal: "run the deploy
workflow again", "run it by hand with these options", or a line to add to
`cloudflare.config.ts` (or `wrangler.jsonc`) in GitHub's editor. The command for the same fix is shown
under it.

Upgrades, segment changes, and every other admin route still need the admin
key. The workflow covers upgrades. The rest takes `--remote` from any machine
with a Cloudflare token (below).

## The production admin key

The workflow stores production's admin key as the Worker secret
`E9_ADMIN_API_KEY`. Cloudflare never shows a secret again, so no person ever
holds it. That is intended:

- Upgrades run in the workflow with a temporary key (`--remote`).
- Status is the browser page above.
- A command run elsewhere that needs admin access (`e9core status`,
  `segment`, `install`) takes `--remote` in any folder with
  the site's `cloudflare.config.ts` (or `wrangler.jsonc`) and a Cloudflare token.

To replace the key, run the workflow with `rotate`.

## A laptop on the same site

A developer can still work on a site the workflow deploys. `npx e9core setup`
makes the local project. When the site commits `public/engine9-config.js`,
setup uses the public key in it, so that page works locally too (the Login
button needs nothing: it takes the key from the environment). Keep the workflow as the only thing that deploys: push to deploy,
and do not run `setup --remote` without `--no-deploy`. Key and secret fixes
are `npx e9core setup-keys --remote`, which never deploys. Upgrades, status,
and segment changes from the laptop take `--remote`.

## Agents

An agent session that writes the site's code needs no Cloudflare login and
no secrets. It commits and pushes; the workflow sets up, deploys, and
upgrades. Do not ask the owner to run a command or to paste a value. For
login, add the two lines in [Letting visitors log in](#letting-visitors-log-in);
never ask for the public key. When
something fails, read the workflow's log and the status page, and change the
code or the workflow inputs.

## Letting visitors log in

Optional. A site whose visitors log in adds two lines to the header of every
page, in GitHub's editor or by an agent's commit:

```html
<span data-e9-login-widget></span>
<script src="/api/auth/login.js" defer></script>
```

That is the Delegate Login button
([sign-in.md](sign-in.md#2-add-the-login-button)). The deployed Worker
serves the script with the public key the workflow made, so nobody needs to
see or copy a key. The site's Domain must also be allowed on Delegate.

## What this needs from the site

- `@engine9/core` and `@engine9/schemas` in `package.json`, and the
  `package-lock.json` committed (`npm ci` installs from it).
- Nothing else for a new site. On the runner, setup writes
  `cloudflare.config.ts` and `wrangler.config.ts`, finds the site's D1
  database by name (it creates it on the first run), and installs `cf` and
  `wrangler`. Add `cf` and `wrangler` to `devDependencies`, and commit the two
  config files when you can, so the repository matches the deployed Worker
  and the runner does less.
- A site that already has `wrangler.jsonc` committed keeps deploying with
  wrangler, which is deprecated. Moving it: [cloudflare-cli.md](cloudflare-cli.md).

To pick up a new `@engine9/schemas`, change its version in `package.json`
and `package-lock.json` (Dependabot can open that pull request) and merge.
The workflow deploys and upgrades.
