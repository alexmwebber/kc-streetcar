import { useEffect, useRef, useState } from "react";
import { CircleMarker, MapContainer, Marker, Polyline, Popup, TileLayer } from "react-leaflet";
import { fetchLivePositions, fetchStopPredictions } from "../api/vehicles.js";
import type { StopPrediction } from "../types/prediction.js";
import type { VehiclePosition } from "../types/vehicle.js";
import { AutoPopupController, autoOpenedLayers, usePopupRegistry, type PopupLayer } from "../components/liveMap/AutoPopups.js";
import { bearingToCompass, createVehicleIcon } from "../components/liveMap/VehicleMarker.js";
import PollProgress from "../components/liveMap/PollProgress.js";
import RouteViewport from "../components/liveMap/RouteViewport.js";
import UserLocationMarker from "../components/liveMap/UserLocationMarker.js";
import { nearestPointOnRoute } from "../lib/routeMatch.js";
import { formatEta, nextArrivals, type StopArrival } from "../lib/stopArrivals.js";
import { useAnimatedVehicles } from "../lib/useAnimatedVehicles.js";
import { useGeolocation } from "../lib/useGeolocation.js";
import type { Theme } from "../lib/useTheme.js";
import streetcarRoute from "../data/streetcarRoute.json";

const POLL_INTERVAL_MS = 15000;
const ROUTE_COLOR = "#0693E3";

// Esri "Canvas" basemaps come in a light and a dark grey variant; both cap their
// tile cache at z16 (see maxNativeZoom below).
const CANVAS = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas";
const TILES = {
  light: { base: `${CANVAS}/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`, ref: `${CANVAS}/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}` },
  dark: { base: `${CANVAS}/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`, ref: `${CANVAS}/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}` },
} as const;
// Two paths: the KC Streetcar runs a one-way loop near River Market (northbound via
// Grand Ave, southbound via Delaware St) before sharing a single track the rest of the
// way to UMKC. Both are rendered; they coincide everywhere except that northern loop.
const ROUTE_PATHS = streetcarRoute.paths as [number, number][][];
const ROUTE_STOPS = (
  streetcarRoute.stops as { name: string; lat: number; lon: number; stopIds: string[] }[]
).map((stop) => {
  const [lat, lon] = nearestPointOnRoute(stop.lat, stop.lon);
  return { name: stop.name, lat, lon, stopIds: stop.stopIds };
});
function StopInfo({ name, arrivals }: { name: string; arrivals: StopArrival[] }) {
  return (
    <div>
      <strong>{name}</strong>
      <br />
      {arrivals.length > 0 ? (
        arrivals.map((arrival) => (
          <div key={arrival.label}>
            {arrival.label}: {formatEta(arrival.etaSeconds)}
          </div>
        ))
      ) : (
        <span>No upcoming arrivals</span>
      )}
    </div>
  );
}

// One popup for both hover and click: hovering opens it as a preview; clicking
// "pins" it so it stays open after the mouse leaves, until it's closed (via
// its own × button or by clicking elsewhere on the map, which resets the pin).
// A popup opened by zooming in (see AutoPopups) also stays open on mouseout.
function StopMarker({
  stop,
  arrivals,
  markerRef,
}: {
  stop: { name: string; lat: number; lon: number };
  arrivals: StopArrival[];
  markerRef: (layer: PopupLayer | null) => void;
}) {
  const pinnedRef = useRef(false);

  return (
    <CircleMarker
      ref={markerRef}
      center={[stop.lat, stop.lon]}
      radius={6}
      pathOptions={{ color: ROUTE_COLOR, weight: 3, fillColor: "#ffffff", fillOpacity: 1 }}
      eventHandlers={{
        mouseover: (e) => e.target.openPopup(),
        mouseout: (e) => {
          if (!pinnedRef.current && !autoOpenedLayers.has(e.target)) e.target.closePopup();
        },
        click: (e) => {
          pinnedRef.current = true;
          e.target.openPopup();
        },
        popupclose: () => {
          pinnedRef.current = false;
        },
      }}
    >
      <Popup>
        <StopInfo name={stop.name} arrivals={arrivals} />
      </Popup>
    </CircleMarker>
  );
}

const ALL_ROUTE_POINTS = ROUTE_PATHS.flat();
const ROUTE_BOUNDS: [[number, number], [number, number]] = [
  [Math.min(...ALL_ROUTE_POINTS.map((p) => p[0])), Math.min(...ALL_ROUTE_POINTS.map((p) => p[1]))],
  [Math.max(...ALL_ROUTE_POINTS.map((p) => p[0])), Math.max(...ALL_ROUTE_POINTS.map((p) => p[1]))],
];

interface LiveMapProps {
  theme: Theme;
}

export default function LiveMap({ theme }: LiveMapProps) {
  const [vehicles, setVehicles] = useState<VehiclePosition[]>([]);
  const [predictions, setPredictions] = useState<StopPrediction[]>([]);
  const [pollCycle, setPollCycle] = useState(0);
  const animatedVehicles = useAnimatedVehicles(vehicles);
  const location = useGeolocation();
  // Sizing, zoom/pan limits and centering on the user's location live in
  // RouteViewport; popup-on-zoom lives in AutoPopupController.
  const { layers: popupLayers, refFor } = usePopupRegistry();

  useEffect(() => {
    let cancelled = false;

    const poll = async () => {
      try {
        const positions = await fetchLivePositions();
        if (!cancelled) {
          setVehicles(positions);
          setPollCycle((n) => n + 1);
        }
      } catch (err) {
        console.error("Failed to fetch live positions:", err);
      }

      try {
        const stopPredictions = await fetchStopPredictions();
        if (!cancelled) {
          setPredictions(stopPredictions);
        }
      } catch (err) {
        console.error("Failed to fetch stop predictions:", err);
      }
    };

    poll();
    const interval = setInterval(poll, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  return (
    <div style={{ position: "relative", height: "100%", width: "100%" }}>
      <PollProgress intervalMs={POLL_INTERVAL_MS} cycle={pollCycle} color={ROUTE_COLOR} />
      {/* `bounds` is only the initial view; RouteViewport refits once the container
          has a real size. Viscosity 1 makes the pan limit a hard wall. */}
      <MapContainer bounds={ROUTE_BOUNDS} maxBoundsViscosity={1} style={{ height: "100%", width: "100%" }}>
        <RouteViewport routeBounds={ROUTE_BOUNDS} location={location} />
        <AutoPopupController layers={popupLayers} refreshKey={pollCycle} />

        {/* Esri Canvas basemap: muted backdrop (base) + street/place labels (reference),
            light or dark per the theme toggle. maxNativeZoom caps real tile requests at
            z16 (Esri's cache limit) while maxZoom lets the map keep zooming. */}
        <TileLayer
          key={`base-${theme}`}
          attribution='Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ'
          url={TILES[theme].base}
          maxNativeZoom={16}
          maxZoom={19}
        />
        <TileLayer
          key={`ref-${theme}`}
          url={TILES[theme].ref}
          maxNativeZoom={16}
          maxZoom={19}
        />

        {ROUTE_PATHS.map((path, i) => (
          <Polyline key={i} positions={path} pathOptions={{ color: ROUTE_COLOR, weight: 6, opacity: 0.6 }} />
        ))}

        {ROUTE_STOPS.map((stop) => (
          <StopMarker
            key={stop.name}
            stop={stop}
            arrivals={nextArrivals(stop.stopIds, predictions, new Date())}
            markerRef={refFor(`stop:${stop.name}`)}
          />
        ))}

        {animatedVehicles.map(({ vehicle: v, lat, lon, bearing }) => (
          <Marker
            key={v.vehicle_id}
            ref={refFor(`vehicle:${v.vehicle_id}`)}
            position={[lat, lon]}
            icon={createVehicleIcon(bearing)}
          >
            <Popup>
              <div>
                <strong>{v.vehicle_label ?? v.vehicle_id}</strong>
                <br />
                Speed: {v.speed_mps != null ? `${(v.speed_mps * 2.236936).toFixed(1)} mph` : "n/a"}
                <br />
                Heading: {v.bearing != null ? `${bearingToCompass(v.bearing)} (${Math.round(v.bearing)}°)` : "n/a"}
                <br />
                Occupancy: {v.occupancy_percentage != null ? `${v.occupancy_percentage}%` : "n/a"}
                <br />
                Updated: {new Date(v.feed_timestamp).toLocaleTimeString()}
              </div>
            </Popup>
          </Marker>
        ))}

        {location && <UserLocationMarker location={location} />}
      </MapContainer>
    </div>
  );
}
