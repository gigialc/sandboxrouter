import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { steadySummary } from "./steady.js";
import { assistantSummary } from "./assistant.js";
import { browserSummary } from "./browser.js";
import { join, relative } from "node:path";
import { benchmarksPublishable, CATALOG } from "./catalog.js";
import { CHECK_STEPS } from "./check.js";
import { isCurrentTask, taskByVersion } from "./task.js";
import { AGENT_TASK_VERSION } from "./agent-bench.js";

/**
 * Checks for the files people submit to results/: bench reports, saved `check` runs and `cost` runs.
 *
 * Submissions are self-reported, so nothing here can prove a number is real. What it can do is keep
 * the obvious problems out before a maintainer reviews the PR: unsupported formats, unknown
 * providers, impossible numbers, anything that looks like a key, and labels that
 * look like a home address or an email. CI runs it on every push and pull request
 * (`npm run results:check`), and on a pull request it also refuses edits to someone else's bench
 * report: a new run is a new file.
 */

export interface Issue {
  file: string;
  problem: string;
}

/** A GitHub handle, without the "@": what `--by` accepts and what reports store. */
export function contributor(by?: string): string | undefined {
  if (by === undefined) return undefined;
  const h = by.trim().replace(/^@/, "");
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(h)) {
    throw new Error(`--by takes a GitHub username, e.g. --by octocat (got "${by}")`);
  }
  return h;
}

const IDS = new Set<string>(CATALOG.map((c) => c.id));
/** A timing in a check step's note, e.g. "first output after 100 ms" or "threw after 3.0 s". */
const TIMING = /\d[\d,.]*\s?(?:ms|s|sec|seconds?)\b/i;

/**
 * A saved check as it may be published: for a provider whose terms forbid publishing benchmarks,
 * pass/fail stays and every timing goes (the per-step `ms`, and notes that quote a duration).
 */
export function publishableCheck<T extends { provider: string; results: { ms?: number; detail?: string }[] }>(saved: T): T {
  if (benchmarksPublishable(saved.provider)) return saved;
  return {
    ...saved,
    results: saved.results.map(({ ms: _ms, detail, ...r }) => ({ ...r, ...(detail && !TIMING.test(detail) ? { detail } : {}) })),
  };
}

const noBench = (id: unknown) => typeof id === "string" && IDS.has(id) && !benchmarksPublishable(id);
const NO_BENCH = "its terms don't allow publishing benchmarks (noBenchmarks in src/catalog.ts); leave it out of shared results";
const STEPS = new Set<string>(CHECK_STEPS);
const MAX_MS = 15 * 60_000;

/** Key and token shapes from the providers here and the usual suspects. Matches print as a prefix only. */
const SECRET_SHAPES: [string, RegExp][] = [
  ["Stripe-style or Sail key", /\bsk_(?:live_|test_)?[A-Za-z0-9]{16,}/],
  ["OpenAI-style key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["sandboxrouter key", /\bsr_live_[A-Za-z0-9_-]{20,}/],
  ["E2B key", /\be2b_[A-Za-z0-9]{20,}/],
  ["Daytona key", /\bdtn_[A-Za-z0-9]{20,}/],
  ["LangSmith key", /\blsv2_(?:sk|pt)_[A-Za-z0-9_]{20,}/],
  ["AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\./],
  ["bearer token", /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["key=value secret", /\b[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET)["']?\s*[:=]\s*["']?[A-Za-z0-9_\-./+]{16,}/],
];

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const IPV4 = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/;
/** "12 Main Street", "Calle Mayor 5", "Apt 4B": a street or a flat, which a label never needs. */
const ADDRESS =
  /\b\d+[A-Za-z]?\s+(?:[A-Za-zÀ-ÿ'.-]+\s+){0,3}(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|way|court|ct|place|pl|boulevard|blvd|terrace|close)\b\.?|\b(?:calle|carrer|rue|via|avenida|straße|strasse|str)\.?\s+[A-Za-zÀ-ÿ'.-]+(?:\s+[A-Za-zÀ-ÿ'.-]+){0,3}\s+\d+|\b(?:apt|apartment|flat|suite|unit|piso|puerta)\.?\s*#?\d+/i;

/** A registry image reference: optional host, path, then a tag or digest. No "user:password@". */
const IMAGE_REF = /^(?=.{1,200}$)[a-z0-9]+(?:[._-][a-z0-9]+)*(?::\d+)?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|@sha256:[a-f0-9]{64})$/;

const isNum = (n: unknown, min = 0, max = Infinity) => typeof n === "number" && Number.isFinite(n) && n >= min && n <= max;
const isCount = (n: unknown, max: number) => Number.isInteger(n) && isNum(n, 0, max);
const isSize = (size: any) => isNum(size?.vcpu, 0.1, 1024) && isNum(size?.memoryGb, 0.0625, 4096);

function checkDate(iso: unknown, now: number): string | undefined {
  if (typeof iso !== "string" || Number.isNaN(Date.parse(iso))) return "date is missing or not an ISO date";
  if (Date.parse(iso) > now + 86_400_000) return "date is in the future";
  if (Date.parse(iso) < Date.parse("2026-01-01")) return "date is before sandboxrouter existed";
}

function checkLabel(label: unknown): string | undefined {
  if (label === undefined || label === null) return;
  if (typeof label !== "string") return "label must be text";
  if (label.length > 80) return "label is longer than 80 characters";
  if (EMAIL.test(label)) return "label contains an email address";
  if (IPV4.test(label)) return "label contains an IP address";
  if (ADDRESS.test(label)) return 'label looks like a street address; use a city or cloud region, e.g. "Berlin" or "us-east-1"';
}

function checkBy(by: unknown): string | undefined {
  if (by === undefined) return;
  try {
    if (typeof by !== "string" || contributor(by) !== by) return 'by must be a GitHub username without the "@"';
  } catch (e) {
    return (e as Error).message;
  }
}

/** Problems with one parsed result file. `now` is injectable for tests. */
export function validateResult(j: any, now = Date.now()): string[] {
  const out: string[] = [];
  const add = (p?: string) => p && out.push(p);
  const provider = (id: unknown, where = "provider") => {
    if (typeof id !== "string" || !IDS.has(id)) out.push(`${where} "${String(id)}" is not in the catalog`);
  };
  if (!j || typeof j !== "object" || Array.isArray(j)) return ["not a result file: expected a JSON object with a \"tool\" field"];

  if (j.tool === "sandboxrouter") {
    add(checkDate(j.date, now));
    add(checkLabel(j.label));
    add(checkBy(j.by));
    if (!isNum(j.runs, 3, 1000)) out.push("runs must be at least 3");
    if (j.task !== undefined && typeof j.task !== "string") out.push("task must be the task version, e.g. \"v1\"");
    if (!Array.isArray(j.rows) || !j.rows.length) out.push("rows is empty");
    for (const r of Array.isArray(j.rows) ? j.rows : []) {
      provider(r?.provider, "row provider");
      if (noBench(r?.provider)) out.push(`${r.provider}: ${NO_BENCH}`);
      if (!isNum(r?.runs, 1, 1000)) out.push(`${r?.provider}: runs is not a positive number`);
      if (!isNum(r?.failures, 0, r?.runs ?? 0)) out.push(`${r?.provider}: failures must be between 0 and runs`);
      if (r?.limited !== undefined && !isNum(r.limited, 0, r?.failures ?? 0)) out.push(`${r?.provider}: limited must be between 0 and failures`);
      for (const k of ["medianCreateMs", "medianExecMs", "medianReadyMs", "medianKillMs", "medianTaskReadyMs"] as const) {
        if (r?.[k] !== undefined && !isNum(r[k], 1, MAX_MS)) out.push(`${r?.provider}: ${k} must be between 1 ms and 15 min`);
      }
      if (r?.failures < r?.runs && r?.medianCreateMs === undefined) out.push(`${r?.provider}: successful runs but no medianCreateMs`);
      if (r?.size !== undefined && !isSize(r.size)) out.push(`${r?.provider}: invalid sandbox size`);
      if (isCurrentTask(j.task)) {
        if (!isSize(j.spec) || !isSize(r?.size)) out.push(`${r?.provider}: current tasks must record requested and nominal sizes`);
        if (!isCount(r?.taskOk, (r?.runs ?? 0) - (r?.failures ?? 0))) out.push(`${r?.provider}: invalid completed task count`);
        if (r?.taskOk > 0 && (r.medianTaskMs === undefined || r.medianTaskReadyMs === undefined || !r.taskPhasesMs)) {
          out.push(`${r.provider}: completed tasks require task and readiness timings`);
        }
        if (r?.taskOk === 0 && (r.medianTaskMs !== undefined || r.medianTaskReadyMs !== undefined || r.taskPhasesMs)) {
          out.push(`${r.provider}: task timings require a completed task`);
        }
      }
      if (r?.createFailures !== undefined || r?.commandFailures !== undefined) {
        if (!isCount(r.createFailures, r.runs) || !isCount(r.commandFailures, r.runs) ||
            r.createFailures + r.commandFailures !== r.failures || (r.limited ?? 0) > r.createFailures) {
          out.push(`${r.provider}: create and command failure counts must reconcile with failures and limits`);
        }
      }
      if (r?.cleanupFailures !== undefined && !isCount(r.cleanupFailures, r.runs)) out.push(`${r.provider}: invalid cleanup failure count`);
      if (r?.medianTaskMs !== undefined && !isNum(r.medianTaskMs, 1, MAX_MS)) out.push(`${r?.provider}: medianTaskMs must be between 1 ms and 15 min`);
      if (r?.medianTaskCpuMs !== undefined && !isNum(r.medianTaskCpuMs, 0, 64 * MAX_MS)) out.push(`${r?.provider}: medianTaskCpuMs is out of range`);
      if (r?.medianTaskMaxCoreMs !== undefined && !isNum(r.medianTaskMaxCoreMs, 0, MAX_MS)) out.push(`${r?.provider}: medianTaskMaxCoreMs is out of range`);
      if (r?.taskPhasesMs !== undefined) {
        const ph = r.taskPhasesMs;
        const def = taskByVersion(j.task);
        if (j.task === undefined) out.push(`${r?.provider}: has task times but the report doesn't say which task (task)`);
        else if (!def) out.push(`${r?.provider}: unknown task "${String(j.task)}"`);
        else if (!ph || typeof ph !== "object" || def.phases.some((p) => !isNum(ph[p.id], 1, MAX_MS))) {
          out.push(`${r?.provider}: taskPhasesMs needs ${def.phases.map((p) => p.id).join(", ")}, each between 1 ms and 15 min`);
        }
      }
      if ("lastError" in (r ?? {})) out.push(`${r?.provider}: lastError must not be shared (it can hold account details)`);
    }
  } else if (j.tool === "sandboxrouter-check") {
    add(checkDate(j.date, now));
    add(checkBy(j.by));
    provider(j.provider);
    if (!Array.isArray(j.results) || !j.results.length) out.push("results is empty");
    for (const r of Array.isArray(j.results) ? j.results : []) {
      if (!STEPS.has(r?.step)) out.push(`unknown check step "${r?.step}"`);
      if (!["pass", "fail", "skip", "info"].includes(r?.status)) out.push(`${r?.step}: unknown status "${r?.status}"`);
      if (r?.ms !== undefined && !isNum(r.ms, 0, MAX_MS)) out.push(`${r?.step}: ms must be between 0 and 15 min`);
      if (noBench(j.provider) && (r?.ms !== undefined || (typeof r?.detail === "string" && TIMING.test(r.detail)))) {
        out.push(`${r?.step}: has timings, but ${j.provider}'s terms don't allow publishing performance information; save with check --save`);
      }
    }
  } else if (j.tool === "sandboxrouter-agent") {
    add(checkDate(j.date, now));
    add(checkLabel(j.label));
    add(checkBy(j.by));
    if (typeof j.model !== "string" || !j.model || j.model.length > 80) out.push("model must name the model used");
    if (typeof j.task !== "string") out.push("task must name the agent task version");
    if (!isNum(j.runs, 3, 1000)) out.push("runs must be at least 3");
    if (!Array.isArray(j.rows) || !j.rows.length) out.push("rows is empty");
    for (const r of Array.isArray(j.rows) ? j.rows : []) {
      provider(r?.provider, "row provider");
      if (noBench(r?.provider)) out.push(`${r.provider}: ${NO_BENCH}`);
      if (!isNum(r?.ok, 0, r?.runs ?? 0)) out.push(`${r?.provider}: ok must be between 0 and runs`);
      if (j.task === AGENT_TASK_VERSION &&
          (r?.requested !== j.runs || r.runs + (r.limited ?? 0) !== r.requested ||
            !isCount(r.started, r.runs) || r.ok > r.started || !isSize(r.size))) {
        out.push(`${r?.provider}: agent request, start, success counts and shape must reconcile`);
      }
      if (r?.limited !== undefined && !isNum(r.limited, 0, 1000)) out.push(`${r?.provider}: limited is out of range`);
      for (const k of ["medianWallMs", "medianModelMs", "medianCpuMs"] as const) {
        if (r?.[k] !== undefined && !isNum(r[k], 0, 4 * MAX_MS)) out.push(`${r?.provider}: ${k} is out of range`);
      }
      if (r?.medianUsd !== undefined && !isNum(r.medianUsd, 0, 1000)) out.push(`${r?.provider}: medianUsd is out of range`);
    }
  } else if (j.tool === "sandboxrouter-burst") {
    add(checkDate(j.date, now));
    add(checkLabel(j.label));
    add(checkBy(j.by));
    if (!isNum(j.n, 2, 1000)) out.push("n must be between 2 and 1000");
    if (j.task !== undefined && !taskByVersion(j.task)) out.push(`unknown task "${String(j.task)}"`);
    if (!Array.isArray(j.rows) || !j.rows.length) out.push("rows is empty");
    for (const r of Array.isArray(j.rows) ? j.rows : []) {
      provider(r?.provider, "row provider");
      if (noBench(r?.provider)) out.push(`${r.provider}: ${NO_BENCH}`);
      if (r?.n !== j.n) out.push(`${r?.provider}: n must match the report's n`);
      if (!isNum(r?.ok, 0, j.n) || !isNum(r?.limited, 0, j.n) || r.ok + r.limited > j.n) out.push(`${r?.provider}: ok and limited must add up to at most n`);
      if (r?.size !== undefined && !isSize(r.size)) out.push(`${r.provider}: invalid sandbox size`);
      if (r?.createFailures !== undefined || r?.commandFailures !== undefined || r?.taskFailures !== undefined) {
        if (![r.createFailures, r.commandFailures, r.taskFailures].every((n) => isCount(n, j.n)) ||
            r.ok + r.createFailures + r.commandFailures + r.taskFailures !== j.n || r.limited > r.createFailures) {
          out.push(`${r.provider}: burst failures, limits and completed requests do not reconcile`);
        }
      }
      if (r?.cleanupFailures !== undefined && !isCount(r.cleanupFailures, j.n)) out.push(`${r.provider}: invalid cleanup failure count`);
      for (const k of ["p50Ms", "p95Ms", "p99Ms", "jobP50Ms"] as const) {
        if (r?.[k] !== undefined && !isNum(r[k], 1, MAX_MS)) out.push(`${r?.provider}: ${k} must be between 1 ms and 15 min`);
      }
      if (!isNum(r?.wallMs, 1, 4 * MAX_MS)) out.push(`${r?.provider}: wallMs is out of range`);
      if (r?.usd !== undefined && !isNum(r.usd, 0, 1000)) out.push(`${r?.provider}: usd is out of range`);
      if (r?.ok > 0 && r?.p50Ms === undefined) out.push(`${r?.provider}: sandboxes started but no p50Ms`);
    }
  } else if (j.tool === "sandboxrouter-spread") {
    add(checkDate(j.date, now));
    add(checkLabel(j.label));
    add(checkBy(j.by));
    if (!isNum(j.n, 2, 10_000)) out.push("n must be between 2 and 10000");
    if (!isNum(j.ok, 0, j.n) || !isNum(j.failed, 0, j.n) || j.ok + j.failed !== j.n) out.push("ok and failed must add up to n");
    for (const k of ["p50Ms", "p95Ms", "p99Ms"] as const) {
      if (j[k] !== undefined && !isNum(j[k], 1, 4 * MAX_MS)) out.push(`${k} is out of range`);
    }
    if (!isNum(j.wallMs, 1, 4 * MAX_MS)) out.push("wallMs is out of range");
    if (!isNum(j.usd, 0, 10_000)) out.push("usd is out of range");
    if (!Array.isArray(j.byProvider) || j.byProvider.length < 2) out.push("byProvider must list at least two providers");
    let started = 0;
    for (const b of Array.isArray(j.byProvider) ? j.byProvider : []) {
      provider(b?.provider, "byProvider provider");
      if (noBench(b?.provider)) out.push(`${b.provider}: ${NO_BENCH}`);
      if (!isNum(b?.ok, 0, j.n) || !isNum(b?.spilledIn, 0, j.n) || !isNum(b?.refused, 0, 100 * j.n)) out.push(`${b?.provider}: counts out of range`);
      started += b?.ok ?? 0;
    }
    if (started !== j.ok) out.push("byProvider ok counts must add up to ok");
  } else if (j.tool === "sandboxrouter-cost") {
    add(checkDate(j.date, now));
    add(checkBy(j.by));
    if (!isNum(j.minutes, 1, 24 * 60)) out.push("minutes must be between 1 and 1440");
    if (!Array.isArray(j.entries) || !j.entries.length) out.push("entries is empty");
    for (const e of Array.isArray(j.entries) ? j.entries : []) {
      provider(e?.provider, "entry provider");
      if (noBench(e?.provider)) out.push(`${e.provider}: ${NO_BENCH}`);
      if (e?.seconds !== undefined && !isNum(e.seconds, 0, 2 * 24 * 3600)) out.push(`${e?.provider}: seconds is out of range`);
      if (e?.predictedUsd !== undefined && !isNum(e.predictedUsd, 0, 1000)) out.push(`${e?.provider}: predictedUsd is out of range`);
      if (e?.bill?.usd !== undefined && !isNum(e.bill.usd, 0, 1000)) out.push(`${e?.provider}: bill.usd is out of range`);
      if (e?.bill?.kind !== undefined && !["provider-usage", "provider-estimate"].includes(e.bill.kind)) {
        out.push(`${e?.provider}: invalid billing evidence kind`);
      }
      if (e?.bill?.resolutionUsd !== undefined && !isNum(e.bill.resolutionUsd, 0.000001, 1)) {
        out.push(`${e?.provider}: billing resolution is out of range`);
      }
      if (e?.delivered && !(isNum(e.delivered.vcpu, 0.1, 1024) && isNum(e.delivered.memoryMb, 64, 4_194_304))) {
        out.push(`${e?.provider}: delivered size is out of range`);
      }
    }
  } else if (j.tool === "sandboxrouter-hosted-ledger") {
    add(checkDate(j.date, now));
    const runFields = new Set(["tool", "date", "entries", "keySpendDeltaUsd"]);
    if (Object.keys(j).some((key) => !runFields.has(key))) out.push("hosted ledger reports must contain only public billing fields");
    if (j.keySpendDeltaUsd !== undefined && !isNum(j.keySpendDeltaUsd, 0, 1000)) out.push("invalid total key spend delta");
    if (!Array.isArray(j.entries) || !j.entries.length) out.push("entries is empty");
    const fields = new Set([
      "provider", "requested", "size", "expectedSeconds", "runtimeSeconds", "quoteUsd", "chargeUsd", "quoteAtRecordedRuntimeUsd",
      "balanceDeltaUsd", "keySpendDeltaUsd", "minimumSeconds", "minimumCovers", "incrementSeconds",
      "feePct", "checkedAt", "createMs", "commandMs", "belowQuotedCapRejected", "commandVerified", "deleted",
    ]);
    for (const e of Array.isArray(j.entries) ? j.entries : []) {
      provider(e?.provider, "entry provider");
      if (noBench(e?.provider)) out.push(`${e.provider}: ${NO_BENCH}`);
      if (Object.keys(e ?? {}).some((key) => !fields.has(key))) out.push("hosted ledger entries must contain only public billing fields");
      if (![e?.requested, e?.size].every((size) => isSize(size) && Object.keys(size).length === 2)) {
        out.push(`${e?.provider}: sandbox sizes must contain only vcpu and memoryGb`);
      }
      for (const key of ["expectedSeconds", "runtimeSeconds"] as const) {
        if (!isNum(e?.[key], 0, 24 * 3600)) out.push(`${e?.provider}: invalid ${key}`);
      }
      for (const key of ["quoteUsd", "chargeUsd", "balanceDeltaUsd"] as const) {
        if (!isNum(e?.[key], 0, 1000)) out.push(`${e?.provider}: invalid ${key}`);
      }
      if (e?.keySpendDeltaUsd !== undefined && !isNum(e.keySpendDeltaUsd, 0, 1000)) out.push(`${e.provider}: invalid keySpendDeltaUsd`);
      if (e?.quoteAtRecordedRuntimeUsd !== undefined && !isNum(e.quoteAtRecordedRuntimeUsd, 0, 1000)) out.push(`${e.provider}: invalid runtime quote`);
      if (e?.minimumSeconds !== undefined && !isNum(e.minimumSeconds, 0, 24 * 3600)) out.push(`${e.provider}: invalid minimumSeconds`);
      if (e?.minimumCovers !== undefined && !["all", "memory"].includes(e.minimumCovers)) out.push(`${e.provider}: invalid minimumCovers`);
      if (e?.incrementSeconds !== undefined && !isNum(e.incrementSeconds, 1, 24 * 3600)) out.push(`${e.provider}: invalid incrementSeconds`);
      if (!isNum(e?.feePct, 0, 100)) out.push(`${e?.provider}: invalid feePct`);
      if (e?.checkedAt !== undefined) add(checkDate(e.checkedAt, now));
      for (const key of ["createMs", "commandMs"] as const) {
        if (e?.[key] !== undefined && !isNum(e[key], 0, MAX_MS)) out.push(`${e.provider}: invalid ${key}`);
      }
      if (e?.belowQuotedCapRejected !== undefined && typeof e.belowQuotedCapRejected !== "boolean") out.push(`${e.provider}: invalid cap check`);
      if (e?.commandVerified !== true || e?.deleted !== true) out.push(`${e?.provider}: command output and deletion must be verified`);
    }
  } else if (j.tool === "sandboxrouter-image") {
    add(checkDate(j.date, now));
    add(checkLabel(j.label));
    add(checkBy(j.by));
    // A public reference only: no credentials in it, and nothing that is not a registry path.
    if (typeof j.image !== "string" || !IMAGE_REF.test(j.image)) out.push("image must be a public registry reference, e.g. python:3.11-bookworm");
    if (typeof j.verify?.command !== "string" || !j.verify.command || typeof j.verify?.contains !== "string" || !j.verify.contains) {
      out.push("verify needs the command run in every sandbox and the text its output must contain");
    }
    if (!isSize(j.spec)) out.push("spec must record the requested size");
    if (!isNum(j.repeats, 3, 100) || !Number.isInteger(j.repeats)) out.push("repeats must be at least 3");
    if (!Array.isArray(j.rows) || !j.rows.length) out.push("rows is empty");
    for (const r of Array.isArray(j.rows) ? j.rows : []) {
      provider(r?.provider, "row provider");
      if (noBench(r?.provider)) out.push(`${r.provider}: ${NO_BENCH}`);
      if (!isSize(r?.size)) out.push(`${r?.provider}: invalid sandbox size`);
      const repeat = Array.isArray(r?.repeatCreateMs) ? r.repeatCreateMs : undefined;
      if (!repeat || repeat.length > j.repeats || repeat.some((ms: unknown) => !isNum(ms, 1, MAX_MS))) {
        out.push(`${r?.provider}: repeatCreateMs must list at most ${j.repeats} times, each between 1 ms and 15 min`);
        continue;
      }
      if (r.firstCreateMs !== undefined && !isNum(r.firstCreateMs, 1, MAX_MS)) out.push(`${r.provider}: firstCreateMs must be between 1 ms and 15 min`);
      if (r.firstCreateMs === undefined && repeat.length) out.push(`${r.provider}: repeat starts without a first start`);
      const starts = (r.firstCreateMs === undefined ? 0 : 1) + repeat.length;
      if (!isCount(r.verified, 1 + j.repeats) || !isCount(r.failures, 1 + j.repeats) || r.verified !== starts || r.verified + r.failures > 1 + j.repeats) {
        out.push(`${r.provider}: verified must count the timed starts, and verified plus failures cannot exceed the starts made`);
      }
      const sorted = [...repeat].sort((a: number, b: number) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const expected = !sorted.length ? undefined : sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
      if (r.medianRepeatCreateMs !== expected) out.push(`${r.provider}: medianRepeatCreateMs must be the median of repeatCreateMs`);
      if (r.hourlyUsd !== undefined && !isNum(r.hourlyUsd, 0, 1000)) out.push(`${r.provider}: hourlyUsd is out of range`);
      if ("error" in r || "lastError" in r) out.push(`${r.provider}: errors must not be shared (they can hold account details)`);
    }
  } else if (j.tool === "sandboxrouter-steady") {
    add(checkDate(j.date, now));
    add(checkLabel(j.label));
    add(checkBy(j.by));
    if (typeof j.task !== "string" || !j.task) out.push("task must be the sample version, e.g. \"steady-v1\"");
    if (!isSize(j.spec)) out.push("spec must record the requested size");
    if (!Number.isInteger(j.samples) || !isNum(j.samples, 30, 1000)) out.push("samples must be at least 30");
    if (!isNum(j.intervalSeconds, 5, 600)) out.push("intervalSeconds must be between 5 s and 10 min");
    if (!Array.isArray(j.rows) || !j.rows.length) out.push("rows is empty");
    for (const r of Array.isArray(j.rows) ? j.rows : []) {
      provider(r?.provider, "row provider");
      if (noBench(r?.provider)) out.push(`${r.provider}: ${NO_BENCH}`);
      if (!isSize(r?.size)) out.push(`${r?.provider}: invalid sandbox size`);
      const ms = Array.isArray(r?.sampleMs) ? r.sampleMs : undefined;
      if (!ms || ms.some((v: unknown) => !isNum(v, 1, MAX_MS))) {
        out.push(`${r?.provider}: sampleMs must list each sample's time, between 1 ms and 15 min`);
        continue;
      }
      if (!isCount(r.failures, j.samples) || ms.length + r.failures !== j.samples) out.push(`${r.provider}: samples timed plus failures must equal the samples asked for`);
      const want = steadySummary(ms);
      for (const k of ["medianMs", "p95Ms", "maxMs"] as const) {
        if (r[k] !== want[k]) out.push(`${r.provider}: ${k} does not match sampleMs`);
      }
      if (r.hourlyUsd !== undefined && !isNum(r.hourlyUsd, 0, 1000)) out.push(`${r.provider}: hourlyUsd is out of range`);
      if ("error" in r || "lastError" in r) out.push(`${r.provider}: errors must not be shared (they can hold account details)`);
    }
  } else if (j.tool === "sandboxrouter-assistant") {
    add(checkDate(j.date, now));
    add(checkLabel(j.label));
    add(checkBy(j.by));
    if (typeof j.task !== "string" || !j.task) out.push("task must be the session version, e.g. \"assistant-v1\"");
    if (!isSize(j.spec)) out.push("spec must record the requested size");
    if (!Number.isInteger(j.runs) || !isNum(j.runs, 3, 100)) out.push("runs must be at least 3 sessions");
    if (!Number.isInteger(j.calls) || !isNum(j.calls, 10, 1000)) out.push("calls must be at least 10");
    if (!isNum(j.idleSeconds, 30, 3600)) out.push("idleSeconds must be between 30 s and an hour");
    if (!isNum(j.uploadBytes, 1, 1e10) || !isNum(j.downloadBytes, 1, 1e10)) out.push("uploadBytes and downloadBytes must record the file sizes");
    if (!Array.isArray(j.rows) || !j.rows.length) out.push("rows is empty");
    for (const r of Array.isArray(j.rows) ? j.rows : []) {
      provider(r?.provider, "row provider");
      if (noBench(r?.provider)) out.push(`${r.provider}: ${NO_BENCH}`);
      if (!isSize(r?.size)) out.push(`${r?.provider}: invalid sandbox size`);
      const sessions = Array.isArray(r?.sessions) ? r.sessions : undefined;
      const times = ["createMs", "firstMs", "uploadMs", "analyseMs", "downloadMs", "idleMs", "sessionMs"] as const;
      const whole = (s: any) =>
        times.every((k) => isNum(s?.[k], 1, MAX_MS)) && Array.isArray(s.callMs) && s.callMs.length === j.calls && s.callMs.every((v: unknown) => isNum(v, 1, MAX_MS)) &&
        (s.cpuMs === undefined || isNum(s.cpuMs, 0, MAX_MS * 1024)) && (s.maxCoreMs === undefined || isNum(s.maxCoreMs, 0, MAX_MS));
      if (!sessions || !sessions.every(whole)) {
        out.push(`${r?.provider}: every session must list its times (1 ms to 15 min) and one time per call`);
        continue;
      }
      if (!isCount(r.failures, j.runs) || sessions.length + r.failures !== j.runs) out.push(`${r.provider}: sessions plus failures must equal the sessions asked for`);
      const want = assistantSummary(sessions) as Record<string, number | undefined>;
      for (const k of ["firstAnswerMs", "uploadMs", "analyseMs", "downloadMs", "callMs", "callP95Ms", "idleMs"]) {
        if (r[k] !== want[k]) out.push(`${r.provider}: ${k} does not match the sessions`);
      }
      if (r.sessionUsd !== undefined && !isNum(r.sessionUsd, 0, 1000)) out.push(`${r.provider}: sessionUsd is out of range`);
      if (r.hourlyUsd !== undefined && !isNum(r.hourlyUsd, 0, 1000)) out.push(`${r.provider}: hourlyUsd is out of range`);
      if ("error" in r || "lastError" in r) out.push(`${r.provider}: errors must not be shared (they can hold account details)`);
    }
  } else if (j.tool === "sandboxrouter-browser") {
    add(checkDate(j.date, now));
    add(checkLabel(j.label));
    add(checkBy(j.by));
    if (typeof j.task !== "string" || !j.task) out.push("task must be the browser task's version, e.g. \"browser-v1\"");
    if (!isSize(j.spec)) out.push("spec must record the requested size");
    if (!Number.isInteger(j.runs) || !isNum(j.runs, 3, 100)) out.push("runs must be at least 3 sessions");
    if (!Number.isInteger(j.pages) || !isNum(j.pages, 1, 100) || !Number.isInteger(j.reloads) || !isNum(j.reloads, 1, 100)) out.push("pages and reloads must record how many pages were loaded");
    if (!Array.isArray(j.rows) || !j.rows.length) out.push("rows is empty");
    for (const r of Array.isArray(j.rows) ? j.rows : []) {
      provider(r?.provider, "row provider");
      if (noBench(r?.provider)) out.push(`${r.provider}: ${NO_BENCH}`);
      if (!isSize(r?.size)) out.push(`${r?.provider}: invalid sandbox size`);
      const sessions = Array.isArray(r?.sessions) ? r.sessions : undefined;
      const times = ["createMs", "setupMs", "launchMs", "workMs", "screenshotMs", "taskMs"] as const;
      const list = (v: unknown, n: number) => Array.isArray(v) && v.length === n && v.every((x) => isNum(x, 1, MAX_MS));
      const whole = (s: any) =>
        times.every((k) => isNum(s?.[k], 1, MAX_MS)) && list(s.pageMs, j.pages) && list(s.reloadMs, j.reloads) && isNum(s.screenshotBytes, 1, 1e9) &&
        (s.cpuMs === undefined || isNum(s.cpuMs, 0, MAX_MS * 1024)) && (s.maxCoreMs === undefined || isNum(s.maxCoreMs, 0, MAX_MS));
      if (!sessions || !sessions.every(whole)) {
        out.push(`${r?.provider}: every session must list its times (1 ms to 15 min), one per page and one per reload`);
        continue;
      }
      if (!isCount(r.failures, j.runs) || sessions.length + r.failures !== j.runs) out.push(`${r.provider}: sessions plus failures must equal the sessions asked for`);
      const stopped = r.failedAt === undefined ? 0 : ["create", "setup", "browse"].reduce((n, k) => n + (r.failedAt[k] ?? 0), 0);
      if (r.failedAt !== undefined && (typeof r.failedAt !== "object" || Object.keys(r.failedAt).some((k) => !["create", "setup", "browse"].includes(k)) || stopped !== r.failures)) {
        out.push(`${r.provider}: failedAt must count the failures by step (create, setup, browse)`);
      }
      const want = browserSummary(sessions) as Record<string, number | undefined>;
      for (const k of ["readyMs", "launchMs", "pageMs", "reloadMs", "workMs", "screenshotMs", "taskMs"]) {
        if (r[k] !== want[k]) out.push(`${r.provider}: ${k} does not match the sessions`);
      }
      for (const k of ["sessionUsd", "taskUsd", "hourlyUsd"]) if (r[k] !== undefined && !isNum(r[k], 0, 1000)) out.push(`${r.provider}: ${k} is out of range`);
      if ("error" in r || "lastError" in r) out.push(`${r.provider}: errors must not be shared (they can hold account details)`);
    }
  } else {
    out.push(`unknown tool "${String(j.tool)}": expected a benchmark report, saved check, cost run or hosted ledger check`);
  }
  return out;
}

/** Problems found anywhere in a file's raw text: secrets, emails, IP addresses. */
export function scanText(text: string): string[] {
  const out: string[] = [];
  for (const [what, re] of SECRET_SHAPES) {
    const m = text.match(re);
    if (m) out.push(`looks like a ${what} ("${m[0].slice(0, 6)}…"); never commit keys`);
  }
  const email = text.match(EMAIL);
  if (email) out.push(`contains an email address ("${email[0].replace(/^(.).*@/, "$1…@")}")`);
  const ip = text.match(IPV4);
  if (ip && !/^0\.|^127\./.test(ip[0])) out.push(`contains an IP address ("${ip[0]}")`);
  return out;
}

/** Files in results/ that aren't submissions: notes and the maintainers' price audits. */
const NOT_A_SUBMISSION = (rel: string) => /(^|\/)README\.md$/.test(rel) || /(^|\/)price-audit-[^/]+$/.test(rel);

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/**
 * Every problem in a results directory. `changed` is the PR's `git diff --name-status` against its
 * base, when there is one: a modified bench report means someone edited a run, which is refused.
 * Saved checks (one per provider, replaced by each new run) and cost runs (`cost settle` fills in the
 * bill later) may change.
 */
export function validateResults(
  dir = "results",
  opts: { changed?: { status: string; path: string }[]; previous?: (path: string) => string | undefined; now?: number } = {},
): Issue[] {
  const issues: Issue[] = [];
  for (const path of walk(dir)) {
    const rel = relative(".", path);
    if (NOT_A_SUBMISSION(relative(dir, path))) continue;
    if (path.endsWith(".DS_Store")) continue;
    if (!path.endsWith(".json")) {
      issues.push({ file: rel, problem: "only .json result files belong here" });
      continue;
    }
    const text = readFileSync(path, "utf8");
    for (const problem of scanText(text)) issues.push({ file: rel, problem });
    let j: unknown;
    try {
      j = JSON.parse(text);
    } catch {
      issues.push({ file: rel, problem: "is not valid JSON" });
      continue;
    }
    for (const problem of validateResult(j, opts.now)) issues.push({ file: rel, problem });
  }
  for (const c of opts.changed ?? []) {
    const p = c.path;
    if (!p.startsWith(`${dir}/`) || NOT_A_SUBMISSION(p.slice(dir.length + 1))) continue;
    if (p.startsWith(`${dir}/conformance/`) || p.startsWith(`${dir}/cost/`)) continue;
    if (/^[MR]/.test(c.status) && !onlyDropsUnpublishable(opts.previous?.(p), p)) {
      issues.push({ file: p, problem: "edits an existing bench report; add your run as a new file instead" });
    }
    if (c.status.startsWith("D")) issues.push({ file: p, problem: "deletes a bench report; reports are only removed by a maintainer" });
  }
  return issues;
}

/**
 * True when a bench report's only change is removing rows for providers whose terms forbid publishing
 * benchmarks: the one edit to someone's report that's allowed, so those numbers can be taken down.
 */
function onlyDropsUnpublishable(before: string | undefined, path: string): boolean {
  if (before === undefined || !existsSync(path)) return false;
  try {
    const a = JSON.parse(before);
    const b = JSON.parse(readFileSync(path, "utf8"));
    const { rows: ra, ...restA } = a;
    const { rows: rb, ...restB } = b;
    if (JSON.stringify(restA) !== JSON.stringify(restB)) return false;
    const kept = (ra as { provider: string }[]).filter((r) => benchmarksPublishable(r.provider));
    return JSON.stringify(kept) === JSON.stringify(rb);
  } catch {
    return false;
  }
}
