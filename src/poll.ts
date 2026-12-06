import { nowMs } from "./env.ts";
import { StatiusError } from "./errors.ts";

const BACKOFF_MS: readonly number[] = [0, 20, 50, 100, 100, 250];

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : Bun.inspect(error);
}

// An error keeps the poll going, except a strict-mode violation, which
// waiting can't fix.
export async function poll(
  check: () => Promise<boolean>,
  timeoutMs: number,
  what: string,
): Promise<void> {
  const deadline = nowMs() + timeoutMs;
  let lastError: unknown;
  for (let i = 0; ; i++) {
    try {
      if (await check()) return;
    } catch (error) {
      if (errorText(error).includes("strict mode violation")) throw error;
      lastError = error;
    }
    if (nowMs() >= deadline)
      throw new StatiusError(
        "ST_TIMEOUT",
        `${what}: timed out after ${timeoutMs}ms${lastError === undefined ? "" : `\n${errorText(lastError)}`}`,
      );
    await Bun.sleep(BACKOFF_MS[Math.min(i, BACKOFF_MS.length - 1)] ?? 250);
  }
}
