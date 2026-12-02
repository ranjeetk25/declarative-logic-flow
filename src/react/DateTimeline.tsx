import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clock,
  X,
} from "lucide-react";
import * as React from "react";
import {
  type EvaluationResult,
  type FactCatalog,
  type FactSnapshot,
  type LogicDocument,
  calendarDateToDayNumber,
  parseToEpochMs,
  toCalendarDateString,
} from "../core";
import {
  formatShortCalendarDate,
  isClockSimulated,
  pluralize,
} from "./studioState";
import {
  type UnifiedStepRow,
  extractUnifiedStepRows,
  normalizeTimezoneForDisplay,
} from "./tracePresentation";
import type { LogicStudioProps } from "./types";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import { cn } from "./ui/cn";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";

export interface DateTimelineProps {
  doc: LogicDocument;
  catalog: FactCatalog;
  subflows?: LogicStudioProps["subflows"];
  snapshot: FactSnapshot;
  baselineSnapshot?: FactSnapshot | null;
  evaluationResult: EvaluationResult | null;
  baselineResult?: EvaluationResult | null;
  clock: { nowIso: string; timezone: string };
  hasInvalidInputs?: boolean;
  advancedMode?: boolean;
  onSelectStep?: (stateId: string, childFlowId?: string) => void;
  className?: string;
}

type TimelineZoom = "fit" | "twoWeek" | "month";

interface TimelineLane {
  row: UnifiedStepRow;
  baselineRow: UnifiedStepRow | null;
  anchorDay: number | null;
  anchorDateLabel: string | null;
  deadlineDay: number | null;
  deadlineDateLabel: string | null;
  baselineDay: number | null;
  baselineDateLabel: string | null;
}

interface PlacedMarker {
  id: string;
  kind: "anchor" | "deadline" | "baseline";
  day: number;
  pct: number;
  px: number;
  dateLabel: string;
  stackIndex: number;
}

const MS_PER_DAY = 86_400_000;
const CLOCK_COLLISION_PX = 36;
const TICK_MIN_GAP_PX = 54;
const MARKER_STACK_GAP_PX = 32;
const COMPACT_BREAKPOINT_PX = 700;
const LABEL_COL_WIDTH_PX = 208;

function dayNumberToShortLabel(dayNum: number): string {
  const isoDate = new Date(dayNum * MS_PER_DAY).toISOString().slice(0, 10);
  return formatShortCalendarDate(isoDate, "UTC") ?? isoDate;
}

function parseValueToDayNumber(
  value: unknown,
  timezone: string,
): { day: number; label: string } | null {
  if (value === null || value === undefined) return null;
  const epochMs = parseToEpochMs(value, timezone);
  if (epochMs === null) return null;
  const cal = toCalendarDateString(epochMs, timezone);
  const day = calendarDateToDayNumber(cal);
  if (day === null) return null;
  const label = formatShortCalendarDate(new Date(epochMs), timezone) ?? cal;
  return { day, label };
}

function chooseTickStep(spanDays: number): number {
  if (spanDays <= 10) return 1;
  if (spanDays <= 21) return 2;
  if (spanDays <= 35) return 5;
  if (spanDays <= 70) return 7;
  if (spanDays <= 140) return 14;
  return Math.max(14, Math.ceil(spanDays / 7));
}

/**
 * Horizontal swimlane timeline plotting input anchor dates (`○`) -> rule arithmetic
 * -> calculated deadlines (`●` / overdue `✕`), with a dedicated top Clock header,
 * ±36px label collision suppression, same-day vertical stacking, baseline ghost
 * comparison dots, and an automatic `< 700px` responsive `<Table />` fallback.
 */
export function DateTimeline({
  doc,
  catalog,
  subflows,
  snapshot,
  baselineSnapshot,
  evaluationResult,
  baselineResult,
  clock,
  hasInvalidInputs = false,
  advancedMode = false,
  onSelectStep,
  className,
}: DateTimelineProps): React.JSX.Element {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = React.useState<number | null>(
    null,
  );
  const [zoom, setZoom] = React.useState<TimelineZoom>("fit");
  const [panDays, setPanDays] = React.useState(0);
  const [hoveredLaneId, setHoveredLaneId] = React.useState<string | null>(null);

  React.useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 0) setContainerWidth(next);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const evalTz = normalizeTimezoneForDisplay(
    clock.timezone || doc.timezone || catalog.defaultTimezone,
  );
  const clockMs = parseToEpochMs(clock.nowIso, evalTz) ?? Date.now();
  const clockCal = toCalendarDateString(clockMs, evalTz);
  const clockDay =
    calendarDateToDayNumber(clockCal) ?? Math.floor(clockMs / MS_PER_DAY);
  const clockShort = formatShortCalendarDate(clock.nowIso, evalTz) ?? clockCal;
  const simulated = isClockSimulated(clock.nowIso, evalTz);

  const stepRows = React.useMemo(
    () =>
      hasInvalidInputs
        ? []
        : extractUnifiedStepRows({
            doc,
            catalog,
            subflows,
            snapshot,
            evaluationResult,
            clock,
          }),
    [
      hasInvalidInputs,
      doc,
      catalog,
      subflows,
      snapshot,
      evaluationResult,
      clock,
    ],
  );

  const baselineRows = React.useMemo(
    () =>
      hasInvalidInputs || !baselineResult
        ? []
        : extractUnifiedStepRows({
            doc,
            catalog,
            subflows,
            snapshot: baselineSnapshot ?? snapshot,
            evaluationResult: baselineResult,
            clock,
          }),
    [
      hasInvalidInputs,
      baselineResult,
      doc,
      catalog,
      subflows,
      baselineSnapshot,
      snapshot,
      clock,
    ],
  );

  const lanes = React.useMemo<TimelineLane[]>(() => {
    const out: TimelineLane[] = [];
    for (const row of stepRows) {
      const deadlineParsed = row.primaryIsDate
        ? parseValueToDayNumber(row.primaryValue, evalTz)
        : null;
      const anchorParsed = row.anchorLink?.anchorCalendarDay
        ? (() => {
            const d = calendarDateToDayNumber(row.anchorLink.anchorCalendarDay);
            if (d === null) return null;
            return {
              day: d,
              label: row.anchorLink.anchorShortDate ?? dayNumberToShortLabel(d),
            };
          })()
        : null;

      if (!deadlineParsed && !anchorParsed) continue;

      const baseRow =
        baselineRows.find(
          (b) =>
            b.stateId === row.stateId ||
            (row.primaryOutputKey !== null &&
              b.primaryOutputKey === row.primaryOutputKey),
        ) ?? null;
      const baseParsed =
        baseRow?.primaryIsDate && baseRow.primaryValue !== undefined
          ? parseValueToDayNumber(baseRow.primaryValue, evalTz)
          : null;
      const showBaseline =
        baseParsed !== null && baseParsed.day !== deadlineParsed?.day;

      out.push({
        row,
        baselineRow: showBaseline ? baseRow : null,
        anchorDay: anchorParsed?.day ?? null,
        anchorDateLabel: anchorParsed?.label ?? null,
        deadlineDay: deadlineParsed?.day ?? null,
        deadlineDateLabel: deadlineParsed?.label ?? null,
        baselineDay: showBaseline ? (baseParsed?.day ?? null) : null,
        baselineDateLabel: showBaseline ? (baseParsed?.label ?? null) : null,
      });
    }
    return out;
  }, [stepRows, baselineRows, evalTz]);

  const { minDay, maxDay } = React.useMemo(() => {
    const plottedDays: number[] = [];
    for (const lane of lanes) {
      if (lane.anchorDay !== null) plottedDays.push(lane.anchorDay);
      if (lane.deadlineDay !== null) plottedDays.push(lane.deadlineDay);
      if (lane.baselineDay !== null) plottedDays.push(lane.baselineDay);
    }

    if (zoom === "fit") {
      const allDays = [...plottedDays, clockDay];
      const rawMin = Math.min(...allDays);
      const rawMax = Math.max(...allDays);
      const span = Math.max(4, rawMax - rawMin);
      const pad = Math.max(2, Math.ceil(span * 0.08));
      return { minDay: rawMin - pad, maxDay: rawMax + pad };
    }

    const sorted = [...plottedDays].sort((a, b) => a - b);
    const medianDay =
      sorted.length > 0
        ? (sorted[Math.floor(sorted.length / 2)] ?? clockDay)
        : clockDay;
    const clockNearby = sorted.some((d) => Math.abs(d - clockDay) <= 14);
    const center = clockNearby || sorted.length === 0 ? clockDay : medianDay;

    if (zoom === "twoWeek") {
      return {
        minDay: center - 4 + panDays,
        maxDay: center + 10 + panDays,
      };
    }

    return {
      minDay: center - 7 + panDays,
      maxDay: center + 23 + panDays,
    };
  }, [lanes, clockDay, zoom, panDays]);

  const spanDays = Math.max(1, maxDay - minDay);
  const effectiveContainerWidth = containerWidth ?? 860;
  const trackWidthPx = Math.max(
    280,
    effectiveContainerWidth - LABEL_COL_WIDTH_PX - 32,
  );
  const isCompactTable =
    containerWidth !== null && containerWidth < COMPACT_BREAKPOINT_PX;

  const dayToPct = React.useCallback(
    (day: number) => ((day - minDay) / spanDays) * 100,
    [minDay, spanDays],
  );

  const clockInRange = clockDay >= minDay && clockDay <= maxDay;
  const clockPct = Math.max(0, Math.min(100, dayToPct(clockDay)));
  const clockPx = (clockPct / 100) * trackWidthPx;

  const axisTicks = React.useMemo(() => {
    const step = chooseTickStep(spanDays);
    const ticks: Array<{ day: number; label: string; pct: number }> = [];
    let lastAcceptedPx = Number.NEGATIVE_INFINITY;

    for (let day = minDay; day <= maxDay; day += step) {
      const pct = dayToPct(day);
      const px = (pct / 100) * trackWidthPx;
      if (clockInRange && Math.abs(px - clockPx) < CLOCK_COLLISION_PX) {
        continue;
      }
      if (px - lastAcceptedPx < TICK_MIN_GAP_PX) {
        continue;
      }
      if (px < 18 || px > trackWidthPx - 18) {
        continue;
      }
      lastAcceptedPx = px;
      ticks.push({
        day,
        label: dayNumberToShortLabel(day),
        pct,
      });
    }
    return ticks;
  }, [minDay, maxDay, spanDays, dayToPct, trackWidthPx, clockInRange, clockPx]);

  if (hasInvalidInputs) {
    return (
      <Card ref={containerRef} className={cn("shadow-none", className)}>
        <CardHeader className="border-b border-border bg-muted/20 px-3 py-2">
          <div className="flex items-center gap-2">
            <Calendar className="h-4 w-4 text-muted-foreground" />
            <CardTitle className="text-sm">Date Timeline</CardTitle>
          </div>
        </CardHeader>
        <CardContent className="p-3">
          <Alert variant="destructive">
            <CircleAlert aria-hidden="true" />
            <AlertTitle>Timeline paused</AlertTitle>
            <AlertDescription>
              Results hidden while inputs have errors — fix or reset the
              highlighted input(s) to plot dates.
            </AlertDescription>
          </Alert>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card ref={containerRef} className={cn("shadow-none", className)}>
      <CardHeader className="border-b border-border bg-muted/20 px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Calendar className="h-4 w-4 text-muted-foreground" />
            <CardTitle className="text-sm">Date Timeline</CardTitle>
            {lanes.length > 0 && (
              <Badge variant="secondary" className="text-[11px]">
                {pluralize(lanes.length, "date chain")}
              </Badge>
            )}
            {simulated && (
              <Badge variant="warning" className="text-[11px]">
                Simulated date: {clockShort}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {zoom !== "fit" && (
              <div className="flex items-center gap-0.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 w-7 p-0"
                  aria-label="Pan earlier"
                  onClick={() =>
                    setPanDays((p) => p - (zoom === "twoWeek" ? 7 : 14))
                  }
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 w-7 p-0"
                  aria-label="Pan later"
                  onClick={() =>
                    setPanDays((p) => p + (zoom === "twoWeek" ? 7 : 14))
                  }
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            )}

            <fieldset
              aria-label="Timeline zoom"
              className="m-0 inline-flex items-center rounded-md border border-border bg-background p-0.5"
            >
              {(
                [
                  { id: "fit", label: "Fit" },
                  { id: "twoWeek", label: "2-Week" },
                  { id: "month", label: "Month" },
                ] as const
              ).map((opt) => (
                <Button
                  key={opt.id}
                  type="button"
                  size="sm"
                  variant={zoom === opt.id ? "default" : "ghost"}
                  className="h-6 px-2 text-[11px] shadow-none"
                  onClick={() => {
                    setZoom(opt.id);
                    setPanDays(0);
                  }}
                >
                  {opt.label}
                </Button>
              ))}
            </fieldset>
          </div>
        </div>
      </CardHeader>

      <CardContent className="p-3">
        {lanes.length === 0 ? (
          <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
            {evaluationResult
              ? "No date outputs or anchor dates were produced for the current inputs."
              : "Run an evaluation to plot anchor dates and calculated dates on the timeline."}
          </div>
        ) : isCompactTable ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="h-8 text-xs">Step</TableHead>
                <TableHead className="h-8 text-xs">Anchor</TableHead>
                <TableHead className="h-8 text-xs">Rule / Offset</TableHead>
                <TableHead className="h-8 text-xs">Calculated Date</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lanes.map((lane) => {
                const isOverdue = lane.row.countdown?.isOverdue ?? false;
                return (
                  <TableRow key={lane.row.stateId}>
                    <TableCell className="py-2 text-xs font-medium">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-auto px-1 py-0.5 text-left text-xs font-medium"
                        onClick={() =>
                          onSelectStep?.(lane.row.stateId, lane.row.childFlowId)
                        }
                      >
                        {lane.row.stepLabel}
                      </Button>
                    </TableCell>
                    <TableCell className="py-2 text-xs text-muted-foreground">
                      {lane.anchorDateLabel ? (
                        <span>
                          {lane.anchorDateLabel}
                          {lane.row.anchorLink
                            ? ` (${lane.row.anchorLink.anchorLabel})`
                            : ""}
                        </span>
                      ) : (
                        "—"
                      )}
                    </TableCell>
                    <TableCell className="py-2 text-xs text-muted-foreground">
                      {lane.row.anchorLink?.connectorLabel ??
                        lane.row.matchedRuleLabel}
                    </TableCell>
                    <TableCell className="py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={cn(
                            "font-semibold",
                            isOverdue && "text-destructive",
                          )}
                        >
                          {lane.deadlineDateLabel ??
                            lane.row.formattedPrimaryValue}
                        </span>
                        {lane.row.countdown && (
                          <Badge
                            variant={
                              isOverdue
                                ? "destructive"
                                : lane.row.countdown.isDueToday
                                  ? "default"
                                  : "secondary"
                            }
                            className="px-1.5 py-0 text-[10px]"
                          >
                            {lane.row.countdown.relativeLabel}
                          </Badge>
                        )}
                        {lane.baselineDateLabel && (
                          <span className="text-[11px] text-muted-foreground">
                            (was {lane.baselineDateLabel})
                          </span>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        ) : (
          <div className="flex flex-col">
            {/* Dedicated Top Clock & Axis Header Band */}
            <div className="flex items-stretch border-b border-border pb-1.5">
              <div className="flex w-52 shrink-0 items-end pr-3 text-[11px] font-medium text-muted-foreground">
                Step / Output
              </div>
              <div className="relative h-12 flex-1">
                {/* Clock Header Pill (Top Band) */}
                {clockInRange ? (
                  <div
                    className="absolute top-0 z-10 -translate-x-1/2"
                    style={{
                      left: `${Math.max(8, Math.min(92, clockPct))}%`,
                    }}
                  >
                    <Badge
                      variant={simulated ? "warning" : "default"}
                      className="flex items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[10px] shadow-sm"
                    >
                      <Clock className="h-2.5 w-2.5" aria-hidden="true" />
                      {simulated
                        ? `Simulated · ${clockShort}`
                        : `Today · ${clockShort}`}
                    </Badge>
                  </div>
                ) : (
                  <div className="absolute right-0 top-0 z-10">
                    <Badge
                      variant={simulated ? "warning" : "outline"}
                      className="px-1.5 py-0 text-[10px]"
                    >
                      {clockDay < minDay ? "← " : ""}
                      {simulated
                        ? `Simulated ${clockShort}`
                        : `Today ${clockShort}`}
                      {clockDay > maxDay ? " →" : ""}
                    </Badge>
                  </div>
                )}

                {/* Non-colliding Date Ticks (Bottom Band) */}
                {axisTicks.map((tick) => (
                  <div
                    key={tick.day}
                    className="absolute bottom-0 -translate-x-1/2 whitespace-nowrap text-[10px] text-muted-foreground"
                    style={{ left: `${tick.pct}%` }}
                  >
                    {tick.label}
                  </div>
                ))}
              </div>
            </div>

            {/* Swimlane Rows */}
            <div className="divide-y divide-border">
              {lanes.map((lane) => {
                const isOverdue = lane.row.countdown?.isOverdue ?? false;
                const isDueToday = lane.row.countdown?.isDueToday ?? false;
                const isHovered = hoveredLaneId === lane.row.stateId;

                const rawMarkers: Array<{
                  id: string;
                  kind: PlacedMarker["kind"];
                  day: number;
                  dateLabel: string;
                }> = [];
                if (
                  lane.anchorDay !== null &&
                  lane.anchorDateLabel &&
                  lane.anchorDay >= minDay &&
                  lane.anchorDay <= maxDay
                ) {
                  rawMarkers.push({
                    id: `${lane.row.stateId}-anchor`,
                    kind: "anchor",
                    day: lane.anchorDay,
                    dateLabel: lane.anchorDateLabel,
                  });
                }
                if (
                  lane.baselineDay !== null &&
                  lane.baselineDateLabel &&
                  lane.baselineDay >= minDay &&
                  lane.baselineDay <= maxDay
                ) {
                  rawMarkers.push({
                    id: `${lane.row.stateId}-baseline`,
                    kind: "baseline",
                    day: lane.baselineDay,
                    dateLabel: lane.baselineDateLabel,
                  });
                }
                if (
                  lane.deadlineDay !== null &&
                  lane.deadlineDateLabel &&
                  lane.deadlineDay >= minDay &&
                  lane.deadlineDay <= maxDay
                ) {
                  rawMarkers.push({
                    id: `${lane.row.stateId}-deadline`,
                    kind: "deadline",
                    day: lane.deadlineDay,
                    dateLabel: lane.deadlineDateLabel,
                  });
                }

                // Assign same-day / near-pixel vertical stack lanes cleanly
                const placedMarkers: PlacedMarker[] = [];
                for (const m of rawMarkers) {
                  const pct = Math.max(2, Math.min(98, dayToPct(m.day)));
                  const px = (pct / 100) * trackWidthPx;
                  let stackIndex = 0;
                  while (
                    placedMarkers.some(
                      (other) =>
                        other.stackIndex === stackIndex &&
                        Math.abs(other.px - px) < MARKER_STACK_GAP_PX,
                    )
                  ) {
                    stackIndex++;
                  }
                  placedMarkers.push({
                    ...m,
                    pct,
                    px,
                    stackIndex,
                  });
                }

                const maxStack = placedMarkers.reduce(
                  (max, m) => Math.max(max, m.stackIndex),
                  0,
                );
                const rowMinHeight = 52 + maxStack * 18;

                const anchorMarker = placedMarkers.find(
                  (m) => m.kind === "anchor",
                );
                const deadlineMarker = placedMarkers.find(
                  (m) => m.kind === "deadline",
                );
                const connectorLeft =
                  anchorMarker && deadlineMarker
                    ? Math.min(anchorMarker.pct, deadlineMarker.pct)
                    : null;
                const connectorWidth =
                  anchorMarker && deadlineMarker
                    ? Math.abs(deadlineMarker.pct - anchorMarker.pct)
                    : 0;
                const connectorWidthPx = (connectorWidth / 100) * trackWidthPx;

                return (
                  <div
                    key={lane.row.stateId}
                    className="relative flex items-center py-1.5 transition-colors hover:bg-muted/25"
                    style={{ minHeight: `${rowMinHeight}px` }}
                    onMouseEnter={() => setHoveredLaneId(lane.row.stateId)}
                    onMouseLeave={() =>
                      setHoveredLaneId((prev) =>
                        prev === lane.row.stateId ? null : prev,
                      )
                    }
                  >
                    {/* Left Step Column */}
                    <div className="flex w-52 shrink-0 flex-col gap-0.5 pr-3">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-auto justify-start px-1 py-0.5 text-left text-xs font-medium"
                        onClick={() =>
                          onSelectStep?.(lane.row.stateId, lane.row.childFlowId)
                        }
                      >
                        <span className="truncate">{lane.row.stepLabel}</span>
                      </Button>
                      <div className="flex flex-wrap items-center gap-1 px-1">
                        {lane.row.countdown && (
                          <Badge
                            variant={
                              isOverdue
                                ? "destructive"
                                : isDueToday
                                  ? "default"
                                  : "outline"
                            }
                            className="px-1.5 py-0 text-[10px]"
                          >
                            {lane.row.countdown.relativeLabel}
                          </Badge>
                        )}
                        {advancedMode && lane.row.matchedRuleCode && (
                          <span className="truncate font-mono text-[10px] text-muted-foreground">
                            {lane.row.matchedRuleCode}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Right Horizontal Swimlane Track */}
                    <div
                      className="relative flex-1 self-stretch"
                      style={{ minHeight: `${rowMinHeight - 12}px` }}
                    >
                      {/* Vertical Clock Hairline */}
                      {clockInRange && (
                        <div
                          aria-hidden="true"
                          className="pointer-events-none absolute bottom-0 top-0 z-0 border-l border-dashed border-primary/50"
                          style={{ left: `${clockPct}%` }}
                        />
                      )}

                      {/* Horizontal Base Track */}
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute left-0 right-0 top-4 h-px bg-border/60"
                      />

                      {/* Anchor -> Deadline Connector */}
                      {connectorLeft !== null && connectorWidth > 0 && (
                        <div
                          aria-hidden="true"
                          className="pointer-events-none absolute top-[15px] h-0.5 bg-primary/45"
                          style={{
                            left: `${connectorLeft}%`,
                            width: `${connectorWidth}%`,
                          }}
                        >
                          {lane.row.anchorLink?.connectorLabel &&
                            connectorWidthPx >= 46 && (
                              <span className="absolute -top-4 left-1/2 -translate-x-1/2 whitespace-nowrap rounded bg-muted px-1 py-0 text-[10px] text-muted-foreground">
                                {lane.row.anchorLink.connectorLabel}
                              </span>
                            )}
                        </div>
                      )}

                      {/* Plotted Markers */}
                      {placedMarkers.map((marker) => {
                        const topOffset = 10 + marker.stackIndex * 18;
                        return (
                          <Button
                            key={marker.id}
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`${lane.row.stepLabel} ${marker.kind} ${marker.dateLabel}`}
                            className="absolute z-10 h-auto -translate-x-1/2 flex-col items-center gap-0.5 p-0 hover:bg-transparent"
                            style={{
                              left: `${marker.pct}%`,
                              top: `${topOffset - 4}px`,
                            }}
                            onClick={() =>
                              onSelectStep?.(
                                lane.row.stateId,
                                lane.row.childFlowId,
                              )
                            }
                          >
                            {marker.kind === "anchor" ? (
                              <span className="block h-3 w-3 rounded-full border-2 border-muted-foreground bg-background" />
                            ) : marker.kind === "baseline" ? (
                              <span className="block h-3 w-3 rounded-full border-2 border-dashed border-muted-foreground/70 bg-background/90" />
                            ) : isOverdue ? (
                              <span className="flex h-4 w-4 items-center justify-center rounded-full bg-destructive text-destructive-foreground shadow-sm">
                                <X className="h-2.5 w-2.5" aria-hidden="true" />
                              </span>
                            ) : (
                              <span
                                className={cn(
                                  "block h-3.5 w-3.5 rounded-full bg-primary shadow-sm",
                                  isDueToday && "ring-2 ring-primary/35",
                                )}
                              />
                            )}
                            <span
                              className={cn(
                                "whitespace-nowrap text-[10px] leading-none",
                                marker.kind === "deadline"
                                  ? isOverdue
                                    ? "font-semibold text-destructive"
                                    : "font-semibold text-foreground"
                                  : "text-muted-foreground",
                              )}
                            >
                              {marker.kind === "baseline"
                                ? `was ${marker.dateLabel}`
                                : marker.dateLabel}
                            </span>
                          </Button>
                        );
                      })}

                      {/* Off-range edge indicators when zoomed */}
                      {lane.deadlineDay !== null &&
                        lane.deadlineDay < minDay && (
                          <Badge
                            variant="outline"
                            className="absolute left-0 top-1 px-1.5 py-0 text-[10px]"
                          >
                            ← {lane.deadlineDateLabel}
                          </Badge>
                        )}
                      {lane.deadlineDay !== null &&
                        lane.deadlineDay > maxDay && (
                          <Badge
                            variant="outline"
                            className="absolute right-0 top-1 px-1.5 py-0 text-[10px]"
                          >
                            {lane.deadlineDateLabel} →
                          </Badge>
                        )}

                      {/* Hover Explanation Card */}
                      {isHovered && (
                        <div className="pointer-events-none absolute right-2 top-full z-20 mt-1 w-72 rounded-md border border-border bg-popover p-2.5 text-xs text-popover-foreground shadow-md">
                          <div className="font-semibold">
                            {lane.row.stepLabel}
                          </div>
                          {lane.row.primaryOutputLabel && (
                            <div className="text-[11px] text-muted-foreground">
                              {lane.row.primaryOutputLabel}:{" "}
                              <span className="font-medium text-foreground">
                                {lane.row.formattedPrimaryValue}
                              </span>
                            </div>
                          )}
                          <div className="mt-1 text-[11px]">
                            Rule: {lane.row.matchedRuleLabel}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            {lane.row.whySummary}
                          </div>
                          {lane.baselineDateLabel && (
                            <div className="mt-1 text-[11px] text-muted-foreground">
                              Baseline: {lane.baselineDateLabel} →{" "}
                              {lane.deadlineDateLabel}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Compact Legend */}
            <div className="mt-2 flex flex-wrap items-center gap-4 border-t border-border pt-2 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-2.5 rounded-full border-2 border-muted-foreground bg-background" />
                Anchor date
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-2.5 rounded-full bg-primary" />
                Calculated date
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-destructive text-destructive-foreground">
                  <X className="h-2 w-2" aria-hidden="true" />
                </span>
                Overdue
              </span>
              {baselineResult && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-2.5 rounded-full border-2 border-dashed border-muted-foreground/70 bg-background" />
                  Baseline comparison
                </span>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
