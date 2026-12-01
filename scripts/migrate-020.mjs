// Runs db/migrations/020_lock_down_data_api.sql and prints what the Data API
// roles can still reach (should be nothing).
//
//   DATABASE_URL=... node scripts/migrate-020.mjs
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
const migrationPath = path.join(scriptDir, "../db/migrations/020_lock_down_data_api.sql");
const migration = fs.readFileSync(migrationPath, "utf8");

const ssl = process.env.PGSSLMODE === "disable" ? false : "require";
const sql = postgres(databaseUrl, { ssl, max: 1, onnotice: () => {} });

try {
  await sql.unsafe(migration);
  console.log("Migration 020 applied.");

  const exposed = await sql`
    SELECT c.relname, c.relkind, c.relrowsecurity AS rls,
           has_table_privilege('anon', c.oid, 'SELECT') AS anon_select,
           has_table_privilege('authenticated', c.oid, 'SELECT') AS authenticated_select
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v')
      AND (
        (c.relkind IN ('r', 'p') AND NOT c.relrowsecurity)
        OR has_table_privilege('anon', c.oid, 'SELECT')
        OR has_table_privilege('authenticated', c.oid, 'SELECT')
      )
  `;
  if (exposed.length > 0) {
    console.error("Still exposed:", JSON.stringify(exposed, null, 2));
    process.exitCode = 1;
  } else {
    console.log("No public table or view is reachable by anon / authenticated.");
  }
} catch (error) {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
} finally {
  await sql.end();
}
