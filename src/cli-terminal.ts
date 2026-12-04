import type { RoutedSandbox } from "./router.js";

/** Ctrl-]: let go of the terminal and leave it open in the sandbox. */
const DETACH_KEY = 0x1d;

/**
 * Join this process's terminal to one in the sandbox: keys go in as they are typed (raw mode), output
 * comes back as it is, and a window resize is passed on. Resolves with the exit code once the
 * terminal's command ends, or with `detached` after Ctrl-] (the terminal stays open). The local
 * terminal is put back as it was either way.
 */
export async function terminalSession(sbx: RoutedSandbox, opts: { cmd?: string; attach?: string } = {}): Promise<{ exitCode: number; detached: boolean; terminalId: string }> {
  const input = process.stdin;
  const output = process.stdout;
  const size = () => ({ cols: output.columns || 80, rows: output.rows || 24 });
  const onData = (bytes: Uint8Array) => void output.write(bytes);
  const term = opts.attach ? await sbx.attachTerminal(opts.attach, { onData }) : await sbx.terminal({ cmd: opts.cmd, ...size(), onData });
  if (opts.attach) await term.resize(size().cols, size().rows).catch(() => {});
  const raw = input.isTTY === true;
  let detached = false;
  const onResize = () => void term.resize(size().cols, size().rows).catch(() => {});
  const onKeys = (data: Buffer) => {
    if (raw && data.length === 1 && data[0] === DETACH_KEY) {
      detached = true;
      return term.detach();
    }
    term.write(data).catch(() => {});
  };
  // Piped input that ends is the same as Ctrl-D at a keyboard.
  const onEnd = () => void term.write("\x04").catch(() => {});
  if (raw) input.setRawMode(true);
  input.on("data", onKeys);
  if (!raw) input.once("end", onEnd);
  input.resume();
  output.on("resize", onResize);
  try {
    return { exitCode: (await term.wait()).exitCode, detached: false, terminalId: term.id };
  } catch (error) {
    if (!detached) throw error;
    return { exitCode: 0, detached: true, terminalId: term.id };
  } finally {
    if (raw) input.setRawMode(false);
    input.off("data", onKeys);
    input.off("end", onEnd);
    input.pause();
    output.off("resize", onResize);
  }
}
