import Link from "next/link";
import { site } from "@/lib/site";

/** Where every number on the site comes from, and who can change it. Shown under the provider table. */
export function Sources() {
  const cloud = site.providers.filter((p) => !p.local);
  const passed = cloud.filter((p) => p.live.status === "passed").length;
  const usage = site.costRuns.filter((r) => !r.error && r.billKind === "provider-usage" && r.billedUsd !== null);
  // A usage amount tests an estimate only when it is at least as precise as the estimate is large: a provider
  // that reports whole cents says "$0.00" for a sandbox estimated at a third of a cent, which tests nothing.
  const precise = (r: (typeof usage)[number]) => (r.billedUsd ?? 0) > 0 || (r.billResolutionUsd ?? 0) <= (r.predictedUsd ?? 0);
  const billed = new Set(usage.filter(precise).map((r) => r.provider));
  const coarse = new Set(usage.filter((r) => !precise(r) && !billed.has(r.provider)).map((r) => r.provider)).size;
  const checks = cloud.map((p) => p.pricing.checked).sort();
  const oldest = checks[0];
  const newest = checks.at(-1);
  const items = [
    {
      title: "Prices are list prices",
      body: (
        <>
          From each provider&apos;s public pricing page, last read in full on the date shown on its provider page (between {oldest} and{" "}
          {newest}). A scheduled job compares the dollar amounts on those pages with the last copy every Monday and flags a page that
          changed; it does not re-read plans, limits or fine print. Estimates, not bills.
        </>
      ),
    },
    {
      title: "A few usage records",
      body: (
        <>
          For {billed.size} providers, a billing API reported a usage amount for one test sandbox, precise enough to compare with our
          estimate.{coarse > 0 ? ` ${coarse} more ${coarse === 1 ? "reports" : "report"} only whole cents, which cannot test a sub-cent estimate.` : ""}{" "}
          These are single short runs, not invoices. See the records on{" "}
          <Link href="/benchmarks#real-cost" className="underline decoration-line-2 underline-offset-2 hover:text-ink">
            the benchmarks page
          </Link>
          .
        </>
      ),
    },
    {
      title: "Tests and speed are contributed",
      body: (
        <>
          Anyone with an account can send a result, credited by name; speed is a median of medians. {passed} of {cloud.length}{" "}
          providers pass so far.
        </>
      ),
    },
  ];
  return (
    <section id="sources" className="scroll-mt-20 grid gap-10 border-t border-line pt-8 sm:grid-cols-3">
      {items.map((it) => (
        <div key={it.title}>
          <h3 className="text-[16px] text-ink">{it.title}</h3>
          <p className="mt-2 text-[14px] leading-6 text-ink-2">{it.body}</p>
        </div>
      ))}
    </section>
  );
}
