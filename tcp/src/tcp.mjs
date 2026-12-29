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

const onNode = globalThis.process?.versions?.node !== undefined;
const net = globalThis.process?.getBuiltinModule?.("node:net") ?? (onNode ? await import("node:net") : undefined);
const os = globalThis.process?.getBuiltinModule?.("node:os") ?? (onNode ? await import("node:os") : undefined);

const OK = 0;
const WAIT = 1;
const CLOSED = 2;
const UNAVAILABLE = 4;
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
  EADDRNOTAVAIL: UNAVAILABLE,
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
// A delimiter up to this size is kept after its read, for the next one to go on searching.
const SOUGHT = 64;

let registries = 0n;
let serials = 0n;
/** The names of the errors that have no number of their own, by number less FAILED. */
const names = [];

export const describe = (code) =>
  names[code - FAILED] ?? Object.keys(CODES).find((key) => CODES[key] === code) ?? `error ${code}`;

const unknown = (e) => {
  const name = e?.code ?? e?.message ?? String(e);
  const at = names.indexOf(name);
  return FAILED + (at >= 0 ? at : names.push(name) - 1);
};

const openCode = (e) => {
  // Too long for a name, or not one that can be written as such.
  if (e?.syscall === "getaddrinfo" && e.code === "EINVAL") return NOT_FOUND;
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

/** An address as the test network writes it: IPv4 on an IPv6 listener as IPv4, and no
 * IPv4 notation in any other IPv6 address (`::0.1.0.2` is `::1:2`). */
function plain(address) {
  // The whole address must match: the name of an interface after `%` may have dots too.
  const parts = /^::(ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  if (parts === null) return address;
  if (parts[1] !== undefined) return address.slice(7);
  const [a, b, c, d] = parts.slice(2).map(Number);
  const high = a * 256 + b;
  return `::${high === 0 ? "" : `${high.toString(16)}:`}${(c * 256 + d).toString(16)}`;
}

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

/** What `named` gives for the number of an interface that does not exist. */
const NO_SUCH_INDEX = Symbol();

/** Node on POSIX knows a zone by the name of its interface only, and silently ignores a number.
 * Gives `host` with the name, NO_SUCH_INDEX, or undefined when there is no such name. */
function named(host) {
  const at = host.indexOf("%");
  if (at === -1 || process.platform === "win32") return host;
  const zone = host.slice(at + 1);
  let all = {};
  try {
    all = os.networkInterfaces();
  } catch {
    // Not allowed here: no zone is known then.
  }
  if (Object.hasOwn(all, zone)) return host;
  const index = /^[0-9]+$/.test(zone) ? Number(zone) : 0;
  if (index === 0 || index > 0xffffffff) return undefined;
  const found = Object.keys(all).find((name) => all[name].some((a) => a.scopeid === index));
  return found === undefined ? NO_SUCH_INDEX : host.slice(0, at + 1) + found;
}

/** One end of a connection. It is kept with the connection: Node no longer tells the addresses once
 * that is over, which may be before the program asks. */
const end = ({ address, port }) => ({ address: plain(address ?? ""), port: port ?? 0 });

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
  // The peer may be gone at once: then only the address that was tried is known.
  socket.on("connectionAttempt", (address, port) => {
    c.there = end({ address, port });
  });
  socket.once("error", failed);
  socket.once("connect", () => {
    if (c.closed) {
      socket.destroy();
      return;
    }
    socket.removeListener("error", failed);
    c.result = OK;
    c.here = end({ address: socket.localAddress, port: socket.localPort });
    if (socket.remoteAddress !== undefined) c.there = end({ address: socket.remoteAddress, port: socket.remotePort });
    watch(c);
    wake(c);
  });
  try {
    const to = named(host);
    if (typeof to !== "string") {
      c.result = to === NO_SUCH_INDEX ? UNREACHABLE : NOT_FOUND;
    } else {
      socket.connect({ host: to, port, autoSelectFamily: true, lookup: host === "localhost" ? loopback : undefined });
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
    if (l.ready.length >= backlog) l.ready = l.ready.filter((s) => endsOf(s) !== undefined);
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
    const { address, port } = l.server.address();
    l.here = end({ address, port });
    l.result = OK;
    wake(l);
  });
  try {
    const at = named(host);
    if (typeof at !== "string") l.result = at === NO_SUCH_INDEX ? UNAVAILABLE : INVALID;
    else l.server.listen({ host: at, port, backlog, ipv6Only: false, exclusive: true });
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

const endOf = (s, far) => (far ? s.there : s.here);

export const hostOf = (registry, slot, far) => endOf(registry.slots[slot], far).address;

export const portOf = (registry, slot, far) => endOf(registry.slots[slot], far).port;

// ---- Accepting ----

/** The addresses of both ends of a socket in the line, or undefined when its client is gone. No
 * event tells that a client gave up while the socket is paused. */
function endsOf(socket) {
  const handle = socket._handle;
  if (typeof handle?.getpeername === "function") {
    // Node remembers the address of the peer once it told it, so this asks the handle.
    const [here, there] = [{}, {}];
    if (handle.getsockname(here) === 0 && handle.getpeername(there) === 0) return { here, there };
  } else if (!socket.destroyed && socket.remoteAddress !== undefined) {
    return {
      here: { address: socket.localAddress, port: socket.localPort },
      there: { address: socket.remoteAddress, port: socket.remotePort },
    };
  }
  socket.destroy();
  return undefined;
}

export function takeConnection(registry, slot, serial) {
  const l = find(registry, slot, serial);
  if (l === undefined) return -2;
  while (l.ready.length > 0) {
    const socket = l.ready.shift();
    const ends = endsOf(socket);
    if (ends === undefined) continue;
    const c = connection(registry, socket);
    socket.removeAllListeners("error");
    c.here = end(ends.here);
    c.there = end(ends.there);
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
    here: undefined,
    there: { address: "", port: 0 },
    // The bytes that have arrived are `buffer` from `start` to `end`. `own` is whether the buffer
    // was made here, so that more can be written after `end`.
    buffer: undefined,
    start: 0,
    end: 0,
    own: false,
    want: HIGH,
    // How many bytes there were when a read last found too few.
    seen: 0,
    // The search for a delimiter: how many of these bytes it has seen, and how many of the last
    // ones begin the delimiter.
    scanned: 0,
    matched: 0,
    prefix: undefined,
    // The delimiter it is for, or undefined for one longer than SOUGHT, which only the read that
    // runs knows.
    sought: undefined,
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
  c.matched = 0;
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

/** For each prefix ending at i, the length of its longest proper suffix that is also a prefix. */
function prefixes(delimiter) {
  const prefix = new Uint32Array(delimiter.length);
  let n = 0;
  for (let i = 1; i < delimiter.length; i++) {
    while (n > 0 && delimiter[i] !== delimiter[n]) n = prefix[n - 1];
    if (delimiter[i] === delimiter[n]) n++;
    prefix[i] = n;
  }
  return prefix;
}

function forgetSearch(c) {
  c.scanned = 0;
  c.matched = 0;
  c.prefix = undefined;
  c.sought = undefined;
}

/** The search goes on where the last one stopped if it is for the same delimiter: also in a later
 * read, as after a timeout. One read uses the same delimiter to its end. */
function seek(c, delimiter) {
  if (delimiter.length > SOUGHT) {
    if (c.sought !== undefined) forgetSearch(c);
  } else if (c.sought?.length !== delimiter.length || c.sought.some((byte, i) => byte !== delimiter[i])) {
    forgetSearch(c);
    c.sought = Uint8Array.from(delimiter);
  }
}

/** The start of the delimiter, or of the last bytes that may begin it. */
function search(c, delimiter) {
  const size = c.end - c.start;
  if (delimiter.length === 1) {
    const at = c.buffer.subarray(c.start, c.end).indexOf(delimiter[0], c.scanned);
    c.scanned = at >= 0 ? at : size;
    return c.scanned;
  }
  while (c.matched < delimiter.length && c.scanned < size) {
    const byte = c.buffer[c.start + c.scanned++];
    while (c.matched > 0 && byte !== delimiter[c.matched]) {
      c.prefix ??= prefixes(delimiter);
      c.matched = c.prefix[c.matched - 1];
    }
    if (byte === delimiter[c.matched]) c.matched++;
  }
  return c.scanned - c.matched;
}

export function takeUntil(registry, slot, serial, delimiter, max) {
  const c = find(registry, slot, serial);
  if (c === undefined) return CLOSED;
  seek(c, delimiter);
  const size = c.end - c.start;
  if (size > 0) {
    const at = search(c, delimiter);
    if (at > max) return TOO_LONG;
    if (size - at >= delimiter.length) return give(c, at, delimiter.length);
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
  if (c.sought === undefined) forgetSearch(c);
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
  if (c.over !== undefined) return c.over;
  if (c.finished) return OK;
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

/** Closes `socket` after taking what has arrived. A system resets a connection that is closed with
 * bytes it received and nobody read, and the peer may then lose what was written last. Node reads
 * in the next turn of its loop only, which the second `setImmediate` is after. */
function discard(socket) {
  socket.removeAllListeners("data");
  socket.on("data", () => {});
  socket.resume();
  setImmediate(() => setImmediate(() => socket.destroy()));
}

function shut(registry, s) {
  s.closed = true;
  registry.slots[s.slot] = undefined;
  registry.free.push(s.slot);
  if (s.ready !== undefined) {
    s.server?.close();
    // A plain close would look to the client like a server that had nothing to say.
    for (const socket of s.ready.splice(0)) socket.resetAndDestroy();
    wake(s);
  } else {
    s.socket.on("error", () => {});
    if (s.result === OK && !s.ended && s.over === undefined) discard(s.socket);
    else s.socket.destroy();
    over(s, CLOSED);
  }
}
