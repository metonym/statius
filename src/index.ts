// statius's API: Playwright's test surface, the pieces to build your
// own (a mode that keeps one page per file, a launcher), and
// the installer. AxeBuilder is `statius/axe`'s alone, so that entry's
// types own it and keep its default export.

export type { BindingCallback, BindingSource } from "./binding.ts";
export {
  type BrowserName,
  browsersDirectory,
  CHROMIUM_VERSION,
  installedExecutable,
  WEBKIT_REVISION,
} from "./browsers.ts";
export {
  type BrowserMemory,
  type BudgetTableEntry,
  checkMemBudget,
  checkRunMemBudget,
  dirSizeMb,
  formatBudgetTable,
  freeDiskMb,
  measureHeapMb,
  measureRssMb,
  MEM_BUDGET_ENV,
  type MemBudgetReport,
  parseMemMb,
  type RunMemReport,
} from "./budget.ts";
export { FREEZE_CHROME_ARGS } from "./chromium-launch.ts";
export type {
  PlaywrightProject,
  PlaywrightTestConfig,
  WebServerConfig,
} from "./config.ts";
export {
  type Browser,
  BrowserContext,
  type CDPSession,
  type ContextOptions,
  createSession,
  type GeolocationOptions,
  measureBrowserMb,
  type Session,
} from "./context.ts";
export type { Cookie, SetCookie } from "./cookies.ts";
export type {
  ColorScheme,
  Contrast,
  ForcedColors,
  HttpCredentials,
  ReducedMotion,
} from "./driver.ts";
export {
  StatiusError,
  type StatiusErrorCode,
  type StatiusErrorKind,
} from "./errors.ts";
export {
  type Assertions,
  type CustomAssertions,
  type CustomMatchers,
  type Expect,
  expect,
  type ExpectMatcher,
  type ExpectMatcherState,
  type LocatorAssertions,
  type MatcherReturnType,
  type PageAssertions,
  type PollAssertions,
  type ValueAssertions,
  type WithValueAssertions,
} from "./expect.ts";
export { ElementHandle, JSHandle, type Unboxed } from "./handle.ts";
export {
  type HostFixture,
  hostMode,
  type HostOptions,
  type HostPage,
} from "./host.ts";
export type { ClickInput, MouseButtonOptions } from "./input.ts";
export { installBrowser, type InstallResult } from "./install.ts";
export { type Request, type Response } from "./network.ts";
export {
  ACTION_TIMEOUT_MS,
  type ClickOptions,
  type ConsoleMessage,
  type ContextEventMap,
  DEFAULT_VIEWPORT,
  type Dialog,
  type DragOptions,
  type FileChooser,
  type FileInput,
  type FilePayloadInput,
  type FilterOptions,
  Frame,
  FrameLocator,
  Locator,
  type Modifier,
  type Motion,
  type NavigateOptions,
  type OptionChoice,
  Page,
  type PageEventMap,
  type RoleOptions,
  type ScreenshotOptions,
  selectors,
  type TextOptions,
  type TimeoutOptions,
  type Timing,
  type UrlMatch,
  type WaitState,
} from "./page.ts";
export {
  type APIRequest,
  type APIRequestContext,
  type APIResponse,
  type FilePart,
  type NewContextOptions,
  request,
  type RequestOptions,
  type StorageState,
} from "./request.ts";
export {
  type ContinueOptions,
  type FetchedResponse,
  type FulfillOptions,
  type Route,
  type RouteRequestView,
} from "./route.ts";
export {
  type Condition,
  createTest,
  type Describe,
  type FixtureDefinitions,
  type FixtureFunction,
  type FixtureOptions,
  type Fixtures,
  freshMode,
  type Mode,
  runBrowserName,
  type TestBody,
  type TestDetails,
  type TestInfo,
  type TestType,
  type UseOptions,
  type WorkerBody,
  type WorkerFixtures,
} from "./runner.ts";
export { chromium, defineConfig, devices, test, webkit } from "./test.ts";
