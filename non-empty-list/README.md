# non-empty-list

要素が 1 つ以上あるリスト `NonEmptyList[A]`．先頭の `head` と，空でもよい残りの `tail` の組で表すので，空の値を作れない．`head`，`last`，`reduce` は Option を返さない．

```emela
import NonEmptyList.{NonEmptyList}

xs = NonEmptyList(1, [2, 3])
xs.head                    # 1
xs.last()                  # 3
xs.map(|x| x * 10)         # NonEmptyList(10, [20, 30])
NonEmptyList.from_list([]) # None
```

| 関数 | 結果 |
|---|---|
| `from_list(xs: List[A]) -> Option[NonEmptyList[A]]` | `xs` が空なら `None` |
| `to_list(xs: NonEmptyList[A]) -> List[A]` | 先頭から並べたリスト |
| `singleton(x: A) -> NonEmptyList[A]` | `x` だけのリスト |
| `length(xs: NonEmptyList[A]) -> Int` | 要素の数．1 以上 |
| `last(xs: NonEmptyList[A]) -> A` | 最後の要素 |
| `map(xs: NonEmptyList[A], f: fn(A) -> B) -> NonEmptyList[B]` | 先頭から順に `f` をかける |
| `append(xs: NonEmptyList[A], ys: NonEmptyList[A]) -> NonEmptyList[A]` | `xs` の後に `ys` |
| `reduce(xs: NonEmptyList[A], f: fn(A, A) -> A) -> A` | 先頭を初期値に，先頭から畳む |

## 仕組み

- 不変条件を型の形で持つ．構成子 `NonEmptyList(head:, tail:)` は公開している．隠して守るものがなく，使う側がパターンで分解できる（`NonEmptyList(head:, tail:) = xs`）
- 構成子は位置引数でも呼べるので，値は `NonEmptyList(1, [2, 3])` と書く
- Option が出てくるのは，普通のリストから作る `from_list` だけ．空は「見つからない」側として扱い，失敗にはしない（`[lib.api-rules]`）
- 先頭はフィールドの `head`．型を定義したモジュールでは，フィールドと同じ名前の関数を置けない（E3109）ため，`head` という関数はない
- `Eq`，`Ord`，`Show` を derive している．`Ord` は `head` を比べてから `tail` を比べるので，同じ要素を並べたリストの順序と一致する．`Show` は `NonEmptyList(head: 1, tail: [2, 3])` と書く
- 純粋な Emela で書いていて，host に依存しない．どの target でも同じ結果になる

## std に入れる前に決めること

- `Show` の表示を構成子の形のままにするか，`[1, 2, 3]` にするか
- `append` を「非空と非空」だけにするか，「非空とリスト」も持つか
- `reduce` という名前（`[lib.api-rules]` にまだない）
