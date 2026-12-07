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
import { collectStateTargets } from "./graphTopology";
import { extractCompositeFactManifest, extractFactManifest } from "./manifest";
import {
  type ExplainedRule,
  type OutcomeChainExplainDeps,
  diffOutcomeChainState,
  explainOutcomeChainRules,
  getMetaGroup,
} from "./outcomeChainExplain";
import { resolveSubflowDocument } from "./subflow";
import {
  type ConditionNode,
  type DerivedExpr,
  type FlowOutputDef,
  type LogicDocument,
  type LogicStateNode,
  NOT_SET_SENTINEL,
  type ScalarPrimitive,
  type StaticDiagnostic,
} from "./types";

export interface DescribeOptions {
  style?: "technical" | "plain";
  outputDefs?: Readonly<Record<string, FlowOutputDef>>;
  assignmentStyle?: "result";
  targetLabel?: string;
}

export interface DescribedExprResult {
  text: string;
  exact: boolean;
  expressionSummary: string;
}

export function formatExitPortLabel(
  portId: string,
  doc: Pick<LogicDocument, "interface"> | null | undefined,
  advancedMode = false,
): string {
  if (advancedMode) return portId;
  const ports = doc?.interface.exitPorts;
  const description =
    ports && !isForbiddenObjectKey(portId) && Object.hasOwn(ports, portId)
      ? ports[portId]?.description?.trim()
      : undefined;
  if (description) return description;
  if (portId === "resolved") return "A rule matched";
  if (portId === "none") return "No rule applies";
  return humanizeIdentifier(portId);
}

export function formatStateLabel(
  stateId: string,
  doc: Pick<LogicDocument, "logic" | "interface"> | null | undefined,
  advancedMode = false,
): string {
  const state =
    doc &&
    !isForbiddenObjectKey(stateId) &&
    Object.hasOwn(doc.logic.states, stateId)
      ? doc.logic.states[stateId]
      : undefined;
  const authored = state?.label?.trim();
  if (authored) return authored;
  if (advancedMode) return stateId;
  if (state?.kind === "terminal")
    return formatExitPortLabel(state.exitPort, doc);
  if (state?.kind === "branch" && stateId === "pick") return "Check rules";
  if (state?.kind === "compute" && stateId === "calculate")
    return "Calculate starting values";
  return humanizeIdentifier(stateId);
}

export interface RuleAssignmentSummary {
  outputKey: string;
  outputLabel: string;
  valueText: string;
  rawCode?: string;
  isDerived: boolean;
  exact: boolean;
}

export interface SemanticDiffChange {
  kind:
    | "metadata"
    | "interface"
    | "state_added"
    | "state_removed"
    | "state_changed"
    | "rule_added"
    | "rule_removed"
    | "rule_reordered"
    | "rule_when_changed"
    | "rule_then_changed"
    | "outcome_added"
    | "outcome_removed"
    | "outcome_changed"
    | "initial_rule_added"
    | "initial_rule_removed"
    | "initial_rule_changed"
    | "transition_added"
    | "transition_removed"
    | "transition_when_changed"
    | "transition_changed";
  stateId?: string;
  ruleId?: string;
  summary: string;
  before?: string;
  after?: string;
}

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

/**
 * Format an integer as an English ordinal string (handling 11th/12th/13th exceptions).
 */
export function formatOrdinal(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  const truncated = Math.trunc(n);
  const abs = Math.abs(truncated);
  const mod100 = abs % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${truncated}th`;
  const mod10 = abs % 10;
  if (mod10 === 1) return `${truncated}st`;
  if (mod10 === 2) return `${truncated}nd`;
  if (mod10 === 3) return `${truncated}rd`;
  return `${truncated}th`;
}

function resolveFactDef(
  factId: string | undefined,
  catalog?: FactCatalog,
): FactDef | undefined {
  if (!factId || !catalog || isForbiddenObjectKey(factId)) return undefined;
  return Object.hasOwn(catalog.facts, factId)
    ? catalog.facts[factId]
    : undefined;
}

function resolvePlainSubject(
  factId: string | undefined,
  catalog?: FactCatalog,
): string {
  return factId ? formatFactLabel(factId, catalog) : "Today";
}

/**
 * Resolve an output value into a human-friendly display label (with optional raw code),
 * honoring `doc.interface.outputDefs` first, then `catalog.facts`, then clean primitive formatting.
 */
export function formatOutputValueDisplay(
  outputKey: string,
  rawValue: unknown,
  doc?: Pick<LogicDocument, "interface">,
  catalog?: FactCatalog,
): { label: string; rawCode?: string } {
  const factDef = resolveFactDef(outputKey, catalog);
  if (isSensitiveFact(factDef)) {
    return { label: "***" };
  }

  const outputDefs = doc?.interface?.outputDefs;
  const outputDef =
    outputDefs &&
    !isForbiddenObjectKey(outputKey) &&
    Object.hasOwn(outputDefs, outputKey)
      ? outputDefs[outputKey]
      : undefined;

  const outputMatch = outputDef?.allowedValues?.find(
    (item) => item.value === rawValue,
  );
  if (outputMatch) {
    return { label: outputMatch.label, rawCode: String(rawValue) };
  }

  const factMatch = factDef?.allowedValues?.find(
    (item) => item.value === rawValue,
  );
  if (factMatch) {
    return { label: factMatch.label, rawCode: String(rawValue) };
  }

  if (rawValue === undefined) return { label: "Not set" };
  if (rawValue === null) return { label: "None", rawCode: "null" };
  if (typeof rawValue === "boolean") {
    return { label: rawValue ? "Yes" : "No", rawCode: String(rawValue) };
  }
  if (typeof rawValue === "number") {
    return { label: String(rawValue) };
  }
  if (typeof rawValue === "string") {
    return { label: rawValue };
  }
  if (Array.isArray(rawValue)) {
    return {
      label: rawValue
        .map((v) => formatOutputValueDisplay(outputKey, v, doc, catalog).label)
        .join(", "),
    };
  }
  return { label: canonicalizeJson(rawValue) };
}

function display(value: ScalarPrimitive, fact?: FactDef): string {
  if (isSensitiveFact(fact)) return "***";
  const option = fact?.allowedValues?.find((entry) => entry.value === value);
  return option?.label ?? JSON.stringify(value);
}

function displayPlain(value: ScalarPrimitive, fact?: FactDef): string {
  if (isSensitiveFact(fact)) return "***";
  if (value === NOT_SET_SENTINEL) return "Not set";
  const option = fact?.allowedValues?.find((entry) => entry.value === value);
  if (option?.label) return option.label;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (value === null) return "None";
  if (typeof value === "string") return value === "" ? "(empty)" : value;
  return String(value);
}

function describeConditionNodePlain(
  node: ConditionNode,
  catalog?: FactCatalog,
  options?: DescribeOptions,
): string {
  if (node.op === "all" || node.op === "anyGroup") {
    if (!node.conditions.length) return node.op === "all" ? "Always" : "Never";
    const joiner = node.op === "all" ? " and " : " or ";
    const parts = node.conditions.map((child) =>
      describeConditionNodePlain(child, catalog, options),
    );
    return parts.length === 1
      ? (parts[0] ?? "Always")
      : `(${parts.join(joiner)})`;
  }
  if (node.op === "not") {
    return `Not (${describeConditionNodePlain(node.condition, catalog, options)})`;
  }
  const fact = resolveFactDef(node.fact, catalog);
  const subject = resolvePlainSubject(node.fact, catalog);
  switch (node.op) {
    case "any":
      return "Always";
    case "isSet":
      return `${subject} is set`;
    case "isValid":
      return `${subject} has a valid ${fact?.valueType === "date" ? "date" : "value"}`;
    case "isNotSet":
      return `${subject} is not set`;
    case "truthy":
      return fact?.valueType === "boolean"
        ? `${subject} is Yes`
        : `${subject} is provided`;
    case "falsy":
      return fact?.valueType === "boolean"
        ? `${subject} is No`
        : `${subject} is not set`;
    case "isEmpty":
      return `${subject} is empty`;
    case "isNotEmpty":
      return `${subject} is not empty`;
    case "between":
      return `${subject} is ${node.minInclusive === false ? "greater than" : "at least"} ${displayPlain(node.min, fact)} and ${node.maxInclusive === false ? "less than" : "at most"} ${displayPlain(node.max, fact)}`;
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
      return `${subject} is ${operators[node.op]} ${displayPlain(node.date, fact)}${node.timezone ? ` (${node.timezone})` : ""}`;
    }
    case "dateBetween":
      return `${subject} is between ${displayPlain(node.minDate, fact)} and ${displayPlain(node.maxDate, fact)} (inclusive)${node.timezone ? ` in ${node.timezone}` : ""}`;
    default: {
      const operators = {
        eq: "is",
        neq: "is not",
        in: "is one of:",
        notIn: "is none of:",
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
          ? node.value.map((item) => displayPlain(item, fact)).join(", ")
          : displayPlain(node.value, fact);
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

export function describeConditionNode(
  node: ConditionNode,
  catalog?: FactCatalog,
  options?: DescribeOptions,
): string {
  if (options?.style === "plain") {
    return describeConditionNodePlain(node, catalog, options);
  }
  if (node.op === "all" || node.op === "anyGroup") {
    if (!node.conditions.length) return node.op === "all" ? "Always" : "Never";
    const joiner = node.op === "all" ? " and " : " or ";
    return `(${node.conditions.map((child) => describeConditionNode(child, catalog, options)).join(joiner)})`;
  }
  if (node.op === "not")
    return `Not (${describeConditionNode(node.condition, catalog, options)})`;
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

function getOutcomeChainExplainDeps(): OutcomeChainExplainDeps {
  return {
    describeConditionNode,
    describeRuleAssignments,
    describeRuleThenSentence,
  };
}

function explainRules(
  state: LogicStateNode,
  catalog?: FactCatalog,
  doc?: LogicDocument,
): ExplainedRule[] {
  switch (state.kind) {
    case "branch":
      return [
        ...state.rules.map(({ id, label, when, target, enabled, meta }) => {
          const group = getMetaGroup(meta);
          return {
            id,
            label,
            ...(group ? { group } : {}),
            when: describeConditionNode(when, catalog),
            target,
            disabled: enabled === false,
          };
        }),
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
    case "outcomeChain":
      return explainOutcomeChainRules(
        state,
        getOutcomeChainExplainDeps(),
        catalog,
        doc,
      );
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
    nodes: Object.entries(document.logic.states).map(([id, state]) => {
      const group = getMetaGroup(state.meta);
      return {
        id,
        label: state.label ?? id,
        kind: state.kind,
        description: state.description,
        ...(group ? { group } : {}),
        stubEnabled: state.kind === "subflow" && state.stub?.enabled === true,
        rules: explainRules(state, catalog, document),
      };
    }),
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
    if (state.kind === "outcomeChain") {
      for (const rule of state.initialRules) {
        rules.set(`${id}/initial:${rule.id}`, rule);
      }
      for (const tr of state.transitions) {
        rules.set(`${id}/transition:${tr.id}`, tr);
      }
      for (const outcome of state.outcomes) {
        if (outcome.target) {
          edges.set(`${id}/outcome:${outcome.id}`, outcome.target);
        }
      }
      for (const [outcomeId, destination] of Object.entries(
        state.outputRoutes ?? {},
      )) {
        if (!isForbiddenObjectKey(outcomeId)) {
          edges.set(`${id}/route:${outcomeId}`, destination);
        }
      }
      edges.set(`${id}/next`, state.next);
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
    const nextIds = collectStateTargets(state);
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
    case "outcomeChain":
      for (const k of [state.outcomeKey, state.initialOutcomeKey]) {
        if (k && !isForbiddenObjectKey(k) && !seen.has(k)) {
          seen.add(k);
          keys.push(k);
        }
      }
      for (const o of state.outcomes)
        recordBlock(o.output, o.outputExpressions);
      for (const r of state.initialRules)
        recordBlock(r.output, r.outputExpressions);
      for (const t of state.transitions)
        recordBlock(t.output, t.outputExpressions);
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
      case "outcomeChain":
        total += state.initialRules.length + state.transitions.length;
        break;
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
      if (
        state.kind === "outcomeChain" &&
        (key === state.outcomeKey || key === state.initialOutcomeKey)
      ) {
        acc.valueType ??= "string";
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
      case "outcomeChain":
        ruleCount = state.initialRules.length + state.transitions.length;
        for (const o of state.outcomes) {
          if (o.target !== undefined) routes[o.id] = o.target;
        }
        for (const [outcomeId, target] of Object.entries(
          state.outputRoutes ?? {},
        )) {
          if (!isForbiddenObjectKey(outcomeId)) routes[outcomeId] = target;
        }
        defaultTarget = state.next;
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

// ============================================================================
// Derived Expression Prose, Rule Action Isolation & Semantic Flow Diff
// ============================================================================

function exprNestingDepth(expr: DerivedExpr): number {
  switch (expr.kind) {
    case "const":
    case "fact":
    case "weightedSum":
    case "mapValue":
    case "dateDiff":
    case "nextWeekday":
    case "dateBoundary":
      return 1;
    case "clamp":
      return 1 + exprNestingDepth(expr.expr);
    case "dateAdd":
      return 1 + exprNestingDepth(expr.days);
    case "sum":
    case "coalesce": {
      let maxChild = 0;
      for (const child of expr.inputs) {
        const d = exprNestingDepth(child);
        if (d > maxChild) maxChild = d;
      }
      return 1 + maxChild;
    }
  }
}

function formatExprFormula(expr: DerivedExpr): string {
  switch (expr.kind) {
    case "const":
      return JSON.stringify(expr.value);
    case "fact":
      return expr.fact;
    case "weightedSum":
      return `weightedSum(${expr.terms.map((t) => `${t.weight}*${t.fact}`).join(", ")})`;
    case "sum":
      return `sum(${expr.inputs.map((i) => formatExprFormula(i)).join(", ")})`;
    case "coalesce":
      return `coalesce(${expr.inputs.map((i) => formatExprFormula(i)).join(", ")})`;
    case "clamp":
      return `clamp(${formatExprFormula(expr.expr)}, ${expr.min}, ${expr.max})`;
    case "mapValue": {
      const entries = Object.entries(expr.mapping)
        .map(([k, v]) => `${k}:${JSON.stringify(v)}`)
        .join(", ");
      const fb =
        expr.fallback !== undefined
          ? `, fallback=${JSON.stringify(expr.fallback)}`
          : "";
      return `mapValue(${expr.fact}, {${entries}}${fb})`;
    }
    case "dateAdd": {
      const sign = expr.direction === -1 ? "-" : "";
      const eod = expr.endOfDay ? ", endOfDay" : "";
      return `dateAdd(${expr.fact}, ${sign}${formatExprFormula(expr.days)}${eod})`;
    }
    case "nextWeekday": {
      const occ = expr.occurrence ?? 1;
      const excl = expr.inclusive === false ? ", exclusive" : "";
      const eod = expr.endOfDay ? ", endOfDay" : "";
      return `nextWeekday(${expr.fact}, weekday=${expr.weekday}, occ=${occ}${excl}${eod})`;
    }
    case "dateBoundary":
      return `dateBoundary(${expr.fact}, ${expr.unit}, ${expr.boundary})`;
    case "dateDiff":
      return `dateDiff(${expr.fact}, ${expr.unit})`;
  }
}

type LinearDayTerm =
  | { kind: "const"; value: number }
  | { kind: "fact"; fact: string; weight: number };

function extractLinearDayTerms(
  node: DerivedExpr,
  multiplier: number,
  depth = 0,
): { ok: true; terms: LinearDayTerm[] } | { ok: false } {
  if (depth > 4) return { ok: false };
  switch (node.kind) {
    case "const":
      if (typeof node.value === "number" && Number.isFinite(node.value)) {
        return {
          ok: true,
          terms: [{ kind: "const", value: node.value * multiplier }],
        };
      }
      return { ok: false };
    case "fact":
      return {
        ok: true,
        terms: [{ kind: "fact", fact: node.fact, weight: multiplier }],
      };
    case "weightedSum":
      return {
        ok: true,
        terms: node.terms.map((t) => ({
          kind: "fact" as const,
          fact: t.fact,
          weight: t.weight * multiplier,
        })),
      };
    case "sum": {
      const combined: LinearDayTerm[] = [];
      for (const child of node.inputs) {
        const res = extractLinearDayTerms(child, multiplier, depth + 1);
        if (!res.ok) return { ok: false };
        combined.push(...res.terms);
      }
      return { ok: true, terms: combined };
    }
    default:
      return { ok: false };
  }
}

/**
 * Convert any `DerivedExpr` AST node (across all 11 expression kinds) into
 * human-readable plain language plus a lossless formula summary.
 */
export function describeDerivedExpr(
  expr: DerivedExpr,
  catalog?: FactCatalog,
  options?: DescribeOptions,
): DescribedExprResult {
  const expressionSummary = formatExprFormula(expr);

  switch (expr.kind) {
    case "const": {
      const text =
        expr.value === null
          ? "None"
          : typeof expr.value === "boolean"
            ? expr.value
              ? "Yes"
              : "No"
            : String(expr.value);
      return { text, exact: true, expressionSummary };
    }
    case "fact": {
      return {
        text: resolvePlainSubject(expr.fact, catalog),
        exact: true,
        expressionSummary,
      };
    }
    case "dateAdd": {
      const anchorLabel = resolvePlainSubject(expr.fact, catalog);
      const dir = expr.direction ?? 1;
      const endOfDaySuffix = expr.endOfDay ? " (end of day)" : "";
      const linear = extractLinearDayTerms(expr.days, dir);

      if (linear.ok) {
        const factTerms = linear.terms.filter(
          (t): t is Extract<LinearDayTerm, { kind: "fact" }> =>
            t.kind === "fact" && t.weight !== 0,
        );
        const constSum = linear.terms
          .filter(
            (t): t is Extract<LinearDayTerm, { kind: "const" }> =>
              t.kind === "const",
          )
          .reduce((acc, t) => acc + t.value, 0);

        const parts: string[] = [];
        for (const term of factTerms) {
          const fLabel = resolvePlainSubject(term.fact, catalog);
          const offsetLabel = /\bdays?\b/i.test(fLabel)
            ? fLabel
            : `${fLabel} days`;
          const sign = term.weight > 0 ? "+" : "-";
          const absWeight = Math.abs(term.weight);
          parts.push(
            absWeight === 1
              ? `${sign} ${offsetLabel}`
              : `${sign} ${absWeight} × ${offsetLabel}`,
          );
        }
        if (constSum !== 0) {
          const sign = constSum > 0 ? "+" : "-";
          const absDays = Math.abs(constSum);
          parts.push(`${sign} ${absDays} ${absDays === 1 ? "day" : "days"}`);
        }

        const deltaText = parts.length > 0 ? ` ${parts.join(" ")}` : "";
        return {
          text: `${anchorLabel}${deltaText}${endOfDaySuffix}`,
          exact: true,
          expressionSummary,
        };
      }

      const innerDesc = describeDerivedExpr(expr.days, catalog, options);
      const signText = dir === -1 ? "-" : "+";
      return {
        text: `${anchorLabel} ${signText} (${innerDesc.text}) days${endOfDaySuffix}`,
        exact: false,
        expressionSummary,
      };
    }
    case "nextWeekday": {
      const occ = expr.occurrence ?? 1;
      const dayName = WEEKDAY_NAMES[expr.weekday] ?? "weekday";
      const prep = expr.inclusive === false ? "after" : "on or after";
      const endOfDaySuffix = expr.endOfDay ? " (end of day)" : "";
      const anchorLabel = resolvePlainSubject(expr.fact, catalog);
      return {
        text: `${formatOrdinal(occ)} ${dayName} ${prep} ${anchorLabel}${endOfDaySuffix}`,
        exact: true,
        expressionSummary,
      };
    }
    case "dateBoundary": {
      const anchorLabel = resolvePlainSubject(expr.fact, catalog);
      const edge = expr.boundary === "start" ? "Start" : "End";
      return {
        text: `${edge} of ${expr.unit} of ${anchorLabel}`,
        exact: true,
        expressionSummary,
      };
    }
    case "dateDiff": {
      const anchorLabel = resolvePlainSubject(expr.fact, catalog);
      const unitText =
        expr.unit === "calendarDays"
          ? "Calendar days"
          : expr.unit === "days"
            ? "Days"
            : "Hours";
      return {
        text: `${unitText} since ${anchorLabel}`,
        exact: true,
        expressionSummary,
      };
    }
    case "coalesce": {
      const childResults = expr.inputs.map((item) =>
        describeDerivedExpr(item, catalog, options),
      );
      const text =
        childResults.length > 0
          ? `First available of: ${childResults.map((c) => c.text).join(", ")}`
          : "None";
      const exact =
        childResults.every((c) => c.exact) && exprNestingDepth(expr) <= 2;
      return { text, exact, expressionSummary };
    }
    case "sum": {
      const childResults = expr.inputs.map((item) =>
        describeDerivedExpr(item, catalog, options),
      );
      const text =
        childResults.length > 0
          ? childResults.map((c) => c.text).join(" + ")
          : "0";
      const exact =
        childResults.every((c) => c.exact) && exprNestingDepth(expr) <= 2;
      return { text, exact, expressionSummary };
    }
    case "weightedSum": {
      if (expr.terms.length === 0) {
        return { text: "0", exact: true, expressionSummary };
      }
      const formattedTerms: string[] = [];
      for (const [idx, term] of expr.terms.entries()) {
        const fLabel = resolvePlainSubject(term.fact, catalog);
        const absW = Math.abs(term.weight);
        const coeff = absW === 1 ? "" : `${absW} × `;
        if (idx === 0) {
          formattedTerms.push(`${term.weight < 0 ? "-" : ""}${coeff}${fLabel}`);
        } else {
          formattedTerms.push(
            `${term.weight >= 0 ? "+" : "-"} ${coeff}${fLabel}`,
          );
        }
      }
      return {
        text: formattedTerms.join(" "),
        exact: true,
        expressionSummary,
      };
    }
    case "clamp": {
      const inner = describeDerivedExpr(expr.expr, catalog, options);
      return {
        text: `Clamp ${inner.text} between ${expr.min} and ${expr.max}`,
        exact: inner.exact && exprNestingDepth(expr) <= 2,
        expressionSummary,
      };
    }
    case "mapValue": {
      const subject = resolvePlainSubject(expr.fact, catalog);
      const entries = Object.entries(expr.mapping);
      if (entries.length <= 4) {
        const pairs = entries
          .map(([k, v]) => `${k} -> ${v === null ? "None" : String(v)}`)
          .join("; ");
        const fb =
          expr.fallback !== undefined
            ? `; otherwise ${expr.fallback === null ? "None" : String(expr.fallback)}`
            : "";
        return {
          text: `Map ${subject}: ${pairs}${fb}`,
          exact: true,
          expressionSummary,
        };
      }
      return {
        text: `Map ${subject} (${entries.length} mappings${expr.fallback !== undefined ? `, default ${String(expr.fallback)}` : ""})`,
        exact: false,
        expressionSummary,
      };
    }
  }
}

/**
 * Summarize ONLY the passed rule/row/transition's own `output` and `outputExpressions`
 * (never reading target terminal outputs or sibling rules).
 */
export function describeRuleAssignments(
  target: {
    output?: Readonly<Record<string, unknown>>;
    outputExpressions?: Readonly<Record<string, DerivedExpr>>;
  },
  doc?: Pick<LogicDocument, "interface">,
  catalog?: FactCatalog,
  options?: DescribeOptions,
): RuleAssignmentSummary[] {
  const effectiveOutputDefs: Record<string, FlowOutputDef> = {
    ...(doc?.interface?.outputDefs ?? {}),
    ...(options?.outputDefs ?? {}),
  };
  const mergedDoc: Pick<LogicDocument, "interface"> = {
    interface: {
      inputs: doc?.interface?.inputs ?? [],
      exitPorts: doc?.interface?.exitPorts ?? {},
      outputDefs: effectiveOutputDefs,
    },
  };

  const keys: string[] = [];
  const seen = new Set<string>();
  for (const k of Object.keys(target.output ?? {})) {
    if (!isForbiddenObjectKey(k) && !seen.has(k)) {
      seen.add(k);
      keys.push(k);
    }
  }
  for (const k of Object.keys(target.outputExpressions ?? {})) {
    if (!isForbiddenObjectKey(k) && !seen.has(k)) {
      seen.add(k);
      keys.push(k);
    }
  }

  const summaries: RuleAssignmentSummary[] = [];
  for (const key of keys) {
    const outputDef = Object.hasOwn(effectiveOutputDefs, key)
      ? effectiveOutputDefs[key]
      : undefined;
    const outputLabel =
      outputDef?.label?.trim() || formatFactLabel(key, catalog);

    const hasExpr = Boolean(
      target.outputExpressions && Object.hasOwn(target.outputExpressions, key),
    );
    if (hasExpr) {
      const expr = target.outputExpressions?.[key];
      if (!expr) continue;
      const described = describeDerivedExpr(expr, catalog, options);
      summaries.push({
        outputKey: key,
        outputLabel,
        valueText: described.text,
        isDerived: true,
        exact: described.exact,
      });
    } else {
      const rawValue = target.output?.[key];
      const formatted = formatOutputValueDisplay(
        key,
        rawValue,
        mergedDoc,
        catalog,
      );
      summaries.push({
        outputKey: key,
        outputLabel,
        valueText: formatted.label,
        ...(formatted.rawCode !== undefined
          ? { rawCode: formatted.rawCode }
          : {}),
        isDerived: false,
        exact: true,
      });
    }
  }
  return summaries;
}

/**
 * Build a complete plain-language "Then ..." sentence for a single rule/row/transition,
 * strictly isolated to its own `output`, `outputExpressions`, and `target` label.
 */
export function describeRuleThenSentence(
  target: {
    target?: string;
    output?: Readonly<Record<string, unknown>>;
    outputExpressions?: Readonly<Record<string, DerivedExpr>>;
  },
  doc?: Pick<LogicDocument, "interface" | "logic">,
  catalog?: FactCatalog,
  options?: DescribeOptions,
): string {
  const assignments = describeRuleAssignments(target, doc, catalog, options);
  const targetState =
    target.target &&
    doc?.logic?.states &&
    !isForbiddenObjectKey(target.target) &&
    Object.hasOwn(doc.logic.states, target.target)
      ? doc.logic.states[target.target]
      : undefined;
  const destLabel = target.target
    ? options?.targetLabel ||
      (options?.style === "plain"
        ? formatStateLabel(target.target, doc)
        : targetState?.label?.trim() || humanizeIdentifier(target.target))
    : undefined;

  if (assignments.length > 0) {
    if (options?.assignmentStyle === "result") {
      const results = assignments
        .map((a) => `${a.outputLabel}: ${a.valueText}`)
        .join(", ");
      return destLabel ? `${results}. Next step: ${destLabel}` : results;
    }
    const setPhrase = `Set ${assignments.map((a) => `${a.outputLabel} to ${a.valueText}`).join(", ")}`;
    return destLabel ? `${setPhrase}, then go to ${destLabel}` : setPhrase;
  }
  if (destLabel) {
    return `Go to ${destLabel}`;
  }
  return "No output changes";
}

function formatMetaValue(val: unknown): string {
  if (val === undefined) return "Not set";
  if (typeof val === "string") return val;
  return canonicalizeJson(val);
}

function decisionRowToConditionNode(
  cells: Readonly<Record<string, ConditionNode>>,
): ConditionNode {
  const entries = Object.entries(cells);
  if (entries.length === 0) return { op: "any" };
  if (entries.length === 1) {
    const first = entries[0]?.[1];
    return first ?? { op: "any" };
  }
  return {
    op: "all",
    conditions: entries.map(([, cond]) => cond),
  };
}

function describeStateActionSummary(
  state: LogicStateNode,
  doc: LogicDocument,
  catalog?: FactCatalog,
): string {
  switch (state.kind) {
    case "compute":
      return state.assignments
        .map(
          (a) =>
            `${formatFactLabel(a.key, catalog)} = ${describeDerivedExpr(a.expr, catalog, { style: "plain" }).text}`,
        )
        .join("; ");
    case "subflow":
      return `Run ${state.flowRef.flowId}${state.flowRef.version ? `@${state.flowRef.version}` : ""}; routes: ${Object.entries(
        state.outputRoutes,
      )
        .map(([port, tgt]) => `${port} -> ${tgt}`)
        .join(", ")}`;
    case "outcomeChain":
      return `Outcome "${state.outcomeKey}": ${state.outcomes.length} outcomes, ${state.transitions.length} transitions -> ${state.next}`;
    case "terminal":
      return `Exit ${state.exitPort}: ${describeRuleThenSentence(
        {
          output: state.output,
          outputExpressions: state.outputExpressions,
        },
        doc,
        catalog,
        { style: "plain" },
      )}`;
    default:
      return describeRuleThenSentence(
        {
          target: "defaultTarget" in state ? state.defaultTarget : undefined,
          output: "defaultOutput" in state ? state.defaultOutput : undefined,
          outputExpressions:
            "defaultOutputExpressions" in state
              ? state.defaultOutputExpressions
              : undefined,
        },
        doc,
        catalog,
        { style: "plain" },
      );
  }
}

interface NormalizedRuleItem {
  id: string;
  label?: string;
  enabled: boolean;
  priority?: number;
  whenText: string;
  whenCanonical: string;
  thenText: string;
  thenCanonical: string;
  metaCanonical: string;
}

function normalizeStateRules(
  state: LogicStateNode,
  doc: LogicDocument,
  catalog?: FactCatalog,
): NormalizedRuleItem[] {
  switch (state.kind) {
    case "branch":
      return state.rules.map((rule) => {
        const whenText = `${rule.enabled === false ? "[Disabled] " : ""}${describeConditionNode(rule.when, catalog, { style: "plain" })}`;
        const thenText = describeRuleThenSentence(rule, doc, catalog, {
          style: "plain",
        });
        return {
          id: rule.id,
          label: rule.label,
          enabled: rule.enabled !== false,
          whenText,
          whenCanonical: canonicalizeJson({
            enabled: rule.enabled !== false,
            when: rule.when,
          }),
          thenText,
          thenCanonical: canonicalizeJson({
            target: rule.target,
            output: rule.output ?? null,
            outputExpressions: rule.outputExpressions ?? null,
            effects: rule.effects ?? null,
          }),
          metaCanonical: canonicalizeJson({
            label: rule.label ?? null,
            meta: rule.meta ?? null,
          }),
        };
      });
    case "decisionTable":
      return state.rows.map((row) => {
        const whenNode = decisionRowToConditionNode(row.cells);
        const whenText = `${row.enabled === false ? "[Disabled] " : ""}${describeConditionNode(whenNode, catalog, { style: "plain" })}`;
        const thenText = describeRuleThenSentence(row, doc, catalog, {
          style: "plain",
        });
        return {
          id: row.id,
          label: row.label,
          enabled: row.enabled !== false,
          priority: row.priority,
          whenText,
          whenCanonical: canonicalizeJson({
            enabled: row.enabled !== false,
            cells: row.cells,
          }),
          thenText,
          thenCanonical: canonicalizeJson({
            target: row.target ?? null,
            output: row.output ?? null,
            outputExpressions: row.outputExpressions ?? null,
            effects: row.effects ?? null,
          }),
          metaCanonical: canonicalizeJson({
            label: row.label ?? null,
            meta: row.meta ?? null,
          }),
        };
      });
    case "step":
      return state.transitions.map((tr) => {
        const condText = tr.when
          ? ` if ${describeConditionNode(tr.when, catalog, { style: "plain" })}`
          : "";
        const whenText = `On event "${tr.event}"${condText}`;
        const thenText = describeRuleThenSentence(tr, doc, catalog, {
          style: "plain",
        });
        return {
          id: tr.id,
          label: tr.label,
          enabled: true,
          whenText,
          whenCanonical: canonicalizeJson({
            event: tr.event,
            when: tr.when ?? null,
          }),
          thenText,
          thenCanonical: canonicalizeJson({
            target: tr.target,
            output: tr.output ?? null,
            outputExpressions: tr.outputExpressions ?? null,
            effects: tr.effects ?? null,
          }),
          metaCanonical: canonicalizeJson({
            label: tr.label ?? null,
            meta: tr.meta ?? null,
          }),
        };
      });
    default:
      return [];
  }
}

/**
 * Compute a domain-agnostic semantic diff between two `LogicDocument` versions,
 * describing metadata, interface, state, rule order, condition (`when`), and
 * outcome (`then`) changes in plain human language.
 */
export function computeSemanticFlowDiff(
  prevDoc: LogicDocument,
  nextDoc: LogicDocument,
  catalog?: FactCatalog,
): SemanticDiffChange[] {
  const changes: SemanticDiffChange[] = [];

  // 1. Document-level metadata
  const docPropKeys: Array<
    keyof Pick<
      LogicDocument,
      "name" | "description" | "version" | "timezone" | "factCatalogVersion"
    >
  > = ["name", "description", "version", "timezone", "factCatalogVersion"];
  for (const prop of docPropKeys) {
    if (canonicalizeJson(prevDoc[prop]) !== canonicalizeJson(nextDoc[prop])) {
      changes.push({
        kind: "metadata",
        summary: `Flow ${prop} updated`,
        before: formatMetaValue(prevDoc[prop]),
        after: formatMetaValue(nextDoc[prop]),
      });
    }
  }

  const prevMeta = prevDoc.meta ?? {};
  const nextMeta = nextDoc.meta ?? {};
  const metaKeys = new Set([
    ...Object.keys(prevMeta),
    ...Object.keys(nextMeta),
  ]);
  for (const key of [...metaKeys].sort()) {
    if (isForbiddenObjectKey(key)) continue;
    const pVal = Object.hasOwn(prevMeta, key) ? prevMeta[key] : undefined;
    const nVal = Object.hasOwn(nextMeta, key) ? nextMeta[key] : undefined;
    if (canonicalizeJson(pVal) !== canonicalizeJson(nVal)) {
      changes.push({
        kind: "metadata",
        summary: `Flow metadata "${key}" updated`,
        before: formatMetaValue(pVal),
        after: formatMetaValue(nVal),
      });
    }
  }

  // 2. Interface inputs, exitPorts, outputDefs
  const prevInputs = new Set(prevDoc.interface.inputs);
  const nextInputs = new Set(nextDoc.interface.inputs);
  const addedInputs = [...nextInputs].filter((i) => !prevInputs.has(i)).sort();
  const removedInputs = [...prevInputs]
    .filter((i) => !nextInputs.has(i))
    .sort();
  if (addedInputs.length > 0 || removedInputs.length > 0) {
    changes.push({
      kind: "interface",
      summary: "Flow interface inputs updated",
      ...(removedInputs.length > 0
        ? {
            before: `Removed: ${removedInputs.map((id) => formatFactLabel(id, catalog)).join(", ")}`,
          }
        : {}),
      ...(addedInputs.length > 0
        ? {
            after: `Added: ${addedInputs.map((id) => formatFactLabel(id, catalog)).join(", ")}`,
          }
        : {}),
    });
  }

  const prevPorts = prevDoc.interface.exitPorts;
  const nextPorts = nextDoc.interface.exitPorts;
  const allPortKeys = new Set([
    ...Object.keys(prevPorts),
    ...Object.keys(nextPorts),
  ]);
  for (const portKey of [...allPortKeys].sort()) {
    if (isForbiddenObjectKey(portKey)) continue;
    const pPort = Object.hasOwn(prevPorts, portKey)
      ? prevPorts[portKey]
      : undefined;
    const nPort = Object.hasOwn(nextPorts, portKey)
      ? nextPorts[portKey]
      : undefined;
    if (canonicalizeJson(pPort) !== canonicalizeJson(nPort)) {
      changes.push({
        kind: "interface",
        summary: !pPort
          ? `Exit port "${portKey}" added`
          : !nPort
            ? `Exit port "${portKey}" removed`
            : `Exit port "${portKey}" updated`,
        ...(pPort ? { before: canonicalizeJson(pPort) } : {}),
        ...(nPort ? { after: canonicalizeJson(nPort) } : {}),
      });
    }
  }

  const prevOutputDefs = prevDoc.interface.outputDefs ?? {};
  const nextOutputDefs = nextDoc.interface.outputDefs ?? {};
  const allOutputDefKeys = new Set([
    ...Object.keys(prevOutputDefs),
    ...Object.keys(nextOutputDefs),
  ]);
  for (const key of [...allOutputDefKeys].sort()) {
    if (isForbiddenObjectKey(key)) continue;
    const pDef = Object.hasOwn(prevOutputDefs, key)
      ? prevOutputDefs[key]
      : undefined;
    const nDef = Object.hasOwn(nextOutputDefs, key)
      ? nextOutputDefs[key]
      : undefined;
    if (canonicalizeJson(pDef) !== canonicalizeJson(nDef)) {
      changes.push({
        kind: "interface",
        summary: !pDef
          ? `Output definition "${key}" added`
          : !nDef
            ? `Output definition "${key}" removed`
            : `Output definition "${key}" updated`,
        ...(pDef ? { before: canonicalizeJson(pDef) } : {}),
        ...(nDef ? { after: canonicalizeJson(nDef) } : {}),
      });
    }
  }

  // 3. Initial state & states
  if (prevDoc.logic.initialState !== nextDoc.logic.initialState) {
    changes.push({
      kind: "state_changed",
      stateId: nextDoc.logic.initialState,
      summary: "Initial entry state changed",
      before: prevDoc.logic.initialState,
      after: nextDoc.logic.initialState,
    });
  }

  const prevStates = prevDoc.logic.states;
  const nextStates = nextDoc.logic.states;
  const prevStateIds = Object.keys(prevStates).filter(
    (id) => !isForbiddenObjectKey(id),
  );
  const nextStateIds = Object.keys(nextStates).filter(
    (id) => !isForbiddenObjectKey(id),
  );
  const prevStateSet = new Set(prevStateIds);
  const nextStateSet = new Set(nextStateIds);

  for (const id of prevStateIds) {
    if (!nextStateSet.has(id)) {
      const state = prevStates[id];
      changes.push({
        kind: "state_removed",
        stateId: id,
        summary: `Removed ${state?.kind ?? "state"} step "${state?.label ?? id}"`,
        ...(state
          ? { before: describeStateActionSummary(state, prevDoc, catalog) }
          : {}),
      });
    }
  }

  for (const id of nextStateIds) {
    if (!prevStateSet.has(id)) {
      const state = nextStates[id];
      changes.push({
        kind: "state_added",
        stateId: id,
        summary: `Added ${state?.kind ?? "state"} step "${state?.label ?? id}"`,
        ...(state
          ? { after: describeStateActionSummary(state, nextDoc, catalog) }
          : {}),
      });
    }
  }

  for (const stateId of nextStateIds) {
    if (!prevStateSet.has(stateId)) continue;
    const prevState = prevStates[stateId];
    const nextState = nextStates[stateId];
    if (!prevState || !nextState) continue;

    const stateLabel =
      nextState.label?.trim() ||
      prevState.label?.trim() ||
      humanizeIdentifier(stateId);

    if (prevState.kind !== nextState.kind) {
      changes.push({
        kind: "state_changed",
        stateId,
        summary: `Step "${stateLabel}" changed kind`,
        before: prevState.kind,
        after: nextState.kind,
      });
      continue;
    }

    if (
      canonicalizeJson({
        label: prevState.label ?? null,
        description: prevState.description ?? null,
        meta: prevState.meta ?? null,
      }) !==
      canonicalizeJson({
        label: nextState.label ?? null,
        description: nextState.description ?? null,
        meta: nextState.meta ?? null,
      })
    ) {
      changes.push({
        kind: "metadata",
        stateId,
        summary: `Step "${stateLabel}" label or metadata updated`,
        before: prevState.label ?? stateId,
        after: nextState.label ?? stateId,
      });
    }

    if (prevState.kind === "compute" && nextState.kind === "compute") {
      const prevMap = new Map(prevState.assignments.map((a) => [a.id, a]));
      const nextMap = new Map(nextState.assignments.map((a) => [a.id, a]));
      for (const a of prevState.assignments) {
        if (!nextMap.has(a.id)) {
          changes.push({
            kind: "state_changed",
            stateId,
            summary: `Removed calculation "${formatFactLabel(a.key, catalog)}" in "${stateLabel}"`,
            before: describeDerivedExpr(a.expr, catalog, { style: "plain" })
              .text,
          });
        }
      }
      for (const a of nextState.assignments) {
        const prevA = prevMap.get(a.id);
        if (!prevA) {
          changes.push({
            kind: "state_changed",
            stateId,
            summary: `Added calculation "${formatFactLabel(a.key, catalog)}" in "${stateLabel}"`,
            after: describeDerivedExpr(a.expr, catalog, { style: "plain" })
              .text,
          });
        } else if (
          canonicalizeJson({ key: prevA.key, expr: prevA.expr }) !==
          canonicalizeJson({ key: a.key, expr: a.expr })
        ) {
          changes.push({
            kind: "state_changed",
            stateId,
            summary: `Updated calculation "${formatFactLabel(a.key, catalog)}" in "${stateLabel}"`,
            before: describeDerivedExpr(prevA.expr, catalog, { style: "plain" })
              .text,
            after: describeDerivedExpr(a.expr, catalog, { style: "plain" })
              .text,
          });
        }
      }
      if (prevState.next !== nextState.next) {
        changes.push({
          kind: "state_changed",
          stateId,
          summary: `Updated next step from "${stateLabel}"`,
          before: prevState.next,
          after: nextState.next,
        });
      }
      continue;
    }

    if (prevState.kind === "subflow" && nextState.kind === "subflow") {
      if (
        canonicalizeJson({
          flowRef: prevState.flowRef,
          inputMap: prevState.inputMap ?? null,
          isolateInputs: prevState.isolateInputs ?? false,
          outputRoutes: prevState.outputRoutes,
          defaultTarget: prevState.defaultTarget ?? null,
          stub: prevState.stub ?? null,
        }) !==
        canonicalizeJson({
          flowRef: nextState.flowRef,
          inputMap: nextState.inputMap ?? null,
          isolateInputs: nextState.isolateInputs ?? false,
          outputRoutes: nextState.outputRoutes,
          defaultTarget: nextState.defaultTarget ?? null,
          stub: nextState.stub ?? null,
        })
      ) {
        changes.push({
          kind: "state_changed",
          stateId,
          summary: `Subflow step "${stateLabel}" configuration updated`,
          before: describeStateActionSummary(prevState, prevDoc, catalog),
          after: describeStateActionSummary(nextState, nextDoc, catalog),
        });
      }
      continue;
    }

    if (prevState.kind === "terminal" && nextState.kind === "terminal") {
      if (
        canonicalizeJson({
          exitPort: prevState.exitPort,
          output: prevState.output ?? null,
          outputExpressions: prevState.outputExpressions ?? null,
          effects: prevState.effects ?? null,
        }) !==
        canonicalizeJson({
          exitPort: nextState.exitPort,
          output: nextState.output ?? null,
          outputExpressions: nextState.outputExpressions ?? null,
          effects: nextState.effects ?? null,
        })
      ) {
        changes.push({
          kind: "state_changed",
          stateId,
          summary: `Terminal outcome "${stateLabel}" updated`,
          before: describeStateActionSummary(prevState, prevDoc, catalog),
          after: describeStateActionSummary(nextState, nextDoc, catalog),
        });
      }
      continue;
    }

    if (
      prevState.kind === "outcomeChain" &&
      nextState.kind === "outcomeChain"
    ) {
      diffOutcomeChainState({
        stateId,
        stateLabel,
        prevState,
        nextState,
        prevDoc,
        nextDoc,
        deps: getOutcomeChainExplainDeps(),
        catalog,
        changes,
      });
      continue;
    }

    // Rule-bearing states: branch, decisionTable, step
    if (
      prevState.kind === "decisionTable" &&
      nextState.kind === "decisionTable"
    ) {
      if (
        prevState.hitPolicy !== nextState.hitPolicy ||
        canonicalizeJson(prevState.inputs) !==
          canonicalizeJson(nextState.inputs)
      ) {
        changes.push({
          kind: "state_changed",
          stateId,
          summary: `Decision table "${stateLabel}" hit policy or columns updated`,
          before: `${prevState.hitPolicy} (${prevState.inputs.join(", ")})`,
          after: `${nextState.hitPolicy} (${nextState.inputs.join(", ")})`,
        });
      }
      if (
        (prevState.collectMode ?? "overwrite") !==
        (nextState.collectMode ?? "overwrite")
      ) {
        changes.push({
          kind: "state_changed",
          stateId,
          summary: `Decision table "${stateLabel}" collect mode updated`,
          before: prevState.collectMode ?? "overwrite",
          after: nextState.collectMode ?? "overwrite",
        });
      }
    }

    const prevDefaultAction = canonicalizeJson({
      defaultTarget:
        "defaultTarget" in prevState ? (prevState.defaultTarget ?? null) : null,
      defaultOutput:
        "defaultOutput" in prevState ? (prevState.defaultOutput ?? null) : null,
      defaultOutputExpressions:
        "defaultOutputExpressions" in prevState
          ? (prevState.defaultOutputExpressions ?? null)
          : null,
      defaultEffects:
        "defaultEffects" in prevState
          ? (prevState.defaultEffects ?? null)
          : null,
    });
    const nextDefaultAction = canonicalizeJson({
      defaultTarget:
        "defaultTarget" in nextState ? (nextState.defaultTarget ?? null) : null,
      defaultOutput:
        "defaultOutput" in nextState ? (nextState.defaultOutput ?? null) : null,
      defaultOutputExpressions:
        "defaultOutputExpressions" in nextState
          ? (nextState.defaultOutputExpressions ?? null)
          : null,
      defaultEffects:
        "defaultEffects" in nextState
          ? (nextState.defaultEffects ?? null)
          : null,
    });
    if (prevDefaultAction !== nextDefaultAction) {
      changes.push({
        kind: "state_changed",
        stateId,
        summary: `Default fallback in "${stateLabel}" updated`,
        before: describeStateActionSummary(prevState, prevDoc, catalog),
        after: describeStateActionSummary(nextState, nextDoc, catalog),
      });
    }

    const prevRules = normalizeStateRules(prevState, prevDoc, catalog);
    const nextRules = normalizeStateRules(nextState, nextDoc, catalog);
    const prevById = new Map(prevRules.map((r, idx) => [r.id, { r, idx }]));
    const nextById = new Map(nextRules.map((r, idx) => [r.id, { r, idx }]));

    for (const pr of prevRules) {
      if (!nextById.has(pr.id)) {
        changes.push({
          kind: "rule_removed",
          stateId,
          ruleId: pr.id,
          summary: `Removed rule "${pr.label ?? pr.id}" from "${stateLabel}"`,
          before: `When ${pr.whenText} -> ${pr.thenText}`,
        });
      }
    }

    for (const nr of nextRules) {
      if (!prevById.has(nr.id)) {
        changes.push({
          kind: "rule_added",
          stateId,
          ruleId: nr.id,
          summary: `Added rule "${nr.label ?? nr.id}" in "${stateLabel}"`,
          after: `When ${nr.whenText} -> ${nr.thenText}`,
        });
      }
    }

    const sharedPrevOrder = prevRules
      .filter((r) => nextById.has(r.id))
      .map((r) => r.id);
    const sharedNextOrder = nextRules
      .filter((r) => prevById.has(r.id))
      .map((r) => r.id);
    const prevSharedRank = new Map(sharedPrevOrder.map((id, i) => [id, i]));

    for (const [nextRank, ruleId] of sharedNextOrder.entries()) {
      const prevRank = prevSharedRank.get(ruleId);
      const prevEntry = prevById.get(ruleId);
      const nextEntry = nextById.get(ruleId);
      if (!prevEntry || !nextEntry) continue;

      const orderChanged = prevRank !== undefined && prevRank !== nextRank;
      const priorityChanged = prevEntry.r.priority !== nextEntry.r.priority;

      if (orderChanged || priorityChanged) {
        const ruleName = nextEntry.r.label ?? ruleId;
        changes.push({
          kind: "rule_reordered",
          stateId,
          ruleId,
          summary: `Reordered rule "${ruleName}" in "${stateLabel}"`,
          before: `Position #${prevEntry.idx + 1}${prevEntry.r.priority !== undefined ? ` (priority ${prevEntry.r.priority})` : ""}`,
          after: `Position #${nextEntry.idx + 1}${nextEntry.r.priority !== undefined ? ` (priority ${nextEntry.r.priority})` : ""}`,
        });
      }

      if (prevEntry.r.whenCanonical !== nextEntry.r.whenCanonical) {
        changes.push({
          kind: "rule_when_changed",
          stateId,
          ruleId,
          summary: `Updated condition for rule "${nextEntry.r.label ?? ruleId}" in "${stateLabel}"`,
          before: prevEntry.r.whenText,
          after: nextEntry.r.whenText,
        });
      }

      if (prevEntry.r.thenCanonical !== nextEntry.r.thenCanonical) {
        changes.push({
          kind: "rule_then_changed",
          stateId,
          ruleId,
          summary: `Updated outcome for rule "${nextEntry.r.label ?? ruleId}" in "${stateLabel}"`,
          before: prevEntry.r.thenText,
          after: nextEntry.r.thenText,
        });
      }

      if (prevEntry.r.metaCanonical !== nextEntry.r.metaCanonical) {
        changes.push({
          kind: "metadata",
          stateId,
          ruleId,
          summary: `Updated label or metadata for rule "${nextEntry.r.label ?? ruleId}" in "${stateLabel}"`,
          before: prevEntry.r.label ?? ruleId,
          after: nextEntry.r.label ?? ruleId,
        });
      }
    }
  }

  return changes;
}
