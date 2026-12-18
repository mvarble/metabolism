// Small hand-rolled SVG charts. Thin marks, rounded data-ends, recessive grid,
// one y-axis, hover tooltips, legends for ≥2 series (dataviz method).
import { useEffect, useRef, useState, type ReactNode } from 'react';

interface Tip {
  x: number;
  y: number;
  content: ReactNode;
}

function niceTicks(min: number, max: number, count = 4): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (min === max) {
    min -= 1;
    max += 1;
  }
  const span = max - min;
  const step0 = span / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) ?? 10 * mag;
  const out: number[] = [];
  // Extend to the first tick at or above max so marks never exceed the plot.
  for (let v = Math.floor(min / step) * step; ; v += step) {
    out.push(Math.round(v * 1000) / 1000);
    if (v >= max - 1e-9) break;
  }
  return out;
}

const PAD = { l: 40, r: 10, t: 10, b: 24 };

function useTip() {
  const [tip, setTip] = useState<Tip | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  // Draw in CSS pixels so text stays legible at any container width.
  const [W, setW] = useState(640);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(240, Math.round(e!.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const show = (e: { clientX: number; clientY: number }, content: ReactNode) => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const x = Math.min(Math.max(e.clientX - r.left + 12, 0), r.width - 160);
    setTip({ x, y: e.clientY - r.top - 10, content });
  };
  return { tip, ref, show, hide: () => setTip(null), W };
}

export interface BarDatum {
  label: string;
  value: number | null;
  /** Rendered de-emphasised (e.g. incomplete day). */
  faint?: boolean;
  tip?: ReactNode;
}

/** Single-series bars with an optional reference line (e.g. TDEE). */
export function BarChart({ data, height = 180, refLine, refLabel, color = 'var(--series-1)', unit = '', ariaLabel }: { data: BarDatum[]; height?: number; refLine?: number | null; refLabel?: string; color?: string; unit?: string; ariaLabel: string }) {
  const { tip, ref, show, hide, W } = useTip();
  const vals = data.map((d) => d.value ?? 0);
  const max = Math.max(...vals, refLine ?? 0, 1);
  const ticks = niceTicks(0, max * 1.02);
  const top = ticks.at(-1) ?? max;
  const ih = height - PAD.t - PAD.b;
  const iw = W - PAD.l - PAD.r;
  const bw = iw / Math.max(data.length, 1);
  const y = (v: number) => PAD.t + ih - (v / top) * ih;
  const labelEvery = Math.ceil(data.length / Math.max(3, Math.floor(W / 55)));
  return (
    <div className="chart" ref={ref} onMouseLeave={hide}>
      <svg viewBox={`0 0 ${W} ${height}`} role="img" aria-label={ariaLabel}>
        <g className="axis">
          {ticks.map((t) => (
            <g key={t}>
              <line className="gridline" x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} />
              <text x={PAD.l - 6} y={y(t) + 4} textAnchor="end">{t.toLocaleString()}</text>
            </g>
          ))}
          {data.map((d, i) => (i % labelEvery === 0 ? <text key={d.label} x={PAD.l + bw * i + bw / 2} y={height - 6} textAnchor="middle">{d.label}</text> : null))}
        </g>
        {data.map((d, i) => {
          if (d.value == null || d.value <= 0) return null;
          const x = PAD.l + bw * i + Math.max(1, bw * 0.15);
          const w = Math.max(2, bw * 0.7);
          const h = Math.max(1, PAD.t + ih - y(d.value));
          const r = Math.min(4, w / 2, h);
          return (
            <path
              key={d.label + i}
              d={`M${x},${PAD.t + ih} v${-(h - r)} q0,${-r} ${r},${-r} h${w - 2 * r} q${r},0 ${r},${r} v${h - r} z`}
              fill={color}
              opacity={d.faint ? 0.4 : 1}
            />
          );
        })}
        {refLine != null && (
          <g>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(refLine)} y2={y(refLine)} stroke="var(--text-2)" strokeDasharray="4 4" strokeWidth={1.5} />
            {refLabel && <text x={W - PAD.r} y={y(refLine) - 4} textAnchor="end" fontSize={11} fill="var(--text-2)">{refLabel}</text>}
          </g>
        )}
        {data.map((d, i) => (
          <rect
            key={`hit${i}`}
            x={PAD.l + bw * i}
            y={PAD.t}
            width={bw}
            height={ih}
            fill="transparent"
            onMouseMove={(e) => show(e, d.tip ?? <><b>{d.label}</b><br />{d.value == null ? 'no data' : `${Math.round(d.value).toLocaleString()} ${unit}`}</>)}
            onClick={(e) => show(e, d.tip ?? <><b>{d.label}</b><br />{d.value == null ? 'no data' : `${Math.round(d.value).toLocaleString()} ${unit}`}</>)}
          />
        ))}
      </svg>
      {tip && <div className="tooltip" style={{ left: tip.x, top: tip.y }}>{tip.content}</div>}
    </div>
  );
}

/** Weight: raw points (dots) + EWMA trend (line). Two series → legend. */
export function TrendChart({ points, height = 200, unit = 'kg' }: { points: { date: string; value: number | null; trend: number | null }[]; height?: number; unit?: string }) {
  const { tip, ref, show, hide, W } = useTip();
  const vals = points.flatMap((p) => [p.value, p.trend]).filter((v): v is number => v != null);
  if (!vals.length) return <p className="muted">No data yet.</p>;
  const ticks = niceTicks(Math.min(...vals) - 0.5, Math.max(...vals) + 0.5);
  const lo = ticks[0] ?? Math.min(...vals);
  const hi = ticks.at(-1) ?? Math.max(...vals);
  const ih = height - PAD.t - PAD.b;
  const iw = W - PAD.l - PAD.r;
  const x = (i: number) => PAD.l + (points.length <= 1 ? iw / 2 : (i / (points.length - 1)) * iw);
  const y = (v: number) => PAD.t + ih - ((v - lo) / (hi - lo || 1)) * ih;
  const trendPath = points.map((p, i) => (p.trend == null ? null : `${x(i)},${y(p.trend)}`)).filter(Boolean).join(' L');
  const labelEvery = Math.ceil(points.length / Math.max(3, Math.floor(W / 90)));
  return (
    <div className="chart" ref={ref} onMouseLeave={hide}>
      <div className="legend">
        <span><i style={{ background: 'var(--series-1)', borderRadius: 999 }} />Weigh-ins</span>
        <span><i style={{ background: 'var(--series-2)', height: 3 }} />Trend (EWMA)</span>
      </div>
      <svg viewBox={`0 0 ${W} ${height}`} role="img" aria-label="Weight and trend">
        <g className="axis">
          {ticks.map((t) => (
            <g key={t}>
              <line className="gridline" x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} />
              <text x={PAD.l - 6} y={y(t) + 4} textAnchor="end">{t}</text>
            </g>
          ))}
          {points.map((p, i) => (i % labelEvery === 0 ? <text key={p.date} x={x(i)} y={height - 6} textAnchor="middle">{p.date.slice(5)}</text> : null))}
        </g>
        {trendPath && <path d={`M${trendPath}`} fill="none" stroke="var(--series-2)" strokeWidth={2} strokeLinejoin="round" />}
        {points.map((p, i) => (p.value == null ? null : <circle key={p.date} cx={x(i)} cy={y(p.value)} r={4} fill="var(--series-1)" stroke="var(--surface)" strokeWidth={2} />))}
        {points.map((p, i) => (
          <rect key={`h${i}`} x={x(i) - iw / points.length / 2} y={PAD.t} width={Math.max(iw / points.length, 8)} height={ih} fill="transparent"
            onMouseMove={(e) => show(e, <><b>{p.date}</b><br />{p.value != null && <>Weigh-in {p.value.toFixed(1)} {unit}<br /></>}{p.trend != null && <>Trend {p.trend.toFixed(2)} {unit}</>}</>)} />
        ))}
      </svg>
      {tip && <div className="tooltip" style={{ left: tip.x, top: tip.y }}>{tip.content}</div>}
    </div>
  );
}

export interface StackSeries {
  key: string;
  label: string;
  color: string;
}

/** 100%-stacked horizontal bars per row (macro split), 2px gaps between segments. */
export function StackedRows({ rows, series }: { rows: { label: string; values: Record<string, number> }[]; series: StackSeries[] }) {
  const { tip, ref, show, hide } = useTip();
  return (
    <div className="chart" ref={ref} onMouseLeave={hide}>
      <div className="legend">{series.map((s) => <span key={s.key}><i style={{ background: s.color }} />{s.label}</span>)}</div>
      <div className="stack">
        {rows.map((r) => {
          const total = series.reduce((a, s) => a + (r.values[s.key] ?? 0), 0) || 1;
          return (
            <div key={r.label} className="row" style={{ gap: 8 }}>
              <span className="muted" style={{ width: 70, fontSize: 12 }}>{r.label}</span>
              <div className="grow" style={{ display: 'flex', gap: 2, height: 14 }}>
                {series.map((s) => {
                  const v = r.values[s.key] ?? 0;
                  if (v <= 0) return null;
                  return (
                    <span key={s.key} style={{ width: `${(v / total) * 100}%`, background: s.color, borderRadius: 4 }}
                      onMouseMove={(e) => show(e, <><b>{r.label}</b><br />{s.label}: {Math.round((v / total) * 100)}%</>)} />
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      {tip && <div className="tooltip" style={{ left: tip.x, top: tip.y }}>{tip.content}</div>}
    </div>
  );
}

export function Coverage({ c }: { c: number | null | undefined }) {
  if (c == null || c >= 0.995) return null;
  return <span className={c < 0.8 ? 'badge warn' : 'badge'} title="Share of logged energy for which this value is known">{Math.round(c * 100)}% known</span>;
}
