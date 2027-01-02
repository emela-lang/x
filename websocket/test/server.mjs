// A small WebSocket server on `node:http` for the tests of SystemWebSocket. It listens on a free
// port of 127.0.0.1 and, on each connection:
//
// - sends `hello` first when the path is `/hello`, refuses the handshake with 403 at `/refuse`,
//   and never answers it at `/silent`
// - echoes each text and binary message
// - answers the text `close <code> <reason>` by closing with that code and reason
// - answers the text `drop` by destroying the socket without a close
// - answers the text `burst <n>` by sending `0` to `n - 1`
// - pings the client after each message, to see that the host answers by itself
//
// Only unfragmented frames are read, which is what the clients send. A socket that the client
// ends is ended too, so that `openSockets` counts only the connections the client keeps open.

import http from "node:http";
import crypto from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function frame(opcode, payload) {
  const len = payload.length;
  const head =
    len < 126
      ? Buffer.from([0x80 | opcode, len])
      : len < 65536
        ? Buffer.from([0x80 | opcode, 126, len >> 8, len & 0xff])
        : Buffer.concat([Buffer.from([0x80 | opcode, 127]), bigLength(len)]);
  return Buffer.concat([head, payload]);
}

function bigLength(len) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(len));
  return b;
}

function closeFrame(code, reason) {
  const body = Buffer.alloc(2 + Buffer.byteLength(reason));
  body.writeUInt16BE(code, 0);
  body.write(reason, 2);
  return frame(0x8, body);
}

/** Reads the complete frames at the start of `buf`; returns them and the bytes left over. */
function parse(buf) {
  const frames = [];
  let at = 0;
  for (;;) {
    if (buf.length - at < 2) break;
    const opcode = buf[at] & 0x0f;
    const masked = (buf[at + 1] & 0x80) !== 0;
    let len = buf[at + 1] & 0x7f;
    let p = at + 2;
    if (len === 126) {
      if (buf.length < p + 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length < p + 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    const mask = masked ? buf.subarray(p, p + 4) : undefined;
    if (masked) p += 4;
    if (buf.length < p + len) break;
    const payload = Buffer.from(buf.subarray(p, p + len));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    frames.push({ opcode, payload });
    at = p + len;
  }
  return [frames, buf.subarray(at)];
}

function serve(socket, path) {
  const sockets = this;
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  socket.on("error", () => {});
  socket.on("end", () => socket.end());
  let pending = Buffer.alloc(0);
  let closing = false;
  if (path === "/hello") socket.write(frame(0x1, Buffer.from("hello")));
  socket.on("data", (chunk) => {
    const [frames, rest] = parse(Buffer.concat([pending, chunk]));
    pending = rest;
    for (const { opcode, payload } of frames) {
      if (opcode === 0x8) {
        if (!closing) socket.write(frame(0x8, payload));
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        socket.write(frame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) continue;
      const text = opcode === 0x1 ? payload.toString("utf8") : undefined;
      if (text?.startsWith("close ")) {
        const [, code, ...reason] = text.split(" ");
        closing = true;
        socket.write(closeFrame(Number(code), reason.join(" ")));
      } else if (text === "drop") {
        socket.destroy();
        return;
      } else if (text?.startsWith("burst ")) {
        const n = Number(text.slice(6));
        for (let i = 0; i < n; i++) socket.write(frame(0x1, Buffer.from(String(i))));
      } else {
        socket.write(frame(opcode, payload));
      }
      socket.write(frame(0x9, Buffer.from("ping")));
    }
  });
}

/** Starts a server, and resolves with it once it listens. */
export function start() {
  const sockets = new Set();
  const server = http.createServer((_, res) => {
    res.writeHead(426).end();
  });
  server.on("upgrade", (req, socket) => {
    if (req.url === "/silent") {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      socket.on("end", () => socket.end());
      socket.resume();
      return;
    }
    if (req.url === "/refuse") {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const accept = crypto
      .createHash("sha1")
      .update(req.headers["sec-websocket-key"] + GUID)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    serve.call(sockets, socket, req.url);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, sockets }));
  });
}

/** The URL of the server, with `path`. */
export const url = (s, path) => `ws://127.0.0.1:${s.server.address().port}${path}`;

/** How many connections that asked for a handshake the server has open, answered or not. */
export const openSockets = (s) => s.sockets.size;

/** Stops the server and destroys the sockets it still has. */
export function stop(s) {
  for (const socket of s.sockets) socket.destroy();
  s.server.close();
}
