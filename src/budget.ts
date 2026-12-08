// Memory and disk budgets: the run's measured RSS against a cap,
// free disk, directory size, and the table a report prints. RSS comes
// from `process.memoryUsage`, measured in this process, never guessed.
// Free disk comes from the filesystem, so a report names both budgets.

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
