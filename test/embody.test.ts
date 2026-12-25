import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startFake, type Fake } from "@testmuai/embody-sdk/fake";
import { EmbodyProvider, embodyKey } from "../src/providers/embody.js";
import { computerHourly } from "../src/computers.js";

/** The provider's own fake backend: a local HTTP server with the real API's shapes and refusals. */
let fake: Fake;
let p: EmbodyProvider;
const calls = (id: string) => fake.machine(id)!.calls.filter((c) => c.method === "POST");
const lastBody = (id: string) => {
  const c = calls(id).at(-1)! as unknown as { path: string; body: unknown };
  return { path: c.path, body: typeof c.body === "string" || c.body instanceof Uint8Array ? JSON.parse(Buffer.from(c.body as Uint8Array).toString()) : c.body };
};

beforeAll(async () => {
  fake = await startFake({ timings: { queueMs: 1, provisionMs: 5 } });
});
afterAll(() => fake.close());
beforeEach(() => {
  const { username, accessKey } = fake.credentials("alice");
  p = new EmbodyProvider(username, accessKey, { baseUrl: fake.url });
});

describe("TestMu Embody computers", () => {
  it("needs both the username and the access key", async () => {
    expect(new EmbodyProvider("u", "").configured()).toBe(false);
    expect(new EmbodyProvider("", "k").configured()).toBe(false);
    expect(p.configured()).toBe(true);
    await expect(new EmbodyProvider("u", "").createComputer({})).rejects.toThrow(/LT_USERNAME and LT_ACCESS_KEY/);
    expect(p.computerOs.every((os) => computerHourly("embody", os)! > 0)).toBe(true);
  });

  it("refuses what it can't give", async () => {
    await expect(p.createComputer({ os: "windows" })).rejects.toThrow(/no windows computers/);
    await expect(p.createComputer({ os: "linux", screen: { width: 800, height: 600 } })).rejects.toThrow(/screen size/);
    await expect(p.createComputer({ os: "android", arch: "arm64" })).rejects.toThrow(/architecture/);
  });

  it("carries the HTTP status of a refused key", async () => {
    await expect(new EmbodyProvider("nobody", "wrong", { baseUrl: fake.url }).createComputer({})).rejects.toMatchObject({ provider: "embody", status: 401 });
  });

  it("Linux: clicks, keys, shell and files", async () => {
    const c = await p.createComputer({ os: "linux", name: "agent" });
    const shot = await c.act({ action: "screenshot" });
    expect(shot).toMatchObject({ ok: true, frameId: 1 });
    expect(shot.mime).toMatch(/^image\//);

    const screen = (await c.info()).screen!;
    const scale = screen.width / shot.width!;
    expect(await c.act({ action: "left_click", coordinate: [100, 50], noScreenshot: true })).toEqual({ action: "left_click", ok: true });
    expect(lastBody(c.nativeId)).toMatchObject({ path: "/input", body: { action: "click", x: Math.round(100 * scale), y: Math.round(50 * scale) } });
    await c.act({ action: "key", text: "ctrl+Return", noScreenshot: true });
    expect(lastBody(c.nativeId).body).toMatchObject({ action: "key", keys: "ctrl+enter" });
    for (const action of ["right_click", "double_click"] as const) {
      expect(await c.act({ action, coordinate: [100, 50], noScreenshot: true })).toMatchObject({ ok: true });
      expect(lastBody(c.nativeId).body).toMatchObject({ action });
    }
    await c.act({ action: "scroll", scrollDirection: "up", scrollAmount: 4, noScreenshot: true });
    expect(lastBody(c.nativeId).body).toMatchObject({ action: "scroll", amount: -4 });

    for (const a of [
      { action: "left_click_drag", startCoordinate: [1, 1], coordinate: [2, 2] },
      { action: "triple_click", coordinate: [1, 1] },
      { action: "zoom" },
      { action: "scroll", scrollDirection: "left" },
      { action: "left_click", coordinate: [1, 1], modifier: "ctrl" },
      { action: "left_click" },
    ] as const) {
      expect(await c.act(a as never), a.action).toMatchObject({ ok: false, error: expect.any(String) });
    }

    expect(await c.exec("echo hi")).toEqual({ exitCode: 0, stdout: "hi\n", stderr: "" });
    expect((await c.exec("exit 3")).exitCode).toBe(3);
    const bytes = new Uint8Array([0, 255, 10, 13, 128]);
    await c.writeFile("/tmp/b.bin", bytes);
    expect(new Uint8Array(await c.readFile("/tmp/b.bin"))).toEqual(bytes);
    await expect(c.readFile("/tmp/none")).rejects.toMatchObject({ provider: "embody", status: 404 });
    await c.delete();
  });

  it("a batch stops at the first error and only its last action has a screenshot", async () => {
    const c = await p.createComputer({});
    const ok = await c.actBatch([{ action: "type", text: "a" }, { action: "key", text: "Tab" }]);
    expect(ok.map((r) => !!r.imageB64)).toEqual([false, true]);
    const bad = await c.actBatch([{ action: "zoom" }, { action: "type", text: "a" }]);
    expect(bad).toHaveLength(1);
    await c.delete();
  });

  it("Android: long press, swipe, a double tap in one shell line", async () => {
    const c = await p.createComputer({ os: "android" });
    await c.act({ action: "screenshot" });
    expect(await c.act({ action: "left_click", coordinate: [10, 10], duration: 1 })).toMatchObject({ ok: true });
    await c.act({ action: "left_click_drag", startCoordinate: [10, 400], coordinate: [10, 100], noScreenshot: true });
    expect(lastBody(c.nativeId).body).toMatchObject({ action: "swipe" });
    await c.act({ action: "right_click", coordinate: [10, 10], noScreenshot: true });
    expect(lastBody(c.nativeId).body).toMatchObject({ action: "right_click" });
    // The fake's shell has no `input`, so a failed tap must come back as an error...
    expect(await c.act({ action: "double_click", coordinate: [10, 10], noScreenshot: true })).toMatchObject({ ok: false, error: expect.stringMatching(/input tap failed/) });
    // ...and one that ran as ok.
    const exec = vi.spyOn((c as any).lease.process, "exec").mockResolvedValue({ exit_code: 0, stdout: "", stderr: "" });
    expect(await c.act({ action: "double_click", coordinate: [10, 10], noScreenshot: true })).toMatchObject({ ok: true });
    expect(exec.mock.calls[0]![0]).toMatch(/^input tap (\d+ \d+) && sleep 0\.1 && input tap \1$/);
    expect(await c.act({ action: "triple_click", coordinate: [10, 10], noScreenshot: true })).toMatchObject({ ok: true });
    expect((exec.mock.calls[1]![0] as string).match(/input tap/g)).toHaveLength(3);
    exec.mockRestore();
    expect(await c.act({ action: "mouse_move", coordinate: [1, 1] })).toMatchObject({ ok: false });
    await c.delete();
  });

  it("iOS: drives the simulator, not the Mac around it", async () => {
    const c = await p.createComputer({ os: "ios" });
    expect(await c.act({ action: "left_click", coordinate: [20, 20], noScreenshot: true })).toMatchObject({ ok: true });
    expect(lastBody(c.nativeId)).toMatchObject({ path: "/sim/input", body: { action: "tap" } });
    expect(await c.act({ action: "right_click", coordinate: [20, 20], noScreenshot: true })).toMatchObject({ ok: true });
    expect(lastBody(c.nativeId).body).toMatchObject({ action: "long_press" });
    expect(await c.act({ action: "double_click", coordinate: [20, 20], noScreenshot: true })).toMatchObject({ ok: true });
    expect(lastBody(c.nativeId).body).toMatchObject({ action: "double_tap" });
    expect(await c.act({ action: "key", text: "Return", noScreenshot: true })).toMatchObject({ ok: true });
    expect(lastBody(c.nativeId).body).toMatchObject({ action: "type", text: "\n" });
    await c.act({ action: "scroll", scrollDirection: "down", scrollAmount: 50, noScreenshot: true });
    const { screen } = await c.info();
    const swipe = calls(c.nativeId).map((x) => x as unknown as { body: any }).map((x) => (Buffer.isBuffer(x.body) || typeof x.body === "string" ? JSON.parse(x.body.toString()) : x.body)).find((b) => b?.action === "swipe");
    expect(swipe.to_y).toBeLessThan(swipe.y);
    expect(swipe.to_y).toBeGreaterThanOrEqual(Math.floor(screen!.height * 0.1));
    expect(await c.act({ action: "key", text: "Tab" })).toMatchObject({ ok: false, error: expect.stringMatching(/only Return and Home/) });
    expect((await p.connectComputer(c.nativeId)).nativeId).toBe(c.nativeId);
    await c.delete();
  });

  it("gives the same user the same machine until it ends", async () => {
    const a = await p.createComputer({ externalUserId: "u_42" });
    expect((await a.info()).externalUserId).toBe("u_42");
    expect((await p.createComputer({ externalUserId: "u_42" })).nativeId).toBe(a.nativeId);
    const phone = await p.createComputer({ externalUserId: "u_42", os: "android" });
    expect(phone.nativeId).not.toBe(a.nativeId);
    await a.delete();
    await a.delete(); // safe to repeat
    await expect(p.connectComputer(a.nativeId)).rejects.toMatchObject({ status: 404 });
    const b = await p.createComputer({ externalUserId: "u_42" });
    expect(b.nativeId).not.toBe(a.nativeId);
    await Promise.all([b.delete(), phone.delete()]);
  });

  it("maps xdotool key names", () => {
    expect(embodyKey("BackSpace", "linux")).toBe("backspace");
    expect(embodyKey("Control_L+a", "android")).toBe("ctrl+a");
    expect(embodyKey("super", "android")).toBe("home");
    expect(embodyKey("Home", "ios")).toBe("home");
    expect(() => embodyKey("ctrl+a", "ios")).toThrow();
  });
});
