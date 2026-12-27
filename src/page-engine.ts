// The in-page half of the engine: resolves locator steps to elements,
// checks actionability and evaluates assertions, each in one
// `Runtime.evaluate` round trip. It is bundled for the browser and run in
// every document, where installPageEngine exposes it
// as `window.__statius`.
import {
  computeAccessibleDescription,
  computeAccessibleName,
  getRole,
  isInaccessible,
} from "./accname.ts";
import type { Box } from "./driver.ts";

/** Text to match: a string, or a regular expression's source and flags. */
export type TextMatch = string | { source: string; flags: string };

/** One step of a Playwright-style locator. */
export type Step =
  | { kind: "css"; selector: string }
  | { kind: "testid"; id: TextMatch; attribute: string }
  | {
      kind: "role";
      role: string;
      name?: TextMatch;
      exact?: boolean;
      checked?: boolean;
      pressed?: boolean;
      selected?: boolean;
      expanded?: boolean;
      disabled?: boolean;
      level?: number;
      includeHidden?: boolean;
    }
  | { kind: "text"; text: TextMatch; exact?: boolean }
  | { kind: "label"; text: TextMatch; exact?: boolean }
  | { kind: "placeholder"; text: TextMatch; exact?: boolean }
  | { kind: "alt"; text: TextMatch; exact?: boolean }
  | { kind: "title"; text: TextMatch; exact?: boolean }
  | { kind: "nth"; n: number }
  | {
      kind: "filter";
      hasText?: TextMatch;
      hasNotText?: TextMatch;
      has?: Step[];
      hasNot?: Step[];
      visible?: boolean;
    }
  | { kind: "and"; steps: Step[] }
  | { kind: "or"; steps: Step[] }
  // Into the documents of same-origin iframes: those `selector` matches,
  // or the current elements when it has none.
  | { kind: "frame"; selector?: string };

/** A matcher's expected value, as JSON carries it from the test. */
type Expected = TextMatch | TextMatch[] | number | boolean | null | undefined;

/** Where a pointer action lands, or why it can't yet. */
type Actionable =
  { ok: true; x: number; y: number } | { ok: false; reason: string };

/** Options of a pointer action's actionability checks. */
interface ActionOptions {
  force?: boolean;
  position?: { x: number; y: number };
  enabled?: boolean;
  /** Whether a quiet page skips the two-frame stability wait. */
  quiet?: boolean;
}

/** One assertion read. */
interface Assertion {
  pass: boolean;
  actual: unknown;
}

/** The functions installPageEngine exposes as `window.__statius`. */
interface PageEngine {
  actionPoint: (
    steps: Step[],
    describe: string,
    opts: ActionOptions,
  ) => Promise<Actionable>;
  actionPointUntil: (
    steps: Step[],
    describe: string,
    opts: ActionOptions,
    timeout: number,
  ) => Promise<Actionable | { error: string }>;
  /** What `setTiming` recorded: elements that animated, first seen first. */
  animatedElements: () => string[];
  ariaSnapshot: (el: Element) => string;
  assert: (
    steps: Step[],
    describe: string,
    matcher: string,
    expected: Expected,
    options?: Record<string, unknown>,
  ) => Assertion;
  assertUntil: (
    steps: Step[],
    describe: string,
    matcher: string,
    expected: Expected,
    options: Record<string, unknown>,
    isNot: boolean,
    timeout: number,
  ) => Promise<Assertion | { error: string }>;
  boundingBox: (el: Element) => Box | null;
  checkedState: (el: Element) => boolean | "mixed";
  installClock: (time?: number, installedAt?: number) => void;
  isDisabled: (el: Element) => boolean;
  isEditable: (el: Element) => boolean;
  isVisible: (el: Element) => boolean;
  nextFrame: () => Promise<void>;
  /** Waits `ms` of real time, whatever a test does to the page's clock. */
  wait: (ms: number) => Promise<void>;
  pauseClock: (time: number, strict: boolean) => Promise<void>;
  resolve: (steps: Step[], scope?: Element | Document) => Element[];
  resolveOne: (steps: Step[], describe: string) => Element | null;
  resumeClock: (resumedAt?: number) => void;
  runClock: (ms: number) => Promise<void>;
  setClockTime: (time: number) => void;
  setMotionRate: (rate: number) => void;
  setTiming: (profile: TimingProfile, record: boolean, run: string) => void;
}

/**
 * A timing variant: every transition and animation instant, or only
 * those of the elements a signature names, and their descendants'.
 */
export type TimingProfile =
  | { kind: "none" }
  | { kind: "no-transitions" }
  | { kind: "instant"; signature: string };

type Scope = Element | Document;

const WHITESPACE = /\s+/;
const WHITESPACE_RUNS = /\s+/g;
const HEADING_TAG = /^H(\d)$/;
const XPATH_PREFIX = /^xpath=/;
const CSS_VISIBLE = /:visible\b/g;
const NTH_ENGINE = /^nth=(-?\d+)$/;
const TEMPLATE_LINE =
  /^- (?:(text): (.*)|([a-z]+)(?: ("(?:[^"\\]|\\.)*"|\/(?:[^/\\]|\\.)*\/[a-z]*))?((?: \[[^\]]+\])*)):?$/;
const TEMPLATE_ATTR = /\[([a-z]+)(?:=([^\]]+))?\]/g;
const REGEX_LITERAL = /^\/(.*)\/([a-z]*)$/;

// Elements in an iframe come from its window, so `instanceof` against this
// window's classes fails for them: compare node types and tag names.
function isElement(node: unknown): node is Element {
  return (
    typeof node === "object" &&
    node !== null &&
    "nodeType" in node &&
    node.nodeType === Node.ELEMENT_NODE
  );
}

function isDocument(node: unknown): node is Document {
  return (
    typeof node === "object" &&
    node !== null &&
    "nodeType" in node &&
    node.nodeType === Node.DOCUMENT_NODE
  );
}

function isTag<T extends Element>(node: unknown, tag: string): node is T {
  return isElement(node) && node.tagName === tag;
}

function hasLabels(
  el: Element,
): el is Element & { readonly labels: NodeListOf<HTMLLabelElement> | null } {
  return "labels" in el && typeof el.labels === "object";
}

function normalize(s: string): string {
  return s.replace(WHITESPACE_RUNS, " ").trim();
}

function matches(
  value: string,
  expected: TextMatch,
  exact = false,
  ignoreCase?: boolean,
): boolean {
  if (typeof expected !== "string")
    return new RegExp(expected.source, expected.flags).test(value);
  const v = normalize(value);
  const e = normalize(expected);
  if (exact) return ignoreCase ? v.toLowerCase() === e.toLowerCase() : v === e;
  return v.toLowerCase().includes(e.toLowerCase());
}

// compat: Playwright collapses whitespace for the text matchers only; an
// attribute, value, id or style must match as it is.
function equals(
  value: string,
  expected: TextMatch,
  ignoreCase = false,
): boolean {
  if (typeof expected !== "string") return matches(value, expected);
  return ignoreCase
    ? value.toLowerCase() === expected.toLowerCase()
    : value === expected;
}

// toContainText: a substring, case-sensitive unless `ignoreCase`, as
// Playwright matches it.
function contains(
  value: string,
  expected: TextMatch,
  ignoreCase?: boolean,
): boolean {
  if (typeof expected !== "string") return matches(value, expected);
  const v = normalize(value);
  const e = normalize(expected);
  return ignoreCase ? v.toLowerCase().includes(e.toLowerCase()) : v.includes(e);
}

function descendants(root: Scope): Element[] {
  return [...root.querySelectorAll("*")];
}

// compat: Playwright's visibility, styled visible with a non-empty box;
// `display: contents` has no box, so its children decide.
function isVisible(el: Element): boolean {
  const style = getComputedStyle(el);
  if (style.display === "contents") {
    for (const child of el.children) if (isVisible(child)) return true;
    return false;
  }
  if (!el.checkVisibility({ visibilityProperty: true })) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function elementText(el: Element): string {
  if (
    isTag<HTMLInputElement>(el, "INPUT") &&
    ["button", "submit", "reset"].includes(el.type)
  )
    return el.value;
  return el.textContent ?? "";
}

// compat: an SVG element has no innerText, where Playwright's reader
// fails too.
function innerTextOf(el: Element): string {
  if ("innerText" in el && typeof el.innerText === "string")
    return el.innerText;
  throw new TypeError(`${describeElement(el)} has no innerText`);
}

const SKIP_TEXT = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "HEAD", "TEMPLATE"]);

function byText(root: Scope, text: TextMatch, exact?: boolean): Element[] {
  const out: Element[] = [];
  for (const el of descendants(root)) {
    if (SKIP_TEXT.has(el.tagName)) continue;
    if (!matches(elementText(el), text, exact)) continue;
    // compat: Playwright picks the smallest element holding the text, so
    // an element with a matching child is skipped.
    let childMatches = false;
    for (const child of el.children)
      if (
        !SKIP_TEXT.has(child.tagName) &&
        matches(elementText(child), text, exact)
      ) {
        childMatches = true;
        break;
      }
    if (!childMatches) out.push(el);
  }
  return out;
}

function labelTexts(el: Element): string[] {
  const texts: string[] = [];
  const aria = el.getAttribute("aria-label");
  if (aria) texts.push(aria);
  const ids = el.getAttribute("aria-labelledby");
  if (ids)
    for (const id of ids.split(WHITESPACE)) {
      const ref = el.ownerDocument.getElementById(id);
      if (ref) texts.push(ref.textContent ?? "");
    }
  const labels = hasLabels(el) ? el.labels : null;
  if (labels) for (const label of labels) texts.push(label.textContent ?? "");
  return texts;
}

// compat: Playwright's accname rules for a name taken from content: the
// roles that always may, and the descendant roles whose content counts (a
// nested treeitem's `group` does not).
const NAME_FROM_CONTENT = new Set([
  "button",
  "cell",
  "checkbox",
  "columnheader",
  "gridcell",
  "heading",
  "link",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "row",
  "rowheader",
  "switch",
  "tab",
  "tooltip",
  "treeitem",
]);
const DESCENDANT_CONTENT = new Set([
  "",
  "caption",
  "code",
  "contentinfo",
  "definition",
  "deletion",
  "emphasis",
  "insertion",
  "list",
  "listitem",
  "mark",
  "none",
  "paragraph",
  "presentation",
  "region",
  "row",
  "rowgroup",
  "section",
  "strong",
  "subscript",
  "superscript",
  "table",
  "term",
  "time",
  "generic",
]);

function roleOf(el: Element): string {
  return (
    el.getAttribute("role")?.trim().split(WHITESPACE)[0] || getRole(el) || ""
  );
}

function contentText(el: Element): string {
  let out = "";
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? "";
      continue;
    }
    if (!isElement(node) || isInaccessible(node)) continue;
    const block = getComputedStyle(node).display !== "inline";
    // The role decides before the label, since a descendant whose role
    // adds no content (a nested treeitem's labelled `group`) adds nothing,
    // label or not.
    const role = roleOf(node);
    let text: string;
    if (isTag<HTMLImageElement>(node, "IMG") || role === "img")
      text = computeAccessibleName(node);
    else if (!NAME_FROM_CONTENT.has(role) && !DESCENDANT_CONTENT.has(role))
      text = "";
    else if (node.getAttribute("aria-label")?.trim())
      text = computeAccessibleName(node);
    else text = contentText(node);
    out += block ? ` ${text} ` : text;
  }
  return out;
}

// compat: a name from content follows Playwright's rule for which
// descendants count, instead of dom-accessibility-api's; any other name
// is `computeAccessibleName`'s.
function accessibleName(el: Element): string {
  const fromContent =
    !el.hasAttribute("aria-labelledby") &&
    !el.getAttribute("aria-label")?.trim() &&
    !(
      isTag<HTMLInputElement>(el, "INPUT") ||
      isTag<HTMLSelectElement>(el, "SELECT") ||
      isTag<HTMLTextAreaElement>(el, "TEXTAREA") ||
      isTag<HTMLImageElement>(el, "IMG")
    ) &&
    NAME_FROM_CONTENT.has(roleOf(el));
  if (!fromContent) return computeAccessibleName(el);
  const text = normalize(contentText(el));
  return text || normalize(el.getAttribute("title") ?? "");
}

function hasInvalidValidity(el: Element): boolean {
  if (!("validity" in el)) return false;
  const validity = el.validity;
  return (
    typeof validity === "object" &&
    validity !== null &&
    "valid" in validity &&
    !validity.valid
  );
}

function errorMessage(el: Element): string {
  const invalid =
    el.getAttribute("aria-invalid") === "true" || hasInvalidValidity(el);
  if (!invalid) return "";
  const ids = el.getAttribute("aria-errormessage");
  if (!ids) return "";
  return normalize(
    ids
      .split(WHITESPACE)
      .map((id) => el.ownerDocument.getElementById(id)?.textContent ?? "")
      .join(" "),
  );
}

function hasRole(el: Element, role: string): boolean {
  const explicit = el.getAttribute("role")?.trim().split(WHITESPACE)[0];
  if (explicit) return explicit === role;
  return getRole(el) === role;
}

function ariaState(el: Element, name: string): boolean | "mixed" | undefined {
  const attr = el.getAttribute(`aria-${name}`);
  if (attr === "true") return true;
  if (attr === "false") return false;
  if (attr === "mixed") return "mixed";
  return undefined;
}

function checkedState(el: Element): boolean | "mixed" {
  if (
    isTag<HTMLInputElement>(el, "INPUT") &&
    (el.type === "checkbox" || el.type === "radio")
  ) {
    if (el.indeterminate) return "mixed";
    return el.checked;
  }
  return ariaState(el, "checked") ?? false;
}

function isDisabled(el: Element): boolean {
  if (el.matches(":disabled")) return true;
  return el.closest('[aria-disabled="true"]') !== null;
}

function headingLevel(el: Element): number {
  return (
    Number(el.getAttribute("aria-level")) ||
    Number(HEADING_TAG.exec(el.tagName)?.[1])
  );
}

function byRole(root: Scope, step: Extract<Step, { kind: "role" }>): Element[] {
  return descendants(root).filter((el) => {
    if (!hasRole(el, step.role)) return false;
    if (!step.includeHidden && isInaccessible(el)) return false;
    if (step.checked !== undefined && checkedState(el) !== step.checked)
      return false;
    if (
      step.pressed !== undefined &&
      (ariaState(el, "pressed") ?? false) !== step.pressed
    )
      return false;
    if (step.selected !== undefined) {
      const selected = isTag<HTMLOptionElement>(el, "OPTION")
        ? el.selected
        : (ariaState(el, "selected") ?? false);
      if (selected !== step.selected) return false;
    }
    if (
      step.expanded !== undefined &&
      (ariaState(el, "expanded") ?? false) !== step.expanded
    )
      return false;
    if (step.disabled !== undefined && isDisabled(el) !== step.disabled)
      return false;
    if (step.level !== undefined && headingLevel(el) !== step.level)
      return false;
    if (step.name !== undefined) {
      const name = accessibleName(el);
      if (!matches(name, step.name, step.exact)) return false;
    }
    return true;
  });
}

function unique<T extends Node>(nodes: T[]): T[] {
  const set = new Set(nodes);
  return [...set].sort((a, b) =>
    a === b
      ? 0
      : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING
        ? -1
        : 1,
  );
}

function contentDocumentOf(frame: Scope): Document | null {
  if (!("contentDocument" in frame)) return null;
  const doc = frame.contentDocument;
  return isDocument(doc) ? doc : null;
}

function filterStep(
  roots: Scope[],
  step: Extract<Step, { kind: "filter" }>,
): Element[] {
  return roots.filter(isElement).filter((el) => {
    if (step.hasText !== undefined && !matches(elementText(el), step.hasText))
      return false;
    if (
      step.hasNotText !== undefined &&
      matches(elementText(el), step.hasNotText)
    )
      return false;
    if (step.has && resolve(step.has, el).length === 0) return false;
    if (step.hasNot && resolve(step.hasNot, el).length > 0) return false;
    if (step.visible !== undefined && isVisible(el) !== step.visible)
      return false;
    return true;
  });
}

function byAttribute(
  root: Scope,
  name: string,
  text: TextMatch,
  exact?: boolean,
): Element[] {
  return descendants(root).filter((el) => {
    const value = el.getAttribute(name);
    return value !== null && matches(value, text, exact);
  });
}

function applyStep(roots: Scope[], step: Step): Scope[] {
  switch (step.kind) {
    case "nth": {
      const el = step.n < 0 ? roots[roots.length + step.n] : roots[step.n];
      return el ? [el] : [];
    }
    case "filter":
      return filterStep(roots, step);
    case "and": {
      const other = new Set<Scope>(resolve(step.steps));
      return roots.filter((el) => other.has(el));
    }
    case "or":
      return unique([...roots, ...resolve(step.steps)]);
    case "frame": {
      const selector = step.selector;
      const frames = selector
        ? roots.flatMap((root) => cssQuery(root, selector))
        : roots;
      return frames.flatMap((frame) => {
        const doc = contentDocumentOf(frame);
        return doc ? [doc] : [];
      });
    }
    case "css":
    case "testid":
    case "role":
    case "text":
    case "label":
    case "placeholder":
    case "alt":
    case "title":
      break;
  }
  const out: Element[] = [];
  for (const root of roots) {
    switch (step.kind) {
      case "css":
        out.push(...cssQuery(root, step.selector));
        break;
      case "testid":
        out.push(
          ...descendants(root).filter((el) => {
            const id = el.getAttribute(step.attribute);
            return id !== null && matches(id, step.id, true);
          }),
        );
        break;
      case "role":
        out.push(...byRole(root, step));
        break;
      case "text":
        out.push(...byText(root, step.text, step.exact));
        break;
      case "label":
        out.push(
          ...descendants(root).filter((el) =>
            labelTexts(el).some((t) => matches(t, step.text, step.exact)),
          ),
        );
        break;
      case "placeholder":
        out.push(...byAttribute(root, "placeholder", step.text, step.exact));
        break;
      case "alt":
        out.push(...byAttribute(root, "alt", step.text, step.exact));
        break;
      case "title":
        out.push(...byAttribute(root, "title", step.text, step.exact));
        break;
    }
  }
  return roots.length > 1 ? unique(out) : out;
}

function xpathQuery(root: Scope, selector: string): Element[] {
  const result = document.evaluate(
    selector.replace(XPATH_PREFIX, ""),
    root,
    null,
    XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
  );
  const out: Element[] = [];
  for (let i = 0; i < result.snapshotLength; i++) {
    const item = result.snapshotItem(i);
    if (isElement(item)) out.push(item);
  }
  return out;
}

// compat: Playwright's selectors extend CSS with `>>`, `:visible` and
// `xpath=`, which querySelectorAll rejects.
function cssQuery(root: Scope, query: string): Element[] {
  const raw = query.startsWith("css=") ? query.slice(4) : query;
  // Playwright reads `..` as XPath and a leading `>` as relative to the
  // scope, which querySelectorAll rejects.
  if (raw === "..")
    return isElement(root) && root.parentElement ? [root.parentElement] : [];
  const selector = raw.trimStart().startsWith(">") ? `:scope ${raw}` : raw;
  if (selector.includes(">>")) {
    let roots: Scope[] = [root];
    for (const piece of selector.split(">>")) {
      const part = piece.trim();
      const nth = NTH_ENGINE.exec(part);
      if (nth) {
        const n = Number(nth[1]);
        const el = n < 0 ? roots[roots.length + n] : roots[n];
        roots = el ? [el] : [];
      } else roots = unique(roots.flatMap((r) => cssQuery(r, part)));
    }
    return roots.filter(isElement);
  }
  if (selector.startsWith("xpath=") || selector.startsWith("//"))
    return xpathQuery(root, selector);
  if (CSS_VISIBLE.test(selector)) {
    CSS_VISIBLE.lastIndex = 0;
    return [...root.querySelectorAll(selector.replace(CSS_VISIBLE, ""))].filter(
      isVisible,
    );
  }
  return [...root.querySelectorAll(selector)];
}

function resolve(steps: Step[], scope: Scope = document): Element[] {
  let current: Scope[] = [scope];
  for (const step of steps) current = applyStep(current, step);
  return current.filter(isElement);
}

function resolveOne(steps: Step[], describe: string): Element | null {
  const found = resolve(steps);
  if (found.length > 1)
    throw new Error(
      `strict mode violation: ${describe} resolved to ${found.length} elements`,
    );
  return found[0] ?? null;
}

function deepActiveElement(doc: Document): Element | null {
  let el = doc.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
}

// An iframe's document keeps its active element after focus leaves it, so
// each iframe around the element must have focus too.
function isFocused(el: Element): boolean {
  if (deepActiveElement(el.ownerDocument) !== el) return false;
  const frame = el.ownerDocument.defaultView?.frameElement;
  return !frame || isFocused(frame);
}

interface FramePacer {
  readonly isQuiet: () => boolean;
  readonly nextFrame: () => Promise<void>;
  readonly wait: (ms: number) => Promise<void>;
  /** performance.now(), whatever a test does to the page's clock. */
  readonly now: () => number;
}

// Counts each observer instance while it observes anything, on the
// prototype so the page keeps the native constructor.
function countObserving(proto: object, observing: Set<object>): void {
  const observe: unknown = Reflect.get(proto, "observe");
  const disconnect: unknown = Reflect.get(proto, "disconnect");
  if (typeof observe !== "function" || typeof disconnect !== "function") return;
  Reflect.set(
    proto,
    "observe",
    function observeCounted(this: object, ...args: unknown[]): void {
      observing.add(this);
      Reflect.apply(observe, this, args);
    },
  );
  Reflect.set(
    proto,
    "disconnect",
    function disconnectCounted(this: object): void {
      observing.delete(this);
      Reflect.apply(disconnect, this, []);
    },
  );
}

function hasEnd(animation: Animation): boolean {
  const end = animation.effect?.getComputedTiming().endTime;
  return typeof end === "number" && Number.isFinite(end);
}

// Quiet-page tracking, installed at document start
// (Page.addScriptToEvaluateOnNewDocument): what could still move an
// element before the next input event lands. Playwright instead waits
// two frames before every action.
function createFramePacer(): FramePacer {
  const nativeRaf = window.requestAnimationFrame.bind(window);
  const nativeCancelRaf = window.cancelAnimationFrame.bind(window);
  const now = performance.now.bind(performance);
  const nativeSetTimeout = window.setTimeout.bind(window);
  const pendingFrames = new Set<number>();
  let mutatedSinceFrame = false;
  let lastScroll = Number.NEGATIVE_INFINITY;
  // Observers that call back after the next layout, so a DOM change can
  // still move things a frame later. Counted per instance
  // observing anything.
  const observing = new Set<object>();

  window.requestAnimationFrame = (callback) => {
    const id = nativeRaf((time) => {
      pendingFrames.delete(id);
      callback(time);
    });
    pendingFrames.add(id);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    pendingFrames.delete(id);
    nativeCancelRaf(id);
  };
  new MutationObserver(() => {
    if (mutatedSinceFrame) return;
    mutatedSinceFrame = true;
    nativeRaf(() =>
      nativeRaf(() => {
        mutatedSinceFrame = false;
      }),
    );
  }).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  countObserving(ResizeObserver.prototype, observing);
  countObserving(IntersectionObserver.prototype, observing);
  addEventListener(
    "scroll",
    () => {
      lastScroll = now();
    },
    { capture: true, passive: true },
  );

  return {
    // Nothing can move an element before the next input event: no frame
    // callback pending, no DOM change since the last frame that an
    // observer could answer, no scroll (smooth scrolling isn't an
    // animation) and no animation running. A layout read is current on
    // its own.
    isQuiet: () =>
      pendingFrames.size === 0 &&
      !(mutatedSinceFrame && observing.size > 0) &&
      now() - lastScroll > 100 &&
      !document
        .getAnimations()
        .some((a) => a.playState === "running" && hasEnd(a)),
    nextFrame: () =>
      new Promise<void>((resolveFrame) => {
        nativeRaf(() => resolveFrame());
      }),
    wait: (ms) =>
      new Promise<void>((settle) => {
        nativeSetTimeout(settle, ms);
      }),
    now,
  };
}

// Only a finite animation counts, since an infinite one (a spinner)
// would never let the element settle; an ancestor's moves `el` too.
function movingAnimation(el: Element): boolean {
  return document.getAnimations().some((animation) => {
    if (animation.playState !== "running" || !hasEnd(animation)) return false;
    const effect = animation.effect;
    const target = effect && "target" in effect ? effect.target : null;
    return isElement(target) && target.contains(el);
  });
}

// Runs `read` once per animation frame until `done` holds or `timeout` ms
// pass, and returns the last read: one round trip for a whole wait, with
// no frame skipped between reads, where polling from Bun lands
// between frames.
async function until<T>(
  pacer: FramePacer,
  read: () => T | Promise<T>,
  done: (result: T) => boolean,
  timeout: number,
): Promise<T | { error: string }> {
  const deadline = pacer.now() + timeout;
  let last: T | { error: string };
  for (;;) {
    try {
      const result = await read();
      if (done(result)) return result;
      last = result;
    } catch (e) {
      // A strict-mode violation fails only if it lasts to the deadline:
      // reading every frame catches a portal's one-frame duplicate, which
      // Playwright's 100 ms polling steps over.
      last = { error: String(e) };
    }
    if (pacer.now() >= deadline) return last;
    await pacer.nextFrame();
  }
}

function frameOffset(el: Element): { x: number; y: number } {
  // In an iframe the box is in the frame's viewport, but the pointer
  // event goes to the top page's, so each enclosing frame's content box
  // adds its offset, up to this engine's own document: a frame's place
  // in the documents above it comes from the frame's parent.
  let x = 0;
  let y = 0;
  for (
    let view = el.ownerDocument.defaultView;
    view && view !== window && view.frameElement;
    view = view.frameElement.ownerDocument.defaultView
  ) {
    const frame = view.frameElement;
    const box = frame.getBoundingClientRect();
    x += box.x + frame.clientLeft;
    y += box.y + frame.clientTop;
  }
  return { x, y };
}

function interceptor(el: Element, x: number, y: number): string | null {
  let hit = el.ownerDocument.elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  const viaLabel = hit?.closest("label")?.control === el;
  if (hit && (el.contains(hit) || viaLabel)) return null;
  return `${hit ? describeElement(hit) : "nothing"} intercepts pointer events`;
}

// compat: Playwright's checks before a pointer action: attached, visible,
// stable for a frame, enabled, scrolled into view and not covered at
// the point.
async function actionPoint(
  pacer: FramePacer,
  steps: Step[],
  describe: string,
  opts: ActionOptions,
): Promise<Actionable> {
  const el = resolveOne(steps, describe);
  if (!el) return { ok: false, reason: "no element" };
  if (!opts.force) {
    if (!isVisible(el)) return { ok: false, reason: "not visible" };
    if (opts.enabled && isDisabled(el))
      return { ok: false, reason: "disabled" };
    // Moving: a finite animation on the element or an ancestor will carry
    // it from where the pointer lands. It shows before the first moved
    // frame, which a box comparison misses (a panel that waits frames,
    // then slides).
    if (movingAnimation(el)) return { ok: false, reason: "animating" };
    // Stable: the same box over two animation frames, as Playwright
    // checks, unless the page is quiet and nothing could move it.
    const a = el.getBoundingClientRect();
    const boxes = [a];
    const frames = opts.quiet !== false && pacer.isQuiet() ? 0 : 2;
    for (let i = 0; i < frames; i++) {
      await pacer.nextFrame();
      boxes.push(el.getBoundingClientRect());
    }
    if (
      boxes.some(
        (b) =>
          b.x !== a.x ||
          b.y !== a.y ||
          b.width !== a.width ||
          b.height !== a.height,
      )
    )
      return { ok: false, reason: "not stable" };
  }
  if (
    "scrollIntoViewIfNeeded" in el &&
    typeof el.scrollIntoViewIfNeeded === "function"
  )
    Reflect.apply(el.scrollIntoViewIfNeeded, el, [true]);
  const target = (): { x: number; y: number } => {
    const rect = el.getBoundingClientRect();
    return opts.position
      ? { x: rect.x + opts.position.x, y: rect.y + opts.position.y }
      : visibleCenter(el, rect);
  };
  if (opts.position) {
    const { x, y } = target();
    const outer = frameOffset(el);
    const shows =
      isInViewport(el.ownerDocument, x, y) &&
      isInViewport(document, x + outer.x, y + outer.y);
    if (!shows || (!opts.force && interceptor(el, x, y) !== null))
      scrollToPosition(el, opts.position);
  }
  const { x, y } = target();
  const offset = frameOffset(el);
  if (!opts.force) {
    const reason = interceptor(el, x, y);
    if (reason !== null) return { ok: false, reason };
  }
  return { ok: true, x: x + offset.x, y: y + offset.y };
}

function parentOf(el: Element): Element | null {
  if (el.assignedSlot) return el.assignedSlot;
  const parent = el.parentNode;
  if (isElement(parent)) return parent;
  return parent && "host" in parent && isElement(parent.host)
    ? parent.host
    : null;
}

// Zero for a point inside the box, since Playwright leaves it in place.
function centering(at: number, start: number, size: number): number {
  return at >= start && at < start + size ? 0 : at - start - size / 2;
}

// compat: Playwright scrolls to the point it clicks, which may be out of
// view though its element shows. Each scroller the point is outside of
// centers it, then the viewport does, then the same in the pages around
// an iframe. A fixed element moves with none of them.
function scrollToPosition(el: Element, at: { x: number; y: number }): void {
  const point = (): { x: number; y: number } => {
    const rect = el.getBoundingClientRect();
    return { x: rect.x + at.x, y: rect.y + at.y };
  };
  for (
    let node: Element | null = el;
    node && getComputedStyle(node).position !== "fixed";
    node = parentOf(node)
  ) {
    if (node === el || getComputedStyle(node).overflow === "visible") continue;
    if (node === viewportOf(node.ownerDocument)) break;
    const box = node.getBoundingClientRect();
    const { x, y } = point();
    node.scrollBy({
      left: centering(x, box.x + node.clientLeft, node.clientWidth),
      top: centering(y, box.y + node.clientTop, node.clientHeight),
      behavior: "instant",
    });
  }
  const { width, height } = viewportSize(el.ownerDocument);
  const { x, y } = point();
  viewportOf(el.ownerDocument).scrollBy({
    left: centering(x, 0, width),
    top: centering(y, 0, height),
    behavior: "instant",
  });
  const view = el.ownerDocument.defaultView;
  if (!view || view === window || !view.frameElement) return;
  const frame = view.frameElement;
  const inFrame = point();
  scrollToPosition(frame, {
    x: inFrame.x + frame.clientLeft,
    y: inFrame.y + frame.clientTop,
  });
}

function viewportOf(doc: Document): Element {
  return doc.scrollingElement ?? doc.documentElement;
}

function viewportSize(doc: Document): { width: number; height: number } {
  const view = viewportOf(doc);
  return {
    width: view.clientWidth || (doc.defaultView?.innerWidth ?? 0),
    height: view.clientHeight || (doc.defaultView?.innerHeight ?? 0),
  };
}

function isInViewport(doc: Document, x: number, y: number): boolean {
  const { width, height } = viewportSize(doc);
  return x >= 0 && y >= 0 && x < width && y < height;
}

// compat: Playwright clicks the center of the part of the box inside the
// viewport, so a target taller or wider than the viewport, scrolled to
// its middle, is clicked where it shows and not past the edge, where
// elementFromPoint finds nothing. The viewport is the document's
// scrolling element's client box: the root's in standards mode, the
// body's in quirks mode, without scrollbars in either.
function visibleCenter(el: Element, rect: DOMRect): { x: number; y: number } {
  const { width, height } = viewportSize(el.ownerDocument);
  const left = Math.max(rect.left, 0);
  const top = Math.max(rect.top, 0);
  const right = Math.min(rect.right, width);
  const bottom = Math.min(rect.bottom, height);
  // Wholly outside: the box's own center, which the hit test then reports.
  if (right <= left || bottom <= top)
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

function describeElement(el: Element): string {
  const id = el.id ? `#${el.id}` : "";
  const cls =
    typeof el.className === "string" && el.className
      ? `.${el.className.trim().split(WHITESPACE).join(".")}`
      : "";
  return `<${el.tagName.toLowerCase()}${id}${cls}>`;
}

function fail(actual: unknown): Assertion {
  return { pass: false, actual };
}

function ok(actual: unknown): Assertion {
  return { pass: true, actual };
}

// compat: JSON carries a string or a pattern; a number or boolean compares
// as its string form, and a list is a caller bug.
function toTextMatch(expected: Expected): TextMatch {
  if (typeof expected === "string") return expected;
  if (
    typeof expected === "object" &&
    expected !== null &&
    !Array.isArray(expected)
  )
    return expected;
  if (Array.isArray(expected))
    throw new TypeError("expected one string or pattern, not a list");
  return String(expected);
}

function valueOf(el: Element): string {
  if ("value" in el && typeof el.value === "string") return el.value;
  throw new TypeError(`${describeElement(el)} has no text value`);
}

function isReadOnly(el: Element): boolean {
  return "readOnly" in el && Boolean(el.readOnly);
}

function isEditable(el: Element): boolean {
  return (
    !isDisabled(el) &&
    !isReadOnly(el) &&
    el.getAttribute("aria-readonly") !== "true"
  );
}

function cssValue(el: Element, name: string): string {
  const style = getComputedStyle(el);
  if (name.includes("-")) return style.getPropertyValue(name);
  return String(Reflect.get(style, name));
}

function assertAll(
  steps: Step[],
  matcher: string,
  expected: TextMatch[],
  options: Record<string, unknown>,
): Assertion {
  const ignoreCase = Boolean(options.ignoreCase);
  const texts = resolve(steps).map((el) =>
    matcher === "toHaveClass"
      ? (el.getAttribute("class") ?? "")
      : options.useInnerText
        ? innerTextOf(el)
        : elementText(el),
  );
  if (matcher === "toContainText") {
    let i = 0;
    for (const t of texts) {
      const want = expected[i];
      if (want !== undefined && contains(t, want, ignoreCase)) i++;
    }
    return { pass: i === expected.length, actual: texts };
  }
  const pass =
    texts.length === expected.length &&
    texts.every((t, i) => {
      const want = expected[i];
      if (want === undefined) return false;
      return matcher === "toHaveClass" && typeof want === "string"
        ? normalize(t) === normalize(want)
        : matches(t, want, true, ignoreCase);
    });
  return { pass, actual: texts };
}

function inViewportRatio(el: Element): number {
  const rect = el.getBoundingClientRect();
  const w = Math.max(
    0,
    Math.min(rect.right, innerWidth) - Math.max(rect.left, 0),
  );
  const h = Math.max(
    0,
    Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0),
  );
  const area = rect.width * rect.height;
  return area > 0 ? (w * h) / area : 0;
}

// One assertion read; the caller retries until it passes or times out.
function assert(
  steps: Step[],
  describe: string,
  matcher: string,
  expected: Expected,
  options: Record<string, unknown> = {},
): Assertion {
  if (matcher === "toHaveCount") {
    const n = resolve(steps).length;
    return { pass: n === expected, actual: n };
  }
  if (
    (matcher === "toHaveText" ||
      matcher === "toContainText" ||
      matcher === "toHaveClass") &&
    Array.isArray(expected)
  )
    return assertAll(steps, matcher, expected, options);
  const el = resolveOne(steps, describe);
  switch (matcher) {
    case "toBeAttached":
      return { pass: !!el === (options.attached ?? true), actual: !!el };
    case "toBeVisible": {
      const v = !!el && isVisible(el);
      return { pass: v === (options.visible ?? true), actual: v };
    }
    case "toBeHidden":
      return { pass: !el || !isVisible(el), actual: !el || !isVisible(el) };
    default:
      break;
  }
  if (!el) return fail("<element not found>");
  return assertElement(el, matcher, expected, options);
}

function assertElement(
  el: Element,
  matcher: string,
  expected: Expected,
  options: Record<string, unknown>,
): Assertion {
  const ignoreCase = Boolean(options.ignoreCase);
  switch (matcher) {
    case "toHaveText":
    case "toContainText": {
      const text = options.useInnerText ? innerTextOf(el) : elementText(el);
      const want = toTextMatch(expected);
      return {
        pass:
          matcher === "toHaveText"
            ? matches(text, want, true, ignoreCase)
            : contains(text, want, ignoreCase),
        actual: normalize(text),
      };
    }
    case "toHaveAttribute": {
      const value = el.getAttribute(String(options.name));
      // JSON turns a missing expected value into null.
      if (expected == null) return { pass: value !== null, actual: value };
      if (value === null) return fail(null);
      return {
        pass: equals(value, toTextMatch(expected), ignoreCase),
        actual: value,
      };
    }
    case "toHaveCSS": {
      const value = cssValue(el, String(options.name));
      return { pass: equals(value, toTextMatch(expected)), actual: value };
    }
    case "toBeFocused": {
      const f = isFocused(el);
      return { pass: f, actual: f };
    }
    case "toBeChecked": {
      const state = checkedState(el);
      const want = options.indeterminate ? "mixed" : (options.checked ?? true);
      return { pass: state === want, actual: state };
    }
    case "toHaveValue": {
      const value = valueOf(el);
      return { pass: equals(value, toTextMatch(expected)), actual: value };
    }
    case "toHaveValues": {
      if (!isTag<HTMLSelectElement>(el, "SELECT"))
        throw new TypeError(`${describeElement(el)} is not a select`);
      const values = [...el.selectedOptions].map((o) => o.value);
      const want = Array.isArray(expected) ? expected : null;
      return {
        pass:
          want !== null &&
          values.length === want.length &&
          values.every((v, i) => {
            const w = want[i];
            return w !== undefined && equals(v, w);
          }),
        actual: values,
      };
    }
    case "toBeDisabled":
      return { pass: isDisabled(el), actual: isDisabled(el) };
    case "toBeEnabled":
      return {
        pass: !isDisabled(el) === (options.enabled ?? true),
        actual: !isDisabled(el),
      };
    case "toBeEditable": {
      const editable = isEditable(el);
      return {
        pass: editable === (options.editable ?? true),
        actual: editable,
      };
    }
    case "toBeEmpty": {
      const empty =
        isTag<HTMLInputElement>(el, "INPUT") ||
        isTag<HTMLTextAreaElement>(el, "TEXTAREA")
          ? el.value === ""
          : normalize(el.textContent ?? "") === "";
      return { pass: empty, actual: empty };
    }
    case "toHaveClass": {
      const cls = el.getAttribute("class") ?? "";
      if (typeof expected === "string")
        return { pass: normalize(cls) === normalize(expected), actual: cls };
      return { pass: matches(cls, toTextMatch(expected)), actual: cls };
    }
    case "toContainClass": {
      const have = new Set(el.classList);
      if (typeof expected !== "string")
        throw new TypeError("toContainClass needs a string");
      const want = expected.split(WHITESPACE).filter(Boolean);
      return {
        pass: want.every((c) => have.has(c)),
        actual: [...have].join(" "),
      };
    }
    case "toHaveId":
      return { pass: equals(el.id, toTextMatch(expected)), actual: el.id };
    case "toHaveJSProperty": {
      const value: unknown = Reflect.get(el, String(options.name));
      return {
        pass: JSON.stringify(value) === JSON.stringify(expected),
        actual: value,
      };
    }
    case "toHaveAccessibleName": {
      const name = accessibleName(el);
      return { pass: matches(name, toTextMatch(expected), true), actual: name };
    }
    case "toHaveAccessibleErrorMessage": {
      const m = errorMessage(el);
      return { pass: matches(m, toTextMatch(expected), true), actual: m };
    }
    case "toHaveAccessibleDescription": {
      const d = computeAccessibleDescription(el);
      return { pass: matches(d, toTextMatch(expected), true), actual: d };
    }
    case "toMatchAriaSnapshot": {
      if (typeof expected !== "string")
        throw new TypeError("toMatchAriaSnapshot needs a template string");
      const pass = matchesAriaTemplate(el, expected);
      return { pass, actual: ariaSnapshot(el) };
    }
    case "toHaveRole": {
      const role = el.getAttribute("role") ?? getRole(el);
      return { pass: role === expected, actual: role };
    }
    case "toBeInViewport": {
      const ratio = inViewportRatio(el);
      const min = Number(options.ratio ?? 0);
      const pass = min > 0 ? ratio >= min : ratio > 0;
      return pass ? ok(ratio) : fail(ratio);
    }
    default:
      throw new Error(`unsupported matcher in the page engine: ${matcher}`);
  }
}

function boundingBox(el: Element): Box | null {
  if (el.getClientRects().length === 0) return null;
  const r = el.getBoundingClientRect();
  const offset = frameOffset(el);
  return {
    x: r.x + offset.x,
    y: r.y + offset.y,
    width: r.width,
    height: r.height,
  };
}

// Aria snapshots, in Playwright's YAML shape: `- role "name" [attr]:` with
// children indented under it. Generic containers are left out and their
// children lifted; text shows only where no name already covers it.
interface AriaNode {
  role: string;
  name: string;
  attrs: Record<string, string | true>;
  children: (AriaNode | string)[];
}

const UNNAMED_CONTAINERS = new Set(["", "generic", "none", "presentation"]);
const CHECKABLE_ROLES = new Set([
  "checkbox",
  "radio",
  "switch",
  "menuitemcheckbox",
  "menuitemradio",
]);

function ariaAttrs(el: Element, role: string): Record<string, string | true> {
  const attrs: Record<string, string | true> = {};
  if (CHECKABLE_ROLES.has(role)) {
    const state = checkedState(el);
    if (state === "mixed") attrs.checked = "mixed";
    else if (state) attrs.checked = true;
  }
  if (isDisabled(el)) attrs.disabled = true;
  if (el.getAttribute("aria-expanded") === "true") attrs.expanded = true;
  const level = headingLevel(el);
  if (level) attrs.level = String(level);
  if (el.getAttribute("aria-pressed") === "true") attrs.pressed = true;
  if (
    el.getAttribute("aria-selected") === "true" ||
    (isTag<HTMLOptionElement>(el, "OPTION") && el.selected)
  )
    attrs.selected = true;
  return attrs;
}

function ariaChildren(el: Element): (AriaNode | string)[] {
  const out: (AriaNode | string)[] = [];
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = normalize(node.textContent ?? "");
      if (text) out.push(text);
      continue;
    }
    if (!isElement(node) || isInaccessible(node)) continue;
    const role = roleOf(node);
    if (UNNAMED_CONTAINERS.has(role)) out.push(...ariaChildren(node));
    else out.push(ariaNode(node, role));
  }
  // compat: neighbouring text joins into one line, as Playwright
  // prints it.
  const merged: (AriaNode | string)[] = [];
  for (const item of out) {
    const last = merged[merged.length - 1];
    if (typeof item === "string" && typeof last === "string")
      merged[merged.length - 1] = `${last} ${item}`;
    else merged.push(item);
  }
  return merged;
}

function ariaNode(el: Element, role = roleOf(el)): AriaNode {
  const name = accessibleName(el);
  const children = ariaChildren(el).filter(
    (child) =>
      !(typeof child === "string" && name && normalize(child) === name),
  );
  return { role, name, attrs: ariaAttrs(el, role), children };
}

function ariaRoots(el: Element): (AriaNode | string)[] {
  const role = roleOf(el);
  return UNNAMED_CONTAINERS.has(role) ? ariaChildren(el) : [ariaNode(el, role)];
}

function ariaYaml(items: (AriaNode | string)[], indent = ""): string {
  return items
    .map((item) => {
      if (typeof item === "string")
        return `${indent}- text: ${JSON.stringify(item)}`;
      const attrs = Object.entries(item.attrs)
        .map(([k, v]) => (v === true ? ` [${k}]` : ` [${k}=${v}]`))
        .join("");
      const head = `${indent}- ${item.role}${item.name ? ` ${JSON.stringify(item.name)}` : ""}${attrs}`;
      return item.children.length
        ? `${head}:\n${ariaYaml(item.children, `${indent}  `)}`
        : head;
    })
    .join("\n");
}

function ariaSnapshot(el: Element): string {
  return ariaYaml(ariaRoots(el));
}

interface Template {
  role?: string;
  name?: TextMatch;
  text?: TextMatch;
  attrs: Record<string, string | true>;
  children: Template[];
}

function templateMatch(raw: string): TextMatch {
  const regex = REGEX_LITERAL.exec(raw);
  if (regex) return { source: regex[1] ?? "", flags: regex[2] ?? "" };
  if (!raw.startsWith('"')) return raw;
  const parsed: unknown = JSON.parse(raw);
  return typeof parsed === "string" ? parsed : raw;
}

function parseTemplateLine(line: string): Template {
  const m = TEMPLATE_LINE.exec(line.trim());
  if (!m) throw new Error(`unsupported aria template line: ${line.trim()}`);
  const node: Template = { attrs: {}, children: [] };
  if (m[1]) node.text = templateMatch(m[2] ?? "");
  else {
    if (m[3] !== undefined) node.role = m[3];
    if (m[4]) node.name = templateMatch(m[4]);
    for (const a of (m[5] ?? "").matchAll(TEMPLATE_ATTR))
      if (a[1] !== undefined) node.attrs[a[1]] = a[2] ?? true;
  }
  return node;
}

interface TemplateFrame {
  indent: number;
  node: Template;
}

// compat: Playwright writes aria templates as YAML lists, nested
// by indentation.
function parseTemplate(source: string): Template[] {
  const lines = source.split("\n").filter((l) => l.trim());
  const base = Math.min(...lines.map((l) => l.length - l.trimStart().length));
  const root: TemplateFrame = { indent: -1, node: { attrs: {}, children: [] } };
  const stack: TemplateFrame[] = [root];
  for (const line of lines) {
    const indent = line.length - line.trimStart().length - base;
    const node = parseTemplateLine(line);
    let top = stack.at(-1);
    while (top && top.indent >= indent) {
      stack.pop();
      top = stack.at(-1);
    }
    (top ?? root).node.children.push(node);
    stack.push({ indent, node });
  }
  return root.node.children;
}

function nodeMatches(t: Template, actual: AriaNode | string): boolean {
  if (t.text !== undefined)
    return (
      typeof actual === "string" &&
      matches(actual, t.text, typeof t.text === "string")
    );
  if (typeof actual === "string" || actual.role !== t.role) return false;
  if (
    t.name !== undefined &&
    !matches(actual.name, t.name, typeof t.name === "string")
  )
    return false;
  for (const [k, v] of Object.entries(t.attrs))
    if (
      String(actual.attrs[k] ?? (v === true ? "" : "false")) !==
      String(v === true ? true : v)
    )
      return false;
  return childrenMatch(t.children, actual.children);
}

// compat: as in Playwright, a template lists a subset of the children
// in order, so actual children it doesn't name are skipped.
function childrenMatch(
  templates: Template[],
  actual: (AriaNode | string)[],
): boolean {
  let i = 0;
  for (const t of templates) {
    while (i < actual.length) {
      const candidate = actual[i];
      if (candidate !== undefined && nodeMatches(t, candidate)) break;
      i++;
    }
    if (i === actual.length) return false;
    i++;
  }
  return true;
}

function matchesAriaTemplate(el: Element, template: string): boolean {
  return childrenMatch(parseTemplate(template), ariaRoots(el));
}

interface FakeTimer {
  id: number;
  at: number;
  run: () => void;
  // Zero for a timeout, the period for an interval.
  everyMs: number;
}

interface ClockState {
  // Milliseconds since the install, which timers and performance.now
  // count in; setSystemTime moves only `startTime`.
  ticks: number;
  startTime: number;
  // The real time `ticks` last caught up with.
  syncedAt: number;
  paused: boolean;
  // While `runClock` runs, real time doesn't move the clock.
  held: boolean;
  firing: boolean;
  timers: Map<number, FakeTimer>;
  nextId: number;
}

const INSTANT_ATTRIBUTE = "data-statius-instant";
const INSTANT_RULES =
  "transition: none !important; animation-duration: 0s !important; animation-delay: 0s !important;";
const MARKED = `[${INSTANT_ATTRIBUTE}]`;
const INSTANT_SHEETS: Record<TimingProfile["kind"], string> = {
  none: "",
  "no-transitions": `*, *::before, *::after { ${INSTANT_RULES} }`,
  instant: `${[MARKED, `${MARKED} *`]
    .flatMap((s) => [s, `${s}::before`, `${s}::after`])
    .join(", ")} { ${INSTANT_RULES} }`,
};

// What finds an element again in a rerun and reads well in a message:
// its role and name, else its tag and first class.
function animatedSignature(el: Element): string {
  const role = getRole(el);
  if (role !== null && !UNNAMED_CONTAINERS.has(role)) {
    const name = computeAccessibleName(el).trim();
    return name ? `${role} ${JSON.stringify(name)}` : role;
  }
  const first = el.classList[0];
  return first ? `${el.localName}.${first}` : el.localName;
}

// Only one with an end, since finish() throws on one that loops.
function finishFinite(animation: Animation): void {
  const end = animation.effect?.getComputedTiming().endTime;
  if (typeof end === "number" && Number.isFinite(end)) animation.finish();
}

interface Timing extends Pick<PageEngine, "setTiming" | "animatedElements"> {
  /** An element started a transition or animation, or `animate` made one. */
  started: (target: unknown, made?: Animation) => void;
}

// Timing profiles force the order two animations end in: every
// transition and animation instant, or one element's, the rest as they
// are. The rules live in an adopted style sheet, since a host page that
// swaps the head's styles on mount would drop a <style>. One element's
// are marked as they start, the first time finished so its end events
// fire, and instant from the start after.
function createTiming(): Timing {
  let profile: TimingProfile = { kind: "none" };
  let record = false;
  let current = "";
  const animated = new Set<string>();
  let signatures = new WeakMap<Element, string>();
  const sheet = new CSSStyleSheet();
  const adopt = (): void => {
    const adopted = document.adoptedStyleSheets;
    const has = adopted.includes(sheet);
    if (profile.kind === "none") {
      if (has) document.adoptedStyleSheets = adopted.filter((s) => s !== sheet);
    } else if (!has) document.adoptedStyleSheets = [...adopted, sheet];
  };
  const signatureOf = (el: Element): string => {
    let signature = signatures.get(el);
    if (signature === undefined) {
      signature = animatedSignature(el);
      signatures.set(el, signature);
    }
    return signature;
  };
  const started = (target: unknown, made?: Animation): void => {
    if (profile.kind === "none" && !record) return;
    if (!isElement(target)) return;
    adopt();
    if (profile.kind === "no-transitions") {
      if (made) finishFinite(made);
      if (!record) return;
    }
    const signature = signatureOf(target);
    if (record) animated.add(signature);
    if (profile.kind !== "instant") return;
    if (
      signature === profile.signature &&
      !target.hasAttribute(INSTANT_ATTRIBUTE)
    ) {
      for (const animation of target.getAnimations({ subtree: true }))
        finishFinite(animation);
      target.setAttribute(INSTANT_ATTRIBUTE, "");
    }
    if (made && target.closest(MARKED)) finishFinite(made);
  };
  for (const type of ["transitionrun", "animationstart"])
    window.addEventListener(type, (event) => started(event.target), true);
  return {
    started,
    // `run` names the test: a reinstall in the same test keeps what was
    // recorded and marked.
    setTiming(next, nextRecord, run) {
      const same = run === current;
      profile = next;
      record = nextRecord;
      current = run;
      if (!same) {
        animated.clear();
        signatures = new WeakMap();
        for (const el of document.querySelectorAll(MARKED))
          el.removeAttribute(INSTANT_ATTRIBUTE);
      }
      sheet.replaceSync(INSTANT_SHEETS[profile.kind]);
      adopt();
      if (profile.kind === "no-transitions")
        for (const animation of document.getAnimations())
          if (
            !(animation instanceof CSSAnimation) &&
            !(animation instanceof CSSTransition)
          )
            finishFinite(animation);
    },
    animatedElements: () => [...animated],
  };
}

// Fast motion: animations and transitions play at `rate`, CSS ones from
// when they're created or start, and Web Animations from `animate`, so a
// test waits a fraction of the motion it doesn't measure. Timers keep
// real time: a debounce still orders events as it would.
function createMotion(timing: Timing): Pick<PageEngine, "setMotionRate"> {
  let rate = 1;
  const sped = new WeakSet<Animation>();
  const speed = (animation: Animation): void => {
    if (sped.has(animation)) return;
    sped.add(animation);
    animation.playbackRate = rate;
  };
  const speedAll = (): void => {
    if (rate !== 1)
      for (const animation of document.getAnimations()) speed(animation);
  };
  const proto = Element.prototype;
  const animate: unknown = Reflect.get(proto, "animate");
  if (typeof animate !== "function") return { setMotionRate: () => undefined };
  // eslint-disable-next-line no-extend-native -- fast motion must see every Web Animation as it's made, Svelte's transitions among them
  proto.animate = function (
    this: Element,
    ...args: Parameters<Element["animate"]>
  ): Animation {
    const made: unknown = Reflect.apply(animate, this, args);
    if (!(made instanceof Animation))
      throw new TypeError("animate made no Animation");
    if (rate !== 1) speed(made);
    timing.started(this, made);
    return made;
  };
  for (const type of ["transitionrun", "animationstart"])
    document.addEventListener(type, speedAll, true);
  return {
    setMotionRate(next) {
      rate = next;
      for (const animation of document.getAnimations()) {
        if (next === 1 && !sped.has(animation)) continue;
        sped.delete(animation);
        if (next !== 1) speed(animation);
        else animation.playbackRate = 1;
      }
    },
  };
}

type Clock = Pick<
  PageEngine,
  "installClock" | "pauseClock" | "resumeClock" | "runClock" | "setClockTime"
>;

interface ClockDrive {
  /** Brings the clock up to real time, unless something holds it. */
  readonly sync: () => void;
  /** Wakes the clock when its next timer is due, or by `at` if given. */
  readonly schedule: (at?: number) => void;
}

// compat: a browser's setTimeout fires at once for a longer wait.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// compat: a timer set while another fires waits 1 ms at least, so a
// `setTimeout(f, 0)` that sets itself again can't hold the clock at
// one instant.
function timerDelay(c: ClockState, ms: unknown): number {
  return Math.max(c.firing ? 1 : 0, Number(ms) || 0);
}

function fakeTimers(c: ClockState, drive: ClockDrive): void {
  const add = (
    fn: unknown,
    ms: unknown,
    args: unknown[],
    everyMs = 0,
  ): number => {
    drive.sync();
    const id = c.nextId++;
    const run =
      typeof fn === "function"
        ? () => {
            Reflect.apply(fn, window, args);
          }
        : () => {
            globalThis.eval(String(fn));
          };
    const at = c.ticks + timerDelay(c, ms);
    c.timers.set(id, { id, at, run, everyMs });
    // The run that is firing timers looks for the next one itself.
    if (!c.firing) drive.schedule(at);
    return id;
  };
  const clear = (id?: number): void => {
    if (id !== undefined) c.timers.delete(id);
  };
  Reflect.set(
    window,
    "setTimeout",
    (fn: unknown, ms?: unknown, ...args: unknown[]) => add(fn, ms, args),
  );
  Reflect.set(
    window,
    "setInterval",
    (fn: unknown, ms?: unknown, ...args: unknown[]) =>
      add(fn, ms, args, Math.max(1, Number(ms) || 0)),
  );
  Reflect.set(window, "clearTimeout", clear);
  Reflect.set(window, "clearInterval", clear);
  Reflect.set(
    window,
    "requestAnimationFrame",
    (callback: FrameRequestCallback) =>
      add(() => callback(performance.now()), 16, []),
  );
  Reflect.set(window, "cancelAnimationFrame", clear);
  Reflect.set(window, "requestIdleCallback", (callback: IdleRequestCallback) =>
    add(() => callback({ didTimeout: false, timeRemaining: () => 50 }), 1, []),
  );
  Reflect.set(window, "cancelIdleCallback", clear);
}

function firstDue(c: ClockState, target: number): FakeTimer | undefined {
  let next: FakeTimer | undefined;
  for (const t of c.timers.values())
    if (
      t.at <= target &&
      (!next || t.at < next.at || (t.at === next.at && t.id < next.id))
    )
      next = t;
  return next;
}

function isEngine(value: unknown): value is PageEngine {
  return typeof value === "object" && value !== null && "pauseClock" in value;
}

// compat: Playwright's clock is one for a page and its iframes, so theirs
// stop and start with it. Reading a cross-origin one throws.
function frameEngines(): PageEngine[] {
  return Array.from({ length: window.length }, (_, i) => i).flatMap((i) => {
    try {
      const engine: unknown = Reflect.get(window[i] ?? {}, "__statius");
      return isEngine(engine) ? [engine] : [];
    } catch {
      return [];
    }
  });
}

// compat: Playwright's page.clock: fake timers, Date and performance.now.
// It flows with real time from its install, stands still once paused,
// and moves by `runClock` alone while that runs. The engine's own waits
// keep the real timers captured at install.
function createClock(): Clock {
  const nativeSetTimeout = window.setTimeout.bind(window);
  const nativeClearTimeout = window.clearTimeout.bind(window);
  const nativeNow = performance.now.bind(performance);
  const NativeDate = Date;
  // Rounded, since Date.now() gives whole milliseconds.
  const realNow = (): number => Math.floor(nativeNow());
  let clock: ClockState | null = null;
  let drive: ClockDrive | null = null;
  // invariant: one run at a time, so a `runClock` waits for the timers
  // real time is firing, and holds real time off until it's done.
  let running: Promise<void> = Promise.resolve();
  const exclusive = (run: () => Promise<void>): Promise<void> => {
    const done = running.then(run);
    running = done.catch(() => undefined);
    return done;
  };

  const installed = (action: string): ClockState => {
    if (!clock) throw new Error(`call page.clock.install() before ${action}`);
    return clock;
  };

  // Fires each timer due by `target` in time order, and lets the promises
  // a timer starts settle before the next one, as they would in real time.
  const runTo = async (c: ClockState, target: number): Promise<void> => {
    for (;;) {
      const next = firstDue(c, target);
      if (!next) break;
      c.ticks = Math.max(c.ticks, next.at);
      if (next.everyMs) next.at += next.everyMs;
      else c.timers.delete(next.id);
      c.firing = true;
      try {
        next.run();
      } catch (error) {
        reportError(error);
      }
      await new Promise<void>((settle) => {
        nativeSetTimeout(settle, 0);
      });
      c.firing = false;
    }
    c.ticks = Math.max(c.ticks, target);
  };

  const createDrive = (c: ClockState): ClockDrive => {
    let pump: number | undefined;
    let pumpAt = 0;
    const sync = (): void => {
      const now = realNow();
      if (!c.paused && !c.held) c.ticks += now - c.syncedAt;
      c.syncedAt = now;
    };
    const schedule = (at?: number): void => {
      if (at !== undefined && pump !== undefined && at >= pumpAt) return;
      nativeClearTimeout(pump);
      pump = undefined;
      const first = firstDue(c, Number.POSITIVE_INFINITY);
      if (c.paused || c.held || !first) return;
      pumpAt = first.at;
      const wait = Math.min(Math.max(0, first.at - c.ticks), MAX_TIMEOUT_MS);
      pump = nativeSetTimeout(() => {
        pump = undefined;
        void exclusive(async () => {
          sync();
          if (!c.paused) await runTo(c, c.ticks);
        }).then(() => {
          schedule();
        });
      }, wait);
    };
    return { sync, schedule };
  };

  return {
    installClock: (time?: number, installedAt?: number): void => {
      if (clock) return;
      const realTime = NativeDate.now();
      // Zero for the test's own call. A document that loads after it starts
      // late by the time since, so the clock runs on across pages.
      const flowed = Math.max(0, realTime - (installedAt ?? realTime));
      const c: ClockState = {
        ticks: 0,
        startTime: time === undefined ? realTime : time + flowed,
        syncedAt: realNow(),
        paused: false,
        held: false,
        firing: false,
        timers: new Map(),
        nextId: 1,
      };
      clock = c;
      const d = createDrive(c);
      drive = d;
      const perfStart = performance.now();
      fakeTimers(c, d);
      const fakeNow = (): number => {
        d.sync();
        return c.startTime + c.ticks;
      };
      // A proxy instead of a subclass, so `new Date()` reads the fake time
      // while every other static and `instanceof` stay the native ones.
      const FakeDate = new Proxy(NativeDate, {
        construct: (target, args, newTarget): object => {
          const date: unknown = Reflect.construct(
            target,
            args.length === 0 ? [fakeNow()] : args,
            newTarget,
          );
          if (typeof date !== "object" || date === null)
            throw new TypeError("Date constructed a primitive");
          return date;
        },
        get: (target, key, receiver): unknown =>
          key === "now" ? fakeNow : Reflect.get(target, key, receiver),
      });
      Reflect.set(window, "Date", FakeDate);
      performance.now = () => {
        d.sync();
        return perfStart + c.ticks;
      };
    },

    // `strict` is a test's own call. A document that loads later, or an
    // iframe a moment ahead of its page, only takes the time.
    pauseClock: async (time: number, strict: boolean): Promise<void> => {
      const c = installed("pausing the clock");
      drive?.sync();
      const past = c.startTime + c.ticks - time;
      if (past > 0 && strict)
        throw new Error(
          `page.clock.pauseAt: the clock is ${past} ms past that time; install it at an earlier one`,
        );
      if (past > 0) c.startTime -= past;
      c.paused = true;
      const target = time - c.startTime;
      const frames = frameEngines().map((f) => f.pauseClock(time, false));
      if (firstDue(c, target))
        await exclusive(async () => {
          // compat: Playwright skips to the time, so an interval that came
          // due many times over fires once.
          for (const t of c.timers.values()) t.at = Math.max(t.at, target);
          await runTo(c, target);
        });
      else c.ticks = target;
      await Promise.all(frames);
    },

    // `resumedAt` is the real time of the resume, for a document that
    // loads after it.
    resumeClock: (resumedAt?: number): void => {
      const c = installed("resuming the clock");
      if (!c.paused) return;
      drive?.sync();
      if (resumedAt !== undefined)
        c.startTime += Math.max(0, NativeDate.now() - resumedAt);
      c.paused = false;
      drive?.schedule();
      for (const frame of frameEngines()) frame.resumeClock();
    },

    // Moves the clock `ms` ahead, holding real time off while it runs.
    runClock: (ms: number): Promise<void> => {
      const c = installed("running the clock");
      return exclusive(async () => {
        drive?.sync();
        c.held = true;
        await runTo(c, c.ticks + ms);
        drive?.sync();
        c.held = false;
        drive?.schedule();
      });
    },

    setClockTime: (time: number): void => {
      const c = installed("setting its time");
      drive?.sync();
      c.startTime = time - c.ticks;
    },
  };
}

// The bundle runs both as an init script and from `Page.install`, so a
// second run in one document must keep the first engine and its
// quiet-page tracking.
export function installPageEngine(): void {
  if (Reflect.get(window, "__statius")) return;
  const pacer = createFramePacer();
  const clock = createClock();
  const timing = createTiming();
  const motion = createMotion(timing);
  const engine: PageEngine = {
    actionPoint: (steps, describe, opts) =>
      actionPoint(pacer, steps, describe, opts),
    actionPointUntil: (steps, describe, opts, timeout) =>
      until(
        pacer,
        () => actionPoint(pacer, steps, describe, opts),
        (r) => r.ok,
        timeout,
      ),
    ariaSnapshot,
    assert,
    assertUntil: (
      steps,
      describe,
      matcher,
      expected,
      options,
      isNot,
      timeout,
    ) =>
      until(
        pacer,
        () => assert(steps, describe, matcher, expected, options),
        (r) => r.pass !== isNot,
        timeout,
      ),
    boundingBox,
    checkedState,
    installClock: clock.installClock,
    isDisabled,
    isEditable,
    isVisible,
    nextFrame: pacer.nextFrame,
    pauseClock: clock.pauseClock,
    resolve,
    resolveOne,
    resumeClock: clock.resumeClock,
    runClock: clock.runClock,
    setClockTime: clock.setClockTime,
    setMotionRate: motion.setMotionRate,
    wait: pacer.wait,
    setTiming: timing.setTiming,
    animatedElements: timing.animatedElements,
  };
  Reflect.set(window, "__statius", engine);
}
