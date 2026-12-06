"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { Segmented } from "@/components/results";
import { site } from "@/lib/site";

export interface MarketTrendData {
  refCpuMs: number;
  windowDays: number;
  runs: number;
  series: { date: string; usd: number; rawUsd: number; listUsd: number; providers: number; matched: number; listNote?: string }[];
}

const usd = (n: number) => `$${n.toFixed(n < 0.1 ? 4 : 3)}`;
const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const TICKS = [0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.35];
const LO = Math.log(0.0025);
const HI = Math.log(0.42);
const R = 5;
const STEP = 2 * R + 2;
const PAD = 14;
const TOP = 40;

type Mode = "effective" | "list";

/**
 * The market price of sandbox CPU compute: every provider's performance-adjusted effective $/vCPU-hour
 * (normalized by measured pure-CPU `python-v2` speed) or list $/vCPU-hour alongside raw cloud baselines,
 * plus the 7-day rolling market trend once daily points exist on the `data` branch.
 */
export function PriceSpread({ market }: { market?: MarketTrendData }) {
  const { rows, medianVcpuHourUsd, medianEffectiveVcpuHourUsd, refCpuMs, baselines, size } = site.priceSpread;
  const effectiveRows = useMemo(
    () =>
      rows
        .filter((r): r is typeof r & { effectiveVcpuHourUsd: number; cpuMs: number; speedFactor: number } => r.effectiveVcpuHourUsd !== undefined)
        .sort((a, b) => a.effectiveVcpuHourUsd - b.effectiveVcpuHourUsd || a.provider.localeCompare(b.provider)),
    [rows],
  );
  const hasEffective = effectiveRows.length > 0 && medianEffectiveVcpuHourUsd !== null;
  const [mode, setMode] = useState<Mode>(hasEffective ? "effective" : "list");
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [active, setActive] = useState<string | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => setWidth(Math.max(280, Math.round(el.clientWidth)));
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const isEffective = mode === "effective" && hasEffective;
  const activeRows = isEffective ? effectiveRows : rows;
  const median = isEffective ? medianEffectiveVcpuHourUsd! : medianVcpuHourUsd;
  const valueOf = (r: (typeof rows)[number]) => (isEffective ? r.effectiveVcpuHourUsd! : r.vcpuHourUsd);

  const x = (v: number) => PAD + ((Math.log(Math.min(Math.max(v, Math.exp(LO)), Math.exp(HI))) - LO) / (HI - LO)) * (width - 2 * PAD);
  const { dots, levels } = useMemo(() => {
    const last: number[] = [];
    const placed = activeRows.map((r) => {
      const val = isEffective ? r.effectiveVcpuHourUsd! : r.vcpuHourUsd;
      const cx = PAD + ((Math.log(Math.min(Math.max(val, Math.exp(LO)), Math.exp(HI))) - LO) / (HI - LO)) * (width - 2 * PAD);
      let level = last.findIndex((at) => cx - at >= STEP);
      if (level === -1) level = last.length;
      last[level] = cx;
      return { ...r, value: val, cx, level };
    });
    return { dots: placed, levels: Math.max(1, last.length) };
  }, [activeRows, isEffective, width]);

  if (!rows.length) return null;
  const base = TOP + levels * STEP;
  const height = base + 30;
  const cheapest = activeRows[0];
  const dearest = activeRows[activeRows.length - 1];
  const fastest = isEffective ? [...effectiveRows].sort((a, b) => a.cpuMs - b.cpuMs)[0] : undefined;
  const hovered = dots.find((d) => d.provider === active);
  const mx = x(median);
  const fargate = baselines.find((b) => b.id === "aws-fargate");
  const ec2 = baselines.find((b) => b.id === "aws-ec2-c7i");
  const hetzner = baselines.find((b) => b.id === "hetzner-cpx22");

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-[11px] uppercase tracking-[0.12em] text-muted">Market price of CPU compute</div>
        {hasEffective && (
          <Segmented
            label="Price"
            options={[
              ["effective", `Effective · speed-adjusted (${effectiveRows.length})`],
              ["list", `List price (${rows.length})`],
            ]}
            value={mode}
            onChange={(m) => {
              setActive(null);
              setMode(m);
            }}
          />
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-end gap-x-10 gap-y-3">
        <div>
          <span className="font-mono text-[40px] leading-none tnum text-ink">{usd(median)}</span>
          <span className="ml-2 text-[14px] text-muted">
            {isEffective ? "per effective vCPU-hour, median" : "per vCPU-hour, list median"}
          </span>
        </div>
        <dl className="flex flex-wrap gap-x-8 gap-y-2 text-[13px]">
          <div>
            <dt className="text-[11px] text-muted">Cheapest</dt>
            <dd className="text-ink">
              <span className="font-mono tnum">{usd(valueOf(cheapest))}</span>{" "}
              <Link href={`/providers/${cheapest.provider}`} className="text-muted underline-offset-4 hover:underline">
                {cheapest.name}
              </Link>
            </dd>
          </div>
          <div>
            <dt className="text-[11px] text-muted">Most expensive</dt>
            <dd className="text-ink">
              <span className="font-mono tnum">{usd(valueOf(dearest))}</span>{" "}
              <Link href={`/providers/${dearest.provider}`} className="text-muted underline-offset-4 hover:underline">
                {dearest.name}
              </Link>
            </dd>
          </div>
          <div>
            <dt className="text-[11px] text-muted">Spread</dt>
            <dd className="font-mono tnum text-ink">{Math.round(valueOf(dearest) / valueOf(cheapest))}×</dd>
          </div>
          {isEffective && fastest ? (
            <div>
              <dt className="text-[11px] text-muted">Fastest CPU</dt>
              <dd className="text-ink">
                <span className="font-mono tnum">{fastest.speedFactor.toFixed(2)}×</span>{" "}
                <Link href={`/providers/${fastest.provider}`} className="text-muted underline-offset-4 hover:underline">
                  {fastest.name}
                </Link>
              </dd>
            </div>
          ) : !isEffective && fargate && ec2 && hetzner ? (
            <div>
              <dt className="text-[11px] text-muted">Median vs raw cloud</dt>
              <dd className="font-mono tnum text-ink">
                {(median / fargate.vcpuHourUsd).toFixed(1)}× Fargate · {(median / ec2.vcpuHourUsd).toFixed(1)}× EC2 ·{" "}
                {(median / hetzner.vcpuHourUsd).toFixed(1)}× Hetzner
              </dd>
            </div>
          ) : null}
        </dl>
      </div>

      <div ref={box} className="relative mt-6" onMouseLeave={() => setActive(null)}>
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={
            isEffective
              ? `Effective speed-adjusted price per reference vCPU-hour of ${activeRows.length} sandbox providers, from ${usd(valueOf(cheapest))} to ${usd(valueOf(dearest))}; the median is ${usd(median)}`
              : `List price per vCPU-hour of ${activeRows.length} sandbox providers, from ${usd(valueOf(cheapest))} to ${usd(valueOf(dearest))}; the median is ${usd(median)}`
          }
          className="block"
        >
          {TICKS.map((t) => (
            <g key={t}>
              <line x1={x(t)} x2={x(t)} y1={TOP} y2={base + 6} className="stroke-line" strokeWidth="1" />
              <text x={x(t)} y={base + 22} textAnchor="middle" className="fill-muted font-mono text-[10px]">
                ${t}
              </text>
            </g>
          ))}
          <line x1={PAD} x2={width - PAD} y1={base + 6} y2={base + 6} className="stroke-line-2" strokeWidth="1" />

          {/* Raw cloud list baselines (exact 2 vCPU / 4 GB apples-to-apples comparison on List view). */}
          {!isEffective &&
            baselines.map((b) => {
              const bx = x(b.vcpuHourUsd);
              const alignRight = b.id === "aws-fargate";
              return (
                <g key={b.id}>
                  <line x1={bx} x2={bx} y1={28} y2={base + 6} className="stroke-muted/50" strokeWidth="1" strokeDasharray="2 3" />
                  <text
                    x={alignRight ? bx + 4 : bx - 4}
                    y={26}
                    textAnchor={alignRight ? "start" : "end"}
                    className="fill-muted text-[10px]"
                  >
                    {b.shortName}
                  </text>
                </g>
              );
            })}

          <line x1={mx} x2={mx} y1={14} y2={base + 6} className="stroke-ink" strokeWidth="1" strokeDasharray="3 3" />
          <text x={mx > width * 0.72 ? mx - 6 : mx + 6} y={12} textAnchor={mx > width * 0.72 ? "end" : "start"} className="fill-ink text-[11px]">
            Median {usd(median)}
          </text>

          {dots.map((d) => (
            <a
              key={d.provider}
              href={`/providers/${d.provider}`}
              aria-label={`${d.name}: ${usd(d.value)} per ${isEffective ? "effective " : ""}vCPU-hour`}
              onFocus={() => setActive(d.provider)}
              onBlur={() => setActive(null)}
            >
              {/* A hit area larger than the dot. */}
              <circle cx={d.cx} cy={base - R - d.level * STEP} r={R + 1} fill="transparent" onMouseEnter={() => setActive(d.provider)} />
              <circle
                cx={d.cx}
                cy={base - R - d.level * STEP}
                r={d.provider === active ? R + 1.5 : R}
                className={`pointer-events-none fill-accent ${active && d.provider !== active ? "opacity-40" : ""}`}
                stroke="var(--bg)"
                strokeWidth="1.5"
              />
            </a>
          ))}
        </svg>

        {hovered && (
          <div
            className="pointer-events-none absolute z-10 w-max max-w-[260px] -translate-y-full rounded-md border border-line bg-panel px-3 py-2 text-[12px] shadow-sm"
            style={{ left: Math.min(Math.max(hovered.cx - 100, 0), Math.max(0, width - 220)), top: base - R - hovered.level * STEP - 12 }}
          >
            <div className="text-ink">{hovered.name}</div>
            {isEffective ? (
              <>
                <div className="mt-0.5 font-mono tnum text-ink">
                  {usd(hovered.effectiveVcpuHourUsd!)} <span className="text-muted">per effective vCPU-hour</span>
                </div>
                <div className="font-mono tnum text-muted">
                  {usd(hovered.vcpuHourUsd)} list · {hovered.speedFactor!.toFixed(2)}× ref ({(hovered.cpuMs! / 1000).toFixed(2)} s)
                </div>
              </>
            ) : (
              <>
                <div className="mt-0.5 font-mono tnum text-ink">
                  {usd(hovered.vcpuHourUsd)} <span className="text-muted">per vCPU-hour (list)</span>
                </div>
                <div className="font-mono tnum text-muted">
                  {usd(hovered.hourlyUsd)}/h at {size.vcpu} vCPU / {size.memoryGb} GB
                </div>
                {hovered.effectiveVcpuHourUsd !== undefined && (
                  <div className="font-mono tnum text-muted">
                    {usd(hovered.effectiveVcpuHourUsd)} effective ({hovered.speedFactor!.toFixed(2)}× ref)
                  </div>
                )}
                {!hovered.tested && <div className="mt-0.5 text-muted">Not run on our account yet</div>}
              </>
            )}
          </div>
        )}
      </div>

      {market && market.series.length >= 2 && <MarketTrend market={market} width={width} />}

      <p className="mt-3 max-w-3xl text-[11px] leading-5 text-muted">
        {isEffective ? (
          <>
            Each dot is one of {effectiveRows.length} measured providers: its {size.vcpu} vCPU / {size.memoryGb} GB list price per vCPU-hour
            (with measured bill ratio where settled), scaled by its median pure-CPU Python time relative to a {(refCpuMs / 1000).toFixed(1)} s
            reference vCPU. Faster CPUs move left; slower CPUs move right. Providers whose terms forbid publishing benchmarks are left out here and
            shown in List price.{" "}
          </>
        ) : (
          <>
            Each dot is one of {rows.length} hosted providers: its list price for a {size.vcpu} vCPU / {size.memoryGb} GB sandbox running for an
            hour with every core busy, divided by {size.vcpu}. Dashed lines show raw cloud on-demand list prices at the same size (
            {baselines.map((b, i) => (
              <span key={b.id}>
                {i > 0 ? ", " : ""}
                <a href={b.source} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                  {b.name}
                </a>{" "}
                {usd(b.vcpuHourUsd)}
              </span>
            ))}
            , checked {baselines[0]?.checked}). Providers that bill CPU only while busy cost less when idle.{" "}
          </>
        )}
        <Link href="/methodology#spread" className="underline underline-offset-2">
          How it&apos;s made
        </Link>
      </p>
    </div>
  );
}

/** Rolling N-day median effective $/vCPU-hour over time, with list-price trend and price-change markers. */
function MarketTrend({ market, width }: { market: MarketTrendData; width: number }) {
  const [active, setActive] = useState<number | null>(null);
  const { series, windowDays, runs } = market;
  const now = series[series.length - 1];
  const prev = series[series.length - 2];
  const change = (now.usd - prev.usd) / prev.usd;
  const DAY = 86_400_000;
  const at = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
  const dates = series.map((p) => at(p.date));
  const start = dates[0];
  const end = Math.max(dates[dates.length - 1], start + DAY);
  const allVals = series.flatMap((p) => [p.usd, p.listUsd]);
  const lo = Math.min(...allVals);
  const hi = Math.max(...allVals);
  const pad = Math.max((hi - lo) * 0.25, hi * 0.05);
  const min = Math.max(0, lo - pad);
  const max = hi + pad;
  const H = 180;
  const T = 14;
  const B = 26;
  const L = 54;
  const R_PAD = 14;
  const base = H - B;
  const x = (ms: number) => L + ((ms - start) / (end - start)) * (width - L - R_PAD);
  const y = (v: number) => base - ((v - min) / (max - min)) * (base - T);
  const effPath = series.map((p, i) => `${i ? "L" : "M"}${x(dates[i]).toFixed(1)},${y(p.usd).toFixed(1)}`).join("");
  const listPath = series.map((p, i) => `${i ? "L" : "M"}${x(dates[i]).toFixed(1)},${y(p.listUsd).toFixed(1)}`).join("");
  const ticks = [0, 0.5, 1].map((f) => min + (max - min) * f);
  const every = Math.max(1, Math.ceil(series.length / 6));
  const point = active !== null ? series[active] : undefined;

  return (
    <div className="mt-8 border-t border-line pt-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="text-[11px] uppercase tracking-[0.12em] text-muted">
          {windowDays}-day rolling effective $/vCPU-hour
        </div>
        <div className="font-mono text-[12px] tnum text-muted">
          <span className="text-ink">{usd(now.usd)}</span>{" "}
          {Math.abs(change) >= 0.0005 ? `${change < 0 ? "▼" : "▲"} ${Math.abs(change * 100).toFixed(1)}%` : "0.0%"} since {day(prev.date)}
          {runs > 0 ? ` · ${now.providers} providers · ${runs} runs/day` : ""}
        </div>
      </div>
      <div
        className="relative mt-3"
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
          height={H}
          role="img"
          aria-label={`Rolling ${windowDays}-day effective CPU compute market price from ${day(series[0].date)} to ${day(now.date)}: ${usd(series[0].usd)} to ${usd(now.usd)} per effective vCPU-hour`}
          className="block"
        >
          {ticks.map((t) => (
            <g key={t}>
              <line x1={L} x2={width - R_PAD} y1={y(t)} y2={y(t)} className="stroke-line" strokeWidth="1" />
              <text x={L - 8} y={y(t) + 3} textAnchor="end" className="fill-muted font-mono text-[10px]">
                {usd(t)}
              </text>
            </g>
          ))}
          {series.map((p, i) =>
            i % every === 0 || i === series.length - 1 ? (
              <text
                key={p.date}
                x={x(dates[i])}
                y={H - 6}
                textAnchor={i === 0 ? "start" : i === series.length - 1 ? "end" : "middle"}
                className="fill-muted font-mono text-[10px]"
              >
                {day(p.date)}
              </text>
            ) : null,
          )}
          <path d={listPath} fill="none" strokeWidth="1.25" strokeDasharray="3 3" className="stroke-muted/60" />
          <path d={effPath} fill="none" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" className="stroke-accent" />
          {series.map((p, i) =>
            p.listNote ? (
              <circle key={`ev-${p.date}`} cx={x(dates[i])} cy={y(p.listUsd)} r="3.5" className="fill-ink" stroke="var(--bg)" strokeWidth="1.5" />
            ) : null,
          )}
          {point && active !== null && (
            <>
              <line x1={x(dates[active])} x2={x(dates[active])} y1={T} y2={base} className="stroke-line-2" strokeWidth="1" />
              <circle cx={x(dates[active])} cy={y(point.usd)} r="4.5" className="fill-accent" stroke="var(--bg)" strokeWidth="2" />
            </>
          )}
        </svg>
        {point && active !== null && (
          <div
            className="pointer-events-none absolute z-10 w-max max-w-[260px] rounded-md border border-line bg-panel px-3 py-2 text-[12px] shadow-sm"
            style={{ left: Math.min(x(dates[active]) + 12, Math.max(0, width - 220)), top: Math.max(0, y(point.usd) - 72) }}
          >
            <div className="text-muted">{day(point.date)}</div>
            <div className="mt-0.5 font-mono tnum text-ink">
              {usd(point.usd)} <span className="text-muted">effective ({windowDays}d med)</span>
            </div>
            <div className="font-mono tnum text-muted">
              {usd(point.rawUsd)} day · {usd(point.listUsd)} list · {point.providers} providers
            </div>
            {point.listNote && <div className="mt-1 text-ink">Price change: {point.listNote}</div>}
          </div>
        )}
      </div>
    </div>
  );
}
