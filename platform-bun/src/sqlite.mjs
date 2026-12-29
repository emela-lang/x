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

// Reads the words of the statement that `db.query` runs, the first in the text, one with each call.
// Skips whitespace, comments and the empty statements before it.
function reader(text) {
  const token = /[ \t-\r\uFEFF]+|--[^\n]*|\/\*[\s\S]*?\*\/|(;|[\w$\u0080-\uFFFF]+)/y;
  let started = false;
  return () => {
    let match;
    while ((match = token.exec(text))) {
      if (match[1] === undefined || (match[1] === ";" && !started)) continue;
      started = true;
      return match[1].toLowerCase();
    }
  };
}

function isPragma(text) {
  const word = reader(text);
  let first = word();
  if (first === "explain") {
    first = word();
    if (first === "query" && word() === "plan") first = word();
  }
  return first === "pragma";
}

// What a statement does with the transaction of the connection: `begin`, `commit` or `rollback`, or
// undefined if it leaves it open. `end` is a `commit`, and `rollback to` goes back to a savepoint.
function transactionStep(text) {
  const word = reader(text);
  const first = word();
  if (first === "end") return "commit";
  if (first !== "rollback") return first === "begin" || first === "commit" ? first : undefined;
  let next = word();
  if (next === "transaction") next = word();
  return next === "to" ? undefined : first;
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

// The transaction that BunSqliteTransaction began on a connection and has yet to end: the id of that
// handler, and whether SQLite has closed the transaction by itself (`insert or rollback`). SQLite
// would then keep what the task still writes, and let another task begin a transaction, which the
// `commit` or `rollback` of the first task would end.
const begun = new WeakMap();

// Each BunSqliteTransaction has an id that no other text has, so that no statement of the program
// is taken for one of the handler.
export const newId = () => crypto.randomUUID();

// The comment by which the handler marks its statements, with its id.
const MARK = /\/\* BunSqliteTransaction ([0-9a-f-]{36}) \*\//;

// Runs a statement, and notes if SQLite closed the transaction. It does so only as a statement
// fails: a transaction that a statement ends without failing was ended by the program.
function noting(db, run) {
  const transaction = db.inTransaction ? begun.get(db) : undefined;
  try {
    return run();
  } catch (e) {
    if (transaction !== undefined && !db.inTransaction) transaction.closed = true;
    throw e;
  }
}

// Runs a statement of the program.
function runOwn(db, run) {
  if (begun.get(db)?.closed) throw new Error("cannot execute - no transaction is active");
  return noting(db, run);
}

// Runs a statement of the handler with this id. What it does is read from the statement: a handler
// of Sql in between may have changed it (`begin immediate`, or a savepoint in its place).
function runStep(db, id, statement) {
  const step = transactionStep(statement.text);
  const transaction = begun.get(db);
  if (step === "begin") {
    // The message of SQLite when it has not closed the transaction.
    if (transaction !== undefined) throw new Error("cannot start a transaction within a transaction");
    const count = changes(db, statement);
    begun.set(db, { id, closed: false });
    return count;
  }
  if (step === undefined || transaction?.id !== id) return runOwn(db, () => changes(db, statement));
  if (step === "rollback") {
    // This ends it also when it fails. SQLite refuses a `rollback` of what it has rolled back by
    // itself, but that is no failure.
    begun.delete(db);
    return transaction.closed ? 0 : changes(db, statement);
  }
  // After a `commit` that fails, a `rollback` comes.
  const count = noting(db, () => changes(db, statement));
  begun.delete(db);
  return count;
}

export function query(db, json) {
  return outcome(() =>
    runOwn(db, () => {
      const [statement, params] = prepare(db, JSON.parse(json));
      return "[" + statement.all(...params).map(row).join(",") + "]";
    }),
  );
}

export function execute(db, json) {
  return outcome(() => {
    const s = JSON.parse(json);
    const mark = MARK.exec(s.text);
    if (mark === null) return String(runOwn(db, () => changes(db, s)));
    // Without the id, the text is the same each time, as `db.query` keeps the statements it made.
    return String(runStep(db, mark[1], { ...s, text: s.text.replace(MARK, "") }));
  });
}

export function batch(db, json) {
  return outcome(() =>
    runOwn(db, () => {
      const statements = JSON.parse(json);
      // It would end the transaction or savepoint of the batch, and what comes after it would stay
      // although the batch fails.
      const step = statements.map((s) => transactionStep(s.text)).find((s) => s === "commit" || s === "rollback");
      if (step !== undefined) throw new Error(`cannot ${step} within a batch`);
      return JSON.stringify(db.transaction(() => statements.map((s) => changes(db, s)))());
    }),
  );
}

export const ok = (o) => o.ok;
export const result = (o) => o.value;
