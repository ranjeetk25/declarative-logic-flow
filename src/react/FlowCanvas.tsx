import {
  Background,
  BaseEdge,
  type Connection,
  Controls,
  type Edge,
  type EdgeChange,
  EdgeLabelRenderer,
  type EdgeProps,
  type EdgeTypes,
  Handle,
  MarkerType,
  MiniMap,
  type Node,
  type NodeChange,
  type NodeProps,
  type NodeTypes,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  getSmoothStepPath,
} from "@xyflow/react";
import {
  Activity,
  Calculator,
  CheckCircle2,
  GitBranch,
  Layers,
  LayoutGrid,
  Plus,
  Scissors,
  Table2,
  Workflow,
} from "lucide-react";
import * as React from "react";
import type { CoverageReport } from "../contract";
import type {
  EvaluationResult,
  LogicDocument,
  LogicStateNode,
  LogicUiPosition,
  StaticDiagnostic,
} from "../core";
import {
  addState,
  computeFallbackLayeredLayout,
  connectStates,
  extractGraphEdges,
  extractSubflowSelection,
  inferEntryStateId,
  updateStatePositions,
} from "./studioState";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { cn } from "./ui/cn";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Select } from "./ui/select";

// ============================================================================
// ELK Auto-Layout (SSR-safe dynamic loader + deterministic layered fallback)
// ============================================================================

const NODE_DEFAULT_WIDTH = 220;
const NODE_DEFAULT_HEIGHT = 84;

/**
 * Compute automatic layered node coordinates using `elkjs/lib/elk.bundled.js`
 * in browser environments, falling back safely to deterministic BFS layering
 * in SSR/Node/Bun headless environments.
 */
export async function computeElkAutoLayout(
  doc: LogicDocument,
): Promise<Record<string, LogicUiPosition>> {
  const canUseBrowserElk =
    typeof window !== "undefined" && typeof document !== "undefined";

  if (!canUseBrowserElk) {
    return computeFallbackLayeredLayout(doc);
  }

  try {
    const elkModule = await import("elkjs/lib/elk.bundled.js");
    const ElkCtor = elkModule.default;
    const elk = new ElkCtor();
    const stateIds = Object.keys(doc.logic.states);
    const edges = extractGraphEdges(doc).filter(
      (e) =>
        Object.hasOwn(doc.logic.states, e.source) &&
        Object.hasOwn(doc.logic.states, e.target),
    );

    const laid = await elk.layout({
      id: "logic-flow-root",
      layoutOptions: {
        "elk.algorithm": "layered",
        "elk.direction": "RIGHT",
        "elk.spacing.nodeNode": "80",
        "elk.layered.spacing.nodeNodeBetweenLayers": "190",
      },
      children: stateIds.map((id) => ({
        id,
        width: NODE_DEFAULT_WIDTH,
        height: NODE_DEFAULT_HEIGHT,
      })),
      edges: edges.map((edge) => ({
        id: edge.id,
        sources: [edge.source],
        targets: [edge.target],
      })),
    });

    const positions: Record<string, LogicUiPosition> = {};
    for (const child of laid.children ?? []) {
      positions[child.id] = {
        x: Math.round(child.x ?? 0),
        y: Math.round(child.y ?? 0),
      };
    }

    if (Object.keys(positions).length === stateIds.length) {
      return positions;
    }
  } catch {
    // Fallback below keeps layout deterministic if ELK fails in restricted envs.
  }

  return computeFallbackLayeredLayout(doc);
}

// ============================================================================
// Typed Custom Nodes
// ============================================================================

export interface FlowNodeData extends Record<string, unknown> {
  stateId: string;
  state: LogicStateNode;
  isInitial: boolean;
  isVisited: boolean;
  isDead: boolean;
  hits: number | null;
  errorCount: number;
  warnCount: number;
}

export type FlowCanvasNode = Node<FlowNodeData, LogicStateNode["kind"]>;

interface KindVisualSpec {
  badge: string;
  accentClass: string;
  Icon: React.ComponentType<{ className?: string }>;
}

const KIND_SPECS: Record<LogicStateNode["kind"], KindVisualSpec> = {
  branch: {
    badge: "Branch",
    accentClass:
      "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300",
    Icon: GitBranch,
  },
  decisionTable: {
    badge: "Matrix",
    accentClass:
      "border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300",
    Icon: Table2,
  },
  compute: {
    badge: "Compute",
    accentClass:
      "border-indigo-500/40 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300",
    Icon: Calculator,
  },
  step: {
    badge: "Step",
    accentClass:
      "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300",
    Icon: Activity,
  },
  subflow: {
    badge: "Subflow",
    accentClass:
      "border-cyan-500/40 bg-cyan-500/10 text-cyan-800 dark:text-cyan-300",
    Icon: Workflow,
  },
  terminal: {
    badge: "Terminal",
    accentClass:
      "border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
    Icon: CheckCircle2,
  },
};

function summarizeStateNode(state: LogicStateNode): string {
  switch (state.kind) {
    case "branch":
      return `${state.rules.length} rule${state.rules.length === 1 ? "" : "s"} -> ${state.defaultTarget}`;
    case "decisionTable":
      return `${state.hitPolicy} | ${state.inputs.length} cols | ${state.rows.length} rows`;
    case "compute":
      return `${state.assignments.length} derived -> ${state.next}`;
    case "step":
      return `${state.screen ?? "screen"} (${state.transitions.length} events)`;
    case "subflow":
      return `${state.flowRef.flowId}@${state.flowRef.version ?? "latest"}${state.stub?.enabled ? " [stub]" : ""}`;
    case "terminal":
      return `exitPort: ${state.exitPort}`;
  }
}

function LogicFlowNodeCard({
  data,
  selected,
}: NodeProps<FlowCanvasNode>): React.JSX.Element {
  const spec = KIND_SPECS[data.state.kind];
  const Icon = spec.Icon;

  return (
    <div
      className={cn(
        "min-w-[210px] max-w-[260px] rounded-lg border bg-card p-2.5 text-card-foreground shadow-sm transition-all",
        selected && "ring-2 ring-primary",
        data.isVisited &&
          "border-emerald-500 bg-emerald-500/5 ring-2 ring-emerald-500/60",
        data.errorCount > 0 && !data.isVisited && "border-destructive",
      )}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!h-2.5 !w-2.5 !border-background !bg-muted-foreground"
      />

      <div className="flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5 truncate">
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-semibold",
              spec.accentClass,
            )}
          >
            <Icon className="h-3 w-3" />
            {spec.badge}
          </span>
          {data.isInitial && (
            <Badge variant="default" className="px-1.5 py-0 text-[10px]">
              START
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-1">
          {data.hits !== null && (
            <Badge
              variant={data.isDead ? "warning" : "success"}
              className="px-1.5 py-0 text-[10px]"
            >
              {data.isDead ? "Dead (0)" : `${data.hits} hits`}
            </Badge>
          )}
          {data.errorCount > 0 && (
            <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
              {data.errorCount} err
            </Badge>
          )}
          {data.warnCount > 0 && (
            <Badge variant="warning" className="px-1.5 py-0 text-[10px]">
              {data.warnCount} warn
            </Badge>
          )}
        </div>
      </div>

      <div className="mt-1.5 truncate text-xs font-semibold">
        {data.state.label ?? data.stateId}
      </div>
      <div className="truncate font-mono text-[10px] text-muted-foreground">
        {data.stateId}
      </div>
      <div className="mt-1 truncate text-[11px] text-muted-foreground">
        {summarizeStateNode(data.state)}
      </div>

      {data.state.kind !== "terminal" && (
        <Handle
          type="source"
          position={Position.Right}
          className="!h-2.5 !w-2.5 !border-background !bg-primary"
        />
      )}
    </div>
  );
}

const NODE_TYPES: NodeTypes = {
  branch: LogicFlowNodeCard,
  decisionTable: LogicFlowNodeCard,
  compute: LogicFlowNodeCard,
  step: LogicFlowNodeCard,
  subflow: LogicFlowNodeCard,
  terminal: LogicFlowNodeCard,
};

function LabeledSmoothStepEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  markerEnd,
  label,
}: EdgeProps): React.JSX.Element {
  const [edgePath, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });

  return (
    <>
      <BaseEdge id={id} path={edgePath} style={style} markerEnd={markerEnd} />
      {label ? (
        <EdgeLabelRenderer>
          <div
            style={{
              position: "absolute",
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              pointerEvents: "all",
              zIndex: 1001,
            }}
            className="nodrag nopan whitespace-nowrap rounded border border-border bg-card px-1.5 py-0.5 text-[11px] font-medium text-foreground shadow-sm"
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}

const EDGE_TYPES: EdgeTypes = {
  smoothstep: LabeledSmoothStepEdge,
};

const DEFAULT_EDGE_OPTIONS = {
  type: "smoothstep",
  markerEnd: { type: MarkerType.ArrowClosed },
};

// ============================================================================
// FlowCanvas Component
// ============================================================================

export interface FlowCanvasProps {
  doc: LogicDocument;
  selectedStateId: string | null;
  selectedStateIds?: readonly string[];
  onSelectState: (stateId: string | null) => void;
  onSelectionChange?: (stateIds: string[]) => void;
  onChangeDocument: (
    next: LogicDocument,
    opts?: { recordHistory?: boolean },
  ) => void;
  onCreateSubflow?: (extracted: LogicDocument) => Promise<void> | void;
  diagnostics?: readonly StaticDiagnostic[];
  coverage?: CoverageReport | null;
  evaluationResult?: EvaluationResult | null;
  readOnly?: boolean;
  className?: string;
}

const ADD_STATE_KINDS: ReadonlyArray<{
  kind: LogicStateNode["kind"];
  label: string;
}> = [
  { kind: "branch", label: "Branch" },
  { kind: "decisionTable", label: "Decision Table" },
  { kind: "compute", label: "Compute" },
  { kind: "step", label: "Step" },
  { kind: "subflow", label: "Subflow" },
  { kind: "terminal", label: "Terminal" },
];

/**
 * Interactive `@xyflow/react` v12 graph editor for `LogicDocument` with
 * typed state nodes, ELK auto-layout, multi-node subflow extraction,
 * coverage badges, and trace path highlighting.
 */
export function FlowCanvas({
  doc,
  selectedStateId,
  selectedStateIds: controlledSelectedIds,
  onSelectState,
  onSelectionChange,
  onChangeDocument,
  onCreateSubflow,
  diagnostics = [],
  coverage = null,
  evaluationResult = null,
  readOnly = false,
  className,
}: FlowCanvasProps): React.JSX.Element {
  const uid = React.useId();
  const [newStateKind, setNewStateKind] =
    React.useState<LogicStateNode["kind"]>("branch");
  const [extractDialogOpen, setExtractDialogOpen] = React.useState(false);
  const [subflowIdDraft, setSubflowIdDraft] = React.useState("extracted_flow");
  const [subflowNameDraft, setSubflowNameDraft] =
    React.useState("Extracted Subflow");
  const [extractError, setExtractError] = React.useState<string | null>(null);
  const [extractPending, setExtractPending] = React.useState(false);
  const [layoutPending, setLayoutPending] = React.useState(false);
  const [selectedEdgeIds, setSelectedEdgeIds] = React.useState<string[]>([]);

  const activeSelection = React.useMemo(() => {
    if (controlledSelectedIds !== undefined) {
      return controlledSelectedIds;
    }
    return selectedStateId ? [selectedStateId] : [];
  }, [controlledSelectedIds, selectedStateId]);

  const docRef = React.useRef(doc);
  docRef.current = doc;
  const activeSelectionRef = React.useRef<readonly string[]>(activeSelection);
  activeSelectionRef.current = activeSelection;
  const selectedStateIdRef = React.useRef(selectedStateId);
  selectedStateIdRef.current = selectedStateId;
  const selectedEdgeIdsRef = React.useRef<string[]>(selectedEdgeIds);
  selectedEdgeIdsRef.current = selectedEdgeIds;

  const selectedSet = React.useMemo(
    () => new Set(activeSelection),
    [activeSelection],
  );
  const selectedEdgeSet = React.useMemo(
    () => new Set(selectedEdgeIds),
    [selectedEdgeIds],
  );

  const visitedSet = React.useMemo(
    () => new Set(evaluationResult?.trace.visitedStates ?? []),
    [evaluationResult],
  );

  const visitedEdges = React.useMemo(() => {
    const traversed = new Set<string>();
    const steps = evaluationResult?.trace.steps ?? [];
    for (const step of steps) {
      if (step.nextState) {
        traversed.add(`${step.stateId}->${step.nextState}`);
      }
    }
    return traversed;
  }, [evaluationResult]);

  const diagCountsByState = React.useMemo(() => {
    const map = new Map<string, { errors: number; warns: number }>();
    for (const d of diagnostics) {
      if (!d.stateId) continue;
      const cur = map.get(d.stateId) ?? { errors: 0, warns: 0 };
      if (d.severity === "error") cur.errors++;
      else if (d.severity === "warn") cur.warns++;
      map.set(d.stateId, cur);
    }
    return map;
  }, [diagnostics]);

  const fallbackPositions = React.useMemo(
    () => computeFallbackLayeredLayout(doc),
    [doc],
  );

  const nodes = React.useMemo<FlowCanvasNode[]>(() => {
    return Object.entries(doc.logic.states).map(([stateId, state]) => {
      const pos = doc.ui.positions[stateId] ??
        fallbackPositions[stateId] ?? { x: 80, y: 80 };
      const diagCounts = diagCountsByState.get(stateId) ?? {
        errors: 0,
        warns: 0,
      };
      const hits = coverage ? (coverage.stateHits[stateId] ?? 0) : null;
      const isDead = coverage ? coverage.deadStates.includes(stateId) : false;

      return {
        id: stateId,
        type: state.kind,
        position: pos,
        selected: selectedSet.has(stateId),
        data: {
          stateId,
          state,
          isInitial: doc.logic.initialState === stateId,
          isVisited: visitedSet.has(stateId),
          isDead,
          hits,
          errorCount: diagCounts.errors,
          warnCount: diagCounts.warns,
        },
      };
    });
  }, [
    doc.logic.states,
    doc.logic.initialState,
    doc.ui.positions,
    fallbackPositions,
    diagCountsByState,
    coverage,
    selectedSet,
    visitedSet,
  ]);

  const edges = React.useMemo<Edge[]>(() => {
    const filtered = extractGraphEdges(doc).filter(
      (e) =>
        Object.hasOwn(doc.logic.states, e.source) &&
        Object.hasOwn(doc.logic.states, e.target),
    );

    const grouped = new Map<
      string,
      {
        id: string;
        source: string;
        target: string;
        labels: string[];
        allDefault: boolean;
      }
    >();

    for (const e of filtered) {
      const pairKey = `${e.source}->${e.target}`;
      const existing = grouped.get(pairKey);
      const label = e.label?.trim();
      if (!existing) {
        grouped.set(pairKey, {
          id: e.id,
          source: e.source,
          target: e.target,
          labels: label ? [label] : [],
          allDefault: Boolean(e.isDefault),
        });
      } else {
        if (label && !existing.labels.includes(label)) {
          existing.labels.push(label);
        }
        if (!e.isDefault) {
          existing.allDefault = false;
        }
      }
    }

    return [...grouped.values()].map((g) => {
      const isTraced = visitedEdges.has(`${g.source}->${g.target}`);
      const edgeHit = coverage?.edgeHits[`${g.source}->${g.target}`];
      const joined = g.labels.join(", ");
      const rawLabel =
        edgeHit !== undefined
          ? joined
            ? `${joined} (${edgeHit})`
            : `(${edgeHit})`
          : joined;
      const edgeLabel =
        rawLabel && rawLabel.length > 26
          ? `${rawLabel.slice(0, 24)}…`
          : rawLabel;

      return {
        id: g.id,
        source: g.source,
        target: g.target,
        type: "smoothstep",
        zIndex: 10,
        label: edgeLabel,
        labelStyle: {
          fill: "hsl(var(--foreground))",
          fontSize: 11,
          fontWeight: 500,
        },
        labelBgStyle: {
          fill: "hsl(var(--card))",
          stroke: "hsl(var(--border))",
          strokeWidth: 1,
        },
        labelBgPadding: [6, 3] as [number, number],
        labelBgBorderRadius: 4,
        selected: selectedEdgeSet.has(g.id),
        animated: isTraced,
        markerEnd: { type: MarkerType.ArrowClosed },
        style: isTraced
          ? { stroke: "#10b981", strokeWidth: 2.5 }
          : g.allDefault
            ? { strokeDasharray: "5 4", strokeWidth: 1.5 }
            : { strokeWidth: 1.5 },
      };
    });
  }, [doc, visitedEdges, coverage, selectedEdgeSet]);

  React.useEffect(() => {
    const validEdgeIds = new Set(edges.map((e) => e.id));
    setSelectedEdgeIds((prev) => {
      const next = prev.filter((id) => validEdgeIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [edges]);

  const emitSelectionList = React.useCallback(
    (rawList: readonly string[]) => {
      const latestDoc = docRef.current;
      const list = rawList.filter((id) =>
        Object.hasOwn(latestDoc.logic.states, id),
      );
      const prev = activeSelectionRef.current;
      const prevSet = new Set(prev);
      if (list.length === prev.length && list.every((id) => prevSet.has(id))) {
        return;
      }
      activeSelectionRef.current = list;
      onSelectionChange?.(list);
      if (list.length === 0) {
        onSelectState(null);
      } else if (list.length === 1 && list[0]) {
        onSelectState(list[0]);
      } else if (
        !selectedStateIdRef.current ||
        !list.includes(selectedStateIdRef.current)
      ) {
        onSelectState(list[0] ?? null);
      }
    },
    [onSelectState, onSelectionChange],
  );

  const handleNodesChange = React.useCallback(
    (changes: NodeChange<FlowCanvasNode>[]) => {
      const latestDoc = docRef.current;
      const movedPositions: Record<string, LogicUiPosition> = {};
      let hasPositionMove = false;
      let hasSelectionChange = false;
      const nextSelected = new Set(activeSelectionRef.current);

      for (const change of changes) {
        if (change.type === "position" && change.position) {
          movedPositions[change.id] = change.position;
          hasPositionMove = true;
        } else if (change.type === "select") {
          hasSelectionChange = true;
          if (change.selected) nextSelected.add(change.id);
          else nextSelected.delete(change.id);
        }
      }

      if (hasPositionMove && !readOnly) {
        onChangeDocument(updateStatePositions(latestDoc, movedPositions), {
          recordHistory: false,
        });
      }

      if (hasSelectionChange) {
        emitSelectionList([...nextSelected]);
      }
    },
    [emitSelectionList, onChangeDocument, readOnly],
  );

  const handleEdgesChange = React.useCallback((changes: EdgeChange[]) => {
    let hasSelect = false;
    const nextSelected = new Set(selectedEdgeIdsRef.current);
    for (const change of changes) {
      if (change.type === "select") {
        hasSelect = true;
        if (change.selected) nextSelected.add(change.id);
        else nextSelected.delete(change.id);
      }
    }
    if (hasSelect) {
      const list = [...nextSelected];
      selectedEdgeIdsRef.current = list;
      setSelectedEdgeIds(list);
    }
  }, []);

  const handleConnect = React.useCallback(
    (connection: Connection) => {
      if (readOnly || !connection.source || !connection.target) return;
      onChangeDocument(
        connectStates(docRef.current, connection.source, connection.target),
      );
    },
    [onChangeDocument, readOnly],
  );

  const handleAddState = () => {
    if (readOnly) return;
    const currentDoc = docRef.current;
    const prevKeys = new Set(Object.keys(currentDoc.logic.states));
    const nextDoc = addState(currentDoc, { kind: newStateKind });
    const createdId =
      Object.keys(nextDoc.logic.states).find((id) => !prevKeys.has(id)) ?? null;
    onChangeDocument(nextDoc);
    if (createdId) {
      onSelectState(createdId);
      onSelectionChange?.([createdId]);
    }
  };

  const handleRunAutoLayout = async () => {
    if (readOnly || layoutPending) return;
    setLayoutPending(true);
    try {
      const positions = await computeElkAutoLayout(docRef.current);
      const latestDoc = docRef.current;
      const validPositions: Record<string, LogicUiPosition> = {};
      for (const [id, pos] of Object.entries(positions)) {
        if (Object.hasOwn(latestDoc.logic.states, id)) {
          validPositions[id] = pos;
        }
      }
      onChangeDocument(updateStatePositions(latestDoc, validPositions));
    } finally {
      setLayoutPending(false);
    }
  };

  const handleExtractSubflow = async () => {
    if (readOnly || extractPending || activeSelectionRef.current.length === 0) {
      return;
    }
    setExtractError(null);
    setExtractPending(true);
    try {
      const initialDoc = docRef.current;
      const initialSelection = activeSelectionRef.current.filter((id) =>
        Object.hasOwn(initialDoc.logic.states, id),
      );
      if (initialSelection.length === 0) {
        throw new Error("Cannot extract subflow from an empty selection.");
      }
      const subflowId = subflowIdDraft.trim() || "extracted_flow";
      const subflowName = subflowNameDraft.trim() || "Extracted Subflow";
      const entryStateId = inferEntryStateId(initialDoc, initialSelection);
      const { extractedChild } = extractSubflowSelection(initialDoc, {
        stateIds: initialSelection,
        subflowId,
        subflowName,
        entryStateId,
      });

      await onCreateSubflow?.(extractedChild);

      const latestDoc = docRef.current;
      const validSelection = activeSelectionRef.current.filter((id) =>
        Object.hasOwn(latestDoc.logic.states, id),
      );
      const allInitialRemain = initialSelection.every((id) =>
        Object.hasOwn(latestDoc.logic.states, id),
      );
      if (validSelection.length === 0 || !allInitialRemain) {
        throw new Error(
          "Selected states changed or were deleted while creating subflow; please re-select and retry.",
        );
      }

      const recomputed = extractSubflowSelection(latestDoc, {
        stateIds: validSelection,
        subflowId,
        subflowName,
        entryStateId: inferEntryStateId(latestDoc, validSelection),
      });

      onChangeDocument(recomputed.updatedParent);
      setExtractDialogOpen(false);
      onSelectionChange?.([]);
      onSelectState(recomputed.updatedParent.logic.initialState);
    } catch (err) {
      setExtractError(err instanceof Error ? err.message : String(err));
    } finally {
      setExtractPending(false);
    }
  };

  const toggleMultiSelectState = (stateId: string, additive: boolean) => {
    if (!additive) {
      onSelectState(stateId);
      onSelectionChange?.([stateId]);
      return;
    }
    const next = new Set(activeSelectionRef.current);
    if (next.has(stateId)) next.delete(stateId);
    else next.add(stateId);
    emitSelectionList([...next]);
  };

  const addKindSelectId = `${uid}-add-kind`;

  return (
    <div
      className={cn(
        "flex flex-col overflow-hidden rounded-xl border border-border bg-card",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Layers className="h-4 w-4 text-muted-foreground" />
          <span className="text-xs font-semibold">Flow Graph</span>
          <Badge variant="outline" className="text-[11px]">
            {Object.keys(doc.logic.states).length} states
          </Badge>
          {evaluationResult && (
            <Badge variant="success" className="text-[11px]">
              Trace: {evaluationResult.trace.visitedStates.join(" -> ")}
            </Badge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!readOnly && (
            <>
              <Label htmlFor={addKindSelectId} className="sr-only">
                New state kind
              </Label>
              <Select
                id={addKindSelectId}
                value={newStateKind}
                onChange={(e) =>
                  setNewStateKind(e.target.value as LogicStateNode["kind"])
                }
                className="h-7"
              >
                {ADD_STATE_KINDS.map((item) => (
                  <option key={item.kind} value={item.kind}>
                    {item.label}
                  </option>
                ))}
              </Select>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                onClick={handleAddState}
              >
                <Plus className="mr-1 h-3.5 w-3.5" />
                Add State
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                disabled={layoutPending}
                onClick={() => void handleRunAutoLayout()}
              >
                <LayoutGrid className="mr-1 h-3.5 w-3.5" />
                {layoutPending ? "Laying out..." : "Auto-Layout"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                disabled={activeSelection.length === 0}
                onClick={() => {
                  setExtractError(null);
                  setExtractDialogOpen((prev) => !prev);
                }}
              >
                <Scissors className="mr-1 h-3.5 w-3.5" />
                Extract Subflow ({activeSelection.length})
              </Button>
            </>
          )}
        </div>
      </div>

      {extractDialogOpen && !readOnly && (
        <div className="flex flex-wrap items-end gap-2 border-b border-border bg-muted/20 px-3 py-2">
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${uid}-sf-id`} className="text-[11px]">
              Subflow ID
            </Label>
            <Input
              id={`${uid}-sf-id`}
              value={subflowIdDraft}
              onChange={(e) => setSubflowIdDraft(e.target.value)}
              className="h-7 w-40 text-xs"
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${uid}-sf-name`} className="text-[11px]">
              Subflow Name
            </Label>
            <Input
              id={`${uid}-sf-name`}
              value={subflowNameDraft}
              onChange={(e) => setSubflowNameDraft(e.target.value)}
              className="h-7 w-44 text-xs"
            />
          </div>
          <Button
            type="button"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={extractPending}
            onClick={() => void handleExtractSubflow()}
          >
            {extractPending ? "Extracting..." : "Confirm Extract"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={() => setExtractDialogOpen(false)}
          >
            Cancel
          </Button>
          {extractError && (
            <span className="text-xs text-destructive">{extractError}</span>
          )}
        </div>
      )}

      {/* Accessible state navigator + multi-select bar (also ensures rich SSR output) */}
      <div className="flex flex-wrap items-center gap-1 border-b border-border bg-background px-3 py-1.5">
        <span className="mr-1 text-[11px] text-muted-foreground">
          States (Shift-click to multi-select):
        </span>
        {Object.entries(doc.logic.states).map(([stateId, state]) => {
          const isSelected = selectedSet.has(stateId);
          const isVisited = visitedSet.has(stateId);
          const hits = coverage?.stateHits[stateId];
          return (
            <button
              key={stateId}
              type="button"
              onClick={(e) => toggleMultiSelectState(stateId, e.shiftKey)}
              className={cn(
                "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors",
                isSelected
                  ? "border-primary bg-primary text-primary-foreground"
                  : isVisited
                    ? "border-emerald-500/50 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                    : "border-border bg-card hover:bg-accent",
              )}
            >
              <span>{state.label ?? stateId}</span>
              <span className="opacity-70">[{state.kind}]</span>
              {hits !== undefined && (
                <span className="rounded bg-black/10 px-1 text-[10px]">
                  {hits}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="relative min-h-[420px] w-full flex-1 lg:min-h-[60vh]">
        <ReactFlowProvider>
          <ReactFlow<FlowCanvasNode>
            className="!absolute inset-0"
            nodes={nodes}
            edges={edges}
            nodeTypes={NODE_TYPES}
            edgeTypes={EDGE_TYPES}
            fitView
            zoomOnScroll={false}
            preventScrolling={false}
            nodesDraggable={!readOnly}
            nodesConnectable={!readOnly}
            multiSelectionKeyCode="Shift"
            onNodesChange={handleNodesChange}
            onEdgesChange={handleEdgesChange}
            onConnect={handleConnect}
            defaultEdgeOptions={DEFAULT_EDGE_OPTIONS}
          >
            <Panel
              position="top-left"
              className="rounded border border-border bg-background/90 px-2 py-1 text-[10px] text-muted-foreground"
            >
              {readOnly
                ? "Select a state to inspect it • Shift-click to select multiple"
                : "Drag nodes to reposition • Connect handles to wire states"}
            </Panel>
            <MiniMap zoomable pannable />
            <Controls showInteractive={!readOnly} />
            <Background gap={16} size={1} />
          </ReactFlow>
        </ReactFlowProvider>
      </div>
    </div>
  );
}
