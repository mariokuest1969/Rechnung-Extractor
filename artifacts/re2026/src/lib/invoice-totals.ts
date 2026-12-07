export const TOTAL_COLUMNS = ["brutto", "steuer", "netto", "netto7", "netto19", "netto0", "steuer7", "steuer19", "steuer0"] as const;
export type TotalColumn = (typeof TOTAL_COLUMNS)[number];

export type TotalsInvoice = {
  datum?: string | null;
  waehrung?: string | null;
  steuerModus?: string | null;
  bruttoBetrag?: number | null;
  steuerBetrag?: number | null;
  nettoBetrag?: number | null;
  netto7?: number | null;
  netto19?: number | null;
  netto0?: number | null;
  steuer7?: number | null;
  steuer19?: number | null;
  steuer0?: number | null;
};

export type TotalsGroup = {
  key: string;
  label: string;
  count: number;
  currencies: string[];
  sums: Record<TotalColumn, number>;
  // Rows without a value are reported, never silently treated as 0.
  missing: Record<TotalColumn, number>;
};

const MONTHS = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
export const NO_DATE_KEY = "ohne-datum";

function valueFor(invoice: TotalsInvoice, column: TotalColumn): number | null | undefined {
  switch (column) {
    case "brutto": return invoice.bruttoBetrag;
    case "steuer": return invoice.steuerBetrag;
    case "netto": return invoice.nettoBetrag;
    default: return invoice[column];
  }
}

function emptyGroup(key: string, label: string): TotalsGroup & { cents: Record<TotalColumn, number>; currencySet: Set<string> } {
  const zero = () => Object.fromEntries(TOTAL_COLUMNS.map(c => [c, 0])) as Record<TotalColumn, number>;
  return { key, label, count: 0, currencies: [], sums: zero(), missing: zero(), cents: zero(), currencySet: new Set() };
}

function monthOf(datum: string | null | undefined): { key: string; label: string } {
  const match = /^(\d{4})-(\d{2})/.exec(datum ?? "");
  const month = match ? Number(match[2]) : 0;
  if (!match || month < 1 || month > 12) return { key: NO_DATE_KEY, label: "Ohne Datum" };
  return { key: `${match[1]}-${match[2]}`, label: `${MONTHS[month - 1]} ${match[1]}` };
}

export function computeInvoiceTotals(invoices: TotalsInvoice[]): { months: TotalsGroup[]; total: TotalsGroup } {
  const groups = new Map<string, ReturnType<typeof emptyGroup>>();
  const total = emptyGroup("gesamt", "Gesamtsumme");
  for (const invoice of invoices) {
    const { key, label } = monthOf(invoice.datum);
    if (!groups.has(key)) groups.set(key, emptyGroup(key, label));
    const isSplit = invoice.steuerModus === "split";
    for (const target of [groups.get(key)!, total]) {
      target.count++;
      target.currencySet.add((invoice.waehrung || "EUR").toUpperCase());
      for (const column of TOTAL_COLUMNS) {
        // Per-rate columns only apply to split invoices, matching what the list shows.
        if (!isSplit && column !== "brutto" && column !== "steuer" && column !== "netto") continue;
        const value = valueFor(invoice, column);
        if (value == null || !Number.isFinite(value)) target.missing[column]++;
        // Sum in cents so many rows cannot accumulate floating-point drift.
        else target.cents[column] += Math.round(value * 100);
      }
    }
  }
  const finish = (group: ReturnType<typeof emptyGroup>): TotalsGroup => ({
    key: group.key, label: group.label, count: group.count, missing: group.missing,
    currencies: [...group.currencySet].sort(),
    sums: Object.fromEntries(TOTAL_COLUMNS.map(c => [c, group.cents[c] / 100])) as Record<TotalColumn, number>,
  });
  const months = [...groups.values()]
    .sort((a, b) => a.key === NO_DATE_KEY ? 1 : b.key === NO_DATE_KEY ? -1 : a.key.localeCompare(b.key))
    .map(finish);
  return { months, total: finish(total) };
}
