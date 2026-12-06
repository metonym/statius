// Playwright's `APIRequestContext`: HTTP requests sent from the test,
// not the page, with Bun's fetch. A browser context's shares its cookie
// jar both ways; `request.newContext()` and the `request` fixture keep
// their own.

import { mapLimit } from "./bounded.ts";
import {
  type Cookie,
  cookieHeader,
  createCookieJar,
  parseSetCookies,
  type SetCookie,
  toCookies,
} from "./cookies.ts";
import { StatiusError } from "./errors.ts";
import { flag, list, number, text } from "./json.ts";

// Responses a request context disposes of at once: a test keeps only a
// handful unread, so all go at once.
const RESPONSES_AT_ONCE = 64;

export interface APIResponse {
  url(): string;
  status(): number;
  statusText(): string;
  /** 200 to 299. */
  ok(): boolean;
  /** Names lowercased; repeated headers joined, `set-cookie`'s by "\n". */
  headers(): Record<string, string>;
  headersArray(): { name: string; value: string }[];
  body(): Promise<Buffer>;
  text(): Promise<string>;
  json(): Promise<unknown>;
  /** Frees the body; reading it after throws. */
  dispose(): Promise<void>;
}

type FormValue = string | number | boolean;

export interface FilePart {
  readonly name: string;
  readonly mimeType: string;
  readonly buffer: Uint8Array;
}

export interface RequestOptions {
  readonly method?: string;
  readonly params?:
    Readonly<Record<string, FormValue>> | URLSearchParams | string;
  readonly headers?: Readonly<Record<string, string>>;
  /** A string or bytes as is; anything else as JSON. */
  readonly data?: unknown;
  /** Sent as `application/x-www-form-urlencoded`. */
  readonly form?: Readonly<Record<string, FormValue>> | FormData;
  /** Sent as `multipart/form-data`. */
  readonly multipart?:
    Readonly<Record<string, FormValue | FilePart>> | FormData;
  /** Throw on a status outside 200 to 399. */
  readonly failOnStatusCode?: boolean;
  /** Milliseconds; 0 for none. 30 s by default. */
  readonly timeout?: number;
  /** Redirects to follow; 0 returns the redirect itself. 20 by default. */
  readonly maxRedirects?: number;
}

export interface StorageState {
  readonly cookies: Cookie[];
  readonly origins: {
    readonly origin: string;
    readonly localStorage: { readonly name: string; readonly value: string }[];
  }[];
}

export interface APIRequestContext {
  fetch(url: string, options?: RequestOptions): Promise<APIResponse>;
  get(url: string, options?: RequestOptions): Promise<APIResponse>;
  head(url: string, options?: RequestOptions): Promise<APIResponse>;
  post(url: string, options?: RequestOptions): Promise<APIResponse>;
  put(url: string, options?: RequestOptions): Promise<APIResponse>;
  patch(url: string, options?: RequestOptions): Promise<APIResponse>;
  delete(url: string, options?: RequestOptions): Promise<APIResponse>;
  storageState(options?: { readonly path?: string }): Promise<StorageState>;
  /** Frees its responses; a request after it throws. */
  dispose(): Promise<void>;
}

export interface NewContextOptions {
  readonly baseURL?: string;
  readonly extraHTTPHeaders?: Readonly<Record<string, string>>;
  /** A state `storageState()` returned, or the file it saved. */
  readonly storageState?: StorageState | string;
  readonly failOnStatusCode?: boolean;
  readonly timeout?: number;
}

/** Playwright's `request`: makes request contexts with their own jars. */
export interface APIRequest {
  newContext(options?: NewContextOptions): Promise<APIRequestContext>;
}

// Where a request context keeps its cookies, so one implementation
// serves a browser context's jar and a standalone one.
interface RequestBackend {
  baseURL(): string | undefined;
  extraHTTPHeaders(): Readonly<Record<string, string>>;
  readonly failOnStatusCode?: boolean;
  readonly timeout?: number;
  cookies(): Promise<readonly Cookie[]>;
  addCookies(cookies: readonly Cookie[]): Promise<void>;
  storageState(): Promise<StorageState>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 20;
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

// A saved file is read as untrusted JSON: what isn't a cookie or an
// origin's item is dropped.
function parseStorageState(raw: unknown): StorageState {
  const cookies: SetCookie[] = [];
  for (const c of list(raw, "cookies")) {
    const name = text(c, "name");
    const value = text(c, "value");
    if (name === undefined || value === undefined) continue;
    const sameSite = text(c, "sameSite");
    cookies.push({
      name,
      value,
      domain: text(c, "domain") ?? "",
      path: text(c, "path") ?? "/",
      expires: number(c, "expires") ?? -1,
      httpOnly: flag(c, "httpOnly") ?? false,
      secure: flag(c, "secure") ?? false,
      sameSite: sameSite === "Strict" || sameSite === "None" ? sameSite : "Lax",
    });
  }
  const origins: StorageState["origins"][number][] = [];
  for (const o of list(raw, "origins")) {
    const origin = text(o, "origin");
    if (origin === undefined) continue;
    const localStorage: { name: string; value: string }[] = [];
    for (const item of list(o, "localStorage")) {
      const name = text(item, "name");
      const value = text(item, "value");
      if (name !== undefined && value !== undefined)
        localStorage.push({ name, value });
    }
    origins.push({ origin, localStorage });
  }
  return { cookies: toCookies(cookies), origins };
}

// A path too, since the option and `newContext` take the file
// `storageState({ path })` saved.
export async function readStorageState(
  state: StorageState | string,
): Promise<StorageState> {
  if (typeof state !== "string") return state;
  return parseStorageState(await Bun.file(state).json());
}

export async function writeStorageState(
  state: StorageState,
  path: string | undefined,
): Promise<StorageState> {
  if (path !== undefined)
    await Bun.write(path, JSON.stringify(state, undefined, 2));
  return state;
}

function hasHeader(
  headers: Readonly<Record<string, string>>,
  name: string,
): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

// As browsers do: a 303, or a 301 or 302 after a POST, turns the next
// hop into a GET without a body.
function becomesGet(status: number, method: string): boolean {
  if (method === "GET" || method === "HEAD") return false;
  return (
    status === 303 || ((status === 301 || status === 302) && method === "POST")
  );
}

function dropHeader(headers: Record<string, string>, name: string): void {
  for (const key of Object.keys(headers))
    if (key.toLowerCase() === name) delete headers[key];
}

function encodeBody(
  options: RequestOptions,
  headers: Record<string, string>,
): BodyInit | null {
  const { data, form, multipart } = options;
  const given = [data, form, multipart].filter((v) => v !== undefined);
  if (given.length > 1)
    throw new StatiusError(
      "ST_INVALID_ARGUMENT",
      "Only one of 'data', 'form' or 'multipart' can be specified",
    );
  if (form !== undefined) {
    const params = new URLSearchParams();
    if (form instanceof FormData) {
      for (const [name, value] of form)
        if (typeof value === "string") params.append(name, value);
    } else
      for (const [name, value] of Object.entries(form))
        params.append(name, String(value));
    if (!hasHeader(headers, "content-type"))
      headers["content-type"] = "application/x-www-form-urlencoded";
    return params.toString();
  }
  if (multipart !== undefined) {
    if (multipart instanceof FormData) return multipart;
    const body = new FormData();
    for (const [name, value] of Object.entries(multipart)) {
      if (typeof value === "object")
        body.append(
          name,
          new Blob([new Uint8Array(value.buffer)], { type: value.mimeType }),
          value.name,
        );
      else body.append(name, String(value));
    }
    // fetch writes the content type, with its boundary.
    return body;
  }
  if (data === undefined) return null;
  // compat: as in Playwright, a string or bytes go as octet-stream unless
  // the caller names a type.
  if (typeof data === "string" || data instanceof Uint8Array) {
    if (!hasHeader(headers, "content-type"))
      headers["content-type"] = "application/octet-stream";
    return typeof data === "string" ? data : new Uint8Array(data);
  }
  if (!hasHeader(headers, "content-type"))
    headers["content-type"] = "application/json";
  return JSON.stringify(data);
}

function searchFrom(params: RequestOptions["params"]): URLSearchParams {
  if (params === undefined) return new URLSearchParams();
  if (typeof params === "string" || params instanceof URLSearchParams)
    return new URLSearchParams(params);
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params))
    search.append(name, String(value));
  return search;
}

function createResponse(
  url: string,
  response: globalThis.Response,
  body: Uint8Array,
): APIResponse {
  const pairs: { name: string; value: string }[] = [];
  for (const [name, value] of response.headers)
    if (name !== "set-cookie") pairs.push({ name, value });
  for (const value of response.headers.getSetCookie())
    pairs.push({ name: "set-cookie", value });
  let bytes: Uint8Array | null = body;
  const read = (): Promise<Buffer> =>
    bytes
      ? Promise.resolve(Buffer.from(bytes))
      : Promise.reject(new Error("Response has been disposed"));
  return {
    url: () => url,
    status: () => response.status,
    statusText: () => response.statusText,
    ok: () => response.status >= 200 && response.status <= 299,
    headers() {
      const out: Record<string, string> = {};
      for (const { name, value } of pairs) {
        const before = out[name];
        const joiner = name === "set-cookie" ? "\n" : ", ";
        out[name] = before === undefined ? value : before + joiner + value;
      }
      return out;
    },
    headersArray: () => pairs.map((pair) => ({ ...pair })),
    body: read,
    text: async () => (await read()).toString("utf8"),
    json: async (): Promise<unknown> =>
      JSON.parse((await read()).toString("utf8")),
    dispose() {
      bytes = null;
      return Promise.resolve();
    },
  };
}

export function createRequestContext(
  backend: RequestBackend,
): APIRequestContext {
  const responses = new Set<APIResponse>();
  let disposed = false;

  async function send(
    target: string,
    options: RequestOptions,
  ): Promise<APIResponse> {
    if (disposed)
      throw new StatiusError("ST_CLOSED", "Request context disposed.");
    let url = new URL(target, backend.baseURL() || undefined);
    for (const [name, value] of searchFrom(options.params))
      url.searchParams.append(name, value);
    const headers: Record<string, string> = {
      accept: "*/*",
      ...backend.extraHTTPHeaders(),
      ...options.headers,
    };
    let method = (options.method ?? "GET").toUpperCase();
    let body = encodeBody(options, headers);
    const timeout = options.timeout ?? backend.timeout ?? DEFAULT_TIMEOUT_MS;
    const signal = timeout > 0 ? AbortSignal.timeout(timeout) : null;
    let redirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    const ownCookie = hasHeader(headers, "cookie");
    for (;;) {
      const sent = { ...headers };
      if (!ownCookie) {
        const cookie = cookieHeader(await backend.cookies(), url);
        if (cookie) sent.cookie = cookie;
      }
      let response: globalThis.Response;
      try {
        response = await fetch(url, {
          method,
          headers: sent,
          body,
          redirect: "manual",
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        if (signal?.aborted)
          throw new StatiusError(
            "ST_TIMEOUT",
            `Request timed out after ${timeout}ms`,
            {
              cause: error,
            },
          );
        throw error;
      }
      const set = parseSetCookies(response.headers.getSetCookie(), url.href);
      if (set.length > 0) await backend.addCookies(set);
      const location = response.headers.get("location");
      if (REDIRECTS.has(response.status) && location && redirects > 0) {
        await response.arrayBuffer();
        redirects -= 1;
        url = new URL(location, url);
        if (becomesGet(response.status, method)) {
          method = "GET";
          body = null;
          dropHeader(headers, "content-type");
        }
        continue;
      }
      if (
        REDIRECTS.has(response.status) &&
        location &&
        options.maxRedirects !== 0
      )
        throw new StatiusError(
          "ST_REQUEST_FAILED",
          "Max redirect count exceeded",
        );
      const bytes = new Uint8Array(await response.arrayBuffer());
      const failOn = options.failOnStatusCode ?? backend.failOnStatusCode;
      if (
        failOn === true &&
        (response.status < 200 || response.status >= 400)
      ) {
        let text = new TextDecoder().decode(bytes);
        if (text.length > 1000) text = `${text.slice(0, 997)}...`;
        throw new StatiusError(
          "ST_REQUEST_FAILED",
          `${response.status} ${response.statusText}${text ? `\nResponse text:\n${text}` : ""}`,
        );
      }
      const result = createResponse(url.href, response, bytes);
      responses.add(result);
      return result;
    }
  }

  const verb =
    (method: string) =>
    (url: string, options: RequestOptions = {}): Promise<APIResponse> =>
      send(url, { ...options, method });

  return {
    fetch: (url, options = {}) => send(url, options),
    get: verb("GET"),
    head: verb("HEAD"),
    post: verb("POST"),
    put: verb("PUT"),
    patch: verb("PATCH"),
    delete: verb("DELETE"),
    async storageState(options = {}) {
      return writeStorageState(await backend.storageState(), options.path);
    },
    async dispose() {
      disposed = true;
      await mapLimit([...responses], RESPONSES_AT_ONCE, (response) =>
        response.dispose(),
      );
      responses.clear();
    },
  };
}

// It reads `storageState` on its first request, so the `request`
// fixture costs nothing in a test that doesn't use it.
export function standaloneRequestContext(
  options: NewContextOptions = {},
): APIRequestContext {
  type Loaded = {
    readonly jar: ReturnType<typeof createCookieJar>;
    readonly origins: StorageState["origins"];
  };
  let loaded: Promise<Loaded> | null = null;
  const load = (): Promise<Loaded> => {
    loaded ??= (async () => {
      const state = options.storageState
        ? await readStorageState(options.storageState)
        : null;
      return {
        jar: createCookieJar(state ? toCookies(state.cookies) : []),
        origins: state?.origins ?? [],
      };
    })();
    return loaded;
  };
  return createRequestContext({
    baseURL: () => options.baseURL,
    extraHTTPHeaders: () => options.extraHTTPHeaders ?? {},
    ...(options.failOnStatusCode === undefined
      ? {}
      : { failOnStatusCode: options.failOnStatusCode }),
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    cookies: async () => (await load()).jar.all(),
    async addCookies(cookies) {
      (await load()).jar.add(cookies);
    },
    async storageState() {
      const { jar, origins } = await load();
      return { cookies: jar.all(), origins: [...origins] };
    },
  });
}

/** Playwright's `request`, for API calls outside a browser context. */
export const request: APIRequest = {
  // A state file that's missing fails here, as in Playwright.
  async newContext(options = {}) {
    if (options.storageState === undefined)
      return standaloneRequestContext(options);
    const storageState = await readStorageState(options.storageState);
    return standaloneRequestContext({ ...options, storageState });
  },
};
