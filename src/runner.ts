// Playwright's `test` on bun:test: fixtures, `describe`, hooks, `use`,
// `extend`, `skip`/`fixme`/`fail` and `step`. Each Playwright test is one
// bun test; its hooks run inside it, after the fixtures exist.
//
// bun test runs a file's tests one after another, and `--parallel` gives
// each file fresh modules, so `createTest` runs once per file and its
// state is the file's.

import {
  afterAll as bunAfterAll,
  beforeAll as bunBeforeAll,
  describe as bunDescribe,
  test as bunTest,
} from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";

import { mapLimit } from "./bounded.ts";
import type { BrowserName } from "./browsers.ts";
import {
  checkRunMemBudget,
  formatRunMemReport,
  measureRssMb,
  parseMemMb,
} from "./budget.ts";
import {
  type Browser,
  BrowserContext,
  createBrowser,
  createSession,
  type Session,
} from "./context.ts";
import type { Viewport } from "./driver.ts";
import { processEnv } from "./env.ts";
import { StatiusError } from "./errors.ts";
import { DEFAULT_VIEWPORT, type Page, type Timing } from "./page.ts";
import { errorText } from "./poll.ts";
import { type APIRequestContext, standaloneRequestContext } from "./request.ts";
import { connectSlots } from "./slots.ts";
import { takeSoftErrors, withSoftErrors } from "./soft-errors.ts";
import {
  checkUseOptions,
  mergeUseOptions,
  type UseOptions,
} from "./use-options.ts";

export type { UseOptions } from "./use-options.ts";

export interface WorkerFixtures {
  readonly browser: Browser;
  /** Playwright's type; statius runs Chromium or WebKit. */
  readonly browserName: BrowserName | "firefox";
}

export interface Fixtures extends WorkerFixtures {
  readonly page: Page;
  readonly context: BrowserContext;
  /** HTTP requests with their own cookies, not the context's. */
  readonly request: APIRequestContext;
  readonly baseURL: string;
  readonly viewport: Viewport | null;
  readonly isMobile: boolean;
  readonly hasTouch: boolean;
}

interface Annotation {
  readonly type: string;
  readonly description?: string;
}

export interface TestDetails {
  readonly tag?: string | readonly string[];
  readonly annotation?: Annotation | readonly Annotation[];
}

export type Condition<F> = boolean | ((fixtures: F) => boolean);

export interface TestInfo {
  readonly title: string;
  readonly titlePath: readonly string[];
  readonly file: string;
  /** Always 0: bun test's `--retry` doesn't say which attempt runs. */
  readonly retry: number;
  readonly project: {
    readonly name: string;
    readonly use: { readonly viewport: Viewport; readonly baseURL: string };
  };
  /** The test's annotations and its describes', outermost first. */
  readonly annotations: { type: string; description?: string }[];
  /** The test's tags and its describes', outermost first. */
  readonly tags: readonly string[];
  readonly timeout: number;
  readonly outputDir: string;
  readonly config: { readonly workers: number };
  outputPath(...parts: string[]): string;
  skip(condition?: boolean, reason?: string): void;
  fixme(condition?: boolean, reason?: string): void;
  fail(condition?: boolean, reason?: string): void;
  /** Sets the running test's limit, from its start; 0 is none. */
  setTimeout(timeoutMs: number): void;
  slow(): void;
  attach(
    name: string,
    options?: Readonly<Record<string, unknown>>,
  ): Promise<void>;
}

export type TestBody<F> = (fixtures: F, info: TestInfo) => unknown;
export type WorkerBody = (fixtures: WorkerFixtures, info: TestInfo) => unknown;

/** A fixture that sets up, hands its value to `use`, then tears down. */
export type FixtureFunction<T, F> = (
  fixtures: F,
  use: (value: T) => Promise<void>,
  info: TestInfo,
) => Promise<void>;

export interface FixtureOptions {
  /** A value `test.use` can set; the default is the tuple's first item. */
  readonly option?: boolean;
  /** `worker` fixtures live for the file, the nearest bun test has. */
  readonly scope?: "test" | "worker";
  readonly auto?: boolean;
  readonly timeout?: number;
}

export type FixtureDefinitions<T, F> = {
  readonly [K in keyof T]:
    | FixtureFunction<T[K], F & T>
    | readonly [T[K] | FixtureFunction<T[K], F & T>, FixtureOptions]
    | (T[K] extends (...args: never[]) => unknown ? never : T[K]);
};

interface TestRegistrar<F> {
  (title: string, body: TestBody<F>): void;
  (title: string, details: TestDetails, body: TestBody<F>): void;
}

interface SkipFunction<F> extends TestRegistrar<F> {
  /** Skips the running test, or every test in the scope it's called in. */
  (condition?: boolean, reason?: string): void;
  (condition: (fixtures: F) => boolean, reason?: string): void;
}

type DescribeBody = () => void;

interface DescribeRegistrar {
  (title: string, body: DescribeBody): void;
  (title: string, details: TestDetails, body: DescribeBody): void;
  (body: DescribeBody): void;
}

export interface Describe extends DescribeRegistrar {
  readonly only: DescribeRegistrar;
  readonly skip: DescribeRegistrar;
  readonly fixme: DescribeRegistrar;
  readonly serial: DescribeRegistrar & {
    readonly only: DescribeRegistrar;
    readonly skip: DescribeRegistrar;
  };
  readonly parallel: DescribeRegistrar & {
    readonly only: DescribeRegistrar;
    readonly skip: DescribeRegistrar;
  };
  configure(options: {
    readonly mode?: "default" | "parallel" | "serial";
    readonly retries?: number;
    readonly timeout?: number;
  }): void;
}

export interface TestType<F extends Fixtures> extends TestRegistrar<F> {
  readonly only: TestRegistrar<F>;
  readonly skip: SkipFunction<F>;
  readonly fixme: SkipFunction<F>;
  /** Registered as a skip: bun test has no expected failure. */
  readonly fail: SkipFunction<F>;
  readonly describe: Describe;
  use(options: UseOptions): void;
  beforeEach(body: TestBody<F>): void;
  beforeEach(title: string, body: TestBody<F>): void;
  afterEach(body: TestBody<F>): void;
  afterEach(title: string, body: TestBody<F>): void;
  beforeAll(body: WorkerBody): void;
  beforeAll(title: string, body: WorkerBody): void;
  afterAll(body: WorkerBody): void;
  afterAll(title: string, body: WorkerBody): void;
  step<T>(title: string, body: () => T | Promise<T>): Promise<T>;
  info(): TestInfo;
  /** Triples the timeout of tests registered after it in its scope. */
  slow(): void;
  setTimeout(timeoutMs: number): void;
  extend<T extends object>(fixtures: FixtureDefinitions<T, F>): TestType<F & T>;
}

/** How a file gets its page: fresh per test, or one kept for the file. */
export interface Mode {
  setup(
    use: UseOptions,
    session: Session,
  ): Promise<{ readonly page: Page; readonly context: BrowserContext }>;
  teardown(page: Page): Promise<void>;
  /** Closes what the mode kept for the file, before its browser goes. */
  dispose(): Promise<void>;
}

interface Skip {
  readonly condition: Condition<Fixtures>;
  readonly reason: string | undefined;
}

interface Scope {
  readonly parent: Scope | null;
  readonly titles: readonly string[];
  readonly tags: readonly string[];
  readonly annotations: readonly Annotation[];
  readonly beforeEach: TestBody<Fixtures>[];
  readonly afterEach: TestBody<Fixtures>[];
  use: UseOptions;
  readonly skips: Skip[];
  timeoutMs: number | null;
  mode: "default" | "parallel" | "serial";
  /** The test whose failure stops a serial scope, until its retry passes. */
  failed: (() => Promise<void>) | null;
}

interface FixtureDefinition {
  readonly name: string;
  readonly value: unknown;
  readonly options: FixtureOptions;
}

const TEST_TIMEOUT_MS = 30_000;
const CONTEXTS_AT_ONCE = 64;

// `test.skip()` in a running test must stop its body, and only a throw
// can; the runner catches this one and reports a skip.
class SkipSignal extends Error {}

interface Clock {
  timeoutMs(): number;
  set(timeoutMs: number): void;
}

/** A test's limit, which each of its steps runs against. */
interface Deadline extends Clock {
  /** `step`'s result, or a throw once the test has timed out. */
  race<T>(step: T | Promise<T>): Promise<T>;
  /** After a timeout, gives the teardowns a budget of their own. */
  restart(): void;
  stop(): void;
}

class TestTimeout extends Error {}

function createDeadline(
  timeoutMs: number,
  teardownMs: number,
  what = "this test",
): Deadline {
  let limit = timeoutMs;
  let budget = timeoutMs;
  let started = performance.now();
  let id: ReturnType<typeof setTimeout> | undefined;
  let expired = Promise.withResolvers<never>();
  const arm = (): void => {
    clearTimeout(id);
    if (budget <= 0) return;
    const ms = budget;
    id = setTimeout(
      () => {
        expired.reject(
          new TestTimeout(`${what} timed out after ${String(ms)}ms`),
        );
      },
      Math.max(0, started + ms - performance.now()),
    );
  };
  // The timer can fire while no step waits on it.
  expired.promise.catch(() => undefined);
  arm();
  return {
    timeoutMs: () => limit,
    set: (next) => {
      limit = next;
      budget = next;
      arm();
    },
    race: (step) => Promise.race([step, expired.promise]),
    restart: () => {
      budget = Math.max(limit, teardownMs);
      started = performance.now();
      expired = Promise.withResolvers<never>();
      expired.promise.catch(() => undefined);
      arm();
    },
    stop: () => clearTimeout(id),
  };
}

// The running test's own state, in async context because parallel
// tests share this module's process: each attempt carries its
// fixtures, info and clock, and whichever test is asking reads its
// own. Fields fill in as the attempt reaches them.
interface RunningTest {
  fixtures?: Fixtures;
  info?: TestInfo;
  clock: Clock;
}

const runningTest = new AsyncLocalStorage<RunningTest>();

/** One run of a test's setup, body and teardown. */
interface Attempt {
  readonly error: Error | undefined;
  readonly skipped: boolean;
  /** The elements that animated, when the run recorded them. */
  readonly animated: readonly string[];
}

function timingName(timing: Timing): string {
  return timing === "no-transitions"
    ? "no-transitions"
    : `one instant: ${timing.instant}`;
}

function timingPin(timing: Timing): string {
  if (timing === "no-transitions")
    return 'test.use({ timing: "no-transitions" })';
  const quoted = timing.instant.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  return `test.use({ timing: { instant: '${quoted}' } })`;
}

// The variant leads the message and the pin ends it, so the test's own
// error and its code frame stay in between.
function timingFailure(timing: Timing, error: Error): Error {
  error.message = `fails with ${timingName(timing)}\n\n${error.message}\n\nPin it: ${timingPin(timing)}`;
  return error;
}

function envNumber(name: string, fallback: number): number {
  const value = Number(processEnv()[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** The browser this run drives: `STATIUS_BROWSER`, else Chromium. */
export function runBrowserName(): BrowserName {
  return processEnv().STATIUS_BROWSER === "webkit" ? "webkit" : "chromium";
}

function scopeChain(scope: Scope): Scope[] {
  const chain: Scope[] = [];
  for (let s: Scope | null = scope; s; s = s.parent) chain.unshift(s);
  return chain;
}

function holds<F>(condition: Condition<F>, fixtures: F): boolean {
  return typeof condition === "function" ? condition(fixtures) : condition;
}

function asFixtures<F>(record: unknown): F {
  // eslint-disable-next-line typescript/consistent-type-assertions -- `extend` typed every definition when it was declared
  return record as F;
}

interface StartedFixture {
  readonly value: unknown;
  readonly teardown: () => Promise<void>;
}

// compat: a Playwright fixture's teardown is the code after its `use`,
// so the fixture runs up to `use` now and the rest waits for `teardown`.
async function startFixture(
  name: string,
  fn: (
    fixtures: unknown,
    use: (value: unknown) => Promise<void>,
    info: TestInfo,
  ) => unknown,
  fixtures: Readonly<Record<string, unknown>>,
  info: TestInfo,
): Promise<StartedFixture> {
  const ready = Promise.withResolvers<unknown>();
  const done = Promise.withResolvers<void>();
  const finished = (async () => {
    await fn(
      fixtures,
      async (value) => {
        ready.resolve(value);
        await done.promise;
      },
      info,
    );
  })();
  finished.then(
    () => ready.reject(new Error(`fixture "${name}" never called use()`)),
    (error: unknown) => ready.reject(error),
  );
  const value = await ready.promise;
  return {
    value,
    teardown: async () => {
      done.resolve();
      await finished;
    },
  };
}

function isFixtureFunction(
  value: unknown,
): value is (
  fixtures: unknown,
  use: (value: unknown) => Promise<void>,
  info: TestInfo,
) => unknown {
  return typeof value === "function";
}

function toDefinitions(fixtures: object): FixtureDefinition[] {
  return Object.entries(fixtures).map(
    ([name, definition]: [string, unknown]) => {
      if (
        Array.isArray(definition) &&
        definition.length === 2 &&
        typeof definition[1] === "object" &&
        definition[1] !== null
      ) {
        const value: unknown = definition[0];
        const options: unknown = definition[1];
        return {
          name,
          value,
          options:
            typeof options === "object" && options !== null ? options : {},
        };
      }
      return { name, value: definition, options: {} };
    },
  );
}

function tagsOf(details: TestDetails): readonly string[] {
  const { tag } = details;
  if (tag === undefined) return [];
  return typeof tag === "string" ? [tag] : tag;
}

function annotationsOf(details: TestDetails): readonly Annotation[] {
  return details.annotation === undefined ? [] : [details.annotation].flat();
}

// compat: as in Playwright, a test carries its describes' tags,
// outermost first, then its own, each once; they end its name, so
// `-t @tag` selects it as `--grep @tag` does.
function chainTags(chain: readonly Scope[], own: readonly string[]): string[] {
  return [...new Set([...chain.flatMap((s) => s.tags), ...own])];
}

/** A `test` for this file, getting its pages from `mode`. */
export function createTest(mode: Mode): TestType<Fixtures> {
  const env = processEnv();
  const browserName = runBrowserName();
  const baseUrl = env.STATIUS_BASE_URL ?? "";
  const session = createSession(browserName, baseUrl);
  const browser = createBrowser(session);
  const workerFixtures: WorkerFixtures = { browser, browserName };
  const defaultTimeoutMs = envNumber("STATIUS_TEST_TIMEOUT", TEST_TIMEOUT_MS);
  const workers = envNumber("STATIUS_WORKERS", 1);
  const fullyParallel =
    env.STATIUS_FULLY_PARALLEL === "1" || env.STATIUS_FULLY_PARALLEL === "true";
  const slots = connectSlots(
    env.STATIUS_SLOTS ? Number(env.STATIUS_SLOTS) : null,
  );
  const outputDir = env.STATIUS_OUTPUT_DIR ?? "test-results";
  // Set by `statius test --timing`, through the environment, since bun
  // test runs this module in its own process.
  const timingCheck = env.STATIUS_TIMING === "1";
  // The run's measured RSS budget, test process and browser, set by
  // `--mem-mb` through the environment, since bun test runs this
  // module in its own process.
  const memBudgetMb = parseMemMb(env.STATIUS_MEM_MB);
  const file = Bun.main;

  const closeSession = async (): Promise<void> => {
    slots.close();
    // Measured before the mode closes its pages, so the browser
    // still holds what the file's tests made.
    const mem =
      memBudgetMb === null
        ? null
        : checkRunMemBudget(
            measureRssMb(),
            await session.browserMemory(),
            memBudgetMb,
          );
    if (mem !== null) console.log(formatRunMemReport(mem));
    try {
      await mode.dispose();
    } finally {
      await session.end();
    }
    if (mem !== null && !mem.pass)
      throw new Error(
        `statius: RSS ${mem.measuredMb} MB (test ${mem.testMb}, browser ${mem.browserMb ?? "unmeasured"}) passes the budget ${mem.budgetMb} MB`,
      );
  };

  // compat: as in Playwright, the file's `afterAll` hooks run before its
  // worker fixtures are torn down. bun test runs hooks in the order they
  // were added, and this module's is added first, so it runs them itself.
  const fileAfterAll: (() => Promise<void>)[] = [];
  const workerSetups = new Map<FixtureDefinition, Promise<StartedFixture>>();
  const endFile = async (): Promise<void> => {
    const errors: unknown[] = [];
    const finish = async (step: () => Promise<void>): Promise<void> => {
      const deadline = createDeadline(
        defaultTimeoutMs,
        defaultTimeoutMs,
        "a step after the file's tests",
      );
      try {
        await deadline.race(step());
      } catch (thrown) {
        errors.push(thrown);
      } finally {
        deadline.stop();
      }
    };
    for (const hook of fileAfterAll) await finish(hook);
    for (const setup of [...workerSetups.values()].reverse())
      await finish(async () => (await setup).teardown());
    await finish(closeSession);
    // compat: as in Playwright, a soft failure in a `beforeAll` or
    // `afterAll` lets the file go on, and still fails the run.
    errors.push(...takeSoftErrors());
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1)
      throw new AggregateError(
        errors,
        errors.map((e) => errorText(e)).join("\n\n"),
      );
  };

  try {
    // Each step has its own limit, so bun test's is off.
    bunAfterAll(endFile, 0);
  } catch {
    // A script that imports `chromium` from this module isn't under bun
    // test, so it registers no tests and has nothing to clean up.
  }

  const warned = new Set<string>();

  const root: Scope = {
    parent: null,
    titles: [],
    tags: [],
    annotations: [],
    beforeEach: [],
    afterEach: [],
    use: {},
    skips: [],
    timeoutMs: null,
    mode: "default",
    failed: null,
  };
  const state: {
    current: Scope;
    hookScope: Scope | null;
  } = { current: root, hookScope: null };

  // compat: as in Playwright, a change inside a test applies to that
  // test, and one in a describe to the tests registered after it.
  function setTimeoutHere(timeoutMs: number): void {
    const clock = runningTest.getStore()?.clock;
    if (clock) clock.set(timeoutMs);
    else state.current.timeoutMs = timeoutMs;
  }

  function slowHere(): void {
    const clock = runningTest.getStore()?.clock;
    if (clock) clock.set(clock.timeoutMs() * 3);
    else state.current.timeoutMs = timeoutOf(state.current) * 3;
  }

  function makeInfo(
    titlePath: readonly string[],
    tags: readonly string[] = [],
    annotations: readonly Annotation[] = [],
  ): TestInfo {
    return {
      title: titlePath.at(-1) ?? "",
      titlePath,
      tags,
      file,
      retry: 0,
      project: {
        name: browserName,
        use: { viewport: DEFAULT_VIEWPORT, baseURL: baseUrl },
      },
      annotations: [...annotations],
      get timeout() {
        return runningTest.getStore()?.clock.timeoutMs() ?? defaultTimeoutMs;
      },
      outputDir,
      config: { workers },
      outputPath: (...parts) => join(outputDir, ...parts),
      skip: (condition = true, reason) => skipOrMark(condition, reason),
      fixme: (condition = true, reason) => skipOrMark(condition, reason),
      fail: (condition = true, reason) => skipOrMark(condition, reason),
      setTimeout: setTimeoutHere,
      slow: slowHere,
      attach: () => Promise.resolve(),
    };
  }

  // compat: as in Playwright, `test.skip(condition)` ends the running
  // test when one runs, and marks the scope otherwise.
  function skipOrMark(
    condition: Condition<Fixtures>,
    reason: string | undefined,
  ): void {
    const running = runningTest.getStore();
    if (running?.fixtures) {
      if (holds(condition, running.fixtures)) throw new SkipSignal(reason);
      return;
    }
    if (state.hookScope) {
      // A beforeAll runs once, with worker fixtures only, so decide now.
      if (
        typeof condition === "function"
          ? condition(asFixtures<Fixtures>(workerFixtures))
          : condition
      )
        state.hookScope.skips.push({ condition: true, reason });
      return;
    }
    state.current.skips.push({ condition, reason });
  }

  function timeoutOf(scope: Scope): number {
    for (let s: Scope | null = scope; s; s = s.parent)
      if (s.timeoutMs !== null) return s.timeoutMs;
    return defaultTimeoutMs;
  }

  function startWorkerFixture(
    definition: FixtureDefinition,
    start: () => Promise<StartedFixture>,
  ): Promise<StartedFixture> {
    const running = workerSetups.get(definition);
    if (running) return running;
    const setup = start();
    workerSetups.set(definition, setup);
    // The next test tries again, as Playwright's new worker does.
    setup.catch(() => workerSetups.delete(definition));
    return setup;
  }

  function register(
    title: string,
    detailsOrBody: TestDetails | TestBody<Fixtures>,
    maybeBody: TestBody<Fixtures> | undefined,
    kind: "test" | "only" | "skip",
    definitions: readonly FixtureDefinition[],
  ): void {
    const body =
      typeof detailsOrBody === "function" ? detailsOrBody : maybeBody;
    const details = typeof detailsOrBody === "function" ? {} : detailsOrBody;
    const scope = state.current;
    const tags = chainTags(scopeChain(scope), tagsOf(details));
    const name = tags.length > 0 ? `${title} ${tags.join(" ")}` : title;
    if (kind === "skip" || !body) {
      // eslint-disable-next-line bun:test/no-disabled-tests -- Playwright's test.skip(title, body) registers a skipped test
      bunTest.skip(name, () => {});
      return;
    }
    const timeoutMs = timeoutOf(scope);
    const attempt = async (
      chain: readonly Scope[],
      use: UseOptions,
      timing: Timing | null,
      recording: boolean,
      deadline: Deadline,
    ): Promise<Attempt> => {
      const info = makeInfo([...chain.flatMap((s) => s.titles), title], tags, [
        ...chain.flatMap((s) => s.annotations),
        ...annotationsOf(details),
      ]);
      const teardowns: (() => unknown)[] = [];
      let error: unknown;
      let skipped = false;
      let animated: readonly string[] = [];
      let fixtures: Fixtures | undefined;
      // What's still setting up when the test times out can't be stopped,
      // so it's released once it's ready.
      const acquire = async <T>(
        setup: Promise<T>,
        release: (value: T) => unknown,
      ): Promise<T> => {
        try {
          const value = await deadline.race(setup);
          teardowns.unshift(() => release(value));
          return value;
        } catch (thrown) {
          setup.then(release).catch(() => undefined);
          throw thrown;
        }
      };
      try {
        const { page, context } = await acquire(
          mode.setup(use, session),
          (made) => mode.teardown(made.page),
        );
        if (recording)
          teardowns.unshift(async () => {
            if (error === undefined) animated = await page.animatedElements();
          });
        // Every test, since a kept page may come from a file that differed.
        await deadline.race(page.setMotion(use.motion ?? "real"));
        await deadline.race(page.setTiming(timing, recording));
        const baseURL = use.baseURL ?? baseUrl;
        // compat: as in Playwright, the fixture keeps its own jar, which
        // starts from the `storageState` option.
        const request = standaloneRequestContext({
          ...(baseURL ? { baseURL } : {}),
          ...(use.extraHTTPHeaders
            ? { extraHTTPHeaders: use.extraHTTPHeaders }
            : {}),
          ...(use.storageState ? { storageState: use.storageState } : {}),
        });
        teardowns.unshift(() => request.dispose());
        const record: Record<string, unknown> = {
          ...workerFixtures,
          page,
          context,
          request,
          baseURL,
          viewport:
            use.viewport === undefined ? DEFAULT_VIEWPORT : use.viewport,
          isMobile: use.isMobile ?? false,
          hasTouch: use.hasTouch ?? false,
        };
        // Before the fixtures start, so a `skip` in one ends this test.
        const running = runningTest.getStore();
        if (running) {
          running.fixtures = asFixtures<Fixtures>(record);
          running.info = info;
        }
        const workerRecord: Record<string, unknown> = { ...workerFixtures };
        for (const definition of definitions) {
          const { name: fixture, value, options } = definition;
          const isWorker = options.scope === "worker";
          if (options.option && fixture in use) record[fixture] = use[fixture];
          else if (isFixtureFunction(value) && isWorker) {
            const given = { ...workerRecord };
            const started = await deadline.race(
              startWorkerFixture(definition, () =>
                startFixture(fixture, value, given, makeInfo([])),
              ),
            );
            record[fixture] = started.value;
          } else if (isFixtureFunction(value)) {
            const started = await acquire(
              startFixture(fixture, value, { ...record }, info),
              ({ teardown }) => teardown(),
            );
            record[fixture] = started.value;
          } else record[fixture] = value;
          if (isWorker) workerRecord[fixture] = record[fixture];
        }
        fixtures = asFixtures<Fixtures>(record);
        for (const s of chain)
          for (const skip of s.skips)
            if (holds(skip.condition, fixtures))
              throw new SkipSignal(skip.reason);
        for (const s of chain)
          for (const hook of s.beforeEach)
            await deadline.race(hook(fixtures, info));
        await deadline.race(body(fixtures, info));
      } catch (thrown) {
        // bun test can't mark a running test skipped, so it reports a
        // pass; log it, or a skip that shouldn't happen hides as a pass.
        if (thrown instanceof SkipSignal) {
          skipped = true;
          console.log(
            `(skip) ${info.titlePath.join(" > ")}${thrown.message ? `: ${thrown.message}` : ""}`,
          );
        } else error = thrown;
        if (thrown instanceof TestTimeout) deadline.restart();
      }
      // compat: as in Playwright, every hook and teardown runs, whatever
      // one before it threw, and the first error is the test's.
      const finish = async (step: () => unknown): Promise<void> => {
        try {
          await deadline.race(step());
        } catch (thrown) {
          if (thrown instanceof TestTimeout) deadline.restart();
          error ??= thrown;
        }
      };
      if (fixtures) {
        const given = fixtures;
        for (const s of chain.toReversed())
          for (const hook of s.afterEach) await finish(() => hook(given, info));
      }
      for (const teardown of teardowns) await finish(teardown);
      const soft = takeSoftErrors();
      const thrown =
        error === undefined || error instanceof Error
          ? error
          : new Error(errorText(error));
      const errors = thrown ? [thrown, ...soft] : soft;
      return {
        error:
          soft.length > 0
            ? new AggregateError(
                errors,
                errors.map((e) => errorText(e)).join("\n\n"),
              )
            : thrown,
        skipped,
        animated,
      };
    };
    // bun's timeout is off and each run gets statius's, since bun reads
    // a test's limit once, when it registers: a test that calls
    // `test.setTimeout` re-arms it, and under --timing a test checked
    // 2 + k times has the time of one per run. 0 is no limit.
    const timed = async (
      chain: readonly Scope[],
      use: UseOptions,
      timing: Timing | null,
      recording: boolean,
    ): Promise<Attempt> => {
      const clock = createDeadline(timeoutMs, defaultTimeoutMs);
      try {
        return await withSoftErrors(() =>
          runningTest.run({ clock }, () =>
            attempt(chain, use, timing, recording, clock),
          ),
        );
      } finally {
        clock.stop();
      }
    };
    const run = async (): Promise<void> => {
      const chain = scopeChain(scope);
      const use = mergeUseOptions(chain.map((s) => s.use));
      // A pinned variant is the only one the test runs under.
      const check = timingCheck && use.timing === undefined;
      const first = await timed(chain, use, use.timing ?? null, check);
      if (first.error) throw first.error;
      if (!check || first.skipped) return;
      const variants: Timing[] = [
        "no-transitions",
        ...first.animated.map((instant) => ({ instant })),
      ];
      for (const variant of variants) {
        const next = await timed(chain, use, variant, false);
        if (next.error) throw timingFailure(variant, next.error);
      }
    };
    const explicit = [...scopeChain(scope)]
      .reverse()
      .find((s) => s.mode !== "default")?.mode;
    const parallel =
      explicit !== undefined ? explicit === "parallel" : fullyParallel;
    // compat: as in Playwright, a failure in a serial group ends it. bun
    // test runs a `--retry` before the next test, so one that passes lets
    // the group go on.
    const runInGroup = async (): Promise<void> => {
      const chain = scopeChain(scope);
      const group = chain.find((s) => s.mode === "serial");
      if (group?.failed && group.failed !== run) {
        console.log(
          `(skip) ${[...chain.flatMap((s) => s.titles), title].join(" > ")}: a test before it in its serial group failed`,
        );
        return;
      }
      try {
        await run();
        if (group) group.failed = null;
      } catch (error) {
        if (group) group.failed = run;
        throw error;
      }
    };
    const runInSlot = (): Promise<void> => slots.hold(runInGroup);
    if (kind === "only" && parallel && bunTest.concurrent.only) {
      // eslint-disable-next-line bun:test/no-focused-tests -- Playwright's test.only passes through
      bunTest.concurrent.only(name, runInSlot, 0);
    }
    // eslint-disable-next-line bun:test/no-focused-tests -- Playwright's test.only passes through
    else if (kind === "only") bunTest.only(name, runInSlot, 0);
    else if (parallel) bunTest.concurrent(name, runInSlot, 0);
    else bunTest(name, runInSlot, 0);
  }

  // compat: as in Playwright, a `test.skip(condition)` in a beforeAll or
  // afterAll skips the hook's whole scope.
  function workerHook(scope: Scope, body: WorkerBody): () => Promise<void> {
    return async () => {
      const outer = state.hookScope;
      state.hookScope = scope;
      try {
        await body(workerFixtures, makeInfo(scope.titles));
      } catch (thrown) {
        if (!(thrown instanceof SkipSignal)) throw thrown;
        scope.skips.push({ condition: true, reason: thrown.message });
      } finally {
        state.hookScope = outer;
      }
    };
  }

  function describe(
    titleOrBody: string | DescribeBody,
    detailsOrBody: TestDetails | DescribeBody | undefined,
    maybeBody: DescribeBody | undefined,
    mode: Scope["mode"],
    kind: "describe" | "only" | "skip",
  ): void {
    const body =
      typeof titleOrBody === "function"
        ? titleOrBody
        : typeof detailsOrBody === "function"
          ? detailsOrBody
          : maybeBody;
    if (!body)
      throw new StatiusError(
        "ST_INVALID_ARGUMENT",
        "test.describe needs a body",
      );
    const title = typeof titleOrBody === "string" ? titleOrBody : "";
    const parent = state.current;
    const details =
      typeof detailsOrBody === "object" && detailsOrBody !== null
        ? detailsOrBody
        : {};
    const scope: Scope = {
      parent,
      titles: title ? [title] : [],
      tags: tagsOf(details),
      annotations: annotationsOf(details),
      beforeEach: [],
      afterEach: [],
      use: {},
      skips: kind === "skip" ? [{ condition: true, reason: undefined }] : [],
      timeoutMs: null,
      mode,
      failed: null,
    };
    const run = (): void => {
      state.current = scope;
      try {
        body();
      } finally {
        state.current = parent;
      }
    };
    // eslint-disable-next-line bun:test/no-focused-tests -- Playwright's describe.only passes through
    if (kind === "only") bunDescribe.only(title, run);
    else bunDescribe(title, run);
  }

  const describeAs =
    (
      mode: Scope["mode"],
      kind: "describe" | "only" | "skip" = "describe",
    ): DescribeRegistrar =>
    (
      titleOrBody: string | DescribeBody,
      detailsOrBody?: TestDetails | DescribeBody,
      maybeBody?: DescribeBody,
    ) =>
      describe(titleOrBody, detailsOrBody, maybeBody, mode, kind);
  const withVariants = (mode: Scope["mode"]) =>
    Object.assign(describeAs(mode), {
      only: describeAs(mode, "only"),
      skip: describeAs(mode, "skip"),
    });
  const describeApi: Describe = Object.assign(withVariants("default"), {
    fixme: describeAs("default", "skip"),
    serial: withVariants("serial"),
    parallel: withVariants("parallel"),
    configure: (options: {
      readonly mode?: "default" | "parallel" | "serial";
      readonly timeout?: number;
    }) => {
      if (options.timeout !== undefined)
        state.current.timeoutMs = options.timeout;
      if (options.mode !== undefined) state.current.mode = options.mode;
    },
  });

  function build<F extends Fixtures>(
    definitions: readonly FixtureDefinition[],
  ): TestType<F> {
    const registrar =
      (kind: "test" | "only" | "skip"): TestRegistrar<F> =>
      (
        title: string,
        detailsOrBody: TestDetails | TestBody<F>,
        maybeBody?: TestBody<F>,
      ) =>
        register(
          title,
          widenDetails(detailsOrBody),
          maybeBody && widen(maybeBody),
          kind,
          definitions,
        );
    const skipper =
      (): SkipFunction<F> =>
      (
        first?: string | boolean | ((fixtures: F) => boolean),
        second?: TestDetails | TestBody<F> | string,
        third?: TestBody<F>,
      ) => {
        if (
          typeof first === "string" &&
          (typeof second === "function" || typeof third === "function")
        ) {
          register(
            first,
            typeof second === "function"
              ? widen(second)
              : typeof second === "object"
                ? second
                : {},
            third && widen(third),
            "skip",
            definitions,
          );
          return;
        }
        const reason = typeof second === "string" ? second : undefined;
        if (typeof first === "function")
          skipOrMark((fixtures) => first(asFixtures<F>(fixtures)), reason);
        else skipOrMark(first === undefined ? true : first !== false, reason);
      };
    const hook =
      (list: "beforeEach" | "afterEach") =>
      (titleOrBody: string | TestBody<F>, maybeBody?: TestBody<F>): void => {
        const body =
          typeof titleOrBody === "function" ? titleOrBody : maybeBody;
        if (body) state.current[list].push(widen(body));
      };
    const allHook =
      (register: (fn: () => Promise<void>) => void) =>
      (titleOrBody: string | WorkerBody, maybeBody?: WorkerBody): void => {
        const body =
          typeof titleOrBody === "function" ? titleOrBody : maybeBody;
        if (body) register(workerHook(state.current, body));
      };
    return Object.assign(registrar("test"), {
      only: registrar("only"),
      skip: skipper(),
      fixme: skipper(),
      fail: skipper(),
      describe: describeApi,
      use: (options: UseOptions) => {
        for (const name of checkUseOptions(options, definitions)) {
          if (warned.has(name)) continue;
          warned.add(name);
          console.warn(`statius: test.use ignores ${name}`);
        }
        state.current.use = { ...state.current.use, ...options };
      },
      beforeEach: hook("beforeEach"),
      afterEach: hook("afterEach"),
      beforeAll: allHook((fn) => bunBeforeAll(fn)),
      afterAll: allHook((fn) => {
        if (state.current === root) fileAfterAll.push(fn);
        else bunAfterAll(fn);
      }),
      step: <T>(_title: string, body: () => T | Promise<T>): Promise<T> =>
        Promise.resolve().then(body),
      // compat: inside a test, Playwright's test.info() is that test's.
      info: (): TestInfo =>
        runningTest.getStore()?.info ?? makeInfo(state.current.titles),
      slow: slowHere,
      setTimeout: setTimeoutHere,
      extend: <T extends object>(
        fixtures: FixtureDefinitions<T, F>,
      ): TestType<F & T> =>
        build<F & T>([...definitions, ...toDefinitions(fixtures)]),
    });
  }

  return build<Fixtures>([]);
}

function widen<F>(body: TestBody<F>): TestBody<Fixtures> {
  return (fixtures, info) => body(asFixtures<F>(fixtures), info);
}

function widenDetails<F>(
  value: TestDetails | TestBody<F>,
): TestDetails | TestBody<Fixtures> {
  return typeof value === "function" ? widen(value) : value;
}

/** A fresh context and page per test, as `@playwright/test` gives. */
export function freshMode(): Mode {
  // Each attempt's context, by its page, because teardown gets only
  // the page and parallel tests hold several contexts at once.
  const contexts = new Map<Page, BrowserContext>();
  return {
    async setup(use, session) {
      const context = new BrowserContext(session, use);
      if (use.permissions) await context.grantPermissions(use.permissions);
      const page = await context.newPage();
      contexts.set(page, context);
      return { page, context };
    },
    async teardown(page) {
      const context = contexts.get(page);
      contexts.delete(page);
      await context?.close();
    },
    async dispose() {
      const held = [...contexts.values()];
      contexts.clear();
      await mapLimit(held, CONTEXTS_AT_ONCE, (context) => context.close());
    },
  };
}
