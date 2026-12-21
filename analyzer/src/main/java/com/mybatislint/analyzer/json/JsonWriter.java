package com.mybatislint.analyzer.json;

import com.mybatislint.analyzer.javaindex.CallGraph;
import com.mybatislint.analyzer.model.Diagnostic;
import com.mybatislint.analyzer.model.Language;
import com.mybatislint.analyzer.model.Severity;
import com.mybatislint.analyzer.sql.SqlDialect;

import java.util.List;

/**
 * Serializes analysis results to a small, deterministic JSON document.
 *
 * <p>No third-party JSON library is used: the output shape is simple and
 * fixed, so a tiny hand-written writer keeps the analyzer's dependency
 * footprint minimal. See {@code docs/diagnostics-schema.md} for the schema.
 */
public final class JsonWriter {

    private JsonWriter() {
    }

    /**
     * @param mapperFileCount number of analyzed files whose root element was {@code <mapper>}
     */
    public static String write(List<Diagnostic> diagnostics, int mapperFileCount) {
        return write(diagnostics, mapperFileCount, Language.EN);
    }

    /**
     * @param mapperFileCount number of analyzed files whose root element was {@code <mapper>}
     * @param language        the language of the {@code message} fields
     */
    public static String write(List<Diagnostic> diagnostics, int mapperFileCount, Language language) {
        return write(diagnostics, mapperFileCount, language, null, null);
    }

    /**
     * @param callGraph {@code --call-graph} を指定したときの呼び出しグラフ。null なら出力しない
     * @param sqlDialect ワークスペース全体の DB。決まらなければ null で、出力しない
     */
    public static String write(List<Diagnostic> diagnostics, int mapperFileCount, Language language,
                               CallGraph callGraph, SqlDialect sqlDialect) {
        long errorCount = diagnostics.stream().filter(d -> d.getSeverity() == Severity.ERROR).count();
        long warningCount = diagnostics.stream().filter(d -> d.getSeverity() == Severity.WARNING).count();

        StringBuilder sb = new StringBuilder();
        sb.append("{\n");
        sb.append("  \"schemaVersion\": 1,\n");
        sb.append("  \"summary\": {\n");
        if (sqlDialect != null) {
            sb.append("    \"sqlDialect\": \"").append(sqlDialect.id()).append("\",\n");
        }
        sb.append("    \"mapperFileCount\": ").append(mapperFileCount).append(",\n");
        sb.append("    \"fileCount\": ").append(countDistinctFiles(diagnostics)).append(",\n");
        sb.append("    \"errorCount\": ").append(errorCount).append(",\n");
        sb.append("    \"warningCount\": ").append(warningCount).append("\n");
        sb.append("  },\n");
        sb.append("  \"diagnostics\": [\n");
        for (int i = 0; i < diagnostics.size(); i++) {
            Diagnostic d = diagnostics.get(i);
            sb.append("    {\n");
            sb.append("      \"file\": \"").append(escape(d.getFile().toString().replace('\\', '/'))).append("\",\n");
            sb.append("      \"uri\": \"").append(escape(d.getUri())).append("\",\n");
            sb.append("      \"ruleId\": \"").append(escape(d.getRuleId())).append("\",\n");
            sb.append("      \"severity\": \"").append(d.getSeverity().toJson()).append("\",\n");
            sb.append("      \"message\": \"").append(escape(d.getMessage(language))).append("\",\n");
            if (d.getSuggestion() != null) {
                sb.append("      \"suggestion\": \"").append(escape(d.getSuggestion())).append("\",\n");
            }
            sb.append("      \"range\": {\n");
            sb.append("        \"start\": { \"line\": ").append(d.getRange().getStart().getLine())
                    .append(", \"character\": ").append(d.getRange().getStart().getCharacter()).append(" },\n");
            sb.append("        \"end\": { \"line\": ").append(d.getRange().getEnd().getLine())
                    .append(", \"character\": ").append(d.getRange().getEnd().getCharacter()).append(" }\n");
            sb.append("      }\n");
            sb.append("    }").append(i < diagnostics.size() - 1 ? ",\n" : "\n");
        }
        sb.append(callGraph == null ? "  ]\n" : "  ],\n");
        if (callGraph != null) {
            writeCallGraph(sb, callGraph);
        }
        sb.append("}\n");
        return sb.toString();
    }

    /** 拡張機能が statement の呼び出し元を木の形で表示するためのグラフ。形は docs/diagnostics-schema.md を参照。 */
    private static void writeCallGraph(StringBuilder sb, CallGraph graph) {
        sb.append("  \"callGraph\": {\n");
        sb.append("    \"statements\": [");
        List<CallGraph.StatementCallers> statements = graph.statements();
        for (int i = 0; i < statements.size(); i++) {
            CallGraph.StatementCallers statement = statements.get(i);
            sb.append(i == 0 ? "\n" : ",\n");
            sb.append("      { \"namespace\": \"").append(escape(statement.namespace()))
                    .append("\", \"id\": \"").append(escape(statement.id())).append("\", \"callers\": ");
            writeCallers(sb, statement.callers());
            sb.append(" }");
        }
        sb.append(statements.isEmpty() ? "],\n" : "\n    ],\n");
        sb.append("    \"methods\": {");
        boolean first = true;
        for (CallGraph.MethodNode method : graph.methods().values()) {
            sb.append(first ? "\n" : ",\n");
            first = false;
            sb.append("      \"").append(escape(method.key())).append("\": { ");
            sb.append("\"label\": \"").append(escape(method.label())).append("\", ");
            sb.append("\"uri\": \"").append(escape(method.file().toUri().toString())).append("\", ");
            sb.append("\"line\": ").append(method.line()).append(", ");
            sb.append("\"character\": ").append(method.column()).append(", ");
            if (method.entryPoint() != null) {
                sb.append("\"entryPoint\": { \"kind\": \"").append(escape(method.entryPoint().kind()))
                        .append("\", \"label\": \"").append(escape(method.entryPoint().label())).append("\" }, ");
            }
            sb.append("\"callers\": ");
            writeCallers(sb, method.callers());
            sb.append(" }");
        }
        sb.append(first ? "}\n" : "\n    }\n");
        sb.append("  }\n");
    }

    private static void writeCallers(StringBuilder sb, List<CallGraph.Caller> callers) {
        sb.append("[");
        for (int i = 0; i < callers.size(); i++) {
            CallGraph.Caller caller = callers.get(i);
            sb.append(i == 0 ? "" : ", ").append("{ \"method\": \"").append(escape(caller.method())).append("\"");
            if (caller.inferred()) {
                sb.append(", \"inferred\": true");
            }
            sb.append(" }");
        }
        sb.append("]");
    }

    private static long countDistinctFiles(List<Diagnostic> diagnostics) {
        return diagnostics.stream().map(Diagnostic::getFile).distinct().count();
    }

    private static String escape(String value) {
        StringBuilder sb = new StringBuilder(value.length());
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"':
                    sb.append("\\\"");
                    break;
                case '\\':
                    sb.append("\\\\");
                    break;
                case '\n':
                    sb.append("\\n");
                    break;
                case '\r':
                    sb.append("\\r");
                    break;
                case '\t':
                    sb.append("\\t");
                    break;
                default:
                    if (c < 0x20) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
            }
        }
        return sb.toString();
    }
}
