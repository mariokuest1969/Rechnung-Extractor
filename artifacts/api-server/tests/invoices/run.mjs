import { build } from "esbuild";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
const local = path => fileURLToPath(new URL(path, import.meta.url));
const dir = await mkdtemp(fileURLToPath(new URL(".invoice-tests-", root)));

const reextractJobsStub = store => `import { db } from ${JSON.stringify(store)};
  const jobs = new Map();
  export const createReextractJob = async id => { jobs.set(id, { status: "processing" }); };
  export const readReextractJob = async id => jobs.get(id);
  export const commitReextractJob = async (id, commit) => {
    const result = await db.transaction(commit);
    jobs.set(id, { status: "success", ...result });
  };
  export const failReextractJob = async (id, failure) => { jobs.set(id, { status: "error", ...failure }); };`;

// Route tests: one connection with temp tables; the Dropbox poller is fully stubbed.
const routeBoundaries = {
  filter: /\/(pdf-extractor|dropbox-poller|reextract-jobs|settings)$/,
  store: local("store.ts"),
  contents: path => path.endsWith("pdf-extractor")
    ? `export async function extractInvoiceFromPDF(buffer, name, dependencies, signal) {
        if (buffer.toString() === "%PDF-hang") return new Promise(() => {});
        if (!buffer.toString().startsWith("%PDF-")) throw new Error("Invalid PDF");
        return { rechnungssteller: "PDF supplier", bruttoBetrag: 119, nettoBetrag: 100,
          steuerBetrag: 19, steuersatz: 19, positionen: [{ beschreibung: "PDF position", menge: 1 }] };
      }`
    : path.endsWith("reextract-jobs")
    ? reextractJobsStub(local("store.ts"))
    : `export const syncDropbox = async () => {};
       export const cleanupDropbox = async () => {};
       export const downloadDropboxFile = async () => {
         await new Promise(resolve => setTimeout(resolve, 50));
         return Buffer.from("%PDF-reextract-status");
       };
       export const dropboxPost = async () => {};
       export const getDropboxToken = async () => {};
       export const createReextractJob = async () => {};
       export const readReextractJob = async () => {};
       export const commitReextractJob = async () => {};
       export const failReextractJob = async () => {};`,
};

// Concurrency tests: a connection pool on a private schema and the real Dropbox poller.
// Only the extractor (with a test-controlled pause), folder/token settings and logging are replaced;
// Dropbox HTTP calls are intercepted by a strict fetch stub inside the test.
const concurrencyBoundaries = {
  filter: /\/(pdf-extractor|reextract-jobs|settings|logger)$/,
  store: local("concurrency-store.ts"),
  contents: path => path.endsWith("pdf-extractor")
    ? `export async function extractInvoiceFromPDF(buffer, name) {
        await globalThis.__beforeExtract?.(name);
        return { rechnungssteller: "Dropbox " + name, bruttoBetrag: 119, nettoBetrag: 100,
          steuerBetrag: 19, steuersatz: 19, positionen: [] };
      }`
    : path.endsWith("reextract-jobs")
    ? reextractJobsStub(local("concurrency-store.ts"))
    : path.endsWith("logger")
    ? `const noop = () => {};
       export const logger = { info: noop, warn: noop, error: noop, debug: noop, child() { return this; } };`
    : `export const getDropboxFolder = async () => "/test-folder";
       export const getDropboxToken = async () => "test-only-token";`,
};

async function bundle(entry, outfile, boundaries) {
  await build({
    entryPoints: [local(entry)],
    outfile, bundle: true, platform: "node", format: "esm",
    packages: "external",
    alias: {
      "@workspace/invoice-tax": local("../../../../lib/invoice-tax/src/index.ts"),
      "@workspace/db": boundaries.store,
      "@workspace/api-zod": local("../../../../lib/api-zod/src/index.ts"),
    },
    plugins: [{
      name: "invoice-test-boundaries",
      setup(build) {
        // Exercise the actual route deadline without making the suite wait 70 seconds.
        build.onLoad({ filter: /\/preview-deadline\.ts$/ }, async ({ path }) => ({
          contents: (await readFile(path, "utf8")).replace("70_000", "40"),
          loader: "ts",
        }));
        build.onResolve({ filter: /^(pg|drizzle-zod|zod(?:\/.*)?)$/ }, ({ path }) => ({
          path: createRequire(new URL("../../../../lib/db/package.json", import.meta.url)).resolve(path),
          external: true,
        }));
        build.onResolve({ filter: boundaries.filter }, ({ path }) =>
          path.includes("/schema/") ? undefined : ({ path, namespace: "test-boundary" }));
        build.onLoad({ filter: /.*/, namespace: "test-boundary" }, ({ path }) => ({
          resolveDir: fileURLToPath(root),
          contents: boundaries.contents(path),
        }));
      },
    }],
  });
}

try {
  await bundle("routes.test.ts", `${dir}/tests.mjs`, routeBoundaries);
  await bundle("dropbox-concurrency.test.ts", `${dir}/dropbox-concurrency.mjs`, concurrencyBoundaries);
  process.exitCode = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--test", "--test-timeout=60000", `${dir}/tests.mjs`, `${dir}/dropbox-concurrency.mjs`], { stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", code => resolve(code ?? 1));
  });
} finally {
  await rm(dir, { recursive: true, force: true });
}
