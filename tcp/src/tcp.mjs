// Host functions of SystemTcp (lib.emel) on JS, over `node:net`.
//
// A registry holds the connections and listeners of one SystemTcp in slots. The program names one
// by its slot and its serial number; the serial of a slot changes when it is closed, so a handle
// of something closed is recognized after the slot has been used again.
//
// Bytes that arrive go into the buffer of the connection, and the socket is paused while the
// buffer holds as much as a read may want, so a program that does not read stops the peer. `take`
// and `takeUntil` take from the buffer without waiting, and only when it holds everything they
// return; `waitBytes` only waits until there is more. An interrupted wait therefore loses nothing.
//
// The writes of a connection form a line, and Node gets one at a time. An interrupted write that
// has not been given to Node leaves the line; one that has goes out whole.
//
// The numbers that say how a function ended are explained by `raise_listen`, `raise_connect` and
// `raise_stream`.

const net = globalThis.process?.getBuiltinModule?.("node:net");

const OK = 0;
const WAIT = 1;
const CLOSED = 2;
const DENIED = 5;
const NOT_FOUND = 6;
const UNREACHABLE = 7;
const INVALID = 8;
const REFUSED = 9;
const END = 10;
const TOO_LONG = 11;
const FAILED = 1000;

const CODES = {
  EADDRINUSE: 3,
  EADDRNOTAVAIL: 4,
  EACCES: DENIED,
  EPERM: DENIED,
  ENOTFOUND: NOT_FOUND,
  EAI_NONAME: NOT_FOUND,
  EAI_NODATA: NOT_FOUND,
  ERR_INVALID_IP_ADDRESS: NOT_FOUND,
  ENETUNREACH: UNREACHABLE,
  EHOSTUNREACH: UNREACHABLE,
  ENETDOWN: UNREACHABLE,
  EHOSTDOWN: UNREACHABLE,
  ETIMEDOUT: UNREACHABLE,
  ECONNREFUSED: REFUSED,
};

/** The errors of a stream that say that the connection is over. */
const OVER = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "ENOTCONN",
  "ETIMEDOUT",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END",
  "ERR_SOCKET_CLOSED",
]);

/** How many bytes a connection buffers before its socket is paused, unless a read wants more. */
const HIGH = 64 * 1024;

let registries = 0;
let serials = 0;
/** The names of the errors that have no number of their own, by number less FAILED. */
const names = [];

export const describe = (code) => names[code - FAILED] ?? `error ${code}`;

const unknown = (e) => {
  const name = e?.code ?? e?.message ?? String(e);
  const at = names.indexOf(name);
  return FAILED + (at >= 0 ? at : names.push(name) - 1);
};

const openCode = (e) => {
  if (!Array.isArray(e?.errors)) return CODES[e?.code] ?? unknown(e);
  // One error for each address that was tried. What a person can act on goes first.
  const codes = e.errors.map(openCode);
  return codes.find((c) => c === REFUSED) ?? codes.find((c) => c === UNREACHABLE) ?? codes[0] ?? unknown(e);
};

const streamCode = (e) => (OVER.has(e?.code) ? CLOSED : unknown(e));

export const openRegistry = () => ({ id: ++registries, slots: [], free: [], taken: undefined });

export const registryId = (registry) => registry.id;

export function releaseRegistry(registry) {
  for (const s of registry.slots) if (s !== undefined) shut(registry, s);
}

const find = (registry, slot, serial) => {
  const s = registry.slots[slot];
  return s !== undefined && s.serial === serial ? s : undefined;
};

/** Puts `s` into a free slot. */
function place(registry, s) {
  s.slot = registry.free.pop() ?? registry.slots.length;
  s.serial = ++serials;
  s.claimed = false;
  registry.slots[s.slot] = s;
  return s.slot;
}

/** Waits until `wake` is called or `signal` aborts. */
const waitFor = (s, signal) =>
  new Promise((resolve) => {
    const done = () => {
      signal?.removeEventListener("abort", done);
      s.wakers.delete(done);
      resolve();
    };
    s.wakers.add(done);
    signal?.addEventListener("abort", done, { once: true });
    if (signal?.aborted) done();
  });

function wake(s) {
  // All of them: one that is interrupted before it runs would otherwise swallow the wake-up.
  if (s.wakers.size > 0) for (const done of [...s.wakers]) done();
}

/** An IPv4 address that arrived on an IPv6 listener, as IPv4. */
const plain = (address) => (address.startsWith("::ffff:") && address.includes(".") ? address.slice(7) : address);

// ---- Opening ----

const keep = (seconds) => ({ noDelay: true, keepAlive: seconds > 0, keepAliveInitialDelay: seconds * 1000 });

// Some hosts list just one loopback address, including hosts with both families enabled.
function loopback(_, options, callback) {
  const addresses = [
    { address: "127.0.0.1", family: 4 },
    { address: "::1", family: 6 },
  ];
  if (options.all) process.nextTick(callback, null, addresses);
  else process.nextTick(callback, null, addresses[0].address, 4);
}

function validZone(host) {
  if (!host.includes("%")) return true;
  const zone = host.slice(host.indexOf("%") + 1);
  if (/^[0-9]+$/.test(zone)) return Number(zone) > 0 && Number(zone) <= 0xffffffff;
  return Object.hasOwn(process.getBuiltinModule("node:os").networkInterfaces(), zone);
}

export function startConnect(registry, host, port, keepAlive) {
  const socket = new net.Socket({ allowHalfOpen: true, ...keep(keepAlive) });
  const c = connection(registry, socket);
  const slot = place(registry, c);
  c.result = undefined;
  const failed = (e) => {
    if (c.closed) return;
    c.result = openCode(e);
    wake(c);
  };
  socket.once("error", failed);
  socket.once("connect", () => {
    if (c.closed) {
      socket.destroy();
      return;
    }
    socket.removeListener("error", failed);
    c.result = OK;
    watch(c);
    wake(c);
  });
  try {
    if (!validZone(host)) {
      c.result = NOT_FOUND;
    } else {
      socket.connect({ host, port, autoSelectFamily: true, lookup: host === "localhost" ? loopback : undefined });
    }
  } catch (e) {
    failed(e);
  }
  return slot;
}

export function startListen(registry, host, port, backlog, keepAlive) {
  const l = {
    registry,
    server: undefined,
    result: undefined,
    ready: [],
    wakers: new Set(),
    here: undefined,
  };
  const slot = place(registry, l);
  if (!net.isIP(host)) {
    l.result = INVALID;
    return slot;
  }
  l.server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true, ...keep(keepAlive) });
  l.server.on("connection", (socket) => {
    // Node accepts whatever arrives, so the limit of the line is kept here.
    if (l.closed || l.ready.length >= backlog) {
      socket.destroy();
      return;
    }
    socket.on("error", () => {});
    l.ready.push(socket);
    wake(l);
  });
  l.server.on("error", (e) => {
    l.result ??= openCode(e);
    wake(l);
  });
  l.server.on("listening", () => {
    // listen(host) may finish its lookup after close() and create a fresh listening handle.
    if (l.closed) {
      l.server.close();
      return;
    }
    l.here = l.server.address();
    l.result = OK;
    wake(l);
  });
  try {
    if (!validZone(host)) l.result = INVALID;
    else l.server.listen({ host, port, backlog, ipv6Only: false, exclusive: true });
  } catch (e) {
    l.result = openCode(e);
  }
  return slot;
}

export function waitOpen(registry, slot, signal) {
  const s = registry.slots[slot];
  return s.result === undefined ? waitFor(s, signal) : undefined;
}

export const opened = (registry, slot) => registry.slots[slot].result ?? CLOSED;

export function claim(registry, slot) {
  registry.slots[slot].claimed = true;
  return registry.slots[slot].serial;
}

export function abandon(registry, slot) {
  const s = registry.slots[slot];
  if (s !== undefined && !s.claimed) shut(registry, s);
}

export function hostOf(registry, slot, far) {
  const s = registry.slots[slot];
  if (s.server !== undefined) return s.here.address;
  return plain((far ? s.socket.remoteAddress : s.socket.localAddress) ?? "");
}

export function portOf(registry, slot, far) {
  const s = registry.slots[slot];
  if (s.server !== undefined) return s.here.port;
  return (far ? s.socket.remotePort : s.socket.localPort) ?? 0;
}

// ---- Accepting ----

export function takeConnection(registry, slot, serial) {
  const l = find(registry, slot, serial);
  if (l === undefined) return -2;
  while (l.ready.length > 0) {
    const socket = l.ready.shift();
    // The client gave up before it was accepted.
    if (socket.destroyed || socket.remoteAddress === undefined) {
      socket.destroy();
      continue;
    }
    const c = connection(registry, socket);
    socket.removeAllListeners("error");
    watch(c);
    return place(registry, c);
  }
  return -1;
}

export function waitConnection(registry, slot, serial, signal) {
  const l = find(registry, slot, serial);
  return l === undefined || l.ready.length > 0 || signal?.aborted ? undefined : waitFor(l, signal);
}

// ---- Streams ----

function connection(registry, socket) {
  return {
    registry,
    socket,
    result: OK,
    // The bytes that have arrived are `buffer` from `start` to `end`. `own` is whether the buffer
    // was made here, so that more can be written after `end`.
    buffer: undefined,
    start: 0,
    end: 0,
    own: false,
    want: HIGH,
    // How many bytes there were when a read last found too few.
    seen: 0,
    scanned: 0,
    delimiter: undefined,
    ended: false,
    over: undefined,
    reading: false,
    wakers: new Set(),
    writes: [],
    finished: false,
  };
}

/** Starts to buffer what arrives on a connected socket. */
function watch(c) {
  const { socket } = c;
  socket.on("data", (chunk) => {
    append(c, chunk);
    if (c.end - c.start >= c.want) socket.pause();
    wake(c);
  });
  socket.on("end", () => {
    c.ended = true;
    wake(c);
  });
  socket.on("error", (e) => over(c, streamCode(e)));
  socket.on("close", () => {
    if (!c.ended) over(c, CLOSED);
  });
}

/** The connection cannot be used any more: every wait ends with `code`. */
function over(c, code) {
  c.over ??= code;
  for (const w of c.writes.splice(0)) w.done(c.over);
  wake(c);
}

function append(c, chunk) {
  const size = c.end - c.start;
  if (size === 0) {
    c.buffer = chunk;
    c.start = 0;
    c.end = chunk.length;
    c.own = false;
    return;
  }
  if (!c.own || c.end + chunk.length > c.buffer.length) {
    const larger = Buffer.allocUnsafe(Math.max(4096, 2 * (size + chunk.length)));
    larger.set(c.buffer.subarray(c.start, c.end), 0);
    c.buffer = larger;
    c.start = 0;
    c.end = size;
    c.own = true;
  }
  c.buffer.set(chunk, c.end);
  c.end += chunk.length;
}

/** Gives the next `n` bytes and passes over `skip` more. */
function give(c, n, skip) {
  // A slice is enough: `append` writes only after `end`, or into a new buffer.
  c.registry.taken = c.buffer.subarray(c.start, c.start + n);
  c.start += n + skip;
  c.scanned = 0;
  if (c.start === c.end) c.buffer = undefined;
  c.want = HIGH;
  if (c.socket.isPaused() && c.end - c.start < HIGH && !c.ended && c.over === undefined) c.socket.resume();
  return OK;
}

/** What a read gets that needs more than the buffer has: it waits for `want` bytes, or it is over. */
function missing(c, want) {
  if (c.ended) return c.start === c.end ? END : CLOSED;
  if (c.over !== undefined) return c.over;
  c.want = Math.max(HIGH, want);
  c.seen = c.end - c.start;
  if (c.socket.isPaused()) c.socket.resume();
  return WAIT;
}

export function take(registry, slot, serial, min, max) {
  const c = find(registry, slot, serial);
  if (c === undefined) return CLOSED;
  const size = c.end - c.start;
  return size >= min ? give(c, Math.min(size, max), 0) : missing(c, min);
}

export function takeUntil(registry, slot, serial, delimiter, max) {
  const c = find(registry, slot, serial);
  if (c === undefined) return CLOSED;
  const size = c.end - c.start;
  if (size > 0) {
    // What was looked through for the same delimiter is not looked through again.
    if (c.delimiter === undefined || Buffer.compare(c.delimiter, delimiter) !== 0) {
      c.delimiter = delimiter;
      c.scanned = 0;
    }
    const data = c.buffer.subarray(c.start, c.end);
    const at = data.indexOf(delimiter, c.scanned);
    if (at > max) return TOO_LONG;
    if (at >= 0) return give(c, at, delimiter.length);
    c.scanned = Math.max(c.scanned, size - delimiter.length + 1);
    if (size > max) {
      // Only an incomplete delimiter starting at or before max can still fit.
      while (c.scanned <= max) {
        const i = data.indexOf(delimiter[0], c.scanned);
        if (i < 0 || i > max) return TOO_LONG;
        if (data.compare(delimiter, 0, size - i, i, size) === 0) {
          c.scanned = i;
          break;
        }
        c.scanned = i + 1;
      }
      if (c.scanned > max) return TOO_LONG;
    }
  }
  return missing(c, max + delimiter.length);
}

export function taken(registry) {
  const bytes = registry.taken;
  registry.taken = undefined;
  return bytes;
}

export function startRead(registry, slot, serial) {
  const c = find(registry, slot, serial);
  if (c === undefined) return true; // take() reports CLOSED.
  if (c.reading) return false;
  c.reading = true;
  return true;
}

export function endRead(registry, slot, serial) {
  const c = find(registry, slot, serial);
  if (c === undefined) return;
  c.reading = false;
  // An interrupted long read must not leave a multi-gigabyte receive window.
  c.want = HIGH;
  if (c.end - c.start >= HIGH) c.socket.pause();
}

export function waitBytes(registry, slot, serial, signal) {
  const c = find(registry, slot, serial);
  if (c === undefined || c.over !== undefined || c.ended || signal?.aborted) return undefined;
  // The runtime may let other fibers and callbacks run between `take` and this call.
  if (c.end - c.start !== c.seen) return undefined;
  return waitFor(c, signal);
}

// ---- Writing ----

export function write(registry, slot, serial, data, signal) {
  const c = find(registry, slot, serial);
  if (c === undefined || c.finished) return CLOSED;
  if (c.over !== undefined) return c.over;
  return data.length === 0 && !c.writes.length ? OK : enqueue(c, data, signal);
}

export function finish(registry, slot, serial, signal) {
  const c = find(registry, slot, serial);
  if (c === undefined) return CLOSED;
  if (c.finished) return OK;
  if (c.over !== undefined) return c.over;
  return enqueue(c, undefined, signal);
}

/** Adds a write to the line (`data` is undefined for `finish`), and waits until it is done. */
const enqueue = (c, data, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(OK);
      return;
    }
    const w = { data, begun: false, done: undefined };
    const onAbort = () => {
      if (!w.begun) {
        const i = c.writes.indexOf(w);
        if (i >= 0) c.writes.splice(i, 1);
      }
      resolve(OK);
    };
    w.done = (code) => {
      signal?.removeEventListener("abort", onAbort);
      resolve(code);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    c.writes.push(w);
    if (c.writes.length === 1) begin(c);
  });

/** Gives the first write of the line to Node, and the next one when it is done. */
function begin(c) {
  const w = c.writes[0];
  w.begun = true;
  const next = (e) => {
    if (c.writes[0] !== w) return;
    c.writes.shift();
    if (e) {
      w.done(streamCode(e));
      over(c, streamCode(e));
    } else if (w.data === undefined) {
      c.finished = true;
      w.done(OK);
      // Writes queued while the FIN was waiting must never reach socket.write after end.
      for (const pending of c.writes.splice(0)) pending.done(pending.data === undefined ? OK : CLOSED);
    } else {
      w.done(OK);
      if (c.writes.length > 0) begin(c);
    }
  };
  if (w.data === undefined) {
    c.socket.end(next);
  } else {
    c.socket.write(w.data, next);
  }
}

// ---- Closing ----

export function close(registry, slot, serial) {
  const s = find(registry, slot, serial);
  if (s !== undefined) shut(registry, s);
}

function shut(registry, s) {
  s.closed = true;
  registry.slots[s.slot] = undefined;
  registry.free.push(s.slot);
  if (s.ready !== undefined) {
    s.server?.close();
    for (const socket of s.ready.splice(0)) socket.destroy();
    wake(s);
  } else {
    s.socket.on("error", () => {});
    s.socket.destroy();
    over(s, CLOSED);
  }
}
