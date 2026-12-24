# Architecture

`mybatis-lint` is a monorepo with two cooperating pieces:

```
mybatis-lint/
├─ analyzer/            Java 17 Gradle project - the analysis engine + CLI
├─ vscode-extension/     TypeScript VS Code extension - a thin client
├─ fixtures/             Sample mapper XML used by both tests and manual runs
├─ docs/                 This file, the roadmap, the diagnostics schema, rule details
└─ .github/workflows/    CI and platform-specific VSIX packaging
```

## Why a CLI instead of an LSP?

The project deliberately avoids building a Language Server. A
JSON-emitting CLI is much faster to build, is trivially testable with plain
JUnit, and can already be reused from a terminal, a CI pipeline, or a
pre-commit hook — not just from VS Code. If/when incremental,
as-you-type diagnostics are needed, the analyzer's internals (discovery,
parsing, rules) can be wrapped by an LSP server without being rewritten.

## `analyzer/` (Java 17, single Gradle module)

Kept as **one** Gradle module for now. Packages are already split along the
lines a future split would follow, so extracting modules later (e.g. a
`sql-parser` module) is mostly a matter of moving packages:

- `discovery` — walks the workspace for candidate mapper XML files
  (`MapperFileScanner`) and Java sources (`JavaFileScanner`), skipping
  `.git`, `.gradle`, `build`, `target`, `node_modules`, paths given with
  `--exclude` (`ExcludePatterns`), and anything that cannot be read (for
  example Docker volumes owned by another user).
- `javaindex` — parses the Java sources with JavaParser (the only runtime
  dependency). `JavaSources` parses every file once, in parallel, and both
  indexes are built from that result. `JavaMapperIndex` records Mapper interface methods (parameter
  names, `@Param` values, parameter and return types); `JavaTypeIndex`
  records classes and their fields/setters. Nothing is compiled or resolved
  against a classpath, so ambiguous or unresolved types are skipped.
  `CallGraph` (only with `--call-graph`) finds which methods call which, from
  field, parameter and local variable types, imports and the same package,
  and keeps the methods reachable upward from mapper methods, marking HTTP
  endpoints, `@Scheduled` jobs, listeners and `main` as entry points.
- `xml` — the rule checks. `MapperXmlAnalyzer` parses each file with SAX
  (`SafeXmlParserFactory`) for the basic structural rules, then runs the
  DOM-based validators:
  - `MapperReferenceValidator` — `<include>`, resultMap references,
    inheritance, duplicate IDs, typeAlias candidates, resultMap properties
  - `MapperParameterValidator` — undefined parameter references
  - `MapperParameterTypeValidator` — `parameterType` vs. Java argument type
  - `MapperResultTypeValidator` — `resultType` vs. Java return type

  `MapperSqlSyntaxValidator` builds each statement's SQL with
  `DynamicSqlRenderer` (the same rules as the extension's SQL preview, read
  by `MapperXmlTree`, which keeps the XML offset of every character so errors
  are reported in the XML) and parses it with JSqlParser. Both renderers are
  tested against the shared fixture in `fixtures/sql-render/`.

  `MapperSqlFragmentIndex` and `MapperResultMapIndex` are built once over all
  mapper files, so references across files can be resolved. Every validator
  reads XML through `XmlSources`; during one CLI run it caches each file's
  text and DOM, so a file is parsed once instead of once per validator.
- `sql` — SQL syntax checking: `SqlDialect` (Oracle, PostgreSQL, MySQL),
  `SqlDialectDetector` (guesses the database from JDBC URLs, driver names and
  driver dependencies in settings and build files found by
  `ProjectSettingsScanner`; only a single database counts), and
  `SqlSyntaxChecker` (JSqlParser with a timeout; skips SQL the parser is known
  not to read, such as PL/SQL blocks and Oracle's `RETURNING ... INTO`).
- `model` — `Diagnostic`, `Range`, `Position`, `Severity`, and the canonical
  list of rule IDs (`RuleIds`).
- `json` — a small hand-written JSON writer (see below for why).
- `cli` — `AnalyzerCli` builds the indexes, analyzes every mapper file, and
  writes the JSON report; `Main` is the thin `public static void main` entry
  point. `DiagnosticFilter` runs last and drops diagnostics for rules turned
  off with `--disable` and lines or files silenced with
  `mybatis-lint-disable-next-line` / `mybatis-lint-disable-file` comments, so
  every rule is silenced the same way.

### Why no JSON library dependency?

Runtime dependencies are kept to a minimum (currently JavaParser only). A
JSON library would be used purely to serialize a small, fixed-shape list of
diagnostics, so a short hand-written writer (`JsonWriter`) is used instead.
This keeps the jar small and avoids adding license/dependency notes for a
task this simple. This is deliberately not a general-purpose JSON library;
if the output shape grows significantly more complex, revisit this decision.

### Extension points for future work

- **SQL parsing** (Oracle syntax validation): not implemented yet.
  The plan is to add a `sqlparser` package with a small `SqlParser`
  interface, and an adapter around a third-party Oracle-capable parser
  (candidates: Druid's SQL parser, or JSqlParser). See `roadmap.md`.
- **Dynamic SQL branch expansion** (`<if>`/`<choose>` producing invalid SQL
  only in some branches): not implemented in this PR; requires both of the
  above extension points to be useful, since expanding branches without
  parsing the resulting SQL doesn't help.

## `vscode-extension/` (TypeScript, strict mode)

- `src/extension.ts` — the only file that imports `vscode`. Registers the
  `mybatisLint.checkWorkspace` command, resolves settings, spawns the
  analyzer, and publishes results to a `vscode.DiagnosticCollection`.
- `src/analyzerRunner.ts` — spawns
  `java -XX:TieredStopAtLevel=1 -jar <jar> [--exclude <glob>]... [--disable <rule>]... <workspace>`
  (a run lasts a second or two, too short for the C2 JIT to pay off)
  (one option per entry of the `mybatisLint.exclude` and
  `mybatisLint.disabledRules` settings) and collects
  stdout; a non-zero exit code is *expected* whenever diagnostics exist, so
  it is not itself treated as failure.
- `src/analyzerServer.ts` — keeps one `java -jar <jar> --server` process
  running and sends it a request per check (`mybatisLint.keepAnalyzerRunning`,
  on by default). The server keeps the JIT warm and re-reads only files whose
  modification time or size changed (`AnalyzerCli.Caches`). If the server
  fails, `extension.ts` runs the analyzer once for that check instead, and
  stops using the server after two failures in a row.
- `e2e/` — end-to-end tests: `runTest.ts` starts a real VS Code with the
  extension and the small workspace in `e2e/workspace`, and `suite/index.ts`
  checks definitions, hover, completion, references, rename, CodeLens and the
  SQL preview through VS Code's own commands. CI runs them under `xvfb-run`.
- `src/parseAnalyzerOutput.ts` — parses/validates the analyzer's JSON.
- `src/diagnosticsMapper.ts` — pure conversion from the analyzer's 1-based
  JSON schema to 0-based, VS-Code-shaped diagnostics, grouped by file URI.
- `src/jarPathResolver.ts` — resolves the analyzer jar path from the
  `mybatisLint.analyzerJarPath` setting, falling back to the bundled jar and
  then to `analyzer/build/libs/analyzer.jar` during development.
- `src/javaPathResolver.ts` — resolves the Java executable: the
  `mybatisLint.javaPath` setting, then the bundled `jre/`, then `JAVA_HOME`,
  SDKMAN, and finally `java` on the PATH.
- `src/insertColumnHints.ts` — finds which INSERT column each `VALUES` value
  or `SELECT` item belongs to, for the faint, lined-up text `extension.ts` shows at the end of each line. It
  reads the open document directly, so it does not run the analyzer.
- `src/callTree.ts` — turns the analyzer's `callGraph` into the "MyBatis
  Callers" tree (children built on expand, recursive calls not repeated) and
  the "Called from ..." CodeLens summary (entry points reached, HTTP first).
- `src/navigation.ts` — finds, in raw XML / Java text, what a "Go to
  Definition" request points at (a statement id, `<include refid>`,
  `resultMap`) and where its target is; `extension.ts` searches the files.
- `src/javaSource.ts` — a forgiving text-level reader of Java source (fields,
  getters/setters, method signatures with `@Param`) for editor assistance.
  Lint rules use the analyzer's JavaParser index instead.
- `src/mapperAssist.ts` — hover text and completion items for mapper XML,
  from the XML text and the Java types `extension.ts` looks up.
- `src/mapperXml.ts` — a small, forgiving XML reader (Node has no XML parser
  and the extension has no runtime dependencies), used by the SQL preview.
- `src/chatPrompt.ts` — the text the SQL preview puts into the Copilot Chat
  input (the SQL, statement, database and parameters without a value).
- `src/javaConstants.ts` — reads the values of the Java constants used as
  `${@com.example.Const@NAME}` or `${@com.example.Const@NAME.code}` from source
  text, so the preview can fill them in. It loads the files a value depends on
  and returns the value only when it is certain, otherwise the reason. The
  value is worked out by `src/javaInterpreter.ts`, which follows field
  initializers, constructors, getters and static methods without compiling or
  running anything; code it cannot follow makes only the values it may change
  unknown. It uses `src/javaSyntax.ts` (tokens, class members, statements and
  expressions), `src/javaLombok.ts` (the members Lombok generates),
  `src/javaClasses.ts` (which class a name means, and its superclasses),
  `src/javaOverloads.ts` (which method or constructor a call means) and
  `src/javaValues.ts` (operators, conversions and common JDK methods).
- `src/sqlPreview.ts` — builds the plain SQL of a statement for chosen
  branches, following MyBatis's rules for `<where>`, `<set>`, `<trim>`,
  `<foreach>` and `<include>`. The analyzer's `DynamicSqlRenderer` follows the
  same rules for the SQL syntax check; both are tested against
  `fixtures/sql-render/`. `src/sqlPreviewHtml.ts` is the panel's page;
  it only draws what the extension sends, inserting text with `textContent`.
- `src/quickFixes.ts` — remembers each diagnostic's `suggestion` so that
  `extension.ts` can offer it as a "Change to '...'" quick fix.
- `src/summaryMessage.ts` — builds the notification shown after a check,
  including the "no mapper XML found" case.
- `src/checkScheduler.ts` — decides when save-triggered checks run: saves are
  debounced, and a save during a run queues a single follow-up run instead
  of a concurrent one.

`extension.ts` also writes each run (paths used, analyzer stderr such as
skipped unreadable folders, duration, summary) to the "MyBatis Lint" output
channel. The analyzer keeps stdout for JSON only, so these notes travel on
stderr.

Everything except `extension.ts` is free of any `vscode` import, so it can
be unit tested with the Node.js built-in test runner (`node --test`)
without spinning up a real Extension Host. This keeps the test suite fast
while still covering the logic that is easy to get wrong (position
conversion, JSON validation, argument building, error messages).

## Data contract between the two halves

The analyzer's JSON output is the only contract between the CLI and the
extension (or any other consumer). It is documented in full in
[`diagnostics-schema.md`](./diagnostics-schema.md).
