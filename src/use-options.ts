// What `test.use` accepts: an option statius doesn't have throws by name,
// or a ported test passes without the setup it asked for.

import type { ContextOptions } from "./context.ts";
import { StatiusError } from "./errors.ts";
import type { Motion, Timing } from "./page.ts";

/** What `test.use` sets: context options, and option fixtures by name. */
export type UseOptions = ContextOptions & RunnerOptions & OptionFixtures;

interface OptionFixtures {
  readonly [option: string]: unknown;
}

interface RunnerOptions {
  readonly permissions?: readonly string[];
  /** Context options too; one set directly wins, as in Playwright. */
  readonly contextOptions?: ContextOptions;
  /**
   * statius: "fast" plays animations and transitions at 100x, for a file
   * that doesn't measure them; "real" by default.
   */
  readonly motion?: Motion;
  /**
   * statius: pins a timing variant for every run of the test:
   * "no-transitions", or `{ instant: "<signature>" }` for one element's.
   */
  readonly timing?: Timing;
  /**
   * statius: in `hostMode`, the test loads the host page anew instead of
   * remounting on the file's page, so module state and globals an
   * earlier test changed don't reach it, and the page it changed isn't
   * reused after it. Other modes give every test a fresh page already.
   */
  readonly freshPage?: boolean;
}

// Records, so an option added to a type fails to compile until it's here.
const CONTEXT_OPTIONS: Record<keyof ContextOptions, true> = {
  baseURL: true,
  bypassCSP: true,
  colorScheme: true,
  contrast: true,
  deviceScaleFactor: true,
  extraHTTPHeaders: true,
  forcedColors: true,
  geolocation: true,
  hasTouch: true,
  httpCredentials: true,
  ignoreHTTPSErrors: true,
  isMobile: true,
  javaScriptEnabled: true,
  keepable: true,
  launchOptions: true,
  locale: true,
  media: true,
  reducedMotion: true,
  storageState: true,
  testIdAttribute: true,
  timezoneId: true,
  userAgent: true,
  viewport: true,
};
const RUNNER_OPTIONS: Record<keyof RunnerOptions, true> = {
  contextOptions: true,
  freshPage: true,
  motion: true,
  permissions: true,
  timing: true,
};
const LAUNCH_OPTIONS: Record<
  keyof NonNullable<ContextOptions["launchOptions"]>,
  true
> = { ignoreDefaultArgs: true };

// These change what a run records or shows, never what a test checks.
const IGNORED = new Set(["headless", "screenshot", "trace", "video"]);

/** A fixture `extend` declared, as far as `test.use` cares. */
interface Declared {
  readonly name: string;
  readonly options: { readonly option?: boolean };
}

// Throws on an option that would do nothing, and returns the ones that
// are safe to ignore.
export function checkUseOptions(
  options: UseOptions,
  declared: readonly Declared[],
): string[] {
  const ignored: string[] = [];
  const check = (
    given: object | undefined,
    path: string,
    isKnown: (name: string) => boolean,
  ): void => {
    for (const [name, value] of Object.entries(given ?? {})) {
      if (value === undefined || isKnown(name)) continue;
      if (IGNORED.has(name)) {
        ignored.push(path + name);
        continue;
      }
      throw new StatiusError(
        "ST_INVALID_ARGUMENT",
        declared.some((fixture) => fixture.name === name)
          ? `test.use: ${JSON.stringify(path + name)} is a fixture, not an option; override it with test.extend`
          : `test.use: statius has no option ${JSON.stringify(path + name)}, and no option fixture has that name`,
      );
    }
  };
  const isOption = (name: string): boolean =>
    declared.findLast((fixture) => fixture.name === name)?.options.option ===
    true;
  check(
    options,
    "",
    (name) =>
      isOption(name) ||
      Object.hasOwn(CONTEXT_OPTIONS, name) ||
      Object.hasOwn(RUNNER_OPTIONS, name),
  );
  check(options.contextOptions, "contextOptions.", (name) =>
    Object.hasOwn(CONTEXT_OPTIONS, name),
  );
  for (const [path, from] of [
    ["", options],
    ["contextOptions.", options.contextOptions],
  ] as const)
    check(from?.launchOptions, `${path}launchOptions.`, (name) =>
      Object.hasOwn(LAUNCH_OPTIONS, name),
    );
  return ignored;
}

// compat: `contextOptions` goes under the options set directly, whichever
// scope set each.
export function mergeUseOptions(uses: readonly UseOptions[]): UseOptions {
  const merged = uses.reduce((all, use) => ({ ...all, ...use }), {});
  return { ...merged.contextOptions, ...merged };
}
