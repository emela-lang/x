# websocket

WebSocket のクライアント．effect `WebSocket` と，JS の host の `WebSocket` を使う `SystemWebSocket`，テスト用の `TestWebSocket` を持つ．

std に WebSocket が入るまでの試作（[emela-lang/emela#715](https://github.com/emela-lang/emela/issues/715)）．`SystemWebSocket` は JS の target だけで動く．どの target でも動く純 Emela の版は，`Std.Tcp` が WASM と native で使えるようになってから．

```emela
import Std.Console.{Console}
import Std.Process.{Process}
import WebSocket.{WebSocket, SystemWebSocket, Text, Binary, ConnectFailed, Closed}

fn greet(url: String) -> String fails ConnectFailed | Closed uses { WebSocket } {
  ws <- WebSocket
  conn = ws.connect(url)
  ws.send(conn, Text("hello"))
  reply = ws.receive(conn)
  ws.close(conn, 1000, "")
  reply match {
    Text(text:) -> text
    Binary(..)  -> "(bytes)"
  }
}

fn main() {
  with Process, SystemWebSocket {
    console <- Console
    console.print_line(greet("wss://echo.websocket.org"))
  }
}
```

## effect

| 操作 | 中身 |
|---|---|
| `connect(url: String) -> Connection fails ConnectFailed` | `ws://` か `wss://` に接続し，handshake が済んでから返る |
| `send(conn: Connection, message: Message) -> () fails Closed` | `Text(text)` か `Binary(data)` を送る．閉じた接続と，`close` を呼んだ後の接続では `Closed` |
| `receive(conn: Connection) -> Message fails Closed` | 届いた順に 1 つ返す．まだ届いていなければ待つ（suspend）．閉じた後も，それまでに届いたものを返してから `Closed` |
| `close(conn: Connection, code: Int, reason: String) -> ()` | 閉じ始めて，相手を待たずに返る．閉じた接続には何もしない |

`send_text(conn, text)` と `send_binary(conn, data)` は `send` の短い書き方．

- `ConnectFailed(url, message)`：URL が読めない，名前が引けない，断られた，TLS，WebSocket の handshake でない応答．`message` は host の説明
- `Closed(code, reason)`：相手が閉じたときは相手の code と reason，こちらが `close` したときは渡した code と reason，close なしで切れたときは 1006 と空の reason
- `close` の code は 1000 か 3000〜4999，reason は UTF-8 で 123 byte まで．それ以外は defect
- 1 つの接続で `receive` を同時に 2 つ待つのは defect．`with` の外に持ち出した `Connection` を使うのも defect

## handler

| handler | 中身 |
|---|---|
| `SystemWebSocket` | JS の global の `WebSocket`（Node.js 22 以降，Bun，Deno，ブラウザ）．release で，開いたまま残っている接続を 1000 で閉じる |
| `TestWebSocket` | `State[TestServer]` の server を相手にする．どの操作もその場で終わり，suspend しない |

- `SystemWebSocket` で `connect` を待っている fiber を中断すると接続をやめ，socket を閉じる．開いた後，fiber が先へ進む前に中断されたとき（`Task.race` で負けたときなど）も閉じる．release は，まだ開いていない socket も閉じる．`receive` を中断しても，届いたメッセージは次の `receive` に残る
- 開く前に閉じた socket の TCP の接続はすぐに閉じる．ただし Node.js の fetch（undici）はその後，同じ server へ何も送らない待機中の接続を 1 本張り，keep-alive の期限で閉じる（Node.js 24 ではすぐ，22 では約 4 秒後）．これは undici の接続の pool のもので，公開の API からは早く閉じられない．プロセスが終わるのは妨げない
- ping には host が自分で pong を返し，プログラムには見せない
- 待っていない間に届いたメッセージは host 側に届いた順に溜め，`receive` が取り出す．溜める数に上限はない

### TestWebSocket

```emela
(reply, server) = State.run(WebSocket.echo_server(), || {
  with TestWebSocket { greet("wss://example.com") }
})
assert reply == "hello"
assert server.connections.map(|c| c.sent) == [[Text("hello")]]
```

`TestServer` は次の 3 つを持つ．

- `accept: fn(String) -> Option[List[Reply]]`：URL を受け取り，接続した直後に送るものを返す．`None` なら `ConnectFailed`
- `respond: fn(String, Message) -> List[Reply]`：URL と，クライアントが送ったメッセージを受け取り，返すものを返す
- `connections: List[TestConnection]`：開いた順の接続．それぞれ `url`，送られたメッセージ `sent`，まだ受け取られていない `pending`，`state`（`Open`，`ClosedByClient(code, reason)`，`ClosedByServer(code, reason)`）を持つ

`Reply` は `Send(message)` か `Close(code, reason)`．`receive` は `pending` の先頭を取り，`Close` ならそこで閉じて `Closed` になる．開いている接続で `pending` が空のときの `receive` は永遠に待つことになるので defect．`echo_server()` は，すべて受け入れて送られたものをそのまま返す server．

## 決めたこと

- **ping/pong はプログラムに見せない．** WHATWG の `WebSocket` が見せないので，host に任せるしかない．Discord などはアプリケーションの層で heartbeat を送るので，困らない
- **受信は host 側の列に溜め，上限を設けない．** WHATWG の `WebSocket` には読むのを止める口がないので，上限を設けても，溜まりすぎたときにできるのは捨てるか閉じるかだけになる．どちらも黙ってメッセージを失うので，試作では溜めておき，呼ぶ側が `receive` し続ける形にした
- **JS の target だけ．** `targets = ["js"]`．WASM と native では `@external` が足りず build できない
- **接続は opaque な id．** `TestWebSocket` でも同じ `Connection` を使えるように，host のオブジェクトではなく id にした．`SystemWebSocket` は id を `Std.Tcp` と同じ registry で引き，別の `with` の接続を見分ける

## 依存して使う

```sh
emela pome add github:emela-lang/x/websocket
```

```toml
[external]
allow = ["github.com/emela-lang/x/websocket"]
```

## テスト

`emela test` は `TestWebSocket` のテストと，`test/server.mjs` が 127.0.0.1 に立てる小さな WebSocket server に `SystemWebSocket` でつなぐテストを走らせる．外のネットワークは使わない．
