// Builds the docs' generated tables from the code, so they can't drift: Prices (catalog) in README.md,
// Env (credentials) and Compatibility (saved `check --save` runs) in docs/reference.md.
// Run: node --import tsx scripts/readme-tables.ts           print them
//      node --import tsx scripts/readme-tables.ts --write   replace them in those files
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { withTodaysPrices, type PriceHistoryEntry } from "../src/price-index.js";
import { CATALOG, DEFAULT_MEMORY_GB, DEFAULT_VCPU, accessLabel, planLabel, shortName, tablePrice } from "../src/catalog.js";
import { CHECK_STEPS } from "../src/check.js";
import { conformanceTable, liveStatus } from "../src/conformance.js";
import { billedVsList } from "../src/cost.js";

// The Prices table is for the router's default size, asked for explicitly.
const SIZE = { vcpu: DEFAULT_VCPU, memoryGb: DEFAULT_MEMORY_GB };
// The same cells and the same order as the website's provider table (web/src/lib/site.ts `ranked`): providers
// anyone can sign up for, cheapest first; then waitlisted or closed sign-ups; then ones that cannot run the size;
// Docker last. Both come from tablePrice(), so the README cannot say "skipped" where the site shows a price.
const cell = new Map(CATALOG.map((c) => [c.id, tablePrice(c.id, SIZE)]));
const group = (c: (typeof CATALOG)[number]) => (c.local ? 3 : cell.get(c.id)!.unfit ? 2 : c.access ? 1 : 0);
const rows = [...CATALOG].sort((a, b) => group(a) - group(b) || cell.get(a.id)!.usd - cell.get(b.id)!.usd || a.id.localeCompare(b.id));
const order = new Map(rows.map((c, i) => [c.id, i]));
// With the changelog, a check older than a released change to its provider says so.
const CHANGELOG = existsSync("CHANGELOG.md") ? readFileSync("CHANGELOG.md", "utf8") : "";
const live = new Map(conformanceTable().map((r) => [r.provider, liveStatus(r, CHANGELOG)]));

// Billing fine print (per-provider notes) lives on each provider's page on the site, not here.
const prices = ["| Provider | $/hr | Plan needed | Real-account check | Source |", "|---|---|---|---|---|"];
for (const c of rows) {
  const { usd, unfit: why, ownImage, billedAs: sold } = cell.get(c.id)!;
  // What the reader must know about the number: it needs your own image, or it is for a bigger fixed size.
  const d = c.defaultSize;
  const note = ownImage && d ? ` (from your own image; the default image is ${d.vcpu} vCPU / ${d.memoryGb} GB)`
    : sold ? ` (its ${sold.vcpu} vCPU / ${sold.memoryGb} GB size)` : "";
  const cost = `$${usd.toFixed(3)}${note}`;
  const price = c.local ? "free" : why ? `not at this size (${why})` : c.billing === "active-cpu" ? `up to ${cost}` : cost;
  const plan = c.local ? "none" : planLabel(c.id);
  const tested = live.get(c.id)!.label;
  const gated = accessLabel(c.id);
  const name = gated ? `${c.name} (${gated})` : c.name;
  prices.push(`| [${name}](https://sandboxrouter.vercel.app/providers/${c.id}) | ${price} | ${plan} | ${tested} | [pricing](${c.pricing.source}) |`);
}
const dates = CATALOG.filter((c) => !c.local).flatMap((c) => [c.pricing.checked, ...(c.plan ? [c.plan.checked] : [])]).sort();
prices.push("", `Checked ${dates[0] === dates.at(-1) ? dates[0] : `${dates[0]} to ${dates.at(-1)}`}.`);

const env = ["| Provider | Env |", "|---|---|"];
for (const c of CATALOG) {
  const vars = c.credentials.length ? c.credentials.map((g) => g.map((k) => `\`${k}\``).join(" + ")).join(", or ") : "none: Docker running locally";
  env.push(`| ${c.name} | ${vars} |`);
}

// Same order as the Prices table: the providers that get traffic first are listed first.
const checks = [`| Provider | Real-account check (${CHECK_STEPS.length} steps) | Result since |`, "|---|---|---|"];
for (const row of conformanceTable().sort((a, b) => order.get(a.provider)! - order.get(b.provider)!)) {
  const r = row.run;
  if (!r) {
    checks.push(`| ${row.name} | not run yet | |`);
    continue;
  }
  const parts = [`${r.passed}/${CHECK_STEPS.length - r.skipped.length} passed`];
  if (r.failed.length) parts.push(`failed: ${r.failed.map((f) => f.step).join(", ")}`);
  if (r.skipped.length) parts.push(`n/a: ${r.skipped.join(", ")}`);
  if (r.notRun.length) parts.push(`not covered by this run: ${r.notRun.join(", ")}`);
  if (r.notes.length) parts.push(`note: ${r.notes.map((n) => n.detail ?? n.step).join("; ")}`);
  checks.push(`| ${row.name} | ${parts.join("; ").replace(/\|/g, "/")} | ${r.date.slice(0, 10)}, v${r.version} |`);
}

// The list of providers in the README's first paragraph, from the catalog, so a new provider cannot be left out.
const hosted = CATALOG.filter((c) => !c.local).map((c) => shortName(c.id)).sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
const intro = `${hosted.length} hosted providers (${hosted.join(", ")})`;
const INTRO = /<!-- providers:start -->[^]*?<!-- providers:end -->/;

if (!process.argv.includes("--write")) {
  console.log([intro, prices.join("\n"), env.join("\n"), checks.join("\n")].join("\n\n---\n\n"));
} else {
  const FILES = ["README.md", "docs/reference.md"];
  const docs = new Map(FILES.map((f) => [f, readFileSync(f, "utf8")]));
  /** Replace the block of lines that starts with `header`, through the last line `isPart` accepts, in whichever file has it. */
  const replace = (header: string, lines: string[], isPart: (line: string) => boolean) => {
    const file = FILES.find((f) => docs.get(f)!.split("\n").some((l) => l.startsWith(header)));
    if (!file) throw new Error(`no table starting with "${header}" in ${FILES.join(" or ")}`);
    const all = docs.get(file)!.split("\n");
    const start = all.findIndex((l) => l.startsWith(header));
    let end = start;
    while (end + 1 < all.length && isPart(all[end + 1])) end++;
    all.splice(start, end - start + 1, ...lines);
    docs.set(file, all.join("\n"));
  };
  const tableRow = (l: string) => l.startsWith("|");
  let afterTable = false;
  replace("| Provider | $/hr |", prices, (l) => {
    // The Prices table, a blank line, then its "Checked ..." line.
    if (afterTable) return false;
    if (l.startsWith("Checked ")) return (afterTable = true);
    return tableRow(l) || l === "";
  });
  replace("| Provider | Env |", env, tableRow);
  replace("| Provider | Real-account check", checks, tableRow);
  const readme = docs.get("README.md")!;
  if (!INTRO.test(readme)) throw new Error("README.md has no <!-- providers:start --> ... <!-- providers:end --> block for the provider list");
  docs.set("README.md", readme.replace(INTRO, `<!-- providers:start -->${intro}<!-- providers:end -->`));
  for (const [file, text] of docs) writeFileSync(file, text);

  // Real-account check results for the router: passed (the "verified" strategy and RouterOptions.requireVerified)
  // and failing (the default strategy tries those last).
  const checkRows = (status: "passed" | "failing") =>
    conformanceTable()
      .filter((r) => !CATALOG.find((c) => c.id === r.provider)?.local && live.get(r.provider)!.status === status)
      .map((r) => `  ${r.provider}: "${r.run!.date.slice(0, 10)}",`);
  writeFileSync(
    "src/verified.ts",
    [
      "// Generated by scripts/readme-tables.ts from results/conformance; don't edit by hand.",
      "// Providers whose last saved real-account check (`sandboxrouter check --save`) passed every step that",
      "// applies, with that run's date.",
      'import type { ProviderId } from "./types.js";',
      "",
      "export const VERIFIED: Partial<Record<ProviderId, string>> = {",
      ...checkRows("passed"),
      "};",
      "",
      "/** Providers whose last saved real-account check failed a step. The default strategy tries them last. */",
      "export const FAILING: Partial<Record<ProviderId, string>> = {",
      ...checkRows("failing"),
      "};",
      "",
    ].join("\n"),
  );

  // Every provider's list price at one size, recorded whenever it differs from the last entry: the price
  // history the site draws. CI fails when a catalog change comes without its entry.
  const HISTORY = "scripts/price-history.json";
  const before = existsSync(HISTORY) ? (JSON.parse(readFileSync(HISTORY, "utf8")) as PriceHistoryEntry[]) : [];
  const after = withTodaysPrices(before, new Date().toISOString().slice(0, 10));
  if (after !== before) writeFileSync(HISTORY, JSON.stringify(after, null, 2) + "\n");

  // Precise metered usage against the list-price prediction, from saved `cost run` + `cost settle`.
  const billed = billedVsList().map((b) => `  ${b.provider}: { ratio: ${b.ratio}, date: "${b.date}" },`);
  writeFileSync(
    "src/billing.ts",
    [
      "// Generated by scripts/readme-tables.ts from results/cost; don't edit by hand.",
      "// Billed / predicted for each provider with a settled, precise bill: the latest `cost run` that ran",
      "// a sandbox at full load for at least ten minutes. The default strategy ranks by list price x ratio;",
      "// providers without one rank at list price. The ratio excludes fixed per-sandbox charges.",
      'import type { ProviderId } from "./types.js";',
      "",
      "export const BILLED_VS_LIST: Partial<Record<ProviderId, { ratio: number; date: string }>> = {",
      ...billed,
      "};",
      "",
    ].join("\n"),
  );
  console.log("README.md: provider list and Prices; docs/reference.md: Env and Compatibility tables; src/verified.ts and src/billing.ts updated");
}
