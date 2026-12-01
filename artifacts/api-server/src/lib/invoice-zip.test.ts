import test from "node:test";
import assert from "node:assert/strict";
import { unzipSync, strFromU8 } from "fflate";
import { buildInvoiceZip, zipEntryNames } from "./invoice-zip";

test("ZIP entry names are safe and unique", () => {
  const names = zipEntryNames([
    { id: 1, dateiname: "a/b:c.pdf", rechnungssteller: null, rechnungsnummer: null },
    { id: 2, dateiname: "A_b_c.PDF", rechnungssteller: null, rechnungsnummer: null },
    { id: 3, dateiname: null, rechnungssteller: "Metro", rechnungsnummer: "42" },
    { id: 4, dateiname: null, rechnungssteller: null, rechnungsnummer: null },
  ]);
  assert.deepEqual([...names.values()], ["a_b_c.pdf", "A_b_c (2).pdf", "Metro 42.pdf", "rechnung-4.pdf"]);
});

test("ZIP contains original bytes and an optional missing-files note", () => {
  const pdf = new TextEncoder().encode("%PDF-original");
  const entries = unzipSync(buildInvoiceZip([{ name: "x.pdf", data: pdf }], "fehlt"));
  assert.deepEqual(entries["x.pdf"], pdf);
  assert.equal(strFromU8(entries["Hinweis_fehlende_Dateien.txt"]), "fehlt");
});
