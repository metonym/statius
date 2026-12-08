// Starts Playwright's WebKit build with its inspector on a pipe: the
// browser reads commands from fd 3 and writes replies and events to fd 4,
// each message JSON ended by a NUL byte. One browser per test file, since
// `bun test` kills the processes a file leaves running.

import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installedExecutable } from "./browsers.ts";
import { nowMs, processEnv } from "./env.ts";
import { StatiusError } from "./errors.ts";

// compat: Playwright's switches for a headless browser with no
// persistent context.
const WEBKIT_ARGS: readonly string[] = [
  "--inspector-pipe",
  "--headless",
  "--no-startup-window",
];

const PROFILE_PREFIX = "statius-webkit-";
const PROFILE_PID = /^statius-webkit-(\d+)-/;
const EXIT_GRACE_MS = 2_000;
const STDERR_LINES = 10;

interface RunningWebKit {
  /** The launcher's pid; the browser runs as its child. */
  readonly pid: number;
  /** Writes one message to the browser. */
  write(message: string): void;
  /** The last lines WebKit wrote to stderr, for an error message. */
  stderr(): string;
  /** Resolves with a reason once the browser process has exited. */
  readonly exited: Promise<string>;
  /** Waits for the browser to exit, kills it if it won't, drops its profile. */
  close(): Promise<void>;
}

function findWebKit(): string {
  const override = processEnv().STATIUS_WEBKIT_PATH;
  if (override) return override;
  const installed = installedExecutable("webkit");
  if (installed) return installed;
  throw new StatiusError(
    "ST_BROWSER_MISSING",
    "no WebKit: run `bunx statius install webkit`, or set STATIUS_WEBKIT_PATH",
  );
}

// A worker that exits without closing its browser leaves its profile
// behind, so the next launch removes it.
function sweepProfiles(): void {
  const dir = tmpdir();
  for (const name of readdirSync(dir)) {
    const pid = Number(PROFILE_PID.exec(name)?.[1]);
    if (!pid || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
    } catch {
      rmSync(join(dir, name), { recursive: true, force: true });
    }
  }
}

async function readMessages(
  fd: number,
  onMessage: (raw: string) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of Bun.file(fd).stream()) {
    // Only the new text is searched, since a chunk can end inside a
    // message; the decoder streams because one can end inside a character.
    let from = buffer.length;
    buffer += decoder.decode(chunk, { stream: true });
    let start = 0;
    for (;;) {
      const end = buffer.indexOf("\0", from);
      if (end < 0) break;
      onMessage(buffer.slice(start, end));
      start = end + 1;
      from = start;
    }
    buffer = buffer.slice(start);
  }
}

// Keeps only the last lines, since they only go into the error when the
// browser dies.
async function collectTail(
  stream: ReadableStream<Uint8Array>,
  lines: string[],
): Promise<void> {
  const decoder = new TextDecoder();
  let partial = "";
  for await (const chunk of stream) {
    const parts = (partial + decoder.decode(chunk, { stream: true })).split(
      "\n",
    );
    partial = parts.pop() ?? "";
    lines.push(...parts);
    if (lines.length > STDERR_LINES)
      lines.splice(0, lines.length - STDERR_LINES);
  }
}

// `pw_run.sh` runs the browser as its child rather than replacing itself,
// so the browser starts in its own process group and closing signals the
// group, as Playwright's launcher does.
export function launchWebKit(onMessage: (raw: string) => void): RunningWebKit {
  const executable = findWebKit();
  sweepProfiles();
  const profile = mkdtempSync(
    join(tmpdir(), `${PROFILE_PREFIX}${process.pid}-`),
  );
  const child = Bun.spawn(
    [executable, ...WEBKIT_ARGS, `--user-data-dir=${profile}`],
    {
      stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
      detached: true,
    },
  );
  const [, , , toBrowser, fromBrowser] = child.stdio;
  if (typeof toBrowser !== "number" || typeof fromBrowser !== "number") {
    child.kill("SIGKILL");
    rmSync(profile, { recursive: true, force: true });
    throw new StatiusError(
      "ST_BROWSER_LAUNCH_FAILED",
      "WebKit started without its inspector pipe",
    );
  }
  const sink = Bun.file(toBrowser).writer();
  const stderrLines: string[] = [];
  void collectTail(child.stderr, stderrLines).catch(() => undefined);
  const reading = readMessages(fromBrowser, onMessage).catch(() => undefined);
  const stderr = (): string => stderrLines.join("\n").trim();
  const exited = child.exited.then(async (code) => {
    await reading;
    const tail = stderr();
    return `WebKit exited with ${code}${tail ? `:\n${tail}` : ""}`;
  });

  function killGroup(): void {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The group is gone already.
    }
  }

  return {
    pid: child.pid,
    write(message) {
      void sink.write(`${message}\0`);
      void sink.flush();
    },
    stderr,
    exited,
    async close() {
      const deadline = nowMs() + EXIT_GRACE_MS;
      const timedOut = new Promise<"timeout">((resolve) => {
        const timer = setTimeout(
          () => resolve("timeout"),
          Math.max(0, deadline - nowMs()),
        );
        void child.exited.then(() => clearTimeout(timer));
      });
      if ((await Promise.race([child.exited, timedOut])) === "timeout") {
        killGroup();
        await child.exited;
      }
      void sink.end();
      rmSync(profile, { recursive: true, force: true });
    },
  };
}
