# CLAUDE.md

MyBatis の mapper XML を静的解析する lint ツール。Java 製の解析エンジン（CLI）と、
それを呼び出す VS Code 拡張で構成される。このプロジェクトはコードもドキュメントも
すべて AI が書いている。そのため、このファイルとテストが品質を支える前提で作業すること。

## 構成

- `analyzer/` — Java 17 / Gradle（単一モジュール）。解析エンジン + CLI
  - `discovery` ワークスペースから mapper XML / Java ファイルを探す
  - `javaindex` JavaParser で Mapper インターフェースとクラスを索引化する。`CallGraph` は statement の
    呼び出し元（Service、Controller の API まで）をさかのぼるための呼び出しグラフ（`--call-graph`）
  - `xml` SAX による基本チェック（`MapperXmlAnalyzer`）と、ルールごとの DOM ベースの
    validator（`Mapper*Validator`）。`MapperXmlAnalyzer.analyzeFile` が XML ファイルごとに呼ぶ。
    Java ファイルに報告する `MapperMethodStatementValidator` だけは `AnalyzerCli` から呼ぶ
  - `model` `Diagnostic` などのデータ型と、ルール ID の一覧（`RuleIds`）
  - `json` 自前の JSON writer。`cli` `AnalyzerCli` が全体をつなぐ
- `vscode-extension/` — TypeScript。`java -jar analyzer.jar <workspace>` を実行して
  結果を Problems パネルに出すだけの薄いクライアント。`vscode` を import するのは
  `src/extension.ts` だけにして、他のファイルは `node --test` で単体テストできるようにしている
- `fixtures/` — テストと手動確認で使うサンプル。`invalid` 系は **わざと誤りを入れてある**
  ので、正しい形に「直して」はいけない
- `docs/` — アーキテクチャ、ロードマップ、診断 JSON のスキーマ、ルールごとの仕様

CLI と拡張の間の取り決めは JSON 出力と、`--server` モードのやり取りの形式だけ（`docs/diagnostics-schema.md`）。
形式を変えるときは両側とスキーマ文書を同時に更新する。

## コマンド

```sh
# analyzer（Java 17。.sdkmanrc あり。Gradle wrapper 同梱）
cd analyzer
./gradlew test                              # JUnit 5
./gradlew jar                               # build/libs/analyzer.jar（依存込みの fat jar）
java -jar build/libs/analyzer.jar ../fixtures   # 誤りを含む fixture があるので終了コード 1 が正常

# VS Code 拡張（Node 20+）
cd vscode-extension
npm install
npm run compile && npm run lint && npm test
xvfb-run -a npm run test:e2e                # 実際の VS Code を起動して試す(e2e/。画面のない Linux では xvfb-run が要る)

# 配布用パッケージ（Java ランタイム同梱。jar のビルド後に実行）
JAVA_HOME=/path/to/jdk-17 npm run bundle
npx vsce package --target linux-x64
```

配布する拡張機能には jlink で作った最小構成の Java 17 を同梱しているので、利用者は
Java を用意しなくてよい。jlink は実行した OS 向けのランタイムしか作れないため、
プラットフォーム別の VSIX を `.github/workflows/package.yml` で OS ごとに作る。

CI（`.github/workflows/ci.yml`）は上記をすべて実行する。変更後は、関係する側の
テストを手元で通してから完了とすること。

## 作業の進め方

- main は Ruleset で保護されていて、直接 push できない。必ずブランチを作って PR を出す
- マージは merge commit のみ（squash / rebase は無効）
- `Analyzer (Java)` と `VS Code extension (TypeScript)` の CI が通らないとマージできない
- リポジトリは public。会社のコードや実在の SQL、個人を特定できる情報をコミットしない

## リリース手順

1. PR で `vscode-extension/package.json` の `version` を上げ、`vscode-extension/CHANGELOG.md` の「未リリース」をそのバージョンの見出しに変えてマージする
2. main の最新コミットに `vX.Y.Z` タグを付けて push する（`package.json` の version と一致しないと失敗する）
3. `package.yml` が全プラットフォームの VSIX を作り、GitHub Release に添付する
4. 続けて `publish` ジョブが `vsce publish --oidc`（OIDC trusted publishing）で Marketplace に公開する
5. `publish` ジョブが失敗したときは、ユーザーが Release から VSIX をダウンロードし、Marketplace の管理画面（publisher `goddch`）から手動でアップロードする

`darwin-arm64` だけは別のジョブ（`package-darwin-arm64`、`publish-darwin-arm64`）で、先に公開した 3 つのあとから
同じバージョンに追加する。macOS arm64 のランナーは容量不足で順番がなかなか来ず、割り当てられないまま打ち切られることも
あるため。打ち切られたら `gh run rerun <run> --failed` でやり直す。Marketplace は公開後に検証があり、利用できるまで
10 分ほどかかる。

トークン（PAT）による公開は Azure サブスクリプションが必要で、2026-12-01 で廃止されるため使わない。
OIDC 方式は、Marketplace の管理画面の Trusted Publishing に、このリポジトリの `package.yml` を
公開元として登録してある（v0.3.3 から自動公開できている）。vsce は 4.1.0 以上が要る（4.0.0 は
`api-version` を付けずに 400 で失敗していた）。ワークフローのファイル名や environment を変えると、
登録したポリシーと合わなくなって 401 で失敗するので、変えるときはポリシーも直してもらう。
タグの push は、ユーザーの明示的な指示があるときだけ行う。

## 基本方針

- **誤検知を出さないことを最優先する（fail-open）。** 静的に確実と言えないケース
  （`${...}` を含む値、解決できない型や曖昧な型、外部設定に依存するものなど）は
  診断を出さずにスキップする。迷ったら警告しない
- 確実に壊れているものだけ `ERROR`、それ以外は `WARNING`。終了コードは
  ERROR がある場合だけ 0 以外になる
- コンパイル済みのクラスパスは読み込まず、ワークスペースのソースだけで判定する。MyBatis の設定ファイル、
  Spring Boot の設定、ビルドファイルは、手がかりとして読むだけにする（typeAlias の名前、SQL 構文チェックに
  使う DB の推定）。読めなかったり決まらなかったりしても、そのチェックをしないだけで、ほかは動くようにする
- 実行時の依存ライブラリは最小限にする（現在は JavaParser と JSqlParser）。追加するときは理由を説明する。
  JSqlParser は SQL の構文チェックのため（自前で SQL を解析するのは現実的でなく、比較した中で誤検知が
  いちばん少なかった。`docs/sql-parser-evaluation.md`）

## 新しいルールを追加するとき

1. `model/RuleIds.java` に ID を追加する（`mybatis-lint/kebab-case`）
2. 該当する validator に実装する。警告文は `Message.of(英語, 日本語)` で両方書く（`--lang ja` で日本語を出す）
3. `fixtures/` に誤り例と正しい例を追加する
4. テストを書く。検出するケースだけでなく、**fail-open でスキップするケースも**テストする
5. `README.md` と `docs/roadmap.md` を更新する。必要なら `docs/` にルールの仕様を書く

## ドキュメント

- 実装していない機能を、動くかのように README やロードマップに書かない
- 実装や方針を変えたら、同じ変更の中で関係するドキュメントも直す

## コードの書き方

- コメントは日本語で書き、「何をしているか」より「なぜそうしているか」を書く
- 周りのコードの命名や書き方に合わせる
