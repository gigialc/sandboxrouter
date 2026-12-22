import type { Metadata } from "next";
import { pageAlternates } from "@/lib/public-pages";
import { PageHeader } from "@/components/chrome";
import Link from "next/link";
import { ConditionalStartFeeNote } from "@/components/ConditionalStartFeeNote";
import { CodeBlock } from "@/components/code";
import { ONE_LOCATION, coverage } from "@/lib/measured";
import { HOSTED_FEE_PCT, NPM, REPO, REPO_PUBLIC, site } from "@/lib/site";

export const metadata: Metadata = {
  alternates: pageAlternates("/methodology"),
  title: "Methodology",
  description: "How sandboxRouter prices providers, checks them and runs its benchmarks: what was measured, how many times, from where and when.",
};

const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

const SECTIONS = [
  ["pricing", "Prices"],
  ["index", "The price index"],
  ["spread", "The price of compute"],
  ["active-cpu", "Active CPU and memory billing"],
  ["check", "The real-account check"],
  ["speed", "Start time"],
  ["jobs", "Cost of a real task"],
  ["agent", "A real agent"],
  ["load", "Under load"],
  ["image", "Straight from an image"],
  ["steady", "Speed over time"],
  ["assistant", "An assistant session"],
  ["browser", "A browsing agent"],
  ["bills", "Measured bills"],
  ["limits", "What this doesn't cover"],
  ["samples", "How much data, and when"],
  ["runs", "Where it ran, and adding a run"],
] as const;

/** Everything the tables leave out: how each number is made. One section per table, linked from the table. */
export default function MethodologyPage() {
  const cloud = site.providers.filter((p) => !p.local);
  const passed = cloud.filter((p) => p.live.status === "passed").length;
  const active = cloud.filter((p) => p.billing === "active-cpu").map((p) => p.name.replace(/ \(.*\)$/, ""));
  const billed = cloud.filter((p) => p.billedVsList);
  // Usage records that differ from the estimate by more than 5% on a provider whose price is not corrected.
  const unapplied = site.costRuns
    .filter((r) => !r.error && r.billKind === "provider-usage" && r.billedUsd && r.predictedUsd && r.seconds && !cloud.find((p) => p.id === r.provider)?.billedVsList)
    .map((r) => ({ name: r.name, seconds: r.seconds!, load: r.load, pct: Math.round((r.billedUsd! / r.predictedUsd! - 1) * 100) }))
    .filter((u) => Math.abs(u.pct) > 5);
  const noBench = cloud.filter((p) => p.noBenchmarks).map((p) => p.name);
  const fixedUp = cloud.filter((p) => !p.prices["2x4"].unfit && p.prices["2x4"].billedAs);
  const fixedSize = cloud.filter((p) => p.defaultSize).map((p) => p.name.replace(/ \(.*\)$/, ""));
  const subs = [...site.submissions].sort((a, b) => b.date.localeCompare(a.date));

  return (
    <div className="px-5 pt-14 sm:px-10">
      <PageHeader kicker="Methodology" title="How the numbers are made" />

      <div className="mt-12 grid gap-12 lg:grid-cols-[200px_1fr]">
        <nav className="hidden lg:block">
          <ul className="sticky top-24 space-y-2 text-[13px] text-muted">
            {SECTIONS.map(([id, title]) => (
              <li key={id}>
                <a href={`#${id}`} className="hover:text-ink">
                  {title}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <article className="prose-sr max-w-2xl">
          <h2 id="pricing">Prices</h2>
          <p>
            Every price starts from the provider&apos;s public pricing page; each <Link href="/providers">provider page</Link> links the source
            and the date it was last read in full. A scheduled job compares the dollar amounts on every pricing page with the last accepted
            copy each Monday and opens a draft change when one differs; it does not re-read plans or limits, so a date on a provider page is
            the last time that page was read in full. A price is for the size you ask for, or the
            size the provider really gives: some round up to their next size, and a few fix the size of their default image ({fixedSize.join(", ")}).
          </p>
          <p>
            Ranking prices a whole run, not an hour: running time is rounded up to the provider&apos;s billing step and minimum charge,
            and any modelled per-sandbox fee is added. So a 10-second job can go to a provider that bills by the second over one that is
            cheaper per hour but charges a full minute. The run is <code>expectedSeconds</code> if you give it, else the whole{" "}
            <code>timeoutMinutes</code>.
          </p>
          <p>
            A provider&apos;s price is corrected by measured usage only where its billing API reported a precise amount for a run of at
            least ten minutes with every core busy: today {billed.map((p) => `${p.name} (×${p.billedVsList!.ratio}, ${p.billedVsList!.date})`).join(", ") || "no provider"}.
            Everywhere else the estimate is the list price, uncorrected.{" "}
            {unapplied.length > 0 && (
              <>
                Shorter or idle usage records are published but not applied:{" "}
                {unapplied.map((u) => `${u.name}'s reported usage for a ${u.seconds}-second ${u.load ? "loaded" : "idle"} run was ${Math.abs(u.pct)}% ${u.pct < 0 ? "below" : "above"} our estimate`).join("; ")}.
                So an uncorrected estimate can be off by that much.{" "}
              </>
            )}
            Estimates exclude disk, network and monthly plans.
            {" "}<ConditionalStartFeeNote ids={["boat", "sail"]} />
          </p>
          <p>
            Hosted charges on our provider accounts use estimated provider compute rates plus {HOSTED_FEE_PCT}% and assume full CPU.
            The hosted API rejects <code>cpuUtilization</code>. With your own provider keys, you pay the provider directly.
          </p>

          <h2 id="index">The price index</h2>
          <p>
            The index puts a number on a few standard pieces of work: a 2 vCPU / 4 GB sandbox for an hour, an agent session for an
            hour at an assumed 10% CPU, and 1,000 tool calls of 10 seconds each in fresh sandboxes. Each line shows the median
            and lowest estimated direct-provider cost among tested providers that fit the job. It uses the pricing rules above and
            scales the single-run estimate for 1,000 calls, assuming starts remain within plan allowances. These scenarios use
            direct provider rates. The change shown is since the last recorded value.
          </p>

          <h2 id="spread">The price of compute</h2>
          <p>
            The chart on the Providers page puts every hosted provider on one axis in two views: <strong>effective $/vCPU-hour</strong>{" "}
            and <strong>list $/vCPU-hour</strong>. For list price, it takes a 2 vCPU / 4 GB sandbox running for an hour with every core busy
            and divides it by two: a price per vCPU-hour, each vCPU with its 2 GB of memory. Where a provider only sells fixed sizes, the
            price is for the smallest size that fits, which can carry more memory
            {fixedUp.length > 0 ? ` (${fixedUp.map((p) => `${p.name.replace(/ \(.*\)$/, "")}: ${p.prices["2x4"].billedAs!.vcpu} vCPU / ${p.prices["2x4"].billedAs!.memoryGb} GB`).join(", ")})` : ""}; the
            tables say so beside the price. Providers that cannot run that size are left out. The list view also marks three raw-cloud
            on-demand baselines at the same 2 vCPU / 4 GB shape ({site.priceSpread.baselines.map((b) => `${b.name} at $${b.vcpuHourUsd.toFixed(4)}/vCPU-h`).join(", ")}, checked {site.priceSpread.baselines[0]?.checked})
            so you can see the sandbox premium over bare cloud compute.
          </p>
          <p>
            List prices hide large differences in CPU speed: two providers with the same hourly rate can deliver very different amounts
            of work per dollar. The <strong>effective $/vCPU-hour</strong> view normalizes each measured provider&apos;s list price (times its
            measured bill ratio where settled) by its median pure-CPU runtime on the <code>python-v2</code> task (200,000 records through JSON,
            a regex and a sort), relative to a fixed {(site.priceSpread.refCpuMs / 1000).toFixed(1)}-second reference vCPU:{" "}
            <code>effective = list × (python_ms / {site.priceSpread.refCpuMs})</code>. It uses <code>python-v2</code> rather than SHA-256 or
            repository installs so hardware crypto instructions (SHA-NI), disk flushes and external registry downloads do not distort CPU
            speed. Only full-core runs (at least 1 vCPU) on providers whose terms allow publishing benchmarks are included.
          </p>
          <p>
            To track how the market moves over time without single-day benchmark jitter, a scheduled daily workflow measures{" "}
            <code>python-v2</code> across verified, publishable providers from GitHub&apos;s US runners, validates each report with the same
            rules as <code>results/</code>, and appends the day to <code>market.json</code> on the <code>data</code> branch. The time series
            chains day-to-day moves using the geometric mean of matched providers (so a missing provider never shifts the line), smooths it
            with a trailing 7-day median, and annotates list-price changes separately from <code>scripts/price-history.json</code>. The chart
            appears once at least two days of effective measurements are recorded.
          </p>

          <h2 id="active-cpu">Active CPU and memory billing</h2>
          <p>
            {active.join(", ")} bill CPU only while it&apos;s busy, and memory all the time. Their listed price assumes every core is
            busy, which is the most an hour can cost; the tables mark it with ≤. An agent that mostly waits on model calls uses about
            10% CPU, so it pays far less there. Set <code>cpuUtilization</code> (0 to 1) and the router prices them at that share of
            their CPU plus their full memory. The Agent sessions job on the benchmarks page assumes 10%.
          </p>
          <p>
            Details follow each provider&apos;s rules: Vercel&apos;s one-minute minimum covers memory only, and Tensorlake bills at
            least 20% CPU even when idle.
          </p>
          <h3 id="modal">How Modal bills CPU and memory</h3>
          <p>
            <a href="https://modal.com/docs/guide/resources#billing">Modal meters CPU and memory separately</a>.
            For each, it charges the higher of the request and actual usage. The minimum request is 0.125 physical core
            (0.25 vCPU) and 128 MiB. A burst limit caps usage without reserving that capacity.
          </p>
          <p>
            Our standard runs requested one physical core (2 vCPU) and 4 GiB. That sets the minimum cost even when idle.
            A lower <code>cpuUtilization</code> reduces the CPU request, subject to the minimum, while retaining the original
            CPU limit. Our adapter still requests the full memory size. We have no memory usage trace for these runs,
            so we keep their original reservations in the rankings.
          </p>
          <p>
            <strong>Worked example.</strong> At <a href="https://modal.com/pricing">Modal’s sandbox rates</a>,
            one physical core costs $0.141912 per hour and 4 GiB costs $0.096048, totalling $0.23796.
            With minimum requests and steady usage of 0.25 physical core and 1 GiB, the same hour would cost
            $0.035478 plus $0.024012, or $0.05949. This example assumes spare capacity for bursts and excludes GPUs and regional surcharges.
          </p>
          <p>
            <strong>Modal&apos;s meter, checked.</strong> Modal reports what it measured and what it billed for each sandbox.
            On December 22, 2026 we ran three for about a minute each and read those figures back. An idle sandbox that
            requested one physical core and 4 GiB was billed for exactly that (191.5 core-seconds and 766 GiB-seconds over
            192 seconds) while using almost nothing. An idle sandbox at the minimum request was billed the minimum, 0.125
            core and 0.125 GiB. A third, at the same minimum request, kept one core busy and held 2 GiB for a minute: it
            was billed 62.1 core-seconds and 124.5 GiB-seconds, which is its use while busy plus the minimum for the rest.
            So each resource is charged at the higher of the request and the use, moment by moment, at the rates in our
            catalog. In all three, Modal counted about 30 seconds more than the time we held the sandbox, from the
            create call returning to the terminate call; we have not found what that time is. The{" "}
            <a href={`${REPO}/blob/main/scripts/modal-reservation-check.2026-12-22.json`}>figures Modal returned</a> and the{" "}
            <a href={`${REPO}/blob/main/scripts/modal-reservation-check.ts`}>script</a> are in the repository.
          </p>
          <p>
            <strong>Vercel&apos;s meter, checked.</strong> Vercel reports the active CPU it metered for each sandbox. We compared it
            with what the sandbox itself counted: waiting was nearly free (3.3 s metered over three idle minutes), and two busy
            cores matched (24.1 s metered, 23.1 s counted inside). But one busy core on a 2 vCPU sandbox was metered at about
            twice its time (22.7 s for 11.2 s of work): while any core works, every vCPU counts. Single-threaded work, which most
            tool calls are, costs about double what a per-core reading suggests, so Vercel&apos;s jobs are priced as its vCPUs times
            the busiest core&apos;s time.
          </p>

          <h2 id="check">The real-account check</h2>
          <p>
            A provider counts as tested once it passes {site.checkSteps.length} steps on a real account: {site.checkSteps.join("; ")}.
            {" "}{passed} of {cloud.length} passed the last time they were checked; each result is shown with the day it was last checked, and
            says so when a later release changed that provider&apos;s integration without the check being run again. Providers whose last check failed are still used, but tried last. Nobody pays
            for a position: the order comes from price and these results only.
          </p>

          <h2 id="speed">Start time</h2>
          <p>
            Each run targets one provider. The standard request is 2 vCPU / 4 GB, or the provider&apos;s fixed default size. If a provider only
            has results at another size, the site shows that measurement, labels its size and leaves it unranked.{" "}
            <strong>Create</strong> measures the API response. <strong>Command</strong> measures the subsequent{" "}
            <code>echo ok</code> round trip. New reports also measure <strong>readiness</strong> from the create request to that command&apos;s
            successful output. The dashboard lists create and command medians separately to keep older reports comparable.
          </p>
          <p>
            <strong>Delete</strong> measures how long the delete call takes to return, for every sandbox that started. It is the wait your
            code sees. A provider may answer first and finish freeing the machine afterwards, so a short delete time does not show that its
            cleanup is quick, only that it does not make you wait for it. Where a provider&apos;s delete request only schedules the deletion and the
            sandbox keeps running for a while, the router waits until it is gone, and the row says so: that time covers the whole teardown
            and is not comparable with the others.
          </p>
          <p>
            Times include the network between the test machine and the provider, so where a run happens matters. Each table row
            uses each location&apos;s best-sampled run from its last 30 days (the one with the most runs, newest on a tie), and
            the median across locations when there are several. A run is a snapshot from one machine. New reports separate create,
            first-command and cleanup failures.
          </p>

          <h2 id="jobs">Cost of a real task</h2>
          <p>The same job runs in a sandbox on every provider, using only tools every Linux image has:</p>
          <ul>
            <li>
              <strong>Short job</strong>: hash 512 MB, then run two 256 MB hashes concurrently, then write and flush
              256 MB to disk.
            </li>
            <li>
              <strong>Long job</strong>: the short job 40 times in a row. It shows whether a provider keeps its speed under steady
              load, and how prices compare once minimum charges stop mattering.
            </li>
            <li>
              <strong>Python</strong>: 200,000 records through JSON, a regex and a sort, like a code-interpreter call.
            </li>
            <li>
              <strong>Download</strong>: the 53 MB Node.js release from nodejs.org, like installing a toolchain.
            </li>
            <li>
              <strong>Agent loop</strong>: 10 turns of waiting 6 s (the model thinking, a simulated model call; the sandbox sits
              idle) and then a short Python tool call. About a minute, mostly idle. Its sandboxes start with a 10% CPU hint, as an
              agent&apos;s would.
            </li>
            <li>
              <strong>Real repo</strong>: what a coding agent does first. Download Node 22 and a pinned commit of a real TypeScript
              project (sandboxRouter itself), install its 364 packages with <code>npm ci</code>, and typecheck it. Needs only tar and
              a way to download, so a bare image can run it.
            </li>
          </ul>
          <p>
            Workload reports use a versioned script, check the output and count all requests. A sandbox can start successfully
            while its job fails. Rankings compare providers at one size only, the requested 2 vCPU / 4 GB. When a provider has
            verified runs only at another size (its default image, or its largest), the table still shows that measurement, labelled with
            its size, after the ranked rows and without a rank: a smaller machine is cheaper and slower for that reason alone. The same
            rule applies to every table on the benchmarks page and to <code>recommend()</code>. Each provider&apos;s timings come from one size
            for that task.
          </p>
          <p>
            Older workload reports remain in the{" "}
            <a href={`${REPO}/tree/e1a17220f875b6911a85bb8d8c9913ddeff1bf29/results`}>results archive</a>. Current rankings
            require a rerun with the new workload checks. For those runs, time and cost are divided by the observed completion
            rate as a retry estimate.
            &ldquo;Best value&rdquo; multiplies those two estimates after each is divided by the corresponding median across providers.
            A request refused by a quota or rate limit never ran, so it is counted neither as a run nor as a failure; start
            failures and workload failures are counted separately.
          </p>
          <p>
            Each job is priced two ways: in a <strong>new sandbox</strong> (its start and minimum charge count
            every time) and in <strong>one sandbox for all jobs</strong> (only the job&apos;s own time counts), since agents often
            reuse a sandbox for many calls. Each step is timed from the test machine, minus the sandbox&apos;s own round trip for an empty command, so network
            distance mostly drops out. We apply published rates and modelled minimums, billing steps and per-sandbox fees
            to those times. Start fees that depend on your plan (Sail&apos;s $0.01 on its free plan, Boat&apos;s above its allowance) are left out and noted.
          </p>
          <p>
            Active CPU and memory billing are charged for the CPU time the job really used, plus memory for the whole run. It is
            read from the sandbox&apos;s own counters (<code>/proc/stat</code>) before and after each step. A container can show the
            whole host&apos;s counters instead of its own; a reading higher than the sandbox&apos;s vCPUs could produce in that time is
            thrown out, and that provider is priced with every core busy.
          </p>

          <h2 id="agent">A real agent</h2>
          <p>
            A real model (Gemini) gets the same task in a sandbox on every provider: write a Python script that computes the first
            5,000 primes, saves them and prints their sum, and fix it until it works. It has one tool, which runs a shell command in
            the sandbox. The model runs on the test machine and its key never enters the sandbox, so the sandbox waits while the
            model thinks, as it would for any agent. The verifier compares the full 5,000-number sequence to an independently
            computed list, then reruns the script and checks that it regenerates the file and prints the correct sum.
            The table compares one model and task version at a time. It shows verified outputs, median session time, time spent
            waiting on the model, and estimated sandbox compute cost. Its sandboxes start
            with a 10% CPU hint, so providers that bill active CPU or reserve CPU are priced as an agent would use them.
          </p>

          <h2 id="load">Under load</h2>
          <p>
            The harness issues batches of 10 or 100 requests to one provider. Ready means the first command returned successfully,
            timed from the start of the batch. The median and p99 are based on successful observations, and the last outcome
            includes failures. Python and simulated-agent workloads require the newer task versions before they get a rank.
          </p>
          <p>
            A latency rank requires every request in the batch to complete. The table also shows partial results. A batch
            that a quota or rate limit stopped before it reached its size did not test the provider at that size: it is
            listed as not tested, with no numbers, and is left out of the ranking and of recommendations. Older reports
            cannot tell us which stage caused a failure. Complete-batch costs are estimates scaled to 100 requests. A table
            is shown only when at least three providers have a result for it, so a job only one provider has been re-run on
            is not presented as a ranking.
          </p>

          <h2 id="image">Straight from an image</h2>
          <p>
            The harness gives each provider the registry address of a public image and asks for a sandbox, through the
            router, with no template, snapshot or blueprint built beforehand. Only providers that accept an image
            address directly can be in this table. Every run uses 4 vCPU and 8 GB.
          </p>
          <p>
            The first start includes the provider pulling and preparing the image. It can be measured once per image
            and account, so it is a single observation, and it grows with the size of the image. The later starts are
            the median of three, made right after it.
          </p>
          <p>
            Each sandbox runs a command whose output identifies the image, such as the language version. A provider
            is listed only when every one of its sandboxes was the image asked for. Times are from one location; the
            hourly price is the list price at that size.
          </p>

          <h2 id="steady">Speed over time</h2>
          <p>
            The harness starts one sandbox on each provider and keeps it. Every 10 seconds, for 10 minutes, it runs the
            same piece of work: hashing 1 GB on one core. The sandbox times each sample with its own clock, so the network
            between the test machine and the provider is not in the number. The sandbox is idle between samples, the way
            an agent session is between tool calls.
          </p>
          <p>
            For each run, the harness works out how much longer the 95th percentile sample took than the median one. The
            table ranks providers by the median of that figure across their runs of the last 30 days, and shows each run&apos;s
            own figure. A provider is listed only when every sample of every run finished. This shows whether a sandbox stays as fast as it started, which
            depends on what else shares the machine; it does not show speed, which is the typical sample next to it. Each
            run is one sandbox, at one time, from one location: runs differ, because a provider can place the next sandbox
            on a busier or quieter machine, and a handful of runs is a small sample.
          </p>

          <h2 id="assistant">An assistant session</h2>
          <p>
            This is one conversation of a chat assistant that has a code tool, in one sandbox. The harness starts a sandbox
            and runs a first Python call: together they are the first answer. It then uploads a 4 MB CSV file, runs a Python
            script that reads it, prints a total per category and writes a 1 MB result file, and downloads that file. After
            that come 20 short Python calls, each adding a line to a file and printing how many lines it has, so a call only
            passes when the sandbox kept what the calls before it wrote. Last, the sandbox is left alone for 60 seconds, the
            way it is while a person reads, and one more call is timed.
          </p>
          <p>
            Times are taken on the test machine, so they include the network to the provider: that is the wait a person
            sees. File transfers run one at a time across providers, so they do not share the test machine&apos;s connection.
            On three providers (AgentCore, Agent37 and Boat) the router has no file endpoint to use and sends files in pieces
            through shell commands; their rows say so, and their upload and download times are for that route.
            Each provider runs three sessions and the table shows medians. The totals the script prints and the hash of the
            downloaded file are compared with values computed on the test machine, and a provider is listed only when every
            session finished and every result matched. The session needs Python 3 in the provider&apos;s default image. The
            cost per session is the published price applied to the session&apos;s measured time and CPU use, with the same
            rules as the other jobs. Times are from one location.
          </p>

          <h2 id="browser">A browsing agent</h2>
          <p>
            This is what an agent that browses asks of a sandbox. Each session starts a fresh sandbox from the provider&apos;s
            stock image and makes a working browser in it: Node, Playwright and headless Chromium, with the system libraries
            Chromium needs installed through the image&apos;s package manager where the sandbox allows it. Setup ends by
            starting the browser and drawing a page, so an image only counts as having a browser when one really runs.
            Start plus setup is the time to a working browser.
          </p>
          <p>
            The browser task then launches Chromium, opens three pages of this site over the network and waits each time
            until the network is quiet, reloads one of them five times, builds a 4,000-row table in a page, types a filter,
            sorts it and reads the answer back, and takes a full-page screenshot. The pages are our own so the benchmark
            loads nobody else&apos;s servers. The table&apos;s answer is compared with a value computed on the test machine, the
            screenshot must be a real PNG, and every page must answer 200 with its title. The steps inside the browser are
            timed in the sandbox; start, setup and the whole task are timed from the test machine.
          </p>
          <p>
            Each provider runs three sessions and the table shows medians. A provider is listed only when every session
            finished and every check passed. Where the stock image could not be given a browser at all (no root to install
            libraries, no package manager Playwright or we can use, too little memory, or no way to download), the provider
            is named below the table: that is a fact about its stock image, and a custom image with a browser installed may
            work there. Providers whose sandboxes could not start on our account, or whose account limits what a sandbox
            can reach on the network, are left out and not counted as failures. The cost per task is the published price
            applied to the measured time of the browser task with every core busy; the cost of a whole session adds the
            start and the install. Times are from one location, and page loads depend on the provider&apos;s network to this
            site&apos;s host.
          </p>

          <h2 id="bills">Measured bills</h2>
          <p>
            Each direct check starts one sandbox, checks the size, applies CPU load unless marked idle, and deletes it.
            The list estimate uses wall time at the requested size. The table reports provider usage at the precision the
            billing endpoint supplies. Credits, reporting delay, billing increments and when the provider starts its clock can
            affect the amount. A loaded run of at least ten minutes with a sufficiently precise usage record can inform estimated
            routing prices.
          </p>
          <p>
            A hosted check compares the quote with the final credit debit after a verified command and deletion.
            The original quote uses the requested duration. A separately recorded quote can adjust for the actual runtime.
            These debits include the SandboxRouter service fee.
          </p>

          <h2 id="limits">What this doesn&apos;t cover</h2>
          <ul>
            <li>Archived results come from one location in Europe. Start times and download speed depend on where you are.</li>
            <li>
              Burst tests clean up each sandbox as it finishes, so a burst of 1,000 requests is 1,000 sandboxes started in total, not 1,000
              running at once. Establishing peak live concurrency requires holding sandboxes open at a common barrier, which has not been done.
              The 1,000-request burst on the home page was spread across providers by the router and was run once.
            </li>
            <li>The Providers page normalizes CPU speed into effective $/vCPU-hour using <code>python-v2</code>, but the router itself does not route on compute speed yet.</li>
            <li>Networking beyond one download, package installs, GPUs, and snapshot and restore aren&apos;t measured.</li>
            <li>Most prices come from pricing pages, not invoices.</li>
            {noBench.length > 0 && (
              <li>
                No measured results are published for {noBench.join(", ")}: {noBench.length > 1 ? "their" : "its"} terms don&apos;t allow
                it. {noBench.length > 1 ? "They appear" : "It appears"} only in list-price estimates.
              </li>
            )}
          </ul>

          <h2 id="samples">How much data, and when</h2>
          <p>
            Every number on the benchmarks page so far comes from {ONE_LOCATION}, calling each provider&apos;s own API. The samples are small: most job rows are the median of three runs, and nothing here
            is a continuous measurement. The tables were measured on different days, so each one carries its own dates rather
            than the site carrying one. A provider&apos;s result is a snapshot of that day from that place.
          </p>
          <table>
            <thead>
              <tr>
                <th>Table</th>
                <th>Providers</th>
                <th>Runs behind each row</th>
                <th>Measured (UTC)</th>
              </tr>
            </thead>
            <tbody>
              {coverage().map((c) => (
                <tr key={c.title}>
                  <td>{c.title}</td>
                  <td>{c.providers}</td>
                  <td>{c.samples}</td>
                  <td>{c.from === c.to ? c.from : `${c.from} to ${c.to}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>
            Where providers in one table have different numbers of runs, the count is shown under each provider&apos;s name: in
            the start-time table, the provider finder and the providers table a provider timed on three requests sits beside
            ones timed on a hundred. A row built on three runs can move a lot on a rerun; read small differences between such
            rows as ties. <code>recommend()</code> returns <code>runs</code> for every provider and notes any measured on fewer
            than half as many runs as the best-sampled one.
          </p>

          <h2 id="runs">Where it ran, and adding a run</h2>
          <ul>
            {subs.map((s) => (
              <li key={s.date}>
                {day(s.date)}: {s.label ?? "unlabelled"} ({s.platform}), {s.runs} runs on each of {s.providers} providers
                {s.by ? `, by @${s.by}` : ""}
              </li>
            ))}
          </ul>
          <p>
            Run it with your own keys{REPO_PUBLIC ? <> and send the report as a pull request to <a href={`${REPO}/tree/main/results`}>results/</a></> : null}.
            Label it with a city or cloud region, never an address.
          </p>
          <CodeBlock title="terminal" code={`npx ${NPM} bench --task --runs 3 --label "Tokyo" --submit`} />
          <p>
            With the <a href="https://cli.github.com">GitHub CLI</a> signed in, <code>--submit</code> opens the pull request for you.
            Only the report is sent, never keys; providers whose every run failed on your own account are left out, and nothing is
            written if your connection drops. A weekly run from GitHub&apos;s own servers in the US is scheduled; its reports are reviewed before
            they join the tables, and none is in them yet.
          </p>
        </article>
      </div>
    </div>
  );
}
