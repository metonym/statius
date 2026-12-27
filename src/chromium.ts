// The Chromium driver: the DevTools protocol over a WebSocket to the
// worker's headless shell, one flat session per page. Commands pipeline:
// a click's move, press and release go out without waiting for replies,
// and a route or dialog can answer while an evaluation is in flight.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { mapLimit } from "./bounded.ts";
import {
  chromiumArgs,
  forgetChromium,
  launchChromium,
  type RunningChromium,
} from "./chromium-launch.ts";
import { protocolCookies } from "./cookies.ts";
import { leaseChromium } from "./daemon-client.ts";
import type {
  Box,
  BrowserDriver,
  ContextDriver,
  DialogEvent,
  FilePayload,
  FrameInfo,
  HttpCredentials,
  KeptPage,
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
import { nowMs, processEnv } from "./env.ts";
import { inPageError, StatiusError } from "./errors.ts";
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
import { createSequencer } from "./order.ts";
import { createRpcChannel, type RpcChannel } from "./rpc.ts";

// Protocol commands sent to a browser at once: one per context, page or
// setting, a few dozen at most, so every one still goes at once.
const COMMANDS_AT_ONCE = 64;

type Send = (method: string, params?: JsonRecord) => Promise<JsonRecord>;
type SessionHandler = (method: string, params: JsonRecord) => void;

interface Connection {
  readonly browser: Send;
  session(id: string, handler: SessionHandler): Send;
  /** Sends to a session without taking its events. */
  send(id: string, method: string, params?: JsonRecord): Promise<JsonRecord>;
  dropSession(id: string): void;
  /** Hands the browser session's own events to `handler`. */
  onBrowserEvent(handler: SessionHandler): void;
  close(): Promise<void>;
}

const LEADING_ERROR_NAME = /^\w*Error: /;
const STALE_OBJECT = /context|object/i;
const DRAIN_TIMEOUT_MS = 2_000;
const FRAME_DETACHED = "the frame has been detached";
// A frame call can land between a navigation's commit and its new
// document's context; past this, the call fails instead of hanging the
// poll that made it.
const CONTEXT_WAIT_MS = 10_000;
// compat: out-of-process iframes, each on its own session, as Playwright
// attaches them; the browser-wide auto-attach reports pages only.
const ATTACH_FRAMES = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [{ type: "iframe" }],
};

async function connect(running: RunningChromium): Promise<Connection> {
  const socket = new WebSocket(running.url);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener(
      "error",
      () => reject(new Error(`no Chrome at ${running.url}`)),
      { once: true },
    );
  });
  const handlers = new Map<string, SessionHandler>();
  let browserHandler: SessionHandler | null = null;
  const rpc: RpcChannel = createRpcChannel(
    (message) => socket.send(message),
    (message) => {
      const method = text(message, "method") ?? "";
      const params = record(message, "params");
      const sessionId =
        method === "Target.detachedFromTarget"
          ? text(params, "sessionId")
          : text(message, "sessionId");
      if (sessionId === undefined) {
        browserHandler?.(method, params);
        return;
      }
      handlers.get(sessionId)?.(
        method === "Target.detachedFromTarget" ? "detached" : method,
        params,
      );
    },
    Boolean(processEnv().STATIUS_DEBUG),
  );
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") rpc.receive(event.data);
  });
  socket.addEventListener("close", () =>
    rpc.fail("Chrome closed the connection"),
  );
  return {
    browser: (method, params = {}) => rpc.send({ method, params }),
    session(id, handler) {
      handlers.set(id, handler);
      return (method, params = {}) =>
        rpc.send({ method, params, sessionId: id });
    },
    send: (id, method, params = {}) =>
      rpc.send({ method, params, sessionId: id }),
    dropSession: (id) => handlers.delete(id),
    onBrowserEvent(handler) {
      browserHandler = handler;
    },
    async close() {
      const deadline = nowMs() + DRAIN_TIMEOUT_MS;
      while (rpc.inFlight() > 0 && nowMs() < deadline) await Bun.sleep(5);
      socket.close();
    },
  };
}

export async function connectChromium(
  ignoreDefaultArgs: readonly string[],
  daemon: boolean,
): Promise<BrowserDriver> {
  const args = chromiumArgs(ignoreDefaultArgs);
  // With `statius test --daemon` or `launch({ daemon })`, the daemon's
  // browser, leased for as long as this file is connected; without one,
  // this worker's own.
  const lease = daemon ? await leaseChromium(args) : null;
  let running = lease
    ? { url: lease.url, profile: lease.profile }
    : await launchChromium(args);
  let connection: Connection;
  try {
    connection = await connect(running);
  } catch {
    // A Chrome that died since an earlier file started it: start another.
    lease?.release();
    if (!lease) forgetChromium(running);
    running = await launchChromium(args);
    connection = await connect(running);
  }
  const released = lease && running.url === lease.url ? lease : null;
  // The browser outlives this file, so the contexts it made must not,
  // except one it keeps for the worker's next file.
  const contexts = new Map<string, ChromiumContext>();
  // In the browser's profile, so the files that share the browser find
  // them: one worker's, or every run's through the daemon.
  const keptDir = join(running.profile, "statius-kept");
  const open = (id: string): ChromiumContext => {
    const context = createContext(connection, id, keptDir, () =>
      contexts.delete(id),
    );
    contexts.set(id, context);
    return context;
  };
  // A new target waits for the debugger, so a popup's context can set
  // it up before its first script runs, as Playwright does. Any other
  // goes on at once: a page from `newPage`, which attaches on its own,
  // and other runs' pages in a daemon's browser. A session that doesn't
  // hold its target is left be: `attachToTarget` reports its own here.
  connection.onBrowserEvent((method, params) => {
    if (method !== "Target.attachedToTarget") return;
    if (flag(params, "waitingForDebugger") !== true) return;
    const sessionId = text(params, "sessionId") ?? "";
    const info = record(params, "targetInfo");
    const context = contexts.get(text(info, "browserContextId") ?? "");
    if (context && text(info, "openerId") !== undefined)
      context.adopt(sessionId, info);
    else void letGo(connection, sessionId);
  });
  // compat: Chromium reports a popup only to a browser-wide auto-attach;
  // a page's own session gets its frames and workers only.
  const [about] = await Promise.all([
    connection.browser("Browser.getVersion"),
    connection.browser("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      filter: [{ type: "page" }],
    }),
  ]);
  return {
    name: "chromium",
    // "HeadlessChrome/156.0.8078.4"
    version: requireText(about, "product", "getVersion").replace(/^.*\//, ""),
    // Chromium sets the locale per page, in `setLocale`.
    async newContext(options) {
      const reply = await connection.browser("Target.createBrowserContext", {
        disposeOnDetach: options.keepable !== true,
      });
      return open(
        requireText(reply, "browserContextId", "createBrowserContext"),
      );
    },
    async takeKept(url) {
      let kept = claimKept(keptDir, url);
      // An earlier run's page goes, context and all: the build it loaded
      // may be gone, and its storage is that run's.
      while (kept && kept.run !== thisRun()) {
        await connection
          .browser("Target.disposeBrowserContext", {
            browserContextId: kept.browserContextId,
          })
          .catch(() => undefined);
        kept = claimKept(keptDir, url);
      }
      if (!kept) return null;
      const { browserContextId, targetId } = kept;
      const targets = await connection.browser("Target.getTargets");
      const alive = list(targets, "targetInfos").some(
        (info) =>
          isRecord(info) &&
          text(info, "targetId") === targetId &&
          text(info, "browserContextId") === browserContextId,
      );
      const context = open(browserContextId);
      if (!alive) {
        await context.dispose();
        return null;
      }
      await Promise.all([
        connection.browser("Storage.clearCookies", { browserContextId }),
        context.clearPermissions(),
      ]);
      const page = await attachPage(connection, targetId);
      context.track(page, targetId);
      const taken: KeptPage = {
        context,
        page,
      };
      return taken;
    },
    // Every process Chrome names: the browser, its renderers, GPU and
    // utilities. A daemon's browser names other runs' pages too.
    async processIds() {
      const reply = await connection.browser("SystemInfo.getProcessInfo");
      return list(reply, "processInfo").flatMap((info) => {
        const id = number(info, "id");
        return id === undefined ? [] : [id];
      });
    },
    async disconnect() {
      await mapLimit(
        [...contexts.keys()],
        COMMANDS_AT_ONCE,
        (browserContextId) =>
          connection
            .browser("Target.disposeBrowserContext", { browserContextId })
            .catch(() => undefined),
      );
      contexts.clear();
      await connection.close();
      released?.release();
    },
  };
}

// compat: Playwright's permission names, as Chrome's Browser domain
// names them.
const PERMISSION_BY_NAME: ReadonlyMap<string, string> = new Map([
  ["clipboard-read", "clipboardReadWrite"],
  ["clipboard-write", "clipboardSanitizedWrite"],
  ["geolocation", "geolocation"],
  ["notifications", "notifications"],
]);

const MAX_KEPT = 4;

interface Kept {
  readonly browserContextId: string;
  readonly targetId: string;
  readonly url: string;
  // Recorded because a daemon's browser outlives a run, and the next
  // run may have rebuilt what the page loaded. "" outside a daemon,
  // where the browser ends with its run.
  readonly run: string;
}

const thisRun = (): string => processEnv().STATIUS_RUN ?? "";

// The host page puts a fixture's query in its URL, so a kept page
// matches on origin and path.
function samePage(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname;
  } catch {
    return url;
  }
}

// The oldest kept entries past `room`, claimed, oldest first: their
// contexts are disposed so a newer page can be kept.
export function claimOldest(dir: string, room: number): Kept[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    // An entry another process claimed since the listing is gone.
    .flatMap((name) => {
      const at = statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs;
      return at === undefined ? [] : [{ name, at }];
    })
    .sort((a, b) => a.at - b.at);
  const evicted: Kept[] = [];
  for (const { name } of entries.slice(0, Math.max(0, entries.length - room))) {
    const entry = join(dir, name);
    const claimed = `${entry}.${process.pid}`;
    try {
      renameSync(entry, claimed);
    } catch {
      continue;
    }
    const raw: unknown = JSON.parse(readFileSync(claimed, "utf8"));
    rmSync(claimed, { force: true });
    if (isRecord(raw) && typeof raw.browserContextId === "string")
      evicted.push({
        browserContextId: raw.browserContextId,
        targetId: "",
        url: "",
        run: "",
      });
  }
  return evicted;
}

// Renaming an entry claims it: of two processes that try, one wins, so a
// page goes to one file only. One on another URL is put back.
function claimKept(dir: string, url: string | undefined): Kept | null {
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const entry = join(dir, name);
    const claimed = `${entry}.${process.pid}`;
    try {
      renameSync(entry, claimed);
    } catch {
      continue;
    }
    const raw: unknown = JSON.parse(readFileSync(claimed, "utf8"));
    const kept: Kept | null =
      isRecord(raw) &&
      typeof raw.browserContextId === "string" &&
      typeof raw.targetId === "string"
        ? {
            browserContextId: raw.browserContextId,
            targetId: raw.targetId,
            url: typeof raw.url === "string" ? raw.url : "",
            run: typeof raw.run === "string" ? raw.run : "",
          }
        : null;
    if (kept && url !== undefined && samePage(kept.url) !== samePage(url)) {
      renameSync(claimed, entry);
      continue;
    }
    rmSync(claimed, { force: true });
    if (kept) return kept;
  }
  return null;
}

interface ChromiumContext extends ContextDriver {
  track(page: PageDriver, targetId: string): void;
  /** Takes a popup, from the session the browser attached it on. */
  adopt(sessionId: string, targetInfo: JsonRecord): void;
}

// A waiting target runs only once each session that holds it says so;
// the session goes after, since the page isn't this connection's.
async function letGo(connection: Connection, sessionId: string): Promise<void> {
  await connection
    .send(sessionId, "Runtime.runIfWaitingForDebugger")
    .catch(() => undefined);
  await connection
    .browser("Target.detachFromTarget", { sessionId })
    .catch(() => undefined);
}

function createContext(
  connection: Connection,
  browserContextId: string,
  keptDir: string,
  release: () => void,
): ChromiumContext {
  const targets = new Map<PageDriver, string>();
  const track = (page: PageDriver, targetId: string): void => {
    targets.set(page, targetId);
    page.on("detached", () => targets.delete(page));
  };
  let popupListener: ((popup: PopupEvent) => void) | null = null;
  return {
    track,
    adopt(sessionId, targetInfo) {
      const targetId = text(targetInfo, "targetId") ?? "";
      const openerId = text(targetInfo, "openerId");
      openPage(connection, targetId, sessionId, true).then(
        (popup) => {
          track(popup.driver, targetId);
          const opener =
            [...targets].find(([, id]) => id === openerId)?.[0] ?? null;
          if (popupListener)
            popupListener({
              page: popup.driver,
              opener,
              resume: () => popup.resume(),
            });
          else void popup.resume();
        },
        // A popup that closed as it opened: let its target go.
        () => void letGo(connection, sessionId),
      );
    },
    onPopup(listener) {
      popupListener = listener;
    },
    async newPage() {
      const target = await connection.browser("Target.createTarget", {
        url: "about:blank",
        browserContextId,
      });
      const targetId = requireText(target, "targetId", "createTarget");
      const page = await attachPage(connection, targetId);
      track(page, targetId);
      return page;
    },
    keep(page) {
      const targetId = targets.get(page);
      if (targetId === undefined)
        return Promise.reject(new Error("keep: the page isn't this context's"));
      // A browser holds a few, so pages don't pile up when files keep
      // more than they take: the oldest go to make room.
      for (const old of claimOldest(keptDir, MAX_KEPT - 1))
        void connection
          .browser("Target.disposeBrowserContext", {
            browserContextId: old.browserContextId,
          })
          .catch(() => undefined);
      mkdirSync(keptDir, { recursive: true });
      // Another worker may claim an entry as soon as its name shows, so it
      // gets the name once it's whole.
      const entry = join(keptDir, `${targetId}.json`);
      writeFileSync(
        `${entry}.partial`,
        JSON.stringify({
          browserContextId,
          targetId,
          url: page.url(),
          run: thisRun(),
        }),
      );
      renameSync(`${entry}.partial`, entry);
      release();
      return Promise.resolve();
    },
    async cookies() {
      const reply = await connection.browser("Storage.getCookies", {
        browserContextId,
      });
      return protocolCookies(reply, 1);
    },
    async addCookies(cookies) {
      await connection.browser("Storage.setCookies", {
        cookies,
        browserContextId,
      });
    },
    async clearCookies() {
      await connection.browser("Storage.clearCookies", { browserContextId });
    },
    async grantPermissions(permissions, origin) {
      await connection.browser("Browser.grantPermissions", {
        permissions: permissions.map((p) => PERMISSION_BY_NAME.get(p) ?? p),
        origin,
        browserContextId,
      });
    },
    async clearPermissions() {
      await connection
        .browser("Browser.resetPermissions", { browserContextId })
        .catch(() => undefined);
    },
    async dispose() {
      release();
      await connection
        .browser("Target.disposeBrowserContext", { browserContextId })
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

const NETWORK_EVENTS: ReadonlySet<string> = new Set([
  "request",
  "response",
  "requestfinished",
  "requestfailed",
]);

// compat: newer Chromium sends a body in `postDataEntries`, older
// in `postData`.
function postBytes(request: JsonRecord): Uint8Array | null {
  const entries = list(request, "postDataEntries");
  if (entries.length)
    return Buffer.concat(
      entries.map((entry) => Buffer.from(text(entry, "bytes") ?? "", "base64")),
    );
  const postData = text(request, "postData");
  return postData === undefined ? null : Buffer.from(postData);
}

function originOf(url: string): string {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return "";
  }
}

const MOUSE_TYPE = {
  move: "mouseMoved",
  down: "mousePressed",
  up: "mouseReleased",
} as const;

const DIALOG_TYPES: ReadonlySet<string> = new Set([
  "alert",
  "confirm",
  "prompt",
  "beforeunload",
]);

function isDialogType(value: string): value is DialogEvent["type"] {
  return DIALOG_TYPES.has(value);
}

async function attachPage(
  connection: Connection,
  targetId: string,
): Promise<PageDriver> {
  const attached = await connection.browser("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  const sessionId = requireText(attached, "sessionId", "attachToTarget");
  return (await openPage(connection, targetId, sessionId)).driver;
}

interface FrameSession {
  readonly id: string;
  readonly send: Send;
}

interface FrameState {
  readonly id: string;
  readonly parentId: string | null;
  name: string;
  url: string;
  session: FrameSession;
  /** The document's default execution context, once it has one. */
  context: number | null;
}

interface OpenedPage {
  readonly driver: PageDriver;
  /** Runs a held target, as `PopupEvent` does. */
  resume(): Promise<void>;
}

// A popup's target is `held`: it waits for the debugger, and one opened
// with noopener answers nothing until it runs. Its calls go out in order
// and return at once, and `resume` runs it, then waits for their replies,
// so its first request already meets the routes, as Playwright's does.
async function openPage(
  connection: Connection,
  targetId: string,
  sessionId: string,
  held = false,
): Promise<OpenedPage> {
  const listeners = emptyListeners();
  const protocolListeners = new Map<
    string,
    Set<(params: JsonRecord) => void>
  >();
  const waiters = new Map<string, Set<() => void>>();
  const firstCommit = Promise.withResolvers<void>();
  let currentUrl = "about:blank";
  let mainFrameId = "";
  let globalObject: Promise<string> | null = null;
  let decide: ((request: RouteRequest) => Promise<RouteDecision>) | null = null;
  let credentials: HttpCredentials | null = null;
  // compat: a second challenge to a request that got the credentials
  // means they were wrong, and Playwright cancels it.
  const authenticated = new Set<string>();
  let fetchState = "off";
  let networkEnabled = false;
  // Each redirect hop reuses the protocol's requestId, so a hop gets its
  // own id: the requestId, then `requestId#1`, `#2`.
  const hops = new Map<string, { id: string; count: number }>();

  function emit<K extends keyof PageEvents>(
    event: K,
    payload: PageEvents[K],
  ): void {
    for (const listener of listeners[event]) listener(payload);
  }

  function next(method: string): Promise<void> {
    return new Promise((resolve) => {
      let set = waiters.get(method);
      if (!set) waiters.set(method, (set = new Set()));
      set.add(resolve);
    });
  }

  const direct = connection.session(sessionId, (method, params) => {
    const pending = waiters.get(method);
    if (pending) {
      waiters.delete(method);
      for (const resolve of pending) resolve();
    }
    for (const listener of protocolListeners.get(method) ?? [])
      listener(params);
    trackFrame(mainSession, method, params);
    handleEvent(method, params);
  });

  // compat: Playwright sends calls in the order the test makes them.
  // Answers to the browser's own events (dialogs, paused requests) and the
  // globalThis lookup a queued call waits on use `direct`, since holding
  // them back behind that call could deadlock it.
  const sequence = createSequencer();
  const ordered: typeof direct = (method, params = {}) =>
    sequence(
      () => params,
      (ready) => direct(method, ready),
    );
  let unanswered: Promise<unknown>[] | null = held ? [] : null;
  const send: typeof direct = (method, params = {}) => {
    const reply = ordered(method, params);
    if (!unanswered) return reply;
    unanswered.push(reply.catch(() => undefined));
    return Promise.resolve({});
  };
  // Init scripts get statius's own ids, since a held page's call returns
  // before the browser names the script.
  const initScripts = new Map<string, Promise<string>>();
  let nextScriptId = 0;
  const bindings = new Map<string, (payload: string) => void>();
  // An out-of-process frame starts without the page's init scripts, so
  // each gets them when it attaches, and keeps its own identifiers.
  const initSources = new Map<string, string>();
  const frameScripts = new Map<FrameSession, Map<string, Promise<string>>>();

  // invariant: a frame's calls go to the session that runs its
  // document, which changes when it navigates to another site.
  const mainSession: FrameSession = { id: sessionId, send: direct };
  const frames = new Map<string, FrameState>();
  const contextWaits = new Set<() => boolean>();

  function settleContexts(): void {
    for (const check of contextWaits) check();
  }

  function removeFrame(id: string): void {
    if (!frames.delete(id)) return;
    for (const frame of [...frames.values()])
      if (frame.parentId === id) removeFrame(frame.id);
  }

  function trackFrame(
    session: FrameSession,
    method: string,
    params: JsonRecord,
  ): void {
    switch (method) {
      case "Page.frameAttached": {
        const id = text(params, "frameId") ?? "";
        const existing = frames.get(id);
        // An out-of-process frame that comes back into this process.
        if (existing) existing.session = session;
        else
          frames.set(id, {
            id,
            parentId: text(params, "parentFrameId") ?? null,
            name: "",
            url: "",
            session,
            context: null,
          });
        break;
      }
      case "Page.frameNavigated": {
        const payload = record(params, "frame");
        const id = text(payload, "id") ?? "";
        let frame = frames.get(id);
        if (!frame) {
          frame = {
            id,
            parentId: text(payload, "parentId") ?? null,
            name: "",
            url: "",
            session,
            context: null,
          };
          frames.set(id, frame);
        }
        frame.name = text(payload, "name") ?? "";
        frame.url =
          (text(payload, "url") ?? "") + (text(payload, "urlFragment") ?? "");
        break;
      }
      case "Page.navigatedWithinDocument": {
        const frame = frames.get(text(params, "frameId") ?? "");
        if (frame) frame.url = text(params, "url") ?? frame.url;
        break;
      }
      case "Page.frameDetached":
        // A swap moves the frame to its own process, which attaches next.
        if (text(params, "reason") !== "swap")
          removeFrame(text(params, "frameId") ?? "");
        break;
      case "Runtime.executionContextCreated": {
        const context = record(params, "context");
        const aux = record(context, "auxData");
        const frame = frames.get(text(aux, "frameId") ?? "");
        if (!frame || aux.isDefault !== true) break;
        frame.session = session;
        frame.context = number(context, "id") ?? null;
        break;
      }
      case "Runtime.executionContextDestroyed": {
        const id = number(params, "executionContextId");
        for (const frame of frames.values())
          if (frame.session === session && frame.context === id)
            frame.context = null;
        break;
      }
      case "Runtime.executionContextsCleared":
        for (const frame of frames.values())
          if (frame.session === session) frame.context = null;
        break;
      case "Target.attachedToTarget":
        attachFrame(session, params);
        break;
      default:
        return;
    }
    settleContexts();
  }

  function attachFrame(parent: FrameSession, params: JsonRecord): void {
    const childId = text(params, "sessionId") ?? "";
    const info = record(params, "targetInfo");
    if (text(info, "type") !== "iframe") {
      void letGo(connection, childId);
      return;
    }
    // compat: Chromium names an out-of-process frame's target for the
    // frame, which is how the frame finds its session.
    const frameId = text(info, "targetId") ?? "";
    const child: FrameSession = {
      id: childId,
      send: connection.session(childId, (method, params) => {
        if (method === "detached") void detachFrame(parent, child, frameId);
        else trackFrame(child, method, params);
      }),
    };
    const frame = frames.get(frameId);
    if (frame) {
      frame.session = child;
      frame.context = null;
    }
    const scripts = new Map<string, Promise<string>>();
    frameScripts.set(child, scripts);
    for (const [id, source] of initSources)
      scripts.set(id, addScript(child, source));
    void Promise.all([
      child.send("Page.enable"),
      child.send("Runtime.enable"),
      child.send("Target.setAutoAttach", ATTACH_FRAMES),
      ...scripts.values(),
    ])
      .catch(() => undefined)
      .then(() => child.send("Runtime.runIfWaitingForDebugger"))
      .catch(() => undefined);
  }

  // compat: as Playwright tells them apart, a frame whose session ends is
  // gone unless its parent took it back into its own process, which the
  // parent reports before answering a round trip.
  async function detachFrame(
    parent: FrameSession,
    child: FrameSession,
    frameId: string,
  ): Promise<void> {
    connection.dropSession(child.id);
    frameScripts.delete(child);
    await parent
      .send("Runtime.evaluate", { expression: "0" })
      .catch(() => undefined);
    if (frames.get(frameId)?.session === child) removeFrame(frameId);
    for (const frame of [...frames.values()])
      if (frame.session === child) removeFrame(frame.id);
    settleContexts();
  }

  function addScript(session: FrameSession, source: string): Promise<string> {
    return session
      .send("Page.addScriptToEvaluateOnNewDocument", { source })
      .then((reply) =>
        requireText(reply, "identifier", "addScriptToEvaluateOnNewDocument"),
      );
  }

  function frameList(): FrameInfo[] {
    const list: FrameInfo[] = [];
    const visit = (frame: FrameState, parentId: string | null): void => {
      list.push({
        id: frame.id,
        parentId,
        name: frame.name,
        url: parentId === null ? currentUrl : frame.url,
      });
      for (const child of frames.values())
        if (child.parentId === frame.id) visit(child, frame.id);
    };
    const main = frames.get(mainFrameId);
    if (main) visit(main, null);
    return list;
  }

  // A call that lands between a navigation's commit and the new
  // document's start has no context to run in yet, so it waits for one.
  function frameContext(frameId: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const check = (): boolean => {
        const frame = frames.get(frameId);
        const context = frame ? frame.context : null;
        if (frame && context === null) return false;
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

  function handleEvent(method: string, params: JsonRecord): void {
    switch (method) {
      case "Page.frameNavigated": {
        const frame = record(params, "frame");
        if (text(frame, "id") === mainFrameId) {
          currentUrl =
            (text(frame, "url") ?? "") + (text(frame, "urlFragment") ?? "");
          globalObject = null;
          firstCommit.resolve();
          emit("url", currentUrl);
        }
        return;
      }
      case "Page.navigatedWithinDocument":
        if (text(params, "frameId") === mainFrameId) {
          currentUrl = text(params, "url") ?? currentUrl;
          emit("url", currentUrl);
        }
        return;
      case "Runtime.executionContextsCleared":
        globalObject = null;
        return;
      case "Page.javascriptDialogOpening": {
        const type = text(params, "type") ?? "alert";
        emit("dialog", {
          type: isDialogType(type) ? type : "alert",
          message: text(params, "message") ?? "",
          defaultValue: text(params, "defaultPrompt") ?? "",
        });
        return;
      }
      case "Runtime.bindingCalled":
        bindings.get(text(params, "name") ?? "")?.(
          text(params, "payload") ?? "",
        );
        return;
      case "Fetch.requestPaused":
        void answerRequest(params);
        return;
      case "Fetch.authRequired":
        void answerAuth(params);
        return;
      case "Network.requestWillBeSent":
        onRequest(params);
        return;
      case "Network.responseReceived": {
        const hop = hops.get(text(params, "requestId") ?? "");
        if (hop)
          emitResponse(
            text(params, "requestId") ?? "",
            hop.id,
            record(params, "response"),
            true,
          );
        return;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed": {
        const requestId = text(params, "requestId") ?? "";
        const hop = hops.get(requestId);
        if (!hop) return;
        hops.delete(requestId);
        if (method === "Network.loadingFinished")
          emit("requestfinished", hop.id);
        else
          emit("requestfailed", {
            requestId: hop.id,
            errorText: text(params, "errorText") ?? "net::ERR_FAILED",
          });
        return;
      }
      case "Page.fileChooserOpened": {
        const backendNodeId = number(params, "backendNodeId");
        emit("filechooser", {
          multiple: text(params, "mode") === "selectMultiple",
          setFiles: (files) => setNodeFiles(backendNodeId, files),
        });
        return;
      }
      case "Runtime.consoleAPICalled":
        emit("console", {
          type: text(params, "type") ?? "log",
          text: list(params, "args")
            .map((arg) => {
              const value = isRecord(arg) ? arg.value : undefined;
              return value === undefined
                ? (text(arg, "description") ?? "")
                : typeof value === "string"
                  ? value
                  : JSON.stringify(value);
            })
            .join(" "),
        });
        return;
      case "Runtime.exceptionThrown": {
        const details = record(params, "exceptionDetails");
        emit(
          "pageerror",
          new Error(
            text(record(details, "exception"), "description") ??
              text(details, "text") ??
              "an error the page threw",
          ),
        );
        return;
      }
      case "detached":
        connection.dropSession(sessionId);
        frames.clear();
        settleContexts();
        firstCommit.resolve();
        emit("detached", undefined);
        return;
      default:
        return;
    }
  }

  function onRequest(params: JsonRecord): void {
    const requestId = text(params, "requestId") ?? "";
    const request = record(params, "request");
    let hop = hops.get(requestId);
    let redirectedFrom: string | null = null;
    // compat: as in Playwright, a redirect ends the hop before it with its
    // response, and the next hop is a new request.
    const redirect = record(params, "redirectResponse");
    if (hop && Object.keys(redirect).length) {
      redirectedFrom = hop.id;
      emitResponse(requestId, hop.id, redirect, false);
      emit("requestfinished", hop.id);
      hop = { id: `${requestId}#${hop.count + 1}`, count: hop.count + 1 };
    } else hop = { id: requestId, count: 0 };
    hops.set(requestId, hop);
    const type = text(params, "type") ?? "Other";
    emit("request", {
      id: hop.id,
      url: (text(request, "url") ?? "") + (text(request, "urlFragment") ?? ""),
      method: text(request, "method") ?? "GET",
      headers: texts(request, "headers"),
      postData: postBytes(request),
      resourceType: type.toLowerCase(),
      isNavigation:
        type === "Document" && requestId === text(params, "loaderId"),
      redirectedFrom,
    });
  }

  function emitResponse(
    requestId: string,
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
        const reply = await direct("Network.getResponseBody", { requestId });
        const body = text(reply, "body") ?? "";
        return Buffer.from(
          body,
          reply.base64Encoded === true ? "base64" : "utf8",
        );
      },
    });
  }

  async function answerRequest(params: JsonRecord): Promise<void> {
    const requestId = text(params, "requestId") ?? "";
    const request = record(params, "request");
    const routeRequest: RouteRequest = {
      url: text(request, "url") ?? "",
      method: text(request, "method") ?? "GET",
      headers: texts(request, "headers"),
      postData: text(request, "postData") ?? null,
    };
    // A request the page has moved on from can't be answered; Playwright
    // ignores that too.
    try {
      const decision: RouteDecision = decide
        ? await decide(routeRequest)
        : { kind: "continue" };
      switch (decision.kind) {
        case "continue": {
          const { url, method, headers, postData } = decision.overrides ?? {};
          await direct("Fetch.continueRequest", {
            requestId,
            url,
            method,
            // compat: Playwright leaves the cookies to the browser here.
            headers:
              headers &&
              Object.entries(headers)
                .filter(([name]) => name !== "cookie")
                .map(([name, value]) => ({ name, value })),
            postData: postData && Buffer.from(postData).toString("base64"),
          });
          return;
        }
        case "abort":
          await direct("Fetch.failRequest", {
            requestId,
            errorReason: decision.reason.chromium,
          });
          return;
        case "fulfill":
          await direct("Fetch.fulfillRequest", {
            requestId,
            responseCode: decision.status,
            responseHeaders: Object.entries(decision.headers).map(
              ([name, value]) => ({ name, value }),
            ),
            body: Buffer.from(decision.body).toString("base64"),
          });
          return;
      }
    } catch {
      await direct("Fetch.continueRequest", { requestId }).catch(
        () => undefined,
      );
    }
  }

  // compat: as Playwright answers a challenge: the credentials once for
  // their origin, then cancel.
  async function answerAuth(params: JsonRecord): Promise<void> {
    const requestId = text(params, "requestId") ?? "";
    const url = text(record(params, "request"), "url") ?? "";
    const given =
      credentials &&
      (credentials.origin === undefined ||
        originOf(url) === credentials.origin.toLowerCase())
        ? credentials
        : null;
    let authChallengeResponse: JsonRecord = { response: "Default" };
    if (authenticated.has(requestId))
      authChallengeResponse = { response: "CancelAuth" };
    else if (given) {
      authenticated.add(requestId);
      authChallengeResponse = {
        response: "ProvideCredentials",
        username: given.username,
        password: given.password,
      };
    }
    await direct("Fetch.continueWithAuth", {
      requestId,
      authChallengeResponse,
    }).catch(() => undefined);
  }

  // Routes and credentials both pause requests in the Fetch domain; it
  // stays on while either needs it.
  async function syncFetch(): Promise<void> {
    const next =
      credentials !== null ? "auth" : decide !== null ? "route" : "off";
    if (next === fetchState) return;
    fetchState = next;
    // compat: a response from the cache never pauses in Fetch, so the
    // cache is off while it's on, as Playwright does; the setting is the
    // Network domain's.
    if (!networkEnabled) {
      networkEnabled = true;
      await send("Network.enable");
    }
    await send("Network.setCacheDisabled", { cacheDisabled: next !== "off" });
    if (next === "off") await send("Fetch.disable");
    else
      await send("Fetch.enable", {
        handleAuthRequests: next === "auth",
        patterns: [{ urlPattern: "*" }],
      });
  }

  async function setNodeFiles(
    backendNodeId: number | undefined,
    files: readonly FilePayload[],
  ): Promise<void> {
    const node = await send("DOM.resolveNode", { backendNodeId });
    const objectId = requireText(
      record(node, "object"),
      "objectId",
      "resolveNode",
    );
    await send("Runtime.callFunctionOn", {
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
  }

  function global(): Promise<string> {
    globalObject ??= direct("Runtime.evaluate", {
      expression: "globalThis",
    }).then((reply) =>
      requireText(record(reply, "result"), "objectId", "globalThis"),
    );
    return globalObject;
  }

  async function callOnce(
    functionSource: string,
    args: readonly unknown[],
  ): Promise<JsonRecord> {
    return sequence(
      async () => ({
        functionDeclaration: functionSource,
        objectId: await global(),
        arguments: args.map((value) => (value === undefined ? {} : { value })),
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      }),
      (params) => direct("Runtime.callFunctionOn", params),
    );
  }

  const [, , tree] = await Promise.all([
    send("Runtime.enable"),
    send("Page.enable"),
    send("Page.getFrameTree"),
    send("Target.setAutoAttach", ATTACH_FRAMES),
    // A headless tab is never the focused window; Playwright emulates
    // focus so :focus-visible and focus events behave as in a foreground tab.
    send("Emulation.setFocusEmulationEnabled", { enabled: true }),
    // A picker can't open headless; it becomes a `filechooser` event.
    send("Page.setInterceptFileChooserDialog", { enabled: true }),
  ]);
  const mainFrame = record(record(tree, "frameTree"), "frame");
  // A held page's tree hasn't come; its main frame is named for its target.
  mainFrameId = text(mainFrame, "id") ?? targetId;
  // A kept page is still on the document an earlier file left it on.
  currentUrl =
    (text(mainFrame, "url") ?? currentUrl) +
    (text(mainFrame, "urlFragment") ?? "");
  const addTree = (node: JsonRecord, parentId: string | null): void => {
    const frame = record(node, "frame");
    const id = text(frame, "id") ?? (parentId === null ? mainFrameId : "");
    if (!frames.has(id))
      frames.set(id, {
        id,
        parentId,
        name: text(frame, "name") ?? "",
        url: (text(frame, "url") ?? "") + (text(frame, "urlFragment") ?? ""),
        session: mainSession,
        context: null,
      });
    for (const child of list(node, "childFrames"))
      if (isRecord(child)) addTree(child, id);
  };
  addTree(record(tree, "frameTree"), null);

  async function call(
    functionSource: string,
    args: readonly unknown[],
  ): Promise<unknown> {
    let reply: JsonRecord;
    try {
      reply = await callOnce(functionSource, args);
    } catch (error) {
      // A navigation released the old document's globalThis.
      if (!STALE_OBJECT.test(String(error))) throw error;
      globalObject = null;
      reply = await callOnce(functionSource, args);
    }
    return callResult(reply);
  }

  // Capturing past the viewport resizes the page for a moment, which it
  // sees; Playwright asks for it only when the page overflows.
  async function overflowsViewport(): Promise<boolean> {
    const metrics = await send("Page.getLayoutMetrics");
    const content = record(metrics, "cssContentSize");
    const view = record(metrics, "cssLayoutViewport");
    return (
      (number(content, "width") ?? 0) > (number(view, "clientWidth") ?? 0) ||
      (number(content, "height") ?? 0) > (number(view, "clientHeight") ?? 0)
    );
  }

  async function callInFrame(
    frameId: string,
    functionSource: string,
    args: readonly unknown[],
  ): Promise<unknown> {
    if (frameId === mainFrameId) return call(functionSource, args);
    for (let attempt = 0; ; attempt += 1) {
      const frame = frames.get(frameId);
      if (!frame) throw new StatiusError("ST_FRAME_DETACHED", FRAME_DETACHED);
      const executionContextId = await frameContext(frameId);
      try {
        const reply = await sequence(
          () => ({
            functionDeclaration: functionSource,
            executionContextId,
            arguments: args.map((value) =>
              value === undefined ? {} : { value },
            ),
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
          }),
          (params) => frame.session.send("Runtime.callFunctionOn", params),
        );
        return callResult(reply);
      } catch (error) {
        // A navigation destroyed the context: wait for the next one.
        if (attempt > 0 || !STALE_OBJECT.test(String(error))) throw error;
        if (frame.context === executionContextId) frame.context = null;
      }
    }
  }

  function callResult(reply: JsonRecord): unknown {
    const details = reply.exceptionDetails;
    if (isRecord(details)) {
      const message =
        text(record(details, "exception"), "description") ??
        text(details, "text") ??
        "the page threw";
      throw inPageError(message.replace(LEADING_ERROR_NAME, ""));
    }
    return record(reply, "result").value;
  }

  const driver: PageDriver = {
    protocol: {
      send: (method, params) => send(method, params ?? {}),
      on(event, listener) {
        let set = protocolListeners.get(event);
        if (!set) protocolListeners.set(event, (set = new Set()));
        set.add(listener);
      },
      off(event, listener) {
        protocolListeners.get(event)?.delete(listener);
      },
    },
    call,
    frames: frameList,
    callInFrame,
    async navigate(url, waitUntil: WaitUntil) {
      const loaded = next(
        waitUntil === "domcontentloaded"
          ? "Page.domContentEventFired"
          : "Page.loadEventFired",
      );
      const reply = await send("Page.navigate", { url });
      const errorText = text(reply, "errorText");
      if (errorText)
        throw new StatiusError(
          "ST_NAVIGATION_FAILED",
          `navigate to ${url}: ${errorText}`,
        );
      currentUrl = url;
      // A same-document navigation (a hash change) loads nothing.
      if (waitUntil === "commit" || text(reply, "loaderId") === undefined)
        return;
      await loaded;
    },
    async reload() {
      const loaded = next("Page.loadEventFired");
      await send("Page.reload");
      await loaded;
    },
    url: () => currentUrl,
    async addInitScript(source) {
      nextScriptId += 1;
      const id = String(nextScriptId);
      const identifier = ordered("Page.addScriptToEvaluateOnNewDocument", {
        source,
      }).then((reply) =>
        requireText(reply, "identifier", "addScriptToEvaluateOnNewDocument"),
      );
      initScripts.set(id, identifier);
      initSources.set(id, source);
      for (const [frame, scripts] of frameScripts)
        scripts.set(id, addScript(frame, source));
      if (unanswered) unanswered.push(identifier.catch(() => undefined));
      else await identifier;
      return id;
    },
    async removeInitScript(id) {
      const identifier = initScripts.get(id);
      if (identifier === undefined) return;
      initScripts.delete(id);
      initSources.delete(id);
      for (const [frame, scripts] of frameScripts) {
        const own = scripts.get(id);
        scripts.delete(id);
        if (own)
          void own
            .then((ownIdentifier) =>
              frame.send("Page.removeScriptToEvaluateOnNewDocument", {
                identifier: ownIdentifier,
              }),
            )
            .catch(() => undefined);
      }
      await send("Page.removeScriptToEvaluateOnNewDocument", {
        identifier: await identifier,
      });
    },
    async addBinding(name, listener) {
      bindings.set(name, listener);
      // It covers the document there now and every one after.
      await send("Runtime.addBinding", { name });
    },
    async setViewport(viewport: Viewport, deviceScaleFactor, mobile) {
      await send("Emulation.setDeviceMetricsOverride", {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor,
        mobile,
      });
    },
    async emulateMedia(state: MediaState) {
      await send("Emulation.setEmulatedMedia", {
        media: state.media ?? "",
        features: [
          { name: "prefers-color-scheme", value: state.colorScheme ?? "" },
          { name: "prefers-reduced-motion", value: state.reducedMotion ?? "" },
          { name: "forced-colors", value: state.forcedColors ?? "" },
          { name: "prefers-contrast", value: state.contrast ?? "" },
        ],
      });
    },
    async setTouch(enabled) {
      await send("Emulation.setTouchEmulationEnabled", {
        enabled,
        maxTouchPoints: 1,
      });
    },
    async setOffline(offline) {
      await send("Network.enable");
      await send("Network.emulateNetworkConditions", {
        offline,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
    },
    async setLocale(locale) {
      await send("Emulation.setLocaleOverride", { locale });
    },
    async setTimezone(timezoneId) {
      await send("Emulation.setTimezoneOverride", { timezoneId });
    },
    async setScriptsEnabled(enabled) {
      await send("Emulation.setScriptExecutionDisabled", { value: !enabled });
    },
    async setUserAgent(userAgent) {
      // An empty override restores the browser's own.
      await send("Emulation.setUserAgentOverride", {
        userAgent: userAgent ?? "",
      });
    },
    async setGeolocation(geolocation) {
      if (geolocation)
        await send("Emulation.setGeolocationOverride", { ...geolocation });
      else await send("Emulation.clearGeolocationOverride");
    },
    async setBypassCSP(enabled) {
      await send("Page.setBypassCSP", { enabled });
    },
    async setIgnoreHTTPSErrors(ignore) {
      await send("Security.setIgnoreCertificateErrors", { ignore });
    },
    async setHttpCredentials(value) {
      credentials = value;
      authenticated.clear();
      await syncFetch();
    },
    async mouse(input: MouseInput) {
      if (input.type === "wheel") {
        await send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: input.x,
          y: input.y,
          deltaX: input.deltaX,
          deltaY: input.deltaY,
          modifiers: input.modifiers,
        });
        return;
      }
      await send("Input.dispatchMouseEvent", {
        type: MOUSE_TYPE[input.type],
        x: input.x,
        y: input.y,
        button: input.button,
        buttons: input.buttons,
        clickCount: input.clickCount,
        modifiers: input.modifiers,
      });
    },
    async key(input: KeyInput) {
      const down = input.type === "down";
      await send("Input.dispatchKeyEvent", {
        type: down ? (input.text ? "keyDown" : "rawKeyDown") : "keyUp",
        modifiers: input.modifiers,
        windowsVirtualKeyCode: input.keyCode,
        code: input.code,
        key: input.key,
        location: input.location,
        ...(down && input.text
          ? { text: input.text, unmodifiedText: input.text }
          : {}),
        ...(down
          ? {
              autoRepeat: input.autoRepeat,
              isKeypad: false,
              ...(input.commands.length ? { commands: input.commands } : {}),
            }
          : {}),
      });
    },
    async insertText(value) {
      await send("Input.insertText", { text: value });
    },
    async tap(x, y, modifiers) {
      await Promise.all([
        send("Input.dispatchTouchEvent", {
          type: "touchStart",
          modifiers,
          touchPoints: [{ x, y }],
        }),
        send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          modifiers,
          touchPoints: [],
        }),
      ]);
    },
    async screenshot(clip: Box | null, fullPage) {
      let pageClip: JsonRecord | undefined;
      if (clip) {
        // CDP's clip is in page coordinates, so the viewport clip gains the
        // scroll offset.
        const scroll = await call(
          "function () { return { x: visualViewport.pageLeft, y: visualViewport.pageTop }; }",
          [],
        );
        pageClip = {
          x: clip.x + (number(scroll, "x") ?? 0),
          y: clip.y + (number(scroll, "y") ?? 0),
          width: clip.width,
          height: clip.height,
          scale: 1,
        };
      }
      const reply = await send("Page.captureScreenshot", {
        format: "png",
        ...(pageClip ? { clip: pageClip } : {}),
        captureBeyondViewport: fullPage && (await overflowsViewport()),
      });
      return Buffer.from(
        requireText(reply, "data", "captureScreenshot"),
        "base64",
      );
    },
    async route(handler) {
      decide = handler;
      await syncFetch();
    },
    async setExtraHeaders(headers) {
      // The headers belong to the Network domain, which must be on.
      if (!networkEnabled) {
        networkEnabled = true;
        await send("Network.enable");
      }
      await send("Network.setExtraHTTPHeaders", { headers });
    },
    async answerDialog(accept, promptText) {
      await direct("Page.handleJavaScriptDialog", {
        accept,
        ...(promptText === undefined ? {} : { promptText }),
      });
    },
    on(event, listener) {
      listeners[event].add(listener);
      // compat: Playwright reports the network always; statius asks
      // Chromium for it once a test listens, and calls after this one
      // queue behind the request.
      if (NETWORK_EVENTS.has(event) && !networkEnabled) {
        networkEnabled = true;
        void send("Network.enable").catch(() => undefined);
      }
    },
    off(event, listener) {
      listeners[event].delete(listener);
    },
    async close(runBeforeUnload) {
      if (runBeforeUnload) {
        // The page's beforeunload may keep it open; it counts as closed
        // once its target detaches.
        await send("Page.close");
        return;
      }
      await connection
        .browser("Target.closeTarget", { targetId })
        .catch(() => undefined);
    },
  };
  return {
    driver,
    async resume() {
      const pending = unanswered ?? [];
      unanswered = null;
      await ordered("Runtime.runIfWaitingForDebugger").catch(() => undefined);
      await Promise.all(pending);
      await firstCommit.promise;
    },
  };
}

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
