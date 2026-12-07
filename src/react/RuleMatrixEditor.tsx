import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  ExternalLink,
  GitCompare,
  GripVertical,
  Layers,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
} from "lucide-react";
import * as React from "react";
import type { CoverageReport } from "../contract";
import {
  type BranchRule,
  type BranchStateNode,
  type ComputeStateNode,
  type ConditionPredicate,
  type DateOffsetUnit,
  type DecisionTableRow,
  type DecisionTableStateNode,
  type DerivedExpr,
  type EvaluationResult,
  type ExecutionTrace,
  type FactCatalog,
  type HitPolicy,
  type LogicDocument,
  type LogicStateNode,
  type RowTrace,
  type RuleTrace,
  type ScalarPrimitive,
  type StateTraceStep,
  type StaticDiagnostic,
  type StepContractSummary,
  type SubflowStateNode,
  computeLogicHash,
  convertBranchToOutcomeChain,
  describeConditionNode,
  describeDerivedExpr,
  describeRuleAssignments,
  diffLogicDocuments,
  factNamespaceOf,
  formatFactLabel,
  formatOrdinal,
  humanizeIdentifier,
  pinSubflowReference,
  resolveSubflowDocument,
  summarizeFlowContract,
} from "../core";
import { DerivedExprSchema, OutputExpressionsSchema } from "../schema";
import {
  ConditionBuilder,
  FactDescriptionHint,
  PredicateEditor,
} from "./ConditionBuilder";
import { DecisionTreeLens } from "./DecisionTreeLens";
import { LifecycleMatrixLens } from "./LifecycleMatrixLens";
import { LogicDocumentDiff } from "./LogicDocumentDiff";
import {
  OutcomeChainEditor,
  type OutcomeChainEditorProps,
} from "./OutcomeChainEditor";
import { PivotGrid2DLens } from "./PivotGrid2DLens";
import { ScorecardLens } from "./ScorecardLens";
import { SourceAnchor } from "./SourceAnchor";
import { WaterfallAndFunnelLens } from "./WaterfallAndFunnelLens";
import { reconcileCoverageReachability } from "./bulkSuiteWorker";
import { formatOutputLabel, formatStateLabel } from "./displayLabels";
import {
  addBranchRule,
  addDecisionTableColumn,
  addDecisionTableRow,
  addStepTransition,
  applyGapSuggestion,
  formatDeadlineCountdown,
  formatPredicateSummary,
  generateUniqueId,
  getRealTodayClock,
  isForbiddenObjectKey,
  lookupRowCoverage,
  moveDecisionTableRow,
  pluralize,
  removeBranchRule,
  removeDecisionTableColumn,
  removeDecisionTableRow,
  removeState,
  removeStepTransition,
  reorderDecisionTableColumn,
  setInitialState,
  stripForbiddenKeys,
  updateBranchRule,
  updateDecisionTableCell,
  updateDecisionTableHitPolicy,
  updateDecisionTableRow,
  updateState,
  updateStepTransition,
} from "./studioState";
import {
  type UnifiedStepRow,
  extractUnifiedStepRows,
  formatFactDisplayValue,
} from "./tracePresentation";
import type { LogicStudioProps } from "./types";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "./ui/accordion";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "./ui/card";
import { cn } from "./ui/cn";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { SELECT_CLASS, Select } from "./ui/select";
import { Switch } from "./ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import { Textarea } from "./ui/textarea";

type RuleViewMode = "plain" | "table" | "json";

interface PendingRuleDelete {
  kind: "branchRule" | "tableRow" | "stepTransition";
  stateId: string;
  itemId: string;
  label: string;
}

function getMetaSource(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const meta = (node as { meta?: { source?: unknown } }).meta;
  if (!meta || typeof meta.source !== "string") return undefined;
  const trimmed = meta.source.trim();
  return trimmed ? trimmed : undefined;
}

function RawRuleJsonToggle({
  ruleKey,
  label,
  payload,
  openKeys,
  onToggle,
}: {
  ruleKey: string;
  label: string;
  payload: unknown;
  openKeys: ReadonlySet<string>;
  onToggle: (key: string) => void;
}): React.JSX.Element {
  const isOpen = openKeys.has(ruleKey);
  return (
    <div className="space-y-1.5">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-6 px-2 text-[11px]"
        aria-pressed={isOpen}
        aria-label={`Raw JSON for ${label}`}
        title="Toggle exact { when, output, outputExpressions } JSON"
        onClick={() => onToggle(ruleKey)}
      >
        Raw JSON
      </Button>
      {isOpen && (
        <pre className="max-h-60 overflow-auto rounded-md border border-border bg-muted/30 p-2 font-mono text-[11px]">
          {JSON.stringify(payload, null, 2)}
        </pre>
      )}
    </div>
  );
}

// ============================================================================
// Pure Formatting, Schema & Formula Helpers
// ============================================================================

function formatStateKindLabel(
  kind: LogicStateNode["kind"],
  advancedMode: boolean,
): string {
  if (advancedMode) return kind;
  switch (kind) {
    case "branch":
      return "Rules";
    case "decisionTable":
      return "Decision matrix";
    case "compute":
      return "Calculations";
    case "step":
      return "Interactive step";
    case "subflow":
      return "Calculation step";
    case "outcomeChain":
      return "Outcome & Promotion Rules";
    case "terminal":
      return "Final outcome";
  }
}

function getStateDisplayLabel(
  doc: LogicDocument,
  stateId: string,
  advancedMode: boolean,
): string {
  return formatStateLabel(stateId, doc, advancedMode);
}

function isDiagnosticOutputKey(
  key: string,
  allKeys: readonly string[],
  catalog: FactCatalog,
): boolean {
  if (catalog.facts[key]?.audience === "diagnostic") return true;
  if (key.startsWith("appliedRule.")) return true;
  if (key === "rule" && allKeys.length > 1) return true;
  return false;
}

function collectComputeExpressionMap(
  doc: LogicDocument,
): Record<string, DerivedExpr> {
  const map: Record<string, DerivedExpr> = {};
  for (const state of Object.values(doc.logic.states)) {
    if (state.kind !== "compute") continue;
    for (const assign of state.assignments) {
      const normalized = assign.key.startsWith("derived.")
        ? assign.key
        : `derived.${assign.key}`;
      map[assign.key] = assign.expr;
      map[normalized] = assign.expr;
    }
  }
  return map;
}

function describeNumericExprPlain(
  expr: DerivedExpr,
  catalog: FactCatalog,
  computeMap: Readonly<Record<string, DerivedExpr>>,
  depth = 0,
): string {
  if (depth > 4) return "calculated value";
  switch (expr.kind) {
    case "const":
      return String(expr.value ?? 0);
    case "fact": {
      const nested = computeMap[expr.fact];
      if (nested && expr.fact.startsWith("derived.")) {
        return describeNumericExprPlain(nested, catalog, computeMap, depth + 1);
      }
      return formatFactLabel(expr.fact, catalog);
    }
    case "coalesce": {
      const first = expr.inputs[0];
      if (first && expr.inputs.length <= 2) {
        const parts = expr.inputs.map((item) =>
          describeNumericExprPlain(item, catalog, computeMap, depth + 1),
        );
        return parts.join(" or ");
      }
      return expr.inputs
        .map((item) =>
          describeNumericExprPlain(item, catalog, computeMap, depth + 1),
        )
        .join(" or ");
    }
    case "sum":
      return expr.inputs
        .map((item) =>
          describeNumericExprPlain(item, catalog, computeMap, depth + 1),
        )
        .join(" + ");
    case "clamp":
      return `${describeNumericExprPlain(expr.expr, catalog, computeMap, depth + 1)} (${expr.min}..${expr.max})`;
    default:
      return "calculated value";
  }
}

function describeDerivedExprPlain(
  expr: DerivedExpr,
  catalog: FactCatalog,
  computeMap: Readonly<Record<string, DerivedExpr>>,
  depth = 0,
  options?: {
    style?: "technical" | "plain";
    outputDefs?: LogicDocument["interface"]["outputDefs"];
  },
): string {
  if (depth > 5) return "Calculated value";
  if (expr.kind === "fact") {
    const nested =
      factNamespaceOf(expr.fact) === "derived"
        ? computeMap[expr.fact]
        : undefined;
    if (nested) {
      return describeDerivedExprPlain(
        nested,
        catalog,
        computeMap,
        depth + 1,
        options,
      );
    }
    return formatFactLabel(expr.fact, catalog);
  }
  if (expr.kind === "dateAdd") {
    const nestedAnchor =
      factNamespaceOf(expr.fact) === "derived"
        ? computeMap[expr.fact]
        : undefined;
    if (
      nestedAnchor &&
      expr.days.kind === "const" &&
      Number(expr.days.value) === 0
    ) {
      return describeDerivedExprPlain(
        nestedAnchor,
        catalog,
        computeMap,
        depth + 1,
        options,
      );
    }
    if (expr.days.kind !== "const") {
      const anchorLabel = formatFactLabel(expr.fact, catalog);
      const daysSummary = describeNumericExprPlain(
        expr.days,
        catalog,
        computeMap,
        depth + 1,
      );
      const sign = expr.direction === -1 ? "-" : "+";
      const eod = expr.endOfDay ? " (end of day)" : "";
      return `${anchorLabel} ${sign} ${daysSummary} days${eod}`;
    }
  }
  if (expr.kind === "nextWeekday") {
    const occ = expr.occurrence ?? 1;
    // Keep formatOrdinal explicitly wired for weekday occurrences
    void formatOrdinal(occ);
  }
  return describeDerivedExpr(expr, catalog, options).text;
}

interface RuleOutcomeItem {
  key: string;
  label: string;
  valueText: string;
  whyText: string | null;
  isDateExpr: boolean;
  isLegacy: boolean;
}

function describeRuleOutcome(params: {
  doc: LogicDocument;
  catalog: FactCatalog;
  staticOutput?: Readonly<Record<string, unknown>>;
  outputExpressions?: Readonly<Record<string, DerivedExpr>>;
  targetStateId?: string;
  advancedMode: boolean;
}): {
  items: RuleOutcomeItem[];
  summarySentence: string;
} {
  const {
    doc,
    catalog,
    staticOutput,
    outputExpressions,
    targetStateId,
    advancedMode,
  } = params;

  const targetNode =
    targetStateId && Object.hasOwn(doc.logic.states, targetStateId)
      ? doc.logic.states[targetStateId]
      : undefined;
  const targetTerminal =
    targetNode?.kind === "terminal" ? targetNode : undefined;

  const mergedStatic: Record<string, unknown> = {
    ...(targetTerminal?.output ?? {}),
    ...(staticOutput ?? {}),
  };
  const mergedExprs: Record<string, DerivedExpr> = {
    ...(targetTerminal?.outputExpressions ?? {}),
    ...(outputExpressions ?? {}),
  };

  const allKeys = [
    ...new Set([...Object.keys(mergedExprs), ...Object.keys(mergedStatic)]),
  ];
  const visibleKeys = allKeys.filter(
    (key) =>
      !key.startsWith("appliedRule.") &&
      (advancedMode || !isDiagnosticOutputKey(key, allKeys, catalog)),
  );

  const visibleStatic: Record<string, unknown> = {};
  const visibleExprs: Record<string, DerivedExpr> = {};
  for (const key of visibleKeys) {
    if (Object.hasOwn(mergedExprs, key) && mergedExprs[key] !== undefined) {
      visibleExprs[key] = mergedExprs[key] as DerivedExpr;
    } else if (Object.hasOwn(mergedStatic, key)) {
      visibleStatic[key] = mergedStatic[key];
    }
  }

  const computeMap = collectComputeExpressionMap(doc);
  const describeOpts = {
    style: advancedMode ? ("technical" as const) : ("plain" as const),
    outputDefs: doc.interface.outputDefs,
  };
  const assignments = describeRuleAssignments(
    { output: visibleStatic, outputExpressions: visibleExprs },
    doc,
    catalog,
    describeOpts,
  );

  const items: RuleOutcomeItem[] = assignments.map((assignment) => {
    const key = assignment.outputKey;
    const factDef = catalog.facts[key];
    const outputDef = doc.interface.outputDefs?.[key];
    const expr = visibleExprs[key];

    let whyText: string | null = null;
    if (expr) {
      whyText =
        expr.kind === "fact" ||
        (expr.kind === "dateAdd" &&
          factNamespaceOf(expr.fact) === "derived" &&
          expr.days.kind === "const" &&
          Number(expr.days.value) === 0)
          ? describeDerivedExprPlain(expr, catalog, computeMap, 0, describeOpts)
          : assignment.valueText;
    }

    const valueText = expr
      ? (whyText ?? assignment.valueText)
      : advancedMode &&
          assignment.rawCode &&
          assignment.rawCode !== assignment.valueText
        ? `${assignment.valueText} (${assignment.rawCode})`
        : assignment.valueText;

    const isDateExpr = Boolean(
      (expr &&
        (expr.kind === "dateAdd" ||
          expr.kind === "nextWeekday" ||
          expr.kind === "dateBoundary" ||
          expr.kind === "dateDiff")) ||
        factDef?.valueType === "date" ||
        outputDef?.valueType === "date",
    );

    return {
      key,
      label: assignment.outputLabel,
      valueText,
      whyText,
      isDateExpr,
      isLegacy: factDef?.audience === "legacy",
    };
  });

  if (items.length === 0) {
    const targetLabel = targetStateId
      ? getStateDisplayLabel(doc, targetStateId, advancedMode)
      : "finish";
    return {
      items: [],
      summarySentence: `Continue to ${targetLabel}`,
    };
  }

  const phrases = items.map((item) => {
    if (item.whyText) {
      return `${item.label} to ${item.whyText}`;
    }
    return `${item.label} to ${item.valueText}`;
  });

  return {
    items,
    summarySentence: `Then set ${phrases.join("; ")}`,
  };
}

function collectDeclaredOutputKeys(
  doc: LogicDocument,
  extraStatic?: Readonly<Record<string, unknown>>,
  extraExprs?: Readonly<Record<string, DerivedExpr>>,
  targetTerminal?: LogicStateNode,
): string[] {
  const keys = new Set<string>();
  for (const portSpec of Object.values(doc.interface.exitPorts)) {
    for (const k of portSpec.outputKeys ?? []) {
      if (!isForbiddenObjectKey(k)) keys.add(k);
    }
  }
  if (targetTerminal?.kind === "terminal") {
    for (const k of Object.keys(targetTerminal.output ?? {})) keys.add(k);
    for (const k of Object.keys(targetTerminal.outputExpressions ?? {}))
      keys.add(k);
  }
  for (const k of Object.keys(extraStatic ?? {})) keys.add(k);
  for (const k of Object.keys(extraExprs ?? {})) keys.add(k);
  return [...keys];
}

interface StateRuleChip {
  index: number;
  id: string;
  label: string;
  status: "matched" | "failed" | "skipped" | "disabled";
}

function extractTraceChipsForState(
  trace: ExecutionTrace | undefined,
  stateId: string,
  state: LogicStateNode,
): {
  chips: StateRuleChip[];
  matchedId: string | null;
  stepTrace?: StateTraceStep;
} {
  if (!trace) return { chips: [], matchedId: null };
  const stepTrace = trace.steps.find((s) => s.stateId === stateId);
  if (!stepTrace) return { chips: [], matchedId: null };

  const targetStep =
    state.kind === "subflow" && stepTrace.subflowTrace
      ? (stepTrace.subflowTrace.steps.find(
          (s) => s.kind === "branch" || s.kind === "decisionTable",
        ) ?? stepTrace.subflowTrace.steps[0])
      : stepTrace;

  if (!targetStep) return { chips: [], matchedId: null, stepTrace };

  const labelById = new Map<string, string>();
  if (state.kind === "branch") {
    for (const r of state.rules) {
      if (r.label) labelById.set(r.id, r.label);
    }
  } else if (state.kind === "decisionTable") {
    for (const r of state.rows) {
      if (r.label) labelById.set(r.id, r.label);
    }
  } else if (state.kind === "step") {
    for (const t of state.transitions) {
      if (t.label) labelById.set(t.id, t.label);
    }
  }

  const chips: StateRuleChip[] = [];
  if (targetStep.ruleTraces && targetStep.ruleTraces.length > 0) {
    targetStep.ruleTraces.forEach((rt: RuleTrace, idx) => {
      chips.push({
        index: idx + 1,
        id: rt.ruleId,
        label:
          rt.label || labelById.get(rt.ruleId) || humanizeIdentifier(rt.ruleId),
        status: !rt.enabled
          ? "disabled"
          : rt.selected
            ? "matched"
            : rt.skipped
              ? "skipped"
              : "failed",
      });
    });
  } else if (targetStep.rowTraces && targetStep.rowTraces.length > 0) {
    targetStep.rowTraces.forEach((rt: RowTrace, idx) => {
      chips.push({
        index: idx + 1,
        id: rt.rowId,
        label:
          rt.label || labelById.get(rt.rowId) || humanizeIdentifier(rt.rowId),
        status: !rt.enabled
          ? "disabled"
          : rt.selected || rt.matched
            ? "matched"
            : "failed",
      });
    });
  }

  const matchedId =
    targetStep.matchedRuleId ?? targetStep.matchedRowIds?.[0] ?? null;
  return { chips, matchedId, stepTrace };
}

function RuleChipStrip({
  chips,
  advancedMode,
}: {
  chips: readonly StateRuleChip[];
  advancedMode: boolean;
}): React.JSX.Element | null {
  if (chips.length === 0) return null;
  const matched = chips.find((c) => c.status === "matched");
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/25 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-medium text-muted-foreground">
          Evaluated rules:
        </span>
        {chips.map((chip) => {
          const symbol =
            chip.status === "matched"
              ? "✓"
              : chip.status === "failed"
                ? "✕"
                : chip.status === "skipped"
                  ? "·"
                  : "–";
          return (
            <Badge
              key={`${chip.index}-${chip.id}`}
              variant={
                chip.status === "matched"
                  ? "success"
                  : chip.status === "failed"
                    ? "secondary"
                    : "outline"
              }
              title={advancedMode ? `${chip.label} (${chip.id})` : chip.label}
              className="px-1.5 py-0 font-mono text-[11px] tabular-nums"
            >
              {chip.index}
              {symbol}
            </Badge>
          );
        })}
      </div>
      {matched && (
        <span className="text-muted-foreground">
          Matched:{" "}
          <span className="font-medium text-foreground">{matched.label}</span>
          {advancedMode && (
            <span className="ml-1 font-mono text-[11px]">({matched.id})</span>
          )}
        </span>
      )}
    </div>
  );
}

function RuleViewerModeSwitch({
  mode,
  onChange,
}: {
  mode: RuleViewMode;
  onChange: (next: RuleViewMode) => void;
}): React.JSX.Element {
  return (
    <Tabs
      value={mode}
      onValueChange={(next) => {
        if (next === "plain" || next === "table" || next === "json") {
          onChange(next);
        }
      }}
    >
      <TabsList aria-label="Rule viewer mode" className="h-8">
        <TabsTrigger value="plain" className="px-2.5 py-1 text-xs">
          Plain English
        </TabsTrigger>
        <TabsTrigger value="table" className="px-2.5 py-1 text-xs">
          Compact Table
        </TabsTrigger>
        <TabsTrigger value="json" className="px-2.5 py-1 text-xs">
          Raw JSON
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );
}

// ============================================================================
// Shared Compact Sub-Controls
// ============================================================================

interface JsonRecordInputProps {
  label: string;
  value: Readonly<Record<string, unknown>> | undefined;
  onChange: (next: Record<string, unknown> | undefined) => void;
  readOnly?: boolean;
  rows?: number;
}

function JsonRecordInput({
  label,
  value,
  onChange,
  readOnly = false,
  rows = 2,
}: JsonRecordInputProps): React.JSX.Element {
  const id = React.useId();
  const serialized = React.useMemo(
    () => (value ? JSON.stringify(value, null, 2) : "{}"),
    [value],
  );
  const [draft, setDraft] = React.useState(serialized);
  const [error, setError] = React.useState<string | null>(null);
  const focusedRef = React.useRef(false);
  const lastCommittedSerializedRef = React.useRef(serialized);

  React.useEffect(() => {
    if (
      focusedRef.current &&
      serialized === lastCommittedSerializedRef.current
    ) {
      return;
    }
    lastCommittedSerializedRef.current = serialized;
    setDraft(serialized);
    setError(null);
  }, [serialized]);

  const parseAndCommit = (raw: string, formatOnValid: boolean) => {
    if (readOnly) return;
    const trimmed = raw.trim();
    if (!trimmed) {
      lastCommittedSerializedRef.current = "{}";
      setError(null);
      if (formatOnValid) setDraft("{}");
      onChange(undefined);
      return;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        setError("Must be a JSON object");
        return;
      }
      const sanitized = stripForbiddenKeys(parsed as Record<string, unknown>);
      const nextSerialized = JSON.stringify(sanitized, null, 2);
      lastCommittedSerializedRef.current = nextSerialized;
      setError(null);
      onChange(sanitized);
      if (formatOnValid) setDraft(nextSerialized);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid JSON");
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={id} className="text-[11px] text-muted-foreground">
          {label}
        </Label>
        {error && <span className="text-[10px] text-destructive">{error}</span>}
      </div>
      <Textarea
        id={id}
        rows={rows}
        value={draft}
        disabled={readOnly}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onChange={(e) => {
          setDraft(e.target.value);
          parseAndCommit(e.target.value, false);
        }}
        onBlur={(e) => {
          focusedRef.current = false;
          parseAndCommit(e.target.value, true);
        }}
        className="min-h-[44px] font-mono text-[11px]"
      />
    </div>
  );
}

function OutputExpressionsInput({
  onChange,
  ...props
}: Omit<JsonRecordInputProps, "value" | "onChange"> & {
  value: Readonly<Record<string, DerivedExpr>> | undefined;
  onChange: (value: Record<string, DerivedExpr> | undefined) => void;
}): React.JSX.Element {
  return (
    <JsonRecordInput
      {...props}
      rows={props.value ? 6 : 2}
      onChange={(value) =>
        onChange(
          value === undefined
            ? undefined
            : OutputExpressionsSchema.parse(value),
        )
      }
    />
  );
}

// ============================================================================
// Schema-Backed Output Editor (Hides Raw JSON Behind Toggle)
// ============================================================================

type FixedDayAdjustment = Extract<DerivedExpr, { kind: "dateAdd" }> & {
  days: { kind: "const"; value: number };
};

function isFixedDayAdjustment(expr: DerivedExpr): expr is FixedDayAdjustment {
  return (
    expr.kind === "dateAdd" &&
    expr.days.kind === "const" &&
    typeof expr.days.value === "number"
  );
}

function DayAdjustmentInput({
  expression,
  label,
  onCommit,
}: {
  expression: FixedDayAdjustment;
  label: string;
  onCommit: (next: FixedDayAdjustment) => void;
}) {
  const value = expression.days.value * (expression.direction ?? 1);
  const [draft, setDraft] = React.useState<{
    original: number;
    text: string;
  } | null>(null);
  const activeDraft = draft?.original === value ? draft : null;
  const cancelOnBlur = React.useRef(false);
  return (
    <Input
      type="number"
      step="any"
      aria-label={label}
      value={activeDraft?.text ?? value}
      onChange={(event) => {
        setDraft({ original: value, text: event.currentTarget.value });
      }}
      onBlur={() => {
        const text = activeDraft?.text.trim();
        const cancelled = cancelOnBlur.current;
        cancelOnBlur.current = false;
        setDraft(null);
        if (cancelled || !text) return;
        const next = Number(text);
        if (Number.isFinite(next) && next !== value) {
          onCommit({
            ...expression,
            direction: next < 0 ? -1 : 1,
            days: { kind: "const", value: Math.abs(next) },
          });
        }
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== "Escape") return;
        event.preventDefault();
        if (event.key === "Escape") {
          event.stopPropagation();
          cancelOnBlur.current = true;
        }
        event.currentTarget.blur();
      }}
      className="h-8 w-20 text-xs"
    />
  );
}

interface SchemaBackedOutputEditorProps {
  title: string;
  doc: LogicDocument;
  catalog: FactCatalog;
  declaredKeys: readonly string[];
  output: Readonly<Record<string, unknown>> | undefined;
  outputExpressions: Readonly<Record<string, DerivedExpr>> | undefined;
  advancedMode: boolean;
  readOnly: boolean;
  onChangeOutput: (next: Record<string, unknown> | undefined) => void;
  onChangeOutputExpressions: (
    next: Record<string, DerivedExpr> | undefined,
  ) => void;
}

function SchemaBackedOutputEditor({
  title,
  doc,
  catalog,
  declaredKeys,
  output,
  outputExpressions,
  advancedMode,
  readOnly,
  onChangeOutput,
  onChangeOutputExpressions,
}: SchemaBackedOutputEditorProps): React.JSX.Element {
  const computeMap = React.useMemo(
    () => collectComputeExpressionMap(doc),
    [doc],
  );
  const visibleDeclaredKeys = React.useMemo(
    () =>
      declaredKeys.filter(
        (key) => !isDiagnosticOutputKey(key, declaredKeys, catalog),
      ),
    [declaredKeys, catalog],
  );
  const technicalDeclaredKeys = advancedMode
    ? declaredKeys.filter((key) =>
        isDiagnosticOutputKey(key, declaredKeys, catalog),
      )
    : [];

  const factChoices = React.useMemo(
    () =>
      [
        ...new Set([
          ...Object.keys(catalog.facts),
          ...(doc.logic.variables.derived ?? []),
        ]),
      ].sort(),
    [catalog.facts, doc.logic.variables.derived],
  );

  const setStaticKey = (key: string, nextVal: unknown) => {
    if (readOnly || isForbiddenObjectKey(key)) return;
    const next = { ...(output ?? {}) };
    if (nextVal === undefined) {
      delete next[key];
    } else {
      next[key] = nextVal;
    }
    onChangeOutput(Object.keys(next).length > 0 ? next : undefined);
  };

  const setExprKey = (key: string, nextExpr: DerivedExpr | undefined) => {
    if (readOnly || isForbiddenObjectKey(key)) return;
    const next = { ...(outputExpressions ?? {}) };
    if (nextExpr === undefined) {
      delete next[key];
    } else {
      next[key] = nextExpr;
    }
    onChangeOutputExpressions(Object.keys(next).length > 0 ? next : undefined);
  };

  const hasDeclaredKeys =
    visibleDeclaredKeys.length > 0 || technicalDeclaredKeys.length > 0;

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/15 p-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">{title}</span>
        {!hasDeclaredKeys && !advancedMode && (
          <span className="text-[11px] text-muted-foreground">
            No outputs set
          </span>
        )}
      </div>

      {[
        { kind: "outcome", keys: visibleDeclaredKeys },
        { kind: "technical", keys: technicalDeclaredKeys },
      ].map(({ kind, keys }) => {
        if (!keys.length) return null;
        const fields = (
          <div key={kind} className="grid gap-2">
            {keys.map((key) => {
              const factDef = catalog.facts[key];
              const outputDef = doc.interface.outputDefs?.[key];
              const label = formatOutputLabel(key, doc, catalog);
              const description =
                outputDef?.description ?? factDef?.description;
              const valueType = outputDef?.valueType ?? factDef?.valueType;
              const allowedValues =
                outputDef?.allowedValues ?? factDef?.allowedValues;
              const expr = outputExpressions?.[key];
              const hasStatic = Boolean(output && Object.hasOwn(output, key));
              const staticVal = output?.[key];
              const exprPlain = expr
                ? describeDerivedExprPlain(expr, catalog, computeMap, 0, {
                    style: advancedMode ? "technical" : "plain",
                    outputDefs: doc.interface.outputDefs,
                  })
                : null;

              return (
                <div
                  key={key}
                  className="flex flex-col gap-1.5 rounded-md border border-border bg-card p-2 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div
                      className="flex min-w-0 items-center gap-1"
                      title={
                        description
                          ? `${label} — ${description}`
                          : advancedMode
                            ? `${label} (${key})`
                            : label
                      }
                    >
                      <span className="break-words font-medium text-foreground [overflow-wrap:anywhere]">
                        {label}
                      </span>
                      <FactDescriptionHint factId={key} catalog={catalog} />
                      {advancedMode && (
                        <span className="ml-1 font-mono text-[11px] text-muted-foreground">
                          {key}
                        </span>
                      )}
                    </div>
                    {exprPlain && (
                      <Badge variant="outline" className="text-[11px]">
                        {exprPlain}
                      </Badge>
                    )}
                  </div>

                  {expr ? (
                    readOnly ? (
                      <div className="text-[11px] text-muted-foreground">
                        {expr.kind === "dateAdd" ||
                        expr.kind === "nextWeekday" ||
                        expr.kind === "dateBoundary" ||
                        expr.kind === "dateDiff" ||
                        valueType === "date"
                          ? "Why this date"
                          : "How this is calculated"}
                        : {exprPlain}
                      </div>
                    ) : isFixedDayAdjustment(expr) ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <Select
                          aria-label={`${label} anchor date`}
                          value={expr.fact}
                          searchable
                          onChange={(e) =>
                            setExprKey(key, { ...expr, fact: e.target.value })
                          }
                          className={cn(SELECT_CLASS, "max-w-[220px]")}
                        >
                          {!factChoices.includes(expr.fact) && (
                            <option value={expr.fact}>
                              {formatFactLabel(expr.fact, catalog)}
                            </option>
                          )}
                          {factChoices.map((fid) => (
                            <option key={fid} value={fid}>
                              {advancedMode
                                ? `${formatFactLabel(fid, catalog)} (${fid})`
                                : formatFactLabel(fid, catalog)}
                            </option>
                          ))}
                        </Select>
                        <span className="text-muted-foreground">
                          Adjust by days
                        </span>
                        <DayAdjustmentInput
                          expression={expr}
                          label={`${label} day offset`}
                          onCommit={(next) => setExprKey(key, next)}
                        />
                      </div>
                    ) : expr.kind === "fact" ? (
                      <Select
                        aria-label={`${label} source input`}
                        value={expr.fact}
                        searchable
                        onChange={(e) =>
                          setExprKey(key, {
                            kind: "fact",
                            fact: e.target.value,
                          })
                        }
                        className={cn(SELECT_CLASS, "max-w-[240px]")}
                      >
                        {!factChoices.includes(expr.fact) && (
                          <option value={expr.fact}>
                            {formatFactLabel(expr.fact, catalog)}
                          </option>
                        )}
                        {factChoices.map((fid) => (
                          <option key={fid} value={fid}>
                            {advancedMode
                              ? `${formatFactLabel(fid, catalog)} (${fid})`
                              : formatFactLabel(fid, catalog)}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <div className="text-[11px] text-muted-foreground">
                        Formula: {exprPlain}
                      </div>
                    )
                  ) : allowedValues?.length ? (
                    <Select
                      aria-label={label}
                      value={
                        !hasStatic
                          ? "__unset__"
                          : staticVal === null
                            ? "__null__"
                            : String(
                                allowedValues.findIndex(
                                  (option) => option.value === staticVal,
                                ),
                              )
                      }
                      disabled={readOnly}
                      onChange={(e) => {
                        const raw = e.target.value;
                        if (raw === "__unset__") setStaticKey(key, undefined);
                        else if (raw === "__null__") setStaticKey(key, null);
                        else
                          setStaticKey(key, allowedValues[Number(raw)]?.value);
                      }}
                      className={SELECT_CLASS}
                    >
                      <option value="__unset__">Not overridden</option>
                      <option value="__null__">Not applicable</option>
                      {allowedValues.map((opt, index) => (
                        <option key={JSON.stringify(opt.value)} value={index}>
                          {opt.label}
                        </option>
                      ))}
                    </Select>
                  ) : valueType === "boolean" ? (
                    <Select
                      aria-label={label}
                      value={
                        !hasStatic
                          ? "__unset__"
                          : staticVal === null
                            ? "__null__"
                            : String(Boolean(staticVal))
                      }
                      disabled={readOnly}
                      onChange={(e) => {
                        const raw = e.target.value;
                        if (raw === "__unset__") setStaticKey(key, undefined);
                        else if (raw === "__null__") setStaticKey(key, null);
                        else setStaticKey(key, raw === "true");
                      }}
                      className={SELECT_CLASS}
                    >
                      <option value="__unset__">Not overridden</option>
                      <option value="true">Yes</option>
                      <option value="false">No</option>
                      <option value="__null__">Not applicable</option>
                    </Select>
                  ) : valueType === "number" ? (
                    <div className="flex items-center gap-2">
                      <Input
                        type="number"
                        aria-label={label}
                        disabled={readOnly}
                        value={typeof staticVal === "number" ? staticVal : ""}
                        placeholder={
                          hasStatic && staticVal === null ? "None" : "Not set"
                        }
                        onChange={(e) => {
                          const raw = e.target.value.trim();
                          if (!raw) setStaticKey(key, undefined);
                          else {
                            const num = Number(raw);
                            if (Number.isFinite(num)) setStaticKey(key, num);
                          }
                        }}
                        className="h-8 w-36 text-xs"
                      />
                      {!readOnly && hasStatic && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-8 px-2 text-xs"
                          onClick={() => setStaticKey(key, undefined)}
                        >
                          Clear
                        </Button>
                      )}
                    </div>
                  ) : valueType === "date" ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        type="date"
                        aria-label={label}
                        disabled={readOnly}
                        value={
                          typeof staticVal === "string"
                            ? staticVal.slice(0, 10)
                            : ""
                        }
                        onChange={(e) =>
                          setStaticKey(key, e.target.value || undefined)
                        }
                        className="h-8 w-40 text-xs"
                      />
                      {!readOnly && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-8 px-2 text-xs"
                          onClick={() =>
                            setStaticKey(
                              key,
                              staticVal === null ? undefined : null,
                            )
                          }
                        >
                          {staticVal === null ? "Unset" : "Mark N/A"}
                        </Button>
                      )}
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        aria-label={label}
                        disabled={readOnly}
                        value={
                          !hasStatic
                            ? ""
                            : staticVal === null
                              ? ""
                              : String(staticVal)
                        }
                        placeholder={
                          hasStatic && staticVal === null
                            ? "Not applicable (null)"
                            : "Not set"
                        }
                        onChange={(e) =>
                          setStaticKey(key, e.target.value || undefined)
                        }
                        className="h-8 flex-1 text-xs"
                      />
                      {!readOnly && hasStatic && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-8 px-2 text-xs"
                          onClick={() => setStaticKey(key, undefined)}
                        >
                          Clear
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        );
        return kind === "technical" ? (
          <details key={kind} className="space-y-2">
            <summary className="cursor-pointer text-xs text-muted-foreground">
              Technical details
            </summary>
            {fields}
          </details>
        ) : (
          <React.Fragment key={kind}>{fields}</React.Fragment>
        );
      })}

      {advancedMode &&
        (hasDeclaredKeys ? (
          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-1.5 text-xs text-muted-foreground [&[data-state=open]>svg]:rotate-180"
              >
                <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
                {readOnly ? "View" : "Edit"}{" "}
                {title === "Then" ? "rule outcome" : title.toLowerCase()} JSON
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-2 grid gap-2 md:grid-cols-2">
              <JsonRecordInput
                label={`${title} (JSON)`}
                value={output}
                readOnly={readOnly}
                onChange={onChangeOutput}
              />
              {(!readOnly || outputExpressions) && (
                <OutputExpressionsInput
                  label="Computed output (JSON)"
                  value={outputExpressions}
                  readOnly={readOnly}
                  onChange={onChangeOutputExpressions}
                />
              )}
            </CollapsibleContent>
          </Collapsible>
        ) : (
          <div className="grid gap-2 md:grid-cols-2">
            <JsonRecordInput
              label={`${title} (JSON)`}
              value={output}
              readOnly={readOnly}
              onChange={onChangeOutput}
            />
            {(!readOnly || outputExpressions) && (
              <OutputExpressionsInput
                label="Computed output (JSON)"
                value={outputExpressions}
                readOnly={readOnly}
                onChange={onChangeOutputExpressions}
              />
            )}
          </div>
        ))}
    </div>
  );
}

interface StateTargetSelectProps {
  id?: string;
  ariaLabel?: string;
  value: string | undefined;
  stateIds: readonly string[];
  stateLabels?: Readonly<Record<string, string>>;
  advancedMode?: boolean;
  allowEmpty?: boolean;
  readOnly?: boolean;
  onChange: (target: string | undefined) => void;
}

function StateTargetSelect({
  id,
  ariaLabel = "Target state",
  value,
  stateIds,
  stateLabels,
  advancedMode = false,
  allowEmpty = false,
  readOnly = false,
  onChange,
}: StateTargetSelectProps): React.JSX.Element {
  const hasMissing = Boolean(value) && !stateIds.includes(value ?? "");
  const formatOpt = (sid: string) => {
    const lbl = stateLabels?.[sid]?.trim();
    if (advancedMode) return lbl ? `${lbl} (${sid})` : sid;
    return lbl || humanizeIdentifier(sid);
  };
  return (
    <Select
      id={id}
      aria-label={ariaLabel}
      value={value ?? ""}
      disabled={readOnly}
      onChange={(e) => onChange(e.target.value || undefined)}
      className={SELECT_CLASS}
    >
      {allowEmpty && <option value="">(none / output-only)</option>}
      {stateIds.map((sid) => (
        <option key={sid} value={sid}>
          {formatOpt(sid)}
        </option>
      ))}
      {hasMissing && value && (
        <option value={value}>{formatOpt(value)} (missing)</option>
      )}
    </Select>
  );
}

interface StringMapEditorProps {
  title: string;
  entries: Readonly<Record<string, string>>;
  keyPlaceholder: string;
  valuePlaceholder: string;
  targetOptions?: readonly string[];
  stateLabels?: Readonly<Record<string, string>>;
  advancedMode?: boolean;
  readOnly?: boolean;
  onChange: (next: Record<string, string>) => void;
}

interface StringMapRowProps {
  title: string;
  entryKey: string;
  entryValue: string;
  entries: Readonly<Record<string, string>>;
  targetOptions?: readonly string[];
  stateLabels?: Readonly<Record<string, string>>;
  advancedMode?: boolean;
  readOnly: boolean;
  onRenameKey: (oldKey: string, newKey: string) => void;
  onChangeValue: (key: string, nextVal: string) => void;
  onRemoveKey: (key: string) => void;
}

function StringMapRow({
  title,
  entryKey,
  entryValue,
  entries,
  targetOptions,
  stateLabels,
  advancedMode = false,
  readOnly,
  onRenameKey,
  onChangeValue,
  onRemoveKey,
}: StringMapRowProps): React.JSX.Element {
  const [keyDraft, setKeyDraft] = React.useState(entryKey);
  const [keyError, setKeyError] = React.useState<string | null>(null);
  const focusedRef = React.useRef(false);

  React.useEffect(() => {
    if (!focusedRef.current) {
      setKeyDraft(entryKey);
      setKeyError(null);
    }
  }, [entryKey]);

  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Input
          aria-label={`${title} key ${entryKey}`}
          value={keyDraft}
          disabled={readOnly}
          onFocus={() => {
            focusedRef.current = true;
          }}
          onChange={(e) => {
            const nextKey = e.target.value;
            setKeyDraft(nextKey);
            const trimmed = nextKey.trim();
            if (
              isForbiddenObjectKey(nextKey) ||
              isForbiddenObjectKey(trimmed)
            ) {
              setKeyError("Reserved key name is not allowed.");
              return;
            }
            if (!trimmed) {
              setKeyError("Key cannot be empty.");
              return;
            }
            if (nextKey !== entryKey && Object.hasOwn(entries, nextKey)) {
              setKeyError("Duplicate key.");
              return;
            }
            setKeyError(null);
            if (nextKey !== entryKey) {
              onRenameKey(entryKey, nextKey);
            }
          }}
          onBlur={() => {
            focusedRef.current = false;
            if (keyError || !keyDraft.trim()) {
              setKeyDraft(entryKey);
              setKeyError(null);
            }
          }}
          className="h-7 w-40 font-mono text-xs"
        />
        <span className="text-xs text-muted-foreground">-&gt;</span>
        {targetOptions ? (
          <StateTargetSelect
            ariaLabel={`${title} target for ${entryKey}`}
            value={entryValue}
            stateIds={targetOptions}
            stateLabels={stateLabels}
            advancedMode={advancedMode}
            readOnly={readOnly}
            onChange={(nextTarget) => {
              if (!nextTarget) return;
              onChangeValue(entryKey, nextTarget);
            }}
          />
        ) : (
          <Input
            aria-label={`${title} value for ${entryKey}`}
            value={entryValue}
            disabled={readOnly}
            onChange={(e) => onChangeValue(entryKey, e.target.value)}
            className="h-7 flex-1 font-mono text-xs"
          />
        )}
        {!readOnly && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 px-1.5 text-destructive"
            onClick={() => onRemoveKey(entryKey)}
            aria-label={`Remove ${entryKey}`}
            title={`Remove ${entryKey}`}
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        )}
      </div>
      {keyError && (
        <span className="text-[10px] text-destructive">{keyError}</span>
      )}
    </div>
  );
}

function StringMapEditor({
  title,
  entries,
  keyPlaceholder,
  valuePlaceholder,
  targetOptions,
  stateLabels,
  advancedMode = false,
  readOnly = false,
  onChange,
}: StringMapEditorProps): React.JSX.Element {
  const [newKey, setNewKey] = React.useState("");
  const [newVal, setNewVal] = React.useState(targetOptions?.[0] ?? "");
  const [addError, setAddError] = React.useState<string | null>(null);
  const rowIdMapRef = React.useRef<Map<string, string>>(new Map());
  const nextRowSeqRef = React.useRef(0);
  const items = Object.entries(entries);

  for (const [k] of items) {
    if (!rowIdMapRef.current.has(k)) {
      nextRowSeqRef.current += 1;
      rowIdMapRef.current.set(k, `row_${nextRowSeqRef.current}`);
    }
  }

  React.useEffect(() => {
    const activeKeys = new Set(Object.keys(entries));
    for (const key of rowIdMapRef.current.keys()) {
      if (!activeKeys.has(key)) {
        rowIdMapRef.current.delete(key);
      }
    }
  }, [entries]);

  const handleRenameKey = (oldKey: string, newKeyName: string) => {
    if (
      readOnly ||
      isForbiddenObjectKey(newKeyName) ||
      isForbiddenObjectKey(newKeyName.trim())
    ) {
      return;
    }
    const existingRowId = rowIdMapRef.current.get(oldKey);
    if (existingRowId) {
      rowIdMapRef.current.delete(oldKey);
      rowIdMapRef.current.set(newKeyName, existingRowId);
    }
    const nextMap: Record<string, string> = {};
    for (const [ek, ev] of Object.entries(entries)) {
      if (isForbiddenObjectKey(ek)) continue;
      nextMap[ek === oldKey ? newKeyName : ek] = ev;
    }
    onChange(nextMap);
  };

  const handleChangeValue = (key: string, nextVal: string) => {
    if (readOnly || isForbiddenObjectKey(key)) return;
    onChange({ ...entries, [key]: nextVal });
  };

  const handleRemoveKey = (key: string) => {
    if (readOnly) return;
    rowIdMapRef.current.delete(key);
    const nextMap: Record<string, string> = {};
    for (const [ek, ev] of Object.entries(entries)) {
      if (ek !== key && !isForbiddenObjectKey(ek)) {
        nextMap[ek] = ev;
      }
    }
    onChange(nextMap);
  };

  const addPair = () => {
    if (readOnly) return;
    const k = newKey.trim();
    if (!k) {
      setAddError("Key cannot be empty.");
      return;
    }
    if (isForbiddenObjectKey(k)) {
      setAddError("Reserved key name is not allowed.");
      return;
    }
    if (Object.hasOwn(entries, k)) {
      setAddError(`Key "${k}" already exists.`);
      return;
    }
    setAddError(null);
    onChange({ ...entries, [k]: newVal.trim() });
    setNewKey("");
  };

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border p-2.5">
      <div className="text-xs font-semibold">{title}</div>
      {items.length === 0 ? (
        <div className="text-xs italic text-muted-foreground">
          No entries configured.
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {items.map(([k, v]) => {
            const stableRowId = rowIdMapRef.current.get(k) ?? k;
            return (
              <StringMapRow
                key={stableRowId}
                title={title}
                entryKey={k}
                entryValue={v}
                entries={entries}
                targetOptions={targetOptions}
                stateLabels={stateLabels}
                advancedMode={advancedMode}
                readOnly={readOnly}
                onRenameKey={handleRenameKey}
                onChangeValue={handleChangeValue}
                onRemoveKey={handleRemoveKey}
              />
            );
          })}
        </div>
      )}

      {!readOnly && (
        <div className="flex flex-col gap-1 pt-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Input
              aria-label={`New ${title} key`}
              value={newKey}
              placeholder={keyPlaceholder}
              onChange={(e) => {
                setNewKey(e.target.value);
                if (addError) setAddError(null);
              }}
              className="h-7 w-40 font-mono text-xs"
            />
            {targetOptions ? (
              <StateTargetSelect
                ariaLabel={`New ${title} target`}
                value={newVal}
                stateIds={targetOptions}
                stateLabels={stateLabels}
                advancedMode={advancedMode}
                onChange={(nextTarget) => setNewVal(nextTarget ?? "")}
              />
            ) : (
              <Input
                aria-label={`New ${title} value`}
                value={newVal}
                placeholder={valuePlaceholder}
                onChange={(e) => setNewVal(e.target.value)}
                className="h-7 flex-1 font-mono text-xs"
              />
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              onClick={addPair}
            >
              <Plus className="mr-1 h-3 w-3" />
              Add
            </Button>
          </div>
          {addError && (
            <span className="text-[10px] text-destructive">{addError}</span>
          )}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// Subflow Contract Helpers: SubflowInputMap & Child Version / Pin Diff Card
// ============================================================================

interface SubflowInputMapProps {
  doc: LogicDocument;
  state: SubflowStateNode;
  childDoc: LogicDocument | undefined;
  catalog: FactCatalog;
  readOnly: boolean;
  onChangeState: (patch: Partial<SubflowStateNode>) => void;
}

function checkLiteralTypeCompatibility(
  literal: string,
  expectedType: FactCatalog["facts"][string]["valueType"] | undefined,
): string | null {
  if (!expectedType) return null;
  if (expectedType === "number") {
    const parsed = Number(literal);
    if (literal.trim() === "" || !Number.isFinite(parsed)) {
      return "Expected number literal";
    }
  } else if (expectedType === "boolean") {
    if (literal !== "true" && literal !== "false") {
      return "Expected boolean literal (true/false)";
    }
  } else if (expectedType === "date") {
    if (!/^\d{4}-\d{2}-\d{2}/.test(literal.trim())) {
      return "Expected YYYY-MM-DD date literal";
    }
  }
  return null;
}

function SubflowInputMap({
  doc,
  state,
  childDoc,
  catalog,
  readOnly,
  onChangeState,
}: SubflowInputMapProps): React.JSX.Element {
  const uid = React.useId();
  const [newChildKey, setNewChildKey] = React.useState("");
  const [newSourceVal, setNewSourceVal] = React.useState("");
  const [addError, setAddError] = React.useState<string | null>(null);

  const isolateInputs = Boolean(state.isolateInputs);
  const rawInputMap = state.inputMap ?? {};

  const parentDeclaredInputs = React.useMemo(
    () =>
      new Set([
        ...doc.interface.inputs,
        ...doc.logic.variables.db,
        ...doc.logic.variables.req,
        ...(doc.logic.variables.derived ?? []),
      ]),
    [doc.interface.inputs, doc.logic.variables],
  );

  const childExpectedInputs = React.useMemo(() => {
    if (!childDoc) return Object.keys(rawInputMap);
    return [
      ...new Set([
        ...childDoc.interface.inputs,
        ...childDoc.logic.variables.db,
        ...childDoc.logic.variables.req,
      ]),
    ];
  }, [childDoc, rawInputMap]);

  const {
    inheritedInputs,
    explicitMappings,
    missingFromParent,
    redundantIdentityKeys,
  } = React.useMemo(() => {
    const inherited: string[] = [];
    const redundant: string[] = [];
    const missing: string[] = [];
    const overrides: Array<{
      childKey: string;
      sourceVal: string;
      isLiteral: boolean;
      typeMismatch: string | null;
      missingSourceWarning: boolean;
    }> = [];

    const classifyMapping = (childKey: string, sourceVal: string) => {
      const childDef = catalog.facts[childKey];
      const sourceIsFactRef =
        factNamespaceOf(sourceVal) !== null ||
        Object.hasOwn(catalog.facts, sourceVal);
      const sourceDef = sourceIsFactRef ? catalog.facts[sourceVal] : undefined;

      let typeMismatch: string | null = null;
      if (
        sourceIsFactRef &&
        childDef?.valueType &&
        sourceDef?.valueType &&
        childDef.valueType !== sourceDef.valueType
      ) {
        typeMismatch = `Type mismatch: child expects ${childDef.valueType}, parent supplies ${sourceDef.valueType}`;
      } else if (!sourceIsFactRef) {
        typeMismatch = checkLiteralTypeCompatibility(
          sourceVal,
          childDef?.valueType,
        );
      }

      const missingSourceWarning =
        sourceIsFactRef && !parentDeclaredInputs.has(sourceVal);

      overrides.push({
        childKey,
        sourceVal,
        isLiteral: !sourceIsFactRef,
        typeMismatch,
        missingSourceWarning,
      });
    };

    for (const [childKey, sourceVal] of Object.entries(rawInputMap)) {
      if (isForbiddenObjectKey(childKey)) continue;
      if (!isolateInputs && sourceVal === childKey) {
        redundant.push(childKey);
        inherited.push(childKey);
        if (!parentDeclaredInputs.has(childKey)) {
          missing.push(childKey);
        }
        continue;
      }
      classifyMapping(childKey, sourceVal);
    }

    for (const childKey of childExpectedInputs) {
      const hasExplicit = Object.hasOwn(rawInputMap, childKey);
      if (hasExplicit) continue;
      if (isolateInputs) {
        missing.push(childKey);
      } else if (parentDeclaredInputs.has(childKey)) {
        inherited.push(childKey);
      } else {
        missing.push(childKey);
      }
    }

    return {
      inheritedInputs: inherited,
      explicitMappings: overrides,
      missingFromParent: [...new Set(missing)],
      redundantIdentityKeys: redundant,
    };
  }, [
    catalog.facts,
    childExpectedInputs,
    isolateInputs,
    parentDeclaredInputs,
    rawInputMap,
  ]);

  const setInputMapKey = (key: string, value: string) => {
    if (readOnly || isForbiddenObjectKey(key)) return;
    onChangeState({
      inputMap: { ...rawInputMap, [key]: value },
    });
  };

  const removeInputMapKey = (key: string) => {
    if (readOnly) return;
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawInputMap)) {
      if (k !== key && !isForbiddenObjectKey(k)) {
        next[k] = v;
      }
    }
    onChangeState({
      inputMap: Object.keys(next).length > 0 ? next : undefined,
    });
  };

  const handleAddMapping = () => {
    if (readOnly) return;
    const k = newChildKey.trim();
    if (!k) {
      setAddError("Child input key cannot be empty.");
      return;
    }
    if (isForbiddenObjectKey(k)) {
      setAddError("Reserved key name is not allowed.");
      return;
    }
    setAddError(null);
    setInputMapKey(k, newSourceVal.trim());
    setNewChildKey("");
    setNewSourceVal("");
  };

  const simplifyRedundantMappings = () => {
    if (readOnly || redundantIdentityKeys.length === 0) return;
    const redundantSet = new Set(redundantIdentityKeys);
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawInputMap)) {
      if (!redundantSet.has(k) && !isForbiddenObjectKey(k)) {
        next[k] = v;
      }
    }
    onChangeState({
      inputMap: Object.keys(next).length > 0 ? next : undefined,
    });
  };

  return (
    <Card className="shadow-none">
      <CardHeader className="space-y-2 p-3 pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-xs font-semibold">
              Subflow Input Mapping (inputMap)
            </CardTitle>
            <CardDescription className="text-[11px]">
              {isolateInputs
                ? "Isolated mode: child receives only the explicit mappings below."
                : "Parent inputs with matching names pass through automatically unless overridden."}
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Switch
              id={`${uid}-isolate`}
              aria-label="Isolate child inputs"
              checked={isolateInputs}
              disabled={readOnly}
              onCheckedChange={(checked) =>
                onChangeState({ isolateInputs: checked ? true : undefined })
              }
            />
            <Label htmlFor={`${uid}-isolate`} className="text-xs font-medium">
              Isolate child inputs
            </Label>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-3 p-3 pt-1">
        {!isolateInputs && inheritedInputs.length > 0 && (
          <Collapsible>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/25 px-2.5 py-1.5">
              <CollapsibleTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1.5 px-1.5 text-xs font-medium [&[data-state=open]>svg]:rotate-180"
                >
                  <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
                  <span>
                    {pluralize(inheritedInputs.length, "input")} passed directly
                    from parent
                  </span>
                </Button>
              </CollapsibleTrigger>
              {!readOnly && redundantIdentityKeys.length > 0 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-[11px]"
                  onClick={simplifyRedundantMappings}
                >
                  Simplify {redundantIdentityKeys.length} identity{" "}
                  {redundantIdentityKeys.length === 1 ? "row" : "rows"}
                </Button>
              )}
            </div>
            <CollapsibleContent className="mt-2 rounded-md border border-border bg-card p-2">
              <ul className="space-y-1 text-xs">
                {inheritedInputs.map((fid) => (
                  <li
                    key={fid}
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 pb-1 last:border-b-0 last:pb-0"
                  >
                    <div className="min-w-0">
                      <span className="font-medium">
                        {formatFactLabel(fid, catalog)}
                      </span>
                      <span className="ml-1.5 font-mono text-[11px] text-muted-foreground">
                        {fid}
                      </span>
                    </div>
                    {!readOnly && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => setInputMapKey(fid, "")}
                      >
                        Override
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </CollapsibleContent>
          </Collapsible>
        )}

        {missingFromParent.length > 0 && (
          <Alert variant="warning">
            <AlertTriangle aria-hidden="true" />
            <AlertTitle className="text-xs">
              Missing from parent interface ({missingFromParent.length})
            </AlertTitle>
            <AlertDescription className="mt-1 space-y-1.5 text-xs">
              <p>
                {isolateInputs
                  ? "These child inputs are omitted while input isolation is enabled:"
                  : "Parent flow does not declare these child inputs:"}
              </p>
              <ul className="space-y-1">
                {missingFromParent.map((fid) => (
                  <li
                    key={fid}
                    className="flex flex-wrap items-center justify-between gap-2"
                  >
                    <span>
                      {formatFactLabel(fid, catalog)}{" "}
                      <span className="font-mono text-[11px] text-muted-foreground">
                        ({fid})
                      </span>
                    </span>
                    {!readOnly && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        onClick={() =>
                          setInputMapKey(
                            fid,
                            parentDeclaredInputs.has(fid) ? fid : "",
                          )
                        }
                      >
                        Map input
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-muted-foreground">
            {isolateInputs
              ? `Explicit input mappings (${explicitMappings.length})`
              : `Overrides & literals (${explicitMappings.length})`}
          </div>

          {explicitMappings.length === 0 ? (
            <p className="text-xs italic text-muted-foreground">
              {isolateInputs
                ? "No explicit mappings configured."
                : "No overrides or literal bindings configured."}
            </p>
          ) : (
            <div className="rounded-md border border-border">
              <Table className="text-xs">
                <TableHeader>
                  <TableRow>
                    <TableHead className="h-8 px-2 text-[11px]">
                      Child Input
                    </TableHead>
                    <TableHead className="h-8 px-2 text-[11px]">
                      Parent Source / Literal
                    </TableHead>
                    <TableHead className="h-8 px-2 text-[11px]">
                      Checks
                    </TableHead>
                    {!readOnly && (
                      <TableHead className="h-8 w-12 px-2 text-[11px]">
                        Remove
                      </TableHead>
                    )}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {explicitMappings.map((item) => (
                    <TableRow key={item.childKey}>
                      <TableCell className="p-2 align-top">
                        <div className="font-medium">
                          {formatFactLabel(item.childKey, catalog)}
                        </div>
                        <div className="font-mono text-[11px] text-muted-foreground">
                          {item.childKey}
                        </div>
                      </TableCell>
                      <TableCell className="p-2 align-top">
                        <Input
                          aria-label={`Source for ${item.childKey}`}
                          value={item.sourceVal}
                          disabled={readOnly}
                          onChange={(e) =>
                            setInputMapKey(item.childKey, e.target.value)
                          }
                          className="h-7 min-w-[10rem] font-mono text-xs"
                        />
                      </TableCell>
                      <TableCell className="p-2 align-top">
                        <div className="flex flex-wrap items-center gap-1">
                          <Badge
                            variant={item.isLiteral ? "secondary" : "outline"}
                            className="text-[10px]"
                          >
                            {item.isLiteral ? "Literal" : "Override"}
                          </Badge>
                          {item.typeMismatch && (
                            <Badge
                              variant="destructive"
                              className="text-[10px]"
                            >
                              {item.typeMismatch}
                            </Badge>
                          )}
                          {item.missingSourceWarning && (
                            <Badge variant="warning" className="text-[10px]">
                              Missing from parent interface
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      {!readOnly && (
                        <TableCell className="p-2 align-top">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Remove ${item.childKey} mapping`}
                            title={`Remove ${item.childKey} mapping`}
                            className="h-7 px-1.5 text-destructive"
                            onClick={() => removeInputMapKey(item.childKey)}
                          >
                            <Trash2
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                          </Button>
                        </TableCell>
                      )}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>

        {!readOnly && (
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Input
                aria-label="New child input key"
                value={newChildKey}
                placeholder="child.factId"
                onChange={(e) => {
                  setNewChildKey(e.target.value);
                  if (addError) setAddError(null);
                }}
                className="h-7 w-44 font-mono text-xs"
              />
              <span className="text-xs text-muted-foreground">-&gt;</span>
              <Input
                aria-label="Parent input or literal value"
                value={newSourceVal}
                placeholder="parent.factId or literal"
                onChange={(e) => setNewSourceVal(e.target.value)}
                className="h-7 flex-1 font-mono text-xs"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={handleAddMapping}
              >
                <Plus className="mr-1 h-3 w-3" />
                Add override
              </Button>
            </div>
            {addError && (
              <span className="text-[10px] text-destructive">{addError}</span>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

interface SubflowVersionCardProps {
  doc: LogicDocument;
  stateId: string;
  state: SubflowStateNode;
  subflows?: LogicStudioProps["subflows"];
  availableSubflows: NonNullable<LogicStudioProps["availableSubflows"]>;
  readOnly: boolean;
  onChangeDocument: (next: LogicDocument) => void;
}

function SubflowVersionCard({
  doc,
  stateId,
  state,
  subflows,
  availableSubflows,
  readOnly,
  onChangeDocument,
}: SubflowVersionCardProps): React.JSX.Element {
  const uid = React.useId();
  const [diffOpen, setDiffOpen] = React.useState(false);

  const allChildVersions = React.useMemo(() => {
    if (!subflows) return [];
    const seen = new Set<LogicDocument>();
    const out: LogicDocument[] = [];
    for (const candidate of Object.values(subflows)) {
      if (
        candidate &&
        candidate.id === state.flowRef.flowId &&
        !seen.has(candidate)
      ) {
        seen.add(candidate);
        out.push(candidate);
      }
    }
    return out;
  }, [subflows, state.flowRef.flowId]);

  const latestChildDoc = React.useMemo(
    () =>
      subflows?.[`${state.flowRef.flowId}@latest`] ??
      subflows?.[state.flowRef.flowId] ??
      [...allChildVersions].sort(
        (a, b) => (b.version ?? 0) - (a.version ?? 0),
      )[0] ??
      resolveSubflowDocument(state.flowRef, subflows),
    [subflows, state.flowRef, allChildVersions],
  );

  const pinnedChildDoc = React.useMemo(() => {
    if (!state.flowRef.pinnedLogicHash) return undefined;
    return (
      allChildVersions.find(
        (candidate) =>
          computeLogicHash(candidate.logic) === state.flowRef.pinnedLogicHash,
      ) ?? resolveSubflowDocument(state.flowRef, subflows)
    );
  }, [allChildVersions, state.flowRef, subflows]);

  const availableMeta = availableSubflows.find(
    (item) => item.id === state.flowRef.flowId,
  );
  const actualHash = latestChildDoc
    ? computeLogicHash(latestChildDoc.logic)
    : availableMeta?.logicHash;
  const pinnedHash = state.flowRef.pinnedLogicHash;
  const isPinned = Boolean(pinnedHash);
  const hasDrift = Boolean(isPinned && actualHash && pinnedHash !== actualHash);
  const versionLabel =
    state.flowRef.version ??
    (latestChildDoc?.version !== undefined
      ? String(latestChildDoc.version)
      : availableMeta?.version !== undefined
        ? String(availableMeta.version)
        : "latest");

  const diff = React.useMemo(() => {
    if (!latestChildDoc) return null;
    return diffLogicDocuments(pinnedChildDoc ?? latestChildDoc, latestChildDoc);
  }, [pinnedChildDoc, latestChildDoc]);

  const handleRepin = () => {
    if (readOnly || !latestChildDoc) return;
    onChangeDocument(pinSubflowReference(doc, stateId, latestChildDoc));
    setDiffOpen(false);
  };

  return (
    <Card className="shadow-none">
      <CardContent className="space-y-2.5 p-3 text-xs">
        {hasDrift ? (
          <Alert variant="warning">
            <AlertTriangle aria-hidden="true" />
            <AlertTitle className="text-xs">
              Child version mismatch (Pinned to v{versionLabel} · Differs from
              latest)
            </AlertTitle>
            <AlertDescription className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span>
                The current child flow logic differs from the version pinned on
                this parent step.
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <Dialog open={diffOpen} onOpenChange={setDiffOpen}>
                  <DialogTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8 gap-1.5 text-xs"
                    >
                      <GitCompare aria-hidden="true" className="h-3.5 w-3.5" />
                      Review diff · Re-pin
                    </Button>
                  </DialogTrigger>
                  <DialogContent className="max-w-2xl">
                    <DialogHeader>
                      <DialogTitle>
                        Review child version diff —{" "}
                        {latestChildDoc?.name ?? state.flowRef.flowId}
                      </DialogTitle>
                      <DialogDescription>
                        Compare the pinned version (v{versionLabel}) with the
                        current child flow before re-pinning.
                      </DialogDescription>
                    </DialogHeader>
                    <div className="max-h-[55vh] space-y-3 overflow-y-auto text-xs">
                      {!pinnedChildDoc && (
                        <Alert variant="info">
                          <AlertTitle className="text-xs">
                            Pinned snapshot not loaded
                          </AlertTitle>
                          <AlertDescription className="text-xs">
                            Only the pinned hash is present in workspace;
                            compare the hashes below or inspect the current
                            child flow before re-pinning.
                          </AlertDescription>
                        </Alert>
                      )}
                      {diff ? (
                        <LogicDocumentDiff diff={diff} />
                      ) : (
                        <p className="text-muted-foreground">
                          Child flow document is not loaded in this workspace.
                        </p>
                      )}
                      <div className="rounded-md border border-border bg-muted/25 p-2.5 font-mono text-[11px] text-muted-foreground">
                        <div>Pinned: {pinnedHash ?? "none"}</div>
                        <div>Latest: {actualHash ?? "unknown"}</div>
                      </div>
                    </div>
                    <DialogFooter>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => setDiffOpen(false)}
                      >
                        Close
                      </Button>
                      {!readOnly && latestChildDoc && (
                        <Button type="button" onClick={handleRepin}>
                          <Check className="mr-1.5 h-3.5 w-3.5" />
                          Re-pin to current child
                        </Button>
                      )}
                    </DialogFooter>
                  </DialogContent>
                </Dialog>

                {!readOnly && latestChildDoc && (
                  <Button
                    type="button"
                    size="sm"
                    className="h-8 text-xs"
                    onClick={handleRepin}
                  >
                    Re-pin to current child
                  </Button>
                )}
              </div>
            </AlertDescription>
          </Alert>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-foreground">
                Child version
              </span>
              {isPinned ? (
                <Badge
                  variant={actualHash ? "success" : "outline"}
                  className="text-[11px]"
                >
                  Pinned to v{versionLabel} ·{" "}
                  {actualHash ? "Matches latest ✓" : "Pinned"}
                </Badge>
              ) : (
                <Badge variant="outline" className="text-[11px]">
                  Follows v{versionLabel} (unpinned)
                </Badge>
              )}
            </div>
            {!isPinned && !readOnly && latestChildDoc && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs"
                onClick={handleRepin}
              >
                Pin to current child
              </Button>
            )}
          </div>
        )}

        <Collapsible>
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-1.5 text-[11px] text-muted-foreground [&[data-state=open]>svg]:rotate-180"
            >
              <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
              Hash details (sha256)
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-2 space-y-2 rounded-md border border-border bg-muted/20 p-2.5">
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${uid}-sf-hash`} className="text-[11px]">
                Pinned Logic Hash
              </Label>
              <Input
                id={`${uid}-sf-hash`}
                value={state.flowRef.pinnedLogicHash ?? ""}
                disabled={readOnly}
                placeholder="sha256:..."
                onChange={(e) =>
                  onChangeDocument(
                    updateState(doc, stateId, {
                      ...state,
                      flowRef: {
                        ...state.flowRef,
                        pinnedLogicHash: e.target.value || undefined,
                      },
                    }),
                  )
                }
                className="h-8 font-mono text-xs"
              />
            </div>
            {actualHash && (
              <div className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                Current child hash: {actualHash}
              </div>
            )}
          </CollapsibleContent>
        </Collapsible>
      </CardContent>
    </Card>
  );
}

// ============================================================================
// Simple Mode Step Preview for `subflow` State
// ============================================================================

function SimpleSubflowStepView({
  doc,
  stateId,
  state,
  catalog,
  subflows,
  evaluationResult,
  clock,
  onOpenSubflow,
}: {
  doc: LogicDocument;
  stateId: string;
  state: SubflowStateNode;
  catalog: FactCatalog;
  subflows?: LogicStudioProps["subflows"];
  evaluationResult?: EvaluationResult | null;
  clock?: { nowIso: string; timezone: string };
  onOpenSubflow?: LogicStudioProps["onOpenSubflow"];
}): React.JSX.Element {
  const childDoc = React.useMemo(
    () => resolveSubflowDocument(state.flowRef, subflows),
    [state.flowRef, subflows],
  );

  const summary = React.useMemo(
    () => summarizeFlowContract(doc, catalog, subflows),
    [doc, catalog, subflows],
  );
  const stepContract = summary.steps.find((s) => s.stateId === stateId);

  const activeClock = React.useMemo(
    () =>
      clock ??
      evaluationResult?.trace.clock ??
      getRealTodayClock(doc.timezone ?? catalog.defaultTimezone),
    [clock, evaluationResult?.trace.clock, doc.timezone, catalog],
  );

  const traceInfo = React.useMemo(
    () => extractTraceChipsForState(evaluationResult?.trace, stateId, state),
    [evaluationResult?.trace, stateId, state],
  );

  const childBranchOrTable = React.useMemo(() => {
    if (!childDoc) return null;
    for (const [cid, cstate] of Object.entries(childDoc.logic.states)) {
      if (cstate.kind === "branch" || cstate.kind === "decisionTable") {
        return { stateId: cid, state: cstate };
      }
    }
    return null;
  }, [childDoc]);

  const visibleOutputKeys = stepContract?.primaryOutputKeys ?? [];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 p-3">
        <div className="min-w-0 space-y-0.5">
          <div className="text-sm font-semibold text-foreground">
            {state.label ?? childDoc?.name ?? humanizeIdentifier(stateId)}
          </div>
          {childDoc?.description && (
            <p className="text-xs text-muted-foreground">
              {childDoc.description}
            </p>
          )}
        </div>
        {onOpenSubflow && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 gap-1.5 px-2.5 text-xs"
            onClick={() =>
              onOpenSubflow(state.flowRef.flowId, state.flowRef.version)
            }
          >
            <span>Open step rules</span>
            <ArrowUpRight aria-hidden="true" className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>

      <RuleChipStrip chips={traceInfo.chips} advancedMode={false} />

      {evaluationResult && visibleOutputKeys.length > 0 && (
        <div className="grid gap-2 rounded-md border border-border bg-card p-3 sm:grid-cols-2">
          {visibleOutputKeys.map((outKey) => {
            const val = evaluationResult.outcome[outKey];
            const countdown = formatDeadlineCountdown(val, activeClock);
            return (
              <div
                key={outKey}
                className="flex items-center justify-between gap-2 text-xs"
              >
                <span className="text-muted-foreground">
                  {formatFactLabel(outKey, catalog)}
                </span>
                <span className="font-semibold text-foreground">
                  {countdown
                    ? `${countdown.formattedDate} (${countdown.relativeLabel})`
                    : formatFactDisplayValue(
                        val,
                        outKey,
                        catalog,
                        activeClock.timezone,
                      )}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {childDoc && childBranchOrTable ? (
        <div className="space-y-2">
          <div className="text-xs font-semibold text-foreground">
            Rules in this step (
            {childBranchOrTable.state.kind === "branch"
              ? childBranchOrTable.state.rules.length
              : childBranchOrTable.state.rows.length}
            )
          </div>
          <div className="grid gap-2">
            {childBranchOrTable.state.kind === "branch"
              ? childBranchOrTable.state.rules.map((rule, idx) => {
                  const outcomeInfo = describeRuleOutcome({
                    doc: childDoc,
                    catalog,
                    staticOutput: rule.output,
                    outputExpressions: rule.outputExpressions,
                    targetStateId: rule.target,
                    advancedMode: false,
                  });
                  const ruleSource = getMetaSource(rule);
                  const isMatched = traceInfo.matchedId === rule.id;
                  return (
                    <div
                      key={rule.id}
                      className={cn(
                        "rounded-md border border-border bg-card p-2.5 text-xs",
                        rule.enabled === false && "opacity-50",
                        isMatched && "border-success/50 bg-success/10",
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground">
                            {idx + 1}. {rule.label ?? `Rule ${idx + 1}`}
                          </span>
                          {ruleSource && <SourceAnchor source={ruleSource} />}
                        </div>
                        {isMatched && (
                          <Badge variant="success" className="text-[10px]">
                            Matched
                          </Badge>
                        )}
                      </div>
                      <p className="mt-1 text-muted-foreground">
                        When{" "}
                        {describeConditionNode(rule.when, catalog, {
                          style: "plain",
                        })}
                      </p>
                      <p className="mt-0.5 font-medium text-foreground">
                        {outcomeInfo.summarySentence}
                      </p>
                    </div>
                  );
                })
              : childBranchOrTable.state.rows.map((row, idx) => {
                  const cellsSummary =
                    Object.values(row.cells)
                      .map((cell) =>
                        describeConditionNode(cell, catalog, {
                          style: "plain",
                        }),
                      )
                      .join(" and ") || "Always";
                  const outcomeInfo = describeRuleOutcome({
                    doc: childDoc,
                    catalog,
                    staticOutput: row.output,
                    outputExpressions: row.outputExpressions,
                    targetStateId: row.target,
                    advancedMode: false,
                  });
                  const rowSource = getMetaSource(row);
                  const isMatched = traceInfo.matchedId === row.id;
                  return (
                    <div
                      key={row.id}
                      className={cn(
                        "rounded-md border border-border bg-card p-2.5 text-xs",
                        row.enabled === false && "opacity-50",
                        isMatched && "border-success/50 bg-success/10",
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground">
                            {idx + 1}. {row.label ?? `Rule ${idx + 1}`}
                          </span>
                          {rowSource && <SourceAnchor source={rowSource} />}
                        </div>
                        {isMatched && (
                          <Badge variant="success" className="text-[10px]">
                            Matched
                          </Badge>
                        )}
                      </div>
                      <p className="mt-1 text-muted-foreground">
                        When {cellsSummary}
                      </p>
                      <p className="mt-0.5 font-medium text-foreground">
                        {outcomeInfo.summarySentence}
                      </p>
                    </div>
                  );
                })}
          </div>
        </div>
      ) : (
        <Alert variant="info">
          <AlertTitle className="text-xs">Step rules summary</AlertTitle>
          <AlertDescription className="text-xs">
            {stepContract
              ? `Uses ${pluralize(stepContract.inputFactIds.length, "input")}. Detailed rules for this step are not loaded in this workspace.`
              : "Detailed rules for this step are not loaded in this workspace."}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

// ============================================================================
// Composite Master Rules List (T3.4)
// ============================================================================

interface CompositeMasterRulesViewProps {
  doc: LogicDocument;
  catalog: FactCatalog;
  subflows?: LogicStudioProps["subflows"];
  evaluationResult?: EvaluationResult | null;
  clock?: { nowIso: string; timezone: string };
  advancedMode: boolean;
  onOpenSubflow?: LogicStudioProps["onOpenSubflow"];
  onSelectStep: (stateId: string) => void;
  className?: string;
}

function CompositeMasterRulesView({
  doc,
  catalog,
  subflows,
  evaluationResult,
  clock,
  advancedMode,
  onOpenSubflow,
  onSelectStep,
  className,
}: CompositeMasterRulesViewProps): React.JSX.Element {
  const summary = React.useMemo(
    () => summarizeFlowContract(doc, catalog, subflows),
    [doc, catalog, subflows],
  );
  const pipelineSteps = React.useMemo(
    () => summary.steps.filter((s) => s.kind !== "terminal"),
    [summary.steps],
  );

  const activeClock = React.useMemo(
    () =>
      clock ??
      evaluationResult?.trace.clock ??
      getRealTodayClock(doc.timezone ?? catalog.defaultTimezone),
    [clock, evaluationResult?.trace.clock, doc.timezone, catalog],
  );

  const unifiedRowsByStateId = React.useMemo(() => {
    const map = new Map<string, UnifiedStepRow>();
    if (!evaluationResult) return map;
    const rows = extractUnifiedStepRows({
      doc,
      catalog,
      subflows,
      snapshot: { db: {}, req: {} },
      evaluationResult,
      clock: activeClock,
      contractSummary: summary,
    });
    for (const row of rows) {
      map.set(row.stateId, row);
    }
    return map;
  }, [doc, catalog, subflows, evaluationResult, activeClock, summary]);

  const [openStepIds, setOpenStepIds] = React.useState<string[]>(() =>
    pipelineSteps.slice(0, 3).map((s) => s.stateId),
  );
  const [rawJsonRuleIds, setRawJsonRuleIds] = React.useState<Set<string>>(
    () => new Set(),
  );
  const toggleRawJsonRule = React.useCallback((key: string) => {
    setRawJsonRuleIds((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const expandAll = () => setOpenStepIds(pipelineSteps.map((s) => s.stateId));
  const collapseAll = () => setOpenStepIds([]);

  const renderStepRulePreview = (step: StepContractSummary) => {
    const state = doc.logic.states[step.stateId];
    if (!state) return null;
    const condOpts = {
      style: advancedMode ? ("technical" as const) : ("plain" as const),
    };

    if (state.kind === "subflow") {
      const childDoc = resolveSubflowDocument(state.flowRef, subflows);
      if (!childDoc) {
        return (
          <Alert variant="info">
            <AlertTitle className="text-xs">Step rules not loaded</AlertTitle>
            <AlertDescription className="text-xs">
              {advancedMode
                ? `Child flow "${state.flowRef.flowId}" is not loaded in workspace subflows.`
                : "Detailed rules for this calculation step are not loaded in the current workspace."}
            </AlertDescription>
          </Alert>
        );
      }

      const childStates = Object.entries(childDoc.logic.states).filter(
        ([, s]) => s.kind === "branch" || s.kind === "decisionTable",
      );

      if (childStates.length === 0) {
        return (
          <p className="text-xs text-muted-foreground">
            No branching rules in this calculation step.
          </p>
        );
      }

      const traceInfo = extractTraceChipsForState(
        evaluationResult?.trace,
        step.stateId,
        state,
      );

      return (
        <div className="space-y-2">
          <RuleChipStrip chips={traceInfo.chips} advancedMode={advancedMode} />
          {childStates.map(([cStateId, cState]) => {
            if (cState.kind === "branch") {
              return (
                <div key={cStateId} className="space-y-1.5">
                  {cState.rules.map((rule, rIdx) => {
                    const outcome = describeRuleOutcome({
                      doc: childDoc,
                      catalog,
                      staticOutput: rule.output,
                      outputExpressions: rule.outputExpressions,
                      targetStateId: rule.target,
                      advancedMode,
                    });
                    const ruleSource = getMetaSource(rule);
                    const ruleTitle =
                      rule.label ??
                      (advancedMode ? rule.id : `Rule ${rIdx + 1}`);
                    const rawKey = `${step.stateId}:${cStateId}:${rule.id}`;
                    const isMatched = traceInfo.matchedId === rule.id;
                    return (
                      <div
                        key={rule.id}
                        className={cn(
                          "rounded-md border border-border bg-card p-2.5 text-xs",
                          rule.enabled === false && "opacity-50",
                          isMatched && "border-success/50 bg-success/10",
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-[11px] text-muted-foreground">
                              {rIdx + 1}.
                            </span>
                            <span className="font-medium text-foreground">
                              {ruleTitle}
                            </span>
                            {advancedMode && rule.label && (
                              <Badge
                                variant="outline"
                                className="font-mono text-[10px]"
                              >
                                {rule.id}
                              </Badge>
                            )}
                            {ruleSource && <SourceAnchor source={ruleSource} />}
                          </div>
                          {isMatched && (
                            <Badge variant="success" className="text-[10px]">
                              Matched ✓
                            </Badge>
                          )}
                        </div>
                        <p className="mt-1 text-muted-foreground">
                          When{" "}
                          {describeConditionNode(rule.when, catalog, condOpts)}
                        </p>
                        <p className="mt-0.5 font-medium text-foreground">
                          {outcome.summarySentence}
                        </p>
                        {advancedMode && (
                          <div className="mt-2">
                            <RawRuleJsonToggle
                              ruleKey={rawKey}
                              label={ruleTitle}
                              payload={{
                                when: rule.when,
                                output: rule.output ?? {},
                                outputExpressions: rule.outputExpressions ?? {},
                              }}
                              openKeys={rawJsonRuleIds}
                              onToggle={toggleRawJsonRule}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            }

            if (cState.kind === "decisionTable") {
              return (
                <div key={cStateId} className="space-y-1.5">
                  {cState.rows.map((row, rIdx) => {
                    const condText =
                      Object.values(row.cells)
                        .map((c) => describeConditionNode(c, catalog, condOpts))
                        .join(" and ") || "Always";
                    const outcome = describeRuleOutcome({
                      doc: childDoc,
                      catalog,
                      staticOutput: row.output,
                      outputExpressions: row.outputExpressions,
                      targetStateId: row.target,
                      advancedMode,
                    });
                    const rowSource = getMetaSource(row);
                    const rowTitle =
                      row.label ?? (advancedMode ? row.id : `Rule ${rIdx + 1}`);
                    const rawKey = `${step.stateId}:${cStateId}:${row.id}`;
                    const isMatched = traceInfo.matchedId === row.id;
                    return (
                      <div
                        key={row.id}
                        className={cn(
                          "rounded-md border border-border bg-card p-2.5 text-xs",
                          row.enabled === false && "opacity-50",
                          isMatched && "border-success/50 bg-success/10",
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">
                              {rIdx + 1}. {rowTitle}
                            </span>
                            {rowSource && <SourceAnchor source={rowSource} />}
                          </div>
                          {isMatched && (
                            <Badge variant="success" className="text-[10px]">
                              Matched ✓
                            </Badge>
                          )}
                        </div>
                        <p className="mt-1 text-muted-foreground">
                          When {condText}
                        </p>
                        <p className="mt-0.5 font-medium text-foreground">
                          {outcome.summarySentence}
                        </p>
                        {advancedMode && (
                          <div className="mt-2">
                            <RawRuleJsonToggle
                              ruleKey={rawKey}
                              label={rowTitle}
                              payload={{
                                cells: row.cells,
                                output: row.output ?? {},
                                outputExpressions: row.outputExpressions ?? {},
                              }}
                              openKeys={rawJsonRuleIds}
                              onToggle={toggleRawJsonRule}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            }
            return null;
          })}
        </div>
      );
    }

    if (state.kind === "branch") {
      const traceInfo = extractTraceChipsForState(
        evaluationResult?.trace,
        step.stateId,
        state,
      );
      return (
        <div className="space-y-2">
          <RuleChipStrip chips={traceInfo.chips} advancedMode={advancedMode} />
          {state.rules.map((rule, rIdx) => {
            const outcome = describeRuleOutcome({
              doc,
              catalog,
              staticOutput: rule.output,
              outputExpressions: rule.outputExpressions,
              targetStateId: rule.target,
              advancedMode,
            });
            const ruleSource = getMetaSource(rule);
            const ruleTitle =
              rule.label ?? (advancedMode ? rule.id : `Rule ${rIdx + 1}`);
            const rawKey = `${step.stateId}:${rule.id}`;
            const isMatched = traceInfo.matchedId === rule.id;
            return (
              <div
                key={rule.id}
                className={cn(
                  "rounded-md border border-border bg-card p-2.5 text-xs",
                  rule.enabled === false && "opacity-50",
                  isMatched && "border-success/50 bg-success/10",
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium">
                      {rIdx + 1}. {ruleTitle}
                    </span>
                    {ruleSource && <SourceAnchor source={ruleSource} />}
                  </div>
                  {isMatched && (
                    <Badge variant="success" className="text-[10px]">
                      Matched ✓
                    </Badge>
                  )}
                </div>
                <p className="mt-1 text-muted-foreground">
                  When {describeConditionNode(rule.when, catalog, condOpts)}
                </p>
                <p className="mt-0.5 font-medium text-foreground">
                  {outcome.summarySentence}
                </p>
                {advancedMode && (
                  <div className="mt-2">
                    <RawRuleJsonToggle
                      ruleKey={rawKey}
                      label={ruleTitle}
                      payload={{
                        when: rule.when,
                        output: rule.output ?? {},
                        outputExpressions: rule.outputExpressions ?? {},
                      }}
                      openKeys={rawJsonRuleIds}
                      onToggle={toggleRawJsonRule}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      );
    }

    if (state.kind === "decisionTable") {
      const traceInfo = extractTraceChipsForState(
        evaluationResult?.trace,
        step.stateId,
        state,
      );
      return (
        <div className="space-y-2">
          <RuleChipStrip chips={traceInfo.chips} advancedMode={advancedMode} />
          {state.rows.map((row, rIdx) => {
            const condText =
              Object.values(row.cells)
                .map((c) => describeConditionNode(c, catalog, condOpts))
                .join(" and ") || "Always";
            const outcome = describeRuleOutcome({
              doc,
              catalog,
              staticOutput: row.output,
              outputExpressions: row.outputExpressions,
              targetStateId: row.target,
              advancedMode,
            });
            const rowSource = getMetaSource(row);
            const rowTitle =
              row.label ?? (advancedMode ? row.id : `Rule ${rIdx + 1}`);
            const rawKey = `${step.stateId}:${row.id}`;
            const isMatched = traceInfo.matchedId === row.id;
            return (
              <div
                key={row.id}
                className={cn(
                  "rounded-md border border-border bg-card p-2.5 text-xs",
                  row.enabled === false && "opacity-50",
                  isMatched && "border-success/50 bg-success/10",
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium">
                      {rIdx + 1}. {rowTitle}
                    </span>
                    {rowSource && <SourceAnchor source={rowSource} />}
                  </div>
                  {isMatched && (
                    <Badge variant="success" className="text-[10px]">
                      Matched ✓
                    </Badge>
                  )}
                </div>
                <p className="mt-1 text-muted-foreground">When {condText}</p>
                <p className="mt-0.5 font-medium text-foreground">
                  {outcome.summarySentence}
                </p>
                {advancedMode && (
                  <div className="mt-2">
                    <RawRuleJsonToggle
                      ruleKey={rawKey}
                      label={rowTitle}
                      payload={{
                        cells: row.cells,
                        output: row.output ?? {},
                        outputExpressions: row.outputExpressions ?? {},
                      }}
                      openKeys={rawJsonRuleIds}
                      onToggle={toggleRawJsonRule}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      );
    }

    if (state.kind === "compute") {
      const computeMap = collectComputeExpressionMap(doc);
      return (
        <ul className="space-y-1 text-xs">
          {state.assignments.map((a) => (
            <li
              key={a.id}
              className="rounded border border-border bg-card px-2.5 py-1.5"
            >
              <span className="font-medium">
                {formatFactLabel(a.key, catalog)}:
              </span>{" "}
              <span className="text-muted-foreground">
                {describeDerivedExprPlain(a.expr, catalog, computeMap, 0, {
                  style: advancedMode ? "technical" : "plain",
                  outputDefs: doc.interface.outputDefs,
                })}
              </span>
            </li>
          ))}
        </ul>
      );
    }

    return null;
  };

  return (
    <Card className={cn("overflow-hidden rounded-lg shadow-none", className)}>
      <CardHeader className="border-b border-border bg-muted/25 px-3 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-sm">
              All calculation steps ({pipelineSteps.length})
            </CardTitle>
            {advancedMode && summary.hasAnyPinDrift && (
              <Badge variant="warning" className="text-[11px]">
                Pin Drift detected
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={expandAll}
            >
              Expand all
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={collapseAll}
            >
              Collapse all
            </Button>
          </div>
        </div>
      </CardHeader>

      <CardContent className="p-3">
        {pipelineSteps.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No calculation steps in this flow.
          </p>
        ) : (
          <Accordion
            type="multiple"
            value={openStepIds}
            onValueChange={setOpenStepIds}
            className="grid gap-2"
          >
            {pipelineSteps.map((step, idx) => {
              const liveRow = unifiedRowsByStateId.get(step.stateId);
              return (
                <AccordionItem
                  key={step.stateId}
                  value={step.stateId}
                  className="min-w-0 rounded-md border bg-card"
                >
                  <AccordionTrigger className="flex w-full items-center justify-between gap-2 rounded-md px-3 py-2.5 text-xs hover:bg-muted/40 hover:no-underline">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <Badge
                        variant="secondary"
                        className="px-1.5 py-0 tabular-nums text-[11px]"
                      >
                        {idx + 1}
                      </Badge>
                      <span className="font-semibold text-foreground [overflow-wrap:anywhere]">
                        {step.label}
                      </span>
                      <Badge variant="outline" className="text-[10px]">
                        {pluralize(step.ruleCount, "rule")}
                      </Badge>
                      <Badge variant="outline" className="text-[10px]">
                        Uses {pluralize(step.inputFactIds.length, "input")}
                      </Badge>
                      {liveRow?.matchedRuleId && (
                        <Badge variant="success" className="text-[10px]">
                          {liveRow.matchedRuleLabel}
                          {liveRow.formattedPrimaryValue !== "—"
                            ? ` · ${liveRow.formattedPrimaryValue}`
                            : ""}
                        </Badge>
                      )}
                      {advancedMode && step.pinStatus.hasDrift && (
                        <Badge variant="warning" className="text-[10px]">
                          Pin Drift
                        </Badge>
                      )}
                    </div>
                  </AccordionTrigger>

                  <AccordionContent className="space-y-3 border-t p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <span>
                          Sets:{" "}
                          {step.primaryOutputKeys.length > 0
                            ? step.primaryOutputKeys
                                .map((k) => formatFactLabel(k, catalog))
                                .join(", ")
                            : "Routing decision"}
                        </span>
                        {advancedMode && (
                          <span className="font-mono text-[11px]">
                            ({step.stateId}
                            {step.childFlowId ? ` → ${step.childFlowId}` : ""})
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {step.kind === "subflow" &&
                          step.childFlowId &&
                          onOpenSubflow && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 gap-1 px-2.5 text-xs"
                              onClick={() =>
                                step.childFlowId &&
                                onOpenSubflow(
                                  step.childFlowId,
                                  step.pinStatus.childVersion !== undefined
                                    ? String(step.pinStatus.childVersion)
                                    : undefined,
                                )
                              }
                            >
                              <span>Open step rules</span>
                              <ArrowUpRight
                                aria-hidden="true"
                                className="h-3.5 w-3.5"
                              />
                            </Button>
                          )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2.5 text-xs"
                          onClick={() => onSelectStep(step.stateId)}
                        >
                          Step settings
                        </Button>
                      </div>
                    </div>

                    {renderStepRulePreview(step)}
                  </AccordionContent>
                </AccordionItem>
              );
            })}
          </Accordion>
        )}
      </CardContent>
    </Card>
  );
}

// ============================================================================
// Decision Table Spreadsheet & Plain English Editor
// ============================================================================

function useOpenRuleIds(
  scope: string,
  focusedRuleId: string | null | undefined,
): [string[], (ids: string[]) => void] {
  const [open, setOpen] = React.useState(() => ({
    scope,
    focusedRuleId,
    ids: focusedRuleId ? [focusedRuleId] : [],
  }));
  if (open.scope !== scope || open.focusedRuleId !== focusedRuleId) {
    const previous = open.scope === scope ? open.ids : [];
    const ids =
      focusedRuleId && !previous.includes(focusedRuleId)
        ? [...previous, focusedRuleId]
        : previous;
    setOpen({ scope, focusedRuleId, ids });
  }
  return [open.ids, (ids) => setOpen({ scope, focusedRuleId, ids })];
}

interface DecisionTableViewProps {
  doc: LogicDocument;
  stateId: string;
  table: DecisionTableStateNode;
  catalog: FactCatalog;
  stateIds: readonly string[];
  stateLabels: Readonly<Record<string, string>>;
  diagnostics: readonly StaticDiagnostic[];
  coverage: CoverageReport | null;
  evaluationResult?: EvaluationResult | null;
  clock?: { nowIso: string; timezone: string };
  advancedMode: boolean;
  readOnly: boolean;
  onChangeDocument: (next: LogicDocument) => void;
  onRequestDeleteRow?: (itemId: string, label: string) => void;
  focusedRuleId?: string | null;
  onSelectRule?: (ruleId: string) => void;
}

function DecisionTableView({
  doc,
  stateId,
  table,
  catalog,
  stateIds,
  stateLabels,
  diagnostics,
  coverage,
  evaluationResult,
  advancedMode,
  readOnly,
  onChangeDocument,
  onRequestDeleteRow,
  focusedRuleId,
  onSelectRule,
}: DecisionTableViewProps): React.JSX.Element {
  const uid = React.useId();
  const [viewMode, setViewMode] = React.useState<RuleViewMode>("table");
  const effectiveMode: RuleViewMode = advancedMode ? viewMode : "plain";
  const [openRuleIds, setOpenRuleIds] = useOpenRuleIds(
    `${doc.id}::${stateId}`,
    focusedRuleId,
  );
  const [activeCell, setActiveCell] = React.useState<{
    rowId: string;
    colKey: string;
  } | null>(null);
  const [newColumnFact, setNewColumnFact] = React.useState("");
  const [rawJsonRuleIds, setRawJsonRuleIds] = React.useState<Set<string>>(
    () => new Set(),
  );
  const toggleRawJsonRule = React.useCallback((key: string) => {
    setRawJsonRuleIds((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const reconciledCoverage = React.useMemo(
    () => (coverage ? reconcileCoverageReachability(doc, coverage) : null),
    [doc, coverage],
  );
  const staticallyUnreachableSet = React.useMemo(
    () => new Set(reconciledCoverage?.staticallyUnreachableStates ?? []),
    [reconciledCoverage],
  );
  const condOpts = {
    style: advancedMode ? ("technical" as const) : ("plain" as const),
  };

  const availableColumnFacts = React.useMemo(() => {
    const ids = new Set<string>([
      ...Object.keys(catalog.facts),
      ...(doc.logic.variables.derived ?? []),
    ]);
    return [...ids].filter((id) => !table.inputs.includes(id)).sort();
  }, [catalog.facts, doc.logic.variables.derived, table.inputs]);

  const prevStateIdRef = React.useRef(stateId);
  React.useEffect(() => {
    if (prevStateIdRef.current !== stateId) {
      prevStateIdRef.current = stateId;
      setActiveCell(null);
      return;
    }
    if (!activeCell) return;
    const rowExists = table.rows.some((r) => r.id === activeCell.rowId);
    const colExists = table.inputs.includes(activeCell.colKey);
    if (!rowExists || !colExists) {
      setActiveCell(null);
    }
  }, [stateId, table.rows, table.inputs, activeCell]);

  React.useEffect(() => {
    if (!newColumnFact || !availableColumnFacts.includes(newColumnFact)) {
      setNewColumnFact(availableColumnFacts[0] ?? "");
    }
  }, [availableColumnFacts, newColumnFact]);

  const gapDiagnostics = diagnostics.filter(
    (d) => d.stateId === stateId && d.gapSuggestion !== undefined,
  );
  const traceInfo = React.useMemo(
    () => extractTraceChipsForState(evaluationResult?.trace, stateId, table),
    [evaluationResult?.trace, stateId, table],
  );

  const hitPolicyId = `${uid}-hit-policy`;
  const defaultTargetId = `${uid}-default-target`;
  const addColId = `${uid}-add-col`;
  const defaultDeclaredKeys = collectDeclaredOutputKeys(
    doc,
    table.defaultOutput,
    table.defaultOutputExpressions,
    table.defaultTarget ? doc.logic.states[table.defaultTarget] : undefined,
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2 text-xs">
          <span className="font-semibold">
            {pluralize(table.rows.length, "rule")}
          </span>
          <span className="text-muted-foreground">
            {table.hitPolicy === "FIRST"
              ? "First matching rule wins"
              : `Policy: ${table.hitPolicy}`}
          </span>
          {table.hitPolicy === "COLLECT" &&
            table.collectMode &&
            table.collectMode !== "overwrite" && (
              <Badge variant="outline" className="text-[11px]">
                {table.collectMode === "sum" ? "Sum" : "Append array"}
              </Badge>
            )}
        </div>
        {advancedMode && (
          <RuleViewerModeSwitch mode={viewMode} onChange={setViewMode} />
        )}
      </div>

      <RuleChipStrip chips={traceInfo.chips} advancedMode={advancedMode} />

      {gapDiagnostics.length > 0 && (
        <Alert variant="warning" role="note">
          <AlertTriangle aria-hidden="true" />
          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-auto gap-1 px-1 py-1 text-sm [&[data-state=open]>svg]:rotate-180"
              >
                <ChevronDown aria-hidden="true" />
                {gapDiagnostics.length} uncovered{" "}
                {advancedMode
                  ? gapDiagnostics.length === 1
                    ? "domain gap"
                    : "domain gaps"
                  : gapDiagnostics.length === 1
                    ? "case"
                    : "cases"}
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent
              forceMount
              className="data-[state=closed]:hidden"
            >
              {gapDiagnostics.map((diag, idx) => (
                <div
                  key={`${diag.code}-${idx}`}
                  className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background p-2 text-xs"
                >
                  <div className="flex flex-col gap-0.5">
                    <span>{diag.message}</span>
                    {diag.gapSuggestion && (
                      <span
                        className={cn(
                          "text-[11px] text-muted-foreground",
                          advancedMode && "font-mono",
                        )}
                      >
                        {Object.entries(diag.gapSuggestion)
                          .map(
                            ([col, pred]) =>
                              `${advancedMode ? col : formatFactLabel(col, catalog)}: ${formatPredicateSummary(pred, catalog)}`,
                          )
                          .join(" | ")}
                      </span>
                    )}
                  </div>
                  {!readOnly && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 px-2.5 text-xs"
                      onClick={() =>
                        onChangeDocument(applyGapSuggestion(doc, diag))
                      }
                    >
                      <Sparkles className="mr-1 h-3 w-3" />
                      Fill Gap Row
                    </Button>
                  )}
                </div>
              ))}
            </CollapsibleContent>
          </Collapsible>
        </Alert>
      )}

      {effectiveMode === "json" && advancedMode ? (
        <div className="space-y-3">
          <JsonRecordInput
            label="Decision table rows JSON (read-only preview)"
            value={{ rows: table.rows }}
            readOnly
            rows={12}
            onChange={() => {}}
          />
          <JsonRecordInput
            label="Decision Table defaultOutput"
            value={table.defaultOutput}
            readOnly={readOnly}
            onChange={(defaultOutput) =>
              onChangeDocument(
                updateState(doc, stateId, { ...table, defaultOutput }),
              )
            }
          />
          {(!readOnly || table.defaultOutputExpressions) && (
            <OutputExpressionsInput
              label="Computed default output"
              value={table.defaultOutputExpressions}
              readOnly={readOnly}
              onChange={(defaultOutputExpressions) =>
                onChangeDocument(
                  updateState(doc, stateId, {
                    ...table,
                    defaultOutputExpressions,
                  }),
                )
              }
            />
          )}
        </div>
      ) : effectiveMode === "plain" ? (
        <div className="flex flex-col gap-2">
          {!readOnly && (
            <div className="flex justify-end">
              <Button
                type="button"
                size="sm"
                className="h-8 px-3 text-xs"
                onClick={() =>
                  onChangeDocument(addDecisionTableRow(doc, stateId))
                }
              >
                <Plus className="mr-1 h-3.5 w-3.5" />
                Add Rule
              </Button>
            </div>
          )}

          {table.rows.length === 0 ? (
            <p className="rounded-md border border-border p-4 text-center text-xs text-muted-foreground">
              No rules yet.
            </p>
          ) : (
            <Accordion
              type="multiple"
              value={openRuleIds}
              onValueChange={setOpenRuleIds}
              className="grid gap-2"
            >
              {table.rows.map((row, rowIdx) => {
                const cellsSummary =
                  Object.values(row.cells)
                    .map((cell) =>
                      describeConditionNode(cell, catalog, condOpts),
                    )
                    .join(" and ") || "Always";
                const outcomeInfo = describeRuleOutcome({
                  doc,
                  catalog,
                  staticOutput: row.output,
                  outputExpressions: row.outputExpressions,
                  targetStateId: row.target,
                  advancedMode,
                });
                const rowSource = getMetaSource(row);
                const rowTitle =
                  row.label ?? (advancedMode ? row.id : `Rule ${rowIdx + 1}`);
                const isMatched = traceInfo.matchedId === row.id;
                const declaredKeys = collectDeclaredOutputKeys(
                  doc,
                  row.output,
                  row.outputExpressions,
                  row.target ? doc.logic.states[row.target] : undefined,
                );

                return (
                  <AccordionItem
                    key={row.id}
                    value={row.id}
                    className={cn(
                      "min-w-0 rounded-md border bg-card",
                      row.enabled === false && "opacity-50",
                      isMatched && "border-success/50 bg-success/5",
                      focusedRuleId === row.id &&
                        "border-primary ring-1 ring-primary",
                    )}
                  >
                    <AccordionTrigger
                      aria-current={focusedRuleId === row.id || undefined}
                      onClick={() => {
                        if (!openRuleIds.includes(row.id))
                          onSelectRule?.(row.id);
                      }}
                      className="grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 rounded-md px-3 py-2.5 text-xs hover:bg-muted/50 hover:no-underline"
                    >
                      <span className="pt-0.5 font-mono tabular-nums text-muted-foreground">
                        {rowIdx + 1}
                      </span>
                      <div className="min-w-0 space-y-0.5 text-left">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground">
                            {rowTitle}
                          </span>
                          {advancedMode && row.label && (
                            <Badge
                              variant="outline"
                              className="font-mono text-[10px]"
                            >
                              {row.id}
                            </Badge>
                          )}
                          {rowSource && <SourceAnchor source={rowSource} />}
                          {row.enabled === false && (
                            <Badge variant="secondary" className="text-[10px]">
                              Disabled
                            </Badge>
                          )}
                          {isMatched && (
                            <Badge variant="success" className="text-[10px]">
                              Matched ✓
                            </Badge>
                          )}
                        </div>
                        <p className="text-muted-foreground">
                          When {cellsSummary}
                        </p>
                        <p className="font-medium text-foreground">
                          {outcomeInfo.summarySentence}
                        </p>
                      </div>
                    </AccordionTrigger>
                    <AccordionContent className="space-y-3 border-t p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <Switch
                            aria-label={`Enable rule ${rowIdx + 1}`}
                            checked={row.enabled !== false}
                            disabled={readOnly}
                            onCheckedChange={(checked) =>
                              onChangeDocument(
                                updateDecisionTableRow(doc, stateId, row.id, {
                                  enabled: checked,
                                }),
                              )
                            }
                          />
                          <Input
                            aria-label={`Rule ${rowIdx + 1} label`}
                            value={row.label ?? ""}
                            placeholder="Rule label"
                            disabled={readOnly}
                            onChange={(e) =>
                              onChangeDocument(
                                updateDecisionTableRow(doc, stateId, row.id, {
                                  label: e.target.value || undefined,
                                }),
                              )
                            }
                            className="h-7 w-44 text-xs"
                          />
                          <StateTargetSelect
                            ariaLabel={`Next step for rule ${rowIdx + 1}`}
                            value={row.target}
                            stateIds={stateIds}
                            stateLabels={stateLabels}
                            advancedMode={advancedMode}
                            allowEmpty
                            readOnly={readOnly}
                            onChange={(target) =>
                              onChangeDocument(
                                updateDecisionTableRow(doc, stateId, row.id, {
                                  target,
                                }),
                              )
                            }
                          />
                        </div>
                        {!readOnly && (
                          <div className="flex items-center gap-1">
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              disabled={rowIdx === 0}
                              onClick={() =>
                                onChangeDocument(
                                  moveDecisionTableRow(
                                    doc,
                                    stateId,
                                    rowIdx,
                                    rowIdx - 1,
                                  ),
                                )
                              }
                              aria-label={`Move rule ${rowIdx + 1} up`}
                              title={`Move rule ${rowIdx + 1} up`}
                              className="h-7 px-1.5"
                            >
                              <ArrowUp
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              disabled={rowIdx === table.rows.length - 1}
                              onClick={() =>
                                onChangeDocument(
                                  moveDecisionTableRow(
                                    doc,
                                    stateId,
                                    rowIdx,
                                    rowIdx + 1,
                                  ),
                                )
                              }
                              aria-label={`Move rule ${rowIdx + 1} down`}
                              title={`Move rule ${rowIdx + 1} down`}
                              className="h-7 px-1.5"
                            >
                              <ArrowDown
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              onClick={() =>
                                onRequestDeleteRow
                                  ? onRequestDeleteRow(row.id, rowTitle)
                                  : onChangeDocument(
                                      removeDecisionTableRow(
                                        doc,
                                        stateId,
                                        row.id,
                                      ),
                                    )
                              }
                              aria-label={`Delete rule ${rowIdx + 1}`}
                              title={`Delete rule ${rowIdx + 1}`}
                              className="h-7 px-1.5 text-destructive"
                            >
                              <Trash2
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                            </Button>
                          </div>
                        )}
                      </div>

                      <div className="space-y-2">
                        {table.inputs.map((colKey) => {
                          const cell: ConditionPredicate = Object.hasOwn(
                            row.cells,
                            colKey,
                          )
                            ? (row.cells[colKey] ?? { op: "any", fact: colKey })
                            : { op: "any", fact: colKey };
                          const colLabel = formatFactLabel(colKey, catalog);
                          const colDef = catalog.facts[colKey];
                          return (
                            <div
                              key={colKey}
                              className="space-y-1 rounded-md border border-border bg-muted/20 p-2"
                            >
                              <div
                                className="flex flex-wrap items-center gap-1 text-[11px] font-medium text-muted-foreground"
                                title={
                                  colDef?.description
                                    ? `${colLabel} — ${colDef.description}`
                                    : advancedMode
                                      ? `${colLabel} (${colKey})`
                                      : colLabel
                                }
                              >
                                <span className="break-words [overflow-wrap:anywhere]">
                                  {colLabel}
                                </span>
                                <FactDescriptionHint
                                  factId={colKey}
                                  catalog={catalog}
                                />
                                {advancedMode && (
                                  <span className="font-mono">({colKey})</span>
                                )}
                              </div>
                              <PredicateEditor
                                value={cell}
                                fixedFact={colKey}
                                catalog={catalog}
                                derivedFacts={doc.logic.variables.derived}
                                advancedMode={advancedMode}
                                readOnly={readOnly}
                                onChange={(nextPred) =>
                                  onChangeDocument(
                                    updateDecisionTableCell(
                                      doc,
                                      stateId,
                                      row.id,
                                      colKey,
                                      nextPred,
                                    ),
                                  )
                                }
                              />
                            </div>
                          );
                        })}
                      </div>

                      <SchemaBackedOutputEditor
                        title="Rule outcome"
                        doc={doc}
                        catalog={catalog}
                        declaredKeys={declaredKeys}
                        output={row.output}
                        outputExpressions={row.outputExpressions}
                        advancedMode={advancedMode}
                        readOnly={readOnly}
                        onChangeOutput={(output) =>
                          onChangeDocument(
                            updateDecisionTableRow(doc, stateId, row.id, {
                              output,
                            }),
                          )
                        }
                        onChangeOutputExpressions={(outputExpressions) =>
                          onChangeDocument(
                            updateDecisionTableRow(doc, stateId, row.id, {
                              outputExpressions,
                            }),
                          )
                        }
                      />

                      {advancedMode && (
                        <RawRuleJsonToggle
                          ruleKey={`dt:${stateId}:${row.id}`}
                          label={rowTitle}
                          payload={{
                            cells: row.cells,
                            output: row.output ?? {},
                            outputExpressions: row.outputExpressions ?? {},
                          }}
                          openKeys={rawJsonRuleIds}
                          onToggle={toggleRawJsonRule}
                        />
                      )}
                    </AccordionContent>
                  </AccordionItem>
                );
              })}
            </Accordion>
          )}

          <div className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Label htmlFor={defaultTargetId} className="text-[11px]">
                Otherwise use
              </Label>
              <StateTargetSelect
                id={defaultTargetId}
                ariaLabel="Default next step"
                value={table.defaultTarget}
                stateIds={stateIds}
                stateLabels={stateLabels}
                advancedMode={advancedMode}
                allowEmpty
                readOnly={readOnly}
                onChange={(target) =>
                  onChangeDocument(
                    updateState(doc, stateId, {
                      ...table,
                      defaultTarget: target,
                    }),
                  )
                }
              />
            </div>
            <SchemaBackedOutputEditor
              title="Fallback output"
              doc={doc}
              catalog={catalog}
              declaredKeys={defaultDeclaredKeys}
              output={table.defaultOutput}
              outputExpressions={table.defaultOutputExpressions}
              advancedMode={advancedMode}
              readOnly={readOnly}
              onChangeOutput={(defaultOutput) =>
                onChangeDocument(
                  updateState(doc, stateId, { ...table, defaultOutput }),
                )
              }
              onChangeOutputExpressions={(defaultOutputExpressions) =>
                onChangeDocument(
                  updateState(doc, stateId, {
                    ...table,
                    defaultOutputExpressions,
                  }),
                )
              }
            />
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-3 rounded-md border border-border bg-muted/20 p-2.5">
            <div className="flex flex-col gap-1">
              <Label htmlFor={hitPolicyId} className="text-[11px]">
                Hit Policy
              </Label>
              <Select
                id={hitPolicyId}
                value={table.hitPolicy}
                disabled={readOnly}
                onChange={(e) =>
                  onChangeDocument(
                    updateDecisionTableHitPolicy(
                      doc,
                      stateId,
                      e.target.value as HitPolicy,
                    ),
                  )
                }
                className={SELECT_CLASS}
              >
                <option value="FIRST">FIRST</option>
                <option value="UNIQUE">UNIQUE</option>
                <option value="COLLECT">COLLECT</option>
                <option value="PRIORITY">PRIORITY</option>
              </Select>
            </div>

            <div className="flex flex-col gap-1">
              <Label htmlFor={defaultTargetId} className="text-[11px]">
                Otherwise use
              </Label>
              <StateTargetSelect
                id={defaultTargetId}
                ariaLabel="Decision table default target"
                value={table.defaultTarget}
                stateIds={stateIds}
                stateLabels={stateLabels}
                advancedMode={advancedMode}
                allowEmpty
                readOnly={readOnly}
                onChange={(target) =>
                  onChangeDocument(
                    updateState(doc, stateId, {
                      ...table,
                      defaultTarget: target,
                    }),
                  )
                }
              />
            </div>

            {!readOnly && (
              <>
                <div className="flex items-end gap-1.5">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor={addColId} className="text-[11px]">
                      Add Column Input
                    </Label>
                    <Select
                      id={addColId}
                      value={newColumnFact}
                      searchable
                      searchPlaceholder="Search inputs..."
                      onChange={(e) => setNewColumnFact(e.target.value)}
                      className={cn(SELECT_CLASS, "max-w-[220px]")}
                    >
                      {availableColumnFacts.length === 0 ? (
                        <option value="">All catalog inputs added</option>
                      ) : (
                        (() => {
                          const groups = new Map<string, string[]>();
                          for (const factId of availableColumnFacts) {
                            const parts = factId.split(".");
                            const groupName =
                              parts.length >= 2
                                ? `${parts[0]}.${parts[1]}`
                                : (parts[0] ?? "other");
                            const arr = groups.get(groupName) ?? [];
                            arr.push(factId);
                            groups.set(groupName, arr);
                          }
                          return [...groups.entries()].map(
                            ([groupName, ids]) => (
                              <optgroup key={groupName} label={groupName}>
                                {ids.map((factId) => (
                                  <option key={factId} value={factId}>
                                    {formatFactLabel(factId, catalog)} ({factId}
                                    )
                                  </option>
                                ))}
                              </optgroup>
                            ),
                          );
                        })()
                      )}
                    </Select>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8 px-2.5 text-xs"
                    disabled={!newColumnFact}
                    onClick={() =>
                      newColumnFact &&
                      onChangeDocument(
                        addDecisionTableColumn(doc, stateId, newColumnFact),
                      )
                    }
                  >
                    <Plus className="mr-1 h-3.5 w-3.5" />
                    Column
                  </Button>
                </div>

                <Button
                  type="button"
                  size="sm"
                  className="h-8 px-3 text-xs"
                  onClick={() =>
                    onChangeDocument(addDecisionTableRow(doc, stateId))
                  }
                >
                  <Plus className="mr-1 h-3.5 w-3.5" />
                  Add Row
                </Button>
              </>
            )}
          </div>

          <div className="rounded-md border">
            <Table className="w-full border-collapse text-left text-xs">
              <TableHeader className="bg-muted/40 text-[11px] font-semibold">
                <TableRow className="border-b border-border">
                  <TableHead className="p-2">Row</TableHead>
                  {table.hitPolicy === "PRIORITY" && (
                    <TableHead className="p-2">Priority</TableHead>
                  )}
                  {table.inputs.map((colKey, colIdx) => {
                    const colLabel = formatFactLabel(colKey, catalog);
                    const colDef = catalog.facts[colKey];
                    return (
                      <TableHead key={colKey} className="min-w-[160px] p-2">
                        <div className="flex items-center justify-between gap-1">
                          <div
                            className="flex min-w-0 flex-col"
                            title={
                              colDef?.description
                                ? `${colLabel} — ${colDef.description}`
                                : advancedMode
                                  ? `${colLabel} (${colKey})`
                                  : colLabel
                            }
                          >
                            <span className="flex items-center gap-1 break-words [overflow-wrap:anywhere]">
                              <span>{colLabel}</span>
                              <FactDescriptionHint
                                factId={colKey}
                                catalog={catalog}
                              />
                            </span>
                            {advancedMode && (
                              <span className="font-mono text-[10px] font-normal text-muted-foreground">
                                {colKey}
                              </span>
                            )}
                          </div>
                          {!readOnly && (
                            <div className="flex items-center gap-0.5">
                              <Button
                                variant="ghost"
                                size="sm"
                                type="button"
                                disabled={colIdx === 0}
                                onClick={() =>
                                  onChangeDocument(
                                    reorderDecisionTableColumn(
                                      doc,
                                      stateId,
                                      colIdx,
                                      colIdx - 1,
                                    ),
                                  )
                                }
                                aria-label={`Move column ${colKey} left`}
                                title={`Move column ${colKey} left`}
                                className="h-auto rounded p-0.5 hover:bg-accent disabled:opacity-30"
                              >
                                <ArrowLeft
                                  className="h-3 w-3"
                                  aria-hidden="true"
                                />
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                type="button"
                                disabled={colIdx === table.inputs.length - 1}
                                onClick={() =>
                                  onChangeDocument(
                                    reorderDecisionTableColumn(
                                      doc,
                                      stateId,
                                      colIdx,
                                      colIdx + 1,
                                    ),
                                  )
                                }
                                aria-label={`Move column ${colKey} right`}
                                title={`Move column ${colKey} right`}
                                className="h-auto rounded p-0.5 hover:bg-accent disabled:opacity-30"
                              >
                                <ArrowRight
                                  className="h-3 w-3"
                                  aria-hidden="true"
                                />
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                type="button"
                                onClick={() =>
                                  onChangeDocument(
                                    removeDecisionTableColumn(
                                      doc,
                                      stateId,
                                      colKey,
                                    ),
                                  )
                                }
                                aria-label={`Remove column ${colKey}`}
                                title={`Remove column ${colKey}`}
                                className="h-auto rounded p-0.5 text-destructive hover:bg-destructive/10"
                              >
                                <Trash2
                                  className="h-3 w-3"
                                  aria-hidden="true"
                                />
                              </Button>
                            </div>
                          )}
                        </div>
                      </TableHead>
                    );
                  })}
                  <TableHead className="min-w-[130px] p-2">Target</TableHead>
                  <TableHead className="min-w-[200px] p-2">Output</TableHead>
                  {coverage && (
                    <TableHead className="min-w-[120px] p-2">
                      Coverage
                    </TableHead>
                  )}
                  {!readOnly && <TableHead className="p-2">Actions</TableHead>}
                </TableRow>
              </TableHeader>

              <TableBody>
                {table.rows.length === 0 ? (
                  <TableRow>
                    <TableCell
                      colSpan={
                        3 +
                        table.inputs.length +
                        (table.hitPolicy === "PRIORITY" ? 1 : 0) +
                        (coverage ? 1 : 0) +
                        (readOnly ? 0 : 1)
                      }
                      className="p-4 text-center text-xs text-muted-foreground"
                    >
                      No rows yet. Add a row to define decision matrix rules.
                    </TableCell>
                  </TableRow>
                ) : (
                  table.rows.map((row, rowIdx) => {
                    const rowCov = lookupRowCoverage(coverage, stateId, row.id);
                    const activeRowCell =
                      activeCell?.rowId === row.id ? activeCell.colKey : null;
                    const activePredicate: ConditionPredicate = activeRowCell
                      ? (row.cells[activeRowCell] ?? {
                          op: "any",
                          fact: activeRowCell,
                        })
                      : { op: "any" };
                    const rowDeclaredKeys = collectDeclaredOutputKeys(
                      doc,
                      row.output,
                      row.outputExpressions,
                      row.target ? doc.logic.states[row.target] : undefined,
                    );

                    const rowSource = getMetaSource(row);
                    const rowTitle =
                      row.label ??
                      (advancedMode ? row.id : `Rule ${rowIdx + 1}`);
                    const rawKey = `dt:${stateId}:${row.id}`;
                    const isRawOpen =
                      advancedMode && rawJsonRuleIds.has(rawKey);
                    const isStateUnreachable =
                      staticallyUnreachableSet.has(stateId);
                    const rowSpanCols =
                      3 +
                      table.inputs.length +
                      (table.hitPolicy === "PRIORITY" ? 1 : 0) +
                      (coverage ? 1 : 0) +
                      (readOnly ? 0 : 1);

                    return (
                      <React.Fragment key={row.id}>
                        <TableRow
                          className={cn(
                            "border-b border-border align-top",
                            row.enabled === false && "opacity-50",
                            traceInfo.matchedId === row.id && "bg-success/10",
                            focusedRuleId === row.id &&
                              "bg-primary/10 ring-1 ring-inset ring-primary",
                          )}
                        >
                          <TableCell className="p-2">
                            <div className="flex flex-col gap-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Switch
                                  aria-label={`Enable row ${advancedMode ? row.id : rowIdx + 1}`}
                                  checked={row.enabled !== false}
                                  disabled={readOnly}
                                  onCheckedChange={(checked) =>
                                    onChangeDocument(
                                      updateDecisionTableRow(
                                        doc,
                                        stateId,
                                        row.id,
                                        {
                                          enabled: checked,
                                        },
                                      ),
                                    )
                                  }
                                />
                                {onSelectRule ? (
                                  <button
                                    type="button"
                                    aria-pressed={focusedRuleId === row.id}
                                    className="rounded font-mono text-[11px] font-semibold hover:underline"
                                    onClick={() => onSelectRule(row.id)}
                                  >
                                    {row.id}
                                  </button>
                                ) : (
                                  <span className="font-mono text-[11px] font-semibold">
                                    {row.id}
                                  </span>
                                )}
                                {rowSource && (
                                  <SourceAnchor source={rowSource} />
                                )}
                              </div>
                              {!readOnly && (
                                <Input
                                  aria-label={`Row ${advancedMode ? row.id : rowIdx + 1} label`}
                                  value={row.label ?? ""}
                                  placeholder="Row label"
                                  onChange={(e) =>
                                    onChangeDocument(
                                      updateDecisionTableRow(
                                        doc,
                                        stateId,
                                        row.id,
                                        {
                                          label: e.target.value || undefined,
                                        },
                                      ),
                                    )
                                  }
                                  className="h-6 w-28 text-[11px]"
                                />
                              )}
                              {advancedMode && (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  className="h-6 w-fit px-2 text-[10px]"
                                  aria-pressed={isRawOpen}
                                  aria-label={`Raw JSON for ${rowTitle}`}
                                  title="Toggle exact { cells, output, outputExpressions } JSON"
                                  onClick={() => toggleRawJsonRule(rawKey)}
                                >
                                  Raw JSON
                                </Button>
                              )}
                            </div>
                          </TableCell>

                          {table.hitPolicy === "PRIORITY" && (
                            <TableCell className="p-2">
                              <Input
                                type="number"
                                aria-label={`Row ${row.id} priority`}
                                value={row.priority ?? 0}
                                disabled={readOnly}
                                onChange={(e) => {
                                  const n = Number(e.target.value);
                                  onChangeDocument(
                                    updateDecisionTableRow(
                                      doc,
                                      stateId,
                                      row.id,
                                      {
                                        priority: Number.isFinite(n) ? n : 0,
                                      },
                                    ),
                                  );
                                }}
                                className="h-7 w-16 text-xs"
                              />
                            </TableCell>
                          )}

                          {table.inputs.map((colKey) => {
                            const cell: ConditionPredicate = Object.hasOwn(
                              row.cells,
                              colKey,
                            )
                              ? (row.cells[colKey] ?? {
                                  op: "any",
                                  fact: colKey,
                                })
                              : { op: "any", fact: colKey };
                            const isOpen =
                              activeCell?.rowId === row.id &&
                              activeCell.colKey === colKey;

                            return (
                              <TableCell key={colKey} className="p-2">
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  type="button"
                                  aria-expanded={isOpen}
                                  onClick={() =>
                                    setActiveCell(
                                      isOpen ? null : { rowId: row.id, colKey },
                                    )
                                  }
                                  className={cn(
                                    "h-auto w-full rounded-md border px-2 py-1 text-left text-[11px] transition-colors",
                                    isOpen
                                      ? "border-primary bg-primary/10 font-medium"
                                      : "border-border bg-background hover:bg-accent",
                                  )}
                                >
                                  {formatPredicateSummary(cell, catalog)}
                                </Button>
                              </TableCell>
                            );
                          })}

                          <TableCell className="p-2">
                            <StateTargetSelect
                              ariaLabel={`Target for row ${row.id}`}
                              value={row.target}
                              stateIds={stateIds}
                              stateLabels={stateLabels}
                              advancedMode={advancedMode}
                              allowEmpty
                              readOnly={readOnly}
                              onChange={(target) =>
                                onChangeDocument(
                                  updateDecisionTableRow(doc, stateId, row.id, {
                                    target,
                                  }),
                                )
                              }
                            />
                          </TableCell>

                          <TableCell className="p-2">
                            <SchemaBackedOutputEditor
                              title={`Row ${row.id} output`}
                              doc={doc}
                              catalog={catalog}
                              declaredKeys={rowDeclaredKeys}
                              output={row.output}
                              outputExpressions={row.outputExpressions}
                              advancedMode={advancedMode}
                              readOnly={readOnly}
                              onChangeOutput={(output) =>
                                onChangeDocument(
                                  updateDecisionTableRow(doc, stateId, row.id, {
                                    output,
                                  }),
                                )
                              }
                              onChangeOutputExpressions={(outputExpressions) =>
                                onChangeDocument(
                                  updateDecisionTableRow(doc, stateId, row.id, {
                                    outputExpressions,
                                  }),
                                )
                              }
                            />
                          </TableCell>

                          {coverage && (
                            <TableCell className="p-2">
                              <div className="flex flex-col gap-1">
                                <Badge
                                  variant={
                                    rowCov.isDead
                                      ? isStateUnreachable
                                        ? "destructive"
                                        : "warning"
                                      : "success"
                                  }
                                  className="w-fit text-[10px]"
                                >
                                  {rowCov.isDead
                                    ? isStateUnreachable
                                      ? "Unreachable (DEAD)"
                                      : "0 hits in sampled inputs"
                                    : `${rowCov.hits} hits`}
                                </Badge>
                                {rowCov.nearMisses > 0 && (
                                  <Badge
                                    variant="warning"
                                    className="w-fit text-[10px]"
                                  >
                                    {rowCov.nearMisses} near-miss
                                  </Badge>
                                )}
                              </div>
                            </TableCell>
                          )}

                          {!readOnly && (
                            <TableCell className="p-2">
                              <div className="flex items-center gap-0.5">
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  type="button"
                                  disabled={rowIdx === 0}
                                  onClick={() =>
                                    onChangeDocument(
                                      moveDecisionTableRow(
                                        doc,
                                        stateId,
                                        rowIdx,
                                        rowIdx - 1,
                                      ),
                                    )
                                  }
                                  aria-label={`Move row ${row.id} up`}
                                  title={`Move row ${row.id} up`}
                                  className="h-auto rounded p-1 hover:bg-accent disabled:opacity-30"
                                >
                                  <ArrowUp
                                    className="h-3.5 w-3.5"
                                    aria-hidden="true"
                                  />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  type="button"
                                  disabled={rowIdx === table.rows.length - 1}
                                  onClick={() =>
                                    onChangeDocument(
                                      moveDecisionTableRow(
                                        doc,
                                        stateId,
                                        rowIdx,
                                        rowIdx + 1,
                                      ),
                                    )
                                  }
                                  aria-label={`Move row ${row.id} down`}
                                  title={`Move row ${row.id} down`}
                                  className="h-auto rounded p-1 hover:bg-accent disabled:opacity-30"
                                >
                                  <ArrowDown
                                    className="h-3.5 w-3.5"
                                    aria-hidden="true"
                                  />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  type="button"
                                  onClick={() =>
                                    onRequestDeleteRow
                                      ? onRequestDeleteRow(row.id, rowTitle)
                                      : onChangeDocument(
                                          removeDecisionTableRow(
                                            doc,
                                            stateId,
                                            row.id,
                                          ),
                                        )
                                  }
                                  aria-label={`Delete row ${row.id}`}
                                  title={`Delete row ${row.id}`}
                                  className="h-auto rounded p-1 text-destructive hover:bg-destructive/10"
                                >
                                  <Trash2
                                    className="h-3.5 w-3.5"
                                    aria-hidden="true"
                                  />
                                </Button>
                              </div>
                            </TableCell>
                          )}
                        </TableRow>

                        {isRawOpen && (
                          <TableRow className="border-b border-border bg-muted/20">
                            <TableCell colSpan={rowSpanCols} className="p-2">
                              <pre className="max-h-60 overflow-auto rounded-md border border-border bg-background p-2 font-mono text-[11px]">
                                {JSON.stringify(
                                  {
                                    cells: row.cells,
                                    output: row.output ?? {},
                                    outputExpressions:
                                      row.outputExpressions ?? {},
                                  },
                                  null,
                                  2,
                                )}
                              </pre>
                            </TableCell>
                          </TableRow>
                        )}

                        {activeRowCell && (
                          <TableRow className="border-b border-border bg-muted/25">
                            <TableCell
                              colSpan={
                                3 +
                                table.inputs.length +
                                (table.hitPolicy === "PRIORITY" ? 1 : 0) +
                                (coverage ? 1 : 0) +
                                (readOnly ? 0 : 1)
                              }
                              className="p-3"
                            >
                              <div className="flex flex-col gap-2 rounded-lg border border-primary/40 bg-card p-3 shadow-sm">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-xs font-semibold">
                                    Cell Editor — {row.id} /{" "}
                                    {formatFactLabel(activeRowCell, catalog)}
                                  </span>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className="h-6 px-2 text-xs"
                                    onClick={() => setActiveCell(null)}
                                  >
                                    Done
                                  </Button>
                                </div>
                                <PredicateEditor
                                  value={activePredicate}
                                  fixedFact={activeRowCell}
                                  catalog={catalog}
                                  derivedFacts={doc.logic.variables.derived}
                                  advancedMode={advancedMode}
                                  readOnly={readOnly}
                                  onChange={(nextPred) =>
                                    onChangeDocument(
                                      updateDecisionTableCell(
                                        doc,
                                        stateId,
                                        row.id,
                                        activeRowCell,
                                        nextPred,
                                      ),
                                    )
                                  }
                                />
                              </div>
                            </TableCell>
                          </TableRow>
                        )}
                      </React.Fragment>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </div>

          <SchemaBackedOutputEditor
            title="Decision Table defaultOutput"
            doc={doc}
            catalog={catalog}
            declaredKeys={defaultDeclaredKeys}
            output={table.defaultOutput}
            outputExpressions={table.defaultOutputExpressions}
            advancedMode={advancedMode}
            readOnly={readOnly}
            onChangeOutput={(defaultOutput) =>
              onChangeDocument(
                updateState(doc, stateId, { ...table, defaultOutput }),
              )
            }
            onChangeOutputExpressions={(defaultOutputExpressions) =>
              onChangeDocument(
                updateState(doc, stateId, {
                  ...table,
                  defaultOutputExpressions,
                }),
              )
            }
          />
        </>
      )}
    </div>
  );
}

// ============================================================================
// Compute Derived Expression Editor Helper
// ============================================================================

function defaultDerivedExpr(
  kind: DerivedExpr["kind"],
  fallbackFact: string,
): DerivedExpr {
  switch (kind) {
    case "fact":
      return { kind: "fact", fact: fallbackFact };
    case "const":
      return { kind: "const", value: 0 };
    case "sum":
      return { kind: "sum", inputs: [{ kind: "fact", fact: fallbackFact }] };
    case "weightedSum":
      return {
        kind: "weightedSum",
        terms: [{ fact: fallbackFact, weight: 1, defaultValue: 0 }],
      };
    case "clamp":
      return {
        kind: "clamp",
        expr: { kind: "fact", fact: fallbackFact },
        min: 0,
        max: 100,
      };
    case "coalesce":
      return {
        kind: "coalesce",
        inputs: [
          { kind: "fact", fact: fallbackFact },
          { kind: "const", value: 0 },
        ],
      };
    case "mapValue":
      return {
        kind: "mapValue",
        fact: fallbackFact,
        mapping: {},
        fallback: null,
      };
    case "dateAdd":
      return {
        kind: "dateAdd",
        fact: fallbackFact,
        days: { kind: "const", value: 0 },
      };
    case "nextWeekday":
      return { kind: "nextWeekday", fact: fallbackFact, weekday: 5 };
    case "dateBoundary":
      return {
        kind: "dateBoundary",
        fact: fallbackFact,
        unit: "week",
        boundary: "start",
      };
    case "dateDiff":
      return {
        kind: "dateDiff",
        fact: fallbackFact,
        unit: "calendarDays",
        timezone: "UTC",
      };
  }
}

interface DerivedExprJsonInputProps {
  ariaLabel: string;
  value: DerivedExpr;
  readOnly?: boolean;
  onChange: (next: DerivedExpr) => void;
}

function DerivedExprJsonInput({
  ariaLabel,
  value,
  readOnly = false,
  onChange,
}: DerivedExprJsonInputProps): React.JSX.Element {
  const serialized = React.useMemo(
    () => JSON.stringify(value, null, 2),
    [value],
  );
  const [draft, setDraft] = React.useState(serialized);
  const [error, setError] = React.useState<string | null>(null);
  const focusedRef = React.useRef(false);
  const lastCommittedSerializedRef = React.useRef(serialized);

  React.useEffect(() => {
    if (
      focusedRef.current &&
      serialized === lastCommittedSerializedRef.current
    ) {
      return;
    }
    lastCommittedSerializedRef.current = serialized;
    setDraft(serialized);
    setError(null);
  }, [serialized]);

  const validateAndCommit = (raw: string, formatOnValid: boolean) => {
    if (readOnly) return;
    try {
      const parsed: unknown = JSON.parse(raw);
      const sanitized = stripForbiddenKeys(parsed);
      const validated = DerivedExprSchema.safeParse(sanitized);
      if (!validated.success) {
        setError(
          validated.error.issues[0]?.message ?? "Invalid DerivedExpr JSON",
        );
        return;
      }
      const nextExpr = validated.data as DerivedExpr;
      const nextSerialized = JSON.stringify(nextExpr, null, 2);
      lastCommittedSerializedRef.current = nextSerialized;
      setError(null);
      if (formatOnValid) setDraft(nextSerialized);
      onChange(nextExpr);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid JSON");
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <Textarea
        rows={2}
        aria-label={ariaLabel}
        value={draft}
        disabled={readOnly}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onChange={(e) => {
          setDraft(e.target.value);
          validateAndCommit(e.target.value, false);
        }}
        onBlur={(e) => {
          focusedRef.current = false;
          validateAndCommit(e.target.value, true);
        }}
        className="font-mono text-[11px]"
      />
      {error && <span className="text-[10px] text-destructive">{error}</span>}
    </div>
  );
}

// ============================================================================
// Branch State 3-Mode View
// ============================================================================

function BranchRuleScenarioBadge({
  status,
  enabled,
  evaluated,
}: {
  status?: StateRuleChip["status"];
  enabled: boolean;
  evaluated: boolean;
}) {
  if (!enabled) return <Badge variant="secondary">Disabled</Badge>;
  if (!evaluated) return null;
  if (status === "matched") {
    return <Badge variant="success">Applied to this scenario</Badge>;
  }
  return (
    <Badge variant="outline">
      {status === "failed" ? "Checked and skipped" : "Not reached"}
    </Badge>
  );
}

function BranchRuleDiagnosticBadges({
  findings,
}: {
  findings: readonly StaticDiagnostic[];
}) {
  if (findings.length === 0) return null;
  const errors = findings.filter(({ severity }) => severity === "error");
  const warnings = findings.filter(({ severity }) => severity === "warn");
  const shadowed = warnings.find(({ code }) => code === "BRANCH_SHADOWED_RULE");
  const unreachable = warnings.find(
    ({ code }) => code === "BRANCH_UNREACHABLE_RULE",
  );
  const otherWarnings = warnings.filter(
    ({ code }) =>
      code !== "BRANCH_SHADOWED_RULE" && code !== "BRANCH_UNREACHABLE_RULE",
  );
  const notes = findings.filter(({ severity }) => severity === "info");
  const details = (group: readonly StaticDiagnostic[]) =>
    group.map(({ message }) => message).join("\n");
  return (
    <>
      {errors.length > 0 && (
        <Badge variant="destructive" title={details(errors)}>
          {pluralize(errors.length, "error")}
        </Badge>
      )}
      {shadowed && (
        <Badge variant="warning" title={shadowed.message}>
          Shadowed by earlier rules
        </Badge>
      )}
      {unreachable && (
        <Badge variant="warning" title={unreachable.message}>
          Cannot match
        </Badge>
      )}
      {otherWarnings.length > 0 && (
        <Badge variant="warning" title={details(otherWarnings)}>
          {pluralize(otherWarnings.length, "warning")}
        </Badge>
      )}
      {notes.length > 0 && (
        <Badge variant="outline" title={details(notes)}>
          {pluralize(notes.length, "analysis note")}
        </Badge>
      )}
    </>
  );
}

function BranchStateView({
  doc,
  stateId,
  state,
  catalog,
  stateIds,
  stateLabels,
  diagnostics,
  evaluationResult,
  advancedMode,
  readOnly,
  onChangeDocument,
  onRequestDeleteRule,
  focusedRuleId,
  onSelectRule,
}: {
  doc: LogicDocument;
  stateId: string;
  state: BranchStateNode;
  catalog: FactCatalog;
  stateIds: readonly string[];
  stateLabels: Readonly<Record<string, string>>;
  diagnostics: readonly StaticDiagnostic[];
  evaluationResult?: EvaluationResult | null;
  clock?: { nowIso: string; timezone: string };
  advancedMode: boolean;
  readOnly: boolean;
  onChangeDocument: (next: LogicDocument) => void;
  onRequestDeleteRule?: (ruleId: string, label: string) => void;
  focusedRuleId?: string | null;
  onSelectRule?: (ruleId: string) => void;
}): React.JSX.Element {
  const uid = React.useId();
  const [viewMode, setViewMode] = React.useState<RuleViewMode>("plain");
  const effectiveMode: RuleViewMode = advancedMode ? viewMode : "plain";
  const pendingBranchRule = React.useRef<string | undefined>(undefined);
  const pendingInspectorFocus = React.useRef<{
    ruleId: string;
    section: "when" | "then";
  } | null>(null);
  const [draggedRuleId, setDraggedRuleId] = React.useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = React.useState<string | null>(null);
  const [reorderMessage, setReorderMessage] = React.useState("");
  const [openRuleIds, setOpenRuleIds] = useOpenRuleIds(
    `${doc.id}::${stateId}`,
    focusedRuleId,
  );
  const [rawJsonRuleIds, setRawJsonRuleIds] = React.useState<Set<string>>(
    () => new Set(),
  );
  const toggleRawJsonRule = React.useCallback((key: string) => {
    setRawJsonRuleIds((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const condOpts = {
    style: advancedMode ? ("technical" as const) : ("plain" as const),
  };

  const traceInfo = React.useMemo(
    () => extractTraceChipsForState(evaluationResult?.trace, stateId, state),
    [evaluationResult?.trace, stateId, state],
  );
  const selectedRule =
    state.rules.find((rule) => rule.id === openRuleIds.at(-1)) ??
    state.rules[0];
  const selectedRuleIndex = selectedRule
    ? state.rules.indexOf(selectedRule)
    : -1;
  const winningRule = traceInfo.chips.find((chip) => chip.status === "matched");
  const labelForRule = (rule: BranchRule, index: number) =>
    rule.label ?? (advancedMode ? rule.id : `Rule ${index + 1}`);
  const diagnosticsForRule = (ruleId: string) =>
    diagnostics.filter(
      (diagnostic) =>
        diagnostic.stateId === stateId && diagnostic.ruleId === ruleId,
    );

  const selectRule = (ruleId: string) => {
    setOpenRuleIds([ruleId]);
    onSelectRule?.(ruleId);
  };
  const editRuleSection = (ruleId: string, section: "when" | "then") => {
    pendingInspectorFocus.current = { ruleId, section };
    selectRule(ruleId);
  };
  const focusRuleSection = (
    element: HTMLDivElement | null,
    ruleId: string,
    section: "when" | "then",
  ) => {
    if (
      element &&
      pendingInspectorFocus.current?.ruleId === ruleId &&
      pendingInspectorFocus.current?.section === section
    ) {
      pendingInspectorFocus.current = null;
      element.focus();
    }
  };

  const moveRule = (ruleId: string, toIndex: number) => {
    const fromIndex = state.rules.findIndex((rule) => rule.id === ruleId);
    const rule = state.rules[fromIndex];
    if (
      !rule ||
      toIndex === fromIndex ||
      toIndex < 0 ||
      toIndex >= state.rules.length
    ) {
      return;
    }
    const rules = state.rules.filter((candidate) => candidate.id !== ruleId);
    rules.splice(toIndex, 0, rule);
    onChangeDocument(updateState(doc, stateId, { ...state, rules }));
    selectRule(ruleId);
    setReorderMessage(
      `${labelForRule(rule, fromIndex)} moved to priority ${toIndex + 1}.`,
    );
  };

  const clearDrag = () => {
    setDraggedRuleId(null);
    setDropTargetId(null);
  };

  const renderRuleEditor = (rule: BranchRule, index: number) => {
    const ruleTitle = labelForRule(rule, index);
    const ruleName = advancedMode ? rule.id : index + 1;
    const declaredKeys = collectDeclaredOutputKeys(
      doc,
      rule.output,
      rule.outputExpressions,
      doc.logic.states[rule.target],
    );
    const updateRule = (patch: Partial<BranchRule>) =>
      onChangeDocument(updateBranchRule(doc, stateId, rule.id, patch));
    const findings = diagnosticsForRule(rule.id);
    const wasSkipped = traceInfo.chips.some(
      (chip) => chip.id === rule.id && chip.status === "skipped",
    );
    return (
      <>
        {wasSkipped && winningRule && (
          <p className="rounded-md border border-border bg-muted/30 px-2.5 py-2 text-xs">
            {winningRule.label} applied first. This rule was not reached in the
            selected scenario.
          </p>
        )}
        {findings.map(({ code, message, severity }) => (
          <p
            key={`${code}:${message}`}
            className={cn(
              "rounded-md border border-border px-2.5 py-2 text-xs",
              severity === "error" && "border-danger/40 text-danger-foreground",
              severity === "warn" &&
                "border-warning/40 text-warning-foreground",
            )}
          >
            {message}
          </p>
        ))}
        <div className="flex flex-wrap items-end gap-2">
          <div className="grid gap-1 text-xs text-muted-foreground">
            <Label htmlFor={`${uid}-${rule.id}-name`}>Rule name</Label>
            <Input
              id={`${uid}-${rule.id}-name`}
              aria-label={`Rule ${ruleName} label`}
              value={rule.label ?? ""}
              placeholder="Rule name"
              disabled={readOnly}
              onChange={(event) =>
                updateRule({ label: event.target.value || undefined })
              }
              className="h-8 w-44 text-xs"
            />
          </div>
          <div className="flex min-h-8 items-center gap-2 text-xs">
            <Switch
              id={`${uid}-${rule.id}-enabled`}
              aria-label={`Enable rule ${ruleName}`}
              checked={rule.enabled !== false}
              disabled={readOnly}
              onCheckedChange={(enabled) => updateRule({ enabled })}
            />
            <Label htmlFor={`${uid}-${rule.id}-enabled`}>Enabled</Label>
          </div>
          {advancedMode && (
            <Badge variant="outline" className="mb-1 font-mono text-[11px]">
              {rule.id}
            </Badge>
          )}
        </div>
        <div className="grid gap-1 text-xs text-muted-foreground">
          Next step
          <StateTargetSelect
            ariaLabel={`Target for rule ${ruleName}`}
            value={rule.target}
            stateIds={stateIds}
            stateLabels={stateLabels}
            advancedMode={advancedMode}
            readOnly={readOnly}
            onChange={(target) => {
              if (target) updateRule({ target });
            }}
          />
        </div>
        <div
          tabIndex={readOnly ? undefined : -1}
          ref={(element) => focusRuleSection(element, rule.id, "when")}
          className="grid gap-1.5"
        >
          <h4 className="text-xs font-semibold">When</h4>
          <ConditionBuilder
            value={rule.when}
            catalog={catalog}
            derivedFacts={doc.logic.variables.derived}
            advancedMode={advancedMode}
            readOnly={readOnly}
            onChange={(when) => updateRule({ when })}
          />
        </div>
        <div
          tabIndex={readOnly ? undefined : -1}
          ref={(element) => focusRuleSection(element, rule.id, "then")}
        >
          <SchemaBackedOutputEditor
            title="Then"
            doc={doc}
            catalog={catalog}
            declaredKeys={declaredKeys}
            output={rule.output}
            outputExpressions={rule.outputExpressions}
            advancedMode={advancedMode}
            readOnly={readOnly}
            onChangeOutput={(output) => updateRule({ output })}
            onChangeOutputExpressions={(outputExpressions) =>
              updateRule({ outputExpressions })
            }
          />
        </div>
        {advancedMode && (
          <RawRuleJsonToggle
            ruleKey={`br:${stateId}:${rule.id}`}
            label={ruleTitle}
            payload={{
              when: rule.when,
              output: rule.output ?? {},
              outputExpressions: rule.outputExpressions ?? {},
            }}
            openKeys={rawJsonRuleIds}
            onToggle={toggleRawJsonRule}
          />
        )}
        {!readOnly && onRequestDeleteRule && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="self-start border-danger/40 text-danger-foreground hover:bg-danger/10"
            onClick={() => onRequestDeleteRule(rule.id, ruleTitle)}
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
            Delete rule
          </Button>
        )}
      </>
    );
  };

  const defaultTargetNode = doc.logic.states[state.defaultTarget];
  const defaultDeclaredKeys = collectDeclaredOutputKeys(
    doc,
    state.defaultOutput,
    state.defaultOutputExpressions,
    defaultTargetNode,
  );

  return (
    <div
      key={stateId}
      className="flex flex-col gap-3 [container-type:inline-size]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
          <span className="font-semibold">
            {pluralize(state.rules.length, "rule")}
          </span>
          <span className="text-muted-foreground">
            First matching rule wins
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {advancedMode && readOnly && (
            <RuleViewerModeSwitch mode={viewMode} onChange={setViewMode} />
          )}
          {advancedMode && !readOnly && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-pressed={viewMode === "json"}
              onClick={() =>
                setViewMode(viewMode === "json" ? "plain" : "json")
              }
            >
              {viewMode === "json" ? "Show decision table" : "View JSON"}
            </Button>
          )}
          {!readOnly && state.rules.length >= 1 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2.5 text-xs"
              onClick={() =>
                onChangeDocument(
                  convertBranchToOutcomeChain(doc, stateId, {
                    outcomeKey: "outcome",
                  }),
                )
              }
            >
              Convert to Outcome Chain
            </Button>
          )}
          {!readOnly && (
            <Button
              type="button"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => {
                const nextDocument = addBranchRule(doc, stateId);
                const nextState = nextDocument.logic.states[stateId];
                const ruleId =
                  nextState?.kind === "branch"
                    ? nextState.rules.at(-1)?.id
                    : undefined;
                if (ruleId) {
                  pendingBranchRule.current = ruleId;
                  setViewMode("plain");
                  selectRule(ruleId);
                }
                onChangeDocument(nextDocument);
              }}
            >
              <Plus className="mr-1 h-3.5 w-3.5" />
              Add Rule
            </Button>
          )}
        </div>
      </div>

      {effectiveMode === "json" && (
        <RuleChipStrip chips={traceInfo.chips} advancedMode={advancedMode} />
      )}

      {effectiveMode === "json" && advancedMode ? (
        <div className="space-y-3">
          <JsonRecordInput
            label="Branch rules JSON (read-only preview)"
            value={{ rules: state.rules, defaultTarget: state.defaultTarget }}
            readOnly
            rows={12}
            onChange={() => {}}
          />
          <JsonRecordInput
            label="Default Output"
            value={state.defaultOutput}
            readOnly={readOnly}
            onChange={(defaultOutput) =>
              onChangeDocument(
                updateState(doc, stateId, { ...state, defaultOutput }),
              )
            }
          />
          {(!readOnly || state.defaultOutputExpressions) && (
            <OutputExpressionsInput
              label="Computed default output"
              value={state.defaultOutputExpressions}
              readOnly={readOnly}
              onChange={(defaultOutputExpressions) =>
                onChangeDocument(
                  updateState(doc, stateId, {
                    ...state,
                    defaultOutputExpressions,
                  }),
                )
              }
            />
          )}
        </div>
      ) : !readOnly ? (
        <div className="grid min-w-0 gap-3 [@container(min-width:52rem)]:grid-cols-[minmax(0,1.7fr)_minmax(18rem,1fr)]">
          <div className="min-w-0 self-start rounded-md border border-border">
            <Table
              aria-label="Rule priority and outcomes"
              className="min-w-[32rem] table-fixed text-xs"
            >
              <TableHeader className="bg-muted/30">
                <TableRow>
                  <TableHead scope="col" className="w-24">
                    Priority
                  </TableHead>
                  <TableHead scope="col" className="w-[36%]">
                    When
                  </TableHead>
                  <TableHead scope="col">Then</TableHead>
                  <TableHead scope="col" className="w-[22%]">
                    Source
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {state.rules.flatMap((rule, index) => {
                  const groupLabel =
                    typeof rule.meta?.group === "string" &&
                    rule.meta.group.trim()
                      ? rule.meta.group.trim()
                      : null;
                  const prevRule = index > 0 ? state.rules[index - 1] : null;
                  const prevGroupLabel =
                    prevRule &&
                    typeof prevRule.meta?.group === "string" &&
                    prevRule.meta.group.trim()
                      ? prevRule.meta.group.trim()
                      : null;
                  const showBandDivider =
                    groupLabel !== null && groupLabel !== prevGroupLabel;
                  const title = labelForRule(rule, index);
                  const source = getMetaSource(rule);
                  const outcome = describeRuleOutcome({
                    doc,
                    catalog,
                    staticOutput: rule.output,
                    outputExpressions: rule.outputExpressions,
                    targetStateId: rule.target,
                    advancedMode,
                  });
                  const status = traceInfo.chips.find(
                    (chip) => chip.id === rule.id,
                  )?.status;
                  const outputKeys = collectDeclaredOutputKeys(
                    doc,
                    rule.output,
                    rule.outputExpressions,
                    doc.logic.states[rule.target],
                  );
                  const dayAdjustments = Object.entries(
                    rule.outputExpressions ?? {},
                  ).flatMap(([key, expression]) =>
                    isFixedDayAdjustment(expression) &&
                    !isForbiddenObjectKey(key) &&
                    !isDiagnosticOutputKey(key, outputKeys, catalog)
                      ? [{ key, expression }]
                      : [],
                  );
                  const findings = diagnosticsForRule(rule.id);
                  const isSelected = selectedRule?.id === rule.id;
                  const bandRow = showBandDivider ? (
                    <TableRow
                      key={`__band_${index}_${groupLabel}`}
                      className="bg-muted/35 hover:bg-muted/35"
                      data-testid="precedence-band-divider"
                    >
                      <TableCell
                        colSpan={4}
                        className="px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"
                      >
                        {groupLabel}
                      </TableCell>
                    </TableRow>
                  ) : null;
                  const ruleRow = (
                    <TableRow
                      key={rule.id}
                      data-state={isSelected ? "selected" : undefined}
                      onDragOver={(event) => {
                        if (!draggedRuleId) return;
                        if (draggedRuleId === rule.id) {
                          setDropTargetId(null);
                          return;
                        }
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "move";
                        setDropTargetId(rule.id);
                      }}
                      onDrop={(event) => {
                        if (!draggedRuleId) return;
                        event.preventDefault();
                        moveRule(draggedRuleId, index);
                        clearDrag();
                      }}
                      className={cn(
                        "group",
                        isSelected && "ring-1 ring-inset ring-primary/60",
                        dropTargetId === rule.id &&
                          "bg-primary/15 ring-2 ring-inset ring-primary",
                        draggedRuleId === rule.id && "opacity-60",
                      )}
                    >
                      <TableCell className="p-2 align-top">
                        <span className="flex items-center gap-0.5">
                          <span
                            draggable={state.rules.length > 1}
                            onDragStart={(event) => {
                              event.dataTransfer.effectAllowed = "move";
                              event.dataTransfer.setData("text/plain", rule.id);
                              setDraggedRuleId(rule.id);
                            }}
                            onDragEnd={clearDrag}
                            title="Drag to change priority"
                            className="cursor-grab text-muted-foreground active:cursor-grabbing"
                          >
                            <GripVertical
                              className="size-4"
                              aria-hidden="true"
                            />
                          </span>
                          <span className="min-w-3 text-center tabular-nums">
                            {index + 1}
                          </span>
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            className="size-6"
                            aria-label={`Move ${title} earlier`}
                            disabled={index === 0}
                            onClick={() => moveRule(rule.id, index - 1)}
                          >
                            <ArrowUp className="size-3.5" aria-hidden="true" />
                          </Button>
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            className="size-6"
                            aria-label={`Move ${title} later`}
                            disabled={index === state.rules.length - 1}
                            onClick={() => moveRule(rule.id, index + 1)}
                          >
                            <ArrowDown
                              className="size-3.5"
                              aria-hidden="true"
                            />
                          </Button>
                        </span>
                      </TableCell>
                      <TableCell className="p-2 align-top">
                        <button
                          type="button"
                          aria-label={`Edit rule ${title}`}
                          aria-pressed={isSelected}
                          aria-controls={`${uid}-inspector`}
                          onClick={() => editRuleSection(rule.id, "when")}
                          ref={(element) => {
                            if (
                              element &&
                              rule.id === pendingBranchRule.current
                            ) {
                              pendingBranchRule.current = undefined;
                              element.focus();
                            }
                          }}
                          className="grid w-full gap-1 rounded-md p-1 text-left hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <span className="flex items-start gap-1.5 font-semibold">
                            <span className="break-words">{title}</span>
                          </span>
                          <span className="text-muted-foreground [overflow-wrap:anywhere]">
                            {describeConditionNode(
                              rule.when,
                              catalog,
                              condOpts,
                            )}
                          </span>
                          <span className="flex items-center gap-1 font-medium text-primary">
                            <Pencil className="size-3" aria-hidden="true" />
                            Edit rule
                          </span>
                        </button>
                        <div className="flex flex-wrap gap-1 px-1">
                          {isSelected && (
                            <Badge variant="outline">Selected</Badge>
                          )}
                          <BranchRuleScenarioBadge
                            status={status}
                            enabled={rule.enabled !== false}
                            evaluated={Boolean(evaluationResult)}
                          />
                          <BranchRuleDiagnosticBadges findings={findings} />
                        </div>
                      </TableCell>
                      <TableCell className="p-2 align-top">
                        <button
                          type="button"
                          aria-label={`Edit outcome for ${title}`}
                          aria-controls={`${uid}-inspector`}
                          onClick={() => editRuleSection(rule.id, "then")}
                          className="w-full rounded-md p-1 text-left [overflow-wrap:anywhere] hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {outcome.summarySentence}
                        </button>
                        {dayAdjustments.map(({ key, expression }) => (
                          <div
                            key={key}
                            className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 px-1 text-muted-foreground"
                          >
                            <span>
                              {dayAdjustments.length > 1
                                ? formatOutputLabel(key, doc, catalog)
                                : "Adjust by"}
                            </span>
                            <DayAdjustmentInput
                              expression={expression}
                              label={`${formatOutputLabel(key, doc, catalog)} day adjustment for ${title}`}
                              onCommit={(next) => {
                                onChangeDocument(
                                  updateBranchRule(doc, stateId, rule.id, {
                                    outputExpressions: {
                                      ...rule.outputExpressions,
                                      [key]: next,
                                    },
                                  }),
                                );
                                selectRule(rule.id);
                              }}
                            />
                            <span>days</span>
                          </div>
                        ))}
                      </TableCell>
                      <TableCell className="p-2 align-top [overflow-wrap:anywhere]">
                        {source ? (
                          <SourceAnchor source={source} />
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                  return bandRow ? [bandRow, ruleRow] : [ruleRow];
                })}
                {state.rules.length === 0 && (
                  <TableRow>
                    <TableCell
                      colSpan={4}
                      className="p-3 text-muted-foreground"
                    >
                      Add a rule to define when this step should produce an
                      outcome.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
            <output className="sr-only">{reorderMessage}</output>
          </div>
          {selectedRule && (
            <section
              id={`${uid}-inspector`}
              aria-labelledby={`${uid}-inspector-title`}
              className="grid min-w-0 content-start gap-3 rounded-md border border-border bg-card p-3"
            >
              <h3
                id={`${uid}-inspector-title`}
                className="text-sm font-semibold"
              >
                {labelForRule(selectedRule, selectedRuleIndex)}
              </h3>
              {renderRuleEditor(selectedRule, selectedRuleIndex)}
            </section>
          )}
        </div>
      ) : effectiveMode === "table" && advancedMode ? (
        <div className="rounded-md border border-border">
          <Table className="text-xs">
            <TableHeader>
              <TableRow>
                <TableHead className="w-10 px-2">#</TableHead>
                <TableHead className="px-2">Rule</TableHead>
                <TableHead className="px-2">Status</TableHead>
                <TableHead className="px-2">Condition (When)</TableHead>
                <TableHead className="px-2">Outcome & Formula</TableHead>
                <TableHead className="px-2">Target</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {state.rules.flatMap((rule: BranchRule, idx) => {
                const groupLabel =
                  typeof rule.meta?.group === "string" && rule.meta.group.trim()
                    ? rule.meta.group.trim()
                    : null;
                const prevRule = idx > 0 ? state.rules[idx - 1] : null;
                const prevGroupLabel =
                  prevRule &&
                  typeof prevRule.meta?.group === "string" &&
                  prevRule.meta.group.trim()
                    ? prevRule.meta.group.trim()
                    : null;
                const showBandDivider =
                  groupLabel !== null && groupLabel !== prevGroupLabel;
                const outcome = describeRuleOutcome({
                  doc,
                  catalog,
                  staticOutput: rule.output,
                  outputExpressions: rule.outputExpressions,
                  targetStateId: rule.target,
                  advancedMode,
                });
                const ruleSource = getMetaSource(rule);
                const ruleTitle = rule.label ?? rule.id;
                const chip = traceInfo.chips.find((c) => c.id === rule.id);
                const bandRow = showBandDivider ? (
                  <TableRow
                    key={`__band_${idx}_${groupLabel}`}
                    className="bg-muted/35 hover:bg-muted/35"
                    data-testid="precedence-band-divider"
                  >
                    <TableCell
                      colSpan={6}
                      className="px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"
                    >
                      {groupLabel}
                    </TableCell>
                  </TableRow>
                ) : null;
                const ruleRow = (
                  <TableRow
                    key={rule.id}
                    className={cn(
                      rule.enabled === false && "opacity-50",
                      chip?.status === "matched" && "bg-success/10",
                      focusedRuleId === rule.id &&
                        "bg-primary/10 ring-1 ring-inset ring-primary",
                    )}
                  >
                    <TableCell className="p-2 align-top font-mono tabular-nums text-muted-foreground">
                      {idx + 1}
                    </TableCell>
                    <TableCell className="p-2 align-top">
                      <div className="flex flex-wrap items-center gap-1 font-medium">
                        {onSelectRule ? (
                          <button
                            type="button"
                            aria-pressed={focusedRuleId === rule.id}
                            className="rounded hover:underline"
                            onClick={() => onSelectRule(rule.id)}
                          >
                            {ruleTitle}
                          </button>
                        ) : (
                          <span>{ruleTitle}</span>
                        )}
                        {ruleSource && <SourceAnchor source={ruleSource} />}
                      </div>
                      {rule.label && (
                        <div className="font-mono text-[10px] text-muted-foreground">
                          {rule.id}
                        </div>
                      )}
                      {advancedMode && (
                        <div className="mt-1.5">
                          <RawRuleJsonToggle
                            ruleKey={`br-tbl:${stateId}:${rule.id}`}
                            label={ruleTitle}
                            payload={{
                              when: rule.when,
                              output: rule.output ?? {},
                              outputExpressions: rule.outputExpressions ?? {},
                            }}
                            openKeys={rawJsonRuleIds}
                            onToggle={toggleRawJsonRule}
                          />
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="p-2 align-top">
                      <div className="flex flex-wrap gap-1">
                        <BranchRuleScenarioBadge
                          status={chip?.status}
                          enabled={rule.enabled !== false}
                          evaluated={Boolean(evaluationResult)}
                        />
                        <BranchRuleDiagnosticBadges
                          findings={diagnosticsForRule(rule.id)}
                        />
                      </div>
                    </TableCell>
                    <TableCell className="p-2 align-top [overflow-wrap:anywhere]">
                      {describeConditionNode(rule.when, catalog, condOpts)}
                    </TableCell>
                    <TableCell className="p-2 align-top [overflow-wrap:anywhere]">
                      {outcome.summarySentence}
                    </TableCell>
                    <TableCell className="p-2 align-top font-mono text-[11px]">
                      {rule.target}
                    </TableCell>
                  </TableRow>
                );
                return bandRow ? [bandRow, ruleRow] : [ruleRow];
              })}
              <TableRow>
                <TableCell className="p-2 align-top text-muted-foreground">
                  —
                </TableCell>
                <TableCell className="p-2 align-top font-medium">
                  Fallback
                </TableCell>
                <TableCell className="p-2 align-top">
                  <Badge variant="outline" className="text-[10px]">
                    Default
                  </Badge>
                </TableCell>
                <TableCell className="p-2 align-top text-muted-foreground">
                  Otherwise
                </TableCell>
                <TableCell className="p-2 align-top [overflow-wrap:anywhere]">
                  {
                    describeRuleOutcome({
                      doc,
                      catalog,
                      staticOutput: state.defaultOutput,
                      outputExpressions: state.defaultOutputExpressions,
                      targetStateId: state.defaultTarget,
                      advancedMode,
                    }).summarySentence
                  }
                </TableCell>
                <TableCell className="p-2 align-top font-mono text-[11px]">
                  {state.defaultTarget}
                </TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </div>
      ) : (
        <Accordion
          type="multiple"
          value={openRuleIds}
          onValueChange={setOpenRuleIds}
          className="grid gap-2"
        >
          {state.rules.flatMap((rule, index) => {
            const groupLabel =
              typeof rule.meta?.group === "string" && rule.meta.group.trim()
                ? rule.meta.group.trim()
                : null;
            const prevRule = index > 0 ? state.rules[index - 1] : null;
            const prevGroupLabel =
              prevRule &&
              typeof prevRule.meta?.group === "string" &&
              prevRule.meta.group.trim()
                ? prevRule.meta.group.trim()
                : null;
            const showBandDivider =
              groupLabel !== null && groupLabel !== prevGroupLabel;
            const outcomeInfo = describeRuleOutcome({
              doc,
              catalog,
              staticOutput: rule.output,
              outputExpressions: rule.outputExpressions,
              targetStateId: rule.target,
              advancedMode,
            });
            const ruleSource = getMetaSource(rule);
            const ruleTitle =
              rule.label ?? (advancedMode ? rule.id : `Rule ${index + 1}`);
            const isMatched = traceInfo.matchedId === rule.id;
            const status = traceInfo.chips.find(
              (chip) => chip.id === rule.id,
            )?.status;
            const whyItems = outcomeInfo.items.filter((i) => i.whyText);
            const bandHeader = showBandDivider ? (
              <div
                key={`__band_${index}_${groupLabel}`}
                className="px-1 pt-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"
                data-testid="precedence-band-divider"
              >
                {groupLabel}
              </div>
            ) : null;
            const ruleItem = (
              <AccordionItem
                key={rule.id}
                value={rule.id}
                className={cn(
                  "min-w-0 rounded-md border bg-card",
                  rule.enabled === false && "opacity-50",
                  isMatched && "border-success/50 bg-success/5",
                  focusedRuleId === rule.id &&
                    "border-primary ring-1 ring-primary",
                )}
              >
                <AccordionTrigger
                  aria-current={focusedRuleId === rule.id || undefined}
                  onClick={() => {
                    if (!openRuleIds.includes(rule.id)) onSelectRule?.(rule.id);
                  }}
                  ref={(element) => {
                    if (element && rule.id === pendingBranchRule.current) {
                      pendingBranchRule.current = undefined;
                      element.focus();
                    }
                  }}
                  className="grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 rounded-md px-3 py-2.5 text-xs hover:bg-muted/50 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:grid-cols-[2rem_minmax(0,1fr)_minmax(10rem,1fr)_auto] [&>svg]:col-start-3 [&>svg]:row-start-1 sm:[&>svg]:col-start-4"
                >
                  <span
                    aria-label={`Priority ${index + 1}`}
                    className="pt-0.5 font-mono tabular-nums text-muted-foreground"
                  >
                    {index + 1}
                  </span>
                  <span className="min-w-0 break-words">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">
                        {ruleTitle}
                      </span>
                      {advancedMode && rule.label && (
                        <Badge
                          variant="outline"
                          className="font-mono text-[10px]"
                        >
                          {rule.id}
                        </Badge>
                      )}
                      {ruleSource && <SourceAnchor source={ruleSource} />}
                      <BranchRuleScenarioBadge
                        status={status}
                        enabled={rule.enabled !== false}
                        evaluated={Boolean(evaluationResult)}
                      />
                      <BranchRuleDiagnosticBadges
                        findings={diagnosticsForRule(rule.id)}
                      />
                    </span>
                    <span className="mt-0.5 block text-muted-foreground">
                      When {describeConditionNode(rule.when, catalog, condOpts)}
                    </span>
                  </span>
                  <span className="col-start-2 row-start-2 min-w-0 break-words text-muted-foreground sm:col-start-3 sm:row-start-1 sm:pt-0.5">
                    <span className="font-medium text-foreground">
                      {outcomeInfo.summarySentence}
                    </span>
                    {whyItems.length > 0 && (
                      <span className="mt-0.5 block text-[11px] text-muted-foreground">
                        {whyItems.every((i) => i.isDateExpr)
                          ? "Why this date"
                          : "How this is calculated"}
                        : {whyItems.map((i) => i.whyText).join("; ")}
                      </span>
                    )}
                  </span>
                </AccordionTrigger>

                <AccordionContent
                  forceMount
                  style={
                    openRuleIds.includes(rule.id)
                      ? undefined
                      : { display: "none" }
                  }
                  className="flex flex-col gap-2.5 border-t p-3"
                >
                  {renderRuleEditor(rule, index)}
                </AccordionContent>
              </AccordionItem>
            );
            return bandHeader ? [bandHeader, ruleItem] : [ruleItem];
          })}
        </Accordion>
      )}

      <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/20 p-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Label htmlFor={`${uid}-branch-default`} className="text-[11px]">
            Otherwise use
          </Label>
          <StateTargetSelect
            id={`${uid}-branch-default`}
            value={state.defaultTarget}
            stateIds={stateIds}
            stateLabels={stateLabels}
            advancedMode={advancedMode}
            readOnly={readOnly}
            onChange={(defaultTarget) => {
              if (!defaultTarget) return;
              onChangeDocument(
                updateState(doc, stateId, { ...state, defaultTarget }),
              );
            }}
          />
        </div>
        {(!readOnly ||
          state.defaultOutput ||
          state.defaultOutputExpressions) && (
          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-auto gap-1 px-1 py-1 text-xs [&[data-state=open]>svg]:rotate-180"
              >
                <ChevronDown aria-hidden="true" />
                Fallback output
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent
              forceMount
              className="mt-2 data-[state=closed]:hidden"
            >
              <SchemaBackedOutputEditor
                title="Fallback output"
                doc={doc}
                catalog={catalog}
                declaredKeys={defaultDeclaredKeys}
                output={state.defaultOutput}
                outputExpressions={state.defaultOutputExpressions}
                advancedMode={advancedMode}
                readOnly={readOnly}
                onChangeOutput={(defaultOutput) =>
                  onChangeDocument(
                    updateState(doc, stateId, { ...state, defaultOutput }),
                  )
                }
                onChangeOutputExpressions={(defaultOutputExpressions) =>
                  onChangeDocument(
                    updateState(doc, stateId, {
                      ...state,
                      defaultOutputExpressions,
                    }),
                  )
                }
              />
            </CollapsibleContent>
          </Collapsible>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Main RuleMatrixEditor Component
// ============================================================================

export interface RuleMatrixEditorProps {
  doc: LogicDocument;
  stateId: string | null;
  catalog: FactCatalog;
  onChangeDocument: (next: LogicDocument) => void;
  diagnostics?: readonly StaticDiagnostic[];
  coverage?: CoverageReport | null;
  availableSubflows?: LogicStudioProps["availableSubflows"];
  subflows?: LogicStudioProps["subflows"];
  evaluationResult?: EvaluationResult | null;
  clock?: { nowIso: string; timezone: string };
  advancedMode?: boolean;
  onOpenSubflow?: LogicStudioProps["onOpenSubflow"];
  onSelectState?: (stateId: string) => void;
  focusedRuleId?: string | null;
  onSelectRule?: (ruleId: string) => void;
  readOnly?: boolean;
  activeView?: string;
  bulkResults?: readonly EvaluationResult[];
  className?: string;
}

/**
 * Inspector & editor for flow rules and states:
 * supports composite master step overview, Plain English / Compact Table / Raw JSON
 * modes, schema-backed output forms, `SubflowInputMap`, and child version diffing.
 */
export function RuleMatrixEditor({
  doc,
  stateId,
  catalog,
  onChangeDocument,
  diagnostics = [],
  coverage = null,
  availableSubflows = [],
  subflows,
  evaluationResult = null,
  clock,
  advancedMode = false,
  onOpenSubflow,
  onSelectState,
  focusedRuleId,
  onSelectRule,
  readOnly = false,
  activeView,
  bulkResults,
  className,
}: RuleMatrixEditorProps): React.JSX.Element {
  const uid = React.useId();
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const cancelDeleteRef = React.useRef<HTMLButtonElement>(null);
  const [pendingRuleDelete, setPendingRuleDelete] =
    React.useState<PendingRuleDelete | null>(null);
  const [lastDeletion, setLastDeletion] = React.useState<{
    result: LogicDocument;
    label: string;
  } | null>(null);
  const cancelRuleDeleteRef = React.useRef<HTMLButtonElement>(null);
  const commitDeletion = (result: LogicDocument, label: string) => {
    setLastDeletion({ result, label });
    onChangeDocument(result);
  };
  const currentScopeKey = `${doc.id}::${stateId ?? ""}`;
  const [allStepsScopeKey, setAllStepsScopeKey] = React.useState<string | null>(
    null,
  );
  const forceAllSteps = allStepsScopeKey === currentScopeKey;

  const contractSummary = React.useMemo(
    () => summarizeFlowContract(doc, catalog, subflows),
    [doc, catalog, subflows],
  );

  const stateIds = Object.keys(doc.logic.states);
  const stateLabels = React.useMemo(() => {
    const map: Record<string, string> = {};
    for (const sid of Object.keys(doc.logic.states)) {
      map[sid] = formatStateLabel(sid, doc);
    }
    return map;
  }, [doc]);

  // Show composite master rules list when composite and stateId === null (or user toggled "View all steps")
  const showCompositeOverview =
    contractSummary.isComposite && (stateId === null || forceAllSteps);

  if (showCompositeOverview) {
    return (
      <CompositeMasterRulesView
        doc={doc}
        catalog={catalog}
        subflows={subflows}
        evaluationResult={evaluationResult}
        clock={clock}
        advancedMode={advancedMode}
        onOpenSubflow={onOpenSubflow}
        onSelectStep={(sid) => {
          setAllStepsScopeKey(null);
          onSelectState?.(sid);
        }}
        className={className}
      />
    );
  }

  const resolvedStateId =
    stateId && Object.hasOwn(doc.logic.states, stateId)
      ? stateId
      : doc.logic.initialState;
  const state: LogicStateNode | undefined = doc.logic.states[resolvedStateId];

  if (!state) {
    return (
      <Card className={className}>
        <CardContent className="p-4 text-xs text-muted-foreground">
          Select a calculation step to inspect its rules.
        </CardContent>
      </Card>
    );
  }

  const catalogFactIds = Object.keys(catalog.facts).sort();
  const firstFact = catalogFactIds[0] ?? "req.value";
  const computeMap = collectComputeExpressionMap(doc);

  const renderStateSpecificBody = () => {
    if (activeView === "pivotGrid2D" && state.kind === "decisionTable") {
      const activeStep = evaluationResult?.trace.steps.find(
        (step) => step.stateId === resolvedStateId,
      );
      return (
        <PivotGrid2DLens
          state={state}
          catalog={catalog}
          traceStep={activeStep}
          onChangeState={(nextState) =>
            onChangeDocument(updateState(doc, resolvedStateId, nextState))
          }
          readOnly={readOnly}
          advancedMode={advancedMode}
        />
      );
    }
    if (activeView === "lifecycleMatrix") {
      return (
        <LifecycleMatrixLens
          doc={doc}
          evalResult={evaluationResult ?? undefined}
          readOnly={readOnly}
          advancedMode={advancedMode}
        />
      );
    }
    if (activeView === "scorecard") {
      return (
        <ScorecardLens
          doc={doc}
          evalResult={evaluationResult ?? undefined}
          catalog={catalog}
          advancedMode={advancedMode}
        />
      );
    }
    if (activeView === "waterfall" || activeView === "gatekeeperFunnel") {
      return (
        <WaterfallAndFunnelLens
          doc={doc}
          mode={activeView}
          evalResult={evaluationResult ?? undefined}
          bulkResults={bulkResults}
          catalog={catalog}
          advancedMode={advancedMode}
        />
      );
    }
    if (activeView === "decisionTree") {
      return (
        <DecisionTreeLens
          doc={doc}
          rootStateId={resolvedStateId}
          trace={evaluationResult?.trace}
          onSelectState={onSelectState}
          advancedMode={advancedMode}
        />
      );
    }

    switch (state.kind) {
      case "decisionTable":
        return (
          <DecisionTableView
            doc={doc}
            stateId={resolvedStateId}
            table={state}
            catalog={catalog}
            stateIds={stateIds}
            stateLabels={stateLabels}
            diagnostics={diagnostics}
            coverage={coverage}
            evaluationResult={evaluationResult}
            focusedRuleId={focusedRuleId}
            onSelectRule={onSelectRule}
            clock={clock}
            advancedMode={advancedMode}
            readOnly={readOnly}
            onChangeDocument={onChangeDocument}
            onRequestDeleteRow={(itemId, label) =>
              setPendingRuleDelete({
                kind: "tableRow",
                stateId: resolvedStateId,
                itemId,
                label,
              })
            }
          />
        );

      case "branch":
        return (
          <BranchStateView
            doc={doc}
            stateId={resolvedStateId}
            state={state}
            catalog={catalog}
            stateIds={stateIds}
            stateLabels={stateLabels}
            diagnostics={diagnostics}
            evaluationResult={evaluationResult}
            focusedRuleId={focusedRuleId}
            onSelectRule={onSelectRule}
            clock={clock}
            advancedMode={advancedMode}
            readOnly={readOnly}
            onChangeDocument={onChangeDocument}
            onRequestDeleteRule={(itemId, label) =>
              setPendingRuleDelete({
                kind: "branchRule",
                stateId: resolvedStateId,
                itemId,
                label,
              })
            }
          />
        );

      case "compute":
        return (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold">
                {advancedMode
                  ? `Derived Assignments (${state.assignments.length})`
                  : `Helper calculations (${state.assignments.length})`}
              </span>
              {!readOnly && advancedMode && (
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  onClick={() => {
                    const id = generateUniqueId(
                      "assign",
                      state.assignments.map((a) => a.id),
                    );
                    onChangeDocument(
                      updateState(doc, resolvedStateId, {
                        ...state,
                        assignments: [
                          ...state.assignments,
                          {
                            id,
                            key: `derived.${id}`,
                            expr: { kind: "fact", fact: firstFact },
                          },
                        ],
                      }),
                    );
                  }}
                >
                  <Plus className="mr-1 h-3.5 w-3.5" />
                  Add Assignment
                </Button>
              )}
            </div>

            {state.assignments.map((assign, assignIdx) => {
              const plainLabel = formatFactLabel(assign.key, catalog);
              const plainFormula = describeDerivedExprPlain(
                assign.expr,
                catalog,
                computeMap,
                0,
                {
                  style: advancedMode ? "technical" : "plain",
                  outputDefs: doc.interface.outputDefs,
                },
              );
              const liveVal =
                evaluationResult?.derivedValues?.[assign.key] ??
                evaluationResult?.derivedValues?.[
                  assign.key.replace(/^derived\./, "")
                ];

              if (!advancedMode) {
                return (
                  <div
                    key={assign.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card p-2.5 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-medium text-foreground">
                        {assignIdx + 1}. {plainLabel}
                      </div>
                      <div className="text-muted-foreground">
                        Formula: {plainFormula}
                      </div>
                    </div>
                    {liveVal !== undefined && (
                      <Badge variant="outline" className="text-[11px]">
                        {formatFactDisplayValue(
                          liveVal,
                          assign.key,
                          catalog,
                          clock?.timezone ??
                            doc.timezone ??
                            catalog.defaultTimezone,
                        )}
                      </Badge>
                    )}
                  </div>
                );
              }

              return (
                <div
                  key={assign.id}
                  className="flex flex-col gap-2 rounded-md border border-border p-2.5"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline" className="font-mono text-[11px]">
                      {assign.id}
                    </Badge>
                    <Input
                      aria-label={`Assignment ${assign.id} key`}
                      value={assign.key}
                      disabled={readOnly}
                      onChange={(e) =>
                        onChangeDocument(
                          updateState(doc, resolvedStateId, {
                            ...state,
                            assignments: state.assignments.map((a) =>
                              a.id === assign.id
                                ? { ...a, key: e.target.value }
                                : a,
                            ),
                          }),
                        )
                      }
                      className="h-7 w-48 font-mono text-xs"
                    />
                    <Select
                      aria-label={`Assignment ${assign.id} expression kind`}
                      value={assign.expr.kind}
                      disabled={readOnly}
                      onChange={(e) =>
                        onChangeDocument(
                          updateState(doc, resolvedStateId, {
                            ...state,
                            assignments: state.assignments.map((a) =>
                              a.id === assign.id
                                ? {
                                    ...a,
                                    expr: defaultDerivedExpr(
                                      e.target.value as DerivedExpr["kind"],
                                      firstFact,
                                    ),
                                  }
                                : a,
                            ),
                          }),
                        )
                      }
                      className={SELECT_CLASS}
                    >
                      <option value="fact">fact</option>
                      <option value="const">const</option>
                      <option value="sum">sum</option>
                      <option value="weightedSum">weightedSum</option>
                      <option value="clamp">clamp</option>
                      <option value="coalesce">coalesce</option>
                      <option value="mapValue">mapValue</option>
                      <option value="dateDiff">dateDiff</option>
                      <option value="dateAdd">dateAdd</option>
                      <option value="nextWeekday">nextWeekday</option>
                      <option value="dateBoundary">dateBoundary</option>
                    </Select>

                    {assign.expr.kind === "fact" && (
                      <Input
                        aria-label={`Assignment ${assign.id} fact`}
                        value={assign.expr.fact}
                        disabled={readOnly}
                        onChange={(e) =>
                          onChangeDocument(
                            updateState(doc, resolvedStateId, {
                              ...state,
                              assignments: state.assignments.map((a) =>
                                a.id === assign.id
                                  ? {
                                      ...a,
                                      expr: {
                                        kind: "fact",
                                        fact: e.target.value,
                                      },
                                    }
                                  : a,
                              ),
                            }),
                          )
                        }
                        className="h-7 w-48 font-mono text-xs"
                      />
                    )}

                    {assign.expr.kind === "dateDiff" && (
                      <>
                        <Input
                          aria-label={`Assignment ${assign.id} date fact`}
                          value={assign.expr.fact}
                          disabled={readOnly}
                          onChange={(e) => {
                            if (assign.expr.kind !== "dateDiff") return;
                            const nextExpr: DerivedExpr = {
                              ...assign.expr,
                              fact: e.target.value,
                            };
                            onChangeDocument(
                              updateState(doc, resolvedStateId, {
                                ...state,
                                assignments: state.assignments.map((a) =>
                                  a.id === assign.id
                                    ? { ...a, expr: nextExpr }
                                    : a,
                                ),
                              }),
                            );
                          }}
                          className="h-7 w-44 font-mono text-xs"
                        />
                        <Select
                          aria-label={`Assignment ${assign.id} date unit`}
                          value={assign.expr.unit}
                          disabled={readOnly}
                          onChange={(e) => {
                            if (assign.expr.kind !== "dateDiff") return;
                            const nextExpr: DerivedExpr = {
                              ...assign.expr,
                              unit: e.target.value as DateOffsetUnit,
                            };
                            onChangeDocument(
                              updateState(doc, resolvedStateId, {
                                ...state,
                                assignments: state.assignments.map((a) =>
                                  a.id === assign.id
                                    ? { ...a, expr: nextExpr }
                                    : a,
                                ),
                              }),
                            );
                          }}
                          className={SELECT_CLASS}
                        >
                          <option value="calendarDays">calendarDays</option>
                          <option value="days">days</option>
                          <option value="hours">hours</option>
                        </Select>
                      </>
                    )}

                    {!readOnly && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="ml-auto h-7 px-1.5 text-destructive"
                        aria-label={`Remove assignment ${assign.id}`}
                        title={`Remove assignment ${assign.id}`}
                        onClick={() =>
                          onChangeDocument(
                            updateState(doc, resolvedStateId, {
                              ...state,
                              assignments: state.assignments.filter(
                                (a) => a.id !== assign.id,
                              ),
                            }),
                          )
                        }
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    )}
                  </div>

                  {assign.expr.kind !== "fact" &&
                    assign.expr.kind !== "dateDiff" && (
                      <DerivedExprJsonInput
                        ariaLabel={`Assignment ${assign.id} JSON`}
                        value={assign.expr}
                        readOnly={readOnly}
                        onChange={(nextExpr) =>
                          onChangeDocument(
                            updateState(doc, resolvedStateId, {
                              ...state,
                              assignments: state.assignments.map((a) =>
                                a.id === assign.id
                                  ? { ...a, expr: nextExpr }
                                  : a,
                              ),
                            }),
                          )
                        }
                      />
                    )}
                </div>
              );
            })}

            <div className="flex items-center gap-2">
              <Label htmlFor={`${uid}-compute-next`} className="text-[11px]">
                {advancedMode ? "Next State" : "Next step"}
              </Label>
              <StateTargetSelect
                id={`${uid}-compute-next`}
                value={state.next}
                stateIds={stateIds}
                stateLabels={stateLabels}
                advancedMode={advancedMode}
                readOnly={readOnly}
                onChange={(next) => {
                  if (!next) return;
                  onChangeDocument(
                    updateState(doc, resolvedStateId, { ...state, next }),
                  );
                }}
              />
            </div>
          </div>
        );

      case "step": {
        const defaultDeclaredKeys = collectDeclaredOutputKeys(
          doc,
          state.defaultOutput,
          state.defaultOutputExpressions,
        );
        return (
          <div className="flex flex-col gap-3">
            {advancedMode && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Label htmlFor={`${uid}-step-screen`} className="text-[11px]">
                    Screen ID
                  </Label>
                  <Input
                    id={`${uid}-step-screen`}
                    value={state.screen ?? ""}
                    disabled={readOnly}
                    placeholder="screen_name"
                    onChange={(e) =>
                      onChangeDocument(
                        updateState(doc, resolvedStateId, {
                          ...state,
                          screen: e.target.value || undefined,
                        }),
                      )
                    }
                    className="h-8 w-56 text-xs"
                  />
                </div>
                {!readOnly && (
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 px-2.5 text-xs"
                    onClick={() =>
                      onChangeDocument(addStepTransition(doc, resolvedStateId))
                    }
                  >
                    <Plus className="mr-1 h-3.5 w-3.5" />
                    Add Transition
                  </Button>
                )}
              </div>
            )}

            {state.transitions.map((tr) => {
              const trDeclaredKeys = collectDeclaredOutputKeys(
                doc,
                tr.output,
                tr.outputExpressions,
                doc.logic.states[tr.target],
              );
              if (!advancedMode) {
                return (
                  <div
                    key={tr.id}
                    className="flex flex-col gap-1.5 rounded-md border border-border bg-card p-3 text-xs"
                  >
                    <div className="font-medium text-foreground">
                      {tr.label ?? humanizeIdentifier(tr.event)}
                    </div>
                    {tr.when && (
                      <div className="text-muted-foreground">
                        When{" "}
                        {describeConditionNode(tr.when, catalog, {
                          style: "plain",
                        })}
                      </div>
                    )}
                    <div className="text-muted-foreground">
                      Next step:{" "}
                      <span className="font-medium text-foreground">
                        {getStateDisplayLabel(doc, tr.target, false)}
                      </span>
                    </div>
                  </div>
                );
              }
              return (
                <div
                  key={tr.id}
                  className="flex flex-col gap-2 rounded-lg border border-border bg-muted/15 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant="outline"
                        className="font-mono text-[11px]"
                      >
                        {tr.id}
                      </Badge>
                      <Input
                        aria-label={`Transition ${tr.id} event`}
                        value={tr.event}
                        disabled={readOnly}
                        placeholder="EVENT_NAME"
                        onChange={(e) =>
                          onChangeDocument(
                            updateStepTransition(doc, resolvedStateId, tr.id, {
                              event: e.target.value,
                            }),
                          )
                        }
                        className="h-7 w-36 font-mono text-xs"
                      />
                      <span className="text-xs text-muted-foreground">
                        -&gt;
                      </span>
                      <StateTargetSelect
                        ariaLabel={`Transition ${tr.id} target`}
                        value={tr.target}
                        stateIds={stateIds}
                        stateLabels={stateLabels}
                        advancedMode={advancedMode}
                        readOnly={readOnly}
                        onChange={(target) => {
                          if (!target) return;
                          onChangeDocument(
                            updateStepTransition(doc, resolvedStateId, tr.id, {
                              target,
                            }),
                          );
                        }}
                      />
                      <div className="flex items-center gap-1">
                        <Switch
                          aria-label={`Guard condition for ${tr.id}`}
                          checked={Boolean(tr.when)}
                          disabled={readOnly}
                          onCheckedChange={(checked) =>
                            onChangeDocument(
                              updateStepTransition(
                                doc,
                                resolvedStateId,
                                tr.id,
                                {
                                  when: checked
                                    ? { op: "isSet", fact: firstFact }
                                    : undefined,
                                },
                              ),
                            )
                          }
                        />
                        <span className="text-[11px] text-muted-foreground">
                          Guard
                        </span>
                      </div>
                    </div>
                    {!readOnly && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 px-1.5 text-destructive"
                        aria-label={`Delete transition ${tr.id}`}
                        title={`Delete transition ${tr.id}`}
                        onClick={() =>
                          setPendingRuleDelete({
                            kind: "stepTransition",
                            stateId: resolvedStateId,
                            itemId: tr.id,
                            label: tr.label ?? tr.id,
                          })
                        }
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    )}
                  </div>

                  {tr.when && (
                    <ConditionBuilder
                      value={tr.when}
                      catalog={catalog}
                      derivedFacts={doc.logic.variables.derived}
                      advancedMode={advancedMode}
                      readOnly={readOnly}
                      onChange={(when) =>
                        onChangeDocument(
                          updateStepTransition(doc, resolvedStateId, tr.id, {
                            when,
                          }),
                        )
                      }
                    />
                  )}
                  <SchemaBackedOutputEditor
                    title="Transition output"
                    doc={doc}
                    catalog={catalog}
                    declaredKeys={trDeclaredKeys}
                    output={tr.output}
                    outputExpressions={tr.outputExpressions}
                    advancedMode={advancedMode}
                    readOnly={readOnly}
                    onChangeOutput={(output) =>
                      onChangeDocument(
                        updateStepTransition(doc, resolvedStateId, tr.id, {
                          output,
                        }),
                      )
                    }
                    onChangeOutputExpressions={(outputExpressions) =>
                      onChangeDocument(
                        updateStepTransition(doc, resolvedStateId, tr.id, {
                          outputExpressions,
                        }),
                      )
                    }
                  />
                </div>
              );
            })}

            {advancedMode && (
              <SchemaBackedOutputEditor
                title="Step defaultOutput"
                doc={doc}
                catalog={catalog}
                declaredKeys={defaultDeclaredKeys}
                output={state.defaultOutput}
                outputExpressions={state.defaultOutputExpressions}
                advancedMode={advancedMode}
                readOnly={readOnly}
                onChangeOutput={(defaultOutput) =>
                  onChangeDocument(
                    updateState(doc, resolvedStateId, {
                      ...state,
                      defaultOutput,
                    }),
                  )
                }
                onChangeOutputExpressions={(defaultOutputExpressions) =>
                  onChangeDocument(
                    updateState(doc, resolvedStateId, {
                      ...state,
                      defaultOutputExpressions,
                    }),
                  )
                }
              />
            )}
          </div>
        );
      }

      case "subflow": {
        if (!advancedMode) {
          return (
            <SimpleSubflowStepView
              doc={doc}
              stateId={resolvedStateId}
              state={state}
              catalog={catalog}
              subflows={subflows}
              evaluationResult={evaluationResult}
              clock={clock}
              onOpenSubflow={onOpenSubflow}
            />
          );
        }

        const selectSfId = `${uid}-subflow-pick`;
        const childDoc = resolveSubflowDocument(state.flowRef, subflows);
        return (
          <div className="flex flex-col gap-3">
            <div className="grid gap-2 rounded-md border border-border bg-muted/20 p-3 md:grid-cols-2">
              {availableSubflows.length > 0 && (
                <div className="flex flex-col gap-1">
                  <Label htmlFor={selectSfId} className="text-[11px]">
                    Available Subflows
                  </Label>
                  <Select
                    id={selectSfId}
                    value={state.flowRef.flowId}
                    disabled={readOnly}
                    onChange={(e) => {
                      const picked = availableSubflows.find(
                        (s) => s.id === e.target.value,
                      );
                      if (!picked) return;
                      onChangeDocument(
                        updateState(doc, resolvedStateId, {
                          ...state,
                          flowRef: {
                            flowId: picked.id,
                            version: String(picked.version),
                            pinnedLogicHash: picked.logicHash,
                          },
                        }),
                      );
                    }}
                    className={SELECT_CLASS}
                  >
                    {!availableSubflows.some(
                      (s) => s.id === state.flowRef.flowId,
                    ) && (
                      <option value={state.flowRef.flowId}>
                        {state.flowRef.flowId}
                      </option>
                    )}
                    {availableSubflows.map((sf) => (
                      <option key={sf.id} value={sf.id}>
                        {sf.name} ({sf.id} v{sf.version})
                      </option>
                    ))}
                  </Select>
                </div>
              )}

              <div className="flex flex-wrap items-end gap-2">
                <div className="flex min-w-[10rem] flex-1 flex-col gap-1">
                  <Label htmlFor={`${uid}-sf-flowid`} className="text-[11px]">
                    flowId
                  </Label>
                  <Input
                    id={`${uid}-sf-flowid`}
                    value={state.flowRef.flowId}
                    disabled={readOnly}
                    onChange={(e) =>
                      onChangeDocument(
                        updateState(doc, resolvedStateId, {
                          ...state,
                          flowRef: { ...state.flowRef, flowId: e.target.value },
                        }),
                      )
                    }
                    className="h-8 font-mono text-xs"
                  />
                </div>
                <div className="flex w-24 flex-col gap-1">
                  <Label htmlFor={`${uid}-sf-ver`} className="text-[11px]">
                    Version
                  </Label>
                  <Input
                    id={`${uid}-sf-ver`}
                    value={state.flowRef.version ?? ""}
                    disabled={readOnly}
                    placeholder="latest"
                    onChange={(e) =>
                      onChangeDocument(
                        updateState(doc, resolvedStateId, {
                          ...state,
                          flowRef: {
                            ...state.flowRef,
                            version: e.target.value || undefined,
                          },
                        }),
                      )
                    }
                    className="h-8 font-mono text-xs"
                  />
                </div>
                {onOpenSubflow && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8 px-2.5 text-xs"
                    onClick={() =>
                      onOpenSubflow(state.flowRef.flowId, state.flowRef.version)
                    }
                  >
                    <ExternalLink className="mr-1 h-3.5 w-3.5" />
                    Open step rules
                  </Button>
                )}
              </div>
            </div>

            <SubflowVersionCard
              doc={doc}
              stateId={resolvedStateId}
              state={state}
              subflows={subflows}
              availableSubflows={availableSubflows}
              readOnly={readOnly}
              onChangeDocument={onChangeDocument}
            />

            <SubflowInputMap
              doc={doc}
              state={state}
              childDoc={childDoc}
              catalog={catalog}
              readOnly={readOnly}
              onChangeState={(patch) =>
                onChangeDocument(
                  updateState(doc, resolvedStateId, { ...state, ...patch }),
                )
              }
            />

            <StringMapEditor
              title="outputRoutes (exitPort -> target state)"
              entries={state.outputRoutes}
              keyPlaceholder="EXIT_PORT"
              valuePlaceholder="target_state"
              targetOptions={stateIds}
              stateLabels={stateLabels}
              advancedMode={advancedMode}
              readOnly={readOnly}
              onChange={(outputRoutes) =>
                onChangeDocument(
                  updateState(doc, resolvedStateId, { ...state, outputRoutes }),
                )
              }
            />

            <div className="flex items-center gap-2">
              <Label htmlFor={`${uid}-sf-default`} className="text-[11px]">
                Default Target
              </Label>
              <StateTargetSelect
                id={`${uid}-sf-default`}
                value={state.defaultTarget}
                stateIds={stateIds}
                stateLabels={stateLabels}
                advancedMode={advancedMode}
                allowEmpty
                readOnly={readOnly}
                onChange={(defaultTarget) =>
                  onChangeDocument(
                    updateState(doc, resolvedStateId, {
                      ...state,
                      defaultTarget,
                    }),
                  )
                }
              />
            </div>

            <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/15 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold">
                  Playground / Test Stub
                </span>
                <div className="flex items-center gap-1.5">
                  <Switch
                    aria-label="Enable subflow stub"
                    checked={Boolean(state.stub?.enabled)}
                    disabled={readOnly}
                    onCheckedChange={(enabled) =>
                      onChangeDocument(
                        updateState(doc, resolvedStateId, {
                          ...state,
                          stub: {
                            enabled,
                            exitPort: state.stub?.exitPort ?? "DONE",
                            outcome: state.stub?.outcome ?? {},
                          },
                        }),
                      )
                    }
                  />
                  <span className="text-[11px] text-muted-foreground">
                    Stub Enabled
                  </span>
                </div>
              </div>
              {state.stub && (
                <div className="grid gap-2 md:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor={`${uid}-stub-port`} className="text-[11px]">
                      Stub exitPort
                    </Label>
                    <Input
                      id={`${uid}-stub-port`}
                      value={state.stub.exitPort}
                      disabled={readOnly}
                      onChange={(e) => {
                        if (!state.stub) return;
                        onChangeDocument(
                          updateState(doc, resolvedStateId, {
                            ...state,
                            stub: { ...state.stub, exitPort: e.target.value },
                          }),
                        );
                      }}
                      className="h-8 font-mono text-xs"
                    />
                  </div>
                  <JsonRecordInput
                    label="Stub outcome"
                    value={state.stub.outcome}
                    readOnly={readOnly}
                    onChange={(outcome) => {
                      if (!state.stub) return;
                      onChangeDocument(
                        updateState(doc, resolvedStateId, {
                          ...state,
                          stub: { ...state.stub, outcome },
                        }),
                      );
                    }}
                  />
                </div>
              )}
            </div>
          </div>
        );
      }

      case "outcomeChain": {
        const activeStep = evaluationResult?.trace.steps.find(
          (step) => step.stateId === resolvedStateId,
        );
        return (
          <OutcomeChainEditor
            stateId={resolvedStateId}
            state={state}
            catalog={catalog}
            trace={activeStep?.outcomeChainTrace}
            bulkResults={bulkResults}
            activeView={activeView as OutcomeChainEditorProps["activeView"]}
            onChangeState={(nextState) =>
              onChangeDocument(updateState(doc, resolvedStateId, nextState))
            }
            readOnly={readOnly}
            advancedMode={advancedMode}
          />
        );
      }

      case "terminal": {
        const declaredKeys = collectDeclaredOutputKeys(
          doc,
          state.output,
          state.outputExpressions,
          state,
        );
        return (
          <div className="flex flex-col gap-3">
            {advancedMode && (
              <div className="flex flex-col gap-1">
                <Label htmlFor={`${uid}-term-port`} className="text-[11px]">
                  Exit Port
                </Label>
                <Input
                  id={`${uid}-term-port`}
                  value={state.exitPort}
                  disabled={readOnly}
                  onChange={(e) =>
                    onChangeDocument(
                      updateState(doc, resolvedStateId, {
                        ...state,
                        exitPort: e.target.value,
                      }),
                    )
                  }
                  className="h-8 max-w-xs font-mono text-xs"
                />
              </div>
            )}

            <SchemaBackedOutputEditor
              title={advancedMode ? "Terminal Output" : "Final outcome values"}
              doc={doc}
              catalog={catalog}
              declaredKeys={declaredKeys}
              output={state.output}
              outputExpressions={state.outputExpressions}
              advancedMode={advancedMode}
              readOnly={readOnly}
              onChangeOutput={(output) =>
                onChangeDocument(
                  updateState(doc, resolvedStateId, { ...state, output }),
                )
              }
              onChangeOutputExpressions={(outputExpressions) =>
                onChangeDocument(
                  updateState(doc, resolvedStateId, {
                    ...state,
                    outputExpressions,
                  }),
                )
              }
            />
          </div>
        );
      }
    }
  };

  const stateSource = getMetaSource(state);

  return (
    <Card className={cn("overflow-hidden rounded-lg shadow-none", className)}>
      <CardHeader className="border-b border-border bg-muted/25 px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-sm">
              {getStateDisplayLabel(doc, resolvedStateId, advancedMode)}
            </CardTitle>
            {advancedMode && (
              <Badge variant="outline" className="font-mono text-[11px]">
                {resolvedStateId}
              </Badge>
            )}
            <Badge variant="secondary" className="text-[11px]">
              {formatStateKindLabel(state.kind, advancedMode)}
            </Badge>
            {stateSource && <SourceAnchor source={stateSource} />}
            {doc.logic.initialState === resolvedStateId && (
              <Badge variant="default" className="text-[11px]">
                {advancedMode ? "Initial State" : "Starting step"}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {contractSummary.isComposite && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1 px-2.5 text-xs"
                onClick={() => setAllStepsScopeKey(currentScopeKey)}
              >
                <Layers aria-hidden="true" className="h-3.5 w-3.5" />
                View all steps
              </Button>
            )}

            {!readOnly && (
              <>
                <Input
                  aria-label="Step display label"
                  value={state.label ?? ""}
                  placeholder="Display label"
                  onChange={(e) =>
                    onChangeDocument(
                      updateState(doc, resolvedStateId, {
                        ...state,
                        label: e.target.value || undefined,
                      }),
                    )
                  }
                  className="h-8 w-44 max-w-full text-xs"
                />
                {doc.logic.initialState !== resolvedStateId && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8 px-2.5 text-xs"
                    onClick={() =>
                      onChangeDocument(setInitialState(doc, resolvedStateId))
                    }
                  >
                    {advancedMode ? "Set Initial" : "Set as first step"}
                  </Button>
                )}
                {stateIds.length > 1 && (
                  <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
                    <DialogTrigger asChild>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 border-danger/40 bg-danger/10 px-2.5 text-xs text-danger-foreground hover:bg-danger/20 hover:text-danger-foreground"
                      >
                        <Trash2
                          className="mr-1 h-3.5 w-3.5"
                          aria-hidden="true"
                        />
                        {advancedMode ? "Delete Step" : "Delete step"}
                      </Button>
                    </DialogTrigger>
                    <DialogContent
                      onOpenAutoFocus={(event) => {
                        event.preventDefault();
                        cancelDeleteRef.current?.focus();
                      }}
                    >
                      <DialogHeader>
                        <DialogTitle>Delete step?</DialogTitle>
                        <DialogDescription>
                          Delete{" "}
                          {getStateDisplayLabel(
                            doc,
                            resolvedStateId,
                            advancedMode,
                          )}{" "}
                          from this flow? You can undo this change.
                        </DialogDescription>
                      </DialogHeader>
                      <DialogFooter>
                        <Button
                          ref={cancelDeleteRef}
                          variant="outline"
                          onClick={() => setDeleteOpen(false)}
                        >
                          Cancel
                        </Button>
                        <Button
                          variant="outline"
                          className="border-danger/40 bg-danger/10 text-danger-foreground hover:bg-danger/20 hover:text-danger-foreground"
                          onClick={() => {
                            const nextDoc = removeState(doc, resolvedStateId);
                            setDeleteOpen(false);
                            commitDeletion(
                              nextDoc,
                              getStateDisplayLabel(
                                doc,
                                resolvedStateId,
                                advancedMode,
                              ),
                            );
                            onSelectState?.(nextDoc.logic.initialState);
                          }}
                        >
                          Delete step
                        </Button>
                      </DialogFooter>
                    </DialogContent>
                  </Dialog>
                )}
              </>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="p-3">
        {!readOnly && lastDeletion?.result === doc && (
          <output className="mb-3 block rounded-md border border-border bg-muted/30 p-2.5 text-xs">
            Removed {lastDeletion.label}. Use Undo to restore it.
          </output>
        )}
        {renderStateSpecificBody()}
      </CardContent>

      {!readOnly && pendingRuleDelete && (
        <Dialog
          open={Boolean(pendingRuleDelete)}
          onOpenChange={(open) => {
            if (!open) setPendingRuleDelete(null);
          }}
        >
          <DialogContent
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              cancelRuleDeleteRef.current?.focus();
            }}
          >
            <DialogHeader>
              <DialogTitle>Delete rule?</DialogTitle>
              <DialogDescription>
                Delete &ldquo;{pendingRuleDelete.label}&rdquo; from this step?
                You can undo this change before saving.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                ref={cancelRuleDeleteRef}
                variant="outline"
                onClick={() => setPendingRuleDelete(null)}
              >
                Cancel
              </Button>
              <Button
                variant="outline"
                className="border-danger/40 bg-danger/10 text-danger-foreground hover:bg-danger/20 hover:text-danger-foreground"
                onClick={() => {
                  const target = pendingRuleDelete;
                  setPendingRuleDelete(null);
                  if (target.kind === "branchRule") {
                    commitDeletion(
                      removeBranchRule(doc, target.stateId, target.itemId),
                      target.label,
                    );
                  } else if (target.kind === "tableRow") {
                    commitDeletion(
                      removeDecisionTableRow(
                        doc,
                        target.stateId,
                        target.itemId,
                      ),
                      target.label,
                    );
                  } else {
                    commitDeletion(
                      removeStepTransition(doc, target.stateId, target.itemId),
                      target.label,
                    );
                  }
                }}
              >
                Delete Rule
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </Card>
  );
}
