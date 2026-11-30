// Preloaded by `bun test` (`statius test` passes it): resolves
// `@playwright/test` and `@axe-core/playwright` to statius, so test
// files written for Playwright run unchanged.

import { join } from "node:path";

const PLAYWRIGHT_TEST = /^@playwright\/test$/;
const PLAYWRIGHT = /^playwright(-core)?$/;
const AXE = /^@axe-core\/playwright$/;

Bun.plugin({
  name: "statius",
  setup(build) {
    const to = (file: string) => () => ({ path: join(import.meta.dir, file) });
    build.onResolve({ filter: PLAYWRIGHT_TEST }, to("test.ts"));
    build.onResolve({ filter: PLAYWRIGHT }, to("test.ts"));
    build.onResolve({ filter: AXE }, to("axe.ts"));
  },
});
