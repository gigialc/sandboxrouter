import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CATALOG, fittingSpec, hourlyCost, unfit } from "../src/catalog.js";
import { EXEC_GRACE_S, Router, parseId } from "../src/router.js";
import { PUBLISHED } from "../src/published.js";
import { RouterError, type ProviderProcess } from "../src/types.js";
import { ALL, FakeProvider } from "./fake.js";

const fakes = (over: Partial<Record<string, ConstructorParameters<typeof FakeProvider>[1]>> = {}) =>
  ALL.map((id) => new FakeProvider(id, over[id]));

describe("routing", () => {
  it("by default goes cheapest first, ties broken alphabetically, whether or not providers are tested", async () => {
    const r = new Router({ failing: [], providers: fakes(), verified: ["vercel"] });
    // vercel being tested doesn't move it up
    expect(r.plan().map((c) => c.provider)).toEqual(["maritime", "daytona", "e2b", "modal", "vercel"]);
    // with no measured bills or speeds, the default is the plain list-price order
    expect(r.plan({}, { strategy: "default" })).toEqual(r.plan({}, { strategy: "balanced" }));
    expect(r.plan().map((c) => c.provider)).toEqual(r.plan({}, { strategy: "cheapest" }).map((c) => c.provider));
    const sbx = await r.create();
    expect(sbx.provider).toBe("maritime");
    expect(sbx.id).toBe("maritime:maritime-1");
  });

  it("strategy verified puts tested providers first, then cheapest within each group", () => {
    // modal and vercel are pricier than maritime; mark only them verified and they go first.
    const r = new Router({ failing: [], providers: fakes(), verified: ["vercel", "modal"] });
    expect(r.plan({}, { strategy: "verified" }).map((c) => [c.provider, c.verified])).toEqual([
      ["modal", true],
      ["vercel", true],
      ["maritime", false],
      ["daytona", false],
      ["e2b", false],
    ]);
    // "cheapest" ignores verification.
    expect(r.plan({}, { strategy: "cheapest" }).map((c) => c.provider)).toEqual(["maritime", "daytona", "e2b", "modal", "vercel"]);
    // An explicit list keeps the caller's order.
    expect(r.plan({}, { provider: ["e2b", "modal"] }).map((c) => c.provider)).toEqual(["e2b", "modal"]);
  });

  it("uses the release's verified list by default", async () => {
    const { VERIFIED } = await import("../src/verified.js");
    const r = new Router({ failing: [], providers: fakes() });
    for (const c of r.plan()) expect(c.verified).toBe(c.provider in VERIFIED);
  });

  it("falls back from a verified provider to an unverified one", async () => {
    const r = new Router({ failing: [], providers: fakes({ modal: { fail: "busy", failStatus: 503 } }), verified: ["modal"] });
    const sbx = await r.create({}, { strategy: "verified" });
    expect(sbx.attempts.map((a) => a.provider)).toEqual(["modal", "maritime"]);
    await sbx.kill();
  });

  it("tries providers whose last check failed last, still as a fallback", async () => {
    const r = new Router({ providers: fakes({ daytona: { fail: "down", failStatus: 503 }, e2b: { fail: "down", failStatus: 503 }, modal: { fail: "down", failStatus: 503 }, vercel: { fail: "down", failStatus: 503 } }), failing: ["maritime"] });
    const plan = r.plan();
    expect(plan.map((c) => [c.provider, c.failing])).toEqual([
      ["daytona", false],
      ["e2b", false],
      ["modal", false],
      ["vercel", false],
      ["maritime", true],
    ]);
    const sbx = await r.create();
    expect(sbx.provider).toBe("maritime");
  });

  it("ranks by what providers really billed, and the sandbox carries both that and the list price", async () => {
    // maritime billing 6x its list price makes it pricier than daytona and e2b
    const r = new Router({ failing: [], providers: fakes(), billedVsList: { maritime: 6 } });
    const plan = r.plan();
    expect(plan.map((c) => c.provider)).toEqual(["daytona", "e2b", "maritime", "modal", "vercel"]);
    const m = plan.find((c) => c.provider === "maritime")!;
    expect(m.estimatedHourlyUsd).toBeCloseTo(m.listHourlyUsd * 6, 3);
    expect(m.billedVsList).toBe(6);
    expect(plan.find((c) => c.provider === "daytona")!.billedVsList).toBeUndefined();
    const sbx = await r.create({}, { provider: "maritime" });
    expect(sbx).toMatchObject({ estimatedHourlyUsd: m.estimatedHourlyUsd, listHourlyUsd: m.listHourlyUsd, size: m.size });
  });

  it("says what size each provider gives: its fixed image, or what was asked for", () => {
    const r = new Router({ failing: [], providers: fakes() });
    const size = (spec = {}) => Object.fromEntries(r.plan(spec).map((c) => [c.provider, c.size]));
    expect(size()).toMatchObject({ e2b: { vcpu: 2, memoryGb: 0.5 }, maritime: { vcpu: 2, memoryGb: 4 } });
    expect(size({ vcpu: 4, memoryGb: 8 }).maritime).toEqual({ vcpu: 4, memoryGb: 8 });
  });

  it("refuses specs and route options that aren't valid, before trying anything", async () => {
    const r = new Router({ failing: [], providers: fakes() });
    for (const [spec, route] of [
      [{ vcpu: "x" }, {}],
      [{ vcpu: -2 }, {}],
      [{ memoryGb: Number.NaN }, {}],
      [{ timeoutMinutes: 0 }, {}],
      [{ env: { A: 1 } }, {}],
      [{}, { strategy: "quickest" }],
      [{}, { fallback: "sometimes" }],
      [{}, { createTimeoutSeconds: -1 }],
      [{}, { provider: ["nope"] }],
    ] as const) {
      expect(() => r.plan(spec as never, route as never)).toThrow(expect.objectContaining({ code: "bad_request" }));
      await expect(r.create(spec as never, route as never)).rejects.toMatchObject({ code: "bad_request" });
    }
  });

  it("gives up when the whole create runs out of deadlineSeconds", async () => {
    const r = new Router({ failing: [], providers: fakes({ maritime: { createMs: 400 }, daytona: { createMs: 400 } }), ledger: false });
    const err = await r.create({}, { provider: ["maritime", "daytona", "e2b"], createTimeoutSeconds: 0.25, deadlineSeconds: 0.3 }).catch((e) => e);
    expect(err).toMatchObject({ code: "timeout" });
    expect(err.attempts.map((a: { provider: string }) => a.provider)).toEqual(["maritime", "daytona"]);
  });

  it("with fallback false, a pinned list never runs on a provider other than the first", async () => {
    const r = new Router({ failing: [], providers: fakes({ e2b: { configured: false } }) });
    await expect(r.create({}, { provider: ["e2b", "daytona"], fallback: false })).rejects.toMatchObject({ code: "no_provider", message: expect.stringMatching(/^e2b can't take this sandbox: not configured/) });
  });

  it("uses the release's measured bills by default", async () => {
    const { BILLED_VS_LIST } = await import("../src/billing.js");
    const r = new Router({ failing: [], providers: ALL.map((id) => new FakeProvider(id)) });
    for (const c of r.plan()) expect(c.estimatedHourlyUsd).toBeCloseTo(c.listHourlyUsd * (BILLED_VS_LIST[c.provider]?.ratio ?? 1), 3);
  });

  it("breaks near-ties on price by speed, from the bench file", () => {
    const dir = mkdtempSync(join(tmpdir(), "sbr-bench-"));
    const benchFile = join(dir, "bench.json");
    // e2b billed at 0.643 x list ($0.070) is within 10% of daytona ($0.0666): a tie, and the faster one goes first
    writeFileSync(benchFile, JSON.stringify({ e2b: { createMs: [300, 310, 320], execMs: [], failures: 0, at: "x" }, daytona: { createMs: [900], execMs: [], failures: 0, at: "x" } }));
    const r = new Router({ failing: [], providers: fakes(), benchFile, billedVsList: { e2b: 0.643 }, published: false });
    expect(r.plan().map((c) => c.provider)).toEqual(["maritime", "e2b", "daytona", "modal", "vercel"]);
    // a big price gap isn't a tie: a much faster but pricier provider stays behind
    writeFileSync(benchFile, JSON.stringify({ vercel: { createMs: [10], execMs: [], failures: 0, at: "x" } }));
    expect(r.plan().map((c) => c.provider)).toEqual(["maritime", "daytona", "e2b", "modal", "vercel"]);
  });

  it("falls back to the published start times when nothing else timed a provider", () => {
    const benchFile = join(mkdtempSync(join(tmpdir(), "sbr-bench-")), "none.json");
    const plan = new Router({ failing: [], providers: fakes(), benchFile }).plan();
    for (const c of plan) expect(c.medianCreateMs).toBe(PUBLISHED.start[c.provider]?.medianCreateMs);
    expect(plan.some((c) => c.medianCreateMs !== undefined)).toBe(true);
    // Your own bench file wins over the published numbers.
    writeFileSync(benchFile, JSON.stringify({ e2b: { createMs: [5], execMs: [], failures: 0, at: "x" } }));
    expect(new Router({ failing: [], providers: fakes(), benchFile }).plan().find((c) => c.provider === "e2b")!.medianCreateMs).toBe(5);
    // And published: false turns them off.
    rmSync(benchFile);
    expect(new Router({ failing: [], providers: fakes(), benchFile, published: false }).plan().every((c) => c.medianCreateMs === undefined)).toBe(true);
  });

  it("learns speed from its own creates, which beat the bench file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sbr-bench-"));
    const benchFile = join(dir, "bench.json");
    writeFileSync(benchFile, JSON.stringify({ daytona: { createMs: [100], execMs: [], failures: 0, at: "x" }, e2b: { createMs: [900], execMs: [], failures: 0, at: "x" } }));
    // e2b billed at 0.643 x list is within 10% of daytona on price, so speed decides between them
    const r = new Router({ failing: [], providers: fakes({ daytona: { createMs: 120 } }), benchFile, billedVsList: { e2b: 0.643 } });
    expect(r.plan()[1].provider).toBe("daytona");
    for (let i = 0; i < 3; i++) await (await r.create({}, { provider: ["daytona"] })).kill();
    for (let i = 0; i < 3; i++) await (await r.create({}, { provider: ["e2b"] })).kill();
    // this router saw e2b start in ~0 ms and daytona in ~120 ms
    expect(r.plan().map((c) => c.provider).slice(1, 3)).toEqual(["e2b", "daytona"]);
    expect(r.plan({}, { strategy: "fastest" })[0].provider).not.toBe("daytona");
  });

  it("with requireVerified, skips providers that haven't passed the check", async () => {
    const r = new Router({ failing: [], providers: fakes(), verified: ["modal", "vercel"], requireVerified: true });
    const plan = r.plan();
    expect(plan.filter((c) => !c.skip).map((c) => c.provider)).toEqual(["modal", "vercel"]);
    expect(plan.find((c) => c.provider === "maritime")!.skip).toMatch(/^not tested/);
    expect((await r.create()).provider).toBe("modal");
    await expect(r.create({}, { provider: "maritime" })).rejects.toThrow(/not tested/);
  });

  it("re-ranks when the size changes the price order", () => {
    // Vercel fixes memory at 2 GB/vCPU, Morph bills whole MCUs: ordering follows each shape's real price
    // published: false keeps this to price alone: near-ties are otherwise broken by published start times.
    const r = new Router({ failing: [], providers: fakes(), verified: [], published: false });
    for (const spec of [{ vcpu: 1, memoryGb: 2 }, { vcpu: 8, memoryGb: 16 }, { vcpu: 2, memoryGb: 8 }]) {
      const prices = r.plan(spec).map((c) => c.estimatedHourlyUsd);
      expect(prices).toEqual([...prices].sort((a, b) => a - b));
    }
  });

  it("skips providers without credentials", async () => {
    // Price order only (verified: []), so the result doesn't depend on the shipped check results.
    const r = new Router({ failing: [], providers: fakes({ maritime: { configured: false } }), verified: [] });
    expect(r.plan()[0]).toMatchObject({ provider: "maritime", skip: "not configured" });
    // daytona and e2b are next by price; their default images are smaller than 2 vCPU / 4 GB, so
    // they only take a create that names no size
    expect((await r.create({ vcpu: 2, memoryGb: 4 })).provider).toBe("modal");
    expect((await r.create()).provider).toBe("daytona");
  });

  it("a create that names no size can use a provider with a fixed default image", async () => {
    const r = new Router({ failing: [], providers: ALL.filter((id) => id === "e2b").map((id) => new FakeProvider(id)), ledger: false });
    expect((await r.create()).provider).toBe("e2b");
    expect((await r.create({ vcpu: 2 })).provider).toBe("e2b");
    const err = await r.create({ vcpu: 2, memoryGb: 4 }).catch((e) => e);
    expect(err.message).toMatch(/^none of the providers you have keys for can take this sandbox: e2b \(default image is 2 vCPU \/ 0\.5 GB/);
    expect(err.message).toMatch(/leave out vcpu and memoryGb/);
  });

  it("falls back down the list and records every attempt", async () => {
    const r = new Router({ failing: [], providers: fakes({ maritime: { fail: "429 concurrency_limit" }, modal: { fail: "503" } }), verified: [] });
    const sbx = await r.create({ vcpu: 2, memoryGb: 4 });
    expect(sbx.provider).toBe("vercel");
    expect(sbx.attempts.map((a) => [a.provider, a.ok])).toEqual([
      ["maritime", false],
      ["modal", false],
      ["vercel", true],
    ]);
    expect(sbx.attempts[0].error).toContain("429");
  });

  it("does not fall back when fallback is false", async () => {
    const r = new Router({ failing: [], providers: fakes({ maritime: { fail: "boom" } }) });
    await expect(r.create({}, { fallback: false })).rejects.toThrow(/all providers failed: maritime: boom/);
  });

  it("throws RouterError with attempts when everything fails", async () => {
    const r = new Router({ failing: [], providers: ALL.map((id) => new FakeProvider(id, { fail: `${id} down` })), verified: [] });
    const err = await r.create().catch((e) => e);
    expect(err).toBeInstanceOf(RouterError);
    expect(err.attempts.map((a: { provider: string }) => a.provider)).toEqual(["maritime", "daytona", "e2b", "modal", "vercel"]);
    // with a size bigger than their default images, daytona and e2b aren't tried
    const sized = await r.create({ vcpu: 2, memoryGb: 4 }).catch((e) => e);
    expect(sized.attempts.map((a: { provider: string }) => a.provider)).toEqual(["maritime", "modal", "vercel"]);
  });

  it("cheapest sorts by estimated hourly price", () => {
    const r = new Router({ failing: [], providers: fakes() });
    const plan = r.plan({ vcpu: 4, memoryGb: 8 }, { strategy: "cheapest" });
    const prices = plan.map((c) => c.estimatedHourlyUsd);
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
    expect(plan[0].provider).toBe("maritime");
  });

  it("routes GPU work only to GPU-capable adapters", async () => {
    const r = new Router({ failing: [], providers: fakes() });
    const plan = r.plan({ gpu: "A10G" });
    expect(plan.filter((c) => !c.skip).map((c) => c.provider)).toEqual(["modal"]);
    expect((await r.create({ gpu: "A10G" })).provider).toBe("modal");
  });

  it("once an image is named, routes only among the providers given one, and never falls back to a default image", async () => {
    const r = new Router({ failing: [], providers: fakes({ modal: { fail: "busy", failStatus: 503 } }), ledger: false });
    const spec = { image: { modal: "registry.example/app:1", daytona: "registry.example/app:1" } };
    const plan = r.plan(spec, { strategy: "cheapest" });
    expect(plan.filter((c) => !c.skip).map((c) => c.provider).sort()).toEqual(["daytona", "modal"]);
    expect(plan.find((c) => c.provider === "maritime")?.skip).toBe("no image given for maritime (image names modal, daytona)");
    // Modal is down: the work goes to Daytona, the other provider with the image, and nowhere else.
    expect((await r.create(spec, { provider: ["modal", "daytona", "maritime"] })).provider).toBe("daytona");
    const only = new Router({ failing: [], providers: fakes({ modal: { fail: "busy", failStatus: 503 } }), ledger: false });
    await expect(only.create({ image: { modal: "registry.example/app:1" } })).rejects.toThrow(/modal/);
    // An empty entry names nothing, and without images every provider is in play as before.
    expect(r.plan({ image: { modal: "" } }).find((c) => c.provider === "maritime")?.skip).toBeUndefined();
    await expect(r.create(spec, { provider: "maritime", fallback: false })).rejects.toThrow(/no image given for maritime/);
  });

  it("honors required capabilities and size limits", () => {
    const r = new Router({ failing: [], providers: fakes() });
    expect(r.plan({}, { require: ["custom-image"] }).find((c) => c.provider === "vercel")?.skip).toBe("no custom-image support");
    const big = r.plan({ vcpu: 32, memoryGb: 128 });
    expect(big.find((c) => c.provider === "maritime")?.skip).toMatch(/max 16 vCPU/);
    expect(big.find((c) => c.provider === "modal")?.skip).toBeUndefined();
  });

  it("uses an explicit provider list in the given order", async () => {
    const r = new Router({ failing: [], providers: fakes({ vercel: { fail: "nope" } }) });
    const sbx = await r.create({}, { provider: ["vercel", "modal"] });
    expect(sbx.provider).toBe("modal");
  });

  it("refuses an unknown provider id as a bad request", async () => {
    const r = new Router({ failing: [], providers: fakes() });
    expect(() => r.plan({}, { provider: ["nope" as never, "modal"] })).toThrow(/unknown provider: "nope"/);
    const err = await r.create({}, { provider: "nope" as never }).catch((e) => e);
    expect(err).toBeInstanceOf(RouterError);
    expect(err.code).toBe("bad_request");
  });

  it("explains why nothing can run", async () => {
    const r = new Router({ failing: [], providers: ALL.map((id) => new FakeProvider(id, { configured: false })) });
    await expect(r.create()).rejects.toThrow(/^no provider keys found: set the API key for at least one provider/);
    // a provider you named gets the variables it needs
    await expect(r.create({}, { provider: "maritime" })).rejects.toThrow(
      /no provider can take this sandbox: maritime \(not configured: set MARITIME_API_KEY\)/,
    );
  });

  it("reattaches by routed id", async () => {
    const r = new Router({ failing: [], providers: fakes() });
    const a = await r.create();
    await a.writeFile("/tmp/x", "hi");
    const b = await r.get(a.id);
    expect(await b.readText("/tmp/x")).toBe("hi");
  });
});

describe("local providers", () => {
  it("never routes to Docker unless asked by name", async () => {
    const r = new Router({ failing: [], providers: [...fakes(), new FakeProvider("docker")] });
    expect(r.plan().map((c) => c.provider)).not.toContain("docker");
    expect((await r.create()).provider).not.toBe("docker");
    expect((await r.create({}, { provider: "docker" })).provider).toBe("docker");
  });
});

describe("streaming and pause", () => {
  it("passes chunks through and still returns full output", async () => {
    const r = new Router({ failing: [], providers: fakes() });
    const sbx = await r.create();
    const out: string[] = [];
    const res = await sbx.exec("ls", { onStdout: (c) => out.push(c) });
    expect(out.join("")).toBe(res.stdout);
  });

  describe("exec deadline", () => {
    afterEach(() => vi.useRealTimers());

    it("rejects with the contract's timeout error when an adapter never answers", async () => {
      vi.useFakeTimers();
      const r = new Router({ failing: [], providers: fakes({ maritime: { hang: true } }) });
      const sbx = await r.create();
      const pending = sbx.exec("sleep 999", { timeoutSeconds: 2 });
      const rejected = expect(pending).rejects.toMatchObject({ name: "ProviderError", provider: "maritime", message: "maritime: command timed out after 2s" });
      // Nothing happens at the adapter's own deadline: the router steps in EXEC_GRACE_S later.
      await vi.advanceTimersByTimeAsync((2 + EXEC_GRACE_S) * 1000 - 1);
      await vi.advanceTimersByTimeAsync(1);
      await rejected;
    });

    it("passes a prompt adapter result through untouched", async () => {
      const r = new Router({ failing: [], providers: fakes() });
      const sbx = await r.create();
      expect(await sbx.exec("ls", { timeoutSeconds: 1 })).toMatchObject({ exitCode: 0, stdout: "ran: ls\n" });
    });
  });

  it("pauses where supported and explains where not", async () => {
    const r = new Router({ failing: [], providers: fakes({ maritime: { pause: false } }) });
    const a = await r.create({}, { provider: "maritime" });
    expect(a.canPause).toBe(false);
    await expect(a.pause()).rejects.toThrow(/maritime does not support pause/);
    const b = await r.create({ vcpu: 2, memoryGb: 0.5 }, { provider: "e2b" });
    await b.pause();
    expect(b.canPause).toBe(true);
  });

  it("require pause filters to pause-capable adapters", () => {
    const r = new Router({ failing: [], providers: fakes() });
    const small = { vcpu: 1, memoryGb: 0.5 };
    expect(r.plan(small, { require: ["pause"] }).filter((c) => !c.skip).map((c) => c.provider)).toEqual(["maritime", "daytona", "e2b"]);
  });

  it("filters preview and background requirements independently and honours declared port limits", () => {
    const router = new Router({ providers: fakes(), ledger: false });
    const provider = ["maritime", "modal", "vercel", "e2b"] as const;
    const order = (options: { ports?: number[] }, require?: ("ports" | "background")[]) =>
      router.plan(options, { provider: [...provider], require }).filter((candidate) => !candidate.skip).map((candidate) => candidate.provider);
    expect(order({ ports: [3000] })).toEqual(["modal", "vercel", "e2b"]);
    expect(order({}, ["ports", "background"])).toEqual(["vercel", "e2b"]);
    expect(order({ ports: Array.from({ length: 16 }, (_, i) => 3000 + i) }, ["background"])).toEqual(["e2b"]);
    expect(unfit("blaxel", { ports: [8080] }, ["background"])).toBe("port 8080 is reserved by the provider");
    expect(() => router.plan({ ports: [3000, 3000] })).toThrow(/distinct integers/);
    expect(() => router.plan({ ports: [0] })).toThrow(/distinct integers/);
  });

  it("uses the routed preview and process handle, retries a failed stop, and leaves the sandbox usable", async () => {
    const provider = new FakeProvider("e2b");
    const adapter = await provider.create({});
    const kill = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error("temporarily unavailable")).mockResolvedValue(undefined);
    adapter.start = vi.fn(async () => ({ kill }));
    adapter.url = vi.fn((port: number) => `https://${port}-preview.example.test`);
    const create = vi.spyOn(provider, "create").mockResolvedValue(adapter);
    const router = new Router({ providers: [provider], ledger: false });
    const sandbox = await router.create({ ports: [3000] }, { require: ["ports", "background"] });
    expect(create).toHaveBeenCalledWith({ ports: [3000] });
    const command = "exec python3 -m http.server 3000";
    const options = { cwd: "/tmp", env: { MODE: "development" } };
    const child = await sandbox.start(command, options);
    expect(adapter.start).toHaveBeenCalledWith(command, options);
    await expect((await router.get(sandbox.id)).url(3000)).resolves.toBe("https://3000-preview.example.test");
    await expect(sandbox.url(65536)).rejects.toMatchObject({ code: "bad_request" });
    await expect(sandbox.start(" ")).rejects.toMatchObject({ code: "bad_request" });
    await expect(child.kill()).rejects.toThrow("temporarily unavailable");
    await Promise.all([child.kill(), child.kill()]);
    await child.kill();
    expect(kill).toHaveBeenCalledTimes(2);
    await expect(sandbox.exec("echo alive")).resolves.toMatchObject({ exitCode: 0 });
    await sandbox.kill();
  });

  it("rejects unsupported methods and unusable URLs without returning provider internals", async () => {
    const provider = new FakeProvider("e2b");
    const router = new Router({ providers: [provider], ledger: false });
    const sandbox = await router.create();
    await expect(sandbox.url(3000)).rejects.toMatchObject({ code: "unsupported" });
    await expect(sandbox.start("sleep 10")).rejects.toMatchObject({ code: "unsupported" });
    const adapter = await provider.connect(sandbox.nativeId);
    adapter.url = () => "file:///tmp/private";
    await expect(sandbox.url(3000)).rejects.toMatchObject({ status: 502, message: "e2b: invalid HTTP preview URL" });
  });

  it("stops a command that only returns a handle after the start deadline", async () => {
    const provider = new FakeProvider("e2b");
    const router = new Router({ providers: [provider], ledger: false });
    const sandbox = await router.create();
    const adapter = await provider.connect(sandbox.nativeId);
    let finish!: (handle: ProviderProcess) => void;
    adapter.start = () => new Promise((resolve) => { finish = resolve; });
    const kill = vi.fn(async () => {});
    vi.useFakeTimers();
    try {
      const failure = expect(sandbox.start("sleep 10")).rejects.toMatchObject({ status: 504 });
      await vi.runOnlyPendingTimersAsync();
      await failure;
      finish({ kill });
      await vi.runAllTicks();
      await Promise.resolve();
      expect(kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ids and prices", () => {
  it("parses provider:id and keeps colons in the native id", () => {
    expect(parseId("modal:sb-1:2")).toEqual({ provider: "modal", nativeId: "sb-1:2" });
    expect(() => parseId("nope")).toThrow();
    expect(() => parseId("aws:i-1")).toThrow(/unknown provider/);
  });

  it("prices 2 vCPU / 4 GB at published rates", () => {
    expect(hourlyCost("maritime")).toBeCloseTo(0.022, 4);
    // E2B, Daytona and OpenScale run their default image's size unless given an image
    expect(hourlyCost("e2b")).toBeCloseTo(2 * 0.0504 + 0.5 * 0.0162, 4);
    expect(hourlyCost("e2b", { image: { e2b: "my-template" } })).toBeCloseTo(0.1656, 4);
    expect(hourlyCost("daytona")).toBeCloseTo(0.0504 + 0.0162, 4);
    expect(hourlyCost("daytona", { image: { daytona: "python:3.12" } })).toBeCloseTo(0.1656, 4);
    expect(hourlyCost("modal")).toBeCloseTo(0.238, 2);
    expect(hourlyCost("vercel")).toBeCloseTo(0.3408, 4);
    expect(hourlyCost("morph")).toBeCloseTo(0.1, 4);
    expect(hourlyCost("sprites")).toBeCloseTo(0.1645, 4);
    expect(hourlyCost("blaxel")).toBeCloseTo(0.1656, 4);
    expect(hourlyCost("tensorlake")).toBeCloseTo(0.2, 4);
    expect(hourlyCost("runloop")).toBeCloseTo(0.3168, 4);
    expect(hourlyCost("hopx")).toBeCloseTo(0.1656, 4);
    expect(hourlyCost("northflank")).toBeCloseTo(0.0667, 4);
    expect(hourlyCost("boat")).toBeCloseTo(0.018, 4);
    expect(hourlyCost("exedev")).toBeCloseTo(0.105, 4);
    // 2 vCPU / 4 GB rents Cloudflare's standard-3 (2 vCPU, 8 GiB)
    expect(hourlyCost("cloudflare")).toBeCloseTo(2 * 0.072 + 8 * 0.009, 4);
  });

  it("skips a provider whose default image is smaller than the request, unless an image is given", () => {
    expect(unfit("e2b", { vcpu: 2, memoryGb: 4 })).toBe("default image is 2 vCPU / 0.5 GB; a bigger size needs image.e2b");
    expect(unfit("e2b", { memoryGb: 1 })).toMatch(/default image is 2 vCPU/);
    expect(unfit("e2b", { vcpu: 2, memoryGb: 0.5 })).toBeNull();
    expect(unfit("e2b", { vcpu: 2, memoryGb: 4, image: { e2b: "big-template" } })).toBeNull();
    expect(unfit("openscale", { vcpu: 2, memoryGb: 2 })).toMatch(/default image is 2 vCPU \/ 1 GB/);
    expect(unfit("daytona", { vcpu: 2, memoryGb: 1 })).toMatch(/default image is 1 vCPU \/ 1 GB/);
    // Naming no size means "the default image's size is fine".
    for (const id of ["e2b", "daytona", "openscale"] as const) {
      expect(unfit(id, {})).toBeNull();
      expect(hourlyCost(id, {})).toBe(hourlyCost(id, fittingSpec(id)));
    }
    expect(unfit("daytona", { vcpu: 2, memoryGb: 4, image: { daytona: "python:3.12" } })).toBeNull();
  });

  it("prices fixed-size providers by the size they actually rent", () => {
    expect(hourlyCost("boat", { vcpu: 3, memoryGb: 4 })).toBeCloseTo(0.036, 4); // needs the 4 vCPU size
    expect(hourlyCost("boat", { vcpu: 1, memoryGb: 2 })).toBeCloseTo(0.018, 4); // smallest is 2 / 4
    expect(hourlyCost("exedev", { vcpu: 1, memoryGb: 8 })).toBeCloseTo(4 * 0.0525, 4); // 2 GiB per vCPU
  });

  it("prices non-linear shapes the way each provider bills", () => {
    expect(hourlyCost("morph", { vcpu: 2, memoryGb: 16 })).toBeCloseTo(0.2, 4); // 4 MCU: memory dominates
    expect(hourlyCost("blaxel", { vcpu: 8, memoryGb: 4 })).toBeCloseTo(16 * 0.0414, 4); // memory floor from vCPU
  });

  it("the catalog gives no provider a privileged position", () => {
    const names = CATALOG.map((c) => c.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    // Alibaba's default template (2 vCPU / 2 GB) and Azure's sessions are fixed below the default size.
    // E2B, Daytona, OpenScale, Novita and Google's standard shell template also start smaller.
    for (const c of CATALOG)
      if (!["alibaba", "azure", "e2b", "daytona", "lumicage", "openscale", "novita", "google"].includes(c.id)) expect(unfit(c.id, { vcpu: 2, memoryGb: 4 })).toBeNull();
    expect(CATALOG.filter((c) => c.local).map((c) => c.id)).toEqual(["docker"]);
    expect(new Set(CATALOG.map((c) => hourlyCost(c.id))).size).toBeGreaterThan(1);
  });
});
