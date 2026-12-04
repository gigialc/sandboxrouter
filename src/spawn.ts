import { randomUUID } from "node:crypto";
import { RouterError, type ExecOptions, type ExecResult } from "./types.js";
import { shq } from "./util.js";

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
  /** Called with each piece of stdout as it is read. Pieces arrive in order, about every `pollMs`. */
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  /** How often the output is read, in ms (default 500, at least 50). */
  pollMs?: number;
  /**
   * Leave the command's files in the sandbox after it ends, so `attach(id)` can replay it later,
   * from another process too. Default: removed once `wait()` has the result.
   */
  keep?: boolean;
}

export type AttachOptions = Pick<SpawnOptions, "onStdout" | "onStderr" | "pollMs" | "keep">;

/** A command running in a sandbox, started with `spawn`. */
export interface Spawned {
  /** Names the command inside its sandbox. Pass it to `attach` to follow the command again. */
  readonly id: string;
  /** Resolves when the command has ended and all of its output has been read. */
  wait(): Promise<ExecResult>;
  /** Send bytes to the command's standard input. Needs `stdin: true`. Writes arrive in the order made. */
  write(data: string | Uint8Array): Promise<void>;
  /** Close standard input: the command reads end-of-file. */
  end(): Promise<void>;
  /** Stop the command and what it started: SIGTERM, then SIGKILL two seconds later. The sandbox keeps running. */
  kill(): Promise<void>;
}

const DEFAULT_POLL_MS = 500;
const MIN_POLL_MS = 50;
/** Bytes of each stream read per poll. More is read on the next one. */
const READ_BYTES = 256 * 1024;
const ID = /^[a-z0-9]{6,32}$/;
const dirOf = (id: string) => `/tmp/sr-run-${id}`;

async function sh(box: SpawnBox, what: string, cmd: string, timeoutSeconds = 60): Promise<string> {
  const r = await box.exec(cmd, { timeoutSeconds });
  if (r.exitCode !== 0) {
    const detail = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ");
    throw new RouterError(`${what} failed on ${box.provider} (exit ${r.exitCode})${detail ? `: ${detail}` : ""}`, [], "all_failed");
  }
  return r.stdout;
}

/**
 * Start a command and stay in touch with it: its output arrives while it runs, bytes can be written
 * to its standard input, and it can be stopped without stopping the sandbox. `exec` is the simpler
 * call for a command that just runs to its end.
 *
 * It works on every provider because it uses only `exec` and `writeFile`: the command runs detached
 * in the sandbox with its output going to files, input coming from a named pipe, and this process
 * reading the files on an interval. So output is delivered in pieces about every `pollMs`, not byte
 * by byte, and the sandbox needs `sh`, `mkfifo`, `tail` and `base64` (stock images have them).
 */
export async function spawnCommand(box: SpawnBox, cmd: string, opts: SpawnOptions = {}): Promise<Spawned> {
  const id = randomUUID().replace(/-/g, "").slice(0, 12);
  const d = dirOf(id);
  const lines = [
    ...Object.entries(opts.env ?? {}).map(([k, v]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new RouterError(`bad env name "${k}"`, [], "bad_request");
      return `export ${k}=${shq(v)}`;
    }),
    ...(opts.cwd ? [`cd ${shq(opts.cwd)} || exit 127`] : []),
    cmd,
  ];
  // The launcher outlives the command so it can record the exit code. The command gets its own
  // process group where the image has setsid, so kill reaches everything it started.
  const launcher = [
    "#!/bin/sh",
    `D=${shq(d)}`,
    // Its own pid: while it is alive the exit code is still coming.
    `echo $$ > "$D/run"`,
    opts.stdin
      ? // A named pipe reads end-of-file when its last writer closes. A holder keeps it open between writes.
        `mkfifo "$D/in" && { sleep 2147483647 > "$D/in" & echo $! > "$D/hold"; }`
      : ":",
    `IN=${opts.stdin ? '"$D/in"' : "/dev/null"}`,
    `if command -v setsid > /dev/null 2>&1; then setsid sh "$D/cmd.sh" < "$IN" > "$D/out" 2> "$D/err" & echo g > "$D/group"; else sh "$D/cmd.sh" < "$IN" > "$D/out" 2> "$D/err" & fi`,
    `echo $! > "$D/pid"`,
    `wait $!`,
    `echo $? > "$D/code.tmp" && mv "$D/code.tmp" "$D/code"`,
    `[ -f "$D/hold" ] && kill "$(cat "$D/hold")" 2> /dev/null`,
    "exit 0",
  ];
  await sh(box, "preparing the command", `mkdir -p ${shq(d)} && : > ${shq(`${d}/out`)} && : > ${shq(`${d}/err`)}`);
  await box.writeFile(`${d}/cmd.sh`, lines.join("\n") + "\n");
  await box.writeFile(`${d}/run.sh`, launcher.join("\n") + "\n");
  // Detached from this exec in every way a shell allows, so it keeps running after the call returns.
  await sh(
    box,
    "starting the command",
    `if command -v setsid > /dev/null 2>&1; then setsid nohup sh ${shq(`${d}/run.sh`)} > /dev/null 2>&1 < /dev/null & else nohup sh ${shq(`${d}/run.sh`)} > /dev/null 2>&1 < /dev/null & fi; ` +
      // The pid file is the sign the command was started.
      `i=0; while [ ! -s ${shq(`${d}/pid`)} ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done; [ -s ${shq(`${d}/pid`)} ]`,
  );
  return follow(box, id, opts, opts.stdin === true);
}

/**
 * Follow a command started with `spawn` again, by its id: its output is replayed from the start,
 * then continues. From another process this needs the command to have been started with `keep`
 * once it has ended. `write` and `end` work when it was started with `stdin`.
 */
export async function attachCommand(box: SpawnBox, id: string, opts: AttachOptions = {}): Promise<Spawned> {
  if (!ID.test(id)) throw new RouterError(`bad command id "${id}"`, [], "bad_request");
  const found = await box.exec(`[ -s ${shq(`${dirOf(id)}/pid`)} ] && { [ -p ${shq(`${dirOf(id)}/in`)} ] && echo stdin || echo plain; }`, { timeoutSeconds: 60 });
  if (found.exitCode !== 0) throw new RouterError(`no command ${id} in this sandbox (it may have ended without keep)`, [], "bad_request");
  return follow(box, id, opts, found.stdout.includes("stdin"));
}

function follow(box: SpawnBox, id: string, opts: AttachOptions, stdin: boolean): Spawned {
  const d = dirOf(id);
  const pollMs = Math.max(MIN_POLL_MS, opts.pollMs ?? DEFAULT_POLL_MS);
  const started = Date.now();
  const streams = {
    out: { offset: 0, text: "", decoder: new TextDecoder(), emit: opts.onStdout },
    err: { offset: 0, text: "", decoder: new TextDecoder(), emit: opts.onStderr },
  };
  let stopped = false;
  let writes: Promise<void> = Promise.resolve();
  let seq = 0;

  const take = (s: (typeof streams)["out"], b64: string): number => {
    if (!b64) return 0;
    const bytes = Buffer.from(b64, "base64");
    s.offset += bytes.length;
    // A streaming decoder: a character split across two reads comes out whole.
    const text = s.decoder.decode(bytes, { stream: true });
    if (text) {
      s.text += text;
      s.emit?.(text);
    }
    return bytes.length;
  };

  /** One read of both streams and the exit code. The code is read first, so output written before it is never missed. */
  const poll = async (): Promise<{ code?: number; read: number; alive: boolean }> => {
    const part = (f: string, offset: number) => `tail -c +${offset + 1} ${shq(`${d}/${f}`)} 2> /dev/null | head -c ${READ_BYTES} | base64 | tr -d '\\n'`;
    const r = await box.exec(
      `c=$(cat ${shq(`${d}/code`)} 2> /dev/null); a=dead; kill -0 "$(cat ${shq(`${d}/run`)} 2> /dev/null)" 2> /dev/null && a=alive; ` +
        `printf 'C:%s\\nA:%s\\nO:%s\\nE:%s\\n' "$c" "$a" "$(${part("out", streams.out.offset)})" "$(${part("err", streams.err.offset)})"`,
      { timeoutSeconds: 60 },
    );
    const field = (k: string) => new RegExp(`^${k}:(.*)$`, "m").exec(r.stdout)?.[1]?.trim() ?? "";
    if (r.exitCode !== 0 || !/^C:/m.test(r.stdout)) throw new RouterError(`reading the command's output failed on ${box.provider} (exit ${r.exitCode})`, [], "all_failed");
    const read = take(streams.out, field("O")) + take(streams.err, field("E"));
    const code = field("C");
    return { ...(code !== "" ? { code: Number(code) } : {}), read, alive: field("A") !== "dead" };
  };

  const done = (async (): Promise<ExecResult> => {
    let failures = 0;
    let orphaned = 0;
    for (;;) {
      let p: Awaited<ReturnType<typeof poll>>;
      try {
        p = await poll();
        failures = 0;
      } catch (error) {
        // One lost read is retried. A sandbox that is gone fails every read.
        if (++failures >= 5) throw error;
        await new Promise((res) => setTimeout(res, pollMs));
        continue;
      }
      // Ended and nothing more to read: the code was read before the output, so this read saw it all.
      if (p.code !== undefined && p.read === 0) {
        for (const s of [streams.out, streams.err]) {
          const tail = s.decoder.decode();
          if (tail) {
            s.text += tail;
            s.emit?.(tail);
          }
        }
        stopped = true;
        if (!opts.keep) await box.exec(`rm -rf ${shq(d)}`, { timeoutSeconds: 60 }).catch(() => {});
        return { exitCode: p.code, stdout: streams.out.text, stderr: streams.err.text, durationMs: Date.now() - started };
      }
      // No exit code and nothing left running to write one: the command was stopped from outside.
      // Seen twice in a row, so the moment between the command ending and its code being written doesn't count.
      orphaned = p.code === undefined && !p.alive && p.read === 0 ? orphaned + 1 : 0;
      if (orphaned >= 2) {
        stopped = true;
        throw new RouterError(
          `the command stopped without an exit code on ${box.provider}: its process is gone. Some providers stop what a call left running when the call returns; there, use exec`,
          [],
          "unsupported",
        );
      }
      // More waiting to be read: no pause.
      if (p.read === 0) await new Promise((res) => setTimeout(res, pollMs));
    }
  })();
  // A caller that only streams and never calls wait() must not get an unhandled rejection.
  done.catch(() => {});

  const needStdin = (what: string) => {
    if (!stdin) throw new RouterError(`${what} needs a command started with stdin: true`, [], "bad_request");
  };

  return {
    id,
    wait: () => done,
    write(data) {
      needStdin("write");
      const n = seq++;
      const next = writes.then(async () => {
        if (stopped) throw new RouterError("the command has ended: nothing reads its input", [], "bad_request");
        const file = `${d}/w.${n}`;
        await box.writeFile(file, data);
        // Opening the pipe would wait forever once nothing reads it, so the write is refused after the end.
        const r = await box.exec(`if [ -f ${shq(`${d}/code`)} ] || [ ! -f ${shq(`${d}/hold`)} ]; then rm -f ${shq(file)}; exit 9; fi; cat ${shq(file)} > ${shq(`${d}/in`)} && rm -f ${shq(file)}`, { timeoutSeconds: 60 });
        if (r.exitCode === 9) throw new RouterError("the command has ended or its input is closed", [], "bad_request");
        if (r.exitCode !== 0) throw new RouterError(`writing to the command failed on ${box.provider} (exit ${r.exitCode})`, [], "all_failed");
      });
      writes = next.catch(() => {});
      return next;
    },
    end() {
      needStdin("end");
      const next = writes.then(async () => {
        // The holder was the pipe's last writer: with it gone the command reads end-of-file.
        await box.exec(`if [ -f ${shq(`${d}/hold`)} ]; then kill "$(cat ${shq(`${d}/hold`)})" 2> /dev/null; rm -f ${shq(`${d}/hold`)}; fi`, { timeoutSeconds: 60 });
      });
      writes = next.catch(() => {});
      return next;
    },
    async kill() {
      if (stopped) return;
      // The group when the command has its own. Without setsid: the command first and then its children,
      // listed beforehand, so the shell cannot run its next line once the child it waited on is gone. No "--" before the
      // group: dash's kill does not take it, and with the signal named first a negative pid is a group in every sh.
      const signal = (s: string) =>
        `p=$(cat ${shq(`${d}/pid`)} 2> /dev/null); [ -n "$p" ] && { if [ -f ${shq(`${d}/group`)} ]; then kill -${s} "-$p" 2> /dev/null; else { c=$(command -v pgrep > /dev/null 2>&1 && pgrep -P "$p"); kill -${s} "$p"; [ -n "$c" ] && kill -${s} $c; } 2> /dev/null; fi; }`;
      await box
        .exec(`[ -f ${shq(`${d}/code`)} ] && exit 0; ${signal("TERM")}; i=0; while [ ! -f ${shq(`${d}/code`)} ] && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done; [ -f ${shq(`${d}/code`)} ] || { ${signal("KILL")}; }; exit 0`, { timeoutSeconds: 60 })
        .catch(() => {});
    },
  };
}
