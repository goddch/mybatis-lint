/**
 * Turns the analyzer's call graph into what the callers view and CodeLens show: the methods that
 * call a statement, then their callers, up to the HTTP endpoints, scheduled jobs and listeners
 * where the calls start.
 *
 * The graph can branch a lot (a shared service method called from many places) and can contain
 * cycles, so children are built only when a node is expanded, a method already on the path is
 * not repeated, and the entry point search stops after a fixed number of methods.
 */

import type { AnalyzerCallGraph, AnalyzerCaller, AnalyzerEntryPoint } from './analyzerTypes';

/** A method shown in the tree. `path` holds the methods above it, to stop at cycles. */
export interface CallTreeNode {
  key: string;
  label: string;
  uri: string;
  /** 0-based, ready for VS Code positions. */
  line: number;
  character: number;
  entryPoint?: AnalyzerEntryPoint;
  inferred: boolean;
  /** True when the method also appears above it (a recursive call); its callers are not listed again. */
  cycle: boolean;
  path: string[];
}

/** The entry points reached from a statement, nearest first, HTTP endpoints before the others. */
export interface EntryPointSummary {
  entryPoints: AnalyzerEntryPoint[];
  /** Methods that call the statement directly or indirectly (not counting the mapper method itself). */
  callerCount: number;
  /** The search stopped at its limit, so there may be more. */
  truncated: boolean;
}

// Enough for real applications; a shared helper called from thousands of places is cut off here.
const MAX_SEARCHED_METHODS = 2000;

export class CallTree {
  constructor(private readonly graph: AnalyzerCallGraph) {}

  /** Whether the analyzer reported anything about the statement. */
  hasStatement(namespace: string, id: string): boolean {
    return this.statementCallers(namespace, id) !== undefined;
  }

  /** The direct callers of a statement: its mapper method, and methods that name it in a string. */
  statementChildren(namespace: string, id: string): CallTreeNode[] {
    return this.nodes(this.statementCallers(namespace, id) ?? [], []);
  }

  children(node: CallTreeNode): CallTreeNode[] {
    if (node.cycle) {
      return [];
    }
    return this.nodes(this.graph.methods[node.key]?.callers ?? [], [...node.path, node.key]);
  }

  summary(namespace: string, id: string): EntryPointSummary {
    const start = this.statementCallers(namespace, id) ?? [];
    const mapperMethods = new Set(start.map((caller) => caller.method));
    const seen = new Set<string>();
    const found = new Map<string, AnalyzerEntryPoint>();
    const queue = start.map((caller) => caller.method);
    let truncated = false;
    while (queue.length > 0) {
      const key = queue.shift() as string;
      if (seen.has(key)) {
        continue;
      }
      if (seen.size >= MAX_SEARCHED_METHODS) {
        truncated = true;
        break;
      }
      seen.add(key);
      const method = this.graph.methods[key];
      if (!method) {
        continue;
      }
      if (method.entryPoint && !found.has(method.entryPoint.label)) {
        found.set(method.entryPoint.label, method.entryPoint);
      }
      queue.push(...method.callers.map((caller) => caller.method));
    }
    const entryPoints = [...found.values()];
    // Stable sort: endpoints with a URL first, then controller methods, otherwise in the order found (nearest first).
    entryPoints.sort((a, b) => entryPointRank(a) - entryPointRank(b));
    const callerCount = [...seen].filter((key) => !mapperMethods.has(key) && this.graph.methods[key]).length;
    return { entryPoints, callerCount, truncated };
  }

  private statementCallers(namespace: string, id: string): AnalyzerCaller[] | undefined {
    return this.graph.statements.find((statement) => statement.namespace === namespace && statement.id === id)?.callers;
  }

  private nodes(callers: AnalyzerCaller[], path: string[]): CallTreeNode[] {
    const nodes: CallTreeNode[] = [];
    for (const caller of callers) {
      const method = this.graph.methods[caller.method];
      if (!method) {
        continue;
      }
      nodes.push({
        key: caller.method,
        label: method.label,
        uri: method.uri,
        line: Math.max(0, method.line - 1),
        character: Math.max(0, method.character - 1),
        ...(method.entryPoint ? { entryPoint: method.entryPoint } : {}),
        inferred: caller.inferred === true,
        cycle: path.includes(caller.method),
        path,
      });
    }
    return nodes;
  }
}

function entryPointRank(entryPoint: AnalyzerEntryPoint): number {
  return entryPoint.kind === 'http' ? 0 : entryPoint.kind === 'controller' ? 1 : 2;
}

/** The CodeLens text for a statement, such as `API: GET /api/users/{id} +1`. Undefined when nothing calls it. */
export function summaryTitle(
  summary: EntryPointSummary,
  strings: { calledFrom: string; moreEntryPoints: string; callersWithoutEntryPoint: string },
): string | undefined {
  const [first, ...rest] = summary.entryPoints;
  if (first) {
    const more = rest.length > 0 ? strings.moreEntryPoints.replace('{0}', String(rest.length)) : summary.truncated ? ' …' : '';
    return `${strings.calledFrom.replace('{0}', first.label)}${more}`;
  }
  if (summary.callerCount > 0) {
    return strings.callersWithoutEntryPoint.replace('{0}', String(summary.callerCount));
  }
  return undefined;
}
