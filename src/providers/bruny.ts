import { BRUNY_SIZES } from "../catalog.js";
import { ProviderError, type Provider, type ProviderSandbox, type SandboxSpec } from "../types.js";
import { optionalImport } from "../util.js";
import { E2BCompatBox, type E2BLikeSandbox } from "./e2b.js";

type E2BModule = typeof import("e2b");

/**
 * Bruny (bruny.dev) through its E2B-compatible API, driven with the official `e2b` SDK:
 *   API URL  https://app.bruny.dev/e2b-api
 *   domain   bruny.link   (envd: https://49983-<sandboxId>.bruny.link, the SDK's default form)
 * Served: create, list, get, pause, connect (resumes a paused sandbox), kill; commands, files and pty
 * through envd. Not served: custom templates, snapshots, metrics, changing a running sandbox's
 * timeout (setTimeout), addresses for ports other than envd's, and internet-access limits.
 *
 * Auth: BRUNY_API_KEY, a Bruny API key (abx_...), made under API keys in the dashboard. apiUrl and
 * domain are passed explicitly so a stray E2B_API_URL in the environment can't redirect calls
 * (BRUNY_API_URL replaces the API's address, only for a proxy or a test server);
 * E2B_SANDBOX_URL would still override the data plane, so don't set it alongside this adapter.
 *
 * Size: a template is one of Bruny's fixed sizes (catalog.ts BRUNY_SIZES); the adapter picks the
 * smallest that covers vcpu/memoryGb. image.bruny = a size ID from GET https://app.bruny.dev/v1/plans
 * (no key needed), used as-is.
 * Lifetime: timeout 1 s to 24 h. A running sandbox past its timeout is deleted with its disk; a
 * paused one is kept until it is killed. Pause keeps memory and disk and bills nothing while paused.
 * Region: the first region on offer (Kuala Lumpur). Machines are full VMs (Debian 13).
 *
 * Docs: https://docs.bruny.dev/e2b-api
 *       https://docs.bruny.dev/#api
 *       https://bruny.dev/#pricing
 */
const ID = "bruny" as const;

const API_URL = "https://app.bruny.dev/e2b-api";
const DOMAIN = "bruny.link";
/** Longest timeout the E2B-compatible API takes. */
const MAX_TIMEOUT_MS = 86_400_000;

/** Bruny's fixed sizes: the smallest one that covers the request. */
export function brunyTemplate(spec: SandboxSpec): string {
  const vcpu = spec.vcpu ?? 2;
  const memoryGb = spec.memoryGb ?? 4;
  const fit = BRUNY_SIZES.find((s) => s.vcpu >= vcpu && s.memoryGb >= memoryGb);
  if (!fit) {
    const max = BRUNY_SIZES[BRUNY_SIZES.length - 1];
    throw new ProviderError(ID, `no Bruny size has ${vcpu} vCPU / ${memoryGb} GB (largest: ${max.vcpu} vCPU / ${max.memoryGb} GB)`, 400);
  }
  return fit.template;
}

/** The E2B box plus pause. No endAfter: Bruny doesn't serve setTimeout. */
export class BrunyBox extends E2BCompatBox {
  /** Saves memory and disk; Sandbox.connect (router.get) resumes it. */
  async pause(): Promise<void> {
    try {
      await this.sbx.pause();
    } catch (err) {
      throw wrap(err);
    }
  }
}

export class BrunyProvider implements Provider {
  readonly id = ID;

  constructor(
    private apiKey = process.env.BRUNY_API_KEY,
    /** The API's address; set BRUNY_API_URL only for a proxy or a test server. */
    private apiUrl = process.env.BRUNY_API_URL || API_URL,
  ) {}

  configured(): boolean {
    return !!this.apiKey;
  }

  /** @internal Connection options for the e2b SDK. */
  conn(): { apiKey: string; domain: string; apiUrl: string } {
    if (!this.apiKey) throw new ProviderError(ID, "BRUNY_API_KEY is not set");
    return { apiKey: this.apiKey, domain: DOMAIN, apiUrl: this.apiUrl };
  }

  async create(spec: SandboxSpec): Promise<ProviderSandbox> {
    const conn = this.conn();
    const template = spec.image?.bruny ?? brunyTemplate(spec);
    const { Sandbox } = await optionalImport<E2BModule>("e2b", "bruny");
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1, spec.timeoutMinutes ?? 30) * 60_000);
    try {
      const sbx = await Sandbox.create(template, {
        ...conn,
        timeoutMs,
        envs: spec.env,
        metadata: spec.metadata,
      });
      return new BrunyBox(sbx as unknown as E2BLikeSandbox, ID);
    } catch (err) {
      throw wrap(err);
    }
  }

  /** Reattach by sandbox id (a UUID). A paused sandbox is resumed on connect. */
  async connect(nativeId: string): Promise<ProviderSandbox> {
    const conn = this.conn();
    const { Sandbox } = await optionalImport<E2BModule>("e2b", "bruny");
    try {
      return new BrunyBox((await Sandbox.connect(nativeId, conn)) as unknown as E2BLikeSandbox, ID);
    } catch (err) {
      throw wrap(err);
    }
  }
}

/** Bruny answers with E2B's error shape; the SDK turns it into named errors. Keep the status for failover. */
function wrap(err: any): ProviderError {
  if (err instanceof ProviderError) return err;
  const name = err?.name;
  const status =
    name === "SandboxNotFoundError" || name === "NotFoundError" ? 404
    : name === "AuthenticationError" ? 401
    : name === "RateLimitError" ? 429
    : typeof err?.status === "number" ? err.status
    : /\b402\b/.test(err?.message ?? "") ? 402
    : /\b503\b/.test(err?.message ?? "") ? 503
    : undefined;
  return new ProviderError(ID, err?.message ?? String(err), status);
}
