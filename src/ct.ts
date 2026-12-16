// Component testing on a host page, as Playwright's experimental CT
// packages do it: `mount(Component, { props, on })` renders one
// component and returns a locator for its root, with `update` and
// `unmount`. It's framework-neutral: the host page, built by the
// consumer, implements `ComponentHost` for its framework. A function in
// `props` or `on` stays in the test, and the page gets a stub that calls
// it through a binding, so a callback prop works as it does under CT.

import { type HostPage, hostSession, settleMount } from "./host.ts";
import type { Locator } from "./page.ts";
import { createTest, type Fixtures, type TestType } from "./runner.ts";

/** What a component-testing host page exposes as `window.__host`. */
export interface ComponentHost extends HostPage {
  /** Mounts component `name`, replacing what's mounted. */
  mountComponent(
    name: string,
    props: Readonly<Record<string, unknown>>,
    on: Readonly<Record<string, (...args: unknown[]) => unknown>>,
  ): Promise<void>;
  /** Sets the mounted component's props and listeners. */
  updateComponent(
    props: Readonly<Record<string, unknown>>,
    on: Readonly<Record<string, (...args: unknown[]) => unknown>>,
  ): Promise<void>;
}

export interface ComponentTestOptions {
  /** The host page's path under the base URL, as `/ct.html`. */
  readonly page: string;
  /** The selector of the element components mount into; `#root`. */
  readonly root?: string;
}

/** A component's props and listeners; functions stay in the test. */
export interface MountOptions {
  readonly props?: Readonly<Record<string, unknown>>;
  readonly on?: Readonly<Record<string, (...args: never[]) => unknown>>;
}

/** The mounted component's root, as a locator. */
export type MountResult = Locator & {
  update(options: MountOptions): Promise<void>;
  unmount(): Promise<void>;
};

/**
 * A component by its name in the host page's registry, or a component
 * whose function `name` is that name, as Svelte's compiled ones are.
 */
export type ComponentRef = string | { readonly name: string };

export type Mount = (
  component: ComponentRef,
  options?: MountOptions,
) => Promise<MountResult>;

export interface ComponentFixtures extends Fixtures {
  readonly mount: Mount;
}

const BINDING = "__statius_ct_call";

// The stubs are made in the page, not by the host, so a host page only
// ever sees plain functions, whatever its framework.
const CALL_HOST = `function (method, name, props, on) {
  const stub = (v) => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(stub);
    if (typeof v.__statiusFn === "string") {
      const id = v.__statiusFn;
      return (...args) => window.${BINDING}(id, ...args);
    }
    const out = {};
    for (const k of Object.keys(v)) out[k] = stub(v[k]);
    return out;
  };
  const host = window.__host;
  if (typeof host?.[method] !== "function")
    throw new Error("the host page's window.__host has no " + method + "; see ComponentHost");
  const args = method === "mountComponent" ? [name, stub(props), stub(on)] : [stub(props), stub(on)];
  return Promise.resolve(host[method](...args)).then(() => undefined);
}`;

function componentName(component: ComponentRef): string {
  const name = typeof component === "string" ? component : component.name;
  if (!name)
    throw new TypeError(
      "mount: the component has no name; pass the name the host page registers it under",
    );
  return name;
}

/**
 * `createTest` for component tests: a file's tests share one host page,
 * as in `hostMode`, and each gets a `mount` fixture.
 */
export function createComponentTest(
  options: ComponentTestOptions,
): TestType<ComponentFixtures> {
  // Fixture URLs aren't how a component test mounts, so `goto` loads
  // pages as usual.
  const session = hostSession({ page: options.page, fixture: () => null });
  const root = options.root ?? "#root";
  return createTest(session.mode).extend<{ mount: Mount }>({
    mount: async ({ page }, use) => {
      const callbacks = new Map<string, unknown>();
      let bound = false;
      // Each function becomes a marker the page stubs, so a callback
      // prop runs here; numbered per test, since bindings end with it.
      const encode = (value: unknown): unknown => {
        if (typeof value === "function") {
          const id = String(callbacks.size);
          callbacks.set(id, value);
          return { __statiusFn: id };
        }
        if (Array.isArray(value)) return value.map(encode);
        if (typeof value === "object" && value !== null) {
          const proto: unknown = Object.getPrototypeOf(value);
          if (proto !== Object.prototype && proto !== null) return value;
          return Object.fromEntries(
            Object.entries(value).map(([key, field]) => [key, encode(field)]),
          );
        }
        return value;
      };
      const call = async (
        method: "mountComponent" | "updateComponent",
        name: string,
        mountOptions: MountOptions,
      ): Promise<void> => {
        if (!bound) {
          await page.exposeBinding(BINDING, (_source, ...args: never[]) => {
            const [id, ...rest]: unknown[] = args;
            const callback = callbacks.get(String(id));
            if (typeof callback !== "function") return undefined;
            const result: unknown = Reflect.apply(callback, undefined, rest);
            return result;
          });
          bound = true;
        }
        await page.evaluate(
          `(${CALL_HOST})(${JSON.stringify(method)}, ${JSON.stringify(name)}, ${JSON.stringify(encode(mountOptions.props ?? {}))}, ${JSON.stringify(encode(mountOptions.on ?? {}))})`,
        );
        await settleMount(page);
      };
      const mount: Mount = async (component, mountOptions = {}) => {
        const name = componentName(component);
        await session.enter(page);
        await call("mountComponent", name, mountOptions);
        return Object.assign(page.locator(root), {
          update: (next: MountOptions) => call("updateComponent", name, next),
          unmount: async () => {
            await page.evaluate("window.__host.clear()");
          },
        });
      };
      await use(mount);
    },
  });
}
