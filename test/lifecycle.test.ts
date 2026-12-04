import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lingerSandbox, SELF_END, type SavedSandbox, type Suspended } from "../src/lifecycle.js";
import { folderStore } from "../src/save.js";
import { RouterError } from "../src/types.js";
import { cleanup, LocalProvider, localRouter, type LocalBox } from "./localbox.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dirs: string[] = [];
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), "sr-store-"));
  dirs.push(d);
  return d;
};

let app: http.Server;
let appPort: number;
beforeAll(async () => {
  app = http.createServer((_req, res) => res.end("the app"));
  await new Promise<void>((res) => app.listen(0, "127.0.0.1", res));
  appPort = (app.address() as AddressInfo).port;
});
afterAll(() => {
  app.close();
  cleanup();
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

const status = (port: number, cookie?: string) =>
  new Promise<number>((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: "/", headers: cookie ? { Cookie: cookie } : {}, agent: false }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    }).on("error", reject);
  });

describe("linger", () => {
  it("uses the provider's own lifetime setting where there is one, and reports the time it gave", async () => {
    const asked: number[] = [];
    const p = new LocalProvider("e2b", (box) => {
      // Like Daytona: whole minutes.
      box.endAfter = async (seconds) => {
        asked.push(seconds);
        return { endsAt: new Date(Date.now() + Math.ceil(seconds / 60) * 60_000) };
      };
    });
    const sbx = await localRouter(p).create({ timeoutMinutes: 30 });
    const r = await sbx.linger(90);
    expect(asked).toEqual([90]);
    expect(r.enforcedBy).toBe("provider");
    expect(r.seconds).toBe(90);
    expect(Date.parse(r.endsAt!) - Date.now()).toBeGreaterThan(110_000);
    expect(r.note).toBeUndefined();
  });

  it("falls back to the lifetime given at create, and says that is not the time asked for", async () => {
    const p = new LocalProvider("vercel");
    const sbx = await localRouter(p).create({ timeoutMinutes: 5 });
    const r = await sbx.linger(60);
    expect(r.enforcedBy).toBe("create-timeout");
    const left = Date.parse(r.endsAt!) - Date.now();
    expect(left).toBeGreaterThan(4 * 60_000);
    expect(left).toBeLessThanOrEqual(5 * 60_000);
    expect(r.note).toMatch(/no way to change a sandbox's lifetime.*not 60 s from now/);
  });

  it("falls back the same way when the provider refuses, with the provider's reason", async () => {
    const p = new LocalProvider("e2b", (box) => {
      box.endAfter = async () => {
        throw new Error("plan does not allow it");
      };
    });
    const r = await (await localRouter(p).create({})).linger(60);
    expect(r.enforcedBy).toBe("create-timeout");
    expect(r.note).toContain("plan does not allow it");
  });

  it("claims nothing for a sandbox it knows no lifetime of", async () => {
    const p = new LocalProvider("vercel");
    const router = localRouter(p);
    const made = await router.create({});
    const again = await router.get(made.id);
    const r = await again.linger(60);
    expect(r).toMatchObject({ enforcedBy: "none", endsAt: null });
    expect(r.note).toMatch(/call kill\(\)/);
  });

  it("leaves a command in the sandbox that ends it, where a provider is known to allow that", async () => {
    const p = new LocalProvider("vercel");
    const sbx = await localRouter(p).create({});
    const box = p.boxes[0];
    const marker = join(box.home, "ended");
    const r = await lingerSandbox({ provider: "vercel", exec: (c, o) => sbx.exec(c, o), spawn: (c, o) => sbx.spawn(c, o) }, 1, {}, `echo gone > ${marker}`);
    expect(r.enforcedBy).toBe("sandbox");
    expect(Math.abs(Date.parse(r.endsAt!) - Date.now() - 1000)).toBeLessThan(500);
    expect(existsSync(marker)).toBe(false);
    // No client is involved from here on.
    await sleep(2500);
    expect(readFileSync(marker, "utf8")).toBe("gone\n");
  });

  it("makes gate links stop at the linger time, even where the sandbox lives on", async () => {
    const p = new LocalProvider("vercel", (box) => {
      box.url = (port) => `http://127.0.0.1:${port}/`;
    });
    const sbx = await localRouter(p).create({ timeoutMinutes: 5 });
    const link = await sbx.previewUrl(appPort, { expiresInSeconds: 600 });
    const kept = await sbx.previewUrl(appPort, { expiresInSeconds: 1 });
    const cookie = `sr_gate_${link.gatePort}=${link.token}`;
    expect(await status(link.gatePort!, cookie)).toBe(200);
    const r = await sbx.linger(2);
    expect(r.enforcedBy).toBe("create-timeout");
    expect(r.previews).toEqual({ gates: 2, revoked: 0 });
    expect(await status(link.gatePort!, cookie)).toBe(200);
    await sleep(3200);
    expect(await status(link.gatePort!, cookie)).toBe(410);
    // A gate that was to expire sooner is not given more time.
    expect(await status(kept.gatePort!, `sr_gate_${kept.gatePort}=${kept.token}`)).toBe(410);
    await sbx.revokePreviews();
  }, 20_000);

  it('leaves links alone with previews: "keep"', async () => {
    const p = new LocalProvider("vercel", (box) => {
      box.url = (port) => `http://127.0.0.1:${port}/`;
    });
    const sbx = await localRouter(p).create({});
    const link = await sbx.previewUrl(appPort, { expiresInSeconds: 600 });
    const r = await sbx.linger(1, { previews: "keep" });
    expect(r.previews).toEqual({ gates: 0, revoked: 0 });
    await sleep(2000);
    expect(await status(link.gatePort!, `sr_gate_${link.gatePort}=${link.token}`)).toBe(200);
    await link.revoke();
  });

  it("revokes a provider-issued link that would outlive a sandbox nothing ends in time, and only then", async () => {
    const make = (endAfter: boolean) => {
      const revoked: number[] = [];
      const p = new LocalProvider("daytona", (box) => {
        box.privateUrl = async (port, seconds) => ({ url: `https://${port}.example/`, expiresAt: new Date(Date.now() + seconds * 1000), revoke: async () => void revoked.push(port) });
        if (endAfter) box.endAfter = async (seconds) => ({ endsAt: new Date(Date.now() + seconds * 1000) });
      });
      return { p, revoked };
    };
    const loose = make(false);
    const a = await localRouter(loose.p).create({ timeoutMinutes: 30 });
    await a.previewUrl(3000, { expiresInSeconds: 3600 });
    await a.previewUrl(3001, { expiresInSeconds: 30 });
    expect((await a.linger(60)).previews.revoked).toBe(1);
    expect(loose.revoked).toEqual([3000]);

    const ended = make(true);
    const b = await localRouter(ended.p).create({});
    await b.previewUrl(3000, { expiresInSeconds: 3600 });
    const r = await b.linger(60);
    expect(r.enforcedBy).toBe("provider");
    expect(ended.revoked).toEqual([]);
  });

  it("never runs the command that ends a sandbox on the machine running the tests", async () => {
    // Modal is a provider where linger ends the sandbox from inside. A test sandbox refuses that command.
    expect(SELF_END.modal).toMatch(/poweroff/);
    const p = new LocalProvider("modal");
    const sbx = await localRouter(p).create({ timeoutMinutes: 5 });
    const r = await sbx.linger(60, { previews: "keep" });
    expect(r.enforcedBy).toBe("create-timeout");
    expect(r.note).toMatch(/could not be started.*refused/);
  });

  it("checks its arguments", async () => {
    const sbx = await localRouter(new LocalProvider("vercel")).create({});
    await expect(sbx.linger(0)).rejects.toBeInstanceOf(RouterError);
    await expect(sbx.linger(Number.NaN)).rejects.toBeInstanceOf(RouterError);
    await expect(sbx.linger(10, { previews: "drop" as never })).rejects.toBeInstanceOf(RouterError);
  });
});

describe("suspend and resume", () => {
  const pausing = (id: "e2b" | "daytona") =>
    new LocalProvider(id, (box: LocalBox) => {
      box.pause = async () => void (box.paused = true);
    });

  it("pauses where the provider can, and resumes the same sandbox from a handle that is plain JSON", async () => {
    const p = pausing("e2b");
    const router = localRouter(p);
    const sbx = await router.create({});
    writeFileSync(join(p.boxes[0].home, "work.txt"), "half done\n");
    const handle = await sbx.suspend();
    expect(handle).toMatchObject({ kind: "paused", v: 1, id: sbx.id, provider: "e2b" });
    expect(p.boxes[0].paused).toBe(true);
    expect(p.boxes[0].dead).toBe(false);

    const back = await router.resume(JSON.parse(JSON.stringify(handle)) as Suspended);
    expect(back.id).toBe(sbx.id);
    expect(back.resumed).toEqual({ kind: "paused", from: "e2b" });
    expect(p.boxes).toHaveLength(1);
    expect((await back.exec("cat work.txt")).stdout).toBe("half done\n");
  });

  it("saves the folder and kills the sandbox where there is no pause, and resumes into a new one on the same provider", async () => {
    const modal = new LocalProvider("modal");
    const e2b = pausing("e2b");
    const router = localRouter(e2b, modal);
    const store = folderStore(dir());
    const sbx = await router.create({ timeoutMinutes: 10, ports: [3000], env: { API_KEY: "secret-value" }, metadata: { job: "42" } }, { provider: "modal" });
    const home = modal.boxes[0].home;
    writeFileSync(join(home, "work.txt"), "half done\n");
    writeFileSync(join(home, "big.log"), "x".repeat(1000));

    const handle = await sbx.suspend({ store, exclude: ["*.log"] });
    expect(handle).toMatchObject({ kind: "saved", v: 1, provider: "modal", sandbox: sbx.id, folder: expect.stringContaining(home), spec: { timeoutMinutes: 10, ports: [3000], metadata: { job: "42" } } });
    expect(JSON.stringify(handle)).not.toContain("secret-value");
    expect(modal.boxes[0].dead).toBe(true);

    const back = await router.resume(JSON.parse(JSON.stringify(handle)) as Suspended, { store, spec: { env: { API_KEY: "secret-value" } } });
    expect(back.provider).toBe("modal");
    expect(back.id).not.toBe(sbx.id);
    expect(back.resumed).toMatchObject({ kind: "saved", from: "modal", restored: { name: (handle as SavedSandbox).name } });
    expect(modal.specs[1]).toMatchObject({ timeoutMinutes: 10, ports: [3000], env: { API_KEY: "secret-value" } });
    expect(readFileSync(join(modal.boxes[1].home, "work.txt"), "utf8")).toBe("half done\n");
    expect(existsSync(join(modal.boxes[1].home, "big.log"))).toBe(false);
  });

  it("resumes a saved sandbox on another provider when its own cannot take it", async () => {
    const modal = new LocalProvider("modal");
    const vercel = new LocalProvider("vercel");
    const router = localRouter(modal, vercel);
    const store = folderStore(dir());
    const sbx = await router.create({}, { provider: "modal" });
    writeFileSync(join(modal.boxes[0].home, "work.txt"), "half done\n");
    const handle = await sbx.suspend({ store });
    modal.fail = true;
    const back = await router.resume(handle, { store });
    expect(back.provider).toBe("vercel");
    expect(back.attempts.map((a) => `${a.provider}:${a.ok}`)).toEqual(["modal:false", "vercel:true"]);
    expect(readFileSync(join(vercel.boxes[0].home, "work.txt"), "utf8")).toBe("half done\n");
  });

  it("can be told which way to go, and says what is missing", async () => {
    const e2b = pausing("e2b");
    const modal = new LocalProvider("modal");
    const router = localRouter(e2b, modal);
    const store = folderStore(dir());

    const a = await router.create({}, { provider: "e2b" });
    writeFileSync(join(e2b.boxes[0].home, "a.txt"), "a\n");
    const saved = await a.suspend({ kind: "saved", store, name: "chosen-name" });
    expect(saved).toMatchObject({ kind: "saved", name: "chosen-name" });
    expect(e2b.boxes[0].dead).toBe(true);
    expect(e2b.boxes[0].paused).toBe(false);

    const b = await router.create({}, { provider: "modal" });
    await expect(b.suspend()).rejects.toMatchObject({ code: "bad_request", message: expect.stringMatching(/modal has no pause.*pass store/) });
    await expect(b.suspend({ kind: "paused" })).rejects.toMatchObject({ code: "unsupported" });
    expect(modal.boxes[0].dead).toBe(false);

    await expect(router.resume(saved)).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("pass the store") });
    await expect(router.resume({ kind: "frozen" } as never)).rejects.toMatchObject({ code: "bad_request" });
    await expect(router.resume({ kind: "saved", v: 1, provider: "modal", sandbox: "x", at: "", name: "never-saved", folder: "/x", bytes: 1, spec: {} }, { store })).rejects.toThrow(/nothing is saved/);
  });

  it("asks for a folder where commands run in /", async () => {
    const modal = new LocalProvider("modal");
    const sbx = await localRouter(modal).create({});
    const exec = modal.boxes[0].exec.bind(modal.boxes[0]);
    modal.boxes[0].exec = (cmd, opts) => (cmd === "pwd" ? Promise.resolve({ exitCode: 0, stdout: "/\n", stderr: "", durationMs: 1 }) : exec(cmd, opts));
    await expect(sbx.suspend({ store: folderStore(dir()) })).rejects.toMatchObject({ code: "bad_request", message: expect.stringMatching(/run in \/.*pass path/) });
    expect(modal.boxes[0].dead).toBe(false);
  });

  it("leaves pause() as it was", async () => {
    const e2b = pausing("e2b");
    const sbx = await localRouter(e2b).create({});
    await sbx.pause();
    expect(e2b.boxes[0].paused).toBe(true);
    const plain = await localRouter(new LocalProvider("modal")).create({});
    await expect(plain.pause()).rejects.toMatchObject({ code: "unsupported" });
  });
});
