// Host functions of SystemUdp (lib.emel) on JS, over `node:dgram`.
//
// A registry holds the sockets of one SystemUdp in slots. The program names a socket by its slot
// and its serial number; the serial of a slot changes when its socket is closed, so a handle of a
// closed socket is recognized after the slot has been used again.
//
// Node gives datagrams as events. They go into a queue of the socket, which holds as many bytes as
// the receive buffer that was asked for; what does not fit is dropped and counted, as the system
// does with its own buffer. `take` takes from the queue without waiting, and `waitDatagram` only
// waits until there is something to take, so an interrupted wait loses nothing.
//
// The numbers that say how a function ended are explained by `raise_open` and `raise_send`.

const onNode = globalThis.process?.versions?.node !== undefined;
const dgram = globalThis.process?.getBuiltinModule?.("node:dgram") ?? (onNode ? await import("node:dgram") : undefined);
const dns = globalThis.process?.getBuiltinModule?.("node:dns") ?? (onNode ? await import("node:dns") : undefined);
const net = globalThis.process?.getBuiltinModule?.("node:net") ?? (onNode ? await import("node:net") : undefined);
const os = globalThis.process?.getBuiltinModule?.("node:os") ?? (onNode ? await import("node:os") : undefined);
const linux = globalThis.process?.platform === "linux";

const OK = 0;
const WAIT = 1;
const CLOSED = 2;
const UNAVAILABLE = 4;
const UNREACHABLE = 7;
const INVALID = 8;
/** This and more is any other error, whose name `describe` tells. */
const FAILED = 1000;

const CODES = {
  EADDRINUSE: 3,
  EADDRNOTAVAIL: 4,
  ENODEV: 4,
  EACCES: 5,
  EPERM: 5,
  EMSGSIZE: 6,
  ENETUNREACH: 7,
  EHOSTUNREACH: 7,
  ENETDOWN: 7,
  EHOSTDOWN: 7,
  ERR_SOCKET_DGRAM_NOT_RUNNING: CLOSED,
};

/** What a datagram counts in the queue beyond its bytes, so that empty ones count too. */
const OVERHEAD = 256;
/** The largest datagram and some room: a send buffer below it refuses large datagrams (macOS). */
const SEND_BUFFER = 128 * 1024;

let registries = 0n;
let serials = 0n;

export const openRegistry = () => ({
  id: ++registries,
  slots: [],
  free: [],
  data: undefined,
  host: "",
  port: 0,
});

export const registryId = (registry) => registry.id;

export function releaseRegistry(registry) {
  for (const s of registry.slots) if (s !== undefined) shut(registry, s);
}

/** The names of the errors that have no number of their own, by number less FAILED. */
const names = [];

export const describe = (code) =>
  names[code - FAILED] ?? Object.keys(CODES).find((key) => CODES[key] === code) ?? `error ${code}`;

const code = (e) => {
  const known = CODES[e?.code];
  if (known !== undefined) return known;
  const name = e?.code ?? e?.message ?? String(e);
  const at = names.indexOf(name);
  return FAILED + (at >= 0 ? at : names.push(name) - 1);
};

/** The addresses are numeric already: calls back at once, so that `bind` and `send` do not wait. */
const lookup = (host, options, done) => {
  const callback = typeof options === "function" ? options : done;
  callback(null, host, host.includes(":") ? 6 : 4);
};

/** A zone is checked separately: an interface name may contain underscores. */
function familyOf(host) {
  const at = host.indexOf("%");
  if (at === -1) return net.isIP(host);
  return net.isIPv6(host.slice(0, at)) ? 6 : 0;
}

/** What is found for the number of an interface that does not exist. */
const NO_SUCH_INDEX = Symbol();

let known = {};

/** The interfaces by name, or those known before when they cannot be listed. */
function interfaces() {
  try {
    known = os.networkInterfaces();
  } catch {
    // Not allowed here, or not now.
  }
  return known;
}

const isNumber = (zone) => /^[0-9]+$/.test(zone);

/** Whether an address that this library gives can have `name` as its zone: any other name of an
 * interface could be read as something else. The same rule is in udp.c. */
const isZone = (name) => /^[\w.-]+$/.test(name) && !isNumber(name);

const indexOf = (addresses) => addresses?.find((a) => a.scopeid > 0)?.scopeid;

/** The name and the number of the interface that `zone` means, the number only if it is known.
 * NO_SUCH_INDEX, or undefined when there is no such name. Digits are always a number, even if they
 * are also the name of an interface. */
function interfaceOf(zone) {
  const all = interfaces();
  if (!isNumber(zone)) return Object.hasOwn(all, zone) ? { name: zone, index: indexOf(all[zone]) } : undefined;
  const index = Number(zone);
  const name = Object.keys(all).find((name) => all[name].some((a) => a.scopeid === index));
  return name === undefined ? NO_SUCH_INDEX : { name, index };
}

/** `host` with what `write` gives for the interface of its zone, NO_SUCH_INDEX, or undefined when
 * there is no such name. Windows writes every zone as a number, which is taken as it is. */
function withZone(host, write) {
  const at = host.indexOf("%");
  if (at === -1 || process.platform === "win32") return host;
  const found = interfaceOf(host.slice(at + 1));
  return typeof found === "object" ? host.slice(0, at + 1) + write(found) : found;
}

/** Node on POSIX knows a zone by the name of its interface only, and silently ignores a number. */
const named = (host) => withZone(host, ({ name }) => name);

/** The address of a sender as this library gives it. Its zone is the name of an interface, or the
 * number for a name that could be read as something else. */
function sender(address) {
  const at = address.indexOf("%");
  const zone = address.slice(at + 1);
  if (at === -1 || process.platform === "win32" || isZone(zone)) return address;
  const index = indexOf(interfaces()[zone]);
  if (index !== undefined) return address.slice(0, at + 1) + index;
  // The number is not known. Digits would be that of another interface, and no zone has a `%`.
  return isNumber(zone) || zone.includes("%") ? address.slice(0, at) : address;
}

const find = (registry, slot, serial) => {
  const s = registry.slots[slot];
  return s !== undefined && s.serial === serial && !s.closed ? s : undefined;
};

// ---- Opening ----

export function startBind(registry, host, port, receiveBuffer, shared, broadcast, from, hops, loopback) {
  const family = familyOf(host);
  const slot = registry.free.pop() ?? registry.slots.length;
  const s = {
    slot,
    serial: ++serials,
    socket: undefined,
    six: family === 6,
    claimed: false,
    closed: false,
    settled: false,
    result: OK,
    queue: [],
    head: 0,
    size: 0,
    limit: 0,
    dropped: 0,
    failure: undefined,
    waiting: new Set(),
    opening: undefined,
  };
  registry.slots[slot] = s;
  // To know the zones of the senders also if the interfaces cannot be listed later.
  if (s.six) interfaces();
  const at = named(host);
  const through = named(from);
  if (!family || typeof at !== "string" || typeof through !== "string") {
    s.settled = true;
    if (!family || typeof at !== "string") s.result = at === NO_SUCH_INDEX ? UNAVAILABLE : INVALID;
    else s.result = through === NO_SUCH_INDEX ? -UNAVAILABLE : -INVALID;
    return slot;
  }
  s.socket = dgram.createSocket({ type: s.six ? "udp6" : "udp4", reuseAddr: shared, lookup });
  s.settle = (result) => {
    if (s.settled) return;
    s.settled = true;
    s.result = result;
    s.opening?.();
    s.opening = undefined;
  };
  s.socket.on("error", (e) => {
    if (s.closed) return;
    if (!s.settled) {
      s.settle(code(e));
    } else if (CODES[e?.code] !== 7 && e?.code !== "ECONNREFUSED") {
      // Errors of earlier sends that come back while receiving say nothing about receiving.
      s.failure = e;
      wake(s);
    }
  });
  s.socket.on("listening", () => {
    if (s.closed) {
      s.socket.close();
      return;
    }
    try {
      s.limit = resize(s.socket, receiveBuffer);
      if (s.socket.getSendBufferSize() < SEND_BUFFER) s.socket.setSendBufferSize(SEND_BUFFER);
      if (broadcast) s.socket.setBroadcast(true);
      if (from !== "") {
        try {
          s.socket.setMulticastInterface(through);
        } catch (e) {
          s.settle(-code(e));
          return;
        }
      }
      s.socket.setMulticastTTL(hops);
      s.socket.setMulticastLoopback(loopback);
      s.settle(OK);
    } catch (e) {
      s.settle(code(e));
    }
  });
  s.socket.on("message", (data, info) => {
    if (s.closed) return;
    const cost = data.length + OVERHEAD;
    if (s.size + cost > s.limit && s.size > 0) {
      s.dropped++;
      return;
    }
    s.queue.push(data, info);
    s.size += cost;
    wake(s);
  });
  try {
    s.socket.bind({ address: at, port, exclusive: true });
  } catch (e) {
    s.settle(code(e));
  }
  return slot;
}

/** Sets the receive buffer to `wanted`, or to the largest that the system accepts. */
function resize(socket, wanted) {
  const granted = () => (linux ? socket.getRecvBufferSize() / 2 : socket.getRecvBufferSize());
  if (wanted === 0) return granted();
  const set = (n) => {
    try {
      socket.setRecvBufferSize(n);
      return true;
    } catch {
      return false;
    }
  };
  if (!set(wanted)) {
    let low = granted();
    let high = wanted;
    while (high - low > 4096) {
      const middle = Math.floor((low + high) / 2);
      if (set(middle)) low = middle;
      else high = middle;
    }
  }
  return granted();
}

export function waitBound(registry, slot, signal) {
  const s = registry.slots[slot];
  if (s.settled || signal?.aborted) return undefined;
  return new Promise((resolve) => {
    s.opening = () => {
      signal?.removeEventListener("abort", s.opening);
      resolve();
    };
    signal?.addEventListener("abort", s.opening, { once: true });
  });
}

export function opened(registry, slot) {
  const s = registry.slots[slot];
  if (s.result === OK) {
    const { address, port } = s.socket.address();
    registry.host = plain(address);
    registry.port = port;
  }
  return s.result;
}

export function join(registry, slot, group, through) {
  const s = registry.slots[slot];
  const [address, zone, more] = group.split("%");
  if (more !== undefined || (zone !== undefined && (!s.six || !zone))) return INVALID;
  const at = named(group);
  if (!net.isIP(address) || at === undefined || net.isIPv6(address) !== s.six) return INVALID;
  if (at === NO_SUCH_INDEX) return UNAVAILABLE;
  try {
    if (s.six) s.socket.addMembership(address, zone === undefined ? undefined : `::${at.slice(at.indexOf("%"))}`);
    else s.socket.addMembership(address, through === "" ? undefined : through);
    return OK;
  } catch (e) {
    return e?.code === "EINVAL" ? INVALID : code(e);
  }
}

export const receiveBuffer = (registry, slot) => registry.slots[slot].limit;

export function claim(registry, slot) {
  registry.slots[slot].claimed = true;
  return registry.slots[slot].serial;
}

export function abandon(registry, slot) {
  const s = registry.slots[slot];
  if (s !== undefined && !s.claimed) shut(registry, s);
}

// ---- Receiving ----

/** An address as `resolve` and the test network write it: IPv4 on an IPv6 socket as IPv4, and no
 * IPv4 notation in any other IPv6 address (`::0.1.0.2` is `::1:2`). */
function plain(address) {
  if (address.includes("%")) return sender(address);
  const parts = /^::(ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  if (parts === null) return address;
  if (parts[1] !== undefined) return address.slice(7);
  const [a, b, c, d] = parts.slice(2).map(Number);
  const high = a * 256 + b;
  return `::${high === 0 ? "" : `${high.toString(16)}:`}${(c * 256 + d).toString(16)}`;
}

function wake(s) {
  if (s.waiting.size === 0) return;
  // All of them: one that is interrupted before it runs would otherwise swallow the wake-up.
  const waiting = [...s.waiting];
  s.waiting.clear();
  for (const resolve of waiting) resolve();
}

export function take(registry, slot, serial) {
  const s = find(registry, slot, serial);
  if (s === undefined) return CLOSED;
  if (s.head < s.queue.length) {
    const data = s.queue[s.head];
    const info = s.queue[s.head + 1];
    s.queue[s.head] = s.queue[s.head + 1] = undefined;
    s.head += 2;
    if (s.head === s.queue.length) {
      s.queue.length = 0;
      s.head = 0;
    } else if (s.head > 2048 && s.head * 2 > s.queue.length) {
      s.queue.splice(0, s.head);
      s.head = 0;
    }
    s.size -= data.length + OVERHEAD;
    registry.data = data;
    registry.host = s.six ? plain(info.address) : info.address;
    registry.port = info.port;
    return OK;
  }
  if (s.failure !== undefined) {
    const e = s.failure;
    s.failure = undefined;
    return code(e);
  }
  return WAIT;
}

export function takenData(registry) {
  const data = registry.data;
  registry.data = undefined;
  return data;
}
export const takenHost = (registry) => registry.host;
export const takenPort = (registry) => registry.port;

export function waitDatagram(registry, slot, serial, signal) {
  const s = find(registry, slot, serial);
  if (s === undefined || s.head < s.queue.length || s.failure !== undefined || signal?.aborted) return undefined;
  return new Promise((resolve) => {
    const finish = () => {
      s.waiting.delete(finish);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    s.waiting.add(finish);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

// ---- Sending ----

/** `node:dgram` tells how a send ended only through a callback. */
export const sendNow = () => WAIT;

export function sendLater(registry, slot, serial, data, host, port) {
  const s = find(registry, slot, serial);
  if (s === undefined) return CLOSED;
  const family = familyOf(host);
  const at = named(host);
  if (family === 0 || (family === 6 && (!s.six || at === undefined))) return INVALID;
  if (at === NO_SUCH_INDEX) return UNREACHABLE;
  return new Promise((resolve) => {
    try {
      const to = s.six && family === 4 ? `::ffff:${host}` : at;
      s.socket.send(data, port, to, (e) => resolve(e ? code(e) : OK));
    } catch (e) {
      resolve(code(e));
    }
  });
}

export function resolve(registry, slot, serial, host) {
  const s = find(registry, slot, serial);
  if (s === undefined) return "closed|";
  const family = familyOf(host);
  if (family === 4) return `found|${host}`;
  if (family === 6 && s.six) {
    const at = withZone(host, ({ name, index }) => (isZone(name) ? name : (index ?? name)));
    if (at !== undefined) return `found|${at === NO_SUCH_INDEX ? host : at}`;
  }
  if (host.includes(":") || host.includes("%")) return "missing|";
  return new Promise((done) => {
    dns.lookup(host, { family: s.six ? 0 : 4 }, (e, address) => {
      if (!e) done(`found|${plain(address)}`);
      // EINVAL: too long for a name, or not one that can be written as such.
      else if (["ENOTFOUND", "EAI_NONAME", "EAI_NODATA", "EINVAL"].includes(e.code)) done("missing|");
      else done(`failed|${e.code}`);
    });
  });
}

// ---- Losses ----

// Node exposes the user-space queue only. The kernel may have dropped more.
export const countsLosses = () => false;

export function lost(registry, slot, serial) {
  const s = find(registry, slot, serial);
  return s === undefined ? -1 : Math.min(0x7fffffff, s.dropped);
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
  s.opening?.();
  s.opening = undefined;
  try {
    s.socket?.close();
  } catch {
    // It never got as far as being open.
  }
  s.queue = [];
  s.head = 0;
  wake(s);
}
