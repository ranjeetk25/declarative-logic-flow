import {
  CircleAlert,
  CircleCheck,
  Clock3,
  Info,
  LoaderCircle,
  RotateCcw,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import * as React from "react";
import { generateExampleSnapshot } from "../contract";
import {
  type FactSnapshot,
  createShareableLogicDocument,
  describeRuleAssignments,
  detectFlowPatterns,
  extractCompositeFactManifest,
  extractFactManifest,
  formatFactLabel,
  humanizeIdentifier,
  parseToEpochMs,
  redactExecutionTrace,
  redactStaticDiagnostics,
  resolveEffectiveView,
  summarizeFlowContract,
  toCalendarDateString,
} from "../core";
import type { FactCatalog, FactDef } from "../core/catalog";
import { isSensitiveFact } from "../core/catalog";
import type { OutputFieldSummary, explainLogicDocument } from "../core/explain";
import { hasFlowCapability } from "../core/ports";
import type {
  EntitySearchResult,
  ExecutionReceipt,
  FlowAuditEntry,
  FlowCapability,
  LiveFlowRecord,
} from "../core/ports";
import type {
  EvaluationInput,
  EvaluationResult,
  ExecutionTrace,
  LeafTrace,
  LogicDocument,
  StaticDiagnostic,
} from "../core/types";
import { DateTimeline } from "./DateTimeline";
import { DecisionTreeLens } from "./DecisionTreeLens";
import { FlowCanvas } from "./FlowCanvas";
import { FlowComposition } from "./FlowComposition";
import { FlowPurpose } from "./FlowPurpose";
import { LifecycleMatrixLens } from "./LifecycleMatrixLens";
import {
  OutcomeChainEditor,
  type OutcomeChainEditorProps,
  OutcomeChainJourneyBanner,
} from "./OutcomeChainEditor";
import { PatternViewBar } from "./PatternViewBar";
import { PivotGrid2DLens } from "./PivotGrid2DLens";
import { UnifiedStepOutcomeTable } from "./PlaygroundDrawer";
import { ScorecardLens } from "./ScorecardLens";
import { WaterfallAndFunnelLens } from "./WaterfallAndFunnelLens";
import {
  formatExitPortLabel,
  formatOutputLabel,
  formatStateLabel,
} from "./displayLabels";
import {
  getEligiblePatternViews,
  readSessionViewOverride,
  writeSessionViewOverride,
} from "./patternViews";
import {
  encodeStudioHashUrl,
  formatDeadlineCountdown,
  formatShortCalendarDate,
  getRealTodayClock,
  isClockSimulated,
  pluralize,
  stripForbiddenKeys,
} from "./studioState";
import {
  type FactValidationIssue,
  extractUnifiedStepRows,
  formatEvaluationErrorMessage,
  formatFactDisplayValue,
  formatOutcomeDisplayValue,
  isStrictValidNumberInput,
  normalizeTimezoneForDisplay,
  resolveSnapshotFactEntry,
  traceEntryStatus,
  validateFactInputs,
  writeSnapshotFactValue,
} from "./tracePresentation";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "./ui/accordion";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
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
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Select } from "./ui/select";
import { Switch } from "./ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";
import { Textarea } from "./ui/textarea";

export interface LogicLiveDetail {
  live: LiveFlowRecord;
  document: LogicDocument | null;
  subflows?: EvaluationInput["subflows"];
  explanation: ReturnType<typeof explainLogicDocument> | null;
  diagnostics: readonly StaticDiagnostic[];
  mermaid?: string | null;
}

export interface LogicLiveViewerProps {
  flows: readonly LiveFlowRecord[];
  catalog: FactCatalog;
  onLoadFlow: (flowId: string) => Promise<LogicLiveDetail>;
  onDryRun: (
    flowId: string,
    input: { target: "active"; entityIds: Record<string, string> },
  ) => Promise<EvaluationResult>;
  initialFlowId?: string;
  onSelectFlow?: (flowId: string) => void;
  capability?: FlowCapability;
  onWhatIf?: (
    flowId: string,
    input: {
      snapshot: { db: Record<string, unknown>; req: Record<string, unknown> };
      currentState?: string;
      event?: string;
    },
  ) => Promise<EvaluationResult>;
  searchEntities?: (query: string) => Promise<readonly EntitySearchResult[]>;
  receipts?: readonly ExecutionReceipt[];
  audit?: readonly FlowAuditEntry[];
  /** Default view complexity mode. Defaults to false (Simple mode for ops/product users). */
  defaultAdvancedMode?: boolean;
  advancedMode?: boolean;
  onAdvancedModeChange?: (advanced: boolean) => void;
  className?: string;
}

interface OutcomeDisplayEntry {
  key: string;
  label: string;
  value: unknown;
  legacyNote?: string;
}

const UNSET_SELECT_VALUE = "__unset__";

const bindingLabels: Record<LiveFlowRecord["bindingStatus"], string> = {
  db_active: "Published version",
  builtin_default: "Built-in default",
  legacy_fallback: "Legacy fallback",
  orphaned: "Unwired flow",
};

const resultStatuses = {
  completed: { label: "Completed", variant: "success", Icon: CircleCheck },
  waiting_for_event: {
    label: "Waiting for event",
    variant: "info",
    Icon: Clock3,
  },
  error: { label: "Failed", variant: "destructive", Icon: CircleAlert },
} as const;

function labelForKey(key: string): string {
  const clean = humanizeIdentifier(key);
  return clean || key;
}

function entityKeys(document: LogicDocument, catalog: FactCatalog): string[] {
  const manifest = extractFactManifest(document, catalog);
  const sourceIds = new Set(
    manifest.dbFactIds.map((id) => catalog.facts[id]?.sourceId),
  );
  return [
    ...new Set(
      Object.values(catalog.sources)
        .filter(
          (source) =>
            manifest.subflowRefs.length > 0 || sourceIds.has(source.id),
        )
        .flatMap((source) =>
          source.secondaryEntityIdKey
            ? [source.entityIdKey, source.secondaryEntityIdKey]
            : [source.entityIdKey],
        ),
    ),
  ];
}

function toDateInputValue(value: unknown, timezone: string): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const tz = normalizeTimezoneForDisplay(timezone);
  const ms = parseToEpochMs(value, tz);
  if (ms === null) return "";
  return toCalendarDateString(ms, tz);
}

function dateInputValueToIso(dateStr: string, timezone: string): string | null {
  const trimmed = dateStr.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const tz = normalizeTimezoneForDisplay(timezone);
  const ms = parseToEpochMs(`${trimmed}T12:00:00`, tz);
  if (ms === null) return null;
  return new Date(ms).toISOString();
}

function inferPrimaryOutcomeNoun(
  outputs: readonly OutputFieldSummary[],
  hasDateValues: boolean,
): string {
  if (outputs.length > 0 && outputs.every((o) => o.valueType === "date")) {
    const mentionsDeadline = outputs.some(
      (o) => /deadline/i.test(o.key) || /deadline/i.test(o.label),
    );
    return mentionsDeadline ? "deadline" : "date";
  }
  if (hasDateValues && outputs.length === 0) {
    return "date";
  }
  return "output";
}

function parseSnapshotJsonInput(raw: string): {
  snapshot?: { db: Record<string, unknown>; req: Record<string, unknown> };
  error?: string;
} {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      !("db" in parsed) ||
      !("req" in parsed)
    ) {
      return { error: "Provide db and req objects." };
    }
    const candidate = parsed as { db: unknown; req: unknown };
    if (
      !candidate.db ||
      typeof candidate.db !== "object" ||
      Array.isArray(candidate.db) ||
      !candidate.req ||
      typeof candidate.req !== "object" ||
      Array.isArray(candidate.req)
    ) {
      return { error: "Provide db and req objects." };
    }
    return {
      snapshot: {
        db: stripForbiddenKeys(candidate.db as Record<string, unknown>),
        req: stripForbiddenKeys(candidate.req as Record<string, unknown>),
      },
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Invalid JSON" };
  }
}

function TraceFacts({
  facts,
  catalog,
  timezone,
  advancedMode,
}: {
  facts: readonly LeafTrace[];
  catalog: FactCatalog;
  timezone: string;
  advancedMode: boolean;
}) {
  return (
    <div className="rounded-md border border-border">
      <Table className="table-fixed text-xs" aria-label="Evaluated inputs">
        <TableHeader>
          <TableRow>
            <TableHead scope="col" className="h-8">
              Input
            </TableHead>
            <TableHead scope="col" className="h-8">
              Actual
            </TableHead>
            <TableHead scope="col" className="h-8">
              Expected
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {facts.map((leaf, index) => (
            <TableRow key={`${leaf.fact}:${index}`}>
              <TableHead
                scope="row"
                className="h-auto whitespace-normal py-2 align-top text-foreground"
              >
                <span className="block break-words">
                  {formatFactLabel(leaf.fact, catalog)}
                </span>
                {advancedMode && (
                  <span className="block break-all font-mono text-[10px] font-normal text-muted-foreground">
                    {leaf.fact}
                  </span>
                )}
                <span className="text-muted-foreground">
                  {leaf.passed ? "Matched" : "Did not match"}
                </span>
                {leaf.detail && (
                  <span className="block break-words font-normal text-muted-foreground">
                    {leaf.detail}
                  </span>
                )}
              </TableHead>
              <TableCell className="whitespace-normal break-words align-top">
                {formatFactDisplayValue(
                  leaf.actual,
                  leaf.fact,
                  catalog,
                  timezone,
                )}
              </TableCell>
              <TableCell className="whitespace-normal break-words align-top">
                {Object.hasOwn(leaf, "expected")
                  ? Array.isArray(leaf.expected)
                    ? leaf.expected
                        .map((item) =>
                          formatFactDisplayValue(
                            item,
                            leaf.fact,
                            catalog,
                            timezone,
                          ),
                        )
                        .join(", ")
                    : formatFactDisplayValue(
                        leaf.expected,
                        leaf.fact,
                        catalog,
                        timezone,
                      )
                  : "—"}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function TraceStatus({
  entry,
}: {
  entry: Parameters<typeof traceEntryStatus>[0];
}) {
  return (
    <Badge
      variant={
        entry.enabled && !entry.skipped && (entry.selected || entry.matched)
          ? "success"
          : "outline"
      }
    >
      {traceEntryStatus(entry)}
    </Badge>
  );
}

function DecisionTrace({
  trace,
  document,
  catalog,
  nodes,
  timezone,
  advancedMode,
  showEvidence = true,
}: {
  trace: ExecutionTrace;
  document?: LogicDocument | null;
  catalog: FactCatalog;
  nodes: NonNullable<LogicLiveDetail["explanation"]>["nodes"];
  timezone: string;
  advancedMode: boolean;
  showEvidence?: boolean;
}) {
  return (
    <>
      <ol className="divide-y divide-border text-sm">
        {trace.steps.map((step, index) => {
          const node = nodes.find(({ id }) => id === step.stateId);
          const rule = node?.rules.find(({ id }) => id === step.matchedRuleId);
          const rows = step.rowTraces;
          return (
            <li
              key={`${step.stateId}:${index}`}
              className="grid min-w-0 grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2 py-2.5"
            >
              <span
                aria-hidden="true"
                className="text-xs tabular-nums text-muted-foreground"
              >
                {index + 1}
              </span>
              <div className="grid min-w-0 gap-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="break-words font-medium">
                    {document
                      ? formatStateLabel(step.stateId, document, advancedMode)
                      : (node?.label ?? labelForKey(step.stateId))}
                  </p>
                  {advancedMode && (
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {step.stateId}
                    </span>
                  )}
                  {step.usedStub && (
                    <Badge variant="warning" className="gap-1">
                      <TriangleAlert className="h-3 w-3" aria-hidden="true" />
                      {advancedMode ? "Used stub" : "Simulated step"}
                    </Badge>
                  )}
                </div>
                {rule && (
                  <p className="break-words text-xs text-muted-foreground">
                    {!step.ruleTraces?.length && rule.label && (
                      <strong className="mr-2 font-medium text-foreground">
                        {rule.label}
                      </strong>
                    )}
                    {rule.when}
                  </p>
                )}
                {step.ruleTraces?.map((entry) => (
                  <div key={entry.ruleId} className="grid min-w-0 gap-1">
                    <div className="flex flex-wrap items-center gap-2 break-words text-sm">
                      <span>{entry.label ?? labelForKey(entry.ruleId)}</span>
                      {advancedMode && (
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {entry.ruleId}
                        </span>
                      )}
                      <TraceStatus entry={entry} />
                    </div>
                    {entry.leafTraces.length > 0 && (
                      <TraceFacts
                        facts={entry.leafTraces}
                        catalog={catalog}
                        timezone={timezone}
                        advancedMode={advancedMode}
                      />
                    )}
                  </div>
                ))}
                {!step.ruleTraces?.length && step.leafTraces?.length ? (
                  <TraceFacts
                    facts={step.leafTraces}
                    catalog={catalog}
                    timezone={timezone}
                    advancedMode={advancedMode}
                  />
                ) : null}
                {rows?.length ? (
                  <ul className="grid min-w-0 gap-1.5">
                    {rows.map((row) => (
                      <li key={row.rowId} className="grid min-w-0 gap-1">
                        <div className="flex flex-wrap items-center gap-2 break-words">
                          <span>{row.label ?? labelForKey(row.rowId)}</span>
                          {advancedMode && (
                            <span className="font-mono text-[11px] text-muted-foreground">
                              {row.rowId}
                            </span>
                          )}
                          <TraceStatus entry={row} />
                        </div>
                        {row.cellTraces.length > 0 && (
                          <TraceFacts
                            facts={row.cellTraces}
                            catalog={catalog}
                            timezone={timezone}
                            advancedMode={advancedMode}
                          />
                        )}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {step.subflowTrace && (
                  <div className="border-l border-border pl-3">
                    <DecisionTrace
                      trace={step.subflowTrace}
                      catalog={catalog}
                      nodes={[]}
                      timezone={timezone}
                      advancedMode={advancedMode}
                      showEvidence={false}
                    />
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {showEvidence && advancedMode && (
        <Accordion type="single" collapsible className="border-t border-border">
          <AccordionItem value="evidence" className="border-b-0">
            <AccordionTrigger className="py-2 text-xs text-muted-foreground">
              Evaluation evidence
            </AccordionTrigger>
            <AccordionContent>
              <p className="mt-2 break-words text-xs text-muted-foreground">
                Evaluation clock{" "}
                <time dateTime={trace.clock.nowIso}>{trace.clock.nowIso}</time>
                {" · "}
                {trace.clock.timezone}
              </p>
              <pre className="mt-2 max-h-72 overflow-auto rounded-md bg-muted p-2 text-xs">
                {JSON.stringify(
                  trace,
                  (_key, value) =>
                    typeof value === "bigint" ? String(value) : value,
                  2,
                )}
              </pre>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      )}
    </>
  );
}

/** Inspect the flow the host currently runs and explain a side-effect-free decision. */
export function LogicLiveViewer({
  flows,
  catalog,
  onLoadFlow,
  onDryRun,
  initialFlowId,
  onSelectFlow,
  className,
  capability = "viewer",
  onWhatIf,
  searchEntities,
  receipts,
  audit,
  defaultAdvancedMode = false,
  advancedMode,
  onAdvancedModeChange,
}: LogicLiveViewerProps) {
  const [selectedId, setSelectedId] = React.useState(initialFlowId);
  const [query, setQuery] = React.useState("");
  const [uncontrolledAdvanced, setUncontrolledAdvanced] =
    React.useState(defaultAdvancedMode);
  const isAdvanced = advancedMode ?? uncontrolledAdvanced;

  const handleToggleAdvanced = React.useCallback(
    (next: boolean) => {
      if (advancedMode === undefined) {
        setUncontrolledAdvanced(next);
      }
      onAdvancedModeChange?.(next);
    },
    [advancedMode, onAdvancedModeChange],
  );

  const searchId = React.useId();
  const normalizedQuery = query.trim().toLowerCase();
  const filtered = flows.filter((item) =>
    [
      item.flowId,
      item.name,
      item.ownerTeam,
      ...(item.owners ?? []),
      ...(item.tags ?? []),
      ...item.factIds,
      ...item.exitPorts,
      ...item.bindings,
    ].some((value) => value?.toLowerCase().includes(normalizedQuery)),
  );
  const flow = flows.find(({ flowId }) => flowId === selectedId) ?? flows[0];
  return (
    <section aria-label="Live logic explorer" className="min-w-0">
      <Card
        className={cn(
          "grid min-w-0 gap-0 overflow-hidden py-0 lg:grid-cols-[13rem_minmax(0,1fr)] xl:grid-cols-[15rem_minmax(0,1fr)]",
          className,
        )}
      >
        <nav
          aria-label="Live flows"
          className="min-w-0 border-b border-border bg-muted p-3 lg:border-b-0 lg:border-r"
        >
          <Label htmlFor={searchId} className="sr-only">
            Find a flow
          </Label>
          <Input
            id={searchId}
            type="search"
            className="h-8 bg-background"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder="Find a flow"
          />
          {filtered.length > 0 ? (
            <ul className="mt-2 max-h-36 space-y-0.5 overflow-auto lg:max-h-[65vh]">
              {filtered.map(({ flowId, name, ownerTeam }) => (
                <li key={flowId}>
                  <Button
                    type="button"
                    variant="ghost"
                    aria-current={flowId === flow?.flowId ? "true" : undefined}
                    className="h-auto min-h-8 w-full flex-col items-start justify-center gap-0.5 whitespace-normal px-2 py-1.5 text-left text-sm leading-4 aria-[current=true]:bg-accent aria-[current=true]:text-accent-foreground"
                    onClick={() => {
                      setSelectedId(flowId);
                      onSelectFlow?.(flowId);
                    }}
                  >
                    <span className="break-words">{name}</span>
                    {ownerTeam && (
                      <span className="break-words text-xs font-normal text-muted-foreground">
                        {ownerTeam}
                      </span>
                    )}
                  </Button>
                </li>
              ))}
            </ul>
          ) : flows.length > 0 ? (
            <p className="px-2 py-2 text-sm text-muted-foreground">
              No matching flows.
            </p>
          ) : null}
        </nav>
        {flow ? (
          <div className="grid min-w-0 content-start">
            <LiveFlow
              key={flow.flowId}
              flow={flow}
              catalog={catalog}
              onLoadFlow={onLoadFlow}
              onDryRun={onDryRun}
              capability={capability}
              onWhatIf={onWhatIf}
              searchEntities={searchEntities}
              receipts={receipts}
              audit={audit}
              advancedMode={isAdvanced}
              onToggleAdvanced={handleToggleAdvanced}
            />
          </div>
        ) : (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            No flows registered.
          </p>
        )}
      </Card>
    </section>
  );
}

function DataDictionary({
  catalog,
  query,
  onQueryChange,
  advancedMode,
}: {
  catalog: FactCatalog;
  query: string;
  onQueryChange: (query: string) => void;
  advancedMode: boolean;
}) {
  const normalizedQuery = query.trim().toLowerCase();
  const facts = Object.values(catalog.facts).filter((fact) => {
    if (!advancedMode && fact.audience === "diagnostic") return false;
    const plain = formatFactLabel(fact.id, catalog);
    return `${fact.id} ${fact.label} ${plain} ${fact.description ?? ""}`
      .toLowerCase()
      .includes(normalizedQuery);
  });
  return (
    <div className="grid gap-2 pt-2">
      <Input
        aria-label="Search data dictionary"
        type="search"
        placeholder="Search dictionary…"
        className="h-8"
        value={query}
        onChange={(e) => onQueryChange(e.currentTarget.value)}
      />
      {facts.length > 0 ? (
        <ul className="divide-y divide-border">
          {facts.map((fact) => (
            <li
              key={fact.id}
              className="grid gap-0.5 break-words py-2 text-xs text-muted-foreground"
            >
              <p className="flex flex-wrap items-baseline gap-x-2">
                <strong className="text-sm font-medium text-foreground">
                  {formatFactLabel(fact.id, catalog)}
                </strong>
                {advancedMode && (
                  <code className="break-all font-mono text-[11px]">
                    {fact.id}
                  </code>
                )}
                {fact.audience === "legacy" && (
                  <Badge variant="outline" className="text-[10px]">
                    {fact.legacyNote ?? "Internal output"}
                  </Badge>
                )}
              </p>
              {fact.description && <p>{fact.description}</p>}
              {advancedMode && (
                <p>
                  Source:{" "}
                  {fact.sourceId
                    ? catalog.sources[fact.sourceId]?.table
                    : fact.namespace}{" "}
                  · Sensitivity:{" "}
                  {fact.sensitivity ?? (fact.pii ? "pii" : "none")}
                </p>
              )}
              {fact.allowedValues && fact.allowedValues.length > 0 && (
                <p>
                  Options:{" "}
                  {fact.allowedValues
                    .map((option) =>
                      advancedMode
                        ? `${option.label} (${option.value})`
                        : option.label,
                    )
                    .join(", ")}
                </p>
              )}
              {fact.example !== undefined && !isSensitiveFact(fact) && (
                <p>
                  Example:{" "}
                  {Array.isArray(fact.example)
                    ? fact.example.join(", ")
                    : String(fact.example)}
                </p>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No matching inputs.</p>
      )}
    </div>
  );
}

function WhatIfFactField({
  factId,
  def,
  catalog,
  snapshot,
  draft,
  issue,
  timezone,
  advancedMode,
  onSetValue,
  onSetDraft,
  onClearBadNativeDate,
  onMarkBadNativeDate,
}: {
  factId: string;
  def: FactDef | undefined;
  catalog: FactCatalog;
  snapshot: FactSnapshot;
  draft: string | undefined;
  issue: FactValidationIssue | undefined;
  timezone: string;
  advancedMode: boolean;
  onSetValue: (factId: string, value: unknown) => void;
  onSetDraft: (factId: string, raw: string | undefined) => void;
  onClearBadNativeDate: (factId: string) => void;
  onMarkBadNativeDate: (factId: string) => void;
}) {
  const inputId = React.useId();
  const label = formatFactLabel(factId, catalog);
  const entry = resolveSnapshotFactEntry(snapshot, factId);
  const currentValue = entry.exists ? entry.value : undefined;
  const valueType = def?.valueType ?? "string";

  let control: React.ReactNode;

  if (valueType === "boolean") {
    const selectVal =
      currentValue === true
        ? "true"
        : currentValue === false
          ? "false"
          : UNSET_SELECT_VALUE;
    control = (
      <Select
        id={inputId}
        aria-label={label}
        value={selectVal}
        onValueChange={(next) => {
          onSetDraft(factId, undefined);
          onClearBadNativeDate(factId);
          if (next === "true") onSetValue(factId, true);
          else if (next === "false") onSetValue(factId, false);
          else onSetValue(factId, undefined);
        }}
        options={[
          { value: UNSET_SELECT_VALUE, label: "Not set" },
          { value: "true", label: "Yes" },
          { value: "false", label: "No" },
        ]}
        className="w-full"
        wrapperClassName="w-full"
      />
    );
  } else if (
    def?.allowedValues &&
    def.allowedValues.length > 0 &&
    valueType !== "string[]"
  ) {
    const selectVal =
      typeof currentValue === "string" && currentValue !== ""
        ? currentValue
        : UNSET_SELECT_VALUE;
    control = (
      <Select
        id={inputId}
        aria-label={label}
        value={selectVal}
        searchable={def.allowedValues.length > 5}
        onValueChange={(next) => {
          onSetDraft(factId, undefined);
          onClearBadNativeDate(factId);
          onSetValue(factId, next === UNSET_SELECT_VALUE ? undefined : next);
        }}
        options={[
          { value: UNSET_SELECT_VALUE, label: "Not set" },
          ...def.allowedValues.map((opt) => ({
            value: opt.value,
            label: advancedMode ? `${opt.label} (${opt.value})` : opt.label,
          })),
        ]}
        className="w-full"
        wrapperClassName="w-full"
      />
    );
  } else if (valueType === "date") {
    const displayDate =
      draft !== undefined
        ? draft
        : toDateInputValue(currentValue, def?.storedTimezone ?? timezone);
    control = (
      <Input
        id={inputId}
        type="date"
        aria-invalid={issue ? true : undefined}
        className={cn("h-8", issue && "border-destructive")}
        value={displayDate}
        onChange={(event) => {
          const raw = event.currentTarget.value;
          const badInput = event.currentTarget.validity?.badInput ?? false;
          if (badInput) {
            onMarkBadNativeDate(factId);
            onSetDraft(factId, raw);
            return;
          }
          onClearBadNativeDate(factId);
          if (!raw.trim()) {
            onSetDraft(factId, undefined);
            onSetValue(factId, undefined);
            return;
          }
          const iso = dateInputValueToIso(raw, def?.storedTimezone ?? timezone);
          if (iso) {
            onSetDraft(factId, undefined);
            onSetValue(factId, iso);
          } else {
            onSetDraft(factId, raw);
          }
        }}
      />
    );
  } else if (valueType === "number") {
    const displayNum =
      draft !== undefined
        ? draft
        : typeof currentValue === "number"
          ? String(currentValue)
          : typeof currentValue === "string"
            ? currentValue
            : "";
    control = (
      <Input
        id={inputId}
        type="text"
        inputMode="decimal"
        placeholder="Enter a number"
        aria-invalid={issue ? true : undefined}
        className={cn("h-8", issue && "border-destructive")}
        value={displayNum}
        onChange={(event) => {
          const raw = event.currentTarget.value;
          onClearBadNativeDate(factId);
          if (!raw.trim()) {
            onSetDraft(factId, undefined);
            onSetValue(factId, undefined);
            return;
          }
          if (isStrictValidNumberInput(raw)) {
            onSetDraft(factId, undefined);
            onSetValue(factId, Number(raw.trim()));
          } else {
            onSetDraft(factId, raw);
          }
        }}
      />
    );
  } else if (valueType === "string[]") {
    const displayArr =
      draft !== undefined
        ? draft
        : Array.isArray(currentValue)
          ? currentValue.map(String).join(", ")
          : typeof currentValue === "string"
            ? currentValue
            : "";
    control = (
      <Input
        id={inputId}
        type="text"
        placeholder="Comma-separated values"
        aria-invalid={issue ? true : undefined}
        className={cn("h-8", issue && "border-destructive")}
        value={displayArr}
        onChange={(event) => {
          const raw = event.currentTarget.value;
          onSetDraft(factId, undefined);
          if (!raw.trim()) {
            onSetValue(factId, undefined);
            return;
          }
          const parts = raw
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean);
          onSetValue(factId, parts.length > 0 ? parts : undefined);
        }}
      />
    );
  } else {
    const displayStr =
      draft !== undefined
        ? draft
        : currentValue === undefined || currentValue === null
          ? ""
          : String(currentValue);
    control = (
      <Input
        id={inputId}
        type="text"
        placeholder="Enter value"
        aria-invalid={issue ? true : undefined}
        className={cn("h-8", issue && "border-destructive")}
        value={displayStr}
        onChange={(event) => {
          const raw = event.currentTarget.value;
          onSetDraft(factId, undefined);
          onSetValue(factId, raw === "" ? undefined : raw);
        }}
      />
    );
  }

  return (
    <div className="grid min-w-0 content-start gap-1">
      <Label
        htmlFor={inputId}
        className="break-words text-xs font-medium leading-snug"
      >
        <span>{label}</span>
        {advancedMode && (
          <span className="ml-1.5 font-mono text-[10px] font-normal text-muted-foreground">
            {factId}
          </span>
        )}
      </Label>
      {control}
      {issue && (
        <p className="text-xs font-medium text-destructive">{issue.message}</p>
      )}
    </div>
  );
}

function LiveFlow({
  flow,
  catalog,
  onLoadFlow,
  onDryRun,
  capability = "viewer",
  onWhatIf,
  searchEntities,
  receipts,
  audit,
  advancedMode,
  onToggleAdvanced,
}: Pick<
  LogicLiveViewerProps,
  | "catalog"
  | "onLoadFlow"
  | "onDryRun"
  | "capability"
  | "onWhatIf"
  | "searchEntities"
  | "receipts"
  | "audit"
> & {
  flow: LiveFlowRecord;
  advancedMode: boolean;
  onToggleAdvanced: (next: boolean) => void;
}) {
  const advancedSwitchId = React.useId();
  const [display, setDisplay] = React.useState<LogicLiveDetail | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [refresh, setRefresh] = React.useState(0);
  const [entityIds, setEntityIds] = React.useState<Record<string, string>>({});
  const [result, setResult] = React.useState<EvaluationResult | null>(null);
  const [runError, setRunError] = React.useState<string | null>(null);
  const [running, setRunning] = React.useState(false);
  const [resultKind, setResultKind] = React.useState<"live" | "simulation">(
    "live",
  );
  const requestGeneration = React.useRef(0);
  const [selectedState, setSelectedState] = React.useState<string | null>(null);

  // What-If typed + JSON state
  const [whatIfSnapshot, setWhatIfSnapshot] = React.useState<{
    db: Record<string, unknown>;
    req: Record<string, unknown>;
  }>({ db: {}, req: {} });
  const [simulation, setSimulation] = React.useState('{"db":{},"req":{}}');
  const [jsonError, setJsonError] = React.useState<string | null>(null);
  const [rawDrafts, setRawDrafts] = React.useState<Record<string, string>>({});
  const [badNativeDateFactIds, setBadNativeDateFactIds] = React.useState<
    Set<string>
  >(() => new Set());
  const [whatIfFilter, setWhatIfFilter] = React.useState("");
  const [currentState, setCurrentState] = React.useState("");
  const [eventName, setEventName] = React.useState("");

  const [entityQuery, setEntityQuery] = React.useState("");
  const [entities, setEntities] = React.useState<
    readonly EntitySearchResult[] | null
  >(null);
  const [searching, setSearching] = React.useState(false);
  const [shareUrl, setShareUrl] = React.useState("");
  const [dictionaryQuery, setDictionaryQuery] = React.useState("");
  const { flowId, logicHash, activeVersion, runtimeMode, lastActivatedAt } =
    flow;

  // The extra dependencies trigger a reload when the active binding changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload on active metadata changes
  React.useEffect(() => {
    let current = true;
    requestGeneration.current += 1;
    setRunning(false);
    setDisplay(null);
    setResult(null);
    setShareUrl("");
    setLoadError(null);
    void onLoadFlow(flowId).then(
      (detail) => {
        if (current) setDisplay(detail);
      },
      (err) => {
        if (current)
          setLoadError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      current = false;
      requestGeneration.current += 1;
    };
  }, [
    activeVersion,
    flowId,
    lastActivatedAt,
    logicHash,
    onLoadFlow,
    refresh,
    runtimeMode,
  ]);

  const live = display?.live ?? flow;
  const document = display?.document;
  const explanation = display?.explanation;
  const keys = document ? entityKeys(document, catalog) : [];
  const isRunnable =
    live.bindingStatus === "db_active" ||
    live.bindingStatus === "builtin_default";

  const verifiedResult =
    result?.trace.logicHash === live.logicHash ? result : null;

  const primaryOutcomeChainStateId = React.useMemo(() => {
    if (!document) return undefined;
    if (
      selectedState &&
      document.logic.states[selectedState]?.kind === "outcomeChain"
    ) {
      return selectedState;
    }
    return Object.entries(document.logic.states).find(
      ([, state]) => state.kind === "outcomeChain",
    )?.[0];
  }, [document, selectedState]);
  const patternViewStateId = selectedState ?? primaryOutcomeChainStateId;
  const [sessionViewOverride, setSessionViewOverride] = React.useState<
    string | null
  >(() => readSessionViewOverride(flowId, patternViewStateId));
  React.useEffect(() => {
    setSessionViewOverride(readSessionViewOverride(flowId, patternViewStateId));
  }, [flowId, patternViewStateId]);
  const handleSelectSessionView = React.useCallback(
    (viewId: string) => {
      setSessionViewOverride(viewId);
      writeSessionViewOverride(flowId, viewId, patternViewStateId);
    },
    [flowId, patternViewStateId],
  );
  const effectivePatternView = React.useMemo(() => {
    if (!document) return null;
    const detected = detectFlowPatterns(document);
    const eligibleSpecs = getEligiblePatternViews(
      document,
      patternViewStateId,
      detected,
    );
    return resolveEffectiveView({
      doc: document,
      stateId: patternViewStateId,
      sessionOverride: sessionViewOverride,
      detectedPatterns: detected,
      eligibleViewIds: new Set(eligibleSpecs.map((spec) => spec.id)),
    });
  }, [document, patternViewStateId, sessionViewOverride]);
  const activeOutcomeChainStep = React.useMemo(() => {
    if (!verifiedResult) return undefined;
    return (
      verifiedResult.trace.steps.find(
        (step) =>
          step.stateId === selectedState && Boolean(step.outcomeChainTrace),
      ) ??
      verifiedResult.trace.steps.find((step) => Boolean(step.outcomeChainTrace))
    );
  }, [selectedState, verifiedResult]);
  const activeOutcomeChainState = React.useMemo(() => {
    if (!document || !activeOutcomeChainStep) return undefined;
    const node = document.logic.states[activeOutcomeChainStep.stateId];
    return node?.kind === "outcomeChain" ? node : undefined;
  }, [activeOutcomeChainStep, document]);

  const defaultClock = React.useMemo(
    () => getRealTodayClock(document?.timezone ?? catalog.defaultTimezone),
    [document?.timezone, catalog.defaultTimezone],
  );
  const activeClock = verifiedResult?.trace.clock ?? defaultClock;
  const evalTimezone = normalizeTimezoneForDisplay(
    activeClock.timezone || document?.timezone || catalog.defaultTimezone,
  );
  const clockSimulated = isClockSimulated(activeClock.nowIso, evalTimezone);
  const simulatedShortDate = clockSimulated
    ? (formatShortCalendarDate(activeClock.nowIso, evalTimezone) ??
      activeClock.nowIso)
    : null;

  const contract = React.useMemo(
    () =>
      document
        ? summarizeFlowContract(document, catalog, display?.subflows)
        : null,
    [document, catalog, display?.subflows],
  );

  const compositeManifest = React.useMemo(
    () =>
      document
        ? extractCompositeFactManifest(
            document,
            catalog,
            display?.subflows,
            verifiedResult?.trace,
          )
        : null,
    [document, catalog, display?.subflows, verifiedResult?.trace],
  );

  const whatIfFactIds = React.useMemo(
    () =>
      compositeManifest
        ? [...compositeManifest.dbFactIds, ...compositeManifest.reqFactIds]
        : [],
    [compositeManifest],
  );

  const validationIssues = React.useMemo(
    () =>
      validateFactInputs({
        snapshot: whatIfSnapshot,
        factIds: whatIfFactIds,
        catalog,
        rawDrafts,
        badNativeDateFactIds,
        jsonErrorMessage: jsonError,
      }),
    [
      whatIfSnapshot,
      whatIfFactIds,
      catalog,
      rawDrafts,
      badNativeDateFactIds,
      jsonError,
    ],
  );
  const issueByFactId = React.useMemo(() => {
    const map = new Map<string, FactValidationIssue>();
    for (const issue of validationIssues) {
      map.set(issue.factId, issue);
    }
    return map;
  }, [validationIssues]);
  const hasInputErrors = validationIssues.length > 0;

  const resetWhatIfInputs = React.useCallback(() => {
    const empty = { db: {}, req: {} };
    setWhatIfSnapshot(empty);
    setSimulation('{"db":{},"req":{}}');
    setJsonError(null);
    setRawDrafts({});
    setBadNativeDateFactIds(new Set());
    setCurrentState("");
    setEventName("");
  }, []);

  const loadExampleWhatIfInputs = React.useCallback(() => {
    if (!document) return;
    const example = generateExampleSnapshot(document, catalog, {
      subflows: display?.subflows,
      anchorClock: defaultClock,
    });
    const nextSnap = {
      db: stripForbiddenKeys({ ...(example.snapshot.db ?? {}) }),
      req: stripForbiddenKeys({ ...(example.snapshot.req ?? {}) }),
    };
    setWhatIfSnapshot(nextSnap);
    setSimulation(JSON.stringify(nextSnap, null, 2));
    setJsonError(null);
    setRawDrafts({});
    setBadNativeDateFactIds(new Set());
  }, [document, catalog, display?.subflows, defaultClock]);

  const handleSetTypedFactValue = React.useCallback(
    (factId: string, value: unknown) => {
      setWhatIfSnapshot((prev) => {
        const updated = writeSnapshotFactValue(prev, factId, value);
        const nextSnap = {
          db: updated.db ?? {},
          req: updated.req ?? {},
        };
        setSimulation(JSON.stringify(nextSnap, null, 2));
        setJsonError(null);
        return nextSnap;
      });
    },
    [],
  );

  const handleSetDraft = React.useCallback(
    (factId: string, raw: string | undefined) => {
      setRawDrafts((prev) => {
        const next = { ...prev };
        if (raw === undefined) delete next[factId];
        else next[factId] = raw;
        return next;
      });
    },
    [],
  );

  const handleMarkBadNativeDate = React.useCallback((factId: string) => {
    setBadNativeDateFactIds((prev) => {
      const next = new Set(prev);
      next.add(factId);
      return next;
    });
  }, []);

  const handleClearBadNativeDate = React.useCallback((factId: string) => {
    setBadNativeDateFactIds((prev) => {
      if (!prev.has(factId)) return prev;
      const next = new Set(prev);
      next.delete(factId);
      return next;
    });
  }, []);

  const handleSimulationJsonChange = React.useCallback((text: string) => {
    setSimulation(text);
    const parsed = parseSnapshotJsonInput(text);
    if (parsed.error || !parsed.snapshot) {
      setJsonError(parsed.error ?? "Invalid JSON");
      return;
    }
    setJsonError(null);
    setWhatIfSnapshot(parsed.snapshot);
    setRawDrafts({});
    setBadNativeDateFactIds(new Set());
  }, []);

  const activeResultSnapshot = React.useMemo<FactSnapshot>(
    () => (resultKind === "simulation" ? whatIfSnapshot : { db: {}, req: {} }),
    [resultKind, whatIfSnapshot],
  );

  const stepRows = React.useMemo(
    () =>
      document && verifiedResult && !hasInputErrors
        ? extractUnifiedStepRows({
            doc: document,
            catalog,
            subflows: display?.subflows,
            snapshot: activeResultSnapshot,
            evaluationResult: verifiedResult,
            clock: activeClock,
            contractSummary: contract ?? undefined,
          })
        : [],
    [
      document,
      verifiedResult,
      hasInputErrors,
      catalog,
      display?.subflows,
      activeResultSnapshot,
      activeClock,
      contract,
    ],
  );

  const {
    primaryOutcomeEntries,
    legacyOutcomeEntries,
    diagnosticOutcomeEntries,
  } = React.useMemo(() => {
    if (!verifiedResult || !document) {
      return {
        primaryOutcomeEntries: [] as OutcomeDisplayEntry[],
        legacyOutcomeEntries: [] as OutcomeDisplayEntry[],
        diagnosticOutcomeEntries: [] as OutcomeDisplayEntry[],
      };
    }
    const primary: OutcomeDisplayEntry[] = [];
    const legacy: OutcomeDisplayEntry[] = [];
    const diagnostic: OutcomeDisplayEntry[] = [];
    const byKey = new Map<string, OutputFieldSummary>();
    for (const out of contract?.outputs ?? []) {
      byKey.set(out.key, out);
    }

    const handled = new Set<string>();
    for (const out of contract?.primaryOutputs ?? []) {
      if (
        !out.key.startsWith("appliedRule.") &&
        Object.hasOwn(verifiedResult.outcome, out.key)
      ) {
        handled.add(out.key);
        primary.push({
          key: out.key,
          label: formatOutputLabel(out.key, document, catalog, out.label),
          value: verifiedResult.outcome[out.key],
        });
      }
    }
    for (const out of contract?.legacyOutputs ?? []) {
      if (
        !out.key.startsWith("appliedRule.") &&
        Object.hasOwn(verifiedResult.outcome, out.key)
      ) {
        handled.add(out.key);
        legacy.push({
          key: out.key,
          label: formatOutputLabel(out.key, document, catalog, out.label),
          value: verifiedResult.outcome[out.key],
          legacyNote: out.legacyNote,
        });
      }
    }
    for (const out of contract?.diagnosticOutputs ?? []) {
      if (Object.hasOwn(verifiedResult.outcome, out.key)) {
        handled.add(out.key);
        diagnostic.push({
          key: out.key,
          label: formatOutputLabel(out.key, document, catalog, out.label),
          value: verifiedResult.outcome[out.key],
        });
      }
    }

    for (const [key, value] of Object.entries(verifiedResult.outcome)) {
      if (handled.has(key)) continue;
      const meta = byKey.get(key);
      if (
        meta?.audience === "diagnostic" ||
        catalog.facts[key]?.audience === "diagnostic" ||
        key.startsWith("appliedRule.")
      ) {
        diagnostic.push({
          key,
          label: formatOutputLabel(key, document, catalog, meta?.label),
          value,
        });
        continue;
      }
      if (
        meta?.audience === "legacy" ||
        catalog.facts[key]?.audience === "legacy"
      ) {
        legacy.push({
          key,
          label: formatOutputLabel(key, document, catalog, meta?.label),
          value,
          legacyNote: meta?.legacyNote ?? catalog.facts[key]?.legacyNote,
        });
        continue;
      }
      primary.push({
        key,
        label: formatOutputLabel(key, document, catalog, meta?.label),
        value,
      });
    }

    return {
      primaryOutcomeEntries: primary,
      legacyOutcomeEntries: legacy,
      diagnosticOutcomeEntries: diagnostic,
    };
  }, [verifiedResult, contract, catalog, document]);

  const hasDateOutputs = React.useMemo(
    () =>
      (contract?.primaryOutputs.some((o) => o.valueType === "date") ?? false) ||
      stepRows.some((r) => r.primaryIsDate || r.anchorLink !== null) ||
      primaryOutcomeEntries.some(
        (entry) => formatDeadlineCountdown(entry.value, activeClock) !== null,
      ),
    [contract, stepRows, primaryOutcomeEntries, activeClock],
  );

  const primaryNoun = inferPrimaryOutcomeNoun(
    contract?.primaryOutputs ?? [],
    hasDateOutputs,
  );

  const filteredWhatIfFactIds = React.useMemo(() => {
    const q = whatIfFilter.trim().toLowerCase();
    if (!q) return whatIfFactIds;
    return whatIfFactIds.filter((id) => {
      if (issueByFactId.has(id)) return true;
      const label = formatFactLabel(id, catalog).toLowerCase();
      return label.includes(q) || id.toLowerCase().includes(q);
    });
  }, [whatIfFilter, whatIfFactIds, catalog, issueByFactId]);

  const dryRun = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!document || !isRunnable || running) return;
    const generation = ++requestGeneration.current;
    setRunError(null);
    setResult(null);
    setRunning(true);
    try {
      const input = Object.fromEntries(
        keys.flatMap((key) => {
          const value = entityIds[key]?.trim();
          return value ? [[key, value]] : [];
        }),
      );
      const next = await onDryRun(live.flowId, {
        target: "active",
        entityIds: input,
      });
      if (generation !== requestGeneration.current) return;
      if (next.trace.logicHash !== live.logicHash) {
        setRunError(
          "Live logic changed during the dry run. Review the refreshed flow and run again.",
        );
        setRefresh((value) => value + 1);
        return;
      }
      setResultKind("live");
      setResult({ ...next, trace: redactExecutionTrace(next.trace, catalog) });
    } catch (err) {
      if (generation === requestGeneration.current)
        setRunError(err instanceof Error ? err.message : String(err));
    } finally {
      if (generation === requestGeneration.current) setRunning(false);
    }
  };

  const decisionStatus =
    verifiedResult && resultStatuses[verifiedResult.status];

  const findCases = async () => {
    const query = entityQuery.trim();
    if (!searchEntities || !query || searching) return;
    setRunError(null);
    setEntities(null);
    setSearching(true);
    try {
      setEntities(await searchEntities(query));
    } catch (error) {
      setRunError(error instanceof Error ? error.message : String(error));
    } finally {
      setSearching(false);
    }
  };

  return (
    <>
      <CardHeader className="grid min-w-0 gap-3 space-y-0 border-b border-border px-3 py-3 sm:px-4">
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
          <div className="min-w-0 flex-1">
            <h2 className="break-words text-base font-semibold leading-6 [overflow-wrap:anywhere]">
              {live.name}
            </h2>
            {live.description && (
              <CardDescription className="break-words">
                {live.description}
              </CardDescription>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {hasInputErrors && (
              <Badge variant="destructive" className="h-8 gap-1 px-2.5 text-xs">
                <CircleAlert className="h-3.5 w-3.5" aria-hidden="true" />
                {pluralize(validationIssues.length, "invalid input")}
              </Badge>
            )}
            <div className="flex h-8 items-center gap-2 rounded-md border border-border bg-muted/30 px-2.5">
              <Switch
                id={advancedSwitchId}
                checked={advancedMode}
                onCheckedChange={onToggleAdvanced}
                aria-label="Advanced"
              />
              <Label
                htmlFor={advancedSwitchId}
                className="cursor-pointer select-none text-xs font-medium text-foreground"
              >
                Advanced
              </Label>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={running}
              onClick={() => {
                setRunError(null);
                setRefresh((value) => value + 1);
              }}
            >
              Refresh flow
            </Button>
          </div>
        </div>
        <dl className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-2 text-xs xl:grid-cols-[minmax(5rem,auto)_minmax(9rem,auto)_minmax(0,1fr)_minmax(7rem,auto)]">
          <div className="min-w-0">
            <dt className="text-muted-foreground">
              {live.bindingStatus === "db_active"
                ? "Active version"
                : "Published version"}
            </dt>
            <dd className="break-words font-medium">
              {live.activeVersion === null ? "None" : `v${live.activeVersion}`}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground">
              {advancedMode ? "Runtime" : "Status"}
            </dt>
            <dd className="grid justify-items-start gap-1 break-words">
              <Badge
                variant={
                  live.runtimeMode === "off"
                    ? "secondary"
                    : live.bindingStatus === "db_active" &&
                        live.runtimeMode === "active"
                      ? "success"
                      : "info"
                }
              >
                {labelForKey(live.runtimeMode)} mode
              </Badge>
              <span className="font-normal">
                {bindingLabels[live.bindingStatus]}
              </span>
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground">
              {advancedMode ? "Runtime scopes" : "Scopes"}
            </dt>
            <dd className="break-words font-medium">
              {live.runtimeScopes
                .map((scope) => `${scope.label} (${scope.mode})`)
                .join(", ") || "No scopes declared"}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground">Owner</dt>
            <dd className="break-words font-medium">
              {[live.ownerTeam, ...(live.owners ?? [])]
                .filter(Boolean)
                .join(", ") || "Unassigned"}
            </dd>
          </div>
        </dl>
      </CardHeader>
      {advancedMode &&
        (live.draftBehindActive || live.catalogSkew || live.hasActiveStubs) && (
          <div className="border-b border-border px-3 py-3 sm:px-4">
            <Alert variant="warning">
              <TriangleAlert className="h-4 w-4" aria-hidden="true" />
              <AlertTitle>Runtime warnings</AlertTitle>
              <AlertDescription>
                <ul className="space-y-1">
                  {live.hasActiveStubs && (
                    <li>
                      <strong>Active stubs.</strong> This flow has enabled
                      subflow stubs.
                    </li>
                  )}
                  {live.catalogSkew && (
                    <li>
                      <strong>Catalog drift.</strong> The flow and current fact
                      catalog use different versions.
                    </li>
                  )}
                  {live.draftBehindActive && (
                    <li>
                      <strong>Draft behind live.</strong> The draft is based on
                      a different active version.
                    </li>
                  )}
                </ul>
              </AlertDescription>
            </Alert>
          </div>
        )}
      {loadError && (
        <div className="px-3 py-3 sm:px-4">
          <Alert variant="destructive">
            <CircleAlert className="h-4 w-4" aria-hidden="true" />
            <AlertTitle>Could not load live flow</AlertTitle>
            <AlertDescription className="break-words">
              {loadError}
            </AlertDescription>
          </Alert>
        </div>
      )}
      {!display && !loadError && (
        <output className="flex items-center gap-2 px-3 py-3 text-sm text-muted-foreground sm:px-4">
          <LoaderCircle
            className="h-4 w-4 motion-safe:animate-spin"
            aria-hidden="true"
          />
          Loading live flow…
        </output>
      )}
      {display && !document && (
        <div className="px-3 py-3 sm:px-4">
          <Alert
            variant={live.bindingStatus === "orphaned" ? "warning" : "info"}
          >
            {live.bindingStatus === "orphaned" ? (
              <TriangleAlert className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Info className="h-4 w-4" aria-hidden="true" />
            )}
            <AlertTitle>{bindingLabels[live.bindingStatus]}</AlertTitle>
            <AlertDescription>
              No declarative document is available for this runtime binding.
            </AlertDescription>
          </Alert>
        </div>
      )}
      {document && (
        <>
          <div className="space-y-3 border-b border-border px-3 py-3 sm:px-4">
            <FlowPurpose
              document={document}
              catalog={catalog}
              subflows={display?.subflows}
              advancedMode={advancedMode}
            />
            <FlowComposition
              document={document}
              catalog={catalog}
              subflows={display?.subflows}
              evaluationResult={hasInputErrors ? null : verifiedResult}
              clock={activeClock}
              hasInvalidInputs={hasInputErrors}
              advancedMode={advancedMode}
              onSelectState={(stateId) => setSelectedState(stateId)}
            />
          </div>
          {isRunnable && hasFlowCapability(capability, "debugger") && (
            <form
              onSubmit={(event) => void dryRun(event)}
              className="grid min-w-0 gap-3 border-b border-border px-3 py-3 sm:px-4"
            >
              <h3 className="text-sm font-semibold">Explain a decision</h3>
              {searchEntities && (
                <div className="grid gap-1">
                  <Label
                    htmlFor="live-entity-search"
                    className="text-xs font-medium"
                  >
                    Find a case
                  </Label>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Input
                      id="live-entity-search"
                      className="h-8 w-auto min-w-0 flex-1"
                      placeholder="Search saved cases"
                      value={entityQuery}
                      onChange={(e) => {
                        setEntityQuery(e.currentTarget.value);
                        setEntities(null);
                      }}
                      onKeyDown={(event) => {
                        if (
                          event.key === "Enter" &&
                          !event.nativeEvent.isComposing
                        ) {
                          event.preventDefault();
                          void findCases();
                        }
                      }}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={searching || !entityQuery.trim()}
                      onClick={() => void findCases()}
                    >
                      {searching ? "Searching…" : "Search"}
                    </Button>
                  </div>
                  {entities?.length === 0 && (
                    <output className="text-sm text-muted-foreground">
                      No matching cases.
                    </output>
                  )}
                  {entities?.map((entity) => (
                    <Button
                      key={JSON.stringify(entity)}
                      type="button"
                      variant="ghost"
                      className="h-auto min-h-8 justify-start whitespace-normal break-words px-2 py-1 text-left"
                      onClick={() => {
                        setEntityIds(
                          Object.fromEntries(
                            Object.entries(entity.entityIds).map(
                              ([key, value]) => [key, String(value)],
                            ),
                          ),
                        );
                        setEntityQuery(entity.label);
                        setEntities(null);
                      }}
                    >
                      {entity.label}
                    </Button>
                  ))}
                </div>
              )}
              {keys.length > 0 && (
                <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                  {keys.map((key) => (
                    <Label
                      key={key}
                      htmlFor={`live-entity-${key}`}
                      className="grid min-w-0 gap-1 text-xs font-medium"
                    >
                      {labelForKey(key)}
                      <Input
                        id={`live-entity-${key}`}
                        name={key}
                        className="h-8"
                        value={entityIds[key] ?? ""}
                        onChange={(event) => {
                          const { value } = event.currentTarget;
                          setEntityIds((previous) => ({
                            ...previous,
                            [key]: value,
                          }));
                        }}
                      />
                    </Label>
                  ))}
                </div>
              )}
              <Button
                type="submit"
                size="sm"
                className="justify-self-start"
                disabled={running}
              >
                {running ? "Running…" : "Explain decision"}
              </Button>
            </form>
          )}
          {runError && (
            <div className="border-b border-border px-3 py-3 sm:px-4">
              <Alert variant="destructive">
                <CircleAlert className="h-4 w-4" aria-hidden="true" />
                <AlertTitle>Live Explorer request failed</AlertTitle>
                <AlertDescription className="break-words">
                  {runError}
                </AlertDescription>
              </Alert>
            </div>
          )}
          {hasInputErrors && (
            <div className="border-b border-border px-3 py-3 sm:px-4">
              <Alert variant="destructive">
                <CircleAlert className="h-4 w-4" aria-hidden="true" />
                <AlertTitle>
                  {pluralize(validationIssues.length, "invalid input")} — fix to
                  calculate
                </AlertTitle>
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    Results hidden while input(s) have errors — fix or reset to
                    recalculate.
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 gap-1 text-xs"
                    onClick={resetWhatIfInputs}
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden="true" />
                    Reset inputs
                  </Button>
                </AlertDescription>
              </Alert>
            </div>
          )}
          {!hasInputErrors && verifiedResult && decisionStatus && (
            <section
              aria-label={
                resultKind === "simulation"
                  ? "Simulation decision"
                  : "Dry-run decision"
              }
              className="grid min-w-0 gap-3 border-b border-border px-3 py-3 sm:px-4"
            >
              <Card className="min-w-0 gap-0 p-0 shadow-none">
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 px-3 pb-2 pt-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <CardTitle className="text-sm">
                      <h3>
                        {resultKind === "simulation"
                          ? "Simulated decision"
                          : "Live dry-run decision"}
                      </h3>
                    </CardTitle>
                    {primaryOutcomeEntries.length > 0 && (
                      <Badge variant="secondary" className="text-xs">
                        {pluralize(primaryOutcomeEntries.length, primaryNoun)}
                      </Badge>
                    )}
                    {clockSimulated && simulatedShortDate && (
                      <Badge variant="warning" className="text-xs">
                        Simulated date: {simulatedShortDate}
                      </Badge>
                    )}
                  </div>
                  <Badge variant={decisionStatus.variant} className="gap-1">
                    <decisionStatus.Icon
                      className="h-3 w-3"
                      aria-hidden="true"
                    />
                    {decisionStatus.label}
                  </Badge>
                </CardHeader>
                <CardContent className="grid gap-3 px-3 pb-3">
                  <output className="block break-words text-base font-semibold leading-6 empty:hidden">
                    {verifiedResult.exitPort
                      ? formatExitPortLabel(verifiedResult.exitPort, document)
                      : null}
                    {advancedMode && verifiedResult.exitPort && (
                      <span className="ml-2 font-mono text-xs font-normal text-muted-foreground">
                        {verifiedResult.exitPort}
                      </span>
                    )}
                    {verifiedResult.effects.length > 0 && (
                      <span className="ml-2 text-xs font-normal text-muted-foreground">
                        {pluralize(
                          verifiedResult.effects.length,
                          "planned effect",
                        )}
                      </span>
                    )}
                  </output>

                  {primaryOutcomeEntries.length > 0 && (
                    <dl className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                      {primaryOutcomeEntries.map((entry) => {
                        const countdown = formatDeadlineCountdown(
                          entry.value,
                          activeClock,
                        );
                        return (
                          <div
                            key={entry.key}
                            className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-background p-2.5"
                          >
                            <dt className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                              <span>{entry.label}</span>
                              {advancedMode && (
                                <span className="ml-1 font-mono text-[10px]">
                                  ({entry.key})
                                </span>
                              )}
                            </dt>
                            <dd className="flex flex-wrap items-center gap-2 break-words text-sm font-semibold">
                              {countdown ? (
                                <>
                                  <span
                                    className={cn(
                                      countdown.isOverdue && "text-destructive",
                                    )}
                                  >
                                    {countdown.formattedDate}
                                  </span>
                                  <Badge
                                    variant={
                                      countdown.isOverdue
                                        ? "destructive"
                                        : countdown.isDueToday
                                          ? "warning"
                                          : "secondary"
                                    }
                                    className="px-1.5 py-0 text-[10px]"
                                  >
                                    {countdown.relativeLabel}
                                  </Badge>
                                </>
                              ) : (
                                <span>
                                  {formatOutcomeDisplayValue(
                                    entry.value,
                                    entry.key,
                                    document,
                                    catalog,
                                    evalTimezone,
                                  )}
                                </span>
                              )}
                            </dd>
                          </div>
                        );
                      })}
                    </dl>
                  )}

                  {legacyOutcomeEntries.length > 0 && (
                    <Collapsible
                      key={`legacy-${String(advancedMode)}`}
                      defaultOpen={advancedMode}
                      className="rounded-md border border-border bg-muted/20 p-2"
                    >
                      <CollapsibleTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-auto w-full justify-between px-1 py-1 text-xs text-muted-foreground hover:text-foreground"
                        >
                          <span>
                            Technical details ({legacyOutcomeEntries.length})
                          </span>
                        </Button>
                      </CollapsibleTrigger>
                      <CollapsibleContent className="mt-2 space-y-1.5">
                        {legacyOutcomeEntries.map((item) => (
                          <div
                            key={item.key}
                            className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background px-2.5 py-1.5 text-xs"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium">{item.label}</span>
                              {advancedMode && (
                                <span className="font-mono text-[10px] text-muted-foreground">
                                  {item.key}
                                </span>
                              )}
                              <Badge variant="outline" className="text-[10px]">
                                {item.legacyNote ?? "Internal output"}
                              </Badge>
                            </div>
                            <span className="font-medium">
                              {formatOutcomeDisplayValue(
                                item.value,
                                item.key,
                                document,
                                catalog,
                                evalTimezone,
                              )}
                            </span>
                          </div>
                        ))}
                      </CollapsibleContent>
                    </Collapsible>
                  )}

                  {advancedMode && diagnosticOutcomeEntries.length > 0 && (
                    <Collapsible className="rounded-md border border-border bg-muted/20 p-2">
                      <CollapsibleTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-auto w-full justify-between px-1 py-1 text-xs text-muted-foreground hover:text-foreground"
                        >
                          <span>
                            Technical details ({diagnosticOutcomeEntries.length}
                            )
                          </span>
                        </Button>
                      </CollapsibleTrigger>
                      <CollapsibleContent className="mt-2 space-y-1">
                        {diagnosticOutcomeEntries.map((item) => (
                          <div
                            key={item.key}
                            className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background px-2 py-1 font-mono text-[11px]"
                          >
                            <span className="break-all text-muted-foreground">
                              {item.key}
                            </span>
                            <span>
                              {formatOutcomeDisplayValue(
                                item.value,
                                item.key,
                                document,
                                catalog,
                                evalTimezone,
                              )}
                            </span>
                          </div>
                        ))}
                      </CollapsibleContent>
                    </Collapsible>
                  )}
                </CardContent>
              </Card>

              {verifiedResult.error && (
                <Alert variant="destructive">
                  <CircleAlert className="h-4 w-4" aria-hidden="true" />
                  <AlertTitle>Evaluation failed</AlertTitle>
                  <AlertDescription className="break-words">
                    {formatEvaluationErrorMessage(
                      verifiedResult.error,
                      advancedMode,
                    )}
                  </AlertDescription>
                </Alert>
              )}

              {hasDateOutputs && (
                <DateTimeline
                  doc={document}
                  catalog={catalog}
                  subflows={display?.subflows}
                  snapshot={activeResultSnapshot}
                  evaluationResult={verifiedResult}
                  clock={activeClock}
                  hasInvalidInputs={hasInputErrors}
                  advancedMode={advancedMode}
                  onSelectStep={(stateId) => setSelectedState(stateId)}
                />
              )}

              {activeOutcomeChainStep?.outcomeChainTrace && (
                <OutcomeChainJourneyBanner
                  state={activeOutcomeChainState}
                  trace={activeOutcomeChainStep.outcomeChainTrace}
                  catalog={catalog}
                  advancedMode={advancedMode}
                />
              )}

              <UnifiedStepOutcomeTable
                rows={stepRows}
                catalog={catalog}
                timezone={evalTimezone}
                hasDateOutputs={hasDateOutputs}
                advancedMode={advancedMode}
                onSelectState={(stateId) => setSelectedState(stateId)}
              />

              <div className="mt-1 border-t border-border pt-2">
                <h4 className="text-sm font-semibold">Decision path</h4>
                <DecisionTrace
                  trace={verifiedResult.trace}
                  document={document}
                  catalog={catalog}
                  nodes={explanation?.nodes ?? []}
                  timezone={evalTimezone}
                  advancedMode={advancedMode}
                />
              </div>
              {advancedMode && verifiedResult.observability && (
                <Waterfall spans={verifiedResult.observability.spans} />
              )}
            </section>
          )}
        </>
      )}
      <Accordion
        type="multiple"
        defaultValue={
          !isRunnable || !hasFlowCapability(capability, "debugger")
            ? ["rules"]
            : []
        }
        className="min-w-0 px-3 sm:px-4 [&>div:last-child]:border-b-0"
      >
        {explanation && (
          <AccordionItem value="rules">
            <AccordionTrigger>Business rules</AccordionTrigger>
            <AccordionContent>
              <div className="grid gap-2 pt-2 text-sm">
                {document && (
                  <PatternViewBar
                    doc={document}
                    stateId={patternViewStateId}
                    sessionOverride={sessionViewOverride}
                    onSelectSessionView={handleSelectSessionView}
                    readOnly
                    advancedMode={advancedMode}
                  />
                )}
                {document &&
                  (() => {
                    const activeLensView = effectivePatternView?.viewId;
                    if (activeLensView === "pivotGrid2D") {
                      const targetId =
                        (patternViewStateId &&
                        document.logic.states[patternViewStateId]?.kind ===
                          "decisionTable"
                          ? patternViewStateId
                          : Object.entries(document.logic.states).find(
                              ([, st]) => st.kind === "decisionTable",
                            )?.[0]) ?? null;
                      const dtState = targetId
                        ? document.logic.states[targetId]
                        : undefined;
                      if (dtState?.kind === "decisionTable") {
                        const dtTrace = verifiedResult?.trace.steps.find(
                          (step) => step.stateId === targetId,
                        );
                        return (
                          <PivotGrid2DLens
                            state={dtState}
                            catalog={catalog}
                            traceStep={dtTrace}
                            readOnly
                            advancedMode={advancedMode}
                          />
                        );
                      }
                    }
                    if (activeLensView === "lifecycleMatrix") {
                      return (
                        <LifecycleMatrixLens
                          doc={document}
                          evalResult={verifiedResult ?? undefined}
                          onTriggerEvent={(event, currState) => {
                            setCurrentState(currState);
                            setEventName(event);
                          }}
                          readOnly
                          advancedMode={advancedMode}
                        />
                      );
                    }
                    if (activeLensView === "scorecard") {
                      return (
                        <ScorecardLens
                          doc={document}
                          evalResult={verifiedResult ?? undefined}
                          snapshot={activeResultSnapshot}
                          catalog={catalog}
                          advancedMode={advancedMode}
                        />
                      );
                    }
                    if (
                      activeLensView === "waterfall" ||
                      activeLensView === "gatekeeperFunnel"
                    ) {
                      return (
                        <WaterfallAndFunnelLens
                          doc={document}
                          mode={activeLensView}
                          evalResult={verifiedResult ?? undefined}
                          catalog={catalog}
                          advancedMode={advancedMode}
                        />
                      );
                    }
                    if (activeLensView === "decisionTree") {
                      return (
                        <DecisionTreeLens
                          doc={document}
                          rootStateId={patternViewStateId}
                          trace={verifiedResult?.trace}
                          onSelectState={setSelectedState}
                          advancedMode={advancedMode}
                        />
                      );
                    }
                    return null;
                  })()}
                {explanation.description &&
                  explanation.description !== live.description && (
                    <p className="max-w-prose text-muted-foreground">
                      {explanation.description}
                    </p>
                  )}
                {explanation.coverageGaps.map((gap) => (
                  <p
                    key={JSON.stringify(gap)}
                    className="text-muted-foreground"
                  >
                    Coverage: {gap.summary}
                  </p>
                ))}
                <div className="divide-y divide-border">
                  {explanation.nodes.map((node) => (
                    <div key={node.id} className="grid min-w-0 gap-1 py-2">
                      <h4 className="flex flex-wrap items-baseline gap-2 break-words text-sm font-medium">
                        <span>
                          {document
                            ? formatStateLabel(node.id, document, advancedMode)
                            : node.label}
                        </span>
                        {advancedMode && (
                          <span className="font-mono text-[11px] font-normal text-muted-foreground">
                            {node.id}
                          </span>
                        )}
                      </h4>
                      {node.description && (
                        <p className="break-words text-muted-foreground">
                          {node.description}
                        </p>
                      )}
                      {(() => {
                        const rawState = document?.logic.states[node.id];
                        if (rawState?.kind !== "outcomeChain") return null;
                        const chainTrace = verifiedResult?.trace.steps.find(
                          (step) => step.stateId === node.id,
                        )?.outcomeChainTrace;
                        return (
                          <OutcomeChainEditor
                            stateId={node.id}
                            state={rawState}
                            catalog={catalog}
                            trace={chainTrace}
                            activeView={
                              effectivePatternView?.viewId as OutcomeChainEditorProps["activeView"]
                            }
                            readOnly
                            advancedMode={advancedMode}
                          />
                        );
                      })()}
                      {node.rules.length > 0 && (
                        <ul className="grid gap-1 text-muted-foreground">
                          {node.rules.map((rule) => {
                            const rawState = document?.logic.states[node.id];
                            const rawRule =
                              rawState?.kind === "branch"
                                ? rawState.rules.find((r) => r.id === rule.id)
                                : rawState?.kind === "decisionTable"
                                  ? rawState.rows.find((r) => r.id === rule.id)
                                  : undefined;
                            const ruleAssignments =
                              rawRule && document
                                ? describeRuleAssignments(
                                    rawRule,
                                    document,
                                    catalog,
                                    {
                                      style: advancedMode
                                        ? "technical"
                                        : "plain",
                                      outputDefs: document.interface.outputDefs,
                                    },
                                  ).filter(
                                    (assignment) =>
                                      !assignment.outputKey.startsWith(
                                        "appliedRule.",
                                      ),
                                  )
                                : [];
                            return (
                              <li key={rule.id} className="break-words">
                                {rule.label && (
                                  <strong className="font-medium text-foreground">
                                    {rule.label} ·{" "}
                                  </strong>
                                )}
                                {advancedMode && (
                                  <span className="mr-1.5 font-mono text-[11px]">
                                    [{rule.id}]
                                  </span>
                                )}
                                {rule.when}
                                {ruleAssignments.length > 0 && (
                                  <span className="ml-1 text-foreground">
                                    →{" "}
                                    {ruleAssignments
                                      .map(
                                        (a) =>
                                          `${a.outputLabel}: ${a.valueText}`,
                                      )
                                      .join("; ")}
                                  </span>
                                )}
                                {rule.disabled && (
                                  <span className="ml-2 text-xs">Disabled</span>
                                )}
                                {rule.target && (
                                  <span className="font-medium text-foreground">
                                    {" → "}
                                    {formatStateLabel(
                                      rule.target,
                                      document,
                                      advancedMode,
                                    )}
                                  </span>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </AccordionContent>
          </AccordionItem>
        )}
        {document && (
          <>
            <AccordionItem value="simulation">
              <AccordionTrigger>What-if simulation</AccordionTrigger>
              <AccordionContent>
                <div className="grid gap-3 pt-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm text-muted-foreground">
                      Try hypothetical inputs without saved case data.
                    </p>
                    {onWhatIf && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 gap-1 text-xs"
                          onClick={loadExampleWhatIfInputs}
                        >
                          <Sparkles className="h-3 w-3" aria-hidden="true" />
                          Load example values
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 gap-1 text-xs"
                          onClick={resetWhatIfInputs}
                        >
                          <RotateCcw className="h-3 w-3" aria-hidden="true" />
                          Reset
                        </Button>
                      </div>
                    )}
                  </div>
                  {onWhatIf && (
                    <form
                      className="grid gap-3"
                      onSubmit={(event) => {
                        event.preventDefault();
                        if (running || hasInputErrors) return;
                        const generation = ++requestGeneration.current;
                        setRunning(true);
                        setResult(null);
                        setRunError(null);
                        void (async () => {
                          try {
                            const next = await onWhatIf(live.flowId, {
                              snapshot: whatIfSnapshot,
                              currentState: currentState || undefined,
                              event: eventName || undefined,
                            });
                            if (generation !== requestGeneration.current)
                              return;
                            if (next.trace.logicHash !== live.logicHash) {
                              setRunError(
                                "Live logic changed during simulation. Review the refreshed flow and run again.",
                              );
                              setRefresh((value) => value + 1);
                              return;
                            }
                            setResultKind("simulation");
                            setResult({
                              ...next,
                              trace: redactExecutionTrace(next.trace, catalog),
                            });
                          } catch (error) {
                            if (generation === requestGeneration.current)
                              setRunError(
                                error instanceof Error
                                  ? error.message
                                  : String(error),
                              );
                          } finally {
                            if (generation === requestGeneration.current)
                              setRunning(false);
                          }
                        })();
                      }}
                    >
                      {whatIfFactIds.length > 0 && (
                        <div className="grid gap-2.5 rounded-md border border-border bg-muted/20 p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-foreground">
                              Inputs ({whatIfFactIds.length})
                            </span>
                            {whatIfFactIds.length > 6 && (
                              <Input
                                type="search"
                                aria-label="Filter simulation inputs"
                                placeholder="Filter inputs…"
                                className="h-7 w-48 max-w-full bg-background text-xs"
                                value={whatIfFilter}
                                onChange={(e) =>
                                  setWhatIfFilter(e.currentTarget.value)
                                }
                              />
                            )}
                          </div>
                          {filteredWhatIfFactIds.length > 0 ? (
                            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                              {filteredWhatIfFactIds.map((factId) => (
                                <WhatIfFactField
                                  key={factId}
                                  factId={factId}
                                  def={catalog.facts[factId]}
                                  catalog={catalog}
                                  snapshot={whatIfSnapshot}
                                  draft={rawDrafts[factId]}
                                  issue={issueByFactId.get(factId)}
                                  timezone={evalTimezone}
                                  advancedMode={advancedMode}
                                  onSetValue={handleSetTypedFactValue}
                                  onSetDraft={handleSetDraft}
                                  onClearBadNativeDate={
                                    handleClearBadNativeDate
                                  }
                                  onMarkBadNativeDate={handleMarkBadNativeDate}
                                />
                              ))}
                            </div>
                          ) : (
                            <p className="text-xs text-muted-foreground">
                              No matching inputs.
                            </p>
                          )}
                        </div>
                      )}

                      {(advancedMode || whatIfFactIds.length === 0) && (
                        <div className="grid gap-2 rounded-md border border-border p-2.5">
                          <Label className="grid gap-1 text-xs font-medium">
                            Snapshot (JSON)
                            <Textarea
                              className={cn(
                                "font-mono text-xs",
                                jsonError && "border-destructive",
                              )}
                              aria-invalid={jsonError ? true : undefined}
                              value={simulation}
                              onChange={(e) =>
                                handleSimulationJsonChange(
                                  e.currentTarget.value,
                                )
                              }
                            />
                          </Label>
                          {jsonError && (
                            <p className="text-xs font-medium text-destructive">
                              {jsonError}
                            </p>
                          )}
                          <div className="grid gap-2 sm:grid-cols-2">
                            <Label
                              htmlFor="live-current-state"
                              className="grid gap-1 text-xs font-medium"
                            >
                              Current state
                              <Input
                                id="live-current-state"
                                className="h-8"
                                value={currentState}
                                onChange={(e) =>
                                  setCurrentState(e.currentTarget.value)
                                }
                              />
                            </Label>
                            <Label
                              htmlFor="live-event"
                              className="grid gap-1 text-xs font-medium"
                            >
                              Event
                              <Input
                                id="live-event"
                                className="h-8"
                                value={eventName}
                                onChange={(e) =>
                                  setEventName(e.currentTarget.value)
                                }
                              />
                            </Label>
                          </div>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="submit"
                          size="sm"
                          disabled={running || hasInputErrors}
                        >
                          {running ? "Running…" : "Simulate"}
                        </Button>
                        {hasInputErrors && (
                          <span className="text-xs font-medium text-destructive">
                            Fix {pluralize(validationIssues.length, "input")}{" "}
                            before simulating.
                          </span>
                        )}
                      </div>
                    </form>
                  )}
                </div>
              </AccordionContent>
            </AccordionItem>
            <AccordionItem value="diagram">
              <AccordionTrigger>Flow diagram</AccordionTrigger>
              <AccordionContent>
                <div className="flex min-h-[520px] flex-col">
                  <FlowCanvas
                    doc={document}
                    catalog={catalog}
                    subflows={display?.subflows}
                    selectedStateId={selectedState}
                    onSelectState={setSelectedState}
                    onChangeDocument={() => {}}
                    diagnostics={redactStaticDiagnostics(
                      display.diagnostics,
                      catalog,
                    )}
                    evaluationResult={hasInputErrors ? null : verifiedResult}
                    advancedMode={advancedMode}
                    className="h-[calc(100vh-13rem)] min-h-[520px]"
                    readOnly
                  />
                </div>
                <div className="mt-2 grid justify-items-start gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      try {
                        setShareUrl(
                          encodeStudioHashUrl(
                            window.location.href,
                            createShareableLogicDocument(document, catalog),
                          ),
                        );
                        setRunError(null);
                      } catch (error) {
                        setRunError(
                          error instanceof Error
                            ? error.message
                            : String(error),
                        );
                      }
                    }}
                  >
                    Create definition-only share link
                  </Button>
                  {shareUrl && (
                    <Input
                      aria-label="Definition-only share link"
                      readOnly
                      value={shareUrl}
                    />
                  )}
                </div>
              </AccordionContent>
            </AccordionItem>
          </>
        )}
        {advancedMode && (
          <AccordionItem value="runtime">
            <AccordionTrigger>Technical details</AccordionTrigger>
            <AccordionContent>
              <dl className="grid gap-2 pt-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
                <div>
                  <dt className="text-muted-foreground">Last activated by</dt>
                  <dd>{live.lastActivatedBy || "—"}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Last activated at</dt>
                  <dd>
                    {live.lastActivatedAt ? (
                      <time dateTime={live.lastActivatedAt}>
                        {live.lastActivatedAt}
                      </time>
                    ) : (
                      "—"
                    )}
                  </dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-muted-foreground">Runtime logic hash</dt>
                  <dd>
                    {live.logicHash ? (
                      <code className="break-all">{live.logicHash}</code>
                    ) : (
                      "—"
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Bindings</dt>
                  <dd className="break-words">
                    {live.bindings.join(", ") || "—"}
                  </dd>
                </div>
                {live.shadowParitySummary && (
                  <div>
                    <dt>Shadow parity</dt>
                    <dd>
                      {live.shadowParitySummary.matchRatePct}% of{" "}
                      {live.shadowParitySummary.comparedCount} comparisons
                    </dd>
                  </div>
                )}
              </dl>
            </AccordionContent>
          </AccordionItem>
        )}
        <AccordionItem value="dictionary">
          <AccordionTrigger>Data dictionary</AccordionTrigger>
          <AccordionContent>
            <DataDictionary
              catalog={catalog}
              query={dictionaryQuery}
              onQueryChange={setDictionaryQuery}
              advancedMode={advancedMode}
            />
          </AccordionContent>
        </AccordionItem>
        {audit && (
          <AccordionItem value="audit">
            <AccordionTrigger>Audit timeline</AccordionTrigger>
            <AccordionContent>
              {audit
                .filter((entry) => entry.flowId === live.flowId)
                .map((entry) => (
                  <p key={JSON.stringify(entry)} className="text-sm">
                    {entry.createdAt} · {entry.action} · {entry.actor} ·{" "}
                    {entry.reason}
                  </p>
                ))}
            </AccordionContent>
          </AccordionItem>
        )}
        {hasFlowCapability(capability, "debugger") && receipts && (
          <AccordionItem value="receipts">
            <AccordionTrigger>Execution receipts</AccordionTrigger>
            <AccordionContent>
              <Accordion type="multiple">
                {receipts
                  .filter((receipt) => receipt.flowId === live.flowId)
                  .map((receipt) => (
                    <AccordionItem
                      key={receipt.traceId}
                      value={receipt.traceId}
                    >
                      <AccordionTrigger className="break-all">
                        {advancedMode
                          ? `${receipt.executedAt} · ${receipt.traceId} · v${receipt.version} · ${receipt.exitPort ?? "—"}`
                          : `${receipt.executedAt} · v${receipt.version} · ${receipt.exitPort ? formatExitPortLabel(receipt.exitPort, document) : "—"}`}
                      </AccordionTrigger>
                      <AccordionContent>
                        {advancedMode && (
                          <>
                            <p className="break-words text-xs text-muted-foreground">
                              Logic hash: {receipt.logicHash} · Snapshot hash:{" "}
                              {receipt.redactedSnapshotHash ?? "—"} ·{" "}
                              {receipt.durationMs} ms · Shadow match:{" "}
                              {String(receipt.shadowMatch ?? "—")}
                            </p>
                            <Waterfall spans={receipt.spans} />
                          </>
                        )}
                        {receipt.trace && (
                          <DecisionTrace
                            trace={redactExecutionTrace(receipt.trace, catalog)}
                            document={document}
                            catalog={catalog}
                            nodes={explanation?.nodes ?? []}
                            timezone={evalTimezone}
                            advancedMode={advancedMode}
                          />
                        )}
                      </AccordionContent>
                    </AccordionItem>
                  ))}
              </Accordion>
            </AccordionContent>
          </AccordionItem>
        )}
      </Accordion>
    </>
  );
}

function Waterfall({ spans }: { spans: ExecutionReceipt["spans"] }) {
  return (
    <Accordion type="single" collapsible className="border-t border-border">
      <AccordionItem value="waterfall" className="border-b-0">
        <AccordionTrigger className="py-2 text-xs text-muted-foreground">
          Execution waterfall
        </AccordionTrigger>
        <AccordionContent>
          <ul className="mt-2 divide-y divide-border text-xs">
            {spans.map((span) => (
              <li
                key={span.spanId}
                className="flex flex-wrap gap-x-2 break-words py-1"
              >
                <span>{span.name}</span>
                <span className="tabular-nums text-muted-foreground">
                  {span.durationMs.toFixed(2)} ms
                </span>
                <Badge
                  variant={
                    span.status === "ok"
                      ? "success"
                      : span.status === "timeout"
                        ? "warning"
                        : "destructive"
                  }
                >
                  {span.status === "ok" ? "OK" : labelForKey(span.status)}
                </Badge>
              </li>
            ))}
          </ul>
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  );
}
