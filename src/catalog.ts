import type { Capability, ProviderId, SandboxSpec } from "./types.js";
import { KOYEB_INSTANCES, koyebInstance } from "./providers/koyeb.js";
import { AGENT37_SHAPES, agent37Shape } from "./providers/agent37.js";
import { INSTABOX_SIZES, instaboxSize } from "./providers/instabox.js";
import { FREESTYLE_SIZES, freestyleSize } from "./providers/freestyle.js";
import { langsmithSize } from "./providers/langsmith.js";
import { PHRON_DEVBOX_RATES, phronMax, phronSize, phronType } from "./providers/phron.js";

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  /** List price while running, USD, and the rules that turn running time into a bill. */
  pricing: {
    vcpuHour: number;
    gbHour: number;
    /** Each sandbox is billed for at least this many seconds of running time. Default: no minimum. */
    minSeconds?: number;
    /** Running time is rounded up to a multiple of this many seconds. Default 1 (per second). */
    incrementSeconds?: number;
    /** A fixed charge per sandbox created, USD, on top of running time. */
    perSandboxUsd?: number;
    /**
     * The plan `perSandboxUsd` applies on, where the provider's paid plans waive it. The router still counts the
     * fee; published tables leave it out and note it, the way they treat `conditionalStartFee`.
     */
    perSandboxPlan?: string;
    /** Start fees above a provider's included allowance. Estimates exclude these account-specific charges. `when` says when they apply. */
    conditionalStartFee?: { minUsd: number; maxUsd: number; source: string; when?: string };
    /**
     * Active-CPU billing only: the share of the allocated CPU billed even when idle (Tensorlake bills at
     * least 20%). Default 0.
     */
    cpuFloor?: number;
    /** Absolute reservation minima, independent of the requested sandbox size. */
    minVcpu?: number;
    minMemoryMiB?: number;
    /**
     * What `minSeconds` applies to. "all" (default): the whole price. "memory": only the non-CPU part, as
     * on Vercel, where provisioned memory has a one-minute minimum and active CPU has none.
     */
    minimumCovers?: "all" | "memory";
    /**
     * Bills the larger of the CPU reserved and the CPU used (Modal). The adapter reserves `cpuUtilization` of
     * the size you ask for (subject to the minimum) and lets the sandbox burst to the full size, so CPU is
     * priced like active CPU when `cpuUtilization` is below 1, and like allocated capacity otherwise.
     */
    reservesCpu?: boolean;
    /**
     * Active CPU is metered for the whole VM: while any core is busy, every vCPU counts (measured on Vercel
     * 2026-11-17: one busy core for 11 s metered 22.7 s on 2 vCPUs; both busy metered 24.1 s for 23.1 s
     * seen inside; idle about 2%). Task pricing then charges vCPUs x the busiest core's time.
     */
    cpuMeteredPerVm?: boolean;
    note?: string;
    source: string;
    checked: string;
  };
  /** Capabilities this adapter actually implements, not everything the provider markets. */
  capabilities: Capability[];
  limits: { maxVcpu: number; maxMemoryGb: number; maxPorts?: number; reservedPorts?: number[] };
  /**
   * The size every sandbox gets unless a custom image (template, snapshot) is passed, whatever
   * vcpu/memoryGb ask for. Use the documented stock template size or a measurement from a live sandbox. The router skips the
   * provider for requests bigger than this and prices it at this size.
   */
  defaultSize?: { vcpu: number; memoryGb: number; measured?: string };
  /** Runs on your own machine (Docker). Never chosen automatically; name it to use it. */
  local?: boolean;
  /** Env vars the adapter reads. Any one group being fully set means "configured". */
  credentials: string[][];
  docs: string;
  /**
   * Set when you can't just sign up and get a key: "waitlist" (invite or beta only) or "closed"
   * (not taking new accounts). Existing accounts keep working, so routing is unchanged: the router
   * only ever uses providers you have keys for.
   */
  access?: { status: "waitlist" | "closed"; note: string; checked: string };
  /**
   * "allocated": you pay for the size you asked for while it runs. "active-cpu": CPU is charged only
   * while it's busy, so the listed price (every core busy) is the most an hour can cost; idle agents pay less.
   * "active-cpu-memory": each resource is billed at the greater of its request and usage.
   */
  billing: "allocated" | "active-cpu" | "active-cpu-memory";
  /**
   * The cheapest monthly plan you need before you can create sandboxes through the API. Absent when a
   * free tier or plain pay-as-you-go works. `credited`: the fee comes back as usage credit.
   * `unclear`: the pricing page doesn't say whether a free tier can use the API.
   */
  plan?: { usdMonth: number; credited: boolean; unclear?: boolean; note: string; checked: string };
  /**
   * Set when the provider's terms forbid publishing benchmarks or performance information about it.
   * Its cold starts, success rate, measured size and real bills are then left out of shared reports,
   * results/ and the website, and saved checks keep pass/fail without timings. List prices (public
   * pricing pages) and the adapter itself are unaffected.
   */
  noBenchmarks?: { clause: string; source: string; checked: string };
}

/** False when the provider's terms forbid publishing its benchmarks (see `noBenchmarks`). */
export function benchmarksPublishable(id: string): boolean {
  return !CATALOG.find((c) => c.id === id)?.noBenchmarks;
}

/** Short label for a gated provider's sign-up status, or null when anyone can sign up. */
export function accessLabel(id: ProviderId): string | null {
  const a = CATALOG.find((c) => c.id === id)?.access;
  return a ? (a.status === "waitlist" ? "sign-up waitlisted" : "not taking new accounts") : null;
}

/** Short label for the plan a provider needs before you can use it: "none", "$20/mo (credited)", "$5/mo". */
export function planLabel(id: ProviderId): string {
  const p = CATALOG.find((c) => c.id === id)?.plan;
  if (!p) return "none";
  return `${p.unclear ? "maybe " : ""}$${p.usdMonth}/mo${p.credited ? " (credited)" : ""}`;
}

/**
 * The order tables list providers in (README, CLI, website): providers anyone can sign up for that can
 * take this size, cheapest first, ties alphabetical; then waitlisted or closed sign-ups; then providers
 * that can't take the size; then Docker. The router uses the same price order, but only among providers
 * you have keys for, so a gated provider only gets work if you already have an account there.
 */
export function listingOrder(spec: SandboxSpec = { vcpu: DEFAULT_VCPU, memoryGb: DEFAULT_MEMORY_GB }): ProviderInfo[] {
  const rank = (c: ProviderInfo) => (c.local ? 3 : unfit(c.id, spec) ? 2 : c.access ? 1 : 0);
  return [...CATALOG].sort((a, b) => rank(a) - rank(b) || hourlyCost(a.id, spec) - hourlyCost(b.id, spec) || a.id.localeCompare(b.id));
}

/**
 * Every provider is treated the same: the router orders candidates by list price for the requested
 * size (or by your measured cold starts), ties broken alphabetically. Nobody gets a better slot.
 * Prices come from each provider's public pricing page; PRs that correct one are welcome.
 */
/** Sellable Harness Runtime microVM shapes. Use the same allocation for pricing and create. */
const DIGITALOCEAN_SIZES = [
  { slug: "mars-1vcpu-1gb", vcpu: 1, memoryGb: 1 },
  { slug: "mars-2vcpu-2gb", vcpu: 2, memoryGb: 2 },
  { slug: "mars-2vcpu-4gb", vcpu: 2, memoryGb: 4 },
  { slug: "mars-4vcpu-8gb", vcpu: 4, memoryGb: 8 },
  { slug: "mars-16vcpu-32gb", vcpu: 16, memoryGb: 32 },
] as const;

export function digitalOceanSize(vcpu: number, memoryGb: number) {
  return DIGITALOCEAN_SIZES.find((size) => size.vcpu >= vcpu && size.memoryGb >= memoryGb);
}

export const GOOGLE_SHELL_SIZE = { vcpu: 1, memoryGb: 2 } as const;

const ENTRIES: Omit<ProviderInfo, "billing" | "plan">[] = [
  {
    id: "digitalocean",
    name: "DigitalOcean Harness Runtime",
    pricing: {
      vcpuHour: 0.044,
      gbHour: 0.0095,
      source: "https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/details/pricing/",
      checked: "2026-11-18",
      note: "Actual CPU and allocated memory, per second; storage and outbound traffic separate. Positive Harness Runtime balance required.",
    },
    capabilities: ["pause"],
    limits: { maxVcpu: 16, maxMemoryGb: 32 },
    credentials: [["DIGITALOCEAN_TOKEN"], ["DIGITALOCEAN_ACCESS_TOKEN"]],
    docs: "https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/how-to/run-sandbox/",
  },
  {
    id: "google",
    name: "Google Cloud Agent Platform",
    pricing: {
      vcpuHour: 0.085,
      gbHour: 0.009,
      source: "https://cloud.google.com/products/gemini-enterprise-agent-platform/pricing",
      checked: "2026-11-18",
      note: "Standard shell template estimate for 1 vCPU / 2 GiB. Allocated Agent Compute and Agent Memory, per second; storage separate.",
    },
    capabilities: ["pause"],
    limits: { maxVcpu: GOOGLE_SHELL_SIZE.vcpu, maxMemoryGb: GOOGLE_SHELL_SIZE.memoryGb },
    defaultSize: GOOGLE_SHELL_SIZE,
    credentials: [["GOOGLE_SANDBOX_ENGINE", "GOOGLE_SANDBOX_TEMPLATE"]],
    docs: "https://docs.cloud.google.com/gemini-enterprise-agent-platform/scale/sandbox/shell-sandbox-quickstart",
  },
  {
    id: "docker",
    name: "Docker (local)",
    pricing: {
      vcpuHour: 0,
      gbHour: 0,
      note: "runs on your own machine; free, but shares your kernel, so weaker isolation than a cloud micro-VM",
      source: "https://docs.docker.com/engine/",
      checked: "2026-11-04",
    },
    capabilities: ["pause", "custom-image", "ports"],
    limits: { maxVcpu: 64, maxMemoryGb: 256 },
    local: true,
    credentials: [],
    docs: "https://docs.docker.com/engine/",
  },
  {
    id: "maritime",
    name: "Maritime",
    pricing: {
      vcpuHour: 0.0055,
      gbHour: 0.00275,
      note: "per second, no minimum runtime; running disk included; Starter $20/mo incl. $20 usage; paused disk $0.08/GB-month (default idle action deletes sandbox)",
      source: "https://maritime.sh/pricing",
      checked: "2026-11-05",
    },
    capabilities: ["pause", "custom-image"],
    limits: { maxVcpu: 16, maxMemoryGb: 64 },
    credentials: [["MARITIME_API_KEY"]],
    docs: "https://maritime.sh/docs/ephemeral-sandboxes",
  },
  {
    id: "e2b",
    name: "E2B",
    pricing: {
      vcpuHour: 0.0504,
      gbHour: 0.0162,
      note: "per second; free Hobby tier ($100 one-time credit, 1-hour sessions, 10 at once); Pro $150/mo for longer sessions",
      source: "https://e2b.dev/pricing",
      checked: "2026-11-04",
    },
    capabilities: ["pause", "custom-image", "ports", "background"],
    limits: { maxVcpu: 8, maxMemoryGb: 8 },
    // The default template; a bigger size needs a template built with --cpu-count / --memory-mb.
    defaultSize: { vcpu: 2, memoryGb: 0.5, measured: "2026-11-06" },
    credentials: [["E2B_API_KEY"]],
    docs: "https://e2b.dev/docs",
  },
  {
    id: "daytona",
    name: "Daytona",
    pricing: {
      vcpuHour: 0.0504,
      gbHour: 0.0162,
      note: "per second, plus disk above 5 GiB",
      source: "https://www.daytona.io/pricing",
      checked: "2026-11-17",
    },
    capabilities: ["pause", "custom-image", "ports", "background"],
    limits: { maxVcpu: 4, maxMemoryGb: 8 },
    // The default snapshot; resources only apply when creating from an image (image.daytona).
    defaultSize: { vcpu: 1, memoryGb: 1, measured: "2026-11-06" },
    credentials: [["DAYTONA_API_KEY"]],
    docs: "https://www.daytona.io/docs",
  },
  {
    id: "modal",
    name: "Modal",
    pricing: {
      vcpuHour: 0.070956,
      reservesCpu: true,
      minVcpu: 0.25,
      minMemoryMiB: 128,
      gbHour: 0.024012,
      note: "CPU and memory are metered separately at the higher of request and use. Minimum 0.125 physical core and 128 MiB. List estimates reserve the displayed size. GPUs and regional surcharges excluded.",
      source: "https://modal.com/pricing",
      checked: "2026-12-17",
    },
    capabilities: ["gpu", "custom-image", "ports"],
    limits: { maxVcpu: 64, maxMemoryGb: 256 },
    credentials: [["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"]],
    docs: "https://modal.com/docs/guide/sandbox",
  },
  {
    id: "vercel",
    name: "Vercel Sandbox",
    pricing: {
      minSeconds: 60,
      minimumCovers: "memory",
      cpuMeteredPerVm: true,
      vcpuHour: 0.128,
      gbHour: 0.0212,
      note: "iad1; active CPU (I/O wait free), provisioned RAM in minimum 1-minute increments (2 GB/vCPU); listed at full CPU, cpuUtilization lowers it; Hobby free within quotas, Pro $20/mo usage credit; creations $0.60/million and retained snapshots $0.08/GB-month extra",
      source: "https://vercel.com/docs/vercel-sandbox/pricing",
      checked: "2026-11-05",
    },
    capabilities: ["ports", "background"],
    limits: { maxVcpu: 8, maxMemoryGb: 16, maxPorts: 15 },
    credentials: [["VERCEL_OIDC_TOKEN"], ["VERCEL_TOKEN", "VERCEL_TEAM_ID", "VERCEL_PROJECT_ID"]],
    docs: "https://vercel.com/docs/vercel-sandbox",
  },
  {
    id: "morph",
    name: "Morph Cloud",
    pricing: {
      vcpuHour: 0.05,
      gbHour: 0,
      note: "$0.05/MCU; MCU-hours = max(vCPU, RAM/4 GB, disk/16 GB); snapshots extra",
      source: "https://cloud.morph.so/web/pricing",
      checked: "2026-11-04",
    },
    capabilities: ["pause", "custom-image"],
    limits: { maxVcpu: 64, maxMemoryGb: 256 },
    credentials: [["MORPH_API_KEY"]],
    docs: "https://cloud.morph.so/docs/developers",
  },
  {
    id: "sprites",
    name: "Fly.io Sprites",
    pricing: {
      vcpuHour: 0.0385,
      gbHour: 0.021875,
      note: "bills actual CPU and memory use; this is the full-use price; storage extra",
      source: "https://fly.io/sprites",
      checked: "2026-11-13",
    },
    capabilities: [],
    // Not published per sprite; 8 GB is what accounts report getting by default.
    limits: { maxVcpu: 8, maxMemoryGb: 8 },
    credentials: [["SPRITES_TOKEN"]],
    docs: "https://fly.io/sprites",
  },
  {
    id: "blaxel",
    name: "Blaxel",
    pricing: {
      vcpuHour: 0,
      gbHour: 0.0414,
      note: "billed on memory only ($0.0000115/GB-s), CPU scales with memory (~2 GB per core)",
      source: "https://blaxel.ai/pricing",
      checked: "2026-11-04",
    },
    capabilities: ["custom-image", "ports", "background"],
    // Self-serve caps are per-tier and not published; these are conservative.
    limits: { maxVcpu: 8, maxMemoryGb: 16, reservedPorts: [80, 443, 8080] },
    credentials: [["BL_API_KEY", "BL_WORKSPACE"]],
    docs: "https://docs.blaxel.ai/Sandboxes/Overview",
    noBenchmarks: {
      clause: "Blaxel's terms (§2.6(f)) don't allow publishing benchmarks or performance information about it",
      source: "https://blaxel.ai/legal/terms/2025-12-10-blaxel-terms-and-conditions.pdf",
      checked: "2026-11-07",
    },
  },
  {
    id: "tensorlake",
    name: "Tensorlake",
    pricing: {
      vcpuHour: 0.07,
      gbHour: 0.015,
      cpuFloor: 0.2,
      note: "bills active CPU (floor 20% of allocation); listed at full CPU, cpuUtilization lowers it; Pro plan is lower",
      source: "https://www.tensorlake.ai/pricing",
      checked: "2026-11-04",
    },
    capabilities: ["pause", "custom-image"],
    limits: { maxVcpu: 4, maxMemoryGb: 16 },
    credentials: [["TENSORLAKE_API_KEY"]],
    docs: "https://docs.tensorlake.ai/sandboxes",
  },
  {
    id: "runloop",
    name: "Runloop",
    pricing: {
      vcpuHour: 0.108,
      gbHour: 0.0252,
      note: "per second, plus disk; pause (suspend) is a Pro-plan feature",
      source: "https://www.runloop.ai/pricing",
      checked: "2026-11-04",
    },
    capabilities: ["pause", "custom-image"],
    limits: { maxVcpu: 16, maxMemoryGb: 64 },
    credentials: [["RUNLOOP_API_KEY"]],
    docs: "https://docs.runloop.ai",
  },
];

ENTRIES.push(
  {
    id: "boat",
    name: "Boat",
    pricing: {
      vcpuHour: 0.009,
      gbHour: 0,
      note: "fixed sizes billed per second ($0.018/h for 2 vCPU / 4 GB up to $0.20/h for 16 / 32); needs a plan from $20/mo, paid back as VM time",
      conditionalStartFee: { minUsd: 0.03, maxUsd: 0.07, source: "https://docs.boat.dev/limits.md#extra-starts" },
      source: "https://docs.boat.dev/pricing.md",
      checked: "2026-11-17",
    },
    // "pause" here is Boat's stop: the disk is kept, running processes end.
    capabilities: ["pause", "custom-image"],
    limits: { maxVcpu: 16, maxMemoryGb: 32 },
    credentials: [["BOAT_API_KEY"]],
    docs: "https://docs.boat.dev",
  },
  {
    id: "exedev",
    name: "exe.dev",
    pricing: {
      vcpuHour: 0.0525,
      gbHour: 0,
      note: "standalone reserved size, per second: $0.105/h per 2 vCPU / 4 GiB unit; stopped CPU/RAM free, retained disk separate; Personal from $15/mo (up to 16 vCPU / 32 GiB), Work $75/mo (32 / 64 without approval)",
      source: "https://exe.dev/docs/standalone-vms.md",
      checked: "2026-11-05",
    },
    capabilities: ["custom-image"],
    // 16 / 32 is the biggest Personal plan; Work allows 32 / 64, but the router can't tell which plan you have.
    limits: { maxVcpu: 16, maxMemoryGb: 32 },
    credentials: [["EXE_TOKEN"]],
    docs: "https://exe.dev/docs/https-api.md",
  },
  {
    id: "northflank",
    name: "Northflank",
    pricing: {
      vcpuHour: 0.01667,
      gbHour: 0.00833,
      note: "per second on Northflank Cloud, ephemeral disk included; sandboxes run as deployment services (microVMs)",
      source: "https://northflank.com/pricing",
      checked: "2026-11-13",
    },
    capabilities: ["custom-image"],
    limits: { maxVcpu: 8, maxMemoryGb: 16 },
    credentials: [["NORTHFLANK_API_TOKEN", "NORTHFLANK_PROJECT_ID"]],
    docs: "https://northflank.com/docs/v1/application/overview",
  },
  {
    id: "hopx",
    name: "HOPX",
    pricing: {
      vcpuHour: 0.0504,
      gbHour: 0.0162,
      note: "per second, plus storage; size comes from the template, not the request",
      source: "https://hopx.ai/pricing",
      checked: "2026-11-04",
    },
    capabilities: ["pause", "custom-image", "ports"],
    // HOPX takes no size at create; capped at the default size so bigger requests go elsewhere.
    limits: { maxVcpu: 2, maxMemoryGb: 4, reservedPorts: [7777] },
    credentials: [["HOPX_API_KEY"]],
    docs: "https://docs.hopx.ai",
  },
  {
    id: "cloudflare",
    name: "Cloudflare Sandbox",
    pricing: {
      vcpuHour: 0.072,
      gbHour: 0.009,
      note: "10 ms billing on active CPU and allocated instance memory; full-CPU estimate excludes allocated disk ($0.000252/GB-h), Worker and Durable Objects charges; needs Workers Paid ($5/mo) and bridges/cloudflare",
      source: "https://developers.cloudflare.com/containers/platform/pricing/",
      checked: "2026-11-05",
    },
    capabilities: [],
    limits: { maxVcpu: 4, maxMemoryGb: 12 },
    credentials: [["CLOUDFLARE_SANDBOX_URL", "CLOUDFLARE_SANDBOX_TOKEN"]],
    docs: "https://developers.cloudflare.com/sandbox/",
  },
);

ENTRIES.push(
  {
    id: "agentcore",
    name: "Amazon Bedrock AgentCore Code Interpreter",
    pricing: {
      vcpuHour: 0.0895,
      gbHour: 0.00945,
      note: "per second; CPU billed on actual use (I/O wait free), memory on peak; fixed 2 vCPU / 8 GB session, this is the 100%-CPU price",
      source: "https://aws.amazon.com/bedrock/agentcore/pricing/",
      checked: "2026-11-13",
    },
    capabilities: [],
    limits: { maxVcpu: 2, maxMemoryGb: 8 },
    credentials: [
      ["AGENTCORE_CODE_INTERPRETER_ID", "AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
      ["AGENTCORE_CODE_INTERPRETER_ID", "AWS_REGION", "AWS_PROFILE"],
    ],
    docs: "https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/code-interpreter-api-reference-examples.html",
  },
  {
    id: "azure",
    name: "Azure Container Apps dynamic sessions",
    pricing: {
      minSeconds: 3600,
      incrementSeconds: 3600,
      vcpuHour: 0.03,
      gbHour: 0,
      note: "flat $0.03 per session-hour (built-in Shell pools), billed per allocated session in 1-hour increments, East US; needs a session pool you create once",
      source: "https://learn.microsoft.com/en-us/azure/container-apps/billing#dynamic-sessions",
      checked: "2026-11-17",
    },
    capabilities: [],
    // Per-session size isn't published; placeholder until measured with nproc / free.
    limits: { maxVcpu: 1, maxMemoryGb: 2 },
    credentials: [
      ["AZURE_SESSIONS_POOL_ENDPOINT", "AZURE_SESSIONS_TOKEN"],
      ["AZURE_SESSIONS_POOL_ENDPOINT", "AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET"],
    ],
    docs: "https://learn.microsoft.com/en-us/azure/container-apps/sessions-tutorial-shell",
  },
  {
    id: "lambda",
    name: "AWS Lambda MicroVMs",
    pricing: {
      vcpuHour: 0.09969984,
      gbHour: 0.01320012,
      note: "us-east-1 ARM; billed on the image's baseline size (2 GB per vCPU) while running, per-second burst up to 4x; suspended VMs pay snapshot storage; needs a MicroVM image you build once",
      source: "https://aws.amazon.com/lambda/pricing/",
      checked: "2026-11-05",
    },
    capabilities: ["pause", "custom-image"],
    limits: { maxVcpu: 4, maxMemoryGb: 8 },
    credentials: [
      ["AWS_REGION", "LAMBDA_MICROVM_IMAGE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
      ["AWS_REGION", "LAMBDA_MICROVM_IMAGE", "AWS_PROFILE"],
    ],
    docs: "https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvms-guide.html",
  },
  {
    id: "agent37",
    name: "Agent37",
    pricing: {
      minSeconds: 60,
      incrementSeconds: 60,
      vcpuHour: 0.8 / 730,
      gbHour: 0.7 / 730,
      note: "whole-minute billing: monthly shape total / 730 / 60; running estimate includes default disk (2 vCPU / 4 GB / 4 GB disk = $4.76/mo); sleeping/stopped disk $0.09/GB-mo; gVisor; $5 minimum top-up, wallet must hold one running day",
      source: "https://www.agent37.com/docs/agents-api/billing",
      checked: "2026-11-13",
    },
    capabilities: ["pause", "custom-image"],
    limits: { maxVcpu: 4, maxMemoryGb: 32 },
    credentials: [["AGENT37_API_KEY"]],
    docs: "https://www.agent37.com/docs/agents-api/overview",
  },
  {
    id: "alibaba",
    name: "Alibaba Cloud Agent Sandbox",
    pricing: {
      vcpuHour: 0.017856,
      gbHour: 0.008928,
      note: "per second; Default QoS, Hong Kong and regions outside mainland China; disk separately $0.00025308/GiB-h; code-interpreter-v1 template is 2 vCPU / 2 GiB with 10 GiB disk (E2B-compatible API)",
      source: "https://www.alibabacloud.com/help/en/agent-sandbox/product-overview/billing-overview",
      checked: "2026-11-17",
    },
    capabilities: ["custom-image"],
    // No published maximum; the default template is 2 vCPU / 2 GB, so bigger requests go elsewhere.
    limits: { maxVcpu: 2, maxMemoryGb: 2 },
    credentials: [["ALIBABA_SANDBOX_API_KEY"]],
    docs: "https://www.alibabacloud.com/help/en/agent-sandbox/e2b-sdk-integration-parameter-description",
  },
  {
    id: "phron",
    name: "Phron Sandboxes",
    pricing: {
      vcpuHour: 0.001,
      gbHour: 0.00095,
      note: "per second; this is the Standard Sandbox rate (1, 2, 4, 8, 16 or 24 vCPU with 2 to 4 GiB each), disk separately $0.000096/GiB-h (4 GiB unless you choose more). Devboxes cost more: Standard Devbox (image.phron = computer; a full Linux machine; up to 8 vCPU / 32 GiB) $0.0011/vCPU-h + $0.0022/GiB-h, Performance Devbox (computer@cpu=performance; up to 24 vCPU / 96 GiB; Germany) $0.0014 + $0.0031, both with 10 GiB of disk per vCPU included (https://phron.net/pricing/devbox/)",
      source: "https://phron.net/pricing/sandboxes/",
      checked: "2026-12-30",
    },
    capabilities: ["pause", "custom-image"],
    limits: { maxVcpu: 24, maxMemoryGb: 96 },
    credentials: [["PHRON_API_KEY"]],
    docs: "https://phron.net/docs/sandboxes/e2b/",
  },
  {
    id: "beam",
    name: "Beam",
    pricing: {
      vcpuHour: 0.05,
      gbHour: 0.01,
      note: "per second, Performance tier (sandbox default); Developer plan $20/mo incl. $20 credits; GPUs billed separately",
      source: "https://www.beam.cloud/pricing",
      checked: "2026-11-04",
    },
    capabilities: ["custom-image"],
    // Not documented per sandbox: 30 is the Developer plan's concurrent vCPU cap.
    limits: { maxVcpu: 30, maxMemoryGb: 64 },
    credentials: [["BEAM_TOKEN", "BEAM_WORKSPACE_ID"]],
    docs: "https://docs.beam.cloud/v2/reference/ts-sdk",
  },
  {
    id: "codesandbox",
    name: "CodeSandbox SDK (Together)",
    pricing: {
      minSeconds: 60,
      incrementSeconds: 60,
      vcpuHour: 0.0743,
      gbHour: 0,
      note: "fixed tiers: Pico 2 vCPU / 1 GB $0.0743/h, Nano 2 / 4 $0.1486/h, up to 64 / 128 $4.7552/h; credits $0.01486, billed per started minute; Build free, 10 concurrent; Scale $170/mo incl. 1,100 credits",
      source: "https://docs.together.ai/docs/together-code-sandbox-legacy",
      checked: "2026-11-05",
    },
    capabilities: ["pause", "custom-image"],
    limits: { maxVcpu: 64, maxMemoryGb: 128 },
    credentials: [["CSB_API_KEY"]],
    docs: "https://codesandbox.io/docs/sdk",
  },
  {
    id: "superserve",
    name: "Superserve",
    pricing: {
      vcpuHour: 0.0504,
      gbHour: 0.0162,
      note: "per second active; superserve/base fixed at 2 vCPU / 4 GiB / 8 GiB disk; retained storage $0.000108/GiB-h (shared template plus changed blocks); Developer $20/mo incl. $20, max 4/16 with team templates; recurring Free allowance not published on pricing page",
      source: "https://superserve.ai/pricing",
      checked: "2026-11-05",
    },
    capabilities: ["pause", "custom-image"],
    limits: { maxVcpu: 2, maxMemoryGb: 4 },
    credentials: [["SUPERSERVE_API_KEY"]],
    docs: "https://docs.superserve.ai",
  },
  {
    id: "sail",
    name: "Sailboxes (Sail Research)",
    pricing: {
      perSandboxUsd: 0.01,
      perSandboxPlan: "free",
      vcpuHour: 0.015,
      gbHour: 0.008,
      note: "on what the box uses (CPU time, RAM it holds, disk $0.0007/GiB-h), sampled per second and not rounded up; RAM counts the VM's file cache, up to its memory limit (16 GiB at least), so file-heavy work can hold more than you asked for; paused/sleeping free; $0.01 per new Sailbox on the free plan, waived on Pro and Enterprise",
      source: "https://docs.sailresearch.com/sailboxes-pricing.md",
      checked: "2026-11-13",
    },
    capabilities: ["pause"],
    limits: { maxVcpu: 64, maxMemoryGb: 256 },
    credentials: [["SAIL_API_KEY"]],
    docs: "https://docs.sailresearch.com/sailboxes.md",
  },
  {
    id: "openscale",
    name: "OpenScale Sandboxes",
    pricing: {
      vcpuHour: 0.0065,
      gbHour: 0.001,
      note: "per second on allocated size; no platform fee or minimum; paused = free; size comes from the template (E2B-compatible API); Singapore only; needs a pay-as-you-go key",
      source: "https://openscale.so/sandboxes",
      checked: "2026-11-17",
    },
    capabilities: ["pause", "custom-image"],
    limits: { maxVcpu: 8, maxMemoryGb: 16 },
    // The "base" template; size comes from the template.
    defaultSize: { vcpu: 2, memoryGb: 1, measured: "2026-11-06" },
    credentials: [["OPENSCALE_API_KEY"]],
    docs: "https://openscale.so/sandboxes",
  },
  {
    id: "dedalus",
    name: "Dedalus Machines",
    pricing: {
      vcpuHour: 0.04536,
      gbHour: 0.01458,
      note: "per second while awake; sleeping machines bill storage only (10 GiB included on Hobby, 20 on Pro); Hobby plan max 4 vCPU / 16 GiB; private beta",
      source: "https://docs.dedaluslabs.ai/dcs/dm/pricing",
      checked: "2026-11-05",
    },
    capabilities: ["pause"],
    limits: { maxVcpu: 16, maxMemoryGb: 64 },
    credentials: [["DEDALUS_API_KEY"]],
    docs: "https://docs.dedaluslabs.ai/dcs/dm/quickstart",
    access: { status: "waitlist", note: "private beta: your organization has to be admitted before keys work", checked: "2026-11-05" },
  },
  {
    id: "runcloud",
    name: "Run Cloud",
    pricing: {
      vcpuHour: 0.008856,
      reservesCpu: true,
      cpuFloor: 0.125,
      gbHour: 0.0029943,
      note: "per second ($0.00000492 per physical core = 2 vCPUs, $0.00000083175 per GiB); the reservation is the floor, CPU and memory used above it bill at the same rates (the adapter reserves cpuUtilization of the size and bursts to the full size); $5 to start without a card, then the first $15 a month free with one",
      source: "https://run.cloud/pricing",
      checked: "2026-11-27",
    },
    capabilities: ["pause", "ports", "custom-image"],
    limits: { maxVcpu: 32, maxMemoryGb: 112 },
    credentials: [["RUN_CLOUD_API_KEY"]],
    docs: "https://docs.run.cloud/sandboxes",
  },
  {
    id: "deno",
    name: "Deno Sandbox",
    pricing: {
      vcpuHour: 0.1,
      gbHour: 0.025,
      note: "billed on CPU time, not wall clock (estimate assumes both vCPUs busy); fixed 2 vCPU, 0.75-4 GB, max 30 min lifetime; needs a paid Deno Deploy plan",
      source: "https://deno.com/sandbox",
      checked: "2026-11-17",
    },
    capabilities: ["custom-image", "ports"],
    limits: { maxVcpu: 2, maxMemoryGb: 4 },
    credentials: [["DENO_DEPLOY_TOKEN"]],
    docs: "https://docs.deno.com/sandbox/",
  },
  {
    id: "freestyle",
    name: "Freestyle",
    pricing: {
      vcpuHour: 0.04032,
      gbHour: 0.0129,
      note: "per second on allocated fixed snapshot size; estimate includes disk at $0.000086/GiB-h; free monthly 200 vCPU-h, 400 GiB-h RAM, 60,000 GiB-h disk; Hobby $50/mo incl. $50 (max 8/16), Pro $500 (max 32/64); paused storage only",
      source: "https://www.freestyle.sh/docs/vms/pricing-and-limits",
      checked: "2026-11-05",
    },
    capabilities: ["pause", "custom-image"],
    limits: { maxVcpu: 32, maxMemoryGb: 64 },
    credentials: [["FREESTYLE_API_KEY"]],
    docs: "https://www.freestyle.sh/docs/vms",
  },
  {
    id: "instabox",
    name: "InstaBox",
    pricing: {
      vcpuHour: 0.004,
      gbHour: 0.00225,
      note: "per second while running on fixed sizes (2/4, 4/8, 8/16); paused or stopped boxes bill only /data beyond the included disk ($0.00011/GiB-h); Pro $20/mo includes $20 credits; free plan: 1 box at 4/8",
      source: "https://instabox.sh/docs/pricing.md",
      checked: "2026-11-17",
    },
    capabilities: ["pause", "custom-image"],
    limits: { maxVcpu: 8, maxMemoryGb: 16 },
    credentials: [["INSTABOX_API_KEY"]],
    docs: "https://instabox.sh/docs/api.md",
    access: { status: "waitlist", note: "new accounts go on a waitlist before they can create boxes or keys", checked: "2026-11-05" },
  },
  {
    id: "koyeb",
    name: "Koyeb Sandboxes",
    pricing: {
      vcpuHour: 0.0144,
      gbHour: 0,
      note: "per second; fixed Standard instance sizes (1 vCPU + 1 GB = $0.0144/h); sandboxes need a paid plan (Pro $29/mo); public preview",
      source: "https://www.koyeb.com/docs/reference/instances",
      checked: "2026-11-04",
    },
    capabilities: ["custom-image"],
    limits: { maxVcpu: 40, maxMemoryGb: 128 },
    credentials: [["KOYEB_API_TOKEN"]],
    docs: "https://www.koyeb.com/docs/sandboxes",
    access: {
      status: "closed",
      note: "Koyeb is joining Mistral; a new account's dashboard only shows that notice, with no way to create sandboxes or tokens. Existing accounts are unaffected",
      checked: "2026-11-05",
    },
  },
  {
    id: "langsmith",
    name: "LangSmith Sandboxes",
    pricing: {
      vcpuHour: 0.0576,
      gbHour: 0.01845,
      note: "per second; memory must be 2 to 6 GiB per vCPU; storage $0.000123/GiB-h; 8 LSU ($8) of sandbox usage a month included; Developer plan max 10 sandboxes",
      source: "https://www.langchain.com/pricing",
      checked: "2026-11-17",
    },
    capabilities: ["pause", "custom-image"],
    // Not published; 16 vCPU / 96 GiB stays inside the 6 GiB per vCPU band. Real runs will tell.
    limits: { maxVcpu: 16, maxMemoryGb: 96 },
    credentials: [["LANGSMITH_API_KEY"]],
    docs: "https://docs.langchain.com/langsmith/sandboxes",
    access: {
      status: "waitlist",
      note: "Sandboxes are a private preview: until LangChain enables them for your organization, the API answers \"Sandbox feature is not enabled for this organization\"",
      checked: "2026-11-07",
    },
  },
  {
    id: "novita",
    name: "Novita AI Agent Sandbox",
    pricing: {
      vcpuHour: 0.03528,
      gbHour: 0.01152,
      note: "per second ($0.0000098/vCPU/s, $0.0000032/GiB/s); size comes from the template; paused = storage only",
      source: "https://docs.novita.ai/guides/sandbox-pricing",
      checked: "2026-11-04",
    },
    capabilities: ["pause", "custom-image", "ports", "background"],
    limits: { maxVcpu: 8, maxMemoryGb: 8 },
    // The default "base" template; a bigger size needs a template built with cpuCount / memoryMB.
    defaultSize: { vcpu: 2, memoryGb: 1, measured: "2026-11-26" },
    credentials: [["NOVITA_API_KEY"]],
    docs: "https://docs.novita.ai/guides/sandbox-overview",
  },
  {
    id: "promigence",
    name: "Promigence",
    pricing: {
      vcpuHour: 0.0504,
      gbHour: 0.0162,
      note: "per second, 1 s minimum ($0.0504/vCPU-hour, $0.0162/GiB-hour); size comes from the snapshot; a paused sandbox bills no seconds",
      source: "https://www.promigence.ai/#pricing",
      checked: "2026-12-21",
    },
    capabilities: ["pause", "custom-image", "ports", "background"],
    // The largest size listed (2xlarge). An account starts with a lower limit: 8 vCPU on the one checked.
    limits: { maxVcpu: 32, maxMemoryGb: 64 },
    // The default snapshot, promigence/base; another size needs a snapshot built at that tier.
    defaultSize: { vcpu: 2, memoryGb: 4, measured: "2026-12-21" },
    credentials: [["PROMIGENCE_API_KEY"]],
    docs: "https://www.promigence.ai/docs",
  },
  {
    id: "upstash",
    name: "Upstash Box",
    pricing: {
      vcpuHour: 0.1,
      gbHour: 0,
      note: "billed per active CPU core-hour only (memory and idle time free); estimate assumes every core of the box busy at the Small rate; fixed sizes 2/4, 4/8, 8/16, and the pricing page lists $0.20 (4/8) and $0.40 (8/16) per active CPU hour without saying whether that is per core or per box",
      source: "https://upstash.com/pricing/box",
      checked: "2026-11-17",
    },
    capabilities: [],
    limits: { maxVcpu: 8, maxMemoryGb: 16 },
    credentials: [["UPSTASH_BOX_API_KEY"]],
    docs: "https://upstash.com/docs/box/overall/ephemeral-box",
  },
);

/**
 * How each provider bills, and the monthly plan it needs before the API will create sandboxes.
 * Every provider must be listed (the Record type checks it). Plan fees come from each pricing page,
 * checked 2026-11-06; prepaid top-ups that turn into usage aren't fees, so they don't count.
 */
const P = "2026-11-06";
const BILLING: Record<ProviderId, Pick<ProviderInfo, "billing" | "plan">> = {
  digitalocean: { billing: "active-cpu" },
  google: { billing: "allocated" },
  docker: { billing: "allocated" },
  agent37: { billing: "allocated" },
  agentcore: { billing: "active-cpu" },
  alibaba: { billing: "allocated" },
  azure: { billing: "allocated" },
  beam: { billing: "allocated", plan: { usdMonth: 20, credited: true, note: "Developer plan; no free plan", checked: P } },
  blaxel: { billing: "allocated" },
  boat: { billing: "allocated", plan: { usdMonth: 20, credited: true, note: "plan paid back as VM time; 7-day trial needs a card", checked: P } },
  cloudflare: {
    billing: "active-cpu",
    plan: { usdMonth: 5, credited: false, note: "Workers Paid; includes usage allowances, not credit", checked: P },
  },
  codesandbox: { billing: "allocated" },
  daytona: { billing: "allocated" },
  dedalus: { billing: "allocated" },
  deno: {
    billing: "active-cpu",
    plan: { usdMonth: 20, credited: false, note: "the free Deno Deploy plan has no sandboxes; Pro includes allowances, not credit", checked: P },
  },
  e2b: { billing: "allocated" },
  exedev: { billing: "allocated", plan: { usdMonth: 15, credited: false, note: "Personal plan; VMs are metered on top; 7-day trial", checked: P } },
  freestyle: { billing: "allocated" },
  hopx: { billing: "allocated" },
  instabox: { billing: "allocated" },
  koyeb: { billing: "allocated", plan: { usdMonth: 29, credited: false, note: "sandboxes need a paid plan; Pro includes $10 of compute", checked: P } },
  lambda: { billing: "allocated" },
  langsmith: { billing: "allocated" },
  maritime: { billing: "allocated", plan: { usdMonth: 20, credited: true, note: "Starter plan; no free tier; 7-day trial needs a card", checked: P } },
  // Modal bills the larger of the reservation and actual use, and the adapter reserves the size you ask for.
  modal: { billing: "active-cpu-memory" },
  morph: { billing: "allocated" },
  northflank: { billing: "allocated" },
  novita: { billing: "allocated" },
  openscale: { billing: "allocated" },
  promigence: { billing: "allocated" },
  phron: { billing: "allocated" },
  runloop: { billing: "allocated" },
  runcloud: { billing: "allocated" },
  sprites: { billing: "active-cpu" },
  sail: { billing: "active-cpu" },
  superserve: {
    billing: "allocated",
    plan: { usdMonth: 20, credited: true, unclear: true, note: "Developer plan; the page offers a free start but doesn't say what it includes", checked: P },
  },
  tensorlake: { billing: "active-cpu" },
  upstash: { billing: "active-cpu" },
  vercel: { billing: "active-cpu" },
};

export const CATALOG: ProviderInfo[] = ENTRIES.map((e) => ({ ...e, ...BILLING[e.id] })).sort((a, b) => a.name.localeCompare(b.name));

/** Cloudflare only rents fixed instance types: https://developers.cloudflare.com/containers/platform/limits/ */
export const CLOUDFLARE_INSTANCES = [
  { name: "lite", vcpu: 1 / 16, memoryGb: 0.25 },
  { name: "basic", vcpu: 1 / 4, memoryGb: 1 },
  { name: "standard-1", vcpu: 1 / 2, memoryGb: 4 },
  { name: "standard-2", vcpu: 1, memoryGb: 6 },
  { name: "standard-3", vcpu: 2, memoryGb: 8 },
  { name: "standard-4", vcpu: 4, memoryGb: 12 },
] as const;

/** CodeSandbox VM tiers: https://docs.together.ai/docs/together-code-sandbox-legacy (Pico supports 2 vCPU / 1 GB). */
export const CODESANDBOX_TIERS = [
  { name: "Pico", vcpu: 2, memoryGb: 1, usdHour: 0.0743 },
  { name: "Nano", vcpu: 2, memoryGb: 4, usdHour: 0.1486 },
  { name: "Micro", vcpu: 4, memoryGb: 8, usdHour: 0.2972 },
  { name: "Small", vcpu: 8, memoryGb: 16, usdHour: 0.5944 },
  { name: "Medium", vcpu: 16, memoryGb: 32, usdHour: 1.1888 },
  { name: "Large", vcpu: 32, memoryGb: 64, usdHour: 2.3776 },
  { name: "XLarge", vcpu: 64, memoryGb: 128, usdHour: 4.7552 },
] as const;

/** Smallest tier with at least the requested vCPUs and memory (the largest if nothing fits). */
export function codesandboxTier(vcpu: number, memoryGb: number) {
  return CODESANDBOX_TIERS.find((t) => t.vcpu >= vcpu && t.memoryGb >= memoryGb) ?? CODESANDBOX_TIERS[CODESANDBOX_TIERS.length - 1];
}

/** Upstash Box sizes (https://upstash.com/docs/box/overall/how-it-works.md#box-size). */
export const UPSTASH_SIZES = [
  { size: "small", vcpu: 2, memoryGb: 4 },
  { size: "medium", vcpu: 4, memoryGb: 8 },
  { size: "large", vcpu: 8, memoryGb: 16 },
] as const;

export function upstashSize(vcpu: number, memoryGb: number) {
  return UPSTASH_SIZES.find((s) => s.vcpu >= vcpu && s.memoryGb >= memoryGb) ?? UPSTASH_SIZES[UPSTASH_SIZES.length - 1];
}

/** Boat's fixed machine sizes and hourly prices: https://docs.boat.dev/machines.md */
export const BOAT_SIZES = [
  { type: "small", vcpu: 2, memoryGb: 4, usdHour: 0.018 },
  { type: "default", vcpu: 4, memoryGb: 8, usdHour: 0.036 },
  { type: "large", vcpu: 8, memoryGb: 16, usdHour: 0.072 },
  { type: "xlarge", vcpu: 16, memoryGb: 32, usdHour: 0.2 },
] as const;

export function cloudflareInstance(vcpu: number, memoryGb: number) {
  return CLOUDFLARE_INSTANCES.find((t) => t.vcpu >= vcpu && t.memoryGb >= memoryGb) ?? CLOUDFLARE_INSTANCES[CLOUDFLARE_INSTANCES.length - 1];
}

/** The Vercel adapter allocates enough vCPUs to provide the requested RAM, with 2 GB per vCPU. */
export function vercelSandboxSize(spec: SandboxSpec) {
  const needed = Math.max(spec.vcpu ?? DEFAULT_VCPU, (spec.memoryGb ?? DEFAULT_MEMORY_GB) / 2);
  // Vercel supports one vCPU or an even vCPU count.
  const vcpu = Math.min(8, needed <= 1 ? 1 : Math.ceil(needed / 2) * 2);
  return { vcpu, memoryGb: vcpu * 2 };
}

/** The per-sandbox fee a provider charges only on one plan (Sail's free plan), else 0. Published tables leave it out. */
export function planOnlyStartFee(id: ProviderId): number {
  const p = CATALOG.find((c) => c.id === id)?.pricing;
  return p?.perSandboxPlan ? (p.perSandboxUsd ?? 0) : 0;
}

/** Every start fee that depends on the customer's account or plan, which published estimates exclude. */
export function accountStartFees(): Record<string, { minUsd: number; maxUsd: number; source: string; when?: string }> {
  return Object.fromEntries(CATALOG.flatMap((c): [string, { minUsd: number; maxUsd: number; source: string; when?: string }][] => {
    if (c.pricing.conditionalStartFee) return [[c.id, c.pricing.conditionalStartFee]];
    if (c.pricing.perSandboxPlan && c.pricing.perSandboxUsd)
      return [[c.id, { minUsd: c.pricing.perSandboxUsd, maxUsd: c.pricing.perSandboxUsd, source: c.pricing.source, when: `on its ${c.pricing.perSandboxPlan} plan` }]];
    return [];
  }));
}

/** How a provider turns running time into a bill: minimum, rounding and fixed per-sandbox charge. */
export function billingRules(id: ProviderId): { minSeconds: number; incrementSeconds: number; perSandboxUsd: number; minimumCovers: "all" | "memory" } {
  const p = CATALOG.find((c) => c.id === id)?.pricing;
  return {
    minSeconds: p?.minSeconds ?? 0,
    incrementSeconds: p?.incrementSeconds ?? 1,
    perSandboxUsd: p?.perSandboxUsd ?? 0,
    minimumCovers: p?.minimumCovers ?? "all",
  };
}

/**
 * What a provider bills for one sandbox that ran `seconds` at `hourlyUsd`: running time rounded up to
 * the provider's increment, at least its minimum, plus any fixed per-sandbox charge.
 */
export function billedUsd(id: ProviderId, hourlyUsd: number, seconds: number): number {
  const r = billingRules(id);
  const billed = Math.max(r.minSeconds, Math.ceil(Math.max(0, seconds) / r.incrementSeconds) * r.incrementSeconds);
  return (hourlyUsd * billed) / 3600 + r.perSandboxUsd;
}

export function info(id: ProviderId): ProviderInfo {
  const p = CATALOG.find((c) => c.id === id);
  if (!p) throw new Error(`unknown provider: ${id}`);
  return p;
}

export const DEFAULT_VCPU = 2;
export const DEFAULT_MEMORY_GB = 4;

/** Estimated USD per hour for this spec on this provider (list price, while running). */
/** The size the sandbox will really have when it's fixed by the default image, else null. */
export function fixedSize(id: ProviderId, spec: SandboxSpec = {}): { vcpu: number; memoryGb: number } | null {
  const d = info(id).defaultSize;
  return d && !spec.image?.[id] ? { vcpu: d.vcpu, memoryGb: d.memoryGb } : null;
}

/**
 * The spec with a stand-in image for every provider whose default image fixes its size, so price tables can
 * compare them at the asked size. Starting one for real needs your own image or template built at that size.
 */
export function withOwnImages(spec: SandboxSpec): SandboxSpec {
  // Every provider gets one, not only those with a fixed default size: naming an image for some
  // providers leaves the rest out of routing (see `unfit`), and this is a comparison across all of them.
  const image = Object.fromEntries(CATALOG.map((c) => [c.id, "your-image"]));
  return { ...spec, image: { ...image, ...spec.image } };
}

/** A spec this provider can take as-is: its default size if it has one, else the router default. */
export function fittingSpec(id: ProviderId): { vcpu: number; memoryGb: number } {
  return fixedSize(id) ?? { vcpu: DEFAULT_VCPU, memoryGb: DEFAULT_MEMORY_GB };
}

export function modalResources(spec: SandboxSpec) {
  const { minVcpu, minMemoryMiB } = info("modal").pricing;
  return {
    vcpu: Math.max(minVcpu!, spec.vcpu ?? DEFAULT_VCPU),
    memoryMiB: Math.max(minMemoryMiB!, Math.round((spec.memoryGb ?? DEFAULT_MEMORY_GB) * 1024)),
  };
}

function fullHourlyCost(id: ProviderId, spec: SandboxSpec = {}): number {
  const { pricing } = info(id);
  if (id === "modal") {
    const { vcpu, memoryMiB } = modalResources(spec);
    return vcpu * pricing.vcpuHour + memoryMiB / 1024 * pricing.gbHour;
  }
  // You get, and pay for, the default image's size whatever you asked for.
  const fixed = fixedSize(id, spec);
  if (fixed) return fixed.vcpu * pricing.vcpuHour + fixed.memoryGb * pricing.gbHour;
  const vcpu = spec.vcpu ?? DEFAULT_VCPU;
  let mem = spec.memoryGb ?? DEFAULT_MEMORY_GB;
  if (id === "vercel") {
    const size = vercelSandboxSize(spec);
    return size.vcpu * pricing.vcpuHour + size.memoryGb * pricing.gbHour;
  }
  if (id === "digitalocean") {
    const shape = digitalOceanSize(vcpu, mem) ?? DIGITALOCEAN_SIZES[DIGITALOCEAN_SIZES.length - 1];
    return shape.vcpu * pricing.vcpuHour + shape.memoryGb * pricing.gbHour;
  }
  // Blaxel sizes by memory, about 2 GB per core.
  if (id === "blaxel") mem = Math.max(mem, vcpu * 2);
  // Boat rents the smallest fixed size that fits.
  if (id === "boat") {
    const s = BOAT_SIZES.find((b) => b.vcpu >= vcpu && b.memoryGb >= mem) ?? BOAT_SIZES[BOAT_SIZES.length - 1];
    return s.usdHour;
  }
  // exe.dev bills per vCPU with up to 2 GiB each, so memory beyond that adds vCPUs.
  if (id === "exedev") return Math.max(Math.ceil(vcpu), Math.ceil(mem / 2)) * pricing.vcpuHour;
  // Cloudflare bills the instance type that fits, not the exact request.
  if (id === "cloudflare") {
    const t = cloudflareInstance(vcpu, mem);
    return t.vcpu * pricing.vcpuHour + t.memoryGb * pricing.gbHour;
  }
  // Azure bills a flat rate per allocated session.
  if (id === "azure") return pricing.vcpuHour;
  // Lambda MicroVMs bill the smallest baseline image size that fits (2 GB per vCPU).
  if (id === "lambda") {
    const size = [0.5, 1, 2, 4, 8].find((s) => s >= Math.max(mem, vcpu * 2)) ?? 8;
    return size * pricing.gbHour + (size / 2) * pricing.vcpuHour;
  }
  // Superserve system templates are a fixed 2 vCPU / 4 GiB, billed whole.
  if (id === "superserve") return 2 * pricing.vcpuHour + 4 * pricing.gbHour;
  // InstaBox bills the fixed size that fits.
  if (id === "instabox") {
    const s = instaboxSize(vcpu, mem) ?? INSTABOX_SIZES[INSTABOX_SIZES.length - 1];
    return s.vcpu * pricing.vcpuHour + s.memoryGb * pricing.gbHour;
  }
  // Agent37 publishes total running shapes per 730-hour month, including their default disk.
  if (id === "agent37") return (agent37Shape(vcpu, mem) ?? AGENT37_SHAPES[AGENT37_SHAPES.length - 1]).usdMonth / 730;
  if (id === "codesandbox") return codesandboxTier(vcpu, mem).usdHour;
  if (id === "koyeb") return (koyebInstance(vcpu, mem) ?? KOYEB_INSTANCES[KOYEB_INSTANCES.length - 1]).usdHour;
  if (id === "freestyle") return (freestyleSize(vcpu, mem) ?? FREESTYLE_SIZES[FREESTYLE_SIZES.length - 1]).usdHour;
  // Upstash bills active core-hours on the box size that fits; this assumes every core is busy.
  if (id === "upstash") return upstashSize(vcpu, mem).vcpu * pricing.vcpuHour;
  // Deno bills CPU time on a fixed 2 vCPU box, with at least 768 MB of memory.
  if (id === "deno") return 2 * pricing.vcpuHour + Math.max(mem, 0.75) * pricing.gbHour;
  // LangSmith runs 2 to 6 GiB per vCPU, so a request outside that band is widened.
  if (id === "langsmith") {
    const s = langsmithSize(vcpu, mem);
    return s.vcpu * pricing.vcpuHour + s.memoryGb * pricing.gbHour;
  }
  // Phron sells fixed sizes, and its Devboxes have their own rates.
  if (id === "phron") {
    const type = phronType(spec.image?.phron);
    const s = phronSize(vcpu, mem, type) ?? phronMax(type);
    const rate = type === "standard-sandbox" ? pricing : PHRON_DEVBOX_RATES[type];
    return s.vcpu * rate.vcpuHour + s.memoryGb * rate.gbHour;
  }
  // Morph bills whole MCUs: the larger of vCPUs and 4 GB blocks of memory.
  if (id === "morph") return Math.max(vcpu, Math.ceil(mem / 4)) * pricing.vcpuHour;
  return vcpu * pricing.vcpuHour + mem * pricing.gbHour;
}

/**
 * The size a provider rents, and `hourlyCost` prices, when it only sells fixed sizes and the smallest one that
 * fits is not the size asked for: Cloudflare's 2 vCPU / 8 GB instance for a 2 vCPU / 4 GB request. Null when
 * the price is for the size asked for, when the default image fixes the size (see `fixedSize`), and for
 * providers whose rounding is not a published size. A price shown under the requested size must say so
 * when this is not null.
 */
export function billedSize(id: ProviderId, spec: SandboxSpec = {}): { vcpu: number; memoryGb: number } | null {
  if (fixedSize(id, spec)) return null;
  const vcpu = spec.vcpu ?? DEFAULT_VCPU;
  const mem = spec.memoryGb ?? DEFAULT_MEMORY_GB;
  const lambda = [0.5, 1, 2, 4, 8].find((s) => s >= Math.max(mem, vcpu * 2)) ?? 8;
  const sold: { vcpu: number; memoryGb: number } | undefined =
    id === "vercel" ? vercelSandboxSize(spec)
    : id === "digitalocean" ? digitalOceanSize(vcpu, mem)
    : id === "boat" ? BOAT_SIZES.find((b) => b.vcpu >= vcpu && b.memoryGb >= mem)
    : id === "cloudflare" ? cloudflareInstance(vcpu, mem)
    : id === "lambda" ? { vcpu: lambda / 2, memoryGb: lambda }
    : id === "superserve" ? { vcpu: 2, memoryGb: 4 }
    : id === "instabox" ? instaboxSize(vcpu, mem)
    : id === "agent37" ? agent37Shape(vcpu, mem)
    : id === "codesandbox" ? codesandboxTier(vcpu, mem)
    : id === "koyeb" ? koyebInstance(vcpu, mem)
    : id === "freestyle" ? freestyleSize(vcpu, mem)
    : id === "upstash" ? upstashSize(vcpu, mem)
    : id === "langsmith" ? langsmithSize(vcpu, mem)
    : id === "phron" ? phronSize(vcpu, mem, phronType(spec.image?.phron))
    : undefined;
  return sold && (sold.vcpu !== vcpu || sold.memoryGb !== mem) ? { vcpu: sold.vcpu, memoryGb: sold.memoryGb } : null;
}

/**
 * One cell of a price table: what this provider's list price is at this size, and what a reader must be told
 * about it. The README table and the website's tables are both built from this, so they cannot disagree.
 *
 * - `unfit`: the provider cannot run this size at all (and `usd` is then not a price to show).
 * - `ownImage`: its default image is smaller, but it runs this size from your own image or template; `usd` is
 *   the price at this size, which needs that image. The router skips it at this size until you name one.
 * - `billedAs`: it only sells fixed sizes and `usd` is for the smallest that fits (see `billedSize`).
 */
export function tablePrice(
  id: ProviderId,
  size: { vcpu: number; memoryGb: number },
): { usd: number; unfit: string | null; ownImage?: true; billedAs?: { vcpu: number; memoryGb: number } } {
  const reason = unfit(id, size);
  if (reason?.startsWith("default image") && info(id).capabilities.includes("custom-image") && !unfit(id, withOwnImages(size))) {
    return { usd: hourlyCost(id, withOwnImages(size)), unfit: null, ownImage: true };
  }
  const sold = reason ? null : billedSize(id, size);
  return { usd: hourlyCost(id, size), unfit: reason, ...(sold ? { billedAs: sold } : {}) };
}

/** A provider's name as running text uses it: no parenthetical, and no trailing "Sandbox" when one word is left. */
export function shortName(id: ProviderId): string {
  const name = info(id).name.replace(/ \(.*\)$/, "");
  const bare = name.replace(/ (AI Agent )?Sandbox(es)?$/, "");
  return bare.includes(" ") ? name : bare;
}

/**
 * Estimated USD per hour for this spec on this provider (list price, while running). For providers that
 * bill CPU only while it's busy ("active-cpu"), the CPU part is scaled by `spec.cpuUtilization` (default
 * 1, every core busy, so the price is the most an hour costs), never below the provider's `cpuFloor`.
 */
export function hourlyCost(id: ProviderId, spec: SandboxSpec = {}): number {
  const cpu = cpuHourlyAtFull(id, spec);
  return fullHourlyCost(id, spec) - cpu * (1 - billedCpuShare(id, spec));
}

/** The CPU part of the full-use hourly price for an "active-cpu" provider; 0 for providers that bill allocated capacity. */
export function cpuHourlyAtFull(id: ProviderId, spec: SandboxSpec = {}): number {
  const p = info(id);
  const reserved = p.pricing.reservesCpu && (spec.cpuUtilization ?? 1) < 1;
  if (p.billing !== "active-cpu" && !reserved) return 0;
  if (id === "modal") return modalResources(spec).vcpu * p.pricing.vcpuHour;
  const fixed = fixedSize(id, spec);
  if (fixed) return fixed.vcpu * p.pricing.vcpuHour;
  const vcpu = spec.vcpu ?? DEFAULT_VCPU;
  const mem = spec.memoryGb ?? DEFAULT_MEMORY_GB;
  if (id === "vercel") return vercelSandboxSize(spec).vcpu * p.pricing.vcpuHour;
  if (id === "cloudflare") return cloudflareInstance(vcpu, mem).vcpu * p.pricing.vcpuHour;
  if (id === "digitalocean") return (digitalOceanSize(vcpu, mem)?.vcpu ?? p.limits.maxVcpu) * p.pricing.vcpuHour;
  if (id === "upstash") return fullHourlyCost(id, spec);
  if (id === "deno") return 2 * p.pricing.vcpuHour;
  return vcpu * p.pricing.vcpuHour;
}

/** Share of an "active-cpu" provider's CPU that gets billed: `cpuUtilization` (default 1), at least its `cpuFloor`. */
export function billedCpuShare(id: ProviderId, spec: SandboxSpec = {}): number {
  const { cpuFloor = 0, minVcpu = 0 } = info(id).pricing;
  return Math.min(1, Math.max(spec.cpuUtilization ?? 1, cpuFloor, minVcpu ? minVcpu / Math.max(minVcpu, spec.vcpu ?? DEFAULT_VCPU) : 0));
}

/** Why a provider can't take this spec, or null if it can. */
export function unfit(id: ProviderId, spec: SandboxSpec, require: Capability[] = []): string | null {
  const p = info(id);
  const needs = new Set(require);
  if (spec.gpu) needs.add("gpu");
  if (spec.ports?.length) needs.add("ports");
  for (const c of needs) if (!p.capabilities.includes(c)) return `no ${c} support`;
  // An image is named per provider. A provider given none would start its own default image, which is
  // not what was asked for, so once any image is named only the providers named can take the sandbox.
  const imaged = Object.entries(spec.image ?? {}).filter(([, v]) => v).map(([k]) => k);
  if (imaged.length > 0 && !imaged.includes(id)) return `no image given for ${id} (image names ${imaged.join(", ")})`;
  if (spec.ports?.length && p.limits.maxPorts !== undefined && spec.ports.length > p.limits.maxPorts) return `max ${p.limits.maxPorts} preview ports`;
  const reserved = spec.ports?.find((port) => p.limits.reservedPorts?.includes(port));
  if (reserved !== undefined) return `port ${reserved} is reserved by the provider`;
  const fixed = fixedSize(id, spec);
  if ((spec.vcpu ?? fixed?.vcpu ?? DEFAULT_VCPU) > p.limits.maxVcpu) return `max ${p.limits.maxVcpu} vCPU`;
  if ((spec.memoryGb ?? fixed?.memoryGb ?? DEFAULT_MEMORY_GB) > p.limits.maxMemoryGb) return `max ${p.limits.maxMemoryGb} GB memory`;
  // Phron's limits above are its largest sizes; a Standard Devbox stops lower, and not every pair is sold.
  if (id === "phron") {
    const type = phronType(spec.image?.phron);
    const max = phronMax(type);
    if (!phronSize(spec.vcpu ?? DEFAULT_VCPU, spec.memoryGb ?? DEFAULT_MEMORY_GB, type)) return `max ${max.vcpu} vCPU / ${max.memoryGb} GB for a ${type}`;
  }
  // A default image's size is fixed. With no size asked for you get that size, so only a size you
  // name can be too big for it.
  if (fixed && ((spec.vcpu ?? 0) > fixed.vcpu || (spec.memoryGb ?? 0) > fixed.memoryGb))
    return `default image is ${fixed.vcpu} vCPU / ${fixed.memoryGb} GB; a bigger size needs image.${id}`;
  return null;
}
