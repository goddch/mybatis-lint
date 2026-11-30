import type { AnalyzerResult } from './analyzerTypes';

/**
 * Parses the analyzer CLI's stdout JSON payload.
 *
 * Throws a descriptive Error if the text is not valid JSON or does not look
 * like an analyzer result (missing the fields we rely on).
 */
export function parseAnalyzerOutput(stdout: string): AnalyzerResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`MyBatis Lint: analyzer output was not valid JSON (${reason}).`);
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !Array.isArray((parsed as Record<string, unknown>).diagnostics)
  ) {
    throw new Error('MyBatis Lint: analyzer output did not match the expected schema.');
  }

  const result = parsed as AnalyzerResult;
  // The call graph only feeds the callers view and CodeLens; a malformed one is dropped, not fatal.
  const graph = result.callGraph as unknown;
  if (graph !== undefined && !isCallGraph(graph)) {
    delete result.callGraph;
  }
  return result;
}

function isCallGraph(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { statements, methods } = value as Record<string, unknown>;
  return Array.isArray(statements) && typeof methods === 'object' && methods !== null && !Array.isArray(methods);
}
