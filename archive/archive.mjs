// Moves old vehicle_positions rows out of Neon and into weekly Parquet files, to stay
// under the free plan's storage limit. See docs/data-archive.md.
//
// Run:  node archive.mjs            export and verify only
//       node archive.mjs --delete   also delete the verified rows from the database
//
// Env:  DATABASE_URL   direct (non-pooled) connection string; VACUUM needs it
//       ARCHIVE_URL    r2://bucket/prefix, or a local directory for testing
//       R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY   for r2:// only
//       RETENTION_DAYS days that must stay in the database (default 90)
//
// Works in whole weeks (Monday 00:00 UTC), oldest first, one transaction per week.
// Safe to re-run after a failure: a week whose file already exists is compared with the
// database rather than overwritten, so a good archive can't be replaced by a bad one.

import { DuckDBInstance } from "@duckdb/node-api";
import pg from "pg";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const MIN_RETENTION_DAYS = 30; // guards against a typo deleting live data

const shouldDelete = process.argv.includes("--delete");

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** Quote a value as a SQL string literal. */
const lit = (value) => `'${String(value).replaceAll("'", "''")}'`;

function weekStart(date) {
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;
  return new Date(midnight - daysSinceMonday * DAY_MS);
}

async function main() {
  const databaseUrl = requireEnv("DATABASE_URL");
  const archiveUrl = requireEnv("ARCHIVE_URL").replace(/\/+$/, "");
  const retentionDays = Number(process.env.RETENTION_DAYS || 90);
  if (!Number.isFinite(retentionDays) || retentionDays < MIN_RETENTION_DAYS) {
    throw new Error(`RETENTION_DAYS must be a number of at least ${MIN_RETENTION_DAYS}`);
  }
  const cutoff = new Date(Date.now() - retentionDays * DAY_MS);

  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  const duck = await (await DuckDBInstance.create(":memory:")).connect();
  const duckRow = async (sql) => (await duck.runAndReadAll(sql)).getRowObjects()[0];

  try {
    await duck.run("INSTALL postgres; LOAD postgres;");
    await duck.run(`ATTACH ${lit(databaseUrl)} AS neon (TYPE postgres, READ_ONLY)`);
    if (archiveUrl.startsWith("r2://")) {
      await duck.run("INSTALL httpfs; LOAD httpfs;");
      await duck.run(`CREATE SECRET (
        TYPE r2,
        ACCOUNT_ID ${lit(requireEnv("R2_ACCOUNT_ID"))},
        KEY_ID ${lit(requireEnv("R2_ACCESS_KEY_ID"))},
        SECRET ${lit(requireEnv("R2_SECRET_ACCESS_KEY"))}
      )`);
    }

    const { rows } = await db.query("SELECT min(feed_timestamp) AS oldest FROM vehicle_positions");
    const oldest = rows[0].oldest;
    console.log(`[archive] oldest row ${oldest?.toISOString() ?? "none"}, keeping everything after ${cutoff.toISOString()}`);

    let deleted = 0;
    if (oldest) {
      for (let start = weekStart(oldest); start.getTime() + WEEK_MS <= cutoff.getTime(); start = new Date(start.getTime() + WEEK_MS)) {
        const end = new Date(start.getTime() + WEEK_MS);
        const expected = await archiveWeek(duck, duckRow, archiveUrl, start, end);
        if (expected && shouldDelete) deleted += await deleteWeek(db, start, end, expected);
      }
    }

    if (deleted > 0) {
      // Makes the freed space reusable by new rows. The second pass is for the indexes:
      // pages emptied by one VACUUM may only become reusable in the next.
      await db.query("VACUUM (ANALYZE) vehicle_positions");
      await db.query("VACUUM vehicle_positions");
    }

    const size = await db.query("SELECT pg_size_pretty(pg_database_size(current_database())) AS size");
    console.log(`[archive] done: ${deleted} row(s) deleted, database size ${size.rows[0].size}`);
    if (!shouldDelete) console.log("[archive] export only - pass --delete to remove archived rows");
  } finally {
    duck.closeSync();
    await db.end();
  }
}

/** Export one week and prove the stored file matches. Returns what the delete should
 *  find, or null when the week has no rows. */
async function archiveWeek(duck, duckRow, archiveUrl, start, end) {
  const name = start.toISOString().slice(0, 10);
  const file = `${archiveUrl}/${name}.parquet`;

  // Copied locally first so the verification below costs no extra Neon egress.
  const source = `SELECT * FROM vehicle_positions
    WHERE feed_timestamp >= ${lit(start.toISOString())} AND feed_timestamp < ${lit(end.toISOString())}`;
  await duck.run(`CREATE OR REPLACE TEMP TABLE week AS SELECT * FROM postgres_query('neon', ${lit(source)})`);

  const expected = await duckRow("SELECT count(*)::VARCHAR AS n, sum(id)::VARCHAR AS id_sum FROM week");
  if (expected.n === "0") return null;

  // The wildcard matters: for a remote path without one, DuckDB's glob() returns the path
  // itself without checking that the object exists.
  const existing = await duckRow(
    `SELECT count(*)::INTEGER AS n FROM glob(${lit(`${archiveUrl}/*.parquet`)}) WHERE file LIKE ${lit(`%/${name}.parquet`)}`,
  );
  if (existing.n === 0) {
    await duck.run(
      `COPY (SELECT * FROM week ORDER BY feed_timestamp, id) TO ${lit(file)} (FORMAT parquet, COMPRESSION zstd)`,
    );
  }

  // Every column of every row, in both directions.
  const diff = await duckRow(`SELECT
    (SELECT count(*) FROM (FROM week EXCEPT ALL FROM read_parquet(${lit(file)})))::VARCHAR AS missing,
    (SELECT count(*) FROM (FROM read_parquet(${lit(file)}) EXCEPT ALL FROM week))::VARCHAR AS extra`);
  if (diff.missing !== "0" || diff.extra !== "0") {
    throw new Error(
      `${name}.parquet does not match the database (${diff.missing} rows missing, ${diff.extra} extra). Nothing deleted for this week.`,
    );
  }

  console.log(`[archive] ${name}: ${expected.n} row(s) ${existing.n ? "already archived" : "exported"}, verified`);
  return expected;
}

/** Delete one verified week, rolling back unless it removes exactly the archived rows. */
async function deleteWeek(db, start, end, expected) {
  await db.query("BEGIN");
  try {
    const { rows } = await db.query(
      `WITH gone AS (
         DELETE FROM vehicle_positions WHERE feed_timestamp >= $1 AND feed_timestamp < $2 RETURNING id
       )
       SELECT count(*)::text AS n, sum(id)::text AS id_sum FROM gone`,
      [start.toISOString(), end.toISOString()],
    );
    if (rows[0].n !== expected.n || rows[0].id_sum !== expected.id_sum) {
      throw new Error(`delete matched ${rows[0].n} rows but ${expected.n} were archived; rolled back`);
    }
    await db.query("COMMIT");
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  }
  console.log(`[archive] ${start.toISOString().slice(0, 10)}: deleted ${expected.n} row(s)`);
  return Number(expected.n);
}

main().catch((err) => {
  console.error("[archive] failed:", err);
  process.exitCode = 1;
});
