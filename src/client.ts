import type { Candidate, Quote, Size } from "./router.js";
import { copyFiles, moveSandbox, type CopyOptions, type CopyResult, type FileBox, type MoveOptions } from "./move.js";
import type { Attempt, Capability, ExecOptions, ExecResult, RouteOptions, RouterErrorCode, SandboxProcess, SandboxSpec, StartOptions } from "./types.js";

/**
 * Client for the sandboxrouter HTTP API: the hosted service (one key, prepaid credits) or your own
 * `sandboxrouter serve`. Provider keys live on the server; this side only needs the one key.
 *
 *   const sr = new Client({ apiKey: process.env.SANDBOXROUTER_API_KEY });
 *   const sbx = await sr.create({ vcpu: 2, memoryGb: 4 });
 *   console.log(sbx.provider, (await sbx.exec("python3 -c 'print(6*7)'")).stdout);
 *   await sbx.kill();
 */
export class Client {
  readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly fetch: typeof fetch;

  constructor(opts: { apiKey?: string; baseUrl?: string; fetch?: typeof fetch } = {}) {
    this.baseUrl = (opts.baseUrl ?? process.env.SANDBOXROUTER_URL ?? DEFAULT_URL).replace(/\/+$/, "");
    this.apiKey = opts.apiKey ?? process.env.SANDBOXROUTER_API_KEY ?? process.env.SANDBOXROUTER_TOKEN;
    this.fetch = opts.fetch ?? globalThis.fetch;
  }

  /** @internal */
  async request(method: string, path: string, body?: unknown, accept = "application/json", headers: Record<string, string> = {}): Promise<Response> {
    const raw = body instanceof Uint8Array;
    const res = await this.fetch(this.baseUrl + path, {
      method,
      headers: {
        Accept: accept,
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": raw ? "application/octet-stream" : "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? (body as unknown as BodyInit) : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      let parsed: { error?: string; attempts?: Attempt[]; code?: RouterErrorCode } = {};
      try {
        parsed = JSON.parse(text);
      } catch {}
      throw new ClientError(res.status, parsed.error ?? (text || res.statusText), parsed.attempts ?? [], parsed.code);
    }
    return res;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.request(method, path, body)).json() as Promise<T>;
  }

  /** Providers this server can route to, with prices at the default size. */
  async providers(): Promise<{ id: string; configured: boolean; estimatedHourlyUsd: number; listHourlyUsd: number; size: Size; capabilities?: Capability[] }[]> {
    return (await this.json<{ providers: any[] }>("GET", "/v1/providers")).providers;
  }

  /** Dry run: which providers would be tried, in order, each with its price, size and any reason it's skipped. */
  async route(spec: SandboxSpec = {}, route: RouteOptions = {}): Promise<Candidate[]> {
    return (await this.json<{ candidates: Candidate[] }>("POST", "/v1/route", { ...spec, ...route })).candidates;
  }

  /** Where a create would land and what the run would cost, without starting anything (a hosted service includes its fee). */
  async quote(spec: SandboxSpec = {}, route: RouteOptions = {}): Promise<Quote> {
    return this.json<Quote>("POST", "/v1/quote", { ...spec, ...route });
  }

  /**
   * Start a sandbox on the first provider that works, as the server routes it. With `idempotencyKey`,
   * sending the same create again (say, after a timeout) returns the same sandbox instead of starting
   * a second one; use a new key for each sandbox you mean to start.
   */
  async create(spec: SandboxSpec = {}, route: RouteOptions = {}, opts: { idempotencyKey?: string } = {}): Promise<RemoteSandbox> {
    const headers: Record<string, string> = opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : {};
    const res = await this.request("POST", "/v1/sandboxes", { ...spec, ...route }, "application/json", headers);
    const r = (await res.json()) as CreateResponse;
    return new RemoteSandbox(this, r.id, r.provider, { ...r, replayed: res.headers.get("idempotent-replayed") === "true" });
  }

  /** Copy a folder from one sandbox to another, on any two providers. The files pass through this machine. */
  copy(from: FileBox, to: FileBox, opts: CopyOptions = {}): Promise<CopyResult> {
    return copyFiles(from, to, opts);
  }

  /**
   * Move a sandbox's folder to a new sandbox and kill the old one: on another provider by default,
   * or on the ones `provider` names. If the new one can't start or the copy fails, the old sandbox is left running.
   */
  move(from: FileBox, opts: MoveOptions = {}): Promise<RemoteSandbox & { moved: CopyResult }> {
    return moveSandbox({ candidates: (spec, route) => this.route(spec, route), create: (spec, route) => this.create(spec, route) }, from, opts);
  }

  /** A handle on a sandbox you created earlier. */
  sandbox(id: string): RemoteSandbox {
    return new RemoteSandbox(this, id, id.split(":")[0]);
  }

  /**
   * Workspaces, on the hosted service: a computer with an id that outlives any one sandbox. It sleeps
   * when nothing has used it for a while and wakes on the next call, with its files as you left them.
   *
   *   const ws = await sr.workspaces.create({ name: "my desk" });
   *   await ws.exec("echo hello > note.txt");
   *   // ...hours later, from anywhere:
   *   const again = sr.workspaces.get(ws.id);
   *   console.log((await again.exec("cat note.txt")).stdout);
   */
  readonly workspaces = {
    create: async (opts: WorkspaceOptions = {}): Promise<RemoteWorkspace> => {
      const info = await this.json<WorkspaceInfo>("POST", "/v1/workspaces", opts);
      return new RemoteWorkspace(this, info.id, info);
    },
    list: async (): Promise<WorkspaceInfo[]> => (await this.json<{ workspaces: WorkspaceInfo[] }>("GET", "/v1/workspaces")).workspaces,
    /** A handle to a workspace you already have. No request is made until you use it. */
    get: (id: string): RemoteWorkspace => new RemoteWorkspace(this, id),
  };
}

/** What a workspace is created with: a sandbox's size and routing options, plus how it sleeps and what it keeps. */
export interface WorkspaceOptions extends Pick<SandboxSpec, "vcpu" | "memoryGb" | "image" | "env">, Pick<RouteOptions, "provider" | "strategy" | "fallback" | "maxHourlyUsd"> {
  name?: string;
  /** Seconds without a call before it sleeps. Default 300, at least 60. */
  idleSeconds?: number;
  /** "price": when it goes idle, move it to a provider that is much cheaper. Default "off". */
  autoMove?: "off" | "price";
  /** The folder snapshots and moves carry. Default: the folder commands run in. */
  folder?: string;
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  state: "awake" | "asleep" | "gone";
  provider: string;
  size: { vcpu: number; memoryGb: number };
  idleSeconds: number;
  autoMove: "off" | "price";
  /** What it is charged per hour right now: 0 while asleep. */
  hourlyUsd: number;
  costUsd: number;
  /** Billed awake periods so far: the first start, each wake, each move or restore. */
  sessions: number;
  createdAt: string;
  lastUsedAt: string;
  folder?: string;
  /** The copy of its folder kept outside the provider, from the last time it went to sleep. */
  snapshot: { at: string; bytes: number } | null;
  /** Why the last attempt left no new snapshot. */
  snapshotNote?: string;
  sleptAt?: string;
  /** When a sleeping workspace is deleted if nothing wakes it. */
  deletedIfAsleepUntil?: string;
}

/** What a call adds when the workspace was asleep, or had to be rebuilt from its snapshot on another provider. */
export interface WorkspaceWake {
  woke: boolean;
  wakeMs?: number;
  restored?: { from: string; to: string; snapshotAt: string; folder: string };
}

/** A workspace on the hosted service. Calls wake it when it sleeps. */
export class RemoteWorkspace {
  /**
   * @internal
   * @param created What the create call answered, when this handle came from `workspaces.create`.
   */
  constructor(
    private readonly client: Client,
    readonly id: string,
    readonly created?: WorkspaceInfo,
  ) {}

  private path(suffix = "") {
    return `/v1/workspaces/${encodeURIComponent(this.id)}${suffix}`;
  }

  private async json<T>(method: string, suffix = "", body?: unknown): Promise<T> {
    return (await this.client.request(method, this.path(suffix), body)).json() as Promise<T>;
  }

  /** Its state, provider and cost now. */
  info(): Promise<WorkspaceInfo> {
    return this.json("GET");
  }

  /** Run a command, waking the workspace first if it sleeps. `woke` and `restored` say what that took. */
  exec(cmd: string, opts: Pick<ExecOptions, "cwd" | "env" | "timeoutSeconds"> = {}): Promise<ExecResult & WorkspaceWake> {
    return this.json("POST", "/exec", { cmd, ...opts });
  }

  async writeFile(path: string, content: string | Uint8Array): Promise<void> {
    const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
    await this.client.request("PUT", this.path(`/files?path=${encodeURIComponent(path)}`), data);
  }

  async readFile(path: string): Promise<Uint8Array> {
    const res = await this.client.request("GET", this.path(`/files?path=${encodeURIComponent(path)}`), undefined, "application/octet-stream");
    return new Uint8Array(await res.arrayBuffer());
  }

  async readText(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readFile(path));
  }

  /** Put it to sleep now: paused, files kept, nothing charged until the next call. */
  sleep(): Promise<WorkspaceInfo> {
    return this.json("POST", "/sleep");
  }

  wake(): Promise<WorkspaceInfo & WorkspaceWake> {
    return this.json("POST", "/wake");
  }

  /** Save its folder outside the provider now. One is also taken every time it goes to sleep. */
  snapshot(): Promise<WorkspaceInfo> {
    return this.json("POST", "/snapshot");
  }

  /** Move it to another provider (the cheapest other one when none is named). Its folder is copied; the id stays. */
  move(opts: { provider?: string } = {}): Promise<WorkspaceInfo & { moved: { from: string; to: string; folder: string; movedTo: string; bytes: number } }> {
    return this.json("POST", "/move", opts);
  }

  /** Delete the workspace, its sandbox and its snapshot. */
  async delete(): Promise<void> {
    await this.client.request("DELETE", this.path());
  }
}

const DEFAULT_URL = "http://127.0.0.1:8787";

export class ClientError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly attempts: Attempt[] = [],
    /** The server's RouterErrorCode, when the router refused or failed (e.g. "no_provider", "all_failed"). */
    readonly code?: RouterErrorCode,
  ) {
    super(`${status}: ${message}`);
    this.name = "ClientError";
  }
}

/** What POST /v1/sandboxes answers. A hosted service may add fields (e.g. what it charges). */
export interface CreateResponse {
  id: string;
  provider: string;
  size?: Size;
  estimatedHourlyUsd?: number;
  listHourlyUsd?: number;
  attempts: Attempt[];
  [field: string]: unknown;
}

export class RemoteSandbox {
  readonly estimatedHourlyUsd?: number;
  readonly listHourlyUsd?: number;
  readonly size?: Size;
  readonly attempts: Attempt[];

  constructor(
    private readonly client: Client,
    readonly id: string,
    readonly provider: string,
    /** The full create response, including any fields the server added. Empty for `client.sandbox(id)`. */
    readonly details: Partial<CreateResponse> = {},
  ) {
    this.estimatedHourlyUsd = details.estimatedHourlyUsd;
    this.listHourlyUsd = details.listHourlyUsd;
    this.size = details.size;
    this.attempts = details.attempts ?? [];
  }

  private path(suffix = "") {
    return `/v1/sandboxes/${encodeURIComponent(this.id)}${suffix}`;
  }

  async exec(cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const { onStdout, onStderr, ...rest } = opts;
    const body = { cmd, ...rest };
    if (!onStdout && !onStderr) return (await this.client.request("POST", this.path("/exec"), body)).json() as Promise<ExecResult>;

    const res = await this.client.request("POST", this.path("/exec"), { ...body, stream: true }, "text/event-stream");
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, end);
        buf = buf.slice(end + 2);
        const event = /^event: ?(.*)$/m.exec(block)?.[1] ?? "message";
        const data = block
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(l[5] === " " ? 6 : 5))
          .join("\n");
        const payload = JSON.parse(data);
        if (event === "stdout") onStdout?.(payload);
        else if (event === "stderr") onStderr?.(payload);
        else if (event === "result") return payload as ExecResult;
        else if (event === "error") throw new ClientError(payload.status ?? 502, payload.error ?? data, [], payload.code);
      }
    }
    throw new ClientError(502, "stream ended before the command finished");
  }

  /** Get the HTTP preview URL. Some providers need the port declared when creating the sandbox. */
  async url(port: number): Promise<string> {
    const response = await this.client.request("GET", this.path(`/ports/${encodeURIComponent(String(port))}`));
    return ((await response.json()) as { url: string }).url;
  }

  /** Start a background command. The returned process can be killed without killing its sandbox. */
  async start(cmd: string, opts: StartOptions = {}): Promise<SandboxProcess> {
    const response = await this.client.request("POST", this.path("/processes"), { ...opts, cmd });
    const { id } = (await response.json()) as { id: string };
    const path = this.path(`/processes/${encodeURIComponent(id)}`);
    let stopping: Promise<void> | undefined;
    return {
      id,
      kill: () => stopping ??= this.client.request("DELETE", path).then(() => {}).catch((err) => {
        stopping = undefined;
        throw err;
      }),
    };
  }

  async writeFile(path: string, content: string | Uint8Array): Promise<void> {
    const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
    await this.client.request("PUT", this.path(`/files?path=${encodeURIComponent(path)}`), data);
  }

  async readFile(path: string): Promise<Uint8Array> {
    const res = await this.client.request("GET", this.path(`/files?path=${encodeURIComponent(path)}`), undefined, "application/octet-stream");
    return new Uint8Array(await res.arrayBuffer());
  }

  async readText(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readFile(path));
  }

  async pause(): Promise<void> {
    await this.client.request("POST", this.path("/pause"));
  }

  async kill(): Promise<void> {
    await this.client.request("DELETE", this.path());
  }

  /** `await using sbx = await client.create()` kills it when the block ends. */
  async [Symbol.asyncDispose]() {
    await this.kill();
  }
}
