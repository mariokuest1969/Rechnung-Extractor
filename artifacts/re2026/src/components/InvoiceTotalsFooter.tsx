import { useMemo } from "react";
import { computeInvoiceTotals, TOTAL_COLUMNS, type TotalColumn, type TotalsGroup, type TotalsInvoice } from "@/lib/invoice-totals";
import { formatNumber } from "@/lib/format";

type Props = {
  invoices: TotalsInvoice[];
  columns: readonly string[];
  selectionActive: boolean;
};

const isTotalColumn = (id: string): id is TotalColumn => (TOTAL_COLUMNS as readonly string[]).includes(id);

function SumCell({ group, column, strong }: { group: TotalsGroup; column: TotalColumn; strong?: boolean }) {
  const missing = group.missing[column];
  return (
    <td className={`px-4 py-2 text-right font-mono whitespace-nowrap ${strong ? "font-semibold" : ""}`}
      title={missing ? `${missing} Rechnung${missing !== 1 ? "en" : ""} ohne Wert – nicht in der Summe enthalten` : undefined}>
      {formatNumber(group.sums[column])}
      {missing > 0 && <span className="ml-0.5 text-amber-600">*</span>}
    </td>
  );
}

function GroupRow({ group, columns, total }: { group: TotalsGroup; columns: readonly string[]; total?: boolean }) {
  const labelIndex = columns.findIndex(id => !isTotalColumn(id) && id !== "mwst");
  const currency = group.currencies.length > 1 ? ` · Achtung: gemischte Währungen (${group.currencies.join(", ")})` : "";
  const label = `${group.label} (${group.count} Rechnung${group.count !== 1 ? "en" : ""})${currency}`;
  return (
    <tr className={total ? "border-t-2 border-foreground/40 bg-muted/70" : "bg-muted/30"} data-testid={total ? "totals-grand" : "totals-month"}>
      <td colSpan={2} className={`px-3 py-2 ${labelIndex < 0 ? "text-xs font-medium whitespace-nowrap" : ""}`}>
        {labelIndex < 0 ? label : null}
      </td>
      {columns.map((id, index) => isTotalColumn(id)
        ? <SumCell key={id} group={group} column={id} strong={total} />
        : <td key={id} className={`px-4 py-2 ${index === labelIndex ? `whitespace-nowrap ${total ? "font-semibold" : "font-medium text-muted-foreground"}` : ""}`}>
            {index === labelIndex ? label : null}
          </td>)}
      <td />
    </tr>
  );
}

export function InvoiceTotalsFooter({ invoices, columns, selectionActive }: Props) {
  const { months, total } = useMemo(() => computeInvoiceTotals(invoices), [invoices]);
  if (invoices.length === 0) return null;
  const anyMissing = TOTAL_COLUMNS.some(c => columns.includes(c) && total.missing[c] > 0);
  return (
    <tfoot className="border-t-2 border-border text-sm">
      <tr>
        <td colSpan={columns.length + 3} className="px-4 pt-3 pb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Monatssummen {selectionActive ? "der markierten Rechnungen" : "aller angezeigten Rechnungen"}
          {anyMissing && <span className="ml-2 normal-case font-normal text-amber-700">* Einige Rechnungen haben keinen Betrag und fehlen in der Summe.</span>}
        </td>
      </tr>
      {months.map(group => <GroupRow key={group.key} group={group} columns={columns} />)}
      <GroupRow group={total} columns={columns} total />
    </tfoot>
  );
}
