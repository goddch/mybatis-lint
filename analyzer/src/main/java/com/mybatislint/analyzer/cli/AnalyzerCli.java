package com.mybatislint.analyzer.cli;

import com.mybatislint.analyzer.discovery.ExcludePatterns;
import com.mybatislint.analyzer.discovery.MapperFileScanner;
import com.mybatislint.analyzer.discovery.ProjectSettingsScanner;
import com.mybatislint.analyzer.javaindex.CallGraph;
import com.mybatislint.analyzer.javaindex.JavaMapperIndex;
import com.mybatislint.analyzer.javaindex.JavaSources;
import com.mybatislint.analyzer.javaindex.JavaTypeIndex;
import com.mybatislint.analyzer.model.Diagnostic;
import com.mybatislint.analyzer.model.Severity;
import com.mybatislint.analyzer.sql.SqlDialect;
import com.mybatislint.analyzer.sql.SqlDialectDetector;
import com.mybatislint.analyzer.xml.MapperDuplicateStatementValidator;
import com.mybatislint.analyzer.xml.MapperMethodStatementValidator;
import com.mybatislint.analyzer.xml.MapperResultMapColumnValidator;
import com.mybatislint.analyzer.xml.MapperResultMapIndex;
import com.mybatislint.analyzer.xml.MapperSqlFragmentIndex;
import com.mybatislint.analyzer.xml.MapperSqlSyntaxValidator;
import com.mybatislint.analyzer.xml.MapperStatementIndex;
import com.mybatislint.analyzer.xml.MapperUnusedDefinitionValidator;
import com.mybatislint.analyzer.xml.MapperXmlAnalyzer;
import com.mybatislint.analyzer.xml.MybatisConfigAliases;
import com.mybatislint.analyzer.xml.XmlSources;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Supplier;

/**
 * Orchestrates discovery + analysis of every mapper XML file under a
 * workspace root. This is the reusable core invoked by {@code Main} (and,
 * indirectly, by the VS Code extension via the packaged CLI jar).
 */
public final class AnalyzerCli {

    private final ExcludePatterns excludes;
    private final MapperFileScanner scanner;
    private final MapperXmlAnalyzer analyzer;
    private final List<String> disabledRules;
    /** {@code auto}、{@code off}、または DB 名({@link SqlDialect#fromName})。 */
    private String sqlDialectSetting = "auto";
    private boolean buildCallGraph;

    public AnalyzerCli() {
        this(ExcludePatterns.none());
    }

    public AnalyzerCli(ExcludePatterns excludes) {
        this(excludes, List.of());
    }

    /** {@code disabledRules} の診断は出さない(ルール ID は {@code mybatis-lint/} を省略してよい)。 */
    public AnalyzerCli(ExcludePatterns excludes, List<String> disabledRules) {
        this(excludes, new MapperFileScanner(excludes), new MapperXmlAnalyzer(), disabledRules);
    }

    public AnalyzerCli(MapperFileScanner scanner, MapperXmlAnalyzer analyzer) {
        this(ExcludePatterns.none(), scanner, analyzer, List.of());
    }

    private AnalyzerCli(ExcludePatterns excludes, MapperFileScanner scanner, MapperXmlAnalyzer analyzer,
                        List<String> disabledRules) {
        this.excludes = excludes;
        this.scanner = scanner;
        this.analyzer = analyzer;
        this.disabledRules = List.copyOf(disabledRules);
    }

    /** Result of running the analyzer against a workspace root. */
    public static final class Result {
        private final List<Diagnostic> diagnostics;
        private final int mapperFileCount;
        private final CallGraph callGraph;
        private final SqlDialect sqlDialect;

        public Result(List<Diagnostic> diagnostics, int mapperFileCount) {
            this(diagnostics, mapperFileCount, null, null);
        }

        public Result(List<Diagnostic> diagnostics, int mapperFileCount, CallGraph callGraph, SqlDialect sqlDialect) {
            this.diagnostics = diagnostics;
            this.mapperFileCount = mapperFileCount;
            this.callGraph = callGraph;
            this.sqlDialect = sqlDialect;
        }

        /** ワークスペース全体の DB。決まらなかったときと、構文チェックがオフのときは null。 */
        public SqlDialect getSqlDialect() {
            return sqlDialect;
        }

        /** {@link #withCallGraph()} を指定したときの呼び出しグラフ。指定しなければ null。 */
        public CallGraph getCallGraph() {
            return callGraph;
        }

        public List<Diagnostic> getDiagnostics() {
            return diagnostics;
        }

        /** Number of well-formed XML files with a {@code <mapper>} root element that were analyzed. */
        public int getMapperFileCount() {
            return mapperFileCount;
        }

        public boolean hasErrors() {
            return diagnostics.stream().anyMatch(d -> d.getSeverity() == Severity.ERROR);
        }
    }

    /**
     * 解析をまたいで、変わっていないファイルの読み込み結果を使い回すための置き場所。
     * {@code --server} のように同じプロセスで何度も解析するときに渡す。
     */
    public static final class Caches {
        private final JavaSources.Cache javaSources = new JavaSources.Cache();
        private final XmlSources.Store xmlSources = new XmlSources.Store();
    }

    public Result run(Path workspaceRoot) {
        return run(workspaceRoot, null);
    }

    /** {@code caches} があれば、前の解析から変わっていないファイルは読み直さない。 */
    /**
     * SQL の構文チェックに使う DB。{@code auto}(既定)は設定ファイルとビルドファイルから推定し、
     * {@code off} はチェックしない。
     */
    public AnalyzerCli withSqlDialect(String setting) {
        this.sqlDialectSetting = setting == null || setting.isBlank() ? "auto" : setting.trim();
        return this;
    }

    /**
     * statement の呼び出し元をさかのぼるための呼び出しグラフも作る。拡張機能の「呼び出し元」の表示で使う。
     * CLI や CI では要らないので、指定したときだけ作る。
     */
    public AnalyzerCli withCallGraph() {
        this.buildCallGraph = true;
        return this;
    }

    public Result run(Path workspaceRoot, Caches caches) {
        // 索引づくりと validator ごとに同じ XML を読み直さないよう、解析の間だけ読んだ結果を覚えておく。
        try (XmlSources.Scope ignored = XmlSources.cached(caches == null ? null : caches.xmlSources)) {
            return analyze(workspaceRoot, caches == null ? null : caches.javaSources);
        }
    }

    private Result analyze(Path workspaceRoot, JavaSources.Cache javaCache) {
        List<Diagnostic> diagnostics = new ArrayList<>();
        // Java ファイルの構文解析は時間がかかるので、1 回だけ行って両方の索引で使う。
        JavaSources javaSources = JavaSources.parse(workspaceRoot, excludes, javaCache);
        JavaMapperIndex javaIndex = JavaMapperIndex.build(javaSources);
        // typeAlias 検証(未解決候補の検出)は、Mapper インターフェースだけでなく
        // ワークスペース内の Java クラス/インターフェース全般の simple name を
        // 知る必要があるため、専用の索引を別途作る。
        JavaTypeIndex typeIndex = JavaTypeIndex.build(javaSources);
        List<Path> mapperFiles = scanner.scan(workspaceRoot);
        // mybatis-config.xml の <typeAlias alias="..."> で登録された alias も、
        // ワークスペースにある型として扱う。
        typeIndex.addRegisteredAliases(MybatisConfigAliases.collect(mapperFiles));
        // <include refid="namespace.sqlId"> は別ファイルの <sql id> を参照できる。
        // そのため、各ファイルを個別に解析する前にワークスペース内の SQL fragment を
        // 一度だけ索引化し、全ファイルの解析で共有する。
        MapperSqlFragmentIndex sqlFragmentIndex = MapperSqlFragmentIndex.build(mapperFiles);
        MapperResultMapIndex resultMapIndex = MapperResultMapIndex.build(mapperFiles);
        // scanner は pom.xml なども含むすべての XML を返すため、「mapper が 1 つも
        // 見つからなかった」と「問題がなかった」を利用者が区別できるよう、
        // ルートが <mapper> だったファイルの数を別に数えておく。
        int mapperFileCount = 0;
        for (Path file : mapperFiles) {
            Path relative = relativize(workspaceRoot, file);
            MapperXmlAnalyzer.FileResult fileResult = analyzer.analyzeFile(file, relative, file.toUri().toString(),
                    javaIndex, sqlFragmentIndex, typeIndex, resultMapIndex);
            diagnostics.addAll(fileResult.getDiagnostics());
            if (fileResult.isMapperFile()) {
                mapperFileCount++;
            }
        }
        // Java の Mapper メソッドに対応する statement がないものは、Java ファイルに報告する。
        MapperStatementIndex statementIndex = MapperStatementIndex.build(mapperFiles);
        diagnostics.addAll(new MapperMethodStatementValidator(javaIndex, statementIndex)
                .validate(file -> relativize(workspaceRoot, file)));
        // 同じ namespace の別ファイルにある同じ id は、ファイルを 1 つずつ見ていてはわからない。
        diagnostics.addAll(new MapperDuplicateStatementValidator(statementIndex)
                .validate(file -> relativize(workspaceRoot, file)));
        // resultMap がどの select から使われているかは、ワークスペース全体を見ないとわからない。
        diagnostics.addAll(new MapperResultMapColumnValidator(mapperFiles)
                .validate(file -> relativize(workspaceRoot, file)));
        // 使われているかどうかは、ワークスペースのすべての XML と Java を見ないとわからない。
        diagnostics.addAll(new MapperUnusedDefinitionValidator(mapperFiles, javaIndex, javaSources)
                .validate(file -> relativize(workspaceRoot, file)));
        SqlSyntaxResult sqlSyntax = checkSqlSyntax(workspaceRoot, mapperFiles);
        diagnostics.addAll(sqlSyntax.diagnostics());
        // 止められたルールや抑制コメントの対象は、どのルールでも同じ扱いにするため最後にまとめて除く。
        CallGraph callGraph = buildCallGraph ? callGraph(javaSources, statementIndex) : null;
        return new Result(new DiagnosticFilter(disabledRules).apply(diagnostics), mapperFileCount, callGraph,
                sqlSyntax.dialect());
    }

    /**
     * SQL の構文チェック。どの DB の文法で読むかと、読めた statement の数を stderr に出す
     * (拡張機能のログに表示され、チェックが動いていないときに理由がわかる)。
     */
    private SqlSyntaxResult checkSqlSyntax(Path workspaceRoot, List<Path> mapperFiles) {
        if (sqlDialectSetting.equalsIgnoreCase("off")) {
            System.err.println("SQL syntax check: off (turned off in the settings).");
            return new SqlSyntaxResult(List.of(), null);
        }
        SqlDialect dialect;
        String reason;
        if (sqlDialectSetting.equalsIgnoreCase("auto")) {
            List<Path> candidates = new ArrayList<>(mapperFiles);
            candidates.addAll(new ProjectSettingsScanner(excludes).scan(workspaceRoot));
            SqlDialectDetector.Detection detection =
                    SqlDialectDetector.detect(candidates, file -> relativize(workspaceRoot, file));
            dialect = detection.dialect();
            reason = detection.reason();
        } else {
            dialect = SqlDialect.fromName(sqlDialectSetting);
            reason = dialect == null ? "unknown database '" + sqlDialectSetting + "'" : "set in the settings";
        }
        MapperSqlSyntaxValidator.Output output = new MapperSqlSyntaxValidator(mapperFiles, dialect)
                .validate(file -> relativize(workspaceRoot, file));
        MapperSqlSyntaxValidator.Stats stats = output.stats();
        String target = dialect == null
                ? "only statements with a known databaseId; the database could not be decided (" + reason + ")"
                : dialect.displayName() + " (" + reason + ")";
        System.err.println("SQL syntax check: " + target + ". Checked " + stats.checked()
                + " statement(s), skipped " + stats.skipped() + " (${...}, unknown database, or SQL the parser"
                + " cannot read).");
        return new SqlSyntaxResult(output.diagnostics(), dialect);
    }

    private record SqlSyntaxResult(List<Diagnostic> diagnostics, SqlDialect dialect) {
    }

    /**
     * 呼び出しグラフは表示のためだけのものなので、作れなくても警告の解析は止めない。
     * 想定していない書き方のソースで失敗したときは、空のグラフにして理由を stderr(拡張機能のログ)に出す。
     */
    private static CallGraph callGraph(JavaSources javaSources, MapperStatementIndex statementIndex) {
        return callGraphOrEmpty(() -> CallGraph.build(javaSources, statementIds(statementIndex)));
    }

    static CallGraph callGraphOrEmpty(Supplier<CallGraph> build) {
        try {
            return build.get();
        } catch (RuntimeException | StackOverflowError e) {
            System.err.println("Call graph skipped: " + e);
            return CallGraph.empty();
        }
    }

    private static Map<String, Set<String>> statementIds(MapperStatementIndex index) {
        Map<String, Set<String>> ids = new LinkedHashMap<>();
        index.occurrences().forEach((namespace, byId) -> ids.put(namespace, new LinkedHashSet<>(byId.keySet())));
        return ids;
    }

    private static Path relativize(Path workspaceRoot, Path file) {
        try {
            return workspaceRoot.toAbsolutePath().normalize()
                    .relativize(file.toAbsolutePath().normalize());
        } catch (IllegalArgumentException e) {
            return file;
        }
    }
}
