// Playwright's `Route`: one intercepted request, answered once by
// continuing it, aborting it, or fulfilling it with a response.

import { AsyncLocalStorage } from "node:async_hooks";

import type {
  AbortReason,
  RequestOverrides,
  RouteDecision,
  RouteRequest,
} from "./driver.ts";
import { StatiusError } from "./errors.ts";
import { errorText } from "./poll.ts";
import { addSoftError } from "./soft-errors.ts";

export interface FetchedResponse {
  status(): number;
  headers(): Record<string, string>;
  text(): Promise<string>;
  body(): Promise<Buffer>;
  json(): Promise<unknown>;
}

export interface FulfillOptions {
  readonly status?: number;
  readonly contentType?: string;
  readonly body?: string | Uint8Array;
  readonly headers?: Readonly<Record<string, string>>;
  readonly json?: unknown;
  readonly response?: FetchedResponse;
}

export interface ContinueOptions {
  /** Where the request goes instead, over the same protocol. */
  readonly url?: string;
  readonly method?: string;
  /** Replaces the request's headers, except those the browser sets. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Text and bytes are sent as they are, anything else as JSON. */
  readonly postData?: unknown;
}

export interface RouteRequestView {
  url(): string;
  method(): string;
  headers(): Readonly<Record<string, string>>;
  postData(): string | null;
}

export interface Route {
  request(): RouteRequestView;
  /** The response the request would get, fetched from Bun. */
  fetch(): Promise<FetchedResponse>;
  fulfill(options: FulfillOptions): Promise<void>;
  continue(options?: ContinueOptions): Promise<void>;
  /** Fails the request, by default with `"failed"`. */
  abort(errorCode?: string): Promise<void>;
}

const GENERAL = "General";
// compat: Playwright's error codes, with the reason each browser gives.
const ABORT_REASONS: ReadonlyMap<string, AbortReason> = new Map([
  ["aborted", { chromium: "Aborted", webkit: "Cancellation" }],
  ["accessdenied", { chromium: "AccessDenied", webkit: "AccessControl" }],
  ["addressunreachable", { chromium: "AddressUnreachable", webkit: GENERAL }],
  ["blockedbyclient", { chromium: "BlockedByClient", webkit: "Cancellation" }],
  ["blockedbyresponse", { chromium: "BlockedByResponse", webkit: GENERAL }],
  ["connectionaborted", { chromium: "ConnectionAborted", webkit: GENERAL }],
  ["connectionclosed", { chromium: "ConnectionClosed", webkit: GENERAL }],
  ["connectionfailed", { chromium: "ConnectionFailed", webkit: GENERAL }],
  ["connectionrefused", { chromium: "ConnectionRefused", webkit: GENERAL }],
  ["connectionreset", { chromium: "ConnectionReset", webkit: GENERAL }],
  [
    "internetdisconnected",
    { chromium: "InternetDisconnected", webkit: GENERAL },
  ],
  ["namenotresolved", { chromium: "NameNotResolved", webkit: GENERAL }],
  ["timedout", { chromium: "TimedOut", webkit: "Timeout" }],
  ["failed", { chromium: "Failed", webkit: GENERAL }],
]);

// compat: the headers Playwright leaves as the browser set them.
const BROWSER_HEADER =
  /^(?:accept-charset|accept-encoding|access-control-request-headers|access-control-request-method|connection|content-length|cookie|date|dnt|expect|host|keep-alive|origin|referer|set-cookie|te|trailer|transfer-encoding|upgrade|via|proxy-.*|sec-.*)$/i;

function overrideHeaders(
  original: Readonly<Record<string, string>>,
  given: Readonly<Record<string, string>>,
): Record<string, string> {
  const pick = (
    headers: Readonly<Record<string, string>>,
    fromBrowser: boolean,
  ): Record<string, string> =>
    Object.fromEntries(
      Object.entries(headers).filter(
        ([name]) => BROWSER_HEADER.test(name) === fromBrowser,
      ),
    );
  return mergeHeaders(pick(checkHeaders(given), false), pick(original, true));
}

function toOverrides(
  request: RouteRequest,
  { url, method, headers, postData }: ContinueOptions,
): RequestOverrides {
  if (
    url !== undefined &&
    URL.parse(url)?.protocol !== new URL(request.url).protocol
  )
    throw new StatiusError(
      "ST_INVALID_ARGUMENT",
      `route.continue: "${url}" must be a full URL with the request's protocol`,
    );
  const isRaw = typeof postData === "string" || postData instanceof Uint8Array;
  return {
    url,
    method,
    headers: headers && overrideHeaders(request.headers, headers),
    postData:
      postData === undefined
        ? undefined
        : Buffer.from(isRaw ? postData : JSON.stringify(postData)),
  };
}

// The body changed, so the original's length and encoding no longer hold.
const STALE_HEADERS: ReadonlySet<string> = new Set([
  "content-length",
  "content-encoding",
]);

function createRoute(request: RouteRequest): {
  readonly route: Route;
  readonly decision: Promise<RouteDecision>;
} {
  let decide: (decision: RouteDecision) => void = () => undefined;
  const decision = new Promise<RouteDecision>((resolve) => {
    decide = resolve;
  });
  const route: Route = {
    request: () => ({
      url: () => request.url,
      method: () => request.method,
      headers: () => request.headers,
      postData: () => request.postData,
    }),
    async fetch() {
      const response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        ...(request.postData === null ? {} : { body: request.postData }),
      });
      const body = Buffer.from(await response.arrayBuffer());
      return {
        status: () => response.status,
        headers: () => Object.fromEntries(response.headers),
        text: () => Promise.resolve(body.toString("utf8")),
        body: () => Promise.resolve(body),
        json: (): Promise<unknown> =>
          Promise.resolve(JSON.parse(body.toString("utf8"))),
      };
    },
    async fulfill(options) {
      const isJson = options.json !== undefined;
      const base = options.response;
      const body: string | Uint8Array = isJson
        ? JSON.stringify(options.json)
        : (options.body ?? (base ? await base.body() : ""));
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(base?.headers() ?? {}))
        if (!STALE_HEADERS.has(name)) headers[name] = value;
      Object.assign(headers, options.headers);
      const type = isJson ? "application/json" : options.contentType;
      if (type) headers["content-type"] = type;
      decide({
        kind: "fulfill",
        status: options.status ?? base?.status() ?? 200,
        headers,
        body: typeof body === "string" ? Buffer.from(body) : body,
      });
      await decision;
    },
    async continue(options = {}) {
      decide({ kind: "continue", overrides: toOverrides(request, options) });
      await decision;
    },
    async abort(errorCode = "failed") {
      const reason = ABORT_REASONS.get(errorCode);
      if (!reason)
        throw new StatiusError(
          "ST_INVALID_ARGUMENT",
          `Unknown error code: ${errorCode}`,
        );
      decide({ kind: "abort", reason });
      await decision;
    },
  };
  return { route, decision };
}

const REGEXP_SPECIAL = /[.+*^${}()|[\]\\?]/g;
const GLOB_TOKEN = /\\[^]|(?<=\/)\*{2,}\/|\*{2,}|[^]/g;

// compat: Playwright's URL glob: `*` stops at a slash, `**` crosses
// them, `/**/` also matches one slash, `{a,b}` is either, and `\`
// escapes. Its `?` is a plain character.
function compileGlob(glob: string): RegExp {
  const invalid = (what: string): StatiusError =>
    new StatiusError(
      "ST_INVALID_ARGUMENT",
      `Invalid glob pattern ${JSON.stringify(glob)}: ${what}`,
    );
  let inGroup = false;
  const source = glob.replace(GLOB_TOKEN, (token) => {
    if (token === "*") return "[^/]*";
    if (token.startsWith("**")) return token.endsWith("/") ? "(?:.+/)?" : ".*";
    if (token === "{") {
      if (inGroup) throw invalid("nested '{' is not supported");
      inGroup = true;
      return "(?:";
    }
    if (token === "}") {
      if (!inGroup) throw invalid("unmatched '}'");
      inGroup = false;
      return ")";
    }
    if (token === "," && inGroup) return "|";
    const text = token.length > 1 ? token.slice(1) : token;
    return text.replace(REGEXP_SPECIAL, "\\$&");
  });
  if (inGroup) throw invalid("unmatched '{'");
  return new RegExp(`^${source}$`);
}

const GLOB_SYNTAX = /[*?{}\\]/;
const SCHEME_SYNTAX = /[*{]/;
const OPAQUE_SCHEME = /^(?:about|data|chrome|edge|file):/;

// compat: Playwright resolves a glob against `baseURL` unless it starts
// with `*`. A URL would encode the glob's syntax, so each segment that has
// some is parsed as a stand-in and put back after.
function resolveGlob(glob: string, baseUrl: string | undefined): string {
  if (glob.startsWith("*") || OPAQUE_SCHEME.test(glob)) return glob;
  const held = new Map<string, string>();
  const hold = (text: string, standIn: string): string => {
    if (text === "") return "";
    held.set(standIn, text);
    return standIn;
  };
  const plain = glob
    .split("/")
    .map((segment, i) => {
      const isScheme = i === 0 && segment.endsWith(":");
      const syntax = isScheme ? SCHEME_SYNTAX : GLOB_SYNTAX;
      if (!syntax.test(segment)) return segment;
      if (isScheme) return hold(segment, "http:");
      const query = segment.indexOf("?");
      const end = query === -1 ? segment.length : query;
      return (
        hold(segment.slice(0, end), `$_${i}_$`) +
        hold(segment.slice(end), `?$_${i}_$`)
      );
    })
    .join("/");
  const url = URL.parse(plain, baseUrl);
  let resolved = url?.href ?? plain;
  for (const [standIn, text] of held)
    resolved = resolved.replace(standIn, () =>
      url?.origin.includes(standIn) ? text.toLowerCase() : text,
    );
  return resolved;
}

// `test()` starts a `g` or `y` RegExp where its last match ended, so the
// same text would match only every other time.
export function matchesPattern(text: string, pattern: RegExp): boolean {
  return text.search(pattern) !== -1;
}

export function toUrlPattern(match: string | RegExp, baseUrl?: string): RegExp {
  return typeof match === "string"
    ? compileGlob(resolveGlob(match, baseUrl))
    : match;
}

export type RouteHandler = (route: Route) => unknown;

export interface RouteEntry {
  readonly url: string | RegExp;
  readonly pattern: RegExp;
  readonly handler: RouteHandler;
  /** Runs a function in the async context of the test that added this. */
  readonly inTest: (run: () => unknown) => unknown;
}

export function routeEntry(
  url: string | RegExp,
  handler: RouteHandler,
  baseUrl: string | undefined,
): RouteEntry {
  return {
    url,
    pattern: toUrlPattern(url, baseUrl),
    handler,
    inTest: AsyncLocalStorage.snapshot(),
  };
}

// compat: as Playwright's `unroute`, a route goes when its URL is the
// same glob or RegExp, and its handler, when one is given, is the same.
export function removeRoutes(
  routes: RouteEntry[],
  url: string | RegExp,
  handler?: RouteHandler,
): void {
  const same = (entry: RouteEntry): boolean =>
    (typeof url === "string" || typeof entry.url === "string"
      ? entry.url === url
      : entry.url.source === url.source && entry.url.flags === url.flags) &&
    (handler === undefined || entry.handler === handler);
  for (let i = routes.length - 1; i >= 0; i--) {
    const entry = routes[i];
    if (entry && same(entry)) routes.splice(i, 1);
  }
}

export async function decideRoute(
  request: RouteRequest,
  ...routeLists: readonly (readonly RouteEntry[])[]
): Promise<RouteDecision> {
  for (const routes of routeLists) {
    const match = routes.find((r) => matchesPattern(request.url, r.pattern));
    if (!match) continue;
    const { route, decision } = createRoute(request);
    // compat: as in Playwright, a handler that throws fails its test. A
    // request arrives outside any test, so the error names the one that
    // added the route, and the request goes on to the server.
    try {
      await match.inTest(() => match.handler(route));
    } catch (thrown) {
      match.inTest(() =>
        addSoftError(
          thrown instanceof Error ? thrown : new Error(errorText(thrown)),
        ),
      );
      return { kind: "continue" };
    }
    return decision;
  }
  return { kind: "continue" };
}

// compat: as Playwright merges them, names lowercase and a later set's
// value winning.
export function mergeHeaders(
  ...sets: readonly Readonly<Record<string, string>>[]
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const headers of sets)
    for (const [name, value] of Object.entries(headers))
      merged[name.toLowerCase()] = value;
  return merged;
}

// compat: Playwright's check and message, since a header's value
// reaches the browser as a string or not at all.
export function checkHeaders(
  headers: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const checked: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== "string")
      throw new StatiusError(
        "ST_INVALID_ARGUMENT",
        `Expected value of header "${name}" to be String, but "${typeof value}" is found.`,
      );
    checked[name] = value;
  }
  return checked;
}
