import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Plus,
  Trash2,
} from "lucide-react";
import * as React from "react";
import {
  type ConditionNode,
  type EvaluationResult,
  type FactCatalog,
  type OutcomeChainStateNode,
  type OutcomeChainTrace,
  type OutcomeDef,
  type OutcomeTransition,
  type OutcomeTransitionDirection,
  describeConditionNode,
  expandRankShiftTransitions,
  formatFactLabel,
} from "../core";
import { ConditionBuilder } from "./ConditionBuilder";
import { OutcomeChainMatrix } from "./OutcomeChainMatrix";
import { OutcomeChainSankey } from "./OutcomeChainSankey";
import { OutcomeChainVisualizer } from "./OutcomeChainVisualizer";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { SELECT_CLASS } from "./ui/select";
import { Switch } from "./ui/switch";

const DIR_LABELS: Record<OutcomeTransitionDirection, string> = {
  promote: "Promoted",
  demote: "Demoted",
  override: "Override",
  lateral: "Shifted",
};
const STOPPED_LABELS: Record<OutcomeChainTrace["stoppedReason"], string> = {
  settled: "Settled",
  no_revisit_guard: "Auto-loop protection",
  max_hops: "Hop limit reached",
};
const SKIPPED_LABELS: Record<string, string> = {
  disabled: "Disabled",
  from_mismatch: "Different current outcome",
  initial_outcome_mismatch: "Initial outcome guard",
  self_transition: "Same outcome",
  outcome_already_visited: "Already visited",
  higher_priority_matched: "Higher priority matched",
  stage_already_transitioned: "Stage already transitioned",
  max_hops: "Hop limit reached",
};

const outcomeLabel = (id: string, state?: OutcomeChainStateNode): string =>
  state?.outcomes.find((o) => o.id === id)?.label ?? id;

function formatVal(val: unknown): string {
  if (val === undefined) return "unset";
  if (val === null) return "null";
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function makeUniqueId(
  base: string,
  existing: readonly { id: string }[],
): string {
  const used = new Set(existing.map((i) => i.id));
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

function skipText(reason: string | undefined, advancedMode: boolean): string {
  if (!reason) return "Condition not met";
  return advancedMode ? reason : (SKIPPED_LABELS[reason] ?? reason);
}

function OutcomeSelect({
  outcomes,
  value,
  onChange,
  disabled,
  includeAny,
  ariaLabel,
}: {
  outcomes: readonly OutcomeDef[];
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  includeAny?: boolean;
  ariaLabel?: string;
}): React.JSX.Element {
  return (
    <select
      aria-label={ariaLabel}
      className={SELECT_CLASS}
      disabled={disabled}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      {includeAny ? <option value="*">Any outcome (*)</option> : null}
      {outcomes.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label ?? o.id}
        </option>
      ))}
    </select>
  );
}

function OutcomeCheckboxes({
  outcomes,
  selected,
  onChange,
}: {
  outcomes: readonly OutcomeDef[];
  selected: readonly string[];
  onChange: (next: string[]) => void;
}): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {outcomes.map((o) => {
        const checked = selected.includes(o.id);
        return (
          <label key={o.id} className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={checked}
              onChange={() =>
                onChange(
                  checked
                    ? selected.filter((id) => id !== o.id)
                    : [...selected, o.id],
                )
              }
            />
            <span>{o.label ?? o.id}</span>
          </label>
        );
      })}
    </div>
  );
}

export interface OutcomeChainJourneyBannerProps {
  state?: OutcomeChainStateNode;
  trace: OutcomeChainTrace;
  catalog?: FactCatalog;
  advancedMode?: boolean;
  onSelectTransition?: (transitionId: string) => void;
}

/** Compact journey strip showing base outcome, hops, final outcome, and counterfactuals. */
export function OutcomeChainJourneyBanner({
  state,
  trace,
  catalog,
  advancedMode = false,
  onSelectTransition,
}: OutcomeChainJourneyBannerProps): React.JSX.Element {
  const [showNotTaken, setShowNotTaken] = React.useState(false);
  const notTaken = React.useMemo(
    () => trace.evaluatedTransitions.filter((t) => !t.selected),
    [trace.evaluatedTransitions],
  );
  const stoppedText = advancedMode
    ? trace.stoppedReason
    : STOPPED_LABELS[trace.stoppedReason];

  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-border bg-muted/25 p-2.5"
      data-testid="outcome-chain-journey-banner"
    >
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <Badge variant="outline">
          Base: {outcomeLabel(trace.initialOutcomeId, state)}
        </Badge>
        {trace.hops.map((hop) => (
          <React.Fragment key={`${hop.hop}-${hop.transitionId}`}>
            <ArrowRight
              className="h-3 w-3 text-muted-foreground"
              aria-hidden="true"
            />
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-6 px-2 text-xs"
              onClick={() => onSelectTransition?.(hop.transitionId)}
            >
              {DIR_LABELS[hop.direction]}: {outcomeLabel(hop.to, state)}
            </Button>
          </React.Fragment>
        ))}
        <span className="font-medium text-muted-foreground">=</span>
        <Badge variant="default">
          Final: {outcomeLabel(trace.finalOutcomeId, state)}
        </Badge>
        <Badge
          variant={trace.stoppedReason === "settled" ? "success" : "warning"}
          className="ml-auto text-[11px]"
        >
          {stoppedText}
        </Badge>
      </div>

      {notTaken.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <button
            type="button"
            className="flex w-fit items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
            onClick={() => setShowNotTaken((prev) => !prev)}
            aria-expanded={showNotTaken}
          >
            {showNotTaken ? (
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            Not taken ({notTaken.length})
          </button>
          {showNotTaken ? (
            <ul className="flex flex-col gap-1 border-l-2 border-border pl-2.5 text-[11px]">
              {notTaken.map((entry, idx) => (
                <li
                  key={`${entry.transitionId}-${entry.evaluatedFromOutcome}-${idx}`}
                  className="flex flex-col gap-0.5 rounded bg-background/70 px-2 py-1"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      className="font-medium underline-offset-2 hover:underline"
                      onClick={() => onSelectTransition?.(entry.transitionId)}
                    >
                      {entry.label ?? entry.transitionId}
                    </button>
                    <span className="text-muted-foreground">
                      ({outcomeLabel(entry.evaluatedFromOutcome, state)} →{" "}
                      {outcomeLabel(entry.to, state)})
                    </span>
                    <Badge variant="outline" className="text-[10px]">
                      {skipText(entry.skippedReason, advancedMode)}
                    </Badge>
                  </div>
                  {entry.leafTraces
                    .filter((l) => !l.passed)
                    .map((leaf, lIdx) => (
                      <span
                        key={`${leaf.fact}-${lIdx}`}
                        className="text-muted-foreground"
                      >
                        {formatFactLabel(leaf.fact, catalog)}: expected{" "}
                        <code>{formatVal(leaf.expected)}</code>, got{" "}
                        <code>{formatVal(leaf.actual)}</code>
                      </span>
                    ))}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type ChainSubView =
  | "outcomeChainFlow"
  | "outcomeChainMatrix"
  | "outcomeChainSankey";

const normalizeSubView = (
  view?: OutcomeChainEditorProps["activeView"],
): ChainSubView =>
  view === "outcomeChainMatrix" || view === "outcomeChainSankey"
    ? view
    : "outcomeChainFlow";

export interface OutcomeChainEditorProps {
  stateId: string;
  state: OutcomeChainStateNode;
  catalog?: FactCatalog;
  trace?: OutcomeChainTrace;
  bulkResults?: readonly EvaluationResult[];
  activeView?:
    | "outcomeChainFlow"
    | "outcomeChainMatrix"
    | "outcomeChainSankey"
    | "standard";
  onChangeState?: (nextState: OutcomeChainStateNode) => void;
  readOnly?: boolean;
  advancedMode?: boolean;
}

/** Interactive editor and explorer for an `outcomeChain` state node. */
export function OutcomeChainEditor({
  stateId,
  state,
  catalog,
  trace,
  bulkResults,
  activeView,
  onChangeState,
  readOnly = false,
  advancedMode = false,
}: OutcomeChainEditorProps): React.JSX.Element {
  const canEdit = !readOnly && Boolean(onChangeState);
  const [subView, setSubView] = React.useState<ChainSubView>(() =>
    normalizeSubView(activeView),
  );
  const [selectedOutcomeId, setSelectedOutcomeId] = React.useState<string>();
  const [selectedTransitionId, setSelectedTransitionId] =
    React.useState<string>();
  const [baseMode, setBaseMode] = React.useState<"ladder" | "grouped">(
    "ladder",
  );
  const [shiftIds, setShiftIds] = React.useState<string[]>([]);
  const [shiftDir, setShiftDir] = React.useState<1 | -1>(1);
  const [shiftLabel, setShiftLabel] = React.useState("");
  const [shiftWhen, setShiftWhen] = React.useState<ConditionNode>({
    op: "any",
  });

  React.useEffect(() => {
    if (activeView) setSubView(normalizeSubView(activeView));
  }, [activeView]);

  const updateState = (patch: Partial<OutcomeChainStateNode>) => {
    if (canEdit && onChangeState) onChangeState({ ...state, ...patch });
  };
  const handleCreateTransition = (from: string, to: string) => {
    if (!canEdit || !onChangeState) return;
    const id = makeUniqueId(`tr_${from}_to_${to}`, state.transitions);
    onChangeState({
      ...state,
      transitions: [
        ...state.transitions,
        { id, from, to, when: { op: "any" } },
      ],
    });
    setSelectedTransitionId(id);
  };
  const selectedTransition = state.transitions.find(
    (t) => t.id === selectedTransitionId,
  );
  const updateTransition = (patch: Partial<OutcomeTransition>) => {
    if (!selectedTransition) return;
    updateState({
      transitions: state.transitions.map((t) =>
        t.id === selectedTransition.id ? { ...t, ...patch } : t,
      ),
    });
  };
  const indexedRules = state.initialRules.map((rule, idx) => ({
    rule,
    num: idx + 1,
  }));
  const groupedRules = React.useMemo(() => {
    const map = new Map<string, typeof indexedRules>();
    for (const item of indexedRules) {
      const list = map.get(item.rule.outcomeId) ?? [];
      list.push(item);
      map.set(item.rule.outcomeId, list);
    }
    return [...map.entries()];
  }, [indexedRules]);

  const visitPolicy =
    state.visitPolicy ??
    (state.evaluationMode === "staged" ? "allowRevisit" : "noRevisit");
  const condStyle = { style: advancedMode ? "technical" : "plain" } as const;

  const renderBaseRule = ({ rule, num }: (typeof indexedRules)[number]) => (
    <div
      key={rule.id}
      className="flex flex-col gap-1.5 rounded border border-border bg-background p-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline" className="font-mono text-[10px]">
          #{num}
        </Badge>
        {canEdit ? (
          <>
            <Switch
              checked={rule.enabled !== false}
              aria-label={`Toggle rule ${num}`}
              onCheckedChange={(enabled) =>
                updateState({
                  initialRules: state.initialRules.map((r) =>
                    r.id === rule.id ? { ...r, enabled } : r,
                  ),
                })
              }
            />
            <OutcomeSelect
              ariaLabel={`Target outcome for rule ${num}`}
              outcomes={state.outcomes}
              value={rule.outcomeId}
              onChange={(outcomeId) =>
                updateState({
                  initialRules: state.initialRules.map((r) =>
                    r.id === rule.id ? { ...r, outcomeId } : r,
                  ),
                })
              }
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="ml-auto h-6 px-1.5 text-destructive"
              aria-label={`Delete base rule ${num}`}
              onClick={() =>
                updateState({
                  initialRules: state.initialRules.filter(
                    (r) => r.id !== rule.id,
                  ),
                })
              }
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </>
        ) : (
          <Badge variant="secondary">
            {outcomeLabel(rule.outcomeId, state)}
          </Badge>
        )}
      </div>
      {canEdit && catalog ? (
        <ConditionBuilder
          value={rule.when}
          catalog={catalog}
          advancedMode={advancedMode}
          onChange={(when) =>
            updateState({
              initialRules: state.initialRules.map((r) =>
                r.id === rule.id ? { ...r, when } : r,
              ),
            })
          }
        />
      ) : (
        <span className="text-muted-foreground">
          {describeConditionNode(rule.when, catalog, condStyle)}
        </span>
      )}
    </div>
  );

  const selectedTraces = selectedTransition
    ? (trace?.evaluatedTransitions.filter(
        (t) => t.transitionId === selectedTransition.id,
      ) ?? [])
    : [];

  return (
    <div
      className="flex flex-col gap-3"
      data-testid={`outcome-chain-editor-${stateId}`}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {(
          [
            ["outcomeChainFlow", "Flow Map"],
            ["outcomeChainMatrix", "Matrix"],
            ["outcomeChainSankey", "Corpus Flow"],
          ] as const
        ).map(([id, label]) => (
          <Button
            key={id}
            type="button"
            size="sm"
            variant={subView === id ? "secondary" : "ghost"}
            aria-pressed={subView === id}
            onClick={() => setSubView(id)}
          >
            {label}
          </Button>
        ))}
      </div>

      {trace ? (
        <OutcomeChainJourneyBanner
          state={state}
          trace={trace}
          catalog={catalog}
          advancedMode={advancedMode}
          onSelectTransition={setSelectedTransitionId}
        />
      ) : null}

      {subView === "outcomeChainFlow" ? (
        <OutcomeChainVisualizer
          state={state}
          catalog={catalog}
          trace={trace}
          selectedOutcomeId={selectedOutcomeId}
          selectedTransitionId={selectedTransitionId}
          onSelectOutcome={(id) => setSelectedOutcomeId(id ?? undefined)}
          onSelectTransition={(id) => setSelectedTransitionId(id ?? undefined)}
          onCreateTransition={canEdit ? handleCreateTransition : undefined}
          readOnly={readOnly}
          advancedMode={advancedMode}
        />
      ) : subView === "outcomeChainMatrix" ? (
        <OutcomeChainMatrix
          state={state}
          catalog={catalog}
          trace={trace}
          selectedTransitionId={selectedTransitionId}
          onSelectTransition={(id) => setSelectedTransitionId(id ?? undefined)}
          onCreateTransition={canEdit ? handleCreateTransition : undefined}
          readOnly={readOnly}
          advancedMode={advancedMode}
        />
      ) : (
        <OutcomeChainSankey
          state={state}
          results={bulkResults ?? []}
          onSelectOutcome={setSelectedOutcomeId}
          advancedMode={advancedMode}
        />
      )}

      <section className="flex flex-col gap-2 rounded-md border border-border bg-muted/20 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <h3 className="text-xs font-semibold">Base Derivation</h3>
            {(
              [
                ["ladder", "Priority Ladder"],
                ["grouped", "Grouped by Target Outcome"],
              ] as const
            ).map(([m, label]) => (
              <Button
                key={m}
                type="button"
                size="sm"
                variant={baseMode === m ? "secondary" : "ghost"}
                className="h-6 px-2 text-[11px]"
                onClick={() => setBaseMode(m)}
              >
                {label}
              </Button>
            ))}
          </div>
          {canEdit ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              onClick={() =>
                updateState({
                  initialRules: [
                    ...state.initialRules,
                    {
                      id: makeUniqueId("base_rule", state.initialRules),
                      outcomeId: state.defaultOutcomeId,
                      when: { op: "any" },
                    },
                  ],
                })
              }
            >
              <Plus className="mr-1 h-3 w-3" aria-hidden="true" />
              Add base rule
            </Button>
          ) : null}
        </div>

        <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">
              Default outcome
            </span>
            <OutcomeSelect
              ariaLabel="Default outcome"
              outcomes={state.outcomes}
              disabled={!canEdit}
              value={state.defaultOutcomeId}
              onChange={(defaultOutcomeId) => updateState({ defaultOutcomeId })}
            />
          </div>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">
              Evaluation mode
            </span>
            <select
              className={SELECT_CLASS}
              disabled={!canEdit}
              value={state.evaluationMode}
              onChange={(e) =>
                updateState({
                  evaluationMode: e.target.value as "chained" | "staged",
                })
              }
            >
              <option value="chained">
                {advancedMode ? "chained" : "Chain promotions"}
              </option>
              <option value="staged">
                {advancedMode ? "staged" : "Ordered stages"}
              </option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">
              Loop policy
            </span>
            <select
              className={SELECT_CLASS}
              disabled={!canEdit}
              value={visitPolicy}
              onChange={(e) =>
                updateState({
                  visitPolicy: e.target.value as "noRevisit" | "allowRevisit",
                })
              }
            >
              <option value="noRevisit">
                {advancedMode ? "noRevisit" : "Auto-loop protection"}
              </option>
              <option value="allowRevisit">
                {advancedMode ? "allowRevisit" : "Allow revisiting"}
              </option>
            </select>
          </label>
        </div>

        {baseMode === "ladder" ? (
          <div className="flex flex-col gap-1.5">
            {indexedRules.length === 0 ? (
              <span className="text-xs text-muted-foreground">
                No base rules yet; starts at{" "}
                {outcomeLabel(state.defaultOutcomeId, state)}.
              </span>
            ) : (
              indexedRules.map(renderBaseRule)
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {groupedRules.map(([targetId, items]) => (
              <div key={targetId} className="flex flex-col gap-1">
                <span className="text-[11px] font-semibold">
                  {outcomeLabel(targetId, state)}
                </span>
                {items.map(renderBaseRule)}
              </div>
            ))}
          </div>
        )}
      </section>

      {canEdit ? (
        <section className="flex flex-col gap-2 rounded-md border border-border bg-muted/20 p-3 text-xs">
          <h3 className="font-semibold">Shift selected outcomes ±1 rank</h3>
          <OutcomeCheckboxes
            outcomes={state.outcomes}
            selected={shiftIds}
            onChange={setShiftIds}
          />
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Rank shift direction"
              className={SELECT_CLASS}
              value={shiftDir}
              onChange={(e) => setShiftDir(Number(e.target.value) as 1 | -1)}
            >
              <option value={1}>+1 rank (Promote)</option>
              <option value={-1}>-1 rank (Demote)</option>
            </select>
            <Input
              className="h-8 max-w-[200px] text-xs"
              placeholder="Transition label (optional)"
              value={shiftLabel}
              onChange={(e) => setShiftLabel(e.target.value)}
            />
            <Button
              type="button"
              size="sm"
              disabled={shiftIds.length === 0}
              onClick={() => {
                const raw = expandRankShiftTransitions({
                  outcomes: state.outcomes,
                  selectedOutcomeIds: shiftIds,
                  shift: shiftDir,
                  when: shiftWhen,
                  ...(shiftLabel.trim() ? { label: shiftLabel.trim() } : {}),
                });
                const appended: OutcomeTransition[] = [];
                for (const tr of raw) {
                  appended.push({
                    ...tr,
                    id: makeUniqueId(tr.id, [
                      ...state.transitions,
                      ...appended,
                    ]),
                  });
                }
                if (appended.length > 0) {
                  updateState({
                    transitions: [...state.transitions, ...appended],
                  });
                }
              }}
            >
              Generate transitions
            </Button>
          </div>
          {catalog ? (
            <ConditionBuilder
              value={shiftWhen}
              catalog={catalog}
              advancedMode={advancedMode}
              onChange={setShiftWhen}
            />
          ) : null}
        </section>
      ) : null}

      {selectedTransition ? (
        <section
          className="flex flex-col gap-2 rounded-md border border-border bg-card p-3 text-xs"
          data-testid="outcome-chain-transition-inspector"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-semibold">
              Transition: {selectedTransition.label ?? selectedTransition.id}
            </h3>
            {canEdit ? (
              <div className="flex items-center gap-2">
                <Switch
                  checked={selectedTransition.enabled !== false}
                  aria-label="Toggle transition enabled"
                  onCheckedChange={(enabled) => updateTransition({ enabled })}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-destructive"
                  aria-label="Delete transition"
                  onClick={() => {
                    updateState({
                      transitions: state.transitions.filter(
                        (t) => t.id !== selectedTransition.id,
                      ),
                    });
                    setSelectedTransitionId(undefined);
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </div>
            ) : null}
          </div>

          {canEdit ? (
            <>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                <Input
                  aria-label="Transition label"
                  placeholder="Label"
                  value={selectedTransition.label ?? ""}
                  onChange={(e) =>
                    updateTransition({ label: e.target.value || undefined })
                  }
                />
                <OutcomeSelect
                  ariaLabel="From outcome"
                  outcomes={state.outcomes}
                  includeAny
                  value={
                    Array.isArray(selectedTransition.from)
                      ? (selectedTransition.from[0] ?? "*")
                      : selectedTransition.from
                  }
                  onChange={(from) => updateTransition({ from })}
                />
                <OutcomeSelect
                  ariaLabel="To outcome"
                  outcomes={state.outcomes}
                  value={selectedTransition.to}
                  onChange={(to) => updateTransition({ to })}
                />
                <Input
                  type="number"
                  aria-label="Transition priority"
                  placeholder="Priority"
                  value={selectedTransition.priority ?? 0}
                  onChange={(e) =>
                    updateTransition({ priority: Number(e.target.value) || 0 })
                  }
                />
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <Input
                  aria-label="Transition stage"
                  className="h-8 max-w-[180px] text-xs"
                  placeholder="Stage (optional)"
                  value={selectedTransition.stage ?? ""}
                  onChange={(e) =>
                    updateTransition({ stage: e.target.value || undefined })
                  }
                />
                <span className="text-[11px] text-muted-foreground">
                  Only if initial in:
                </span>
                <OutcomeCheckboxes
                  outcomes={state.outcomes}
                  selected={selectedTransition.onlyIfInitialIn ?? []}
                  onChange={(next) =>
                    updateTransition({
                      onlyIfInitialIn: next.length > 0 ? next : undefined,
                    })
                  }
                />
              </div>
              {catalog ? (
                <ConditionBuilder
                  value={selectedTransition.when}
                  catalog={catalog}
                  advancedMode={advancedMode}
                  onChange={(when) => updateTransition({ when })}
                />
              ) : (
                <span className="text-muted-foreground">
                  {describeConditionNode(
                    selectedTransition.when,
                    catalog,
                    condStyle,
                  )}
                </span>
              )}
            </>
          ) : (
            <div className="flex flex-col gap-1.5">
              <p className="text-muted-foreground">
                {describeConditionNode(
                  selectedTransition.when,
                  catalog,
                  condStyle,
                )}
              </p>
              {selectedTraces.map((entry, idx) => (
                <div
                  key={`${entry.evaluatedFromOutcome}-${idx}`}
                  className="flex flex-wrap items-center gap-1.5 rounded bg-muted/40 px-2 py-1"
                >
                  <Badge variant={entry.selected ? "success" : "outline"}>
                    {entry.selected
                      ? "Taken"
                      : skipText(entry.skippedReason, advancedMode)}
                  </Badge>
                  <span className="text-muted-foreground">
                    from {outcomeLabel(entry.evaluatedFromOutcome, state)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
