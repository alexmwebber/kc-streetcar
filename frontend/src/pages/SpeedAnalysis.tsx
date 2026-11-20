import { useEffect, useMemo, useState } from "react";
import { fetchCoverage, fetchOccupancy, fetchRunTimes, fetchSpeedProfile } from "../api/analysis.js";
import RunTimeHistogram from "../components/analysis/RunTimeHistogram.js";
import SpeedFilters, { type FilterState } from "../components/analysis/SpeedFilters.js";
import SpeedLegend from "../components/analysis/SpeedLegend.js";
import SpeedProfileChart from "../components/analysis/SpeedProfileChart.js";
import SpeedRibbonMap from "../components/analysis/SpeedRibbonMap.js";
import SpeedTable from "../components/analysis/SpeedTable.js";
import { METRICS, type Metric } from "../lib/metrics.js";
import { occupancySpans, spanAt, speedSpans } from "../lib/spans.js";
import type { Theme } from "../lib/useTheme.js";
import type { Coverage, OccupancyProfile, RunTimes, SpeedProfile } from "../types/analysis.js";

const DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULT_FILTERS: FilterState = {
  days: 30,
  todFrom: null,
  todTo: null,
  direction: null,
  binMeters: 100,
};

interface SpeedAnalysisProps {
  theme: Theme;
}

export default function SpeedAnalysis({ theme }: SpeedAnalysisProps) {
  const [filters, setFilters] = useState<FilterState>(DEFAULT_FILTERS);
  const [profile, setProfile] = useState<SpeedProfile | null>(null);
  const [coverage, setCoverage] = useState<Coverage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [hoveredChainageM, setHoveredChainageM] = useState<number | null>(null);
  const [mapExpanded, setMapExpanded] = useState(false);
  const [metric, setMetric] = useState<Metric>("speed");
  const [runTimes, setRunTimes] = useState<RunTimes | null>(null);
  const [occupancy, setOccupancy] = useState<OccupancyProfile | null>(null);
  const [occupancyError, setOccupancyError] = useState<string | null>(null);

  // Escape closes the expanded map, which is what anything covering the viewport
  // should do. Bound only while expanded so it can't swallow Escape elsewhere.
  useEffect(() => {
    if (!mapExpanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMapExpanded(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mapExpanded]);

  useEffect(() => {
    const controller = new AbortController();
    fetchCoverage(controller.signal)
      .then(setCoverage)
      .catch(() => {
        // Non-fatal: coverage only annotates the header.
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);

    const to = new Date();
    // `days: null` means "all of it"; the API caps the span at 400 days.
    const from = filters.days === null ? new Date(to.getTime() - 399 * DAY_MS) : new Date(to.getTime() - filters.days * DAY_MS);

    fetchSpeedProfile(
      { from, to, binMeters: filters.binMeters, direction: filters.direction, todFrom: filters.todFrom, todTo: filters.todTo },
      controller.signal,
    )
      .then((next) => {
        setProfile(next);
        setError(null);
      })
      .catch((err: Error) => {
        if (err.name === "AbortError") return;
        setError(err.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [filters]);

  // Run times are their own request: they ignore the bin size, so changing it
  // shouldn't refetch them. Failure is non-fatal - the histogram just stays away.
  const { days, direction, todFrom, todTo } = filters;
  useEffect(() => {
    const controller = new AbortController();
    const to = new Date();
    const from = days === null ? new Date(to.getTime() - 399 * DAY_MS) : new Date(to.getTime() - days * DAY_MS);

    fetchRunTimes({ from, to, direction, todFrom, todTo }, controller.signal)
      .then(setRunTimes)
      .catch((err: Error) => {
        if (err.name === "AbortError") return;
        setRunTimes(null);
      });

    return () => controller.abort();
  }, [days, direction, todFrom, todTo]);

  // Occupancy is its own request too: it's per stop-to-stop segment, so the bin
  // size doesn't apply. Loaded regardless of the active measure so the toggle is
  // instant.
  useEffect(() => {
    const controller = new AbortController();
    const to = new Date();
    const from = days === null ? new Date(to.getTime() - 399 * DAY_MS) : new Date(to.getTime() - days * DAY_MS);

    fetchOccupancy({ from, to, direction, todFrom, todTo }, controller.signal)
      .then((next) => {
        setOccupancy(next);
        setOccupancyError(null);
      })
      .catch((err: Error) => {
        if (err.name === "AbortError") return;
        setOccupancyError(err.message);
      });

    return () => controller.abort();
  }, [days, direction, todFrom, todTo]);

  // The active measure, as spans the map, chart and stats all draw the same way.
  // Null while occupancy is still loading.
  const spans = useMemo(() => {
    if (metric === "speed") return profile ? speedSpans(profile) : null;
    return occupancy ? occupancySpans(occupancy) : null;
  }, [metric, profile, occupancy]);

  // Hovering either view highlights the other. The map keys on a physical stretch;
  // the chart only knows an x position, so map that back to the span covering it.
  const hoveredFromChart = useMemo(() => {
    if (hoveredChainageM === null || !spans) return null;
    return spanAt(spans, hoveredChainageM)?.stretchKey ?? null;
  }, [hoveredChainageM, spans]);

  const activeMapKey = hoveredKey ?? hoveredFromChart;

  const activeChainage = useMemo(() => {
    if (hoveredChainageM !== null) return hoveredChainageM;
    if (!hoveredKey || !spans) return null;
    const hit = spans.find((s) => s.stretchKey === hoveredKey);
    return hit ? (hit.startM + hit.endM) / 2 : null;
  }, [hoveredChainageM, hoveredKey, spans]);

  const stats = useMemo(() => {
    if (!spans || spans.length === 0) return null;
    // Sample-weighted, so this is the average over the whole line rather than an
    // average of per-span averages (which would over-weight sparse spans).
    const totalN = spans.reduce((sum, s) => sum + s.n, 0);
    const overall = spans.reduce((sum, s) => sum + s.value * s.n, 0) / totalN;
    const sorted = [...spans].sort((a, b) => a.value - b.value);
    return { overall, low: sorted[0], high: sorted[sorted.length - 1], totalN };
  }, [spans]);

  const backfillPending = coverage !== null && coverage.locatedRowCount < coverage.rowCount;

  return (
    <div className="analysis-page">
      <header className="analysis-header">
        <h1 className="analysis-title">Kansas City Streetcar Data Analysis</h1>
        <p className="analysis-sub">
          Measured from {coverage ? coverage.rowCount.toLocaleString() : "—"} stored
          position reports.
          {coverage?.firstSample && (
            <>
              {" "}
              Collected since {new Date(coverage.firstSample).toLocaleDateString()}.
            </>
          )}
        </p>
        {profile && (
          <p className="analysis-sub">
            Figures as of {new Date(profile.computedAt).toLocaleString()} &mdash; averages are
            recomputed a few times a day.
          </p>
        )}
        {backfillPending && (
          <p className="analysis-warning">
            {(coverage.rowCount - coverage.locatedRowCount).toLocaleString()} rows have not been located onto the route
            yet, so this is based on partial history.
          </p>
        )}
      </header>

      <SpeedFilters
        value={filters}
        onChange={setFilters}
        disabled={loading && !profile}
        metric={metric}
        onMetricChange={setMetric}
      />

      {error && <p className="analysis-error">{error}</p>}
      {metric === "occupancy" && occupancyError && <p className="analysis-error">{occupancyError}</p>}
      {metric === "occupancy" && !occupancy && !occupancyError && profile && (
        <p className="analysis-sub">Loading occupancy&hellip;</p>
      )}

      {/* Hold the previous render at reduced opacity while refetching - no skeleton,
          no layout jump. */}
      <div className="analysis-body" style={{ opacity: loading && profile ? 0.6 : 1 }}>
        {profile ? (
          <div className={mapExpanded ? "analysis-columns analysis-columns-expanded" : "analysis-columns"}>
            {/* The legend travels with the map into the expanded state - the ribbon
                encodes speed with colour alone, so it can never be on screen
                without its key. */}
            <div className={mapExpanded ? "map-column map-column-expanded" : "map-column"}>
              <div className="ribbon-wrap">
                <SpeedRibbonMap
                  spans={spans ?? []}
                  theme={theme}
                  hoveredKey={activeMapKey}
                  onHover={setHoveredKey}
                  expanded={mapExpanded}
                  metric={metric}
                />
                <button
                  type="button"
                  className="map-expand-btn"
                  aria-expanded={mapExpanded}
                  aria-label={mapExpanded ? "Shrink map" : "Expand map"}
                  onClick={() => setMapExpanded((v) => !v)}
                  title={mapExpanded ? "Shrink map (Esc)" : "Expand map"}
                >
                  {/* Corner brackets: pointing out to expand, in to shrink. */}
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    {mapExpanded ? (
                      <path d="M9 3v6H3M21 9h-6V3M15 21v-6h6M3 15h6v6" />
                    ) : (
                      <path d="M3 9V3h6M21 9V3h-6M15 21h6v-6M9 21H3v-6" />
                    )}
                  </svg>
                </button>
              </div>
              <SpeedLegend theme={theme} binMeters={profile.binMeters} metric={metric} />
            </div>
            <div className="chart-column">
              <SpeedProfileChart
                spans={spans ?? []}
                stops={profile.stops}
                routeLengthM={profile.routeLengthM}
                binMeters={profile.binMeters}
                theme={theme}
                hoveredChainageM={activeChainage}
                onHoverChainage={setHoveredChainageM}
                metric={metric}
              />
              {stats && (
                <div className="stat-row">
                  <div className="stat-tile">
                    <span className="stat-label">Overall average</span>
                    <span className="stat-value">{METRICS[metric].format(stats.overall)}</span>
                  </div>
                  <div className="stat-tile">
                    <span className="stat-label">{METRICS[metric].lowLabel}</span>
                    <span className="stat-value">{METRICS[metric].format(stats.low.value)}</span>
                    <span className="stat-note">{stats.low.place}</span>
                  </div>
                  <div className="stat-tile">
                    <span className="stat-label">{METRICS[metric].highLabel}</span>
                    <span className="stat-value">{METRICS[metric].format(stats.high.value)}</span>
                    <span className="stat-note">{stats.high.place}</span>
                  </div>
                  <div className="stat-tile">
                    <span className="stat-label">{METRICS[metric].samplesLabel}</span>
                    <span className="stat-value">{stats.totalN.toLocaleString()}</span>
                    <span className="stat-note">{METRICS[metric].samplesNote}</span>
                  </div>
                </div>
              )}
              {runTimes && <RunTimeHistogram runTimes={runTimes} theme={theme} />}
              <SpeedTable metric={metric} profile={profile} occupancy={occupancy} />
            </div>
          </div>
        ) : (
          !error && <p className="analysis-sub">Loading speed history&hellip;</p>
        )}
      </div>
    </div>
  );
}
