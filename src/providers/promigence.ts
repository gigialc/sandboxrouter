import { ProviderError, type Provider, type ProviderSandbox, type SandboxSpec } from "../types.js";
import { optionalImport } from "../util.js";
import { E2BNativeBox, type E2BPreviewSandbox } from "./e2b.js";

/**
 * Promigence via its official `@promigence/sdk` (Node 22+). The SDK's `Sandbox` class has the same
 * calls as E2B's (create, commands.run with background handles, files, pty, pause, kill), so the
 * E2B box wrapper is reused, with three differences handled here:
 *
 * - A port's address is minted on request (`ports.expose`), not derived from the sandbox id, and
 *   anyone holding it can open it. It ends with the sandbox.
 * - `setTimeout` sets the total lifetime counted from the sandbox's start, not from now, and cannot
 *   go below what has run plus 60 seconds.
 * - A paused sandbox is brought back with `resume()`; `connect` alone only attaches.
 *
 * Auth: PROMIGENCE_API_KEY (an org API key, `prom_api_...`). PROMIGENCE_API_URL optionally points
 * at another API. The SDK reads PROMIGENCE_SPEND_CAP itself; without one the organization's
 * default spend cap applies.
 * Size: a sandbox runs at the size of the snapshot it starts from. The default snapshot,
 * `promigence/base`, is 2 vCPU / 4 GiB. image.promigence = a snapshot id, an alias, or a template
 * name from `GET /v1/templates` (a registry image is not passed on: the SDK builds it on first
 * use, which is billed, and only with `allowBuild`).
 * Env vars are kept by the SDK object, not in the sandbox, so a sandbox reached again with
 * `router.get(id)` does not have the create-time `env`.
 * Billing is per second for vCPU and memory while running; a paused sandbox bills no seconds.
 *
 * Docs: https://www.promigence.ai/docs/sdk (the SDK and its compatibility `Sandbox`)
 *       https://www.promigence.ai/docs/reference/api (the REST API the SDK calls)
 *       https://www.promigence.ai/templates.json (templates and sizes)
 *       https://www.promigence.ai/#pricing
 */
const ID = "promigence" as const;

/** The members of the SDK's `Sandbox` used here beyond the E2B-style ones. */
interface PromigenceSandbox extends Omit<E2BPreviewSandbox, "getHost" | "getInfo"> {
  getInfo(): Promise<{ state?: string; created_at?: string; timeout_ms?: number }>;
  ports: { expose(port: number): Promise<{ url: string }> };
  resume(): Promise<unknown>;
}

/** `@promigence/sdk` is an optional peer dependency and not installed here, so its types are local. */
interface PromigenceModule {
  Sandbox: {
    create(snapshot: string, opts: Record<string, unknown>): Promise<PromigenceSandbox>;
    create(opts: Record<string, unknown>): Promise<PromigenceSandbox>;
    connect(sandboxId: string, opts: Record<string, unknown>): Promise<PromigenceSandbox>;
  };
}

/** The shortest lifetime `setTimeout` accepts beyond what the sandbox has already run. */
const MIN_REMAINING_MS = 60_000;

/**
 * Every error the SDK throws carries an `exitCode` (the CLI's exit code for it), and the shared box
 * reads a numeric `exitCode` on an error as "the command ran and exited with that code". So an
 * error that is not the command's own exit (the sandbox has ended, a refused request) is turned
 * into a ProviderError before the shared box sees it; otherwise a dead sandbox would look like a
 * command that ran.
 */
function commandErrors(sbx: PromigenceSandbox): PromigenceSandbox["commands"] {
  const own = (err: unknown) => ((err as { name?: string } | undefined)?.name === "CommandExitError" ? err : wrap(err));
  return {
    async run(cmd, opts) {
      const handle = await sbx.commands.run(cmd, opts).catch((err) => {
        throw own(err);
      });
      const wait = handle.wait.bind(handle);
      handle.wait = () =>
        wait().catch((err) => {
          throw own(err);
        });
      return handle;
    },
  };
}

export class PromigenceBox extends E2BNativeBox {
  constructor(private promigence: PromigenceSandbox) {
    // The shared box only calls the E2B-style members; `url` and `endAfter` are replaced below.
    super(
      {
        sandboxId: promigence.sandboxId,
        commands: commandErrors(promigence),
        files: promigence.files,
        pty: promigence.pty,
        kill: () => promigence.kill(),
        pause: () => promigence.pause(),
      } as unknown as E2BPreviewSandbox,
      ID,
    );
  }

  /** The SDK's own sandbox object, not the guarded view the shared box uses. */
  override get native(): unknown {
    return this.promigence;
  }

  /** A preview URL for the port. Anyone holding it can open it; it ends with the sandbox. */
  override async url(port: number): Promise<string> {
    try {
      return (await this.promigence.ports.expose(port)).url;
    } catch (err) {
      throw wrap(err);
    }
  }

  /**
   * End the sandbox `seconds` from now. Promigence's timeout is a total lifetime from the start, so
   * the time already run is added, and it accepts no less than 60 seconds more: `endsAt` says what
   * was really set.
   */
  override async endAfter(seconds: number): Promise<{ endsAt: Date }> {
    try {
      const info = await this.promigence.getInfo();
      const started = Date.parse(info.created_at ?? "");
      if (!Number.isFinite(started)) throw new ProviderError(ID, "the sandbox did not report when it started, so its lifetime cannot be set");
      const remaining = Math.max(MIN_REMAINING_MS, Math.round(seconds * 1000));
      const now = Date.now();
      await this.promigence.setTimeout!(now - started + remaining);
      return { endsAt: new Date(now + remaining) };
    } catch (err) {
      throw wrap(err);
    }
  }
}

export class PromigenceProvider implements Provider {
  readonly id = ID;

  constructor(
    private apiKey = process.env.PROMIGENCE_API_KEY,
    private apiUrl = process.env.PROMIGENCE_API_URL,
  ) {}

  configured(): boolean {
    return !!this.apiKey;
  }

  private conn(): Record<string, unknown> {
    if (!this.apiKey) throw new ProviderError(ID, "PROMIGENCE_API_KEY is not set");
    return { apiKey: this.apiKey, ...(this.apiUrl ? { apiUrl: this.apiUrl } : {}) };
  }

  async create(spec: SandboxSpec): Promise<ProviderSandbox> {
    const { Sandbox } = await optionalImport<PromigenceModule>("@promigence/sdk", "promigence");
    const opts = {
      ...this.conn(),
      timeoutMs: (spec.timeoutMinutes ?? 30) * 60_000,
      envs: spec.env,
      metadata: spec.metadata,
    };
    const snapshot = spec.image?.promigence;
    try {
      return new PromigenceBox(snapshot ? await Sandbox.create(snapshot, opts) : await Sandbox.create(opts));
    } catch (err) {
      throw wrap(err);
    }
  }

  /** Reattach by sandbox id; a paused sandbox is resumed. */
  async connect(nativeId: string): Promise<ProviderSandbox> {
    const { Sandbox } = await optionalImport<PromigenceModule>("@promigence/sdk", "promigence");
    try {
      const sbx = await Sandbox.connect(nativeId, this.conn());
      if ((await sbx.getInfo()).state === "paused") await sbx.resume();
      return new PromigenceBox(sbx);
    } catch (err) {
      throw wrap(err);
    }
  }
}

/** The SDK's errors carry an HTTP status and a `fix`; both are kept. */
function wrap(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  const e = err as { message?: string; status?: number; fix?: string } | undefined;
  const message = e?.message ?? String(err);
  return new ProviderError(ID, e?.fix && !message.includes(e.fix) ? `${message} (${e.fix})` : message, typeof e?.status === "number" ? e.status : undefined);
}
