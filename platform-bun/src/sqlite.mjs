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

// The words of the statement that `db.query` runs, the first in the text, in lower case. Skips
// comments and the empty statements before it. A name in quotes is a word with its quotes.
function* words(text) {
  const token =
    /[ \t-\r\uFEFF]+|--[^\n]*|\/\*[\s\S]*?\*\/|(;|[\w$\u0080-\uFFFF]+|"[^"]*"|'[^']*'|`[^`]*`|\[[^\]]*\])/y;
  let started = false;
  let match;
  while ((match = token.exec(text))) {
    const word = match[1];
    if (word === ";" && started) return;
    if (word === undefined || word === ";") continue;
    started = true;
    yield word.toLowerCase();
  }
}

function isPragma(text) {
  const [first, second, third, fourth] = words(text);
  if (first !== "explain") return first === "pragma";
  return (second === "query" && third === "plan" ? fourth : second) === "pragma";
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

// The transaction that a BunSqliteTransaction began on a connection, until it ends: the id of the
// handler, and whether SQLite has closed the transaction by itself (`insert or rollback`). SQLite
// would then keep what the task still writes, so nothing else runs until the handler has ended it.
const begun = new WeakMap();

// Each BunSqliteTransaction has an id of its own.
export const newId = () => crypto.randomUUID();

// The comment by which a BunSqliteTransaction marks its statements, with its id.
const MARK = /\/\* BunSqliteTransaction ([0-9a-f-]{36}) \*\//;

// Which of `begin`, `commit` and `rollback` a statement of a BunSqliteTransaction is, and the id of
// the handler; undefined for a statement of the program. It is read from the statement, as a handler
// of Sql in between may have changed it: `begin immediate`, or `rollback to` a savepoint, which ends
// nothing.
function handlerStep(text) {
  const all = words(text);
  const first = all.next().value;
  const step = first === "end" ? "commit" : first;
  if (step !== "begin" && step !== "commit" && step !== "rollback") return undefined;
  const id = MARK.exec(text)?.[1];
  if (id === undefined || (step === "rollback" && [...all].includes("to"))) return undefined;
  return { step, id };
}

// Runs a statement, and notes if the transaction ended with it.
function noting(db, run) {
  const transaction = begun.get(db);
  try {
    const result = run();
    if (!db.inTransaction) begun.delete(db);
    return result;
  } catch (e) {
    // Only as a statement fails, SQLite closes the transaction by itself.
    if (transaction !== undefined && !db.inTransaction) transaction.closed = true;
    throw e;
  }
}

// Runs a statement of the program.
function runOwn(db, run) {
  if (begun.get(db)?.closed) throw new Error("cannot execute - no transaction is active");
  return noting(db, run);
}

// Runs a statement of a BunSqliteTransaction.
function runStep(db, { step, id }, run) {
  const transaction = begun.get(db);
  if (step === "begin") {
    // The message of SQLite, which allows it if it has closed the transaction.
    if (transaction !== undefined) throw new Error("cannot start a transaction within a transaction");
    run();
    begun.set(db, { id, closed: false });
  } else if (transaction !== undefined && transaction.id !== id) {
    // A task that is interrupted after its `commit` went through may still send a `rollback`, and
    // another task may have begun a transaction by then.
    throw new Error(`cannot ${step} - another BunSqliteTransaction began the transaction`);
  } else if (step === "rollback") {
    // This ends it also when it fails. SQLite refuses a `rollback` of what it has rolled back by
    // itself, but that is no failure.
    begun.delete(db);
    if (!transaction?.closed) run();
  } else {
    // After a `commit` that fails, a `rollback` comes.
    noting(db, run);
  }
}

// Not with `db.query`, which would keep a statement for each id.
function runOnce(db, text) {
  const statement = db.prepare(text);
  try {
    statement.run();
  } finally {
    statement.finalize();
  }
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
    const step = handlerStep(s.text);
    if (step === undefined) return String(runOwn(db, () => changes(db, s)));
    checkCount(0, s.params.length);
    runStep(db, step, () => runOnce(db, s.text));
    return "0";
  });
}

// The statements that begin or end a transaction or a savepoint. In a batch, they could end the one
// that the batch runs in, and what comes after them would stay although the batch fails.
const CONTROL = new Set(["begin", "commit", "end", "rollback", "savepoint", "release"]);

export function batch(db, json) {
  return outcome(() =>
    runOwn(db, () => {
      const statements = JSON.parse(json);
      for (const s of statements) {
        const [word] = words(s.text);
        if (CONTROL.has(word)) throw new Error(`cannot run ${word} within a batch`);
      }
      return JSON.stringify(db.transaction(() => statements.map((s) => changes(db, s)))());
    }),
  );
}

export const ok = (o) => o.ok;
export const result = (o) => o.value;
