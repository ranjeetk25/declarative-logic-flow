import {
  ArrowUpRight,
  BookOpen,
  Calendar,
  CircleAlert,
  CircleCheck,
  Clock,
  GitBranch,
  GripHorizontal,
  GripVertical,
  Layers,
  ListChecks,
  Play,
  Sparkles,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { type BulkRunResult, generateExampleSnapshot } from "../contract";
import {
  type EvaluationResult,
  type FactCatalog,
  type FactSnapshot,
  type LogicDocument,
  type OutputFieldSummary,
  type StateTraceStep,
  type StaticDiagnostic,
  analyzeLogicDocument,
  canonicalizeJson,
  evaluateFlow,
  extractCompositeFactManifest,
  factNamespaceOf,
  formatFactLabel,
  humanizeIdentifier,
  parseToEpochMs,
  resolveSubflowDocument,
  summarizeFlowContract,
  toCalendarDateString,
} from "../core";
import { hasFlowCapability } from "../core/ports";
import { DiagnosticsSidebar } from "./DiagnosticsSidebar";
import { FlowCanvas } from "./FlowCanvas";
import { FlowComposition } from "./FlowComposition";
import { FlowPurpose } from "./FlowPurpose";
import { PlaygroundDrawer, shiftIsoByDays } from "./PlaygroundDrawer";
import { RuleMatrixEditor } from "./RuleMatrixEditor";
import { StudioHeader } from "./StudioHeader";
import { StudioReleaseControls } from "./StudioReleaseControls";
import {
  type StudioHistoryState,
  applyGapSuggestion,
  canRedo,
  canUndo,
  createStudioHistory,
  formatDeadlineCountdown,
  formatShortCalendarDate,
  getRealTodayClock,
  isClockSimulated,
  pluralize,
  pushStudioHistory,
  readStudioUrlState,
  reconcileControlledValueSync,
  redoStudioHistory,
  stripForbiddenKeys,
  undoStudioHistory,
  writeStudioUrlState,
} from "./studioState";
import { normalizeTimezoneForDisplay } from "./tracePresentation";
import type { LogicStudioProps } from "./types";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardContent } from "./ui/card";
import { cn } from "./ui/cn";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "./ui/command";
import { Label } from "./ui/label";
import { Select } from "./ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";

const DRAFT_VIEWS = [
  { id: "overview", label: "Overview", icon: BookOpen },
  { id: "rules", label: "Rules", icon: ListChecks },
  { id: "graph", label: "Graph", icon: GitBranch },
  { id: "test", label: "Test", icon: Play },
  { id: "diagnostics", label: "Diagnostics", icon: CircleCheck },
] as const;

type DraftViewId = (typeof DRAFT_VIEWS)[number]["id"];

interface NavStackFrame {
  doc: LogicDocument;
  returnTab: DraftViewId;
  selectedStateId: string | null;
}

interface ValidationState {
  invalidFactIds: string[];
  hasInvalidInputs: boolean;
}

interface PendingScenarioClock {
  nowIso: string;
  timezone: string;
  label: string;
}

interface ScenarioInitResult {
  snapshot: FactSnapshot;
  baselineSnapshot: FactSnapshot;
  baselineLabel: string;
  activeScenarioKey: string;
  pendingScenarioClock: PendingScenarioClock | null;
  evaluationResult: EvaluationResult | null;
}

interface MatchedRuleSummary {
  stepStateId: string;
  stepLabel: string;
  ruleLabel: string;
}

function isCompositeDoc(doc: LogicDocument): boolean {
  return Object.values(doc.logic.states).some((s) => s.kind === "subflow");
}

function defaultStateSelectionForDoc(doc: LogicDocument): string | null {
  if (isCompositeDoc(doc)) {
    return null;
  }
  return doc.logic.initialState || Object.keys(doc.logic.states)[0] || null;
}

function snapshotHasInputsForDoc(
  snapshot: FactSnapshot,
  doc: LogicDocument,
  catalog: FactCatalog,
  subflows?: LogicStudioProps["subflows"],
): boolean {
  const manifest = extractCompositeFactManifest(doc, catalog, subflows);
  const candidateIds =
    manifest.allFactIds.length > 0 ? manifest.allFactIds : doc.interface.inputs;
  for (const factId of candidateIds) {
    if (factNamespaceOf(factId) === "derived") continue;
    const ns = factNamespaceOf(factId);
    const bucket = ns === "db" ? snapshot.db : snapshot.req;
    const stripped = factId.replace(/^(db|req)\./, "");
    if (Object.hasOwn(bucket, factId) || Object.hasOwn(bucket, stripped)) {
      return true;
    }
  }
  return false;
}

function resolveScenarioClockPrompt(
  scenarioClock: { nowIso: string; timezone?: string } | undefined,
  activeClock: { nowIso: string; timezone: string },
  fallbackTimezone: string,
): PendingScenarioClock | null {
  if (!scenarioClock?.nowIso) return null;
  const scenTz = normalizeTimezoneForDisplay(
    scenarioClock.timezone ?? fallbackTimezone,
    "UTC",
  );
  const scenMs = parseToEpochMs(scenarioClock.nowIso, scenTz);
  const curMs = parseToEpochMs(activeClock.nowIso, activeClock.timezone);
  if (scenMs === null) return null;
  if (
    curMs === null ||
    toCalendarDateString(scenMs, scenTz) !==
      toCalendarDateString(curMs, activeClock.timezone)
  ) {
    const label = formatShortCalendarDate(scenarioClock.nowIso, scenTz);
    if (!label) return null;
    return {
      nowIso: scenarioClock.nowIso,
      timezone: scenTz,
      label,
    };
  }
  return null;
}

function safeEvaluateFlow(
  doc: LogicDocument,
  snapshot: FactSnapshot,
  clock: { nowIso: string; timezone: string },
  catalog: FactCatalog,
  subflows?: LogicStudioProps["subflows"],
): EvaluationResult | null {
  try {
    return evaluateFlow(
      doc,
      {
        snapshot,
        clock,
        subflows,
        allowStubs: true,
      },
      catalog,
    );
  } catch {
    return null;
  }
}

function initializeScenarioForDoc(params: {
  doc: LogicDocument;
  catalog: FactCatalog;
  subflows?: LogicStudioProps["subflows"];
  clock: { nowIso: string; timezone: string };
  preferredKey?: string;
}): ScenarioInitResult {
  const { doc, catalog, subflows, clock, preferredKey } = params;
  const vectors = doc.contract.conformanceVectors;
  const fallbackTz = normalizeTimezoneForDisplay(
    doc.timezone ?? catalog.defaultTimezone,
    "UTC",
  );

  const loadVectorAt = (index: number): ScenarioInitResult | null => {
    const vec = vectors[index];
    if (!vec) return null;
    const nextSnap: FactSnapshot = {
      db: stripForbiddenKeys(vec.snapshot.db),
      req: stripForbiddenKeys(vec.snapshot.req),
    };
    return {
      snapshot: nextSnap,
      baselineSnapshot: {
        db: stripForbiddenKeys(nextSnap.db),
        req: stripForbiddenKeys(nextSnap.req),
      },
      baselineLabel: vec.description?.trim() || vec.id,
      activeScenarioKey: `vector:${index}`,
      pendingScenarioClock: resolveScenarioClockPrompt(
        vec.clock,
        clock,
        fallbackTz,
      ),
      evaluationResult: safeEvaluateFlow(
        doc,
        nextSnap,
        clock,
        catalog,
        subflows,
      ),
    };
  };

  if (preferredKey?.startsWith("vector:")) {
    const idx = Number(preferredKey.slice(7));
    if (Number.isInteger(idx) && idx >= 0 && idx < vectors.length) {
      const fromVec = loadVectorAt(idx);
      if (fromVec) return fromVec;
    }
  }

  if (preferredKey !== "generated" && vectors.length > 0) {
    const first = loadVectorAt(0);
    if (first) return first;
  }

  try {
    const generated = generateExampleSnapshot(doc, catalog, {
      subflows,
      anchorClock: clock,
    });
    const nextSnap: FactSnapshot = {
      db: stripForbiddenKeys(generated.snapshot.db),
      req: stripForbiddenKeys(generated.snapshot.req),
    };
    return {
      snapshot: nextSnap,
      baselineSnapshot: {
        db: stripForbiddenKeys(nextSnap.db),
        req: stripForbiddenKeys(nextSnap.req),
      },
      baselineLabel: "Generated example",
      activeScenarioKey: "generated",
      pendingScenarioClock: null,
      evaluationResult: safeEvaluateFlow(
        doc,
        nextSnap,
        clock,
        catalog,
        subflows,
      ),
    };
  } catch {
    const emptySnap: FactSnapshot = { db: {}, req: {} };
    return {
      snapshot: emptySnap,
      baselineSnapshot: { db: {}, req: {} },
      baselineLabel: "Empty inputs",
      activeScenarioKey: "",
      pendingScenarioClock: null,
      evaluationResult: safeEvaluateFlow(
        doc,
        emptySnap,
        clock,
        catalog,
        subflows,
      ),
    };
  }
}

function formatScalarValuePlain(value: unknown): string {
  if (value === null || value === undefined) return "Not set";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function inferPrimaryOutputNoun(
  outputs: readonly OutputFieldSummary[],
  clock: { nowIso: string; timezone: string },
  outcome: Readonly<Record<string, unknown>>,
): string {
  if (
    outputs.length > 0 &&
    outputs.every(
      (o) =>
        o.valueType === "date" ||
        /deadline/i.test(o.key) ||
        /deadline/i.test(o.label) ||
        formatDeadlineCountdown(outcome[o.key], clock) !== null,
    )
  ) {
    return "deadline";
  }
  return "output";
}

function collectMatchedRulesFromTrace(
  doc: LogicDocument,
  steps: readonly StateTraceStep[],
): MatchedRuleSummary[] {
  const matched: MatchedRuleSummary[] = [];

  const visitSteps = (
    currentDoc: LogicDocument,
    traceSteps: readonly StateTraceStep[],
    overrideStateId?: string,
    overrideStepLabel?: string,
  ) => {
    for (const step of traceSteps) {
      const stateNode = currentDoc.logic.states[step.stateId];
      const stepLabel =
        overrideStepLabel ??
        (stateNode?.label?.trim() || humanizeIdentifier(step.stateId));
      const targetStateId = overrideStateId ?? step.stateId;

      if (step.ruleTraces && step.ruleTraces.length > 0) {
        const selected = step.ruleTraces.find((rt) => rt.selected);
        if (selected) {
          matched.push({
            stepStateId: targetStateId,
            stepLabel,
            ruleLabel:
              selected.label?.trim() || humanizeIdentifier(selected.ruleId),
          });
        }
      } else if (step.rowTraces && step.rowTraces.length > 0) {
        const selected = step.rowTraces.find((rt) => rt.selected);
        if (selected) {
          matched.push({
            stepStateId: targetStateId,
            stepLabel,
            ruleLabel:
              selected.label?.trim() || humanizeIdentifier(selected.rowId),
          });
        }
      }

      if (step.subflowTrace) {
        visitSteps(
          currentDoc,
          step.subflowTrace.steps,
          step.stateId,
          stepLabel,
        );
      }
    }
  };

  visitSteps(doc, steps);
  return matched;
}

function buildPlainEnglishAnswerBanner(params: {
  doc: LogicDocument;
  evaluationResult: EvaluationResult | null;
  primaryOutputs: readonly OutputFieldSummary[];
  clock: { nowIso: string; timezone: string };
}): string {
  const { doc, evaluationResult, primaryOutputs, clock } = params;
  if (!evaluationResult) {
    return "Select a scenario or enter inputs to preview the calculated result.";
  }

  const finalStateNode = doc.logic.states[evaluationResult.finalState];
  const finalLabel =
    finalStateNode?.label?.trim() ||
    humanizeIdentifier(evaluationResult.finalState);

  if (evaluationResult.status === "waiting_for_event") {
    return `Paused at ${finalLabel} — waiting for the next event to continue.`;
  }
  if (evaluationResult.status === "error") {
    return `Calculation stopped with an error at ${finalLabel}.`;
  }

  const populatedOutputs = primaryOutputs
    .filter((out) => evaluationResult.outcome[out.key] !== undefined)
    .map((out) => {
      const raw = evaluationResult.outcome[out.key];
      const countdown = formatDeadlineCountdown(raw, clock);
      return {
        label: out.label,
        formatted: countdown
          ? countdown.formattedDate
          : formatScalarValuePlain(raw),
      };
    });

  const matchedRules = collectMatchedRulesFromTrace(
    doc,
    evaluationResult.trace.steps,
  );
  const outputNoun = inferPrimaryOutputNoun(
    primaryOutputs,
    clock,
    evaluationResult.outcome,
  );

  if (populatedOutputs.length > 0 && matchedRules.length === 1) {
    const singleRule = matchedRules[0];
    const preview = populatedOutputs
      .slice(0, 2)
      .map((o) => `${o.label}: ${o.formatted}`)
      .join(", ");
    if (singleRule) {
      return `Result: ${preview}${populatedOutputs.length > 2 ? ` (+${populatedOutputs.length - 2} more)` : ""} — matched "${singleRule.ruleLabel}" in ${singleRule.stepLabel}.`;
    }
  }

  if (populatedOutputs.length > 0 && matchedRules.length > 1) {
    const preview = populatedOutputs
      .slice(0, 2)
      .map((o) => `${o.label}: ${o.formatted}`)
      .join(", ");
    return `Calculated ${pluralize(populatedOutputs.length, outputNoun)} (${preview}${populatedOutputs.length > 2 ? ", …" : ""}) across ${pluralize(matchedRules.length, "matched rule")}.`;
  }

  if (populatedOutputs.length > 0) {
    const preview = populatedOutputs
      .slice(0, 2)
      .map((o) => `${o.label}: ${o.formatted}`)
      .join(", ");
    return `Ended at ${finalLabel} with ${preview}${populatedOutputs.length > 2 ? ` (+${populatedOutputs.length - 2} more)` : ""}.`;
  }

  if (matchedRules.length > 0) {
    const first = matchedRules[0];
    if (first) {
      return `Ended at ${finalLabel} via "${first.ruleLabel}" in ${first.stepLabel}.`;
    }
  }

  return `Ended at ${finalLabel}.`;
}

/**
 * Complete visual Rule & Flow Studio embedding `<FlowCanvas />`,
 * `<RuleMatrixEditor />`, `<DiagnosticsSidebar />`, `<PlaygroundDrawer />`,
 * `<DateTimeline />`, active scenario strip, `Cmd+K` palette, and `<StudioHeader />`.
 */
export function LogicStudio({
  value,
  onChange,
  catalog,
  availableSubflows,
  subflows,
  onOpenSubflow,
  onCreateSubflow,
  onLoadRealSnapshot,
  onVerifyApiParity,
  onExportQaPack,
  onSave,
  onPublish,
  release,
  readOnly: requestedReadOnly = false,
  capability = "releaser",
  defaultAdvancedMode = false,
  advancedMode: controlledAdvancedMode,
  onAdvancedModeChange,
  className,
}: LogicStudioProps): React.JSX.Element {
  const readOnly =
    requestedReadOnly || !hasFlowCapability(capability, "author");
  const uid = React.useId();

  const initialUrlState = React.useMemo(() => readStudioUrlState(), []);

  const [uncontrolledAdvanced, setUncontrolledAdvanced] =
    React.useState<boolean>(
      () => initialUrlState.advanced ?? defaultAdvancedMode,
    );
  const isAdvanced = controlledAdvancedMode ?? uncontrolledAdvanced;

  const handleAdvancedModeChange = React.useCallback(
    (next: boolean) => {
      if (controlledAdvancedMode === undefined) {
        setUncontrolledAdvanced(next);
      }
      onAdvancedModeChange?.(next);
      writeStudioUrlState({ advanced: next });
    },
    [controlledAdvancedMode, onAdvancedModeChange],
  );

  const [history, setHistory] = React.useState<StudioHistoryState>(() =>
    createStudioHistory(value),
  );
  const rootDoc = history.present;
  const historyRef = React.useRef(history);
  const rootDocRef = React.useRef(rootDoc);
  const prevValueRef = React.useRef(value);
  const lastEmittedDocRef = React.useRef<LogicDocument | null>(null);
  const pendingEmittedCanonicalsRef = React.useRef<string[]>([]);

  // Internal subflow drill-down stack
  const initialDrilledDoc = React.useMemo(() => {
    if (
      initialUrlState.flowId &&
      initialUrlState.flowId !== value.id &&
      subflows
    ) {
      return (
        resolveSubflowDocument({ flowId: initialUrlState.flowId }, subflows) ??
        null
      );
    }
    return null;
  }, [initialUrlState.flowId, subflows, value.id]);

  const [navStack, setNavStack] = React.useState<NavStackFrame[]>(() =>
    initialDrilledDoc
      ? [
          {
            doc: rootDoc,
            returnTab: "overview",
            selectedStateId: defaultStateSelectionForDoc(rootDoc),
          },
        ]
      : [],
  );
  const [activeChildDoc, setActiveChildDoc] =
    React.useState<LogicDocument | null>(initialDrilledDoc);

  const activeDoc =
    navStack.length > 0 && activeChildDoc ? activeChildDoc : rootDoc;
  const effectiveReadOnly = readOnly || navStack.length > 0;

  const [selectedStateId, setSelectedStateId] = React.useState<string | null>(
    () => defaultStateSelectionForDoc(activeDoc),
  );
  const [selectedStateIds, setSelectedStateIds] = React.useState<string[]>(
    () =>
      defaultStateSelectionForDoc(activeDoc)
        ? [defaultStateSelectionForDoc(activeDoc) as string]
        : [],
  );

  const [view, setView] = React.useState<DraftViewId>(
    () => initialUrlState.tab ?? "overview",
  );
  const [graphOpened, setGraphOpened] = React.useState<boolean>(
    () => initialUrlState.tab === "graph",
  );
  const [spotlightFactId, setSpotlightFactId] = React.useState<string | null>(
    null,
  );
  const [commandOpen, setCommandOpen] = React.useState(false);

  const [inspectorWidth, setInspectorWidth] = React.useState(35);
  const [graphHeight, setGraphHeight] = React.useState(600);
  const splitRef = React.useRef<HTMLDivElement>(null);
  const resizeStartRef = React.useRef<{ y: number; height: number } | null>(
    null,
  );
  const clamp = (val: number, min: number, max: number) =>
    Math.max(min, Math.min(max, val));
  const rulesButtonRef = React.useRef<HTMLButtonElement>(null);

  // Lifted Clock, Scenario, Snapshot, Baseline, Validation & Evaluation State
  const docTimezone = normalizeTimezoneForDisplay(
    activeDoc.timezone ?? catalog.defaultTimezone,
    "UTC",
  );
  const [clock, setClock] = React.useState<{
    nowIso: string;
    timezone: string;
  }>(() => getRealTodayClock(docTimezone));

  const initialScenarioRef = React.useRef<ScenarioInitResult | null>(null);
  if (initialScenarioRef.current === null) {
    initialScenarioRef.current = initializeScenarioForDoc({
      doc: activeDoc,
      catalog,
      subflows,
      clock: getRealTodayClock(docTimezone),
      preferredKey: initialUrlState.scenario,
    });
  }
  const initialScenario = initialScenarioRef.current;

  const [snapshot, setSnapshot] = React.useState<FactSnapshot>(
    () => initialScenario.snapshot,
  );
  const [baselineSnapshot, setBaselineSnapshot] =
    React.useState<FactSnapshot | null>(() => initialScenario.baselineSnapshot);
  const [baselineLabel, setBaselineLabel] = React.useState<string>(
    () => initialScenario.baselineLabel,
  );
  const [activeScenarioKey, setActiveScenarioKey] = React.useState<string>(
    () => initialScenario.activeScenarioKey,
  );
  const [pendingScenarioClock, setPendingScenarioClock] =
    React.useState<PendingScenarioClock | null>(
      () => initialScenario.pendingScenarioClock,
    );
  const [validationState, setValidationState] = React.useState<ValidationState>(
    {
      invalidFactIds: [],
      hasInvalidInputs: false,
    },
  );
  const [evaluationResult, setEvaluationResult] =
    React.useState<EvaluationResult | null>(
      () => initialScenario.evaluationResult,
    );
  const [bulkResult, setBulkResult] = React.useState<BulkRunResult | null>(
    null,
  );

  // Sync external `value` updates without reverting local edits in uncontrolled or async controlled hosts
  React.useEffect(() => {
    const res = reconcileControlledValueSync({
      incomingValue: value,
      prevValue: prevValueRef.current,
      currentHistory: historyRef.current,
      lastEmittedDoc: lastEmittedDocRef.current,
      pendingEmittedCanonicals: pendingEmittedCanonicalsRef.current,
    });
    prevValueRef.current = res.nextPrevValue;
    if (res.clearLastEmitted) {
      lastEmittedDocRef.current = null;
    }
    if (res.resetAllPending) {
      pendingEmittedCanonicalsRef.current = [];
    } else if (res.consumedPendingIndex !== -1) {
      pendingEmittedCanonicalsRef.current.splice(
        0,
        res.consumedPendingIndex + 1,
      );
    }
    if (res.nextHistory) {
      historyRef.current = res.nextHistory;
      rootDocRef.current = res.nextHistory.present;
      setHistory(res.nextHistory);
      if (res.didSwitchFlowId) {
        const nextDoc = res.nextHistory.present;
        setNavStack([]);
        setActiveChildDoc(null);
        setSpotlightFactId(null);
        const nextInit = defaultStateSelectionForDoc(nextDoc);
        setSelectedStateId(nextInit);
        setSelectedStateIds(nextInit ? [nextInit] : []);
        const nextTz = normalizeTimezoneForDisplay(
          nextDoc.timezone ?? catalog.defaultTimezone,
          "UTC",
        );
        const nextClock = getRealTodayClock(nextTz);
        setClock(nextClock);
        const init = initializeScenarioForDoc({
          doc: nextDoc,
          catalog,
          subflows,
          clock: nextClock,
        });
        setSnapshot(init.snapshot);
        setBaselineSnapshot(init.baselineSnapshot);
        setBaselineLabel(init.baselineLabel);
        setActiveScenarioKey(init.activeScenarioKey);
        setPendingScenarioClock(init.pendingScenarioClock);
        setValidationState({ invalidFactIds: [], hasInvalidInputs: false });
        setEvaluationResult(init.evaluationResult);
        setBulkResult(null);
      }
    }
  }, [value, catalog, subflows]);

  // Keep clock timezone synced when activeDoc timezone changes
  const prevDocTzRef = React.useRef(docTimezone);
  React.useEffect(() => {
    if (prevDocTzRef.current !== docTimezone) {
      prevDocTzRef.current = docTimezone;
      setClock((prev) => ({ ...prev, timezone: docTimezone }));
    }
  }, [docTimezone]);

  // Prune deleted state IDs from selection whenever `activeDoc.logic.states` changes
  React.useEffect(() => {
    setSelectedStateIds((prev) => {
      const valid = prev.filter((id) =>
        Object.hasOwn(activeDoc.logic.states, id),
      );
      if (
        valid.length === prev.length &&
        valid.every((id, idx) => id === prev[idx])
      ) {
        return prev;
      }
      return valid;
    });
    setSelectedStateId((prev) => {
      if (prev === null) return null;
      if (Object.hasOwn(activeDoc.logic.states, prev)) return prev;
      return defaultStateSelectionForDoc(activeDoc);
    });
  }, [activeDoc]);

  // Re-evaluate automatically whenever valid snapshot, clock, or activeDoc changes
  React.useEffect(() => {
    if (validationState.hasInvalidInputs) {
      return;
    }
    const nextResult = safeEvaluateFlow(
      activeDoc,
      snapshot,
      clock,
      catalog,
      subflows,
    );
    setEvaluationResult(nextResult);
  }, [
    activeDoc,
    snapshot,
    clock,
    catalog,
    subflows,
    validationState.hasInvalidInputs,
  ]);

  // Global Cmd+K / Ctrl+K shortcut for Universal Command Palette
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommandOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const diagnostics = React.useMemo(
    () => analyzeLogicDocument(activeDoc, catalog),
    [activeDoc, catalog],
  );

  const errorCount = React.useMemo(
    () => diagnostics.filter((d) => d.severity === "error").length,
    [diagnostics],
  );

  const contractSummary = React.useMemo(
    () => summarizeFlowContract(activeDoc, catalog, subflows),
    [activeDoc, catalog, subflows],
  );

  const workspaceDocs = React.useMemo(() => {
    const seen = new Set<string>();
    const list: LogicDocument[] = [];
    const addDoc = (candidate: LogicDocument | undefined) => {
      if (!candidate) return;
      const key = `${candidate.id}@${candidate.version ?? 1}`;
      if (seen.has(key)) return;
      seen.add(key);
      list.push(candidate);
    };
    addDoc(rootDoc);
    if (subflows) {
      for (const candidate of Object.values(subflows)) {
        addDoc(candidate);
      }
    }
    return list;
  }, [rootDoc, subflows]);

  const applyNextHistory = React.useCallback(
    (nextHistory: StudioHistoryState) => {
      const prev = historyRef.current;
      if (nextHistory === prev || nextHistory.present === prev.present) {
        return;
      }
      historyRef.current = nextHistory;
      rootDocRef.current = nextHistory.present;
      if (onChange) {
        lastEmittedDocRef.current = nextHistory.present;
        pendingEmittedCanonicalsRef.current.push(
          canonicalizeJson(nextHistory.present),
        );
        if (pendingEmittedCanonicalsRef.current.length > 50) {
          pendingEmittedCanonicalsRef.current.shift();
        }
      }
      setHistory(nextHistory);
      onChange?.(nextHistory.present);
    },
    [onChange],
  );

  const commitDocument = React.useCallback(
    (nextDoc: LogicDocument, opts?: { recordHistory?: boolean }) => {
      if (effectiveReadOnly) return;
      const nextHistory = pushStudioHistory(historyRef.current, nextDoc, opts);
      applyNextHistory(nextHistory);
    },
    [applyNextHistory, effectiveReadOnly],
  );

  const handleUndo = React.useCallback(() => {
    if (effectiveReadOnly) return;
    const nextHistory = undoStudioHistory(historyRef.current);
    applyNextHistory(nextHistory);
  }, [applyNextHistory, effectiveReadOnly]);

  const handleRedo = React.useCallback(() => {
    if (effectiveReadOnly) return;
    const nextHistory = redoStudioHistory(historyRef.current);
    applyNextHistory(nextHistory);
  }, [applyNextHistory, effectiveReadOnly]);

  const handleSelectSingleState = React.useCallback(
    (stateId: string | null) => {
      setSelectedStateId(stateId);
      setSelectedStateIds(stateId ? [stateId] : []);
    },
    [],
  );

  const switchView = React.useCallback((nextView: DraftViewId) => {
    setView(nextView);
    if (nextView === "graph") {
      setGraphOpened(true);
    }
    writeStudioUrlState({ tab: nextView });
  }, []);

  const openStateRules = React.useCallback(
    (stateId: string | null) => {
      handleSelectSingleState(stateId);
      switchView("rules");
      rulesButtonRef.current?.focus();
    },
    [handleSelectSingleState, switchView],
  );

  const handleApplyGapSuggestion = React.useCallback(
    (diag: StaticDiagnostic) => {
      if (effectiveReadOnly) return;
      const nextDoc = applyGapSuggestion(rootDocRef.current, diag);
      if (nextDoc === rootDocRef.current) return;
      commitDocument(nextDoc);
      toast.success("Gap rule applied");
      if (diag.stateId) {
        handleSelectSingleState(diag.stateId);
      }
    },
    [commitDocument, handleSelectSingleState, effectiveReadOnly],
  );

  const enterChildDoc = React.useCallback(
    (
      childDoc: LogicDocument,
      targetTab: DraftViewId,
      targetStateId?: string | null,
    ) => {
      setNavStack((prev) => [
        ...prev,
        {
          doc: activeDoc,
          returnTab: view,
          selectedStateId,
        },
      ]);
      setActiveChildDoc(childDoc);
      setSpotlightFactId(null);
      const nextState =
        targetStateId !== undefined
          ? targetStateId
          : defaultStateSelectionForDoc(childDoc);
      handleSelectSingleState(nextState);
      setView(targetTab);
      if (targetTab === "graph") setGraphOpened(true);
      writeStudioUrlState({ flowId: childDoc.id, tab: targetTab });

      // Seed scenario only if current snapshot has no inputs relevant to this child flow
      if (!snapshotHasInputsForDoc(snapshot, childDoc, catalog, subflows)) {
        const init = initializeScenarioForDoc({
          doc: childDoc,
          catalog,
          subflows,
          clock,
        });
        setSnapshot(init.snapshot);
        setBaselineSnapshot(init.baselineSnapshot);
        setBaselineLabel(init.baselineLabel);
        setActiveScenarioKey(init.activeScenarioKey);
        setPendingScenarioClock(init.pendingScenarioClock);
      }
    },
    [
      activeDoc,
      view,
      selectedStateId,
      handleSelectSingleState,
      snapshot,
      catalog,
      subflows,
      clock,
    ],
  );

  const handleOpenSubflow = React.useCallback(
    (flowId: string, version?: string) => {
      const resolved = subflows
        ? resolveSubflowDocument({ flowId, version }, subflows)
        : undefined;
      if (resolved) {
        enterChildDoc(resolved, "rules");
      } else if (!onOpenSubflow) {
        toast.info("Step details are not loaded in this workspace.");
      }
      onOpenSubflow?.(flowId, version);
    },
    [subflows, enterChildDoc, onOpenSubflow],
  );

  const handleNavigateBack = React.useCallback(() => {
    setNavStack((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      if (!last) return prev;
      const remaining = prev.slice(0, -1);
      setActiveChildDoc(remaining.length === 0 ? null : last.doc);
      setSpotlightFactId(null);
      handleSelectSingleState(last.selectedStateId);
      setView(last.returnTab);
      if (last.returnTab === "graph") setGraphOpened(true);
      writeStudioUrlState({ flowId: last.doc.id, tab: last.returnTab });
      return remaining;
    });
  }, [handleSelectSingleState]);

  const jumpToStackIndex = React.useCallback(
    (targetIndex: number) => {
      setNavStack((prev) => {
        const target = prev[targetIndex];
        if (!target) return prev;
        const remaining = prev.slice(0, targetIndex);
        setActiveChildDoc(remaining.length === 0 ? null : target.doc);
        setSpotlightFactId(null);
        handleSelectSingleState(target.selectedStateId);
        setView(target.returnTab);
        if (target.returnTab === "graph") setGraphOpened(true);
        writeStudioUrlState({ flowId: target.doc.id, tab: target.returnTab });
        return remaining;
      });
    },
    [handleSelectSingleState],
  );

  const handleSpotlightFact = React.useCallback((factId: string | null) => {
    setSpotlightFactId(factId);
    if (factId) {
      setGraphOpened(true);
      setView("graph");
      writeStudioUrlState({ tab: "graph" });
    }
  }, []);

  const handleJumpToRule = React.useCallback(
    (target: { flowId: string; stateId: string; ruleId?: string }) => {
      if (target.flowId === activeDoc.id) {
        openStateRules(target.stateId);
        return;
      }
      // Check if target is in navStack (e.g. parent flow)
      const stackIdx = navStack.findIndex((f) => f.doc.id === target.flowId);
      if (stackIdx !== -1) {
        const remaining = navStack.slice(0, stackIdx);
        const frame = navStack[stackIdx];
        if (frame) {
          setNavStack(remaining);
          setActiveChildDoc(remaining.length === 0 ? null : frame.doc);
          handleSelectSingleState(target.stateId);
          setView("rules");
          writeStudioUrlState({ flowId: frame.doc.id, tab: "rules" });
          return;
        }
      }
      const resolved = subflows
        ? resolveSubflowDocument({ flowId: target.flowId }, subflows)
        : undefined;
      if (resolved) {
        enterChildDoc(resolved, "rules", target.stateId);
        onOpenSubflow?.(target.flowId);
        return;
      }
      onOpenSubflow?.(target.flowId);
    },
    [
      activeDoc.id,
      navStack,
      subflows,
      openStateRules,
      handleSelectSingleState,
      enterChildDoc,
      onOpenSubflow,
    ],
  );

  const handleChangeClock = React.useCallback(
    (nextClock: { nowIso: string; timezone: string }) => {
      setClock({
        nowIso: nextClock.nowIso,
        timezone: normalizeTimezoneForDisplay(nextClock.timezone, "UTC"),
      });
    },
    [],
  );

  const handleResetClockToToday = React.useCallback(() => {
    setClock(getRealTodayClock(clock.timezone));
  }, [clock.timezone]);

  const handleSelectScenario = React.useCallback(
    (nextKey: string) => {
      setActiveScenarioKey(nextKey);
      writeStudioUrlState({ scenario: nextKey || undefined });

      if (!nextKey) {
        setPendingScenarioClock(null);
        return;
      }

      if (nextKey.startsWith("vector:")) {
        const idx = Number(nextKey.slice(7));
        const vec = activeDoc.contract.conformanceVectors[idx];
        if (!vec) return;
        const nextSnap: FactSnapshot = {
          db: stripForbiddenKeys(vec.snapshot.db),
          req: stripForbiddenKeys(vec.snapshot.req),
        };
        setSnapshot(nextSnap);
        setBaselineSnapshot({
          db: stripForbiddenKeys(nextSnap.db),
          req: stripForbiddenKeys(nextSnap.req),
        });
        setBaselineLabel(vec.description?.trim() || vec.id);
        setPendingScenarioClock(
          resolveScenarioClockPrompt(vec.clock, clock, docTimezone),
        );
        return;
      }

      if (nextKey === "generated") {
        try {
          const generated = generateExampleSnapshot(activeDoc, catalog, {
            subflows,
            anchorClock: clock,
          });
          const nextSnap: FactSnapshot = {
            db: stripForbiddenKeys(generated.snapshot.db),
            req: stripForbiddenKeys(generated.snapshot.req),
          };
          setSnapshot(nextSnap);
          setBaselineSnapshot({
            db: stripForbiddenKeys(nextSnap.db),
            req: stripForbiddenKeys(nextSnap.req),
          });
          setBaselineLabel("Generated example");
          setPendingScenarioClock(null);
        } catch (err) {
          toast.error(
            err instanceof Error
              ? err.message
              : "Could not generate example inputs",
          );
        }
      }
    },
    [activeDoc, catalog, subflows, clock, docTimezone],
  );

  const handleValidationChange = React.useCallback((next: ValidationState) => {
    setValidationState(next);
  }, []);

  // Derived Scenario Strip presentation
  const clockSimulated = isClockSimulated(clock.nowIso, clock.timezone);
  const simulatedClockDateLabel = clockSimulated
    ? formatShortCalendarDate(clock.nowIso, clock.timezone)
    : null;
  const activeClockDateLabel =
    formatShortCalendarDate(clock.nowIso, clock.timezone) ?? "Today";

  const activeTabLabel =
    DRAFT_VIEWS.find((v) => v.id === view)?.label ?? "Overview";

  const breadcrumbs = React.useMemo(() => {
    if (navStack.length === 0) return undefined;
    return [
      ...navStack.map((frame, index) => ({
        id: `${frame.doc.id}-${index}`,
        label: frame.doc.name,
        onClick: () => jumpToStackIndex(index),
      })),
      {
        id: activeDoc.id,
        label: activeDoc.name,
      },
      {
        id: `tab-${view}`,
        label: activeTabLabel,
      },
    ];
  }, [
    navStack,
    activeDoc.id,
    activeDoc.name,
    view,
    activeTabLabel,
    jumpToStackIndex,
  ]);

  const primaryOutcomesForStrip = React.useMemo(() => {
    if (contractSummary.primaryOutputs.length > 0) {
      return contractSummary.primaryOutputs;
    }
    if (!evaluationResult) return [];
    // Fallback for flows without declared exitPort outputKeys
    return Object.keys(evaluationResult.outcome)
      .filter(
        (key) =>
          !key.startsWith("appliedRule.") &&
          catalog.facts[key]?.audience !== "diagnostic" &&
          catalog.facts[key]?.audience !== "legacy" &&
          !catalog.facts[key]?.legacyNote,
      )
      .map(
        (key): OutputFieldSummary => ({
          key,
          label: formatFactLabel(key, catalog),
          valueType: catalog.facts[key]?.valueType,
          audience: "primary",
          producedByStateIds: [evaluationResult.finalState],
          isPassThroughEcho: false,
        }),
      );
  }, [contractSummary.primaryOutputs, evaluationResult, catalog]);

  const answerBannerText = React.useMemo(
    () =>
      buildPlainEnglishAnswerBanner({
        doc: activeDoc,
        evaluationResult,
        primaryOutputs: primaryOutcomesForStrip,
        clock,
      }),
    [activeDoc, evaluationResult, primaryOutcomesForStrip, clock],
  );

  // Command Palette searchable index
  const commandIndex = React.useMemo(() => {
    const otherFlows = workspaceDocs.filter((d) => d.id !== activeDoc.id);

    const steps = Object.entries(activeDoc.logic.states).map(([id, state]) => ({
      flowId: activeDoc.id,
      stateId: id,
      label: state.label?.trim() || humanizeIdentifier(id),
      kind: state.kind,
      childFlowId: state.kind === "subflow" ? state.flowRef.flowId : undefined,
    }));

    const rules: Array<{
      flowId: string;
      flowName: string;
      stateId: string;
      stateLabel: string;
      ruleId: string;
      ruleLabel: string;
    }> = [];

    const collectRulesFromDoc = (targetDoc: LogicDocument) => {
      for (const [stateId, state] of Object.entries(targetDoc.logic.states)) {
        const stateLabel = state.label?.trim() || humanizeIdentifier(stateId);
        if (state.kind === "branch") {
          for (const rule of state.rules) {
            rules.push({
              flowId: targetDoc.id,
              flowName: targetDoc.name,
              stateId,
              stateLabel,
              ruleId: rule.id,
              ruleLabel: rule.label?.trim() || humanizeIdentifier(rule.id),
            });
          }
        } else if (state.kind === "decisionTable") {
          for (const row of state.rows) {
            rules.push({
              flowId: targetDoc.id,
              flowName: targetDoc.name,
              stateId,
              stateLabel,
              ruleId: row.id,
              ruleLabel: row.label?.trim() || humanizeIdentifier(row.id),
            });
          }
        } else if (state.kind === "subflow" && subflows) {
          const child = resolveSubflowDocument(state.flowRef, subflows);
          if (child && child.id !== targetDoc.id) {
            collectRulesFromDoc(child);
          }
        }
      }
    };
    collectRulesFromDoc(activeDoc);

    const manifest = extractCompositeFactManifest(activeDoc, catalog, subflows);
    const inputs = manifest.allFactIds
      .filter((factId) => factNamespaceOf(factId) !== "derived")
      .map((factId) => ({
        factId,
        label: formatFactLabel(factId, catalog),
        refCount: (manifest.readersByFact[factId] ?? []).length,
      }));

    return { otherFlows, steps, rules, inputs };
  }, [workspaceDocs, activeDoc, catalog, subflows]);

  const compositeActive = isCompositeDoc(activeDoc);
  const stateEntries = Object.entries(activeDoc.logic.states);

  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-3 bg-background text-foreground",
        className,
      )}
    >
      <StudioHeader
        doc={activeDoc}
        catalog={catalog}
        canUndo={navStack.length === 0 && canUndo(history)}
        canRedo={navStack.length === 0 && canRedo(history)}
        errorCount={errorCount}
        readOnly={effectiveReadOnly}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onChangeDocument={commitDocument}
        onExportQaPack={onExportQaPack}
        onSave={
          navStack.length > 0 ||
          release ||
          !hasFlowCapability(capability, "author")
            ? undefined
            : onSave
        }
        onPublish={
          navStack.length > 0 ||
          release ||
          !hasFlowCapability(capability, "releaser")
            ? undefined
            : onPublish
        }
        advancedMode={isAdvanced}
        onAdvancedModeChange={handleAdvancedModeChange}
        breadcrumbs={breadcrumbs}
        onBack={navStack.length > 0 ? handleNavigateBack : undefined}
        invalidInputCount={validationState.invalidFactIds.length}
        onOpenCommandPalette={() => setCommandOpen(true)}
      />

      {release &&
        navStack.length === 0 &&
        hasFlowCapability(capability, "author") && (
          <StudioReleaseControls
            key={release.state.flowId}
            document={activeDoc}
            release={release}
            errorCount={errorCount}
            readOnly={effectiveReadOnly}
          />
        )}

      {/* Persistent Active Scenario Strip */}
      <Card
        aria-label="Active scenario summary"
        className="min-w-0 border-border bg-card shadow-none"
      >
        <CardContent className="space-y-3 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Label
                htmlFor={`${uid}-scenario-select`}
                className="text-xs font-medium text-muted-foreground"
              >
                Scenario
              </Label>
              <Select
                id={`${uid}-scenario-select`}
                aria-label="Active scenario preset"
                value={activeScenarioKey}
                onChange={(event) => handleSelectScenario(event.target.value)}
                searchable={activeDoc.contract.conformanceVectors.length > 4}
                searchPlaceholder="Search scenarios…"
                className="h-8 max-w-[65vw]"
              >
                {activeDoc.contract.conformanceVectors.map((vec, index) => (
                  <option key={vec.id} value={`vector:${index}`}>
                    {vec.description?.trim() || vec.id}
                  </option>
                ))}
                <option value="generated">Generated example</option>
              </Select>
              {activeScenarioKey === "" && (
                <Badge variant="outline" className="min-h-7 text-[11px]">
                  Custom inputs
                </Badge>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <div className="flex min-h-8 items-center gap-1.5 rounded-md border border-border bg-muted/30 px-2.5 text-xs">
                <Clock
                  aria-hidden="true"
                  className="h-3.5 w-3.5 text-muted-foreground"
                />
                <span className="font-medium text-foreground">
                  {clockSimulated
                    ? activeClockDateLabel
                    : `Today (${activeClockDateLabel})`}
                </span>
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-8 px-2.5 text-xs"
                onClick={() =>
                  handleChangeClock({
                    ...clock,
                    nowIso: shiftIsoByDays(clock.nowIso, -7),
                  })
                }
              >
                -7d
              </Button>
              <Button
                type="button"
                variant={clockSimulated ? "secondary" : "outline"}
                size="sm"
                className="min-h-8 px-2.5 text-xs"
                onClick={handleResetClockToToday}
              >
                Today
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-8 px-2.5 text-xs"
                onClick={() =>
                  handleChangeClock({
                    ...clock,
                    nowIso: shiftIsoByDays(clock.nowIso, 7),
                  })
                }
              >
                +7d
              </Button>

              {clockSimulated && simulatedClockDateLabel && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge
                    variant="warning"
                    className="min-h-8 gap-1 px-2.5 text-xs font-medium"
                  >
                    <Calendar aria-hidden="true" className="h-3.5 w-3.5" />
                    Simulated date: {simulatedClockDateLabel}
                  </Badge>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-8 px-2.5 text-xs"
                    onClick={handleResetClockToToday}
                  >
                    Use Today
                  </Button>
                </div>
              )}

              {!clockSimulated && pendingScenarioClock && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-8 px-2.5 text-xs"
                  onClick={() => {
                    handleChangeClock({
                      nowIso: pendingScenarioClock.nowIso,
                      timezone: pendingScenarioClock.timezone,
                    });
                    setPendingScenarioClock(null);
                  }}
                >
                  Use scenario date ({pendingScenarioClock.label})
                </Button>
              )}
            </div>
          </div>

          {validationState.hasInvalidInputs ? (
            <Alert variant="destructive" role="alert">
              <CircleAlert aria-hidden="true" />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <AlertTitle>
                    Results paused — fix{" "}
                    {pluralize(
                      validationState.invalidFactIds.length,
                      "invalid input",
                    )}{" "}
                    to recalculate
                  </AlertTitle>
                  <AlertDescription>
                    Previous dates and results are hidden until all highlighted
                    input errors are resolved.
                  </AlertDescription>
                </div>
                {view !== "test" && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-8 text-xs"
                    onClick={() => switchView("test")}
                  >
                    Fix inputs in Test
                  </Button>
                )}
              </div>
            </Alert>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/25 px-3 py-2 text-xs">
                <p
                  aria-live="polite"
                  className="min-w-0 flex-1 font-medium text-foreground"
                >
                  {answerBannerText}
                </p>
                <div
                  aria-label="Rule status legend"
                  className="flex shrink-0 flex-wrap items-center gap-2 text-[11px] text-muted-foreground"
                >
                  <span>✓ Matched</span>
                  <span>✕ Skipped</span>
                  <span>· Not reached</span>
                </div>
              </div>

              {primaryOutcomesForStrip.length > 0 && (
                <div
                  className={cn(
                    "grid gap-2",
                    primaryOutcomesForStrip.length <= 2
                      ? "grid-cols-1 sm:grid-cols-2"
                      : primaryOutcomesForStrip.length <= 3
                        ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3"
                        : "grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-6",
                  )}
                >
                  {primaryOutcomesForStrip.map((out) => {
                    const rawValue = evaluationResult?.outcome[out.key];
                    const countdown = formatDeadlineCountdown(rawValue, clock);
                    const targetStateId = out.producedByStateIds[0];

                    return (
                      <Button
                        key={out.key}
                        type="button"
                        variant="outline"
                        className={cn(
                          "group h-auto min-h-8 w-full flex-col items-start justify-between gap-1 px-2.5 py-2 text-left font-normal whitespace-normal",
                          countdown?.isOverdue
                            ? "border-danger/40 bg-danger/5 hover:bg-danger/10"
                            : countdown?.isDueToday
                              ? "border-warning/40 bg-warning/5 hover:bg-warning/10"
                              : countdown
                                ? "border-border bg-card hover:bg-accent/50"
                                : "border-border bg-card hover:bg-accent/50",
                        )}
                        onClick={() => {
                          if (
                            targetStateId &&
                            Object.hasOwn(activeDoc.logic.states, targetStateId)
                          ) {
                            openStateRules(targetStateId);
                          } else {
                            switchView("test");
                          }
                        }}
                      >
                        <div className="flex w-full items-start justify-between gap-1.5">
                          <span className="line-clamp-2 text-[11px] font-medium leading-tight text-muted-foreground [overflow-wrap:anywhere]">
                            {out.label}
                          </span>
                          <ArrowUpRight
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover:opacity-100"
                          />
                        </div>
                        {countdown ? (
                          <div className="flex w-full flex-wrap items-center justify-between gap-1">
                            <span className="text-sm font-semibold tabular-nums text-foreground">
                              {countdown.formattedDate}
                            </span>
                            <Badge
                              variant={
                                countdown.isOverdue
                                  ? "destructive"
                                  : countdown.isDueToday
                                    ? "warning"
                                    : "success"
                              }
                              className="px-1.5 py-0 text-[10px]"
                            >
                              {countdown.relativeLabel}
                            </Badge>
                          </div>
                        ) : (
                          <span className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                            {rawValue !== undefined
                              ? formatScalarValuePlain(rawValue)
                              : "Not calculated"}
                          </span>
                        )}
                      </Button>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      <Tabs
        value={view}
        onValueChange={(nextVal) => {
          const next = DRAFT_VIEWS.find(({ id }) => id === nextVal);
          if (!next) return;
          switchView(next.id);
        }}
        className="min-w-0"
      >
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 max-w-full overflow-x-auto">
            <TabsList
              aria-label="Draft views"
              className="h-auto min-h-9 w-max flex-nowrap justify-start"
            >
              {DRAFT_VIEWS.map(({ id, label, icon: Icon }) => (
                <TabsTrigger
                  key={id}
                  ref={id === "rules" ? rulesButtonRef : undefined}
                  value={id}
                  className="min-h-8 shrink-0 gap-1.5 px-2.5"
                >
                  <Icon aria-hidden="true" className="size-3.5" />
                  {label}
                  {id === "diagnostics" && diagnostics.length > 0 && (
                    <span className="rounded bg-background px-1 tabular-nums text-muted-foreground">
                      {diagnostics.length}
                    </span>
                  )}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          {view === "rules" && stateEntries.length > 0 && (
            <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
              <span>{isAdvanced ? "State" : "Step"}</span>
              <Select
                aria-label={isAdvanced ? "Select a state" : "Select a step"}
                value={
                  selectedStateId ??
                  (compositeActive ? "__all__" : activeDoc.logic.initialState)
                }
                onChange={(event) =>
                  handleSelectSingleState(
                    event.target.value === "__all__"
                      ? null
                      : event.target.value,
                  )
                }
                searchable
                className="h-8 min-w-0 max-w-[55vw]"
              >
                {compositeActive && <option value="__all__">All steps</option>}
                {stateEntries.map(([id, state]) => (
                  <option key={id} value={id}>
                    {state.label?.trim() ||
                      (isAdvanced ? id : humanizeIdentifier(id))}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>

        <TabsContent value={view} className="mt-0 min-w-0">
          {view === "overview" && (
            <div className="space-y-4">
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-8"
                  onClick={() => switchView("rules")}
                >
                  <ListChecks aria-hidden="true" /> Inspect rules
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-8"
                  onClick={() => switchView("test")}
                >
                  <Play aria-hidden="true" /> Test a scenario
                </Button>
              </div>
              <FlowPurpose
                document={activeDoc}
                catalog={catalog}
                subflows={subflows}
                advancedMode={isAdvanced}
              />
              <FlowComposition
                document={activeDoc}
                catalog={catalog}
                subflows={subflows}
                evaluationResult={
                  validationState.hasInvalidInputs ? null : evaluationResult
                }
                clock={clock}
                hasInvalidInputs={validationState.hasInvalidInputs}
                advancedMode={isAdvanced}
                onSelectState={openStateRules}
                onOpenSubflow={handleOpenSubflow}
              />
            </div>
          )}

          <div
            ref={splitRef}
            hidden={view !== "rules" && view !== "graph"}
            className={cn(
              "min-w-0",
              view === "graph" &&
                "flex flex-col gap-3 lg:flex-row lg:items-start lg:gap-0",
            )}
          >
            {graphOpened && (
              <div
                hidden={view !== "graph"}
                className={cn(
                  "min-w-0 flex-1",
                  view === "graph" && "flex flex-col",
                )}
              >
                <div className="flex min-w-0" style={{ height: graphHeight }}>
                  <FlowCanvas
                    doc={activeDoc}
                    selectedStateId={selectedStateId}
                    selectedStateIds={selectedStateIds}
                    onSelectState={setSelectedStateId}
                    onSelectionChange={setSelectedStateIds}
                    onChangeDocument={commitDocument}
                    onCreateSubflow={
                      navStack.length === 0 ? onCreateSubflow : undefined
                    }
                    diagnostics={diagnostics}
                    coverage={bulkResult?.coverage ?? null}
                    evaluationResult={
                      validationState.hasInvalidInputs ? null : evaluationResult
                    }
                    readOnly={effectiveReadOnly}
                    catalog={catalog}
                    subflows={subflows}
                    onOpenSubflow={handleOpenSubflow}
                    spotlightFactId={spotlightFactId}
                    onClearSpotlight={() => setSpotlightFactId(null)}
                    advancedMode={isAdvanced}
                    isVisible={view === "graph"}
                    className="h-full min-w-0 flex-1"
                  />
                </div>
                {/* biome-ignore lint/a11y/useSemanticElements: A focusable, interactive splitter cannot use an hr element. */}
                <div
                  role="separator"
                  aria-label="Resize graph height"
                  aria-orientation="horizontal"
                  aria-valuemin={420}
                  aria-valuemax={1000}
                  aria-valuenow={graphHeight}
                  tabIndex={0}
                  title="Drag or use arrow keys to resize graph height; double-click to reset"
                  className="flex h-6 cursor-row-resize touch-none items-center justify-center gap-1 rounded bg-muted/50 text-xs text-muted-foreground hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
                  onPointerDown={(event) => {
                    resizeStartRef.current = {
                      y: event.clientY,
                      height: graphHeight,
                    };
                    event.currentTarget.setPointerCapture(event.pointerId);
                  }}
                  onPointerMove={(event) => {
                    if (
                      resizeStartRef.current &&
                      event.currentTarget.hasPointerCapture(event.pointerId)
                    ) {
                      setGraphHeight(
                        clamp(
                          resizeStartRef.current.height +
                            event.clientY -
                            resizeStartRef.current.y,
                          420,
                          1000,
                        ),
                      );
                    }
                  }}
                  onPointerUp={() => {
                    resizeStartRef.current = null;
                  }}
                  onPointerCancel={() => {
                    resizeStartRef.current = null;
                  }}
                  onDoubleClick={() => setGraphHeight(600)}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                      event.preventDefault();
                      setGraphHeight((height) =>
                        clamp(
                          height + (event.key === "ArrowDown" ? 20 : -20),
                          420,
                          1000,
                        ),
                      );
                    } else if (event.key === "Home" || event.key === "End") {
                      event.preventDefault();
                      setGraphHeight(event.key === "Home" ? 420 : 1000);
                    }
                  }}
                >
                  <GripHorizontal className="h-4 w-4" aria-hidden="true" />
                  <span>Drag to resize graph</span>
                </div>
              </div>
            )}

            {view === "graph" && graphOpened && (
              // biome-ignore lint/a11y/useSemanticElements: A focusable, interactive splitter cannot use an hr element.
              <div
                role="separator"
                aria-label="Resize graph and inspector"
                aria-orientation="vertical"
                aria-valuemin={25}
                aria-valuemax={65}
                aria-valuenow={inspectorWidth}
                aria-valuetext={`Inspector ${Math.round(inspectorWidth)} percent wide`}
                tabIndex={0}
                title="Drag or use arrow keys to resize panels; double-click to reset"
                className="hidden w-5 shrink-0 cursor-col-resize touch-none items-center justify-center self-stretch rounded bg-muted/50 text-muted-foreground hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring lg:flex"
                onPointerDown={(event) =>
                  event.currentTarget.setPointerCapture(event.pointerId)
                }
                onPointerMove={(event) => {
                  if (
                    !event.currentTarget.hasPointerCapture(event.pointerId) ||
                    !splitRef.current
                  )
                    return;
                  const bounds = splitRef.current.getBoundingClientRect();
                  setInspectorWidth(
                    clamp(
                      ((bounds.right - event.clientX) / bounds.width) * 100,
                      25,
                      65,
                    ),
                  );
                }}
                onDoubleClick={() => setInspectorWidth(35)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                    event.preventDefault();
                    setInspectorWidth((width) =>
                      clamp(
                        width + (event.key === "ArrowLeft" ? 5 : -5),
                        25,
                        65,
                      ),
                    );
                  } else if (event.key === "Home" || event.key === "End") {
                    event.preventDefault();
                    setInspectorWidth(event.key === "Home" ? 65 : 25);
                  }
                }}
              >
                <GripVertical className="h-4 w-4" aria-hidden="true" />
              </div>
            )}
            <div
              className={cn(
                "min-w-0",
                view === "graph" &&
                  "lg:max-h-[var(--graph-height)] lg:w-[var(--inspector-width)] lg:overflow-auto",
              )}
              style={
                {
                  "--inspector-width": `${inspectorWidth}%`,
                  "--graph-height": `${graphHeight}px`,
                } as React.CSSProperties
              }
            >
              <RuleMatrixEditor
                doc={activeDoc}
                stateId={selectedStateId}
                catalog={catalog}
                onChangeDocument={commitDocument}
                diagnostics={diagnostics}
                coverage={bulkResult?.coverage ?? null}
                availableSubflows={availableSubflows}
                subflows={subflows}
                evaluationResult={
                  validationState.hasInvalidInputs ? null : evaluationResult
                }
                clock={clock}
                advancedMode={isAdvanced}
                onOpenSubflow={handleOpenSubflow}
                onSelectState={handleSelectSingleState}
                readOnly={effectiveReadOnly}
              />
            </div>
          </div>

          <div hidden={view !== "test"}>
            <PlaygroundDrawer
              doc={activeDoc}
              catalog={catalog}
              subflows={subflows}
              snapshot={snapshot}
              onChangeSnapshot={setSnapshot}
              evaluationResult={
                validationState.hasInvalidInputs ? null : evaluationResult
              }
              onEvaluationResult={setEvaluationResult}
              bulkResult={bulkResult}
              onBulkResult={setBulkResult}
              onSelectState={openStateRules}
              onLoadRealSnapshot={
                hasFlowCapability(capability, "debugger")
                  ? onLoadRealSnapshot
                  : undefined
              }
              onVerifyApiParity={onVerifyApiParity}
              clock={clock}
              onChangeClock={handleChangeClock}
              baselineSnapshot={baselineSnapshot}
              baselineLabel={baselineLabel}
              onValidationChange={handleValidationChange}
              advancedMode={isAdvanced}
              onOpenSubflow={handleOpenSubflow}
            />
          </div>

          <div hidden={view !== "diagnostics"}>
            <DiagnosticsSidebar
              doc={activeDoc}
              catalog={catalog}
              diagnostics={diagnostics}
              onSelectState={openStateRules}
              onApplyGapSuggestion={(diagnostic) => {
                handleApplyGapSuggestion(diagnostic);
                switchView("rules");
                rulesButtonRef.current?.focus();
              }}
              readOnly={effectiveReadOnly}
              subflows={subflows}
              workspaceDocs={workspaceDocs}
              advancedMode={isAdvanced}
              spotlightFactId={spotlightFactId}
              onSpotlightFact={handleSpotlightFact}
              onJumpToRule={handleJumpToRule}
            />
          </div>
        </TabsContent>
      </Tabs>

      <CommandDialog open={commandOpen} onOpenChange={setCommandOpen}>
        <CommandInput placeholder="Search flows, steps, rules, and inputs..." />
        <CommandList>
          <CommandEmpty>No matching items found.</CommandEmpty>

          {commandIndex.otherFlows.length > 0 && (
            <CommandGroup heading="Flows">
              {commandIndex.otherFlows.map((flowDoc) => (
                <CommandItem
                  key={`${flowDoc.id}-${flowDoc.version ?? 1}`}
                  value={`flow ${flowDoc.name} ${isAdvanced ? flowDoc.id : ""}`}
                  onSelect={() => {
                    setCommandOpen(false);
                    if (flowDoc.id === rootDoc.id && navStack.length > 0) {
                      jumpToStackIndex(0);
                    } else {
                      handleOpenSubflow(
                        flowDoc.id,
                        flowDoc.version !== undefined
                          ? String(flowDoc.version)
                          : undefined,
                      );
                    }
                  }}
                >
                  <Layers aria-hidden="true" />
                  <span className="truncate">{flowDoc.name}</span>
                  {isAdvanced && (
                    <span className="ml-auto font-mono text-[11px] text-muted-foreground">
                      {flowDoc.id}
                    </span>
                  )}
                </CommandItem>
              ))}
            </CommandGroup>
          )}

          {commandIndex.otherFlows.length > 0 &&
            commandIndex.steps.length > 0 && <CommandSeparator />}

          {commandIndex.steps.length > 0 && (
            <CommandGroup heading="Steps">
              {commandIndex.steps.map((step) => (
                <CommandItem
                  key={`step-${step.stateId}`}
                  value={`step ${step.label} ${isAdvanced ? step.stateId : ""}`}
                  onSelect={() => {
                    setCommandOpen(false);
                    if (step.childFlowId && (subflows || onOpenSubflow)) {
                      handleOpenSubflow(step.childFlowId);
                    } else {
                      openStateRules(step.stateId);
                    }
                  }}
                >
                  <GitBranch aria-hidden="true" />
                  <span className="truncate">{step.label}</span>
                  {isAdvanced && (
                    <span className="ml-auto font-mono text-[11px] text-muted-foreground">
                      {step.stateId}
                    </span>
                  )}
                </CommandItem>
              ))}
            </CommandGroup>
          )}

          {commandIndex.rules.length > 0 && (
            <>
              <CommandSeparator />
              <CommandGroup heading="Rules">
                {commandIndex.rules.map((rule) => (
                  <CommandItem
                    key={`rule-${rule.flowId}-${rule.stateId}-${rule.ruleId}`}
                    value={`rule ${rule.ruleLabel} ${rule.stateLabel} ${rule.flowName} ${isAdvanced ? rule.ruleId : ""}`}
                    onSelect={() => {
                      setCommandOpen(false);
                      handleJumpToRule({
                        flowId: rule.flowId,
                        stateId: rule.stateId,
                        ruleId: rule.ruleId,
                      });
                    }}
                  >
                    <ListChecks aria-hidden="true" />
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{rule.ruleLabel}</span>
                      <span className="truncate text-[11px] text-muted-foreground">
                        {rule.flowId === activeDoc.id
                          ? rule.stateLabel
                          : `${rule.flowName} · ${rule.stateLabel}`}
                      </span>
                    </div>
                    {isAdvanced && (
                      <span className="ml-auto font-mono text-[11px] text-muted-foreground">
                        {rule.ruleId}
                      </span>
                    )}
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          )}

          {commandIndex.inputs.length > 0 && (
            <>
              <CommandSeparator />
              <CommandGroup heading="Inputs (highlight on Graph)">
                {commandIndex.inputs.map((input) => (
                  <CommandItem
                    key={`input-${input.factId}`}
                    value={`input ${input.label} ${isAdvanced ? input.factId : ""}`}
                    onSelect={() => {
                      setCommandOpen(false);
                      handleSpotlightFact(input.factId);
                    }}
                  >
                    <Sparkles aria-hidden="true" />
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{input.label}</span>
                      <span className="truncate text-[11px] text-muted-foreground">
                        {pluralize(input.refCount, "reference")}
                        {isAdvanced ? ` · ${input.factId}` : ""}
                      </span>
                    </div>
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          )}
        </CommandList>
      </CommandDialog>
    </div>
  );
}
