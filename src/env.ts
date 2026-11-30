// The one module that reads the environment and the platform
// (code.md, Determinism), so a test can set what they return.

export function processEnv(): Readonly<Record<string, string | undefined>> {
  // eslint-disable-next-line no-restricted-properties -- the one env reader
  return process.env;
}

export function homeDirectory(): string {
  return processEnv().HOME ?? processEnv().USERPROFILE ?? "/tmp";
}

/** The platform key the browser builds are published under. */
export type HostPlatform =
  "mac-arm64" | "mac-x64" | "linux-x64" | "linux-arm64";

export function hostPlatform(): HostPlatform | null {
  const arm = process.arch === "arm64";
  if (process.platform === "darwin") return arm ? "mac-arm64" : "mac-x64";
  if (process.platform === "linux") return arm ? "linux-arm64" : "linux-x64";
  return null;
}

export function nowMs(): number {
  // eslint-disable-next-line no-restricted-properties -- the one clock reader
  return Date.now();
}
