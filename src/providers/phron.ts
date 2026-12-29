import { ProviderError, SetupError, type Provider, type ProviderSandbox, type SandboxSpec } from "../types.js";
import { errorStatus, optionalImport } from "../util.js";
import { E2BBox, type E2BLikeSandbox } from "./e2b.js";

type E2BModule = typeof import("e2b");

/**
 * Phron Sandboxes through their E2B-compatible API, driven with the official `e2b` SDK (2.64 or
 * later: older releases drop `cpuCount` and `memoryMB`, so every sandbox gets the template's size):
 *   API URL  https://api.<domain>
 *   domain   phronsandbox.com   (data plane: <port>-<sandboxId>.<domain>, the SDK's default)
 *
 * Auth: PHRON_API_KEY. PHRON_DOMAIN picks another domain. apiUrl is passed explicitly so a stray
 * E2B_API_URL in the environment can't redirect calls; E2B_SANDBOX_URL would still override the
 * data plane, so don't set it alongside this adapter.
 *
 * Two sandbox classes: standard sandboxes (template `base`, the default) and VM sandboxes (a virtual
 * machine with its own Linux kernel, Docker, systemd and a desktop; `image.phron: "computer"`,
 * priced per size (https://phron.net/pricing/devbox/), which the router's estimate does not cover).
 * Size: 1, 2, 4, 8 or 16 vCPU with 2 to 4 GiB each (VM sandboxes stop at 8 vCPU); `phronSize` picks it,
 * for the price estimate too.
 * Lifetime: `timeoutMinutes` (default 30, at least 1); the sandbox is deleted when it passes.
 * Pause keeps memory, processes and files; connect() resumes.
 * spec.env (up to 64 KiB) is set at create: every command and terminal gets it, also after connect().
 * It lives only in the sandbox's memory: a restart from disk loses it, and a template saved from the
 * sandbox does not carry it. spec.metadata (up to 16 KiB) is stored with the sandbox.
 * Ports are private, so there are no preview URLs.
 *
 * Docs: https://phron.net/docs/sandboxes/e2b/
 *       https://phron.net/docs/sandboxes/
 *       https://phron.net/pricing/sandboxes/
 */
const ID = "phron" as const;
const DEFAULT_DOMAIN = "phronsandbox.com";
const DEFAULT_TEMPLATE = "base";

/** The size Phron runs for a request: 1, 2, 4, 8 or 16 vCPU with 2 to 4 GiB each. Undefined when none fits. */
export function phronSize(vcpu: number, memoryGb: number): { vcpu: number; memoryGb: number } | undefined {
  const memory = Math.ceil(memoryGb);
  const v = [1, 2, 4, 8, 16].find((n) => n >= vcpu && n * 4 >= memory);
  return v === undefined ? undefined : { vcpu: v, memoryGb: Math.max(memory, v * 2) };
}

export class PhronProvider implements Provider {
  readonly id = ID;

  constructor(
    private apiKey = process.env.PHRON_API_KEY,
    private domain = process.env.PHRON_DOMAIN || DEFAULT_DOMAIN,
  ) {}

  configured(): boolean {
    return !!this.apiKey;
  }

  private conn() {
    // Without a key the SDK would fall back to E2B_API_KEY and send it to Phron.
    if (!this.apiKey) throw new SetupError("phron needs PHRON_API_KEY");
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(this.domain)) throw new SetupError(`phron: invalid domain "${this.domain}"`);
    return { apiKey: this.apiKey, domain: this.domain, apiUrl: `https://api.${this.domain}` };
  }

  async create(spec: SandboxSpec): Promise<ProviderSandbox> {
    const conn = this.conn();
    const size = phronSize(spec.vcpu ?? 2, spec.memoryGb ?? 4);
    if (!size) throw new ProviderError(ID, "no size fits: at most 16 vCPU and 64 GiB", 400);
    const { Sandbox } = await optionalImport<E2BModule>("e2b", ID);
    try {
      const sbx = await Sandbox.create(spec.image?.phron ?? DEFAULT_TEMPLATE, {
        ...conn,
        // At least a minute: the API's shortest lifetime.
        timeoutMs: Math.max(1, spec.timeoutMinutes ?? 30) * 60_000,
        cpuCount: size.vcpu,
        memoryMB: size.memoryGb * 1024,
        envs: spec.env,
        metadata: spec.metadata,
      });
      return new E2BBox(sbx as unknown as E2BLikeSandbox, ID);
    } catch (err) {
      throw wrap(err);
    }
  }

  /** Reattach by sandbox id; a paused sandbox is resumed. */
  async connect(nativeId: string): Promise<ProviderSandbox> {
    const conn = this.conn();
    const { Sandbox } = await optionalImport<E2BModule>("e2b", ID);
    try {
      return new E2BBox((await Sandbox.connect(nativeId, conn)) as unknown as E2BLikeSandbox, ID);
    } catch (err) {
      throw wrap(err);
    }
  }
}

function wrap(err: any): ProviderError {
  if (err instanceof ProviderError) return err;
  const status = err?.name === "SandboxNotFoundError" || err?.name === "NotFoundError" ? 404 : errorStatus(err);
  return new ProviderError(ID, err?.message ?? String(err), status);
}
