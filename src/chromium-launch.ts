// Starts one headless shell per test worker and finds it again from the
// worker's later test files: `bun test --parallel` gives each file fresh
// modules but the same process, and starting Chrome took about half a
// second a file. The profile directory, named after the worker's pid, is
// how a later file finds the browser.

import {
  constants,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installedExecutable } from "./browsers.ts";
import { nowMs, processEnv } from "./env.ts";
import { StatiusError } from "./errors.ts";

/**
 * The flags `STATIUS_FREEZE=1` appends so two runs paint the same
 * pixels: WebGL on SwiftShader (headless already falls back to it;
 * the flags keep it on builds that drop the fallback), autoplay,
 * sRGB color, font rendering, and the compositor. Device scale is
 * left to each context, so a 2x row stays 2x. The one copy:
 * libraries read it here rather than keep their own.
 * `STATIUS_CHROME_EXTRA_ARGS` adds more, split on whitespace.
 */
export const FREEZE_CHROME_ARGS: readonly string[] = [
  "--use-angle=swiftshader",
  "--enable-unsafe-swiftshader",
  "--use-gl=angle",
  "--ignore-gpu-blocklist",
  "--enable-features=AllowSwiftShaderFallback",
  "--autoplay-policy=no-user-gesture-required",
  "--force-color-profile=srgb",
  "--font-render-hinting=none",
  "--disable-font-subpixel-positioning",
  "--disable-lcd-text",
  "--run-all-compositor-stages-before-draw",
  "--disable-threaded-animation",
  "--disable-threaded-scrolling",
];

function freezeEnabled(): boolean {
  return processEnv().STATIUS_FREEZE === "1";
}

function extraArgs(): readonly string[] {
  const raw = processEnv().STATIUS_CHROME_EXTRA_ARGS ?? "";
  if (raw.trim() === "") return [];
  return raw
    .trim()
    .split(/\s+/)
    .filter((arg) => arg.length > 0);
}

// compat: Playwright's headless switches, so pages see what they see
// under Playwright: no scrollbars in layout, a fine pointer that hovers,
// and sRGB colors.
const CHROME_ARGS: readonly string[] = [
  "--headless",
  // compat: Ubuntu 24.04 blocks the user namespaces Chrome's sandbox
  // needs, so Playwright runs without it too (chromiumSandbox: false).
  "--no-sandbox",
  "--remote-debugging-port=0",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-gpu",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-ipc-flooding-protection",
  "--hide-scrollbars",
  "--mute-audio",
  "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
  "--force-color-profile=srgb",
  "--disable-features=Translate,AcceptCHFrame,MediaRouter,OptimizationHints",
  "--disable-back-forward-cache",
  "--disable-popup-blocking",
  // Frames come as fast as the page renders them, not at 60 Hz: statius
  // waits in the page once per frame, so each wait ends sooner.
  // `ignoreDefaultArgs` puts the 60 Hz clock back.
  "--disable-frame-rate-limit",
  "--disable-gpu-vsync",
];

const PROFILE_PREFIX = "statius-chrome-";
const PROFILE_PID = /^statius-chrome-(\d+)-/;
const LAUNCH_TIMEOUT_MS = 30_000;

function findChromium(): string {
  const override = processEnv().STATIUS_CHROMIUM_PATH;
  if (override) return override;
  const installed = installedExecutable("chromium");
  if (installed) return installed;
  throw new StatiusError(
    "ST_BROWSER_MISSING",
    "no Chromium: run `bunx statius install chromium`, or set STATIUS_CHROMIUM_PATH",
  );
}

// A worker's own exit can't delete its profile, since Chrome still
// writes to it while it shuts down, so a later launch sweeps the
// profiles of workers that have exited.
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

export interface RunningChromium {
  readonly profile: string;
  readonly url: string;
}

function findRunning(key: string): RunningChromium | null {
  const dir = tmpdir();
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(`${PROFILE_PREFIX}${process.pid}-`)) continue;
    const profile = join(dir, name);
    const keyFile = join(profile, "key");
    const portFile = join(profile, "DevToolsActivePort");
    if (!existsSync(keyFile) || !existsSync(portFile)) continue;
    if (readFileSync(keyFile, "utf8") !== key) continue;
    const [port, path] = readFileSync(portFile, "utf8").split("\n");
    if (port && path) return { profile, url: `ws://127.0.0.1:${port}${path}` };
  }
  return null;
}

export function chromiumArgs(ignoreDefaultArgs: readonly string[]): string[] {
  const base = CHROME_ARGS.filter((arg) => !ignoreDefaultArgs.includes(arg));
  const extra = [
    ...(freezeEnabled() ? FREEZE_CHROME_ARGS : []),
    ...extraArgs(),
  ];
  const out = [...base];
  for (const arg of extra) {
    if (out.includes(arg)) continue;
    if (ignoreDefaultArgs.includes(arg)) continue;
    out.push(arg);
  }
  return out;
}

// `bun test` kills the processes a file leaves running, so Chrome starts
// from a shell that has already exited. Its watchdog waits on a FIFO this
// process holds open for writing and never closes, and kills Chrome at
// EOF, which comes only when the worker exits, however it exits.
export async function launchChromium(
  args: readonly string[],
): Promise<RunningChromium> {
  const key = args.join(" ");
  const running = findRunning(key);
  if (running) return running;
  sweepProfiles();
  const executable = findChromium();
  const profile = mkdtempSync(
    join(tmpdir(), `${PROFILE_PREFIX}${process.pid}-`),
  );
  writeFileSync(join(profile, "key"), key);
  const fifo = join(profile, "alive");
  Bun.spawnSync(["mkfifo", fifo]);
  Bun.spawnSync(
    [
      "/bin/sh",
      "-c",
      // Chrome's stderr goes to the profile, for the error if it never starts.
      '( f=$1; shift; "$@" 2> "$f.log" & c=$!; cat "$f" > /dev/null; kill $c ) > /dev/null 2>&1 &',
      "sh",
      fifo,
      executable,
      ...args,
      `--user-data-dir=${profile}`,
    ],
    { stdio: ["ignore", "ignore", "ignore"] },
  );
  const deadline = nowMs() + LAUNCH_TIMEOUT_MS;
  // Opening the write end fails until the watchdog reads the other.
  for (;;) {
    try {
      openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
      break;
    } catch {
      if (nowMs() > deadline)
        throw new StatiusError(
          "ST_BROWSER_LAUNCH_FAILED",
          "Chrome's watchdog never started",
        );
      await Bun.sleep(5);
    }
  }
  for (;;) {
    const found = findRunning(key);
    if (found?.profile === profile) return found;
    if (nowMs() > deadline) {
      const log = existsSync(`${fifo}.log`)
        ? readFileSync(`${fifo}.log`, "utf8")
            .trim()
            .split("\n")
            .slice(-10)
            .join("\n")
        : "";
      throw new StatiusError(
        "ST_BROWSER_LAUNCH_FAILED",
        `Chrome never listened${log ? `:\n${log}` : ""}`,
      );
    }
    await Bun.sleep(10);
  }
}

// `findRunning` finds a browser by its profile, so deleting the profile
// forgets one that stopped answering and the next launch starts another.
export function forgetChromium(running: RunningChromium): void {
  rmSync(running.profile, { recursive: true, force: true });
}
