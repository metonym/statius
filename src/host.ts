// Host-page mode: a pool of host pages per file, each mounting a
// fixture in place, where `goto` of a fixture remounts instead of
// loading a page. Parallel tests lease different pages; sequential
// tests reuse the last released, so one at a time they behave as
// the one page did. On Chromium a worker keeps its loaded host
// pages for its next file, so a file starts warm.

import { mapLimit } from "./bounded.ts";
import { BrowserContext, type Session } from "./context.ts";
import { processEnv } from "./env.ts";
import { StatiusError } from "./errors.ts";
import { CLEAR_HANDLES } from "./handle.ts";
import { DEFAULT_VIEWPORT, type NavigateOptions, type Page } from "./page.ts";
import type { Mode, UseOptions } from "./runner.ts";

// Calls made on a context's open pages at once: a test opens a few, so
// every page, closing ones too, still gets its call at once.
const PAGES_AT_ONCE = 64;

function envWorkers(): number {
  const n = Number(processEnv().STATIUS_WORKERS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
}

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
  /**
   * Host pages kept warm for a file's tests at once, each in its own
   * context. Default: the run's worker count (`--workers`), so pages
   * in flight never outnumber the workers the run budgeted for.
   */
  readonly pages?: number;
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
 * A mode for `createTest` that runs a file's tests on a pool of host
 * pages. Between tests a page unmounts the fixture, lets exit
 * animations end, releases keys, and resets the viewport, media,
 * timing and permissions. A test with `freshPage` loads the host
 * page anew instead.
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
  interface Slot {
    context: BrowserContext | undefined;
    page: Page | undefined;
    onHost: boolean;
    mounted: Required<HostFixture> | null;
    // This test loads the host page anew instead of remounting.
    fresh: boolean;
  }
  const poolSize = Math.max(1, Math.floor(options.pages ?? envWorkers()));
  const slots: Slot[] = [];
  const idle: Slot[] = [];
  const waiters: {
    resolve: (slot: Slot) => void;
    reject: (error: Error) => void;
  }[] = [];

  function slotOf(page: Page): Slot | undefined {
    return slots.find((slot) => slot.page === page);
  }

  function acquire(): Promise<Slot> {
    const free = idle.pop();
    if (free) return Promise.resolve(free);
    if (slots.length < poolSize) {
      const slot: Slot = {
        context: undefined,
        page: undefined,
        onHost: false,
        mounted: null,
        fresh: false,
      };
      slots.push(slot);
      return Promise.resolve(slot);
    }
    return new Promise<Slot>((resolve, reject) => {
      waiters.push({ resolve, reject });
    });
  }

  function release(slot: Slot): void {
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(slot);
    else idle.push(slot);
  }

  async function open(
    slot: Slot,
    use: UseOptions,
    session: Session,
  ): Promise<Page> {
    slot.context = new BrowserContext(session, {
      ...(use.launchOptions ? { launchOptions: use.launchOptions } : {}),
      keepable: true,
    });
    const kept = await slot.context.takeKept(
      new URL(options.page, session.baseUrl || undefined).href,
    );
    const p = kept ?? (await slot.context.newPage());
    slot.page = p;
    slot.onHost = kept !== null && isHost(p.url());
    if (kept && !slot.onHost) await p.navigate("about:blank");
    // Storage is the context's, so an earlier file's would carry over.
    if (slot.onHost)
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
      if (!slot.onHost || !slot.mounted) return reload(reloadOptions);
      await remount(slot.mounted, true);
      return null;
    };
    p.goto = async (url: string, gotoOptions?: NavigateOptions) => {
      const fixture = options.fixture(url);
      if (!fixture) {
        slot.onHost = false;
        slot.mounted = null;
        return p.navigate(url, gotoOptions);
      }
      await enterSlot(slot);
      slot.mounted = { name: fixture.name, search: fixture.search ?? "" };
      await remount(slot.mounted, false);
      await settleMount(p);
      return null;
    };
    return p;
  }

  async function enterSlot(slot: Slot): Promise<void> {
    const p = slot.page;
    if (!p) return;
    if (!slot.onHost) {
      await p.navigate(options.page);
      await p.waitForFunction("window.__host !== undefined");
      slot.onHost = true;
    }
    slot.mounted = null;
  }

  async function enter(p: Page): Promise<void> {
    const slot = slotOf(p);
    if (!slot)
      throw new StatiusError(
        "ST_CLOSED",
        "hostMode: the page isn't held by this mode",
      );
    await enterSlot(slot);
  }

  // Leaves the host page, so the next `goto` of a fixture loads it anew.
  async function leaveHost(slot: Slot): Promise<void> {
    if (slot.onHost && slot.page) await slot.page.navigate("about:blank");
    slot.onHost = false;
    slot.mounted = null;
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
      const held = slots.splice(0);
      idle.length = 0;
      for (const waiter of waiters.splice(0))
        waiter.reject(
          new StatiusError("ST_CLOSED", "hostMode: the file's context closed"),
        );
      await mapLimit(held, PAGES_AT_ONCE, async (slot) => {
        const keep = slot.onHost && slot.page !== undefined;
        if (slot.context && slot.page && keep)
          await slot.context.keep(slot.page);
        else await slot.context?.close();
      });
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
      // connection it made past a certificate error. The rest are set as
      // the page opens.
      const kept = {
        baseURL: session.baseUrl,
        bypassCSP: false,
        deviceScaleFactor: 1,
        hasTouch: false,
        httpCredentials: undefined,
        ignoreHTTPSErrors: false,
        isMobile: false,
        javaScriptEnabled: true,
        locale: undefined,
        timezoneId: undefined,
      };
      const unshared = Object.entries(kept).find(
        ([name, value]) => use[name] !== undefined && use[name] !== value,
      )?.[0];
      if (unshared)
        throw new StatiusError(
          "ST_INVALID_ARGUMENT",
          `hostMode: ${unshared} needs a fresh context per test, since the file's tests share one context; use freshMode`,
        );
      const slot = await acquire();
      try {
        slot.page ??= await open(slot, use, session);
        const page = slot.page;
        slot.fresh = use.freshPage === true;
        if (slot.fresh) await leaveHost(slot);
        const context = slot.context;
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
        await page.emulateMedia(use);
        if (use.permissions) await context.grantPermissions(use.permissions);
        // Park the pointer where no fixture renders.
        await page.mouse.move(viewport.width - 1, viewport.height - 1);
        return { page, context };
      } catch (error) {
        release(slot);
        throw error;
      }
    },
    async teardown(p) {
      const slot = slotOf(p);
      p.removeAllListeners();
      // A page a test opened, a popup say, ends with it: only the host
      // page carries over to the next test, or the worker's next file.
      await mapLimit(
        (slot?.context?.pages() ?? []).filter((other) => other !== p),
        PAGES_AT_ONCE,
        (other) => other.close(),
      );
      // What a test set on the shared page and context ends with it.
      await p.unrouteAll();
      await slot?.context?.unrouteAll();
      // compat: Playwright gives each test a new context, so a function one
      // exposed is gone in the next, and the name free to expose again.
      await p.removeBindings();
      await slot?.context?.removeBindings();
      await p.setExtraHTTPHeaders({});
      await slot?.context?.setOffline(false);
      // The document they ran in keeps what they did.
      if (slot && (await slot.context?.clearInitScripts())) slot.fresh = true;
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
      await slot?.context?.clearPermissions();
      // The page a `freshPage` test or an init script changed isn't the
      // next test's.
      if (slot?.fresh) await leaveHost(slot);
      if (slot) {
        slot.fresh = false;
        release(slot);
      }
    },
  };
  return { mode, enter };
}
