import { computeInvoiceTotals, TOTAL_COLUMNS, type TotalColumn, type TotalsGroup, type TotalsInvoice } from "./invoice-totals";

const COLUMN_HEADERS: Record<TotalColumn, string> = {
  brutto: "Brutto (€)", steuer: "Steuer (€)", netto: "Netto (€)",
  netto7: "Netto 7 % (€)", netto19: "Netto 19 % (€)", netto0: "Netto 0 % (€)",
  steuer7: "Steuer 7 % (€)", steuer19: "Steuer 19 % (€)", steuer0: "Steuer 0 % (€)",
};

export const MONTHLY_TOTALS_HEADERS = [
  "Monat", "Anzahl Rechnungen", ...TOTAL_COLUMNS.map(c => COLUMN_HEADERS[c]), "Währungen", "Hinweis",
];

export type MonthlyTotalsCell = string | number;

// Missing amounts are named explicitly so the sheet never implies a complete total.
function missingNote(group: TotalsGroup): string {
  const parts = TOTAL_COLUMNS.filter(c => group.missing[c] > 0)
    .map(c => `${COLUMN_HEADERS[c].replace(" (€)", "")}: ${group.missing[c]}`);
  const notes = [];
  if (parts.length) notes.push(`Ohne Betrag, nicht in der Summe – ${parts.join(", ")}`);
  if (group.currencies.length > 1) notes.push("Achtung: gemischte Währungen");
  return notes.join(" · ");
}

function groupRow(group: TotalsGroup): MonthlyTotalsCell[] {
  return [group.label, group.count, ...TOTAL_COLUMNS.map(c => group.sums[c]), group.currencies.join(", "), missingNote(group)];
}

export function createMonthlyTotalsRows(invoices: TotalsInvoice[]): MonthlyTotalsCell[][] {
  const { months, total } = computeInvoiceTotals(invoices);
  return [...months.map(groupRow), groupRow(total)];
}
