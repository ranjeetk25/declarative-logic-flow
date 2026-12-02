import type {
  BulkGeneratorOptions,
  BulkRunResult,
  CoverageReport,
  GeneratedTestCase,
} from "../contract";
import {
  generateBulkTestCases,
  synthesizeRuleCoverageScenarios,
} from "../contract";
import { isForbiddenObjectKey } from "../core/canonical";
import type { FactCatalog } from "../core/catalog";
import { evaluateFlow } from "../core/evaluator";
import type { EvaluationInput, LogicDocument } from "../core/types";

export interface BulkSuiteProgress {
  completed: number;
  total: number;
  phase?: "generating" | "evaluating" | "done";
}

export interface RunBulkSuiteAsyncCallbacks {
  onProgress?: (progress: BulkSuiteProgress) => void;
  signal?: AbortSignal;
  subflows?: EvaluationInput["subflows"];
  chunkSize?: number;
  includeSynthesizedRuleScenarios?: boolean;
}

export class BulkSuiteAbortedError extends Error {
  constructor(message = "Bulk suite cancelled.") {
    super(message);
    this.name = "BulkSuiteAbortedError";
  }
}

export type ExtendedCoverageReport = CoverageReport & {
  graphReachableStates?: readonly string[];
  unexercisedReachableStates?: readonly string[];
  staticallyUnreachableStates?: readonly string[];
};

export interface ReconciledCoverageReachability {
  graphReachableStates: string[];
  unexercisedReachableStates: string[];
  staticallyUnreachableStates: string[];
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new BulkSuiteAbortedError();
  }
}

/** Yield control back to the browser event loop between bulk-suite chunks. */
function yieldFrameSlice(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new BulkSuiteAbortedError());
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let channel: MessageChannel | null = null;

    const cleanup = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      if (channel) {
        channel.port1.onmessage = null;
        try {
          channel.port1.close();
          channel.port2.close();
        } catch {
          // Ignore port close errors in constrained runtimes.
        }
        channel = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new BulkSuiteAbortedError());
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) {
        reject(new BulkSuiteAbortedError());
      } else {
        resolve();
      }
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (typeof MessageChannel !== "undefined") {
      try {
        channel = new MessageChannel();
        channel.port1.onmessage = finish;
        channel.port2.postMessage(null);
        return;
      } catch {
        channel = null;
      }
    }

    timerId = setTimeout(finish, 0);
  });
}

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
 * Compute BFS reachability from `doc.logic.initialState` across enabled runtime transitions.
 */
export function computeStaticGraphReachability(doc: LogicDocument): {
  graphReachableStates: string[];
  staticallyUnreachableStates: string[];
} {
  const states = doc.logic.states;
  const visited = new Set<string>();
  const queue: string[] = [];

  if (
    doc.logic.initialState &&
    !isForbiddenObjectKey(doc.logic.initialState) &&
    Object.hasOwn(states, doc.logic.initialState)
  ) {
    visited.add(doc.logic.initialState);
    queue.push(doc.logic.initialState);
  }

  while (queue.length > 0) {
    const id = queue.shift();
    if (!id) break;
    const state = states[id];
    if (!state) continue;

    const nextIds: string[] = [];
    switch (state.kind) {
      case "branch":
        for (const rule of state.rules) {
          if (rule.enabled !== false) nextIds.push(rule.target);
        }
        nextIds.push(state.defaultTarget);
        break;
      case "decisionTable":
        for (const row of state.rows) {
          if (row.enabled !== false && row.target !== undefined) {
            nextIds.push(row.target);
          }
        }
        if (state.defaultTarget !== undefined) {
          nextIds.push(state.defaultTarget);
        }
        break;
      case "compute":
        nextIds.push(state.next);
        break;
      case "step":
        for (const tr of state.transitions) {
          nextIds.push(tr.target);
        }
        break;
      case "subflow":
        for (const target of Object.values(state.outputRoutes)) {
          nextIds.push(target);
        }
        if (state.defaultTarget !== undefined) {
          nextIds.push(state.defaultTarget);
        }
        break;
      case "terminal":
        break;
    }

    for (const target of nextIds) {
      if (
        !isForbiddenObjectKey(target) &&
        Object.hasOwn(states, target) &&
        !visited.has(target)
      ) {
        visited.add(target);
        queue.push(target);
      }
    }
  }

  const graphReachableStates = [...visited].sort();
  const staticallyUnreachableStates = Object.keys(states)
    .filter((id) => !isForbiddenObjectKey(id) && !visited.has(id))
    .sort();

  return { graphReachableStates, staticallyUnreachableStates };
}

/**
 * Reconcile sampled bulk-suite coverage hits against static BFS graph reachability
 * so graph-reachable 0-hit states are distinguished from truly unreachable dead states.
 */
export function reconcileCoverageReachability(
  doc: LogicDocument,
  coverage: ExtendedCoverageReport,
): ReconciledCoverageReachability {
  const computed = computeStaticGraphReachability(doc);
  const graphReachableStates = coverage.graphReachableStates
    ? [...coverage.graphReachableStates]
    : computed.graphReachableStates;
  const staticallyUnreachableStates = coverage.staticallyUnreachableStates
    ? [...coverage.staticallyUnreachableStates]
    : computed.staticallyUnreachableStates;
  const unexercisedReachableStates = coverage.unexercisedReachableStates
    ? [...coverage.unexercisedReachableStates]
    : graphReachableStates.filter((id) => (coverage.stateHits[id] ?? 0) === 0);

  return {
    graphReachableStates,
    unexercisedReachableStates,
    staticallyUnreachableStates,
  };
}

/**
 * Execute bulk test-case generation and evaluation asynchronously in <12ms slices
 * with live progress callbacks and immediate `AbortSignal` cancellation.
 */
export async function runBulkSuiteAsync(
  doc: LogicDocument,
  catalog: FactCatalog,
  options?: BulkGeneratorOptions,
  callbacks?: RunBulkSuiteAsyncCallbacks,
): Promise<BulkRunResult & { coverage: ExtendedCoverageReport }> {
  const signal = callbacks?.signal;
  assertNotAborted(signal);

  callbacks?.onProgress?.({ completed: 0, total: 0, phase: "generating" });
  await yieldFrameSlice(signal);

  const generatedCases = generateBulkTestCases(doc, catalog, {
    ...options,
    ...(callbacks?.subflows ? { subflows: callbacks.subflows } : {}),
  });

  const allCases: GeneratedTestCase[] = [...generatedCases];
  if (callbacks?.includeSynthesizedRuleScenarios) {
    const synthesized = synthesizeRuleCoverageScenarios(doc, catalog, {
      nowIso: options?.anchorClock?.nowIso,
      subflows: callbacks.subflows,
    });
    for (const synth of synthesized) {
      allCases.push({
        id: synth.id,
        source: "astSeed",
        description: synth.title,
        snapshot: {
          db: { ...synth.vector.snapshot.db },
          req: { ...synth.vector.snapshot.req },
        },
        clock: synth.vector.clock,
      });
    }
  }

  assertNotAborted(signal);
  const total = allCases.length;
  callbacks?.onProgress?.({ completed: 0, total, phase: "evaluating" });
  await yieldFrameSlice(signal);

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

  const cases: BulkRunResult["cases"] = [];
  const chunkSize = Math.max(1, callbacks?.chunkSize ?? 25);
  const nowMs = () =>
    typeof performance !== "undefined" ? performance.now() : Date.now();

  let index = 0;
  while (index < total) {
    assertNotAborted(signal);
    const sliceStart = nowMs();
    let countInChunk = 0;

    while (index < total && countInChunk < chunkSize) {
      assertNotAborted(signal);
      const tc = allCases[index];
      index += 1;
      countInChunk += 1;
      if (!tc) continue;

      const result = evaluateFlow(
        doc,
        {
          snapshot: tc.snapshot,
          clock: tc.clock,
          ...(callbacks?.subflows ? { subflows: callbacks.subflows } : {}),
          allowStubs: true,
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
        exitPortHits[result.exitPort] =
          (exitPortHits[result.exitPort] ?? 0) + 1;
      }

      if (nowMs() - sliceStart >= 10) {
        break;
      }
    }

    callbacks?.onProgress?.({ completed: index, total, phase: "evaluating" });
    if (index < total) {
      await yieldFrameSlice(signal);
    }
  }

  assertNotAborted(signal);

  const deadStates = Object.keys(doc.logic.states)
    .filter((id) => (stateHits[id] ?? 0) === 0)
    .sort();
  const deadRows = Object.keys(rowHits).filter(
    (key) => (rowHits[key] ?? 0) === 0,
  );

  const staticReachability = computeStaticGraphReachability(doc);
  const unexercisedReachableStates =
    staticReachability.graphReachableStates.filter(
      (id) => (stateHits[id] ?? 0) === 0,
    );

  const coverage: ExtendedCoverageReport = {
    totalRuns: allCases.length,
    stateHits,
    edgeHits,
    rowHits,
    rowNearMisses,
    exitPortHits,
    deadStates,
    deadRows,
    graphReachableStates: staticReachability.graphReachableStates,
    unexercisedReachableStates,
    staticallyUnreachableStates: staticReachability.staticallyUnreachableStates,
  };

  callbacks?.onProgress?.({ completed: total, total, phase: "done" });

  return { cases, coverage };
}
