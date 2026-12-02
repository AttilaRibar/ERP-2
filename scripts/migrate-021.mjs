// Runs db/migrations/021_feedback.sql (user feedback tables) and prints a short check.
//
//   DATABASE_URL=... node scripts/migrate-021.mjs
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
const migrationPath = path.join(scriptDir, "../db/migrations/021_feedback.sql");
const migration = fs.readFileSync(migrationPath, "utf8");

const ssl = process.env.PGSSLMODE === "disable" ? false : "require";
// max: 1 — the migration file manages its own BEGIN/COMMIT on a single connection.
const sql = postgres(databaseUrl, { ssl, max: 1, onnotice: () => {} });

try {
  await sql.unsafe(migration);
  console.log("Migration 021 applied.");

  const tables = await sql`
    SELECT c.relname, c.relrowsecurity AS rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname IN ('feedback', 'feedback_attachments')
    ORDER BY c.relname
  `;
  console.log(JSON.stringify(tables));
  if (tables.length !== 2 || tables.some((t) => !t.rls)) {
    console.error("feedback tables missing or not protected by RLS");
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
} finally {
  await sql.end();
}
