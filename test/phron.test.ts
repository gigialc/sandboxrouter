import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { describeConformance } from "./conformance.js";

/**
 * Phron speaks the E2B API, so the adapter drives the real `e2b` SDK with Phron's apiUrl/domain. The SDK
 * is mocked here: `Sandbox.create(template, opts)`, `Sandbox.connect(id, opts)` (resumes a paused
 * sandbox), commands that really run with `sh`, files, pause and kill. As Phron does, the mock keeps
 * the `envs` given at create and gives them to every command.
 */
const root = mkdtempSync(join(tmpdir(), "sbr-phron-"));
const children = new Set<ChildProcess>();
const sandboxes = new Map<string, FakeSandbox>();
const creates: [string, any][] = [];
const connects: [string, any][] = [];
let seq = 0;

const sdkError = (name: string, message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { name, ...extra });
const killGroup = (child: ChildProcess) => {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {}
};

class FakeSandbox {
  state: "running" | "paused" = "running";
  constructor(
    readonly sandboxId: string,
    private envs: Record<string, string> = {},
  ) {}
  private live() {
    if (this.state !== "running") throw sdkError("NotFoundError", `sandbox ${this.sandboxId} is ${this.state}`);
  }
  commands = {
    run: async (cmd: string, opts: any) => {
      this.live();
      const child = spawn("sh", ["-c", cmd], { cwd: opts.cwd ?? root, env: { ...process.env, ...this.envs, ...opts.envs }, detached: true });
      children.add(child);
      let stdout = "";
      let stderr = "";
      child.stdout!.on("data", (d) => ((stdout += d), opts.onStdout?.(String(d))));
      child.stderr!.on("data", (d) => ((stderr += d), opts.onStderr?.(String(d))));
      const exit = new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => {
          children.delete(child);
          const exitCode = code ?? 137;
          if (exitCode === 0) resolve({ exitCode, stdout, stderr });
          else reject(sdkError("CommandExitError", `exit status ${exitCode}`, { exitCode, stdout, stderr }));
        });
      });
      exit.catch(() => {});
      return {
        wait: () => exit,
        kill: async () => {
          killGroup(child);
          return true;
        },
      };
    },
  };
  files = {
    write: async (path: string, data: Uint8Array) => {
      this.live();
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data);
    },
    read: async (path: string) => {
      this.live();
      return new Uint8Array(readFileSync(path));
    },
  };
  pause = async () => {
    this.live();
    this.state = "paused";
    return true;
  };
  kill = async () => {
    this.live();
    sandboxes.delete(this.sandboxId);
    return true;
  };
}

vi.mock("e2b", () => ({
  Sandbox: {
    create: async (template: string, opts: any) => {
      creates.push([template, opts]);
      const sbx = new FakeSandbox(`sbx_${++seq}`, opts.envs);
      sandboxes.set(sbx.sandboxId, sbx);
      return sbx;
    },
    connect: async (id: string, opts: any) => {
      connects.push([id, opts]);
      const sbx = sandboxes.get(id);
      if (!sbx) throw sdkError("SandboxNotFoundError", `sandbox ${id} not found`);
      sbx.state = "running";
      return sbx;
    },
  },
}));

const { PhronProvider, phronSize, phronType } = await import("../src/providers/phron.js");
const { hourlyCost, unfit } = await import("../src/catalog.js");

beforeEach(() => {
  creates.length = 0;
  connects.length = 0;
});

afterAll(() => {
  children.forEach(killGroup);
  rmSync(root, { recursive: true, force: true });
});

const conn = { apiKey: "key", domain: "phronsandbox.com", apiUrl: "https://api.phronsandbox.com" };

describe("PhronProvider", () => {
  it("creates base at 2 vCPU / 4 GiB for 30 minutes, with env vars and metadata", async () => {
    const box = await new PhronProvider("key").create({ env: { A: "1" }, metadata: { k: "v" } });
    expect(creates).toEqual([["base", { ...conn, timeoutMs: 1_800_000, cpuCount: 2, memoryMB: 4096, envs: { A: "1" }, metadata: { k: "v" } }]]);
    expect(await box.exec('printf "%s %s" "$A" "$B"', { env: { B: "2" } })).toMatchObject({ exitCode: 0, stdout: "1 2" });
    const again = await new PhronProvider("key").connect(box.nativeId);
    expect(await again.exec('printf "%s" "$A"')).toMatchObject({ exitCode: 0, stdout: "1" });
    await box.kill();
  });

  it("uses image.phron, the fitted size and another domain", async () => {
    const box = await new PhronProvider("key", "example.test").create({ image: { phron: "computer" }, vcpu: 3, memoryGb: 6.5, timeoutMinutes: 0.1 });
    expect(creates).toEqual([
      ["computer", { apiKey: "key", domain: "example.test", apiUrl: "https://api.example.test", timeoutMs: 60_000, cpuCount: 4, memoryMB: 8192 }],
    ]);
    await box.kill();
  });

  it("refuses a bad domain, a missing key and a size nothing fits before calling the SDK", async () => {
    await expect(new PhronProvider("key", "evil.com/x").create({})).rejects.toThrow("invalid domain");
    await expect(new PhronProvider("").create({})).rejects.toThrow("PHRON_API_KEY");
    await expect(new PhronProvider("key").create({ vcpu: 32 })).rejects.toMatchObject({ provider: "phron", status: 400 });
    expect(creates).toEqual([]);
  });

  it("reconnects with the same connection options and maps not-found to 404", async () => {
    const box = await new PhronProvider("key").create({});
    await new PhronProvider("key").connect(box.nativeId);
    expect(connects).toEqual([[box.nativeId, conn]]);
    await box.kill();
    await expect(new PhronProvider("key").connect(box.nativeId)).rejects.toMatchObject({ provider: "phron", status: 404 });
  });

  it("sizes and prices a Standard Sandbox: 2, 3 or 4 GiB per vCPU, up to 24 vCPUs", () => {
    expect(phronSize(1, 1)).toEqual({ vcpu: 1, memoryGb: 2 });
    expect(phronSize(2, 5)).toEqual({ vcpu: 2, memoryGb: 6 });
    expect(phronSize(2, 16)).toEqual({ vcpu: 4, memoryGb: 16 });
    expect(phronSize(1, 33)).toEqual({ vcpu: 16, memoryGb: 48 });
    expect(phronSize(24, 96)).toEqual({ vcpu: 24, memoryGb: 96 });
    expect(phronSize(1, 97)).toBeUndefined();
    expect(hourlyCost("phron", { vcpu: 2, memoryGb: 4 })).toBeCloseTo(2 * 0.001 + 4 * 0.00095);
    expect(hourlyCost("phron", { vcpu: 3, memoryGb: 4 })).toBeCloseTo(4 * 0.001 + 8 * 0.00095);
    expect(unfit("phron", { vcpu: 24, memoryGb: 96 })).toBeNull();
    expect(unfit("phron", { vcpu: 32 })).toBe("max 24 vCPU");
  });

  it("reads the type from the template name", () => {
    expect(phronType()).toBe("standard-sandbox");
    expect(phronType("code")).toBe("standard-sandbox");
    expect(phronType("computer")).toBe("standard-devbox");
    expect(phronType("computer@disk=40@hel1")).toBe("standard-devbox");
    expect(phronType("computer@cpu=performance")).toBe("performance-devbox");
  });

  it("limits and prices a Standard Devbox", async () => {
    const image = { phron: "computer" };
    expect(hourlyCost("phron", { image, vcpu: 2, memoryGb: 4 })).toBeCloseTo(0.011);
    expect(unfit("phron", { image, vcpu: 8, memoryGb: 32 })).toBeNull();
    expect(unfit("phron", { image, vcpu: 16, memoryGb: 32 })).toBe("max 8 vCPU / 32 GB for a standard-devbox");
    await expect(new PhronProvider("key").create({ image, vcpu: 16 })).rejects.toMatchObject({ provider: "phron", status: 400 });
    expect(creates).toEqual([]);
  });

  it("starts, sizes and prices a Performance Devbox", async () => {
    const image = { phron: "computer@cpu=performance" };
    expect(phronSize(2, 12, "performance-devbox")).toEqual({ vcpu: 2, memoryGb: 12 });
    expect(phronSize(16, 80, "performance-devbox")).toEqual({ vcpu: 16, memoryGb: 96 });
    expect(phronSize(24, 48, "performance-devbox")).toEqual({ vcpu: 24, memoryGb: 48 });
    expect(hourlyCost("phron", { image, vcpu: 2, memoryGb: 4 })).toBeCloseTo(0.0152);
    expect(unfit("phron", { image, vcpu: 24, memoryGb: 96 })).toBeNull();
    const box = await new PhronProvider("key").create({ image, vcpu: 2, memoryGb: 12 });
    expect(creates[0]).toEqual(["computer@cpu=performance", expect.objectContaining({ cpuCount: 2, memoryMB: 12288 })]);
    await box.kill();
  });
});

describeConformance("phron", { provider: () => new PhronProvider("key"), dir: root });
