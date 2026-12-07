import * as React from "react";
import {
  type LogicDocument,
  detectFlowPatterns,
  resolveEffectiveView,
} from "../core";
import { getEligiblePatternViews } from "./patternViews";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";

export interface PatternViewBarProps {
  doc: LogicDocument;
  stateId?: string;
  sessionOverride?: string | null;
  onSelectSessionView: (viewId: string) => void;
  onSetDefaultView?: (viewId: string) => void;
  readOnly?: boolean;
  advancedMode?: boolean;
}

/** Shared inline view switcher used by both `<LogicStudio />` and `<LogicLiveViewer />`. */
export function PatternViewBar({
  doc,
  stateId,
  sessionOverride,
  onSelectSessionView,
  onSetDefaultView,
  readOnly = true,
  advancedMode = false,
}: PatternViewBarProps): React.JSX.Element | null {
  const detected = React.useMemo(() => detectFlowPatterns(doc), [doc]);
  const eligibleSpecs = React.useMemo(
    () => getEligiblePatternViews(doc, stateId, detected),
    [doc, stateId, detected],
  );

  if (eligibleSpecs.length <= 1) return null;

  const eligibleIds = new Set<string>(eligibleSpecs.map((s) => s.id));
  const resolved = resolveEffectiveView({
    doc,
    stateId,
    sessionOverride,
    detectedPatterns: detected,
    eligibleViewIds: eligibleIds,
  });

  const savedDefault = stateId
    ? doc.ui.stateViews?.[stateId]
    : doc.ui.preferredView;
  const canPersistDefault =
    !readOnly && Boolean(onSetDefaultView) && resolved.viewId !== savedDefault;

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 rounded-md border border-border/70 bg-muted/30 px-2.5 py-1.5"
      data-testid="pattern-view-bar"
    >
      <span className="mr-1 text-[11px] font-medium text-muted-foreground">
        View:
      </span>
      {eligibleSpecs.map((spec) => {
        const active = resolved.viewId === spec.id;
        return (
          <Button
            key={spec.id}
            type="button"
            size="sm"
            variant={active ? "secondary" : "ghost"}
            className="h-6 px-2 text-xs"
            aria-pressed={active}
            onClick={() => onSelectSessionView(spec.id)}
          >
            {advancedMode ? spec.label : spec.simpleLabel}
          </Button>
        );
      })}
      {canPersistDefault && onSetDefaultView ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="ml-auto h-6 px-2 text-[11px]"
          onClick={() => onSetDefaultView(resolved.viewId)}
        >
          Set as default view
        </Button>
      ) : null}
      {resolved.fallbackNotice ? (
        <Badge
          variant="outline"
          className="ml-auto text-[10px] text-muted-foreground"
        >
          {resolved.fallbackNotice}
        </Badge>
      ) : null}
    </div>
  );
}
