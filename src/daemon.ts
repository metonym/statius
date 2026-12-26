// The browser daemon: one process per machine and statius version that
// owns the Chromiums, so a run leases one instead of launching it, and a
// host page a file kept is there for its run's next file, though not
// the next run's, which may have rebuilt it. Runs, worktrees and agents
// share at most two browsers. It also keeps a run's
// `--serve` command up between runs. It exits after it's been idle.
// Status accounts leases, its measured RSS and heap, and free disk,
// so warm parity names its cost.
//
// Each request is one line of JSON on a Unix socket, answered by one.
// A lease lasts as long as its connection: a run that ends, or crashes,
// closes it.

import { rmSync, statSync } from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  dirSizeMb,
  freeDiskMb,
  measureHeapMb,
  measureRssMb,
} from "./budget.ts";
import {
  forgetChromium,
  launchChromium,
  type RunningChromium,
} from "./chromium-launch.ts";
import { nowMs, processEnv } from "./env.ts";
import { isRecord, text } from "./json.ts";
import { killTree } from "./process-tree.ts";

const BROWSERS_PER_KEY = 2;
// Two runs share a browser before a second starts: each page is its own
// renderer anyway, so sharing saves the browser's own memory.
const LEASES_PER_BROWSER = 2;
const LOAD_WAIT_MS = 15_000;
const SERVE_TIMEOUT_MS = 120_000;
const IDLE_MS = 10 * 60_000;

// `STATIUS_DAEMON_SOCKET` moves it, so a test runs its own daemon and
// leaves the person's alone.
export function daemonSocket(version: string): string {
  return (
    processEnv().STATIUS_DAEMON_SOCKET ??
    join(tmpdir(), `statius-${version}.sock`)
  );
}

interface Browser {
  running: RunningChromium;
  leases: number;
}

interface Serve {
  readonly command: string;
  readonly cwd: string;
  readonly url: string;
  readonly process: Bun.Subprocess;
  // The folder it started in, by inode: one deleted and written again
  // has the same path, and a server left in the old one serves nothing.
  readonly folder: string;
  // The scripts its command names, as they were when it started.
  readonly scripts: string;
  // Runs holding it now; another folder's run may stop it only at 0.
  holds: number;
  // It has answered once, so it's no longer starting: when it stops
  // answering, it's dead.
  ready: boolean;
}

function inodeOf(path: string): number | undefined {
  return statSync(path, { throwIfNoEntry: false })?.ino;
}

// False when a live daemon has the path. It connects instead of asking for
// a reply, since a busy daemon answers late but a dead one's socket
// refuses at once.
async function freeSocket(socketPath: string): Promise<boolean> {
  const found = inodeOf(socketPath);
  try {
    const socket = await Bun.connect({
      unix: socketPath,
      socket: { data: () => undefined },
    });
    socket.end();
    return false;
  } catch {
    // Unless another daemon starting now has replaced it.
    if (inodeOf(socketPath) === found) rmSync(socketPath, { force: true });
    return true;
  }
}

function folderOf(cwd: string): string {
  try {
    const { dev, ino } = statSync(cwd);
    return `${dev}:${ino}`;
  } catch {
    return "";
  }
}

const SCRIPT = /[^\s"'=]+\.(?:[cm]?[jt]s|[jt]sx|sh)(?=$|[\s"';&|)])/g;

// Only files the command names: what they import isn't seen, and a log
// or database beside them would change on every run.
function scriptsOf(command: string, cwd: string): string {
  return (command.match(SCRIPT) ?? [])
    .map((script) => {
      const stat = statSync(resolve(cwd, script), { throwIfNoEntry: false });
      return stat ? `${script}:${stat.size}:${stat.mtimeMs}` : script;
    })
    .join("\n");
}

// Until its URL is free: the server may be a child that outlives the
// command's shell, and would answer for the one started next.
async function stopServe(held: Serve): Promise<void> {
  killTree(held.process);
  const deadline = nowMs() + 5000;
  while ((await answers(held.url)) && nowMs() < deadline) await Bun.sleep(50);
}

async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(2000) });
    return true;
  } catch {
    return false;
  }
}

// Over the DevTools endpoint's HTTP side, which answers while the
// browser lives, so a dead one is relaunched before it's leased.
function alive(running: RunningChromium): Promise<boolean> {
  return answers(
    `${running.url.replace(/^ws:/, "http:").replace(/\/devtools\/.*$/, "")}/json/version`,
  );
}

type Reply = Record<string, unknown>;

export async function runDaemon(version: string): Promise<void> {
  const socketPath = daemonSocket(version);
  const idleMs = Number(processEnv().STATIUS_DAEMON_IDLE_MS ?? IDLE_MS);
  const browsers = new Map<string, Browser[]>();
  const serves = new Map<string, Serve>();
  const launching = new Map<string, Promise<Browser>>();
  let leases = 0;
  // Lease accounting: every lease ever, the time runs waited for
  // one, and the open leases per run, so status names what warm
  // parity costs the machine.
  let totalLeases = 0;
  let totalWaitedMs = 0;
  const runLeases = new Map<string, number>();
  // A run holding a server keeps the daemon up, `--daemon` or not: its
  // server would go with it.
  let serveHolds = 0;
  // So the load gate holds back a run's first lease, not each of its
  // files', which cost every file seconds.
  const runs = new Map<string, number>();
  let lastActive = nowMs();

  async function lease(
    args: readonly string[],
    run: string,
  ): Promise<{ reply: Reply; browser: Browser }> {
    const started = nowMs();
    const known = nowMs() - (runs.get(run) ?? -Infinity) < 60_000;
    runs.set(run, nowMs());
    for (const [id, seen] of runs) if (nowMs() - seen > 60_000) runs.delete(id);
    // Load-aware: a new run waits while the machine is past its cores,
    // up to a limit, so parallel agents don't pile browsers on a loaded
    // machine; one run alone never waits, nor a run already going.
    while (
      !known &&
      leases > 0 &&
      (loadavg()[0] ?? 0) > availableParallelism() &&
      nowMs() - started < LOAD_WAIT_MS
    )
      await Bun.sleep(250);
    const key = args.join(" ");
    const list = browsers.get(key) ?? [];
    browsers.set(key, list);
    for (const browser of [...list]) {
      if (browser.leases === 0 && !(await alive(browser.running))) {
        forgetChromium(browser.running);
        list.splice(list.indexOf(browser), 1);
      }
    }
    let browser = [...list].sort((a, b) => a.leases - b.leases)[0];
    if (
      !browser ||
      (browser.leases >= LEASES_PER_BROWSER && list.length < BROWSERS_PER_KEY)
    ) {
      let pending = launching.get(key);
      if (!pending) {
        pending = launchChromium(args).then((running) => {
          const fresh = { running, leases: 0 };
          list.push(fresh);
          return fresh;
        });
        launching.set(key, pending);
        void pending.finally(() => launching.delete(key));
      }
      browser = await pending;
    }
    browser.leases++;
    leases++;
    totalLeases++;
    const waitedMs = Math.round(nowMs() - started);
    totalWaitedMs += waitedMs;
    runLeases.set(run, (runLeases.get(run) ?? 0) + 1);
    return {
      reply: {
        ok: true,
        url: browser.running.url,
        profile: browser.running.profile,
        waitedMs,
      },
      browser,
    };
  }

  // The server a run gets must be its own: from its folder as it is
  // now, running the scripts as they are now, and alive. Any other the
  // daemon keeps on the URL stops first, unless a run holds it.
  async function serve(
    command: string,
    cwd: string,
    url: string,
  ): Promise<{ reply: Reply; held?: Serve | undefined }> {
    const key = `${cwd}\n${command}`;
    for (const [other, held] of serves) {
      if (held.url !== url) continue;
      const own =
        other === key &&
        held.folder === folderOf(cwd) &&
        held.scripts === scriptsOf(command, cwd);
      if (held.process.exitCode !== null) serves.delete(other);
      else if (own) continue;
      else if (held.holds > 0)
        return {
          reply: {
            ok: false,
            error: `${url} is served from ${held.cwd}, for a run that's using it`,
          },
        };
      else {
        await stopServe(held);
        serves.delete(other);
      }
    }
    let running = serves.get(key);
    if (await answers(url)) {
      if (running) running.ready = true;
      return { reply: { ok: true, started: false }, held: running };
    }
    // Ready once and silent now: dead, whatever its exit code says yet.
    if (running?.ready) {
      await stopServe(running);
      serves.delete(key);
      running = undefined;
    }
    if (!running) {
      running = {
        command,
        cwd,
        url,
        folder: folderOf(cwd),
        scripts: scriptsOf(command, cwd),
        holds: 0,
        ready: false,
        process: Bun.spawn(["sh", "-c", command], {
          cwd,
          stdio: ["ignore", "ignore", "ignore"],
        }),
      };
      serves.set(key, running);
    }
    const deadline = nowMs() + SERVE_TIMEOUT_MS;
    while (!(await answers(url))) {
      if (running.process.exitCode !== null)
        return {
          reply: {
            ok: false,
            error: `${command} exited before serving ${url}`,
          },
        };
      if (nowMs() > deadline)
        return {
          reply: { ok: false, error: `${command} didn't serve ${url}` },
        };
      await Bun.sleep(100);
    }
    running.ready = true;
    return { reply: { ok: true, started: true }, held: running };
  }

  function status(): Reply {
    const heldBrowsers = [...browsers.values()].flat();
    return {
      ok: true,
      version,
      pid: process.pid,
      leases,
      totalLeases,
      totalWaitedMs,
      runLeases: Object.fromEntries(runLeases),
      memoryMb: measureRssMb(),
      heapMb: measureHeapMb(),
      diskFreeMb: freeDiskMb(),
      profilesMb: heldBrowsers.reduce(
        (sum, b) => sum + dirSizeMb(b.running.profile),
        0,
      ),
      browsers: heldBrowsers.map((b) => ({
        profile: b.running.profile,
        leases: b.leases,
      })),
      serves: [...serves.values()].map((s) => ({
        command: s.command,
        cwd: s.cwd,
        url: s.url,
        pid: s.process.pid,
        holds: s.holds,
      })),
      idleMs: leases > 0 ? 0 : Math.round(nowMs() - lastActive),
    };
  }

  function shutdown(): void {
    for (const s of serves.values()) killTree(s.process);
    // Something may have removed the socket, and another daemon taken
    // its path.
    if (inodeOf(socketPath) === socketInode)
      rmSync(socketPath, { force: true });
    // The browsers' watchdogs stop them when this process exits.
    process.exit(0);
  }

  const held = new WeakMap<object, { browser: Browser; run: string }>();
  // The server each connection holds, or null for one the daemon
  // doesn't own, found answering.
  const holdsServe = new WeakMap<object, Serve | null>();
  function release(socket: object): void {
    if (holdsServe.has(socket)) {
      const serving = holdsServe.get(socket);
      if (serving) serving.holds--;
      holdsServe.delete(socket);
      serveHolds--;
      lastActive = nowMs();
    }
    const hold = held.get(socket);
    if (!hold) return;
    held.delete(socket);
    hold.browser.leases--;
    leases--;
    const left = (runLeases.get(hold.run) ?? 1) - 1;
    if (left <= 0) runLeases.delete(hold.run);
    else runLeases.set(hold.run, left);
    lastActive = nowMs();
  }

  if (!(await freeSocket(socketPath))) return;
  // Of two daemons starting at once, the second to listen throws, since
  // the path exists by then.
  Bun.listen<{ buffer: string; closed: boolean }>({
    unix: socketPath,
    socket: {
      open(socket) {
        socket.data = { buffer: "", closed: false };
      },
      async data(socket, chunk) {
        socket.data.buffer += new TextDecoder().decode(chunk);
        const end = socket.data.buffer.indexOf("\n");
        if (end < 0) return;
        const line = socket.data.buffer.slice(0, end);
        socket.data.buffer = socket.data.buffer.slice(end + 1);
        let reply: Reply;
        try {
          const request: unknown = JSON.parse(line);
          const op = isRecord(request) ? text(request, "op") : undefined;
          // Status and stop don't count as use, or asking would keep an
          // idle daemon up.
          if (op === "lease" || op === "serve") lastActive = nowMs();
          if (op === "lease" && isRecord(request)) {
            const args = Array.isArray(request.args)
              ? request.args.map(String)
              : [];
            const run = text(request, "run") ?? "";
            const leased = await lease(args, run);
            reply = leased.reply;
            held.set(socket, { browser: leased.browser, run });
          } else if (op === "serve" && isRecord(request)) {
            const served = await serve(
              text(request, "command") ?? "",
              text(request, "cwd") ?? ".",
              text(request, "url") ?? "",
            );
            reply = served.reply;
            if (reply.ok === true) {
              serveHolds++;
              if (served.held) served.held.holds++;
              holdsServe.set(socket, served.held ?? null);
            }
          } else if (op === "status") reply = status();
          else if (op === "stop") {
            socket.write(`${JSON.stringify({ ok: true })}\n`);
            socket.end();
            shutdown();
            return;
          } else reply = { ok: false, error: `no op ${String(op)}` };
        } catch (error) {
          reply = { ok: false, error: String(error) };
        }
        // A run stopped during the wait closed before there was a hold.
        if (socket.data.closed) release(socket);
        socket.write(`${JSON.stringify(reply)}\n`);
      },
      close(socket) {
        socket.data.closed = true;
        release(socket);
      },
    },
  });
  const socketInode = inodeOf(socketPath);
  for (;;) {
    await Bun.sleep(Math.min(30_000, idleMs));
    if (leases === 0 && serveHolds === 0 && nowMs() - lastActive >= idleMs)
      shutdown();
  }
}
