import { CANONICAL_PATH, PATH_LENGTHS_M, STOP_CHAINAGE } from "../lib/routeGeometry.js";
import { getCached, setCached } from "./analysisCache.js";
import { getOccupancySegments, type OccupancyParams } from "./occupancySegmentRepository.js";
import { getRunTimes, type RunTimeParams } from "./runTimeRepository.js";
import { getSpeedProfile, SPEED_CAP } from "./speedAnalysisRepository.js";

// One place that turns a request for the speed/occupancy profile into a payload,
// cache included. The HTTP route and the background warmer both go through here so
// they cannot disagree about the cache key - if they did, the warmer would fill a
// slot nothing ever reads.

const HOUR_MS = 60 * 60 * 1000;

/**
 * Requests are snapped to a 6-hour grid before they are used - for the cache key
 * AND for the query itself.
 *
 * Without this the cache is decorative: the page sends `to = new Date()` on every
 * load, so at millisecond precision every visitor produces a unique key, misses,
 * and queries Postgres. That matters more than it sounds, because each query wakes
 * the Neon compute and holds it awake for its idle timer.
 *
 * Snapping costs up to 6 hours of freshness on a multi-week average, which is
 * negligible - and the payload carries `computedAt` so the page can say so rather
 * than quietly lagging.
 */
export const WINDOW_BUCKET_MS = 6 * HOUR_MS;

export function snapToBucket(date: Date): Date {
  return new Date(Math.floor(date.getTime() / WINDOW_BUCKET_MS) * WINDOW_BUCKET_MS);
}

export interface ProfileRequest {
  from: Date;
  to: Date;
  binMeters: number;
  direction: number | null;
  todFrom: string | null;
  todTo: string | null;
  minSamples: number;
}

/** Snap a request's window to the bucket grid, keeping from < to. */
export function normalizeRequest<T extends { from: Date; to: Date }>(req: T): T {
  const to = snapToBucket(req.to);
  let from = snapToBucket(req.from);
  // A sub-bucket window can collapse to zero once both ends are floored.
  if (from >= to) from = new Date(to.getTime() - WINDOW_BUCKET_MS);
  return { ...req, from, to };
}

export function cacheKeyFor(req: ProfileRequest): string {
  return JSON.stringify([
    "speed-by-distance",
    req.from.toISOString(),
    req.to.toISOString(),
    req.binMeters,
    req.direction,
    req.todFrom,
    req.todTo,
    req.minSamples,
  ]);
}

/** The view the page loads with. Warmed in the background so the common case is
 *  served from memory and never touches the database. */
export function defaultProfileRequest(): ProfileRequest {
  const to = snapToBucket(new Date());
  return {
    from: new Date(to.getTime() - 30 * 24 * HOUR_MS),
    to,
    binMeters: 100,
    direction: null,
    todFrom: null,
    todTo: null,
    minSamples: 20,
  };
}

export async function getProfilePayload(request: ProfileRequest): Promise<unknown> {
  const req = normalizeRequest(request);
  const key = cacheKeyFor(req);

  const cached = getCached(key);
  if (cached) return cached;

  const bins = await getSpeedProfile(req);
  const payload = {
    binMeters: req.binMeters,
    routeLengthM: PATH_LENGTHS_M[CANONICAL_PATH],
    speedCapMps: SPEED_CAP,
    minSamples: req.minSamples,
    stops: STOP_CHAINAGE,
    // Surfaced on the page: with a 6-hour grid the numbers are deliberately a
    // little behind, and saying so is better than looking live and not being.
    computedAt: new Date().toISOString(),
    filters: {
      from: req.from.toISOString(),
      to: req.to.toISOString(),
      todFrom: req.todFrom,
      todTo: req.todTo,
      direction: req.direction,
    },
    bins,
  };

  setCached(key, payload);
  return payload;
}

export type OccupancyRequest = OccupancyParams;

export function occupancyCacheKeyFor(req: OccupancyRequest): string {
  return JSON.stringify([
    "occupancy-by-segment",
    req.from.toISOString(),
    req.to.toISOString(),
    req.direction,
    req.todFrom,
    req.todTo,
    req.minSamples,
  ]);
}

/** The occupancy view for the page's default filters, warmed alongside the profile. */
export function defaultOccupancyRequest(): OccupancyRequest {
  const { from, to, direction, todFrom, todTo, minSamples } = defaultProfileRequest();
  return { from, to, direction, todFrom, todTo, minSamples };
}

export async function getOccupancyPayload(request: OccupancyRequest): Promise<unknown> {
  const req = normalizeRequest(request);
  const key = occupancyCacheKeyFor(req);

  const cached = getCached(key);
  if (cached) return cached;

  const segments = await getOccupancySegments(req);
  const payload = {
    routeLengthM: PATH_LENGTHS_M[CANONICAL_PATH],
    minSamples: req.minSamples,
    stops: STOP_CHAINAGE,
    computedAt: new Date().toISOString(),
    filters: {
      from: req.from.toISOString(),
      to: req.to.toISOString(),
      todFrom: req.todFrom,
      todTo: req.todTo,
      direction: req.direction,
    },
    segments,
  };

  setCached(key, payload);
  return payload;
}

export type RunTimeRequest = RunTimeParams;

export function runTimeCacheKeyFor(req: RunTimeRequest): string {
  return JSON.stringify(["run-times", req.from.toISOString(), req.to.toISOString(), req.direction, req.todFrom, req.todTo]);
}

/** The run-time histogram for the page's default filters, warmed alongside the
 *  profile. */
export function defaultRunTimeRequest(): RunTimeRequest {
  const { from, to, direction, todFrom, todTo } = defaultProfileRequest();
  return { from, to, direction, todFrom, todTo };
}

export async function getRunTimePayload(request: RunTimeRequest): Promise<unknown> {
  const req = normalizeRequest(request);
  const key = runTimeCacheKeyFor(req);

  const cached = getCached(key);
  if (cached) return cached;

  const histogram = await getRunTimes(req);
  const payload = {
    computedAt: new Date().toISOString(),
    filters: {
      from: req.from.toISOString(),
      to: req.to.toISOString(),
      todFrom: req.todFrom,
      todTo: req.todTo,
      direction: req.direction,
    },
    ...histogram,
  };

  setCached(key, payload);
  return payload;
}
