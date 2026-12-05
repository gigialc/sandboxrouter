import { randomUUID } from "node:crypto";
import { RouterError, type ExecOptions, type ExecResult } from "./types.js";
import { errorStatus, shq } from "./util.js";

/** What spawn needs from a sandbox: a `RoutedSandbox` and a `RemoteSandbox` both fit. */
export interface SpawnBox {
  readonly provider: string;
  exec(cmd: string, opts?: ExecOptions): Promise<ExecResult>;
  writeFile(path: string, content: string | Uint8Array): Promise<void>;
}

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
  /**
   * Keep standard input open, so `write()` reaches the command and `end()` closes it. Without it
   * the command reads from /dev/null.
   */
  stdin?: boolean;
  /**
   * Called with each piece of stdout as it is read. Pieces arrive in order, about every `pollMs`.
   * If it throws, `wait()` rejects with what it threw and the command is no longer followed.
   */
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  /** How often the output is read, in ms (default 500, at least 50). */
  pollMs?: number;
  /**
   * How long reads may keep failing before `wait()` gives up, in ms (default 60 000). Failed reads
   * are retried with a growing pause; after this long without one good read `wait()` rejects, saying
   * the connection was lost. The command is not touched: `attach(id)` follows it again.
   */
  lostAfterMs?: number;
  /**
   * Leave the command's files in the sandbox after it ends, so `attach(id)` can replay it later,
   * from another process too. Default: removed once `wait()` has the result.
   */
  keep?: boolean;
}

export type AttachOptions = Pick<SpawnOptions, "onStdout" | "onStderr" | "pollMs" | "lostAfterMs" | "keep">;

/** A command running in a sandbox, started with `spawn`. */
export interface Spawned {
  /** Names the command inside its sandbox. Pass it to `attach` to follow the command again. */
  readonly id: string;
  /**
   * Resolves when the command has ended and all of its output has been read. Rejects when the
   * command can no longer be followed: its process disappeared, the connection was lost for
   * `lostAfterMs`, the sandbox is gone or was killed, or `detach()` was called.
   */
  wait(): Promise<ExecResult>;
  /** Send bytes to the command's standard input. Needs `stdin: true`. Writes arrive in the order made. */
  write(data: string | Uint8Array): Promise<void>;
  /** Close standard input: the command reads end-of-file. */
  end(): Promise<void>;
  /** Stop the command and what it started: SIGTERM, then SIGKILL two seconds later. The sandbox keeps running. */
  kill(): Promise<void>;
  /**
   * Stop reading the command's output and leave it running. `wait()` rejects, and nothing of this
   * handle keeps the process alive. `attach(id)` follows the command again; `kill()` still stops it.
   */
  detach(): void;
}

/** How a sandbox object stops following its commands when it is killed. Not part of the public API. */
export interface Following {
  /** Stop reading; `wait()` rejects with `error`. The command is not touched. */
  stop(error: Error): void;
  /** Resolves once `wait()` has settled either way. */
  settled: Promise<void>;
}

const DEFAULT_POLL_MS = 500;
const MIN_POLL_MS = 50;
const DEFAULT_LOST_AFTER_MS = 60_000;
/** The longest pause between two reads while reads are failing. */
const MAX_BACKOFF_MS = 5000;
/** Bytes of each stream read per poll. More is read on the next one. */
const READ_BYTES = 256 * 1024;
/** The command's side writes the sandbox's time to a file every second. Older than this, by the sandbox's own clock, and it is not running. */
const STALE_S = 10;
/** No heartbeat has to be seen for this long, over at least two reads, before the command counts as gone. */
const ORPHAN_CONFIRM_MS = 3000;
/** Tools the sandbox must have. Each of these is in every coreutils and busybox. */
const TOOLS = ["cat", "date", "head", "mkdir", "mv", "rm", "sleep", "tail", "tr", "wc"];
/** Ways to carry bytes as text, in order of preference. The first one the sandbox has is used. */
export const ENCODERS = ["base64", "openssl", "xxd", "od"] as const;
export const ID = /^[a-z0-9]{6,32}$/;
export const dirOf = (id: string) => `/tmp/sr-run-${id}`;

/** A pause that works where sleep takes whole seconds only. */
export const NAP = (s: string) => `{ sleep ${s} 2> /dev/null || sleep 1; }`;
/**
 * True when the heartbeat in $D is fresh by the sandbox's clock. No pid is looked at: a later exec may
 * not see the command's processes. A heartbeat that is not a number (a date without %s) cannot be judged and counts as fresh.
 */
export const FRESH = `{ b=$(cat "$D/beat" 2> /dev/null); n=$(date +%s); case "$b" in '') false;; *[!0-9]*) true;; *) [ $((n - b)) -le ${STALE_S} ];; esac; }`;
/** Sets $m to the encoder to use and defines e, which encodes stdin on one line. */
export const ENCODE =
  `m=; for t in ${ENCODERS.join(" ")}; do command -v $t > /dev/null 2>&1 && { m=$t; break; }; done; ` +
  `e() { case $m in base64) base64 | tr -d '\\n';; openssl) openssl base64 | tr -d '\\n';; xxd) xxd -p | tr -d '\\n';; od) od -An -v -tx1 | tr -d ' \\n';; esac; }`;

async function sh(box: SpawnBox, what: string, cmd: string, timeoutSeconds = 60): Promise<string> {
  const r = await box.exec(cmd, { timeoutSeconds });
  if (r.exitCode !== 0) {
    const detail = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ");
    throw new RouterError(`${what} failed on ${box.provider} (exit ${r.exitCode})${detail ? `: ${detail}` : ""}`, [], "all_failed");
  }
  return r.stdout;
}

export const line = (text: string, key: string) => new RegExp(`^${key}:(.*)$`, "m").exec(text)?.[1]?.trim();

function checkTiming(opts: AttachOptions) {
  for (const k of ["pollMs", "lostAfterMs"] as const) {
    const v = opts[k];
    if (v !== undefined && !(Number.isFinite(v) && v >= 0)) throw new RouterError(`${k} must be a number of milliseconds, 0 or more`, [], "bad_request");
  }
}

/**
 * The script that runs the command inside the sandbox and outlives it to record the exit code.
 * Next to the command it runs a supervisor, which is the only thing that ever signals the command
 * or holds its input open, so nothing depends on a later exec seeing the command's processes:
 * - it writes the sandbox's time to `beat` every second (how `wait()` knows the command is running),
 * - it holds the input pipe open, and closes it when `eof` appears (`end()`),
 * - it stops the command when `kill` appears (`kill()`),
 * - it stops the command when this script or the command's folder disappears, so nothing is left behind.
 * It ends with the command, so no process outlives it.
 */
function launcherScript(d: string, input: "none" | "fifo" | "file"): string {
  const run = {
    none: `$G sh "$D/cmd.sh" < /dev/null > "$D/out" 2> "$D/err" &`,
    // Opening the pipe waits for a writer: the supervisor, below.
    fifo: `$G sh "$D/cmd.sh" < "$D/in" > "$D/out" 2> "$D/err" &`,
    // No named pipes here: input is appended to a plain file, and feed copies what is new into the command.
    file: `feed | $G sh "$D/cmd.sh" > "$D/out" 2> "$D/err" &`,
  }[input];
  return [
    "#!/bin/sh",
    `D=${shq(d)}`,
    // Inherited by the command: it does not end when the call that started it does.
    "trap '' HUP",
    `echo $$ > "$D/run"`,
    `date +%s > "$D/beat"`,
    `nap() ${NAP("0.2")}`,
    // The command gets its own process group where the image has setsid, so stopping it reaches everything it started.
    "G=; command -v setsid > /dev/null 2>&1 && G=setsid",
    "C=",
    "sig() {",
    `  if [ -n "$G" ]; then kill "-$1" "-$P" 2> /dev/null; return 0; fi`,
    // Without a group: the command and its children, listed before the first signal, while they are still its children.
    `  [ -z "$C" ] && command -v pgrep > /dev/null 2>&1 && C=$(pgrep -P "$P")`,
    `  kill "-$1" "$P" $C 2> /dev/null`,
    "  return 0",
    "}",
    `alive() { if [ -n "$G" ]; then kill -0 "-$P"; else kill -0 "$P"; fi 2> /dev/null; }`,
    "stop() {",
    "  sig TERM",
    `  i=0; while alive && [ $i -lt 20 ]; do ${NAP("0.1")}; i=$((i + 1)); done`,
    "  alive && sig KILL",
    "  return 0",
    "}",
    // The command has not been started yet, or is still there. Once it is gone nothing reads what feed copies.
    `running() { [ -s "$D/pid" ] || return 0; read -r q < "$D/pid" && kill -0 "$q" 2> /dev/null; }`,
    "feed() {",
    "  o=0",
    // It ends with the command: the shell waits for both sides of the pipe before it records the exit code.
    `  while kill -0 $$ 2> /dev/null && [ -d "$D" ] && [ ! -f "$D/code" ] && running; do`,
    // Looked at before the size: when end() was called, everything written is already in the file.
    `    last=; [ -f "$D/eof" ] && last=1`,
    `    s=$(wc -c < "$D/in" 2> /dev/null | tr -d ' \\n'); s=\${s:-0}`,
    `    if [ "$s" -gt "$o" ]; then tail -c "+$((o + 1))" "$D/in" | head -c "$((s - o))"; o=$s; fi`,
    `    [ -n "$last" ] && break`,
    "    nap",
    "  done",
    "}",
    run,
    "P=$!",
    `[ -n "$G" ] && echo g > "$D/group"`,
    "(",
    // Open for reading too, so this never waits and a write never waits for a reader. Closing it is the pipe's end-of-file.
    ...(input === "fifo" ? [`  exec 3<> "$D/in"`] : []),
    "  n=0",
    `  while kill -0 $$ 2> /dev/null && [ -d "$D" ] && [ ! -f "$D/code" ]; do`,
    `    [ $((n % 5)) -eq 0 ] && { date +%s > "$D/beat.tmp" && mv "$D/beat.tmp" "$D/beat"; } 2> /dev/null`,
    "    n=$((n + 1))",
    ...(input === "fifo" ? [`    if [ -f "$D/eof" ] && [ ! -f "$D/eof.ack" ]; then exec 3>&-; : > "$D/eof.ack"; fi`] : []),
    `    if [ -f "$D/kill" ] && [ ! -f "$D/kill.ack" ]; then : > "$D/kill.ack"; stop; fi`,
    "    nap 3>&-",
    "  done",
    // This script or the folder is gone, so nothing would record the end: the command is stopped, not left behind.
    `  [ -f "$D/code" ] || stop`,
    ") &",
    "S=$!",
    `echo $S > "$D/sup"`,
    // The pid file is the sign the command was started.
    `echo $P > "$D/pid.tmp" && mv "$D/pid.tmp" "$D/pid"`,
    `wait "$P"`,
    "c=$?",
    `echo $c > "$D/code.tmp" && mv "$D/code.tmp" "$D/code"`,
    // The supervisor sees the code and ends, having finished a stop it was in the middle of.
    `wait "$S" 2> /dev/null`,
    "exit 0",
  ].join("\n") + "\n";
}

/**
 * Start a command and stay in touch with it: its output arrives while it runs, bytes can be written
 * to its standard input, and it can be stopped without stopping the sandbox. `exec` is the simpler
 * call for a command that just runs to its end.
 *
 * It works on every provider because it uses only `exec` and `writeFile`: the command runs detached
 * in the sandbox with its output going to files, input coming from a named pipe, and this process
 * reading the files on an interval. So output is delivered in pieces about every `pollMs`, not byte
 * by byte. The sandbox needs `sh` and the usual file tools (checked first: a missing one is named in
 * the error). `base64` and `mkfifo` are used where present, with `openssl`, `xxd` or `od` and a
 * plain file standing in for them.
 */
export async function spawnCommand(box: SpawnBox, cmd: string, opts: SpawnOptions = {}, track?: (f: Following) => void): Promise<Spawned> {
  checkTiming(opts);
  const { id } = await launchCommand(box, cmd, opts);
  return follow(box, id, opts, opts.stdin === true, track);
}

/** What `launchCommand` takes beside the command. Not part of the public API: `terminal` starts its helper with it. */
export interface LaunchExtra {
  /** Shell added to the first call, which looks at the sandbox's tools. What it prints is given to `files`. */
  probe?: string;
  /** More files for the command's folder, by name. It may throw to refuse the sandbox: nothing is left behind. */
  files?: (d: string, found: string) => Record<string, string>;
}

/** Start a command the way `spawn` does, without reading it: its files are in `dirOf(id)`. */
export async function launchCommand(box: SpawnBox, cmd: string, opts: Pick<SpawnOptions, "cwd" | "env" | "stdin">, extra: LaunchExtra = {}): Promise<{ id: string }> {
  const lines = [
    ...Object.entries(opts.env ?? {}).map(([k, v]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new RouterError(`bad env name "${k}"`, [], "bad_request");
      return `export ${k}=${shq(v)}`;
    }),
    ...(opts.cwd ? [`cd ${shq(opts.cwd)} || exit 127`] : []),
    cmd,
  ];
  const id = randomUUID().replace(/-/g, "").slice(0, 12);
  const d = dirOf(id);
  // One call: which tools are there, and the folder if they all are.
  const found = await sh(
    box,
    "preparing the command",
    `D=${shq(d)}; x=; for t in ${TOOLS.join(" ")}; do command -v $t > /dev/null 2>&1 || x="$x $t"; done; ${ENCODE}; ` +
      `printf 'X:%s\\nM:%s\\n' "$x" "$m"; { [ -n "$x" ] || [ -z "$m" ]; } && exit 0; ` +
      `mkdir -p "$D" && : > "$D/out" && : > "$D/err" || exit 1; ` +
      (opts.stdin
        ? // A named pipe where the image and the disk have them, a plain file where not.
          `if command -v mkfifo > /dev/null 2>&1 && mkfifo "$D/in" 2> /dev/null && [ -p "$D/in" ]; then echo I:fifo; else rm -f "$D/in"; : > "$D/in" && echo I:file; fi`
        : "echo I:none") +
      (extra.probe ? `; ${extra.probe}` : ""),
  );
  const missing = (line(found, "X") ?? "").split(/\s+/).filter(Boolean);
  if (!line(found, "M")) missing.push(`one of ${ENCODERS.join(", ")}`);
  if (missing.length) {
    throw new RouterError(`spawn needs ${missing.join(" and ")} in the sandbox, and this image on ${box.provider} does not have ${missing.length > 1 ? "them" : "it"}; use exec there`, [], "unsupported");
  }
  const input = line(found, "I");
  try {
    if (input !== "none" && input !== "fifo" && input !== "file") throw new RouterError(`preparing the command failed on ${box.provider}: unexpected answer`, [], "all_failed");
    const files = { ...extra.files?.(d, found), "cmd.sh": lines.join("\n") + "\n", "run.sh": launcherScript(d, input) };
    await Promise.all(Object.entries(files).map(([name, text]) => box.writeFile(`${d}/${name}`, text)));
    // Detached from this exec in every way a shell allows, so it keeps running after the call returns.
    await sh(
      box,
      "starting the command",
      // Run by sh itself: the provider's own shell may be zsh, which does not split "$p" into words.
      `D=${shq(d)}; export D; sh -c 'p=; command -v setsid > /dev/null 2>&1 && p=setsid; command -v nohup > /dev/null 2>&1 && p="$p nohup"; ` +
        `$p sh "$D/run.sh" > /dev/null 2>&1 < /dev/null &'; ` +
        `i=0; while [ ! -s "$D/pid" ] && [ $i -lt 100 ]; do ${NAP("0.05")}; i=$((i+1)); done; [ -s "$D/pid" ]`,
    );
  } catch (error) {
    // Nothing is left behind: a launcher that did start stops the command when its folder goes.
    await box.exec(`rm -rf ${shq(d)}`, { timeoutSeconds: 60 }).catch(() => {});
    throw error;
  }
  return { id };
}

/**
 * Stop a command and what it started. Asked for with a file: the command's side signals the command
 * (SIGTERM, SIGKILL two seconds later) and everything it started, and this waits for the exit code.
 * Only when that side does not answer is the command signalled from here, which needs this call to
 * see its processes.
 */
export async function stopCommand(box: SpawnBox, id: string): Promise<void> {
  // No "--" before a group: dash's kill does not take it, and with the signal named first a negative pid is a group in every sh.
  const direct = (s: string) =>
    `p=$(cat "$D/pid" 2> /dev/null); [ -n "$p" ] && { if [ -f "$D/group" ]; then kill -${s} "-$p"; else c=$(command -v pgrep > /dev/null 2>&1 && pgrep -P "$p"); kill -${s} "$p" $c; fi; } 2> /dev/null`;
  // The folder going is an end too: a wait() that already has the result removes it.
  const until = (n: number) => `i=0; while [ -d "$D" ] && [ ! -f "$D/code" ] && [ $i -lt ${n} ]; do ${NAP("0.1")}; i=$((i+1)); done`;
  await box
    .exec(
      `D=${shq(dirOf(id))}; [ -d "$D" ] || exit 0; [ -f "$D/code" ] && exit 0; : > "$D/kill"; ` +
        `i=0; while [ ! -f "$D/code" ] && [ ! -f "$D/kill.ack" ] && [ $i -lt 15 ]; do ${NAP("0.1")}; i=$((i+1)); done; ` +
        `if [ -f "$D/kill.ack" ]; then ${until(40)}; else ${direct("TERM")}; ${until(20)}; [ -f "$D/code" ] || [ ! -d "$D" ] || { ${direct("KILL")}; }; fi; exit 0`,
      { timeoutSeconds: 60 },
    )
    .catch(() => {});
}

/**
 * Follow a command started with `spawn` again, by its id: its output is replayed from the start,
 * then continues. From another process this needs the command to have been started with `keep`
 * once it has ended. `write` and `end` work when it was started with `stdin`.
 */
export async function attachCommand(box: SpawnBox, id: string, opts: AttachOptions = {}, track?: (f: Following) => void): Promise<Spawned> {
  if (!ID.test(id)) throw new RouterError(`bad command id "${id}"`, [], "bad_request");
  checkTiming(opts);
  const found = await box.exec(`[ -s ${shq(`${dirOf(id)}/pid`)} ] && { [ -e ${shq(`${dirOf(id)}/in`)} ] && echo stdin || echo plain; }`, { timeoutSeconds: 60 });
  if (found.exitCode !== 0) throw new RouterError(`no command ${id} in this sandbox (it may have ended without keep)`, [], "bad_request");
  return follow(box, id, opts, found.stdout.includes("stdin"), track);
}

interface Read {
  code?: number;
  alive: boolean;
  /** The command's folder is not there. */
  gone: boolean;
  /** Each file's size when it was read, when the sandbox could tell. */
  sizes?: { out: number; err: number };
  out: Uint8Array;
  err: Uint8Array;
}

function follow(box: SpawnBox, id: string, opts: AttachOptions, stdin: boolean, track?: (f: Following) => void): Spawned {
  const d = dirOf(id);
  const D = `D=${shq(d)}; `;
  const pollMs = Math.max(MIN_POLL_MS, opts.pollMs ?? DEFAULT_POLL_MS);
  const lostAfterMs = opts.lostAfterMs ?? DEFAULT_LOST_AFTER_MS;
  const started = Date.now();
  const streams = {
    out: { offset: 0, text: "", decoder: new TextDecoder(), emit: opts.onStdout },
    err: { offset: 0, text: "", decoder: new TextDecoder(), emit: opts.onStderr },
  };
  /** The command has ended, or is gone. */
  let ended = false;
  /** wait() has settled: nothing is read any more. */
  let settled = false;
  let writes: Promise<void> = Promise.resolve();
  let seq = 0;

  let resolve!: (r: ExecResult) => void;
  let reject!: (e: unknown) => void;
  const done = new Promise<ExecResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // A caller that only streams and never calls wait() must not get an unhandled rejection.
  done.catch(() => {});

  // The pause between reads. It holds the process open only while someone is waiting for the result
  // or being called with output; a handle nobody listens to does not.
  let listening = Boolean(opts.onStdout || opts.onStderr);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  const pause = (ms: number) =>
    new Promise<void>((res) => {
      const finish = () => {
        clearTimeout(timer);
        timer = wake = undefined;
        res();
      };
      timer = setTimeout(finish, ms);
      if (!listening) (timer as { unref?: () => void }).unref?.();
      wake = finish;
    });
  const settle = (how: () => void) => {
    if (settled) return;
    settled = true;
    how();
    wake?.();
  };
  const fail = (error: unknown) => settle(() => reject(error));

  const decode = (m: string | undefined, text: string): Uint8Array => {
    if (!text) return new Uint8Array(0);
    const hex = m === "xxd" || m === "od";
    // Checked whole, so an answer cut short is read again and never half taken.
    const ok = hex ? text.length % 2 === 0 && /^[0-9a-f]+$/.test(text) : text.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(text);
    if (!ok) throw new RouterError(`reading the command's output failed on ${box.provider}: the answer was cut short or garbled`, [], "all_failed");
    return Buffer.from(text, hex ? "hex" : "base64");
  };

  /** One read of the exit code and both streams. Nothing is taken from it here, so a failed read changes nothing. The code is read first, so output written before it is never missed. */
  const read = async (): Promise<Read> => {
    const part = (f: string, offset: number) => `tail -c +${offset + 1} "$D/${f}" 2> /dev/null | head -c ${READ_BYTES} | e`;
    const size = (f: string) => `$(wc -c < "$D/${f}" 2> /dev/null | tr -d ' \\n')`;
    const r = await box.exec(
      D +
        `[ -d "$D" ] || { printf 'G:\\nZ:\\n'; exit 0; }; c=$(cat "$D/code" 2> /dev/null); so=${size("out")}; se=${size("err")}; ` +
        `a=dead; ${FRESH} && a=alive; ${ENCODE}; ` +
        `printf 'C:%s\\nA:%s\\nM:%s\\nS:%s %s\\nO:%s\\nE:%s\\nZ:\\n' "$c" "$a" "$m" "$so" "$se" "$(${part("out", streams.out.offset)})" "$(${part("err", streams.err.offset)})"`,
      { timeoutSeconds: 60 },
    );
    // Z is the last line: without it the answer is not whole.
    if (r.exitCode !== 0 || line(r.stdout, "Z") === undefined) throw new RouterError(`reading the command's output failed on ${box.provider} (exit ${r.exitCode})`, [], "all_failed");
    if (line(r.stdout, "G") !== undefined) return { alive: false, gone: true, out: new Uint8Array(0), err: new Uint8Array(0) };
    const m = line(r.stdout, "M");
    const code = line(r.stdout, "C") ?? "";
    const s = /^(\d+) (\d+)$/.exec(line(r.stdout, "S") ?? "");
    const p: Read = {
      ...(/^\d+$/.test(code) ? { code: Number(code) } : {}),
      alive: line(r.stdout, "A") === "alive",
      gone: false,
      ...(s ? { sizes: { out: Number(s[1]), err: Number(s[2]) } } : {}),
      out: decode(m, line(r.stdout, "O") ?? ""),
      err: decode(m, line(r.stdout, "E") ?? ""),
    };
    // Bytes are waiting and none came: the encoder or the read failed in the sandbox. Not the same as nothing new.
    for (const k of ["out", "err"] as const) {
      if (p.sizes && p.sizes[k] > streams[k].offset && p[k].length === 0) {
        throw new RouterError(`reading the command's output failed on ${box.provider}: ${p.sizes[k] - streams[k].offset} bytes are waiting and none were returned`, [], "all_failed");
      }
    }
    return p;
  };

  const take = (s: (typeof streams)["out"], bytes: Uint8Array) => {
    if (!bytes.length) return;
    s.offset += bytes.length;
    // A streaming decoder: a character split across two reads comes out whole.
    const text = s.decoder.decode(bytes, { stream: true });
    if (text) {
      s.text += text;
      s.emit?.(text);
    }
  };

  const remove = () => box.exec(`rm -rf ${shq(d)}`, { timeoutSeconds: 60 }).then(() => {}, () => {});

  void (async () => {
    let failures = 0;
    let failingSince: number | undefined;
    let goneAnswers = 0;
    let deadSince: number | undefined;
    let deadReads = 0;
    while (!settled) {
      let p: Read;
      try {
        p = await read();
        failures = goneAnswers = 0;
        failingSince = undefined;
      } catch (error) {
        if (settled) return;
        const why = error instanceof Error ? error.message : String(error);
        // The provider says there is no such sandbox. Believed the second time in a row.
        const status = errorStatus(error);
        goneAnswers = status === 404 || status === 410 ? goneAnswers + 1 : 0;
        if (goneAnswers >= 2) {
          return fail(new RouterError(`the sandbox is gone on ${box.provider}, and command ${id} with it (${why})`, [], "all_failed"));
        }
        const now = Date.now();
        failingSince ??= now;
        const left = failingSince + lostAfterMs - now;
        if (left <= 0) {
          return fail(
            new RouterError(
              `lost the connection to command ${id} on ${box.provider}: reading its output has failed for ${Math.round((now - failingSince) / 1000)} s (last error: ${why}). ` +
                `The command was not stopped and may still be running: attach("${id}") follows it again`,
              [],
              "all_failed",
            ),
          );
        }
        // A short blip costs one retry. A long one is retried less and less often, until lostAfterMs.
        await pause(Math.min(pollMs * 2 ** failures++, MAX_BACKOFF_MS, left));
        continue;
      }
      // detach() or sbx.kill() came while this read was on its way: it is dropped whole.
      if (settled) return;
      if (p.gone) {
        ended = true;
        return fail(new RouterError(`command ${id} has no files in the sandbox on ${box.provider} any more: another wait() without keep removed them, or the sandbox was reset`, [], "bad_request"));
      }
      const got = p.out.length + p.err.length;
      try {
        take(streams.out, p.out);
        take(streams.err, p.err);
        // Ended and nothing more to read: the code was read before the sizes and the output, so this read saw it all.
        const all = p.sizes ? streams.out.offset >= p.sizes.out && streams.err.offset >= p.sizes.err : got === 0;
        if (p.code !== undefined && all) {
          for (const s of [streams.out, streams.err]) {
            const tail = s.decoder.decode();
            if (tail) {
              s.text += tail;
              s.emit?.(tail);
            }
          }
          ended = true;
          if (!opts.keep) await remove();
          return settle(() => resolve({ exitCode: p.code!, stdout: streams.out.text, stderr: streams.err.text, durationMs: Date.now() - started }));
        }
      } catch (error) {
        // onStdout or onStderr threw. Not a failed read: retrying would call it again with later output.
        return fail(error);
      }
      // No exit code and no heartbeat: the command and the script that records its end were stopped from
      // outside. Seen over several reads and seconds, so a slow or just-resumed sandbox doesn't count.
      if (p.code === undefined && !p.alive && got === 0) {
        deadSince ??= Date.now();
        if (++deadReads >= 2 && Date.now() - deadSince >= ORPHAN_CONFIRM_MS) {
          ended = true;
          if (!opts.keep) await remove();
          return fail(
            new RouterError(
              `the command stopped without an exit code on ${box.provider}: nothing of it has run for ${STALE_S} s. Some providers stop what a call left running when the call returns; there, use exec`,
              [],
              "unsupported",
            ),
          );
        }
      } else {
        deadSince = undefined;
        deadReads = 0;
      }
      // More waiting to be read: no pause.
      if (got === 0) await pause(pollMs);
    }
  })().catch(fail);

  track?.({ stop: fail, settled: done.then(() => {}, () => {}) });

  const needStdin = (what: string) => {
    if (!stdin) throw new RouterError(`${what} needs a command started with stdin: true`, [], "bad_request");
  };

  return {
    id,
    wait() {
      listening = true;
      (timer as { ref?: () => void } | undefined)?.ref?.();
      return done;
    },
    detach() {
      fail(new RouterError(`detached from command ${id} on ${box.provider}: it was left running, and attach("${id}") follows it again`, [], "bad_request"));
    },
    write(data) {
      needStdin("write");
      const n = seq++;
      const next = writes.then(async () => {
        if (ended) throw new RouterError("the command has ended: nothing reads its input", [], "bad_request");
        const file = `${d}/w.${n}`;
        await box.writeFile(file, data);
        // Refused after the end or end(). A pipe is written only while the command's side is running: with
        // nothing holding it open the write would wait forever.
        const r = await box.exec(
          D +
            `f=${shq(file)}; if [ -f "$D/code" ] || [ -f "$D/eof" ] || [ ! -e "$D/in" ]; then rm -f "$f"; exit 9; fi; ` +
            `if [ -p "$D/in" ]; then ${FRESH} || { rm -f "$f"; exit 9; }; cat "$f" > "$D/in"; else cat "$f" >> "$D/in"; fi; r=$?; rm -f "$f"; exit $r`,
          { timeoutSeconds: 60 },
        );
        if (r.exitCode === 9) throw new RouterError("the command has ended or its input is closed", [], "bad_request");
        if (r.exitCode !== 0) throw new RouterError(`writing to the command failed on ${box.provider} (exit ${r.exitCode})`, [], "all_failed");
      });
      writes = next.catch(() => {});
      return next;
    },
    end() {
      needStdin("end");
      const next = writes.then(async () => {
        // The command's side sees the file and closes the input: the command reads end-of-file.
        await box.exec(D + `[ -d "$D" ] && [ ! -f "$D/code" ] && : > "$D/eof"; exit 0`, { timeoutSeconds: 60 });
      });
      writes = next.catch(() => {});
      return next;
    },
    async kill() {
      if (ended) return;
      await stopCommand(box, id);
    },
  };
}
