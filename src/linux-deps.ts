// The apt packages WebKit's Linux build loads, per distribution, as
// Playwright's install-deps lists them for the same builds.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { processEnv } from "./env.ts";

export const WEBKIT_APT_PACKAGES: Readonly<Record<string, readonly string[]>> =
  {
    "ubuntu-24.04": [
      "gstreamer1.0-libav",
      "gstreamer1.0-plugins-bad",
      "gstreamer1.0-plugins-base",
      "gstreamer1.0-plugins-good",
      "libatomic1",
      "libatk-bridge2.0-0t64",
      "libatk1.0-0t64",
      "libavif16",
      "libcairo-gobject2",
      "libcairo2",
      "libdbus-1-3",
      "libdrm2",
      "libenchant-2-2",
      "libepoxy0",
      "libevent-2.1-7t64",
      "libflite1",
      "libfontconfig1",
      "libfreetype6",
      "libgbm1",
      "libgdk-pixbuf-2.0-0",
      "libgles2",
      "libglib2.0-0t64",
      "libgstreamer-gl1.0-0",
      "libgstreamer-plugins-bad1.0-0",
      "libgstreamer-plugins-base1.0-0",
      "libgstreamer1.0-0",
      "libgtk-4-1",
      "libharfbuzz-icu0",
      "libharfbuzz0b",
      "libhyphen0",
      "libicu74",
      "libjpeg-turbo8",
      "liblcms2-2",
      "libmanette-0.2-0",
      "libopus0",
      "libpango-1.0-0",
      "libpangocairo-1.0-0",
      "libpng16-16t64",
      "libsecret-1-0",
      "libvpx9",
      "libwayland-client0",
      "libwayland-egl1",
      "libwayland-server0",
      "libwebp7",
      "libwebpdemux2",
      "libwoff1",
      "libx11-6",
      "libx264-164",
      "libxkbcommon0",
      "libxml2",
      "libxslt1.1",
    ],
    "ubuntu-22.04": [
      "gstreamer1.0-libav",
      "gstreamer1.0-plugins-bad",
      "gstreamer1.0-plugins-base",
      "gstreamer1.0-plugins-good",
      "libatomic1",
      "libatk-bridge2.0-0",
      "libatk1.0-0",
      "libavif13",
      "libcairo2",
      "libdbus-1-3",
      "libdrm2",
      "libegl1",
      "libenchant-2-2",
      "libepoxy0",
      "libevdev2",
      "libevent-2.1-7",
      "libffi7",
      "libfontconfig1",
      "libfreetype6",
      "libgbm1",
      "libgdk-pixbuf-2.0-0",
      "libgles2",
      "libglib2.0-0",
      "libglx0",
      "libgstreamer-gl1.0-0",
      "libgstreamer-plugins-base1.0-0",
      "libgstreamer1.0-0",
      "libgtk-4-1",
      "libgudev-1.0-0",
      "libharfbuzz-icu0",
      "libharfbuzz0b",
      "libhyphen0",
      "libicu70",
      "libjpeg-turbo8",
      "liblcms2-2",
      "libmanette-0.2-0",
      "libnotify4",
      "libopengl0",
      "libopenjp2-7",
      "libopus0",
      "libpango-1.0-0",
      "libpng16-16",
      "libproxy1v5",
      "libsecret-1-0",
      "libsoup-3.0-0",
      "libwayland-client0",
      "libwayland-egl1",
      "libwayland-server0",
      "libwebpdemux2",
      "libwoff1",
      "libx11-6",
      "libx264-163",
      "libxcomposite1",
      "libxdamage1",
      "libxkbcommon0",
      "libxml2",
      "libxslt1.1",
    ],
    "ubuntu-26.04": [
      "gstreamer1.0-libav",
      "gstreamer1.0-plugins-bad",
      "gstreamer1.0-plugins-base",
      "gstreamer1.0-plugins-good",
      "libatk-bridge2.0-0t64",
      "libatk1.0-0t64",
      "libatomic1",
      "libavif16",
      "libcairo-gobject2",
      "libcairo2",
      "libdbus-1-3",
      "libdrm2",
      "libenchant-2-2",
      "libepoxy0",
      "libevent-2.1-7t64",
      "libflite1",
      "libfontconfig1",
      "libfreetype6",
      "libgbm1",
      "libgdk-pixbuf-2.0-0",
      "libgles2",
      "libglib2.0-0t64",
      "libgstreamer-gl1.0-0",
      "libgstreamer-plugins-bad1.0-0",
      "libgstreamer-plugins-base1.0-0",
      "libgstreamer1.0-0",
      "libgtk-4-1",
      "libharfbuzz-icu0",
      "libharfbuzz0b",
      "libhyphen0",
      "libicu78",
      "libjpeg-turbo8",
      "liblcms2-2",
      "libmanette-0.2-0",
      "libopus0",
      "libpango-1.0-0",
      "libpangocairo-1.0-0",
      "libpng16-16t64",
      "libsecret-1-0",
      "libvpx12",
      "libwayland-client0",
      "libwayland-egl1",
      "libwayland-server0",
      "libwebp7",
      "libwebpdemux2",
      "libwoff1",
      "libx11-6",
      "libx264-165",
      "libxkbcommon0",
      "libxml2-16",
      "libxslt1.1",
    ],
    "debian-12": [
      "gstreamer1.0-libav",
      "gstreamer1.0-plugins-bad",
      "gstreamer1.0-plugins-base",
      "gstreamer1.0-plugins-good",
      "libatk-bridge2.0-0",
      "libatk1.0-0",
      "libatomic1",
      "libavif15",
      "libcairo2",
      "libdbus-1-3",
      "libdrm2",
      "libegl1",
      "libenchant-2-2",
      "libepoxy0",
      "libevdev2",
      "libevent-2.1-7",
      "libfontconfig1",
      "libfreetype6",
      "libgbm1",
      "libgdk-pixbuf-2.0-0",
      "libgles2",
      "libglib2.0-0",
      "libglx0",
      "libgstreamer-gl1.0-0",
      "libgstreamer-plugins-base1.0-0",
      "libgstreamer1.0-0",
      "libgtk-4-1",
      "libgudev-1.0-0",
      "libharfbuzz-icu0",
      "libharfbuzz0b",
      "libhyphen0",
      "libicu72",
      "libjpeg62-turbo",
      "liblcms2-2",
      "libmanette-0.2-0",
      "libnotify4",
      "libopengl0",
      "libopenjp2-7",
      "libopus0",
      "libpango-1.0-0",
      "libpng16-16",
      "libproxy1v5",
      "libsecret-1-0",
      "libsoup-3.0-0",
      "libwayland-client0",
      "libwayland-egl1",
      "libwayland-server0",
      "libwebp7",
      "libwebpdemux2",
      "libwoff1",
      "libx11-6",
      "libxcomposite1",
      "libxdamage1",
      "libxkbcommon0",
      "libxml2",
      "libxslt1.1",
    ],
    "debian-13": [
      "gstreamer1.0-libav",
      "gstreamer1.0-plugins-bad",
      "gstreamer1.0-plugins-base",
      "gstreamer1.0-plugins-good",
      "libatk-bridge2.0-0t64",
      "libatk1.0-0t64",
      "libatomic1",
      "libavif16",
      "libcairo2",
      "libdbus-1-3",
      "libdrm2",
      "libegl1",
      "libenchant-2-2",
      "libepoxy0",
      "libevdev2",
      "libevent-2.1-7t64",
      "libfontconfig1",
      "libfreetype6",
      "libgbm1",
      "libgdk-pixbuf-2.0-0",
      "libgles2",
      "libglib2.0-0t64",
      "libglx0",
      "libgstreamer-gl1.0-0",
      "libgstreamer-plugins-base1.0-0",
      "libgstreamer1.0-0",
      "libgtk-4-1",
      "libgudev-1.0-0",
      "libharfbuzz-icu0",
      "libharfbuzz0b",
      "libhyphen0",
      "libicu76",
      "libjpeg62-turbo",
      "liblcms2-2",
      "libmanette-0.2-0",
      "libnotify4",
      "libopengl0",
      "libopenjp2-7",
      "libopus0",
      "libpango-1.0-0",
      "libpng16-16t64",
      "libproxy1v5",
      "libsecret-1-0",
      "libsoup-3.0-0",
      "libwayland-client0",
      "libwayland-egl1",
      "libwayland-server0",
      "libwebp7",
      "libwebpdemux2",
      "libwoff1",
      "libx11-6",
      "libxcomposite1",
      "libxdamage1",
      "libxkbcommon0",
      "libxml2",
      "libxslt1.1",
    ],
  };

// The runner image a cache was made on, since the files kept replace that
// image's own. GitHub's runners name theirs; elsewhere the packages dpkg
// lists stand in for it.
export function systemImage(): string {
  const version = processEnv().ImageVersion;
  if (version) return version.replaceAll(/[^\w.-]/g, "_");
  const status = "/var/lib/dpkg/status";
  if (!existsSync(status)) return "unknown";
  return new Bun.CryptoHasher("sha256")
    .update(readFileSync(status))
    .digest("hex")
    .slice(0, 8);
}

/** Runs a command, and says whether it exited 0. */
type Run = (command: readonly string[]) => boolean;

interface AptInstall {
  readonly packages: readonly string[];
  /** `uid:gid` to run apt through sudo from, or null when root. */
  readonly user: string | null;
  /** The browsers folder, which a CI cache restores and saves. */
  readonly folder: string;
  /** The archive's name in it, which changes when its contents would. */
  readonly archive: string;
  readonly run: Run;
  /** Where `usr` and `etc` are. */
  readonly root?: string;
}

// The files changed since `$2`, in an archive given to the user, since a
// CI cache step can't read root's. Libraries alone aren't enough: WebKit
// hangs without the plugins and data files install scripts set up.
// apt never writes to usr/local, and the account files hold the machine's
// own users and password hashes, which must not reach a cache. tar exits
// 1 when a file changed as it was read, as another step's may.
const SAVE = `cd "$1" && find usr etc -path usr/local -prune -o -path 'etc/passwd*' -o -path 'etc/shadow*' -o -path 'etc/group*' -o -path 'etc/gshadow*' -o -path 'etc/subuid*' -o -path 'etc/subgid*' -o ! -type d -cnewer "$2" -print0 > "$3.list" && { tar -cf "$3.partial" --null -T "$3.list"; [ $? -le 1 ]; } && rm "$3.list" && chown "$4" "$3.partial" && mv "$3.partial" "$3"`;

// Installs WebKit's apt packages, then keeps every file apt wrote beside
// the browsers, so a run whose CI cache restored them unpacks them and
// needs neither apt nor its mirror, whose speed varied from seconds
// to minutes.
export function installAptPackages(install: AptInstall): boolean {
  const { packages, user, run, root = "/" } = install;
  const sudo = user === null ? [] : ["sudo"];
  // SAVE changes directory, so a relative STATIUS_BROWSERS would miss.
  const folder = resolve(install.folder);
  // Before the first sudo, which would make the folder root's.
  mkdirSync(folder, { recursive: true });
  const archive = join(folder, install.archive);
  if (existsSync(archive)) {
    process.stdout.write("webkit: unpacking the cached apt files\n");
    // ldconfig, since the archive's list of libraries lacks any that
    // another step of this job installed.
    if (
      run([...sudo, "tar", "-xf", archive, "-C", root]) &&
      run([...sudo, "ldconfig"])
    )
      return true;
  }
  // apt's default waits on a stalled connection with no end; a CI
  // mirror connection that stalls is dropped and retried instead.
  const network = [
    "-o",
    "Acquire::http::Timeout=30",
    "-o",
    "Acquire::https::Timeout=30",
    "-o",
    "Acquire::Retries=3",
  ];
  const temp = mkdtempSync(join(tmpdir(), "statius-apt-"));
  const before = join(temp, "before");
  writeFileSync(before, "");
  try {
    // The index first, as Playwright's install-deps does: a runner
    // image's can name package versions the mirror has dropped.
    if (
      !run([...sudo, "apt-get", ...network, "update"]) ||
      !run([
        ...sudo,
        "apt-get",
        "install",
        "-y",
        "--no-install-recommends",
        ...network,
        ...packages,
      ])
    )
      return false;
    // An older image's archive, or an older statius's packages, would
    // only grow the cache.
    const stale = readdirSync(folder)
      .filter((name) => name === "apt" || /^apt-.*\.tar/.test(name))
      .map((name) => join(folder, name));
    const owner = user ?? "0:0";
    if (
      !(stale.length === 0 || run([...sudo, "rm", "-rf", ...stale])) ||
      !run([...sudo, "sh", "-c", SAVE, "sh", root, before, archive, owner])
    )
      process.stderr.write(
        "statius: couldn't keep the apt files; the next install runs apt again\n",
      );
    return true;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
