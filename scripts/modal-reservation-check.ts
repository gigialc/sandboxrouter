/**
 * One-off measurement: does Modal bill the reservation or the use?
 *
 * Starts three sandboxes sized 2 vCPU / 4 GB in three ways, holds them for the same time, and prints
 * what Modal's own stats say was measured and what was billed:
 *
 *   reserved-idle  cpu 1 core, memory 4096 MiB reserved (the standard benchmark size); idle
 *   floor-idle     cpu 0.125 core, memory 128 MiB reserved, limits at 1 core / 4096 MiB; idle
 *   floor-busy     same as floor-idle, with one core busy and about 2 GB of memory held
 *
 * Run: MODAL_TOKEN_ID=... MODAL_TOKEN_SECRET=... npx tsx scripts/modal-reservation-check.ts [seconds=60] [out.json]
 * Costs about one cent.
 */
import { writeFileSync } from "node:fs";
import { ModalClient } from "modal";

const seconds = Number(process.argv[2] ?? 60);
const out = process.argv[3];
const CPU_USD_CORE_S = 0.00003942; // catalog: per physical core (2 vCPUs)
const MEM_USD_GIB_S = 0.024012 / 3600;

const FLOOR = { cpu: 0.125, cpuLimit: 1, memoryMiB: 128, memoryLimitMiB: 4096 };
const cases = [
  { name: "reserved-idle", size: { cpu: 1, memoryMiB: 4096 }, busy: false },
  { name: "floor-idle", size: FLOOR, busy: false },
  { name: "floor-busy", size: FLOOR, busy: true },
];
// One busy core, and 2 GB of memory actually touched (bytearray zero-fills its pages).
const BUSY = `python3 -c "
import time
held = bytearray(2 * 1024**3)
end = time.time() + ${seconds}
while time.time() < end: pass
"`;

const modal = new ModalClient();
const app = await modal.apps.fromName(process.env.SANDBOXROUTER_MODAL_APP ?? "sandboxrouter", { createIfMissing: true });
const image = modal.images.fromRegistry("python:3.13-slim");

const rows = await Promise.all(
  cases.map(async (c) => {
    const sb = await modal.sandboxes.create(app, image, { ...c.size, timeoutMs: (seconds + 120) * 1000 });
    const startedAt = new Date();
    try {
      // A new sandbox's command address can fail to resolve for a moment; the command has not started, so try again.
      for (let attempt = 1; ; attempt++) {
        try {
          const p = await sb.exec(["sh", "-c", c.busy ? BUSY : `sleep ${seconds}`], { timeoutMs: (seconds + 60) * 1000 });
          await p.wait();
          break;
        } catch (err) {
          if (attempt >= 8 || !/Name resolution failed|UNAVAILABLE/.test(String((err as Error)?.message))) throw err;
          console.error(`${c.name}: exec could not start (attempt ${attempt}), retrying`);
          await new Promise((r) => setTimeout(r, 4000));
        }
      }
    } finally {
      await sb.terminate();
    }
    const wallSeconds = (Date.now() - startedAt.getTime()) / 1000;
    return { ...c, sandboxId: sb.sandboxId, startedAt: startedAt.toISOString(), wallSeconds };
  }),
);

// Stats trail the sandbox by a little; read twice so a still-growing number shows.
for (const wait of [20, 60]) {
  await new Promise((r) => setTimeout(r, wait * 1000));
  const read = await Promise.all(
    rows.map(async (r) => {
      const s = await modal.cpClient.sandboxGetStats({ sandboxId: r.sandboxId, since: undefined, until: undefined });
      const fullReservationUsd = r.wallSeconds * (1 * CPU_USD_CORE_S + 4 * MEM_USD_GIB_S);
      return {
        case: r.name,
        sandboxId: r.sandboxId,
        reserved: r.size,
        wallSeconds: Math.round(r.wallSeconds),
        statsSeconds: Math.round(s.durationHours * 3600),
        datapoints: s.numDatapoints,
        measured: s.percentileStats,
        billedCpuCoreSeconds: s.billedCpuCoreSeconds,
        billedMemoryGibSeconds: s.billedMemoryGibSeconds,
        costUsd: s.cost === undefined ? undefined : Number(s.cost),
        costByResource: s.costByResource,
        fullReservationUsd: Number(fullReservationUsd.toFixed(6)),
        ratio: s.cost === undefined ? undefined : Number((Number(s.cost) / fullReservationUsd).toFixed(3)),
      };
    }),
  );
  console.log(`\n--- ${wait}s after the last read point ---`);
  console.log(JSON.stringify(read, null, 2));
  if (out) writeFileSync(out, JSON.stringify({ tool: "modal-reservation-check", date: new Date().toISOString(), seconds, entries: read }, null, 2) + "\n");
}
