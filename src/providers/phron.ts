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
 * Three types, chosen by `image.phron`:
 *   Standard Sandbox    `base` (the default) or any other template: an isolated environment for running code.
 *   Standard Devbox     `computer`: a full Linux machine with its own kernel, Docker, systemd and a desktop.
 *   Performance Devbox  `computer@cpu=performance`: the same Devbox on faster processors, more sizes,
 *                       Germany only.
 * A Devbox from your own template is priced as a Standard Sandbox here unless its name ends in
 * `@cpu=performance`, because the name alone does not say it is a Devbox.
 * Sizes, as vCPUs with GiB of memory per vCPU (`phronSize` rounds a request up to one, also for the
 * price estimate):
 *   Standard Sandbox    1, 2, 4, 8, 16 or 24 vCPUs with 2, 3 or 4 GiB each
 *   Standard Devbox     1, 2, 4 or 8 vCPUs with 2, 3 or 4 GiB each
 *   Performance Devbox  1, 2, 4, 8, 16 or 24 vCPUs with 2, 3, 4 or 6 GiB each (24 vCPUs stop at 96 GiB)
 * Prices per hour (https://phron.net/pricing/sandboxes/, https://phron.net/pricing/devbox/):
 *   Standard Sandbox $0.001/vCPU + $0.00095/GiB, disk apart; Standard Devbox $0.0011 + $0.0022 and
 *   Performance Devbox $0.0014 + $0.0031, both with 10 GiB of disk per vCPU included.
 * Lifetime: `timeoutMinutes` (default 30, at least 1); the sandbox is deleted when it passes.
 * Pause keeps memory, processes and files; connect() resumes.
 * spec.env (up to 64 KiB) is set at create: every command and terminal gets it, also after connect().
 * It lives only in the sandbox's memory: a restart from disk loses it, and a template saved from the
 * sandbox does not carry it. spec.metadata (up to 16 KiB) is stored with the sandbox.
 * Ports are private, so there are no preview URLs.
 *
 * Docs: https://phron.net/docs/sandboxes/e2b/
 *       https://phron.net/docs/sandboxes/
 *       https://phron.net/docs/sandboxes/types/
 *       https://phron.net/pricing/sandboxes/
 *       https://phron.net/pricing/devbox/
 */
const ID = "phron" as const;
const DEFAULT_DOMAIN = "phronsandbox.com";
const DEFAULT_TEMPLATE = "base";

export type PhronType = "standard-sandbox" | "standard-devbox" | "performance-devbox";

/** What `image.phron` asks for. The template's name carries the type, as in Phron's E2B-compatible API. */
export function phronType(template = DEFAULT_TEMPLATE): PhronType {
  const [name, ...options] = template.split("@");
  if (options.includes("cpu=performance")) return "performance-devbox";
  return name === "computer" ? "standard-devbox" : "standard-sandbox";
}

/** USD per hour. A Standard Sandbox's rates are the catalog's `vcpuHour` and `gbHour`. */
export const PHRON_DEVBOX_RATES = {
  "standard-devbox": { vcpuHour: 0.0011, gbHour: 0.0022 },
  "performance-devbox": { vcpuHour: 0.0014, gbHour: 0.0031 },
} as const;

/** The GiB of memory sold with `vcpu` vCPUs of a type, smallest first. */
function memorySizes(type: PhronType, vcpu: number): number[] {
  return (type === "performance-devbox" && vcpu < 24 ? [2, 3, 4, 6] : [2, 3, 4]).map((n) => n * vcpu);
}

/** The smallest size of a type that holds the request. Undefined when none does. */
export function phronSize(vcpu: number, memoryGb: number, type: PhronType = "standard-sandbox"): { vcpu: number; memoryGb: number } | undefined {
  for (const v of type === "standard-devbox" ? [1, 2, 4, 8] : [1, 2, 4, 8, 16, 24]) {
    const memory = v >= vcpu ? memorySizes(type, v).find((m) => m >= memoryGb) : undefined;
    if (memory !== undefined) return { vcpu: v, memoryGb: memory };
  }
  return undefined;
}

/** The largest size of a type, for messages. */
export function phronMax(type: PhronType): { vcpu: number; memoryGb: number } {
  return type === "standard-devbox" ? { vcpu: 8, memoryGb: 32 } : { vcpu: 24, memoryGb: 96 };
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
    const template = spec.image?.phron ?? DEFAULT_TEMPLATE;
    const type = phronType(template);
    const size = phronSize(spec.vcpu ?? 2, spec.memoryGb ?? 4, type);
    const max = phronMax(type);
    if (!size) throw new ProviderError(ID, `no ${type} size fits: at most ${max.vcpu} vCPU and ${max.memoryGb} GiB`, 400);
    const { Sandbox } = await optionalImport<E2BModule>("e2b", ID);
    try {
      const sbx = await Sandbox.create(template, {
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
