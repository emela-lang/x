# udp

4 バイトの `ping` を同じマシンのもう一つのソケットへ送り，受け取ったデータをそのまま返す．
ポートに `0` を指定すると，OS が空いている番号を選ぶ．
このディレクトリで次のどちらかを実行すると `ping` が 1 行出る．相手側の準備は要らない．

```sh
emela run --target js
emela run --target native
```

[実行例](src/main.emel) はこの Pome 自身の `Lib` を使う．別の Pome から使う場合は次のように `Udp` を import する．

```emela
import Std.Bytes.{Bytes}
import Std.Console.{Console}
import Std.Process.{Process}
import Std.Task.{Task}
import Udp
import Udp.{SystemUdp}

fn main() {
  with Process(), SystemUdp() {
    console <- Console
    Udp.with_socket("127.0.0.1", 0, Udp.options(), |server| {
      Udp.with_socket("127.0.0.1", 0, Udp.options(), |client| {
        reply = Task.timeout(2000, || {
          client.send(Bytes.encode_utf8("ping"), server.address())
          request = server.receive()
          server.send(request.data, request.from)
          client.receive()
        })
        reply match {
          Some(packet) -> console.print_line(packet.data.decode_utf8().or("?"))
          None         -> console.print_error_line("timeout")
        }
      })
    })
  }
}
```

## ソケットとデータグラム

通信する関数の effect は `Udp`．実際に通信する処理を `with SystemUdp() { ... }` で囲む．
js は Node.js の `node:dgram`，native は macOS と Linux のソケットを使う．

| 呼び出し | 結果 |
|---|---|
| `Udp.with_socket(host, port, options, body)` | `body` に `Socket` を渡し，終了時に閉じる．失敗や中断のときも閉じる |
| `Udp.bind(host, port)` | 既定値で開く．設定を渡すときは `udp <- Udp` で得た `udp.bind(host, port, options)` を使う |
| `sock.address()` | 実際に割り当てられた `Address(host: String, port: Int)` |
| `sock.resolve(host, port)` | 名前または IP アドレスを送信先の `Address` に直す |
| `address.to_string()` | `127.0.0.1:9000`，`[::1]:9000` の形の文字列 |
| `sock.send(data, to)` | `Bytes` を 1 個のデータグラムとして OS に渡す．相手が受け取ったかは分からない |
| `sock.receive()` | 到着順に 1 個を丸ごと取り出し，`Datagram(data: Bytes, from: Address)` を返す．まだ届いていなければ待つ |
| `sock.receive_buffer()` | OS が割り当てた受信バッファの大きさをバイト数で返す．Linux では管理用の領域を含む `SO_RCVBUF` の値を 2 で割る |
| `sock.lost()` | 開いてから観測した破棄数 `Losses(count: Int, exact: Bool)` |
| `sock.close()` | 待っている受信を `SocketClosed` で終わらせる．繰り返し呼べる |

送信できる長さは 0 から 65,507 バイト（`import Udp.{MAX_SIZE}`）．IPv6 も同じ上限を使う．
空のデータグラムも 1 個として届く．届くまでに抜け，重複，順序の入れ替わりがあり得る．
同じソケットで複数の受信が待っているとき，1 個を渡す相手は 1 つだけで，どのタスクが受け取るかは決まらない．
`Task.timeout(1000, || sock.receive())` は 1 秒待つ．待機中に中断したときは，次の受信でデータグラムを取り出せる．
受信が時間切れと同時に終わると，`Task.timeout` は `None` を返し，受け取った 1 個を捨てることがある．それも残すには，時間を切らずに受信するタスクから `Queue` に入れる．
native では `ENOBUFS` が続くと 1 ミリ秒おきに最大 1,000 回再送し，それでも送れなければ `UdpFailure(message: "send failed: ENOBUFS")` で失敗する．
送信の中断時には，すでに OS に渡ったデータグラムが届くことがある．

`Socket` は不透明な値で，`Map` やレコードに入れられる．`SystemUdp` はスコープを抜けるときに残ったソケットも閉じる．
開いた `SystemUdp` の外や別のハンドラーでソケットを操作すると defect になる．

## アドレス

- 待ち受けは数値の IPv4，IPv6 と `localhost`（`127.0.0.1`）を受け付ける．ポートは 0 から 65,535．`0.0.0.0` はすべての IPv4，`::` は IPv6 と IPv4 で待つ
- 送信先は数値の IP アドレスと 1 から 65,535 のポート．IPv4 の各部分に先頭のゼロは付けられない．IPv6 に埋め込んだ IPv4 も同じである．数字とドットだけの文字列は，IPv4 アドレスになっていなければ（`010.0.0.1`，`10.1` など），`resolve` でも `HostNotFound` になる．名前で送るときは，ループの外で一度 `sock.resolve(name, port)` を呼び，戻り値を繰り返し使える．
- `localhost` の解決結果は IPv4 ソケットで `127.0.0.1`，IPv6 ソケットで `::1` である．ただし，`::ffff:127.0.0.1` などの IPv4 射影アドレスに開いたソケットでは `127.0.0.1` になる．ほかの名前は OS の検索結果の先頭を使う
- IPv6 は角括弧を付けずに書く．リンクローカルの宛先には `fe80::1%en0` のようにインターフェイスを付ける．`Address` 同士の比較は文字列とポートが同じかどうかで決まる．`resolve` は IPv6 の連続するゼロを省略し，IPv4 射影アドレスは IPv4 の形に直す．
- `%` に続くゾーンが数字だけなら，常にインターフェイス番号を表す．例えば `%2` は，名前が `2` のインターフェイスがあっても番号 2 を指す．番号は 1 から 4,294,967,295 までで，先頭にゼロは付けられない
- ゾーンに使える名前は UTF-8 で 1 から 15 バイトである．数字だけの名前，`%`，`/`，`:`，空白（Unicode の White_Space），制御文字（U+0000〜U+001F，U+007F〜U+009F）を含む名前は使えない
- `SystemUdp` が返すアドレスは，`resolve` の結果も受信元も，ゾーンをインターフェイスの名前で書く．名前が ASCII の英数字と `.`，`_`，`-` だけではないときと，数字だけのときは，番号で書く．js では，インターフェイスの一覧を一度も取れないと番号が分からない．そのときは，名前が数字だけか `%` を含むならゾーンを付けず，ほかの名前はそのまま書く
- `InvalidAddress` はアドレスやポートの書き方，`HostNotFound` は名前の解決，`AddressInUse` はアドレスの重複，`AddressUnavailable` は使えないローカルアドレス，`PermissionDenied` は権限，`Unreachable` は宛先に届く経路の問題を表す
- `DatagramTooLarge(size:)` は上限か OS や経路の制限を超えた送信，`SocketClosed` は閉じた後の操作，`UdpFailure(message:)` はそのほかの失敗．以前の送信先から返った `ECONNREFUSED` を受信時に見つけた場合は，次のデータグラムを待ち続ける

## 受信バッファとマルチキャスト

`Udp.options().with_receive_buffer(4_194_304).with_shared_port()` のように必要なものを選ぶ．

| 設定 | 動作 |
|---|---|
| `with_receive_buffer(bytes)` | 1 バイト以上を要求する．既定は OS の設定．OS の上限で小さくなることがある |
| `with_shared_port()` | 共有を指定したソケット同士で同じポートを使う．native は macOS で `SO_REUSEPORT`，Linux で `SO_REUSEADDR`，js は `reuseAddr` |
| `with_broadcast()` | ブロードキャストの送信を許可する．受信だけなら指定しなくてよい |
| `with_group(group, through)` | 受信するグループに参加する．同じ 2 つの文字列を繰り返し渡しても参加は 1 回．閉じると脱退する |
| `with_multicast_from(through)` | マルチキャスト送信に使うインターフェイスを選ぶ |
| `with_multicast_hops(hops)` | TTL またはホップ数を 0 から 255 で指定する．既定は 1 |
| `without_multicast_loopback()` | 送ったマルチキャストを自分のマシンに戻さない |

IPv4 は `with_group("239.1.2.3", "127.0.0.1")` のように受信側のアドレスを指定する．空文字列なら OS が選ぶ．
IPv6 は `with_group("ff02::1%en0", "")` のようにグループにインターフェイスを付ける．送信側は `with_multicast_from("::%en0")` の形で選ぶ．ゾーンの無いアドレスは `InvalidAddress` になる．
ポートを共有したとき，ユニキャストをどれが受け取るかは OS が決める．
要求するバッファの大きさやホップ数が範囲外のときは defect になる．

### 何が数えられるか

例えば 100 個送り，受信が 98 個，`lost()` が `Losses(count: 1, exact: False)` なら，このソケットで確認できた破棄は 1 個だけである．残り 1 個がどこで消えたかは分からない．

| 実行先 | 数えるもの |
|---|---|
| Linux の native | `SO_MEMINFO` が取れた場合はカーネルがこのソケットで数えた破棄数．取れなければ 0 と `exact: False` |
| macOS の native | 0 と `exact: False` |
| js | JS の受信キューがいっぱいで破棄した分だけ．OS の破棄は数えられず，`exact: False` |

js のキューは `receive_buffer()` の大きさを目安に，1 個当たりデータ長に 256 バイトを足して数える．空のキューには最初の 1 個を入れる．
破棄数の上限は 2,147,483,647 で，上限に達すると `exact` は `False` になる．
Linux の native では，前回より小さい値を観測したときも上限に達したとみなす．読み取りの間にカウンターが一周して前回以上の値に戻ると，その一周は検出できない．
`exact: True` でも，送信側や途中の経路で消えた分は含まない．センサーのデータに連番があれば，欠番と併せて調べる．

## ネットワークを使わずに試す

`Udp.with_test_network(fate, body)` は同じ `Udp` effect に対し，メモリ内で通信するハンドラーを開く．
`fate` には `Passing(index:, from:, to:, data:)` が渡る．`index` の型は `Int64` で，この仮想ネットワーク全体で 0 から数えた送信順を表す．
`Arrives` はそのまま届け，`Lost` は捨て，`Twice` は 2 回届ける．`Late(count: 2)` は後続の 2 個が送られた後に届ける．
[再送の試験](test/network_test.emel) では最初の 2 個を捨て，`TestClock` で 2 秒後に応答を受け取る．

- 名前は数値の IP アドレスと `localhost` を扱う．末尾が `.255` の IPv4 をブロードキャストとみなす．ネットワークインターフェイスや経路は再現しない．ゾーンの番号は番号のまま扱う．IPv6 のマルチキャストグループはゾーンを除いて比較する
- 空の受信バッファには最初の 1 個が入る．長さを最低 1 バイトとして計算し，入らない分だけを `lost()` に数える．`Lost` で捨てた分は含まない
- `Socket` は同じ `with_test_network` の中で使い切る．例えば 1 回目に開いた `sock` を 2 回目の `with_test_network` に渡さない．別々の仮想ネットワークで番号とアドレスなどが一致すると区別できない

## 仕組みと計測

受信の待機と取り出しを分けた．native ではソケットが読み取り可能になるまで待ち，js ではキューに届くまで待つ．
送信元の文字列はデータグラムごとに渡す．native は直前と送信元が同じなら，数値からの変換結果を再利用する．

Linux の IPv4 ループバックで，同じ C の送信側から 1,400 バイトを送った．受信バッファの要求は 4 MiB．
64 バイトの往復は 1,000 回の予備実行後に 20,000 回測り，これを 3 回繰り返した．表は各回の中央値の中央の値である．

| 受信側 | 1 秒間に送った 50,000 個の受信数 | 1 秒間に送った 100,000 個の受信数 | 64 バイトの往復 |
|---|---:|---:|---:|
| native | 50,000 | 100,000 | 35.44 µs |
| js | 50,000 | 95,964 | 28.15 µs |
| C | 50,000 | 100,000 | 25.99 µs |
| Node.js | 50,000 | 100,000 | 40.95 µs |

各送信ペースで 1 回の観測値であり，別の環境や長時間の実行で同じ数を受信できる保証はない．
js が 95,964 個受け取った回の `lost()` は `Losses(count: 0, exact: False)` だった．
1,380 バイトを毎秒 2,000 個ずつ 2 秒間送り，16 進文字列でファイルに書く試験では，js と native の両方で全 4,000 個の連番と内容が一致した．

## 今後

接続先を固定する UDP，開いたままのグループ変更，WASM には対応していない．

## テスト

```sh
emela fmt --check
emela check
emela test --target js
emela test --target native
```

ポート `0` とループバックを使う．IPv6，ループバックでのマルチキャスト，ワイルドカードへの一時的な bind が必要である．

## 依存して使う

公開後は `emela pome add github:emela-lang/x/udp` で追加できる．
ホスト関数を使うため，利用側の `Pome.toml` の `[external]` でこの Pome を許可する．

```toml
[dependencies]
"github.com/emela-lang/x/udp" = "v0.1.0"

[external]
allow = ["github.com/emela-lang/x/udp"]
```

公開前に試すときは，利用側の Pome と `udp` が同じ親ディレクトリにある場合，次の指定を足して `emela pome install` を実行する．

```toml
[replace]
"github.com/emela-lang/x/udp" = { path = "../udp" }
```
