/*
  Account-wide warehouse settings. Read from the account DB — not accounts.d.

  - exclude_pii: `@engine9/schemas/utilities/limited-pii` (only when that plugin is installed)
  - fiscal_year_start: `@engine9/schemas/plugin` (the core plugin, on every account), MM-DD

  exclude_pii refuses plaintext contact plugins, including any plugin that
  includes one. It does not choose what to install.
*/
import { Buffer } from 'node:buffer';
import { isMissingTableError } from './sql/shared.js';
import { getPluginSettings } from './pluginSettings.js';
import { FISCAL_YEAR_START_SETTING, normalizeFiscalYearStart } from './fiscalYear.js';

const CORE_PLUGIN_PATH = '@engine9/schemas/plugin';
const LIMITED_PII_PLUGIN_PATH = '@engine9/schemas/utilities/limited-pii';

/** Plugins that store plaintext names, email, phone, or postal address. */
const PLAINTEXT_PII_INSTALL_PATHS = [
  '@engine9/schemas/person_name',
  '@engine9/schemas/person_email',
  '@engine9/schemas/person_phone',
  '@engine9/schemas/person_address',
  '@engine9/schemas/transaction/contact_details'
];

function isTruthyExcludePii(value) {
  return value === true || value === 1 || value === '1' || String(value).toLowerCase() === 'true';
}

async function settingsForPluginPath(worker, pluginPath) {
  const { data: plugins } = await worker.query({
    sql: 'select id from plugin where path=? limit 1',
    values: [pluginPath]
  });
  const pluginId = plugins?.[0]?.id;
  if (!pluginId) return null;
  return getPluginSettings(worker, { pluginId });
}

/**
 * Read `exclude_pii` (utilities/limited-pii).
 * Missing tables / rows → { exclude_pii: false }.
 */
async function readCorePluginSettings(worker) {
  try {
    const { tables } = await worker.tables();
    if (!tables.includes('plugin') || !tables.includes('setting')) return { exclude_pii: false };
    const limitedSettings = await settingsForPluginPath(worker, LIMITED_PII_PLUGIN_PATH);
    return { exclude_pii: isTruthyExcludePii(limitedSettings?.exclude_pii) };
  } catch (e) {
    if (isMissingTableError(e)) return { exclude_pii: false };
    throw e;
  }
}

/**
 * The account's fiscal year start, MM-DD, from the core plugin's fiscal_year_start setting.
 * Missing tables, plugin row, setting, or an invalid value -> '01-01'.
 */
async function readFiscalYearStart(worker) {
  try {
    const { data } = await worker.query({
      sql: 'select s.value from setting s join plugin p on p.id=s.plugin_id where p.path=? and s.name=? limit 1',
      values: [CORE_PLUGIN_PATH, FISCAL_YEAR_START_SETTING]
    });
    let value = data?.[0]?.value;
    if (Buffer.isBuffer(value)) value = value.toString('utf8');
    return normalizeFiscalYearStart(
      String(value ?? '')
        .trim()
        .replace(/^["']|["']$/g, '')
    );
  } catch (e) {
    if (isMissingTableError(e)) return normalizeFiscalYearStart(null);
    throw e;
  }
}

export {
  CORE_PLUGIN_PATH,
  LIMITED_PII_PLUGIN_PATH,
  PLAINTEXT_PII_INSTALL_PATHS,
  isTruthyExcludePii,
  readCorePluginSettings,
  readFiscalYearStart
};
