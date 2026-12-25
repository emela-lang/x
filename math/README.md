# math

`Float` の平方根，整数乗，三角関数と，数の型に共通の trait を，純粋な関数として持つ．

```emela
import Math

fn distance(x: Float, y: Float) -> Float {
  Math.sqrt(x * x + y * y)
}

fn heading(x: Float, y: Float) -> Float {
  Math.atan2(y, x)
}
```

## 関数

角度はラジアン．ulp は，その値の付近で隣り合う `Float` どうしの間隔．

| 関数 | 返すもの | 誤差の上限 |
|---|---|---|
| `PI` | π にいちばん近い `Float`（`import Math.{PI}`） | |
| `sqrt(x)` | 平方根 | いちばん近い `Float` |
| `pow_int(x, n)` | `x` の `n` 乗．`n` は負でもよい | `n` の絶対値 ulp |
| `sin(x)`，`cos(x)`，`tan(x)` | 三角関数．どんなに大きい `x` でもよい | 1 ulp |
| `asin(x)`，`acos(x)`，`atan(x)` | 逆三角関数 | 1 ulp |
| `atan2(y, x)` | 点 `(x, y)` の角度．`-PI` から `PI` | 2 ulp |

- 定義域の外（`sqrt(-1.0)`，`asin(2.0)`）と，無限大の `sin`，`cos`，`tan` は NaN になる
- `pow_int` の上限は，途中の積があふれず，非正規化数にもならないときのもの

## 数の型に共通の trait

`Math.Numeric` の `Num` は四則のうち足し算，引き算，掛け算を，`Real` は割り算，比較，平方根，三角関数も持つ．`Int` と `Int64` は `Num` だけ，`Float` は両方を満たす．

```emela
import Math.Numeric.{Num, Real}

fn norm[T: Real](x: T, y: T) -> T {
  Real.sqrt(x.mul(x).add(y.mul(y)))
}
```

## 純粋な Emela で書いた理由

ホストの `sin` は，JS のエンジンや C のライブラリごとに最後の桁が違う．Emela の四則だけで書くと，js，native，wasm で同じビットになる．`sqrt` も，コンパイラに組み込みがまだないので Emela で書いた．

- 乱数と，式の切り替わる所や π/2 の倍数の近くの引数 160 万組で，mpmath の値との差の最大は，1 引数の三角関数が 0.90 ulp，`atan2` が 1.31 ulp．うち 18 万組の出力が，Apple Silicon の macOS の 3 つのターゲットと，x86-64 の Linux の js，native で一致した．Windows は確かめていない
- `sqrt`，`sin`，`atan2` は，native で 1 回およそ 15 から 30 ナノ秒，js と wasm で 15 から 60 ナノ秒（Apple Silicon，500 万回の繰り返しを 3 回測定）
- C コンパイラに，積と和を 1 回の丸めにまとめる指定（`-std=gnu11 -mfma` など）を渡すと，この誤差の上限は成り立たない

## 出典

三角関数の多項式，定数，引数の縮約は FreeBSD の msun（Sun Microsystems）から取った．著作権の表示は `src/lib.emel` にある．
