import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
export { invoicesTable } from "../../../../lib/db/src/schema/invoices";
export { settingsTable } from "../../../../lib/db/src/schema/settings";

// Parallel transactions need several connections, so temp tables (one session only) cannot be used.
// Every connection is pinned to a private, throwaway schema; real invoices and settings are never touched.
export const schema = `invoice_concurrency_${process.pid}_${Date.now()}`;
const connectionString = process.env.DATABASE_URL;
const setup = new pg.Client({ connectionString });
await setup.connect();
try {
  await setup.query(`CREATE SCHEMA ${schema}`);
  await setup.query(`CREATE TABLE ${schema}.invoices (LIKE public.invoices INCLUDING ALL)`);
  await setup.query(`CREATE TABLE ${schema}.settings (LIKE public.settings INCLUDING ALL)`);
  await setup.query(`CREATE SEQUENCE ${schema}.invoice_test_ids`);
  await setup.query(`ALTER TABLE ${schema}.invoices ALTER COLUMN id SET DEFAULT nextval('${schema}.invoice_test_ids')`);
} finally {
  await setup.end();
}

export const pool = new pg.Pool({ connectionString, max: 8, options: `-c search_path=${schema}` });
export const db = drizzle(pool);

export async function dropSchema(): Promise<void> {
  await pool.end();
  const cleanup = new pg.Client({ connectionString });
  await cleanup.connect();
  try { await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await cleanup.end(); }
}
