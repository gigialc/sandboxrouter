import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { benchmarksPublishable, billingRules, CATALOG, cpuHourlyAtFull, hourlyCost, planOnlyStartFee, withOwnImages } from "./catalog.js";
import { BILLED_VS_LIST } from "./billing.js";
import { AGENT_TASK_VERSION } from "./agent-bench.js";
import { isCurrentTask, TASK_VERSION, taskByVersion, taskUsd, type PhaseMs } from "./task.js";
import { median } from "./bench-store.js";
import { KILL_WAITS_UNTIL_GONE, type BenchRow } from "./bench.js";
import { sizeOf, type Size } from "./router.js";
import type { ProviderId, SandboxSpec } from "./types.js";

const sameSize = (a: Size, b: Size) => a.vcpu === b.vcpu && a.memoryGb === b.memoryGb;
const DEFAULT_SIZE = { vcpu: 2, memoryGb: 4 };
const requestedSize = (spec: SandboxSpec): Size => ({
  vcpu: spec.vcpu ?? DEFAULT_SIZE.vcpu,
  memoryGb: spec.memoryGb ?? DEFAULT_SIZE.memoryGb,
});

/**
 * A shareable bench result. People submit these as PRs to results/, and `sandboxrouter
 * leaderboard` renders every submission into one static page. No server, nothing to trust but
 * the files in the repo.
 */
export interface BenchReport {
  tool: "sandboxrouter";
  version: string;
  date: string;
  /** Free text from the submitter, e.g. "us-east-1 c7g.large" or "Berlin, home fiber". */
  label?: string;
  /** GitHub username of whoever ran it, from `--by`. */
  by?: string;
  runs: number;
  spec: SandboxSpec;
  /** Set when the run also timed the standard task (`bench --task`): which version of it (src/task.ts). */
  task?: string;
  node: string;
  platform: string;
  rows: BenchRow[];
}

export function makeReport(rows: BenchRow[], opts: { version: string; runs: number; spec: SandboxSpec; label?: string; by?: string; task?: string }): BenchReport {
  return {
    tool: "sandboxrouter",
    version: opts.version,
    date: new Date().toISOString(),
    label: opts.label,
    ...(opts.by ? { by: opts.by } : {}),
    runs: opts.runs,
    // Only the shape matters for comparison; never ship env or metadata.
    spec: { vcpu: opts.spec.vcpu, memoryGb: opts.spec.memoryGb },
    ...(opts.task ? { task: opts.task } : {}),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    // Providers whose terms forbid publishing benchmarks stay out of anything meant to be shared.
    rows: rows.filter((r) => benchmarksPublishable(r.provider)).map(({ lastError: _drop, ...r }) => r),
  };
}

export function loadReports(dir: string): BenchReport[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out: BenchReport[] = [];
  for (const f of files.sort()) {
    try {
      const r = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (r?.tool === "sandboxrouter" && Array.isArray(r.rows)) out.push(r);
    } catch {
      /* skip unreadable files */
    }
  }
  return out;
}

export interface LeaderRow {
  provider: ProviderId;
  name: string;
  submissions: number;
  medianCreateMs?: number;
  medianExecMs?: number;
  medianReadyMs?: number;
  /** Median time for the delete call to return, from each location's newest run that timed it. */
  medianKillMs?: number;
  /** The delete time covers waiting until the sandbox is gone (`KILL_WAITS_UNTIL_GONE`). */
  killWaitsUntilGone?: boolean;
  successRate: number;
  /** Runs behind the row that the provider was asked to do (refusals for an account limit left out). */
  runs: number;
  /** List price for the size the bench runs it at (`size`). */
  hourlyUsd: number;
  /** The size bench runs: 2 vCPU / 4 GB, or the provider's fixed default size. */
  size: { vcpu: number; memoryGb: number };
  /** Date (ISO) of the newest run behind this row. */
  measuredAt: string;
}

const KNOWN = new Set(CATALOG.map((c) => c.id));

/**
 * Each provider's best-sampled recent run from each location (report label), then the median across
 * locations, so one heavy submitter can't skew a provider. Within the last 30 days of a location's runs,
 * the one with the most runs wins (a 100-run start-time benchmark over a 3-run job that also timed starts);
 * ties go to the newest.
 */
export function aggregate(reports: BenchReport[], cohort: Size = DEFAULT_SIZE): LeaderRow[] {
  const comparable = reports.filter((r) => sameSize(requestedSize(r.spec ?? {}), cohort));
  const latest = new Map<string, { row: BenchRow; date: string }>();
  const newest = new Map<string, string>();
  for (const rep of comparable) for (const r of rep.rows) {
    const key = `${r.provider}\u0000${rep.label ?? ""}`;
    if ((newest.get(key) ?? "") < rep.date) newest.set(key, rep.date);
  }
  const MONTH = 30 * 86_400_000;
  // Delete timing is newer than most reports: take it from each location's newest run that has it.
  const kills = new Map<string, { row: BenchRow; date: string }>();
  for (const rep of comparable) {
    for (const r of rep.rows) {
      if (!KNOWN.has(r.provider)) continue;
      const key = `${r.provider}\u0000${rep.label ?? ""}`;
      if (Date.parse(newest.get(key)!) - Date.parse(rep.date) > MONTH) continue;
      if (typeof r.medianKillMs === "number" && rep.date > (kills.get(key)?.date ?? "")) kills.set(key, { row: r, date: rep.date });
      const seen = latest.get(key);
      if (!seen || r.runs > seen.row.runs || (r.runs === seen.row.runs && rep.date > seen.date)) latest.set(key, { row: r, date: rep.date });
    }
  }
  const by = new Map<ProviderId, { row: BenchRow; date: string }[]>();
  for (const x of latest.values()) by.set(x.row.provider, [...(by.get(x.row.provider) ?? []), x]);
  const rows: LeaderRow[] = [...by.entries()].map(([id, xs]) => {
    const latestRow = xs.reduce((a, b) => a.date >= b.date ? a : b).row;
    const size = latestRow.size ?? sizeOf(id, cohort);
    const matching = xs.filter(({ row }) => sameSize(row.size ?? sizeOf(id, cohort), size));
    const rs = matching.map((x) => x.row);
    const runs = rs.reduce((n, r) => n + r.runs, 0);
    const ok = rs.reduce((n, r) => n + (r.runs - r.failures), 0);
    // Refusals for a limit on the benchmarking account aren't the provider failing: leave them out of the rate.
    const attempted = runs - rs.reduce((n, r) => n + (r.limited ?? 0), 0);
    const killed = [...kills.values()].filter(({ row }) => row.provider === id && sameSize(row.size ?? sizeOf(id, cohort), size)).map(({ row }) => row.medianKillMs!);
    return {
      provider: id,
      name: CATALOG.find((c) => c.id === id)!.name,
      submissions: rs.length,
      medianCreateMs: median(rs.map((r) => r.medianCreateMs).filter((n): n is number => typeof n === "number")),
      medianExecMs: median(rs.map((r) => r.medianExecMs).filter((n): n is number => typeof n === "number")),
      medianReadyMs: rs.every((r) => r.medianReadyMs !== undefined) ? median(rs.map((r) => r.medianReadyMs!)) : undefined,
      ...(killed.length ? { medianKillMs: median(killed), ...(KILL_WAITS_UNTIL_GONE.has(id) ? { killWaitsUntilGone: true } : {}) } : {}),
      successRate: attempted ? ok / attempted : 0,
      runs: attempted,
      hourlyUsd: hourlyCost(id, measured(size)),
      size,
      measuredAt: matching.map((x) => x.date).sort().at(-1)!,
    };
  });
  return rows.sort((a, b) => (a.medianCreateMs ?? Infinity) - (b.medianCreateMs ?? Infinity));
}

export interface TaskRow {
  provider: ProviderId;
  name: string;
  /** The size it ran at: 2 vCPU / 4 GB, or the provider's fixed default size. */
  size: { vcpu: number; memoryGb: number };
  createMs: number;
  taskMs: number;
  phasesMs: PhaseMs;
  /** USD per hour at that size: list price, corrected by measured bills (`BILLED_VS_LIST`). */
  hourlyUsd: number;
  /** What one task is billed: start plus task, with the minimum charge, billing step and per-sandbox fee; active-CPU providers by the CPU time it used. */
  taskUsd: number;
  /** What one job costs in a sandbox that's already running (no start, minimum or per-sandbox fee). */
  reusedUsd: number;
  /** All requests in the comparison, including failed starts and limits. */
  runs: number;
  ok: number;
  limited: number;
  /** Share of those runs that finished the job. */
  successRate: number;
  /** CPU time the task used across all vCPUs (median), where the sandbox shows /proc/stat. */
  cpuMs?: number;
  /** True when the provider bills CPU only while busy, so `taskUsd` counts `cpuMs` rather than every core. */
  activeCpu: boolean;
  minimumSeconds: number;
  perSandboxUsd: number;
  measuredAt: string;
}

/**
 * Cost of the standard task (src/task.ts) per provider, from reports made with `bench --task` at
 * `version` (the short task's by default; TASKS.long.version for `--long`): each provider's latest run
 * from each location, then the median across locations (as `aggregate` does). Cheapest task first.
 */
function currentTaskRows(reports: BenchReport[], version: string, cohort: Size) {
  const latest = new Map<string, { row: BenchRow; date: string }>();
  if (!isCurrentTask(version)) return new Map<ProviderId, { row: BenchRow; date: string }[]>();
  for (const rep of reports) {
    if (rep.task !== version || !sameSize(requestedSize(rep.spec ?? {}), cohort)) continue;
    for (const r of rep.rows) {
      if (!KNOWN.has(r.provider) || r.size === undefined || r.taskOk === undefined) continue;
      const key = `${r.provider}\u0000${rep.label ?? ""}`;
      const seen = latest.get(key);
      if (!seen || rep.date > seen.date) latest.set(key, { row: r, date: rep.date });
    }
  }
  const by = new Map<ProviderId, { row: BenchRow; date: string }[]>();
  for (const x of latest.values()) by.set(x.row.provider, [...(by.get(x.row.provider) ?? []), x]);
  // Keep a provider's region samples comparable when its default shape changes between reports.
  for (const [id, xs] of by) {
    const newest = xs.reduce((a, b) => a.date >= b.date ? a : b);
    by.set(id, xs.filter((x) => sameSize(x.row.size!, newest.row.size!)));
  }
  return by;
}

export function taskOutcomes(reports: BenchReport[], version: string, cohort: Size = DEFAULT_SIZE) {
  return [...currentTaskRows(reports, version, cohort)].map(([provider, xs]) => ({
    provider,
    name: CATALOG.find((c) => c.id === provider)!.name,
    requested: xs.reduce((n, x) => n + x.row.runs, 0),
    completed: xs.reduce((n, x) => n + x.row.taskOk!, 0),
    limited: xs.reduce((n, x) => n + (x.row.limited ?? 0), 0),
    failures: xs.reduce((n, x) => n + x.row.failures - (x.row.limited ?? 0), 0),
    taskFailures: xs.reduce((n, x) => n + x.row.runs - x.row.failures - x.row.taskOk!, 0),
  }));
}

export function taskTable(reports: BenchReport[], version: string = TASK_VERSION, cohort: Size = DEFAULT_SIZE): TaskRow[] {
  const def = taskByVersion(version);
  if (!def || !isCurrentTask(version)) return [];
  const rows = [...currentTaskRows(reports, version, cohort)].flatMap(([id, xs]): TaskRow[] => {
    const rs = xs.map((x) => x.row);
    const successful = rs.filter((r) => r.taskOk! > 0 && r.taskPhasesMs && r.medianTaskMs !== undefined && r.medianTaskReadyMs !== undefined);
    if (!successful.length) return [];
    const createMs = median(successful.map((r) => r.medianTaskReadyMs!))!;
    const taskMillis = median(successful.map((r) => r.medianTaskMs!))!;
    const phasesMs: PhaseMs = Object.fromEntries(def.phases.map((p) => [p.id, median(successful.map((r) => r.taskPhasesMs![p.id]))!]));
    // The job's own CPU hint (the agent loop's 10%) prices it the way its sandboxes were started.
    const size = { ...rs[0].size!, ...(def.cpuUtilization ? { cpuUtilization: def.cpuUtilization } : {}) };
    const ratio = BILLED_VS_LIST[id]?.ratio ?? 1;
    const hourlyUsd = hourlyCost(id, measured(size)) * ratio;
    const rules = billingRules(id);
    const cpus = successful.map((r) => r.medianTaskCpuMs).filter((n): n is number => typeof n === "number");
    // A container can show the whole host's /proc/stat (Daytona does): a reading beyond what the sandbox's
    // own vCPUs could do in that time isn't the sandbox's, so it's dropped and the task is priced at full CPU.
    const read = cpus.length === successful.length ? median(cpus) : undefined;
    const cpuMs = read !== undefined && read <= size.vcpu * taskMillis * 1.1 ? read : undefined;
    const cores = successful.map((r) => r.medianTaskMaxCoreMs).filter((n): n is number => typeof n === "number");
    const coreRead = cores.length === successful.length ? median(cores) : undefined;
    const maxCoreMs = cpuMs !== undefined && coreRead !== undefined && coreRead <= taskMillis * 1.1 ? coreRead : undefined;
    const runs = rs.reduce((n, r) => n + r.runs, 0);
    const ok = rs.reduce((n, r) => n + r.taskOk!, 0);
    const limited = rs.reduce((n, r) => n + (r.limited ?? 0), 0);
    return [{
      provider: id,
      name: CATALOG.find((c) => c.id === id)!.name,
      size,
      createMs,
      taskMs: taskMillis,
      phasesMs,
      hourlyUsd,
      // A fee only one plan pays (Sail's free plan) is noted beside the table, not counted in it.
      taskUsd: taskUsd(id, measured(size), createMs, taskMillis, cpuMs, ratio, false, maxCoreMs) - planOnlyStartFee(id),
      reusedUsd: taskUsd(id, measured(size), createMs, taskMillis, cpuMs, ratio, true, maxCoreMs),
      runs,
      ok,
      limited,
      // A request the provider refused for the benchmarking account's own limit isn't a failed job: it never ran.
      successRate: runs - limited > 0 ? ok / (runs - limited) : 0,
      ...(cpuMs !== undefined ? { cpuMs } : {}),
      activeCpu: cpuHourlyAtFull(id, measured(size)) > 0,
      minimumSeconds: rules.minSeconds,
      perSandboxUsd: rules.perSandboxUsd - planOnlyStartFee(id),
      measuredAt: xs.map((x) => x.date).sort().at(-1)!,
    }];
  });
  return rows.sort((a, b) => a.taskUsd - b.taskUsd || a.provider.localeCompare(b.provider));
}

const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function bar(value: number | undefined, max: number, text: string, tip: string): string {
  if (value === undefined) return `<td class="num muted">n/a</td>`;
  const pct = max > 0 ? Math.max(1.5, (value / max) * 100) : 0;
  return `<td class="barcell" tabindex="0" data-tip="${esc(tip)}" aria-label="${esc(tip)}">
    <div class="track"><div class="bar" style="width:${pct.toFixed(1)}%"></div></div><span class="val">${esc(text)}</span></td>`;
}

/** One self-contained HTML page: a sorted table with an inline bar per measure, each on its own scale. */
export function renderLeaderboard(reports: BenchReport[]): string {
  const rows = aggregate(reports);
  const maxCreate = Math.max(0, ...rows.map((r) => r.medianCreateMs ?? 0));
  const maxPrice = Math.max(0, ...rows.map((r) => r.hourlyUsd));
  const dates = reports.map((r) => r.date).sort();
  const span = dates.length ? `${dates[0].slice(0, 10)} to ${dates.at(-1)!.slice(0, 10)}` : "no submissions yet";

  const body = rows
    .map(
      (r, i) => `<tr>
  <td class="num rank">${i + 1}</td>
  <th scope="row">${esc(r.name)}</th>
  ${bar(r.medianCreateMs, maxCreate, r.medianCreateMs === undefined ? "" : `${r.medianCreateMs.toLocaleString("en-US")} ms`, `${r.name}: median cold start ${r.medianCreateMs} ms across ${r.submissions} submission${r.submissions === 1 ? "" : "s"}`)}
  <td class="num">${r.medianExecMs === undefined ? "n/a" : `${r.medianExecMs} ms`}</td>
  ${bar(r.hourlyUsd, maxPrice, `$${r.hourlyUsd.toFixed(3)}`, `${r.name}: $${r.hourlyUsd.toFixed(4)} per hour at list price, ${r.size.vcpu} vCPU / ${r.size.memoryGb} GB`)}
  <td class="num">${(r.successRate * 100).toFixed(0)}%</td>
  <td class="num muted">${r.submissions}</td>
</tr>`,
    )
    .join("\n");

  const subs = reports
    .map((r) => `<li>${esc(r.date.slice(0, 10))} · ${esc(r.label ?? "unlabeled")} · ${esc(r.platform)} · ${r.runs} runs · ${r.rows.length} providers</li>`)
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>sandboxrouter leaderboard</title>
<style>
.viz-root {
  color-scheme: light;
  --page: #f9f9f7; --surface-1: #fcfcfb; --text-primary: #0b0b0b; --text-secondary: #52514e;
  --text-muted: #898781; --grid: #e1e0d9; --baseline: #c3c2b7; --border: rgba(11,11,11,0.10);
  --series-1: #2a78d6;
}
@media (prefers-color-scheme: dark) {
  :root:where(:not([data-theme="light"])) .viz-root {
    color-scheme: dark;
    --page: #0d0d0d; --surface-1: #1a1a19; --text-primary: #f0efec; --text-secondary: #c3c2b7;
    --text-muted: #898781; --grid: #2c2c2a; --baseline: #383835; --border: rgba(255,255,255,0.10);
    --series-1: #3987e5;
  }
}
:root[data-theme="dark"] .viz-root {
  color-scheme: dark;
  --page: #0d0d0d; --surface-1: #1a1a19; --text-primary: #f0efec; --text-secondary: #c3c2b7;
  --text-muted: #898781; --grid: #2c2c2a; --baseline: #383835; --border: rgba(255,255,255,0.10);
  --series-1: #3987e5;
}
* { box-sizing: border-box; }
body { margin: 0; }
.viz-root { background: var(--page); color: var(--text-primary); min-height: 100vh;
  font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; padding: 48px 24px; }
main { max-width: 1040px; margin: 0 auto; }
h1 { font-size: 28px; margin: 0 0 4px; letter-spacing: -0.01em; }
.sub { color: var(--text-secondary); margin: 0 0 24px; }
.card { background: var(--surface-1); border: 1px solid var(--border); border-radius: 12px; padding: 8px 16px; overflow-x: auto; }
table { width: 100%; border-collapse: collapse; }
caption { text-align: left; color: var(--text-muted); font-size: 13px; padding: 12px 0 4px; caption-side: bottom; }
th, td { padding: 10px 8px; border-bottom: 1px solid var(--grid); text-align: left; white-space: nowrap; }
thead th { color: var(--text-muted); font-weight: 500; font-size: 13px; border-bottom-color: var(--baseline); }
tbody tr:last-child > * { border-bottom: 0; }
tbody th { font-weight: 600; }
.num { font-variant-numeric: tabular-nums; }
.rank, .muted { color: var(--text-muted); }
.barcell { min-width: 220px; position: relative; outline: none; }
.barcell { display: table-cell; }
.track { display: inline-block; vertical-align: middle; width: 140px; height: 12px; border-left: 1px solid var(--baseline); }
.bar { height: 12px; background: var(--series-1); border-radius: 0 4px 4px 0; }
.val { display: inline-block; vertical-align: middle; margin-left: 8px; color: var(--text-primary); font-variant-numeric: tabular-nums; }
.barcell:hover .bar, .barcell:focus .bar { filter: brightness(1.12); }
#tip { position: fixed; pointer-events: none; background: var(--surface-1); color: var(--text-primary);
  border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; font-size: 13px;
  box-shadow: 0 4px 16px rgba(0,0,0,0.12); opacity: 0; transition: opacity 80ms; max-width: 320px; white-space: normal; }
.notes { color: var(--text-secondary); font-size: 14px; margin-top: 24px; }
.notes ul { padding-left: 18px; color: var(--text-muted); }
a { color: inherit; }
</style>
</head>
<body class="viz-root">
<main>
  <h1>Sandbox cold starts</h1>
  <p class="sub">Time from <code>create()</code> to a usable sandbox, measured by <a href="https://github.com/gigialc/sandboxrouter">sandboxrouter bench</a>. ${reports.length} submission${reports.length === 1 ? "" : "s"}, ${esc(span)}.</p>
  <div class="card">
    <table>
      <thead><tr>
        <th>#</th><th>Provider</th><th>Cold start (median)</th><th>Exec round trip</th>
        <th>List price (size run)</th><th>Success</th><th>Submissions</th>
      </tr></thead>
      <tbody>
${body || `<tr><td colspan="7" class="muted">No results yet. Run <code>npx @sandboxrouter/sdk bench --share</code> and open a PR.</td></tr>`}
      </tbody>
    </table>
  </div>
  <div class="notes">
    <p>Sorted by cold start. Each bar column has its own scale. Cold start and exec are the median of each submission's medians, so one submitter can't dominate a provider. Latency includes the network between the submitter and each provider. Prices are list prices from each provider's pricing page (sources in <code>src/catalog.ts</code>); some bill active CPU only, so idle work costs less.</p>
    <p>Submissions:</p>
    <ul>${subs}</ul>
  </div>
</main>
<div id="tip" role="tooltip"></div>
<script>
  const tip = document.getElementById("tip");
  const show = (el, x, y) => { tip.textContent = el.dataset.tip; tip.style.left = (x + 14) + "px"; tip.style.top = (y + 14) + "px"; tip.style.opacity = 1; };
  for (const el of document.querySelectorAll("[data-tip]")) {
    el.addEventListener("mousemove", (e) => show(el, e.clientX, e.clientY));
    el.addEventListener("mouseleave", () => (tip.style.opacity = 0));
    el.addEventListener("focus", () => { const r = el.getBoundingClientRect(); show(el, r.left, r.bottom - 8); });
    el.addEventListener("blur", () => (tip.style.opacity = 0));
  }
</script>
</body>
</html>
`;
}


/** A saved `sandboxrouter burst` report (results/, tool "sandboxrouter-burst"). */
export interface BurstReport {
  tool: "sandboxrouter-burst";
  version: string;
  date: string;
  label?: string;
  by?: string;
  n: number;
  /** The job each sandbox ran, if any: a task version (src/task.ts). */
  task?: string;
  node: string;
  platform: string;
  rows: import("./burst.js").BurstRow[];
}

export function loadBursts(dir: string): BurstReport[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out: BurstReport[] = [];
  for (const f of files.sort()) {
    try {
      const r = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (r?.tool === "sandboxrouter-burst" && Array.isArray(r.rows)) out.push(r);
    } catch {
      /* skip unreadable files */
    }
  }
  return out;
}

/**
 * A burst that an account limit (a quota, plan cap or rate limit, the report's `limited` count) stopped short of
 * its size never tested the provider at that size. Such a row is not a result: it is left out of rankings and of
 * the published numbers, and listed only as "not tested at this size".
 */
export function cappedByLimit(r: { n: number; ok: number; limited?: number }): boolean {
  return r.ok < r.n && (r.limited ?? 0) > 0;
}

/** A table that compares fewer providers than this is not a ranking, and is not published as one. */
export const MIN_RANKED = 3;

/**
 * Each provider's latest burst of each kind (plain, or with a job), newest location wins, for the website:
 * how many started, time to interactive at p50/p95/p99, and what the burst cost. Most started first, then
 * fastest p50.
 */
export function burstTable(reports: BurstReport[], task?: string, n?: number) {
  const latest = new Map<string, { row: import("./burst.js").BurstRow; date: string; label?: string }>();
  for (const rep of reports) {
    if ((rep.task ?? undefined) !== task) continue;
    if (n !== undefined && rep.n !== n) continue;
    for (const r of rep.rows) {
      if (!KNOWN.has(r.provider) || !benchmarksPublishable(r.provider)) continue;
      const seen = latest.get(r.provider);
      if (!seen || rep.date > seen.date) latest.set(r.provider, { row: r, date: rep.date, label: rep.label });
    }
  }
  return [...latest.values()]
    .map(({ row, date, label }) => ({ ...row, name: CATALOG.find((c) => c.id === row.provider)!.name, measuredAt: date, label: label ?? null }))
    .sort((a, b) => b.ok - a.ok || (a.p50Ms ?? Infinity) - (b.p50Ms ?? Infinity));
}


/** A saved `sandboxrouter agentbench` report (results/, tool "sandboxrouter-agent"). */
export interface AgentReport {
  tool: "sandboxrouter-agent";
  date: string;
  label?: string;
  task: string;
  model: string;
  runs: number;
  rows: import("./agent-bench.js").AgentRow[];
}

/**
 * A size a run really had, priced as that size. Without this, a provider whose default image is smaller
 * (E2B, Daytona, OpenScale) would be priced at the default image's size even when the run used a bigger one.
 */
const measured = <T extends { vcpu: number; memoryGb: number }>(size: T) => withOwnImages(size) as T & { image: Record<string, string> };

export function loadAgentReports(dir: string): AgentReport[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out: AgentReport[] = [];
  for (const f of files.sort()) {
    try {
      const r = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (r?.tool === "sandboxrouter-agent" && Array.isArray(r.rows)) out.push(r);
    } catch {
      /* skip unreadable files */
    }
  }
  return out;
}

/** Each provider's latest real-agent result: done right first, then cheapest sandbox per session. */
export function agentTable(reports: AgentReport[]) {
  const latest = new Map<string, { row: import("./agent-bench.js").AgentRow; date: string; model: string }>();
  const current = reports.filter((r) => r.task === AGENT_TASK_VERSION);
  const cohort = current.reduce<AgentReport | undefined>((a, b) => !a || b.date > a.date ? b : a, undefined);
  for (const rep of reports) {
    if (rep.task !== AGENT_TASK_VERSION || rep.model !== cohort?.model) continue;
    for (const r of rep.rows) {
      if (!KNOWN.has(r.provider) || !benchmarksPublishable(r.provider)) continue;
      const seen = latest.get(r.provider);
      if (!seen || rep.date > seen.date) latest.set(r.provider, { row: r, date: rep.date, model: rep.model });
    }
  }
  return [...latest.values()]
    .map(({ row, date, model }) => ({ ...row, ...(row.medianUsd !== undefined ? { medianUsd: Math.max(0, row.medianUsd - planOnlyStartFee(row.provider)) } : {}), name: CATALOG.find((c) => c.id === row.provider)!.name, measuredAt: date, model }))
    .sort((a, b) => b.ok / Math.max(1, b.requested ?? b.runs) - a.ok / Math.max(1, a.requested ?? a.runs) || (a.medianUsd ?? Infinity) - (b.medianUsd ?? Infinity));
}
