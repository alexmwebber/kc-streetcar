# Data archive

Neon's free plan allows 1 GB per project, which is a little over 100 days of positions. The database therefore keeps at least the last 90 days, and older weeks move to Cloudflare R2 as Parquet files.

[archive-db.yml](../.github/workflows/archive-db.yml) runs [archive.mjs](../archive/archive.mjs) every Sunday at 11:00 UTC. For each full week (Monday to Sunday, UTC) that is entirely older than 90 days, it:

1. Exports the week to `vehicle_positions/<monday>.parquet`, with every column.
2. Reads the file back and compares every row with the database.
3. Deletes the week from Neon, rolling back unless exactly the archived rows were removed.

Any failure stops the run before that week is deleted. The next run picks up where it left off.

## Setup

1. In the Cloudflare dashboard, create a private R2 bucket (Standard storage class).
2. Create an R2 API token with **Object Read & Write**, limited to that bucket.
3. In GitHub under Settings > Secrets and variables > Actions, add:

| Name | Kind | Value |
|---|---|---|
| `R2_ACCOUNT_ID` | Secret | Cloudflare account ID |
| `R2_ACCESS_KEY_ID` | Secret | From the token |
| `R2_SECRET_ACCESS_KEY` | Secret | From the token |
| `R2_BUCKET` | Variable | Bucket name |

`NEON_DIRECT_DATABASE_URL` already exists for the backup workflow.

4. Run **Archive Old Positions** from the Actions tab with "delete" unchecked. Confirm the files are in the bucket.
5. Run it again with "delete" checked.
6. Add a repository variable `ARCHIVE_DELETE_ENABLED` set to `true`, so the scheduled runs delete too. Until then they only export.

## What to expect

- **Neon's storage figure will not drop after a delete.** Postgres keeps the freed space and fills it with new rows, so the figure should level off instead of growing.
- **Do not run `VACUUM FULL` to shrink it.** It writes a second copy of the table first, which does not fit under the limit.
- **GitHub disables scheduled workflows in public repositories after 60 days without repository activity.** If that happens, storage starts growing again. Re-enable the workflow from the Actions tab.
- **"does not match the database"** means a file already exists for that week but differs from the table. Work out which is right before removing the file and re-running.

## Reading the archive

With the [DuckDB CLI](https://duckdb.org/docs/installation/), using the same R2 credentials:

```sql
CREATE SECRET (TYPE r2, ACCOUNT_ID '...', KEY_ID '...', SECRET '...');

SELECT date_trunc('month', feed_timestamp) AS month, avg(speed_mps) AS avg_speed_mps
FROM read_parquet('r2://<bucket>/vehicle_positions/*.parquet')
GROUP BY month ORDER BY month;
```
