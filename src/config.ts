// The shape of a `playwright.config.ts`, so `defineConfig` catches a
// misspelled key or a wrong type as Playwright's own does. statius reads
// none of it (its settings are `statius test`'s flags), so the keys are
// Playwright's and the values are typed only as far as a mistake is
// plain; nested option bags Playwright owns stay open.

import type { UseOptions } from "./runner.ts";

type Patterns = string | RegExp | readonly (string | RegExp)[];
type Grep = RegExp | readonly RegExp[];

export interface WebServerConfig {
  readonly command: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly gracefulShutdown?: {
    readonly signal: "SIGINT" | "SIGTERM";
    readonly timeout: number;
  };
  readonly ignoreHTTPSErrors?: boolean;
  readonly name?: string;
  readonly port?: number;
  readonly reuseExistingServer?: boolean;
  readonly stderr?: "pipe" | "ignore";
  readonly stdout?: "pipe" | "ignore";
  readonly wait?: { readonly stdout?: RegExp; readonly stderr?: RegExp };
  readonly timeout?: number;
  readonly url?: string;
}

export interface PlaywrightProject {
  readonly default?: boolean;
  readonly dependencies?: readonly string[];
  readonly expect?: Readonly<Record<string, unknown>>;
  readonly fullyParallel?: boolean;
  readonly grep?: Grep;
  readonly grepInvert?: Grep | null;
  readonly ignoreSnapshots?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly name?: string;
  readonly outputDir?: string;
  readonly repeatEach?: number;
  readonly respectGitIgnore?: boolean;
  readonly retries?: number;
  readonly snapshotDir?: string;
  readonly snapshotPathTemplate?: string;
  readonly teardown?: string;
  readonly testDir?: string;
  readonly testIgnore?: Patterns;
  readonly testMatch?: Patterns;
  readonly timeout?: number;
  readonly use?: UseOptions;
  readonly workers?: number | string;
}

// Not these three: they order projects, so only a project takes them.
export interface PlaywrightTestConfig extends Omit<
  PlaywrightProject,
  "default" | "dependencies" | "teardown"
> {
  readonly build?: { readonly external?: readonly string[] };
  readonly captureGitInfo?: {
    readonly commit?: boolean;
    readonly diff?: boolean;
  };
  readonly failOnFlakyTests?: boolean;
  readonly forbidOnly?: boolean;
  readonly globalSetup?: string | readonly string[];
  readonly globalTeardown?: string | readonly string[];
  readonly globalTimeout?: number;
  readonly maxFailures?: number;
  readonly preserveOutput?: "always" | "never" | "failures-only";
  readonly projects?: readonly PlaywrightProject[];
  readonly quiet?: boolean;
  readonly reportSlowTests?: {
    readonly max: number;
    readonly threshold: number;
  } | null;
  readonly reporter?: string | readonly (readonly [string, unknown?])[];
  readonly retryStrategy?: "immediate" | "isolated";
  readonly shard?: { readonly total: number; readonly current: number } | null;
  readonly tag?: string | readonly string[];
  readonly tsconfig?: string;
  readonly updateSnapshots?: "all" | "changed" | "missing" | "none" | "default";
  readonly updateSourceMethod?: "overwrite" | "3way" | "patch";
  readonly webServer?: WebServerConfig | readonly WebServerConfig[];
}
