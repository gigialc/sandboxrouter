"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { site } from "@/lib/site";

const usd = (n: number) => `$${n.toFixed(n < 0.1 ? 4 : 3)}`;
const DAY = 86_400_000;
const at = (iso: string) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const TICKS = [0.005, 0.01, 0.02, 0.05, 0.1, 0.2];
const LO = Math.log(0.0025);
const HI = Math.log(0.25);
const HEIGHT = 300;
const TOP = 14;
const BOTTOM = 28;
const LEFT = 46;

const middle = (values: number[]) => {
  const s = [...values].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/**
 * The price of sandbox compute over time: one stepped line per provider from the day we began tracking it, and
 * the median across the providers tracked that day. Per vCPU-hour, on a logarithmic axis.
 */
export function PriceHistory() {
  const history = site.priceHistory;
  const names = useMemo(() => new Map(site.priceSpread.rows.map((r) => [r.provider, r.name])), []);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => setWidth(Math.max(280, Math.round(el.clientWidth)));
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const model = useMemo(() => {
    if (history.length < 2) return null;
    const dates = history.map((e) => at(e.date));
    const start = dates[0];
    const end = Math.max(dates[dates.length - 1] + DAY, at(site.generatedAt));
    // Per vCPU: the recorded price is for 2 vCPU.
    const perVcpu = history.map((e) => Object.fromEntries(Object.entries(e.prices).map(([id, p]) => [id, p / site.priceSpread.size.vcpu])));
    const medians = perVcpu.map((p) => middle(Object.values(p)));
    const ids = [...new Set(perVcpu.flatMap((p) => Object.keys(p)))];
    let changes = 0;
    for (let i = 1; i < perVcpu.length; i++) for (const id of Object.keys(perVcpu[i])) if (id in perVcpu[i - 1] && perVcpu[i - 1][id] !== perVcpu[i][id]) changes++;
    return { dates, start, end, perVcpu, medians, ids, changes };
  }, [history]);

  if (!model) return null;
  const { dates, start, end, perVcpu, medians, ids, changes } = model;
  const right = width < 520 ? 12 : 104;
  const x = (ms: number) => LEFT + ((ms - start) / (end - start)) * (width - LEFT - right);
  const y = (v: number) => TOP + (1 - (Math.log(v) - LO) / (HI - LO)) * (HEIGHT - TOP - BOTTOM);

  /** A stepped path through an entry-by-entry series; gaps (a provider not listed that day) break the line. */
  const steps = (value: (i: number) => number | undefined) => {
    let d = "";
    let open = false;
    for (let i = 0; i < dates.length; i++) {
      const v = value(i);
      if (v === undefined) {
        open = false;
        continue;
      }
      const until = i + 1 < dates.length ? dates[i + 1] : end;
      d += `${open ? "L" : "M"}${x(dates[i]).toFixed(1)},${y(v).toFixed(1)}L${x(until).toFixed(1)},${y(v).toFixed(1)}`;
      open = true;
    }
    return d;
  };

  const last = perVcpu[perVcpu.length - 1];
  const ranked = Object.entries(last).sort((a, b) => a[1] - b[1]);
  const cheapest = ranked[0];
  const dearest = ranked[ranked.length - 1];
  const median = medians[medians.length - 1];

  // What the pointer is over: the entry in force at that date, and the provider line nearest to it.
  let entry = -1;
  let near: string | undefined;
  if (hover && hover.x >= LEFT && hover.x <= width - right) {
    const ms = start + ((hover.x - LEFT) / (width - LEFT - right)) * (end - start);
    entry = dates.findLastIndex((d) => d <= ms);
    let best = 12;
    for (const [id, v] of Object.entries(perVcpu[entry] ?? {})) {
      const gap = Math.abs(y(v) - hover.y);
      if (gap < best) {
        best = gap;
        near = id;
      }
    }
  }
  const since = (id: string) => history.find((e) => id in e.prices)!.date;
  const xTicks = Array.from({ length: Math.floor((end - start) / (7 * DAY)) + 1 }, (_, i) => start + i * 7 * DAY);

  return (
    <div>
      <div className="text-[11px] uppercase tracking-[0.12em] text-muted">Price over time</div>
      <p className="mt-2 max-w-3xl text-[14px] leading-6 text-ink">
        {changes === 0
          ? `No provider has changed its list price since we began tracking on ${day(start)}.`
          : `${changes} list price ${changes === 1 ? "change" : "changes"} since we began tracking on ${day(start)}.`}{" "}
        <span className="text-muted">
          The median is {usd(median)} per vCPU-hour across {ranked.length} providers.
        </span>
      </p>

      <div
        ref={box}
        className="relative mt-4"
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setHover({ x: e.clientX - r.left, y: e.clientY - r.top });
        }}
        onMouseLeave={() => setHover(null)}
      >
        <svg
          width={width}
          height={HEIGHT}
          role="img"
          aria-label={`List price per vCPU-hour of ${ids.length} sandbox providers from ${day(start)} to ${day(end)}. The median is ${usd(median)}; ${changes} price changes were recorded.`}
          className="block"
        >
          {TICKS.map((t) => (
            <g key={t}>
              <line x1={LEFT} x2={width - right} y1={y(t)} y2={y(t)} className="stroke-line" strokeWidth="1" />
              <text x={LEFT - 8} y={y(t) + 3} textAnchor="end" className="fill-muted font-mono text-[10px]">${t}</text>
            </g>
          ))}
          {xTicks.map((t) => (
            <text key={t} x={x(t)} y={HEIGHT - 8} textAnchor={t === start ? "start" : "middle"} className="fill-muted font-mono text-[10px]">{day(t)}</text>
          ))}
          <line x1={LEFT} x2={width - right} y1={HEIGHT - BOTTOM} y2={HEIGHT - BOTTOM} className="stroke-line-2" strokeWidth="1" />

          {ids.map((id) => (
            <path key={id} d={steps((i) => perVcpu[i][id])} fill="none" strokeWidth="1" className={`stroke-muted ${near ? "opacity-20" : "opacity-40"}`} />
          ))}
          {/* A dot where tracking of each provider begins. */}
          {ids.map((id) => {
            const i = perVcpu.findIndex((p) => id in p);
            return <circle key={id} cx={x(dates[i])} cy={y(perVcpu[i][id])} r="2" className={`fill-muted ${near ? "opacity-20" : "opacity-60"}`} />;
          })}
          <path d={steps((i) => medians[i])} fill="none" strokeWidth="2" strokeLinejoin="round" className="stroke-accent" />
          {near && <path d={steps((i) => perVcpu[i][near])} fill="none" strokeWidth="2" className="stroke-ink" />}
          {entry >= 0 && hover && <line x1={hover.x} x2={hover.x} y1={TOP} y2={HEIGHT - BOTTOM} className="stroke-line-2" strokeWidth="1" />}

          {right > 20 && (
            <g className="text-[11px]">
              <text x={width - right + 8} y={y(median) + 4} className="fill-ink">Median</text>
              <text x={width - right + 8} y={y(dearest[1]) + 4} className="fill-muted">{names.get(dearest[0]) ?? dearest[0]}</text>
              <text x={width - right + 8} y={y(cheapest[1]) + 4} className="fill-muted">{names.get(cheapest[0]) ?? cheapest[0]}</text>
            </g>
          )}
        </svg>

        {entry >= 0 && hover && (
          <div
            className="pointer-events-none absolute z-10 w-max max-w-[240px] rounded-md border border-line bg-panel px-3 py-2 text-[12px] shadow-sm"
            style={{ left: Math.min(hover.x + 12, Math.max(0, width - 220)), top: Math.max(0, hover.y - 76) }}
          >
            <div className="text-muted">Since {day(dates[entry])}</div>
            <div className="mt-0.5 font-mono tnum text-ink">
              {usd(medians[entry])} <span className="text-muted">median of {Object.keys(perVcpu[entry]).length}</span>
            </div>
            {near && (
              <div className="mt-1 border-t border-line pt-1">
                <div className="text-ink">{names.get(near) ?? near}</div>
                <div className="font-mono tnum text-ink">
                  {usd(perVcpu[entry][near])} <span className="text-muted">per vCPU-hour</span>
                </div>
                <div className="text-muted">Tracked since {day(at(since(near)))}</div>
              </div>
            )}
          </div>
        )}
      </div>

      <p className="mt-3 max-w-3xl text-[11px] leading-5 text-muted">
        One line per provider, starting the day we began tracking it; the orange line is the median of the providers tracked that day, so it
        moves when a provider is added as well as when a price changes. Prices are list prices for a {site.priceSpread.size.vcpu} vCPU /{" "}
        {site.priceSpread.size.memoryGb} GB sandbox with every core busy, per vCPU-hour, on a logarithmic axis. A step in a line is a provider
        changing its price; corrections of ours are applied to the whole line.{" "}
        <Link href="/methodology#spread" className="underline underline-offset-2">How it&apos;s made</Link>
      </p>
    </div>
  );
}
