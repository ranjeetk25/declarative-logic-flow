import { canonicalizeJson, isForbiddenObjectKey } from "./canonical";
import {
  type FactCatalog,
  type FactDef,
  type FactValueType,
  factNamespaceOf,
  formatFactLabel,
  humanizeIdentifier,
  isSensitiveFact,
} from "./catalog";
import { extractCompositeFactManifest, extractFactManifest } from "./manifest";
import { resolveSubflowDocument } from "./subflow";
import type {
  ConditionNode,
  DerivedExpr,
  LogicDocument,
  LogicStateNode,
  ScalarPrimitive,
  StaticDiagnostic,
} from "./types";

function display(value: ScalarPrimitive, fact?: FactDef): string {
  if (isSensitiveFact(fact)) return "***";
  const option = fact?.allowedValues?.find((entry) => entry.value === value);
  return option?.label ?? JSON.stringify(value);
}

export function describeConditionNode(
  node: ConditionNode,
  catalog?: FactCatalog,
): string {
  if (node.op === "all" || node.op === "anyGroup") {
    if (!node.conditions.length) return node.op === "all" ? "Always" : "Never";
    const joiner = node.op === "all" ? " and " : " or ";
    return `(${node.conditions.map((child) => describeConditionNode(child, catalog)).join(joiner)})`;
  }
  if (node.op === "not")
    return `Not (${describeConditionNode(node.condition, catalog)})`;
  const fact = node.fact ? catalog?.facts[node.fact] : undefined;
  const subject = fact?.label ?? node.fact ?? "Today";
  switch (node.op) {
    case "any":
      return "Always";
    case "isSet":
      return `${subject} is set`;
    case "isNotSet":
      return `${subject} is missing`;
    case "truthy":
      return `${subject} is truthy`;
    case "falsy":
      return `${subject} is falsy`;
    case "isValid":
      return `${subject} has a valid value`;
    case "isEmpty":
      return `${subject} is empty`;
    case "isNotEmpty":
      return `${subject} is not empty`;
    case "between":
      return `${subject} is ${node.minInclusive === false ? "greater than" : "at least"} ${display(node.min, fact)} and ${node.maxInclusive === false ? "less than" : "at most"} ${display(node.max, fact)}`;
    case "relativeOffset": {
      const unit = node.unit === "calendarDays" ? "calendar days" : node.unit;
      const boundary = (offset: number) =>
        offset === 0
          ? `at ${subject}`
          : `${Math.abs(offset)} ${unit} ${offset < 0 ? "before" : "after"} ${subject}`;
      const lower = node.min === null ? "" : `from ${boundary(node.min)}`;
      const upper = node.max === null ? "" : `through ${boundary(node.max)}`;
      const zone = node.timezone ?? catalog?.defaultTimezone;
      return `Current time is ${[lower, upper].filter(Boolean).join(" ") || `within any offset of ${subject}`}${zone ? ` (${zone})` : ""}`;
    }
    case "onCalendarDate":
    case "beforeDate":
    case "afterDate": {
      const operators = {
        onCalendarDate: "on",
        beforeDate: "before",
        afterDate: "after",
      };
      return `${subject} is ${operators[node.op]} ${display(node.date, fact)}${node.timezone ? ` (${node.timezone})` : ""}`;
    }
    case "dateBetween":
      return `${subject} is between ${display(node.minDate, fact)} and ${display(node.maxDate, fact)} (inclusive)${node.timezone ? ` in ${node.timezone}` : ""}`;
    default: {
      const operators = {
        eq: "equals",
        neq: "does not equal",
        in: "is one of",
        notIn: "is none of",
        gt: "is greater than",
        gte: "is at least",
        lt: "is less than",
        lte: "is at most",
        contains: "contains",
        notContains: "does not contain",
        containsAny: "contains any of",
        containsAll: "contains all of",
        startsWith: "starts with",
        endsWith: "ends with",
        regex: "matches pattern",
      };
      const value =
        typeof node.value === "object" && node.value !== null
          ? node.value.map((item) => display(item, fact)).join(", ")
          : display(node.value, fact);
      const missing =
        "missingPolicy" in node && node.missingPolicy === "includeMissing"
          ? " or is missing"
          : "";
      const ignoreCase =
        "ignoreCase" in node && node.ignoreCase ? " (case-insensitive)" : "";
      return `${subject} ${operators[node.op]} ${value}${ignoreCase}${missing}`;
    }
  }
}

interface ExplainedRule {
  id: string;
  label?: string;
  when: string;
  target?: string;
  disabled?: boolean;
}

function explainRules(
  state: LogicStateNode,
  catalog?: FactCatalog,
): ExplainedRule[] {
  switch (state.kind) {
    case "branch":
      return [
        ...state.rules.map(({ id, label, when, target, enabled }) => ({
          id,
          label,
          when: describeConditionNode(when, catalog),
          target,
          disabled: enabled === false,
        })),
        { id: "default", when: "Otherwise", target: state.defaultTarget },
      ];
    case "decisionTable":
      return [
        ...state.rows.map((row) => ({
          id: row.id,
          label: row.label,
          when:
            row.enabled === false
              ? "Disabled"
              : Object.values(row.cells)
                  .map((cell) => describeConditionNode(cell, catalog))
                  .join(" and ") || "Always",
          target: row.target,
          disabled: row.enabled === false,
        })),
        ...(state.defaultTarget
          ? [{ id: "default", when: "Otherwise", target: state.defaultTarget }]
          : []),
      ];
    case "step":
      return state.transitions.map(({ id, label, event, when, target }) => ({
        id,
        label,
        when: `On ${event}${when ? ` if ${describeConditionNode(when, catalog)}` : ""}`,
        target,
      }));
    case "compute":
      return [
        {
          id: "next",
          when: `Compute ${state.assignments.map(({ key }) => catalog?.facts[key]?.label ?? key).join(", ")}`,
          target: state.next,
        },
      ];
    case "subflow":
      return [
        ...Object.entries(state.outputRoutes).map(([exit, target]) => ({
          id: exit,
          when: `When ${state.flowRef.flowId} returns ${exit}`,
          target,
        })),
        ...(state.defaultTarget
          ? [{ id: "default", when: "Otherwise", target: state.defaultTarget }]
          : []),
      ];
    case "terminal":
      return [{ id: "exit", when: `Finish with ${state.exitPort}` }];
  }
}

export function explainLogicDocument(
  document: LogicDocument,
  catalog?: FactCatalog,
  diagnostics: readonly StaticDiagnostic[] = [],
) {
  return {
    id: document.id,
    name: document.name,
    description: document.description,
    coverageGaps: diagnostics
      .filter(
        (item) =>
          item.gapSuggestion ||
          /(?:UNREACHABLE|OVERLAP|COVERAGE|GAP)/i.test(item.code),
      )
      .map((item) => ({
        code: item.code,
        stateId: item.stateId,
        ruleId: item.ruleId ?? item.rowId,
        summary: item.gapSuggestion
          ? Object.values(item.gapSuggestion)
              .map((condition) => describeConditionNode(condition, catalog))
              .join(" and ")
          : item.message,
      })),
    nodes: Object.entries(document.logic.states).map(([id, state]) => ({
      id,
      label: state.label ?? id,
      kind: state.kind,
      description: state.description,
      stubEnabled: state.kind === "subflow" && state.stub?.enabled === true,
      rules: explainRules(state, catalog),
    })),
  };
}

function diffEntries(
  before: Map<string, unknown>,
  after: Map<string, unknown>,
) {
  return {
    added: [...after.keys()].filter((key) => !before.has(key)).sort(),
    removed: [...before.keys()].filter((key) => !after.has(key)).sort(),
    changed: [...before.keys()]
      .filter(
        (key) =>
          after.has(key) &&
          canonicalizeJson(before.get(key)) !==
            canonicalizeJson(after.get(key)),
      )
      .sort(),
  };
}

function indexDocument(document: LogicDocument) {
  const nodes = new Map<string, unknown>();
  const edges = new Map<string, string>();
  const rules = new Map<string, unknown>();
  for (const [id, state] of Object.entries(document.logic.states)) {
    nodes.set(id, { state, entry: id === document.logic.initialState });
    const entries =
      state.kind === "branch"
        ? state.rules
        : state.kind === "decisionTable"
          ? state.rows
          : state.kind === "step"
            ? state.transitions
            : [];
    for (const rule of entries) {
      rules.set(`${id}/${rule.id}`, rule);
      if (rule.target) edges.set(`${id}/rule:${rule.id}`, rule.target);
    }
    if ("defaultTarget" in state && state.defaultTarget) {
      edges.set(`${id}/default`, state.defaultTarget);
    }
    if (state.kind === "compute") edges.set(`${id}/next`, state.next);
    if (state.kind === "subflow") {
      for (const [exit, destination] of Object.entries(state.outputRoutes)) {
        edges.set(`${id}/exit:${exit}`, destination);
      }
    }
  }
  const manifest = extractFactManifest(document);
  const facts = new Map<string, unknown>();
  for (const id of [
    ...document.interface.inputs,
    ...manifest.dbFactIds,
    ...manifest.reqFactIds,
    ...manifest.derivedFactIds,
  ]) {
    facts.set(id, {
      input: document.interface.inputs.includes(id),
      declared: [
        ...document.logic.variables.db,
        ...document.logic.variables.req,
        ...(document.logic.variables.derived ?? []),
      ].includes(id),
    });
  }
  return {
    nodes,
    edges,
    rules,
    facts,
  };
}

export function diffLogicDocuments(
  before: LogicDocument,
  after: LogicDocument,
) {
  const left = indexDocument(before);
  const right = indexDocument(after);
  return {
    nodes: diffEntries(left.nodes, right.nodes),
    edges: diffEntries(left.edges, right.edges),
    rules: diffEntries(left.rules, right.rules),
    facts: diffEntries(left.facts, right.facts),
  };
}

// ============================================================================
// Flow Contract Summary View-Model
// ============================================================================

export type OutputFieldAudience = "primary" | "legacy" | "diagnostic";

export interface OutputFieldSummary {
  key: string;
  label: string;
  valueType?: FactValueType;
  audience: OutputFieldAudience;
  legacyNote?: string;
  producedByStateIds: readonly string[];
  producedByFlowId?: string;
  isPassThroughEcho: boolean;
}

export interface StepContractSummary {
  index: number;
  stateId: string;
  label: string;
  kind: LogicStateNode["kind"];
  childFlowId?: string;
  childFlowName?: string;
  childResolved: boolean;
  inputFactIds: readonly string[];
  inheritedFactIds: readonly string[];
  overriddenInputMap: Readonly<Record<string, string>>;
  missingFromParentInterface: readonly string[];
  isolateInputs: boolean;
  emittedOutputKeys: readonly string[];
  primaryOutputKeys: readonly string[];
  ruleCount: number;
  routes: Readonly<Record<string, string>>;
  defaultTarget?: string;
  pinStatus: {
    isPinned: boolean;
    pinnedHash?: string;
    actualHash?: string;
    hasDrift: boolean;
    childVersion?: number;
  };
}

export interface FlowContractSummary {
  flowId: string;
  flowName: string;
  description?: string;
  isComposite: boolean;
  totalUniqueInputs: number;
  inputGroups: Readonly<Record<string, readonly string[]>>;
  outputs: readonly OutputFieldSummary[];
  primaryOutputs: readonly OutputFieldSummary[];
  legacyOutputs: readonly OutputFieldSummary[];
  diagnosticOutputs: readonly OutputFieldSummary[];
  steps: readonly StepContractSummary[];
  hasAnyPinDrift: boolean;
}

function resolveHumanFactGroup(id: string, def?: FactDef): string {
  if (def?.group?.trim()) return def.group.trim();
  const parts = id.split(".");
  if (parts[0] === "db") {
    return parts.length >= 3 && parts[1]
      ? humanizeIdentifier(parts[1])
      : "Saved profile & cohort data";
  }
  if (parts[0] === "req") {
    return parts.length >= 3 && parts[1]
      ? humanizeIdentifier(parts[1])
      : "Scenario inputs";
  }
  if (parts[0] === "derived") {
    return "Calculated values";
  }
  return "Inputs";
}

function isEchoExpr(expr: DerivedExpr | undefined): boolean {
  if (!expr) return false;
  if (expr.kind === "fact") return true;
  if (
    expr.kind === "dateAdd" &&
    expr.days.kind === "const" &&
    expr.days.value === 0
  ) {
    return true;
  }
  if (expr.kind === "coalesce") {
    return (
      expr.inputs.length > 0 &&
      expr.inputs.every((item) => item.kind === "fact" || item.kind === "const")
    );
  }
  return false;
}

function inferExprValueType(
  expr: DerivedExpr | undefined,
  staticVal: unknown,
  catalog?: FactCatalog,
): FactValueType | undefined {
  if (expr) {
    switch (expr.kind) {
      case "dateAdd":
      case "nextWeekday":
      case "dateBoundary":
        return "date";
      case "dateDiff":
      case "sum":
      case "weightedSum":
      case "clamp":
        return "number";
      case "fact": {
        const refType = catalog?.facts[expr.fact]?.valueType;
        if (refType) return refType;
        break;
      }
      case "coalesce": {
        for (const item of expr.inputs) {
          const inferred = inferExprValueType(item, undefined, catalog);
          if (inferred) return inferred;
        }
        break;
      }
      case "mapValue": {
        for (const val of Object.values(expr.mapping)) {
          if (typeof val === "number") return "number";
          if (typeof val === "boolean") return "boolean";
          if (typeof val === "string") return "string";
        }
        break;
      }
      case "const": {
        if (typeof expr.value === "number") return "number";
        if (typeof expr.value === "boolean") return "boolean";
        if (typeof expr.value === "string") return "string";
        break;
      }
    }
  }
  if (typeof staticVal === "number") return "number";
  if (typeof staticVal === "boolean") return "boolean";
  if (typeof staticVal === "string") return "string";
  if (Array.isArray(staticVal)) return "string[]";
  return undefined;
}

function getOrderedStateIds(doc: LogicDocument): string[] {
  const states = doc.logic.states;
  const ordered: string[] = [];
  const visited = new Set<string>();
  const queue: string[] = [];

  if (doc.logic.initialState && Object.hasOwn(states, doc.logic.initialState)) {
    queue.push(doc.logic.initialState);
    visited.add(doc.logic.initialState);
  }

  while (queue.length > 0) {
    const id = queue.shift();
    if (!id) break;
    ordered.push(id);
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
        for (const t of state.transitions) nextIds.push(t.target);
        break;
      case "subflow":
        for (const t of Object.values(state.outputRoutes)) nextIds.push(t);
        if (state.defaultTarget) nextIds.push(state.defaultTarget);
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

  for (const id of Object.keys(states)) {
    if (!isForbiddenObjectKey(id) && !visited.has(id)) {
      ordered.push(id);
    }
  }
  return ordered;
}

interface StateOutputInfo {
  keys: string[];
  exprByKey: Map<string, DerivedExpr>;
  staticByKey: Map<string, unknown>;
}

function collectDirectStateOutputs(state: LogicStateNode): StateOutputInfo {
  const keys: string[] = [];
  const seen = new Set<string>();
  const exprByKey = new Map<string, DerivedExpr>();
  const staticByKey = new Map<string, unknown>();

  const recordBlock = (
    out?: Readonly<Record<string, unknown>>,
    exprs?: Readonly<Record<string, DerivedExpr>>,
  ) => {
    for (const [k, v] of Object.entries(out ?? {})) {
      if (isForbiddenObjectKey(k)) continue;
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
      if (!staticByKey.has(k) && v !== undefined) staticByKey.set(k, v);
    }
    for (const [k, expr] of Object.entries(exprs ?? {})) {
      if (isForbiddenObjectKey(k)) continue;
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
      if (!exprByKey.has(k)) exprByKey.set(k, expr);
    }
  };

  switch (state.kind) {
    case "branch":
      for (const r of state.rules) recordBlock(r.output, r.outputExpressions);
      recordBlock(state.defaultOutput, state.defaultOutputExpressions);
      break;
    case "decisionTable":
      for (const r of state.rows) recordBlock(r.output, r.outputExpressions);
      recordBlock(state.defaultOutput, state.defaultOutputExpressions);
      break;
    case "step":
      for (const t of state.transitions) {
        recordBlock(t.output, t.outputExpressions);
      }
      recordBlock(state.defaultOutput, state.defaultOutputExpressions);
      break;
    case "terminal":
      recordBlock(state.output, state.outputExpressions);
      break;
    case "subflow":
      recordBlock(state.stub?.outcome, undefined);
      break;
    case "compute":
      break;
  }

  return { keys, exprByKey, staticByKey };
}

function countDocRules(
  doc: LogicDocument,
  subflows?: Readonly<Record<string, LogicDocument>>,
  visited: Set<string> = new Set(),
): number {
  if (visited.has(doc.id)) return 0;
  visited.add(doc.id);
  let total = 0;
  for (const state of Object.values(doc.logic.states)) {
    switch (state.kind) {
      case "branch":
        total += state.rules.length;
        break;
      case "decisionTable":
        total += state.rows.length;
        break;
      case "step":
        total += state.transitions.length;
        break;
      case "subflow": {
        const childDoc = resolveSubflowDocument(state.flowRef, subflows);
        if (childDoc) {
          total += countDocRules(childDoc, subflows, visited);
        }
        break;
      }
      case "compute":
      case "terminal":
        break;
    }
  }
  return total;
}

function summarizeFlowContractInternal(
  doc: LogicDocument,
  catalog: FactCatalog | undefined,
  subflows: Readonly<Record<string, LogicDocument>> | undefined,
  callStack: Set<string>,
): FlowContractSummary {
  const orderedIds = getOrderedStateIds(doc);
  const isComposite = orderedIds.some(
    (id) => doc.logic.states[id]?.kind === "subflow",
  );

  const compositeManifest = extractCompositeFactManifest(
    doc,
    catalog,
    subflows,
  );

  const inputGroupsMutable: Record<string, string[]> = {};
  for (const factId of compositeManifest.allFactIds) {
    const def =
      catalog &&
      !isForbiddenObjectKey(factId) &&
      Object.hasOwn(catalog.facts, factId)
        ? catalog.facts[factId]
        : undefined;
    const group = resolveHumanFactGroup(factId, def);
    let bucket = inputGroupsMutable[group];
    if (!bucket) {
      bucket = [];
      inputGroupsMutable[group] = bucket;
    }
    bucket.push(factId);
  }
  const inputGroups: Record<string, readonly string[]> = inputGroupsMutable;

  const parentInterfaceSet = new Set(doc.interface.inputs);

  interface OutputAccumulator {
    key: string;
    producedByStateIds: string[];
    producedByFlowId?: string;
    producedBySubflow: boolean;
    producedByNonTerminalStep: boolean;
    emittedByTerminal: boolean;
    terminalEchoExpr: boolean;
    expr?: DerivedExpr;
    staticVal?: unknown;
    valueType?: FactValueType;
  }

  const outputAccMap = new Map<string, OutputAccumulator>();
  const ensureOutputAcc = (key: string): OutputAccumulator => {
    let acc = outputAccMap.get(key);
    if (!acc) {
      acc = {
        key,
        producedByStateIds: [],
        producedBySubflow: false,
        producedByNonTerminalStep: false,
        emittedByTerminal: false,
        terminalEchoExpr: false,
      };
      outputAccMap.set(key, acc);
    }
    return acc;
  };

  const rawStepBuilders: Array<{
    stateId: string;
    label: string;
    kind: LogicStateNode["kind"];
    childFlowId?: string;
    childFlowName?: string;
    childResolved: boolean;
    inputFactIds: readonly string[];
    inheritedFactIds: readonly string[];
    overriddenInputMap: Readonly<Record<string, string>>;
    missingFromParentInterface: readonly string[];
    isolateInputs: boolean;
    emittedOutputKeys: readonly string[];
    ruleCount: number;
    routes: Readonly<Record<string, string>>;
    defaultTarget?: string;
    pinStatus: StepContractSummary["pinStatus"];
  }> = [];

  for (const stateId of orderedIds) {
    const state = doc.logic.states[stateId];
    if (!state) continue;

    if (state.kind === "subflow") {
      const childDoc = resolveSubflowDocument(state.flowRef, subflows);
      const childResolved = Boolean(childDoc);
      const isolateInputs = state.isolateInputs === true;

      const isPinned = Boolean(state.flowRef.pinnedLogicHash);
      const pinnedHash = state.flowRef.pinnedLogicHash;
      const actualHash = childDoc?.contract.logicHash;
      const hasDrift = Boolean(
        isPinned && actualHash && pinnedHash !== actualHash,
      );
      const childVersion =
        childDoc?.version ??
        (state.flowRef.version !== undefined &&
        /^\d+$/.test(state.flowRef.version)
          ? Number(state.flowRef.version)
          : undefined);

      const overriddenInputMap: Record<string, string> = {};
      if (state.inputMap) {
        for (const [childKey, src] of Object.entries(state.inputMap)) {
          if (isForbiddenObjectKey(childKey)) continue;
          if (src !== childKey) {
            overriddenInputMap[childKey] = src;
          }
        }
      }

      let childInputFactIds: string[] = [];
      let childEmittedKeys: string[] = [];
      let childSummary: FlowContractSummary | undefined;
      if (childDoc && !callStack.has(childDoc.id)) {
        const nextStack = new Set(callStack);
        nextStack.add(childDoc.id);
        const childManifest = extractCompositeFactManifest(
          childDoc,
          catalog,
          subflows,
        );
        childInputFactIds = [...childManifest.allFactIds];
        childSummary = summarizeFlowContractInternal(
          childDoc,
          catalog,
          subflows,
          nextStack,
        );
        childEmittedKeys = childSummary.outputs.map((o) => o.key);
      } else {
        childInputFactIds = Object.keys(state.inputMap ?? {})
          .filter((k) => !isForbiddenObjectKey(k) && !k.startsWith("derived."))
          .sort();
        if (state.stub?.outcome) {
          childEmittedKeys = Object.keys(state.stub.outcome).filter(
            (k) => !isForbiddenObjectKey(k),
          );
        }
      }

      const inheritedFactIds: string[] = [];
      const missingFromParentInterface: string[] = [];
      for (const childInput of childInputFactIds) {
        if (Object.hasOwn(overriddenInputMap, childInput)) {
          const src = overriddenInputMap[childInput];
          if (
            src &&
            factNamespaceOf(src) !== null &&
            !parentInterfaceSet.has(src)
          ) {
            missingFromParentInterface.push(childInput);
          }
          continue;
        }
        const hasIdentityMap = Boolean(
          state.inputMap &&
            Object.hasOwn(state.inputMap, childInput) &&
            state.inputMap[childInput] === childInput,
        );
        if (isolateInputs) {
          if (hasIdentityMap && parentInterfaceSet.has(childInput)) {
            inheritedFactIds.push(childInput);
          } else {
            missingFromParentInterface.push(childInput);
          }
        } else {
          if (parentInterfaceSet.has(childInput)) {
            inheritedFactIds.push(childInput);
          } else {
            missingFromParentInterface.push(childInput);
          }
        }
      }

      const childOutputByKey = new Map<string, OutputFieldSummary>();
      for (const co of childSummary?.outputs ?? []) {
        childOutputByKey.set(co.key, co);
      }
      for (const key of childEmittedKeys) {
        const acc = ensureOutputAcc(key);
        if (!acc.producedByStateIds.includes(stateId)) {
          acc.producedByStateIds.push(stateId);
        }
        acc.producedByFlowId ??= childDoc?.id ?? state.flowRef.flowId;
        acc.producedBySubflow = true;
        const co = childOutputByKey.get(key);
        if (!acc.valueType && co?.valueType) {
          acc.valueType = co.valueType;
        }
      }

      const routes: Record<string, string> = {};
      for (const [port, target] of Object.entries(state.outputRoutes)) {
        if (!isForbiddenObjectKey(port)) routes[port] = target;
      }

      rawStepBuilders.push({
        stateId,
        label:
          state.label?.trim() ||
          childDoc?.name?.trim() ||
          humanizeIdentifier(stateId),
        kind: "subflow",
        childFlowId: state.flowRef.flowId,
        childFlowName: childDoc?.name,
        childResolved,
        inputFactIds: childInputFactIds,
        inheritedFactIds,
        overriddenInputMap,
        missingFromParentInterface,
        isolateInputs,
        emittedOutputKeys: childEmittedKeys,
        ruleCount: childDoc ? countDocRules(childDoc, subflows) : 0,
        routes,
        defaultTarget: state.defaultTarget,
        pinStatus: {
          isPinned,
          pinnedHash,
          actualHash,
          hasDrift,
          childVersion,
        },
      });
      continue;
    }

    const directOut = collectDirectStateOutputs(state);
    for (const key of directOut.keys) {
      const acc = ensureOutputAcc(key);
      if (!acc.producedByStateIds.includes(stateId)) {
        acc.producedByStateIds.push(stateId);
      }
      if (state.kind === "terminal") {
        acc.emittedByTerminal = true;
        if (isEchoExpr(directOut.exprByKey.get(key))) {
          acc.terminalEchoExpr = true;
        }
      } else {
        acc.producedByNonTerminalStep = true;
      }
      if (!acc.expr && directOut.exprByKey.has(key)) {
        acc.expr = directOut.exprByKey.get(key);
      }
      if (acc.staticVal === undefined && directOut.staticByKey.has(key)) {
        acc.staticVal = directOut.staticByKey.get(key);
      }
    }

    const routes: Record<string, string> = {};
    let defaultTarget: string | undefined;
    let ruleCount = 0;

    switch (state.kind) {
      case "branch":
        ruleCount = state.rules.length;
        for (const r of state.rules) routes[r.id] = r.target;
        defaultTarget = state.defaultTarget;
        break;
      case "decisionTable":
        ruleCount = state.rows.length;
        for (const r of state.rows) {
          if (r.target) routes[r.id] = r.target;
        }
        defaultTarget = state.defaultTarget;
        break;
      case "compute":
        ruleCount = state.assignments.length;
        routes.next = state.next;
        defaultTarget = state.next;
        break;
      case "step":
        ruleCount = state.transitions.length;
        for (const t of state.transitions) routes[t.id] = t.target;
        break;
      case "terminal":
        break;
    }

    rawStepBuilders.push({
      stateId,
      label: state.label?.trim() || humanizeIdentifier(stateId),
      kind: state.kind,
      childResolved: true,
      inputFactIds: compositeManifest.factsByState[stateId] ?? [],
      inheritedFactIds: [],
      overriddenInputMap: {},
      missingFromParentInterface: [],
      isolateInputs: false,
      emittedOutputKeys: directOut.keys,
      ruleCount,
      routes,
      defaultTarget,
      pinStatus: {
        isPinned: false,
        hasDrift: false,
      },
    });
  }

  // Also include any output keys declared on doc.interface.exitPorts
  for (const portSpec of Object.values(doc.interface.exitPorts)) {
    for (const key of portSpec.outputKeys ?? []) {
      if (!isForbiddenObjectKey(key)) {
        ensureOutputAcc(key);
      }
    }
  }

  const outputs: OutputFieldSummary[] = [];
  const audienceByKey = new Map<string, OutputFieldAudience>();

  for (const acc of outputAccMap.values()) {
    const factDef =
      catalog &&
      !isForbiddenObjectKey(acc.key) &&
      Object.hasOwn(catalog.facts, acc.key)
        ? catalog.facts[acc.key]
        : undefined;

    const isPassThroughEcho =
      isComposite &&
      !acc.producedBySubflow &&
      !acc.producedByNonTerminalStep &&
      acc.emittedByTerminal &&
      acc.terminalEchoExpr;

    let audience: OutputFieldAudience;
    if (
      acc.key.startsWith("appliedRule.") ||
      factDef?.audience === "diagnostic"
    ) {
      audience = "diagnostic";
    } else if (
      factDef?.audience === "legacy" ||
      Boolean(factDef?.legacyNote) ||
      isPassThroughEcho
    ) {
      audience = "legacy";
    } else {
      audience = "primary";
    }

    audienceByKey.set(acc.key, audience);

    const valueType =
      factDef?.valueType ??
      acc.valueType ??
      inferExprValueType(acc.expr, acc.staticVal, catalog);

    outputs.push({
      key: acc.key,
      label: formatFactLabel(acc.key, catalog),
      ...(valueType ? { valueType } : {}),
      audience,
      ...(factDef?.legacyNote ? { legacyNote: factDef.legacyNote } : {}),
      producedByStateIds: acc.producedByStateIds,
      ...(acc.producedByFlowId
        ? { producedByFlowId: acc.producedByFlowId }
        : {}),
      isPassThroughEcho,
    });
  }

  const steps: StepContractSummary[] = rawStepBuilders.map((b, index) => ({
    index,
    stateId: b.stateId,
    label: b.label,
    kind: b.kind,
    ...(b.childFlowId !== undefined ? { childFlowId: b.childFlowId } : {}),
    ...(b.childFlowName !== undefined
      ? { childFlowName: b.childFlowName }
      : {}),
    childResolved: b.childResolved,
    inputFactIds: b.inputFactIds,
    inheritedFactIds: b.inheritedFactIds,
    overriddenInputMap: b.overriddenInputMap,
    missingFromParentInterface: b.missingFromParentInterface,
    isolateInputs: b.isolateInputs,
    emittedOutputKeys: b.emittedOutputKeys,
    primaryOutputKeys: b.emittedOutputKeys.filter(
      (k) => audienceByKey.get(k) === "primary",
    ),
    ruleCount: b.ruleCount,
    routes: b.routes,
    ...(b.defaultTarget !== undefined
      ? { defaultTarget: b.defaultTarget }
      : {}),
    pinStatus: b.pinStatus,
  }));

  return {
    flowId: doc.id,
    flowName: doc.name,
    ...(doc.description !== undefined ? { description: doc.description } : {}),
    isComposite,
    totalUniqueInputs: compositeManifest.allFactIds.length,
    inputGroups,
    outputs,
    primaryOutputs: outputs.filter((o) => o.audience === "primary"),
    legacyOutputs: outputs.filter((o) => o.audience === "legacy"),
    diagnosticOutputs: outputs.filter((o) => o.audience === "diagnostic"),
    steps,
    hasAnyPinDrift: steps.some((s) => s.pinStatus.hasDrift),
  };
}

/**
 * Produce a structural contract summary for a standalone or composite `LogicDocument`,
 * including grouped inputs, audience-classified outputs (`primary` / `legacy` / `diagnostic`),
 * step I/O lineage, `inputMap` inheritance/overrides, and pin-drift status (preserving child
 * metadata even when `pinnedLogicHash` mismatches).
 */
export function summarizeFlowContract(
  doc: LogicDocument,
  catalog?: FactCatalog,
  subflows?: Readonly<Record<string, LogicDocument>>,
): FlowContractSummary {
  return summarizeFlowContractInternal(
    doc,
    catalog,
    subflows,
    new Set([doc.id]),
  );
}
