import {
  Activity,
  BarChart3,
  CheckCircle2,
  Clock,
  Database,
  Play,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import * as React from "react";
import {
  type BulkRunResult,
  type ParityCheckReport,
  runBulkSuite,
} from "../contract";
import {
  type ClockInput,
  type EvaluationResult,
  type FactCatalog,
  type FactSnapshot,
  type LeafTrace,
  type LogicDocument,
  type RowTrace,
  type RuleTrace,
  type StateTraceStep,
  evaluateFlow,
  extractFactManifest,
} from "../core";
import {
  type BulkStrategyOption,
  isForbiddenObjectKey,
  stripForbiddenKeys,
} from "./studioState";
import { traceEntryStatus } from "./tracePresentation";
import type { LogicStudioProps } from "./types";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import { cn } from "./ui/cn";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { SELECT_CLASS, Select } from "./ui/select";
import { Switch } from "./ui/switch";
import { Textarea } from "./ui/textarea";

const DEFAULT_PLAYGROUND_ISO = "2026-11-25T12:00:00.000Z";
const TIME_PRESET_DAYS = [-7, -4, 0, 4, 10] as const;
const TIMEZONE_OPTIONS = [
  "UTC",
  "Asia/Kolkata",
  "America/New_York",
  "Europe/London",
  "Asia/Singapore",
] as const;

// Shared SELECT_CLASS imported from ./ui/select

/** Shift an ISO instant by `deltaDays` (86,400,000 ms/day). */
export function shiftIsoByDays(anchorIso: string, deltaDays: number): string {
  const ms = Date.parse(anchorIso);
  const baseMs = Number.isNaN(ms) ? Date.parse(DEFAULT_PLAYGROUND_ISO) : ms;
  return new Date(baseMs + deltaDays * 86_400_000).toISOString();
}

function discoverEntityKeys(catalog: FactCatalog): string[] {
  const keys = new Set<string>();
  for (const src of Object.values(catalog.sources)) {
    if (src.entityIdKey) keys.add(src.entityIdKey);
    if (src.secondaryEntityIdKey) keys.add(src.secondaryEntityIdKey);
  }
  if (keys.size === 0) keys.add("profileId");
  return [...keys];
}

function LeafTraceRow({ leaf }: { leaf: LeafTrace }): React.JSX.Element {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded border px-2 py-1 text-[11px]",
        leaf.passed
          ? "border-emerald-500/30 bg-emerald-500/5"
          : "border-rose-500/30 bg-rose-500/5",
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {leaf.passed ? (
          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
        ) : (
          <XCircle className="h-3.5 w-3.5 text-rose-600" />
        )}
        <span className="font-mono font-medium">{leaf.fact}</span>
        <Badge variant="outline" className="px-1 py-0 text-[10px]">
          {leaf.op}
        </Badge>
        {leaf.expected !== undefined && (
          <span className="text-muted-foreground">
            expected {JSON.stringify(leaf.expected)}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2 font-mono text-[10px]">
        <span>actual: {JSON.stringify(leaf.actual ?? null)}</span>
        {leaf.detail && (
          <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
            {leaf.detail}
          </Badge>
        )}
      </div>
    </div>
  );
}

function TraceEntries({
  entries,
}: { entries: readonly (RowTrace | RuleTrace)[] }) {
  if (entries.length === 0) return null;

  return (
    <div className="flex flex-col gap-1.5">
      {entries.map((entry) => {
        const id = "ruleId" in entry ? entry.ruleId : entry.rowId;
        const leaves =
          "leafTraces" in entry ? entry.leafTraces : entry.cellTraces;
        return (
          <div
            key={id}
            className={cn(
              "rounded border p-2",
              entry.selected
                ? "border-emerald-500/50 bg-emerald-500/5"
                : entry.matched
                  ? "border-sky-500/40 bg-sky-500/5"
                  : "border-border bg-muted/10",
            )}
          >
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="font-mono font-semibold">{id}</span>
              {entry.label && (
                <span className="text-muted-foreground">({entry.label})</span>
              )}
              <Badge
                variant={
                  entry.selected
                    ? "success"
                    : entry.matched
                      ? "secondary"
                      : "outline"
                }
                className="px-1.5 py-0 text-[10px]"
              >
                {traceEntryStatus(entry)}
              </Badge>
            </div>
            {leaves.length > 0 && (
              <div className="mt-1 flex flex-col gap-1">
                {leaves.map((leaf, index) => (
                  <LeafTraceRow key={`${leaf.fact}-${index}`} leaf={leaf} />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function TraceSteps({ steps }: { steps: readonly StateTraceStep[] }) {
  return (
    <div className="flex flex-col gap-2">
      {steps.map((step, stepIdx) => (
        <details
          key={`${step.stateId}-${stepIdx}`}
          open
          className="rounded-md border border-border bg-card p-2"
        >
          <summary className="cursor-pointer text-xs font-semibold">
            <span className="font-mono">{step.stateId}</span> [{step.kind}]
            {step.matchedRuleId ? ` • matched: ${step.matchedRuleId}` : ""}
            {step.matchedRowIds?.length
              ? ` • rows: ${step.matchedRowIds.join(", ")}`
              : ""}
            {step.nextState ? ` -> ${step.nextState}` : ""}
            {step.usedStub ? " [stubbed]" : ""}
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            {!step.ruleTraces?.length && !!step.leafTraces?.length && (
              <div className="flex flex-col gap-1">
                {step.leafTraces.map((leaf, leafIdx) => (
                  <LeafTraceRow
                    key={`${leaf.fact}-${leaf.op}-${leafIdx}`}
                    leaf={leaf}
                  />
                ))}
              </div>
            )}
            <TraceEntries entries={step.ruleTraces ?? step.rowTraces ?? []} />
            {step.subflowTrace && (
              <details className="rounded-md border border-border p-2">
                <summary className="cursor-pointer text-xs font-medium">
                  Child flow {step.subflowTrace.flowId}
                </summary>
                <div className="mt-2">
                  <TraceSteps steps={step.subflowTrace.steps} />
                </div>
              </details>
            )}
          </div>
        </details>
      ))}
    </div>
  );
}

interface SnapshotSectionEditorProps {
  title: string;
  namespace: "db" | "req";
  factIds: readonly string[];
  data: Record<string, unknown>;
  catalog: FactCatalog;
  onChange: (next: Record<string, unknown>) => void;
}

function SnapshotSectionEditor({
  title,
  namespace,
  factIds,
  data,
  catalog,
  onChange,
}: SnapshotSectionEditorProps): React.JSX.Element {
  const id = React.useId();
  const serialized = React.useMemo(() => JSON.stringify(data, null, 2), [data]);
  const [rawJson, setRawJson] = React.useState(serialized);
  const [jsonError, setJsonError] = React.useState<string | null>(null);
  const focusedRef = React.useRef(false);
  const lastCommittedSerializedRef = React.useRef(serialized);

  React.useEffect(() => {
    if (
      focusedRef.current &&
      serialized === lastCommittedSerializedRef.current
    ) {
      return;
    }
    lastCommittedSerializedRef.current = serialized;
    setRawJson(serialized);
    setJsonError(null);
  }, [serialized]);

  const setFactVal = (factId: string, val: unknown) => {
    if (isForbiddenObjectKey(factId)) return;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (!isForbiddenObjectKey(k)) {
        next[k] = v;
      }
    }
    if (val === undefined) {
      delete next[factId];
    } else {
      next[factId] = val;
    }
    onChange(next);
  };

  const commitJsonText = (text: string, formatOnValid: boolean) => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        setJsonError("Must be a JSON object");
        return;
      }
      const sanitized = stripForbiddenKeys(parsed as Record<string, unknown>);
      const nextSerialized = JSON.stringify(sanitized, null, 2);
      lastCommittedSerializedRef.current = nextSerialized;
      setJsonError(null);
      if (formatOnValid) setRawJson(nextSerialized);
      onChange(sanitized);
    } catch (err) {
      setJsonError(err instanceof Error ? err.message : "Invalid JSON");
    }
  };

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border p-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold">{title}</span>
        {jsonError && (
          <span className="text-[10px] text-destructive">{jsonError}</span>
        )}
      </div>

      {factIds.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {factIds.map((factId) => {
            const def = catalog.facts[factId];
            const currentVal = Object.hasOwn(data, factId)
              ? data[factId]
              : undefined;
            const inputId = `${id}-${namespace}-${factId}`;
            const selectValue =
              currentVal === undefined
                ? "__omitted__"
                : currentVal === null
                  ? "__null__"
                  : String(currentVal);

            return (
              <div
                key={factId}
                className="flex flex-wrap items-center gap-1.5 text-xs"
              >
                <Label
                  htmlFor={inputId}
                  className="w-44 truncate font-mono text-[11px]"
                  title={factId}
                >
                  {def?.label ?? factId}
                </Label>
                {def?.allowedValues && def.allowedValues.length > 0 ? (
                  <Select
                    id={inputId}
                    value={selectValue}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v === "__omitted__") setFactVal(factId, undefined);
                      else if (v === "__null__") setFactVal(factId, null);
                      else setFactVal(factId, v);
                    }}
                    className={cn(SELECT_CLASS, "h-7 flex-1")}
                  >
                    <option value="__omitted__">&lt;omitted&gt;</option>
                    <option value="__null__">null</option>
                    {def.allowedValues.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label} ({opt.value})
                      </option>
                    ))}
                    {typeof currentVal === "string" &&
                      !def.allowedValues.some(
                        (opt) => opt.value === currentVal,
                      ) && <option value={currentVal}>{currentVal}</option>}
                  </Select>
                ) : def?.valueType === "boolean" ? (
                  <Select
                    id={inputId}
                    value={selectValue}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v === "__omitted__") setFactVal(factId, undefined);
                      else if (v === "__null__") setFactVal(factId, null);
                      else setFactVal(factId, v === "true");
                    }}
                    className={cn(SELECT_CLASS, "h-7 flex-1")}
                  >
                    <option value="__omitted__">&lt;omitted&gt;</option>
                    <option value="true">true</option>
                    <option value="false">false</option>
                    <option value="__null__">null</option>
                  </Select>
                ) : (
                  <Input
                    id={inputId}
                    type={def?.valueType === "number" ? "number" : "text"}
                    value={
                      currentVal === undefined
                        ? ""
                        : typeof currentVal === "string"
                          ? currentVal
                          : JSON.stringify(currentVal)
                    }
                    placeholder={
                      currentVal === undefined ? "<omitted>" : "value"
                    }
                    onChange={(e) => {
                      const raw = e.target.value;
                      if (raw === "") {
                        setFactVal(factId, undefined);
                      } else if (def?.valueType === "number") {
                        const n = Number(raw);
                        setFactVal(factId, Number.isFinite(n) ? n : raw);
                      } else {
                        setFactVal(factId, raw);
                      }
                    }}
                    className="h-7 flex-1 font-mono text-[11px]"
                  />
                )}
                {currentVal !== undefined && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-1.5 text-[10px]"
                    onClick={() => setFactVal(factId, undefined)}
                  >
                    omit
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <Textarea
        aria-label={`${title} JSON`}
        rows={3}
        value={rawJson}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onChange={(e) => {
          const text = e.target.value;
          setRawJson(text);
          commitJsonText(text, false);
        }}
        onBlur={(e) => {
          focusedRef.current = false;
          commitJsonText(e.target.value, true);
        }}
        className="font-mono text-[11px]"
      />
    </div>
  );
}

// ============================================================================
// Main PlaygroundDrawer Component
// ============================================================================

export interface PlaygroundDrawerProps {
  doc: LogicDocument;
  catalog: FactCatalog;
  subflows?: LogicStudioProps["subflows"];
  snapshot: FactSnapshot;
  onChangeSnapshot: (next: FactSnapshot) => void;
  evaluationResult: EvaluationResult | null;
  onEvaluationResult: (result: EvaluationResult) => void;
  bulkResult: BulkRunResult | null;
  onBulkResult: (result: BulkRunResult) => void;
  onSelectState?: (stateId: string) => void;
  onLoadRealSnapshot?: LogicStudioProps["onLoadRealSnapshot"];
  onVerifyApiParity?: LogicStudioProps["onVerifyApiParity"];
  className?: string;
}

/**
 * Interactive Playground & Bulk Test Coverage panel with time-travel clock,
 * `db`/`req` snapshot editors, trace inspector (`rowTraces`, `leafTraces`),
 * coverage heatmaps, and API parity checks.
 */
export function PlaygroundDrawer({
  doc,
  catalog,
  subflows,
  snapshot,
  onChangeSnapshot,
  evaluationResult,
  onEvaluationResult,
  bulkResult,
  onBulkResult,
  onSelectState,
  onLoadRealSnapshot,
  onVerifyApiParity,
  className,
}: PlaygroundDrawerProps): React.JSX.Element {
  const uid = React.useId();
  const [activeTab, setActiveTab] = React.useState<"playground" | "coverage">(
    "playground",
  );
  const [anchorIso, setAnchorIso] = React.useState(DEFAULT_PLAYGROUND_ISO);
  const [nowIso, setNowIso] = React.useState(DEFAULT_PLAYGROUND_ISO);
  const docDefaultTimezone = doc.timezone ?? catalog.defaultTimezone ?? "UTC";
  const [timezone, setTimezone] = React.useState(docDefaultTimezone);
  const prevDocTimezoneRef = React.useRef(docDefaultTimezone);
  React.useEffect(() => {
    if (prevDocTimezoneRef.current !== docDefaultTimezone) {
      prevDocTimezoneRef.current = docDefaultTimezone;
      setTimezone(docDefaultTimezone);
    }
  }, [docDefaultTimezone]);

  const [activeOffsetDays, setActiveOffsetDays] = React.useState<number | null>(
    0,
  );
  const [currentState, setCurrentState] = React.useState<string>("");
  React.useEffect(() => {
    if (currentState && !Object.hasOwn(doc.logic.states, currentState)) {
      setCurrentState("");
    }
  }, [currentState, doc.logic.states]);

  const [eventName, setEventName] = React.useState<string>("");
  const [allowStubs, setAllowStubs] = React.useState(true);

  const entityKeys = React.useMemo(
    () => discoverEntityKeys(catalog),
    [catalog],
  );
  const [entityIds, setEntityIds] = React.useState<Record<string, string>>(() =>
    Object.fromEntries(
      entityKeys.filter((k) => !isForbiddenObjectKey(k)).map((k) => [k, "1"]),
    ),
  );
  React.useEffect(() => {
    setEntityIds((prev) => {
      const next: Record<string, string> = {};
      let changed = Object.keys(prev).length !== entityKeys.length;
      for (const k of entityKeys) {
        if (isForbiddenObjectKey(k)) continue;
        if (Object.hasOwn(prev, k)) {
          next[k] = prev[k] ?? "1";
        } else {
          next[k] = "1";
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [entityKeys]);

  const [loadingSnapshot, setLoadingSnapshot] = React.useState(false);
  const [snapshotLoadError, setSnapshotLoadError] = React.useState<
    string | null
  >(null);

  const [strategy, setStrategy] = React.useState<BulkStrategyOption>("hybrid");
  const [bulkError, setBulkError] = React.useState<string | null>(null);
  const [parity, setParity] = React.useState<{
    logicHash: string;
    report?: ParityCheckReport;
    error?: string;
  } | null>(null);
  const [verifyingParity, setVerifyingParity] = React.useState(false);
  const currentParity =
    parity?.logicHash === doc.contract.logicHash ? parity : null;
  const parityReport = currentParity?.report;
  const parityError = currentParity?.error;

  const manifest = React.useMemo(
    () => extractFactManifest(doc, catalog),
    [doc, catalog],
  );

  const currentClock: ClockInput = React.useMemo(
    () => ({ nowIso, timezone }),
    [nowIso, timezone],
  );

  const handleRunEvaluation = () => {
    const res = evaluateFlow(
      doc,
      {
        snapshot,
        clock: currentClock,
        subflows,
        currentState: currentState || undefined,
        event: eventName.trim() || undefined,
        allowStubs,
      },
      catalog,
    );
    onEvaluationResult(res);
    setActiveTab("playground");
  };

  const handleRunBulk = () => {
    try {
      setBulkError(null);
      const res = runBulkSuite(doc, catalog, {
        strategy,
        anchorClock: currentClock,
      });
      onBulkResult(res);
      setActiveTab("coverage");
    } catch (err) {
      setBulkError(err instanceof Error ? err.message : String(err));
      setActiveTab("coverage");
    }
  };

  const handleLoadSnapshot = async () => {
    if (!onLoadRealSnapshot || loadingSnapshot) return;
    setLoadingSnapshot(true);
    setSnapshotLoadError(null);
    try {
      const coerced: Record<string, string | number> = {};
      for (const [k, raw] of Object.entries(entityIds)) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        coerced[k] = trimmed;
      }
      const loaded = await onLoadRealSnapshot(coerced);
      onChangeSnapshot(loaded);
    } catch (err) {
      setSnapshotLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingSnapshot(false);
    }
  };

  const handleVerifyParity = async () => {
    if (!onVerifyApiParity || verifyingParity) return;
    setVerifyingParity(true);
    setParity(null);
    const logicHash = doc.contract.logicHash;
    try {
      const report = await onVerifyApiParity(doc);
      setParity({ logicHash, report });
    } catch (err) {
      setParity({
        logicHash,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setVerifyingParity(false);
    }
  };

  const coverage = bulkResult?.coverage ?? null;
  const maxStateHit = coverage
    ? Math.max(1, ...Object.values(coverage.stateHits))
    : 1;
  const maxRowHit = coverage
    ? Math.max(1, ...Object.values(coverage.rowHits))
    : 1;

  return (
    <Card className={cn("overflow-hidden rounded-lg shadow-none", className)}>
      <CardHeader className="border-b border-border bg-muted/25 px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Activity className="h-4 w-4 text-muted-foreground" />
            <CardTitle className="text-sm">
              Playground &amp; Contract Coverage
            </CardTitle>
            <div
              role="tablist"
              aria-label="Test modes"
              className="flex flex-wrap items-center gap-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "playground"}
                onClick={() => setActiveTab("playground")}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-xs font-medium",
                  activeTab === "playground"
                    ? "border-border bg-background text-foreground shadow-sm"
                    : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                Time-Travel &amp; Trace
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "coverage"}
                onClick={() => setActiveTab("coverage")}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-xs font-medium",
                  activeTab === "coverage"
                    ? "border-border bg-background text-foreground shadow-sm"
                    : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                Bulk Test &amp; Coverage
                {coverage ? ` (${coverage.totalRuns})` : ""}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className="h-7 px-3 text-xs"
              onClick={handleRunEvaluation}
            >
              <Play className="mr-1 h-3.5 w-3.5" />
              Run Evaluation
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2.5 text-xs"
              onClick={handleRunBulk}
            >
              <BarChart3 className="mr-1 h-3.5 w-3.5" />
              Run Bulk Suite
            </Button>
            {onVerifyApiParity && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                disabled={verifyingParity}
                onClick={() => void handleVerifyParity()}
              >
                <ShieldCheck className="mr-1 h-3.5 w-3.5" />
                {verifyingParity ? "Verifying..." : "Verify API Parity"}
              </Button>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="p-3">
        {activeTab === "playground" ? (
          <div className="flex flex-col gap-4">
            {/* Time-Travel Clock Controls */}
            <div className="flex flex-wrap items-end gap-2 rounded-md border border-border bg-muted/20 p-2.5">
              <div className="flex flex-col gap-1">
                <Label
                  htmlFor={`${uid}-now-iso`}
                  className="flex items-center gap-1 text-[11px]"
                >
                  <Clock className="h-3 w-3" />
                  Clock nowIso
                </Label>
                <Input
                  id={`${uid}-now-iso`}
                  value={nowIso}
                  onChange={(e) => {
                    setNowIso(e.target.value);
                    setActiveOffsetDays(null);
                  }}
                  className="h-8 w-56 font-mono text-xs"
                />
              </div>

              <div className="flex flex-col gap-1">
                <Label htmlFor={`${uid}-tz`} className="text-[11px]">
                  Timezone
                </Label>
                <Select
                  id={`${uid}-tz`}
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  className={SELECT_CLASS}
                >
                  {TIMEZONE_OPTIONS.map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                  {!TIMEZONE_OPTIONS.some((t) => t === timezone) && (
                    <option value={timezone}>{timezone}</option>
                  )}
                </Select>
              </div>

              <div className="flex flex-wrap items-center gap-1">
                <span className="mr-1 text-[11px] text-muted-foreground">
                  Time-Travel:
                </span>
                {TIME_PRESET_DAYS.map((days) => {
                  const label = days > 0 ? `+${days}d` : `${days}d`;
                  return (
                    <Button
                      key={days}
                      type="button"
                      size="sm"
                      variant={
                        activeOffsetDays === days ? "default" : "outline"
                      }
                      className="h-7 px-2 text-xs"
                      onClick={() => {
                        setNowIso(shiftIsoByDays(anchorIso, days));
                        setActiveOffsetDays(days);
                      }}
                    >
                      {label}
                    </Button>
                  );
                })}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-[11px]"
                  onClick={() => {
                    setAnchorIso(nowIso);
                    setActiveOffsetDays(0);
                  }}
                >
                  Set Anchor
                </Button>
              </div>

              <div className="flex flex-wrap items-end gap-2 ml-auto">
                <div className="flex flex-col gap-1">
                  <Label htmlFor={`${uid}-cur-state`} className="text-[11px]">
                    currentState
                  </Label>
                  <Select
                    id={`${uid}-cur-state`}
                    value={currentState}
                    onChange={(e) => setCurrentState(e.target.value)}
                    className={SELECT_CLASS}
                  >
                    <option value="">
                      (initial: {doc.logic.initialState})
                    </option>
                    {Object.keys(doc.logic.states).map((sid) => (
                      <option key={sid} value={sid}>
                        {sid}
                      </option>
                    ))}
                  </Select>
                </div>

                <div className="flex flex-col gap-1">
                  <Label htmlFor={`${uid}-event`} className="text-[11px]">
                    event
                  </Label>
                  <Input
                    id={`${uid}-event`}
                    value={eventName}
                    placeholder="Optional step event"
                    onChange={(e) => setEventName(e.target.value)}
                    className="h-8 w-36 font-mono text-xs"
                  />
                </div>

                <div className="flex items-center gap-1 pb-1">
                  <Switch
                    aria-label="Allow subflow stubs"
                    checked={allowStubs}
                    onCheckedChange={setAllowStubs}
                  />
                  <span className="text-[11px] text-muted-foreground">
                    Stubs
                  </span>
                </div>
              </div>
            </div>

            {/* Load Real Snapshot Hook */}
            {onLoadRealSnapshot && (
              <div className="flex flex-wrap items-end gap-2 rounded-md border border-border bg-muted/15 p-2.5">
                <Database className="mb-1.5 h-4 w-4 text-muted-foreground" />
                {entityKeys.map((k) => (
                  <div key={k} className="flex flex-col gap-1">
                    <Label
                      htmlFor={`${uid}-ent-${k}`}
                      className="font-mono text-[11px]"
                    >
                      {k}
                    </Label>
                    <Input
                      id={`${uid}-ent-${k}`}
                      value={entityIds[k] ?? ""}
                      onChange={(e) => {
                        if (isForbiddenObjectKey(k)) return;
                        setEntityIds((prev) => ({
                          ...prev,
                          [k]: e.target.value,
                        }));
                      }}
                      className="h-7 w-28 font-mono text-xs"
                    />
                  </div>
                ))}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  disabled={loadingSnapshot}
                  onClick={() => void handleLoadSnapshot()}
                >
                  {loadingSnapshot ? "Loading..." : "Load Real Snapshot"}
                </Button>
                {snapshotLoadError && (
                  <span className="text-xs text-destructive">
                    {snapshotLoadError}
                  </span>
                )}
              </div>
            )}

            {/* DB & Request Snapshot Editors */}
            <div className="grid gap-3 md:grid-cols-2">
              <SnapshotSectionEditor
                title="DB Facts Snapshot (db)"
                namespace="db"
                factIds={manifest.dbFactIds}
                data={snapshot.db}
                catalog={catalog}
                onChange={(db) => onChangeSnapshot({ ...snapshot, db })}
              />
              <SnapshotSectionEditor
                title="Request Facts Snapshot (req)"
                namespace="req"
                factIds={manifest.reqFactIds}
                data={snapshot.req}
                catalog={catalog}
                onChange={(req) => onChangeSnapshot({ ...snapshot, req })}
              />
            </div>

            {/* Execution Result & Trace Inspector */}
            {evaluationResult ? (
              <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/10 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant={
                        evaluationResult.status === "completed"
                          ? "success"
                          : evaluationResult.status === "waiting_for_event"
                            ? "warning"
                            : "destructive"
                      }
                    >
                      {evaluationResult.status}
                    </Badge>
                    <span className="text-xs">
                      Final state{" "}
                      <strong title={evaluationResult.finalState}>
                        {doc.logic.states[evaluationResult.finalState]?.label ??
                          evaluationResult.finalState}
                      </strong>
                    </span>
                    {evaluationResult.exitPort !== null && (
                      <Badge variant="outline" className="font-mono text-xs">
                        exitPort: {evaluationResult.exitPort}
                      </Badge>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    {(() => {
                      const seen = new Map<string, number>();
                      return evaluationResult.trace.visitedStates.map(
                        (sid, idx) => {
                          const occurrence = (seen.get(sid) ?? 0) + 1;
                          seen.set(sid, occurrence);
                          const chipKey = `${sid}#${occurrence}`;
                          return (
                            <React.Fragment key={chipKey}>
                              {idx > 0 && (
                                <span className="text-xs text-muted-foreground">
                                  -&gt;
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => onSelectState?.(sid)}
                                title={sid}
                                className="rounded border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] hover:bg-emerald-500/20"
                              >
                                {doc.logic.states[sid]?.label ?? sid}
                              </button>
                            </React.Fragment>
                          );
                        },
                      );
                    })()}
                  </div>
                </div>

                {evaluationResult.trace.steps.some(
                  (step) => step.kind === "branch",
                ) && (
                  <ul className="grid gap-1 rounded-md border border-border bg-card px-3 py-2 text-xs">
                    {evaluationResult.trace.steps.map((step, index) => {
                      if (step.kind !== "branch") return null;
                      const selected = step.ruleTraces?.find(
                        (rule) => rule.selected,
                      );
                      return (
                        <li
                          key={`${step.stateId}:${index}`}
                          className="flex flex-wrap items-baseline gap-x-2"
                        >
                          <span className="text-muted-foreground">
                            {doc.logic.states[step.stateId]?.label ??
                              step.stateId}
                          </span>
                          <span className="font-medium">
                            {selected?.label ??
                              step.matchedRuleId ??
                              "Otherwise"}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}

                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span>
                    Evaluation clock{" "}
                    <span className="font-mono">
                      {evaluationResult.trace.clock.nowIso}
                    </span>
                    {" · "}
                    {evaluationResult.trace.clock.timezone}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-xs"
                    onClick={() => {
                      const {
                        nowIso: capturedNow,
                        timezone: capturedTimezone,
                      } = evaluationResult.trace.clock;
                      setNowIso(capturedNow);
                      setTimezone(capturedTimezone);
                      setAnchorIso(capturedNow);
                      setActiveOffsetDays(0);
                    }}
                  >
                    Use evaluation clock
                  </Button>
                </div>

                {evaluationResult.error && (
                  <div className="rounded border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
                    {evaluationResult.error}
                  </div>
                )}

                <div className="grid gap-2 md:grid-cols-2">
                  <div className="rounded border border-border bg-card p-2">
                    <div className="mb-1 text-[11px] font-semibold">
                      Outcome
                    </div>
                    <pre className="overflow-x-auto font-mono text-[11px]">
                      {JSON.stringify(evaluationResult.outcome, null, 2)}
                    </pre>
                  </div>
                  <details className="rounded border border-border bg-card p-2">
                    <summary className="cursor-pointer text-xs font-medium">
                      Effects ({evaluationResult.effects.length}) &amp; Derived
                    </summary>
                    <pre className="mt-1 overflow-x-auto font-mono text-[11px]">
                      {JSON.stringify(
                        {
                          effects: evaluationResult.effects,
                          derivedValues: evaluationResult.derivedValues,
                        },
                        null,
                        2,
                      )}
                    </pre>
                  </details>
                </div>

                <details className="rounded-md border border-border bg-card p-2">
                  <summary className="cursor-pointer text-xs font-medium">
                    Step-by-Step Execution Trace (
                    {evaluationResult.trace.steps.length} steps)
                  </summary>
                  <div className="mt-2">
                    <TraceSteps steps={evaluationResult.trace.steps} />
                  </div>
                </details>
              </div>
            ) : (
              <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                Click <strong>Run Evaluation</strong> to execute this flow
                against the snapshot and inspect leaf/row traces.
              </div>
            )}
          </div>
        ) : (
          /* Bulk Test & Coverage Panel */
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 p-2.5">
              <div className="flex items-center gap-2">
                <Label htmlFor={`${uid}-strategy`} className="text-xs">
                  Generator Strategy
                </Label>
                <Select
                  id={`${uid}-strategy`}
                  value={strategy}
                  onChange={(e) =>
                    setStrategy(e.target.value as BulkStrategyOption)
                  }
                  className={SELECT_CLASS}
                >
                  <option value="hybrid">hybrid (full)</option>
                  <option value="cartesian">cartesian</option>
                  <option value="pairwise">pairwise</option>
                  <option value="fuzz">fuzz</option>
                  <option value="dateBoundaries">dateBoundaries</option>
                </Select>
              </div>
              <Button
                type="button"
                size="sm"
                className="h-8 px-3 text-xs"
                onClick={handleRunBulk}
              >
                <BarChart3 className="mr-1 h-3.5 w-3.5" />
                Run Bulk Suite ({strategy})
              </Button>
            </div>

            {bulkError && (
              <div className="rounded border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
                {bulkError}
              </div>
            )}

            {coverage ? (
              <div className="flex flex-col gap-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="default">
                    Total Runs: {coverage.totalRuns}
                  </Badge>
                  <Badge
                    variant={
                      coverage.deadStates.length === 0 ? "success" : "warning"
                    }
                  >
                    Dead States: {coverage.deadStates.length}
                  </Badge>
                  <Badge
                    variant={
                      coverage.deadRows.length === 0 ? "success" : "warning"
                    }
                  >
                    Dead Rows: {coverage.deadRows.length}
                  </Badge>
                  {Object.entries(coverage.exitPortHits).map(
                    ([port, count]) => (
                      <Badge key={port} variant="outline" className="font-mono">
                        {port}: {count}
                      </Badge>
                    ),
                  )}
                </div>

                {/* State Hit Heatmap */}
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="flex flex-col gap-2 rounded-md border border-border p-3">
                    <div className="text-xs font-semibold">
                      State Coverage Heatmap
                    </div>
                    {Object.entries(coverage.stateHits).map(
                      ([stateId, hits]) => {
                        const pct = Math.round((hits / maxStateHit) * 100);
                        const isDead = coverage.deadStates.includes(stateId);
                        return (
                          <div key={stateId} className="flex flex-col gap-0.5">
                            <div className="flex items-center justify-between text-[11px]">
                              <button
                                type="button"
                                onClick={() => onSelectState?.(stateId)}
                                className="font-mono hover:underline"
                              >
                                {stateId}
                              </button>
                              <span
                                className={cn(
                                  isDead && "font-semibold text-amber-700",
                                )}
                              >
                                {hits} hits {isDead ? "(DEAD)" : ""}
                              </span>
                            </div>
                            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                              <div
                                className={cn(
                                  "h-full transition-all",
                                  isDead ? "bg-amber-500" : "bg-emerald-500",
                                )}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        );
                      },
                    )}
                  </div>

                  {/* Decision Table Row Hits & Near-Misses */}
                  <div className="flex flex-col gap-2 rounded-md border border-border p-3">
                    <div className="text-xs font-semibold">
                      Decision Row Hits &amp; Near-Misses
                    </div>
                    {Object.keys(coverage.rowHits).length === 0 ? (
                      <div className="text-xs text-muted-foreground">
                        No decision table rows in this flow.
                      </div>
                    ) : (
                      Object.entries(coverage.rowHits).map(([rowKey, hits]) => {
                        const near = coverage.rowNearMisses[rowKey] ?? 0;
                        const isDead = coverage.deadRows.includes(rowKey);
                        const pct = Math.round((hits / maxRowHit) * 100);
                        return (
                          <div key={rowKey} className="flex flex-col gap-0.5">
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="font-mono">{rowKey}</span>
                              <div className="flex items-center gap-1.5">
                                {near > 0 && (
                                  <Badge
                                    variant="warning"
                                    className="px-1.5 py-0 text-[10px]"
                                  >
                                    {near} near-miss
                                  </Badge>
                                )}
                                <span
                                  className={cn(
                                    isDead && "font-semibold text-amber-700",
                                  )}
                                >
                                  {hits} hits {isDead ? "(DEAD)" : ""}
                                </span>
                              </div>
                            </div>
                            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                              <div
                                className={cn(
                                  "h-full transition-all",
                                  isDead ? "bg-amber-500" : "bg-sky-500",
                                )}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                Click <strong>Run Bulk Suite</strong> to generate combinatorial,
                date-boundary, AST-seeded, and fuzz vectors and compute coverage
                heatmaps.
              </div>
            )}

            {/* API Parity Check Report */}
            {(parityReport || parityError) && (
              <div className="flex flex-col gap-2 rounded-md border border-border p-3">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold">
                    3-Tier API Parity Verification
                  </span>
                  {parityReport && (
                    <Badge
                      variant={parityReport.ok ? "success" : "destructive"}
                    >
                      {parityReport.ok
                        ? `PASS (${parityReport.checkedCount} vectors)`
                        : `MISMATCH (${parityReport.mismatches.length})`}
                    </Badge>
                  )}
                </div>
                {parityError && (
                  <div className="text-xs text-destructive">{parityError}</div>
                )}
                {parityReport && parityReport.mismatches.length > 0 && (
                  <div className="flex flex-col gap-1.5">
                    {parityReport.mismatches.map((mm) => (
                      <div
                        key={`${mm.vectorId}-${mm.tierA}-${mm.tierB}`}
                        className="rounded border border-destructive/30 bg-destructive/5 p-2 text-xs"
                      >
                        <div className="font-mono font-semibold">
                          {mm.vectorId} ({mm.tierA} vs {mm.tierB})
                        </div>
                        <ul className="list-disc pl-4 text-[11px]">
                          {mm.diffs.map((diff) => (
                            <li key={diff}>{diff}</li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
