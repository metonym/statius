// Playwright's `Page`, `Locator` and `FrameLocator` on a driver. Locators
// resolve in the page: each read is one call to the page engine, which
// also waits frame by frame for an assertion or an action's target.
// They share one module because each returns the other.

import { readFileSync, writeFileSync } from "node:fs";

import {
  BINDING,
  type BindingCall,
  type BindingCallback,
  installSource,
  parseBindingCall,
  REMOVE,
  SETTLE,
  settleWith,
} from "./binding.ts";
import type { Cookie, SetCookie } from "./cookies.ts";
import type {
  Box,
  CDPSession,
  ConsoleEvent,
  DialogEvent,
  FileChooserEvent,
  FilePayload,
  FrameInfo,
  Geolocation,
  HttpCredentials,
  MediaState,
  MouseButton,
  PageDriver,
  Viewport,
  WaitUntil,
} from "./driver.ts";
import { nowMs, processEnv } from "./env.ts";
import { inPageError, StatiusError } from "./errors.ts";
import {
  type ElementHandle,
  evaluateHandle,
  handleFor,
  handleId,
  HOLD_ELEMENT,
  HOLD_ELEMENTS,
  type JSHandle,
  REVIVE,
  toPageArg,
  truthyHandle,
  type Unboxed,
} from "./handle.ts";
import {
  createInput,
  type Keyboard,
  type Mouse,
  type Touchscreen,
} from "./input.ts";
import { isRecord, number, text } from "./json.ts";
import {
  NETWORK_EVENTS,
  type NetworkEvents,
  type Request,
  type Response,
  trackNetwork,
} from "./network.ts";
import type { Step, TextMatch, TimingProfile } from "./page-engine.ts";
import { poll } from "./poll.ts";
import type { APIRequestContext, StorageState } from "./request.ts";
import {
  checkHeaders,
  decideRoute,
  matchesPattern,
  mergeHeaders,
  removeRoutes,
  type RouteEntry,
  routeEntry,
  type RouteHandler,
  toUrlPattern,
} from "./route.ts";
import {
  deserialize,
  fromPage,
  SERIALIZE,
  toFunctionSource,
} from "./serialize.ts";

/** The viewport a page gets when its context sets none, as in Playwright. */
export const DEFAULT_VIEWPORT: Viewport = { width: 1280, height: 720 };
/** How long an action waits for its target by default, in milliseconds. */
export const ACTION_TIMEOUT_MS = 10_000;
const IS_MAC = process.platform === "darwin";
const NEXT_FRAME =
  "function () { return new Promise((r) => requestAnimationFrame(() => r(null))); }";
const ENGINE_CALL =
  "function (name, ...args) { return window.__statius[name](...args); }";
// `(0, eval)` is an indirect eval, so the source runs in the page's
// global scope, statements included.
const EVAL_SOURCE = "function (source) { return (0, eval)(source); }";
// "complete" comes after "interactive", so it ends either wait.
const LOAD_STATE = `function (wanted) {
  return document.readyState === "complete" || document.readyState === wanted;
}`;

// compat: Playwright's `selectors.setTestIdAttribute` sets it for every
// page after; a context's `testIdAttribute` option for its own.
const testIds = { attribute: "data-testid" };

/** Playwright's `selectors`: the attribute `getByTestId` matches. */
export const selectors = {
  setTestIdAttribute(attributeName: string): void {
    testIds.attribute = attributeName;
  },
};

/** How fast a page plays its animations and transitions. */
export type Motion = "fast" | "real";
const FAST_MOTION_RATE = 100;

/**
 * statius: a timing variant. "no-transitions" makes every transition and
 * animation instant; `{ instant }` only those of the elements the
 * signature names (`dialog "Edit profile"`, `div.bx--modal`), and their
 * descendants', the rest as they are.
 */
export type Timing = "no-transitions" | { readonly instant: string };

function timingProfile(timing: Timing | null): TimingProfile {
  if (timing === null) return { kind: "none" };
  if (timing === "no-transitions") return { kind: "no-transitions" };
  if (typeof timing === "object" && typeof timing.instant === "string")
    return { kind: "instant", signature: timing.instant };
  throw new StatiusError(
    "ST_INVALID_ARGUMENT",
    `timing: ${JSON.stringify(timing)} isn't "no-transitions" or { instant: "<signature>" }`,
  );
}

const ANIMATED_SOURCE =
  "function () { return window.__statius?.animatedElements?.() ?? []; }";

export type WaitState = "attached" | "detached" | "visible" | "hidden";
export type Modifier = "Shift" | "Control" | "Alt" | "Meta" | "ControlOrMeta";

export interface ClickOptions {
  readonly button?: MouseButton;
  readonly clickCount?: number;
  readonly delay?: number;
  readonly force?: boolean;
  readonly modifiers?: readonly Modifier[];
  readonly position?: { readonly x: number; readonly y: number };
  readonly timeout?: number;
  readonly trial?: boolean;
  readonly noWaitAfter?: boolean;
}

export interface DragOptions {
  readonly force?: boolean;
  /** Where to press, from the source's top left; its center when absent. */
  readonly sourcePosition?: { readonly x: number; readonly y: number };
  /** Where to release, from the target's top left; its center when absent. */
  readonly targetPosition?: { readonly x: number; readonly y: number };
  /** Mouse moves from the source to the target. */
  readonly steps?: number;
  readonly timeout?: number;
  readonly trial?: boolean;
}

export interface FilterOptions {
  readonly hasText?: string | RegExp;
  readonly hasNotText?: string | RegExp;
  readonly has?: Locator;
  readonly hasNot?: Locator;
  readonly visible?: boolean;
}

export interface RoleOptions {
  readonly name?: string | RegExp;
  readonly exact?: boolean;
  readonly checked?: boolean;
  readonly pressed?: boolean;
  readonly selected?: boolean;
  readonly expanded?: boolean;
  readonly disabled?: boolean;
  readonly level?: number;
  readonly includeHidden?: boolean;
}

export interface TextOptions {
  readonly exact?: boolean;
}

export interface TimeoutOptions {
  readonly timeout?: number;
}

export interface NavigateOptions extends TimeoutOptions {
  readonly waitUntil?: WaitUntil | "networkidle";
}

export interface MediaOptions {
  readonly media?: "screen" | "print" | null;
  readonly colorScheme?: MediaState["colorScheme"];
  readonly reducedMotion?: MediaState["reducedMotion"];
  readonly forcedColors?: MediaState["forcedColors"];
  readonly contrast?: MediaState["contrast"];
}

export interface ScreenshotOptions {
  readonly path?: string;
  readonly clip?: Box;
  readonly fullPage?: boolean;
}

export type FileInput =
  string | readonly string[] | FilePayloadInput | readonly FilePayloadInput[];

export interface FilePayloadInput {
  readonly name: string;
  readonly mimeType: string;
  readonly buffer: Uint8Array;
}

export interface Dialog {
  type(): DialogEvent["type"];
  message(): string;
  defaultValue(): string;
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
}

export interface FileChooser {
  isMultiple(): boolean;
  page(): Page;
  setFiles(files: FileInput): Promise<void>;
}

export interface ConsoleMessage {
  type(): string;
  text(): string;
}

/** The events `page.on` and `page.waitForEvent` deliver. */
export interface PageEventMap extends NetworkEvents {
  console: ConsoleMessage;
  pageerror: Error;
  dialog: Dialog;
  filechooser: FileChooser;
  close: Page;
  /** A page this one opened, with `window.open` or a link's `target`. */
  popup: Page;
}

/** The events `context.on` and `context.waitForEvent` deliver. */
export interface ContextEventMap {
  /** Each new page in the context, popups included. */
  page: Page;
  close: PageContext;
}

type Listener = (payload: never) => unknown;

// compat: as with Node's emitters, `off` takes the listener that `once`
// was given, so each wrapper `once` adds points back to it.
const ORIGINALS = new WeakMap<Listener, Listener>();

export function wrapOnce<P>(
  listener: (payload: P) => unknown,
  off: (wrapper: (payload: P) => void) => unknown,
): (payload: P) => void {
  const wrapper = (payload: P): void => {
    off(wrapper);
    listener(payload);
  };
  ORIGINALS.set(wrapper, listener);
  return wrapper;
}

export function removeListener(
  listeners: Set<Listener> | undefined,
  listener: Listener,
): void {
  if (!listeners || listeners.delete(listener)) return;
  for (const added of listeners)
    if (ORIGINALS.get(added) === listener) {
      listeners.delete(added);
      return;
    }
}

/** A URL glob or RegExp, or a predicate on the request or response. */
export type UrlMatch<T> =
  string | RegExp | ((payload: T) => boolean | Promise<boolean>);

/** The context a page belongs to, as `page.context()` returns it. */
export interface PageContext {
  grantPermissions(
    permissions: readonly string[],
    options?: { readonly origin?: string },
  ): Promise<void>;
  clearPermissions(): Promise<void>;
  addInitScript(
    script: string | ((arg: unknown) => unknown),
    arg?: unknown,
  ): Promise<void>;
  setOffline(offline: boolean): Promise<void>;
  setGeolocation(
    geolocation: {
      readonly latitude: number;
      readonly longitude: number;
      readonly accuracy?: number;
    } | null,
  ): Promise<void>;
  route(url: string | RegExp, handler: RouteHandler): Promise<void>;
  unroute(url: string | RegExp, handler?: RouteHandler): Promise<void>;
  unrouteAll(): Promise<void>;
  setExtraHTTPHeaders(headers: Readonly<Record<string, string>>): Promise<void>;
  exposeBinding(name: string, callback: BindingCallback): Promise<void>;
  exposeFunction(
    name: string,
    callback: (...args: never[]) => unknown,
  ): Promise<void>;
  /** The page's DevTools session: Chromium only, as in Playwright. */
  newCDPSession(page: Page): Promise<CDPSession>;
  newPage(): Promise<Page>;
  pages(): Page[];
  on<K extends keyof ContextEventMap>(
    event: K,
    listener: (payload: ContextEventMap[K]) => unknown,
  ): this;
  once<K extends keyof ContextEventMap>(
    event: K,
    listener: (payload: ContextEventMap[K]) => unknown,
  ): this;
  off<K extends keyof ContextEventMap>(
    event: K,
    listener: (payload: ContextEventMap[K]) => unknown,
  ): this;
  waitForEvent<K extends keyof ContextEventMap>(
    event: K,
    options?:
      | (TimeoutOptions & {
          readonly predicate?: (payload: ContextEventMap[K]) => boolean;
        })
      | ((payload: ContextEventMap[K]) => boolean),
  ): Promise<ContextEventMap[K]>;
  /** HTTP requests that share the context's cookies. */
  readonly request: APIRequestContext;
  cookies(urls?: string | readonly string[]): Promise<Cookie[]>;
  addCookies(cookies: readonly SetCookie[]): Promise<void>;
  clearCookies(filter?: {
    readonly name?: string | RegExp;
    readonly domain?: string | RegExp;
    readonly path?: string | RegExp;
  }): Promise<void>;
  storageState(options?: { readonly path?: string }): Promise<StorageState>;
  close(): Promise<void>;
}

/** What a page needs from its context, so neither module imports the other. */
interface PageOwner {
  readonly baseUrl: string;
  readonly engineSource: Promise<string>;
  /** The context's routes, which the page's own take precedence over. */
  routes(): readonly RouteEntry[];
  extraHTTPHeaders(): Readonly<Record<string, string>>;
  /** The context's `testIdAttribute`, when it sets one. */
  testIdAttribute(): string | undefined;
  /** The callback the context exposed as `name`. */
  binding(name: string): BindingCallback | undefined;
}

/** What a page starts with, from its context's options. */
interface PageSetup {
  readonly viewport: Viewport | null;
  readonly deviceScaleFactor: number;
  readonly mobile: boolean;
  readonly hasTouch: boolean;
  readonly locale?: string;
  readonly timezoneId?: string;
  readonly media: MediaOptions;
  readonly scriptsEnabled: boolean;
  readonly userAgent?: string;
  readonly geolocation?: Geolocation;
  readonly httpCredentials?: HttpCredentials;
  readonly ignoreHTTPSErrors: boolean;
  readonly bypassCSP: boolean;
  /**
   * A popup, held before its first script: no frame comes until it
   * runs, so the viewport is set without waiting for one.
   */
  readonly held?: boolean;
}

function toTextMatch(match: string | RegExp): TextMatch {
  return typeof match === "string"
    ? match
    : { source: match.source, flags: match.flags };
}

function describeMatch(match: string | RegExp): string {
  return typeof match === "string" ? `'${match}'` : String(match);
}

function readFilePayloads(files: FileInput): FilePayload[] {
  const list: readonly (string | FilePayloadInput)[] =
    typeof files === "string" ? [files] : "buffer" in files ? [files] : files;
  return list.map((file) =>
    typeof file === "string"
      ? {
          name: file.split("/").pop() ?? file,
          mimeType: Bun.file(file).type,
          buffer: readFileSync(file),
        }
      : file,
  );
}

function toFileWire(
  files: readonly FilePayload[],
): { name: string; mimeType: string; data: string }[] {
  return files.map((file) => ({
    name: file.name,
    mimeType: file.mimeType,
    data: Buffer.from(file.buffer).toString("base64"),
  }));
}

// compat: Playwright's clock takes a duration as milliseconds, or as
// "mm:ss" or "hh:mm:ss".
function toClockMs(value: number | string): number {
  if (typeof value === "number") return value;
  return (
    value.split(":").reduce((total, part) => total * 60 + Number(part), 0) *
    1000
  );
}

function toKeyName(modifier: Modifier): string {
  return modifier === "ControlOrMeta"
    ? IS_MAC
      ? "Meta"
      : "Control"
    : modifier;
}

interface StorageArea {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  clear(): Promise<void>;
}

interface PageClock {
  install(options?: { readonly time?: number | string | Date }): Promise<void>;
  runFor(duration: number | string): Promise<void>;
  fastForward(duration: number | string): Promise<void>;
  setSystemTime(time: number | string | Date): Promise<void>;
  pauseAt(time: number | string | Date): Promise<void>;
  resume(): Promise<void>;
}

/**
 * Playwright's `Page`: a tab to navigate, query with locators, and drive
 * with input.
 */
// eslint-disable-next-line no-restricted-syntax -- Playwright's Page is a class users hold and `expect` checks by identity
export class Page {
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  readonly touchscreen: Touchscreen;
  readonly clock: PageClock;
  readonly localStorage: StorageArea;
  readonly sessionStorage: StorageArea;
  /** The driver underneath, for a test that needs the raw protocol. */
  readonly driver: PageDriver;
  private readonly owner: PageOwner;
  private readonly contextRef: () => PageContext;
  private readonly openerPage: Page | null;
  private viewport: Viewport = DEFAULT_VIEWPORT;
  private deviceScaleFactor = 1;
  private mobile = false;
  private hasTouch = false;
  private media: MediaState = {
    media: null,
    colorScheme: null,
    reducedMotion: null,
    forcedColors: null,
    contrast: null,
  };
  private readonly initScripts: string[] = [];
  /** The functions exposed here, the page's own and its context's. */
  private readonly bindingScripts = new Map<string, string>();
  private readonly ownBindings = new Map<string, BindingCallback>();
  private bound: Promise<void> | null = null;
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly routes: RouteEntry[] = [];
  private routing = false;
  private extraHeaders: Readonly<Record<string, string>> = {};
  private closed = false;
  private offline = false;
  private tracking = false;
  private scriptsEnabled = true;
  private motionRate = 1;
  private timing: {
    readonly profile: TimingProfile;
    readonly record: boolean;
    /** Names the test it's for, for every document it loads. */
    readonly run: string;
  } = { profile: { kind: "none" }, record: false, run: "" };
  /** What earlier documents in this test recorded as animating. */
  private animatedBefore: string[] = [];
  private readonly main: Frame;
  private readonly childFrameObjects = new Map<string, Frame>();

  /** Replaced by a host page that remounts instead of navigating. */
  goto: (url: string, options?: NavigateOptions) => Promise<null> = (
    url,
    options,
  ) => this.navigate(url, options);
  reload: (options?: NavigateOptions) => Promise<null> = async () => {
    await this.keepAnimated();
    await this.driver.reload();
    await this.install();
    return null;
  };

  constructor(
    driver: PageDriver,
    owner: PageOwner,
    context: () => PageContext,
    opener: Page | null = null,
  ) {
    this.driver = driver;
    this.owner = owner;
    this.contextRef = context;
    this.openerPage = opener;
    this.main = new Frame(this, null);
    const input = createInput(driver);
    this.keyboard = input.keyboard;
    this.mouse = input.mouse;
    this.touchscreen = input.touchscreen;
    this.localStorage = this.storage("localStorage");
    this.sessionStorage = this.storage("sessionStorage");
    this.clock = {
      install: async (options = {}) => {
        const time =
          options.time === undefined
            ? "undefined"
            : new Date(options.time).getTime();
        const call = `window.__statius?.installClock(${time}, ${nowMs()})`;
        await this.addInitScript(call);
        await this.driver.call(EVAL_SOURCE, [call]);
      },
      runFor: (duration) => this.engine("runClock", toClockMs(duration)),
      fastForward: (duration) => this.engine("runClock", toClockMs(duration)),
      setSystemTime: (time) =>
        this.engine("setClockTime", new Date(time).getTime()),
      pauseAt: async (time) => {
        const at = new Date(time).getTime();
        await this.engine("pauseClock", at, true);
        await this.addInitScript(`window.__statius?.pauseClock(${at}, false)`);
      },
      resume: async () => {
        await this.engine("resumeClock");
        await this.addInitScript(`window.__statius?.resumeClock(${nowMs()})`);
      },
    };
    driver.on("console", (event: ConsoleEvent) =>
      this.emit("console", {
        type: () => event.type,
        text: () => event.text,
      }),
    );
    driver.on("pageerror", (error) => this.emit("pageerror", error));
    driver.on("filechooser", (event: FileChooserEvent) =>
      this.emit("filechooser", {
        isMultiple: () => event.multiple,
        page: () => this,
        setFiles: (files) => event.setFiles(readFilePayloads(files)),
      }),
    );
    driver.on("dialog", (event: DialogEvent) => {
      let handled = false;
      const answer = (accept: boolean, promptText?: string) => {
        handled = true;
        return this.driver.answerDialog(accept, promptText);
      };
      const dialog: Dialog = {
        type: () => event.type,
        message: () => event.message,
        defaultValue: () => event.defaultValue,
        accept: (promptText) => answer(true, promptText),
        dismiss: () => answer(false),
      };
      // compat: Playwright dismisses a dialog nobody listens for. Count the
      // listeners before emitting, since a `waitForEvent` listener removes
      // itself when it fires.
      const heard = (this.listeners.get("dialog")?.size ?? 0) > 0;
      this.emit("dialog", dialog);
      if (!heard && !handled) void dialog.dismiss();
    });
    driver.on("detached", () => {
      this.closed = true;
      this.emit("close", this);
    });
  }

  /** Installs the page engine and the context's settings. */
  async setUp(setup: PageSetup): Promise<void> {
    this.deviceScaleFactor = setup.deviceScaleFactor;
    this.mobile = setup.mobile;
    await this.driver.addInitScript(await this.owner.engineSource);
    this.hasTouch = setup.hasTouch;
    if (setup.hasTouch) await this.driver.setTouch(true);
    if (setup.locale) await this.driver.setLocale(setup.locale);
    if (setup.timezoneId) await this.driver.setTimezone(setup.timezoneId);
    if (setup.userAgent !== undefined)
      await this.driver.setUserAgent(setup.userAgent);
    if (setup.geolocation) await this.driver.setGeolocation(setup.geolocation);
    if (setup.httpCredentials)
      await this.driver.setHttpCredentials(setup.httpCredentials);
    if (setup.ignoreHTTPSErrors) await this.driver.setIgnoreHTTPSErrors(true);
    if (setup.bypassCSP) await this.driver.setBypassCSP(true);
    const viewport = setup.viewport ?? DEFAULT_VIEWPORT;
    if (setup.held) {
      this.viewport = { width: viewport.width, height: viewport.height };
      await this.driver.setViewport(
        this.viewport,
        this.deviceScaleFactor,
        this.mobile,
      );
    } else await this.setViewportSize(viewport);
    const { colorScheme, reducedMotion, forcedColors, contrast } = setup.media;
    if (colorScheme ?? reducedMotion ?? forcedColors ?? contrast)
      await this.emulateMedia(setup.media);
    // Last, since a frame wait above needs the page's scripts to run.
    if (!setup.scriptsEnabled) {
      this.scriptsEnabled = false;
      await this.driver.setScriptsEnabled(false);
    }
  }

  context(): PageContext {
    return this.contextRef();
  }

  /**
   * The page that opened this one, for a popup; null for any other page,
   * and once the opener has closed.
   */
  opener(): Promise<Page | null> {
    const opener = this.openerPage;
    return Promise.resolve(opener && !opener.isClosed() ? opener : null);
  }

  mainFrame(): Frame {
    return this.main;
  }

  /** The attached frames, the main frame first, each after its parent. */
  frames(): Frame[] {
    const infos = this.closed ? [] : this.driver.frames();
    const attached = new Set(infos.map((info) => info.id));
    for (const id of this.childFrameObjects.keys())
      if (!attached.has(id)) this.childFrameObjects.delete(id);
    return infos.map((info) => this.frameOf(info));
  }

  /**
   * The first frame with this name, or matching `name` and `url`: a glob
   * resolved against the base URL, a RegExp, or a predicate.
   */
  frame(
    selector:
      | string
      | {
          readonly name?: string;
          readonly url?: string | RegExp | ((url: URL) => boolean);
        },
  ): Frame | null {
    const { name, url } =
      typeof selector === "string"
        ? { name: selector, url: undefined }
        : selector;
    const urlMatches = url === undefined ? null : this.pageUrlMatcher(url);
    return (
      this.frames().find(
        (frame) =>
          (name === undefined || frame.name() === name) &&
          (urlMatches === null || urlMatches(frame.url())),
      ) ?? null
    );
  }

  /** statius: the page engine's source, for a frame that lacks it. */
  engineSource(): Promise<string> {
    return this.owner.engineSource;
  }

  /** statius: the Frame for a frame the driver reports. */
  frameOf(info: FrameInfo): Frame {
    if (info.parentId === null) return this.main;
    let frame = this.childFrameObjects.get(info.id);
    if (!frame) {
      frame = new Frame(this, info.id);
      this.childFrameObjects.set(info.id, frame);
    }
    return frame;
  }

  // compat: Playwright's page and frame URL match, whose predicate takes
  // a URL.
  private pageUrlMatcher(
    match: string | RegExp | ((url: URL) => boolean),
  ): (url: string) => boolean {
    if (typeof match === "function")
      return (url) => {
        const parsed = URL.parse(url);
        return parsed !== null && match(parsed);
      };
    const pattern = toUrlPattern(match, this.owner.baseUrl);
    return (url) => matchesPattern(url, pattern);
  }

  /** statius: the context reports a popup this page opened through it. */
  reportPopup(popup: Page): void {
    this.emit("popup", popup);
  }

  /** statius: the attribute this page's `getByTestId` matches. */
  testIdAttribute(): string {
    return this.owner.testIdAttribute() ?? testIds.attribute;
  }

  /** statius: `url` against the context's `baseURL`. */
  resolveUrl(url: string): string {
    return URL.parse(url, this.owner.baseUrl)?.href ?? url;
  }

  /** The context's `request`: its cookies, both ways. */
  get request(): APIRequestContext {
    return this.contextRef().request;
  }

  private emit<K extends keyof PageEventMap>(
    event: K,
    payload: PageEventMap[K],
  ): void {
    for (const listener of this.listeners.get(event) ?? [])
      (listener satisfies Listener)(fromPage<never>(payload));
  }

  on<K extends keyof PageEventMap>(
    event: K,
    listener: (payload: PageEventMap[K]) => unknown,
  ): this {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(listener);
    // A driver may report the network only once asked, so the page asks
    // when a test first listens.
    if (NETWORK_EVENTS.has(event) && !this.tracking) {
      this.tracking = true;
      trackNetwork(this.driver, (name, payload) => this.emit(name, payload));
    }
    return this;
  }

  once<K extends keyof PageEventMap>(
    event: K,
    listener: (payload: PageEventMap[K]) => unknown,
  ): this {
    return this.on(
      event,
      wrapOnce(listener, (wrapper) => this.off(event, wrapper)),
    );
  }

  off<K extends keyof PageEventMap>(
    event: K,
    listener: (payload: PageEventMap[K]) => unknown,
  ): this {
    removeListener(this.listeners.get(event), listener);
    return this;
  }

  removeListener<K extends keyof PageEventMap>(
    event: K,
    listener: (payload: PageEventMap[K]) => unknown,
  ): this {
    return this.off(event, listener);
  }

  removeAllListeners(event?: keyof PageEventMap): this {
    if (event) this.listeners.delete(event);
    else this.listeners.clear();
    return this;
  }

  waitForEvent<K extends keyof PageEventMap>(
    event: K,
    options:
      | (TimeoutOptions & {
          readonly predicate?: (payload: PageEventMap[K]) => boolean;
        })
      | ((payload: PageEventMap[K]) => boolean) = {},
  ): Promise<PageEventMap[K]> {
    const opts =
      typeof options === "function" ? { predicate: options } : options;
    return new Promise((resolve, reject) => {
      const listener = (payload: PageEventMap[K]): void => {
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

  waitForRequest(
    match: UrlMatch<Request>,
    options: TimeoutOptions = {},
  ): Promise<Request> {
    return this.waitForUrl("request", match, options);
  }

  waitForResponse(
    match: UrlMatch<Response>,
    options: TimeoutOptions = {},
  ): Promise<Response> {
    return this.waitForUrl("response", match, options);
  }

  private waitForUrl<K extends "request" | "response">(
    event: K,
    match: UrlMatch<PageEventMap[K]>,
    options: TimeoutOptions,
  ): Promise<PageEventMap[K]> {
    const name = event === "request" ? "waitForRequest" : "waitForResponse";
    const matches = this.urlMatcher(match);
    const timeoutMs = options.timeout ?? ACTION_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const stop = (): void => {
        clearTimeout(timer);
        this.off(event, listener);
      };
      // The predicate may be async, so a later payload can match first.
      const listener = (payload: PageEventMap[K]): void => {
        Promise.resolve(matches(payload)).then(
          (matched) => {
            if (!matched) return;
            stop();
            resolve(payload);
          },
          (error: unknown) => {
            stop();
            reject(error instanceof Error ? error : new Error(String(error)));
          },
        );
      };
      const timer = setTimeout(() => {
        stop();
        reject(
          new Error(
            `${name}: Timeout ${timeoutMs}ms exceeded while waiting for event "${event}"`,
          ),
        );
      }, timeoutMs);
      this.on(event, listener);
    });
  }

  // compat: Playwright's URL match: a glob, resolved against baseURL
  // unless it starts with `*`, a RegExp, or a predicate.
  private urlMatcher<T extends Request | Response>(
    match: UrlMatch<T>,
  ): (payload: T) => boolean | Promise<boolean> {
    if (typeof match === "function") return match;
    const pattern = toUrlPattern(match, this.owner.baseUrl);
    return (payload) => matchesPattern(payload.url(), pattern);
  }

  /** Calls the page engine's `name` with `args`. */
  /**
   * How long the page may wait in itself, out of `remainingMs`. With the
   * page's scripts off, its timers and frames never fire, so it checks
   * once and the caller polls instead.
   */
  inPageWaitMs(remainingMs: number): number {
    return this.scriptsEnabled ? Math.max(0, remainingMs) : 0;
  }

  async engine<T>(name: string, ...args: readonly unknown[]): Promise<T> {
    return fromPage<T>(await this.driver.call(ENGINE_CALL, [name, ...args]));
  }

  // compat: the first overload types a handle argument as the object it
  // holds, as Playwright's do; the second keeps a page assignable to an
  // interface that declares `fn: (arg: A) => R`.
  evaluate<R, A = undefined>(
    fn: ((arg: Unboxed<A>) => R) | string,
    arg?: A,
  ): Promise<Awaited<R>>;
  evaluate<R, A = undefined>(
    fn: ((arg: A) => R) | string,
    arg?: A,
  ): Promise<Awaited<R>>;
  async evaluate<R, A = undefined>(
    fn: ((arg: Unboxed<A>) => R) | string,
    arg?: A,
  ): Promise<Awaited<R>> {
    if (typeof fn === "string")
      return fromPage<Awaited<R>>(await this.driver.call(EVAL_SOURCE, [fn]));
    const value = await this.driver.call(
      `function (arg) { return Promise.resolve((${toFunctionSource(fn)})(${REVIVE}(arg))).then(${SERIALIZE}); }`,
      [toPageArg(arg)],
    );
    return fromPage<Awaited<R>>(deserialize(value));
  }

  evaluateHandle<R, A = undefined>(
    fn: ((arg: Unboxed<A>) => R) | string,
    arg?: A,
  ): Promise<JSHandle<Awaited<R>>> {
    return this.main.evaluateHandle(fn, arg);
  }

  /** Installs the page engine in a document that lacks it. */
  async install(): Promise<void> {
    const has = await this.driver.call(
      "function () { return typeof window.__statius === 'object'; }",
      [],
    );
    if (has !== true)
      await this.driver.call(EVAL_SOURCE, [await this.owner.engineSource]);
    // A new document's engine, from the init script or just now, starts
    // at real speed.
    if (this.motionRate !== 1)
      await this.engine("setMotionRate", this.motionRate);
    const { profile, record, run } = this.timing;
    if (profile.kind !== "none" || record)
      await this.engine("setTiming", profile, record, run);
  }

  /**
   * statius: "fast" plays the page's animations and transitions at 100x,
   * here and in the documents it loads later; "real", the default, at
   * their own speed.
   */
  async setMotion(motion: Motion): Promise<void> {
    this.motionRate = motion === "fast" ? FAST_MOTION_RATE : 1;
    await this.install();
    await this.engine("setMotionRate", this.motionRate);
  }

  /**
   * statius: applies a timing variant here and in the documents the page
   * loads later, or none; with `record`, notes each element that starts a
   * transition or animation, for `animatedElements`.
   */
  async setTiming(timing: Timing | null, record = false): Promise<void> {
    const profile = timingProfile(timing);
    const was = this.timing;
    // A kept host page's engine outlives this Page, so a counter here
    // could repeat a run it saw.
    this.timing = { profile, record, run: crypto.randomUUID() };
    this.animatedBefore = [];
    const off = profile.kind === "none" && !record;
    // Most pages are never timed: they need no engine call.
    if (off && was.profile.kind === "none" && !was.record) return;
    await this.install();
    // `install` applies a variant; turning one off needs its own call.
    if (off) await this.engine("setTiming", profile, false, this.timing.run);
  }

  /**
   * statius: the elements that started a transition or animation since
   * `setTiming(…, true)`, by signature, in the order first seen.
   */
  async animatedElements(): Promise<string[]> {
    const here = this.isClosed()
      ? []
      : await this.driver.call(ANIMATED_SOURCE, []).catch(() => []);
    const all = new Set(this.animatedBefore);
    if (Array.isArray(here))
      for (const signature of here)
        if (typeof signature === "string") all.add(signature);
    return [...all];
  }

  // A navigation ends the document's engine and what it recorded.
  private async keepAnimated(): Promise<void> {
    if (!this.timing.record) return;
    this.animatedBefore = await this.animatedElements();
  }

  async navigate(url: string, options: NavigateOptions = {}): Promise<null> {
    // With no base URL, `url` must be absolute, as in Playwright.
    const target = new URL(url, this.owner.baseUrl || undefined).href;
    const waitUntil =
      options.waitUntil === "networkidle" || options.waitUntil === undefined
        ? "load"
        : options.waitUntil;
    await this.keepAnimated();
    await this.driver.navigate(target, waitUntil);
    if (waitUntil !== "commit") await this.install();
    return null;
  }

  /** History steps, same-document ones included, wait for the URL to move. */
  private async traverse(delta: number): Promise<null> {
    await this.keepAnimated();
    const before = this.driver.url();
    await this.driver.call("function (d) { history.go(d); }", [delta]);
    try {
      await poll(
        () => Promise.resolve(this.driver.url() !== before),
        5_000,
        "history",
      );
    } catch {
      return null;
    }
    await this.install();
    return null;
  }

  goBack(): Promise<null> {
    return this.traverse(-1);
  }

  goForward(): Promise<null> {
    return this.traverse(1);
  }

  url(): string {
    return this.driver.url();
  }

  async title(): Promise<string> {
    return String(
      await this.driver.call("function () { return document.title; }", []),
    );
  }

  async content(): Promise<string> {
    return String(
      await this.driver.call(
        "function () { return document.documentElement.outerHTML; }",
        [],
      ),
    );
  }

  async setContent(html: string): Promise<void> {
    await this.driver.call(
      "function (h) { document.open(); document.write(h); document.close(); }",
      [html],
    );
    await this.install();
  }

  /**
   * Waits until the document has reached `state`: a `goto` has waited
   * already, so this is for a popup or a page a click navigated.
   */
  async waitForLoadState(
    state: "load" | "domcontentloaded" | "networkidle" = "load",
    options: TimeoutOptions = {},
  ): Promise<void> {
    // compat: "networkidle" waits for load, as `goto`'s does.
    await poll(
      async () =>
        (await this.driver.call(LOAD_STATE, [
          state === "domcontentloaded" ? "interactive" : "complete",
        ])) === true,
      options.timeout ?? ACTION_TIMEOUT_MS,
      `waitForLoadState("${state}")`,
    );
  }

  async waitForURL(
    url: string | RegExp,
    options: TimeoutOptions = {},
  ): Promise<void> {
    const matches = this.pageUrlMatcher(url);
    await poll(
      () => Promise.resolve(matches(this.url())),
      options.timeout ?? ACTION_TIMEOUT_MS,
      `waitForURL(${String(url)})`,
    );
  }

  async waitForTimeout(timeoutMs: number): Promise<void> {
    await Bun.sleep(timeoutMs);
  }

  // compat: overloaded as `evaluate` is, for the same two reasons.
  waitForFunction<R, A = undefined>(
    fn: ((arg: Unboxed<A>) => R) | string,
    arg?: A,
    options?: TimeoutOptions & { readonly polling?: number | "raf" },
  ): Promise<JSHandle<Awaited<R>>>;
  waitForFunction<R, A = undefined>(
    fn: ((arg: A) => R) | string,
    arg?: A,
    options?: TimeoutOptions & { readonly polling?: number | "raf" },
  ): Promise<JSHandle<Awaited<R>>>;
  async waitForFunction<R, A = undefined>(
    fn: ((arg: Unboxed<A>) => R) | string,
    arg?: A,
    options: TimeoutOptions & { readonly polling?: number | "raf" } = {},
  ): Promise<JSHandle<Awaited<R>>> {
    let handle: JSHandle | null = null;
    await poll(
      async () => {
        handle = await truthyHandle(this.main, fn, arg);
        return handle !== null;
      },
      options.timeout ?? ACTION_TIMEOUT_MS,
      "waitForFunction",
    );
    return fromPage<JSHandle<Awaited<R>>>(handle);
  }

  async waitForSelector(
    selector: string,
    options: TimeoutOptions & { readonly state?: WaitState } = {},
  ): Promise<null> {
    await this.locator(selector).waitFor({
      state: options.state ?? "visible",
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
    return null;
  }

  viewportSize(): Viewport {
    return { ...this.viewport };
  }

  async setViewportSize(size: Viewport): Promise<void> {
    this.viewport = { width: size.width, height: size.height };
    await this.driver.setViewport(
      this.viewport,
      this.deviceScaleFactor,
      this.mobile,
    );
    // The resize lands with the next frame; resize listeners run before
    // it. With the page's scripts off no frame callback runs, so only
    // layout, which the next read forces, can follow the resize.
    if (this.scriptsEnabled) await this.driver.call(NEXT_FRAME, []);
  }

  async emulateMedia(options: MediaOptions = {}): Promise<void> {
    this.media = {
      media: options.media === undefined ? this.media.media : options.media,
      colorScheme:
        options.colorScheme === undefined
          ? this.media.colorScheme
          : options.colorScheme,
      reducedMotion:
        options.reducedMotion === undefined
          ? this.media.reducedMotion
          : options.reducedMotion,
      forcedColors:
        options.forcedColors === undefined
          ? this.media.forcedColors
          : options.forcedColors,
      contrast:
        options.contrast === undefined ? this.media.contrast : options.contrast,
    };
    await this.driver.emulateMedia(this.media);
  }

  async addInitScript<A>(
    script:
      | ((arg: A) => unknown)
      | string
      | { readonly path?: string; readonly content?: string },
    arg?: A,
  ): Promise<void> {
    const source =
      typeof script === "function"
        ? `(${script.toString()})(${arg === undefined ? "undefined" : JSON.stringify(arg)})`
        : typeof script === "string"
          ? script
          : (script.content ??
            (script.path ? await Bun.file(script.path).text() : ""));
    this.initScripts.push(await this.driver.addInitScript(source));
  }

  /**
   * Adds `window[name]` to the page, now and after it navigates: the page
   * calls it, `callback` runs here with the page and context first, and
   * the page's promise settles with what it returns or throws.
   */
  async exposeBinding(name: string, callback: BindingCallback): Promise<void> {
    if (this.ownBindings.has(name))
      throw new StatiusError(
        "ST_ALREADY_REGISTERED",
        `Function "${name}" has been already registered`,
      );
    if (this.owner.binding(name))
      throw new StatiusError(
        "ST_ALREADY_REGISTERED",
        `Function "${name}" has been already registered in the browser context`,
      );
    this.ownBindings.set(name, callback);
    await this.installBinding(name);
  }

  /** `exposeBinding` for a function that takes the page's arguments only. */
  async exposeFunction(
    name: string,
    callback: (...args: never[]) => unknown,
  ): Promise<void> {
    await this.exposeBinding(name, (_source, ...args) => callback(...args));
  }

  /** statius: whether `name` is exposed on this page itself. */
  hasBinding(name: string): boolean {
    return this.ownBindings.has(name);
  }

  /**
   * statius: installs `window[name]` for a function the page or its
   * context exposed; a held popup gets it in its first document only.
   */
  async installBinding(name: string, held = false): Promise<void> {
    this.bound ??= this.driver.addBinding(BINDING, (payload) => {
      const call = parseBindingCall(payload);
      if (call) void this.answerBinding(call);
    });
    await this.bound;
    const source = installSource(name);
    this.bindingScripts.set(name, await this.driver.addInitScript(source));
    if (!held) await this.driver.call(EVAL_SOURCE, [source]);
  }

  /**
   * statius: removes exposed functions, `names` or the page's own, from
   * the page and its later documents, so a test sharing it starts
   * without them.
   */
  async removeBindings(names?: readonly string[]): Promise<void> {
    const removed = names ?? [...this.ownBindings.keys()];
    for (const name of removed) {
      this.ownBindings.delete(name);
      const id = this.bindingScripts.get(name);
      if (id === undefined) continue;
      this.bindingScripts.delete(name);
      await this.driver.removeInitScript(id);
    }
    if (removed.length > 0 && !this.closed)
      await this.driver.call(REMOVE, [removed]);
  }

  private async answerBinding(call: BindingCall): Promise<void> {
    const callback =
      this.ownBindings.get(call.name) ?? this.owner.binding(call.name);
    let reply: Record<string, unknown>;
    try {
      if (!callback)
        throw new StatiusError(
          "ST_INTERNAL",
          `Function "${call.name}" is not exposed`,
        );
      const value: unknown = await callback(
        { page: this, context: this.contextRef() },
        ...fromPage<never[]>(call.args),
      );
      reply = settleWith({ ok: true, value });
    } catch (error) {
      reply = settleWith({ ok: false, error });
    }
    // The page may have navigated or closed since; its call is gone too.
    await this.driver
      .call(SETTLE, [call.doc, call.seq, reply])
      .catch(() => undefined);
  }

  /** statius: removes the added init scripts, and says if there were any. */
  async clearInitScripts(): Promise<boolean> {
    const ids = this.initScripts.splice(0);
    for (const id of ids) await this.driver.removeInitScript(id);
    return ids.length > 0;
  }

  async addStyleTag(options: {
    readonly content?: string;
    readonly path?: string;
    readonly url?: string;
  }): Promise<null> {
    const content = options.path
      ? await Bun.file(options.path).text()
      : (options.content ?? "");
    await this.driver.call(ADD_STYLE, [content, options.url ?? null]);
    return null;
  }

  async addScriptTag(options: {
    readonly content?: string;
    readonly path?: string;
    readonly url?: string;
  }): Promise<null> {
    if (options.url) {
      await this.driver.call(ADD_SCRIPT_URL, [options.url]);
      return null;
    }
    const content = options.path
      ? await Bun.file(options.path).text()
      : (options.content ?? "");
    await this.driver.call(EVAL_SOURCE, [content]);
    return null;
  }

  async screenshot(options: ScreenshotOptions = {}): Promise<Buffer> {
    // Playwright waits for web fonts before it captures.
    await this.driver.call(
      "function () { return document.fonts.ready.then(() => null); }",
      [],
    );
    const png = Buffer.from(
      await this.driver.screenshot(
        options.clip ?? null,
        options.fullPage ?? false,
      ),
    );
    if (options.path) writeFileSync(options.path, png);
    return png;
  }

  async bringToFront(): Promise<void> {}

  isClosed(): boolean {
    return this.closed;
  }

  async close(
    options: { readonly runBeforeUnload?: boolean } = {},
  ): Promise<void> {
    if (this.closed) return;
    if (!options.runBeforeUnload) this.closed = true;
    await this.driver.close(options.runBeforeUnload ?? false);
  }

  locator(selector: string, options?: FilterOptions): Locator {
    return new Locator(this.main, []).locator(selector, options);
  }
  getByTestId(id: string | RegExp): Locator {
    return new Locator(this.main, []).getByTestId(id);
  }
  getByRole(role: string, options?: RoleOptions): Locator {
    return new Locator(this.main, []).getByRole(role, options);
  }
  getByText(text: string | RegExp, options?: TextOptions): Locator {
    return new Locator(this.main, []).getByText(text, options);
  }
  getByLabel(text: string | RegExp, options?: TextOptions): Locator {
    return new Locator(this.main, []).getByLabel(text, options);
  }
  getByPlaceholder(text: string | RegExp, options?: TextOptions): Locator {
    return new Locator(this.main, []).getByPlaceholder(text, options);
  }
  getByAltText(text: string | RegExp, options?: TextOptions): Locator {
    return new Locator(this.main, []).getByAltText(text, options);
  }
  getByTitle(text: string | RegExp, options?: TextOptions): Locator {
    return new Locator(this.main, []).getByTitle(text, options);
  }
  frameLocator(selector: string): FrameLocator {
    return new FrameLocator(
      this.main,
      [{ kind: "frame", selector }],
      `frameLocator('${selector}')`,
    );
  }

  // Selector shorthands act on the first match, as Playwright's do.
  click(selector: string, options?: ClickOptions): Promise<void> {
    return this.locator(selector).first().click(options);
  }
  dblclick(selector: string, options?: ClickOptions): Promise<void> {
    return this.locator(selector).first().dblclick(options);
  }
  hover(selector: string, options?: ClickOptions): Promise<void> {
    return this.locator(selector).first().hover(options);
  }
  dragAndDrop(
    source: string,
    target: string,
    options?: DragOptions,
  ): Promise<void> {
    return this.locator(source)
      .first()
      .dragTo(this.locator(target).first(), options);
  }
  focus(selector: string): Promise<void> {
    return this.locator(selector).first().focus();
  }
  fill(selector: string, value: string): Promise<void> {
    return this.locator(selector).first().fill(value);
  }
  press(selector: string, key: string): Promise<void> {
    return this.locator(selector).first().press(key);
  }
  textContent(selector: string): Promise<string | null> {
    return this.locator(selector).first().textContent();
  }
  innerText(selector: string): Promise<string> {
    return this.locator(selector).first().innerText();
  }
  getAttribute(selector: string, name: string): Promise<string | null> {
    return this.locator(selector).first().getAttribute(name);
  }
  isVisible(selector: string): Promise<boolean> {
    return this.locator(selector).first().isVisible();
  }
  dispatchEvent(
    selector: string,
    type: string,
    init?: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    return this.locator(selector).first().dispatchEvent(type, init);
  }
  $eval<R, A = undefined, E extends Element = HTMLElement>(
    selector: string,
    fn: (element: E, arg: Unboxed<A>) => R,
    arg?: A,
  ): Promise<Awaited<R>> {
    return this.locator(selector).first().evaluate(fn, arg);
  }
  $$eval<R, A = undefined, E extends Element = HTMLElement>(
    selector: string,
    fn: (elements: E[], arg: Unboxed<A>) => R,
    arg?: A,
  ): Promise<Awaited<R>> {
    return this.locator(selector).evaluateAll(fn, arg);
  }

  async route(url: string | RegExp, handler: RouteHandler): Promise<void> {
    this.routes.unshift(routeEntry(url, handler, this.owner.baseUrl));
    await this.syncRoutes();
  }

  async unroute(url: string | RegExp, handler?: RouteHandler): Promise<void> {
    removeRoutes(this.routes, url, handler);
    await this.syncRoutes();
  }

  async unrouteAll(): Promise<void> {
    this.routes.length = 0;
    await this.syncRoutes();
  }

  /**
   * statius: routes requests while the page or its context has a route,
   * the page's first, as Playwright does; the context calls it when its
   * routes change.
   */
  async syncRoutes(): Promise<void> {
    const wanted = this.routes.length > 0 || this.owner.routes().length > 0;
    if (wanted === this.routing) return;
    this.routing = wanted;
    await this.driver.route(
      wanted
        ? (request) => decideRoute(request, this.routes, this.owner.routes())
        : null,
    );
  }

  async setExtraHTTPHeaders(
    headers: Readonly<Record<string, string>>,
  ): Promise<void> {
    this.extraHeaders = checkHeaders(headers);
    await this.syncHeaders();
  }

  /**
   * statius: sends the context's extra headers with the page's over
   * them, as Playwright merges them; the context calls it when its
   * headers change.
   */
  async syncHeaders(): Promise<void> {
    await this.driver.setExtraHeaders(
      mergeHeaders(this.owner.extraHTTPHeaders(), this.extraHeaders),
    );
  }

  async setOffline(offline: boolean): Promise<void> {
    if (offline === this.offline) return;
    this.offline = offline;
    await this.driver.setOffline(offline);
  }

  private storage(kind: "localStorage" | "sessionStorage"): StorageArea {
    const call = (method: string, ...args: string[]): Promise<unknown> =>
      this.driver.call(
        "function (kind, method, args) { return window[kind][method](...args); }",
        [kind, method, args],
      );
    return {
      getItem: async (key) => {
        const value = await call("getItem", key);
        return typeof value === "string" ? value : null;
      },
      setItem: async (key, value) => {
        await call("setItem", key, value);
      },
      removeItem: async (key) => {
        await call("removeItem", key);
      },
      clear: async () => {
        await call("clear");
      },
    };
  }

  /** statius: throws unless the context has touch, as Playwright does. */
  requireTouch(): void {
    if (!this.hasTouch)
      throw new StatiusError(
        "ST_INVALID_ARGUMENT",
        "The page does not support tap. Use hasTouch context option to enable touch support.",
      );
  }

  /** Holds `modifiers` down while `action` runs. */
  async withModifiers(
    modifiers: readonly Modifier[] | undefined,
    action: () => Promise<void>,
  ): Promise<void> {
    const keys = (modifiers ?? []).map(toKeyName);
    for (const key of keys) await this.keyboard.down(key);
    try {
      await action();
    } finally {
      for (const key of keys.reverse()) await this.keyboard.up(key);
    }
  }
}

// compat: Playwright waits for a sheet's load event, a task later even
// for inline CSS. This waits a frame too, since Chrome restyles the
// viewport's scrollbar there.
const ADD_STYLE = `function (content, url) {
  return new Promise((resolve, reject) => {
    if (url) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = url;
      link.onload = () => resolve(null);
      link.onerror = reject;
      document.head.append(link);
      return;
    }
    const style = document.createElement("style");
    style.textContent = content;
    style.onload = () => requestAnimationFrame(() => resolve(null));
    style.onerror = reject;
    document.head.append(style);
  });
}`;

const ADD_SCRIPT_URL = `function (src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = () => resolve(null);
    script.onerror = reject;
    document.head.append(script);
  });
}`;

const WITH_ELEMENT = (fnSource: string): string =>
  `function (steps, desc, arg) { const el = window.__statius.resolveOne(steps, desc); if (!el) return { missing: true }; return Promise.resolve((${fnSource})(el, ${REVIVE}(arg))).then((v) => ({ v: (${SERIALIZE})(v) })); }`;

const WITH_ELEMENTS = (fnSource: string): string =>
  `function (steps, arg) { return Promise.resolve((${fnSource})(window.__statius.resolve(steps), ${REVIVE}(arg))).then(${SERIALIZE}); }`;

// compat: as Playwright does, a fill sets the value of the inputs no
// keyboard could type into (date, color, range), and selects any other
// field's text so typing replaces it. A field it can't edit throws, so
// the caller waits: the text would go to whatever has focus.
const FILL = `function (el, { value, force }) {
  const page = window.__statius;
  const isField = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
  if (!isField && !el.isContentEditable) throw new Error("not an <input>, <textarea> or [contenteditable]");
  if (!force) {
    if (!page.isVisible(el)) throw new Error("not visible");
    if (page.isDisabled(el)) throw new Error("not enabled");
    if (!page.isEditable(el)) throw new Error("not editable");
  }
  const setTypes = ["date", "time", "datetime-local", "month", "week", "color", "range"];
  if (el.tagName === "INPUT" && setTypes.includes(el.type)) {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return "set";
  }
  el.focus();
  if (isField) el.select();
  else {
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  return "type";
}`;

const DISPATCH_EVENT = `function (el, [type, init]) {
  const base = { bubbles: true, cancelable: true, composed: true, ...init };
  const is = (...prefixes) => prefixes.some((p) => type.startsWith(p));
  let event;
  if (is("pointer")) event = new PointerEvent(type, base);
  else if (is("click", "dblclick", "mouse", "contextmenu", "auxclick")) event = new MouseEvent(type, base);
  else if (is("key")) event = new KeyboardEvent(type, base);
  else if (is("focus", "blur")) event = new FocusEvent(type, base);
  else if (is("drag", "drop")) event = new DragEvent(type, base);
  else if (type === "wheel") event = new WheelEvent(type, base);
  else event = new Event(type, base);
  el.dispatchEvent(event);
}`;

const SET_INPUT_FILES = `function (input, items) {
  const transfer = new DataTransfer();
  for (const item of items) {
    const bytes = Uint8Array.from(atob(item.data), (c) => c.charCodeAt(0));
    transfer.items.add(new File([bytes], item.name, { type: item.mimeType }));
  }
  input.files = transfer.files;
  input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}`;

// compat: as Playwright does, a missing or disabled option throws before
// the selection changes, so the caller waits for it, and a single select
// takes the first option any choice names.
const SELECT_OPTION = `function (el, wanted) {
  if (el.tagName !== "SELECT") throw new Error("not a <select>");
  const flat = (text) => text.replace(/\\s+/g, " ").trim();
  const names = (label, option) => flat(label) === flat(option.label);
  const picked = [];
  let left = wanted;
  for (const [i, option] of [...el.options].entries()) {
    const isWanted = ({ text, value, label, index }) =>
      (text === undefined || text === option.value || names(text, option)) &&
      (value === undefined || value === option.value) &&
      (label === undefined || names(label, option)) &&
      (index === undefined || index === i);
    if (!left.some(isWanted)) continue;
    if (window.__statius.isDisabled(option)) throw new Error("the option is not enabled");
    picked.push(option);
    left = el.multiple ? left.filter((want) => !isWanted(want)) : [];
    if (left.length === 0) break;
  }
  if (left.length > 0) throw new Error("no option " + left.map((want) => JSON.stringify(want.text ?? want)).join(", "));
  el.selectedIndex = -1;
  for (const option of picked) option.selected = true;
  el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return picked.map((option) => option.value);
}`;

const SELECT_TEXT = `function (el) {
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") { el.select(); return; }
  const range = document.createRange();
  range.selectNodeContents(el);
  getSelection()?.removeAllRanges();
  getSelection()?.addRange(range);
}`;

export interface OptionChoice {
  readonly value?: string;
  readonly label?: string;
  readonly index?: number;
}

/**
 * Playwright's `Locator`: a query that resolves in the page each time
 * it's used.
 */
// eslint-disable-next-line no-restricted-syntax -- Playwright's Locator is a class users chain and `expect` checks by identity
export class Locator {
  readonly pageRef: Page;
  /** statius: the frame whose document the locator resolves in. */
  readonly frameRef: Frame;
  readonly steps: readonly Step[];
  readonly description: string;

  constructor(frame: Frame, steps: readonly Step[], description = "locator") {
    this.pageRef = frame.page();
    this.frameRef = frame;
    this.steps = steps;
    this.description = description;
  }

  page(): Page {
    return this.pageRef;
  }

  toString(): string {
    return this.description;
  }

  private with(step: Step, description: string): Locator {
    const prefix = this.steps.length ? `${this.description}.` : "";
    return new Locator(
      this.frameRef,
      [...this.steps, step],
      `${prefix}${description}`,
    );
  }

  locator(selector: string | Locator, options?: FilterOptions): Locator {
    const next =
      typeof selector === "string"
        ? this.with({ kind: "css", selector }, `locator('${selector}')`)
        : new Locator(
            this.frameRef,
            [...this.steps, ...selector.steps],
            `${this.description}.locator(${selector.description})`,
          );
    return options ? next.filter(options) : next;
  }
  getByTestId(id: string | RegExp): Locator {
    return this.with(
      {
        kind: "testid",
        id: toTextMatch(id),
        attribute: this.pageRef.testIdAttribute(),
      },
      `getByTestId(${describeMatch(id)})`,
    );
  }
  getByRole(role: string, options: RoleOptions = {}): Locator {
    const { name, ...rest } = options;
    return this.with(
      {
        kind: "role",
        role,
        ...rest,
        ...(name === undefined ? {} : { name: toTextMatch(name) }),
      },
      `getByRole('${role}'${name === undefined ? "" : `, { name: ${describeMatch(name)} }`})`,
    );
  }
  private byText(
    kind: "text" | "label" | "placeholder" | "alt" | "title",
    method: string,
    match: string | RegExp,
    options: TextOptions,
  ): Locator {
    return this.with(
      {
        kind,
        text: toTextMatch(match),
        ...(options.exact === undefined ? {} : { exact: options.exact }),
      },
      `${method}(${describeMatch(match)})`,
    );
  }
  getByText(text: string | RegExp, options: TextOptions = {}): Locator {
    return this.byText("text", "getByText", text, options);
  }
  getByLabel(text: string | RegExp, options: TextOptions = {}): Locator {
    return this.byText("label", "getByLabel", text, options);
  }
  getByPlaceholder(text: string | RegExp, options: TextOptions = {}): Locator {
    return this.byText("placeholder", "getByPlaceholder", text, options);
  }
  getByAltText(text: string | RegExp, options: TextOptions = {}): Locator {
    return this.byText("alt", "getByAltText", text, options);
  }
  getByTitle(text: string | RegExp, options: TextOptions = {}): Locator {
    return this.byText("title", "getByTitle", text, options);
  }
  first(): Locator {
    return this.with({ kind: "nth", n: 0 }, "first()");
  }
  last(): Locator {
    return this.with({ kind: "nth", n: -1 }, "last()");
  }
  nth(n: number): Locator {
    return this.with({ kind: "nth", n }, `nth(${n})`);
  }
  filter(options: FilterOptions): Locator {
    return this.with(
      {
        kind: "filter",
        ...(options.hasText === undefined
          ? {}
          : { hasText: toTextMatch(options.hasText) }),
        ...(options.hasNotText === undefined
          ? {}
          : { hasNotText: toTextMatch(options.hasNotText) }),
        ...(options.has ? { has: [...options.has.steps] } : {}),
        ...(options.hasNot ? { hasNot: [...options.hasNot.steps] } : {}),
        ...(options.visible === undefined ? {} : { visible: options.visible }),
      },
      "filter(…)",
    );
  }
  and(other: Locator): Locator {
    return this.with(
      { kind: "and", steps: [...other.steps] },
      `and(${other.description})`,
    );
  }
  or(other: Locator): Locator {
    return this.with(
      { kind: "or", steps: [...other.steps] },
      `or(${other.description})`,
    );
  }
  contentFrame(): FrameLocator {
    return new FrameLocator(
      this.frameRef,
      [...this.steps, { kind: "frame" }],
      `${this.description}.contentFrame()`,
    );
  }
  frameLocator(selector: string): FrameLocator {
    return new FrameLocator(
      this.frameRef,
      [...this.steps, { kind: "frame", selector }],
      `${this.description}.frameLocator('${selector}')`,
    );
  }

  /**
   * Evaluates `fnSource(element, arg)` once the locator resolves to
   * one element.
   */
  private async withElement(
    fnSource: string,
    arg: unknown,
    timeoutMs = ACTION_TIMEOUT_MS,
  ): Promise<unknown> {
    let value: unknown;
    await poll(
      async () => {
        const reply = await this.frameRef.call(WITH_ELEMENT(fnSource), [
          this.steps,
          this.description,
          toPageArg(arg),
        ]);
        if (!isRecord(reply) || reply.missing === true) return false;
        value = deserialize(reply.v);
        return true;
      },
      timeoutMs,
      `waiting for ${this.description}`,
    );
    return value;
  }

  // compat: the second overload keeps a locator assignable to an
  // interface that declares `fn: (element, arg: A) => R`.
  evaluate<R, A = undefined, E extends Element = HTMLElement>(
    fn: (element: E, arg: Unboxed<A>) => R,
    arg?: A,
    options?: TimeoutOptions,
  ): Promise<Awaited<R>>;
  evaluate<R, A = undefined, E extends Element = HTMLElement>(
    fn: (element: E, arg: A) => R,
    arg?: A,
    options?: TimeoutOptions,
  ): Promise<Awaited<R>>;
  async evaluate<R, A = undefined, E extends Element = HTMLElement>(
    fn: (element: E, arg: Unboxed<A>) => R,
    arg?: A,
    options: TimeoutOptions = {},
  ): Promise<Awaited<R>> {
    return fromPage<Awaited<R>>(
      await this.withElement(toFunctionSource(fn), arg, options.timeout),
    );
  }

  evaluateAll<R, A = undefined, E extends Element = HTMLElement>(
    fn: (elements: E[], arg: Unboxed<A>) => R,
    arg?: A,
  ): Promise<Awaited<R>>;
  evaluateAll<R, A = undefined, E extends Element = HTMLElement>(
    fn: (elements: E[], arg: A) => R,
    arg?: A,
  ): Promise<Awaited<R>>;
  async evaluateAll<R, A = undefined, E extends Element = HTMLElement>(
    fn: (elements: E[], arg: Unboxed<A>) => R,
    arg?: A,
  ): Promise<Awaited<R>> {
    const value = await this.frameRef.call(
      WITH_ELEMENTS(toFunctionSource(fn)),
      [this.steps, toPageArg(arg)],
    );
    return fromPage<Awaited<R>>(deserialize(value));
  }

  /**
   * Waits for the locator to resolve to one element and evaluates
   * `fn(element, arg)`, holding what it returns.
   */
  async evaluateHandle<R, A = undefined, E extends Element = HTMLElement>(
    fn: (element: E, arg: Unboxed<A>) => R,
    arg?: A,
    options: TimeoutOptions = {},
  ): Promise<JSHandle<Awaited<R>>> {
    const id = handleId();
    const reply = await this.withElement(
      `(el, arg) => Promise.resolve((${toFunctionSource(fn)})(el, arg[1])).then((v) => (${HOLD_ELEMENT})(v, arg[0]))`,
      [id, arg],
      options.timeout,
    );
    return fromPage<JSHandle<Awaited<R>>>(handleFor(this.frameRef, id, reply));
  }

  /** Waits for the locator to resolve to one element, and holds it. */
  async elementHandle(
    options: TimeoutOptions = {},
  ): Promise<ElementHandle<HTMLElement | SVGElement>> {
    const id = handleId();
    const reply = await this.withElement(HOLD_ELEMENT, id, options.timeout);
    return fromPage<ElementHandle<HTMLElement | SVGElement>>(
      handleFor(this.frameRef, id, reply),
    );
  }

  /** Holds every element the locator resolves to now. */
  async elementHandles(): Promise<ElementHandle<HTMLElement | SVGElement>[]> {
    const base = handleId();
    const replies = await this.frameRef.call(WITH_ELEMENTS(HOLD_ELEMENTS), [
      this.steps,
      base,
    ]);
    return (Array.isArray(replies) ? replies : []).map((reply, i) =>
      fromPage<ElementHandle<HTMLElement | SVGElement>>(
        handleFor(this.frameRef, `${base}.${String(i)}`, reply),
      ),
    );
  }

  async count(): Promise<number> {
    const value = await this.frameRef.call(
      "function (steps) { return window.__statius.resolve(steps).length; }",
      [this.steps],
    );
    return typeof value === "number" ? value : 0;
  }

  async all(): Promise<Locator[]> {
    const count = await this.count();
    return Array.from({ length: count }, (_, i) => this.nth(i));
  }

  allTextContents(): Promise<string[]> {
    return this.evaluateAll((elements: Element[]) =>
      elements.map((el) => el.textContent ?? ""),
    );
  }
  allInnerTexts(): Promise<string[]> {
    return this.evaluateAll((elements: HTMLElement[]) =>
      elements.map((el) => el.innerText),
    );
  }
  textContent(options?: TimeoutOptions): Promise<string | null> {
    return this.evaluate((el: Element) => el.textContent, undefined, options);
  }
  innerText(options?: TimeoutOptions): Promise<string> {
    return this.evaluate((el: HTMLElement) => el.innerText, undefined, options);
  }
  innerHTML(options?: TimeoutOptions): Promise<string> {
    return this.evaluate((el: Element) => el.innerHTML, undefined, options);
  }
  getAttribute(name: string, options?: TimeoutOptions): Promise<string | null> {
    return this.evaluate(
      (el: Element, attribute: string) => el.getAttribute(attribute),
      name,
      options,
    );
  }
  inputValue(options?: TimeoutOptions): Promise<string> {
    return this.evaluate(
      (el: HTMLInputElement) => el.value,
      undefined,
      options,
    );
  }
  async boundingBox(options: TimeoutOptions = {}): Promise<Box | null> {
    const box = await this.withElement(
      "(el) => window.__statius.boundingBox(el)",
      undefined,
      options.timeout,
    );
    const x = number(box, "x");
    const y = number(box, "y");
    const width = number(box, "width");
    const height = number(box, "height");
    if (x === undefined || y === undefined) return null;
    const offset = await this.frameRef.offset();
    return {
      x: x + offset.x,
      y: y + offset.y,
      width: width ?? 0,
      height: height ?? 0,
    };
  }
  async ariaSnapshot(options: TimeoutOptions = {}): Promise<string> {
    return String(
      await this.withElement(
        "(el) => window.__statius.ariaSnapshot(el)",
        undefined,
        options.timeout,
      ),
    );
  }
  async isChecked(): Promise<boolean> {
    return (
      (await this.withElement(
        "(el) => window.__statius.checkedState(el)",
        undefined,
      )) === true
    );
  }
  async isDisabled(): Promise<boolean> {
    return (
      (await this.withElement(
        "(el) => window.__statius.isDisabled(el)",
        undefined,
      )) === true
    );
  }
  async isEnabled(): Promise<boolean> {
    return !(await this.isDisabled());
  }
  async isEditable(): Promise<boolean> {
    return (
      (await this.withElement(
        `(el) => !el.disabled && !el.readOnly && el.getAttribute("aria-readonly") !== "true"`,
        undefined,
      )) === true
    );
  }
  async isVisible(): Promise<boolean> {
    return (
      (await this.frameRef.call(
        "function (steps, desc) { const el = window.__statius.resolveOne(steps, desc); return !!el && window.__statius.isVisible(el); }",
        [this.steps, this.description],
      )) === true
    );
  }
  async isHidden(): Promise<boolean> {
    return !(await this.isVisible());
  }

  async waitFor(
    options: TimeoutOptions & { readonly state?: WaitState } = {},
  ): Promise<void> {
    const state = options.state ?? "visible";
    await poll(
      async () => {
        const reply = await this.frameRef.call(
          "function (steps) { const all = window.__statius.resolve(steps); return { n: all.length, visible: all.length === 1 && window.__statius.isVisible(all[0]) }; }",
          [this.steps],
        );
        const count = number(reply, "n") ?? 0;
        const visible = isRecord(reply) && reply.visible === true;
        if (count > 1 && state !== "detached")
          throw new StatiusError(
            "ST_STRICT_MODE_VIOLATION",
            `strict mode violation: ${this.description} resolved to ${count} elements`,
          );
        if (state === "attached") return count === 1;
        if (state === "detached") return count === 0;
        if (state === "visible") return visible;
        return !visible;
      },
      options.timeout ?? ACTION_TIMEOUT_MS,
      `${this.description}.waitFor(${state})`,
    );
  }

  /**
   * Waits until the element can take a pointer action, and returns
   * the point.
   */
  private async actionPoint(
    options: ClickOptions & { readonly enabled?: boolean },
  ): Promise<{ readonly x: number; readonly y: number }> {
    let point: { x: number; y: number } | undefined;
    const timeoutMs = options.timeout ?? ACTION_TIMEOUT_MS;
    const deadline = nowMs() + timeoutMs;
    await poll(
      async () => {
        const reply = await this.frameRef.engine<unknown>(
          "actionPointUntil",
          this.steps,
          this.description,
          {
            force: options.force ?? false,
            position: options.position ?? null,
            enabled: options.enabled ?? false,
            // STATIUS_QUIET=0 waits two frames before every action, as
            // Playwright does.
            quiet: processEnv().STATIUS_QUIET !== "0",
          },
          this.pageRef.inPageWaitMs(deadline - nowMs()),
        );
        const x = number(reply, "x");
        const y = number(reply, "y");
        if (
          !isRecord(reply) ||
          reply.ok !== true ||
          x === undefined ||
          y === undefined
        )
          throw inPageError(
            text(reply, "reason") ?? text(reply, "error") ?? "not actionable",
            "ST_NOT_ACTIONABLE",
          );
        point = { x, y };
        return true;
      },
      timeoutMs,
      `waiting for ${this.description} to be actionable`,
    );
    if (!point)
      throw new StatiusError(
        "ST_NOT_ACTIONABLE",
        `${this.description}: no action point`,
      );
    const offset = await this.frameRef.offset();
    return { x: point.x + offset.x, y: point.y + offset.y };
  }

  async click(options: ClickOptions = {}): Promise<void> {
    const { x, y } = await this.actionPoint({ ...options, enabled: true });
    if (options.trial) return;
    await this.pageRef.withModifiers(options.modifiers, () =>
      this.pageRef.mouse.click(x, y, {
        ...(options.button === undefined ? {} : { button: options.button }),
        ...(options.clickCount === undefined
          ? {}
          : { clickCount: options.clickCount }),
        ...(options.delay === undefined ? {} : { delay: options.delay }),
      }),
    );
  }
  dblclick(options: ClickOptions = {}): Promise<void> {
    return this.click({ ...options, clickCount: 2 });
  }
  async tap(options: ClickOptions = {}): Promise<void> {
    this.pageRef.requireTouch();
    const { x, y } = await this.actionPoint({ ...options, enabled: true });
    if (options.trial) return;
    await this.pageRef.withModifiers(options.modifiers, () =>
      this.pageRef.touchscreen.tap(x, y),
    );
  }
  async hover(options: ClickOptions = {}): Promise<void> {
    const { x, y } = await this.actionPoint(options);
    if (options.trial) return;
    await this.pageRef.withModifiers(options.modifiers, () =>
      this.pageRef.mouse.move(x, y),
    );
  }
  /**
   * Presses the mouse on this element, moves it to `target` and releases
   * it there; a draggable source drags with HTML5 drag and drop.
   */
  async dragTo(target: Locator, options: DragOptions = {}): Promise<void> {
    if (target.pageRef !== this.pageRef)
      throw new StatiusError(
        "ST_INVALID_ARGUMENT",
        `${this.description}.dragTo: the target is on another page`,
      );
    const mouse = this.pageRef.mouse;
    const deadline = nowMs() + (options.timeout ?? ACTION_TIMEOUT_MS);
    const from = await this.actionPoint({
      ...(options.force === undefined ? {} : { force: options.force }),
      ...(options.sourcePosition ? { position: options.sourcePosition } : {}),
      timeout: deadline - nowMs(),
    });
    if (!options.trial) {
      await mouse.move(from.x, from.y);
      await mouse.down();
    }
    // compat: a target that never becomes actionable leaves the button
    // held, as Playwright's does.
    const to = await target.actionPoint({
      ...(options.force === undefined ? {} : { force: options.force }),
      ...(options.targetPosition ? { position: options.targetPosition } : {}),
      timeout: Math.max(0, deadline - nowMs()),
    });
    if (options.trial) return;
    await mouse.move(to.x, to.y, {
      ...(options.steps === undefined ? {} : { steps: options.steps }),
    });
    await mouse.up();
  }
  async focus(options?: TimeoutOptions): Promise<void> {
    await this.evaluate((el: HTMLElement) => el.focus(), undefined, options);
  }
  async blur(options?: TimeoutOptions): Promise<void> {
    await this.evaluate((el: HTMLElement) => el.blur(), undefined, options);
  }
  async scrollIntoViewIfNeeded(options: TimeoutOptions = {}): Promise<void> {
    await this.withElement(
      "(el) => el.scrollIntoViewIfNeeded?.(true)",
      undefined,
      options.timeout,
    );
  }
  async fill(
    value: string,
    options: TimeoutOptions & { readonly force?: boolean } = {},
  ): Promise<void> {
    const mode = await this.withElement(
      FILL,
      { value, force: options.force ?? false },
      options.timeout,
    );
    if (mode === "set") return;
    if (value) await this.pageRef.keyboard.insertText(value);
    else
      await this.frameRef.call(
        "function () { document.execCommand('delete'); }",
        [],
      );
  }
  clear(options?: TimeoutOptions): Promise<void> {
    return this.fill("", options);
  }
  async press(
    key: string,
    options: TimeoutOptions & { readonly delay?: number } = {},
  ): Promise<void> {
    await this.focus(options);
    await this.pageRef.keyboard.press(key, options);
  }
  async pressSequentially(
    value: string,
    options: TimeoutOptions & { readonly delay?: number } = {},
  ): Promise<void> {
    await this.focus(options);
    await this.pageRef.keyboard.type(value, options);
  }
  type(
    value: string,
    options?: TimeoutOptions & { readonly delay?: number },
  ): Promise<void> {
    return this.pressSequentially(value, options);
  }
  async setChecked(
    checked: boolean,
    options: ClickOptions = {},
  ): Promise<void> {
    if ((await this.isChecked()) === checked) return;
    await this.click(options);
    if ((await this.isChecked()) !== checked)
      throw new StatiusError(
        "ST_NOT_ACTIONABLE",
        `${this.description}: clicking did not change its checked state`,
      );
  }
  check(options?: ClickOptions): Promise<void> {
    return this.setChecked(true, options);
  }
  uncheck(options?: ClickOptions): Promise<void> {
    return this.setChecked(false, options);
  }
  async selectOption(
    values: string | OptionChoice | readonly (string | OptionChoice)[],
    options: TimeoutOptions = {},
  ): Promise<string[]> {
    const list = (Array.isArray(values) ? values : [values]).map(
      (value: string | OptionChoice) =>
        typeof value === "string" ? { text: value } : value,
    );
    const picked = await this.withElement(SELECT_OPTION, list, options.timeout);
    return Array.isArray(picked) ? picked.map(String) : [];
  }
  async selectText(options: TimeoutOptions = {}): Promise<void> {
    await this.withElement(SELECT_TEXT, undefined, options.timeout);
  }
  async dispatchEvent(
    type: string,
    init: Readonly<Record<string, unknown>> = {},
  ): Promise<void> {
    await this.withElement(DISPATCH_EVENT, [type, init]);
  }
  async setInputFiles(files: FileInput): Promise<void> {
    // As Playwright does: build the files in the page, assign them through
    // a DataTransfer, then fire input and change.
    await this.withElement(
      SET_INPUT_FILES,
      toFileWire(readFilePayloads(files)),
    );
  }
  async screenshot(options: { readonly path?: string } = {}): Promise<Buffer> {
    await this.scrollIntoViewIfNeeded();
    const box = await this.boundingBox();
    if (!box)
      throw new StatiusError(
        "ST_NOT_ACTIONABLE",
        `${this.description} is not visible`,
      );
    return this.pageRef.screenshot({ ...options, clip: box });
  }
  async highlight(): Promise<void> {}
}

// A failing matcher shows a page as its URL and a locator as its
// selector, as Playwright's does, not every field. Set on the prototypes,
// since a computed method name fails isolatedDeclarations.
Object.defineProperty(Page.prototype, Bun.inspect.custom, {
  value(this: Page): string {
    return `Page(${this.url()})`;
  },
});
Object.defineProperty(Locator.prototype, Bun.inspect.custom, {
  value(this: Locator): string {
    return this.description;
  },
});

/**
 * Playwright's FrameLocator, for same-origin iframes: its locators resolve
 * inside the frame's document.
 */
// eslint-disable-next-line no-restricted-syntax -- Playwright's FrameLocator is a class users chain
export class FrameLocator {
  private readonly root: Locator;
  constructor(frame: Frame, steps: readonly Step[], description: string) {
    this.root = new Locator(frame, steps, description);
  }
  owner(): Locator {
    const steps = this.root.steps.slice(0, -1);
    const last = this.root.steps.at(-1);
    // A `frameLocator(selector)`'s iframe is what the selector picks; a
    // `contentFrame()`'s is the elements before it.
    if (last?.kind === "frame" && last.selector !== undefined)
      steps.push({ kind: "css", selector: last.selector });
    return new Locator(
      this.root.frameRef,
      steps,
      `${this.root.description}.owner()`,
    );
  }
  locator(selector: string | Locator, options?: FilterOptions): Locator {
    return this.root.locator(selector, options);
  }
  getByTestId(id: string | RegExp): Locator {
    return this.root.getByTestId(id);
  }
  getByRole(role: string, options?: RoleOptions): Locator {
    return this.root.getByRole(role, options);
  }
  getByText(text: string | RegExp, options?: TextOptions): Locator {
    return this.root.getByText(text, options);
  }
  getByLabel(text: string | RegExp, options?: TextOptions): Locator {
    return this.root.getByLabel(text, options);
  }
  frameLocator(selector: string): FrameLocator {
    return this.root.frameLocator(selector);
  }
}

// A cross-origin parent hides its iframes but not its window's frame
// list, so the child finds itself there by index.
const FRAME_INDEX = `function () {
  const parent = window.parent;
  for (let i = 0; i < parent.length; i++) if (parent[i] === window) return i;
  return -1;
}`;

// Input goes to the page's viewport, so a frame's point gains where its
// iframe's content box sits in the parent.
const FRAME_BOX = `function (index) {
  const child = window[index];
  for (const el of document.querySelectorAll("iframe, frame")) {
    if (el.contentWindow !== child) continue;
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return {
      x: box.x + el.clientLeft + parseFloat(style.paddingLeft),
      y: box.y + el.clientTop + parseFloat(style.paddingTop),
    };
  }
  return null;
}`;

const ENGINE_MISSING = "__statiusEngineMissing";

// Runs a call only once the document has the page engine: a frame's
// document can start before its init scripts reach it.
const WITH_ENGINE = (fnSource: string): string =>
  `function (...args) { if (typeof window.__statius !== "object") return "${ENGINE_MISSING}"; return (${fnSource}).apply(this, args); }`;

/**
 * Playwright's `Frame`: the page's main frame, or an iframe's,
 * cross-origin ones included. Each call runs in the document the frame
 * shows then.
 */
// eslint-disable-next-line no-restricted-syntax -- Playwright's Frame is a class users chain and compare by identity
export class Frame {
  private readonly pageRef: Page;
  /** The driver's id; null for the main frame, which follows the page. */
  private readonly id: string | null;
  private last: FrameInfo | null = null;

  constructor(page: Page, id: string | null) {
    this.pageRef = page;
    this.id = id;
  }

  page(): Page {
    return this.pageRef;
  }

  private info(): FrameInfo | null {
    if (this.pageRef.isClosed()) return null;
    const infos = this.pageRef.driver.frames();
    const info =
      infos.find((frame) =>
        this.id === null ? frame.parentId === null : frame.id === this.id,
      ) ?? null;
    if (info) this.last = info;
    return info;
  }

  name(): string {
    return (this.info() ?? this.last)?.name ?? "";
  }

  url(): string {
    if (this.id === null) return this.pageRef.url();
    return (this.info() ?? this.last)?.url ?? "";
  }

  isDetached(): boolean {
    return this.info() === null;
  }

  parentFrame(): Frame | null {
    const info = this.info();
    if (!info || info.parentId === null) return null;
    const parent = this.pageRef.driver
      .frames()
      .find((frame) => frame.id === info.parentId);
    return parent ? this.pageRef.frameOf(parent) : null;
  }

  childFrames(): Frame[] {
    const info = this.info();
    if (!info) return [];
    return this.pageRef.driver
      .frames()
      .filter((frame) => frame.parentId === info.id)
      .map((frame) => this.pageRef.frameOf(frame));
  }

  /** statius: runs `functionSource` in the frame's document. */
  async call(
    functionSource: string,
    args: readonly unknown[],
  ): Promise<unknown> {
    const { id } = this;
    if (id === null) return this.pageRef.driver.call(functionSource, args);
    const driver = this.pageRef.driver;
    const wrapped = WITH_ENGINE(functionSource);
    const reply = await driver.callInFrame(id, wrapped, args);
    if (reply !== ENGINE_MISSING) return reply;
    await driver.callInFrame(id, EVAL_SOURCE, [
      await this.pageRef.engineSource(),
    ]);
    return driver.callInFrame(id, functionSource, args);
  }

  /** statius: calls the page engine's `name` in the frame's document. */
  async engine<T>(name: string, ...args: readonly unknown[]): Promise<T> {
    return fromPage<T>(await this.call(ENGINE_CALL, [name, ...args]));
  }

  /**
   * statius: where the frame's viewport sits in the page's, which the
   * pointer events need.
   */
  async offset(): Promise<{ readonly x: number; readonly y: number }> {
    if (this.id === null) return { x: 0, y: 0 };
    const parent = this.parentFrame();
    if (!parent)
      throw new StatiusError(
        "ST_FRAME_DETACHED",
        "the frame has been detached",
      );
    const index = await this.call(FRAME_INDEX, []);
    const box = await parent.call(FRAME_BOX, [index]);
    const x = number(box, "x");
    const y = number(box, "y");
    if (x === undefined || y === undefined)
      throw new StatiusError(
        "ST_FRAME_DETACHED",
        "the frame's iframe is not in its parent",
      );
    const above = await parent.offset();
    return { x: above.x + x, y: above.y + y };
  }

  // compat: the first overload types a handle argument as the object it
  // holds, as Playwright's do; the second keeps a page assignable to an
  // interface that declares `fn: (arg: A) => R`.
  evaluate<R, A = undefined>(
    fn: ((arg: Unboxed<A>) => R) | string,
    arg?: A,
  ): Promise<Awaited<R>>;
  evaluate<R, A = undefined>(
    fn: ((arg: A) => R) | string,
    arg?: A,
  ): Promise<Awaited<R>>;
  async evaluate<R, A = undefined>(
    fn: ((arg: Unboxed<A>) => R) | string,
    arg?: A,
  ): Promise<Awaited<R>> {
    if (typeof fn === "string")
      return fromPage<Awaited<R>>(await this.call(EVAL_SOURCE, [fn]));
    const value = await this.call(
      `function (arg) { return Promise.resolve((${toFunctionSource(fn)})(${REVIVE}(arg))).then(${SERIALIZE}); }`,
      [toPageArg(arg)],
    );
    return fromPage<Awaited<R>>(deserialize(value));
  }

  async evaluateHandle<R, A = undefined>(
    fn: ((arg: Unboxed<A>) => R) | string,
    arg?: A,
  ): Promise<JSHandle<Awaited<R>>> {
    return fromPage<JSHandle<Awaited<R>>>(await evaluateHandle(this, fn, arg));
  }

  async title(): Promise<string> {
    return String(
      await this.call("function () { return document.title; }", []),
    );
  }

  async content(): Promise<string> {
    return String(
      await this.call(
        "function () { return document.documentElement.outerHTML; }",
        [],
      ),
    );
  }

  async waitForLoadState(
    state: "load" | "domcontentloaded" | "networkidle" = "load",
    options: TimeoutOptions = {},
  ): Promise<void> {
    // compat: "networkidle" waits for load, as the page's does.
    await poll(
      async () =>
        (await this.call(LOAD_STATE, [
          state === "domcontentloaded" ? "interactive" : "complete",
        ])) === true,
      options.timeout ?? ACTION_TIMEOUT_MS,
      `waitForLoadState("${state}")`,
    );
  }

  async waitForSelector(
    selector: string,
    options: TimeoutOptions & { readonly state?: WaitState } = {},
  ): Promise<null> {
    await this.locator(selector).waitFor({
      state: options.state ?? "visible",
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
    return null;
  }

  locator(selector: string, options?: FilterOptions): Locator {
    return new Locator(this, []).locator(selector, options);
  }
  getByTestId(id: string | RegExp): Locator {
    return new Locator(this, []).getByTestId(id);
  }
  getByRole(role: string, options?: RoleOptions): Locator {
    return new Locator(this, []).getByRole(role, options);
  }
  getByText(text: string | RegExp, options?: TextOptions): Locator {
    return new Locator(this, []).getByText(text, options);
  }
  getByLabel(text: string | RegExp, options?: TextOptions): Locator {
    return new Locator(this, []).getByLabel(text, options);
  }
  getByPlaceholder(text: string | RegExp, options?: TextOptions): Locator {
    return new Locator(this, []).getByPlaceholder(text, options);
  }
  getByAltText(text: string | RegExp, options?: TextOptions): Locator {
    return new Locator(this, []).getByAltText(text, options);
  }
  getByTitle(text: string | RegExp, options?: TextOptions): Locator {
    return new Locator(this, []).getByTitle(text, options);
  }
  frameLocator(selector: string): FrameLocator {
    return new FrameLocator(
      this,
      [{ kind: "frame", selector }],
      `frameLocator('${selector}')`,
    );
  }

  // Selector shorthands act on the first match, as Playwright's do.
  click(selector: string, options?: ClickOptions): Promise<void> {
    return this.locator(selector).first().click(options);
  }
  fill(selector: string, value: string): Promise<void> {
    return this.locator(selector).first().fill(value);
  }
  textContent(selector: string): Promise<string | null> {
    return this.locator(selector).first().textContent();
  }
}
