import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BILLED_VS_LIST } from "./billing.js";
import { benchmarksPublishable, billingRules, CATALOG, DEFAULT_MEMORY_GB, DEFAULT_VCPU, fixedSize, hourlyCost } from "./catalog.js";
import { median } from "./bench-store.js";
import { sizeOf, type Router } from "./router.js";
import { busyMs, maxCoreMs, taskUsd } from "./task.js";
import type { ProviderId, SandboxSpec } from "./types.js";

/**
 * Browser benchmark: what an agent that browses asks of a sandbox. One session, in one fresh sandbox of the
 * provider's stock image:
 *
 *  1. a working browser: start the sandbox, then install Node, Playwright and headless Chromium in it;
 *  2. launch the browser;
 *  3. open three real pages over the network, each until the network is quiet;
 *  4. work in a page: build a 4,000-row table, type a filter, sort it, and read the answer back;
 *  5. take a full-page screenshot;
 *  6. reload a real page five times, as an agent moving around a site does.
 *
 * The page work is checked against values computed here, the screenshot must be a real PNG and every page must
 * answer 200 with its title, so a session only counts when the browser really did the work. The real pages are
 * this project's own site, so the benchmark loads nobody else's servers.
 */
export const BROWSER_VERSION = "browser-v1";
export const BROWSER_PAGES = ["https://sandboxrouter.vercel.app/", "https://sandboxrouter.vercel.app/providers", "https://sandboxrouter.vercel.app/docs"] as const;
export const BROWSER_RELOADS = 5;
const PLAYWRIGHT = "1.65.1";
const DIR = "/tmp/sr-browser";
const ROWS = 4000;
const NODE_BASE = "https://nodejs.org/dist/v22.11.0/node-v22.11.0-linux";

/** The table the page builds, and what filtering it by "ab" and sorting by value must give. The same arithmetic runs in the page. */
export function browserFixture(rows = ROWS) {
  let s = 20261201;
  const next = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) >>> 8);
  const all: { id: number; name: string; value: number }[] = [];
  for (let id = 1; id <= rows; id++) {
    let name = "";
    for (let i = 0; i < 6; i++) name += "abcdefgh"[next() % 8];
    all.push({ id, name, value: next() % 100_000 });
  }
  const hits = all.filter((r) => r.name.includes("ab")).sort((a, b) => b.value - a.value || a.id - b.id);
  return { rows, matches: hits.length, topId: hits[0].id, topValue: hits[0].value };
}

/** The page the browser works in: it builds the table itself, and filters and sorts when asked. No network. */
const PAGE = `<!doctype html><meta charset="utf-8"><title>sr-browser</title>
<style>body{font:14px system-ui,sans-serif}td,th{padding:4px 10px;border-bottom:1px solid #ddd}</style>
<input id="q" placeholder="filter"><button id="sort">Sort by value</button><p id="count"></p>
<table><thead><tr><th>id</th><th>name</th><th>value</th></tr></thead><tbody id="rows"></tbody></table>
<script>
let s = 20261201; const next = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) >>> 8);
const all = []; for (let id = 1; id <= ${ROWS}; id++) { let name = ""; for (let i = 0; i < 6; i++) name += "abcdefgh"[next() % 8]; all.push({ id, name, value: next() % 100000 }); }
let shown = all;
const draw = () => { document.getElementById("rows").innerHTML = shown.map((r) => "<tr><td>" + r.id + "</td><td>" + r.name + "</td><td>" + r.value + "</td></tr>").join(""); document.getElementById("count").textContent = shown.length + " rows"; };
document.getElementById("q").addEventListener("input", (e) => { shown = all.filter((r) => r.name.includes(e.target.value)); draw(); });
document.getElementById("sort").addEventListener("click", () => { shown = [...shown].sort((a, b) => b.value - a.value || a.id - b.id); draw(); });
draw();
</script>`;

/** Runs in the sandbox, under Node with Playwright. Prints one line: SRBROWSER {json}. */
export const BROWSER_TASK = `import { chromium } from "playwright";
const ms = async (work) => { const t = performance.now(); const v = await work(); return [Math.max(1, Math.round(performance.now() - t)), v]; };
const PAGES = ${JSON.stringify(BROWSER_PAGES)};
const out = {};
const [launchMs, browser] = await ms(() => chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] }));
out.launchMs = launchMs;
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  out.pageMs = [];
  for (const url of PAGES) {
    const [t, res] = await ms(() => page.goto(url, { waitUntil: "networkidle", timeout: 60000 }));
    if (!res || res.status() !== 200) throw new Error("page " + url + " answered " + (res ? res.status() : "nothing"));
    if (!/sandboxRouter/i.test(await page.title())) throw new Error("page " + url + " has the wrong title");
    out.pageMs.push(t);
  }
  out.reloadMs = [];
  for (let i = 0; i < ${BROWSER_RELOADS}; i++) {
    const [t, res] = await ms(() => page.goto(PAGES[1], { waitUntil: "networkidle", timeout: 60000 }));
    if (!res || res.status() !== 200) throw new Error("reload answered " + (res ? res.status() : "nothing"));
    out.reloadMs.push(t);
  }
  const work = await context.newPage();
  const [workMs, answer] = await ms(async () => {
    await work.setContent(${JSON.stringify(PAGE)}, { waitUntil: "load" });
    await work.fill("#q", "ab");
    await work.click("#sort");
    return work.evaluate(() => ({ count: document.getElementById("count").textContent, top: [...document.querySelectorAll("#rows tr:first-child td")].map((td) => td.textContent) }));
  });
  out.workMs = workMs;
  out.answer = answer;
  const [shotMs, png] = await ms(() => work.screenshot({ fullPage: true, type: "png" }));
  out.screenshotMs = shotMs;
  out.screenshotBytes = png.length;
  out.png = png.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
} finally {
  await browser.close();
}
console.log("SRBROWSER " + JSON.stringify(out));
`;

const DNF_LIBS = "nss nspr atk at-spi2-atk at-spi2-core cups-libs libdrm libxkbcommon libXcomposite libXdamage libXfixes libXrandr libX11 libXext libxcb mesa-libgbm pango cairo alsa-lib dbus-libs expat";
const SMOKE = `import("playwright").then(async ({ chromium }) => { const b = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] }); const p = await b.newPage(); await p.setContent("<p>ok</p>"); await p.screenshot(); await b.close(); }).catch((e) => { console.error(String(e).slice(0, 2000)); process.exit(1); })`;

/**
 * Makes a working browser in a stock image: Node (fetched when the image has none recent enough), Playwright,
 * and headless Chromium with the system libraries it needs (installed with apt or dnf where the sandbox allows
 * it). It ends by starting the browser and drawing a page: a stock image where that fails has no working browser.
 */
export const BROWSER_SETUP = [
  "set -e",
  `mkdir -p ${DIR} && cd ${DIR}`,
  `export PLAYWRIGHT_BROWSERS_PATH=${DIR}/browsers npm_config_update_notifier=false DEBIAN_FRONTEND=noninteractive`,
  'case "$(uname -m)" in aarch64|arm64) A=arm64 ;; *) A=x64 ;; esac',
  `get() { if command -v curl > /dev/null; then curl -sSfL -o "$2" "$1"; elif command -v wget > /dev/null; then wget -q -O "$2" "$1"; else python3 -c "import shutil, sys, urllib.request; shutil.copyfileobj(urllib.request.urlopen(sys.argv[1]), open(sys.argv[2], 'wb'))" "$1" "$2"; fi; }`,
  // The same Node everywhere, so the installer and the task do not depend on what the image ships.
  `mkdir -p ${DIR}/node && get "${NODE_BASE}-$A.tar.gz" ${DIR}/node.tgz && tar xzf ${DIR}/node.tgz -C ${DIR}/node --strip-components=1 && rm ${DIR}/node.tgz`,
  `export PATH=${DIR}/node/bin:$PATH`,
  `echo '{"name":"sr-browser","private":true,"type":"module"}' > package.json`,
  `npm install --no-audit --no-fund --loglevel=error playwright@${PLAYWRIGHT} > /dev/null`,
  // With the system libraries where the sandbox lets us install them; without, where the image already has them.
  "npx playwright install --with-deps chromium-headless-shell > install.log 2>&1 || npx playwright install chromium-headless-shell >> install.log 2>&1",
  // Playwright installs libraries with apt only. On an image with dnf (Amazon Linux, Fedora) they come from there.
  `if command -v dnf > /dev/null && ! command -v apt-get > /dev/null; then S=""; [ "$(id -u)" = 0 ] || S="sudo -n"; $S dnf install -y -q ${DNF_LIBS} >> install.log 2>&1 || true; fi`,
  // The browser has to really start and draw a page here, or this image has no working browser.
  `node -e ${JSON.stringify(SMOKE)} >> install.log 2>&1`,
  "echo ready",
].join("\n");

const RUN = `cd ${DIR} && PATH=${DIR}/node/bin:$PATH PLAYWRIGHT_BROWSERS_PATH=${DIR}/browsers node task.mjs`;
const STAT = `grep '^cpu' /proc/stat 2> /dev/null | tr '\\n' ';'`;

/** One session's times, in ms. Create and setup are seen from the test machine; the browser's own steps are timed in the sandbox. */
export interface BrowserSession {
  createMs: number;
  /** Installing Node, Playwright and Chromium in the stock image. */
  setupMs: number;
  launchMs: number;
  /** First load of each real page, in order. */
  pageMs: number[];
  /** Each reload of a real page already visited. */
  reloadMs: number[];
  /** Building, filtering and sorting the table, and reading the answer back. */
  workMs: number;
  screenshotMs: number;
  screenshotBytes: number;
  /** The whole browser task as the test machine saw it: launch to close, with the round trip. */
  taskMs: number;
  cpuMs?: number;
  maxCoreMs?: number;
}

export interface BrowserSummary {
  /** Start plus setup: how long until a stock sandbox has a browser that works. Median. */
  readyMs?: number;
  launchMs?: number;
  /** Median first load across the real pages of every session. */
  pageMs?: number;
  reloadMs?: number;
  workMs?: number;
  screenshotMs?: number;
  /** The browser task alone. Median. */
  taskMs?: number;
}

/** Where a session stopped. Kept as counts, not messages: a result file holds no error text. */
export type BrowserFailure = "create" | "setup" | "browse";

export interface BrowserRow extends BrowserSummary {
  provider: string;
  size: { vcpu: number; memoryGb: number };
  sessions: BrowserSession[];
  failures: number;
  /** How many sessions stopped at each step. */
  failedAt?: Partial<Record<BrowserFailure, number>>;
  /** Published prices applied to one whole session (start, setup and task), median. */
  sessionUsd?: number;
  /** The browser task alone, in a sandbox that is already up with its browser installed. */
  taskUsd?: number;
  hourlyUsd?: number;
}

export interface BrowserReport {
  tool: "sandboxrouter-browser";
  version: string;
  task: string;
  date: string;
  label?: string;
  by?: string;
  spec: { vcpu: number; memoryGb: number };
  runs: number;
  pages: number;
  reloads: number;
  node: string;
  platform: string;
  rows: BrowserRow[];
}

export function browserSummary(sessions: BrowserSession[]): BrowserSummary {
  if (!sessions.length) return {};
  return {
    readyMs: median(sessions.map((s) => s.createMs + s.setupMs)),
    launchMs: median(sessions.map((s) => s.launchMs)),
    pageMs: median(sessions.flatMap((s) => s.pageMs)),
    reloadMs: median(sessions.flatMap((s) => s.reloadMs)),
    workMs: median(sessions.map((s) => s.workMs)),
    screenshotMs: median(sessions.map((s) => s.screenshotMs)),
    taskMs: median(sessions.map((s) => s.taskMs)),
  };
}

export interface BrowserOptions {
  router: Router;
  providers: ProviderId[];
  runs?: number;
  spec?: { vcpu: number; memoryGb: number };
  onProgress?: (message: string) => void;
}

class StepError extends Error {
  constructor(
    readonly step: BrowserFailure,
    message: string,
  ) {
    super(message);
  }
}

/** Providers side by side, each running its sessions one after another. */
export async function browser(opts: BrowserOptions): Promise<BrowserRow[]> {
  const runs = opts.runs ?? 3;
  const asked = opts.spec ?? { vcpu: DEFAULT_VCPU, memoryGb: DEFAULT_MEMORY_GB };
  const fixture = browserFixture();
  const round = (t: number) => Math.max(1, Math.round(performance.now() - t));

  const session = async (provider: ProviderId, spec: SandboxSpec): Promise<BrowserSession> => {
    let box: Awaited<ReturnType<Router["create"]>> | undefined;
    try {
      const t0 = performance.now();
      try {
        box = await opts.router.create(spec, { provider, fallback: false, deadlineSeconds: 180 });
      } catch (e) {
        throw new StepError("create", (e as Error).message);
      }
      const live = box;
      const createMs = round(t0);
      const before = (await live.exec(STAT).catch(() => ({ stdout: "" }))).stdout;
      const t1 = performance.now();
      const setup = await live.exec(BROWSER_SETUP, { timeoutSeconds: 600 }).catch((e) => {
        throw new StepError("setup", (e as Error).message);
      });
      if (setup.exitCode !== 0 || !setup.stdout.includes("ready")) throw new StepError("setup", `setup exited ${setup.exitCode}: ${(setup.stderr || setup.stdout).slice(-200)}`);
      const setupMs = round(t1);
      try {
        await live.writeFile(`${DIR}/task.mjs`, BROWSER_TASK);
        const t2 = performance.now();
        const r = await live.exec(RUN, { timeoutSeconds: 300 });
        const taskMs = round(t2);
        const line = r.stdout.split("\n").find((l) => l.startsWith("SRBROWSER "));
        if (r.exitCode !== 0 || !line) throw new Error(`the browser task exited ${r.exitCode}: ${(r.stderr || r.stdout).slice(-300)}`);
        const o = JSON.parse(line.slice(10)) as { launchMs: number; pageMs: number[]; reloadMs: number[]; workMs: number; screenshotMs: number; screenshotBytes: number; png: boolean; answer: { count: string; top: string[] } };
        if (o.answer.count !== `${fixture.matches} rows` || Number(o.answer.top[0]) !== fixture.topId || Number(o.answer.top[2]) !== fixture.topValue) throw new Error("the page returned the wrong answer");
        if (!o.png || !(o.screenshotBytes > 20_000)) throw new Error("the screenshot is not a real PNG");
        if (o.pageMs.length !== BROWSER_PAGES.length || o.reloadMs.length !== BROWSER_RELOADS) throw new Error("not every page was loaded");
        const after = (await live.exec(STAT).catch(() => ({ stdout: "" }))).stdout;
        const total = setupMs + taskMs;
        const cpu = busyMs(before, after);
        const plausible = cpu !== undefined && cpu <= (spec.vcpu ?? DEFAULT_VCPU) * total * 1.1;
        const core = plausible ? maxCoreMs(before, after) : undefined;
        return {
          createMs, setupMs, launchMs: o.launchMs, pageMs: o.pageMs, reloadMs: o.reloadMs, workMs: o.workMs, screenshotMs: o.screenshotMs, screenshotBytes: o.screenshotBytes, taskMs,
          ...(plausible ? { cpuMs: cpu } : {}),
          ...(core !== undefined ? { maxCoreMs: core } : {}),
        };
      } catch (e) {
        throw e instanceof StepError ? e : new StepError("browse", (e as Error).message);
      }
    } finally {
      await box?.kill().catch(() => {});
    }
  };

  return Promise.all(
    opts.providers.map(async (provider): Promise<BrowserRow> => {
      // A browser keeps cores busy: priced and reserved as full use.
      const spec: SandboxSpec = { ...asked, ...fixedSize(provider, asked), timeoutMinutes: 20 };
      const size = sizeOf(provider, spec);
      const done: BrowserSession[] = [];
      const failedAt: Partial<Record<BrowserFailure, number>> = {};
      for (let i = 0; i < runs; i++) {
        try {
          const s = await session(provider, spec);
          done.push(s);
          opts.onProgress?.(`${provider} session ${i + 1}/${runs}: browser ready in ${s.createMs + s.setupMs} ms, launch ${s.launchMs} ms, pages ${s.pageMs.join("/")} ms, work ${s.workMs} ms, screenshot ${s.screenshotMs} ms`);
        } catch (e) {
          const step = e instanceof StepError ? e.step : "browse";
          failedAt[step] = (failedAt[step] ?? 0) + 1;
          opts.onProgress?.(`${provider} session ${i + 1}/${runs} failed at ${step}: ${(e as Error).message.replace(/\s+/g, " ").slice(0, 300)}`);
          // A stock image that cannot get a browser will not get one on the next try either.
          if (step === "setup" && !done.length) {
            failedAt.setup = runs - i;
            break;
          }
        }
      }
      const failures = Object.values(failedAt).reduce((a, b) => a + (b ?? 0), 0);
      let hourlyUsd: number | undefined;
      let sessionUsd: number | undefined;
      let workUsd: number | undefined;
      try {
        hourlyUsd = hourlyCost(provider, { ...spec, cpuUtilization: 1 });
        const ratio = BILLED_VS_LIST[provider]?.ratio ?? 1;
        const whole = done.map((s) => Math.round(taskUsd(provider, size, s.createMs, s.setupMs + s.taskMs, s.cpuMs, ratio, false, s.maxCoreMs) * 1e9));
        // The task alone has no CPU reading of its own: priced with every core busy.
        const alone = done.map((s) => Math.round(taskUsd(provider, size, 0, s.taskMs, undefined, ratio, true) * 1e9));
        if (whole.length) sessionUsd = median(whole)! / 1e9;
        if (alone.length) workUsd = median(alone)! / 1e9;
      } catch {
        /* no price: the row still stands */
      }
      return {
        provider, size, sessions: done, ...browserSummary(done), failures,
        ...(failures ? { failedAt } : {}),
        ...(sessionUsd !== undefined ? { sessionUsd } : {}),
        ...(workUsd !== undefined ? { taskUsd: workUsd } : {}),
        ...(hourlyUsd !== undefined ? { hourlyUsd } : {}),
      };
    }),
  );
}

export function loadBrowserReports(dir: string): BrowserReport[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out: BrowserReport[] = [];
  for (const f of files.sort()) {
    try {
      const r = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (r?.tool === "sandboxrouter-browser" && Array.isArray(r.rows)) out.push(r);
    } catch {
      /* skip unreadable files */
    }
  }
  return out;
}

const KNOWN = new Set<string>(CATALOG.map((c) => c.id));

function latestRows(reports: BrowserReport[]) {
  const latest = new Map<string, { row: BrowserRow; rep: BrowserReport }>();
  for (const rep of reports) {
    if (rep.task !== BROWSER_VERSION) continue;
    for (const row of rep.rows) {
      if (!KNOWN.has(row.provider) || !benchmarksPublishable(row.provider as ProviderId)) continue;
      const seen = latest.get(row.provider);
      if (!seen || rep.date > seen.rep.date) latest.set(row.provider, { row, rep });
    }
  }
  return [...latest.values()];
}

/**
 * For the website: each provider's newest report of the current task. A provider is listed when every session
 * finished and checked out, fastest browser task first. `noBrowser` names the providers whose stock image
 * could not be given a browser at all (every session stopped at setup): a fact about the image, not a failure.
 */
export function browserTable(reports: BrowserReport[]) {
  const latest = latestRows(reports);
  const name = (id: string) => CATALOG.find((c) => c.id === id)!.name;
  const rows = latest
    .filter(({ row, rep }) => row.failures === 0 && row.sessions.length === rep.runs && row.taskMs !== undefined)
    .map(({ row, rep }) => ({
      provider: row.provider,
      name: name(row.provider),
      size: row.size,
      readyMs: row.readyMs!,
      launchMs: row.launchMs!,
      pageMs: row.pageMs!,
      reloadMs: row.reloadMs!,
      workMs: row.workMs!,
      screenshotMs: row.screenshotMs!,
      taskMs: row.taskMs!,
      ...(row.sessionUsd !== undefined ? { sessionUsd: row.sessionUsd } : {}),
      ...(row.taskUsd !== undefined ? { taskUsd: row.taskUsd } : {}),
      sessions: row.sessions.length,
      measuredAt: rep.date.slice(0, 10),
    }))
    .sort((a, b) => a.taskMs - b.taskMs || a.provider.localeCompare(b.provider));
  const noBrowser = latest
    .filter(({ row, rep }) => !row.sessions.length && (row.failedAt?.setup ?? 0) === rep.runs)
    .map(({ row }) => ({ provider: row.provider, name: name(row.provider) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { rows, noBrowser };
}

/** For recommend(): the browser task as a job. Time is start, setup and task; cost is the whole session. */
export function browserJobs(reports: BrowserReport[]) {
  const out: Record<string, {
    name: string; size: { vcpu: number; memoryGb: number }; createMs: number; taskMs: number; taskUsd: number; reusedUsd: number;
    successRate: number; runs: number; ok: number; minimumSeconds?: number; perSandboxUsd?: number; measuredAt: string;
  }> = {};
  for (const { row, rep } of latestRows(reports).sort((a, b) => a.row.provider.localeCompare(b.row.provider))) {
    if (!row.sessions.length || row.sessionUsd === undefined || row.taskUsd === undefined) continue;
    const rules = billingRules(row.provider as ProviderId);
    out[row.provider] = {
      name: CATALOG.find((c) => c.id === row.provider)!.name,
      size: row.size,
      createMs: median(row.sessions.map((s) => s.createMs))!,
      taskMs: median(row.sessions.map((s) => s.setupMs + s.taskMs))!,
      taskUsd: row.sessionUsd,
      reusedUsd: row.taskUsd,
      successRate: row.sessions.length / rep.runs,
      runs: rep.runs,
      ok: row.sessions.length,
      ...(rules.minSeconds > 1 ? { minimumSeconds: rules.minSeconds } : {}),
      ...(rules.perSandboxUsd ? { perSandboxUsd: rules.perSandboxUsd } : {}),
      measuredAt: rep.date,
    };
  }
  return out;
}
