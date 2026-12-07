import test from "node:test";
import assert from "node:assert/strict";
import { computeInvoiceTotals } from "./invoice-totals";

test("invoice totals group by month in cents and report missing values instead of hiding them", () => {
  const { months, total } = computeInvoiceTotals([
    { datum: "2026-02-03", bruttoBetrag: 0.1, steuerBetrag: 0.02, nettoBetrag: 0.08 },
    { datum: "2026-01-31", bruttoBetrag: 0.2, steuerBetrag: null, nettoBetrag: 0.2 },
    { datum: "2026-01-02", bruttoBetrag: -11.9, steuerBetrag: -1.9, nettoBetrag: -10 },
    { datum: null, bruttoBetrag: 5, steuerBetrag: 0, nettoBetrag: 5, waehrung: "CHF" },
    { datum: "2026-02-10", steuerModus: "split", bruttoBetrag: 226, steuerBetrag: 26, nettoBetrag: 200,
      netto7: 100, steuer7: 7, netto19: 100, steuer19: 19, netto0: null, steuer0: null },
  ]);
  assert.deepEqual(months.map(m => [m.label, m.count]), [["Januar 2026", 2], ["Februar 2026", 2], ["Ohne Datum", 1]]);
  assert.equal(months[0].sums.brutto, -11.7);
  assert.equal(months[0].missing.steuer, 1);
  assert.equal(months[1].sums.brutto, 226.1);
  assert.equal(months[1].sums.netto7, 100);
  assert.equal(months[1].missing.netto0, 1);
  assert.equal(months[0].missing.netto7, 0);
  assert.equal(total.count, 5);
  assert.equal(total.sums.brutto, 219.4);
  assert.deepEqual(total.currencies, ["CHF", "EUR"]);
});

test("monthly totals export lists each month, the grand total and missing amounts as numbers", async () => {
  const { createMonthlyTotalsRows, MONTHLY_TOTALS_HEADERS } = await import("./invoice-totals-export");
  const rows = createMonthlyTotalsRows([
    { datum: "2026-02-03", bruttoBetrag: 11.9, steuerBetrag: 1.9, nettoBetrag: 10 },
    { datum: "2026-01-31", bruttoBetrag: 0.2, steuerBetrag: null, nettoBetrag: 0.2, waehrung: "CHF" },
  ]);
  assert.equal(MONTHLY_TOTALS_HEADERS.length, rows[0].length);
  assert.deepEqual(rows.map(r => r[0]), ["Januar 2026", "Februar 2026", "Gesamtsumme"]);
  assert.deepEqual(rows[2].slice(1, 5), [2, 12.1, 1.9, 10.2]);
  assert.equal(rows[1][11], "EUR");
  assert.match(String(rows[0][12]), /Steuer: 1/);
  assert.match(String(rows[2][12]), /Steuer: 1.*gemischte Währungen/);
});
