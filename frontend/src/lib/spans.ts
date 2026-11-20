import type { OccupancyProfile, SpeedProfile } from "../types/analysis.js";
import { toMph } from "./metrics.js";

// The two measures are aggregated over different units - speed per fixed-length
// distance bin, occupancy per stop-to-stop segment (see the backend repositories for
// why). Everything that draws them (ribbon map, profile chart, stat tiles, hover
// sync) works on this one shape instead, so none of it has to know which it has.

export interface Span {
  /** Unique per stretch and direction. */
  key: string;
  /** Shared by both directions over the same physical stretch; the map merges on it
   *  and the page's hover sync keys on it. */
  stretchKey: string;
  /** GTFS direction_id: 0 toward Riverfront, 1 toward UMKC. */
  direction: number;
  path: number;
  coords: [number, number][];
  /** North and south ends on the canonical alignment, for the chart's x-axis. */
  startM: number;
  endM: number;
  /** Samples behind `value`: fixes for speed, trips for occupancy. */
  n: number;
  /** In display units (mph or %). */
  value: number;
  /** Where it is, for this direction: "near X" or "A → B". */
  place: string;
  /** Where it is with no direction implied, for a stretch merged across both. */
  stretchPlace: string;
}

/** A span merged across directions, as the map draws it. */
export type Stretch = Span & { directions: number[] };

function shortName(stop: string): string {
  // "Union Station (Pershing & Main St)" -> "Union Station".
  return stop.split(" (")[0];
}

function nearestStop(stops: { name: string; distM: number }[], distM: number): string {
  let best = stops[0];
  for (const stop of stops) {
    if (Math.abs(stop.distM - distM) < Math.abs(best.distM - distM)) best = stop;
  }
  return best.name;
}

export function speedSpans(profile: SpeedProfile): Span[] {
  return profile.bins.map((bin) => {
    const startM = bin.bin * profile.binMeters;
    const place = `near ${shortName(nearestStop(profile.stops, bin.chainageM))}`;
    return {
      key: `${bin.path}|${bin.bin}|${bin.direction}`,
      stretchKey: `${bin.path}|${bin.bin}`,
      direction: bin.direction,
      path: bin.path,
      coords: bin.coords,
      startM,
      endM: startM + profile.binMeters,
      n: bin.n,
      value: toMph(bin.meanMps),
      place,
      stretchPlace: place,
    };
  });
}

export function occupancySpans(occupancy: OccupancyProfile): Span[] {
  return occupancy.segments.map((seg) => {
    const stretchKey = `${seg.northStop}|${seg.southStop}`;
    return {
      key: `${stretchKey}|${seg.direction}`,
      stretchKey,
      direction: seg.direction,
      path: seg.path,
      coords: seg.coords,
      startM: seg.startM,
      endM: seg.endM,
      n: seg.n,
      value: seg.meanOccupancy,
      place: `${shortName(seg.fromStop)} → ${shortName(seg.toStop)}`,
      stretchPlace: `${shortName(seg.northStop)} – ${shortName(seg.southStop)}`,
    };
  });
}

/** n-weighted mean of a group of spans - exact for means, and what a single
 *  combined query would have returned. */
function mergeGroup<T extends Span>(group: T[]): T {
  const n = group.reduce((sum, s) => sum + s.n, 0);
  const value = group.reduce((sum, s) => sum + s.value * s.n, 0) / n;
  return { ...group[0], n, value };
}

/**
 * One span per physical stretch, for the map. Where both directions cover the same
 * stretch (same bin, or the same pair of stops) they merge into one ribbon; where
 * they don't - the one-way River Market loop - each keeps its own.
 */
export function mergeStretches(spans: Span[]): Stretch[] {
  const groups = new Map<string, Span[]>();
  for (const span of spans) {
    const group = groups.get(span.stretchKey);
    if (group) group.push(span);
    else groups.set(span.stretchKey, [span]);
  }
  return [...groups.values()].map((group) => {
    const merged = mergeGroup(group);
    const directions = [...new Set(group.map((s) => s.direction))].sort();
    return {
      ...merged,
      key: merged.stretchKey,
      place: directions.length > 1 ? merged.stretchPlace : merged.place,
      directions,
    };
  });
}

/**
 * One series per direction for the chart, sorted north to south. Spans at the same
 * position on different alignments (speed bins in the River Market loop) merge,
 * since the chart has a single x-axis.
 */
export function seriesByDirection(spans: Span[]): { direction: number; points: Span[] }[] {
  const byDirection = new Map<number, Map<string, Span[]>>();
  for (const span of spans) {
    let byPosition = byDirection.get(span.direction);
    if (!byPosition) byDirection.set(span.direction, (byPosition = new Map()));
    const position = `${Math.round(span.startM)}|${Math.round(span.endM)}`;
    const group = byPosition.get(position);
    if (group) group.push(span);
    else byPosition.set(position, [span]);
  }
  return [...byDirection.entries()]
    .map(([direction, byPosition]) => ({
      direction,
      points: [...byPosition.values()].map(mergeGroup).sort((a, b) => a.startM - b.startM),
    }))
    .sort((a, b) => a.direction - b.direction);
}

/** The span covering a position along the route, if any. */
export function spanAt<T extends Span>(spans: T[], chainageM: number): T | undefined {
  return spans.find((s) => chainageM >= s.startM && chainageM < s.endM);
}
