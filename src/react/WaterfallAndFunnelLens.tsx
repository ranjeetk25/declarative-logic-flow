import { ArrowRight, Calculator, Check, Filter, Minus, X } from "lucide-react";
import * as React from "react";
import {
  type EvaluationResult,
  type FactCatalog,
  type LogicDocument,
  type WaterfallStep,
  buildGatekeeperFunnelModel,
  buildWaterfallModel,
  formatFactLabel,
  formatStateLabel,
} from "../core";
import { Badge } from "./ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "./ui/card";
import { cn } from "./ui/cn";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";

export interface WaterfallAndFunnelLensProps {
  doc: LogicDocument;
  mode: "waterfall" | "gatekeeperFunnel";
  evalResult?: EvaluationResult;
  bulkResults?: readonly EvaluationResult[];
  catalog?: FactCatalog;
  advancedMode?: boolean;
}

const STEP_META: Record<
  WaterfallStep["kind"],
  { label: string; variant: "outline" | "info" | "warning" | "success" }
> = {
  base: { label: "Base", variant: "outline" },
  delta: { label: "Delta", variant: "info" },
  clamp: { label: "Clamp", variant: "warning" },
  total: { label: "Total", variant: "success" },
};

function fmtNum(n: number, signed = false): string {
  if (!Number.isFinite(n)) return "—";
  const body = Number.isInteger(n)
    ? String(n)
    : Number(n.toFixed(2)).toString();
  return signed && n > 0 ? `+${body}` : body;
}

function WaterfallView({
  doc,
  evalResult,
  catalog,
  advancedMode = false,
}: Omit<
  WaterfallAndFunnelLensProps,
  "mode" | "bulkResults"
>): React.JSX.Element {
  const model = React.useMemo(
    () => buildWaterfallModel(doc, evalResult),
    [doc, evalResult],
  );

  if (model.steps.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-card p-8 text-center text-xs text-muted-foreground">
        <Calculator className="h-5 w-5 opacity-60" />
        <p>No calculation steps were found in this document.</p>
      </div>
    );
  }

  const maxAbs = Math.max(
    1,
    ...model.steps.map((s) => Math.abs(s.activeValue ?? s.value ?? 0)),
  );
  const hasActive = evalResult !== undefined;

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Calculator className="h-4 w-4 text-primary" />
            <CardTitle className="text-sm">Calculation Receipt</CardTitle>
            <Badge variant="secondary" className="text-[11px]">
              {model.steps.length} step{model.steps.length === 1 ? "" : "s"}
            </Badge>
          </div>
          {model.finalTotal !== undefined && (
            <Badge variant="success" className="font-mono text-xs tabular-nums">
              Final Total: {fmtNum(model.finalTotal)}
            </Badge>
          )}
        </div>
        <CardDescription className="text-xs">
          Ordered accumulation from base values through deltas and clamps.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-[80px]">Stage</TableHead>
              <TableHead>Step</TableHead>
              <TableHead className="w-[150px]">Delta Bar</TableHead>
              <TableHead className="text-right">
                {hasActive ? "Active Value" : "Value"}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {model.steps.map((step) => {
              const meta = STEP_META[step.kind];
              const displayNum = hasActive ? step.activeValue : step.value;
              const barNum = step.activeValue ?? step.value;
              const pct =
                barNum !== undefined
                  ? Math.min(100, (Math.abs(barNum) / maxAbs) * 100)
                  : 0;
              const isNeg = (barNum ?? 0) < 0;
              const isTotal = step.kind === "total";
              const label =
                catalog && Object.hasOwn(catalog.facts, step.id)
                  ? formatFactLabel(step.id, catalog)
                  : step.label;
              return (
                <TableRow
                  key={step.id}
                  className={cn(isTotal && "bg-muted/40 font-semibold")}
                >
                  <TableCell>
                    <Badge variant={meta.variant} className="text-[10px]">
                      {meta.label}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <div className="text-sm text-foreground">{label}</div>
                    {step.expressionText && (
                      <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                        {step.expressionText}
                      </div>
                    )}
                    {advancedMode && (
                      <div className="font-mono text-[10px] text-muted-foreground/80">
                        id: {step.id}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    {barNum !== undefined ? (
                      <div
                        className="grid grid-cols-2 items-center gap-0.5"
                        title={fmtNum(barNum, step.kind === "delta")}
                      >
                        <div className="flex justify-end">
                          {isNeg && (
                            <div
                              className="h-2.5 rounded-l-sm bg-amber-500/80"
                              style={{ width: `${pct}%` }}
                            />
                          )}
                        </div>
                        <div className="flex justify-start border-l border-border pl-0.5">
                          {!isNeg && barNum !== 0 && (
                            <div
                              className={cn(
                                "h-2.5 rounded-r-sm",
                                isTotal ? "bg-emerald-500" : "bg-sky-500/80",
                              )}
                              style={{ width: `${pct}%` }}
                            />
                          )}
                        </div>
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {displayNum !== undefined ? (
                      <span
                        className={cn(
                          step.kind === "delta" && displayNum > 0
                            ? "text-emerald-600 dark:text-emerald-400"
                            : step.kind === "delta" && displayNum < 0
                              ? "text-amber-600 dark:text-amber-400"
                              : "text-foreground",
                        )}
                      >
                        {fmtNum(displayNum, step.kind === "delta")}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function FunnelView({
  doc,
  evalResult,
  bulkResults,
  advancedMode = false,
}: Omit<WaterfallAndFunnelLensProps, "mode" | "catalog">): React.JSX.Element {
  const model = React.useMemo(
    () => buildGatekeeperFunnelModel(doc, evalResult, bulkResults),
    [doc, evalResult, bulkResults],
  );

  if (model.gates.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-card p-8 text-center text-xs text-muted-foreground">
        <Filter className="h-5 w-5 opacity-60" />
        <p>No sequential gatekeeper stages were detected in this document.</p>
      </div>
    );
  }

  const stopGate = model.activeStopGateId
    ? model.gates.find((g) => g.stateId === model.activeStopGateId)
    : undefined;

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Filter className="h-4 w-4 text-primary" />
            <CardTitle className="text-sm">Gatekeeper Funnel</CardTitle>
            <Badge variant="secondary" className="text-[11px]">
              {model.gates.length} gate{model.gates.length === 1 ? "" : "s"}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {evalResult &&
              (stopGate ? (
                <Badge variant="destructive" className="gap-1">
                  <X className="h-3 w-3" />
                  Stopped at {stopGate.label}
                </Badge>
              ) : (
                <Badge variant="success" className="gap-1">
                  <Check className="h-3 w-3" />
                  All gates passed
                </Badge>
              ))}
            {model.totalBulkRuns > 0 && (
              <Badge variant="info" className="tabular-nums">
                {model.totalBulkRuns} bulk run
                {model.totalBulkRuns === 1 ? "" : "s"}
              </Badge>
            )}
          </div>
        </div>
        <CardDescription className="text-xs">
          Sequential pass/stop checklist evaluated in order.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="flex flex-col gap-2.5">
          {model.gates.map((gate, idx) => {
            const hasBulk =
              model.totalBulkRuns > 0 && gate.bulkTotalCount !== undefined;
            const bulkTotal = gate.bulkTotalCount ?? 0;
            const bulkPass = gate.bulkPassCount ?? 0;
            const passPct = bulkTotal > 0 ? (bulkPass / bulkTotal) * 100 : 0;

            return (
              <li
                key={gate.stateId}
                className={cn(
                  "rounded-lg border p-3 transition-colors",
                  gate.status === "stopped"
                    ? "border-danger/50 bg-danger/5"
                    : gate.status === "passed"
                      ? "border-success/40 bg-success/5"
                      : "border-border bg-card",
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-xs font-semibold tabular-nums text-foreground">
                      {idx + 1}
                    </span>
                    <div>
                      <div className="text-sm font-medium text-foreground">
                        {gate.label}
                      </div>
                      {advancedMode && (
                        <div className="font-mono text-[11px] text-muted-foreground">
                          {gate.stateId}
                        </div>
                      )}
                    </div>
                  </div>
                  {gate.status === "passed" && (
                    <Badge variant="success" className="gap-1">
                      <Check className="h-3 w-3" />
                      Pass
                    </Badge>
                  )}
                  {gate.status === "stopped" && (
                    <Badge variant="destructive" className="gap-1">
                      <X className="h-3 w-3" />
                      Stop
                    </Badge>
                  )}
                  {gate.status === "skipped" && (
                    <Badge variant="secondary" className="gap-1">
                      <Minus className="h-3 w-3" />
                      Skipped
                    </Badge>
                  )}
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 pl-8 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1">
                    <ArrowRight className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                    Pass:{" "}
                    <span className="font-medium text-foreground">
                      {formatStateLabel(gate.passTarget, doc)}
                    </span>
                  </span>
                  {gate.failTargets.length > 0 && (
                    <span className="inline-flex flex-wrap items-center gap-1">
                      <X className="h-3 w-3 text-danger-foreground" />
                      Stop targets:{" "}
                      {gate.failTargets.map((ft) => (
                        <Badge
                          key={ft}
                          variant="outline"
                          className="px-1.5 py-0 text-[11px] font-normal"
                        >
                          {formatStateLabel(ft, doc)}
                          {advancedMode ? ` (${ft})` : ""}
                        </Badge>
                      ))}
                    </span>
                  )}
                </div>

                {hasBulk && (
                  <div className="mt-2.5 pl-8">
                    <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
                      <span>Corpus pass rate</span>
                      <span className="font-medium text-foreground">
                        {passPct.toFixed(1)}% ({bulkPass}/{bulkTotal})
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={cn(
                          "h-full rounded-full transition-all",
                          passPct >= 75
                            ? "bg-emerald-500"
                            : passPct >= 40
                              ? "bg-amber-500"
                              : "bg-rose-500",
                        )}
                        style={{
                          width: `${Math.min(100, Math.max(0, passPct))}%`,
                        }}
                      />
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      </CardContent>
    </Card>
  );
}

/** Dual-mode calculation waterfall receipt and gatekeeper funnel checklist lens. */
export function WaterfallAndFunnelLens(
  props: WaterfallAndFunnelLensProps,
): React.JSX.Element {
  return props.mode === "gatekeeperFunnel" ? (
    <FunnelView
      doc={props.doc}
      evalResult={props.evalResult}
      bulkResults={props.bulkResults}
      advancedMode={props.advancedMode}
    />
  ) : (
    <WaterfallView
      doc={props.doc}
      evalResult={props.evalResult}
      catalog={props.catalog}
      advancedMode={props.advancedMode}
    />
  );
}
