import { TriangleAlert } from "lucide-react";
import type { FactCatalog } from "../core/catalog";
import { extractFactManifest } from "../core/manifest";
import { formatSubflowKey } from "../core/subflow";
import type { LogicDocument, LogicStateNode } from "../core/types";
import type { LogicStudioProps } from "./types";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";

function targets(state: LogicStateNode): string[] {
  switch (state.kind) {
    case "branch":
      return [
        ...state.rules
          .filter((rule) => rule.enabled !== false)
          .map((rule) => rule.target),
        state.defaultTarget,
      ];
    case "decisionTable":
      return [
        ...state.rows
          .filter((row) => row.enabled !== false)
          .map((row) => row.target),
        state.defaultTarget,
      ].filter((target): target is string => Boolean(target));
    case "compute":
      return [state.next];
    case "step":
      return state.transitions.map((transition) => transition.target);
    case "subflow":
      return [
        ...Object.values(state.outputRoutes),
        ...(state.defaultTarget ? [state.defaultTarget] : []),
      ];
    case "terminal":
      return [];
  }
}

function orderedStates(
  document: LogicDocument,
): { id: string; reachable: boolean }[] {
  const visited = new Set<string>();
  const queue = [document.logic.initialState];
  const ordered: { id: string; reachable: boolean }[] = [];
  while (queue.length) {
    const id = queue.shift();
    if (!id || visited.has(id) || !document.logic.states[id]) continue;
    visited.add(id);
    ordered.push({ id, reachable: true });
    queue.push(...targets(document.logic.states[id]));
  }
  for (const id of Object.keys(document.logic.states)) {
    if (!visited.has(id)) ordered.push({ id, reachable: false });
  }
  return ordered;
}

function factLabel(id: string, catalog: FactCatalog): string {
  return catalog.facts[id]?.label ?? id;
}

function terminalFields(document: LogicDocument, port: string): string[] {
  const fields = new Set<string>();
  for (const state of Object.values(document.logic.states)) {
    if (state.kind !== "terminal" || state.exitPort !== port) continue;
    for (const key of Object.keys(state.output ?? {})) fields.add(key);
    for (const key of Object.keys(state.outputExpressions ?? {}))
      fields.add(key);
  }
  return [...fields];
}

function Fields({ values }: { values: readonly string[] }) {
  return values.length ? (
    <span>{values.join(", ")}</span>
  ) : (
    <span className="text-muted-foreground">None declared</span>
  );
}

/** Read-only overview of the declared composition and output contracts. */
export function FlowComposition({
  document,
  catalog,
  subflows,
}: {
  document: LogicDocument;
  catalog: FactCatalog;
  subflows?: LogicStudioProps["subflows"];
}) {
  const states = orderedStates(document);
  const children = states.filter(
    ({ id }) => document.logic.states[id]?.kind === "subflow",
  );
  return (
    <section
      aria-label="Flow composition"
      className="grid items-start gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(15rem,0.36fr)]"
    >
      <div className="min-w-0 lg:col-span-2">
        <h2 className="text-base font-semibold">Flow composition</h2>
        <p className="text-sm text-muted-foreground">
          Possible paths from the initial state. Branches are alternatives; list
          order does not guarantee execution order.
        </p>
      </div>
      {children.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          This flow has no child flows.
        </p>
      ) : (
        <ol className="min-w-0 space-y-2">
          {children.map(({ id, reachable }) => {
            const state = document.logic.states[id];
            if (!state || state.kind !== "subflow") return null;
            const candidate =
              subflows?.[formatSubflowKey(state.flowRef)] ??
              subflows?.[state.flowRef.flowId];
            const child =
              candidate &&
              (!state.flowRef.version ||
                state.flowRef.version === "latest" ||
                String(candidate.version) === state.flowRef.version) &&
              (!state.flowRef.pinnedLogicHash ||
                candidate.contract.logicHash === state.flowRef.pinnedLogicHash)
                ? candidate
                : undefined;
            const manifest = child
              ? extractFactManifest(child, catalog)
              : undefined;
            const reads =
              manifest && child
                ? [
                    ...new Set([
                      ...child.interface.inputs,
                      ...manifest.dbFactIds,
                      ...manifest.reqFactIds,
                      ...manifest.unknownFactIds,
                    ]),
                  ]
                : [];
            return (
              <li key={id}>
                <Card>
                  <CardHeader className="gap-2 p-4 pb-2 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <CardTitle className="text-sm">
                        {state.label || child?.name || state.flowRef.flowId}
                      </CardTitle>
                      <p
                        className="mt-1 text-xs text-muted-foreground"
                        title={`${state.flowRef.flowId} · state ${id}`}
                      >
                        {child?.name ?? state.flowRef.flowId} ·{" "}
                        {state.flowRef.version
                          ? `version ${state.flowRef.version}`
                          : "latest"}
                      </p>
                    </div>
                    {!reachable && (
                      <Badge variant="secondary">Unreachable from start</Badge>
                    )}
                  </CardHeader>
                  <CardContent className="grid gap-3 break-words p-4 pt-2 text-sm xl:grid-cols-3">
                    {!child ? (
                      <Alert variant="warning" className="xl:col-span-3">
                        <TriangleAlert aria-hidden="true" />
                        <AlertTitle>Child details unavailable</AlertTitle>
                        <AlertDescription>
                          {candidate
                            ? "The available child does not match the configured version or pin."
                            : "This workspace did not provide the referenced child version."}
                        </AlertDescription>
                      </Alert>
                    ) : (
                      <>
                        <p>
                          <span className="block pb-1 font-medium">Reads</span>
                          <Fields
                            values={reads.map((fact) =>
                              factLabel(fact, catalog),
                            )}
                          />
                        </p>
                        <div>
                          <span className="font-medium">Returns by exit</span>
                          <ul className="mt-1 space-y-1">
                            {Object.entries(child.interface.exitPorts).map(
                              ([port, spec]) => (
                                <li key={port}>
                                  <span className="font-medium">{port}:</span>{" "}
                                  <Fields values={spec.outputKeys ?? []} />
                                  {terminalFields(child, port).length > 0 && (
                                    <span className="text-muted-foreground">
                                      {" "}
                                      · Terminal fields:{" "}
                                      {terminalFields(child, port).join(", ")}
                                    </span>
                                  )}
                                </li>
                              ),
                            )}
                          </ul>
                          {Object.keys(child.interface.exitPorts).length ===
                            0 && (
                            <p className="text-muted-foreground">
                              None declared
                            </p>
                          )}
                        </div>
                      </>
                    )}
                    {Object.keys(state.inputMap ?? {}).length > 0 && (
                      <div className="xl:col-span-3 xl:row-start-2">
                        <span className="font-medium">Input mappings</span>
                        <ul className="mt-1 space-y-1">
                          {Object.entries(state.inputMap ?? {}).map(
                            ([input, source]) => (
                              <li key={input}>
                                {factLabel(input, catalog)} ←{" "}
                                {factLabel(source, catalog)}
                              </li>
                            ),
                          )}
                        </ul>
                      </div>
                    )}
                    <div>
                      <span className="font-medium">Exit routes</span>
                      <ul className="mt-1 space-y-1">
                        {Object.entries(state.outputRoutes).map(
                          ([port, target]) => (
                            <li key={port}>
                              {port} →{" "}
                              {document.logic.states[target]?.label || target}
                            </li>
                          ),
                        )}
                        {state.defaultTarget && (
                          <li>
                            Other exits →{" "}
                            {document.logic.states[state.defaultTarget]
                              ?.label || state.defaultTarget}
                          </li>
                        )}
                      </ul>
                      {!Object.keys(state.outputRoutes).length &&
                        !state.defaultTarget && (
                          <p className="text-muted-foreground">
                            No routes declared
                          </p>
                        )}
                    </div>
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ol>
      )}
      <Card className="min-w-0 border-primary/20 bg-primary/5">
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-sm">Final result</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 p-4 pt-2 text-sm">
          <p className="text-muted-foreground">
            Output fields declared for each exit. Values depend on the path and
            inputs.
          </p>
          {Object.entries(document.interface.exitPorts).map(([port, spec]) => (
            <div key={port}>
              <span className="font-medium">{port}</span>
              {spec.description && (
                <span className="text-muted-foreground">
                  {" "}
                  · {spec.description}
                </span>
              )}
              <div>
                <Fields values={spec.outputKeys ?? []} />
                {terminalFields(document, port).length > 0 && (
                  <span className="text-muted-foreground">
                    {" "}
                    · Terminal fields:{" "}
                    {terminalFields(document, port).join(", ")}
                  </span>
                )}
              </div>
            </div>
          ))}
          {Object.keys(document.interface.exitPorts).length === 0 && (
            <p className="text-muted-foreground">No exits declared.</p>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
