// Playwright's `BrowserContext` and `Browser` over a driver: a context's
// pages share storage and no other context's. A session holds what one
// test file shares: its browsers, one per set of launch flags, and the
// page engine's bundled source.

import { join } from "node:path";

import type { BindingCallback } from "./binding.ts";
import { mapLimit } from "./bounded.ts";
import {
  type BrowserName,
  CHROMIUM_VERSION,
  WEBKIT_VERSION,
} from "./browsers.ts";
import { type BrowserMemory, measureProcessTreeMb } from "./budget.ts";
import { connectChromium } from "./chromium.ts";
import {
  type Cookie,
  filterCookies,
  type SetCookie,
  toCookies,
} from "./cookies.ts";
import type {
  BrowserDriver,
  CDPSession,
  ContextDriver,
  Geolocation,
  HttpCredentials,
  PageDriver,
  PopupEvent,
  RouteDecision,
} from "./driver.ts";
import { processEnv } from "./env.ts";
import { StatiusError } from "./errors.ts";
import { isRecord } from "./json.ts";
import type * as PageEngineModule from "./page-engine.ts";
import {
  ACTION_TIMEOUT_MS,
  type ContextEventMap,
  DEFAULT_VIEWPORT,
  type MediaOptions,
  Page,
  type PageContext,
  type TimeoutOptions,
} from "./page.ts";
import {
  type APIRequestContext,
  createRequestContext,
  readStorageState,
  type StorageState,
  writeStorageState,
} from "./request.ts";
import {
  checkHeaders,
  matchesPattern,
  removeRoutes,
  type RouteEntry,
  routeEntry,
  type RouteHandler,
} from "./route.ts";
import { fromPage } from "./serialize.ts";
import { connectWebKit } from "./webkit.ts";

// Calls made on a context's open pages at once: a test opens a few, so
// every page, closing ones too, still gets its call at once.
const PAGES_AT_ONCE = 64;

export type { CDPSession } from "./driver.ts";

export interface ContextOptions extends MediaOptions {
  readonly baseURL?: string;
  readonly viewport?: {
    readonly width: number;
    readonly height: number;
  } | null;
  readonly hasTouch?: boolean;
  readonly isMobile?: boolean;
  readonly deviceScaleFactor?: number;
  readonly locale?: string;
  readonly timezoneId?: string;
  readonly launchOptions?: { readonly ignoreDefaultArgs?: readonly string[] };
  /** False stops the page's own scripts, for server-rendered markup. */
  readonly javaScriptEnabled?: boolean;
  /** Headers every request from the context's pages carries. */
  readonly extraHTTPHeaders?: Readonly<Record<string, string>>;
  /**
   * Cookies and local storage to start with: what `storageState()`
   * returned, or the file it saved.
   */
  readonly storageState?: StorageState | string;
  /** The user agent `navigator` and every request report. */
  readonly userAgent?: string;
  /** The position geolocation reports, once the permission is granted. */
  readonly geolocation?: GeolocationOptions;
  /** What the pages answer an HTTP authentication challenge with. */
  readonly httpCredentials?: HttpCredentials;
  /** Loads HTTPS pages whose certificate doesn't verify. */
  readonly ignoreHTTPSErrors?: boolean;
  /** Ignores the pages' Content Security Policy. */
  readonly bypassCSP?: boolean;
  /** The attribute `getByTestId` matches, `data-testid` by default. */
  readonly testIdAttribute?: string;
  /**
   * statius: the context can be kept for the worker's next file with
   * `keep`, on Chromium.
   */
  readonly keepable?: boolean;
}

export interface GeolocationOptions {
  readonly latitude: number;
  readonly longitude: number;
  /** In meters; 0 by default. */
  readonly accuracy?: number;
}

// Kept apart from the options because a test may change them on a
// context that outlives it.
interface Settings {
  readonly userAgent: string | null;
  readonly geolocation: Geolocation | null;
  readonly testIdAttribute: string | undefined;
}

// compat: Playwright's checks and messages.
function toGeolocation(
  options: GeolocationOptions | null | undefined,
): Geolocation | null {
  if (!options) return null;
  const { latitude, longitude, accuracy = 0 } = options;
  if (!(longitude >= -180 && longitude <= 180))
    throw new StatiusError(
      "ST_INVALID_ARGUMENT",
      "geolocation.longitude: precondition -180 <= LONGITUDE <= 180 failed.",
    );
  if (!(latitude >= -90 && latitude <= 90))
    throw new StatiusError(
      "ST_INVALID_ARGUMENT",
      "geolocation.latitude: precondition -90 <= LATITUDE <= 90 failed.",
    );
  if (!(accuracy >= 0))
    throw new StatiusError(
      "ST_INVALID_ARGUMENT",
      "geolocation.accuracy: precondition 0 <= ACCURACY failed.",
    );
  return { latitude, longitude, accuracy };
}

function settingsOf(options: ContextOptions): Settings {
  return {
    userAgent: options.userAgent ?? null,
    geolocation: toGeolocation(options.geolocation),
    testIdAttribute: options.testIdAttribute,
  };
}

export interface Session {
  readonly browserName: BrowserName;
  readonly baseUrl: string;
  readonly engineSource: Promise<string>;
  /** The browser for `ignoreDefaultArgs`, connected once per session. */
  driver(ignoreDefaultArgs: readonly string[]): Promise<BrowserDriver>;
  /**
   * The summed RSS of every browser the session connected, measured
   * now; null with the reason when there's none or one can't be.
   */
  browserMemory(): Promise<BrowserMemory>;
  /** The connected browser's version; the pinned build's before that. */
  version(): string;
  /** Disconnects every browser the session used. */
  end(): Promise<void>;
}

// Named through the module's type, so the generated entry's call is
// type-checked and counts as a use of the export.
const ENGINE_INSTALL: keyof typeof PageEngineModule = "installPageEngine";

function bundleEngine(): Promise<string> {
  const engine = join(import.meta.dir, "page-engine.ts");
  return Bun.build({
    entrypoints: ["/statius-engine-entry.ts"],
    files: {
      "/statius-engine-entry.ts": `import { ${ENGINE_INSTALL} } from ${JSON.stringify(engine)}; ${ENGINE_INSTALL}();`,
    },
    target: "browser",
    format: "iife",
    minify: true,
  }).then(async (build) => {
    const [output] = build.outputs;
    if (!build.success || !output)
      throw new AggregateError(build.logs, "the page engine failed to bundle");
    return output.text();
  });
}

/**
 * A test file's session: its browsers, one per set of launch flags, and
 * the page engine. With `daemon`, Chromium is leased from the machine's
 * daemon when one answers.
 * @default daemon: `STATIUS_DAEMON=1`, as `statius test --daemon` sets
 */
export function createSession(
  browserName: BrowserName,
  baseUrl: string,
  daemon: boolean = processEnv().STATIUS_DAEMON === "1",
): Session {
  const drivers = new Map<string, Promise<BrowserDriver>>();
  let engineSource: Promise<string> | null = null;
  let version: string | null = null;
  return {
    browserName,
    baseUrl,
    get engineSource() {
      engineSource ??= bundleEngine();
      return engineSource;
    },
    driver(ignoreDefaultArgs) {
      const key = [...ignoreDefaultArgs].sort().join(" ");
      let driver = drivers.get(key);
      if (!driver) {
        driver =
          browserName === "chromium"
            ? connectChromium(ignoreDefaultArgs, daemon)
            : connectWebKit();
        driver.then(
          (connected) => (version = connected.version),
          () => undefined,
        );
        drivers.set(key, driver);
      }
      return driver;
    },
    async browserMemory() {
      const open = [...drivers.values()];
      if (open.length === 0)
        return { mb: null, reason: "no browser connected" };
      const pids: number[] = [];
      const reasons: string[] = [];
      await mapLimit(open, PAGES_AT_ONCE, async (driver) => {
        try {
          pids.push(...(await (await driver).processIds()));
        } catch (error) {
          reasons.push(error instanceof Error ? error.message : String(error));
        }
      });
      // A partial sum would read as the whole, so one unnamed browser
      // leaves the number out.
      if (reasons.length > 0) return { mb: null, reason: reasons.join("; ") };
      return measureProcessTreeMb(pids);
    },
    version() {
      if (version !== null) return version;
      if (browserName === "webkit") return WEBKIT_VERSION;
      if (processEnv().STATIUS_CHROMIUM_PATH)
        throw new Error(
          "browser.version() needs an open page first when STATIUS_CHROMIUM_PATH is set",
        );
      return CHROMIUM_VERSION;
    },
    async end() {
      const open = [...drivers.values()];
      drivers.clear();
      await mapLimit(open, PAGES_AT_ONCE, (driver) =>
        driver.then((d) => d.disconnect()),
      );
    },
  };
}

// Each context's session, for `measureBrowserMb`, which isn't a method
// so the class keeps Playwright's surface.
const contextSessions = new WeakMap<object, Session>();

/**
 * The RSS of the browser `page` runs in, its process tree summed and
 * measured now, with any other browser its file connected. Null with
 * the reason for a page statius didn't make, or a browser it
 * can't measure.
 */
export async function measureBrowserMb(page: object): Promise<BrowserMemory> {
  const session =
    page instanceof Page ? contextSessions.get(page.context()) : undefined;
  if (session === undefined) return { mb: null, reason: "not a statius page" };
  return session.browserMemory();
}

/**
 * Playwright's `BrowserContext`: pages that share storage with each other
 * and no other context.
 */
// eslint-disable-next-line no-restricted-syntax -- Playwright's BrowserContext is a class users hold, and its pages share it by identity
export class BrowserContext implements PageContext {
  private readonly session: Session;
  private readonly options: ContextOptions;
  private readonly openPages: Page[] = [];
  private readonly closeListeners: (() => void)[] = [];
  private readonly listeners = new Map<
    string,
    Set<(payload: never) => unknown>
  >();
  private readonly initScripts: {
    readonly script: string | ((arg: unknown) => unknown);
    readonly arg: unknown;
  }[] = [];
  private readonly routes: RouteEntry[] = [];
  private readonly bindings = new Map<string, BindingCallback>();
  private extraHeaders: Readonly<Record<string, string>>;
  private settings: Settings;
  private offline = false;
  private driver: Promise<ContextDriver> | null = null;
  private closed = false;
  private requestContext: APIRequestContext | null = null;

  constructor(session: Session, options: ContextOptions = {}) {
    contextSessions.set(this, session);
    this.session = session;
    this.options = options;
    this.extraHeaders = checkHeaders(options.extraHTTPHeaders ?? {});
    this.settings = settingsOf(options);
  }

  private contextDriver(): Promise<ContextDriver> {
    this.driver ??= this.session
      .driver(this.options.launchOptions?.ignoreDefaultArgs ?? [])
      .then((browser) =>
        browser.newContext({
          ...(this.options.locale === undefined
            ? {}
            : { locale: this.options.locale }),
          keepable: this.options.keepable === true,
        }),
      )
      .then(async (driver) => {
        driver.onPopup((popup) => void this.adopt(popup));
        const { storageState } = this.options;
        if (storageState !== undefined)
          await loadStorageState(driver, await readStorageState(storageState));
        return driver;
      });
    return this.driver;
  }

  /**
   * HTTP requests from the test that share this context's cookies both
   * ways, as Playwright's `context.request`.
   */
  get request(): APIRequestContext {
    this.requestContext ??= createRequestContext({
      baseURL: () =>
        this.options.baseURL ?? (this.session.baseUrl || undefined),
      extraHTTPHeaders: () => this.extraHeaders,
      cookies: () => this.cookies(),
      addCookies: async (cookies) => {
        await (await this.contextDriver()).addCookies(cookies);
      },
      storageState: () => this.storageState(),
    });
    return this.requestContext;
  }

  /** The context's cookies, or those any of `urls` would send. */
  async cookies(urls: string | readonly string[] = []): Promise<Cookie[]> {
    const all = await (await this.contextDriver()).cookies();
    return filterCookies(all, typeof urls === "string" ? [urls] : urls);
  }

  async addCookies(cookies: readonly SetCookie[]): Promise<void> {
    await (await this.contextDriver()).addCookies(toCookies(cookies));
  }

  /** Clears every cookie, or those that match each filter given. */
  async clearCookies(filter: CookieFilter = {}): Promise<void> {
    const driver = await this.contextDriver();
    const { name, domain, path } = filter;
    if (name === undefined && domain === undefined && path === undefined) {
      await driver.clearCookies();
      return;
    }
    const all = await driver.cookies();
    const kept = all.filter(
      (c) =>
        !(
          matches(name, c.name) &&
          matches(domain, c.domain) &&
          matches(path, c.path)
        ),
    );
    await driver.clearCookies();
    if (kept.length > 0) await driver.addCookies(kept);
  }

  /**
   * The context's cookies, and the local storage of each origin its
   * open pages show; with `path`, saved there as JSON too.
   */
  async storageState(
    options: { readonly path?: string } = {},
  ): Promise<StorageState> {
    const cookies = await this.cookies();
    const origins = new Map<string, StorageState["origins"][number]>();
    for (const page of this.openPages) {
      const storage = await page.evaluate(READ_LOCAL_STORAGE).catch(() => null);
      if (isOriginStorage(storage) && !origins.has(storage.origin))
        origins.set(storage.origin, storage);
    }
    return writeStorageState(
      { cookies, origins: [...origins.values()] },
      options.path,
    );
  }

  async newPage(): Promise<Page> {
    const page = await this.wrap(await (await this.contextDriver()).newPage());
    this.emit("page", page);
    return page;
  }

  // compat: Playwright reports a popup once its first document has
  // committed, set up as a new page is, so the context's routes see its
  // first request.
  private async adopt(popup: PopupEvent): Promise<void> {
    const opener =
      this.openPages.find((page) => page.driver === popup.opener) ?? null;
    let page: Page | null = null;
    try {
      page = await this.wrap(popup.page, { opener });
    } catch {
      // A popup that closed while it was set up; it still has to run.
    }
    // One that never commits, a download say, is reported all the same.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      popup.resume(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ACTION_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (!page || page.isClosed()) return;
    this.emit("page", page);
    opener?.reportPopup(page);
  }

  /**
   * statius: the page an earlier file in the worker kept with `keep`,
   * as this context's first page, with its cookies and permissions
   * cleared; null when there's none, on WebKit, or once this context
   * has started.
   */
  async takeKept(url?: string): Promise<Page | null> {
    if (this.driver) return null;
    const browser = await this.session.driver(
      this.options.launchOptions?.ignoreDefaultArgs ?? [],
    );
    const kept = (await browser.takeKept?.(url)) ?? null;
    if (!kept) return null;
    kept.context.onPopup((popup) => void this.adopt(popup));
    this.driver = Promise.resolve(kept.context);
    return this.wrap(kept.page);
  }

  /**
   * statius: leaves `page` and this context open for the worker's next
   * file instead of closing them; closes them where it can't keep them.
   */
  async keep(page: Page): Promise<void> {
    const driver = this.driver ? await this.driver : null;
    if (!driver?.keep || !this.openPages.includes(page)) {
      await this.close();
      return;
    }
    for (const listener of this.closeListeners.splice(0)) listener();
    const others = this.openPages.splice(0).filter((p) => p !== page);
    await mapLimit(others, PAGES_AT_ONCE, (other) => other.close());
    this.driver = null;
    await driver.keep(page.driver);
  }

  private async wrap(
    driver: PageDriver,
    popup: { readonly opener: Page | null } | null = null,
  ): Promise<Page> {
    const page = new Page(
      driver,
      {
        baseUrl: this.options.baseURL ?? this.session.baseUrl,
        engineSource: this.session.engineSource,
        routes: () => this.routes,
        extraHTTPHeaders: () => this.extraHeaders,
        testIdAttribute: () => this.settings.testIdAttribute,
        binding: (name) => this.bindings.get(name),
      },
      () => this,
      popup?.opener ?? null,
    );
    this.openPages.push(page);
    page.on("close", () => {
      const index = this.openPages.indexOf(page);
      if (index >= 0) this.openPages.splice(index, 1);
    });
    await page.setUp({
      viewport:
        this.options.viewport === undefined
          ? DEFAULT_VIEWPORT
          : this.options.viewport,
      deviceScaleFactor: this.options.deviceScaleFactor ?? 1,
      mobile: this.options.isMobile ?? false,
      hasTouch: this.options.hasTouch ?? false,
      ...(this.options.locale === undefined
        ? {}
        : { locale: this.options.locale }),
      ...(this.options.timezoneId === undefined
        ? {}
        : { timezoneId: this.options.timezoneId }),
      media: this.options,
      scriptsEnabled: this.options.javaScriptEnabled ?? true,
      ...(this.settings.userAgent === null
        ? {}
        : { userAgent: this.settings.userAgent }),
      ...(this.settings.geolocation
        ? { geolocation: this.settings.geolocation }
        : {}),
      ...(this.options.httpCredentials
        ? { httpCredentials: this.options.httpCredentials }
        : {}),
      ignoreHTTPSErrors: this.options.ignoreHTTPSErrors === true,
      bypassCSP: this.options.bypassCSP === true,
      held: popup !== null,
    });
    for (const { script, arg } of this.initScripts)
      await page.addInitScript(script, arg);
    for (const name of this.bindings.keys())
      await page.installBinding(name, popup !== null);
    await page.syncRoutes();
    if (Object.keys(this.extraHeaders).length > 0) await page.syncHeaders();
    if (this.offline) await page.setOffline(true);
    return page;
  }

  pages(): Page[] {
    return [...this.openPages];
  }

  private emit<K extends keyof ContextEventMap>(
    event: K,
    payload: ContextEventMap[K],
  ): void {
    for (const listener of this.listeners.get(event) ?? [])
      (listener satisfies (payload: never) => unknown)(
        fromPage<never>(payload),
      );
  }

  on<K extends keyof ContextEventMap>(
    event: K,
    listener: (payload: ContextEventMap[K]) => unknown,
  ): this {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(listener);
    return this;
  }

  once<K extends keyof ContextEventMap>(
    event: K,
    listener: (payload: ContextEventMap[K]) => unknown,
  ): this {
    const wrapper = (payload: ContextEventMap[K]): void => {
      this.off(event, wrapper);
      listener(payload);
    };
    return this.on(event, wrapper);
  }

  off<K extends keyof ContextEventMap>(
    event: K,
    listener: (payload: ContextEventMap[K]) => unknown,
  ): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  waitForEvent<K extends keyof ContextEventMap>(
    event: K,
    options:
      | (TimeoutOptions & {
          readonly predicate?: (payload: ContextEventMap[K]) => boolean;
        })
      | ((payload: ContextEventMap[K]) => boolean) = {},
  ): Promise<ContextEventMap[K]> {
    const opts =
      typeof options === "function" ? { predicate: options } : options;
    return new Promise((resolve, reject) => {
      const listener = (payload: ContextEventMap[K]): void => {
        if (opts.predicate && !opts.predicate(payload)) return;
        clearTimeout(timer);
        this.off(event, listener);
        resolve(payload);
      };
      const timer = setTimeout(() => {
        this.off(event, listener);
        reject(new Error(`waitForEvent("${event}"): timed out`));
      }, opts.timeout ?? ACTION_TIMEOUT_MS);
      this.on(event, listener);
    });
  }

  async grantPermissions(
    permissions: readonly string[],
    options: { readonly origin?: string } = {},
  ): Promise<void> {
    const origin =
      options.origin ??
      new URL(this.options.baseURL ?? this.session.baseUrl).origin;
    await (await this.contextDriver()).grantPermissions(permissions, origin);
  }

  async clearPermissions(): Promise<void> {
    if (this.driver) await (await this.driver).clearPermissions();
  }

  async addInitScript(
    script: string | ((arg: unknown) => unknown),
    arg?: unknown,
  ): Promise<void> {
    // compat: as in Playwright, it covers the pages opened later too.
    this.initScripts.push({ script, arg });
    for (const page of this.openPages) await page.addInitScript(script, arg);
  }

  /**
   * statius: removes the init scripts from the context and its pages, and
   * says if a page had any.
   */
  async clearInitScripts(): Promise<boolean> {
    this.initScripts.length = 0;
    let had = false;
    for (const page of this.openPages)
      if (await page.clearInitScripts()) had = true;
    return had;
  }

  /**
   * `page.exposeBinding` for every page in the context, the ones opened
   * later too, popups included.
   */
  async exposeBinding(name: string, callback: BindingCallback): Promise<void> {
    if (this.bindings.has(name))
      throw new StatiusError(
        "ST_ALREADY_REGISTERED",
        `Function "${name}" has been already registered`,
      );
    if (this.openPages.some((page) => page.hasBinding(name)))
      throw new StatiusError(
        "ST_ALREADY_REGISTERED",
        `Function "${name}" has been already registered in one of the pages`,
      );
    this.bindings.set(name, callback);
    await mapLimit(this.openPages, PAGES_AT_ONCE, (page) =>
      page.installBinding(name),
    );
  }

  /** `exposeBinding` for a function that takes the page's arguments only. */
  async exposeFunction(
    name: string,
    callback: (...args: never[]) => unknown,
  ): Promise<void> {
    await this.exposeBinding(name, (_source, ...args) => callback(...args));
  }

  /**
   * statius: removes the functions the context exposed from its pages,
   * so a test sharing it starts without them.
   */
  async removeBindings(): Promise<void> {
    const names = [...this.bindings.keys()];
    this.bindings.clear();
    if (names.length > 0)
      await mapLimit(this.openPages, PAGES_AT_ONCE, (page) =>
        page.removeBindings(names),
      );
  }

  /** Takes every page offline, the ones opened later too. */
  async setOffline(offline: boolean): Promise<void> {
    this.offline = offline;
    for (const page of this.openPages) await page.setOffline(offline);
  }

  /**
   * The position geolocation reports on every page, the ones opened later
   * too; null reports none.
   */
  async setGeolocation(geolocation: GeolocationOptions | null): Promise<void> {
    await this.apply({
      ...this.settings,
      geolocation: toGeolocation(geolocation),
    });
  }

  /**
   * statius: sets the user agent, geolocation and test id attribute on a
   * context that outlives a test, as `hostMode`'s does, open pages too.
   */
  async useOptions(options: ContextOptions): Promise<void> {
    await this.apply(settingsOf(options));
  }

  // Sends the open pages only what changed.
  private async apply(after: Settings): Promise<void> {
    const before = this.settings;
    this.settings = after;
    const changed = (key: keyof Settings): boolean =>
      JSON.stringify(before[key]) !== JSON.stringify(after[key]);
    for (const { driver } of this.openPages) {
      if (changed("userAgent")) await driver.setUserAgent(after.userAgent);
      if (changed("geolocation"))
        await driver.setGeolocation(after.geolocation);
    }
  }

  /**
   * Routes the requests of every page in the context, the ones opened
   * later too; a page's own routes take precedence, as in Playwright.
   */
  async route(url: string | RegExp, handler: RouteHandler): Promise<void> {
    const baseUrl = this.options.baseURL ?? this.session.baseUrl;
    this.routes.unshift(routeEntry(url, handler, baseUrl));
    await mapLimit(this.openPages, PAGES_AT_ONCE, (page) => page.syncRoutes());
  }

  async unroute(url: string | RegExp, handler?: RouteHandler): Promise<void> {
    removeRoutes(this.routes, url, handler);
    await mapLimit(this.openPages, PAGES_AT_ONCE, (page) => page.syncRoutes());
  }

  async unrouteAll(): Promise<void> {
    this.routes.length = 0;
    await mapLimit(this.openPages, PAGES_AT_ONCE, (page) => page.syncRoutes());
  }

  /**
   * Headers every request from the context's pages carries, under the
   * ones a page sets itself.
   */
  async setExtraHTTPHeaders(
    headers: Readonly<Record<string, string>>,
  ): Promise<void> {
    this.extraHeaders = checkHeaders(headers);
    await mapLimit(this.openPages, PAGES_AT_ONCE, (page) => page.syncHeaders());
  }

  /** The page's DevTools session: Chromium only, as in Playwright. */
  newCDPSession(page: Page): Promise<CDPSession> {
    const protocol = page.driver.protocol;
    if (!protocol)
      return Promise.reject(
        new Error(
          `newCDPSession needs Chromium, not ${this.session.browserName}`,
        ),
      );
    type Listener = Parameters<CDPSession["on"]>[1];
    // What `once` registered for a listener, by event, so `off` finds it.
    const waiting = new Map<string, Map<Listener, Listener>>();
    return Promise.resolve({
      send: async <R = Readonly<Record<string, unknown>>>(
        method: string,
        params?: Readonly<Record<string, unknown>>,
      ): Promise<R> => fromPage<R>(await protocol.send(method, params)),
      on: (event, listener) => {
        protocol.on(event, listener);
      },
      once: (event, listener) => {
        const first: Listener = (params) => {
          protocol.off(event, first);
          waiting.get(event)?.delete(listener);
          listener(params);
        };
        const byListener = waiting.get(event) ?? new Map<Listener, Listener>();
        waiting.set(event, byListener.set(listener, first));
        protocol.on(event, first);
      },
      off: (event, listener) => {
        protocol.off(event, listener);
        const first = waiting.get(event)?.get(listener);
        if (!first) return;
        protocol.off(event, first);
        waiting.get(event)?.delete(listener);
      },
      detach: () => Promise.resolve(),
    });
  }

  /** Calls `listener` once, when the context closes. */
  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners.splice(0)) listener();
    await this.requestContext?.dispose();
    this.requestContext = null;
    await mapLimit(this.openPages.splice(0), PAGES_AT_ONCE, (page) =>
      page.close(),
    );
    const driver = this.driver;
    this.driver = null;
    if (driver) await (await driver).dispose();
    this.emit("close", this);
  }
}

interface CookieFilter {
  readonly name?: string | RegExp;
  readonly domain?: string | RegExp;
  readonly path?: string | RegExp;
}

function matches(filter: string | RegExp | undefined, value: string): boolean {
  if (filter === undefined) return true;
  return typeof filter === "string"
    ? filter === value
    : matchesPattern(value, filter);
}

// A source string, since it runs in the page; it skips an opaque origin,
// such as about:blank's, because reading its storage throws.
const READ_LOCAL_STORAGE = `(() => {
  if (location.origin === "null" || localStorage.length === 0) return null;
  return {
    origin: location.origin,
    localStorage: Object.keys(localStorage).map((name) => ({
      name,
      value: localStorage.getItem(name) ?? "",
    })),
  };
})()`;

function isOriginStorage(
  value: unknown,
): value is StorageState["origins"][number] {
  return (
    isRecord(value) &&
    typeof value.origin === "string" &&
    Array.isArray(value.localStorage)
  );
}

// As Playwright loads it: cookies straight into the jar, and each
// origin's items set from a page the route answers with an empty
// document, so no server needs to be up.
async function loadStorageState(
  driver: ContextDriver,
  state: StorageState,
): Promise<void> {
  if (state.cookies.length > 0)
    await driver.addCookies(toCookies(state.cookies));
  const origins = state.origins.filter((o) => o.localStorage.length > 0);
  if (origins.length === 0) return;
  const empty: RouteDecision = {
    kind: "fulfill",
    status: 200,
    headers: { "content-type": "text/html" },
    body: new Uint8Array(),
  };
  const page = await driver.newPage();
  try {
    await page.route(() => Promise.resolve(empty));
    for (const { origin, localStorage } of origins) {
      await page.navigate(origin, "load");
      await page.call(
        "(items) => { for (const { name, value } of items) localStorage.setItem(name, value); }",
        [localStorage],
      );
    }
  } finally {
    await page.close(false);
  }
}

export interface Browser {
  newContext(options?: ContextOptions): Promise<BrowserContext>;
  newPage(options?: ContextOptions): Promise<Page>;
  contexts(): BrowserContext[];
  version(): string;
  browserType(): { name(): BrowserName };
  isConnected(): boolean;
  /** Closes its contexts; a launched browser disconnects too. */
  close(): Promise<void>;
}

// A browser from `launch` owns its session, so its `close` ends it; the
// test fixture's browser leaves the session to end with the file.
export function createBrowser(session: Session, ownsSession = false): Browser {
  const open = new Set<BrowserContext>();
  const track = (context: BrowserContext): BrowserContext => {
    open.add(context);
    context.onClose(() => open.delete(context));
    return context;
  };
  const state = { connected: true };
  return {
    // A bad option rejects instead of throwing.
    newContext: (options = {}) =>
      Promise.resolve().then(() => track(new BrowserContext(session, options))),
    async newPage(options = {}) {
      // compat: as in Playwright, the page owns its context and closes
      // it too.
      const context = track(new BrowserContext(session, options));
      const page = await context.newPage();
      page.on("close", () => void context.close());
      return page;
    },
    contexts: () => [...open],
    version: () => session.version(),
    browserType: () => ({ name: () => session.browserName }),
    isConnected: () => state.connected,
    async close() {
      await mapLimit([...open], PAGES_AT_ONCE, (context) => context.close());
      if (!ownsSession) return;
      state.connected = false;
      await session.end();
    },
  };
}
