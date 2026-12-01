import {
  CircleAlert,
  CircleCheck,
  Clock3,
  Info,
  LoaderCircle,
  TriangleAlert,
} from "lucide-react";
import * as React from "react";
import {
  createShareableLogicDocument,
  extractFactManifest,
  redactExecutionTrace,
  redactStaticDiagnostics,
} from "../core";
import type { FactCatalog } from "../core/catalog";
import type { explainLogicDocument } from "../core/explain";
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
import { FlowCanvas } from "./FlowCanvas";
import { FlowComposition } from "./FlowComposition";
import { FlowPurpose } from "./FlowPurpose";
import { encodeStudioHashUrl } from "./studioState";
import { traceEntryStatus } from "./tracePresentation";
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
import { Input } from "./ui/input";
import { Label } from "./ui/label";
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
  className?: string;
}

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

function labelForKey(key: string) {
  const label = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .replace(/\bid\b/gi, "ID");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function entityKeys(document: LogicDocument, catalog: FactCatalog) {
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

function displayValue(
  value: unknown,
  catalog?: FactCatalog,
  factId?: string,
): string {
  const match =
    factId &&
    catalog?.facts[factId]?.allowedValues?.find(
      (option) => option.value === value,
    );
  if (match) return match.label;
  if (Array.isArray(value))
    return value
      .map((entry) => displayValue(entry, catalog, factId))
      .join(", ");
  if (value == null) return "—";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function TraceFacts({
  facts,
  catalog,
}: { facts: readonly LeafTrace[]; catalog: FactCatalog }) {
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
                  {catalog.facts[leaf.fact]?.label ?? labelForKey(leaf.fact)}
                </span>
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
                {displayValue(leaf.actual, catalog, leaf.fact)}
              </TableCell>
              <TableCell className="whitespace-normal break-words align-top">
                {Object.hasOwn(leaf, "expected")
                  ? displayValue(leaf.expected, catalog, leaf.fact)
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
}: { entry: Parameters<typeof traceEntryStatus>[0] }) {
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
  catalog,
  nodes,
  showEvidence = true,
}: {
  trace: ExecutionTrace;
  catalog: FactCatalog;
  nodes: NonNullable<LogicLiveDetail["explanation"]>["nodes"];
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
                    {node?.label ?? labelForKey(step.stateId)}
                  </p>
                  {step.usedStub && (
                    <Badge variant="warning" className="gap-1">
                      <TriangleAlert className="h-3 w-3" aria-hidden="true" />
                      Used stub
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
                      <TraceStatus entry={entry} />
                    </div>
                    {entry.leafTraces.length > 0 && (
                      <TraceFacts facts={entry.leafTraces} catalog={catalog} />
                    )}
                  </div>
                ))}
                {!step.ruleTraces?.length && step.leafTraces?.length ? (
                  <TraceFacts facts={step.leafTraces} catalog={catalog} />
                ) : null}
                {rows?.length ? (
                  <ul className="grid min-w-0 gap-1.5">
                    {rows.map((row) => (
                      <li key={row.rowId} className="grid min-w-0 gap-1">
                        <div className="flex flex-wrap items-center gap-2 break-words">
                          <span>{row.label ?? labelForKey(row.rowId)}</span>
                          <TraceStatus entry={row} />
                        </div>
                        {row.cellTraces.length > 0 && (
                          <TraceFacts
                            facts={row.cellTraces}
                            catalog={catalog}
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
                      showEvidence={false}
                    />
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {showEvidence && (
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
}: LogicLiveViewerProps) {
  const [selectedId, setSelectedId] = React.useState(initialFlowId);
  const [query, setQuery] = React.useState("");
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
}: {
  catalog: FactCatalog;
  query: string;
  onQueryChange: (query: string) => void;
}) {
  const normalizedQuery = query.trim().toLowerCase();
  const facts = Object.values(catalog.facts).filter((fact) =>
    `${fact.id} ${fact.label} ${fact.description ?? ""}`
      .toLowerCase()
      .includes(normalizedQuery),
  );
  return (
    <div className="grid gap-2 pt-2">
      <Input
        aria-label="Search data dictionary"
        type="search"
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
                  {fact.label}
                </strong>
                <code className="break-all">{fact.id}</code>
              </p>
              {fact.description && <p>{fact.description}</p>}
              <p>
                Source:{" "}
                {fact.sourceId
                  ? catalog.sources[fact.sourceId]?.table
                  : fact.namespace}{" "}
                · Sensitivity: {fact.sensitivity ?? (fact.pii ? "pii" : "none")}
              </p>
              {fact.allowedValues && (
                <p>
                  Values:{" "}
                  {fact.allowedValues
                    .map((option) => `${option.label} (${option.value})`)
                    .join(", ")}
                </p>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No matching facts.</p>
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
> & { flow: LiveFlowRecord }) {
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
  const [simulation, setSimulation] = React.useState('{"db":{},"req":{}}');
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
  const verifiedResult =
    result?.trace.logicHash === live.logicHash ? result : null;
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
            <h2 className="break-words text-base font-semibold leading-6">
              {live.name}
            </h2>
            {live.description && (
              <CardDescription className="break-words">
                {live.description}
              </CardDescription>
            )}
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
            <dt className="text-muted-foreground">Runtime</dt>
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
            <dt className="text-muted-foreground">Runtime scopes</dt>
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
      {(live.draftBehindActive || live.catalogSkew || live.hasActiveStubs) && (
        <div className="border-b border-border px-3 py-3 sm:px-4">
          <Alert variant="warning">
            <TriangleAlert className="h-4 w-4" aria-hidden="true" />
            <AlertTitle>Runtime warnings</AlertTitle>
            <AlertDescription>
              <ul className="space-y-1">
                {live.hasActiveStubs && (
                  <li>
                    <strong>Active stubs.</strong> This flow has enabled subflow
                    stubs.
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
                    <strong>Draft behind live.</strong> The draft is based on a
                    different active version.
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
          <div className="space-y-3 px-3 py-3 sm:px-4">
            <FlowPurpose document={document} catalog={catalog} />
            <FlowComposition
              document={document}
              catalog={catalog}
              subflows={display?.subflows}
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
          {verifiedResult && decisionStatus && (
            <section
              aria-label={
                resultKind === "simulation"
                  ? "Simulation decision"
                  : "Dry-run decision"
              }
              className="grid min-w-0 gap-2 border-b border-border px-3 py-3 sm:px-4"
            >
              <Card className="min-w-0 gap-0 p-0">
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 px-3 pb-2 pt-3">
                  <CardTitle className="text-sm">
                    <h3>
                      {resultKind === "simulation"
                        ? "Simulated decision"
                        : "Live dry-run decision"}
                    </h3>
                  </CardTitle>
                  <Badge variant={decisionStatus.variant} className="gap-1">
                    <decisionStatus.Icon
                      className="h-3 w-3"
                      aria-hidden="true"
                    />
                    {decisionStatus.label}
                  </Badge>
                </CardHeader>
                <CardContent className="grid gap-2 px-3 pb-3">
                  <output className="block break-words text-base font-semibold leading-6 empty:hidden">
                    {verifiedResult.exitPort
                      ? (document.interface.exitPorts[verifiedResult.exitPort]
                          ?.description ?? labelForKey(verifiedResult.exitPort))
                      : null}
                    {verifiedResult.effects.length > 0 && (
                      <span className="ml-2 text-xs font-normal text-muted-foreground">
                        {verifiedResult.effects.length} planned{" "}
                        {verifiedResult.effects.length === 1
                          ? "effect"
                          : "effects"}
                      </span>
                    )}
                  </output>
                  <dl className="flex flex-wrap gap-x-4 gap-y-1 empty:hidden">
                    {Object.entries(verifiedResult.outcome).map(
                      ([key, value]) => (
                        <div className="break-words" key={key}>
                          <dt className="text-xs text-muted-foreground">
                            {labelForKey(key)}
                          </dt>
                          <dd className="text-sm font-semibold">
                            {displayValue(value)}
                          </dd>
                        </div>
                      ),
                    )}
                  </dl>
                </CardContent>
              </Card>
              {verifiedResult.error && (
                <Alert variant="destructive">
                  <CircleAlert className="h-4 w-4" aria-hidden="true" />
                  <AlertTitle>Evaluation failed</AlertTitle>
                  <AlertDescription className="break-words">
                    {verifiedResult.error}
                  </AlertDescription>
                </Alert>
              )}
              <div className="mt-1 border-t border-border pt-2">
                <h4 className="text-sm font-semibold">Decision path</h4>
                <DecisionTrace
                  trace={verifiedResult.trace}
                  catalog={catalog}
                  nodes={explanation?.nodes ?? []}
                />
              </div>
              {verifiedResult.observability && (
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
                      <h4 className="break-words text-sm font-medium">
                        {node.label}
                      </h4>
                      {node.description && (
                        <p className="break-words text-muted-foreground">
                          {node.description}
                        </p>
                      )}
                      {node.rules.length > 0 && (
                        <ul className="grid gap-1 text-muted-foreground">
                          {node.rules.map((rule) => (
                            <li key={rule.id} className="break-words">
                              {rule.label && (
                                <strong className="font-medium text-foreground">
                                  {rule.label} ·{" "}
                                </strong>
                              )}
                              {rule.when}
                              {rule.disabled && (
                                <span className="ml-2 text-xs">Disabled</span>
                              )}
                              {rule.target && (
                                <span className="font-medium text-foreground">
                                  {" → "}
                                  {explanation.nodes.find(
                                    ({ id }) => id === rule.target,
                                  )?.label ?? labelForKey(rule.target)}
                                </span>
                              )}
                            </li>
                          ))}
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
                <p className="text-sm text-muted-foreground">
                  Try hypothetical inputs without saved case data.
                </p>
                {onWhatIf && (
                  <form
                    className="grid gap-2 pt-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (running) return;
                      const generation = ++requestGeneration.current;
                      setRunning(true);
                      setResult(null);
                      setRunError(null);
                      void (async () => {
                        try {
                          const snapshot = JSON.parse(simulation);
                          if (
                            !snapshot ||
                            !snapshot.db ||
                            Array.isArray(snapshot.db) ||
                            typeof snapshot.db !== "object" ||
                            !snapshot.req ||
                            Array.isArray(snapshot.req) ||
                            typeof snapshot.req !== "object"
                          )
                            throw new Error("Provide db and req objects.");
                          const next = await onWhatIf(live.flowId, {
                            snapshot,
                            currentState: currentState || undefined,
                            event: eventName || undefined,
                          });
                          if (generation !== requestGeneration.current) return;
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
                    <Label className="grid gap-1 text-xs font-medium">
                      Snapshot (JSON)
                      <Textarea
                        className="font-mono"
                        value={simulation}
                        onChange={(e) => setSimulation(e.currentTarget.value)}
                      />
                    </Label>
                    <Label
                      htmlFor="live-current-state"
                      className="grid gap-1 text-xs font-medium"
                    >
                      Current state
                      <Input
                        id="live-current-state"
                        value={currentState}
                        onChange={(e) => setCurrentState(e.currentTarget.value)}
                      />
                    </Label>
                    <Label
                      htmlFor="live-event"
                      className="grid gap-1 text-xs font-medium"
                    >
                      Event
                      <Input
                        id="live-event"
                        value={eventName}
                        onChange={(e) => setEventName(e.currentTarget.value)}
                      />
                    </Label>
                    <Button
                      type="submit"
                      size="sm"
                      className="justify-self-start"
                      disabled={running}
                    >
                      Simulate
                    </Button>
                  </form>
                )}
              </AccordionContent>
            </AccordionItem>
            <AccordionItem value="diagram">
              <AccordionTrigger>Flow diagram</AccordionTrigger>
              <AccordionContent>
                <FlowCanvas
                  doc={document}
                  selectedStateId={selectedState}
                  onSelectState={setSelectedState}
                  onChangeDocument={() => {}}
                  diagnostics={redactStaticDiagnostics(
                    display.diagnostics,
                    catalog,
                  )}
                  evaluationResult={verifiedResult}
                  readOnly
                />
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
        <AccordionItem value="runtime">
          <AccordionTrigger>Runtime details</AccordionTrigger>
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
        <AccordionItem value="dictionary">
          <AccordionTrigger>Data dictionary</AccordionTrigger>
          <AccordionContent>
            <DataDictionary
              catalog={catalog}
              query={dictionaryQuery}
              onQueryChange={setDictionaryQuery}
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
                        {receipt.executedAt} · {receipt.traceId} · v
                        {receipt.version} · {receipt.exitPort}
                      </AccordionTrigger>
                      <AccordionContent>
                        <p className="break-words text-xs text-muted-foreground">
                          Logic hash: {receipt.logicHash} · Snapshot hash:{" "}
                          {receipt.redactedSnapshotHash ?? "—"} ·{" "}
                          {receipt.durationMs} ms · Shadow match:{" "}
                          {String(receipt.shadowMatch ?? "—")}
                        </p>
                        <Waterfall spans={receipt.spans} />
                        {receipt.trace && (
                          <DecisionTrace
                            trace={redactExecutionTrace(receipt.trace, catalog)}
                            catalog={catalog}
                            nodes={explanation?.nodes ?? []}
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
