import { useMemo, useState } from "react";
import { METRICS, toMph, type Metric } from "../../lib/metrics.js";
import { DIRECTION_LABELS } from "../../lib/tripDirection.js";
import type { OccupancyProfile, SpeedProfile } from "../../types/analysis.js";

// The map encodes the measure with colour alone, so the values have to be reachable
// without hovering and without distinguishing hues. This is that twin: the same
// data as plain text, sortable, and the accessible fallback the ribbon leans on.
// Speed rows are distance bins; occupancy rows are stop-to-stop segments.

type SortKey = "position" | "value" | "samples";

interface SpeedTableProps {
  metric: Metric;
  profile: SpeedProfile;
  occupancy: OccupancyProfile | null;
}

function nearestStop(profile: SpeedProfile, distM: number): string {
  let best = profile.stops[0];
  for (const stop of profile.stops) {
    if (Math.abs(stop.distM - distM) < Math.abs(best.distM - distM)) best = stop;
  }
  return best.name;
}

const SORT_LABELS: Record<Metric, Record<SortKey, string>> = {
  speed: { position: "Position", value: "Slowest first", samples: "Most samples" },
  occupancy: { position: "Position", value: "Fullest first", samples: "Most trips" },
};

export default function SpeedTable({ metric, profile, occupancy }: SpeedTableProps) {
  const [open, setOpen] = useState(false);
  const [sort, setSort] = useState<SortKey>("position");

  const speedRows = useMemo(() => {
    const sorted = [...profile.bins];
    sorted.sort((a, b) => {
      if (sort === "value") return a.meanMps - b.meanMps;
      if (sort === "samples") return b.n - a.n;
      return a.chainageM - b.chainageM || a.direction - b.direction;
    });
    return sorted;
  }, [profile, sort]);

  const occupancyRows = useMemo(() => {
    const sorted = [...(occupancy?.segments ?? [])];
    sorted.sort((a, b) => {
      if (sort === "value") return b.meanOccupancy - a.meanOccupancy;
      if (sort === "samples") return b.n - a.n;
      return a.startM - b.startM || a.direction - b.direction;
    });
    return sorted;
  }, [occupancy, sort]);

  const count = metric === "speed" ? speedRows.length : occupancyRows.length;
  const noun = metric === "speed" ? "stretches" : "segments";

  return (
    <section className="table-view">
      <button type="button" className="table-toggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {open ? "Hide" : "Show"} data table ({count} {noun})
      </button>

      {open && (
        <>
          <div className="table-sort">
            <span className="filter-label">Sort by</span>
            <div className="segmented">
              {(Object.entries(SORT_LABELS[metric]) as [SortKey, string][]).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={sort === key ? "seg seg-active" : "seg"}
                  aria-pressed={sort === key}
                  onClick={() => setSort(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="table-scroll">
            {metric === "speed" ? (
              <table className="data-table">
                <caption className="visually-hidden">
                  Average streetcar speed per {profile.binMeters} metre stretch of route, by direction
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Position</th>
                    <th scope="col">Nearest stop</th>
                    <th scope="col">Direction</th>
                    <th scope="col">Speed</th>
                    <th scope="col">Median</th>
                    <th scope="col">Stopped</th>
                    <th scope="col">Samples</th>
                  </tr>
                </thead>
                <tbody>
                  {speedRows.map((bin) => (
                    <tr key={`${bin.path}|${bin.bin}|${bin.direction}`}>
                      <td className="num">{(bin.chainageM / 1000).toFixed(2)} km</td>
                      <td>{nearestStop(profile, bin.chainageM)}</td>
                      <td>{DIRECTION_LABELS[bin.direction]}</td>
                      <td className="num">{METRICS.speed.format(toMph(bin.meanMps))}</td>
                      <td className="num">{METRICS.speed.format(toMph(bin.medianMps))}</td>
                      <td className="num">{Math.round(bin.stoppedShare * 100)}%</td>
                      <td className="num">{bin.n}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <table className="data-table">
                <caption className="visually-hidden">
                  Average streetcar occupancy per stop-to-stop segment, by direction
                </caption>
                <thead>
                  <tr>
                    <th scope="col">From</th>
                    <th scope="col">To</th>
                    <th scope="col">Direction</th>
                    <th scope="col">Occupancy</th>
                    <th scope="col">Median</th>
                    <th scope="col">Trips</th>
                  </tr>
                </thead>
                <tbody>
                  {occupancyRows.map((seg) => (
                    <tr key={`${seg.direction}|${seg.segment}`}>
                      <td>{seg.fromStop}</td>
                      <td>{seg.toStop}</td>
                      <td>{DIRECTION_LABELS[seg.direction]}</td>
                      <td className="num">{METRICS.occupancy.format(seg.meanOccupancy)}</td>
                      <td className="num">{METRICS.occupancy.format(seg.medianOccupancy)}</td>
                      <td className="num">{seg.n}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </section>
  );
}
