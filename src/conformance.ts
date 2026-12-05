import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CATALOG } from "./catalog.js";
import { CHECK_STEPS, type CheckReport, type CheckStatus } from "./check.js";
import type { ProviderId } from "./types.js";

/** A `sandboxrouter check --save` file: one real run of every check step on one provider. */
export interface SavedCheck extends CheckReport {
  tool: "sandboxrouter-check";
  version: string;
  date: string;
  platform: string;
  /** GitHub username of whoever ran it, from `--by`. */
  by?: string;
}

export interface ConformanceRow {
  provider: ProviderId;
  name: string;
  /** Null when nobody has saved a real run for this provider yet. */
  run: null | {
    date: string;
    version: string;
    /** GitHub username of whoever ran it, when they gave one. */
    by: string | null;
    passed: number;
    /** Steps that ran and failed, with why. */
    failed: { step: string; detail?: string }[];
    /** Steps that don't apply (pause on adapters without it). */
    skipped: string[];
    /** Steps added to `check` after this run, so not covered by it. */
    notRun: string[];
    /** Steps that passed with a caveat, e.g. output only arrives at the end. */
    notes: { step: string; detail?: string }[];
    steps: Record<string, CheckStatus | "not run">;
  };
}

/**
 * The releases after a check that changed the provider it checked: versions released after the day of the
 * check whose changelog has an entry under "Changed" or "Fixed" titled "<Provider>: ...". A check says what
 * was true of the adapter on the day it ran, so a later change means the result is older than the code.
 * Read from the changelog, not from git, so every build gets the same answer.
 */
export function changedSinceCheck(changelog: string, provider: { id: string; name: string }, checkedOn: string): string[] {
  const day = checkedOn.slice(0, 10);
  const short = provider.name.replace(/ \(.*\)$/, "");
  const names = [provider.id, short, short.replace(/ (AI Agent )?Sandbox(es)?$/, "")].map((n) => n.toLowerCase());
  const out: string[] = [];
  let version = "";
  let released = "";
  let section = "";
  for (const line of changelog.split("\n")) {
    const v = line.match(/^## (\d+\.\d+\.\d+) \((\d{4}-\d{2}-\d{2})\)/);
    if (v) {
      [, version, released] = v;
      section = "";
      continue;
    }
    const h = line.match(/^### (.+)/);
    if (h) {
      section = h[1].trim();
      continue;
    }
    const title = line.match(/^- \*\*([^:*]+):/)?.[1].trim().toLowerCase();
    if (!title || !version || released <= day || !["Changed", "Fixed"].includes(section)) continue;
    if (names.includes(title) && !out.includes(version)) out.push(version);
  }
  return out.reverse();
}

export interface LiveStatus {
  status: "passed" | "failing" | "untested";
  /** The result with the day it was last checked, e.g. "passed, last checked 2026-11-13". */
  label: string;
  /** The day (YYYY-MM-DD) of the last saved check, when there is one. */
  checked?: string;
  /** Releases after that check that changed this provider (`changedSinceCheck`); the check has not been re-run on them. */
  changedSince?: string[];
}

/**
 * Status of a provider's last real-account run, for tables: "passed" (every step that applies), "failing"
 * (the last run had failures), or "untested" (only mock-tested; no real run saved yet). The label always
 * carries the day of that run as "last checked", because a pass is a statement about that day. Give the
 * changelog to also learn whether the provider's adapter changed after it.
 */
export function liveStatus(row: ConformanceRow, changelog?: string): LiveStatus {
  const r = row.run;
  if (!r) return { status: "untested", label: "not run yet" };
  const day = r.date.slice(0, 10);
  const changed = changelog ? changedSinceCheck(changelog, { id: row.provider, name: row.name }, day) : [];
  const stale = changed.length ? `; changed in ${changed.join(", ")}, not re-checked` : "";
  const result = r.failed.length ? `failed ${r.failed.length} step${r.failed.length > 1 ? "s" : ""}` : "passed";
  return {
    status: r.failed.length ? "failing" : "passed",
    label: `${result}, last checked ${day}${stale}`,
    checked: day,
    ...(changed.length ? { changedSince: changed } : {}),
  };
}

/** Saved check runs in `dir` (default results/conformance), keyed by provider. */
export function loadConformance(dir = "results/conformance"): Map<ProviderId, SavedCheck> {
  const out = new Map<ProviderId, SavedCheck>();
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return out;
  }
  for (const f of files) {
    try {
      const r = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (r?.tool === "sandboxrouter-check" && Array.isArray(r.results)) out.set(r.provider, r);
    } catch {
      // Not a check file.
    }
  }
  return out;
}

/** One row per sandbox provider in the catalog, scored against the current list of check steps. */
export function conformanceTable(saved = loadConformance()): ConformanceRow[] {
  return CATALOG.map((c) => {
    const r = saved.get(c.id);
    if (!r) return { provider: c.id, name: c.name, run: null };
    const by = new Map(r.results.map((x) => [x.step, x]));
    const steps = Object.fromEntries(CHECK_STEPS.map((s) => [s, by.get(s)?.status ?? ("not run" as const)]));
    const pick = (st: CheckStatus) => r.results.filter((x) => x.status === st);
    return {
      provider: c.id,
      name: c.name,
      run: {
        date: r.date,
        version: r.version,
        by: r.by ?? null,
        passed: pick("pass").length + pick("info").length,
        failed: pick("fail").map((x) => ({ step: x.step, detail: x.detail })),
        skipped: pick("skip").map((x) => x.step),
        // A failed create ends the run early; that's a failure, not missing coverage.
        notRun: by.get("create")?.status === "fail" ? [] : CHECK_STEPS.filter((s) => !by.has(s)),
        notes: pick("info").map((x) => ({ step: x.step, detail: x.detail })),
        steps,
      },
    };
  });
}
