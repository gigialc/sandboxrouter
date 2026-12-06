import type { Metadata } from "next";
import { pageAlternates } from "@/lib/public-pages";
import { PageHeader, SectionTitle } from "@/components/chrome";
import { DesktopTable } from "@/components/DesktopTable";
import { PriceIndex } from "@/components/PriceIndex";
import { PriceSpread, type MarketTrendData } from "@/components/PriceSpread";
import { ProviderTable } from "@/components/ProviderTable";
import { Sources } from "@/components/Sources";

export const metadata: Metadata = { alternates: pageAlternates("/providers"), title: "Providers" };

const MARKET_URL = "https://raw.githubusercontent.com/gigialc/sandboxrouter/data/market.json";

/** Schema-2 rolling effective $/vCPU-hour series from the `data` branch, or undefined until two days exist. */
async function loadMarket(): Promise<MarketTrendData | undefined> {
  try {
    const res = await fetch(MARKET_URL, { next: { revalidate: 3600 }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return undefined;
    const raw = (await res.json()) as { schema?: unknown; refCpuMs?: unknown; windowDays?: unknown; series?: unknown; days?: unknown };
    if (raw.schema !== 2 || !Array.isArray(raw.series)) return undefined;
    const series = raw.series.filter(
      (p): p is MarketTrendData["series"][number] =>
        typeof p?.date === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(p.date) &&
        typeof p.usd === "number" &&
        p.usd > 0 &&
        typeof p.rawUsd === "number" &&
        typeof p.listUsd === "number" &&
        typeof p.providers === "number",
    );
    if (series.length < 2) return undefined;
    const days = Array.isArray(raw.days) ? raw.days : [];
    return {
      refCpuMs: typeof raw.refCpuMs === "number" ? raw.refCpuMs : 2000,
      windowDays: typeof raw.windowDays === "number" ? raw.windowDays : 7,
      runs: Number(days.at(-1)?.runs) || 0,
      series,
    };
  } catch {
    return undefined;
  }
}

export default async function ProvidersPage() {
  const market = await loadMarket();

  return (
    <div className="px-5 pt-14 sm:px-10">
      <div id="providers" className="scroll-mt-20">
        <PageHeader kicker="Providers" title="What a sandbox costs, everywhere" />
      </div>
      <section className="mt-8 max-w-4xl space-y-10">
        <PriceSpread market={market} />
        <div className="border-t border-line pt-8">
          <PriceIndex />
        </div>
      </section>
      <div className="mt-12">
        <ProviderTable />
        <p className="mt-4 text-[13px] text-muted">
          <a href="/providers.json" className="underline underline-offset-4">Provider catalog JSON</a> includes all sandbox sizes, desktop and phone prices, effective CPU compute rates, cloud baselines, and the price index.
        </p>
      </div>
      <div className="mt-12">
        <Sources />
      </div>

      <section className="mt-24">
        <SectionTitle id="desktops" kicker="Desktops & phones">
          Computers your model can see and click
        </SectionTitle>
        <div className="mt-6">
          <DesktopTable />
        </div>
      </section>
    </div>
  );
}
