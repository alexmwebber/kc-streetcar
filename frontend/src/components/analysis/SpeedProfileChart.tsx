import { useMemo, useRef, useState } from "react";
import { METRICS, type Metric } from "../../lib/metrics.js";
import { SERIES_COLORS } from "../../lib/seriesColors.js";
import { seriesByDirection, spanAt, type Span } from "../../lib/spans.js";
import { DIRECTION_LABELS } from "../../lib/tripDirection.js";
import type { Theme } from "../../lib/useTheme.js";

// Hand-rolled SVG rather than a charting library: this is one step line with fixed
// domains and two series, which is ~200 lines here against 90-130 KB gzipped and a
// foreign event model for the shared hover with the map. PollProgress already draws
// its ring this way, so the idiom is not new to this codebase.
//
// A STEP line, not a smooth one: each span (a speed bin or an occupancy segment) is
// an interval average, and interpolating between midpoints would draw values that
// were never measured.

const WIDTH = 1000;
// Bottom padding carries the rotated stop names; the plot itself is HEIGHT - PAD.
const HEIGHT = 300;
const PAD = { top: 26, right: 16, bottom: 104, left: 46 };
const PLOT_W = WIDTH - PAD.left - PAD.right;
const PLOT_H = HEIGHT - PAD.top - PAD.bottom;

interface SpeedProfileChartProps {
  /** The active measure's spans, per direction. */
  spans: Span[];
  stops: { name: string; distM: number }[];
  routeLengthM: number;
  /** Only used for the subtitle when the measure is binned. */
  binMeters: number;
  theme: Theme;
  hoveredChainageM: number | null;
  onHoverChainage: (m: number | null) => void;
  metric: Metric;
}

export default function SpeedProfileChart({
  spans,
  stops,
  routeLengthM,
  binMeters,
  theme,
  hoveredChainageM,
  onHoverChainage,
  metric,
}: SpeedProfileChartProps) {
  const def = METRICS[metric];
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [pointerX, setPointerX] = useState<number | null>(null);

  const routeLength = routeLengthM;
  const x = (m: number) => PAD.left + (m / routeLength) * PLOT_W;
  const y = (v: number) => PAD.top + PLOT_H - (Math.min(v, def.axisMax) / def.axisMax) * PLOT_H;

  // Around the River Market loop the same position can have a span on each
  // alignment. The map draws those separately (they are different streets); the
  // chart has one x-axis, so seriesByDirection merges them by sample-weighted mean.
  const series = useMemo(() => seriesByDirection(spans), [spans]);

  // Which stops get a name. Rotated labels still need horizontal room, so walk the
  // stops in order and keep one only when it has cleared MIN_LABEL_GAP from the
  // last one kept. Dropping a label is safe: the stop keeps its rule either way.
  const stopLabels = useMemo(() => {
    // Rotated labels stack diagonally, so the binding constraint is the
    // PERPENDICULAR gap between baselines, not the horizontal one: a horizontal
    // separation d gives d*sin(45deg) of clearance. ~10 units of text needs ~12
    // units perpendicular, so d >= 17. 20 leaves a little slack. Units are viewBox
    // units, and the font is too, so this stays correct at any rendered width.
    const MIN_LABEL_GAP = 20;
    const kept: { name: string; shortName: string; distM: number }[] = [];
    let lastX = -Infinity;

    for (const stop of [...stops].sort((a, b) => a.distM - b.distM)) {
      const sx = PAD.left + (stop.distM / routeLengthM) * PLOT_W;
      if (sx - lastX < MIN_LABEL_GAP) continue;
      kept.push({
        ...stop,
        // "Union Station (Pershing & Main St)" -> "Union Station". The cross-street
        // is what makes these unambiguous on the map, and pure noise on an axis.
        shortName: stop.name.split(" (")[0],
      });
      lastX = sx;
    }
    return kept;
  }, [stops, routeLengthM]);

  // Step path: hold each span's value across its full width, then jump.
  const stepPath = (points: Span[]): string => {
    let d = "";
    for (const [i, p] of points.entries()) {
      const left = x(p.startM);
      const right = x(p.endM);
      const py = y(p.value);
      const prev = points[i - 1];
      // Only connect when spans are adjacent; a gap in coverage stays a gap rather
      // than being bridged by a line nobody measured.
      const contiguous = prev && Math.abs(p.startM - prev.endM) < 1;
      d += `${contiguous ? "L" : "M"}${left.toFixed(1)},${py.toFixed(1)}L${right.toFixed(1)},${py.toFixed(1)}`;
    }
    return d;
  };

  const handleMove = (event: React.PointerEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const px = ((event.clientX - rect.left) / rect.width) * WIDTH;
    if (px < PAD.left || px > PAD.left + PLOT_W) {
      setPointerX(null);
      onHoverChainage(null);
      return;
    }
    setPointerX(px);
    onHoverChainage(((px - PAD.left) / PLOT_W) * routeLength);
  };

  const clearHover = () => {
    setPointerX(null);
    onHoverChainage(null);
  };

  // Readout for the crosshair: every series at this x, so the pointer never has to
  // land on a line to get a value.
  const activeChainage = hoveredChainageM;
  const readout =
    activeChainage === null
      ? null
      : series.map(({ direction, points }) => ({ direction, point: spanAt(points, activeChainage) ?? null }));

  const crosshairX = pointerX ?? (activeChainage !== null ? x(activeChainage) : null);

  return (
    <figure className="chart-figure">
      <figcaption className="chart-title">
        {def.title}
        <span className="chart-subtitle">
          north (Riverfront) to south (UMKC) &middot; {def.resolution(binMeters)}
        </span>
      </figcaption>

      <div className="chart-legend">
        {series.map(({ direction }) => (
          <span key={direction} className="legend-item">
            <span
              className="legend-line"
              style={{ background: SERIES_COLORS[theme][direction] }}
              aria-hidden="true"
            />
            {DIRECTION_LABELS[direction]}
          </span>
        ))}
      </div>

      <svg
        ref={svgRef}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className="chart-svg"
        role="img"
        aria-label={`${def.title} by distance along the route, one line per direction`}
        onPointerMove={handleMove}
        onPointerLeave={clearHover}
      >
        {/* Recessive hairline grid - solid, one step off the surface, never dashed. */}
        {def.axisTicks.map((tick) => (
          <g key={tick}>
            <line x1={PAD.left} x2={PAD.left + PLOT_W} y1={y(tick)} y2={y(tick)} className="chart-grid" />
            <text x={PAD.left - 8} y={y(tick)} dy="0.32em" textAnchor="end" className="chart-tick">
              {tick}
            </text>
          </g>
        ))}
        <text x={6} y={PAD.top - 12} className="chart-axis-label">
          {def.axisLabel}
        </text>

        {/* A faint rule at every stop, running the height of the plot. This is the
            point of the chart: the troughs should line up with the stops, and
            without the rules you have to take that on trust. */}
        {stops.map((stop) => (
          <line
            key={`rule-${stop.name}`}
            x1={x(stop.distM)}
            x2={x(stop.distM)}
            y1={PAD.top}
            y2={PAD.top + PLOT_H + 4}
            className="chart-stopline"
          />
        ))}

        {/* Names are rotated because 20 stops across this width cannot sit flat,
            and dropped where they would collide with the last one drawn - the
            River Market pair is 51 m apart, about 5 px here. Every stop still gets
            its rule, so nothing is hidden; the crosshair readout names whichever
            one is nearest. */}
        {stopLabels.map((stop) => {
          const sx = x(stop.distM);
          const sy = PAD.top + PLOT_H + 12;
          return (
            <text
              key={`label-${stop.name}`}
              x={sx}
              y={sy}
              transform={`rotate(-45 ${sx} ${sy})`}
              textAnchor="end"
              className="chart-tick chart-stoplabel"
            >
              {stop.shortName}
            </text>
          );
        })}

        {crosshairX !== null && (
          <line
            x1={crosshairX}
            x2={crosshairX}
            y1={PAD.top}
            y2={PAD.top + PLOT_H}
            className="chart-crosshair"
          />
        )}

        {series.map(({ direction, points }) => (
          <path
            key={direction}
            d={stepPath(points)}
            fill="none"
            stroke={SERIES_COLORS[theme][direction]}
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
      </svg>

      <div className="chart-readout" aria-live="polite">
        {activeChainage === null ? (
          <span className="tooltip-muted">Hover the chart or the map to compare directions at a point.</span>
        ) : (
          <>
            <strong>{(activeChainage / 1000).toFixed(2)} km</strong>
            {readout?.map(({ direction, point }) => (
              <span key={direction} className="readout-item">
                <span
                  className="legend-line"
                  style={{ background: SERIES_COLORS[theme][direction] }}
                  aria-hidden="true"
                />
                {DIRECTION_LABELS[direction]}:{" "}
                {point ? (
                  <strong>
                    {def.format(point.value)}{" "}
                    <span className="tooltip-muted">
                      {point.n.toLocaleString()} {def.sampleUnit[point.n === 1 ? 0 : 1]}
                    </span>
                  </strong>
                ) : (
                  <span className="tooltip-muted">no data</span>
                )}
              </span>
            ))}
          </>
        )}
      </div>
    </figure>
  );
}
