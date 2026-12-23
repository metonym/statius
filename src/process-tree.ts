// A process and everything it started, from `ps`.

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly rssKb: number;
}

// Reads `ps -A -o pid=,ppid=,rss=` output, RSS in kilobytes. A line
// that isn't three numbers is skipped, so a stray line never throws.
export function parseProcessTable(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const [pid, ppid, rss] = line.trim().split(/\s+/).map(Number);
    if (pid === undefined || ppid === undefined || rss === undefined) continue;
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    if (!Number.isFinite(rss)) continue;
    rows.push({ pid, ppid, rssKb: rss });
  }
  return rows;
}

export function readProcessTable(): ProcessRow[] {
  const ps = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,rss="], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (!ps.success) throw new Error(`ps exited with ${ps.exitCode}`);
  return parseProcessTable(ps.stdout.toString());
}

// The running ones of `roots` and every descendant, each once, since
// Chrome names its children as roots too.
export function findProcessTree(
  rows: readonly ProcessRow[],
  roots: readonly number[],
): ProcessRow[] {
  const children = Map.groupBy(rows, (row) => row.ppid);
  const pending = rows.filter((row) => roots.includes(row.pid));
  const tree = new Map<number, ProcessRow>();
  for (let row = pending.pop(); row; row = pending.pop()) {
    if (tree.has(row.pid)) continue;
    tree.set(row.pid, row);
    pending.push(...(children.get(row.pid) ?? []));
  }
  return [...tree.values()];
}

// A shell running `build && serve` doesn't pass a signal on, so its
// server would outlive it.
export function killTree(root: Bun.Subprocess): void {
  let pids: number[] = [];
  try {
    pids = findProcessTree(readProcessTable(), [root.pid]).map((r) => r.pid);
  } catch {
    // Without `ps`, the root alone.
  }
  root.kill();
  for (const pid of pids) {
    if (pid === root.pid) continue;
    try {
      process.kill(pid);
    } catch {
      // It exited with its parent.
    }
  }
}
