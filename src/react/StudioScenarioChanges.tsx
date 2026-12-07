import { useMemo } from "react";
import {
  type ConformanceVector,
  type EvaluationResult,
  type FactCatalog,
  type FactSnapshot,
  type LogicDocument,
  canonicalizeJson,
  evaluateFlow,
  formatSubflowKey,
  pinSubflowReference,
  resolveSubflowDocument,
  summarizeFlowContract,
} from "../core";
import { formatOutcomeDisplayValue } from "./tracePresentation";
import type { StudioWorkspaceScenario } from "./types";

interface StudioScenarioChangesProps {
  baseline: LogicDocument;
  draft: LogicDocument;
  parent?: LogicDocument;
  aggregatePreview?: boolean;
  parentScenario?: StudioWorkspaceScenario;
  previewBaselineSubflows?: Readonly<Record<string, LogicDocument>>;
  previewSubflows?: Readonly<Record<string, LogicDocument>>;
  catalog: FactCatalog;
  subflows?: Readonly<Record<string, LogicDocument>>;
  snapshot: FactSnapshot;
  clock: { nowIso: string; timezone: string };
  scenario?: Pick<ConformanceVector, "currentState" | "event">;
  invalidInputs: boolean;
  dirty: boolean;
}

function evaluateDraftPreview(
  props: StudioScenarioChangesProps,
  child: LogicDocument,
  useDrafts: boolean,
): { document: LogicDocument; result: EvaluationResult } | null {
  const { parent, catalog, snapshot, clock, scenario } = props;
  const evaluationScenario = parent ? props.parentScenario : undefined;
  let document = parent && parent.id !== child.id ? parent : child;
  let subflows =
    (useDrafts ? props.previewSubflows : props.previewBaselineSubflows) ??
    props.subflows;
  if (parent || props.aggregatePreview) {
    const preview = Object.assign(
      Object.create(null) as Record<string, LogicDocument>,
      subflows,
    );
    for (const [stateId, state] of Object.entries(document.logic.states)) {
      if (state.kind !== "subflow") continue;
      const pinnedVersion = state.flowRef.version;
      const matchesChild =
        Boolean(parent) &&
        state.flowRef.flowId === props.baseline.id &&
        (!pinnedVersion ||
          pinnedVersion === "latest" ||
          pinnedVersion === String(props.baseline.version ?? 1));
      const resolved = matchesChild
        ? child
        : resolveSubflowDocument(state.flowRef, subflows);
      if (
        !resolved ||
        (pinnedVersion &&
          pinnedVersion !== "latest" &&
          !matchesChild &&
          String(resolved.version ?? 1) !== pinnedVersion)
      )
        continue;
      preview[
        formatSubflowKey({
          flowId: resolved.id,
          version: String(resolved.version ?? 1),
        })
      ] = resolved;
      document = pinSubflowReference(document, stateId, resolved);
    }
    subflows = preview;
  }
  try {
    const result = evaluateFlow(
      document,
      {
        snapshot: evaluationScenario?.snapshot ?? snapshot,
        clock: evaluationScenario?.clock ?? clock,
        subflows,
        allowStubs: true,
        currentState:
          evaluationScenario?.currentState ??
          (parent ? undefined : scenario?.currentState),
        event:
          evaluationScenario?.event ?? (parent ? undefined : scenario?.event),
      },
      catalog,
    );
    return result.status === "error" ? null : { document, result };
  } catch {
    return null;
  }
}

export function StudioScenarioChanges(props: StudioScenarioChangesProps) {
  const isAggregate = Boolean(props.parent || props.aggregatePreview);
  const rows = useMemo(() => {
    if (props.invalidInputs || (!props.dirty && !isAggregate)) return [];
    const after = evaluateDraftPreview(props, props.draft, true);
    const before = props.dirty
      ? evaluateDraftPreview(props, props.baseline, false)
      : after;
    if (!before || !after) return null;
    const { document } = after;
    const outputs = summarizeFlowContract(
      document,
      props.catalog,
      props.subflows,
    );
    return outputs.primaryOutputs.map(({ key, label }) => {
      const beforeValue = before.result.outcome[key];
      const afterValue = after.result.outcome[key];
      const changed =
        canonicalizeJson(beforeValue ?? null) !==
        canonicalizeJson(afterValue ?? null);
      const display = (value: unknown) =>
        value == null
          ? "No result"
          : formatOutcomeDisplayValue(
              value,
              key,
              document,
              props.catalog,
              props.clock.timezone,
            );
      return {
        key,
        label,
        changed,
        before: display(beforeValue),
        after: display(afterValue),
      };
    });
  }, [props, isAggregate]);
  if (!props.dirty && !isAggregate) return null;

  const changed = rows?.filter((row) => row.changed) ?? [];
  const visible = isAggregate ? rows : changed;
  return (
    <details
      aria-label="Scenario impact"
      open={!props.parent || props.dirty}
      className="space-y-2 rounded-lg border bg-card px-3 py-2"
    >
      <summary className="cursor-pointer text-sm font-semibold">
        <span className="ml-1">
          {props.parent
            ? `Scenario impact on ${props.parent.name}`
            : props.aggregatePreview
              ? "Workspace deadline preview"
              : "Scenario impact"}
        </span>
        {props.dirty && rows && !props.invalidInputs && (
          <span className="ml-2 text-xs font-normal text-muted-foreground">
            {changed.length
              ? `${changed.length} changed`
              : "No calculated results changed"}
          </span>
        )}
      </summary>
      {isAggregate && (
        <p className="text-xs text-muted-foreground">
          {props.parentScenario?.label
            ? `Aggregate scenario · ${props.parentScenario.label}. `
            : "Uses the active scenario. "}
          Uses workspace rule files. Saving updates the selected JSON file.
        </p>
      )}
      {props.invalidInputs || rows === null ? (
        <output className="block text-xs text-muted-foreground">
          {props.invalidInputs
            ? "Correct the scenario inputs to see its results."
            : "The saved and draft results could not be compared with these inputs."}
        </output>
      ) : (
        Boolean(visible?.length) && (
          <ul
            className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3"
            aria-live="polite"
          >
            {visible?.map((row) => (
              <li key={row.key} className="rounded-md border p-2 text-sm">
                <div className="text-xs text-muted-foreground">{row.label}</div>
                {row.changed ? (
                  <div className="flex flex-wrap gap-x-2 text-xs">
                    <span>Saved {row.before}</span>
                    <span className="font-semibold">Draft {row.after}</span>
                  </div>
                ) : (
                  <div className="font-medium">{row.after}</div>
                )}
              </li>
            ))}
          </ul>
        )
      )}
    </details>
  );
}
