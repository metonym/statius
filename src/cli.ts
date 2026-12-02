#!/usr/bin/env bun
// statius's command line: install browsers, and run tests on them.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import {
  startBackgroundInstall,
  waitForBackgroundInstall,
} from "./background.ts";
import { type BrowserName, browsersDirectory, webkitOs } from "./browsers.ts";
import { hostPlatform, nowMs, processEnv } from "./env.ts";
import { installBrowser } from "./install.ts";
import { aptPlan, WEBKIT_APT_PACKAGES } from "./linux-deps.ts";

const USAGE = `statius: Playwright's test API on bun test, over CDP and WebKit's pipe

Usage:
  statius install [chromium] [webkit] [--with-deps] [--background]
  statius test [--browser chromium|webkit] [--base-url <url>]
                  [--serve <command>] [--workers <n>] [--motion fast|real]
                  [bun test arguments]

install     download browser builds into the cache (STATIUS_BROWSERS
            overrides where); with no names, Chromium. --with-deps also
            installs WebKit's apt packages on Linux, through sudo.
            --background returns at once; statius test waits for it.
test        run bun test with statius preloaded, so files importing
            @playwright/test and @axe-core/playwright run unchanged.
  --browser   chromium (default) or webkit
  --base-url  the URL page.goto("/x") resolves against
  --serve     a command that serves --base-url; started unless the URL
              already answers, stopped after the run
  --workers   files run at once (default 1); one browser per worker
  --motion    fast plays animations and transitions at 100x; a file's
              test.use({ motion: "real" }) opts out (default real)
  Every other argument goes to bun test: files, -t, --retry, --shard.

Exit: 0 done, 1 tests or an install failed, 2 called wrong.`;

const isBrowserName = (value: string): value is BrowserName =>
  value === "chromium" || value === "webkit";

// Stops at the first failure, so a cached install that fails falls back.
function runAll(commands: readonly string[][]): boolean {
  return commands.every(
    (command) =>
      Bun.spawnSync(command, { stdio: ["ignore", "inherit", "inherit"] })
        .exitCode === 0,
  );
}

function usageError(message: string): number {
  process.stderr.write(`statius: ${message}\nRun statius --help.\n`);
  return 2;
}

async function install(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: {
      "with-deps": { type: "boolean" },
      background: { type: "boolean" },
    },
    allowPositionals: true,
  });
  const names = positionals.length > 0 ? positionals : ["chromium"];
  const unknown = names.filter((name) => !isBrowserName(name));
  if (unknown.length > 0)
    return usageError(
      `no browser named ${unknown.map((n) => JSON.stringify(n)).join(", ")} (chromium, webkit)`,
    );
  const platform = hostPlatform();
  if (!platform) return usageError(`no browser builds for ${process.platform}`);
  if (values.background) {
    startBackgroundInstall(
      import.meta.path,
      args.filter((arg) => arg !== "--background"),
    );
    process.stdout.write(
      "statius: installing in the background; statius test waits for it\n",
    );
    return 0;
  }
  for (const name of names.filter(isBrowserName)) {
    if (
      values["with-deps"] &&
      name === "webkit" &&
      platform.startsWith("linux")
    ) {
      const os = webkitOs(platform);
      const packages = WEBKIT_APT_PACKAGES[os];
      if (!packages) {
        process.stderr.write(`statius: no package list for ${os}\n`);
        return 1;
      }
      const cache = join(browsersDirectory(), "apt", os);
      const debs = existsSync(cache)
        ? readdirSync(cache).filter((file) => file.endsWith(".deb"))
        : [];
      const uid = process.getuid?.() ?? 0;
      const user = uid === 0 ? null : `${uid}:${process.getgid?.() ?? uid}`;
      const plan = aptPlan(packages, user, cache, debs);
      if (plan.cached) {
        process.stdout.write(
          `webkit: installing ${debs.length} cached packages\n`,
        );
      }
      if (!(plan.cached && runAll(plan.cached)) && !runAll(plan.fresh))
        return 1;
    }
    const start = nowMs();
    try {
      const result = await installBrowser(name);
      process.stdout.write(
        result.downloaded
          ? `${name}: installed in ${result.path} (${((nowMs() - start) / 1000).toFixed(1)} s)\n`
          : `${name}: already installed in ${result.path}\n`,
      );
    } catch (error) {
      process.stderr.write(`statius: ${name}: ${String(error)}\n`);
      return 1;
    }
  }
  return 0;
}

async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(2000) });
    return true;
  } catch {
    return false;
  }
}

const SERVE_TIMEOUT_MS = 120_000;

// Returns null when `url` already answers, since that server is reused,
// and an exit code when the command fails to serve.
async function serve(
  command: string,
  url: string,
): Promise<Bun.Subprocess | null | number> {
  if (await answers(url)) return null;
  const server = Bun.spawn(["sh", "-c", command], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  const deadline = nowMs() + SERVE_TIMEOUT_MS;
  while (!(await answers(url))) {
    if (server.exitCode !== null) {
      process.stderr.write(
        `statius: --serve exited with ${server.exitCode} before ${url} answered\n`,
      );
      return 1;
    }
    if (nowMs() > deadline) {
      server.kill();
      process.stderr.write(
        `statius: ${url} didn't answer within ${SERVE_TIMEOUT_MS / 1000} s of --serve\n`,
      );
      return 1;
    }
    await Bun.sleep(100);
  }
  return server;
}

const OWN_OPTIONS = {
  browser: { type: "string" },
  "base-url": { type: "string" },
  serve: { type: "string" },
  workers: { type: "string" },
  motion: { type: "string" },
} as const;

async function runTests(args: readonly string[]): Promise<number> {
  // Only statius's own flags are taken, so bun test's (`-t`,
  // `--retry`) pass through as is.
  const { values, tokens } = parseArgs({
    args: [...args],
    options: OWN_OPTIONS,
    strict: false,
    allowPositionals: true,
    tokens: true,
  });
  const passthrough: string[] = [];
  for (const token of tokens) {
    if (token.kind === "option" && token.name in OWN_OPTIONS) continue;
    if (token.kind === "option-terminator") continue;
    const raw = args[token.index];
    if (raw !== undefined) passthrough.push(raw);
  }
  const browser =
    typeof values.browser === "string" ? values.browser : "chromium";
  if (!isBrowserName(browser))
    return usageError(
      `--browser: ${JSON.stringify(browser)} isn't chromium or webkit`,
    );
  const workers = Number(
    typeof values.workers === "string" ? values.workers : 1,
  );
  if (!Number.isInteger(workers) || workers < 1)
    return usageError("--workers needs a whole number of at least 1");
  const motion = typeof values.motion === "string" ? values.motion : "real";
  if (motion !== "fast" && motion !== "real")
    return usageError(`--motion: ${JSON.stringify(motion)} isn't fast or real`);
  const baseUrl =
    typeof values["base-url"] === "string"
      ? values["base-url"]
      : (processEnv().STATIUS_BASE_URL ?? "");
  let server: Bun.Subprocess | null = null;
  if (typeof values.serve === "string") {
    if (!baseUrl) return usageError("--serve needs --base-url to wait on");
    const started = await serve(values.serve, baseUrl);
    if (typeof started === "number") return started;
    server = started;
  }
  const installed = await waitForBackgroundInstall();
  process.stderr.write(installed.output);
  if (installed.code !== 0) {
    server?.kill();
    return 1;
  }
  // `--parallel` gives each file fresh modules, which the runner's
  // per-file state needs, even with one worker.
  const tests = Bun.spawn(
    [
      process.execPath,
      "test",
      "--preload",
      join(import.meta.dir, "preload.ts"),
      `--parallel=${workers}`,
      ...passthrough,
    ],
    {
      stdio: ["inherit", "inherit", "inherit"],
      env: {
        ...processEnv(),
        STATIUS_BROWSER: browser,
        STATIUS_BASE_URL: baseUrl,
        STATIUS_WORKERS: String(workers),
        STATIUS_MOTION: motion,
      },
    },
  );
  const code = await tests.exited;
  if (server) {
    server.kill();
    await server.exited;
  }
  return code === 0 ? 0 : 1;
}

async function main(args: readonly string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(`${USAGE}\n`);
    return command === undefined ? 2 : 0;
  }
  if (command === "--version") {
    const pkg: unknown = await Bun.file(
      join(import.meta.dir, "../package.json"),
    ).json();
    const version =
      typeof pkg === "object" && pkg !== null && "version" in pkg
        ? pkg.version
        : "";
    process.stdout.write(`${String(version)}\n`);
    return 0;
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (command === "install") return install(rest);
  if (command === "test") return runTests(rest);
  return usageError(`no command ${JSON.stringify(command)} (install, test)`);
}

process.exitCode = await main(process.argv.slice(2));
