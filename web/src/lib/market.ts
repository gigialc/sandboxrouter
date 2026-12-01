/** The market price series, read from the repository's `data` branch, which the daily run appends to. */
export interface MarketPoint {
  date: string;
  usd: number;
  providers: number;
  matched: number;
}

export interface Market {
  basket: string[];
  series: MarketPoint[];
  best: { provider: string; name: string; usd: number } | null;
  /** Runs behind each number on the latest day. */
  runs: number;
}

/** Prices are shown per 1,000 runs of the basket. */
export const per1000 = (usd: number) => {
  const n = usd * 1000;
  return `$${n >= 10 ? n.toFixed(1) : n >= 1 ? n.toFixed(2) : n.toFixed(3)}`;
};

const URL = "https://raw.githubusercontent.com/gigialc/sandboxrouter/data/market.json";

/** The series, or undefined when it cannot be read or is malformed: the page then leaves the chart out. */
export async function loadMarket(): Promise<Market | undefined> {
  try {
    const res = await fetch(URL, { next: { revalidate: 3600 }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return undefined;
    const raw = (await res.json()) as { basket?: unknown; series?: unknown; best?: unknown; days?: unknown };
    if (!Array.isArray(raw.series) || !Array.isArray(raw.basket)) return undefined;
    const series = raw.series.filter(
      (p): p is MarketPoint =>
        typeof p?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(p.date) && typeof p.usd === "number" && p.usd > 0 && Number.isFinite(p.usd) && typeof p.providers === "number",
    );
    const best = raw.best as Market["best"];
    const days = Array.isArray(raw.days) ? raw.days : [];
    const runs = Number(days.at(-1)?.runs) || 0;
    // Only the jobs the latest day really measured: the first days had the short job alone.
    const measured = new Set(Object.values((days.at(-1)?.costs ?? {}) as Record<string, Record<string, number>>).flatMap((c) => Object.keys(c)));
    return {
      basket: raw.basket.filter((b): b is string => typeof b === "string" && measured.has(b)),
      series,
      best: best && typeof best.usd === "number" && typeof best.name === "string" && typeof best.provider === "string" ? best : null,
      runs,
    };
  } catch {
    return undefined;
  }
}
