import { pool } from "../db/pool.js";
import { CANONICAL_PATH, ROUTE_STOPS, sliceByChainage, type RouteStop } from "../lib/routeGeometry.js";

// Average occupancy per stop-to-stop segment, split by direction - the data behind
// the occupancy view of the analysis page.
//
// Occupancy is NOT aggregated like speed (per-fix, per distance bin), because the
// thing it measures behaves differently:
//
// 1. IT ONLY CHANGES AT STOPS. Riders can only board or alight at a stop, and the
//    feed agrees: measured on production (30 days, all periods), ~94% of changes
//    land while the car is at a stop or on the first fix after it leaves, ~5% one
//    poll (~30 s) later, and ~0.6% later than that. So the honest unit is "this
//    trip's load between stop A and stop B" - one value per trip per segment.
//
// 2. PER-FIX AVERAGING ADDS NOISE THAT LOOKS LIKE SIGNAL. Averaging every fix in a
//    distance bin weights each trip by how long it spent in that bin, and a 15 s
//    poll leaves a given trip in only some of the bins between two stops. Adjacent
//    bins end up averaging different mixes of trips, so the load appears to move
//    between stops when it can't. Here each trip counts once per segment.
//
// 3. THE COUNT IS PUBLISHED LATE. Most updates arrive as the car departs, not while
//    it dwells - so a fix taken AT a stop usually still shows the load from before
//    it. Each segment's reading is therefore the LAST fix before the car reaches the
//    next stop (outside NEXT_STOP_ZONE_M of it): late enough that the departure's
//    update has landed, early enough not to pick up the next stop's boardings.
//
// Trip instances use the same rule as the run-time histogram (see
// runTimeRepository): trip_ids repeat daily, so a new instance starts on a trip or
// direction change, or a feed gap over INSTANCE_BREAK_GAP.

/** Stops only one direction serves: the one-way River Market loop (northbound via
 *  Grand/Walnut, southbound via 3rd/Delaware). Every other stop is served both
 *  ways. Taken from the feed's STOPPED_AT stop_ids per direction_id. */
const ONE_WAY_STOP_IDS: Record<string, 0 | 1> = {
  "1599": 0, // River Market (Grand Ave)
  "1615": 0, // City Market (5th & Walnut St)
  "1600": 1, // River Market (3rd St)
  "1601": 1, // Delaware (4th & Delaware)
};

/** Which polyline each direction follows through the loop. Outside the loop the two
 *  coincide (see routeGeometry), so this only matters there. */
const DIRECTION_PATH: Record<number, number> = { 0: 0, 1: 1 };

/** How close to the next stop a fix may be and still count as "between stops".
 *  Cars stop at platforms up to ~50 m either side of a stop's mapped point (near-
 *  and far-side platforms), plus GPS error, so anything nearer than this may be the
 *  car already dwelling at the next stop - with that stop's boardings mixed in. The
 *  shortest segment on the line is ~230 m, so this never empties one by design. */
const NEXT_STOP_ZONE_M = 75;

/** Same as the run-time histogram. */
const INSTANCE_BREAK_GAP = "5 minutes";

/** Window padding, so a traversal that straddles a window edge is still judged on
 *  its real last fix (and then kept or dropped by that fix's time). */
const PAD = "15 minutes";

/** Same threshold as the speed analysis and the live map's snapping. */
const MAX_OFFSET_M = 120;

/** Stops a direction serves, in north-to-south order along that direction's path. */
function servedStops(direction: number): RouteStop[] {
  const path = DIRECTION_PATH[direction];
  return ROUTE_STOPS.filter((stop) =>
    stop.stopIds.every((id) => ONE_WAY_STOP_IDS[id] === undefined || ONE_WAY_STOP_IDS[id] === direction),
  ).sort((a, b) => a.chainageByPathM[path] - b.chainageByPathM[path]);
}

const SERVED: Record<number, RouteStop[]> = { 0: servedStops(0), 1: servedStops(1) };

/**
 * Stop chainages for one direction, measured along one path - the thresholds that
 * width_bucket() turns a fix's chainage into a segment number with. A fix matched to
 * either path then lands in the same segment numbering.
 */
function thresholds(direction: number, path: number): number[] {
  const values = SERVED[direction].map((stop) => stop.chainageByPathM[path]);
  // width_bucket needs ascending thresholds, and the segment numbering has to mean
  // the same stop pair on both paths. Both hold for the real geometry; fail loudly
  // at startup if a route data change ever breaks that, rather than mislabelling.
  for (let i = 1; i < values.length; i++) {
    if (values[i] <= values[i - 1]) {
      throw new Error(`Stop order differs on path ${path} for direction ${direction} near ${SERVED[direction][i].name}`);
    }
  }
  return values;
}

const THRESHOLDS = {
  d0p0: thresholds(0, 0),
  d0p1: thresholds(0, 1),
  d1p0: thresholds(1, 0),
  d1p1: thresholds(1, 1),
};

const SQL = `
WITH raw AS MATERIALIZED (
  SELECT DISTINCT ON (vehicle_id, feed_timestamp)
         vehicle_id, feed_timestamp, trip_id, direction_id, occupancy_percentage,
         dist_along_route_m::float8 AS dist, route_offset_m, route_path_idx
    FROM vehicle_positions
   WHERE feed_timestamp >= $1::timestamptz - interval '${PAD}'
     AND feed_timestamp <  $2::timestamptz + interval '${PAD}'
     AND direction_id IN (0, 1)
   ORDER BY vehicle_id, feed_timestamp, id
),
marked AS (
  SELECT *, CASE
      WHEN lag(feed_timestamp) OVER v IS NULL                                            THEN 1
      WHEN trip_id      IS DISTINCT FROM lag(trip_id) OVER v                             THEN 1
      WHEN direction_id IS DISTINCT FROM lag(direction_id) OVER v                        THEN 1
      WHEN feed_timestamp - lag(feed_timestamp) OVER v > interval '${INSTANCE_BREAK_GAP}' THEN 1
      ELSE 0 END AS instance_start
    FROM raw
  WINDOW v AS (PARTITION BY vehicle_id ORDER BY feed_timestamp)
),
instances AS (
  SELECT *, sum(instance_start) OVER (PARTITION BY vehicle_id ORDER BY feed_timestamp
                                      ROWS UNBOUNDED PRECEDING) AS instance_id
    FROM marked
),
located AS (
  SELECT vehicle_id, instance_id, direction_id, feed_timestamp, occupancy_percentage, dist,
         CASE direction_id
           WHEN 0 THEN CASE route_path_idx WHEN 0 THEN $3::float8[] ELSE $4::float8[] END
           ELSE        CASE route_path_idx WHEN 0 THEN $5::float8[] ELSE $6::float8[] END
         END AS stops
    FROM instances
   WHERE occupancy_percentage IS NOT NULL
     AND dist IS NOT NULL
     AND route_offset_m <= ${MAX_OFFSET_M}
     AND route_path_idx IN (0, 1)
),
segmented AS (
  -- Segment i lies between stops[i] and stops[i+1] (1-based, north to south).
  -- 0 and cardinality(stops) are beyond the terminals and drop out below.
  SELECT *, width_bucket(dist, stops) AS segment FROM located
),
candidates AS (
  SELECT vehicle_id, instance_id, direction_id, segment, feed_timestamp, occupancy_percentage
    FROM segmented
   WHERE segment BETWEEN 1 AND cardinality(stops) - 1
     -- Not yet at the NEXT stop: toward UMKC (1) runs north to south, so its next
     -- stop is the segment's south end; toward Riverfront (0) the north end.
     AND CASE direction_id WHEN 1 THEN stops[segment + 1] - dist
                           ELSE        dist - stops[segment] END > ${NEXT_STOP_ZONE_M}
),
readings AS (
  -- One reading per trip per segment: its last fix before the next stop.
  SELECT DISTINCT ON (vehicle_id, instance_id, segment)
         direction_id, segment, feed_timestamp, occupancy_percentage
    FROM candidates
   ORDER BY vehicle_id, instance_id, segment, feed_timestamp DESC
),
kept AS (
  SELECT * FROM readings
   -- Filters apply to the reading's time, after the reading is chosen.
   WHERE feed_timestamp >= $1::timestamptz
     AND feed_timestamp <  $2::timestamptz
     AND ($7::smallint IS NULL OR direction_id = $7::smallint)
     AND ($8::time IS NULL OR
          CASE WHEN $8::time <= $9::time
               THEN (feed_timestamp AT TIME ZONE 'America/Chicago')::time >= $8::time
                AND (feed_timestamp AT TIME ZONE 'America/Chicago')::time <  $9::time
               ELSE (feed_timestamp AT TIME ZONE 'America/Chicago')::time >= $8::time
                 OR (feed_timestamp AT TIME ZONE 'America/Chicago')::time <  $9::time
          END)
)
SELECT direction_id AS direction,
       segment,
       count(*)::int                                                     AS n,
       avg(occupancy_percentage)                                         AS mean_occupancy,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY occupancy_percentage) AS median_occupancy
  FROM kept
 GROUP BY direction_id, segment
HAVING count(*) >= $10::int
 ORDER BY direction_id, segment
`;

export interface OccupancyParams {
  from: Date;
  to: Date;
  direction: number | null;
  todFrom: string | null;
  todTo: string | null;
  /** Minimum number of TRIPS (not fixes) a segment needs to be reported. */
  minSamples: number;
}

export interface OccupancySegment {
  direction: number;
  /** 1-based position along the direction's stops, north to south. */
  segment: number;
  /** Stop the car departs, then the one it heads to, in travel order. */
  fromStop: string;
  toStop: string;
  /** The same two stops ordered north then south. Equal across directions for a
   *  stretch both directions serve, so the map can merge them. */
  northStop: string;
  southStop: string;
  /** Which polyline `coords` follows. */
  path: number;
  coords: [number, number][];
  /** North and south ends on the canonical path, for the profile chart's x-axis. */
  startM: number;
  endM: number;
  /** Trips with a reading on this segment - each counts once. */
  n: number;
  /** GTFS-RT occupancy: percentage of SEATS occupied, so it can exceed 100. */
  meanOccupancy: number;
  medianOccupancy: number;
}

export async function getOccupancySegments(params: OccupancyParams): Promise<OccupancySegment[]> {
  const client = await pool.connect();
  let rows: { direction: number; segment: number; n: number; mean_occupancy: string; median_occupancy: string }[];
  try {
    await client.query("BEGIN");
    // See speedAnalysisRepository: SET LOCAL is the only timeout that survives
    // Neon's PgBouncer transaction pooling.
    await client.query("SET LOCAL statement_timeout = '20s'");
    ({ rows } = await client.query(SQL, [
      params.from,
      params.to,
      THRESHOLDS.d0p0,
      THRESHOLDS.d0p1,
      THRESHOLDS.d1p0,
      THRESHOLDS.d1p1,
      params.direction,
      params.todFrom,
      params.todTo,
      params.minSamples,
    ]));
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  return rows.map((row) => {
    const stops = SERVED[row.direction];
    const north = stops[row.segment - 1];
    const south = stops[row.segment];
    const path = DIRECTION_PATH[row.direction];
    const towardUmkc = row.direction === 1;
    return {
      direction: row.direction,
      segment: row.segment,
      fromStop: towardUmkc ? north.name : south.name,
      toStop: towardUmkc ? south.name : north.name,
      northStop: north.name,
      southStop: south.name,
      path,
      coords: sliceByChainage(path, north.chainageByPathM[path], south.chainageByPathM[path]),
      startM: north.chainageByPathM[CANONICAL_PATH],
      endM: south.chainageByPathM[CANONICAL_PATH],
      n: row.n,
      meanOccupancy: Number(row.mean_occupancy),
      medianOccupancy: Number(row.median_occupancy),
    };
  });
}
