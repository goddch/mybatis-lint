# SQL プレビュー

mapper XML の statement を、MyBatis のタグを取り除いた SQL として表示する機能です。
Markdown のプレビューと同じように、エディタの横にパネルを開きます。

## 開き方

- mapper XML のエディタで **Ctrl+Shift+V**(Mac は Cmd+Shift+V)
- エディタ右上のプレビューのボタン
- コマンドパレットの **MyBatis Lint: Show SQL Preview**

カーソルがある `<select>` / `<insert>` / `<update>` / `<delete>` を表示します。カーソルを別の
statement に移すと、表示も切り替わります。編集すると、保存しなくても表示が変わります。

## 画面

上から、statement とコピーのボタン、組み立てた SQL(色分けあり)、分岐、パラメータの順に並びます。
分岐とパラメータの見出しを押すと折りたためます(状態は覚えておきます)。
パネルの幅を狭めると、ボタンを statement の名前の下に、入力欄をパラメータの名前の下に移します。

表示する言語は、VS Code の表示言語に合わせます(日本語なら日本語)。設定
`mybatisLint.language`(`auto` / `en` / `ja`)で固定することもできます。この設定は警告文にも効きます。
以前の `mybatisLint.previewLanguage` も、`mybatisLint.language` が `auto` の間は使われます。

## 分岐の切り替え

パネルで分岐を選びます。「Pick branches from values」をオンにすると、入力した値で `test` の条件を
評価して、決まる分岐は自動で選びます(下の「値から分岐を選ぶ」)。

| タグ | パネルでの操作 | 既定 |
|---|---|---|
| `<if>` | チェックボックスでオン・オフ | オン |
| `<choose>` | どの `<when>` / `<otherwise>` を使うか | 最初の `<when>` |
| `<foreach>` | 繰り返す回数(0〜20) | 2 回(区切り文字が見えるように) |

各分岐の条件の下に、その分岐が追加する SQL を「追加」として薄く表示します(長いものは途中まで)。
入れ子の分岐は字下げして表示します。外側の `<if>` をオフにすると、内側の分岐は表示されません。

MyBatis と同じ規則で、次のタグも組み立てます。

- `<where>`:先頭の `AND` / `OR` を取り除き、中身がなければ `WHERE` ごと出さない
- `<set>`:先頭と末尾のカンマを取り除く
- `<trim>`:`prefix` / `prefixOverrides` / `suffix` / `suffixOverrides` のとおりにする
- `<include>`:別ファイルの `<sql>` も展開し、`<property>` の値を `${...}` に入れる
- `<foreach>`:`#{item}` / `#{item.name}` は `:ids_0` / `:users_0_name` のように何回目かがわかる名前にし、
  `#{index}` は回数の数字にする
  回数を 0 にすると、MyBatis と同じく `open` / `close` も含めて何も出さない
- 隣り合うタグや文字の間には、MyBatis と同じく空白を入れる(`= 1<if ...>AND` は `= 1 AND`)。`<where>` / `<set>` / `<trim>` の
  中では、MyBatis 3.5.19 までは空白が入らず `= 1AND` になる。バージョンはわからないので、プレビューではいつも入れる
- `<bind>` は変数を定義するだけなので、SQL には何も出さない(その変数を使う `#{...}` はパラメータのまま)。
  `<selectKey>` は別の SQL として実行されるので表示しない

## 値から分岐を選ぶ

「Pick branches from values」をオンにすると、パラメータの入力欄に入れた値で `<if>` / `<when>` の
`test` を評価します。条件だけで使う名前(`#{...}` には出てこないもの)にも入力欄を出します(`(test)` と表示)。

- 値は SQL と同じ書き方で入れます:`'abc'`(文字列)、`123`、`NULL`、`true` / `false`
- `ids.size() > 0` のようなコレクションの大きさは、その `<foreach>` の繰り返し回数を使います
- 決まった分岐は「(from values)」と表示され、手で切り替えられなくなります。値が入っていない、
  対応していない式(`name.matches(...)` など)を使っている、などで決まらない分岐は、手で選んだものを使います
- `<choose>` は、上の `<when>` から順に評価し、最初に成り立つものを使います。途中に決まらない `<when>` が
  あれば、手で選んだものを使います

評価は OGNL(MyBatis が使う式の言語)に合わせているので、MyBatis のよくある落とし穴もそのまま再現します。

- `type == 'A'` の `'A'` は 1 文字なので char になり、String の `"A"` とは等しくなりません。`'A'` を入力しても
  この `<when>` は選ばれません(`single-char-literal-comparison` が警告するもの)
- 数値と `''` を比べると、`''` は 0 として扱われます。`status` に `0` を入れると `status != ''` は false になります
  (`numeric-empty-string-comparison` が警告するもの)

対応している式:`==` / `!=` / `<` / `>` / `<=` / `>=`(`eq` / `neq` / `lt` / `gt` / `lte` / `gte` も)、`and` / `or` / `not`
(`&&` / `||` / `!` も)、括弧、`null` / `true` / `false`、数値、文字列、`.size()` / `.length()` / `.isEmpty()` / `.trim()`。
`<foreach>` の中の `item` / `index` を使う条件は評価しません。

## パラメータの書き方

| 選択肢 | `#{userName}` の出力 | 使い方 |
|---|---|---|
| `:name`(既定) | `:userName` | DBeaver などに貼り付けて実行すると、値を入力する画面が出る |
| `?` | `?` | JDBC と同じ形 |
| typed values | パネルで入力した値(`'abc'`、`123`、`DATE '2026-01-31'` など。未入力なら `:userName`) | そのまま実行できる SQL にする |

`user.name` のような名前は `:user_name` にします(多くの SQL クライアントは名前に `.` を使えないため)。

`${...}` は値が SQL にそのまま入るので、どの選択肢でもパネルに入力欄を出し、入力した文字列を
そのまま埋め込みます。入力しなければ `${...}` のまま残ります。

### Java の定数

`${@com.example.Const@ACTIVE}` のように Java の定数を使っているところは、ワークスペースの Java ソースから値を
読み取り、最初から入力欄と SQL に入れておきます。入力欄には「Java の定数」と表示します。パッケージ名は長いので、
名前は `Const@ACTIVE` のように短くし、カーソルを合わせると全体を表示します。

- 別の値を入力すると、その値に変わります。入力欄の横の「初期値に戻す」を押すと、定数の値に戻ります。
  入力欄を空にしたときは、ほかの `${...}` と同じく `${...}` のまま表示します
- 定数の値は、Java ファイルを保存すると読み直します
- 読み取れるのは、値が確実にわかる `static final` のフィールド(とインターフェースの定数、enum の要素)です。文字列、文字、
  数値、`true` / `false` と、それらや別の定数を `+` でつないだものに対応しています。親クラスやインターフェースから
  受け継いだ定数、入れ子のクラス(`Const$Inner`)、import した別のクラスの定数もたどります
- 定数が `new` で作ったオブジェクトのときは、`${@com.example.Const@ACTIVE.code}` のようにプロパティをたどって読み取ります
  (`.getCode()` と書いても同じです)。コンストラクタに渡した値(private の定数でもかまいません)がどのフィールドに入り、
  getter が何を返すかを、Java ソースの書いてある順に追って調べます。Java を実行するわけではありません

  ```java
  private static final String ACTIVE_CODE = "1";
  public static final Status ACTIVE = new Status(ACTIVE_CODE, "有効");   // ACTIVE.code は "1"
  ```

- 値がわからないときは、`${...}` のまま残し、入力欄は空にして、その下に理由を表示します(`Status.java の 12 行目を
  読み取れませんでした。` など)。出力パネルの「MyBatis Lint」にも同じ理由を残します

オブジェクトの定数では、次のような書き方も追います。

| 書き方 | 例 |
| --- | --- |
| 親クラスを継承している | `class Status extends ValueObject`。フィールドや getter が親クラスにあるもの、`super(code)` で渡すもの、抽象メソッドを子クラスで書いたものも追います |
| コンストラクタで値を確かめたり直したりする | `if (code == null) { throw ... }`、`Objects.requireNonNull(code)`、`code.trim()`、`this(code, "")` |
| `new` を直接書いていない | `Status.of("1")` のような static メソッド、`Level.HIGH` のような enum の要素 |
| Lombok を使っている | `@Value`、`@Data`、`@Getter`、`@AllArgsConstructor`、`@RequiredArgsConstructor` |
| オブジェクトの中にオブジェクトがある | `${@com.example.Const@ACTIVE.status.code}` |
| オブジェクトそのものを書いている | `${@com.example.Const@ACTIVE}`。クラスに書いてある `toString()` の結果を使います |

次のものは読み取りません。

- `final` でない定数、`static` ブロックの中で値を入れる定数、値を書いていない(`null` の)もの
- 値がワークスペースにソースのないクラスで決まるもの。親クラスのソースがなくても、値が自分のクラスのフィールドだけで
  決まるときは読み取ります
- 同じ名前のクラスが複数のモジュールにあって、値が違うもの
- 値を決めるところで、ループ、`switch`、`try`、配列、`Map`、ラムダ式、`String.format`、`BigDecimal`、`float`、小数の計算などを
  使っているもの。record と、Lombok の `@Builder` や `toString()` も読み取りません

**Copy SQL** で、表示している SQL をクリップボードにコピーします。

## Copilot Chat に渡す

パネルの「Copilot Chat に渡す」ボタンか、プレビューのタブを右クリックして「SQL を Copilot Chat に渡す」を選ぶと、
Copilot Chat の入力欄に次の内容を入れます。送信はしないので、「SQL*Plus で実行して」などと書き足してから送ります。

- 組み立てた SQL。「パラメータの書き方」が何でも、入力した値と定数の値を入れる。値がないものは `:name` や `${...}` のまま
- statement の名前(namespace と id)
- DB の種類。statement の `databaseId`、なければ直前のチェックで判定した DB。どちらもなければ書かない
- 値が決まっていないパラメータの一覧

入力欄に書きかけの文章があると、置き換わります(チャットの入力欄で元に戻せます)。Copilot がない環境、チャットを
使えない環境、VS Code 1.85(入力欄に入れるだけの指定がなく、すぐ送信されてしまう)では、同じ内容をクリップボードに
コピーします。DB の接続情報は読み取らず、渡すこともありません。

## できないこと

- `test` の条件のうち、メソッドの呼び出し(`.size()` などを除く)や Java の定数を使うものの評価
- `@SelectProvider` など、Java で組み立てる SQL
- 表示は MyBatis の組み立て方に合わせていますが、空白や改行は読みやすいように整えています
  (句の始まり(`SELECT`、`FROM`、`WHERE` など)は行頭、そのほかの行は 2 文字下げ)。文字列リテラルの中の空白は変えません
