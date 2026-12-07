import {
  Background,
  BaseEdge,
  type Connection,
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
  useReactFlow,
} from "@xyflow/react";
import {
  Activity,
  ArrowUpRight,
  Calculator,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  GitBranch,
  Layers,
  LayoutGrid,
  LockKeyhole,
  LockKeyholeOpen,
  Map as MapIcon,
  Maximize,
  Minus,
  Plus,
  Route,
  Scissors,
  Sparkles,
  Table2,
  TriangleAlert,
  Workflow,
  X,
} from "lucide-react";
import * as React from "react";
import type { CoverageReport } from "../contract";
import {
  type EvaluationResult,
  type FactCatalog,
  type LogicDocument,
  type LogicStateNode,
  type LogicUiPosition,
  type StaticDiagnostic,
  describeDerivedExpr,
  extractCompositeFactManifest,
  formatFactLabel,
  humanizeIdentifier,
  resolveSubflowDocument,
} from "../core";
import { reconcileCoverageReachability } from "./bulkSuiteWorker";
import {
  formatExitPortLabel,
  formatOutputLabel,
  formatStateLabel,
} from "./displayLabels";
import {
  addState,
  computeFallbackLayeredLayout,
  connectStates,
  extractGraphEdges,
  extractSubflowSelection,
  inferEntryStateId,
  pluralize,
  updateStatePositions,
} from "./studioState";
import type { LogicStudioProps } from "./types";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardHeader, CardTitle } from "./ui/card";
import { cn } from "./ui/cn";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/radix-select";

const FIT_VIEW_OPTIONS = {
  padding: 0.24,
  minZoom: 0.25,
  maxZoom: 1.25,
} as const;

function CanvasControls({
  readOnly,
  locked,
  onToggleLock,
}: {
  readOnly: boolean;
  locked: boolean;
  onToggleLock: () => void;
}): React.JSX.Element {
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  return (
    <Panel
      position="bottom-left"
      className="flex flex-col gap-1 rounded-md border border-border bg-card p-1 shadow-sm"
    >
      <Button
        variant="ghost"
        size="icon"
        className="h-8 w-8"
        aria-label="Zoom in"
        title="Zoom in"
        onClick={() => void zoomIn()}
      >
        <Plus aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="h-8 w-8"
        aria-label="Zoom out"
        title="Zoom out"
        onClick={() => void zoomOut()}
      >
        <Minus aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="h-8 w-8"
        aria-label="Fit view"
        title="Fit view"
        onClick={() => void fitView(FIT_VIEW_OPTIONS)}
      >
        <Maximize aria-hidden="true" />
      </Button>
      {!readOnly && (
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          aria-label={locked ? "Unlock canvas" : "Lock canvas"}
          title={locked ? "Unlock canvas" : "Lock canvas"}
          aria-pressed={locked}
          onClick={onToggleLock}
        >
          {locked ? (
            <LockKeyhole aria-hidden="true" />
          ) : (
            <LockKeyholeOpen aria-hidden="true" />
          )}
        </Button>
      )}
    </Panel>
  );
}

function AutoFitHandler({
  containerRef,
  docId,
  layoutVersion,
  isVisible,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  docId: string;
  layoutVersion: number;
  isVisible?: boolean;
}): null {
  const { fitView } = useReactFlow();
  const prevHasSizeRef = React.useRef(false);
  const prevVisibleRef = React.useRef<boolean | undefined>(isVisible);
  const rafRef = React.useRef<number | null>(null);

  const scheduleFitView = React.useCallback(() => {
    if (typeof window === "undefined") return;
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
    }
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      void fitView(FIT_VIEW_OPTIONS);
    });
  }, [fitView]);

  React.useEffect(() => {
    return () => {
      if (typeof window !== "undefined" && rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  const prevFitKeyRef = React.useRef<string>(`${docId}:${layoutVersion}`);

  React.useEffect(() => {
    const nextKey = `${docId}:${layoutVersion}`;
    const keyChanged = prevFitKeyRef.current !== nextKey;
    prevFitKeyRef.current = nextKey;
    if (isVisible === false) return;
    const el = containerRef.current;
    if (
      el &&
      el.clientWidth > 0 &&
      el.clientHeight > 0 &&
      (keyChanged || layoutVersion > 0)
    ) {
      scheduleFitView();
    }
  }, [containerRef, docId, layoutVersion, isVisible, scheduleFitView]);

  React.useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = isVisible;
    if (isVisible && wasVisible === false) {
      scheduleFitView();
    }
  }, [isVisible, scheduleFitView]);

  React.useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;

    const initialHasSize = el.clientWidth > 0 && el.clientHeight > 0;
    prevHasSizeRef.current = initialHasSize;

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        const hasSize = width > 0 && height > 0;
        if (hasSize && !prevHasSizeRef.current) {
          prevHasSizeRef.current = true;
          scheduleFitView();
        } else if (!hasSize) {
          prevHasSizeRef.current = false;
        }
      }
    });

    observer.observe(el);
    return () => observer.disconnect();
  }, [containerRef, scheduleFitView]);

  return null;
}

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
  isStaticallyUnreachable: boolean;
  isConnectable: boolean;
  hits: number | null;
  errorCount: number;
  warnCount: number;
  advancedMode: boolean;
  density: "compact" | "detailed";
  summaryText: string;
  displayTitle?: string;
  inputCount: number;
  spotlightStatus: "none" | "matched" | "dimmed";
  onOpenSubflow?: () => void;
}

export type FlowCanvasNode = Node<FlowNodeData, LogicStateNode["kind"]>;

interface KindVisualSpec {
  badge: string;
  simpleBadge: string;
  Icon: React.ComponentType<{ className?: string }>;
}

const KIND_SPECS: Record<LogicStateNode["kind"], KindVisualSpec> = {
  branch: {
    badge: "Branch",
    simpleBadge: "Branch",
    Icon: GitBranch,
  },
  decisionTable: {
    badge: "Matrix",
    simpleBadge: "Table",
    Icon: Table2,
  },
  compute: {
    badge: "Compute",
    simpleBadge: "Calculate",
    Icon: Calculator,
  },
  step: {
    badge: "Step",
    simpleBadge: "Step",
    Icon: Activity,
  },
  subflow: {
    badge: "Subflow",
    simpleBadge: "Step",
    Icon: Workflow,
  },
  outcomeChain: {
    badge: "OutcomeChain",
    simpleBadge: "Outcomes",
    Icon: Layers,
  },
  terminal: {
    badge: "Terminal",
    simpleBadge: "Outcome",
    Icon: CheckCircle2,
  },
};

function summarizeStateNode(
  state: LogicStateNode,
  opts: {
    advancedMode: boolean;
    doc: LogicDocument;
    catalog?: FactCatalog;
    subflows?: LogicStudioProps["subflows"];
  },
): string {
  const { advancedMode, doc, catalog, subflows } = opts;
  switch (state.kind) {
    case "branch": {
      const enabledCount = state.rules.filter(
        (r) => r.enabled !== false,
      ).length;
      if (!advancedMode) return pluralize(enabledCount, "rule");
      const targetName = formatStateLabel(
        state.defaultTarget,
        doc,
        advancedMode,
      );
      return `${pluralize(state.rules.length, "rule")} → ${targetName}`;
    }
    case "decisionTable":
      return advancedMode
        ? `${state.hitPolicy} | ${state.inputs.length} cols | ${state.rows.length} rows`
        : `${pluralize(state.rows.filter((r) => r.enabled !== false).length, "rule")} · ${pluralize(state.inputs.length, "input")}`;
    case "compute": {
      if (advancedMode) {
        return `${state.assignments.length} derived → ${state.next}`;
      }
      if (state.assignments.length === 1 && state.assignments[0]) {
        const assign = state.assignments[0];
        const key = assign.key.startsWith("derived.")
          ? assign.key
          : `derived.${assign.key}`;
        const exprDesc = describeDerivedExpr(assign.expr, catalog, {
          style: "plain",
        }).text;
        return `Calculates ${formatFactLabel(key, catalog)}: ${exprDesc}`;
      }
      const names = state.assignments.slice(0, 2).map((a) => {
        const key = a.key.startsWith("derived.") ? a.key : `derived.${a.key}`;
        return formatFactLabel(key, catalog);
      });
      const extra =
        state.assignments.length > 2 ? ` +${state.assignments.length - 2}` : "";
      return names.length > 0
        ? `Calculates ${names.join(", ")}${extra}`
        : `Calculates ${pluralize(state.assignments.length, "value")}`;
    }
    case "step":
      return advancedMode
        ? `${state.screen ?? "screen"} (${state.transitions.length} events)`
        : `${state.screen ?? "Screen"} (${pluralize(state.transitions.length, "option")})`;
    case "subflow": {
      if (advancedMode) {
        return `${state.flowRef.flowId}@${state.flowRef.version ?? "latest"}${state.stub?.enabled ? " [stub]" : ""}`;
      }
      const childDoc = resolveSubflowDocument(state.flowRef, subflows);
      const childName =
        childDoc?.name?.trim() || humanizeIdentifier(state.flowRef.flowId);
      return state.stub?.enabled ? `${childName} · Test preview` : childName;
    }
    case "outcomeChain":
      return `${pluralize(state.outcomes.length, "outcome")} · ${pluralize(state.transitions.length, "promotion")}`;
    case "terminal": {
      if (advancedMode) {
        return `exitPort: ${state.exitPort}`;
      }
      const exprEntries = Object.entries(state.outputExpressions ?? {}).filter(
        ([k]) =>
          !k.startsWith("appliedRule.") &&
          catalog?.facts[k]?.audience !== "diagnostic",
      );
      if (exprEntries.length > 0) {
        const formatted = exprEntries.slice(0, 2).map(([k, expr]) => {
          const text = describeDerivedExpr(expr, catalog, {
            style: "plain",
            outputDefs: doc.interface.outputDefs,
          }).text;
          return `${formatOutputLabel(k, doc, catalog)}: ${text}`;
        });
        const extra =
          exprEntries.length > 2 ? ` +${exprEntries.length - 2}` : "";
        return `${formatted.join(", ")}${extra}`;
      }
      const outputKeys = [
        ...Object.keys(state.output ?? {}),
        ...Object.keys(state.outputExpressions ?? {}),
      ];
      if (outputKeys.length > 0) {
        const visible = outputKeys
          .filter(
            (k) =>
              !k.startsWith("appliedRule.") &&
              catalog?.facts[k]?.audience !== "diagnostic",
          )
          .map((k) => formatOutputLabel(k, doc, catalog));
        if (visible.length > 0) {
          return (
            visible.slice(0, 2).join(", ") +
            (visible.length > 2 ? ` +${visible.length - 2}` : "")
          );
        }
      }
      return formatExitPortLabel(state.exitPort, doc);
    }
  }
}

function LogicFlowNodeCard({
  data,
  selected,
}: NodeProps<FlowCanvasNode>): React.JSX.Element {
  const spec = KIND_SPECS[data.state.kind];
  const Icon = spec.Icon;
  const badgeLabel = data.advancedMode ? spec.badge : spec.simpleBadge;
  const displayTitle =
    data.displayTitle ||
    data.state.label?.trim() ||
    (data.advancedMode ? data.stateId : humanizeIdentifier(data.stateId));
  const isCompact = data.density === "compact";
  const summaryText = data.summaryText.trim();
  const showSummary =
    summaryText.length > 0 &&
    summaryText.toLowerCase() !== displayTitle.trim().toLowerCase();

  return (
    <Card
      title={data.advancedMode ? data.stateId : displayTitle}
      className={cn(
        "block rounded-md transition-opacity",
        isCompact
          ? "min-w-[180px] max-w-[230px] p-2"
          : "min-w-[220px] max-w-[280px] p-2.5",
        data.isVisited && "border-info-foreground bg-info/10",
        data.errorCount > 0 && "border-destructive",
        data.spotlightStatus === "matched" &&
          "border-primary bg-primary/5 ring-2 ring-primary/40",
        data.spotlightStatus === "dimmed" && "opacity-35",
        selected && "ring-2 ring-ring",
      )}
    >
      <Handle
        type="target"
        position={Position.Left}
        isConnectable={data.isConnectable}
        className={cn(
          "!h-2.5 !w-2.5 !border-background !bg-muted-foreground",
          !data.isConnectable && "pointer-events-none opacity-40",
        )}
      />

      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Badge
            variant="secondary"
            className="shrink-0 gap-1 px-1.5 py-0 text-[10px]"
          >
            <Icon className="h-3 w-3" />
            {badgeLabel}
          </Badge>
          {data.isInitial && (
            <Badge
              variant="default"
              className="shrink-0 px-1.5 py-0 text-[10px]"
            >
              Start
            </Badge>
          )}
          {data.spotlightStatus === "matched" && (
            <Badge
              variant="default"
              className="shrink-0 gap-0.5 px-1.5 py-0 text-[10px]"
            >
              <Sparkles className="h-2.5 w-2.5" aria-hidden="true" />
              Uses input
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {data.hits !== null && (
            <Badge
              variant={
                data.hits === 0
                  ? data.isStaticallyUnreachable
                    ? "destructive"
                    : "warning"
                  : "success"
              }
              title={
                data.hits === 0 && !data.isStaticallyUnreachable
                  ? "0 hits in sampled inputs (Graph-reachable)"
                  : undefined
              }
              className="px-1.5 py-0 text-[10px]"
            >
              {data.hits === 0
                ? data.isStaticallyUnreachable
                  ? "Unreachable"
                  : "0 sampled"
                : `${data.hits} hits`}
            </Badge>
          )}
          {data.errorCount > 0 && (
            <Badge
              variant="destructive"
              className="gap-0.5 px-1.5 py-0 text-[10px]"
              title={`${data.errorCount} errors`}
            >
              <CircleAlert className="h-3 w-3" aria-hidden="true" />
              {data.errorCount}
              <span className="sr-only"> errors</span>
            </Badge>
          )}
          {data.warnCount > 0 && (
            <Badge
              variant="warning"
              className="gap-0.5 px-1.5 py-0 text-[10px]"
              title={`${data.warnCount} warnings`}
            >
              <TriangleAlert className="h-3 w-3" aria-hidden="true" />
              {data.warnCount}
              <span className="sr-only"> warnings</span>
            </Badge>
          )}
        </div>
      </div>

      <div className="mt-1.5 line-clamp-2 break-words text-xs font-semibold leading-snug [overflow-wrap:anywhere]">
        {displayTitle}
      </div>

      {data.advancedMode && !isCompact && data.stateId !== displayTitle && (
        <div className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
          {data.stateId}
        </div>
      )}

      {!isCompact && showSummary && (
        <div className="mt-1 line-clamp-2 break-words text-[11px] leading-snug text-muted-foreground [overflow-wrap:anywhere]">
          {summaryText}
        </div>
      )}

      {!isCompact && data.inputCount > 0 && (
        <div className="mt-1 text-[10px] text-muted-foreground">
          Uses {pluralize(data.inputCount, "input")}
        </div>
      )}

      {data.state.kind === "subflow" && data.onOpenSubflow && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="nodrag nopan mt-2 h-7 w-full justify-between px-2 text-[11px]"
          onClick={(e) => {
            e.stopPropagation();
            data.onOpenSubflow?.();
          }}
        >
          <span>Open step rules</span>
          <ArrowUpRight aria-hidden="true" className="h-3 w-3" />
        </Button>
      )}

      {data.state.kind !== "terminal" && (
        <Handle
          type="source"
          position={Position.Right}
          isConnectable={data.isConnectable}
          className={cn(
            "!h-2.5 !w-2.5 !border-background !bg-primary",
            !data.isConnectable && "pointer-events-none opacity-40",
          )}
        />
      )}
    </Card>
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
  animated,
  selected,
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
      <BaseEdge
        id={id}
        path={edgePath}
        style={style}
        markerEnd={markerEnd}
        className={
          selected
            ? "!stroke-primary"
            : animated
              ? "!stroke-info-foreground"
              : "!stroke-muted-foreground"
        }
      />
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
  catalog?: FactCatalog;
  subflows?: LogicStudioProps["subflows"];
  onOpenSubflow?: (flowId: string, version?: string) => void;
  spotlightFactId?: string | null;
  onClearSpotlight?: () => void;
  advancedMode?: boolean;
  isVisible?: boolean;
  defaultShowMinimap?: boolean;
  /** Use the host's explicit panel height for the canvas. */
  fitContainer?: boolean;
  className?: string;
}

const ADD_STATE_KINDS: ReadonlyArray<{
  kind: LogicStateNode["kind"];
  label: string;
  simpleLabel: string;
}> = [
  { kind: "branch", label: "Branch", simpleLabel: "Branch" },
  { kind: "decisionTable", label: "Decision Table", simpleLabel: "Table" },
  { kind: "compute", label: "Compute", simpleLabel: "Calculate" },
  { kind: "step", label: "Step", simpleLabel: "Step" },
  { kind: "subflow", label: "Subflow", simpleLabel: "Child step" },
  { kind: "terminal", label: "Terminal", simpleLabel: "Outcome" },
];

/**
 * Interactive `@xyflow/react` v12 graph editor for `LogicDocument` with
 * typed state nodes, ELK auto-layout, multi-node subflow extraction,
 * coverage badges, fact spotlighting, and trace path highlighting.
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
  catalog,
  subflows,
  onOpenSubflow,
  spotlightFactId = null,
  onClearSpotlight,
  advancedMode = false,
  isVisible = true,
  defaultShowMinimap = false,
  fitContainer = false,
  className,
}: FlowCanvasProps): React.JSX.Element {
  const uid = React.useId();
  const canvasContainerRef = React.useRef<HTMLDivElement>(null);
  const [newStateKind, setNewStateKind] =
    React.useState<LogicStateNode["kind"]>("branch");
  const [extractDialogOpen, setExtractDialogOpen] = React.useState(false);
  const [subflowIdDraft, setSubflowIdDraft] = React.useState("extracted_flow");
  const [subflowNameDraft, setSubflowNameDraft] =
    React.useState("Extracted Subflow");
  const [extractError, setExtractError] = React.useState<string | null>(null);
  const [extractPending, setExtractPending] = React.useState(false);
  const [layoutPending, setLayoutPending] = React.useState(false);
  const [layoutVersion, setLayoutVersion] = React.useState(0);
  const [canvasLocked, setCanvasLocked] = React.useState(false);
  const [showMinimap, setShowMinimap] = React.useState(defaultShowMinimap);
  const [nodeDensity, setNodeDensity] = React.useState<"compact" | "detailed">(
    "detailed",
  );
  const [selectedEdgeIds, setSelectedEdgeIds] = React.useState<string[]>([]);
  const [dragPreview, setDragPreview] = React.useState<{
    documentId: string;
    positions: Record<string, LogicUiPosition>;
  } | null>(null);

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

  const compositeManifest = React.useMemo(
    () =>
      extractCompositeFactManifest(
        doc,
        catalog,
        subflows,
        evaluationResult?.trace ?? null,
      ),
    [doc, catalog, subflows, evaluationResult?.trace],
  );

  const spotlightMatchedStateIds = React.useMemo(() => {
    const matched = new Set<string>();
    if (!spotlightFactId) return matched;
    for (const [stateId, factIds] of Object.entries(
      compositeManifest.factsByState,
    )) {
      if (factIds.includes(spotlightFactId)) {
        matched.add(stateId);
      }
    }
    const readers = compositeManifest.readersByFact[spotlightFactId] ?? [];
    for (const ref of readers) {
      if (Object.hasOwn(doc.logic.states, ref.stateId)) {
        matched.add(ref.stateId);
      }
    }
    return matched;
  }, [
    spotlightFactId,
    compositeManifest.factsByState,
    compositeManifest.readersByFact,
    doc.logic.states,
  ]);

  const reconciledCoverage = React.useMemo(
    () => (coverage ? reconcileCoverageReachability(doc, coverage) : null),
    [doc, coverage],
  );
  const staticallyUnreachableSet = React.useMemo(
    () => new Set(reconciledCoverage?.staticallyUnreachableStates ?? []),
    [reconciledCoverage],
  );

  const nodes = React.useMemo<FlowCanvasNode[]>(() => {
    const canConnect = !readOnly && !canvasLocked;
    return Object.entries(doc.logic.states).map(([stateId, state]) => {
      const previewPosition =
        dragPreview?.documentId === doc.id
          ? dragPreview.positions[stateId]
          : undefined;
      const pos = previewPosition ??
        doc.ui.positions[stateId] ??
        fallbackPositions[stateId] ?? { x: 80, y: 80 };
      const diagCounts = diagCountsByState.get(stateId) ?? {
        errors: 0,
        warns: 0,
      };
      const hits = coverage ? (coverage.stateHits[stateId] ?? 0) : null;
      const isDead = coverage ? coverage.deadStates.includes(stateId) : false;
      const isStaticallyUnreachable = staticallyUnreachableSet.has(stateId);
      const stateFactIds = compositeManifest.factsByState[stateId] ?? [];
      const spotlightStatus: FlowNodeData["spotlightStatus"] = spotlightFactId
        ? spotlightMatchedStateIds.has(stateId)
          ? "matched"
          : "dimmed"
        : "none";

      const openStepHandler =
        state.kind === "subflow" && onOpenSubflow
          ? () =>
              onOpenSubflow(
                state.flowRef.flowId,
                state.flowRef.version !== undefined
                  ? String(state.flowRef.version)
                  : undefined,
              )
          : undefined;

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
          isStaticallyUnreachable,
          isConnectable: canConnect,
          hits,
          errorCount: diagCounts.errors,
          warnCount: diagCounts.warns,
          advancedMode,
          density: nodeDensity,
          displayTitle: formatStateLabel(stateId, doc, advancedMode),
          summaryText: summarizeStateNode(state, {
            advancedMode,
            doc,
            catalog,
            subflows,
          }),
          inputCount: stateFactIds.length,
          spotlightStatus,
          onOpenSubflow: openStepHandler,
        },
      };
    });
  }, [
    doc,
    dragPreview,
    fallbackPositions,
    diagCountsByState,
    coverage,
    staticallyUnreachableSet,
    readOnly,
    canvasLocked,
    selectedSet,
    visitedSet,
    compositeManifest.factsByState,
    spotlightFactId,
    spotlightMatchedStateIds,
    onOpenSubflow,
    advancedMode,
    nodeDensity,
    catalog,
    subflows,
  ]);

  const edges = React.useMemo<Edge[]>(() => {
    const filtered = extractGraphEdges(doc).filter(
      (e) =>
        Object.hasOwn(doc.logic.states, e.source) &&
        Object.hasOwn(doc.logic.states, e.target),
    );

    const uniqueTargetsFromSource = new Map<string, Set<string>>();
    for (const e of filtered) {
      let targets = uniqueTargetsFromSource.get(e.source);
      if (!targets) {
        targets = new Set<string>();
        uniqueTargetsFromSource.set(e.source, targets);
      }
      targets.add(e.target);
    }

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
      const label =
        !advancedMode && e.isDefault ? "Otherwise" : e.label?.trim();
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
      const hasSingleTarget =
        (uniqueTargetsFromSource.get(g.source)?.size ?? 0) <= 1;
      const joined = g.labels.join(", ");
      const rawLabel =
        edgeHit !== undefined
          ? joined
            ? `${joined} (${edgeHit})`
            : `(${edgeHit})`
          : joined;
      const edgeLabel = hasSingleTarget
        ? undefined
        : rawLabel && rawLabel.length > 26
          ? `${rawLabel.slice(0, 24)}…`
          : rawLabel;

      const isDimmedBySpotlight =
        Boolean(spotlightFactId) &&
        !spotlightMatchedStateIds.has(g.source) &&
        !spotlightMatchedStateIds.has(g.target);

      const baseStyle = isTraced
        ? { strokeWidth: 2.5 }
        : g.allDefault
          ? { strokeDasharray: "5 4", strokeWidth: 1.5 }
          : { strokeWidth: 1.5 };

      return {
        id: g.id,
        source: g.source,
        target: g.target,
        type: "smoothstep",
        zIndex: 10,
        label: edgeLabel,
        selected: selectedEdgeSet.has(g.id),
        animated: isTraced,
        markerEnd: { type: MarkerType.ArrowClosed },
        style: isDimmedBySpotlight
          ? { ...baseStyle, opacity: 0.25 }
          : baseStyle,
      };
    });
  }, [
    doc,
    advancedMode,
    visitedEdges,
    coverage,
    selectedEdgeSet,
    spotlightFactId,
    spotlightMatchedStateIds,
  ]);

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
      const previewPositions: Record<string, LogicUiPosition> = {};
      const settledPositions: Record<string, LogicUiPosition> = {};
      let hasSelectionChange = false;
      const nextSelected = new Set(activeSelectionRef.current);

      for (const change of changes) {
        if (change.type === "position" && change.position) {
          const positions = change.dragging
            ? previewPositions
            : settledPositions;
          positions[change.id] = change.position;
        } else if (change.type === "select") {
          hasSelectionChange = true;
          if (change.selected) nextSelected.add(change.id);
          else nextSelected.delete(change.id);
        }
      }

      if (!readOnly && !canvasLocked) {
        if (Object.keys(previewPositions).length > 0) {
          setDragPreview({
            documentId: latestDoc.id,
            positions: previewPositions,
          });
        }
        if (Object.keys(settledPositions).length > 0) {
          setDragPreview(null);
          onChangeDocument(updateStatePositions(latestDoc, settledPositions));
        }
      }

      if (hasSelectionChange) {
        emitSelectionList([...nextSelected]);
      }
    },
    [canvasLocked, emitSelectionList, onChangeDocument, readOnly],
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
      setLayoutVersion((prev) => prev + 1);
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
  const stateCount = Object.keys(doc.logic.states).length;

  return (
    <Card
      className={cn(
        "flex min-w-0 flex-1 flex-col gap-0 overflow-hidden py-0",
        fitContainer ? "h-full min-h-0" : "h-[calc(100vh-13rem)] min-h-[520px]",
        className,
      )}
    >
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 border-b border-border px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Layers
            aria-hidden="true"
            className="h-4 w-4 text-muted-foreground"
          />
          <CardTitle className="text-sm">Flow graph</CardTitle>
          <Badge variant="secondary">
            {pluralize(stateCount, advancedMode ? "state" : "step")}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <fieldset
            aria-label="Node density"
            className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5"
          >
            <Button
              type="button"
              size="sm"
              variant={nodeDensity === "compact" ? "secondary" : "ghost"}
              aria-pressed={nodeDensity === "compact"}
              className="h-7 px-2 text-xs"
              onClick={() => setNodeDensity("compact")}
            >
              Compact
            </Button>
            <Button
              type="button"
              size="sm"
              variant={nodeDensity === "detailed" ? "secondary" : "ghost"}
              aria-pressed={nodeDensity === "detailed"}
              className="h-7 px-2 text-xs"
              onClick={() => setNodeDensity("detailed")}
            >
              Detailed
            </Button>
          </fieldset>

          {!readOnly && (
            <>
              <Label htmlFor={addKindSelectId} className="sr-only">
                New state kind
              </Label>
              <Select
                value={newStateKind}
                onValueChange={(value) =>
                  setNewStateKind(value as LogicStateNode["kind"])
                }
              >
                <SelectTrigger id={addKindSelectId} className="h-8">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ADD_STATE_KINDS.map((item) => (
                    <SelectItem key={item.kind} value={item.kind}>
                      {advancedMode ? item.label : item.simpleLabel}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 px-2.5 text-xs"
                onClick={handleAddState}
              >
                <Plus className="mr-1 h-3.5 w-3.5" />
                Add Step
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 px-2.5 text-xs"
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
                className="h-8 px-2.5 text-xs"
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
      </CardHeader>

      {spotlightFactId && (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-primary/5 px-3 py-2 text-xs">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Badge variant="default" className="gap-1">
              <Sparkles className="h-3 w-3" aria-hidden="true" />
              Input highlight
            </Badge>
            <span className="font-medium text-foreground [overflow-wrap:anywhere]">
              {formatFactLabel(spotlightFactId, catalog)}
            </span>
            {advancedMode && (
              <span className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                {spotlightFactId}
              </span>
            )}
            <Badge variant="secondary">
              {pluralize(spotlightMatchedStateIds.size, "step")}
            </Badge>
          </div>
          {onClearSpotlight && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2 text-xs"
              onClick={onClearSpotlight}
            >
              <X className="h-3 w-3" aria-hidden="true" />
              Clear highlight
            </Button>
          )}
        </div>
      )}

      {evaluationResult && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
          <Badge variant="info" className="gap-1">
            <Route className="h-3 w-3" aria-hidden="true" />
            Evaluated path
          </Badge>
          <p className="break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {evaluationResult.trace.visitedStates
              .map((id) => formatStateLabel(id, doc, advancedMode))
              .join(" → ")}
          </p>
        </div>
      )}

      {extractDialogOpen && !readOnly && (
        <div className="flex flex-wrap items-end gap-2 border-b border-border bg-muted px-3 py-2">
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${uid}-sf-id`} className="text-[11px]">
              {advancedMode ? "Subflow ID" : "Step ID"}
            </Label>
            <Input
              id={`${uid}-sf-id`}
              value={subflowIdDraft}
              onChange={(e) => setSubflowIdDraft(e.target.value)}
              className="h-8 w-40 text-xs"
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${uid}-sf-name`} className="text-[11px]">
              {advancedMode ? "Subflow Name" : "Step Name"}
            </Label>
            <Input
              id={`${uid}-sf-name`}
              value={subflowNameDraft}
              onChange={(e) => setSubflowNameDraft(e.target.value)}
              className="h-8 w-44 text-xs"
            />
          </div>
          <Button
            type="button"
            size="sm"
            className="h-8 px-2.5 text-xs"
            disabled={extractPending}
            onClick={() => void handleExtractSubflow()}
          >
            {extractPending ? "Extracting..." : "Confirm Extract"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 px-2 text-xs"
            onClick={() => setExtractDialogOpen(false)}
          >
            Cancel
          </Button>
          {extractError && (
            <Alert variant="destructive">
              <CircleAlert className="h-4 w-4" aria-hidden="true" />
              <AlertTitle>Could not extract step</AlertTitle>
              <AlertDescription className="break-words">
                {extractError}
              </AlertDescription>
            </Alert>
          )}
        </div>
      )}

      <details className="group shrink-0 border-b border-border bg-background">
        <summary className="flex min-h-8 cursor-pointer list-none items-center gap-1.5 px-3 text-xs text-muted-foreground hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
          <ChevronDown
            aria-hidden="true"
            className="h-3.5 w-3.5 -rotate-90 group-open:rotate-0"
          />
          {advancedMode ? "Browse states" : "Browse steps"}
        </summary>
        <div className="flex max-h-28 flex-wrap items-center gap-1 overflow-auto px-3 pb-2">
          {!readOnly && (
            <span className="mr-1 text-[11px] text-muted-foreground">
              Hold Shift to select multiple.
            </span>
          )}
          {Object.entries(doc.logic.states).map(([stateId, state]) => {
            const isSelected = selectedSet.has(stateId);
            const isVisited = visitedSet.has(stateId);
            const hits = coverage?.stateHits[stateId];
            const spec = KIND_SPECS[state.kind];
            const kindLabel = advancedMode ? spec.badge : spec.simpleBadge;
            const isDimmed =
              Boolean(spotlightFactId) &&
              !spotlightMatchedStateIds.has(stateId);
            const isMatched =
              Boolean(spotlightFactId) && spotlightMatchedStateIds.has(stateId);
            const summaryText = summarizeStateNode(state, {
              advancedMode,
              doc,
              catalog,
              subflows,
            });
            return (
              <Button
                key={stateId}
                type="button"
                size="sm"
                variant={
                  isSelected ? "default" : isVisited ? "secondary" : "outline"
                }
                title={summaryText}
                aria-pressed={isSelected}
                onClick={(e) => toggleMultiSelectState(stateId, e.shiftKey)}
                className={cn(
                  "h-7 gap-1 px-2",
                  isMatched && "ring-1 ring-primary",
                  isDimmed && "opacity-40",
                )}
              >
                <span>{formatStateLabel(stateId, doc, advancedMode)}</span>
                <span className="opacity-70">[{kindLabel}]</span>
                {isVisited && (
                  <>
                    <Route className="h-3 w-3" aria-hidden="true" />
                    <span className="sr-only">Visited</span>
                  </>
                )}
                {hits !== undefined && (
                  <span
                    className="px-0.5 text-[10px] tabular-nums"
                    aria-label={
                      hits === 0
                        ? staticallyUnreachableSet.has(stateId)
                          ? "Unreachable"
                          : "0 sampled"
                        : `${hits} hits`
                    }
                  >
                    {hits === 0
                      ? staticallyUnreachableSet.has(stateId)
                        ? "Unreachable"
                        : "0 sampled"
                      : hits}
                  </span>
                )}
              </Button>
            );
          })}
        </div>
      </details>

      <div
        ref={canvasContainerRef}
        className={cn(
          "relative w-full flex-1",
          fitContainer ? "min-h-0" : "min-h-[380px]",
        )}
      >
        <ReactFlowProvider>
          <ReactFlow<FlowCanvasNode>
            className="!absolute inset-0 bg-background [&_.react-flow__arrowhead]:text-muted-foreground [&_.react-flow__attribution]:bg-background [&_.react-flow__attribution_a]:text-muted-foreground [&_.react-flow__connection-path]:stroke-primary"
            nodes={nodes}
            edges={edges}
            nodeTypes={NODE_TYPES}
            edgeTypes={EDGE_TYPES}
            fitView
            fitViewOptions={FIT_VIEW_OPTIONS}
            minZoom={0.2}
            maxZoom={1.75}
            zoomOnScroll={false}
            preventScrolling={false}
            nodesDraggable={!readOnly && !canvasLocked}
            nodesConnectable={!readOnly && !canvasLocked}
            edgesReconnectable={!readOnly && !canvasLocked}
            deleteKeyCode={null}
            multiSelectionKeyCode="Shift"
            onNodesChange={handleNodesChange}
            onEdgesChange={handleEdgesChange}
            onConnect={handleConnect}
            defaultMarkerColor="currentColor"
            defaultEdgeOptions={DEFAULT_EDGE_OPTIONS}
          >
            <AutoFitHandler
              containerRef={canvasContainerRef}
              docId={doc.id}
              layoutVersion={layoutVersion}
              isVisible={isVisible}
            />
            <Panel
              position="top-left"
              className="rounded-md border border-border bg-card px-2 py-1 text-xs text-muted-foreground"
            >
              {readOnly || canvasLocked
                ? "Select a step to inspect it."
                : "Select a step to inspect it or drag it to change its position."}
            </Panel>
            <Panel
              position="bottom-right"
              className="m-3 flex flex-col items-end gap-2"
            >
              {showMinimap && (
                <MiniMap<FlowCanvasNode>
                  zoomable
                  pannable
                  position="bottom-right"
                  style={{
                    width: 160,
                    height: 92,
                    position: "static",
                    margin: 0,
                  }}
                  className="overflow-hidden rounded-md border border-border shadow-sm"
                  bgColor="hsl(var(--card))"
                  maskColor="hsl(var(--muted) / 0.75)"
                  maskStrokeColor="hsl(var(--border))"
                  nodeColor={(node) =>
                    node.selected
                      ? "hsl(var(--primary))"
                      : "hsl(var(--muted-foreground))"
                  }
                  nodeStrokeColor="hsl(var(--border))"
                />
              )}
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="h-8 w-8 bg-card shadow-sm"
                aria-label="Toggle minimap"
                title="Toggle minimap"
                aria-pressed={showMinimap}
                onClick={() => setShowMinimap((prev) => !prev)}
              >
                <MapIcon className="h-4 w-4" aria-hidden="true" />
              </Button>
            </Panel>
            <CanvasControls
              readOnly={readOnly}
              locked={canvasLocked}
              onToggleLock={() => setCanvasLocked((value) => !value)}
            />
            <Background gap={16} size={1} color="hsl(var(--border))" />
          </ReactFlow>
        </ReactFlowProvider>
      </div>
    </Card>
  );
}
