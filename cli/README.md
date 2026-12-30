# cli

コマンドラインの引数を，プログラムの型の値として読む．オプションは record のフィールド，サブコマンドは enum のバリアントで書く．`--help` と `--version`，誤りの表示，終了コードも受け持つ．

```emela
import Std.Dynamic.{Decode}
import Std.Process.{Process, ExitCode, Stdout, EXIT_SUCCESS}
import Std.Shape.{Shaped}
import Cli
import Cli.{Command, option, positional}

type Pack(files: List[String], output: Option[String], level: Int, verbose: Bool)
  derive Shaped, Decode

const PACK: Command[Pack] = Cli.command(
  "pack",
  "Pack files into one archive",
  [
    positional("files", "The files to pack").required(),
    option("output", "Where to write the archive").short("o").value_name("FILE"),
    option("level", "From 1 (fast) to 9 (small)").short("l").default("6").env("PACK_LEVEL"),
    option("verbose", "Print every step").short("v"),
  ],
).version("1.0.0")

fn main() -> ExitCode {
  with Process {
    PACK.run(pack)
  }
}

fn pack(args: Pack) -> ExitCode uses { Stdout } {
  stdout <- Stdout
  stdout.print_line("#{args.files.join(", ")} -> #{args.output.or("stdout")}, level #{args.level}")
  EXIT_SUCCESS
}
```

```
$ pack -vl9 a.txt b.txt -o out.tar
a.txt, b.txt -> out.tar, level 9
$ pack --levle 3
error: --levle: no such option; did you mean --level?

Usage: pack [OPTIONS] <FILES>...

Try 'pack --help' for more information.
$ pack --help
Pack files into one archive

Usage: pack [OPTIONS] <FILES>...

Arguments:
  <FILES>...  The files to pack

Options:
  -o, --output <FILE>  Where to write the archive
  -l, --level <LEVEL>  From 1 (fast) to 9 (small) [default: 6] [env: PACK_LEVEL]
  -v, --verbose        Print every step
  -h, --help           Print help
  -V, --version        Print version
```

## 型から決まること

オプションの名前，値の型，省けるか，何度も書けるかは，型の `Shape`（`Std.Shape`）から決まる．

| フィールドの型 | コマンドラインでの書き方 |
|---|---|
| `String`，`Int` など | 省けないオプション．`level: Int` は `--level <LEVEL>` |
| `Option[A]` | 省けるオプション．省けば `None` |
| `List[A]`，`Array[A]`，`Set[A]` | 何度でも書けるオプション．書かなければ空 |
| `Bool` | 値を取らないフラグ．書けば `True`，書かなければ `False` |
| `Option[Bool]` | `--name` は `Some(True)`，`--no-name` は `Some(False)`，どちらもなければ `None` |
| フィールドのない enum | 選択肢．`JsonLines` は `json-lines` と書く |
| フィールドのある enum | サブコマンド |

- オプションとサブコマンドの名前は，`@key` や `@tag` で指定しても kebab-case に直す（`dry_run` は `--dry-run`）
- enum の選択肢は元のタグも読める．`@tag("GET")` なら `get` と `GET` を読む．`GET` だけを認めるなら，`String` に `choices(["GET"])` を付ける．同じ表記になる選択肢があれば，コマンドを作るときに panic する
- 値にできるのは `String`，`Int`，`Int64`，`Float`，`Bool`，`Duration`（`1h30m`），`Instant`（`2026-01-31T09:00:00Z`）と，`Shape` がこのどれかになる型．`Decode` を手で書いた型なら，その検査の誤りもほかの誤りと一緒に出る
- `const` には型（`Command[Pack]`）を書く．emela 0.29.2 で省くと，必要な `Shaped` と `Decode` が未使用と警告されることがある．この 2 つを外すと，`check` を通ってもビルドで失敗することがある

## 型に書けないこと

ヘルプの文や短い名前は，`command(name, about, parts)` の `parts` に，フィールドやバリアントの名前を添えて書く．

| 関数 | すること |
|---|---|
| `option(field, help)` | オプションの説明．これを書かないフィールドは，説明のないオプションになる |
| `positional(field, help)` | フィールドを，名前なしで書く位置引数にする |
| `subcommand(variant, about, parts)` | サブコマンドの説明．`parts` にはそのフィールドのことを書く |

返ってくる `Part` に，次の関数を続けて書ける．

| 関数 | すること |
|---|---|
| `short("l")` | 1 文字の名前．使えるのは英字だけ |
| `default("6")` | 省いたときの値．コマンドラインの 1 語と同じように読む |
| `separator(",")` | `List` の各語を指定した文字列で分け，前後の空白を除く．空の要素も残す．環境変数と既定値にも同じように効く |
| `env("PACK_LEVEL")` | 省いたときに，`default` より先に見る環境変数．空の値は未設定と同じ |
| `choices(["1", "9"])` | 書ける値を絞る |
| `value_name("FILE")` | ヘルプに出す値の名前 |
| `required()` | `List` に 1 つ以上を求める |
| `counted()` | `Int` を，書いた回数にする．`-vvv` は 3 |
| `trailing()` | 最後の位置引数の `List` に，そこから後の語をオプションの形のものも含めて全部入れる．`run tests --verbose` のように，ほかのプログラムに渡す引数を受けるときに使う |

- `List` の値 `a, b` は，そのままなら `["a, b"]`，`separator(",")` を付けると `["a", "b"]` になる．`separator` と `trailing` は一緒に使えない
- `parts` の順が，ヘルプの順と位置引数の順になる
- 位置引数も，省けるかは型で決まる．ヘルプでは，省けないものを `<NAME>`，省けるものを `[NAME]`，`List` を `[NAME]...` と書く
- `help` を `""` にしたフィールドと `parts` にないフィールドは，`Shape` の `description` を説明にする．`Option` の中や `List` の要素の注記も見る
- 位置引数の `List` は 1 つまで．ほかの位置引数の分を残して取るので，`<SRC>... <DST>` の形も書ける．`List` の後に省ける位置引数を置くと，どちらに渡すかが決まらないため panic する
- `<COMMAND> [ARGS]...` の `ARGS` に `trailing()` を付けると，`run box -- -v` の `box` に続く `["--", "-v"]` をそのまま渡す．位置引数が `ARGS` だけなら，最初の位置引数から先を渡す．その前の `--` は区切りとして消費する
- `trailing()` があるとき，省ける位置引数を必須の位置引数より前に置くと panic する．`[PREFIX] <COMMAND> [ARGS]...` では，`run box` の `box` がどちらなのかが行の終わりまで決まらず，そこから後の語を渡し始められない．`PREFIX` はオプションにする
- `version(command, text)` は，コマンドに `--version` と `-V` を足す
- WASM では，`env` の変数は wasmtime に渡したものだけが見える（`wasmtime run -S p3=y --env PACK_LEVEL main.wasm`）．`emela run --target wasm` は渡さない

`parts` が型に合わないとき（ない名前，重なった名前，値として読めない `default` など）は，`command` が panic する．`const` に置いたコマンドは最初に使うときに作られるので，どんな引数で起動しても，それを使うどのテストでも見つかる．

`Duration` のように `Decode` が読む値の `default` と `choices` は，その値だけを入れて，プログラムの型の `Decode` で確かめる．record の `Decode` を手で書き，先に読むフィールドがないところで失敗するようにした場合は，後のフィールドの分までは確かめられない．その誤りは，既定値を使うときや選択肢を渡したときに，ほかの誤りと同じように出る．

```
defect: while evaluating const PACK: x/cli: `Pack` has no field `levle`; its fields are files, output, level, verbose
```

## サブコマンド

```emela
import Std.Dynamic.{Decode}
import Std.Process.{Process, ExitCode, Stdout, EXIT_SUCCESS}
import Std.Shape.{Shaped}
import Cli
import Cli.{Command, option, positional, subcommand}

type Tool(verbose: Int, action: Action) derive Shaped, Decode

enum Action {
  Build(release: Bool, target: Option[Target])
  Test(filter: Option[String])
  Remote(RemoteAction)
} derive Shaped, Decode

enum Target { Js, Wasm, Native } derive Show, Shaped, Decode

enum RemoteAction { Add(name: String, url: String), Remove(name: String) } derive Shaped, Decode

const TOOL: Command[Tool] = Cli.command(
  "tool",
  "Build and test a project",
  [
    option("verbose", "Print every step").short("v").counted(),
    subcommand(
      "Build",
      "Build the project",
      [option("release", "Build with optimizations"), option("target", "What to build for")],
    ),
    subcommand("Test", "Run the tests", [positional("filter", "Only the tests with this name")]),
    subcommand(
      "Remote",
      "Manage the remotes",
      [
        subcommand("Add", "Add a remote", [positional("name", ""), positional("url", "")]),
        subcommand("Remove", "Remove a remote", [positional("name", "")]),
      ],
    ),
  ],
)

fn main() -> ExitCode {
  with Process {
    TOOL.run(|tool| {
      stdout <- Stdout
      stdout.print_line("#{describe(tool.action)}, verbose #{tool.verbose}")
      EXIT_SUCCESS
    })
  }
}

fn describe(action: Action) -> String {
  action match {
    Build(release:, target:) -> "build, release #{release}, target #{target}"
    Test(filter:)            -> "test #{filter.or("everything")}"
    Remote(Add(name:, url:)) -> "add #{name} at #{url}"
    Remote(Remove(name:))    -> "remove #{name}"
  }
}
```

```
$ tool remote add origin https://example.com -v
add origin at https://example.com, verbose 1
$ tool build --target wsam
error: --target: expected js, wasm or native, got "wsam"; did you mean wasm?

Usage: tool build [OPTIONS]

Try 'tool build --help' for more information.
$ tool help remote add
Add a remote

Usage: tool remote add [OPTIONS] <NAME> <URL>

Arguments:
  <NAME>
  <URL>

Options:
  -h, --help  Print help

Global options:
  -v, --verbose  Print every step [repeatable]
```

- 外側のオプション（ここでは `--verbose`）は，サブコマンドの前にも後にも書ける．内側に同じ名前があれば，サブコマンドの後では内側のものになる．外側のものは前に書く
- バリアントには名前付きのフィールドか，record か enum を 1 つ持たせる．enum を持たせると，もう一段内側のサブコマンドになる
- フィールドの型を `Option[Action]` にすると，サブコマンドを省ける．`Command[Action]` のように，enum だけを読むこともできる
- フィールドのない `enum Order { Start, Stop }` も，`subcommand("Start", "Start it", [])` を 1 つ書けば，`start` と `stop` の両方がサブコマンドになる．フィールドを持つ別の enum がサブコマンドになっている場合，`Order` は選択肢のままになる
- 位置引数とサブコマンドは，同じコマンドに並べられない．どちらの語なのかが決まらないため

## 実行とテスト

| 関数 | すること |
|---|---|
| `run(command, f)` | プロセスの引数を読んで `f` に渡し，`f` の返した `ExitCode` を返す |
| `parse(command, words)` | 語の list を読む純粋な関数．環境変数は全部未設定とみなす |
| `parse_with_env(command, words, variables)` | 環境変数の値を関数 `variables` から取る `parse` |
| `help(command, subcommands)` | ヘルプの文字列．`TOOL.help(["remote", "add"])` |

`run` の終わり方：

- ヘルプや版を求められたら，それを標準出力に出して，終了コードは 0
- 引数に誤りがあれば，誤りと使い方を標準エラー出力に出して，終了コードは 2
- `f` が `InvalidArguments` で失敗したときも，引数の誤りと同じに扱う．値どうしの関係のように，型だけでは決まらない検査に使う

```emela
if args.output == args.files.head() {
  fail InvalidArguments(problems: [Problem(argument: "--output", message: "is one of the files")])
}
```

`parse` は，誤りなら `InvalidArguments(problems)`，ヘルプや版を求められたら `TextRequested(text)` で失敗する．テストに handler は要らない．

```emela
@test
fn the_level_is_6_unless_given() {
  assert PACK.parse(["a.txt"]).level == 6
  assert PACK.parse(["-l9", "a.txt"]).level == 9
}
```

## 語の読み方

- `--level 9`，`--level=9`，`-l 9`，`-l9`，`-l=9` は同じ．`-vl9` は `-v -l 9` と同じ
- `--` より後の語は，`-` で始まっていても位置引数になる
- `-` だけの語と，`-5` や `-.5` のような負の数は，オプションでなく値として読む
- 値の来る所にオプションの形の語があれば，値の書き忘れとみなして誤りにする．`-x` を値として渡すなら `--output=-x` と書く
- 空の値も値になる（`--output=`）
- 同じオプションを 2 度書くと誤り．`List` とフラグと `counted` は何度書いてもよい
- `--no-name` があるのは，書かなくても `True` になりうるフラグ（`default("true")`，`env`，`Option[Bool]`）だけ．`--name` と両方書くと誤り．名前が `no-` で始まる場合には，`--no-no-color` のような形は作らない
- `env("NO_COLOR")` も `Bool` の書き方に従う．空でない値をすべて真とみなすなら，`parse_with_env` に渡す関数でそれを `"true"` に置き換える
- 長い名前の後ろは省けない．`--lev` を `--level` と読むと，後で `--levels` を足したときに，動いていたスクリプトが壊れる
- 値として書く `Bool`（環境変数，位置引数，`List[Bool]`）は，x/config と同じく `true` `1` `yes` `on` と `false` `0` `no` `off` を読む

## 誤り

見つかった誤りは，`InvalidArguments` の `problems` に全部入る．`Problem` は，どの引数か（`argument`．ヘルプと同じ書き方）と，その説明（`message`）を持つ．

```
$ pack --level high
error: <FILES>...: is missing
error: --level: expected an integer, got "high"

Usage: pack [OPTIONS] <FILES>...

Try 'pack --help' for more information.
```

- 知らないオプションや値の抜けたオプションがあれば，それだけを全部知らせる．続く語が何の値なのか決まらず，その先の誤りは当てにならないため
- 手で書いた `Decode` が，値どうしの関係を調べて失敗したときの誤りは，`argument` を `""` にして最後に出す．同じコマンドかその内側のコマンドの値に誤りがあるときは出さず，その値の誤りだけを出す．値がそろわないせいで失敗したのかどうかを，見分けられないため
- 名前や選択肢の打ち間違いには，近いものを 1 つ勧める
- 環境変数の値はメッセージに入れない．`Shape` に `writeOnly` の注記がある型（x/redacted の `Redacted` など）なら，その引数として読んだ値も入れず，ヘルプでは既定値を隠す．値を待っているときに次の語がオプションの形なら，その場で読み取りを止める

## ヘルプ

- 80 桁で折り返す．端末の幅を知る方法が std にないため
- 日本語などの全角の文字を 2 桁と数えて列を揃える．句読点や閉じ括弧は行の頭に置かない
- 見出しと `Print help` などの決まった文は英語
- サブコマンドのあるコマンドでは，`tool remote add --help` を `tool help remote add` とも書ける．`help` という名前のバリアントがあれば，そのサブコマンドになる
- `-h` と `-V` は，プログラムが同じ文字を `short` で使えば，そちらに譲る．`--help` は譲らず，`help` という名前のオプションを作ると panic する

## 型と parts に分けた理由

オプションの一覧を値として組み立て，読んだ後に名前で取り出す形にすると，名前と型を 2 か所に書くことになり，食い違いは動かすまで分からない．型から一覧を作れば書く場所は 1 つで，使う側は record のフィールドと，漏れのない `match` で受け取れる．

型に書けないことの書き方は，`.help("level", "...").short("level", "l")` とコマンドに足していく形も，3 つのプログラム（位置引数とオプション，入れ子のサブコマンド，選択肢と繰り返し）で書いて比べた．誤った名前の見つかり方はどちらも同じだった．足していく形は，フィールドの名前を 1 項目ごとに繰り返し，入れ子では `"Remote.Add.name"` のような文字列が要る．`parts` の list は，ヘルプと同じ順に，サブコマンドと同じ入れ子で読める．

### 速さと大きさ

x86-64 の Linux，emela 0.29.2，Node 22.23.5，Wasmtime 49.0.3 で測った．最初の 2 行では `pack` に `--exclude` を足した．5 語は `-vl9 -o out.tar a.txt b.txt` を 2 万回，10 万語はファイル名と `-v --exclude *.o` を 2 万 5000 組並べて 1 回読んだ．それぞれ 5 回の測定の中央値．

| | JS | WASM | native |
|---|---:|---:|---:|
| 5 語を 1 回読む | 21.9 µs | 13.4 µs | 8.4 µs |
| 10 万語を 1 回読む | 276 ms | 106 ms | 76 ms |
| 起動から終了まで，この Pome なし | 35.29 ms | 7.73 ms | 0.61 ms |
| 起動から終了まで，`pack` | 52.08 ms | 10.49 ms | 0.72 ms |
| プログラムの大きさ，この Pome なし | 153 KB | 59 KB | 210 KB |
| プログラムの大きさ，`pack` | 526 KB | 364 KB | 594 KB |

起動は，上の例の `pack` と引数を並べて出すだけのプログラムに `-vl9 a.txt b.txt` を渡し，60 回ずつ動かした中央値．1 KB は 1000 バイト．JS は生成した `.mjs` の合計．

## 今後

- オプションの別名，ヘルプに出さないオプション，一緒に使えないオプションの組
- `--color[=WHEN]` のように値を省けるオプションと，一度に決まった数の値を取るオプション
- `--` の後だけに置ける位置引数，未知のサブコマンドを外部のプログラムに渡す仕組み
- シェルの補完
- `Map` のフィールド（`--define KEY=VALUE`）と，record の中の record
- 選択肢ごとの説明と，決まった文の翻訳
- `UInt8`，`UInt`，`UInt64` の値．0.29 では experimental なので入れていない
- 端末の幅に合わせた折り返し．std で幅が取れるようになってから

## テスト

```sh
emela test
emela test --target wasm
emela test --target native
```

- 上に書いた規則と，ヘルプ，誤り，panic の全文を比べる．153 件を JS，WASM，native で通している
- Python 3.13 の `argparse` と共通するオプションと位置引数の組を，乱数で 10 万件作った．native で，読み取った値と誤りになるかどうかが全件一致した．`argparse` では名前の省略を切り，1 回だけのオプションを重ねた場合は誤りとした．サブコマンド，`trailing`，ヘルプはこの比較に含めていない

## 必要な emela

emela 0.29.2 以降．0.30 からは，例の `with Process {` を `with Process() {` と書く（0.29.3 でも書ける）．

## 依存して使う

```sh
emela pome add github:emela-lang/x/cli
```
