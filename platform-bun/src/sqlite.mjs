// Host functions for BunSqlite (sqlite.emel), on `bun:sqlite`. Statements come as JSON
// (`{"text": ..., "params": [...]}`), and each call gives an outcome: `ok` and the result as JSON,
// or the message of the error SQLite threw.
//
// JSON has no bytes, so a BLOB goes both ways as `{"blob": "<hex>"}`: a parameter of that form is
// bound as a Uint8Array, and a BLOB in a row (a Uint8Array from bun:sqlite) is written so. SQLite
// gives no other value that is an object, so the form cannot be mistaken for another value.

import { Database } from "bun:sqlite";

export function open(path) {
  // safeIntegers: integers come back as BigInt, so that no digit is lost on the way to Emela.
  return new Database(path, { create: true, strict: true, safeIntegers: true });
}

export function close(db) {
  db.close();
}

// A row as JSON, by hand: JSON.stringify cannot write a BigInt.
function value(v) {
  if (v === null) return "null";
  // JSON has no infinity: a number beyond the range of a Float is read as one.
  if (v === Infinity) return "9e999";
  if (v === -Infinity) return "-9e999";
  if (typeof v === "bigint" || typeof v === "number") return String(v);
  if (typeof v === "string") return JSON.stringify(v);
  if (v instanceof Uint8Array) return JSON.stringify({ blob: toHex(v) });
  throw new Error(`bun:sqlite gave a value Emela cannot read: ${typeof v}`);
}

function toHex(bytes) {
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex;
}

function fromHex(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return bytes;
}

// A parameter as bun:sqlite binds it: `{"blob": "<hex>"}` as a Uint8Array, the others as they are.
const param = (p) => (p !== null && typeof p === "object" && typeof p.blob === "string" ? fromHex(p.blob) : p);

function row(r) {
  return "{" + Object.entries(r).map(([k, v]) => JSON.stringify(k) + ":" + value(v)).join(",") + "}";
}

function outcome(run) {
  try {
    return { ok: true, value: run() };
  } catch (e) {
    return { ok: false, value: String(e?.message ?? e) };
  }
}

// Read just the first words, skipping empty statements, whitespace and comments.
function isPragma(text) {
  const token = /[ \t-\r\uFEFF]+|--[^\n]*|\/\*[\s\S]*?\*\/|(;|[\w$\u0080-\uFFFF]+)/y;
  function word() {
    let match;
    while ((match = token.exec(text))) {
      if (match[1]) return match[1].toLowerCase();
    }
  }
  let first = word();
  while (first === ";") first = word();
  if (first === "explain") {
    first = word();
    if (first === "query" && word() === "plan") first = word();
  }
  return first === "pragma";
}

function checkCount(expected, received) {
  if (expected !== received) {
    throw new Error(`SQLite query expected ${expected} values, received ${received}`);
  }
}

// Called without arguments, bun:sqlite runs a statement with the values bound to it before, which
// `db.query` keeps with the text; so the count is checked here, with the message bun:sqlite has for
// a wrong count of one or more.
function prepare(db, s) {
  // A PRAGMA takes no parameters and can change the connection as soon as it is prepared.
  if (s.params.length > 0 && isPragma(s.text)) checkCount(0, s.params.length);
  const statement = db.query(s.text);
  checkCount(statement.paramsCount, s.params.length);
  return [statement, s.params.map(param)];
}
const changes = (db, s) => {
  const [statement, params] = prepare(db, s);
  return Number(statement.run(...params).changes);
};

// The connections on which BunSqliteTransaction began a transaction that it has yet to end. SQLite
// can close one by itself (`insert or rollback`). It would then keep what the task still writes,
// and let another task begin a transaction, which the `commit` or `rollback` of the first task
// would end.
const begun = new WeakSet();

// `begin`, `commit` or `rollback` if `s` is exactly the statement of BunSqliteTransaction for it.
const transactionWord = (s) =>
  s.params.length === 0
    ? /^(begin|commit|rollback) \/\* BunSqliteTransaction \*\/$/.exec(s.text)?.[1]
    : undefined;

// For a statement of the program.
function checkActive(db) {
  if (begun.has(db) && !db.inTransaction) throw new Error("cannot execute - no transaction is active");
}

export function query(db, json) {
  return outcome(() => {
    checkActive(db);
    const [statement, params] = prepare(db, JSON.parse(json));
    return "[" + statement.all(...params).map(row).join(",") + "]";
  });
}

export function execute(db, json) {
  return outcome(() => {
    const s = JSON.parse(json);
    const word = transactionWord(s);
    if (word === undefined) checkActive(db);
    if (word === "begin" && begun.has(db)) {
      // The message of SQLite when it has not closed the transaction.
      throw new Error("cannot start a transaction within a transaction");
    }
    // A `rollback` ends it also when it fails. After a `commit` that fails, a `rollback` comes.
    // SQLite refuses a `rollback` of what it has rolled back by itself, but that is no failure.
    if (word === "rollback" && begun.delete(db) && !db.inTransaction) return "0";
    const count = changes(db, s);
    if (word === "begin") begun.add(db);
    if (word === "commit") begun.delete(db);
    return String(count);
  });
}

export function batch(db, json) {
  return outcome(() => {
    checkActive(db);
    const statements = JSON.parse(json);
    return JSON.stringify(db.transaction(() => statements.map((s) => changes(db, s)))());
  });
}

export const ok = (o) => o.ok;
export const result = (o) => o.value;
