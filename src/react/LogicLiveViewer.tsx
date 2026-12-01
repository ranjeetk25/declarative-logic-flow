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
  EvaluationResult,
  ExecutionTrace,
  LeafTrace,
  LogicDocument,
  StaticDiagnostic,
} from "../core/types";
import { FlowCanvas } from "./FlowCanvas";
import { encodeStudioHashUrl } from "./studioState";
import { traceEntryStatus } from "./tracePresentation";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { cn } from "./ui/cn";
import { Input } from "./ui/input";

export interface LogicLiveDetail {
  live: LiveFlowRecord;
  document: LogicDocument | null;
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

function TraceFact({
  leaf,
  catalog,
}: { leaf: LeafTrace; catalog: FactCatalog }) {
  const label = catalog.facts[leaf.fact]?.label ?? labelForKey(leaf.fact);
  return (
    <li className="grid min-w-0 gap-1 px-2.5 py-2 text-xs sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)]">
      <span className="break-words font-medium">
        {label}{" "}
        <span
          className={leaf.passed ? "text-muted-foreground" : "text-destructive"}
        >
          {leaf.passed ? "matched" : "did not match"}
        </span>
      </span>
      <span className="break-words">
        <span className="text-muted-foreground">Actual </span>
        {displayValue(leaf.actual, catalog, leaf.fact)}
      </span>
      {Object.hasOwn(leaf, "expected") && (
        <span className="break-words">
          <span className="text-muted-foreground">Expected </span>
          {displayValue(leaf.expected, catalog, leaf.fact)}
        </span>
      )}
      {leaf.detail && (
        <span className="break-words text-muted-foreground sm:col-span-3">
          {leaf.detail}
        </span>
      )}
    </li>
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
                <p className="break-words font-medium">
                  {node?.label ?? labelForKey(step.stateId)}
                  {step.usedStub && (
                    <span className="ml-2 text-xs font-normal text-destructive">
                      Used stub
                    </span>
                  )}
                </p>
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
                    <p className="flex flex-wrap items-baseline gap-x-2 break-words text-sm">
                      <span>{entry.label ?? labelForKey(entry.ruleId)}</span>
                      <span
                        className={cn(
                          "text-xs",
                          entry.selected
                            ? "font-medium text-foreground"
                            : "text-muted-foreground",
                        )}
                      >
                        {traceEntryStatus(entry)}
                      </span>
                    </p>
                    {entry.leafTraces.length > 0 && (
                      <ul className="divide-y divide-border rounded-md border border-border bg-muted/30">
                        {entry.leafTraces.map((leaf, i) => (
                          <TraceFact
                            key={`${leaf.fact}:${i}`}
                            leaf={leaf}
                            catalog={catalog}
                          />
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
                {!step.ruleTraces?.length && step.leafTraces?.length ? (
                  <ul className="divide-y divide-border rounded-md border border-border bg-muted/30">
                    {step.leafTraces.map((leaf, i) => (
                      <TraceFact
                        key={`${leaf.fact}:${i}`}
                        leaf={leaf}
                        catalog={catalog}
                      />
                    ))}
                  </ul>
                ) : null}
                {rows?.length ? (
                  <ul className="grid min-w-0 gap-1.5">
                    {rows.map((row) => (
                      <li key={row.rowId} className="grid min-w-0 gap-1">
                        <p className="flex flex-wrap items-baseline gap-x-2 break-words">
                          <span>{row.label ?? labelForKey(row.rowId)}</span>
                          <span
                            className={cn(
                              "text-xs",
                              row.selected
                                ? "font-medium text-foreground"
                                : "text-muted-foreground",
                            )}
                          >
                            {traceEntryStatus(row)}
                          </span>
                        </p>
                        {row.cellTraces.length > 0 && (
                          <ul className="divide-y divide-border rounded-md border border-border bg-muted/30">
                            {row.cellTraces.map((leaf, i) => (
                              <TraceFact
                                key={`${leaf.fact}:${i}`}
                                leaf={leaf}
                                catalog={catalog}
                              />
                            ))}
                          </ul>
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
        <details className="border-t border-border py-2">
          <summary className="cursor-pointer text-xs font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
            Evaluation evidence
          </summary>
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
        </details>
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
    <section
      aria-label="Live logic explorer"
      className={cn(
        "grid min-w-0 overflow-hidden rounded-lg border border-border bg-background text-foreground lg:grid-cols-[13rem_minmax(0,1fr)] xl:grid-cols-[15rem_minmax(0,1fr)]",
        className,
      )}
    >
      <nav
        aria-label="Live flows"
        className="min-w-0 border-b border-border bg-muted/30 p-3 lg:border-b-0 lg:border-r"
      >
        <label htmlFor={searchId} className="sr-only">
          Find a flow
        </label>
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
    </section>
  );
}

function DataDictionary({ catalog }: { catalog: FactCatalog }) {
  const [query, setQuery] = React.useState("");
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
        onChange={(e) => setQuery(e.currentTarget.value)}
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
  const [showDiagram, setShowDiagram] = React.useState(false);
  const [simulation, setSimulation] = React.useState('{"db":{},"req":{}}');
  const [currentState, setCurrentState] = React.useState("");
  const [eventName, setEventName] = React.useState("");
  const [entityQuery, setEntityQuery] = React.useState("");
  const [entities, setEntities] = React.useState<
    readonly EntitySearchResult[] | null
  >(null);
  const [searching, setSearching] = React.useState(false);
  const [shareUrl, setShareUrl] = React.useState("");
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
      <header className="grid min-w-0 gap-3 border-b border-border bg-gradient-to-r from-accent/60 to-card px-3 py-3 sm:px-4">
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
          <div className="min-w-0 flex-1">
            <h2 className="break-words text-base font-semibold leading-6">
              {live.name}
            </h2>
            {live.description && (
              <p className="break-words text-sm text-muted-foreground">
                {live.description}
              </p>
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
            <dd className="grid break-words font-medium">
              <span>{labelForKey(live.runtimeMode)} mode</span>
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
      </header>
      {(live.draftBehindActive || live.catalogSkew || live.hasActiveStubs) && (
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 sm:px-4">
          {live.draftBehindActive && (
            <Badge variant="destructive">Draft behind live</Badge>
          )}
          {live.catalogSkew && (
            <Badge variant="destructive">Catalog drift</Badge>
          )}
          {live.hasActiveStubs && (
            <Badge variant="destructive">Active stubs</Badge>
          )}
        </div>
      )}
      {loadError && (
        <p role="alert" className="px-3 py-3 text-sm text-destructive sm:px-4">
          {loadError}
        </p>
      )}
      {!display && !loadError && (
        <output className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
          Loading live flow…
        </output>
      )}
      {display && !document && (
        <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
          No declarative document is available for this runtime binding.
        </p>
      )}
      {document && (
        <>
          {isRunnable && hasFlowCapability(capability, "debugger") && (
            <form
              onSubmit={(event) => void dryRun(event)}
              className="grid min-w-0 gap-3 border-b border-border px-3 py-3 sm:px-4"
            >
              <h3 className="text-sm font-semibold">Explain a decision</h3>
              {searchEntities && (
                <div className="grid gap-1">
                  <label
                    htmlFor="live-entity-search"
                    className="text-xs font-medium"
                  >
                    Find a case
                  </label>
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
                    <label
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
                    </label>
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
            <p
              role="alert"
              className="border-b border-border px-3 py-3 text-sm text-destructive sm:px-4"
            >
              {runError}
            </p>
          )}
          {verifiedResult && (
            <section
              aria-label={
                resultKind === "simulation"
                  ? "Simulation decision"
                  : "Dry-run decision"
              }
              className="grid min-w-0 gap-2 border-b border-border px-3 py-3 sm:px-4"
            >
              <div className="grid min-w-0 gap-1.5 rounded-lg bg-[#102d29] bg-[radial-gradient(ellipse_at_92%_0%,#284b70,transparent_84%),linear-gradient(105deg,#102d29,#1b493d)] px-3 py-2.5 text-white">
                <h3 className="text-xs font-medium text-[#cce3dc]">
                  {resultKind === "simulation"
                    ? "Simulated decision"
                    : "Live dry-run decision"}
                </h3>
                <output className="block break-words text-base font-semibold leading-6">
                  {verifiedResult.exitPort
                    ? (document.interface.exitPorts[verifiedResult.exitPort]
                        ?.description ?? labelForKey(verifiedResult.exitPort))
                    : labelForKey(verifiedResult.status)}
                  {verifiedResult.effects.length > 0 && (
                    <span className="ml-2 text-xs font-normal text-[#cce3dc]">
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
                        <dt className="text-xs text-[#cce3dc]">
                          {labelForKey(key)}
                        </dt>
                        <dd className="text-sm font-semibold">
                          {displayValue(value)}
                        </dd>
                      </div>
                    ),
                  )}
                </dl>
              </div>
              {verifiedResult.error && (
                <p role="alert" className="text-sm text-destructive">
                  {verifiedResult.error}
                </p>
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
      <div className="grid min-w-0 divide-y divide-border border-t border-border [&_summary]:cursor-pointer [&_summary]:focus-visible:outline-none [&_summary]:focus-visible:ring-1 [&_summary]:focus-visible:ring-ring">
        {explanation && (
          <details
            className="px-3 py-2.5 sm:px-4"
            open={
              !isRunnable ||
              !hasFlowCapability(capability, "debugger") ||
              undefined
            }
          >
            <summary className="text-sm font-medium">Business rules</summary>
            <div className="grid gap-2 pt-2 text-sm">
              {explanation.description &&
                explanation.description !== live.description && (
                  <p className="max-w-prose text-muted-foreground">
                    {explanation.description}
                  </p>
                )}
              {explanation.coverageGaps.map((gap) => (
                <p key={JSON.stringify(gap)} className="text-muted-foreground">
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
          </details>
        )}
        {document && (
          <>
            <details className="px-3 py-2.5 sm:px-4">
              <summary className="text-sm font-medium">
                What-if simulation
              </summary>
              <p className="pt-2 text-sm text-muted-foreground">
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
                  <label className="grid gap-1 text-xs font-medium">
                    Snapshot (JSON)
                    <textarea
                      className="min-h-20 w-full rounded-md border border-input bg-background p-2 font-mono text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      value={simulation}
                      onChange={(e) => setSimulation(e.currentTarget.value)}
                    />
                  </label>
                  <label
                    htmlFor="live-current-state"
                    className="grid gap-1 text-xs font-medium"
                  >
                    Current state
                    <Input
                      id="live-current-state"
                      value={currentState}
                      onChange={(e) => setCurrentState(e.currentTarget.value)}
                    />
                  </label>
                  <label
                    htmlFor="live-event"
                    className="grid gap-1 text-xs font-medium"
                  >
                    Event
                    <Input
                      id="live-event"
                      value={eventName}
                      onChange={(e) => setEventName(e.currentTarget.value)}
                    />
                  </label>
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
            </details>
            <details
              className="px-3 py-2.5 sm:px-4"
              open={showDiagram}
              onToggle={(event) => setShowDiagram(event.currentTarget.open)}
            >
              <summary className="text-sm font-medium">Flow diagram</summary>
              {showDiagram && (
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
              )}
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
                        error instanceof Error ? error.message : String(error),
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
            </details>
          </>
        )}
        <details className="px-3 py-2.5 sm:px-4">
          <summary className="text-sm font-medium">Runtime details</summary>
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
              <dd className="break-words">{live.bindings.join(", ") || "—"}</dd>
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
        </details>
        <details className="px-3 py-2.5 sm:px-4">
          <summary className="text-sm font-medium">Data dictionary</summary>
          <DataDictionary catalog={catalog} />
        </details>
        {audit && (
          <details className="px-3 py-2.5 sm:px-4">
            <summary className="text-sm font-medium">Audit timeline</summary>
            {audit
              .filter((entry) => entry.flowId === live.flowId)
              .map((entry) => (
                <p key={JSON.stringify(entry)} className="text-sm">
                  {entry.createdAt} · {entry.action} · {entry.actor} ·{" "}
                  {entry.reason}
                </p>
              ))}
          </details>
        )}
        {hasFlowCapability(capability, "debugger") && receipts && (
          <details className="px-3 py-2.5 sm:px-4">
            <summary className="text-sm font-medium">
              Execution receipts
            </summary>
            {receipts
              .filter((receipt) => receipt.flowId === live.flowId)
              .map((receipt) => (
                <details
                  key={receipt.traceId}
                  className="mt-2 border-t border-border pt-2 text-sm"
                >
                  <summary className="break-words">
                    {receipt.executedAt} · {receipt.traceId} · v
                    {receipt.version} · {receipt.exitPort}
                  </summary>
                  <p className="break-words text-xs text-muted-foreground">
                    Logic hash: {receipt.logicHash} · Snapshot hash:{" "}
                    {receipt.redactedSnapshotHash ?? "—"} · {receipt.durationMs}{" "}
                    ms · Shadow match: {String(receipt.shadowMatch ?? "—")}
                  </p>
                  <Waterfall spans={receipt.spans} />
                  {receipt.trace && (
                    <DecisionTrace
                      trace={redactExecutionTrace(receipt.trace, catalog)}
                      catalog={catalog}
                      nodes={explanation?.nodes ?? []}
                    />
                  )}
                </details>
              ))}
          </details>
        )}
      </div>
    </>
  );
}

function Waterfall({ spans }: { spans: ExecutionReceipt["spans"] }) {
  return (
    <details className="border-t border-border py-2">
      <summary className="cursor-pointer text-xs font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
        Execution waterfall
      </summary>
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
            <span className="text-muted-foreground">{span.status}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
