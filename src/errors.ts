/**
 * What a caller does about an error: `setup`, install or point statius at
 * what it needs; `usage`, change the call; `test`, look at the page or the
 * test; `other`, a failure statius didn't name.
 */
export type StatiusErrorKind = "setup" | "usage" | "test" | "other";

/** Which failure it is; a code never changes meaning. */
export type StatiusErrorCode =
  /** statius runs on an OS other than macOS or Linux. */
  | "ST_UNSUPPORTED_PLATFORM"
  /** No installed browser build, and no path to one set. */
  | "ST_BROWSER_MISSING"
  /** The browser exited, or never answered, as it started. */
  | "ST_BROWSER_LAUNCH_FAILED"
  /** A browser build's download or unzip failed. */
  | "ST_INSTALL_FAILED"
  /** The daemon couldn't start `launch`'s `daemon.serve`, or none ran. */
  | "ST_SERVE_FAILED"
  /** `AxeBuilder` ran in a project without axe-core. */
  | "ST_AXE_MISSING"
  /** An argument or option Playwright rejects, or `hostMode` can't honor. */
  | "ST_INVALID_ARGUMENT"
  /** A function exposed under a name already taken. */
  | "ST_ALREADY_REGISTERED"
  /** A locator an action needs one element from matched several. */
  | "ST_STRICT_MODE_VIOLATION"
  /** An element an action needs is hidden, covered or didn't respond. */
  | "ST_NOT_ACTIONABLE"
  /** A frame left its page while a call waited on it. */
  | "ST_FRAME_DETACHED"
  /** A page, a context or a request context used after it closed. */
  | "ST_CLOSED"
  /** The browser couldn't load a URL `goto` was given. */
  | "ST_NAVIGATION_FAILED"
  /** Code run in the page threw; the message is the page's. */
  | "ST_PAGE_ERROR"
  /** A redirect response's body was asked for; it has none. */
  | "ST_NO_BODY"
  /** An API request hit too many redirects or a failing status. */
  | "ST_REQUEST_FAILED"
  /** An API request or a wait ran out of time. */
  | "ST_TIMEOUT"
  /** `postDataJSON()` on a request whose body isn't JSON. */
  | "ST_NOT_JSON"
  /** A failure statius didn't anticipate: a bug, or the browser. */
  | "ST_INTERNAL";

const KINDS: Record<StatiusErrorCode, StatiusErrorKind> = {
  ST_UNSUPPORTED_PLATFORM: "setup",
  ST_BROWSER_MISSING: "setup",
  ST_BROWSER_LAUNCH_FAILED: "setup",
  ST_INSTALL_FAILED: "setup",
  ST_SERVE_FAILED: "setup",
  ST_AXE_MISSING: "setup",
  ST_INVALID_ARGUMENT: "usage",
  ST_ALREADY_REGISTERED: "usage",
  ST_STRICT_MODE_VIOLATION: "test",
  ST_NOT_ACTIONABLE: "test",
  ST_FRAME_DETACHED: "test",
  ST_CLOSED: "test",
  ST_NAVIGATION_FAILED: "test",
  ST_PAGE_ERROR: "test",
  ST_NO_BODY: "test",
  ST_REQUEST_FAILED: "test",
  ST_TIMEOUT: "test",
  ST_NOT_JSON: "test",
  ST_INTERNAL: "other",
};

/**
 * An error statius names: its `code` says which failure, its `kind` what
 * to do. Its `name` stays `Error`, as Playwright's are, so a message
 * printed or matched reads the same.
 */
export class StatiusError extends Error {
  readonly code: StatiusErrorCode;
  readonly kind: StatiusErrorKind;
  constructor(code: StatiusErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.kind = KINDS[code];
  }
}

// An error the page sent back. The page engine checks strict mode there
// too, so its violation keeps the code a locator's would.
export function inPageError(
  message: string,
  otherwise: StatiusErrorCode = "ST_PAGE_ERROR",
): StatiusError {
  const code: StatiusErrorCode = message.includes("strict mode violation")
    ? "ST_STRICT_MODE_VIOLATION"
    : otherwise;
  return new StatiusError(code, message);
}
