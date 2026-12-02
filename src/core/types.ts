/**
 * Canonical Intermediate Representation (IR) for declarative-logic-flow.
 * Pure TypeScript contracts — zero DOM, Node, React, Zod, or DB imports.
 */

import type {
  LogicCause,
  LogicRunMetadata,
  SpanContext,
} from "./observability";

export const LOGIC_SCHEMA_VERSION = 1 as const;
export const MAX_CONDITION_DEPTH = 8 as const;
export const MAX_FLOW_STEPS = 64 as const;
export const MAX_SUBFLOW_DEPTH = 5 as const;

/** Sentinel value representing missing/unset values in `in` / `notIn` chip lists. */
export const NOT_SET_SENTINEL = "__not_set__" as const;

export type MissingPolicy = "failClosed" | "includeMissing";
export type DateOffsetUnit = "hours" | "days" | "calendarDays";
export type DateOffsetMode = "window" | "elapsed";
export type HitPolicy = "FIRST" | "UNIQUE" | "COLLECT" | "PRIORITY";

export type ScalarPrimitive = string | number | boolean | null;

// ============================================================================
// Predicate & Condition AST
// ============================================================================

export type ConditionPredicate =
  | { op: "any"; fact?: string }
  | { op: "isSet"; fact: string }
  | { op: "isNotSet"; fact: string }
  | { op: "truthy" | "falsy" | "isValid"; fact: string }
  | {
      op: "eq" | "neq";
      fact: string;
      value: ScalarPrimitive;
      missingPolicy?: MissingPolicy;
    }
  | {
      op: "in" | "notIn";
      fact: string;
      value: readonly ScalarPrimitive[];
      missingPolicy?: MissingPolicy;
    }
  | { op: "gt" | "gte" | "lt" | "lte"; fact: string; value: number }
  | {
      op: "between";
      fact: string;
      min: number;
      max: number;
      minInclusive?: boolean;
      maxInclusive?: boolean;
    }
  | {
      op: "contains" | "notContains" | "startsWith" | "endsWith" | "regex";
      fact: string;
      value: string;
      ignoreCase?: boolean;
    }
  | {
      op: "containsAny" | "containsAll";
      fact: string;
      value: readonly ScalarPrimitive[];
    }
  | { op: "isEmpty" | "isNotEmpty"; fact: string }
  | {
      /**
       * Signed offset relative to a date fact (`clock.now - factValue`).
       * - Positive `[+3, +5]` = 3 to 5 days AFTER anchor date.
       * - Negative `[-5, -3]` = 3 to 5 days BEFORE anchor date (countdown).
       * - Zero `[0, 0]` (`calendarDays`) = same calendar day as anchor date.
       * - Open elapsed `[7, null]` = 7+ units AFTER anchor date.
       */
      op: "relativeOffset";
      fact: string;
      min: number | null;
      max: number | null;
      unit: DateOffsetUnit;
      mode?: DateOffsetMode;
      timezone?: string;
    }
  | {
      /** Match an explicit YYYY-MM-DD calendar date in `timezone` (defaults target to `clock.nowIso`). */
      op: "onCalendarDate" | "beforeDate" | "afterDate";
      fact?: string;
      date: string;
      timezone?: string;
    }
  | {
      /** Inclusive calendar-date range [minDate, maxDate] in YYYY-MM-DD. */
      op: "dateBetween";
      fact?: string;
      minDate: string;
      maxDate: string;
      timezone?: string;
    };

export type ConditionNode =
  | ConditionPredicate
  | { op: "all"; conditions: readonly ConditionNode[] }
  | { op: "anyGroup"; conditions: readonly ConditionNode[] }
  | { op: "not"; condition: ConditionNode };

// ============================================================================
// Pure Derived Computation Expressions
// ============================================================================

export type DerivedExpr =
  | {
      kind: "dateAdd";
      fact: string;
      days: DerivedExpr;
      timezone?: string;
      endOfDay?: boolean;
      direction?: 1 | -1;
    }
  | {
      kind: "nextWeekday";
      fact: string;
      weekday: number;
      occurrence?: number;
      inclusive?: boolean;
      timezone?: string;
      endOfDay?: boolean;
    }
  | {
      kind: "dateBoundary";
      fact: string;
      unit: "week" | "month";
      boundary: "start" | "end";
      timezone?: string;
      weekStartsOn?: number;
    }
  | { kind: "fact"; fact: string }
  | { kind: "const"; value: ScalarPrimitive }
  | { kind: "sum"; inputs: readonly DerivedExpr[] }
  | {
      kind: "weightedSum";
      terms: readonly { fact: string; weight: number; defaultValue?: number }[];
    }
  | { kind: "clamp"; expr: DerivedExpr; min: number; max: number }
  | {
      kind: "coalesce";
      inputs: readonly DerivedExpr[];
      mode?: "missing" | "nullish" | "falsy";
    }
  | {
      kind: "mapValue";
      fact: string;
      mapping: Readonly<Record<string, ScalarPrimitive>>;
      fallback?: ScalarPrimitive;
    }
  | {
      kind: "dateDiff";
      fact: string;
      unit: DateOffsetUnit;
      timezone?: string;
    };

// ============================================================================
// Declarative Effects & Flow Nodes
// ============================================================================

export interface DeclarativeEffect {
  type: string;
  key?: string;
  value?: unknown;
  payload?: Readonly<Record<string, unknown>>;
  /** Assigned at runtime before dispatch. */
  idempotencyKey?: string;
}

export interface LogicChangelogEntry {
  version?: number | string;
  date?: string;
  author?: string;
  summary: string;
}

export interface LogicDocumentMeta {
  owner?: string;
  approvedBy?: string;
  approvedAt?: string;
  /** Logic hash recorded when approval was granted. */
  approvedLogicHash?: string;
  approvedTimezone?: string | null;
  approvedCatalogVersion?: string;
  /** Current service revision, when supplied by the host. */
  sourceRevision?: string;
  changelog?: string | readonly LogicChangelogEntry[];
  source?: string;
  hidden?: boolean;
  tags?: readonly string[];
  [key: string]: unknown;
}

export interface LogicNodeMeta {
  source?: string;
  description?: string;
  [key: string]: unknown;
}

export interface FlowOutputDef {
  label?: string;
  description?: string;
  valueType?:
    | "enum"
    | "string"
    | "number"
    | "boolean"
    | "date"
    | "string[]"
    | "object";
  allowedValues?: readonly {
    value: ScalarPrimitive;
    label: string;
    deprecated?: boolean;
  }[];
}

export interface BranchRule<
  Output extends Readonly<Record<string, unknown>> = Readonly<
    Record<string, unknown>
  >,
> {
  id: string;
  label?: string;
  enabled?: boolean;
  when: ConditionNode;
  target: string;
  output?: Output;
  outputExpressions?: Readonly<Record<string, DerivedExpr>>;
  effects?: readonly DeclarativeEffect[];
  meta?: LogicNodeMeta;
}

export interface DecisionTableRow {
  id: string;
  label?: string;
  enabled?: boolean;
  priority?: number;
  /** Keyed by input factId (same order/keys as `inputs`). Omitted cell = wildcard `any`. */
  cells: Readonly<Record<string, ConditionPredicate>>;
  target?: string;
  output?: Readonly<Record<string, unknown>>;
  outputExpressions?: Readonly<Record<string, DerivedExpr>>;
  effects?: readonly DeclarativeEffect[];
  meta?: LogicNodeMeta;
}

export interface StepTransition {
  id: string;
  label?: string;
  event: string;
  when?: ConditionNode;
  target: string;
  output?: Readonly<Record<string, unknown>>;
  outputExpressions?: Readonly<Record<string, DerivedExpr>>;
  effects?: readonly DeclarativeEffect[];
  meta?: LogicNodeMeta;
}

export interface SubflowRef {
  flowId: string;
  version?: string;
  pinnedLogicHash?: string;
}

export interface BranchStateNode {
  kind: "branch";
  label?: string;
  description?: string;
  meta?: LogicNodeMeta;
  rules: readonly BranchRule[];
  defaultTarget: string;
  defaultOutput?: Readonly<Record<string, unknown>>;
  defaultOutputExpressions?: Readonly<Record<string, DerivedExpr>>;
  defaultEffects?: readonly DeclarativeEffect[];
}

export interface DecisionTableStateNode {
  kind: "decisionTable";
  label?: string;
  description?: string;
  meta?: LogicNodeMeta;
  hitPolicy: HitPolicy;
  inputs: readonly string[];
  rows: readonly DecisionTableRow[];
  defaultTarget?: string;
  defaultOutput?: Readonly<Record<string, unknown>>;
  defaultOutputExpressions?: Readonly<Record<string, DerivedExpr>>;
  defaultEffects?: readonly DeclarativeEffect[];
}

export interface ComputeStateNode {
  kind: "compute";
  label?: string;
  description?: string;
  meta?: LogicNodeMeta;
  assignments: readonly { id: string; key: string; expr: DerivedExpr }[];
  next: string;
}

export interface StepStateNode {
  kind: "step";
  label?: string;
  description?: string;
  meta?: LogicNodeMeta;
  screen?: string;
  transitions: readonly StepTransition[];
  defaultOutput?: Readonly<Record<string, unknown>>;
  defaultOutputExpressions?: Readonly<Record<string, DerivedExpr>>;
  defaultEffects?: readonly DeclarativeEffect[];
}

export interface SubflowStateNode {
  kind: "subflow";
  label?: string;
  description?: string;
  meta?: LogicNodeMeta;
  flowRef: SubflowRef;
  /** Map child input factId -> parent factId or literal value. */
  inputMap?: Readonly<Record<string, string>>;
  /**
   * When `true`, child receives ONLY facts explicitly mapped via `inputMap`
   * (skipping implicit pass-through of parent `db`, `req`, and `derived`).
   * Defaults to `false` (implicit pass-through).
   */
  isolateInputs?: boolean;
  /** Map child exitPort -> parent state id. */
  outputRoutes: Readonly<Record<string, string>>;
  defaultTarget?: string;
  /** Optional playground/test stub overriding child invocation when enabled. */
  stub?: {
    enabled: boolean;
    exitPort: string;
    outcome?: Readonly<Record<string, unknown>>;
  };
}

export interface TerminalStateNode {
  kind: "terminal";
  label?: string;
  description?: string;
  meta?: LogicNodeMeta;
  exitPort: string;
  output?: Readonly<Record<string, unknown>>;
  outputExpressions?: Readonly<Record<string, DerivedExpr>>;
  effects?: readonly DeclarativeEffect[];
}

export type LogicStateNode =
  | BranchStateNode
  | DecisionTableStateNode
  | ComputeStateNode
  | StepStateNode
  | SubflowStateNode
  | TerminalStateNode;

export interface LogicGraph {
  initialState: string;
  variables: {
    db: readonly string[];
    req: readonly string[];
    derived?: readonly string[];
  };
  states: Readonly<Record<string, LogicStateNode>>;
}

export interface FlowInterfaceSpec {
  inputs: readonly string[];
  exitPorts: Readonly<
    Record<
      string,
      {
        description?: string;
        outputKeys?: readonly string[];
      }
    >
  >;
  outputDefs?: Readonly<Record<string, FlowOutputDef>>;
}

export interface LogicUiPosition {
  x: number;
  y: number;
}

export interface LogicUiLayout {
  viewport?: { x: number; y: number; zoom: number };
  positions: Readonly<Record<string, LogicUiPosition>>;
  collapsedGroups?: readonly string[];
  notes?: Readonly<Record<string, string>>;
}

export interface ClockInput {
  /** ISO-8601 instant used for all date evaluations (e.g., `"2026-11-25T13:30:00.000Z"`). */
  nowIso: string;
  /** IANA timezone for calendar-day & offset calculations (e.g., `"Asia/Kolkata"`). */
  timezone?: string;
}

export interface ConformanceVector {
  id: string;
  description?: string;
  snapshot: {
    db: Readonly<Record<string, unknown>>;
    req: Readonly<Record<string, unknown>>;
  };
  clock: ClockInput;
  currentState?: string;
  event?: string;
  expected: {
    status: "completed" | "waiting_for_event";
    finalState: string;
    exitPort: string | null;
    outcome: Readonly<Record<string, unknown>>;
    matchedNodeIds?: readonly string[];
    matchedRuleIds?: readonly string[];
  };
}

export interface LogicContractBundle {
  logicHash: string;
  conformanceVectors: readonly ConformanceVector[];
}

export interface LogicDocument {
  schemaVersion: typeof LOGIC_SCHEMA_VERSION;
  id: string;
  name: string;
  description?: string;
  version?: number;
  factCatalogVersion: string;
  timezone?: string;
  meta?: LogicDocumentMeta;
  interface: FlowInterfaceSpec;
  logic: LogicGraph;
  ui: LogicUiLayout;
  contract: LogicContractBundle;
}

// ============================================================================
// Runtime Evaluation & Canonical Execution Trace
// ============================================================================

export interface LeafTrace {
  fact: string;
  op: string;
  expected?: unknown;
  actual: unknown;
  passed: boolean;
  /** Optional diagnostic detail (e.g. computed day offset `-4` for `relativeOffset`). */
  detail?: string;
}

export interface RowTrace {
  rowId: string;
  label?: string;
  enabled: boolean;
  matched: boolean;
  selected: boolean;
  cellTraces: readonly LeafTrace[];
}

export interface RuleTrace {
  ruleId: string;
  label?: string;
  enabled: boolean;
  matched: boolean;
  selected: boolean;
  /** The rule was bypassed because an earlier rule matched. */
  skipped?: true;
  leafTraces: readonly LeafTrace[];
}

export interface StateTraceStep {
  stateId: string;
  kind: LogicStateNode["kind"];
  matchedRuleId?: string;
  matchedRowIds?: readonly string[];
  rowTraces?: readonly RowTrace[];
  ruleTraces?: readonly RuleTrace[];
  leafTraces?: readonly LeafTrace[];
  nextState?: string;
  subflowTrace?: ExecutionTrace;
  usedStub?: boolean;
}

export interface ExecutionTrace {
  schemaVersion: typeof LOGIC_SCHEMA_VERSION;
  flowId: string;
  logicHash: string;
  clock: { nowIso: string; timezone: string };
  visitedStates: readonly string[];
  steps: readonly StateTraceStep[];
}

export interface EvaluationInput {
  snapshot: {
    db: Readonly<Record<string, unknown>>;
    req: Readonly<Record<string, unknown>>;
  };
  clock: ClockInput;
  currentState?: string;
  event?: string;
  /** Optional pre-resolved child flows keyed by `${flowId}` or `${flowId}@${version}`. */
  subflows?: Readonly<Record<string, LogicDocument>>;
  /** When true, honors `SubflowStateNode.stub` if enabled. */
  allowStubs?: boolean;
  /** Optional operation span. Pure evaluation is unchanged when omitted. */
  span?: SpanContext;
}

export interface EvaluationResult {
  status: "completed" | "waiting_for_event" | "error";
  finalState: string;
  exitPort: string | null;
  outcome: Record<string, unknown>;
  effects: DeclarativeEffect[];
  derivedValues: Record<string, unknown>;
  trace: ExecutionTrace;
  cause?: LogicCause;
  observability?: LogicRunMetadata;
  /** @deprecated Use cause for release-aware execution failures. */
  error?: string;
}

// ============================================================================
// Static Analysis & Validation Findings
// ============================================================================

export type DiagnosticSeverity = "error" | "warn" | "info";

export interface StaticDiagnostic {
  severity: DiagnosticSeverity;
  code: string;
  message: string;
  stateId?: string;
  ruleId?: string;
  rowId?: string;
  factId?: string;
  /** Optional suggested rule cells to fill an uncovered gap in 1 click. */
  gapSuggestion?: Readonly<Record<string, ConditionPredicate>>;
}
