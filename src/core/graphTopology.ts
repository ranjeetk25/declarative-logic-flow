import { isForbiddenObjectKey } from "./canonical";
import type { LogicDocument, LogicStateNode } from "./types";

export interface CollectStateTargetsOptions {
  /** Include disabled rules, rows, or transitions. Default: `true`. */
  includeDisabled?: boolean;
}

export interface CoreGraphEdge {
  source: string;
  target: string;
  edgeKey: string;
}

/**
 * Collect all outgoing target state IDs referenced by any `LogicStateNode`.
 * Centralizes state-target traversal so graph walkers stay consistent across all node kinds.
 */
export function collectStateTargets(
  state: LogicStateNode,
  options?: CollectStateTargetsOptions,
): string[] {
  const includeDisabled = options?.includeDisabled ?? true;
  switch (state.kind) {
    case "branch": {
      const out: string[] = [];
      for (const rule of state.rules) {
        if (includeDisabled || rule.enabled !== false) out.push(rule.target);
      }
      out.push(state.defaultTarget);
      return out;
    }
    case "decisionTable": {
      const out: string[] = [];
      for (const row of state.rows) {
        if (
          row.target !== undefined &&
          (includeDisabled || row.enabled !== false)
        ) {
          out.push(row.target);
        }
      }
      if (state.defaultTarget !== undefined) out.push(state.defaultTarget);
      return out;
    }
    case "compute":
      return [state.next];
    case "step":
      return state.transitions.map((tr) => tr.target);
    case "subflow": {
      const out = Object.values(state.outputRoutes);
      if (state.defaultTarget !== undefined) out.push(state.defaultTarget);
      return out;
    }
    case "outcomeChain": {
      const out: string[] = [];
      for (const routeTarget of Object.values(state.outputRoutes ?? {})) {
        out.push(routeTarget);
      }
      for (const outcome of state.outcomes) {
        if (outcome.target !== undefined) out.push(outcome.target);
      }
      out.push(state.next);
      return out;
    }
    case "terminal":
      return [];
  }
}

/**
 * Collect deduplicated directed edges across all states in `doc.logic.states`.
 */
export function collectGraphEdgesCore(
  doc: LogicDocument,
  options?: CollectStateTargetsOptions,
): CoreGraphEdge[] {
  const seen = new Set<string>();
  const edges: CoreGraphEdge[] = [];
  for (const [source, state] of Object.entries(doc.logic.states)) {
    for (const target of collectStateTargets(state, options)) {
      const edgeKey = `${source}->${target}`;
      if (seen.has(edgeKey)) continue;
      seen.add(edgeKey);
      edges.push({ source, target, edgeKey });
    }
  }
  return edges;
}

/**
 * Compute BFS-reachable state IDs from `doc.logic.initialState`.
 */
export function collectGraphReachableStatesCore(
  doc: LogicDocument,
  options?: CollectStateTargetsOptions,
): string[] {
  const includeDisabled = options?.includeDisabled ?? false;
  const states = doc.logic.states;
  const visited = new Set<string>();
  const queue: string[] = [];

  if (
    doc.logic.initialState &&
    !isForbiddenObjectKey(doc.logic.initialState) &&
    Object.hasOwn(states, doc.logic.initialState)
  ) {
    visited.add(doc.logic.initialState);
    queue.push(doc.logic.initialState);
  }

  while (queue.length > 0) {
    const id = queue.shift();
    if (!id) break;
    const state = states[id];
    if (!state) continue;
    for (const target of collectStateTargets(state, { includeDisabled })) {
      if (
        !isForbiddenObjectKey(target) &&
        Object.hasOwn(states, target) &&
        !visited.has(target)
      ) {
        visited.add(target);
        queue.push(target);
      }
    }
  }

  return [...visited].sort();
}
