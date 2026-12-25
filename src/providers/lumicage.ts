import { ProviderError, type Provider, type ProviderSandbox, type SandboxSpec } from "../types.js";
import { optionalImport } from "../util.js";
import { E2BNativeBox, type E2BPreviewSandbox } from "./e2b.js";

type E2BModule = typeof import("e2b");

/**
 * LumiCage (by LumiCloud, Singapore) through its E2B-compatible API, driven with the official `e2b`
 * SDK pointed at LumiCage's domain:
 *   API URL  https://api.lumicage.dev   (the SDK's https://api.<domain> default)
 *   domain   lumicage.dev               (data plane: <port>-<sandboxId>.lumicage.dev)
 * LumiCage's own instructions are E2B_DOMAIN=lumicage.dev plus the LumiCage key as E2B_API_KEY.
 * This adapter does not read E2B_API_KEY, so a real E2B key is never sent to LumiCage (and a
 * LumiCage key never to E2B): it reads LUMICAGE_API_KEY and passes key, domain and apiUrl
 * explicitly, so a stray E2B_DOMAIN or E2B_API_URL can't redirect calls. E2B_SANDBOX_URL would
 * still override the data plane, so don't set it alongside this adapter.
 *
 * Auth: LUMICAGE_API_KEY (created in the LumiCage console). Region: Singapore (sg1).
 * Size: vCPU and memory come from the template, as with E2B (Base plan up to 4 vCPU / 8 GiB,
 * Pro up to 8 vCPU / 16 GiB). image.lumicage = template name or ID; default "base" (2 vCPU, 1 GiB).
 * Lifetime: timeoutMs (up to 1 h on Base, 24 h on Pro).
 * Pause/resume keeps memory and disk; Sandbox.connect resumes. Preview ports use getHost(port);
 * passing publicPorts: true sets network.allowPublicTraffic = true.
 *
 * Docs: https://lumicage.com/docs/quickstart
 *       https://lumicage.com/docs/templates
 *       https://lumicage.com/pricing
 *       https://lumicage.com/facts.json
 */
const ID = "lumicage" as const;

export const LUMICAGE_DOMAIN = "lumicage.dev";
const DEFAULT_TEMPLATE = "base";

export class LumiCageProvider implements Provider {
  readonly id = ID;

  constructor(
    private apiKey = process.env.LUMICAGE_API_KEY,
    /** The API's address; set LUMICAGE_API_URL only for a proxy or a test server. */
    private apiUrl = process.env.LUMICAGE_API_URL || `https://api.${LUMICAGE_DOMAIN}`,
  ) {}

  configured(): boolean {
    return !!this.apiKey;
  }

  /** @internal Connection options for the e2b SDK. */
  conn(): { apiKey: string; domain: string; apiUrl: string } {
    if (!this.apiKey) throw new ProviderError(ID, "LUMICAGE_API_KEY is not set");
    return { apiKey: this.apiKey, domain: LUMICAGE_DOMAIN, apiUrl: this.apiUrl };
  }

  async create(spec: SandboxSpec): Promise<ProviderSandbox> {
    const conn = this.conn();
    const { Sandbox } = await optionalImport<E2BModule>("e2b", "lumicage");
    const timeoutMs = Math.max(1, spec.timeoutMinutes ?? 30) * 60_000;
    try {
      const sbx = await Sandbox.create(spec.image?.lumicage ?? DEFAULT_TEMPLATE, {
        ...conn,
        timeoutMs,
        envs: spec.env,
        metadata: spec.metadata,
        ...(spec.publicPorts ? { network: { allowPublicTraffic: true } } : {}),
      });
      return new E2BNativeBox(sbx as unknown as E2BPreviewSandbox, ID);
    } catch (err) {
      throw wrap(err);
    }
  }

  /** Reattach by sandbox id; a paused sandbox is resumed. */
  async connect(nativeId: string): Promise<ProviderSandbox> {
    const conn = this.conn();
    const { Sandbox } = await optionalImport<E2BModule>("e2b", "lumicage");
    try {
      return new E2BNativeBox((await Sandbox.connect(nativeId, conn)) as unknown as E2BPreviewSandbox, ID);
    } catch (err) {
      throw wrap(err);
    }
  }
}

function wrap(err: any): ProviderError {
  if (err instanceof ProviderError) return err;
  const status = err?.name === "SandboxNotFoundError" || err?.name === "NotFoundError" ? 404 : err?.name === "AuthenticationError" ? 401 : undefined;
  return new ProviderError(ID, err?.message ?? String(err), status);
}
