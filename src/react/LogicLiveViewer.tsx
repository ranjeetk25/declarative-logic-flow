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
    <li>
      <span className="font-medium">{label}</span>{" "}
      {leaf.passed ? "matched" : "did not match"}
      {" · Actual "}
      {displayValue(leaf.actual, catalog, leaf.fact)}
      {Object.hasOwn(leaf, "expected") && (
        <>
          {" · Expected "}
          {displayValue(leaf.expected, catalog, leaf.fact)}
        </>
      )}
      {leaf.detail && (
        <>
          {" · "}
          {leaf.detail}
        </>
      )}
    </li>
  );
}

function DecisionTrace({
  trace,
  catalog,
  nodes,
}: {
  trace: ExecutionTrace;
  catalog: FactCatalog;
  nodes: NonNullable<LogicLiveDetail["explanation"]>["nodes"];
}) {
  return (
    <ol className="list-inside list-decimal space-y-1 text-sm">
      {trace.steps.map((step, index) => {
        const node = nodes.find(({ id }) => id === step.stateId);
        const rule = node?.rules.find(({ id }) => id === step.matchedRuleId);
        const rows = step.rowTraces?.filter((row) => row.enabled);
        return (
          <li
            key={`${step.stateId}:${index}`}
            className="rounded-md border border-border p-2"
          >
            <strong>{node?.label ?? labelForKey(step.stateId)}</strong>
            {rule && (
              <p className="ml-4">
                {rule.label ? `${rule.label} · ` : ""}
                {rule.when}
              </p>
            )}
            {step.ruleTraces
              ?.filter((entry) => entry.enabled)
              .map((entry) => (
                <div key={entry.ruleId} className="ml-4 text-sm">
                  <strong>{entry.label ?? labelForKey(entry.ruleId)}</strong> ·{" "}
                  {entry.selected
                    ? "Selected"
                    : entry.matched
                      ? "Matched"
                      : "Did not match"}
                  <ul className="ml-4 list-inside list-disc">
                    {entry.leafTraces.map((leaf, i) => (
                      <TraceFact
                        key={`${leaf.fact}:${i}`}
                        leaf={leaf}
                        catalog={catalog}
                      />
                    ))}
                  </ul>
                </div>
              ))}
            {step.leafTraces?.length ? (
              <ul className="ml-4 list-inside list-disc">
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
              <ul className="ml-4 list-inside list-disc">
                {rows.map((row) => (
                  <li key={row.rowId}>
                    {row.label ?? labelForKey(row.rowId)} ·{" "}
                    {row.selected
                      ? "Selected"
                      : row.matched
                        ? "Matched"
                        : "Did not match"}
                    <ul className="ml-4 list-inside list-disc">
                      {row.cellTraces.map((leaf, i) => (
                        <TraceFact
                          key={`${leaf.fact}:${i}`}
                          leaf={leaf}
                          catalog={catalog}
                        />
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            ) : null}
            {step.subflowTrace && (
              <div className="ml-4 mt-2">
                <DecisionTrace
                  trace={step.subflowTrace}
                  catalog={catalog}
                  nodes={[]}
                />
              </div>
            )}
          </li>
        );
      })}
    </ol>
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
    ].some((value) => value?.toLowerCase().includes(query.toLowerCase())),
  );
  const flow = flows.find(({ flowId }) => flowId === selectedId) ?? flows[0];
  return (
    <section
      aria-label="Live logic explorer"
      className={cn("grid min-w-0 gap-6", className)}
    >
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight">
            Live explorer
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Read the rules in use and see how they apply to a case.
          </p>
        </div>
        <details className="relative min-w-0 max-w-full">
          <summary className="cursor-pointer rounded-md border border-border bg-card px-3 py-2 text-sm font-medium">
            {flow ? `Flow: ${flow.name}` : "Select a flow"}
          </summary>
          <div className="absolute left-0 z-20 mt-2 w-72 max-w-[calc(100vw-1.5rem)] rounded-lg border bg-popover p-3 shadow-lg sm:left-auto sm:right-0">
            <label
              htmlFor="live-flow-search"
              className="mt-3 grid gap-1 text-sm"
            >
              Find a flow
              <Input
                id="live-flow-search"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
                placeholder="Name, owner, team, tag, fact or outcome"
              />
            </label>
            <div className="mt-2 grid max-h-48 gap-1 overflow-auto">
              {filtered.map(({ flowId, name }) => (
                <Button
                  key={flowId}
                  type="button"
                  variant="ghost"
                  className="justify-start"
                  onClick={(event) => {
                    setSelectedId(flowId);
                    onSelectFlow?.(flowId);
                    event.currentTarget
                      .closest("details")
                      ?.removeAttribute("open");
                  }}
                >
                  {name}
                </Button>
              ))}
              {filtered.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  No matching flows.
                </p>
              )}
            </div>
          </div>
        </details>
      </div>
      {flow ? (
        <>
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
        </>
      ) : (
        <p className="text-sm text-muted-foreground">No flows registered.</p>
      )}
    </section>
  );
}

function DataDictionary({ catalog }: { catalog: FactCatalog }) {
  const [query, setQuery] = React.useState("");
  return (
    <div className="grid gap-2 py-2">
      <Input
        aria-label="Search data dictionary"
        value={query}
        onChange={(e) => setQuery(e.currentTarget.value)}
      />
      {Object.values(catalog.facts)
        .filter((fact) =>
          `${fact.id} ${fact.label} ${fact.description ?? ""}`
            .toLowerCase()
            .includes(query.toLowerCase()),
        )
        .map((fact) => (
          <div key={fact.id} className="rounded border p-2 text-sm">
            <strong>{fact.label}</strong> <code>{fact.id}</code>
            <p>{fact.description}</p>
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
          </div>
        ))}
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
      {(live.draftBehindActive || live.catalogSkew || live.hasActiveStubs) && (
        <div className="flex flex-wrap items-center gap-2">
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
        <p role="alert" className="text-sm text-destructive">
          {loadError}
        </p>
      )}
      {!display && !loadError && (
        <output className="text-sm text-muted-foreground">
          Loading live flow…
        </output>
      )}
      {display && !document && (
        <p className="text-sm text-muted-foreground">
          No declarative document is available for this runtime binding.
        </p>
      )}
      {document && (
        <>
          <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(19rem,25rem)]">
            {explanation && (
              <section
                aria-label="Business rules"
                className="min-w-0 overflow-hidden rounded-xl border border-border bg-card"
              >
                <div className="border-b border-border px-4 py-4 sm:px-5">
                  <h3 className="text-base font-semibold">Business rules</h3>
                  {explanation.description && (
                    <p className="mt-1 max-w-prose text-sm text-muted-foreground">
                      {explanation.description}
                    </p>
                  )}
                  {explanation.coverageGaps.map((gap) => (
                    <p key={JSON.stringify(gap)} className="text-sm">
                      Coverage: {gap.summary}
                    </p>
                  ))}
                </div>
                <div className="divide-y divide-border">
                  {explanation.nodes.map((node) => (
                    <div
                      key={node.id}
                      className="grid min-w-0 gap-1 px-4 py-3 sm:px-5"
                    >
                      <h4 className="text-sm font-semibold">{node.label}</h4>
                      {node.description && (
                        <p className="text-sm text-muted-foreground">
                          {node.description}
                        </p>
                      )}
                      {node.rules.length > 0 && (
                        <ul className="grid gap-1 text-sm text-muted-foreground">
                          {node.rules.map((rule) => (
                            <li
                              key={rule.id}
                              className="break-words leading-relaxed"
                            >
                              {rule.label && (
                                <strong className="font-medium text-foreground">
                                  {rule.label} ·{" "}
                                </strong>
                              )}
                              {rule.when}
                              {rule.disabled && (
                                <Badge variant="outline">DISABLED</Badge>
                              )}
                              {rule.target && (
                                <>
                                  {" → "}
                                  <span className="font-medium text-foreground">
                                    {explanation.nodes.find(
                                      ({ id }) => id === rule.target,
                                    )?.label ?? labelForKey(rule.target)}
                                  </span>
                                </>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}
            {isRunnable && hasFlowCapability(capability, "debugger") && (
              <form
                onSubmit={(event) => void dryRun(event)}
                className="grid min-w-0 gap-4 rounded-xl border border-border bg-card p-4 sm:p-5"
              >
                <div>
                  <h3 className="text-base font-semibold">
                    Explain a decision
                  </h3>
                  <p className="text-sm text-muted-foreground">
                    Preview how the live rules evaluate a saved case.
                  </p>
                </div>
                {searchEntities && (
                  <div className="grid gap-1">
                    <label
                      htmlFor="live-entity-search"
                      className="text-sm font-medium"
                    >
                      Find a case
                    </label>
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Input
                        id="live-entity-search"
                        className="w-auto min-w-0 flex-1"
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
                  <div className="grid gap-2 sm:grid-cols-2">
                    {keys.map((key) => (
                      <label
                        key={key}
                        htmlFor={`live-entity-${key}`}
                        className="grid min-w-0 gap-1 text-sm font-medium"
                      >
                        {labelForKey(key)}
                        <Input
                          id={`live-entity-${key}`}
                          name={key}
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
          </div>
          {runError && (
            <p role="alert" className="text-sm text-destructive">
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
              className="grid gap-2 rounded-md border border-border p-3"
            >
              <h3 className="font-medium">
                {resultKind === "simulation"
                  ? "Simulated decision"
                  : "Live dry-run decision"}
              </h3>
              <p className="text-sm">
                {verifiedResult.exitPort
                  ? (document.interface.exitPorts[verifiedResult.exitPort]
                      ?.description ?? labelForKey(verifiedResult.exitPort))
                  : labelForKey(verifiedResult.status)}
                {verifiedResult.effects.length > 0 && (
                  <> · {verifiedResult.effects.length} planned effects</>
                )}
              </p>
              {verifiedResult.error && (
                <p role="alert" className="text-sm text-destructive">
                  {verifiedResult.error}
                </p>
              )}
              <dl className="grid gap-1 text-sm">
                {Object.entries(verifiedResult.outcome).map(([key, value]) => (
                  <div key={key}>
                    <dt className="inline font-medium">{labelForKey(key)}</dt>{" "}
                    <dd className="inline">{displayValue(value)}</dd>
                  </div>
                ))}
              </dl>
              <DecisionTrace
                trace={verifiedResult.trace}
                catalog={catalog}
                nodes={explanation?.nodes ?? []}
              />
              {verifiedResult.observability && (
                <Waterfall spans={verifiedResult.observability.spans} />
              )}
            </section>
          )}
        </>
      )}
      <details className="rounded-xl border border-border bg-card">
        <summary className="cursor-pointer px-4 py-3 text-sm font-semibold sm:px-5">
          Tools and activity
        </summary>
        <div className="grid min-w-0 gap-2 border-t border-border p-4 sm:px-5">
          {document && (
            <>
              <details className="rounded-md border border-border p-3">
                <summary>What-if simulation</summary>
                <p>Try hypothetical inputs without saved case data.</p>
                {onWhatIf && (
                  <form
                    className="grid gap-2 border-t pt-3"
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
                    <h3 className="font-medium">Advanced inputs</h3>
                    <label>
                      Snapshot (JSON)
                      <textarea
                        className="w-full rounded border p-2"
                        value={simulation}
                        onChange={(e) => setSimulation(e.currentTarget.value)}
                      />
                    </label>
                    <label htmlFor="live-current-state">
                      Current state
                      <Input
                        id="live-current-state"
                        value={currentState}
                        onChange={(e) => setCurrentState(e.currentTarget.value)}
                      />
                    </label>
                    <label htmlFor="live-event">
                      Event
                      <Input
                        id="live-event"
                        value={eventName}
                        onChange={(e) => setEventName(e.currentTarget.value)}
                      />
                    </label>
                    <Button type="submit" size="sm" disabled={running}>
                      Simulate
                    </Button>
                  </form>
                )}
              </details>
              <details className="rounded-md border border-border p-3">
                <summary>Flow diagram</summary>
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
                <div>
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
              </details>
            </>
          )}
          <details className="rounded-md border border-border p-3">
            <summary>Runtime details</summary>
            <div className="mb-3 mt-2 flex flex-wrap items-center gap-2">
              <Badge variant="outline">
                {bindingLabels[live.bindingStatus]}
              </Badge>
              <Badge variant="outline">
                {labelForKey(live.runtimeMode)} mode
              </Badge>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={running}
                onClick={() => {
                  setRunError(null);
                  setRefresh((value) => value + 1);
                }}
              >
                Refresh flow
              </Button>
            </div>
            <dl className="grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <dt className="text-muted-foreground">Active version</dt>
                <dd>
                  {live.activeVersion === null ? "—" : `v${live.activeVersion}`}
                </dd>
              </div>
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
                <dt className="text-muted-foreground">Runtime scopes</dt>
                <dd>
                  {live.runtimeScopes
                    .map((scope) => `${scope.label} (${scope.mode})`)
                    .join(", ") || "No scopes declared"}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Bindings</dt>
                <dd>{live.bindings.join(", ") || "—"}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Owner</dt>
                <dd>
                  {[live.ownerTeam, ...(live.owners ?? [])]
                    .filter(Boolean)
                    .join(", ") || "—"}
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
            <details>
              <summary>Data dictionary</summary>
              <DataDictionary catalog={catalog} />
            </details>
          </details>
          {audit && (
            <details>
              <summary>Audit timeline</summary>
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
            <details>
              <summary>Execution receipts</summary>
              {receipts
                .filter((receipt) => receipt.flowId === live.flowId)
                .map((receipt) => (
                  <details key={receipt.traceId}>
                    <summary>
                      {receipt.executedAt} · {receipt.traceId} · v
                      {receipt.version} · {receipt.exitPort}
                    </summary>
                    <p>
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
                  </details>
                ))}
            </details>
          )}
        </div>
      </details>
    </>
  );
}

function Waterfall({ spans }: { spans: ExecutionReceipt["spans"] }) {
  return (
    <section aria-label="Execution waterfall">
      <h4>Execution waterfall</h4>
      {spans.map((span) => (
        <div key={span.spanId} className="text-sm">
          {span.name} · {span.durationMs.toFixed(2)} ms · {span.status}
        </div>
      ))}
    </section>
  );
}
