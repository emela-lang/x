# platform-bun

Bun で動かす Emela のアプリのための handler．Bun の組み込み機能だけを使い，npm の package には依存しない．`Std.Platform` はそのまま Bun で動くので，この Pome は足りない handler だけを持つ．

```emela
import Std.Http
import Std.Http.Request.{Request}
import Std.Http.Response.{Response}
import Std.Platform.{Platform}
import Bun.Sqlite.{BunSqlite, BunSqliteTransaction}

@entry(Http.serve)
pub fn app(request: Request) -> Response {
  with Platform(), BunSqlite(path: "app.db"), BunSqliteTransaction() { route(request) }
}
```

## 動かす

```sh
EMELA_JS_HOST=bun emela run      # src/main.emel の sample（SQLite にメモを置く）
EMELA_JS_HOST=bun emela test
```

`EMELA_JS_HOST` で emela が使う host を Bun にする．Node で走らせると `bun:sqlite` が読めずに落ちる．

## handler

| handler | effect | 中身 |
|---|---|---|
| `BunSqlite(path)` | `Sql`（x/sql） | `bun:sqlite`．`with` ごとに接続を開き，終わるときに閉じる．`:memory:` は `with` ごとに新しい空の database |
| `BunSqliteTransaction` | `Transaction`（x/sql） | 前に並べた `BunSqlite` に `begin`，`commit`，`rollback` を流す |

- 接続は `with` ごとに別になる．HTTP サービスでは request ごとに別の接続になるので，ある request の transaction に，別の request の文が混ざらない
- `bun:sqlite` の呼び出しはその場で終わり，suspend しない．他の接続が transaction を開いている間の書き込みは，待たずに `SqlError`（`database is locked`）になる．読み込みは通り，commit される前の値が見える．transaction は短くし，中で他のものを待たない
- 1 つの接続で開ける transaction は 1 つだけ．`BunSqliteTransaction` が始めた transaction を，SQLite が途中で自分から閉じたとき（`insert or rollback` など）は，始めたタスクが `commit` か `rollback` で終えるまで，その接続のほかの文は，次の `begin` も含めて `SqlError` になる．プログラムが自分で `begin` を送って始めた transaction は，SQLite の動きのままになる
- `BunSqliteTransaction` の `commit` と `rollback` は，別の `BunSqliteTransaction` が始めた transaction を終わらせない．1 つの接続をいくつかのタスクで使うときは，タスクごとに `BunSqliteTransaction` を開く
- `batch` の中に，transaction や savepoint を始める文と終える文（`begin`，`commit`，`end`，`rollback`，`savepoint`，`release`）は書けない．1 つでもあれば，どの文も動かさずに `SqlError` にする
- `BunSqlite` は，`BunSqliteTransaction` の文を，中に付けたコメントで見分ける．間に `Sql` の handler を置いて文を書き換えるときは，このコメントを残す
- 整数は桁を失わずに返る（`safeIntegers`）．2^53 を超える整数を引数に渡すと桁を失う
- BLOB は `Std.Dynamic` の `Binary`（`Std.Bytes`）で読み書きする．host との間は JSON なので，`Binary` の引数と BLOB の列は `{"blob": "<hex>"}` にして運び，host 側で `Uint8Array` に戻して bind する

## 依存して使う

```sh
emela pome add github:emela-lang/x/platform-bun
emela pome add github:emela-lang/x/sql
```

```toml
[external]
allow = ["github.com/emela-lang/x/platform-bun"]
```
