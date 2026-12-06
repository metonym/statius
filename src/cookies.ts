// Cookies as Playwright's API shapes them, and the rules that pick a
// cookie for a URL, shared by a browser context and an API request
// context. The browser keeps a context's jar; a standalone request
// context keeps its own here.

import type { Cookie } from "./driver.ts";
import { nowMs } from "./env.ts";
import { StatiusError } from "./errors.ts";
import { flag, list, number, text } from "./json.ts";

export type { Cookie } from "./driver.ts";

/** A cookie to add: a `url`, or a `domain` and `path`. */
export interface SetCookie {
  readonly name: string;
  readonly value: string;
  readonly url?: string;
  readonly domain?: string;
  readonly path?: string;
  /** Unix time in seconds; -1 or absent for a session cookie. */
  readonly expires?: number;
  readonly httpOnly?: boolean;
  readonly secure?: boolean;
  readonly sameSite?: "Strict" | "Lax" | "None";
}

// compat: Playwright's limit, the last second of the year 9999.
const MAX_EXPIRES_S = 253_402_300_799;

// compat: Playwright's checks, and a `url` resolved to a domain and
// path, so a driver gets one shape.
export function toCookies(cookies: readonly SetCookie[]): Cookie[] {
  return cookies.map((c) => {
    if (!c.url && !(c.domain && c.path))
      throw new StatiusError(
        "ST_INVALID_ARGUMENT",
        "Cookie should have a url or a domain/path pair",
      );
    if (c.url && c.domain)
      throw new StatiusError(
        "ST_INVALID_ARGUMENT",
        "Cookie should have either url or domain",
      );
    if (c.url && c.path)
      throw new StatiusError(
        "ST_INVALID_ARGUMENT",
        "Cookie should have either url or path",
      );
    const expires = c.expires ?? -1;
    if ((expires < 0 && expires !== -1) || expires > MAX_EXPIRES_S)
      throw new StatiusError(
        "ST_INVALID_ARGUMENT",
        "Cookie should have a valid expires, only -1 or a positive number for the unix timestamp in seconds is allowed",
      );
    let { domain = "", path = "/", secure = false } = c;
    if (c.url) {
      if (c.url === "about:blank" || c.url.startsWith("data:"))
        throw new StatiusError(
          "ST_INVALID_ARGUMENT",
          `Blank page can not have cookie "${c.name}"`,
        );
      const url = new URL(c.url);
      domain = url.hostname;
      path = url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
      secure = url.protocol === "https:";
    }
    return {
      name: c.name,
      value: c.value,
      domain,
      path,
      expires,
      httpOnly: c.httpOnly ?? false,
      secure,
      sameSite: c.sameSite ?? "Lax",
    };
  });
}

function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost");
}

// RFC 6265's domain match, so a domain without a leading dot is the
// host's alone and one with it covers subdomains.
function domainMatches(hostname: string, domain: string): boolean {
  if (hostname === domain) return true;
  if (!domain.startsWith(".")) return false;
  return `.${hostname}`.endsWith(domain);
}

function pathMatches(pathname: string, path: string): boolean {
  if (pathname === path) return true;
  const prefix = path.endsWith("/") ? path : `${path}/`;
  return pathname.startsWith(prefix);
}

// compat: `context.cookies(urls)` filters as Playwright does, which is
// looser than the cookies a request sends; no URLs keeps them all.
export function filterCookies(
  cookies: readonly Cookie[],
  urls: readonly string[],
): Cookie[] {
  const parsed = urls.map((url) => new URL(url));
  return cookies.filter((c) => {
    if (parsed.length === 0) return true;
    const domain = c.domain.startsWith(".") ? c.domain : `.${c.domain}`;
    return parsed.some(
      (url) =>
        `.${url.hostname}`.endsWith(domain) &&
        url.pathname.startsWith(c.path) &&
        (url.protocol === "https:" || isLocalHost(url.hostname) || !c.secure),
    );
  });
}

// The `cookie` header a request to `url` sends, since fetch keeps no jar.
export function cookieHeader(cookies: readonly Cookie[], url: URL): string {
  return cookies
    .filter(
      (c) =>
        domainMatches(url.hostname, c.domain) &&
        pathMatches(url.pathname, c.path) &&
        (!c.secure || url.protocol === "https:" || isLocalHost(url.hostname)),
    )
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

// compat: a cookie for a site other than the one that answered is
// dropped, as a browser drops it.
export function parseSetCookies(
  headers: readonly string[],
  responseUrl: string,
): Cookie[] {
  const url = new URL(responseUrl);
  const defaultPath = url.pathname.slice(
    0,
    Math.max(1, url.pathname.lastIndexOf("/")),
  );
  const cookies: Cookie[] = [];
  for (const header of headers) {
    const [pair = "", ...attributes] = header.split(";");
    const equals = pair.indexOf("=");
    const name = equals === -1 ? "" : pair.slice(0, equals).trim();
    const value = equals === -1 ? pair.trim() : pair.slice(equals + 1).trim();
    let domain = url.hostname;
    let path = defaultPath;
    let expires = -1;
    let maxAge: number | null = null;
    let httpOnly = false;
    let secure = false;
    let sameSite: Cookie["sameSite"] = "Lax";
    for (const attribute of attributes) {
      const at = attribute.indexOf("=");
      const key = (at === -1 ? attribute : attribute.slice(0, at))
        .trim()
        .toLowerCase();
      const arg = at === -1 ? "" : attribute.slice(at + 1).trim();
      if (key === "domain" && arg)
        domain = arg.startsWith(".") ? arg : `.${arg}`;
      else if (key === "path" && arg.startsWith("/")) path = arg;
      else if (key === "expires") {
        const time = Date.parse(arg);
        if (!Number.isNaN(time)) expires = time / 1000;
      } else if (key === "max-age" && /^-?\d+$/.test(arg)) maxAge = Number(arg);
      else if (key === "httponly") httpOnly = true;
      else if (key === "secure") secure = true;
      else if (key === "samesite") {
        const lower = arg.toLowerCase();
        sameSite =
          lower === "strict" ? "Strict" : lower === "none" ? "None" : "Lax";
      }
    }
    if (maxAge !== null) expires = nowMs() / 1000 + maxAge;
    // A dotted domain the host isn't under, or a bare IP's, isn't the
    // response's to set.
    if (domain.startsWith(".") && !domainMatches(url.hostname, domain))
      continue;
    cookies.push({
      name,
      value,
      domain,
      path,
      expires,
      httpOnly,
      secure,
      sameSite,
    });
  }
  return cookies;
}

// Checked on add too, because a response deletes a cookie by sending it
// already expired.
function expired(cookie: Cookie): boolean {
  return cookie.expires !== -1 && cookie.expires * 1000 <= nowMs();
}

// In memory, since a standalone request context has no browser to
// keep its cookies.
export function createCookieJar(initial: readonly Cookie[] = []): {
  all(): Cookie[];
  add(cookies: readonly Cookie[]): void;
} {
  const jar = new Map<string, Cookie>();
  const key = (c: Cookie) => `${c.name}\0${c.domain}\0${c.path}`;
  const add = (cookies: readonly Cookie[]) => {
    for (const c of cookies) {
      jar.delete(key(c));
      if (!expired(c)) jar.set(key(c), c);
    }
  };
  add(initial);
  return {
    all: () => [...jar.values()].filter((c) => !expired(c)),
    add,
  };
}

// `perSecond`, because WebKit counts `expires` in milliseconds and
// Chromium in seconds.
export function protocolCookies(reply: unknown, perSecond: number): Cookie[] {
  const cookies: Cookie[] = [];
  for (const raw of list(reply, "cookies")) {
    const name = text(raw, "name");
    const domain = text(raw, "domain");
    if (name === undefined || domain === undefined) continue;
    const expires = number(raw, "expires") ?? -1;
    const sameSite = text(raw, "sameSite");
    cookies.push({
      name,
      value: text(raw, "value") ?? "",
      domain,
      path: text(raw, "path") ?? "/",
      expires:
        flag(raw, "session") === true || expires < 0 ? -1 : expires / perSecond,
      httpOnly: flag(raw, "httpOnly") ?? false,
      secure: flag(raw, "secure") ?? false,
      sameSite: sameSite === "Strict" || sameSite === "None" ? sameSite : "Lax",
    });
  }
  return cookies;
}
