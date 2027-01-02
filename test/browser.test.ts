import { describe, expect, it } from "vitest";
import { browser, browserFixture, browserJobs, browserSummary, browserTable, BROWSER_PAGES, BROWSER_RELOADS, BROWSER_SETUP, BROWSER_TASK, BROWSER_VERSION, type BrowserReport, type BrowserRow, type BrowserSession } from "../src/browser.js";
import { validateResult } from "../src/results.js";
import { Router } from "../src/router.js";
import { FakeProvider } from "./fake.js";

const fixture = browserFixture();
/** What the task prints when the browser did everything right. */
const goodLine = (over: Record<string, unknown> = {}) =>
  `SRBROWSER ${JSON.stringify({
    launchMs: 150,
    pageMs: [3000, 1000, 800],
    reloadMs: [700, 710, 720, 730, 740],
    workMs: 250,
    screenshotMs: 400,
    screenshotBytes: 250_000,
    png: true,
    answer: { count: `${fixture.matches} rows`, top: [String(fixture.topId), "abcdef", String(fixture.topValue)] },
    ...over,
  })}\n`;

/** A provider whose sandboxes answer the setup and the task the way `reply` says. */
function provider(id: "modal" | "maritime" | "vercel", reply: { setup?: { exitCode: number; stdout: string }; task?: string | (() => string) } = {}) {
  const p = new FakeProvider(id);
  const create = p.create.bind(p);
  p.create = async (spec) => {
    const box = await create(spec);
    box.exec = async (cmd) => {
      if (cmd.includes("node task.mjs")) {
        const out = typeof reply.task === "function" ? reply.task() : (reply.task ?? goodLine());
        return { exitCode: out.includes("SRBROWSER") ? 0 : 1, stdout: out, stderr: "", durationMs: 1 };
      }
      if (cmd.includes("playwright install")) return { ...(reply.setup ?? { exitCode: 0, stdout: "ready\n" }), stderr: "", durationMs: 1 };
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
    };
    return box;
  };
  return p;
}

describe("the browser task", () => {
  it("has an answer that is computed, not copied", () => {
    expect(fixture.rows).toBe(4000);
    expect(fixture.matches).toBeGreaterThan(100);
    expect(fixture.matches).toBeLessThan(4000);
    expect(browserFixture(100)).not.toEqual(browserFixture(200));
  });

  it("loads only this project's own pages, and checks the browser really started", () => {
    for (const url of BROWSER_PAGES) expect(new URL(url).hostname).toBe("sandboxrouter.vercel.app");
    expect(BROWSER_TASK).toContain("SRBROWSER");
    expect(BROWSER_SETUP).toContain("playwright install");
    expect(BROWSER_SETUP).toContain("setContent");
  });
});

describe("browser()", () => {
  it("records each session's steps and summarises them", async () => {
    const [row] = await browser({ router: new Router({ providers: [provider("modal")], ledger: false }), providers: ["modal"], runs: 3 });
    expect(row.failures).toBe(0);
    expect(row.failedAt).toBeUndefined();
    expect(row.sessions).toHaveLength(3);
    expect(row.sessions[0]).toMatchObject({ launchMs: 150, pageMs: [3000, 1000, 800], workMs: 250, screenshotMs: 400, screenshotBytes: 250_000 });
    expect(row.sessions[0].reloadMs).toHaveLength(BROWSER_RELOADS);
    expect(row).toMatchObject({ launchMs: 150, pageMs: 1000, reloadMs: 720, workMs: 250, screenshotMs: 400 });
    expect(row.taskUsd).toBeGreaterThan(0);
    expect(row.sessionUsd).toBeGreaterThanOrEqual(row.taskUsd!);
  });

  it("does not count a session whose page gave the wrong answer, a fake screenshot or too few pages", async () => {
    const cases = [
      goodLine({ answer: { count: "1 rows", top: ["1", "x", "2"] } }),
      goodLine({ png: false }),
      goodLine({ screenshotBytes: 300 }),
      goodLine({ pageMs: [3000] }),
      "the browser crashed\n",
    ];
    for (const task of cases) {
      const [row] = await browser({ router: new Router({ providers: [provider("modal", { task })], ledger: false }), providers: ["modal"], runs: 1 });
      expect(row.sessions).toHaveLength(0);
      expect(row.failedAt).toEqual({ browse: 1 });
    }
  });

  it("stops after the first session when the stock image cannot be given a browser, and says where it stopped", async () => {
    const p = provider("maritime", { setup: { exitCode: 1, stdout: "" } });
    const [row] = await browser({ router: new Router({ providers: [p], ledger: false }), providers: ["maritime"], runs: 3 });
    expect(row.sessions).toHaveLength(0);
    expect(row.failures).toBe(3);
    expect(row.failedAt).toEqual({ setup: 3 });
    expect(p.created).toHaveLength(1);
    expect([...p.live.values()].every((b) => b.killed)).toBe(true);
  });

  it("counts a sandbox that never started as stopped at create", async () => {
    const [row] = await browser({ router: new Router({ providers: [new FakeProvider("vercel", { fail: "no capacity" })], ledger: false }), providers: ["vercel"], runs: 2 });
    expect(row.failedAt).toEqual({ create: 2 });
  });
});

const session = (over: Partial<BrowserSession> = {}): BrowserSession => ({
  createMs: 1000, setupMs: 25_000, launchMs: 150, pageMs: [3000, 1000, 800], reloadMs: [700, 710, 720, 730, 740], workMs: 250, screenshotMs: 400, screenshotBytes: 250_000, taskMs: 12_000, ...over,
});
const row = (provider: string, sessions: BrowserSession[], over: Partial<BrowserRow> = {}): BrowserRow => ({
  provider, size: { vcpu: 2, memoryGb: 4 }, sessions, ...browserSummary(sessions), failures: 0, sessionUsd: 0.002, taskUsd: 0.0007, hourlyUsd: 0.2, ...over,
});
const report = (rows: BrowserRow[], over: Partial<BrowserReport> = {}): BrowserReport => ({
  tool: "sandboxrouter-browser", version: "0.19.0", task: BROWSER_VERSION, date: "2026-12-01T12:00:00.000Z", label: "test", spec: { vcpu: 2, memoryGb: 4 }, runs: 3,
  pages: BROWSER_PAGES.length, reloads: BROWSER_RELOADS, node: "v22", platform: "linux-x64", rows, ...over,
});

describe("browserTable", () => {
  const three = [session(), session({ taskMs: 14_000 }), session({ taskMs: 10_000 })];

  it("lists providers whose every session finished, fastest task first, and names the stock images with no browser", () => {
    const t = browserTable([
      report([
        row("modal", three),
        row("maritime", three.map((s) => ({ ...s, taskMs: s.taskMs - 5000 }))),
        row("vercel", three.slice(0, 2), { failures: 1, failedAt: { browse: 1 } }),
        row("agent37", [], { failures: 3, failedAt: { setup: 3 }, sessionUsd: undefined, taskUsd: undefined }),
        row("nobody", three),
      ]),
    ]);
    expect(t.rows.map((r) => r.provider)).toEqual(["maritime", "modal"]);
    expect(t.rows[1]).toMatchObject({ name: "Modal", taskMs: 12_000, readyMs: 26_000, pageMs: 1000, sessions: 3, measuredAt: "2026-12-01" });
    expect(t.noBrowser).toEqual([{ provider: "agent37", name: "Agent37" }]);
  });

  it("uses each provider's newest report of the current task only", () => {
    const old = report([row("modal", three.map((s) => ({ ...s, taskMs: 99_000 })))], { date: "2026-11-01T00:00:00.000Z" });
    const other = report([row("modal", three.map((s) => ({ ...s, taskMs: 1 })))], { task: "browser-v0", date: "2026-12-05T00:00:00.000Z" });
    expect(browserTable([old, report([row("modal", three)]), other]).rows[0].taskMs).toBe(12_000);
  });

  it("gives recommend() the whole session as the job", () => {
    const jobs = browserJobs([report([row("modal", three), row("agent37", [], { failures: 3, failedAt: { setup: 3 }, sessionUsd: undefined, taskUsd: undefined })])]);
    expect(Object.keys(jobs)).toEqual(["modal"]);
    expect(jobs.modal).toMatchObject({ createMs: 1000, taskMs: 37_000, taskUsd: 0.002, reusedUsd: 0.0007, runs: 3, ok: 3, successRate: 1 });
  });
});

describe("a browser report in results/", () => {
  const good = () => report([row("modal", [session(), session(), session()])]);
  const problems = (r: unknown) => validateResult(JSON.parse(JSON.stringify(r)), Date.parse("2026-12-02T00:00:00Z"));

  it("passes when the summary matches the sessions", () => {
    expect(problems(good())).toEqual([]);
  });

  it("is refused when numbers were edited, steps are missing or errors are attached", () => {
    const edited = good();
    edited.rows[0].taskMs = 1;
    expect(problems(edited).join(" ")).toMatch(/taskMs does not match/);
    const short = good();
    short.rows[0].sessions[0].pageMs = [1000];
    expect(problems(short).join(" ")).toMatch(/every session must list/);
    const few = good();
    few.runs = 2;
    expect(problems(few).join(" ")).toMatch(/at least 3/);
    const miscounted = report([row("modal", [session(), session()], { failures: 1, failedAt: { setup: 2 } })]);
    expect(problems(miscounted).join(" ")).toMatch(/failedAt must count/);
    expect(problems({ ...good(), rows: [{ ...good().rows[0], error: "boom" }] }).join(" ")).toMatch(/errors must not be shared/);
  });
});
