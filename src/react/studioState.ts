import {
  type BulkGeneratorOptions,
  type CoverageReport,
  decodeFlowHashUrl,
  encodeFlowHashUrl,
} from "../contract";
import {
  type BranchRule,
  type ConditionNode,
  type ConditionPredicate,
  type DateOffsetMode,
  type DateOffsetUnit,
  type DecisionTableRow,
  type DecisionTableStateNode,
  type FactCatalog,
  type HitPolicy,
  type LogicDocument,
  type LogicGraph,
  type LogicStateNode,
  type LogicUiPosition,
  NOT_SET_SENTINEL,
  type StaticDiagnostic,
  type StepTransition,
  calendarDateToDayNumber,
  canonicalizeJson,
  computeLogicHash,
  createLogicDocument,
  extractFactManifest,
  extractSubflowFromSelection,
  isForbiddenObjectKey,
  isValidTimezone,
  parseToEpochMs,
  toCalendarDateString,
} from "../core";

import type { StudioLensView } from "./types";

export type { StudioLensView } from "./types";
export { decodeFlowHashUrl, encodeFlowHashUrl, isForbiddenObjectKey };

// ============================================================================
// History & Document Synchronization
// ============================================================================

export interface StudioHistoryState {
  past: readonly LogicDocument[];
  present: LogicDocument;
  future: readonly LogicDocument[];
  maxHistory: number;
}

export interface SyncDocumentOptions {
  /** Recompute `logic.variables` and `interface.inputs` from AST manifest. Default: true. */
  syncManifest?: boolean;
}

/**
 * Recursively clone JSON-like values while stripping forbidden prototype keys
 * (`__proto__`, `constructor`, `prototype`) and `undefined` object properties.
 */
export function stripForbiddenKeys<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenKeys(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (isForbiddenObjectKey(key) || val === undefined) continue;
    out[key] = stripForbiddenKeys(val);
  }
  return out as T;
}

function deepClone<T>(value: T): T {
  return stripForbiddenKeys(value);
}

/**
 * Normalize a `LogicDocument` via `createLogicDocument` while always recomputing
 * the authoritative `contract.logicHash` from `logic`.
 */
export function syncLogicDocument(
  doc: LogicDocument,
  opts?: SyncDocumentOptions,
): LogicDocument {
  const syncManifest = opts?.syncManifest ?? true;
  let nextLogic: LogicGraph = doc.logic;

  if (syncManifest) {
    const manifest = extractFactManifest(doc.logic);
    nextLogic = {
      ...doc.logic,
      variables: {
        db: manifest.dbFactIds,
        req: manifest.reqFactIds,
        ...(manifest.derivedFactIds.length > 0
          ? { derived: manifest.derivedFactIds }
          : {}),
      },
    };
  }

  const nextExitPorts: Record<
    string,
    { description?: string; outputKeys?: string[] }
  > = {};
  for (const [port, spec] of Object.entries(doc.interface.exitPorts)) {
    if (isForbiddenObjectKey(port)) continue;
    nextExitPorts[port] = {
      description: spec.description,
      outputKeys: spec.outputKeys ? [...spec.outputKeys] : undefined,
    };
  }
  for (const state of Object.values(nextLogic.states)) {
    if (
      state.kind === "terminal" &&
      !isForbiddenObjectKey(state.exitPort) &&
      !Object.hasOwn(nextExitPorts, state.exitPort)
    ) {
      nextExitPorts[state.exitPort] = {
        outputKeys: state.output ? Object.keys(state.output) : undefined,
      };
    }
  }

  const nextInputs = syncManifest
    ? [...nextLogic.variables.db, ...nextLogic.variables.req]
    : [...doc.interface.inputs];

  const normalized = createLogicDocument({
    id: doc.id,
    name: doc.name,
    description: doc.description,
    version: doc.version,
    factCatalogVersion: doc.factCatalogVersion,
    timezone: doc.timezone,
    interface: {
      inputs: nextInputs,
      exitPorts: nextExitPorts,
    },
    logic: nextLogic,
    ui: doc.ui,
    conformanceVectors: doc.contract.conformanceVectors,
  });

  const nextOutputDefs = doc.interface.outputDefs
    ? stripForbiddenKeys(doc.interface.outputDefs)
    : undefined;
  const nextMeta =
    doc.meta !== undefined ? stripForbiddenKeys(doc.meta) : undefined;

  return {
    ...normalized,
    ...(nextMeta !== undefined ? { meta: nextMeta } : {}),
    interface: {
      ...normalized.interface,
      ...(nextOutputDefs !== undefined ? { outputDefs: nextOutputDefs } : {}),
    },
  };
}

/** Create an undo/redo history container around a `LogicDocument`. */
export function createStudioHistory(
  initialDoc: LogicDocument,
  maxHistory = 50,
): StudioHistoryState {
  return {
    past: [],
    present: syncLogicDocument(initialDoc, { syncManifest: false }),
    future: [],
    maxHistory: Math.max(1, maxHistory),
  };
}

/** Check whether an undo step is available. */
export function canUndo(history: StudioHistoryState): boolean {
  return history.past.length > 0;
}

/** Check whether a redo step is available. */
export function canRedo(history: StudioHistoryState): boolean {
  return history.future.length > 0;
}

/**
 * Advance studio history with `nextDoc`, recomputing `contract.logicHash`.
 * When `recordHistory` is false (e.g. continuous drag updates), replaces `present`
 * without adding a new undo snapshot.
 */
export function pushStudioHistory(
  history: StudioHistoryState,
  nextDoc: LogicDocument,
  opts?: { recordHistory?: boolean },
): StudioHistoryState {
  const normalizedNext =
    nextDoc.contract.logicHash === computeLogicHash(nextDoc.logic)
      ? nextDoc
      : syncLogicDocument(nextDoc, { syncManifest: false });

  if (canonicalizeJson(history.present) === canonicalizeJson(normalizedNext)) {
    return history;
  }

  if (opts?.recordHistory === false) {
    return {
      ...history,
      present: normalizedNext,
    };
  }

  const nextPast = [...history.past, history.present];
  const trimmedPast =
    nextPast.length > history.maxHistory
      ? nextPast.slice(nextPast.length - history.maxHistory)
      : nextPast;

  return {
    ...history,
    past: trimmedPast,
    present: normalizedNext,
    future: [],
  };
}

/** Step backward in undo history. */
export function undoStudioHistory(
  history: StudioHistoryState,
): StudioHistoryState {
  if (history.past.length === 0) return history;
  const previous = history.past[history.past.length - 1];
  if (!previous) return history;
  return {
    ...history,
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future],
  };
}

/** Step forward in redo history. */
export function redoStudioHistory(
  history: StudioHistoryState,
): StudioHistoryState {
  if (history.future.length === 0) return history;
  const next = history.future[0];
  if (!next) return history;
  return {
    ...history,
    past: [...history.past, history.present],
    present: next,
    future: history.future.slice(1),
  };
}

export interface ControlledValueSyncResult {
  nextHistory: StudioHistoryState | null;
  nextPrevValue: LogicDocument;
  clearLastEmitted: boolean;
  consumedPendingIndex: number;
  resetAllPending: boolean;
  didSwitchFlowId: boolean;
}

/**
 * Reconcile an incoming `value` prop change in `<LogicStudio />` without
 * reverting local edits in uncontrolled mode or in-flight async controlled hosts.
 */
export function reconcileControlledValueSync(params: {
  incomingValue: LogicDocument;
  prevValue: LogicDocument;
  currentHistory: StudioHistoryState;
  lastEmittedDoc: LogicDocument | null;
  pendingEmittedCanonicals: readonly string[];
}): ControlledValueSyncResult {
  const {
    incomingValue,
    prevValue,
    currentHistory,
    lastEmittedDoc,
    pendingEmittedCanonicals,
  } = params;

  if (incomingValue === prevValue) {
    return {
      nextHistory: null,
      nextPrevValue: incomingValue,
      clearLastEmitted: false,
      consumedPendingIndex: -1,
      resetAllPending: false,
      didSwitchFlowId: false,
    };
  }

  const prevNormalized = syncLogicDocument(prevValue, { syncManifest: false });
  const incomingNormalized = syncLogicDocument(incomingValue, {
    syncManifest: false,
  });
  const incomingCanon = canonicalizeJson(incomingNormalized);

  if (incomingValue === lastEmittedDoc) {
    return {
      nextHistory: null,
      nextPrevValue: incomingValue,
      clearLastEmitted: true,
      consumedPendingIndex: pendingEmittedCanonicals.indexOf(incomingCanon),
      resetAllPending: false,
      didSwitchFlowId: false,
    };
  }

  // Host re-rendered with a semantically identical copy of the prior `value` prop
  // (e.g., inline initial value in uncontrolled mode or stale async re-render).
  if (incomingCanon === canonicalizeJson(prevNormalized)) {
    return {
      nextHistory: null,
      nextPrevValue: incomingValue,
      clearLastEmitted: false,
      consumedPendingIndex: -1,
      resetAllPending: false,
      didSwitchFlowId: false,
    };
  }

  const pendingIdx = pendingEmittedCanonicals.indexOf(incomingCanon);
  if (pendingIdx !== -1) {
    return {
      nextHistory: null,
      nextPrevValue: incomingValue,
      clearLastEmitted: false,
      consumedPendingIndex: pendingIdx,
      resetAllPending: false,
      didSwitchFlowId: false,
    };
  }

  if (incomingCanon === canonicalizeJson(currentHistory.present)) {
    return {
      nextHistory: null,
      nextPrevValue: incomingValue,
      clearLastEmitted: true,
      consumedPendingIndex: -1,
      resetAllPending: true,
      didSwitchFlowId: false,
    };
  }

  if (incomingValue.id !== currentHistory.present.id) {
    return {
      nextHistory: createStudioHistory(incomingValue),
      nextPrevValue: incomingValue,
      clearLastEmitted: true,
      consumedPendingIndex: -1,
      resetAllPending: true,
      didSwitchFlowId: true,
    };
  }

  return {
    nextHistory: {
      ...currentHistory,
      present: incomingNormalized,
    },
    nextPrevValue: incomingValue,
    clearLastEmitted: true,
    consumedPendingIndex: -1,
    resetAllPending: true,
    didSwitchFlowId: false,
  };
}

// ============================================================================
// ID Generation & Default State Nodes
// ============================================================================

/** Generate a deterministic unique identifier based on `base`. */
export function generateUniqueId(
  base: string,
  existing: Iterable<string>,
): string {
  const used = new Set(existing);
  const cleanBase = base.trim() || "item";
  if (!used.has(cleanBase)) return cleanBase;
  let counter = 2;
  while (used.has(`${cleanBase}_${counter}`)) {
    counter++;
  }
  return `${cleanBase}_${counter}`;
}

function findFallbackTerminalId(doc: LogicDocument): string {
  for (const [id, node] of Object.entries(doc.logic.states)) {
    if (node.kind === "terminal") return id;
  }
  const keys = Object.keys(doc.logic.states);
  return keys[0] ?? doc.logic.initialState;
}

/** Construct a valid default `LogicStateNode` for any node kind. */
export function createDefaultStateNode(
  kind: LogicStateNode["kind"],
  fallbackTarget = "done",
): LogicStateNode {
  switch (kind) {
    case "branch":
      return {
        kind: "branch",
        label: "Branch",
        rules: [],
        defaultTarget: fallbackTarget,
      };
    case "decisionTable":
      return {
        kind: "decisionTable",
        label: "Decision Table",
        hitPolicy: "FIRST",
        inputs: [],
        rows: [],
        defaultTarget: fallbackTarget,
      };
    case "compute":
      return {
        kind: "compute",
        label: "Compute",
        assignments: [],
        next: fallbackTarget,
      };
    case "step":
      return {
        kind: "step",
        label: "Step",
        screen: "step_screen",
        transitions: [],
      };
    case "subflow":
      return {
        kind: "subflow",
        label: "Subflow",
        flowRef: { flowId: "child_flow" },
        inputMap: {},
        outputRoutes: {},
        defaultTarget: fallbackTarget,
      };
    case "outcomeChain":
      return {
        kind: "outcomeChain",
        label: "Outcome Chain",
        outcomeKey: "outcome",
        outcomes: [{ id: "default", label: "Default", rank: 1 }],
        initialRules: [],
        defaultOutcomeId: "default",
        evaluationMode: "chained",
        transitions: [],
        next: fallbackTarget,
      };
    case "terminal":
      return {
        kind: "terminal",
        label: "Terminal",
        exitPort: "DONE",
        output: {},
      };
  }
}

// ============================================================================
// Graph / State Mutations
// ============================================================================

function rewriteTargetsInNode(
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
      const nextRoutes: Record<string, string> | undefined = state.outputRoutes
        ? Object.fromEntries(
            Object.entries(state.outputRoutes).map(([k, v]) => [k, mapper(v)]),
          )
        : undefined;
      return {
        ...state,
        outcomes: state.outcomes.map((o) =>
          o.target !== undefined ? { ...o, target: mapper(o.target) } : o,
        ),
        ...(nextRoutes ? { outputRoutes: nextRoutes } : {}),
        next: mapper(state.next),
      };
    }
    case "terminal":
      return state;
  }
}

/** Add a new state node to the graph and place it on the canvas. */
export function addState(
  doc: LogicDocument,
  opts: {
    id?: string;
    node?: LogicStateNode;
    kind?: LogicStateNode["kind"];
    position?: LogicUiPosition;
    setInitial?: boolean;
  },
): LogicDocument {
  const existingIds = Object.keys(doc.logic.states);
  const rawId = opts.id?.trim();
  if (rawId !== undefined && isForbiddenObjectKey(rawId)) {
    throw new Error(`Invalid state ID "${rawId}": reserved object key.`);
  }
  const desiredBase = rawId || opts.kind || opts.node?.kind || "state";
  const stateId =
    rawId && !Object.hasOwn(doc.logic.states, rawId)
      ? rawId
      : generateUniqueId(desiredBase, existingIds);
  if (isForbiddenObjectKey(stateId)) {
    throw new Error(`Invalid state ID "${stateId}": reserved object key.`);
  }

  const fallbackTarget = findFallbackTerminalId(doc);
  const node =
    opts.node ?? createDefaultStateNode(opts.kind ?? "branch", fallbackTarget);

  const index = existingIds.length;
  const position = opts.position ?? {
    x: 120 + (index % 4) * 260,
    y: 100 + Math.floor(index / 4) * 180,
  };

  return syncLogicDocument({
    ...doc,
    logic: {
      ...doc.logic,
      initialState: opts.setInitial ? stateId : doc.logic.initialState,
      states: {
        ...doc.logic.states,
        [stateId]: node,
      },
    },
    ui: {
      ...doc.ui,
      positions: {
        ...doc.ui.positions,
        [stateId]: position,
      },
    },
  });
}

/** Replace or transform a single state node in `doc.logic.states`. */
export function updateState(
  doc: LogicDocument,
  stateId: string,
  updater: LogicStateNode | ((prev: LogicStateNode) => LogicStateNode),
): LogicDocument {
  const existing = Object.hasOwn(doc.logic.states, stateId)
    ? doc.logic.states[stateId]
    : undefined;
  if (!existing) {
    throw new Error(`State "${stateId}" does not exist in flow "${doc.id}".`);
  }
  const nextNode = typeof updater === "function" ? updater(existing) : updater;

  return syncLogicDocument({
    ...doc,
    logic: {
      ...doc.logic,
      states: {
        ...doc.logic.states,
        [stateId]: nextNode,
      },
    },
  });
}

/** Remove a state from `doc.logic.states` and `doc.ui.positions`. */
export function removeState(
  doc: LogicDocument,
  stateId: string,
): LogicDocument {
  if (!Object.hasOwn(doc.logic.states, stateId)) {
    return doc;
  }
  const remainingKeys = Object.keys(doc.logic.states).filter(
    (k) => k !== stateId,
  );
  if (remainingKeys.length === 0) {
    throw new Error("Cannot remove the only remaining state in a flow.");
  }

  const nextStates: Record<string, LogicStateNode> = {};
  for (const key of remainingKeys) {
    const node = doc.logic.states[key];
    if (node) nextStates[key] = node;
  }

  const nextPositions: Record<string, LogicUiPosition> = {};
  for (const [key, pos] of Object.entries(doc.ui.positions)) {
    if (key !== stateId) nextPositions[key] = pos;
  }

  const nextInitial =
    doc.logic.initialState === stateId
      ? (remainingKeys[0] ?? doc.logic.initialState)
      : doc.logic.initialState;

  return syncLogicDocument({
    ...doc,
    logic: {
      ...doc.logic,
      initialState: nextInitial,
      states: nextStates,
    },
    ui: {
      ...doc.ui,
      positions: nextPositions,
    },
  });
}

/** Rename a state key and rewrite all incoming transitions to point to `newId`. */
export function renameState(
  doc: LogicDocument,
  oldId: string,
  rawNewId: string,
): LogicDocument {
  const newId = rawNewId.trim();
  if (!newId) {
    throw new Error("New state ID cannot be empty.");
  }
  if (isForbiddenObjectKey(newId)) {
    throw new Error(`Invalid state ID "${newId}": reserved object key.`);
  }
  if (oldId === newId) return doc;
  if (!Object.hasOwn(doc.logic.states, oldId)) {
    throw new Error(`State "${oldId}" does not exist.`);
  }
  if (Object.hasOwn(doc.logic.states, newId)) {
    throw new Error(`Target state ID "${newId}" already exists.`);
  }

  const nextStates: Record<string, LogicStateNode> = {};
  for (const [id, node] of Object.entries(doc.logic.states)) {
    const key = id === oldId ? newId : id;
    nextStates[key] = rewriteTargetsInNode(node, (t) =>
      t === oldId ? newId : t,
    );
  }

  const nextPositions: Record<string, LogicUiPosition> = {};
  for (const [id, pos] of Object.entries(doc.ui.positions)) {
    nextPositions[id === oldId ? newId : id] = pos;
  }

  return syncLogicDocument({
    ...doc,
    logic: {
      ...doc.logic,
      initialState:
        doc.logic.initialState === oldId ? newId : doc.logic.initialState,
      states: nextStates,
    },
    ui: {
      ...doc.ui,
      positions: nextPositions,
    },
  });
}

/** Set `doc.logic.initialState` to an existing state ID. */
export function setInitialState(
  doc: LogicDocument,
  stateId: string,
): LogicDocument {
  if (!Object.hasOwn(doc.logic.states, stateId)) {
    throw new Error(`State "${stateId}" does not exist.`);
  }
  if (doc.logic.initialState === stateId) return doc;
  return syncLogicDocument({
    ...doc,
    logic: {
      ...doc.logic,
      initialState: stateId,
    },
  });
}

/**
 * Update UI node coordinates ONLY without altering `doc.logic`.
 * Preserves the exact `contract.logicHash`.
 */
export function updateStatePositions(
  doc: LogicDocument,
  positions: Readonly<Record<string, LogicUiPosition>>,
  opts?: { replace?: boolean },
): LogicDocument {
  const nextPositions: Record<string, LogicUiPosition> = opts?.replace
    ? {}
    : { ...doc.ui.positions };

  for (const [id, pos] of Object.entries(positions)) {
    if (isForbiddenObjectKey(id)) continue;
    nextPositions[id] = { x: Math.round(pos.x), y: Math.round(pos.y) };
  }

  return syncLogicDocument(
    {
      ...doc,
      ui: {
        ...doc.ui,
        positions: nextPositions,
      },
    },
    { syncManifest: false },
  );
}

/** Update canvas viewport without mutating `doc.logic` or `contract.logicHash`. */
export function updateUiViewport(
  doc: LogicDocument,
  viewport: { x: number; y: number; zoom: number },
): LogicDocument {
  return syncLogicDocument(
    {
      ...doc,
      ui: {
        ...doc.ui,
        viewport,
      },
    },
    { syncManifest: false },
  );
}

/** Update top-level document metadata (`name`, `description`, `timezone`, etc.). */
export function updateDocumentMeta(
  doc: LogicDocument,
  patch: Partial<
    Pick<
      LogicDocument,
      "name" | "description" | "timezone" | "factCatalogVersion" | "version"
    >
  >,
): LogicDocument {
  return syncLogicDocument(
    {
      ...doc,
      ...patch,
    },
    { syncManifest: false },
  );
}

/** Wire an edge connection from `sourceId` to `targetId` in the underlying state node. */
export function connectStates(
  doc: LogicDocument,
  sourceId: string,
  targetId: string,
  opts?: { label?: string; event?: string; exitPort?: string },
): LogicDocument {
  if (!Object.hasOwn(doc.logic.states, targetId)) {
    throw new Error(`Target state "${targetId}" does not exist.`);
  }
  return updateState(doc, sourceId, (state) => {
    switch (state.kind) {
      case "compute":
        return { ...state, next: targetId };
      case "branch": {
        const ruleId = generateUniqueId(
          "rule",
          state.rules.map((r) => r.id),
        );
        return {
          ...state,
          rules: [
            ...state.rules,
            {
              id: ruleId,
              label: opts?.label ?? `To ${targetId}`,
              enabled: true,
              when: { op: "any" },
              target: targetId,
            },
          ],
        };
      }
      case "decisionTable":
        return { ...state, defaultTarget: targetId };
      case "step": {
        const trId = generateUniqueId(
          "tr",
          state.transitions.map((t) => t.id),
        );
        return {
          ...state,
          transitions: [
            ...state.transitions,
            {
              id: trId,
              event: opts?.event ?? "NEXT",
              label: opts?.label,
              target: targetId,
            },
          ],
        };
      }
      case "subflow": {
        const port =
          opts?.exitPort ??
          generateUniqueId("EXIT", Object.keys(state.outputRoutes));
        return {
          ...state,
          outputRoutes: {
            ...state.outputRoutes,
            [port]: targetId,
          },
        };
      }
      case "outcomeChain":
        return { ...state, next: targetId };
      case "terminal":
        return state;
    }
  });
}

// ============================================================================
// Decision Table Mutations
// ============================================================================

function updateDecisionTableState(
  doc: LogicDocument,
  stateId: string,
  updater: (table: DecisionTableStateNode) => DecisionTableStateNode,
): LogicDocument {
  return updateState(doc, stateId, (prev) => {
    if (prev.kind !== "decisionTable") {
      throw new Error(`State "${stateId}" is not a decisionTable.`);
    }
    return updater(prev);
  });
}

/** Update `hitPolicy` on a decision table node. */
export function updateDecisionTableHitPolicy(
  doc: LogicDocument,
  stateId: string,
  hitPolicy: HitPolicy,
): LogicDocument {
  return updateDecisionTableState(doc, stateId, (table) => ({
    ...table,
    hitPolicy,
  }));
}

/** Add an input column (`factId`) to a decision table node. */
export function addDecisionTableColumn(
  doc: LogicDocument,
  stateId: string,
  factId: string,
  index?: number,
): LogicDocument {
  const cleanFact = factId.trim();
  if (!cleanFact) {
    throw new Error("Column factId cannot be empty.");
  }
  if (isForbiddenObjectKey(cleanFact)) {
    throw new Error(
      `Invalid column factId "${cleanFact}": reserved object key.`,
    );
  }
  return updateDecisionTableState(doc, stateId, (table) => {
    if (table.inputs.includes(cleanFact)) return table;
    const nextInputs = [...table.inputs];
    if (index !== undefined && index >= 0 && index <= nextInputs.length) {
      nextInputs.splice(index, 0, cleanFact);
    } else {
      nextInputs.push(cleanFact);
    }
    return {
      ...table,
      inputs: nextInputs,
    };
  });
}

/** Remove an input column (`factId`) and its cell predicates from every row. */
export function removeDecisionTableColumn(
  doc: LogicDocument,
  stateId: string,
  factId: string,
): LogicDocument {
  return updateDecisionTableState(doc, stateId, (table) => {
    const nextInputs = table.inputs.filter((col) => col !== factId);
    const nextRows = table.rows.map((row) => {
      const nextCells: Record<string, ConditionPredicate> = {};
      for (const [k, v] of Object.entries(row.cells)) {
        if (k !== factId) nextCells[k] = v;
      }
      return { ...row, cells: nextCells };
    });
    return {
      ...table,
      inputs: nextInputs,
      rows: nextRows,
    };
  });
}

/** Reorder a column in `decisionTable.inputs`. */
export function reorderDecisionTableColumn(
  doc: LogicDocument,
  stateId: string,
  fromIndex: number,
  toIndex: number,
): LogicDocument {
  return updateDecisionTableState(doc, stateId, (table) => {
    if (
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= table.inputs.length ||
      toIndex >= table.inputs.length ||
      fromIndex === toIndex
    ) {
      return table;
    }
    const nextInputs = [...table.inputs];
    const [moved] = nextInputs.splice(fromIndex, 1);
    if (moved === undefined) return table;
    nextInputs.splice(toIndex, 0, moved);
    return {
      ...table,
      inputs: nextInputs,
    };
  });
}

/** Add a rule row to a decision table node. */
export function addDecisionTableRow(
  doc: LogicDocument,
  stateId: string,
  row?: Partial<DecisionTableRow>,
  index?: number,
): LogicDocument {
  if (row?.id && isForbiddenObjectKey(row.id.trim())) {
    throw new Error(`Invalid row ID "${row.id}": reserved object key.`);
  }
  if (row?.cells) {
    for (const k of Object.keys(row.cells)) {
      if (isForbiddenObjectKey(k) || isForbiddenObjectKey(k.trim())) {
        throw new Error(`Invalid cell key "${k}": reserved object key.`);
      }
    }
  }
  return updateDecisionTableState(doc, stateId, (table) => {
    const existingIds = table.rows.map((r) => r.id);
    const rowId =
      row?.id && !existingIds.includes(row.id)
        ? row.id
        : generateUniqueId(row?.id ?? "row", existingIds);

    const cells: Record<string, ConditionPredicate> = {};
    if (row?.cells) {
      for (const [k, v] of Object.entries(row.cells)) {
        if (isForbiddenObjectKey(k)) continue;
        cells[k] = deepClone(v);
      }
    }

    const newRow: DecisionTableRow = {
      id: rowId,
      label: row?.label,
      enabled: row?.enabled ?? true,
      priority: row?.priority,
      cells,
      target: row?.target ?? table.defaultTarget,
      output: row?.output ? deepClone(row.output) : undefined,
      effects: row?.effects ? deepClone(row.effects) : undefined,
    };

    const nextRows = [...table.rows];
    if (index !== undefined && index >= 0 && index <= nextRows.length) {
      nextRows.splice(index, 0, newRow);
    } else {
      nextRows.push(newRow);
    }

    return {
      ...table,
      rows: nextRows,
    };
  });
}

/** Update a decision table row by `rowId`. */
export function updateDecisionTableRow(
  doc: LogicDocument,
  stateId: string,
  rowId: string,
  updater:
    | Partial<DecisionTableRow>
    | ((prev: DecisionTableRow) => DecisionTableRow),
): LogicDocument {
  return updateDecisionTableState(doc, stateId, (table) => ({
    ...table,
    rows: table.rows.map((row) => {
      if (row.id !== rowId) return row;
      return typeof updater === "function"
        ? updater(row)
        : { ...row, ...updater };
    }),
  }));
}

/** Remove a decision table row by `rowId`. */
export function removeDecisionTableRow(
  doc: LogicDocument,
  stateId: string,
  rowId: string,
): LogicDocument {
  return updateDecisionTableState(doc, stateId, (table) => ({
    ...table,
    rows: table.rows.filter((row) => row.id !== rowId),
  }));
}

/** Move a decision table row from `fromIndex` to `toIndex`. */
export function moveDecisionTableRow(
  doc: LogicDocument,
  stateId: string,
  fromIndex: number,
  toIndex: number,
): LogicDocument {
  return updateDecisionTableState(doc, stateId, (table) => {
    if (
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= table.rows.length ||
      toIndex >= table.rows.length ||
      fromIndex === toIndex
    ) {
      return table;
    }
    const nextRows = [...table.rows];
    const [moved] = nextRows.splice(fromIndex, 1);
    if (!moved) return table;
    nextRows.splice(toIndex, 0, moved);
    return { ...table, rows: nextRows };
  });
}

/** Set or replace the `ConditionPredicate` of a single decision table cell. */
export function updateDecisionTableCell(
  doc: LogicDocument,
  stateId: string,
  rowId: string,
  colKey: string,
  predicate: ConditionPredicate,
): LogicDocument {
  if (
    !colKey.trim() ||
    isForbiddenObjectKey(colKey) ||
    isForbiddenObjectKey(colKey.trim())
  ) {
    throw new Error(`Invalid column key "${colKey}": reserved object key.`);
  }
  const cleanPredicate = deepClone(predicate);
  return updateDecisionTableRow(doc, stateId, rowId, (row) => {
    const normalizedPredicate: ConditionPredicate =
      cleanPredicate.op === "any"
        ? { op: "any", fact: cleanPredicate.fact ?? colKey }
        : { ...cleanPredicate, fact: cleanPredicate.fact ?? colKey };
    return {
      ...row,
      cells: {
        ...row.cells,
        [colKey]: normalizedPredicate,
      },
    };
  });
}

// ============================================================================
// Branch & Step Mutations
// ============================================================================

/** Add a rule to a `branch` state node. */
export function addBranchRule(
  doc: LogicDocument,
  stateId: string,
  rule?: Partial<BranchRule>,
  index?: number,
): LogicDocument {
  return updateState(doc, stateId, (prev) => {
    if (prev.kind !== "branch") {
      throw new Error(`State "${stateId}" is not a branch.`);
    }
    const ruleId = generateUniqueId(
      rule?.id ?? "rule",
      prev.rules.map((r) => r.id),
    );
    const nextRule: BranchRule = {
      id: ruleId,
      label: rule?.label,
      enabled: rule?.enabled ?? true,
      when: rule?.when ?? { op: "any" },
      target: rule?.target ?? prev.defaultTarget,
      output: rule?.output,
      effects: rule?.effects,
    };
    const nextRules = [...prev.rules];
    if (index !== undefined && index >= 0 && index <= nextRules.length) {
      nextRules.splice(index, 0, nextRule);
    } else {
      nextRules.push(nextRule);
    }
    return { ...prev, rules: nextRules };
  });
}

/** Update a rule inside a `branch` state node. */
export function updateBranchRule(
  doc: LogicDocument,
  stateId: string,
  ruleId: string,
  patch: Partial<BranchRule>,
): LogicDocument {
  return updateState(doc, stateId, (prev) => {
    if (prev.kind !== "branch") {
      throw new Error(`State "${stateId}" is not a branch.`);
    }
    return {
      ...prev,
      rules: prev.rules.map((r) => (r.id === ruleId ? { ...r, ...patch } : r)),
    };
  });
}

/** Remove a rule from a `branch` state node. */
export function removeBranchRule(
  doc: LogicDocument,
  stateId: string,
  ruleId: string,
): LogicDocument {
  return updateState(doc, stateId, (prev) => {
    if (prev.kind !== "branch") {
      throw new Error(`State "${stateId}" is not a branch.`);
    }
    return {
      ...prev,
      rules: prev.rules.filter((r) => r.id !== ruleId),
    };
  });
}

/** Add a transition to a `step` state node. */
export function addStepTransition(
  doc: LogicDocument,
  stateId: string,
  transition?: Partial<StepTransition>,
  index?: number,
): LogicDocument {
  return updateState(doc, stateId, (prev) => {
    if (prev.kind !== "step") {
      throw new Error(`State "${stateId}" is not a step.`);
    }
    const id = generateUniqueId(
      transition?.id ?? "tr",
      prev.transitions.map((t) => t.id),
    );
    const nextTr: StepTransition = {
      id,
      label: transition?.label,
      event: transition?.event ?? "SUBMIT",
      when: transition?.when,
      target: transition?.target ?? findFallbackTerminalId(doc),
      output: transition?.output,
      effects: transition?.effects,
    };
    const nextTransitions = [...prev.transitions];
    if (index !== undefined && index >= 0 && index <= nextTransitions.length) {
      nextTransitions.splice(index, 0, nextTr);
    } else {
      nextTransitions.push(nextTr);
    }
    return { ...prev, transitions: nextTransitions };
  });
}

/** Update a transition inside a `step` state node. */
export function updateStepTransition(
  doc: LogicDocument,
  stateId: string,
  transitionId: string,
  patch: Partial<StepTransition>,
): LogicDocument {
  return updateState(doc, stateId, (prev) => {
    if (prev.kind !== "step") {
      throw new Error(`State "${stateId}" is not a step.`);
    }
    return {
      ...prev,
      transitions: prev.transitions.map((t) =>
        t.id === transitionId ? { ...t, ...patch } : t,
      ),
    };
  });
}

/** Remove a transition from a `step` state node. */
export function removeStepTransition(
  doc: LogicDocument,
  stateId: string,
  transitionId: string,
): LogicDocument {
  return updateState(doc, stateId, (prev) => {
    if (prev.kind !== "step") {
      throw new Error(`State "${stateId}" is not a step.`);
    }
    return {
      ...prev,
      transitions: prev.transitions.filter((t) => t.id !== transitionId),
    };
  });
}

// ============================================================================
// 1-Click Gap Auto-Fill & Subflow Extraction
// ============================================================================

/**
 * Apply a `StaticDiagnostic.gapSuggestion` in 1 click by inserting a rule row
 * into the target `decisionTable` state and recomputing `contract.logicHash`.
 */
export function applyGapSuggestion(
  doc: LogicDocument,
  diagnostic: StaticDiagnostic,
  opts?: {
    target?: string;
    label?: string;
    rowId?: string;
    output?: Record<string, unknown>;
  },
): LogicDocument {
  if (!diagnostic.stateId || !diagnostic.gapSuggestion) {
    throw new Error(
      "Diagnostic does not carry both stateId and gapSuggestion.",
    );
  }
  const state = Object.hasOwn(doc.logic.states, diagnostic.stateId)
    ? doc.logic.states[diagnostic.stateId]
    : undefined;
  if (!state || state.kind !== "decisionTable") {
    throw new Error(
      `Gap suggestion target state "${diagnostic.stateId}" is not a decisionTable.`,
    );
  }

  const needsTarget =
    state.rows.length === 0 || state.rows.some((r) => r.target !== undefined);
  const resolvedTarget =
    opts?.target ??
    state.defaultTarget ??
    (needsTarget ? findFallbackTerminalId(doc) : undefined);

  const rowOutput =
    opts?.output ??
    (state.defaultOutput
      ? deepClone(state.defaultOutput)
      : { gapFilled: true });

  const rawCells = deepClone(diagnostic.gapSuggestion);
  const orderedCells: Record<string, ConditionPredicate> = {};
  for (const colKey of state.inputs) {
    if (isForbiddenObjectKey(colKey)) continue;
    if (Object.hasOwn(rawCells, colKey)) {
      const pred = rawCells[colKey];
      if (pred) orderedCells[colKey] = pred;
    }
  }
  for (const [colKey, pred] of Object.entries(rawCells)) {
    if (isForbiddenObjectKey(colKey)) continue;
    if (!Object.hasOwn(orderedCells, colKey) && pred) {
      orderedCells[colKey] = pred;
    }
  }

  return addDecisionTableRow(doc, diagnostic.stateId, {
    id:
      opts?.rowId ??
      generateUniqueId(
        "gap_rule",
        state.rows.map((r) => r.id),
      ),
    label: opts?.label ?? "Auto-filled gap rule",
    enabled: true,
    priority: state.hitPolicy === "PRIORITY" ? 0 : undefined,
    cells: orderedCells,
    target: resolvedTarget,
    output: rowOutput,
  });
}

/**
 * Infer a valid entry state from a multi-node canvas selection:
 * prefers `doc.logic.initialState` if selected, then any selected state with
 * incoming edges from unselected states, falling back to `stateIds[0]`.
 */
export function inferEntryStateId(
  doc: LogicDocument,
  stateIds: readonly string[],
): string {
  const first = stateIds[0];
  if (!first) {
    throw new Error("Cannot infer entryStateId from an empty selection.");
  }
  const selected = new Set(stateIds);
  if (selected.has(doc.logic.initialState)) {
    return doc.logic.initialState;
  }
  const edges = extractGraphEdges(doc);
  for (const edge of edges) {
    if (!selected.has(edge.source) && selected.has(edge.target)) {
      return edge.target;
    }
  }
  return first;
}

/**
 * Extract selected canvas states into a standalone child subflow via
 * `extractSubflowFromSelection`, replacing the selection in the parent.
 */
export function extractSubflowSelection(
  doc: LogicDocument,
  opts: {
    stateIds: readonly string[];
    subflowId: string;
    subflowName: string;
    entryStateId?: string;
  },
): { updatedParent: LogicDocument; extractedChild: LogicDocument } {
  const uniqueIds = [...new Set(opts.stateIds)];
  if (uniqueIds.length === 0) {
    throw new Error("Cannot extract subflow from an empty selection.");
  }
  const cleanSubflowId = opts.subflowId.trim();
  if (!cleanSubflowId || isForbiddenObjectKey(cleanSubflowId)) {
    throw new Error(
      `Invalid subflowId "${opts.subflowId}": must be a non-empty, safe identifier.`,
    );
  }
  for (const id of uniqueIds) {
    if (!Object.hasOwn(doc.logic.states, id)) {
      throw new Error(`State "${id}" does not exist in flow "${doc.id}".`);
    }
  }

  const entryStateId = opts.entryStateId ?? inferEntryStateId(doc, uniqueIds);
  if (!uniqueIds.includes(entryStateId)) {
    throw new Error(
      `entryStateId "${entryStateId}" must be included in stateIds.`,
    );
  }

  const selectedSet = new Set(uniqueIds);
  const adj = new Map<string, string[]>();
  for (const id of selectedSet) adj.set(id, []);
  for (const edge of extractGraphEdges(doc)) {
    if (selectedSet.has(edge.source) && selectedSet.has(edge.target)) {
      adj.get(edge.source)?.push(edge.target);
    }
  }

  const reachable = new Set<string>([entryStateId]);
  const queue: string[] = [entryStateId];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) break;
    for (const next of adj.get(cur) ?? []) {
      if (!reachable.has(next)) {
        reachable.add(next);
        queue.push(next);
      }
    }
  }

  const disconnected = uniqueIds.filter((id) => !reachable.has(id));
  if (disconnected.length > 0) {
    throw new Error(
      `Cannot extract subflow: selected state(s) [${disconnected.join(", ")}] are disconnected and not reachable from entry state "${entryStateId}" within the selection.`,
    );
  }

  return extractSubflowFromSelection({
    parent: doc,
    stateIds: uniqueIds,
    subflowId: cleanSubflowId,
    subflowName: opts.subflowName,
    entryStateId,
  });
}

// ============================================================================
// Date Offset Presets
// ============================================================================

export type DateOffsetPresetId =
  | "countdown_5_3"
  | "same_day"
  | "after_slot_3_5"
  | "elapsed_7_plus";

export interface DateOffsetPresetSpec {
  id: DateOffsetPresetId;
  label: string;
  shortLabel: string;
  description: string;
  min: number | null;
  max: number | null;
  unit: DateOffsetUnit;
  mode: DateOffsetMode;
}

export const DATE_OFFSET_PRESETS: readonly DateOffsetPresetSpec[] = [
  {
    id: "countdown_5_3",
    label: "Countdown (-5..-3d)",
    shortLabel: "-5..-3d",
    description: "3 to 5 calendar days before anchor date",
    min: -5,
    max: -3,
    unit: "calendarDays",
    mode: "window",
  },
  {
    id: "same_day",
    label: "Same Day (0d)",
    shortLabel: "0d",
    description: "Same calendar day as anchor date",
    min: 0,
    max: 0,
    unit: "calendarDays",
    mode: "window",
  },
  {
    id: "after_slot_3_5",
    label: "After Slot (+3..+5d)",
    shortLabel: "+3..+5d",
    description: "3 to 5 calendar days after anchor date",
    min: 3,
    max: 5,
    unit: "calendarDays",
    mode: "window",
  },
  {
    id: "elapsed_7_plus",
    label: "Elapsed (>= 7d)",
    shortLabel: ">=7d",
    description: "7 or more calendar days elapsed after anchor date",
    min: 7,
    max: null,
    unit: "calendarDays",
    mode: "elapsed",
  },
];

/** Build a `relativeOffset` predicate from a named date window preset. */
export function buildDateOffsetPreset(
  presetId: DateOffsetPresetId,
  fact: string,
  timezone?: string,
): Extract<ConditionPredicate, { op: "relativeOffset" }> {
  const preset = DATE_OFFSET_PRESETS.find((item) => item.id === presetId);
  if (!preset) {
    throw new Error(`Unknown date offset preset "${presetId}".`);
  }
  return {
    op: "relativeOffset",
    fact,
    min: preset.min,
    max: preset.max,
    unit: preset.unit,
    mode: preset.mode,
    ...(timezone ? { timezone } : {}),
  };
}

/** Identify which built-in preset matches a `relativeOffset` predicate. */
export function detectDateOffsetPreset(
  pred: Extract<ConditionPredicate, { op: "relativeOffset" }>,
): DateOffsetPresetId | "custom" {
  for (const preset of DATE_OFFSET_PRESETS) {
    const mode = pred.mode ?? "window";
    if (
      pred.min === preset.min &&
      pred.max === preset.max &&
      pred.unit === preset.unit &&
      mode === preset.mode
    ) {
      return preset.id;
    }
  }
  return "custom";
}

// ============================================================================
// URL Codec Wrappers
// ============================================================================

/** Encode a `LogicDocument` into a shareable `#pako:` hash URL. */
export function encodeStudioHashUrl(
  baseUrl: string,
  doc: LogicDocument,
): string {
  let compact = "";
  for (let i = 0; i < baseUrl.length; i++) {
    const code = baseUrl.charCodeAt(i);
    if (code > 32 && code !== 127) {
      compact += baseUrl[i];
    }
  }
  const lower = compact.toLowerCase();
  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("data:") ||
    lower.startsWith("vbscript:")
  ) {
    throw new Error("Unsafe baseUrl protocol is not allowed.");
  }
  return encodeFlowHashUrl(baseUrl, doc);
}

/** Decode and schema-validate a `LogicDocument` from a `#pako:` hash URL or fragment. */
export function decodeStudioHashUrl(urlOrHash: string): LogicDocument {
  return stripForbiddenKeys(decodeFlowHashUrl(urlOrHash));
}

// ============================================================================
// Graph Topology, Fallback Auto-Layout, Formatting & Coverage Helpers
// ============================================================================

export interface GraphEdgeDescriptor {
  id: string;
  source: string;
  target: string;
  label: string;
  isDefault?: boolean;
  kind: LogicStateNode["kind"];
}

/** Extract all directed graph edges from a `LogicDocument` for canvas rendering & layout. */
export function extractGraphEdges(doc: LogicDocument): GraphEdgeDescriptor[] {
  const edges: GraphEdgeDescriptor[] = [];

  for (const [sourceId, state] of Object.entries(doc.logic.states)) {
    switch (state.kind) {
      case "branch": {
        for (const rule of state.rules) {
          edges.push({
            id: `${sourceId}__rule_${rule.id}__${rule.target}`,
            source: sourceId,
            target: rule.target,
            label:
              (rule.label ?? rule.id) +
              (rule.enabled === false ? " [off]" : ""),
            kind: "branch",
          });
        }
        edges.push({
          id: `${sourceId}__default__${state.defaultTarget}`,
          source: sourceId,
          target: state.defaultTarget,
          label: "default",
          isDefault: true,
          kind: "branch",
        });
        break;
      }
      case "decisionTable": {
        const grouped = new Map<string, string[]>();
        for (const row of state.rows) {
          if (!row.target) continue;
          const list = grouped.get(row.target) ?? [];
          list.push(row.id);
          grouped.set(row.target, list);
        }
        for (const [target, rowIds] of grouped.entries()) {
          const summary =
            rowIds.length <= 2
              ? rowIds.join(", ")
              : `${rowIds.slice(0, 2).join(", ")} +${rowIds.length - 2}`;
          edges.push({
            id: `${sourceId}__dt__${target}`,
            source: sourceId,
            target,
            label: summary,
            kind: "decisionTable",
          });
        }
        if (state.defaultTarget) {
          edges.push({
            id: `${sourceId}__default__${state.defaultTarget}`,
            source: sourceId,
            target: state.defaultTarget,
            label: "default",
            isDefault: true,
            kind: "decisionTable",
          });
        }
        break;
      }
      case "compute":
        edges.push({
          id: `${sourceId}__next__${state.next}`,
          source: sourceId,
          target: state.next,
          label: "next",
          kind: "compute",
        });
        break;
      case "step":
        for (const tr of state.transitions) {
          edges.push({
            id: `${sourceId}__tr_${tr.id}__${tr.target}`,
            source: sourceId,
            target: tr.target,
            label: tr.label ? `${tr.event} (${tr.label})` : tr.event,
            kind: "step",
          });
        }
        break;
      case "subflow":
        for (const [port, target] of Object.entries(state.outputRoutes)) {
          edges.push({
            id: `${sourceId}__port_${port}__${target}`,
            source: sourceId,
            target,
            label: port,
            kind: "subflow",
          });
        }
        if (state.defaultTarget) {
          edges.push({
            id: `${sourceId}__default__${state.defaultTarget}`,
            source: sourceId,
            target: state.defaultTarget,
            label: "default",
            isDefault: true,
            kind: "subflow",
          });
        }
        break;
      case "outcomeChain": {
        const routedOutcomeIds = new Set<string>();
        for (const [outcomeId, target] of Object.entries(
          state.outputRoutes ?? {},
        )) {
          if (isForbiddenObjectKey(outcomeId) || !target) continue;
          routedOutcomeIds.add(outcomeId);
          edges.push({
            id: `${sourceId}__route_${outcomeId}__${target}`,
            source: sourceId,
            target,
            label: outcomeId,
            kind: "outcomeChain",
          });
        }
        for (const outcomeDef of state.outcomes) {
          if (!outcomeDef.target || routedOutcomeIds.has(outcomeDef.id)) {
            continue;
          }
          edges.push({
            id: `${sourceId}__outcome_${outcomeDef.id}__${outcomeDef.target}`,
            source: sourceId,
            target: outcomeDef.target,
            label: outcomeDef.label ?? outcomeDef.id,
            kind: "outcomeChain",
          });
        }
        if (state.next) {
          edges.push({
            id: `${sourceId}__next__${state.next}`,
            source: sourceId,
            target: state.next,
            label: "next",
            isDefault: true,
            kind: "outcomeChain",
          });
        }
        break;
      }
      case "terminal":
        break;
    }
  }

  return edges;
}

/**
 * Deterministic BFS layered horizontal layout used as an SSR/headless-safe
 * layout engine and fallback when browser ELK execution is unavailable.
 */
export function computeFallbackLayeredLayout(
  doc: LogicDocument,
): Record<string, LogicUiPosition> {
  const stateIds = Object.keys(doc.logic.states);
  const edges = extractGraphEdges(doc);
  const adj = new Map<string, string[]>();
  for (const id of stateIds) adj.set(id, []);
  for (const edge of edges) {
    if (Object.hasOwn(doc.logic.states, edge.target)) {
      adj.get(edge.source)?.push(edge.target);
    }
  }

  const depth = new Map<string, number>();
  const queue: string[] = [];
  if (
    doc.logic.initialState &&
    Object.hasOwn(doc.logic.states, doc.logic.initialState)
  ) {
    depth.set(doc.logic.initialState, 0);
    queue.push(doc.logic.initialState);
  }

  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) break;
    const curDepth = depth.get(cur) ?? 0;
    for (const nxt of adj.get(cur) ?? []) {
      if (!depth.has(nxt)) {
        depth.set(nxt, curDepth + 1);
        queue.push(nxt);
      }
    }
  }

  let maxLayer = 0;
  for (const d of depth.values()) {
    if (d > maxLayer) maxLayer = d;
  }
  for (const id of stateIds) {
    if (!depth.has(id)) {
      maxLayer++;
      depth.set(id, maxLayer);
    }
  }

  const byLayer = new Map<number, string[]>();
  for (const id of stateIds) {
    const layer = depth.get(id) ?? 0;
    const list = byLayer.get(layer) ?? [];
    list.push(id);
    byLayer.set(layer, list);
  }

  const positions: Record<string, LogicUiPosition> = {};
  for (const [layer, ids] of byLayer.entries()) {
    ids.forEach((id, rowIdx) => {
      positions[id] = {
        x: 80 + layer * 410,
        y: 80 + rowIdx * 180,
      };
    });
  }
  return positions;
}

function formatScalar(value: unknown): string {
  if (value === NOT_SET_SENTINEL) return "Not Set";
  if (value === null) return "null";
  if (typeof value === "string") return `"${value}"`;
  return String(value);
}

/** Format a `ConditionNode` into a concise, human-readable pill summary. */
export function formatPredicateSummary(
  node: ConditionNode,
  catalog?: FactCatalog,
): string {
  if (node.op === "all") {
    return node.conditions.length === 0
      ? "ALL (empty)"
      : `ALL(${node.conditions.map((c) => formatPredicateSummary(c, catalog)).join(" AND ")})`;
  }
  if (node.op === "anyGroup") {
    return node.conditions.length === 0
      ? "ANY (empty)"
      : `ANY(${node.conditions.map((c) => formatPredicateSummary(c, catalog)).join(" OR ")})`;
  }
  if (node.op === "not") {
    return `NOT(${formatPredicateSummary(node.condition, catalog)})`;
  }

  const factLabel = (id: string | undefined): string =>
    id ? (catalog?.facts[id]?.label ?? id) : "*";

  switch (node.op) {
    case "any":
      return "* (any)";
    case "isSet":
      return "is set";
    case "isNotSet":
      return "not set";
    case "truthy":
      return "is truthy";
    case "falsy":
      return "is falsy";
    case "isValid":
      return "has a valid value";
    case "isEmpty":
      return "is empty";
    case "isNotEmpty":
      return "not empty";
    case "eq":
      return `= ${formatScalar(node.value)}`;
    case "neq":
      return `!= ${formatScalar(node.value)}`;
    case "in":
      return `in [${node.value.map(formatScalar).join(", ")}]`;
    case "notIn":
      return `not in [${node.value.map(formatScalar).join(", ")}]`;
    case "gt":
      return `> ${node.value}`;
    case "gte":
      return `>= ${node.value}`;
    case "lt":
      return `< ${node.value}`;
    case "lte":
      return `<= ${node.value}`;
    case "between": {
      const left = node.minInclusive === false ? "(" : "[";
      const right = node.maxInclusive === false ? ")" : "]";
      return `${left}${node.min}..${node.max}${right}`;
    }
    case "contains":
      return `contains "${node.value}"`;
    case "notContains":
      return `!contains "${node.value}"`;
    case "startsWith":
      return `starts "${node.value}"`;
    case "endsWith":
      return `ends "${node.value}"`;
    case "regex":
      return `matches /${node.value}/${node.ignoreCase ? "i" : ""}`;
    case "containsAny":
      return `has any [${node.value.map(formatScalar).join(", ")}]`;
    case "containsAll":
      return `has all [${node.value.map(formatScalar).join(", ")}]`;
    case "relativeOffset": {
      const minPart = node.min === null ? "-∞" : String(node.min);
      const maxPart = node.max === null ? "+∞" : String(node.max);
      const range =
        node.min !== null && node.max === null
          ? `>= ${node.min}`
          : node.min === node.max && node.min !== null
            ? `${node.min}`
            : `${minPart}..${maxPart}`;
      const unitShort =
        node.unit === "calendarDays"
          ? "calDays"
          : node.unit === "hours"
            ? "hrs"
            : "days";
      return `${range} ${unitShort}${node.mode === "elapsed" ? " (elapsed)" : ""}`;
    }
    case "onCalendarDate":
      return `on ${node.date}${node.fact ? ` (${factLabel(node.fact)})` : ""}`;
    case "beforeDate":
      return `< ${node.date}`;
    case "afterDate":
      return `> ${node.date}`;
    case "dateBetween":
      return `${node.minDate}..${node.maxDate}`;
  }
}

/** Resolve coverage hit, near-miss, and dead status for a decision table row. */
export function lookupRowCoverage(
  coverage: CoverageReport | null | undefined,
  stateId: string,
  rowId: string,
): { hits: number; nearMisses: number; isDead: boolean } {
  if (!coverage) {
    return { hits: 0, nearMisses: 0, isDead: false };
  }
  const scopedKey = `${stateId}:${rowId}`;
  const key = Object.hasOwn(coverage.rowHits, scopedKey) ? scopedKey : rowId;
  const hits = coverage.rowHits[key] ?? 0;
  const nearMisses = coverage.rowNearMisses[key] ?? 0;
  const isDead = coverage.deadRows.includes(key);
  return { hits, nearMisses, isDead };
}

export type BulkStrategyOption = NonNullable<BulkGeneratorOptions["strategy"]>;

// ============================================================================
// Clock, Deadline Countdown, Grammar & URL Deep-Link State Helpers
// ============================================================================

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const DATE_LIKE_STRING_RE = /^\d{4}-\d{2}-\d{2}(?:$|[Tt ])/;

function resolveSafeTimezone(timezone?: string): string {
  return timezone && isValidTimezone(timezone) ? timezone : "UTC";
}

function isDateLikeValue(value: unknown): value is string | Date {
  if (value instanceof Date) {
    return !Number.isNaN(value.getTime());
  }
  return typeof value === "string" && DATE_LIKE_STRING_RE.test(value.trim());
}

export interface DeadlineCountdownInfo {
  formattedDate: string;
  relativeLabel: string;
  daysRemaining: number | null;
  isOverdue: boolean;
  isDueToday: boolean;
  isSimulatedClock: boolean;
  simulatedClockLabel: string | null;
}

/** Return real wall-clock Today (`nowIso`) paired with a validated IANA timezone. */
export function getRealTodayClock(timezone?: string): {
  nowIso: string;
  timezone: string;
} {
  return {
    nowIso: new Date().toISOString(),
    timezone: resolveSafeTimezone(timezone),
  };
}

/** Format an ISO/SQL date or `Date` into deterministic `"D Mon"` (e.g. `"25 Nov"`, `"8 Dec"`). */
export function formatShortCalendarDate(
  isoOrDate: unknown,
  timezone?: string,
): string | null {
  if (!isDateLikeValue(isoOrDate)) return null;
  const tz = resolveSafeTimezone(timezone);
  const epochMs = parseToEpochMs(isoOrDate, tz);
  if (epochMs === null) return null;
  const cal = toCalendarDateString(epochMs, tz);
  if (!cal || cal.length < 10) return null;
  const month = Number(cal.slice(5, 7));
  const day = Number(cal.slice(8, 10));
  const monthLabel = SHORT_MONTHS[month - 1];
  if (!monthLabel || !Number.isInteger(day) || day < 1 || day > 31) {
    return null;
  }
  return `${day} ${monthLabel}`;
}

/**
 * Return `true` when `clockIso` falls on a different calendar date (in `timezone`)
 * than real Today (`realNowIso ?? new Date().toISOString()`).
 */
export function isClockSimulated(
  clockIso: string,
  timezone?: string,
  realNowIso?: string,
): boolean {
  const tz = resolveSafeTimezone(timezone);
  const clockMs = parseToEpochMs(clockIso, tz);
  const realMs = parseToEpochMs(realNowIso ?? new Date().toISOString(), tz);
  if (clockMs === null || realMs === null) return false;
  return toCalendarDateString(clockMs, tz) !== toCalendarDateString(realMs, tz);
}

/**
 * Format a deadline value against `clock`, returning both calendar date (`"8 Dec"`)
 * and relative countdown (`"Due today"`, `"in 7d"`, `"3d overdue"`), explicitly
 * qualified with `" (from simulated 25 Nov)"` / `" (at simulated 25 Nov)"` whenever
 * `clock` differs from real Today.
 */
export function formatDeadlineCountdown(
  deadlineValue: unknown,
  clock: { nowIso: string; timezone?: string },
  realNowIso?: string,
): DeadlineCountdownInfo | null {
  if (!isDateLikeValue(deadlineValue)) return null;
  const tz = resolveSafeTimezone(clock.timezone);
  const deadlineMs = parseToEpochMs(deadlineValue, tz);
  if (deadlineMs === null) return null;
  const formattedDate = formatShortCalendarDate(deadlineValue, tz);
  if (!formattedDate) return null;

  const simulated = isClockSimulated(clock.nowIso, tz, realNowIso);
  const simClockLabel = simulated
    ? formatShortCalendarDate(clock.nowIso, tz)
    : null;

  const clockMs = parseToEpochMs(clock.nowIso, tz);
  const deadlineDay = calendarDateToDayNumber(
    toCalendarDateString(deadlineMs, tz),
  );
  const clockDay =
    clockMs !== null
      ? calendarDateToDayNumber(toCalendarDateString(clockMs, tz))
      : null;

  if (deadlineDay === null || clockDay === null) {
    return {
      formattedDate,
      relativeLabel: formattedDate,
      daysRemaining: null,
      isOverdue: false,
      isDueToday: false,
      isSimulatedClock: simulated,
      simulatedClockLabel: simClockLabel,
    };
  }

  const daysRemaining = deadlineDay - clockDay;
  const isOverdue = daysRemaining < 0;
  const isDueToday = daysRemaining === 0;

  let relativeLabel: string;
  if (isDueToday) {
    relativeLabel =
      simulated && simClockLabel
        ? `Due today (at simulated ${simClockLabel})`
        : "Due today";
  } else if (daysRemaining > 0) {
    relativeLabel =
      simulated && simClockLabel
        ? `in ${daysRemaining}d (from simulated ${simClockLabel})`
        : `in ${daysRemaining}d`;
  } else {
    const overdueDays = Math.abs(daysRemaining);
    relativeLabel =
      simulated && simClockLabel
        ? `${overdueDays}d overdue (at simulated ${simClockLabel})`
        : `${overdueDays}d overdue`;
  }

  return {
    formattedDate,
    relativeLabel,
    daysRemaining,
    isOverdue,
    isDueToday,
    isSimulatedClock: simulated,
    simulatedClockLabel: simClockLabel,
  };
}

/** Format `${count} ${singular|plural}` with proper singular/plural agreement (e.g. `"1 reference"`, `"2 references"`). */
export function pluralize(
  count: number,
  singular: string,
  plural?: string,
): string {
  const noun = count === 1 ? singular : (plural ?? `${singular}s`);
  return `${count} ${noun}`;
}

export type StudioPrimaryTab =
  | "overview"
  | "rules"
  | "graph"
  | "test"
  | "diagnostics";

export interface StudioUrlDeepLinkState {
  flowId?: string;
  tab?: StudioPrimaryTab;
  view?: StudioLensView;
  scenario?: string;
  step?: string;
  rule?: string;
  q?: string;
  now?: string;
  edit?: boolean;
  advanced?: boolean;
}

const STUDIO_TAB_SESSION_STORAGE_KEY = "logic-flow-studio.tab-session-state";
const EXTRA_STUDIO_URL_KEYS = ["step", "rule", "q"] as const;
const STUDIO_NAVIGATION_PARAMS = [
  "flow",
  "flowId",
  "tab",
  "view",
  "scenario",
  "now",
  "edit",
  "advanced",
  ...EXTRA_STUDIO_URL_KEYS,
];
const VALID_STUDIO_TABS = new Set<StudioPrimaryTab>([
  "overview",
  "rules",
  "graph",
  "test",
  "diagnostics",
]);
const VALID_STUDIO_LENS_VIEWS = new Set<StudioLensView>([
  "explain",
  "policy",
  "logic",
  "trust",
]);

function parseSafeParam(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || isForbiddenObjectKey(trimmed)) return undefined;
  return trimmed;
}

function parseTabParam(
  raw: string | null | undefined,
): StudioPrimaryTab | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim() as StudioPrimaryTab;
  return VALID_STUDIO_TABS.has(trimmed) ? trimmed : undefined;
}

function parseLensViewParam(
  raw: string | null | undefined,
): StudioLensView | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim() as StudioLensView;
  return VALID_STUDIO_LENS_VIEWS.has(trimmed) ? trimmed : undefined;
}

function parseNowParam(raw: string | null | undefined): string | undefined {
  const safe = parseSafeParam(raw);
  if (safe === undefined) return undefined;
  return parseToEpochMs(safe, "UTC") !== null ? safe : undefined;
}

function parseBoolParam(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "1" || lower === "true") return true;
  if (lower === "0" || lower === "false") return false;
  return undefined;
}

function applyParamsToState(
  params: URLSearchParams,
  target: StudioUrlDeepLinkState,
): void {
  const flowParam = parseSafeParam(params.get("flowId") ?? params.get("flow"));
  if (flowParam !== undefined) target.flowId = flowParam;

  const tabParam = parseTabParam(params.get("tab"));
  if (tabParam !== undefined) target.tab = tabParam;

  const viewParam = parseLensViewParam(params.get("view"));
  if (viewParam !== undefined) target.view = viewParam;

  const scenarioParam = parseSafeParam(params.get("scenario"));
  if (scenarioParam !== undefined) target.scenario = scenarioParam;
  for (const key of EXTRA_STUDIO_URL_KEYS) {
    const value = parseSafeParam(params.get(key));
    if (value !== undefined) target[key] = value;
  }

  const nowParam = parseNowParam(params.get("now"));
  if (nowParam !== undefined) target.now = nowParam;

  const editParam = parseBoolParam(params.get("edit"));
  if (editParam !== undefined) target.edit = editParam;

  const advParam = parseBoolParam(params.get("advanced"));
  if (advParam !== undefined) target.advanced = advParam;
}

/**
 * Read active Studio navigation state (`flowId`, `tab`, `view`, `scenario`, `now`,
 * `edit`, `advanced`) safely in SSR/DOM environments.
 * Uses URL query/hash params as primary truth and per-tab `sessionStorage` ONLY
 * as a same-tab fallback when query parameters are absent (never `localStorage`).
 */
export function readStudioUrlState(): StudioUrlDeepLinkState {
  if (typeof window === "undefined") {
    return {};
  }

  const state: StudioUrlDeepLinkState = {};
  const hasSearchQuery = Boolean(
    window.location.search && window.location.search !== "?",
  );

  if (!hasSearchQuery) {
    try {
      const rawStored = window.sessionStorage?.getItem(
        STUDIO_TAB_SESSION_STORAGE_KEY,
      );
      if (rawStored) {
        const parsed = JSON.parse(rawStored) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const storedFlow = parseSafeParam(
            typeof parsed.flowId === "string" ? parsed.flowId : undefined,
          );
          if (storedFlow !== undefined) state.flowId = storedFlow;

          const storedTab = parseTabParam(
            typeof parsed.tab === "string" ? parsed.tab : undefined,
          );
          if (storedTab !== undefined) state.tab = storedTab;

          const storedView = parseLensViewParam(
            typeof parsed.view === "string" ? parsed.view : undefined,
          );
          if (storedView !== undefined) state.view = storedView;

          const storedScenario = parseSafeParam(
            typeof parsed.scenario === "string" ? parsed.scenario : undefined,
          );
          if (storedScenario !== undefined) state.scenario = storedScenario;
          for (const key of EXTRA_STUDIO_URL_KEYS) {
            const stored = parsed[key];
            const value = parseSafeParam(
              typeof stored === "string" ? stored : undefined,
            );
            if (value !== undefined) state[key] = value;
          }

          const storedNow = parseNowParam(
            typeof parsed.now === "string" ? parsed.now : undefined,
          );
          if (storedNow !== undefined) state.now = storedNow;

          const storedEdit = parseBoolParam(parsed.edit);
          if (storedEdit !== undefined) state.edit = storedEdit;

          const storedAdv = parseBoolParam(parsed.advanced);
          if (storedAdv !== undefined) state.advanced = storedAdv;
        }
      }
    } catch {
      // Ignore storage access or JSON parse errors in restricted environments.
    }
  }

  try {
    const rawHash = window.location.hash;
    if (rawHash && !rawHash.startsWith("#pako:")) {
      const stripped = rawHash.replace(/^#\??/, "");
      if (stripped.includes("=")) {
        applyParamsToState(new URLSearchParams(stripped), state);
      }
    }
    if (window.location.search) {
      applyParamsToState(new URLSearchParams(window.location.search), state);
    }
  } catch {
    // Ignore malformed URL edge cases.
  }

  return state;
}

/**
 * Persist Studio navigation state to per-tab `sessionStorage` and URL search
 * params without touching `localStorage` or clobbering `#pako:` hashes.
 */
export function writeStudioUrlState(
  patch: Partial<StudioUrlDeepLinkState>,
): void {
  if (typeof window === "undefined") {
    return;
  }

  const merged: StudioUrlDeepLinkState = { ...readStudioUrlState() };

  if ("flowId" in patch) {
    const val = parseSafeParam(patch.flowId);
    if (val === undefined) merged.flowId = undefined;
    else merged.flowId = val;
  }
  if ("tab" in patch) {
    const val = parseTabParam(patch.tab);
    if (val === undefined) merged.tab = undefined;
    else merged.tab = val;
  }
  if ("view" in patch) {
    const val = parseLensViewParam(patch.view);
    if (val === undefined) merged.view = undefined;
    else merged.view = val;
  }
  if ("scenario" in patch) {
    const val = parseSafeParam(patch.scenario);
    if (val === undefined) merged.scenario = undefined;
    else merged.scenario = val;
  }
  for (const key of EXTRA_STUDIO_URL_KEYS) {
    if (key in patch) merged[key] = parseSafeParam(patch[key]);
  }
  if ("now" in patch) {
    const val = parseNowParam(patch.now);
    if (val === undefined) merged.now = undefined;
    else merged.now = val;
  }
  if ("edit" in patch) {
    if (patch.edit === undefined) merged.edit = undefined;
    else merged.edit = Boolean(patch.edit);
  }
  if ("advanced" in patch) {
    if (patch.advanced === undefined) merged.advanced = undefined;
    else merged.advanced = Boolean(patch.advanced);
  }

  try {
    window.sessionStorage?.setItem(
      STUDIO_TAB_SESSION_STORAGE_KEY,
      JSON.stringify(merged),
    );
  } catch {
    // Ignore storage quota/permission errors.
  }

  try {
    const url = new URL(window.location.href);
    url.searchParams.delete("flow");

    if (merged.flowId) url.searchParams.set("flowId", merged.flowId);
    else url.searchParams.delete("flowId");

    if (merged.tab) url.searchParams.set("tab", merged.tab);
    else url.searchParams.delete("tab");

    if (merged.view) url.searchParams.set("view", merged.view);
    else url.searchParams.delete("view");

    if (merged.scenario) url.searchParams.set("scenario", merged.scenario);
    else url.searchParams.delete("scenario");
    for (const key of EXTRA_STUDIO_URL_KEYS) {
      const value = merged[key];
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }

    if (merged.now) url.searchParams.set("now", merged.now);
    else url.searchParams.delete("now");

    if (merged.edit === true) url.searchParams.set("edit", "1");
    else url.searchParams.delete("edit");

    if (merged.advanced === true) url.searchParams.set("advanced", "1");
    else url.searchParams.delete("advanced");

    if (url.hash.includes("=") && !url.hash.startsWith("#pako:")) {
      const legacyParams = new URLSearchParams(url.hash.replace(/^#\??/, ""));
      if (STUDIO_NAVIGATION_PARAMS.some((key) => legacyParams.has(key))) {
        for (const key of STUDIO_NAVIGATION_PARAMS) legacyParams.delete(key);
        url.hash = legacyParams.toString();
      }
    }
    const nextHref = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(window.history.state, "", nextHref);
  } catch {
    // Ignore history replaceState errors in synthetic test DOMs.
  }
}

/**
 * Compute a deterministic canonical fingerprint for the active evaluation inputs
 * (`snapshot`, `clockNowIso`, `logicHash`) to detect stale test/bulk runs.
 */
export function computeEvaluationInputFingerprint(
  snapshot: unknown,
  clockNowIso: string | undefined,
  logicHash: string,
): string {
  return canonicalizeJson({
    snapshot: stripForbiddenKeys(snapshot ?? null),
    clockNowIso: clockNowIso ?? null,
    logicHash,
  });
}

export interface StudioSearchItem {
  id: string;
  title: string;
  subtitle?: string;
  keywords?: readonly string[];
  kind: "flow" | "rule" | "step" | "fact";
}

function tokenizeSearchText(raw: string): string[] {
  return raw
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Rank and filter Studio command-palette search items so exact whole-token and
 * prefix matches on `title` strictly outrank substring hits inside unrelated words.
 */
export function rankStudioSearchItems<T extends StudioSearchItem>(
  query: string,
  items: readonly T[],
): T[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) {
    return [...items];
  }

  const queryTokens = tokenizeSearchText(normalizedQuery);
  const scored: Array<{ item: T; score: number; index: number }> = [];

  items.forEach((item, index) => {
    const titleLower = item.title.toLowerCase();
    const idLower = item.id.toLowerCase();
    const subtitleLower = (item.subtitle ?? "").toLowerCase();
    const keywordsLower = (item.keywords ?? []).map((kw) => kw.toLowerCase());
    const combinedText = [
      titleLower,
      idLower,
      subtitleLower,
      ...keywordsLower,
    ].join(" ");

    const matchesAllTokens =
      queryTokens.length > 0
        ? queryTokens.every((qt) => combinedText.includes(qt))
        : combinedText.includes(normalizedQuery);
    if (!matchesAllTokens) {
      return;
    }

    const titleTokens = tokenizeSearchText(titleLower);
    const secondaryTokens = [
      ...tokenizeSearchText(idLower),
      ...tokenizeSearchText(subtitleLower),
      ...keywordsLower.flatMap((kw) => tokenizeSearchText(kw)),
    ];

    let score = 0;

    if (titleLower === normalizedQuery) {
      score = 5000;
    } else if (
      queryTokens.length > 0 &&
      queryTokens.every((qt) => titleTokens.includes(qt))
    ) {
      score = 4000 + (titleLower.startsWith(normalizedQuery) ? 200 : 0);
    } else if (
      titleLower.startsWith(normalizedQuery) ||
      (queryTokens.length > 0 &&
        queryTokens.every((qt) => titleTokens.some((tt) => tt.startsWith(qt))))
    ) {
      const exactTitleHits = queryTokens.filter((qt) =>
        titleTokens.includes(qt),
      ).length;
      score =
        3000 +
        (titleLower.startsWith(normalizedQuery) ? 200 : 0) +
        exactTitleHits * 50;
    } else if (
      idLower === normalizedQuery ||
      idLower.startsWith(normalizedQuery) ||
      (queryTokens.length > 0 &&
        queryTokens.every((qt) =>
          secondaryTokens.some((st) => st.startsWith(qt)),
        ))
    ) {
      const exactSecondaryHits = queryTokens.filter((qt) =>
        secondaryTokens.includes(qt),
      ).length;
      score =
        2000 +
        (idLower === normalizedQuery ? 300 : 0) +
        (idLower.startsWith(normalizedQuery) ? 150 : 0) +
        exactSecondaryHits * 50;
    } else if (
      titleLower.includes(normalizedQuery) ||
      (queryTokens.length > 0 &&
        queryTokens.every((qt) => titleLower.includes(qt)))
    ) {
      score = 1200;
    } else {
      score = 1000;
    }

    scored.push({ item, score, index });
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.item.title.length !== b.item.title.length) {
      return a.item.title.length - b.item.title.length;
    }
    const titleCmp = a.item.title.localeCompare(b.item.title);
    if (titleCmp !== 0) return titleCmp;
    return a.index - b.index;
  });

  return scored.map((entry) => entry.item);
}
