import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  TriangleAlert,
} from "lucide-react";
import * as React from "react";
import {
  type EvaluationResult,
  type ExecutionTrace,
  type FactCatalog,
  type LogicDocument,
  type OutputFieldSummary,
  type StepContractSummary,
  formatFactLabel,
  humanizeIdentifier,
  summarizeFlowContract,
} from "../core";
import { formatOutputLabel } from "./displayLabels";
import {
  formatDeadlineCountdown,
  getRealTodayClock,
  pluralize,
} from "./studioState";
import type { LogicStudioProps } from "./types";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible";

export interface FlowCompositionProps {
  document: LogicDocument;
  catalog: FactCatalog;
  subflows?: LogicStudioProps["subflows"];
  evaluationResult?: EvaluationResult | null;
  clock?: { nowIso: string; timezone: string };
  hasInvalidInputs?: boolean;
  advancedMode?: boolean;
  onSelectState?: (stateId: string) => void;
  onOpenSubflow?: (flowId: string, version?: string) => void;
}

interface RuleChipItem {
  index: number;
  id: string;
  label?: string;
  status: "matched" | "failed" | "skipped" | "disabled";
}

function collectTraceRuleChips(
  trace: ExecutionTrace | undefined,
  step: StepContractSummary,
): RuleChipItem[] {
  if (!trace) return [];
  const stateStep = trace.steps.find((item) => item.stateId === step.stateId);
  if (!stateStep) return [];

  const targetSteps =
    step.kind === "subflow" && stateStep.subflowTrace
      ? stateStep.subflowTrace.steps
      : [stateStep];

  const chips: RuleChipItem[] = [];
  for (const s of targetSteps) {
    if (s.ruleTraces && s.ruleTraces.length > 0) {
      for (const rt of s.ruleTraces) {
        chips.push({
          index: chips.length + 1,
          id: rt.ruleId,
          label: rt.label,
          status: !rt.enabled
            ? "disabled"
            : rt.selected
              ? "matched"
              : rt.skipped
                ? "skipped"
                : "failed",
        });
      }
    } else if (s.rowTraces && s.rowTraces.length > 0) {
      for (const row of s.rowTraces) {
        chips.push({
          index: chips.length + 1,
          id: row.rowId,
          label: row.label,
          status: !row.enabled
            ? "disabled"
            : row.selected || row.matched
              ? "matched"
              : "failed",
        });
      }
    }
  }
  return chips;
}

function inferPrimaryOutputNoun(
  primaryOutputs: readonly OutputFieldSummary[],
): string {
  if (
    primaryOutputs.length > 0 &&
    primaryOutputs.every(
      (item) =>
        item.valueType === "date" ||
        /deadline/i.test(item.key) ||
        /deadline/i.test(item.label),
    )
  ) {
    return "deadline";
  }
  return "output";
}

function formatScalarOutcome(value: unknown): string {
  if (value === null || value === undefined) return "Not set";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** Overview pipeline showing numbered calculation steps, rule strips, and reconciled output contracts. */
export function FlowComposition({
  document,
  catalog,
  subflows,
  evaluationResult = null,
  clock,
  hasInvalidInputs = false,
  advancedMode = false,
  onSelectState,
  onOpenSubflow,
}: FlowCompositionProps): React.JSX.Element {
  const summary = React.useMemo(
    () => summarizeFlowContract(document, catalog, subflows),
    [document, catalog, subflows],
  );

  const activeClock = React.useMemo(
    () =>
      clock ??
      evaluationResult?.trace.clock ??
      getRealTodayClock(document.timezone ?? catalog.defaultTimezone),
    [clock, evaluationResult?.trace.clock, document.timezone, catalog],
  );

  const outputByKey = React.useMemo(() => {
    const map = new Map<string, OutputFieldSummary>();
    for (const out of summary.outputs) {
      map.set(out.key, out);
    }
    return map;
  }, [summary.outputs]);

  const pipelineSteps = React.useMemo(
    () => summary.steps.filter((step) => step.kind !== "terminal"),
    [summary.steps],
  );

  const driftedSteps = React.useMemo(
    () => pipelineSteps.filter((step) => step.pinStatus.hasDrift),
    [pipelineSteps],
  );

  const outputNoun = inferPrimaryOutputNoun(summary.primaryOutputs);
  const outputHeadline =
    advancedMode && summary.legacyOutputs.length > 0
      ? `${pluralize(summary.primaryOutputs.length, outputNoun)} + ${pluralize(summary.legacyOutputs.length, "technical detail")}`
      : pluralize(summary.primaryOutputs.length, outputNoun);

  const renderOutcomeValue = (key: string) => {
    if (hasInvalidInputs) {
      return (
        <Badge variant="destructive" className="text-[11px]">
          Fix invalid inputs to calculate
        </Badge>
      );
    }
    if (!evaluationResult) {
      return null;
    }
    const val = evaluationResult.outcome[key];
    if (val === undefined) {
      return null;
    }
    const countdown = formatDeadlineCountdown(val, activeClock);
    if (countdown) {
      return (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-foreground">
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
            className="text-[11px]"
          >
            {countdown.relativeLabel}
          </Badge>
        </span>
      );
    }
    return (
      <span className="font-semibold text-foreground">
        {formatScalarOutcome(val)}
      </span>
    );
  };

  return (
    <section
      aria-label="Flow composition"
      className="grid items-start gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(18rem,0.42fr)]"
    >
      <div className="min-w-0 space-y-2 lg:col-span-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold">Calculation steps</h2>
            <p className="text-sm text-muted-foreground">
              Each step checks its rules in order and sets its calculated
              output.
            </p>
          </div>
          <Badge variant="secondary">{outputHeadline}</Badge>
        </div>

        {hasInvalidInputs && (
          <Alert variant="destructive">
            <CircleAlert aria-hidden="true" />
            <AlertTitle>Fix invalid inputs to calculate</AlertTitle>
            <AlertDescription>
              Results hidden while inputs have errors. Fix or reset the
              highlighted inputs to see updated{" "}
              {outputNoun === "deadline" ? "dates" : "results"}.
            </AlertDescription>
          </Alert>
        )}

        {advancedMode && summary.hasAnyPinDrift && driftedSteps.length > 0 && (
          <Alert variant="warning">
            <TriangleAlert aria-hidden="true" />
            <AlertTitle>
              Pin Drift detected on {pluralize(driftedSteps.length, "step")}
            </AlertTitle>
            <AlertDescription className="space-y-1.5">
              <p>
                One or more child step logic hashes differ from the pinned hash
                on the parent flow:{" "}
                {driftedSteps.map((s) => s.label).join(", ")}.
              </p>
              {onSelectState && driftedSteps[0] && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 text-xs"
                  onClick={() =>
                    driftedSteps[0] && onSelectState(driftedSteps[0].stateId)
                  }
                >
                  Review diff in Rules
                </Button>
              )}
            </AlertDescription>
          </Alert>
        )}
      </div>

      {pipelineSteps.length === 0 ? (
        <Card className="min-w-0">
          <CardContent className="p-4 text-sm text-muted-foreground">
            This flow finishes directly without intermediate calculation steps.
          </CardContent>
        </Card>
      ) : (
        <ol className="min-w-0 space-y-2.5">
          {pipelineSteps.map((step, idx) => {
            const ruleChips = !hasInvalidInputs
              ? collectTraceRuleChips(evaluationResult?.trace, step)
              : [];
            const matchedChip = ruleChips.find((c) => c.status === "matched");
            const visibleOutputKeys = advancedMode
              ? step.emittedOutputKeys
              : step.primaryOutputKeys;
            const liveOutputKeys =
              !hasInvalidInputs && evaluationResult
                ? visibleOutputKeys.filter(
                    (key) => evaluationResult.outcome[key] !== undefined,
                  )
                : [];
            const remainingOutputKeys = advancedMode
              ? visibleOutputKeys
              : visibleOutputKeys.filter(
                  (key) => !liveOutputKeys.includes(key),
                );

            return (
              <li key={step.stateId}>
                <Card className="min-w-0">
                  <CardHeader className="gap-2 p-4 pb-2.5 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge
                          variant="secondary"
                          className="px-2 py-0.5 tabular-nums text-xs"
                        >
                          {idx + 1}
                        </Badge>
                        <CardTitle className="break-words text-sm [overflow-wrap:anywhere]">
                          {step.label}
                        </CardTitle>
                        {advancedMode && step.pinStatus.hasDrift && (
                          <Badge variant="warning" className="text-[10px]">
                            Pin Drift
                          </Badge>
                        )}
                        {advancedMode &&
                          step.pinStatus.isPinned &&
                          !step.pinStatus.hasDrift && (
                            <Badge variant="outline" className="text-[10px]">
                              Pinned
                              {step.pinStatus.childVersion !== undefined
                                ? ` v${step.pinStatus.childVersion}`
                                : ""}{" "}
                              ✓
                            </Badge>
                          )}
                      </div>

                      {advancedMode && (
                        <p className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                          {step.stateId}
                          {step.childFlowId ? ` → ${step.childFlowId}` : ""}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {step.ruleCount > 0 && (
                        <Badge variant="outline" className="text-[11px]">
                          {pluralize(step.ruleCount, "rule")}
                        </Badge>
                      )}
                      {step.kind === "subflow" &&
                      step.childFlowId &&
                      onOpenSubflow ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-8 gap-1 px-2.5 text-xs"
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
                          <ChevronRight
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                          />
                        </Button>
                      ) : onSelectState ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-8 px-2.5 text-xs"
                          onClick={() => onSelectState(step.stateId)}
                        >
                          Inspect step
                        </Button>
                      ) : null}
                    </div>
                  </CardHeader>

                  <CardContent className="space-y-3 p-4 pt-1 text-sm">
                    {step.kind === "subflow" && !step.childResolved && (
                      <Alert variant="info">
                        <TriangleAlert aria-hidden="true" />
                        <AlertTitle>Step details not loaded</AlertTitle>
                        <AlertDescription>
                          {advancedMode
                            ? `Referenced child flow "${step.childFlowId ?? step.stateId}" was not provided in workspace subflows.`
                            : "Detailed rules for this step are not loaded in the current workspace."}
                        </AlertDescription>
                      </Alert>
                    )}

                    {hasInvalidInputs ? (
                      <div className="flex items-center justify-between gap-2 rounded-md border border-danger/35 bg-danger/10 px-3 py-2 text-xs text-danger-foreground">
                        <span>Live outcome paused</span>
                        <span className="font-semibold">
                          Fix invalid inputs to calculate
                        </span>
                      </div>
                    ) : (
                      (ruleChips.length > 0 || liveOutputKeys.length > 0) && (
                        <div className="space-y-2 rounded-md border border-border bg-muted/25 p-2.5">
                          {ruleChips.length > 0 && (
                            <div className="space-y-1">
                              <div className="flex flex-wrap items-center gap-1">
                                <span className="mr-1 text-xs font-medium text-muted-foreground">
                                  Rules:
                                </span>
                                {ruleChips.map((chip) => {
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
                                      title={
                                        chip.label ||
                                        (advancedMode
                                          ? chip.id
                                          : humanizeIdentifier(chip.id))
                                      }
                                      className="px-1.5 py-0 font-mono text-[11px] tabular-nums"
                                    >
                                      {chip.index}
                                      {symbol}
                                    </Badge>
                                  );
                                })}
                              </div>
                              {matchedChip && (
                                <p className="break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">
                                  Matched:{" "}
                                  <span className="font-medium text-foreground">
                                    {matchedChip.label?.trim() ||
                                      humanizeIdentifier(matchedChip.id)}
                                  </span>
                                  {advancedMode && (
                                    <span className="ml-1.5 font-mono text-[11px] text-muted-foreground">
                                      ({matchedChip.id})
                                    </span>
                                  )}
                                </p>
                              )}
                            </div>
                          )}

                          {evaluationResult && liveOutputKeys.length > 0 && (
                            <div className="space-y-1">
                              {liveOutputKeys.map((outKey) => {
                                const outMeta = outputByKey.get(outKey);
                                if (
                                  !advancedMode &&
                                  outMeta &&
                                  outMeta.audience !== "primary"
                                ) {
                                  return null;
                                }
                                const outLabel = formatOutputLabel(
                                  outKey,
                                  document,
                                  catalog,
                                  outMeta?.label,
                                );
                                return (
                                  <div
                                    key={outKey}
                                    className="flex flex-wrap items-center justify-between gap-2 text-xs"
                                  >
                                    <span className="text-muted-foreground [overflow-wrap:anywhere]">
                                      {outLabel}
                                    </span>
                                    {renderOutcomeValue(outKey)}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )
                    )}

                    <div className="grid gap-3 sm:grid-cols-2">
                      {(remainingOutputKeys.length > 0 ||
                        visibleOutputKeys.length === 0) && (
                        <div className="min-w-0">
                          <span className="block text-xs font-medium text-muted-foreground">
                            Outputs
                          </span>
                          {remainingOutputKeys.length > 0 ? (
                            <ul className="mt-1 space-y-1 text-xs">
                              {remainingOutputKeys.map((outKey) => {
                                const outMeta = outputByKey.get(outKey);
                                const label = formatOutputLabel(
                                  outKey,
                                  document,
                                  catalog,
                                  outMeta?.label,
                                );
                                return (
                                  <li
                                    key={outKey}
                                    className="break-words [overflow-wrap:anywhere]"
                                  >
                                    <span>{label}</span>
                                    {advancedMode && (
                                      <span className="ml-1.5 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                                        {outKey}
                                      </span>
                                    )}
                                  </li>
                                );
                              })}
                            </ul>
                          ) : (
                            <p className="mt-1 text-xs text-muted-foreground">
                              Routes to next step
                            </p>
                          )}
                        </div>
                      )}

                      <div className="min-w-0">
                        <span className="block text-xs font-medium text-muted-foreground">
                          Inputs ({step.inputFactIds.length})
                        </span>
                        {step.inputFactIds.length > 0 ? (
                          <div className="mt-1 space-y-1 text-xs">
                            <p className="break-words [overflow-wrap:anywhere]">
                              {step.inputFactIds
                                .slice(0, 3)
                                .map((id) => formatFactLabel(id, catalog))
                                .join(", ")}
                            </p>
                            {step.inputFactIds.length > 3 && (
                              <Collapsible>
                                <CollapsibleTrigger asChild>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-7 gap-1 px-1.5 text-xs text-primary [&[data-state=open]>svg]:rotate-180"
                                  >
                                    <span>
                                      Show {step.inputFactIds.length - 3} more
                                    </span>
                                    <ChevronDown
                                      aria-hidden="true"
                                      className="h-3 w-3"
                                    />
                                  </Button>
                                </CollapsibleTrigger>
                                <CollapsibleContent className="pt-1">
                                  <ul className="space-y-0.5 text-muted-foreground">
                                    {step.inputFactIds.slice(3).map((id) => (
                                      <li
                                        key={id}
                                        className="break-words [overflow-wrap:anywhere]"
                                      >
                                        <span>
                                          {formatFactLabel(id, catalog)}
                                        </span>
                                        {advancedMode && (
                                          <span className="ml-1 font-mono text-[11px]">
                                            ({id})
                                          </span>
                                        )}
                                      </li>
                                    ))}
                                  </ul>
                                </CollapsibleContent>
                              </Collapsible>
                            )}
                          </div>
                        ) : (
                          <p className="mt-1 text-xs text-muted-foreground">
                            No inputs used
                          </p>
                        )}
                      </div>
                    </div>
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ol>
      )}

      <Card className="min-w-0 border-primary/20 bg-primary/5">
        <CardHeader className="p-4 pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-sm">Final outputs</CardTitle>
            <Badge variant="secondary">{outputHeadline}</Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-3 p-4 pt-2 text-sm">
          {hasInvalidInputs && (
            <p className="rounded-md border border-danger/35 bg-danger/10 px-2.5 py-1.5 text-xs font-medium text-danger-foreground">
              Fix invalid inputs to calculate
            </p>
          )}

          {summary.primaryOutputs.length > 0 ? (
            <ul className="space-y-2">
              {summary.primaryOutputs.map((out) => (
                <li
                  key={out.key}
                  className="flex flex-wrap items-start justify-between gap-2 border-b border-border/60 pb-2 last:border-b-0 last:pb-0"
                >
                  <div className="min-w-0">
                    <div className="font-medium [overflow-wrap:anywhere]">
                      {formatOutputLabel(out.key, document, catalog, out.label)}
                    </div>
                    {advancedMode && (
                      <div className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                        {out.key}
                      </div>
                    )}
                  </div>
                  {!hasInvalidInputs && renderOutcomeValue(out.key)}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">
              No primary outputs declared.
            </p>
          )}

          {summary.legacyOutputs.length > 0 &&
            (advancedMode ? (
              <div className="space-y-2 rounded-md border border-border bg-card p-2.5 text-xs">
                <div className="font-semibold text-muted-foreground">
                  Technical details ({summary.legacyOutputs.length})
                </div>
                <ul className="space-y-2">
                  {summary.legacyOutputs.map((out) => (
                    <li
                      key={out.key}
                      className="space-y-1 border-b border-border/60 pb-2 last:border-b-0 last:pb-0"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="font-medium">
                          {formatOutputLabel(
                            out.key,
                            document,
                            catalog,
                            out.label,
                          )}
                        </span>
                        <Badge variant="warning" className="text-[10px]">
                          {out.legacyNote ?? "Internal output"}
                        </Badge>
                      </div>
                      <div className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                        {out.key}
                      </div>
                      {!hasInvalidInputs && renderOutcomeValue(out.key)}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <Collapsible>
                <CollapsibleTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 w-full justify-between px-2 text-xs text-muted-foreground hover:text-foreground [&[data-state=open]>svg]:rotate-180"
                  >
                    <span className="truncate">
                      Technical details ({summary.legacyOutputs.length})
                    </span>
                    <ChevronDown
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0"
                    />
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent className="pt-1.5">
                  <ul className="space-y-2 rounded-md border border-border bg-card p-2.5 text-xs">
                    {summary.legacyOutputs.map((out) => (
                      <li
                        key={out.key}
                        className="space-y-1 border-b border-border/60 pb-2 last:border-b-0 last:pb-0"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="text-muted-foreground">
                            {formatOutputLabel(
                              out.key,
                              document,
                              catalog,
                              out.label,
                            )}
                          </span>
                          <Badge variant="outline" className="text-[10px]">
                            {out.legacyNote ?? "Internal output"}
                          </Badge>
                        </div>
                        {!hasInvalidInputs && renderOutcomeValue(out.key)}
                      </li>
                    ))}
                  </ul>
                </CollapsibleContent>
              </Collapsible>
            ))}

          {advancedMode && summary.diagnosticOutputs.length > 0 && (
            <Collapsible>
              <CollapsibleTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-8 w-full justify-between px-2 text-xs text-muted-foreground hover:text-foreground [&[data-state=open]>svg]:rotate-180"
                >
                  <span>
                    Diagnostic outputs ({summary.diagnosticOutputs.length})
                  </span>
                  <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="pt-1.5">
                <ul className="space-y-1 rounded-md border border-border bg-card p-2.5 font-mono text-[11px] text-muted-foreground">
                  {summary.diagnosticOutputs.map((out) => (
                    <li
                      key={out.key}
                      className="flex flex-wrap items-center justify-between gap-2 break-all [overflow-wrap:anywhere]"
                    >
                      <span>{out.key}</span>
                      {!hasInvalidInputs && evaluationResult && (
                        <span className="text-foreground">
                          {formatScalarOutcome(
                            evaluationResult.outcome[out.key],
                          )}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </CollapsibleContent>
            </Collapsible>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
