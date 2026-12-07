import { isForbiddenObjectKey } from "../core/canonical";
import {
  type OutcomeChainFlowSummary,
  buildOutcomeChainFlowSummary,
} from "../core/patternModels";
import {
  type ConditionNode,
  type EvaluationResult,
  type LogicDocument,
  MAX_OUTCOME_HOPS,
  type OutcomeChainStateNode,
  type OutcomeDef,
  type OutcomeTransition,
} from "../core/types";

export interface OutcomeChainCoverageSummary {
  stateId: string;
  totalInitialRules: number;
  coveredInitialRules: number;
  totalTransitions: number;
  coveredTransitions: number;
  deadOutcomes: string[];
  deadTransitions: string[];
  flowSummary: OutcomeChainFlowSummary;
}

export interface OutcomeChainTargetSpec {
  subflowId?: string;
  stateId: string;
  stateKind: "outcomeChain";
  ruleId: string;
  ruleIndex: number;
  ruleLabel: string;
  targetCondition: ConditionNode;
  priorConditions: ConditionNode[];
  pathConditions: ConditionNode[];
  event?: string;
  currentState?: string;
}

export interface EnumeratedOutcomeChainEntry {
  target: OutcomeChainTargetSpec;
  routeToState?: string;
  routePath?: ConditionNode[];
}

interface IndexedTr {
  tr: OutcomeTransition;
  origIdx: number;
  mappedWhen: ConditionNode;
}

interface ReachPath {
  outcomeId: string;
  initialOutcomeId: string;
  visited: Set<string>;
  stageIndex: number;
  depth: number;
  conds: ConditionNode[];
}

const MAX_BFS_DEPTH = 4;
const negateAll = (conds: readonly ConditionNode[]): ConditionNode[] =>
  conds.map((condition) => ({ op: "not" as const, condition }));

const expandFrom = (
  from: string | readonly string[],
  all: readonly string[],
): string[] => {
  if (from === "*" || (Array.isArray(from) && from.includes("*"))) {
    return [...all];
  }
  return [...new Set(Array.isArray(from) ? from : [from])].filter(
    (id) => !isForbiddenObjectKey(id),
  );
};

function resolveRoute(
  state: OutcomeChainStateNode,
  byId: ReadonlyMap<string, OutcomeDef>,
  id: string,
): string {
  const routed =
    state.outputRoutes &&
    !isForbiddenObjectKey(id) &&
    Object.hasOwn(state.outputRoutes, id)
      ? state.outputRoutes[id]
      : undefined;
  return routed || byId.get(id)?.target || state.next;
}

function getCompetitors(
  item: IndexedTr,
  sorted: readonly IndexedTr[],
  mode: "chained" | "staged",
  visitPolicy: "noRevisit" | "allowRevisit",
  allOutcomes: readonly string[],
  rp: ReachPath,
): ConditionNode[] {
  const out: ConditionNode[] = [];
  for (const other of sorted) {
    if (other.origIdx === item.origIdx) break;
    const tr = other.tr;
    if (tr.enabled === false || tr.to === rp.outcomeId) continue;
    if (mode === "staged" && tr.stage !== item.tr.stage) continue;
    if (!expandFrom(tr.from, allOutcomes).includes(rp.outcomeId)) continue;
    if (
      tr.onlyIfInitialIn?.length &&
      !tr.onlyIfInitialIn.includes(rp.initialOutcomeId)
    ) {
      continue;
    }
    if (visitPolicy === "noRevisit" && rp.visited.has(tr.to)) continue;
    out.push(other.mappedWhen);
  }
  return out;
}

/** Aggregate per-state initial-rule and transition coverage for `outcomeChain` states. */
export function buildOutcomeChainCoverageSummary(
  doc: LogicDocument,
  results: readonly EvaluationResult[],
): OutcomeChainCoverageSummary[] {
  const summaries: OutcomeChainCoverageSummary[] = [];
  for (const [stateId, state] of Object.entries(doc.logic.states)) {
    if (isForbiddenObjectKey(stateId) || state.kind !== "outcomeChain") {
      continue;
    }
    const flowSummary = buildOutcomeChainFlowSummary(state, results);
    const matchedInit = new Set<string>();
    for (const res of results) {
      for (const step of res.trace.steps) {
        const initId = step.outcomeChainTrace?.matchedInitialRuleId;
        if (
          step.stateId === stateId &&
          step.kind === "outcomeChain" &&
          initId
        ) {
          matchedInit.add(initId);
        }
      }
    }
    summaries.push({
      stateId,
      totalInitialRules: state.initialRules.length,
      coveredInitialRules: state.initialRules.filter((r) =>
        matchedInit.has(r.id),
      ).length,
      totalTransitions: state.transitions.length,
      coveredTransitions: state.transitions.filter(
        (tr) =>
          !isForbiddenObjectKey(tr.id) &&
          (flowSummary.transitionCounts[tr.id] ?? 0) > 0,
      ).length,
      deadOutcomes: [...flowSummary.deadOutcomes],
      deadTransitions: [...flowSummary.deadTransitions],
      flowSummary,
    });
  }
  return summaries;
}

/** Enumerate witness synthesis targets for an `outcomeChain` state (initial rules + BFS transitions). */
export function enumerateOutcomeChainTargets(params: {
  subflowId?: string;
  stateId: string;
  state: OutcomeChainStateNode;
  pathConditions: readonly ConditionNode[];
  mapFactFn: (factId: string) => string;
  remapCondition: (
    c: ConditionNode,
    fn: (id: string) => string,
  ) => ConditionNode;
}): EnumeratedOutcomeChainEntry[] {
  const {
    subflowId,
    stateId,
    state,
    pathConditions,
    mapFactFn,
    remapCondition,
  } = params;
  const outcomeById = new Map<string, OutcomeDef>();
  const allOutcomes: string[] = [];
  if (!isForbiddenObjectKey(state.defaultOutcomeId))
    allOutcomes.push(state.defaultOutcomeId);
  for (const o of state.outcomes) {
    if (isForbiddenObjectKey(o.id)) continue;
    outcomeById.set(o.id, o);
    if (!allOutcomes.includes(o.id)) allOutcomes.push(o.id);
  }

  const out: EnumeratedOutcomeChainEntry[] = [];
  const priorInitConds: ConditionNode[] = [];
  const bfsQueue: ReachPath[] = [];
  const pathsByOutcome = new Map<string, ReachPath[]>();
  const addPath = (node: ReachPath) => {
    bfsQueue.push(node);
    const list = pathsByOutcome.get(node.outcomeId) ?? [];
    list.push(node);
    pathsByOutcome.set(node.outcomeId, list);
  };

  for (const [idx, rule] of state.initialRules.entries()) {
    if (rule.enabled === false) continue;
    const mappedWhen = remapCondition(rule.when, mapFactFn);
    const entryConds = [...negateAll(priorInitConds), mappedWhen];
    out.push({
      target: {
        subflowId,
        stateId,
        stateKind: "outcomeChain",
        ruleId: rule.id,
        ruleIndex: idx,
        ruleLabel: rule.label?.trim() || rule.id,
        targetCondition: mappedWhen,
        priorConditions: [...priorInitConds],
        pathConditions: [...pathConditions],
      },
      routeToState: resolveRoute(state, outcomeById, rule.outcomeId),
      routePath: [...pathConditions, ...entryConds],
    });
    if (!isForbiddenObjectKey(rule.outcomeId)) {
      addPath({
        outcomeId: rule.outcomeId,
        initialOutcomeId: rule.outcomeId,
        visited: new Set([rule.outcomeId]),
        stageIndex: -1,
        depth: 0,
        conds: entryConds,
      });
    }
    priorInitConds.push(mappedWhen);
  }

  if (!isForbiddenObjectKey(state.defaultOutcomeId)) {
    addPath({
      outcomeId: state.defaultOutcomeId,
      initialOutcomeId: state.defaultOutcomeId,
      visited: new Set([state.defaultOutcomeId]),
      stageIndex: -1,
      depth: 0,
      conds: negateAll(priorInitConds),
    });
  }

  const stageIdxMap = new Map(
    state.evaluationMode === "staged"
      ? (state.stages ?? []).map((s, i) => [s.id, i] as const)
      : [],
  );
  const indexed: IndexedTr[] = state.transitions.map((tr, origIdx) => ({
    tr,
    origIdx,
    mappedWhen: remapCondition(tr.when, mapFactFn),
  }));
  const sorted = [...indexed].sort(
    (a, b) =>
      (b.tr.priority ?? 0) - (a.tr.priority ?? 0) || a.origIdx - b.origIdx,
  );
  const visitPolicy =
    state.visitPolicy ??
    (state.evaluationMode === "staged" ? "allowRevisit" : "noRevisit");
  const rawHops =
    typeof state.maxHops === "number" && Number.isFinite(state.maxHops)
      ? Math.floor(state.maxHops)
      : MAX_OUTCOME_HOPS;
  const maxHopsCap = Math.max(0, Math.min(rawHops, MAX_OUTCOME_HOPS));

  const canStep = (rp: ReachPath, tr: OutcomeTransition): number | null => {
    if (
      tr.enabled === false ||
      tr.to === rp.outcomeId ||
      rp.depth >= maxHopsCap
    )
      return null;
    if (
      tr.onlyIfInitialIn?.length &&
      !tr.onlyIfInitialIn.includes(rp.initialOutcomeId)
    )
      return null;
    if (visitPolicy === "noRevisit" && rp.visited.has(tr.to)) return null;
    if (state.evaluationMode === "staged") {
      const idx =
        tr.stage !== undefined ? stageIdxMap.get(tr.stage) : undefined;
      return idx !== undefined && idx > rp.stageIndex ? idx : null;
    }
    return rp.stageIndex;
  };

  const seenKeys = new Set<string>();
  for (let i = 0; i < bfsQueue.length; i++) {
    const cur = bfsQueue[i];
    if (!cur || cur.depth >= MAX_BFS_DEPTH) continue;
    for (const item of sorted) {
      if (!expandFrom(item.tr.from, allOutcomes).includes(cur.outcomeId))
        continue;
      const nextStageIdx = canStep(cur, item.tr);
      if (nextStageIdx === null) continue;
      const key =
        state.evaluationMode === "staged"
          ? `${item.tr.to}\0${cur.initialOutcomeId}\0${nextStageIdx}`
          : `${item.tr.to}\0${cur.initialOutcomeId}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const comp = getCompetitors(
        item,
        sorted,
        state.evaluationMode,
        visitPolicy,
        allOutcomes,
        cur,
      );
      addPath({
        outcomeId: item.tr.to,
        initialOutcomeId: cur.initialOutcomeId,
        visited: new Set([...cur.visited, item.tr.to]),
        stageIndex: nextStageIdx,
        depth: cur.depth + 1,
        conds: [...cur.conds, ...negateAll(comp), item.mappedWhen],
      });
    }
  }

  for (const item of indexed) {
    const { tr, origIdx, mappedWhen } = item;
    if (tr.enabled === false) continue;
    const candidates: Array<{
      reachConds: ConditionNode[];
      comp: ConditionNode[];
      depth: number;
    }> = [];
    for (const fromId of expandFrom(tr.from, allOutcomes)) {
      for (const rp of pathsByOutcome.get(fromId) ?? []) {
        if (canStep(rp, tr) === null) continue;
        candidates.push({
          reachConds: rp.conds,
          comp: getCompetitors(
            item,
            sorted,
            state.evaluationMode,
            visitPolicy,
            allOutcomes,
            rp,
          ),
          depth: rp.depth,
        });
      }
    }
    if (candidates.length === 0) continue;
    candidates.sort(
      (a, b) => a.depth - b.depth || a.comp.length - b.comp.length,
    );

    const fromLabel = Array.isArray(tr.from) ? tr.from.join(",") : tr.from;
    const routeToState = resolveRoute(state, outcomeById, tr.to);
    const baseTarget = {
      subflowId,
      stateId,
      stateKind: "outcomeChain" as const,
      ruleId: tr.id,
      ruleIndex: state.initialRules.length + origIdx,
      ruleLabel: tr.label?.trim() || `${fromLabel} → ${tr.to}`,
      targetCondition: mappedWhen,
    };

    if (candidates.length === 1 && candidates[0]) {
      const only = candidates[0];
      out.push({
        target: {
          ...baseTarget,
          priorConditions: only.comp,
          pathConditions: [...pathConditions, ...only.reachConds],
        },
        routeToState,
        routePath: [
          ...pathConditions,
          ...only.reachConds,
          ...negateAll(only.comp),
          mappedWhen,
        ],
      });
      continue;
    }

    const reachGroup: ConditionNode = {
      op: "anyGroup",
      conditions: candidates.map((bc) => {
        const parts = [...bc.reachConds, ...negateAll(bc.comp)];
        if (parts.length === 0) return { op: "any" as const };
        if (parts.length === 1) return parts[0] ?? { op: "any" as const };
        return { op: "all" as const, conditions: parts };
      }),
    };
    out.push({
      target: {
        ...baseTarget,
        priorConditions: [],
        pathConditions: [...pathConditions, reachGroup],
      },
      routeToState,
      routePath: [...pathConditions, reachGroup, mappedWhen],
    });
  }

  return out;
}
