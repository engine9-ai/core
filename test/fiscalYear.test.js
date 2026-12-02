import { describe, it } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {
  parseFiscalYearStart,
  normalizeFiscalYearStart,
  DEFAULT_FISCAL_YEAR_START,
} from "../lib/fiscalYear.js";
import mysqlDialect from "../lib/sql/dialects/MySQL.js";
import sqliteDialect from "../lib/sql/dialects/SQLite.js";
import { readFiscalYearStart } from "../lib/corePluginSettings.js";

describe("fiscal year start", () => {
  it("parses and normalizes MM-DD", () => {
    assert.deepEqual(parseFiscalYearStart("07-01"), { month: 7, day: 1 });
    assert.deepEqual(parseFiscalYearStart("2020-10-15"), {
      month: 10,
      day: 15,
    });
    assert.equal(normalizeFiscalYearStart("7-1"), "07-01");
    assert.equal(normalizeFiscalYearStart(""), DEFAULT_FISCAL_YEAR_START);
    assert.equal(normalizeFiscalYearStart("13-01"), DEFAULT_FISCAL_YEAR_START);
    assert.equal(normalizeFiscalYearStart("02-30"), DEFAULT_FISCAL_YEAR_START);
    assert.throws(() => parseFiscalYearStart("july"));
  });

  it("reads the core plugin setting, defaulting when it is missing", async () => {
    const worker = (value, err) => ({
      query: async () => {
        if (err) throw err;
        return { data: value == null ? [] : [{ value }] };
      },
    });
    assert.equal(await readFiscalYearStart(worker("07-01")), "07-01");
    assert.equal(await readFiscalYearStart(worker('"10-1"')), "10-01");
    assert.equal(await readFiscalYearStart(worker(null)), "01-01");
    assert.equal(await readFiscalYearStart(worker("nonsense")), "01-01");
    const missing = Object.assign(
      new Error("Table 'x.setting' doesn't exist"),
      { code: "ER_NO_SUCH_TABLE" },
    );
    assert.equal(await readFiscalYearStart(worker(null, missing)), "01-01");
  });
});

describe("MySQL FISCAL_YEAR", () => {
  it("uses the fiscal year passed per call, and does not throw for a non-January start", () => {
    const july = mysqlDialect.supportedFunctions({ fiscalYear: "07-01" });
    assert.equal(
      july.FISCAL_YEAR("ts"),
      "YEAR(ts + INTERVAL 6 MONTH - INTERVAL 0 DAY)",
    );
    assert.match(
      july.DAY_OF_FISCAL_YEAR("ts"),
      /DATEDIFF\(ts,CONCAT\(YEAR\(.*\)-1,'-07-01'\)\)\+1/,
    );
    const calendar = mysqlDialect.supportedFunctions();
    assert.equal(calendar.FISCAL_YEAR("ts"), "YEAR(ts)");
    assert.equal(calendar.DAY_OF_FISCAL_YEAR("ts"), "DAYOFYEAR(ts)");
    // A later call with another account's fiscal year does not change an earlier one.
    mysqlDialect.supportedFunctions({ fiscalYear: "10-01" });
    assert.equal(
      july.FISCAL_YEAR("ts"),
      "YEAR(ts + INTERVAL 6 MONTH - INTERVAL 0 DAY)",
    );
  });
});

describe("SQLite FISCAL_YEAR", () => {
  const db = new Database(":memory:");
  const evaluate = (fiscalYear, date) => {
    const f = sqliteDialect.supportedFunctions({ fiscalYear });
    return db
      .prepare(
        `select ${f.FISCAL_YEAR("d")} as fy, ${f.DAY_OF_FISCAL_YEAR("d")} as day from (select ? as d)`,
      )
      .get(date);
  };
  it("puts the start date in the next fiscal year", () => {
    assert.deepEqual(evaluate("07-01", "2026-06-30"), { fy: 2026, day: 365 });
    assert.deepEqual(evaluate("07-01", "2026-07-01"), { fy: 2027, day: 1 });
    assert.deepEqual(evaluate("10-15", "2026-10-14"), { fy: 2026, day: 365 });
    assert.deepEqual(evaluate("10-15", "2026-10-15"), { fy: 2027, day: 1 });
    assert.deepEqual(evaluate("01-01", "2026-03-01"), { fy: 2026, day: 60 });
  });
});
