// What the engine needs from a browser, so one engine drives Chromium
// over CDP and WebKit over its inspector pipe. Every coordinate is in
// CSS pixels of the page's viewport.

export interface Viewport {
  readonly width: number;
  readonly height: number;
}

export interface Box extends Viewport {
  readonly x: number;
  readonly y: number;
}

export type ColorScheme = "light" | "dark" | "no-preference";
export type ReducedMotion = "reduce" | "no-preference";
export type ForcedColors = "active" | "none";
export type Contrast = "more" | "no-preference";

/** Media emulation; `null` turns a feature's emulation off. */
export interface MediaState {
  readonly media: "screen" | "print" | null;
  readonly colorScheme: ColorScheme | null;
  readonly reducedMotion: ReducedMotion | null;
  readonly forcedColors: ForcedColors | null;
  readonly contrast: Contrast | null;
}

export type MouseButton = "left" | "right" | "middle";

/**
 * Modifier keys held, as CDP's bit field:
 * Alt 1, Control 2, Meta 4, Shift 8.
 */
type ModifierBits = number;

export type MouseInput =
  | {
      readonly type: "move" | "down" | "up";
      readonly x: number;
      readonly y: number;
      readonly button: MouseButton | "none";
      /** Buttons held after the event: left 1, right 2, middle 4. */
      readonly buttons: number;
      readonly clickCount: number;
      readonly modifiers: ModifierBits;
    }
  | {
      readonly type: "wheel";
      readonly x: number;
      readonly y: number;
      readonly deltaX: number;
      readonly deltaY: number;
      readonly modifiers: ModifierBits;
    };

export interface KeyInput {
  readonly type: "down" | "up";
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  /** The text a down event inserts; absent for a key that inserts none. */
  readonly text?: string;
  readonly location: number;
  readonly modifiers: ModifierBits;
  readonly autoRepeat: boolean;
  /** macOS editing commands (`selectAll`), which synthesized keys skip. */
  readonly commands: readonly string[];
}

export type WaitUntil = "load" | "domcontentloaded" | "commit";

export interface RouteRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly postData: string | null;
}

/** What to change in a request that goes on to the server. */
export interface RequestOverrides {
  readonly url?: string | undefined;
  readonly method?: string | undefined;
  /** Every header the request carries, in place of its own. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly postData?: Uint8Array | undefined;
}

/** Why an aborted request failed, as each browser names it. */
export interface AbortReason {
  readonly chromium: string;
  readonly webkit: string;
}

export type RouteDecision =
  | { readonly kind: "continue"; readonly overrides?: RequestOverrides }
  | { readonly kind: "abort"; readonly reason: AbortReason }
  | {
      readonly kind: "fulfill";
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      readonly body: Uint8Array;
    };

export interface DialogEvent {
  readonly type: "alert" | "confirm" | "prompt" | "beforeunload";
  readonly message: string;
  readonly defaultValue: string;
}

export interface FileChooserEvent {
  readonly multiple: boolean;
  /** Sets the input's files and fires its input and change events. */
  setFiles(files: readonly FilePayload[]): Promise<void>;
}

export interface FilePayload {
  readonly name: string;
  readonly mimeType: string;
  readonly buffer: Uint8Array;
}

export interface ConsoleEvent {
  readonly type: string;
  readonly text: string;
}

/**
 * A request the page sent. Each hop of a redirect is its own request,
 * with its own `id`.
 */
export interface RequestEvent {
  readonly id: string;
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly postData: Uint8Array | null;
  /** Playwright's lowercase names: `document`, `fetch`, `script`. */
  readonly resourceType: string;
  readonly isNavigation: boolean;
  /** The `id` of the hop that redirected to this one. */
  readonly redirectedFrom: string | null;
}

export interface ResponseEvent {
  readonly requestId: string;
  readonly url: string;
  readonly status: number;
  readonly statusText: string;
  readonly headers: Readonly<Record<string, string>>;
  /** The body, once the request finished; a redirect's rejects. */
  body(): Promise<Uint8Array>;
}

export interface RequestFailedEvent {
  readonly requestId: string;
  readonly errorText: string;
}

/**
 * Events a page reports; `detached` once the browser closed it.
 * A driver may report the network events only once one has a listener.
 */
export interface PageEvents {
  console: ConsoleEvent;
  pageerror: Error;
  dialog: DialogEvent;
  filechooser: FileChooserEvent;
  url: string;
  detached: undefined;
  request: RequestEvent;
  response: ResponseEvent;
  /** The request's id, once its body has loaded. */
  requestfinished: string;
  requestfailed: RequestFailedEvent;
}

export type PageListener<K extends keyof PageEvents> = (
  payload: PageEvents[K],
) => void;

/** The driver's own protocol, for a test that needs a raw command. */
interface ProtocolSession {
  send(
    method: string,
    params?: Readonly<Record<string, unknown>>,
  ): Promise<Readonly<Record<string, unknown>>>;
  on(
    event: string,
    listener: (params: Readonly<Record<string, unknown>>) => void,
  ): void;
  off(
    event: string,
    listener: (params: Readonly<Record<string, unknown>>) => void,
  ): void;
}

/** Playwright's CDPSession: `send` returns what the caller says it does. */
export interface CDPSession {
  send<R = Readonly<Record<string, unknown>>>(
    method: string,
    params?: Readonly<Record<string, unknown>>,
  ): Promise<R>;
  on(
    event: string,
    listener: (params: Readonly<Record<string, unknown>>) => void,
  ): void;
  /** Calls `listener` for the next `event` only; `off` cancels it. */
  once(
    event: string,
    listener: (params: Readonly<Record<string, unknown>>) => void,
  ): void;
  off(
    event: string,
    listener: (params: Readonly<Record<string, unknown>>) => void,
  ): void;
  detach(): Promise<void>;
}

/** A position the page's `navigator.geolocation` reports. */
export interface Geolocation {
  readonly latitude: number;
  readonly longitude: number;
  /** In meters. */
  readonly accuracy: number;
}

/** What the page answers an HTTP authentication challenge with. */
export interface HttpCredentials {
  readonly username: string;
  readonly password: string;
  /** Only challenges from this origin get them; any origin's when absent. */
  readonly origin?: string;
}

/** A frame of the page, as it last committed a document. */
export interface FrameInfo {
  readonly id: string;
  /** null for the main frame. */
  readonly parentId: string | null;
  readonly name: string;
  readonly url: string;
}

export interface PageDriver {
  /** The raw protocol session: CDP on Chromium, none on WebKit. */
  readonly protocol: ProtocolSession | null;
  /**
   * Runs `functionSource` in the main frame with `args` as structured
   * arguments, awaits a returned promise, and returns its JSON value.
   */
  call(functionSource: string, args: readonly unknown[]): Promise<unknown>;
  /**
   * The page's attached frames, the main frame first, each after its
   * parent; cross-origin ones included.
   */
  frames(): readonly FrameInfo[];
  /**
   * Runs `functionSource` as `call` does, in the document frame `frameId`
   * shows; once it has detached, rejects.
   */
  callInFrame(
    frameId: string,
    functionSource: string,
    args: readonly unknown[],
  ): Promise<unknown>;
  navigate(url: string, waitUntil: WaitUntil): Promise<void>;
  reload(): Promise<void>;
  /** The main frame's URL, same-document changes included. */
  url(): string;
  /** A script that runs before the page's own in every new document. */
  addInitScript(source: string): Promise<string>;
  removeInitScript(id: string): Promise<void>;
  /**
   * Puts a function `window[name]` in the current document and every new
   * one; each string the page passes it reaches `listener`.
   */
  addBinding(name: string, listener: (payload: string) => void): Promise<void>;
  setViewport(
    viewport: Viewport,
    deviceScaleFactor: number,
    mobile: boolean,
  ): Promise<void>;
  emulateMedia(state: MediaState): Promise<void>;
  setTouch(enabled: boolean): Promise<void>;
  setOffline(offline: boolean): Promise<void>;
  setLocale(locale: string): Promise<void>;
  setTimezone(timezoneId: string): Promise<void>;
  /** Stops the page's own scripts; statius's calls still run. */
  setScriptsEnabled(enabled: boolean): Promise<void>;
  /**
   * The user agent `navigator` and every request report; null restores
   * the browser's.
   */
  setUserAgent(userAgent: string | null): Promise<void>;
  /** The position geolocation reports; null reports none. */
  setGeolocation(geolocation: Geolocation | null): Promise<void>;
  /** Ignores the page's Content Security Policy from its next document. */
  setBypassCSP(enabled: boolean): Promise<void>;
  /** Loads HTTPS pages whose certificate doesn't verify. */
  setIgnoreHTTPSErrors(ignore: boolean): Promise<void>;
  /** Answers HTTP authentication with these; null declines it. */
  setHttpCredentials(credentials: HttpCredentials | null): Promise<void>;
  mouse(input: MouseInput): Promise<void>;
  key(input: KeyInput): Promise<void>;
  insertText(text: string): Promise<void>;
  tap(x: number, y: number, modifiers: ModifierBits): Promise<void>;
  /** A PNG of the viewport, or of `clip` in viewport coordinates. */
  screenshot(clip: Box | null, fullPage: boolean): Promise<Uint8Array>;
  /**
   * Routes every request through `decide`, or stops routing with null.
   */
  route(
    decide: ((request: RouteRequest) => Promise<RouteDecision>) | null,
  ): Promise<void>;
  /**
   * Headers every request from the page carries, replacing the set
   * before; names are lowercase.
   */
  setExtraHeaders(headers: Readonly<Record<string, string>>): Promise<void>;
  /** Answers the dialog that is open. */
  answerDialog(accept: boolean, promptText?: string): Promise<void>;
  on<K extends keyof PageEvents>(event: K, listener: PageListener<K>): void;
  off<K extends keyof PageEvents>(event: K, listener: PageListener<K>): void;
  /** Closes the page; with `runBeforeUnload`, the page may refuse. */
  close(runBeforeUnload: boolean): Promise<void>;
}

/** A cookie as Playwright reports it. */
export interface Cookie {
  readonly name: string;
  readonly value: string;
  /** A leading dot covers subdomains; without one, the host only. */
  readonly domain: string;
  readonly path: string;
  /** Unix time in seconds; -1 for a session cookie. */
  readonly expires: number;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite: "Strict" | "Lax" | "None";
}

/**
 * A page that one of the context's pages opened, with `window.open` or a
 * link's `target`, held before its first script runs so it can be set up
 * as a new page is.
 */
export interface PopupEvent {
  readonly page: PageDriver;
  /** The page that opened it, when the context knows that page. */
  readonly opener: PageDriver | null;
  /**
   * Lets it run; settles once its first document has committed, or it
   * has closed.
   */
  resume(): Promise<void>;
}

export interface ContextDriver {
  newPage(): Promise<PageDriver>;
  /**
   * Hands each popup to `listener`, which resumes it, replacing the
   * listener before; with none, a popup runs at once.
   */
  onPopup(listener: (popup: PopupEvent) => void): void;
  /** Every cookie in the context's jar. */
  cookies(): Promise<readonly Cookie[]>;
  addCookies(cookies: readonly Cookie[]): Promise<void>;
  clearCookies(): Promise<void>;
  grantPermissions(
    permissions: readonly string[],
    origin: string,
  ): Promise<void>;
  clearPermissions(): Promise<void>;
  /** Closes the context's pages and drops its storage. */
  dispose(): Promise<void>;
  /**
   * Leaves the context and `page` open for the worker's next file, which
   * takes them with `BrowserDriver.takeKept`. Chromium, in a context made
   * `keepable`, only.
   */
  keep?(page: PageDriver): Promise<void>;
}

/** A context and page an earlier file in the worker kept. */
export interface KeptPage {
  readonly context: ContextDriver;
  readonly page: PageDriver;
}

export interface BrowserDriver {
  readonly name: "chromium" | "webkit";
  /** The browser's version, as Playwright's `browser.version()` gives it. */
  readonly version: string;
  /** A context; WebKit reads `locale` only when a context starts. */
  newContext(options: {
    readonly locale?: string;
    /** It may outlive this file's connection, through `keep`. */
    readonly keepable?: boolean;
  }): Promise<ContextDriver>;
  /**
   * A context and page an earlier file kept, on `url` when given, with its
   * cookies and permissions cleared; null when there's none.
   */
  takeKept?(url?: string): Promise<KeptPage | null>;
  /**
   * The browser's process ids, whose trees `--mem-mb` measures;
   * rejects with why when the driver can't name them.
   */
  processIds(): Promise<readonly number[]>;
  /** Disconnects; the browser may outlive it for the worker's next file. */
  disconnect(): Promise<void>;
}
