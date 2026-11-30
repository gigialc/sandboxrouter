// Turns "the dollar amounts on a pricing page changed" into a proposed catalog edit, when that can be done
// without guessing. Used by scripts/price-watch.ts --apply. Every proposal is reviewed by a person: the weekly
// workflow puts it in a draft pull request with the old and new amounts from the page.

/** The catalog fields a pricing page can move, and the unit a page may quote each in. */
const FIELDS: [field: string, units: [perHour: number, label: string][]][] = [
  ["vcpuHour", [[1, "per hour"], [60, "per minute"], [3600, "per second"]]],
  ["gbHour", [[1, "per hour"], [60, "per minute"], [3600, "per second"]]],
  ["perSandboxUsd", [[1, "each"]]],
];

export interface Proposal {
  field: string;
  from: number;
  to: number;
  /** The amount that was on the page and is gone, and the one that took its place. */
  oldAmount: string;
  newAmount: string;
  unit: string;
}

export interface Reading {
  /** Fields whose price moved, with the new value. */
  proposals: Proposal[];
  /** Fields whose amount left the page with no single replacement: a person has to read the page. */
  unclear: string[];
  /** Fields whose price was not among the page's amounts to begin with, so this check cannot tell if it moved. */
  unmatched: string[];
}

const value = (amount: string) => Number(amount.replace(/[$,\s]/g, ""));
const close = (a: number, b: number) => Math.abs(a - b) <= Math.abs(b) * 0.005;

/**
 * Compare the amounts on a provider's pricing page last time and now with its catalog prices.
 *
 * A catalog price is "on the page" when some amount, read per hour, per minute or per second, equals it. If
 * every such amount has left the page and exactly one new amount of a similar size (half to double) appeared,
 * that is proposed as the new price in the same unit. Anything else is left for a person.
 */
export function readChange(pricing: Record<string, unknown>, before: string[], now: string[]): Reading {
  const added = now.filter((a) => !before.includes(a));
  const proposals: Proposal[] = [];
  const unclear: string[] = [];
  const unmatched: string[] = [];
  for (const [field, units] of FIELDS) {
    const from = pricing[field];
    if (typeof from !== "number" || from <= 0) continue;
    const backing = before.flatMap((a) => units.filter(([perHour]) => close(value(a) * perHour, from)).map(([perHour, unit]) => ({ a, perHour, unit })));
    // Never on the page as written (a monthly plan divided out, say): this check cannot follow it.
    if (!backing.length) {
      unmatched.push(field);
      continue;
    }
    // Still there: nothing to propose.
    if (backing.some((b) => now.includes(b.a))) continue;
    const found = backing.flatMap((b) =>
      added
        .filter((n) => value(n) > 0 && value(n) / value(b.a) >= 0.5 && value(n) / value(b.a) <= 2)
        .map((n) => ({ field, from, to: Number((value(n) * b.perHour).toPrecision(10)), oldAmount: b.a, newAmount: n, unit: b.unit })),
    );
    const distinct = [...new Map(found.map((p) => [p.to, p])).values()];
    if (distinct.length === 1 && distinct[0].to !== from) proposals.push(distinct[0]);
    else unclear.push(`${field} (${backing.map((b) => `${b.a} ${b.unit}`).join(" / ")} is no longer on the page)`);
  }
  return { proposals, unclear, unmatched };
}

/**
 * Apply proposals to the text of src/catalog.ts: the provider's price fields, the date the price was checked,
 * and the old amount where the pricing note quotes it. Returns undefined when a field is not written as a
 * plain number equal to the old price, so nothing is edited on a guess.
 */
export function applyToCatalog(source: string, provider: string, proposals: Proposal[], today: string): string | undefined {
  const at = source.indexOf(`id: "${provider}",`);
  if (at < 0) return undefined;
  const open = source.indexOf("pricing: {", at);
  if (open < 0) return undefined;
  let depth = 0;
  let end = -1;
  for (let i = source.indexOf("{", open); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) {
      end = i;
      break;
    }
  }
  if (end < 0) return undefined;
  let block = source.slice(open, end + 1);
  for (const p of proposals) {
    const line = new RegExp(`(\\b${p.field}:\\s*)(\\d[\\d._]*(?:e-?\\d+)?)(\\s*,)`);
    const m = block.match(line);
    if (!m || Number(m[2].replace(/_/g, "")) !== p.from) return undefined;
    block = block.replace(line, `$1${p.to}$3`);
    block = block.replace(new RegExp(`${p.oldAmount.replace(/[$.]/g, "\\$&")}(?!\\d)`, "g"), () => p.newAmount);
  }
  if (!/checked:\s*"\d{4}-\d{2}-\d{2}"/.test(block)) return undefined;
  block = block.replace(/(checked:\s*")\d{4}-\d{2}-\d{2}(")/, `$1${today}$2`);
  return source.slice(0, open) + block + source.slice(end + 1);
}
