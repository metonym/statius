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
| `--workers <n>`              | files at once, one browser each; 1 by default                           |

On Linux, `statius install webkit --with-deps` also installs WebKit's
apt packages.

## What's covered

`test` with `describe`, hooks, `use`, `extend`, `skip`/`fixme`/`fail`,
`step` and `info()`; `expect` with every locator and page assertion,
`soft`, `poll`, `toPass` and `configure`;
`Page`, `Locator` and `FrameLocator` with the `getBy*` locators,
actions, `route`, `clock`, dialogs, file choosers and `ariaSnapshot`;
`BrowserContext` with `newCDPSession` on Chromium;
and `chromium.launch()` and `webkit.launch()` for scripts.
[docs/compat.md](docs/compat.md) lists what differs.

## Why it's fast

Playwright drives the browser from a separate Node server,
so each call crosses two processes.
statius speaks the protocol from the test process,
keeps one Chromium per worker across files, and waits in the page:
an assertion or an actionability check polls once per frame inside the
browser and answers when it holds, instead of polling from outside.

## Exit codes

`statius test` exits 0 when every test passed,
1 when a test or the server failed, and 2 when called wrong.
`statius install` exits 0 when the browsers are there,
1 when a download failed, and 2 when called wrong.
