import { ArrowRight, Clock, Layers, Play, Shield } from "lucide-react";
import * as React from "react";
import {
  type EvaluationResult,
  type LifecycleMatrixCell,
  type LogicDocument,
  buildLifecycleMatrixModel,
  formatStateLabel,
} from "../core";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { cn } from "./ui/cn";

export interface LifecycleMatrixLensProps {
  doc: LogicDocument;
  evalResult?: EvaluationResult;
  onTriggerEvent?: (event: string, currentState: string) => void;
  readOnly?: boolean;
  advancedMode?: boolean;
}

/**
 * State x Event lifecycle matrix for interactive `step` states, paired with a
 * Current Waiting Stepper Banner for triggering outbound events during evaluation.
 */
export function LifecycleMatrixLens({
  doc,
  evalResult,
  onTriggerEvent,
  readOnly = false,
  advancedMode = false,
}: LifecycleMatrixLensProps): React.JSX.Element {
  const model = React.useMemo(
    () => buildLifecycleMatrixModel(doc, evalResult),
    [doc, evalResult],
  );

  const cellMap = React.useMemo(() => {
    const map = new Map<string, LifecycleMatrixCell["transitions"]>();
    for (const cell of model.cells) {
      map.set(`${cell.fromStateId}\0${cell.event}`, cell.transitions);
    }
    return map;
  }, [model.cells]);

  if (model.states.length === 0) {
    return (
      <div className="flex items-center gap-2.5 rounded-lg border border-dashed border-border bg-card p-5 text-xs text-muted-foreground">
        <Layers className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span>No interactive step states found in this flow.</span>
      </div>
    );
  }

  const canTrigger = !readOnly && Boolean(onTriggerEvent);
  const waitingStateId = model.currentWaitingStateId;
  const waitingState = waitingStateId
    ? model.states.find((s) => s.id === waitingStateId)
    : undefined;
  const waitingLabel = waitingStateId
    ? formatStateLabel(waitingStateId, doc, advancedMode)
    : undefined;

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3">
      {/* Current Waiting Stepper Banner */}
      {waitingStateId && (
        <section
          aria-label="Current waiting step"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-info/40 bg-info/10 px-3 py-2.5"
        >
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Clock className="h-4 w-4 shrink-0 text-info-foreground" />
            <span className="font-medium text-muted-foreground">
              Waiting at
            </span>
            <Badge variant="info" className="font-semibold">
              {waitingLabel}
            </Badge>
            {waitingState?.screen && (
              <span className="font-mono text-[11px] text-muted-foreground">
                ({waitingState.screen})
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {model.availableEvents.length > 0 ? (
              model.availableEvents.map((event) => (
                <Button
                  key={event}
                  size="sm"
                  variant="default"
                  disabled={!canTrigger}
                  className="h-7 gap-1.5 px-2.5 text-xs"
                  onClick={() => onTriggerEvent?.(event, waitingStateId)}
                >
                  <Play className="h-3 w-3" />
                  {event}
                </Button>
              ))
            ) : (
              <span className="text-xs text-muted-foreground">
                No outbound events available.
              </span>
            )}
          </div>
        </section>
      )}

      {/* State x Event Matrix */}
      {model.events.length === 0 ? (
        <div className="rounded-md border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
          Step states exist, but no event transitions have been configured yet.
        </div>
      ) : (
        <div className="max-h-[520px] overflow-x-auto overflow-y-auto rounded-md border border-border">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="bg-muted/70">
                <th
                  scope="col"
                  className="sticky left-0 top-0 z-30 min-w-[160px] border-b border-r border-border bg-muted px-2.5 py-2 font-semibold text-foreground"
                >
                  State \ Event
                </th>
                {model.events.map((event) => (
                  <th
                    key={event}
                    scope="col"
                    className="sticky top-0 z-20 min-w-[172px] border-b border-r border-border bg-muted px-2.5 py-2 font-semibold text-foreground last:border-r-0"
                  >
                    <span className="block truncate font-mono text-[11px]">
                      {event}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {model.states.map((st) => {
                const isWaiting = st.id === waitingStateId;
                const stateLabel = formatStateLabel(st.id, doc, advancedMode);
                return (
                  <tr
                    key={st.id}
                    data-waiting={isWaiting ? "true" : undefined}
                    className={cn(
                      "border-b border-border last:border-b-0",
                      isWaiting && "bg-info/10",
                    )}
                  >
                    <th
                      scope="row"
                      className={cn(
                        "sticky left-0 z-10 border-r border-border px-2.5 py-2 align-top font-semibold text-foreground",
                        isWaiting ? "bg-info/15" : "bg-card",
                      )}
                    >
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate">{stateLabel}</span>
                          {isWaiting && (
                            <Badge
                              variant="info"
                              className="shrink-0 px-1.5 py-0 text-[10px]"
                            >
                              Waiting
                            </Badge>
                          )}
                        </div>
                        {advancedMode && stateLabel !== st.id && (
                          <span className="truncate font-mono text-[10px] font-normal text-muted-foreground">
                            {st.id}
                          </span>
                        )}
                        {st.screen && (
                          <span className="truncate font-mono text-[10px] font-normal text-muted-foreground">
                            {st.screen}
                          </span>
                        )}
                      </div>
                    </th>

                    {model.events.map((event) => {
                      const transitions =
                        cellMap.get(`${st.id}\0${event}`) ?? [];
                      if (transitions.length === 0) {
                        return (
                          <td
                            key={event}
                            className="border-r border-border px-2.5 py-2 text-center align-middle text-[11px] text-muted-foreground last:border-r-0"
                          >
                            —
                          </td>
                        );
                      }
                      return (
                        <td
                          key={event}
                          className="border-r border-border p-1.5 align-top last:border-r-0"
                        >
                          <div className="flex flex-col gap-1.5">
                            {transitions.map((tr) => {
                              const targetLabel = formatStateLabel(
                                tr.target,
                                doc,
                                advancedMode,
                              );
                              return (
                                <div
                                  key={tr.id}
                                  className={cn(
                                    "flex flex-col gap-1 rounded border p-1.5",
                                    isWaiting
                                      ? "border-info/40 bg-background"
                                      : "border-border/80 bg-background",
                                  )}
                                >
                                  <div className="flex flex-wrap items-center gap-1">
                                    <ArrowRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                                    <Badge
                                      variant="secondary"
                                      className="max-w-full truncate px-1.5 py-0 text-[11px]"
                                    >
                                      {targetLabel}
                                    </Badge>
                                    {tr.hasGuard && (
                                      <Badge
                                        variant="warning"
                                        title="Transition has a guard condition"
                                        className="shrink-0 gap-0.5 px-1.5 py-0 text-[10px]"
                                      >
                                        <Shield className="h-2.5 w-2.5" />
                                        Guarded
                                      </Badge>
                                    )}
                                  </div>
                                  {(tr.label?.trim() || advancedMode) && (
                                    <span className="truncate text-[11px] text-muted-foreground">
                                      {tr.label?.trim() || tr.id}
                                    </span>
                                  )}
                                </div>
                              );
                            })}
                            {onTriggerEvent && (
                              <Button
                                size="sm"
                                variant={isWaiting ? "default" : "outline"}
                                disabled={!canTrigger}
                                className="h-6 w-full justify-center gap-1 px-2 text-[11px]"
                                aria-label={`Trigger ${event} from ${stateLabel}`}
                                onClick={() => onTriggerEvent(event, st.id)}
                              >
                                <Play className="h-2.5 w-2.5" />
                                {event}
                              </Button>
                            )}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
