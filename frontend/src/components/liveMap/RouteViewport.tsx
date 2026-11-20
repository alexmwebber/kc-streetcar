import L, { type LatLngBoundsLiteral } from "leaflet";
import { useEffect, useRef, useState } from "react";
import { useMap } from "react-leaflet";
import type { UserLocation } from "../../lib/useGeolocation.js";

// Breathing room between the route's extremes and the map edge in the
// fully zoomed-out view.
const ROUTE_PADDING_PX = 24;
// Zoom used when centering on the user's location (street level).
const LOCATION_ZOOM = 17;

interface RouteViewportProps {
  routeBounds: LatLngBoundsLiteral;
  location: UserLocation | null;
}

/**
 * Keeps the map inside the "whole streetcar route" view: the zoom level that
 * fits the full route becomes the minimum zoom, and panning is locked to the
 * area visible at that zoom. Both are recomputed whenever the map resizes,
 * because the zoom that fits the route depends on the viewport size.
 *
 * Also centers on the user's first location fix, but only if they're inside
 * that area; anyone farther away stays on the route overview.
 */
export default function RouteViewport({ routeBounds, location }: RouteViewportProps) {
  const map = useMap();
  const [allowedBounds, setAllowedBounds] = useState<L.LatLngBounds | null>(null);
  const handledLocationRef = useRef(false);

  useEffect(() => {
    const route = L.latLngBounds(routeBounds);
    let fitted = false;

    const apply = () => {
      const size = map.getSize();
      // Hidden or not laid out yet; the ResizeObserver re-runs this once it has a size.
      if (size.x === 0 || size.y === 0) return;

      const padding = L.point(ROUTE_PADDING_PX * 2, ROUTE_PADDING_PX * 2);
      const zoom = map.getBoundsZoom(route, false, padding);
      // The area visible at that zoom, centered on the route. Since zoom snaps to
      // whole levels this is usually a bit larger than the padded route itself.
      const center = map.project(route.getCenter(), zoom);
      const half = size.divideBy(2);
      const allowed = L.latLngBounds(map.unproject(center.subtract(half), zoom), map.unproject(center.add(half), zoom));

      map.setMinZoom(zoom);
      map.setMaxBounds(allowed);
      if (!fitted) {
        // The MapContainer's initial `bounds` fit can run before the container has
        // a real size (e.g. in a hidden pane), so always start from a proper fit.
        map.setView(route.getCenter(), zoom, { animate: false });
        fitted = true;
      }
      setAllowedBounds(allowed);
    };

    // Leaflet only tracks window resizes on its own; this also catches the
    // container changing size (flex layout settling, panes being shown, etc.).
    const observer = new ResizeObserver(() => map.invalidateSize());
    observer.observe(map.getContainer());
    map.on("resize", apply);
    apply();

    return () => {
      observer.disconnect();
      map.off("resize", apply);
    };
  }, [map, routeBounds]);

  useEffect(() => {
    if (!location || !allowedBounds || handledLocationRef.current) return;
    handledLocationRef.current = true;

    const here = L.latLng(location.lat, location.lon);
    if (allowedBounds.contains(here)) {
      map.flyTo(here, LOCATION_ZOOM);
    }
    // Outside the streetcar area: leave the route overview as is.
  }, [location, allowedBounds, map]);

  return null;
}
