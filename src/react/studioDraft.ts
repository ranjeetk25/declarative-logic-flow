import {
  type DerivedExpr,
  type LogicDocument,
  type LogicStateNode,
  type LogicUiLayout,
  type SemanticDiffChange,
  canonicalizeJson,
  computeSemanticFlowDiff,
  formatFactLabel,
} from "../core";

export interface StudioDraftChange extends SemanticDiffChange {
  parameters?: readonly {
    outputKey: string;
    label: string;
    before: string;
    after: string;
  }[];
}

function getRuleOutputs(
  state: LogicStateNode | undefined,
  ruleId: string,
): Readonly<Record<string, DerivedExpr>> | undefined {
  const rules =
    state?.kind === "branch"
      ? state.rules
      : state?.kind === "decisionTable"
        ? state.rows
        : state?.kind === "step"
          ? state.transitions
          : [];
  return rules.find((rule) => rule.id === ruleId)?.outputExpressions;
}

function signedDayAdjustment(
  expr: DerivedExpr | undefined,
): number | undefined {
  if (
    expr?.kind === "dateAdd" &&
    expr.days.kind === "const" &&
    typeof expr.days.value === "number"
  ) {
    return expr.days.value * (expr.direction ?? 1);
  }
}

function describeDayAdjustment(days: number): string {
  return `${days} ${Math.abs(days) === 1 ? "day" : "days"}`;
}

function describeRuleParameters(
  change: SemanticDiffChange,
  saved: LogicDocument,
  draft: LogicDocument,
): StudioDraftChange {
  if (
    change.kind !== "rule_then_changed" ||
    !change.stateId ||
    !change.ruleId
  ) {
    return change;
  }
  const previous = getRuleOutputs(
    saved.logic.states[change.stateId],
    change.ruleId,
  );
  const next = getRuleOutputs(
    draft.logic.states[change.stateId],
    change.ruleId,
  );
  if (!previous || !next) return change;

  const parameters = Object.entries(next).flatMap(([key, expression]) => {
    const before = signedDayAdjustment(previous[key]);
    const after = signedDayAdjustment(expression);
    if (before === undefined || after === undefined || before === after) {
      return [];
    }
    const label =
      draft.interface.outputDefs?.[key]?.label ?? formatFactLabel(key);
    return [
      {
        outputKey: key,
        label: `${label} · Adjust by days`,
        before: describeDayAdjustment(before),
        after: describeDayAdjustment(after),
      },
    ];
  });

  return parameters.length > 0 ? { ...change, parameters } : change;
}

function extractUiViewPreferences(ui: LogicUiLayout) {
  const extended = ui as LogicUiLayout & {
    preferredView?: string;
    stateViews?: Readonly<Record<string, string>>;
  };
  return {
    preferredView: extended.preferredView ?? null,
    stateViews: extended.stateViews ?? null,
  };
}

function extractUiLayoutOnly(ui: LogicUiLayout) {
  return {
    viewport: ui.viewport ?? null,
    positions: ui.positions,
    collapsedGroups: ui.collapsedGroups ?? null,
    notes: ui.notes ?? null,
  };
}

/** Describes changes against the saved document, including persisted Studio data. */
export function getStudioDraftChanges(
  saved: LogicDocument,
  draft: LogicDocument,
  semanticChanges?: readonly SemanticDiffChange[],
): readonly StudioDraftChange[] {
  if (saved === draft || canonicalizeJson(saved) === canonicalizeJson(draft)) {
    return [];
  }

  const changes = (
    semanticChanges ?? computeSemanticFlowDiff(saved, draft)
  ).map((change) => describeRuleParameters(change, saved, draft));
  if (
    canonicalizeJson(extractUiViewPreferences(saved.ui)) !==
    canonicalizeJson(extractUiViewPreferences(draft.ui))
  ) {
    changes.push({
      kind: "metadata",
      summary: "Default view preference updated",
    });
  }
  if (
    canonicalizeJson(extractUiLayoutOnly(saved.ui)) !==
    canonicalizeJson(extractUiLayoutOnly(draft.ui))
  ) {
    changes.push({ kind: "metadata", summary: "Graph layout updated" });
  }
  if (
    canonicalizeJson(saved.contract.conformanceVectors) !==
    canonicalizeJson(draft.contract.conformanceVectors)
  ) {
    changes.push({ kind: "metadata", summary: "Saved scenarios updated" });
  }
  if (changes.length === 0) {
    changes.push({ kind: "metadata", summary: "Flow document updated" });
  }
  return changes;
}

export function countStudioDraftChanges(
  saved: LogicDocument,
  draft: LogicDocument,
): number {
  return getStudioDraftChanges(saved, draft).length;
}
