import { ProviderError } from "../types.js";
import { optionalImport, timeoutError, toBytes } from "../util.js";
import type {
  ActionResult,
  ComputerAction,
  ComputerInfo,
  ComputerOs,
  ComputerProvider,
  ComputerSpec,
  ProviderComputer,
} from "../computers.js";

/**
 * TestMu Embody: Linux desktops, Android emulators and iPhone simulators, leased by the minute
 * through `@testmuai/embody-sdk` (plain HTTPS; Basic auth with the account's username and access key).
 * Docs: https://github.com/LambdaTest/embody/blob/main/sdk/README.md (the SDK needs Node 22.18 or later)
 *
 * One computer is one lease. A lease always ends by itself: at its TTL (30 min unless `ttlSeconds`
 * says otherwise) or after 10 idle minutes (`idleTimeoutSeconds`), and the machine is then wiped.
 * Embody also leases macOS desktops and real phones; those are not routed here.
 *
 * Canonical action mapping (coordinates are in the last screenshot's frame and scaled to the screen):
 *
 *   left_click             tap; with `duration` (s) > 0 a long press (iOS: that long; Android: fixed 800 ms)
 *   right_click            right click | long press on phones
 *   double_click           Linux and iOS natively; Android 2 taps in one shell line
 *   triple_click           Android only (3 taps in one shell line)
 *   mouse_move             Linux only
 *   left_click_drag        phones only (the Linux desktop has no drag)
 *   scroll                 Linux and Android up/down in steps; iOS a swipe of steps x 100 points
 *   type                   text (Android: printable ASCII only)
 *   key                    xdotool-style chords on Linux and Android; iOS has only Return and Home
 *   wait                   sleep `duration` seconds (default 1)
 *   anything else          error result
 */
export class EmbodyProvider implements ComputerProvider {
  readonly id = "embody";
  readonly computerOs: ComputerOs[] = ["linux", "android", "ios"];
  private sdk?: Promise<EmbodyClient>;

  constructor(
    private username = process.env.LT_USERNAME,
    private accessKey = process.env.LT_ACCESS_KEY,
    private opts: {
      /** The longest the machine lives: 60 to 21600, default 1800. A free account's maximum is 1800. */
      ttlSeconds?: number;
      /** Ends the machine after this long without a call: 60 up to the TTL, default 600. */
      idleTimeoutSeconds?: number;
      baseUrl?: string;
    } = {},
  ) {}

  configured(): boolean {
    return !!this.username && !!this.accessKey;
  }

  private client(): Promise<EmbodyClient> {
    if (!this.configured()) return Promise.reject(err("LT_USERNAME and LT_ACCESS_KEY are not set"));
    this.sdk ??= optionalImport<EmbodyModule>("@testmuai/embody-sdk", "embody").then(
      (mod) => new mod.Client({ username: this.username, accessKey: this.accessKey, ...(this.opts.baseUrl ? { baseUrl: this.opts.baseUrl } : {}) }),
    );
    return this.sdk;
  }

  async createComputer(spec: ComputerSpec): Promise<ProviderComputer> {
    const os = spec.os ?? "linux";
    const template = TEMPLATES[os];
    if (!template) throw err(`no ${os} computers (embody offers linux, android and ios)`);
    if (spec.screen) throw err("the screen size can't be chosen");
    if (spec.arch) throw err("the CPU architecture can't be chosen");
    const client = await this.client();
    const label = spec.externalUserId ? { externalUserId: spec.externalUserId } : undefined;
    try {
      const existing = label && (await find(client, os, label.externalUserId));
      const lease = existing
        ? await client.leases.get(existing)
        : await client.leases.create({
            template,
            ...(spec.name ? { name: spec.name } : {}),
            ...(label ? { labels: label } : {}),
            ...(this.opts.ttlSeconds ? { ttlSeconds: this.opts.ttlSeconds } : {}),
            ...(this.opts.idleTimeoutSeconds ? { idleTimeoutSeconds: this.opts.idleTimeoutSeconds } : {}),
          });
      await lease.waitUntilReady();
      if (!lease.ready) throw err(`lease ${lease.id} is still ${lease.state}`);
      return new EmbodyComputer(os, lease);
    } catch (e) {
      throw wrap(e);
    }
  }

  async connectComputer(nativeId: string): Promise<ProviderComputer> {
    const client = await this.client();
    try {
      const lease = await client.leases.get(nativeId);
      const os = osOf(lease);
      if (!os) throw err(`${nativeId} is a ${lease.kind} lease, which isn't routed here`, 400);
      if (OVER.has(lease.state)) throw err(`lease ${nativeId} has ended`, 404);
      return new EmbodyComputer(os, lease);
    } catch (e) {
      throw wrap(e);
    }
  }
}

type EmbodyModule = typeof import("@testmuai/embody-sdk");
type EmbodyClient = InstanceType<EmbodyModule["Client"]>;
type Lease = Awaited<ReturnType<EmbodyClient["leases"]["get"]>>;

const TEMPLATES: Partial<Record<ComputerOs, string>> = { linux: "ubuntu", android: "android-emulator", ios: "ios-simulator" };
const OVER = new Set(["releasing", "ended", "failed"]);
/** Leases are listed newest first, 50 a page; a live one can't be far back. */
const LIST_PAGES = 5;
const IOS_POINTS_PER_STEP = 100;

function osOf(lease: Lease): ComputerOs | undefined {
  if (lease.kind === "linux") return "linux";
  if (lease.kind === "android-emulator") return "android";
  // An iPhone simulator is a Mac with the simulator booted; a plain macOS desktop has no `simulator`.
  if (lease.kind === "macos" && lease.view.simulator) return "ios";
  return undefined;
}

async function find(client: EmbodyClient, os: ComputerOs, externalUserId: string): Promise<string | undefined> {
  let before: string | undefined;
  for (let i = 0; i < LIST_PAGES; i++) {
    const page = await client.leases.list(before ? { before } : {});
    const hit = page.leases.find((l) => l.view.labels?.externalUserId === externalUserId && l.template === TEMPLATES[os] && !OVER.has(l.state));
    if (hit) return hit.id;
    before = page.nextBefore;
    if (!before) return undefined;
  }
  return undefined;
}

class EmbodyComputer implements ProviderComputer {
  readonly nativeId: string;
  private frame = 0;
  /** Screen units per pixel of the last screenshot, and the screen's own size. */
  private last?: { scale: number; screen: { width: number; height: number } };

  constructor(
    readonly os: ComputerOs,
    private lease: Lease,
  ) {
    this.nativeId = lease.id;
  }

  private get target() {
    return this.os === "ios" ? ("simulator" as const) : ("screen" as const);
  }

  async info(): Promise<ComputerInfo> {
    try {
      await this.lease.refresh();
    } catch (e) {
      throw wrap(e);
    }
    const info: ComputerInfo = {
      id: this.nativeId,
      os: this.os,
      status: this.lease.state,
      externalUserId: this.lease.view.labels?.externalUserId ?? null,
    };
    if (this.lease.ready) {
      const at = await this.view().catch(() => undefined);
      if (at) info.screen = { ...at.screen };
    }
    return info;
  }

  async act(a: ComputerAction): Promise<ActionResult> {
    try {
      await this.perform(a);
      if (a.noScreenshot && a.action !== "screenshot") return { action: a.action, ok: true };
      const s = await this.shot();
      return { action: a.action, ok: true, frameId: ++this.frame, imageB64: Buffer.from(s.data).toString("base64"), mime: s.mimeType, width: s.width, height: s.height };
    } catch (e) {
      return { action: a.action, ok: false, error: (e as Error)?.message ?? String(e) };
    }
  }

  /** Runs in order and stops at the first error; only the last action returns a screenshot. */
  async actBatch(actions: ComputerAction[]): Promise<ActionResult[]> {
    const out: ActionResult[] = [];
    for (const [i, a] of actions.entries()) {
      const r = await this.act(i === actions.length - 1 ? a : { ...a, noScreenshot: true });
      out.push(r);
      if (!r.ok) break;
    }
    return out;
  }

  private async shot() {
    const s = await this.lease.look({ target: this.target, tree: false });
    this.last = { scale: s.scale, screen: s.screen };
    return s;
  }

  private async view() {
    if (!this.last) await this.shot();
    return this.last!;
  }

  private async point(c: [number, number] | undefined, what: string): Promise<[number, number]> {
    if (!c) throw new Error(`${what} needs coordinate`);
    const { scale } = await this.view();
    return [Math.round(c[0] * scale), Math.round(c[1] * scale)];
  }

  private async perform(a: ComputerAction): Promise<void> {
    const { input } = this.lease;
    const on = { target: this.target };
    if (a.modifier) throw new Error(`${a.action} with a modifier isn't supported on embody`);
    switch (a.action) {
      case "screenshot":
        return;
      case "left_click": {
        const [x, y] = await this.point(a.coordinate, a.action);
        if (!a.duration) return input.tap(x, y, on);
        if (this.os === "linux") throw new Error("the Linux desktop has no long press");
        return input.longPress(x, y, seconds(a.duration) * 1000, on);
      }
      case "right_click": {
        const [x, y] = await this.point(a.coordinate, a.action);
        return input.send({ action: "right_click", x, y }, on);
      }
      case "double_click": {
        const [x, y] = await this.point(a.coordinate, a.action);
        return this.os === "android" ? this.taps(x, y, 2) : input.doubleTap(x, y, on);
      }
      case "triple_click": {
        if (this.os !== "android") break;
        const [x, y] = await this.point(a.coordinate, a.action);
        return this.taps(x, y, 3);
      }
      case "mouse_move": {
        if (this.os !== "linux") throw new Error("mouse_move: a touchscreen has no hover; tap or swipe instead");
        const [x, y] = await this.point(a.coordinate, a.action);
        return input.send({ action: "move", x, y });
      }
      case "left_click_drag": {
        if (this.os === "linux") throw new Error("the Linux desktop has no drag");
        const [x1, y1] = await this.point(a.startCoordinate, "left_click_drag's startCoordinate");
        const [x2, y2] = await this.point(a.coordinate, a.action);
        return input.swipe(x1, y1, x2, y2, a.duration ? seconds(a.duration) * 1000 : undefined, on);
      }
      case "scroll":
        return this.scroll(a);
      case "type":
        if (!a.text) throw new Error("type needs text");
        return input.type(a.text, on);
      case "key": {
        if (!a.text) throw new Error("key needs text");
        // xdotool accepts several space-separated chords: "ctrl+a BackSpace".
        const keys = a.text.trim().split(/\s+/).map((c) => embodyKey(c, this.os));
        for (let n = 0; n < Math.max(1, a.repeat ?? 1); n++) {
          for (const k of keys) await (k === "\n" ? input.type(k, on) : input.key(k, on));
        }
        return;
      }
      case "wait":
        await new Promise((r) => setTimeout(r, seconds(a.duration ?? 1) * 1000));
        return;
    }
    throw new Error(`${a.action} isn't supported on embody's ${this.os} computers`);
  }

  private async scroll(a: ComputerAction): Promise<void> {
    const dir = a.scrollDirection;
    if (!dir) throw new Error("scroll needs scrollDirection");
    const { screen } = await this.view();
    const [x, y] = a.coordinate ? await this.point(a.coordinate, "scroll") : [Math.round(screen.width / 2), Math.round(screen.height / 2)];
    const steps = Math.max(1, Math.round(a.scrollAmount ?? 3));
    if (this.os !== "ios") {
      if (dir === "left" || dir === "right") throw new Error(`embody's ${this.os} computers scroll only up and down`);
      return this.lease.input.scroll(x, y, dir === "down" ? steps : -steps);
    }
    // The finger moves against the scroll, and stays off the edges, where iOS has its own gestures.
    const move = steps * IOS_POINTS_PER_STEP * (dir === "down" || dir === "right" ? -1 : 1);
    const inside = (v: number, size: number) => Math.round(Math.min(size * 0.9, Math.max(size * 0.1, v)));
    const vertical = dir === "up" || dir === "down";
    await this.lease.input.swipe(x, y, vertical ? x : inside(x + move, screen.width), vertical ? inside(y + move, screen.height) : y, 300, { target: "simulator" });
  }

  /** One shell line, 100 ms apart: Android wants 40 to 300 ms between taps, and separate calls or no pause miss that. */
  private async taps(x: number, y: number, n: number): Promise<void> {
    const r = await this.lease.process.exec(Array(n).fill(`input tap ${x} ${y}`).join(" && sleep 0.1 && "));
    if (r.exit_code !== 0) throw new Error(`input tap failed: ${r.stderr || r.stdout}`);
  }

  /** The machine picks the encoding (JPEG today), so another format is refused rather than mislabelled. */
  async screenshot(opts: { format?: "png" | "jpeg"; quality?: number } = {}): Promise<Uint8Array> {
    const s = await this.shot().catch((e) => {
      throw wrap(e);
    });
    if (opts.format && s.mimeType !== `image/${opts.format}`) throw err(`screenshots come as ${s.mimeType}, not ${opts.format}`);
    return s.data;
  }

  /** Linux: bash. Android: `adb shell`. iOS: the shell of the Mac that runs the simulator (`xcrun simctl ... booted`). */
  async exec(command: string, timeoutSeconds = 30) {
    const limit = Math.min(600, Math.max(1, Math.ceil(timeoutSeconds)));
    let r;
    try {
      r = await this.lease.process.exec(command, { timeoutSeconds: limit });
    } catch (e) {
      throw wrap(e);
    }
    if (r.timed_out) throw timeoutError("embody", limit);
    return { exitCode: r.exit_code, stdout: r.stdout, stderr: r.output_truncated ? `${r.stderr}\n[embody: output truncated]` : r.stderr };
  }

  /** iOS: files on the Mac that runs the simulator. */
  async readFile(path: string): Promise<Uint8Array> {
    try {
      return await this.lease.fs.read(path);
    } catch (e) {
      throw wrap(e);
    }
  }

  async writeFile(path: string, content: string | Uint8Array): Promise<void> {
    try {
      await this.lease.fs.write(path, toBytes(content));
    } catch (e) {
      throw wrap(e);
    }
  }

  // No sleep() or viewer(): a lease can't be paused, and its live view needs the account's own sign-in.

  async delete(): Promise<void> {
    try {
      await this.lease.release();
    } catch (e) {
      if ((e as { status?: unknown })?.status !== 404) throw wrap(e);
    }
  }
}

/** xdotool names (lowercased) to Embody's, where they differ. */
const KEYS: Record<string, string> = {
  return: "enter",
  kp_enter: "enter",
  back_space: "backspace",
  esc: "escape",
  xf86back: "back",
  xf86homepage: "home",
  control: "ctrl",
  control_l: "ctrl",
  control_r: "ctrl",
  shift_l: "shift",
  shift_r: "shift",
  alt_l: "alt",
  option: "alt",
  command: "cmd",
};

/** @internal "ctrl+Return" -> "ctrl+enter". On iOS, Return is typed as a newline and Home is the only button. */
export function embodyKey(chord: string, os: ComputerOs): string {
  const parts = chord.split("+").filter(Boolean).map((p) => KEYS[p.toLowerCase()] ?? p.toLowerCase());
  if (parts.length === 0) throw new Error(`empty key "${chord}"`);
  const key = parts.join("+");
  if (os === "linux") return key;
  if (key === "super" || key === "super_l") return "home";
  if (os === "android") return key;
  if (key === "enter") return "\n";
  if (key === "home") return key;
  throw new Error(`the iPhone simulator has no "${chord}" key: only Return and Home (use type for text)`);
}

function err(message: string, status?: number): ProviderError {
  return new ProviderError("embody", message, status);
}

function wrap(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e;
  const status = (e as { status?: unknown })?.status;
  // The SDK says 0 when no answer came.
  return err((e as Error)?.message ?? String(e), typeof status === "number" && status > 0 ? status : undefined);
}

function seconds(n: number): number {
  if (!(n >= 0 && n <= 100)) throw new Error("duration must be 0 to 100 seconds");
  return n;
}
