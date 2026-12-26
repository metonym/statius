// `statius install --background` starts the install and returns, and
// `statius test` waits for it: in CI, WebKit's 20-odd seconds of apt
// packages overlap the job's other setup without a wait loop in YAML.
// Its state lives beside the browsers, so the two commands find it.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { browsersDirectory } from "./browsers.ts";
import { nowMs } from "./env.ts";

const WAIT_TIMEOUT_MS = 10 * 60_000;

interface Files {
  readonly started: string;
  readonly pid: string;
  readonly status: string;
  readonly log: string;
}

function files(): Files {
  const dir = browsersDirectory();
  return {
    started: join(dir, "background-install.started"),
    pid: join(dir, "background-install.pid"),
    status: join(dir, "background-install.status"),
    log: join(dir, "background-install.log"),
  };
}

// nohup, so the install outlives this process; the shell writes its exit
// code when it ends, so a crash reads as a failure, not a hang. The pid
// file holds the install's own pid, so a wait that gives up can stop it,
// then the shell's, which outlives the install to write that code.
const DETACH = `nohup "$0" -c 'pidfile="$1"; log="$2"; status="$3"; shift 3; "$@" > "$log" 2>&1 & echo "$! $$" > "$pidfile"; wait $!; echo $? > "$status.tmp" && mv "$status.tmp" "$status"' "$0" "$@" > /dev/null 2>&1 &`;

export function startBackgroundInstall(
  cli: string,
  args: readonly string[],
): void {
  const f = files();
  mkdirSync(browsersDirectory(), { recursive: true });
  for (const path of [f.pid, f.status, f.log]) rmSync(path, { force: true });
  writeFileSync(f.started, String(nowMs()));
  Bun.spawnSync(
    [
      "/bin/sh",
      "-c",
      DETACH,
      "/bin/sh",
      f.pid,
      f.log,
      f.status,
      process.execPath,
      cli,
      "install",
      ...args,
    ],
    { stdio: ["ignore", "ignore", "ignore"] },
  );
}

function readPids(pidFile: string): readonly number[] {
  if (!existsSync(pidFile)) return [];
  return readFileSync(pidFile, "utf8")
    .split(/\s+/)
    .map(Number)
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

function alive(pidFile: string): boolean {
  const pids = readPids(pidFile);
  // Not written yet: the install is starting.
  if (pids.length === 0) return true;
  return pids.some((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
}

// Children first, so apt stops too rather than outliving the wait; sudo
// passes the signal on to it.
function stop(pidFile: string): void {
  const [pid] = readPids(pidFile);
  if (pid === undefined) return;
  Bun.spawnSync(["pkill", "-TERM", "-P", String(pid)], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // It ended on its own.
  }
}

function duration(ms: number): string {
  return ms >= 60_000 ? `${ms / 60_000} min` : `${ms / 1000} s`;
}

// invariant: code 0 and no output when no install was started, so a
// plain run never waits.
export async function waitForBackgroundInstall(
  timeoutMs: number = WAIT_TIMEOUT_MS,
): Promise<{ readonly code: number; readonly output: string }> {
  const f = files();
  if (!existsSync(f.started)) return { code: 0, output: "" };
  const deadline = nowMs() + timeoutMs;
  // A pid file whose processes are gone without a status was killed.
  while (!existsSync(f.status) && alive(f.pid) && nowMs() < deadline)
    await Bun.sleep(200);
  const finished = existsSync(f.status);
  const timedOut = !finished && alive(f.pid);
  if (timedOut) stop(f.pid);
  const code = finished ? Number(readFileSync(f.status, "utf8").trim()) : 1;
  const log = existsSync(f.log) ? readFileSync(f.log, "utf8") : "";
  for (const path of [f.started, f.pid, f.status, f.log])
    rmSync(path, { force: true });
  if (timedOut)
    return {
      code: 1,
      output: `${log}statius: the background install didn't finish within ${duration(timeoutMs)}; stopped it\n`,
    };
  if (code !== 0)
    return {
      code: 1,
      output: `${log}statius: the background install failed (exit ${code})\n`,
    };
  return { code: 0, output: log };
}
