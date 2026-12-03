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
  HttpCredentials,
  KeptPage,
  KeyInput,
  MediaState,
  MouseInput,
  PageDriver,
  PageEvents,
  PageListener,
  RouteDecision,
  RouteRequest,
  Viewport,
  WaitUntil,
} from "./driver.ts";
import { nowMs, processEnv } from "./env.ts";
import {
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

type Send = (method: string, params?: JsonRecord) => Promise<JsonRecord>;
type SessionHandler = (method: string, params: JsonRecord) => void;

interface Connection {
  readonly browser: Send;
  session(id: string, handler: SessionHandler): Send;
  dropSession(id: string): void;
  close(): Promise<void>;
}

const LEADING_ERROR_NAME = /^\w*Error: /;
const STALE_OBJECT = /context|object/i;
const DRAIN_TIMEOUT_MS = 2_000;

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
  const rpc: RpcChannel = createRpcChannel(
    (message) => socket.send(message),
    (message) => {
      const method = text(message, "method") ?? "";
      const params = record(message, "params");
      const sessionId =
        method === "Target.detachedFromTarget"
          ? text(params, "sessionId")
          : text(message, "sessionId");
      if (sessionId === undefined) return;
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
    dropSession: (id) => handlers.delete(id),
    async close() {
      const deadline = nowMs() + DRAIN_TIMEOUT_MS;
      while (rpc.inFlight() > 0 && nowMs() < deadline) await Bun.sleep(5);
      socket.close();
    },
  };
}

export async function connectChromium(
  ignoreDefaultArgs: readonly string[],
): Promise<BrowserDriver> {
  const args = chromiumArgs(ignoreDefaultArgs);
  // With `statius test --daemon`, the daemon's browser, leased for as
  // long as this file is connected; without one, this worker's own.
  const lease =
    processEnv().STATIUS_DAEMON === "1" ? await leaseChromium(args) : null;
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
  const contexts = new Set<string>();
  // In the browser's profile, so the files that share the browser find
  // them: one worker's, or every run's through the daemon.
  const keptDir = join(running.profile, "statius-kept");
  const open = (id: string): ChromiumContext => {
    contexts.add(id);
    return createContext(connection, id, keptDir, () => contexts.delete(id));
  };
  return {
    name: "chromium",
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
      const kept = claimKept(keptDir, url);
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
      const taken: KeptPage = { context, page };
      return taken;
    },
    async disconnect() {
      await Promise.all(
        [...contexts].map((browserContextId) =>
          connection
            .browser("Target.disposeBrowserContext", { browserContextId })
            .catch(() => undefined),
        ),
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
}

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
function claimOldest(dir: string, room: number): Kept[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }))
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
  return {
    track,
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
      writeFileSync(
        join(keptDir, `${targetId}.json`),
        JSON.stringify({ browserContextId, targetId, url: page.url() }),
      );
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

  const listeners = emptyListeners();
  const protocolListeners = new Map<
    string,
    Set<(params: JsonRecord) => void>
  >();
  const waiters = new Map<string, Set<() => void>>();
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
    handleEvent(method, params);
  });

  // compat: Playwright sends calls in the order the test makes them.
  // Answers to the browser's own events (dialogs, paused requests) and the
  // globalThis lookup a queued call waits on use `direct`, since holding
  // them back behind that call could deadlock it.
  const sequence = createSequencer();
  const send: typeof direct = (method, params = {}) =>
    sequence(
      () => params,
      (ready) => direct(method, ready),
    );

  function handleEvent(method: string, params: JsonRecord): void {
    switch (method) {
      case "Page.frameNavigated": {
        const frame = record(params, "frame");
        if (text(frame, "id") === mainFrameId) {
          currentUrl =
            (text(frame, "url") ?? "") + (text(frame, "urlFragment") ?? "");
          globalObject = null;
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
          throw new Error(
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
        case "continue":
          await direct("Fetch.continueRequest", { requestId });
          return;
        case "abort":
          await direct("Fetch.failRequest", {
            requestId,
            errorReason: "Failed",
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
    // A headless tab is never the focused window; Playwright emulates
    // focus so :focus-visible and focus events behave as in a foreground tab.
    send("Emulation.setFocusEmulationEnabled", { enabled: true }),
    // A picker can't open headless; it becomes a `filechooser` event.
    send("Page.setInterceptFileChooserDialog", { enabled: true }),
  ]);
  const mainFrame = record(record(tree, "frameTree"), "frame");
  mainFrameId = text(mainFrame, "id") ?? "";
  // A kept page is still on the document an earlier file left it on.
  currentUrl =
    (text(mainFrame, "url") ?? currentUrl) +
    (text(mainFrame, "urlFragment") ?? "");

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
    const details = reply.exceptionDetails;
    if (isRecord(details)) {
      const message =
        text(record(details, "exception"), "description") ??
        text(details, "text") ??
        "the page threw";
      throw new Error(message.replace(LEADING_ERROR_NAME, ""));
    }
    return record(reply, "result").value;
  }

  return {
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
    async navigate(url, waitUntil: WaitUntil) {
      const loaded = next(
        waitUntil === "domcontentloaded"
          ? "Page.domContentEventFired"
          : "Page.loadEventFired",
      );
      const reply = await send("Page.navigate", { url });
      const errorText = text(reply, "errorText");
      if (errorText) throw new Error(`navigate to ${url}: ${errorText}`);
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
      const reply = await send("Page.addScriptToEvaluateOnNewDocument", {
        source,
      });
      return requireText(
        reply,
        "identifier",
        "addScriptToEvaluateOnNewDocument",
      );
    },
    async removeInitScript(identifier) {
      await send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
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
    async tap(x, y) {
      await Promise.all([
        send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x, y }],
        }),
        send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }),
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
        captureBeyondViewport: fullPage,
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
