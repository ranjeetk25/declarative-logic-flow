import {
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  GitBranch,
  Info,
} from "lucide-react";
import * as React from "react";
import {
  type DecisionTreeNodeView,
  type ExecutionTrace,
  type LogicDocument,
  buildDecisionTreeModel,
  formatStateLabel,
} from "../core";
import { Alert, AlertDescription } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "./ui/card";
import { cn } from "./ui/cn";

export interface DecisionTreeLensProps {
  doc: LogicDocument;
  rootStateId?: string;
  trace?: ExecutionTrace;
  onSelectState?: (stateId: string) => void;
  advancedMode?: boolean;
}

function collectBranchPaths(
  node: DecisionTreeNodeView,
  pathKey: string,
  out: string[],
): void {
  if (node.edges.length === 0) return;
  out.push(pathKey);
  for (const edge of node.edges) {
    if (edge.child)
      collectBranchPaths(edge.child, `${pathKey}/${edge.id}`, out);
  }
}

function findDeepestActiveNode(
  node: DecisionTreeNodeView,
): DecisionTreeNodeView | null {
  if (!node.active) return null;
  for (const edge of node.edges) {
    if (edge.active && edge.child) {
      const deeper = findDeepestActiveNode(edge.child);
      if (deeper) return deeper;
    }
  }
  return node;
}

interface TreeBranchProps {
  doc: LogicDocument;
  node: DecisionTreeNodeView;
  pathKey: string;
  collapsed: ReadonlySet<string>;
  onToggle: (pathKey: string) => void;
  onFocusNode: (node: DecisionTreeNodeView) => void;
  onSelectState?: (stateId: string) => void;
  advancedMode: boolean;
}

function DecisionTreeBranch({
  doc,
  node,
  pathKey,
  collapsed,
  onToggle,
  onFocusNode,
  onSelectState,
  advancedMode,
}: TreeBranchProps): React.JSX.Element {
  const hasEdges = node.edges.length > 0;
  const isCollapsed = collapsed.has(pathKey);

  return (
    <div className="flex flex-col">
      <div
        className={cn(
          "flex items-center gap-1.5 rounded-md border px-2 py-1.5 text-xs transition-colors",
          node.active
            ? "border-primary/60 bg-primary/10 text-foreground"
            : "border-transparent hover:border-border hover:bg-muted/40",
        )}
        onMouseEnter={() => onFocusNode(node)}
        onFocus={() => onFocusNode(node)}
      >
        {hasEdges ? (
          <button
            type="button"
            onClick={() => onToggle(pathKey)}
            aria-label={
              isCollapsed ? `Expand ${node.label}` : `Collapse ${node.label}`
            }
            aria-expanded={!isCollapsed}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            {isCollapsed ? (
              <ChevronRight className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </button>
        ) : (
          <span className="h-5 w-5 shrink-0" />
        )}

        <button
          type="button"
          onClick={() => onSelectState?.(node.stateId)}
          disabled={!onSelectState}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2 text-left",
            onSelectState ? "cursor-pointer" : "cursor-default",
          )}
        >
          <span className="truncate font-medium text-foreground">
            {node.label}
          </span>
          <Badge
            variant={node.kind === "terminal" ? "outline" : "secondary"}
            className="shrink-0 px-1.5 py-0 text-[10px] font-normal"
          >
            {node.kind}
          </Badge>
          {advancedMode && (
            <span className="truncate font-mono text-[10px] text-muted-foreground">
              {node.stateId}
            </span>
          )}
        </button>

        {node.active && (
          <Badge variant="success" className="shrink-0 px-1.5 py-0 text-[10px]">
            Active
          </Badge>
        )}
      </div>

      {hasEdges && !isCollapsed && (
        <div className="ml-3.5 mt-1 flex flex-col gap-1 border-l border-border pl-3">
          {node.edges.map((edge) => {
            const childKey = `${pathKey}/${edge.id}`;
            return (
              <div key={childKey} className="flex flex-col gap-1">
                <div
                  className={cn(
                    "flex flex-wrap items-center gap-1.5 rounded px-1.5 py-0.5 text-[11px]",
                    edge.active
                      ? "bg-primary/10 text-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  <CornerDownRight
                    className={cn(
                      "h-3 w-3 shrink-0",
                      edge.active ? "text-primary" : "opacity-60",
                    )}
                  />
                  <Badge
                    variant={
                      edge.active
                        ? "default"
                        : edge.isDefault
                          ? "outline"
                          : "secondary"
                    }
                    className="max-w-full whitespace-normal px-1.5 py-0 font-mono text-[10px] font-normal"
                  >
                    {edge.conditionText}
                  </Badge>
                  {!edge.child && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                      →{" "}
                      <button
                        type="button"
                        onClick={() => onSelectState?.(edge.target)}
                        disabled={!onSelectState}
                        className={cn(
                          "font-medium text-foreground",
                          onSelectState && "underline-offset-2 hover:underline",
                        )}
                      >
                        {formatStateLabel(edge.target, doc)}
                      </button>
                      {advancedMode && (
                        <span className="font-mono text-[10px]">
                          ({edge.target})
                        </span>
                      )}
                    </span>
                  )}
                </div>
                {edge.child && (
                  <div className="pl-2">
                    <DecisionTreeBranch
                      doc={doc}
                      node={edge.child}
                      pathKey={childKey}
                      collapsed={collapsed}
                      onToggle={onToggle}
                      onFocusNode={onFocusNode}
                      onSelectState={onSelectState}
                      advancedMode={advancedMode}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Collapsible indented decision-tree outline with active path and ancestral condition strip. */
export function DecisionTreeLens({
  doc,
  rootStateId,
  trace,
  onSelectState,
  advancedMode = false,
}: DecisionTreeLensProps): React.JSX.Element {
  const effectiveRoot = rootStateId ?? doc.logic.initialState;
  const model = React.useMemo(
    () => buildDecisionTreeModel(doc, effectiveRoot, trace),
    [doc, effectiveRoot, trace],
  );
  const scopeKey = `${doc.id}:${effectiveRoot}`;
  const [viewState, setViewState] = React.useState<{
    scopeKey: string;
    collapsed: ReadonlySet<string>;
    focusedNode: DecisionTreeNodeView | null;
  }>(() => ({ scopeKey, collapsed: new Set(), focusedNode: null }));

  const collapsed =
    viewState.scopeKey === scopeKey ? viewState.collapsed : new Set<string>();
  const focusedNode =
    viewState.scopeKey === scopeKey ? viewState.focusedNode : null;

  if (!model.root) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-card p-8 text-center text-xs text-muted-foreground">
        <GitBranch className="h-5 w-5 opacity-60" />
        <p>No decision tree root state was found in this document.</p>
      </div>
    );
  }

  const root = model.root;
  const activeBannerNode = focusedNode ?? findDeepestActiveNode(root) ?? root;

  const handleToggle = (pathKey: string) => {
    setViewState((prev) => {
      const base =
        prev.scopeKey === scopeKey ? prev.collapsed : new Set<string>();
      const next = new Set(base);
      if (next.has(pathKey)) next.delete(pathKey);
      else next.add(pathKey);
      return {
        scopeKey,
        collapsed: next,
        focusedNode: prev.scopeKey === scopeKey ? prev.focusedNode : null,
      };
    });
  };

  const handleFocusNode = (node: DecisionTreeNodeView) => {
    setViewState((prev) => ({
      scopeKey,
      collapsed:
        prev.scopeKey === scopeKey ? prev.collapsed : new Set<string>(),
      focusedNode: node,
    }));
  };

  const handleExpandAll = () =>
    setViewState((prev) => ({
      scopeKey,
      collapsed: new Set(),
      focusedNode: prev.scopeKey === scopeKey ? prev.focusedNode : null,
    }));

  const handleCollapseAll = () => {
    const keys: string[] = [];
    collectBranchPaths(root, root.stateId, keys);
    setViewState((prev) => ({
      scopeKey,
      collapsed: new Set(keys.filter((k) => k !== root.stateId)),
      focusedNode: prev.scopeKey === scopeKey ? prev.focusedNode : null,
    }));
  };

  return (
    <div className="flex flex-col gap-3">
      {model.hasMergedBranches && (
        <Alert variant="info" className="py-2.5 text-xs">
          <Info className="h-4 w-4" />
          <AlertDescription className="text-xs">
            Some branches reconverge downstream; repeated targets are shown
            inline.
          </AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <GitBranch className="h-4 w-4 text-primary" />
              <CardTitle className="text-sm">Decision Tree</CardTitle>
              <Badge variant="secondary" className="text-[11px] tabular-nums">
                {model.nodeCount} node{model.nodeCount === 1 ? "" : "s"}
              </Badge>
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={handleExpandAll}
              >
                Expand all
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={handleCollapseAll}
              >
                Collapse all
              </Button>
            </div>
          </div>
          <CardDescription className="text-xs">
            Hover or focus any node to inspect its full ancestral condition
            path.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div
            className="flex flex-wrap items-center gap-1.5 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs"
            aria-live="polite"
          >
            <span className="font-semibold uppercase tracking-wide text-muted-foreground">
              Path:
            </span>
            {activeBannerNode.ancestralConditions.length > 0 ? (
              <span className="font-mono text-[11px] text-foreground">
                IF {activeBannerNode.ancestralConditions.join(" ∧ ")}
              </span>
            ) : (
              <span className="text-muted-foreground">Root entry</span>
            )}
            <span className="text-muted-foreground">→</span>
            <Badge variant="outline" className="text-[11px]">
              {activeBannerNode.label}
            </Badge>
          </div>
          <div className="overflow-x-auto">
            <DecisionTreeBranch
              doc={doc}
              node={root}
              pathKey={root.stateId}
              collapsed={collapsed}
              onToggle={handleToggle}
              onFocusNode={handleFocusNode}
              onSelectState={onSelectState}
              advancedMode={advancedMode}
            />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
