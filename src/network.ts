// Playwright's `Request` and `Response`, built from a driver's network
// events. A request's response and outcome arrive later, so each request
// holds promises its events settle.

import type {
  PageDriver,
  RequestEvent,
  RequestFailedEvent,
  ResponseEvent,
} from "./driver.ts";
import { StatiusError } from "./errors.ts";

export interface Request {
  url(): string;
  method(): string;
  /** Header names lowercased, as in Playwright. */
  headers(): Record<string, string>;
  allHeaders(): Promise<Record<string, string>>;
  headerValue(name: string): Promise<string | null>;
  postData(): string | null;
  postDataBuffer(): Buffer | null;
  postDataJSON(): unknown;
  resourceType(): string;
  isNavigationRequest(): boolean;
  redirectedFrom(): Request | null;
  redirectedTo(): Request | null;
  /** The response, or null when the request failed without one. */
  response(): Promise<Response | null>;
  failure(): { errorText: string } | null;
}

export interface Response {
  url(): string;
  status(): number;
  statusText(): string;
  ok(): boolean;
  headers(): Record<string, string>;
  allHeaders(): Promise<Record<string, string>>;
  headerValue(name: string): Promise<string | null>;
  request(): Request;
  /** Null once the body has loaded, or the error that stopped it. */
  finished(): Promise<Error | null>;
  body(): Promise<Buffer>;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export interface NetworkEvents {
  request: Request;
  response: Response;
  requestfinished: Request;
  requestfailed: Request;
}

export const NETWORK_EVENTS: ReadonlySet<string> = new Set([
  "request",
  "response",
  "requestfinished",
  "requestfailed",
]);

function lowercased(
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers))
    out[name.toLowerCase()] = value;
  return out;
}

interface Tracked {
  readonly request: Request;
  /** Null once the body has loaded, or the error that stopped it. */
  readonly finished: Promise<Error | null>;
  readonly answer: (response: Response | null) => void;
  readonly finish: () => void;
  readonly fail: (errorText: string) => void;
  readonly redirect: (to: Request) => void;
}

function createRequest(event: RequestEvent, from: Request | null): Tracked {
  const headers = lowercased(event.headers);
  const response = Promise.withResolvers<Response | null>();
  const finished = Promise.withResolvers<Error | null>();
  let failure: { errorText: string } | null = null;
  let redirectedTo: Request | null = null;
  const body = event.postData === null ? null : Buffer.from(event.postData);
  const request: Request = {
    url: () => event.url,
    method: () => event.method,
    headers: () => ({ ...headers }),
    allHeaders: () => Promise.resolve({ ...headers }),
    headerValue: (name) => Promise.resolve(headers[name.toLowerCase()] ?? null),
    postData: () => body?.toString("utf8") ?? null,
    postDataBuffer: () => body,
    postDataJSON() {
      if (body === null) return null;
      const text = body.toString("utf8");
      // compat: Playwright reads a form body as its fields, with or
      // without a charset after the type.
      if (
        headers["content-type"]?.includes("application/x-www-form-urlencoded")
      )
        return Object.fromEntries(new URLSearchParams(text));
      try {
        const parsed: unknown = JSON.parse(text);
        return parsed;
      } catch {
        throw new StatiusError(
          "ST_NOT_JSON",
          `POST data is not a valid JSON object: ${text}`,
        );
      }
    },
    resourceType: () => event.resourceType,
    isNavigationRequest: () => event.isNavigation,
    redirectedFrom: () => from,
    redirectedTo: () => redirectedTo,
    response: () => response.promise,
    failure: () => failure,
  };
  return {
    request,
    finished: finished.promise,
    answer: (value) => response.resolve(value),
    finish() {
      response.resolve(null);
      finished.resolve(null);
    },
    fail(errorText) {
      failure = { errorText };
      response.resolve(null);
      finished.resolve(new Error(errorText));
    },
    redirect(to) {
      redirectedTo = to;
    },
  };
}

function createResponse(event: ResponseEvent, tracked: Tracked): Response {
  const headers = lowercased(event.headers);
  let body: Promise<Buffer> | null = null;
  // compat: as in Playwright, the body waits for the request to finish.
  const read = (): Promise<Buffer> => {
    body ??= tracked.finished.then(async (error) => {
      if (error) throw error;
      return Buffer.from(await event.body());
    });
    return body;
  };
  return {
    url: () => event.url,
    status: () => event.status,
    statusText: () => event.statusText,
    ok: () => event.status === 0 || (event.status >= 200 && event.status < 300),
    headers: () => ({ ...headers }),
    allHeaders: () => Promise.resolve({ ...headers }),
    headerValue: (name) => Promise.resolve(headers[name.toLowerCase()] ?? null),
    request: () => tracked.request,
    finished: () => tracked.finished,
    body: read,
    text: async () => (await read()).toString("utf8"),
    json: async (): Promise<unknown> =>
      JSON.parse((await read()).toString("utf8")),
  };
}

export function trackNetwork(
  driver: PageDriver,
  emit: (
    event: keyof NetworkEvents,
    payload: NetworkEvents[keyof NetworkEvents],
  ) => void,
): void {
  const inFlight = new Map<string, Tracked>();
  // invariant: a redirect's hop finishes just before the driver reports
  // the next hop, which names it, so one slot links them.
  let lastFinished: { id: string; tracked: Tracked } | null = null;
  driver.on("request", (event: RequestEvent) => {
    const previous =
      event.redirectedFrom !== null && lastFinished?.id === event.redirectedFrom
        ? lastFinished.tracked
        : null;
    const tracked = createRequest(event, previous?.request ?? null);
    previous?.redirect(tracked.request);
    lastFinished = null;
    inFlight.set(event.id, tracked);
    emit("request", tracked.request);
  });
  driver.on("response", (event: ResponseEvent) => {
    const tracked = inFlight.get(event.requestId);
    if (!tracked) return;
    const response = createResponse(event, tracked);
    tracked.answer(response);
    emit("response", response);
  });
  driver.on("requestfinished", (id: string) => {
    const tracked = inFlight.get(id);
    if (!tracked) return;
    inFlight.delete(id);
    lastFinished = { id, tracked };
    tracked.finish();
    emit("requestfinished", tracked.request);
  });
  driver.on("requestfailed", (event: RequestFailedEvent) => {
    const tracked = inFlight.get(event.requestId);
    if (!tracked) return;
    inFlight.delete(event.requestId);
    tracked.fail(event.errorText);
    emit("requestfailed", tracked.request);
  });
}
