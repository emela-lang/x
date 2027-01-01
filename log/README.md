# log

サーバーの動作記録と，手元のデバッグに使うログ．書き方はそのままで，1 行に 1 件の JSON と，端末で読む形を切り替える．

```emela
import Log
import Log.{ConsoleLogger, Info, JsonLines, Logger, field}
import Std.Http
import Std.Http.Request
import Std.Http.Request.{Request}
import Std.Http.Response
import Std.Http.Response.{Response}
import Std.Platform.{Platform}

fn route(req: Request) -> Response uses { Logger } {
  Request.segments(req) match {
    ["users", name] -> {
      Log.info("loaded", [field("name", name), field("rows", 3)])
      Response.new(200, name)
    }
    _ -> Response.new(404, "")
  }
}

@entry(Http.serve)
pub fn app(req: Request) -> Response {
  with Platform(), ConsoleLogger(format: JsonLines, min: Info) {
    Log.request(req, || route(req))
  }
}
```

ヘッダー `x-request-id: req-A` を付けて `/users/alice` を呼ぶと，標準出力に次の 2 行が出る．`Log.request` はリクエストが終わるたびに 1 行を書き，途中で書いたログにも同じ `request_id` を付ける．

```jsonl
{"time":"2027-01-01T12:44:53.379Z","level":"info","message":"loaded","request_id":"req-A","name":"alice","rows":3}
{"time":"2027-01-01T12:44:53.380Z","level":"info","message":"request","request_id":"req-A","method":"GET","path":"/users/alice","status":200,"ms":1}
```

`ConsoleLogger(format: Log.Terminal, min: Log.Debug)` に変えると，標準エラーに読みやすい形で出る．時刻は UTC である．

```text
12:44:53.957 INFO  loaded  request_id=req-A name=alice rows=3
12:44:53.959 INFO  request  request_id=req-A method=GET path=/users/alice status=200 ms=1
```

[実行例](src/main.emel) は，この 2 つを環境変数 `LOG_FORMAT` で切り替える HTTP サーバーである．このディレクトリで次のどちらかを実行し，別の端末から `curl http://127.0.0.1:8080/users/alice` で呼ぶ．`/fail` はエラー，`/panic` は欠陥で終わる．

```sh
emela run --target js                  # 端末で読む形
LOG_FORMAT=json emela run --target js  # JSON
```

## 関数と handler

| 関数 | 使いどころ |
|---|---|
| `Log.debug(message, fields)` | 調べるための細かい記録 |
| `Log.info(message, fields)` | ふだんの動作 |
| `Log.warn(message, fields)` | 続けられたが，気にしておきたいこと |
| `Log.err(message, fields)` | 失敗．`error` は予約語なので，名前にできない |
| `Log.field(name, value)` | 項目を作る．値は `Encode` を持つ型なら何でもよい |
| `Log.request(req, f)` | HTTP のリクエスト 1 件を処理する `f` を呼び，終わり方を記録する |

項目がないときも `[]` を渡す．ログを書く関数には `uses { Logger }` が付き，どこにどう書くかは `with` に並べる handler が決める．

| handler | 動作 |
|---|---|
| `ConsoleLogger(format:, min:)` | 重要度が `min` 以上のものを，1 件 1 行で書く．`Clock` と `Console` を使う |
| `Fields(fields)` | 内側で書いたログのすべてに項目を付ける |
| `TestLogger(entries:)` | 書いたものを `State[List[Entry]]` に順にためる |

`Fields` は，`ConsoleLogger` の内側の，別の `with` に書く．1 つの `with` に並べると，後の handler が前の handler を置き換えるので，`ConsoleLogger` は使われない（`main` や `app` では，コンパイルエラーになる）．

```emela
with Log.Fields([field("job", "import")]) {
  Log.info("started", [])
  Log.info("finished", [field("rows", 120)])
}
```

```text
12:44:54.494 INFO  started  job=import
12:44:54.494 INFO  finished  job=import rows=120
```

ほかの場所に書くには，`Logger` の handler を自分で書く．操作は `write(entry)` の 1 つで，`Entry` の `level`，`message`，`fields` と，`Field` の `name`，`value` を読める．

## 出力の決まり

- 項目は，外側の `Fields`，内側の `Fields`，呼び出しに書いたものの順に並ぶ．同じ名前が重なったら，最後のものだけを書く．値が `None` の項目は書かない
- `JsonLines` は標準出力に書く．先頭はいつも `time`，`level`，`message` である．この 3 つと同じ名前の項目は `fields.time` のように書くので，1 行の中でキーは重ならない
- `Terminal` は標準エラーに書くので，プログラムの標準出力と混ざらない．項目の名前と文字列の値は，空のときと，半角の空白，`"`，`=`，制御文字を含むときだけ，JSON の文字列として引用符で囲む．`message` を囲むのは，制御文字を含むときだけである．端末を操作する文字は `\u001b` のように書く

## リクエストの記録

| 終わり方 | 重要度 | `message` | 項目 |
|---|---|---|---|
| 500 未満の応答 | `Info` | `request` | `status` |
| 500 以上の応答 | `Error` | `request` | `status` |
| エラー，欠陥 | `Error` | `request failed` | `cause` |
| 中断（外側の `Task.timeout` など） | `Warn` | `request interrupted` | なし |

どの行にも `request_id`，`method`，`path`，かかったミリ秒 `ms` が付く．応答，エラー，欠陥は，そのまま呼び出し元に返る．

- `request_id` は，ヘッダー `x-request-id` が 1〜128 文字の，空白を含まない表示できる ASCII なら，その値になる．それ以外のときは，乱数から 16 桁の 16 進数を作る．途中のログに `request_id` という名前の項目を自分で付けると，その行ではそちらが残る
- クエリ文字列，ヘッダー，本文は書かない．`x/redacted` の `Redacted` を項目に渡すと，コンパイルエラー（E3302）になる．ただし `cause` には，エラーの `Show` が出す文字列がそのまま載る
- `Http.serve` は，失敗の原因を自分でも標準エラーに 1 行書く．JSON ではないので，標準出力とまとめて読むと混ざる
- `Http.serve` が `app` を呼ばずに返す 405 と 400 は，記録に残らない
- プログラムが異常終了すると，終わりの行は残らない．native と wasm では，スタックがあふれたときもこうなる
- Emela 0.30.0 の wasm の `Console` は，本文と改行を別々に書く．`wasmtime serve` で同時に処理すると，まれに 2 件が 1 行になる．js では起きない

## テスト

`TestLogger` を使うと，時刻や表示の形によらず，何を書いたかを比べられる．

```emela
import Log
import Log.{Entry, Info, TestLogger, field}
import Std.State.{State}

@test
fn loaded() {
  with entries = State([]) {
    with TestLogger(entries:) { Log.info("loaded", [field("rows", 3)]) }
    assert entries.get() == [Entry(Info, "loaded", [field("rows", 3)])]
  }
}
```

## 依存して使う

emela 0.30.0 以降で使う．公開前のソースを隣の `log` ディレクトリから使う例を示す．公開版を使うときは `[replace]` の指定を外す．

```toml
[dependencies]
"github.com/emela-lang/x/log" = "v0.1.0"

[replace]
"github.com/emela-lang/x/log" = { path = "../log" }
```

`emela pome install` の後，`import Log` で使える．

## std に入れる前に決めること

- `Log.request` を `Log` に置くか，HTTP の側に置くか
- 作った `request_id` を，応答のヘッダーや次に呼ぶサービスに渡せるようにするか
- JSON のキー（`time`，`level`，`message`）の名前を変えられるようにするか
- ファイルや外部のサービスに書く handler をどこに置くか
