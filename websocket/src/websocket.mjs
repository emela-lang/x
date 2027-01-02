// Host functions for SystemWebSocket (lib.emel), on the global `WebSocket` of JS (WHATWG; Node.js
// 22 and later have it built in).
//
// The operations return an outcome object instead of throwing, since an external function cannot
// fail (`[ext.exception]`): `{ error, message, id, text, data, code, reason }`. `error` is "" on
// success, "ConnectFailed" or "Closed" for the Emela error to fail with, or the name of a defect
// ("Foreign", "ReceiveBusy") that the handler raises, as in `Std.Tcp`.
//
// A registry is made by the init of each SystemWebSocket and holds the connections it opened, by
// an id. Ids are counted across registries, so the id of a connection of another with, or of a
// with that has ended, is told apart ("Foreign").
//
// A connection queues each message as it arrives, and `receive` takes from that queue, so no
// message is lost while the program is not waiting (`[ext.boundary]`). The queue has no limit: the
// WHATWG `WebSocket` cannot stop reading, so a limit could only drop messages or close the
// connection. Pings are answered by the host and never reach the queue.
//
// Waits take the AbortSignal that the runtime appends (`[target.js.abort]`). An aborted `connect`
// closes the socket, opened or not; an aborted `receive` leaves the queue as it is. The registry
// keeps a closed connection until its release, so that `close` on it still does nothing, and the
// sockets still opening, so that its release closes them too.
//
// Closing a socket that is still opening closes its TCP connection at once (checked on Node.js
// 22.14, 22.24 and 24.22). After that, Node.js's fetch (undici) opens one more idle TCP connection
// to the same server, sends nothing on it, and closes it by its keep-alive timeout: at once on
// Node.js 24, after about 4 s on Node.js 22. That connection belongs to undici's pool, not to the
// socket, and the public API has no way to close it sooner; it does not keep the process alive.

let nextId = 1;

const outcome = (fields) => ({
  error: "",
  message: "",
  id: 0,
  isText: true,
  text: "",
  data: undefined,
  code: 0,
  reason: "",
  ...fields,
});

/** The host's description of `e` (an Error, or the event of an `error`), or "" when it has none. */
const describe = (e) => {
  if (e instanceof Error) {
    const own = e.message || e.name;
    const cause = e.cause instanceof Error ? describe(e.cause) : "";
    return cause === "" ? own : `${own}: ${cause}`;
  }
  if (e?.error instanceof Error) return describe(e.error);
  if (typeof e?.message === "string") return e.message;
  return "";
};

/** A new registry, for the init of a SystemWebSocket. */
export const openRegistry = () => ({ released: false, conns: new Map(), opening: new Set() });

/** Closes the connections of `registry` that are still open, for the release of its SystemWebSocket. */
export function releaseRegistry(registry) {
  registry.released = true;
  for (const conn of registry.conns.values()) shut(conn, 1000, "");
  registry.conns.clear();
  for (const ws of registry.opening) {
    try {
      ws.close();
    } catch {
      // It is given up either way.
    }
  }
  registry.opening.clear();
}

/** Opens a connection to `url`, and resolves once the handshake is done or has failed. */
export function connect(registry, url, signal) {
  if (typeof globalThis.WebSocket !== "function") {
    return outcome({ error: "ConnectFailed", message: "this host has no WebSocket" });
  }
  let ws;
  try {
    ws = new globalThis.WebSocket(url);
  } catch (e) {
    return outcome({ error: "ConnectFailed", message: describe(e) || "the URL was refused" });
  }
  ws.binaryType = "arraybuffer";
  const conn = { id: nextId++, ws, queue: [], closing: undefined, closed: undefined, wake: undefined };
  listen(conn);
  // A connection that fails before it opens gives `error` and then `close` (WHATWG), but Node.js
  // before 22.24 gives only `error` and leaves the socket CONNECTING. So `error` ends the wait by
  // itself, and the socket is closed; the `close` that may follow finds no listener.
  //
  // The fiber can be interrupted even after the connection opens, before it goes on with it (it
  // loses a `Task.race`, for example); the runtime then aborts `signal`, and the connection is
  // closed and taken out of the registry, since nobody holds it. As in `receive`, the runtime does
  // not abort `signal` once the fiber has gone on, so the listener is left on it.
  return new Promise((resolve) => {
    let done = false;
    let opened = false;
    const finish = (o) => {
      if (done) return;
      done = true;
      registry.opening.delete(ws);
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
      if (!opened) signal?.removeEventListener("abort", onAbort);
      resolve(o);
    };
    const giveUp = (message) => {
      finish(outcome({ error: "ConnectFailed", message }));
      try {
        ws.close();
      } catch {
        // Closing a socket that failed may throw on some hosts; it is given up either way.
      }
    };
    const onOpen = () => {
      opened = true;
      registry.conns.set(conn.id, conn);
      finish(outcome({ id: conn.id }));
    };
    const onError = (e) => giveUp(describe(e) || "the connection failed before it opened");
    const onClose = (e) => giveUp(`closed with ${e.code} before it opened`);
    const onAbort = () => {
      if (!opened) return giveUp("aborted");
      registry.conns.delete(conn.id);
      shut(conn, 1000, "");
    };
    if (signal?.aborted) return onAbort();
    registry.opening.add(ws);
    signal?.addEventListener("abort", onAbort, { once: true });
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
  });
}

/** Queues what `conn` receives, and records how it closed. */
function listen(conn) {
  conn.ws.addEventListener("message", (e) => {
    conn.queue.push(e.data);
    wake(conn);
  });
  conn.ws.addEventListener("close", (e) => {
    conn.closed = conn.closing ?? { code: e.code, reason: e.reason };
    wake(conn);
  });
}

function wake(conn) {
  const w = conn.wake;
  conn.wake = undefined;
  w?.();
}

// Starts closing `conn` with `code` and `reason`. When the peer has already started closing, the
// host's close does nothing, and the close that arrives has the peer's code and reason; so they
// are not recorded then.
function shut(conn, code, reason) {
  if (conn.closing !== undefined || conn.closed !== undefined) return;
  if (conn.ws.readyState >= 2) return;
  conn.closing = { code, reason };
  try {
    conn.ws.close(code, reason);
  } catch {
    // The code and the reason are checked in Emela, so this does not happen.
  }
}

/** The connection `id` of `registry`, or undefined for one of another with. */
const lookup = (registry, id) => (registry.released ? undefined : registry.conns.get(id));

/** Closed, with the code and the reason of the close, or those given to `close` while it closes. */
const closedOutcome = (conn) => outcome({ error: "Closed", ...(conn.closed ?? conn.closing) });

// Sends `value` on the connection `id`. When the peer has started closing and its close has not
// arrived yet, waits for it, so that Closed has the peer's code and reason.
function send(registry, id, value) {
  const conn = lookup(registry, id);
  if (conn === undefined) return outcome({ error: "Foreign" });
  if (conn.closing !== undefined || conn.closed !== undefined) return closedOutcome(conn);
  if (conn.ws.readyState === 1) {
    conn.ws.send(value);
    return outcome({});
  }
  return new Promise((resolve) => {
    conn.ws.addEventListener("close", () => resolve(closedOutcome(conn)), { once: true });
  });
}

export const sendText = (registry, id, text) => send(registry, id, text);
export const sendBinary = (registry, id, data) => send(registry, id, data);

/**
 * The next message of the connection `id`, waiting for one if none has arrived.
 *
 * The fiber can be interrupted even after the message is taken, before it goes on with it (it
 * loses a `Task.race`, for example); the runtime then aborts `signal`, and the message goes back
 * to the front of the queue for the next `receive`. The runtime does not abort `signal` once the
 * fiber has gone on (`[target.js.abort]`), so the listener is left on it.
 */
export function receive(registry, id, signal) {
  const conn = lookup(registry, id);
  if (conn === undefined) return outcome({ error: "Foreign" });
  if (conn.wake !== undefined) return outcome({ error: "ReceiveBusy" });
  let taken;
  let resolveAborted;
  const waiter = () => {
    const resolve = resolveAborted;
    resolveAborted = undefined;
    resolve(take());
  };
  const take = () => {
    if (conn.queue.length > 0) {
      const data = conn.queue.shift();
      taken = { data };
      return typeof data === "string"
        ? outcome({ isText: true, text: data })
        : outcome({ isText: false, data: new Uint8Array(data) });
    }
    if (conn.closed !== undefined) return closedOutcome(conn);
    return undefined;
  };
  signal?.addEventListener(
    "abort",
    () => {
      if (conn.wake === waiter) conn.wake = undefined;
      if (taken !== undefined) {
        conn.queue.unshift(taken.data);
        taken = undefined;
        wake(conn);
      }
      resolveAborted?.(outcome({ error: "Aborted" }));
    },
    { once: true },
  );
  const now = take();
  if (now !== undefined) return now;
  return new Promise((resolve) => {
    resolveAborted = resolve;
    conn.wake = waiter;
  });
}

/** Starts closing the connection `id`. Closing a closed connection does nothing. */
export function close(registry, id, code, reason) {
  const conn = lookup(registry, id);
  if (conn === undefined) return outcome({ error: "Foreign" });
  shut(conn, code, reason);
  return outcome({});
}

export const error = (o) => o.error;
export const message = (o) => o.message;
export const id = (o) => o.id;
export const isText = (o) => o.isText;
export const text = (o) => o.text;
export const data = (o) => o.data;
export const code = (o) => o.code;
export const reason = (o) => o.reason;
