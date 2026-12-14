import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, rmSync, statSync, writeSync, ftruncateSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RunCloudProvider } from "../src/providers/runcloud.js";
import { describeConformance } from "./conformance.js";

/**
 * A stand-in for api.run.cloud following its sandbox routes and guest agent: sandboxes go pending ->
 * starting -> running, /exec runs argv for real and kills the whole process group at timeout_seconds
 * (exit_code -1), /exec/stream does the same over a WebSocket and sends the output as it comes, and
 * /fs reads and writes real files in base64 chunks, reporting errors in the body.
 */
let server: Server;
let base = "";
const root = mkdtempSync(join(tmpdir(), "sbr-runcloud-"));
const seen: { method: string; path: string; auth?: string; body?: any }[] = [];
const sandboxes = new Map<string, { state: string; polls: number; last_error?: string }>();
let n = 0;
/** What the next created sandbox ends as instead of running. */
let failNext: { state: string; last_error: string } | undefined;
let resumeMoves = false;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const url = new URL(req.url!, base);
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ method: req.method!, path: url.pathname, auth: req.headers.authorization, body });
    const send = (status: number, obj?: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(obj === undefined ? "" : JSON.stringify(obj));
    };
    // rc_stream_off: a key the REST API takes and the stream refuses, to show the buffered fallback.
    if (req.headers.authorization !== "Bearer rc_test" && req.headers.authorization !== "Bearer rc_stream_off") return send(401, { code: "unauthorized", detail: "invalid API key" });
    const p = url.pathname;
    if (p === "/run-cloud/sandboxes" && req.method === "POST") {
      const id = `sbx_${++n}`;
      sandboxes.set(id, { state: "pending", polls: 0 });
      return send(201, { id, state: "pending", image: body.image, milli_cpu: body.cpu * 1000, mem_mb: body.memory });
    }
    const m = p.match(/^\/run-cloud\/sandboxes\/([^/]+)(?:\/(.+))?$/);
    const s = m && sandboxes.get(m[1]);
    if (!m || !s) return send(404, { code: "not_found", detail: "sandbox not found" });
    const [, id, action] = m;
    const view = () => ({ id, state: s.state, ...(s.last_error ? { last_error: s.last_error } : {}) });
    if (!action && req.method === "DELETE") {
      s.state = "destroyed";
      return send(204);
    }
    if (!action && req.method === "GET") {
      s.polls++;
      if (s.state === "pending") s.state = "starting";
      else if (s.state === "starting") {
        if (failNext) {
          Object.assign(s, failNext);
          failNext = undefined;
        } else s.state = "running";
      }
      return send(200, view());
    }
    if (action === "pause") {
      s.state = "paused";
      return send(200, view());
    }
    if (action === "resume") {
      if (resumeMoves && s.state === "paused") {
        // The first answer: the sandbox is moving to another host and still reads paused.
        resumeMoves = false;
        return send(202, view());
      }
      if (s.state === "paused") s.state = "running";
      return send(200, view());
    }
    if (action === "tunnels") {
      return send(201, { id: `tun_${body.port}`, sandboxId: id, url: `https://p${body.port}-${id}.tunnel.test`, port: body.port, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (s.state !== "running") return send(409, { code: "sandbox_not_running", detail: `sandbox is ${s.state}` });
    if (action === "timeout") {
      return send(200, view());
    }
    if (action === "exec") {
      let stdout = "";
      let stderr = "";
      run(body, (stream, d) => (stream === "stdout" ? (stdout += d) : (stderr += d)), (code) => send(200, { exit_code: code, stdout, stderr }));
      return;
    }
    if (action === "fs") {
      try {
        if (body.op === "read") {
          const size = statSync(body.path).size;
          const buf = readFileSync(body.path).subarray(body.offset, body.offset + body.length);
          const next = body.offset + buf.length;
          return send(200, { ...(buf.length ? { content: buf.toString("base64") } : {}), ...(next >= size ? { eof: true } : {}), ...(next ? { next_offset: next } : {}), ...(size ? { size } : {}) });
        }
        if (body.op === "write") {
          const data = Buffer.from(body.content ?? "", "base64");
          mkdirSync(dirname(body.path), { recursive: true });
          const fd = openSync(body.path, body.truncate === false ? "a+" : "w");
          if (body.truncate === false) ftruncateSync(fd, Math.max(body.offset, statSync(body.path).size));
          writeSync(fd, data, 0, data.length, body.offset);
          closeSync(fd);
          const next = body.offset + data.length;
          return send(200, next ? { next_offset: next } : {});
        }
      } catch (e) {
        return send(200, { error: (e as Error).message.replace(/^ENOENT: /, "") });
      }
    }
    return send(404, { detail: "no route" });
  });
  server.on("upgrade", streamExec);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

/** Run argv like the guest agent: kill the whole process group at timeout_seconds (-1); a command that cannot start exits 127. */
function run(body: any, onData: (stream: "stdout" | "stderr", d: Buffer) => void, onExit: (code: number) => void): ChildProcess {
  const [cmd, ...args] = body.cmd as string[];
  const child = spawn(cmd, args, { cwd: body.cwd ?? root, env: { ...process.env, ...(body.env ?? {}) }, detached: true });
  let failed: Error | undefined;
  child.stdout!.on("data", (d) => onData("stdout", d));
  child.stderr!.on("data", (d) => onData("stderr", d));
  child.on("error", (e) => (failed = e));
  const timer = setTimeout(() => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }, (body.timeout_seconds ?? 3600) * 1000);
  child.on("close", (code) => {
    clearTimeout(timer);
    if (failed) {
      onData("stderr", Buffer.from(`guestagent: ${failed.message}\n`));
      return onExit(127);
    }
    onExit(code ?? -1);
  });
  return child;
}

/** A server-side WebSocket frame: unmasked, final. */
function wsFrame(opcode: number, payload: Buffer): Buffer {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]);
  return Buffer.concat([head, payload]);
}

/** One client frame (always masked) off the front of `buf`, or undefined until it has all arrived. */
function wsRead(buf: Buffer): { opcode: number; payload: Buffer; rest: Buffer } | undefined {
  if (buf.length < 2) return;
  let n = buf[1] & 127;
  let at = 2;
  if (n === 126) [n, at] = [buf.readUInt16BE(2), 4];
  else if (n === 127) [n, at] = [Number(buf.readBigUInt64BE(2)), 10];
  if (buf.length < at + 4 + n) return;
  const mask = buf.subarray(at, at + 4);
  const payload = Buffer.from(buf.subarray(at + 4, at + 4 + n)).map((b, i) => b ^ mask[i % 4]);
  return { opcode: buf[0] & 15, payload: Buffer.from(payload), rest: buf.subarray(at + 4 + n) };
}

/** GET /run-cloud/sandboxes/:id/exec/stream?mode=command, as a WebSocket. */
function streamExec(req: IncomingMessage, socket: Duplex) {
  const url = new URL(req.url!, base);
  const m = url.pathname.match(/^\/run-cloud\/sandboxes\/([^/]+)\/exec\/stream$/);
  seen.push({ method: "WS", path: url.pathname, auth: req.headers.authorization });
  if (!m || url.searchParams.get("mode") !== "command") return socket.destroy();
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const send = (obj: unknown) => socket.write(wsFrame(1, Buffer.from(JSON.stringify(obj))));
  const close = (code: number, reason = "") => {
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code);
    payload.write(reason, 2);
    socket.end(wsFrame(8, payload));
  };
  if (req.headers.authorization !== "Bearer rc_test") return close(4401, "Unauthorized");
  const s = sandboxes.get(m[1]);
  if (!s) return close(4404, "Not found");
  if (s.state !== "running") return close(4409, `sandbox is ${s.state}, not running`);
  let buf = Buffer.alloc(0);
  let started = false;
  socket.on("data", (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    for (let f = wsRead(buf); f; f = wsRead(buf)) {
      buf = f.rest;
      if (f.opcode === 8) return socket.end();
      if (f.opcode !== 1 || started) continue;
      started = true;
      const body = JSON.parse(f.payload.toString());
      seen.push({ method: "WS", path: url.pathname, body });
      run(body, (stream, data) => send({ stream, data: data.toString("base64") }), (code) => {
        send({ stream: "exit", code });
        close(1000);
      });
    }
  });
  socket.on("error", () => {});
}

afterAll(() => {
  server?.close();
  rmSync(root, { recursive: true, force: true });
});

const p = () => new RunCloudProvider("rc_test", base);

describe("runcloud", () => {
  it("is configured only with a key", () => {
    expect(new RunCloudProvider(undefined, base).configured()).toBe(false);
    expect(p().configured()).toBe(true);
  });

  it("creates a sandbox with the requested size, image, hard lifetime and tags, then waits for running", async () => {
    seen.length = 0;
    const sbx = await p().create({ vcpu: 4, memoryGb: 8, timeoutMinutes: 20, image: { runcloud: "python:3.12-slim" }, metadata: { job: "j1" } });
    const create = seen.find((s) => s.method === "POST" && s.path === "/run-cloud/sandboxes")!;
    expect(create.auth).toBe("Bearer rc_test");
    expect(create.body).toEqual({ image: "python:3.12-slim", cpu: 4, memory: 8192, timeoutSeconds: 1200, onTimeout: "destroy", tags: { job: "j1" }, wait: false });
    expect(seen.filter((s) => s.method === "GET" && s.path === `/run-cloud/sandboxes/${sbx.nativeId}`).length).toBe(2);
    await sbx.kill();
  });

  it("defaults to the agent-base image at 2 vCPU / 4 GB", async () => {
    seen.length = 0;
    const sbx = await p().create({});
    expect(seen[0].body).toMatchObject({ image: "runcloud/agent-base", cpu: 2, memory: 4096, timeoutSeconds: 1800 });
    await sbx.kill();
  });

  it("reserves cpuUtilization of the size and bursts to the full size", async () => {
    seen.length = 0;
    const sbx = await p().create({ vcpu: 2, memoryGb: 4, cpuUtilization: 0.1 });
    expect(seen[0].body).toMatchObject({ cpu: 0.2, cpuLimit: 2, memory: 4096 });
    await sbx.kill();
    seen.length = 0;
    const small = await p().create({ vcpu: 0.5, cpuUtilization: 0.01 });
    expect(seen[0].body).toMatchObject({ cpu: 0.125, cpuLimit: 0.5 });
    await small.kill();
    seen.length = 0;
    const full = await p().create({ vcpu: 2, cpuUtilization: 1 });
    expect(seen[0].body.cpu).toBe(2);
    expect(seen[0].body).not.toHaveProperty("cpuLimit");
    await full.kill();
  });

  it("surfaces API errors with their status", async () => {
    await expect(new RunCloudProvider("nope", base).create({})).rejects.toMatchObject({ status: 401, message: expect.stringContaining("unauthorized: invalid API key") });
  });

  it("reports a full fleet as a 409 so the router falls back, and destroys the sandbox", async () => {
    seen.length = 0;
    failNext = { state: "destroyed", last_error: "no host with capacity for 2000m/4096MiB" };
    await expect(p().create({})).rejects.toMatchObject({ status: 404 });
    failNext = { state: "interrupted", last_error: "no host with capacity" };
    await expect(p().create({})).rejects.toMatchObject({ status: 409, message: expect.stringContaining("no host with capacity") });
    failNext = { state: "interrupted", last_error: "boot failed" };
    await expect(p().create({})).rejects.toMatchObject({ status: 502, message: expect.stringContaining("boot failed") });
    expect(seen.filter((s) => s.method === "DELETE").length).toBe(3);
  });

  it("sends argv, cwd, merged env and the timeout to /exec", async () => {
    const sbx = await p().create({ env: { BASE: "b" } });
    seen.length = 0;
    const r = await sbx.exec('printf "%s %s" "$BASE" "$X"; exit 2', { cwd: "/tmp", env: { X: "x" }, timeoutSeconds: 7 });
    expect(r).toMatchObject({ exitCode: 2, stdout: "b x", stderr: "" });
    expect(seen[0].body).toEqual({ cmd: ["/bin/sh", "-c", 'printf "%s %s" "$BASE" "$X"; exit 2'], cwd: "/tmp", env: { BASE: "b", X: "x" }, timeout_seconds: 7 });
    await sbx.kill();
  });

  it("round-trips files larger than one chunk, and empty ones", async () => {
    const sbx = await p().create({});
    const big = new Uint8Array(1_300_000).map((_, i) => (i * 7) % 256);
    await sbx.writeFile(join(root, "big.bin"), big);
    expect(Buffer.from(await sbx.readFile(join(root, "big.bin"))).equals(Buffer.from(big))).toBe(true);
    await sbx.writeFile(join(root, "empty"), "");
    expect((await sbx.readFile(join(root, "empty"))).length).toBe(0);
    await expect(sbx.readFile(join(root, "missing"))).rejects.toMatchObject({ status: 404 });
    await sbx.kill();
  });

  it("opens a tunnel for a port and reuses it while it is valid", async () => {
    const sbx = await p().create({});
    seen.length = 0;
    expect(await sbx.url!(3000)).toBe(`https://p3000-${sbx.nativeId}.tunnel.test`);
    expect(await sbx.url!(3000)).toBe(`https://p3000-${sbx.nativeId}.tunnel.test`);
    expect(seen.filter((s) => s.path.endsWith("/tunnels"))).toHaveLength(1);
    expect(seen[0].body).toEqual({ port: 3000 });
    await sbx.kill();
  });

  it("connect resumes a paused sandbox, repeating the resume while it moves hosts", async () => {
    const sbx = await p().create({});
    await sbx.pause!();
    resumeMoves = true;
    seen.length = 0;
    const again = await p().connect(sbx.nativeId);
    expect((await again.exec("echo up")).stdout).toBe("up\n");
    expect(seen.filter((s) => s.path.endsWith("/resume"))).toHaveLength(2);
    await sbx.kill();
   }, 15_000);

  it("streams output over /exec/stream when a callback listens, and uses the buffered /exec when none does", async () => {
    const sbx = await p().create({ env: { BASE: "b" } });
    seen.length = 0;
    const chunks: { text: string; at: number }[] = [];
    const t0 = Date.now();
    const r = await sbx.exec('printf "%s " "$BASE" "$X"; sleep 0.6; echo done; echo err >&2; exit 3', {
      cwd: "/tmp",
      env: { X: "x" },
      timeoutSeconds: 9,
      onStdout: (text) => chunks.push({ text, at: Date.now() - t0 }),
    });
    expect(r).toMatchObject({ exitCode: 3, stdout: "b x done\n", stderr: "err\n" });
    expect(chunks[0]).toMatchObject({ text: "b x " });
    expect(chunks[0].at).toBeLessThan(r.durationMs - 400);
    const ws = seen.filter((s) => s.method === "WS");
    expect(ws[0].auth).toBe("Bearer rc_test");
    expect(ws[1].body).toEqual({ cmd: ["/bin/sh", "-c", expect.any(String)], cwd: "/tmp", env: { BASE: "b", X: "x" }, timeout_seconds: 9 });
    expect(seen.some((s) => s.path.endsWith("/exec"))).toBe(false);
    seen.length = 0;
    expect((await sbx.exec("echo quiet")).stdout).toBe("quiet\n");
    expect(seen.map((s) => s.method)).toEqual(["POST"]);
    await sbx.kill();
  });

  it("keeps a multi-byte character whole when it is split across stream frames", async () => {
    const sbx = await p().create({});
    const parts: string[] = [];
    const r = await sbx.exec("printf '\\303'; sleep 0.2; printf '\\251\\n'", { onStdout: (t) => parts.push(t) });
    expect(r.stdout).toBe("é\n");
    expect(parts.join("")).toBe("é\n");
    await sbx.kill();
  });

  it("reports a stream timeout like the buffered exec", async () => {
    const sbx = await p().create({});
    await expect(sbx.exec("sleep 5", { timeoutSeconds: 1, onStdout: () => {} })).rejects.toMatchObject({ status: 504 });
    await sbx.kill();
  });

  it("falls back to the buffered /exec when the stream refuses the key or the runtime has no WebSocket", async () => {
    const off = new RunCloudProvider("rc_stream_off", base);
    const sbx = await off.create({});
    seen.length = 0;
    const got: string[] = [];
    expect((await sbx.exec("echo hi", { onStdout: (t) => got.push(t) })).stdout).toBe("hi\n");
    expect(got).toEqual(["hi\n"]);
    expect(seen.map((s) => `${s.method} ${s.path.split("/").pop()}`)).toEqual(["WS stream", "POST exec"]);
    vi.stubGlobal("WebSocket", undefined);
    try {
      seen.length = 0;
      expect((await sbx.exec("echo again", { onStdout: () => {} })).stdout).toBe("again\n");
      expect(seen.map((s) => s.method)).toEqual(["POST"]);
    } finally {
      vi.unstubAllGlobals();
    }
    await sbx.kill();
  });

  it("a stream to a paused sandbox rejects with 409", async () => {
    const sbx = await p().create({});
    await sbx.pause!();
    await expect(sbx.exec("echo x", { onStdout: () => {} })).rejects.toMatchObject({ status: 409 });
    await sbx.kill();
  });

  it("endAfter restarts the lifetime in whole seconds, at most a day", async () => {
    const sbx = await p().create({});
    seen.length = 0;
    const before = Date.now();
    const { endsAt } = await sbx.endAfter!(90.2);
    expect(seen[0]).toMatchObject({ method: "POST", path: `/run-cloud/sandboxes/${sbx.nativeId}/timeout`, body: { timeoutSeconds: 91 } });
    expect(endsAt.getTime() - before).toBeGreaterThanOrEqual(91_000);
    await sbx.endAfter!(200_000);
    expect(seen[1].body).toEqual({ timeoutSeconds: 86_400 });
    await sbx.kill();
  });
});

describeConformance("runcloud", { provider: p, dir: root });
