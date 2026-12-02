// Calls reach the browser in the order the test made them, as
// Playwright's do. A call that has to look something up before it can
// send (a fresh document's globalThis) holds back the calls made after
// it until it has sent; replies still come back in any order.

/** Sends in call order: `prepare` runs once earlier sends have gone. */
type Sequencer = <P, R>(
  prepare: () => P | Promise<P>,
  write: (prepared: P) => Promise<R>,
) => Promise<R>;

export function createSequencer(): Sequencer {
  let sent: Promise<void> = Promise.resolve();
  return (prepare, write) => {
    const previous = sent;
    let release = (): void => undefined;
    sent = new Promise((resolve) => {
      release = resolve;
    });
    return previous.then(prepare).then(
      (prepared) => {
        try {
          return write(prepared);
        } finally {
          release();
        }
      },
      (error: unknown) => {
        release();
        throw error;
      },
    );
  };
}
