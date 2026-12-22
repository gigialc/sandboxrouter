import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderError } from "../src/types.js";

/**
 * `@promigence/sdk` isn't installed here (optional peer dep), so the module is mocked with the
 * surface its typings declare: static Sandbox.create(snapshot?, opts) / Sandbox.connect(id, opts),
 * and instances with sandboxId, commands.run, files, ports.expose, getInfo, setTimeout, pause,
 * resume, kill. Like the real SDK, every error it throws carries an `exitCode`.
 */
const sdkError = (name: string, message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { name, exitCode: 4, ...extra });

function fakeSandbox(id = "sbx_prom") {
  const calls: unknown[][] = [];
  const self = {
    calls,
    sandboxId: id,
    state: "ready",
    createdAt: new Date(Date.now() - 120_000).toISOString(),
    getInfo: vi.fn(async () => ({ state: self.state, created_at: self.createdAt, timeout_ms: 300_000 })),
    commands: {
      run: vi.fn(async (cmd: string, opts: any) => {
        calls.push(["run", cmd, opts]);
        if (self.state === "ended") throw sdkError("SandboxEndedError", `sandbox ${id} has ended`, { status: 400, fix: "start a new one" });
        return {
          disconnect: async () => {},
          wait: async () => {
            if (cmd === "exit 3") throw sdkError("CommandExitError", "exit status 3", { exitCode: 3, stdout: "", stderr: "boom" });
            if (cmd === "dies") throw sdkError("SandboxEndedError", `sandbox ${id} has ended`, { status: 400 });
            return { exitCode: 0, stdout: "ok\n", stderr: "" };
          },
          kill: vi.fn(async () => true),
        };
      }),
    },
    files: {
      write: vi.fn(async (path: string, data: Uint8Array) => void calls.push(["write", path, data])),
      read: vi.fn(async (_path: string, _opts: unknown) => new Uint8Array([1, 2, 3])),
    },
    ports: { expose: vi.fn(async (port: number) => ({ url: `https://quiet-river-${port}.preview.test`, token: "t", port })) },
    setTimeout: vi.fn(async (_ms: number) => undefined),
    pause: vi.fn(async () => ({ pausedId: id })),
    resume: vi.fn(async () => ({ tookMs: 100 })),
    kill: vi.fn(async () => true),
  };
  return self;
}

let sbx: ReturnType<typeof fakeSandbox>;
const create = vi.fn(async (..._args: unknown[]) => sbx);
const connect = vi.fn(async (_id: string, _opts: unknown) => sbx);

/** Stands in for the SDK's client: it only records what it was built with. */
class FakeClient {
  constructor(readonly opts: Record<string, unknown>) {}
}

vi.mock("@promigence/sdk", () => ({
  PromigenceClient: FakeClient,
  Sandbox: { create: (...a: unknown[]) => create(...a), connect: (id: string, o: unknown) => connect(id, o) },
}));

const { PromigenceProvider } = await import("../src/providers/promigence.js");

beforeEach(() => {
  sbx = fakeSandbox();
  create.mockClear();
  connect.mockClear();
});

describe("PromigenceProvider", () => {
  it("is configured only with a key, and says which one is missing", async () => {
    expect(new PromigenceProvider("").configured()).toBe(false);
    expect(new PromigenceProvider("prom_api_test").configured()).toBe(true);
    await expect(new PromigenceProvider("").create({})).rejects.toThrow("PROMIGENCE_API_KEY is not set");
  });

  it("creates from the default snapshot with key, timeout, envs and metadata", async () => {
    const box = await new PromigenceProvider("prom_api_test").create({ timeoutMinutes: 20, env: { A: "1" }, metadata: { run: "x" } });
    expect(box.nativeId).toBe("sbx_prom");
    expect(create).toHaveBeenCalledWith({ apiKey: "prom_api_test", timeoutMs: 1_200_000, envs: { A: "1" }, metadata: { run: "x" } });
  });

  it("passes image.promigence as the snapshot and PROMIGENCE_API_URL as apiUrl", async () => {
    await new PromigenceProvider("prom_api_test", "https://api.example.test").create({ image: { promigence: "python" } });
    expect(create).toHaveBeenCalledWith("python", expect.objectContaining({ apiKey: "prom_api_test", apiUrl: "https://api.example.test", timeoutMs: 1_800_000 }));
  });

  it("returns a command's own nonzero exit as a result", async () => {
    const box = await new PromigenceProvider("prom_api_test").create({});
    await expect(box.exec("exit 3")).resolves.toMatchObject({ exitCode: 3, stderr: "boom" });
    await expect(box.exec("echo ok")).resolves.toMatchObject({ exitCode: 0, stdout: "ok\n" });
  });

  it("throws when the sandbox has ended, although the SDK's error carries an exitCode", async () => {
    const box = await new PromigenceProvider("prom_api_test").create({});
    await expect(box.exec("dies")).rejects.toMatchObject({ provider: "promigence", status: 400 });
    sbx.state = "ended";
    const err = await box.exec("echo still-here").catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toContain("has ended");
    expect(err.message).toContain("start a new one");
  });

  it("gives the minted preview URL for a port", async () => {
    const box = await new PromigenceProvider("prom_api_test").create({});
    expect(await box.url!(3000)).toBe("https://quiet-river-3000.preview.test");
    expect(sbx.ports.expose).toHaveBeenCalledWith(3000);
  });

  it("sets the end as a total lifetime from the start, and no less than a minute more", async () => {
    const box = await new PromigenceProvider("prom_api_test").create({});
    const started = Date.parse(sbx.createdAt);
    const before = Date.now();
    const { endsAt } = await box.endAfter!(300);
    const total = sbx.setTimeout.mock.calls[0][0];
    // About two minutes already run, plus the five asked for.
    expect(total).toBeGreaterThanOrEqual(before - started + 300_000);
    expect(total).toBeLessThan(before - started + 302_000);
    expect(endsAt.getTime() - before).toBeGreaterThanOrEqual(300_000);

    const short = await box.endAfter!(10);
    expect(short.endsAt.getTime() - Date.now()).toBeGreaterThan(58_000);
    expect(sbx.setTimeout.mock.calls[1][0]).toBeGreaterThanOrEqual(Date.now() - started + 59_000);
  });

  it("pauses, and resumes a paused sandbox when it is reached again", async () => {
    const provider = new PromigenceProvider("prom_api_test");
    const box = await provider.create({});
    await box.pause!();
    expect(sbx.pause).toHaveBeenCalled();
    sbx.state = "paused";
    const again = await provider.connect("sbx_prom");
    expect(connect).toHaveBeenCalledWith("sbx_prom", { apiKey: "prom_api_test" });
    expect(sbx.resume).toHaveBeenCalledTimes(1);
    expect(again.nativeId).toBe("sbx_prom");

    sbx.state = "ready";
    await provider.connect("sbx_prom");
    expect(sbx.resume).toHaveBeenCalledTimes(1);
  });

  it("keeps the SDK's status and fix on a failed create", async () => {
    create.mockRejectedValueOnce(sdkError("SpendCapError", "quote $0.08 exceeds remaining spend cap $0.00", { status: 409, fix: "raise the cap" }));
    await expect(new PromigenceProvider("prom_api_test").create({})).rejects.toMatchObject({ provider: "promigence", status: 409, message: expect.stringContaining("raise the cap") });
  });

  describe("when another library has replaced the process's dispatcher", () => {
    const slot = Symbol.for("undici.globalDispatcher.1");
    const globals = globalThis as Record<symbol, unknown>;
    const original = globals[slot];
    class Dispatcher1Wrapper {}
    class Agent {}
    const restore = () => {
      if (original === undefined) delete globals[slot];
      else globals[slot] = original;
    };

    it("gives the SDK a client whose fetch drops the dispatcher, for create and connect", async () => {
      globals[slot] = new Dispatcher1Wrapper();
      const seen: unknown[] = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (_input: unknown, init: unknown) => (seen.push(init), new Response("ok"))) as typeof fetch;
      try {
        const provider = new PromigenceProvider("prom_api_test");
        await provider.create({});
        await provider.connect("sbx_prom");
        for (const opts of [create.mock.calls[0][0], connect.mock.calls[0][1]] as { client: FakeClient }[]) {
          expect(opts.client).toBeInstanceOf(FakeClient);
          expect(opts.client.opts.apiKey).toBe("prom_api_test");
          const viaClient = opts.client.opts.fetch as (input: string, init: object) => Promise<Response>;
          await viaClient("https://api.example.test/x", { method: "PUT", dispatcher: {}, body: "b" });
        }
        expect(seen).toEqual([{ method: "PUT", body: "b" }, { method: "PUT", body: "b" }]);
      } finally {
        globalThis.fetch = realFetch;
        restore();
      }
    });

    it("leaves the SDK's own client alone with Node's dispatcher, or none", async () => {
      try {
        globals[slot] = new Agent();
        await new PromigenceProvider("prom_api_test").create({});
        delete globals[slot];
        await new PromigenceProvider("prom_api_test").create({});
        expect(create.mock.calls[0][0]).not.toHaveProperty("client");
        expect(create.mock.calls[1][0]).not.toHaveProperty("client");
      } finally {
        restore();
      }
    });
  });

  it("hands out the SDK's own sandbox object as native", async () => {
    const box = await new PromigenceProvider("prom_api_test").create({});
    expect(box.native).toBe(sbx);
  });
});
