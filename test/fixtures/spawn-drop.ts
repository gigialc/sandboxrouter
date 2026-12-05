// Run as its own process by spawn.test.ts: it must end by itself while its two commands still run.
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { spawnCommand, type SpawnBox } from "../../src/spawn.js";

const box: SpawnBox = {
  provider: "local",
  exec: (cmd) =>
    new Promise((resolve) => {
      const started = Date.now();
      execFile("sh", ["-c", cmd], (error, stdout, stderr) => {
        resolve({ exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr, durationMs: Date.now() - started });
      });
    }),
  async writeFile(path, content) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  },
};

// One handle is dropped without a word. The other is waited on and then detached.
const dropped = await spawnCommand(box, "sleep 20", { pollMs: 50 });
const detached = await spawnCommand(box, "sleep 20", { pollMs: 50 });
const waiting = detached.wait().catch((e: Error) => e.message);
await new Promise((res) => setTimeout(res, 200));
detached.detach();
console.log(JSON.stringify({ ids: [dropped.id, detached.id], detached: await waiting }));
