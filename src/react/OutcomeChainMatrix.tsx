import { Eye, EyeOff, Plus } from "lucide-react";
import * as React from "react";
import {
  type FactCatalog,
  type OutcomeChainStateNode,
  type OutcomeChainTrace,
  type OutcomeDef,
  type OutcomeTransition,
  describeConditionNode,
} from "../core";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { cn } from "./ui/cn";

export interface OutcomeChainMatrixProps {
  state: OutcomeChainStateNode;
  catalog?: FactCatalog;
  trace?: OutcomeChainTrace;
  selectedTransitionId?: string | null;
  onSelectTransition?: (transitionId: string | null) => void;
  onCreateTransition?: (fromId: string, toId: string) => void;
  readOnly?: boolean;
  advancedMode?: boolean;
}

type RunStatus = "fired" | "failed" | "blocked" | null;

const sortOutcomes = (list: readonly OutcomeDef[]): OutcomeDef[] =>
  list
    .map((o, i) => ({ o, i }))
    .sort((a, b) => (a.o.rank ?? a.i) - (b.o.rank ?? b.i) || a.i - b.i)
    .map((x) => x.o);

const matchesFrom = (tr: OutcomeTransition, rowId: string): boolean =>
  rowId === "*"
    ? tr.from === "*" || (Array.isArray(tr.from) && tr.from.includes("*"))
    : tr.from === rowId || (Array.isArray(tr.from) && tr.from.includes(rowId));

function getRunStatus(
  tr: OutcomeTransition,
  fromRowId: string,
  trace?: OutcomeChainTrace,
): RunStatus {
  if (!trace) return null;
  if (
    trace.hops.some(
      (h) =>
        h.transitionId === tr.id &&
        h.to === tr.to &&
        (fromRowId === "*" || h.from === fromRowId),
    )
  ) {
    return "fired";
  }
  const evals = trace.evaluatedTransitions.filter(
    (ev) =>
      ev.transitionId === tr.id &&
      (fromRowId === "*" || ev.evaluatedFromOutcome === fromRowId) &&
      ev.skippedReason !== "from_mismatch",
  );
  if (!evals.length) return null;
  if (evals.some((ev) => !ev.matched && !ev.skippedReason)) return "failed";
  if (evals.some((ev) => Boolean(ev.skippedReason))) return "blocked";
  return null;
}

/** From x To transition matrix for an OutcomeChain state with sticky headers and trace status badges. */
export function OutcomeChainMatrix({
  state,
  catalog,
  trace,
  selectedTransitionId = null,
  onSelectTransition,
  onCreateTransition,
  readOnly = false,
  advancedMode = false,
}: OutcomeChainMatrixProps): React.JSX.Element {
  const sorted = React.useMemo(
    () => sortOutcomes(state.outcomes),
    [state.outcomes],
  );
  const [hideEmpty, setHideEmpty] = React.useState(() => sorted.length > 6);

  const allRows = React.useMemo(
    () => [
      ...sorted.map((o) => ({ id: o.id, label: o.label?.trim() || o.id })),
      { id: "*", label: "Any (*)" },
    ],
    [sorted],
  );

  const cellMap = React.useMemo(() => {
    const map = new Map<string, OutcomeTransition[]>();
    for (const row of allRows) {
      for (const col of sorted) {
        if (row.id === col.id) continue;
        const list = state.transitions
          .filter((tr) => tr.to === col.id && matchesFrom(tr, row.id))
          .map((tr, i) => ({ tr, i }))
          .sort(
            (a, b) => (b.tr.priority ?? 0) - (a.tr.priority ?? 0) || a.i - b.i,
          )
          .map((x) => x.tr);
        if (list.length > 0) map.set(`${row.id}\0${col.id}`, list);
      }
    }
    return map;
  }, [allRows, sorted, state.transitions]);

  const visibleRows = React.useMemo(
    () =>
      hideEmpty
        ? allRows.filter((r) =>
            sorted.some((c) => cellMap.has(`${r.id}\0${c.id}`)),
          )
        : allRows,
    [hideEmpty, allRows, sorted, cellMap],
  );

  const visibleCols = React.useMemo(
    () =>
      hideEmpty
        ? sorted.filter((c) =>
            allRows.some((r) => cellMap.has(`${r.id}\0${c.id}`)),
          )
        : sorted,
    [hideEmpty, sorted, allRows, cellMap],
  );

  const canCreate = !readOnly && Boolean(onCreateTransition);

  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          Transition Matrix ({state.transitions.length}{" "}
          {state.transitions.length === 1 ? "transition" : "transitions"})
        </span>
        <Button
          size="sm"
          variant={hideEmpty ? "secondary" : "outline"}
          onClick={() => setHideEmpty((v) => !v)}
        >
          {hideEmpty ? (
            <Eye className="h-3.5 w-3.5" />
          ) : (
            <EyeOff className="h-3.5 w-3.5" />
          )}
          Hide empty rows/cols
        </Button>
      </div>

      {visibleRows.length === 0 || visibleCols.length === 0 ? (
        <div className="rounded-md border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
          No populated transition cells to display.{" "}
          {hideEmpty && (
            <button
              type="button"
              className="font-medium text-primary hover:underline"
              onClick={() => setHideEmpty(false)}
            >
              Show all rows &amp; columns
            </button>
          )}
        </div>
      ) : (
        <div className="max-h-[520px] overflow-auto rounded-md border border-border">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="bg-muted/70">
                <th
                  scope="col"
                  className="sticky left-0 top-0 z-30 min-w-[124px] border-b border-r border-border bg-muted px-2.5 py-2 font-semibold text-foreground"
                >
                  From \ To
                </th>
                {visibleCols.map((col) => (
                  <th
                    key={col.id}
                    scope="col"
                    className="sticky top-0 z-20 min-w-[164px] border-b border-r border-border bg-muted px-2.5 py-2 font-semibold text-foreground last:border-r-0"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate">
                        {col.label?.trim() || col.id}
                      </span>
                      {trace?.finalOutcomeId === col.id && (
                        <Badge
                          variant="success"
                          className="px-1.5 py-0 text-[10px]"
                        >
                          Final
                        </Badge>
                      )}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((row) => (
                <tr
                  key={row.id}
                  className="border-b border-border last:border-b-0"
                >
                  <th
                    scope="row"
                    className="sticky left-0 z-10 border-r border-border bg-card px-2.5 py-2 align-top font-semibold text-foreground"
                  >
                    <div className="flex flex-col gap-1">
                      <span className="truncate">{row.label}</span>
                      {(trace?.initialOutcomeId === row.id ||
                        state.defaultOutcomeId === row.id) && (
                        <div className="flex flex-wrap gap-1">
                          {trace?.initialOutcomeId === row.id && (
                            <Badge
                              variant="info"
                              className="px-1.5 py-0 text-[10px]"
                            >
                              Base
                            </Badge>
                          )}
                          {state.defaultOutcomeId === row.id && (
                            <Badge
                              variant="outline"
                              className="px-1.5 py-0 text-[10px]"
                            >
                              Default
                            </Badge>
                          )}
                        </div>
                      )}
                    </div>
                  </th>

                  {visibleCols.map((col) => {
                    if (row.id === col.id) {
                      return (
                        <td
                          key={col.id}
                          className="border-r border-border bg-muted/35 px-2.5 py-2 text-center align-middle text-[11px] text-muted-foreground last:border-r-0"
                        >
                          Base / Stays
                        </td>
                      );
                    }
                    const list = cellMap.get(`${row.id}\0${col.id}`) ?? [];
                    return (
                      <td
                        key={col.id}
                        className="border-r border-border p-1.5 align-top last:border-r-0"
                      >
                        <div className="flex flex-col gap-1.5">
                          {list.map((tr) => {
                            const sel = selectedTransitionId === tr.id;
                            const st = getRunStatus(tr, row.id, trace);
                            const summary = describeConditionNode(
                              tr.when,
                              catalog,
                              { style: advancedMode ? "technical" : "plain" },
                            );
                            return (
                              <button
                                key={tr.id}
                                type="button"
                                onClick={() => onSelectTransition?.(tr.id)}
                                title={summary}
                                className={cn(
                                  "flex w-full flex-col gap-1 rounded border p-1.5 text-left transition-colors",
                                  sel
                                    ? "border-primary bg-primary/10 ring-1 ring-primary"
                                    : "border-border/80 bg-background hover:bg-accent/50",
                                  tr.enabled === false && "opacity-55",
                                )}
                              >
                                <div className="flex items-center justify-between gap-1">
                                  <span className="truncate font-medium text-foreground">
                                    {tr.label?.trim() ||
                                      (advancedMode ? tr.id : "Transition")}
                                  </span>
                                  <Badge
                                    variant="secondary"
                                    className="shrink-0 px-1 py-0 text-[10px]"
                                  >
                                    #{tr.priority ?? 0}
                                  </Badge>
                                </div>
                                <span className="line-clamp-2 text-[11px] text-muted-foreground">
                                  {summary}
                                </span>
                                {st && (
                                  <div>
                                    <Badge
                                      variant={
                                        st === "fired"
                                          ? "success"
                                          : st === "failed"
                                            ? "destructive"
                                            : "warning"
                                      }
                                      className="px-1.5 py-0 text-[10px]"
                                    >
                                      {st === "fired"
                                        ? "✓ Fired"
                                        : st === "failed"
                                          ? "✕ Failed"
                                          : "⊘ Blocked"}
                                    </Badge>
                                  </div>
                                )}
                              </button>
                            );
                          })}
                          {canCreate && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-6 w-full justify-center border border-dashed border-border/70 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                              aria-label={`Add transition from ${row.label} to ${col.label?.trim() || col.id}`}
                              onClick={() =>
                                onCreateTransition?.(row.id, col.id)
                              }
                            >
                              <Plus className="h-3 w-3" />
                            </Button>
                          )}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
