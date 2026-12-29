# gzip

gzip（RFC 1952），zlib（RFC 1950），ヘッダーのない DEFLATE（RFC 1951）の圧縮と展開を，`Bytes` を受けて `Bytes` を返す純粋な関数として持つ．

```emela
import Std.Bytes.{Bytes}
import Gzip
import Gzip.{Default}

fn main() {
  data = Bytes.hex("4100ff")
  packed = Gzip.compress(data, Default)
  assert Gzip.decompress(packed, limit: 3) == data
}
```

`41 00 ff` は 3 バイトなので，`limit: 2` なら `TooLarge(limit: 2)` で失敗する．展開するときは，結果の大きさの上限を必ず渡す．小さい入力から大きい結果ができるためだ．1 MB の 0 は，gzip で 1 kB ほどになる．

## 関数

| 関数 | すること |
|---|---|
| `compress(data, level)` | gzip に圧縮する |
| `decompress(data, limit)` | gzip を展開する |
| `compress_with_header(data, level, header)` | ファイルの名前，コメント，更新時刻，extra field を付けて gzip に圧縮する |
| `header(data)` | gzip のヘッダーを読む．中身は展開しない |
| `compress_zlib(data, level)`，`decompress_zlib(data, limit)` | zlib．HTTP の `Content-Encoding: deflate`，PNG，Git のオブジェクトの形 |
| `compress_zlib_with_dictionary(data, level, dictionary)`，`decompress_zlib_with_dictionary(data, limit, dictionary)` | 辞書を使う zlib |
| `compress_raw(data, level)`，`decompress_raw(data, limit)` | ヘッダーもチェックサムもない DEFLATE．ZIP の中のファイルの形 |

展開する関数は `InvalidData` か `TooLarge` で，`header` は `InvalidData` で失敗する．圧縮は失敗しない．

```emela
import Std.Bytes.{Bytes}
import Std.Instant.{Instant}
import Gzip.{Best, Header}
import Gzip

fn archive(name: String, modified: Instant, data: Bytes) -> Bytes {
  header = Header(name: Some(name), comment: None, modified: Some(modified), extra: Bytes.empty())
  Gzip.compress_with_header(data, Best, header)
}
```

`level` は，どれだけ手間をかけて小さくするか．どれで圧縮しても，展開すれば元に戻る．

| `Level` | すること |
|---|---|
| `Stored` | 圧縮しない．元より少し大きくなる |
| `Fast` | 繰り返しを少しだけ探す |
| `Default` | 速さと大きさの両方を考え，1 か所で最大 32 個の候補を調べる |
| `Best` | もっと多くの場所を探す．短い繰り返しばかりのデータでは，1 MB に数秒かかることがある |

## 上限

- 結果が `limit` バイトを超えると `TooLarge(limit)` で失敗する．32 KiB 展開するごとに確かめるので，上限を超えて作るのは多くても 32 KiB
- 上限を渡さずに展開する関数はない．あると，危ない方が短く書けてしまう．信用できるデータには大きい数を渡す

## エラー

`InvalidData(reason, offset)` の `offset` は，おかしいと分かったバイトの位置．`show()` は `the data ends before it is complete (at byte 120)` のような文になる．

| `reason` | いつ |
|---|---|
| `Truncated` | データが途中で終わっている |
| `BadHeader(message)` | gzip や zlib のヘッダーではないか，ヘッダーが決まりに合わない |
| `BadBlock(message)` | 圧縮したデータが DEFLATE の決まりに合わない |
| `BadChecksum`，`BadSize` | 展開した結果が，データに付いている CRC-32（zlib では Adler-32）や大きさと合わない |
| `TrailingData` | 終わりの後ろにまだ何かある．`offset` はその始まり |
| `NeedsDictionary(id)` | 渡していない辞書か，渡したのと違う辞書が要る．`id` は要る辞書の Adler-32 |

## 知っておくこと

- gzip のファイルは，圧縮したもの（member）をいくつ並べてもよい（`cat a.gz b.gz`）．`decompress` は全部を展開してつなぎ，`limit` とは合わせた大きさを比べる．`header` は最初の 1 つを読む
- member の間と最後にある 0 は読み飛ばす．テープやディスクのブロックを埋めた跡だからだ．末尾に `1f` だけが残ると，次の member の目印 `1f 8b` の途中で切れたとみなして `Truncated` で失敗する．ほかのものが続いていれば `TrailingData` で失敗する．`gzip` コマンドは警告を出して捨てるが，ここでは捨てたことを伝えられない．続きがあると分かっているなら，`data.slice(0, offset)` をもう一度渡す
- 圧縮した結果は，データと `level` だけで決まる．名前や時刻は `compress_with_header` に渡したものだけを書く．どのターゲットでも同じバイト列になるが，この Pome の版が変われば変わりうる
- 名前とコメントは UTF-8 で書く．RFC は Latin-1 と決めているが，`gzip` コマンドはファイル名のバイトをそのまま書き，今はそれが UTF-8 である．読むときは，UTF-8 でなければ Latin-1 として読む
- 時刻は秒までで，1970 年から 2106 年まで．1970 年の最初の 1 秒は時刻の指定なしと同じになる．その外の時刻，U+0000 を含む名前やコメント，65535 バイトを超える `extra` を `compress_with_header` に渡すと defect になる
- zlib のヘッダーが指定するウィンドウより遠くを参照するデータは `BadBlock` にする（[RFC 1950，2.2](https://www.rfc-editor.org/rfc/rfc1950.html#section-2.2)）
- 辞書は，データに出てきそうなバイト列．最後の 32 KiB だけが使われるので，よく出るものを後ろに置く．辞書なしで圧縮したデータは，辞書を渡しても展開できる
- `decompress_raw` は，壊れたデータから，エラーにならずに違う結果を返すことがある．チェックサムがないためだ

## 仕組み

- 純粋な Emela で書いていて，host に依存しない．データも結果も，全体をメモリに置く
- 圧縮は，前の 32 KiB から同じ並びを探し，65535 バイトごとにブロックに分ける．各ブロックは，そのまま置く，決まった符号を使う，自前の符号を使う，の 3 通りの大きさをビットまで計算して，一番小さいものを書く
- 自前の符号は package-merge で作る．符号の長さは 15 ビットまでという制限の中で，一番短くなる
- CRC-32 と Adler-32 は `github.com/Allianaab2m/crc-emela` を使う．4 MiB の CRC-32 を 3 回測った中央値は JS 33 ms，WASM 38 ms，native 14 ms で，この Pome のために表引きのループを書いて測った 35 ms，39 ms，15 ms とほぼ同じだった
- `Gzip.Inflate`，`Gzip.Deflate`，`Gzip.Huffman`，`Gzip.Symbols` は中で使うもので，この Pome の API ではない

### 大きさと速さ

x86-64 の Linux，emela 0.29.2，Node 22.23.5，Wasmtime 49.0.3 で測った．大きさはバイト，速さは圧縮前のデータを 1 秒に何 MB 処理したか（1 MB は 100 万バイト）で，圧縮 / 展開の順に並べた．`Default` で 1 回往復して元に戻ることを確かめた後，各 5 回の中央値を取った．起動とファイルの読み書きは含めない．

| 入力 | 元の大きさ | `gzip -n -6` | `Default` | JS | WASM | native |
|---|---:|---:|---:|---:|---:|---:|
| 仕様書 | 860417 | 262035 | 265521 | 8.35 / 20.99 | 11.32 / 27.76 | 17.93 / 53.78 |
| 32 ビットの小数 | 1048576 | 357509 | 356152 | 5.89 / 18.4 | 8.32 / 22.31 | 16.91 / 47.66 |
| 乱数 | 1048576 | 1048754 | 1048676 | 9.53 / 21.85 | 12.63 / 30.84 | 29.13 / 58.25 |

- 仕様書は `emela-lang/spec` の `c84ce13` で，`spec/` 以下の 31 ファイルを `git ls-tree -r` の順につないだもの
- 小数は `i` が 0 から 262143 までの `(i % 4096) / 1024 + floor(i / 4096) / 10000` を，単精度のリトルエンディアンで並べたもの
- 乱数は Python 3.14 の `random.Random(20261226).randbytes(1048576)`
- 比較には GNU gzip 1.14 を使った．

## 今後

- 少しずつ受け取って展開する，圧縮する（streaming）
- 辞書を使う，ヘッダーのない DEFLATE（WebSocket の permessage-deflate）
- 終わりの後ろに別のデータが続くことを前提に，結果と終わりの位置を返す展開（Git の pack，大きさの書かれていない ZIP）

## テスト

```sh
emela test --target js
emela test --target wasm
emela test --target native
```

- 上の試験は，CI では Linux の emela 0.29.2 で，手元では macOS の 0.29.3 で通した．
- 別に Linux の native で，Python 3.14 の `zlib`，`gzip` と GNU gzip 1.14 が作った 9777 件を展開し，元のバイト列と照合した．圧縮レベル 0〜9，ウィンドウのビット数 9〜15，メモリレベル 1〜9，5 通りの strategy を含む．この Pome で作った 8820 件も Python で元に戻り，そのうち gzip の 2940 件は `gzip -dc` でも読めた．
- 3 形式のそれぞれで 7 種類のデータを 1 バイトごとに切って渡した．計 5721 件はいずれも失敗した．別に，各形式で乱数やビットを変えた入力を 8400 件ずつ渡し，展開できたものは Python と結果を照合した．

## 依存して使う

```sh
emela pome add github:emela-lang/x/gzip
```
