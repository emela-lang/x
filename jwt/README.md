# jwt

RS256（RSASSA-PKCS1-v1_5 と SHA-256）で署名された JWT（RFC 7519，JWS の compact 形式）を確かめ，claims を返す．公開鍵は JWK と JWK Set から作る．Cloudflare Access の付ける `Cf-Access-Jwt-Assertion` を Worker で確かめるために作った．

```emela
import Std.Dynamic.{Dynamic}
import Std.Instant.{Instant}
import Std.Map.{Map}
import Jwt.{Expected, InvalidToken}
import Jwt
import Jwt.Jwk

fn claims(token: String, jwks: String, now: Instant) -> Map[String, Dynamic]
  fails InvalidToken | Jwk.JwkError {
  expected = Expected(issuer: "https://example.cloudflareaccess.com", audience: "4714c1358e65", now:)
  Jwt.verify(token, Jwk.parse_set(jwks), expected)
}
```

## 関数

| モジュール | 関数 | すること |
|---|---|---|
| `Jwt` | `verify(token, keys, expected) -> Map[String, Dynamic] fails InvalidToken` | 署名と claims を確かめ，claims を返す |
| `Jwt` | `check(claims, expected) -> () fails InvalidToken` | `verify` のうち claims の確認だけ |
| `Jwt.Jwk` | `parse(text) -> Key fails JwkError`，`from_dynamic(jwk)` | JWK 1 つから鍵を作る |
| `Jwt.Jwk` | `parse_set(text) -> List[Key] fails JwkError` | JWK Set（`{"keys": [...]}`）から RS256 に使える鍵を全部作る |
| `Jwt.Jwk` | `find(keys, kid) -> Option[Key]` | `kid` の合う鍵 |
| `Jwt.Rsa` | `public_key(n, e) -> PublicKey fails KeyError` | big-endian のバイト列から公開鍵を作る |
| `Jwt.Rsa` | `verify_sha256(key, message, signature) -> Bool` | RSASSA-PKCS1-v1_5 と SHA-256 の署名を確かめる |

`Expected(issuer, audience, now)` に，期待する `iss` と `aud`，今の時刻を入れる．関数はどれも純粋で，時刻を自分で取らない．

## verify が確かめること

上から順に確かめ，最初に引っかかったものを `InvalidToken(reason)` で返す．

1. `.` で区切った 3 つの base64url（padding なし）．ヘッダーと claims は JSON の object．違えば `Malformed`
2. ヘッダーの `alg` が `"RS256"` で，`crit` がない．違えば `UnsupportedAlgorithm`．`none` や `HS256` も断る
3. ヘッダーの `kid` の鍵が `keys` にある．なければ `UnknownKey(Some(kid))`．ヘッダーに `kid` がないときは `keys` がちょうど 1 本のときだけその鍵を使い，そうでなければ `UnknownKey(None)`
4. 署名がその鍵で合う．署名の長さが鍵のバイト数と違うものも含め，合わなければ `BadSignature`
5. `iss` が `expected.issuer` と同じ．違えば `WrongIssuer`
6. `aud` が `expected.audience` と同じ文字列か，それを含む配列．違えば `WrongAudience`
7. `exp` が `now` より後．`exp` がないものも `Expired`
8. `nbf` があれば `now` 以前．違えば `NotYetValid`

- `exp` と `nbf` は秒の整数でなければならない（小数は `Malformed`）．時計のずれの猶予（leeway）は入れていない
- claims は署名が合ってから読む．署名の合わないトークンの中身は JSON としても読まない

## JWK Set

- `parse_set` は `kty` が `"RSA"` でないもの，`use` が `"sig"` でないもの，`alg` が `"RS256"` でないものを飛ばす．Cloudflare Access の `/cdn-cgi/access/certs` はそのまま渡せる
- 飛ばさなかった JWK が読めなければ，Set 全体を `JwkError` で失敗させる．壊れた鍵を黙って落とさないため
- 公開鍵の n は 2048〜4096 bit の奇数，e は 3 以上の奇数で n より小さいこと（`Rsa.public_key`）．RFC 7518 3.3 が RS256 に 2048 bit 以上を求めている
- JWK Set を取ってきて置いておくのは呼ぶ側．Access は鍵を回すので，`UnknownKey` が出たら Set を取り直してもう一度確かめる，という形にする．`kid` は相手が選べるので，取り直す間隔は呼ぶ側で抑える

## 仕組み

- RSA の冪剰余のために，多倍長の自然数を `Natural` に持っている．Emela 0.29.0 には多倍長の整数がないため．Rsa から呼ぶためだけに `pub` にしていて，この Pome の API ではない
- 数は 32 bit の limb を Int64 に入れた List．32 bit 同士の積に 32 bit を 2 つ足しても 2^64 − 1 に収まり，Int64 の `*` と `+` は 2^64 で wrap するので，ビットは正確に出る
- 掛け算は Montgomery 乗算（CIOS）．R² mod n は 2 の冪を倍にしていき，5 回の Montgomery 二乗で作る
- limb を Array でなく List にしているのは，JS の target では `Array.set` が配列全体を写すため
- SHA-256 は x/hash，base64url は x/base64 を使う
- 署名の比較は `Hash.constant_time_equal`．公開鍵での検証なので漏れて困る秘密はないが，揃えておく

### 速さ

Apple M3，Node 22 の `emela test` で 200 回続けて呼び，Node の起動の分を引いて 200 で割ったもの．

| すること | 1 回 |
|---|---:|
| `verify`（2048 bit の鍵，鍵は作ってある） | 約 3 ms |
| `parse_set`（RSA 鍵 2 本）と `verify` | 約 5 ms |

- 鍵を作るとき（`Rsa.public_key`）に R² mod n を計算する．Set を何度も使うなら，読んだ鍵を使い回した方が速い

## テスト

- RFC 7515 付録 A.2 の例（RS256）．鍵 n と署名 s から s^65537 mod n が padding 付きの DigestInfo になること，署名の 1 バイトを変えると断ること
- RFC の例の秘密鍵と `openssl genrsa` で作った 2 本目の鍵で署名した，Cloudflare Access の形の claims のトークン．別の鍵，claims の差し替え，期限切れ，`nbf` の前，`aud` と `iss` の違い，知らない `kid`，`alg` の `none` と `HS256`，`crit`，形の崩れたトークンを断ること
- 冪剰余を Python の `pow` で出した値と比べる
- JS，WASM，native で 29 件を通している

## 依存して使う

```sh
emela pome add github:emela-lang/x/jwt
```
