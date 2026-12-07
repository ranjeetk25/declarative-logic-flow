import { Activity, AlertTriangle } from "lucide-react";
import * as React from "react";
import {
  type EvaluationResult,
  type OutcomeChainStateNode,
  type OutcomeDef,
  type OutcomeTransitionDirection,
  buildOutcomeChainFlowSummary,
  inferTransitionDirection,
} from "../core";
import { Badge } from "./ui/badge";
import { cn } from "./ui/cn";

export interface OutcomeChainSankeyProps {
  state: OutcomeChainStateNode;
  results: readonly EvaluationResult[];
  onSelectOutcome?: (outcomeId: string) => void;
  advancedMode?: boolean;
}

interface ColNode {
  id: string;
  label: string;
  count: number;
  y: number;
  h: number;
}

const BAND_FILL: Record<OutcomeTransitionDirection, string> = {
  promote: "fill-emerald-500/35 hover:fill-emerald-500/55",
  demote: "fill-amber-500/35 hover:fill-amber-500/55",
  lateral: "fill-slate-400/30 hover:fill-slate-400/50",
  override: "fill-sky-500/35 hover:fill-sky-500/55",
};

const sortOutcomes = (list: readonly OutcomeDef[]): OutcomeDef[] =>
  list
    .map((o, i) => ({ o, i }))
    .sort((a, b) => (a.o.rank ?? a.i) - (b.o.rank ?? b.i) || a.i - b.i)
    .map((x) => x.o);

const fmtPct = (n: number, total: number): string => {
  if (total <= 0) return "0%";
  const pct = (n / total) * 100;
  return pct >= 10 || Number.isInteger(pct)
    ? `${Math.round(pct)}%`
    : `${pct.toFixed(1)}%`;
};

function layoutColumn(
  ids: readonly string[],
  counts: Readonly<Record<string, number>>,
  labelOf: (id: string) => string,
  total: number,
  topY: number,
  usableH: number,
  gap: number,
): ColNode[] {
  const active = ids.filter((id) => (counts[id] ?? 0) > 0);
  if (!active.length) return [];
  const scaleH = Math.max(40, usableH - Math.max(0, active.length - 1) * gap);
  let y = topY;
  return active.map((id) => {
    const count = counts[id] ?? 0;
    const h = Math.max(14, (count / total) * scaleH);
    const node: ColNode = { id, label: labelOf(id), count, y, h };
    y += h + gap;
    return node;
  });
}

/** Pure-SVG Initial -> Final outcome alluvial/Sankey distribution diagram. */
export function OutcomeChainSankey({
  state,
  results,
  onSelectOutcome,
  advancedMode = false,
}: OutcomeChainSankeyProps): React.JSX.Element {
  const summary = React.useMemo(
    () => buildOutcomeChainFlowSummary(state, results),
    [state, results],
  );
  const sorted = React.useMemo(
    () => sortOutcomes(state.outcomes),
    [state.outcomes],
  );
  const labelMap = React.useMemo(
    () => new Map(state.outcomes.map((o) => [o.id, o.label?.trim() || o.id])),
    [state.outcomes],
  );
  const trLabelMap = React.useMemo(
    () =>
      new Map(state.transitions.map((t) => [t.id, t.label?.trim() || t.id])),
    [state.transitions],
  );
  const labelOf = (id: string) => labelMap.get(id) ?? id;

  if (summary.totalRuns === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-card p-8 text-center text-xs text-muted-foreground">
        <Activity className="h-5 w-5 opacity-60" />
        <p>Run scenarios or bulk tests to see initial-to-final outcome flow.</p>
      </div>
    );
  }

  const orderedIds = [
    ...sorted.map((o) => o.id),
    ...Object.keys(summary.initialCounts).filter((id) => !labelMap.has(id)),
    ...Object.keys(summary.finalCounts).filter(
      (id) => !labelMap.has(id) && !Object.hasOwn(summary.initialCounts, id),
    ),
  ];

  const SVG_W = 640;
  const TOP_Y = 32;
  const GAP = 12;
  const BAR_W = 16;
  const LEFT_X = 176;
  const RIGHT_X = SVG_W - 176 - BAR_W;
  const usableH = Math.max(
    180,
    Math.max(
      Object.keys(summary.initialCounts).length,
      Object.keys(summary.finalCounts).length,
    ) * 38,
  );

  const leftNodes = layoutColumn(
    orderedIds,
    summary.initialCounts,
    labelOf,
    summary.totalRuns,
    TOP_Y,
    usableH,
    GAP,
  );
  const rightNodes = layoutColumn(
    orderedIds,
    summary.finalCounts,
    labelOf,
    summary.totalRuns,
    TOP_Y,
    usableH,
    GAP,
  );

  const leftMap = new Map(leftNodes.map((n) => [n.id, n]));
  const rightMap = new Map(rightNodes.map((n) => [n.id, n]));
  const lCur = new Map(leftNodes.map((n) => [n.id, n.y]));
  const rCur = new Map(rightNodes.map((n) => [n.id, n.y]));
  const svgH =
    Math.max(
      ...leftNodes.map((n) => n.y + n.h),
      ...rightNodes.map((n) => n.y + n.h),
      TOP_Y + 120,
    ) + 20;
  const cx = (LEFT_X + BAR_W + RIGHT_X) / 2;

  const bands = summary.flowPairs
    .map((pair) => {
      const s = leftMap.get(pair.from);
      const t = rightMap.get(pair.to);
      if (!s || !t) return null;
      const sh = (pair.count / s.count) * s.h;
      const th = (pair.count / t.count) * t.h;
      const y0 = lCur.get(pair.from) ?? s.y;
      const y1 = rCur.get(pair.to) ?? t.y;
      lCur.set(pair.from, y0 + sh);
      rCur.set(pair.to, y1 + th);
      const x0 = LEFT_X + BAR_W;
      const d = `M ${x0} ${y0} C ${cx} ${y0}, ${cx} ${y1}, ${RIGHT_X} ${y1} L ${RIGHT_X} ${y1 + th} C ${cx} ${y1 + th}, ${cx} ${y0 + sh}, ${x0} ${y0 + sh} Z`;
      const dir =
        pair.from === pair.to
          ? "lateral"
          : inferTransitionDirection(state.outcomes, pair.from, pair.to);
      return { key: `${pair.from}\0${pair.to}`, ...pair, d, dir };
    })
    .filter((b): b is NonNullable<typeof b> => b !== null);

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">
          Initial → Final Outcome Flow
        </span>
        <Badge variant="secondary">
          {summary.totalRuns} {summary.totalRuns === 1 ? "run" : "runs"}
        </Badge>
      </div>

      <div className="overflow-x-auto rounded-md border border-border/70 bg-background/60 p-2">
        <div className="relative" style={{ width: SVG_W, height: svgH }}>
          <svg
            role="img"
            aria-label="Initial to final outcome distribution Sankey diagram"
            viewBox={`0 0 ${SVG_W} ${svgH}`}
            width={SVG_W}
            height={svgH}
            className="block select-none"
          >
            <title>Initial to final outcome distribution Sankey diagram</title>
            <text
              x={LEFT_X + BAR_W}
              y={16}
              textAnchor="end"
              className="fill-muted-foreground text-[11px] font-semibold"
            >
              Initial Outcome
            </text>
            <text
              x={RIGHT_X}
              y={16}
              textAnchor="start"
              className="fill-muted-foreground text-[11px] font-semibold"
            >
              Final Outcome
            </text>
            {bands.map((b) => (
              <path
                key={b.key}
                d={b.d}
                className={cn("transition-colors", BAND_FILL[b.dir])}
              >
                <title>
                  {`${labelOf(b.from)} → ${labelOf(b.to)}: ${b.count} (${fmtPct(b.count, summary.totalRuns)})`}
                </title>
              </path>
            ))}
            {leftNodes.map((n) => (
              <rect
                key={`lb-${n.id}`}
                x={LEFT_X}
                y={n.y}
                width={BAR_W}
                height={n.h}
                rx={3}
                className="fill-primary/80"
              />
            ))}
            {rightNodes.map((n) => (
              <rect
                key={`rb-${n.id}`}
                x={RIGHT_X}
                y={n.y}
                width={BAR_W}
                height={n.h}
                rx={3}
                className="fill-emerald-600/80 dark:fill-emerald-400/80"
              />
            ))}
          </svg>

          {leftNodes.map((n) => (
            <button
              key={`l-${n.id}`}
              type="button"
              disabled={!onSelectOutcome}
              onClick={() => onSelectOutcome?.(n.id)}
              style={{ left: 0, top: n.y, width: LEFT_X - 6, height: n.h }}
              className="absolute flex items-center justify-end truncate pr-1 text-right text-[11px] font-medium text-foreground hover:text-primary disabled:cursor-default disabled:hover:text-foreground"
            >
              <span className="truncate">
                {`${n.label} · ${n.count} (${fmtPct(n.count, summary.totalRuns)})`}
              </span>
            </button>
          ))}

          {rightNodes.map((n) => (
            <button
              key={`r-${n.id}`}
              type="button"
              disabled={!onSelectOutcome}
              onClick={() => onSelectOutcome?.(n.id)}
              style={{
                left: RIGHT_X + BAR_W + 6,
                top: n.y,
                width: SVG_W - (RIGHT_X + BAR_W + 6),
                height: n.h,
              }}
              className="absolute flex items-center justify-start truncate pl-1 text-left text-[11px] font-medium text-foreground hover:text-primary disabled:cursor-default disabled:hover:text-foreground"
            >
              <span className="truncate">
                {`${n.label} · ${n.count} (${fmtPct(n.count, summary.totalRuns)})`}
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 border-t border-border pt-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 font-medium text-muted-foreground">
            <AlertTriangle className="h-3.5 w-3.5" />
            0-hit outcomes:
          </span>
          {summary.deadOutcomes.length === 0 ? (
            <Badge variant="success">None</Badge>
          ) : (
            summary.deadOutcomes.map((id) =>
              onSelectOutcome ? (
                <button
                  key={id}
                  type="button"
                  onClick={() => onSelectOutcome(id)}
                  className="rounded-md focus:outline-none focus:ring-1 focus:ring-ring"
                >
                  <Badge variant="warning">
                    {advancedMode ? id : labelOf(id)}
                  </Badge>
                </button>
              ) : (
                <Badge key={id} variant="warning">
                  {advancedMode ? id : labelOf(id)}
                </Badge>
              ),
            )
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-muted-foreground">
            Never-fired transitions:
          </span>
          {summary.deadTransitions.length === 0 ? (
            <Badge variant="success">None</Badge>
          ) : (
            summary.deadTransitions.map((id) => (
              <Badge key={id} variant="outline">
                {advancedMode ? id : (trLabelMap.get(id) ?? id)}
              </Badge>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
