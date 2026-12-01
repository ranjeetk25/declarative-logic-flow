import { computeLogicHash, isForbiddenObjectKey } from "./canonical";
import { type FactCatalog, factNamespaceOf } from "./catalog";
import type { FactManifest } from "./ports";
import {
  type ConditionNode,
  type DerivedExpr,
  type FlowInterfaceSpec,
  LOGIC_SCHEMA_VERSION,
  type LogicContractBundle,
  type LogicDocument,
  type LogicGraph,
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

  if (catalog && ns !== "derived" && !catalog.facts[factId]) {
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
    if (catalog && !catalog.facts[id]) unknown.add(id);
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
