// Host-page mode: one page per file on a host page that mounts a
// fixture in place, where `goto` of a fixture remounts instead of
// loading a page. On Chromium the worker keeps the loaded host page for
// its next file, so a file starts on a warm page.

import { mapLimit } from "./bounded.ts";
import { BrowserContext, type Session } from "./context.ts";
import { StatiusError } from "./errors.ts";
import { CLEAR_HANDLES } from "./handle.ts";
import { DEFAULT_VIEWPORT, type NavigateOptions, type Page } from "./page.ts";
import type { Mode, UseOptions } from "./runner.ts";

// Calls made on a context's open pages at once: a test opens a few, so
// every page, closing ones too, still gets its call at once.
const PAGES_AT_ONCE = 64;

/** What a host page exposes as `window.__host`. */
export interface HostPage {
  /**
   * Mounts fixture `name` with `search` as its query string, replacing
   * the last; `keep` remounts it after a `reload`.
   */
  mount(name: string, search: string, keep: boolean): Promise<void>;
  /** Unmounts the fixture. */
  clear(): void;
}

/** A fixture a `goto` URL names. */
export interface HostFixture {
  readonly name: string;
  /** Its query string, `?a=1`, or "". */
  readonly search?: string;
}

export interface HostOptions {
  /** The host page's path under the base URL, as `/host.html`. */
  readonly page: string;
  /** The fixture `goto(url)` mounts, or null to load `url` as a page. */
  fixture(url: string): HostFixture | null;
}

// Page-side calls are source strings: `window.__host` is the page's,
// and statius doesn't add it to the user's global types. A test's
// handles end with it, as its context does in Playwright.
const SETTLE = `(async () => {
  const host = window.__host;
  host?.clear();
  ${CLEAR_HANDLES}
  const finite = document.getAnimations().filter((a) => {
    const end = a.effect?.getComputedTiming().endTime;
    return typeof end === "number" && Number.isFinite(end);
  });
  await Promise.race([
    Promise.all(finite.map((a) => a.finished.catch(() => undefined))),
    new Promise((resolve) => setTimeout(resolve, 1000)),
  ]);
  return host !== undefined;
})()`;

/**
 * A mode for `createTest` that runs a file's tests on one host page.
 * Between tests it unmounts the fixture, lets exit animations end,
 * releases keys, and resets the viewport, media, timing and permissions.
 * A test with `freshPage` loads the host page anew instead.
 */
export function hostMode(options: HostOptions): Mode {
  return hostSession(options).mode;
}

// A remount doesn't wait for load, fonts included, as a navigation
// does, and a font that lands mid-test rewraps text and moves the
// layout. Then two frames, so the fixture's resize observers have
// measured it and their updates rendered, as a loaded page's have by
// its first test.
export async function settleMount(p: Page): Promise<void> {
  await p.evaluate(() =>
    document.fonts.ready.then(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => resolve());
          });
        }),
    ),
  );
}

// `enter` puts a page on the host page with nothing mounted, for a
// mount that names a component instead of a fixture URL (`ct.ts`).
export function hostSession(options: HostOptions): {
  readonly mode: Mode;
  enter(p: Page): Promise<void>;
} {
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let onHost = false;
  let mounted: Required<HostFixture> | null = null;
  // Kept from setup, since teardown leaves the page a `freshPage` test
  // changed and gets only the page.
  let fresh = false;

  async function open(use: UseOptions, session: Session): Promise<Page> {
    // `launchOptions` picks the browser, as a Playwright worker option does.
    context = new BrowserContext(session, {
      ...(use.launchOptions ? { launchOptions: use.launchOptions } : {}),
      keepable: true,
    });
    const kept = await context.takeKept(
      new URL(options.page, session.baseUrl || undefined).href,
    );
    const p = kept ?? (await context.newPage());
    onHost = kept !== null && isHost(p.url());
    if (kept && !onHost) await p.navigate("about:blank");
    // Storage is the context's, so an earlier file's would carry over.
    if (onHost)
      await p.evaluate(() => {
        localStorage.clear();
        sessionStorage.clear();
        scrollTo(0, 0);
      });
    const remount = (fixture: Required<HostFixture>, keep: boolean) =>
      p.evaluate<void>(
        `window.__host.mount(${JSON.stringify(fixture.name)}, ${JSON.stringify(fixture.search)}, ${String(keep)})`,
      );
    const reload = p.reload.bind(p);
    p.reload = async (reloadOptions) => {
      if (!onHost || !mounted) return reload(reloadOptions);
      await remount(mounted, true);
      return null;
    };
    p.goto = async (url: string, gotoOptions?: NavigateOptions) => {
      const fixture = options.fixture(url);
      if (!fixture) {
        onHost = false;
        mounted = null;
        return p.navigate(url, gotoOptions);
      }
      await enter(p);
      mounted = { name: fixture.name, search: fixture.search ?? "" };
      await remount(mounted, false);
      await settleMount(p);
      return null;
    };
    return p;
  }

  async function enter(p: Page): Promise<void> {
    if (!onHost) {
      await p.navigate(options.page);
      await p.waitForFunction("window.__host !== undefined");
      onHost = true;
    }
    mounted = null;
  }

  // Leaves the host page, so the next `goto` of a fixture loads it anew.
  async function leaveHost(p: Page): Promise<void> {
    if (onHost) await p.navigate("about:blank");
    onHost = false;
    mounted = null;
  }

  function isHost(url: string): boolean {
    try {
      return new URL(url).pathname === options.page;
    } catch {
      return false;
    }
  }

  const mode: Mode = {
    async dispose() {
      const keep = onHost && page !== undefined;
      if (context && page && keep) await context.keep(page);
      else await context?.close();
      context = undefined;
      page = undefined;
      onHost = false;
      mounted = null;
    },
    async setup(use, session) {
      // compat: the file's tests share one context, kept warm across
      // files, so there's no fresh context for a state to load into.
      if (use.storageState !== undefined)
        throw new StatiusError(
          "ST_INVALID_ARGUMENT",
          "hostMode: storageState needs a fresh context per test; use freshMode, or add the cookies with context.addCookies",
        );
      // compat: these leave state in the shared context that a test
      // can't take back: the host page loads once, under the policy it had
      // then; the browser caches a realm's credentials, and pools a
      // connection it made past a certificate error.
      const unshared = (
        ["bypassCSP", "httpCredentials", "ignoreHTTPSErrors"] as const
      ).find((name) => use[name] !== undefined && use[name] !== false);
      if (unshared)
        throw new StatiusError(
          "ST_INVALID_ARGUMENT",
          `hostMode: ${unshared} needs a fresh context per test, since the file's tests share one; use freshMode`,
        );
      page ??= await open(use, session);
      fresh = use.freshPage === true;
      if (fresh) await leaveHost(page);
      if (!context)
        throw new StatiusError(
          "ST_CLOSED",
          "hostMode: the file's context closed",
        );
      const viewport = use.viewport ?? DEFAULT_VIEWPORT;
      const current = page.viewportSize();
      if (
        current.width !== viewport.width ||
        current.height !== viewport.height
      )
        await page.setViewportSize(viewport);
      // compat: the file's tests share one context here, where Playwright
      // gives each its own, so each test sets its own extra headers.
      await context.setExtraHTTPHeaders(use.extraHTTPHeaders ?? {});
      // The same for the user agent, geolocation and test id attribute;
      // a test without one gets the default.
      await context.useOptions(use);
      // Park the pointer where no fixture renders.
      await page.mouse.move(viewport.width - 1, viewport.height - 1);
      return { page, context };
    },
    async teardown(p) {
      p.removeAllListeners();
      // A page a test opened, a popup say, ends with it: only the host
      // page carries over to the next test, or the worker's next file.
      await mapLimit(
        (context?.pages() ?? []).filter((other) => other !== p),
        PAGES_AT_ONCE,
        (other) => other.close(),
      );
      // What a test set on the shared page and context ends with it.
      await p.unrouteAll();
      await context?.unrouteAll();
      // compat: Playwright gives each test a new context, so a function one
      // exposed is gone in the next, and the name free to expose again.
      await p.removeBindings();
      await context?.removeBindings();
      await p.setExtraHTTPHeaders({});
      // Unmount, then let exit animations end: a portalled tooltip leaves
      // the page only after its fade, and the next test would find it.
      const hosted = await p.evaluate<boolean>(SETTLE);
      // The kept page keeps its document: a timing variant would carry
      // over to the next test, and its marks with it.
      await p.setTiming(null);
      // A key a test left down would stay down for the next.
      if (hosted) await p.keyboard.press("Shift");
      const size = p.viewportSize();
      if (
        size.width !== DEFAULT_VIEWPORT.width ||
        size.height !== DEFAULT_VIEWPORT.height
      )
        await p.setViewportSize(DEFAULT_VIEWPORT);
      await p.emulateMedia({
        media: null,
        colorScheme: null,
        reducedMotion: null,
        forcedColors: null,
        contrast: null,
      });
      await context?.clearPermissions();
      // The page a `freshPage` test changed isn't the next test's.
      if (fresh) await leaveHost(p);
      fresh = false;
    },
  };
  return { mode, enter };
}
