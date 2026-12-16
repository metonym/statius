// compat: Playwright's JSHandle and ElementHandle, kept minimal. A
// handle is an id into a registry on the document's window: it holds
// the same object across calls, so a test can tell a node a component
// kept from one it rebuilt, and carries what JSON can't, a DataTransfer
// say, into a later call. The registry goes with its document, so a
// navigation disposes every handle, as in Playwright. Locators cover
// the rest of ElementHandle's API.

import {
  deserialize,
  fromPage,
  SERIALIZE,
  toFunctionSource,
} from "./serialize.ts";

/** Where a handle's object lives: a frame's document. */
interface HandleRealm {
  call(functionSource: string, args: readonly unknown[]): Promise<unknown>;
}

/** An argument with each handle replaced by the object it holds. */
export type Unboxed<A> =
  A extends JSHandle<infer T>
    ? T
    : A extends readonly unknown[]
      ? { [K in keyof A]: Unboxed<A[K]> }
      : A extends Readonly<Record<string, unknown>>
        ? { [K in keyof A]: Unboxed<A[K]> }
        : A;

// Random, not counted, since a worker's kept host page outlives the
// file that made a handle there, and the next file's count starts over.
const newId = (): string => crypto.randomUUID();

// compat: STORE says whether the value is a node, since Playwright
// hands any node back as an ElementHandle, text nodes too.
const STORE = `(function (id, v) {
  const handles = (window.__statiusHandles ??= new Map());
  handles.set(id, v);
  return { node: v !== null && typeof v === "object" && typeof v.nodeType === "number" };
})`;

const LOOKUP = `(function (id) {
  const handles = window.__statiusHandles;
  if (!handles || !handles.has(id))
    throw new Error("JSHandle is disposed, or its document is gone");
  return handles.get(id);
})`;

export const REVIVE: string = `(function revive(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(revive);
  if (typeof v.__statiusHandle === "string") return ${LOOKUP}(v.__statiusHandle);
  const out = {};
  for (const k of Object.keys(v)) out[k] = revive(v[k]);
  return out;
})`;

const DISPOSE = `function (id) { window.__statiusHandles?.delete(id); }`;

export const CLEAR_HANDLES = "delete window.__statiusHandles;";

// Only arrays and plain objects are walked: anything else crosses as
// JSON, where a handle inside it would be lost anyway.
export function toPageArg(arg: unknown): unknown {
  if (arg instanceof JSHandle) return { __statiusHandle: arg.id };
  if (Array.isArray(arg)) return arg.map(toPageArg);
  if (typeof arg === "object" && arg !== null) {
    const proto: unknown = Object.getPrototypeOf(arg);
    if (proto !== Object.prototype && proto !== null) return arg;
    return Object.fromEntries(
      Object.entries(arg).map(([key, value]) => [key, toPageArg(value)]),
    );
  }
  return arg;
}

export function handleFor(
  realm: HandleRealm,
  id: string,
  reply: unknown,
): JSHandle | ElementHandle {
  const node =
    typeof reply === "object" &&
    reply !== null &&
    Reflect.get(reply, "node") === true;
  return node ? new ElementHandle(realm, id) : new JSHandle(realm, id);
}

export function evaluateHandle(
  realm: HandleRealm,
  fn: unknown,
  arg: unknown,
): Promise<JSHandle> {
  return hold(realm, toFunctionSource(fn), arg);
}

async function hold(
  realm: HandleRealm,
  fnSource: string,
  arg: unknown,
): Promise<JSHandle> {
  const id = newId();
  const reply = await realm.call(
    `function (id, arg) { return Promise.resolve((${fnSource})(${REVIVE}(arg))).then((v) => ${STORE}(id, v)); }`,
    [id, toPageArg(arg)],
  );
  return handleFor(realm, id, reply);
}

// One call per poll, so waitForFunction holds the very value it found
// truthy, not one from a second call.
export async function truthyHandle(
  realm: HandleRealm,
  fn: unknown,
  arg: unknown,
): Promise<JSHandle | null> {
  const id = newId();
  const reply = await realm.call(
    `function (id, arg) { return Promise.resolve((${toFunctionSource(fn)})(${REVIVE}(arg))).then((v) => v ? ${STORE}(id, v) : null); }`,
    [id, toPageArg(arg)],
  );
  return reply === null ? null : handleFor(realm, id, reply);
}

export const HOLD_ELEMENT: string = `(el, id) => ${STORE}(id, el)`;

export const HOLD_ELEMENTS: string = `(els, base) => els.map((el, i) => ${STORE}(base + "." + String(i), el))`;

export const handleId: () => string = newId;

/** A reference to an object in the page. */
// eslint-disable-next-line no-restricted-syntax -- Playwright's JSHandle is a class users hold, and pass back to the page by identity
export class JSHandle<T = unknown> {
  readonly #realm: HandleRealm;
  /** statius: the registry id; a handle passed as an argument sends it. */
  readonly id: string;

  constructor(realm: HandleRealm, id: string) {
    this.#realm = realm;
    this.id = id;
  }

  async evaluate<R, A = undefined>(
    fn: ((obj: T, arg: Unboxed<A>) => R) | string,
    arg?: A,
  ): Promise<Awaited<R>> {
    const value = await this.#realm.call(
      `function (id, arg) { return Promise.resolve((${toFunctionSource(fn)})(${LOOKUP}(id), ${REVIVE}(arg))).then(${SERIALIZE}); }`,
      [this.id, toPageArg(arg)],
    );
    return fromPage<Awaited<R>>(deserialize(value));
  }

  async evaluateHandle<R, A = undefined>(
    fn: ((obj: T, arg: Unboxed<A>) => R) | string,
    arg?: A,
  ): Promise<JSHandle<Awaited<R>>> {
    return fromPage<JSHandle<Awaited<R>>>(
      await hold(
        this.#realm,
        `(arg) => (${toFunctionSource(fn)})(${LOOKUP}(arg[0]), arg[1])`,
        [this.id, arg],
      ),
    );
  }

  /** The object as JSON, as `evaluate` returns values. */
  async jsonValue(): Promise<T> {
    return fromPage<T>(await this.evaluate((obj: T) => obj));
  }

  getProperty(name: string): Promise<JSHandle> {
    return hold(this.#realm, `(arg) => ${LOOKUP}(arg[0])[arg[1]]`, [
      this.id,
      name,
    ]);
  }

  asElement(): ElementHandle<T & Node> | null {
    return null;
  }

  /** Lets the page collect the object; later calls on the handle throw. */
  async dispose(): Promise<void> {
    // A closed page has disposed it already.
    await this.#realm.call(DISPOSE, [this.id]).catch(() => undefined);
  }
}

/** A handle to a node; act on an element through a locator. */
// eslint-disable-next-line no-restricted-syntax -- Playwright's ElementHandle is a JSHandle subclass users hold and check with instanceof
export class ElementHandle<E extends Node = Node> extends JSHandle<E> {
  override asElement(): ElementHandle<E> {
    return this;
  }
}
