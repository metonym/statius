# statius

Playwright's test API on bun test, with no dependencies.

It drives Chrome's DevTools protocol and WebKit's inspector pipe,
and downloads its own browsers, the same Chromium headless shell
and WebKit builds Playwright uses.
Test files written for `@playwright/test` and `@axe-core/playwright` run
unchanged: statius's preload resolves both names to itself.

## Quick start

```sh
bun add -d statius
bunx statius install chromium webkit
bunx statius test --base-url http://localhost:5173 ./e2e/
```

`statius test` runs `bun test` with the preload
and passes it every argument it doesn't own, so `-t`, `--retry`,
`--shard` and `--reporter=junit` work as they do there.

| Flag                         | Does                                                                    |
| ---------------------------- | ----------------------------------------------------------------------- |
| `--browser chromium\|webkit` | the browser; Chromium by default                                        |
| `--base-url <url>`           | what `page.goto("/x")` resolves against                                 |
| `--serve <command>`          | starts a server unless `--base-url` already answers, and stops it after |
| `--serve-ci <command>`       | the server to start instead of `--serve` when `CI` is set               |
| `--workers <n>`              | tests at once over the whole run, one browser each; 1 by default        |
| `--fully-parallel`           | run a file's tests at once too, so a long file uses idle workers        |
| `--[no-]daemon`              | lease Chromium from the machine's daemon; on unless `CI` is set         |
| `--mem-mb <mb>`              | fail when test and browser RSS pass <mb> MB, after the last test        |

`{port}` in either serve command is `--base-url`'s port,
so the URL names it once.
A run on CI often serves a build, and a run on your machine the dev
server, which rebuilds after each edit:

```sh
statius test --base-url http://localhost:4173 \
  --serve "bun run dev --port {port}" \
  --serve-ci "bun run build && bun run preview --port {port}" ./e2e/
```

`CI` counts as set unless it's empty, `0` or `false`.
`STATIUS_BASE_URL` stands in for `--base-url`,
so a script can leave the port to the environment.

On Linux, `statius install webkit --with-deps` also installs WebKit's
apt packages, and keeps every file apt wrote beside the browsers:
with a CI cache of the browsers folder (`~/.cache/statius`),
the next install unpacks those files and never runs apt,
so apt doesn't list the packages as installed.
In CI, `--background` returns at once and `statius test` waits for the
install, so it overlaps the rest of the job's setup:

```yaml
- id: statius
  run: echo "key=$(bunx statius install --cache-key webkit --with-deps)" >> "$GITHUB_OUTPUT"
- uses: actions/cache@v4
  with:
    path: ~/.cache/statius
    key: statius-${{ steps.statius.outputs.key }}
- run: bunx statius install webkit --with-deps --background
- run: bun run build # anything else the tests need
- run: bunx statius test --browser webkit ./e2e/
```

`--cache-key` prints a key naming the builds, the OS,
the apt list and the runner image, so the cache restores across statius
releases that keep the same browsers,
and a new runner image starts a new one.

## What's covered

`test` with `describe`, hooks, `use`, `extend`, `skip`/`fixme`/`fail`,
`step` and `info()`; `expect` with every locator and page assertion,
`soft`, `poll`, `toPass`, `configure` and `extend`; `Page`, `Frame`,
`Locator` and `FrameLocator` with the `getBy*` locators, actions,
`dragTo`, `route`, `clock`, dialogs, file choosers,
popups and `ariaSnapshot`; the page's network events with
`waitForRequest` and `waitForResponse`;
`exposeFunction` and `exposeBinding`; `BrowserContext` with `route`,
extra headers, cookies, `storageState`,
the `request` fixture and the usual options
(`userAgent`, `geolocation`, `httpCredentials`, `ignoreHTTPSErrors`,
`bypassCSP`, `testIdAttribute`), and `newCDPSession` on Chromium;
and `chromium.launch()` and `webkit.launch()` for scripts.
[docs/compat.md](docs/compat.md) lists what differs.

## Why it's fast

Playwright drives the browser from a separate Node server,
so each call crosses two processes.
statius speaks the protocol from the test process,
keeps one Chromium per worker across files, and waits in the page:
an assertion or an actionability check polls once per frame inside the
browser and answers when it holds, instead of polling from outside.
Chromium renders those frames as fast as it can, not at 60 Hz.

## Host-page mode

A component library's tests mostly load a page that mounts
one component.
Host-page mode loads one page that can mount any of them,
and `page.goto` of a fixture remounts in place instead of loading:

```ts
// e2e/test.ts
import { createTest, expect, hostMode } from "statius";

export const test = createTest(
  hostMode({
    page: "/host.html",
    // The fixture a URL mounts, or null to load it as a page.
    fixture: (url) => {
      const match = /^\/(\w+)\.html(\?.*)?$/.exec(url);
      return match ? { name: match[1], search: match[2] ?? "" } : null;
    },
  }),
);
export { expect };
```

The host page sets `window.__host`
to `{ mount(name, search, keep): Promise<void>, clear(): void }`.
Between tests, statius unmounts the fixture, lets exit animations end,
and resets the viewport, emulated media, timing variant and permissions.
On Chromium, a worker keeps its loaded host page for its next file,
with cookies, storage and permissions cleared,
so only a worker's first file loads it.

A file's tests share the host page's module state and globals.
A test that changes them, or that routes a chunk an earlier test already
loaded, takes `test.use({ freshPage: true })`:
its `goto` loads the host page anew,
and the next test doesn't reuse the page it changed.

## Component tests

`statius/ct` mounts one component at a time on a host page,
as Playwright's experimental component testing does:

```ts
import { createComponentTest } from "statius/ct";
import { expect } from "statius";

const test = createComponentTest({ page: "/ct.html" });

test("counts", async ({ mount }) => {
  let last = 0;
  const counter = await mount("Counter", {
    props: { label: "Count", onIncrement: (n: number) => (last = n) },
  });
  await counter.getByRole("button").click();
  await expect(counter).toContainText("Count 1");
  await counter.update({ props: { label: "Total" } });
  await counter.unmount();
});
```

`mount` takes a component, by the name the host page registers it under
or a component whose function name is that name
(a `.svelte` file the test imports, compiled for the server by
`svelte-bun/register` in a file marked `@vitest-environment node`),
and returns a locator for the root, `#root`
unless `root` says otherwise, with `update` and `unmount`.
A function in `props` or `on` runs in the test:
the page gets a stub that calls it, and its arguments cross as JSON,
as `evaluate`'s do.
The file's tests share the host page as in host-page mode,
`freshPage` included.

The host page sets `window.__host` to a `ComponentHost`:
`mountComponent(name, props, on)`, `updateComponent(props, on)`,
and `clear()` to unmount.

## The daemon

`statius test` leases Chromium from one daemon per machine,
started by the first run that asks and stopped after 10 idle minutes.
It does unless `CI` is set, and says so in one line on stderr;
`--no-daemon` or `STATIUS_DAEMON=0` runs without it,
and `--daemon` or `STATIUS_DAEMON=1` leases on CI too.
The flag wins over the variable.
Its browsers stay up between runs, and a `--serve` command stays up for
the next run.
A host page a file kept is there for that run's next file;
the next run loads it anew, since its build may have changed.
At most 2 browsers serve every run, worktree and agent on the machine,
and a new run waits, up to 15 s, while the load average is past the
core count.
A server it keeps is the folder's that asked for it:
one whose folder was deleted and written again, that died,
or whose command names a script changed since, starts again.
A change in a module that script imports isn't seen:
`statius daemon stop` stops the server with the daemon.
Another folder's server on the same URL stops first,
unless a run is using it.
A run that can't reach it launches its own browser, as without it.

```sh
statius test --base-url http://localhost:5173 ./e2e/button.test.ts
statius daemon status
statius daemon stop
```

A script leases the same way, and the daemon can keep its dev server up
too; relative `goto`s resolve against the server's URL,
and a server that doesn't come up throws `ST_SERVE_FAILED` with the
daemon's reason:

```ts
const browser = await chromium.launch({
  daemon: { serve: { command: "bun run dev", url: "http://localhost:5173/" } },
});
```

It's for the loop you run after each edit:
a one-file run skips the browser's launch,
the host page's load and the server's start.
CI runs once per job, so there it's off.
WebKit runs without it.

`statius daemon status` accounts leases and budgets in one JSON answer:
`totalLeases` and `totalWaitedMs` ever and waited, `runLeases` per run,
the daemon's measured RSS and heap in `memoryMb` and `heapMb`,
free disk in `diskFreeMb`, and profile disk in `profilesMb`.

```json
{
  "totalLeases": 1,
  "totalWaitedMs": 196,
  "memoryMb": 28.53,
  "diskFreeMb": 22506.62,
  "profilesMb": 0.08
}
```

`statius test --mem-mb 512` holds the run's measured RSS to 512 MB:
the test process's and its browser's together.
After the file's last test it prints
`MEM_MB=<total> TEST_MB=<test> BROWSER_MB=<browser> BUDGET_MB=512 PASS`
or `FAIL`, and a `FAIL` fails the run.
`MEM_MB` is the sum the budget holds; before the browser counted,
it was the test process alone.
Measured, not guessed: `TEST_MB` is the test process's own
`process.memoryUsage` RSS; `BROWSER_MB` is the RSS `ps` reads for the
browser's processes and their descendants,
read before the file's pages close, and free disk is the filesystem's.
Chromium names its processes over CDP (`SystemInfo.getProcessInfo`):
the browser, its renderers, GPU and network service.
A daemon's browser counts every run's pages, not this run's alone.
When the browser can't be measured, `BROWSER_MB=null` ends with the
reason, and `MEM_MB` is the test process alone:
on macOS, WebKit's helpers run as XPC services that launchd starts,
outside its process tree.

| Run | RSS MiB | Heap MiB | Free disk MiB | Rows | Wall ms | Rows/min |
| --- | --- | --- | --- | --- | --- | --- |
| test process, one file | 20.27 | - | - | - | - | - |
| test process, one page on Chromium | 41.91 | - | - | - | - | - |
| Chromium's process tree, that page | 169.81 | - | - | - | - | - |
| daemon, one browser leased | 28.53 | 1.44 | 22506.62 | - | - | - |
| daemon, 56 trivial rows warm | - | - | - | 56 | 1585 | 2119.9 |

Each of the 56 rows only navigates to a static page
and takes a screenshot, on a browser the daemon kept warm,
with no settle and nothing to wait for.
The cold run of the same 56 rows took 1,602 ms,
so warm reuse saves the launch on rows this small;
the win grows with host-page loads the rows skip.

## Fast motion

A file can play its animations and transitions at 100x:
CSS animations and transitions, and Web Animations from
`element.animate`, on Chromium and WebKit.
Timers keep real time, so a debounce still orders events as it would.

```ts
test.use({ motion: "fast" });
```

Turn it on in files whose tests wait on motion they don't measure.
It's per file, not per run: a test that reads an animation,
a class that lasts only while one runs,
or focus that moves when one ends would fail at 100x,
and a run-wide default finds those tests only when they flake.

## Timing profiles

Two overlays closing together can race:
the lower one restores focus while the upper one still holds it,
and the test fails only when one ends first, on a retry or in CI.
`statius test --timing` forces those orders on the first run.

```sh
statius test --timing ./e2e/modal.test.ts
```

Each test that passes runs again with every transition
and animation instant (`no-transitions`),
then once per element that animated in the first run,
with only that element's transitions and animations instant
and the rest as they are.
An element is named by its role and accessible name,
else its tag and first class: `dialog "Edit profile"`, `div.bx--modal`.
The first variant that fails fails the test, named,
with the test's own error and the line that pins it:

```text
error: fails with one instant: dialog "Lower"

expect(locator('#open')).toBeFocused() failed
...

Pin it: test.use({ timing: { instant: 'dialog "Lower"' } })
```

A test that fails as it is reports its own failure, with no reruns.
Each run sets up and tears down as a new test does,
with `beforeEach` and `afterEach`, and its own timeout.

`test.use({ timing })` pins one variant for every run of a test,
`--timing` or not, in place of a hand-written `transition: none` style:

```ts
test.use({ timing: "no-transitions" });
test.use({ timing: { instant: 'dialog "Edit profile"' } });
```

The variants apply to the page's documents, on Chromium and WebKit,
through an adopted style sheet that a host page's mount leaves in place,
and finish Web Animations from `element.animate`.
In host mode, a variant ends with its test.

A checked test runs 2 + k times, where k is the number of elements that
animated, and takes as many times as long.
Run it on the tests a change touches, or nightly, not on every run.

## Frozen pixels

`STATIUS_FREEZE=1` launches Chromium with `FREEZE_CHROME_ARGS`,
so two runs paint the same pixels: WebGL on SwiftShader,
autoplay without a gesture, sRGB color,
unhinted fonts without subpixel or LCD text,
and every compositor stage before each draw.
Device scale stays with each context.
`STATIUS_CHROME_EXTRA_ARGS` adds more flags, split on whitespace.

## Exit codes

`statius test` exits 0 when every test passed,
1 when a test or the server failed, and 2 when called wrong.
`statius install` exits 0 when the browsers are there,
1 when a download failed, and 2 when called wrong.
