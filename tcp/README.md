# tcp

`hello\n` の 6 バイトを送り，`echo: hello\n` の 12 バイトを受け取る．この例は同じプログラムの中で TCP の待ち受けと接続を行う．ポートに 0 を指定するので，空いている番号を OS が選ぶ．

このディレクトリで次のどちらかを実行すると，`echo: hello` と表示して終了する．Emela 0.30.0 以降と，JS には Node.js，native には C コンパイラが要る．

```sh
emela run --target js
emela run --target native
```

別の Pome から使うときは次のように書く．[実行例](src/main.emel) は同じ Pome の中から読むので，モジュール名が `Lib` になる．

```emela
import Std.Bytes.{Bytes}
import Std.Cause.{Cause}
import Std.Console.{Console}
import Std.Process.{Process}
import Std.Task.{Task}
import Tcp
import Tcp.{SystemTcp}

fn main() {
  with Process(), SystemTcp() {
    console <- Console
    Tcp.with_listener("127.0.0.1", 0, Tcp.options(), |listener| {
      at = listener.address()
      _ = Task.both(
        || listener.serve(
          4,
          |conn| {
            conn.read_line(32) match {
              Some(line) -> conn.write(Bytes.encode_utf8("echo: #{line}\n"))
              None       -> ()
            }
          },
          |_, cause| console.print_error_line(Cause.to_string(cause)),
        ),
        || {
          Tcp.with_connection(at.host, at.port, Tcp.options(), |client| {
            client.write(Bytes.encode_utf8("hello\n"))
            client.finish()
            reply = client.read_line(32)
            assert reply == Some("echo: hello")
            console.print_line(reply.or(""))
          })
          listener.stop()
        },
      )
    })
  }
}
```

## 待ち受けと接続

`with SystemTcp() { … }` は 3 つの effect を提供する．接続を開く側は `TcpConnect`，待ち受ける側は `TcpListen` を使う．どちらで開いた接続にも `TcpStream` を使う．たとえば 4 バイトの要求を読んで返事を書く関数には `uses { TcpStream }` だけでよい．

| 関数 | 動作 |
|---|---|
| `Tcp.with_listener(host, port, options, body)` | `Listener` を渡して `body` を実行し，抜けると待ち受けを止める |
| `Tcp.with_connection(host, port, options, body)` | `Connection` を渡して `body` を実行し，抜けると接続を閉じる |
| `Tcp.listen(host, port)`，`Tcp.connect(host, port)` | 既定の設定で開く．自分で `stop` または `close` する |
| `listener.address()` | 待ち受け中の `Address(host: String, port: Int)`．ポート 0 なら選ばれた番号が分かる |
| `listener.accept()` | 次の接続を `Some(conn)` で返す．待ち受けを止めると `None` |
| `conn.closing(body)` | 受け取った接続で `body` を実行し，抜けると閉じる |
| `listener.serve(limit, handle, on_failure)` | 同時に最大 `limit` 件を処理する．各 `handle(conn)` が終わり次第その接続を閉じる |
| `listener.stop()` | 待ち受けを止める．すでに受け取った接続は使い続けられる |
| `conn.local()`，`conn.peer()` | それぞれ自分と相手のアドレスを返す |
| `Tcp.to_string(address)` | `127.0.0.1:7000` や `[::1]:7000` の形で表示する |

例の `serve(4, …)` では 4 件の処理が続いている間，5 件目を受け取るのを待つ．`handle` が失敗したり `panic` したりすると，その接続を閉じてから `on_failure(conn, cause)` を呼び，他の接続の処理を続ける．閉じた後も `conn.peer()` と `conn.local()` でアドレスを調べられる．`on_failure` が終わるまで，その接続は同時処理数に含まれる．

`accept` または `on_failure` 自身が `panic` した場合は，他の接続の処理を中断し，原因を `serve` の呼び出し元に伝える．

`stop()` の後，処理中の接続がすべて終わると `serve` が返る．終了に期限を設けるときは `Task.timeout` などで `serve` を中断すると，処理中の接続も閉じる．

`Listener` と `Connection` は不透明な型で，比較したり，接続の一覧を `List` や `Map` に保存したりできる．`with_listener`，`with_connection`，`closing` は失敗や中断でも後始末をする．手で `accept` したときはすぐに `closing` で囲む．`with SystemTcp()` を抜けると，残っている接続と待ち受けをすべて閉じる．別の `SystemTcp` から操作するのはプログラムの誤りである．

### アドレスと設定

- 待ち受け先は数値の IPv4，IPv6 または `localhost`（`127.0.0.1`）と，0〜65535 のポートを指定する．`0.0.0.0` は全 IPv4 インターフェース，`::` は IPv6 と IPv4 の両方で待ち受ける．手元で試すときは `127.0.0.1` か `::1` を使う．
- 接続先にはホスト名も使える．ポートは 1〜65535．`localhost` は最初に `127.0.0.1`，次に `::1` を試す．他の名前で複数の候補がある場合，JS は Node.js の接続処理を使う．native は候補を順に試し，次の候補が残っていれば約 250 ms で切り替える．
- IPv6 のホストには角括弧を付けない．リンクローカルアドレスには `%インターフェース名` を付けられる．使える名前と番号は OS による．IPv4 から `::` に来た接続のアドレスは IPv4 で返す．
- `Tcp.options().with_backlog(64).with_keep_alive(30)` で，受け取りを待つ接続の上限と，無通信の接続に確認を始めるまでの秒数を指定する．既定値は 511 件と 60 秒．秒数 0 で確認を止める．実際の上限と確認の間隔は OS による．小さい書き込みを遅らせないように `TCP_NODELAY` を使う．native の待ち受けでは `SO_REUSEADDR` を使う．

## 読み書き

TCP はバイトの列を運ぶ．1 回の `write` が数回の `read` に分かれることも，複数回の `write` がまとまることもある．受信済みのバイトは接続ごとにまとめて保持するので，たとえば最初に `read_line` で長さを読み，続けて `read_exact` でその長さのデータを読める．

| 関数 | 動作 |
|---|---|
| `conn.read(max)` | 1〜`max` バイトを `Some(Bytes)` で返す |
| `conn.read_exact(n)` | ちょうど `n` バイトを待って返す．`n` が 0 なら，終端でも読み取らずに `Some(Bytes.empty())` を返す |
| `conn.read_until(delimiter, max)` | 区切りの `Bytes` までを読み，区切りを除いて返す．区切りの手前は最大 `max` バイト |
| `conn.read_line(max)` | LF の手前を UTF-8 の `String` として返す．LF の直前の CR は上限に数え，戻り値からは除く |
| `conn.write(data)` | `Bytes` をすべてホストに渡すまで待つ．相手の受信完了は保証しない |
| `conn.finish()` | それまでの送信に続けて送信側だけを閉じる．相手からの返事は読める |
| `conn.close()` | 両方向を閉じる．繰り返してもよい |

`conn.read_until(Bytes.encode_utf8("END"), 2)` では，区切りの前に 2 バイトまで置ける．`abc` が届くと，この範囲に `END` が始まる可能性がないので，続きや切断を待たずに `LineTooLong` となる．その後も `read_exact(3)` で `abc` を読める．`abE` や `abEN` なら続きが届くまで待ち，`abEND` が揃うと `ab` を返す．`abEN` で相手が送信を終えた場合は `ConnectionClosed` になり，4 バイトとも残る．

- 相手が送信を終え，残りがなければ，`read_exact(0)` を除く読み取りは `None` を返す．空行は `Some("")` である．4 バイトを待っている間に 3 バイトで終われば `ConnectionClosed` になる．その 3 バイトは `read_exact(3)` で読める．
- 読み取りの待ち時間は，`with SystemClock { … }` の中で `Task.timeout(1000, || conn.read_line(80))` のように指定できる．外側の `None` は 1 秒の時間切れ，`Some(None)` は受信の終わりである．待っている間に中断しても，届いたバイトは次の読み取りに残る．読み取りが時間切れと同時に終わると，`Task.timeout` は `None` を返し，読んだバイトを捨てることがある．それも残すには，時間を切らずに読むタスクから `Queue` に入れる．
- 1 本の接続を同時に読めるのは 1 つのタスクだけである．読み取りと書き込みは並行できる．複数の書き込みは順に送る．待ち行列にある書き込みを中断すると取り消す．送信を始めた分は中断後も送信を続けるので，再送すると重複し得る．
- 相手の読み取りが遅いときは書き込みも待つ．JS は通常 64 KiB 以上を受信するとソケットからの取り込みを止める．`read_exact` や `read_until` がさらに多くを必要とする間は受信を続ける．native は読み取り時にソケットから取り込む．大きなデータを扱うときは，必要な上限を決めるか `read` で分けて読む．
- 送信途中の `close` や相手の切断で，未送信分は失われ得る．最後までやり取りするときは `finish` で送信を終え，`None` まで読んでから閉じる．

### エラー

| エラー | 状況 |
|---|---|
| `InvalidAddress`，`AddressInUse`，`AddressUnavailable` | 待ち受け先が不正，使用中，または手元にない |
| `HostNotFound`，`ConnectionRefused`，`Unreachable` | 接続先の名前や数値アドレスが不正，接続の拒否，または宛先に届かない |
| `PermissionDenied` | OS が接続や待ち受けを許さない |
| `ConnectionClosed(peer:)` | 接続を閉じた，相手からリセットされた，読み取りの途中で受信が終わった，または `finish` の後に書いた |
| `LineTooLong(max:)` | 区切りの手前が上限を超えた．読み取らずに残す |
| `InvalidText` | 行が正しい UTF-8 でない．その行は読み取ってある |
| `TcpFailure(message:)` | 接続先のポートが範囲外，またはその他のホストの失敗 |

`read` の上限，`serve` の同時処理数，`backlog` は 1 以上とする．区切りは空にできない．`read_exact` の長さ，`read_until` と `read_line` の上限，および keep-alive の秒数は 0 以上とする．これらに反すると `panic` になる．

## ネットワークを使わないテスト

`with SystemTcp() { … }` の代わりに `Tcp.with_test_network(2, || { … })` で囲むと，同じプログラムの中で待ち受けと接続を試せる．この場合 `read(10)` は一度に最大 2 バイトを返す．`read_exact(5)` は 5 バイトを待つ．テスト用の受信待ちは通常 65,536 バイトで書き手を止める．もっと長いデータを読み手が待っているときは，必要な量まで通す．

`localhost` を除くホスト名は `127.0.0.1` として扱い，末尾が `.invalid` の名前は `HostNotFound` にする．`conn.reset()` はリセット，`conn.cut()` は双方に知らせず通信が止まる場合を再現する．`TestClock` と組み合わせれば，実時間を待たずに期限切れを試せる．

実機のハンドルとテスト用のハンドルを混ぜると `panic` になる．別々の `with_test_network` は同じ番号を割り当てることがある．最初のテストから `conn` や `listener` を返して次のテストに渡すと，別の接続を操作し得る．各テストの中で開いて閉じ，外へは受信した値などを返す．

## 測定

Linux のループバックで同じ C クライアントを使い，各条件を 3 回測った中央値．Emela 0.29.2，Node.js 22.23.5，GCC 15.2．比較対象は C の `poll` と Node.js の `node:net` で書いたサーバー．

| サーバー | 64 バイトの往復（µs） | 受信（MB/s） | 送信（MB/s） | 1 並列（接続/s） | 16 並列（接続/s） |
|---|---:|---:|---:|---:|---:|
| native | 38.2 | 8399 | 4947 | 16410 | 33450 |
| C | 36.9 | 6032 | 5869 | 14192 | 48107 |
| JS | 30.7 | 1337 | 1542 | 5986 | 7500 |
| Node.js | 40.1 | 2626 | 3976 | 10578 | 20073 |

往復は 1,000 回試した後の 20,000 回の中央値．送受信は 64 KiB ずつ計 256 MiB．接続は 1,000 回試した後，接続して 1 バイトを往復して閉じるまでを計 10,000 回繰り返した．ネットワークを経由する場合の値は，経路や相手の処理によって変わる．

別に，同じ回数で 61 バイトの末尾に区切りの `END` を付けた 64 バイトを送り，`read_until` で読んで区切りごと返す場合も測った．往復の中央値は native が 38.5 µs，JS が 31.6 µs だった．

## 今後

TLS と WASM は対象外である．`Std.Tcp` の接続とは型が異なる．

## テスト

```sh
emela fmt --check
emela check
emela test --target js
emela test --target native
```

## 依存して使う

`Pome.toml` に依存とホスト関数の許可を書く．公開前のソースを隣の `tcp` ディレクトリから使う例を示す．公開版を使うときは `[replace]` の指定を外す．

```toml
[dependencies]
"github.com/emela-lang/x/tcp" = "v0.1.0"

[replace]
"github.com/emela-lang/x/tcp" = { path = "../tcp" }

[external]
allow = ["github.com/emela-lang/x/tcp"]
```

`emela pome install` の後，`import Tcp` と `import Tcp.{SystemTcp}` で使える．`SystemTcp` は `ProcessHost` があるプログラムから呼ぶ．
