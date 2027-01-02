import type { Metadata } from "next";
import { pageAlternates } from "@/lib/public-pages";
import { PageHeader, TableScroll } from "@/components/chrome";
import { CodeBlock } from "@/components/code";
import { HOSTED_FEE_PCT, HOSTED_PUBLIC, HOSTED_URL, REPO, REPO_PUBLIC, site } from "@/lib/site";

export const metadata: Metadata = { alternates: pageAlternates("/docs"), title: "API, SDK and CLI Docs" };

const SECTIONS = [
  ["quickstart", "Quickstart"],
  ["keys", "Provider keys"],
  ["routing", "Routing"],
  ["price-table", "Reading the price table"],
  ["fallback", "Fallback"],
  ["cooldowns", "Failover at scale"],
  ["streaming", "Streaming output"],
  ["files", "Files"],
  ["pause", "Pause and resume"],
  ["ports", "Preview URLs and background commands"],
  ["native", "Using a provider's own features"],
  ["computers", "Desktops and phones"],
  ["server", "HTTP server"],
  ...(HOSTED_PUBLIC ? ([["hosted", "Hosted key"], ["workspaces", "Workspaces"]] as const) : []),
  ["python", "Python"],
  ["bench", "Bench and leaderboard"],
  ["compare", "Compare your workload"],
  ["agents", "For agents"],
  ["providers", "Adding a provider"],
] as const;

export default function DocsPage() {
  const fixedSizes = site.providers
    .filter((p) => p.defaultSize)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((p) => `${p.name} ${p.defaultSize!.vcpu} vCPU / ${p.defaultSize!.memoryGb} GB`)
    .join(", ");
  return (
    <div className="px-5 pt-14 sm:px-10">
      <PageHeader kicker="Docs" title="Use the SandboxRouter API">
        One API for {site.providers.filter((p) => !p.local).length} sandbox providers. It picks a provider for each sandbox, falls back when
        one fails, and hands you back the same handle whatever ran it.
      </PageHeader>
    <div className="mt-12 grid gap-10 lg:grid-cols-[13rem_1fr] xl:gap-16">
      <aside className="hidden lg:block">
        <nav className="sticky top-24 space-y-1 text-sm">
          {SECTIONS.map(([id, label]) => (
            <a key={id} href={`#${id}`} className="block px-2 py-1 text-ink-2 hover:bg-panel-2 hover:text-ink">
              {label}
            </a>
          ))}
        </nav>
      </aside>

      <article className="prose-sr min-w-0 max-w-3xl">
        <h2 id="quickstart">Quickstart</h2>
        <p>For this example, use Node 22.19+ and an E2B API key. Save the JavaScript as <code>agent.mjs</code>, then run <code>node agent.mjs</code>.</p>
        <CodeBlock title="terminal" code={`npm i @sandboxrouter/sdk e2b\nexport E2B_API_KEY=...   # your E2B API key`} />
        <div className="h-3" />
        <CodeBlock
          title="agent.mjs"
          code={`import { Router } from "@sandboxrouter/sdk";

const router = new Router();
const sbx = await router.create({ timeoutMinutes: 10 }, { provider: "e2b" });
try {
  await sbx.writeFile("/tmp/hello.py", "print('hello from a sandbox')");
  const r = await sbx.exec("python3 /tmp/hello.py");
  console.log(r.exitCode, r.stdout, "on", sbx.provider);
} finally {
  await sbx.kill();
}`}
        />
        <p>
          Always kill the sandbox when you&apos;re done. Providers handle <code>timeoutMinutes</code> differently. E2B enforces it,
          while Fly.io Sprites stay available until you delete them.
          In TypeScript 5.2+ on Node 22+ with <code>ESNext.Disposable</code>, or in plain JavaScript on Node 24+,
          you can write <code>await using sbx = ...</code> to kill it when the block ends.
        </p>
        <p>
          Ask for a size with <code>{`{ vcpu: 2, memoryGb: 4 }`}</code>. With no size you get 2 vCPU / 4 GB, except on providers whose
          default image has a fixed size ({fixedSizes}), where you get that. Ask for more and those providers are skipped unless you
          pass a custom <code>image</code> built at the size you need.
        </p>
        <p>
          No account yet? Use Docker on your own machine: start Docker, then pass <code>{`{ provider: "docker" }`}</code>. It&apos;s
          free, and fine for trying things out, but a container shares your kernel, so use a cloud provider for untrusted code.
        </p>
        <p>Try it without writing code:</p>
        <CodeBlock title="terminal" code={`npx @sandboxrouter/sdk providers                 # prices + which keys are set\nnpx @sandboxrouter/sdk run "uname -a && nproc"   # start, run, print, kill`} />

        <h2 id="keys">Provider keys</h2>
        <p>
          Set keys for the providers you use. Providers without keys are skipped. Some adapters call the provider&apos;s HTTP API
          directly; the rest need the provider&apos;s own package installed next to sandboxRouter (each provider&apos;s page says
          which).
        </p>
        <TableScroll>
          <table>
            <thead>
              <tr>
                <th>Provider</th>
                <th>Env</th>
              </tr>
            </thead>
            <tbody>
              {site.providers.map((p) => (
                <tr key={p.id}>
                  <td>{p.name}</td>
                  <td className="font-mono text-xs">{p.credentials.length ? p.credentials.map((g) => g.join(" + ")).join("  or  ") : "Docker running locally"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>

        <h2 id="routing">Routing</h2>
        <p>The second argument to <code>create</code> decides where a sandbox goes.</p>
        <CodeBlock
          code={`router.create(spec)                                // cheapest real cost; speed breaks near-ties
router.create(spec, { strategy: "cheapest" })      // lowest cost for the run, strictly by price
router.create(spec, { strategy: "fastest" })       // lowest start time, measured where you run it
router.create(spec, { strategy: "verified" })      // providers that passed the check first
router.create(spec, { provider: ["e2b", "modal"] }) // try these, in this order
router.create({ gpu: "A10G" })                      // only GPU-capable providers are tried
router.create(spec, { require: ["pause"] })         // only providers that can pause
router.create({ ports: [3000] }, { require: ["ports", "background"] })
router.create({ expectedSeconds: 10 })              // rank by what a 10 s run is really billed
router.create({ cpuUtilization: 0.1 })              // an agent mostly waiting on the model: active-CPU providers cost less
router.create(spec, { maxHourlyUsd: 0.03 })        // skip providers that would cost more per hour for this run
router.quote({ expectedSeconds: 10 })               // where it would land and what the run would cost, without starting it`}
        />
        <p>
          GPU charges are excluded from SDK quotes. A request with both <code>gpu</code> and <code>maxHourlyUsd</code> is refused
          because the router cannot verify the price limit. <code>expectedSeconds</code> is a pricing assumption and does not stop
          a running sandbox.
        </p>
        <p>
          With no strategy, the router goes cheapest first among providers you have keys for, by list price for the size you asked
          for. Where we measured what a provider really bills (a sandbox run for a fixed time, then the provider&apos;s own bill),
          its price is corrected by that ratio (<code>BILLED_VS_LIST</code>). Each provider&apos;s minimum charge, billing increment and
          per-sandbox fee count over the run: the whole <code>timeoutMinutes</code> (default 30), or <code>expectedSeconds</code> if you say how
          long you&apos;ll use it, so a short run can go to a provider that bills by the second over one that is cheaper per hour but
          charges a full minute. Some providers (Vercel, Cloudflare, Tensorlake, AgentCore, Sail, Sprites, Deno, Upstash) bill CPU only
          while it&apos;s busy. They&apos;re priced with every core busy unless you say otherwise with <code>cpuUtilization</code> (0 to 1):
          an agent that mostly waits on model calls is about 0.1, a build close to 1. Memory is always billed in full, Vercel&apos;s
          one-minute minimum applies to its memory only, and Tensorlake bills at least 20% CPU. Providers within 10% of each other
          on estimated price go fastest first. For each provider, the router uses its own recent timings when it has enough samples,
          then your <code>sandboxrouter bench</code> results, then published start times. Set <code>published: false</code> to disable
          that last fallback. Providers whose last real-account check failed go last. Ties break alphabetically, so no provider gets a better slot by who it is. Prices come from each
          provider&apos;s public pricing page and live in <code>src/catalog.ts</code>. A service that runs sandboxes on its own accounts can
          create its router with <code>{`new Router({ requireVerified: true })`}</code> to use only providers that passed the check. Docker is never picked automatically; name it
          with <code>{`{ provider: "docker" }`}</code>. To see what would happen without starting anything, call{" "}
          <code>router.plan(spec, route)</code> or run <code>npx @sandboxrouter/sdk route</code>. Every skipped provider comes with
          a reason, like <code>not configured</code> or <code>max 16 vCPU</code>. <code>router.quote(spec, route)</code> (<code>POST /v1/quote</code>,{" "}
          <code>npx @sandboxrouter/sdk quote</code>) gives the one answer: the provider, its price and the run&apos;s estimated cost.
          <code>maxHourlyUsd</code> is a price cap, priced the same way as ranking, so a provider that charges a full minute is over a
          cap for a 10-second run even when its hourly price is under it. The quote and cap exclude charges that depend on your
          account, such as <a href="https://docs.boat.dev/limits.md#extra-starts">Boat’s fees above its included start allowances</a>.
        </p>

        <h2 id="price-table">Reading the price table</h2>
        <ul>
          <li>
            <strong>Order:</strong> providers anyone can sign up for come first, cheapest first, ties alphabetical; waitlisted or
            closed sign-ups follow, then providers that can&apos;t take the size. The router goes cheapest first among providers you
            have keys for, with speed breaking near-ties (see Routing).
          </li>
          <li>
            <strong>List price / hr:</strong> each provider&apos;s public list price while running, read off its pricing page. An
            estimate, not a bill: the benchmarks page compares it with real bills where a provider has a billing API.
          </li>
          <li>
            <strong>≤:</strong> CPU is billed only while busy, so the price shown is with every core busy and idle work costs less.
          </li>
          <li>
            <strong>&ldquo;needs your own image at this size&rdquo;:</strong> the provider&apos;s default image is smaller and runs at
            its own size whatever you ask for. The price shown is for the size selected, from your own image or template.
          </li>
          <li>
            <strong>Plan needed:</strong> the monthly plan required before the API creates sandboxes (&ldquo;credited&rdquo; = paid
            back as usage). For a small project it can cost more than the usage.
          </li>
          <li>
            <strong>Create call:</strong> the time for the create request to return; medians from the benchmark reports submitted so far; with few reports, a rough guide.
          </li>
          <li>
            <strong>Real account:</strong> whether the 14-step check has passed on a real account. &ldquo;Not yet&rdquo; means the
            adapter is built from the provider&apos;s docs and tested against a mock of its API only.
          </li>
          <li>
            <strong>Docker</strong> runs on your own machine and is only used when you ask for it by name.
          </li>
        </ul>

        <h2 id="fallback">Fallback</h2>
        <p>
          If a provider looks unavailable (a timeout, a network error, 429 or 5xx, or a create that takes longer than{" "}
          <code>createTimeoutSeconds</code>, default 120), the router tries the next candidate. The sandbox you get back lists
          every attempt:
        </p>
        <CodeBlock
          code={`sbx.attempts
// [ { provider: "daytona", ok: false, ms: 212, error: "... 429 too many requests" },
//   { provider: "e2b", ok: true, ms: 840 } ]`}
        />
        <p>
          An account that can&apos;t pay (402: no balance, or a plan needed) also falls back, and stays on{" "}
          <code>attempts</code>. A setup error (400, 401, 403, 404 or 422: a bad key, a bad image or request) stops instead, so a
          mistake isn&apos;t hidden by quietly sending the work to another, maybe pricier, provider. Pass{" "}
          <code>fallback: &quot;any&quot;</code> to fall back on every error, or <code>fallback: false</code> to try only the
          first candidate. If every candidate fails, <code>create</code> throws a <code>RouterError</code> with the same{" "}
          <code>attempts</code>. A sandbox that turns up after its create timed out is killed, or left in the ledger for{" "}
          <code>sandboxrouter gc</code> if that fails. Commands never fall back, because a sandbox&apos;s state lives on one
          provider.
        </p>

        <h2 id="cooldowns">Failover at scale</h2>
        <p>
          Failover happens when a sandbox is starting: if a provider can&apos;t start it, the next one does. Across many
          creates, the router also remembers trouble: a provider that refuses for a limit (a 429, a quota, a concurrency cap)
          goes to the back of the line for 30 seconds, and one that fails 3 creates within a minute goes to the back for 60.
          New sandboxes stop waiting on it, it&apos;s still tried when nothing else can take the sandbox, and one success
          brings it back. The hosted key works this way for every create. A sandbox that&apos;s already running stays on its
          provider; if that provider fails mid-run, the work isn&apos;t moved.
        </p>
        <CodeBlock
          code={`router.troubled()
// [ { provider: "e2b", reason: "hit a limit", untilMs: 1763412345678 } ]

new Router({ cooldown: { limitSeconds: 30, failures: 3, windowSeconds: 60, downSeconds: 60 } });
new Router({ cooldown: false }); // off`}
        />
        <p>
          Every account has a limit on how many sandboxes run at once. Spread over several providers, a burst can be bigger
          than any one of them allows: <code>sandboxrouter burst --spread --n 1000</code> asks for that many at once, dealt by
          each provider&apos;s measured capacity, and moves the share of any provider that hits its limit to the next one with
          room.
        </p>

        <h2 id="streaming">Streaming output</h2>
        <CodeBlock
          code={`const r = await sbx.exec("npm test", {
  cwd: "/app",
  env: { CI: "1" },
  timeoutSeconds: 600,
  onStdout: (chunk) => process.stdout.write(chunk),
  onStderr: (chunk) => process.stderr.write(chunk),
});
// r still has the full stdout, stderr and exitCode`}
        />
        <p>A nonzero exit code is a result, not an exception. Exceptions mean the provider itself failed.</p>

        <h2 id="files">Files</h2>
        <CodeBlock
          code={`await sbx.writeFile("/tmp/data.csv", "x,y\\n1,2\\n");   // string or Uint8Array
const bytes = await sbx.readFile("/tmp/out.png");
const text = await sbx.readText("/tmp/log.txt");`}
        />

        <h2 id="pause">Pause and resume</h2>
        <p>
          Providers with the pause capability keep a sandbox&apos;s disk (and memory, where they snapshot it) while it&apos;s paused.
          Resume by reattaching with its id.
        </p>
        <CodeBlock
          code={`const sbx = await router.create({}, { require: ["pause"] });
await sbx.pause();
// later, in any process:
const again = await router.get(sbx.id);   // e.g. "e2b:iz5sb5a4bt3pmjx7c5ms2"`}
        />

        <h2 id="ports">Preview URLs and background commands</h2>
        <p>
          Use SDK 0.14.0 or later to declare the ports you plan to serve when creating the sandbox. Use <code>require</code> to
          select providers that can return a preview URL and start a background command. The HTTP endpoints are available
          on self-hosted servers using the same SDK version.
        </p>
        <CodeBlock
          code={`const sbx = await router.create({ ports: [3000], timeoutMinutes: 10 }, { require: ["ports", "background"] });
const server = await sbx.start("exec python3 -m http.server 3000 --bind 0.0.0.0", { cwd: "/tmp" });
console.log(await sbx.url(3000));

// After you finish with the preview:
await server.kill();
await sbx.kill();`}
        />
        <p>
          <code>start</code> returns once the provider starts the command. Wait for the application to listen before sharing
          its URL. Preview visibility and expiry depend on the provider. E2B uses the project&apos;s ingress policy and reports
          when authenticated traffic prevents a browser link. Deno opens a public preview on demand. Docker URLs are local
          to the Docker host.
        </p>
        <p>
          The process handle stops the command tracked by the provider. Launch the server binary directly with <code>exec</code>.
          Kill the sandbox to clean up all child processes.
        </p>

        <h2 id="native">Using a provider&apos;s own features</h2>
        <p>
          For provider-specific features such as snapshots or volumes, <code>sbx.native</code> gives you the connected sandbox
          object from the provider SDK.
        </p>
        <ul>
          <li>
            <b>Which providers.</b> Those the router drives through their own SDK: Beam, Blaxel, Daytona, Deno, E2B, Fly.io
            Sprites, HOPX, LangSmith, Modal, Morph, Runloop, Tensorlake and Vercel. For the rest, which are plain HTTP,{" "}
            <code>sbx.native</code> is undefined: use <code>sbx.nativeId</code> with their API.
          </li>
          <li>
            <b>It ties that code to one provider.</b> Name the providers you&apos;ve written it for with{" "}
            <code>{`{ provider: ["e2b"] }`}</code>, or branch on <code>sbx.provider</code>. Fallback still works among the ones
            you name.
          </li>
          <li>
            <b>The router doesn&apos;t see it.</b> Calls made through <code>sbx.native</code> aren&apos;t routed, priced or
            tracked. Still end with <code>sbx.kill()</code>.
          </li>
          <li>
            <b>Your own keys only.</b> With the hosted key the sandbox lives on our server, so there is no provider object to
            hand over.
          </li>
        </ul>

        <h2 id="computers">Desktops and phones</h2>
        <p>
          For computer-use agents: a machine with a screen that your model drives with clicks and keys. Seven providers offer Linux
          and Windows desktops, Android phones and iPhone simulators; the <a href="/providers#desktops">Desktops table</a> has prices and
          sizes. <code>router.computer({`{ os }`})</code> starts one on the cheapest provider for that OS that you have keys for, ties
          alphabetical. Actions use the Anthropic computer-use shape everywhere, and coordinates are in the last screenshot&apos;s
          frame. Not every provider has a live view or sleep; <code>computer.supports</code> tells you, and calling one that&apos;s
          missing throws a clear error.
        </p>
        <CodeBlock
          code={`const desk = await router.computer({ os: "linux", externalUserId: "user_42" });
const shot = await desk.act({ action: "screenshot" });        // { imageB64, width, height, frameId }
await desk.act({ action: "left_click", coordinate: [412, 230] });
await desk.actBatch([{ action: "type", text: "hello" }, { action: "key", text: "Return" }]);

// A login or CAPTCHA? Give the screen to a person:
const { url } = await desk.viewer("control", { reason: "Please sign in" });`}
        />
        <p>
          The same <code>externalUserId</code> always returns the same computer, with its files and logins. From the terminal:{" "}
          <code>npx @sandboxrouter/sdk desktop --control</code> prints a link to the live screen.
        </p>

        <h2 id="server">HTTP server</h2>
        <p>Any language can use the router over HTTP. Provider keys stay on the server; clients hold one token.</p>
        <CodeBlock
          title="terminal"
          code={`SANDBOXROUTER_TOKEN=secret npx @sandboxrouter/sdk serve --port 8787
# allow a website (like this one's Playground) to call it from the browser (needs the token):
SANDBOXROUTER_TOKEN=secret npx @sandboxrouter/sdk serve --cors https://your-site.example`}
        />
        <TableScroll>
          <table>
            <thead>
              <tr>
                <th>Call</th>
                <th>Body</th>
              </tr>
            </thead>
            <tbody>
              {[
                ["GET /v1/providers", ""],
                ["POST /v1/route", "same as create; returns the candidate order"],
                ["POST /v1/sandboxes", "{ vcpu, memoryGb, gpu, env, ports, timeoutMinutes, expectedSeconds, cpuUtilization, image, provider, strategy, fallback, createTimeoutSeconds, require, maxHourlyUsd }"],
                ["POST /v1/quote", "same body as create: the provider it would use and the run's estimated cost, nothing started"],
                ["POST /v1/sandboxes/:id/exec", "{ cmd, cwd, env, timeoutSeconds, stream }"],
                ["GET /v1/sandboxes/:id/ports/:port", "Preview URL"],
                ["POST /v1/sandboxes/:id/processes", "{ cmd, cwd, env }"],
                ["DELETE /v1/sandboxes/:id/processes/:processId", ""],
                ["PUT /v1/sandboxes/:id/files?path=", "raw bytes"],
                ["GET /v1/sandboxes/:id/files?path=", ""],
                ["POST /v1/sandboxes/:id/pause", ""],
                ["DELETE /v1/sandboxes/:id", ""],
                ["POST /v1/computers", "{ os, externalUserId, screen }"],
                ["POST /v1/computers/:id/actions", "one action or { actions: [...] }"],
                ["GET /v1/computers/:id/screenshot", "image bytes"],
                ["POST /v1/computers/:id/viewer", `{ mode: "watch" | "control" }`],
              ].map(([a, b]) => (
                <tr key={a}>
                  <td className="font-mono text-xs whitespace-nowrap">{a}</td>
                  <td className="font-mono text-xs">{b}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
        <p>
          With <code>stream: true</code>, exec answers <code>text/event-stream</code>: <code>stdout</code> and{" "}
          <code>stderr</code> events carry JSON string chunks, then one <code>result</code> event.
        </p>

        {HOSTED_PUBLIC && (
        <>
        <h2 id="hosted">Hosted key</h2>
        <p>
          One hosted key gives you access to the <a href={`${HOSTED_URL}/providers`}>current hosted provider pool</a>. Sign in at{" "}
          <a href={`${HOSTED_URL}/dashboard`}>the dashboard</a>, add credit by card and create a key. On our provider accounts, charges
          use estimated provider compute rates plus {HOSTED_FEE_PCT}%. Modelled minimums, billing increments and fixed start fees
          apply where applicable. The dashboard shows what each sandbox cost. Hosted pricing assumes full CPU and the hosted
          API rejects <code>cpuUtilization</code>.
        </p>
        <CodeBlock
          title="agent.ts"
          code={`import { Client } from "@sandboxrouter/sdk";

const sr = new Client({ baseUrl: "${HOSTED_URL}", apiKey: process.env.SANDBOXROUTER_API_KEY });
const sbx = await sr.create({ vcpu: 2, memoryGb: 4 });
console.log(sbx.provider, (await sbx.exec("echo hi")).stdout);
await sbx.kill();`}
        />
        <p>
          An agent can open an account itself: <code>POST /v1/signup</code> returns a key with no credit and a link its person uses to
          pay and claim the account. The steps are in <a href={`${HOSTED_URL}/auth.md`}>/auth.md</a>. On the hosted API, pause on
          plain sandboxes and desktops are off for now. The default limits are 5 sandboxes at once and up to 4 hours each. See the{" "}
          <a href={`${HOSTED_URL}/terms`}>terms</a> and <a href={`${HOSTED_URL}/refunds`}>refund policy</a>.
        </p>

        <h3 id="workspaces">Workspaces: a computer that persists</h3>
        <p>
          A sandbox ends and its files go with it. A workspace keeps an id and its files for as long as you keep it. It goes to
          sleep when nothing has used it for a while, and your next call wakes it, usually in a few seconds, with everything as
          you left it. It is charged by the second only while awake.
        </p>
        <CodeBlock
          title="agent.ts"
          code={`import { Client } from "@sandboxrouter/sdk";

const sr = new Client({ baseUrl: "${HOSTED_URL}", apiKey: process.env.SANDBOXROUTER_API_KEY });
const ws = await sr.workspaces.create({ name: "my desk", idleSeconds: 300 });
await ws.exec("echo hello > note.txt");

// Hours later, from anywhere, with only the id:
const again = sr.workspaces.get(ws.id);
const r = await again.exec("cat note.txt"); // wakes it: r.woke is true
console.log(r.stdout);`}
        />
        <ul>
          <li>
            <b>Sleeps instead of ending.</b> After <code>idleSeconds</code> without a call (default 300), or when credit runs out,
            it is paused with its disk kept, not deleted. <code>sleep()</code> and <code>wake()</code> do it on request.
          </li>
          <li>
            <b>Survives a provider failing.</b> Each time it goes to sleep, the files you changed in its working folder are saved
            outside the provider, encrypted. If that provider can&apos;t wake it later, the next call rebuilds it on another
            provider under the same id and says so in <code>restored</code>.
          </li>
          <li>
            <b>Moves between providers.</b> <code>move({"{"} provider {"}"})</code> carries your files to a new sandbox elsewhere and
            keeps the id. With <code>autoMove: &quot;price&quot;</code> it moves by itself, when idle, to a much cheaper provider.
          </li>
        </ul>
        <p>
          A restore or a move brings the files you made or edited in the working folder (or the whole folder you name with{" "}
          <code>folder</code>), not system packages installed elsewhere or running processes. An account keeps up to 3
          workspaces, and one left asleep for more than 7 days is deleted. Workspaces are on the hosted key only; the HTTP
          calls are in <a href={`${HOSTED_URL}/auth.md`}>/auth.md</a>.
        </p>
        </>
        )}

        <h2 id="python">Python</h2>
        <p>
          A client with no dependencies lives in the repo&apos;s <code>python/</code> folder. It talks to the HTTP server.
        </p>
        <CodeBlock
          code={`from sandboxrouter import Client

sr = Client("http://127.0.0.1:8787", token="secret")
with sr.create(strategy="cheapest") as sbx:
    sbx.exec("pip install rich", on_stdout=lambda c: print(c, end=""))
    print(sbx.provider, sbx.estimated_hourly_usd)`}
        />

        <h2 id="bench">Bench and leaderboard</h2>
        <p>
          <code>bench</code> starts real sandboxes on every provider you have keys for, times them, kills them, and prints a
          table. <code>--share</code> also writes a report you can add to the repo&apos;s <code>results/</code> folder in a pull
          request; the <a href="/benchmarks">benchmarks page</a> and the cold-start column in the <a href="/providers">provider table</a> are built from those reports.
        </p>
        <CodeBlock title="terminal" code={`npx @sandboxrouter/sdk bench --runs 5 --share --label "SF, home wifi"`} />
        <p>
          The label says where you ran it, because the network between you and each provider is part of the number. Use a city or
          cloud region, not an address.
        </p>

        <h2 id="compare">Compare your own workload</h2>
        <p>
          The published benchmarks run standard jobs. <code>compare</code> runs yours: the same setup and command in a new sandbox on
          each provider, a few times. You get how often it worked, the start, setup and command time, and the estimated cost of one
          run. Times are measured; costs are estimates from each provider&apos;s billing rules, not bills. Failures are counted and
          shown with their error, so it also tells you which providers your setup works on.
        </p>
        <CodeBlock
          title="terminal"
          code={`npx @sandboxrouter/sdk compare "pytest -q" \\\n  --setup "git clone https://github.com/you/repo . && pip install -r requirements.txt" \\\n  --provider e2b,modal,daytona --runs 3`}
        />

        <h2 id="agents">For agents: which provider for a job</h2>
        <p>
          The published benchmarks ship with the SDK. <code>recommend</code> ranks providers for a job from them, per successful
          run, using start times measured that many at once when you ask for 10 or more. Routing uses the same start times when
          you haven&apos;t benchmarked yourself (<code>published: false</code> turns that off).
        </p>
        <CodeBlock
          title="terminal"
          code={`npx @sandboxrouter/sdk recommend --job python --count 100 --priority value\nnpx @sandboxrouter/sdk recommend --job repo --priority cost --provider e2b,modal,daytona --json`}
        />
        <CodeBlock
          title="agent.ts"
          code={`import { PUBLISHED, recommend } from "@sandboxrouter/sdk";\n\nconst { results } = recommend(PUBLISHED, { job: "agent", count: 50, priority: "value" });\nconsole.log(results[0].provider, results[0].usdTotal);`}
        />
        <p>
          Agents that don&apos;t run code can ask the public MCP server at <code>https://sandboxrouter.vercel.app/mcp</code> (Streamable
          HTTP, no sign-in; tools <code>recommend_provider</code>, <code>get_benchmarks</code>, <code>get_provider</code>,{" "}
          <code>list_providers</code>), read <a href="/benchmarks.json">/benchmarks.json</a>. <a href="/providers.json">/providers.json</a> lists every size and OS. The <a href="/openapi.json">OpenAPI schema</a> describes both feeds. Read public pages as Markdown with{" "}
          <code>Accept: text/markdown</code> or a <code>.md</code> path. <a href="/llms.txt">/llms.txt</a> lists it all.
        </p>
        <CodeBlock title="terminal" code={`claude mcp add --transport http sandboxrouter https://sandboxrouter.vercel.app/mcp`} />

        <h2 id="providers">Adding a provider</h2>
        <p>
          Implement the <code>Provider</code> interface in <code>src/types.ts</code> (create, connect, exec, files, kill, and pause
          if it&apos;s real), and add a catalog entry with a link to the provider&apos;s pricing page.
          {REPO_PUBLIC && (
            <>
              {" "}
              Pull requests welcome on <a href={REPO}>GitHub</a>.
            </>
          )}
        </p>
      </article>
    </div>
    </div>
  );
}
