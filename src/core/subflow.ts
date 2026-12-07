import { computeLogicHash, isForbiddenObjectKey } from "./canonical";
import { collectStateTargets } from "./graphTopology";
import { createLogicDocument, extractFactManifest } from "./manifest";
import type {
  LogicDocument,
  LogicGraph,
  LogicStateNode,
  LogicUiPosition,
  SubflowRef,
  SubflowStateNode,
  TerminalStateNode,
} from "./types";

export interface ExtractSubflowOptions {
  parent: LogicDocument;
  stateIds: readonly string[];
  subflowId: string;
  subflowName: string;
  entryStateId: string;
}

function cloneJson<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => cloneJson(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isForbiddenObjectKey(k)) continue;
    if (v !== undefined) out[k] = cloneJson(v);
  }
  return out as T;
}

function getAllStateTargets(state: LogicStateNode): string[] {
  return collectStateTargets(state);
}

function rewriteStateTargets(
  state: LogicStateNode,
  mapper: (target: string) => string,
): LogicStateNode {
  switch (state.kind) {
    case "branch":
      return {
        ...state,
        rules: state.rules.map((r) => ({ ...r, target: mapper(r.target) })),
        defaultTarget: mapper(state.defaultTarget),
      };
    case "decisionTable":
      return {
        ...state,
        rows: state.rows.map((r) =>
          r.target !== undefined ? { ...r, target: mapper(r.target) } : r,
        ),
        defaultTarget:
          state.defaultTarget !== undefined
            ? mapper(state.defaultTarget)
            : undefined,
      };
    case "compute":
      return { ...state, next: mapper(state.next) };
    case "step":
      return {
        ...state,
        transitions: state.transitions.map((t) => ({
          ...t,
          target: mapper(t.target),
        })),
      };
    case "subflow": {
      const nextRoutes: Record<string, string> = {};
      for (const [port, target] of Object.entries(state.outputRoutes)) {
        if (isForbiddenObjectKey(port)) continue;
        nextRoutes[port] = mapper(target);
      }
      return {
        ...state,
        outputRoutes: nextRoutes,
        defaultTarget:
          state.defaultTarget !== undefined
            ? mapper(state.defaultTarget)
            : undefined,
      };
    }
    case "outcomeChain": {
      let nextOutputRoutes: Record<string, string> | undefined;
      if (state.outputRoutes) {
        nextOutputRoutes = {};
        for (const [outcomeId, target] of Object.entries(state.outputRoutes)) {
          if (isForbiddenObjectKey(outcomeId)) continue;
          nextOutputRoutes[outcomeId] = mapper(target);
        }
      }
      return {
        ...state,
        outcomes: state.outcomes.map((outcome) =>
          outcome.target !== undefined
            ? { ...outcome, target: mapper(outcome.target) }
            : outcome,
        ),
        ...(nextOutputRoutes !== undefined && {
          outputRoutes: nextOutputRoutes,
        }),
        next: mapper(state.next),
      };
    }
    case "terminal":
      return state;
  }
}

function makeUniqueId(base: string, used: ReadonlySet<string>): string {
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

function toPortName(targetId: string): string {
  const cleaned = targetId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `TO_${cleaned || "EXIT"}`;
}

/**
 * Extract a contiguous selection of states from `parent` into a standalone
 * child `LogicDocument`, replacing the selection in `updatedParent` with a
 * pinned `subflow` node while preserving end-to-end execution semantics.
 */
export function extractSubflowFromSelection(opts: ExtractSubflowOptions): {
  updatedParent: LogicDocument;
  extractedChild: LogicDocument;
} {
  const { parent, stateIds, subflowId, subflowName, entryStateId } = opts;

  if (stateIds.length === 0) {
    throw new Error(
      "extractSubflowFromSelection requires at least one stateId.",
    );
  }

  const selectedSet = new Set(stateIds);
  const parentStates = parent.logic.states;

  for (const id of selectedSet) {
    if (isForbiddenObjectKey(id) || !Object.hasOwn(parentStates, id)) {
      throw new Error(
        `State "${id}" does not exist in parent flow "${parent.id}".`,
      );
    }
  }

  if (!selectedSet.has(entryStateId)) {
    throw new Error(
      `entryStateId "${entryStateId}" must be included in stateIds.`,
    );
  }

  if (
    selectedSet.has(parent.logic.initialState) &&
    parent.logic.initialState !== entryStateId
  ) {
    throw new Error(
      `Parent initialState "${parent.logic.initialState}" is in selection but does not match entryStateId "${entryStateId}".`,
    );
  }

  for (const [stateId, state] of Object.entries(parentStates)) {
    if (selectedSet.has(stateId)) continue;
    for (const target of getAllStateTargets(state)) {
      if (selectedSet.has(target) && target !== entryStateId) {
        throw new Error(
          `Cannot extract subflow: unselected state "${stateId}" transitions to non-entry state "${target}".`,
        );
      }
    }
  }

  // Clone selected states into childStates and collect existing exitPorts
  const childStates: Record<string, LogicStateNode> = {};
  const usedChildStateIds = new Set<string>(selectedSet);
  const usedChildExitPorts = new Set<string>();

  for (const id of selectedSet) {
    const parentState = parentStates[id];
    if (!parentState) continue;
    const cloned = cloneJson(parentState);
    childStates[id] = cloned;
    if (cloned.kind === "terminal") {
      usedChildExitPorts.add(cloned.exitPort);
    }
  }

  // Identify external targets leaving selectedSet
  const externalTargetToExitId = new Map<string, string>();
  const outputRoutes: Record<string, string> = {};
  const synthesizedExitIds: string[] = [];

  for (const id of stateIds) {
    const state = childStates[id];
    if (!state) continue;
    for (const target of getAllStateTargets(state)) {
      if (selectedSet.has(target) || externalTargetToExitId.has(target)) {
        continue;
      }
      const exitStateId = makeUniqueId(`exit_${target}`, usedChildStateIds);
      usedChildStateIds.add(exitStateId);

      const exitPort = makeUniqueId(toPortName(target), usedChildExitPorts);
      usedChildExitPorts.add(exitPort);

      const exitTerminal: TerminalStateNode = {
        kind: "terminal",
        label: `Exit to ${target}`,
        exitPort,
      };
      childStates[exitStateId] = exitTerminal;
      externalTargetToExitId.set(target, exitStateId);
      if (!isForbiddenObjectKey(exitPort)) {
        outputRoutes[exitPort] = target;
      }
      synthesizedExitIds.push(exitStateId);
    }
  }

  // Rewrite outgoing edges inside childStates to point to synthetic exit terminals
  for (const id of stateIds) {
    const current = childStates[id];
    if (!current) continue;
    childStates[id] = rewriteStateTargets(
      current,
      (t) => externalTargetToExitId.get(t) ?? t,
    );
  }

  // Compute UI positions for child & centroid for parent subflow node
  const childPositions: Record<string, LogicUiPosition> = {};
  let sumX = 0;
  let sumY = 0;
  let posCount = 0;
  let maxX = 0;
  let minY = 0;

  for (const id of selectedSet) {
    const pos = parent.ui.positions[id];
    if (pos) {
      childPositions[id] = { x: pos.x, y: pos.y };
      sumX += pos.x;
      sumY += pos.y;
      if (posCount === 0 || pos.x > maxX) maxX = pos.x;
      if (posCount === 0 || pos.y < minY) minY = pos.y;
      posCount++;
    }
  }

  synthesizedExitIds.forEach((exitId, idx) => {
    childPositions[exitId] = {
      x: (posCount > 0 ? maxX : 0) + 260,
      y: (posCount > 0 ? minY : 0) + idx * 120,
    };
  });

  const baseChildGraph: LogicGraph = {
    initialState: entryStateId,
    variables: { db: [], req: [] },
    states: childStates,
  };
  const childManifest = extractFactManifest(baseChildGraph);
  const childGraph: LogicGraph = {
    initialState: entryStateId,
    variables: {
      db: childManifest.dbFactIds,
      req: childManifest.reqFactIds,
      ...(childManifest.derivedFactIds.length > 0
        ? { derived: childManifest.derivedFactIds }
        : {}),
    },
    states: childStates,
  };

  const extractedChild = createLogicDocument({
    id: subflowId,
    name: subflowName,
    version: 1,
    factCatalogVersion: parent.factCatalogVersion,
    timezone: parent.timezone,
    logic: childGraph,
    ui: { positions: childPositions },
  });

  // Build updated parent graph
  const remainingStateIds = new Set(
    Object.keys(parentStates).filter((id) => !selectedSet.has(id)),
  );
  const subflowStateId = makeUniqueId(
    `subflow_${subflowId}`,
    remainingStateIds,
  );
  remainingStateIds.add(subflowStateId);

  const inputMap: Record<string, string> = {};
  for (const factId of [
    ...childManifest.dbFactIds,
    ...childManifest.reqFactIds,
  ]) {
    if (isForbiddenObjectKey(factId)) continue;
    inputMap[factId] = factId;
  }

  const nextParentStates: Record<string, LogicStateNode> = {};
  for (const [id, state] of Object.entries(parentStates)) {
    if (selectedSet.has(id) || isForbiddenObjectKey(id)) continue;
    nextParentStates[id] = rewriteStateTargets(cloneJson(state), (t) =>
      t === entryStateId ? subflowStateId : t,
    );
  }

  // If the selection included any existing TerminalStateNode(s), add proxy terminal(s) in parent
  const proxyTerminalIds: Array<{ id: string; pos?: LogicUiPosition }> = [];
  for (const id of selectedSet) {
    const orig = parentStates[id];
    if (!orig) continue;
    if (
      orig.kind === "terminal" &&
      !isForbiddenObjectKey(orig.exitPort) &&
      !Object.hasOwn(outputRoutes, orig.exitPort)
    ) {
      const proxyId = makeUniqueId(id, remainingStateIds);
      remainingStateIds.add(proxyId);
      nextParentStates[proxyId] = {
        kind: "terminal",
        label: orig.label,
        exitPort: orig.exitPort,
      };
      outputRoutes[orig.exitPort] = proxyId;
      proxyTerminalIds.push({ id: proxyId, pos: parent.ui.positions[id] });
    }
  }

  const subflowNode: SubflowStateNode = {
    kind: "subflow",
    label: subflowName,
    flowRef: {
      flowId: subflowId,
      version: String(extractedChild.version ?? 1),
      pinnedLogicHash: extractedChild.contract.logicHash,
    },
    inputMap,
    outputRoutes,
  };
  nextParentStates[subflowStateId] = subflowNode;

  const updatedInitialState = selectedSet.has(parent.logic.initialState)
    ? subflowStateId
    : parent.logic.initialState;

  const parentManifest = extractFactManifest({
    initialState: updatedInitialState,
    variables: { db: [], req: [] },
    states: nextParentStates,
  });

  const updatedGraph: LogicGraph = {
    initialState: updatedInitialState,
    variables: {
      db: parentManifest.dbFactIds,
      req: parentManifest.reqFactIds,
      ...(parentManifest.derivedFactIds.length > 0
        ? { derived: parentManifest.derivedFactIds }
        : {}),
    },
    states: nextParentStates,
  };

  const nextParentPositions: Record<string, LogicUiPosition> = {};
  for (const [id, pos] of Object.entries(parent.ui.positions)) {
    if (!selectedSet.has(id) && !isForbiddenObjectKey(id)) {
      nextParentPositions[id] = { x: pos.x, y: pos.y };
    }
  }
  nextParentPositions[subflowStateId] =
    posCount > 0
      ? { x: Math.round(sumX / posCount), y: Math.round(sumY / posCount) }
      : { x: 0, y: 0 };
  for (const proxy of proxyTerminalIds) {
    if (proxy.pos) {
      nextParentPositions[proxy.id] = { x: proxy.pos.x, y: proxy.pos.y };
    }
  }

  const updatedParent: LogicDocument = {
    ...parent,
    interface: {
      inputs: [...parentManifest.dbFactIds, ...parentManifest.reqFactIds],
      exitPorts: cloneJson(parent.interface.exitPorts),
    },
    logic: updatedGraph,
    ui: {
      ...parent.ui,
      positions: nextParentPositions,
    },
    contract: {
      logicHash: computeLogicHash(updatedGraph),
      conformanceVectors: cloneJson(parent.contract.conformanceVectors),
    },
  };

  return { updatedParent, extractedChild };
}

/**
 * Immutably pin a `subflow` state's `flowRef` to `child`'s authoritative
 * version and `logicHash`, recomputing `parent.contract.logicHash`.
 */
export function pinSubflowReference(
  parent: LogicDocument,
  stateId: string,
  child: LogicDocument,
): LogicDocument {
  const existing =
    !isForbiddenObjectKey(stateId) &&
    Object.hasOwn(parent.logic.states, stateId)
      ? parent.logic.states[stateId]
      : undefined;

  if (!existing || existing.kind !== "subflow") {
    throw new Error(
      `State "${stateId}" in flow "${parent.id}" is not a subflow state.`,
    );
  }

  const pinnedHash = computeLogicHash(child.logic);
  const updatedState: SubflowStateNode = {
    ...existing,
    flowRef: {
      flowId: child.id,
      version: String(child.version ?? 1),
      pinnedLogicHash: pinnedHash,
    },
  };

  const updatedGraph: LogicGraph = {
    ...parent.logic,
    states: {
      ...parent.logic.states,
      [stateId]: updatedState,
    },
  };

  return {
    ...parent,
    logic: updatedGraph,
    contract: {
      ...parent.contract,
      logicHash: computeLogicHash(updatedGraph),
    },
  };
}

export function formatSubflowKey(ref: SubflowRef): string {
  return `${ref.flowId}@${ref.version ?? "latest"}`;
}

/**
 * Resolve a `SubflowRef` against a workspace map of child `LogicDocument`s.
 * Checks versioned key (`flowId@version`), bare `flowId`, `flowId@latest`,
 * and finally scans document `.id` values as a fallback.
 */
export function resolveSubflowDocument(
  flowRef: SubflowRef,
  subflows?: Readonly<Record<string, LogicDocument>>,
): LogicDocument | undefined {
  if (!subflows) return undefined;
  if (flowRef.version !== undefined) {
    const versionedKey = `${flowRef.flowId}@${flowRef.version}`;
    if (
      !isForbiddenObjectKey(versionedKey) &&
      Object.hasOwn(subflows, versionedKey)
    ) {
      return subflows[versionedKey];
    }
  }
  if (
    !isForbiddenObjectKey(flowRef.flowId) &&
    Object.hasOwn(subflows, flowRef.flowId)
  ) {
    return subflows[flowRef.flowId];
  }
  const latestKey = `${flowRef.flowId}@latest`;
  if (!isForbiddenObjectKey(latestKey) && Object.hasOwn(subflows, latestKey)) {
    return subflows[latestKey];
  }
  return Object.values(subflows).find((doc) => doc.id === flowRef.flowId);
}
