"use client";

import { useEffect, useRef, useState } from "react";
import { per1000, type MarketPoint } from "@/lib/market";

const DAY = 86_400_000;
const at = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const HEIGHT = 220;
const TOP = 16;
const BOTTOM = 28;
const LEFT = 52;
const RIGHT = 16;

/** The market price as a line: one point per day measured. */
export function MarketChart({ series }: { series: MarketPoint[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [active, setActive] = useState<number | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => setWidth(Math.max(280, Math.round(el.clientWidth)));
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const dates = series.map((p) => at(p.date));
  const start = dates[0];
  const end = Math.max(dates[dates.length - 1], start + DAY);
  const values = series.map((p) => p.usd);
  // A padded range, not a zero baseline: the line is for reading change.
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const pad = Math.max((hi - lo) * 0.25, hi * 0.05);
  const min = Math.max(0, lo - pad);
  const max = hi + pad;
  const base = HEIGHT - BOTTOM;
  const x = (ms: number) => LEFT + ((ms - start) / (end - start)) * (width - LEFT - RIGHT);
  const y = (v: number) => base - ((v - min) / (max - min)) * (base - TOP);
  const line = series.map((p, i) => `${i ? "L" : "M"}${x(dates[i]).toFixed(1)},${y(p.usd).toFixed(1)}`).join("");
  const ticks = [0, 1 / 3, 2 / 3, 1].map((f) => min + (max - min) * f);
  const every = Math.max(1, Math.ceil(series.length / 6));
  const point = active !== null ? series[active] : undefined;

  return (
    <div
      ref={box}
      className="relative"
      onMouseMove={(e) => {
        const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
        let nearest = 0;
        dates.forEach((d, i) => {
          if (Math.abs(x(d) - px) < Math.abs(x(dates[nearest]) - px)) nearest = i;
        });
        setActive(nearest);
      }}
      onMouseLeave={() => setActive(null)}
    >
      <svg
        width={width}
        height={HEIGHT}
        role="img"
        aria-label={`Market price of the sandbox basket per 1,000 runs, ${day(start)} to ${day(end)}: ${per1000(values[0])} at the start, ${per1000(values[values.length - 1])} now.`}
        className="block"
      >
        {ticks.map((t) => (
          <g key={t}>
            <line x1={LEFT} x2={width - RIGHT} y1={y(t)} y2={y(t)} className="stroke-line" strokeWidth="1" />
            <text x={LEFT - 8} y={y(t) + 3} textAnchor="end" className="fill-muted font-mono text-[10px]">{per1000(t)}</text>
          </g>
        ))}
        {series.map((p, i) =>
          i % every === 0 || i === series.length - 1 ? (
            <text key={p.date} x={x(dates[i])} y={HEIGHT - 8} textAnchor={i === 0 ? "start" : i === series.length - 1 ? "end" : "middle"} className="fill-muted font-mono text-[10px]">
              {day(dates[i])}
            </text>
          ) : null,
        )}
        <path d={line} fill="none" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" className="stroke-accent" />
        {series.length <= 40 && series.map((p, i) => <circle key={p.date} cx={x(dates[i])} cy={y(p.usd)} r="3" className="fill-accent" stroke="var(--bg)" strokeWidth="1.5" />)}
        {point && active !== null && (
          <>
            <line x1={x(dates[active])} x2={x(dates[active])} y1={TOP} y2={base} className="stroke-line-2" strokeWidth="1" />
            <circle cx={x(dates[active])} cy={y(point.usd)} r="5" className="fill-accent" stroke="var(--bg)" strokeWidth="2" />
          </>
        )}
      </svg>
      {point && active !== null && (
        <div
          className="pointer-events-none absolute z-10 w-max max-w-[240px] rounded-md border border-line bg-panel px-3 py-2 text-[12px] shadow-sm"
          style={{ left: Math.min(x(dates[active]) + 12, Math.max(0, width - 200)), top: Math.max(0, y(point.usd) - 78) }}
        >
          <div className="text-muted">{day(dates[active])}</div>
          <div className="mt-0.5 font-mono tnum text-ink">
            {per1000(point.usd)} <span className="text-muted">per 1,000 runs</span>
          </div>
          <div className="text-muted">{point.providers} providers measured</div>
        </div>
      )}
    </div>
  );
}
