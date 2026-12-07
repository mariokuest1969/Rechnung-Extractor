import assert from "node:assert/strict";
import { test, after, mock } from "node:test";
import { once } from "node:events";
import express from "express";
import router from "../../src/routes/invoices";
import exclusionsRouter from "../../src/routes/dropbox-exclusions";
import { client, db } from "./store";
import { ExtractPreviewResponse, BulkUpdateInvoicesBody } from "@workspace/api-zod";
import { extractPreviews } from "../../../re2026/src/lib/upload-preview";
import { parseInvoiceId, parseInvoiceIds } from "../../src/lib/invoice-ids";
import { previewDeadline } from "../../src/lib/preview-deadline";
import { calculateTaxSplit } from "@workspace/invoice-tax";

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.log = { error() {} } as any; next(); });
app.use(router);
app.use(exclusionsRouter);
app.use((err: { status?: number; message?: string; cause?: { message?: string } }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(err.status ?? 500).json({ error: err.cause?.message ?? err.message ?? "Request failed" });
});
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address() as { port: number };
const url = `http://127.0.0.1:${address.port}/invoices`;
async function duplicateRequest(path = "", ids?: number[]) {
  const response = await fetch(`http://127.0.0.1:${address.port}/invoice-duplicates${path}`, {
    method: ids ? "POST" : "GET",
    headers: { "Content-Type": "application/json" },
    body: ids ? JSON.stringify({ ids }) : undefined,
  });
  return { status: response.status, body: await response.json() };
}
after(async () => { server.close(); await client.end(); });
test("exclusions list supports legacy entries and releases only the selected file", async () => {
  const prefix = "dropbox_duplicate_excluded:";
  await client.query("INSERT INTO settings (key,value) VALUES ($1,$2),($3,$4),($5,$6)", [
    prefix + "legacy-id", "1", prefix + "new-id", JSON.stringify({ filename: "review.pdf" }),
    "dropbox_token", "not-a-real-token",
  ]);
  const base = `http://127.0.0.1:${address.port}/settings/dropbox-exclusions`;
  const list = (await (await fetch(base)).json()).items;
  assert.equal(list.length, 2);
  assert.equal(list.find((row: any) => row.fileId === "legacy-id").filename, null);
  assert.equal(list.find((row: any) => row.fileId === "new-id").filename, "review.pdf");
  const release = (body: unknown) => fetch(base + "/release", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal((await release({})).status, 400);
  assert.equal((await release({ fileId: "" })).status, 400);
  assert.equal((await release({ fileId: ["legacy-id", "new-id"] })).status, 400);
  assert.equal((await release({ fileId: "dropbox_token" })).status, 404);
  assert.equal((await release({ fileId: "legacy-id" })).status, 204);
  assert.equal((await release({ fileId: "legacy-id" })).status, 404);
  const remaining = (await (await fetch(base)).json()).items;
  assert.deepEqual(remaining.map((row: any) => row.fileId), ["new-id"]);
  assert.equal((await client.query("SELECT value FROM settings WHERE key='dropbox_token'")).rows[0].value, "not-a-real-token");
  await client.query("DELETE FROM settings");
});
test("exclusions list searches literally and pages on the server", async () => {
  const prefix = "dropbox_duplicate_excluded:";
  const values: string[] = [];
  const params: string[] = [];
  for (let i = 0; i < 30; i++) {
    params.push(`($${values.length + 1},$${values.length + 2},now() - interval '${i} minutes')`);
    values.push(prefix + `id:${String(i).padStart(2, "0")}`, JSON.stringify({ filename: `Rechnung_${i}.pdf` }));
  }
  values.push(prefix + "id:legacy", "1", prefix + "id:broken", "{not json", prefix + "id:numeric", JSON.stringify({ filename: 42 }));
  params.push(`($${values.length - 5},$${values.length - 4},now() - interval '1 hour')`,
    `($${values.length - 3},$${values.length - 2},now() - interval '2 hours')`,
    `($${values.length - 1},$${values.length},now() - interval '3 hours')`);
  values.push("dropbox_folder", "Rechnung_secret");
  params.push(`($${values.length - 1},$${values.length},now())`);
  await client.query(`INSERT INTO settings (key,value,updated_at) VALUES ${params.join(",")}`, values);
  const base = `http://127.0.0.1:${address.port}/settings/dropbox-exclusions`;
  const get = async (query: string) => {
    const response = await fetch(`${base}?${query}`);
    return { status: response.status, body: await response.json() };
  };

  const first = await get("pageSize=10");
  assert.equal(first.status, 200);
  assert.equal(first.body.total, 33);
  assert.equal(first.body.page, 1);
  assert.deepEqual(first.body.items.map((row: any) => row.fileId).slice(0, 2), ["id:00", "id:01"]);
  const last = await get("pageSize=10&page=4");
  assert.deepEqual(last.body.items.map((row: any) => row.fileId), ["id:legacy", "id:broken", "id:numeric"]);
  assert.deepEqual(last.body.items.map((row: any) => row.filename), [null, null, null]);
  // Pages past the end clamp to the last page instead of showing an empty list.
  const beyond = await get("pageSize=10&page=99");
  assert.equal(beyond.body.page, 4);
  assert.equal(beyond.body.items.length, 3);

  const byName = await get("search=" + encodeURIComponent("rechnung_1"));
  assert.equal(byName.body.total, 11); // Rechnung_1 and Rechnung_10..19
  const byId = await get("search=" + encodeURIComponent("ID:LEG"));
  assert.deepEqual(byId.body.items.map((row: any) => row.fileId), ["id:legacy"]);
  // % and _ are literal characters, not LIKE wildcards; JSON keys and other settings never match.
  assert.equal((await get("search=%25")).body.total, 0);
  assert.equal((await get("search=filename")).body.total, 0);
  assert.equal((await get("search=secret")).body.total, 0);
  assert.equal((await get("search=42")).body.total, 0);

  assert.equal((await get("page=0")).status, 400);
  assert.equal((await get("pageSize=101")).status, 400);
  assert.equal((await get("search=" + "x".repeat(201))).status, 400);
  await client.query("DELETE FROM settings");
});
test("duplicate review and deletion retain originals and atomically suppress Dropbox reimport", async () => {
  const { rows } = await client.query(`
    INSERT INTO invoices (rechnungssteller,rechnungsnummer,datum,brutto_betrag,waehrung,dropbox_file_id)
    VALUES ('Duplicate test','DUP-TEST','2026-02-01',119,'EUR','test-dup-keep'),
           ('Duplicate test','DUP-TEST','2026-02-01',119,'EUR','test-dup-remove')
    RETURNING id
  `);
  const [keep, remove] = rows.map(row => row.id);
  const report = await duplicateRequest();
  assert.equal(report.status, 200, JSON.stringify(report.body));
  assert.ok(report.body.groups.some((g: { invoices: { id: number }[] }) => g.invoices.some(i => i.id === keep)));
  assert.equal((await duplicateRequest("/delete", [keep, remove])).status, 409);
  assert.equal((await duplicateRequest("/delete", [remove, 99999999])).status, 409);
  assert.equal((await duplicateRequest("/delete", [remove, remove])).status, 400);
  assert.equal((await client.query("SELECT count(*) FROM settings WHERE key LIKE 'dropbox_duplicate_excluded:%'")).rows[0].count, "0");
  // A failing DELETE must roll back the exclusion inserted earlier in the same transaction.
  await client.query(`CREATE FUNCTION pg_temp.fail_duplicate_delete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test failure'; END $$`);
  await client.query(`CREATE TRIGGER fail_duplicate_delete BEFORE DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION pg_temp.fail_duplicate_delete()`);
  assert.equal((await duplicateRequest("/delete", [remove])).status, 500);
  assert.equal((await client.query("SELECT count(*) FROM settings")).rows[0].count, "0");
  await client.query("DROP TRIGGER fail_duplicate_delete ON invoices");
  const deleted = await duplicateRequest("/delete", [remove]);
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.deleted, 1);
  assert.equal((await client.query("SELECT id FROM invoices WHERE id=$1", [keep])).rowCount, 1);
  assert.equal((await client.query("SELECT id FROM invoices WHERE id=$1", [remove])).rowCount, 0);
  assert.equal((await client.query("SELECT key FROM settings WHERE key=$1", ["dropbox_duplicate_excluded:test-dup-remove"])).rowCount, 1);
  assert.equal((await duplicateRequest("/delete", [remove])).status, 409);
  // Leave other route tests' initial empty state untouched.
  await client.query("DELETE FROM invoices WHERE id=$1", [keep]);
  await client.query("DELETE FROM settings");
});
async function request(path = "", method = "GET", body?: unknown) {
  const response = await fetch(url + path, {
    method, headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
}
async function upload(files: { content: string; type?: string }[], path = "/upload") {
  const form = new FormData();
  for (const file of files) form.append("files", new Blob([file.content], { type: file.type ?? "application/pdf" }), "invoice.pdf");
  const response = await fetch(url + path, { method: "POST", body: form });
  return { status: response.status, body: await response.json() };
}

test("split calculation rounds each rate in cents and rejects invalid inputs and derived overflow", () => {
  for (const sign of [1, -1]) {
    const result = calculateTaxSplit({ netto7: sign * 0.5, netto19: sign * 0.5, netto0: 0 });
    assert.equal(result.steuer7, sign * 0.04);
    assert.equal(result.steuer19, sign * 0.10);
    assert.equal(result.steuer0, 0);
    assert.equal(result.steuerBetrag, sign * 0.14);
    assert.equal(result.bruttoBetrag, sign * 1.14);
  }
  assert.deepEqual(calculateTaxSplit({ netto7: null, netto19: null, netto0: 0 }), {
    steuerModus: "split", steuersatz: null, netto7: null, netto19: null, netto0: 0,
    steuer7: null, steuer19: null, steuer0: 0, nettoBetrag: 0, steuerBetrag: 0, bruttoBetrag: 0,
  });
  for (const value of [0.001, 1e-7, -1e-7, Infinity, NaN, 1e10, -1e10]) {
    assert.throws(() => calculateTaxSplit({ netto7: value, netto19: null, netto0: null }));
  }
  assert.throws(() => calculateTaxSplit({ netto7: null, netto19: null, netto0: null }));
  assert.throws(() => calculateTaxSplit({ netto7: 9999999999.99, netto19: null, netto0: null }), /Gesamtbrutto/);
  assert.throws(() => calculateTaxSplit({ netto7: 6000000000, netto19: 6000000000, netto0: null }), /Gesamtnetto/);
});

test("net tax splits persist atomically without inventing legacy allocations or accepting conflicting totals", async () => {
  const created = await request("/upload-confirmed", "POST", [
    { dateiname: "legacy-split-test.pdf", bruttoBetrag: 355, nettoBetrag: 310, steuerBetrag: 45, steuersatz: null },
    { dateiname: "split-test.pdf" },
  ]);
  assert.equal(created.status, 200);
  const [legacy, target] = created.body;
  const ids = [legacy.id, target.id];
  try {
    assert.equal(legacy.steuerModus, "single");
    assert.equal(legacy.netto7, null);
    await request(`/${legacy.id}`, "PATCH", { bemerkung: "no inferred allocation" });
    const unchanged = (await request(`/${legacy.id}`)).body;
    assert.equal(unchanged.netto7, null);
    assert.equal(unchanged.bruttoBetrag, 355);
    const path = `/${target.id}`;
    const split = await request(path, "PATCH", { steuerModus: "split", netto7: 100, netto19: 200, netto0: 10 });
    assert.equal(split.status, 200, JSON.stringify(split.body));
    for (const [key, value] of Object.entries({
      steuerModus: "split", netto7: 100, netto19: 200, netto0: 10,
      steuer7: 7, steuer19: 38, steuer0: 0, nettoBetrag: 310, steuerBetrag: 45, bruttoBetrag: 355, steuersatz: null,
    })) assert.equal(split.body[key], value);
    assert.deepEqual((await request(path)).body, split.body);
    assert.deepEqual((await request()).body.find((i: any) => i.id === target.id), split.body);

    const invalid = [
      { netto7: "7" }, { netto7: 1e-7 }, { netto7: -1e-7 }, { netto7: 0.001 },
      { netto7: true }, { netto7: [] }, { netto7: {} }, { netto7: 1e10 },
      { netto7: 9999999999.99 }, { netto7: 6000000000, netto19: 6000000000 },
      { netto7: null, netto19: null, netto0: null },
      { steuersatz: 19 }, { bruttoBetrag: 1 }, { nettoBetrag: 1 }, { steuerBetrag: 1 },
      { steuerModus: "bad" }, { steuerModus: null },
    ];
    for (const values of invalid) {
      const result = await request(path, "PATCH", { ...values, freifeld1: "must not save" });
      assert.equal(result.status, 400, JSON.stringify(values));
      assert.ok(result.body.error);
      assert.deepEqual((await request(path)).body, split.body);
    }
    const before = (await request()).body;
    assert.equal((await request("/bulk-update", "PATCH", { ids, fields: { steuersatz: 7, freifeld1: "must not save" } })).status, 400);
    assert.deepEqual((await request()).body, before);
    assert.equal((await request("/bulk-update", "PATCH", { ids, fields: { freifeld1: "metadata only" } })).status, 200);
    assert.equal((await request(path)).body.bruttoBetrag, 355);
    assert.equal((await request(path)).body.freifeld1, "metadata only");
    const credit = await request(path, "PATCH", { netto7: -0.5, netto19: -0.5, netto0: null });
    assert.equal(credit.body.bruttoBetrag, -1.14);
    assert.equal(credit.body.steuerBetrag, -0.14);
    assert.equal(credit.body.steuer0, null);
    const zero = await request(path, "PATCH", { netto7: null, netto19: null, netto0: 0 });
    assert.equal(zero.body.bruttoBetrag, 0);
    assert.equal(zero.body.netto7, null);
    assert.equal(zero.body.netto0, 0);
    const single = await request(path, "PATCH", { steuerModus: "single" });
    assert.equal(single.status, 200);
    assert.equal(single.body.bruttoBetrag, 0);
    for (const key of ["netto7", "netto19", "netto0", "steuer7", "steuer19", "steuer0"]) assert.equal(single.body[key], null);
    assert.equal((await request(path, "PATCH", { netto7: 1 })).status, 400);
    assert.equal((await request(path, "PATCH", { steuerModus: "split", netto7: 1 })).status, 400);
    assert.equal((await request(path, "PATCH", { steuersatz: 7.25, bruttoBetrag: -107.25, nettoBetrag: -100, steuerBetrag: -7.25 })).status, 200);
    assert.equal((await request("/bulk-update", "PATCH", { ids: [target.id], fields: { steuersatz: 0 } })).status, 200);
    assert.equal((await request(path)).body.nettoBetrag, -107.25);
    const count = (await request()).body.length;
    const confirmedSplit = { dateiname: "confirmed-split.pdf", steuerModus: "split", netto7: 100, netto19: null, netto0: 0 };
    const imported = await request("/upload-confirmed", "POST", [confirmedSplit]);
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    ids.push(imported.body[0].id);
    assert.equal(imported.body[0].bruttoBetrag, 107);
    assert.equal((await request("/upload-confirmed", "POST", [
      confirmedSplit, { dateiname: "invalid-split.pdf", steuerModus: "split", netto7: null, netto19: null, netto0: null },
    ])).status, 400);
    assert.equal((await request()).body.length, count + 1);
  } finally { await request("/bulk-delete", "POST", { ids }); }
});

test("re-extraction preserves a split activated or edited while extraction is running", async () => {
  const created = await request("/upload-confirmed", "POST", [{ dateiname: "split-reextract.pdf", bruttoBetrag: 119 }]);
  const id = created.body[0].id;
  try {
    await client.query("UPDATE invoices SET dropbox_file_id=$1 WHERE id=$2", ["split-reextract", id]);
    const started = await request(`/${id}/reextract`, "POST");
    const split = await request(`/${id}`, "PATCH", { steuerModus: "split", netto7: 100, netto19: 200, netto0: null });
    assert.equal(split.status, 200);
    const edited = await request(`/${id}`, "PATCH", { netto7: -0.5, netto19: -0.5, netto0: 0 });
    let job;
    for (let attempt = 0; attempt < 100; attempt++) {
      job = await request(`/reextract-jobs/${started.body.jobId}`);
      if (job.body.status !== "processing") break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(job?.body.status, "success", JSON.stringify(job?.body));
    for (const key of ["steuerModus", "netto7", "netto19", "netto0", "steuer7", "steuer19", "steuer0", "nettoBetrag", "steuerBetrag", "bruttoBetrag", "steuersatz"])
      assert.equal(job.body.invoice[key], edited.body[key], key);
  } finally { await request(`/${id}`, "DELETE"); }
});

test("review status defaults conservatively, validates atomic changes and survives re-extraction", async () => {
  const direct = await upload([{ content: "%PDF-review-status" }]);
  const confirmed = await request("/upload-confirmed", "POST", [
    { dateiname: "status-fixture.pdf", bearbeitungsstatus: "done" },
  ]);
  const ids = [direct.body[0].id, confirmed.body[0].id];
  try {
    assert.equal(direct.body[0].bearbeitungsstatus, "unreviewed");
    assert.equal(confirmed.body[0].bearbeitungsstatus, "unreviewed");
    for (const value of ["done", "to_review", "unreviewed"]) {
      const edited = await request(`/${ids[0]}`, "PATCH", { bearbeitungsstatus: value });
      assert.equal(edited.status, 200);
      assert.equal(edited.body.bearbeitungsstatus, value);
      assert.equal((await request(`/${ids[0]}`)).body.bearbeitungsstatus, value);
    }
    for (const value of ["done", "to_review", "unreviewed"]) {
      const changed = await request("/bulk-update", "PATCH", { ids, fields: { bearbeitungsstatus: value } });
      assert.deepEqual(changed.body, { updated: 2 });
      for (const id of ids) assert.equal((await request(`/${id}`)).body.bearbeitungsstatus, value);
    }
    const before = (await request()).body;
    for (const value of [null, "", "finished", "Fertig", 1, true, [], {}]) {
      assert.equal((await request(`/${ids[0]}`, "PATCH", { bearbeitungsstatus: value, freifeld1: "bad" })).status, 400);
      assert.equal((await request("/bulk-update", "PATCH", { ids, fields: { bearbeitungsstatus: value, freifeld1: "bad" } })).status, 400);
      assert.equal((await request("/upload-confirmed", "POST", [{ bearbeitungsstatus: value }])).status, 400);
      assert.deepEqual((await request()).body, before);
    }
    await request(`/${ids[0]}`, "PATCH", { bearbeitungsstatus: "done" });
    await request(`/${ids[0]}`, "PATCH", { bemerkung: "unrelated edit" });
    assert.equal((await request(`/${ids[0]}`)).body.bearbeitungsstatus, "done");
    await client.query("UPDATE invoices SET dropbox_file_id=$1 WHERE id=$2", ["status-fixture-dropbox", ids[0]]);
    const started = await request(`/${ids[0]}/reextract`, "POST");
    assert.equal(started.status, 202);
    // A status change made during extraction must not be overwritten by its old snapshot.
    await request(`/${ids[0]}`, "PATCH", { bearbeitungsstatus: "to_review" });
    let job;
    for (let attempt = 0; attempt < 100; attempt++) {
      job = await request(`/reextract-jobs/${started.body.jobId}`);
      if (job.body.status !== "processing") break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(job?.body.status, "success", JSON.stringify(job?.body));
    assert.equal(job?.body.invoice.bearbeitungsstatus, "to_review");
    assert.equal((await request(`/${ids[0]}`)).body.bearbeitungsstatus, "to_review");
    // Legacy INSERTs / Dropbox imports omitting the field receive the DB default.
    const legacy = await client.query("INSERT INTO invoices (dateiname) VALUES ('legacy-status-fixture.pdf') RETURNING id,bearbeitungsstatus");
    ids.push(legacy.rows[0].id);
    assert.equal(legacy.rows[0].bearbeitungsstatus, "unreviewed");
    assert.equal((await request()).body.find((row: any) => row.id === legacy.rows[0].id).bearbeitungsstatus, "unreviewed");
    await assert.rejects(client.query("UPDATE invoices SET bearbeitungsstatus='invalid' WHERE id=$1", [ids[0]]));
  } finally {
    await request("/bulk-delete", "POST", { ids });
  }
});

test("original PDF hashes survive direct and reviewed uploads without trusting client hashes", async () => {
  const content = "%PDF-original-fingerprint";
  const direct = await upload([{ content }]);
  assert.equal(direct.status, 200);
  const preview = await upload([{ content }], "/extract-preview");
  assert.equal(preview.status, 200);
  const item = preview.body[0];
  assert.ok(item.pdfFingerprintToken);
  const reviewed = await request("/upload-confirmed", "POST", [{ ...item, rechnungssteller: null, bruttoBetrag: null }]);
  assert.equal(reviewed.status, 200);
  const ids = [direct.body[0].id, reviewed.body[0].id];
  const hashes = await client.query("SELECT pdf_sha256 FROM invoices WHERE id = ANY($1)", [ids]);
  assert.match(hashes.rows[0].pdf_sha256, /^[a-f0-9]{64}$/);
  assert.equal(hashes.rows[0].pdf_sha256, hashes.rows[1].pdf_sha256);
  const report = await duplicateRequest();
  assert.ok(report.body.groups.some((g: any) => g.matchType === "pdf_hash" && g.invoices.some((i: any) => i.id === ids[1])));
  assert.equal((await duplicateRequest("/delete", ids)).status, 409);
  const count = (await request()).body.length;
  assert.equal((await request("/upload-confirmed", "POST", [item, { ...item, pdfFingerprintToken: "forged" }])).status, 400);
  assert.equal((await request()).body.length, count);
  const legacy = await request("/upload-confirmed", "POST", [{ dateiname: "legacy.pdf", pdfSha256: hashes.rows[0].pdf_sha256 }]);
  assert.equal(legacy.status, 200);
  assert.equal((await client.query("SELECT pdf_sha256 FROM invoices WHERE id=$1", [legacy.body[0].id])).rows[0].pdf_sha256, null);
  assert.equal((await duplicateRequest("/delete", [ids[1]])).status, 200);
  await client.query("DELETE FROM invoices");
});

test("invoice routes preserve existing data and atomically save validated uploads", async () => {
  assert.deepEqual((await request()).body, []);
  assert.equal((await request("/stats")).body.totalInvoices, 0);
  const confirmed = await request("/upload-confirmed", "POST", [{
    dateiname: "reviewed.pdf", rechnungssteller: "Reviewed supplier", bruttoBetrag: 238,
    nettoBetrag: 200, steuerBetrag: 38, steuersatz: 19, freifeld1: "keep",
    buchungskonto1Betrag: 0, positionen: [{ beschreibung: "Reviewed position", menge: 2 }],
    id: 999, dropboxFileId: "must-not-be-accepted",
  }]);
  assert.equal(confirmed.status, 200);
  const original = confirmed.body[0];
  assert.notEqual(original.id, 999);
  assert.equal(original.dropboxFileId, null);
  assert.equal(original.bruttoBetrag, 238);
  assert.equal(original.buchungskonto1Betrag, 0);
  assert.equal(original.positionen[0].menge, 2);
  assert.equal(original.freifeld1, "keep");
  assert.ok(original.createdAt);
  assert.deepEqual((await request(`/${original.id}`)).body, original);
  assert.deepEqual((await request(`/${original.id}`)).body, original);
  for (const id of ["0", "-1", "1abc", "1.2"]) assert.equal((await request(`/${id}`)).status, 400);
  assert.equal((await request("/999999")).status, 404);

  const pdf = await upload([{ content: "%PDF-1.7 test fixture" }]);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.body[0].bruttoBetrag, 119);
  assert.equal(pdf.body[0].dateiname, "invoice.pdf");
  assert.equal(pdf.body[0].positionen[0].beschreibung, "PDF position");
  const before = (await request()).body;
  assert.equal(before.length, 2);
  // Same filename must not collapse results. A failed preview has no invoice data.
  const mixed = await upload([{ content: "%PDF-valid" }, { content: "broken" }, { content: "%PDF-valid" }], "/extract-preview");
  assert.equal(mixed.status, 200);
  assert.equal(ExtractPreviewResponse.safeParse(mixed.body).success, true);
  assert.deepEqual(mixed.body.map((p: any) => p.status), ["success", "error", "success"]);
  assert.equal(mixed.body[0].bruttoBetrag, 119);
  assert.equal(mixed.body[2].error, null);
  assert.deepEqual(Object.keys(mixed.body[1]).sort(), ["dateiname", "error", "status"]);
  assert.ok(mixed.body[1].error.includes("PDF"));
  assert.equal((await request("/upload-confirmed", "POST", mixed.body)).status, 400);
  assert.deepEqual((await request()).body, before);
  const failed = await upload([{ content: "broken" }, { content: "broken" }], "/extract-preview");
  assert.deepEqual(failed.body.map((p: any) => p.status), ["error", "error"]);
  const retried = await upload([{ content: "%PDF-valid" }], "/extract-preview");
  assert.equal(retried.body[0].status, "success");
  assert.equal((await upload([], "/extract-preview")).status, 400);
  assert.deepEqual((await request()).body, before);
  assert.deepEqual(before.find((r: any) => r.id === original.id), original);
  assert.deepEqual((await request("/stats")).body, {
    totalInvoices: 2, totalBrutto: 357, totalNetto: 300, totalSteuer: 57,
    byWaehrung: [{ waehrung: "EUR", totalBrutto: 357, count: 2 }],
  });

  for (const body of [null, {}, [], [{}], [{ dateiname: 4 }], [
    { dateiname: "valid.pdf" }, { dateiname: "invalid.pdf", bruttoBetrag: "bad" },
  ], [{ dateiname: "bad.pdf", positionen: [{}] }]]) {
    assert.equal((await request("/upload-confirmed", "POST", body)).status, 400);
    assert.deepEqual((await request()).body, before);
  }
  assert.equal((await upload([])).status, 400);
  assert.equal((await upload([{ content: "text", type: "text/plain" }])).status, 400);
  assert.equal((await upload([{ content: "%PDF-valid" }, { content: "broken" }])).status, 422);
  assert.deepEqual((await request()).body, before);
  // A database failure in the second row must roll back the entire batch.
  await client.query(`
    CREATE TEMP SEQUENCE confirmed_insert_attempts;
    CREATE FUNCTION pg_temp.fail_second_confirmed_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('pg_temp.confirmed_insert_attempts') = 2 THEN
        RAISE EXCEPTION 'Intentional confirmed import failure';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER fail_second_confirmed_insert BEFORE INSERT ON pg_temp.invoices
      FOR EACH ROW EXECUTE FUNCTION pg_temp.fail_second_confirmed_insert();
  `);
  try {
    const failed = await request("/upload-confirmed", "POST", [
      { dateiname: "valid.pdf", bruttoBetrag: 10 },
      { dateiname: "database-failure.pdf", bruttoBetrag: 20 },
    ]);
    assert.equal(failed.status, 500);
    assert.match(failed.body.error, /Intentional confirmed import failure/);
    assert.equal((await client.query("SELECT last_value FROM pg_temp.confirmed_insert_attempts")).rows[0].last_value, "2");
    assert.deepEqual((await request()).body, before);
  } finally {
    await client.query(`
      DROP TRIGGER fail_second_confirmed_insert ON pg_temp.invoices;
      DROP FUNCTION pg_temp.fail_second_confirmed_insert();
      DROP SEQUENCE pg_temp.confirmed_insert_attempts;
    `);
  }
  const batch = await request("/upload-confirmed", "POST", [
    { dateiname: "minimal.pdf" },
    { dateiname: "zero.pdf", bruttoBetrag: 0, waehrung: null },
  ]);
  assert.equal(batch.status, 200);
  assert.equal(batch.body.length, 2);
  assert.equal(batch.body[0].bruttoBetrag, null);
  assert.deepEqual(batch.body[0].positionen, []);
  assert.equal(batch.body[1].bruttoBetrag, 0);
  assert.equal(batch.body[1].waehrung, "EUR");
  for (const row of batch.body) assert.equal((await request(`/${row.id}`, "DELETE")).status, 204);

  const edited = await request(`/${original.id}`, "PATCH", { bemerkung: "Edited", bruttoBetrag: 0 });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.bruttoBetrag, 0);
  assert.equal((await request()).body.length, 2);
  assert.equal((await request(`/${original.id}`)).body.bemerkung, "Edited");
  assert.equal((await request(`/${original.id}`, "DELETE")).status, 204);
  assert.equal((await request()).body.length, 1);
});

test("invalid invoice IDs reject entire requests without changing invoices", async () => {
  const created = await request("/upload-confirmed", "POST", [
    { dateiname: "ids-a.pdf", bruttoBetrag: 119 },
    { dateiname: "ids-b.pdf", bruttoBetrag: 238 },
  ]);
  const [a, b] = created.body;
  const before = (await request()).body;
  const invalid = [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, true, false, {}, [],
    "", " ", `${a.id}abc`, `${a.id}.5`, "1e0", "0x1", "+1", "9007199254740993"];
  for (const value of [...invalid, undefined, NaN, Infinity, -Infinity]) {
    assert.equal(parseInvoiceId(value), null);
    assert.equal(parseInvoiceIds([a.id, value]), null);
  }
  assert.equal(parseInvoiceId(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  assert.equal(parseInvoiceId(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
  for (const ids of [[], null, {}, "1", ...invalid.map(value => [a.id, value, b.id])]) {
    for (const fields of [{ freifeld1: "must not change" }, { steuersatz: 7 }]) {
      assert.equal((await request("/bulk-update", "PATCH", { ids, fields })).status, 400);
      assert.deepEqual((await request()).body, before);
    }
    assert.equal((await request("/bulk-delete", "POST", { ids })).status, 400);
    assert.deepEqual((await request()).body, before);
  }
  for (const body of [undefined, null, {}, []]) {
    assert.equal((await request("/bulk-update", "PATCH", body)).status, 400);
    assert.equal((await request("/bulk-delete", "POST", body)).status, 400);
  }
  for (const value of ["0", "-1", "1.5", `${a.id}abc`, "9007199254740993", "NaN", "Infinity"]) {
    for (const [method, suffix] of [["GET", ""], ["PATCH", ""], ["DELETE", ""],
      ["GET", "/pdf"], ["GET", "/dropbox-link"], ["POST", "/reextract"]]) {
      assert.equal((await request(`/${value}${suffix}`, method, method === "PATCH" ? { freifeld1: "bad" } : undefined)).status, 400);
      assert.deepEqual((await request()).body, before);
    }
  }

  // Duplicates and nonexistent IDs must not inflate the affected-row counts.
  const ids = [a.id, String(a.id), b.id, 999999];
  const changed = await request("/bulk-update", "PATCH", { ids, fields: { freifeld1: "valid" } });
  assert.equal(changed.status, 200);
  assert.deepEqual(changed.body, { updated: 2 });
  assert.equal((await request(`/${a.id}`)).body.freifeld1, "valid");
  const taxed = await request("/bulk-update", "PATCH", { ids, fields: { steuersatz: 19 } });
  assert.equal(taxed.status, 200);
  assert.deepEqual(taxed.body, { updated: 2 });
  assert.equal((await request(`/${a.id}`)).body.nettoBetrag, 100);
  assert.equal((await request(`/${b.id}`)).body.nettoBetrag, 200);
  for (const fields of [{ freifeld1: "missing" }, { steuersatz: 7 }]) {
    assert.deepEqual((await request("/bulk-update", "PATCH", { ids: [999999], fields })).body, { updated: 0 });
  }
  assert.equal((await request("/999999", "DELETE")).status, 404);
  assert.equal((await request("/999999/pdf")).status, 404);
  assert.equal((await request("/999999/dropbox-link")).status, 404);
  assert.deepEqual((await request("/bulk-delete", "POST", { ids })).body, { deleted: 2 });
  assert.deepEqual((await request("/bulk-delete", "POST", { ids })).body, { deleted: 0 });
  assert.equal((await request(`/${a.id}`)).status, 404);
  assert.equal((await request(`/${b.id}`)).status, 404);
});

test("bulk tax updates roll back every field when a later invoice fails", async () => {
  const created = await request("/upload-confirmed", "POST", [
    { dateiname: "atomic-a.pdf", bruttoBetrag: 119, nettoBetrag: 100, steuerBetrag: 19,
      steuersatz: 19, freifeld1: "original-a", buchungskonto1Betrag: 10 },
    { dateiname: "atomic-b.pdf", bruttoBetrag: 238, nettoBetrag: 200, steuerBetrag: 38,
      steuersatz: 19, freifeld1: "original-b", buchungskonto1Betrag: 20 },
    { dateiname: "atomic-null.pdf", freifeld1: "original-null" },
  ]);
  assert.equal(created.status, 200);
  const ids = created.body.map((row: { id: number }) => row.id);
  const snapshot = async () => (await client.query("SELECT * FROM pg_temp.invoices ORDER BY id")).rows;
  const before = await snapshot();
  // Sequence increments survive rollback: prove a real first UPDATE succeeded
  // before the second UPDATE fails, independently of SELECT row ordering.
  await client.query(`
    CREATE TEMP SEQUENCE bulk_tax_attempts;
    CREATE FUNCTION pg_temp.fail_second_tax_update() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('pg_temp.bulk_tax_attempts') = 2 THEN
        RAISE EXCEPTION 'Intentional later invoice failure';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER fail_second_tax_update BEFORE UPDATE ON pg_temp.invoices
      FOR EACH ROW EXECUTE FUNCTION pg_temp.fail_second_tax_update();
  `);
  try {
    const result = await request("/bulk-update", "PATCH", {
      ids, fields: { steuersatz: 7, freifeld1: "changed", buchungskonto1Betrag: 42, bearbeitungsstatus: "done" },
    });
    assert.equal(result.status, 500);
    assert.equal((await client.query("SELECT last_value FROM pg_temp.bulk_tax_attempts")).rows[0].last_value, "2");
    assert.deepEqual(await snapshot(), before);
  } finally {
    await client.query(`
      DROP TRIGGER fail_second_tax_update ON pg_temp.invoices;
      DROP FUNCTION pg_temp.fail_second_tax_update();
      DROP SEQUENCE pg_temp.bulk_tax_attempts;
    `);
  }
  // The same connection remains usable and success commits all selected rows.
  const result = await request("/bulk-update", "PATCH", {
    ids, fields: { steuersatz: 0, freifeld1: "committed", buchungskonto1Betrag: 42, bearbeitungsstatus: "done" },
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { updated: 3 });
  for (const original of created.body) {
    const saved = (await request(`/${original.id}`)).body;
    assert.equal(saved.steuersatz, 0);
    assert.equal(saved.nettoBetrag, original.bruttoBetrag);
    assert.equal(saved.steuerBetrag, original.bruttoBetrag === null ? null : 0);
    assert.equal(saved.freifeld1, "committed");
    assert.equal(saved.bearbeitungsstatus, "done");
    assert.equal(saved.buchungskonto1Betrag, 42);
  }
  await request("/bulk-delete", "POST", { ids });
});

test("single invoice updates reject invalid tax and booking values without changing data", async () => {
  const created = await request("/upload-confirmed", "POST", [{
    dateiname: "single-validation.pdf", steuersatz: 19,
    buchungskonto1Betrag: 10, buchungskonto2Betrag: -10, freifeld1: "original",
  }]);
  assert.equal(created.status, 200);
  const original = created.body[0];
  const path = `/${original.id}`;
  try {
    for (const key of ["steuersatz", "buchungskonto1Betrag", "buchungskonto2Betrag"]) {
      const invalid = ["19", "", true, [], {}, 1.001, 1e-7, -1e-7,
        ...(key === "steuersatz" ? [-0.01, 100.01] : [-10000000000, 10000000000])];
      for (const value of invalid) {
        const result = await request(path, "PATCH", { [key]: value, freifeld1: "must not change" });
        assert.equal(result.status, 400, `${key}=${JSON.stringify(value)}`);
        assert.deepEqual((await request(path)).body, original);
      }
      // Send overflow as JSON numbers: JSON.stringify(Infinity) would instead send null.
      for (const value of ["1e400", "-1e400"]) {
        const result = await fetch(url + path, {
          method: "PATCH", headers: { "Content-Type": "application/json" },
          body: `{"${key}":${value},"freifeld1":"must not change"}`,
        });
        assert.equal(result.status, 400);
        assert.deepEqual((await request(path)).body, original);
      }
    }
    for (const rate of [0, 7.25, 100]) {
      const values = { steuersatz: rate, buchungskonto1Betrag: -9999999999.99,
        buchungskonto2Betrag: 9999999999.99 };
      assert.equal((await request(path, "PATCH", values)).status, 200);
      const saved = (await request(path)).body;
      for (const [key, value] of Object.entries(values)) assert.equal(saved[key], value);
      assert.equal(saved.freifeld1, "original");
    }
    for (const value of [-12.34, 0, null]) {
      const values = { steuersatz: value === null ? null : 19,
        buchungskonto1Betrag: value, buchungskonto2Betrag: value };
      assert.equal((await request(path, "PATCH", values)).status, 200);
      const saved = (await request(path)).body;
      for (const [key, expected] of Object.entries(values)) assert.equal(saved[key], expected);
    }
    assert.equal((await request(path, "PATCH", { freifeld1: "only text" })).status, 200);
    const saved = (await request(path)).body;
    assert.equal(saved.steuersatz, null);
    assert.equal(saved.buchungskonto1Betrag, null);
    assert.equal(saved.buchungskonto2Betrag, null);
  } finally {
    await request(path, "DELETE");
  }
});

test("confirmed imports reject oversized amounts atomically with field paths and accept signed bounds", async () => {
  const keys = ["bruttoBetrag", "nettoBetrag", "steuerBetrag"];
  const snapshot = async () => (await client.query("SELECT * FROM pg_temp.invoices ORDER BY id")).rows;
  const before = await snapshot();
  const insert = mock.method(db, "insert");
  try {
    for (const key of keys) {
      for (const value of [-10000000000, 10000000000, -1e100, 1e100,
        -9999999999.999, 9999999999.999]) {
        for (const invalidIndex of [0, 1]) {
          const batch = [{ dateiname: "valid.pdf", bruttoBetrag: 10 }, { dateiname: "valid.pdf" }];
          batch[invalidIndex] = { dateiname: "invalid.pdf", [key]: value };
          const result = await request("/upload-confirmed", "POST", batch);
          assert.equal(result.status, 400, `${key}=${value}`);
          const issues = JSON.parse(result.body.error);
          assert.ok(issues.some((issue: { path: unknown[] }) =>
            issue.path[0] === invalidIndex && issue.path[1] === key));
          assert.deepEqual(await snapshot(), before);
        }
      }
      for (const value of ["1e400", "-1e400"]) {
        const result = await fetch(url + "/upload-confirmed", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: `[{"dateiname":"valid.pdf"},{"dateiname":"invalid.pdf","${key}":${value}}]`,
        });
        assert.equal(result.status, 400);
        assert.match((await result.json()).error, new RegExp(key));
        assert.deepEqual(await snapshot(), before);
      }
    }
    assert.equal(insert.mock.callCount(), 0);
  } finally {
    insert.mock.restore();
  }
  for (const value of [-9999999999.99, 9999999999.99, -12.34, 0, null, undefined]) {
    const result = await request("/upload-confirmed", "POST", [{
      dateiname: "valid-bound.pdf", ...Object.fromEntries(keys.map(key => [key, value])),
    }]);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    try {
      const saved = (await request(`/${result.body[0].id}`)).body;
      for (const key of keys) assert.equal(saved[key], value ?? null);
    } finally {
      await request(`/${result.body[0].id}`, "DELETE");
    }
  }
  assert.deepEqual(await snapshot(), before);
});

test("single invoice amount bounds reject overflow before writes and preserve signed nullable amounts", async () => {
  const created = await request("/upload-confirmed", "POST", [{
    dateiname: "amount-bounds.pdf", bruttoBetrag: 119, nettoBetrag: 100,
    steuerBetrag: 19, freifeld1: "original",
  }]);
  assert.equal(created.status, 200);
  const original = created.body[0];
  const path = `/${original.id}`;
  const keys = ["bruttoBetrag", "nettoBetrag", "steuerBetrag"];
  const snapshot = async () => (await client.query("SELECT * FROM pg_temp.invoices ORDER BY id")).rows;
  const before = await snapshot();
  try {
    const update = mock.method(db, "update");
    try {
      for (const key of keys) {
        for (const value of [-10000000000, 10000000000, -1e100, 1e100,
          -9999999999.999, 9999999999.999, 1.001, -12.345, 19.999, 0.005,
          1e-7, -1e-7, 1e-20, "10000000000", true, {}, []]) {
          const result = await request(path, "PATCH", { [key]: value, freifeld1: "must not change" });
          assert.equal(result.status, 400, `${key}=${JSON.stringify(value)}`);
          assert.ok(result.body.error);
          assert.deepEqual(await snapshot(), before);
        }
        // JSON.stringify would replace Infinity with null; send overflowing JSON directly.
        for (const value of ["1e400", "-1e400"]) {
          const result = await fetch(url + path, {
            method: "PATCH", headers: { "Content-Type": "application/json" },
            body: `{"${key}":${value},"freifeld1":"must not change"}`,
          });
          assert.equal(result.status, 400);
          assert.deepEqual(await snapshot(), before);
        }
      }
      assert.equal(update.mock.callCount(), 0);
    } finally {
      update.mock.restore();
    }
    for (const value of [-9999999999.99, 9999999999.99, -12.34, 0.01, -0.01, 0, null]) {
      const values = Object.fromEntries(keys.map(key => [key, value]));
      const result = await request(path, "PATCH", values);
      assert.equal(result.status, 200, JSON.stringify(values));
      const saved = (await request(path)).body;
      for (const key of keys) {
        assert.equal(result.body[key], value);
        assert.equal(saved[key], value);
      }
      assert.equal(saved.freifeld1, "original");
    }
    // Omitting amounts must not reset previously saved credit notes.
    await request(path, "PATCH", { bruttoBetrag: -119, nettoBetrag: -100, steuerBetrag: -19 });
    assert.equal((await request(path, "PATCH", { freifeld1: "only text" })).status, 200);
    const saved = (await request(path)).body;
    assert.equal(saved.bruttoBetrag, -119);
    assert.equal(saved.nettoBetrag, -100);
    assert.equal(saved.steuerBetrag, -19);
  } finally {
    await request(path, "DELETE");
  }
});

test("bulk field validation rejects the whole request before database access", async () => {
  const created = await request("/upload-confirmed", "POST", [
    { dateiname: "fields-a.pdf", bruttoBetrag: 119, freifeld1: "keep" },
    { dateiname: "fields-b.pdf", bruttoBetrag: 238, freifeld1: "keep" },
  ]);
  assert.equal(created.status, 200);
  const ids = created.body.map((row: any) => row.id);
  const before = (await request()).body;
  const invalidFields: unknown[] = [undefined, null, [], "", 42, true, {}, { steuersatz: null },
    { freifeld1: "changed", unknown: "unsupported" }];
  for (const key of ["rechnungssteller", "buchungskonto1", "buchungskonto2", "buchungstext",
    "freifeld1", "freifeld2", "freifeld3"]) {
    for (const value of [42, true, {}, []]) invalidFields.push({ freifeld1: "changed", [key]: value });
  }
  for (const key of ["steuersatz", "buchungskonto1Betrag", "buchungskonto2Betrag", "lieferantId"]) {
    for (const value of ["19", "", " ", "NaN", "Infinity", true, false, {}, []]) {
      invalidFields.push({ freifeld1: "changed", [key]: value });
    }
    // JSON.stringify maps nonfinite numbers to null; test the actual schema as well.
    for (const value of [NaN, Infinity, -Infinity]) {
      assert.equal(BulkUpdateInvoicesBody.shape.fields.safeParse({ [key]: value }).success, false);
    }
  }
  for (const value of [-100, -1, 100.01, 1e100, 0.001, 19.999, 1e-7]) {
    invalidFields.push({ steuersatz: value, freifeld1: "changed" });
  }
  for (const value of [0, -1, 1.5, 2147483648]) invalidFields.push({ lieferantId: value, freifeld1: "changed" });
  for (const key of ["buchungskonto1Betrag", "buchungskonto2Betrag"]) {
    for (const value of [-1e10, 1e10, 1e100, 0.001, -12.345, 1e-7]) {
      invalidFields.push({ [key]: value, steuersatz: 19 });
    }
  }
  const select = mock.method(db, "select");
  const update = mock.method(db, "update");
  try {
    for (const fields of invalidFields) {
      assert.equal((await request("/bulk-update", "PATCH", { ids, fields })).status, 400,
        JSON.stringify(fields));
    }
    // Legal JSON number syntax can overflow JavaScript's finite number range.
    for (const key of ["steuersatz", "buchungskonto1Betrag", "buchungskonto2Betrag"]) {
      const response = await fetch(url + "/bulk-update", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: `{"ids":${JSON.stringify(ids)},"fields":{"${key}":1e400,"freifeld1":"changed"}}`,
      });
      assert.equal(response.status, 400);
    }
    assert.equal(select.mock.callCount(), 0);
    assert.equal(update.mock.callCount(), 0);
  } finally {
    select.mock.restore();
    update.mock.restore();
  }
  assert.deepEqual((await request()).body, before);

  for (const rate of [0, 0.01, 7, 19, 19.99, 20.5, 100]) {
    const result = await request("/bulk-update", "PATCH", { ids, fields: {
      steuersatz: rate, buchungskonto1Betrag: -9999999999.99,
      buchungskonto2Betrag: 9999999999.99, lieferantId: 2147483647,
      rechnungssteller: "", buchungskonto1: "", buchungskonto2: null,
      buchungstext: "valid", freifeld1: null, freifeld2: "", freifeld3: "valid",
    } });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { updated: 2 });
    const row = (await request(`/${ids[0]}`)).body;
    assert.equal(row.steuersatz, rate);
    assert.equal(row.nettoBetrag, Math.round(119 / (1 + rate / 100) * 100) / 100);
    assert.equal(row.buchungskonto1Betrag, -9999999999.99);
    assert.equal(row.buchungskonto2Betrag, 9999999999.99);
    assert.equal(row.freifeld1, null);
    assert.equal(row.rechnungssteller, "");
  }
  const cleared = await request("/bulk-update", "PATCH", { ids, fields: {
    buchungskonto1Betrag: null, buchungskonto2Betrag: 0, lieferantId: null, steuersatz: null,
  } });
  assert.equal(cleared.status, 200);
  const row = (await request(`/${ids[0]}`)).body;
  assert.equal(row.buchungskonto1Betrag, null);
  assert.equal(row.buchungskonto2Betrag, 0);
  assert.equal(row.lieferantId, null);
  assert.equal(row.steuersatz, 100); // Preserve the existing null-rate no-op semantics.
  await request("/bulk-delete", "POST", { ids });
});

test("preview client turns transport and malformed responses into per-file errors", async () => {
  const originalFetch = globalThis.fetch;
  const files = [new File(["first"], "same.pdf"), new File(["second"], "same.pdf")];
  try {
    for (const response of [
      new Response("unavailable", { status: 503 }),
      Response.json([]),
      Response.json([{ dateiname: "same.pdf" }, { dateiname: "same.pdf" }]),
      new Response("not json"),
    ]) {
      globalThis.fetch = async () => response;
      const result = await extractPreviews(files);
      assert.equal(result.length, 2);
      assert.ok(result.every(p => p.status === "error" && p.error));
    }
    globalThis.fetch = async () => { throw new TypeError("Network unavailable"); };
    assert.ok((await extractPreviews(files)).every(p => p.status === "error"));
    const expected = [
      { dateiname: "same.pdf", status: "success", error: null, bruttoBetrag: 119 },
      { dateiname: "same.pdf", status: "error", error: "Bitte erneut versuchen" },
    ];
    let index = 0;
    globalThis.fetch = async (_url, options) => {
      assert.equal((options?.body as FormData).getAll("files").length, 1);
      return Response.json([expected[index++]]);
    };
    assert.deepEqual(await extractPreviews(files), expected);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("preview route retains success, bounds a hung extractor and permits retry without saving", async () => {
  const before = (await request()).body;
  const result = await upload([
    { content: "%PDF-valid" }, { content: "%PDF-hang" }, { content: "%PDF-valid" },
  ], "/extract-preview");
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.map((p: any) => p.status), ["success", "error", "error"]);
  assert.match(result.body[1].error, /Zeitüberschreitung/);
  assert.equal(ExtractPreviewResponse.safeParse(result.body).success, true);
  const retry = await upload([{ content: "%PDF-valid" }], "/extract-preview");
  assert.equal(retry.body[0].status, "success");
  assert.deepEqual((await request()).body, before);
});

test("preview deadline aborts cooperative work and ignores late results", async () => {
  const deadline = previewDeadline(undefined, 10);
  let finish!: (value: string) => void;
  try {
    const pending = deadline.run(() => new Promise<string>(resolve => { finish = resolve; }));
    await assert.rejects(pending, /Zeitüberschreitung/);
    assert.equal(deadline.signal.aborted, true);
    finish("too late");
    let called = false;
    await assert.rejects(deadline.run(async () => { called = true; }), /Zeitüberschreitung/);
    assert.equal(called, false);
  } finally { deadline.dispose(); }
  const parent = new AbortController();
  const disconnected = previewDeadline(parent.signal);
  try {
    const pending = disconnected.run(() => new Promise(() => {}));
    parent.abort(new Error("Disconnected"));
    await assert.rejects(pending, /Disconnected/);
    assert.equal(disconnected.signal.aborted, true);
  } finally { disconnected.dispose(); }
});

test("client bounds fetch and response-body hangs, keeps successes and retries only the failed file", async () => {
  const originalFetch = globalThis.fetch;
  const files = [new File(["a"], "same.pdf"), new File(["b"], "same.pdf"), new File(["c"], "last.pdf")];
  try {
    for (const hangBody of [false, true]) {
      let index = 0;
      let hungSignal: AbortSignal | undefined;
      globalThis.fetch = async (_url, options) => {
        const current = index++;
        if (current === 1) {
          hungSignal = options?.signal as AbortSignal;
          if (!hangBody) return new Promise(() => {});
          return { ok: true, json: () => new Promise(() => {}) } as Response;
        }
        return Response.json([{ dateiname: files[current].name, status: "success", error: null, bruttoBetrag: current + 1 }]);
      };
      const result = await extractPreviews(files, 10);
      assert.deepEqual(result.map(p => p.status), ["success", "error", "success"]);
      assert.match(result[1].error!, /Zeitüberschreitung/);
      assert.equal(hungSignal?.aborted, true);
      const first = result[0];
      const last = result[2];
      globalThis.fetch = async (_url, options) => {
        assert.deepEqual((options?.body as FormData).getAll("files"), [files[1]]);
        return Response.json([{ dateiname: files[1].name, status: "success", error: null }]);
      };
      [result[1]] = await extractPreviews([files[1]], 10);
      assert.equal(result[0], first);
      assert.equal(result[2], last);
      assert.ok(result.every(p => p.status === "success"));
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("selected PDFs download as one ZIP and invoices without files are listed, not silently dropped", async () => {
  const { invoicesTable } = await import("./store");
  const { unzipSync, strFromU8 } = await import("fflate");
  const rows = await db.insert(invoicesTable).values([
    { dateiname: "same.pdf", dropboxFileId: "/a/same.pdf" },
    { dateiname: "same.pdf", dropboxFileId: "/b/same.pdf" },
    { rechnungssteller: "Miete", rechnungsnummer: "M-1", herkunft: "manual" },
  ]).returning({ id: invoicesTable.id });
  const ids = rows.map(row => row.id);
  const response = await fetch(url + "/pdf-zip", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/zip");
  assert.equal(response.headers.get("x-included-count"), "2");
  assert.equal(response.headers.get("x-missing-count"), "1");
  const entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
  assert.deepEqual(Object.keys(entries).sort(), ["Hinweis_fehlende_Dateien.txt", "same (2).pdf", "same.pdf"]);
  assert.equal(strFromU8(entries["same.pdf"]), "%PDF-reextract-status");
  assert.match(strFromU8(entries["Hinweis_fehlende_Dateien.txt"]), /Miete · M-1/);

  const onlyManual = await request("/pdf-zip", "POST", { ids: [ids[2]] });
  assert.equal(onlyManual.status, 400);
  assert.equal((await request("/pdf-zip", "POST", { ids: [ids[0], 99999999] })).status, 404);
  assert.equal((await request("/pdf-zip", "POST", { ids: "1" })).status, 400);
  assert.equal((await request("/pdf-zip", "POST", { ids: Array.from({ length: 201 }, (_, i) => i + 1) })).status, 400);
});
