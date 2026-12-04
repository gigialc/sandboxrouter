/**
 * The preview gate: a small reverse proxy that runs inside the sandbox, in front of one port of the
 * app, and lets a request through only when it carries the link's token. Two versions that behave
 * the same, one for `node` and one for `python3`, standard library only, so it runs on whatever
 * the image has. `preview.ts` starts it and says what it is for; the rules it keeps are below.
 *
 *   gate <listen ports, comma separated, 0 = any free> <app port> <seconds to live> <sha256 of the token, hex, or "-"> <its folder>
 *
 * - It only ever connects to 127.0.0.1:<app port>.
 * - A request is let through when the gate's cookie holds the token, or (not for a page a browser
 *   opens: see next) when `?sr_token=` does. The token is compared as a SHA-256 in constant time;
 *   the gate is given only that hash, never the token.
 * - A GET or HEAD that brings a valid `?sr_token=` and no cookie is answered with a redirect to the
 *   same path without the token, and the cookie (HttpOnly, Secure, SameSite=Lax, Path=/). The
 *   redirect is always to a path on the same host.
 * - The token parameter and the gate's cookie are taken off before the request goes to the app.
 * - One request per connection: the gate reads one request head (32 KB at most), forwards exactly
 *   its body (`Content-Length`; a chunked request body is refused with 411) and marks both sides
 *   `Connection: close`. An upgraded connection (WebSocket) is one client's and is piped until it ends.
 * - Responses are passed on as they arrive, never held back or stored.
 * - After the expiry every open connection is cut and every request gets 410. The gate leaves when
 *   its folder is removed (`revoke()`), and ten minutes after the expiry.
 * - Nothing about a request is written anywhere.
 *
 * Neither script may contain a backtick or a dollar-brace: they are raw template strings.
 */
export const GATE_NODE = String.raw`"use strict";
var net = require("net"), fs = require("fs"), crypto = require("crypto");
var a = process.argv.slice(2);
var PORTS = a[0].split(",").map(Number), TARGET = Number(a[1]), TTL = Number(a[2]), HASH = a[3], DIR = a[4];
var OPEN = HASH === "-";
var WANT = OPEN ? null : Buffer.from(HASH, "hex");
var NOW = function () { return Date.now(); };
var exp = NOW() + TTL * 1000, expired = false, leaveAt = 0;
var MAX_HEAD = 32768, COOKIE = "";
var socks = new Set();
var NAME = /^[!#$%&'*+.^_|~0-9A-Za-z-]+$/;
var TOKEN = /^[A-Za-z0-9_-]{16,256}$/;

function ok(tok) {
  if (OPEN) return true;
  if (typeof tok !== "string" || !TOKEN.test(tok)) tok = "";
  return crypto.timingSafeEqual(crypto.createHash("sha256").update(tok, "latin1").digest(), WANT);
}

function reply(s, code, reason, extra, body) {
  var b = Buffer.from(body || "");
  var head = "HTTP/1.1 " + code + " " + reason + "\r\n" + (extra || "") +
    "Content-Type: text/plain; charset=utf-8\r\nContent-Length: " + b.length +
    "\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n";
  s.removeAllListeners("data");
  s.on("data", function () {});
  s.resume();
  s.end(Buffer.concat([Buffer.from(head, "latin1"), b]));
  setTimeout(function () { s.destroy(); }, 5000).unref();
}

function onConn(c) {
  socks.add(c);
  c.on("close", function () { socks.delete(c); });
  c.on("error", function () {});
  c.setTimeout(30000, function () { c.destroy(); });
  var buf = Buffer.alloc(0);
  function onData(d) {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    var i = buf.indexOf("\r\n\r\n");
    if (i < 0 ? buf.length > MAX_HEAD : i > MAX_HEAD) {
      c.removeListener("data", onData);
      return reply(c, 431, "Request Header Fields Too Large", "", "The request headers are too large.\n");
    }
    if (i < 0) return;
    c.removeListener("data", onData);
    c.pause();
    c.setTimeout(0);
    handle(c, buf.slice(0, i).toString("latin1"), buf.slice(i + 4));
  }
  c.on("data", onData);
}

function handle(c, head, rest) {
  var bad = function () { reply(c, 400, "Bad Request", "", "Bad request.\n"); };
  var lines = head.split("\r\n");
  var m = /^([A-Z]+) (\S+) (HTTP\/1\.[01])$/.exec(lines[0]);
  if (!m || m[2].charAt(0) !== "/" || lines.length > 201) return bad();
  if (NOW() >= exp) return reply(c, 410, "Gone", "", "This preview link has expired.\n");
  var hs = [], k, j, n;
  for (k = 1; k < lines.length; k++) {
    j = lines[k].indexOf(":");
    if (j <= 0 || !NAME.test(lines[k].slice(0, j)) || /[\0\r\n]/.test(lines[k])) return bad();
    hs.push([lines[k].slice(0, j), lines[k].slice(j + 1).trim(), lines[k].slice(0, j).toLowerCase()]);
  }
  var q = m[2].indexOf("?");
  var pairs = q < 0 ? [] : m[2].slice(q + 1).split("&"), keep = [], given = null;
  for (k = 0; k < pairs.length; k++) {
    if (pairs[k] === "sr_token" || pairs[k].slice(0, 9) === "sr_token=") { if (given === null) given = pairs[k].slice(9); }
    else keep.push(pairs[k]);
  }
  var target = (q < 0 ? m[2] : m[2].slice(0, q)) + (keep.length ? "?" + keep.join("&") : "");
  var cookieTok = null, cookieKeep = [], up = false, hasUp = false, te = false, cls = [];
  for (k = 0; k < hs.length; k++) {
    n = hs[k][2];
    if (n === "cookie") {
      hs[k][1].split(";").forEach(function (part) {
        var t = part.trim();
        if (!t) return;
        if (t.slice(0, COOKIE.length + 1) === COOKIE + "=") { if (cookieTok === null) cookieTok = t.slice(COOKIE.length + 1); }
        else cookieKeep.push(t);
      });
    }
    if (n === "upgrade") hasUp = true;
    if (n === "connection" && /(^|,)\s*upgrade\s*(,|$)/i.test(hs[k][1])) up = true;
    if (n === "transfer-encoding") te = true;
    if (n === "content-length") cls.push(hs[k][1]);
  }
  up = up && hasUp;
  var byCookie = ok(cookieTok), byParam = ok(given === null ? "" : given);
  if (!byCookie && !byParam) return reply(c, 401, "Unauthorized", "", "This preview is private. Open it with the link you were given.\n");
  if (!byCookie && (m[1] === "GET" || m[1] === "HEAD") && !up) {
    var left0 = Math.max(1, Math.ceil((exp - NOW()) / 1000));
    return reply(c, 302, "Found",
      "Location: /" + target.replace(/^[\/\\]+/, "") + "\r\nSet-Cookie: " + COOKIE + "=" + given + "; Max-Age=" + left0 + "; Path=/; HttpOnly; Secure; SameSite=Lax\r\n", "");
  }
  if (te) return reply(c, 411, "Length Required", "", "Send the request body with a Content-Length.\n");
  var len = 0;
  if (cls.length) {
    for (k = 0; k < cls.length; k++) if (!/^\d{1,15}$/.test(cls[k]) || cls[k] !== cls[0]) return bad();
    len = Number(cls[0]);
  }
  var DROP = { cookie: 1, connection: 1, "keep-alive": 1, "proxy-connection": 1, "content-length": 1 };
  var out = m[1] + " " + target + " " + m[3] + "\r\n";
  for (k = 0; k < hs.length; k++) {
    if (DROP[hs[k][2]] || (!up && hs[k][2] === "upgrade")) continue;
    out += hs[k][0] + ": " + hs[k][1] + "\r\n";
  }
  if (cookieKeep.length) out += "Cookie: " + cookieKeep.join("; ") + "\r\n";
  if (cls.length) out += "Content-Length: " + len + "\r\n";
  out += up ? "Connection: Upgrade\r\n\r\n" : "Connection: close\r\n\r\n";

  var left = up ? Infinity : len, started = false, sent = false, raw = false, rb = Buffer.alloc(0);
  var u = net.connect({ port: TARGET, host: "127.0.0.1" });
  socks.add(u);
  var toClient = function (d) { sent = true; if (!c.write(d)) { u.pause(); c.once("drain", function () { u.resume(); }); } };
  var drop = function () { c.destroy(); u.destroy(); };
  u.on("error", function () {
    if (!started) reply(c, 502, "Bad Gateway", "", "Nothing answers on 127.0.0.1:" + TARGET + " in the sandbox.\n");
    else if (!sent) reply(c, 502, "Bad Gateway", "", "The app closed the connection.\n");
    else c.destroy();
  });
  u.on("close", function () {
    socks.delete(u);
    if (started && !sent && !c.destroyed) reply(c, 502, "Bad Gateway", "", "The app closed the connection.\n");
    else c.end();
  });
  c.on("close", function () { u.destroy(); });
  c.on("end", function () { u.destroy(); });
  u.on("connect", function () {
    started = true;
    u.write(Buffer.from(out, "latin1"));
    var feed = function (d) {
      if (left <= 0) return;
      if (d.length > left) d = d.slice(0, left);
      left -= d.length;
      if (!u.write(d)) { c.pause(); u.once("drain", function () { c.resume(); }); }
    };
    if (rest.length) feed(rest);
    c.on("data", feed);
    c.resume();
  });
  u.on("data", function (d) {
    if (raw) return toClient(d);
    rb = rb.length ? Buffer.concat([rb, d]) : d;
    for (;;) {
      var i = rb.indexOf("\r\n\r\n");
      if (i < 0) {
        if (rb.length > 65536) { if (sent) drop(); else { u.destroy(); reply(c, 502, "Bad Gateway", "", "The app's response headers are too large.\n"); } }
        return;
      }
      var rl = rb.slice(0, i).toString("latin1").split("\r\n");
      var sm = /^HTTP\/1\.[01] (\d{3})/.exec(rl[0]);
      if (!sm) { if (sent) drop(); else { u.destroy(); reply(c, 502, "Bad Gateway", "", "The app did not answer with HTTP.\n"); } return; }
      var code = Number(sm[1]);
      if (code === 101) {
        if (!up) return drop();
        raw = true;
        return toClient(rb);
      }
      if (code < 200) { toClient(rb.slice(0, i + 4)); rb = rb.slice(i + 4); continue; }
      // Not upgraded: nothing more of this connection goes to the app.
      if (up) left = 0;
      var o = rl[0] + "\r\n";
      for (var x = 1; x < rl.length; x++) {
        var hn = rl[x].slice(0, Math.max(0, rl[x].indexOf(":"))).toLowerCase();
        if (hn !== "connection" && hn !== "keep-alive") o += rl[x] + "\r\n";
      }
      raw = true;
      return toClient(Buffer.concat([Buffer.from(o + "Connection: close\r\n\r\n", "latin1"), rb.slice(i + 4)]));
    }
  });
}

setInterval(function () {
  var now = NOW();
  if (!fs.existsSync(DIR)) process.exit(0);
  try {
    var e = Number(String(fs.readFileSync(DIR + "/exp")).trim()) * 1000;
    if (e > 0 && e < exp) exp = e;
  } catch (err) {}
  if (!expired && now >= exp) {
    expired = true;
    leaveAt = now + 600000;
    socks.forEach(function (s) { s.destroy(); });
  }
  if (expired && now >= leaveAt) process.exit(0);
}, 500);

(function listen(i) {
  if (i >= PORTS.length) { process.stdout.write("SRGATE fail\n"); return setTimeout(function () { process.exit(3); }, 200); }
  var server = net.createServer(onConn);
  server.once("error", function () { listen(i + 1); });
  server.listen(PORTS[i], "0.0.0.0", function () {
    server.removeAllListeners("error");
    server.on("error", function () {});
    COOKIE = "sr_gate_" + server.address().port;
    process.stdout.write("SRGATE port=" + server.address().port + "\n");
  });
})(0);
`;

export const GATE_PYTHON = String.raw`import asyncio, hashlib, hmac, os, re, sys, time

PORTS = [int(x) for x in sys.argv[1].split(",")]
TARGET = int(sys.argv[2])
TTL = float(sys.argv[3])
HASH = sys.argv[4]
DIR = sys.argv[5]
OPEN = HASH == "-"
WANT = b"" if OPEN else bytes.fromhex(HASH)
S = {"exp": time.time() + TTL, "expired": False, "leave": 0.0, "cookie": ""}
MAX_HEAD = 32768
CONNS = set()
NAME = re.compile(r"[!#$%&'*+.^_|~0-9A-Za-z-]+")
TOKEN = re.compile(r"[A-Za-z0-9_-]{16,256}")
REQ = re.compile(r"([A-Z]+) (\S+) (HTTP/1\.[01])")
UPG = re.compile(r"(^|,)\s*upgrade\s*(,|$)", re.I)
DROP = ("cookie", "connection", "keep-alive", "proxy-connection", "content-length")


def ok(tok):
    if OPEN:
        return True
    if not isinstance(tok, str) or not TOKEN.fullmatch(tok):
        tok = ""
    return hmac.compare_digest(hashlib.sha256(tok.encode("latin1")).digest(), WANT)


async def reply(w, code, reason, extra, body):
    b = body.encode("utf-8")
    head = ("HTTP/1.1 %d %s\r\n%sContent-Type: text/plain; charset=utf-8\r\nContent-Length: %d\r\n"
            "Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n") % (code, reason, extra, len(b))
    try:
        w.write(head.encode("latin1") + b)
        await w.drain()
    except Exception:
        pass


def shut(w):
    try:
        w.transport.abort()
    except Exception:
        pass


async def conn(r, w):
    CONNS.add(w)
    try:
        await serve(r, w)
    except Exception:
        pass
    finally:
        CONNS.discard(w)
        try:
            w.close()
        except Exception:
            pass


async def serve(r, w):
    try:
        raw = await asyncio.wait_for(r.readuntil(b"\r\n\r\n"), 30)
    except asyncio.LimitOverrunError:
        return await reply(w, 431, "Request Header Fields Too Large", "", "The request headers are too large.\n")
    except Exception:
        return
    lines = raw[:-4].decode("latin1").split("\r\n")
    m = REQ.fullmatch(lines[0])
    if not m or not m.group(2).startswith("/") or len(lines) > 201:
        return await reply(w, 400, "Bad Request", "", "Bad request.\n")
    if time.time() >= S["exp"]:
        return await reply(w, 410, "Gone", "", "This preview link has expired.\n")
    method, full, version = m.group(1), m.group(2), m.group(3)
    hs = []
    for line in lines[1:]:
        j = line.find(":")
        if j <= 0 or not NAME.fullmatch(line[:j]) or "\0" in line or "\r" in line or "\n" in line:
            return await reply(w, 400, "Bad Request", "", "Bad request.\n")
        hs.append((line[:j], line[j + 1:].strip(), line[:j].lower()))
    q = full.find("?")
    keep, given = [], None
    for p in ([] if q < 0 else full[q + 1:].split("&")):
        if p == "sr_token" or p.startswith("sr_token="):
            if given is None:
                given = p[9:]
        else:
            keep.append(p)
    target = (full if q < 0 else full[:q]) + ("?" + "&".join(keep) if keep else "")
    cookie = S["cookie"]
    cookie_tok, cookie_keep, up, has_up, te, cls = None, [], False, False, False, []
    for (name, value, n) in hs:
        if n == "cookie":
            for part in value.split(";"):
                t = part.strip()
                if not t:
                    continue
                if t.startswith(cookie + "="):
                    if cookie_tok is None:
                        cookie_tok = t[len(cookie) + 1:]
                else:
                    cookie_keep.append(t)
        if n == "upgrade":
            has_up = True
        if n == "connection" and UPG.search(value):
            up = True
        if n == "transfer-encoding":
            te = True
        if n == "content-length":
            cls.append(value)
    up = up and has_up
    by_cookie = ok(cookie_tok)
    by_param = ok("" if given is None else given)
    if not by_cookie and not by_param:
        return await reply(w, 401, "Unauthorized", "", "This preview is private. Open it with the link you were given.\n")
    if not by_cookie and method in ("GET", "HEAD") and not up:
        left0 = max(1, int(S["exp"] - time.time() + 0.999))
        return await reply(w, 302, "Found", "Location: /%s\r\nSet-Cookie: %s=%s; Max-Age=%d; Path=/; HttpOnly; Secure; SameSite=Lax\r\n" % (target.lstrip("/\\"), cookie, given, left0), "")
    if te:
        return await reply(w, 411, "Length Required", "", "Send the request body with a Content-Length.\n")
    length = 0
    if cls:
        for v in cls:
            if not re.fullmatch(r"[0-9]{1,15}", v) or v != cls[0]:
                return await reply(w, 400, "Bad Request", "", "Bad request.\n")
        length = int(cls[0])
    out = "%s %s %s\r\n" % (method, target, version)
    for (name, value, n) in hs:
        if n in DROP or (not up and n == "upgrade"):
            continue
        out += "%s: %s\r\n" % (name, value)
    if cookie_keep:
        out += "Cookie: %s\r\n" % "; ".join(cookie_keep)
    if cls:
        out += "Content-Length: %d\r\n" % length
    out += "Connection: Upgrade\r\n\r\n" if up else "Connection: close\r\n\r\n"
    try:
        ur, uw = await asyncio.open_connection("127.0.0.1", TARGET, limit=65536)
    except Exception:
        return await reply(w, 502, "Bad Gateway", "", "Nothing answers on 127.0.0.1:%d in the sandbox.\n" % TARGET)
    CONNS.add(uw)
    st = {"left": float("inf") if up else length, "sent": False}

    async def c2u():
        # Exactly the body goes to the app; what a client sends after it is read and dropped.
        while True:
            d = await r.read(65536)
            if not d:
                return
            if st["left"] <= 0:
                continue
            if len(d) > st["left"]:
                d = d[:int(st["left"])]
            st["left"] -= len(d)
            uw.write(d)
            await uw.drain()

    async def u2c():
        while True:
            try:
                h = await ur.readuntil(b"\r\n\r\n")
            except Exception:
                if not st["sent"]:
                    await reply(w, 502, "Bad Gateway", "", "The app closed the connection.\n")
                return
            rl = h[:-4].decode("latin1").split("\r\n")
            sm = re.match(r"HTTP/1\.[01] ([0-9]{3})", rl[0])
            if not sm:
                if not st["sent"]:
                    await reply(w, 502, "Bad Gateway", "", "The app did not answer with HTTP.\n")
                return
            code = int(sm.group(1))
            if code == 101:
                if not up:
                    return
                w.write(h)
                break
            if code < 200:
                st["sent"] = True
                w.write(h)
                await w.drain()
                continue
            if up:
                st["left"] = 0
            o = rl[0] + "\r\n"
            for x in rl[1:]:
                hn = x[:max(0, x.find(":"))].lower()
                if hn not in ("connection", "keep-alive"):
                    o += x + "\r\n"
            w.write((o + "Connection: close\r\n\r\n").encode("latin1"))
            break
        st["sent"] = True
        await w.drain()
        while True:
            d = await ur.read(65536)
            if not d:
                return
            w.write(d)
            await w.drain()

    try:
        uw.write(out.encode("latin1"))
        await uw.drain()
        tasks = [asyncio.ensure_future(c2u()), asyncio.ensure_future(u2c())]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for t in tasks:
            t.cancel()
        try:
            await asyncio.wait_for(w.drain(), 5)
        except Exception:
            pass
    finally:
        CONNS.discard(uw)
        shut(uw)


async def watch():
    while True:
        await asyncio.sleep(0.5)
        now = time.time()
        if not os.path.isdir(DIR):
            os._exit(0)
        try:
            with open(DIR + "/exp") as f:
                e = float(f.read().strip())
            if 0 < e < S["exp"]:
                S["exp"] = e
        except Exception:
            pass
        if not S["expired"] and now >= S["exp"]:
            S["expired"] = True
            S["leave"] = now + 600
            for c in list(CONNS):
                shut(c)
        if S["expired"] and now >= S["leave"]:
            os._exit(0)


async def main():
    for p in PORTS:
        try:
            server = await asyncio.start_server(conn, "0.0.0.0", p, limit=MAX_HEAD)
        except OSError:
            continue
        port = server.sockets[0].getsockname()[1]
        S["cookie"] = "sr_gate_%d" % port
        sys.stdout.write("SRGATE port=%d\n" % port)
        sys.stdout.flush()
        await watch()
    sys.stdout.write("SRGATE fail\n")
    sys.stdout.flush()
    sys.exit(3)


asyncio.new_event_loop().run_until_complete(main())
`;
