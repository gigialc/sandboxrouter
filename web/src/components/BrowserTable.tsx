import { BarNum, Footnote, Num, ResultRow, ResultTable, Toolbar, barMax, money, time } from "@/components/results";
import { range } from "@/lib/measured";
import { OTHER_SIZE_FOOTNOTE, OTHER_SIZE_NOTE, isStandardSize, listNames, rankSameSize, site, sizeNote } from "@/lib/site";

/**
 * What an agent that browses asks of a sandbox: a working browser in a stock image, real pages, work in a
 * page and a screenshot. Fastest browser task first.
 */
export function BrowserTable() {
  const { rows, noBrowser } = site.browser;
  if (!rows.length) return null;
  const max = barMax(rows.filter((r) => isStandardSize(r.size)).map((r) => r.taskMs));
  const dates = [...new Set(rows.map((r) => r.measuredAt))].sort();
  const measured = dates.length > 1 ? `${dates[0]} to ${dates.at(-1)}` : dates[0];
  // Each row says its own count when providers ran a different number of sessions.
  const mixedRuns = new Set(rows.map((r) => r.sessions)).size > 1;

  return (
    <div>
      <Toolbar note={
        <>
          {rows.length} providers, {range(rows.map((r) => r.sessions))} sessions each{measured ? `, measured ${measured}` : ""}. Headless Chromium, installed in
          each provider&apos;s stock image and driven with Playwright.
        </>
      }>
        {null}
      </Toolbar>
      <ResultTable
        cols={[
          { label: "Browser task" },
          { label: "Page load" },
          { label: "Browser ready", className: "hidden sm:table-cell" },
          { label: "Launch", className: "hidden md:table-cell" },
          { label: "Screenshot", className: "hidden md:table-cell" },
          { label: "Per task", className: "hidden sm:table-cell" },
        ]}
      >
        {rankSameSize(rows).map(({ row: r, rank }) => (
          <ResultRow key={r.provider} rank={rank} dim={!rank} id={r.provider} name={r.name} notes={[sizeNote(r.size), rank ? "" : OTHER_SIZE_NOTE, mixedRuns ? `${r.sessions} sessions` : ""].filter(Boolean)}>
            <BarNum value={r.taskMs} max={max} title={`${r.name}: launch the browser, load three pages, reload one five times, work in a page and take a screenshot; median of ${r.sessions} sessions`}>
              {time(r.taskMs)}
            </BarNum>
            <Num title={`Median first load of a real page, until the network is quiet. A reload of a page already visited took ${time(r.reloadMs)}`}>{time(r.pageMs)}</Num>
            <Num className="hidden sm:table-cell" title="Starting the sandbox, then installing Node, Playwright and headless Chromium in its stock image">{time(r.readyMs)}</Num>
            <Num className="hidden md:table-cell">{time(r.launchMs)}</Num>
            <Num className="hidden md:table-cell" title={`A full-page PNG of a 4,000-row table. Building, filtering and sorting that table took ${time(r.workMs)}`}>{time(r.screenshotMs)}</Num>
            <Num className="hidden sm:table-cell" title={`The browser task alone, in a sandbox already running, at published prices with every core busy.${r.sessionUsd === undefined ? "" : ` A whole session, start and browser install included, comes to ${money(r.sessionUsd)}`}`}>
              {r.taskUsd === undefined ? "n/a" : money(r.taskUsd)}
            </Num>
          </ResultRow>
        ))}
      </ResultTable>
      <Footnote>
        Browser task is everything an agent does once it has a browser: launch it, open three real pages, reload one five times, build,
        filter and sort a 4,000-row table in a page, and take a full-page screenshot. Browser ready is the wait before that in a stock
        image: starting the sandbox and installing Node, Playwright and Chromium. A provider is listed only when every session finished
        and every answer checked out. Per task is the published price applied to the measured time of the browser task, not an amount
        from a bill.{rows.some((r) => !isStandardSize(r.size)) && OTHER_SIZE_FOOTNOTE}
        {noBrowser.length > 0 && (
          <>
            {" "}On {listNames(noBrowser.map((p) => p.name))} the stock image could not be given a browser this way; a custom image
            with one installed may still work there.
          </>
        )}
      </Footnote>
    </div>
  );
}
