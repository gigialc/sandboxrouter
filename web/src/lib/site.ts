import data from "@/data/site.json";

export type Shape = string; // "2x4" = 2 vCPU, 4 GB

export interface SiteProvider {
  id: string;
  name: string;
  capabilities: string[];
  limits: { maxVcpu: number; maxMemoryGb: number };
  credentials: string[][];
  docs: string;
  local?: boolean;
  pricing: { vcpuHour: number; gbHour: number; perSandboxUsd?: number; conditionalStartFee?: { minUsd: number; maxUsd: number; source: string }; minSeconds?: number; note?: string; source: string; checked: string };
  /** Set when you can't just sign up: "waitlist" (invite or beta only) or "closed" (no new accounts). */
  access: null | { status: "waitlist" | "closed"; note: string; checked: string };
  /** "active-cpu": CPU billed only while busy, so the listed price is the most an hour costs. */
  billing: "allocated" | "active-cpu" | "active-cpu-memory";
  /** The monthly plan needed before the API creates sandboxes; null when a free tier or pay-as-you-go works. */
  plan: null | { usdMonth: number; credited: boolean; unclear?: boolean; note: string; checked: string };
  planLabel: string;
  /** Set when the provider's terms forbid publishing benchmarks: no speed, size or bill data is shown. */
  noBenchmarks: null | { clause: string; source: string; checked: string };
  /** The size the provider's default image gives whatever is asked for, and its list price there; bigger requests need a custom image. */
  defaultSize: null | { vcpu: number; memoryGb: number; usd: number };
  /**
   * Last real-account run: passed, failing, or untested (mock-tested only). `checked` is the day of that run and
   * `changedSince` the releases after it whose changelog lists a change to this provider, on which the check has not been re-run.
   */
  live: { status: "passed" | "failing" | "untested"; label: string; checked?: string; changedSince?: string[] };
  /** What the provider really billed / the list-price prediction, from a saved cost run; the router ranks by list price x this. */
  billedVsList: null | { ratio: number; date: string };
  computers: string[];
  /**
   * `ownImage`: the default image is smaller, so this size (and this price) needs your own image or template.
   * `billedAs`: the provider only sells fixed sizes, so this price is for the smallest one that fits, which is bigger than asked.
   */
  prices: Record<Shape, { usd: number; unfit: string | null; ownImage?: boolean; billedAs?: { vcpu: number; memoryGb: number } }>;
  /** The last saved real-account `check` run, or null when none has been saved. */
  check: null | {
    date: string;
    version: string;
    by: string | null;
    passed: number;
    failed: { step: string; detail?: string }[];
    skipped: string[];
    notRun: string[];
    notes: { step: string; detail?: string }[];
    steps: Record<string, "pass" | "fail" | "skip" | "info" | "not run">;
  };
}

export interface LeaderRow {
  provider: string;
  name: string;
  submissions: number;
  medianCreateMs?: number;
  medianExecMs?: number;
  medianReadyMs?: number;
  medianKillMs?: number;
  killWaitsUntilGone?: boolean;
  successRate: number;
  runs: number;
  hourlyUsd: number;
  size: { vcpu: number; memoryGb: number };
  measuredAt: string;
}

export interface TaskRow {
  provider: string;
  name: string;
  size: { vcpu: number; memoryGb: number };
  createMs: number;
  taskMs: number;
  phasesMs: Record<string, number>;
  hourlyUsd: number;
  taskUsd: number;
  reusedUsd: number;
  runs: number;
  ok: number;
  limited: number;
  successRate: number;
  cpuMs?: number;
  activeCpu: boolean;
  minimumSeconds: number;
  perSandboxUsd: number;
  measuredAt: string;
}

export interface IndexLine {
  id: string;
  label: string;
  unit: string;
  median: number;
  cheapest: { provider: string; name: string; usd: number };
  providers: number;
}

/** One provider started straight from a public registry image (results/, tool "sandboxrouter-image"). */
export interface ImageRow {
  provider: string;
  name: string;
  size: MeasuredSize;
  firstCreateMs?: number;
  repeatCreateMs: number[];
  medianRepeatCreateMs?: number;
  verified: number;
  failures: number;
  hourlyUsd?: number;
  measuredAt: string;
}

/** One provider's sandbox running the same sample at a fixed interval (results/, tool "sandboxrouter-steady"). */
export interface SteadyRow {
  provider: string;
  name: string;
  size: MeasuredSize;
  medianMs: number;
  maxMs: number;
  /** How much slower the 95th percentile sample was than the median one (0.04 = 4%): the median across runs. */
  spread: number;
  /** Each run's own figure, lowest first. */
  spreads: number[];
  runs: number;
  samples: number;
  intervalSeconds: number;
  hourlyUsd?: number;
  measuredAt: string;
}

/** One provider's browser sessions (results/, tool "sandboxrouter-browser"). Times are medians, in ms. */
export interface BrowserRow {
  provider: string;
  name: string;
  size: MeasuredSize;
  /** Starting the sandbox plus installing a browser in its stock image. */
  readyMs: number;
  launchMs: number;
  /** First load of a real page. */
  pageMs: number;
  reloadMs: number;
  /** Building, filtering and sorting a table in a page. */
  workMs: number;
  screenshotMs: number;
  /** The browser task alone. */
  taskMs: number;
  sessionUsd?: number;
  taskUsd?: number;
  sessions: number;
  measuredAt: string;
}

/** One provider's assistant sessions (results/, tool "sandboxrouter-assistant"). Times are medians, in ms from the test machine. */
export interface AssistantRow {
  provider: string;
  name: string;
  size: MeasuredSize;
  /** Starting the sandbox plus the first Python call. */
  firstAnswerMs: number;
  uploadMs: number;
  analyseMs: number;
  downloadMs: number;
  callMs: number;
  callP95Ms: number;
  /** One call after the sandbox sat idle. */
  idleMs: number;
  runs: number;
  calls: number;
  idleSeconds: number;
  uploadBytes: number;
  downloadBytes: number;
  sessionUsd?: number;
  hourlyUsd?: number;
  /** The router sends this provider's files through shell commands: upload and download times are for that route. */
  filesThroughCommands?: boolean;
  measuredAt: string;
}

export interface ImageTableData {
  image: string;
  spec: { vcpu: number; memoryGb: number };
  repeats: number;
  rows: ImageRow[];
}

export interface LoadRow {
  provider: string;
  name: string;
  n: number;
  ok: number;
  limited: number;
  size: MeasuredSize;
  createFailures?: number;
  commandFailures?: number;
  taskFailures?: number;
  cleanupFailures?: number;
  p50Ms?: number;
  p95Ms?: number;
  p99Ms?: number;
  wallMs: number;
  jobP50Ms?: number;
  usd?: number;
  measuredAt: string;
  label: string | null;
}

type MeasuredSize = { vcpu: number; memoryGb: number };

export interface AgentRow {
  provider: string;
  name: string;
  runs: number;
  requested?: number;
  started?: number;
  limited?: number;
  size?: MeasuredSize;
  ok: number;
  medianWallMs?: number;
  medianModelMs?: number;
  medianCpuMs?: number;
  medianTurns?: number;
  medianUsd?: number;
  medianTokens?: number;
  measuredAt: string;
  model: string;
}

export interface UseCase {
  id: string;
  title: string;
  blurb: string;
  spec: { vcpu?: number; memoryGb?: number; expectedSeconds?: number; timeoutMinutes?: number; cpuUtilization?: number };
  require: string[];
  runSeconds: number;
  top: { provider: string; name: string; runUsd: number; runHourlyUsd: number; hourlyUsd: number; perSandboxUsd: number; minimumSeconds: number; ownImage?: boolean }[];
}

export interface CostRow {
  provider: string;
  name: string;
  date: string;
  minutes: number;
  load: boolean;
  by: string | null;
  requested: { vcpu: number; memoryGb: number };
  delivered: null | { vcpu: number; memoryGb: number };
  seconds: number | null;
  predictedUsd: number | null;
  billedUsd: number | null;
  billedSeconds: number | null;
  billSource: string | null;
  billKind: "provider-usage" | "provider-estimate" | null;
  billResolutionUsd: number | null;
  settledAt: string | null;
  file: string;
  error: string | null;
}

export interface HostedCostRow {
  provider: string;
  name: string;
  date: string;
  file: string;
  requested: { vcpu: number; memoryGb: number };
  size: { vcpu: number; memoryGb: number };
  expectedSeconds: number;
  runtimeSeconds: number;
  quoteUsd: number;
  quoteAtRecordedRuntimeUsd?: number;
  chargeUsd: number;
  balanceDeltaUsd: number;
  keySpendDeltaUsd?: number;
  minimumSeconds?: number;
  minimumCovers?: "all" | "memory";
  incrementSeconds?: number;
  feePct: number;
  checkedAt?: string;
  createMs?: number;
  commandMs?: number;
  belowQuotedCapRejected?: boolean;
  commandVerified: true;
  deleted: true;
}

export interface SiteDesktop {
  id: string;
  name: string;
  os: Partial<Record<"linux" | "windows" | "android" | "ios", number>>;
  note?: string;
  source: string;
  checked: string;
  takeover: boolean;
  size: string;
  planOnly?: string[];
  credentials: string[][];
  docs: string;
}

export const site = data as unknown as {
  version: string;
  generatedAt: string;
  shapes: Shape[];
  /**
   * The newest spread run: one burst of `n` requests dealt over `poolSize` providers, `ok` started in total (not
   * per provider), each sandbox deleted after its first command. `bestSingle` is the best standalone burst of
   * the same size that no account limit cut short, or null when there is none to compare.
   */
  scale: {
    date: string;
    n: number;
    ok: number;
    poolSize: number;
    wallMs: number;
    standaloneProviders: number;
    byProvider: { provider: string; name: string; ok: number; spilledIn: number }[];
    bestSingle: { provider: string; name: string; ok: number } | null;
  } | null;
  /** Provider id -> its icon under /logos/. */
  logos: Record<string, string>;
  providers: SiteProvider[];
  checkSteps: string[];
  desktops: SiteDesktop[];
  leaderboard: LeaderRow[];
  /** `notTested`: providers whose batch an account limit stopped short of `n`; no result is shown for them at this size. */
  load: { id: string; n: number; job: string; title: string; blurb: string; rows: LoadRow[]; notTested: { provider: string; name: string }[] }[];
  agent: AgentRow[];
  image: ImageTableData[];
  steady: SteadyRow[];
  /** Every hosted provider's list and measured effective $/vCPU-hour at 2 vCPU / 4 GB, plus cloud baselines. */
  priceSpread: {
    size: { vcpu: number; memoryGb: number };
    refCpuMs: number;
    medianVcpuHourUsd: number;
    medianEffectiveVcpuHourUsd: number | null;
    baselines: { id: string; name: string; shortName: string; shape: string; hourlyUsd: number; vcpuHourUsd: number; source: string; checked: string }[];
    rows: {
      provider: string;
      name: string;
      hourlyUsd: number;
      vcpuHourUsd: number;
      tested: boolean;
      cpuMs?: number;
      speedFactor?: number;
      effectiveVcpuHourUsd?: number;
    }[];
  };
  /** Those prices as recorded over time: a new entry whenever one changes. */
  priceHistory: { date: string; prices: Record<string, number>; note?: string }[];
  assistant: AssistantRow[];
  browser: { rows: BrowserRow[]; noBrowser: { provider: string; name: string }[] };
  priceIndex: { lines: IndexLine[]; history: { date: string; lines: Record<string, { median: number; cheapest: number; provider: string }> }[] };
  tasks: { kinds: {
    id: string; title: string; blurb: string; version: string; repeat: number; phases: { id: string; label: string }[];
    /** The CPU share the rows' hourly price assumes when the job is mostly idle, else null (every core busy). */
    cpuUtilization: number | null;
    rows: TaskRow[];
    outcomes: { provider: string; name: string; requested: number; completed: number; limited: number; failures: number; taskFailures: number }[];
  }[] };
  useCases: UseCase[];
  costRuns: CostRow[];
  hostedCosts: HostedCostRow[];
  submissions: { date: string; label: string | null; by: string | null; platform: string; runs: number; providers: number; ids: string[] }[];
};

export const REPO = "https://github.com/gigialc/sandboxrouter";
const deployedCommit = process.env.VERCEL_GIT_COMMIT_SHA ?? "";
export const RESULTS_REF = /^[a-f0-9]{40}$/.test(deployedCommit) ? deployedCommit : "main";
/** The repo is public (since 2026-11-07). Set to false to hide GitHub links and "open a PR" wording, e.g. while a repo is private. */
export const REPO_PUBLIC = true;
/** The hosted key: one sandboxrouter API key, prepaid credit, sandboxes on sandboxrouter's own provider accounts. */
export const HOSTED_URL = "https://api.sandboxrouter.ai";
export const HOSTED_FEE_PCT = 5.5;
/** Whether the site shows the hosted key (Get a key, pricing, dashboard, docs). Off until providers' accounts have auto-recharge. */
export const HOSTED_PUBLIC = true;
export const NPM_URL = "https://www.npmjs.com/package/@sandboxrouter/sdk";
/** agentinfra: the wider set of open benchmarks for agent infrastructure. This site's sandbox benchmarks are one part of it. */
export const AGENTINFRA_URL = "https://agentinfrabench.com";
export const NPM = "@sandboxrouter/sdk";
export const DEFAULT_SHAPE: Shape = "2x4";

export function shapeLabel(s: Shape) {
  const [v, m] = s.split("x");
  return `${v} vCPU · ${m} GB`;
}

export function usd(n: number) {
  if (n === 0) return "free";
  return n < 1 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`;
}

/** A measured size as a label, or "" when it is the standard 2 vCPU / 4 GB every table assumes. */
export function sizeNote(size?: { vcpu: number; memoryGb: number }) {
  return size && (size.vcpu !== 2 || size.memoryGb !== 4) ? `${size.vcpu} vCPU / ${size.memoryGb} GB` : "";
}

/** The size the job tables compare at. A row measured at any other size is shown, labelled, and not ranked. */
export const STANDARD_SIZE = { vcpu: 2, memoryGb: 4 } as const;
export function isStandardSize(size?: { vcpu: number; memoryGb: number }) {
  return !size || (size.vcpu === STANDARD_SIZE.vcpu && size.memoryGb === STANDARD_SIZE.memoryGb);
}
export const OTHER_SIZE_NOTE = "different size: not ranked";
export const OTHER_SIZE_FOOTNOTE = " Rows without a rank ran at the size shown, not 2 vCPU / 4 GB, so they are listed after the others and not ranked against them.";

/** Rows measured at the standard size keep their order and get ranks 1..n; rows at any other size follow with rank 0. */
export function rankSameSize<T extends { size?: { vcpu: number; memoryGb: number } }>(rows: T[]): { row: T; rank: number }[] {
  const same = rows.filter((r) => isStandardSize(r.size));
  return [...same.map((row, i) => ({ row, rank: i + 1 })), ...rows.filter((r) => !isStandardSize(r.size)).map((row) => ({ row, rank: 0 }))];
}

/** Says that a price shown under one size is for the bigger fixed size the provider rents for it. */
export function billedAsNote(size?: { vcpu: number; memoryGb: number }) {
  return size ? `priced as its ${size.vcpu} vCPU / ${size.memoryGb} GB size, the smallest that fits` : "";
}

export const OWN_IMAGE_NOTE = "needs your own image at this size";

/** Whether a provider only runs this size from the customer's own image or template (its default image is smaller). */
export function needsOwnImage(id: string, size?: { vcpu: number; memoryGb: number }) {
  const d = provider(id)?.defaultSize;
  return !!d && !!size && (size.vcpu > d.vcpu || size.memoryGb > d.memoryGb);
}

/** Providers whose 2 vCPU / 4 GB price needs the customer's own image (E2B, Daytona, OpenScale). */
export function ownImageProviders(shape: Shape = DEFAULT_SHAPE) {
  return site.providers.filter((p) => p.prices[shape]?.ownImage);
}

/** "A, B and C". */
export function listNames(names: string[]) {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * What a provider's page says about sandboxRouter's relationship with it, where the default line
 * ("isn't affiliated with ...") would leave something out.
 */
// TODO(owner-approve): Maritime's page says nothing about affiliation until the owner approves a sentence.
// Proposed: "sandboxRouter is independent of Maritime. The author knows the Maritime team personally;
// Maritime is measured and ranked by the same rules as every other provider."
export const PROVIDER_DISCLOSURE: Record<string, string> = {
  maritime: "",
};

export function provider(id: string) {
  return site.providers.find((p) => p.id === id);
}

/**
 * Same order as the library's listingOrder(): providers anyone can sign up for, cheapest first, ties
 * alphabetical; then waitlisted or closed sign-ups; then ones that can't take the size; Docker last.
 */
export function ranked(shape: Shape = DEFAULT_SHAPE) {
  const rank = (p: SiteProvider) => (p.local ? 3 : p.prices[shape].unfit ? 2 : p.access ? 1 : 0);
  return [...site.providers].sort((a, b) => rank(a) - rank(b) || a.prices[shape].usd - b.prices[shape].usd || a.id.localeCompare(b.id));
}

export const CAPABILITY_LABEL: Record<string, string> = {
  pause: "Pause",
  ports: "Preview URLs",
  background: "Background commands",
  gpu: "GPU",
  "custom-image": "Custom image",
  computers: "Desktops",
};

export const PACKAGE: Record<string, string | null> = {
  maritime: null,
  docker: null,
  boat: null,
  exedev: null,
  cloudflare: null,
  e2b: "e2b",
  daytona: "@daytonaio/sdk",
  modal: "modal",
  vercel: "@vercel/sandbox",
  morph: "morphcloud",
  sprites: "@fly/sprites",
  blaxel: "@blaxel/core",
  tensorlake: "@tensorlakeai/tensorlake",
  runloop: "@runloop/api-client",
  hopx: "@hopx-ai/sdk",
  northflank: "@northflank/js-client",
  koyeb: null,
  freestyle: null,
  upstash: null,
  azure: null,
  digitalocean: null,
  google: "google-auth-library",
  agentcore: "@smithy/signature-v4 @aws-crypto/sha256-js @aws-sdk/credential-provider-node",
  lambda: "@smithy/signature-v4 @aws-crypto/sha256-js @aws-sdk/credential-provider-node",
  alibaba: "e2b",
  lumicage: "e2b",
  novita: "novita-sandbox",
  promigence: "@promigence/sdk",
  langsmith: "langsmith ws",
  beam: "@beamcloud/beam-js",
  codesandbox: "@codesandbox/sdk",
  deno: "@deno/sandbox",
  dedalus: null,
  runcloud: null,
  agent37: null,
  openscale: "e2b",
  superserve: null,
  sail: null,
  instabox: null,
};
