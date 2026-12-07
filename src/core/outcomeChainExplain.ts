import { canonicalizeJson } from "./canonical";
import {
  type FactCatalog,
  formatFactLabel,
  humanizeIdentifier,
} from "./catalog";
import type {
  SemanticDiffChange,
  describeConditionNode,
  describeRuleAssignments,
  describeRuleThenSentence,
} from "./explain";
import { inferTransitionDirection } from "./outcomeChain";
import type {
  DeclarativeEffect,
  DerivedExpr,
  LogicDocument,
  LogicNodeMeta,
  OutcomeChainStateNode,
  OutcomeDef,
  OutcomeDerivationRule,
  OutcomeTransition,
} from "./types";

export interface ExplainedRule {
  id: string;
  label?: string;
  group?: string;
  when: string;
  target?: string;
  disabled?: boolean;
}

export interface OutcomeChainExplainDeps {
  describeConditionNode: typeof describeConditionNode;
  describeRuleAssignments: typeof describeRuleAssignments;
  describeRuleThenSentence: typeof describeRuleThenSentence;
}

export function getMetaGroup(meta?: LogicNodeMeta): string | undefined {
  return typeof meta?.group === "string" && meta.group.trim()
    ? meta.group.trim()
    : undefined;
}

function formatEffectsSummary(
  effects?: readonly DeclarativeEffect[],
): string | undefined {
  if (!effects || effects.length === 0) return undefined;
  return `${effects.length} ${effects.length === 1 ? "effect" : "effects"} (${effects.map((e) => e.type).join(", ")})`;
}

export function explainOutcomeChainRules(
  state: OutcomeChainStateNode,
  deps: OutcomeChainExplainDeps,
  catalog?: FactCatalog,
  doc?: LogicDocument,
): ExplainedRule[] {
  const outcomeById = new Map(state.outcomes.map((o) => [o.id, o]));
  const stageById = new Map((state.stages ?? []).map((s) => [s.id, s]));
  const outLabel = (id: string): string =>
    id === "*"
      ? "any outcome"
      : outcomeById.get(id)?.label?.trim() || humanizeIdentifier(id);
  const assignText = (t: {
    output?: Readonly<Record<string, unknown>>;
    outputExpressions?: Readonly<Record<string, DerivedExpr>>;
  }): string => {
    const extra = deps.describeRuleAssignments(t, doc, catalog, {
      style: "plain",
    });
    return extra.length > 0
      ? ` (${extra.map((a) => `${a.outputLabel}: ${a.valueText}`).join(", ")})`
      : "";
  };
  const plainCond = (c: OutcomeTransition["when"]) =>
    deps.describeConditionNode(c, catalog, { style: "plain" });

  const entries: ExplainedRule[] = state.initialRules.map((rule) => ({
    id: rule.id,
    label: rule.label,
    group: getMetaGroup(rule.meta) ?? "Initial assignment",
    when: `If ${plainCond(rule.when)}, start at ${outLabel(rule.outcomeId)}${assignText(rule)}`,
    target: rule.outcomeId,
    disabled: rule.enabled === false,
  }));

  const defLabel = outLabel(state.defaultOutcomeId);
  entries.push({
    id: "default",
    label: "Default outcome",
    group: "Initial assignment",
    when:
      state.initialSource === "existingOutcome"
        ? `Use existing ${formatFactLabel(state.outcomeKey, catalog)} if set; otherwise start at ${defLabel}`
        : `Otherwise start at ${defLabel}`,
    target: state.defaultOutcomeId,
  });

  const useStage =
    state.evaluationMode === "staged" ||
    (state.stages?.length ?? 0) > 0 ||
    state.transitions.some((t) => Boolean(t.stage));
  const buckets = new Map<
    string,
    Array<{ tr: OutcomeTransition; idx: number }>
  >();
  if (useStage) {
    for (const s of state.stages ?? []) buckets.set(s.id, []);
  } else {
    const ordered = state.outcomes
      .map((o, idx) => ({ id: o.id, order: o.rank ?? idx, idx }))
      .sort((a, b) => a.order - b.order || a.idx - b.idx);
    for (const o of ordered) buckets.set(o.id, []);
  }
  for (const [idx, tr] of state.transitions.entries()) {
    const key = useStage
      ? (tr.stage ?? "__ungrouped__")
      : typeof tr.from === "string"
        ? tr.from
        : tr.from.join(",");
    const bucket = buckets.get(key) ?? [];
    bucket.push({ tr, idx });
    buckets.set(key, bucket);
  }

  const verbs = {
    promote: "Promote",
    demote: "Demote",
    lateral: "Move",
    override: "Override",
  } as const;
  for (const bucket of buckets.values()) {
    bucket.sort(
      (a, b) => (b.tr.priority ?? 0) - (a.tr.priority ?? 0) || a.idx - b.idx,
    );
    for (const { tr } of bucket) {
      const from0 = typeof tr.from === "string" ? tr.from : (tr.from[0] ?? "*");
      const dir = inferTransitionDirection(
        state.outcomes,
        from0,
        tr.to,
        tr.direction,
      );
      const fromText =
        tr.from === "*"
          ? "any outcome"
          : typeof tr.from === "string"
            ? outLabel(tr.from)
            : tr.from.map(outLabel).join(" or ");
      const stageLabel = tr.stage
        ? stageById.get(tr.stage)?.label?.trim() || humanizeIdentifier(tr.stage)
        : undefined;
      const guard = tr.onlyIfInitialIn?.length
        ? ` if initially ${tr.onlyIfInitialIn.map(outLabel).join(" or ")}`
        : "";
      entries.push({
        id: tr.id,
        label: tr.label,
        group:
          getMetaGroup(tr.meta) ??
          (stageLabel ? `Stage: ${stageLabel}` : `From ${fromText}`),
        when: `${stageLabel ? `[${stageLabel}] ` : ""}${verbs[dir]} from ${fromText} to ${outLabel(tr.to)}${guard} when ${plainCond(tr.when)}${assignText(tr)}`,
        target: tr.to,
        disabled: tr.enabled === false,
      });
    }
  }
  return entries;
}

function plainOutputs(
  target: {
    output?: Readonly<Record<string, unknown>>;
    outputExpressions?: Readonly<Record<string, DerivedExpr>>;
  },
  doc: LogicDocument,
  deps: OutcomeChainExplainDeps,
  catalog?: FactCatalog,
): string | undefined {
  const txt = deps.describeRuleThenSentence(target, doc, catalog, {
    style: "plain",
  });
  return txt !== "No output changes" ? txt : undefined;
}

function describeOutcome(
  o: OutcomeDef,
  doc: LogicDocument,
  deps: OutcomeChainExplainDeps,
  catalog?: FactCatalog,
): string {
  const parts = [
    o.label ? `label="${o.label}"` : undefined,
    o.description ? `description="${o.description}"` : undefined,
    o.rank !== undefined ? `rank=${o.rank}` : undefined,
    o.tone !== undefined ? `tone=${o.tone}` : undefined,
    o.target !== undefined ? `target=${o.target}` : undefined,
    plainOutputs(
      { output: o.output, outputExpressions: o.outputExpressions },
      doc,
      deps,
      catalog,
    ),
    formatEffectsSummary(o.effects),
  ].filter((p): p is string => Boolean(p));
  return parts.join("; ") || o.id;
}

function describeInitialRule(
  r: OutcomeDerivationRule,
  doc: LogicDocument,
  deps: OutcomeChainExplainDeps,
  catalog?: FactCatalog,
): string {
  const prefix = r.enabled === false ? "[Disabled] " : "";
  const when = deps.describeConditionNode(r.when, catalog, { style: "plain" });
  const details = [
    r.label ? `label="${r.label}"` : undefined,
    plainOutputs(r, doc, deps, catalog),
    formatEffectsSummary(r.effects),
  ].filter((d): d is string => Boolean(d));
  return `${prefix}When ${when} -> ${details.length ? `${r.outcomeId} (${details.join("; ")})` : r.outcomeId}`;
}

function describeTransitionWhen(
  tr: OutcomeTransition,
  deps: OutcomeChainExplainDeps,
  catalog?: FactCatalog,
): string {
  const fromText = typeof tr.from === "string" ? tr.from : tr.from.join(", ");
  const initText = tr.onlyIfInitialIn?.length
    ? ` [initial in ${tr.onlyIfInitialIn.join(", ")}]`
    : "";
  return `From ${fromText}${initText}: ${deps.describeConditionNode(tr.when, catalog, { style: "plain" })}`;
}

function describeTransitionEffect(
  tr: OutcomeTransition,
  doc: LogicDocument,
  deps: OutcomeChainExplainDeps,
  catalog?: FactCatalog,
): string {
  const parts = [
    tr.enabled === false ? "[Disabled]" : undefined,
    `to ${tr.to}`,
    tr.stage ? `stage=${tr.stage}` : undefined,
    tr.direction ? `direction=${tr.direction}` : undefined,
    tr.priority !== undefined ? `priority=${tr.priority}` : undefined,
    plainOutputs(tr, doc, deps, catalog),
    formatEffectsSummary(tr.effects),
  ].filter((p): p is string => Boolean(p));
  return parts.join("; ");
}

export function diffOutcomeChainState(params: {
  stateId: string;
  stateLabel: string;
  prevState: OutcomeChainStateNode;
  nextState: OutcomeChainStateNode;
  prevDoc: LogicDocument;
  nextDoc: LogicDocument;
  deps: OutcomeChainExplainDeps;
  catalog?: FactCatalog;
  changes: SemanticDiffChange[];
}): void {
  const {
    stateId,
    stateLabel,
    prevState,
    nextState,
    prevDoc,
    nextDoc,
    deps,
    catalog,
    changes,
  } = params;
  const emit = (
    kind: SemanticDiffChange["kind"],
    summary: string,
    opts?: { ruleId?: string; before?: string; after?: string },
  ) => changes.push({ kind, stateId, summary, ...opts });

  const stageStr = (s: OutcomeChainStateNode) =>
    (s.stages ?? []).map((st) => st.label ?? st.id).join(", ") || "None";
  const optStr = (v: string | number | undefined, fallback: string) =>
    v !== undefined ? String(v) : fallback;
  const scalars: Array<[string, string, string]> = [
    ["Outcome key", prevState.outcomeKey, nextState.outcomeKey],
    [
      "Initial outcome key",
      prevState.initialOutcomeKey ?? "Not set",
      nextState.initialOutcomeKey ?? "Not set",
    ],
    [
      "Initial outcome source",
      prevState.initialSource ?? "rules",
      nextState.initialSource ?? "rules",
    ],
    ["Default outcome", prevState.defaultOutcomeId, nextState.defaultOutcomeId],
    ["Evaluation mode", prevState.evaluationMode, nextState.evaluationMode],
    [
      "Visit policy",
      prevState.visitPolicy ?? "Default",
      nextState.visitPolicy ?? "Default",
    ],
    [
      "Max hops",
      optStr(prevState.maxHops, "Default"),
      optStr(nextState.maxHops, "Default"),
    ],
    ["Default next step", prevState.next, nextState.next],
    [
      "Outcome routes",
      canonicalizeJson(prevState.outputRoutes ?? {}),
      canonicalizeJson(nextState.outputRoutes ?? {}),
    ],
    ["Stages", stageStr(prevState), stageStr(nextState)],
  ];
  for (const [label, before, after] of scalars) {
    if (before !== after)
      emit("state_changed", `${label} in "${stateLabel}" updated`, {
        before,
        after,
      });
  }

  const diffById = <T extends { id: string; label?: string }>(
    prevItems: readonly T[],
    nextItems: readonly T[],
    noun: string,
    kinds: Record<"added" | "removed" | "changed", SemanticDiffChange["kind"]>,
    desc: (item: T, doc: LogicDocument) => string,
  ) => {
    const pMap = new Map(prevItems.map((i) => [i.id, i]));
    const nMap = new Map(nextItems.map((i) => [i.id, i]));
    for (const p of prevItems) {
      if (!nMap.has(p.id))
        emit(
          kinds.removed,
          `Removed ${noun} "${p.label ?? p.id}" from "${stateLabel}"`,
          { ruleId: p.id, before: desc(p, prevDoc) },
        );
    }
    for (const n of nextItems) {
      const p = pMap.get(n.id);
      if (!p)
        emit(
          kinds.added,
          `Added ${noun} "${n.label ?? n.id}" to "${stateLabel}"`,
          { ruleId: n.id, after: desc(n, nextDoc) },
        );
      else if (canonicalizeJson(p) !== canonicalizeJson(n))
        emit(
          kinds.changed,
          `Updated ${noun} "${n.label ?? n.id}" in "${stateLabel}"`,
          { ruleId: n.id, before: desc(p, prevDoc), after: desc(n, nextDoc) },
        );
    }
  };

  diffById(
    prevState.outcomes,
    nextState.outcomes,
    "outcome",
    {
      added: "outcome_added",
      removed: "outcome_removed",
      changed: "outcome_changed",
    },
    (o, d) => describeOutcome(o, d, deps, catalog),
  );
  diffById(
    prevState.initialRules,
    nextState.initialRules,
    "initial rule",
    {
      added: "initial_rule_added",
      removed: "initial_rule_removed",
      changed: "initial_rule_changed",
    },
    (r, d) => describeInitialRule(r, d, deps, catalog),
  );

  const pIdxMap = new Map(prevState.initialRules.map((r, i) => [r.id, i]));
  const nIdxMap = new Map(nextState.initialRules.map((r, i) => [r.id, i]));
  const sharedP = prevState.initialRules
    .filter((r) => nIdxMap.has(r.id))
    .map((r) => r.id);
  const sharedN = nextState.initialRules
    .filter((r) => pIdxMap.has(r.id))
    .map((r) => r.id);
  const pRankMap = new Map(sharedP.map((id, i) => [id, i]));
  for (const [nRank, id] of sharedN.entries()) {
    const pRank = pRankMap.get(id);
    if (pRank !== undefined && pRank !== nRank) {
      const pIdx = pIdxMap.get(id) ?? pRank;
      const nIdx = nIdxMap.get(id) ?? nRank;
      emit(
        "rule_reordered",
        `Reordered initial rule "${nextState.initialRules[nIdx]?.label ?? id}" in "${stateLabel}"`,
        {
          ruleId: id,
          before: `Position #${pIdx + 1}`,
          after: `Position #${nIdx + 1}`,
        },
      );
    }
  }

  const pTrMap = new Map(prevState.transitions.map((t) => [t.id, t]));
  const nTrMap = new Map(nextState.transitions.map((t) => [t.id, t]));
  for (const pTr of prevState.transitions) {
    if (!nTrMap.has(pTr.id)) {
      emit(
        "transition_removed",
        `Removed transition "${pTr.label ?? pTr.id}" from "${stateLabel}"`,
        {
          ruleId: pTr.id,
          before: `${describeTransitionWhen(pTr, deps, catalog)} -> ${describeTransitionEffect(pTr, prevDoc, deps, catalog)}`,
        },
      );
    }
  }
  const whenKey = (t: OutcomeTransition) =>
    canonicalizeJson({
      when: t.when,
      onlyIfInitialIn: t.onlyIfInitialIn ?? null,
      from: t.from,
    });
  const effectKey = (t: OutcomeTransition) =>
    canonicalizeJson({
      to: t.to,
      priority: t.priority ?? null,
      stage: t.stage ?? null,
      direction: t.direction ?? null,
      output: t.output ?? null,
      outputExpressions: t.outputExpressions ?? null,
      effects: t.effects ?? null,
      enabled: t.enabled !== false,
    });
  for (const nTr of nextState.transitions) {
    const pTr = pTrMap.get(nTr.id);
    if (!pTr) {
      emit(
        "transition_added",
        `Added transition "${nTr.label ?? nTr.id}" to "${stateLabel}"`,
        {
          ruleId: nTr.id,
          after: `${describeTransitionWhen(nTr, deps, catalog)} -> ${describeTransitionEffect(nTr, nextDoc, deps, catalog)}`,
        },
      );
      continue;
    }
    const lbl = nTr.label ?? nTr.id;
    if (whenKey(pTr) !== whenKey(nTr)) {
      emit(
        "transition_when_changed",
        `Updated condition for transition "${lbl}" in "${stateLabel}"`,
        {
          ruleId: nTr.id,
          before: describeTransitionWhen(pTr, deps, catalog),
          after: describeTransitionWhen(nTr, deps, catalog),
        },
      );
    }
    if (effectKey(pTr) !== effectKey(nTr)) {
      emit(
        "transition_changed",
        `Updated transition "${lbl}" in "${stateLabel}"`,
        {
          ruleId: nTr.id,
          before: describeTransitionEffect(pTr, prevDoc, deps, catalog),
          after: describeTransitionEffect(nTr, nextDoc, deps, catalog),
        },
      );
    }
    if (
      canonicalizeJson({ label: pTr.label ?? null, meta: pTr.meta ?? null }) !==
      canonicalizeJson({ label: nTr.label ?? null, meta: nTr.meta ?? null })
    ) {
      emit(
        "metadata",
        `Updated label or metadata for transition "${lbl}" in "${stateLabel}"`,
        {
          ruleId: nTr.id,
          before: pTr.label ?? pTr.id,
          after: nTr.label ?? nTr.id,
        },
      );
    }
  }
}
