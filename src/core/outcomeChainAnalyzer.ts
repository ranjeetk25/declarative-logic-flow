import type { FactCatalog } from "./catalog";
import type {
  BranchStateNode,
  ConditionNode,
  DiagnosticSeverity,
  OutcomeChainStateNode,
  OutcomeTransition,
  StaticDiagnostic,
} from "./types";

export type AnalyzeBranchStateRulesFn = (
  stateId: string,
  state: BranchStateNode,
  catalog?: FactCatalog,
) => StaticDiagnostic[];

type TransitionItem = { tr: OutcomeTransition; idx: number };
type EmitFn = (
  sev: DiagnosticSeverity,
  code: string,
  msg: string,
  ruleId?: string,
) => void;

function isUnconditional(node: ConditionNode): boolean {
  if (node.op === "any") return true;
  if (node.op === "all") return node.conditions.every(isUnconditional);
  if (node.op === "anyGroup") return node.conditions.some(isUnconditional);
  return false;
}

function fromEntries(from: OutcomeTransition["from"]): string[] {
  if (from === "*") return [];
  return typeof from === "string" ? [from] : [...from];
}

function matchesFrom(tr: OutcomeTransition, outcomeId: string): boolean {
  return (
    tr.from === "*" ||
    tr.from === outcomeId ||
    (Array.isArray(tr.from) && tr.from.includes(outcomeId))
  );
}

function collectUniqueIds(
  items: readonly { id: string }[],
  label: string,
  code: string,
  stateId: string,
  emit: EmitFn,
): Set<string> {
  const ids = new Set<string>();
  const dups = new Set<string>();
  for (const item of items) {
    if (ids.has(item.id) && !dups.has(item.id)) {
      dups.add(item.id);
      const msg = `OutcomeChain "${stateId}" declares duplicate ${label} id "${item.id}".`;
      emit("error", code, msg);
    }
    ids.add(item.id);
  }
  return ids;
}

function checkUnknownAndStaged(
  stateId: string,
  state: OutcomeChainStateNode,
  outcomeIds: ReadonlySet<string>,
  stageIds: ReadonlySet<string>,
  emit: EmitFn,
): void {
  const unknown = (refId: string, ctx: string, ruleId?: string) => {
    const msg = `OutcomeChain "${stateId}" ${ctx} references unknown outcome "${refId}".`;
    emit("error", "OUTCOME_CHAIN_UNKNOWN_OUTCOME", msg, ruleId);
  };

  if (!outcomeIds.has(state.defaultOutcomeId))
    unknown(state.defaultOutcomeId, "defaultOutcomeId");
  for (const r of state.initialRules) {
    if (!outcomeIds.has(r.outcomeId))
      unknown(r.outcomeId, `initialRule "${r.id}"`, r.id);
  }
  for (const tr of state.transitions) {
    if (!outcomeIds.has(tr.to))
      unknown(tr.to, `transition "${tr.id}" target`, tr.id);
    for (const f of fromEntries(tr.from)) {
      if (f !== "*" && !outcomeIds.has(f))
        unknown(f, `transition "${tr.id}" from`, tr.id);
    }
    for (const initId of tr.onlyIfInitialIn ?? []) {
      if (!outcomeIds.has(initId))
        unknown(initId, `transition "${tr.id}" onlyIfInitialIn`, tr.id);
    }
  }
  for (const k of Object.keys(state.outputRoutes ?? {})) {
    if (!outcomeIds.has(k)) unknown(k, "outputRoutes");
  }

  if (state.evaluationMode !== "staged") return;
  if (!state.stages || state.stages.length === 0) {
    const msg = `OutcomeChain "${stateId}" uses staged mode without declaring any stages.`;
    emit("error", "OUTCOME_CHAIN_STAGED_CONFIG", msg);
  }
  for (const tr of state.transitions) {
    if (tr.enabled === false) continue;
    if (!tr.stage) {
      const msg = `OutcomeChain "${stateId}" staged transition "${tr.id}" is missing a stage.`;
      emit("error", "OUTCOME_CHAIN_STAGED_CONFIG", msg, tr.id);
    } else if (!stageIds.has(tr.stage)) {
      const msg = `OutcomeChain "${stateId}" transition "${tr.id}" references unknown stage "${tr.stage}".`;
      emit("error", "OUTCOME_CHAIN_STAGED_CONFIG", msg, tr.id);
    }
  }
}

function checkSelfReachableAndPromoted(
  stateId: string,
  state: OutcomeChainStateNode,
  outcomeIds: ReadonlySet<string>,
  stageIds: ReadonlySet<string>,
  emit: EmitFn,
): void {
  for (const tr of state.transitions) {
    if (
      tr.from === tr.to ||
      (Array.isArray(tr.from) && tr.from.includes(tr.to))
    ) {
      const msg = `OutcomeChain "${stateId}" transition "${tr.id}" has self-transition on "${tr.to}".`;
      emit("warn", "OUTCOME_CHAIN_SELF_TRANSITION", msg, tr.id);
    }
  }

  if (state.initialSource !== "existingOutcome") {
    const initial = new Set<string>();
    if (outcomeIds.has(state.defaultOutcomeId))
      initial.add(state.defaultOutcomeId);
    for (const r of state.initialRules) {
      if (r.enabled !== false && outcomeIds.has(r.outcomeId))
        initial.add(r.outcomeId);
    }
    const reachable = new Set<string>(initial);
    let changed = true;
    while (changed) {
      changed = false;
      for (const tr of state.transitions) {
        if (tr.enabled === false || !outcomeIds.has(tr.to)) continue;
        if (
          state.evaluationMode === "staged" &&
          (!tr.stage || !stageIds.has(tr.stage))
        ) {
          continue;
        }
        if (
          tr.onlyIfInitialIn !== undefined &&
          !tr.onlyIfInitialIn.some((id) => initial.has(id))
        ) {
          continue;
        }
        if (reachable.has(tr.to)) continue;
        const canFire =
          tr.from === "*"
            ? [...reachable].some((id) => id !== tr.to)
            : fromEntries(tr.from).some(
                (id) => id !== tr.to && reachable.has(id),
              );
        if (canFire) {
          reachable.add(tr.to);
          changed = true;
        }
      }
    }
    for (const id of outcomeIds) {
      if (!reachable.has(id)) {
        const msg = `OutcomeChain "${stateId}" outcome "${id}" is unreachable.`;
        emit("warn", "OUTCOME_CHAIN_UNREACHABLE_OUTCOME", msg);
      }
    }
  }

  const stageIdxById = new Map<string, number>();
  (state.stages ?? []).forEach((s, idx) => {
    if (!stageIdxById.has(s.id)) stageIdxById.set(s.id, idx);
  });

  for (const outcomeId of outcomeIds) {
    for (const tr of state.transitions) {
      if (
        tr.enabled === false ||
        tr.onlyIfInitialIn !== undefined ||
        tr.to === outcomeId ||
        !matchesFrom(tr, outcomeId) ||
        !isUnconditional(tr.when)
      ) {
        continue;
      }
      if (state.evaluationMode === "staged") {
        const sIdx = tr.stage ? stageIdxById.get(tr.stage) : undefined;
        if (sIdx === undefined) continue;
        const reEnteredLater = state.transitions.some((later) => {
          if (later.enabled === false || later.to !== outcomeId || !later.stage)
            return false;
          const laterIdx = stageIdxById.get(later.stage);
          return laterIdx !== undefined && laterIdx > sIdx;
        });
        if (reEnteredLater) continue;
      }
      const msg = `OutcomeChain "${stateId}" outcome "${outcomeId}" has unconditional exit "${tr.id}" to "${tr.to}".`;
      emit("warn", "OUTCOME_CHAIN_ALWAYS_PROMOTED", msg, tr.id);
      break;
    }
  }
}

function checkOutcomeCycles(
  stateId: string,
  state: OutcomeChainStateNode,
  outcomeIds: ReadonlySet<string>,
  emit: EmitFn,
): void {
  const adj = new Map<string, Set<string>>();
  for (const id of outcomeIds) adj.set(id, new Set<string>());
  const declared = [...outcomeIds];
  for (const tr of state.transitions) {
    if (tr.enabled === false || !outcomeIds.has(tr.to)) continue;
    const sources =
      tr.from === "*"
        ? declared.filter((id) => id !== tr.to)
        : fromEntries(tr.from).filter(
            (id) => outcomeIds.has(id) && id !== tr.to,
          );
    for (const src of sources) adj.get(src)?.add(tr.to);
  }

  const visitPolicy =
    state.visitPolicy ??
    (state.evaluationMode === "staged" ? "allowRevisit" : "noRevisit");
  const sev: DiagnosticSeverity =
    state.evaluationMode === "chained" &&
    visitPolicy === "allowRevisit" &&
    state.maxHops === undefined
      ? "error"
      : "warn";

  // 0 = WHITE, 1 = GRAY, 2 = BLACK
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const dfs = (u: string) => {
    color.set(u, 1);
    stack.push(u);
    for (const v of adj.get(u) ?? []) {
      const c = color.get(v) ?? 0;
      if (c === 1) {
        const idx = stack.indexOf(v);
        const path = idx >= 0 ? [...stack.slice(idx), v] : [u, v];
        const msg = `OutcomeChain "${stateId}" contains cycle: ${path.join(" -> ")}.`;
        emit(sev, "OUTCOME_CHAIN_CYCLE", msg);
      } else if (c === 0) {
        dfs(v);
      }
    }
    stack.pop();
    color.set(u, 2);
  };
  for (const id of outcomeIds) {
    if ((color.get(id) ?? 0) === 0) dfs(id);
  }
}

function collectShadowedIds(
  stateId: string,
  items: readonly TransitionItem[],
  defaultTarget: string,
  catalog: FactCatalog | undefined,
  analyzeBranchFn: AnalyzeBranchStateRulesFn,
): Set<string> {
  const synthetic: BranchStateNode = {
    kind: "branch",
    rules: items.map(({ tr }) => ({
      id: tr.id,
      label: tr.label,
      enabled: true,
      when: tr.when,
      target: tr.to,
    })),
    defaultTarget,
  };
  const shadowed = new Set<string>();
  for (const d of analyzeBranchFn(stateId, synthetic, catalog)) {
    if (
      (d.code === "BRANCH_SHADOWED_RULE" ||
        d.code === "BRANCH_UNREACHABLE_RULE") &&
      d.ruleId
    ) {
      shadowed.add(d.ruleId);
    }
  }
  return shadowed;
}

function checkShadowedRulesAndTransitions(
  stateId: string,
  state: OutcomeChainStateNode,
  outcomeIds: ReadonlySet<string>,
  catalog: FactCatalog | undefined,
  analyzeBranchFn: AnalyzeBranchStateRulesFn | undefined,
  emit: EmitFn,
  diagnostics: StaticDiagnostic[],
): void {
  if (!analyzeBranchFn) return;

  if (state.initialRules.length > 0) {
    const syntheticInitial: BranchStateNode = {
      kind: "branch",
      rules: state.initialRules.map((r) => ({
        id: r.id,
        label: r.label,
        enabled: r.enabled,
        when: r.when,
        target: r.outcomeId,
      })),
      defaultTarget: state.defaultOutcomeId,
    };
    for (const d of analyzeBranchFn(stateId, syntheticInitial, catalog)) {
      if (
        d.code === "BRANCH_SHADOWED_RULE" ||
        d.code === "BRANCH_UNREACHABLE_RULE"
      ) {
        diagnostics.push({
          ...d,
          severity: "warn",
          code: "OUTCOME_CHAIN_SHADOWED_INITIAL_RULE",
        });
      } else if (d.code === "BRANCH_ANALYSIS_BOUNDED") {
        diagnostics.push(d);
      }
    }
  }

  const declared = [...outcomeIds];
  const groups = new Map<string, TransitionItem[]>();
  state.transitions.forEach((tr, idx) => {
    if (tr.enabled === false) return;
    const stageKey = state.evaluationMode === "staged" ? (tr.stage ?? "") : "";
    const rawFroms =
      tr.from === "*"
        ? declared.length > 0
          ? declared.filter((id) => id !== tr.to)
          : ["*"]
        : fromEntries(tr.from).filter((id) => id !== tr.to);
    for (const fromOutcome of new Set(rawFroms)) {
      const key = `${fromOutcome}\0${stageKey}`;
      const list = groups.get(key) ?? [];
      list.push({ tr, idx });
      groups.set(key, list);
    }
  });

  const appCounts = new Map<number, number>();
  const shCounts = new Map<number, number>();
  const recordSlice = (
    active: readonly TransitionItem[],
    shadowed: ReadonlySet<string>,
  ) => {
    for (const { tr, idx } of active) {
      appCounts.set(idx, (appCounts.get(idx) ?? 0) + 1);
      if (shadowed.has(tr.id)) shCounts.set(idx, (shCounts.get(idx) ?? 0) + 1);
    }
  };

  for (const items of groups.values()) {
    items.sort(
      (a, b) => (b.tr.priority ?? 0) - (a.tr.priority ?? 0) || a.idx - b.idx,
    );
    if (!items.some(({ tr }) => tr.onlyIfInitialIn !== undefined)) {
      recordSlice(
        items,
        collectShadowedIds(
          stateId,
          items,
          state.next,
          catalog,
          analyzeBranchFn,
        ),
      );
      continue;
    }

    const allInitIds = [
      ...new Set([
        ...declared,
        ...items.flatMap(({ tr }) => tr.onlyIfInitialIn ?? []),
      ]),
    ];
    if (allInitIds.length === 0) continue;

    const cache = new Map<string, Set<string>>();
    for (const initId of allInitIds) {
      const active = items.filter(
        ({ tr }) => !tr.onlyIfInitialIn || tr.onlyIfInitialIn.includes(initId),
      );
      if (active.length === 0) continue;
      const key = active.map((i) => i.idx).join(",");
      let shadowed = cache.get(key);
      if (!shadowed) {
        shadowed = collectShadowedIds(
          stateId,
          active,
          state.next,
          catalog,
          analyzeBranchFn,
        );
        cache.set(key, shadowed);
      }
      recordSlice(active, shadowed);
    }
  }

  const reported = new Set<string>();
  state.transitions.forEach((tr, idx) => {
    if (tr.enabled === false) return;
    const emptyFrom = Array.isArray(tr.from) && tr.from.length === 0;
    const emptyInit =
      Array.isArray(tr.onlyIfInitialIn) && tr.onlyIfInitialIn.length === 0;
    const app = appCounts.get(idx) ?? 0;
    const sh = shCounts.get(idx) ?? 0;
    if (emptyFrom || emptyInit || (app > 0 && sh === app)) {
      if (reported.has(tr.id)) return;
      reported.add(tr.id);
      const msg = `OutcomeChain "${stateId}" transition "${tr.id}" is shadowed or unreachable.`;
      emit("warn", "OUTCOME_CHAIN_SHADOWED_TRANSITION", msg, tr.id);
    }
  });
}

/**
 * Analyze an `outcomeChain` state for duplicate IDs, unknown outcome references,
 * staged config errors, self-transitions, unreachable or always-promoted outcomes,
 * transition cycles, and shadowed initial rules or transitions.
 */
export function analyzeOutcomeChainState(
  stateId: string,
  state: OutcomeChainStateNode,
  catalog?: FactCatalog,
  analyzeBranchFn?: AnalyzeBranchStateRulesFn,
): StaticDiagnostic[] {
  const diagnostics: StaticDiagnostic[] = [];
  const emit: EmitFn = (severity, code, message, ruleId) => {
    diagnostics.push({
      severity,
      code,
      stateId,
      ...(ruleId !== undefined && { ruleId }),
      message,
    });
  };
  const outcomeIds = collectUniqueIds(
    state.outcomes,
    "outcome",
    "OUTCOME_CHAIN_DUPLICATE_OUTCOME",
    stateId,
    emit,
  );
  const stageIds = collectUniqueIds(
    state.stages ?? [],
    "stage",
    "OUTCOME_CHAIN_STAGED_CONFIG",
    stateId,
    emit,
  );
  checkUnknownAndStaged(stateId, state, outcomeIds, stageIds, emit);
  checkSelfReachableAndPromoted(stateId, state, outcomeIds, stageIds, emit);
  checkOutcomeCycles(stateId, state, outcomeIds, emit);
  checkShadowedRulesAndTransitions(
    stateId,
    state,
    outcomeIds,
    catalog,
    analyzeBranchFn,
    emit,
    diagnostics,
  );
  return diagnostics;
}
