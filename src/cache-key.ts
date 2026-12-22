// A CI cache of the browsers folder keyed on statius's version misses on
// every release, though the builds rarely change. This key names what an
// install puts in the folder instead: the builds, the platform and OS
// they're for, and the apt packages whose files `--with-deps` keeps
// beside them, with the runner image those files belong to.

interface CacheContents {
  /** The build folders, as `browsers.ts` names them. */
  readonly builds: readonly string[];
  readonly platform: string;
  /** The OS a build is chosen for (WebKit's), or null. */
  readonly os: string | null;
  /** The apt packages kept with the build, or null without them. */
  readonly apt: readonly string[] | null;
  /** The runner image, for a key with apt packages. */
  readonly image?: string;
}

export function cacheKey(contents: CacheContents): string {
  const parts = [...contents.builds, contents.platform];
  if (contents.os !== null) parts.push(contents.os);
  if (contents.apt !== null) {
    const list = [...new Set(contents.apt)].sort().join("\n");
    const hash = new Bun.CryptoHasher("sha256").update(list).digest("hex");
    parts.push("deps", hash.slice(0, 8));
    if (contents.image !== undefined) parts.push(contents.image);
  }
  return parts.join("-");
}
