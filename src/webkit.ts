// The WebKit driver: Playwright's WebKit build over its inspector pipe.
// Three layers answer commands. The browser session takes the
// `Playwright` domain. A page proxy, named by `pageProxyId` on the
// message, takes the domains WebKit runs in the UI process (`Input`,
// `Emulation`, `Dialog`, `Target`). The page's web process takes the
// rest, wrapped in `Target.sendMessageToTarget`; a navigation to another
// site swaps that process, so the target changes under the page.

import { mapLimit } from "./bounded.ts";
import { WEBKIT_VERSION } from "./browsers.ts";
import { protocolCookies } from "./cookies.ts";
import type {
  Box,
  BrowserDriver,
  ConsoleEvent,
  ContextDriver,
  DialogEvent,
  FilePayload,
  FrameInfo,
  KeyInput,
  MediaState,
  MouseInput,
  PageDriver,
  PageEvents,
  PageListener,
  PopupEvent,
  RouteDecision,
  RouteRequest,
  Viewport,
  WaitUntil,
} from "./driver.ts";
import { hostPlatform, nowMs, processEnv } from "./env.ts";
import { inPageError, StatiusError } from "./errors.ts";
import { NEXT_FRAME } from "./input.ts";
import {
  flag,
  isRecord,
  type JsonRecord,
  list,
  number,
  record,
  requireText,
  text,
  texts,
} from "./json.ts";
import { createRpcChannel, type RpcChannel } from "./rpc.ts";
import { launchWebKit } from "./webkit-launch.ts";

// Protocol commands sent to a browser at once: one per context, page or
// setting, a few dozen at most, so every one still goes at once.
const COMMANDS_AT_ONCE = 64;

type Send = (method: string, params?: JsonRecord) => Promise<JsonRecord>;
type Handler = (method: string, params: JsonRecord) => void;

interface Connection {
  /** The launcher's pid; the browser and its helpers descend from it. */
  readonly pid: number;
  readonly browser: Send;
  /** Sends to a page proxy, for the domains WebKit runs in the UI process. */
  proxy(pageProxyId: string): Send;
  /** Routes a page proxy's events to `handler`, those that came early first. */
  attach(pageProxyId: string, handler: Handler): void;
  detach(pageProxyId: string): void;
  /**
   * Hands each popup a page of `browserContextId` opens to `adopt`, with
   * its opener's page proxy; null stops.
   */
  onPopup(
    browserContextId: string,
    adopt: ((pageProxyId: string, openerId: string) => void) | null,
  ): void;
  close(): Promise<void>;
}

const LEADING_ERROR_NAME = /^\w*Error: /;
const STALE_OBJECT = /context|object/i;
const DRAIN_TIMEOUT_MS = 2_000;
const LAUNCH_TIMEOUT_MS = 30_000;
const CONTEXT_DESTROYED =
  "Execution context was destroyed, most likely because of a navigation";
const PAGE_CLOSED = "the page has been closed";
const FRAME_DETACHED = "the frame has been detached";
// A frame call can land between a navigation's commit and its new
// document's context; past this, the call fails instead of hanging the
// poll that made it.
const CONTEXT_WAIT_MS = 10_000;

// compat: Playwright reports its WebKit as this Safari, on every platform.
const USER_AGENT = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${WEBKIT_VERSION} Safari/605.1.15`;

function debugging(): boolean {
  return Boolean(processEnv().STATIUS_DEBUG);
}

async function connect(): Promise<Connection> {
  const handlers = new Map<string, Handler>();
  const early = new Map<string, [string, JsonRecord][]>();
  const adopters = new Map<
    string,
    (pageProxyId: string, openerId: string) => void
  >();
  // Popups no context took. Nothing drives them, but their targets start
  // paused, and a paused popup would never load.
  const popups = new Set<string>();
  const running = launchWebKit((raw) => rpc.receive(raw));
  const rpc: RpcChannel = createRpcChannel(
    (message) => running.write(message),
    (message) => {
      const method = text(message, "method") ?? "";
      const params = record(message, "params");
      const pageProxyId =
        text(message, "pageProxyId") ?? text(params, "pageProxyId");
      if (pageProxyId === undefined) return;
      const openerId = text(params, "openerId");
      if (method === "Playwright.pageProxyCreated" && openerId) {
        const adopt = adopters.get(text(params, "browserContextId") ?? "");
        // Its events wait in `early` until its page attaches.
        if (adopt) adopt(pageProxyId, openerId);
        else popups.add(pageProxyId);
      }
      if (popups.has(pageProxyId)) {
        resumePopup(pageProxyId, method, params);
        return;
      }
      const handler = handlers.get(pageProxyId);
      if (handler) {
        handler(method, params);
        return;
      }
      if (method === "Playwright.pageProxyDestroyed") {
        early.delete(pageProxyId);
        return;
      }
      let queue = early.get(pageProxyId);
      if (!queue) early.set(pageProxyId, (queue = []));
      queue.push([method, params]);
    },
    debugging(),
  );

  function proxy(pageProxyId: string): Send {
    return (method, params = {}) => rpc.send({ method, params, pageProxyId });
  }

  function resumePopup(id: string, method: string, params: JsonRecord): void {
    if (method === "Playwright.pageProxyDestroyed") popups.delete(id);
    const target = record(params, "targetInfo");
    if (method === "Target.targetCreated" && flag(target, "isPaused"))
      void proxy(id)("Target.resume", {
        targetId: text(target, "targetId") ?? "",
      }).catch(() => undefined);
  }

  void running.exited.then((reason) => {
    rpc.fail(reason);
    for (const handler of handlers.values())
      handler("Playwright.pageProxyDestroyed", {});
  });

  const browser: Send = (method, params = {}) => rpc.send({ method, params });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      browser("Playwright.enable"),
      running.exited.then((reason) => {
        throw new StatiusError(
          "ST_BROWSER_LAUNCH_FAILED",
          `WebKit never started: ${reason}`,
        );
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const tail = running.stderr();
          reject(
            new StatiusError(
              "ST_BROWSER_LAUNCH_FAILED",
              `WebKit didn't answer in ${LAUNCH_TIMEOUT_MS / 1000} s${tail ? `:\n${tail}` : ""}`,
            ),
          );
        }, LAUNCH_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    await running.close();
    // The protocol fails with the exit's reason when WebKit exits first.
    if (error instanceof StatiusError) throw error;
    throw new StatiusError(
      "ST_BROWSER_LAUNCH_FAILED",
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  } finally {
    clearTimeout(timer);
  }

  return {
    pid: running.pid,
    browser,
    proxy,
    attach(pageProxyId, handler) {
      handlers.set(pageProxyId, handler);
      const queued = early.get(pageProxyId) ?? [];
      early.delete(pageProxyId);
      for (const [method, params] of queued) handler(method, params);
    },
    detach: (pageProxyId) => handlers.delete(pageProxyId),
    onPopup(browserContextId, adopt) {
      if (adopt) adopters.set(browserContextId, adopt);
      else adopters.delete(browserContextId);
    },
    async close() {
      const deadline = nowMs() + DRAIN_TIMEOUT_MS;
      while (rpc.inFlight() > 0 && nowMs() < deadline) await Bun.sleep(5);
      // The browser exits on Playwright.close; its reply may never come.
      void browser("Playwright.close").catch(() => undefined);
      await running.close();
      rpc.fail("WebKit has closed");
    },
  };
}

// One browser per test file, because `bun test` kills the processes a
// file leaves running.
export async function connectWebKit(): Promise<BrowserDriver> {
  const connection = await connect();
  const contexts = new Set<string>();
  return {
    name: "webkit",
    version: WEBKIT_VERSION,
    async newContext(options) {
      const reply = await connection.browser("Playwright.createContext");
      const id = requireText(reply, "browserContextId", "createContext");
      contexts.add(id);
      // compat: a web process reads its languages when it starts, so they
      // must be set before the context's first page, as Playwright does.
      if (options.locale !== undefined)
        await connection.browser("Playwright.setLanguages", {
          browserContextId: id,
          languages: [options.locale],
        });
      // Playwright's default: a download neither saves nor opens.
      await connection.browser("Playwright.setDownloadBehavior", {
        behavior: "deny",
        browserContextId: id,
      });
      return createContext(connection, id, () => contexts.delete(id));
    },
    // On macOS, WebKit's web content, network and GPU processes are XPC
    // services launchd starts, outside the browser's process tree, and
    // shared by every WebKit running, so they can't be measured as its.
    processIds() {
      if (hostPlatform()?.startsWith("mac"))
        return Promise.reject(
          new StatiusError(
            "ST_UNSUPPORTED_PLATFORM",
            "WebKit's helpers on macOS run as XPC services, outside its process tree",
          ),
        );
      return Promise.resolve([connection.pid]);
    },
    async disconnect() {
      await mapLimit([...contexts], COMMANDS_AT_ONCE, (browserContextId) =>
        connection
          .browser("Playwright.deleteContext", { browserContextId })
          .catch(() => undefined),
      );
      contexts.clear();
      await connection.close();
    },
  };
}

// compat: the permissions Playwright grants on WebKit, by their web names.
const PERMISSION_BY_NAME: ReadonlyMap<string, string> = new Map([
  ["geolocation", "geolocation"],
  ["notifications", "notifications"],
  ["clipboard-read", "clipboard-read"],
  ["screen-wake-lock", "screen-wake-lock"],
  ["camera", "camera"],
  ["microphone", "microphone"],
]);

/** A page as its context sees it: the driver, and the permission calls. */
interface ContextPage {
  readonly driver: PageDriver;
  readonly pageProxyId: string;
  grant(origin: string, permissions: readonly string[]): Promise<void>;
  resetPermissions(): Promise<void>;
  /** Runs a popup held before its first script, as `PopupEvent` does. */
  resume(): Promise<void>;
}

function createContext(
  connection: Connection,
  browserContextId: string,
  onDispose: () => void,
): ContextDriver {
  const pages = new Set<ContextPage>();
  // Kept so pages opened later get the grants too.
  const permissions = new Map<string, readonly string[]>();
  let popupListener: ((popup: PopupEvent) => void) | null = null;
  const track = (page: ContextPage): void => {
    pages.add(page);
    page.driver.on("detached", () => pages.delete(page));
  };
  connection.onPopup(browserContextId, (pageProxyId, openerId) => {
    const opener =
      [...pages].find((page) => page.pageProxyId === openerId)?.driver ?? null;
    // A popup that closes as it opens fails to start; nothing waits on it.
    createPage(connection, browserContextId, permissions, pageProxyId).then(
      (popup) => {
        track(popup);
        if (popupListener)
          popupListener({
            page: popup.driver,
            opener,
            resume: () => popup.resume(),
          });
        else void popup.resume();
      },
      () => undefined,
    );
  });
  return {
    async newPage() {
      const page = await createPage(connection, browserContextId, permissions);
      track(page);
      return page.driver;
    },
    onPopup(listener) {
      popupListener = listener;
    },
    async cookies() {
      const reply = await connection.browser("Playwright.getAllCookies", {
        browserContextId,
      });
      return protocolCookies(reply, 1000);
    },
    async addCookies(cookies) {
      await connection.browser("Playwright.setCookies", {
        // WebKit counts expiry in milliseconds, and flags a session cookie.
        cookies: cookies.map((c) => ({
          ...c,
          expires: c.expires === -1 ? -1 : c.expires * 1000,
          session: c.expires === -1,
        })),
        browserContextId,
      });
    },
    async clearCookies() {
      await connection.browser("Playwright.deleteAllCookies", {
        browserContextId,
      });
    },
    async grantPermissions(names, origin) {
      const granted = new Set(permissions.get(origin));
      for (const name of names) {
        const permission = PERMISSION_BY_NAME.get(name);
        if (!permission)
          throw new StatiusError(
            "ST_INVALID_ARGUMENT",
            `Unknown permission: ${name}`,
          );
        granted.add(permission);
      }
      const all = [...granted];
      permissions.set(origin, all);
      await mapLimit([...pages], COMMANDS_AT_ONCE, (page) =>
        page.grant(origin, all),
      );
    },
    async clearPermissions() {
      permissions.clear();
      await mapLimit([...pages], COMMANDS_AT_ONCE, (page) =>
        page.resetPermissions().catch(() => undefined),
      );
    },
    async dispose() {
      onDispose();
      connection.onPopup(browserContextId, null);
      await connection
        .browser("Playwright.deleteContext", { browserContextId })
        .catch(() => undefined);
    },
  };
}

type Listeners = {
  [K in keyof PageEvents]: Set<PageListener<K>>;
};

function emptyListeners(): Listeners {
  return {
    console: new Set(),
    pageerror: new Set(),
    dialog: new Set(),
    filechooser: new Set(),
    url: new Set(),
    detached: new Set(),
    request: new Set(),
    response: new Set(),
    requestfinished: new Set(),
    requestfailed: new Set(),
  };
}

const DIALOG_TYPES: ReadonlySet<string> = new Set([
  "alert",
  "confirm",
  "prompt",
  "beforeunload",
]);

function isDialogType(value: string): value is DialogEvent["type"] {
  return DIALOG_TYPES.has(value);
}

// compat: WebKit's modifier bits are Shift 1, Control 2, Alt 4, Meta 8;
// the contract's are CDP's.
function webkitModifiers(bits: number): number {
  return (
    (bits & 8 ? 1 : 0) |
    (bits & 2 ? 2 : 0) |
    (bits & 1 ? 4 : 0) |
    (bits & 4 ? 8 : 0)
  );
}

const KEYPAD_LOCATION = 3;

const COLOR_SCHEME = { light: "Light", dark: "Dark" } as const;
const REDUCED_MOTION = { reduce: "Reduce", "no-preference": "NoPreference" };
const FORCED_COLORS = { active: "Active", none: "None" } as const;
const CONTRAST = { more: "More", "no-preference": "NoPreference" } as const;

// WebKit stops overriding a preference only when the value is absent.
function preference(
  name: string,
  value: string | undefined,
): Record<string, string> {
  return value === undefined ? { name } : { name, value };
}

// compat: Playwright puts these ahead of the page's init scripts, so pages
// see the Safari they would see in a real one.
// WebKit leaves `document.fonts.status` at "loading" for good when a
// face fails to load (a `local()` source it can't find), so `ready`
// never settles and anything awaiting it, a screenshot included, hangs.
// `ready` settles once no face is loading, checked after two frames so
// a load that layout starts counts, or when the native promise does.
const FONTS_READY_SETTLES = `(function () {
  const native = Object.getOwnPropertyDescriptor(FontFaceSet.prototype, "ready")?.get;
  if (!native) return;
  const wait = window.setTimeout.bind(window);
  const frame = window.requestAnimationFrame.bind(window);
  Object.defineProperty(FontFaceSet.prototype, "ready", {
    configurable: true,
    get() {
      const idle = new Promise((resolve) => {
        const poll = () => {
          if ([...this].some((face) => face.status === "loading")) wait(poll, 50);
          else resolve(this);
        };
        frame(() => frame(poll));
      });
      return Promise.race([native.call(this), idle]);
    },
  });
})()`;

function bootstrapPrelude(mobile: boolean): string[] {
  return [
    ...(mobile ? [] : ["delete window.orientation"]),
    'if (!window.safari) window.safari = { pushNotification: { toString() { return "[object SafariRemoteNotification]"; } } };',
    "if (!window.GestureEvent) window.GestureEvent = function GestureEvent() {};",
    FONTS_READY_SETTLES,
    `(function () { window.PublicKeyCredential ??= { async getClientCapabilities() { return {}; }, async isConditionalMediationAvailable() { return false; }, async isUserVerifyingPlatformAuthenticatorAvailable() { return false; } }; })();`,
  ];
}

// compat: Playwright's settings for a desktop page, inverted for a
// mobile one.
function settings(mobile: boolean): [string, boolean][] {
  return [
    ["FullScreenEnabled", !mobile],
    ["NotificationsEnabled", !mobile],
    ["PointerLockEnabled", !mobile],
    ["InputTypeMonthEnabled", mobile],
    ["InputTypeWeekEnabled", mobile],
    ["FixedBackgroundsPaintRelativeToDocument", mobile],
    ["PushAPIEnabled", !mobile],
  ];
}

const STATUS_TEXT: ReadonlyMap<number, string> = new Map([
  [200, "OK"],
  [201, "Created"],
  [202, "Accepted"],
  [204, "No Content"],
  [400, "Bad Request"],
  [401, "Unauthorized"],
  [403, "Forbidden"],
  [404, "Not Found"],
  [405, "Method Not Allowed"],
  [409, "Conflict"],
  [422, "Unprocessable Entity"],
  [429, "Too Many Requests"],
  [500, "Internal Server Error"],
  [502, "Bad Gateway"],
  [503, "Service Unavailable"],
]);

// compat: Playwright's text for a console argument that WebKit sends as
// an object.
function renderArgument(argument: unknown): string {
  if (text(argument, "type") === "undefined") return "undefined";
  if (isRecord(argument) && "value" in argument) return String(argument.value);
  const preview = record(argument, "preview");
  const properties = list(preview, "properties");
  if (text(argument, "description") === "Object" && properties.length)
    return `{${properties.map((p) => `${text(p, "name") ?? ""}: ${text(p, "value") ?? ""}`).join(", ")}}`;
  return text(argument, "description") ?? "";
}

// compat: Playwright splits an uncaught error's text, `TypeError:
// message`, into its name and message.
function pageError(message: string): Error {
  const colon = message.indexOf(":");
  const error = new Error(colon < 0 ? message : message.slice(colon + 2));
  error.name = colon < 0 ? "" : message.slice(0, colon);
  return error;
}

// compat: Playwright's rounding of a clip to the pixels that cover it,
// since snapshotRect takes integers.
function enclosingRect(box: Box): Box {
  const x = Math.floor(box.x + 1e-3);
  const y = Math.floor(box.y + 1e-3);
  return {
    x,
    y,
    width: Math.ceil(box.x + box.width - 1e-3) - x,
    height: Math.ceil(box.y + box.height - 1e-3) - y,
  };
}

/** One web process's target: a page's current one, or a provisional one. */
interface TargetSession {
  readonly targetId: string;
  readonly rpc: RpcChannel;
  readonly send: Send;
  mainFrameId: string;
  /** Every frame of the target's page, by id: WebKit's are in-process. */
  readonly frames: Map<string, TargetFrame>;
}

interface TargetFrame {
  readonly id: string;
  readonly parentId: string | null;
  name: string;
  url: string;
  /** The document's normal-world execution context, once it has one. */
  context: number | null;
  global: Promise<string> | null;
  /** Rejects once the document goes, since WebKit never answers then. */
  gone: Deferred;
}

interface Deferred {
  readonly promise: Promise<never>;
  readonly reject: (error: Error) => void;
}

// Catches its own rejection, so a race that has moved on never leaves
// it unhandled.
function deferredRejection(): Deferred {
  const { promise, reject } = Promise.withResolvers<never>();
  promise.catch(() => undefined);
  return { promise, reject };
}

interface PendingWait {
  readonly check: () => boolean;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly loaderId: string | undefined;
}

// A popup's page proxy exists already, and its first target waits,
// paused, until `resume`.
async function createPage(
  connection: Connection,
  browserContextId: string,
  permissions: ReadonlyMap<string, readonly string[]>,
  popupProxyId?: string,
): Promise<ContextPage> {
  const pageProxyId =
    popupProxyId ??
    requireText(
      await connection.browser("Playwright.createPage", { browserContextId }),
      "pageProxyId",
      "createPage",
    );
  const released =
    popupProxyId === undefined ? null : Promise.withResolvers<void>();
  const proxy = connection.proxy(pageProxyId);
  const listeners = emptyListeners();
  const sessions = new Map<string, TargetSession>();
  const waits = new Set<PendingWait>();
  const contextWaits = new Set<() => boolean>();
  const failedLoads = new Map<string, string>();
  const initScripts = new Map<string, string>();
  const bindings = new Map<string, (payload: string) => void>();
  const firstTarget = Promise.withResolvers<void>();
  let current: TargetSession | null = null;
  let provisional: TargetSession | null = null;
  let closed = false;
  let currentUrl = "about:blank";
  // Navigation waits read these, since WebKit's load events don't say
  // which navigation they end.
  let commits = 0;
  let documentSession: TargetSession | null = null;
  let domContentLoaded = false;
  let loaded = false;
  let globalObject: Promise<{
    session: TargetSession;
    objectId: string;
  }> | null = null;
  let contextGone = deferredRejection();
  let nextScriptId = 0;
  // State every new target gets: a swapped process starts without it.
  let viewport: Viewport | null = null;
  let mobile = false;
  let media: MediaState | null = null;
  let touch = false;
  let offline: boolean | null = null;
  let timezone: string | null = null;
  let extraHeaders: Readonly<Record<string, string>> | null = null;
  let userAgent = USER_AGENT;
  let bypassCSP = false;
  let decide: ((request: RouteRequest) => Promise<RouteDecision>) | null = null;
  let lastConsole: { event: ConsoleEvent; count: number } | null = null;
  // Requests in flight, by target and requestId, since each target is its
  // own process. Each redirect hop reuses the requestId, so a hop gets
  // its own id.
  const hops = new Map<string, { id: string; count: number }>();

  function emit<K extends keyof PageEvents>(
    event: K,
    payload: PageEvents[K],
  ): void {
    for (const listener of listeners[event]) listener(payload);
  }

  function currentSession(): TargetSession {
    if (closed) throw new StatiusError("ST_CLOSED", PAGE_CLOSED);
    if (!current)
      throw new StatiusError("ST_INTERNAL", "the page has no target");
    return current;
  }

  async function updateAll(
    apply: (session: TargetSession) => Promise<unknown>,
  ): Promise<void> {
    // A provisional target may be gone before it answers; Playwright
    // ignores that.
    await Promise.all([
      apply(currentSession()),
      provisional ? apply(provisional).catch(() => undefined) : null,
    ]);
  }

  function settle(): void {
    for (const wait of waits) {
      const failure =
        wait.loaderId === undefined
          ? undefined
          : failedLoads.get(wait.loaderId);
      if (failure !== undefined) {
        waits.delete(wait);
        wait.reject(new Error(failure));
      } else if (wait.check()) {
        waits.delete(wait);
        wait.resolve();
      }
    }
  }

  function until(check: () => boolean, loaderId?: string): Promise<void> {
    if (closed) return Promise.reject(new Error(PAGE_CLOSED));
    return new Promise((resolve, reject) => {
      waits.add({ check, resolve, reject, loaderId });
      settle();
    });
  }

  function invalidateGlobal(): void {
    globalObject = null;
    contextGone.reject(new Error(CONTEXT_DESTROYED));
    contextGone = deferredRejection();
  }

  function openSession(targetId: string): TargetSession {
    const rpc: RpcChannel = createRpcChannel(
      (message) => {
        proxy("Target.sendMessageToTarget", { targetId, message }).catch(
          (error: unknown) => {
            // The target never got the message: fail the call it carried.
            const sent: unknown = JSON.parse(message);
            rpc.receive(
              JSON.stringify({
                id: number(sent, "id"),
                error: { message: String(error) },
              }),
            );
          },
        );
      },
      (message) =>
        handleTargetEvent(
          session,
          text(message, "method") ?? "",
          record(message, "params"),
        ),
      debugging(),
    );
    const session: TargetSession = {
      targetId,
      rpc,
      send: (method, params = {}) => rpc.send({ method, params }),
      mainFrameId: "",
      frames: new Map(),
    };
    return session;
  }

  function bootstrapSource(): string {
    return [...bootstrapPrelude(mobile), ...initScripts.values()].join(";\n");
  }

  function applyMedia(
    session: TargetSession,
    state: MediaState,
  ): Promise<unknown> {
    const scheme =
      state.colorScheme === "light" || state.colorScheme === "dark"
        ? COLOR_SCHEME[state.colorScheme]
        : undefined;
    return Promise.all([
      session.send("Page.setEmulatedMedia", { media: state.media ?? "" }),
      session.send(
        "Page.overrideUserPreference",
        preference("PrefersColorScheme", scheme),
      ),
      session.send(
        "Page.overrideUserPreference",
        preference(
          "PrefersReducedMotion",
          state.reducedMotion ? REDUCED_MOTION[state.reducedMotion] : undefined,
        ),
      ),
      session.send(
        "Page.setForcedColors",
        state.forcedColors
          ? { forcedColors: FORCED_COLORS[state.forcedColors] }
          : {},
      ),
      session.send(
        "Page.overrideUserPreference",
        preference(
          "PrefersContrast",
          state.contrast ? CONTRAST[state.contrast] : undefined,
        ),
      ),
    ]);
  }

  function applySettings(session: TargetSession): Promise<unknown> {
    return mapLimit(settings(mobile), COMMANDS_AT_ONCE, ([setting, value]) =>
      session.send("Page.overrideSetting", { setting, value }),
    );
  }

  function applyInterception(
    session: TargetSession,
    enabled: boolean,
  ): Promise<unknown> {
    const pattern = { url: ".*", stage: "request", isRegex: true };
    return Promise.all([
      session.send("Network.setInterceptionEnabled", { enabled }),
      session.send("Network.setResourceCachingDisabled", { disabled: enabled }),
      session.send(
        enabled ? "Network.addInterception" : "Network.removeInterception",
        pattern,
      ),
    ]);
  }

  // compat: the domains and state Playwright gives every target,
  // provisional ones included, since a swapped process starts without them.
  async function initializeSession(session: TargetSession): Promise<void> {
    // The page agent must be enabled before the runtime's.
    const [, tree] = await Promise.all([
      session.send("Page.enable"),
      session.send("Page.getResourceTree"),
    ]);
    const frameTree = record(tree, "frameTree");
    addFrameTree(session, frameTree, null);
    const frame = record(frameTree, "frame");
    session.mainFrameId = text(frame, "id") ?? "";
    if (session === current && !documentSession) {
      documentSession = session;
      currentUrl = text(frame, "url") || currentUrl;
      domContentLoaded = loaded = true;
    }
    await Promise.all([
      session.send("Runtime.enable"),
      session.send("Network.enable"),
      session.send("Console.enable"),
      session.send("Page.overrideUserAgent", { value: userAgent }),
      bypassCSP ? session.send("Page.setBypassCSP", { enabled: true }) : null,
      session.send("Page.setBootstrapScript", { source: bootstrapSource() }),
      ...[...bindings.keys()].map((name) =>
        session.send("Runtime.addBinding", { name }),
      ),
      session.send("Page.setTouchEmulationEnabled", { enabled: touch }),
      // A picker can't open headless; it becomes a `filechooser` event.
      session.send("Page.setInterceptFileChooserDialog", { enabled: true }),
      applySettings(session),
      media ? applyMedia(session, media) : null,
      viewport
        ? session.send("Page.setScreenSizeOverride", {
            width: viewport.width,
            height: viewport.height,
          })
        : null,
      offline === null
        ? null
        : session.send("Network.setEmulateOfflineState", { offline }),
      timezone === null
        ? null
        : session.send("Page.setTimeZone", { timeZone: timezone }),
      extraHeaders === null
        ? null
        : session.send("Network.setExtraHTTPHeaders", {
            headers: extraHeaders,
          }),
      decide ? applyInterception(session, true) : null,
    ]);
  }

  async function onTargetCreated(info: JsonRecord): Promise<void> {
    const targetId = text(info, "targetId") ?? "";
    // Frame targets carry out-of-process iframes, which Playwright leaves
    // to the page target too.
    if (text(info, "type") !== "page") return;
    const session = openSession(targetId);
    sessions.set(targetId, session);
    const isProvisional = flag(info, "isProvisional") === true;
    if (isProvisional) provisional = session;
    else current = session;
    try {
      await initializeSession(session);
    } catch (error) {
      // A provisional target can vanish while it starts; the navigation
      // that made it reports its own failure.
      if (!isProvisional)
        firstTarget.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
    }
    // A new target waits, paused, until its state is in place; a popup's
    // first, until its context has set it up too.
    if (flag(info, "isPaused")) {
      if (released && !isProvisional) {
        firstTarget.resolve();
        await released.promise;
      }
      await proxy("Target.resume", { targetId }).catch(() => undefined);
    }
    if (!isProvisional) firstTarget.resolve();
  }

  function onClosed(): void {
    if (closed) return;
    closed = true;
    connection.detach(pageProxyId);
    for (const session of sessions.values()) session.rpc.fail(PAGE_CLOSED);
    sessions.clear();
    current = provisional = null;
    invalidateGlobal();
    for (const check of contextWaits) check();
    for (const wait of waits) wait.reject(new Error(PAGE_CLOSED));
    waits.clear();
    firstTarget.reject(new Error(PAGE_CLOSED));
    emit("detached", undefined);
  }

  function handleProxyEvent(method: string, params: JsonRecord): void {
    switch (method) {
      case "Target.targetCreated":
        void onTargetCreated(record(params, "targetInfo"));
        return;
      case "Target.dispatchMessageFromTarget": {
        const session = sessions.get(text(params, "targetId") ?? "");
        const message = text(params, "message");
        if (session && message !== undefined) session.rpc.receive(message);
        return;
      }
      case "Target.didCommitProvisionalTarget": {
        const next = sessions.get(text(params, "newTargetId") ?? "");
        if (!next) return;
        if (provisional === next) provisional = null;
        current = next;
        invalidateGlobal();
        return;
      }
      case "Target.targetDestroyed": {
        const targetId = text(params, "targetId") ?? "";
        const session = sessions.get(targetId);
        if (!session) return;
        sessions.delete(targetId);
        // Calls still in flight there retry on the page's new target.
        session.rpc.fail(CONTEXT_DESTROYED);
        for (const frame of session.frames.values())
          leaveDocument(frame, FRAME_DETACHED);
        session.frames.clear();
        for (const check of contextWaits) check();
        if (provisional === session) provisional = null;
        if (current === session) {
          current = null;
          invalidateGlobal();
        }
        return;
      }
      case "Dialog.javascriptDialogOpening": {
        const type = text(params, "type") ?? "alert";
        emit("dialog", {
          type: isDialogType(type) ? type : "alert",
          message: text(params, "message") ?? "",
          defaultValue: text(params, "defaultPrompt") ?? "",
        });
        return;
      }
      case "Playwright.provisionalLoadFailed": {
        const loaderId = text(params, "loaderId");
        if (loaderId === undefined) return;
        failedLoads.set(loaderId, text(params, "error") ?? "navigation failed");
        settle();
        return;
      }
      case "Playwright.pageProxyDestroyed":
        onClosed();
        return;
      default:
        return;
    }
  }

  function handleTargetEvent(
    session: TargetSession,
    method: string,
    params: JsonRecord,
  ): void {
    switch (method) {
      case "Page.frameAttached":
      case "Page.frameDetached":
      case "Runtime.executionContextCreated":
        trackFrame(session, method, params);
        return;
      case "Page.frameNavigated": {
        const frame = record(params, "frame");
        trackFrame(session, method, params);
        if (text(frame, "parentId") !== undefined) return;
        session.mainFrameId = text(frame, "id") ?? session.mainFrameId;
        commits += 1;
        documentSession = session;
        domContentLoaded = loaded = false;
        currentUrl = text(frame, "url") ?? currentUrl;
        invalidateGlobal();
        emit("url", currentUrl);
        settle();
        return;
      }
      case "Page.navigatedWithinDocument":
        trackFrame(session, method, params);
        if (text(params, "frameId") === session.mainFrameId) {
          currentUrl = text(params, "url") ?? currentUrl;
          emit("url", currentUrl);
          settle();
        }
        return;
      case "Page.domContentEventFired":
        if (isMainDocument(session, params)) {
          domContentLoaded = true;
          settle();
        }
        return;
      case "Page.loadEventFired":
        if (isMainDocument(session, params)) {
          domContentLoaded = loaded = true;
          settle();
        }
        return;
      case "Network.requestIntercepted":
        void answerRequest(session, params);
        return;
      case "Network.requestWillBeSent":
        onRequest(session, params);
        return;
      case "Network.responseReceived": {
        const hop = hops.get(hopKey(session, params));
        if (hop)
          emitResponse(
            session,
            params,
            hop.id,
            record(params, "response"),
            true,
          );
        return;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed": {
        const key = hopKey(session, params);
        const hop = hops.get(key);
        if (!hop) return;
        hops.delete(key);
        if (method === "Network.loadingFinished")
          emit("requestfinished", hop.id);
        else
          emit("requestfailed", {
            requestId: hop.id,
            errorText: text(params, "errorText") ?? "failed",
          });
        return;
      }
      case "Page.fileChooserOpened":
        void openFileChooser(session, params);
        return;
      case "Runtime.bindingCalled":
        bindings.get(text(params, "name") ?? "")?.(
          text(params, "argument") ?? "",
        );
        return;
      case "Console.messageAdded":
        onConsoleMessage(record(params, "message"));
        return;
      case "Console.messageRepeatCountUpdated":
        repeatConsole(number(params, "count") ?? 1);
        return;
      default:
        return;
    }
  }

  function newFrame(id: string, parentId: string | null): TargetFrame {
    return {
      id,
      parentId,
      name: "",
      url: "",
      context: null,
      global: null,
      gone: deferredRejection(),
    };
  }

  function addFrameTree(
    session: TargetSession,
    node: JsonRecord,
    parentId: string | null,
  ): void {
    const payload = record(node, "frame");
    const id = text(payload, "id") ?? "";
    const frame = session.frames.get(id) ?? newFrame(id, parentId);
    frame.name = text(payload, "name") ?? "";
    frame.url = text(payload, "url") ?? "";
    session.frames.set(id, frame);
    for (const child of list(node, "childFrames"))
      if (isRecord(child)) addFrameTree(session, child, id);
  }

  function leaveDocument(frame: TargetFrame, reason: string): void {
    frame.context = null;
    frame.global = null;
    frame.gone.reject(new Error(reason));
    frame.gone = deferredRejection();
  }

  function removeFrame(session: TargetSession, id: string): void {
    const frame = session.frames.get(id);
    if (!frame) return;
    session.frames.delete(id);
    leaveDocument(frame, FRAME_DETACHED);
    for (const child of [...session.frames.values()])
      if (child.parentId === id) removeFrame(session, child.id);
  }

  function trackFrame(
    session: TargetSession,
    method: string,
    params: JsonRecord,
  ): void {
    switch (method) {
      case "Page.frameAttached": {
        const id = text(params, "frameId") ?? "";
        if (!session.frames.has(id))
          session.frames.set(
            id,
            newFrame(id, text(params, "parentFrameId") ?? null),
          );
        break;
      }
      case "Page.frameNavigated": {
        const payload = record(params, "frame");
        const id = text(payload, "id") ?? "";
        let frame = session.frames.get(id);
        if (!frame) {
          frame = newFrame(id, text(payload, "parentId") ?? null);
          session.frames.set(id, frame);
        } else leaveDocument(frame, CONTEXT_DESTROYED);
        frame.name = text(payload, "name") ?? "";
        frame.url = text(payload, "url") ?? "";
        break;
      }
      case "Page.navigatedWithinDocument": {
        const frame = session.frames.get(text(params, "frameId") ?? "");
        if (frame) frame.url = text(params, "url") ?? frame.url;
        break;
      }
      case "Page.frameDetached":
        removeFrame(session, text(params, "frameId") ?? "");
        break;
      case "Runtime.executionContextCreated": {
        const context = record(params, "context");
        const frame = session.frames.get(text(context, "frameId") ?? "");
        if (!frame || text(context, "type") !== "normal") break;
        frame.context = number(context, "id") ?? null;
        frame.global = null;
        break;
      }
      default:
        return;
    }
    for (const check of contextWaits) check();
  }

  function frameList(): FrameInfo[] {
    const result: FrameInfo[] = [];
    const session = current;
    if (closed || !session) return result;
    const visit = (frame: TargetFrame, parentId: string | null): void => {
      result.push({
        id: frame.id,
        parentId,
        name: frame.name,
        url: parentId === null ? currentUrl : frame.url,
      });
      for (const child of session.frames.values())
        if (child.parentId === frame.id) visit(child, frame.id);
    };
    const main = session.frames.get(session.mainFrameId);
    if (main) visit(main, null);
    return result;
  }

  // A call that lands between a navigation's commit and the new
  // document's start has no context to run in yet, so it waits for one.
  function frameContext(
    session: TargetSession,
    frameId: string,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const check = (): boolean => {
        const frame = session.frames.get(frameId);
        const context = frame ? frame.context : null;
        if (frame && context === null && !closed) return false;
        contextWaits.delete(check);
        clearTimeout(timer);
        if (context === null) reject(new Error(FRAME_DETACHED));
        else resolve(context);
        return true;
      };
      const timer = setTimeout(() => {
        contextWaits.delete(check);
        reject(new Error("the frame's document has not started"));
      }, CONTEXT_WAIT_MS);
      contextWaits.add(check);
      check();
    });
  }

  function frameGlobal(
    session: TargetSession,
    frame: TargetFrame,
  ): Promise<string> {
    if (frame.global) return frame.global;
    const pending = frameContext(session, frame.id)
      .then((contextId) =>
        session.send("Runtime.evaluate", {
          expression: "globalThis",
          contextId,
        }),
      )
      .then((reply) =>
        requireText(record(reply, "result"), "objectId", "globalThis"),
      );
    // A failed lookup mustn't stick: the next call looks again.
    pending.catch(() => {
      if (frame.global === pending) frame.global = null;
    });
    frame.global = pending;
    return pending;
  }

  async function callInFrame(
    frameId: string,
    functionSource: string,
    args: readonly unknown[],
  ): Promise<unknown> {
    const session = currentSession();
    if (frameId === session.mainFrameId) return call(functionSource, args);
    for (let attempt = 0; ; attempt += 1) {
      const frame = session.frames.get(frameId);
      if (!frame) throw new StatiusError("ST_FRAME_DETACHED", FRAME_DETACHED);
      const gone = frame.gone.promise;
      let reply: JsonRecord;
      try {
        const objectId = await Promise.race([
          frameGlobal(session, frame),
          gone,
        ]);
        reply = await Promise.race([
          session.send("Runtime.callFunctionOn", {
            functionDeclaration: functionSource,
            objectId,
            arguments: args.map((value) =>
              value === undefined ? {} : { value },
            ),
            awaitPromise: true,
            returnByValue: true,
            emulateUserGesture: true,
          }),
          gone,
        ]);
      } catch (error) {
        // A navigation released the old document's globalThis.
        if (attempt > 0 || closed || !STALE_OBJECT.test(String(error)))
          throw error;
        frame.global = null;
        continue;
      }
      return callResult(reply);
    }
  }

  function isMainDocument(session: TargetSession, params: JsonRecord): boolean {
    return (
      session === documentSession &&
      text(params, "frameId") === session.mainFrameId
    );
  }

  function onConsoleMessage(message: JsonRecord): void {
    const level = text(message, "level") ?? "log";
    const messageText = text(message, "text") ?? "";
    if (level === "error" && text(message, "source") === "javascript") {
      lastConsole = null;
      emit("pageerror", pageError(messageText));
      return;
    }
    const type = text(message, "type") ?? "";
    const parameters = list(message, "parameters");
    lastConsole = {
      event: {
        type: type === "log" ? level : type === "timing" ? "timeEnd" : type,
        text: parameters.length
          ? parameters.map(renderArgument).join(" ")
          : messageText,
      },
      count: 0,
    };
    repeatConsole(1);
  }

  // Emits the repeats one by one, because WebKit folds a message that
  // repeats the last one into a count.
  function repeatConsole(count: number): void {
    if (!lastConsole) return;
    for (let i = lastConsole.count; i < count; i += 1)
      emit("console", lastConsole.event);
    lastConsole.count = count;
  }

  function hopKey(session: TargetSession, params: JsonRecord): string {
    return `${session.targetId} ${text(params, "requestId") ?? ""}`;
  }

  function onRequest(session: TargetSession, params: JsonRecord): void {
    const key = hopKey(session, params);
    const request = record(params, "request");
    const redirect = record(params, "redirectResponse");
    let hop = hops.get(key);
    let redirectedFrom: string | null = null;
    // compat: as in Playwright, a redirect ends the hop before it with its
    // response, and the next hop is a new request.
    if (hop && Object.keys(redirect).length) {
      redirectedFrom = hop.id;
      emitResponse(session, params, hop.id, redirect, false);
      emit("requestfinished", hop.id);
      hop = { id: `${key}#${hop.count + 1}`, count: hop.count + 1 };
    } else hop = { id: key, count: 0 };
    hops.set(key, hop);
    const type = text(params, "type") ?? "Other";
    const postData = text(request, "postData");
    emit("request", {
      id: hop.id,
      url: text(request, "url") ?? "",
      method: text(request, "method") ?? "GET",
      headers: texts(request, "headers"),
      // Playwright's WebKit sends the body base64-encoded.
      postData: postData === undefined ? null : Buffer.from(postData, "base64"),
      resourceType: type.toLowerCase(),
      isNavigation:
        type === "Document" && text(params, "frameId") === session.mainFrameId,
      redirectedFrom,
    });
  }

  function emitResponse(
    session: TargetSession,
    params: JsonRecord,
    id: string,
    response: JsonRecord,
    hasBody: boolean,
  ): void {
    emit("response", {
      requestId: id,
      url: text(response, "url") ?? "",
      status: number(response, "status") ?? 0,
      statusText: text(response, "statusText") ?? "",
      headers: texts(response, "headers"),
      body: async () => {
        if (!hasBody)
          throw new StatiusError(
            "ST_NO_BODY",
            "Response body is unavailable for redirect responses",
          );
        const reply = await session.send("Network.getResponseBody", {
          requestId: text(params, "requestId"),
        });
        return Buffer.from(
          text(reply, "body") ?? "",
          reply.base64Encoded === true ? "base64" : "utf8",
        );
      },
    });
  }

  async function answerRequest(
    session: TargetSession,
    params: JsonRecord,
  ): Promise<void> {
    const requestId = text(params, "requestId") ?? "";
    const request = record(params, "request");
    const url = text(request, "url") ?? "";
    const pass = (): Promise<unknown> =>
      session
        .send("Network.interceptWithRequest", { requestId })
        .catch(() => undefined);
    // Playwright never routes data: and about: URLs.
    if (!decide || url.startsWith("data:") || url.startsWith("about:")) {
      await pass();
      return;
    }
    const postData = text(request, "postData");
    const routeRequest: RouteRequest = {
      url,
      method: text(request, "method") ?? "GET",
      headers: texts(request, "headers"),
      postData:
        postData === undefined
          ? null
          : Buffer.from(postData, "base64").toString("utf8"),
    };
    // A request the page has moved on from can't be answered; Playwright
    // ignores that too.
    try {
      const decision = await decide(routeRequest);
      switch (decision.kind) {
        case "continue": {
          const { url, method, headers, postData } = decision.overrides ?? {};
          await session.send("Network.interceptWithRequest", {
            requestId,
            url,
            method,
            headers,
            postData: postData && Buffer.from(postData).toString("base64"),
          });
          return;
        }
        case "abort":
          await session.send("Network.interceptRequestWithError", {
            requestId,
            errorType: decision.reason.webkit,
          });
          return;
        case "fulfill": {
          const responseHeaders: Record<string, string> = {};
          for (const [name, value] of Object.entries(decision.headers))
            responseHeaders[name.toLowerCase()] = value;
          const contentType = responseHeaders["content-type"];
          await session.send("Network.interceptRequestWithResponse", {
            requestId,
            status: decision.status,
            statusText: STATUS_TEXT.get(decision.status) ?? "",
            mimeType: contentType
              ? (contentType.split(";")[0] ?? "").trim()
              : "application/octet-stream",
            headers: responseHeaders,
            base64Encoded: true,
            content: Buffer.from(decision.body).toString("base64"),
          });
          return;
        }
      }
    } catch {
      await pass();
    }
  }

  async function openFileChooser(
    session: TargetSession,
    params: JsonRecord,
  ): Promise<void> {
    const objectId = text(record(params, "element"), "objectId");
    if (objectId === undefined) return;
    // WebKit's event doesn't say whether the input takes several files.
    const multiple = await session
      .send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: "function () { return this.multiple; }",
        returnByValue: true,
      })
      .then((reply) => record(reply, "result").value === true)
      .catch(() => false);
    emit("filechooser", {
      multiple,
      setFiles: (files) => setNodeFiles(session, objectId, files),
    });
  }

  async function setNodeFiles(
    session: TargetSession,
    objectId: string,
    files: readonly FilePayload[],
  ): Promise<void> {
    const reply = await session.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: SET_FILES,
      arguments: [
        {
          value: files.map((file) => ({
            name: file.name,
            mimeType: file.mimeType,
            data: Buffer.from(file.buffer).toString("base64"),
          })),
        },
      ],
      awaitPromise: true,
    });
    if (reply.wasThrown === true)
      throw new StatiusError(
        "ST_PAGE_ERROR",
        text(record(reply, "result"), "description") ?? "setFiles failed",
      );
  }

  function global(): Promise<{ session: TargetSession; objectId: string }> {
    if (globalObject) return globalObject;
    const session = currentSession();
    const pending = session
      .send("Runtime.evaluate", { expression: "globalThis" })
      .then((reply) => ({
        session,
        objectId: requireText(
          record(reply, "result"),
          "objectId",
          "globalThis",
        ),
      }));
    // A failed lookup mustn't stick: the next call looks again.
    pending.catch(() => {
      if (globalObject === pending) globalObject = null;
    });
    globalObject = pending;
    return pending;
  }

  async function callOnce(
    functionSource: string,
    args: readonly unknown[],
  ): Promise<JsonRecord> {
    // WebKit never answers a call whose document goes away while it
    // awaits a promise, so the call races the document's end.
    const gone = contextGone.promise;
    const { session, objectId } = await Promise.race([global(), gone]);
    return Promise.race([
      session.send("Runtime.callFunctionOn", {
        functionDeclaration: functionSource,
        objectId,
        arguments: args.map((value) => (value === undefined ? {} : { value })),
        awaitPromise: true,
        returnByValue: true,
        emulateUserGesture: true,
      }),
      gone,
    ]);
  }

  async function call(
    functionSource: string,
    args: readonly unknown[],
  ): Promise<unknown> {
    let reply: JsonRecord;
    try {
      reply = await callOnce(functionSource, args);
    } catch (error) {
      // A navigation released the old document's globalThis.
      if (closed || !STALE_OBJECT.test(String(error))) throw error;
      globalObject = null;
      reply = await callOnce(functionSource, args);
    }
    return callResult(reply);
  }

  function callResult(reply: JsonRecord): unknown {
    const result = record(reply, "result");
    if (reply.wasThrown === true) {
      const message = text(result, "description") ?? "the page threw";
      throw inPageError(message.replace(LEADING_ERROR_NAME, ""));
    }
    return result.value;
  }

  connection.attach(pageProxyId, handleProxyEvent);
  await Promise.all([
    firstTarget.promise,
    proxy("Dialog.enable"),
    // A headless page is never the focused window; Playwright makes it
    // active and focused so focus events and :focus-visible behave.
    proxy("Emulation.setActiveAndFocused", { active: true }),
    ...[...permissions].map(([origin, granted]) =>
      proxy("Emulation.grantPermissions", { origin, permissions: granted }),
    ),
  ]);

  const driver: PageDriver = {
    protocol: null,
    call,
    frames: frameList,
    callInFrame,
    async navigate(url, waitUntil: WaitUntil) {
      const before = commits;
      const navigation = await connection.browser("Playwright.navigate", {
        url,
        pageProxyId,
      });
      const loaderId = text(navigation, "loaderId");
      // A same-document navigation (a hash change) loads nothing.
      if (loaderId === undefined) {
        currentUrl = url;
        return;
      }
      try {
        await until(
          () =>
            commits > before &&
            (waitUntil === "commit" ||
              (waitUntil === "domcontentloaded" ? domContentLoaded : loaded)),
          loaderId,
        );
      } catch (error) {
        throw new StatiusError(
          "ST_NAVIGATION_FAILED",
          `navigate to ${url}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      } finally {
        failedLoads.delete(loaderId);
      }
    },
    async reload() {
      const before = commits;
      await currentSession().send("Page.reload");
      await until(() => commits > before && loaded);
    },
    url: () => currentUrl,
    async addInitScript(source) {
      nextScriptId += 1;
      const id = String(nextScriptId);
      initScripts.set(id, source);
      // WebKit holds one bootstrap script, so every change resends them all.
      await updateAll((session) =>
        session.send("Page.setBootstrapScript", { source: bootstrapSource() }),
      );
      return id;
    },
    async removeInitScript(id) {
      if (!initScripts.delete(id)) return;
      await updateAll((session) =>
        session.send("Page.setBootstrapScript", { source: bootstrapSource() }),
      );
    },
    async addBinding(name, listener) {
      bindings.set(name, listener);
      // Each target is its own process, so a new one gets it too.
      await updateAll((session) =>
        session.send("Runtime.addBinding", { name }),
      );
    },
    async setViewport(size: Viewport, deviceScaleFactor, isMobile) {
      viewport = { width: size.width, height: size.height };
      const mobileChanged = isMobile !== mobile;
      mobile = isMobile;
      await Promise.all([
        proxy("Emulation.setDeviceMetricsOverride", {
          width: size.width,
          height: size.height,
          fixedLayout: isMobile,
          deviceScaleFactor: deviceScaleFactor || 1,
        }),
        updateAll((session) =>
          session.send("Page.setScreenSizeOverride", {
            width: size.width,
            height: size.height,
          }),
        ),
        isMobile
          ? proxy("Emulation.setOrientationOverride", {
              angle: size.width > size.height ? 90 : 0,
            })
          : null,
        mobileChanged
          ? updateAll((session) =>
              Promise.all([
                applySettings(session),
                session.send("Page.setBootstrapScript", {
                  source: bootstrapSource(),
                }),
              ]),
            )
          : null,
      ]);
    },
    async emulateMedia(state: MediaState) {
      media = state;
      await updateAll((session) => applyMedia(session, state));
    },
    async setTouch(enabled) {
      touch = enabled;
      await updateAll((session) =>
        session.send("Page.setTouchEmulationEnabled", { enabled }),
      );
    },
    async setOffline(value) {
      offline = value;
      await updateAll((session) =>
        session.send("Network.setEmulateOfflineState", { offline: value }),
      );
    },
    async setLocale(locale) {
      // compat: languages belong to the context, and a web process reads
      // them when it starts, so the page's next process gets them.
      await connection.browser("Playwright.setLanguages", {
        browserContextId,
        languages: [locale],
      });
    },
    async setTimezone(timezoneId) {
      timezone = timezoneId;
      await updateAll((session) =>
        session.send("Page.setTimeZone", { timeZone: timezoneId }),
      ).catch(() => {
        throw new StatiusError(
          "ST_INVALID_ARGUMENT",
          `Invalid timezone ID: ${timezoneId}`,
        );
      });
    },
    async setScriptsEnabled(enabled) {
      // The page proxy holds the setting, so a swapped process keeps it.
      await proxy("Emulation.setJavaScriptEnabled", { enabled });
    },
    async setUserAgent(value) {
      userAgent = value ?? USER_AGENT;
      await updateAll((session) =>
        session.send("Page.overrideUserAgent", { value: userAgent }),
      );
    },
    async setGeolocation(geolocation) {
      // compat: WebKit holds the position per context, as Playwright sets it.
      await connection.browser("Playwright.setGeolocationOverride", {
        browserContextId,
        ...(geolocation
          ? { geolocation: { ...geolocation, timestamp: nowMs() } }
          : {}),
      });
    },
    async setBypassCSP(enabled) {
      bypassCSP = enabled;
      await updateAll((session) =>
        session.send("Page.setBypassCSP", { enabled }),
      );
    },
    async setIgnoreHTTPSErrors(ignore) {
      await connection.browser("Playwright.setIgnoreCertificateErrors", {
        browserContextId,
        ignore,
      });
    },
    async setHttpCredentials(credentials) {
      // The page proxy answers the challenge, so a swapped process keeps
      // them; an empty list declines it.
      await proxy("Emulation.setAuthCredentials", {
        credentials: credentials ? [{ ...credentials }] : [],
      });
    },
    async mouse(input: MouseInput) {
      const modifiers = webkitModifiers(input.modifiers);
      if (input.type === "wheel") {
        // Playwright lets the page's scrolling state settle a frame first.
        await currentSession().send("Page.updateScrollingState");
        await call(NEXT_FRAME, []);
        await proxy("Input.dispatchWheelEvent", {
          x: input.x,
          y: input.y,
          deltaX: input.deltaX,
          deltaY: input.deltaY,
          modifiers,
        });
        return;
      }
      await proxy("Input.dispatchMouseEvent", {
        type: input.type,
        x: input.x,
        y: input.y,
        button: input.button,
        buttons: input.buttons,
        modifiers,
        ...(input.type === "move" ? {} : { clickCount: input.clickCount }),
      });
    },
    async key(input: KeyInput) {
      const modifiers = webkitModifiers(input.modifiers);
      const isKeypad = input.location === KEYPAD_LOCATION;
      if (input.type === "up") {
        await proxy("Input.dispatchKeyEvent", {
          type: "keyUp",
          modifiers,
          key: input.key,
          windowsVirtualKeyCode: input.keyCode,
          code: input.code,
          isKeypad,
        });
        return;
      }
      // compat: WebKit has one key-down type, and Playwright sends a key
      // with no text as empty text.
      const keyText = input.text ?? "";
      await proxy("Input.dispatchKeyEvent", {
        type: "keyDown",
        modifiers,
        windowsVirtualKeyCode: input.keyCode,
        code: input.code,
        key: input.key,
        text: keyText,
        unmodifiedText: keyText,
        autoRepeat: input.autoRepeat,
        // WebKit's commands are Cocoa selectors, which end in a colon.
        ...(input.commands.length
          ? { macCommands: input.commands.map((command) => `${command}:`) }
          : {}),
        isKeypad,
      });
    },
    async insertText(value) {
      await currentSession().send("Page.insertText", { text: value });
    },
    async tap(x, y, modifiers) {
      await proxy("Input.dispatchTapEvent", {
        x,
        y,
        modifiers: webkitModifiers(modifiers),
      });
    },
    async screenshot(clip: Box | null, fullPage) {
      const page = await call(PAGE_METRICS, []);
      const scrollX = number(page, "scrollX") ?? 0;
      const scrollY = number(page, "scrollY") ?? 0;
      const width = viewport?.width ?? number(page, "width") ?? 0;
      const height = viewport?.height ?? number(page, "height") ?? 0;
      let rect: Box;
      let coordinateSystem: "Viewport" | "Page";
      if (clip) {
        // compat: Playwright takes a clip that leaves the viewport from the
        // document, and one inside it from what's on screen.
        const fits =
          clip.x >= 0 &&
          clip.y >= 0 &&
          clip.x + clip.width <= width &&
          clip.y + clip.height <= height;
        rect = enclosingRect(
          fits ? clip : { ...clip, x: clip.x + scrollX, y: clip.y + scrollY },
        );
        coordinateSystem = fits ? "Viewport" : "Page";
      } else if (fullPage) {
        rect = {
          x: 0,
          y: 0,
          width: number(page, "documentWidth") ?? width,
          height: number(page, "documentHeight") ?? height,
        };
        coordinateSystem = "Page";
      } else {
        rect = { x: 0, y: 0, width, height };
        coordinateSystem = "Viewport";
      }
      const shot = await currentSession().send("Page.snapshotRect", {
        ...rect,
        coordinateSystem,
        format: "png",
      });
      const dataUrl = requireText(shot, "dataURL", "snapshotRect");
      return Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
    },
    async route(handler) {
      const enabled = decide !== null;
      decide = handler;
      if (enabled === (handler !== null)) return;
      // A module an earlier document preloaded stays in the memory cache
      // and loads from it unintercepted, caching disabled or not.
      if (!enabled)
        await connection.browser("Playwright.clearMemoryCache", {
          browserContextId,
        });
      await updateAll((session) => applyInterception(session, !enabled));
    },
    async setExtraHeaders(headers) {
      extraHeaders = headers;
      await updateAll((session) =>
        session.send("Network.setExtraHTTPHeaders", { headers }),
      );
    },
    async answerDialog(accept, promptText) {
      await proxy("Dialog.handleJavaScriptDialog", {
        accept,
        ...(promptText === undefined ? {} : { promptText }),
      });
    },
    on(event, listener) {
      listeners[event].add(listener);
    },
    off(event, listener) {
      listeners[event].delete(listener);
    },
    async close(runBeforeUnload) {
      // With runBeforeUnload the page may stay open; it counts as closed
      // once its proxy is destroyed.
      await connection
        .browser("Playwright.closePage", { pageProxyId, runBeforeUnload })
        .catch(() => undefined);
    },
  };

  return {
    driver,
    pageProxyId,
    async resume() {
      released?.resolve();
      await until(() => commits > 0).catch(() => undefined);
    },
    async grant(origin, granted) {
      await proxy("Emulation.grantPermissions", {
        origin,
        permissions: granted,
      });
    },
    async resetPermissions() {
      await proxy("Emulation.resetPermissions");
    },
  };
}

// compat: the document's size as Playwright measures it for a full-page
// screenshot, with the viewport's scroll and size.
const PAGE_METRICS = `function () {
  const body = document.body;
  const root = document.documentElement;
  const size = (key) => Math.max(body ? body["scroll" + key] : 0, root ? root["scroll" + key] : 0, body ? body["offset" + key] : 0, root ? root["offset" + key] : 0, body ? body["client" + key] : 0, root ? root["client" + key] : 0);
  return {
    scrollX: visualViewport ? visualViewport.pageLeft : scrollX,
    scrollY: visualViewport ? visualViewport.pageTop : scrollY,
    width: innerWidth,
    height: innerHeight,
    documentWidth: size("Width"),
    documentHeight: size("Height"),
  };
}`;

// compat: builds the files in the page and assigns them through a
// DataTransfer, as Playwright does, then fires input and change.
const SET_FILES = `async function (items) {
  const transfer = new DataTransfer();
  for (const item of items) {
    const bytes = Uint8Array.from(atob(item.data), (c) => c.charCodeAt(0));
    transfer.items.add(new File([bytes], item.name, { type: item.mimeType }));
  }
  this.files = transfer.files;
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
}`;
