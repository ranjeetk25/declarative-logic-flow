import {
  ArrowUpRight,
  BookOpen,
  Calendar,
  Check,
  CircleAlert,
  CircleCheck,
  Clock,
  Copy,
  Download,
  FileText,
  GitBranch,
  GripHorizontal,
  GripVertical,
  Layers,
  ListChecks,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import {
  type BulkRunResult,
  buildRuleCoverageMatrix,
  generateExampleSnapshot,
  previewScenarioImpact,
  splitFlatFactsToSnapshot,
  synthesizeRuleCoverageScenarios,
} from "../contract";
import {
  type ConformanceVector,
  type EvaluationResult,
  type FactCatalog,
  type FactSnapshot,
  type LogicDocument,
  type OutputFieldSummary,
  type StateTraceStep,
  type StaticDiagnostic,
  analyzeLogicDocument,
  canonicalizeJson,
  computeLogicHash,
  computeSemanticFlowDiff,
  describeConditionNode,
  describeRuleAssignments,
  describeRuleThenSentence,
  detectDuplicateFlowNames,
  detectFlowPatterns,
  diffLogicDocuments,
  evaluateFlow,
  extractCompositeFactManifest,
  factNamespaceOf,
  formatFactLabel,
  formatOutputValueDisplay,
  humanizeIdentifier,
  parseToEpochMs,
  resolveEffectiveView,
  resolveSubflowDocument,
  summarizeFlowContract,
  toCalendarDateString,
} from "../core";
import { hasFlowCapability } from "../core/ports";
import { DiagnosticsSidebar } from "./DiagnosticsSidebar";
import { FlowCanvas } from "./FlowCanvas";
import { FlowComposition } from "./FlowComposition";
import { FlowPurpose } from "./FlowPurpose";
import { LogicDocumentDiff } from "./LogicDocumentDiff";
import { OutcomeChainJourneyBanner } from "./OutcomeChainEditor";
import { PatternViewBar } from "./PatternViewBar";
import { PlaygroundDrawer, shiftIsoByDays } from "./PlaygroundDrawer";
import { RuleMatrixEditor } from "./RuleMatrixEditor";
import { SourceAnchor } from "./SourceAnchor";
import { StudioHeader } from "./StudioHeader";
import { StudioReleaseControls } from "./StudioReleaseControls";
import { StudioScenarioChanges } from "./StudioScenarioChanges";
import { formatOutputLabel, formatStateLabel } from "./displayLabels";
import {
  getEligiblePatternViews,
  readSessionViewOverride,
  setDocumentDefaultView,
  writeSessionViewOverride,
} from "./patternViews";
import { getStudioDraftChanges } from "./studioDraft";
import {
  type StudioHistoryState,
  type StudioSearchItem,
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
  rankStudioSearchItems,
  readStudioUrlState,
  reconcileControlledValueSync,
  redoStudioHistory,
  stripForbiddenKeys,
  undoStudioHistory,
  updateState,
  writeStudioUrlState,
} from "./studioState";
import {
  compareStudioServiceRules,
  getStudioTrustStatus,
  renderPrintableStudioReport,
} from "./studioTrust";
import {
  buildResultExplanationCards,
  diffOutcomeImpacts,
  diffSnapshots,
  extractUnifiedStepRows,
  formatExplanationExport,
  normalizeTimezoneForDisplay,
} from "./tracePresentation";
import type { LogicStudioProps, StudioLensView } from "./types";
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
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "./ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Select } from "./ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import { Textarea } from "./ui/textarea";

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
  scenario?: Pick<ConformanceVector, "currentState" | "event">,
): EvaluationResult | null {
  try {
    return evaluateFlow(
      doc,
      {
        snapshot,
        clock,
        subflows,
        allowStubs: true,
        currentState: scenario?.currentState,
        event: scenario?.event,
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
        vec,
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
      const stepLabel =
        overrideStepLabel ?? formatStateLabel(step.stateId, currentDoc);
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

  const finalLabel = formatStateLabel(evaluationResult.finalState, doc);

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
          : formatOutputValueDisplay(out.key, raw, doc).label,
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

function downloadTextArtifact(
  filename: string,
  content: string,
  mimeType: string,
): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const blob = new Blob([content], { type: mimeType });
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  link.click();
  if (typeof window !== "undefined") {
    window.setTimeout(() => URL.revokeObjectURL(href), 1000);
  }
}

function parseJsonRecordToSnapshot(
  rawJson: string,
  catalog: FactCatalog,
): FactSnapshot {
  const parsed = stripForbiddenKeys(JSON.parse(rawJson)) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Paste a JSON object representing input fields.");
  }
  const obj = parsed as Record<string, unknown>;
  const hasDbBucket =
    "db" in obj &&
    obj.db !== null &&
    typeof obj.db === "object" &&
    !Array.isArray(obj.db);
  const hasReqBucket =
    "req" in obj &&
    obj.req !== null &&
    typeof obj.req === "object" &&
    !Array.isArray(obj.req);
  if (hasDbBucket || hasReqBucket) {
    return {
      db: hasDbBucket ? (obj.db as Record<string, unknown>) : {},
      req: hasReqBucket ? (obj.req as Record<string, unknown>) : {},
    };
  }
  const normalizedFlat: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (!key.startsWith("db.") && !key.startsWith("req.")) {
      if (Object.hasOwn(catalog.facts, `db.${key}`)) {
        normalizedFlat[`db.${key}`] = val;
        continue;
      }
      if (Object.hasOwn(catalog.facts, `req.${key}`)) {
        normalizedFlat[`req.${key}`] = val;
        continue;
      }
    }
    normalizedFlat[key] = val;
  }
  return splitFlatFactsToSnapshot(normalizedFlat);
}

/**
 * Complete visual Rule & Flow Studio embedding `<FlowCanvas />`,
 * `<RuleMatrixEditor />`, `<DiagnosticsSidebar />`, `<PlaygroundDrawer />`,
 * `<DateTimeline />`, active scenario strip, `Cmd+K` palette, 4 persona lenses,
 * and `<StudioHeader />`.
 */
export function LogicStudio({
  value,
  baselineDocument,
  editTarget,
  parentPreviewDocument,
  parentPreviewScenario,
  previewSubflows,
  previewBaselineSubflows,
  workspaceHasDrafts = false,
  workspaceHasSavedChanges = false,
  initialWorkspaceScenario,
  focusRulesOnOpen,
  onWorkspaceScenarioChange,
  onChange,
  catalog,
  availableSubflows,
  subflows,
  onOpenSubflow,
  openSubflowsInWorkspace = false,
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
  lensView: controlledLensView,
  defaultLensView = "logic",
  onLensViewChange,
  editMode: controlledEditMode,
  defaultEditMode = false,
  onEditModeChange,
  writable = true,
  parityReport: suppliedParityReport,
  onRepinSubflow,
  className,
}: LogicStudioProps): React.JSX.Element {
  const hostReadOnly =
    requestedReadOnly || !writable || !hasFlowCapability(capability, "author");
  const uid = React.useId();

  const initialUrlState = React.useMemo(() => readStudioUrlState(), []);

  const [uncontrolledLens, setUncontrolledLens] =
    React.useState<StudioLensView>(
      () => initialUrlState.view ?? defaultLensView ?? "logic",
    );
  const activeLens = controlledLensView ?? uncontrolledLens;

  const handleLensViewChange = React.useCallback(
    (next: StudioLensView) => {
      if (controlledLensView === undefined) {
        setUncontrolledLens(next);
      }
      onLensViewChange?.(next);
      writeStudioUrlState({ view: next });
    },
    [controlledLensView, onLensViewChange],
  );

  const [uncontrolledEditMode, setUncontrolledEditMode] =
    React.useState<boolean>(() =>
      hostReadOnly ? false : (initialUrlState.edit ?? defaultEditMode),
    );
  const isEditMode = hostReadOnly
    ? false
    : (controlledEditMode ?? uncontrolledEditMode);

  const handleEditModeChange = React.useCallback(
    (next: boolean) => {
      const resolved = hostReadOnly ? false : next;
      if (controlledEditMode === undefined) {
        setUncontrolledEditMode(resolved);
      }
      onEditModeChange?.(resolved);
      writeStudioUrlState({ edit: resolved });
    },
    [controlledEditMode, hostReadOnly, onEditModeChange],
  );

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
  const currentLogicHash = React.useMemo(
    () => computeLogicHash(activeDoc.logic),
    [activeDoc.logic],
  );
  const trust = getStudioTrustStatus(
    activeDoc,
    suppliedParityReport,
    currentLogicHash,
    catalog.version,
  );
  const parityReport = trust.report;
  const canEditRootInHost = !hostReadOnly && navStack.length === 0;
  const effectiveReadOnly =
    hostReadOnly ||
    !isEditMode ||
    activeLens !== "logic" ||
    navStack.length > 0;
  const priorityBranchId = React.useMemo(() => {
    const states = Object.entries(activeDoc.logic.states);
    const branches = states.filter(([, state]) => state.kind === "branch");
    return branches.length === 1 &&
      states.filter(([, state]) => state.kind === "terminal").length <= 2 &&
      states.every(([, state]) =>
        ["branch", "compute", "terminal"].includes(state.kind),
      )
      ? branches[0]?.[0]
      : undefined;
  }, [activeDoc.logic.states]);
  const linearComposition = React.useMemo(() => {
    const { initialState, states } = activeDoc.logic;
    const visited = new Set<string>();
    let current = initialState;
    while (!visited.has(current)) {
      const state = states[current];
      if (state?.kind === "terminal") {
        return (
          visited.size > 0 && visited.size + 1 === Object.keys(states).length
        );
      }
      if (state?.kind !== "subflow") return false;
      const targets = new Set(Object.values(state.outputRoutes));
      if (state.defaultTarget) targets.add(state.defaultTarget);
      if (targets.size !== 1) return false;
      const next = targets.values().next().value;
      if (!next) return false;
      visited.add(current);
      current = next;
    }
    return false;
  }, [activeDoc.logic]);
  const graphAvailable =
    !priorityBranchId && (!linearComposition || isAdvanced);

  const initialStateId =
    initialUrlState.step &&
    Object.hasOwn(activeDoc.logic.states, initialUrlState.step)
      ? initialUrlState.step
      : (priorityBranchId ?? defaultStateSelectionForDoc(activeDoc));
  const [selectedStateId, setSelectedStateId] = React.useState<string | null>(
    initialStateId,
  );
  const [selectedStateIds, setSelectedStateIds] = React.useState<string[]>(
    () => (initialStateId ? [initialStateId] : []),
  );
  const [focusedRuleId, setFocusedRuleId] = React.useState(
    initialUrlState.rule,
  );

  const [view, setView] = React.useState<DraftViewId>(() =>
    priorityBranchId && !initialUrlState.tab && openSubflowsInWorkspace
      ? "rules"
      : (initialUrlState.tab ?? "overview"),
  );
  const [graphOpened, setGraphOpened] = React.useState<boolean>(
    () => initialUrlState.tab === "graph",
  );
  React.useEffect(() => {
    if (graphAvailable || view !== "graph") return;
    const fallback = priorityBranchId ? "rules" : "overview";
    setView(fallback);
    writeStudioUrlState({ tab: fallback, step: priorityBranchId });
  }, [graphAvailable, priorityBranchId, view]);
  React.useEffect(() => {
    const handlePopState = () => {
      const urlState = readStudioUrlState();
      const tab = urlState.tab ?? "overview";
      setView(tab);
      setPolicyQuery(urlState.q ?? "");
      setFocusedRuleId(urlState.rule);
      const step =
        urlState.step && Object.hasOwn(activeDoc.logic.states, urlState.step)
          ? urlState.step
          : defaultStateSelectionForDoc(activeDoc);
      setSelectedStateId(step);
      setSelectedStateIds(step ? [step] : []);
      if (tab === "graph") setGraphOpened(true);
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [activeDoc]);
  const [spotlightFactId, setSpotlightFactId] = React.useState<string | null>(
    null,
  );
  const [commandOpen, setCommandOpen] = React.useState(false);
  const [commandQuery, setCommandQuery] = React.useState("");
  const [policyQuery, setPolicyQuery] = React.useState(initialUrlState.q ?? "");
  const [policyGrouping, setPolicyGrouping] = React.useState<
    "step" | "outcome"
  >("step");
  const [jsonRecordOpen, setJsonRecordOpen] = React.useState(false);
  const [jsonRecordDraft, setJsonRecordDraft] = React.useState("");
  const [jsonRecordError, setJsonRecordError] = React.useState<string | null>(
    null,
  );
  const [resetConfirmOpen, setResetConfirmOpen] = React.useState(false);
  const parityRequest = React.useRef(0);
  const parityTargetKey = JSON.stringify([
    activeDoc.id,
    currentLogicHash,
    activeDoc.meta?.sourceRevision,
    activeDoc.timezone,
    catalog.version,
  ]);
  const [liveParityResult, setLiveParityState] = React.useState<{
    target: string;
    pending: boolean;
    error: string | null;
    ok: boolean | null;
  }>();
  const liveParityState =
    liveParityResult?.target === parityTargetKey ? liveParityResult : undefined;

  const [inspectorWidth, setInspectorWidth] = React.useState(35);
  const [graphHeight, setGraphHeight] = React.useState(700);
  const splitRef = React.useRef<HTMLDivElement>(null);
  const resizeStartRef = React.useRef<{ y: number; height: number } | null>(
    null,
  );
  const clamp = (val: number, min: number, max: number) =>
    Math.max(min, Math.min(max, val));
  const rulesButtonRef = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    if (!focusRulesOnOpen) return;
    const rules = rulesButtonRef.current;
    rules?.focus({ preventScroll: true });
    rules?.scrollIntoView({ block: "nearest" });
  }, [focusRulesOnOpen]);

  // Lifted Clock, Scenario, Snapshot, Baseline, Validation & Evaluation State
  const docTimezone = normalizeTimezoneForDisplay(
    activeDoc.timezone ?? catalog.defaultTimezone,
    "UTC",
  );
  const initialResolvedClock = React.useMemo(() => {
    if (
      initialUrlState.now &&
      parseToEpochMs(initialUrlState.now, docTimezone) !== null
    ) {
      return {
        nowIso: initialUrlState.now,
        timezone: docTimezone,
      };
    }
    return getRealTodayClock(docTimezone);
  }, [initialUrlState.now, docTimezone]);

  const workspaceClock = initialWorkspaceScenario && {
    nowIso: initialWorkspaceScenario.clock.nowIso,
    timezone: initialWorkspaceScenario.clock.timezone ?? docTimezone,
  };
  const [clock, setClock] = React.useState<{
    nowIso: string;
    timezone: string;
  }>(() => workspaceClock ?? initialResolvedClock);

  const initialScenarioRef = React.useRef<ScenarioInitResult | null>(null);
  if (initialScenarioRef.current === null) {
    initialScenarioRef.current =
      initialWorkspaceScenario && workspaceClock
        ? {
            snapshot: initialWorkspaceScenario.snapshot,
            baselineSnapshot: initialWorkspaceScenario.snapshot,
            baselineLabel: initialWorkspaceScenario.label,
            activeScenarioKey: "workspace",
            pendingScenarioClock: null,
            evaluationResult: safeEvaluateFlow(
              activeDoc,
              initialWorkspaceScenario.snapshot,
              workspaceClock,
              catalog,
              subflows,
              initialWorkspaceScenario,
            ),
          }
        : initializeScenarioForDoc({
            doc: activeDoc,
            catalog,
            subflows,
            clock: initialResolvedClock,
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
  const scenarioVector = activeScenarioKey.startsWith("vector:")
    ? activeDoc.contract.conformanceVectors[Number(activeScenarioKey.slice(7))]
    : activeScenarioKey === "workspace"
      ? initialWorkspaceScenario
      : undefined;
  React.useEffect(() => {
    onWorkspaceScenarioChange?.({
      snapshot,
      clock,
      label: activeScenarioKey ? baselineLabel : "Custom inputs",
      currentState: scenarioVector?.currentState,
      event: scenarioVector?.event,
    });
  }, [
    activeScenarioKey,
    baselineLabel,
    clock,
    onWorkspaceScenarioChange,
    scenarioVector,
    snapshot,
  ]);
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
  const [sessionViewOverride, setSessionViewOverride] = React.useState<
    string | null
  >(() => readSessionViewOverride(activeDoc.id, initialStateId ?? undefined));
  React.useEffect(() => {
    setSessionViewOverride(
      readSessionViewOverride(activeDoc.id, selectedStateId ?? undefined),
    );
  }, [activeDoc.id, selectedStateId]);
  const handleSelectSessionView = React.useCallback(
    (viewId: string) => {
      setSessionViewOverride(viewId);
      writeSessionViewOverride(
        activeDoc.id,
        viewId,
        selectedStateId ?? undefined,
      );
    },
    [activeDoc.id, selectedStateId],
  );
  const detectedFlowPatterns = React.useMemo(
    () => detectFlowPatterns(activeDoc),
    [activeDoc],
  );
  const effectivePatternView = React.useMemo(() => {
    const eligibleSpecs = getEligiblePatternViews(
      activeDoc,
      selectedStateId ?? undefined,
      detectedFlowPatterns,
    );
    return resolveEffectiveView({
      doc: activeDoc,
      stateId: selectedStateId ?? undefined,
      sessionOverride: sessionViewOverride,
      detectedPatterns: detectedFlowPatterns,
      eligibleViewIds: new Set(eligibleSpecs.map((spec) => spec.id)),
    });
  }, [activeDoc, selectedStateId, sessionViewOverride, detectedFlowPatterns]);
  const activeOutcomeChainStep = React.useMemo(() => {
    if (validationState.hasInvalidInputs || !evaluationResult) return undefined;
    return (
      evaluationResult.trace.steps.find(
        (step) =>
          step.stateId === selectedStateId && Boolean(step.outcomeChainTrace),
      ) ??
      evaluationResult.trace.steps.find((step) =>
        Boolean(step.outcomeChainTrace),
      )
    );
  }, [evaluationResult, selectedStateId, validationState.hasInvalidInputs]);
  const activeOutcomeChainState = React.useMemo(() => {
    if (!activeOutcomeChainStep) return undefined;
    const node = activeDoc.logic.states[activeOutcomeChainStep.stateId];
    return node?.kind === "outcomeChain" ? node : undefined;
  }, [activeDoc.logic.states, activeOutcomeChainStep]);
  const bulkEvaluationResults = React.useMemo(
    () => bulkResult?.cases.map((c) => c.result),
    [bulkResult],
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
        const urlState = readStudioUrlState();
        const nextInit =
          urlState.step && Object.hasOwn(nextDoc.logic.states, urlState.step)
            ? urlState.step
            : defaultStateSelectionForDoc(nextDoc);
        setSelectedStateId(nextInit);
        setSelectedStateIds(nextInit ? [nextInit] : []);
        setFocusedRuleId(urlState.rule);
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
          preferredKey: urlState.scenario,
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
      scenarioVector,
    );
    setEvaluationResult(nextResult);
  }, [
    activeDoc,
    snapshot,
    clock,
    catalog,
    subflows,
    scenarioVector,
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
      setFocusedRuleId(undefined);
      writeStudioUrlState({ step: stateId ?? undefined, rule: undefined });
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

  const handleRepinSubflow = React.useCallback(
    (stateId: string, newHash: string) => {
      if (!canEditRootInHost) return;
      const targetState = rootDocRef.current.logic.states[stateId];
      if (!targetState || targetState.kind !== "subflow") return;
      const updated = updateState(rootDocRef.current, stateId, (state) => {
        if (state.kind !== "subflow") return state;
        return {
          ...state,
          flowRef: {
            ...state.flowRef,
            pinnedLogicHash: newHash,
          },
        };
      });
      const nextHistory = pushStudioHistory(historyRef.current, updated);
      applyNextHistory(nextHistory);
      onRepinSubflow?.(stateId, newHash);
      toast.success("Step pin updated to current child flow");
    },
    [applyNextHistory, canEditRootInHost, onRepinSubflow],
  );

  const handleSynthesizeMissingScenarios = React.useCallback(() => {
    if (!canEditRootInHost) return;
    const currentDoc = rootDocRef.current;
    const synthesized = synthesizeRuleCoverageScenarios(currentDoc, catalog, {
      nowIso: clock.nowIso,
      subflows,
    });
    const existingIds = new Set(
      currentDoc.contract.conformanceVectors.map((v) => v.id),
    );
    const additions = synthesized
      .map((s) => s.vector)
      .filter((v) => !existingIds.has(v.id));
    if (additions.length === 0) {
      toast.info("All reachable rule paths already have matching scenarios.");
      return;
    }
    const nextDoc: LogicDocument = {
      ...currentDoc,
      contract: {
        ...currentDoc.contract,
        conformanceVectors: [
          ...currentDoc.contract.conformanceVectors,
          ...additions,
        ],
      },
    };
    const nextHistory = pushStudioHistory(historyRef.current, nextDoc);
    applyNextHistory(nextHistory);
    toast.success(`Added ${pluralize(additions.length, "coverage scenario")}`);
  }, [applyNextHistory, canEditRootInHost, catalog, clock.nowIso, subflows]);

  const handleSaveScenario = React.useCallback(
    (vector: ConformanceVector) => {
      if (effectiveReadOnly) return;
      const current = rootDocRef.current;
      if (
        current.contract.conformanceVectors.some(({ id }) => id === vector.id)
      ) {
        toast.error("A scenario with this ID already exists.");
        return;
      }
      applyNextHistory(
        pushStudioHistory(historyRef.current, {
          ...current,
          contract: {
            ...current.contract,
            conformanceVectors: [
              ...current.contract.conformanceVectors,
              vector,
            ],
          },
        }),
      );
      toast.success("Scenario added to the draft.");
    },
    [applyNextHistory, effectiveReadOnly],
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
      if (onOpenSubflow && openSubflowsInWorkspace) {
        onOpenSubflow(flowId, version);
        return;
      }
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
    [subflows, enterChildDoc, onOpenSubflow, openSubflowsInWorkspace],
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
      const focusTarget = () => {
        setFocusedRuleId(target.ruleId);
        handleLensViewChange("logic");
        writeStudioUrlState({
          flowId: target.flowId,
          tab: "rules",
          step: target.stateId,
          rule: target.ruleId,
        });
      };
      if (target.flowId === activeDoc.id) {
        openStateRules(target.stateId);
        focusTarget();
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
          focusTarget();
          return;
        }
      }
      const resolved = subflows
        ? resolveSubflowDocument({ flowId: target.flowId }, subflows)
        : undefined;
      if (resolved) {
        enterChildDoc(resolved, "rules", target.stateId);
        focusTarget();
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
      handleLensViewChange,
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
      writeStudioUrlState({ now: nextClock.nowIso });
    },
    [],
  );

  const handleResetClockToToday = React.useCallback(() => {
    setClock(getRealTodayClock(clock.timezone));
    writeStudioUrlState({ now: undefined });
  }, [clock.timezone]);

  const handleSelectScenario = React.useCallback(
    (nextKey: string) => {
      setActiveScenarioKey(nextKey);
      writeStudioUrlState({ scenario: nextKey || undefined });

      if (!nextKey) {
        setPendingScenarioClock(null);
        return;
      }
      if (nextKey === "workspace" && initialWorkspaceScenario) {
        setSnapshot(initialWorkspaceScenario.snapshot);
        setBaselineSnapshot(initialWorkspaceScenario.snapshot);
        setBaselineLabel(initialWorkspaceScenario.label);
        setClock({
          nowIso: initialWorkspaceScenario.clock.nowIso,
          timezone: initialWorkspaceScenario.clock.timezone ?? docTimezone,
        });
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
    [
      activeDoc,
      catalog,
      subflows,
      clock,
      docTimezone,
      initialWorkspaceScenario,
    ],
  );

  const handleValidationChange = React.useCallback((next: ValidationState) => {
    setValidationState(next);
  }, []);

  React.useEffect(() => {
    const restoreScenario = () => {
      const urlState = readStudioUrlState();
      if (
        (!urlState.flowId || urlState.flowId === activeDoc.id) &&
        urlState.scenario
      ) {
        handleSelectScenario(urlState.scenario);
      }
    };
    window.addEventListener("popstate", restoreScenario);
    return () => window.removeEventListener("popstate", restoreScenario);
  }, [activeDoc.id, handleSelectScenario]);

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
      return contractSummary.primaryOutputs.map((output) => ({
        ...output,
        label: formatOutputLabel(output.key, activeDoc, catalog, output.label),
      }));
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
          label: formatOutputLabel(key, activeDoc, catalog),
          valueType: catalog.facts[key]?.valueType,
          audience: "primary",
          producedByStateIds: [evaluationResult.finalState],
          isPassThroughEcho: false,
        }),
      );
  }, [contractSummary.primaryOutputs, evaluationResult, activeDoc, catalog]);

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

  const activeEvaluationResult = validationState.hasInvalidInputs
    ? null
    : evaluationResult;

  const stepRows = React.useMemo(
    () =>
      extractUnifiedStepRows({
        doc: activeDoc,
        catalog,
        subflows,
        snapshot,
        evaluationResult: activeEvaluationResult,
        clock,
        contractSummary,
        advancedMode: isAdvanced,
      }),
    [
      activeDoc,
      catalog,
      subflows,
      snapshot,
      activeEvaluationResult,
      clock,
      contractSummary,
      isAdvanced,
    ],
  );

  const explanationCards = React.useMemo(
    () =>
      buildResultExplanationCards({
        doc: activeDoc,
        catalog,
        subflows,
        snapshot,
        evaluationResult: activeEvaluationResult,
        primaryOutputs: primaryOutcomesForStrip,
        stepRows,
        clock,
        advancedMode: isAdvanced,
      }),
    [
      activeDoc,
      catalog,
      subflows,
      snapshot,
      activeEvaluationResult,
      primaryOutcomesForStrip,
      stepRows,
      clock,
      isAdvanced,
    ],
  );

  const ruleCoverageMatrix = React.useMemo(
    () =>
      buildRuleCoverageMatrix(
        activeDoc,
        activeDoc.contract.conformanceVectors,
        catalog,
        { subflows },
      ),
    [activeDoc, catalog, subflows],
  );

  const snapshotHasLocalEdits = React.useMemo(() => {
    if (!baselineSnapshot) return false;
    return (
      diffSnapshots({
        baseline: baselineSnapshot,
        current: snapshot,
        currentScopeFactIds: [],
        catalog,
        timezone: clock.timezone,
      }).allDiffs.length > 0
    );
  }, [baselineSnapshot, snapshot, catalog, clock.timezone]);

  const baselineDoc = release?.activeDocument ?? baselineDocument ?? value;
  const baselineDocForDiff =
    baselineDoc.id === activeDoc.id ? baselineDoc : activeDoc;
  const semanticDiffChanges = React.useMemo(
    () => computeSemanticFlowDiff(baselineDocForDiff, activeDoc, catalog),
    [baselineDocForDiff, activeDoc, catalog],
  );
  const draftChanges = React.useMemo(
    () =>
      baselineDocument && navStack.length === 0 && !release
        ? getStudioDraftChanges(
            baselineDocForDiff,
            activeDoc,
            semanticDiffChanges,
          )
        : undefined,
    [
      activeDoc,
      baselineDocument,
      baselineDocForDiff,
      navStack.length,
      release,
      semanticDiffChanges,
    ],
  );
  const draftChangeCount = draftChanges?.length;

  const structuralDiff = React.useMemo(
    () => diffLogicDocuments(baselineDocForDiff, activeDoc),
    [baselineDocForDiff, activeDoc],
  );

  const scenarioImpacts = React.useMemo(
    () =>
      previewScenarioImpact(
        baselineDocForDiff,
        activeDoc,
        activeDoc.contract.conformanceVectors,
        catalog,
        { subflows },
      ),
    [baselineDocForDiff, activeDoc, catalog, subflows],
  );

  const liveSnapshotOutcomeImpacts = React.useMemo(() => {
    if (
      !baselineSnapshot ||
      !activeEvaluationResult ||
      !snapshotHasLocalEdits
    ) {
      return [];
    }
    const baseEval = safeEvaluateFlow(
      activeDoc,
      baselineSnapshot,
      clock,
      catalog,
      subflows,
    );
    if (!baseEval) return [];
    const baseRows = extractUnifiedStepRows({
      doc: activeDoc,
      catalog,
      subflows,
      snapshot: baselineSnapshot,
      evaluationResult: baseEval,
      clock,
      contractSummary,
      advancedMode: false,
    });
    return diffOutcomeImpacts({
      beforeSteps: baseRows,
      afterSteps: stepRows,
      primaryOutputs: primaryOutcomesForStrip,
      beforeOutcome: baseEval.outcome,
      afterOutcome: activeEvaluationResult.outcome,
      catalog,
      doc: activeDoc,
      timezone: clock.timezone,
    });
  }, [
    baselineSnapshot,
    activeEvaluationResult,
    snapshotHasLocalEdits,
    activeDoc,
    clock,
    catalog,
    subflows,
    contractSummary,
    stepRows,
    primaryOutcomesForStrip,
  ]);

  const driftedSubflows = React.useMemo(() => {
    if (!subflows) return [];
    const list: Array<{
      stateId: string;
      stepLabel: string;
      childId: string;
      childName: string;
      pinnedHash: string;
      currentHash: string;
    }> = [];
    for (const [stateId, state] of Object.entries(activeDoc.logic.states)) {
      if (state.kind !== "subflow" || !state.flowRef.pinnedLogicHash) continue;
      const child = resolveSubflowDocument(state.flowRef, subflows);
      if (!child) continue;
      const currentHash = computeLogicHash(child.logic);
      if (currentHash !== state.flowRef.pinnedLogicHash) {
        list.push({
          stateId,
          stepLabel: state.label?.trim() || humanizeIdentifier(stateId),
          childId: state.flowRef.flowId,
          childName: child.name || state.flowRef.flowId,
          pinnedHash: state.flowRef.pinnedLogicHash,
          currentHash,
        });
      }
    }
    return list;
  }, [activeDoc.logic.states, subflows]);

  // Command Palette searchable index (ranked via rankStudioSearchItems, Bug #11)
  const commandIndex = React.useMemo(() => {
    const otherFlows = workspaceDocs.filter((d) => d.id !== activeDoc.id);
    const parentByChild = new Map<string, string[]>();
    for (const docItem of workspaceDocs) {
      const parentName = docItem.name?.trim() || docItem.id;
      for (const state of Object.values(docItem.logic.states)) {
        if (state.kind !== "subflow") continue;
        const list = parentByChild.get(state.flowRef.flowId) ?? [];
        if (!list.includes(parentName)) {
          list.push(parentName);
          parentByChild.set(state.flowRef.flowId, list);
        }
      }
    }
    const duplicateDiags = detectDuplicateFlowNames(workspaceDocs);
    const duplicateFlowIds = new Set<string>();
    const nameCounts = new Map<string, number>();
    for (const d of workspaceDocs) {
      const norm = d.name.trim().replace(/\s+/g, " ").toLowerCase();
      nameCounts.set(norm, (nameCounts.get(norm) ?? 0) + 1);
    }
    for (const d of workspaceDocs) {
      const norm = d.name.trim().replace(/\s+/g, " ").toLowerCase();
      if ((nameCounts.get(norm) ?? 0) > 1 || duplicateDiags.length > 0) {
        if ((nameCounts.get(norm) ?? 0) > 1) duplicateFlowIds.add(d.id);
      }
    }

    type IndexedCommandItem = StudioSearchItem & {
      uniqueKey: string;
      badgeId?: string;
      onSelect: () => void;
    };

    const items: IndexedCommandItem[] = [];

    for (const flowDoc of otherFlows) {
      const parents = parentByChild.get(flowDoc.id) ?? [];
      const parentText =
        parents.length > 0 ? `Used in ${parents.join(", ")}` : undefined;
      const subtitleParts = [
        duplicateFlowIds.has(flowDoc.id) ? flowDoc.id : undefined,
        parentText,
      ].filter(Boolean);
      items.push({
        uniqueKey: `flow:${flowDoc.id}:${flowDoc.version ?? 1}`,
        id: flowDoc.id,
        title: flowDoc.name,
        subtitle:
          subtitleParts.length > 0 ? subtitleParts.join(" · ") : undefined,
        keywords: [flowDoc.id, ...parents],
        kind: "flow",
        badgeId: isAdvanced ? flowDoc.id : undefined,
        onSelect: () => {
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
        },
      });
    }

    for (const [id, state] of Object.entries(activeDoc.logic.states)) {
      const label = formatStateLabel(id, activeDoc, isAdvanced);
      const childFlowId =
        state.kind === "subflow" ? state.flowRef.flowId : undefined;
      items.push({
        uniqueKey: `step:${id}`,
        id,
        title: label,
        subtitle: state.kind === "subflow" ? "Subflow step" : undefined,
        keywords: [id, state.kind, ...(childFlowId ? [childFlowId] : [])],
        kind: "step",
        badgeId: isAdvanced ? id : undefined,
        onSelect: () => {
          if (childFlowId && (subflows || onOpenSubflow)) {
            handleOpenSubflow(childFlowId);
          } else {
            openStateRules(id);
          }
        },
      });
    }

    const collectRulesFromDoc = (targetDoc: LogicDocument) => {
      for (const [stateId, state] of Object.entries(targetDoc.logic.states)) {
        const stateLabel = formatStateLabel(stateId, targetDoc, isAdvanced);
        if (state.kind === "branch") {
          for (const rule of state.rules) {
            const ruleLabel = rule.label?.trim() || humanizeIdentifier(rule.id);
            items.push({
              uniqueKey: `rule:${targetDoc.id}:${stateId}:${rule.id}`,
              id: rule.id,
              title: ruleLabel,
              subtitle:
                targetDoc.id === activeDoc.id
                  ? stateLabel
                  : `${targetDoc.name} · ${stateLabel}`,
              keywords: [rule.id, stateLabel, targetDoc.name],
              kind: "rule",
              badgeId: isAdvanced ? rule.id : undefined,
              onSelect: () =>
                handleJumpToRule({
                  flowId: targetDoc.id,
                  stateId,
                  ruleId: rule.id,
                }),
            });
          }
        } else if (state.kind === "decisionTable") {
          for (const row of state.rows) {
            const rowLabel = row.label?.trim() || humanizeIdentifier(row.id);
            items.push({
              uniqueKey: `rule:${targetDoc.id}:${stateId}:${row.id}`,
              id: row.id,
              title: rowLabel,
              subtitle:
                targetDoc.id === activeDoc.id
                  ? stateLabel
                  : `${targetDoc.name} · ${stateLabel}`,
              keywords: [row.id, stateLabel, targetDoc.name],
              kind: "rule",
              badgeId: isAdvanced ? row.id : undefined,
              onSelect: () =>
                handleJumpToRule({
                  flowId: targetDoc.id,
                  stateId,
                  ruleId: row.id,
                }),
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
    for (const factId of manifest.allFactIds) {
      if (factNamespaceOf(factId) === "derived") continue;
      const label = formatFactLabel(factId, catalog);
      const refCount = (manifest.readersByFact[factId] ?? []).length;
      items.push({
        uniqueKey: `fact:${factId}`,
        id: factId,
        title: label,
        subtitle: `${pluralize(refCount, "reference")}${isAdvanced ? ` · ${factId}` : ""}`,
        keywords: [factId],
        kind: "fact",
        onSelect: () => handleSpotlightFact(factId),
      });
    }

    return items;
  }, [
    workspaceDocs,
    activeDoc,
    catalog,
    subflows,
    isAdvanced,
    rootDoc.id,
    navStack.length,
    jumpToStackIndex,
    handleOpenSubflow,
    openStateRules,
    onOpenSubflow,
    handleJumpToRule,
    handleSpotlightFact,
  ]);

  const rankedCommandItems = React.useMemo(
    () => rankStudioSearchItems(commandQuery, commandIndex),
    [commandQuery, commandIndex],
  );

  const rankedCommandGroups = React.useMemo(() => {
    return {
      flows: rankedCommandItems.filter((item) => item.kind === "flow"),
      steps: rankedCommandItems.filter((item) => item.kind === "step"),
      rules: rankedCommandItems.filter((item) => item.kind === "rule"),
      facts: rankedCommandItems.filter((item) => item.kind === "fact"),
    };
  }, [rankedCommandItems]);

  const policySteps = React.useMemo(() => {
    const steps: Array<{
      key: string;
      flowId: string;
      stateId: string;
      stepLabel: string;
      source?: string;
      rules: Array<{
        id: string;
        index: number;
        label: string;
        whenText: string;
        thenText: string;
        outcomes: string[];
        source?: string;
      }>;
    }> = [];

    const visitStepDoc = (
      targetDoc: LogicDocument,
      parentPrefix?: string,
      visited = new Set<string>(),
    ) => {
      if (visited.has(targetDoc.id)) return;
      visited.add(targetDoc.id);
      for (const [stateId, state] of Object.entries(targetDoc.logic.states)) {
        const label = formatStateLabel(stateId, targetDoc);
        const fullLabel = parentPrefix ? `${parentPrefix} — ${label}` : label;
        if (state.kind === "branch") {
          const rules = state.rules
            .filter((r) => r.enabled !== false)
            .map((rule, idx) => ({
              id: rule.id,
              index: idx + 1,
              label: rule.label?.trim() || humanizeIdentifier(rule.id),
              whenText: describeConditionNode(rule.when, catalog, {
                style: "plain",
              }),
              thenText: describeRuleThenSentence(
                {
                  target: rule.target,
                  output: rule.output,
                  outputExpressions: rule.outputExpressions,
                },
                targetDoc,
                catalog,
                {
                  style: "plain",
                  outputDefs: targetDoc.interface.outputDefs,
                  assignmentStyle: "result",
                },
              ),
              outcomes: describeRuleAssignments(rule, targetDoc, catalog)
                .filter((assignment) => !assignment.isDerived)
                .map((assignment) => assignment.valueText),
              source: rule.meta?.source,
            }));
          steps.push({
            key: `${targetDoc.id}:${stateId}`,
            flowId: targetDoc.id,
            stateId,
            stepLabel: fullLabel,
            source: state.meta?.source,
            rules,
          });
        } else if (state.kind === "decisionTable") {
          const rules = state.rows
            .filter((r) => r.enabled !== false)
            .map((row, idx) => {
              const condParts = Object.values(row.cells).map((cell) =>
                describeConditionNode(cell, catalog, { style: "plain" }),
              );
              return {
                id: row.id,
                index: idx + 1,
                label: row.label?.trim() || humanizeIdentifier(row.id),
                whenText:
                  condParts.length > 0
                    ? condParts.join(" and ")
                    : "Always matches",
                thenText: describeRuleThenSentence(
                  {
                    target: row.target,
                    output: row.output,
                    outputExpressions: row.outputExpressions,
                  },
                  targetDoc,
                  catalog,
                  {
                    style: "plain",
                    outputDefs: targetDoc.interface.outputDefs,
                    assignmentStyle: "result",
                  },
                ),
                outcomes: describeRuleAssignments(row, targetDoc, catalog)
                  .filter((assignment) => !assignment.isDerived)
                  .map((assignment) => assignment.valueText),
                source: row.meta?.source,
              };
            });
          steps.push({
            key: `${targetDoc.id}:${stateId}`,
            flowId: targetDoc.id,
            stateId,
            stepLabel: fullLabel,
            source: state.meta?.source,
            rules,
          });
        } else if (state.kind === "subflow" && subflows) {
          const child = resolveSubflowDocument(state.flowRef, subflows);
          if (child) {
            visitStepDoc(child, label, visited);
          }
        }
      }
    };

    visitStepDoc(activeDoc);
    return steps;
  }, [activeDoc, catalog, subflows]);

  const policySearch = policyQuery.trim().toLowerCase();
  const visiblePolicySteps = policySearch
    ? policySteps.flatMap((step) => {
        if (step.stepLabel.toLowerCase().includes(policySearch)) return [step];
        const rules = step.rules.filter((rule) =>
          [
            rule.id,
            rule.label,
            rule.whenText,
            rule.thenText,
            rule.source,
            ...rule.outcomes,
          ].some((value) => value?.toLowerCase().includes(policySearch)),
        );
        return rules.length ? [{ ...step, rules }] : [];
      })
    : policySteps;

  const policyOutcomeGroups = new Map<
    string,
    Array<{
      step: (typeof policySteps)[number];
      rule: (typeof policySteps)[number]["rules"][number];
    }>
  >();
  if (policyGrouping === "outcome") {
    for (const step of visiblePolicySteps) {
      for (const rule of step.rules) {
        for (const outcome of new Set(
          rule.outcomes.length ? rule.outcomes : [rule.thenText],
        )) {
          const group = policyOutcomeGroups.get(outcome) ?? [];
          group.push({ rule, step });
          policyOutcomeGroups.set(outcome, group);
        }
      }
    }
  }
  const serviceRuleDiff = parityReport?.serviceRules
    ? compareStudioServiceRules(
        policySteps.flatMap((step) =>
          step.rules.map((rule) => ({
            flowId: step.flowId,
            ruleId: rule.id,
            label: rule.label,
            source: rule.source,
          })),
        ),
        parityReport.serviceRules,
      )
    : undefined;
  const renderPolicyRule = (
    step: (typeof policySteps)[number],
    rule: (typeof policySteps)[number]["rules"][number],
    showStep = false,
  ) => (
    <li
      key={`${step.key}:${rule.id}`}
      className="rounded border border-border bg-muted/20 p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 font-medium text-foreground">
        <button
          type="button"
          className="text-left underline-offset-4 hover:underline"
          onClick={() =>
            handleJumpToRule({
              flowId: step.flowId,
              stateId: step.stateId,
              ruleId: rule.id,
            })
          }
        >
          {showStep && `${step.stepLabel} · `}Rule {rule.index}: {rule.label}
        </button>
        {rule.source && <SourceAnchor source={rule.source} />}
      </div>
      <p className="mt-1 text-muted-foreground">
        <strong className="font-medium text-foreground">When:</strong>{" "}
        {rule.whenText}
      </p>
      <p className="mt-0.5 text-muted-foreground">
        <strong className="font-medium text-foreground">Result:</strong>{" "}
        {rule.thenText}
      </p>
    </li>
  );

  const passedScenarios = ruleCoverageMatrix.scenarios.filter(
    (scenario) => scenario.passedExpected === true,
  ).length;
  const parityPassed = parityReport
    ? (parityReport.passedAssertions ??
      parityReport.totalAssertions - parityReport.diffs)
    : undefined;
  const parityHasProvenance = Boolean(
    parityReport?.flowId &&
      parityReport.logicHash &&
      parityReport.serviceRevision &&
      activeDoc.meta?.sourceRevision &&
      parityReport.timezone !== undefined &&
      parityReport.catalogVersion &&
      parityReport.runner &&
      parityReport.ranAt,
  );
  const parityPassedAll =
    parityReport !== undefined &&
    parityReport.totalAssertions > 0 &&
    parityReport.diffs === 0 &&
    parityPassed === parityReport.totalAssertions;
  const parityStaleReasons = driftedSubflows.length
    ? [...trust.staleReasons, "Subflow pin drift detected"]
    : trust.staleReasons;
  const parityUnit =
    parityReport?.seededCases !== undefined &&
    parityReport.propertyCases !== undefined
      ? "cases"
      : "assertions";
  const parityStatus = parityStaleReasons.length
    ? "Parity is stale"
    : parityReport?.diffs
      ? pluralize(parityReport.diffs, "parity difference")
      : !parityHasProvenance
        ? "Parity provenance incomplete"
        : parityPassedAll
          ? "Parity verified"
          : "Parity results incomplete";
  const serviceRuleComparison = (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-sm">Service rule comparison</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 p-4 pt-0 text-xs">
        {serviceRuleDiff && parityReport?.serviceRuleInventoryComplete ? (
          <>
            <p className="break-all text-muted-foreground">
              Service revision {parityReport.serviceRevision ?? "unrecorded"}
            </p>
            {parityStaleReasons.length > 0 && (
              <Badge variant="warning">
                Comparison uses the earlier service evidence
              </Badge>
            )}
            {serviceRuleDiff.onlyInService.length === 0 &&
            serviceRuleDiff.onlyInFlow.length === 0 ? (
              <p>Every service rule has a matching flow rule.</p>
            ) : (
              (
                [
                  ["Only in the service", serviceRuleDiff.onlyInService],
                  ["Only in the flow", serviceRuleDiff.onlyInFlow],
                ] as const
              ).map(([label, rules]) => (
                <div key={label}>
                  <h3 className="font-medium">
                    {label} ({rules.length})
                  </h3>
                  <ul className="ml-4 list-disc">
                    {rules.map((rule) => (
                      <li key={JSON.stringify([rule.flowId, rule.ruleId])}>
                        {rule.label ?? rule.ruleId} · {rule.flowId}{" "}
                        {rule.source && <SourceAnchor source={rule.source} />}
                      </li>
                    ))}
                  </ul>
                </div>
              ))
            )}
          </>
        ) : (
          <p className="text-muted-foreground">
            A complete service rule inventory is needed for this comparison.
          </p>
        )}
      </CardContent>
    </Card>
  );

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
        editTarget={navStack.length === 0 ? editTarget : undefined}
        draftChangeCount={draftChangeCount}
        draftReview={
          draftChangeCount ? (
            <LogicDocumentDiff
              diff={structuralDiff}
              semanticChanges={draftChanges}
              compact
            />
          ) : undefined
        }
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
        lensView={activeLens}
        onLensViewChange={handleLensViewChange}
        editMode={isEditMode}
        onEditModeChange={(next) => {
          handleEditModeChange(next);
          if (next && view === "overview") {
            switchView("rules");
            const firstBranch = Object.entries(activeDoc.logic.states).find(
              ([, state]) => state.kind === "branch",
            );
            if (firstBranch) handleSelectSingleState(firstBranch[0]);
          }
        }}
        writable={!hostReadOnly}
        breadcrumbs={breadcrumbs}
        onBack={navStack.length > 0 ? handleNavigateBack : undefined}
        invalidInputCount={validationState.invalidFactIds.length}
        onOpenCommandPalette={() => setCommandOpen(true)}
      />

      {release &&
        activeLens === "logic" &&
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

      {/* Persistent Active Scenario Strip (shown for Explain, Policy, and Logic lenses) */}
      {activeLens !== "trust" && (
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
                  {initialWorkspaceScenario && (
                    <option value="workspace">
                      {initialWorkspaceScenario.label}
                    </option>
                  )}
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
                {activeLens === "explain" && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 px-2.5 text-xs"
                    onClick={() => {
                      setJsonRecordError(null);
                      setJsonRecordOpen(true);
                    }}
                  >
                    Paste JSON record
                  </Button>
                )}
                {snapshotHasLocalEdits && baselineSnapshot && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => setResetConfirmOpen(true)}
                  >
                    <RotateCcw aria-hidden="true" className="h-3.5 w-3.5" />
                    Reset inputs
                  </Button>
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
                      Previous outcomes are hidden until all highlighted input
                      errors are resolved.
                    </AlertDescription>
                  </div>
                  {activeLens === "logic" && view !== "test" && (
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
                  {activeLens === "logic" && (
                    <div
                      aria-label="Rule status legend"
                      className="flex shrink-0 flex-wrap items-center gap-2 text-[11px] text-muted-foreground"
                    >
                      <span>✓ Matched</span>
                      <span>✕ Skipped</span>
                      <span>· Not reached</span>
                    </div>
                  )}
                </div>

                {activeLens === "logic" &&
                  primaryOutcomesForStrip.length > 0 && (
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
                        const countdown = formatDeadlineCountdown(
                          rawValue,
                          clock,
                        );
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
                                  : "border-border bg-card hover:bg-accent/50",
                            )}
                            onClick={() => {
                              if (
                                targetStateId &&
                                Object.hasOwn(
                                  activeDoc.logic.states,
                                  targetStateId,
                                )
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
                                  ? formatOutputValueDisplay(
                                      out.key,
                                      rawValue,
                                      activeDoc,
                                      catalog,
                                    ).label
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
      )}

      {activeLens === "explain" && (
        <section aria-label="Plain-language explanation" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-muted-foreground">
              Outcome summary and why each rule applied for the selected
              scenario.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1.5 text-xs"
                onClick={async () => {
                  const text = formatExplanationExport(
                    explanationCards,
                    activeDoc,
                    clock.nowIso,
                    "text",
                  );
                  if (typeof navigator !== "undefined" && navigator.clipboard) {
                    try {
                      await navigator.clipboard.writeText(text);
                      toast.success("Explanation copied");
                      return;
                    } catch {
                      // Fall back below when clipboard API is unavailable.
                    }
                  }
                  toast.success("Explanation prepared");
                }}
              >
                <Copy aria-hidden="true" className="h-3.5 w-3.5" />
                Copy explanation
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1.5 text-xs"
                onClick={() => {
                  const md = formatExplanationExport(
                    explanationCards,
                    activeDoc,
                    clock.nowIso,
                    "markdown",
                  );
                  downloadTextArtifact(
                    `${activeDoc.id.replace(/[^a-zA-Z0-9_-]/g, "-")}-explanation.md`,
                    md,
                    "text/markdown;charset=utf-8",
                  );
                  toast.success("Markdown explanation exported");
                }}
              >
                <Download aria-hidden="true" className="h-3.5 w-3.5" />
                Export Markdown
              </Button>
            </div>
          </div>

          {explanationCards.length > 0 ? (
            <div className="grid gap-3 md:grid-cols-2">
              {explanationCards.map((card) => (
                <Card key={card.outputKey} className="min-w-0">
                  <CardHeader className="space-y-1 p-4 pb-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <CardTitle className="text-sm font-medium text-muted-foreground">
                        {card.outputLabel}
                      </CardTitle>
                      {card.countdown && (
                        <Badge
                          variant={
                            card.countdown.isOverdue
                              ? "destructive"
                              : card.countdown.isDueToday
                                ? "warning"
                                : "success"
                          }
                        >
                          {card.countdown.relativeLabel}
                        </Badge>
                      )}
                    </div>
                    <div className="text-xl font-semibold tracking-tight text-foreground">
                      {card.formattedValue}
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-1.5 p-4 pt-0 text-sm">
                    <p className="text-foreground">{card.becauseLine}</p>
                    {card.formulaSummary && (
                      <p className="text-xs text-muted-foreground">
                        Calculated as: {card.formulaSummary}
                      </p>
                    )}
                    {card.counterfactualLine && (
                      <p className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-xs text-muted-foreground">
                        {card.counterfactualLine}
                      </p>
                    )}
                  </CardContent>
                </Card>
              ))}
            </div>
          ) : (
            <Card>
              <CardContent className="p-4 text-sm text-muted-foreground">
                No primary outputs calculated for this scenario yet.
              </CardContent>
            </Card>
          )}

          {stepRows.some((row) => row.reached) && (
            <Card>
              <CardHeader className="p-4 pb-2">
                <CardTitle className="text-sm">Decision steps</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 p-4 pt-0 text-sm">
                {stepRows
                  .filter((row) => row.reached)
                  .map((row) => (
                    <div
                      key={row.stateId}
                      className="flex flex-col gap-0.5 rounded-md border border-border bg-muted/20 p-2.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-foreground">
                          {row.stepLabel}
                        </span>
                        <span className="text-xs font-semibold text-foreground">
                          {row.formattedPrimaryValue}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {row.becauseLine ?? row.whySummary}
                      </p>
                    </div>
                  ))}
              </CardContent>
            </Card>
          )}
        </section>
      )}

      {activeLens === "policy" && (
        <section aria-label="Policy review" className="space-y-4">
          <FlowPurpose
            document={activeDoc}
            catalog={catalog}
            subflows={subflows}
            advancedMode={false}
            readOnly={true}
          />

          <Card>
            <CardHeader className="p-4 pb-2">
              <CardTitle className="text-sm">
                {policyGrouping === "step"
                  ? "Ranked Rules by Step"
                  : "Rules by Outcome"}
              </CardTitle>
              <CardDescription>
                Plain-language conditions and outcomes evaluated in priority
                order.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 p-4 pt-0">
              {policySteps.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  <Input
                    type="search"
                    aria-label="Search policy rules"
                    placeholder="Search rules, conditions, or results"
                    className="min-w-48 flex-1"
                    value={policyQuery}
                    onChange={(event) => {
                      setPolicyQuery(event.target.value);
                      writeStudioUrlState({ q: event.target.value });
                    }}
                  />
                  <Select
                    aria-label="Group policy rules by"
                    value={policyGrouping}
                    onChange={(event) =>
                      setPolicyGrouping(
                        event.target.value === "outcome" ? "outcome" : "step",
                      )
                    }
                  >
                    <option value="step">Group by step</option>
                    <option value="outcome">Group by outcome</option>
                  </Select>
                </div>
              )}
              {visiblePolicySteps.length > 0 ? (
                policyGrouping === "outcome" ? (
                  [...policyOutcomeGroups].map(([outcome, entries]) => (
                    <details
                      key={outcome}
                      open={
                        Boolean(policySearch) || policyOutcomeGroups.size === 1
                      }
                      className="space-y-2 rounded-md border border-border p-3"
                    >
                      <summary className="cursor-pointer text-sm font-semibold">
                        {outcome} ({pluralize(entries.length, "rule")})
                      </summary>
                      <ul className="space-y-2 text-xs">
                        {entries.map(({ step, rule }) =>
                          renderPolicyRule(step, rule, true),
                        )}
                      </ul>
                    </details>
                  ))
                ) : (
                  visiblePolicySteps.map((step) => (
                    <details
                      key={`${step.key}:${Boolean(policySearch)}`}
                      open={Boolean(policySearch) || policySteps.length === 1}
                      className="space-y-2 rounded-md border border-border p-3"
                    >
                      <summary className="cursor-pointer text-sm font-semibold text-foreground">
                        {step.stepLabel}{" "}
                        <span className="font-normal text-muted-foreground">
                          ({pluralize(step.rules.length, "rule")})
                        </span>
                      </summary>
                      {step.source && <SourceAnchor source={step.source} />}
                      {step.rules.length > 0 ? (
                        <ol className="space-y-2 text-xs">
                          {step.rules.map((rule) =>
                            renderPolicyRule(step, rule),
                          )}
                        </ol>
                      ) : (
                        <p className="text-xs text-muted-foreground">
                          No decision rules configured in this step.
                        </p>
                      )}
                    </details>
                  ))
                )
              ) : (
                <p className="text-sm text-muted-foreground">
                  {policySearch
                    ? "No rules match your search."
                    : "No decision steps in this flow."}
                </p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="p-4 pb-2">
              <CardTitle className="text-sm">Scenario Matrix</CardTitle>
              <CardDescription>
                Expected vs. actual outcomes across configured policy scenarios.
              </CardDescription>
            </CardHeader>
            <CardContent className="p-4 pt-0">
              {ruleCoverageMatrix.scenarios.length > 0 ? (
                <div className="min-w-0 overflow-x-auto rounded-md border">
                  <Table aria-label="Scenario Matrix">
                    <TableHeader>
                      <TableRow>
                        <TableHead scope="col">Scenario</TableHead>
                        {primaryOutcomesForStrip.map((out) => (
                          <TableHead key={out.key} scope="col">
                            {out.label}
                          </TableHead>
                        ))}
                        <TableHead scope="col">Status</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {ruleCoverageMatrix.scenarios.map((scen) => (
                        <TableRow key={scen.scenarioId}>
                          <TableCell className="font-medium">
                            {scen.scenarioLabel}
                          </TableCell>
                          {primaryOutcomesForStrip.map((out) => {
                            const val = scen.outcome[out.key];
                            const cd = formatDeadlineCountdown(val, clock);
                            return (
                              <TableCell key={out.key}>
                                {cd
                                  ? cd.formattedDate
                                  : formatOutputValueDisplay(
                                      out.key,
                                      val,
                                      activeDoc,
                                      catalog,
                                    ).label}
                              </TableCell>
                            );
                          })}
                          <TableCell>
                            {scen.passedExpected === true ? (
                              <Badge variant="success">Pass</Badge>
                            ) : scen.passedExpected === false ? (
                              <Badge variant="destructive">
                                Mismatch ({scen.mismatchedKeys.join(", ")})
                              </Badge>
                            ) : (
                              <Badge variant="outline">Observed</Badge>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No scenarios configured for this flow.
                </p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="p-4 pb-2">
              <CardTitle className="text-sm">Live Edit Impact</CardTitle>
              <CardDescription>
                Differences between baseline and current inputs or draft rules.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 p-4 pt-0 text-xs">
              {scenarioImpacts.length === 0 &&
              liveSnapshotOutcomeImpacts.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No outcome differences from baseline.
                </p>
              ) : (
                <>
                  {scenarioImpacts.map((item) => (
                    <div
                      key={item.scenarioId}
                      className="rounded-md border border-border p-2.5"
                    >
                      <div className="font-medium text-foreground">
                        {item.scenarioLabel}
                      </div>
                      <ul className="mt-1 space-y-0.5 text-muted-foreground">
                        {item.changedOutputs.map((chg) => (
                          <li key={chg.key}>
                            {chg.label}: {formatScalarValuePlain(chg.before)} →{" "}
                            {formatScalarValuePlain(chg.after)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                  {liveSnapshotOutcomeImpacts.map((imp) => (
                    <div
                      key={imp.key}
                      className="rounded-md border border-border p-2.5"
                    >
                      <span className="font-medium text-foreground">
                        {imp.label}:
                      </span>{" "}
                      <span>
                        {imp.beforeDisplay} → {imp.afterDisplay}
                      </span>
                    </div>
                  ))}
                </>
              )}
            </CardContent>
          </Card>
        </section>
      )}

      {activeLens === "trust" && (
        <section
          aria-label="Trust, governance and verification"
          className="space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-foreground">
                Governance & Verification
              </h2>
              <p className="text-xs text-muted-foreground">
                Parity status, ownership metadata, rule coverage, semantic diff,
                and scenario impact.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {onVerifyApiParity && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 gap-1.5 text-xs"
                  disabled={liveParityState?.pending}
                  onClick={async () => {
                    const request = ++parityRequest.current;
                    setLiveParityState({
                      target: parityTargetKey,
                      pending: true,
                      error: null,
                      ok: null,
                    });
                    try {
                      const res = await onVerifyApiParity(activeDoc);
                      if (request !== parityRequest.current) return;
                      const hashMatches = res.logicHash === currentLogicHash;
                      setLiveParityState({
                        target: parityTargetKey,
                        pending: false,
                        error: hashMatches
                          ? null
                          : "The API checked a different flow version.",
                        ok: res.ok && hashMatches,
                      });
                    } catch (err) {
                      if (request !== parityRequest.current) return;
                      setLiveParityState({
                        target: parityTargetKey,
                        pending: false,
                        error: err instanceof Error ? err.message : String(err),
                        ok: false,
                      });
                    }
                  }}
                >
                  <ShieldCheck aria-hidden="true" className="h-3.5 w-3.5" />
                  {liveParityState?.pending
                    ? "Verifying…"
                    : "Verify API Parity"}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1.5 text-xs"
                onClick={() => {
                  const lines = [
                    `Sign-off for ${activeDoc.name} (v${activeDoc.version ?? 1})`,
                    `Flow ID: ${activeDoc.id}`,
                    `Owner: ${activeDoc.meta?.owner ?? "Unassigned"}`,
                    `Approval: ${trust.approval}`,
                    `Approved by: ${activeDoc.meta?.approvedBy ?? "Pending"}`,
                    `Approved at: ${activeDoc.meta?.approvedAt ?? "Unrecorded"}`,
                    `Approved logic hash: ${trust.approvalHash ?? "Unrecorded"}`,
                    `Current logic hash: ${currentLogicHash}`,
                    `Rule coverage: ${ruleCoverageMatrix.coveredRules}/${ruleCoverageMatrix.totalRules}`,
                    `Scenarios passed: ${passedScenarios}/${ruleCoverageMatrix.scenarios.length}`,
                    ...(parityReport
                      ? [
                          `${parityStatus}: ${parityPassed}/${parityReport.totalAssertions} passed`,
                          ...parityStaleReasons,
                          `Service revision tested: ${parityReport.serviceRevision ?? "Unrecorded"}`,
                          `Logic hash tested: ${parityReport.logicHash ?? "Unrecorded"}`,
                          `Flow timezone tested: ${parityReport.timezone ?? "Catalog default"}`,
                          `Fact catalog tested: ${parityReport.catalogVersion ?? "Unrecorded"}`,
                          `Run at: ${parityReport.ranAt ?? "Unrecorded"}`,
                          `Run by: ${parityReport.runner ?? "Unrecorded"}`,
                        ]
                      : ["Parity: No report attached"]),
                    ...(driftedSubflows.length > 0 && !parityReport
                      ? ["Subflow pin drift detected"]
                      : []),
                  ];
                  downloadTextArtifact(
                    `${activeDoc.id.replace(/[^a-zA-Z0-9_-]/g, "-")}-sign-off.html`,
                    renderPrintableStudioReport(lines),
                    "text/html;charset=utf-8",
                  );
                }}
              >
                <FileText aria-hidden="true" className="h-3.5 w-3.5" />
                Download printable sign-off
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1.5 text-xs"
                onClick={() => {
                  const lines: string[] = [
                    `# Policy & Verification Report: ${activeDoc.name} (v${activeDoc.version ?? 1})`,
                    "",
                    `- Flow ID: ${activeDoc.id}`,
                    `- Owner: ${activeDoc.meta?.owner ?? "Unassigned"}`,
                    `- Approved By: ${activeDoc.meta?.approvedBy ?? "Pending"}`,
                    `- Approval status: ${trust.approval}`,
                    `- Current logic hash: ${currentLogicHash}`,
                    ...(activeDoc.meta?.approvedAt
                      ? [`- Approved At: ${activeDoc.meta.approvedAt}`]
                      : []),
                    `- Rule Coverage: ${ruleCoverageMatrix.coveredRules}/${ruleCoverageMatrix.totalRules}`,
                    ...(parityReport
                      ? [
                          `- Host Parity: ${parityPassed}/${parityReport.totalAssertions} passed (${parityStatus})`,
                          ...parityStaleReasons.map(
                            (reason) => `  - ${reason}`,
                          ),
                        ]
                      : []),
                    "",
                    "## Semantic Changes",
                    ...(semanticDiffChanges.length > 0
                      ? semanticDiffChanges.map((c) => `- ${c.summary}`)
                      : ["- No logic changes from baseline."]),
                    "",
                    "## Scenario Impact",
                    ...(scenarioImpacts.length > 0
                      ? scenarioImpacts.map(
                          (s) =>
                            `- ${s.scenarioLabel}: ${s.changedOutputs.map((c) => `${c.label} (${String(c.before)} -> ${String(c.after)})`).join(", ")}`,
                        )
                      : ["- No scenario outputs impacted."]),
                  ];
                  downloadTextArtifact(
                    `${activeDoc.id.replace(/[^a-zA-Z0-9_-]/g, "-")}-verification-report.md`,
                    lines.join("\n"),
                    "text/markdown;charset=utf-8",
                  );
                  toast.success("Policy & Verification Report exported");
                }}
              >
                <FileText aria-hidden="true" className="h-3.5 w-3.5" />
                Export Policy & Verification Report
              </Button>
            </div>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <Card>
              <CardHeader className="p-4 pb-2">
                <CardTitle className="text-sm">Parity Status</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 p-4 pt-0 text-xs">
                {parityReport ? (
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant={
                          parityStaleReasons.length > 0 || !parityHasProvenance
                            ? "warning"
                            : parityPassedAll
                              ? "success"
                              : "destructive"
                        }
                      >
                        {parityStatus}
                      </Badge>
                      {parityReport.suiteName && (
                        <span className="font-medium text-foreground">
                          {parityReport.suiteName}
                        </span>
                      )}
                    </div>
                    <p className="text-muted-foreground">
                      {parityPassed} / {parityReport.totalAssertions}{" "}
                      {parityUnit} passed
                    </p>
                    {parityStaleReasons.length > 0 && (
                      <p>{parityStaleReasons.join(" · ")}</p>
                    )}
                    <dl className="grid gap-1 break-all text-muted-foreground">
                      <div>
                        <dt className="inline font-medium">
                          Service revision tested{" "}
                        </dt>
                        <dd className="inline">
                          {parityReport.serviceRevision ?? "Unrecorded"}
                        </dd>
                      </div>
                      {activeDoc.meta?.sourceRevision && (
                        <div>
                          <dt className="inline font-medium">
                            Current service revision{" "}
                          </dt>
                          <dd className="inline">
                            {activeDoc.meta.sourceRevision}
                          </dd>
                        </div>
                      )}
                      <div>
                        <dt className="inline font-medium">
                          Logic hash tested{" "}
                        </dt>
                        <dd className="inline">
                          {parityReport.logicHash ?? "Unrecorded"}
                        </dd>
                      </div>
                      {parityReport.timezone !== undefined && (
                        <div>
                          <dt className="inline font-medium">
                            Flow timezone tested{" "}
                          </dt>
                          <dd className="inline">
                            {parityReport.timezone ?? "Catalog default"}
                          </dd>
                        </div>
                      )}
                      {parityReport.catalogVersion && (
                        <div>
                          <dt className="inline font-medium">
                            Fact catalog tested{" "}
                          </dt>
                          <dd className="inline">
                            {parityReport.catalogVersion}
                          </dd>
                        </div>
                      )}
                      <div>
                        <dt className="inline font-medium">Run at </dt>
                        <dd className="inline">
                          {parityReport.ranAt ?? "Unrecorded"}
                        </dd>
                      </div>
                      <div>
                        <dt className="inline font-medium">Run by </dt>
                        <dd className="inline">
                          {parityReport.runner ?? "Unrecorded"}
                        </dd>
                      </div>
                    </dl>
                    {parityReport.summary && (
                      <p className="text-muted-foreground">
                        {parityReport.summary}
                      </p>
                    )}
                  </div>
                ) : (
                  <p className="text-muted-foreground">
                    No external parity report attached.
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
                  <Badge variant="secondary">
                    Coverage: {ruleCoverageMatrix.coveredRules}/
                    {ruleCoverageMatrix.totalRules} rules
                  </Badge>
                  <Badge variant="outline">
                    Scenarios: {passedScenarios}/
                    {ruleCoverageMatrix.scenarios.length} passing
                  </Badge>
                </div>

                {liveParityState && liveParityState.ok !== null && (
                  <Alert
                    variant={liveParityState.ok ? "success" : "destructive"}
                  >
                    {liveParityState.ok ? (
                      <Check aria-hidden="true" />
                    ) : (
                      <CircleAlert aria-hidden="true" />
                    )}
                    <AlertTitle>
                      {liveParityState.ok
                        ? "API parity check passed"
                        : "API parity check failed"}
                    </AlertTitle>
                    {liveParityState.error && (
                      <AlertDescription>
                        {liveParityState.error}
                      </AlertDescription>
                    )}
                  </Alert>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="p-4 pb-2">
                <CardTitle className="text-sm">
                  Flow Governance Metadata
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 p-4 pt-0 text-xs">
                <Badge
                  variant={
                    trust.approval === "Approved for this version"
                      ? "success"
                      : trust.approval === "Pending approval"
                        ? "outline"
                        : "warning"
                  }
                >
                  {trust.approval}
                </Badge>
                <dl className="grid grid-cols-2 gap-2">
                  <div>
                    <dt className="text-muted-foreground">Owner</dt>
                    <dd className="font-medium text-foreground">
                      {activeDoc.meta?.owner ?? "Unassigned"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Approved by</dt>
                    <dd className="font-medium text-foreground">
                      {activeDoc.meta?.approvedBy ?? "Not recorded"}
                    </dd>
                  </div>
                  {activeDoc.meta?.approvedAt && (
                    <div>
                      <dt className="text-muted-foreground">Approved at</dt>
                      <dd className="font-medium text-foreground">
                        {activeDoc.meta.approvedAt}
                      </dd>
                    </div>
                  )}
                  {activeDoc.meta?.source && (
                    <div>
                      <dt className="text-muted-foreground">Source</dt>
                      <dd className="font-medium text-foreground">
                        {activeDoc.meta.source}
                      </dd>
                    </div>
                  )}
                </dl>

                {activeDoc.meta?.tags && activeDoc.meta.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-1">
                    {activeDoc.meta.tags.map((tag) => (
                      <Badge
                        key={tag}
                        variant="outline"
                        className="text-[10px]"
                      >
                        {tag}
                      </Badge>
                    ))}
                  </div>
                )}

                {activeDoc.meta?.changelog && (
                  <div className="border-t border-border pt-2">
                    <div className="font-medium text-foreground">Changelog</div>
                    {typeof activeDoc.meta.changelog === "string" ? (
                      <p className="mt-0.5 text-muted-foreground">
                        {activeDoc.meta.changelog}
                      </p>
                    ) : (
                      <ul className="mt-1 space-y-1 text-muted-foreground">
                        {activeDoc.meta.changelog.map((entry, idx) => (
                          <li key={`${entry.version ?? idx}-${idx}`}>
                            {entry.version ? `v${entry.version}: ` : ""}
                            {entry.summary}
                            {entry.author ? ` — ${entry.author}` : ""}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {driftedSubflows.length > 0 && (
                  <div className="space-y-1.5 rounded-md border border-amber-500/40 bg-amber-500/5 p-2.5">
                    <div className="font-semibold text-foreground">
                      Pin Drift detected ({driftedSubflows.length})
                    </div>
                    {driftedSubflows.map((drift) => (
                      <div
                        key={drift.stateId}
                        className="flex flex-wrap items-center justify-between gap-2"
                      >
                        <span>
                          {drift.stepLabel} ({drift.childName})
                        </span>
                        {canEditRootInHost && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 gap-1 px-2 text-xs"
                            onClick={() =>
                              handleRepinSubflow(
                                drift.stateId,
                                drift.currentHash,
                              )
                            }
                          >
                            <RefreshCw aria-hidden="true" className="h-3 w-3" />
                            Re-pin to current child
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader className="p-4 pb-2">
              <CardTitle className="text-sm">Semantic Diff</CardTitle>
              <CardDescription>
                Structured comparison against baseline document.
              </CardDescription>
            </CardHeader>
            <CardContent className="p-4 pt-0">
              <LogicDocumentDiff
                diff={structuralDiff}
                semanticChanges={semanticDiffChanges}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="p-4 pb-2">
              <CardTitle className="text-sm">Change-Impact Preview</CardTitle>
              <CardDescription>
                Scenarios whose outcomes changed relative to baseline.
              </CardDescription>
            </CardHeader>
            <CardContent className="p-4 pt-0 text-xs">
              {scenarioImpacts.length > 0 ? (
                <ul className="space-y-2">
                  {scenarioImpacts.map((imp) => (
                    <li
                      key={imp.scenarioId}
                      className="rounded-md border border-border p-2.5"
                    >
                      <div className="font-medium text-foreground">
                        {imp.scenarioLabel}
                      </div>
                      <ul className="mt-1 space-y-0.5 text-muted-foreground">
                        {imp.changedOutputs.map((chg) => (
                          <li key={chg.key}>
                            {chg.label}: {formatScalarValuePlain(chg.before)} →{" "}
                            {formatScalarValuePlain(chg.after)}
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No scenario outputs impacted relative to baseline.
                </p>
              )}
            </CardContent>
          </Card>
        </section>
      )}

      {activeLens === "logic" &&
        draftChangeCount !== undefined &&
        (parentPreviewDocument ||
          workspaceHasDrafts ||
          workspaceHasSavedChanges ||
          (view === "rules" && draftChangeCount > 0)) && (
          <StudioScenarioChanges
            baseline={baselineDocForDiff}
            draft={activeDoc}
            dirty={draftChangeCount > 0 || workspaceHasDrafts}
            parent={parentPreviewDocument}
            aggregatePreview={
              !parentPreviewDocument &&
              (workspaceHasDrafts || workspaceHasSavedChanges)
            }
            parentScenario={parentPreviewScenario}
            previewBaselineSubflows={previewBaselineSubflows}
            previewSubflows={previewSubflows}
            catalog={catalog}
            subflows={subflows}
            snapshot={snapshot}
            clock={clock}
            scenario={scenarioVector}
            invalidInputs={
              !parentPreviewScenario && validationState.hasInvalidInputs
            }
          />
        )}
      {activeLens === "logic" && (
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
                {DRAFT_VIEWS.filter(
                  ({ id }) => id !== "graph" || graphAvailable,
                ).map(({ id, label, icon: Icon }) => (
                  <TabsTrigger
                    key={id}
                    ref={id === "rules" ? rulesButtonRef : undefined}
                    value={id}
                    className="min-h-8 shrink-0 gap-1.5 px-2.5"
                  >
                    <Icon aria-hidden="true" className="size-3.5" />
                    {id === "overview" && linearComposition ? "Steps" : label}
                    {id === "diagnostics" && diagnostics.length > 0 && (
                      <span className="rounded bg-background px-1 tabular-nums text-muted-foreground">
                        {diagnostics.length}
                      </span>
                    )}
                  </TabsTrigger>
                ))}
              </TabsList>
            </div>
            {view === "rules" &&
              stateEntries.length > 0 &&
              (!priorityBranchId || isAdvanced) && (
                <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                  <span>{isAdvanced ? "State" : "Step"}</span>
                  <Select
                    aria-label={isAdvanced ? "Select a state" : "Select a step"}
                    value={
                      selectedStateId ??
                      (compositeActive
                        ? "__all__"
                        : activeDoc.logic.initialState)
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
                    {compositeActive && (
                      <option value="__all__">All steps</option>
                    )}
                    {stateEntries.map(([id]) => (
                      <option key={id} value={id}>
                        {formatStateLabel(id, activeDoc, isAdvanced)}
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
                    <ListChecks aria-hidden="true" />{" "}
                    {effectiveReadOnly ? "View rules" : "Edit rules"}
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
                  readOnly={effectiveReadOnly}
                  onRepinSubflow={handleRepinSubflow}
                  onSelectState={openStateRules}
                />
                <FlowComposition
                  document={activeDoc}
                  catalog={catalog}
                  subflows={subflows}
                  evaluationResult={activeEvaluationResult}
                  clock={clock}
                  hasInvalidInputs={validationState.hasInvalidInputs}
                  advancedMode={isAdvanced}
                  onSelectState={openStateRules}
                  onOpenSubflow={handleOpenSubflow}
                />
                {ruleCoverageMatrix.totalRules > 0 && (
                  <Card aria-label="Rule coverage matrix">
                    <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0 p-4 pb-2">
                      <div>
                        <CardTitle className="text-sm">Rule Coverage</CardTitle>
                        <CardDescription>
                          {ruleCoverageMatrix.coveredRules} of{" "}
                          {ruleCoverageMatrix.totalRules} rules exercised by
                          configured scenarios
                        </CardDescription>
                      </div>
                      {!effectiveReadOnly &&
                        ruleCoverageMatrix.neverHitRules.length > 0 && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-8 text-xs"
                            onClick={handleSynthesizeMissingScenarios}
                          >
                            Synthesize missing coverage scenarios
                          </Button>
                        )}
                    </CardHeader>
                    <CardContent className="p-4 pt-0 text-xs">
                      <div className="flex flex-wrap gap-1.5">
                        {ruleCoverageMatrix.rules.map((r) => (
                          <Badge
                            key={`${r.subflowId ?? "root"}:${r.stateId}:${r.ruleId}`}
                            variant={r.neverHit ? "warning" : "secondary"}
                          >
                            {r.stateName} · {r.ruleLabel} (
                            {r.hitByScenarioIds.length})
                          </Badge>
                        ))}
                      </div>
                    </CardContent>
                  </Card>
                )}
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
              {graphOpened && graphAvailable && (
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
                        validationState.hasInvalidInputs
                          ? null
                          : evaluationResult
                      }
                      readOnly={effectiveReadOnly}
                      catalog={catalog}
                      subflows={subflows}
                      onOpenSubflow={handleOpenSubflow}
                      spotlightFactId={spotlightFactId}
                      onClearSpotlight={() => setSpotlightFactId(null)}
                      advancedMode={isAdvanced}
                      isVisible={view === "graph"}
                      fitContainer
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
                    onDoubleClick={() => setGraphHeight(700)}
                    onKeyDown={(event) => {
                      if (
                        event.key === "ArrowUp" ||
                        event.key === "ArrowDown"
                      ) {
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
                    if (
                      event.key === "ArrowLeft" ||
                      event.key === "ArrowRight"
                    ) {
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
                <div className="mb-2 flex flex-col gap-2">
                  <PatternViewBar
                    doc={activeDoc}
                    stateId={selectedStateId ?? undefined}
                    sessionOverride={sessionViewOverride}
                    onSelectSessionView={handleSelectSessionView}
                    onSetDefaultView={(viewId) =>
                      commitDocument(
                        setDocumentDefaultView(
                          activeDoc,
                          viewId,
                          selectedStateId ?? undefined,
                        ),
                      )
                    }
                    readOnly={effectiveReadOnly}
                    advancedMode={isAdvanced}
                  />
                  {activeOutcomeChainStep?.outcomeChainTrace && (
                    <OutcomeChainJourneyBanner
                      state={activeOutcomeChainState}
                      trace={activeOutcomeChainStep.outcomeChainTrace}
                      catalog={catalog}
                      advancedMode={isAdvanced}
                    />
                  )}
                </div>
                <RuleMatrixEditor
                  doc={activeDoc}
                  stateId={selectedStateId}
                  focusedRuleId={focusedRuleId}
                  onSelectRule={(rule) => {
                    setFocusedRuleId(rule);
                    writeStudioUrlState({
                      step: selectedStateId ?? undefined,
                      rule,
                    });
                  }}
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
                  activeView={effectivePatternView.viewId}
                  bulkResults={bulkEvaluationResults}
                />
              </div>
            </div>

            <div hidden={view !== "test"}>
              <PlaygroundDrawer
                doc={activeDoc}
                onSaveScenario={
                  effectiveReadOnly ? undefined : handleSaveScenario
                }
                activeScenarioKey={activeScenarioKey}
                onSelectScenario={(selection) => {
                  setActiveScenarioKey(selection);
                  writeStudioUrlState({ scenario: selection || undefined });
                }}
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
              {activeLens === "logic" &&
                view === "diagnostics" &&
                serviceRuleComparison}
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
      )}

      <Dialog open={jsonRecordOpen} onOpenChange={setJsonRecordOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Paste JSON record</DialogTitle>
            <DialogDescription>
              Paste a flat JSON record or a structured snapshot with db/req
              objects to explain this record.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Textarea
              aria-label="JSON input record"
              rows={8}
              value={jsonRecordDraft}
              onChange={(event) => {
                setJsonRecordDraft(event.target.value);
                setJsonRecordError(null);
              }}
              placeholder='{"req.tier": "pro"}'
              className="font-mono text-xs"
            />
            {jsonRecordError && (
              <Alert variant="destructive">
                <CircleAlert aria-hidden="true" />
                <AlertDescription>{jsonRecordError}</AlertDescription>
              </Alert>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setJsonRecordOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => {
                try {
                  const nextSnap = parseJsonRecordToSnapshot(
                    jsonRecordDraft,
                    catalog,
                  );
                  setSnapshot(nextSnap);
                  setActiveScenarioKey("");
                  writeStudioUrlState({ scenario: undefined });
                  setJsonRecordOpen(false);
                  toast.success("Inputs loaded from JSON");
                } catch (err) {
                  setJsonRecordError(
                    err instanceof Error ? err.message : String(err),
                  );
                }
              }}
            >
              Apply record
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={resetConfirmOpen} onOpenChange={setResetConfirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reset modified inputs?</DialogTitle>
            <DialogDescription>
              This discards custom input edits and restores{" "}
              {baselineLabel || "the selected scenario"}.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setResetConfirmOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => {
                if (baselineSnapshot) {
                  setSnapshot({
                    db: stripForbiddenKeys(baselineSnapshot.db),
                    req: stripForbiddenKeys(baselineSnapshot.req),
                  });
                }
                setResetConfirmOpen(false);
                toast.success("Inputs reset to baseline");
              }}
            >
              Reset inputs
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <CommandDialog
        open={commandOpen}
        onOpenChange={(nextOpen) => {
          setCommandOpen(nextOpen);
          if (!nextOpen) setCommandQuery("");
        }}
        shouldFilter={false}
      >
        <CommandInput
          value={commandQuery}
          onValueChange={setCommandQuery}
          placeholder="Search flows, steps, rules, and inputs..."
        />
        <CommandList>
          <CommandEmpty>No matching items found.</CommandEmpty>

          {rankedCommandGroups.flows.length > 0 && (
            <CommandGroup heading="Flows">
              {rankedCommandGroups.flows.map((item) => (
                <CommandItem
                  key={item.uniqueKey}
                  value={item.uniqueKey}
                  onSelect={() => {
                    setCommandOpen(false);
                    setCommandQuery("");
                    item.onSelect();
                  }}
                >
                  <Layers aria-hidden="true" />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">{item.title}</span>
                    {item.subtitle && (
                      <span className="truncate text-[11px] text-muted-foreground">
                        {item.subtitle}
                      </span>
                    )}
                  </div>
                  {item.badgeId && (
                    <span className="ml-auto font-mono text-[11px] text-muted-foreground">
                      {item.badgeId}
                    </span>
                  )}
                </CommandItem>
              ))}
            </CommandGroup>
          )}

          {rankedCommandGroups.flows.length > 0 &&
            rankedCommandGroups.steps.length > 0 && <CommandSeparator />}

          {rankedCommandGroups.steps.length > 0 && (
            <CommandGroup heading="Steps">
              {rankedCommandGroups.steps.map((item) => (
                <CommandItem
                  key={item.uniqueKey}
                  value={item.uniqueKey}
                  onSelect={() => {
                    setCommandOpen(false);
                    setCommandQuery("");
                    item.onSelect();
                  }}
                >
                  <GitBranch aria-hidden="true" />
                  <span className="truncate">{item.title}</span>
                  {item.badgeId && (
                    <span className="ml-auto font-mono text-[11px] text-muted-foreground">
                      {item.badgeId}
                    </span>
                  )}
                </CommandItem>
              ))}
            </CommandGroup>
          )}

          {rankedCommandGroups.rules.length > 0 && (
            <>
              <CommandSeparator />
              <CommandGroup heading="Rules">
                {rankedCommandGroups.rules.map((item) => (
                  <CommandItem
                    key={item.uniqueKey}
                    value={item.uniqueKey}
                    onSelect={() => {
                      setCommandOpen(false);
                      setCommandQuery("");
                      item.onSelect();
                    }}
                  >
                    <ListChecks aria-hidden="true" />
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{item.title}</span>
                      {item.subtitle && (
                        <span className="truncate text-[11px] text-muted-foreground">
                          {item.subtitle}
                        </span>
                      )}
                    </div>
                    {item.badgeId && (
                      <span className="ml-auto font-mono text-[11px] text-muted-foreground">
                        {item.badgeId}
                      </span>
                    )}
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          )}

          {rankedCommandGroups.facts.length > 0 && (
            <>
              <CommandSeparator />
              <CommandGroup heading="Inputs (highlight on Graph)">
                {rankedCommandGroups.facts.map((item) => (
                  <CommandItem
                    key={item.uniqueKey}
                    value={item.uniqueKey}
                    onSelect={() => {
                      setCommandOpen(false);
                      setCommandQuery("");
                      item.onSelect();
                    }}
                  >
                    <Sparkles aria-hidden="true" />
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{item.title}</span>
                      {item.subtitle && (
                        <span className="truncate text-[11px] text-muted-foreground">
                          {item.subtitle}
                        </span>
                      )}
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
