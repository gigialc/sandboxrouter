import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { Router } from "../src/router.js";
import { findSaved, folderStore, type SaveStore } from "../src/save.js";
import { RouterError, type ExecOptions, type ExecResult, type Provider, type ProviderId, type ProviderSandbox } from "../src/types.js";

const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const dir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
};

/** A sandbox that is a real folder on this machine, so tar and split really run. */
class LocalBox implements ProviderSandbox {
  readonly home = dir("sr-box-");
  killed = false;
  /** Cut every file read to this many bytes, like a provider that truncates. */
  truncateReads?: number;
  constructor(readonly nativeId: string) {}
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
    const data = new Uint8Array(readFileSync(path));
    return this.truncateReads === undefined ? data : data.slice(0, this.truncateReads);
  }
  async kill() {
    this.killed = true;
  }
}

class LocalProvider implements Provider {
  boxes: LocalBox[] = [];
  fail = false;
  constructor(readonly id: ProviderId) {}
  configured() {
    return true;
  }
  async create() {
    if (this.fail) throw new Error("down");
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

function fill(home: string) {
  mkdirSync(join(home, "src/deep"), { recursive: true });
  mkdirSync(join(home, "node_modules/pkg"), { recursive: true });
  writeFileSync(join(home, "notes.txt"), "it's a \"quoted\" note\n");
  writeFileSync(join(home, "src/deep/data.bin"), Buffer.alloc(300_000, 7));
  writeFileSync(join(home, "run.sh"), "#!/bin/sh\necho hi\n");
  chmodSync(join(home, "run.sh"), 0o755);
  symlinkSync("notes.txt", join(home, "link"));
  writeFileSync(join(home, "node_modules/pkg/index.js"), "x");
  writeFileSync(join(home, ".bashrc"), "export FROM_SOURCE=1\n");
}

const router = (...providers: Provider[]) => new Router({ providers, ledger: false, verified: [], failing: [], billedVsList: {} });

describe("saving a sandbox's work and getting it back", () => {
  it("saves a folder to the store and recovers it on another provider after the sandbox is gone", async () => {
    const daytona = new LocalProvider("daytona");
    const modal = new LocalProvider("modal");
    const r = router(daytona, modal);
    const store = folderStore(dir("sr-store-"));
    const sbx = await r.create({}, { provider: "daytona" });
    fill(daytona.boxes[0].home);

    const saved = await r.save(sbx, store, { name: "job-42", exclude: ["node_modules"], chunkBytes: 64 * 1024 });
    expect(saved).toMatchObject({ name: "job-42", provider: "daytona", sandbox: sbx.id, whole: true, size: sbx.size });
    expect(saved.bytes).toBeGreaterThan(0);
    expect((await sbx.exec("ls -d /tmp/sr-save-* 2>/dev/null | wc -l")).stdout.trim()).toBe("0");

    // The sandbox dies. Nothing of it is needed to get the work back.
    await sbx.kill();
    rmSync(daytona.boxes[0].home, { recursive: true, force: true });

    const next = await r.recover(store, "job-42", { chunkBytes: 64 * 1024 });
    const home = modal.boxes[0].home;
    expect(next.provider).toBe("modal");
    expect(next.size).toEqual(sbx.size);
    expect(next.restored).toMatchObject({ name: "job-42", at: saved.at, bytes: saved.bytes });
    expect(readFileSync(join(home, "notes.txt"), "utf8")).toBe("it's a \"quoted\" note\n");
    expect(readFileSync(join(home, "src/deep/data.bin")).equals(Buffer.alloc(300_000, 7))).toBe(true);
    expect(statSync(join(home, "run.sh")).mode & 0o111).toBe(0o111);
    expect(readFileSync(join(home, "link"), "utf8")).toContain("quoted");
    expect(existsSync(join(home, "node_modules"))).toBe(false);
  });

  it("goes back to the provider the save came from only when no other can start", async () => {
    const daytona = new LocalProvider("daytona");
    const modal = new LocalProvider("modal");
    const r = router(daytona, modal);
    const store = folderStore(dir("sr-store-"));
    const sbx = await r.create({}, { provider: "daytona" });
    fill(daytona.boxes[0].home);
    await r.save(sbx, store, { name: "job" });
    modal.fail = true;

    const next = await r.recover(store, "job");
    expect(next.provider).toBe("daytona");
    expect(readFileSync(join(daytona.boxes[1].home, "notes.txt"), "utf8")).toContain("quoted");
    // A whole working folder keeps the new image's own shell startup file.
    writeFileSync(join(daytona.boxes[1].home, ".bashrc"), "export FROM_IMAGE=1\n");
    await r.restore(next, store, "job");
    expect(readFileSync(join(daytona.boxes[1].home, ".bashrc"), "utf8")).toBe("export FROM_IMAGE=1\n");
  });

  it("replaces a save only with a complete one, and keeps one archive per name", async () => {
    const p = new LocalProvider("e2b");
    const r = router(p);
    const where = dir("sr-store-");
    const store = folderStore(where);
    const sbx = await r.create({});
    const home = p.boxes[0].home;
    writeFileSync(join(home, "step.txt"), "one\n");
    const first = await r.save(sbx, store, { name: "run" });

    // A provider that cuts reads short must not replace the good save with a broken archive.
    writeFileSync(join(home, "step.txt"), "two\n");
    p.boxes[0].truncateReads = 10;
    await expect(r.save(sbx, store, { name: "run" })).rejects.toThrow(/expected \d+/);
    expect(await findSaved(store, "run")).toEqual(first);

    p.boxes[0].truncateReads = undefined;
    const second = await r.save(sbx, store, { name: "run" });
    expect(second.blob).not.toBe(first.blob);
    expect(readdirSync(where).sort()).toEqual([second.blob, "run.json"].sort());

    const other = await r.create({});
    await r.restore(other, store, "run");
    expect(readFileSync(join(p.boxes[1].home, "step.txt"), "utf8")).toBe("two\n");
  });

  it("saves and restores a named folder at its own path, and refuses what is too big or unknown", async () => {
    const p = new LocalProvider("e2b");
    const r = router(p);
    const store = folderStore(dir("sr-store-"));
    const sbx = await r.create({});
    const work = join(p.boxes[0].home, "work");
    mkdirSync(work);
    writeFileSync(join(work, "a.txt"), "a\n");
    writeFileSync(join(work, "big.bin"), Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7919) % 251)));

    await expect(r.save(sbx, store, { path: work, maxBytes: 1000 })).rejects.toThrow(/over the .* limit/);
    const saved = await r.save(sbx, store, { path: work, exclude: ["big.bin"] });
    expect(saved).toMatchObject({ folder: work, whole: false, name: sbx.id.replace(":", "-") });

    rmSync(work, { recursive: true });
    const back = await r.restore(sbx, store, saved.name);
    expect(back.to).toBe(work);
    expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("a\n");
    expect(existsSync(join(work, "big.bin"))).toBe(false);

    await expect(r.restore(sbx, store, "nothing")).rejects.toThrow(/nothing is saved as "nothing"/);
    await expect(r.recover(store, "nothing")).rejects.toBeInstanceOf(RouterError);
    await expect(r.save(sbx, store, { name: "../up" })).rejects.toThrow(/bad save name/);
    await expect(r.save(sbx, store, { path: "/" })).rejects.toThrow(/whole filesystem/);
  });

  it("puts a working folder back at its saved path when the new image runs commands in /", async () => {
    const daytona = new LocalProvider("daytona");
    const modal = new LocalProvider("modal");
    const r = router(daytona, modal);
    const store = folderStore(dir("sr-store-"));
    const sbx = await r.create({}, { provider: "daytona" });
    const home = daytona.boxes[0].home;
    writeFileSync(join(home, "a.txt"), "a\n");
    const saved = await r.save(sbx, store, { name: "job" });
    rmSync(join(home, "a.txt"));

    const other = await r.create({}, { provider: "modal" });
    const exec = modal.boxes[0].exec.bind(modal.boxes[0]);
    modal.boxes[0].exec = (cmd, opts) => (cmd === "pwd" ? Promise.resolve({ exitCode: 0, stdout: "/\n", stderr: "", durationMs: 1 }) : exec(cmd, opts));
    const back = await r.restore(other, store, "job");
    expect(back.to).toBe(saved.folder);
    expect(readFileSync(join(home, "a.txt"), "utf8")).toBe("a\n");
  });

  it("kills the new sandbox when the saved folder can't be put into it", async () => {
    const p = new LocalProvider("e2b");
    const r = router(p);
    const inner = folderStore(dir("sr-store-"));
    const sbx = await r.create({});
    writeFileSync(join(p.boxes[0].home, "a.txt"), "a\n");
    await r.save(sbx, inner, { name: "job" });
    // The archive vanished from the store; its record is still there.
    const store: SaveStore = { ...inner, get: async (key) => (key.endsWith(".tgz") ? undefined : inner.get(key)) };

    await expect(r.recover(store, "job")).rejects.toThrow(/missing from the store/);
    expect(p.boxes[1].killed).toBe(true);
  });
});

describe("keepSaved", () => {
  it("saves on the interval without overlapping, carries on after a failed save, and stops", async () => {
    // Only the interval is faked. The saves run real commands, waited for on the real event loop.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 200_000 && !done(); i++) await new Promise((res) => setImmediate(res));
      expect(done()).toBe(true);
    };
    try {
      const p = new LocalProvider("e2b");
      const r = router(p);
      const sbx = await r.create({});
      const puts: string[] = [];
      let failNext = false;
      const memory = new Map<string, Uint8Array>();
      const store: SaveStore = {
        async put(key, data) {
          if (failNext && key.endsWith(".tgz")) {
            failNext = false;
            throw new Error("store is down");
          }
          puts.push(key);
          memory.set(key, data);
        },
        get: async (key) => memory.get(key),
        delete: async (key) => void memory.delete(key),
      };
      const saves: string[] = [];
      const errors: unknown[] = [];
      expect(() => r.keepSaved(sbx, store, { everySeconds: 5 })).toThrow(/at least 30/);
      const keeper = r.keepSaved(sbx, store, { name: "long-run", everySeconds: 60, onSave: (s) => saves.push(s.at), onError: (e) => errors.push(e) });
      expect(keeper.last).toBeUndefined();

      writeFileSync(join(p.boxes[0].home, "progress.txt"), "1\n");
      await vi.advanceTimersByTimeAsync(59_000);
      expect(puts).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1_000);
      await until(() => saves.length === 1);
      expect(keeper.last?.name).toBe("long-run");

      failNext = true;
      await vi.advanceTimersByTimeAsync(60_000);
      await until(() => errors.length === 1);
      expect(saves).toHaveLength(1);

      writeFileSync(join(p.boxes[0].home, "progress.txt"), "3\n");
      await vi.advanceTimersByTimeAsync(60_000);
      await until(() => saves.length === 2);

      writeFileSync(join(p.boxes[0].home, "progress.txt"), "final\n");
      await keeper.stop({ save: true });
      expect(saves).toHaveLength(3);
      // One archive and one record are left, and it is the last one.
      expect([...memory.keys()].filter((k) => k.endsWith(".tgz"))).toHaveLength(1);
      const other = await r.create({});
      await r.restore(other, store, "long-run");
      expect(readFileSync(join(p.boxes[1].home, "progress.txt"), "utf8")).toBe("final\n");

      await vi.advanceTimersByTimeAsync(300_000);
      for (let i = 0; i < 2000; i++) await new Promise((res) => setImmediate(res));
      expect(saves).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
