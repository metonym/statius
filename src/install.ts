// Downloads a pinned browser build into the cache and unpacks it, once:
// a finished install leaves a marker file, and an interrupted one leaves
// only a temporary folder the next install removes.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  browserBuild,
  type BrowserName,
  browsersDirectory,
} from "./browsers.ts";
import { StatiusError } from "./errors.ts";

const MARKER = "INSTALLATION_COMPLETE";

export interface InstallResult {
  readonly browser: BrowserName;
  readonly path: string;
  /** False when the build was already there. */
  readonly downloaded: boolean;
}

// An install that was killed can't remove its folder, which is named by
// its pid, so the next one does; one still running keeps its own.
function removeAbandoned(root: string, prefix: string): void {
  for (const name of readdirSync(root)) {
    const pid = name.startsWith(prefix) ? Number(name.slice(prefix.length)) : 0;
    if (!pid) continue;
    try {
      process.kill(pid, 0);
    } catch {
      rmSync(join(root, name), { recursive: true, force: true });
    }
  }
}

async function download(url: string, archive: string): Promise<void> {
  const response = await fetch(url);
  if (!response.ok)
    throw new StatiusError(
      "ST_INSTALL_FAILED",
      `download ${url}: HTTP ${response.status}`,
    );
  const expected = Number(response.headers.get("content-length") ?? 0);
  const bytes = await Bun.write(archive, response);
  if (expected && bytes !== expected)
    throw new StatiusError(
      "ST_INSTALL_FAILED",
      `download ${url}: ${bytes} of ${expected} bytes`,
    );
}

/** Installs `name` unless it is already installed, and returns where. */
export async function installBrowser(
  name: BrowserName,
): Promise<InstallResult> {
  const build = browserBuild(name);
  const root = browsersDirectory();
  const target = join(root, build.folder);
  if (existsSync(join(target, MARKER)))
    return { browser: name, path: target, downloaded: false };

  mkdirSync(root, { recursive: true });
  removeAbandoned(root, `${build.folder}.partial-`);
  const archive = join(tmpdir(), `statius-${build.folder}-${process.pid}.zip`);
  // Unpack beside the target, then rename it into place, so a target
  // folder is either complete or absent.
  const staging = `${target}.partial-${process.pid}`;
  try {
    await download(build.url, archive);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const unzip = Bun.spawnSync(["unzip", "-q", "-o", archive, "-d", staging], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    if (unzip.exitCode !== 0) {
      rmSync(staging, { recursive: true, force: true });
      throw new StatiusError(
        "ST_INSTALL_FAILED",
        `unzip ${build.url}: ${unzip.stderr.toString().trim()}`,
      );
    }
  } finally {
    rmSync(archive, { force: true });
  }
  writeFileSync(join(staging, MARKER), "");
  rmSync(target, { recursive: true, force: true });
  renameSync(staging, target);
  return { browser: name, path: target, downloaded: true };
}
