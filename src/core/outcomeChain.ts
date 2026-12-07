import { isForbiddenObjectKey } from "./canonical";
import type { EvaluateConditionContext } from "./evaluator";
import {
  type ConditionNode,
  type DeclarativeEffect,
  type DerivedExpr,
  type LeafTrace,
  MAX_OUTCOME_HOPS,
  type OutcomeChainEvaluatedTransitionTrace,
  type OutcomeChainHopTrace,
  type OutcomeChainStateNode,
  type OutcomeChainTrace,
  type OutcomeDef,
  type OutcomeDerivationRule,
  type OutcomeTransition,
  type OutcomeTransitionDirection,
  type RuleTrace,
  type StateTraceStep,
} from "./types";

export {
  convertBranchToOutcomeChain,
  expandRankShiftTransitions,
} from "./outcomeChainMigration";

export interface OutcomeChainEvalDeps {
  evaluateCondition: (
    node: ConditionNode,
    ctx: EvaluateConditionContext,
  ) => { passed: boolean; leafTraces: LeafTrace[] };
  evaluateDerivedExpr: (
    expr: DerivedExpr,
    ctx: EvaluateConditionContext,
  ) => unknown;
}

function applyOutputs(
  target: Record<string, unknown>,
  output: Readonly<Record<string, unknown>> | undefined,
  expressions: Readonly<Record<string, DerivedExpr>> | undefined,
  ctx: EvaluateConditionContext,
  evalExpr: OutcomeChainEvalDeps["evaluateDerivedExpr"],
): void {
  for (const [k, v] of Object.entries(output ?? {})) {
    if (!isForbiddenObjectKey(k)) target[k] = v;
  }
  for (const [k, expr] of Object.entries(expressions ?? {})) {
    if (!isForbiddenObjectKey(k)) target[k] = evalExpr(expr, ctx);
  }
}

function pushEffects(
  list: DeclarativeEffect[],
  incoming?: readonly DeclarativeEffect[],
): void {
  if (!incoming) return;
  for (const eff of incoming) list.push({ ...eff });
}

/**
 * Infer transition direction from `OutcomeDef.rank` (or array order) when no
 * explicit direction is provided: increasing => `"promote"`, decreasing => `"demote"`.
 */
export function inferTransitionDirection(
  outcomes: readonly OutcomeDef[],
  fromId: string,
  toId: string,
  explicitDirection?: OutcomeTransitionDirection,
): OutcomeTransitionDirection {
  if (explicitDirection !== undefined) return explicitDirection;
  if (fromId === "*") return "override";
  const fromIdx = outcomes.findIndex((o) => o.id === fromId);
  const toIdx = outcomes.findIndex((o) => o.id === toId);
  if (fromIdx === -1 || toIdx === -1) return "override";
  const fromOrder = outcomes[fromIdx]?.rank ?? fromIdx;
  const toOrder = outcomes[toIdx]?.rank ?? toIdx;
  if (toOrder > fromOrder) return "promote";
  if (toOrder < fromOrder) return "demote";
  return "lateral";
}

function sortTransitions(
  list: readonly OutcomeTransition[],
): OutcomeTransition[] {
  return list
    .map((tr, idx) => ({ tr, idx }))
    .sort(
      (a, b) => (b.tr.priority ?? 0) - (a.tr.priority ?? 0) || a.idx - b.idx,
    )
    .map((e) => e.tr);
}

function matchesFrom(tr: OutcomeTransition, cur: string): boolean {
  return (
    tr.from === "*" ||
    tr.from === cur ||
    (Array.isArray(tr.from) && (tr.from.includes("*") || tr.from.includes(cur)))
  );
}

interface RoundContext {
  stateId: string;
  outcomes: readonly OutcomeDef[];
  outcomeById: ReadonlyMap<string, OutcomeDef>;
  initialOutcomeId: string;
  effectiveVisitPolicy: "noRevisit" | "allowRevisit";
  hopCap: number;
  ctx: EvaluateConditionContext;
  deps: OutcomeChainEvalDeps;
  hops: OutcomeChainHopTrace[];
  evaluatedTransitions: OutcomeChainEvaluatedTransitionTrace[];
  firedTransitions: OutcomeTransition[];
  stateRef: {
    current: string;
    visited: Set<string>;
    blockedByNoRevisit: boolean;
  };
}

function evaluateTransitionRound(
  candidates: readonly OutcomeTransition[],
  roundFromOutcome: string,
  alreadyFiredReason: "higher_priority_matched" | "stage_already_transitioned",
  rc: RoundContext,
): "fired" | "none" | "max_hops" {
  let fired = false;

  for (const tr of candidates) {
    const base = {
      transitionId: tr.id,
      label: tr.label,
      ...(tr.stage !== undefined && { stage: tr.stage }),
      from: tr.from,
      to: tr.to,
      priority: tr.priority ?? 0,
      enabled: tr.enabled !== false,
      evaluatedFromOutcome: roundFromOutcome,
    };
    const skip = (
      skippedReason: NonNullable<
        OutcomeChainEvaluatedTransitionTrace["skippedReason"]
      >,
      matched = false,
      leafTraces: readonly LeafTrace[] = [],
    ) => {
      rc.evaluatedTransitions.push({
        ...base,
        matched,
        selected: false,
        skippedReason,
        leafTraces,
      });
    };

    if (tr.enabled === false) {
      skip("disabled");
      continue;
    }
    if (!matchesFrom(tr, roundFromOutcome)) {
      skip("from_mismatch");
      continue;
    }
    if (
      tr.onlyIfInitialIn &&
      !tr.onlyIfInitialIn.includes(rc.initialOutcomeId)
    ) {
      skip("initial_outcome_mismatch");
      continue;
    }
    if (tr.to === roundFromOutcome) {
      skip("self_transition");
      continue;
    }
    if (fired) {
      skip(alreadyFiredReason);
      continue;
    }
    if (
      rc.effectiveVisitPolicy === "noRevisit" &&
      rc.stateRef.visited.has(tr.to)
    ) {
      const res = rc.deps.evaluateCondition(tr.when, rc.ctx);
      if (res.passed) rc.stateRef.blockedByNoRevisit = true;
      skip("outcome_already_visited", res.passed, res.leafTraces);
      continue;
    }

    const res = rc.deps.evaluateCondition(tr.when, rc.ctx);
    if (!res.passed) {
      rc.evaluatedTransitions.push({
        ...base,
        matched: false,
        selected: false,
        leafTraces: res.leafTraces,
      });
      continue;
    }
    if (!rc.outcomeById.has(tr.to)) {
      throw new Error(
        `OutcomeChain "${rc.stateId}" transition "${tr.id}" targets unknown outcome "${tr.to}".`,
      );
    }
    if (rc.hops.length >= rc.hopCap) {
      skip("max_hops", true, res.leafTraces);
      return "max_hops";
    }

    fired = true;
    rc.stateRef.blockedByNoRevisit = false;
    rc.stateRef.current = tr.to;
    rc.stateRef.visited.add(tr.to);
    rc.firedTransitions.push(tr);
    rc.hops.push({
      hop: rc.hops.length + 1,
      transitionId: tr.id,
      ...(tr.label !== undefined && { label: tr.label }),
      ...(tr.stage !== undefined && { stage: tr.stage }),
      from: roundFromOutcome,
      to: tr.to,
      direction: inferTransitionDirection(
        rc.outcomes,
        roundFromOutcome,
        tr.to,
        tr.direction,
      ),
      leafTraces: res.leafTraces,
    });
    rc.evaluatedTransitions.push({
      ...base,
      matched: true,
      selected: true,
      leafTraces: res.leafTraces,
    });
  }
  return fired ? "fired" : "none";
}

/**
 * Evaluate an `outcomeChain` state: resolve initial outcome, run chained or
 * staged transitions, merge outputs/effects by precedence, and route next state.
 */
export function evaluateOutcomeChainState(params: {
  stateId: string;
  state: OutcomeChainStateNode;
  ctx: EvaluateConditionContext;
  outcome: Record<string, unknown>;
  effects: DeclarativeEffect[];
  deps: OutcomeChainEvalDeps;
}): { nextState: string; step: StateTraceStep } {
  const { stateId, state, ctx, outcome, effects, deps } = params;
  const outcomeById = new Map<string, OutcomeDef>();
  for (const def of state.outcomes) {
    if (isForbiddenObjectKey(def.id)) {
      throw new Error(
        `OutcomeChain "${stateId}" contains forbidden outcome id "${def.id}".`,
      );
    }
    if (outcomeById.has(def.id)) {
      throw new Error(
        `OutcomeChain "${stateId}" contains duplicate outcome id "${def.id}".`,
      );
    }
    outcomeById.set(def.id, def);
  }
  if (!outcomeById.has(state.defaultOutcomeId)) {
    throw new Error(
      `OutcomeChain "${stateId}" defaultOutcomeId "${state.defaultOutcomeId}" is not defined in outcomes.`,
    );
  }

  const initialRuleTraces: RuleTrace[] = [];
  let matchedInitialRule: OutcomeDerivationRule | undefined;
  let initialOutcomeId: string;
  const existing =
    !isForbiddenObjectKey(state.outcomeKey) &&
    Object.hasOwn(outcome, state.outcomeKey)
      ? outcome[state.outcomeKey]
      : undefined;

  if (
    state.initialSource === "existingOutcome" &&
    typeof existing === "string" &&
    outcomeById.has(existing)
  ) {
    initialOutcomeId = existing;
  } else {
    for (const rule of state.initialRules) {
      if (rule.enabled === false || matchedInitialRule) {
        initialRuleTraces.push({
          ruleId: rule.id,
          label: rule.label,
          enabled: rule.enabled !== false,
          matched: false,
          selected: false,
          ...(rule.enabled !== false && { skipped: true }),
          leafTraces: [],
        });
        continue;
      }
      const res = deps.evaluateCondition(rule.when, ctx);
      initialRuleTraces.push({
        ruleId: rule.id,
        label: rule.label,
        enabled: true,
        matched: res.passed,
        selected: res.passed,
        leafTraces: res.leafTraces,
      });
      if (res.passed) matchedInitialRule = rule;
    }
    initialOutcomeId = matchedInitialRule?.outcomeId ?? state.defaultOutcomeId;
    if (!outcomeById.has(initialOutcomeId)) {
      throw new Error(
        `OutcomeChain "${stateId}" initial rule resolved unknown outcome "${initialOutcomeId}".`,
      );
    }
  }

  const effectiveVisitPolicy =
    state.visitPolicy ??
    (state.evaluationMode === "staged" ? "allowRevisit" : "noRevisit");
  const normalizedMaxHops =
    typeof state.maxHops === "number" && Number.isFinite(state.maxHops)
      ? Math.floor(state.maxHops)
      : MAX_OUTCOME_HOPS;
  const hopCap = Math.max(0, Math.min(normalizedMaxHops, MAX_OUTCOME_HOPS));
  const hops: OutcomeChainHopTrace[] = [];
  const evaluatedTransitions: OutcomeChainEvaluatedTransitionTrace[] = [];
  const firedTransitions: OutcomeTransition[] = [];
  const stateRef = {
    current: initialOutcomeId,
    visited: new Set([initialOutcomeId]),
    blockedByNoRevisit: false,
  };
  let stoppedReason: OutcomeChainTrace["stoppedReason"] = "settled";

  const rc: RoundContext = {
    stateId,
    outcomes: state.outcomes,
    outcomeById,
    initialOutcomeId,
    effectiveVisitPolicy,
    hopCap,
    ctx,
    deps,
    hops,
    evaluatedTransitions,
    firedTransitions,
    stateRef,
  };

  if (state.evaluationMode === "chained") {
    const sorted = sortTransitions(state.transitions);
    while (true) {
      const status = evaluateTransitionRound(
        sorted,
        stateRef.current,
        "higher_priority_matched",
        rc,
      );
      if (status === "max_hops") {
        stoppedReason = "max_hops";
        break;
      }
      if (status === "none") {
        if (stateRef.blockedByNoRevisit) stoppedReason = "no_revisit_guard";
        break;
      }
    }
  } else {
    for (const stage of state.stages ?? []) {
      const stageCandidates = sortTransitions(
        state.transitions.filter((tr) => tr.stage === stage.id),
      );
      if (
        evaluateTransitionRound(
          stageCandidates,
          stateRef.current,
          "stage_already_transitioned",
          rc,
        ) === "max_hops"
      ) {
        stoppedReason = "max_hops";
        break;
      }
    }
    if (stoppedReason !== "max_hops" && stateRef.blockedByNoRevisit) {
      stoppedReason = "no_revisit_guard";
    }
  }

  const finalOutcomeId = stateRef.current;
  const settledDef = outcomeById.get(finalOutcomeId);
  if (!settledDef) {
    throw new Error(
      `OutcomeChain "${stateId}" settled on unknown outcome "${finalOutcomeId}".`,
    );
  }

  applyOutputs(
    outcome,
    settledDef.output,
    settledDef.outputExpressions,
    ctx,
    deps.evaluateDerivedExpr,
  );
  if (matchedInitialRule) {
    applyOutputs(
      outcome,
      matchedInitialRule.output,
      matchedInitialRule.outputExpressions,
      ctx,
      deps.evaluateDerivedExpr,
    );
  }
  for (const tr of firedTransitions) {
    applyOutputs(
      outcome,
      tr.output,
      tr.outputExpressions,
      ctx,
      deps.evaluateDerivedExpr,
    );
  }

  if (!isForbiddenObjectKey(state.outcomeKey)) {
    outcome[state.outcomeKey] = finalOutcomeId;
  }
  if (
    state.initialOutcomeKey &&
    !isForbiddenObjectKey(state.initialOutcomeKey)
  ) {
    outcome[state.initialOutcomeKey] = initialOutcomeId;
  }

  pushEffects(effects, matchedInitialRule?.effects);
  for (const tr of firedTransitions) pushEffects(effects, tr.effects);
  pushEffects(effects, settledDef.effects);

  const routed =
    state.outputRoutes && Object.hasOwn(state.outputRoutes, finalOutcomeId)
      ? state.outputRoutes[finalOutcomeId]
      : undefined;
  const nextState = routed ?? settledDef.target ?? state.next;

  return {
    nextState,
    step: {
      stateId,
      kind: "outcomeChain",
      outcomeChainTrace: {
        outcomeKey: state.outcomeKey,
        initialOutcomeId,
        ...(matchedInitialRule !== undefined && {
          matchedInitialRuleId: matchedInitialRule.id,
        }),
        finalOutcomeId,
        evaluationMode: state.evaluationMode,
        visitPolicy: effectiveVisitPolicy,
        initialRuleTraces,
        hops,
        evaluatedTransitions,
        stoppedReason,
      },
      nextState,
    },
  };
}
