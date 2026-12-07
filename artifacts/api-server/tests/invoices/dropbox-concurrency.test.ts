import assert from "node:assert/strict";
import { test, after, afterEach } from "node:test";
import { once } from "node:events";
import express from "express";
import router from "../../src/routes/invoices";
import exclusionsRouter from "../../src/routes/dropbox-exclusions";
import { syncDropbox } from "../../src/lib/dropbox-poller";
import { duplicateExclusionPrefix } from "../../src/lib/invoice-duplicates";
import { pool, schema, dropSchema } from "./concurrency-store";

// ── Strict Dropbox stub: only list_folder and download are answered, nothing leaves the process ──
const realFetch = globalThis.fetch;
let dropboxFiles: { id: string; name: string }[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const target = String(input instanceof Request ? input.url : input);
  if (target.startsWith("http://127.0.0.1:")) return realFetch(input, init);
  if (target === "https://api.dropboxapi.com/2/files/list_folder") {
    return Response.json({
      entries: dropboxFiles.map(file => ({ ".tag": "file", id: file.id, name: file.name,
        path_lower: `/test-folder/${file.name}`, path_display: `/test-folder/${file.name}` })),
      has_more: false, cursor: "",
    });
  }
  if (target === "https://content.dropboxapi.com/2/files/download") {
    const { path } = JSON.parse(new Headers(init?.headers).get("Dropbox-API-Arg") ?? "{}");
    return new Response(`%PDF-${path}`);
  }
  throw new Error(`Unexpected external request in test: ${target}`);
}) as typeof fetch;

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.log = { error() {} } as any; next(); });
app.use(router);
app.use(exclusionsRouter);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

// The test-held advisory lock lets a trigger pause a route or the sync *inside* its locked transaction.
const holdKey = [4848, process.pid % 2147483647] as const;
await pool.query(`CREATE FUNCTION ${schema}.hold_for_test() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN PERFORM pg_advisory_xact_lock(${holdKey[0]}, ${holdKey[1]}); RETURN COALESCE(NEW, OLD); END $$`);

after(async () => {
  globalThis.fetch = realFetch;
  server.close();
  await dropSchema();
});
// Failed assertions must not leave a paused transaction or extraction behind for the next test.
const pendingCleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of pendingCleanups.splice(0)) await cleanup();
  delete (globalThis as any).__beforeExtract;
  await syncDropbox().catch(() => {}); // joins a sync a failed test left running
  dropboxFiles = [];
  await pool.query("DROP TRIGGER IF EXISTS hold_delete ON invoices");
  await pool.query("DROP TRIGGER IF EXISTS hold_insert ON invoices");
  await pool.query("DELETE FROM invoices");
  await pool.query("DELETE FROM settings");
});

async function post(path: string, body: unknown) {
  const response = await realFetch(base + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
}
const release = (fileId: string) => post("/settings/dropbox-exclusions/release", { fileId });

async function excludeFiles(...ids: string[]) {
  for (const id of ids) {
    await pool.query("INSERT INTO settings (key,value) VALUES ($1,$2)",
      [duplicateExclusionPrefix + id, JSON.stringify({ filename: `${id}.pdf` })]);
  }
}
async function excludedIds() {
  const { rows } = await pool.query("SELECT key FROM settings WHERE key LIKE 'dropbox\\_duplicate\\_excluded:%' ORDER BY key");
  return rows.map(row => row.key.slice(duplicateExclusionPrefix.length));
}
async function importedIds() {
  const { rows } = await pool.query("SELECT dropbox_file_id FROM invoices ORDER BY dropbox_file_id");
  return rows.map(row => row.dropbox_file_id);
}

/** Waits until PostgreSQL reports exactly `count` sessions blocked on the given lock kind. */
async function waitForBlocked(kind: "table" | "advisory", count: number) {
  const where = kind === "table"
    ? `locktype = 'relation' AND relation = '${schema}.invoices'::regclass`
    : `locktype = 'advisory' AND classid = ${holdKey[0]} AND objid = ${holdKey[1]}`;
  for (let attempt = 0; attempt < 250; attempt++) {
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM pg_locks WHERE ${where} AND NOT granted`);
    if (rows[0].n === count) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`Expected ${count} session(s) waiting for the ${kind} lock`);
}
function track<T>(promise: Promise<T>) {
  const state = { settled: false, promise };
  promise.finally(() => { state.settled = true; }).catch(() => {});
  return state;
}
/** Holds the test lock in an open transaction; returns an idempotent release. */
async function holdAdvisoryLock(): Promise<() => Promise<void>> {
  const holder = await pool.connect();
  await holder.query("BEGIN");
  await holder.query("SELECT pg_advisory_xact_lock($1, $2)", holdKey);
  let released = false;
  const releaseHold = async () => {
    if (released) return;
    released = true;
    try { await holder.query("COMMIT"); } finally { holder.release(); }
  };
  pendingCleanups.push(releaseHold);
  return releaseHold;
}
function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  pendingCleanups.push(() => open());
  return { open, opened };
}

test("a release waits for an in-flight duplicate cleanup and keeps unrelated exclusions", async () => {
  await pool.query(`INSERT INTO invoices (rechnungssteller,rechnungsnummer,datum,brutto_betrag,waehrung,dateiname,dropbox_file_id)
    VALUES ('Lock test','LOCK-1','2026-03-01',119,'EUR','keep.pdf','dup-keep'),
           ('Lock test','LOCK-1','2026-03-01',119,'EUR','remove.pdf','dup-remove')`);
  const { rows } = await pool.query("SELECT id FROM invoices WHERE dropbox_file_id='dup-remove'");
  await excludeFiles("other-released", "other-kept");
  await pool.query("CREATE TRIGGER hold_delete BEFORE DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION hold_for_test()");

  const releaseHold = await holdAdvisoryLock();
  // The cleanup takes the table lock, writes its exclusion and then pauses at the DELETE.
  const cleanup = track(post("/invoice-duplicates/delete", { ids: [rows[0].id] }));
  await waitForBlocked("advisory", 1);
  const releaseOther = track(release("other-released"));
  const releaseInFlight = track(release("dup-remove"));
  await waitForBlocked("table", 2);
  assert.equal(releaseOther.settled, false);
  assert.equal(releaseInFlight.settled, false);
  // Readers are not blocked, and the uncommitted cleanup exclusion is not yet visible.
  assert.deepEqual(await excludedIds(), ["other-kept", "other-released"]);

  await releaseHold();
  const cleaned = await cleanup.promise;
  assert.equal(cleaned.status, 200, JSON.stringify(cleaned.body));
  assert.equal(cleaned.body.deleted, 1);
  assert.equal((await releaseOther.promise).status, 204);
  // Only serialisation explains a 204 here: the release saw the exclusion committed by the cleanup.
  assert.equal((await releaseInFlight.promise).status, 204);
  assert.deepEqual(await excludedIds(), ["other-kept"]);
  assert.deepEqual(await importedIds(), ["dup-keep"]);
});

test("a file released after the batch was chosen is skipped by the running sync and imported by the next one", async () => {
  dropboxFiles = ["new", "released-early", "kept", "released-late"].map(id => ({ id, name: `${id}.pdf` }));
  await excludeFiles("released-early", "kept", "released-late");
  const extraction = gate(), resume = gate();
  (globalThis as any).__beforeExtract = async (name: string) => {
    if (name !== "new.pdf") return;
    extraction.open();
    await resume.opened;
  };

  const sync = track(syncDropbox());
  await extraction.opened; // The batch (only "new") is fixed and the PDF is being read.
  // No lock is held while the PDF is read, so a release completes immediately.
  assert.equal((await release("released-early")).status, 204);
  assert.equal(sync.settled, false);

  // Pause the sync inside its final import transaction, which holds the table lock.
  await pool.query("CREATE TRIGGER hold_insert BEFORE INSERT ON invoices FOR EACH ROW EXECUTE FUNCTION hold_for_test()");
  const releaseHold = await holdAdvisoryLock();
  resume.open();
  await waitForBlocked("advisory", 1);
  const lateRelease = track(release("released-late"));
  await waitForBlocked("table", 1);
  assert.equal(lateRelease.settled, false);
  await releaseHold();

  const first = await sync.promise;
  assert.deepEqual({ imported: first.imported, skipped: first.skipped, errors: first.errors, remaining: first.remaining },
    { imported: 1, skipped: 3, errors: 0, remaining: 0 });
  assert.equal((await lateRelease.promise).status, 204);
  assert.deepEqual(await importedIds(), ["new"]);
  assert.deepEqual(await excludedIds(), ["kept"]);

  delete (globalThis as any).__beforeExtract;
  await pool.query("DROP TRIGGER hold_insert ON invoices");
  const second = await syncDropbox();
  assert.deepEqual({ imported: second.imported, skipped: second.skipped, errors: second.errors },
    { imported: 2, skipped: 2, errors: 0 });
  assert.deepEqual(await importedIds(), ["new", "released-early", "released-late"]);
  assert.deepEqual(await excludedIds(), ["kept"]);
});

test("duplicate cleanup during a running PDF extraction stays effective for this and later syncs", async () => {
  dropboxFiles = ["copy-a", "copy-b", "pending", "late-excluded"].map(id => ({ id, name: `${id}.pdf` }));
  await pool.query(`INSERT INTO invoices (rechnungssteller,rechnungsnummer,datum,brutto_betrag,waehrung,dateiname,dropbox_file_id)
    VALUES ('Sync test','SYNC-1','2026-03-02',119,'EUR','copy-a.pdf','copy-a'),
           ('Sync test','SYNC-1','2026-03-02',119,'EUR','copy-b.pdf','copy-b')`);
  await excludeFiles("unrelated");
  const extraction = gate(), resume = gate();
  (globalThis as any).__beforeExtract = async (name: string) => {
    if (name !== "late-excluded.pdf") return;
    extraction.open();
    await resume.opened;
  };

  const sync = track(syncDropbox());
  await extraction.opened; // "pending" is already imported; "late-excluded" is being read.
  assert.deepEqual(await importedIds(), ["copy-a", "copy-b", "pending"]);
  // Cleanup does not wait for the extraction, and its exclusion is committed before the import writes.
  const { rows } = await pool.query("SELECT id FROM invoices WHERE dropbox_file_id='copy-b'");
  const cleaned = await post("/invoice-duplicates/delete", { ids: [rows[0].id] });
  assert.equal(cleaned.status, 200, JSON.stringify(cleaned.body));
  // Another transaction excludes a file whose extraction is already running: its final write must honour it.
  await excludeFiles("late-excluded");
  assert.equal(sync.settled, false);
  resume.open();

  const first = await sync.promise;
  assert.deepEqual({ imported: first.imported, skipped: first.skipped, errors: first.errors },
    { imported: 1, skipped: 3, errors: 0 });
  assert.deepEqual(await importedIds(), ["copy-a", "pending"]);

  delete (globalThis as any).__beforeExtract;
  const second = await syncDropbox();
  assert.deepEqual({ imported: second.imported, skipped: second.skipped, errors: second.errors },
    { imported: 0, skipped: 4, errors: 0 });
  assert.deepEqual(await importedIds(), ["copy-a", "pending"]);
  assert.deepEqual(await excludedIds(), ["copy-b", "late-excluded", "unrelated"]);
});
