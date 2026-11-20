import type { Map as LeafletMap } from "leaflet";
import { Fragment, useEffect, useMemo, useRef } from "react";
import { MapContainer, Polyline, TileLayer, Tooltip } from "react-leaflet";
import { METRICS, casingColor, metricColor, type Metric } from "../../lib/metrics.js";
import { mergeStretches, type Span } from "../../lib/spans.js";
import { DIRECTION_LABELS } from "../../lib/tripDirection.js";
import type { Theme } from "../../lib/useTheme.js";

// This map is deliberately its own component with its own MapContainer, basemap and
// interactions - it shares only the route's real-world geometry with the live
// tracker, and that arrives from the API. The two are separate features and either
// can change without touching the other.

const CANVAS = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas";
const TILES = {
  light: {
    base: `${CANVAS}/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`,
    ref: `${CANVAS}/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}`,
  },
  dark: {
    base: `${CANVAS}/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`,
    ref: `${CANVAS}/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}`,
  },
};

const ATTRIBUTION = "Tiles &copy; Esri";

interface SpeedRibbonMapProps {
  /** The active measure's spans, per direction. Merged onto one ribbon per
   *  physical stretch here (see mergeStretches); the chart keeps the directions
   *  apart, which is where the comparison belongs. */
  spans: Span[];
  theme: Theme;
  /** A span's `stretchKey`. */
  hoveredKey: string | null;
  onHover: (key: string | null) => void;
  /** Whether the map is currently blown up to fill the viewport. Only used to
   *  re-measure - the sizing itself is CSS on the wrapper. */
  expanded: boolean;
  metric: Metric;
}

export default function SpeedRibbonMap({ spans, theme, hoveredKey, onHover, expanded, metric }: SpeedRibbonMapProps) {
  const mapRef = useRef<LeafletMap | null>(null);

  const bounds: [[number, number], [number, number]] = [
    [39.0335, -94.5905],
    [39.1185, -94.5695],
  ];

  // Same flex-layout measurement problem the live map has: height resolves after
  // layout, so Leaflet can come up zero-sized on first paint.
  //
  // Expanding re-runs this deliberately. The container goes from a ~380x760 column
  // to the full viewport, which Leaflet can't detect on its own - without
  // invalidateSize it keeps painting at the old size and the tiles tear. The
  // refit matters too: the route is ~10:1 tall, so the aspect change is drastic
  // enough that the old zoom would leave it clipped or marooned.
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const map = mapRef.current;
      if (!map) return;
      map.invalidateSize();
      map.fitBounds(bounds, { padding: [20, 20] });
    });
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expanded]);

  const stretches = useMemo(() => mergeStretches(spans), [spans]);

  return (
    <MapContainer
      ref={mapRef}
      bounds={bounds}
      boundsOptions={{ padding: [20, 20] }}
      // Leaflet snaps fitBounds to whole zoom levels by default, always rounding
      // DOWN, so a route that wants zoom 11.7 gets 11 and fills barely half the
      // frame. This line is tall and narrow and the container aspect changes a lot
      // between the column and the expanded view, so that rounding is the
      // difference between a legible ribbon and a thread. zoomSnap 0 lets the fit
      // be exact.
      zoomSnap={0}
      style={{ height: "100%", width: "100%" }}
    >
      <TileLayer key={`base-${theme}`} url={TILES[theme].base} maxNativeZoom={16} maxZoom={19} attribution={ATTRIBUTION} />
      <TileLayer key={`ref-${theme}`} url={TILES[theme].ref} maxNativeZoom={16} maxZoom={19} />

      {stretches.map((stretch) => {
        const isHovered = hoveredKey === stretch.key;
        const def = METRICS[metric];
        const color = metricColor(metric, stretch.value, theme);
        const bothWays = stretch.directions.length > 1;

        return (
          <Fragment key={stretch.key}>
            {/* lineCap "butt" on all three: Leaflet defaults to round, which adds
                half the stroke width past each end. A 100 m bin is shorter than the
                7 px stroke at this zoom, so round caps turn the ribbon into a row of
                blobs instead of a continuous band. */}
            {/* Casing: a contrast line beneath the data line, so every step of the
                ramp stays legible over the basemap without drawing a border on the
                mark itself. Non-interactive so it never steals the hover. */}
            <Polyline
              positions={stretch.coords}
              interactive={false}
              pathOptions={{ color: casingColor(theme), weight: isHovered ? 15 : 11, opacity: 0.9, lineCap: "butt" }}
            />
            <Polyline
              positions={stretch.coords}
              interactive={false}
              pathOptions={{ color, weight: isHovered ? 11 : 7, opacity: 1, lineCap: "butt" }}
            />
            {/* Leaflet's hit area is exactly the stroke width, and a 7px ribbon is a
                pinpoint to aim at. This invisible fat line carries the hover and the
                tooltip so the target clears ~24px without thickening the mark. */}
            <Polyline
              positions={stretch.coords}
              pathOptions={{ color, weight: 24, opacity: 0, lineCap: "butt" }}
              eventHandlers={{
                mouseover: () => onHover(stretch.key),
                mouseout: () => onHover(null),
              }}
            >
              <Tooltip sticky className="ribbon-tooltip">
                {/* Value leads, label follows - the reader already has the place
                    and wants the number. */}
                <strong>{def.format(stretch.value)}</strong>
                <br />
                {stretch.place}
                <br />
                <span className="tooltip-muted">
                  {bothWays ? "both directions" : DIRECTION_LABELS[stretch.directions[0]].toLowerCase()} &middot;{" "}
                  {stretch.n.toLocaleString()} {def.sampleUnit[stretch.n === 1 ? 0 : 1]}
                </span>
              </Tooltip>
            </Polyline>
          </Fragment>
        );
      })}
    </MapContainer>
  );
}
