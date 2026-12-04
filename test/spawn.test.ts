import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Router } from "../src/router.js";
import { ProviderError, RouterError, type ExecOptions, type ExecResult, type Provider, type ProviderId, type ProviderSandbox } from "../src/types.js";

const made: string[] = [];
/** Every command folder a test made, so none is left in /tmp. Removing a folder also stops its command. */
const runs = new Set<string>();
afterAll(() => [...made, ...runs].forEach((d) => rmSync(d, { recursive: true, force: true })));

/** The shell the sandbox runs, as `sh`. SPAWN_TEST_SH=/bin/dash checks the scripts against a strict POSIX shell. */
const SH = process.env.SPAWN_TEST_SH ?? "/bin/sh";
const shDir = mkdtempSync(join(tmpdir(), "sr-sh-"));
made.push(shDir);
symlinkSync(SH, join(shDir, "sh"));
const PATH = [shDir, process.env.PATH ?? ""].join(delimiter);

/** A sandbox that is a real folder on this machine, so sh, mkfifo, tail and base64 really run. */
class LocalBox implements ProviderSandbox {
  readonly home = mkdtempSync(join(tmpdir(), "sr-box-"));
  /** How many commands were run. */
  calls = 0;
  /** Put before every command, as shell. */
  prefix = "";
  /** The only folder commands are looked up in, when set. */
  path?: string;
  /** When it returns an error, the call fails with it and nothing runs. */
  down?: (cmd: string) => Error | undefined;
  /** Changes what a command printed. */
  mangle?: (stdout: string) => string;
  failWrite?: (path: string) => boolean;
  dead = false;
  constructor(readonly nativeId: string) {
    made.push(this.home);
  }
  exec(cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const started = Date.now();
    this.calls++;
    for (const m of cmd.matchAll(/\/tmp\/sr-run-[a-z0-9]+/g)) runs.add(m[0]);
    if (this.dead) return Promise.reject(new ProviderError("e2b", "sandbox not found", 404));
    const error = this.down?.(cmd);
    if (error) return Promise.reject(error);
    return new Promise((resolve) => {
      const env = { ...process.env, PATH: this.path ?? PATH };
      execFile(SH, ["-c", this.prefix + cmd], { cwd: opts.cwd ?? this.home, env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ exitCode: code, stdout: this.mangle ? this.mangle(stdout) : stdout, stderr, durationMs: Date.now() - started });
      });
    });
  }
  async writeFile(path: string, content: string | Uint8Array) {
    if (this.failWrite?.(path)) throw new Error("disk full");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  async readFile(path: string) {
    return new Uint8Array(readFileSync(path));
  }
  async kill() {
    this.dead = true;
  }
}

class LocalProvider implements Provider {
  boxes: LocalBox[] = [];
  constructor(readonly id: ProviderId) {}
  configured() {
    return true;
  }
  async create() {
    const box = new LocalBox(`${this.id}-${this.boxes.length + 1}`);
    this.boxes.push(box);
    return box;
  }
  async connect(id: string) {
    const box = this.boxes.find((b) => b.nativeId === id);
    if (!box) throw new Error(`no sandbox ${id}`);
    return box;
  }
}

const sandbox = async () => {
  const p = new LocalProvider("e2b");
  const sbx = await new Router({ providers: [p], ledger: false, verified: [], failing: [], billedVsList: {} }).create({});
  return { sbx, home: p.boxes[0].home, box: p.boxes[0] };
};
const gone = async (sbx: { exec(cmd: string): Promise<ExecResult> }, id: string) => (await sbx.exec(`[ -e /tmp/sr-run-${id} ] && echo there || echo gone`)).stdout.trim();
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const dir = (id: string) => `/tmp/sr-run-${id}`;
const pidIn = (id: string, file: string) => Number(readFileSync(join(dir(id), file), "utf8").trim());
const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Processes started from the command's folder: its launcher, the supervisor and input feeder beside it, and the command. */
const processesOf = (id: string) =>
  execFileSync("ps", ["-A", "-o", "pid=,args="], { encoding: "utf8" })
    .split("\n")
    .filter((l) => l.includes(dir(id)));
const until = async (what: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!what() && Date.now() < end) await sleep(50);
  return what();
};

const TOOLS = ["sh", "cat", "date", "head", "mkdir", "mv", "rm", "sleep", "tail", "tr", "wc", "base64", "openssl", "xxd", "od", "mkfifo", "nohup", "pgrep", "setsid", "sed", "basename", "printf"];
/** A folder holding every tool but the named ones, to stand for an image that lacks them. */
const binWithout = (...missing: string[]) => {
  const bin = mkdtempSync(join(tmpdir(), "sr-bin-"));
  made.push(bin);
  for (const tool of TOOLS.filter((t) => !missing.includes(t))) {
    const at = PATH.split(delimiter).map((p) => join(p, tool)).find((p) => existsSync(p));
    if (at) symlinkSync(at, join(bin, tool));
  }
  return bin;
};

describe("spawn: a command you stay in touch with", () => {
  it("delivers output while the command runs, both streams, with its exit code, cwd and env", async () => {
    const { sbx, home } = await sandbox();
    mkdirSync(join(home, "sub"));
    const seen: string[] = [];
    const cmd = await sbx.spawn(`echo "one in $(basename "$PWD") for $WHO"; sleep 0.6; echo two; echo oops >&2; exit 7`, {
      cwd: join(home, "sub"),
      env: { WHO: "it's me" },
      pollMs: 50,
      onStdout: (s) => seen.push(s),
    });
    const r = await cmd.wait();
    expect(r).toMatchObject({ exitCode: 7, stdout: "one in sub for it's me\ntwo\n", stderr: "oops\n" });
    expect(seen.join("")).toBe(r.stdout);
    // The first line arrived while the command was running: before it printed the second.
    expect(seen.length).toBeGreaterThan(1);
    expect(seen[0]).toBe("one in sub for it's me\n");
    expect(await gone(sbx, cmd.id)).toBe("gone");
  });

  it("writes to standard input in order, and end() gives the command end-of-file", async () => {
    const { sbx } = await sandbox();
    const cmd = await sbx.spawn(`while IFS= read -r line; do echo "got: $line"; done; echo eof`, { stdin: true, pollMs: 50 });
    void cmd.write("first\n");
    void cmd.write(new TextEncoder().encode("second ✓\n"));
    await cmd.write("third\n");
    await cmd.end();
    const r = await cmd.wait();
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("got: first\ngot: second ✓\ngot: third\neof\n");
    await expect(cmd.write("late\n")).rejects.toThrow(/has ended/);
  });

  it("keeps a multi-byte character whole when it is split across two reads, and carries large output", async () => {
    const { sbx } = await sandbox();
    // 700 KB of three-byte characters: several reads of 256 KB, none aligned to a character.
    const cmd = await sbx.spawn(`i=0; while [ $i -lt 7 ]; do head -c 100000 /dev/zero | tr '\\0' 'x' | sed 's/x/€/g' | head -c 99999; i=$((i+1)); done`, { pollMs: 50 });
    const r = await cmd.wait();
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("€".repeat(33333 * 7));
  }, 30_000);

  it("kill stops the command and what it started, and the sandbox keeps working", async () => {
    const { sbx } = await sandbox();
    const cmd = await sbx.spawn(`echo started; sleep 300; echo never`, { pollMs: 50 });
    await new Promise((res) => setTimeout(res, 300));
    const t = Date.now();
    await cmd.kill();
    const r = await cmd.wait();
    expect(Date.now() - t).toBeLessThan(5000);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toBe("started\n");
    expect((await sbx.exec("echo alive")).stdout.trim()).toBe("alive");
    await cmd.kill();
  });

  it("refuses input to a command started without stdin, which reads end-of-file at once", async () => {
    const { sbx } = await sandbox();
    const cmd = await sbx.spawn(`cat; echo done`, { pollMs: 50 });
    expect(() => cmd.write("x")).toThrow(RouterError);
    expect(() => cmd.end()).toThrow(/stdin: true/);
    expect((await cmd.wait()).stdout).toBe("done\n");
    await expect(sbx.spawn("true", { env: { "BAD NAME": "x" } })).rejects.toThrow(/bad env name/);
  });

  it("attach replays a command from the start and can still write to it", async () => {
    const { sbx } = await sandbox();
    const first = await sbx.spawn(`echo ready; read -r a; echo "a=$a"`, { stdin: true, keep: true, pollMs: 50 });
    await new Promise((res) => setTimeout(res, 300));

    const seen: string[] = [];
    const again = await sbx.attach(first.id, { pollMs: 50, keep: true, onStdout: (s) => seen.push(s) });
    await again.write("hello\n");
    const [a, b] = await Promise.all([first.wait(), again.wait()]);
    expect(a.stdout).toBe("ready\na=hello\n");
    expect(b.stdout).toBe(a.stdout);
    expect(seen.join("")).toBe(a.stdout);

    // Kept: it can be read again after it ended. Without keep the next wait removes it.
    const later = await sbx.attach(first.id, { pollMs: 50 });
    expect((await later.wait()).stdout).toBe(a.stdout);
    expect(await gone(sbx, first.id)).toBe("gone");
    await expect(sbx.attach(first.id)).rejects.toThrow(/no command/);
    await expect(sbx.attach("../../etc")).rejects.toThrow(/bad command id/);
  });

  it("rejects timing options that are not numbers", async () => {
    const { sbx } = await sandbox();
    await expect(sbx.spawn("true", { pollMs: NaN })).rejects.toThrow(/pollMs must be/);
    await expect(sbx.attach("abcdef123456", { lostAfterMs: -1 })).rejects.toThrow(/lostAfterMs must be/);
  });
});

describe("spawn: knowing the command is running without seeing its processes", () => {
  it("follows, writes to, ends and kills a command when no later call can see its pid", async () => {
    const { sbx, box } = await sandbox();
    // Every call after the start is in another pid namespace: signalling or probing any pid fails.
    box.prefix = "kill() { return 1; }\n";
    const cmd = await sbx.spawn(`read -r a; echo "a=$a"; sleep 1; cat; echo done`, { stdin: true, pollMs: 50 });
    await cmd.write("hello\n");
    await sleep(1200);
    await cmd.write("more\n");
    await cmd.end();
    expect(await cmd.wait()).toMatchObject({ exitCode: 0, stdout: "a=hello\nmore\ndone\n" });

    const long = await sbx.spawn(`echo started; sleep 300; echo never`, { pollMs: 50, keep: true });
    await sleep(300);
    const pid = pidIn(long.id, "pid");
    await long.kill();
    const r = await long.wait();
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toBe("started\n");
    expect(running(pid)).toBe(false);
  }, 20_000);

  it("rejects, and leaves nothing running, when the command's launcher is stopped from outside", async () => {
    const { sbx } = await sandbox();
    const cmd = await sbx.spawn(`echo started; sleep 300`, { stdin: true, pollMs: 50 });
    await sleep(300);
    const [launcher, supervisor, command] = [pidIn(cmd.id, "run"), pidIn(cmd.id, "sup"), pidIn(cmd.id, "pid")];
    expect([launcher, supervisor, command].every(running)).toBe(true);
    process.kill(launcher, "SIGKILL");
    await expect(cmd.wait()).rejects.toThrow(/stopped without an exit code/);
    // The supervisor saw the launcher go, stopped the command and ended.
    expect([launcher, supervisor, command].some(running)).toBe(false);
    expect(processesOf(cmd.id)).toEqual([]);
    expect(await gone(sbx, cmd.id)).toBe("gone");
  }, 40_000);
});

describe("spawn: a connection that fails", () => {
  it("rides out a run of failed reads and still returns everything", async () => {
    const { sbx, box } = await sandbox();
    const cmd = await sbx.spawn(`echo a; sleep 0.5; echo b; exit 3`, { pollMs: 50 });
    let failed = 0;
    box.down = () => (failed < 6 ? (failed++, new Error("socket hang up")) : undefined);
    expect(await cmd.wait()).toMatchObject({ exitCode: 3, stdout: "a\nb\n" });
    expect(failed).toBe(6);
  }, 20_000);

  it("rejects after lostAfterMs of failed reads, saying attach resumes, and attach does", async () => {
    const { sbx, box } = await sandbox();
    const cmd = await sbx.spawn(`echo a; sleep 2; echo b`, { pollMs: 50, lostAfterMs: 600 });
    await sleep(200);
    const callsBefore = box.calls;
    box.down = () => new Error("socket hang up");
    const t = Date.now();
    const error = await cmd.wait().then(
      () => undefined,
      (e) => e,
    );
    expect(error).toBeInstanceOf(RouterError);
    expect(error.message).toMatch(/lost the connection/);
    expect(error.message).toContain(`attach("${cmd.id}")`);
    expect(error.message).toContain("socket hang up");
    expect(Date.now() - t).toBeGreaterThanOrEqual(590);
    // Backed off: 50, 100, 200, 250 ms and a last try, not one read every 50 ms.
    expect(box.calls - callsBefore).toBeLessThanOrEqual(6);

    box.down = undefined;
    const again = await sbx.attach(cmd.id, { pollMs: 50 });
    expect(await again.wait()).toMatchObject({ exitCode: 0, stdout: "a\nb\n" });
  }, 20_000);

  it("reads again, and loses nothing, when an answer is cut short", async () => {
    const { sbx, box } = await sandbox();
    // Every answer ends right after the exit code: no output, no last line.
    box.mangle = (stdout) => (stdout.includes("\nO:") ? stdout.slice(0, stdout.indexOf("\nO:") + 3) : stdout);
    const cmd = await sbx.spawn(`echo hello; echo oops >&2`, { pollMs: 50 });
    setTimeout(() => (box.mangle = undefined), 500);
    expect(await cmd.wait()).toMatchObject({ exitCode: 0, stdout: "hello\n", stderr: "oops\n" });
  }, 20_000);

  it("rejects with what onStdout threw, at once, and does not call it again", async () => {
    const { sbx } = await sandbox();
    let called = 0;
    const cmd = await sbx.spawn(`echo a; sleep 0.3; echo b; sleep 30`, {
      pollMs: 50,
      onStdout: () => {
        called++;
        throw new Error("my callback broke");
      },
    });
    await expect(cmd.wait()).rejects.toThrow("my callback broke");
    await sleep(600);
    expect(called).toBe(1);
    await cmd.kill();
  }, 20_000);
});

describe("spawn: stopping the reads", () => {
  it("detach stops reading and leaves the command running, to be attached again", async () => {
    const { sbx, box } = await sandbox();
    const cmd = await sbx.spawn(`echo started; sleep 300`, { pollMs: 50 });
    const waiting = cmd.wait();
    await sleep(300);
    cmd.detach();
    await expect(waiting).rejects.toThrow(new RegExp(`detached.*attach\\("${cmd.id}"\\)`));
    await sleep(200);
    const calls = box.calls;
    await sleep(400);
    expect(box.calls).toBe(calls);
    const pid = pidIn(cmd.id, "pid");
    expect(running(pid)).toBe(true);

    const seen: string[] = [];
    const again = await sbx.attach(cmd.id, { pollMs: 50, onStdout: (s) => seen.push(s) });
    await until(() => seen.length > 0);
    expect(seen.join("")).toBe("started\n");
    // The first handle can still stop it.
    await cmd.kill();
    expect((await again.wait()).exitCode).not.toBe(0);
    expect(running(pid)).toBe(false);
  }, 20_000);

  it("sbx.kill() stops reading: wait() rejects and no more calls are made", async () => {
    const { sbx, box } = await sandbox();
    const cmd = await sbx.spawn(`sleep 300`, { pollMs: 50 });
    const attached = await sbx.attach(cmd.id, { pollMs: 50 });
    await sleep(200);
    await sbx.kill();
    await expect(cmd.wait()).rejects.toThrow(/was killed/);
    await expect(attached.wait()).rejects.toThrow(/was killed/);
    await sleep(200);
    const calls = box.calls;
    await sleep(400);
    expect(box.calls).toBe(calls);
  }, 20_000);

  it("stops at once when the provider says the sandbox is gone", async () => {
    const { sbx, box } = await sandbox();
    const cmd = await sbx.spawn(`sleep 300`, { pollMs: 50 });
    await sleep(200);
    // Gone without kill() being called here: stopped from another process, or expired.
    box.dead = true;
    const t = Date.now();
    await expect(cmd.wait()).rejects.toThrow(/sandbox is gone/);
    expect(Date.now() - t).toBeLessThan(5000);
    const calls = box.calls;
    await sleep(400);
    expect(box.calls).toBe(calls);
  }, 20_000);

  it("lets the process end: a dropped handle and a detached one hold no timer", async () => {
    const started = Date.now();
    const out = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, ["--import", "tsx", "test/fixtures/spawn-drop.ts"], { timeout: 15_000 }, (error, stdout, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout)));
    });
    const { ids, detached } = JSON.parse(out) as { ids: string[]; detached: string };
    ids.forEach((id) => runs.add(dir(id)));
    expect(detached).toMatch(/detached/);
    // Both commands sleep for 20 s. The process did not wait for them.
    expect(Date.now() - started).toBeLessThan(12_000);
    expect(ids.every((id) => running(pidIn(id, "pid")))).toBe(true);
    // Removing a command's folder stops it: nothing is left for the 20 s.
    const pids = ids.flatMap((id) => [pidIn(id, "pid"), pidIn(id, "sup"), pidIn(id, "run")]);
    ids.forEach((id) => rmSync(dir(id), { recursive: true, force: true }));
    expect(await until(() => !pids.some(running))).toBe(true);
  }, 30_000);
});

describe("spawn: images that lack a tool", () => {
  const bytes = `printf 'caf\\303\\251 \\342\\202\\254\\n'; head -c 70000 /dev/zero | tr '\\0' 'x'; echo err >&2`;
  const expected = "café €\n" + "x".repeat(70000);

  for (const [encoder, missing] of [
    ["openssl", ["base64"]],
    ["xxd", ["base64", "openssl"]],
    ["od", ["base64", "openssl", "xxd"]],
  ] as const) {
    it(`reads output with ${encoder} when the image has no ${missing.join(" or ")}`, async () => {
      const { sbx, box } = await sandbox();
      box.path = binWithout(...missing);
      expect((await sbx.exec("command -v base64 || echo none")).stdout.trim()).toBe("none");
      const r = await (await sbx.spawn(bytes, { pollMs: 50 })).wait();
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe(expected);
      expect(r.stderr).toBe("err\n");
    }, 20_000);
  }

  it("names the missing tool, and makes nothing, when output cannot be read at all", async () => {
    const { sbx, box } = await sandbox();
    const before = runs.size;
    box.path = binWithout("base64", "openssl", "xxd", "od");
    const error = await sbx.spawn("echo hi").then(
      () => undefined,
      (e) => e,
    );
    expect(error).toBeInstanceOf(RouterError);
    expect(error.code).toBe("unsupported");
    expect(error.message).toMatch(/needs one of base64, openssl, xxd, od/);
    box.path = binWithout("tail", "wc");
    await expect(sbx.spawn("echo hi")).rejects.toThrow(/needs tail and wc in the sandbox/);
    // Refused before the command's folder was made.
    for (const d of [...runs].slice(before)) expect(existsSync(d)).toBe(false);
  });

  it("ends when the command ends by itself, where input goes through a plain file", async () => {
    const { sbx, box } = await sandbox();
    box.path = binWithout("mkfifo");
    const cmd = await sbx.spawn(`read -r line; echo "got: $line"; exit 4`, { stdin: true, pollMs: 50 });
    await cmd.write("only\n");
    const r = await cmd.wait();
    expect(r.exitCode).toBe(4);
    expect(r.stdout).toBe("got: only\n");
    expect(await until(() => processesOf(cmd.id).length === 0)).toBe(true);
  });

  it("carries standard input through a plain file when the image has no mkfifo", async () => {
    const { sbx, box } = await sandbox();
    box.path = binWithout("mkfifo");
    const cmd = await sbx.spawn(`while IFS= read -r line; do echo "got: $line"; done; echo eof`, { stdin: true, pollMs: 50, keep: true });
    void cmd.write("first\n");
    void cmd.write(new TextEncoder().encode("second ✓\n"));
    await cmd.write("third\n");
    await sleep(500);
    await cmd.write("fourth\n");
    const pids = [pidIn(cmd.id, "run"), pidIn(cmd.id, "sup"), pidIn(cmd.id, "pid")];
    expect(processesOf(cmd.id).length).toBeGreaterThanOrEqual(3);
    await cmd.end();
    await expect(cmd.write("after end\n")).rejects.toThrow(/input is closed/);
    const r = await cmd.wait();
    expect(r).toMatchObject({ exitCode: 0, stdout: "got: first\ngot: second ✓\ngot: third\ngot: fourth\neof\n" });
    // The feeder that copied the file into the command is gone with it.
    expect(await until(() => !pids.some(running) && processesOf(cmd.id).length === 0)).toBe(true);
  }, 20_000);
});

describe("spawn: a command with its own process group", () => {
  it("kill reaches what the command's children started, where the image has setsid", async () => {
    const { sbx, box, home } = await sandbox();
    const has = (tool: string) => PATH.split(delimiter).some((p) => existsSync(join(p, tool)));
    if (!has("setsid")) {
      // This machine has no setsid (macOS): one that does the same stands in for it.
      if (!has("perl")) return;
      const bin = mkdtempSync(join(tmpdir(), "sr-setsid-"));
      made.push(bin);
      writeFileSync(join(bin, "setsid"), `#!/bin/sh\nexec perl -MPOSIX -e 'setsid(); exec @ARGV or exit 127' -- "$@"\n`, { mode: 0o755 });
      box.path = [bin, PATH].join(delimiter);
    }
    const cmd = await sbx.spawn(`sh -c 'sleep 300 & echo $! > "$0"; wait' ${join(home, "grandchild")} & echo started; read -r line; wait`, { stdin: true, pollMs: 50, keep: true });
    await sleep(500);
    expect(existsSync(join(dir(cmd.id), "group"))).toBe(true);
    const grandchild = Number(readFileSync(join(home, "grandchild"), "utf8"));
    const pids = [pidIn(cmd.id, "run"), pidIn(cmd.id, "sup"), pidIn(cmd.id, "pid"), grandchild];
    expect(pids.every(running)).toBe(true);
    await cmd.kill();
    const r = await cmd.wait();
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toBe("started\n");
    expect(await until(() => !pids.some(running))).toBe(true);
  }, 20_000);
});

describe("spawn: nothing left behind", () => {
  it("leaves no process holding standard input after the command ends, is ended, or is killed", async () => {
    const { sbx } = await sandbox();
    const cases: Array<[string, string, (cmd: Awaited<ReturnType<typeof sbx.spawn>>) => Promise<void>]> = [
      ["ends by itself, input never closed", `read -r a; echo "a=$a"`, (cmd) => cmd.write("x\n")],
      ["end()", `cat`, (cmd) => cmd.end()],
      ["kill()", `cat`, (cmd) => cmd.kill()],
    ];
    for (const [name, script, act] of cases) {
      const cmd = await sbx.spawn(script, { stdin: true, pollMs: 50, keep: true });
      await sleep(300);
      const pids = [pidIn(cmd.id, "run"), pidIn(cmd.id, "sup"), pidIn(cmd.id, "pid")];
      // The supervisor is what holds the input open while the command runs.
      expect(pids.every(running), name).toBe(true);
      await act(cmd);
      await cmd.wait();
      expect(await until(() => !pids.some(running) && processesOf(cmd.id).length === 0), name).toBe(true);
    }
  }, 30_000);

  it("stops the command when its folder is removed, and tells whoever is waiting", async () => {
    const { sbx } = await sandbox();
    const cmd = await sbx.spawn(`sleep 300`, { stdin: true, pollMs: 50 });
    await sleep(300);
    const pids = [pidIn(cmd.id, "run"), pidIn(cmd.id, "sup"), pidIn(cmd.id, "pid")];
    await sbx.exec(`rm -rf ${dir(cmd.id)}`);
    await expect(cmd.wait()).rejects.toThrow(/has no files in the sandbox/);
    expect(await until(() => !pids.some(running) && processesOf(cmd.id).length === 0)).toBe(true);
  }, 20_000);

  it("removes the command's folder when starting it fails", async () => {
    const { sbx, box } = await sandbox();
    const before = new Set(runs);
    box.failWrite = (path) => path.endsWith("/run.sh");
    await expect(sbx.spawn("echo hi", { stdin: true })).rejects.toThrow(/disk full/);
    const mine = [...runs].filter((d) => !before.has(d));
    expect(mine.length).toBe(1);
    expect(existsSync(mine[0])).toBe(false);
  });
});
