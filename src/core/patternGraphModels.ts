import { isForbiddenObjectKey } from "./canonical";
import { describeConditionNode, formatStateLabel } from "./explain";
import type {
  EvaluationResult,
  ExecutionTrace,
  LogicDocument,
  LogicStateNode,
} from "./types";

const getSt = (states: Readonly<Record<string, LogicStateNode>>, id: string) =>
  !isForbiddenObjectKey(id) && Object.hasOwn(states, id)
    ? states[id]
    : undefined;

export interface DecisionTreeEdgeView {
  id: string;
  label: string;
  conditionText: string;
  target: string;
  isDefault: boolean;
  active: boolean;
  child: DecisionTreeNodeView | null;
}

export interface DecisionTreeNodeView {
  stateId: string;
  label: string;
  kind: LogicStateNode["kind"];
  depth: number;
  ancestralConditions: string[];
  active: boolean;
  edges: DecisionTreeEdgeView[];
}

export interface DecisionTreeModel {
  root: DecisionTreeNodeView | null;
  hasMergedBranches: boolean;
  nodeCount: number;
}

export function buildDecisionTreeModel(
  doc: LogicDocument,
  rootStateId: string,
  trace?: ExecutionTrace,
): DecisionTreeModel {
  const states = doc.logic.states;
  if (!getSt(states, rootStateId)) {
    return { root: null, hasMergedBranches: false, nodeCount: 0 };
  }
  const traceMap = new Map(trace?.steps.map((s) => [s.stateId, s]) ?? []);
  const seenEver = new Set<string>();
  let hasMergedBranches = false;
  let nodeCount = 0;

  const build = (
    stateId: string,
    depth: number,
    ancestral: string[],
    path: Set<string>,
    incomingEdgeActive: boolean,
  ): DecisionTreeNodeView | null => {
    const st = getSt(states, stateId);
    if (!st) return null;
    if (seenEver.has(stateId) && st.kind === "branch") hasMergedBranches = true;
    seenEver.add(stateId);
    nodeCount++;
    const step = traceMap.get(stateId);
    const active =
      incomingEdgeActive &&
      Boolean(step || trace?.visitedStates.includes(stateId));
    const edges: DecisionTreeEdgeView[] = [];

    if (st.kind === "branch" && depth < 12) {
      const nextPath = new Set(path).add(stateId);
      for (const r of st.rules) {
        if (r.enabled === false) continue;
        const ct = describeConditionNode(r.when);
        const edgeActive = active && step?.matchedRuleId === r.id;
        edges.push({
          id: r.id,
          label: r.label?.trim() || ct,
          conditionText: ct,
          target: r.target,
          isDefault: false,
          active: edgeActive,
          child: nextPath.has(r.target)
            ? null
            : build(
                r.target,
                depth + 1,
                [...ancestral, ct],
                nextPath,
                edgeActive,
              ),
        });
      }
      const defActive =
        active &&
        Boolean(
          step && !step.matchedRuleId && step.nextState === st.defaultTarget,
        );
      edges.push({
        id: "__default__",
        label: "Default",
        conditionText: "Otherwise",
        target: st.defaultTarget,
        isDefault: true,
        active: defActive,
        child: nextPath.has(st.defaultTarget)
          ? null
          : build(
              st.defaultTarget,
              depth + 1,
              [...ancestral, "Otherwise"],
              nextPath,
              defActive,
            ),
      });
    }

    return {
      stateId,
      label: formatStateLabel(stateId, doc),
      kind: st.kind,
      depth,
      ancestralConditions: ancestral,
      active,
      edges,
    };
  };

  return {
    root: build(rootStateId, 0, [], new Set(), true),
    hasMergedBranches,
    nodeCount,
  };
}

export interface LifecycleMatrixCell {
  fromStateId: string;
  event: string;
  transitions: Array<{
    id: string;
    label?: string;
    target: string;
    hasGuard: boolean;
  }>;
}

export interface LifecycleMatrixModel {
  states: Array<{ id: string; label: string; screen?: string }>;
  events: string[];
  cells: LifecycleMatrixCell[];
  currentWaitingStateId?: string;
  availableEvents: string[];
}

export function buildLifecycleMatrixModel(
  doc: LogicDocument,
  evalResult?: EvaluationResult,
): LifecycleMatrixModel {
  const events = new Set<string>();
  const cells: LifecycleMatrixCell[] = [];
  const states: LifecycleMatrixModel["states"] = [];
  for (const [id, st] of Object.entries(doc.logic.states)) {
    if (isForbiddenObjectKey(id) || st.kind !== "step") continue;
    const byEv = new Map<string, LifecycleMatrixCell["transitions"]>();
    for (const tr of st.transitions) {
      events.add(tr.event);
      const list = byEv.get(tr.event) ?? [];
      list.push({
        id: tr.id,
        label: tr.label,
        target: tr.target,
        hasGuard: Boolean(tr.when && tr.when.op !== "any"),
      });
      byEv.set(tr.event, list);
    }
    for (const [event, transitions] of byEv) {
      cells.push({ fromStateId: id, event, transitions });
    }
    states.push({ id, label: formatStateLabel(id, doc), screen: st.screen });
  }
  const waitingId =
    evalResult?.status === "waiting_for_event"
      ? evalResult.finalState
      : undefined;
  const waitingSt = waitingId ? getSt(doc.logic.states, waitingId) : undefined;
  return {
    states,
    events: [...events],
    cells,
    currentWaitingStateId: waitingId,
    availableEvents:
      waitingSt?.kind === "step"
        ? [...new Set(waitingSt.transitions.map((t) => t.event))]
        : [],
  };
}
