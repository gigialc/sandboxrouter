import type { FileBox, Mover } from "./move.js";
import { expireGates } from "./preview.js";
import { recoverSandbox, saveFiles, type RestoreOptions, type RestoreResult, type SaveOptions, type SaveStore } from "./save.js";
import type { Spawned, SpawnOptions } from "./spawn.js";
import { RouterError, type ExecOptions, type ExecResult, type ProviderId, type RouteOptions, type SandboxSpec } from "./types.js";

/**
 * Who ends a lingering sandbox:
 * - "provider": the provider was told the new lifetime and ends the sandbox itself.
 * - "sandbox": a command left running inside the sandbox ends it (only on providers where that was seen to work).
 * - "create-timeout": nothing could be changed, so the lifetime it was created with (`timeoutMinutes`)
 *   still applies, which is not the time asked for. What a provider does when that runs out is its
 *   adapter's mapping of `timeoutMinutes` (most delete the sandbox, a few put it to sleep).
 * - "none": nothing known will end it. Call `kill()`.
 */
export type EnforcedBy = "provider" | "sandbox" | "create-timeout" | "none";

export interface LingerOptions {
  /**
   * "expire" (default): preview links stop when the linger time is up, even where the sandbox
   * itself lives longer. Gate links are given the new expiry inside the sandbox (never a later one);
   * a provider-issued link made by this sandbox object that would outlive a sandbox nothing ends
   * in time is revoked now. "keep": links are left as they are.
   */
  previews?: "expire" | "keep";
}

/** What `linger` arranged: read `endsAt` and `enforcedBy`, they say what will really happen. */
export interface Lingering {
  /** The seconds asked for. */
  seconds: number;
  /** When the sandbox will end by itself (ISO), or null when nothing known will end it. */
  endsAt: string | null;
  enforcedBy: EnforcedBy;
  /** Why a stronger way was not used, when one was tried or is missing. */
  note?: string;
  /** Preview links dealt with: gates given the new expiry, provider-issued links revoked now. */
  previews: { gates: number; revoked: number };
}

/** A provider-issued preview link the sandbox object knows about. */
export interface IssuedLink {
  expiresAt: Date;
  revoke(): Promise<void>;
}

/** What linger needs from a sandbox. `RoutedSandbox` hands this in. */
export interface LingerBox {
  readonly provider: string;
  exec(cmd: string, opts?: ExecOptions): Promise<ExecResult>;
  spawn(cmd: string, opts?: SpawnOptions): Promise<Spawned>;
  endAfter?: (seconds: number) => Promise<{ endsAt: Date }>;
  /** When the lifetime given at create runs out (ISO), when known. */
  createEndsAt?: string;
  links?: IssuedLink[];
}

/**
 * Run inside the sandbox to end it: power the machine off, as root where that is possible, and if
 * that does nothing end its first process. Each step that works never returns.
 */
const END_FROM_INSIDE = [
  `s() { if [ "$(id -u)" = 0 ]; then "$@"; elif command -v sudo > /dev/null 2>&1; then sudo -n "$@"; else "$@"; fi; }`,
  "s poweroff -f > /dev/null 2>&1",
  "sleep 3",
  "s sh -c 'echo 1 > /proc/sys/kernel/sysrq; echo o > /proc/sysrq-trigger' > /dev/null 2>&1",
  "sleep 3",
  "s halt -f -p > /dev/null 2>&1",
  "sleep 3",
  "s kill -TERM 1 > /dev/null 2>&1",
  "sleep 3",
  "s kill -KILL 1 > /dev/null 2>&1",
].join("\n");

/**
 * Providers where a sandbox ends for good when a command inside it runs this. A provider is listed
 * only after that was seen on a real account (2026-12-04): the sandbox stopped answering and the
 * provider itself then reported it as not found. Tried and left out: Vercel, Maritime, Sail and
 * Tensorlake (the machine stops answering, but the provider reports an error, not an ended
 * sandbox), Freestyle and Agent37 (the sandbox kept running). There linger falls back to the
 * lifetime given at create.
 */
export const SELF_END: Partial<Record<ProviderId, string>> = { modal: END_FROM_INSIDE, cloudflare: END_FROM_INSIDE };

/** Seconds a linger may ask for: up to a day. */
export const MAX_LINGER_SECONDS = 86_400;

/**
 * Keep a sandbox for `seconds` more, then have it end by itself, with no client alive. In order:
 * the provider's own lifetime setting where it can be changed after create, a command inside the
 * sandbox where that is known to end it, else the lifetime it was created with. The result says
 * which, and when: it never claims an end nobody enforces.
 */
export async function lingerSandbox(box: LingerBox, seconds: number, opts: LingerOptions = {}, selfEnd: string | undefined = SELF_END[box.provider as ProviderId]): Promise<Lingering> {
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > MAX_LINGER_SECONDS) throw new RouterError(`linger takes a number of seconds from 1 to ${MAX_LINGER_SECONDS}`, [], "bad_request");
  if (opts.previews !== undefined && opts.previews !== "expire" && opts.previews !== "keep") throw new RouterError('previews must be "expire" or "keep"', [], "bad_request");
  const asked = Date.now() + seconds * 1000;
  const notes: string[] = [];
  let endsAt: string | null = null;
  let enforcedBy: EnforcedBy = "none";

  if (box.endAfter) {
    try {
      endsAt = (await box.endAfter(seconds)).endsAt.toISOString();
      enforcedBy = "provider";
    } catch (error) {
      notes.push(`${box.provider} refused the new lifetime (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  if (enforcedBy === "none" && selfEnd) {
    try {
      // Left running in the sandbox, detached from this process: it needs no client to fire.
      const cmd = await box.spawn(`sleep ${Math.ceil(seconds)}\n${selfEnd}`, { keep: true });
      cmd.detach();
      endsAt = new Date(asked).toISOString();
      enforcedBy = "sandbox";
    } catch (error) {
      notes.push(`the command that ends the sandbox from inside could not be started (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  if (enforcedBy === "none") {
    if (!box.endAfter && !selfEnd) notes.push(`${box.provider} has no way to change a sandbox's lifetime after create that this SDK knows of`);
    if (box.createEndsAt) {
      endsAt = box.createEndsAt;
      enforcedBy = "create-timeout";
      notes.push(`the lifetime it was created with (timeoutMinutes) still applies and runs out then, not ${Math.ceil(seconds)} s from now: call kill() to end it sooner`);
    } else {
      notes.push("its create lifetime is not known here either (it was not created by this router): call kill() to end it");
    }
  }

  const previews = { gates: 0, revoked: 0 };
  if (opts.previews !== "keep") {
    previews.gates = await expireGates(box, seconds).catch(() => 0);
    // A provider-issued link cannot be given a new expiry. It ends with the sandbox when that ends in
    // time; when it would not, it is revoked now.
    const inTime = endsAt !== null && Date.parse(endsAt) <= asked + 60_000;
    for (const link of [...(box.links ?? [])]) {
      if (link.expiresAt.getTime() <= asked || inTime) continue;
      await link.revoke().then(() => previews.revoked++, () => {});
    }
  }
  return { seconds, endsAt, enforcedBy, ...(notes.length ? { note: notes.join("; ") } : {}), previews };
}

/**
 * What `suspend` returns: plain JSON, enough to bring the work back with `router.resume`.
 *
 * `kind` says what was kept, and the two are not the same thing:
 * - "paused": the provider put the sandbox to sleep. Its whole disk is kept, and on most providers
 *   its memory and running processes too (on some, pause is a stop: the disk is kept, processes end).
 *   Resume wakes that same sandbox.
 * - "saved": the provider has no pause, so the working folder was packed into your store and the
 *   sandbox was killed. Only that folder is kept: running processes, memory, env vars, and anything
 *   installed outside the folder (system packages) are gone. Resume starts a new sandbox and puts
 *   the folder back.
 */
export type Suspended = PausedSandbox | SavedSandbox;

export interface PausedSandbox {
  kind: "paused";
  v: 1;
  /** The sandbox's routed id (`provider:nativeId`): `router.resume` wakes it. */
  id: string;
  provider: string;
  /** When it was suspended (ISO). */
  at: string;
}

export interface SavedSandbox {
  kind: "saved";
  v: 1;
  /** The provider the sandbox was on: resume tries it first. */
  provider: string;
  /** The id of the sandbox that was killed. */
  sandbox: string;
  at: string;
  /** The save's name in the store. */
  name: string;
  /** The folder that was saved. */
  folder: string;
  /** Size of the packed folder. */
  bytes: number;
  /** The spec the sandbox was created with (image, size, ports, lifetime; empty when this router did not create it), without `env`: env values are often secrets and a handle gets stored and logged. Pass `spec.env` to resume. */
  spec: Omit<SandboxSpec, "env">;
}

export interface SuspendOptions extends Omit<SaveOptions, "name"> {
  /** Where the folder goes when the provider has no pause (`folderStore(dir)`, or anything with put/get/delete). Not used for a native pause. */
  store?: SaveStore;
  /** Force one way: "saved" to save the folder even where the provider can pause, "paused" to fail where it can't. */
  kind?: "paused" | "saved";
  /** The save's name in the store. Default: the sandbox's id. */
  name?: string;
}

export interface ResumeOptions extends RouteOptions, RestoreOptions {
  /** The store the folder was saved to. Needed for a "saved" handle. */
  store?: SaveStore;
  /** Changes to the saved spec for the new sandbox, e.g. `env`. Not used for a "paused" handle. */
  spec?: SandboxSpec;
}

/** How a resume went. */
export interface Resumed {
  kind: "paused" | "saved";
  /** The provider the suspended sandbox was on. */
  from: string;
  /** Set for "saved": the folder put back into the new sandbox. */
  restored?: RestoreResult;
}

/** What suspend needs from a sandbox. */
export interface SuspendBox extends FileBox {
  readonly canPause: boolean;
  pause(): Promise<void>;
  readonly spec?: SandboxSpec;
}

/**
 * Put a sandbox to sleep keeping its work, on any provider. With a native pause the provider keeps
 * the sandbox; without one the working folder is saved to `store` and the sandbox is killed. The
 * handle's `kind` says which happened.
 */
export async function suspendSandbox(box: SuspendBox, opts: SuspendOptions = {}): Promise<Suspended> {
  const { store, kind: asked, ...save } = opts;
  if (asked !== undefined && asked !== "paused" && asked !== "saved") throw new RouterError('kind must be "paused" or "saved"', [], "bad_request");
  const kind = asked ?? (box.canPause ? "paused" : "saved");
  if (kind === "paused") {
    if (!box.canPause) throw new RouterError(`${box.provider} does not support pause: suspend without kind saves the working folder to a store`, [], "unsupported");
    // What was just written is on disk before the provider takes its snapshot.
    await box.exec("sync", { timeoutSeconds: 60 }).catch(() => {});
    await box.pause();
    return { kind: "paused", v: 1, id: box.id, provider: box.provider, at: new Date().toISOString() };
  }
  if (!store) {
    throw new RouterError(
      `${box.canPause ? "a saved suspend" : `${box.provider} has no pause, so suspend saves the working folder and kills the sandbox: it`} needs somewhere to put the folder; pass store (folderStore(dir), or your own put/get/delete)`,
      [],
      "bad_request",
    );
  }
  const saved = await saveFiles(box, store, save).catch((error: unknown) => {
    // A sandbox whose commands run in / (Modal's stock image) has no working folder to save whole.
    if (save.path === undefined && error instanceof RouterError && /whole filesystem/.test(error.message)) {
      throw new RouterError(`commands on ${box.provider} run in /, which can't be saved whole: pass path, the folder your work is in`, [], "bad_request");
    }
    throw error;
  });
  const { env: _env, ...spec } = box.spec ?? {};
  const handle: SavedSandbox = {
    kind: "saved",
    v: 1,
    provider: box.provider,
    sandbox: box.id,
    at: saved.at,
    name: saved.name,
    folder: saved.folder,
    bytes: saved.bytes,
    spec,
  };
  try {
    await box.kill();
  } catch (error) {
    throw new RouterError(
      `the folder was saved as "${saved.name}", but ${box.provider} did not kill the sandbox (${error instanceof Error ? error.message : String(error)}): kill it, then resume with ${JSON.stringify(handle)}`,
      [],
      "all_failed",
    );
  }
  return handle;
}

/** What resume needs from a router. */
export interface Resumer<B extends FileBox> extends Mover<B> {
  get(id: string): Promise<B>;
}

/**
 * Bring a suspended sandbox back from its handle. "paused": the same sandbox, woken. "saved": a new
 * sandbox with the saved folder in it, on the provider it was on when that provider can take it,
 * on another one otherwise.
 */
export async function resumeSandbox<B extends FileBox>(router: Resumer<B>, handle: Suspended, opts: ResumeOptions = {}): Promise<B & { resumed: Resumed }> {
  const h = handle as Partial<PausedSandbox> & Partial<SavedSandbox>;
  if (!h || typeof h !== "object" || typeof h.provider !== "string" || (h.kind !== "paused" && h.kind !== "saved")) {
    throw new RouterError("not a suspend handle: pass what suspend() returned", [], "bad_request");
  }
  if (h.kind === "paused") {
    if (typeof h.id !== "string") throw new RouterError("a paused handle needs the sandbox's id", [], "bad_request");
    const box = await router.get(h.id);
    return Object.assign(box, { resumed: { kind: "paused" as const, from: h.provider } });
  }
  if (typeof h.name !== "string") throw new RouterError("a saved handle needs the save's name", [], "bad_request");
  const { store, spec: changes, to, timeoutSeconds, chunkBytes, ...route } = opts;
  if (!store) throw new RouterError(`this sandbox was suspended by saving its folder as "${h.name}": pass the store it was saved to`, [], "bad_request");
  const spec: SandboxSpec = { ...(h.spec ?? {}), ...changes };
  if (route.provider === undefined) {
    // Back where it was when that provider can take it; the others, in the router's usual order, after it.
    const usable = (await router.candidates(spec, route)).filter((c) => !c.skip).map((c) => c.provider);
    if (usable.length > 0) route.provider = [...usable.filter((p) => p === h.provider), ...usable.filter((p) => p !== h.provider)];
  }
  const box = await recoverSandbox(router, store, h.name, { ...route, spec, to, timeoutSeconds, chunkBytes });
  return Object.assign(box, { resumed: { kind: "saved" as const, from: h.provider, restored: box.restored } });
}
