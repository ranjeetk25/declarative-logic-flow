import { Focus, GitBranch, Plus } from "lucide-react";
import * as React from "react";
import {
  type FactCatalog,
  type OutcomeChainStateNode,
  type OutcomeChainTrace,
  type OutcomeDef,
  type OutcomeTone,
  type OutcomeTransition,
  type OutcomeTransitionDirection,
  describeConditionNode,
  inferTransitionDirection,
} from "../core";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { cn } from "./ui/cn";
import { SELECT_CLASS, Select } from "./ui/select";

export interface OutcomeChainVisualizerProps {
  state: OutcomeChainStateNode;
  catalog?: FactCatalog;
  trace?: OutcomeChainTrace;
  selectedOutcomeId?: string | null;
  selectedTransitionId?: string | null;
  onSelectOutcome?: (outcomeId: string | null) => void;
  onSelectTransition?: (transitionId: string | null) => void;
  onCreateTransition?: (fromId: string, toId: string) => void;
  readOnly?: boolean;
  advancedMode?: boolean;
}

interface ArcGeom {
  key: string;
  tr: OutcomeTransition;
  fromId: string;
  toId: string;
  dir: OutcomeTransitionDirection;
  hop?: number;
  d: string;
  cx: number;
  midY: number;
}

const DIR_LABEL: Record<OutcomeTransitionDirection, string> = {
  promote: "Promote",
  demote: "Demote",
  lateral: "Lateral",
  override: "Override",
};

const DIR_STROKE: Record<OutcomeTransitionDirection, string> = {
  promote: "stroke-emerald-600 dark:stroke-emerald-400",
  demote: "stroke-amber-600 dark:stroke-amber-400",
  lateral: "stroke-slate-500 dark:stroke-slate-400",
  override: "stroke-sky-600 dark:stroke-sky-400",
};

const TONE_BOX: Record<OutcomeTone, string> = {
  neutral: "border-border bg-card",
  info: "border-sky-500/60 bg-sky-500/10",
  success: "border-emerald-500/60 bg-emerald-500/10",
  warning: "border-amber-500/60 bg-amber-500/10",
  destructive: "border-rose-500/60 bg-rose-500/10",
};

const sortOutcomes = (list: readonly OutcomeDef[]): OutcomeDef[] =>
  list
    .map((o, i) => ({ o, i }))
    .sort((a, b) => (a.o.rank ?? a.i) - (b.o.rank ?? b.i) || a.i - b.i)
    .map((x) => x.o);

const fromIdsOf = (tr: OutcomeTransition): string[] =>
  typeof tr.from === "string" ? [tr.from] : [...tr.from];

const NODE_W = 132;
const NODE_H = 56;
const NODE_GAP = 44;
const PAD_X = 32;

/** Interactive flow-map visualizer for an OutcomeChain state with ranked nodes and curved Bezier arcs. */
export function OutcomeChainVisualizer({
  state,
  catalog,
  trace,
  selectedOutcomeId = null,
  selectedTransitionId = null,
  onSelectOutcome,
  onSelectTransition,
  onCreateTransition,
  readOnly = false,
  advancedMode = false,
}: OutcomeChainVisualizerProps): React.JSX.Element {
  const [focusMode, setFocusMode] = React.useState(false);
  const [stageFilter, setStageFilter] = React.useState<string>("__all__");
  const sorted = React.useMemo(
    () => sortOutcomes(state.outcomes),
    [state.outcomes],
  );
  const [quickFrom, setQuickFrom] = React.useState(sorted[0]?.id ?? "*");
  const [quickTo, setQuickTo] = React.useState(
    sorted[1]?.id ?? sorted[0]?.id ?? "",
  );

  React.useEffect(() => {
    if (!sorted.length) return;
    if (quickFrom !== "*" && !sorted.some((o) => o.id === quickFrom)) {
      setQuickFrom(sorted[0]?.id ?? "*");
    }
    if (!sorted.some((o) => o.id === quickTo)) {
      setQuickTo(sorted[1]?.id ?? sorted[0]?.id ?? "");
    }
  }, [sorted, quickFrom, quickTo]);

  const baseRuleCounts = React.useMemo(() => {
    const m = new Map<string, number>();
    for (const r of state.initialRules) {
      m.set(r.outcomeId, (m.get(r.outcomeId) ?? 0) + 1);
    }
    return m;
  }, [state.initialRules]);

  const showStages =
    state.evaluationMode === "staged" && (state.stages?.length ?? 0) > 0;
  const visibleTransitions = React.useMemo(
    () =>
      !showStages || stageFilter === "__all__"
        ? state.transitions
        : state.transitions.filter((tr) => tr.stage === stageFilter),
    [state.transitions, showStages, stageFilter],
  );

  const hasWildcard = visibleTransitions.some((tr) =>
    fromIdsOf(tr).includes("*"),
  );
  const nodes = React.useMemo(
    () => [
      ...(hasWildcard
        ? [
            {
              id: "*",
              label: "Any (*)",
              tone: "info" as OutcomeTone,
              wild: true,
            },
          ]
        : []),
      ...sorted.map((o) => ({
        id: o.id,
        label: o.label?.trim() || o.id,
        tone: o.tone ?? ("neutral" as OutcomeTone),
        wild: false,
      })),
    ],
    [hasWildcard, sorted],
  );

  const { arcs, nodeY, svgW, svgH } = React.useMemo(() => {
    const idxMap = new Map(nodes.map((n, i) => [n.id, i]));
    const hopMap = new Map<string, number>();
    for (const h of trace?.hops ?? []) {
      hopMap.set(`${h.transitionId}\0${h.from}\0${h.to}`, h.hop);
      hopMap.set(`${h.transitionId}\0*\0${h.to}`, h.hop);
    }
    const pairCount = new Map<string, number>();
    const raw: Array<{
      key: string;
      tr: OutcomeTransition;
      fromId: string;
      toId: string;
      fromIdx: number;
      toIdx: number;
      dir: OutcomeTransitionDirection;
      above: boolean;
      h: number;
      hop?: number;
    }> = [];
    for (const tr of visibleTransitions) {
      for (const fromId of fromIdsOf(tr)) {
        const fromIdx = idxMap.get(fromId);
        const toIdx = idxMap.get(tr.to);
        if (fromIdx === undefined || toIdx === undefined || fromIdx === toIdx) {
          continue;
        }
        const above = fromIdx < toIdx;
        const pk = `${Math.min(fromIdx, toIdx)}:${Math.max(fromIdx, toIdx)}:${above ? "a" : "b"}`;
        const pIdx = pairCount.get(pk) ?? 0;
        pairCount.set(pk, pIdx + 1);
        raw.push({
          key: `${tr.id}__${fromId}__${tr.to}`,
          tr,
          fromId,
          toId: tr.to,
          fromIdx,
          toIdx,
          dir: inferTransitionDirection(
            state.outcomes,
            fromId,
            tr.to,
            tr.direction,
          ),
          above,
          h: 38 + Math.abs(toIdx - fromIdx) * 18 + pIdx * 24,
          hop:
            hopMap.get(`${tr.id}\0${fromId}\0${tr.to}`) ??
            (fromId === "*" ? hopMap.get(`${tr.id}\0*\0${tr.to}`) : undefined),
        });
      }
    }
    const maxA = raw.reduce((m, a) => (a.above ? Math.max(m, a.h) : m), 54);
    const maxB = raw.reduce((m, a) => (!a.above ? Math.max(m, a.h) : m), 54);
    const nY = maxA + 34;
    const cxOf = (i: number) => PAD_X + i * (NODE_W + NODE_GAP) + NODE_W / 2;
    const geom: ArcGeom[] = raw.map((a) => {
      const x1 = cxOf(a.fromIdx);
      const x2 = cxOf(a.toIdx);
      const yA = a.above ? nY : nY + NODE_H;
      const cy = a.above ? yA - a.h * 1.6 : yA + a.h * 1.6;
      const cx = (x1 + x2) / 2;
      return {
        key: a.key,
        tr: a.tr,
        fromId: a.fromId,
        toId: a.toId,
        dir: a.dir,
        hop: a.hop,
        d: `M ${x1} ${yA} Q ${cx} ${cy} ${x2} ${yA}`,
        cx,
        midY: (yA + 2 * cy + yA) / 4,
      };
    });
    const w = Math.max(
      420,
      PAD_X * 2 +
        nodes.length * NODE_W +
        Math.max(0, nodes.length - 1) * NODE_GAP,
    );
    return { arcs: geom, nodeY: nY, svgW: w, svgH: nY + NODE_H + maxB + 34 };
  }, [nodes, trace?.hops, visibleTransitions, state.outcomes]);

  const canConnect =
    !readOnly && Boolean(onCreateTransition) && sorted.length > 0;
  const isDimmed = (fromId: string, toId: string) =>
    focusMode &&
    Boolean(selectedOutcomeId) &&
    fromId !== selectedOutcomeId &&
    toId !== selectedOutcomeId;

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant={focusMode ? "default" : "outline"}
            onClick={() => setFocusMode((v) => !v)}
            disabled={!selectedOutcomeId}
          >
            <Focus className="h-3.5 w-3.5" />
            Outcome Focus
          </Button>
          {showStages && (
            <div className="flex flex-wrap items-center gap-1 pl-1">
              <Button
                size="sm"
                variant={stageFilter === "__all__" ? "secondary" : "ghost"}
                onClick={() => setStageFilter("__all__")}
              >
                All stages
              </Button>
              {state.stages?.map((st) => (
                <Button
                  key={st.id}
                  size="sm"
                  variant={stageFilter === st.id ? "secondary" : "ghost"}
                  onClick={() => setStageFilter(st.id)}
                >
                  {st.label?.trim() || st.id}
                </Button>
              ))}
            </div>
          )}
        </div>

        {canConnect && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              Connect:
            </span>
            <Select
              aria-label="From outcome"
              value={quickFrom}
              onValueChange={setQuickFrom}
              className={cn(SELECT_CLASS, "w-28")}
              options={[
                { value: "*", label: "Any (*)" },
                ...sorted.map((o) => ({
                  value: o.id,
                  label: o.label?.trim() || o.id,
                })),
              ]}
            />
            <span className="text-xs text-muted-foreground">→</span>
            <Select
              aria-label="To outcome"
              value={quickTo}
              onValueChange={setQuickTo}
              className={cn(SELECT_CLASS, "w-28")}
              options={sorted.map((o) => ({
                value: o.id,
                label: o.label?.trim() || o.id,
              }))}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={!quickTo || quickFrom === quickTo}
              onClick={() =>
                quickTo &&
                quickFrom !== quickTo &&
                onCreateTransition?.(quickFrom, quickTo)
              }
            >
              <Plus className="h-3.5 w-3.5" />
              Add
            </Button>
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-[216px_1fr]">
        <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-muted/20 p-2">
          <div className="flex items-center justify-between px-1 pb-1 text-xs font-semibold text-muted-foreground">
            <span>Outcomes ({sorted.length})</span>
            {selectedOutcomeId && (
              <button
                type="button"
                className="text-[11px] font-normal text-primary hover:underline"
                onClick={() => onSelectOutcome?.(null)}
              >
                Clear
              </button>
            )}
          </div>
          {sorted.map((o) => {
            const sel = selectedOutcomeId === o.id;
            const cnt = baseRuleCounts.get(o.id) ?? 0;
            const isDef = state.defaultOutcomeId === o.id;
            const isBase = trace?.initialOutcomeId === o.id;
            const isFin = trace?.finalOutcomeId === o.id;
            return (
              <button
                key={o.id}
                type="button"
                onClick={() => onSelectOutcome?.(sel ? null : o.id)}
                className={cn(
                  "flex flex-col gap-1 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors",
                  sel
                    ? "border-primary bg-primary/10"
                    : "border-border/70 bg-card hover:bg-accent/50",
                )}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="truncate font-medium text-foreground">
                    {o.label?.trim() || o.id}
                  </span>
                  <Badge
                    variant="secondary"
                    className="px-1.5 py-0 text-[10px]"
                  >
                    {cnt} {cnt === 1 ? "rule" : "rules"}
                  </Badge>
                </div>
                {advancedMode && o.label && (
                  <span className="truncate font-mono text-[10px] text-muted-foreground">
                    {o.id}
                  </span>
                )}
                {(isDef || isBase || isFin) && (
                  <div className="flex flex-wrap gap-1">
                    {isDef && (
                      <Badge
                        variant="outline"
                        className="px-1.5 py-0 text-[10px]"
                      >
                        Default
                      </Badge>
                    )}
                    {isBase && (
                      <Badge variant="info" className="px-1.5 py-0 text-[10px]">
                        Base
                      </Badge>
                    )}
                    {isFin && (
                      <Badge
                        variant="success"
                        className="px-1.5 py-0 text-[10px]"
                      >
                        Final
                      </Badge>
                    )}
                  </div>
                )}
              </button>
            );
          })}
        </div>

        <div className="overflow-x-auto rounded-md border border-border/70 bg-background/60 p-2">
          {nodes.length === 0 ? (
            <div className="flex h-40 items-center justify-center gap-2 text-xs text-muted-foreground">
              <GitBranch className="h-4 w-4" />
              No outcomes defined.
            </div>
          ) : (
            <div className="relative" style={{ width: svgW, height: svgH }}>
              <svg
                role="img"
                aria-label="Outcome chain transition flow map"
                viewBox={`0 0 ${svgW} ${svgH}`}
                width={svgW}
                height={svgH}
                className="block select-none"
              >
                <title>Outcome chain transition flow map</title>
                <defs>
                  <marker
                    id="oc-arr-def"
                    viewBox="0 0 10 10"
                    refX="8"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path
                      d="M 0 1 L 10 5 L 0 9 z"
                      className="fill-muted-foreground"
                    />
                  </marker>
                  <marker
                    id="oc-arr-act"
                    viewBox="0 0 10 10"
                    refX="8"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 1 L 10 5 L 0 9 z" className="fill-primary" />
                  </marker>
                </defs>
                {arcs.map((a) => {
                  const active =
                    a.hop !== undefined || selectedTransitionId === a.tr.id;
                  const dim = isDimmed(a.fromId, a.toId);
                  return (
                    <path
                      key={a.key}
                      d={a.d}
                      fill="none"
                      strokeWidth={active ? 3 : 1.75}
                      strokeDasharray={
                        a.tr.enabled === false ? "4 4" : undefined
                      }
                      markerEnd={
                        active ? "url(#oc-arr-act)" : "url(#oc-arr-def)"
                      }
                      className={cn(
                        "transition-opacity",
                        active ? "stroke-primary" : DIR_STROKE[a.dir],
                        dim
                          ? "opacity-20"
                          : a.tr.enabled === false
                            ? "opacity-45"
                            : "opacity-100",
                      )}
                    />
                  );
                })}
              </svg>

              {arcs.map((a) => {
                const active =
                  a.hop !== undefined || selectedTransitionId === a.tr.id;
                const dim = isDimmed(a.fromId, a.toId);
                const cond = describeConditionNode(a.tr.when, catalog, {
                  style: advancedMode ? "technical" : "plain",
                });
                return (
                  <button
                    key={a.key}
                    type="button"
                    onClick={() => onSelectTransition?.(a.tr.id)}
                    title={`${a.tr.label || a.tr.id}: ${cond}`}
                    style={{ left: a.cx, top: a.midY }}
                    className={cn(
                      "absolute -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-medium shadow-sm transition-opacity",
                      active
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-card text-foreground hover:bg-accent",
                      dim && "opacity-25",
                    )}
                  >
                    {`${DIR_LABEL[a.dir]} #${a.tr.priority ?? 0}${a.hop !== undefined ? ` · H${a.hop}` : ""}`}
                  </button>
                );
              })}

              {nodes.map((n, i) => {
                const sel = selectedOutcomeId === n.id;
                const isBase = trace?.initialOutcomeId === n.id;
                const isFin = trace?.finalOutcomeId === n.id;
                const isDef = state.defaultOutcomeId === n.id;
                const sub =
                  isBase && isFin
                    ? "Base · Final"
                    : isBase
                      ? "Base"
                      : isFin
                        ? "Final"
                        : isDef
                          ? "Default"
                          : n.wild
                            ? "Wildcard"
                            : advancedMode
                              ? n.id
                              : `Rank ${i + (hasWildcard ? 0 : 1)}`;
                return (
                  <button
                    key={n.id}
                    type="button"
                    disabled={n.wild}
                    onClick={() =>
                      !n.wild && onSelectOutcome?.(sel ? null : n.id)
                    }
                    style={{
                      left: PAD_X + i * (NODE_W + NODE_GAP),
                      top: nodeY,
                      width: NODE_W,
                      height: NODE_H,
                    }}
                    className={cn(
                      "absolute flex flex-col items-center justify-center rounded-lg border px-2 text-center transition-colors",
                      TONE_BOX[n.tone],
                      sel && "border-primary ring-2 ring-primary/40",
                      isFin && !sel && "border-emerald-600",
                    )}
                  >
                    <span className="w-full truncate text-xs font-semibold text-foreground">
                      {n.label}
                    </span>
                    <span className="w-full truncate text-[10px] text-muted-foreground">
                      {sub}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
