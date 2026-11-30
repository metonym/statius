// Playwright's `expect`: assertions on locators and pages retry until they
// pass or time out; any other value goes to bun:test's matchers. `soft`
// collects a failure and lets the test go on; `poll` and `toPass` retry
// a function.

import {
  type AsymmetricMatchersBuiltin,
  expect as bunExpect,
  type MatchersBuiltin,
} from "bun:test";

import { nowMs } from "./env.ts";
import { isRecord, text } from "./json.ts";
import { Locator, Page } from "./page.ts";
import { errorText, poll } from "./poll.ts";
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

/**
 * What `expect(value)` offers: locator or page assertions for a locator
 * or a page, bun's matchers otherwise, and every kind for `any`, as
 * Playwright's types do.
 */
export type Assertions<T> = 0 extends 1 & T
  ? LocatorAssertions & PageAssertions & ValueAssertions<T>
  : [T] extends [Locator]
    ? LocatorAssertions
    : [T] extends [Page]
      ? PageAssertions
      : ValueAssertions<T>;

type ExpectFunction = <T>(value: T, message?: MessageArg) => Assertions<T>;

export interface Expect extends ExpectFunction {
  readonly soft: ExpectFunction;
  poll<T>(
    fn: () => T | Promise<T>,
    options?:
      | string
      | (TimeoutOption & {
          readonly intervals?: readonly number[];
          readonly message?: string;
        }),
  ): PollAssertions<T>;
  configure(options: TimeoutOption & { readonly soft?: boolean }): Expect;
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
        const reply = await target.pageRef.engine<unknown>(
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
        if (error !== undefined) throw new Error(error);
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
    (name: string, read: () => Promise<string>) =>
    async (expected: Pattern, options: TimeoutOption = {}): Promise<void> => {
      let actual = "";
      const matches = (value: string): boolean =>
        typeof expected === "string"
          ? value === expected || value === URL.parse(expected, value)?.href
          : expected.test(value);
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
    toHaveURL: matcher("toHaveURL", () => Promise.resolve(page.url())),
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

function toMessage(message: MessageArg | undefined): string | undefined {
  return typeof message === "string" ? message : message?.message;
}

function createExpectFunction(
  soft: boolean,
  timeoutMs: number | undefined,
): ExpectFunction {
  return <T>(value: T, message?: MessageArg): Assertions<T> => {
    const mode: Mode = { soft, timeoutMs, message: toMessage(message) };
    if (value instanceof Locator)
      return asAssertions<T>(locatorAssertions(value, mode, false));
    if (value instanceof Page)
      return asAssertions<T>(pageAssertions(value, mode, false));
    return asAssertions<T>(valueAssertions(value, mode));
  };
}

function asAssertions<T>(
  assertions: LocatorAssertions | PageAssertions | ValueAssertions<T>,
): Assertions<T> {
  // eslint-disable-next-line typescript/consistent-type-assertions -- the instanceof checks above pick the branch the conditional type names
  return assertions as Assertions<T>;
}

function pollAssertions<T>(
  fn: () => T | Promise<T>,
  timeoutMs: number,
  intervals: readonly number[],
  message: string | undefined,
  isNot: boolean,
): PollAssertions<T> {
  const target = bunExpect(undefined);
  return new Proxy(fromMatchers<T>(target), {
    get(_, key) {
      if (key === "not")
        return pollAssertions(fn, timeoutMs, intervals, message, !isNot);
      return async (...args: unknown[]): Promise<void> => {
        const deadline = nowMs() + timeoutMs;
        let last: unknown;
        for (let i = 0; ; i++) {
          try {
            const matchers = bunExpect(await fn(), message);
            const chosen: unknown = isNot ? matchers.not : matchers;
            const matcher: unknown =
              typeof chosen === "object" && chosen !== null
                ? Reflect.get(chosen, key)
                : undefined;
            if (typeof matcher !== "function")
              throw new Error(`expect.poll has no matcher ${String(key)}`);
            Reflect.apply(matcher, chosen, args);
            return;
          } catch (error) {
            last = error;
          }
          if (nowMs() >= deadline) throw last;
          await Bun.sleep(intervals[Math.min(i, intervals.length - 1)] ?? 1000);
        }
      };
    },
  });
}

function fromMatchers<T>(matchers: object): PollAssertions<T> {
  // eslint-disable-next-line typescript/consistent-type-assertions -- the Proxy above replaces every matcher with one that returns a promise
  return matchers as PollAssertions<T>;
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

function createExpect(soft: boolean, timeoutMs: number | undefined): Expect {
  return Object.assign(createExpectFunction(soft, timeoutMs), {
    soft: createExpectFunction(true, timeoutMs),
    poll<T>(
      fn: () => T | Promise<T>,
      options:
        | string
        | (TimeoutOption & {
            readonly intervals?: readonly number[];
            readonly message?: string;
          }) = {},
    ): PollAssertions<T> {
      const opts = typeof options === "string" ? { message: options } : options;
      return pollAssertions(
        fn,
        opts.timeout ?? timeoutMs ?? DEFAULT_TIMEOUT_MS,
        opts.intervals ?? BACKOFF_MS,
        opts.message,
        false,
      );
    },
    configure(options: TimeoutOption & { readonly soft?: boolean }): Expect {
      return createExpect(options.soft ?? soft, options.timeout ?? timeoutMs);
    },
    ...asymmetricMatchers(),
  });
}

/**
 * Playwright's `expect`: locator and page assertions retry until they
 * pass; other values get bun:test's matchers.
 */
export const expect: Expect = createExpect(false, undefined);
