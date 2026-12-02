import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  CircleCheck,
  Code2,
  Copy,
  FileCode2,
  Info,
  Search,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import * as React from "react";
import type { CoverageReport } from "../contract";
import {
  type FactCatalog,
  type FactReaderRef,
  type LogicDocument,
  type LogicStateNode,
  type StaticDiagnostic,
  analyzeLogicDocument,
  buildFactUsageIndex,
  extractCompositeFactManifest,
  extractFactManifest,
  flowToMermaid,
  formatFactLabel,
  humanizeIdentifier,
} from "../core";
import { reconcileCoverageReachability } from "./bulkSuiteWorker";
import { pluralize } from "./studioState";
import type { LogicStudioProps } from "./types";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import { cn } from "./ui/cn";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible";
import { Input } from "./ui/input";
import { Separator } from "./ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";

export interface DiagnosticsSidebarProps {
  doc: LogicDocument;
  catalog: FactCatalog;
  diagnostics?: readonly StaticDiagnostic[];
  coverage?: CoverageReport | null;
  onRunRuleCoverageScenarios?: () => void;
  onSelectState?: (stateId: string) => void;
  onApplyGapSuggestion?: (diagnostic: StaticDiagnostic) => void;
  readOnly?: boolean;
  subflows?: LogicStudioProps["subflows"];
  workspaceDocs?: readonly LogicDocument[];
  advancedMode?: boolean;
  spotlightFactId?: string | null;
  onSpotlightFact?: (factId: string | null) => void;
  onJumpToRule?: (target: {
    flowId: string;
    stateId: string;
    ruleId?: string;
  }) => void;
  className?: string;
}

interface CheckItemStatus {
  id: string;
  label: string;
  status: "passed" | "warn" | "error" | "bounded";
  detail: string;
}

function getRuntimeStateTargets(state: LogicStateNode): string[] {
  switch (state.kind) {
    case "branch":
      return [
        ...state.rules
          .filter((rule) => rule.enabled !== false)
          .map((rule) => rule.target),
        state.defaultTarget,
      ];
    case "decisionTable":
      return [
        ...state.rows
          .filter((row) => row.enabled !== false)
          .flatMap((row) => (row.target === undefined ? [] : [row.target])),
        ...(state.defaultTarget === undefined ? [] : [state.defaultTarget]),
      ];
    case "compute":
      return [state.next];
    case "step":
      return state.transitions.map((transition) => transition.target);
    case "subflow":
      return [
        ...Object.values(state.outputRoutes),
        ...(state.defaultTarget === undefined ? [] : [state.defaultTarget]),
      ];
    case "terminal":
      return [];
  }
}

function formatReaderRole(
  role: FactReaderRef["role"],
  advancedMode: boolean,
): string {
  switch (role) {
    case "condition":
      return "Rule condition";
    case "expression":
      return "Calculation";
    case "decisionTable":
      return advancedMode ? "Decision table" : "Table rule";
    case "inputMap":
      return advancedMode ? "inputMap" : "Step input";
    case "interface":
      return "Flow input";
  }
}

function formatSimpleDiagnosticTitle(
  diag: StaticDiagnostic,
  catalog: FactCatalog,
): string {
  switch (diag.code) {
    case "UNCOVERED_DOMAIN_GAP":
      return "Some inputs use the default route";
    case "BRANCH_SHADOWED_RULE":
      return "An earlier rule always matches before this rule";
    case "BRANCH_UNREACHABLE_RULE":
      return "This rule can never be reached";
    case "BRANCH_ANALYSIS_BOUNDED":
      return "Rule overlap check hit the complexity limit";
    case "UNREACHABLE_STATE":
      return "This step cannot be reached from the start";
    case "MISSING_INITIAL_STATE":
      return "The starting step is missing";
    case "MISSING_TARGET_STATE":
      return "A rule points to a missing step";
    case "CYCLE_WITHOUT_EXIT":
      return "Steps form a loop with no exit";
    case "SELF_LOOP":
      return "A step routes directly back to itself";
    case "SUBFLOW_CYCLE":
      return "Nested steps form a circular loop";
    case "UNIQUE_OVERLAP":
      return "Two table rows match the same inputs";
    case "SHADOWED_ROW":
      return "An earlier table row blocks this row";
    case "UNKNOWN_FACT":
      return diag.factId
        ? `Unrecognized input: ${formatFactLabel(diag.factId, catalog)}`
        : "Unrecognized input referenced";
    case "DEPRECATED_FACT":
      return diag.factId
        ? `Deprecated input used: ${formatFactLabel(diag.factId, catalog)}`
        : "Deprecated input referenced";
    case "INVALID_REGEX":
      return "Invalid text pattern in a rule";
    case "DEPRECATED_ENUM_VALUE":
      return "Outdated option value used in a rule";
    default:
      return diag.message;
  }
}

function resolveStateLabel(
  doc: LogicDocument,
  stateId: string,
  advancedMode: boolean,
): string {
  const label = doc.logic.states[stateId]?.label?.trim();
  if (label) return label;
  return advancedMode ? stateId : humanizeIdentifier(stateId);
}

/**
 * Inspector sidebar displaying flow-scoped `analyzeLogicDocument` diagnostics
 * (with explicit "What Was Checked" checklist and 1-click "Apply Gap Rule"),
 * searchable "Where Each Input Is Used" impact index (`buildFactUsageIndex`),
 * and (in Advanced Mode) Mermaid diagram source and static fact manifest.
 */
export function DiagnosticsSidebar({
  doc,
  catalog,
  diagnostics: providedDiagnostics,
  coverage = null,
  onRunRuleCoverageScenarios,
  onSelectState,
  onApplyGapSuggestion,
  readOnly = false,
  subflows,
  workspaceDocs,
  advancedMode = false,
  spotlightFactId = null,
  onSpotlightFact,
  onJumpToRule,
  className,
}: DiagnosticsSidebarProps): React.JSX.Element {
  const [severityFilter, setSeverityFilter] = React.useState<
    "all" | "error" | "warn" | "info"
  >("all");
  const [copiedMermaid, setCopiedMermaid] = React.useState(false);
  const [impactScope, setImpactScope] = React.useState<"current" | "workspace">(
    "current",
  );
  const [impactSearch, setImpactSearch] = React.useState("");

  const rawDiagnostics = React.useMemo(
    () => providedDiagnostics ?? analyzeLogicDocument(doc, catalog),
    [providedDiagnostics, doc, catalog],
  );

  // Scope diagnostics strictly to the currently open flow (`doc`) and hide
  // pin-drift internals when in Simple Mode.
  const diagnostics = React.useMemo(() => {
    return rawDiagnostics.filter((diag) => {
      if (diag.stateId && !Object.hasOwn(doc.logic.states, diag.stateId)) {
        return false;
      }
      if (!advancedMode && diag.code === "SUBFLOW_HASH_MISMATCH") {
        return false;
      }
      return true;
    });
  }, [rawDiagnostics, doc.logic.states, advancedMode]);

  const reachability = React.useMemo(() => {
    const states = doc.logic.states;
    const totalStates = Object.keys(states).length;
    const reached = new Set<string>();
    const pending = doc.logic.initialState ? [doc.logic.initialState] : [];
    while (pending.length > 0) {
      const id = pending.pop();
      if (!id || reached.has(id) || !Object.hasOwn(states, id)) continue;
      const node = states[id];
      if (!node) continue;
      reached.add(id);
      pending.push(...getRuntimeStateTargets(node));
    }
    return {
      reachedStates: reached.size,
      totalStates,
      unreachableCount: Math.max(0, totalStates - reached.size),
    };
  }, [doc.logic.initialState, doc.logic.states]);

  const coverageReachability = React.useMemo(
    () => (coverage ? reconcileCoverageReachability(doc, coverage) : null),
    [doc, coverage],
  );

  const whatWasChecked = React.useMemo<CheckItemStatus[]>(() => {
    const hasCode = (codes: readonly string[]) =>
      rawDiagnostics.some(
        (d) =>
          codes.includes(d.code) &&
          (!d.stateId || Object.hasOwn(doc.logic.states, d.stateId)),
      );
    const hasErrorCode = (codes: readonly string[]) =>
      rawDiagnostics.some(
        (d) =>
          d.severity === "error" &&
          codes.includes(d.code) &&
          (!d.stateId || Object.hasOwn(doc.logic.states, d.stateId)),
      );

    const hasBranchOverlapOrUnreachable = hasCode([
      "BRANCH_SHADOWED_RULE",
      "BRANCH_UNREACHABLE_RULE",
    ]);
    const hasBranchBounded = hasCode(["BRANCH_ANALYSIS_BOUNDED"]);
    const hasTableGapOrOverlap = hasCode([
      "UNIQUE_OVERLAP",
      "SHADOWED_ROW",
      "UNCOVERED_DOMAIN_GAP",
    ]);
    const hasReachabilityIssue = hasCode([
      "UNREACHABLE_STATE",
      "CYCLE_WITHOUT_EXIT",
      "SELF_LOOP",
    ]);
    const hasEntryOrTargetError = hasCode([
      "MISSING_INITIAL_STATE",
      "MISSING_TARGET_STATE",
    ]);
    const hasFactOrRegexIssue = hasCode([
      "UNKNOWN_FACT",
      "DEPRECATED_FACT",
      "INVALID_REGEX",
      "DEPRECATED_ENUM_VALUE",
    ]);
    const hasSubflowIssue = advancedMode
      ? hasCode(["SUBFLOW_HASH_MISMATCH", "SUBFLOW_CYCLE"])
      : hasCode(["SUBFLOW_CYCLE"]);

    const unitNoun = advancedMode ? "states" : "steps";
    const hasTableStates = Object.values(doc.logic.states).some(
      (s) => s.kind === "decisionTable",
    );
    const hasSubflowStates = Object.values(doc.logic.states).some(
      (s) => s.kind === "subflow",
    );

    const items: CheckItemStatus[] = [
      {
        id: "entry-targets",
        label: advancedMode
          ? "Entry state & target links"
          : "Start step & transition links",
        status: hasEntryOrTargetError ? "error" : "passed",
        detail: hasEntryOrTargetError ? "Missing target" : "All valid",
      },
      {
        id: "reachability",
        label: advancedMode
          ? "State reachability & cycles"
          : "Step reachability & loops",
        status: hasReachabilityIssue
          ? hasErrorCode(["CYCLE_WITHOUT_EXIT"])
            ? "error"
            : "warn"
          : "passed",
        detail: `${reachability.reachedStates}/${reachability.totalStates} ${unitNoun} reachable`,
      },
      {
        id: "branch-overlap",
        label: "Rule overlap & shadowing",
        status: hasBranchOverlapOrUnreachable
          ? "warn"
          : hasBranchBounded
            ? "bounded"
            : "passed",
        detail: hasBranchOverlapOrUnreachable
          ? "Overlap found"
          : hasBranchBounded
            ? "Bounded"
            : "Checked",
      },
    ];

    if (hasTableStates || hasTableGapOrOverlap) {
      items.push({
        id: "table-coverage",
        label: advancedMode
          ? "Decision table overlap & gaps"
          : "Table rule overlap & gaps",
        status: hasTableGapOrOverlap
          ? hasErrorCode(["UNIQUE_OVERLAP"])
            ? "error"
            : "warn"
          : "passed",
        detail: hasTableGapOrOverlap ? "Review needed" : "Checked",
      });
    }

    items.push({
      id: "catalog-validation",
      label: advancedMode
        ? "Catalog facts, enums & regexes"
        : "Input names & validation patterns",
      status: hasFactOrRegexIssue
        ? hasErrorCode(["UNKNOWN_FACT", "INVALID_REGEX"])
          ? "error"
          : "warn"
        : "passed",
      detail: hasFactOrRegexIssue ? "Issues found" : "Checked",
    });

    if (hasSubflowStates || hasSubflowIssue) {
      items.push({
        id: "nested-steps",
        label: advancedMode
          ? "Child subflow cycles & pin hashes"
          : "Nested step loops",
        status: hasSubflowIssue
          ? hasErrorCode(["SUBFLOW_CYCLE"])
            ? "error"
            : "warn"
          : "passed",
        detail: hasSubflowIssue ? "Review needed" : "Checked",
      });
    }

    return items;
  }, [rawDiagnostics, doc.logic.states, advancedMode, reachability]);

  const mermaidSource = React.useMemo(() => flowToMermaid(doc), [doc]);
  const manifest = React.useMemo(
    () => extractFactManifest(doc, catalog),
    [doc, catalog],
  );

  const counts = React.useMemo(() => {
    let error = 0;
    let warn = 0;
    let info = 0;
    for (const d of diagnostics) {
      if (d.severity === "error") error++;
      else if (d.severity === "warn") warn++;
      else info++;
    }
    return { error, warn, info };
  }, [diagnostics]);

  const filteredDiagnostics = React.useMemo(() => {
    if (severityFilter === "all") return diagnostics;
    return diagnostics.filter((d) => d.severity === severityFilter);
  }, [diagnostics, severityFilter]);

  const allWorkspaceDocs = React.useMemo(() => {
    const docs: LogicDocument[] = [];
    const seen = new Set<string>();
    const addDoc = (candidate: LogicDocument | undefined) => {
      if (!candidate) return;
      const key = `${candidate.id}@${candidate.version ?? 1}`;
      if (seen.has(key)) return;
      seen.add(key);
      docs.push(candidate);
    };

    addDoc(doc);
    if (workspaceDocs) {
      for (const d of workspaceDocs) addDoc(d);
    }
    if (subflows) {
      for (const d of Object.values(subflows)) addDoc(d);
    }
    return docs;
  }, [doc, workspaceDocs, subflows]);

  const hasMultipleWorkspaceFlows = allWorkspaceDocs.length > 1;

  const usageIndex = React.useMemo(() => {
    if (impactScope === "workspace" && hasMultipleWorkspaceFlows) {
      return buildFactUsageIndex(allWorkspaceDocs, catalog);
    }
    const compositeManifest = extractCompositeFactManifest(
      doc,
      catalog,
      subflows,
    );
    if (Object.keys(compositeManifest.readersByFact).length > 0) {
      return compositeManifest.readersByFact;
    }
    return buildFactUsageIndex([doc], catalog);
  }, [
    impactScope,
    hasMultipleWorkspaceFlows,
    allWorkspaceDocs,
    catalog,
    doc,
    subflows,
  ]);

  const filteredUsageEntries = React.useMemo(() => {
    const query = impactSearch.trim().toLowerCase();
    const entries = Object.entries(usageIndex)
      .filter(([, refs]) => refs.length > 0)
      .map(([factId, refs]) => ({
        factId,
        label: formatFactLabel(factId, catalog),
        refs,
      }))
      .sort((a, b) => a.label.localeCompare(b.label));

    if (!query) return entries;
    return entries.filter((entry) => {
      if (entry.label.toLowerCase().includes(query)) return true;
      if (advancedMode && entry.factId.toLowerCase().includes(query)) {
        return true;
      }
      return entry.refs.some(
        (ref) =>
          ref.stateLabel.toLowerCase().includes(query) ||
          ref.flowName.toLowerCase().includes(query) ||
          (ref.ruleLabel?.toLowerCase().includes(query) ?? false),
      );
    });
  }, [usageIndex, impactSearch, catalog, advancedMode]);

  const handleCopyMermaid = async () => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(mermaidSource);
        setCopiedMermaid(true);
        setTimeout(() => setCopiedMermaid(false), 1500);
      } catch {
        // Ignore clipboard errors in restricted browsers.
      }
    }
  };

  return (
    <Card className={cn("flex flex-col overflow-hidden", className)}>
      <Tabs defaultValue="diagnostics">
        <CardHeader className="border-b border-border bg-muted/25 px-3 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-sm">Static Analysis</CardTitle>
            <div className="flex flex-wrap items-center gap-1">
              <Badge
                variant={counts.error > 0 ? "destructive" : "outline"}
                className="px-1.5 py-0 text-[10px]"
              >
                {counts.error} err
              </Badge>
              <Badge
                variant={counts.warn > 0 ? "warning" : "outline"}
                className="px-1.5 py-0 text-[10px]"
              >
                {counts.warn} warn
              </Badge>
              <Badge
                variant={counts.info > 0 ? "info" : "outline"}
                className="px-1.5 py-0 text-[10px]"
              >
                {counts.info} info
              </Badge>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="truncate font-medium text-foreground">
              {doc.name}
            </span>
            <span className="tabular-nums">
              {reachability.reachedStates} of {reachability.totalStates}{" "}
              {reachability.totalStates === 1
                ? advancedMode
                  ? "state"
                  : "step"
                : advancedMode
                  ? "states"
                  : "steps"}{" "}
              reachable
            </span>
          </div>

          <TabsList
            aria-label="Analysis views"
            className="w-fit max-w-full flex-wrap"
          >
            <TabsTrigger value="diagnostics">Findings</TabsTrigger>
            <TabsTrigger value="inputs">Input Usage</TabsTrigger>
            {advancedMode && (
              <>
                <TabsTrigger value="mermaid">Mermaid</TabsTrigger>
                <TabsTrigger value="manifest">Manifest</TabsTrigger>
              </>
            )}
          </TabsList>
        </CardHeader>

        <CardContent className="flex flex-1 flex-col gap-3 p-3">
          <TabsContent value="diagnostics" className="mt-0 space-y-3">
            <div className="flex flex-wrap items-center gap-1">
              {(["all", "error", "warn", "info"] as const).map((sev) => (
                <Button
                  variant="ghost"
                  size="sm"
                  key={sev}
                  type="button"
                  aria-pressed={severityFilter === sev}
                  onClick={() => setSeverityFilter(sev)}
                  className={cn(
                    "h-7 rounded-full border px-2.5 text-[11px] capitalize",
                    severityFilter === sev
                      ? "border-primary bg-primary/10 font-semibold text-primary"
                      : "border-border text-muted-foreground hover:bg-accent",
                  )}
                >
                  {sev}
                </Button>
              ))}
            </div>

            {filteredDiagnostics.length === 0 ? (
              <Alert
                variant={diagnostics.length > 0 ? "info" : "success"}
                role="note"
                aria-live="polite"
              >
                {diagnostics.length > 0 ? (
                  <Info aria-hidden="true" />
                ) : (
                  <CircleCheck aria-hidden="true" />
                )}
                <AlertTitle>
                  {diagnostics.length > 0
                    ? "No matching findings"
                    : "All checks passed for this flow"}
                </AlertTitle>
                <AlertDescription>
                  {diagnostics.length > 0
                    ? "Choose another severity to see findings."
                    : `${reachability.reachedStates} of ${reachability.totalStates} ${reachability.totalStates === 1 ? (advancedMode ? "state" : "step") : advancedMode ? "states" : "steps"} reached from start.`}
                </AlertDescription>
              </Alert>
            ) : (
              <div className="flex flex-col gap-2">
                {filteredDiagnostics.map((diag, idx) => {
                  const targetStateLabel = diag.stateId
                    ? resolveStateLabel(doc, diag.stateId, advancedMode)
                    : null;
                  const jumpHandler =
                    diag.stateId && onJumpToRule
                      ? () =>
                          diag.stateId &&
                          onJumpToRule({
                            flowId: doc.id,
                            stateId: diag.stateId,
                            ruleId: diag.ruleId ?? diag.rowId,
                          })
                      : diag.stateId && onSelectState
                        ? () => diag.stateId && onSelectState(diag.stateId)
                        : undefined;

                  return (
                    <Alert
                      key={`${diag.code}-${diag.stateId ?? "flow"}-${diag.rowId ?? diag.ruleId ?? idx}`}
                      variant={
                        diag.severity === "error"
                          ? "destructive"
                          : diag.severity === "warn"
                            ? "warning"
                            : "info"
                      }
                      role="note"
                    >
                      {diag.severity === "error" ? (
                        <ShieldAlert aria-hidden="true" />
                      ) : diag.severity === "warn" ? (
                        <AlertTriangle aria-hidden="true" />
                      ) : (
                        <Info aria-hidden="true" />
                      )}
                      <div className="grid min-w-0 gap-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-1">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-medium">
                              {diag.severity === "error"
                                ? "Error"
                                : diag.severity === "warn"
                                  ? "Warning"
                                  : "Info"}
                            </span>
                            {advancedMode &&
                              diag.code !== "UNCOVERED_DOMAIN_GAP" && (
                                <Badge
                                  variant="outline"
                                  className="px-1.5 py-0 font-mono text-[10px]"
                                >
                                  {diag.code}
                                </Badge>
                              )}
                          </div>
                          {targetStateLabel && jumpHandler && (
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              onClick={jumpHandler}
                              className={cn(
                                "h-7 gap-1 px-2 text-[11px] text-primary hover:underline",
                                advancedMode && "font-mono",
                              )}
                            >
                              <span>
                                {advancedMode
                                  ? `@${diag.stateId}`
                                  : targetStateLabel}
                              </span>
                              <ArrowUpRight
                                className="h-3 w-3"
                                aria-hidden="true"
                              />
                            </Button>
                          )}
                        </div>

                        <AlertTitle className="mb-0 break-words leading-snug [overflow-wrap:anywhere]">
                          {advancedMode
                            ? diag.code === "UNCOVERED_DOMAIN_GAP"
                              ? "Some inputs use the default route"
                              : diag.message
                            : formatSimpleDiagnosticTitle(diag, catalog)}
                        </AlertTitle>

                        {advancedMode &&
                          diag.code === "UNCOVERED_DOMAIN_GAP" && (
                            <Collapsible className="text-xs text-muted-foreground">
                              <CollapsibleTrigger asChild>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 gap-1 px-1.5 text-xs [&[data-state=open]>svg]:rotate-180"
                                >
                                  <ChevronDown aria-hidden="true" /> Details
                                </Button>
                              </CollapsibleTrigger>
                              <CollapsibleContent
                                forceMount
                                className="data-[state=closed]:hidden"
                              >
                                <p className="mt-1 font-mono">{diag.code}</p>
                                <p>{diag.message}</p>
                                {diag.gapSuggestion && (
                                  <p className="mt-1 break-all">
                                    Example gap:{" "}
                                    {JSON.stringify(diag.gapSuggestion)}
                                  </p>
                                )}
                              </CollapsibleContent>
                            </Collapsible>
                          )}

                        {advancedMode &&
                          (diag.rowId || diag.ruleId || diag.factId) && (
                            <div className="flex flex-wrap items-center gap-1 font-mono text-[10px] text-muted-foreground">
                              {diag.rowId && <span>row:{diag.rowId}</span>}
                              {diag.ruleId && <span>rule:{diag.ruleId}</span>}
                              {diag.factId && <span>fact:{diag.factId}</span>}
                            </div>
                          )}

                        {diag.gapSuggestion &&
                          !readOnly &&
                          onApplyGapSuggestion && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="mt-1 h-7 w-fit px-2 text-[11px]"
                              onClick={() => onApplyGapSuggestion(diag)}
                            >
                              <Sparkles className="mr-1 h-3 w-3" />
                              Apply Gap Rule
                            </Button>
                          )}
                      </div>
                    </Alert>
                  );
                })}
              </div>
            )}

            <div className="rounded-md border border-border bg-muted/20 p-2.5 text-xs">
              <div className="mb-2 font-semibold text-foreground">
                What Was Checked
              </div>
              <ul className="space-y-1.5">
                {whatWasChecked.map((item) => (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-2"
                  >
                    <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                      {item.status === "passed" ? (
                        <Check
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-success-foreground"
                        />
                      ) : item.status === "error" ? (
                        <ShieldAlert
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-danger-foreground"
                        />
                      ) : item.status === "warn" ? (
                        <AlertTriangle
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-warning-foreground"
                        />
                      ) : (
                        <Info
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-info-foreground"
                        />
                      )}
                      <span className="break-words [overflow-wrap:anywhere]">
                        {item.label}
                      </span>
                    </span>
                    <Badge
                      variant={
                        item.status === "passed"
                          ? "success"
                          : item.status === "error"
                            ? "destructive"
                            : item.status === "warn"
                              ? "warning"
                              : "info"
                      }
                      className="px-1.5 py-0 text-[10px]"
                    >
                      {item.detail}
                    </Badge>
                  </li>
                ))}
              </ul>
              {coverageReachability &&
                coverageReachability.unexercisedReachableStates.length > 0 && (
                  <Alert variant="info" className="mt-2.5" role="note">
                    <Info aria-hidden="true" />
                    <AlertTitle className="text-xs">
                      Sampled coverage vs static graph reachability
                    </AlertTitle>
                    <AlertDescription className="flex flex-col gap-2 text-xs">
                      <span>
                        {coverageReachability.graphReachableStates.length}/
                        {reachability.totalStates} reachable in graph;{" "}
                        {coverageReachability.unexercisedReachableStates.length}{" "}
                        reachable{" "}
                        {coverageReachability.unexercisedReachableStates
                          .length === 1
                          ? advancedMode
                            ? "state"
                            : "step"
                          : advancedMode
                            ? "states"
                            : "steps"}{" "}
                        had 0 hits in sampled inputs — needs matching scenario,
                        not dead code.
                      </span>
                      {onRunRuleCoverageScenarios && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 w-fit px-2 text-[11px]"
                          onClick={onRunRuleCoverageScenarios}
                        >
                          <Sparkles
                            className="mr-1 h-3 w-3"
                            aria-hidden="true"
                          />
                          Run rule-covering scenarios
                        </Button>
                      )}
                    </AlertDescription>
                  </Alert>
                )}
            </div>
          </TabsContent>

          <TabsContent value="inputs" className="mt-0 space-y-3">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-foreground">
                  Where Each Input Is Used
                </span>
                <Badge variant="secondary" className="text-[10px]">
                  {pluralize(filteredUsageEntries.length, "input")}
                </Badge>
              </div>

              {hasMultipleWorkspaceFlows && (
                <fieldset
                  aria-label="Input usage scope"
                  className="inline-flex w-full rounded-md border border-border bg-muted/40 p-0.5"
                >
                  <Button
                    type="button"
                    size="sm"
                    variant={impactScope === "current" ? "secondary" : "ghost"}
                    aria-pressed={impactScope === "current"}
                    className="h-7 flex-1 text-xs"
                    onClick={() => setImpactScope("current")}
                  >
                    Current flow
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={
                      impactScope === "workspace" ? "secondary" : "ghost"
                    }
                    aria-pressed={impactScope === "workspace"}
                    className="h-7 flex-1 text-xs"
                    onClick={() => setImpactScope("workspace")}
                  >
                    All workspace flows
                  </Button>
                </fieldset>
              )}

              <div className="relative">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground"
                />
                <Input
                  aria-label="Search where inputs are used"
                  value={impactSearch}
                  onChange={(e) => setImpactSearch(e.target.value)}
                  placeholder="Search inputs or steps..."
                  className="h-8 pl-8 text-xs"
                />
              </div>
            </div>

            {filteredUsageEntries.length === 0 ? (
              <div className="rounded-md border border-border bg-muted/20 p-3 text-xs text-muted-foreground">
                {impactSearch.trim()
                  ? "No inputs match your search."
                  : "No input references found in this scope."}
              </div>
            ) : (
              <ul className="space-y-2">
                {filteredUsageEntries.map(({ factId, label, refs }) => {
                  const isSpotlighted = spotlightFactId === factId;
                  return (
                    <li
                      key={factId}
                      className={cn(
                        "space-y-2 rounded-md border border-border bg-card p-2.5 text-xs",
                        isSpotlighted && "border-primary bg-primary/5",
                      )}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-foreground [overflow-wrap:anywhere]">
                            {label}
                          </div>
                          {advancedMode && (
                            <div className="font-mono text-[10px] text-muted-foreground [overflow-wrap:anywhere]">
                              {factId}
                            </div>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline" className="text-[10px]">
                            {pluralize(refs.length, "reference")}
                          </Badge>
                          {onSpotlightFact && (
                            <Button
                              type="button"
                              size="sm"
                              variant={isSpotlighted ? "default" : "outline"}
                              aria-pressed={isSpotlighted}
                              className="h-7 px-2 text-[11px]"
                              onClick={() =>
                                onSpotlightFact(isSpotlighted ? null : factId)
                              }
                            >
                              {isSpotlighted
                                ? "Highlighted"
                                : "Highlight on Graph"}
                            </Button>
                          )}
                        </div>
                      </div>

                      <ul className="space-y-1 border-t border-border/60 pt-1.5">
                        {refs.map((ref, refIdx) => {
                          const canJump =
                            Boolean(onJumpToRule) ||
                            (Boolean(onSelectState) && ref.flowId === doc.id);
                          const handleJump = () => {
                            if (onJumpToRule) {
                              onJumpToRule({
                                flowId: ref.flowId,
                                stateId: ref.stateId,
                                ruleId: ref.ruleId,
                              });
                            } else if (onSelectState && ref.flowId === doc.id) {
                              onSelectState(ref.stateId);
                            }
                          };
                          return (
                            <li
                              key={`${ref.flowId}-${ref.stateId}-${ref.ruleId ?? ref.role}-${refIdx}`}
                              className="flex flex-wrap items-center justify-between gap-1.5"
                            >
                              <div className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">
                                {(impactScope === "workspace" ||
                                  ref.flowId !== doc.id) && (
                                  <span className="font-medium text-foreground">
                                    {ref.flowName} ›{" "}
                                  </span>
                                )}
                                <span>{ref.stateLabel}</span>
                                {ref.ruleLabel && (
                                  <span>
                                    {" "}
                                    · {ref.ruleLabel}
                                    {ref.priority !== undefined
                                      ? ` (#${ref.priority})`
                                      : ""}
                                  </span>
                                )}
                                {!ref.ruleLabel && (
                                  <span className="ml-1 text-[10px]">
                                    ({formatReaderRole(ref.role, advancedMode)})
                                  </span>
                                )}
                              </div>
                              {canJump && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="h-7 gap-1 px-1.5 text-[11px] text-primary"
                                  onClick={handleJump}
                                >
                                  <span>Open</span>
                                  <ArrowUpRight
                                    aria-hidden="true"
                                    className="h-3 w-3"
                                  />
                                </Button>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </li>
                  );
                })}
              </ul>
            )}
          </TabsContent>

          {advancedMode && (
            <TabsContent value="mermaid" className="mt-0">
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1 text-xs font-semibold">
                    <Code2 className="h-3.5 w-3.5" />
                    Mermaid flowchart LR
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-xs"
                    onClick={() => void handleCopyMermaid()}
                  >
                    {copiedMermaid ? (
                      <Check className="mr-1 h-3 w-3" />
                    ) : (
                      <Copy className="mr-1 h-3 w-3" />
                    )}
                    {copiedMermaid ? "Copied" : "Copy"}
                  </Button>
                </div>
                <pre className="max-h-[420px] overflow-auto rounded-md border border-border bg-muted/30 p-2.5 font-mono text-[11px] leading-relaxed">
                  {mermaidSource}
                </pre>
              </div>
            </TabsContent>
          )}

          {advancedMode && (
            <TabsContent value="manifest" className="mt-0">
              <div className="flex flex-col gap-2.5 text-xs">
                <div className="flex items-center gap-1.5 font-semibold">
                  <FileCode2 className="h-3.5 w-3.5" />
                  Static Fact Manifest
                </div>
                <div>
                  <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                    DB Facts ({manifest.dbFactIds.length})
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {manifest.dbFactIds.map((id) => (
                      <Badge
                        key={id}
                        variant="outline"
                        className="font-mono text-[10px]"
                      >
                        {id}
                      </Badge>
                    ))}
                  </div>
                </div>
                <Separator />
                <div>
                  <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                    Request Facts ({manifest.reqFactIds.length})
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {manifest.reqFactIds.map((id) => (
                      <Badge
                        key={id}
                        variant="outline"
                        className="font-mono text-[10px]"
                      >
                        {id}
                      </Badge>
                    ))}
                  </div>
                </div>
                {manifest.derivedFactIds.length > 0 && (
                  <>
                    <Separator />
                    <div>
                      <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                        Derived Facts ({manifest.derivedFactIds.length})
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {manifest.derivedFactIds.map((id) => (
                          <Badge
                            key={id}
                            variant="secondary"
                            className="font-mono text-[10px]"
                          >
                            {id}
                          </Badge>
                        ))}
                      </div>
                    </div>
                  </>
                )}
                {manifest.unknownFactIds.length > 0 && (
                  <>
                    <Separator />
                    <div>
                      <div className="mb-1 text-[11px] font-medium text-destructive">
                        Unknown Facts ({manifest.unknownFactIds.length})
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {manifest.unknownFactIds.map((id) => (
                          <Badge
                            key={id}
                            variant="destructive"
                            className="font-mono text-[10px]"
                          >
                            {id}
                          </Badge>
                        ))}
                      </div>
                    </div>
                  </>
                )}
              </div>
            </TabsContent>
          )}
        </CardContent>
      </Tabs>
    </Card>
  );
}
