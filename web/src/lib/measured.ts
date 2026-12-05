// How much data is behind each table on the benchmarks page, worked out from the same generated data the
// tables read: how many providers, how many runs each, and the dates of the runs. Every statement the site
// makes about "when" and "how often" comes from here, so no page carries one date for tables measured on
// different days.
import { site } from "@/lib/site";

export interface Coverage {
  id: string;
  title: string;
  providers: number;
  /** Runs behind each provider's row, in words. */
  samples: string;
  /** First and last day (UTC, YYYY-MM-DD) of the runs in the table. */
  from: string;
  to: string;
}

/** "2026-11-17", or "2026-11-17 to 2026-11-18". */
export function span(dates: string[]): string {
  const days = [...new Set(dates.filter(Boolean).map((d) => d.slice(0, 10)))].sort();
  return !days.length ? "" : days.length === 1 ? days[0] : `${days[0]} to ${days.at(-1)}`;
}

/** "3", or "3 to 105". */
export function range(ns: number[]): string {
  const lo = Math.min(...ns);
  const hi = Math.max(...ns);
  return lo === hi ? String(lo) : `${lo} to ${hi}`;
}

/** Every result so far was run from one machine in one place; reports label it rather than name a city. */
export const LOCATIONS = [...new Set(site.submissions.map((s) => s.label).filter((l): l is string => !!l))];
export const ONE_LOCATION = "one test machine in Europe";

function row(id: string, title: string, dates: string[], providers: number, samples: string): Coverage | null {
  const days = [...new Set(dates.map((d) => d.slice(0, 10)))].sort();
  return providers ? { id, title, providers, samples, from: days[0], to: days.at(-1)! } : null;
}

export function coverage(): Coverage[] {
  const start = site.leaderboard.filter((r) => r.runs > 0 && r.medianCreateMs !== undefined);
  const usage = site.costRuns.filter((r) => !r.error && r.billKind === "provider-usage");
  const out: (Coverage | null)[] = [
    row("speed", "Start time", start.map((r) => r.measuredAt), start.length, `${range(start.map((r) => r.runs))} requests per provider, one at a time`),
    ...site.tasks.kinds.map((k) =>
      row("task", `Real jobs: ${k.title}`, k.rows.map((r) => r.measuredAt), k.rows.length, `${range(k.rows.map((r) => r.runs - r.limited))} runs per provider`)),
    row("agent", "Real AI agent", site.agent.map((r) => r.measuredAt), site.agent.length, `${range(site.agent.map((r) => r.requested ?? r.runs))} sessions per provider`),
    ...site.load.map((k) => row("load", `At scale: ${k.title}, ${k.n} at once`, k.rows.map((r) => r.measuredAt), k.rows.length, `one batch of ${k.n} per provider`)),
    ...site.image.map((t) => row("image", `Straight from an image: ${t.image}`, t.rows.map((r) => r.measuredAt), t.rows.length, `one first start and up to ${t.repeats} later starts per provider`)),
    row("steady", "Over time", site.steady.map((r) => r.measuredAt), site.steady.length,
      site.steady.length ? `${range(site.steady.map((r) => r.runs))} runs per provider, ${site.steady[0].samples} samples each` : ""),
    row("assistant", "Assistant session", site.assistant.map((r) => r.measuredAt), site.assistant.length,
      site.assistant.length ? `${range(site.assistant.map((r) => r.runs))} sessions per provider` : ""),
    row("browser", "Browsing agent", site.browser.rows.map((r) => r.measuredAt), site.browser.rows.length,
      site.browser.rows.length ? `${range(site.browser.rows.map((r) => r.sessions))} sessions per provider` : ""),
    row("real-cost", "Provider-reported usage", usage.map((r) => r.date), new Set(usage.map((r) => r.provider)).size, `${usage.length} single-sandbox runs in all`),
  ];
  return out.filter((c): c is Coverage => c !== null);
}

/** One sentence for feeds and metadata: what was measured, how much, and that each table has its own dates. */
export function coverageSentence(): string {
  const all = coverage();
  const from = all.map((c) => c.from).sort()[0];
  const to = all.map((c) => c.to).sort().at(-1);
  return `Measured from ${ONE_LOCATION}, a few runs per provider and job, between ${from} and ${to}. Each table was measured on its own dates, listed with it`;
}
