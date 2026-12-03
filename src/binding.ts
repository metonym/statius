// Functions a test exposes to its pages. The driver gives each page one
// raw binding, a function that takes a string and returns nothing; the
// function the page calls wraps it, sends its name, arguments and a call
// number through it, and returns a promise the test settles by calling
// back into the document.

import { isRecord, list, number, text } from "./json.ts";
import type { Page, PageContext } from "./page.ts";
import { deserialize, SERIALIZE } from "./serialize.ts";

export const BINDING = "__statius_binding";

/**
 * What an exposed binding's callback gets first, as Playwright's `source`.
 * Playwright's `frame` is absent: statius drives the main frame only.
 */
export interface BindingSource {
  readonly page: Page;
  readonly context: PageContext;
}

/** A callback `exposeBinding` takes; its return value settles the call. */
export type BindingCallback = (
  source: BindingSource,
  ...args: never[]
) => unknown;

// The document's token tells a reply for a document the page has since
// left from one for this document, whose call numbers start over.
// compat: Playwright exposes a function in child frames too; statius
// answers in the main frame only, so a frame's call would never settle.
const INSTALL = `function (name) {
  if (window !== window.top) return;
  let state = window.__statius_calls;
  if (!state) {
    state = { doc: Math.random().toString(36).slice(2) + Date.now().toString(36), seq: 0, calls: new Map() };
    Object.defineProperty(window, "__statius_calls", { value: state, configurable: true });
  }
  const send = window.${BINDING};
  const ser = ${SERIALIZE};
  window[name] = (...args) => new Promise((resolve, reject) => {
    state.seq += 1;
    const seq = state.seq;
    state.calls.set(seq, { resolve, reject });
    send(JSON.stringify({ name, doc: state.doc, seq, args: args.map(ser) }));
  });
}`;

export function installSource(name: string): string {
  return `(${INSTALL})(${JSON.stringify(name)});`;
}

// compat: as Playwright rebuilds a callback's error in the page: its
// message, name and stack; a thrown non-Error is the rejection itself.
export const SETTLE = `function (doc, seq, reply) {
  const state = window.__statius_calls;
  const call = state && state.doc === doc ? state.calls.get(seq) : undefined;
  if (!call) return;
  state.calls.delete(seq);
  if (reply.ok) return call.resolve(reply.value);
  if (!reply.error) return call.reject(reply.value);
  const error = new Error(reply.error.message);
  error.name = reply.error.name;
  error.stack = reply.error.stack;
  call.reject(error);
}`;

export const REMOVE = `function (names) {
  for (const name of names) delete window[name];
}`;

export interface BindingCall {
  readonly name: string;
  readonly doc: string;
  readonly seq: number;
  readonly args: readonly unknown[];
}

// The page can call the raw binding itself, so a payload statius didn't
// write is null.
export function parseBindingCall(payload: string): BindingCall | null {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return null;
  }
  const name = text(raw, "name");
  const doc = text(raw, "doc");
  const seq = number(raw, "seq");
  if (!isRecord(raw) || name === undefined || doc === undefined) return null;
  if (seq === undefined) return null;
  return { name, doc, seq, args: list(raw, "args").map(deserialize) };
}

export function settleWith(
  outcome: { ok: true; value: unknown } | { ok: false; error: unknown },
): Record<string, unknown> {
  if (outcome.ok) return { ok: true, value: outcome.value };
  const { error } = outcome;
  return error instanceof Error
    ? {
        ok: false,
        error: {
          message: error.message,
          name: error.name,
          stack: error.stack ?? "",
        },
      }
    : { ok: false, value: error };
}
