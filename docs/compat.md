# Differences from Playwright

statius runs `@playwright/test` files under `bun test`.
Where bun test or the browsers work differently, it does what follows.

## The runner

- **Skips at run time pass.**
  bun test can't mark a running test skipped,
  so `test.skip(condition)` inside a test or a `beforeEach` ends it as a
  pass and prints `(skip) <title path>: <reason>`.
  A skip a `describe` or `beforeAll` decides is a real skip.
- **`test.fail` is a skip.**
  bun test has no expected failure.
- **A test's timeout counts from its setup,** as in Playwright,
  fixtures and hooks included.
  `test.setTimeout`, `test.slow()` and `testInfo.setTimeout` inside a
  test change that test's limit; in a `describe`,
  they apply to the tests after them.
  `STATIUS_TEST_TIMEOUT` sets the default, 30 s,
  and bun test's `--timeout` has no effect.
  A test that times out still runs its `afterEach` hooks and teardowns,
  which get a limit of their own.
- **`testInfo.retry` is 0.**
  bun test's `--retry` doesn't say which attempt runs.
- **Fixtures set up eagerly, in the order `extend` declared them.**
  A `worker` fixture lives for the file, the nearest scope bun test has.
- **`test.use` throws on an option statius doesn't have,** by name,
  inside `contextOptions` and `launchOptions` too,
  where Playwright ignores a key it doesn't know.
  `trace`, `video`, `screenshot` and `headless` don't change what a test
  checks, so they print one line per file and do nothing.
- **Files run on fresh modules.**
  `statius test` always passes `--parallel`,
  which gives each file its own module state.
- **Tests in a file run one at a time unless asked otherwise.**
  `describe.parallel` and `describe.configure({ mode: "parallel" })` run
  their tests at once, as does every test under
  `statius test --fully-parallel`; `describe.serial`
  and `configure({ mode: "serial" })` run theirs one at a time
  even then.
  `--workers` limits the tests running at once over the whole run,
  parallel or not: a file with tests left uses the workers that finished
  theirs, and in `hostMode` it keeps a host page for each.
  It's 1 by default, where Playwright takes half the cores, and a count,
  not a percentage.
- **A file's parallel tests share its process.**
  `beforeAll` runs once and module state is common to them,
  where Playwright gives each worker its own.
- **A failure in `describe.serial` ends the group,** as in Playwright,
  but the tests after it pass and print `(skip)`,
  as a run-time skip does.
  With `--retry`, bun test retries the failed test alone,
  where Playwright runs the group again.

## The browsers

- **One Chromium per worker,** reused by its files,
  with a fresh context per test.
  A watchdog stops it when the worker exits.
- **Chromium renders frames as fast as it can,** not at 60 Hz,
  so waits that end on a frame end sooner.
  A test that races an unawaited call against input,
  such as starting an `evaluate` and moving the mouse before it
  resolves, can see a different order than at 60 Hz;
  await the call first.
  `launchOptions: { ignoreDefaultArgs: ["--disable-frame-rate-limit", "--disable-gpu-vsync"] }`
  restores 60 Hz.
- **WebKit starts once per file:** bun test stops the processes a file
  leaves running.
- **`newCDPSession` needs Chromium,** as in Playwright.
  Its `send` returns what the caller names,
  `send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree")`, since
  statius doesn't ship the protocol's types.
- **`browser.version()` in a test file knows the browser once a page
  has opened.**
  Before that it names the build statius installs,
  or throws when `STATIUS_CHROMIUM_PATH` names another.
- **`javaScriptEnabled: false`** stops the page's scripts;
  statius's own calls still run.
- **`addScriptTag({ content })` evaluates the content** instead of
  adding an inline `<script>`, so on Chromium a policy that blocks
  inline script doesn't stop it, where Playwright's throws.
- **`testIdAttribute` is a context option too,**
  for `browser.newContext`, besides `test.use`
  and `selectors.setTestIdAttribute`; `selectors` has nothing else.
- **`waitForLoadState("networkidle")` waits for `load`,**
  as `goto`'s `networkidle` does.
- **`JSHandle` and `ElementHandle` are minimal:**
  `evaluate`, `evaluateHandle`, `jsonValue`, `getProperty`,
  `asElement` and `dispose`, and a handle passes as an
  `evaluate` argument.
  An `ElementHandle` has no actions or reads; use a locator for those.
  `page.evaluateHandle`, `frame.evaluateHandle`,
  `locator.evaluateHandle`, `locator.elementHandle()`,
  `locator.elementHandles()` and `page.waitForFunction` return them.
  There's no `page.$` or `page.$$`.
  A navigation disposes a page's handles,
  and in `hostMode` so does the end of the test.
- **`exposeFunction` and `exposeBinding` expose in the main frame
  only,** where Playwright exposes in every frame,
  so `exposeBinding`'s `source` has `page` and `context` but no `frame`,
  and it takes no `handle` option.
  Arguments and return values cross as JSON, as `evaluate`'s do:
  a `Date`, `Map` or class instance arrives as a plain object.
  In `hostMode`, what a test exposed is gone when it ends,
  as in Playwright, where each test gets a new context.
- **HTML5 drag and drop runs in the browser's own drag loop.**
  Playwright intercepts Chromium's drag
  and replays it with `Input.dispatchDragEvent`;
  the headless shell statius runs drags by itself, so `dragTo`,
  `dragAndDrop` and `page.mouse` fire the same `dragstart`, `dragover`,
  `drop` and `dragend` without it.
  On WebKit, after an HTML5 drop, the page's next press fires
  `mousedown` but no `pointerdown`, as it does under Playwright.
- **Firefox isn't supported.**

## The network

- **The page's network events start when a test first listens.**
  On Chromium, a request already in flight when the first `request`,
  `response`, `requestfinished` or `requestfailed` listener
  (or `waitForRequest`, `waitForResponse`) arrives isn't reported.
- **`headers()` and `allHeaders()` are the same:**
  the headers the browser reports as it sends the request,
  without the cookies Playwright's `allHeaders()` adds on Chromium.
- **`waitForRequest` and `waitForResponse` time out after 10 s,**
  statius's action timeout, not 30 s.
- **A request has no `frame()`, `timing()`, `sizes()`,
  `serverAddr()` or `securityDetails()`.**
- **`failure().errorText` is the browser's own,** as in Playwright:
  `net::ERR_CONNECTION_REFUSED` on Chromium, WebKit's message on WebKit.
- **An `APIRequestContext` sends with Bun's `fetch`,**
  so its requests carry Bun's user agent,
  not the browser's or the context's `userAgent`.
  It has no `ignoreHTTPSErrors`, `httpCredentials`, `proxy`,
  `maxRetries` or `clientCertificates`,
  `fetch` takes a URL and not a `Request`,
  and a timeout throws `Request timed out after <n>ms`.
- **There's no `playwright` fixture;**
  `import { request } from "@playwright/test"` gives
  `request.newContext()`.
- **`storageState()` saves the local storage of the origins the
  context's open pages show,** where Playwright also saves origins its
  pages left.
  It saves no IndexedDB.
- **`hostMode` throws on the `storageState` option:**
  its tests share one context per host page, kept warm across files,
  so there's no fresh context to load a state into.
  Add the cookies with `context.addCookies` instead.
- **`hostMode` throws on `bypassCSP`,
  `httpCredentials` and `ignoreHTTPSErrors`,**
  which leave state in the shared context a test can't take back:
  the host page loads once, under the policy it had then;
  the browser caches a realm's credentials;
  and it pools a connection it made past a certificate error.
  It throws too on what is set as a page opens:
  `baseURL`, `deviceScaleFactor`, `hasTouch`, `isMobile`,
  `javaScriptEnabled`, `locale` and `timezoneId`.
  It sets `userAgent`, `geolocation`, `testIdAttribute`,
  `permissions` and the media options per test,
  and a test without one gets the default back.

## Frames

- **`frameLocator` and `contentFrame()` reach same-origin iframes
  only,** through the page's document.
  `page.frames()`, `mainFrame()` and `frame()` reach cross-origin ones
  too: a frame's `evaluate`, locators and actions run in its
  own document.
- **A frame has `evaluate`, `evaluateHandle`, the locators,
  `frameLocator`, `title`, `content`, `waitForSelector`,
  `waitForLoadState`, and of the selector shorthands `click`,
  `fill` and `textContent`.**
  It has no `goto`, `setContent`, `frameElement()`,
  `waitForURL` or `waitForFunction`; the page emits no `frameattached`,
  `framenavigated` or `framedetached`.
- **A pointer action in a frame looks for the frame's iframe in its
  parent's document,** and not inside a shadow root.
- **Chromium's headless shell runs every frame in the page's process,**
  cross-site ones included.
  A Chromium that isolates sites (through `STATIUS_CHROMIUM_PATH`) runs
  another site's frame in a process of its own,
  which statius drives too, but that frame's own requests miss
  `page.route` and the page's network events.

## Assertions

- **`expect.extend`'s matchers run through bun:test's `expect.extend`.**
  `this.utils` is bun:test's: `matcherHint`, `printReceived`,
  `printExpected`, `stringify`, `diff`, `printWithType`,
  `EXPECTED_COLOR` and `RECEIVED_COLOR`.
  A failure is the matcher's `message()`;
  its `name`, `expected` and `actual` don't reach the report.
- **The plain `expect` gets every extension too,** as in Playwright:
  there the last `extend` to name a matcher wins,
  and the `expect` an `extend` returns prefers its own.

## Config

There is no `playwright.config.ts`.
`defineConfig` returns its argument so an old config still loads,
typed as Playwright types it, so a misspelled key fails to compile,
but statius reads its settings from `statius test`'s flags:
`--base-url` for `use.baseURL`, `--serve`
and `--serve-ci` for `webServer`, `--workers` for `workers`,
and bun test's own `--retry` and `--shard`.

## Not implemented yet

Each throws or is absent until it lands:

- **Visual comparison:** `toHaveScreenshot`, `toMatchSnapshot`.
  `page.screenshot()` and `locator.screenshot()` work.
- **Network:** `routeFromHAR`, `route.fallback()`, `route`'s `times`,
  the context's `request` and `response` events.
  `page.route`, `context.route`, `setExtraHTTPHeaders`,
  the page's network events and `APIRequestContext` work.
- **Context events:** `console`, `dialog`, `weberror`;
  `page` and `close` work.
- **Page events:** `download`, `websocket`, `worker`.
- **Calls into the test:** `addLocatorHandler`.
- **Context options:** `serviceWorkers`, `acceptDownloads`, `offline`,
  `proxy`, and `actionTimeout` and `navigationTimeout`.
  `userAgent`, `geolocation`, `httpCredentials`, `ignoreHTTPSErrors`,
  `bypassCSP` and `testIdAttribute` work.
- **Artifacts:** traces, video, `page.pdf()`, JS and CSS coverage.
- **Tooling:** UI mode, codegen, the HTML reporter;
  bun test's console and JUnit reporters stand in.
