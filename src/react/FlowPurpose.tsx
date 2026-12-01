import {
  type FactCatalog,
  type LogicDocument,
  type LogicStateNode,
  extractFactManifest,
} from "../core";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "./ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible";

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
          .flatMap((row) => (row.target === undefined ? [] : [row.target])),
        ...(state.defaultTarget === undefined ? [] : [state.defaultTarget]),
      ];
    case "compute":
      return [state.next];
    case "step":
      return state.transitions.map((transition) => transition.target);
    case "subflow":
      return [
        ...Object.values(state.outputRoutes),
        ...(state.defaultTarget === undefined ? [] : [state.defaultTarget]),
      ];
    case "terminal":
      return [];
  }
}

/** A summary of the flow's declared purpose and possible paths. */
export function FlowPurpose({
  document,
  catalog,
}: { document: LogicDocument; catalog: FactCatalog }) {
  const { states, initialState } = document.logic;
  const reachable = new Set<string>();
  const pending = [initialState];
  while (pending.length) {
    const id = pending.pop();
    if (!id || reachable.has(id) || !states[id]) continue;
    reachable.add(id);
    pending.push(...targets(states[id]));
  }

  const manifest = extractFactManifest(document, catalog);
  const inputs = [
    ...new Set([
      ...document.interface.inputs,
      ...manifest.dbFactIds,
      ...manifest.reqFactIds,
      ...manifest.unknownFactIds,
    ]),
  ];
  const outputs = new Set<string>();
  for (const exit of Object.values(document.interface.exitPorts)) {
    for (const key of exit.outputKeys ?? []) outputs.add(key);
  }
  const addOutputs = (
    ...records: (Readonly<Record<string, unknown>> | undefined)[]
  ) => {
    for (const record of records)
      for (const key of Object.keys(record ?? {})) outputs.add(key);
  };
  const exits: string[] = [];
  for (const [id, state] of Object.entries(states)) {
    switch (state.kind) {
      case "branch":
        addOutputs(state.defaultOutput, state.defaultOutputExpressions);
        for (const rule of state.rules)
          addOutputs(rule.output, rule.outputExpressions);
        break;
      case "decisionTable":
        addOutputs(state.defaultOutput, state.defaultOutputExpressions);
        for (const row of state.rows)
          addOutputs(row.output, row.outputExpressions);
        break;
      case "step":
        addOutputs(state.defaultOutput, state.defaultOutputExpressions);
        for (const transition of state.transitions)
          addOutputs(transition.output, transition.outputExpressions);
        break;
      case "terminal":
        addOutputs(state.output, state.outputExpressions);
        if (reachable.has(id)) exits.push(state.label || state.exitPort);
        break;
    }
  }
  return (
    <Card aria-label="Flow purpose">
      <CardHeader className="space-y-1 p-4 pb-3">
        <CardTitle className="text-sm">Flow purpose</CardTitle>
        <CardDescription>
          {document.description?.trim() ||
            document.name?.trim() ||
            "No purpose has been provided."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 p-4 pt-0 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">
            {inputs.length} {inputs.length === 1 ? "input" : "inputs"}
          </Badge>
          <Badge variant="secondary">
            {reachable.size} reachable{" "}
            {reachable.size === 1 ? "state" : "states"}
          </Badge>
        </div>
        <dl className="grid gap-3 sm:grid-cols-3">
          <div className="min-w-0">
            <dt className="text-xs font-medium text-muted-foreground">
              Inputs
            </dt>
            <dd className="mt-1 break-words">
              {inputs.length
                ? inputs
                    .slice(0, 3)
                    .map((id) => catalog.facts[id]?.label || id)
                    .join(", ")
                : "None declared"}
              {inputs.length > 3 && (
                <Collapsible>
                  <CollapsibleTrigger asChild>
                    <Button variant="link" size="sm" className="h-auto px-0">
                      Show {inputs.length - 3} more
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="pt-1">
                    {inputs
                      .slice(3)
                      .map((id) => catalog.facts[id]?.label || id)
                      .join(", ")}
                  </CollapsibleContent>
                </Collapsible>
              )}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs font-medium text-muted-foreground">
              Declared outputs
            </dt>
            <dd className="mt-1 break-words">
              {outputs.size ? [...outputs].join(", ") : "None declared"}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs font-medium text-muted-foreground">
              Possible endings
            </dt>
            <dd className="mt-1 break-words">
              {exits.length
                ? [...new Set(exits)].join(", ")
                : "No reachable final destination declared"}
            </dd>
          </div>
        </dl>
      </CardContent>
    </Card>
  );
}
