// The browser builds statius drives, pinned: Chrome for Testing's
// headless shell, and Playwright's WebKit build, whose inspector
// protocol is unversioned and changes with its revision.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  homeDirectory,
  type HostPlatform,
  hostPlatform,
  processEnv,
} from "./env.ts";
import { StatiusError } from "./errors.ts";

export type BrowserName = "chromium" | "webkit";

/** The Chrome for Testing headless shell version statius installs. */
export const CHROMIUM_VERSION = "156.0.8078.4";
/** The Playwright WebKit build revision statius installs. */
export const WEBKIT_REVISION = "2370";
// compat: Playwright reports that build as this Safari.
export const WEBKIT_VERSION = "27.2";
// compat: Playwright builds WebKit for macOS 14 from an older revision.
const WEBKIT_REVISION_MAC14 = "2251";

const CDN = "https://cdn.playwright.dev";

interface BrowserBuild {
  readonly name: BrowserName;
  /** The folder under the cache this build unpacks into. */
  readonly folder: string;
  readonly url: string;
  /** The executable, relative to `folder`. */
  readonly executable: readonly string[];
}

const SHELL_DIR: Record<HostPlatform, string> = {
  "mac-arm64": "chrome-headless-shell-mac-arm64",
  "mac-x64": "chrome-headless-shell-mac-x64",
  "linux-x64": "chrome-headless-shell-linux64",
  "linux-arm64": "chrome-headless-shell-linux-arm64",
};

const CFT_PLATFORM: Record<HostPlatform, string> = {
  "mac-arm64": "mac-arm64",
  "mac-x64": "mac-x64",
  "linux-x64": "linux64",
  "linux-arm64": "linux-arm64",
};

function chromiumBuild(platform: HostPlatform): BrowserBuild {
  const dir = SHELL_DIR[platform];
  return {
    name: "chromium",
    folder: `chromium-headless-shell-${CHROMIUM_VERSION}`,
    url: `${CDN}/builds/cft/${CHROMIUM_VERSION}/${CFT_PLATFORM[platform]}/${dir}.zip`,
    executable: [dir, "chrome-headless-shell"],
  };
}

// compat: Playwright publishes a WebKit build per OS release, under
// names such as `mac-26` and `ubuntu-24.04`, so the host's release picks
// the download.
export function webkitOs(platform: HostPlatform): string {
  if (platform.startsWith("mac")) {
    const plist = "/System/Library/CoreServices/SystemVersion.plist";
    const text = existsSync(plist) ? readFileSync(plist, "utf8") : "";
    const major = Number(
      /<key>ProductVersion<\/key>\s*<string>(\d+)/.exec(text)?.[1] ?? 26,
    );
    if (major >= 26) return "mac-26";
    return major >= 15 ? "mac-15" : "mac-14";
  }
  return linuxWebkitOs(
    existsSync("/etc/os-release")
      ? readFileSync("/etc/os-release", "utf8")
      : "",
  );
}

// The Linux WebKit build for an /etc/os-release: Debian 12 or 13,
// Ubuntu 22.04 or 26.04, else Ubuntu 24.04's. Each needs an apt list in
// linux-deps.ts, which a test checks.
export function linuxWebkitOs(osRelease: string): string {
  const id = /^ID=(\w+)/m.exec(osRelease)?.[1];
  const version = /^VERSION_ID="?([\d.]+)/m.exec(osRelease)?.[1];
  if (id === "debian" && (version === "12" || version === "13"))
    return `debian-${version}`;
  if (id === "ubuntu" && (version === "22.04" || version === "26.04"))
    return `ubuntu-${version}`;
  return "ubuntu-24.04";
}

function webkitBuild(platform: HostPlatform): BrowserBuild {
  const os = webkitOs(platform);
  const arm = platform.endsWith("arm64") ? "-arm64" : "";
  const revision = os === "mac-14" ? WEBKIT_REVISION_MAC14 : WEBKIT_REVISION;
  return {
    name: "webkit",
    folder: `webkit-${revision}`,
    url: `${CDN}/builds/webkit/${revision}/webkit-${os}${arm}.zip`,
    executable: ["pw_run.sh"],
  };
}

export function browserBuild(name: BrowserName): BrowserBuild {
  const platform = hostPlatform();
  if (!platform)
    throw new StatiusError(
      "ST_UNSUPPORTED_PLATFORM",
      `statius runs on macOS and Linux, not ${process.platform}`,
    );
  return name === "chromium" ? chromiumBuild(platform) : webkitBuild(platform);
}

/** Where builds unpack: `STATIUS_BROWSERS`, else the user's cache. */
export function browsersDirectory(): string {
  const env = processEnv();
  if (env.STATIUS_BROWSERS) return env.STATIUS_BROWSERS;
  const base =
    env.XDG_CACHE_HOME ??
    (process.platform === "darwin"
      ? join(homeDirectory(), "Library/Caches")
      : join(homeDirectory(), ".cache"));
  return join(base, "statius");
}

/** The build's executable, when it is installed. */
export function installedExecutable(name: BrowserName): string | null {
  const build = browserBuild(name);
  const path = join(browsersDirectory(), build.folder, ...build.executable);
  return existsSync(path) ? path : null;
}
