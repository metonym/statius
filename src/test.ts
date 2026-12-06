// `@playwright/test` on statius: what a test file imports from it, and
// the library's `chromium` and `webkit` for scripts outside tests. The
// preload points the package name here, so test files run unchanged.

import type { BrowserName } from "./browsers.ts";
import type { PlaywrightTestConfig } from "./config.ts";
import {
  type Browser,
  type ContextOptions,
  createBrowser,
  createSession,
} from "./context.ts";
import { processEnv } from "./env.ts";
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

export interface LaunchOptions {
  /** Chromium switches to leave off, as Playwright's `ignoreDefaultArgs`. */
  readonly ignoreDefaultArgs?: readonly string[];
  /** Accepted for Playwright's sake; statius's browsers are headless. */
  readonly headless?: boolean;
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
      const session = createSession(name, processEnv().STATIUS_BASE_URL ?? "");
      // Connect now, so a missing browser fails at launch, not later.
      await session.driver(options.ignoreDefaultArgs ?? []);
      return createBrowser(session, true);
    },
  };
}

/** Playwright's `chromium`, to launch Chromium from a script. */
export const chromium: BrowserType = browserType("chromium");
/** Playwright's `webkit`, to launch WebKit from a script. */
export const webkit: BrowserType = browserType("webkit");
