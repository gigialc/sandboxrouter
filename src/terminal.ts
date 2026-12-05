import { RouterError, type ProviderTerminal, type ProviderTerminalOptions } from "./types.js";
import { errorStatus, shq, toBytes } from "./util.js";
import { dirOf, ENCODE, FRESH, ID, NAP, launchCommand, line, stopCommand, type Following, type SpawnBox } from "./spawn.js";
import { innerScript, outerScript, PTY_METHODS, PTY_PL, PTY_PROBE, PTY_PY, RELAY_MARK, shellScript, type PtyMethod } from "./terminal-helper.js";

/** What a terminal needs from a sandbox: `exec` and `writeFile`, and the provider's own terminal where it has one. */
export interface TerminalBox extends SpawnBox {
  terminal?(opts: ProviderTerminalOptions): Promise<ProviderTerminal>;
}

export interface TerminalOptions {
  /** What runs in the terminal, as a shell command. Default: the user's own shell (from the account, then `$SHELL`, then bash, then sh). */
  cmd?: string;
  /** Width in characters (default 80). */
  cols?: number;
  /** Height in lines (default 24). */
  rows?: number;
  cwd?: string;
  /** Set for the command. `TERM` is `xterm-256color` unless given here. */
  env?: Record<string, string>;
  /**
   * Called with the terminal's output as it is read: raw bytes, escape sequences included, in order.
   * A character may be split across two calls, so decode with a streaming decoder or hand the bytes
   * to a terminal emulator. If it throws, `wait()` rejects with what it threw.
   */
  onData?: (bytes: Uint8Array) => void;
  /** How often new output is looked for, in ms, while the terminal is in use (default 50, at least 20). Not used on the native path. */
  pollMs?: number;
  /** `false` keeps bytes on `exec` even where the provider has a terminal of its own. */
  native?: boolean;
  /** How long reads may keep failing before `wait()` gives up, in ms (default 60 000). The terminal is not touched: `attachTerminal(id)` follows it again. */
  lostAfterMs?: number;
  /** Leave the terminal's files in the sandbox after it ends, so `attachTerminal(id)` can replay its last output. Default: removed once `wait()` has the result. */
  keep?: boolean;
}

export type TerminalAttachOptions = Pick<TerminalOptions, "onData" | "pollMs" | "native" | "lostAfterMs" | "keep"> & {
  /** How much of the output already written is replayed first, in bytes from its end (default 65 536). */
  replayBytes?: number;
};

/** A terminal open in a sandbox, started with `terminal`. */
export interface Terminal {
  /** Names the terminal inside its sandbox. Pass it to `attachTerminal` to follow it again. */
  readonly id: string;
  /** How bytes travel right now: over the provider's own terminal connection ("native"), or by `exec` calls ("exec"). */
  readonly path: "native" | "exec";
  /** What holds the pseudo-terminal in the sandbox. */
  readonly pty: PtyMethod;
  /** Type into the terminal. Bytes arrive exactly as given and in the order written: "\x03" is Ctrl-C, "\x04" Ctrl-D. */
  write(data: string | Uint8Array): Promise<void>;
  /** Change the terminal's size. The program in it is told (SIGWINCH), as when a window is resized. */
  resize(cols: number, rows: number): Promise<void>;
  /** Close the terminal and stop everything running in it. The sandbox keeps running. */
  kill(): Promise<void>;
  /**
   * Resolves when the terminal's command has ended and all of its output has been delivered.
   * Rejects when it can no longer be followed: the connection was lost for `lostAfterMs`, the
   * sandbox is gone or was killed, or `detach()` was called.
   */
  wait(): Promise<{ exitCode: number }>;
  /** Stop reading and leave the terminal open in the sandbox. `wait()` rejects; `attachTerminal(id)` follows it again. */
  detach(): void;
}

const DEFAULT_POLL_MS = 50;
const MIN_POLL_MS = 20;
const DEFAULT_LOST_AFTER_MS = 60_000;
const MAX_BACKOFF_MS = 5000;
const READ_BYTES = 256 * 1024;
const DEFAULT_REPLAY_BYTES = 64 * 1024;
/** Input up to this size goes in the command itself, one call. More goes through a file, two calls. */
const INLINE_BYTES = 2048;
/** No heartbeat has to be seen for this long, over at least two reads, before the terminal counts as gone. */
const ORPHAN_CONFIRM_MS = 3000;
/** How long the provider's terminal has to show the relay is running before `exec` is used for good. */
const NATIVE_START_MS = 15_000;
/** How often the native path is checked against the output file, so a connection that went quiet is noticed. */
const NATIVE_WATCH_MS = 5000;
/** After this long without input or output, reads that cannot wait in the sandbox are made less often. */
const BUSY_MS = 2000;
const QUIET_MS = 10_000;

const isPython = (m: PtyMethod) => m === "python3" || m === "python";

function check(opts: { cols?: number; rows?: number; pollMs?: number; lostAfterMs?: number; replayBytes?: number }) {
  for (const k of ["cols", "rows"] as const) {
    const v = opts[k];
    if (v !== undefined && !(Number.isInteger(v) && v >= 1 && v <= 10_000)) throw new RouterError(`${k} must be a whole number from 1 to 10000`, [], "bad_request");
  }
  for (const k of ["pollMs", "lostAfterMs", "replayBytes"] as const) {
    const v = opts[k];
    if (v !== undefined && !(Number.isFinite(v) && v >= 0)) throw new RouterError(`${k} must be a number, 0 or more`, [], "bad_request");
  }
}

/** Whether two calls to this sandbox run at the same time. Asked once per sandbox object. */
const overlapping = new WeakMap<object, Promise<boolean>>();
function execsOverlap(box: TerminalBox): Promise<boolean> {
  let known = overlapping.get(box);
  if (!known) {
    const one = () => box.exec(NAP("0.4"), { timeoutSeconds: 60 }).then(() => Date.now());
    // One after the other, the second ends a whole wait later than the first.
    known = Promise.all([one(), one()]).then(([a, b]) => Math.abs(a - b) < 300, () => false);
    overlapping.set(box, known);
  }
  return known;
}

/**
 * Open a live terminal in the sandbox: a real pseudo-terminal with a shell (or `cmd`) on it, as if
 * sitting at that computer. Prompts, colours, Ctrl-C, full-screen programs and window resizes work.
 *
 * It works on every provider, because it needs only `exec` and `writeFile`: a small program in the
 * sandbox holds the pty (Python 3 where the image has it, else `script`, `socat` or Perl's IO::Pty),
 * writes what the terminal prints to a file and reads what is typed from a named pipe. Output is
 * read by calls that wait in the sandbox until there is something to read, so it arrives one round
 * trip after it is printed. Where the provider has a terminal API of its own, the same bytes travel
 * over that live connection instead, and `exec` takes over again if it drops.
 */
export async function openTerminal(box: TerminalBox, opts: TerminalOptions = {}, track?: (f: Following) => void): Promise<Terminal> {
  check(opts);
  if (opts.cmd !== undefined && !opts.cmd.trim()) throw new RouterError("cmd must not be empty", [], "bad_request");
  const cols = opts.cols ?? 80;
  const rows = opts.rows ?? 24;
  const shell = shellScript(opts.cmd, opts);
  let method!: PtyMethod;
  let stty = true;
  // The pty's owner is the command spawn's launcher runs: it gets the heartbeat, the input pipe and kill() from there.
  const { id } = await launchCommand(box, `exec sh "$D/outer.sh"`, { stdin: true }, {
    probe: PTY_PROBE,
    files: (d, found) => {
      const has = (line(found, "T") ?? "").split(/\s+/);
      const m = PTY_METHODS.find((x) => has.includes(x));
      if (!m) {
        throw new RouterError(
          `a terminal needs python3, script, socat or perl with IO::Pty in the sandbox, and this image on ${box.provider} has none of them; use spawn or exec there`,
          [],
          "unsupported",
        );
      }
      method = m;
      stty = isPython(m) || has.includes("stty");
      return {
        "shell.sh": shell,
        "outer.sh": `D=${shq(d)}\n` + outerScript(d, m, cols, rows),
        method: `${m}${stty ? "" : " nostty"}\n`,
        ...(isPython(m) ? { "pty.py": PTY_PY } : { "inner.sh": innerScript(d, cols, rows) }),
        ...(m === "perl" ? { "pty.pl": PTY_PL } : {}),
      };
    },
  });
  return session(box, id, method, stty, 0, opts, track);
}

/**
 * Follow a terminal again by its id, from any process that can reach the sandbox: the last
 * `replayBytes` of what it printed come first, then it continues live. Once the terminal has ended
 * this needs it to have been opened with `keep`.
 */
export async function attachTerminal(box: TerminalBox, id: string, opts: TerminalAttachOptions = {}, track?: (f: Following) => void): Promise<Terminal> {
  if (!ID.test(id)) throw new RouterError(`bad terminal id "${id}"`, [], "bad_request");
  check(opts);
  const found = await box.exec(
    `D=${shq(dirOf(id))}; [ -s "$D/pid" ] && [ -f "$D/method" ] || exit 3; printf 'P:%s\\nS:%s\\n' "$(cat "$D/method")" "$(wc -c < "$D/out" 2> /dev/null | tr -d ' \\n')"`,
    { timeoutSeconds: 60 },
  );
  const [m, flag] = (line(found.stdout, "P") ?? "").split(/\s+/);
  const method = PTY_METHODS.find((x) => x === m);
  if (found.exitCode !== 0 || !method) throw new RouterError(`no terminal ${id} in this sandbox (it may have ended without keep)`, [], "bad_request");
  const size = Number(line(found.stdout, "S")) || 0;
  return session(box, id, method, flag !== "nostty", Math.max(0, size - Math.floor(opts.replayBytes ?? DEFAULT_REPLAY_BYTES)), opts, track);
}

interface Read {
  code?: number;
  alive: boolean;
  gone: boolean;
  size?: number;
  out: Uint8Array;
}

/** The provider's own terminal, carrying this terminal's bytes. */
interface Native {
  /** "starting" until the relay has answered, then "ready" until bytes flow over it ("live"). "over" is for good. */
  state: "starting" | "ready" | "live" | "over";
  t?: ProviderTerminal;
  marked: boolean;
  over: Promise<void>;
  end(): void;
}

/** Splits what the relay sends into the pieces of output it carries. Before its mark, everything is the provider's shell talking and is dropped. */
function relayParser(onMark: () => void, onBytes: (b: Uint8Array) => void, onEnd: () => void) {
  let buf: Buffer = Buffer.alloc(0);
  let marked = false;
  let left = 0;
  let done = false;
  return (chunk: Uint8Array) => {
    if (done) return;
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    if (!marked) {
      const i = buf.indexOf(RELAY_MARK);
      if (i < 0) {
        buf = buf.subarray(Math.max(0, buf.length - RELAY_MARK.length + 1));
        return;
      }
      marked = true;
      buf = buf.subarray(i + RELAY_MARK.length);
      onMark();
    }
    for (;;) {
      if (left > 0) {
        const n = Math.min(left, buf.length);
        if (!n) return;
        const piece = new Uint8Array(buf.subarray(0, n));
        buf = buf.subarray(n);
        left -= n;
        onBytes(piece);
        continue;
      }
      if (buf.length < 4) return;
      left = buf.readUInt32BE(0);
      buf = buf.subarray(4);
      // An empty piece is the relay's goodbye. One this large is not something it sends.
      if (left === 0 || left > 1 << 20) {
        done = true;
        return onEnd();
      }
    }
  };
}

function session(box: TerminalBox, id: string, method: PtyMethod, stty: boolean, from: number, opts: TerminalAttachOptions, track?: (f: Following) => void): Terminal {
  const d = dirOf(id);
  const D = `D=${shq(d)}; `;
  const fast = Math.max(MIN_POLL_MS, opts.pollMs ?? DEFAULT_POLL_MS);
  const lostAfterMs = opts.lostAfterMs ?? DEFAULT_LOST_AFTER_MS;
  /** The next byte of the output to deliver. */
  let offset = from;
  let delivered = 0;
  let lastActive = Date.now();
  let ended = false;
  let settled = false;
  let seq = 0;
  /** Calls to this sandbox overlap, so a read can wait in the sandbox for output while a write goes in. Unknown at first. */
  let hold = false;
  void execsOverlap(box).then((yes) => (hold = yes));

  let resolve!: (r: { exitCode: number }) => void;
  let reject!: (e: unknown) => void;
  const done = new Promise<{ exitCode: number }>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // A caller that only streams and never calls wait() must not get an unhandled rejection.
  done.catch(() => {});

  let listening = Boolean(opts.onData);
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

  let native: Native | undefined;
  const settle = (how: () => void) => {
    if (settled) return;
    settled = true;
    how();
    native?.end();
    wake?.();
  };
  const fail = (error: unknown) => settle(() => reject(error));

  const deliver = (bytes: Uint8Array) => {
    if (!bytes.length || settled) return;
    offset += bytes.length;
    delivered += bytes.length;
    lastActive = Date.now();
    try {
      opts.onData?.(bytes);
    } catch (error) {
      // Not a failed read: reading again would call it with later output.
      fail(error);
    }
  };

  const decode = (m: string | undefined, text: string): Uint8Array => {
    if (!text) return new Uint8Array(0);
    const hex = m === "xxd" || m === "od";
    // Checked whole, so an answer cut short is read again and never half taken.
    const ok = hex ? text.length % 2 === 0 && /^[0-9a-f]+$/.test(text) : text.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(text);
    if (!ok) throw new RouterError(`reading the terminal failed on ${box.provider}: the answer was cut short or garbled`, [], "all_failed");
    return new Uint8Array(Buffer.from(text, hex ? "hex" : "base64"));
  };

  /**
   * One read of the exit code and the output from `offset`. With `waiting`, the call stays in the
   * sandbox until there is output or the terminal has ended, three seconds at most: looking every
   * `fast` ms for the first second, then five times a second.
   */
  const read = async (waiting: boolean): Promise<Read> => {
    const size = `$(wc -c < "$D/out" 2> /dev/null | tr -d ' \\n')`;
    const steps = Math.max(1, Math.round(1000 / fast));
    const r = await box.exec(
      D +
        `[ -d "$D" ] || { printf 'G:\\nZ:\\n'; exit 0; }; o=${offset}; ` +
        (waiting
          ? `i=0; while [ $i -lt ${steps + 10} ]; do [ -f "$D/code" ] && break; s=${size}; [ "\${s:-0}" -gt "$o" ] && break; ` +
            `if [ $i -lt ${steps} ]; then ${NAP((fast / 1000).toFixed(3))}; else ${NAP("0.2")}; fi; i=$((i + 1)); done; `
          : "") +
        // The code is read first, so output written before it is never missed.
        `c=$(cat "$D/code" 2> /dev/null); s=${size}; a=dead; ${FRESH} && a=alive; ${ENCODE}; ` +
        `printf 'C:%s\\nA:%s\\nM:%s\\nS:%s\\nO:%s\\nZ:\\n' "$c" "$a" "$m" "$s" "$(tail -c +$((o + 1)) "$D/out" 2> /dev/null | head -c ${READ_BYTES} | e)"`,
      { timeoutSeconds: 60 },
    );
    // Z is the last line: without it the answer is not whole.
    if (r.exitCode !== 0 || line(r.stdout, "Z") === undefined) throw new RouterError(`reading the terminal failed on ${box.provider} (exit ${r.exitCode})`, [], "all_failed");
    if (line(r.stdout, "G") !== undefined) return { alive: false, gone: true, out: new Uint8Array(0) };
    const code = line(r.stdout, "C") ?? "";
    const s = line(r.stdout, "S") ?? "";
    const p: Read = {
      ...(/^\d+$/.test(code) ? { code: Number(code) } : {}),
      alive: line(r.stdout, "A") === "alive",
      gone: false,
      ...(/^\d+$/.test(s) ? { size: Number(s) } : {}),
      out: decode(line(r.stdout, "M"), line(r.stdout, "O") ?? ""),
    };
    // Bytes are waiting and none came: the encoder or the read failed in the sandbox. Not the same as nothing new.
    if (p.size !== undefined && p.size > offset && p.out.length === 0) {
      throw new RouterError(`reading the terminal failed on ${box.provider}: ${p.size - offset} bytes are waiting and none were returned`, [], "all_failed");
    }
    return p;
  };

  const remove = () => box.exec(`rm -rf ${shq(d)}`, { timeoutSeconds: 60 }).then(() => {}, () => {});

  const finish = async (code: number) => {
    ended = true;
    // Nothing was ever printed and it failed: the pty's owner did not start. What it said is the reason.
    let why = "";
    if (code !== 0 && delivered === 0 && from === 0) {
      why = await box.exec(`tail -c 600 ${shq(`${d}/err`)} 2> /dev/null`, { timeoutSeconds: 60 }).then((r) => r.stdout.trim().replace(/\s+/g, " "), () => "");
    }
    if (!opts.keep) await remove();
    if (why) return fail(new RouterError(`the terminal could not start on ${box.provider} (${method}, exit ${code}): ${why}`, [], "all_failed"));
    settle(() => resolve({ exitCode: code }));
  };

  // What is done to the terminal, one thing at a time and in the order asked: input, size changes, and the hand-over to the native path.
  type Job = { bytes: Uint8Array; resolve: () => void; reject: (e: unknown) => void } | { run: () => Promise<void>; resolve: () => void; reject: (e: unknown) => void };
  const queue: Job[] = [];
  let working = false;

  const send = async (bytes: Uint8Array) => {
    if (ended) throw new RouterError("the terminal has ended: nothing reads its input", [], "bad_request");
    if (native?.state === "live" && native.t) {
      try {
        await native.t.write(bytes);
      } catch (error) {
        native.end();
        throw new RouterError(`writing to the terminal failed on ${box.provider}: ${error instanceof Error ? error.message : String(error)}`, [], "all_failed");
      }
      lastActive = Date.now();
      return;
    }
    let source: string;
    let file = "";
    if (bytes.length <= INLINE_BYTES) {
      let oct = "";
      for (const b of bytes) oct += "\\" + b.toString(8).padStart(3, "0");
      source = `printf '${oct}'`;
    } else {
      file = `${d}/w.${seq++}`;
      await box.writeFile(file, bytes);
      source = `cat ${shq(file)}`;
    }
    // A pipe is written only while the terminal's side is running: with nothing holding it open the write would wait forever.
    const r = await box.exec(
      D +
        `r=9; if [ ! -f "$D/code" ] && [ -e "$D/in" ]; then if [ -p "$D/in" ]; then ${FRESH} && { ${source} > "$D/in"; r=$?; }; else ${source} >> "$D/in"; r=$?; fi; fi; ` +
        (file ? `rm -f ${shq(file)}; ` : "") +
        `exit $r`,
      { timeoutSeconds: 60 },
    );
    if (r.exitCode === 9) throw new RouterError("the terminal has ended: nothing reads its input", [], "bad_request");
    if (r.exitCode !== 0) throw new RouterError(`writing to the terminal failed on ${box.provider} (exit ${r.exitCode})`, [], "all_failed");
    lastActive = Date.now();
    // The echo is on its way: a read that is pausing looks now.
    wake?.();
  };

  const work = async () => {
    if (working) return;
    working = true;
    try {
      while (queue.length) {
        const first = queue.shift()!;
        const batch = [first];
        let what: Promise<void>;
        if ("run" in first) {
          what = first.run();
        } else {
          // Keys typed while a call was on its way go together in the next one.
          const parts = [first.bytes];
          while (queue.length && "bytes" in queue[0]) {
            const next = queue.shift() as Extract<Job, { bytes: Uint8Array }>;
            batch.push(next);
            parts.push(next.bytes);
          }
          what = send(parts.length === 1 ? first.bytes : new Uint8Array(Buffer.concat(parts)));
        }
        await what.then(
          () => batch.forEach((j) => j.resolve()),
          (error) => batch.forEach((j) => j.reject(error)),
        );
      }
    } finally {
      working = false;
    }
  };
  const enqueue = (job: { bytes: Uint8Array } | { run: () => Promise<void> }) =>
    new Promise<void>((res, rej) => {
      queue.push({ ...job, resolve: res, reject: rej } as Job);
      void work();
    });

  if (box.terminal && opts.native !== false && isPython(method)) {
    let end!: () => void;
    const over = new Promise<void>((res) => (end = res));
    const n: Native = {
      state: "starting",
      marked: false,
      over,
      end: () => {
        if (n.state === "over") return;
        n.state = "over";
        clearTimeout(limit);
        void n.t?.close().catch(() => {});
        end();
        wake?.();
      },
    };
    native = n;
    const limit = setTimeout(() => n.state === "starting" && n.end(), NATIVE_START_MS);
    (limit as { unref?: () => void }).unref?.();
    const ready = () => {
      if (n.state !== "starting" || !n.marked || !n.t) return;
      n.state = "ready";
      clearTimeout(limit);
      wake?.();
    };
    const parse = relayParser(
      () => {
        n.marked = true;
        ready();
      },
      deliver,
      n.end,
    );
    const onData = (bytes: Uint8Array) => {
      if (n.state !== "over") parse(bytes);
    };
    // The relay puts its end of the provider's terminal in raw mode, so the size given here does not matter.
    Promise.resolve()
      .then(() => box.terminal!({ cmd: `exec ${method} ${shq(`${d}/pty.py`)} relay ${shq(d)}`, cols: 80, rows: 24, onData, onClose: n.end }))
      .then((t) => {
        n.t = t;
        if (n.state === "over") void t.close().catch(() => {});
        else ready();
      }, n.end);
  }

  /** Bytes travel over the provider's terminal until it ends or goes quiet. Then the reads below go on from the same byte. */
  const overNative = async (n: Native) => {
    try {
      // After this line the relay sends everything from that byte on, and what is typed goes through it.
      await enqueue({
        run: async () => {
          await n.t!.write(new TextEncoder().encode(`${offset}\n`));
          if (n.state === "ready") n.state = "live";
        },
      });
    } catch {
      return n.end();
    }
    let behindAt = -1;
    while (!settled && n.state === "live") {
      await Promise.race([n.over, pause(NATIVE_WATCH_MS)]);
      if (settled || n.state !== "live") return;
      const r = await box
        .exec(D + `[ -d "$D" ] || { echo S:gone; exit 0; }; printf 'C:%s\\nS:%s\\n' "$(cat "$D/code" 2> /dev/null)" "$(wc -c < "$D/out" 2> /dev/null | tr -d ' \\n')"`, { timeoutSeconds: 60 })
        .catch(() => undefined);
      if (!r || r.exitCode !== 0) continue;
      const s = line(r.stdout, "S") ?? "";
      const behind = s === "gone" || Boolean(line(r.stdout, "C")) || Number(s) > offset;
      // Twice in a row with nothing delivered in between: the connection is not carrying the output.
      if (behind && behindAt === offset) return n.end();
      behindAt = behind ? offset : -1;
    }
  };

  void (async () => {
    let failures = 0;
    let failingSince: number | undefined;
    let goneAnswers = 0;
    let deadSince: number | undefined;
    let deadReads = 0;
    while (!settled) {
      if (native?.state === "ready") {
        await overNative(native);
        continue;
      }
      // While the native path is still being set up nothing waits in the sandbox, so it can take over at once.
      const waiting = hold && native?.state !== "starting";
      const asked = Date.now();
      let p: Read;
      try {
        p = await read(waiting);
        failures = goneAnswers = 0;
        failingSince = undefined;
      } catch (error) {
        if (settled) return;
        const why = error instanceof Error ? error.message : String(error);
        // The provider says there is no such sandbox. Believed the second time in a row.
        const status = errorStatus(error);
        goneAnswers = status === 404 || status === 410 ? goneAnswers + 1 : 0;
        if (goneAnswers >= 2) return fail(new RouterError(`the sandbox is gone on ${box.provider}, and terminal ${id} with it (${why})`, [], "all_failed"));
        const now = Date.now();
        failingSince ??= now;
        const left = failingSince + lostAfterMs - now;
        if (left <= 0) {
          return fail(
            new RouterError(
              `lost the connection to terminal ${id} on ${box.provider}: reading it has failed for ${Math.round((now - failingSince) / 1000)} s (last error: ${why}). ` +
                `The terminal was not closed: attachTerminal("${id}") follows it again`,
              [],
              "all_failed",
            ),
          );
        }
        await pause(Math.min(fast * 2 ** failures++, MAX_BACKOFF_MS, left));
        continue;
      }
      // detach() or sbx.kill() came while this read was on its way: it is dropped whole.
      if (settled) return;
      if (p.gone) {
        ended = true;
        return fail(new RouterError(`terminal ${id} has no files in the sandbox on ${box.provider} any more: another wait() without keep removed them, or the sandbox was reset`, [], "bad_request"));
      }
      deliver(p.out);
      if (settled) return;
      if (p.code !== undefined && (p.size !== undefined ? offset >= p.size : p.out.length === 0)) return finish(p.code);
      // No exit code and no heartbeat: the terminal's side was stopped from outside. Seen over several reads and seconds.
      if (p.code === undefined && !p.alive && p.out.length === 0) {
        deadSince ??= Date.now();
        if (++deadReads >= 2 && Date.now() - deadSince >= ORPHAN_CONFIRM_MS) {
          ended = true;
          if (!opts.keep) await remove();
          return fail(
            new RouterError(`the terminal stopped without an exit code on ${box.provider}: nothing of it has run for 10 s. Some providers stop what a call left running when the call returns`, [], "unsupported"),
          );
        }
      } else {
        deadSince = undefined;
        deadReads = 0;
      }
      // More waiting to be read: no pause.
      if (p.out.length > 0) continue;
      // A read that waited in the sandbox was the pause. Others look often while the terminal is in use, and less when it is quiet.
      const quiet = Date.now() - lastActive;
      const gap = native?.state === "starting" || quiet < BUSY_MS ? fast : quiet < QUIET_MS ? Math.max(fast, 250) : Math.max(fast, 1000);
      if (!waiting) await pause(gap);
      else if (Date.now() - asked < fast) await pause(fast);
    }
  })().catch(fail);

  track?.({ stop: fail, settled: done.then(() => {}, () => {}) });

  return {
    id,
    pty: method,
    get path() {
      return native?.state === "live" ? ("native" as const) : ("exec" as const);
    },
    wait() {
      listening = true;
      (timer as { ref?: () => void } | undefined)?.ref?.();
      return done;
    },
    detach() {
      fail(new RouterError(`detached from terminal ${id} on ${box.provider}: it was left open, and attachTerminal("${id}") follows it again`, [], "bad_request"));
    },
    write(data) {
      // Copied: the caller may reuse its buffer before this is sent.
      const bytes = typeof data === "string" ? toBytes(data) : new Uint8Array(data);
      if (!bytes.length) return Promise.resolve();
      return enqueue({ bytes });
    },
    async resize(cols, rows) {
      check({ cols, rows });
      return enqueue({
        run: async () => {
          if (ended) throw new RouterError("the terminal has ended", [], "bad_request");
          if (!stty) throw new RouterError(`resize needs stty in the sandbox, and this image on ${box.provider} does not have it`, [], "unsupported");
          const r = await box.exec(
            D +
              `[ -d "$D" ] && [ ! -f "$D/code" ] || exit 9; ` +
              (isPython(method)
                ? // The pty's owner reads this before it passes on anything typed after it.
                  `printf 'r %s %s\\n' ${cols} ${rows} >> "$D/ctl"`
                : // No owner of ours to ask: the size is set on the pty itself, by name.
                  `t=$(cat "$D/tty" 2> /dev/null); [ -n "$t" ] && stty rows ${rows} cols ${cols} < "$t"`),
            { timeoutSeconds: 60 },
          );
          if (r.exitCode === 9) throw new RouterError("the terminal has ended", [], "bad_request");
          if (r.exitCode !== 0) throw new RouterError(`resizing the terminal failed on ${box.provider} (exit ${r.exitCode}): ${r.stderr.trim().split("\n").pop() ?? ""}`, [], "all_failed");
        },
      });
    },
    async kill() {
      if (ended) return;
      await stopCommand(box, id);
    },
  };
}
