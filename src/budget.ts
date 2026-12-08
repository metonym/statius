// Memory and disk budgets: the run's measured RSS against a cap,
// free disk, directory size, and the table a report prints. The test
// process's RSS comes from `process.memoryUsage`; its browser's from
// `ps`, summed over the browser's process tree; both are measured,
// never guessed. Free disk comes from the filesystem.

import { readdirSync, statfsSync, statSync } from "node:fs";

const BYTES_PER_MB = 1024 * 1024;

/** The environment variable `statius test --mem-mb` sets. */
export const MEM_BUDGET_ENV = "STATIUS_MEM_MB";

function megabytes(bytes: number): number {
  return Math.round((bytes / BYTES_PER_MB) * 100) / 100;
}

/** This process's resident set, in megabytes, measured just now. */
export function measureRssMb(): number {
  return megabytes(process.memoryUsage().rss);
}

/** This process's heap in use, in megabytes, measured just now. */
export function measureHeapMb(): number {
  return megabytes(process.memoryUsage().heapUsed);
}

/**
 * Free disk in megabytes at `path` (the root by default), or null
 * when the filesystem reports none, as on an unknown platform.
 */
export function freeDiskMb(path: string = "/"): number | null {
  try {
    const stats = statfsSync(path);
    return megabytes(stats.bavail * stats.frsize);
  } catch {
    return null;
  }
}

/**
 * Directory size in megabytes, walking its files. Entries that
 * vanish mid walk count as zero, so a churning profile never throws.
 */
export function dirSizeMb(dir: string): number {
  let bytes = 0;
  const walk = (at: string): void => {
    let names: readonly string[];
    try {
      names = readdirSync(at);
    } catch {
      return;
    }
    for (const name of names) {
      const full = `${at}/${name}`;
      let size: number;
      try {
        const info = statSync(full);
        if (info.isDirectory()) {
          walk(full);
          continue;
        }
        size = info.size;
      } catch {
        continue;
      }
      bytes += size;
    }
  };
  walk(dir);
  return megabytes(bytes);
}

/**
 * Parses a `--mem-mb` or `STATIUS_MEM_MB` value: megabytes more than
 * zero, or null when unset or invalid. The caller rejects a given-but
 * null value as a usage error; unset is not an error.
 */
export function parseMemMb(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const mb = Number(raw);
  if (!Number.isFinite(mb) || mb <= 0) return null;
  return mb;
}

/**
 * A browser's resident set: its process tree's summed RSS in
 * megabytes, or null with the reason it couldn't be measured.
 * Never 0 for unknown: a missing number says why it's missing.
 */
export type BrowserMemory =
  | { readonly mb: number; readonly reason: null }
  | { readonly mb: null; readonly reason: string };

interface ProcessRow {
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

// Sums the RSS of `roots` and every descendant, each process once,
// since Chrome names its children as roots too. Null with the reason
// when no root is in the table.
export function processTreeMemory(
  rows: readonly ProcessRow[],
  roots: readonly number[],
): BrowserMemory {
  const children = new Map<number, ProcessRow[]>();
  const byPid = new Map<number, ProcessRow>();
  for (const row of rows) {
    byPid.set(row.pid, row);
    const siblings = children.get(row.ppid);
    if (siblings) siblings.push(row);
    else children.set(row.ppid, [row]);
  }
  const seen = new Set<number>();
  const pending = roots.filter((pid) => byPid.has(pid));
  if (pending.length === 0)
    return {
      mb: null,
      reason: `no browser process running (pids ${roots.join(", ")})`,
    };
  let kb = 0;
  for (let pid = pending.pop(); pid !== undefined; pid = pending.pop()) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    kb += byPid.get(pid)?.rssKb ?? 0;
    for (const child of children.get(pid) ?? []) pending.push(child.pid);
  }
  return { mb: megabytes(kb * 1024), reason: null };
}

// The RSS of `roots` and their descendants, read from `ps` just now,
// since RSS is the one memory number every platform's `ps` prints.
// Null with the reason when there are no roots or `ps` fails.
export function measureProcessTreeMb(roots: readonly number[]): BrowserMemory {
  if (roots.length === 0) return { mb: null, reason: "no browser pid" };
  let output: string;
  try {
    const ps = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,rss="], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (!ps.success)
      return { mb: null, reason: `ps exited with ${ps.exitCode}` };
    output = ps.stdout.toString();
  } catch (error) {
    return { mb: null, reason: `ps failed: ${String(error)}` };
  }
  return processTreeMemory(parseProcessTable(output), roots);
}

/** What a memory budget check found. */
export interface MemBudgetReport {
  readonly measuredMb: number;
  readonly budgetMb: number;
  readonly pass: boolean;
}

/** Holds a measured RSS to a budget: pass when at or under it. */
export function checkMemBudget(
  measuredMb: number,
  budgetMb: number,
): MemBudgetReport {
  return { measuredMb, budgetMb, pass: measuredMb <= budgetMb };
}

/** What `--mem-mb` found: the test process and its browser, summed. */
export interface RunMemReport extends MemBudgetReport {
  readonly testMb: number;
  readonly browserMb: number | null;
  /** Why `browserMb` is null; null when it was measured. */
  readonly browserReason: string | null;
}

/**
 * Holds the test process's RSS plus its browser's to a budget. A
 * browser that couldn't be measured adds nothing and says why.
 */
export function checkRunMemBudget(
  testMb: number,
  browser: BrowserMemory,
  budgetMb: number,
): RunMemReport {
  const measuredMb = megabytes((testMb + (browser.mb ?? 0)) * BYTES_PER_MB);
  return {
    ...checkMemBudget(measuredMb, budgetMb),
    testMb,
    browserMb: browser.mb,
    browserReason: browser.reason,
  };
}

// The line `--mem-mb` prints: `MEM_MB=<total> TEST_MB=<x>
// BROWSER_MB=<y> BUDGET_MB=<b> PASS`. `MEM_MB=` stays first so a
// parser of the old line still reads the total; `BROWSER_MB=null`
// puts the reason last.
export function formatRunMemReport(report: RunMemReport): string {
  const line = `MEM_MB=${report.measuredMb} TEST_MB=${report.testMb} BROWSER_MB=${report.browserMb ?? "null"} BUDGET_MB=${report.budgetMb} ${report.pass ? "PASS" : "FAIL"}`;
  return report.browserReason === null
    ? line
    : `${line} (browser: ${report.browserReason})`;
}

/** One row of the RSS table a report prints. */
export interface BudgetTableEntry {
  readonly label: string;
  readonly rssMb: number;
  readonly heapMb?: number;
  readonly diskFreeMb?: number | null;
  readonly rows?: number;
  readonly wallMs?: number;
  readonly rowsPerMin?: number;
}

function numberOrDash(value: number | undefined | null): string {
  return value === undefined || value === null ? "-" : String(value);
}

/**
 * A markdown table of measured budgets, one row per entry, with `-`
 * where an entry has no number. Numbers are printed as measured,
 * rounded to two decimals by the measurers, never invented here.
 */
export function formatBudgetTable(
  entries: readonly BudgetTableEntry[],
): string {
  const lines = [
    "| Run | RSS MiB | Heap MiB | Free disk MiB | Rows | Wall ms | Rows/min |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const entry of entries) {
    lines.push(
      `| ${entry.label} | ${numberOrDash(entry.rssMb)} | ${numberOrDash(entry.heapMb)} | ${numberOrDash(entry.diskFreeMb)} | ${numberOrDash(entry.rows)} | ${numberOrDash(entry.wallMs)} | ${numberOrDash(entry.rowsPerMin)} |`,
    );
  }
  return lines.join("\n");
}
