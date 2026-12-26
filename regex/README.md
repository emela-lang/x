# regex

正規表現．照合の時間は，どのパターンでも文字列の長さに比例する．`(a*)*b` のようなパターンと長い文字列を組み合わせても，指数的に遅くならない．

```emela
import Regex
import Regex.{Regex}

const VERSION: Regex = Regex.literal("^(\\d+)\\.(\\d+)(?:-(\\w+))?$")

VERSION.is_match("1.20")                # True
VERSION.find("1.20").map(|m| m.groups)  # Some([Some("1"), Some("20"), None])
```

| 関数 | 結果 |
|---|---|
| `compile(pattern: String) -> Regex fails SyntaxError` | プログラムの外から来たパターンを読む．`SyntaxError` は `message` と，誤りの位置 `offset`（0 から数えた code point）を持つ |
| `literal(pattern: String) -> Regex` | プログラムに書いたパターンを読む．誤りは defect．`const` に置ける |
| `to_string(re: Regex) -> String` | 元のパターン |
| `is_match(re: Regex, s: String) -> Bool` | `s` のどこかに一致するか．全体に一致させるなら `^(?:...)$` と書く |
| `find(re: Regex, s: String) -> Option[Match]` | 最も左の一致 |

`Match` は `before`，`text`，`after`，`groups` を持つ．String は数値の位置を見せない（`[target.string]`）ので，添字ではなく，一致した文字列とその前後を返す．

## 書けるもの

| 書き方 | 意味 |
|---|---|
| `.` | 改行（`\n`，`\r`，U+2028，U+2029）以外の 1 文字 |
| `[abc]` `[a-z]` `[^a-z]` | 文字の集まり，範囲，それ以外 |
| `\d` `\w` `\s` | `[0-9]`，`[0-9A-Za-z_]`，ASCII の空白．大文字はそれ以外 |
| `\t` `\n` `\v` `\f` `\r` | 制御文字 |
| `^` `$` | 文字列の先頭と末尾．行の先頭と末尾ではない |
| `ab` `a\|b` | 連接，選択．選択は左を優先する |
| `*` `+` `?` `{n}` `{n,}` `{n,m}` | 繰り返し．後ろに `?` を付けると短いほうを優先する．回数は 1000 まで |
| `(...)` `(?:...)` | 取り出すグループ，取り出さないグループ |

- 1 文字は code point．`String.split` や `String.contains` と同じ数え方
- 構文は ECMAScript の `u` フラグのパターンの一部．記号の `]`，`{`，`}` も `\` を付けて書く
- 後方参照，先読み，後読み，名前付きグループ，`\b`，`\p{...}`，`\u` はなく，書くと `SyntaxError`
- 括弧の深さは 200 まで．回数を展開した命令が 10000 に届くパターンも `SyntaxError`

## ECMAScript と結果が違うところ

- `\s` は ASCII の空白だけ．全角の空白などには一致しない
- 繰り返しの中のグループは，最後に一致したものを残す．`((a)|b)+` を `ab` に当てると，2 つ目のグループは `a`（ECMAScript では `undefined`）
- 空にも一致するものを繰り返すと，一致する範囲が変わることがある．`\w(.*?)+` を `cb-b1` に当てると `cb`（ECMAScript では全体）．一致するかどうかは変わらない

## 仕組み

- `Syntax` がパターンを木にし，`Program` が命令の列にし，`Machine` がそれを実行する（Pike VM）
- 1 文字読むごとに，あり得る一致の途中経過をすべて同時に進める．同じ位置で同じ命令に 2 度入らないので，時間は最悪でも「文字列の長さ × 命令の数」に収まる
- 純粋な Emela で書いていて，host の正規表現を使わない．どの target でも同じ結果になる
