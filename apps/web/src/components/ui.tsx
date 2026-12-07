import type { ReactNode } from "react";
import { fmt, lowCoverage } from "../util";

export function Covered({ value, coverage, unit, digits = 0 }: { value: number | null | undefined; coverage?: number | null; unit?: string; digits?: number }) {
  const low = lowCoverage(coverage);
  return (
    <span className={low ? "low-coverage" : undefined} title={coverage != null ? `known for ${Math.round(coverage * 100)}% of energy` : undefined}>
      {fmt(value, digits)}
      {unit && value != null ? ` ${unit}` : ""}
      {low && <sup>~</sup>}
    </span>
  );
}

export function Stat({ label, children, sub }: { label: string; children: ReactNode; sub?: ReactNode }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{children}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  );
}

export function Section({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="card">
      <div className="card-head">
        <h2>{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

export function ErrorLine({ error }: { error: string | null }) {
  return error ? <p className="error">{error}</p> : null;
}

/** Simple SVG line chart: series share an x domain of dates. */
export function LineChart({
  series,
  height = 160,
  unit,
}: {
  series: { name: string; points: { date: string; value: number }[]; className: string; dots?: boolean }[];
  height?: number;
  unit?: string;
}) {
  const all = series.flatMap((s) => s.points);
  if (all.length < 2) return <p className="muted">Not enough data for a chart yet.</p>;
  const xs = all.map((p) => Date.parse(p.date));
  const ys = all.map((p) => p.value);
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
  let [y0, y1] = [Math.min(...ys), Math.max(...ys)];
  const pad = (y1 - y0) * 0.1 || 1;
  y0 -= pad;
  y1 += pad;
  const W = 600;
  const H = height;
  const L = 44;
  const B = 18;
  const sx = (d: string) => L + ((Date.parse(d) - x0) / (x1 - x0 || 1)) * (W - L - 8);
  const sy = (v: number) => 6 + (1 - (v - y0) / (y1 - y0)) * (H - B - 6);
  const ticks = [y0 + pad, (y0 + y1) / 2, y1 - pad];
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label={series.map((s) => s.name).join(", ")}>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={L} x2={W - 8} y1={sy(t)} y2={sy(t)} className="grid" />
          <text x={L - 6} y={sy(t) + 4} textAnchor="end" className="axis">
            {fmt(t, 1)}
          </text>
        </g>
      ))}
      <text x={L} y={H - 4} className="axis">
        {new Date(x0).toISOString().slice(5, 10)}
      </text>
      <text x={W - 8} y={H - 4} textAnchor="end" className="axis">
        {new Date(x1).toISOString().slice(5, 10)}
      </text>
      {series.map((s) => (
        <g key={s.name} className={s.className}>
          <polyline fill="none" points={s.points.map((p) => `${sx(p.date)},${sy(p.value)}`).join(" ")} />
          {s.dots && s.points.map((p) => <circle key={p.date} cx={sx(p.date)} cy={sy(p.value)} r={2.5} />)}
        </g>
      ))}
      {unit && (
        <text x={4} y={12} className="axis">
          {unit}
        </text>
      )}
    </svg>
  );
}

export function Bars({ values, labels, height = 80 }: { values: number[]; labels?: string[]; height?: number }) {
  const max = Math.max(1, ...values);
  const w = 100 / values.length;
  return (
    <svg viewBox={`0 0 100 ${height / 4}`} preserveAspectRatio="none" className="bars" role="img">
      {values.map((v, i) => (
        <rect key={i} x={i * w + w * 0.1} width={w * 0.8} y={(1 - v / max) * (height / 4)} height={(v / max) * (height / 4)}>
          <title>{`${labels?.[i] ?? i}: ${fmt(v)}`}</title>
        </rect>
      ))}
    </svg>
  );
}
