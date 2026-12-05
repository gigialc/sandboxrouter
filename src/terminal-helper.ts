import { shq } from "./util.js";
import { NAP } from "./spawn.js";

/**
 * The programs `terminal` writes into the sandbox. They are text here so that the feature needs
 * nothing installed beyond what the image already has.
 */

/** What the relay prints once its own terminal is raw: everything after it is frames. No command line can echo it. */
export const RELAY_MARK: Uint8Array = new Uint8Array([0x1e, 0x1d, 0x73, 0x72, 0x2d, 0x72, 0x65, 0x6c, 0x61, 0x79, 0x1d, 0x1e]);

/** Ways to get a pseudo-terminal, in order of preference. */
export const PTY_METHODS = ["python3", "python", "script", "socat", "perl"] as const;
export type PtyMethod = (typeof PTY_METHODS)[number];

/** Shell that prints `T:` and the methods this sandbox has, for the first call. */
export const PTY_PROBE =
  `t=; for p in python3 python; do command -v $p > /dev/null 2>&1 && $p -c 'import sys, pty, termios, fcntl, select, socket, struct; sys.exit(sys.version_info[0] < 3)' > /dev/null 2>&1 && t="$t $p"; done; ` +
  `command -v script > /dev/null 2>&1 && t="$t script"; ` +
  `command -v socat > /dev/null 2>&1 && t="$t socat"; ` +
  `command -v perl > /dev/null 2>&1 && perl -MIO::Pty -e 1 > /dev/null 2>&1 && t="$t perl"; ` +
  `command -v stty > /dev/null 2>&1 && t="$t stty"; ` +
  `printf 'T:%s\\n' "$t"`;

/**
 * The pseudo-terminal's owner, in Python 3 (standard library only). `run` starts the command on a
 * new pty and copies: its own standard input to the pty, the pty to its standard output (the file
 * `out`), and a line `r COLS ROWS` appended to the file `ctl` becomes the pty's new size. It also
 * listens on the socket `sock`: `relay`, run from a provider's own terminal, connects there and
 * carries the same bytes over the provider's live connection instead of the file.
 */
export const PTY_PY = String.raw`import fcntl, os, select, signal, socket, struct, sys, termios, time

MARK = b"\x1e\x1dsr-relay\x1d\x1e"


def put(fd, data):
    data = memoryview(data)
    while len(data):
        try:
            n = os.write(fd, data)
        except BlockingIOError:
            select.select([], [fd], [], 1)
            continue
        data = data[n:]


def resize(fd, cols, rows):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except Exception:
        pass


def in_session(sid):
    if os.path.isdir("/proc/1"):
        names = [n for n in os.listdir("/proc") if n.isdigit()]
    else:
        names = os.popen("ps -ax -o pid=").read().split()
    found = []
    for n in names:
        try:
            p = int(n)
            if p != os.getpid() and os.getsid(p) == sid:
                found.append(p)
        except Exception:
            pass
    return found


def signal_session(sid, sig):
    for p in in_session(sid):
        try:
            os.kill(p, sig)
        except Exception:
            pass


def frame(data):
    return struct.pack(">I", len(data)) + data


def run(d, cols, rows):
    m, s = os.openpty()
    resize(s, cols, rows)
    pid = os.fork()
    if pid == 0:
        try:
            os.setsid()
            fcntl.ioctl(s, termios.TIOCSCTTY, 0)
            for fd in (0, 1, 2):
                os.dup2(s, fd)
            os.closerange(3, 1024)
            # What started this may have had these ignored. A terminal's programs get the defaults.
            for g in (signal.SIGHUP, signal.SIGINT, signal.SIGQUIT, signal.SIGTERM, signal.SIGPIPE, signal.SIGCHLD):
                signal.signal(g, signal.SIG_DFL)
            os.execvp("sh", ["sh", d + "/shell.sh"])
        except Exception as e:
            os.write(2, ("terminal: " + str(e) + "\n").encode())
        os._exit(127)
    os.close(s)
    fcntl.fcntl(m, fcntl.F_SETFL, fcntl.fcntl(m, fcntl.F_GETFL) | os.O_NONBLOCK)

    stop = []
    rp, wp = os.pipe()
    for fd in (rp, wp):
        fcntl.fcntl(fd, fcntl.F_SETFL, fcntl.fcntl(fd, fcntl.F_GETFL) | os.O_NONBLOCK)
    signal.set_wakeup_fd(wp)
    signal.signal(signal.SIGCHLD, lambda *a: None)
    signal.signal(signal.SIGTERM, lambda *a: stop.append(1))

    srv = None
    try:
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(d + "/sock")
        srv.listen(4)
    except Exception:
        srv = None

    clients = []
    pending = bytearray()
    state = {"ctl": 0, "total": 0}

    def control():
        try:
            if os.stat(d + "/ctl").st_size <= state["ctl"]:
                return
            with open(d + "/ctl", "rb") as f:
                f.seek(state["ctl"])
                text = f.read()
        except Exception:
            return
        end = text.rfind(b"\n")
        if end < 0:
            return
        state["ctl"] += end + 1
        for line in text[:end].split(b"\n"):
            part = line.split()
            if len(part) == 3 and part[0] == b"r":
                try:
                    resize(m, int(part[1]), int(part[2]))
                except Exception:
                    pass

    def drop(c):
        if c in clients:
            clients.remove(c)
        try:
            c.close()
        except Exception:
            pass

    def accept():
        c, _ = srv.accept()
        try:
            c.settimeout(5)
            line = b""
            while not line.endswith(b"\n") and len(line) < 32:
                b = c.recv(1)
                if not b:
                    raise EOFError()
                line += b
            at = int(line)
            # Everything from that byte on, as one piece of work: nothing is missed or sent twice.
            with open(d + "/out", "rb") as f:
                f.seek(at)
                left = state["total"] - at
                while left > 0:
                    data = f.read(min(left, 65536))
                    if not data:
                        break
                    c.sendall(frame(data))
                    left -= len(data)
            clients.append(c)
        except Exception:
            drop(c)

    status = None
    over = None
    killing = None
    eof = False
    stdin = True
    while True:
        if status is None:
            try:
                p, st = os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                p, st = pid, 0
            if p:
                status = st
                over = time.time() + 0.5
        if stop and killing is None:
            killing = time.time() + 1.0
            signal_session(pid, signal.SIGHUP)
            signal_session(pid, signal.SIGTERM)
            signal_session(pid, signal.SIGCONT)
        if killing is not None and time.time() > killing:
            signal_session(pid, signal.SIGKILL)
            killing = time.time() + 60
            if over is None:
                over = time.time() + 0.5
        control()
        r = [rp] + clients
        if not eof:
            r.append(m)
        if srv is not None:
            r.append(srv)
        if stdin and len(pending) < (1 << 20):
            r.append(0)
        try:
            rr, ww, _ = select.select(r, [m] if pending else [], [], 0.05 if (status is not None or stop) else 0.2)
        except (OSError, ValueError):
            rr, ww = [], []
        if rp in rr:
            try:
                os.read(rp, 4096)
            except OSError:
                pass
        if m in ww and pending:
            try:
                n = os.write(m, bytes(pending[:4096]))
                del pending[:n]
            except BlockingIOError:
                pass
            except OSError:
                del pending[:]
        got = False
        if m in rr:
            try:
                data = os.read(m, 65536)
            except BlockingIOError:
                data = None
            except OSError:
                data = b""
            if data:
                got = True
                put(1, data)
                state["total"] += len(data)
                for c in list(clients):
                    try:
                        c.sendall(frame(data))
                    except Exception:
                        drop(c)
            elif data is not None:
                eof = True
        if 0 in rr:
            try:
                data = os.read(0, 65536)
            except OSError:
                data = b""
            if data:
                # A size change asked for before these bytes were written takes effect before they do.
                control()
                pending += data
            else:
                stdin = False
        for c in list(clients):
            if c in rr:
                try:
                    data = c.recv(65536)
                except Exception:
                    data = b""
                if data:
                    control()
                    pending += data
                else:
                    drop(c)
        if srv is not None and srv in rr:
            try:
                accept()
            except Exception:
                pass
        # The command has ended: what it last wrote is read, then this ends too.
        if status is not None and (eof or not got or time.time() > over):
            break
        if status is None and over is not None and time.time() > over:
            break

    for c in list(clients):
        try:
            c.sendall(frame(b""))
        except Exception:
            pass
        drop(c)
    try:
        os.unlink(d + "/sock")
    except Exception:
        pass
    if status is None:
        sys.exit(137)
    sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))


def relay(d):
    if os.isatty(0):
        a = termios.tcgetattr(0)
        a[0] = 0
        a[1] = a[1] & ~termios.OPOST
        a[2] = (a[2] & ~(termios.CSIZE | termios.PARENB)) | termios.CS8
        a[3] = 0
        a[6][termios.VMIN] = 1
        a[6][termios.VTIME] = 0
        termios.tcsetattr(0, termios.TCSAFLUSH, a)
    put(1, MARK)
    line = b""
    while not line.endswith(b"\n"):
        b = os.read(0, 1)
        if not b or len(line) > 32:
            return
        line += b
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.connect(d + "/sock")
    s.sendall(line)
    while True:
        rr, _, _ = select.select([0, s], [], [])
        if s in rr:
            data = s.recv(65536)
            if not data:
                break
            put(1, data)
        if 0 in rr:
            data = os.read(0, 65536)
            if not data:
                break
            s.sendall(data)


if sys.argv[1] == "run":
    run(sys.argv[2], int(sys.argv[3]), int(sys.argv[4]))
else:
    try:
        relay(sys.argv[2])
    except Exception:
        pass
`;

/** The same job as `script`, for an image whose only way to a pty is Perl's IO::Pty. */
export const PTY_PL = String.raw`use strict; use IO::Pty; use IO::Select; use POSIX ":sys_wait_h";
my $p = IO::Pty->new; my $pid = fork();
if (!$pid) {
  $p->make_slave_controlling_terminal(); my $s = $p->slave(); close $p;
  open(STDIN, "<&", $s); open(STDOUT, ">&", $s); open(STDERR, ">&", $s); close $s;
  $SIG{$_} = "DEFAULT" for qw(HUP INT QUIT TERM PIPE CHLD);
  exec @ARGV; exit 127;
}
$p->close_slave(); $| = 1; binmode(STDIN); binmode(STDOUT);
my $sel = IO::Select->new($p, \*STDIN); my $open = 1;
while ($open) {
  for my $h ($sel->can_read(0.2)) {
    my $buf;
    if ($h == $p) { my $n = sysread($p, $buf, 65536); if (!$n) { $open = 0; last; } syswrite(STDOUT, $buf); }
    else { my $n = sysread(STDIN, $buf, 65536); if (!$n) { $sel->remove(\*STDIN); next; } syswrite($p, $buf); }
  }
  last if waitpid($pid, WNOHANG) > 0 && !$sel->can_read(0.2);
}
`;

/** Starts the pty's owner. This is the command `spawn`'s launcher runs: its standard input is the terminal's input, its output the file `out`. */
export function outerScript(d: string, method: PtyMethod, cols: number, rows: number): string {
  const D = shq(d);
  if (method === "python3" || method === "python") return `exec ${method} ${D}/pty.py run ${D} ${cols} ${rows}\n`;
  const inner = `sh ${D}/inner.sh`;
  const start = {
    // Three programs share the name. util-linux and busybox take the command with -c, BSD after the file.
    script:
      `if script --version 2>&1 < /dev/null | grep -q util-linux; then script -qefc ${shq(inner)} /dev/null; ` +
      `elif script -q -c true /dev/null > /dev/null 2>&1 < /dev/null; then script -q -c ${shq(inner)} /dev/null; ` +
      // BSD's refuses a named pipe as its input, so a plain pipe is put in between. Nothing waits for that cat: it is stopped after.
      // Its input goes by another number, since a shell gives a background command /dev/null as standard input.
      `else { cat <&3 3<&- & echo $! > ${D}/cat; } 3<&0 | script -q /dev/null ${inner}; c=$?; kill "$(cat ${D}/cat)" 2> /dev/null; (exit $c); fi`,
    socat: `socat STDIO EXEC:${shq(`sh ${d}/inner.sh`)},pty,setsid,ctty,stderr,sane`,
    perl: `perl ${D}/pty.pl ${inner}`,
  }[method];
  // kill() is done from inside the pty (innerScript), which can still name everything on it. So the
  // pty's holder sits out the signal the launcher sends, and ends when what it holds has ended.
  return `trap '' TERM\n${start}\nc=$?; if [ -s ${D}/pcode ]; then c=$(cat ${D}/pcode); elif [ "$c" = 0 ]; then c=137; fi; exit "$c"\n`;
}

/**
 * Runs on the pty where its owner is not ours (`script`, `socat`, Perl): sets the size, notes the
 * pty's name so a later call can change the size, runs the command, and notes its exit code. A
 * watcher beside it stops everything on the pty when `kill()` is asked for or the folder goes.
 */
export function innerScript(d: string, cols: number, rows: number): string {
  return [
    `D=${shq(d)}`,
    `stty rows ${rows} cols ${cols} 2> /dev/null`,
    `tty > "$D/tty" 2> /dev/null`,
    `nap() ${NAP("0.2")}`,
    // Every process on this pty but the watcher: by session where /proc says, by terminal elsewhere.
    // Each process and its session. Not inside $( ): an old bash trips over the bracket there.
    `sessions() { for f in /proc/[0-9]*/stat; do read -r l < "$f" 2> /dev/null || continue; p=\${l%% *}; l=\${l##*) }; set -- $l; echo "$p $4"; done; }`,
    "others() {",
    `  self=$(sh -c 'echo $PPID')`,
    "  if [ -r /proc/self/stat ]; then",
    `    all=$(sessions)`,
    `    mine=$(echo "$all" | while read -r p s; do [ "$p" = "$self" ] && echo "$s"; done)`,
    `    [ -n "$mine" ] && echo "$all" | while read -r p s; do [ "$s" = "$mine" ] && [ "$p" != "$self" ] && echo "$p"; done`,
    "  else",
    `    t=$(cat "$D/tty" 2> /dev/null); [ -n "$t" ] && ps -o pid= -t "\${t#/dev/}" 2> /dev/null | while read -r p; do [ "$p" != "$self" ] && echo "$p"; done`,
    "  fi",
    "}",
    "(",
    "  trap '' HUP INT QUIT TSTP TTIN TTOU",
    `  while [ -d "$D" ] && [ ! -f "$D/kill" ] && [ ! -f "$D/pcode" ]; do nap; done`,
    `  [ -f "$D/pcode" ] && exit 0`,
    "  kill -HUP $(others) 2> /dev/null; kill -TERM $(others) 2> /dev/null; kill -CONT $(others) 2> /dev/null",
    "  nap; nap",
    "  kill -KILL $(others) 2> /dev/null",
    ") > /dev/null 2>&1 < /dev/null &",
    // This script may have been started with the interrupt signals ignored, which a shell cannot undo
    // for its own children. Perl, GNU env or Node can, so the terminal's programs are stopped by Ctrl-C.
    `if command -v perl > /dev/null 2>&1; then perl -e '$SIG{$_} = "DEFAULT" for qw(HUP INT QUIT TERM PIPE); exec @ARGV; exit 127' sh "$D/shell.sh"`,
    `elif env --default-signal=INT true > /dev/null 2>&1; then env --default-signal=HUP,INT,QUIT,TERM,PIPE sh "$D/shell.sh"`,
    // Node starts programs with every signal at its default, and stays between as the one that waits.
    `elif command -v node > /dev/null 2>&1; then node -e 'const r = require("child_process").spawnSync("sh", [process.argv[1]], { stdio: "inherit" }); process.exit(r.status === null ? 128 + (require("os").constants.signals[r.signal] || 0) : r.status)' "$D/shell.sh"`,
    `else printf 'note: Ctrl-C may not stop programs in this terminal: the image has no python3, perl, node or GNU env to start them with.\r\n'; sh "$D/shell.sh"; fi`,
    `echo $? > "$D/pcode.tmp" && mv "$D/pcode.tmp" "$D/pcode"`,
  ].join("\n") + "\n";
}

/** What runs on the pty: the caller's command, or the user's own shell. */
export function shellScript(cmd: string | undefined, opts: { cwd?: string; env?: Record<string, string> }): string {
  const env = { TERM: "xterm-256color", ...opts.env };
  return [
    ...Object.entries(env).map(([k, v]) => `export ${k}=${shq(v)}`),
    ...(opts.cwd ? [`cd ${shq(opts.cwd)} || exit 127`] : []),
    cmd ??
      // The shell the account is set up with, then $SHELL, then bash, then sh.
      [
        `s=$(getent passwd "$(id -u)" 2> /dev/null | cut -d: -f7)`,
        `case "$s" in */nologin|*/false) s=;; esac`,
        `[ -n "$s" ] && [ -x "$s" ] || s=\${SHELL:-}`,
        `[ -n "$s" ] && [ -x "$s" ] || s=$(command -v bash 2> /dev/null)`,
        `[ -n "$s" ] && [ -x "$s" ] || s=$(command -v sh)`,
        `SHELL=$s; export SHELL`,
        `exec "$s"`,
      ].join("\n"),
  ].join("\n") + "\n";
}
