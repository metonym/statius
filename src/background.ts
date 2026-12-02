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
// code when it ends, so a crash reads as a failure, not a hang.
const DETACH = `nohup "$0" -c 'echo $$ > "$1"; log="$2"; status="$3"; shift 3; "$@" > "$log" 2>&1; echo $? > "$status.tmp" && mv "$status.tmp" "$status"' "$0" "$@" > /dev/null 2>&1 &`;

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

function alive(pidFile: string): boolean {
  if (!existsSync(pidFile)) return true;
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// invariant: 0 when no install was started, so a plain run never waits.
export async function waitForBackgroundInstall(): Promise<number> {
  const f = files();
  if (!existsSync(f.started)) return 0;
  const deadline = nowMs() + WAIT_TIMEOUT_MS;
  // A pid file whose process is gone without a status was killed.
  while (!existsSync(f.status) && alive(f.pid) && nowMs() < deadline)
    await Bun.sleep(200);
  const code = existsSync(f.status)
    ? Number(readFileSync(f.status, "utf8").trim())
    : 1;
  const log = existsSync(f.log) ? readFileSync(f.log, "utf8") : "";
  for (const path of [f.started, f.pid, f.status, f.log])
    rmSync(path, { force: true });
  if (code !== 0) {
    process.stderr.write(
      `${log}statius: the background install failed (exit ${code})\n`,
    );
    return 1;
  }
  process.stderr.write(log);
  return 0;
}
