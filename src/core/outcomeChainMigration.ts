import { computeLogicHash, isForbiddenObjectKey } from "./canonical";
import { collectStateTargets } from "./graphTopology";
import type {
  ConditionNode,
  DeclarativeEffect,
  DerivedExpr,
  LogicDocument,
  LogicGraph,
  LogicStateNode,
  LogicUiPosition,
  OutcomeDef,
  OutcomeDerivationRule,
  OutcomeTransition,
} from "./types";

/**
 * Expand selected outcomes into adjacent rank-shift transitions (+1 promote, -1 demote).
 */
export function expandRankShiftTransitions(params: {
  outcomes: readonly OutcomeDef[];
  selectedOutcomeIds: readonly string[];
  shift: 1 | -1;
  when: ConditionNode;
  idPrefix?: string;
  stage?: string;
  priority?: number;
  onlyIfInitialIn?: readonly string[];
  label?: string;
}): OutcomeTransition[] {
  const sorted = params.outcomes
    .map((o, idx) => ({ o, order: o.rank ?? idx, idx }))
    .sort((a, b) => a.order - b.order || a.idx - b.idx)
    .map((e) => e.o);
  const indexById = new Map(sorted.map((o, idx) => [o.id, idx]));
  const prefix = params.idPrefix ?? (params.shift > 0 ? "promote" : "demote");
  const seen = new Set<string>();
  const transitions: OutcomeTransition[] = [];

  for (const id of params.selectedOutcomeIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const idx = indexById.get(id);
    const target = idx !== undefined ? sorted[idx + params.shift] : undefined;
    if (!target) continue;
    transitions.push({
      id: `${prefix}_${id}_to_${target.id}`,
      ...(params.label !== undefined && { label: params.label }),
      from: id,
      to: target.id,
      ...(params.stage !== undefined && { stage: params.stage }),
      ...(params.priority !== undefined && { priority: params.priority }),
      direction: params.shift > 0 ? "promote" : "demote",
      ...(params.onlyIfInitialIn !== undefined && {
        onlyIfInitialIn: [...params.onlyIfInitialIn],
      }),
      when: params.when,
    });
  }
  return transitions;
}

function makeUniqueStateId(base: string, used: ReadonlySet<string>): string {
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

function resolveBranchOutcomeId(
  output: Readonly<Record<string, unknown>> | undefined,
  targetState: LogicStateNode | undefined,
  fallbackId: string,
  outcomeKey: string,
): string {
  const direct =
    output && Object.hasOwn(output, outcomeKey)
      ? output[outcomeKey]
      : undefined;
  if (
    typeof direct === "string" &&
    direct.length > 0 &&
    !isForbiddenObjectKey(direct)
  ) {
    return direct;
  }
  if (
    targetState?.kind === "terminal" &&
    targetState.output &&
    Object.hasOwn(targetState.output, outcomeKey)
  ) {
    const v = targetState.output[outcomeKey];
    if (typeof v === "string" && v.length > 0 && !isForbiddenObjectKey(v)) {
      return v;
    }
  }
  return fallbackId;
}

/**
 * Convert a `branch` state into an `outcomeChain` state immutably and recompute `logicHash`.
 */
export function convertBranchToOutcomeChain(
  doc: LogicDocument,
  stateId: string,
  options: {
    outcomeKey: string;
    initialOutcomeKey?: string;
    defaultOutcomeId?: string;
    next?: string;
  },
): LogicDocument {
  if (
    isForbiddenObjectKey(stateId) ||
    !Object.hasOwn(doc.logic.states, stateId)
  ) {
    throw new Error(`Unknown state "${stateId}".`);
  }
  const branch = doc.logic.states[stateId];
  if (!branch || branch.kind !== "branch") {
    throw new Error(`State "${stateId}" is not a branch state.`);
  }
  if (isForbiddenObjectKey(options.outcomeKey)) {
    throw new Error(`Forbidden outcomeKey "${options.outcomeKey}".`);
  }

  const externalRefs = new Set<string>();
  const nextStates: Record<string, LogicStateNode> = {};
  for (const [id, st] of Object.entries(doc.logic.states)) {
    if (isForbiddenObjectKey(id)) continue;
    nextStates[id] = st;
    if (id !== stateId) {
      for (const target of collectStateTargets(st)) externalRefs.add(target);
    }
  }

  const outcomeDefs = new Map<string, OutcomeDef>();
  const outcomeTargets = new Map<string, string>();
  const absorbedTerminals = new Set<string>();

  const registerOutcome = (
    id: string,
    targetId: string,
    target: LogicStateNode | undefined,
    out?: Readonly<Record<string, unknown>>,
    exprs?: Readonly<Record<string, DerivedExpr>>,
    effs?: readonly DeclarativeEffect[],
  ) => {
    if (!outcomeDefs.has(id)) {
      const term = target?.kind === "terminal" ? target : undefined;
      const mergedOut =
        out || term?.output
          ? { ...(out ?? {}), ...(term?.output ?? {}) }
          : undefined;
      const mergedExprs =
        exprs || term?.outputExpressions
          ? { ...(exprs ?? {}), ...(term?.outputExpressions ?? {}) }
          : undefined;
      const mergedEffects = [...(effs ?? []), ...(term?.effects ?? [])];
      outcomeDefs.set(id, {
        id,
        label: target?.label ?? id,
        rank: outcomeDefs.size + 1,
        ...(mergedOut &&
          Object.keys(mergedOut).length > 0 && { output: mergedOut }),
        ...(mergedExprs &&
          Object.keys(mergedExprs).length > 0 && {
            outputExpressions: mergedExprs,
          }),
        ...(mergedEffects.length > 0 && { effects: mergedEffects }),
      });
      outcomeTargets.set(id, targetId);
    }
    if (target?.kind === "terminal" && !externalRefs.has(targetId)) {
      absorbedTerminals.add(targetId);
    }
  };

  const initialRules: OutcomeDerivationRule[] = branch.rules.map((rule) => {
    const targetState = Object.hasOwn(nextStates, rule.target)
      ? nextStates[rule.target]
      : undefined;
    const outcomeId = resolveBranchOutcomeId(
      rule.output,
      targetState,
      rule.target,
      options.outcomeKey,
    );
    registerOutcome(outcomeId, rule.target, targetState);
    return {
      id: rule.id,
      ...(rule.label !== undefined && { label: rule.label }),
      ...(rule.enabled !== undefined && { enabled: rule.enabled }),
      when: rule.when,
      outcomeId,
      ...(rule.output !== undefined && { output: rule.output }),
      ...(rule.outputExpressions !== undefined && {
        outputExpressions: rule.outputExpressions,
      }),
      ...(rule.effects !== undefined && { effects: rule.effects }),
      ...(rule.meta !== undefined && { meta: rule.meta }),
    };
  });

  const defaultTargetState = Object.hasOwn(nextStates, branch.defaultTarget)
    ? nextStates[branch.defaultTarget]
    : undefined;
  const defaultOutcomeId =
    options.defaultOutcomeId ??
    resolveBranchOutcomeId(
      branch.defaultOutput,
      defaultTargetState,
      branch.defaultTarget,
      options.outcomeKey,
    );
  if (isForbiddenObjectKey(defaultOutcomeId)) {
    throw new Error(`Forbidden defaultOutcomeId "${defaultOutcomeId}".`);
  }

  const alreadyHadDefaultOutcome = outcomeDefs.has(defaultOutcomeId);
  registerOutcome(
    defaultOutcomeId,
    branch.defaultTarget,
    defaultTargetState,
    branch.defaultOutput,
    branch.defaultOutputExpressions,
    branch.defaultEffects,
  );
  if (
    alreadyHadDefaultOutcome &&
    (branch.defaultOutput !== undefined ||
      branch.defaultOutputExpressions !== undefined ||
      branch.defaultEffects !== undefined)
  ) {
    const usedRuleIds = new Set(initialRules.map((r) => r.id));
    initialRules.push({
      id: makeUniqueStateId(`${stateId}_default`, usedRuleIds),
      when: { op: "any" },
      outcomeId: defaultOutcomeId,
      ...(branch.defaultOutput !== undefined && {
        output: branch.defaultOutput,
      }),
      ...(branch.defaultOutputExpressions !== undefined && {
        outputExpressions: branch.defaultOutputExpressions,
      }),
      ...(branch.defaultEffects !== undefined && {
        effects: branch.defaultEffects,
      }),
    });
  }

  for (const id of absorbedTerminals) {
    if (id !== options.next) delete nextStates[id];
  }

  const usedIds = new Set(Object.keys(nextStates));
  const portTermMap = new Map<string, string>();
  const cleanTerm = (exitPort: string): string => {
    const existing = portTermMap.get(exitPort);
    if (existing) return existing;
    const slug = exitPort.toLowerCase().replace(/[^a-z0-9]+/g, "_") || "done";
    const termId = makeUniqueStateId(`${stateId}_${slug}`, usedIds);
    usedIds.add(termId);
    nextStates[termId] = { kind: "terminal", exitPort };
    portTermMap.set(exitPort, termId);
    return termId;
  };

  let sharedNext: string;
  if (options.next) {
    if (isForbiddenObjectKey(options.next)) {
      throw new Error(`Forbidden next state "${options.next}".`);
    }
    if (!Object.hasOwn(nextStates, options.next)) {
      nextStates[options.next] = {
        kind: "terminal",
        exitPort:
          defaultTargetState?.kind === "terminal"
            ? defaultTargetState.exitPort
            : "DONE",
      };
    } else if (absorbedTerminals.has(options.next)) {
      const existing = nextStates[options.next];
      if (existing?.kind === "terminal") {
        nextStates[options.next] = {
          kind: "terminal",
          exitPort: existing.exitPort,
          ...(existing.label !== undefined && { label: existing.label }),
        };
      }
    }
    sharedNext = options.next;
  } else {
    sharedNext =
      defaultTargetState?.kind === "terminal"
        ? cleanTerm(defaultTargetState.exitPort)
        : branch.defaultTarget;
  }

  const outputRoutes: Record<string, string> = {};
  for (const [outcomeId, origTarget] of outcomeTargets.entries()) {
    const orig = Object.hasOwn(doc.logic.states, origTarget)
      ? doc.logic.states[origTarget]
      : undefined;
    if (orig?.kind === "terminal") {
      if (options.next && sharedNext === options.next) continue;
      const routeTerm = cleanTerm(orig.exitPort);
      if (routeTerm !== sharedNext) outputRoutes[outcomeId] = routeTerm;
    } else if (origTarget !== sharedNext) {
      outputRoutes[outcomeId] = origTarget;
    }
  }

  nextStates[stateId] = {
    kind: "outcomeChain",
    ...(branch.label !== undefined && { label: branch.label }),
    ...(branch.description !== undefined && {
      description: branch.description,
    }),
    ...(branch.meta !== undefined && { meta: branch.meta }),
    outcomeKey: options.outcomeKey,
    ...(options.initialOutcomeKey !== undefined && {
      initialOutcomeKey: options.initialOutcomeKey,
    }),
    outcomes: Array.from(outcomeDefs.values()),
    initialSource: "rules",
    initialRules,
    defaultOutcomeId,
    evaluationMode: "chained",
    transitions: [],
    ...(Object.keys(outputRoutes).length > 0 && { outputRoutes }),
    next: sharedNext,
  };

  const nextPositions: Record<string, LogicUiPosition> = {};
  const branchPos = doc.ui.positions[stateId];
  for (const id of Object.keys(nextStates)) {
    const pos = Object.hasOwn(doc.ui.positions, id)
      ? doc.ui.positions[id]
      : undefined;
    if (pos) nextPositions[id] = { x: pos.x, y: pos.y };
    else if (branchPos) {
      nextPositions[id] = { x: branchPos.x + 240, y: branchPos.y };
    }
  }

  const nextGraph: LogicGraph = { ...doc.logic, states: nextStates };
  return {
    ...doc,
    logic: nextGraph,
    ui: { ...doc.ui, positions: nextPositions },
    contract: { ...doc.contract, logicHash: computeLogicHash(nextGraph) },
  };
}
