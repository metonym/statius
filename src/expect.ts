// Playwright's `expect`: assertions on locators and pages retry until they
// pass or time out; any other value, and a locator or page under a name
// they have no assertion for, goes to bun:test's matchers. `soft`
// collects a failure and lets the test go on; `poll` and `toPass` retry
// a function. `extend` adds matchers, run by bun:test's own `extend`.

import {
  type AsymmetricMatchersBuiltin,
  type CustomMatcher as BunMatcher,
  expect as bunExpect,
  type MatchersBuiltin,
} from "bun:test";

import { nowMs } from "./env.ts";
import { inPageError, StatiusError } from "./errors.ts";
import { isRecord, text } from "./json.ts";
import { Locator, Page } from "./page.ts";
import { errorText, poll } from "./poll.ts";
import { matchesPattern } from "./route.ts";
import { addSoftError } from "./soft-errors.ts";

const DEFAULT_TIMEOUT_MS = 5_000;
const BACKOFF_MS: readonly number[] = [100, 250, 500, 1000];

type Pattern = string | RegExp;

interface TimeoutOption {
  readonly timeout?: number;
}

export interface LocatorAssertions {
  readonly not: LocatorAssertions;
  toBeAttached(
    options?: TimeoutOption & { readonly attached?: boolean },
  ): Promise<void>;
  toBeChecked(
    options?: TimeoutOption & {
      readonly checked?: boolean;
      readonly indeterminate?: boolean;
    },
  ): Promise<void>;
  toBeDisabled(options?: TimeoutOption): Promise<void>;
  toBeEditable(
    options?: TimeoutOption & { readonly editable?: boolean },
  ): Promise<void>;
  toBeEmpty(options?: TimeoutOption): Promise<void>;
  toBeEnabled(
    options?: TimeoutOption & { readonly enabled?: boolean },
  ): Promise<void>;
  toBeFocused(options?: TimeoutOption): Promise<void>;
  toBeHidden(options?: TimeoutOption): Promise<void>;
  toBeInViewport(
    options?: TimeoutOption & { readonly ratio?: number },
  ): Promise<void>;
  toBeVisible(
    options?: TimeoutOption & { readonly visible?: boolean },
  ): Promise<void>;
  toContainClass(expected: string, options?: TimeoutOption): Promise<void>;
  toContainText(
    expected: Pattern | readonly Pattern[],
    options?: TimeoutOption & {
      readonly ignoreCase?: boolean;
      readonly useInnerText?: boolean;
    },
  ): Promise<void>;
  toHaveAccessibleDescription(
    expected: Pattern,
    options?: TimeoutOption,
  ): Promise<void>;
  toHaveAccessibleErrorMessage(
    expected: Pattern,
    options?: TimeoutOption,
  ): Promise<void>;
  toHaveAccessibleName(
    expected: Pattern,
    options?: TimeoutOption,
  ): Promise<void>;
  toHaveAttribute(
    name: string,
    value?: Pattern | (TimeoutOption & { readonly ignoreCase?: boolean }),
    options?: TimeoutOption & { readonly ignoreCase?: boolean },
  ): Promise<void>;
  toHaveClass(
    expected: Pattern | readonly Pattern[],
    options?: TimeoutOption,
  ): Promise<void>;
  toHaveCount(expected: number, options?: TimeoutOption): Promise<void>;
  toHaveCSS(
    name: string,
    value: Pattern,
    options?: TimeoutOption,
  ): Promise<void>;
  toHaveId(expected: Pattern, options?: TimeoutOption): Promise<void>;
  toHaveJSProperty(
    name: string,
    value: unknown,
    options?: TimeoutOption,
  ): Promise<void>;
  toHaveRole(expected: string, options?: TimeoutOption): Promise<void>;
  toHaveText(
    expected: Pattern | readonly Pattern[],
    options?: TimeoutOption & {
      readonly ignoreCase?: boolean;
      readonly useInnerText?: boolean;
    },
  ): Promise<void>;
  toHaveValue(expected: Pattern, options?: TimeoutOption): Promise<void>;
  toHaveValues(
    expected: readonly Pattern[],
    options?: TimeoutOption,
  ): Promise<void>;
  toMatchAriaSnapshot(expected: string, options?: TimeoutOption): Promise<void>;
}

export interface PageAssertions {
  readonly not: PageAssertions;
  toHaveURL(expected: Pattern, options?: TimeoutOption): Promise<void>;
  toHaveTitle(expected: Pattern, options?: TimeoutOption): Promise<void>;
}

export type ValueAssertions<T> = MatchersBuiltin<T> & {
  /** Retries the function under test until it stops throwing. */
  toPass(
    options?: TimeoutOption & { readonly intervals?: readonly number[] },
  ): Promise<void>;
};

export type PollAssertions<T> = MatchersBuiltin<T, Promise<void>> & {
  readonly not: MatchersBuiltin<T, Promise<void>>;
};

type MessageArg = string | { readonly message?: string };

// bun:test doesn't export the type of a matcher's `this`.
type BunMatcherContext = ThisParameterType<BunMatcher<unknown, unknown[]>>;

/** What `this` holds in a matcher given to `expect.extend`. */
export interface ExpectMatcherState {
  readonly isNot: boolean;
  readonly promise: string;
  readonly utils: BunMatcherContext["utils"];
  /** The timeout of the `expect` that called the matcher. */
  readonly timeout: number;
}

/** What a matcher given to `expect.extend` returns. */
export interface MatcherReturnType {
  readonly pass: boolean;
  readonly message: () => string;
  readonly name?: string;
  readonly expected?: unknown;
  readonly actual?: unknown;
  readonly log?: readonly string[];
}

/** A matcher for `expect.extend`, called with the value under test. */
export type ExpectMatcher = (
  this: ExpectMatcherState,
  // eslint-disable-next-line typescript/no-explicit-any -- Playwright types the received value and arguments as any, so a matcher may narrow them
  received: any,
  // eslint-disable-next-line typescript/no-explicit-any -- see above
  ...args: any[]
) => MatcherReturnType | Promise<MatcherReturnType>;

/** The matchers given to `expect.extend`, by name. */
export type CustomMatchers = Readonly<Record<string, ExpectMatcher>>;

type NoMatchers = Record<never, never>;

// A custom matcher as `expect(x)` offers it: without `received`, and
// returning a promise when the matcher does, or always under `poll`.
type CustomCalls<M, Async extends boolean> = {
  readonly [K in keyof M]: M[K] extends (
    this: ExpectMatcherState,
    received: infer _,
    ...args: infer A
  ) => infer R
    ? (
        ...args: A
      ) => Async extends true
        ? Promise<void>
        : R extends Promise<unknown>
          ? Promise<void>
          : void
    : never;
};

/** The matchers `expect.extend` added, plain and negated. */
export type CustomAssertions<M, Async extends boolean = false> = CustomCalls<
  M,
  Async
> & { readonly not: CustomCalls<M, Async> };

// A locator's or page's own assertions, then bun's matchers under the
// names they leave, so `toBeEmpty` stays the locator's async one.
type OwnFirst<A, B> = Omit<A, "not"> & Omit<B, keyof A>;

/** A locator's or page's assertions, then bun's matchers, as in Playwright. */
export type WithValueAssertions<A, T> = OwnFirst<A, ValueAssertions<T>> & {
  readonly not: OwnFirst<A, MatchersBuiltin<T>>;
};

/**
 * What `expect(value)` offers: locator or page assertions for a locator
 * or a page, with bun's matchers under the other names, bun's matchers
 * otherwise, and every kind for `any`, as Playwright's types do.
 */
export type Assertions<T> = 0 extends 1 & T
  ? LocatorAssertions & PageAssertions & ValueAssertions<T>
  : [T] extends [Locator]
    ? WithValueAssertions<LocatorAssertions, T>
    : [T] extends [Page]
      ? WithValueAssertions<PageAssertions, T>
      : ValueAssertions<T>;

type ExpectFunction<M> = <T>(
  value: T,
  message?: MessageArg,
) => Assertions<T> & CustomAssertions<M>;

export interface Expect<M = NoMatchers> extends ExpectFunction<M> {
  readonly soft: ExpectFunction<M>;
  poll<T>(
    fn: () => T | Promise<T>,
    options?:
      | string
      | (TimeoutOption & {
          readonly intervals?: readonly number[];
          readonly message?: string;
        }),
  ): PollAssertions<T> & CustomAssertions<M, true>;
  configure(options: TimeoutOption & { readonly soft?: boolean }): Expect<M>;
  /**
   * Returns an `expect` with `matchers` added. Each is called with the
   * value under test, a locator or page as is, and its arguments.
   */
  extend<N extends CustomMatchers>(matchers: N): Expect<M & N>;
  readonly any: AsymmetricMatchersBuiltin["any"];
  readonly anything: AsymmetricMatchersBuiltin["anything"];
  readonly arrayContaining: AsymmetricMatchersBuiltin["arrayContaining"];
  readonly objectContaining: AsymmetricMatchersBuiltin["objectContaining"];
  readonly stringContaining: AsymmetricMatchersBuiltin["stringContaining"];
  readonly stringMatching: AsymmetricMatchersBuiltin["stringMatching"];
  readonly closeTo: AsymmetricMatchersBuiltin["closeTo"];
}

interface Mode {
  readonly soft: boolean;
  readonly timeoutMs: number | undefined;
  readonly message: string | undefined;
}

function toWire(value: unknown): unknown {
  if (value instanceof RegExp)
    return { source: value.source, flags: value.flags };
  return Array.isArray(value) ? value.map(toWire) : value;
}

const show = (value: unknown): string =>
  typeof value === "string" ? JSON.stringify(value) : Bun.inspect(value);

function fail(mode: Mode, error: Error): void {
  if (mode.soft) addSoftError(error);
  else throw error;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

// Bun frames a rejected assertion at the first frame its stack names,
// so without this a custom matcher's failure shows this file's source
// instead of the test's line. A frame of a matcher bun:test registered
// under a key of its own names no file at all.
const KEYED_FRAME =
  /\$[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12} \(/;

function fromCaller(error: Error): Error {
  const { stack } = error;
  if (stack === undefined) return error;
  const lines = stack.split("\n");
  const kept = lines.filter(
    (line) =>
      !/^\s+at /.test(line) ||
      !(line.includes(`${import.meta.path}:`) || KEYED_FRAME.test(line)),
  );
  if (kept.some((line) => /^\s+at /.test(line))) error.stack = kept.join("\n");
  return error;
}

const isObject = (value: unknown): value is object =>
  (typeof value === "object" && value !== null) || typeof value === "function";

// Each matcher is registered with bun:test under a key of its own, so two
// `extend` calls may name a matcher alike; an `expect` looks a name up in
// its own chain of `extend`s first, then in the last `extend` anywhere,
// since Playwright's plain `expect` sees every extension too. The map is
// per file, as modules are, and bun:test's own registry is global anyway.
const LATEST_KEYS = new Map<string, string>();

// compat: bun:test gives a matcher no way to learn its `expect`'s
// timeout, so it rides after the arguments, which bun:test passes on as
// given, in an object only this key reads.
const TIMEOUT = Symbol("statius.timeout");

function timeoutArg(timeoutMs: number): unknown {
  return { [TIMEOUT]: timeoutMs };
}

function timeoutOf(arg: unknown): number | undefined {
  const timeoutMs: unknown = isObject(arg)
    ? Reflect.get(arg, TIMEOUT)
    : undefined;
  return typeof timeoutMs === "number" ? timeoutMs : undefined;
}

type MatcherKeys = ReadonlyMap<string, string>;

function matcherKey(keys: MatcherKeys, name: PropertyKey): string | undefined {
  if (typeof name !== "string") return undefined;
  return keys.get(name) ?? LATEST_KEYS.get(name);
}

function register(matchers: CustomMatchers, keys: MatcherKeys): MatcherKeys {
  const next = new Map(keys);
  const wrapped: Record<string, BunMatcher<unknown, unknown[]>> = {};
  for (const [name, matcher] of Object.entries(matchers)) {
    const key = `${name}$${crypto.randomUUID()}`;
    const run: BunMatcher<unknown, unknown[]> = function (received, ...args) {
      const timeoutMs = timeoutOf(args.at(-1));
      const state: ExpectMatcherState = {
        isNot: this.isNot,
        promise: this.promise,
        utils: this.utils,
        timeout: timeoutMs ?? DEFAULT_TIMEOUT_MS,
      };
      return matcher.call(
        state,
        received,
        ...(timeoutMs === undefined ? args : args.slice(0, -1)),
      );
    };
    // bun:test names the matcher in an invalid-return error by the
    // function's `displayName`, else its source name, never `name` as set
    // at run time.
    Object.defineProperty(run, "displayName", { value: name });
    wrapped[key] = run;
    next.set(name, key);
    LATEST_KEYS.set(name, key);
  }
  bunExpect.extend(wrapped);
  return next;
}

type Modifier = "not" | "resolves" | "rejects";

// Through bun:test, since it already awaits `resolves` and `rejects`,
// flips `not` and reports the matcher's own message.
function runCustom(
  received: unknown,
  mode: Mode,
  path: readonly Modifier[],
  key: string,
  args: readonly unknown[],
): unknown {
  let chain: unknown = bunExpect(received, mode.message);
  for (const step of path)
    chain = isObject(chain) ? Reflect.get(chain, step) : undefined;
  const matcher: unknown = isObject(chain)
    ? Reflect.get(chain, key)
    : undefined;
  if (typeof matcher !== "function")
    throw new StatiusError(
      "ST_INVALID_ARGUMENT",
      `expect has no matcher ${key}`,
    );
  const call = timeoutArg(mode.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const result: unknown = Reflect.apply(matcher, chain, [...args, call]);
    return result instanceof Promise
      ? result.catch((error: unknown) => fail(mode, fromCaller(asError(error))))
      : result;
  } catch (error) {
    fail(mode, asError(error));
    return undefined;
  }
}

// A proxy, since a locator's and a page's assertions aren't bun:test's
// and Playwright hands custom matchers a locator or page all the same.
function withCustom<A extends object>(
  assertions: A,
  received: unknown,
  mode: Mode,
  keys: MatcherKeys,
  path: readonly Modifier[],
): A {
  return new Proxy(assertions, {
    get(target, name) {
      // compat: read with the target as receiver, since Bun's `not`
      // getter rejects a Proxy.
      const property: unknown = Reflect.get(target, name);
      if (name === "not" || name === "resolves" || name === "rejects")
        return isObject(property)
          ? withCustom(property, received, mode, keys, [...path, name])
          : property;
      const key = matcherKey(keys, name);
      if (key !== undefined)
        return (...args: unknown[]): unknown =>
          runCustom(received, mode, path, key, args);
      if (typeof property !== "function") return property;
      return (...args: unknown[]): unknown =>
        Reflect.apply(property, target, args);
    },
  });
}

function optionsOf(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) && !(value instanceof RegExp) ? value : {};
}

async function runLocatorMatcher(
  target: Locator,
  mode: Mode,
  isNot: boolean,
  name: string,
  expected: unknown,
  options: Readonly<Record<string, unknown>>,
  shown: readonly unknown[],
): Promise<void> {
  const optionTimeout = options.timeout;
  const timeoutMs =
    (typeof optionTimeout === "number" ? optionTimeout : undefined) ??
    mode.timeoutMs ??
    DEFAULT_TIMEOUT_MS;
  let last: { readonly actual: unknown } | undefined;
  try {
    // The page waits frame by frame; Bun only retries when the wait itself
    // fails, as when a navigation replaces the document.
    const deadline = nowMs() + timeoutMs;
    await poll(
      async () => {
        const reply = await target.frameRef.engine<unknown>(
          "assertUntil",
          target.steps,
          target.description,
          name,
          toWire(expected),
          options,
          isNot,
          target.pageRef.inPageWaitMs(deadline - nowMs()),
        );
        const error = text(reply, "error");
        if (error !== undefined) throw inPageError(error);
        last = { actual: isRecord(reply) ? reply.actual : undefined };
        return isRecord(reply) && reply.pass !== isNot;
      },
      timeoutMs,
      name,
    );
  } catch (error) {
    const reason = errorText(error);
    fail(
      mode,
      new Error(
        `${mode.message ? `${mode.message}\n\n` : ""}expect(${target.description}).${isNot ? "not." : ""}${name}(${shown.map(show).join(", ")}) failed\n\n` +
          `Expected: ${isNot ? "not " : ""}${show(shown.at(-1) ?? true)}\n` +
          `Received: ${last ? show(last.actual) : "<no read>"}\n` +
          `Timeout: ${timeoutMs}ms${reason.includes("timed out") ? "" : `\n${reason}`}`,
      ),
    );
  }
}

function locatorAssertions(
  target: Locator,
  mode: Mode,
  isNot: boolean,
): LocatorAssertions {
  const expecting =
    (name: string) =>
    (expected: unknown, options?: unknown): Promise<void> =>
      runLocatorMatcher(
        target,
        mode,
        isNot,
        name,
        expected,
        optionsOf(options),
        [expected],
      );
  const state =
    (name: string) =>
    (options?: unknown): Promise<void> =>
      runLocatorMatcher(
        target,
        mode,
        isNot,
        name,
        undefined,
        optionsOf(options),
        [],
      );
  const named =
    (name: string) =>
    (property: string, value: unknown, options?: unknown): Promise<void> =>
      runLocatorMatcher(
        target,
        mode,
        isNot,
        name,
        value,
        { ...optionsOf(options), name: property },
        [property, value],
      );
  return {
    get not() {
      return locatorAssertions(target, mode, !isNot);
    },
    toBeAttached: state("toBeAttached"),
    toBeChecked: state("toBeChecked"),
    toBeDisabled: state("toBeDisabled"),
    toBeEditable: state("toBeEditable"),
    toBeEmpty: state("toBeEmpty"),
    toBeEnabled: state("toBeEnabled"),
    toBeFocused: state("toBeFocused"),
    toBeHidden: state("toBeHidden"),
    toBeInViewport: state("toBeInViewport"),
    toBeVisible: state("toBeVisible"),
    toContainClass: expecting("toContainClass"),
    toContainText: expecting("toContainText"),
    toHaveAccessibleDescription: expecting("toHaveAccessibleDescription"),
    toHaveAccessibleErrorMessage: expecting("toHaveAccessibleErrorMessage"),
    toHaveAccessibleName: expecting("toHaveAccessibleName"),
    toHaveAttribute(name, value, options) {
      // `toHaveAttribute(name, options)` checks only that it exists.
      const valueIsOptions = isRecord(value) && !(value instanceof RegExp);
      return runLocatorMatcher(
        target,
        mode,
        isNot,
        "toHaveAttribute",
        valueIsOptions ? undefined : value,
        { ...optionsOf(valueIsOptions ? value : options), name },
        valueIsOptions || value === undefined ? [name] : [name, value],
      );
    },
    toHaveClass: expecting("toHaveClass"),
    toHaveCount: expecting("toHaveCount"),
    toHaveCSS: named("toHaveCSS"),
    toHaveId: expecting("toHaveId"),
    toHaveJSProperty: named("toHaveJSProperty"),
    toHaveRole: expecting("toHaveRole"),
    toHaveText: expecting("toHaveText"),
    toHaveValue: expecting("toHaveValue"),
    toHaveValues: expecting("toHaveValues"),
    toMatchAriaSnapshot: expecting("toMatchAriaSnapshot"),
  };
}

function pageAssertions(
  page: Page,
  mode: Mode,
  isNot: boolean,
): PageAssertions {
  const matcher =
    (
      name: string,
      read: () => Promise<string>,
      resolve = (value: string) => value,
    ) =>
    async (expected: Pattern, options: TimeoutOption = {}): Promise<void> => {
      let actual = "";
      const matches = (value: string): boolean =>
        typeof expected === "string"
          ? value === resolve(expected)
          : matchesPattern(value, expected);
      try {
        await poll(
          async () => {
            actual = await read();
            return matches(actual) !== isNot;
          },
          options.timeout ?? mode.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          name,
        );
      } catch {
        fail(
          mode,
          new Error(
            `${mode.message ? `${mode.message}\n\n` : ""}expect(page).${isNot ? "not." : ""}${name}(${show(expected)}) failed\nReceived: ${show(actual)}`,
          ),
        );
      }
    };
  return {
    get not() {
      return pageAssertions(page, mode, !isNot);
    },
    toHaveURL: matcher(
      "toHaveURL",
      () => Promise.resolve(page.url()),
      (url) => page.resolveUrl(url),
    ),
    toHaveTitle: matcher("toHaveTitle", () => page.title()),
  };
}

async function retryUntilPass(
  fn: () => unknown,
  mode: Mode,
  options: TimeoutOption & { readonly intervals?: readonly number[] },
): Promise<void> {
  const deadline =
    nowMs() + (options.timeout ?? mode.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const intervals = options.intervals ?? BACKOFF_MS;
  let last: unknown;
  for (let i = 0; ; i++) {
    try {
      await fn();
      return;
    } catch (error) {
      last = error;
    }
    if (nowMs() >= deadline) break;
    await Bun.sleep(intervals[Math.min(i, intervals.length - 1)] ?? 1000);
  }
  fail(
    mode,
    new Error(
      `${mode.message ? `${mode.message}\n\n` : ""}toPass() timed out\n${errorText(last)}`,
    ),
  );
}

function valueAssertions<T>(value: T, mode: Mode): ValueAssertions<T> {
  const matchers = bunExpect(value, mode.message);
  const toPass = (
    options: TimeoutOption & { readonly intervals?: readonly number[] } = {},
  ): Promise<void> =>
    typeof value === "function"
      ? retryUntilPass(() => Reflect.apply(value, undefined, []), mode, options)
      : Promise.reject(new Error("toPass needs a function"));
  const assertions = Object.assign(matchers, { toPass });
  if (!mode.soft) return assertions;
  const soften = <M extends object>(target: M): M =>
    new Proxy(target, {
      get(object, key) {
        // compat: read with the target as receiver, since Bun's matcher
        // getters (`not`) reject a Proxy.
        const property: unknown = Reflect.get(object, key);
        if (key === "not" || key === "resolves" || key === "rejects")
          return typeof property === "object" && property !== null
            ? soften(property)
            : property;
        if (typeof property !== "function") return property;
        return (...args: unknown[]): unknown => {
          try {
            const result: unknown = Reflect.apply(property, object, args);
            return result instanceof Promise
              ? result.catch((error: unknown) =>
                  addSoftError(
                    error instanceof Error ? error : new Error(String(error)),
                  ),
                )
              : result;
          } catch (error) {
            addSoftError(
              error instanceof Error ? error : new Error(String(error)),
            );
            return undefined;
          }
        };
      },
    });
  return soften(assertions);
}

// compat: Playwright's `expect` on a locator or page has the generic
// matchers too (`toBe`, `toBeTruthy`, `toBeInstanceOf`), so a name the
// locator or page has no assertion for goes to bun:test's.
function withValues<A extends object>(own: A, values: object): A {
  return new Proxy(own, {
    get(target, name) {
      if (name === "not") {
        const ownNot: unknown = Reflect.get(target, name);
        const valuesNot: unknown = Reflect.get(values, name);
        return isObject(ownNot) && isObject(valuesNot)
          ? withValues(ownNot, valuesNot)
          : ownNot;
      }
      if (Reflect.has(target, name)) return Reflect.get(target, name);
      // compat: read with `values` as receiver, since Bun's matcher
      // getters (`resolves`) reject a Proxy.
      const property: unknown = Reflect.get(values, name);
      if (typeof property !== "function") return property;
      return (...args: unknown[]): unknown =>
        Reflect.apply(property, values, args);
    },
    has(target, name) {
      return Reflect.has(target, name) || Reflect.has(values, name);
    },
  });
}

function toMessage(message: MessageArg | undefined): string | undefined {
  return typeof message === "string" ? message : message?.message;
}

function createExpectFunction<M>(
  soft: boolean,
  timeoutMs: number | undefined,
  keys: MatcherKeys,
): ExpectFunction<M> {
  return <T>(value: T, message?: MessageArg) => {
    const mode: Mode = { soft, timeoutMs, message: toMessage(message) };
    const assertions =
      value instanceof Locator
        ? withValues(
            locatorAssertions(value, mode, false),
            valueAssertions(value, mode),
          )
        : value instanceof Page
          ? withValues(
              pageAssertions(value, mode, false),
              valueAssertions(value, mode),
            )
          : valueAssertions(value, mode);
    return asAssertions<T, M>(
      keys.size === 0 && LATEST_KEYS.size === 0
        ? assertions
        : withCustom(assertions, value, mode, keys, []),
    );
  };
}

function asAssertions<T, M>(
  assertions: LocatorAssertions | PageAssertions | ValueAssertions<T>,
): Assertions<T> & CustomAssertions<M> {
  // eslint-disable-next-line typescript/consistent-type-assertions -- the instanceof checks above pick the branch the conditional type names, and withCustom answers each name in M
  return assertions as Assertions<T> & CustomAssertions<M>;
}

function pollAssertions<T, M>(
  fn: () => T | Promise<T>,
  timeoutMs: number,
  intervals: readonly number[],
  message: string | undefined,
  isNot: boolean,
  soft: boolean,
  keys: MatcherKeys,
): PollAssertions<T> & CustomAssertions<M, true> {
  const target = bunExpect(undefined);
  return new Proxy(fromMatchers<T, M>(target), {
    get(_, key) {
      if (key === "not")
        return pollAssertions(
          fn,
          timeoutMs,
          intervals,
          message,
          !isNot,
          soft,
          keys,
        );
      const name = matcherKey(keys, key) ?? key;
      return async (...args: unknown[]): Promise<void> => {
        const deadline = nowMs() + timeoutMs;
        let last: unknown;
        for (let i = 0; ; i++) {
          try {
            const matchers = bunExpect(await fn(), message);
            const chosen: unknown = isNot ? matchers.not : matchers;
            const matcher: unknown =
              typeof chosen === "object" && chosen !== null
                ? Reflect.get(chosen, name)
                : undefined;
            if (typeof matcher !== "function")
              throw new StatiusError(
                "ST_INVALID_ARGUMENT",
                `expect.poll has no matcher ${String(key)}`,
              );
            // A custom matcher may be async.
            await Reflect.apply(
              matcher,
              chosen,
              name === key ? args : [...args, timeoutArg(timeoutMs)],
            );
            return;
          } catch (error) {
            last = error;
          }
          if (nowMs() >= deadline) {
            if (!soft) throw last;
            addSoftError(
              last instanceof Error ? last : new Error(errorText(last)),
            );
            return;
          }
          await Bun.sleep(intervals[Math.min(i, intervals.length - 1)] ?? 1000);
        }
      };
    },
  });
}

function fromMatchers<T, M>(
  matchers: object,
): PollAssertions<T> & CustomAssertions<M, true> {
  // eslint-disable-next-line typescript/consistent-type-assertions -- the Proxy above replaces every matcher with one that returns a promise, custom ones included
  return matchers as PollAssertions<T> & CustomAssertions<M, true>;
}

type AsymmetricMatchers = Pick<
  AsymmetricMatchersBuiltin,
  | "any"
  | "anything"
  | "arrayContaining"
  | "objectContaining"
  | "stringContaining"
  | "stringMatching"
  | "closeTo"
>;

// compat: Playwright's expect has bun:test's asymmetric matchers too.
function asymmetricMatchers(): AsymmetricMatchers {
  // bun-types declares these as methods, but Bun's are static and work
  // unbound (checked with a test destructuring all seven).
  // eslint-disable-next-line typescript/unbound-method -- static, see above
  const { any, anything, arrayContaining, objectContaining } = bunExpect;
  // eslint-disable-next-line typescript/unbound-method -- static, see above
  const { stringContaining, stringMatching, closeTo } = bunExpect;
  return {
    any,
    anything,
    arrayContaining,
    objectContaining,
    stringContaining,
    stringMatching,
    closeTo,
  };
}

function createExpect<M>(
  soft: boolean,
  timeoutMs: number | undefined,
  keys: MatcherKeys,
): Expect<M> {
  return Object.assign(createExpectFunction<M>(soft, timeoutMs, keys), {
    soft: createExpectFunction<M>(true, timeoutMs, keys),
    poll<T>(
      fn: () => T | Promise<T>,
      options:
        | string
        | (TimeoutOption & {
            readonly intervals?: readonly number[];
            readonly message?: string;
          }) = {},
    ): PollAssertions<T> & CustomAssertions<M, true> {
      const opts = typeof options === "string" ? { message: options } : options;
      return pollAssertions<T, M>(
        fn,
        opts.timeout ?? timeoutMs ?? DEFAULT_TIMEOUT_MS,
        opts.intervals ?? BACKOFF_MS,
        opts.message,
        false,
        soft,
        keys,
      );
    },
    configure(options: TimeoutOption & { readonly soft?: boolean }): Expect<M> {
      return createExpect<M>(
        options.soft ?? soft,
        options.timeout ?? timeoutMs,
        keys,
      );
    },
    extend<N extends CustomMatchers>(matchers: N): Expect<M & N> {
      return createExpect<M & N>(soft, timeoutMs, register(matchers, keys));
    },
    ...asymmetricMatchers(),
  });
}

/**
 * Playwright's `expect`: locator and page assertions retry until they
 * pass; other values get bun:test's matchers.
 */
export const expect: Expect = createExpect(false, undefined, new Map());
