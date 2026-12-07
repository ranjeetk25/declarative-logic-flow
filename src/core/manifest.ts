import { computeLogicHash, isForbiddenObjectKey } from "./canonical";
import {
  type FactCatalog,
  factNamespaceOf,
  formatFactLabel,
  humanizeIdentifier,
} from "./catalog";
import type { FactManifest } from "./ports";
import { resolveSubflowDocument } from "./subflow";
import {
  type ConditionNode,
  type DerivedExpr,
  type ExecutionTrace,
  type FlowInterfaceSpec,
  LOGIC_SCHEMA_VERSION,
  type LeafTrace,
  type LogicContractBundle,
  type LogicDocument,
  type LogicGraph,
  type LogicStateNode,
  type LogicUiLayout,
  type SubflowRef,
} from "./types";

function recordFact(
  factId: string | undefined,
  db: Set<string>,
  req: Set<string>,
  derived: Set<string>,
  unknown: Set<string>,
  catalog?: FactCatalog,
): void {
  if (!factId) return;
  const ns = factNamespaceOf(factId);
  if (ns === "db") db.add(factId);
  else if (ns === "req") req.add(factId);
  else if (ns === "derived") derived.add(factId);
  else unknown.add(factId);

  if (
    catalog &&
    ns !== "derived" &&
    (isForbiddenObjectKey(factId) || !Object.hasOwn(catalog.facts, factId))
  ) {
    unknown.add(factId);
  }
}

function walkCondition(
  node: ConditionNode,
  visitFact: (factId: string | undefined) => void,
): void {
  if (node.op === "all" || node.op === "anyGroup") {
    for (const child of node.conditions) walkCondition(child, visitFact);
    return;
  }
  if (node.op === "not") {
    walkCondition(node.condition, visitFact);
    return;
  }
  visitFact(node.fact);
}

function walkDerivedExpr(
  expr: DerivedExpr,
  visitFact: (factId: string | undefined) => void,
): void {
  switch (expr.kind) {
    case "fact":
    case "mapValue":
    case "dateDiff":
    case "nextWeekday":
    case "dateBoundary":
      visitFact(expr.fact);
      break;
    case "dateAdd":
      visitFact(expr.fact);
      walkDerivedExpr(expr.days, visitFact);
      break;
    case "sum":
    case "coalesce":
      for (const item of expr.inputs) walkDerivedExpr(item, visitFact);
      break;
    case "weightedSum":
      for (const term of expr.terms) visitFact(term.fact);
      break;
    case "clamp":
      walkDerivedExpr(expr.expr, visitFact);
      break;
    case "const":
      break;
  }
}

/**
 * Phase 1 Static AST Fact Manifest Extractor.
 *
 * Walks every state, rule, decision table column/cell, compute expression,
 * and subflow inputMap to compute the minimal set of DB facts, request keys,
 * derived keys, and child subflows required by a `LogicGraph` or `LogicDocument`.
 */
export function extractFactManifest(
  input: LogicDocument | LogicGraph,
  catalog?: FactCatalog,
): FactManifest {
  const graph = "logic" in input ? input.logic : input;
  const db = new Set<string>(graph.variables.db);
  const req = new Set<string>(graph.variables.req);
  const derived = new Set<string>(graph.variables.derived ?? []);
  const unknown = new Set<string>();
  const subflowRefs: SubflowRef[] = [];
  const seenSubflows = new Set<string>();

  const visitFact = (factId: string | undefined) =>
    recordFact(factId, db, req, derived, unknown, catalog);
  const visitOutput = (
    output: Readonly<Record<string, DerivedExpr>> | undefined,
  ) => {
    for (const expr of Object.values(output ?? {}))
      walkDerivedExpr(expr, visitFact);
  };

  for (const id of [...db, ...req]) {
    if (
      catalog &&
      (isForbiddenObjectKey(id) || !Object.hasOwn(catalog.facts, id))
    ) {
      unknown.add(id);
    }
  }

  for (const state of Object.values(graph.states)) {
    switch (state.kind) {
      case "branch": {
        for (const rule of state.rules) {
          walkCondition(rule.when, visitFact);
          visitOutput(rule.outputExpressions);
        }
        visitOutput(state.defaultOutputExpressions);
        break;
      }
      case "decisionTable": {
        for (const col of state.inputs) visitFact(col);
        for (const row of state.rows) {
          visitOutput(row.outputExpressions);
          for (const [colKey, cell] of Object.entries(row.cells)) {
            visitFact(cell.fact ?? colKey);
          }
        }
        visitOutput(state.defaultOutputExpressions);
        break;
      }
      case "compute": {
        for (const assignment of state.assignments) {
          derived.add(
            assignment.key.startsWith("derived.")
              ? assignment.key
              : `derived.${assignment.key}`,
          );
          walkDerivedExpr(assignment.expr, visitFact);
        }
        break;
      }
      case "step": {
        for (const tr of state.transitions) {
          if (tr.when) walkCondition(tr.when, visitFact);
          visitOutput(tr.outputExpressions);
        }
        visitOutput(state.defaultOutputExpressions);
        break;
      }
      case "subflow": {
        const refKey = `${state.flowRef.flowId}@${state.flowRef.version ?? "latest"}:${state.flowRef.pinnedLogicHash ?? ""}`;
        if (!seenSubflows.has(refKey)) {
          seenSubflows.add(refKey);
          subflowRefs.push(state.flowRef);
        }
        if (state.inputMap) {
          for (const sourceExpr of Object.values(state.inputMap)) {
            if (factNamespaceOf(sourceExpr)) visitFact(sourceExpr);
          }
        }
        break;
      }
      case "outcomeChain": {
        for (const rule of state.initialRules) {
          walkCondition(rule.when, visitFact);
          visitOutput(rule.outputExpressions);
        }
        for (const tr of state.transitions) {
          walkCondition(tr.when, visitFact);
          visitOutput(tr.outputExpressions);
        }
        for (const outcome of state.outcomes) {
          visitOutput(outcome.outputExpressions);
        }
        break;
      }
      case "terminal":
        visitOutput(state.outputExpressions);
        break;
    }
  }

  return {
    dbFactIds: [...db].sort(),
    reqFactIds: [...req].sort(),
    derivedFactIds: [...derived].sort(),
    unknownFactIds: [...unknown].sort(),
    subflowRefs,
  };
}

/** Find referenced inputs without carrying over explicit variable declarations. */
export function inferFlowInputs(input: LogicDocument | LogicGraph): {
  db: readonly string[];
  req: readonly string[];
} {
  const graph = "logic" in input ? input.logic : input;
  const { dbFactIds, reqFactIds } = extractFactManifest({
    ...graph,
    variables: { db: [], req: [] },
  });
  return { db: dbFactIds, req: reqFactIds };
}

export interface CreateLogicDocumentOptions {
  id: string;
  name: string;
  description?: string;
  version?: number;
  factCatalogVersion: string;
  timezone?: string;
  interface?: Omit<FlowInterfaceSpec, "inputs"> & {
    inputs?: readonly string[];
  };
  logic: Omit<LogicGraph, "variables"> & {
    variables?: LogicGraph["variables"];
  };
  ui?: LogicUiLayout;
  conformanceVectors?: LogicContractBundle["conformanceVectors"];
}

/**
 * Construct a valid `LogicDocument` with an authoritative RFC 8785 `logicHash`
 * computed strictly from `logic`.
 */
export function createLogicDocument(
  opts: CreateLogicDocumentOptions,
): LogicDocument {
  const baseGraph: LogicGraph = {
    ...opts.logic,
    variables: opts.logic.variables ?? { db: [], req: [] },
  };
  const logic = opts.logic.variables
    ? baseGraph
    : { ...baseGraph, variables: inferFlowInputs(baseGraph) };
  const exitPorts: Record<
    string,
    { description?: string; outputKeys?: string[] }
  > = {};
  if (opts.interface?.exitPorts) {
    for (const [k, v] of Object.entries(opts.interface.exitPorts)) {
      if (isForbiddenObjectKey(k)) continue;
      exitPorts[k] = {
        description: v.description,
        outputKeys: v.outputKeys ? [...v.outputKeys] : undefined,
      };
    }
  } else {
    for (const state of Object.values(opts.logic.states)) {
      if (state.kind === "terminal" && !isForbiddenObjectKey(state.exitPort)) {
        exitPorts[state.exitPort] ??= {
          outputKeys:
            state.output || state.outputExpressions
              ? [
                  ...new Set([
                    ...Object.keys(state.output ?? {}),
                    ...Object.keys(state.outputExpressions ?? {}),
                  ]),
                ]
              : undefined,
        };
      }
    }
  }

  const manifest = extractFactManifest(logic);
  const iface: FlowInterfaceSpec = {
    inputs: opts.interface?.inputs ?? [
      ...manifest.dbFactIds,
      ...manifest.reqFactIds,
    ],
    exitPorts,
  };

  return {
    schemaVersion: LOGIC_SCHEMA_VERSION,
    id: opts.id,
    name: opts.name,
    description: opts.description,
    version: opts.version ?? 1,
    factCatalogVersion: opts.factCatalogVersion,
    timezone: opts.timezone ?? "UTC",
    interface: iface,
    logic,
    ui: opts.ui ?? {
      viewport: { x: 0, y: 0, zoom: 1 },
      positions: {},
    },
    contract: {
      logicHash: computeLogicHash(logic),
      conformanceVectors: opts.conformanceVectors ?? [],
    },
  };
}

// ============================================================================
// Composite Fact Manifest & Workspace Fact Usage Index
// ============================================================================

export interface FactReaderRef {
  flowId: string;
  flowName: string;
  stateId: string;
  stateLabel: string;
  ruleId?: string;
  ruleLabel?: string;
  priority?: number;
  role: "condition" | "expression" | "decisionTable" | "inputMap" | "interface";
}

export interface CompositeFactManifest {
  allFactIds: readonly string[];
  dbFactIds: readonly string[];
  reqFactIds: readonly string[];
  derivedFactIds: readonly string[];
  readersByFact: Readonly<Record<string, readonly FactReaderRef[]>>;
  factsByState: Readonly<Record<string, readonly string[]>>;
  activePathFactIds: readonly string[];
  unresolvedSubflows: readonly string[];
}

export type FactUsageIndex = Readonly<Record<string, readonly FactReaderRef[]>>;

function normalizeDerivedKey(key: string): string {
  return key.startsWith("derived.") ? key : `derived.${key}`;
}

function collectConditionFacts(node: ConditionNode, out: Set<string>): void {
  walkCondition(node, (factId) => {
    if (factId) out.add(factId);
  });
}

function collectDerivedExprFacts(expr: DerivedExpr, out: Set<string>): void {
  walkDerivedExpr(expr, (factId) => {
    if (factId) out.add(factId);
  });
}

function collectOutputExprFacts(
  output: Readonly<Record<string, DerivedExpr>> | undefined,
  out: Set<string>,
): void {
  for (const expr of Object.values(output ?? {})) {
    collectDerivedExprFacts(expr, out);
  }
}

function addReaderRef(
  target: Map<string, FactReaderRef[]>,
  seen: Set<string>,
  factId: string,
  ref: FactReaderRef,
): void {
  if (!factId || isForbiddenObjectKey(factId)) return;
  const dedupeKey = `${factId}\0${ref.flowId}\0${ref.stateId}\0${ref.ruleId ?? ""}\0${ref.role}`;
  if (seen.has(dedupeKey)) return;
  seen.add(dedupeKey);
  let list = target.get(factId);
  if (!list) {
    list = [];
    target.set(factId, list);
  }
  list.push(ref);
}

interface DocLocalExtraction {
  directFactsByState: Map<string, Set<string>>;
  computeDeps: Map<string, Set<string>>;
  rawReaders: Map<string, FactReaderRef[]>;
  declaredNonDerived: Set<string>;
  declaredDerived: Set<string>;
}

function extractDocLocalUsage(
  doc: LogicDocument,
  catalog?: FactCatalog,
): DocLocalExtraction {
  const directFactsByState = new Map<string, Set<string>>();
  const computeDeps = new Map<string, Set<string>>();
  const rawReaders = new Map<string, FactReaderRef[]>();
  const seenReaders = new Set<string>();
  const declaredNonDerived = new Set<string>();
  const declaredDerived = new Set<string>();

  for (const id of [
    ...doc.interface.inputs,
    ...doc.logic.variables.db,
    ...doc.logic.variables.req,
  ]) {
    if (!id || isForbiddenObjectKey(id)) continue;
    if (id.startsWith("derived.")) declaredDerived.add(id);
    else declaredNonDerived.add(id);
  }
  for (const id of doc.logic.variables.derived ?? []) {
    if (id && !isForbiddenObjectKey(id)) declaredDerived.add(id);
  }

  for (const [stateId, state] of Object.entries(doc.logic.states)) {
    if (isForbiddenObjectKey(stateId)) continue;
    const stateLabel = state.label?.trim() || humanizeIdentifier(stateId);
    const stateFacts = new Set<string>();
    directFactsByState.set(stateId, stateFacts);

    const record = (
      factId: string,
      role: FactReaderRef["role"],
      opts?: { ruleId?: string; ruleLabel?: string; priority?: number },
    ) => {
      if (!factId || isForbiddenObjectKey(factId)) return;
      stateFacts.add(factId);
      addReaderRef(rawReaders, seenReaders, factId, {
        flowId: doc.id,
        flowName: doc.name,
        stateId,
        stateLabel,
        ruleId: opts?.ruleId,
        ruleLabel: opts?.ruleLabel,
        priority: opts?.priority,
        role,
      });
    };

    switch (state.kind) {
      case "branch": {
        state.rules.forEach((rule, idx) => {
          const ruleLabel = rule.label?.trim() || humanizeIdentifier(rule.id);
          const priority = idx + 1;
          const condFacts = new Set<string>();
          collectConditionFacts(rule.when, condFacts);
          for (const f of condFacts) {
            record(f, "condition", { ruleId: rule.id, ruleLabel, priority });
          }
          const exprFacts = new Set<string>();
          collectOutputExprFacts(rule.outputExpressions, exprFacts);
          for (const f of exprFacts) {
            record(f, "expression", { ruleId: rule.id, ruleLabel, priority });
          }
        });
        const defExprFacts = new Set<string>();
        collectOutputExprFacts(state.defaultOutputExpressions, defExprFacts);
        for (const f of defExprFacts) {
          record(f, "expression", {
            ruleId: "default",
            ruleLabel: "Default fallback",
          });
        }
        break;
      }
      case "decisionTable": {
        for (const col of state.inputs) {
          record(col, "decisionTable");
        }
        state.rows.forEach((row, idx) => {
          const ruleLabel = row.label?.trim() || humanizeIdentifier(row.id);
          const priority = row.priority ?? idx + 1;
          for (const [colKey, cell] of Object.entries(row.cells)) {
            const factId = cell.fact ?? colKey;
            record(factId, "decisionTable", {
              ruleId: row.id,
              ruleLabel,
              priority,
            });
          }
          const exprFacts = new Set<string>();
          collectOutputExprFacts(row.outputExpressions, exprFacts);
          for (const f of exprFacts) {
            record(f, "expression", { ruleId: row.id, ruleLabel, priority });
          }
        });
        const defExprFacts = new Set<string>();
        collectOutputExprFacts(state.defaultOutputExpressions, defExprFacts);
        for (const f of defExprFacts) {
          record(f, "expression", {
            ruleId: "default",
            ruleLabel: "Default fallback",
          });
        }
        break;
      }
      case "compute": {
        state.assignments.forEach((assignment, idx) => {
          const derivedKey = normalizeDerivedKey(assignment.key);
          declaredDerived.add(derivedKey);
          const exprFacts = new Set<string>();
          collectDerivedExprFacts(assignment.expr, exprFacts);
          let deps = computeDeps.get(derivedKey);
          if (!deps) {
            deps = new Set<string>();
            computeDeps.set(derivedKey, deps);
          }
          const ruleLabel = formatFactLabel(derivedKey, catalog);
          for (const f of exprFacts) {
            deps.add(f);
            record(f, "expression", {
              ruleId: assignment.id,
              ruleLabel,
              priority: idx + 1,
            });
          }
        });
        break;
      }
      case "step": {
        state.transitions.forEach((tr, idx) => {
          const ruleLabel = tr.label?.trim() || tr.event;
          const priority = idx + 1;
          if (tr.when) {
            const condFacts = new Set<string>();
            collectConditionFacts(tr.when, condFacts);
            for (const f of condFacts) {
              record(f, "condition", { ruleId: tr.id, ruleLabel, priority });
            }
          }
          const exprFacts = new Set<string>();
          collectOutputExprFacts(tr.outputExpressions, exprFacts);
          for (const f of exprFacts) {
            record(f, "expression", { ruleId: tr.id, ruleLabel, priority });
          }
        });
        const defExprFacts = new Set<string>();
        collectOutputExprFacts(state.defaultOutputExpressions, defExprFacts);
        for (const f of defExprFacts) {
          record(f, "expression", {
            ruleId: "default",
            ruleLabel: "Default fallback",
          });
        }
        break;
      }
      case "subflow": {
        if (state.inputMap) {
          for (const src of Object.values(state.inputMap)) {
            if (factNamespaceOf(src) !== null) {
              record(src, "inputMap");
            }
          }
        }
        break;
      }
      case "outcomeChain": {
        state.initialRules.forEach((rule, idx) => {
          const ruleLabel = rule.label?.trim() || humanizeIdentifier(rule.id);
          const priority = idx + 1;
          const condFacts = new Set<string>();
          collectConditionFacts(rule.when, condFacts);
          for (const f of condFacts) {
            record(f, "condition", { ruleId: rule.id, ruleLabel, priority });
          }
          const exprFacts = new Set<string>();
          collectOutputExprFacts(rule.outputExpressions, exprFacts);
          for (const f of exprFacts) {
            record(f, "expression", { ruleId: rule.id, ruleLabel, priority });
          }
        });
        state.transitions.forEach((tr, idx) => {
          const ruleLabel = tr.label?.trim() || humanizeIdentifier(tr.id);
          const priority = tr.priority ?? idx + 1;
          const condFacts = new Set<string>();
          collectConditionFacts(tr.when, condFacts);
          for (const f of condFacts) {
            record(f, "condition", { ruleId: tr.id, ruleLabel, priority });
          }
          const exprFacts = new Set<string>();
          collectOutputExprFacts(tr.outputExpressions, exprFacts);
          for (const f of exprFacts) {
            record(f, "expression", { ruleId: tr.id, ruleLabel, priority });
          }
        });
        for (const outcome of state.outcomes) {
          const ruleLabel =
            outcome.label?.trim() || humanizeIdentifier(outcome.id);
          const exprFacts = new Set<string>();
          collectOutputExprFacts(outcome.outputExpressions, exprFacts);
          for (const f of exprFacts) {
            record(f, "expression", { ruleId: outcome.id, ruleLabel });
          }
        }
        break;
      }
      case "terminal": {
        const exprFacts = new Set<string>();
        collectOutputExprFacts(state.outputExpressions, exprFacts);
        for (const f of exprFacts) {
          record(f, "expression");
        }
        break;
      }
    }
  }

  return {
    directFactsByState,
    computeDeps,
    rawReaders,
    declaredNonDerived,
    declaredDerived,
  };
}

function expandDerivedFact(
  factId: string,
  computeDeps: ReadonlyMap<string, ReadonlySet<string>>,
  visited: Set<string> = new Set(),
): string[] {
  if (!factId.startsWith("derived.")) return [factId];
  if (visited.has(factId)) return [];
  visited.add(factId);
  const deps = computeDeps.get(factId);
  if (!deps || deps.size === 0) return [];
  const out: string[] = [];
  for (const dep of deps) {
    if (dep.startsWith("derived.")) {
      out.push(...expandDerivedFact(dep, computeDeps, visited));
    } else {
      out.push(dep);
    }
  }
  return out;
}

function addLeafTraceFacts(
  leafTraces: readonly LeafTrace[] | undefined,
  outFacts: Set<string>,
): void {
  for (const lt of leafTraces ?? []) {
    if (lt.fact && lt.fact !== "*" && lt.fact !== "clock.now") {
      outFacts.add(lt.fact);
    }
  }
}

function collectActiveTraceFacts(
  doc: LogicDocument,
  trace: ExecutionTrace,
  subflows: Readonly<Record<string, LogicDocument>> | undefined,
  computeDeps: ReadonlyMap<string, ReadonlySet<string>>,
  outFacts: Set<string>,
  visitedFlows: Set<string>,
): void {
  const states = doc.logic.states;
  for (const step of trace.steps) {
    const state = Object.hasOwn(states, step.stateId)
      ? states[step.stateId]
      : undefined;

    addLeafTraceFacts(step.leafTraces, outFacts);
    for (const rt of step.ruleTraces ?? []) {
      if (!rt.skipped) addLeafTraceFacts(rt.leafTraces, outFacts);
    }
    for (const rowT of step.rowTraces ?? []) {
      addLeafTraceFacts(rowT.cellTraces, outFacts);
    }
    if (step.outcomeChainTrace) {
      for (const rt of step.outcomeChainTrace.initialRuleTraces) {
        if (!rt.skipped) addLeafTraceFacts(rt.leafTraces, outFacts);
      }
      for (const hop of step.outcomeChainTrace.hops) {
        addLeafTraceFacts(hop.leafTraces, outFacts);
      }
      for (const et of step.outcomeChainTrace.evaluatedTransitions) {
        addLeafTraceFacts(et.leafTraces, outFacts);
      }
    }

    if (!state) continue;

    switch (state.kind) {
      case "branch": {
        if (step.matchedRuleId) {
          const rule = state.rules.find((r) => r.id === step.matchedRuleId);
          collectOutputExprFacts(rule?.outputExpressions, outFacts);
        } else {
          collectOutputExprFacts(state.defaultOutputExpressions, outFacts);
        }
        break;
      }
      case "decisionTable": {
        const matchedIds = new Set(step.matchedRowIds ?? []);
        if (matchedIds.size > 0) {
          for (const row of state.rows) {
            if (matchedIds.has(row.id)) {
              collectOutputExprFacts(row.outputExpressions, outFacts);
            }
          }
        } else {
          collectOutputExprFacts(state.defaultOutputExpressions, outFacts);
        }
        break;
      }
      case "compute": {
        for (const assignment of state.assignments) {
          collectDerivedExprFacts(assignment.expr, outFacts);
        }
        break;
      }
      case "step": {
        if (step.matchedRuleId) {
          const tr = state.transitions.find((t) => t.id === step.matchedRuleId);
          collectOutputExprFacts(tr?.outputExpressions, outFacts);
        } else {
          collectOutputExprFacts(state.defaultOutputExpressions, outFacts);
        }
        break;
      }
      case "outcomeChain": {
        const ocTrace = step.outcomeChainTrace;
        if (!ocTrace) break;
        if (ocTrace.matchedInitialRuleId) {
          const rule = state.initialRules.find(
            (r) => r.id === ocTrace.matchedInitialRuleId,
          );
          collectOutputExprFacts(rule?.outputExpressions, outFacts);
        }
        const firedIds = new Set(ocTrace.hops.map((h) => h.transitionId));
        for (const tr of state.transitions) {
          if (firedIds.has(tr.id)) {
            collectOutputExprFacts(tr.outputExpressions, outFacts);
          }
        }
        const settled = state.outcomes.find(
          (o) => o.id === ocTrace.finalOutcomeId,
        );
        collectOutputExprFacts(settled?.outputExpressions, outFacts);
        break;
      }
      case "terminal": {
        collectOutputExprFacts(state.outputExpressions, outFacts);
        break;
      }
      case "subflow": {
        if (step.usedStub || !step.subflowTrace) break;
        const childDoc = resolveSubflowDocument(state.flowRef, subflows);
        if (!childDoc || visitedFlows.has(childDoc.id)) break;
        const childFacts = new Set<string>();
        const nextVisited = new Set(visitedFlows);
        nextVisited.add(childDoc.id);
        collectActiveTraceFacts(
          childDoc,
          step.subflowTrace,
          subflows,
          computeDeps,
          childFacts,
          nextVisited,
        );
        for (const cf of childFacts) {
          if (state.inputMap && Object.hasOwn(state.inputMap, cf)) {
            const src = state.inputMap[cf];
            if (src && factNamespaceOf(src) !== null) {
              outFacts.add(src);
            }
          } else if (state.isolateInputs !== true) {
            outFacts.add(cf);
          }
        }
        break;
      }
    }
  }
}

/**
 * Walk a root `LogicDocument` and all reachable/resolved child `subflows` to produce
 * a deduplicated composite fact manifest, per-fact reader index, per-state fact map,
 * unresolved subflow IDs, and optional trace-scoped `activePathFactIds`.
 */
export function extractCompositeFactManifest(
  doc: LogicDocument,
  catalog?: FactCatalog,
  subflows?: Readonly<Record<string, LogicDocument>>,
  trace?: ExecutionTrace | null,
): CompositeFactManifest {
  const allNonDerived = new Set<string>();
  const dbSet = new Set<string>();
  const reqSet = new Set<string>();
  const derivedSet = new Set<string>();
  const readersMap = new Map<string, FactReaderRef[]>();
  const seenReaders = new Set<string>();
  const factsByStateOut: Record<string, string[]> = {};
  const unresolvedSet = new Set<string>();
  const globalComputeDeps = new Map<string, Set<string>>();

  const addInputFact = (factId: string) => {
    if (!factId || isForbiddenObjectKey(factId)) return;
    if (factId.startsWith("derived.")) {
      derivedSet.add(factId);
      return;
    }
    allNonDerived.add(factId);
    const ns = factNamespaceOf(factId);
    if (ns === "db") dbSet.add(factId);
    else if (ns === "req") reqSet.add(factId);
  };

  const docCache = new Map<string, DocLocalExtraction>();
  const getExtraction = (target: LogicDocument): DocLocalExtraction => {
    const cached = docCache.get(target.id);
    if (cached) return cached;
    const ext = extractDocLocalUsage(target, catalog);
    docCache.set(target.id, ext);
    for (const [dKey, deps] of ext.computeDeps.entries()) {
      let globalDeps = globalComputeDeps.get(dKey);
      if (!globalDeps) {
        globalDeps = new Set<string>();
        globalComputeDeps.set(dKey, globalDeps);
      }
      for (const dep of deps) globalDeps.add(dep);
    }
    return ext;
  };

  interface ChildResult {
    allInputFacts: Set<string>;
  }

  const walkFlow = (
    currentDoc: LogicDocument,
    callStack: Set<string>,
    isRoot: boolean,
  ): ChildResult => {
    const ext = getExtraction(currentDoc);
    const flowInputFacts = new Set<string>();

    for (const d of ext.declaredDerived) derivedSet.add(d);

    for (const [factId, refs] of ext.rawReaders.entries()) {
      if (factId.startsWith("derived.")) {
        derivedSet.add(factId);
      } else if (isRoot) {
        addInputFact(factId);
      } else {
        flowInputFacts.add(factId);
      }
      for (const ref of refs) {
        addReaderRef(readersMap, seenReaders, factId, ref);
      }
    }

    for (const declared of ext.declaredNonDerived) {
      if (isRoot) addInputFact(declared);
      else flowInputFacts.add(declared);
    }

    for (const [stateId, state] of Object.entries(currentDoc.logic.states)) {
      if (isForbiddenObjectKey(stateId)) continue;
      const stateFacts = new Set<string>();
      for (const f of ext.directFactsByState.get(stateId) ?? []) {
        if (f.startsWith("derived.")) {
          for (const base of expandDerivedFact(f, globalComputeDeps)) {
            stateFacts.add(base);
          }
        } else {
          stateFacts.add(f);
        }
      }

      if (state.kind === "subflow") {
        const childDoc = resolveSubflowDocument(state.flowRef, subflows);
        if (!childDoc) {
          unresolvedSet.add(state.flowRef.flowId);
        } else if (!callStack.has(childDoc.id)) {
          const nextStack = new Set(callStack);
          nextStack.add(childDoc.id);
          const childRes = walkFlow(childDoc, nextStack, false);

          for (const cf of childRes.allInputFacts) {
            if (state.inputMap && Object.hasOwn(state.inputMap, cf)) {
              const src = state.inputMap[cf];
              if (src && factNamespaceOf(src) !== null) {
                stateFacts.add(src);
                if (isRoot) addInputFact(src);
                else flowInputFacts.add(src);
              }
            } else if (state.isolateInputs !== true) {
              stateFacts.add(cf);
              if (isRoot) addInputFact(cf);
              else flowInputFacts.add(cf);
            }
          }
        }
      }

      if (isRoot) {
        factsByStateOut[stateId] = [...stateFacts]
          .filter((f) => !f.startsWith("derived."))
          .sort();
      }
    }

    return { allInputFacts: flowInputFacts };
  };

  walkFlow(doc, new Set([doc.id]), true);

  // Propagate compute dependencies into readersByFact and factsByState
  for (const [derivedKey, refs] of [...readersMap.entries()]) {
    if (!derivedKey.startsWith("derived.")) continue;
    const baseFacts = expandDerivedFact(derivedKey, globalComputeDeps);
    for (const base of baseFacts) {
      addInputFact(base);
      for (const ref of refs) {
        addReaderRef(readersMap, seenReaders, base, ref);
      }
    }
  }

  for (const [stateId, stateFacts] of Object.entries(factsByStateOut)) {
    const expanded = new Set<string>();
    for (const f of stateFacts) {
      if (f.startsWith("derived.")) {
        for (const base of expandDerivedFact(f, globalComputeDeps)) {
          expanded.add(base);
        }
      } else {
        expanded.add(f);
      }
    }
    factsByStateOut[stateId] = [...expanded].sort();
  }

  // Ensure declared root interface inputs with zero AST readers still appear with role "interface"
  for (const inputFact of allNonDerived) {
    if (!readersMap.has(inputFact)) {
      const initial = doc.logic.states[doc.logic.initialState];
      addReaderRef(readersMap, seenReaders, inputFact, {
        flowId: doc.id,
        flowName: doc.name,
        stateId: doc.logic.initialState,
        stateLabel:
          initial?.label?.trim() || humanizeIdentifier(doc.logic.initialState),
        role: "interface",
      });
    }
  }

  const readersByFact: Record<string, readonly FactReaderRef[]> = {};
  for (const [factId, refs] of [...readersMap.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    readersByFact[factId] = refs;
  }

  const allFactIds = [...allNonDerived].sort();

  let activePathFactIds: string[];
  if (trace) {
    const rawActive = new Set<string>();
    collectActiveTraceFacts(
      doc,
      trace,
      subflows,
      globalComputeDeps,
      rawActive,
      new Set([doc.id]),
    );
    const expandedActive = new Set<string>();
    for (const f of rawActive) {
      if (f.startsWith("derived.")) {
        for (const base of expandDerivedFact(f, globalComputeDeps)) {
          if (!base.startsWith("derived.")) expandedActive.add(base);
        }
      } else {
        expandedActive.add(f);
      }
    }
    activePathFactIds = [...expandedActive].sort();
  } else {
    activePathFactIds = allFactIds;
  }

  return {
    allFactIds,
    dbFactIds: [...dbSet].sort(),
    reqFactIds: [...reqSet].sort(),
    derivedFactIds: [...derivedSet].sort(),
    readersByFact,
    factsByState: factsByStateOut,
    activePathFactIds,
    unresolvedSubflows: [...unresolvedSet].sort(),
  };
}

/**
 * Build a workspace-wide map from `factId` to every rule, expression, decision table,
 * or subflow `inputMap` that reads it across `docs` (including transitive `compute` chains).
 */
export function buildFactUsageIndex(
  docs: readonly LogicDocument[],
  catalog?: FactCatalog,
): FactUsageIndex {
  const readersMap = new Map<string, FactReaderRef[]>();
  const seenReaders = new Set<string>();
  const globalComputeDeps = new Map<string, Set<string>>();

  for (const doc of docs) {
    const ext = extractDocLocalUsage(doc, catalog);
    for (const [dKey, deps] of ext.computeDeps.entries()) {
      let globalDeps = globalComputeDeps.get(dKey);
      if (!globalDeps) {
        globalDeps = new Set<string>();
        globalComputeDeps.set(dKey, globalDeps);
      }
      for (const dep of deps) globalDeps.add(dep);
    }
    for (const [factId, refs] of ext.rawReaders.entries()) {
      for (const ref of refs) {
        addReaderRef(readersMap, seenReaders, factId, ref);
      }
    }
  }

  for (const [derivedKey, refs] of [...readersMap.entries()]) {
    if (!derivedKey.startsWith("derived.")) continue;
    for (const base of expandDerivedFact(derivedKey, globalComputeDeps)) {
      for (const ref of refs) {
        addReaderRef(readersMap, seenReaders, base, ref);
      }
    }
  }

  // Ensure any declared interface inputs across docs with zero AST readers get an interface entry
  for (const doc of docs) {
    const initial = doc.logic.states[doc.logic.initialState];
    const stateLabel =
      initial?.label?.trim() || humanizeIdentifier(doc.logic.initialState);
    for (const inputFact of doc.interface.inputs) {
      if (
        !inputFact ||
        isForbiddenObjectKey(inputFact) ||
        inputFact.startsWith("derived.")
      ) {
        continue;
      }
      if (!readersMap.has(inputFact)) {
        addReaderRef(readersMap, seenReaders, inputFact, {
          flowId: doc.id,
          flowName: doc.name,
          stateId: doc.logic.initialState,
          stateLabel,
          role: "interface",
        });
      }
    }
  }

  const out: Record<string, readonly FactReaderRef[]> = {};
  for (const [factId, refs] of [...readersMap.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    out[factId] = refs;
  }
  return out;
}
