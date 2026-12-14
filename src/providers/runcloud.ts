import { ProviderError, type ExecOptions, type ExecResult, type Provider, type ProviderSandbox, type SandboxSpec } from "../types.js";
import { DEFAULT_EXEC_TIMEOUT_S, killedByTimeout, timeoutError, toBytes } from "../util.js";

/**
 * Run Cloud Linux sandboxes over plain REST. Firecracker microVMs, billed per second on the reserved
 * CPU and memory; CPU and memory used above the reservation bill at the same rates.
 *
 * https://api.run.cloud, Authorization: Bearer <RUN_CLOUD_API_KEY>:
 *   POST   /run-cloud/sandboxes {image, cpu, cpuLimit, memory, timeoutSeconds, onTimeout, tags, wait:false}
 *                                  -> {id, state, last_error, ...}   cpu is the vCPU reservation, cpuLimit
 *                                     the vCPUs it may burst to, memory MiB
 *   GET    /run-cloud/sandboxes/:id -> {id, state, last_error, ...}
 *   POST   /run-cloud/sandboxes/:id/exec {cmd:[argv], cwd, env, timeout_seconds}
 *                                  -> {exit_code, stdout, stderr}; a command past its timeout has its
 *                                     whole process group killed (exit_code -1)
 *   GET    /run-cloud/sandboxes/:id/exec/stream?mode=command (WebSocket, Authorization header)
 *                                  first frame {cmd, cwd, env, timeout_seconds}, then frames
 *                                  {stream:"stdout"|"stderr", data (base64)} and {stream:"exit", code};
 *                                  closes 4400 bad command, 4401 bad key, 4404 not found, 4409 not running
 *   POST   /run-cloud/sandboxes/:id/timeout {timeoutSeconds} restarts the lifetime from now; at its end
 *                                  the sandbox gets its onTimeout (destroy, as created here)
 *   POST   /run-cloud/sandboxes/:id/fs {op:"read", path, offset, length}
 *                                  -> {content (base64), eof, next_offset, size} or {error}
 *   POST   /run-cloud/sandboxes/:id/fs {op:"write", path, offset, content (base64), truncate}
 *                                  -> {next_offset} or {error}; parent directories are created
 *   POST   /run-cloud/sandboxes/:id/pause, POST /run-cloud/sandboxes/:id/resume {wait:false}
 *                                  (202 while the sandbox moves to a host with room; repeat until running)
 *   POST   /run-cloud/sandboxes/:id/tunnels {port} -> {url, expiresAt, ...}
 *   DELETE /run-cloud/sandboxes/:id
 * States: pending, starting, building_image (first start from a new image), running, paused, stopped,
 * archived, interrupted, destroying, destroyed. The API boots in the background and ends a boot that has
 * not finished after 10 minutes. An exec with onStdout or onStderr streams over /exec/stream when the
 * runtime's WebSocket can send the Authorization header (Node 22+, Bun, Deno); otherwise, and when the
 * stream is refused before the command starts, it uses the buffered /exec.
 * Docs: https://docs.run.cloud/sandboxes, https://docs.run.cloud/sandboxes/run-sandbox
 */
const ID = "runcloud" as const;
const DEFAULT_IMAGE = "runcloud/agent-base";
const START_TIMEOUT_MS = 10 * 60_000;
const POLL_MS = 500;
/** The guest's own file chunk size. */
const FILE_CHUNK = 512 * 1024;
const STARTING = new Set(["pending", "starting", "building_image"]);
const RESUMABLE = new Set(["paused", "stopped", "archived"]);
const GONE = new Set(["destroying", "destroyed"]);
/** The API's longest lifetime. */
const MAX_TIMEOUT_S = 86_400;
/** What the stream's close codes mean, as HTTP statuses. */
const STREAM_CLOSE_STATUS: Record<number, number> = { 4400: 400, 4404: 404, 4408: 504, 4409: 409 };

/** The WebSocket client of Node 22+, Bun and Deno, which takes request headers as a second argument. */
interface HeaderWebSocket {
  binaryType: string;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}
type HeaderWebSocketClass = new (url: string, init: { headers: Record<string, string> }) => HeaderWebSocket;

interface Sandbox {
  id?: string;
  state?: string;
  last_error?: string;
}

interface FSResponse {
  error?: string;
  content?: string;
  eof?: boolean;
  next_offset?: number;
  size?: number;
}

export class RunCloudProvider implements Provider {
  readonly id = ID;

  constructor(
    private apiKey = process.env.RUN_CLOUD_API_KEY,
    private baseUrl = (process.env.RUN_CLOUD_API_URL ?? "https://api.run.cloud").replace(/\/+$/, ""),
  ) {}

  configured(): boolean {
    return !!this.apiKey;
  }

  /** @internal */
  async api<T>(method: string, path: string, json?: unknown, timeoutMs = 60_000): Promise<{ status: number; body: T }> {
    if (!this.apiKey) throw new ProviderError(ID, "RUN_CLOUD_API_KEY is not set");
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.apiKey}`, ...(json !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: json !== undefined ? JSON.stringify(json) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      let detail = text.slice(0, 300);
      try {
        const j = JSON.parse(text);
        const msg = j?.detail ?? j?.message ?? j?.error;
        if (typeof msg === "string") detail = j?.code ? `${j.code}: ${msg}` : msg;
      } catch {
        /* plain-text body */
      }
      throw new ProviderError(ID, `${method} ${path.split("?")[0]} -> ${res.status} ${detail}`, res.status);
    }
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
  }

  /** @internal A WebSocket to `path` that carries the key, or undefined where the runtime has no client that can. */
  socket(path: string): HeaderWebSocket | undefined {
    const WS = (globalThis as { WebSocket?: unknown }).WebSocket as HeaderWebSocketClass | undefined;
    if (typeof WS !== "function" || !this.apiKey) return undefined;
    try {
      return new WS(`${this.baseUrl.replace(/^http/, "ws")}${path}`, { headers: { Authorization: `Bearer ${this.apiKey}` } });
    } catch {
      return undefined;
    }
  }

  async create(spec: SandboxSpec): Promise<ProviderSandbox> {
    // Run Cloud bills the larger of the reserved CPU and the CPU used, and `cpuLimit` lets a sandbox burst
    // above its reservation to the full size. With cpuUtilization below 1, only that share is reserved
    // (at least 1/8 vCPU, the platform default), so CPU is billed about as used.
    const vcpu = spec.vcpu ?? 2;
    const share = Math.min(1, spec.cpuUtilization ?? 1);
    const reserved = share < 1 ? Math.min(vcpu, Math.max(0.125, Math.round(vcpu * share * 1000) / 1000)) : vcpu;
    const { body } = await this.api<Sandbox>("POST", "/run-cloud/sandboxes", {
      image: spec.image?.runcloud ?? DEFAULT_IMAGE,
      cpu: reserved,
      ...(reserved < vcpu ? { cpuLimit: vcpu } : {}),
      memory: Math.round((spec.memoryGb ?? 4) * 1024),
      // A hard lifetime: destroy at the end instead of parking a resumable snapshot.
      timeoutSeconds: Math.max(60, Math.round((spec.timeoutMinutes ?? 30) * 60)),
      onTimeout: "destroy",
      ...(spec.metadata && Object.keys(spec.metadata).length ? { tags: spec.metadata } : {}),
      wait: false,
    });
    if (!body.id) throw new ProviderError(ID, "create returned no sandbox id");
    const box = new RunCloudBox(this, body.id, spec.env ?? {});
    try {
      await box.waitRunning(false);
    } catch (err) {
      await box.kill().catch(() => {});
      throw err;
    }
    return box;
  }

  async connect(nativeId: string): Promise<ProviderSandbox> {
    const box = new RunCloudBox(this, nativeId, {});
    await box.waitRunning(true);
    return box;
  }
}

class RunCloudBox implements ProviderSandbox {
  private tunnels = new Map<number, { url: string; expiresAt: number }>();

  constructor(
    private p: RunCloudProvider,
    readonly nativeId: string,
    private env: Record<string, string>,
  ) {}

  private get path() {
    return `/run-cloud/sandboxes/${encodeURIComponent(this.nativeId)}`;
  }

  /** Poll until the sandbox runs; with `resume`, wake a paused or stopped one on the way. */
  async waitRunning(resume: boolean): Promise<void> {
    const deadline = Date.now() + START_TIMEOUT_MS;
    for (;;) {
      const { body: s } = await this.p.api<Sandbox>("GET", this.path);
      const state = s.state ?? "";
      if (state === "running") return;
      if (GONE.has(state)) throw new ProviderError(ID, `sandbox ${this.nativeId} is ${state}`, 404);
      if (resume && RESUMABLE.has(state)) {
        await this.p.api("POST", `${this.path}/resume`, { wait: false });
      } else if (!STARTING.has(state)) {
        const why = s.last_error ?? "";
        // No room on the fleet: a capacity error, so the router tries the next provider.
        const status = /no host with capacity/i.test(why) ? 409 : 502;
        throw new ProviderError(ID, `sandbox ${this.nativeId} is ${state || "in an unknown state"}${why ? `: ${why}` : ""}`, status);
      }
      if (Date.now() > deadline) throw new ProviderError(ID, `sandbox ${this.nativeId} not running after ${START_TIMEOUT_MS / 1000}s (${state})`, 504);
      await sleep(POLL_MS);
    }
  }

  async exec(cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const secs = opts.timeoutSeconds ?? DEFAULT_EXEC_TIMEOUT_S;
    const env = { ...this.env, ...opts.env };
    const request = {
      cmd: ["/bin/sh", "-c", cmd],
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      timeout_seconds: secs,
    };
    const t0 = Date.now();
    const r = ((opts.onStdout || opts.onStderr) && (await this.execStream(request, secs, opts))) || (await this.execBuffered(request, secs, opts));
    const durationMs = Date.now() - t0;
    if (killedByTimeout(r.exitCode, durationMs, secs)) throw timeoutError(ID, secs);
    return { ...r, durationMs };
  }

  private async execBuffered(request: object, secs: number, opts: ExecOptions): Promise<Omit<ExecResult, "durationMs">> {
    let r: { exit_code?: number; stdout?: string; stderr?: string };
    try {
      // The guest kills the command at `secs`; this only bounds a request that never answers.
      ({ body: r } = await this.p.api<typeof r>("POST", `${this.path}/exec`, request, secs * 1000 + 30_000));
    } catch (err) {
      if ((err as Error)?.name === "TimeoutError") throw timeoutError(ID, secs);
      throw err;
    }
    if (typeof r.exit_code !== "number") throw new ProviderError(ID, "exec returned no exit code");
    const stdout = r.stdout ?? "";
    const stderr = r.stderr ?? "";
    if (stdout) opts.onStdout?.(stdout);
    if (stderr) opts.onStderr?.(stderr);
    return { exitCode: r.exit_code, stdout, stderr };
  }

  /**
   * Run over /exec/stream, handing output to the callbacks as it arrives. Resolves undefined when the
   * stream could not start the command (no WebSocket client, no connection, the key refused), so the
   * caller can use the buffered /exec instead; past that point a failure rejects, as the command may run.
   */
  private execStream(request: object, secs: number, opts: ExecOptions): Promise<Omit<ExecResult, "durationMs"> | undefined> {
    const ws = this.p.socket(`${this.path}/exec/stream?mode=command`);
    if (!ws) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      const out = { stdout: "", stderr: "" };
      const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
      const deliver = (stream: "stdout" | "stderr", text: string) => {
        if (!text) return;
        out[stream] += text;
        (stream === "stdout" ? opts.onStdout : opts.onStderr)?.(text);
      };
      let opened = false;
      let settled = false;
      let exitCode: number | undefined;
      const settle = (result: Error | "fallback" | "done") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (result === "fallback") return resolve(undefined);
        if (result instanceof Error) return reject(result);
        deliver("stdout", decoders.stdout.decode());
        deliver("stderr", decoders.stderr.decode());
        resolve({ exitCode: exitCode!, ...out });
      };
      // The guest kills the command at `secs`; this only bounds a stream that never ends.
      const timer = setTimeout(() => {
        settle(timeoutError(ID, secs));
        ws.close(1000);
      }, secs * 1000 + 30_000);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        opened = true;
        ws.send(JSON.stringify(request));
      };
      ws.onmessage = (ev) => {
        let frame: { stream?: unknown; data?: unknown; code?: unknown; exit_code?: unknown };
        try {
          frame = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8"));
        } catch {
          ws.close(1002);
          return settle(new ProviderError(ID, "exec stream sent a frame that is not JSON", 502));
        }
        if ((frame.stream === "stdout" || frame.stream === "stderr") && typeof frame.data === "string") {
          deliver(frame.stream, decoders[frame.stream].decode(Buffer.from(frame.data, "base64"), { stream: true }));
        } else if (frame.stream === "exit") {
          // Older guests leave `code` out of a successful command's exit frame.
          const code = frame.code ?? frame.exit_code ?? 0;
          if (typeof code !== "number" || !Number.isSafeInteger(code)) {
            ws.close(1002);
            return settle(new ProviderError(ID, "exec stream sent an exit frame with no valid code", 502));
          }
          exitCode = code;
          ws.close(1000);
          settle("done");
        }
      };
      ws.onerror = () => {
        if (!opened) settle("fallback");
      };
      ws.onclose = (ev) => {
        if (exitCode !== undefined) return settle("done");
        if (!opened || ev.code === 4401) return settle("fallback");
        const why = `exec stream closed (${ev.code}${ev.reason ? `: ${ev.reason}` : ""}) before the command exited`;
        settle(new ProviderError(ID, why, STREAM_CLOSE_STATUS[ev.code] ?? 502));
      };
    });
  }

  private async fs(req: Record<string, unknown>): Promise<FSResponse> {
    const { body } = await this.p.api<FSResponse>("POST", `${this.path}/fs`, req, 120_000);
    if (body.error) {
      const missing = /no such file|not found|ENOENT/i.test(body.error);
      throw new ProviderError(ID, `${req.op} ${req.path}: ${body.error}`, missing ? 404 : undefined);
    }
    return body;
  }

  async writeFile(path: string, content: string | Uint8Array): Promise<void> {
    const bytes = toBytes(content);
    for (let offset = 0; offset === 0 || offset < bytes.byteLength; offset += FILE_CHUNK) {
      const chunk = bytes.subarray(offset, offset + FILE_CHUNK);
      const r = await this.fs({ op: "write", path, offset, content: Buffer.from(chunk).toString("base64"), truncate: offset === 0 });
      if (chunk.byteLength > 0 && r.next_offset !== offset + chunk.byteLength) {
        throw new ProviderError(ID, `write ${path}: chunk at ${offset} was not acknowledged`);
      }
    }
  }

  async readFile(path: string): Promise<Uint8Array> {
    const parts: Buffer[] = [];
    for (let offset = 0; ; ) {
      const r = await this.fs({ op: "read", path, offset, length: FILE_CHUNK });
      const chunk = Buffer.from(r.content ?? "", "base64");
      parts.push(chunk);
      offset += chunk.byteLength;
      if (r.eof || chunk.byteLength === 0 || (r.size !== undefined && offset >= r.size)) break;
    }
    return new Uint8Array(Buffer.concat(parts));
  }

  /** A public tunnel to the port. Tunnels expire, so a new one is opened once the last is near its end. */
  async url(port: number): Promise<string> {
    const cached = this.tunnels.get(port);
    if (cached && cached.expiresAt - Date.now() > 60_000) return cached.url;
    const { body } = await this.p.api<{ url?: string; expiresAt?: string }>("POST", `${this.path}/tunnels`, { port });
    if (!body.url) throw new ProviderError(ID, `tunnel for port ${port} returned no url`);
    const expiresAt = body.expiresAt ? Date.parse(body.expiresAt) : NaN;
    this.tunnels.set(port, { url: body.url, expiresAt: Number.isNaN(expiresAt) ? 0 : expiresAt });
    return body.url;
  }

  async pause(): Promise<void> {
    await this.p.api("POST", `${this.path}/pause`, {});
  }

  /** A new lifetime from now, in whole seconds (at most a day); at its end the API destroys the sandbox. */
  async endAfter(seconds: number): Promise<{ endsAt: Date }> {
    const secs = Math.min(MAX_TIMEOUT_S, Math.max(1, Math.ceil(seconds)));
    await this.p.api("POST", `${this.path}/timeout`, { timeoutSeconds: secs });
    return { endsAt: new Date(Date.now() + secs * 1000) };
  }

  async kill(): Promise<void> {
    try {
      await this.p.api("DELETE", this.path);
    } catch (err) {
      if ((err as ProviderError).status !== 404) throw err;
    }
  }
}

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}
