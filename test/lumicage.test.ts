import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LumiCage speaks the E2B API, so the adapter drives the real `e2b` SDK pointed at lumicage.dev
 * and https://api.lumicage.dev. The SDK is mocked here; the test pins the connection options,
 * default "base" template, publicPorts handling, env isolation from E2B_API_KEY, pause/resume,
 * preview URLs, detached commands and error labelling.
 */
function fakeSandbox(id = "sbx_lc") {
  const calls: unknown[][] = [];
  return {
    calls,
    sandboxId: id,
    getHost: (port: number) => `${port}-${id}.lumicage.dev`,
    getInfo: vi.fn(async () => ({ sandboxId: id, network: { allowPublicTraffic: true } })),
    commands: {
      run: vi.fn(async (cmd: string, opts: any) => {
        calls.push(["run", cmd, opts]);
        opts?.onStdout?.("hi\n");
        return {
          disconnect: async () => { calls.push(["disconnect", cmd]); },
          wait: async () => {
            if (cmd === "false") throw Object.assign(new Error("exit status 1"), { name: "CommandExitError", exitCode: 1, stdout: "", stderr: "nope" });
            return { exitCode: 0, stdout: "hi\n", stderr: "" };
          },
          kill: vi.fn(async () => (calls.push(["killCommand", cmd]), true)),
        };
      }),
    },
    files: {
      write: vi.fn(async () => ({})),
      read: vi.fn(async () => new Uint8Array([104, 105])),
    },
    pause: vi.fn(async () => true),
    kill: vi.fn(async () => true),
  };
}

let sbx: ReturnType<typeof fakeSandbox>;
const create = vi.fn(async (..._args: unknown[]) => sbx);
const connect = vi.fn(async (_id: string, _opts: unknown) => sbx);

vi.mock("e2b", () => ({
  Sandbox: { create: (...a: unknown[]) => create(...a), connect: (id: string, o: unknown) => connect(id, o) },
}));

const { LumiCageProvider } = await import("../src/providers/lumicage.js");

beforeEach(() => {
  sbx = fakeSandbox();
  create.mockClear();
  connect.mockClear();
  vi.unstubAllEnvs();
});

const lc = { apiKey: "e2b_lc_test", domain: "lumicage.dev", apiUrl: "https://api.lumicage.dev" };

describe("LumiCageProvider", () => {
  it("creates from the base template with LumiCage's explicit domain and apiUrl", async () => {
    const box = await new LumiCageProvider("e2b_lc_test").create({ timeoutMinutes: 15, env: { A: "1" }, metadata: { k: "v" } });
    expect(box.nativeId).toBe("sbx_lc");
    expect(create).toHaveBeenCalledWith("base", { ...lc, timeoutMs: 900_000, envs: { A: "1" }, metadata: { k: "v" } });
  });

  it("uses image.lumicage and passes network.allowPublicTraffic when publicPorts is true", async () => {
    await new LumiCageProvider("e2b_lc_test").create({ image: { lumicage: "code-interpreter-v1", e2b: "other" }, publicPorts: true });
    expect(create).toHaveBeenCalledWith("code-interpreter-v1", {
      ...lc,
      timeoutMs: 1_800_000,
      envs: undefined,
      metadata: undefined,
      network: { allowPublicTraffic: true },
    });
  });

  it("never falls back to E2B_API_KEY", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b_real_key");
    vi.stubEnv("LUMICAGE_API_KEY", "");
    const p = new LumiCageProvider();
    expect(p.configured()).toBe(false);
    await expect(p.create({})).rejects.toThrow("LUMICAGE_API_KEY is not set");
    expect(create).not.toHaveBeenCalled();

    vi.stubEnv("LUMICAGE_API_KEY", "e2b_lc_env");
    await new LumiCageProvider().create({});
    expect(create).toHaveBeenCalledWith("base", expect.objectContaining({ apiKey: "e2b_lc_env", domain: "lumicage.dev" }));
  });

  it("execs, moves files, pauses, exposes preview URLs, starts detached commands and kills", async () => {
    const box = await new LumiCageProvider("e2b_lc_test").create({ publicPorts: true });
    const chunks: string[] = [];
    expect(await box.exec("echo hi", { onStdout: (c) => chunks.push(c) })).toMatchObject({ exitCode: 0, stdout: "hi\n" });
    expect(chunks).toEqual(["hi\n"]);
    expect(await box.exec("false")).toMatchObject({ exitCode: 1, stderr: "nope" });
    sbx.commands.run.mockRejectedValueOnce(new Error("connection reset"));
    await expect(box.exec("echo")).rejects.toMatchObject({ provider: "lumicage" });

    await box.writeFile("/tmp/x", "hi");
    expect(sbx.files.write).toHaveBeenCalledWith("/tmp/x", new TextEncoder().encode("hi"));
    expect(new TextDecoder().decode(await box.readFile("/tmp/x"))).toBe("hi");

    await expect(box.url!(3000)).resolves.toBe("https://3000-sbx_lc.lumicage.dev");
    const proc = await box.start!("exec sleep 30", { cwd: "/tmp", env: { DEMO: "1" } });
    await proc.kill();

    await box.pause!();
    expect(sbx.pause).toHaveBeenCalled();
    await box.kill();
    expect(sbx.kill).toHaveBeenCalled();
  });

  it("reconnects with the same connection options and maps not-found / auth errors", async () => {
    const box = await new LumiCageProvider("e2b_lc_test").connect("sbx_lc");
    expect(box.nativeId).toBe("sbx_lc");
    expect(connect).toHaveBeenCalledWith("sbx_lc", lc);

    connect.mockRejectedValueOnce(Object.assign(new Error("not found"), { name: "SandboxNotFoundError" }));
    await expect(new LumiCageProvider("e2b_lc_test").connect("nope")).rejects.toMatchObject({ status: 404, provider: "lumicage" });

    create.mockRejectedValueOnce(Object.assign(new Error("invalid key"), { name: "AuthenticationError" }));
    await expect(new LumiCageProvider("e2b_bad").create({})).rejects.toMatchObject({ status: 401, provider: "lumicage" });
  });
});
