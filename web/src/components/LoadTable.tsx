"use client";

import { useState } from "react";
import { ConditionalStartFeeNote } from "@/components/ConditionalStartFeeNote";
import { BarNum, Footnote, Num, ResultRow, ResultTable, Segmented, Toolbar, barMax, money, time } from "@/components/results";
import { OTHER_SIZE_NOTE, isStandardSize, rankSameSize, site, sizeNote, type LoadRow } from "@/lib/site";

/** Estimated cost scaled to 100 successful outcomes. A partial burst does not establish cost at that scale. */
const per100 = (r: LoadRow) => (r.usd === undefined || !r.ok ? undefined : (r.usd / r.ok) * 100);

/**
 * Only complete batches get a latency rank. Partial rows keep their outcomes. A batch that an account limit
 * stopped short of its size is not a result (site-data drops it into `notTested`): it is named, with no numbers.
 */
export function LoadTable() {
  const kinds = site.load;
  const sizes = [...new Set(kinds.map((k) => k.n))].sort((a, b) => a - b);
  const [n, setN] = useState(sizes[0]);
  const jobs = kinds.filter((k) => k.n === n);
  const [job, setJob] = useState(jobs[0]?.job);
  const k = jobs.find((x) => x.job === job) ?? jobs[0];
  if (!k) return null;
  const full = k.rows.filter((r) => r.ok === r.n).sort((a, b) => (a.p50Ms ?? Infinity) - (b.p50Ms ?? Infinity));
  const partial = k.rows.filter((r) => r.ok < r.n).sort((a, b) => a.name.localeCompare(b.name));
  const max = barMax(full.filter((r) => isStandardSize(r.size)).map((r) => r.p50Ms ?? 0));
  // Complete batches at the standard size are ranked; complete batches at another size, then partial ones, are not.
  const listed = [...rankSameSize(full), ...partial.map((row) => ({ row, rank: 0 }))];
  const dates = [...new Set(k.rows.map((r) => r.measuredAt.slice(0, 10)))].sort();
  const measured = dates.length > 1 ? `${dates[0]} to ${dates.at(-1)}` : dates[0];

  return (
    <div>
      <Toolbar note={
        <>
          {full.length} of {k.rows.length} tested providers completed all {k.n} requests{measured ? `, measured ${measured}` : ""}.{" "}
          {k.job === "start" ? "Start-only batches ended after the first successful command." : "Completions require verified workload output."}{" "}
          Readiness is measured from the batch request to the first successful command on each sandbox.
        </>
      }>
        <Segmented label="At once" options={sizes.map((s) => [s, String(s)] as const)} value={n} onChange={setN} />
        <Segmented label="Job" options={jobs.map((x) => [x.job, x.title] as const)} value={k.job} onChange={setJob} />
      </Toolbar>
      <ResultTable
        cols={[
          { label: "Ready, median" },
          { label: "Ready, p99", className: "hidden sm:table-cell" },
          { label: "Last outcome", className: "hidden md:table-cell" },
          { label: "Est. / 100" },
        ]}
      >
        {listed.map(({ row: r, rank }) => (
          <ResultRow key={r.provider} rank={rank} id={r.provider} name={r.name} notes={[
            sizeNote(r.size),
            !rank && r.ok === r.n ? OTHER_SIZE_NOTE : "",
            `${r.ok}/${r.n} ${k.job === "start" ? "ready" : "completed"}`,
            r.createFailures === undefined && r.n > r.ok ? `${r.n - r.ok} did not get ready` : "",
            r.createFailures ? `${r.createFailures} create failures` : "",
            r.commandFailures ? `${r.commandFailures} first-command failures` : "",
            r.taskFailures ? `${r.taskFailures} failed workloads` : "",
            r.cleanupFailures ? `${r.cleanupFailures} cleanup failures` : "",
          ].filter(Boolean)}>
            {r.ok === r.n ? <BarNum value={r.p50Ms ?? 0} max={max}>{time(r.p50Ms)}</BarNum> : <Num>–</Num>}
            <Num className="hidden sm:table-cell">{r.ok === r.n ? time(r.p99Ms) : "–"}</Num>
            <Num className="hidden md:table-cell">{time(r.wallMs)}</Num>
            <Num>{r.ok === r.n ? money(per100(r)) : "–"}</Num>
          </ResultRow>
        ))}
      </ResultTable>
      {k.notTested.length > 0 && (
        <Footnote>
          Not tested at {k.n} at once: {k.notTested.map((r) => r.name).join(", ")}. These are left out of the table, not counted as failures.
        </Footnote>
      )}
      <Footnote>
        Readiness ranks and scaled cost require a complete batch. Rows without a rank started fewer than all {k.n}; failures can have several causes.
        {k.n === 10 && " At ten requests, p99 is the slowest observation."}
        {k.rows.some((r) => sizeNote(r.size)) && " Batches ran at 2 vCPU / 4 GB unless a size is shown: those providers ran their default image, and are not ranked against the 2 vCPU / 4 GB rows."}
        {" "}<ConditionalStartFeeNote ids={full.map((r) => r.provider)} />
      </Footnote>
    </div>
  );
}
