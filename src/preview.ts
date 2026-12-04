import { createHash, randomBytes, randomUUID } from "node:crypto";
import { GATE_NODE, GATE_PYTHON } from "./gate-scripts.js";
import type { Spawned, SpawnOptions } from "./spawn.js";
import { RouterError, type ExecOptions, type ExecResult } from "./types.js";
import { isPort } from "./validate.js";
import { shq } from "./util.js";

export interface PreviewOptions {
  /** Seconds the link works for (default 3600, 7 days at most). */
  expiresInSeconds?: number;
  /**
   * Default true: only someone holding the link can open the app. `false` asks for a link without
   * a token of ours that still stops at the expiry (the gate lets every request through until
   * then). Where the provider issues the link (`via: "native"`) it is signed either way.
   */
  private?: boolean;
  /**
   * The port the gate listens on. Default: a port named in `spec.ports` at create other than the
   * app's, else any free port. Modal and Vercel only route ports named at create, so there the
   * sandbox needs two: `ports: [3000, 3001]`.
   */
  gatePort?: number;
  /** Use the gate even where the provider issues private links itself. */
  via?: "gate";
  /** Run the gate with this, not the first of node and python3 the image has. */
  runtime?: GateRuntime;
  /**
   * Default true: once the gate is up, ask the provider's plain URL for the app's port once, from
   * this machine, to see whether the app can be reached around the gate (`warnings` says so).
   * `false` skips that request.
   */
  checkExposure?: boolean;
}

export type GateRuntime = "node" | "python3";

/** A link to an app in a sandbox that only its holder can open and that stops working. */
export interface PreviewLink {
  /** The link to hand out. It carries the access token: treat it as a secret. */
  url: string;
  /**
   * When the link stops working (ISO). For a gate it is counted on the sandbox's clock from the
   * moment the gate started, so it can be a second or two off this machine's.
   */
  expiresAt: string;
  /** "native": the provider issued the link and enforces it. "gate": a proxy this SDK started in the sandbox does. */
  via: "native" | "gate";
  /** The app's port. */
  port: number;
  /** Gate only: the access token in the link (`?sr_token=`). */
  token?: string;
  /** Gate only: the port the gate listens on. */
  gatePort?: number;
  /** Gate only: what runs the gate. */
  runtime?: GateRuntime;
  /** Things to know about this link: the app's port reachable around the gate, nothing listening yet. */
  warnings: string[];
  /** Stop the link now. */
  revoke(): Promise<void>;
}

/** What a preview needs from a sandbox. `RoutedSandbox` hands this in. */
export interface PreviewBox {
  readonly provider: string;
  exec(cmd: string, opts?: ExecOptions): Promise<ExecResult>;
  writeFile(path: string, content: string | Uint8Array): Promise<void>;
  spawn(cmd: string, opts?: SpawnOptions): Promise<Spawned>;
  /** The provider's plain URL for a port. Undefined when it has none. */
  url?: (port: number) => Promise<string>;
  /** The provider's own private, expiring link, where it issues them. */
  privateUrl?: (port: number, expiresInSeconds: number) => Promise<{ url: string; expiresAt: Date; reaches?: "interface"; revoke(): Promise<void> }>;
  /** Ports named when the sandbox was created, when known. */
  ports?: number[];
}

export const DEFAULT_PREVIEW_SECONDS = 3600;
export const MAX_PREVIEW_SECONDS = 7 * 86_400;
/** Where gates keep their files in the sandbox, one folder each. Removing a folder stops its gate. */
export const GATE_DIRS = "/tmp/sr-gate-";
/** Seconds to wait for a started gate to say which port it took. */
const GATE_START_S = 30;

const bad = (message: string) => new RouterError(message, [], "bad_request");

/**
 * A link to an app listening on `port` that only its holder can open and that stops working after
 * `expiresInSeconds`.
 *
 * Where the provider issues such links itself (Daytona signed preview URLs, Blaxel private preview
 * tokens) that is what you get. Everywhere else with a public port URL, a small proxy (the gate)
 * is started inside the sandbox on another port: it forwards to 127.0.0.1:`port` only for requests
 * that carry the link's token, and refuses everything after the expiry. The first visit with
 * `?sr_token=` sets an HttpOnly cookie and redirects to the same path without it, so the page's
 * own links, assets, fetches and WebSockets work.
 *
 * The gate guards its own port. The provider's plain URL for the app's port is still there for
 * anyone who guesses it, unless the app listens on 127.0.0.1 only: bind the app to 127.0.0.1.
 * `warnings` says so when it is found listening on every interface.
 */
export async function previewLink(box: PreviewBox, port: number, opts: PreviewOptions = {}): Promise<PreviewLink> {
  if (!isPort(port)) throw bad("port must be an integer from 1 to 65535");
  const seconds = opts.expiresInSeconds ?? DEFAULT_PREVIEW_SECONDS;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_PREVIEW_SECONDS) throw bad(`expiresInSeconds must be a whole number from 1 to ${MAX_PREVIEW_SECONDS}`);
  if (opts.gatePort !== undefined && (!isPort(opts.gatePort) || opts.gatePort === port)) throw bad("gatePort must be a port other than the app's");
  if (opts.runtime !== undefined && opts.runtime !== "node" && opts.runtime !== "python3") throw bad('runtime must be "node" or "python3"');

  if (box.privateUrl && opts.via !== "gate") {
    const link = await box.privateUrl(port, seconds);
    const warnings: string[] = [];
    if (link.reaches === "interface") {
      // The provider connects to the sandbox's network interface: an app on 127.0.0.1 only is not reached.
      const local = await listeners(box, port);
      if (local && local.length > 0 && local.every((a) => loopback4(a) || loopback6(a))) {
        warnings.push(`port ${port} is listening on the loopback interface only, and ${box.provider}'s preview does not reach it there: bind the app to 0.0.0.0 (the provider keeps the preview private)`);
      }
    }
    return { url: link.url, expiresAt: link.expiresAt.toISOString(), via: "native", port, warnings, revoke: () => link.revoke() };
  }
  if (!box.url) {
    throw new RouterError(`${box.provider} gives a sandbox no public URL for its ports, so there is nothing a preview link could point to; create with require: ["ports"]`, [], "unsupported");
  }

  const found = await box.exec("for t in node python3; do command -v $t > /dev/null 2>&1 && echo \"have:$t\"; done; exit 0", { timeoutSeconds: 60 });
  const have = (["node", "python3"] as const).filter((t) => found.stdout.includes(`have:${t}`));
  const runtime = opts.runtime ?? have[0];
  if (!runtime || !have.includes(runtime)) {
    throw new RouterError(
      `a preview link on ${box.provider} needs ${opts.runtime ?? "node or python3"} in the sandbox to run the gate, and this image has ${have.length ? `only ${have.join(" and ")}` : "neither"}`,
      [],
      "unsupported",
    );
  }

  const isPrivate = opts.private !== false;
  // 256 random bits. Only its SHA-256 goes into the sandbox: the gate can check a token, not produce one.
  const token = isPrivate ? randomBytes(32).toString("base64url") : undefined;
  const hash = token ? createHash("sha256").update(token).digest("hex") : "-";
  const dir = `${GATE_DIRS}${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const file = `${dir}/${runtime === "node" ? "gate.js" : "gate.py"}`;
  const named = (box.ports ?? []).filter((p) => p !== port);
  const listen = opts.gatePort !== undefined ? [opts.gatePort] : [...named, 0];
  const revoke = async () => {
    // The gate leaves within a second of its folder going.
    await box.exec(`rm -rf ${shq(dir)}`, { timeoutSeconds: 60 });
  };

  const made = await box.exec(`mkdir -p ${shq(dir)} && chmod 700 ${shq(dir)}`, { timeoutSeconds: 60 });
  if (made.exitCode !== 0) throw new RouterError(`preparing the gate failed on ${box.provider} (exit ${made.exitCode}): ${made.stderr.trim().slice(0, 200)}`, [], "all_failed");
  try {
    await box.writeFile(file, runtime === "node" ? GATE_NODE : GATE_PYTHON);
    let out = "";
    let err = "";
    const cmd = await box.spawn(`exec ${runtime} ${shq(file)} ${listen.join(",")} ${port} ${seconds} ${hash} ${shq(dir)}`, {
      pollMs: 200,
      onStdout: (s) => (out += s),
      onStderr: (s) => (err += s),
    });
    const startedAt = Date.now();
    const ended = cmd.wait().then(
      (r) => `it ended with exit code ${r.exitCode}${(r.stderr || err).trim() ? `: ${(r.stderr || err).trim().split("\n").slice(-2).join(" ").slice(0, 300)}` : ""}`,
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    let gatePort: number | undefined;
    let why: string | undefined;
    while (gatePort === undefined && why === undefined) {
      const m = /SRGATE port=(\d+)/.exec(out);
      if (m) gatePort = Number(m[1]);
      else if (/SRGATE fail/.test(out)) why = `no port to listen on (tried ${listen.map((p) => p || "any free port").join(", ")})`;
      else if (Date.now() - startedAt > GATE_START_S * 1000) why = `it did not start within ${GATE_START_S} s`;
      else why = await Promise.race([ended, new Promise<undefined>((res) => setTimeout(res, 100))]);
    }
    if (gatePort === undefined) {
      await cmd.kill().catch(() => {});
      throw new RouterError(`the preview gate could not start on ${box.provider}: ${why}`, [], "all_failed");
    }
    // From here the gate runs on its own: nothing of this process keeps it alive or reads it.
    cmd.detach();

    let base: string;
    try {
      base = await box.url(gatePort);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const unnamed = /not requested when this sandbox was created/.test(message);
      throw new RouterError(
        `${box.provider} has no public URL for the gate's port ${gatePort} (${message})` +
          (unnamed ? `. This provider only routes ports named when the sandbox is created: create it with a port for the gate, e.g. ports: [${port + 1}], and pass gatePort: ${port + 1}` : ""),
        [],
        "unsupported",
      );
    }
    const url = new URL(base);
    if (token) url.searchParams.set("sr_token", token);
    return {
      url: url.toString(),
      expiresAt: new Date(startedAt + seconds * 1000).toISOString(),
      via: "gate",
      port,
      ...(token ? { token } : {}),
      gatePort,
      runtime,
      warnings: await listeningWarnings(box, port, opts.checkExposure === false ? undefined : outsideAnswer),
      revoke,
    };
  } catch (error) {
    await revoke().catch(() => {});
    throw error;
  }
}

/** Stop every gate in a sandbox, whichever process started them. */
export async function revokeGates(box: Pick<PreviewBox, "exec">): Promise<void> {
  await box.exec(`rm -rf ${GATE_DIRS}*`, { timeoutSeconds: 60 });
}

/**
 * Make every gate in a sandbox expire `seconds` from now by the sandbox's clock, unless it expires
 * sooner already. Returns how many gates were told.
 */
export async function expireGates(box: Pick<PreviewBox, "exec">, seconds: number): Promise<number> {
  const r = await box.exec(
    `e=$(( $(date +%s) + ${Math.max(0, Math.ceil(seconds))} )); n=0; for d in ${GATE_DIRS}*; do [ -d "$d" ] || continue; echo "$e" > "$d/exp.tmp" && mv "$d/exp.tmp" "$d/exp" && n=$((n + 1)); done; echo "gates=$n"`,
    { timeoutSeconds: 60 },
  );
  return Number(/gates=(\d+)/.exec(r.stdout)?.[1] ?? 0);
}

/**
 * Where the app's port is listening, read from the sandbox's own socket table (/proc/net/tcp):
 * a port open on every interface is reachable at the provider's plain URL, around the gate.
 */
/** What the provider's plain URL for a port answers from this machine: an HTTP status, or undefined when there is no such URL or nothing answers. */
async function outsideAnswer(box: Pick<PreviewBox, "url">, port: number): Promise<number | undefined> {
  try {
    const plain = await box.url!(port);
    const res = await fetch(plain, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(8000) });
    await res.body?.cancel().catch(() => {});
    return res.status;
  } catch {
    return undefined;
  }
}

/**
 * What to know about how the app's port is exposed. Where it is listening is read from the
 * sandbox's own socket table (/proc/net/tcp); `outside`, when given, asks the provider's plain URL
 * for the port. A port that answers there is reachable around the gate.
 */
export async function listeningWarnings(
  box: Pick<PreviewBox, "exec" | "provider" | "url">,
  port: number,
  outside?: (box: Pick<PreviewBox, "url">, port: number) => Promise<number | undefined>,
): Promise<string[]> {
  const local = await listeners(box, port);
  if (!local) {
    return [`could not check where port ${port} is listening (no /proc/net/tcp in this sandbox): make sure the app binds 127.0.0.1, or ${box.provider}'s plain URL for port ${port} goes around the gate`];
  }
  if (local.length === 0) return [`nothing is listening on port ${port} yet, so how it is exposed could not be checked: the link answers 502 until the app starts (bind it to 127.0.0.1)`];
  const everywhere = local.some((a) => !loopback4(a) && !loopback6(a));
  const warnings: string[] = [];
  // An answer that is not a gateway error, on a port where the app is listening: the app, reached directly.
  const status = outside && box.url ? await outside(box, port) : undefined;
  if (status !== undefined && status < 500) {
    warnings.push(
      `${box.provider}'s own URL for port ${port} answers (HTTP ${status}), and it goes around the gate: the link's token, expiry and revoke() do not apply there. ` +
        (everywhere
          ? `Port ${port} is listening on every interface: bind the app to 127.0.0.1. If it still answers after that, this provider forwards to local ports and the gate cannot close it here`
          : `The app is bound to the loopback interface and is reached anyway: ${box.provider} forwards to local ports. Where ports are named at create, leave ${port} out of spec.ports so it has no URL; where every port has a URL, the gate cannot close this one`),
    );
  } else if (everywhere) {
    warnings.push(`port ${port} is listening on every interface (0.0.0.0), so ${box.provider}'s plain URL for it can go around the gate: bind the app to 127.0.0.1`);
  }
  if (local.every(loopback6)) warnings.push(`port ${port} is listening on ::1 (IPv6) only: the gate forwards to 127.0.0.1, so bind the app to 127.0.0.1`);
  return warnings;
}

const loopback4 = (a: string) => a.length === 8 && a.endsWith("7F");
const loopback6 = (a: string) => a.length === 32 && /^0{24}0{6}01$|^0{24}01000000$/.test(a);

/** The local addresses (hex, as /proc/net/tcp writes them) a port is listening on, or undefined when the sandbox has no socket table to read. */
async function listeners(box: Pick<PreviewBox, "exec">, port: number): Promise<string[] | undefined> {
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  const r = await box
    .exec(`if [ -r /proc/net/tcp ]; then echo proc=1; cat /proc/net/tcp /proc/net/tcp6 2> /dev/null | grep -i ':${hex} ' ; fi; exit 0`, { timeoutSeconds: 60 })
    .catch(() => undefined);
  if (!r || !r.stdout.includes("proc=1")) return undefined;
  const local: string[] = [];
  for (const line of r.stdout.split("\n")) {
    const f = line.trim().split(/\s+/);
    // "<n>: <local addr>:<port> <remote> <state>": 0A is LISTEN.
    if (f.length > 3 && f[3].toUpperCase() === "0A" && f[1].toUpperCase().endsWith(`:${hex}`)) local.push(f[1].slice(0, f[1].lastIndexOf(":")).toUpperCase());
  }
  return local;
}
