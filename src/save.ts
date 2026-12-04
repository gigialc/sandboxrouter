import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { IMAGE_FILES, mb, workdir, type FileBox, type Mover } from "./move.js";
import { RouterError, type RouteOptions, type SandboxSpec } from "./types.js";
import { shq } from "./util.js";

/**
 * Where saved folders are kept: your own storage. Two keys are written per name, a small JSON record
 * and the packed folder. `folderStore` keeps them on this machine's disk; anything with these three
 * calls works (S3, R2, a database).
 */
export interface SaveStore {
  put(key: string, data: Uint8Array): Promise<void>;
  /** Undefined when there is nothing under the key. */
  get(key: string): Promise<Uint8Array | undefined>;
  delete(key: string): Promise<void>;
}

/** A `SaveStore` that is a folder on this machine. */
export function folderStore(dir: string): SaveStore {
  const file = (key: string) => {
    if (!KEY.test(key)) throw new RouterError(`bad save key "${key}"`, [], "bad_request");
    return join(dir, key);
  };
  return {
    async put(key, data) {
      await mkdir(dir, { recursive: true });
      // Written beside the file and renamed, so a reader never sees half of it.
      const tmp = `${file(key)}.${randomUUID().slice(0, 8)}.tmp`;
      await writeFile(tmp, data);
      await rename(tmp, file(key));
    },
    async get(key) {
      try {
        return new Uint8Array(await readFile(file(key)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    async delete(key) {
      await rm(file(key), { force: true });
    },
  };
}

export interface SaveOptions {
  /** What this save is called. Saving under the same name again replaces it. Default: the sandbox's id. */
  name?: string;
  /** Folder to save. Default: the folder the sandbox's commands run in. */
  path?: string;
  /** Names or patterns to leave out, as `tar --exclude` reads them, e.g. `["node_modules", ".venv"]`. */
  exclude?: string[];
  /** Refuse when the packed folder is bigger than this (default 200 MB). It passes through this process's memory. */
  maxBytes?: number;
  /** Seconds the pack command may take (default 600). */
  timeoutSeconds?: number;
  /** Bytes read per file transfer (default 4 MB). */
  chunkBytes?: number;
}

/** The record of one save. */
export interface Saved {
  name: string;
  /** When it was taken (ISO). */
  at: string;
  /** The provider the sandbox was on. */
  provider: string;
  /** The sandbox's id. */
  sandbox: string;
  /** The folder that was saved. */
  folder: string;
  /** True when it was the sandbox's own working folder (no `path` given). */
  whole: boolean;
  /** Size of the packed (gzip) folder. */
  bytes: number;
  /** The sandbox's size, so a recovered one can match it. */
  size?: { vcpu: number; memoryGb: number };
  /** The store key holding the packed folder. */
  blob: string;
}

export interface RestoreOptions {
  /** Folder to unpack into. Default: the saved folder's path, or the sandbox's own working folder when that was what was saved. */
  to?: string;
  /** Seconds the unpack command may take (default 600). */
  timeoutSeconds?: number;
  /** Bytes sent per file transfer (default 4 MB). */
  chunkBytes?: number;
}

export interface RestoreResult {
  name: string;
  /** When the save that was put back was taken (ISO). */
  at: string;
  /** The folder written. */
  to: string;
  bytes: number;
  ms: number;
}

export interface RecoverOptions extends RestoreOptions, RouteOptions {
  /** The new sandbox's spec. Its size defaults to the saved sandbox's. */
  spec?: SandboxSpec;
}

export interface KeepOptions extends SaveOptions {
  /** Seconds between saves, counted from the end of one to the start of the next (default 300, at least 30). */
  everySeconds?: number;
  onSave?: (saved: Saved) => void;
  /** A save that failed. Saving carries on at the next interval. */
  onError?: (error: unknown) => void;
}

/** A running `keepSaved`. */
export interface Keeper {
  /** The newest save, if one has finished. */
  readonly last: Saved | undefined;
  /** Save now, outside the interval. */
  saveNow(): Promise<Saved>;
  /** Stop saving. Waits for a save in flight; pass `{ save: true }` to take one last save first. */
  stop(opts?: { save?: boolean }): Promise<void>;
}

export const DEFAULT_SAVE_MAX_BYTES = 200 * 1024 * 1024;
export const DEFAULT_SAVE_EVERY_S = 300;
export const MIN_SAVE_EVERY_S = 30;
const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_S = 600;
const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

/** A store-safe name: what was given, or the sandbox id with its separators replaced. */
function saveName(given: string | undefined, box: FileBox): string {
  const name = given ?? box.id.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[^A-Za-z0-9]+/, "");
  if (!NAME.test(name)) throw new RouterError(`bad save name "${name}": use letters, digits, ".", "_" and "-" (120 at most)`, [], "bad_request");
  return name;
}

const recordKey = (name: string) => `${name}.json`;

/** The record of the newest save under a name, or undefined. */
export async function findSaved(store: SaveStore, name: string): Promise<Saved | undefined> {
  if (!NAME.test(name)) throw new RouterError(`bad save name "${name}"`, [], "bad_request");
  const raw = await store.get(recordKey(name));
  if (!raw) return undefined;
  try {
    const saved = JSON.parse(new TextDecoder().decode(raw)) as Saved;
    if (typeof saved.blob !== "string" || typeof saved.folder !== "string" || typeof saved.bytes !== "number") throw new Error("missing fields");
    return saved;
  } catch (error) {
    throw new RouterError(`the record of save "${name}" can't be read: ${(error as Error).message}`, [], "all_failed");
  }
}

const absolute = (p: string, what: string) => {
  if (!p.startsWith("/")) throw new RouterError(`${what} needs an absolute path, got "${p}"`, [], "bad_request");
  if (p.replace(/\/+$/, "") === "") throw new RouterError(`${what} won't take the whole filesystem (/): name a folder`, [], "bad_request");
};

async function run(box: FileBox, what: string, cmd: string, timeoutSeconds: number): Promise<string> {
  const r = await box.exec(cmd, { timeoutSeconds });
  if (r.exitCode !== 0) {
    const detail = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ");
    throw new RouterError(`${what} failed on ${box.provider} (exit ${r.exitCode})${detail ? `: ${detail}` : ""}`, [], "all_failed");
  }
  return r.stdout;
}

/**
 * Save a sandbox's folder to your own storage, so the work outlives the sandbox: packed with tar in
 * the sandbox, read out in pieces, written to the store. Files, their modes and symlinks are saved;
 * running processes, memory and env vars are not. A new save under the same name replaces the old
 * one only once it is complete, so a save cut short (the sandbox died halfway) leaves the last good
 * one in place. A file being written at that moment may be saved half-written.
 */
export async function saveFiles(box: FileBox, store: SaveStore, opts: SaveOptions = {}): Promise<Saved> {
  const name = saveName(opts.name, box);
  const timeoutSeconds = opts.timeoutSeconds ?? DEFAULT_TIMEOUT_S;
  const chunk = Math.max(64 * 1024, Math.floor(opts.chunkBytes ?? DEFAULT_CHUNK_BYTES));
  const maxBytes = opts.maxBytes ?? DEFAULT_SAVE_MAX_BYTES;
  const folder = opts.path ?? (await workdir(box));
  absolute(folder, "save");
  const tmp = `/tmp/sr-save-${randomUUID().slice(0, 8)}`;
  try {
    const excludes = ["sr-save-*", "sr-move-*", ...(opts.exclude ?? [])].map((e) => `--exclude=${shq(e)}`).join(" ");
    // tar exits 1 when a file changed while it was read. On a sandbox with work in progress that is
    // expected and the archive is still whole, so only 2 and above count as failure.
    const packed = await run(
      box,
      "packing the folder",
      [
        `mkdir -p ${shq(tmp)}`,
        `{ tar -czf ${shq(`${tmp}/a.tgz`)} ${excludes} -C ${shq(folder)} . ; rc=$?; [ "$rc" -le 1 ] || exit "$rc"; }`,
        `echo "size=$(wc -c < ${shq(`${tmp}/a.tgz`)} | tr -d ' ')"`,
      ].join(" && "),
      timeoutSeconds,
    );
    const bytes = Number(/size=(\d+)/.exec(packed)?.[1] ?? NaN);
    if (!Number.isFinite(bytes)) throw new RouterError(`couldn't read the packed size on ${box.provider}`, [], "all_failed");
    if (bytes > maxBytes) {
      throw new RouterError(`the folder packs to ${mb(bytes)}, over the ${mb(maxBytes)} limit: pass path or exclude (e.g. node_modules), or a higher maxBytes`, [], "bad_request");
    }
    const listed = await run(box, "splitting the archive", `cd ${shq(tmp)} && split -b ${chunk} -a 4 a.tgz p. && rm a.tgz && ls p.*`, timeoutSeconds);
    const parts = listed.split("\n").map((l) => l.trim()).filter((l) => /^p\.[a-z]{4}$/.test(l)).sort();
    if (parts.length === 0) throw new RouterError(`no archive pieces found on ${box.provider}`, [], "all_failed");
    const data = new Uint8Array(bytes);
    let at = 0;
    for (const part of parts) {
      const piece = await box.readFile(`${tmp}/${part}`);
      if (at + piece.length > bytes) throw new RouterError(`the archive read from ${box.provider} is longer than the ${bytes} bytes it packed`, [], "all_failed");
      data.set(piece, at);
      at += piece.length;
    }
    // Catches a piece a provider cut short before a broken archive replaces a good save.
    if (at !== bytes) throw new RouterError(`the archive read from ${box.provider} is ${at} bytes, expected ${bytes}`, [], "all_failed");

    const before = await findSaved(store, name).catch(() => undefined);
    const saved: Saved = {
      name,
      at: new Date().toISOString(),
      provider: box.provider,
      sandbox: box.id,
      folder,
      whole: opts.path === undefined,
      bytes,
      ...(box.size ? { size: { vcpu: box.size.vcpu, memoryGb: box.size.memoryGb } } : {}),
      blob: `${name}.${Date.now().toString(36)}${randomUUID().slice(0, 4)}.tgz`,
    };
    // The packed folder first, the record last: the record only ever points at a complete archive.
    await store.put(saved.blob, data);
    await store.put(recordKey(name), new TextEncoder().encode(JSON.stringify(saved, null, 2) + "\n"));
    if (before && before.blob !== saved.blob) await store.delete(before.blob).catch(() => {});
    return saved;
  } finally {
    await box.exec(`rm -rf ${shq(tmp)}`, { timeoutSeconds: 60 }).catch(() => {});
  }
}

/** Put a saved folder into a sandbox you already have, on any provider. */
export async function restoreFiles(box: FileBox, store: SaveStore, name: string, opts: RestoreOptions = {}): Promise<RestoreResult> {
  const started = Date.now();
  const saved = await findSaved(store, name);
  if (!saved) throw new RouterError(`nothing is saved as "${name}"`, [], "bad_request");
  const data = await store.get(saved.blob);
  if (!data) throw new RouterError(`save "${name}" has a record but its archive (${saved.blob}) is missing from the store`, [], "all_failed");
  if (data.length !== saved.bytes) throw new RouterError(`save "${name}" is ${data.length} bytes in the store, its record says ${saved.bytes}`, [], "all_failed");
  const timeoutSeconds = opts.timeoutSeconds ?? DEFAULT_TIMEOUT_S;
  const chunk = Math.max(64 * 1024, Math.floor(opts.chunkBytes ?? DEFAULT_CHUNK_BYTES));
  // A saved working folder goes into the new sandbox's own working folder, wherever its image puts that.
  // Some images run commands in / (Modal's stock one): there the folder goes back at the path it was saved from.
  const own = saved.whole && opts.to === undefined ? await workdir(box) : undefined;
  const ownFolder = own !== undefined && own.replace(/\/+$/, "") !== "";
  const to = opts.to ?? (ownFolder ? own! : saved.folder);
  absolute(to, "restore");
  const tmp = `/tmp/sr-save-${randomUUID().slice(0, 8)}`;
  try {
    await run(box, "preparing the sandbox", `mkdir -p ${shq(tmp)} ${shq(to)}`, timeoutSeconds);
    for (let i = 0, n = 0; i < data.length || n === 0; i += chunk, n++) {
      await box.writeFile(`${tmp}/p.${String(n).padStart(6, "0")}`, data.subarray(i, i + chunk));
    }
    const got = await run(box, "checking the archive", `cat ${shq(tmp)}/p.* | wc -c | tr -d ' '`, timeoutSeconds);
    if (Number(got.trim().split("\n").pop()) !== saved.bytes) {
      throw new RouterError(`the archive arrived as ${got.trim()} bytes on ${box.provider}, expected ${saved.bytes}`, [], "all_failed");
    }
    // As in a move: the sandbox keeps its own image's shell startup files when a whole working folder is put back.
    const keep = ownFolder ? IMAGE_FILES.map(shq).join(" ") : "";
    const hold = keep ? `mkdir -p ${shq(`${tmp}/keep`)} && for f in ${keep}; do if [ -f ${shq(to)}/"$f" ]; then cp -p ${shq(to)}/"$f" ${shq(`${tmp}/keep`)}/; fi; done && ` : "";
    const back = keep ? ` && for f in ${keep}; do if [ -f ${shq(`${tmp}/keep`)}/"$f" ]; then cp -p ${shq(`${tmp}/keep`)}/"$f" ${shq(to)}/; fi; done` : "";
    await run(box, "unpacking the folder", `${hold}cat ${shq(tmp)}/p.* | tar -xzo -f - -C ${shq(to)}${back}`, timeoutSeconds);
    return { name, at: saved.at, to, bytes: saved.bytes, ms: Date.now() - started };
  } finally {
    await box.exec(`rm -rf ${shq(tmp)}`, { timeoutSeconds: 60 }).catch(() => {});
  }
}

/**
 * Start a new sandbox and put a saved folder into it: what to call when the sandbox that was doing
 * the work is gone. Without a named provider it tries the other providers first and the one the
 * save came from last. The new sandbox gets the saved one's size where a provider sells it.
 */
export async function recoverSandbox<B extends FileBox>(mover: Mover<B>, store: SaveStore, name: string, opts: RecoverOptions = {}): Promise<B & { restored: RestoreResult }> {
  const { spec: given = {}, to, timeoutSeconds, chunkBytes, ...route } = opts;
  const saved = await findSaved(store, name);
  if (!saved) throw new RouterError(`nothing is saved as "${name}"`, [], "bad_request");
  const usable = async (s: SandboxSpec) => (await mover.candidates(s, route)).filter((c) => !c.skip).map((c) => c.provider);
  const sized = given.vcpu === undefined && given.memoryGb === undefined && saved.size ? { ...given, vcpu: saved.size.vcpu, memoryGb: saved.size.memoryGb } : undefined;
  let spec: SandboxSpec = { ...given };
  let list = sized ? await usable(sized) : [];
  if (list.length > 0) spec = sized!;
  else list = await usable(spec);
  if (list.length === 0) throw new RouterError(`no provider can take save "${name}"`, [], "no_provider");
  if (route.provider === undefined) route.provider = [...list.filter((p) => p !== saved.provider), ...list.filter((p) => p === saved.provider)];
  const next = await mover.create(spec, route);
  try {
    const restored = await restoreFiles(next, store, name, { to, timeoutSeconds, chunkBytes });
    return Object.assign(next, { restored });
  } catch (error) {
    await next.kill().catch(() => {});
    throw error;
  }
}

/**
 * Save a sandbox's folder again and again while it works, so a sandbox that dies costs the minutes
 * since the last save and not the whole run. Saves never overlap. One that fails is reported to
 * `onError` and the next is tried at the usual interval.
 */
export function keepSaved(box: FileBox, store: SaveStore, opts: KeepOptions = {}): Keeper {
  const { everySeconds = DEFAULT_SAVE_EVERY_S, onSave, onError, ...save } = opts;
  if (!Number.isFinite(everySeconds) || everySeconds < MIN_SAVE_EVERY_S) {
    throw new RouterError(`everySeconds must be at least ${MIN_SAVE_EVERY_S}, got ${everySeconds}`, [], "bad_request");
  }
  // The name is fixed once, so every save replaces the one before it.
  const name = saveName(save.name, box);
  let last: Saved | undefined;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<unknown> = Promise.resolve();
  const saveNow = (): Promise<Saved> => {
    const next = inFlight.then(async () => {
      const saved = await saveFiles(box, store, { ...save, name });
      last = saved;
      onSave?.(saved);
      return saved;
    });
    inFlight = next.catch(() => {});
    return next;
  };
  const arm = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      saveNow()
        .catch((error) => onError?.(error))
        .finally(arm);
    }, everySeconds * 1000);
    // A pending save never keeps the process alive on its own.
    timer.unref?.();
  };
  arm();
  return {
    get last() {
      return last;
    },
    saveNow,
    async stop(o = {}) {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (o.save) await saveNow();
      await inFlight;
    },
  };
}
