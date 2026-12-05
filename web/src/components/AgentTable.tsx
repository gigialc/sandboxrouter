import { ConditionalStartFeeNote } from "@/components/ConditionalStartFeeNote";
import { BarNum, Footnote, Num, ResultRow, ResultTable, barMax, money, time } from "@/components/results";
import { range, span } from "@/lib/measured";
import { OTHER_SIZE_FOOTNOTE, OTHER_SIZE_NOTE, OWN_IMAGE_NOTE, isStandardSize, needsOwnImage, rankSameSize, site, sizeNote } from "@/lib/site";

/** A real model doing the same task in a sandbox on each provider: cheapest per session first. */
export function AgentTable() {
  const rows = site.agent;
  if (!rows.length) return null;
  const max = barMax(rows.filter((r) => isStandardSize(r.size)).map((r) => r.medianUsd ?? 0));
  return (
    <div className="mt-6">
      <ResultTable
        cols={[
          { label: "Est. / 1,000 sessions" },
          { label: "Done right" },
          { label: "Session", className: "hidden sm:table-cell" },
          { label: "Idle", className: "hidden md:table-cell" },
        ]}
      >
        {rankSameSize(rows).map(({ row: r, rank }) => {
          const idle = r.medianWallMs && r.medianModelMs ? Math.round((r.medianModelMs / r.medianWallMs) * 100) : undefined;
          return (
            <ResultRow
              key={r.provider}
              rank={rank}
              id={r.provider}
              name={r.name}
              dim={!rank}
              notes={[
                sizeNote(r.size),
                rank ? "" : OTHER_SIZE_NOTE,
                needsOwnImage(r.provider, r.size) ? OWN_IMAGE_NOTE : "",
                r.started !== undefined ? `${r.started} started` : "",
              ].filter(Boolean)}
            >
              <BarNum value={r.medianUsd ?? 0} max={max}>
                {money(r.medianUsd === undefined ? undefined : r.medianUsd * 1000)}
              </BarNum>
              <Num>
                {r.ok}/{r.requested ?? r.runs}
              </Num>
              <Num className="hidden sm:table-cell" title={`${r.medianTurns ?? "?"} turns`}>
                {time(r.medianWallMs)}
              </Num>
              <Num className="hidden md:table-cell">{idle === undefined ? "n/a" : `${idle}%`}</Num>
            </ResultRow>
          );
        })}
      </ResultTable>
      <Footnote>
        Model: {rows[0].model}. Measured {span(rows.map((r) => r.measuredAt))}, {range(rows.map((r) => r.requested ?? r.runs))} sessions per provider.
        Costs estimate sandbox usage from published prices. Idle is the share of the session spent waiting on the model.
        {rows.some((r) => sizeNote(r.size)) && " Sessions ran at 2 vCPU / 4 GB unless a size is shown." + OTHER_SIZE_FOOTNOTE}
        {" "}<ConditionalStartFeeNote ids={rows.map((r) => r.provider)} />
      </Footnote>
    </div>
  );
}
