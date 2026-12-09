// The client side of the browser daemon (daemon.ts). Every call gives
// up in a few seconds and returns null, so a run without a daemon
// launches its own browser, as it would without --daemon.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { daemonSocket } from "./daemon.ts";
import { nowMs, processEnv } from "./env.ts";
import { isRecord } from "./json.ts";

const CONNECT_TIMEOUT_MS = 1000;
const START_TIMEOUT_MS = 5000;

type Reply = Readonly<Record<string, unknown>>;

// The version names the daemon's socket, so two versions never share one.
export function statiusVersion(): string {
  const pkg: unknown = JSON.parse(
    readFileSync(join(import.meta.dir, "../package.json"), "utf8"),
  );
  return isRecord(pkg) && typeof pkg.version === "string"
    ? pkg.version
    : "0.0.0";
}

interface Open {
  readonly reply: Reply;
  close(): void;
}

// The connection stays open for the caller to close, since a lease
// lasts as long as it.
async function open(request: Reply, timeoutMs: number): Promise<Open | null> {
  const path = daemonSocket(statiusVersion());
  if (!existsSync(path)) return null;
  const answered = Promise.withResolvers<Reply | null>();
  let buffer = "";
  let socket: Awaited<ReturnType<typeof Bun.connect>>;
  try {
    socket = await Bun.connect({
      unix: path,
      socket: {
        data(_socket, chunk) {
          buffer += new TextDecoder().decode(chunk);
          const end = buffer.indexOf("\n");
          if (end < 0) return;
          const reply: unknown = JSON.parse(buffer.slice(0, end));
          answered.resolve(isRecord(reply) ? reply : null);
        },
        close() {
          answered.resolve(null);
        },
        error() {
          answered.resolve(null);
        },
      },
    });
  } catch {
    return null;
  }
  socket.write(`${JSON.stringify(request)}\n`);
  // A timer, cleared on the reply: a pending sleep would hold the
  // process open for the whole timeout after its work is done.
  const timer = setTimeout(() => answered.resolve(null), timeoutMs);
  const reply = await answered.promise;
  clearTimeout(timer);
  if (!reply) {
    socket.end();
    return null;
  }
  return { reply, close: () => socket.end() };
}

// null when no daemon answers in time, so the caller goes on without it.
export async function askDaemon(
  request: Reply,
  timeoutMs: number = CONNECT_TIMEOUT_MS,
): Promise<Reply | null> {
  const opened = await open(request, timeoutMs);
  opened?.close();
  return opened?.reply ?? null;
}

interface Lease {
  readonly url: string;
  readonly profile: string;
  release(): void;
}

export async function leaseChromium(
  args: readonly string[],
): Promise<Lease | null> {
  // 20 s, since the load gate may hold a run's first lease for 15 s.
  const opened = await open(
    { op: "lease", args, run: processEnv().STATIUS_RUN ?? "" },
    20_000,
  );
  if (!opened) return null;
  const { reply } = opened;
  if (
    reply.ok !== true ||
    typeof reply.url !== "string" ||
    typeof reply.profile !== "string"
  ) {
    opened.close();
    return null;
  }
  return {
    url: reply.url,
    profile: reply.profile,
    release: () => opened.close(),
  };
}

type Hold = { release(): void } | { error: string };

// Held until `release`, so the daemon keeps the server and itself up
// while a run uses it; the daemon's reason when it couldn't serve; null
// when no daemon answered in time.
export async function holdServe(
  command: string,
  cwd: string,
  url: string,
  timeoutMs: number,
): Promise<Hold | null> {
  const opened = await open({ op: "serve", command, cwd, url }, timeoutMs);
  if (!opened) return null;
  if (opened.reply.ok !== true) {
    opened.close();
    const { error } = opened.reply;
    return { error: typeof error === "string" ? error : "it didn't say why" };
  }
  return { release: () => opened.close() };
}

// false when it doesn't come up, and the run goes on without it.
export async function ensureDaemon(cli: string): Promise<boolean> {
  if (await askDaemon({ op: "status" })) return true;
  // A socket nothing answers on is left from a daemon that died.
  rmSync(daemonSocket(statiusVersion()), { force: true });
  Bun.spawnSync(
    [
      "/bin/sh",
      "-c",
      'nohup "$@" > /dev/null 2>&1 &',
      "/bin/sh",
      process.execPath,
      cli,
      "daemon",
      "run",
    ],
    { stdio: ["ignore", "ignore", "ignore"] },
  );
  const deadline = nowMs() + START_TIMEOUT_MS;
  while (nowMs() < deadline) {
    if (await askDaemon({ op: "status" })) return true;
    await Bun.sleep(50);
  }
  return false;
}
