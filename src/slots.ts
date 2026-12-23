// The run's test slots: `statius test` holds `--workers` of them, and
// each running test takes one, so a file with tests left uses what the
// finished files free. bun test gives each file a process, so they ask
// over a socket: "+" wants a slot, "-" gives one back, and each byte in
// reply is a slot. Closing the socket frees what it held, as a crash does.

const WANT = 43;
const RELEASE = 45;

interface FileState {
  held: number;
  wanted: number;
}

interface SlotServer {
  readonly port: number;
  stop(): void;
}

export function serveSlots(total: number): SlotServer {
  let free = total;
  const files = new Map<Bun.Socket<FileState>, FileState>();

  // To the file holding the fewest, or a serial file's next test would
  // wait behind every test a parallel file has queued.
  function grant(): void {
    while (free > 0) {
      let next: Bun.Socket<FileState> | undefined;
      let fewest = Infinity;
      for (const [socket, { held, wanted }] of files)
        if (wanted > 0 && held < fewest) {
          next = socket;
          fewest = held;
        }
      if (!next) return;
      next.data.wanted--;
      next.data.held++;
      free--;
      next.write("1");
    }
  }

  const server = Bun.listen<FileState>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = { held: 0, wanted: 0 };
        files.set(socket, socket.data);
      },
      data(socket, bytes) {
        for (const byte of bytes) {
          if (byte === WANT) socket.data.wanted++;
          else if (byte === RELEASE && socket.data.held > 0) {
            socket.data.held--;
            free++;
          }
        }
        grant();
      },
      close(socket) {
        if (!files.delete(socket)) return;
        free += socket.data.held;
        grant();
      },
    },
  });
  return { port: server.port, stop: () => server.stop(true) };
}

interface Slots {
  /** Runs `run` once a slot is free, and gives the slot back after. */
  hold(run: () => Promise<void>): Promise<void>;
  close(): void;
}

// The slots of the run `port` names; without one, one test at a time.
export function connectSlots(port: number | null): Slots {
  const waiting: PromiseWithResolvers<void>[] = [];
  const connect = (to: number) =>
    Bun.connect({
      hostname: "127.0.0.1",
      port: to,
      socket: {
        data(_socket, bytes) {
          for (const _ of bytes) waiting.shift()?.resolve();
        },
        close() {
          for (const waiter of waiting.splice(0))
            waiter.reject(new Error("statius test ended before this test ran"));
        },
      },
    });
  let socket: ReturnType<typeof connect> | null = null;
  let last: Promise<void> = Promise.resolve();
  return {
    async hold(run) {
      if (port === null) {
        const mine = last.then(run);
        last = mine.catch(() => {});
        await mine;
        return;
      }
      socket ??= connect(port);
      const open = await socket;
      const slot = Promise.withResolvers<void>();
      waiting.push(slot);
      open.write("+");
      await slot.promise;
      try {
        await run();
      } finally {
        open.write("-");
      }
    },
    close() {
      void socket?.then((open) => open.end());
      socket = null;
    },
  };
}
