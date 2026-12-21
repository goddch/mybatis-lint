/**
 * TypeScript mirror of the analyzer's JSON output schema.
 * See `docs/diagnostics-schema.md` for the authoritative documented schema.
 */

export type AnalyzerSeverity = 'error' | 'warning';

export interface AnalyzerPosition {
  /** 1-based line number. */
  line: number;
  /** 1-based character offset. */
  character: number;
}

export interface AnalyzerRange {
  start: AnalyzerPosition;
  end: AnalyzerPosition;
}

export interface AnalyzerDiagnostic {
  file: string;
  uri: string;
  ruleId: string;
  severity: AnalyzerSeverity;
  message: string;
  range: AnalyzerRange;
  /** Text that should replace `range` to fix the problem (a corrected name). Absent when there is none. */
  suggestion?: string;
}

export interface AnalyzerSummary {
  /** The project's database, such as `oracle`. Absent when it is not known. */
  sqlDialect?: string;
  /** Files with a `<mapper>` root element that were analyzed. Absent in older analyzer jars. */
  mapperFileCount?: number;
  /** Distinct files that produced at least one diagnostic. */
  fileCount: number;
  errorCount: number;
  warningCount: number;
}

export interface AnalyzerResult {
  schemaVersion: number;
  summary: AnalyzerSummary;
  diagnostics: AnalyzerDiagnostic[];
  /** Where statements are called from; present only when `--call-graph` was given. */
  callGraph?: AnalyzerCallGraph;
}

/** A method that calls a statement or another method. `inferred`: matched by name only, the receiver type was unknown. */
export interface AnalyzerCaller {
  method: string;
  inferred?: boolean;
}

/**
 * Where a call chain starts: an HTTP endpoint, a controller method without a URL annotation,
 * a scheduled job, a message listener or `main`.
 */
export interface AnalyzerEntryPoint {
  kind: 'http' | 'controller' | 'scheduled' | 'listener' | 'main' | string;
  label: string;
}

export interface AnalyzerCallGraphMethod {
  /** Such as `UserServiceImpl.getUser`. */
  label: string;
  uri: string;
  /** 1-based position of the method name. */
  line: number;
  character: number;
  entryPoint?: AnalyzerEntryPoint;
  callers: AnalyzerCaller[];
}

export interface AnalyzerCallGraph {
  /** The direct callers of each statement: its mapper method, and methods that name it in a string. */
  statements: Array<{ namespace: string; id: string; callers: AnalyzerCaller[] }>;
  /** Keyed by method id (`fully.qualified.Type#name/arity`). */
  methods: Record<string, AnalyzerCallGraphMethod>;
}
