import { Router } from "express";
import { locateOnRoute, ROUTE_HASH } from "../lib/routeGeometry.js";
import { getLatestPositions } from "../services/positionBuffer.js";
import type { VehiclePosition } from "../types/vehicle.js";

// Feed for the physical LED board (docs/led-board). It sends distance along the
// route rather than lat/lon or LED numbers: the board needs no geometry, and the
// server needs no knowledge of the LED layout.
//
// The path is versioned because deployed firmware can't be updated in step with the
// backend. Breaking changes to this shape belong in a /v2.

/** Beyond this a vehicle is off the route. Matches MAX_SNAP_METERS in the
 *  frontend's routeMatch.ts, so the board and the live map agree. */
const MAX_OFFSET_M = 120;

interface BoardVehicle {
  id: string;
  /** 0 toward Riverfront, 1 toward UMKC, null when the feed gives no direction. */
  dir: number | null;
  /** Which polyline `distM` is measured along. Not a direction - see routeGeometry.ts. */
  path: number;
  /** Metres from the north (Riverfront) end of that path. */
  distM: number;
  /** Metres between the GPS fix and the line. */
  offM: number;
  speedMps: number | null;
  /** Age of the GPS fix, in seconds, when this response was generated. */
  ageS: number;
  /** Compass heading. Only sent when `dir` is null, to choose a row of LEDs. */
  bearing?: number | null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function toBoardVehicle(position: VehiclePosition, now: Date): BoardVehicle | null {
  const { pathIdx, distAlongM, offsetM } = locateOnRoute(position.latitude, position.longitude);
  if (offsetM > MAX_OFFSET_M) return null;

  const vehicle: BoardVehicle = {
    id: position.vehicleId,
    dir: position.directionId ?? null,
    path: pathIdx,
    distM: round1(distAlongM),
    offM: round1(offsetM),
    speedMps: position.speedMps == null ? null : round1(position.speedMps),
    // Clamped because the feed's clock can run slightly ahead of ours.
    ageS: Math.max(0, Math.round((now.getTime() - position.feedTimestamp.getTime()) / 1000)),
  };
  if (vehicle.dir === null) {
    vehicle.bearing = position.bearing == null ? null : Math.round(position.bearing);
  }
  return vehicle;
}

export const boardRouter = Router();

boardRouter.get("/v1", (_req, res) => {
  const now = new Date();
  const vehicles = getLatestPositions(now)
    .map((position) => toBoardVehicle(position, now))
    .filter((vehicle) => vehicle !== null);

  res.set("Cache-Control", "public, max-age=5");
  res.json({ v: 1, routeHash: ROUTE_HASH, generatedAt: now.toISOString(), vehicles });
});
