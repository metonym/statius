// Soft assertion failures of the running test. A file's tests run one
// at a time or, in parallel mode, several at once, so each attempt
// carries its own list in async context and the runner takes it after
// each; failures outside an attempt fall back to one shared list.

import { AsyncLocalStorage } from "node:async_hooks";

const PENDING: Error[] = [];
const LOCAL = new AsyncLocalStorage<Error[]>();

export function addSoftError(error: Error): void {
  const local = LOCAL.getStore();
  if (local) local.push(error);
  else PENDING.push(error);
}

export function takeSoftErrors(): Error[] {
  const local = LOCAL.getStore();
  return local ? local.splice(0) : PENDING.splice(0);
}

// Each attempt runs inside its own list, because parallel tests'
// soft failures must not cross into each other's counts.
export function withSoftErrors<T>(run: () => Promise<T>): Promise<T> {
  return LOCAL.run([], run);
}
