// Which provider for a job, from the published benchmarks. Pure and import-free on purpose: scripts/site-data.ts
// copies this file into the website (web/src/lib/recommend.ts) so the SDK, the CLI, /benchmarks.json and the MCP
// tool all answer the same way from the same numbers.

/** A job the benchmarks measure. "start" is only starting a sandbox and running one command. */
export type RecJob = "start" | "short" | "long" | "python" | "download" | "agent" | "repo" | "assistant" | "browser";
/** What to rank by: lowest cost, shortest time, or both together ("value"). */
export type RecPriority = "cost" | "speed" | "value";
type BenchmarkSize = { vcpu: number; memoryGb: number };

export interface PublishedStart {
  name: string;
  size?: BenchmarkSize;
  medianCreateMs: number;
  medianReadyMs?: number;
  successRate: number;
  runs: number;
  hourlyUsd: number;
  measuredAt: string;
}
export interface PublishedJob {
  name: string;
  size?: BenchmarkSize;
  /** Time to a usable sandbox when it ran this job. */
  createMs: number;
  /** The job itself, once the sandbox was up. */
  taskMs: number;
  /** One job in a new sandbox: start, minimum charge and per-sandbox fee included. */
  taskUsd: number;
  /** One job in a sandbox that's already running. */
  reusedUsd: number;
  successRate: number;
  runs: number;
  ok?: number;
  limited?: number;
  /** Bills at least this many seconds per sandbox. */
  minimumSeconds?: number;
  /** Fee per sandbox started. */
  perSandboxUsd?: number;
  /** Something about how this number was measured that a reader should know. */
  note?: string;
  measuredAt: string;
}
export interface PublishedLoadRow {
  name: string;
  /** How many were asked for at once, and how many started. */
  n: number;
  ok: number;
  /** Always 0 in published data: a batch an account limit cut short is not published (not tested at that size). */
  limited: number;
  size?: BenchmarkSize;
  createFailures?: number;
  commandFailures?: number;
  taskFailures?: number;
  cleanupFailures?: number;
  p50Ms?: number;
  p99Ms?: number;
  wallMs: number;
  /** Cost per 100 sandboxes, scaled from the ones that ran. */
  usdPer100?: number;
  measuredAt: string;
}
export interface PublishedLoad {
  /** Sandboxes asked for at once. */
  n: number;
  /** Providers with no result at this size: an account limit stopped their batch short, so it tested nothing. */
  notTested?: { provider: string; name: string }[];
  /** "start": one command each; "rl": a short Python step each; "agents": the minute-long agent loop each. */
  job: "start" | "rl" | "agents";
  rows: Record<string, PublishedLoadRow>;
}
/** The published benchmark numbers, as the website and the SDK carry them. */
export interface PublishedData {
  schema: 1;
  /** Newest measurement in the data. */
  dataThrough: string;
  start: Record<string, PublishedStart>;
  jobs: Partial<Record<Exclude<RecJob, "start">, Record<string, PublishedJob>>>;
  load: PublishedLoad[];
  /** Start fees above included allowances. The benchmark estimates exclude these charges. */
  conditionalStartFees?: Record<string, { minUsd: number; maxUsd: number; source: string; when?: string }>;
}

export interface RecommendOptions {
  /** The job to run. Default "short". */
  job?: RecJob;
  /** How many sandboxes at once. From 10 up, start times under that load are used where measured. Default 1. */
  count?: number;
  /** Default "value". */
  priority?: RecPriority;
  /** Jobs run in a sandbox that's already running (no start, minimum or per-sandbox fee). Default false. */
  reuse?: boolean;
  /** Only these providers (for example the ones you have keys for). */
  providers?: readonly string[];
  /** How many to return. Default all. */
  limit?: number;
}

export interface Recommendation {
  rank: number;
  provider: string;
  name: string;
  /** Nominal sandbox size used for the single-run measurement. */
  size?: BenchmarkSize;
  /** Seconds for one job, start included unless reusing. */
  secondsEach: number;
  /** Cost of one job; for "start", undefined (see hourlyUsd). */
  usdEach?: number;
  /** Cost of all `count` jobs. */
  usdTotal?: number;
  /** List price per hour at the size it ran, for "start". */
  hourlyUsd?: number;
  /** Share of runs that worked (refusals for the benchmarking account's own limit left out). */
  successRate: number;
  /** Runs behind the numbers. */
  runs: number;
  /**
   * True when this provider was measured at a different sandbox size than most of the others. A smaller or
   * larger machine is a different product at a different price, so the row is listed after the ranked ones
   * and takes no part in the medians; `size` says what it ran at.
   */
  otherSize?: true;
  /** Cost and time together, each against the median and divided by the success rate; 1.0 is the median, lower is better. */
  valueScore: number;
  /** The burst size the at-once numbers come from, when `count` is 10 or more and the provider started all of them. */
  measuredAtOnce?: number;
  /** Median time to ready when that many were asked for at once. */
  readyAtOnceMs?: number;
  notes: string[];
  measuredAt: string;
}

export interface RecommendResult {
  job: RecJob;
  count: number;
  priority: RecPriority;
  reuse: boolean;
  /** How the ranking was made, in a sentence. */
  basis: string;
  dataThrough: string;
  results: Recommendation[];
}

const LOAD_JOB: Record<RecJob, PublishedLoad["job"]> = {
  start: "start",
  short: "start",
  long: "start",
  python: "rl",
  download: "start",
  agent: "agents",
  repo: "start",
  assistant: "start",
  browser: "start",
};

const sizeLabel = (s: BenchmarkSize) => `${s.vcpu} vCPU / ${s.memoryGb} GB`;

/** The sandbox size most rows were measured at: the only size a ranking compares. Ties go to the larger size. */
export function comparisonSize(sizes: (BenchmarkSize | undefined)[]): BenchmarkSize | undefined {
  const seen = new Map<string, { size: BenchmarkSize; n: number }>();
  for (const s of sizes) {
    if (!s) continue;
    const k = `${s.vcpu}x${s.memoryGb}`;
    seen.set(k, { size: s, n: (seen.get(k)?.n ?? 0) + 1 });
  }
  return [...seen.values()].sort((a, b) => b.n - a.n || b.size.vcpu - a.size.vcpu || b.size.memoryGb - a.size.memoryGb)[0]?.size;
}

const mid = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length === 0 ? 1 : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Rank providers for a job from the published benchmarks. Costs and times are per successful job: each is
 * divided by the provider's success rate, so one that fails often pays for it. For `count` of 10 or more, the
 * start time is the one measured with that many asked for at once (the largest measured size not above
 * `count`); providers not tested at that size are listed after the ones that were. A batch that an account
 * limit stopped short is not in the published data at all, so it is never read as the provider failing.
 *
 * Only providers measured at the same sandbox size are ranked against each other: that size is the one most of
 * them ran at (`comparisonSize`). A provider measured at another size is listed after them with `otherSize` and a
 * note, and its numbers stay out of the medians.
 */
export function recommend(data: PublishedData, opts: RecommendOptions = {}): RecommendResult {
  const job = opts.job ?? "short";
  const count = Math.max(1, Math.floor(opts.count ?? 1));
  const priority = opts.priority ?? "value";
  const reuse = job !== "start" && !!opts.reuse;
  const only = opts.providers ? new Set(opts.providers) : undefined;

  const loads = data.load.filter((l) => l.job === LOAD_JOB[job] && l.n <= count).sort((a, b) => b.n - a.n);
  const load = count >= 10 && !reuse ? loads[0] : undefined;

  type Raw = Omit<Recommendation, "rank" | "valueScore"> & { usdKey: number };
  const raw: Raw[] = [];
  const startRows = Object.entries(data.start).filter(([id]) => !only || only.has(id));
  // Use one timing definition across the cohort. Legacy reports did not store paired readiness.
  const paired = startRows.length > 0 && startRows.every(([, s]) => s.medianReadyMs !== undefined);
  if (job === "start") {
    for (const [id, s] of startRows) {
      raw.push({ provider: id, name: s.name, ...(s.size ? { size: s.size } : {}), secondsEach: (paired ? s.medianReadyMs! : s.medianCreateMs) / 1000, hourlyUsd: s.hourlyUsd, successRate: s.successRate, runs: s.runs, notes: [], measuredAt: s.measuredAt, usdKey: s.hourlyUsd });
    }
  } else {
    for (const [id, j] of Object.entries(data.jobs[job] ?? {})) {
      if (only && !only.has(id)) continue;
      const usd = reuse ? j.reusedUsd : j.taskUsd;
      const notes: string[] = [];
      if (!reuse && j.minimumSeconds && j.minimumSeconds > 1) notes.push(`bills at least ${j.minimumSeconds} s per sandbox`);
      if (!reuse && j.perSandboxUsd) notes.push(`$${j.perSandboxUsd} per sandbox started`);
      if (j.note) notes.push(j.note);
      raw.push({
        provider: id,
        name: j.name,
        ...(j.size ? { size: j.size } : {}),
        secondsEach: (j.taskMs + (reuse ? 0 : j.createMs)) / 1000,
        usdEach: usd,
        usdTotal: usd * count,
        successRate: j.successRate,
        runs: j.runs,
        notes,
        measuredAt: j.measuredAt,
        usdKey: usd,
      });
    }
  }

  const cohort = comparisonSize(raw.map((r) => r.size));
  const mostRuns = Math.max(1, ...raw.map((r) => r.runs));
  for (const r of raw) {
    if (cohort && r.size && (r.size.vcpu !== cohort.vcpu || r.size.memoryGb !== cohort.memoryGb)) {
      r.otherSize = true;
      r.notes.push(`measured at ${sizeLabel(r.size)}, not ${sizeLabel(cohort)}: listed after the others, not ranked against them`);
    }
    const fee = data.conditionalStartFees?.[r.provider];
    if (!reuse && fee) r.notes.push(`excludes ${fee.minUsd === fee.maxUsd ? `$${fee.minUsd}` : `$${fee.minUsd}–$${fee.maxUsd}`} per start ${fee.when ?? "above allowance"}`);
    if (r.runs < mostRuns / 2) r.notes.push(`only ${r.runs} runs`);
    if (r.successRate < 1) r.notes.push(`${Math.round(r.successRate * 100)}% of runs worked`);
    if (!load) continue;
    const l = load.rows[r.provider];
    if (l && l.ok === l.n && l.p50Ms !== undefined) {
      r.measuredAtOnce = l.n;
      r.readyAtOnceMs = l.p50Ms;
      // Swap the one-at-a-time start for the start under load.
      const startS = job === "start" ? r.secondsEach : r.secondsEach - (data.jobs[job as Exclude<RecJob, "start">]?.[r.provider]?.createMs ?? 0) / 1000;
      r.secondsEach = (job === "start" ? 0 : startS) + l.p50Ms / 1000;
    } else if (l) {
      r.notes.push(`${l.ok} of ${l.n} started when asked for at once`);
    } else {
      r.notes.push(`not tested at ${load.n} at once`);
    }
  }

  const ok = (r: Raw) => Math.max(r.successRate, 0.01);
  const sameSize = raw.filter((r) => !r.otherSize);
  const midCost = mid(sameSize.map((r) => r.usdKey / ok(r)));
  const midTime = mid(sameSize.map((r) => r.secondsEach / ok(r)));
  const scored = raw.map((r) => ({ ...r, valueScore: (r.usdKey / ok(r) / midCost) * (r.secondsEach / ok(r) / midTime) }));
  const key = (r: (typeof scored)[number]) =>
    priority === "cost" ? r.usdKey / ok(r) : priority === "speed" ? r.secondsEach / ok(r) : r.valueScore;
  const atScale = (r: Raw) => (load && r.measuredAtOnce === undefined ? 1 : 0);
  const offSize = (r: Raw) => (r.otherSize ? 1 : 0);
  scored.sort((a, b) => offSize(a) - offSize(b) || atScale(a) - atScale(b) || key(a) - key(b) || a.provider.localeCompare(b.provider));

  const results = scored.slice(0, opts.limit ?? scored.length).map(({ usdKey: _, ...r }, i) => ({ ...r, rank: i + 1, valueScore: Math.round(r.valueScore * 100) / 100 }));
  const what = job === "start" ? "starting a sandbox" : `the ${job} job${reuse ? " in a running sandbox" : " in a new sandbox"}`;
  const by = priority === "cost" ? "lowest cost" : priority === "speed" ? "shortest time" : "best value (cost times time, each against the median)";
  const basis = !results.length ? `No current verified results for ${what}.` :
    `Ranked by ${by} for ${what} with a success-rate adjustment` +
    (load ? `, with readiness measured on batches of ${load.n}; providers not tested at that size, or that did not finish the batch, are listed after` : "") +
    (job === "start" && !paired ? ". Single-request timings use the create response; the first command is measured separately" : "") +
    (cohort && results.some((r) => r.otherSize) ? `. Compared at ${sizeLabel(cohort)}; providers measured at another size are listed after, not ranked against the rest` : "") + ".";
  return { job, count, priority, reuse, basis, dataThrough: data.dataThrough, results };
}
