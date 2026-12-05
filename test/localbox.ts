import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Router } from "../src/router.js";
import type { ExecOptions, ExecResult, Provider, ProviderId, ProviderSandbox, SandboxSpec } from "../src/types.js";

/** Folders tests made, removed by `cleanup()`. Removing a gate's or a command's folder also stops it. */
const made = new Set<string>();
export const cleanup = () => [...made].forEach((d) => rmSync(d, { recursive: true, force: true }));

/**
 * These sandboxes run their commands on the machine running the tests. The command linger leaves in a
 * real sandbox to end it (power off, end the first process) must never be given to one.
 */
function notThisMachine(text: string | Uint8Array) {
  if (typeof text === "string" && /poweroff|sysrq-trigger|\bhalt\b|kill -(TERM|KILL) 1\b/.test(text)) {
    throw new Error("refused: a test sandbox runs on this machine and will not run a command that ends the machine");
  }
}

/** A sandbox that is a real folder on this machine: sh, node and python3 really run, ports are localhost's. */
export class LocalBox implements ProviderSandbox {
  readonly home = mkdtempSync(join(tmpdir(), "sr-box-"));
  /** The only folders commands are looked up in, when set. */
  path?: string;
  dead = false;
  paused = false;
  pause?: () => Promise<void>;
  url?: (port: number) => string;
  privateUrl?: ProviderSandbox["privateUrl"];
  endAfter?: ProviderSandbox["endAfter"];
  constructor(readonly nativeId: string) {
    made.add(this.home);
  }
  /** Each real sandbox has its own /tmp. These share one, so a box keeps its gates' folders in its own home: one test's gates are not another's. */
  private own = <T extends string | Uint8Array>(text: T): T => (typeof text === "string" ? (text.replaceAll("/tmp/sr-gate-", `${this.home}/sr-gate-`) as T) : text);
  exec(cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const started = Date.now();
    notThisMachine(cmd);
    cmd = this.own(cmd);
    for (const m of cmd.matchAll(/\/tmp\/sr-run-[a-z0-9]+/g)) made.add(m[0]);
    if (this.dead) return Promise.reject(new Error("sandbox not found"));
    return new Promise((resolve) => {
      const env = { ...process.env, ...(this.path ? { PATH: this.path } : {}) };
      execFile("/bin/sh", ["-c", cmd], { cwd: opts.cwd ?? this.home, env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        resolve({ exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr, durationMs: Date.now() - started });
      });
    });
  }
  async writeFile(path: string, content: string | Uint8Array) {
    notThisMachine(content);
    path = this.own(path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, this.own(content));
  }
  async readFile(path: string) {
    return new Uint8Array(readFileSync(path));
  }
  async kill() {
    this.dead = true;
  }
}

export class LocalProvider implements Provider {
  boxes: LocalBox[] = [];
  specs: SandboxSpec[] = [];
  fail = false;
  constructor(
    readonly id: ProviderId,
    private setup: (box: LocalBox) => void = () => {},
  ) {}
  configured() {
    return true;
  }
  async create(spec: SandboxSpec) {
    if (this.fail) throw new Error(`${this.id} is down`);
    const box = new LocalBox(`${this.id}-${this.boxes.length + 1}`);
    this.setup(box);
    this.boxes.push(box);
    this.specs.push(spec);
    return box;
  }
  async connect(id: string) {
    const box = this.boxes.find((b) => b.nativeId === id);
    if (!box) throw new Error(`no sandbox ${id}`);
    box.paused = false;
    return box;
  }
}

export const localRouter = (...providers: Provider[]) => new Router({ providers, ledger: false, verified: [], failing: [], billedVsList: {}, published: false });
