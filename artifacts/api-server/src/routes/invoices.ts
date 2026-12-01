import { randomUUID } from "node:crypto";
import { TaxSplitError } from "@workspace/invoice-tax";
import { taxUpdate } from "../lib/invoice-tax-update";
import { toApiInvoice } from "../lib/invoice-api";
import { hashPdf, signPdfFingerprint, verifyPdfFingerprint } from "../lib/pdf-fingerprint";
import { Router, type IRouter, type RequestHandler } from "express";
import multer from "multer";
import { eq, inArray, sql } from "drizzle-orm";
import { db, invoicesTable, settingsTable } from "@workspace/db";
import { findInvoiceDuplicates, canDeleteDuplicateCopies, duplicateExclusionPrefix } from "../lib/invoice-duplicates";
import {
  GetInvoiceParams,
  UpdateInvoiceParams,
  UpdateInvoiceBody,
  BulkUpdateInvoicesBody,
  GetInvoiceStatsResponse,
  ExtractPreviewResponseItem,
} from "@workspace/api-zod";
import { extractInvoiceFromPDF } from "../lib/pdf-extractor";
import { previewDeadline, PREVIEW_TIMEOUT_MESSAGE } from "../lib/preview-deadline";
import { syncDropbox, cleanupDropbox, downloadDropboxFile } from "../lib/dropbox-poller";
import { DropboxAuthError } from "../lib/dropbox-connection";
import { logger } from "../lib/logger";
import { parseInvoiceId, parseInvoiceIds } from "../lib/invoice-ids";
import { buildInvoiceZip, MAX_ZIP_BYTES, MAX_ZIP_INVOICES, zipEntryNames } from "../lib/invoice-zip";
import { createReextractJob, readReextractJob, commitReextractJob, failReextractJob } from "../lib/reextract-jobs";
import {
  getReextractErrorHttpStatus,
  keepExistingPositionsWhenExtractionIsEmpty,
  withReextractTimeout,
} from "../lib/reextract";

const router: IRouter = Router();
const REEXTRACT_TIMEOUT_MS = 70_000;
function isDatabaseTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "57014" || error.code === "55P03")
  );
}
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === "application/pdf") cb(null, true);
    else cb(new Error("Only PDF files are allowed"));
  },
});

const receivePdfs: RequestHandler = (req, res, next) => {
  upload.array("files")(req, res, (error: unknown) => {
    if (error) {
      res.status(400).json({ error: "Nur PDF-Dateien bis 20 MB sind erlaubt" });
      return;
    }
    next();
  });
};

// Keep legacy confirmed uploads valid, but never accept a failed preview as an invoice.
const confirmedInvoice = UpdateInvoiceBody.extend(ExtractPreviewResponseItem.omit({
  status: true, error: true,
}).shape).extend({
  // Preview amounts are unbounded extraction results, not safe database inputs.
  bruttoBetrag: UpdateInvoiceBody.shape.bruttoBetrag,
  nettoBetrag: UpdateInvoiceBody.shape.nettoBetrag,
  steuerBetrag: UpdateInvoiceBody.shape.steuerBetrag,
  status: ExtractPreviewResponseItem.shape.status.extract(["success"]).optional(),
  error: ExtractPreviewResponseItem.shape.error.refine(value => value === null).optional(),
});
const confirmedInvoices = confirmedInvoice.array().min(1);
function toInsertInvoice(item: ReturnType<typeof confirmedInvoice.parse>): typeof invoicesTable.$inferInsert {
  const { status: _status, error: _error, pdfFingerprintToken: _token, ...invoice } = item;
  const split = taxUpdate({}, item);
  return {
    ...invoice,
    bearbeitungsstatus: "unreviewed",
    bruttoBetrag: item.bruttoBetrag == null ? null : String(item.bruttoBetrag),
    nettoBetrag: item.nettoBetrag == null ? null : String(item.nettoBetrag),
    steuerBetrag: item.steuerBetrag == null ? null : String(item.steuerBetrag),
    steuersatz: item.steuersatz == null ? null : String(item.steuersatz),
    buchungskonto1Betrag: item.buchungskonto1Betrag == null ? null : String(item.buchungskonto1Betrag),
    buchungskonto2Betrag: item.buchungskonto2Betrag == null ? null : String(item.buchungskonto2Betrag),
    waehrung: item.waehrung ?? "EUR",
    positionen: (item.positionen ?? []).map(p => ({
      beschreibung: p.beschreibung,
      positionsnummer: p.positionsnummer ?? null,
      menge: p.menge ?? null,
      einheit: p.einheit ?? null,
      einzelpreis: p.einzelpreis ?? null,
      steuersatz: p.steuersatz ?? null,
      nettobetrag: p.nettobetrag ?? null,
      bruttobetrag: p.bruttobetrag ?? null,
    })),
    ...split,
    steuerModus: item.steuerModus ?? "single",
    netto7: split.netto7 ?? null,
    netto19: split.netto19 ?? null,
    netto0: split.netto0 ?? null,
  };
}

async function runReextractJob(jobId: string, id: number): Promise<void> {
  try {
    const [inv] = await db.select().from(invoicesTable).where(eq(invoicesTable.id, id));
    if (!inv) throw new Error("Rechnung nicht gefunden");
    if (!inv.dropboxFileId) throw new Error("Diese Rechnung hat keine Dropbox-Datei");

    let pdfSha256: string | undefined;
    const extracted = await withReextractTimeout(async (signal) => {
      const buffer = await downloadDropboxFile(
        inv.dropboxFileId!,
        undefined,
        signal
      );
      pdfSha256 = hashPdf(buffer);
      return extractInvoiceFromPDF(
        buffer,
        inv.dateiname ?? inv.dropboxFileId!,
        undefined,
        signal
      );
    }, REEXTRACT_TIMEOUT_MS);

    const extractedPositionCount = extracted.positionen.length;
    await commitReextractJob(jobId, async (tx) => {
      const [row] = await tx.update(invoicesTable).set({
        pdfSha256,
        rechnungssteller: extracted.rechnungssteller ?? inv.rechnungssteller,
        datum: extracted.datum ?? inv.datum,
        rechnungsnummer: extracted.rechnungsnummer ?? inv.rechnungsnummer,
        // Evaluate the mode at commit time, not from the pre-extraction snapshot.
        bruttoBetrag: sql`CASE WHEN ${invoicesTable.steuerModus} = 'split' THEN ${invoicesTable.bruttoBetrag} ELSE ${extracted.bruttoBetrag != null ? String(extracted.bruttoBetrag) : inv.bruttoBetrag}::numeric END`,
        steuersatz: sql`CASE WHEN ${invoicesTable.steuerModus} = 'split' THEN ${invoicesTable.steuersatz} ELSE ${extracted.steuersatz != null ? String(extracted.steuersatz) : inv.steuersatz}::numeric END`,
        steuerBetrag: sql`CASE WHEN ${invoicesTable.steuerModus} = 'split' THEN ${invoicesTable.steuerBetrag} ELSE ${extracted.steuerBetrag != null ? String(extracted.steuerBetrag) : inv.steuerBetrag}::numeric END`,
        nettoBetrag: sql`CASE WHEN ${invoicesTable.steuerModus} = 'split' THEN ${invoicesTable.nettoBetrag} ELSE ${extracted.nettoBetrag != null ? String(extracted.nettoBetrag) : inv.nettoBetrag}::numeric END`,
        waehrung: extracted.waehrung ?? inv.waehrung,
        bemerkung: extracted.bemerkung ?? inv.bemerkung,
        positionen: keepExistingPositionsWhenExtractionIsEmpty(
          extracted.positionen,
          inv.positionen
        ),
      }).where(eq(invoicesTable.id, id)).returning();
      if (!row) throw new Error("Rechnung nicht gefunden");
      return { invoice: toApiInvoice(row), extractedPositionCount };
    });
  } catch (error) {
    logger.error({ err: error, id, jobId }, "Reextract job failed");
    const httpStatus = getReextractErrorHttpStatus(error, isDatabaseTimeout);
    await failReextractJob(jobId, {
      httpStatus,
      error:
        httpStatus === 504
          ? "Zeitlimit für die Neu-Extraktion überschritten"
          : error instanceof Error
            ? error.message
            : "Neu-Extraktion fehlgeschlagen",
    });
  }
}

// GET /invoices
router.get("/invoices", async (_req, res): Promise<void> => {
    const rows = await db
      .select()
      .from(invoicesTable);
  res.json(rows.map(toApiInvoice));
});

// GET /invoices/stats
router.get("/invoices/stats", async (_req, res): Promise<void> => {
    const rows = await db
      .select()
      .from(invoicesTable);
  const totalInvoices = rows.length;
  const totalBrutto = rows.reduce((s, r) => s + (r.bruttoBetrag != null ? parseFloat(r.bruttoBetrag) : 0), 0);
  const totalNetto = rows.reduce((s, r) => s + (r.nettoBetrag != null ? parseFloat(r.nettoBetrag) : 0), 0);
  const totalSteuer = rows.reduce((s, r) => s + (r.steuerBetrag != null ? parseFloat(r.steuerBetrag) : 0), 0);
  const waehrungMap = new Map<string, { totalBrutto: number; count: number }>();
  for (const r of rows) {
    const w = r.waehrung ?? "EUR";
    const e = waehrungMap.get(w) ?? { totalBrutto: 0, count: 0 };
    e.totalBrutto += r.bruttoBetrag != null ? parseFloat(r.bruttoBetrag) : 0;
    e.count += 1;
    waehrungMap.set(w, e);
  }
  res.json(GetInvoiceStatsResponse.parse({
    totalInvoices,
    totalBrutto: parseFloat(totalBrutto.toFixed(2)),
    totalNetto: parseFloat(totalNetto.toFixed(2)),
    totalSteuer: parseFloat(totalSteuer.toFixed(2)),
    byWaehrung: Array.from(waehrungMap.entries()).map(([w, v]) => ({
      waehrung: w, totalBrutto: parseFloat(v.totalBrutto.toFixed(2)), count: v.count,
    })),
  }));
});

// POST /invoices/upload
router.post("/invoices/upload", receivePdfs, async (req, res): Promise<void> => {
  const files = req.files as Express.Multer.File[] | undefined;
  if (!files || files.length === 0) { res.status(400).json({ error: "Keine PDF-Dateien hochgeladen" }); return; }
  const values: (typeof invoicesTable.$inferInsert)[] = [];
  for (const file of files) {
    try {
      const extracted = await extractInvoiceFromPDF(file.buffer, file.originalname);
      values.push({ ...toInsertInvoice(confirmedInvoice.parse({ ...extracted, dateiname: file.originalname })), pdfSha256: hashPdf(file.buffer) });
    } catch (err) {
      req.log.error({ err, filename: file.originalname }, "Failed to process PDF");
      res.status(422).json({ error: "PDF konnte nicht verarbeitet werden; keine Rechnungen gespeichert", dateiname: file.originalname });
      return;
    }
  }
  const created = await db.insert(invoicesTable).values(values).returning();
  res.json(created.map(toApiInvoice));
});

// POST /invoices/extract-preview — extract without saving
router.post("/invoices/extract-preview", receivePdfs, async (req, res): Promise<void> => {
  const files = req.files as Express.Multer.File[] | undefined;
  if (!files || files.length === 0) { res.status(400).json({ error: "Keine PDF-Dateien hochgeladen" }); return; }
  const previews: Record<string, unknown>[] = [];
  const disconnected = new AbortController();
  const onClose = () => { if (!res.writableEnded) disconnected.abort(); };
  res.on("close", onClose);
  const deadline = previewDeadline(disconnected.signal);
  try {
    for (const file of files) {
      if (disconnected.signal.aborted) return;
      try {
        const extracted = await deadline.run(signal =>
          extractInvoiceFromPDF(file.buffer, file.originalname, undefined, signal, { strict: true }));
        previews.push({ ...extracted, dateiname: file.originalname, status: "success", error: null,
          pdfFingerprintToken: signPdfFingerprint(file.buffer) });
      } catch (err) {
        req.log.error({ err, filename: file.originalname }, "Preview extraction failed");
        previews.push({ dateiname: file.originalname, status: "error", error: deadline.signal.aborted
          ? PREVIEW_TIMEOUT_MESSAGE
          : "PDF konnte nicht ausgelesen werden. Bitte erneut versuchen oder die Datei prüfen." });
      }
    }
    if (!disconnected.signal.aborted) res.json(previews);
  } finally {
    deadline.dispose();
    res.off("close", onClose);
  }
});

// POST /invoices/upload-confirmed — save pre-reviewed invoice data
router.post("/invoices/upload-confirmed", async (req, res): Promise<void> => {
  const body = confirmedInvoices.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  const values = [];
  for (const item of body.data) {
    const pdfSha256 = item.pdfFingerprintToken ? verifyPdfFingerprint(item.pdfFingerprintToken) : null;
    if (item.pdfFingerprintToken != null && !pdfSha256) {
      res.status(400).json({ error: "Dateinachweis ungültig oder abgelaufen. Bitte die PDF erneut auslesen; es wurde nichts gespeichert." });
      return;
    }
    try {
      values.push({ ...toInsertInvoice(item), pdfSha256 });
    } catch (error) {
      if (!(error instanceof TaxSplitError)) throw error;
      res.status(400).json({ error: error.message }); return;
    }
  }
  const created = await db.insert(invoicesTable).values(values).returning();
  res.json(created.map(toApiInvoice));
});

// PATCH /invoices/bulk-update
const bulkFieldShape = BulkUpdateInvoicesBody.shape.fields.shape;
// Zod 3's multipleOf check can miss tiny values written in exponential notation.
const hasCentPrecision = (value: number | null | undefined) =>
  value == null || (Number.isFinite(value) && value === Number(value.toFixed(2)));
const precisionMessage = "Höchstens zwei Nachkommastellen sind erlaubt";
const bulkUpdateFields = BulkUpdateInvoicesBody.shape.fields.extend({
  steuersatz: bulkFieldShape.steuersatz.refine(hasCentPrecision, precisionMessage),
  buchungskonto1Betrag: bulkFieldShape.buchungskonto1Betrag.refine(hasCentPrecision, precisionMessage),
  buchungskonto2Betrag: bulkFieldShape.buchungskonto2Betrag.refine(hasCentPrecision, precisionMessage),
}).strict();
router.patch("/invoices/bulk-update", async (req, res): Promise<void> => {
  const { ids, fields } = (req.body ?? {}) as { ids?: unknown; fields?: unknown };
  const numericIds = parseInvoiceIds(ids);
  if (numericIds === null) {
    res.status(400).json({ error: "ids muss ein nicht-leeres Array positiver sicherer Ganzzahlen sein" }); return;
  }
  const parsedFields = bulkUpdateFields.safeParse(fields);
  if (!parsedFields.success) {
    res.status(400).json({ error: parsedFields.error.message }); return;
  }
  const f = parsedFields.data;
  const update: Record<string, unknown> = {};
  if (f.bearbeitungsstatus !== undefined) update.bearbeitungsstatus = f.bearbeitungsstatus;
  if (f.rechnungssteller !== undefined) update.rechnungssteller = f.rechnungssteller;
  if (f.lieferantId !== undefined) update.lieferantId = f.lieferantId;
  if (f.buchungskonto1 !== undefined) update.buchungskonto1 = f.buchungskonto1;
  if (f.buchungskonto1Betrag !== undefined) update.buchungskonto1Betrag = f.buchungskonto1Betrag != null ? String(f.buchungskonto1Betrag) : null;
  if (f.buchungskonto2 !== undefined) update.buchungskonto2 = f.buchungskonto2;
  if (f.buchungskonto2Betrag !== undefined) update.buchungskonto2Betrag = f.buchungskonto2Betrag != null ? String(f.buchungskonto2Betrag) : null;
  if (f.buchungstext !== undefined) update.buchungstext = f.buchungstext;
  if (f.freifeld1 !== undefined) update.freifeld1 = f.freifeld1;
  if (f.freifeld2 !== undefined) update.freifeld2 = f.freifeld2;
  if (f.freifeld3 !== undefined) update.freifeld3 = f.freifeld3;

  // MwSt-Satz: Steuer + Netto werden pro Rechnung aus dem jeweiligen Brutto neu berechnet
  const hasSteuersatz = f.steuersatz !== undefined && f.steuersatz !== null;
  const rate = f.steuersatz ?? null;

  if (Object.keys(update).length === 0 && !hasSteuersatz) {
    res.status(400).json({ error: "Keine Felder zum Aktualisieren" }); return;
  }
  if (hasSteuersatz && rate !== null) {
    // Pro Rechnung: netto = brutto / (1 + satz/100), steuer = brutto - netto
    const updated = await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(invoicesTable)
        .where(inArray(invoicesTable.id, numericIds)).for("update");
      // Reject the whole selection rather than silently overwriting or skipping split invoices.
      if (rows.some(inv => inv.steuerModus === "split")) return null;
      let count = 0;
      for (const inv of rows) {
        const perUpdate: Record<string, unknown> = { ...update, steuersatz: String(rate) };
        const brutto = inv.bruttoBetrag != null ? parseFloat(inv.bruttoBetrag) : null;
        if (brutto != null && !isNaN(brutto)) {
          const netto = rate === 0 ? brutto : brutto / (1 + rate / 100);
          const steuer = brutto - netto;
          perUpdate.nettoBetrag = String(Math.round(netto * 100) / 100);
          perUpdate.steuerBetrag = String(Math.round(steuer * 100) / 100);
        }
        const changed = await tx.update(invoicesTable).set(perUpdate).where(eq(invoicesTable.id, inv.id)).returning({ id: invoicesTable.id });
        count += changed.length;
      }
      return count;
    });
    if (updated === null) {
      res.status(400).json({ error: "Die Auswahl enthält Rechnungen mit Nettoaufteilung. Ein gemeinsamer MwSt-Satz ist nicht möglich; es wurde nichts geändert." }); return;
    }
    res.json({ updated });
    return;
  }

  const changed = await db.update(invoicesTable).set(update).where(inArray(invoicesTable.id, numericIds)).returning({ id: invoicesTable.id });
  res.json({ updated: changed.length });
});

// GET /invoices/:id/pdf — stream PDF inline from Dropbox
router.get("/invoices/:id/pdf", async (req, res): Promise<void> => {
  const id = parseInvoiceId(req.params.id);
  if (id === null) { res.status(400).json({ error: "Ungültige ID" }); return; }
  const [inv] = await db.select().from(invoicesTable).where(eq(invoicesTable.id, id));
  if (!inv) { res.status(404).json({ error: "Rechnung nicht gefunden" }); return; }
  if (!inv.dropboxFileId) { res.status(400).json({ error: "Keine Dropbox-Datei verknüpft" }); return; }
  try {
    const buffer = await downloadDropboxFile(inv.dropboxFileId);
    const filename = (inv.dateiname ?? "rechnung.pdf").replace(/"/g, "");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
    res.setHeader("Content-Length", buffer.length);
    res.setHeader("Cache-Control", "private, max-age=300");
    res.send(buffer);
  } catch (err) {
    req.log.error({ err, id }, "pdf-stream failed");
    res.status(500).json({ error: "Fehler beim Laden der PDF" });
  }
});

// GET /invoices/:id/dropbox-link — return temporary Dropbox download URL
router.get("/invoices/:id/dropbox-link", async (req, res): Promise<void> => {
  const id = parseInvoiceId(req.params.id);
  if (id === null) { res.status(400).json({ error: "Ungültige ID" }); return; }
  const [inv] = await db.select().from(invoicesTable).where(eq(invoicesTable.id, id));
  if (!inv) { res.status(404).json({ error: "Rechnung nicht gefunden" }); return; }
  if (!inv.dropboxFileId) { res.status(400).json({ error: "Keine Dropbox-Datei verknüpft" }); return; }
  try {
    const { dropboxPost } = await import("../lib/dropbox-poller");
    const { getDropboxToken } = await import("./settings");
    const linkResponse = await dropboxPost("/2/files/get_temporary_link", { path: inv.dropboxFileId }, await getDropboxToken());
    if (!linkResponse.ok) { res.status(500).json({ error: "Dropbox-Link konnte nicht erstellt werden" }); return; }
    const { link } = await linkResponse.json() as { link: string };
    res.json({ url: link });
  } catch (err) {
    req.log.error({ err, id }, "dropbox-link failed");
    res.status(500).json({ error: "Fehler beim Erstellen des Links" });
  }
});

// POST /invoices/:id/reextract — start re-extraction job
router.post("/invoices/:id/reextract", async (req, res): Promise<void> => {
  const id = parseInvoiceId(req.params.id);
  if (id === null) { res.status(400).json({ error: "Ungültige ID" }); return; }
  const jobId = randomUUID();
  await createReextractJob(jobId);
  void runReextractJob(jobId, id).catch((err) => {
    logger.error({ err, jobId }, "Could not persist job failure; lease will expire");
  });
  res.status(202).json({ jobId, status: "processing" });
});

router.get("/invoices/reextract-jobs/:jobId", async (req, res): Promise<void> => {
  const job = await readReextractJob(req.params.jobId as string);
  if (!job) {
    res.status(404).json({ error: "Neu-Extraktionsauftrag nicht gefunden" });
    return;
  }
  res.status(job.status === "error" ? Number(job.httpStatus) : 200).json(job);
});

// POST /invoices/bulk-delete
router.get("/invoice-duplicates", async (_req, res) => {
  const report = findInvoiceDuplicates(await db.select().from(invoicesTable));
  res.json({ ...report, groups: report.groups.map(group => ({ key: group.key, matchType: group.matchType, invoices: group.invoices.map(toApiInvoice) })) });
});

router.post("/invoice-duplicates/delete", async (req, res) => {
  const ids = parseInvoiceIds(req.body?.ids);
  if (!ids || ids.length !== new Set(req.body.ids).size || req.body.ids.length !== ids.length) {
    res.status(400).json({ error: "Bitte gültige, eindeutige Rechnungs-IDs auswählen." }); return;
  }
  const deleted = await db.transaction(async tx => {
    // Serialize with invoice changes/imports so the retained copy cannot disappear mid-check.
    await tx.execute(sql`LOCK TABLE invoices IN SHARE ROW EXCLUSIVE MODE`);
    const invoices = await tx.select().from(invoicesTable);
    if (!canDeleteDuplicateCopies(invoices, ids)) return null;
    const selected = new Set(ids);
    const exclusions = invoices.filter(row => selected.has(row.id) && row.dropboxFileId)
      .map(row => ({ key: duplicateExclusionPrefix + row.dropboxFileId, value: JSON.stringify({ filename: row.dateiname }) }));
    if (exclusions.length) await tx.insert(settingsTable).values(exclusions).onConflictDoNothing();
    return await tx.delete(invoicesTable).where(inArray(invoicesTable.id, ids)).returning({ id: invoicesTable.id });
  });
  if (!deleted) {
    res.status(409).json({ error: "Die Treffer haben sich geändert oder die Auswahl würde alle Kopien entfernen. Bitte erneut suchen; mindestens eine Rechnung je Gruppe muss erhalten bleiben." }); return;
  }
  res.json({ deleted: deleted.length });
});

router.post("/invoices/bulk-delete", async (req, res): Promise<void> => {
  const numericIds = parseInvoiceIds(req.body?.ids);
  if (numericIds === null) {
    res.status(400).json({ error: "ids muss ein nicht-leeres Array positiver sicherer Ganzzahlen sein" }); return;
  }
  const deleted = await db.delete(invoicesTable).where(inArray(invoicesTable.id, numericIds)).returning({ id: invoicesTable.id });
  res.json({ deleted: deleted.length });
});

// POST /invoices/pdf-zip — all selected original PDFs as one ZIP. Any download error aborts the whole ZIP.
router.post("/invoices/pdf-zip", async (req, res): Promise<void> => {
  const ids = parseInvoiceIds(req.body?.ids);
  if (ids === null) { res.status(400).json({ error: "Bitte gültige Rechnungen auswählen." }); return; }
  if (ids.length > MAX_ZIP_INVOICES) {
    res.status(400).json({ error: `Bitte höchstens ${MAX_ZIP_INVOICES} Rechnungen auf einmal als ZIP herunterladen.` }); return;
  }
  const rows = await db.select().from(invoicesTable).where(inArray(invoicesTable.id, ids));
  if (rows.length !== ids.length) {
    res.status(404).json({ error: "Einige ausgewählte Rechnungen existieren nicht mehr. Bitte Liste neu laden." }); return;
  }
  const ordered = ids.map(id => rows.find(row => row.id === id)!);
  const withFile = ordered.filter(row => row.dropboxFileId);
  const missing = ordered.filter(row => !row.dropboxFileId);
  if (withFile.length === 0) {
    res.status(400).json({ error: "Keine der ausgewählten Rechnungen hat eine PDF-Datei (z. B. beleglose Buchungen)." }); return;
  }
  const names = zipEntryNames(withFile);
  const files: { name: string; data: Uint8Array }[] = [];
  let total = 0;
  try {
    for (let i = 0; i < withFile.length; i += 4) {
      const batch = withFile.slice(i, i + 4);
      const buffers = await Promise.all(batch.map(async row => {
        try { return await downloadDropboxFile(row.dropboxFileId!); }
        catch (err) { throw Object.assign(new Error("download failed", { cause: err }), { invoice: row }); }
      }));
      buffers.forEach((data, index) => {
        total += data.length;
        files.push({ name: names.get(batch[index].id)!, data });
      });
      if (total > MAX_ZIP_BYTES) {
        res.status(413).json({ error: "Die ausgewählten Dateien sind zusammen größer als 250 MB. Bitte weniger Rechnungen auswählen." }); return;
      }
    }
  } catch (err) {
    if (err instanceof Error && err.cause instanceof DropboxAuthError) {
      res.status(409).json({ error: err.cause.message, code: err.cause.code }); return;
    }
    const invoice = (err as { invoice?: { dateiname: string | null; id: number } }).invoice;
    req.log.error({ err, id: invoice?.id }, "pdf-zip download failed");
    res.status(502).json({ error: `Die Datei „${invoice?.dateiname ?? `Rechnung ${invoice?.id}`}“ konnte nicht aus Dropbox geladen werden. Es wurde kein ZIP erstellt.` });
    return;
  }
  const note = missing.length
    ? `Für folgende ausgewählte Einträge gibt es keine PDF-Datei:\r\n${missing.map(row => `- ${[row.rechnungssteller, row.rechnungsnummer, row.datum].filter(Boolean).join(" · ") || `Eintrag ${row.id}`}`).join("\r\n")}\r\n`
    : undefined;
  const zip = buildInvoiceZip(files, note);
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="Rechnungen_${stamp}.zip"`);
  res.setHeader("Content-Length", zip.length);
  res.setHeader("X-Included-Count", String(files.length));
  res.setHeader("X-Missing-Count", String(missing.length));
  res.send(zip);
});

// POST /invoices/dropbox-sync
router.post("/invoices/dropbox-sync", async (req, res): Promise<void> => {
  try {
    const result = await syncDropbox();
    res.json(result);
  } catch (err) {
    if (err instanceof DropboxAuthError) {
      res.status(409).json({ error: err.message, code: err.code }); return;
    }
    req.log.error({ err }, "Dropbox sync failed");
    res.status(500).json({ error: "Dropbox-Sync fehlgeschlagen" });
  }
});

// POST /invoices/dropbox-cleanup — remove DB records for files deleted in Dropbox
router.post("/invoices/dropbox-cleanup", async (req, res): Promise<void> => {
  try {
    const result = await cleanupDropbox();
    res.json(result);
  } catch (err) {
    if (err instanceof DropboxAuthError) {
      res.status(409).json({ error: err.message, code: err.code }); return;
    }
    req.log.error({ err }, "Dropbox cleanup failed");
    res.status(500).json({ error: "Dropbox-Bereinigung fehlgeschlagen" });
  }
});

// GET /invoices/:id
router.get("/invoices/:id", async (req, res): Promise<void> => {
  const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = GetInvoiceParams.safeParse({ id: rawId });
  if (!params.success || !Number.isSafeInteger(params.data.id) || params.data.id <= 0) { res.status(400).json({ error: "Ungültige ID" }); return; }
  const [row] = await db.select().from(invoicesTable).where(eq(invoicesTable.id, params.data.id));
  if (!row) { res.status(404).json({ error: "Rechnung nicht gefunden" }); return; }
  res.json(toApiInvoice(row));
});

// PATCH /invoices/:id
// Inherit the numeric(12, 2) amount bounds from InvoiceUpdate before any DB write.
// Cent precision is enforced here because PostgreSQL would otherwise round silently.
// Null amounts, zero and negative credit notes remain valid.
const singleUpdateBody = UpdateInvoiceBody.extend({
  bruttoBetrag: UpdateInvoiceBody.shape.bruttoBetrag.refine(hasCentPrecision, precisionMessage),
  steuerBetrag: UpdateInvoiceBody.shape.steuerBetrag.refine(hasCentPrecision, precisionMessage),
  nettoBetrag: UpdateInvoiceBody.shape.nettoBetrag.refine(hasCentPrecision, precisionMessage),
  steuersatz: UpdateInvoiceBody.shape.steuersatz.refine(hasCentPrecision, precisionMessage),
  buchungskonto1Betrag: UpdateInvoiceBody.shape.buchungskonto1Betrag.refine(hasCentPrecision, precisionMessage),
  buchungskonto2Betrag: UpdateInvoiceBody.shape.buchungskonto2Betrag.refine(hasCentPrecision, precisionMessage),
});
router.patch("/invoices/:id", async (req, res): Promise<void> => {
  const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = UpdateInvoiceParams.safeParse({ id: rawId });
  if (!params.success || !Number.isSafeInteger(params.data.id) || params.data.id <= 0) { res.status(400).json({ error: "Ungültige ID" }); return; }
  const body = singleUpdateBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  const update: Record<string, unknown> = {};
  const d = body.data;
  if (d.bearbeitungsstatus !== undefined) update.bearbeitungsstatus = d.bearbeitungsstatus;
  if (d.rechnungssteller !== undefined) update.rechnungssteller = d.rechnungssteller;
  if (d.datum !== undefined) update.datum = d.datum;
  if (d.rechnungsnummer !== undefined) update.rechnungsnummer = d.rechnungsnummer;
  if (d.bruttoBetrag !== undefined) update.bruttoBetrag = d.bruttoBetrag != null ? String(d.bruttoBetrag) : null;
  if (d.steuersatz !== undefined) update.steuersatz = d.steuersatz != null ? String(d.steuersatz) : null;
  if (d.steuerBetrag !== undefined) update.steuerBetrag = d.steuerBetrag != null ? String(d.steuerBetrag) : null;
  if (d.nettoBetrag !== undefined) update.nettoBetrag = d.nettoBetrag != null ? String(d.nettoBetrag) : null;
  if (d.waehrung !== undefined) update.waehrung = d.waehrung;
  if (d.bemerkung !== undefined) update.bemerkung = d.bemerkung;
  if (d.freifeld1 !== undefined) update.freifeld1 = d.freifeld1;
  if (d.freifeld2 !== undefined) update.freifeld2 = d.freifeld2;
  if (d.freifeld3 !== undefined) update.freifeld3 = d.freifeld3;
  if (d.lieferantId !== undefined) update.lieferantId = d.lieferantId;
  if (d.buchungskonto1 !== undefined) update.buchungskonto1 = d.buchungskonto1;
  if (d.buchungskonto1Betrag !== undefined) update.buchungskonto1Betrag = d.buchungskonto1Betrag != null ? String(d.buchungskonto1Betrag) : null;
  if (d.buchungskonto2 !== undefined) update.buchungskonto2 = d.buchungskonto2;
  if (d.buchungskonto2Betrag !== undefined) update.buchungskonto2Betrag = d.buchungskonto2Betrag != null ? String(d.buchungskonto2Betrag) : null;
  if (d.buchungstext !== undefined) update.buchungstext = d.buchungstext;
  let row;
  try {
    row = await db.transaction(async tx => {
      const [current] = await tx.select().from(invoicesTable).where(eq(invoicesTable.id, params.data.id)).for("update");
      if (!current) return undefined;
      Object.assign(update, taxUpdate(current, d));
      if (Object.keys(update).length === 0) throw new TaxSplitError("Keine Felder");
      const [saved] = await tx.update(invoicesTable).set(update).where(eq(invoicesTable.id, params.data.id)).returning();
      return saved;
    });
  } catch (error) {
    if (!(error instanceof TaxSplitError)) throw error;
    res.status(400).json({ error: error.message }); return;
  }
  if (!row) { res.status(404).json({ error: "Rechnung nicht gefunden" }); return; }
  res.json(toApiInvoice(row));
});

// DELETE /invoices/:id
router.delete("/invoices/:id", async (req, res): Promise<void> => {
  const id = parseInvoiceId(req.params.id);
  if (id === null) { res.status(400).json({ error: "Ungültige ID" }); return; }
  const [row] = await db.delete(invoicesTable).where(eq(invoicesTable.id, id)).returning();
  if (!row) { res.status(404).json({ error: "Rechnung nicht gefunden" }); return; }
  res.sendStatus(204);
});

export default router;
