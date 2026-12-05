import { execFile, execFileSync, spawn as startProcess, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Router } from "../src/router.js";
import { RELAY_MARK } from "../src/terminal-helper.js";
import type { Terminal } from "../src/terminal.js";
import { ProviderError, RouterError, type ExecOptions, type ExecResult, type Provider, type ProviderId, type ProviderSandbox, type ProviderTerminal, type ProviderTerminalOptions } from "../src/types.js";

const made: string[] = [];
/** Every terminal folder a test made, so none is left in /tmp. Removing a folder also closes its terminal. */
const runs = new Set<string>();
afterAll(() => [...made, ...runs].forEach((d) => rmSync(d, { recursive: true, force: true })));

/** The shell the sandbox runs, as `sh`. SPAWN_TEST_SH=/bin/zsh checks the scripts where the provider's shell is zsh. */
const SH = process.env.SPAWN_TEST_SH ?? "/bin/sh";
const shDir = mkdtempSync(join(tmpdir(), "sr-sh-"));
made.push(shDir);
symlinkSync(SH, join(shDir, "sh"));
const PATH = [shDir, process.env.PATH ?? ""].join(delimiter);
const has = (tool: string) => PATH.split(delimiter).some((p) => existsSync(join(p, tool)));

/** A sandbox that is a real folder on this machine, so sh, python3, script and a real pty really run. */
class LocalBox implements ProviderSandbox {
  readonly home = mkdtempSync(join(tmpdir(), "sr-box-"));
  calls = 0;
  /** The only folder commands are looked up in, when set. */
  path?: string;
  down?: (cmd: string) => Error | undefined;
  /** One command at a time, like a provider that queues calls. */
  queued = false;
  private last: Promise<unknown> = Promise.resolve();
  dead = false;
  /** The provider's own terminals that were opened: each a real pty with a shell, like E2B's. */
  ptys: ChildProcess[] = [];
  terminal?: (o: ProviderTerminalOptions) => Promise<ProviderTerminal>;
  constructor(readonly nativeId: string) {
    made.push(this.home);
  }
  /** Give this box a terminal API of its own. */
  withTerminal(how: "works" | "refuses" = "works") {
    this.terminal = async (o) => {
      if (how === "refuses") throw new Error("no terminals on this plan");
      // Python's pty.spawn stands for the provider's side: a shell on a real pty, its bytes on pipes.
      const p = startProcess("python3", ["-c", "import pty; pty.spawn(['/bin/sh'])"], { env: { ...process.env, PATH, PS1: "provider$ " }, stdio: ["pipe", "pipe", "ignore"] });
      this.ptys.push(p);
      p.stdout!.on("data", (b: Buffer) => o.onData(new Uint8Array(b)));
      p.on("close", () => o.onClose());
      p.stdin!.on("error", () => {});
      const write = (data: Uint8Array) => new Promise<void>((res, rej) => p.stdin!.write(data, (e) => (e ? rej(e) : res())));
      await write(new TextEncoder().encode(` ${o.cmd}\n`));
      return { write, close: async () => void p.kill("SIGKILL") };
    };
    return this;
  }
  exec(cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const run = () => this.run(cmd, opts);
    if (!this.queued) return run();
    const next = this.last.then(run, run);
    this.last = next.catch(() => {});
    return next;
  }
  private run(cmd: string, opts: ExecOptions): Promise<ExecResult> {
    const started = Date.now();
    this.calls++;
    for (const m of cmd.matchAll(/\/tmp\/sr-run-[a-z0-9]+/g)) runs.add(m[0]);
    if (this.dead) return Promise.reject(new ProviderError("e2b", "sandbox not found", 404));
    const error = this.down?.(cmd);
    if (error) return Promise.reject(error);
    return new Promise((resolve) => {
      const env = { ...process.env, PATH: this.path ?? PATH };
      execFile(SH, ["-c", cmd], { cwd: opts.cwd ?? this.home, env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ exitCode: code, stdout, stderr, durationMs: Date.now() - started });
      });
    });
  }
  async writeFile(path: string, content: string | Uint8Array) {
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
  constructor(
    readonly id: ProviderId,
    private setup?: (box: LocalBox) => void,
  ) {}
  configured() {
    return true;
  }
  async create() {
    const box = new LocalBox(`${this.id}-${this.boxes.length + 1}`);
    this.setup?.(box);
    this.boxes.push(box);
    return box;
  }
  async connect(id: string) {
    const box = this.boxes.find((b) => b.nativeId === id);
    if (!box) throw new Error(`no sandbox ${id}`);
    return box;
  }
}

const sandbox = async (setup?: (box: LocalBox) => void) => {
  const p = new LocalProvider("e2b", setup);
  const sbx = await new Router({ providers: [p], ledger: false, verified: [], failing: [], billedVsList: {} }).create({});
  return { sbx, home: p.boxes[0].home, box: p.boxes[0] };
};

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const dir = (id: string) => `/tmp/sr-run-${id}`;
const processes = () => execFileSync("ps", ["-A", "-o", "pid=,args="], { encoding: "utf8" }).split("\n");
/** Processes started from the terminal's folder. */
const processesOf = (id: string) => processes().filter((l) => l.includes(dir(id)));
const until = async (what: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!what() && Date.now() < end) await sleep(20);
  return what();
};

/** What a terminal printed, as bytes and as text. */
class Screen {
  bytes = Buffer.alloc(0);
  chunks = 0;
  onData = (b: Uint8Array) => {
    this.chunks++;
    this.bytes = Buffer.concat([this.bytes, b]);
  };
  get text() {
    return this.bytes.toString("utf8");
  }
  /** Waits for the text to appear and fails with what is on the screen when it does not. */
  async sees(what: string | RegExp, ms = 8000) {
    const there = () => (typeof what === "string" ? this.text.includes(what) : what.test(this.text));
    if (!(await until(there, ms))) throw new Error(`never saw ${what} in ${JSON.stringify(this.text.slice(-600))}`);
  }
  clear() {
    this.bytes = Buffer.alloc(0);
  }
}

/** What the terminal's scripts and these tests call, and every way to a pty. */
const TOOLS = [
  ...["sh", "cat", "date", "head", "mkdir", "mv", "rm", "sleep", "tail", "tr", "wc", "base64", "od", "mkfifo", "nohup", "pgrep", "setsid", "printf", "basename"],
  ...["stty", "tty", "ps", "grep", "env", "id", "cut", "getent", "dd", "kill", "true", "echo"],
  ...["python3", "python", "script", "socat", "perl", "node"],
];
/** A folder holding those tools but the named ones, to stand for an image that lacks them. */
const binWithout = (missing: string[]) => {
  const bin = mkdtempSync(join(tmpdir(), "sr-bin-"));
  made.push(bin);
  for (const tool of TOOLS.filter((t) => !missing.includes(t))) {
    const at = PATH.split(delimiter).map((p) => join(p, tool)).find((p) => existsSync(p));
    if (at) symlinkSync(at, join(bin, tool));
  }
  return bin;
};
const PTY_TOOLS = ["python3", "python", "script", "socat", "perl"];
/** Only this way to a pty, and of the tools that can start a program with default signals only those named. */
const only = (tool: string, beside: string[] = []) => binWithout([...PTY_TOOLS, "node"].filter((t) => t !== tool && !beside.includes(t)));

const open = async (opts: Parameters<Awaited<ReturnType<typeof sandbox>>["sbx"]["terminal"]>[0] = {}, setup?: (box: LocalBox) => void) => {
  const s = await sandbox(setup);
  const screen = new Screen();
  const term = await s.sbx.terminal({ cmd: "/bin/sh", onData: screen.onData, ...opts });
  return { ...s, term, screen };
};
const close = async (term: Terminal) => {
  await term.kill();
  await term.wait().catch(() => {});
};

describe("terminal: a live terminal in the sandbox", () => {
  it("echoes what is typed and prints what the command says, like a terminal", async () => {
    const { term, screen } = await open();
    expect(term.pty).toBe("python3");
    expect(term.path).toBe("exec");
    await term.write("echo hel''lo\n");
    // Once as typed (the terminal's own echo), once as the command's output.
    await screen.sees("echo hel''lo\r\nhello\r\n");
    await close(term);
  });

  it("is a real tty of the size asked for, and resize changes it and tells the program", async () => {
    const { term, screen } = await open({ cols: 100, rows: 30 });
    await term.write("tty; stty size; echo first-''done\n");
    await screen.sees("first-done");
    // Escaped, so a failure shows the bytes. Some `tty` builds (the CI runner's) print no line ending.
    expect(JSON.stringify(screen.text)).toMatch(/\/dev\/(pts\/\d+|ttys?\w+)(\\r\\n)?30 100\\r\\n/);
    await term.write("trap 'echo got-''winch' WINCH\n");
    await term.resize(132, 43);
    await term.write("stty size; echo second-''done\n");
    await screen.sees("second-done");
    expect(screen.text).toContain("got-winch");
    expect(screen.text).toMatch(/\r\n43 132\r\n/);
    await expect(term.resize(0, 10)).rejects.toThrow(/cols/);
    await close(term);
  });

  it("Ctrl-C interrupts the running program and Ctrl-D ends the shell", async () => {
    const { term, screen, sbx } = await open();
    await term.write("sleep 31337\n");
    await screen.sees("sleep 31337\r\n");
    await sleep(300);
    const before = Date.now();
    await term.write("\x03");
    await term.write("echo code-$?\n");
    await screen.sees("code-130");
    expect(Date.now() - before).toBeLessThan(5000);
    expect(processes().filter((l) => /sleep 31337$/.test(l))).toEqual([]);
    await term.write("\x04");
    expect(await term.wait()).toEqual({ exitCode: 0 });
    // Its files are removed once the result is had.
    expect(existsSync(dir(term.id))).toBe(false);
    await expect(term.write("x")).rejects.toThrow(/ended/);
    await sbx.kill();
  });

  it("gives the command's exit code, cwd and env, with TERM set", async () => {
    const { sbx, home } = await sandbox();
    mkdirSync(join(home, "sub"));
    const screen = new Screen();
    const term = await sbx.terminal({ cmd: `echo "in $(basename "$PWD") as $WHO on $TERM"; exit 7`, cwd: join(home, "sub"), env: { WHO: "it's me" }, onData: screen.onData });
    expect(await term.wait()).toEqual({ exitCode: 7 });
    expect(screen.text).toBe("in sub as it's me on xterm-256color\r\n");
  });

  it("starts the user's own shell when no command is given", async () => {
    const { sbx } = await sandbox();
    const screen = new Screen();
    const term = await sbx.terminal({ env: { SHELL: join(shDir, "sh"), PS1: "ready> " }, onData: screen.onData });
    await term.write("echo shell-is-$SHELL\n");
    await screen.sees(/shell-is-\/\S+\r\n/);
    await term.write("exit 3\n");
    expect(await term.wait()).toEqual({ exitCode: 3 });
  });

  it("carries bytes exactly, both ways: UTF-8, escape sequences, control and binary bytes", async () => {
    const { sbx } = await sandbox();
    const screen = new Screen();
    // Output: colour codes, UTF-8 and bytes that are not text at all.
    const out = await sbx.terminal({ cmd: `printf '\\033[1;31mrouge\\033[0m h\\303\\251llo \\342\\234\\223 \\346\\227\\245\\346\\234\\254 \\377\\376\\000\\001 end'`, onData: screen.onData });
    expect(await out.wait()).toEqual({ exitCode: 0 });
    expect(screen.bytes.equals(Buffer.concat([Buffer.from("\x1b[1;31mrouge\x1b[0m héllo ✓ 日本 "), Buffer.from([0xff, 0xfe, 0x00, 0x01]), Buffer.from(" end")]))).toBe(true);

    // Input: a raw terminal reads exactly the bytes written, Ctrl-C and Ctrl-D among them.
    const typed = new Uint8Array([0x00, 0x01, 0x03, 0x04, 0x1b, 0x5b, 0x41, 0x7f, 0xff, 0xc3, 0xa9, 0x0d, 0x0a, 0x11, 0x13, 0x1a]);
    const hex = new Screen();
    const raw = await sbx.terminal({ cmd: `stty raw -echo; echo go; head -c ${typed.length} | od -An -v -tx1 | tr -d ' \\n'`, onData: hex.onData });
    await hex.sees("go");
    await raw.write(typed);
    expect(await raw.wait()).toEqual({ exitCode: 0 });
    expect(hex.text).toContain(Buffer.from(typed).toString("hex"));
  });

  it("takes a large paste whole and in order", async () => {
    const { sbx, home } = await sandbox();
    const screen = new Screen();
    const text = Array.from({ length: 2000 }, (_, i) => `line ${i} of the paste, with some words to make it longer`).join("\n") + "\n";
    const term = await sbx.terminal({ cmd: `stty -echo; cat > ${join(home, "pasted")}`, onData: screen.onData });
    await sleep(300);
    // In pieces, as a terminal emulator sends a paste, and not waited for one by one.
    const writes: Promise<void>[] = [];
    for (let i = 0; i < text.length; i += 1000) writes.push(term.write(text.slice(i, i + 1000)));
    await Promise.all(writes);
    await term.write("\x04");
    expect(await term.wait()).toEqual({ exitCode: 0 });
    expect(readFileSync(join(home, "pasted"), "utf8")).toBe(text);
  }, 30_000);

  it("runs a full-screen program: alternate screen, single keys, cursor moves, a redraw on resize", async () => {
    const { sbx, home } = await sandbox();
    // A small full-screen program in sh: draws at fixed positions, reads keys one at a time without Enter.
    writeFileSync(
      join(home, "ui.sh"),
      [
        `draw() { set -- $(stty size); printf '\\033[2J\\033[H\\033[7m size %sx%s \\033[0m\\033[%s;1Hkeys:%s' "$2" "$1" "$1" "$keys"; }`,
        `printf '\\033[?1049h'; stty raw -echo; keys=; trap draw WINCH; draw`,
        `while :; do k=$(dd bs=1 count=1 2> /dev/null); [ "$k" = q ] && break; [ -n "$k" ] && keys="$keys$k"; draw; done`,
        `stty sane; printf '\\033[?1049l'; echo "typed:$keys"`,
      ].join("\n"),
    );
    const screen = new Screen();
    const term = await sbx.terminal({ cmd: `sh ${join(home, "ui.sh")}`, cols: 90, rows: 20, onData: screen.onData });
    await screen.sees("\x1b[?1049h");
    await screen.sees(" size 90x20 ");
    await term.write("a");
    await screen.sees("\x1b[20;1Hkeys:a");
    await term.write("b");
    await screen.sees("keys:ab");
    await term.resize(120, 40);
    await term.write("c");
    await screen.sees(" size 120x40 ");
    await screen.sees("\x1b[40;1Hkeys:abc");
    await term.write("q");
    expect(await term.wait()).toEqual({ exitCode: 0 });
    expect(screen.text).toContain("\x1b[?1049l");
    expect(screen.text.endsWith("typed:abc\r\n")).toBe(true);
  });

  it.skipIf(!has("vi"))("runs vi: type, save and quit", async () => {
    const { sbx, home } = await sandbox();
    const screen = new Screen();
    const term = await sbx.terminal({ cmd: `vi -u NONE ${join(home, "note.txt")}`, onData: screen.onData });
    await sleep(700);
    await term.write("ihello from vi\x1b");
    await sleep(200);
    await term.write(":wq\r");
    expect(await term.wait()).toEqual({ exitCode: 0 });
    expect(readFileSync(join(home, "note.txt"), "utf8")).toBe("hello from vi\n");
    expect(screen.bytes.includes(0x1b)).toBe(true);
  }, 20_000);

  it("kill closes the terminal and leaves no process behind, and the sandbox keeps working", async () => {
    const { sbx, term, screen } = await open();
    await term.write("sleep 31338 &\n");
    await term.write("sh -c 'sleep 31339; echo never'\n");
    await screen.sees("sleep 31339");
    await until(() => processes().some((l) => /sleep 31339$/.test(l)));
    expect(processesOf(term.id).length).toBeGreaterThan(0);
    await term.kill();
    const r = await term.wait();
    expect(r.exitCode).not.toBe(0);
    await until(() => processesOf(term.id).length === 0);
    expect(processesOf(term.id)).toEqual([]);
    expect(processes().filter((l) => /sleep 3133[89]$/.test(l))).toEqual([]);
    expect((await sbx.exec("echo still here")).stdout).toBe("still here\n");
    // A second kill is nothing.
    await term.kill();
  }, 20_000);

  it("detach leaves it open, and attachTerminal replays the recent output and goes on live", async () => {
    const { sbx, term, screen } = await open({ keep: true });
    await term.write("echo before-''detach\n");
    await screen.sees("before-detach");
    term.detach();
    await expect(term.wait()).rejects.toThrow(/detached/);
    // It goes on while nobody reads.
    await sbx.exec(`printf 'echo while-away\\n' > ${dir(term.id)}/in`);
    await sleep(300);

    const again = new Screen();
    const back = await sbx.attachTerminal(term.id, { onData: again.onData, keep: true });
    expect(back.id).toBe(term.id);
    await again.sees("while-away\r\n");
    expect(again.text).toContain("before-detach");
    await back.write("echo after-''attach\n");
    await again.sees("after-attach");
    await back.resize(50, 10);
    await back.write("stty size\n");
    await again.sees("10 50");

    // A short replay starts near the end.
    const tail = new Screen();
    const short = await sbx.attachTerminal(term.id, { onData: tail.onData, replayBytes: 30 });
    await sleep(500);
    expect(tail.text).not.toContain("before-detach");
    expect(tail.bytes.length).toBeLessThanOrEqual(30);
    short.detach();

    await back.write("exit 5\n");
    expect(await back.wait()).toEqual({ exitCode: 5 });
    // Kept: the end can still be read by id.
    const late = new Screen();
    expect(await (await sbx.attachTerminal(term.id, { onData: late.onData })).wait()).toEqual({ exitCode: 5 });
    expect(late.text).toContain("after-attach");
    await expect(sbx.attachTerminal("nosuchterm00")).rejects.toThrow(/no terminal/);
    await expect(sbx.attachTerminal("../etc")).rejects.toThrow(/bad terminal id/);
    // A spawned command is not a terminal.
    const cmd = await sbx.spawn("sleep 5", { keep: true });
    await expect(sbx.attachTerminal(cmd.id)).rejects.toThrow(/no terminal/);
    await cmd.kill();
  }, 30_000);

  it("stops following when the sandbox is killed, and when onData throws", async () => {
    const { sbx, term } = await open();
    await sbx.kill();
    await expect(term.wait()).rejects.toThrow(/was killed/);
    rmSync(dir(term.id), { recursive: true, force: true });

    const s = await sandbox();
    const bad = await s.sbx.terminal({
      cmd: "echo hi; sleep 30",
      onData: () => {
        throw new Error("renderer broke");
      },
    });
    await expect(bad.wait()).rejects.toThrow("renderer broke");
    await bad.kill();
  });

  it("works where the provider runs one call at a time", async () => {
    const { term, screen } = await open({}, (box) => (box.queued = true));
    await sleep(1200);
    const t = Date.now();
    await term.write("echo que''ued\n");
    await screen.sees("queued\r\n");
    // No read was waiting in the sandbox in front of the write.
    expect(Date.now() - t).toBeLessThan(1500);
    await term.write("exit\n");
    expect(await term.wait()).toEqual({ exitCode: 0 });
  });

  it("reads again after failed calls and loses nothing", async () => {
    const { term, screen, box } = await open();
    await term.write("echo o''ne\n");
    await screen.sees("one\r\n");
    let failing = 6;
    box.down = (cmd) => (cmd.includes("printf 'C:%s") && failing-- > 0 ? new Error("network blip") : undefined);
    // Some reads have failed before anything is typed, and more fail after.
    await until(() => failing <= 3);
    await term.write("echo t''wo\n");
    await screen.sees("two\r\n");
    expect(failing).toBeLessThanOrEqual(0);
    box.down = undefined;
    await term.write("exit\n");
    expect(await term.wait()).toEqual({ exitCode: 0 });
    expect(screen.text.match(/one\r\n/g)).toHaveLength(1);
    expect(screen.text.match(/two\r\n/g)).toHaveLength(1);
  });

  it("works without named pipes: what is typed goes through a plain file", async () => {
    const { term, screen } = await open({}, (box) => (box.path = binWithout(["mkfifo"])));
    expect(term.pty).toBe("python3");
    await term.write("echo no-''pipes; stty size\n");
    await screen.sees("no-pipes\r\n24 80\r\n");
    await term.resize(90, 33);
    await term.write("stty size\n");
    await screen.sees("33 90");
    await term.write("\x04");
    expect(await term.wait()).toEqual({ exitCode: 0 });
  }, 20_000);

  it("says what is missing when the image has no way to a pty", async () => {
    const { sbx, box } = await sandbox();
    box.path = binWithout(PTY_TOOLS);
    const error = await sbx.terminal().catch((e) => e);
    expect(error).toBeInstanceOf(RouterError);
    expect(error.code).toBe("unsupported");
    expect(error.message).toMatch(/python3, script, socat or perl with IO::Pty/);
    // Nothing is left in the sandbox.
    expect(readdirSync("/tmp").filter((f) => f.startsWith("sr-run-") && existsSync(join("/tmp", f, "shell.sh")) && !existsSync(join("/tmp", f, "pid")))).toEqual([]);
  });
});

/** The same terminal, held in the sandbox by each tool that can hold one. */
const ways: { name: string; tool: string; extra?: string[] }[] = [
  { name: "python3", tool: "python3" },
  // Without Perl or GNU env beside it, script needs Node to start programs that Ctrl-C can stop.
  { name: "script, with perl beside it", tool: "script", extra: ["perl"] },
  { name: "script, with node beside it", tool: "script", extra: ["node"] },
  { name: "perl with IO::Pty", tool: "perl" },
];
const usable = (w: (typeof ways)[number]) => {
  if (!has(w.tool) || (w.extra ?? []).some((t) => !has(t))) return false;
  if (w.tool === "perl" || w.extra?.includes("perl")) {
    try {
      if (w.tool === "perl") execFileSync("perl", ["-MIO::Pty", "-e", "1"], { stdio: "ignore" });
    } catch {
      return false;
    }
  }
  return true;
};

describe.each(ways)("terminal held by $name", (w) => {
  it.skipIf(!usable(w))("types, resizes, interrupts, exits with the code, and kill leaves nothing", async () => {
    const path = only(w.tool, w.extra);
    const { sbx, box } = await sandbox((b) => (b.path = path));
    const screen = new Screen();
    const term = await sbx.terminal({ cmd: "/bin/sh", cols: 100, rows: 30, onData: screen.onData });
    expect(term.pty).toBe(w.tool);
    await term.write("tty; stty size; echo first-''done\n");
    await screen.sees("first-done");
    // Escaped, so a failure shows the bytes. Some `tty` builds (the CI runner's) print no line ending.
    expect(JSON.stringify(screen.text)).toMatch(/\/dev\/(pts\/\d+|ttys?\w+)(\\r\\n)?30 100\\r\\n/);
    await term.resize(132, 43);
    await term.write("stty size; echo second-''done\n");
    await screen.sees("second-done");
    expect(screen.text).toMatch(/\r\n43 132\r\n/);
    await term.write("printf 'h\\303\\251 \\033[32mok\\033[0m\\n'\n");
    await screen.sees("hé \x1b[32mok\x1b[0m\r\n");
    await term.write("sleep 31340\n");
    await sleep(400);
    await term.write("\x03");
    await term.write("echo code-$?\n");
    await screen.sees("code-130");
    await term.write("exit 4\n");
    expect(await term.wait()).toEqual({ exitCode: 4 });

    // Ctrl-D ends a shell, and kill stops what runs in one.
    const second = new Screen();
    const t2 = await sbx.terminal({ cmd: "/bin/sh", onData: second.onData });
    await t2.write("\x04");
    expect(await t2.wait()).toEqual({ exitCode: 0 });
    const t3 = await sbx.terminal({ cmd: "/bin/sh", onData: second.onData });
    await t3.write("sleep 31341 &\n");
    await t3.write("sleep 31342\n");
    await until(() => processes().some((l) => /sleep 31342$/.test(l)));
    await t3.kill();
    expect((await t3.wait()).exitCode).not.toBe(0);
    await until(() => processesOf(t3.id).length === 0 && !processes().some((l) => /sleep 3134[12]$/.test(l)));
    expect(processesOf(t3.id)).toEqual([]);
    expect(processes().filter((l) => /sleep 3134[012]$/.test(l))).toEqual([]);
    expect(box.calls).toBeGreaterThan(0);
  }, 40_000);
});

describe("terminal over the provider's own terminal API", () => {
  it("carries the same bytes over the provider's connection: no shell noise, exact output, exact input", async () => {
    const { sbx, box } = await sandbox((b) => b.withTerminal());
    const screen = new Screen();
    const term = await sbx.terminal({ cmd: "/bin/sh", cols: 100, rows: 30, onData: screen.onData });
    await until(() => term.path === "native");
    expect(term.path).toBe("native");
    const calls = box.calls;
    await term.write("tty; stty size; echo nat''ive\n");
    await screen.sees("native\r\n");
    expect(JSON.stringify(screen.text)).toMatch(/30 100\\r\\n/);
    // Typing and its echo cost no exec call.
    expect(box.calls - calls).toBeLessThanOrEqual(1);
    // Nothing of the provider's own shell (its prompt, the typed command, the relay's mark) is in the output.
    expect(screen.text).not.toMatch(/provider\$|pty\.py|sr-relay/);
    expect(screen.bytes.includes(Buffer.from(RELAY_MARK))).toBe(false);
    await term.resize(132, 43);
    await term.write("stty size\n");
    await screen.sees("43 132");
    await term.write("sleep 31343\n");
    await sleep(300);
    await term.write("\x03");
    await term.write("echo code-$?\n");
    await screen.sees("code-130");
    await term.write("exit 6\n");
    expect(await term.wait()).toEqual({ exitCode: 6 });
    expect(existsSync(dir(term.id))).toBe(false);
    // The provider's terminal is closed with ours.
    await until(() => box.ptys.every((p) => p.exitCode !== null || p.signalCode !== null));
    expect(box.ptys.every((p) => p.exitCode !== null || p.signalCode !== null)).toBe(true);
  }, 20_000);

  it("passes raw bytes and a large paste through the provider's terminal unchanged", async () => {
    const { sbx, home } = await sandbox((b) => b.withTerminal());
    const typed = new Uint8Array([0x00, 0x01, 0x03, 0x04, 0x1b, 0x5b, 0x41, 0x7f, 0xff, 0xc3, 0xa9, 0x0d, 0x0a, 0x11, 0x13, 0x1a]);
    const hex = new Screen();
    const raw = await sbx.terminal({ cmd: `stty raw -echo; echo go; head -c ${typed.length} | od -An -v -tx1 | tr -d ' \\n'; printf '\\377\\376\\000 end'`, onData: hex.onData });
    await until(() => raw.path === "native");
    expect(raw.path).toBe("native");
    await hex.sees("go");
    await raw.write(typed);
    expect(await raw.wait()).toEqual({ exitCode: 0 });
    expect(hex.text).toContain(Buffer.from(typed).toString("hex"));
    expect(hex.bytes.subarray(-7).equals(Buffer.from([0xff, 0xfe, 0x00, 0x20, 0x65, 0x6e, 0x64]))).toBe(true);

    const text = Array.from({ length: 1500 }, (_, i) => `line ${i} of the paste, with some words to make it longer`).join("\n") + "\n";
    const term = await sbx.terminal({ cmd: `stty -echo; cat > ${join(home, "pasted")}` });
    await until(() => term.path === "native");
    await term.write(text);
    await term.write("\x04");
    expect(await term.wait()).toEqual({ exitCode: 0 });
    expect(readFileSync(join(home, "pasted"), "utf8")).toBe(text);
  }, 30_000);

  it("goes on by exec from the same byte when the provider's connection drops", async () => {
    const { sbx, box } = await sandbox((b) => b.withTerminal());
    const screen = new Screen();
    const term = await sbx.terminal({ cmd: "/bin/sh", onData: screen.onData });
    await until(() => term.path === "native");
    await term.write("stty -echo; i=0; while [ $i -lt 300 ]; do echo \"n=$i.\"; i=$((i+1)); sleep 0.01; done; echo all-''out\n");
    await screen.sees("n=40.");
    box.ptys.forEach((p) => p.kill("SIGKILL"));
    await screen.sees("all-out", 15_000);
    expect(term.path).toBe("exec");
    // Every line once, in order: nothing lost and nothing twice across the change.
    const seen = [...screen.text.matchAll(/n=(\d+)\./g)].map((m) => Number(m[1]));
    expect(seen).toEqual(Array.from({ length: 300 }, (_, i) => i));
    await term.write("exit\n");
    expect(await term.wait()).toEqual({ exitCode: 0 });
  }, 30_000);

  it("uses exec when asked to, when the provider refuses, and for a terminal attached again natively", async () => {
    const asked = await sandbox((b) => b.withTerminal());
    const t1 = await asked.sbx.terminal({ cmd: "/bin/sh", native: false, keep: true });
    await sleep(600);
    expect(t1.path).toBe("exec");
    expect(asked.box.ptys).toHaveLength(0);
    // Attached again without the option, it moves to the provider's connection, replay first.
    await t1.write("echo ear''lier\n");
    t1.detach();
    const screen = new Screen();
    const t2 = await asked.sbx.attachTerminal(t1.id, { onData: screen.onData });
    await until(() => t2.path === "native");
    expect(t2.path).toBe("native");
    await screen.sees("earlier\r\n");
    await t2.write("echo la''ter\n");
    await screen.sees("later\r\n");
    expect(screen.text.match(/earlier\r\n/g)).toHaveLength(1);
    await close(t2);

    const refused = await sandbox((b) => b.withTerminal("refuses"));
    const s3 = new Screen();
    const t3 = await refused.sbx.terminal({ cmd: "/bin/sh", onData: s3.onData });
    await t3.write("echo any''way\n");
    await s3.sees("anyway\r\n");
    expect(t3.path).toBe("exec");
    await t3.write("exit\n");
    expect(await t3.wait()).toEqual({ exitCode: 0 });
  }, 30_000);
});
