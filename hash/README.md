# hash

SHA-256，SHA-512，SHA-1，BLAKE3 と，HMAC-SHA256，HMAC-SHA512 を，`Bytes` を受けて `Bytes` を返す純粋な関数として持つ．

```emela
import Std.Bytes.{Bytes}
import Hash

fn sign(secret: Bytes, payload: String) -> Bytes {
  Hash.hmac_sha256(secret, Bytes.encode_utf8(payload))
}

fn is_signed(secret: Bytes, payload: String, signature: Bytes) -> Bool {
  Hash.verify_hmac_sha256(secret, Bytes.encode_utf8(payload), signature)
}

Hash.sha256(Bytes.encode_utf8("abc")).to_hex() # "ba7816bf...f20015ad"
```

## 関数

| 関数 | 返すもの |
|---|---|
| `sha256(message)` | SHA-256（FIPS 180-4）．32 バイト |
| `sha512(message)` | SHA-512（FIPS 180-4）．64 バイト |
| `sha1(message)` | SHA-1（FIPS 180-4）．20 バイト |
| `blake3(message)` | BLAKE3 の hash モード．32 バイト |
| `hmac_sha256(key, message)` | HMAC-SHA256（RFC 2104）．32 バイト |
| `hmac_sha512(key, message)` | HMAC-SHA512（RFC 2104）．64 バイト |
| `verify_hmac_sha256(key, message, mac)` | `mac` が `hmac_sha256(key, message)` と同じなら `True` |
| `verify_hmac_sha512(key, message, mac)` | 同じく HMAC-SHA512 |
| `constant_time_equal(a, b)` | 2 つの `Bytes` が同じなら `True`．どこで食い違うかで時間が変わらない |

- MAC の検証には `==` でなく `verify_hmac_*` か `constant_time_equal` を使う．`==` は最初に食い違ったバイトで止まるので，時間を測れる相手に MAC が先頭から何バイト合っているかを教えてしまう
- `constant_time_equal` は長さを先に比べ，長さは隠さない．中のループはバイトの値で分岐しないが，JS の JIT がそれをどう動かすかまでは保証できない
- 先頭だけに切り詰めた MAC（RFC 4231 の 4.6）は `verify_hmac_*` では `False` になる．`Bytes.slice` で同じ長さに切ってから `constant_time_equal` で比べる
- SHA-1 は衝突を作れる．Git のオブジェクト名，WebSocket の handshake，TOTP のように，相手が SHA-1 で書いたものを読む，確かめるときだけ使う
- BLAKE3 は hash モードの 32 バイト出力だけ．keyed モード，鍵導出，長い出力はない
- 16 進や base64 の文字列にするのは呼ぶ側（`digest.to_hex()` か x/encoding）．この Pome は文字列にしない
- 途中までのデータを足していく（streaming）API はない．全体を 1 つの `Bytes` にしてから渡す

## effect にせず，純粋な Emela で書いた理由

x/sql や x/kv は effect を持ち，handler を x/platform-bun や x/platform-cloudflare に置いている．database や store がプログラムの外にあり，つなぎ方が platform ごとに違うからだ．hash はそうではない．同じバイト列からはどこで計算しても同じ値が出る．乱数の PRNG を effect にしなかったのと同じで，純粋な計算は純粋な関数にする．

純粋な関数にすると次のことができる．

- 純粋な関数や `const` の中で呼べる．呼んだ関数に `use { Hash }` が伝わっていかない
- テストで handler を用意しなくてよい
- JS（Node，Bun），C，WASM のどれでも同じコードで動く．15 件のテストを 4 つ全部で通している

effect にした場合，Web Crypto（`crypto.subtle.digest`）は非同期の API しかないので suspend fn になる．Cloudflare Workers では `nodejs_compat` なしに同期で hash を取る方法がない．

### 速さ

Apple M3，Node 22.23.4，Bun 1.4.3 で，3 回測った中央値．「純粋」はこの Pome，「同期の組み込み」は `node:crypto` の `createHash` と `createHmac` を external fn で同期に呼んだもの，「effect」は Web Crypto を suspend の external fn で呼ぶ handler を通したもの．

64 バイトを 1 回（µs）

| | 純粋 Node | 純粋 Bun | 同期の組み込み Node | 同期の組み込み Bun | effect Node | effect Bun |
|---|---:|---:|---:|---:|---:|---:|
| SHA-256 | 3.4 | 8.0 | 1.0 | 0.4 | 11.5 | 5.6 |
| SHA-512 | 16.6 | 14.5 | 0.8 | 0.3 | 10.0 | 14.3 |
| SHA-1 | 4.7 | 7.0 | 1.3 | 0.7 | 14.2 | 9.3 |
| BLAKE3 | 2.2 | 3.7 | | | | |
| HMAC-SHA256 | 14.9 | 20.0 | 1.8 | 0.8 | 22.1 | 12.9 |

1 MiB を 1 回（ms）

| | 純粋 Node | 純粋 Bun | 同期の組み込み | effect |
|---|---:|---:|---:|---:|
| SHA-256 | 34.9 | 26.4 | 0.4 | 0.4〜0.5 |
| SHA-512 | 118.9 | 38.5 | 0.6 | 0.7 |
| SHA-1 | 33.4 | 46.9 | 0.4 | 0.5 |
| BLAKE3 | 21.0 | 16.2 | | |

- token や JWT の署名のような小さい入力では，純粋な関数も effect（Web Crypto）も数 µs から 20 µs で，同じ桁に収まる．Web Crypto は 1 回ごとに Promise を待つので，小さい入力ではその分が効く
- 1 MiB を超えるような大きい入力では，純粋な関数は組み込みより 60〜200 倍遅い．大きなファイルの hash が要るときは，この Pome とは別に platform の側に effect を足す．その effect を足しても，ここの関数は変えなくてよい
- 同期の組み込みはどちらの速さでも一番速い．ただし JS の host でしか使えず，Workers では `nodejs_compat` が要り，platform ごとに handler が要る．effect にする場合と同じ手間がかかる

### SHA-512 を Int64 で書かない理由

JS では Int64 が BigInt になり，演算のたびに `BigInt.asIntN` で 64 ビットに丸める．SHA-512 の 64 ビットの語は，32 ビットの Int を 2 つ組にした型（`Long`）で表す．Int の演算は JS の 32 ビット整数の演算になる．

それでも Node の SHA-512 は SHA-256 の 3 倍ほど遅い．4 MiB で profile を取ると，`Long` を作る関数（`rotate_right`，`next`，`add`，`xor`）で 6 割，GC で 1 割強を使っている．回転を 1 つの `Long` にまとめて作る書き方も試したが，Node では変わらず，Bun では 2 倍遅くなったのでやめた．`Long` を作らずに 16 ビットずつ足す書き方なら速くなる見込みはあるが，読みにくくなるので今はしていない．

## テスト

```sh
emela test
emela test --target c
emela test --target wasm
```

- SHA-1，SHA-256，SHA-512 は NIST の例（`"abc"`，空，448 ビット，896 ビット，`"a"` を 100 万個）と，ブロックの終わりの前後の長さ（55，56，63，64，111，112，119，120，128 バイト）．後者の期待値は Python の `hashlib` で出した
- HMAC は RFC 4231 の 4.2〜4.8 の 7 件．4.6 は先頭 128 ビットだけを比べる
- BLAKE3 は BLAKE3 チームの `test_vectors/test_vectors.json` の 35 件（0〜102400 バイト）．hash モードの先頭 32 バイトを比べる

## 必要な emela

`Std.Bytes` を使うので emela 0.26.0 以降．

## 依存して使う

```sh
emela pome add github:emela-lang/x/hash
```
