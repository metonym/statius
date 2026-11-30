// Playwright's `Route`: one intercepted request, answered once by
// continuing it, aborting it, or fulfilling it with a response.

import type { RouteDecision, RouteRequest } from "./driver.ts";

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
  continue(): Promise<void>;
  abort(): Promise<void>;
}

// The body changed, so the original's length and encoding no longer hold.
const STALE_HEADERS: ReadonlySet<string> = new Set([
  "content-length",
  "content-encoding",
]);

export function createRoute(request: RouteRequest): {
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
    async continue() {
      decide({ kind: "continue" });
      await decision;
    },
    async abort() {
      decide({ kind: "abort" });
      await decision;
    },
  };
  return { route, decision };
}

const GLOB_SPECIAL = /[.+^${}()|[\]\\?]/g;
const GLOB_STARS = /\*\*|\*/g;

// compat: Playwright's URL glob, where `**` crosses slashes and
// `*` doesn't.
export function toUrlPattern(glob: string | RegExp): RegExp {
  if (typeof glob !== "string") return glob;
  const source = glob
    .replace(GLOB_SPECIAL, "\\$&")
    .replace(GLOB_STARS, (match) => (match === "**" ? ".*" : "[^/]*"));
  return new RegExp(`^${source}$`);
}
