import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Router } from "../src/router.js";
import { RouterError, type ExecOptions, type ExecResult, type Provider, type ProviderId, type ProviderSandbox } from "../src/types.js";

const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A sandbox that is a real folder on this machine, so sh, mkfifo, tail and base64 really run. */
class LocalBox implements ProviderSandbox {
  readonly home = mkdtempSync(join(tmpdir(), "sr-box-"));
  constructor(readonly nativeId: string) {
    made.push(this.home);
  }
  exec(cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const started = Date.now();
    return new Promise((resolve) => {
      execFile("sh", ["-c", cmd], { cwd: opts.cwd ?? this.home, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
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
  async kill() {}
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
  return { sbx, home: p.boxes[0].home };
};
const gone = async (sbx: { exec(cmd: string): Promise<ExecResult> }, id: string) => (await sbx.exec(`[ -e /tmp/sr-run-${id} ] && echo there || echo gone`)).stdout.trim();

describe("spawn: a command you stay in touch with", () => {
  it("delivers output while the command runs, both streams, with its exit code, cwd and env", async () => {
    const { sbx, home } = await sandbox();
    mkdirSync(join(home, "sub"));
    const seen: string[] = [];
    let firstAt = 0;
    const started = Date.now();
    const cmd = await sbx.spawn(`echo "one in $(basename "$PWD") for $WHO"; sleep 0.6; echo two; echo oops >&2; exit 7`, {
      cwd: join(home, "sub"),
      env: { WHO: "it's me" },
      pollMs: 50,
      onStdout: (s) => {
        firstAt ||= Date.now() - started;
        seen.push(s);
      },
    });
    const r = await cmd.wait();
    expect(r).toMatchObject({ exitCode: 7, stdout: "one in sub for it's me\ntwo\n", stderr: "oops\n" });
    expect(seen.join("")).toBe(r.stdout);
    // The first line arrived before the command ended.
    expect(seen.length).toBeGreaterThan(1);
    expect(firstAt).toBeLessThan(550);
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
});
