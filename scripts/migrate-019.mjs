// Runs db/migrations/019_full_version_snapshots.sql and prints per-version item counts.
//
//   DATABASE_URL=... node scripts/migrate-019.mjs
//
// Set PGSSLMODE=disable for a local database without TLS.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL not set");
  process.exit(1);
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const migrationPath = path.join(scriptDir, "../db/migrations/019_full_version_snapshots.sql");
const migration = fs.readFileSync(migrationPath, "utf8");

const ssl = process.env.PGSSLMODE === "disable" ? false : "require";
// max: 1 — the migration file manages its own BEGIN/COMMIT on a single connection.
const sql = postgres(databaseUrl, { ssl, max: 1, onnotice: () => {} });

try {
  const [{ exists }] = await sql`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'budget_items' AND column_name = 'is_deleted'
    ) AS exists
  `;
  if (!exists) {
    console.log("Migration 019 already applied (budget_items.is_deleted is gone) — nothing to do.");
  } else {
    await sql.unsafe(migration);
    console.log("Migration 019 applied.");
  }

  const totals = await sql`
    SELECT v.id AS version_id, v.version_name,
           COUNT(bi.id)::int AS item_count,
           COALESCE(SUM(bi.quantity * (bi.material_unit_price + bi.fee_unit_price)), 0) AS total_price
    FROM versions v
    LEFT JOIN budget_items bi ON bi.version_id = v.id
    GROUP BY v.id, v.version_name
    ORDER BY v.budget_id, v.id
  `;
  console.log(JSON.stringify(totals, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
} finally {
  await sql.end();
}
