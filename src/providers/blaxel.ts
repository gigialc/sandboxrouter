import { DEFAULT_MEMORY_GB, DEFAULT_VCPU, info } from "../catalog.js";
import { ProviderError, type ExecOptions, type ExecResult, type Provider, type ProviderProcess, type ProviderSandbox, type SandboxSpec, type StartOptions } from "../types.js";
import { DEFAULT_EXEC_TIMEOUT_S, errorStatus, optionalImport, timeoutError, toBytes } from "../util.js";

type BlaxelModule = typeof import("@blaxel/core");
type BlaxelSandbox = InstanceType<BlaxelModule["SandboxInstance"]>;

/** Blaxel's public base image (the SDK's own default). Set image.blaxel for another image or a `bl deploy` template. */
const DEFAULT_IMAGE = "blaxel/base-image:latest";
/** Blaxel rejects a max-age ttl under 5 minutes. */
const MIN_TTL_MINUTES = 5;
const PREVIEW_TTL_MS = 30 * 60_000;

/**
 * Blaxel sandboxes via `@blaxel/core`. Auth: BL_API_KEY + BL_WORKSPACE (or `bl login`).
 * Region: BL_REGION, else us-pdx-1. Blaxel sizes by memory only and gives 1 vCPU per 2 GB,
 * so memory is max(memoryGb, 2 × vcpu) GB. Idle sandboxes drop to standby on their own and
 * wake on the next call. No pause(): archiving is a preview Blaxel enables per workspace (others
 * get 403 "Archiving a sandbox is in preview and is not enabled for this workspace", 2026-11-05).
 * kill() waits until the sandbox is gone, because Blaxel deletes asynchronously.
 * Preview URLs create private previews on demand and carry a short-lived Blaxel preview token.
 */
export class BlaxelProvider implements Provider {
  readonly id = "blaxel" as const;
  private ready?: Promise<BlaxelModule>;

  constructor(
    private apiKey = process.env.BL_API_KEY,
    private workspace = process.env.BL_WORKSPACE,
    private region = process.env.BL_REGION ?? "us-pdx-1",
  ) {}

  configured(): boolean {
    return !!this.apiKey && !!this.workspace;
  }

  /** Load the SDK once and point its (global) settings at our credentials. */
  private sdk(): Promise<BlaxelModule> {
    this.ready ??= optionalImport<BlaxelModule>("@blaxel/core", "blaxel").then((m) => {
      if (this.apiKey && this.workspace) m.initialize({ apiKey: this.apiKey, workspace: this.workspace });
      return m;
    });
    return this.ready;
  }

  async create(spec: SandboxSpec): Promise<ProviderSandbox> {
    const { SandboxInstance } = await this.sdk();
    const memoryGb = Math.max(spec.memoryGb ?? DEFAULT_MEMORY_GB, (spec.vcpu ?? DEFAULT_VCPU) * 2);
    const ttlMinutes = Math.max(MIN_TTL_MINUTES, Math.round(spec.timeoutMinutes ?? 30));
    try {
      const sbx = await SandboxInstance.create({
        image: spec.image?.blaxel ?? DEFAULT_IMAGE,
        memory: Math.round(memoryGb * 1024),
        region: this.region,
        envs: Object.entries(spec.env ?? {}).map(([name, value]) => ({ name, value })),
        labels: spec.metadata,
        // Max-age from creation, not an idle timeout.
        ttl: `${ttlMinutes}m`,
      });
      return new BlaxelBox(sbx);
    } catch (err) {
      throw wrap(err);
    }
  }

  /** Reattach by sandbox name; an archived (paused) sandbox is unarchived first. */
  async connect(nativeId: string): Promise<ProviderSandbox> {
    const { SandboxInstance } = await this.sdk();
    try {
      let sbx = await SandboxInstance.get(nativeId);
      if (sbx.status === "ARCHIVED" || sbx.status === "ARCHIVING") sbx = await SandboxInstance.unarchive(nativeId);
      return new BlaxelBox(sbx);
    } catch (err) {
      throw wrap(err);
    }
  }
}

class BlaxelBox implements ProviderSandbox {
  /** The provider SDK's own sandbox object, for what the router doesn't cover (RoutedSandbox.native). */
  get native(): unknown {
    return this.sbx;
  }

  readonly nativeId: string;
  constructor(private sbx: BlaxelSandbox) {
    const name = sbx.metadata.name;
    if (!name) throw new ProviderError("blaxel", "sandbox has no name");
    this.nativeId = name;
  }

  async exec(cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const t0 = Date.now();
    const timeoutSeconds = opts.timeoutSeconds ?? DEFAULT_EXEC_TIMEOUT_S;
    let r;
    try {
      // With onStdout/onStderr the SDK streams logs from the same request as the command runs.
      // The sandbox kills the command at `timeout` and reports it with status "killed".
      r = await this.sbx.process.exec({
        command: cmd,
        workingDir: opts.cwd,
        env: opts.env,
        timeout: timeoutSeconds,
        waitForCompletion: true,
        onStdout: opts.onStdout,
        onStderr: opts.onStderr,
      });
      if (r.status === "running") r = await this.sbx.process.wait(r.pid, { maxWait: (timeoutSeconds + 15) * 1000 });
    } catch (err) {
      const e = wrap(err);
      // A real account answers a command that passes its limit with 422 "process timed out after N seconds".
      if (e.status === 422 && /timed out/i.test(e.message)) throw timeoutError("blaxel", timeoutSeconds);
      throw e;
    }
    if (r.status === "killed" || r.status === "stopped") {
      if (Date.now() - t0 >= timeoutSeconds * 1000 - 250) throw timeoutError("blaxel", timeoutSeconds);
      throw new ProviderError("blaxel", `command ${r.status} before it finished`);
    }
    // A nonzero exit is a result (status "failed"), not an error.
    return { exitCode: r.exitCode, stdout: r.stdout ?? "", stderr: r.stderr ?? "", durationMs: Date.now() - t0 };
  }

  async url(port: number): Promise<string> {
    if (info("blaxel").limits.reservedPorts?.includes(port)) throw new ProviderError("blaxel", `port ${port} is reserved`, 400);
    try {
      const preview = await this.sbx.previews.createIfNotExists({
        metadata: { name: `sandboxrouter-${port}` },
        spec: { port, public: false },
      });
      // Never reuse a conflicting preview or turn even a previously created one public.
      if (preview.spec.port !== port || preview.spec.public === true) {
        throw new ProviderError("blaxel", `existing preview for port ${port} has different access or routing settings`, 409);
      }
      const url = new URL(preview.url);
      if (url.protocol !== "https:") throw new ProviderError("blaxel", "preview did not return an HTTPS URL");
      const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS);
      const token = typeof preview.tokens.createIfExpired === "function"
        ? await preview.tokens.createIfExpired(expiresAt, 60_000)
        : await preview.tokens.create(expiresAt);
      url.searchParams.set("bl_preview_token", token.value);
      return url.toString();
    } catch (err) {
      throw wrap(err);
    }
  }

  async start(cmd: string, opts: StartOptions = {}): Promise<ProviderProcess> {
    try {
      const process = await this.sbx.process.exec({
        command: cmd,
        workingDir: opts.cwd,
        env: opts.env,
        waitForCompletion: false,
        keepAlive: true,
        timeout: 0,
      });
      return {
        kill: async () => {
          try {
            await this.sbx.process.kill(process.pid);
          } catch (err) {
            const error = wrap(err);
            if (error.status !== 404) throw error;
          }
        },
      };
    } catch (err) {
      throw wrap(err);
    }
  }

  async writeFile(path: string, content: string | Uint8Array): Promise<void> {
    try {
      await this.sbx.fs.writeBinary(path, toBytes(content));
    } catch (err) {
      throw wrap(err);
    }
  }

  async readFile(path: string): Promise<Uint8Array> {
    try {
      return new Uint8Array(await (await this.sbx.fs.readBinary(path)).arrayBuffer());
    } catch (err) {
      throw wrap(err);
    }
  }

  /**
   * A private preview with a token of its own: opened once with `bl_preview_token` in the URL, the
   * browser then keeps it in a cookie. Blaxel stops the token at its expiry; deleting it ends it early.
   */
  async privateUrl(port: number, expiresInSeconds: number): Promise<{ url: string; expiresAt: Date; reaches: "interface"; revoke(): Promise<void> }> {
    if (info("blaxel").limits.reservedPorts?.includes(port)) throw new ProviderError("blaxel", `port ${port} is reserved`, 400);
    try {
      const preview = await this.sbx.previews.createIfNotExists({
        metadata: { name: `sandboxrouter-${port}` },
        spec: { port, public: false },
      });
      if (preview.spec.port !== port || preview.spec.public === true) {
        throw new ProviderError("blaxel", `existing preview for port ${port} has different access or routing settings`, 409);
      }
      const url = new URL(preview.url);
      if (url.protocol !== "https:") throw new ProviderError("blaxel", "preview did not return an HTTPS URL");
      const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);
      const token = await preview.tokens.create(expiresAt);
      url.searchParams.set("bl_preview_token", token.value);
      return {
        url: url.toString(),
        expiresAt,
        // Seen on a real account (2026-12-04): a preview of an app bound to 127.0.0.1 times out, one bound to 0.0.0.0 answers.
        reaches: "interface",
        revoke: async () => {
          try {
            await preview.tokens.delete(token.name);
          } catch (err) {
            throw wrap(err);
          }
        },
      };
    } catch (err) {
      throw wrap(err);
    }
  }

  /** A "date" expiration policy: Blaxel deletes the sandbox at that time. It replaces the lifetime set at create. */
  async endAfter(seconds: number): Promise<{ endsAt: Date }> {
    const endsAt = new Date(Date.now() + Math.max(1, Math.round(seconds)) * 1000);
    try {
      const { SandboxInstance } = await optionalImport<BlaxelModule>("@blaxel/core", "blaxel");
      await SandboxInstance.updateLifecycle(this.nativeId, { expirationPolicies: [{ type: "date", action: "delete", value: endsAt.toISOString() }] });
    } catch (err) {
      throw wrap(err);
    }
    return { endsAt };
  }

  async kill(): Promise<void> {
    try {
      await this.sbx.delete();
    } catch (err) {
      throw wrap(err);
    }
    // Deletion is asynchronous: wait (up to 20 s) until the sandbox is gone or terminated.
    const { SandboxInstance } = await optionalImport<BlaxelModule>("@blaxel/core", "blaxel");
    for (let i = 0; i < 40; i++) {
      try {
        const s = await SandboxInstance.get(this.nativeId);
        if (s.status === "TERMINATED") return;
      } catch {
        return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

function wrap(err: any): ProviderError {
  if (err instanceof ProviderError) return err;
  const status = errorStatus(err) ?? (typeof err?.code === "number" ? err.code : undefined);
  // The SDK sometimes throws the plain API body ({ code, error }), not an Error.
  const message = err?.message ?? err?.error ?? (typeof err === "object" ? JSON.stringify(err) : String(err));
  return new ProviderError("blaxel", message, status);
}
