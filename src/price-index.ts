import { benchmarksPublishable, CATALOG, planOnlyStartFee, withOwnImages } from "./catalog.js";
import { BILLED_VS_LIST } from "./billing.js";
import { median } from "./bench-store.js";
import { taskTable, type BenchReport } from "./leaderboard.js";
import { Router, rankUsd, runHours, type Size } from "./router.js";
import { TASKS } from "./task.js";
import { VERIFIED } from "./verified.js";
import type { Provider, ProviderId, SandboxSpec } from "./types.js";

/**
 * The price index: what a few standard pieces of sandbox work cost today across the providers that passed
 * the real-account check. Each line shows the median and lowest estimated direct-provider cost (list
 * price, corrected by measured bills, with minimum charges and modeled per-sandbox fees over the run).
 * Account-specific fees, such as Boat's allowance overages, are excluded.
 */
export const INDEX_LINES = [
  { id: "2x4-hour", label: "2 vCPU / 4 GB, one hour", unit: "per hour", spec: { vcpu: 2, memoryGb: 4, timeoutMinutes: 60 }, scale: 1 },
  {
    id: "agent-hour",
    label: "Agent session, one hour at 10% CPU",
    unit: "per hour",
    spec: { vcpu: 2, memoryGb: 4, timeoutMinutes: 60, cpuUtilization: 0.1 },
    scale: 1,
  },
  { id: "calls-1000", label: "1,000 tool calls, 10 s each", unit: "per 1,000", spec: { vcpu: 2, memoryGb: 4, expectedSeconds: 10 }, scale: 1000 },
] as const satisfies readonly { id: string; label: string; unit: string; spec: SandboxSpec; scale: number }[];

export interface IndexLine {
  id: (typeof INDEX_LINES)[number]["id"];
  label: string;
  unit: string;
  /** Median across the providers that fit, USD for the line's unit of work. */
  median: number;
  cheapest: { provider: ProviderId; name: string; usd: number };
  providers: number;
}

// Stand-ins with every key "set": the index reads only the catalog, never a provider.
const stub = (id: ProviderId): Provider => ({
  id,
  configured: () => true,
  create: () => Promise.reject(new Error("the price index never starts sandboxes")),
  connect: () => Promise.reject(new Error("the price index never starts sandboxes")),
});

/** Today's index: one line per standard piece of work. */
export function priceIndex(verified: readonly ProviderId[] = Object.keys(VERIFIED) as ProviderId[]): IndexLine[] {
  const router = new Router({ providers: verified.map(stub), ledger: false, requireVerified: true, verified: [...verified] });
  return INDEX_LINES.map((line) => {
    const hours = runHours(line.spec);
    const costs = router
      // Every provider at the line's size, including those that need your own image to run it.
      .plan(withOwnImages(line.spec), { strategy: "cheapest" })
      .filter((c) => !c.skip)
      // What the unit of work costs: a run of `hours`, times how many runs the line counts.
      // Without a fee only one plan pays, like the published tables.
      .map((c) => ({ provider: c.provider, usd: (rankUsd(c, hours) * hours - planOnlyStartFee(c.provider)) * line.scale }))
      .sort((a, b) => a.usd - b.usd);
    const best = costs[0];
    const round = (n: number) => Math.round(n * 1e6) / 1e6;
    return {
      id: line.id,
      label: line.label,
      unit: line.unit,
      median: round(median(costs.map((c) => c.usd * 1e6))! / 1e6),
      cheapest: { provider: best.provider, name: CATALOG.find((p) => p.id === best.provider)!.name, usd: round(best.usd) },
      providers: costs.length,
    };
  });
}

/** The size the price spread compares providers at. */
export const SPREAD_SIZE = { vcpu: 2, memoryGb: 4 } as const;

/**
 * Fixed reference vCPU speed for effective $/vCPU-hour: a reference vCPU completes the pure-CPU
 * `python-v2` task in 2.0 s (1,800 runs per reference vCPU-hour). Fixing the reference constant means
 * market-wide CPU upgrades lower the effective market price instead of cancelling out against a moving median.
 */
export const REF_CPU_MS = 2000;

/** Raw cloud CPU compute baselines at the same 2 vCPU / 4 GB shape (US East, on-demand list prices). */
export interface CloudBaseline {
  id: string;
  name: string;
  shortName: string;
  shape: string;
  hourlyUsd: number;
  vcpuHourUsd: number;
  source: string;
  checked: string;
}

export const CLOUD_BASELINES: readonly CloudBaseline[] = [
  {
    id: "hetzner-cpx22",
    name: "Hetzner Cloud CPX22",
    shortName: "Hetzner",
    shape: "2 vCPU / 4 GB, Ashburn US (IPv6 base)",
    hourlyUsd: 0.0312,
    vcpuHourUsd: 0.0156,
    source: "https://www.hetzner.com/cloud/",
    checked: "2026-12-06",
  },
  {
    id: "aws-ec2-c7i",
    name: "AWS EC2 c7i.large",
    shortName: "EC2 c7i",
    shape: "2 vCPU / 4 GiB, us-east-1 Linux on-demand",
    hourlyUsd: 0.0892,
    vcpuHourUsd: 0.0446,
    source: "https://aws.amazon.com/ec2/pricing/on-demand/",
    checked: "2026-12-06",
  },
  {
    id: "aws-fargate",
    name: "AWS Fargate",
    shortName: "Fargate",
    shape: "2 vCPU / 4 GB, us-east-1 Linux/x86",
    hourlyUsd: 0.0987,
    vcpuHourUsd: 0.0494,
    source: "https://aws.amazon.com/fargate/pricing/",
    checked: "2026-12-06",
  },
];

export interface SpreadRow {
  provider: ProviderId;
  name: string;
  /** List price for a 2 vCPU / 4 GB sandbox running for an hour with every core busy. */
  hourlyUsd: number;
  /** The same, per vCPU (each with its 2 GB of memory). */
  vcpuHourUsd: number;
  /** Passed the real-account check. */
  tested: boolean;
  /** Measured median single-core `python-v2` runtime (ms) on a full-core (>= 1 vCPU) sandbox, when measured and publishable. */
  cpuMs?: number;
  /** Measured CPU speed relative to the 2.0 s reference vCPU (REF_CPU_MS / cpuMs). */
  speedFactor?: number;
  /** Performance-adjusted USD per reference vCPU-hour: list price x measured bill ratio x (cpuMs / REF_CPU_MS). */
  effectiveVcpuHourUsd?: number;
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const round3 = (n: number) => Math.round(n * 1e3) / 1e3;

/**
 * Pure-CPU `python-v2` median runtimes per publishable provider from `reports`.
 * Prefers 2 vCPU / 4 GB runs and falls back to other full-core (>= 1 vCPU) sizes because `python-v2`
 * is single-threaded; fractional vCPU slices (< 1 vCPU) are excluded.
 */
function measuredCpuMs(reports: readonly BenchReport[], requireFullPass = false): Map<ProviderId, number> {
  const sizes = new Map<string, Size>([[`${SPREAD_SIZE.vcpu}x${SPREAD_SIZE.memoryGb}`, SPREAD_SIZE]]);
  for (const r of reports) {
    if (r.task !== TASKS.python.version) continue;
    for (const row of r.rows) {
      const s = row.size ?? r.spec;
      if (s?.vcpu !== undefined && s.vcpu >= 1 && s.memoryGb !== undefined && s.memoryGb > 0) {
        sizes.set(`${s.vcpu}x${s.memoryGb}`, { vcpu: s.vcpu, memoryGb: s.memoryGb });
      }
    }
  }
  const ordered = [
    SPREAD_SIZE,
    ...[...sizes.values()]
      .filter((s) => s.vcpu !== SPREAD_SIZE.vcpu || s.memoryGb !== SPREAD_SIZE.memoryGb)
      .sort((a, b) => b.vcpu - a.vcpu || b.memoryGb - a.memoryGb),
  ];
  const out = new Map<ProviderId, number>();
  for (const size of ordered) {
    for (const row of taskTable([...reports], TASKS.python.version, size)) {
      if (out.has(row.provider) || !benchmarksPublishable(row.provider)) continue;
      if (row.size.vcpu < 1) continue;
      if (requireFullPass && (row.ok < row.runs - row.limited || row.ok === 0)) continue;
      if (row.taskMs > 0) out.set(row.provider, Math.round(row.taskMs));
    }
  }
  return out;
}

/**
 * Every hosted provider's list price for a 2 vCPU / 4 GB sandbox (cheapest first), cloud baselines,
 * and—when benchmark reports are supplied—each measured provider's performance-adjusted effective $/vCPU-hour.
 */
export function priceSpread(
  verified: readonly ProviderId[] = Object.keys(VERIFIED) as ProviderId[],
  reports?: readonly BenchReport[],
): {
  size: typeof SPREAD_SIZE;
  refCpuMs: typeof REF_CPU_MS;
  medianVcpuHourUsd: number;
  medianEffectiveVcpuHourUsd: number | null;
  baselines: readonly CloudBaseline[];
  rows: SpreadRow[];
} {
  const hosted = CATALOG.filter((c) => !c.local).map((c) => c.id);
  const router = new Router({ providers: hosted.map(stub), ledger: false });
  const cpu = reports?.length ? measuredCpuMs(reports) : new Map<ProviderId, number>();
  const rows: SpreadRow[] = router
    .plan(withOwnImages({ ...SPREAD_SIZE }), { strategy: "cheapest" })
    .filter((c) => !c.skip && c.listHourlyUsd > 0)
    .map((c) => {
      const vcpuHourUsd = round6(c.listHourlyUsd / SPREAD_SIZE.vcpu);
      const cpuMs = cpu.get(c.provider);
      const ratio = BILLED_VS_LIST[c.provider]?.ratio ?? 1;
      return {
        provider: c.provider,
        name: CATALOG.find((p) => p.id === c.provider)!.name,
        hourlyUsd: round6(c.listHourlyUsd),
        vcpuHourUsd,
        tested: verified.includes(c.provider),
        ...(cpuMs !== undefined
          ? {
              cpuMs,
              speedFactor: round3(REF_CPU_MS / cpuMs),
              effectiveVcpuHourUsd: round6(vcpuHourUsd * ratio * (cpuMs / REF_CPU_MS)),
            }
          : {}),
      };
    })
    .sort((a, b) => a.hourlyUsd - b.hourlyUsd || a.provider.localeCompare(b.provider));
  const effValues = rows.flatMap((r) => (r.effectiveVcpuHourUsd !== undefined ? [r.effectiveVcpuHourUsd * 1e6] : []));
  return {
    size: SPREAD_SIZE,
    refCpuMs: REF_CPU_MS,
    medianVcpuHourUsd: round6(median(rows.map((r) => r.vcpuHourUsd * 1e6))! / 1e6),
    medianEffectiveVcpuHourUsd: effValues.length ? round6(median(effValues)! / 1e6) : null,
    baselines: CLOUD_BASELINES,
    rows,
  };
}

export interface PriceHistoryEntry {
  date: string;
  /** Each provider's list price for 2 vCPU / 4 GB for an hour, USD. */
  prices: Record<string, number>;
  /** What changed, where someone wrote it down: a provider's own price change, a new provider, or a correction of ours. */
  note?: string;
}

/**
 * The history with today's prices added, if they differ from the last entry. Prices change only when the
 * catalog does, so the entry is written by the same change that edits the catalog.
 */
export function withTodaysPrices(history: PriceHistoryEntry[], today: string, rows: SpreadRow[] = priceSpread().rows): PriceHistoryEntry[] {
  const prices = Object.fromEntries([...rows].sort((a, b) => a.provider.localeCompare(b.provider)).map((r) => [r.provider, r.hourlyUsd]));
  const last = history.at(-1);
  if (last && JSON.stringify(last.prices) === JSON.stringify(prices)) return history;
  // A second change on the same day replaces that day's entry.
  const kept = last?.date === today ? history.slice(0, -1) : history;
  const note = kept.length ? priceNote(kept.at(-1)!.prices, prices, new Map(rows.map((r) => [r.provider as string, r.name]))) : "";
  return [...kept, { date: today, prices, ...(note ? { note } : {}) }];
}

/** What differs between two sets of prices, in words: "E2B $0.1656 to $0.18; added Run Cloud". */
function priceNote(before: Record<string, number>, after: Record<string, number>, names: Map<string, string>): string {
  const name = (id: string) => names.get(id) ?? CATALOG.find((c) => c.id === id)?.name ?? id;
  const moved = Object.keys(after).filter((id) => id in before && before[id] !== after[id]).map((id) => `${name(id)} $${before[id]} to $${after[id]}`);
  const added = Object.keys(after).filter((id) => !(id in before)).map(name);
  const removed = Object.keys(before).filter((id) => !(id in after)).map(name);
  return [...moved, added.length ? `added ${added.join(", ")}` : "", removed.length ? `removed ${removed.join(", ")}` : ""].filter(Boolean).join("; ");
}

export interface PriceTrendPoint {
  date: string;
  /** The price level per vCPU-hour from this date until the next point. */
  vcpuHourUsd: number;
  /** Providers tracked on this date. */
  providers: number;
  note?: string;
}

/**
 * One line from the history: the median list price per vCPU-hour over time, moving only when a provider
 * changes its price. The last point is the median across every provider tracked today. Going back, each step
 * is scaled by how the median moved among the providers present on both sides of it, so adding a provider
 * (which changes who is counted, not what anything costs) does not move the line.
 */
export function priceTrend(history: PriceHistoryEntry[]): PriceTrendPoint[] {
  if (!history.length) return [];
  const mid = (values: number[]) => median(values.map((v) => v * 1e6))! / 1e6;
  const levels: number[] = new Array(history.length);
  levels[history.length - 1] = mid(Object.values(history.at(-1)!.prices)) / SPREAD_SIZE.vcpu;
  for (let i = history.length - 2; i >= 0; i--) {
    const common = Object.keys(history[i].prices).filter((id) => id in history[i + 1].prices);
    const before = common.length ? mid(common.map((id) => history[i].prices[id])) : 0;
    const after = common.length ? mid(common.map((id) => history[i + 1].prices[id])) : 0;
    levels[i] = before > 0 && after > 0 ? levels[i + 1] * (before / after) : levels[i + 1];
  }
  return history.map((e, i) => ({
    date: e.date,
    vcpuHourUsd: Math.round(levels[i] * 1e6) / 1e6,
    providers: Object.keys(e.prices).length,
    ...(e.note ? { note: e.note } : {}),
  }));
}

/** One provider's measured CPU compute price on a single day. */
export interface MarketProviderDay {
  listVcpuHourUsd: number;
  cpuMs: number;
  effectiveVcpuHourUsd: number;
}

/** One day's recorded CPU compute measurements, stored as computed that day and never repriced. */
export interface MarketDay {
  date: string;
  runs: number;
  providers: Record<string, MarketProviderDay>;
}

/** One point in the market price time series (USD per reference vCPU-hour). */
export interface MarketPoint {
  date: string;
  /** Rolling `windowDays`-day median of `rawUsd`: smooths single-day jitter while preserving real moves. */
  usd: number;
  /** Single-day chained effective $/vCPU-hour before rolling smoothing. */
  rawUsd: number;
  /** Chained list $/vCPU-hour for the same matched providers. */
  listUsd: number;
  providers: number;
  matched: number;
  /** List-price change event recorded on (or since the previous point up to) this date, if any. */
  listNote?: string;
}

/**
 * Extracts one day's per-provider CPU compute prices from `python-v2` reports.
 * Only publishable providers whose runs all finished (excluding quota refusals) on a full core (>= 1 vCPU) count.
 */
export function marketDay(date: string, reports: readonly BenchReport[]): MarketDay {
  const cpu = measuredCpuMs(reports, true);
  const spread = new Map(priceSpread().rows.map((r) => [r.provider, r]));
  const providers: Record<string, MarketProviderDay> = {};
  for (const [id, cpuMs] of [...cpu.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const row = spread.get(id);
    if (!row) continue;
    const ratio = BILLED_VS_LIST[id]?.ratio ?? 1;
    providers[id] = {
      listVcpuHourUsd: row.vcpuHourUsd,
      cpuMs,
      effectiveVcpuHourUsd: round6(row.vcpuHourUsd * ratio * (cpuMs / REF_CPU_MS)),
    };
  }
  const pyReports = reports.filter((r) => r.task === TASKS.python.version);
  return { date, runs: Math.max(0, ...pyReports.map((r) => r.runs)), providers };
}

/** The history with a day added or replaced, oldest first. */
export function withMarketDay(days: readonly MarketDay[], day: MarketDay): MarketDay[] {
  return [...days.filter((d) => d.date !== day.date), day].sort((a, b) => a.date.localeCompare(b.date));
}

const DAY_MS = 86_400_000;
const isoMs = (iso: string) => Date.parse(`${iso}T00:00:00Z`);

/** Dates in `priceHistory` where an existing provider's list price actually changed (ignoring added/removed providers). */
function listPriceEvents(history: readonly PriceHistoryEntry[]): { date: string; note: string }[] {
  const out: { date: string; note: string }[] = [];
  for (let i = 1; i < history.length; i++) {
    const before = history[i - 1].prices;
    const after = history[i].prices;
    const moved = Object.keys(after)
      .filter((id) => id in before && before[id] !== after[id])
      .map((id) => {
        const name = CATALOG.find((c) => c.id === id)?.name ?? id;
        return `${name} $${round6(before[id] / SPREAD_SIZE.vcpu)} to $${round6(after[id] / SPREAD_SIZE.vcpu)}/vCPU-h`;
      });
    if (moved.length) out.push({ date: history[i].date, note: moved.join("; ") });
  }
  return out;
}

/**
 * Turns recorded daily measurements into a chained, rolling-smoothed effective $/vCPU-hour series.
 *
 * The latest day's raw level is the median `effectiveVcpuHourUsd` across providers measured that day.
 * Going back, each step is scaled by the geometric mean of matched-provider ratios so a missing provider
 * never moves the line. A trailing `windowDays`-day median (default 7) smooths single-day variance, while
 * `listUsd` and `listNote` separate catalog list-price moves from CPU speed changes.
 */
export function marketSeries(
  days: readonly MarketDay[],
  windowDays = 7,
  priceHistory: readonly PriceHistoryEntry[] = [],
): MarketPoint[] {
  const usable = days.filter((d) => Object.keys(d.providers).length > 0);
  if (!usable.length) return [];

  const chain = (pick: (p: MarketProviderDay) => number) => {
    const levels: number[] = new Array(usable.length);
    const matched: number[] = new Array(usable.length).fill(0);
    levels[usable.length - 1] = median(Object.values(usable.at(-1)!.providers).map((p) => pick(p) * 1e6))! / 1e6;
    for (let i = usable.length - 2; i >= 0; i--) {
      const logs: number[] = [];
      for (const [id, before] of Object.entries(usable[i].providers)) {
        const after = usable[i + 1].providers[id];
        if (after && pick(before) > 0 && pick(after) > 0) logs.push(Math.log(pick(before) / pick(after)));
      }
      matched[i + 1] = logs.length;
      levels[i] = levels[i + 1] * (logs.length ? Math.exp(logs.reduce((a, b) => a + b, 0) / logs.length) : 1);
    }
    return { levels, matched };
  };

  const eff = chain((p) => p.effectiveVcpuHourUsd);
  const list = chain((p) => p.listVcpuHourUsd);
  const times = usable.map((d) => isoMs(d.date));
  const spanMs = Math.max(0, windowDays - 1) * DAY_MS;
  const events = listPriceEvents(priceHistory);

  return usable.map((d, i) => {
    const win: number[] = [];
    for (let j = i; j >= 0 && times[i] - times[j] <= spanMs; j--) win.push(eff.levels[j] * 1e6);
    const prevDate = i > 0 ? usable[i - 1].date : "";
    const notes = events.filter((e) => (i === 0 ? e.date === d.date : e.date > prevDate && e.date <= d.date)).map((e) => e.note);
    return {
      date: d.date,
      usd: round6(median(win)! / 1e6),
      rawUsd: round6(eff.levels[i]),
      listUsd: round6(list.levels[i]),
      providers: Object.keys(d.providers).length,
      matched: eff.matched[i],
      ...(notes.length ? { listNote: notes.join("; ") } : {}),
    };
  });
}

/** Cheapest provider on `day` by effective $/vCPU-hour. */
export function marketBest(day: MarketDay | undefined): { provider: string; usd: number; listUsd: number; cpuMs: number } | undefined {
  if (!day) return undefined;
  const best = Object.entries(day.providers)
    .map(([provider, p]) => ({ provider, usd: p.effectiveVcpuHourUsd, listUsd: p.listVcpuHourUsd, cpuMs: p.cpuMs }))
    .sort((a, b) => a.usd - b.usd || a.provider.localeCompare(b.provider))[0];
  return best;
}
