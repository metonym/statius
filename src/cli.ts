#!/usr/bin/env bun
// statius's command line: install browsers, and run tests on them.

import { join } from "node:path";
import { parseArgs } from "node:util";

import {
  startBackgroundInstall,
  waitForBackgroundInstall,
} from "./background.ts";
import {
  browserBuild,
  type BrowserName,
  browsersDirectory,
  webkitOs,
} from "./browsers.ts";
import { parseMemMb } from "./budget.ts";
import { cacheKey } from "./cache-key.ts";
import {
  askDaemon,
  ensureDaemon,
  holdServe,
  statiusVersion,
} from "./daemon-client.ts";
import { runDaemon } from "./daemon.ts";
import { hostPlatform, nowMs, processEnv } from "./env.ts";
import { installBrowser } from "./install.ts";
import {
  installAptPackages,
  systemImage,
  WEBKIT_APT_PACKAGES,
} from "./linux-deps.ts";

const USAGE = `statius: Playwright's test API on bun test, over CDP and WebKit's pipe

Usage:
  statius install [chromium] [webkit] [--with-deps] [--background]
                  [--cache-key]
  statius test [--browser chromium|webkit] [--base-url <url>]
                  [--serve <command>] [--serve-ci <command>]
                  [--workers <n>] [--[no-]daemon] [--mem-mb <mb>]
                  [--timing] [bun test arguments]
  statius daemon [status|stop]

install     download browser builds into the cache (STATIUS_BROWSERS
            overrides where); with no names, Chromium. --with-deps also
            installs WebKit's apt packages on Linux, through sudo.
            --background returns at once; statius test waits for it.
            --cache-key prints a key naming the builds, OS, apt list and
            runner image instead, for a CI cache of the browsers folder.
test        run bun test with statius preloaded, so files importing
            @playwright/test and @axe-core/playwright run unchanged.
  --browser   chromium (default) or webkit
  --base-url  the URL page.goto("/x") resolves against
  --serve     a command that serves --base-url; started unless the URL
              already answers, stopped after the run; {port} in it is
              --base-url's port
  --serve-ci  the command to serve with in place of --serve when CI is
              set
  --workers   tests run at once, across all files (default 1); each
              worker takes a file at a time and has its own browser
  --daemon    lease Chromium from the machine's daemon, started if none
              runs: browsers and host pages stay warm between runs, at
              most 2 browsers serve every run, and --serve stays up.
              On unless CI is set; --no-daemon or STATIUS_DAEMON=0
              turns it off
  --mem-mb    fail the run when its measured RSS passes <mb> megabytes,
              checked after the file's last test
  --timing    rerun each passing test with every transition instant,
              then with each element that animated instant alone; fail
              it with the first variant that breaks it
  --fully-parallel
              run a file's tests at once too, so a long file uses the
              workers that finished; describe.parallel and
              describe.configure({ mode: "parallel" }) do the same for
              their scope
  Every other argument goes to bun test: files, -t, --retry, --shard.
daemon      the daemon's browsers, leases and servers, or stop it; it
            stops itself after 10 idle minutes

Exit: 0 done, 1 tests or an install failed, 2 called wrong.`;

const isBrowserName = (value: string): value is BrowserName =>
  value === "chromium" || value === "webkit";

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
      "cache-key": { type: "boolean" },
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
  if (values["cache-key"]) {
    const keys = names.filter(isBrowserName).map((name) => {
      const os = name === "webkit" ? webkitOs(platform) : null;
      const deps =
        values["with-deps"] === true &&
        name === "webkit" &&
        platform.startsWith("linux");
      return cacheKey({
        builds: [browserBuild(name).folder],
        platform,
        os,
        apt: deps && os !== null ? (WEBKIT_APT_PACKAGES[os] ?? []) : null,
        ...(deps ? { image: systemImage() } : {}),
      });
    });
    process.stdout.write(`${keys.join("_")}\n`);
    return 0;
  }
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
      const uid = process.getuid?.() ?? 0;
      const key = cacheKey({
        builds: ["apt"],
        platform,
        os,
        apt: packages,
        image: systemImage(),
      });
      const installed = installAptPackages({
        packages,
        user: uid === 0 ? null : `${uid}:${process.getgid?.() ?? uid}`,
        folder: browsersDirectory(),
        archive: `${key}.tar`,
        run: (command) =>
          Bun.spawnSync([...command], {
            stdio: ["ignore", "inherit", "inherit"],
          }).exitCode === 0,
      });
      if (!installed) return 1;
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

async function stopServer(server: Bun.Subprocess): Promise<void> {
  const { killTree } = await import("./process-tree.ts");
  killTree(server);
  await server.exited;
}

// Returns null when `url` already answers, since that server is reused,
// and an exit code when the command fails to serve.
async function serve(
  command: string,
  flag: string,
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
        `statius: ${flag} exited with ${server.exitCode} before ${url} answered\n`,
      );
      return 1;
    }
    if (nowMs() > deadline) {
      await stopServer(server);
      process.stderr.write(
        `statius: ${url} didn't answer within ${SERVE_TIMEOUT_MS / 1000} s of ${flag}\n`,
      );
      return 1;
    }
    await Bun.sleep(100);
  }
  return server;
}

// `CI` as CI services set it; empty, `0` or `false` says it isn't.
function onCi(): boolean {
  const ci = processEnv().CI;
  return ci !== undefined && ci !== "" && ci !== "0" && ci !== "false";
}

type DaemonChoice =
  | { readonly on: boolean; readonly by: "flag" | "env" | "default" }
  | { readonly error: string };

// `--daemon` or `--no-daemon`, else `STATIUS_DAEMON`, else on unless CI
// is set: CI runs once per job, so a warm daemon would only linger.
function daemonChoice(flag: unknown): DaemonChoice {
  if (typeof flag === "boolean") return { on: flag, by: "flag" };
  const env = processEnv().STATIUS_DAEMON ?? "";
  if (env === "1" || env === "true") return { on: true, by: "env" };
  if (env === "0" || env === "false") return { on: false, by: "env" };
  if (env !== "")
    return {
      error: `STATIUS_DAEMON: ${JSON.stringify(env)} isn't 1, true, 0 or false`,
    };
  return { on: !onCi(), by: "default" };
}

// The port `{port}` stands for: the URL's own, else its scheme's.
function portOf(url: string): string | null {
  if (!URL.canParse(url)) return null;
  const { port, protocol } = new URL(url);
  return port || (protocol === "https:" ? "443" : "80");
}

const OWN_OPTIONS = {
  browser: { type: "string" },
  "base-url": { type: "string" },
  serve: { type: "string" },
  "serve-ci": { type: "string" },
  workers: { type: "string" },
  daemon: { type: "boolean" },
  "mem-mb": { type: "string" },
  timing: { type: "boolean" },
  "fully-parallel": { type: "boolean" },
} as const;

async function runTests(args: readonly string[]): Promise<number> {
  // Only statius's own flags are taken, so bun test's (`-t`,
  // `--retry`) pass through as is.
  const { values, tokens } = parseArgs({
    args: [...args],
    options: OWN_OPTIONS,
    strict: false,
    allowPositionals: true,
    allowNegative: true,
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
  const memGiven = values["mem-mb"] !== undefined;
  const memRaw = typeof values["mem-mb"] === "string" ? values["mem-mb"] : "";
  const memMb = memGiven ? parseMemMb(memRaw) : null;
  if (memGiven && memMb === null)
    return usageError("--mem-mb needs a number of megabytes more than 0");
  const baseUrl =
    typeof values["base-url"] === "string"
      ? values["base-url"]
      : (processEnv().STATIUS_BASE_URL ?? "");
  for (const flag of ["serve", "serve-ci"] as const)
    if (typeof values[flag] === "string" && !baseUrl)
      return usageError(`--${flag} needs --base-url to wait on`);
  const serveFlag =
    typeof values["serve-ci"] === "string" && onCi() ? "serve-ci" : "serve";
  const given = values[serveFlag];
  const port = portOf(baseUrl);
  if (typeof given === "string" && given.includes("{port}") && port === null)
    return usageError(
      `--${serveFlag} has {port}, but --base-url ${JSON.stringify(baseUrl)} isn't a URL`,
    );
  const serveCommand =
    typeof given === "string" ? given.replaceAll("{port}", port ?? "") : null;
  const choice = daemonChoice(values.daemon);
  if ("error" in choice) return usageError(choice.error);
  if (choice.on && choice.by === "default")
    process.stderr.write(
      "statius: leasing from the daemon, since CI isn't set; --no-daemon or STATIUS_DAEMON=0 runs without it\n",
    );
  const daemon = choice.on && (await ensureDaemon(import.meta.path));
  if (choice.on && !daemon)
    process.stderr.write("statius: no daemon; this run launches its own\n");
  let server: Bun.Subprocess | null = null;
  let held: { release(): void } | null = null;
  if (serveCommand !== null) {
    // Through a running daemon, --daemon or not: the server outlives the
    // run for the next one, and the daemon stays up while a run holds it,
    // so a run that found the daemon's server answering keeps it.
    const hold = await holdServe(
      serveCommand,
      process.cwd(),
      baseUrl,
      SERVE_TIMEOUT_MS + 5_000,
    );
    if (hold && "error" in hold)
      process.stderr.write(
        `statius: the daemon couldn't serve: ${hold.error}; this run starts its own\n`,
      );
    held = hold && "release" in hold ? hold : null;
    if (!held) {
      const started = await serve(serveCommand, `--${serveFlag}`, baseUrl);
      if (typeof started === "number") return started;
      server = started;
    }
  }
  const installed = await waitForBackgroundInstall();
  process.stderr.write(installed.output);
  if (installed.code !== 0) {
    if (server) await stopServer(server);
    held?.release();
    return 1;
  }
  const { serveSlots } = await import("./slots.ts");
  const slots = serveSlots(workers);
  // `--parallel` gives each file fresh modules, which the runner's
  // per-file state needs, even with one worker.
  const tests = Bun.spawn(
    [
      process.execPath,
      "test",
      "--preload",
      join(import.meta.dir, "preload.ts"),
      `--parallel=${workers}`,
      `--max-concurrency=${workers}`,
      ...passthrough,
    ],
    {
      stdio: ["inherit", "inherit", "inherit"],
      env: {
        ...processEnv(),
        STATIUS_BROWSER: browser,
        STATIUS_BASE_URL: baseUrl,
        STATIUS_WORKERS: String(workers),
        STATIUS_SLOTS: String(slots.port),
        // Set either way, so a STATIUS_DAEMON=1 that --no-daemon
        // overrode doesn't reach the tests.
        ...(daemon
          ? { STATIUS_DAEMON: "1", STATIUS_RUN: `${process.pid}-${nowMs()}` }
          : { STATIUS_DAEMON: "0" }),
        ...(values.timing === true ? { STATIUS_TIMING: "1" } : {}),
        ...(values["fully-parallel"] === true
          ? { STATIUS_FULLY_PARALLEL: "1" }
          : {}),
        ...(memMb !== null ? { STATIUS_MEM_MB: String(memMb) } : {}),
      },
    },
  );
  const code = await tests.exited;
  slots.stop();
  if (server) await stopServer(server);
  held?.release();
  return code === 0 ? 0 : 1;
}

async function daemonCommand(args: readonly string[]): Promise<number> {
  const [action = "status"] = args;
  if (action === "run") {
    await runDaemon(statiusVersion());
    return 0;
  }
  if (action !== "status" && action !== "stop")
    return usageError(
      `daemon: no action ${JSON.stringify(action)} (status, stop)`,
    );
  const reply = await askDaemon({ op: action });
  if (!reply) {
    process.stdout.write("statius: no daemon running\n");
    return 0;
  }
  process.stdout.write(
    action === "stop"
      ? "statius: daemon stopped\n"
      : `${JSON.stringify(reply, null, 2)}\n`,
  );
  return 0;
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
  if (command === "daemon") return daemonCommand(rest);
  return usageError(
    `no command ${JSON.stringify(command)} (install, test, daemon)`,
  );
}

process.exitCode = await main(process.argv.slice(2));
