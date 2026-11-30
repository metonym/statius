// Soft assertion failures of the running test. bun test runs a file's
// tests one at a time, so one list serves; the runner takes it after each.

const PENDING: Error[] = [];

export function addSoftError(error: Error): void {
  PENDING.push(error);
}

export function takeSoftErrors(): Error[] {
  return PENDING.splice(0);
}
