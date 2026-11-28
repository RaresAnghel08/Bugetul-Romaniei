/**
 * Migration: locks down the visitor counter table.
 *
 * `counters` had RLS disabled, so anyone holding the public anon key could UPDATE, INSERT or
 * DELETE rows directly. After this migration the public can only read it; the only write path is
 * increment_counter() (SECURITY DEFINER), which can only add 1 to an existing key.
 *
 * Run:  node scripts/migrate-counters.mjs            → applies the migration
 *       node scripts/migrate-counters.mjs --dry-run  → applies + checks inside a transaction, then ROLLBACK
 */
import { readFileSync } from "fs";
import pg from "pg";

const DRY_RUN = process.argv.includes("--dry-run");

const env = Object.fromEntries(
  readFileSync(new URL("../.env", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l.includes("=") && !l.startsWith("#"))
    .map((l) => {
      const idx = l.indexOf("=");
      return [l.slice(0, idx).trim(), l.slice(idx + 1).trim()];
    })
);

if (!env.DATABASE_URL) {
  console.error("DATABASE_URL not found in .env");
  process.exit(1);
}

const client = new pg.Client({
  host: "aws-0-eu-west-1.pooler.supabase.com",
  port: 5432,
  user: "postgres.riiljdvgpxqemvevdyit",
  password: env.DATABASE_URL.match(/:([^:@]+)@/)?.[1] ?? "",
  database: "postgres",
  ssl: { rejectUnauthorized: false },
});

const SQL = `
ALTER TABLE counters ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "counters_read" ON counters;
CREATE POLICY "counters_read" ON counters FOR SELECT TO anon, authenticated USING (true);

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON counters FROM anon, authenticated;

-- SECURITY DEFINER functions must pin search_path
CREATE OR REPLACE FUNCTION increment_counter(counter_key text)
RETURNS bigint
LANGUAGE sql SECURITY DEFINER
SET search_path = public
AS $fn$
  UPDATE counters SET count = count + 1 WHERE key = counter_key RETURNING count;
$fn$;

REVOKE ALL ON FUNCTION increment_counter(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION increment_counter(text) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
`;

async function check() {
  const expectDenied = async (label, sql) => {
    await client.query("SAVEPOINT t");
    try {
      await client.query(sql);
      throw new Error(`${label}: expected permission denied`);
    } catch (err) {
      if (!/permission denied/.test(err.message)) throw err;
      console.log(`  ✓ ${label} → ${err.message}`);
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT t");
    }
  };

  await client.query("SET LOCAL ROLE anon");
  await expectDenied("anon update", "UPDATE counters SET count = 0");
  await expectDenied("anon delete", "DELETE FROM counters");
  await expectDenied("anon insert", "INSERT INTO counters (key, count) VALUES ('x', 1)");
  const [{ count: before }] = (await client.query("SELECT count FROM counters WHERE key = 'visitors'")).rows;
  const [{ increment_counter: after }] = (await client.query("SELECT increment_counter('visitors')")).rows;
  if (Number(after) !== Number(before) + 1) throw new Error("increment_counter broken");
  console.log(`  ✓ anon read + increment_counter: ${before} → ${after}`);
  await client.query("RESET ROLE");
}

try {
  await client.connect();
  await client.query("BEGIN");
  await client.query(SQL);
  if (DRY_RUN) {
    await check();
    await client.query("ROLLBACK");
    console.log("Dry run OK — rolled back.");
  } else {
    await client.query("COMMIT");
    console.log("✓ counters locked down.");
  }
} catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  console.error("Migration failed:", err.message);
  process.exit(1);
} finally {
  await client.end();
}
