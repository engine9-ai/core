/*
  An account's fiscal year starts on a month-day, stored as MM-DD in the fiscal_year_start
  setting of the core plugin (@engine9/schemas/plugin). A date on or after that month-day
  belongs to the next fiscal year: with 07-01, 2026-07-01 is in FY2027 and 2026-06-30 in FY2026.

  The SQL dialects turn it into FISCAL_YEAR(x) and DAY_OF_FISCAL_YEAR(x); pass it as
  dialect.supportedFunctions({ fiscalYear }).
*/
export const FISCAL_YEAR_START_SETTING = "fiscal_year_start";
export const DEFAULT_FISCAL_YEAR_START = "01-01";

/* { month, day } from MM-DD (YYYY-MM-DD and M-D are accepted too). Throws when it is not a valid month-day. */
export function parseFiscalYearStart(value) {
  const m = String(value ?? "")
    .trim()
    .match(/^(?:\d{4}-)?(\d{1,2})-(\d{1,2})$/);
  const month = m ? parseInt(m[1], 10) : NaN;
  const day = m ? parseInt(m[2], 10) : NaN;
  const daysInMonth = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    !(month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth[month - 1])
  ) {
    throw new Error(`Invalid fiscal year start: ${value}, expected MM-DD`);
  }
  return { month, day };
}

/* MM-DD, or the default when value is empty or not a valid month-day. */
export function normalizeFiscalYearStart(value) {
  try {
    const { month, day } = parseFiscalYearStart(value);
    return `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  } catch {
    return DEFAULT_FISCAL_YEAR_START;
  }
}
