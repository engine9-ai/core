/*
  `--remote` on `e9core upgrade`, `status`, `segment`, and
  `install`: a short-lived admin key for one command against
  the deployed site, for a machine that holds no admin key (a CI runner, an
  agent session, a laptop whose .env.production is gone).

  Whoever can write the site's D1 database through cf or wrangler can already
  change anything in it, so writing one more api_key row gives that machine
  nothing new. The row expires on its own (expires_at, checked on every
  request) and is deleted when the command ends. Only its hash is stored.
  The key is never printed or written to a file.
*/
import { randomUUID } from 'node:crypto';
import { generateApiKey } from '../auth/index.js';
import { apiKeyInsertSql, runWrangler } from './setupKeys.js';
import { wranglerProject } from './wranglerProject.js';
import { cfProject, cloudflareTool } from './cloudflareProject.js';
import { cfD1Find, cfD1Query, cfRunner } from './cfCli.js';

export const TEMPORARY_KEY_NAME = 'e9core-temporary';
export const TEMPORARY_KEY_MINUTES = 15;

const esc = (s) => String(s).replaceAll("'", "''");

/**
 * The deployed site's URL: --url, else the one custom-domain route in
 * wrangler.jsonc. Throws when neither names it.
 */
export function remoteSiteUrl({ url, cwd = process.cwd(), env } = {}) {
  if (url) return url;
  const project = cloudflareTool(cwd) === 'cf' ? cfProject(cwd, env) : wranglerProject(cwd, env);
  if (project?.url) return project.url;
  throw new Error(
    `--remote needs the site's address: pass --url https://www.example.com${project ? ` (${project.file} has no single custom domain to take it from)` : ''}`
  );
}

/*
  How the temporary key reaches the database. A cf project (cloudflare.config.ts)
  runs the SQL with `cf d1 query`; a wrangler project with
  `wrangler d1 execute --remote --command`, through `run`.
*/
function keyExecutor({ cwd, env, d1, run, cfRun }) {
  if (cloudflareTool(cwd) === 'cf') {
    const project = cfProject(cwd, env);
    if (!project) {
      throw new Error(
        '--remote needs cloudflare.config.ts (cf) or wrangler.jsonc with a DB binding in this folder (the site whose database gets the temporary key).'
      );
    }
    const runCf = cfRun || cfRunner(cwd, { accountId: project.accountId });
    const id = d1 && d1 !== project.databaseName ? cfD1Find(runCf, d1) : project.databaseId;
    if (!id) throw new Error(`--remote: no D1 database ${d1 ? `named "${d1}"` : 'in the DB binding of cloudflare.config.ts'}.`);
    return (sql) => cfD1Query(runCf, id, sql);
  }
  const project = wranglerProject(cwd, env);
  const databaseName = d1 || project?.databaseName;
  if (!databaseName) {
    throw new Error('--remote needs wrangler.jsonc with a DB binding in this folder (the site whose database gets the temporary key).');
  }
  const envFlag = env ? ['--env', String(env)] : [];
  return (sql) => run(['d1', 'execute', databaseName, '--remote', ...envFlag, '--command', sql], cwd);
}

/**
 * Runs fn(key) with an admin key that exists only for this call.
 * `run(args, cwd)` runs `npx wrangler <args>` and throws on failure (a
 * wrangler project); `cfRun(args)` runs `npx cf <args>` (a cf project).
 */
export async function withTemporaryAdminKey(
  { cwd = process.cwd(), env, d1, minutes = TEMPORARY_KEY_MINUTES, run = runWrangler, cfRun, now = () => new Date() } = {},
  fn
) {
  const execute = keyExecutor({ cwd, env, d1, run, cfRun });
  const started = now();
  const expiresAt = new Date(started.getTime() + minutes * 60_000).toISOString();
  const id = randomUUID();
  const key = generateApiKey({ scopes: ['admin'] });
  // An earlier run that was killed before it could clean up leaves an expired row.
  execute(
    `DELETE FROM api_key WHERE name = '${TEMPORARY_KEY_NAME}' AND expires_at < '${esc(started.toISOString())}'; ${apiKeyInsertSql({
      id,
      name: TEMPORARY_KEY_NAME,
      key,
      scopes: ['admin'],
      expiresAt
    })}`
  );
  try {
    return await fn(key, { id, expiresAt });
  } finally {
    try {
      execute(`DELETE FROM api_key WHERE id = '${esc(id)}';`);
    } catch (e) {
      console.error(`Could not delete the temporary key ${id}; it expires at ${expiresAt}. ${String(e?.message || e)}`);
    }
  }
}
