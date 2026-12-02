import { canonicalizeJson, isForbiddenObjectKey } from "../core/canonical";
import { type FactCatalog, formatFactLabel } from "../core/catalog";
import { evaluateFlow } from "../core/evaluator";
import { resolveSubflowDocument } from "../core/subflow";
import type {
  ConformanceVector,
  EvaluationResult,
  ExecutionTrace,
  LogicDocument,
} from "../core/types";
import { generateBulkTestCases } from "./generators";
import type {
  BulkGeneratorOptions,
  BulkRunResult,
  CoverageReport,
  GeneratedTestCase,
} from "./types";

declare module "./types" {
  interface CoverageReport {
    graphReachableStates?: readonly string[];
    unexercisedReachableStates?: readonly string[];
    staticallyUnreachableStates?: readonly string[];
  }
  interface BulkGeneratorOptions {
    subflows?: Readonly<Record<string, LogicDocument>>;
  }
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

function collectGraphReachableStates(doc: LogicDocument): string[] {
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

  return [...visited].sort();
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
        ...(options?.subflows ? { subflows: options.subflows } : {}),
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

  const graphReachableStates = collectGraphReachableStates(doc);
  const reachableSet = new Set(graphReachableStates);
  const staticallyUnreachableStates = Object.keys(doc.logic.states)
    .filter((id) => !isForbiddenObjectKey(id) && !reachableSet.has(id))
    .sort();
  const unexercisedReachableStates = graphReachableStates.filter(
    (id) => (stateHits[id] ?? 0) === 0,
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
    graphReachableStates,
    unexercisedReachableStates,
    staticallyUnreachableStates,
  };

  return { cases, coverage };
}

// ============================================================================
// Rule-by-Scenario Coverage Matrix & Scenario Impact Preview (0.2.5)
// ============================================================================

export interface RuleCoverageRuleEntry {
  stateId: string;
  stateName: string;
  subflowId?: string;
  ruleId: string;
  ruleIndex: number;
  ruleLabel: string;
  hitByScenarioIds: string[];
  firstMatchCount: number;
  neverHit: boolean;
}

export interface RuleCoverageScenarioOutcome {
  scenarioId: string;
  scenarioLabel: string;
  passedExpected: boolean | null;
  mismatchedKeys: string[];
  matchedRuleKeys: string[];
  outcome: Readonly<Record<string, unknown>>;
}

export interface RuleCoverageMatrix {
  rules: RuleCoverageRuleEntry[];
  scenarios: RuleCoverageScenarioOutcome[];
  totalRules: number;
  coveredRules: number;
  neverHitRules: RuleCoverageRuleEntry[];
}

export interface ScenarioImpactDiffItem {
  scenarioId: string;
  scenarioLabel: string;
  changedOutputs: {
    key: string;
    label: string;
    before: unknown;
    after: unknown;
  }[];
}

function makeRuleCoverageKey(
  subflowId: string | undefined,
  stateId: string,
  ruleId: string,
): string {
  return `${subflowId ?? "root"}:${stateId}:${ruleId}`;
}

function enumerateRulesForCoverage(
  doc: LogicDocument,
  subflows: Readonly<Record<string, LogicDocument>> | undefined,
  subflowId: string | undefined,
  visitedFlows: Set<string>,
  seenRuleKeys: Set<string>,
  out: RuleCoverageRuleEntry[],
): void {
  const states = doc.logic.states;
  const orderedIds: string[] = [];
  const visitedStates = new Set<string>();
  const queue: string[] = [];

  if (
    doc.logic.initialState &&
    !isForbiddenObjectKey(doc.logic.initialState) &&
    Object.hasOwn(states, doc.logic.initialState)
  ) {
    visitedStates.add(doc.logic.initialState);
    queue.push(doc.logic.initialState);
  }

  while (queue.length > 0) {
    const id = queue.shift();
    if (!id) break;
    orderedIds.push(id);
    const state = states[id];
    if (!state) continue;
    const nextIds: string[] = [];
    switch (state.kind) {
      case "branch":
        for (const r of state.rules) nextIds.push(r.target);
        nextIds.push(state.defaultTarget);
        break;
      case "decisionTable":
        for (const r of state.rows) {
          if (r.target) nextIds.push(r.target);
        }
        if (state.defaultTarget) nextIds.push(state.defaultTarget);
        break;
      case "compute":
        nextIds.push(state.next);
        break;
      case "step":
        for (const tr of state.transitions) nextIds.push(tr.target);
        break;
      case "subflow":
        for (const tgt of Object.values(state.outputRoutes)) nextIds.push(tgt);
        if (state.defaultTarget) nextIds.push(state.defaultTarget);
        break;
      case "terminal":
        break;
    }
    for (const nextId of nextIds) {
      if (
        !isForbiddenObjectKey(nextId) &&
        Object.hasOwn(states, nextId) &&
        !visitedStates.has(nextId)
      ) {
        visitedStates.add(nextId);
        queue.push(nextId);
      }
    }
  }

  for (const id of Object.keys(states)) {
    if (!isForbiddenObjectKey(id) && !visitedStates.has(id)) {
      orderedIds.push(id);
    }
  }

  const pushRule = (entry: RuleCoverageRuleEntry) => {
    const key = makeRuleCoverageKey(
      entry.subflowId,
      entry.stateId,
      entry.ruleId,
    );
    if (seenRuleKeys.has(key)) return;
    seenRuleKeys.add(key);
    out.push(entry);
  };

  for (const stateId of orderedIds) {
    const state = states[stateId];
    if (!state) continue;
    const stateName = state.label?.trim() || stateId;

    if (state.kind === "branch") {
      for (const [idx, rule] of state.rules.entries()) {
        pushRule({
          stateId,
          stateName,
          ...(subflowId !== undefined ? { subflowId } : {}),
          ruleId: rule.id,
          ruleIndex: idx,
          ruleLabel: rule.label?.trim() || rule.id,
          hitByScenarioIds: [],
          firstMatchCount: 0,
          neverHit: true,
        });
      }
    } else if (state.kind === "decisionTable") {
      for (const [idx, row] of state.rows.entries()) {
        pushRule({
          stateId,
          stateName,
          ...(subflowId !== undefined ? { subflowId } : {}),
          ruleId: row.id,
          ruleIndex: idx,
          ruleLabel: row.label?.trim() || row.id,
          hitByScenarioIds: [],
          firstMatchCount: 0,
          neverHit: true,
        });
      }
    } else if (state.kind === "step") {
      for (const [idx, tr] of state.transitions.entries()) {
        pushRule({
          stateId,
          stateName,
          ...(subflowId !== undefined ? { subflowId } : {}),
          ruleId: tr.id,
          ruleIndex: idx,
          ruleLabel: tr.label?.trim() || tr.event || tr.id,
          hitByScenarioIds: [],
          firstMatchCount: 0,
          neverHit: true,
        });
      }
    } else if (state.kind === "subflow") {
      const childDoc = resolveSubflowDocument(state.flowRef, subflows);
      if (childDoc && !visitedFlows.has(childDoc.id)) {
        visitedFlows.add(childDoc.id);
        enumerateRulesForCoverage(
          childDoc,
          subflows,
          childDoc.id,
          visitedFlows,
          seenRuleKeys,
          out,
        );
      }
    }
  }
}

function extractTraceRuleHits(trace: ExecutionTrace): {
  matchedRuleKeys: string[];
  selectedRuleKeys: string[];
} {
  const matchedSet = new Set<string>();
  const selectedSet = new Set<string>();

  const walk = (current: ExecutionTrace, isRoot: boolean) => {
    const sfId = isRoot ? undefined : current.flowId;
    for (const step of current.steps) {
      if (step.kind === "branch" || step.kind === "step") {
        if (step.matchedRuleId) {
          const k = makeRuleCoverageKey(sfId, step.stateId, step.matchedRuleId);
          matchedSet.add(k);
          selectedSet.add(k);
        }
        for (const rt of step.ruleTraces ?? []) {
          if (rt.matched || rt.selected) {
            const k = makeRuleCoverageKey(sfId, step.stateId, rt.ruleId);
            matchedSet.add(k);
            if (rt.selected) selectedSet.add(k);
          }
        }
      } else if (step.kind === "decisionTable") {
        for (const rowId of step.matchedRowIds ?? []) {
          const k = makeRuleCoverageKey(sfId, step.stateId, rowId);
          matchedSet.add(k);
          selectedSet.add(k);
        }
        for (const rt of step.rowTraces ?? []) {
          if (rt.matched || rt.selected) {
            const k = makeRuleCoverageKey(sfId, step.stateId, rt.rowId);
            matchedSet.add(k);
            if (rt.selected) selectedSet.add(k);
          }
        }
      }
      if (step.subflowTrace) {
        walk(step.subflowTrace, false);
      }
    }
  };

  walk(trace, true);
  return {
    matchedRuleKeys: [...matchedSet],
    selectedRuleKeys: [...selectedSet],
  };
}

/**
 * Evaluate a suite of `ConformanceVector` scenarios against `doc` (and resolved
 * `subflows`) and return a rule-by-scenario coverage matrix.
 */
export function buildRuleCoverageMatrix(
  doc: LogicDocument,
  vectors: readonly ConformanceVector[],
  catalog?: FactCatalog,
  options?: {
    subflows?: Readonly<Record<string, LogicDocument>>;
  },
): RuleCoverageMatrix {
  const rules: RuleCoverageRuleEntry[] = [];
  enumerateRulesForCoverage(
    doc,
    options?.subflows,
    undefined,
    new Set([doc.id]),
    new Set<string>(),
    rules,
  );

  const ruleByKey = new Map<string, RuleCoverageRuleEntry>();
  for (const rule of rules) {
    ruleByKey.set(
      makeRuleCoverageKey(rule.subflowId, rule.stateId, rule.ruleId),
      rule,
    );
  }

  const scenarios: RuleCoverageScenarioOutcome[] = [];

  for (const vector of vectors) {
    const result = evaluateFlow(
      doc,
      {
        snapshot: vector.snapshot,
        clock: vector.clock,
        currentState: vector.currentState,
        event: vector.event,
        ...(options?.subflows ? { subflows: options.subflows } : {}),
      },
      catalog,
    );

    const { matchedRuleKeys, selectedRuleKeys } = extractTraceRuleHits(
      result.trace,
    );
    for (const key of matchedRuleKeys) {
      const entry = ruleByKey.get(key);
      if (entry) {
        if (!entry.hitByScenarioIds.includes(vector.id)) {
          entry.hitByScenarioIds.push(vector.id);
        }
        entry.neverHit = false;
      }
    }
    for (const key of selectedRuleKeys) {
      const entry = ruleByKey.get(key);
      if (entry) {
        entry.firstMatchCount += 1;
        entry.neverHit = false;
      }
    }

    const expected = (vector as Partial<ConformanceVector>).expected;
    let passedExpected: boolean | null = null;
    const mismatchedKeys: string[] = [];

    if (expected) {
      if (result.status !== expected.status) {
        mismatchedKeys.push("status");
      }
      if (result.finalState !== expected.finalState) {
        mismatchedKeys.push("finalState");
      }
      if (result.exitPort !== expected.exitPort) {
        mismatchedKeys.push("exitPort");
      }
      const outcomeKeys = new Set([
        ...Object.keys(expected.outcome ?? {}),
        ...Object.keys(result.outcome ?? {}),
      ]);
      for (const k of [...outcomeKeys].sort()) {
        if (isForbiddenObjectKey(k)) continue;
        const expVal = Object.hasOwn(expected.outcome ?? {}, k)
          ? expected.outcome[k]
          : undefined;
        const actVal = Object.hasOwn(result.outcome, k)
          ? result.outcome[k]
          : undefined;
        if (canonicalizeJson(expVal) !== canonicalizeJson(actVal)) {
          mismatchedKeys.push(k);
        }
      }
      passedExpected = mismatchedKeys.length === 0;
    }

    scenarios.push({
      scenarioId: vector.id,
      scenarioLabel: vector.description?.trim() || vector.id,
      passedExpected,
      mismatchedKeys,
      matchedRuleKeys,
      outcome: result.outcome,
    });
  }

  const coveredRules = rules.filter((r) => !r.neverHit).length;
  const neverHitRules = rules.filter((r) => r.neverHit);

  return {
    rules,
    scenarios,
    totalRules: rules.length,
    coveredRules,
    neverHitRules,
  };
}

/**
 * Preview which scenarios change outputs between `prevDoc` and `nextDoc`.
 */
export function previewScenarioImpact(
  prevDoc: LogicDocument,
  nextDoc: LogicDocument,
  vectors: readonly ConformanceVector[],
  catalog?: FactCatalog,
  options?: {
    subflows?: Readonly<Record<string, LogicDocument>>;
  },
): ScenarioImpactDiffItem[] {
  const diffs: ScenarioImpactDiffItem[] = [];

  for (const vector of vectors) {
    const evalInput = {
      snapshot: vector.snapshot,
      clock: vector.clock,
      currentState: vector.currentState,
      event: vector.event,
      ...(options?.subflows ? { subflows: options.subflows } : {}),
    };
    const prevRes = evaluateFlow(prevDoc, evalInput, catalog);
    const nextRes = evaluateFlow(nextDoc, evalInput, catalog);

    const allKeys = new Set([
      ...Object.keys(prevRes.outcome),
      ...Object.keys(nextRes.outcome),
    ]);

    const changedOutputs: ScenarioImpactDiffItem["changedOutputs"] = [];
    for (const key of [...allKeys].sort()) {
      if (isForbiddenObjectKey(key)) continue;
      const before = Object.hasOwn(prevRes.outcome, key)
        ? prevRes.outcome[key]
        : undefined;
      const after = Object.hasOwn(nextRes.outcome, key)
        ? nextRes.outcome[key]
        : undefined;
      if (canonicalizeJson(before) !== canonicalizeJson(after)) {
        const label =
          nextDoc.interface.outputDefs?.[key]?.label ??
          prevDoc.interface.outputDefs?.[key]?.label ??
          formatFactLabel(key, catalog);
        changedOutputs.push({ key, label, before, after });
      }
    }

    if (changedOutputs.length > 0) {
      diffs.push({
        scenarioId: vector.id,
        scenarioLabel: vector.description?.trim() || vector.id,
        changedOutputs,
      });
    }
  }

  return diffs;
}
