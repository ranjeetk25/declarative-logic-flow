import {
  Activity,
  ArrowUpRight,
  BarChart3,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Clock,
  Database,
  Play,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  XCircle,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import {
  type BulkRunResult,
  type ParityCheckReport,
  generateBulkTestCases,
  generateExampleSnapshot,
  synthesizeRuleCoverageScenarios,
} from "../contract";
import {
  type ClockInput,
  type ConformanceVector,
  type EvaluationResult,
  type ExecutionTrace,
  type FactCatalog,
  type FactSnapshot,
  type LeafTrace,
  type LogicDocument,
  type OutputFieldSummary,
  type RowTrace,
  type RuleTrace,
  type StateTraceStep,
  canonicalizeJson,
  evaluateFlow,
  extractCompositeFactManifest,
  factNamespaceOf,
  formatFactLabel,
  humanizeIdentifier,
  parseToEpochMs,
  summarizeFlowContract,
  toCalendarDateString,
} from "../core";
import { FactDescriptionHint } from "./ConditionBuilder";
import { DateTimeline } from "./DateTimeline";
import {
  BulkSuiteAbortedError,
  type BulkSuiteProgress,
  reconcileCoverageReachability,
  runBulkSuiteAsync,
} from "./bulkSuiteWorker";
import { formatOutputLabel, formatStateLabel } from "./displayLabels";
import * as studioStateMod from "./studioState";
import {
  type BulkStrategyOption,
  formatDeadlineCountdown,
  formatShortCalendarDate,
  getRealTodayClock,
  isClockSimulated,
  isForbiddenObjectKey,
  pluralize,
  stripForbiddenKeys,
} from "./studioState";
import {
  type FactValidationIssue,
  type SkippedRuleDetail,
  type UnifiedStepRow,
  diffOutcomeImpacts,
  diffSnapshots,
  extractUnifiedStepRows,
  formatEvaluationErrorMessage,
  formatFactDisplayValue,
  formatLeafOperatorPlain,
  formatOutcomeDisplayValue,
  formatUsedBySummary,
  isStrictValidDateValue,
  isStrictValidNumberInput,
  normalizeTimezoneForDisplay,
  resolveSnapshotFactEntry,
  traceEntryStatus,
  validateFactInputs,
  writeSnapshotFactValue,
} from "./tracePresentation";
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
import { Label } from "./ui/label";
import { SELECT_CLASS, Select } from "./ui/select";
import { Separator } from "./ui/separator";
import { Switch } from "./ui/switch";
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

const TIMEZONE_OPTIONS = [
  "UTC",
  "Asia/Kolkata",
  "America/New_York",
  "Europe/London",
  "Asia/Singapore",
] as const;

/** Shift an ISO instant by `deltaDays` (86,400,000 ms/day). */
export function shiftIsoByDays(anchorIso: string, deltaDays: number): string {
  const ms = Date.parse(anchorIso);
  const baseMs = Number.isNaN(ms) ? Date.now() : ms;
  return new Date(baseMs + deltaDays * 86_400_000).toISOString();
}

function resolveEvalInputFingerprint(
  snapshot: unknown,
  clockNowIso: string | undefined,
  logicHash: string,
): string {
  const fn = (
    studioStateMod as {
      computeEvaluationInputFingerprint?: (
        snapshot: unknown,
        clockNowIso: string | undefined,
        logicHash: string,
      ) => string;
    }
  ).computeEvaluationInputFingerprint;
  if (typeof fn === "function") {
    return fn(snapshot, clockNowIso, logicHash);
  }
  return canonicalizeJson({
    snapshot,
    clockNowIso: clockNowIso ?? null,
    logicHash,
  });
}

/**
 * Compute a deterministic canonical fingerprint for Playground inputs, clock,
 * flow logicHash, and advanced execution context to avoid false stale banners.
 */
export function computePlaygroundFingerprint(params: {
  snapshot: FactSnapshot;
  clockNowIso: string | undefined;
  logicHash: string;
  timezone?: string;
  currentState?: string;
  eventName?: string;
  allowStubs?: boolean;
}): string {
  const cleanedSnapshot = {
    db: stripForbiddenKeys(params.snapshot.db),
    req: stripForbiddenKeys(params.snapshot.req),
  };
  const baseFp = resolveEvalInputFingerprint(
    cleanedSnapshot,
    params.clockNowIso,
    params.logicHash,
  );
  return canonicalizeJson({
    baseFp,
    timezone: params.timezone ?? "UTC",
    currentState: params.currentState ?? "",
    eventName: params.eventName ?? "",
    allowStubs: params.allowStubs !== false,
  });
}

/**
 * Compare expected scenario outcome entries against actual evaluation outcome
 * using canonical deep equality.
 */
export function compareExpectedOutcome(
  expectedOutcome: Readonly<Record<string, unknown>>,
  actualOutcome: Readonly<Record<string, unknown>>,
): {
  passed: boolean;
  entries: Record<
    string,
    { passed: boolean; expected: unknown; actual: unknown }
  >;
} {
  const entries: Record<
    string,
    { passed: boolean; expected: unknown; actual: unknown }
  > = {};
  let allPassed = true;
  for (const [key, expected] of Object.entries(expectedOutcome)) {
    if (isForbiddenObjectKey(key)) continue;
    const hasActual = Object.hasOwn(actualOutcome, key);
    const actual = hasActual ? actualOutcome[key] : undefined;
    const passed =
      hasActual && canonicalizeJson(expected) === canonicalizeJson(actual);
    if (!passed) allPassed = false;
    entries[key] = { passed, expected, actual };
  }
  return { passed: allPassed, entries };
}

function isoToDateInputValue(iso: string, timezone: string): string {
  const tz = normalizeTimezoneForDisplay(timezone);
  const ms = parseToEpochMs(iso, tz);
  if (ms === null) return "";
  return toCalendarDateString(ms, tz);
}

function dateInputValueToIso(dateStr: string, timezone: string): string | null {
  const trimmed = dateStr.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const tz = normalizeTimezoneForDisplay(timezone);
  const ms = parseToEpochMs(`${trimmed}T12:00:00`, tz);
  if (ms === null) return null;
  return new Date(ms).toISOString();
}

function scenarioClockPrompt(
  scenarioClock: ClockInput | undefined,
  activeClock: { nowIso: string; timezone: string },
  defaultTimezone: string,
) {
  if (!scenarioClock) return null;
  const timezone = normalizeTimezoneForDisplay(
    scenarioClock.timezone ?? defaultTimezone,
    "UTC",
  );
  const scenarioMs = parseToEpochMs(scenarioClock.nowIso, timezone);
  if (scenarioMs === null) return null;
  const activeMs = parseToEpochMs(activeClock.nowIso, activeClock.timezone);
  if (
    activeMs !== null &&
    toCalendarDateString(scenarioMs, timezone) ===
      toCalendarDateString(activeMs, activeClock.timezone)
  ) {
    return null;
  }
  return {
    nowIso: scenarioClock.nowIso,
    timezone,
    label: formatShortCalendarDate(scenarioClock.nowIso, timezone) ?? "",
  };
}

function discoverEntityKeys(catalog: FactCatalog): string[] {
  const keys = new Set<string>();
  for (const src of Object.values(catalog.sources)) {
    if (src.entityIdKey) keys.add(src.entityIdKey);
    if (src.secondaryEntityIdKey) keys.add(src.secondaryEntityIdKey);
  }
  if (keys.size === 0) keys.add("profileId");
  return [...keys];
}

function inferPrimaryOutcomeNoun(
  outputs: readonly OutputFieldSummary[],
  hasDateValues: boolean,
): string {
  if (outputs.length > 0 && outputs.every((o) => o.valueType === "date")) {
    const mentionsDeadline = outputs.some(
      (o) => /deadline/i.test(o.key) || /deadline/i.test(o.label),
    );
    return mentionsDeadline ? "deadline" : "date";
  }
  if (hasDateValues && outputs.length === 0) {
    return "date";
  }
  return "output";
}

function LeafTraceRow({
  leaf,
  catalog,
  timezone,
  advancedMode,
}: {
  leaf: LeafTrace;
  catalog: FactCatalog;
  timezone: string;
  advancedMode: boolean;
}): React.JSX.Element {
  const label = formatFactLabel(leaf.fact, catalog);
  const actualDisplay = formatFactDisplayValue(
    leaf.actual,
    leaf.fact,
    catalog,
    timezone,
  );
  const expectedDisplay =
    leaf.expected !== undefined
      ? Array.isArray(leaf.expected)
        ? leaf.expected
            .map((v) => formatFactDisplayValue(v, leaf.fact, catalog, timezone))
            .join(", ")
        : formatFactDisplayValue(leaf.expected, leaf.fact, catalog, timezone)
      : null;

  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded border px-2 py-1 text-[11px]",
        leaf.passed
          ? "border-border bg-muted/30"
          : "border-destructive/30 bg-destructive/5",
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {leaf.passed ? (
          <CheckCircle2 className="h-3.5 w-3.5 text-foreground" />
        ) : (
          <XCircle className="h-3.5 w-3.5 text-destructive" />
        )}
        <span className="font-medium">
          {advancedMode ? (
            <span className="font-mono">{leaf.fact}</span>
          ) : (
            label
          )}
        </span>
        <Badge variant="outline" className="px-1 py-0 text-[10px]">
          {advancedMode ? leaf.op : formatLeafOperatorPlain(leaf)}
        </Badge>
        {expectedDisplay !== null && (
          <span className="text-muted-foreground">
            {advancedMode
              ? `expected ${JSON.stringify(leaf.expected)}`
              : expectedDisplay}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2 text-[10px]">
        <span className={cn(advancedMode && "font-mono")}>
          {advancedMode
            ? `actual: ${JSON.stringify(leaf.actual ?? null)}`
            : `actual: ${actualDisplay}`}
        </span>
        {leaf.detail && (
          <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
            {leaf.detail}
          </Badge>
        )}
      </div>
    </div>
  );
}

function TraceEntries({
  entries,
  catalog,
  timezone,
  advancedMode,
}: {
  entries: readonly (RowTrace | RuleTrace)[];
  catalog: FactCatalog;
  timezone: string;
  advancedMode: boolean;
}) {
  if (entries.length === 0) return null;

  return (
    <div className="flex flex-col gap-1.5">
      {entries.map((entry) => {
        const id = "ruleId" in entry ? entry.ruleId : entry.rowId;
        const leaves =
          "leafTraces" in entry ? entry.leafTraces : entry.cellTraces;
        return (
          <div
            key={id}
            className={cn(
              "rounded border p-2",
              entry.selected
                ? "border-primary/40 bg-accent"
                : entry.matched
                  ? "border-border bg-muted/40"
                  : "border-border bg-muted/10",
            )}
          >
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="font-mono font-semibold">{id}</span>
              {entry.label && (
                <span className="text-muted-foreground">({entry.label})</span>
              )}
              <Badge
                variant={
                  entry.selected
                    ? "success"
                    : entry.matched
                      ? "secondary"
                      : "outline"
                }
                className="px-1.5 py-0 text-[10px]"
              >
                {traceEntryStatus(entry)}
              </Badge>
            </div>
            {leaves.length > 0 && (
              <div className="mt-1 flex flex-col gap-1">
                {leaves.map((leaf, index) => (
                  <LeafTraceRow
                    key={`${leaf.fact}-${index}`}
                    leaf={leaf}
                    catalog={catalog}
                    timezone={timezone}
                    advancedMode={advancedMode}
                  />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function TraceSteps({
  steps,
  catalog,
  timezone,
  advancedMode,
}: {
  steps: readonly StateTraceStep[];
  catalog: FactCatalog;
  timezone: string;
  advancedMode: boolean;
}) {
  return (
    <div className="flex flex-col gap-2">
      {steps.map((step, stepIdx) => (
        <Collapsible
          key={`${step.stateId}-${stepIdx}`}
          defaultOpen
          className="rounded-md border border-border bg-card p-2"
        >
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="h-auto w-full justify-start gap-2 px-1 py-1 text-left text-xs [&[data-state=open]>svg]:rotate-180"
            >
              <ChevronDown aria-hidden="true" />
              <span className="min-w-0 whitespace-normal break-words">
                <span className="font-mono">{step.stateId}</span> [{step.kind}]
                {step.matchedRuleId ? ` • matched: ${step.matchedRuleId}` : ""}
                {step.matchedRowIds?.length
                  ? ` • rows: ${step.matchedRowIds.join(", ")}`
                  : ""}
                {step.nextState ? ` -> ${step.nextState}` : ""}
                {step.usedStub ? " [stubbed]" : ""}
              </span>
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent
            forceMount
            className="mt-2 flex flex-col gap-2 data-[state=closed]:hidden"
          >
            {!step.ruleTraces?.length && !!step.leafTraces?.length && (
              <div className="flex flex-col gap-1">
                {step.leafTraces.map((leaf, leafIdx) => (
                  <LeafTraceRow
                    key={`${leaf.fact}-${leaf.op}-${leafIdx}`}
                    leaf={leaf}
                    catalog={catalog}
                    timezone={timezone}
                    advancedMode={advancedMode}
                  />
                ))}
              </div>
            )}
            <TraceEntries
              entries={step.ruleTraces ?? step.rowTraces ?? []}
              catalog={catalog}
              timezone={timezone}
              advancedMode={advancedMode}
            />
            {step.subflowTrace && (
              <Collapsible className="rounded-md border border-border p-2">
                <CollapsibleTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-auto w-full justify-start gap-2 px-1 py-1 text-left text-xs [&[data-state=open]>svg]:rotate-180"
                  >
                    <ChevronDown aria-hidden="true" />
                    Step {step.subflowTrace.flowId}
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent
                  forceMount
                  className="mt-2 data-[state=closed]:hidden"
                >
                  <TraceSteps
                    steps={step.subflowTrace.steps}
                    catalog={catalog}
                    timezone={timezone}
                    advancedMode={advancedMode}
                  />
                </CollapsibleContent>
              </Collapsible>
            )}
          </CollapsibleContent>
        </Collapsible>
      ))}
    </div>
  );
}

function RuleCheckBreakdown({
  rules,
  catalog,
  timezone,
  advancedMode,
  explainFailures = false,
}: {
  rules: readonly SkippedRuleDetail[];
  catalog: FactCatalog;
  timezone: string;
  advancedMode: boolean;
  explainFailures?: boolean;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1.5">
      {rules.map((rule) => (
        <div
          key={`${rule.index}-${rule.id}`}
          className={cn(
            "rounded border p-2 text-xs",
            rule.selected
              ? "border-primary/40 bg-accent/60"
              : "border-border bg-muted/20",
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                #{rule.index}
              </Badge>
              <span className="font-medium">{rule.label}</span>
              {advancedMode && (
                <span className="font-mono text-[10px] text-muted-foreground">
                  {rule.id}
                </span>
              )}
            </div>
            <Badge
              variant={
                rule.selected
                  ? "success"
                  : !rule.enabled
                    ? "outline"
                    : "secondary"
              }
              className="px-1.5 py-0 text-[10px]"
            >
              {rule.status}
            </Badge>
          </div>
          {explainFailures && rule.whenSummary && (
            <p className="mt-1 text-muted-foreground">{rule.whenSummary}</p>
          )}
          {rule.leaves.length > 0 && (
            <div className="mt-1.5 flex flex-col gap-1">
              {rule.leaves.map((leaf, idx) => (
                <LeafTraceRow
                  key={`${rule.id}-${leaf.fact}-${idx}`}
                  leaf={leaf}
                  catalog={catalog}
                  timezone={timezone}
                  advancedMode={advancedMode}
                />
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export interface UnifiedStepOutcomeTableProps {
  rows: readonly UnifiedStepRow[];
  catalog: FactCatalog;
  timezone: string;
  hasDateOutputs?: boolean;
  advancedMode?: boolean;
  onSelectState?: (stateId: string) => void;
  onOpenSubflow?: (flowId: string, version?: string) => void;
}

function OutcomeRuleExplanation({
  rows,
  catalog,
  timezone,
  advancedMode = false,
}: Pick<
  UnifiedStepOutcomeTableProps,
  "rows" | "catalog" | "timezone" | "advancedMode"
>) {
  const decisions = rows.flatMap((row) => {
    const matched = row.allEvaluatedRules.filter((rule) => rule.selected);
    const failed = row.skippedHigherPriorityRules.filter(
      (rule) => rule.enabled && !rule.skipped && !rule.matched,
    );
    return matched.length || failed.length ? [{ row, matched, failed }] : [];
  });
  if (decisions.length === 0) return null;

  return (
    <Card className="shadow-none">
      <CardHeader className="p-3 pb-2">
        <CardTitle className="text-sm">Why this outcome</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 p-3 pt-0">
        {decisions.map(({ row, matched, failed }) => (
          <div key={row.stepNumber} className="space-y-2 text-xs">
            <h4 className="font-semibold">{row.stepLabel}</h4>
            {matched.length > 0 ? (
              <p>
                {matched.length === 1 ? "Matched rule" : "Matched rules"}{" "}
                <strong>{matched.map((rule) => rule.label).join(", ")}</strong>
              </p>
            ) : (
              <p>No rule matched. {row.whySummary}</p>
            )}
            {failed.length > 0 && (
              <div className="space-y-1">
                <p className="text-muted-foreground">
                  {matched.length > 0
                    ? "Earlier rules that did not match"
                    : "Rules that did not match"}
                </p>
                <RuleCheckBreakdown
                  rules={failed.map((rule) => {
                    const failedChecks = rule.leaves.filter(
                      (leaf) => !leaf.passed,
                    );
                    return {
                      ...rule,
                      leaves: failedChecks.length ? failedChecks : rule.leaves,
                    };
                  })}
                  catalog={catalog}
                  timezone={timezone}
                  advancedMode={advancedMode}
                  explainFailures
                />
              </div>
            )}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

/**
 * Unified per-step outcome table rendering each calculation step, compact rule chip strip,
 * formatted output (with countdown when date), plain arithmetic/condition summary, and
 * full untruncated rule evaluation breakdown.
 */
export function UnifiedStepOutcomeTable({
  rows,
  catalog,
  timezone,
  hasDateOutputs = false,
  advancedMode = false,
  onSelectState,
  onOpenSubflow,
}: UnifiedStepOutcomeTableProps): React.JSX.Element {
  const [expandedStepIds, setExpandedStepIds] = React.useState<Set<string>>(
    () => new Set(),
  );

  const toggleRowExpanded = (stateId: string) => {
    setExpandedStepIds((prev) => {
      const next = new Set(prev);
      if (next.has(stateId)) next.delete(stateId);
      else next.add(stateId);
      return next;
    });
  };

  if (rows.length === 0) {
    return (
      <div className="rounded-md border border-dashed border-border p-3 text-center text-xs text-muted-foreground">
        No calculation steps were found for this flow.
      </div>
    );
  }

  return (
    <Card className="overflow-hidden shadow-none">
      <CardHeader className="border-b border-border bg-muted/20 px-3 py-2">
        <CardTitle className="text-sm">Step-by-Step Outcomes</CardTitle>
      </CardHeader>
      <CardContent className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="h-9 text-xs">Step</TableHead>
              <TableHead className="h-9 text-xs">
                Matched Rule &amp; Checks
              </TableHead>
              <TableHead className="h-9 text-xs">Result</TableHead>
              <TableHead className="h-9 text-xs">
                {hasDateOutputs ? "Why This Date" : "Why This Result"}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => {
              const isExpanded = expandedStepIds.has(row.stateId);
              const hasRuleDetails = row.allEvaluatedRules.length > 0;
              return (
                <React.Fragment key={row.stateId}>
                  <TableRow className={cn(!row.reached && "opacity-60")}>
                    <TableCell className="align-top py-2.5 text-xs">
                      <div className="flex flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant="outline"
                            className="px-1.5 py-0 text-[10px]"
                          >
                            {row.stepNumber}
                          </Badge>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-auto px-1 py-0 text-left text-xs font-semibold"
                            onClick={() => onSelectState?.(row.stateId)}
                          >
                            {row.stepLabel}
                          </Button>
                          {row.childFlowId && onOpenSubflow && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-5 px-1.5 text-[10px] text-muted-foreground"
                              onClick={() =>
                                onOpenSubflow(
                                  row.childFlowId as string,
                                  row.childFlowVersion,
                                )
                              }
                            >
                              Open
                              <ArrowUpRight className="ml-0.5 h-3 w-3" />
                            </Button>
                          )}
                        </div>
                        {row.primaryOutputLabel && (
                          <span className="text-[11px] text-muted-foreground">
                            {row.primaryOutputLabel}
                            {advancedMode && row.primaryOutputKey && (
                              <span className="ml-1 font-mono text-[10px]">
                                ({row.primaryOutputKey})
                              </span>
                            )}
                          </span>
                        )}
                      </div>
                    </TableCell>

                    <TableCell className="align-top py-2.5 text-xs">
                      <div className="flex flex-col gap-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium">
                            {row.matchedRuleLabel}
                          </span>
                          {advancedMode && row.matchedRuleCode && (
                            <Badge
                              variant="outline"
                              className="font-mono text-[10px]"
                            >
                              {row.matchedRuleCode}
                            </Badge>
                          )}
                        </div>

                        {row.ruleChipStrip.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1">
                            {row.ruleChipStrip.map((chip) => (
                              <Badge
                                key={`${row.stateId}-chip-${chip.index}-${chip.id}`}
                                variant={
                                  chip.state === "matched"
                                    ? "success"
                                    : chip.state === "failed"
                                      ? "destructive"
                                      : "outline"
                                }
                                title={`${chip.label} (${chip.state})`}
                                className="px-1.5 py-0 text-[10px]"
                              >
                                {chip.index}
                                {chip.state === "matched"
                                  ? "✓"
                                  : chip.state === "failed"
                                    ? "✕"
                                    : "·"}
                              </Badge>
                            ))}
                            {hasRuleDetails && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-5 px-1.5 text-[10px]"
                                onClick={() => toggleRowExpanded(row.stateId)}
                              >
                                {isExpanded
                                  ? "Hide rule checks"
                                  : `Inspect all ${pluralize(row.allEvaluatedRules.length, "rule")}`}
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                    </TableCell>

                    <TableCell className="align-top py-2.5 text-xs">
                      <div className="flex flex-col gap-1">
                        <span
                          className={cn(
                            "font-semibold",
                            row.countdown?.isOverdue && "text-destructive",
                          )}
                        >
                          {row.formattedPrimaryValue}
                        </span>
                        {row.countdown && (
                          <Badge
                            variant={
                              row.countdown.isOverdue
                                ? "destructive"
                                : row.countdown.isDueToday
                                  ? "default"
                                  : "secondary"
                            }
                            className="w-fit px-1.5 py-0 text-[10px]"
                          >
                            {row.countdown.relativeLabel}
                          </Badge>
                        )}
                      </div>
                    </TableCell>

                    <TableCell className="align-top py-2.5 text-xs text-muted-foreground">
                      {row.whySummary}
                    </TableCell>
                  </TableRow>

                  {isExpanded && hasRuleDetails && (
                    <TableRow className="bg-muted/15 hover:bg-muted/15">
                      <TableCell colSpan={4} className="p-3">
                        <div className="flex flex-col gap-2">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="font-semibold">
                              All evaluated rules for {row.stepLabel} (
                              {row.allEvaluatedRules.length})
                            </span>
                            {row.skippedHigherPriorityRules.length > 0 && (
                              <span className="text-[11px] text-muted-foreground">
                                {pluralize(
                                  row.skippedHigherPriorityRules.length,
                                  "higher-priority rule",
                                )}{" "}
                                checked before match
                              </span>
                            )}
                          </div>
                          <RuleCheckBreakdown
                            rules={row.allEvaluatedRules}
                            catalog={catalog}
                            timezone={timezone}
                            advancedMode={advancedMode}
                          />
                        </div>
                      </TableCell>
                    </TableRow>
                  )}
                </React.Fragment>
              );
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function usedStub(trace: ExecutionTrace): boolean {
  return trace.steps.some(
    (step) =>
      step.usedStub || (step.subflowTrace && usedStub(step.subflowTrace)),
  );
}

function ScenarioDraftForm({
  doc,
  catalog,
  outputs,
  snapshot,
  result,
  currentState,
  event,
  onSubmit,
}: {
  doc: LogicDocument;
  catalog: FactCatalog;
  outputs: readonly OutputFieldSummary[];
  snapshot: FactSnapshot;
  result: EvaluationResult;
  currentState: string;
  event: string;
  onSubmit: (vector: ConformanceVector) => void;
}) {
  const id = React.useId();
  const [error, setError] = React.useState<string | null>(null);
  const [selectedValues, setSelectedValues] = React.useState<
    Record<string, string>
  >({});
  const technicalKeys = new Set(
    outputs
      .filter((output) => output.audience !== "primary")
      .map((output) => output.key),
  );
  const fields = Object.entries(stripForbiddenKeys(result.outcome)).map(
    ([key, value], index) => {
      const defs = doc.interface.outputDefs;
      const def = defs && Object.hasOwn(defs, key) ? defs[key] : undefined;
      const label = formatOutputLabel(key, doc, catalog);
      const options =
        def?.allowedValues ?? catalog.facts[key]?.allowedValues ?? [];
      const selectedOption = options.findIndex((option) =>
        Object.is(option.value, value),
      );
      const type =
        selectedOption !== -1
          ? "enum"
          : typeof value === "object"
            ? "json"
            : typeof value;
      return {
        key,
        value,
        label,
        options,
        selectedOption,
        type,
        inputId: `${id}-output-${index}`,
        technical: technicalKeys.has(key) || key.startsWith("appliedRule."),
      };
    },
  );

  function save(eventData: React.FormEvent<HTMLFormElement>) {
    eventData.preventDefault();
    if (result.status === "error") return;
    const data = new FormData(eventData.currentTarget);
    const description = String(data.get("scenario-name") ?? "").trim();
    if (!description) {
      setError("Enter a scenario name.");
      return;
    }
    const outcome: Record<string, unknown> = {};
    for (const field of fields) {
      const input = String(data.get(field.inputId) ?? "");
      const selectedValue = selectedValues[field.inputId];
      try {
        switch (field.type) {
          case "enum": {
            const option =
              field.options[
                selectedValue === undefined
                  ? field.selectedOption
                  : Number(selectedValue)
              ];
            if (!option) throw new Error();
            outcome[field.key] = option.value;
            break;
          }
          case "boolean":
            outcome[field.key] =
              selectedValue === undefined
                ? field.value
                : selectedValue === "true";
            break;
          case "number":
            if (!input.trim() || !Number.isFinite(Number(input)))
              throw new Error();
            outcome[field.key] = Number(input);
            break;
          case "json":
            outcome[field.key] = stripForbiddenKeys(JSON.parse(input));
            break;
          default:
            outcome[field.key] = input;
        }
      } catch {
        setError(`Enter a valid expected value for ${field.label}.`);
        return;
      }
    }

    const slug = description
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    const baseId = `scenario-${slug || "custom"}`;
    const existingIds = new Set(
      doc.contract.conformanceVectors.map((vector) => vector.id),
    );
    let vectorId = baseId;
    for (let count = 2; existingIds.has(vectorId); count += 1)
      vectorId = `${baseId}-${count}`;
    onSubmit({
      id: vectorId,
      description,
      snapshot: stripForbiddenKeys(snapshot),
      clock: result.trace.clock,
      ...(currentState ? { currentState } : {}),
      ...(event ? { event } : {}),
      expected: {
        status: result.status,
        finalState: result.finalState,
        exitPort: result.exitPort,
        outcome,
      },
    });
  }

  function renderField(field: (typeof fields)[number]) {
    return (
      <div key={field.key} className="space-y-1">
        <Label htmlFor={field.inputId}>{field.label}</Label>
        {field.type === "enum" ? (
          <Select
            id={field.inputId}
            value={
              selectedValues[field.inputId] ?? String(field.selectedOption)
            }
            onValueChange={(value) =>
              setSelectedValues((previous) => ({
                ...previous,
                [field.inputId]: value,
              }))
            }
          >
            {field.options.map((option, index) => (
              <option key={canonicalizeJson(option.value)} value={index}>
                {option.label}
              </option>
            ))}
          </Select>
        ) : field.type === "boolean" ? (
          <Select
            id={field.inputId}
            value={selectedValues[field.inputId] ?? String(field.value)}
            onValueChange={(value) =>
              setSelectedValues((previous) => ({
                ...previous,
                [field.inputId]: value,
              }))
            }
          >
            <option value="true">Yes</option>
            <option value="false">No</option>
          </Select>
        ) : field.type === "json" ? (
          <Textarea
            id={field.inputId}
            name={field.inputId}
            rows={2}
            defaultValue={JSON.stringify(field.value)}
            required
          />
        ) : (
          <Input
            id={field.inputId}
            name={field.inputId}
            type={field.type === "number" ? "number" : "text"}
            step={field.type === "number" ? "any" : undefined}
            required={field.type === "number"}
            defaultValue={String(field.value)}
          />
        )}
      </div>
    );
  }

  const technicalFields = fields.filter((field) => field.technical);
  return (
    <form onSubmit={save} className="mt-2 space-y-3 rounded-md border p-3">
      <div className="space-y-1">
        <Label htmlFor={`${id}-name`}>Scenario name</Label>
        <Input id={`${id}-name`} name="scenario-name" required />
      </div>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Expected outcome</legend>
        <p className="text-xs text-muted-foreground">
          Current inputs and evaluation date are captured. Review the expected
          values filled in from this run.
        </p>
        {fields.filter((field) => !field.technical).map(renderField)}
        {technicalFields.length > 0 && (
          <details>
            <summary className="cursor-pointer text-xs font-medium">
              Technical details
            </summary>
            <div className="mt-2 space-y-2">
              {technicalFields.map(renderField)}
            </div>
          </details>
        )}
      </fieldset>
      {error && (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
      <Button type="submit" size="sm">
        Add to draft
      </Button>
    </form>
  );
}

interface RawSnapshotJsonEditorProps {
  title: string;
  data: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  onJsonErrorChange: (err: string | null) => void;
}

function RawSnapshotJsonEditor({
  title,
  data,
  onChange,
  onJsonErrorChange,
}: RawSnapshotJsonEditorProps): React.JSX.Element {
  const id = React.useId();
  const serialized = React.useMemo(() => JSON.stringify(data, null, 2), [data]);
  const [rawJson, setRawJson] = React.useState(serialized);
  const [jsonError, setJsonError] = React.useState<string | null>(null);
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
    setRawJson(serialized);
    setJsonError(null);
    onJsonErrorChange(null);
  }, [serialized, onJsonErrorChange]);

  const commitJsonText = (text: string, formatOnValid: boolean) => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        const msg = "Must be a JSON object";
        setJsonError(msg);
        onJsonErrorChange(msg);
        return;
      }
      const sanitized = stripForbiddenKeys(parsed as Record<string, unknown>);
      const nextSerialized = JSON.stringify(sanitized, null, 2);
      lastCommittedSerializedRef.current = nextSerialized;
      setJsonError(null);
      onJsonErrorChange(null);
      if (formatOnValid) setRawJson(nextSerialized);
      onChange(sanitized);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid JSON";
      setJsonError(msg);
      onJsonErrorChange(msg);
    }
  };

  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-border p-2.5">
      <Label htmlFor={`${id}-json`} className="text-xs font-semibold">
        {title}
      </Label>
      <Textarea
        id={`${id}-json`}
        aria-label={`${title} JSON`}
        aria-invalid={jsonError ? true : undefined}
        aria-describedby={jsonError ? `${id}-json-error` : undefined}
        rows={4}
        value={rawJson}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onChange={(e) => {
          const text = e.target.value;
          setRawJson(text);
          commitJsonText(text, false);
        }}
        onBlur={(e) => {
          focusedRef.current = false;
          commitJsonText(e.target.value, true);
        }}
        className="font-mono text-[11px]"
      />
      {jsonError && (
        <Alert id={`${id}-json-error`} variant="destructive">
          <CircleAlert aria-hidden="true" />
          <AlertTitle>Invalid snapshot JSON</AlertTitle>
          <AlertDescription>
            <p className="break-words">{jsonError}</p>
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

// ============================================================================
// Main PlaygroundDrawer Component
// ============================================================================

export interface PlaygroundDrawerProps {
  doc: LogicDocument;
  catalog: FactCatalog;
  subflows?: LogicStudioProps["subflows"];
  snapshot: FactSnapshot;
  onChangeSnapshot: (next: FactSnapshot) => void;
  evaluationResult: EvaluationResult | null;
  onEvaluationResult: (result: EvaluationResult) => void;
  bulkResult: BulkRunResult | null;
  onBulkResult: (result: BulkRunResult) => void;
  onSelectState?: (stateId: string) => void;
  onLoadRealSnapshot?: LogicStudioProps["onLoadRealSnapshot"];
  onVerifyApiParity?: LogicStudioProps["onVerifyApiParity"];
  clock?: { nowIso: string; timezone: string };
  onChangeClock?: (clock: { nowIso: string; timezone: string }) => void;
  baselineSnapshot?: FactSnapshot | null;
  baselineLabel?: string;
  onValidationChange?: (state: {
    invalidFactIds: string[];
    hasInvalidInputs: boolean;
  }) => void;
  advancedMode?: boolean;
  defaultTab?: "playground" | "coverage";
  onOpenSubflow?: (flowId: string, version?: string) => void;
  activeScenarioKey?: string;
  onSelectScenario?: (selection: string) => void;
  onSaveScenario?: (vector: ConformanceVector) => void;
  className?: string;
}

/**
 * Interactive Playground & Bulk Test Coverage panel with Today-default simulated clock,
 * reader-grouped typed input editors with strict validation, "Your edits" diff & A/B
 * baseline impact comparison, DateTimeline swimlanes, UnifiedStepOutcomeTable,
 * coverage heatmaps, and API parity checks.
 */
export function PlaygroundDrawer({
  doc,
  catalog,
  subflows,
  snapshot,
  onChangeSnapshot,
  evaluationResult,
  onEvaluationResult,
  bulkResult,
  onBulkResult,
  onSelectState,
  onLoadRealSnapshot,
  onVerifyApiParity,
  clock: controlledClock,
  onChangeClock,
  baselineSnapshot,
  baselineLabel = "Baseline",
  onValidationChange,
  advancedMode = false,
  defaultTab = "playground",
  onOpenSubflow,
  activeScenarioKey,
  onSelectScenario,
  onSaveScenario,
  className,
}: PlaygroundDrawerProps): React.JSX.Element {
  const uid = React.useId();
  const [activeTab, setActiveTab] = React.useState<"playground" | "coverage">(
    defaultTab,
  );

  const docDefaultTimezone = normalizeTimezoneForDisplay(
    doc.timezone ?? catalog.defaultTimezone,
    "UTC",
  );
  const [internalClock, setInternalClock] = React.useState<{
    nowIso: string;
    timezone: string;
  }>(() => getRealTodayClock(docDefaultTimezone));

  const prevDocTimezoneRef = React.useRef(docDefaultTimezone);
  React.useEffect(() => {
    if (prevDocTimezoneRef.current !== docDefaultTimezone) {
      prevDocTimezoneRef.current = docDefaultTimezone;
      if (!controlledClock) {
        setInternalClock((prev) => ({
          ...prev,
          timezone: docDefaultTimezone,
        }));
      }
    }
  }, [docDefaultTimezone, controlledClock]);

  const activeClock = controlledClock ?? internalClock;
  const nowIso = activeClock.nowIso;
  const timezone = normalizeTimezoneForDisplay(activeClock.timezone, "UTC");
  const resolvedClock = React.useMemo(
    () => ({ nowIso, timezone }),
    [nowIso, timezone],
  );

  const updateClock = React.useCallback(
    (next: { nowIso: string; timezone: string }) => {
      if (!controlledClock) {
        setInternalClock(next);
      }
      onChangeClock?.(next);
    },
    [controlledClock, onChangeClock],
  );

  const externalVector = activeScenarioKey?.startsWith("vector:")
    ? doc.contract.conformanceVectors[Number(activeScenarioKey.slice(7))]
    : undefined;
  const [pendingScenarioClock, setPendingScenarioClock] = React.useState(() =>
    scenarioClockPrompt(
      externalVector?.clock,
      resolvedClock,
      docDefaultTimezone,
    ),
  );
  const [currentState, setCurrentState] = React.useState(
    externalVector?.currentState ?? "",
  );
  React.useEffect(() => {
    if (currentState && !Object.hasOwn(doc.logic.states, currentState)) {
      setCurrentState("");
    }
  }, [currentState, doc.logic.states]);

  const [eventName, setEventName] = React.useState(externalVector?.event ?? "");
  const [allowStubs, setAllowStubs] = React.useState(true);
  const [scenario, setScenario] = React.useState(activeScenarioKey ?? "");
  const [scenarioError, setScenarioError] = React.useState<string | null>(null);
  const [authoringKey, setAuthoringKey] = React.useState<string | null>(null);

  const previousHostSelection = React.useRef({
    docId: doc.id,
    key: activeScenarioKey,
  });
  React.useEffect(() => {
    const previous = previousHostSelection.current;
    const changedDoc = previous.docId !== doc.id;
    if (!changedDoc && previous.key === activeScenarioKey) return;
    previousHostSelection.current = { docId: doc.id, key: activeScenarioKey };
    if (
      activeScenarioKey === undefined ||
      (!changedDoc && scenario === activeScenarioKey)
    )
      return;
    setScenario(activeScenarioKey);
    setCurrentState(externalVector?.currentState ?? "");
    setEventName(externalVector?.event ?? "");
    setPendingScenarioClock(
      scenarioClockPrompt(
        externalVector?.clock,
        resolvedClock,
        docDefaultTimezone,
      ),
    );
  }, [
    activeScenarioKey,
    doc.id,
    docDefaultTimezone,
    externalVector,
    resolvedClock,
    scenario,
  ]);

  const currentFingerprint = React.useMemo(
    () =>
      computePlaygroundFingerprint({
        snapshot,
        clockNowIso: nowIso,
        logicHash: doc.contract.logicHash,
        timezone,
        currentState,
        eventName,
        allowStubs,
      }),
    [
      snapshot,
      nowIso,
      doc.contract.logicHash,
      timezone,
      currentState,
      eventName,
      allowStubs,
    ],
  );
  const [lastEvaluatedFingerprint, setLastEvaluatedFingerprint] =
    React.useState<string>(() => currentFingerprint);
  const prevEvalResultRef = React.useRef<EvaluationResult | null>(
    evaluationResult,
  );
  const docKey = `${doc.id}:${doc.contract.logicHash}`;
  const scenarioAuthorKey = `${docKey}:${currentFingerprint}`;
  const authoringScenario = authoringKey === scenarioAuthorKey;
  const prevDocKeyRef = React.useRef<string>(docKey);

  React.useEffect(() => {
    const docChanged = prevDocKeyRef.current !== docKey;
    const evalChanged =
      evaluationResult !== prevEvalResultRef.current &&
      evaluationResult !== null;
    if (docChanged || evalChanged) {
      prevDocKeyRef.current = docKey;
      prevEvalResultRef.current = evaluationResult;
      setLastEvaluatedFingerprint(currentFingerprint);
    }
  }, [docKey, evaluationResult, currentFingerprint]);

  // Local baseline snapshot if host didn't pass `baselineSnapshot`
  const [localBaselineSnapshot, setLocalBaselineSnapshot] =
    React.useState<FactSnapshot>(() => ({
      db: stripForbiddenKeys(snapshot.db),
      req: stripForbiddenKeys(snapshot.req),
    }));
  const prevDocIdRef = React.useRef(doc.id);
  React.useEffect(() => {
    if (prevDocIdRef.current !== doc.id) {
      prevDocIdRef.current = doc.id;
      setLocalBaselineSnapshot({
        db: stripForbiddenKeys(snapshot.db),
        req: stripForbiddenKeys(snapshot.req),
      });
    }
  }, [doc.id, snapshot]);

  const effectiveBaseline = baselineSnapshot ?? localBaselineSnapshot;

  // Input editor state (drafts, bad native date inputs, raw ISO overrides, pinned focus/edits)
  const [rawDrafts, setRawDrafts] = React.useState<Record<string, string>>({});
  const [badNativeDateFactIds, setBadNativeDateFactIds] = React.useState<
    Set<string>
  >(() => new Set());
  const [rawDateModeIds, setRawDateModeIds] = React.useState<Set<string>>(
    () => new Set(),
  );
  const [focusedFactId, setFocusedFactId] = React.useState<string | null>(null);
  const [pinnedFactIds, setPinnedFactIds] = React.useState<Set<string>>(
    () => new Set(),
  );
  const [inputFilterMode, setInputFilterMode] = React.useState<
    "active" | "all"
  >("all");
  const [inputSearch, setInputSearch] = React.useState("");
  const [dbJsonError, setDbJsonError] = React.useState<string | null>(null);
  const [reqJsonError, setReqJsonError] = React.useState<string | null>(null);

  const entityKeys = React.useMemo(
    () => discoverEntityKeys(catalog),
    [catalog],
  );
  const [entityIds, setEntityIds] = React.useState<Record<string, string>>(() =>
    Object.fromEntries(
      entityKeys.filter((k) => !isForbiddenObjectKey(k)).map((k) => [k, "1"]),
    ),
  );
  React.useEffect(() => {
    setEntityIds((prev) => {
      const next: Record<string, string> = {};
      let changed = Object.keys(prev).length !== entityKeys.length;
      for (const k of entityKeys) {
        if (isForbiddenObjectKey(k)) continue;
        if (Object.hasOwn(prev, k)) {
          next[k] = prev[k] ?? "1";
        } else {
          next[k] = "1";
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [entityKeys]);

  const [loadingSnapshot, setLoadingSnapshot] = React.useState(false);
  const [snapshotLoadError, setSnapshotLoadError] = React.useState<
    string | null
  >(null);

  const [strategy, setStrategy] = React.useState<BulkStrategyOption>("hybrid");
  const [bulkError, setBulkError] = React.useState<string | null>(null);
  const [bulkRunning, setBulkRunning] = React.useState(false);
  const [bulkProgress, setBulkProgress] =
    React.useState<BulkSuiteProgress | null>(null);
  const bulkAbortRef = React.useRef<AbortController | null>(null);
  React.useEffect(() => {
    return () => {
      bulkAbortRef.current?.abort();
    };
  }, []);
  const [parity, setParity] = React.useState<{
    logicHash: string;
    report?: ParityCheckReport;
    error?: string;
  } | null>(null);
  const [verifyingParity, setVerifyingParity] = React.useState(false);
  const currentParity =
    parity?.logicHash === doc.contract.logicHash ? parity : null;
  const parityReport = currentParity?.report;
  const parityError = currentParity?.error;

  const contract = React.useMemo(
    () => summarizeFlowContract(doc, catalog, subflows),
    [doc, catalog, subflows],
  );
  const manifest = React.useMemo(
    () =>
      extractCompositeFactManifest(
        doc,
        catalog,
        subflows,
        evaluationResult?.trace,
      ),
    [doc, catalog, subflows, evaluationResult?.trace],
  );

  // Scoped cleanly to this flow/step's inputs (never unrelated parent facts)
  const allFlowInputIds = React.useMemo(() => {
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const id of [...manifest.allFactIds, ...doc.interface.inputs]) {
      if (factNamespaceOf(id) === "derived" || seen.has(id)) continue;
      seen.add(id);
      ordered.push(id);
    }
    return ordered;
  }, [manifest.allFactIds, doc.interface.inputs]);

  const activeInputIds = React.useMemo(() => {
    if (manifest.activePathFactIds.length > 0) {
      return manifest.activePathFactIds.filter(
        (id) => factNamespaceOf(id) !== "derived",
      );
    }
    return allFlowInputIds.filter((id) => {
      const entry = resolveSnapshotFactEntry(snapshot, id);
      return entry.exists && entry.value !== undefined;
    });
  }, [manifest.activePathFactIds, allFlowInputIds, snapshot]);

  // Strict client-side input validation
  const combinedJsonError = dbJsonError ?? reqJsonError;
  const validationIssues = React.useMemo(
    () =>
      validateFactInputs({
        snapshot,
        factIds: allFlowInputIds,
        catalog,
        rawDrafts,
        badNativeDateFactIds,
        jsonErrorMessage: combinedJsonError,
      }),
    [
      snapshot,
      allFlowInputIds,
      catalog,
      rawDrafts,
      badNativeDateFactIds,
      combinedJsonError,
    ],
  );

  const issuesByFactId = React.useMemo(() => {
    const map = new Map<string, FactValidationIssue>();
    for (const issue of validationIssues) {
      if (!map.has(issue.factId)) map.set(issue.factId, issue);
    }
    return map;
  }, [validationIssues]);

  const invalidFactIds = React.useMemo(
    () => validationIssues.map((i) => i.factId),
    [validationIssues],
  );
  const hasInvalidInputs = invalidFactIds.length > 0;

  const prevValidationSigRef = React.useRef<string>("");
  React.useEffect(() => {
    const sig = invalidFactIds.join("|");
    if (sig !== prevValidationSigRef.current) {
      prevValidationSigRef.current = sig;
      onValidationChange?.({ invalidFactIds, hasInvalidInputs });
    }
  }, [invalidFactIds, hasInvalidInputs, onValidationChange]);

  const clockSimulated = isClockSimulated(nowIso, timezone);
  const simulatedShortDate = clockSimulated
    ? formatShortCalendarDate(nowIso, timezone)
    : null;

  const synthesizedScenarios = React.useMemo(() => {
    try {
      return synthesizeRuleCoverageScenarios(doc, catalog, {
        nowIso,
        subflows,
      });
    } catch {
      return [];
    }
  }, [doc, catalog, nowIso, subflows]);

  const selectedVector = React.useMemo<ConformanceVector | null>(() => {
    if (scenario.startsWith("vector:")) {
      return doc.contract.conformanceVectors[Number(scenario.slice(7))] ?? null;
    }
    if (scenario.startsWith("synth:")) {
      const synthId = scenario.slice(6);
      return synthesizedScenarios.find((s) => s.id === synthId)?.vector ?? null;
    }
    return null;
  }, [scenario, doc.contract.conformanceVectors, synthesizedScenarios]);

  const isScenarioUnmodified = React.useMemo(() => {
    if (!selectedVector) return false;
    return (
      canonicalizeJson(stripForbiddenKeys(snapshot.db)) ===
        canonicalizeJson(stripForbiddenKeys(selectedVector.snapshot.db)) &&
      canonicalizeJson(stripForbiddenKeys(snapshot.req)) ===
        canonicalizeJson(stripForbiddenKeys(selectedVector.snapshot.req))
    );
  }, [selectedVector, snapshot]);

  const scenarioComparison = React.useMemo(() => {
    if (
      !evaluationResult ||
      !isScenarioUnmodified ||
      !selectedVector?.expected?.outcome
    ) {
      return null;
    }
    return compareExpectedOutcome(
      selectedVector.expected.outcome,
      evaluationResult.outcome,
    );
  }, [evaluationResult, isScenarioUnmodified, selectedVector]);

  const pinFact = (factId: string) => {
    setPinnedFactIds((prev) => {
      if (prev.has(factId)) return prev;
      const next = new Set(prev);
      next.add(factId);
      return next;
    });
  };

  const resetValidationDrafts = () => {
    setRawDrafts({});
    setBadNativeDateFactIds(new Set());
  };

  const evaluateHydratedSnapshot = (params: {
    nextSnap: FactSnapshot;
    nextCurrentState: string;
    nextEventName: string;
  }) => {
    const hydratedFingerprint = computePlaygroundFingerprint({
      snapshot: params.nextSnap,
      clockNowIso: nowIso,
      logicHash: doc.contract.logicHash,
      timezone,
      currentState: params.nextCurrentState,
      eventName: params.nextEventName,
      allowStubs,
    });
    const issues = validateFactInputs({
      snapshot: params.nextSnap,
      factIds: allFlowInputIds,
      catalog,
      rawDrafts: {},
      badNativeDateFactIds: new Set(),
      jsonErrorMessage: null,
    });
    if (issues.length === 0) {
      const res = evaluateFlow(
        doc,
        {
          snapshot: params.nextSnap,
          clock: activeClock,
          subflows,
          currentState: params.nextCurrentState || undefined,
          event: params.nextEventName.trim() || undefined,
          allowStubs,
        },
        catalog,
      );
      prevEvalResultRef.current = res;
      onEvaluationResult(res);
      setLastEvaluatedFingerprint(hydratedFingerprint);
    } else {
      setLastEvaluatedFingerprint(hydratedFingerprint);
    }
  };

  const loadScenario = (value: string) => {
    setScenario(value);
    setScenarioError(null);
    if (!value) {
      setPendingScenarioClock(null);
      onSelectScenario?.(value);
      return;
    }
    try {
      const vector = value.startsWith("vector:")
        ? doc.contract.conformanceVectors[Number(value.slice(7))]
        : value.startsWith("synth:")
          ? synthesizedScenarios.find((s) => s.id === value.slice(6))?.vector
          : undefined;
      const generated =
        value === "generated"
          ? generateBulkTestCases(doc, catalog, {
              strategy: "cartesian",
              bounded: true,
              cartesianLimit: 1,
              fuzzSeed: 1,
              fuzzCount: 0,
              anchorClock: activeClock,
            })[0]
          : undefined;
      const selected = vector ?? generated;
      if (!selected) {
        throw new Error("No case could be generated for this contract.");
      }
      if (value.startsWith("vector:")) onSelectScenario?.(value);
      const nextSnap: FactSnapshot = {
        db: stripForbiddenKeys(selected.snapshot.db),
        req: stripForbiddenKeys(selected.snapshot.req),
      };
      const nextCurrentState = vector?.currentState ?? "";
      const nextEventName = vector?.event ?? "";
      resetValidationDrafts();
      setLocalBaselineSnapshot(nextSnap);
      onChangeSnapshot(nextSnap);
      setCurrentState(nextCurrentState);
      setEventName(nextEventName);
      evaluateHydratedSnapshot({
        nextSnap,
        nextCurrentState,
        nextEventName,
      });

      setPendingScenarioClock(
        scenarioClockPrompt(selected.clock, resolvedClock, docDefaultTimezone),
      );
    } catch (error) {
      setScenarioError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleLoadExampleInputs = () => {
    try {
      const generated = generateExampleSnapshot(doc, catalog, {
        subflows,
        anchorClock: activeClock,
      });
      const nextSnap: FactSnapshot = {
        db: stripForbiddenKeys(generated.snapshot.db),
        req: stripForbiddenKeys(generated.snapshot.req),
      };
      resetValidationDrafts();
      setLocalBaselineSnapshot(nextSnap);
      onChangeSnapshot(nextSnap);
      setScenario("");
      onSelectScenario?.("");
      setPendingScenarioClock(null);
      evaluateHydratedSnapshot({
        nextSnap,
        nextCurrentState: currentState,
        nextEventName: eventName,
      });
      toast.success("Example inputs loaded");
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not generate example inputs",
      );
    }
  };

  const handleRunEvaluation = () => {
    if (hasInvalidInputs) return;
    const res = evaluateFlow(
      doc,
      {
        snapshot,
        clock: activeClock,
        subflows,
        currentState: currentState || undefined,
        event: eventName.trim() || undefined,
        allowStubs,
      },
      catalog,
    );
    prevEvalResultRef.current = res;
    onEvaluationResult(res);
    setLastEvaluatedFingerprint(currentFingerprint);
    setActiveTab("playground");
  };

  const handleRunBulk = async (includeSynthesizedRuleScenarios = false) => {
    bulkAbortRef.current?.abort();
    const controller = new AbortController();
    bulkAbortRef.current = controller;
    setBulkRunning(true);
    setBulkError(null);
    setBulkProgress({ completed: 0, total: 0, phase: "generating" });
    setActiveTab("coverage");

    try {
      const res = await runBulkSuiteAsync(
        doc,
        catalog,
        {
          strategy,
          anchorClock: activeClock,
        },
        {
          subflows,
          includeSynthesizedRuleScenarios,
          signal: controller.signal,
          onProgress: (progress) => {
            if (!controller.signal.aborted) {
              setBulkProgress(progress);
            }
          },
        },
      );
      if (!controller.signal.aborted) {
        onBulkResult(res);
      }
    } catch (err) {
      if (
        !(err instanceof BulkSuiteAbortedError) &&
        !controller.signal.aborted
      ) {
        setBulkError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (bulkAbortRef.current === controller) {
        bulkAbortRef.current = null;
        setBulkRunning(false);
      }
    }
  };

  const handleLoadSnapshot = async () => {
    if (!onLoadRealSnapshot || loadingSnapshot) return;
    setLoadingSnapshot(true);
    setSnapshotLoadError(null);
    try {
      const coerced: Record<string, string | number> = {};
      for (const [k, raw] of Object.entries(entityIds)) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        coerced[k] = trimmed;
      }
      const loaded = await onLoadRealSnapshot(coerced);
      const nextSnap: FactSnapshot = {
        db: stripForbiddenKeys(loaded.db),
        req: stripForbiddenKeys(loaded.req),
      };
      resetValidationDrafts();
      setLocalBaselineSnapshot(nextSnap);
      onChangeSnapshot(loaded);
      evaluateHydratedSnapshot({
        nextSnap,
        nextCurrentState: currentState,
        nextEventName: eventName,
      });
      toast.success("Snapshot loaded");
    } catch (err) {
      setSnapshotLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingSnapshot(false);
    }
  };

  const handleVerifyParity = async () => {
    if (!onVerifyApiParity || verifyingParity) return;
    setVerifyingParity(true);
    setParity(null);
    const logicHash = doc.contract.logicHash;
    try {
      const report = await onVerifyApiParity(doc);
      setParity({ logicHash, report });
    } catch (err) {
      setParity({
        logicHash,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setVerifyingParity(false);
    }
  };

  // Diffs & Baseline A/B impact
  const snapshotDiffs = React.useMemo(
    () =>
      diffSnapshots({
        baseline: effectiveBaseline,
        current: snapshot,
        currentScopeFactIds: allFlowInputIds,
        catalog,
        timezone,
      }),
    [effectiveBaseline, snapshot, allFlowInputIds, catalog, timezone],
  );

  const stepRows = React.useMemo(
    () =>
      hasInvalidInputs || !evaluationResult
        ? []
        : extractUnifiedStepRows({
            doc,
            catalog,
            subflows,
            snapshot,
            evaluationResult,
            clock: resolvedClock,
            contractSummary: contract,
          }),
    [
      hasInvalidInputs,
      evaluationResult,
      doc,
      catalog,
      subflows,
      snapshot,
      resolvedClock,
      contract,
    ],
  );

  const baselineResult = React.useMemo(() => {
    if (
      hasInvalidInputs ||
      !evaluationResult ||
      snapshotDiffs.allDiffs.length === 0
    ) {
      return null;
    }
    try {
      return evaluateFlow(
        doc,
        {
          snapshot: effectiveBaseline,
          clock: activeClock,
          subflows,
          currentState: currentState || undefined,
          event: eventName.trim() || undefined,
          allowStubs,
        },
        catalog,
      );
    } catch {
      return null;
    }
  }, [
    hasInvalidInputs,
    evaluationResult,
    snapshotDiffs.allDiffs.length,
    doc,
    effectiveBaseline,
    activeClock,
    subflows,
    currentState,
    eventName,
    allowStubs,
    catalog,
  ]);

  const baselineStepRows = React.useMemo(
    () =>
      baselineResult
        ? extractUnifiedStepRows({
            doc,
            catalog,
            subflows,
            snapshot: effectiveBaseline,
            evaluationResult: baselineResult,
            clock: resolvedClock,
            contractSummary: contract,
          })
        : [],
    [
      baselineResult,
      doc,
      catalog,
      subflows,
      effectiveBaseline,
      resolvedClock,
      contract,
    ],
  );

  const outcomeImpacts = React.useMemo(
    () =>
      baselineResult && evaluationResult
        ? diffOutcomeImpacts({
            beforeSteps: baselineStepRows,
            afterSteps: stepRows,
            primaryOutputs: contract.primaryOutputs,
            beforeOutcome: baselineResult.outcome,
            afterOutcome: evaluationResult.outcome,
            doc,
            catalog,
            timezone,
          })
        : [],
    [
      baselineResult,
      evaluationResult,
      baselineStepRows,
      stepRows,
      contract.primaryOutputs,
      doc,
      catalog,
      timezone,
    ],
  );

  // Partition outcomes into primary vs legacy vs diagnostic
  const { primaryOutcomeEntries, legacyOutcomeEntries } = React.useMemo(() => {
    const primary: Array<{
      key: string;
      label: string;
      value: unknown;
      meta?: OutputFieldSummary;
    }> = [];
    const legacy: Array<{
      key: string;
      label: string;
      value: unknown;
      legacyNote?: string;
    }> = [];

    if (!evaluationResult) {
      return { primaryOutcomeEntries: primary, legacyOutcomeEntries: legacy };
    }

    const byKey = new Map<string, OutputFieldSummary>();
    for (const out of contract.outputs) {
      byKey.set(out.key, out);
    }

    const handled = new Set<string>();
    for (const out of contract.primaryOutputs) {
      if (Object.hasOwn(evaluationResult.outcome, out.key)) {
        handled.add(out.key);
        primary.push({
          key: out.key,
          label: formatOutputLabel(out.key, doc, catalog, out.label),
          value: evaluationResult.outcome[out.key],
          meta: out,
        });
      }
    }
    for (const out of contract.legacyOutputs) {
      if (Object.hasOwn(evaluationResult.outcome, out.key)) {
        handled.add(out.key);
        legacy.push({
          key: out.key,
          label: formatOutputLabel(out.key, doc, catalog, out.label),
          value: evaluationResult.outcome[out.key],
          legacyNote: out.legacyNote,
        });
      }
    }

    for (const [key, value] of Object.entries(evaluationResult.outcome)) {
      if (handled.has(key)) continue;
      const meta = byKey.get(key);
      if (meta?.audience === "diagnostic" || key.startsWith("appliedRule.")) {
        continue;
      }
      if (
        meta?.audience === "legacy" ||
        catalog.facts[key]?.audience === "legacy"
      ) {
        legacy.push({
          key,
          label: formatOutputLabel(key, doc, catalog, meta?.label),
          value,
          legacyNote: meta?.legacyNote ?? catalog.facts[key]?.legacyNote,
        });
        continue;
      }
      primary.push({
        key,
        label: formatOutputLabel(key, doc, catalog, meta?.label),
        value,
        meta,
      });
    }

    return { primaryOutcomeEntries: primary, legacyOutcomeEntries: legacy };
  }, [evaluationResult, contract, catalog, doc]);

  const hasDateOutputs = React.useMemo(
    () =>
      contract.primaryOutputs.some((o) => o.valueType === "date") ||
      stepRows.some((r) => r.primaryIsDate || r.anchorLink !== null) ||
      primaryOutcomeEntries.some(
        (entry) => formatDeadlineCountdown(entry.value, activeClock) !== null,
      ),
    [contract.primaryOutputs, stepRows, primaryOutcomeEntries, activeClock],
  );

  const primaryNoun = inferPrimaryOutcomeNoun(
    contract.primaryOutputs,
    hasDateOutputs,
  );

  // Filter & group inputs cleanly without DB/Request jargon
  const activeSet = React.useMemo(
    () => new Set(activeInputIds),
    [activeInputIds],
  );

  const visibleFactIds = React.useMemo(() => {
    const query = inputSearch.trim().toLowerCase();
    return allFlowInputIds.filter((factId) => {
      const isPinned =
        focusedFactId === factId ||
        pinnedFactIds.has(factId) ||
        issuesByFactId.has(factId);
      if (inputFilterMode === "active" && !activeSet.has(factId) && !isPinned) {
        return false;
      }
      if (!query) return true;
      const label = formatFactLabel(factId, catalog).toLowerCase();
      return label.includes(query) || factId.toLowerCase().includes(query);
    });
  }, [
    allFlowInputIds,
    inputSearch,
    focusedFactId,
    pinnedFactIds,
    issuesByFactId,
    inputFilterMode,
    activeSet,
    catalog,
  ]);

  const groupedInputs = React.useMemo(() => {
    const groups = new Map<string, string[]>();
    for (const factId of visibleFactIds) {
      const def = catalog.facts[factId];
      const rawGroup = def?.group?.trim();
      const readers = manifest.readersByFact[factId];
      const distinctReaderSteps = new Set(
        (readers ?? []).map((r) => r.flowName || r.stateLabel),
      );
      const groupName = rawGroup
        ? humanizeIdentifier(rawGroup)
        : distinctReaderSteps.size > 1
          ? "Shared across steps"
          : distinctReaderSteps.size === 1
            ? humanizeIdentifier([...distinctReaderSteps][0] ?? "Flow Inputs")
            : "Flow Inputs";
      const list = groups.get(groupName) ?? [];
      list.push(factId);
      groups.set(groupName, list);
    }
    return [...groups.entries()];
  }, [visibleFactIds, catalog, manifest.readersByFact]);

  const coverage = bulkResult?.coverage ?? null;
  const reachability = React.useMemo(
    () => (coverage ? reconcileCoverageReachability(doc, coverage) : null),
    [doc, coverage],
  );
  const staticallyUnreachableSet = React.useMemo(
    () => new Set(reachability?.staticallyUnreachableStates ?? []),
    [reachability],
  );
  const rowKeyToStateId = React.useMemo(() => {
    const map = new Map<string, string>();
    const counts = new Map<string, number>();
    for (const state of Object.values(doc.logic.states)) {
      if (state.kind !== "decisionTable") continue;
      for (const row of state.rows) {
        counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
      }
    }
    for (const [sid, state] of Object.entries(doc.logic.states)) {
      if (state.kind !== "decisionTable") continue;
      for (const row of state.rows) {
        const key = (counts.get(row.id) ?? 0) > 1 ? `${sid}:${row.id}` : row.id;
        map.set(key, sid);
        map.set(`${sid}:${row.id}`, sid);
      }
    }
    return map;
  }, [doc.logic.states]);
  const maxStateHit = coverage
    ? Math.max(1, ...Object.values(coverage.stateHits))
    : 1;
  const maxRowHit = coverage
    ? Math.max(1, ...Object.values(coverage.rowHits))
    : 1;

  const setSnapshotFact = (factId: string, nextValue: unknown) => {
    pinFact(factId);
    onChangeSnapshot(
      writeSnapshotFactValue(snapshot, factId, nextValue, catalog),
    );
  };

  return (
    <Card className={cn("overflow-hidden rounded-lg shadow-none", className)}>
      <Tabs
        value={activeTab}
        onValueChange={(value) => {
          if (value === "playground" || value === "coverage") {
            setActiveTab(value);
          }
        }}
      >
        <CardHeader className="border-b border-border bg-muted/25 px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Activity className="h-4 w-4 text-muted-foreground" />
              <CardTitle className="text-sm">
                Playground &amp; Contract Coverage
              </CardTitle>
              <TabsList
                aria-label="Test modes"
                className="h-auto min-h-9 w-fit max-w-full flex-wrap justify-start"
              >
                <TabsTrigger value="playground">
                  Time-Travel &amp; Trace
                </TabsTrigger>
                <TabsTrigger value="coverage">
                  Bulk Test &amp; Coverage
                  {coverage ? ` (${coverage.totalRuns})` : ""}
                </TabsTrigger>
              </TabsList>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                className="h-7 px-3 text-xs"
                disabled={hasInvalidInputs}
                onClick={handleRunEvaluation}
              >
                <Play className="mr-1 h-3.5 w-3.5" />
                Run Evaluation
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                disabled={bulkRunning}
                onClick={() => void handleRunBulk(false)}
              >
                <BarChart3 className="mr-1 h-3.5 w-3.5" />
                {bulkRunning ? "Running Bulk Suite..." : "Run Bulk Suite"}
              </Button>
              {bulkRunning && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs text-destructive"
                  aria-label="Cancel bulk suite"
                  title="Cancel bulk suite"
                  onClick={() => bulkAbortRef.current?.abort()}
                >
                  Cancel
                </Button>
              )}
              {onVerifyApiParity && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  disabled={verifyingParity}
                  onClick={() => void handleVerifyParity()}
                >
                  <ShieldCheck className="mr-1 h-3.5 w-3.5" />
                  {verifyingParity ? "Verifying..." : "Verify API Parity"}
                </Button>
              )}
            </div>
          </div>
        </CardHeader>

        <CardContent className="p-3">
          <TabsContent value="playground" className="mt-0">
            <div className="flex flex-col gap-4">
              {/* Scenario & Example Inputs Bar */}
              <div className="flex flex-wrap items-end justify-between gap-2 rounded-md border border-border p-3">
                <div className="flex flex-wrap items-end gap-2">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor={`${uid}-scenario`}>Test scenario</Label>
                    <Select
                      id={`${uid}-scenario`}
                      value={scenario}
                      onChange={(e) => loadScenario(e.target.value)}
                    >
                      <option value="">Custom inputs</option>
                      {doc.contract.conformanceVectors.length > 0 && (
                        <optgroup label="Saved scenarios">
                          {doc.contract.conformanceVectors.map(
                            (vector, index) => (
                              <option
                                key={`${vector.id}-${index}`}
                                value={`vector:${index}`}
                              >
                                {vector.description || vector.id}
                              </option>
                            ),
                          )}
                        </optgroup>
                      )}
                      {synthesizedScenarios.length > 0 ? (
                        <optgroup label="Auto-generated rule scenarios">
                          {synthesizedScenarios.map((s) => (
                            <option key={s.id} value={`synth:${s.id}`}>
                              {s.title}
                            </option>
                          ))}
                        </optgroup>
                      ) : (
                        <option value="generated">
                          Generated contract case
                        </option>
                      )}
                    </Select>
                  </div>

                  {pendingScenarioClock && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-8 text-xs"
                      onClick={() => {
                        updateClock({
                          nowIso: pendingScenarioClock.nowIso,
                          timezone: pendingScenarioClock.timezone,
                        });
                        setPendingScenarioClock(null);
                      }}
                    >
                      Use scenario date ({pendingScenarioClock.label})
                    </Button>
                  )}

                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8 text-xs"
                    onClick={handleLoadExampleInputs}
                  >
                    <Sparkles className="mr-1 h-3.5 w-3.5" />
                    Load example inputs
                  </Button>
                </div>

                <p className="text-xs text-muted-foreground">
                  Clock stays on Today unless you pick a simulated date.
                </p>

                {scenarioError && (
                  <Alert variant="destructive" className="w-full">
                    <CircleAlert aria-hidden="true" />
                    <AlertDescription>{scenarioError}</AlertDescription>
                  </Alert>
                )}
              </div>

              {/* Clock & Time-Travel Controls */}
              <div className="flex flex-wrap items-end gap-2 rounded-md border border-border bg-muted/20 p-2.5">
                <div className="flex flex-col gap-1">
                  <Label
                    htmlFor={`${uid}-clock-date`}
                    className="flex items-center gap-1 text-[11px]"
                  >
                    <Clock className="h-3 w-3" />
                    Evaluation Date
                  </Label>
                  <Input
                    id={`${uid}-clock-date`}
                    type="date"
                    value={isoToDateInputValue(nowIso, timezone)}
                    onChange={(e) => {
                      const nextIso = dateInputValueToIso(
                        e.target.value,
                        timezone,
                      );
                      if (nextIso) {
                        updateClock({ nowIso: nextIso, timezone });
                      }
                    }}
                    className="h-8 w-40 text-xs"
                  />
                </div>

                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8 px-2 text-xs"
                    onClick={() =>
                      updateClock({
                        nowIso: shiftIsoByDays(nowIso, -7),
                        timezone,
                      })
                    }
                  >
                    -7d
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={!clockSimulated ? "default" : "outline"}
                    className="h-8 px-2.5 text-xs"
                    onClick={() => {
                      updateClock(getRealTodayClock(timezone));
                      setPendingScenarioClock(null);
                    }}
                  >
                    Today
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8 px-2 text-xs"
                    onClick={() =>
                      updateClock({
                        nowIso: shiftIsoByDays(nowIso, 7),
                        timezone,
                      })
                    }
                  >
                    +7d
                  </Button>
                </div>

                <div className="flex flex-col gap-1">
                  <Label htmlFor={`${uid}-tz`} className="text-[11px]">
                    Timezone
                  </Label>
                  <Select
                    id={`${uid}-tz`}
                    value={timezone}
                    onChange={(e) =>
                      updateClock({
                        nowIso,
                        timezone: e.target.value,
                      })
                    }
                    className={SELECT_CLASS}
                  >
                    {TIMEZONE_OPTIONS.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                    {!TIMEZONE_OPTIONS.some((t) => t === timezone) && (
                      <option value={timezone}>{timezone}</option>
                    )}
                  </Select>
                </div>

                {clockSimulated && simulatedShortDate && (
                  <div className="flex items-center gap-1.5 pb-0.5">
                    <Badge variant="warning" className="text-xs">
                      Simulated date: {simulatedShortDate}
                    </Badge>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      onClick={() => updateClock(getRealTodayClock(timezone))}
                    >
                      Use Today
                    </Button>
                  </div>
                )}

                {advancedMode && (
                  <div className="ml-auto flex flex-wrap items-end gap-2">
                    <div className="flex flex-col gap-1">
                      <Label htmlFor={`${uid}-now-iso`} className="text-[11px]">
                        Clock nowIso
                      </Label>
                      <Input
                        id={`${uid}-now-iso`}
                        value={nowIso}
                        onChange={(e) =>
                          updateClock({
                            nowIso: e.target.value,
                            timezone,
                          })
                        }
                        className="h-8 w-52 font-mono text-xs"
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <Label
                        htmlFor={`${uid}-cur-state`}
                        className="text-[11px]"
                      >
                        currentState
                      </Label>
                      <Select
                        id={`${uid}-cur-state`}
                        value={currentState}
                        onChange={(e) => setCurrentState(e.target.value)}
                        className={SELECT_CLASS}
                      >
                        <option value="">
                          (initial: {doc.logic.initialState})
                        </option>
                        {Object.keys(doc.logic.states).map((sid) => (
                          <option key={sid} value={sid}>
                            {sid}
                          </option>
                        ))}
                      </Select>
                    </div>

                    <div className="flex flex-col gap-1">
                      <Label htmlFor={`${uid}-event`} className="text-[11px]">
                        event
                      </Label>
                      <Input
                        id={`${uid}-event`}
                        value={eventName}
                        placeholder="Optional step event"
                        onChange={(e) => setEventName(e.target.value)}
                        className="h-8 w-36 font-mono text-xs"
                      />
                    </div>

                    <div className="flex items-center gap-1 pb-1">
                      <Switch
                        aria-label="Allow subflow stubs"
                        checked={allowStubs}
                        onCheckedChange={setAllowStubs}
                      />
                      <span className="text-[11px] text-muted-foreground">
                        Stubs
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {/* Validation Paused Notice OR Evaluation Results */}
              {hasInvalidInputs ? (
                <Alert variant="destructive">
                  <CircleAlert aria-hidden="true" />
                  <AlertTitle>
                    {pluralize(validationIssues.length, "invalid input")} — fix
                    to calculate
                  </AlertTitle>
                  <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      Results hidden while{" "}
                      {pluralize(validationIssues.length, "input")}{" "}
                      {validationIssues.length === 1 ? "has" : "have"} errors —
                      fix or reset the highlighted input(s) to calculate{" "}
                      {hasDateOutputs ? "deadlines" : "results"}.
                    </span>
                    {(Object.keys(rawDrafts).length > 0 ||
                      badNativeDateFactIds.size > 0) && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs"
                        onClick={resetValidationDrafts}
                      >
                        <RotateCcw className="mr-1 h-3 w-3" />
                        Reset invalid inputs
                      </Button>
                    )}
                  </AlertDescription>
                </Alert>
              ) : (
                <>
                  {evaluationResult &&
                    currentFingerprint !== lastEvaluatedFingerprint && (
                      <Alert variant="warning">
                        <CircleAlert aria-hidden="true" />
                        <AlertTitle>Showing the last run</AlertTitle>
                        <AlertDescription>
                          Inputs or the evaluation date changed. Click{" "}
                          <strong>Run Evaluation</strong> to refresh results.
                        </AlertDescription>
                      </Alert>
                    )}

                  {evaluationResult ? (
                    <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/10 p-3">
                      {/* Primary Outcome Cards */}
                      <Card className="shadow-none">
                        <CardHeader className="p-3 pb-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <CardTitle className="text-sm">Outcome</CardTitle>
                              {scenarioComparison && (
                                <Badge
                                  variant={
                                    scenarioComparison.passed
                                      ? "success"
                                      : "destructive"
                                  }
                                  className="text-xs"
                                >
                                  {scenarioComparison.passed ? "Pass" : "Fail"}
                                </Badge>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {primaryOutcomeEntries.length > 0 && (
                                <Badge variant="secondary" className="text-xs">
                                  {pluralize(
                                    primaryOutcomeEntries.length,
                                    primaryNoun,
                                  )}
                                </Badge>
                              )}
                              {clockSimulated && simulatedShortDate && (
                                <Badge variant="warning" className="text-xs">
                                  Simulated date: {simulatedShortDate}
                                </Badge>
                              )}
                            </div>
                          </div>
                        </CardHeader>
                        <CardContent className="p-3 pt-0">
                          {primaryOutcomeEntries.length > 0 ? (
                            <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                              {primaryOutcomeEntries.map((entry) => {
                                const countdown = formatDeadlineCountdown(
                                  entry.value,
                                  activeClock,
                                );
                                const expectedCheck =
                                  scenarioComparison &&
                                  Object.hasOwn(
                                    scenarioComparison.entries,
                                    entry.key,
                                  )
                                    ? scenarioComparison.entries[entry.key]
                                    : undefined;
                                return (
                                  <div
                                    key={entry.key}
                                    className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-background p-2.5"
                                  >
                                    <dt
                                      className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground"
                                      title={
                                        advancedMode
                                          ? `${entry.label} (${entry.key})`
                                          : entry.label
                                      }
                                    >
                                      <span className="break-words [overflow-wrap:anywhere]">
                                        {entry.label}
                                        {advancedMode && (
                                          <span className="ml-1 font-mono text-[10px]">
                                            ({entry.key})
                                          </span>
                                        )}
                                      </span>
                                      {expectedCheck && (
                                        <Badge
                                          variant={
                                            expectedCheck.passed
                                              ? "success"
                                              : "destructive"
                                          }
                                          className="px-1.5 py-0 text-[10px]"
                                        >
                                          {expectedCheck.passed
                                            ? "Pass"
                                            : "Fail"}
                                        </Badge>
                                      )}
                                    </dt>
                                    <dd className="flex flex-wrap items-center gap-2 break-words text-sm font-semibold">
                                      {countdown ? (
                                        <>
                                          <span
                                            className={cn(
                                              countdown.isOverdue &&
                                                "text-destructive",
                                            )}
                                          >
                                            {countdown.formattedDate}
                                          </span>
                                          <Badge
                                            variant={
                                              countdown.isOverdue
                                                ? "destructive"
                                                : countdown.isDueToday
                                                  ? "default"
                                                  : "secondary"
                                            }
                                            className="px-1.5 py-0 text-[10px]"
                                          >
                                            {countdown.relativeLabel}
                                          </Badge>
                                        </>
                                      ) : (
                                        <span>
                                          {formatOutcomeDisplayValue(
                                            entry.value,
                                            entry.key,
                                            doc,
                                            catalog,
                                            timezone,
                                          )}
                                        </span>
                                      )}
                                    </dd>
                                    {expectedCheck && !expectedCheck.passed && (
                                      <div className="text-[11px] font-medium text-destructive">
                                        Expected:{" "}
                                        {formatOutcomeDisplayValue(
                                          expectedCheck.expected,
                                          entry.key,
                                          doc,
                                          catalog,
                                          timezone,
                                        )}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </dl>
                          ) : (
                            <p className="text-sm text-muted-foreground">
                              No output fields were returned.
                            </p>
                          )}

                          {scenarioComparison &&
                            (() => {
                              const missingExpected = Object.entries(
                                scenarioComparison.entries,
                              ).filter(
                                ([key, check]) =>
                                  !check.passed &&
                                  !primaryOutcomeEntries.some(
                                    (e) => e.key === key,
                                  ) &&
                                  !legacyOutcomeEntries.some(
                                    (e) => e.key === key,
                                  ),
                              );
                              if (missingExpected.length === 0) return null;
                              return (
                                <div className="mt-2 space-y-1">
                                  {missingExpected.map(([key, check]) => (
                                    <div
                                      key={key}
                                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-destructive/40 bg-destructive/5 px-2.5 py-1.5 text-xs"
                                    >
                                      <span className="font-medium">
                                        {formatOutputLabel(key, doc, catalog)}
                                      </span>
                                      <div className="flex items-center gap-2">
                                        <span className="text-destructive">
                                          Expected:{" "}
                                          {formatOutcomeDisplayValue(
                                            check.expected,
                                            key,
                                            doc,
                                            catalog,
                                            timezone,
                                          )}
                                        </span>
                                        <Badge
                                          variant="destructive"
                                          className="px-1.5 py-0 text-[10px]"
                                        >
                                          Fail
                                        </Badge>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              );
                            })()}

                          {/* Separated Legacy System Values */}
                          {legacyOutcomeEntries.length > 0 && (
                            <Collapsible
                              key={`legacy-${String(advancedMode)}`}
                              defaultOpen={advancedMode}
                              className="mt-3 rounded-md border border-border bg-muted/20 p-2"
                            >
                              <CollapsibleTrigger asChild>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  className="h-auto w-full justify-between px-1 py-1 text-xs [&[data-state=open]>svg]:rotate-180"
                                >
                                  <span>
                                    Technical details (
                                    {legacyOutcomeEntries.length})
                                  </span>
                                  <ChevronDown aria-hidden="true" />
                                </Button>
                              </CollapsibleTrigger>
                              <CollapsibleContent className="mt-2 space-y-1.5">
                                {legacyOutcomeEntries.map((item) => (
                                  <div
                                    key={item.key}
                                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background px-2.5 py-1.5 text-xs"
                                  >
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="font-medium">
                                        {item.label}
                                      </span>
                                      {advancedMode && (
                                        <span className="font-mono text-[10px] text-muted-foreground">
                                          {item.key}
                                        </span>
                                      )}
                                      {item.legacyNote && (
                                        <Badge
                                          variant="outline"
                                          className="text-[10px]"
                                        >
                                          {item.legacyNote}
                                        </Badge>
                                      )}
                                    </div>
                                    <span className="font-medium">
                                      {formatOutcomeDisplayValue(
                                        item.value,
                                        item.key,
                                        doc,
                                        catalog,
                                        timezone,
                                      )}
                                    </span>
                                  </div>
                                ))}
                              </CollapsibleContent>
                            </Collapsible>
                          )}
                        </CardContent>
                      </Card>

                      {/* A/B Baseline Outcome Impact */}
                      {outcomeImpacts.length > 0 && (
                        <Card className="border-primary/30 shadow-none">
                          <CardHeader className="p-3 pb-2">
                            <div className="flex items-center justify-between gap-2">
                              <CardTitle className="text-sm">
                                Impact of your edits (vs {baselineLabel})
                              </CardTitle>
                              <Badge variant="info" className="text-xs">
                                {pluralize(outcomeImpacts.length, "change")}
                              </Badge>
                            </div>
                          </CardHeader>
                          <CardContent className="grid gap-2 p-3 pt-0 sm:grid-cols-2">
                            {outcomeImpacts.map((imp) => (
                              <div
                                key={imp.key}
                                className="flex flex-col gap-1 rounded border border-border bg-background p-2 text-xs"
                              >
                                <span className="font-medium">{imp.label}</span>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-muted-foreground line-through">
                                    {imp.beforeDisplay}
                                  </span>
                                  <span>→</span>
                                  <span className="font-semibold">
                                    {imp.afterDisplay}
                                  </span>
                                </div>
                                {imp.ruleChanged &&
                                  (imp.beforeRuleLabel ||
                                    imp.afterRuleLabel) && (
                                    <span className="text-[11px] text-muted-foreground">
                                      Rule: {imp.beforeRuleLabel ?? "None"} →{" "}
                                      {imp.afterRuleLabel ?? "None"}
                                    </span>
                                  )}
                              </div>
                            ))}
                          </CardContent>
                        </Card>
                      )}

                      {/* Date Timeline Swimlanes (only when flow has date outputs/anchors) */}
                      {hasDateOutputs && (
                        <DateTimeline
                          doc={doc}
                          catalog={catalog}
                          subflows={subflows}
                          snapshot={snapshot}
                          baselineSnapshot={
                            snapshotDiffs.allDiffs.length > 0
                              ? effectiveBaseline
                              : null
                          }
                          evaluationResult={evaluationResult}
                          baselineResult={baselineResult}
                          clock={resolvedClock}
                          hasInvalidInputs={hasInvalidInputs}
                          advancedMode={advancedMode}
                          onSelectStep={(stateId, childFlowId) => {
                            if (childFlowId && onOpenSubflow) {
                              onOpenSubflow(childFlowId);
                            } else {
                              onSelectState?.(stateId);
                            }
                          }}
                        />
                      )}

                      <OutcomeRuleExplanation
                        rows={stepRows}
                        catalog={catalog}
                        timezone={resolvedClock.timezone}
                        advancedMode={advancedMode}
                      />

                      {onSaveScenario &&
                        evaluationResult.status !== "error" &&
                        !usedStub(evaluationResult.trace) &&
                        currentFingerprint === lastEvaluatedFingerprint && (
                          <div>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              aria-expanded={authoringScenario}
                              onClick={() =>
                                setAuthoringKey(
                                  authoringScenario ? null : scenarioAuthorKey,
                                )
                              }
                            >
                              Add scenario to draft
                            </Button>
                            {authoringScenario && (
                              <ScenarioDraftForm
                                key={currentFingerprint}
                                doc={doc}
                                catalog={catalog}
                                outputs={contract.outputs}
                                snapshot={snapshot}
                                result={evaluationResult}
                                currentState={currentState}
                                event={eventName.trim()}
                                onSubmit={(vector) => {
                                  onSaveScenario(vector);
                                  const selection = `vector:${doc.contract.conformanceVectors.length}`;
                                  setScenario(selection);
                                  onSelectScenario?.(selection);
                                  setAuthoringKey(null);
                                }}
                              />
                            )}
                          </div>
                        )}

                      {/* Unified Per-Step Outcome Table */}
                      <UnifiedStepOutcomeTable
                        rows={stepRows}
                        catalog={catalog}
                        timezone={timezone}
                        hasDateOutputs={hasDateOutputs}
                        advancedMode={advancedMode}
                        onSelectState={onSelectState}
                        onOpenSubflow={onOpenSubflow}
                      />

                      {/* Status & Evaluation Clock Row (preserves captured clock & "Use evaluation clock") */}
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge
                            variant={
                              evaluationResult.status === "completed"
                                ? "success"
                                : evaluationResult.status ===
                                    "waiting_for_event"
                                  ? "warning"
                                  : "destructive"
                            }
                          >
                            {evaluationResult.status === "waiting_for_event"
                              ? "Waiting for an event"
                              : evaluationResult.status === "completed"
                                ? "Completed"
                                : "Error"}
                          </Badge>
                          <span>
                            Final state{" "}
                            <strong
                              title={
                                advancedMode
                                  ? evaluationResult.finalState
                                  : undefined
                              }
                            >
                              {formatStateLabel(
                                evaluationResult.finalState,
                                doc,
                                advancedMode,
                              )}
                            </strong>
                          </span>
                          {advancedMode &&
                            evaluationResult.exitPort !== null && (
                              <Badge
                                variant="outline"
                                className="font-mono text-xs"
                              >
                                exitPort: {evaluationResult.exitPort}
                              </Badge>
                            )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <span>
                            Evaluation clock{" "}
                            <span className="font-mono">
                              {evaluationResult.trace.clock.nowIso}
                            </span>
                            {" · "}
                            {evaluationResult.trace.clock.timezone}
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-xs"
                            onClick={() => {
                              const {
                                nowIso: capturedNow,
                                timezone: capturedTimezone,
                              } = evaluationResult.trace.clock;
                              updateClock({
                                nowIso: capturedNow,
                                timezone: normalizeTimezoneForDisplay(
                                  capturedTimezone,
                                  "UTC",
                                ),
                              });
                            }}
                          >
                            Use evaluation clock
                          </Button>
                        </div>
                      </div>

                      {evaluationResult.error && (
                        <Alert variant="destructive">
                          <CircleAlert aria-hidden="true" />
                          <AlertTitle>Evaluation failed</AlertTitle>
                          <AlertDescription>
                            {formatEvaluationErrorMessage(
                              evaluationResult.error,
                              advancedMode,
                            )}
                          </AlertDescription>
                        </Alert>
                      )}

                      {advancedMode && (
                        <Collapsible className="rounded border border-border bg-card p-2">
                          <CollapsibleTrigger asChild>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-auto w-full justify-start gap-2 px-1 py-1 text-left text-xs [&[data-state=open]>svg]:rotate-180"
                            >
                              <ChevronDown aria-hidden="true" />
                              Effects ({evaluationResult.effects.length}) &amp;
                              Derived
                            </Button>
                          </CollapsibleTrigger>
                          <CollapsibleContent
                            forceMount
                            className="data-[state=closed]:hidden"
                          >
                            <pre className="mt-1 overflow-x-auto font-mono text-[11px]">
                              {JSON.stringify(
                                {
                                  effects: evaluationResult.effects,
                                  derivedValues: evaluationResult.derivedValues,
                                },
                                null,
                                2,
                              )}
                            </pre>
                          </CollapsibleContent>
                        </Collapsible>
                      )}

                      {/* Step-by-Step Execution Trace (kept mounted for full trace inspection & test compat) */}
                      <Collapsible className="rounded-md border border-border bg-card p-2">
                        <CollapsibleTrigger asChild>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-auto w-full justify-start gap-2 px-1 py-1 text-left text-xs [&[data-state=open]>svg]:rotate-180"
                          >
                            <ChevronDown aria-hidden="true" />
                            Step-by-Step Execution Trace (
                            {evaluationResult.trace.steps.length}{" "}
                            {evaluationResult.trace.steps.length === 1
                              ? "step"
                              : "steps"}
                            )
                          </Button>
                        </CollapsibleTrigger>
                        <CollapsibleContent
                          forceMount
                          className="mt-2 data-[state=closed]:hidden"
                        >
                          <TraceSteps
                            steps={evaluationResult.trace.steps}
                            catalog={catalog}
                            timezone={timezone}
                            advancedMode={advancedMode}
                          />
                        </CollapsibleContent>
                      </Collapsible>
                    </div>
                  ) : (
                    <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                      Click <strong>Run Evaluation</strong> to calculate results
                      and inspect rule checks.
                    </div>
                  )}
                </>
              )}

              {/* "Your edits" Diff Tray */}
              {snapshotDiffs.allDiffs.length > 0 && (
                <Card className="border-border bg-muted/15 shadow-none">
                  <CardHeader className="p-3 pb-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <CardTitle className="text-sm">Your edits</CardTitle>
                        <Badge variant="secondary" className="text-xs">
                          {pluralize(snapshotDiffs.allDiffs.length, "change")}
                        </Badge>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs"
                        onClick={() => {
                          resetValidationDrafts();
                          onChangeSnapshot({
                            db: stripForbiddenKeys(effectiveBaseline.db),
                            req: stripForbiddenKeys(effectiveBaseline.req),
                          });
                        }}
                      >
                        <RotateCcw className="mr-1 h-3 w-3" />
                        Revert all
                      </Button>
                    </div>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-1.5 p-3 pt-0">
                    {snapshotDiffs.inScopeDiffs.map((diff) => (
                      <div
                        key={diff.factId}
                        className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background px-2.5 py-1.5 text-xs"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium">{diff.label}</span>
                          <span className="text-muted-foreground">
                            {diff.beforeDisplay}
                          </span>
                          <span>→</span>
                          <span className="font-semibold">
                            {diff.afterDisplay}
                          </span>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-[11px]"
                          onClick={() =>
                            setSnapshotFact(diff.factId, diff.beforeValue)
                          }
                        >
                          Revert
                        </Button>
                      </div>
                    ))}
                    {snapshotDiffs.otherStepDiffs.length > 0 && (
                      <div className="text-[11px] text-muted-foreground">
                        {pluralize(
                          snapshotDiffs.otherStepDiffs.length,
                          "other-step edit",
                        )}{" "}
                        active in parent flow
                      </div>
                    )}
                  </CardContent>
                </Card>
              )}

              {/* Load Real Snapshot Hook */}
              {onLoadRealSnapshot && (
                <div className="flex flex-wrap items-end gap-2 rounded-md border border-border bg-muted/15 p-2.5">
                  <Database className="mb-1.5 h-4 w-4 text-muted-foreground" />
                  {entityKeys.map((k) => (
                    <div key={k} className="flex flex-col gap-1">
                      <Label
                        htmlFor={`${uid}-ent-${k}`}
                        className="font-mono text-[11px]"
                      >
                        {k}
                      </Label>
                      <Input
                        id={`${uid}-ent-${k}`}
                        value={entityIds[k] ?? ""}
                        onChange={(e) => {
                          if (isForbiddenObjectKey(k)) return;
                          setEntityIds((prev) => ({
                            ...prev,
                            [k]: e.target.value,
                          }));
                        }}
                        className="h-7 w-28 font-mono text-xs"
                      />
                    </div>
                  ))}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2.5 text-xs"
                    disabled={loadingSnapshot}
                    onClick={() => void handleLoadSnapshot()}
                  >
                    {loadingSnapshot ? "Loading..." : "Load Real Snapshot"}
                  </Button>
                  {snapshotLoadError && (
                    <Alert variant="destructive" className="w-full">
                      <CircleAlert aria-hidden="true" />
                      <AlertTitle>Could not load snapshot</AlertTitle>
                      <AlertDescription>{snapshotLoadError}</AlertDescription>
                    </Alert>
                  )}
                </div>
              )}

              {/* Reader-Grouped Typed Inputs */}
              <Card className="shadow-none">
                <CardHeader className="border-b border-border bg-muted/20 px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <CardTitle className="text-sm">Inputs</CardTitle>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant={
                            inputFilterMode === "active" ? "default" : "outline"
                          }
                          className="h-7 px-2.5 text-xs"
                          onClick={() => setInputFilterMode("active")}
                        >
                          Active inputs ({activeInputIds.length})
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant={
                            inputFilterMode === "all" ? "default" : "outline"
                          }
                          className="h-7 px-2.5 text-xs"
                          onClick={() => setInputFilterMode("all")}
                        >
                          {contract.isComposite
                            ? `All inputs (${allFlowInputIds.length})`
                            : `All step inputs (${allFlowInputIds.length})`}
                        </Button>
                      </div>
                    </div>

                    <div className="relative w-full sm:w-56">
                      <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
                      <Input
                        aria-label="Search inputs"
                        value={inputSearch}
                        onChange={(e) => setInputSearch(e.target.value)}
                        placeholder="Search inputs..."
                        className="h-7 pl-8 text-xs"
                      />
                    </div>
                  </div>
                </CardHeader>

                <CardContent className="flex flex-col gap-3 p-3">
                  {groupedInputs.length === 0 ? (
                    <p className="text-center text-xs text-muted-foreground">
                      {allFlowInputIds.length === 0
                        ? "This flow does not declare any inputs."
                        : "No inputs match your current filter."}
                    </p>
                  ) : (
                    groupedInputs.map(([groupName, factIds]) => (
                      <div key={groupName} className="flex flex-col gap-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold text-muted-foreground">
                            {groupName}
                          </span>
                          <span className="text-[11px] text-muted-foreground">
                            {pluralize(factIds.length, "input")}
                          </span>
                        </div>
                        <div className="grid gap-2 sm:grid-cols-2">
                          {factIds.map((factId) => {
                            const def = catalog.facts[factId];
                            const label = formatFactLabel(factId, catalog);
                            const entry = resolveSnapshotFactEntry(
                              snapshot,
                              factId,
                            );
                            const currentVal = entry.exists
                              ? entry.value
                              : undefined;
                            const issue = issuesByFactId.get(factId);
                            const inputElId = `${uid}-input-${factId}`;
                            const usedByText = formatUsedBySummary(
                              manifest.readersByFact[factId],
                              doc.id,
                              contract.isComposite,
                            );
                            const isRawDate =
                              advancedMode && rawDateModeIds.has(factId);
                            const selectValue =
                              currentVal === undefined
                                ? "__omitted__"
                                : currentVal === null
                                  ? "__null__"
                                  : String(currentVal);

                            return (
                              <div
                                key={factId}
                                className={cn(
                                  "flex flex-col gap-1 rounded-md border p-2",
                                  issue
                                    ? "border-destructive/60 bg-destructive/5"
                                    : "border-border bg-background",
                                )}
                              >
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-1">
                                      <Label
                                        htmlFor={inputElId}
                                        title={
                                          def?.description
                                            ? `${label} — ${def.description}`
                                            : label
                                        }
                                        className="break-words text-xs font-medium leading-snug [overflow-wrap:anywhere]"
                                      >
                                        {label}
                                      </Label>
                                      <FactDescriptionHint
                                        factId={factId}
                                        catalog={catalog}
                                      />
                                    </div>
                                    {advancedMode && (
                                      <div className="truncate font-mono text-[10px] text-muted-foreground">
                                        {factId}
                                      </div>
                                    )}
                                  </div>
                                  <div className="flex shrink-0 items-center gap-1">
                                    {advancedMode &&
                                      def?.valueType === "date" && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="ghost"
                                          className="h-5 px-1.5 text-[10px]"
                                          onClick={() =>
                                            setRawDateModeIds((prev) => {
                                              const next = new Set(prev);
                                              if (next.has(factId))
                                                next.delete(factId);
                                              else next.add(factId);
                                              return next;
                                            })
                                          }
                                        >
                                          {isRawDate ? "Picker" : "Raw ISO"}
                                        </Button>
                                      )}
                                    {(currentVal !== undefined ||
                                      Object.hasOwn(rawDrafts, factId) ||
                                      badNativeDateFactIds.has(factId)) && (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="ghost"
                                        className="h-5 px-1.5 text-[10px]"
                                        onClick={() => {
                                          setRawDrafts((prev) => {
                                            if (!Object.hasOwn(prev, factId))
                                              return prev;
                                            const next = { ...prev };
                                            delete next[factId];
                                            return next;
                                          });
                                          setBadNativeDateFactIds((prev) => {
                                            if (!prev.has(factId)) return prev;
                                            const next = new Set(prev);
                                            next.delete(factId);
                                            return next;
                                          });
                                          setSnapshotFact(factId, undefined);
                                        }}
                                      >
                                        Clear
                                      </Button>
                                    )}
                                  </div>
                                </div>

                                {def?.allowedValues &&
                                def.allowedValues.length > 0 ? (
                                  <Select
                                    id={inputElId}
                                    value={selectValue}
                                    onChange={(e) => {
                                      const v = e.target.value;
                                      if (v === "__omitted__") {
                                        setSnapshotFact(factId, undefined);
                                      } else if (v === "__null__") {
                                        setSnapshotFact(factId, null);
                                      } else {
                                        setSnapshotFact(factId, v);
                                      }
                                    }}
                                    className={cn(SELECT_CLASS, "h-8 w-full")}
                                  >
                                    <option value="__omitted__">Not set</option>
                                    <option value="__null__">None</option>
                                    {def.allowedValues.map((opt) => (
                                      <option key={opt.value} value={opt.value}>
                                        {advancedMode
                                          ? `${opt.label} (${opt.value})`
                                          : opt.label}
                                      </option>
                                    ))}
                                    {typeof currentVal === "string" &&
                                      !def.allowedValues.some(
                                        (opt) => opt.value === currentVal,
                                      ) && (
                                        <option value={currentVal}>
                                          {currentVal}
                                        </option>
                                      )}
                                  </Select>
                                ) : def?.valueType === "boolean" ? (
                                  <div className="flex items-center justify-between gap-2 py-1">
                                    <div className="flex items-center gap-2">
                                      <Switch
                                        id={inputElId}
                                        aria-label={label}
                                        checked={currentVal === true}
                                        onCheckedChange={(checked) =>
                                          setSnapshotFact(factId, checked)
                                        }
                                      />
                                      <span className="text-xs">
                                        {currentVal === true
                                          ? "Yes"
                                          : currentVal === false
                                            ? "No"
                                            : "Not set"}
                                      </span>
                                    </div>
                                    {issue && (
                                      <Badge
                                        variant="destructive"
                                        className="text-[10px]"
                                      >
                                        Invalid
                                      </Badge>
                                    )}
                                  </div>
                                ) : def?.valueType === "date" && !isRawDate ? (
                                  <Input
                                    id={inputElId}
                                    type="date"
                                    aria-invalid={issue ? true : undefined}
                                    className={cn(
                                      "h-8 text-xs",
                                      issue &&
                                        "border-destructive focus-visible:ring-destructive",
                                    )}
                                    value={(() => {
                                      if (typeof currentVal !== "string")
                                        return "";
                                      const tz = normalizeTimezoneForDisplay(
                                        def.storedTimezone ?? timezone,
                                      );
                                      const ms = parseToEpochMs(currentVal, tz);
                                      if (ms !== null) {
                                        return toCalendarDateString(ms, tz);
                                      }
                                      return /^\d{4}-\d{2}-\d{2}/.test(
                                        currentVal,
                                      )
                                        ? currentVal.slice(0, 10)
                                        : "";
                                    })()}
                                    onFocus={() => {
                                      setFocusedFactId(factId);
                                      pinFact(factId);
                                    }}
                                    onBlur={() =>
                                      setFocusedFactId((prev) =>
                                        prev === factId ? null : prev,
                                      )
                                    }
                                    onChange={(e) => {
                                      const isBad = Boolean(
                                        e.target.validity?.badInput,
                                      );
                                      if (isBad) {
                                        pinFact(factId);
                                        setBadNativeDateFactIds((prev) => {
                                          const next = new Set(prev);
                                          next.add(factId);
                                          return next;
                                        });
                                        return;
                                      }
                                      setBadNativeDateFactIds((prev) => {
                                        if (!prev.has(factId)) return prev;
                                        const next = new Set(prev);
                                        next.delete(factId);
                                        return next;
                                      });
                                      const raw = e.target.value;
                                      setSnapshotFact(
                                        factId,
                                        raw === "" ? undefined : raw,
                                      );
                                    }}
                                  />
                                ) : def?.valueType === "number" ? (
                                  <Input
                                    id={inputElId}
                                    type="text"
                                    inputMode="decimal"
                                    aria-invalid={issue ? true : undefined}
                                    className={cn(
                                      "h-8 text-xs",
                                      issue &&
                                        "border-destructive focus-visible:ring-destructive",
                                    )}
                                    placeholder="Enter number..."
                                    value={
                                      Object.hasOwn(rawDrafts, factId)
                                        ? (rawDrafts[factId] ?? "")
                                        : currentVal === undefined ||
                                            currentVal === null
                                          ? ""
                                          : String(currentVal)
                                    }
                                    onFocus={() => {
                                      setFocusedFactId(factId);
                                      pinFact(factId);
                                    }}
                                    onBlur={() => {
                                      setFocusedFactId((prev) =>
                                        prev === factId ? null : prev,
                                      );
                                      const draft = rawDrafts[factId];
                                      if (
                                        draft !== undefined &&
                                        isStrictValidNumberInput(draft)
                                      ) {
                                        setRawDrafts((prev) => {
                                          const next = { ...prev };
                                          delete next[factId];
                                          return next;
                                        });
                                      }
                                    }}
                                    onChange={(e) => {
                                      const raw = e.target.value;
                                      pinFact(factId);
                                      if (raw.trim() === "") {
                                        setRawDrafts((prev) => {
                                          const next = { ...prev };
                                          delete next[factId];
                                          return next;
                                        });
                                        setSnapshotFact(factId, undefined);
                                        return;
                                      }
                                      setRawDrafts((prev) => ({
                                        ...prev,
                                        [factId]: raw,
                                      }));
                                      if (isStrictValidNumberInput(raw)) {
                                        const committed =
                                          def.coercion === "numericString"
                                            ? raw.trim()
                                            : Number(raw.trim());
                                        setSnapshotFact(factId, committed);
                                      }
                                    }}
                                  />
                                ) : (
                                  <Input
                                    id={inputElId}
                                    type="text"
                                    aria-invalid={issue ? true : undefined}
                                    className={cn(
                                      "h-8 text-xs",
                                      def?.valueType === "date" && "font-mono",
                                      issue &&
                                        "border-destructive focus-visible:ring-destructive",
                                    )}
                                    placeholder={
                                      def?.valueType === "date"
                                        ? "YYYY-MM-DD or ISO timestamp"
                                        : "Not set"
                                    }
                                    value={
                                      Object.hasOwn(rawDrafts, factId)
                                        ? (rawDrafts[factId] ?? "")
                                        : currentVal === undefined ||
                                            currentVal === null
                                          ? ""
                                          : typeof currentVal === "string"
                                            ? currentVal
                                            : JSON.stringify(currentVal)
                                    }
                                    onFocus={() => {
                                      setFocusedFactId(factId);
                                      pinFact(factId);
                                    }}
                                    onBlur={() => {
                                      setFocusedFactId((prev) =>
                                        prev === factId ? null : prev,
                                      );
                                      const draft = rawDrafts[factId];
                                      if (
                                        draft !== undefined &&
                                        !issuesByFactId.has(factId)
                                      ) {
                                        setRawDrafts((prev) => {
                                          const next = { ...prev };
                                          delete next[factId];
                                          return next;
                                        });
                                      }
                                    }}
                                    onChange={(e) => {
                                      const raw = e.target.value;
                                      pinFact(factId);
                                      if (raw === "") {
                                        setRawDrafts((prev) => {
                                          const next = { ...prev };
                                          delete next[factId];
                                          return next;
                                        });
                                        setSnapshotFact(factId, undefined);
                                        return;
                                      }
                                      if (def?.valueType === "date") {
                                        setRawDrafts((prev) => ({
                                          ...prev,
                                          [factId]: raw,
                                        }));
                                        const tz = normalizeTimezoneForDisplay(
                                          def.storedTimezone ?? timezone,
                                        );
                                        if (isStrictValidDateValue(raw, tz)) {
                                          setSnapshotFact(factId, raw.trim());
                                        }
                                      } else {
                                        setSnapshotFact(factId, raw);
                                      }
                                    }}
                                  />
                                )}

                                {issue && (
                                  <p className="text-[11px] font-medium text-destructive">
                                    {issue.message}
                                  </p>
                                )}

                                {usedByText && (
                                  <p className="text-[11px] text-muted-foreground">
                                    {usedByText}
                                  </p>
                                )}
                              </div>
                            );
                          })}
                        </div>
                        <Separator className="mt-1" />
                      </div>
                    ))
                  )}
                </CardContent>
              </Card>

              {/* Raw JSON Snapshot Editor Disclosure (default collapsed; preserves button label) */}
              <Collapsible className="rounded-md border border-border p-3">
                <CollapsibleTrigger asChild>
                  <Button variant="outline" size="sm">
                    Edit all input facts
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent className="mt-3">
                  <div className="grid max-w-3xl gap-3">
                    <RawSnapshotJsonEditor
                      title={
                        advancedMode
                          ? "Saved State JSON (db)"
                          : "Saved Application Data (JSON)"
                      }
                      data={snapshot.db}
                      onChange={(db) => onChangeSnapshot({ ...snapshot, db })}
                      onJsonErrorChange={setDbJsonError}
                    />
                    <RawSnapshotJsonEditor
                      title={
                        advancedMode
                          ? "Request Payload JSON (req)"
                          : "Current Submission Data (JSON)"
                      }
                      data={snapshot.req}
                      onChange={(req) => onChangeSnapshot({ ...snapshot, req })}
                      onJsonErrorChange={setReqJsonError}
                    />
                  </div>
                </CollapsibleContent>
              </Collapsible>
            </div>
          </TabsContent>

          <TabsContent value="coverage" className="mt-0">
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 p-2.5">
                <div className="flex items-center gap-2">
                  <Label htmlFor={`${uid}-strategy`} className="text-xs">
                    Generator Strategy
                  </Label>
                  <Select
                    id={`${uid}-strategy`}
                    value={strategy}
                    onChange={(e) =>
                      setStrategy(e.target.value as BulkStrategyOption)
                    }
                    className={SELECT_CLASS}
                  >
                    <option value="hybrid">hybrid (full)</option>
                    <option value="cartesian">cartesian</option>
                    <option value="pairwise">pairwise</option>
                    <option value="fuzz">fuzz</option>
                    <option value="dateBoundaries">dateBoundaries</option>
                  </Select>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    className="h-8 px-3 text-xs"
                    disabled={bulkRunning}
                    onClick={() => void handleRunBulk(false)}
                  >
                    <BarChart3 className="mr-1 h-3.5 w-3.5" />
                    {bulkRunning
                      ? "Running Bulk Suite..."
                      : `Run Bulk Suite (${strategy})`}
                  </Button>
                  {bulkRunning && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-8 px-2.5 text-xs"
                      aria-label="Cancel bulk suite"
                      title="Cancel bulk suite"
                      onClick={() => bulkAbortRef.current?.abort()}
                    >
                      Cancel
                    </Button>
                  )}
                </div>
              </div>

              {bulkRunning && (
                <div className="space-y-1.5 rounded-md border border-border bg-muted/20 p-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium">
                      Running {bulkProgress?.completed ?? 0} /{" "}
                      {bulkProgress?.total || "…"} cases…
                    </span>
                    <span className="text-muted-foreground">
                      {bulkProgress?.total
                        ? `${Math.round(((bulkProgress.completed ?? 0) / bulkProgress.total) * 100)}%`
                        : "Preparing…"}
                    </span>
                  </div>
                  <progress
                    aria-label="Bulk suite progress"
                    max={bulkProgress?.total || 100}
                    value={
                      bulkProgress?.total
                        ? (bulkProgress.completed ?? 0)
                        : undefined
                    }
                    className="h-2 w-full overflow-hidden rounded-full bg-muted [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary"
                  />
                </div>
              )}

              {bulkError && (
                <Alert variant="destructive">
                  <CircleAlert aria-hidden="true" />
                  <AlertTitle>Bulk suite could not run</AlertTitle>
                  <AlertDescription>{bulkError}</AlertDescription>
                </Alert>
              )}

              {coverage && reachability ? (
                <div className="flex flex-col gap-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="default">
                      Total Runs: {coverage.totalRuns}
                    </Badge>
                    <Badge
                      variant={
                        reachability.staticallyUnreachableStates.length === 0
                          ? "outline"
                          : "destructive"
                      }
                    >
                      Unreachable in graph (DEAD):{" "}
                      {reachability.staticallyUnreachableStates.length}
                    </Badge>
                    <Badge
                      variant={
                        reachability.unexercisedReachableStates.length === 0
                          ? "outline"
                          : "warning"
                      }
                    >
                      Unexercised reachable steps:{" "}
                      {reachability.unexercisedReachableStates.length}
                    </Badge>
                    <Badge
                      variant={
                        coverage.deadRows.length === 0 ? "outline" : "warning"
                      }
                    >
                      Unexercised rows: {coverage.deadRows.length}
                    </Badge>
                    {Object.entries(coverage.exitPortHits).map(
                      ([port, count]) => (
                        <Badge
                          key={port}
                          variant="outline"
                          className="font-mono"
                        >
                          {port}: {count}
                        </Badge>
                      ),
                    )}
                  </div>

                  {reachability.unexercisedReachableStates.length > 0 && (
                    <Alert variant="info">
                      <CircleAlert aria-hidden="true" />
                      <AlertTitle>
                        Sampled inputs vs graph reachability
                      </AlertTitle>
                      <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span>
                          Diagnostics reports{" "}
                          {reachability.graphReachableStates.length}/
                          {Object.keys(doc.logic.states).length} reachable in
                          graph, while sampled inputs left{" "}
                          {reachability.unexercisedReachableStates.length}{" "}
                          reachable{" "}
                          {reachability.unexercisedReachableStates.length === 1
                            ? "step"
                            : "steps"}{" "}
                          with 0 hits (needs matching scenario, not dead code).
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2.5 text-xs"
                          disabled={bulkRunning}
                          onClick={() => void handleRunBulk(true)}
                        >
                          <Sparkles
                            className="mr-1 h-3 w-3"
                            aria-hidden="true"
                          />
                          Run rule-covering scenarios
                        </Button>
                      </AlertDescription>
                    </Alert>
                  )}

                  {/* State Hit Heatmap */}
                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="flex flex-col gap-2 rounded-md border border-border p-3">
                      <div className="text-xs font-semibold">
                        State Coverage Heatmap
                      </div>
                      {Object.entries(coverage.stateHits).map(
                        ([stateId, hits]) => {
                          const pct = Math.round((hits / maxStateHit) * 100);
                          const isStaticallyDead =
                            staticallyUnreachableSet.has(stateId);
                          const isZeroHits = hits === 0;
                          const stepDisplay =
                            doc.logic.states[stateId]?.label?.trim() ||
                            (advancedMode
                              ? stateId
                              : humanizeIdentifier(stateId));
                          return (
                            <div
                              key={stateId}
                              className="flex flex-col gap-0.5"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1 text-[11px]">
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  type="button"
                                  title={stateId}
                                  onClick={() => onSelectState?.(stateId)}
                                  className="h-auto p-0 text-left hover:underline"
                                >
                                  <span>{stepDisplay}</span>
                                  {advancedMode && stepDisplay !== stateId && (
                                    <span className="ml-1 font-mono text-[10px] text-muted-foreground">
                                      ({stateId})
                                    </span>
                                  )}
                                </Button>
                                <span
                                  className={cn(
                                    isZeroHits &&
                                      "font-semibold text-muted-foreground",
                                  )}
                                >
                                  {isZeroHits
                                    ? isStaticallyDead
                                      ? "Unreachable in graph (DEAD)"
                                      : "0 hits in sampled inputs (Graph-reachable — needs matching scenario)"
                                    : `${hits} hits`}
                                </span>
                              </div>
                              <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                                <div
                                  className={cn(
                                    "h-full transition-all",
                                    isZeroHits
                                      ? "bg-muted-foreground"
                                      : "bg-primary",
                                  )}
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            </div>
                          );
                        },
                      )}
                    </div>

                    {/* Decision Table Row Hits & Near-Misses */}
                    <div className="flex flex-col gap-2 rounded-md border border-border p-3">
                      <div className="text-xs font-semibold">
                        Decision Row Hits &amp; Near-Misses
                      </div>
                      {Object.keys(coverage.rowHits).length === 0 ? (
                        <div className="text-xs text-muted-foreground">
                          No decision table rows in this flow.
                        </div>
                      ) : (
                        Object.entries(coverage.rowHits).map(
                          ([rowKey, hits]) => {
                            const near = coverage.rowNearMisses[rowKey] ?? 0;
                            const isZeroHits = hits === 0;
                            const rowStateId = rowKeyToStateId.get(rowKey);
                            const isStaticallyDead = Boolean(
                              rowStateId &&
                                staticallyUnreachableSet.has(rowStateId),
                            );
                            const pct = Math.round((hits / maxRowHit) * 100);
                            return (
                              <div
                                key={rowKey}
                                className="flex flex-col gap-0.5"
                              >
                                <div className="flex items-center justify-between text-[11px]">
                                  <span className="font-mono">{rowKey}</span>
                                  <div className="flex items-center gap-1.5">
                                    {near > 0 && (
                                      <Badge
                                        variant="warning"
                                        className="px-1.5 py-0 text-[10px]"
                                      >
                                        {near} near-miss
                                      </Badge>
                                    )}
                                    <span
                                      className={cn(
                                        isZeroHits &&
                                          "font-semibold text-muted-foreground",
                                      )}
                                    >
                                      {isZeroHits
                                        ? isStaticallyDead
                                          ? "Unreachable in graph (DEAD)"
                                          : "0 hits in sampled inputs"
                                        : `${hits} hits`}
                                    </span>
                                  </div>
                                </div>
                                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                                  <div
                                    className={cn(
                                      "h-full transition-all",
                                      isZeroHits
                                        ? "bg-muted-foreground"
                                        : "bg-primary",
                                    )}
                                    style={{ width: `${pct}%` }}
                                  />
                                </div>
                              </div>
                            );
                          },
                        )
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                  Click <strong>Run Bulk Suite</strong> to generate
                  combinatorial, date-boundary, AST-seeded, and fuzz vectors and
                  compute coverage heatmaps.
                </div>
              )}

              {/* API Parity Check Report */}
              {(parityReport || parityError) && (
                <div className="flex flex-col gap-2 rounded-md border border-border p-3">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold">
                      3-Tier API Parity Verification
                    </span>
                    {parityReport && (
                      <Badge
                        variant={parityReport.ok ? "success" : "destructive"}
                      >
                        {parityReport.ok
                          ? `PASS (${parityReport.checkedCount} vectors)`
                          : `MISMATCH (${parityReport.mismatches.length})`}
                      </Badge>
                    )}
                  </div>
                  {parityError && (
                    <Alert variant="destructive">
                      <CircleAlert aria-hidden="true" />
                      <AlertTitle>Parity verification failed</AlertTitle>
                      <AlertDescription>{parityError}</AlertDescription>
                    </Alert>
                  )}
                  {parityReport && parityReport.mismatches.length > 0 && (
                    <div className="flex flex-col gap-1.5">
                      {parityReport.mismatches.map((mm) => (
                        <div
                          key={`${mm.vectorId}-${mm.tierA}-${mm.tierB}`}
                          className="rounded border border-destructive/30 bg-destructive/5 p-2 text-xs"
                        >
                          <div className="font-mono font-semibold">
                            {mm.vectorId} ({mm.tierA} vs {mm.tierB})
                          </div>
                          <ul className="list-disc pl-4 text-[11px]">
                            {mm.diffs.map((diff) => (
                              <li key={diff}>{diff}</li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </TabsContent>
        </CardContent>
      </Tabs>
    </Card>
  );
}
