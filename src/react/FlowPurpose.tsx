import { ChevronDown, RefreshCw } from "lucide-react";
import * as React from "react";
import {
  type FactCatalog,
  type LogicDocument,
  type LogicStateNode,
  type OutputFieldSummary,
  computeLogicHash,
  formatFactLabel,
  humanizeIdentifier,
  resolveSubflowDocument,
  summarizeFlowContract,
} from "../core";
import { pluralize } from "./studioState";
import type { LogicStudioProps } from "./types";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "./ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible";

export interface FlowPurposeProps {
  document: LogicDocument;
  catalog: FactCatalog;
  subflows?: LogicStudioProps["subflows"];
  advancedMode?: boolean;
  readOnly?: boolean;
  onRepinSubflow?: (stateId: string, newHash: string) => void;
  onSelectState?: (stateId: string) => void;
}

function stateTargets(state: LogicStateNode): string[] {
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

/** A summary of the flow's declared purpose, inputs, reconciled outputs, and endings. */
export function FlowPurpose({
  document,
  catalog,
  subflows,
  advancedMode = false,
  readOnly = true,
  onRepinSubflow,
  onSelectState,
}: FlowPurposeProps): React.JSX.Element {
  const summary = React.useMemo(
    () => summarizeFlowContract(document, catalog, subflows),
    [document, catalog, subflows],
  );

  const reachableTerminals = React.useMemo(() => {
    const { states, initialState } = document.logic;
    const reachable = new Set<string>();
    const pending = [initialState];
    while (pending.length > 0) {
      const id = pending.pop();
      if (!id || reachable.has(id) || !Object.hasOwn(states, id)) continue;
      const node = states[id];
      if (!node) continue;
      reachable.add(id);
      pending.push(...stateTargets(node));
    }

    const endings: Array<{ label: string; port: string }> = [];
    const seen = new Set<string>();
    for (const [id, state] of Object.entries(states)) {
      if (state.kind !== "terminal" || !reachable.has(id)) continue;
      const plainLabel =
        state.label?.trim() || humanizeIdentifier(state.exitPort);
      const dedupeKey = advancedMode
        ? `${plainLabel}:${state.exitPort}`
        : plainLabel;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      endings.push({ label: plainLabel, port: state.exitPort });
    }
    return endings;
  }, [document.logic, advancedMode]);

  const uniqueInputs = React.useMemo(() => {
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const groupItems of Object.values(summary.inputGroups)) {
      for (const factId of groupItems) {
        if (!seen.has(factId)) {
          seen.add(factId);
          ordered.push(factId);
        }
      }
    }
    return ordered;
  }, [summary.inputGroups]);

  const calculationStepCount = React.useMemo(
    () => summary.steps.filter((step) => step.kind !== "terminal").length,
    [summary.steps],
  );

  const driftedSubflows = React.useMemo(() => {
    if (!subflows) return [];
    const list: Array<{
      stateId: string;
      stepLabel: string;
      childName: string;
      pinnedHash: string;
      currentHash: string;
    }> = [];
    for (const [stateId, state] of Object.entries(document.logic.states)) {
      if (state.kind !== "subflow" || !state.flowRef.pinnedLogicHash) continue;
      const child = resolveSubflowDocument(state.flowRef, subflows);
      if (!child) continue;
      const currentHash = computeLogicHash(child.logic);
      if (currentHash !== state.flowRef.pinnedLogicHash) {
        list.push({
          stateId,
          stepLabel: state.label?.trim() || humanizeIdentifier(stateId),
          childName: child.name || state.flowRef.flowId,
          pinnedHash: state.flowRef.pinnedLogicHash,
          currentHash,
        });
      }
    }
    return list;
  }, [document.logic.states, subflows]);

  const outputNoun = inferPrimaryOutputNoun(summary.primaryOutputs);
  const outputSummaryLabel =
    advancedMode && summary.legacyOutputs.length > 0
      ? `${pluralize(summary.primaryOutputs.length, outputNoun)} + ${pluralize(summary.legacyOutputs.length, "legacy system value")} (internal only)`
      : pluralize(summary.primaryOutputs.length, outputNoun);

  const previewCount = 4;
  const visibleInputs = uniqueInputs.slice(0, previewCount);
  const remainingInputs = uniqueInputs.slice(previewCount);

  return (
    <Card aria-label="Flow purpose">
      <CardHeader className="space-y-1 p-4 pb-3">
        <CardTitle className="text-sm">Overview</CardTitle>
        <CardDescription className="break-words">
          {summary.description?.trim() ||
            summary.flowName?.trim() ||
            "Calculates outcomes based on the configured inputs and rules."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 p-4 pt-0 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">
            {pluralize(summary.totalUniqueInputs, "input")}
          </Badge>
          {calculationStepCount > 0 && (
            <Badge variant="secondary">
              {pluralize(calculationStepCount, "step")}
            </Badge>
          )}
          <Badge variant="secondary">{outputSummaryLabel}</Badge>
          {document.meta?.owner && (
            <Badge variant="outline">Owner: {document.meta.owner}</Badge>
          )}
          {document.meta?.approvedBy && (
            <Badge variant="outline">
              Approved by: {document.meta.approvedBy}
            </Badge>
          )}
          {document.meta?.source && (
            <Badge variant="outline">Source: {document.meta.source}</Badge>
          )}
        </div>

        {advancedMode && driftedSubflows.length > 0 && (
          <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-xs">
            <div className="font-semibold text-foreground">
              Pin Drift detected on {pluralize(driftedSubflows.length, "step")}
            </div>
            <p className="text-muted-foreground">
              The referenced child flow has changed since this parent flow
              pinned its logic version.
            </p>
            <ul className="space-y-1.5">
              {driftedSubflows.map((item) => (
                <li
                  key={item.stateId}
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <span className="min-w-0">
                    <span className="font-medium text-foreground">
                      {item.stepLabel}
                    </span>{" "}
                    <span className="text-muted-foreground">
                      ({item.childName})
                    </span>
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {onSelectState && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs"
                        onClick={() => onSelectState(item.stateId)}
                      >
                        Inspect step
                      </Button>
                    )}
                    {!readOnly && onRepinSubflow && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 gap-1 px-2 text-xs"
                        onClick={() =>
                          onRepinSubflow(item.stateId, item.currentHash)
                        }
                      >
                        <RefreshCw aria-hidden="true" className="h-3 w-3" />
                        Re-pin to current child
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        <dl className="grid gap-4 sm:grid-cols-3">
          <div className="min-w-0">
            <dt className="text-xs font-medium text-muted-foreground">
              Inputs
            </dt>
            <dd className="mt-1 space-y-1.5 break-words [overflow-wrap:anywhere]">
              {visibleInputs.length > 0 ? (
                <ul className="space-y-1">
                  {visibleInputs.map((id) => (
                    <li key={id} className="leading-snug">
                      <span>{formatFactLabel(id, catalog)}</span>
                      {advancedMode && (
                        <span className="ml-1.5 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                          {id}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="text-muted-foreground">None declared</span>
              )}
              {remainingInputs.length > 0 && (
                <Collapsible>
                  <CollapsibleTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-8 gap-1 px-2 text-xs text-primary [&[data-state=open]>svg]:rotate-180"
                    >
                      <span>Show {remainingInputs.length} more</span>
                      <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="pt-1.5">
                    <ul className="space-y-1">
                      {remainingInputs.map((id) => (
                        <li key={id} className="leading-snug">
                          <span>{formatFactLabel(id, catalog)}</span>
                          {advancedMode && (
                            <span className="ml-1.5 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                              {id}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </CollapsibleContent>
                </Collapsible>
              )}
            </dd>
          </div>

          <div className="min-w-0">
            <dt className="text-xs font-medium text-muted-foreground">
              Calculated {outputNoun === "deadline" ? "deadlines" : "outputs"}
            </dt>
            <dd className="mt-1 space-y-2 break-words [overflow-wrap:anywhere]">
              {summary.primaryOutputs.length > 0 ? (
                <ul className="space-y-1">
                  {summary.primaryOutputs.map((out) => (
                    <li key={out.key} className="leading-snug">
                      <span>{out.label}</span>
                      {advancedMode && (
                        <span className="ml-1.5 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                          {out.key}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="text-muted-foreground">None declared</span>
              )}

              {summary.legacyOutputs.length > 0 &&
                (advancedMode ? (
                  <div className="space-y-1.5 rounded-md border border-border bg-muted/30 p-2 text-xs">
                    <div className="font-medium text-muted-foreground">
                      Legacy system values ({summary.legacyOutputs.length}) —
                      internal only
                    </div>
                    <ul className="space-y-1.5">
                      {summary.legacyOutputs.map((out) => (
                        <li
                          key={out.key}
                          className="flex flex-wrap items-center gap-1.5"
                        >
                          <span>{out.label}</span>
                          <span className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                            {out.key}
                          </span>
                          <Badge variant="warning" className="text-[10px]">
                            {out.legacyNote ??
                              "Legacy system value (internal only)"}
                          </Badge>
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
                        className="h-8 gap-1 px-2 text-left text-xs text-muted-foreground hover:text-foreground [&[data-state=open]>svg]:rotate-180"
                      >
                        <span className="truncate">
                          Legacy system values ({summary.legacyOutputs.length})
                          — internal only
                        </span>
                        <ChevronDown
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0"
                        />
                      </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent className="pt-1.5">
                      <ul className="space-y-1.5 rounded-md border border-border bg-muted/25 p-2 text-xs">
                        {summary.legacyOutputs.map((out) => (
                          <li
                            key={out.key}
                            className="flex flex-wrap items-center justify-between gap-1.5"
                          >
                            <span className="text-muted-foreground">
                              {out.label}
                            </span>
                            <Badge variant="outline" className="text-[10px]">
                              {out.legacyNote ??
                                "Legacy system value (internal only)"}
                            </Badge>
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
                      className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground [&[data-state=open]>svg]:rotate-180"
                    >
                      <span>
                        Diagnostic outputs ({summary.diagnosticOutputs.length})
                      </span>
                      <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="pt-1">
                    <ul className="space-y-1 rounded-md border border-border bg-muted/20 p-2 font-mono text-[11px] text-muted-foreground">
                      {summary.diagnosticOutputs.map((out) => (
                        <li
                          key={out.key}
                          className="break-all [overflow-wrap:anywhere]"
                        >
                          {out.key}
                        </li>
                      ))}
                    </ul>
                  </CollapsibleContent>
                </Collapsible>
              )}
            </dd>
          </div>

          <div className="min-w-0">
            <dt className="text-xs font-medium text-muted-foreground">
              Possible endings
            </dt>
            <dd className="mt-1 space-y-1 break-words [overflow-wrap:anywhere]">
              {reachableTerminals.length > 0 ? (
                <ul className="space-y-1">
                  {reachableTerminals.map((ending) => (
                    <li key={`${ending.label}-${ending.port}`}>
                      <span>{ending.label}</span>
                      {advancedMode && (
                        <span className="ml-1.5 font-mono text-[11px] text-muted-foreground">
                          {ending.port}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="text-muted-foreground">
                  No reachable final destination declared
                </span>
              )}
            </dd>
          </div>
        </dl>
      </CardContent>
    </Card>
  );
}
