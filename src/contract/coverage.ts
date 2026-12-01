import type { FactCatalog } from "../core/catalog";
import { evaluateFlow } from "../core/evaluator";
import type { EvaluationResult, LogicDocument } from "../core/types";
import { generateBulkTestCases } from "./generators";
import type {
  BulkGeneratorOptions,
  BulkRunResult,
  CoverageReport,
  GeneratedTestCase,
} from "./types";

function collectStaticEdges(doc: LogicDocument): string[] {
  const edges = new Set<string>();
  for (const [stateId, state] of Object.entries(doc.logic.states)) {
    switch (state.kind) {
      case "branch":
        for (const rule of state.rules) {
          edges.add(`${stateId}->${rule.target}`);
        }
        edges.add(`${stateId}->${state.defaultTarget}`);
        break;
      case "decisionTable":
        for (const row of state.rows) {
          if (row.target) {
            edges.add(`${stateId}->${row.target}`);
          }
        }
        if (state.defaultTarget) {
          edges.add(`${stateId}->${state.defaultTarget}`);
        }
        break;
      case "compute":
        edges.add(`${stateId}->${state.next}`);
        break;
      case "step":
        for (const tr of state.transitions) {
          edges.add(`${stateId}->${tr.target}`);
        }
        break;
      case "subflow":
        for (const target of Object.values(state.outputRoutes)) {
          edges.add(`${stateId}->${target}`);
        }
        if (state.defaultTarget) {
          edges.add(`${stateId}->${state.defaultTarget}`);
        }
        break;
      case "terminal":
        break;
    }
  }
  return [...edges];
}

function buildRowKeyResolver(doc: LogicDocument): {
  rowKeys: string[];
  keyFor: (stateId: string, rowId: string) => string;
} {
  const rowIdCounts = new Map<string, number>();
  for (const state of Object.values(doc.logic.states)) {
    if (state.kind !== "decisionTable") continue;
    for (const row of state.rows) {
      rowIdCounts.set(row.id, (rowIdCounts.get(row.id) ?? 0) + 1);
    }
  }

  const keyFor = (stateId: string, rowId: string): string =>
    (rowIdCounts.get(rowId) ?? 0) > 1 ? `${stateId}:${rowId}` : rowId;

  const rowKeys: string[] = [];
  for (const [stateId, state] of Object.entries(doc.logic.states)) {
    if (state.kind !== "decisionTable") continue;
    for (const row of state.rows) {
      rowKeys.push(keyFor(stateId, row.id));
    }
  }

  return { rowKeys, keyFor };
}

/**
 * Generate a bulk test suite via `generateBulkTestCases`, execute every case
 * against `evaluateFlow`, and aggregate state, edge, decision-table row,
 * near-miss, exit-port, and dead-code coverage metrics.
 */
export function runBulkSuite(
  doc: LogicDocument,
  catalog: FactCatalog,
  options?: BulkGeneratorOptions,
): BulkRunResult {
  const generatedCases = generateBulkTestCases(doc, catalog, options);

  const stateHits: Record<string, number> = {};
  for (const stateId of Object.keys(doc.logic.states)) {
    stateHits[stateId] = 0;
  }

  const edgeHits: Record<string, number> = {};
  for (const edge of collectStaticEdges(doc)) {
    edgeHits[edge] = 0;
  }

  const { rowKeys, keyFor: rowKeyFor } = buildRowKeyResolver(doc);
  const rowHits: Record<string, number> = {};
  const rowNearMisses: Record<string, number> = {};
  for (const key of rowKeys) {
    rowHits[key] = 0;
    rowNearMisses[key] = 0;
  }

  const exitPortHits: Record<string, number> = {};
  for (const port of Object.keys(doc.interface.exitPorts)) {
    exitPortHits[port] = 0;
  }
  for (const state of Object.values(doc.logic.states)) {
    if (state.kind === "terminal") {
      exitPortHits[state.exitPort] ??= 0;
    }
  }

  const cases: Array<{
    testCase: GeneratedTestCase;
    result: EvaluationResult;
  }> = [];

  for (const tc of generatedCases) {
    const result = evaluateFlow(
      doc,
      {
        snapshot: tc.snapshot,
        clock: tc.clock,
      },
      catalog,
    );
    cases.push({ testCase: tc, result });

    const visitedInRun = new Set<string>(result.trace.visitedStates);
    for (const step of result.trace.steps) {
      visitedInRun.add(step.stateId);
    }
    for (const stateId of visitedInRun) {
      stateHits[stateId] = (stateHits[stateId] ?? 0) + 1;
    }

    for (const step of result.trace.steps) {
      if (step.nextState) {
        const edgeKey = `${step.stateId}->${step.nextState}`;
        edgeHits[edgeKey] = (edgeHits[edgeKey] ?? 0) + 1;
      }

      if (step.kind === "decisionTable") {
        if (step.rowTraces) {
          for (const rt of step.rowTraces) {
            const rKey = rowKeyFor(step.stateId, rt.rowId);
            if (rt.selected || rt.matched) {
              rowHits[rKey] = (rowHits[rKey] ?? 0) + 1;
            }
            if (
              rt.enabled &&
              rt.matched === false &&
              rt.cellTraces.length >= 2
            ) {
              const failedCells = rt.cellTraces.filter((c) => !c.passed);
              if (failedCells.length === 1) {
                rowNearMisses[rKey] = (rowNearMisses[rKey] ?? 0) + 1;
              }
            }
          }
        } else if (step.matchedRowIds) {
          for (const rowId of step.matchedRowIds) {
            const rKey = rowKeyFor(step.stateId, rowId);
            rowHits[rKey] = (rowHits[rKey] ?? 0) + 1;
          }
        }
      }
    }

    if (result.exitPort !== null) {
      exitPortHits[result.exitPort] = (exitPortHits[result.exitPort] ?? 0) + 1;
    }
  }

  const deadStates = Object.keys(doc.logic.states)
    .filter((id) => (stateHits[id] ?? 0) === 0)
    .sort();
  const deadRows = Object.keys(rowHits).filter(
    (key) => (rowHits[key] ?? 0) === 0,
  );

  const coverage: CoverageReport = {
    totalRuns: generatedCases.length,
    stateHits,
    edgeHits,
    rowHits,
    rowNearMisses,
    exitPortHits,
    deadStates,
    deadRows,
  };

  return { cases, coverage };
}
