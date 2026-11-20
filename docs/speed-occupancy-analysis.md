# Speed and occupancy analysis

How the `/analysis` page's speed and occupancy numbers are computed from stored vehicle positions.

The two measures are aggregated differently, on purpose. Speed is averaged per fixed-length **distance bin** over every fix (sections 1–5). Occupancy is averaged per **stop-to-stop segment**, with one reading per trip (see [Occupancy per segment](#occupancy-per-segment)).

## Pipeline

```
Swiftly feed ─> poller ─> buffer ─(flush)─> vehicle_positions ─┬─> speed SQL (per path/bin/direction) ─────> cache ─> GET /api/analysis/speed-by-distance ──┬─> frontend merging
                                  (chainage computed here)      └─> occupancy SQL (per trip, per segment) ─> cache ─> GET /api/analysis/occupancy-by-segment ─┘
```

## 1. Raw inputs

Each row in `vehicle_positions` is one GPS fix from the GTFS-realtime feed, polled every ~15 s ([gtfsClient.ts](../backend/src/services/gtfsClient.ts)). The analysis uses these fields as the feed reports them:

| Column | Source | Notes |
|---|---|---|
| `speed_mps` | `vehicle.position.speed` | Reported by the feed, **not** derived from consecutive positions. |
| `occupancy_percentage` | `vehicle.occupancyPercentage` | Percentage of **seats** occupied, so it can exceed 100 (observed max 150). |
| `direction_id` | `vehicle.trip.directionId` | 0 = toward Riverfront, 1 = toward UMKC. |
| `feed_timestamp` | `vehicle.timestamp` (or feed header) | Used for windowing and run detection. |

## 2. Route location (at write time)

When the buffer is flushed ([vehicleRepository.ts](../backend/src/services/vehicleRepository.ts)), each fix is projected onto the route by `locateOnRoute()` in [routeGeometry.ts](../backend/src/lib/routeGeometry.ts) and three extra columns are stored:

- **`dist_along_route_m`**: chainage, metres from the north (Riverfront) end of the matched polyline.
- **`route_offset_m`**: perpendicular distance from the line, i.e. how much to trust the match.
- **`route_path_idx`**: which of the two route polylines matched (whichever is nearer).

The two polylines are identical except around the one-way River Market loop, where they diverge by up to ~178 m. Outside the loop, ties always resolve to path 0, so bins aren't split between paths there. The path index doesn't indicate direction; direction always comes from `direction_id`.

Projection uses a local equirectangular approximation centred on KC (sub-metre error at city scale).

## 3. Aggregation query

All of the speed computation happens in one SQL query in [speedAnalysisRepository.ts](../backend/src/services/speedAnalysisRepository.ts). (Occupancy used to be aggregated from these same rows; it now has its own query, described below.)

### Step 1: load and dedupe (`raw`)

- Selects fixes in `[from − 15 min, to + 15 min)` where `speed_mps` is not null. The padding gives run detection context at the window edges.
- Deduplicates on `(vehicle_id, feed_timestamp)`, which removes stale resends from the feed (~0.27% of rows).
- **No user filters are applied yet.** Run detection needs each vehicle's full, contiguous series. Filtering first would leave gaps that could merge two dwells into one run, or cut a layover short enough to slip past the exclusion.

### Step 2: detect stationary runs (`marked` → `runs` → `spans`)

Per vehicle, ordered by time, a new run starts when:

- it's the vehicle's first fix, or
- the gap since the previous fix is over **60 s** (so an overnight absence can't join two dwells), or
- the vehicle switches between stopped (`speed < 0.5 m/s`) and moving.

Each run's duration (`run_span`) is its last timestamp minus its first.

### Step 3: exclude layovers and apply filters (`kept`)

Rows are dropped if any of the following is true:

| Rule | Purpose |
|---|---|
| Stopped **and** the run is over **120 s** | Removes layovers. Normal stop dwell and red lights are kept. |
| Outside the requested `[from, to)` | Removes the 15 min of padding. |
| `dist_along_route_m` is null, or `route_offset_m > 120` | Removes off-route fixes (uses the same threshold as the live map's snapping). |
| `speed_mps > 20` (~45 mph) | Removes GPS artifacts. Measured p99.9 is 22 m/s and the observed maximum is 30.8 m/s, which a streetcar can't reach here. |
| `direction_id` is not 0 or 1, or doesn't match the direction filter | |
| Outside the time-of-day window | The comparison uses **America/Chicago** local time, and windows that cross midnight (e.g. 22:00–02:00) are supported. |

Each surviving row is assigned `bin = floor(dist_along_route_m / binMeters)`, where `binMeters` is 50, 100 or 200.

The layover rule applies to any stationary run over 2 minutes, **wherever it happens on the route**. This is deliberate. In normal service nearly all such runs are at the terminals. When service is cut short and the line turns back mid-route, the turnaround layovers are excluded without needing to know where the temporary terminal is. The cost is that a rare long mid-route hold (for example, a blocked track) is also excluded, so it won't show up as a slow stretch.

This was tested on 2026-10-15 against a version that only excluded long stops within 200 m of either end of the line:

- **Normal service (30 days to Oct 11):** the terminal-only rule kept 1.9% more fixes. It changed the colour class of 5 of ~200 bins, and no bin by more than 2.2 mph.
- **Oct 12–14, when the line turned back at Union Station:** the terminal-only rule counted ~500 turnaround layovers as delay. That dropped Union Station toward UMKC to 0.6 mph.

The duration-only rule was kept.

### Step 4: aggregate per `(path, bin, direction)`

| Output | SQL | Meaning |
|---|---|---|
| `n` | `count(*)` | Number of fixes. |
| `meanMps` | `avg(speed_mps)` | **The headline speed.** |
| `medianMps` | `percentile_cont(0.5)` | Shown in the table only (per direction, unmerged). |
| `stoppedShare` | `avg(speed < 0.5)` | Fraction of fixes where the vehicle was stopped. |

Bins with `n < minSamples` (default 20) are removed with `HAVING`.

**Why the mean and not the median:** fixes arrive at a fixed cadence, so a time-sampled mean of speed approximates distance ÷ time across the bin, which is the true average traversal speed. Slow stretches produce more samples, and that weighting is intended. A median would throw it away.

Pooled over many trips, the same holds: trip *i* leaves about *Tᵢ/Δ* fixes averaging about *L/Tᵢ*, so the pooled mean is *N·L ÷ ΣTᵢ*, the bin length over the average travel time. Averaging one speed per trip instead would overstate speed (20 mph and 5 mph trips average 12.5 mph that way, but the real average is 8 mph).

This depends on fixes arriving equally often whether the car is moving or stopped. Checked on production (2026-11-20, 30 days, ~1.1M fixes): the mean gap is 15.0 s moving and 15.1 s stopped in every period (weekday peak, off-peak, weekend), with the same p90 (20 s).

### Step 5: shape the response

[analysisService.ts](../backend/src/services/analysisService.ts) converts the numeric strings to numbers and adds the following to each bin:

- `coords`: the polyline for that stretch, cut from the matched path (`sliceByChainage`).
- `chainageM`: the midpoint of the bin.

The payload also includes the route length (path 1, the canonical x-axis), stop chainages, the speed cap, the applied filters and `computedAt`.

## 4. Request window and caching

- `from` and `to` are rounded **down to a 6-hour grid** before the query runs and before the cache key is built. Without this, every page load would produce a unique key. The cost is that results can be up to ~6 h stale, and `computedAt` tells the user how old they are.
- Results are held in an in-memory LRU cache ([analysisCache.ts](../backend/src/services/analysisCache.ts)) with a 6 h TTL and up to 64 entries. This is safe because the backend runs as a single replica.
- After each successful buffer flush, [analysisWarmer.ts](../backend/src/services/analysisWarmer.ts) pre-computes the default view (last 30 days, 100 m bins, both directions, all day, `minSamples` 20) if it isn't already cached. It also runs once 30 s after startup.
- The query runs with a 20 s `statement_timeout`, set via `SET LOCAL` inside a transaction so it works with Neon's PgBouncer pooling.
- Request limits: the range can be at most 400 days, `bin` must be 50, 100 or 200, and `minSamples` must be between 1 and 1000.

## 5. Frontend merging and display

The API keeps bins split by direction and path. The frontend turns both speed bins and occupancy segments into one shape, a **span** ([spans.ts](../frontend/src/lib/spans.ts)), so the map, chart, stat tiles and hover sync draw either measure the same way. It combines spans in two places:

- **Map ribbon** ([SpeedRibbonMap.tsx](../frontend/src/components/analysis/SpeedRibbonMap.tsx)): when both directions are shown, spans over the same physical stretch (same `(path, bin)`, or the same pair of stops) are merged into one ribbon using an **`n`-weighted mean**. For speed, `n` is fixes; for occupancy, `n` is trips.
- **Profile chart** ([SpeedProfileChart.tsx](../frontend/src/components/analysis/SpeedProfileChart.tsx)): keeps one line per direction, and merges spans at the same position on the two paths (speed bins in the loop) using an `n`-weighted mean.

Colours come from fixed class breaks in [metrics.ts](../frontend/src/lib/metrics.ts), so a given colour means the same value under every filter:

| Metric | Breaks |
|---|---|
| Speed | 6 / 12 / 18 / 24 mph |
| Occupancy | 20 / 40 / 60 / 80 % (the top class also covers values over 100%) |

## Occupancy per segment

`GET /api/analysis/occupancy-by-segment` ([occupancySegmentRepository.ts](../backend/src/services/occupancySegmentRepository.ts)) returns the average load per **stop-to-stop segment** and direction, counting each trip once. It takes the same `from`, `to`, `direction`, `todFrom`, `todTo` and `minSamples` parameters as the speed endpoint, but no `bin`, and `minSamples` counts **trips** rather than fixes.

### Why not per distance bin

Occupancy used to be averaged per fix in each distance bin, like speed. That made the load appear to change between stops, where riders can't board or alight. Three things caused it:

1. **Each bin averaged a different mix of trips.** With a 15 s poll, a moving car leaves a fix about every 150 m, so a given trip lands in only some of the 100 m bins between two stops.
2. **Time weighting.** Slow trips leave more fixes, so they counted more, and how slow they were varies from bin to bin. That weighting is right for speed (see Step 4) but only adds noise for a load.
3. **Direction mixing on the map.** Each direction's stopped fixes pile up at its own platform, so the share of each direction in a merged bin changed from bin to bin.

### What the feed does

Measured on production on 2026-11-20 (30 days, split into weekday peak 6–9 am and 3–6 pm Central, weekday off-peak, and weekend), comparing consecutive fixes on the same trip:

| Pair of consecutive fixes | Share of occupancy changes |
|---|---|
| Departing (stopped → moving) | 65–66% |
| Dwelling (stopped → stopped) | 26–29% |
| Moving → moving | 6% |
| Arriving (moving → stopped) | 1% |

Of all changes, ~94% land at the stop or on the departing fix, ~5% exactly one poll later (21–35 s after the car last stood still), and ~0.6% later than that. The ≤20 s bucket is essentially empty, so a late update arrives on the second moving fix, not in between. None of this varies by period, so crowding doesn't change it.

So occupancy only changes at stops, but the feed usually publishes the new count as the car pulls away, not while it dwells.

### Method

1. **Trip instances:** the same rule as the run-time histogram (a new instance on a `trip_id` or direction change, or a feed gap over 5 minutes).
2. **Stops per direction:** every stop is served both ways except the one-way River Market loop. Toward UMKC (1) uses River Market (3rd St) and Delaware (4th) on path 1. Toward Riverfront (0) uses City Market (5th & Walnut) and River Market (Grand Ave) on path 0. This comes from the feed's `STOPPED_AT` stop ids per direction.
3. **Segment:** each fix is placed between two of its direction's stops with `width_bucket()` on its chainage, using that direction's stop chainages measured along the path the fix matched. Fixes beyond the terminals drop out.
4. **One reading per trip per segment:** the **last fix before the car reaches the next stop**, ignoring fixes within **75 m** of the next stop. Cars stop at platforms up to ~50 m either side of a stop's mapped point (near-side and far-side platforms), so a nearer fix may be the car already dwelling at the next stop with its boardings mixed in. The shortest segment is ~230 m.
   - This reading is late enough that the departure's update has landed (it arrives on the first or second moving fix), and early enough not to pick up the next stop.
   - A stretch of continuous movement is under 35 s about a third of the time, but those stretches are broken up by red lights. The rule uses stop **locations**, not pauses, so a red light shortly after departure doesn't freeze a stale count.
5. **Filters** (date window, direction, time of day) apply to the reading's timestamp. The window is padded by 15 minutes so a traversal straddling an edge is still judged on its real last fix.
6. **Aggregate per (direction, segment):** `n` = trips, `meanOccupancy` = `avg`, `medianOccupancy` = `percentile_cont(0.5)`. Segments with fewer than `minSamples` trips are dropped.

The response gives each segment its stops in travel order and north-to-south, the polyline along the direction's path, and its ends on the canonical path for the chart. It shares the 6-hour window snapping, cache and warmer with the other endpoints.

### Known limitations

- **Short segments with a late update.** If a car reaches the next stop's 75 m zone before its second moving fix, the reading is the departing fix. If the departure's update was one of the ~5% that land one poll late, that reading is stale. Measured on local data (2026-11-20, ~670 trip traversals, off-peak):

  | Check | Result |
  |---|---|
  | Traversals with no reading (no fix outside the zone) | 0.7% |
  | Stale readings (count changed on the next fix, still moving) | 1.2% |
  | Readings that picked up the next stop's boarding | 0.1% |
  | Readings taken while stopped (red light, slow approach) | 7.5% |
- **Overlapping ribbons in the loop.** The two directions' segments around the River Market loop run between different stops, so the map can't merge them. Where they share track (Riverfront to the Grand Ave junction, and near North Loop), one direction's ribbon is drawn over the other's. Select a single direction to see each one.

## Caveats

### Merged medians are not true medians

When the map shows both directions, it combines the two spans for a stretch with an `n`-weighted mean ([spans.ts](../frontend/src/lib/spans.ts)). That is exact for means, but it would not be for medians: a median depends on how all the individual values are ordered, and two summary medians don't contain that information. For example, speeds of 2, 2, 10 and 8, 9, 10 have medians 2 and 9; merging those gives 5.5, but the true combined median is 8.5.

**Current impact: none.** Only means are merged. The table shows medians per direction, straight from the API, so those values are exact. If a merged median is ever displayed, compute it in SQL without the direction split, or label it as approximate.

### Speed depends on the feed

`speed_mps` is whatever Swiftly reports. If that value is smoothed or lagged, the bins inherit it.

## Run-time histogram

`GET /api/analysis/run-times` ([runTimeRepository.ts](../backend/src/services/runTimeRepository.ts)) returns how long complete terminal-to-terminal runs take, bucketed per whole minute and per direction, with median and p10/p90.

- **Trip instances, not trip_ids.** Swiftly's `trip_id` repeats every service day, so per vehicle a new instance starts when `trip_id` or `direction_id` changes, or the feed is silent for over 5 minutes.
- **Run time** = first fix within 150 m of the destination terminal − last fix within 150 m of the origin terminal. Using the *last* origin fix keeps terminal layover out.
- Only instances that reach both terminal zones count, so short-turned trips drop out instead of looking fast. Runs outside 10–90 min are discarded as data faults.
- Date, direction and time-of-day filters apply to the **departure** time; the bin size doesn't apply. Same 6-hour window snapping, cache and warmer as the speed profile.
