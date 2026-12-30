# sandboxrouter reference

Everything the [README](../README.md) leaves out. The tables marked generated are rebuilt from the code (`node --import tsx scripts/readme-tables.ts --write`).

## Install

```bash
npm i @sandboxrouter/sdk
# then the SDK of each provider you use (Agent37, Azure, AgentCore, Boat, Cloudflare, Dedalus, DigitalOcean, exe.dev, Freestyle, InstaBox, Koyeb,
# Lambda, Maritime, Run Cloud, Sail, Superserve, Upstash and Docker need none; the AWS ones need the signing packages below):
npm i e2b                       # E2B (also Alibaba Cloud, OpenScale and Phron; Phron needs 2.64+)
npm i @daytonaio/sdk            # Daytona
npm i modal                     # Modal
npm i @vercel/sandbox           # Vercel Sandbox
npm i google-auth-library       # Google Cloud Agent Platform (Application Default Credentials)
npm i morphcloud                # Morph Cloud
npm i @fly/sprites              # Fly.io Sprites (its package asks for Node 24+)
npm i @blaxel/core              # Blaxel
npm i @tensorlakeai/tensorlake  # Tensorlake
npm i @runloop/api-client       # Runloop
npm i @hopx-ai/sdk              # HOPX
npm i @northflank/js-client     # Northflank
npm i @beamcloud/beam-js        # Beam (its package asks for TypeScript 5; on TypeScript 6+ add --legacy-peer-deps)
npm i @codesandbox/sdk          # CodeSandbox
npm i @deno/sandbox             # Deno Sandbox
npm i novita-sandbox            # Novita
npm i @promigence/sdk           # Promigence (its package asks for Node 22+)
                                # Alibaba Cloud uses the e2b package
npm i @smithy/signature-v4 @aws-crypto/sha256-js @aws-sdk/credential-provider-node  # AgentCore, Lambda MicroVMs
```

### In a program built into one file

The router loads a provider's package by name the first time that provider is used. A program built into one file (`bun build --compile`, esbuild, a serverless bundle) does not contain a package that is only named at run time, so the provider fails with `needs the "e2b" package`. Import the packages you use yourself and hand them over before the first create:

```ts
import * as e2b from "e2b";
import { provideModule, Router } from "@sandboxrouter/sdk";

provideModule("e2b", e2b); // E2B, and Alibaba Cloud, OpenScale and Phron, which use the same package
const router = new Router();
```

The name is the package name from the list above. Providers that need no package work in a built program as they are. Checked with `bun build --compile` on 2026-12-05: without `provideModule` an E2B create fails on the missing package, with it the request reaches E2B.

Cloudflare sandboxes only run inside a Cloudflare Worker, so you deploy a small bridge Worker to your own account first: see [`bridges/cloudflare`](../bridges/cloudflare).

Three providers need a one-time setup in your cloud account, described at the top of each adapter: Azure needs a Shell session pool ([`src/providers/azure.ts`](../src/providers/azure.ts)), Lambda MicroVMs need an image built from the bundled server ([`src/providers/lambda.ts`](../src/providers/lambda.ts), `writeLambdaMicrovmBundle()`), and AgentCore is opt-in: set `AGENTCORE_CODE_INTERPRETER_ID=aws.codeinterpreter.v1` so plain AWS credentials don't route work there by surprise.

DigitalOcean requires a funded Harness Runtime account and a personal access token with config and session permissions. The adapter starts a shell microVM without an agent harness. Its lifetime setting is the provider's idle pause timeout. Call `kill()` to delete the session and stop storage charges.

Google requires an existing Agent Platform instance and a reusable default shell sandbox template in the same project and region. Set `GOOGLE_SANDBOX_ENGINE` to the instance resource name returned by Google (`projects/PROJECT/locations/REGION/reasoningEngines/INSTANCE`) and `GOOGLE_SANDBOX_TEMPLATE` to the template's full resource name. The adapter uses Application Default Credentials or `GOOGLE_SANDBOX_ACCESS_TOKEN` when set. Outbound access follows the template's network policy.

Set the keys for the providers you want. Providers without keys are skipped.

| Provider | Env |
|---|---|
| Agent37 | `AGENT37_API_KEY` |
| Alibaba Cloud Agent Sandbox | `ALIBABA_SANDBOX_API_KEY` |
| Amazon Bedrock AgentCore Code Interpreter | `AGENTCORE_CODE_INTERPRETER_ID` + `AWS_REGION` + `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`, or `AGENTCORE_CODE_INTERPRETER_ID` + `AWS_REGION` + `AWS_PROFILE` |
| AWS Lambda MicroVMs | `AWS_REGION` + `LAMBDA_MICROVM_IMAGE` + `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`, or `AWS_REGION` + `LAMBDA_MICROVM_IMAGE` + `AWS_PROFILE` |
| Azure Container Apps dynamic sessions | `AZURE_SESSIONS_POOL_ENDPOINT` + `AZURE_SESSIONS_TOKEN`, or `AZURE_SESSIONS_POOL_ENDPOINT` + `AZURE_TENANT_ID` + `AZURE_CLIENT_ID` + `AZURE_CLIENT_SECRET` |
| Beam | `BEAM_TOKEN` + `BEAM_WORKSPACE_ID` |
| Blaxel | `BL_API_KEY` + `BL_WORKSPACE` |
| Boat | `BOAT_API_KEY` |
| Cloudflare Sandbox | `CLOUDFLARE_SANDBOX_URL` + `CLOUDFLARE_SANDBOX_TOKEN` |
| CodeSandbox SDK (Together) | `CSB_API_KEY` |
| Daytona | `DAYTONA_API_KEY` |
| Dedalus Machines | `DEDALUS_API_KEY` |
| Deno Sandbox | `DENO_DEPLOY_TOKEN` |
| DigitalOcean Harness Runtime | `DIGITALOCEAN_TOKEN`, or `DIGITALOCEAN_ACCESS_TOKEN` |
| Docker (local) | none: Docker running locally |
| E2B | `E2B_API_KEY` |
| exe.dev | `EXE_TOKEN` |
| Fly.io Sprites | `SPRITES_TOKEN` |
| Freestyle | `FREESTYLE_API_KEY` |
| Google Cloud Agent Platform | `GOOGLE_SANDBOX_ENGINE` + `GOOGLE_SANDBOX_TEMPLATE` |
| HOPX | `HOPX_API_KEY` |
| InstaBox | `INSTABOX_API_KEY` |
| Koyeb Sandboxes | `KOYEB_API_TOKEN` |
| LangSmith Sandboxes | `LANGSMITH_API_KEY` |
| Maritime | `MARITIME_API_KEY` |
| Modal | `MODAL_TOKEN_ID` + `MODAL_TOKEN_SECRET` |
| Morph Cloud | `MORPH_API_KEY` |
| Northflank | `NORTHFLANK_API_TOKEN` + `NORTHFLANK_PROJECT_ID` |
| Novita AI Agent Sandbox | `NOVITA_API_KEY` |
| OpenScale Sandboxes | `OPENSCALE_API_KEY` |
| Phron Sandboxes | `PHRON_API_KEY` |
| Promigence | `PROMIGENCE_API_KEY` |
| Run Cloud | `RUN_CLOUD_API_KEY` |
| Runloop | `RUNLOOP_API_KEY` |
| Sailboxes (Sail Research) | `SAIL_API_KEY` |
| Superserve | `SUPERSERVE_API_KEY` |
| Tensorlake | `TENSORLAKE_API_KEY` |
| Upstash Box | `UPSTASH_BOX_API_KEY` |
| Vercel Sandbox | `VERCEL_OIDC_TOKEN`, or `VERCEL_TOKEN` + `VERCEL_TEAM_ID` + `VERCEL_PROJECT_ID` |

## Library

```ts
const router = new Router();

// Cheapest provider that can do 8 vCPU / 16 GB, falling back on failure
const a = await router.create({ vcpu: 8, memoryGb: 16 }, { strategy: "cheapest" }); // lowest cost for the run, strictly by price; the default also breaks near-ties by speed

// GPU: only GPU-capable providers are tried (Modal today)
const b = await router.create({ gpu: "A10G", image: { modal: "pytorch/pytorch:latest" } });

// Pin providers in order; with fallback off it's the first one named or an error, never another
const c = await router.create({}, { provider: ["e2b", "daytona"], fallback: false });

// Fallback moves on when a provider is down: a timeout, a network error, 429 or 5xx, and a create
// that takes longer than createTimeoutSeconds (default 120; a sandbox that turns up later is
// killed, or left in the ledger for `gc`), and when an account can't pay (402: no balance, plan
// needed). A setup error (400, 401, 403, 404, 422: a bad key, a bad image or request) stops instead,
// so a mistake isn't hidden by a pricier provider. Every failed attempt is on sbx.attempts.
// fallback: "any" falls back on every error. deadlineSeconds (default 240) bounds the whole create.
// Once the router knows a provider's usual start time (3 of its own creates, or your bench file), it
// moves on sooner when a create runs far past it: 5x the usual time, at least 10 s, and never for the
// last provider left or when you set createTimeoutSeconds. new Router({ quickFallback: false }) turns
// that off; { factor, minSeconds } tunes it.
const e = await router.create({}, { fallback: "any", createTimeoutSeconds: 300, deadlineSeconds: 600 });

// Per-provider images: each provider names its templates differently. Once you name any image, only
// the providers you named are used, so this is "the cheapest of E2B and Modal that can start my image"
// and it never falls back to another provider's default image.
const d = await router.create({ image: { e2b: "code-interpreter-v1", modal: "python:3.13-slim" } }, { strategy: "cheapest" });

// Files
await a.writeFile("/tmp/data.csv", "x,y\n1,2\n");
console.log(await a.readText("/tmp/data.csv"));

// Stream output as it happens (the full output is still returned)
await a.exec("npm test", { onStdout: (c) => process.stdout.write(c), onStderr: (c) => process.stderr.write(c) });

// Pause keeps the disk (and memory, where the provider snapshots it); router.get() resumes
const p = await router.create({}, { require: ["pause"] });
await p.pause();

// Ids are portable across processes: "provider:nativeId"
const again = await router.get(a.id);

// For provider-specific features such as snapshots, use the connected provider SDK object.
// On providers driven over plain HTTP, use a.nativeId with the provider API.
if (a.provider === "e2b") console.log((a.native as import("e2b").Sandbox).sandboxId);

// Dry run: who would be tried, in what order, and why anything is skipped
console.table(router.plan({ vcpu: 32 }));

await a.kill();
```

### Moving between sandboxes

`router.move(sandbox)` starts a sandbox on another provider, copies the working folder across and kills the old one. `router.copy(a, b)` copies between two sandboxes you already have. Both work across any two providers, and on the hosted `Client` too.

### Saving work outside the sandbox

A move needs the old sandbox alive. `router.save` puts a sandbox's folder in your own storage, so the work is still there when the sandbox is not, and `router.recover` starts a new sandbox on another provider with that folder in it. `router.keepSaved` saves on an interval while a long job runs.

```ts
import { Router, folderStore } from "@sandboxrouter/sdk";

const router = new Router();
const store = folderStore("./saves");                          // or your own put/get/delete over S3, R2, a database
let sbx = await router.create({ vcpu: 4, memoryGb: 8 });

const keeper = router.keepSaved(sbx, store, { name: "job-42", everySeconds: 300, exclude: ["node_modules"] });
try {
  await sbx.exec("./run-agent.sh", { timeoutSeconds: 3600 });
} catch {
  sbx = await router.recover(store, "job-42");                 // a new sandbox, another provider first
  console.log(sbx.provider, sbx.restored);                     // { name, at, to, bytes, ms }
  await sbx.exec("./run-agent.sh --resume", { timeoutSeconds: 3600 });
} finally {
  await keeper.stop();
}
```

- **What is saved:** files, their modes and symlinks, from `path` or the folder commands run in. Running processes, memory and env vars are not: a recovered job starts its commands again from the files, so write progress to disk as you go.
- **What you lose:** the work since the last save. `everySeconds` is 300 by default and 30 at least; `keeper.saveNow()` saves at a step you choose, and `router.save(sbx, store, opts)` saves once without a keeper.
- **One save per name:** a new save replaces the last one only once it is complete, so a save cut short when the sandbox dies leaves the last good one in place. A file being written at that moment may be saved half-written.
- **Where it goes:** your `SaveStore`. `folderStore(dir)` is a folder on the machine running the router. The store holds the files as they were, not encrypted, so it should be storage you already trust with that work.
- **Where it comes back:** `recover` tries the other providers first and the one the save came from last, at the saved sandbox's size where a provider sells it; `provider` names where to go. `router.restore(sbx, store, name)` puts a save into a sandbox you already have. A saved working folder goes into the new sandbox's own working folder, or back at its saved path when the new image runs commands in `/`; `restored.to` says where. The new sandbox needs whatever the job needs installed: start it from the same image (`spec.image`) where the provider takes one.
- **Limits:** the folder is packed with `tar` and passes through your process's memory, so it suits working folders, not disks. A folder that packs to over 200 MB is refused (`maxBytes`). On a stock image whose working folder is large before you write anything, pass `path` or `exclude`.

### Workspaces (hosted)

On the hosted service, a workspace is a computer with an id that outlives any one sandbox. It sleeps when nothing has used it for `idleSeconds` and wakes on the next call, with its files as you left them; it is charged only while awake.

```ts
const sr = new Client({ baseUrl: "https://api.sandboxrouter.ai", apiKey });
const ws = await sr.workspaces.create({ name: "my desk", idleSeconds: 300 });
await ws.exec("echo hello > note.txt");
await ws.sleep();
const r = await sr.workspaces.get(ws.id).exec("cat note.txt"); // wakes it: r.woke is true
```

Each time it goes to sleep, its folder is saved outside the provider. If that provider cannot wake it later, the next call rebuilds it on another provider from that snapshot and says so in `restored`. `move({ provider })` moves it on request, and `autoMove: "price"` lets it move by itself to a much cheaper provider when it goes idle. Moves and restores carry the folder only (the one commands run in, or `folder`), not system packages or running processes.

```ts
let sbx = await router.create({ vcpu: 2, memoryGb: 4 });
await sbx.exec("git clone https://github.com/me/app && cd app && npm ci");

sbx = await router.move(sbx);                                  // the next provider in the usual order
sbx = await router.move(sbx, { provider: "e2b", path: "/workspace", exclude: ["node_modules"] });
sbx = await router.move(sbx, { encrypt: true, exclude: [".credentials"] });  // nothing in between can read it
console.log(sbx.provider, sbx.moved);                          // { from, to, bytes, encrypted, ms }

await router.copy(sbx, other, { path: "/data", to: "/mnt/data" });
```

- **What moves:** files, their modes and symlinks. Running processes, memory and env vars don't: start your commands again on the new sandbox.
- **Which folder:** `path`, or without one the folder commands run in on the old sandbox, into the folder commands run in on the new one (home folders differ: `/home/user` on E2B, `/home/daytona` on Daytona). Copied whole like that, the new sandbox keeps its own `.bashrc` and `.profile`.
- **Size:** the new sandbox gets the old one's size where another provider sells it, else the default size. Pass `spec` to choose.
- **If it fails:** the new sandbox is killed and the old one is left running, untouched. `keep: true` leaves the old one running after a move that worked.
- **Encrypted in between:** `encrypt: true` encrypts the folder inside the old sandbox so that only the new one can open it: the new sandbox makes a key pair and keeps the private key, the old one encrypts the archive (AES-256) with a one-time key sealed to that public key, and the new one checks the archive's SHA-256 before unpacking. Your process, and the hosted API when you use it, relay bytes they can't read. Both sandboxes need `openssl`. It doesn't hide files from the two providers running the sandboxes, or from whoever can run commands in them, so keep credentials out with `exclude` and put them into the new sandbox yourself.
- **Limits:** the folder is packed with `tar` and sent through your process in 4 MB pieces, so both sandboxes need `tar` and `split`, and it suits working folders, not disks. A folder that packs to over 1 GB is refused before anything is sent (`maxBytes`).

### Sizes and prices

With no size, any provider can take the sandbox at the size it starts by default: 2 vCPU / 4 GB on most, but a fixed, smaller image on some (Daytona 1 vCPU / 1 GB, E2B 2 vCPU / 0.5 GB, OpenScale 2 vCPU / 1 GB). Set `vcpu` or `memoryGb` and only providers that can give that size are tried (those three need a custom `image` built at the size). Each candidate and each sandbox says what it gets:

| Field | On | Meaning |
|---|---|---|
| `size` | `Candidate`, `RoutedSandbox`, HTTP create | `{ vcpu, memoryGb }`: the fixed image size, or what you asked for. Some providers round up |
| `listHourlyUsd` | same | the provider's published price for that size |
| `estimatedHourlyUsd` | same | what it's expected to cost: list price times what the provider really billed against list, where we measured that (`billedVsList`, from `BILLED_VS_LIST`). This is what the default route ranks by, and what a service reselling sandboxes should charge from |
| `perSandboxUsd` | `Candidate` | a fixed charge per sandbox on top of running time, where the provider has one (Sail's free plan: $0.01) |

Some providers also round: Agent37 and CodeSandbox bill whole minutes (at least one), Vercel at least a minute, Azure whole hours. `billingRules(provider)` returns `{ minSeconds, incrementSeconds, perSandboxUsd }`, and `billedUsd(provider, hourlyUsd, seconds)` what one sandbox that ran that long costs. A service reselling sandboxes should charge from those, or it pays the difference on short sandboxes.

A handle from `router.get(id)` has these only if this machine's ledger recorded the create.

### Routing

`strategy` orders the providers you have keys for:

- `balanced` (default): cheapest for the run: `estimatedHourlyUsd` over `expectedSeconds` if you give it (else `timeoutMinutes`, default 30), rounded up to the provider's minimum charge and billing increment, plus any `perSandboxUsd`. So `expectedSeconds: 10` favors providers that bill by the second over ones that charge a full minute; providers within 10% of each other go fastest first, by this router's own recent create times (after 3), else your `bench` file. Providers whose last real-account check failed (`FAILING`) go last, still as fallback.
- `cheapest`: lowest cost for the run, priced as in `balanced` (minimum charge, billing increment, per-sandbox charge), strictly by price: no speed tie-break, and providers whose last check failed aren't moved last.
- `fastest`: lowest create time, then cheapest.
- `verified`: providers that passed the real-account check (`VERIFIED`) first, then the rest, each cheapest first.

`cpuUtilization` (0 to 1, default 1) says how busy the CPU will be. Providers that bill CPU only while it's busy (`billing: "active-cpu"`: Vercel, Cloudflare, Tensorlake, AgentCore, Sail, Sprites, Deno, Upstash) are priced at that share of their CPU plus their full memory, so `{ cpuUtilization: 0.1 }`, about what an agent waiting on model calls uses, makes them much cheaper than their full-CPU list price. Tensorlake never goes below its 20% CPU floor (`cpuFloor`), and Vercel's one-minute minimum covers memory only (`minimumCovers: "memory"`). Modal (`active-cpu-memory`) bills the greater of request and use for each resource separately. The adapter reserves the CPU share you specify (minimum 0.125 physical core) and the full requested memory. Without a hint it reserves all requested CPU. Providers that bill allocated capacity are unaffected. Candidates carry the CPU part as `cpuHourlyUsd`.

`maxHourlyUsd` caps the price: a provider is skipped (`skip: "over your price cap: …"`) when this run would cost more per hour there, priced the same way as ranking, so a provider that bills a full minute is over a cap that its hourly price alone would pass when `expectedSeconds` is short. When the cap leaves nothing, the error names the cheapest provider and its price for the run.

```ts
await router.create({ vcpu: 2, memoryGb: 4, expectedSeconds: 10 }, { maxHourlyUsd: 0.03 });
```

`router.quote(spec, route)` says where a create would land and what the run would cost, without starting anything: `{ provider, size, hourlyUsd, listHourlyUsd, runSeconds, runHourlyUsd, estimatedUsd, minimumSeconds?, billedInSecondsOf?, perSandboxUsd?, candidates }`. `sandboxrouter quote --expect 10` prints it.

`new Router({ requireVerified: true })` uses only providers that passed the check: for a service that runs sandboxes on its own accounts. Such a service should also pass `accountErrors: "fallback"`, so a provider's 401 or 403 (a revoked key, a frozen workspace, a creation cap) moves the work to the next provider instead of failing the request; by default those stop, since with your own keys they are a key to fix. `verified`, `failing` and `billedVsList` replace the shipped lists.

### Errors

`create`, `plan` and `get` throw a `RouterError` with a `code`, and `attempts` listing every provider tried and why each failed (`status` is the provider's HTTP status, where it gave one). The HTTP API returns `{ error, code, attempts }` with the matching status:

| `code` | HTTP | When | What to do |
|---|---|---|---|
| `bad_request` | 400 | an invalid spec, route option or id (sizes and times must be positive numbers; unknown fields are refused) | fix the request |
| `unsupported` | 400 | the provider can't do this, e.g. pause | create with `require: [...]` |
| `no_provider` | 422 | no provider you have keys for can take it; the message says why for each | add a key, change the size, or `plan()` to see |
| `setup` | 502 | a provider refused the key, image or request (400/401/403/404/422 from it) | fix the key or image; `fallback: "any"` moves on instead |
| `all_failed` | 503 | every provider tried was down, busy or out of credit | retry later |
| `timeout` | 504 | the create ran out of `deadlineSeconds` | retry, or raise it |

A command that outlives its `timeoutSeconds` rejects with `ProviderError("<provider>: command timed out after Ns")`, HTTP 504.

## Computers (desktops and phones)

For computer-use agents: a machine with a screen that your model drives with clicks and keys. `router.computer({ os }, route)` starts one on the cheapest provider for that OS among those you have keys for, ties alphabetical, with the same fallback rules as a sandbox: on to the next provider when one is down, slow or can't bill, a stop on a setup error, `createTimeoutSeconds` (default 120) and `deadlineSeconds` (default 240), and every attempt on `pc.attempts`. Actions use the Anthropic computer-use shape on every provider.

Computers go in the same ledger as sandboxes. They have no lifetime of their own (the same `externalUserId` gets the same desktop back), so `sandboxrouter ls` shows them and `gc --all` deletes them, but plain `gc` leaves them. `pc.delete()` (or `pc.kill()`, or `await using`) removes one and everything on it.

| Provider | Linux | Windows | Android | iOS | Default size | Live view |
|---|---|---|---|---|---|---|
| AWS WorkSpaces (agent access) | $0.138 | $0.150 | | | 2 vCPU · 4 GB | watch only |
| Daytona | $0.067 | | | | 1 vCPU · 1 GB | watch/control link |
| E2B Desktop | $0.533 | | | | 8 vCPU · 8 GB | watch/control link |
| Limrun | | | $3.00 | $6.00 | phone emulator / iPhone simulator | interactive link |
| Maritime | $0.120 | $0.180 | $0.150 | | 2 vCPU · 4 GB | view-only and takeover links |
| Mobilerun | | | $1.80 | | cloud phone | embedded player |
| Orgo | $0.055 | plan | | | 2 vCPU · 8 GB | VNC (full control) |

Per hour while awake, from each provider's pricing page (sources in [`src/computers.ts`](../src/computers.ts)). Sizes differ, so compare price and size together. Only Maritime and AWS enforce view-only on the server; on the others a "watch" link can be turned into control, so treat it like a password. Mobilerun and AWS have no shell; Limrun's iOS has no shell. AWS needs a fleet and stack you provision once (steps at the top of [`src/providers/workspaces.ts`](../src/providers/workspaces.ts)).

```ts
const desk = await router.computer({ os: "linux", externalUserId: "user_42" }); // same id, same desktop
const shot = await desk.act({ action: "screenshot" });            // { frameId, width, height, imageB64 }
await desk.act({ action: "left_click", coordinate: [412, 230] });
await desk.actBatch([{ action: "type", text: "hello" }, { action: "key", text: "Return" }]);
await desk.exec("ls /data", { timeoutSeconds: 20 });

// Hit a login or CAPTCHA? Hand the desktop to a person, then carry on.
const { url } = await desk.viewer("control", { reason: "Please sign in" });
```

```bash
npx @sandboxrouter/sdk desktop --os linux --user user_42 --control   # prints a takeover link
npx @sandboxrouter/sdk screenshot <provider>:<id> --out screen.png
```

## CLI

```bash
npx @sandboxrouter/sdk providers                    # price table + which keys are set
npx @sandboxrouter/sdk route --gpu T4               # dry run
npx @sandboxrouter/sdk run "uname -a && nproc"      # start, run, print, kill
npx @sandboxrouter/sdk run "pytest -q" --provider e2b,daytona --keep
npx @sandboxrouter/sdk bench --runs 5               # cold start + exec latency table
npx @sandboxrouter/sdk bench --share --label "us-east-1"   # also write a report for results/
npx @sandboxrouter/sdk bench --task                 # also time and price a fixed job in each sandbox
npx @sandboxrouter/sdk bench --task --long --parallel 4   # the job 40 times in a row, 4 providers at once
npx @sandboxrouter/sdk leaderboard results --out leaderboard.html
npx @sandboxrouter/sdk serve --port 8787            # HTTP API
npx @sandboxrouter/sdk terminal                     # a live terminal in a new sandbox (or: terminal <provider:id>)
npx @sandboxrouter/sdk ls                           # sandboxes started here that were never killed
npx @sandboxrouter/sdk gc                           # kill the ones past their lifetime (--all: every one)
```

### Cleaning up leaks

If a script crashes before `kill()`, its sandbox keeps billing. Every router keeps a ledger of the sandboxes it starts in `~/.sandboxrouter/sandboxes.jsonl` (set `SANDBOXROUTER_HOME` to move it, `SANDBOXROUTER_LEDGER=off` or `new Router({ ledger: false })` to turn it off), and `kill()` closes the entry.

```bash
sandboxrouter ls                    # id, age, lifetime left, cost so far
sandboxrouter gc --dry-run          # what would be killed
sandboxrouter gc                    # kill sandboxes past their requested lifetime
sandboxrouter gc --all              # kill every open one (end of a CI job)
sandboxrouter gc --older-than 60    # kill those up for an hour or more
```

A sandbox the provider already stopped is just dropped from the ledger. `sandboxrouter run` kills its sandbox on Ctrl-C. The ledger only knows sandboxes started on this machine (or wherever `SANDBOXROUTER_HOME` points), so run `gc --all` at the end of CI jobs. Every adapter hands `timeoutMinutes` to the provider, which stops, deletes or pauses the sandbox when it runs out (the table under "How each adapter maps the spec" says which), except Fly.io Sprites, which has none (an idle sprite stops billing CPU but keeps its storage), and exe.dev, where the VM powers itself off when the lifetime runs out (best effort; a stopped VM bills disk until it's deleted).

### Bench

`bench` starts real sandboxes on every configured provider, measures time to a usable sandbox and the round trip of `echo ok`, kills them, and prints a markdown leaderboard. Results are saved to `~/.sandboxrouter/bench.json`, which is what `strategy: "fastest"` routes on. Latency is measured from wherever you run it, so network distance counts.

`burst --n 100 [--job python|agent]` asks each provider for N sandboxes at once and reports how many started, time to interactive at p50/p95/p99 counted from the burst's start, how long until all finished and what they cost; `--job python` runs a Python step in each (RL rollouts), `--job agent` the agent loop (parallel agents). `agentbench [--runs 5] [--model gemini-3.5-flash]` has a real model (`GEMINI_API_KEY`, kept on your machine) do the same task in a sandbox on each provider with one shell tool, and reports how often it was done right, session time, time waiting on the model and the sandbox's cost. `bench --task --job repo` installs and typechecks a real TypeScript project. All three take `--share`, `--label`, `--by` and `--submit`.

`bench --submit` runs the benchmark and opens a pull request with the report through the GitHub CLI (`gh`), forking the repo if needed; it implies `--share`. Shared reports leave out providers whose every run failed on your own account (a setup error, payment, a limit), and nothing is written when several providers fail on the network at once.

`bench --task` also runs the same fixed job in every sandbox, to compare what work costs rather than what an hour costs: hash 512 MB of zeros on one core, then 256 MB on each of two cores at once, then write and flush 256 MB to disk (`src/task.ts`). It uses only `head`, `sha256sum` and `dd`, which every Linux image has. Each step is timed from your machine minus the sandbox's round trip for an empty command, so network distance mostly drops out. The job is priced as the provider would bill it: the start plus the task, rounded up to its minimum charge and billing step, plus any per-sandbox fee. What it measures is CPU and disk speed for this job; it doesn't cover networking, package installs or GPUs. `--long` runs each step 40 times in a row (minutes instead of seconds), which shows whether a provider keeps its speed under steady load and how prices compare once minimum charges stop mattering. Reports made with `--share` record the task version (`task: "v1"`, or `"v1-long"`); changing the job bumps the version, and older reports stop counting. Each step also reads the sandbox's own CPU counters (`/proc/stat`) before and after, so the report records the CPU time the job really used (`medianTaskCpuMs`); providers that bill active CPU are priced by that, plus their memory for the whole run. `--job python` runs a pure-Python script instead (200,000 records through JSON, a regex and a sort, like a code-interpreter call; providers without `python3` fail it), and `--job download` downloads the 53 MB Node.js release from nodejs.org's CDN (curl, else wget, else python3). `--parallel N` benches N providers at once, which matters for the long job.

`--share` writes a JSON report (timings, your label, Node version and platform; never keys, env or error text), and `--by` adds your GitHub username so the website can credit you. Open a PR adding it to [`results/`](../results/); CI checks every result file for keys, addresses and impossible numbers (`npm run results:check`), see [Sending results](../CONTRIBUTING.md#sending-results). `sandboxrouter leaderboard` builds one static HTML page from every report there, taking the median of each submission's medians so one submitter can't dominate. Host the page anywhere static files go.

### Compare your own workload

`sandboxrouter compare "<cmd>" [--setup "<cmd>"] [--runs 3] [--provider a,b] [--seconds 600] [--json]` runs your own command in a new sandbox on each provider, a few times, after an optional setup command (installs, a clone). It reports how many runs worked, the median start, setup and command time, and the estimated cost of one run: the sandbox's whole life priced by that provider's billing rules, with every core busy. Times are measured; costs are estimates, marked where the provider's real bill has been measured. Failures aren't dropped: a provider where the sandbox didn't start, the setup failed or the command failed is listed with the count of each and the first error, which also shows which providers your environment works on. `compare({ providers, command, setup, runs })` does the same in code.

### Cooldowns

The router remembers trouble between creates. A provider that refuses for a limit (a 429, a quota, a concurrency cap) goes to the back of the line for 30 seconds, and one that fails 3 creates within a minute goes to the back for 60, so one provider's outage or rate limit doesn't slow every request. It's still tried when nothing else can take the sandbox, and one success clears it. `router.troubled()` lists the providers cooling and why; `plan()` entries carry `cooling`. Tune with `new Router({ cooldown: { limitSeconds, failures, windowSeconds, downSeconds } })`, or turn it off with `cooldown: false`.

`burst --spread --n 1000` measures this at scale: N sandboxes at once over all the providers you name, dealt in proportion to each one's capacity measured in the published bursts (`--even` for equal shares), with a provider that hits a limit handing its share to the next one with room.

### Which provider for a job

`recommend [--job short|long|python|download|agent|repo|assistant|start] [--count N] [--priority value|cost|speed] [--reuse] [--provider a,b] [--json]` ranks providers for a job from the published benchmarks, which ship in the package (`PUBLISHED`, generated from `results/` by `scripts/site-data.ts`). Costs and times are per successful run: each is divided by the provider's success rate. With `--count` of 10 or more, start times come from the burst of the largest measured size not above it; providers not measured at that size are listed after the ones that were. `recommend(PUBLISHED, options)` does the same in code, and the router uses the published start times for the speed tie-break and `strategy: "fastest"` when neither it nor your bench file has timed a provider (`new Router({ published: false })` turns that off).

The website serves the same data to agents: `/benchmarks.json`, `/llms.txt`, Markdown for any page (`Accept: text/markdown`, or a `.md` path), and a public MCP server at `https://www.sandboxrouter.ai/mcp` (Streamable HTTP, no auth) with `recommend_provider`, `get_benchmarks`, `get_provider` and `list_providers`. They all rank with the same `src/recommend.ts` (the site carries a generated copy).

### Real cost

Prices in the catalog are list prices. `cost` checks them against real bills: it starts one sandbox per provider at a known size, records the size the sandbox really has (`nproc` and `MemTotal`), keeps every core busy for a fixed time (some providers bill active CPU only), kills it, and predicts the cost from list price × wall time. `cost settle` then reads what the provider charged for that sandbox, from Daytona's usage analytics, Blaxel's metrics API, Maritime's metered usage and Sail's spend API. E2B and OpenScale have no billing API, so their bill is read from the dashboard. Bills post late on some providers (Daytona can take up to 48 h), so rerun `settle` until every row has one.

```bash
sandboxrouter cost run --minutes 10           # every configured cloud provider, 2 vCPU / 4 GB
sandboxrouter cost settle results/cost/cost-2026-11-06-16-58.json
```

### Compatibility

`check` runs the same 14 steps against a real account: create; stdout, stderr and exit code; env and cwd; UTF-8 output; live streaming; a binary file round-trip; a 1 MB file; reading a missing file is an error; files written by `writeFile` are visible to commands and the other way round; a command timeout rejects with the contract's error; the timed-out command was really stopped; pause and resume; kill; and the killed sandbox is really gone.

```bash
sandboxrouter check --provider koyeb    # one provider
sandboxrouter check --all --save        # every configured provider; writes results/conformance/<id>.json
```

It prints one line per step and exits 1 if any fails. `checkProvider(router, id)` does the same from code. Saved runs make this table (`node --import tsx scripts/readme-tables.ts --write`), and a nightly workflow re-runs it with the repo's provider keys, committing only when a result changes (so the date is when the current result was first seen). Every adapter also has mock-API tests in `npm test`; this table is only real runs.

| Provider | Real-account check (14 steps) | Result since |
|---|---|---|
| Phron Sandboxes | not run yet | |
| Agent37 | 14/14 passed; note: output arrived only at the end (no live streaming) | 2026-11-13, v0.7.0 |
| OpenScale Sandboxes | 14/14 passed | 2026-11-13, v0.7.0 |
| Boat | 14/14 passed | 2026-11-14, v0.8.1 |
| Maritime | 14/14 passed | 2026-11-13, v0.7.0 |
| Run Cloud | not run yet | |
| Sailboxes (Sail Research) | 14/14 passed | 2026-11-14, v0.8.0 |
| Northflank | 13/13 passed; n/a: pause and resume | 2026-11-18, v0.14.0 |
| Morph Cloud | 14/14 passed | 2026-11-18, v0.14.0 |
| exe.dev | not run yet | |
| Novita AI Agent Sandbox | 14/14 passed | 2026-11-13, v0.7.0 |
| DigitalOcean Harness Runtime | not run yet | |
| Freestyle | 14/14 passed; note: output arrived only at the end (no live streaming) | 2026-11-13, v0.7.0 |
| Beam | 13/13 passed; n/a: pause and resume | 2026-11-18, v0.14.0 |
| CodeSandbox SDK (Together) | not run yet | |
| Fly.io Sprites | 13/13 passed; n/a: pause and resume | 2026-11-13, v0.7.0 |
| Blaxel | 13/13 passed; n/a: pause and resume | 2026-11-13, v0.7.0 |
| Daytona | 14/14 passed | 2026-11-13, v0.7.0 |
| E2B | 14/14 passed | 2026-11-13, v0.7.0 |
| HOPX | not run yet | |
| Promigence | 14/14 passed | 2026-12-22, v0.22.1 |
| Superserve | 14/14 passed | 2026-11-13, v0.7.0 |
| Tensorlake | 14/14 passed | 2026-11-14, v0.8.0 |
| Upstash Box | not run yet | |
| Cloudflare Sandbox | 13/13 passed; n/a: pause and resume | 2026-11-13, v0.7.0 |
| Amazon Bedrock AgentCore Code Interpreter | 13/13 passed; n/a: pause and resume; note: output arrived only at the end (no live streaming) | 2026-11-13, v0.7.0 |
| Modal | 13/13 passed; n/a: pause and resume | 2026-11-13, v0.7.0 |
| AWS Lambda MicroVMs | 14/14 passed | 2026-11-13, v0.7.0 |
| Deno Sandbox | not run yet | |
| Runloop | not run yet | |
| Vercel Sandbox | 13/13 passed; n/a: pause and resume | 2026-11-13, v0.7.0 |
| InstaBox | not run yet | |
| Koyeb Sandboxes | not run yet | |
| Dedalus Machines | not run yet | |
| LangSmith Sandboxes | not run yet | |
| Azure Container Apps dynamic sessions | not run yet | |
| Alibaba Cloud Agent Sandbox | not run yet | |
| Google Cloud Agent Platform | 14/14 passed; note: output arrived only at the end (no live streaming) | 2026-11-18, v0.14.0 |
| Docker (local) | 14/14 passed | 2026-11-13, v0.7.0 |

## Preview URLs and background commands

`ports` declares the HTTP ports your application will listen on. Declaring any port requires the `ports` capability, which you can also select explicitly. Add `background` when you need a process handle as well as a preview URL. Vercel, Modal and Docker require the declaration at creation. Providers with dynamic previews can resolve or open a port on demand.

```ts
const sbx = await router.create({ ports: [3000], timeoutMinutes: 10 }, { require: ["ports", "background"] });
const server = await sbx.start("exec python3 -m http.server 3000 --bind 0.0.0.0", { cwd: "/tmp" });
const preview = await sbx.url(3000);
console.log(preview);
```

`start` returns when the provider accepts the command. Wait for your service to listen before sharing the link. Preview visibility and expiry depend on the provider. E2B inherits the project's ingress policy. If the sandbox requires authenticated traffic, `url` reports that a browser link is unavailable. Create the sandbox with `publicPorts: true` to open that one sandbox's URLs whatever the project's default (checked on 2026-12-05 on a project that requires the token: the plain URL answered 403, and 200 from a sandbox created with `publicPorts: true`). Deno opens a public URL when you call `url`. A signed link can grant access to the service. Docker publishes its previews on the Docker host's loopback address.

Call `await server.kill()` to stop the command and keep using the sandbox. Launch the server binary with `exec` so the handle tracks it. Providers can signal only the tracked process when a command spawns children. Call `await sbx.kill()` to release the sandbox and all its processes.

### Commands you write to: `spawn`

`exec` runs a command to its end, and `start` hands a server to the provider. `spawn` is for a command you stay in touch with, such as an agent CLI that reads its tasks from standard input: its output arrives while it runs, you can write to it, and you can stop it and keep the sandbox.

```ts
const cmd = await sbx.spawn("python agent.py", {
  stdin: true,
  cwd: "/workspace",
  env: { MODE: "batch" },
  onStdout: (text) => process.stdout.write(text),
});
await cmd.write("first task\n");
await cmd.write("second task\n");
await cmd.end();                          // the command reads end-of-file
const { exitCode, stdout, stderr } = await cmd.wait();

const again = await sbx.attach(cmd.id);   // follow it again: output replays from the start
await cmd.kill();                         // SIGTERM, then SIGKILL two seconds later; the sandbox keeps running
cmd.detach();                             // or: stop reading and leave it running
```

- **Every provider:** it uses only `exec` and `writeFile`, so it needs no provider feature. The command runs detached in the sandbox with its output going to files, its input coming from a named pipe, and your process reading the files on an interval. A small supervisor runs beside the command in the sandbox: it alone holds the input open and signals the command, so nothing depends on a later call seeing the command's processes.
- **What the sandbox needs:** `sh` and `cat`, `date`, `head`, `mkdir`, `mv`, `rm`, `sleep`, `tail`, `tr` and `wc`, which every coreutils and busybox image has. Output is carried with `base64`, or with `openssl`, `xxd` or `od` when the image has no `base64`. Input uses `mkfifo`, or a plain file when the image or its disk has no named pipes. `spawn` checks this first, in one call, and rejects (`unsupported`) naming what is missing.
- **Output comes in pieces,** about every `pollMs` (500 ms by default), not byte by byte. `wait()` returns all of it. If `onStdout` or `onStderr` throws, `wait()` rejects with what it threw and reading stops.
- **Input** needs `stdin: true`; without it the command reads from `/dev/null`. Writes arrive in the order you made them. Strings and bytes both work. After `end()` a write is refused.
- **`kill`** reaches what the command started where the image has `setsid` (the command gets its own process group); without it, the command and its direct children.
- **`attach(id)`** follows a command from any process that can reach the sandbox. Pass `keep: true` to `spawn` to be able to attach after the command has ended; otherwise its files (`/tmp/sr-run-<id>`) are removed once `wait()` has the result. Removing that folder yourself stops the command.
- **A connection that fails** does not end `wait()`. Failed reads are retried with a growing pause (up to 5 s), and no output is lost or repeated. After `lostAfterMs` without one good read (60 000 by default) `wait()` rejects (`all_failed`) saying the connection was lost. The command is not stopped: `attach(id)` follows it again.
- **Reading stops** when `wait()` settles, when you call `cmd.detach()` (the command keeps running, `wait()` rejects, and `kill()` still works), when you call `sbx.kill()` (`wait()` rejects), and when the provider answers twice in a row that the sandbox does not exist. A command started without `keep` and then detached leaves its files in the sandbox until someone attaches and waits. A handle you neither wait on nor gave a callback does not keep your process alive.
- **If the command's process disappears** without an exit code, `wait()` rejects (`unsupported`) and does not hang: a provider stopped what the call left running. This is judged by a heartbeat the supervisor writes every second, compared against the sandbox's own clock, so it takes about 13 s to be reported. If the script that records the exit code is stopped from outside, the supervisor stops the command too.
- **No process is left behind** when the command ends, is killed, or its folder is removed: the supervisor ends with it.

Checked live on Agent37, Cloudflare, Daytona, E2B, Freestyle, Maritime, Modal, Novita, OpenScale, Sail, Tensorlake and Vercel.

### A live terminal: `terminal`

`spawn` gives a command pipes. `terminal` gives a person a terminal: a real pseudo-terminal (pty) in the sandbox with the user's shell on it, as if sitting at that computer. Prompts, colours, Ctrl-C, full-screen programs such as `vim` and `top`, and window resizes all work.

```ts
const term = await sbx.terminal({
  cols: 120,
  rows: 30,
  onData: (bytes) => process.stdout.write(bytes),   // raw terminal output, escape sequences included
});
await term.write("ls -la\n");
await term.write("\x03");                 // Ctrl-C. "\x04" is Ctrl-D
await term.resize(100, 40);               // the program is told (SIGWINCH), as when a window is resized
const { exitCode } = await term.wait();   // when the shell exits

term.detach();                            // or: stop reading and leave it open
const back = await sbx.attachTerminal(term.id, { onData });   // recent output first, then live
await back.kill();                        // close it and stop what runs in it; the sandbox keeps running
```

Options: `cmd` (a shell command to run in the terminal; default the user's own shell: the one the account is set up with, then `$SHELL`, then `bash`, then `sh`), `cols` and `rows` (default 80 x 24), `cwd`, `env` (`TERM` is `xterm-256color` unless you set it), `onData`, `pollMs`, `native`, `lostAfterMs` and `keep`. The shell is started as an interactive shell, not a login shell, so the image's environment is kept; pass `cmd: "bash -l"` for a login shell.

- **Output is bytes, exactly as the terminal printed them,** in order: `onData` gets a `Uint8Array`. A character can be split across two calls, so hand the bytes to a terminal emulator (xterm.js takes them as they are) or decode with a streaming `TextDecoder`. Nothing is added, dropped or re-encoded.
- **Input is bytes too.** `write` takes a string or bytes and they reach the pty unchanged: control characters, escape sequences (arrow keys, function keys), UTF-8. Writes arrive in the order made. Keys typed while a call is on its way are sent together in the next one.
- **Every provider:** it is built on `spawn`'s launcher, so it needs only `exec` and `writeFile`. A small program in the sandbox holds the pty, writes what the terminal prints to a file and passes on what is typed from a named pipe. `resize` changes the pty's size (TIOCSWINSZ), which sends the program SIGWINCH.
- **What the sandbox needs,** beyond what `spawn` needs: one way to open a pty. Looked for in this order, in one call, when the terminal is opened: `python3` (standard library only), `script` (util-linux, busybox or BSD), `socat`, or `perl` with `IO::Pty`. `term.pty` says which one holds the terminal. With none of them the call rejects (`unsupported`) and names them. A bare Alpine image is such an image (checked 2026-12-04 with `alpine:3.20`: its busybox has no `script`), so add one of those tools to an image like it.
- **Without Python,** `script`, `socat` and Perl hold the pty just as well, with two differences. `resize` needs `stty` in the image. And programs in the terminal are started through `perl`, GNU `env` (coreutils 8.31 or later) or `node`, whichever the image has, so that Ctrl-C stops them; an image with `script` and none of those three gets a terminal where Ctrl-C does not interrupt a running program, and the terminal says so in its first line.
- **Two ways the bytes travel,** chosen for you; `term.path` says which.
  - `"exec"`, on every provider: your process reads the output file with calls that wait in the sandbox until there is something to read (three seconds at most, looking every `pollMs`, 50 ms by default, for the first second and five times a second after). So output arrives about one round trip to the provider after it is printed, and an idle terminal costs one call every three seconds. Where a provider runs one call at a time, reads do not wait in the sandbox: they are made every `pollMs` while the terminal is in use, every 250 ms after two quiet seconds, and once a second after ten.
  - `"native"`, where the provider has a terminal or streaming API of its own: the same bytes travel over that live connection, in both directions, with no call per key. It is only a faster road for the same terminal, so everything else is identical: `attachTerminal`, replay, `kill`, the exit code. It is tried when the terminal is opened and takes over once the provider's connection is up (`exec` carries the bytes until then); if it cannot be set up, or drops later, `exec` goes on from the same byte, with nothing lost or repeated. It needs Python 3 in the sandbox. `native: false` turns it off.
- **How fast it feels.** Measured 2026-12-04 from a laptop in Europe, as the time from writing one key to its echo arriving (median of 8 keys): 46 to 263 ms on the native path and 123 to 514 ms on `exec`, per provider in the table below. It varies from run to run: the same check gave 206, 227 and 813 ms on one provider. On `exec` that is about one round trip to the provider's API plus up to 50 ms, so it follows how far you are from the provider. At 300 ms and more, what you type visibly trails the keys.
- **`kill`** stops everything on the pty: the shell, what runs in it and its background jobs (SIGHUP and SIGTERM, then SIGKILL up to a second later). `wait()` then resolves with a nonzero exit code.
- **`attachTerminal(id)`** follows a terminal from any process that can reach the sandbox. It first replays the last `replayBytes` of output (65 536 by default), then continues live. That is the raw tail of the output, not a redrawn screen: a full-screen program redraws itself on the next key or resize. Pass `keep: true` to be able to attach after the terminal has ended; otherwise its files are removed once `wait()` has the result.
- **Limits.** Everything the terminal prints is kept in a file in the sandbox (`/tmp/sr-run-<id>/out`) until the terminal ends, which is what replay reads; a terminal left open for days under a program that prints without pause fills the disk. Lost connections, `detach()`, `sbx.kill()` and a terminal whose process disappears behave as for `spawn`.

Checked on real accounts on 2026-12-04, each provider's default image, with one script: the terminal is a tty of the size asked for; `resize` changes it and the program gets SIGWINCH; UTF-8 and colour codes arrive byte for byte; Ctrl-C interrupts a `sleep`; a full-screen program (alternate screen, single keys without Enter, cursor moves, a redraw on resize) and `top` where the image has it; the shell's exit code; `kill` with no process left; `detach` and `attachTerminal` with replay. Providers not in the table were not checked.

| Provider | Path | Provider API used | Held by | Result | Key to echo, median |
|---|---|---|---|---|---|
| Daytona | native | `process.createPty` | python3 | pass | 46 ms (197 ms on `exec`) |
| Tensorlake | native | `createPty` | python3 | pass | 104 ms (177 ms on `exec`) |
| Modal | native | `exec` with binary streams | python3 | pass (no `top` in the image) | 109 ms (242 ms on `exec`) |
| Novita | native | `sandbox.pty` | python3 | pass | 171 ms (198 ms on `exec`) |
| E2B | native | `sandbox.pty` | python3 | pass | 216 ms (318 ms on `exec`) |
| OpenScale | native | `sandbox.pty` (the `e2b` SDK) | python3 | pass | 263 ms (421 ms on `exec`) |
| Cloudflare | exec | | python3 | pass (no `top` in the image) | 123 ms |
| Maritime | exec | | python3 | pass | 206 ms (227 ms and 813 ms in two other runs) |
| Vercel | exec | | python3 | pass | 300 ms |
| Freestyle | exec | | python3 | pass | 303 ms |
| Sail | exec | | python3 | pass | 425 ms (682 ms in an earlier run) |
| Agent37 | exec | | python3 | pass | 514 ms (681 ms in an earlier run) |

The other ways to hold the pty were checked the same day in one Debian 13 sandbox (on Modal) by hiding tools from `PATH`: `script` (util-linux 2.41) with Perl, `script` with GNU `env`, `socat`, and Perl's `IO::Pty` all passed tty, size, resize, Ctrl-C, exit code and kill. `script` with none of Perl, GNU `env` and Node passed all but Ctrl-C, as described above. Daytona and Maritime were run once more on 2026-12-05 with the final code, and passed.

From a shell, `sandboxrouter terminal` joins your own terminal to one in a sandbox: keys go in as typed, a window resize is passed on, and your terminal is put back as it was at the end.

```bash
npx @sandboxrouter/sdk terminal                       # a new sandbox, killed when you leave (--keep leaves it)
npx @sandboxrouter/sdk terminal e2b:abc123            # in a sandbox you already have
npx @sandboxrouter/sdk terminal e2b:abc123 --cmd htop
npx @sandboxrouter/sdk terminal e2b:abc123 --attach 1f7a249182b6   # come back to a terminal you let go of with Ctrl-]
```

### Private preview links: `previewUrl`

`sbx.url(port)` is the provider's plain URL: no lock of ours and no expiry. `sbx.previewUrl(port)` gives a link that only its holder can open and that stops working.

```ts
const sbx = await router.create({ ports: [3001], timeoutMinutes: 30 }, { require: ["ports"] });
(await sbx.spawn("exec python3 -m http.server 3000 --bind 127.0.0.1", { cwd: "/tmp/site" })).detach();

const link = await sbx.previewUrl(3000, { expiresInSeconds: 900 });
console.log(link.url);        // hand this to one person; it carries the token
console.log(link.expiresAt, link.via, link.warnings);
await link.revoke();          // stop it now
```

It returns `{ url, expiresAt, via, port, token?, gatePort?, runtime?, warnings, revoke() }`. `expiresInSeconds` is 3600 by default and 7 days at most. Two ways, chosen for you:

- **`via: "native"`:** the provider issues the link and enforces it. Used on Daytona (a signed preview URL, expired early with `revoke()`) and Blaxel (a private preview with its own token, deleted by `revoke()`).
- **`via: "gate"`:** on any other provider with port URLs, a small reverse proxy is started inside the sandbox (with `spawn`, detached) on a second port. It forwards to `127.0.0.1:<port>` only for requests that carry the link's token, and answers 410 to everything after the expiry. The first visit with `?sr_token=…` sets a cookie and redirects to the same path without the token, so the page's relative links, assets, fetches and WebSockets work. It needs `node` or `python3` in the image (standard library only, nothing is installed); with neither, `previewUrl` rejects (`unsupported`) saying so.
- **No port URLs** (the provider lacks the `ports` capability): `unsupported`.

`{ private: false }` asks for a link with no token that still stops at the expiry (the gate lets everyone in until then; a native link is signed either way). `{ via: "gate" }` uses the gate where a native link exists. `sbx.revokePreviews()` stops every gate in the sandbox and the native links made through that object.

**What the gate does and does not lock.** The gate guards its own port. It cannot close the provider's own URL for the app's port:

- Bind the app to `127.0.0.1`, not `0.0.0.0`. The gate only ever connects to `127.0.0.1:<port>`.
- Where ports are named at create (Modal, Vercel), name the gate's port and leave the app's port out of `spec.ports`. The app's port then has no URL at all.
- Where every port has a URL and the provider forwards to local ports (seen on Novita, below), the app can be reached around the gate whatever it binds to, by anyone who works out the port's URL from the link. There the token keeps strangers out only as far as the sandbox's host name is secret, and the expiry and `revoke()` do not close the direct URL.
- `previewUrl` checks: it reads where the port is listening from the sandbox's socket table, and asks the provider's plain URL for the port once from your machine (`checkExposure: false` skips that request). `warnings` says what it found. It is one check at the moment the link is made.
- A Blaxel preview does not reach an app bound to `127.0.0.1` (the request times out): bind `0.0.0.0` there. Blaxel keeps the preview private itself, and `warnings` says so when the app is on loopback only.

How the gate is built, since it stands in front of your app:

- **The token** is 256 random bits made on your machine. Only its SHA-256 is given to the sandbox, on the gate's command line: the gate can check a token and cannot produce one. It hashes what a request presents and compares in constant time. Nothing about a request is logged or written.
- **The cookie** is `sr_gate_<gate port>`, `HttpOnly; Secure; SameSite=Lax; Path=/`, with a `Max-Age` of what is left of the link. The redirect that sets it has `Referrer-Policy: no-referrer` and `Cache-Control: no-store`, and only ever goes to a path on the same host.
- **Before the app sees a request** the `sr_token` parameter and the gate's cookie are taken off. `Host`, the path, the rest of the query and other cookies are passed as they came.
- **One request per connection.** The gate reads one request head (32 KB at most, else 431), forwards exactly its `Content-Length` body, and marks both sides `Connection: close`, so a second request never rides on a connection the first one opened. A request body sent chunked is refused with 411. An upgraded connection (WebSocket) is piped both ways until it ends.
- **Responses are passed on as they arrive**, streamed ones included, and nothing is stored. The gate adds no caching headers to the app's responses; its own answers are `no-store`.
- **At the expiry** open connections are cut and every request gets 410. The expiry is counted on the sandbox's clock from when the gate started. Ten minutes later the gate exits. `revoke()` removes the gate's folder (`/tmp/sr-gate-<id>`) and the gate exits within a second.
- **Limits:** a browser that blocks the cookie sees 401 after the redirect, and so does a page shown inside another site's frame (`SameSite=Lax`). A non-browser client can send `?sr_token=` on every request: only a GET or HEAD without the cookie is redirected, other methods and WebSocket upgrades are forwarded. The link is a secret: anyone it is forwarded to can open the app until it expires. HTTP/1.1 only towards the app.

Checked on real accounts on 2026-12-04, with a static site in the sandbox:

| Provider | Path | What was seen |
|---|---|---|
| Daytona | native | Link opened the page. 401 after `revoke()`, 401 after the expiry. |
| Blaxel | native | App on `0.0.0.0`: link opened the page; 401 without the token, after `revoke()` and after the expiry. App on `127.0.0.1`: the request timed out. |
| Modal | gate (python3; the stock image has no node) | Link: 302 with the cookie, then the page. 401 with no token and with a wrong one. Gate gone after `revoke()`. 410 after the expiry. The app on `127.0.0.1` did not answer at Modal's own URL for its port. |
| Vercel | gate (node) | Same as Modal through the gate. With the app's port left out of `spec.ports` it has no URL. With it named, Vercel's own URL for it reached the app although it was bound to `127.0.0.1`. |
| Novita | gate (node) | Same through the gate. Novita's own URL for the app's port reached the app although it was bound to `127.0.0.1`, and `warnings` said so: the direct URL cannot be closed there. |
| E2B | unsupported on the account used | The account's project requires authenticated traffic, which E2B does with a request header, so there is no link a person can click and none for the gate. The gate was not checked on E2B itself. |
| Agent37, Cloudflare, Freestyle, Maritime, OpenScale, Sail, Tensorlake | unsupported | No port URLs through this SDK. |

Not checked on a real provider: WebSockets and streamed responses through a provider's edge (both are tested against the gate locally, for node and python3), and the gate on HopX, Run Cloud, Deno and Docker.

### Staying a little longer: `linger`

When a run ends, `sbx.linger(seconds)` keeps the sandbox that much longer, so a preview link still works, and then has it end by itself with no client alive.

```ts
const end = await sbx.linger(300);
// { seconds: 300, endsAt: "2026-12-04T10:05:00.000Z", enforcedBy: "provider", previews: { gates: 1, revoked: 0 } }
```

`endsAt` and `enforcedBy` say what will really happen:

| `enforcedBy` | Meaning |
|---|---|
| `"provider"` | The provider was given the new lifetime and ends the sandbox itself. |
| `"sandbox"` | A command left running inside the sandbox ends it. Only on providers where that was seen to work and the provider then reported the sandbox gone. |
| `"create-timeout"` | Nothing could be changed. The lifetime given at create (`timeoutMinutes`) still applies, and `endsAt` is that time, not the one you asked for. `note` says so. Call `kill()` to end it sooner. |
| `"none"` | Nothing known will end it (a sandbox from `router.get()` that this machine did not create, on a provider with no lifetime setting). `endsAt` is `null`. Call `kill()`. |

Preview links stop at the linger time too, unless you pass `{ previews: "keep" }`: every gate in the sandbox is given the new expiry (never a later one than it had), which matters where the sandbox itself lives on. A native link made through the same object that would outlive a sandbox nothing ends in time is revoked at once. `result.previews` counts both.

- A provider rounds: Daytona takes whole minutes, so 90 seconds becomes two minutes, and `endsAt` is the rounded time.
- Reconnecting can change the lifetime again: E2B's SDK documents that connecting to a running sandbox raises its timeout when the connect's own is longer, so a `router.get(id)` during the linger may keep an E2B sandbox longer.
- The sandbox stays in the local ledger until `kill()` or `sandboxrouter gc`.

Checked on real accounts on 2026-12-04. Each sandbox was asked to linger 60 seconds and then only polled through the handle already held; "gone" means the provider answered that the sandbox does not exist, to that handle and to a new `router.get(id)`.

| Provider | `enforcedBy` | What was seen |
|---|---|---|
| E2B | provider (`setTimeout`) | Gone within about 75 s. |
| Novita | provider (`setTimeout`) | Gone within about 75 s. |
| OpenScale | provider (`setTimeout`) | Gone within about 80 s. |
| Daytona | provider (`setTtl`, whole minutes) | Gone within about 95 s. |
| Blaxel | provider (a `date` expiration policy) | Gone within about 115 s. |
| Run Cloud | provider (`POST /timeout`, whole seconds) | Destroyed within about 65 s (checked 2026-12-14). |
| Modal | sandbox | Gone within about 75 s. |
| Cloudflare | sandbox | Gone within about 70 s. |
| Vercel, Freestyle, Maritime, Sail, Tensorlake, Agent37 | create-timeout | `linger` reported the create lifetime (5 minutes in the test) and said why. Whether each provider then deletes the sandbox at that time was not checked in this run. |

Ending from inside was tried on the six providers in the last row and is not used there: on Vercel, Maritime, Sail and Tensorlake the machine stopped answering but the provider reported an error, not an ended sandbox; on Freestyle and Agent37 the sandbox kept running.

### Sleeping between runs: `suspend` and `resume`

`sbx.suspend()` puts a sandbox to sleep keeping its work, on every provider, and returns a handle that is plain JSON. `router.resume(handle)` brings the work back, from any process.

```ts
const store = folderStore("./saves");            // only used where the provider has no pause
const handle = await sbx.suspend({ store });     // { kind: "paused" | "saved", ... }: keep it anywhere
// later
const sbx2 = await router.resume(handle, { store });
console.log(sbx2.resumed);                       // { kind, from, restored? }
```

The handle's `kind` says what was kept, and the two are different things:

| | `kind: "paused"` | `kind: "saved"` |
|---|---|---|
| When | The provider has a pause (`sbx.canPause`). | It has none, or you passed `{ kind: "saved" }`. |
| What happens | `pause()`, as before. | The working folder (or `path`) is packed into `store` with `router.save`, then the sandbox is killed. |
| What is kept | The whole disk. Memory and running processes too on most providers; on some, pause is a stop and processes end (Daytona below). | That folder only: files, modes and symlinks. No running processes, no memory, no env vars, nothing installed outside the folder (system packages, global tools). |
| `resume` | Wakes the same sandbox (`router.get`). | Starts a new sandbox from the saved spec and puts the folder back: on the provider it was on when that provider can take it, else on another (`provider` and the other route options choose). |

- A saved suspend needs `store`; without one it rejects (`bad_request`) before anything is touched. `exclude`, `path`, `maxBytes` and the other save options apply (200 MB by default).
- The handle carries the spec the sandbox was created with, without `env`: env values are often secrets and a handle gets stored and logged. Pass them again: `router.resume(handle, { store, spec: { env } })`.
- Where commands run in `/` (Modal's stock image) there is no working folder to save whole: pass `path`.
- Named images follow the usual rule: with `spec.image` set, only the providers named in it are routed to, so a saved sandbox moves to another provider only if you named an image for it.
- A resumed "saved" sandbox has a new id. The save stays in your store until you delete it.
- `pause()` is unchanged, and `suspend({ kind: "paused" })` rejects (`unsupported`) where there is no pause.

Checked on real accounts on 2026-12-04: a file written in the working folder, another in `/tmp`, and a `sleep` left running, then `suspend`, `resume` and a look.

| Provider | `kind` | After resume |
|---|---|---|
| E2B, Novita, OpenScale, Freestyle, Agent37, Sail, Maritime | paused | Same sandbox. Both files there, the process still running. |
| Tensorlake | paused | Same sandbox. The `/tmp` file there, the process still running. (Its commands run in `/` as a user who cannot write there, so the working-folder file was not part of this check.) |
| Daytona | paused | Same sandbox. Both files there, the process gone: Daytona's pause is a stop. |
| Cloudflare, Vercel, Blaxel | saved | New sandbox on the same provider. The working-folder file there, the `/tmp` file and the process gone. |
| Modal | saved, with `path` | Without `path`: rejected, commands run in `/`. With `path`: new sandbox on Modal, the folder back. |

Not checked on a real provider: a saved resume landing on a different provider (tested locally).

## HTTP API

```bash
SANDBOXROUTER_TOKEN=secret npx @sandboxrouter/sdk serve
```

| Method | Path | Body |
|---|---|---|
| `GET` | `/v1/providers` | |
| `POST` | `/v1/route` | same as create; returns the candidate order |
| `POST` | `/v1/quote` | same as create; returns `router.quote()`: the provider a create would use and the run's estimated cost |
| `POST` | `/v1/sandboxes` | `{ vcpu, memoryGb, gpu, env, ports, timeoutMinutes, expectedSeconds, cpuUtilization, image, metadata, provider, strategy, fallback, createTimeoutSeconds, deadlineSeconds, require, maxHourlyUsd }`. Other fields are refused. Answers `{ id, provider, size, estimatedHourlyUsd, listHourlyUsd, attempts }` |
| `POST` | `/v1/sandboxes/:id/exec` | `{ cmd, cwd, env, timeoutSeconds, stream }`. With `stream: true` the answer is `text/event-stream`: `stdout` and `stderr` events, then `result` |
| `GET` | `/v1/sandboxes/:id/ports/:port` | Returns `{ url }` |
| `POST` | `/v1/sandboxes/:id/processes` | `{ cmd, cwd, env }`. Returns `201 { id }` |
| `DELETE` | `/v1/sandboxes/:id/processes/:processId` | Stops the command and returns `{ id, killed: true }` |
| `POST` | `/v1/sandboxes/:id/pause` | |
| `PUT` | `/v1/sandboxes/:id/files?path=` | raw bytes |
| `GET` | `/v1/sandboxes/:id/files?path=` | |
| `DELETE` | `/v1/sandboxes/:id` | |
| `POST` | `/v1/computers` | `{ os, externalUserId, name, screen, arch, provider, fallback, createTimeoutSeconds, deadlineSeconds }`. Other fields are refused. On a server with `authorize`, off unless `computers: true`, and then guarded by `owns` and the computer hooks |
| `POST` | `/v1/computers/:id/actions` | one action, or `{ actions: [...] }` (up to 50) |
| `GET` | `/v1/computers/:id/screenshot` | image bytes (`?format=jpeg&quality=80`) |
| `POST` | `/v1/computers/:id/exec` | `{ command, timeoutSeconds }` (max 30 s) |
| `PUT` / `GET` | `/v1/computers/:id/files?path=` | raw bytes |
| `POST` | `/v1/computers/:id/viewer` | `{ mode: "watch" \| "control", ttlSeconds, reason }` |
| `POST` | `/v1/computers/:id/sleep` | |
| `DELETE` | `/v1/computers/:id` | |

```bash
curl -s localhost:8787/v1/sandboxes -H "Authorization: Bearer secret" \
  -d '{"vcpu":2,"strategy":"cheapest"}'
# {"id":"maritime:sbx-…","provider":"maritime","size":{"vcpu":2,"memoryGb":4},"estimatedHourlyUsd":0.022,"listHourlyUsd":0.022,"attempts":[...]}
```

Errors are `{ error, code, attempts }` (see [Errors](#errors)). On a single server process, send `Idempotency-Key: <unique string>` on `POST /v1/sandboxes` or `/v1/computers`. While the original request is cached, the same key and request body return its first result (with `Idempotent-Replayed: true`). An in-progress retry waits and a different body returns 422. The cache keeps up to 10,000 requests for up to 24 hours and resets on restart. A failed create is removed from the cache. With a key, a disconnected caller has 2 minutes to retry before the server tries to clean up its sandbox. Without a key, the server attempts cleanup as soon as the interrupted create completes.

From TypeScript: `client.create(spec, route, { idempotencyKey })`. From Python: `create(idempotency_key=...)`. Provider keys stay on the server. Clients only hold `SANDBOXROUTER_TOKEN`. The server binds to `127.0.0.1` by default. Both `--cors` and a public `--host` require `SANDBOXROUTER_TOKEN`.

The self-hosted clients provide the same `sbx.start(...)`, process `kill()`, and `sbx.url(port)` methods. Process handles belong to the sandbox and the API server instance that started them. After an API server restart, delete the sandbox to clean up its processes.

### TypeScript client

`Client` talks to this API, so only the server holds provider keys:

```ts
import { Client } from "@sandboxrouter/sdk";

const sr = new Client({ baseUrl: "http://127.0.0.1:8787", apiKey: "secret" }); // or SANDBOXROUTER_URL / SANDBOXROUTER_API_KEY
const sbx = await sr.create({ vcpu: 2 });
await sbx.exec("npm test", { onStdout: (c) => process.stdout.write(c) });
await sbx.kill();
```

`createApp(router, token, cors, hooks)` takes `ServerHooks` (per-caller auth, checks before a create, ownership) for running it for many users. `routerFor(caller)` gives each caller their own router, e.g. one that also holds the caller's own provider keys: `providerWithKey(id, key)` builds an adapter that uses that key and never a key from the server's environment, for the providers in `KEYED_PROVIDERS` (a test checks every request each one makes). `client.quote(spec, route)` calls `/v1/quote`.

### Python

A standard-library client for the HTTP API lives in [`python/`](../python/):

```python
from sandboxrouter import Client

sr = Client("http://127.0.0.1:8787", token="secret")
with sr.create(strategy="cheapest") as sbx:
    sbx.exec("pip install rich && python -c 'import rich'", on_stdout=lambda c: print(c, end=""))

print(sr.quote(vcpu=2, memory_gb=4, expected_seconds=10, max_hourly_usd=0.03))
```

## How each adapter maps the spec

| | vCPU / memory | Lifetime | Image | Pause | Notes |
|---|---|---|---|---|---|
| Maritime | `vcpu`, `memoryMib` | `timeLimitMinutes` (5 to 1,440) | `from` | yes | Plain REST, no SDK. Streams over SSE. Any data-plane call resumes a paused sandbox. |
| E2B | set by the template | `timeoutMs` | template | yes (memory + disk) | Nonzero exits are returned as results, not thrown. |
| Daytona | only with `image.daytona` | `autoStopInterval` | `image` | yes (stop/start, disk only) | Non-streaming exec merges stdout and stderr; streaming uses a session and keeps them apart. |
| Modal | `cpu`, `memoryMiB`, `gpu` | `timeoutMs` | registry tag | no | Uses Modal app `sandboxrouter` (override with `SANDBOXROUTER_MODAL_APP`). |
| Vercel | `vcpus` (2 GB each) | `timeout` | `image` (a Vercel Container Registry image, e.g. `vercel/sandbox/node:22`) | no | Max 8 vCPU. Without an image, Vercel's default `vercel/sandbox/universal`. |
| Morph | via a cached base snapshot per shape | `ttlSeconds` | snapshot id | yes (memory + disk) | First create of a new shape builds a snapshot. Files over SSH. |
| Fly.io Sprites | `cpus`, `ramMB` (may be ignored) | none: `kill()` or `gc` deletes | no | no | Sprites idle for free on their own. |
| Blaxel | memory (CPU follows) | `ttl` | image | no (archiving is a per-workspace preview) | Idle sandboxes go to free standby on their own. |
| Tensorlake | `cpus`, `memoryMb` | idle timeout | image | yes (memory + disk) | Output is line-based. |
| Run Cloud | `cpu` (vCPUs; with `cpuUtilization` below 1 that share is reserved and `cpuLimit` bursts to the full size), `memory` (MiB) | `timeoutSeconds`, destroyed at the end | any Docker image (`runcloud/agent-base` default) | yes (memory + disk) | Plain REST; with `onStdout`/`onStderr`, output streams over the `/exec/stream` WebSocket (Node 22+, Bun, Deno), else the buffered `/exec`; `linger` sets the lifetime through `/timeout`; files move in 512 KiB chunks over the files API; `url()` opens a public tunnel. |
| Runloop | snapped to Runloop's custom sizes | `keep_alive_time_seconds` (max 48 h) | blueprint | yes (Pro plan) | Commands start in the home directory. |
| HOPX | set by the template | timeout | template | yes (memory + disk) | Size requests aren't applied, so the router only sends default-size work. |
| Northflank | cheapest `nf-compute` plan that fits | `expiryTime` (5 min to 7 days) | any public image | no | Runs as a deployment service; files move as base64 over exec. |
| Cloudflare | smallest instance type that fits | alarm in the bridge Worker | Dockerfile in the bridge | no | Through the bridge Worker you deploy ([`bridges/cloudflare`](../bridges/cloudflare)). |
| Boat | smallest of 4 fixed sizes that fits | auto-stop timer | saved snapshot | yes (stop: disk kept, processes end) | Plain REST. Commands that wait are capped at 600 s; files API up to 5 MiB. |
| exe.dev | `--cpu`, `--memory` (2 GiB per vCPU max) | the VM powers itself off (best effort); `kill()` or `gc` deletes | `--image` | no | Plain REST over exe.dev's `/exec`; long commands run detached and are polled. |
| Agent37 | smallest of 4 fixed shapes that fits (max 4 vCPU) | auto-sleep after idle (5 min to 24 h) | template (`agent37-base` default) | yes (sleep: memory + disk) | Plain REST; no streaming; files move as base64 over exec in chunks. |
| Phron | Standard Sandbox: 1, 2, 4, 8, 16 or 24 vCPU with 2, 3 or 4 GiB each. Standard Devbox: up to 8. Performance Devbox: up to 24, also 6 GiB each below 24 | `timeoutMs`, deleted at the end | template: `base` (default, Standard Sandbox), `computer` (Standard Devbox), `computer@cpu=performance` (Performance Devbox, Germany only) | yes (memory + disk) | E2B-compatible API via the `e2b` SDK (2.64+). A Devbox is a full Linux machine with its own kernel, Docker, systemd and a desktop, and costs more: see [Phron's Devbox prices](https://phron.net/pricing/devbox/). `spec.env` (up to 64 KiB) and `spec.metadata` (up to 16 KiB) are set at create; every command and terminal gets the variables, also after `connect`. They live only in the sandbox's memory: a restart from disk loses them, and saved templates do not carry them. No preview URLs. |
| Alibaba Cloud | set by the template | `timeoutMs` (max 24 h) | template | no (allowlist only) | E2B-compatible API via the `e2b` SDK; region from `ALIBABA_SANDBOX_REGION` (default ap-southeast-1). |
| AgentCore | fixed 2 vCPU / 8 GB | `sessionTimeoutSeconds` (max 8 h) | no | no | SigV4, plain fetch; files move as base64 over commands. Opt-in. |
| Azure sessions | fixed by the pool | pool cooldown (5 to 60 min idle) | no | no | Shell session pool; output over 4 KB is fetched from files. |
| Beam | `cpu`, `memory` | `keepWarmSeconds` | registry image | no | Uses Beam app `sandboxrouter` (override with `SANDBOXROUTER_BEAM_APP`). |
| CodeSandbox | smallest of 7 fixed tiers that fits | hibernation timeout | template | yes (hibernate: memory + disk) | Exec output goes through files because the SDK's terminal merges streams. |
| Dedalus Machines | `vcpu`, `memory_mib` | autosleep after idle (compute stops, disk kept) | no | yes (sleep/wake) | Plain REST; streams by polling the events feed; files move as base64 over stdin/stdout. Private beta. |
| Deno | fixed 2 vCPU, 0.75 to 4 GB | up to 30 min | snapshot or volume | no | WebSocket RPC via `@deno/sandbox`. |
| Freestyle | smallest Ubuntu snapshot that fits | `ttlSeconds` | snapshot | yes (memory + disk) | Plain REST; long commands run as background requests and are polled. |
| InstaBox | smallest fixed size that fits (2/4, 4/8, 8/16; free plan falls back to 4/8) | `deleteAfterSeconds` (60 s to 24 h) | template or snapshot (`sn_...`) | yes (suspend: memory + disk) | Plain REST; exec via `bash -lc`, max 600 s, SSE streaming; files API raw bytes. Pauses itself after 30 idle min. |
| Koyeb | smallest Standard instance that fits | auto-delete delay (max 24 h) | any Docker image | no | Plain REST; streams over SSE. Public preview. |
| Lambda MicroVMs | image baseline (2 GB per vCPU) | `maximumDurationInSeconds` | your MicroVM image | yes (suspend/resume) | Runs the bundled in-VM server for exec and files. |
| Novita | set by the template | `timeoutMs` | template | yes (memory + disk) | `novita-sandbox` SDK (an E2B fork). |
| Promigence | set by the snapshot (default 2 vCPU / 4 GiB) | `timeoutMs`, a total lifetime from the start; an account starts at 1 hour | snapshot id, alias or template name | yes (memory + disk) | `@promigence/sdk`. A port URL is minted on request and open to anyone holding it. Create-time `env` is kept by the SDK object, not the sandbox. |
| Sail | `vcpu_count`; memory is a limit of at least 16 GiB | `max_lifetime_seconds` (counts paused time) | `debian` (default) or `devbox` base | yes (memory + disk) | Plain REST, no SDK. Streams NDJSON. Billed on what the box uses, not the limits. A paused box resumes on the next call. |
| Upstash Box | smallest of 3 fixed sizes that fits | TTL (max 3 days) | runtime name (node, python, ...) | no | Plain REST; billed on active CPU only. |
| Docker (local) | `--cpus`, `--memory` | container exits at the lifetime | any image | yes (`docker pause`) | Your machine, shared kernel. Never auto-routed; use `{ provider: "docker" }`. |

Capabilities in the catalog describe what each **adapter** implements, not everything a provider sells. Size limits are self-serve defaults and may be higher on your plan.

## Roadmap

- [x] More providers: Morph, Fly.io Sprites, Blaxel, Tensorlake, Runloop, HOPX, Northflank, Boat, exe.dev, Cloudflare (via a bridge Worker), Docker (local)
- [x] More providers: Koyeb, Freestyle, Deno, Beam, CodeSandbox, Upstash Box, Novita, Alibaba Cloud, Azure Container Apps sessions, AWS Bedrock AgentCore, AWS Lambda MicroVMs
- [x] YC sandbox startups: Agent37 (F26), Dedalus Machines (S25), InstaBox (P26), OpenScale (S22), Superserve (F26)
- [x] Sail Research Sailboxes
- [ ] More E2B-compatible clouds (PPIO, UCloud, Baidu) and Google Agent Engine sandboxes
- [x] Neutral routing: price decides, ties alphabetical, no privileged slot
- [x] Desktops and phones from 7 providers (Linux, Windows, Android, iOS), routed by price per OS
- [ ] Windows 365 for Agents and Corellium as opt-in computer providers
- [x] Streaming exec output
- [x] Pause/resume where providers support it
- [x] Python client
- [x] Leaderboard built from `bench --share` reports
- [x] Leak cleanup: a local ledger, `ls` and `gc`
- [x] One 14-step real-account check for every adapter, with a compatibility table and a nightly run
- [ ] Every adapter run against a real account (see the Compatibility table)
- [ ] Snapshots and forks as a routed operation
- [ ] A hosted copy of the leaderboard page

## Website

[`web/`](../web/) is the project site: home, a browsable Sandboxes list with live price-per-size, a page per provider, Rankings, Docs, and a Playground that drives your own `sandboxrouter serve` from the browser. Its data is generated from the library (`npm run site:data`), so prices never drift from the code.

```bash
cd web && npm i && npm run dev          # http://localhost:3000
# Playground without any provider keys (in-memory providers, nothing real starts):
node --import tsx test/demo-server.ts   # token: demo
# Playground against real providers:
SANDBOXROUTER_TOKEN=secret npx @sandboxrouter/sdk serve --cors http://localhost:3000
```

## Development

```bash
npm i
npm test             # router, HTTP server, and every adapter against a local mock of its API
npm run test:py      # Python client against the real HTTP server
npm run build
npm run dev -- providers
npm run price:check  # compare every provider's pricing page with the last check
node --import tsx scripts/readme-tables.ts --write   # regenerate the README's Prices, Env and Compatibility tables
```

Prices are list prices copied from each provider's public pricing page, with the date they were checked. A GitHub workflow runs `price:check` every Monday and opens an issue when a pricing page changes or a price is more than 45 days old; a person then updates [`src/catalog.ts`](../src/catalog.ts).

See [CONTRIBUTING.md](../CONTRIBUTING.md) to test a provider, fix a price or add one, [SECURITY.md](../SECURITY.md) to report a vulnerability, and [CHANGELOG.md](../CHANGELOG.md) for releases.

[MIT](../LICENSE)
