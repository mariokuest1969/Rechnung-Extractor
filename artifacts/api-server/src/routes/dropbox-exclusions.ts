import { Router, type IRouter } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import { db, settingsTable } from "@workspace/db";
import { ListDropboxExclusionsQueryParams, ListDropboxExclusionsResponse, ReleaseDropboxExclusionBody } from "@workspace/api-zod";
import { duplicateExclusionPrefix } from "../lib/invoice-duplicates";

const router: IRouter = Router();

// Stored values are JSON ({ filename }) or the legacy marker "1"; only a string filename counts.
const storedFilename = sql<string | null>`CASE WHEN pg_input_is_valid(${settingsTable.value}, 'jsonb') THEN
  CASE WHEN jsonb_typeof(${settingsTable.value}::jsonb -> 'filename') = 'string'
    THEN ${settingsTable.value}::jsonb ->> 'filename' END END`;

router.get("/settings/dropbox-exclusions", async (req, res): Promise<void> => {
  const query = ListDropboxExclusionsQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: "Ungültige Suche oder Seitenangabe." });
    return;
  }
  const { page, pageSize } = query.data;
  const search = query.data.search?.trim().toLowerCase() ?? "";
  const fileId = sql`substr(${settingsTable.key}, ${duplicateExclusionPrefix.length + 1})`;
  // Literal prefix comparison: underscores in the namespace are not LIKE wildcards.
  const conditions = [sql`left(${settingsTable.key}, ${duplicateExclusionPrefix.length}) = ${duplicateExclusionPrefix}`];
  // strpos keeps user input literal, so % and _ in filenames are not wildcards.
  if (search) conditions.push(sql`(strpos(lower(${fileId}), ${search}) > 0 OR strpos(lower(coalesce(${storedFilename}, '')), ${search}) > 0)`);
  const where = and(...conditions);

  const result = await db.transaction(async tx => {
    const [{ total }] = await tx.select({ total: sql<number>`count(*)::int` }).from(settingsTable).where(where);
    // After a release the last page can become empty; show the new last page instead.
    const lastPage = Math.max(1, Math.ceil(total / pageSize));
    const currentPage = Math.min(page, lastPage);
    const rows = await tx.select({ key: settingsTable.key, filename: storedFilename, updatedAt: settingsTable.updatedAt })
      .from(settingsTable).where(where)
      .orderBy(desc(settingsTable.updatedAt), settingsTable.key)
      .limit(pageSize).offset((currentPage - 1) * pageSize);
    return { total, currentPage, rows };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });

  res.json(ListDropboxExclusionsResponse.parse({
    items: result.rows.map(row => ({
      fileId: row.key.slice(duplicateExclusionPrefix.length),
      filename: row.filename,
      excludedAt: row.updatedAt.toISOString(),
    })),
    total: result.total,
    page: result.currentPage,
    pageSize,
  }));
});

router.post("/settings/dropbox-exclusions/release", async (req, res): Promise<void> => {
  const input = ReleaseDropboxExclusionBody.safeParse(req.body);
  if (!input.success || !input.data.fileId.trim()) {
    res.status(400).json({ error: "Bitte genau eine Dropbox-Datei auswählen." });
    return;
  }
  const removed = await db.transaction(async tx => {
    // Serialize with duplicate cleanup and the sync's final import write.
    await tx.execute(sql`LOCK TABLE invoices IN SHARE ROW EXCLUSIVE MODE`);
    return tx.delete(settingsTable)
      .where(eq(settingsTable.key, duplicateExclusionPrefix + input.data.fileId))
      .returning({ key: settingsTable.key });
  });
  if (!removed.length) {
    res.status(404).json({ error: "Dieser Ausschluss besteht nicht mehr. Bitte die Liste aktualisieren." });
    return;
  }
  res.sendStatus(204);
});

export default router;
