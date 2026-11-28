/**
 * Migration script: creates the Supabase schema for the "Ce Minister Esti?" game.
 *
 * Run:  node scripts/migrate-joc.mjs            → applies the migration
 *       node scripts/migrate-joc.mjs --dry-run  → applies it inside a transaction, runs a smoke
 *                                                  test, then ROLLBACK (nothing is persisted)
 *
 * Security model (server-authoritative):
 *   The browser never writes a score. A game is a row in `joc_sessions`, advanced only through
 *   SECURITY DEFINER functions exposed as RPC:
 *     joc_start()                 → new session + first pair
 *     joc_guess(session, guess)   → server checks the answer, picks the next pair
 *     joc_submit(session, name)   → saves the score the *server* counted for that session
 *   `anon` has no INSERT/UPDATE rights on the leaderboard/stats tables and no access at all to
 *   sessions or the ministry pool. The score is therefore whatever the server counted, guess by
 *   guess, at a human-plausible pace (min interval between guesses).
 *
 * Re-run this script after updating data/ministere.json so the server-side pool stays in sync.
 */
import { readFileSync } from "fs";
import pg from "pg";

const DRY_RUN = process.argv.includes("--dry-run");

// Load DATABASE_URL from .env
const env = Object.fromEntries(
  readFileSync(new URL("../.env", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l.includes("=") && !l.startsWith("#"))
    .map((l) => {
      const idx = l.indexOf("=");
      return [l.slice(0, idx).trim(), l.slice(idx + 1).trim()];
    })
);

const DATABASE_URL = env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("DATABASE_URL not found in .env");
  process.exit(1);
}

// Same pool the client used to build: ministries with a 2026 budget, not excluded from ranking.
const ministere = JSON.parse(readFileSync(new URL("../data/ministere.json", import.meta.url), "utf8"));
const POOL = ministere.filter((m) => m["2026"] !== null && m["2026"] > 0 && !m.exclude_from_ranking);

// Supabase direct host often doesn't resolve — use the Session pooler instead
const client = new pg.Client({
  host: "aws-0-eu-west-1.pooler.supabase.com",
  port: 5432, // Session pooler — supports DDL
  user: "postgres.riiljdvgpxqemvevdyit",
  password: DATABASE_URL.match(/:([^:@]+)@/)?.[1] ?? "",
  database: "postgres",
  ssl: { rejectUnauthorized: false },
});

/** Highest score accepted at all; far above anything reachable by playing. */
const MAX_SCORE = 1000;

const SQL = `
-- ── Tables ───────────────────────────────────────────────────────────────────

-- Leaderboard: one row per player name, keeps best score
CREATE TABLE IF NOT EXISTS joc_leaderboard (
  id          uuid        DEFAULT gen_random_uuid() PRIMARY KEY,
  name        text        NOT NULL UNIQUE,
  score       integer     NOT NULL CHECK (score >= 0),
  created_at  timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_joc_leaderboard_score ON joc_leaderboard (score DESC);

-- Scores that could only have been written directly through the old open policies
DELETE FROM joc_leaderboard WHERE score > ${MAX_SCORE};
ALTER TABLE joc_leaderboard DROP CONSTRAINT IF EXISTS joc_leaderboard_score_max;
ALTER TABLE joc_leaderboard ADD CONSTRAINT joc_leaderboard_score_max CHECK (score <= ${MAX_SCORE});

-- Stats: single-row counter for total players
CREATE TABLE IF NOT EXISTS joc_stats (
  id             integer  PRIMARY KEY DEFAULT 1,
  total_players  bigint   NOT NULL DEFAULT 0
);
INSERT INTO joc_stats (id, total_players) VALUES (1, 0) ON CONFLICT (id) DO NOTHING;

-- Server-side copy of the ministry pool (seeded below from data/ministere.json)
CREATE TABLE IF NOT EXISTS joc_ministere (
  cod      text    PRIMARY KEY,
  nume     text    NOT NULL,
  valoare  numeric NOT NULL CHECK (valoare > 0)
);

-- One row per game; only reachable through the functions below
CREATE TABLE IF NOT EXISTS joc_sessions (
  id            uuid        DEFAULT gen_random_uuid() PRIMARY KEY,
  left_cod      text        NOT NULL,
  right_cod     text        NOT NULL,
  recent        text[]      NOT NULL DEFAULT '{}',
  score         integer     NOT NULL DEFAULT 0,
  status        text        NOT NULL DEFAULT 'playing' CHECK (status IN ('playing', 'over', 'submitted')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_move_at  timestamptz NOT NULL DEFAULT now(),
  ended_at      timestamptz
);
CREATE INDEX IF NOT EXISTS idx_joc_sessions_created ON joc_sessions (created_at);

-- ── Row Level Security & grants ──────────────────────────────────────────────

ALTER TABLE joc_leaderboard ENABLE ROW LEVEL SECURITY;
ALTER TABLE joc_stats       ENABLE ROW LEVEL SECURITY;
ALTER TABLE joc_ministere   ENABLE ROW LEVEL SECURITY;
ALTER TABLE joc_sessions    ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "lb_read"      ON joc_leaderboard;
DROP POLICY IF EXISTS "lb_insert"    ON joc_leaderboard;
DROP POLICY IF EXISTS "lb_update"    ON joc_leaderboard;
DROP POLICY IF EXISTS "stats_read"   ON joc_stats;
DROP POLICY IF EXISTS "stats_update" ON joc_stats;

-- Public can only READ the leaderboard and the counter. All writes go through the functions.
CREATE POLICY "lb_read"    ON joc_leaderboard FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "stats_read" ON joc_stats       FOR SELECT TO anon, authenticated USING (true);

-- Defense in depth: remove the table-level write privileges too, not just the policies
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON joc_leaderboard FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON joc_stats       FROM anon, authenticated;
REVOKE ALL ON joc_ministere FROM anon, authenticated;
REVOKE ALL ON joc_sessions  FROM anon, authenticated;

-- ── Game logic ───────────────────────────────────────────────────────────────

-- Picks the right-hand ministry. Port of the former client pickRight(): pairs start far apart
-- (easy) and get closer as the score grows. Weighted sampling via Efraimidis–Spirakis keys.
CREATE OR REPLACE FUNCTION joc_pick_right(p_left text, p_score integer, p_recent text[])
RETURNS text
LANGUAGE plpgsql VOLATILE
SET search_path = public
AS $fn$
DECLARE
  lv      float8;
  target  float8;
  n_free  integer;
  picked  text;
BEGIN
  SELECT valoare::float8 INTO lv FROM joc_ministere WHERE cod = p_left;
  target := ln(1.3) + (6.0 / (p_score + 6)) * (ln(300) - ln(1.3));

  SELECT count(*) INTO n_free
  FROM joc_ministere WHERE cod <> p_left AND NOT (cod = ANY (p_recent));

  SELECT m.cod INTO picked
  FROM joc_ministere m
  WHERE m.cod <> p_left
    AND (n_free < 3 OR NOT (m.cod = ANY (p_recent)))
  ORDER BY -ln(1.0 - random()) / greatest(
    exp(-0.5 * power((ln(greatest(lv, m.valoare::float8) / least(lv, m.valoare::float8)) - target) / 1.8, 2)),
    1e-300
  )
  LIMIT 1;

  RETURN picked;
END
$fn$;

CREATE OR REPLACE FUNCTION joc_card(p_cod text, p_with_value boolean)
RETURNS json
LANGUAGE sql STABLE
SET search_path = public
AS $fn$
  SELECT CASE WHEN p_with_value
    THEN json_build_object('cod', cod, 'nume', nume, 'valoare', valoare)
    ELSE json_build_object('cod', cod, 'nume', nume)
  END
  FROM joc_ministere WHERE cod = p_cod
$fn$;

-- Starts a game. The right-hand value is NOT returned: it is revealed by joc_guess.
CREATE OR REPLACE FUNCTION joc_start()
RETURNS json
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public
AS $fn$
DECLARE
  v_left   text;
  v_right  text;
  v_id     uuid;
BEGIN
  DELETE FROM joc_sessions WHERE created_at < now() - interval '1 day';

  SELECT cod INTO v_left FROM joc_ministere ORDER BY random() LIMIT 1;
  IF v_left IS NULL THEN
    RAISE EXCEPTION 'joc_ministere is empty';
  END IF;
  v_right := joc_pick_right(v_left, 0, ARRAY[v_left]);

  INSERT INTO joc_sessions (left_cod, right_cod, recent, last_move_at)
  VALUES (v_left, v_right, ARRAY[v_left], clock_timestamp())
  RETURNING id INTO v_id;

  RETURN json_build_object(
    'session_id', v_id,
    'left',  joc_card(v_left, true),
    'right', joc_card(v_right, false)
  );
END
$fn$;

-- Checks one guess. Rejects guesses faster than a human can make them.
CREATE OR REPLACE FUNCTION joc_guess(p_session uuid, p_guess text)
RETURNS json
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public
AS $fn$
DECLARE
  s        joc_sessions%ROWTYPE;
  lv       numeric;
  rv       numeric;
  correct  boolean;
  v_recent text[];
  n        integer;
  v_left   text;
  v_right  text;
BEGIN
  IF p_guess IS NULL OR p_guess NOT IN ('higher', 'lower') THEN
    RAISE EXCEPTION 'invalid_guess' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO s FROM joc_sessions WHERE id = p_session FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'session_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF s.status <> 'playing' THEN
    RAISE EXCEPTION 'session_over' USING ERRCODE = '22023';
  END IF;
  IF clock_timestamp() - s.last_move_at < interval '700 milliseconds' THEN
    RAISE EXCEPTION 'too_fast' USING ERRCODE = '22023';
  END IF;

  SELECT valoare INTO lv FROM joc_ministere WHERE cod = s.left_cod;
  SELECT valoare INTO rv FROM joc_ministere WHERE cod = s.right_cod;

  -- Abandoned games expire: the score stands, but the game cannot be continued
  IF clock_timestamp() - s.last_move_at > interval '15 minutes' THEN
    correct := false;
  ELSE
    correct := CASE WHEN p_guess = 'higher' THEN rv >= lv ELSE rv <= lv END;
  END IF;

  IF NOT correct THEN
    UPDATE joc_sessions
    SET status = 'over', ended_at = clock_timestamp(), last_move_at = clock_timestamp()
    WHERE id = s.id;
    UPDATE joc_stats SET total_players = total_players + 1 WHERE id = 1;

    RETURN json_build_object('correct', false, 'score', s.score, 'right_value', rv);
  END IF;

  v_recent := s.recent || s.left_cod;
  n := array_length(v_recent, 1);
  v_recent := v_recent[greatest(n - 3, 1):n];
  v_left := s.right_cod;
  v_right := joc_pick_right(v_left, s.score + 1, v_recent);

  UPDATE joc_sessions
  SET score = s.score + 1, left_cod = v_left, right_cod = v_right, recent = v_recent,
      last_move_at = clock_timestamp()
  WHERE id = s.id;

  RETURN json_build_object(
    'correct', true,
    'score', s.score + 1,
    'right_value', rv,
    'left',  joc_card(v_left, true),
    'right', joc_card(v_right, false)
  );
END
$fn$;

-- Saves the score the server counted for a finished session. One submission per session.
-- Returns 'inserted' | 'updated' | 'skipped'.
CREATE OR REPLACE FUNCTION joc_submit(p_session uuid, p_name text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public
AS $fn$
DECLARE
  s         joc_sessions%ROWTYPE;
  v_name    text := btrim(p_name);
  existing  integer;
  better    integer;
BEGIN
  IF v_name IS NULL OR char_length(v_name) NOT BETWEEN 1 AND 30 THEN
    RAISE EXCEPTION 'invalid_name' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO s FROM joc_sessions WHERE id = p_session FOR UPDATE;
  IF NOT FOUND OR s.status <> 'over' OR s.ended_at < clock_timestamp() - interval '1 hour' THEN
    RAISE EXCEPTION 'session_not_submittable' USING ERRCODE = '22023';
  END IF;

  UPDATE joc_sessions SET status = 'submitted' WHERE id = s.id;

  IF s.score <= 0 THEN
    RETURN 'skipped';
  END IF;

  SELECT score INTO existing FROM joc_leaderboard WHERE name = v_name FOR UPDATE;
  IF FOUND THEN
    IF s.score > existing THEN
      UPDATE joc_leaderboard SET score = s.score, created_at = now() WHERE name = v_name;
      RETURN 'updated';
    END IF;
    RETURN 'skipped';
  END IF;

  SELECT count(*) INTO better FROM joc_leaderboard WHERE score > s.score;
  IF better >= 10 THEN
    RETURN 'skipped';
  END IF;

  INSERT INTO joc_leaderboard (name, score) VALUES (v_name, s.score)
  ON CONFLICT (name) DO UPDATE SET score = EXCLUDED.score, created_at = now()
  WHERE joc_leaderboard.score < EXCLUDED.score;
  RETURN 'inserted';
END
$fn$;

-- Only the three entry points are callable from the browser
REVOKE ALL ON FUNCTION joc_pick_right(text, integer, text[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION joc_card(text, boolean)               FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION joc_start()                           FROM PUBLIC;
REVOKE ALL ON FUNCTION joc_guess(uuid, text)                 FROM PUBLIC;
REVOKE ALL ON FUNCTION joc_submit(uuid, text)                FROM PUBLIC;
GRANT EXECUTE ON FUNCTION joc_start()            TO anon, authenticated;
GRANT EXECUTE ON FUNCTION joc_guess(uuid, text)  TO anon, authenticated;
GRANT EXECUTE ON FUNCTION joc_submit(uuid, text) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
`;

async function seedPool() {
  await client.query("DELETE FROM joc_ministere WHERE NOT (cod = ANY ($1::text[]))", [
    POOL.map((m) => m.cod),
  ]);
  await client.query(
    `INSERT INTO joc_ministere (cod, nume, valoare)
     SELECT * FROM unnest($1::text[], $2::text[], $3::numeric[])
     ON CONFLICT (cod) DO UPDATE SET nume = EXCLUDED.nume, valoare = EXCLUDED.valoare`,
    [POOL.map((m) => m.cod), POOL.map((m) => m.nume), POOL.map((m) => m["2026"])]
  );
}

/** Plays a game as `anon` and checks every protection. Only used with --dry-run. */
async function smokeTest() {
  const q = async (sql, params) => (await client.query(sql, params)).rows;
  const expectError = async (label, sql, params, pattern) => {
    await client.query("SAVEPOINT t");
    try {
      await client.query(sql, params);
      throw new Error(`${label}: expected an error, got success`);
    } catch (err) {
      if (err.message.startsWith(label)) throw err;
      if (pattern && !pattern.test(err.message)) throw new Error(`${label}: unexpected error ${err.message}`);
      console.log(`  ✓ ${label} → ${err.message}`);
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT t");
    }
  };
  // Within one transaction now() is frozen; age the session so the pace check passes.
  const age = (id) => q("UPDATE joc_sessions SET last_move_at = last_move_at - interval '2 seconds' WHERE id = $1", [id]);

  await client.query("SET LOCAL ROLE anon");

  await expectError("anon direct insert", "INSERT INTO joc_leaderboard (name, score) VALUES ('x', 5)", [], /permission denied/);
  await expectError("anon direct update", "UPDATE joc_leaderboard SET score = 999", [], /permission denied/);
  await expectError("anon stats update", "UPDATE joc_stats SET total_players = 0", [], /permission denied/);
  await expectError("anon read sessions", "SELECT * FROM joc_sessions", [], /permission denied/);
  await expectError("anon call internal fn", "SELECT joc_pick_right('1', 0, '{}')", [], /permission denied/);

  const [{ joc_start: start }] = await q("SELECT joc_start()");
  if (start.right.valoare !== undefined) throw new Error("joc_start leaks the right-hand value");
  console.log("  ✓ joc_start →", start.left.nume, "vs", start.right.nume);

  await expectError("too fast", "SELECT joc_guess($1, 'higher')", [start.session_id], /too_fast/);

  // Play correctly a few rounds using the reference data, then lose on purpose
  const value = Object.fromEntries(POOL.map((m) => [m.cod, m["2026"]]));
  let left = start.left;
  let right = start.right;
  for (let i = 0; i < 5; i++) {
    await client.query("RESET ROLE");
    await age(start.session_id);
    await client.query("SET LOCAL ROLE anon");
    const guess = value[right.cod] >= value[left.cod] ? "higher" : "lower";
    const [{ joc_guess: r }] = await q("SELECT joc_guess($1, $2)", [start.session_id, guess]);
    if (!r.correct || r.score !== i + 1) throw new Error(`round ${i}: ${JSON.stringify(r)}`);
    left = r.left;
    right = r.right;
  }
  console.log("  ✓ 5 correct guesses counted by the server");

  await client.query("RESET ROLE");
  await age(start.session_id);
  const [{ total_players: before }] = await q("SELECT total_players FROM joc_stats WHERE id = 1");
  await client.query("SET LOCAL ROLE anon");
  const wrong = value[right.cod] >= value[left.cod] ? "lower" : "higher";
  // Equal values count as correct either way; pick a guaranteed-wrong one if possible
  const [{ joc_guess: lost }] = await q("SELECT joc_guess($1, $2)", [start.session_id, wrong]);
  if (lost.correct) throw new Error("expected a wrong guess (equal budgets?) — rerun the dry run");
  console.log("  ✓ wrong guess ends the game, final score", lost.score);

  await expectError("guess after game over", "SELECT joc_guess($1, 'higher')", [start.session_id], /session_over/);
  await expectError("invalid name", "SELECT joc_submit($1, '   ')", [start.session_id], /invalid_name/);

  const name = `__dry_run_${Date.now()}`;
  const [{ joc_submit: res }] = await q("SELECT joc_submit($1, $2)", [start.session_id, name]);
  console.log("  ✓ joc_submit →", res);
  await expectError("double submit", "SELECT joc_submit($1, $2)", [start.session_id, name], /session_not_submittable/);
  await expectError("submit unknown session", "SELECT joc_submit(gen_random_uuid(), 'x')", [], /session_not_submittable/);

  await client.query("RESET ROLE");
  const [{ total_players: after }] = await q("SELECT total_players FROM joc_stats WHERE id = 1");
  if (Number(after) !== Number(before) + 1) throw new Error("total_players not incremented");
  console.log("  ✓ total_players incremented server-side");

  const top = await q("SELECT name, score FROM joc_leaderboard ORDER BY score DESC LIMIT 3");
  console.log("  top 3 after migration:", top);
}

try {
  console.log("Connecting to Supabase...");
  await client.connect();
  console.log(`Connected. Running migration${DRY_RUN ? " (dry run)" : ""}...`);
  await client.query("BEGIN");
  await client.query(SQL);
  await seedPool();
  console.log(`✓ schema applied, ${POOL.length} ministries seeded`);

  if (DRY_RUN) {
    await smokeTest();
    await client.query("ROLLBACK");
    console.log("Dry run OK — rolled back, nothing was persisted.");
  } else {
    await client.query("COMMIT");
    const { rows } = await client.query("SELECT total_players FROM joc_stats WHERE id = 1");
    console.log("✓ total_players:", rows[0]?.total_players ?? 0);
    console.log("Migration complete.");
  }
} catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  console.error("Migration failed:", err.message);
  process.exit(1);
} finally {
  await client.end();
}
