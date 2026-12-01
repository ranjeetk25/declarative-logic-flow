import { CircleCheck, GitBranch, ListChecks, Play } from "lucide-react";
import * as React from "react";
import type { BulkRunResult } from "../contract";
import {
  type EvaluationResult,
  type FactSnapshot,
  type LogicDocument,
  type StaticDiagnostic,
  analyzeLogicDocument,
  canonicalizeJson,
} from "../core";
import { hasFlowCapability } from "../core/ports";
import { DiagnosticsSidebar } from "./DiagnosticsSidebar";
import { FlowCanvas } from "./FlowCanvas";
import { PlaygroundDrawer } from "./PlaygroundDrawer";
import { RuleMatrixEditor } from "./RuleMatrixEditor";
import { StudioHeader } from "./StudioHeader";
import { StudioReleaseControls } from "./StudioReleaseControls";
import {
  type StudioHistoryState,
  applyGapSuggestion,
  canRedo,
  canUndo,
  createStudioHistory,
  pushStudioHistory,
  reconcileControlledValueSync,
  redoStudioHistory,
  undoStudioHistory,
} from "./studioState";
import type { LogicStudioProps } from "./types";
import { Button } from "./ui/button";
import { cn } from "./ui/cn";
import { Select } from "./ui/select";

const DRAFT_VIEWS = [
  { id: "rules", label: "Rules", icon: ListChecks },
  { id: "graph", label: "Graph", icon: GitBranch },
  { id: "test", label: "Test", icon: Play },
  { id: "diagnostics", label: "Diagnostics", icon: CircleCheck },
] as const;

/**
 * Complete visual Rule & Flow Studio embedding `<FlowCanvas />`,
 * `<RuleMatrixEditor />`, `<DiagnosticsSidebar />`, `<PlaygroundDrawer />`,
 * and `<StudioHeader />`.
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
  className,
}: LogicStudioProps): React.JSX.Element {
  const readOnly =
    requestedReadOnly || !hasFlowCapability(capability, "author");
  const [history, setHistory] = React.useState<StudioHistoryState>(() =>
    createStudioHistory(value),
  );
  const doc = history.present;
  const historyRef = React.useRef(history);
  const docRef = React.useRef(doc);
  const prevValueRef = React.useRef(value);
  const lastEmittedDocRef = React.useRef<LogicDocument | null>(null);
  const pendingEmittedCanonicalsRef = React.useRef<string[]>([]);

  const [selectedStateId, setSelectedStateId] = React.useState<string | null>(
    value.logic.initialState || Object.keys(value.logic.states)[0] || null,
  );
  const [selectedStateIds, setSelectedStateIds] = React.useState<string[]>(
    () => (value.logic.initialState ? [value.logic.initialState] : []),
  );
  const [view, setView] =
    React.useState<(typeof DRAFT_VIEWS)[number]["id"]>("rules");
  const [graphOpened, setGraphOpened] = React.useState(false);
  const rulesButtonRef = React.useRef<HTMLButtonElement>(null);

  const [snapshot, setSnapshot] = React.useState<FactSnapshot>({
    db: {},
    req: {},
  });
  const [evaluationResult, setEvaluationResult] =
    React.useState<EvaluationResult | null>(null);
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
      docRef.current = res.nextHistory.present;
      setHistory(res.nextHistory);
      if (res.didSwitchFlowId) {
        const nextInit =
          res.nextHistory.present.logic.initialState ||
          Object.keys(res.nextHistory.present.logic.states)[0] ||
          null;
        setSelectedStateId(nextInit);
        setSelectedStateIds(nextInit ? [nextInit] : []);
      }
    }
  }, [value]);

  // Prune deleted state IDs from selection whenever `doc.logic.states` changes
  React.useEffect(() => {
    setSelectedStateIds((prev) => {
      const valid = prev.filter((id) => Object.hasOwn(doc.logic.states, id));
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
      if (Object.hasOwn(doc.logic.states, prev)) return prev;
      return doc.logic.initialState || Object.keys(doc.logic.states)[0] || null;
    });
  }, [doc.logic.initialState, doc.logic.states]);

  const diagnostics = React.useMemo(
    () => analyzeLogicDocument(doc, catalog),
    [doc, catalog],
  );

  const errorCount = React.useMemo(
    () => diagnostics.filter((d) => d.severity === "error").length,
    [diagnostics],
  );

  const applyNextHistory = React.useCallback(
    (nextHistory: StudioHistoryState) => {
      const prev = historyRef.current;
      if (nextHistory === prev || nextHistory.present === prev.present) {
        return;
      }
      historyRef.current = nextHistory;
      docRef.current = nextHistory.present;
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
      if (readOnly) return;
      const nextHistory = pushStudioHistory(historyRef.current, nextDoc, opts);
      applyNextHistory(nextHistory);
    },
    [applyNextHistory, readOnly],
  );

  const handleUndo = React.useCallback(() => {
    if (readOnly) return;
    const nextHistory = undoStudioHistory(historyRef.current);
    applyNextHistory(nextHistory);
  }, [applyNextHistory, readOnly]);

  const handleRedo = React.useCallback(() => {
    if (readOnly) return;
    const nextHistory = redoStudioHistory(historyRef.current);
    applyNextHistory(nextHistory);
  }, [applyNextHistory, readOnly]);

  const handleSelectSingleState = React.useCallback(
    (stateId: string | null) => {
      setSelectedStateId(stateId);
      setSelectedStateIds(stateId ? [stateId] : []);
    },
    [],
  );

  const handleApplyGapSuggestion = React.useCallback(
    (diag: StaticDiagnostic) => {
      if (readOnly) return;
      const nextDoc = applyGapSuggestion(docRef.current, diag);
      commitDocument(nextDoc);
      if (diag.stateId) {
        handleSelectSingleState(diag.stateId);
      }
    },
    [commitDocument, handleSelectSingleState, readOnly],
  );

  const openStateRules = (stateId: string | null) => {
    handleSelectSingleState(stateId);
    setView("rules");
    rulesButtonRef.current?.focus();
  };

  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-3 bg-background text-foreground",
        className,
      )}
    >
      <StudioHeader
        doc={doc}
        catalog={catalog}
        canUndo={canUndo(history)}
        canRedo={canRedo(history)}
        errorCount={errorCount}
        readOnly={readOnly}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onChangeDocument={commitDocument}
        onExportQaPack={onExportQaPack}
        onSave={
          release || !hasFlowCapability(capability, "author")
            ? undefined
            : onSave
        }
        onPublish={
          release || !hasFlowCapability(capability, "releaser")
            ? undefined
            : onPublish
        }
      />
      {release && hasFlowCapability(capability, "author") && (
        <StudioReleaseControls
          key={release.state.flowId}
          document={doc}
          release={release}
          errorCount={errorCount}
          readOnly={readOnly}
        />
      )}

      <div className="min-w-0">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
          <nav
            aria-label="Draft views"
            className="flex flex-wrap items-center gap-1"
          >
            {DRAFT_VIEWS.map(({ id, label, icon: Icon }) => (
              <Button
                key={id}
                ref={id === "rules" ? rulesButtonRef : undefined}
                type="button"
                size="sm"
                variant={view === id ? "secondary" : "ghost"}
                aria-pressed={view === id}
                onClick={() => {
                  setView(id);
                  if (id === "graph") setGraphOpened(true);
                }}
                className="h-8 gap-1.5 px-2.5 text-xs"
              >
                <Icon aria-hidden="true" className="size-3.5" />
                {label}
                {id === "diagnostics" && diagnostics.length > 0 && (
                  <span className="rounded bg-background px-1 tabular-nums text-muted-foreground">
                    {diagnostics.length}
                  </span>
                )}
              </Button>
            ))}
          </nav>
          {view === "rules" && Object.keys(doc.logic.states).length > 0 && (
            <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
              <span>State</span>
              <Select
                aria-label="Select a state"
                value={selectedStateId ?? doc.logic.initialState}
                onChange={(event) =>
                  handleSelectSingleState(event.target.value)
                }
                searchable
                className="h-8 min-w-0 max-w-[55vw]"
              >
                {Object.entries(doc.logic.states).map(([id, state]) => (
                  <option key={id} value={id}>
                    {state.label ?? id}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>

        <div
          hidden={view !== "rules" && view !== "graph"}
          className={cn(
            "min-w-0",
            view === "graph" &&
              "flex flex-col gap-3 lg:flex-row lg:items-stretch",
          )}
        >
          {graphOpened && (
            <div
              hidden={view !== "graph"}
              className={cn("min-w-0 flex-1", view === "graph" && "flex")}
            >
              <FlowCanvas
                doc={doc}
                selectedStateId={selectedStateId}
                selectedStateIds={selectedStateIds}
                onSelectState={setSelectedStateId}
                onSelectionChange={setSelectedStateIds}
                onChangeDocument={commitDocument}
                onCreateSubflow={onCreateSubflow}
                diagnostics={diagnostics}
                coverage={bulkResult?.coverage ?? null}
                evaluationResult={evaluationResult}
                readOnly={readOnly}
                className="min-w-0 flex-1"
              />
            </div>
          )}

          <div
            className={cn(
              "min-w-0",
              view === "graph" &&
                "lg:max-h-[calc(60vh+6.75rem)] lg:w-[420px] lg:min-w-[320px] lg:max-w-[65%] lg:resize-x lg:overflow-auto",
            )}
          >
            <RuleMatrixEditor
              doc={doc}
              stateId={selectedStateId}
              catalog={catalog}
              onChangeDocument={commitDocument}
              diagnostics={diagnostics}
              coverage={bulkResult?.coverage ?? null}
              availableSubflows={availableSubflows}
              onOpenSubflow={onOpenSubflow}
              onSelectState={handleSelectSingleState}
              readOnly={readOnly}
            />
          </div>
        </div>

        <div hidden={view !== "test"}>
          <PlaygroundDrawer
            doc={doc}
            catalog={catalog}
            subflows={subflows}
            snapshot={snapshot}
            onChangeSnapshot={setSnapshot}
            evaluationResult={evaluationResult}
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
          />
        </div>
        <div hidden={view !== "diagnostics"}>
          <DiagnosticsSidebar
            doc={doc}
            catalog={catalog}
            diagnostics={diagnostics}
            onSelectState={openStateRules}
            onApplyGapSuggestion={(diagnostic) => {
              handleApplyGapSuggestion(diagnostic);
              setView("rules");
              rulesButtonRef.current?.focus();
            }}
            readOnly={readOnly}
          />
        </div>
      </div>
    </div>
  );
}
