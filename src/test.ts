// `@playwright/test` on statius: what a test file imports from it, and
// the library's `chromium` and `webkit` for scripts outside tests. The
// preload points the package name here, so test files run unchanged.

import { join } from "node:path";

import type { BrowserName } from "./browsers.ts";
import type { PlaywrightTestConfig } from "./config.ts";
import {
  type Browser,
  type ContextOptions,
  createBrowser,
  createSession,
} from "./context.ts";
import { ensureDaemon, holdServe } from "./daemon-client.ts";
import { processEnv } from "./env.ts";
import { StatiusError } from "./errors.ts";
import {
  createTest,
  type Fixtures,
  freshMode,
  type TestType,
} from "./runner.ts";

export type {
  PlaywrightProject,
  PlaywrightTestConfig,
  WebServerConfig,
} from "./config.ts";
export type {
  Browser,
  BrowserContext,
  CDPSession,
  ContextOptions as BrowserContextOptions,
} from "./context.ts";
export {
  StatiusError,
  type StatiusErrorCode,
  type StatiusErrorKind,
} from "./errors.ts";
export {
  type Expect,
  expect,
  type ExpectMatcherState,
  type MatcherReturnType,
} from "./expect.ts";
export {
  type ConsoleMessage,
  type Dialog,
  type FileChooser,
  type Frame,
  type FrameLocator,
  type Locator,
  type Page,
  selectors,
} from "./page.ts";
export {
  type APIRequest,
  type APIRequestContext,
  type APIResponse,
  request,
  type StorageState,
} from "./request.ts";
export type { Route } from "./route.ts";
export type {
  Fixtures as PlaywrightTestArgs,
  TestDetails,
  TestInfo,
  TestType,
  UseOptions as PlaywrightTestOptions,
} from "./runner.ts";

/** A fresh context and page per test, as Playwright's own fixtures give. */
export const test: TestType<Fixtures> = createTest(freshMode());

/** Device presets: the desktop ones a config names, as context options. */
export const devices: Readonly<Record<string, ContextOptions>> = {
  "Desktop Chrome": { viewport: { width: 1280, height: 720 } },
  "Desktop Safari": { viewport: { width: 1280, height: 720 } },
  "Desktop Firefox": { viewport: { width: 1280, height: 720 } },
};

/**
 * A Playwright config, returned as is, typed as Playwright types it;
 * statius reads its flags instead.
 */
export function defineConfig(
  config: PlaywrightTestConfig,
): PlaywrightTestConfig {
  return config;
}

/** A dev server for the daemon to start, or find answering, and keep up. */
export interface ServeOptions {
  /** The shell command that starts it. */
  readonly command: string;
  /** Where it answers; relative `goto`s resolve against it. */
  readonly url: string;
  /**
   * The folder the command runs in.
   * @default process.cwd()
   */
  readonly cwd?: string;
}

/** What `launch` asks of the machine's daemon. */
export interface DaemonOptions {
  /**
   * A server the daemon keeps up while the browser is open, and after,
   * for the next launch or run that names the same command and folder.
   */
  readonly serve?: ServeOptions;
}

// Past the daemon's own 120 s wait for the server, so its reason arrives
// before this gives up on the reply.
const SERVE_WAIT_MS = 125_000;

export interface LaunchOptions {
  /** Chromium switches to leave off, as Playwright's `ignoreDefaultArgs`. */
  readonly ignoreDefaultArgs?: readonly string[];
  /** Accepted for Playwright's sake; statius's browsers are headless. */
  readonly headless?: boolean;
  /**
   * Lease Chromium from the machine's daemon, started if none runs, as
   * `statius test --daemon` does, so a script shares the 2 browsers every
   * run uses; WebKit launches its own either way. Without a daemon,
   * Chromium launches its own too, but a `serve` throws
   * `ST_SERVE_FAILED` with the daemon's reason.
   * @default false
   */
  readonly daemon?: boolean | DaemonOptions;
}

export interface BrowserType {
  name(): BrowserName;
  /** A browser for a script; `close` stops it. */
  launch(options?: LaunchOptions): Promise<Browser>;
}

function browserType(name: BrowserName): BrowserType {
  return {
    name: () => name,
    async launch(options = {}) {
      const { daemon = false } = options;
      const serve = typeof daemon === "object" ? daemon.serve : undefined;
      const up =
        daemon !== false &&
        (await ensureDaemon(join(import.meta.dir, "cli.ts")));
      let hold: { release(): void } | null = null;
      if (serve) {
        const held = await holdServe(
          serve.command,
          serve.cwd ?? process.cwd(),
          serve.url,
          SERVE_WAIT_MS,
        );
        if (!held || "error" in held)
          throw new StatiusError(
            "ST_SERVE_FAILED",
            `the daemon couldn't serve ${serve.url}: ${held?.error ?? "no daemon answered"}`,
          );
        hold = held;
      }
      const session = createSession(
        name,
        serve?.url ?? processEnv().STATIUS_BASE_URL ?? "",
        up,
      );
      try {
        // Connect now, so a missing browser fails at launch, not later.
        await session.driver(options.ignoreDefaultArgs ?? []);
      } catch (error) {
        hold?.release();
        throw error;
      }
      const browser = createBrowser(session, true);
      if (!hold) return browser;
      return {
        ...browser,
        async close() {
          await browser.close();
          hold.release();
        },
      };
    },
  };
}

/** Playwright's `chromium`, to launch Chromium from a script. */
export const chromium: BrowserType = browserType("chromium");
/** Playwright's `webkit`, to launch WebKit from a script. */
export const webkit: BrowserType = browserType("webkit");
