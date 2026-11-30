// Request and reply over a browser's debugging channel: each command
// gets an id, its reply resolves it, and anything without an id is an
// event. Chromium's WebSocket and WebKit's pipe both carry this.

import { isRecord, type JsonRecord, number, text } from "./json.ts";

type EventHandler = (message: JsonRecord) => void;

export interface RpcChannel {
  /** Sends `fields` (method, params and any routing keys) with a new id. */
  send(fields: JsonRecord & { readonly method: string }): Promise<JsonRecord>;
  /** Handles one message from the browser. */
  receive(raw: string): void;
  /** How many calls await a reply. */
  inFlight(): number;
  /** Rejects every call in flight and every later one with `reason`. */
  fail(reason: string): void;
}

interface Pending {
  readonly resolve: (result: JsonRecord) => void;
  readonly reject: (error: Error) => void;
  readonly method: string;
}

export function createRpcChannel(
  write: (message: string) => void,
  onEvent: EventHandler,
  debug: boolean,
): RpcChannel {
  let nextId = 0;
  let closedReason: string | null = null;
  const pending = new Map<number, Pending>();
  return {
    send(fields) {
      if (closedReason !== null)
        return Promise.reject(new Error(`${fields.method}: ${closedReason}`));
      const id = ++nextId;
      if (debug) console.error(`→ ${id} ${fields.method}`);
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, method: fields.method });
        write(JSON.stringify({ ...fields, id }));
      });
    },
    receive(raw) {
      const message: unknown = JSON.parse(raw);
      if (!isRecord(message)) return;
      const id = number(message, "id");
      if (id === undefined) {
        if (debug) console.error(`⇠ ${text(message, "method")}`);
        onEvent(message);
        return;
      }
      const call = pending.get(id);
      if (!call) return;
      pending.delete(id);
      if (debug) console.error(`← ${id} ${call.method}`);
      const error = message.error;
      if (isRecord(error))
        call.reject(new Error(`${call.method}: ${text(error, "message")}`));
      else call.resolve(isRecord(message.result) ? message.result : {});
    },
    inFlight: () => pending.size,
    fail(reason) {
      closedReason = reason;
      for (const call of pending.values()) call.reject(new Error(reason));
      pending.clear();
    },
  };
}
