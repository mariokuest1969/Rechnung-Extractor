import { zipSync } from "fflate";

export const MAX_ZIP_INVOICES = 200;
export const MAX_ZIP_BYTES = 250 * 1024 * 1024;

export type ZipInvoice = {
  id: number;
  dateiname: string | null;
  rechnungssteller: string | null;
  rechnungsnummer: string | null;
};

// Keep names readable but safe for Windows/macOS unzip tools.
function safeName(value: string): string {
  const cleaned = value
    .replace(/[\u0000-\u001f\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, 150);
  return cleaned || "rechnung";
}

export function zipEntryNames(invoices: ZipInvoice[]): Map<number, string> {
  const used = new Set<string>();
  const names = new Map<number, string>();
  for (const invoice of invoices) {
    const fallback = [invoice.rechnungssteller, invoice.rechnungsnummer].filter(Boolean).join(" ") || `rechnung-${invoice.id}`;
    const base = safeName((invoice.dateiname ?? fallback).replace(/\.pdf$/i, ""));
    let name = `${base}.pdf`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n}).pdf`;
    used.add(name.toLowerCase());
    names.set(invoice.id, name);
  }
  return names;
}

export function buildInvoiceZip(files: { name: string; data: Uint8Array }[], missingNote?: string): Buffer {
  const entries: Record<string, [Uint8Array, { level: 0 }]> = {};
  // PDFs are already compressed; storing avoids slow, useless recompression.
  for (const file of files) entries[file.name] = [file.data, { level: 0 }];
  if (missingNote) entries["Hinweis_fehlende_Dateien.txt"] = [new TextEncoder().encode(missingNote), { level: 0 }];
  return Buffer.from(zipSync(entries));
}
