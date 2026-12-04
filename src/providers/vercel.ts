import { vercelSandboxSize } from "../catalog.js";
import { ProviderError, RouterError, type ExecOptions, type ExecResult, type Provider, type ProviderProcess, type ProviderSandbox, type SandboxSpec, type StartOptions } from "../types.js";
import { DEFAULT_EXEC_TIMEOUT_S, errorStatus, killedByTimeout, optionalImport, timeoutError, toBytes, wrapCommand } from "../util.js";

type VercelModule = typeof import("@vercel/sandbox");
type VercelSandbox = Awaited<ReturnType<VercelModule["Sandbox"]["get"]>>;

/** Runtime names `@vercel/sandbox` took before version 5, and the managed image each one is now. */
const OLD_RUNTIMES: Record<string, string> = { node22: "vercel/sandbox/node:22", node24: "vercel/sandbox/node:24", node26: "vercel/sandbox/node:26" };

/**
 * The image to start from. Since `@vercel/sandbox` 5 a sandbox starts from a Vercel Container Registry
 * image ("vercel/sandbox/node:22", "my-repo:v1"), not a runtime name. The old Node runtime names still
 * work; an old Python one is refused, since only another Python version is offered now.
 */
export function vercelImage(image: string): string {
  if (OLD_RUNTIMES[image]) return OLD_RUNTIMES[image];
  if (/^python3\.\d+$/.test(image)) {
    throw new RouterError(`vercel: "${image}" was a runtime name, and Vercel now starts from images: pass image: { vercel: "vercel/sandbox/python:3.14" } or your own`, [], "bad_request");
  }
  return image;
}

/**
 * Vercel Sandbox via `@vercel/sandbox`. Auth: VERCEL_OIDC_TOKEN (from `vercel env pull`), or
 * VERCEL_TOKEN + VERCEL_TEAM_ID + VERCEL_PROJECT_ID. Memory is fixed at 2 GB per vCPU.
 */
export class VercelProvider implements Provider {
  readonly id = "vercel" as const;

  configured(): boolean {
    const e = process.env;
    return !!e.VERCEL_OIDC_TOKEN || (!!e.VERCEL_TOKEN && !!e.VERCEL_TEAM_ID && !!e.VERCEL_PROJECT_ID);
  }

  private creds() {
    const e = process.env;
    return e.VERCEL_TOKEN && e.VERCEL_TEAM_ID && e.VERCEL_PROJECT_ID
      ? { token: e.VERCEL_TOKEN, teamId: e.VERCEL_TEAM_ID, projectId: e.VERCEL_PROJECT_ID }
      : {};
  }

  async create(spec: SandboxSpec): Promise<ProviderSandbox> {
    const { Sandbox } = await optionalImport<VercelModule>("@vercel/sandbox", "vercel");
    const { vcpu: vcpus } = vercelSandboxSize(spec);
    const sbx = await Sandbox.create({
      ...this.creds(),
      // Without an image Vercel starts its own default (vercel/sandbox/universal).
      ...(spec.image?.vercel ? { image: vercelImage(spec.image.vercel) } : {}),
      timeout: (spec.timeoutMinutes ?? 30) * 60_000,
      resources: { vcpus },
      env: spec.env,
      tags: spec.metadata,
      ...(spec.ports?.length ? { ports: spec.ports } : {}),
      // v3 keeps sandboxes by default and restarts a stopped one on the next command; a router
      // sandbox is single-use, so nothing should outlive kill().
      persistent: false,
    });
    return new VercelBox(sbx);
  }

  async connect(nativeId: string): Promise<ProviderSandbox> {
    const { Sandbox } = await optionalImport<VercelModule>("@vercel/sandbox", "vercel");
    return new VercelBox(await Sandbox.get({ ...this.creds(), name: nativeId }));
  }
}

class VercelBox implements ProviderSandbox {
  /** The provider SDK's own sandbox object, for what the router doesn't cover (RoutedSandbox.native). */
  get native(): unknown {
    return this.sbx;
  }

  readonly nativeId: string;
  constructor(private sbx: VercelSandbox) {
    this.nativeId = sbx.name;
  }

  async exec(cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const t0 = Date.now();
    const seconds = opts.timeoutSeconds ?? DEFAULT_EXEC_TIMEOUT_S;
    // `timeoutMs` makes the sandbox SIGKILL the process at the deadline. The abort signal only
    // guards this client's wait, so it runs a little longer and never ends a healthy command.
    const signal = AbortSignal.timeout((seconds + 15) * 1000);
    try {
      const params = { cmd: "sh", args: ["-c", wrapCommand(cmd)], cwd: opts.cwd, env: opts.env, signal, timeoutMs: seconds * 1000 };
      if (opts.onStdout || opts.onStderr) {
        const running = await this.sbx.runCommand({ ...params, detached: true });
        let stdout = "";
        let stderr = "";
        for await (const line of running.logs({ signal })) {
          if (line.stream === "stdout") {
            stdout += line.data;
            opts.onStdout?.(line.data);
          } else {
            stderr += line.data;
            opts.onStderr?.(line.data);
          }
        }
        const done = await running.wait({ signal });
        if (killedByTimeout(done.exitCode, Date.now() - t0, seconds)) throw timeoutError("vercel", seconds);
        return { exitCode: done.exitCode, stdout, stderr, durationMs: Date.now() - t0 };
      }
      const r = await this.sbx.runCommand(params);
      if (killedByTimeout(r.exitCode, Date.now() - t0, seconds)) throw timeoutError("vercel", seconds);
      const [stdout, stderr] = await Promise.all([r.stdout(), r.stderr()]);
      return { exitCode: r.exitCode, stdout, stderr, durationMs: Date.now() - t0 };
    } catch (err: any) {
      if (err instanceof ProviderError) throw err;
      if (err?.name === "TimeoutError" || err?.name === "AbortError") throw timeoutError("vercel", seconds);
      throw new ProviderError("vercel", err?.message ?? String(err));
    }
  }

  url(port: number): string {
    try {
      return this.sbx.domain(port);
    } catch (err) {
      if (err instanceof Error && err.message === `No route for port ${port}`) {
        throw new ProviderError("vercel", `port ${port} was not requested when this sandbox was created`, 400);
      }
      throw err;
    }
  }

  async start(cmd: string, opts: StartOptions = {}): Promise<ProviderProcess> {
    try {
      const command = await this.sbx.runCommand({
        cmd: "sh",
        args: ["-c", cmd],
        cwd: opts.cwd,
        env: opts.env,
        detached: true,
      });
      return {
        async kill() {
          try {
            await command.kill("SIGKILL");
          } catch (err) {
            const status = errorStatus(err);
            if (status !== 404) throw new ProviderError("vercel", err instanceof Error ? err.message : String(err), status);
          }
        },
      };
    } catch (err) {
      throw new ProviderError("vercel", err instanceof Error ? err.message : String(err), errorStatus(err));
    }
  }

  async writeFile(path: string, content: string | Uint8Array): Promise<void> {
    await this.sbx.writeFiles([{ path, content: Buffer.from(toBytes(content)) }]);
  }

  async readFile(path: string): Promise<Uint8Array> {
    const buf = await this.sbx.readFileToBuffer({ path });
    if (!buf) throw new ProviderError("vercel", `no such file: ${path}`);
    return new Uint8Array(buf);
  }

  async kill(): Promise<void> {
    // stop() only ends the session: the next SDK call would start it again. delete() makes it inert.
    await this.sbx.delete({ deleteOrphanSnapshots: true });
  }
}
