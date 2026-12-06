// `@axe-core/playwright`'s AxeBuilder over statius's page. axe-core is
// the user's optional peer: it is read from their project, not bundled.

import { readFileSync } from "node:fs";

import { StatiusError } from "./errors.ts";

/**
 * The part of a page AxeBuilder uses: statius's `Page` has it.
 * A local type, not `Page` itself: Bun 1.4.6 panics building this
 * entry's declarations when they reach page.ts.
 */
export interface AxePage {
  evaluate<R>(source: string): Promise<Awaited<R>>;
}

export interface AxeResults {
  readonly violations: readonly AxeResult[];
  readonly passes: readonly AxeResult[];
  readonly incomplete: readonly AxeResult[];
  readonly inapplicable: readonly AxeResult[];
}

export interface AxeResult {
  readonly id: string;
  readonly impact?: string | null;
  readonly description: string;
  readonly help: string;
  readonly helpUrl: string;
  readonly tags: readonly string[];
  readonly nodes: readonly {
    readonly html: string;
    readonly target: readonly unknown[];
    readonly failureSummary?: string;
  }[];
}

// Kept for the process, so a later scan doesn't read axe-core from
// disk again.
const SOURCE = new Map<string, string>();

function axeSource(): string {
  const cached = SOURCE.get("axe");
  if (cached !== undefined) return cached;
  let path: string;
  try {
    path = Bun.resolveSync("axe-core/axe.min.js", process.cwd());
  } catch {
    throw new StatiusError(
      "ST_AXE_MISSING",
      "AxeBuilder needs axe-core: add it to the project (bun add -d axe-core)",
    );
  }
  const source = readFileSync(path, "utf8");
  SOURCE.set("axe", source);
  return source;
}

// Waits for finite animations (a fade-in caught midway reads as low
// contrast), up to 2 s; infinite ones, as spinners, never finish.
const SETTLE = `() => Promise.race([
  Promise.all(document.getAnimations()
    .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity))
    .map((a) => a.finished.catch(() => {}))),
  new Promise((resolve) => setTimeout(resolve, 2000)),
]).then(() => null)`;

const RUN = `([context, options]) => window.axe.run(context, options)`;

/**
 * `@axe-core/playwright`'s `AxeBuilder`: runs axe-core on a page and
 * returns its results.
 */
// eslint-disable-next-line no-restricted-syntax -- @axe-core/playwright's AxeBuilder is a class users construct and chain
export class AxeBuilder {
  private readonly page: AxePage;
  private readonly includes: string[] = [];
  private readonly excludes: string[] = [];
  private readonly disabled: string[] = [];
  private runOnly: { type: "tag" | "rule"; values: string[] } | null = null;
  private readonly runOptions: Record<string, unknown> = {};

  constructor({ page }: { readonly page: AxePage }) {
    this.page = page;
  }

  include(selector: string): this {
    this.includes.push(selector);
    return this;
  }

  exclude(selector: string): this {
    this.excludes.push(selector);
    return this;
  }

  withTags(tags: string | readonly string[]): this {
    this.runOnly = { type: "tag", values: [tags].flat() };
    return this;
  }

  withRules(rules: string | readonly string[]): this {
    this.runOnly = { type: "rule", values: [rules].flat() };
    return this;
  }

  disableRules(rules: string | readonly string[]): this {
    this.disabled.push(...[rules].flat());
    return this;
  }

  /** axe's own run options, merged under the builder's. */
  options(options: Readonly<Record<string, unknown>>): this {
    Object.assign(this.runOptions, options);
    return this;
  }

  async analyze(): Promise<AxeResults> {
    const loaded = await this.page.evaluate<boolean>(
      "typeof window.axe === 'object'",
    );
    if (!loaded) await this.page.evaluate(axeSource());
    await this.page.evaluate(`(${SETTLE})()`);
    const context = {
      include: this.includes.length
        ? this.includes.map((s) => [s])
        : [["html"]],
      exclude: this.excludes.map((s) => [s]),
    };
    const options: Record<string, unknown> = { ...this.runOptions };
    if (this.runOnly) options.runOnly = this.runOnly;
    if (this.disabled.length > 0)
      options.rules = Object.fromEntries(
        this.disabled.map((rule) => [rule, { enabled: false }]),
      );
    return this.page.evaluate<AxeResults>(
      `(${RUN})(${JSON.stringify([context, options])})`,
    );
  }
}

// eslint-disable-next-line import/no-default-export -- @axe-core/playwright's default export, for test files that import it unchanged
export { AxeBuilder as default };
