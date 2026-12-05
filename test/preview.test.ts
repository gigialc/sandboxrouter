import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GATE_NODE, GATE_PYTHON } from "../src/gate-scripts.js";
import { listeningWarnings, previewLink, type GateRuntime, type PreviewLink } from "../src/preview.js";
import { RouterError } from "../src/types.js";
import { cleanup, LocalProvider, localRouter } from "./localbox.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The app behind the gate: pages, an asset, a slow streamed response, an echo, and a WebSocket echo. Bound to 127.0.0.1. */
function startApp(): Promise<{ server: http.Server; port: number; seen: { url: string; headers: http.IncomingHttpHeaders }[] }> {
  const seen: { url: string; headers: http.IncomingHttpHeaders }[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    const path = (req.url ?? "").split("?")[0];
    if (path === "/headers") return void res.end(JSON.stringify({ url: req.url, headers: req.headers }));
    if (path === "/asset.js") return void res.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "max-age=60" }).end("console.log('asset')");
    if (path === "/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: one\n\n");
      setTimeout(() => res.write("data: two\n\n"), 400);
      setTimeout(() => res.end("data: three\n\n"), 800);
      return;
    }
    if (path === "/echo") {
      const parts: Buffer[] = [];
      req.on("data", (d) => parts.push(d));
      req.on("end", () => res.end(`echo:${Buffer.concat(parts).toString()}`));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" }).end('<html><script src="asset.js"></script>the app</html>');
  });
  server.on("upgrade", (req, socket) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on("data", (d: Buffer) => {
      // One short masked text frame in, the same text out unmasked.
      const n = d[1] & 0x7f;
      const mask = d.subarray(2, 6);
      const text = Buffer.from(d.subarray(6, 6 + n).map((b, i) => b ^ mask[i % 4]));
      socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
    });
    socket.on("error", () => {});
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port, seen })));
}

interface Answer {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** When each piece arrived, ms after the request was sent. */
  times: number[];
  raw: string;
}

/** One raw request on its own connection, read until the gate closes it. */
function send(port: number, request: string | Buffer, holdOpenMs = 5000): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1");
    const parts: Buffer[] = [];
    const times: number[] = [];
    let t0 = 0;
    const timer = setTimeout(() => s.destroy(), holdOpenMs);
    s.on("connect", () => {
      t0 = Date.now();
      s.write(request);
    });
    s.on("data", (d) => {
      parts.push(d);
      times.push(Date.now() - t0);
    });
    s.on("error", reject);
    s.on("close", () => {
      clearTimeout(timer);
      const raw = Buffer.concat(parts).toString("latin1");
      const cut = raw.indexOf("\r\n\r\n");
      const lines = raw.slice(0, Math.max(0, cut)).split("\r\n");
      const headers: Record<string, string> = {};
      for (const l of lines.slice(1)) headers[l.slice(0, l.indexOf(":")).toLowerCase()] = l.slice(l.indexOf(":") + 1).trim();
      resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(lines[0] ?? "")?.[1] ?? 0), headers, body: cut < 0 ? "" : raw.slice(cut + 4), times, raw });
    });
  });
}

const get = (port: number, path: string, headers: Record<string, string> = {}, method = "GET") =>
  send(port, `${method} ${path} HTTP/1.1\r\nHost: preview.test\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);

/** Open a WebSocket through the gate, send one text frame, and return what came back. */
function wsEcho(port: number, path: string, headers: Record<string, string>, text: string): Promise<{ status: number; echoed?: string; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1");
    let buf = Buffer.alloc(0);
    let upgraded = false;
    s.on("connect", () =>
      s.write(
        `GET ${path} HTTP/1.1\r\nHost: preview.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n` +
          `${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`,
      ),
    );
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (!upgraded) {
        const cut = buf.indexOf("\r\n\r\n");
        if (cut < 0) return;
        const status = Number(/^HTTP\/1\.1 (\d+)/.exec(buf.toString("latin1"))?.[1] ?? 0);
        if (status !== 101) return void resolve({ status, socket: s });
        upgraded = true;
        buf = buf.subarray(cut + 4);
        const payload = Buffer.from(text);
        const mask = Buffer.from([1, 2, 3, 4]);
        s.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]))]));
      }
      if (upgraded && buf.length >= 2 && buf.length >= 2 + (buf[1] & 0x7f)) resolve({ status: 101, echoed: buf.subarray(2, 2 + (buf[1] & 0x7f)).toString(), socket: s });
    });
    s.on("error", reject);
    s.on("close", () => resolve({ status: upgraded ? 101 : 0, socket: s }));
  });
}

let app: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => {
  app = await startApp();
});
afterAll(() => {
  app.server.closeAllConnections();
  app.server.close();
  cleanup();
});

const sandbox = async (setup: Parameters<typeof LocalProvider.prototype.create>[0] = {}, withUrl = true) => {
  const p = new LocalProvider("e2b", (box) => {
    if (withUrl) box.url = (port) => `http://127.0.0.1:${port}/`;
  });
  const sbx = await localRouter(p).create(setup);
  return { sbx, box: p.boxes[0] };
};

describe.each<GateRuntime>(["node", "python3"])("the preview gate (%s)", (runtime) => {
  let link: PreviewLink;
  let port: number;
  let cookie: string;
  let revoke: () => Promise<void>;

  beforeAll(async () => {
    const { sbx } = await sandbox();
    link = await sbx.previewUrl(app.port, { expiresInSeconds: 120, runtime });
    revoke = link.revoke;
    port = link.gatePort!;
    cookie = `sr_gate_${port}=${link.token}`;
  });
  afterAll(() => revoke());

  it("returns a link with a 256-bit token, the expiry, and how it is enforced", () => {
    expect(link).toMatchObject({ via: "gate", runtime, port: app.port });
    expect(Buffer.from(link.token!, "base64url")).toHaveLength(32);
    expect(new URL(link.url).searchParams.get("sr_token")).toBe(link.token);
    const left = Date.parse(link.expiresAt) - Date.now();
    expect(left).toBeGreaterThan(100_000);
    expect(left).toBeLessThanOrEqual(120_000);
  });

  it("refuses a request with no token, and one with a wrong token, the same way", async () => {
    const none = await get(port, "/");
    const wrong = await get(port, `/?sr_token=${"A".repeat(43)}`);
    const wrongCookie = await get(port, "/", { Cookie: `sr_gate_${port}=${"B".repeat(43)}` });
    const short = await get(port, "/?sr_token=x");
    for (const r of [none, wrong, wrongCookie, short]) {
      expect(r.status).toBe(401);
      expect(r.headers["cache-control"]).toBe("no-store");
      expect(r.body).toBe(none.body);
    }
    expect(app.seen.some((s) => s.url.includes("AAAA"))).toBe(false);
  });

  it("answers the first visit with the cookie and a redirect to the same path without the token", async () => {
    const r = await get(port, `/page/one?a=1&sr_token=${link.token}&b=2`);
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe("/page/one?a=1&b=2");
    expect(r.headers["referrer-policy"]).toBe("no-referrer");
    expect(r.headers["cache-control"]).toBe("no-store");
    const set = r.headers["set-cookie"];
    expect(set.startsWith(`${cookie};`)).toBe(true);
    for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) expect(set).toContain(flag);
    expect(Number(/Max-Age=(\d+)/.exec(set)![1])).toBeLessThanOrEqual(120);
  });

  it("never redirects off the host", async () => {
    for (const path of ["//evil.example/x", "/\\evil.example/x", "///evil.example/x"]) {
      const r = await get(port, `${path}?sr_token=${link.token}`);
      expect(r.status).toBe(302);
      expect(r.headers.location).toBe("/evil.example/x");
    }
    // An absolute URL as the request target is not a path on this host.
    expect((await get(port, `http://evil.example/?sr_token=${link.token}`)).status).toBe(400);
  });

  it("serves the page and its assets with the cookie, passing the app's own headers through", async () => {
    const page = await get(port, "/", { Cookie: cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain("the app");
    const asset = await get(port, "/asset.js", { Cookie: cookie });
    expect(asset.status).toBe(200);
    expect(asset.body).toContain("console.log('asset')");
    expect(asset.headers["cache-control"]).toBe("max-age=60");
    expect(asset.headers.connection).toBe("close");
  });

  it("takes the token and its own cookie off before the app sees the request, and keeps Host, path and other cookies", async () => {
    const r = await get(port, `/headers?x=1&sr_token=${link.token}&y=%2F`, { Cookie: `theme=dark; ${cookie}; session=abc`, "X-Custom": "kept" });
    expect(r.status).toBe(200);
    const seen = JSON.parse(r.body.slice(r.body.indexOf("{"), r.body.lastIndexOf("}") + 1));
    expect(seen.url).toBe("/headers?x=1&y=%2F");
    expect(seen.headers.host).toBe("preview.test");
    expect(seen.headers.cookie).toBe("theme=dark; session=abc");
    expect(seen.headers["x-custom"]).toBe("kept");
    expect(JSON.stringify(app.seen)).not.toContain(link.token);

    const only = await get(port, "/headers", { Cookie: cookie });
    expect(JSON.parse(only.body.slice(only.body.indexOf("{"), only.body.lastIndexOf("}") + 1)).headers.cookie).toBeUndefined();
  });

  it("passes a streamed response on as it arrives", async () => {
    const r = await get(port, "/stream", { Cookie: cookie });
    expect(r.status).toBe(200);
    expect(r.body).toContain("data: one");
    expect(r.body).toContain("data: three");
    // The first piece is there well before the last one is written (800 ms after it).
    expect(r.times[0]).toBeLessThan(350);
    expect(r.times[r.times.length - 1]).toBeGreaterThan(600);
  });

  it("forwards a request body, with the cookie or with the token in the URL", async () => {
    const body = "hello=wörld";
    const length = Buffer.byteLength(body);
    const withCookie = await send(port, `POST /echo HTTP/1.1\r\nHost: preview.test\r\nCookie: ${cookie}\r\nContent-Length: ${length}\r\n\r\n${body}`);
    expect(withCookie.status).toBe(200);
    expect(Buffer.from(withCookie.body, "latin1").toString()).toContain(`echo:${body}`);
    const withToken = await send(port, `POST /echo?sr_token=${link.token} HTTP/1.1\r\nHost: preview.test\r\nContent-Length: 2\r\n\r\nhi`);
    expect(withToken.body).toContain("echo:hi");
  });

  it("carries a WebSocket both ways, and refuses one without the token", async () => {
    const ok = await wsEcho(port, "/ws", { Cookie: cookie }, "ping through the gate");
    expect(ok.status).toBe(101);
    expect(ok.echoed).toBe("ping through the gate");
    ok.socket.destroy();
    const byToken = await wsEcho(port, `/ws?sr_token=${link.token}`, {}, "with the link");
    expect(byToken.echoed).toBe("with the link");
    byToken.socket.destroy();
    expect(app.seen.filter((s) => s.url.startsWith("/ws")).every((s) => s.url === "/ws" && !s.headers.cookie)).toBe(true);
    const refused = await wsEcho(port, "/ws", {}, "no");
    expect(refused.status).toBe(401);
    refused.socket.destroy();
  });

  it("forwards one request per connection", async () => {
    const before = app.seen.length;
    const one = `GET /headers?n=1 HTTP/1.1\r\nHost: preview.test\r\nCookie: ${cookie}\r\n\r\n`;
    // The second request has no token: it must not reach the app on the first one's connection.
    const r = await send(port, `${one}GET /headers?n=2 HTTP/1.1\r\nHost: preview.test\r\n\r\n`);
    expect(r.raw.match(/HTTP\/1\.1 200/g)).toHaveLength(1);
    await sleep(100);
    expect(app.seen.slice(before).map((s) => s.url)).toEqual(["/headers?n=1"]);
  });

  it("bounds what it reads: big headers, chunked bodies and odd requests are refused before the app", async () => {
    const before = app.seen.length;
    expect((await get(port, "/", { Cookie: cookie, "X-Big": "x".repeat(40_000) })).status).toBe(431);
    expect((await send(port, `POST /echo HTTP/1.1\r\nHost: preview.test\r\nCookie: ${cookie}\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n0\r\n\r\n`)).status).toBe(411);
    expect((await send(port, `POST /echo HTTP/1.1\r\nHost: preview.test\r\nCookie: ${cookie}\r\nContent-Length: 2\r\nContent-Length: 5\r\n\r\nhi`)).status).toBe(400);
    expect((await send(port, `GET / HTTP/1.1\r\nHost: preview.test\r\nCookie: ${cookie}\r\n folded: x\r\n\r\n`)).status).toBe(400);
    expect((await send(port, "nonsense\r\n\r\n")).status).toBe(400);
    expect(app.seen.length).toBe(before);
  });

  it("stops at the expiry: new requests get 410 and open connections are cut", async () => {
    const { sbx } = await sandbox();
    const short = await sbx.previewUrl(app.port, { expiresInSeconds: 2, runtime });
    const c = `sr_gate_${short.gatePort}=${short.token}`;
    expect((await get(short.gatePort!, "/", { Cookie: c })).status).toBe(200);
    const ws = await wsEcho(short.gatePort!, "/ws", { Cookie: c }, "open");
    expect(ws.echoed).toBe("open");
    const cut = new Promise<boolean>((res) => ws.socket.on("close", () => res(true)));
    await sleep(2800);
    expect(await Promise.race([cut, sleep(50).then(() => false)])).toBe(true);
    const late = await get(short.gatePort!, "/", { Cookie: c });
    expect(late.status).toBe(410);
    expect((await get(short.gatePort!, `/?sr_token=${short.token}`)).status).toBe(410);
    await short.revoke();
  });

  it("revoke() stops the link at once, and leaves nothing running", async () => {
    const { sbx } = await sandbox();
    const other = await sbx.previewUrl(app.port, { expiresInSeconds: 60, runtime });
    expect((await get(other.gatePort!, "/", { Cookie: `sr_gate_${other.gatePort}=${other.token}` })).status).toBe(200);
    await other.revoke();
    await sleep(1200);
    await expect(get(other.gatePort!, "/")).rejects.toThrow(/ECONNREFUSED/);
  });

  it("private: false lets anyone in until the expiry, with no token in the link", async () => {
    const { sbx } = await sandbox();
    const open = await sbx.previewUrl(app.port, { expiresInSeconds: 2, private: false, runtime });
    expect(open.token).toBeUndefined();
    expect(open.url).not.toContain("sr_token");
    expect((await get(open.gatePort!, "/")).status).toBe(200);
    await sleep(2600);
    expect((await get(open.gatePort!, "/")).status).toBe(410);
    await open.revoke();
  });

  it("answers 502 when nothing listens on the app's port", async () => {
    const { sbx } = await sandbox();
    const free = await new Promise<number>((res) => {
      const s = net.createServer().listen(0, "127.0.0.1", () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => res(p));
      });
    });
    const dead = await sbx.previewUrl(free, { expiresInSeconds: 30, runtime });
    const r = await get(dead.gatePort!, "/", { Cookie: `sr_gate_${dead.gatePort}=${dead.token}` });
    expect(r.status).toBe(502);
    expect(r.body).toContain(`127.0.0.1:${free}`);
    await dead.revoke();
  });
});

describe("previewUrl", () => {
  it("keeps the token out of the sandbox: only its hash is on the command line and in files", async () => {
    const { sbx } = await sandbox();
    await sbx.exec("touch before");
    const link = await sbx.previewUrl(app.port, { expiresInSeconds: 30 });
    const hash = createHash("sha256").update(link.token!).digest("hex");
    // Plain files written since: other tests' leftovers in /tmp (named pipes among them) are not read.
    const files = "find /tmp/sr-gate-* /tmp/sr-run-* -type f -newer before 2>/dev/null";
    expect((await sbx.exec(`${files} | grep -c gate.js`)).stdout.trim()).toBe("1");
    const found = await sbx.exec(`${files} | xargs grep -l -e ${link.token} 2>/dev/null | wc -l; ${files} | xargs grep -l -e ${hash} 2>/dev/null | wc -l`);
    const [withToken, withHash] = found.stdout.trim().split("\n").map((n) => Number(n.trim()));
    expect(withToken).toBe(0);
    expect(withHash).toBeGreaterThan(0);
    await link.revoke();
  });

  it("uses a port named at create for the gate, or the one asked for", async () => {
    const free = () =>
      new Promise<number>((res) => {
        const s = net.createServer().listen(0, "127.0.0.1", () => {
          const p = (s.address() as AddressInfo).port;
          s.close(() => res(p));
        });
      });
    const named = await free();
    const { sbx } = await sandbox({ ports: [app.port, named] });
    const a = await sbx.previewUrl(app.port, { expiresInSeconds: 30 });
    expect(a.gatePort).toBe(named);
    const asked = await free();
    const b = await sbx.previewUrl(app.port, { expiresInSeconds: 30, gatePort: asked });
    expect(b.gatePort).toBe(asked);
    // That port is taken now: a second gate asked onto it says so.
    await expect(sbx.previewUrl(app.port, { expiresInSeconds: 30, gatePort: asked })).rejects.toThrow(/no port to listen on/);
    await sbx.revokePreviews();
    await sleep(1200);
    await expect(get(named, "/")).rejects.toThrow(/ECONNREFUSED/);
    await expect(get(asked, "/")).rejects.toThrow(/ECONNREFUSED/);
  });

  it("says unsupported where the provider has no port URLs, and where the image has neither node nor python3", async () => {
    const none = await sandbox({}, false);
    await expect(none.sbx.previewUrl(3000)).rejects.toMatchObject({ code: "unsupported", message: expect.stringContaining("no public URL") });

    const bare = await sandbox();
    // Only the basic tools: no node, no python3.
    bare.box.path = "/bin:/usr/bin:/nonexistent";
    // One at a time: dash's `command -v` looks at its first name only.
    const has = await bare.sbx.exec("for t in node python3; do command -v $t; done; exit 0");
    if (has.stdout.trim() === "") {
      await expect(bare.sbx.previewUrl(3000)).rejects.toMatchObject({ code: "unsupported", message: expect.stringMatching(/needs node or python3.*neither/) });
    } else if (!has.stdout.includes("node")) {
      await expect(bare.sbx.previewUrl(3000, { runtime: "node" })).rejects.toMatchObject({ code: "unsupported", message: expect.stringMatching(/needs node.*only python3/) });
    }
  });

  it("uses the provider's own private link where it has one, and the gate when asked", async () => {
    let revoked = 0;
    const p = new LocalProvider("daytona", (box) => {
      box.url = (port) => `http://127.0.0.1:${port}/`;
      box.privateUrl = async (port, seconds) => ({ url: `https://${port}-signed.example/`, expiresAt: new Date(Date.now() + seconds * 1000), revoke: async () => void revoked++ });
    });
    const sbx = await localRouter(p).create({});
    const link = await sbx.previewUrl(8080, { expiresInSeconds: 600 });
    expect(link).toMatchObject({ via: "native", url: "https://8080-signed.example/", port: 8080, warnings: [] });
    expect(link.token).toBeUndefined();
    await link.revoke();
    expect(revoked).toBe(1);
    const gated = await sbx.previewUrl(app.port, { expiresInSeconds: 30, via: "gate" });
    expect(gated.via).toBe("gate");
    await gated.revoke();
  });

  it("checks its arguments", async () => {
    const { sbx } = await sandbox();
    for (const bad of [() => sbx.previewUrl(0), () => sbx.previewUrl(3000, { expiresInSeconds: 0 }), () => sbx.previewUrl(3000, { expiresInSeconds: 1.5 }), () => sbx.previewUrl(3000, { gatePort: 3000 })]) {
      await expect(bad()).rejects.toBeInstanceOf(RouterError);
    }
  });

  it("warns when the app's port is open to every interface, from the sandbox's socket table", async () => {
    const table = (rows: string[]) => ({
      provider: "e2b",
      exec: async () => ({ exitCode: 0, stdout: ["proc=1", ...rows].join("\n"), stderr: "", durationMs: 1 }),
    });
    // Port 3000 is 0BB8.
    const all = await listeningWarnings(table(["   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  0 0 1 1"]), 3000);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatch(/every interface.*bind the app to 127\.0\.0\.1/);
    expect(await listeningWarnings(table(["   0: 0100007F:0BB8 00000000:0000 0A 0 0"]), 3000)).toEqual([]);
    expect((await listeningWarnings(table(["   0: 00000000000000000000000000000000:0BB8 00000000000000000000000000000000:0000 0A 0 0"]), 3000))[0]).toMatch(/every interface/);
    expect((await listeningWarnings(table(["   0: 00000000000000000000000001000000:0BB8 00000000000000000000000000000000:0000 0A 0 0"]), 3000))[0]).toMatch(/::1/);
    // A connection from that port is not a listener.
    expect((await listeningWarnings(table(["   1: 0100007F:1234 0100007F:0BB8 01 0 0"]), 3000))[0]).toMatch(/nothing is listening/);
    expect((await listeningWarnings({ provider: "modal", exec: async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 }) }, 3000))[0]).toMatch(/could not check/);
  });

  it("says so when the provider's own URL for the app's port answers, which goes around the gate", async () => {
    const table = (row: string) => ({
      provider: "novita",
      url: async (port: number) => `https://${port}-box.example/`,
      exec: async () => ({ exitCode: 0, stdout: `proc=1\n${row}`, stderr: "", durationMs: 1 }),
    });
    const loopback = table("   0: 0100007F:0BB8 00000000:0000 0A 0 0");
    const reached = await listeningWarnings(loopback, 3000, async () => 200);
    expect(reached).toHaveLength(1);
    expect(reached[0]).toMatch(/novita's own URL for port 3000 answers \(HTTP 200\).*goes around the gate.*forwards to local ports/);
    // A gateway error, or no answer at all, is not the app.
    expect(await listeningWarnings(loopback, 3000, async () => 502)).toEqual([]);
    expect(await listeningWarnings(loopback, 3000, async () => undefined)).toEqual([]);
    const open = await listeningWarnings(table("   0: 00000000:0BB8 00000000:0000 0A 0 0"), 3000, async () => 404);
    expect(open[0]).toMatch(/answers \(HTTP 404\).*bind the app to 127\.0\.0\.1/);
  });

  it("warns when a provider's own preview cannot reach an app bound to 127.0.0.1", async () => {
    const box = (row: string) => ({
      provider: "blaxel",
      exec: async () => ({ exitCode: 0, stdout: `proc=1\n${row}`, stderr: "", durationMs: 1 }),
      writeFile: async () => {},
      spawn: async () => {
        throw new Error("no gate here");
      },
      privateUrl: async (port: number, seconds: number) => ({ url: `https://p${port}.example/?bl_preview_token=t`, expiresAt: new Date(Date.now() + seconds * 1000), reaches: "interface" as const, revoke: async () => {} }),
    });
    const local = await previewLink(box("   0: 0100007F:0BB8 00000000:0000 0A 0 0"), 3000);
    expect(local.via).toBe("native");
    expect(local.warnings[0]).toMatch(/loopback interface only.*bind the app to 0\.0\.0\.0/);
    expect((await previewLink(box("   0: 00000000:0BB8 00000000:0000 0A 0 0"), 3000)).warnings).toEqual([]);
  });

  it("has gate scripts that fit a raw template string and exist for both runtimes", () => {
    for (const script of [GATE_NODE, GATE_PYTHON]) {
      expect(script.length).toBeGreaterThan(2000);
      expect(script).not.toContain("console.log");
      expect(script).not.toMatch(/print\(/);
    }
  });
});
