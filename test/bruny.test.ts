import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { describeConformance } from "./conformance.js";

/**
 * Bruny serves E2B's API, so the adapter drives the real `e2b` SDK with Bruny's apiUrl and domain.
 * The SDK is replaced by the same stand-in as test/e2b.test.ts (commands really run with `sh -c`
 * in a temp dir; a paused sandbox is resumed on connect), so the shared sandbox contract runs
 * against it. The rest pins what is Bruny's own: the connection options, the size picked as a
 * template, the 24 h cap, pause without setTimeout, and error statuses for failover.
 */
const root = mkdtempSync(join(tmpdir(), "sbr-bruny-"));
const children = new Set<ChildProcess>();
const creates: unknown[][] = [];
const connects: unknown[][] = [];
const runs: { cmd: string; opts: any }[] = [];
const kills: number[] = [];
const disconnects: number[] = [];
const sandboxes = new Map<string, FakeE2B>();
let hangingHandle: { wait: () => Promise<never>; kill: ReturnType<typeof vi.fn>; disconnect?: () => Promise<void> } | undefined;
let seq = 0;

const sdkError = (name: string, message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { name, ...extra });
const killGroup = (child: ChildProcess) => {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {}
};

class FakeE2B {
  state: "running" | "paused" | "killed" = "running";
  allowPublicTraffic = true;
  constructor(
    readonly sandboxId: string,
    private envs: Record<string, string> = {},
  ) {}
  private live() {
    if (this.state !== "running") throw sdkError("NotFoundError", `sandbox ${this.sandboxId} is ${this.state}`);
  }
  async getInfo() {
    this.live();
    return { sandboxId: this.sandboxId, network: { allowPublicTraffic: this.allowPublicTraffic } };
  }
  commands = {
    run: async (cmd: string, opts: any = {}) => {
      this.live();
      runs.push({ cmd, opts });
      if (!opts.background) throw new Error("mock expects background: true");
      if (hangingHandle) return hangingHandle;
      const child = spawn("sh", ["-c", cmd], { cwd: opts.cwd ?? root, env: { ...process.env, ...this.envs, ...opts.envs }, detached: true });
      children.add(child);
      let stdout = "";
      let stderr = "";
      child.stdout!.on("data", (d) => ((stdout += d), opts.onStdout?.(String(d))));
      child.stderr!.on("data", (d) => ((stderr += d), opts.onStderr?.(String(d))));
      const exit = new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code, signal) => {
          children.delete(child);
          const exitCode = code ?? (signal ? 137 : -1);
          if (exitCode === 0) resolve({ exitCode, stdout, stderr });
          else reject(sdkError("CommandExitError", `exit status ${exitCode}`, { exitCode, stdout, stderr }));
        });
      });
      exit.catch(() => {});
      const pid = child.pid ?? 0;
      return {
        pid,
        disconnect: async () => { disconnects.push(pid); },
        wait: () => {
          let timer: NodeJS.Timeout | undefined;
          const late = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(sdkError("TimeoutError", `[DEADLINE_EXCEEDED] after ${opts.timeoutMs}ms`)), opts.timeoutMs ?? 60_000).unref();
          });
          return Promise.race([exit, late]).finally(() => clearTimeout(timer));
        },
        kill: async () => {
          kills.push(pid);
          killGroup(child);
          return true;
        },
      };
    },
  };
  getHost(port: number) {
    this.live();
    return `${port}-${this.sandboxId}.bruny.link`;
  }
  files = {
    write: async (path: string, data: Uint8Array) => {
      this.live();
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data);
      return { name: path.split("/").pop(), type: "file", path };
    },
    read: async (path: string, opts: { format: string }) => {
      this.live();
      if (opts?.format !== "bytes") throw new Error("mock expects format: bytes");
      try {
        return new Uint8Array(readFileSync(path));
      } catch {
        throw sdkError("NotFoundError", `path '${path}' does not exist`);
      }
    },
  };
  pause = async () => {
    this.live();
    this.state = "paused";
    return true;
  };
  kill = async () => {
    this.live();
    this.state = "killed";
    sandboxes.delete(this.sandboxId);
    return true;
  };
}

vi.mock("e2b", () => ({
  Sandbox: {
    create: async (...args: any[]) => {
      creates.push(args);
      const opts = typeof args[0] === "string" ? args[1] : args[0];
      const s = new FakeE2B(`i${++seq}abc`, opts?.envs);
      sandboxes.set(s.sandboxId, s);
      return s;
    },
    connect: async (id: string, opts: unknown) => {
      connects.push([id, opts]);
      const s = sandboxes.get(id);
      if (!s) throw sdkError("NotFoundError", `sandbox ${id} not found`);
      s.state = "running";
      return s;
    },
  },
}));

const { BrunyProvider, brunyTemplate } = await import("../src/providers/bruny.js");
const { billedSize, hourlyCost, unfit } = await import("../src/catalog.js");
const p = () => new BrunyProvider("abx_test");
const conn = { apiKey: "abx_test", domain: "bruny.link", apiUrl: "https://app.bruny.dev/e2b-api" };

beforeEach(() => {
  for (const a of [creates, connects, runs, kills, disconnects]) a.length = 0;
  hangingHandle = undefined;
});

afterAll(() => {
  for (const c of children) killGroup(c);
  rmSync(root, { recursive: true, force: true });
});

describeConformance("bruny", { provider: p, dir: root });

describe("BrunyProvider", () => {
  it("reports configured() from the key", () => {
    expect(new BrunyProvider(undefined).configured()).toBe(false);
    expect(p().configured()).toBe(true);
  });

  it("creates the Small size by default with Bruny's connection options", async () => {
    const box = await p().create({ timeoutMinutes: 10, env: { A: "1" }, metadata: { k: "v" } });
    expect(box.nativeId).toBe(`i${seq}abc`);
    expect(creates[0]).toEqual(["default-4g", { ...conn, timeoutMs: 600_000, envs: { A: "1" }, metadata: { k: "v" } }]);
  });

  it("picks the smallest fixed size that covers the request, and image.bruny as-is", async () => {
    expect(brunyTemplate({ vcpu: 1, memoryGb: 2 })).toBe("tiny-2g");
    expect(brunyTemplate({ vcpu: 1, memoryGb: 3 })).toBe("default-4g");
    expect(brunyTemplate({ vcpu: 3 })).toBe("medium-8g");
    expect(brunyTemplate({ memoryGb: 16 })).toBe("large-16");
    expect(() => brunyTemplate({ vcpu: 16 })).toThrow("no Bruny size");
    await p().create({ image: { bruny: "medium-8g" } });
    expect(creates[0][0]).toBe("medium-8g");
  });

  it("caps the timeout at 24 h", async () => {
    await p().create({ timeoutMinutes: 3000 });
    expect((creates[0][1] as any).timeoutMs).toBe(86_400_000);
  });

  it("refuses a size Bruny doesn't sell before calling the API", async () => {
    await expect(p().create({ vcpu: 16, memoryGb: 32 })).rejects.toMatchObject({ provider: "bruny", status: 400 });
    expect(creates).toHaveLength(0);
  });

  it("pauses without setTimeout, and connect resumes with the same options", async () => {
    const box = await p().create({});
    expect((box as any).endAfter).toBeUndefined();
    await box.writeFile(`${root}/kept.txt`, "kept");
    await box.pause!();
    const again = await p().connect(box.nativeId);
    expect(connects.at(-1)).toEqual([box.nativeId, conn]);
    expect(new TextDecoder().decode(await again.readFile(`${root}/kept.txt`))).toBe("kept");
    await again.kill();
  });

  it("maps not-found to 404", async () => {
    await expect(p().connect("nope")).rejects.toMatchObject({ status: 404, provider: "bruny" });
  });

  it("prices the fixed size that fits, as Bruny lists it", () => {
    expect(hourlyCost("bruny")).toBeCloseTo(0.033, 4); // 2 vCPU / 4 GB
    expect(hourlyCost("bruny", { vcpu: 1, memoryGb: 2 })).toBeCloseTo(0.018, 4);
    expect(hourlyCost("bruny", { vcpu: 3, memoryGb: 4 })).toBeCloseTo(0.072, 4); // needs the 4 vCPU size
    expect(billedSize("bruny", { vcpu: 3, memoryGb: 4 })).toEqual({ vcpu: 4, memoryGb: 8 });
    expect(billedSize("bruny", { vcpu: 2, memoryGb: 4 })).toBeNull();
    expect(unfit("bruny", { vcpu: 16, memoryGb: 32 })).toBe("max 8 vCPU");
    expect(unfit("bruny", { ports: [3000] })).toBe("no ports support");
  });

  it("refuses to run without a key", async () => {
    await expect(new BrunyProvider(undefined).create({})).rejects.toThrow("BRUNY_API_KEY is not set");
  });
});
