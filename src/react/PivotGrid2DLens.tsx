import { AlertTriangle, Grid2x2, Plus } from "lucide-react";
import * as React from "react";
import {
  type ConditionPredicate,
  type DecisionTableRow,
  type DecisionTableStateNode,
  type FactCatalog,
  type StateTraceStep,
  buildPivotGridModel,
  describeDerivedExpr,
  formatFactLabel,
  isForbiddenObjectKey,
} from "../core";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { cn } from "./ui/cn";
import { Select } from "./ui/select";

export interface PivotGrid2DLensProps {
  state: DecisionTableStateNode;
  catalog?: FactCatalog;
  traceStep?: StateTraceStep;
  onChangeState?: (nextState: DecisionTableStateNode) => void;
  readOnly?: boolean;
  advancedMode?: boolean;
}

const ALL_FILTER = "*";

function formatVal(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value)) return `[${value.map(formatVal).join(", ")}]`;
  try {
    return JSON.stringify(value);
  } catch {
    return "[object]";
  }
}

function summarizeRowOutputs(
  row: DecisionTableRow,
  catalog?: FactCatalog,
  advancedMode = false,
): string[] {
  const parts: string[] = [];
  const labelOf = (k: string) =>
    advancedMode ? k : formatFactLabel(k, catalog);
  for (const [k, v] of Object.entries(row.output ?? {})) {
    if (!isForbiddenObjectKey(k)) parts.push(`${labelOf(k)}: ${formatVal(v)}`);
  }
  for (const [k, expr] of Object.entries(row.outputExpressions ?? {})) {
    if (!isForbiddenObjectKey(k)) {
      parts.push(`${labelOf(k)} = ${describeDerivedExpr(expr, catalog).text}`);
    }
  }
  if (row.target) parts.push(`-> ${row.target}`);
  return parts;
}

function nextRowId(rows: readonly DecisionTableRow[]): string {
  const existing = new Set(rows.map((r) => r.id));
  let idx = rows.length + 1;
  while (existing.has(`row_${idx}`)) idx++;
  return `row_${idx}`;
}

function clonePred(
  pred: ConditionPredicate | undefined,
  factId: string,
): ConditionPredicate {
  if (!pred || pred.op === "any") return { op: "any", fact: factId };
  if (pred.op === "in" || pred.op === "notIn") {
    return { ...pred, value: [...pred.value] };
  }
  return { ...pred };
}

function PivotRowCard({
  row,
  isActive,
  catalog,
  advancedMode,
}: {
  row: DecisionTableRow;
  isActive: boolean;
  catalog?: FactCatalog;
  advancedMode: boolean;
}) {
  const outputs = summarizeRowOutputs(row, catalog, advancedMode);
  const showHeader = Boolean(row.label) || isActive || advancedMode;
  return (
    <div
      data-active={isActive ? "true" : undefined}
      className={cn(
        "flex flex-col gap-1 rounded border p-1.5",
        isActive
          ? "border-success bg-success/10 ring-1 ring-success"
          : "border-border/80 bg-background",
        row.enabled === false && "opacity-55",
      )}
    >
      {showHeader && (
        <div className="flex items-center justify-between gap-1">
          <span className="truncate font-medium text-foreground">
            {row.label?.trim() || (advancedMode ? row.id : "Rule")}
          </span>
          {isActive && (
            <Badge
              variant="success"
              className="shrink-0 px-1.5 py-0 text-[10px]"
            >
              Active
            </Badge>
          )}
        </div>
      )}
      {outputs.length > 0 ? (
        <div className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
          {outputs.map((line, i) => (
            <span key={`${row.id}-${i}`} className="truncate" title={line}>
              {line}
            </span>
          ))}
        </div>
      ) : (
        <span className="text-[11px] italic text-muted-foreground">
          No output
        </span>
      )}
    </div>
  );
}

/** 2D Pivot Grid Lens for DecisionTable states with axis selectors, filters, gaps, and 1-click row creation. */
export function PivotGrid2DLens({
  state,
  catalog,
  traceStep,
  onChangeState,
  readOnly = false,
  advancedMode = false,
}: PivotGrid2DLensProps): React.JSX.Element {
  const [selectedRow, setSelectedRow] = React.useState(
    () => state.inputs[0] ?? "",
  );
  const [selectedCol, setSelectedCol] = React.useState(
    () => state.inputs[1] ?? "",
  );
  const [filters, setFilters] = React.useState<Record<string, string>>({});

  const rowFact = state.inputs.includes(selectedRow)
    ? selectedRow
    : (state.inputs[0] ?? "");
  const colFact =
    state.inputs.includes(selectedCol) && selectedCol !== rowFact
      ? selectedCol
      : (state.inputs.find((f) => f !== rowFact) ?? "");

  const model = React.useMemo(
    () =>
      buildPivotGridModel(state, traceStep, {
        rowFact: rowFact || undefined,
        colFact: colFact || undefined,
        filters,
      }),
    [state, traceStep, rowFact, colFact, filters],
  );

  const activeSet = React.useMemo(
    () => new Set(model.activeRowIds),
    [model.activeRowIds],
  );

  const bucketPreds = React.useMemo(() => {
    const rowMap = new Map<string, ConditionPredicate>();
    const colMap = new Map<string, ConditionPredicate>();
    const rf = model.rowFact;
    const cf = model.colFact;
    for (const rb of model.rowBuckets) {
      const rCells = Object.hasOwn(model.cells, rb.key)
        ? model.cells[rb.key]
        : undefined;
      if (!rCells) continue;
      for (const cb of model.colBuckets) {
        const first = Object.hasOwn(rCells, cb.key)
          ? rCells[cb.key]?.[0]
          : undefined;
        if (!first) continue;
        if (rf && !rowMap.has(rb.key)) {
          rowMap.set(rb.key, clonePred(first.cells[rf], rf));
        }
        if (cf && !colMap.has(cb.key)) {
          colMap.set(cb.key, clonePred(first.cells[cf], cf));
        }
      }
    }
    return { rowMap, colMap };
  }, [model]);

  if (state.inputs.length < 2) {
    return (
      <div className="flex items-center gap-2.5 rounded-lg border border-dashed border-border bg-card p-5 text-xs text-muted-foreground">
        <Grid2x2 className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span>Add at least 2 input columns to view as a 2D pivot grid.</span>
      </div>
    );
  }

  const factLabel = (id: string) => {
    const lbl = formatFactLabel(id, catalog);
    return advancedMode && lbl !== id ? `${lbl} (${id})` : lbl;
  };
  const inputOptions = state.inputs.map((id) => ({
    value: id,
    label: factLabel(id),
  }));
  const canEdit = !readOnly && Boolean(onChangeState);

  const handleAddRow = (rk: string, ck: string) => {
    if (!canEdit || !onChangeState || !model.rowFact || !model.colFact) return;
    const cells: Record<string, ConditionPredicate> = {};
    const rf = model.rowFact;
    const cf = model.colFact;
    if (!isForbiddenObjectKey(rf)) {
      cells[rf] = clonePred(bucketPreds.rowMap.get(rk), rf);
    }
    if (!isForbiddenObjectKey(cf)) {
      cells[cf] = clonePred(bucketPreds.colMap.get(ck), cf);
    }
    const sample = Object.values(model.cells)
      .flatMap((cols) => Object.values(cols))
      .flat()[0];
    for (const ef of model.extraFacts) {
      if (isForbiddenObjectKey(ef)) continue;
      const pinned = Object.hasOwn(filters, ef) ? filters[ef] : undefined;
      if (
        pinned &&
        pinned !== ALL_FILTER &&
        sample &&
        Object.hasOwn(sample.cells, ef)
      ) {
        cells[ef] = clonePred(sample.cells[ef], ef);
      }
    }
    onChangeState({
      ...state,
      rows: [
        ...state.rows,
        { id: nextRowId(state.rows), enabled: true, cells, output: {} },
      ],
    });
  };

  const rowHeader = model.rowFact ? factLabel(model.rowFact) : "Row";
  const colHeader = model.colFact ? factLabel(model.colFact) : "Column";

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            Row Fact
          </span>
          <Select
            aria-label="Row Fact"
            value={rowFact}
            options={inputOptions}
            onValueChange={(next) => {
              if (next === colFact) setSelectedCol(rowFact);
              setSelectedRow(next);
            }}
          />
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            Col Fact
          </span>
          <Select
            aria-label="Col Fact"
            value={colFact}
            options={inputOptions}
            onValueChange={(next) => {
              if (next === rowFact) setSelectedRow(colFact);
              setSelectedCol(next);
            }}
          />
        </div>
        {model.extraFacts.map((ef) => {
          const opts =
            (Object.hasOwn(model.extraFactOptions, ef)
              ? model.extraFactOptions[ef]
              : undefined) ?? [];
          const val =
            (Object.hasOwn(filters, ef) ? filters[ef] : undefined) ||
            ALL_FILTER;
          return (
            <div key={ef} className="flex items-center gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                {factLabel(ef)}
              </span>
              <Select
                aria-label={`Filter ${factLabel(ef)}`}
                value={val}
                options={[
                  { value: ALL_FILTER, label: "All (*)" },
                  ...opts
                    .filter((o) => o !== ALL_FILTER)
                    .map((o) => ({ value: o, label: o })),
                ]}
                onValueChange={(next) => {
                  if (!isForbiddenObjectKey(ef)) {
                    setFilters((prev) => ({ ...prev, [ef]: next }));
                  }
                }}
              />
            </div>
          );
        })}
      </div>

      {model.numericGaps.length > 0 && (
        <output className="flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-semibold text-warning-foreground">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            Numeric range gaps detected
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {model.numericGaps.map((gap) => {
              const l = gap.fromInclusive ? "[" : "(";
              const r = gap.toInclusive ? "]" : ")";
              return (
                <Badge
                  key={`${gap.factId}:${l}${gap.from},${gap.to}${r}`}
                  variant="warning"
                  title={gap.description}
                  className="font-mono text-[11px]"
                >
                  {formatFactLabel(gap.factId, catalog)}: {l}
                  {gap.from}, {gap.to}
                  {r}
                </Badge>
              );
            })}
          </div>
        </output>
      )}

      {model.rowBuckets.length === 0 || model.colBuckets.length === 0 ? (
        <div className="rounded-md border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
          No matching decision table rows for the current axis selection and
          filters.
        </div>
      ) : (
        <div className="max-h-[520px] overflow-x-auto overflow-y-auto rounded-md border border-border">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="bg-muted/70">
                <th
                  scope="col"
                  className="sticky left-0 top-0 z-30 min-w-[140px] border-b border-r border-border bg-muted px-2.5 py-2 font-semibold text-foreground"
                >
                  <span
                    className="block truncate"
                    title={`${rowHeader} \\ ${colHeader}`}
                  >
                    {rowHeader} \ {colHeader}
                  </span>
                </th>
                {model.colBuckets.map((col) => (
                  <th
                    key={col.key}
                    scope="col"
                    className="sticky top-0 z-20 min-w-[160px] border-b border-r border-border bg-muted px-2.5 py-2 font-semibold text-foreground last:border-r-0"
                  >
                    <span className="block truncate font-mono text-[11px]">
                      {col.label}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {model.rowBuckets.map((rb) => {
                const rowCells = Object.hasOwn(model.cells, rb.key)
                  ? model.cells[rb.key]
                  : undefined;
                return (
                  <tr
                    key={rb.key}
                    className="border-b border-border last:border-b-0"
                  >
                    <th
                      scope="row"
                      className="sticky left-0 z-10 border-r border-border bg-card px-2.5 py-2 align-top font-mono text-[11px] font-semibold text-foreground"
                    >
                      <span className="block truncate">{rb.label}</span>
                    </th>
                    {model.colBuckets.map((cb) => {
                      const rows =
                        (rowCells && Object.hasOwn(rowCells, cb.key)
                          ? rowCells[cb.key]
                          : undefined) ?? [];
                      const hasActive = rows.some((r) => activeSet.has(r.id));
                      return (
                        <td
                          key={cb.key}
                          className={cn(
                            "border-r border-border p-1.5 align-top last:border-r-0",
                            hasActive && "bg-success/5",
                          )}
                        >
                          {rows.length === 0 ? (
                            canEdit ? (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 w-full justify-center gap-1 border border-dashed border-border/80 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                                aria-label={`Add row for ${rb.label} and ${cb.label}`}
                                onClick={() => handleAddRow(rb.key, cb.key)}
                              >
                                <Plus className="h-3 w-3" />
                                Add
                              </Button>
                            ) : (
                              <span className="block py-1 text-center text-[11px] text-muted-foreground">
                                —
                              </span>
                            )
                          ) : (
                            <div className="flex flex-col gap-1.5">
                              {rows.map((row) => (
                                <PivotRowCard
                                  key={row.id}
                                  row={row}
                                  isActive={activeSet.has(row.id)}
                                  catalog={catalog}
                                  advancedMode={advancedMode}
                                />
                              ))}
                            </div>
                          )}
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
