import { canonicalizeJson } from "./canonical";
import { type FactCatalog, type FactDef, isSensitiveFact } from "./catalog";
import { extractFactManifest } from "./manifest";
import type {
  ConditionNode,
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
