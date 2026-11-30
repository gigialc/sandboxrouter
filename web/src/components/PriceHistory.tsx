"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { site } from "@/lib/site";

const usd = (n: number) => `$${n.toFixed(n < 0.1 ? 4 : 3)}`;
const DAY = 86_400_000;
const at = (iso: string) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const HEIGHT = 220;
const TOP = 16;
const BOTTOM = 28;
const LEFT = 46;
const RIGHT = 16;

/** A round axis maximum above `v`, and four even ticks up to it. */
function axis(v: number) {
  const unit = 10 ** Math.floor(Math.log10(v));
  const top = [1, 1.2, 1.6, 2, 3, 4, 6, 8, 10].map((m) => m * unit).find((t) => t >= v * 1.25)!;
  return { top, ticks: [0.25, 0.5, 0.75, 1].map((f) => Math.round(top * f * 1e6) / 1e6) };
}

/**
 * The price of sandbox compute over time, as one line: the median list price per vCPU-hour, which moves only
 * when a provider changes its price.
 */
export function PriceHistory() {
  const trend = site.priceTrend;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => setWidth(Math.max(280, Math.round(el.clientWidth)));
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  if (trend.length < 2) return null;
  const dates = trend.map((t) => at(t.date));
  const start = dates[0];
  const end = Math.max(dates[dates.length - 1] + DAY, at(site.generatedAt));
  const first = trend[0].vcpuHourUsd;
  const now = trend[trend.length - 1].vcpuHourUsd;
  const change = (now - first) / first;
  const moved = Math.abs(change) >= 0.0005;
  const { top, ticks } = axis(Math.max(...trend.map((t) => t.vcpuHourUsd)));
  const base = HEIGHT - BOTTOM;
  const x = (ms: number) => LEFT + ((ms - start) / (end - start)) * (width - LEFT - RIGHT);
  const y = (v: number) => base - (v / top) * (base - TOP);

  // Stepped: a price holds until the next entry.
  let line = "";
  trend.forEach((t, i) => {
    const until = i + 1 < trend.length ? dates[i + 1] : end;
    line += `${i ? "L" : "M"}${x(dates[i]).toFixed(1)},${y(t.vcpuHourUsd).toFixed(1)}L${x(until).toFixed(1)},${y(t.vcpuHourUsd).toFixed(1)}`;
  });
  const area = `${line}L${x(end).toFixed(1)},${base}L${x(start).toFixed(1)},${base}Z`;

  const weeks = Math.max(1, Math.ceil((end - start) / (7 * DAY) / 5));
  const xTicks = Array.from({ length: Math.floor((end - start) / (weeks * 7 * DAY)) + 1 }, (_, i) => start + i * weeks * 7 * DAY);
  const inside = hover !== null && hover >= LEFT && hover <= width - RIGHT;
  const hoverMs = inside ? start + ((hover - LEFT) / (width - LEFT - RIGHT)) * (end - start) : 0;
  const point = inside ? trend[Math.max(0, dates.findLastIndex((d) => d <= hoverMs))] : undefined;

  return (
    <div>
      <div className="text-[11px] uppercase tracking-[0.12em] text-muted">Price over time</div>
      <div className="mt-2 flex flex-wrap items-end gap-x-3 gap-y-1">
        <span className="font-mono text-[40px] leading-none tnum text-ink">{usd(now)}</span>
        <span className="text-[14px] text-muted">per vCPU-hour, median</span>
        <span className="font-mono text-[14px] tnum text-ink">
          {moved ? `${change < 0 ? "▼" : "▲"} ${Math.abs(change * 100).toFixed(1)}%` : "0.0%"}
        </span>
        <span className="text-[14px] text-muted">since {day(start)}</span>
      </div>
      <p className="mt-2 text-[13px] text-muted">
        {moved ? `Up from ${usd(first)} when we began tracking.`.replace("Up", change < 0 ? "Down" : "Up") : "No provider has changed its list price since we began tracking."}
      </p>

      <div
        ref={box}
        className="relative mt-6"
        onMouseMove={(e) => setHover(e.clientX - e.currentTarget.getBoundingClientRect().left)}
        onMouseLeave={() => setHover(null)}
      >
        <svg
          width={width}
          height={HEIGHT}
          role="img"
          aria-label={`Median list price per vCPU-hour of sandbox compute from ${day(start)} to ${day(end)}: ${usd(first)} at the start, ${usd(now)} now.`}
          className="block"
        >
          {ticks.map((t) => (
            <g key={t}>
              <line x1={LEFT} x2={width - RIGHT} y1={y(t)} y2={y(t)} className="stroke-line" strokeWidth="1" />
              <text x={LEFT - 8} y={y(t) + 3} textAnchor="end" className="fill-muted font-mono text-[10px]">${t}</text>
            </g>
          ))}
          {xTicks.map((t) => (
            <text key={t} x={x(t)} y={HEIGHT - 8} textAnchor={t === start ? "start" : "middle"} className="fill-muted font-mono text-[10px]">{day(t)}</text>
          ))}
          <path d={area} className="fill-accent opacity-10" />
          <line x1={LEFT} x2={width - RIGHT} y1={base} y2={base} className="stroke-line-2" strokeWidth="1" />
          <path d={line} fill="none" strokeWidth="2" strokeLinejoin="round" className="stroke-accent" />
          {point && (
            <>
              <line x1={x(hoverMs)} x2={x(hoverMs)} y1={TOP} y2={base} className="stroke-line-2" strokeWidth="1" />
              <circle cx={x(hoverMs)} cy={y(point.vcpuHourUsd)} r="4" className="fill-accent" stroke="var(--bg)" strokeWidth="2" />
            </>
          )}
        </svg>
        {point && hover !== null && (
          <div
            className="pointer-events-none absolute z-10 w-max max-w-[240px] rounded-md border border-line bg-panel px-3 py-2 text-[12px] shadow-sm"
            style={{ left: Math.min(hover + 12, Math.max(0, width - 200)), top: Math.max(0, y(point.vcpuHourUsd) - 78) }}
          >
            <div className="text-muted">{day(hoverMs)}</div>
            <div className="mt-0.5 font-mono tnum text-ink">
              {usd(point.vcpuHourUsd)} <span className="text-muted">per vCPU-hour</span>
            </div>
            <div className="text-muted">{point.providers} providers tracked</div>
          </div>
        )}
      </div>

      <p className="mt-3 max-w-3xl text-[11px] leading-5 text-muted">
        The median list price per vCPU-hour across the providers we track, for a {site.priceSpread.size.vcpu} vCPU / {site.priceSpread.size.memoryGb} GB
        sandbox with every core busy. The line moves only when a provider changes its price: adding a provider does not move it, and a
        correction of ours is applied to the whole line.{" "}
        <Link href="/methodology#spread" className="underline underline-offset-2">How it&apos;s made</Link>
      </p>
    </div>
  );
}
