import Link from "next/link";
import { MarketChart } from "@/components/MarketChart";
import { loadMarket, per1000 } from "@/lib/market";

const JOBS: Record<string, string> = { short: "a short shell job", python: "a Python script", repo: "installing and typechecking a real repository" };
const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/**
 * The market price of sandbox compute: what a fixed basket of work costs, measured on every tested provider
 * each day. Rendered once there are two days to draw a line between.
 */
export async function MarketPrice() {
  const market = await loadMarket();
  if (!market || market.series.length < 2) return null;
  const { series, best, basket } = market;
  const now = series[series.length - 1];
  const prev = series[series.length - 2];
  const change = (now.usd - prev.usd) / prev.usd;
  const jobs = basket.map((b) => JOBS[b] ?? b);

  return (
    <div>
      <div className="text-[11px] uppercase tracking-[0.12em] text-muted">Market price</div>
      <div className="mt-2 flex flex-wrap items-end gap-x-3 gap-y-1">
        <span className="font-mono text-[40px] leading-none tnum text-ink">{per1000(now.usd)}</span>
        <span className="text-[14px] text-muted">per 1,000 runs of the basket</span>
        <span className="font-mono text-[14px] tnum text-ink">
          {Math.abs(change) >= 0.0005 ? `${change < 0 ? "▼" : "▲"} ${Math.abs(change * 100).toFixed(1)}%` : "0.0%"}
        </span>
        <span className="text-[14px] text-muted">since {day(prev.date)}</span>
      </div>
      {best && (
        <p className="mt-2 text-[13px] text-muted">
          Cheapest for the whole basket on {day(now.date)}:{" "}
          <Link href={`/providers/${best.provider}`} className="text-ink underline-offset-4 hover:underline">{best.name}</Link>, {per1000(best.usd)}.
        </p>
      )}
      <div className="mt-6">
        <MarketChart series={series} />
      </div>
      <p className="mt-3 max-w-3xl text-[11px] leading-5 text-muted">
        What it costs to get the same work done, measured on {now.providers} tested providers: {jobs.join(", ")}, started in a fresh sandbox.
        A provider&apos;s cost is the time the work really took at its published price and billing rules, so the line moves when providers get
        faster or slower as well as when a price changes. {market.runs > 0 ? `Each number is the median of up to ${market.runs} runs from GitHub's runners in the US. ` : ""}
        <Link href="/methodology#market" className="underline underline-offset-2">How it&apos;s made</Link>
      </p>
    </div>
  );
}
