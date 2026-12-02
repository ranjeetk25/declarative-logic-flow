import { Workflow } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { type LogicDocument, formatSubflowKey } from "../core";
import { LogicStudio } from "../react/LogicStudio";
import { readStudioUrlState, writeStudioUrlState } from "../react/studioState";
import { Alert, AlertDescription } from "../react/ui/alert";
import { Button } from "../react/ui/button";
import { Label } from "../react/ui/label";
import { Select, type SelectOption } from "../react/ui/select";
import { StudioToaster } from "../react/ui/sonner";
import { StudioAppearance } from "./StudioAppearance";
import type { StudioPayload } from "./server";

function downloadFlow(flow: LogicDocument): void {
  const file = new Blob([JSON.stringify(flow, null, 2)], {
    type: "application/json",
  });
  const href = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = href;
  link.download = `${flow.id.replace(/[^a-zA-Z0-9_-]/g, "-")}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(href), 1000);
}

interface FlowEntry {
  key: number;
  fileName?: string;
  revision?: string;
  flow: LogicDocument;
}

type WorkspaceFlowGroup = "Composite Masters" | "Child Chains" | "Standalone";

const GROUP_ORDER: readonly WorkspaceFlowGroup[] = [
  "Composite Masters",
  "Child Chains",
  "Standalone",
];

function hasSubflowState(flow: LogicDocument): boolean {
  for (const state of Object.values(flow.logic.states)) {
    if (state.kind === "subflow") return true;
  }
  return false;
}

function collectReferencedSubflowIds(
  entries: readonly FlowEntry[],
): Set<string> {
  const referenced = new Set<string>();
  for (const { flow } of entries) {
    for (const state of Object.values(flow.logic.states)) {
      if (state.kind === "subflow") {
        referenced.add(state.flowRef.flowId);
      }
    }
  }
  return referenced;
}

function findEntryIndexByFlowRef(
  entries: readonly FlowEntry[],
  flowId: string | undefined,
  version?: string,
): number {
  if (!flowId) return -1;
  if (version && version !== "latest") {
    const versionIdx = entries.findIndex(
      (item) =>
        item.flow.id === flowId && String(item.flow.version ?? 1) === version,
    );
    if (versionIdx !== -1) return versionIdx;
  }
  const idIdx = entries.findIndex((item) => item.flow.id === flowId);
  if (idIdx !== -1) return idIdx;
  return entries.findIndex((item) => item.fileName === flowId);
}

async function writeFlow(
  entry: FlowEntry,
  flow: LogicDocument,
): Promise<string> {
  const response = await fetch(`/flows/${entry.key}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "If-Match": `"${entry.revision}"`,
    },
    body: JSON.stringify(flow),
  });
  const result = await response.json();
  if (!response.ok)
    throw new Error(result.error ?? "Could not save the flow file.");
  return result.revision;
}

function Studio({ data }: { data: StudioPayload }) {
  const workspace = "entries" in data;
  const initialEntries = useMemo<FlowEntry[]>(
    () =>
      workspace ? data.entries : [{ key: 0, ...data.target, flow: data.flow }],
    [data, workspace],
  );
  const [entries, setEntries] = useState<FlowEntry[]>(initialEntries);

  const initialUrlState = useMemo(() => readStudioUrlState(), []);

  const [selected, setSelected] = useState<number>(() => {
    const matched = findEntryIndexByFlowRef(
      initialEntries,
      initialUrlState.flowId,
    );
    return matched !== -1 ? matched : 0;
  });

  const [advancedMode, setAdvancedMode] = useState<boolean>(
    () => initialUrlState.advanced ?? false,
  );

  const subflows = useMemo(() => {
    if (!workspace) return undefined;
    const documents: Record<string, LogicDocument> = Object.create(null);
    for (const { flow } of entries) {
      const latestKey = formatSubflowKey({ flowId: flow.id });
      const latest = documents[latestKey];
      if (latest === undefined || (flow.version ?? 0) > (latest.version ?? 0)) {
        documents[latestKey] = flow;
      }
      if (flow.version !== undefined) {
        const versionKey = formatSubflowKey({
          flowId: flow.id,
          version: String(flow.version),
        });
        documents[versionKey] ??= flow;
      }
    }
    return documents;
  }, [entries, workspace]);

  const availableSubflows = useMemo(() => {
    if (!workspace) return undefined;
    return entries.map(({ flow }) => ({
      id: flow.id,
      name: flow.name,
      version: flow.version ?? 1,
      logicHash: flow.contract.logicHash,
    }));
  }, [entries, workspace]);

  const selectOptions = useMemo<SelectOption[]>(() => {
    const referencedChildIds = collectReferencedSubflowIds(entries);
    const bucketed: Record<WorkspaceFlowGroup, SelectOption[]> = {
      "Composite Masters": [],
      "Child Chains": [],
      Standalone: [],
    };

    entries.forEach((item, index) => {
      const group: WorkspaceFlowGroup = hasSubflowState(item.flow)
        ? "Composite Masters"
        : referencedChildIds.has(item.flow.id)
          ? "Child Chains"
          : "Standalone";
      const baseName = item.flow.name?.trim() || item.fileName || item.flow.id;
      const label =
        item.fileName && item.flow.name && item.flow.name !== item.fileName
          ? `${baseName} (${item.fileName})`
          : baseName;

      bucketed[group].push({
        value: String(index),
        label,
        group,
      });
    });

    return GROUP_ORDER.flatMap((group) => bucketed[group]);
  }, [entries]);

  const entry = entries[selected];

  useEffect(() => {
    if (!entry) return;
    writeStudioUrlState({ flowId: entry.flow.id });
  }, [entry?.flow.id, entry]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handlePopState = () => {
      const nextState = readStudioUrlState();
      if (nextState.flowId) {
        const nextIdx = findEntryIndexByFlowRef(entries, nextState.flowId);
        if (nextIdx !== -1) setSelected(nextIdx);
      }
      if (nextState.advanced !== undefined) {
        setAdvancedMode(nextState.advanced);
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [entries]);

  const selectFlowIndex = useCallback(
    (nextIndex: number) => {
      const target = entries[nextIndex];
      if (!target) return;
      setSelected(nextIndex);
      writeStudioUrlState({ flowId: target.flow.id });
    },
    [entries],
  );

  const handleOpenSubflow = useCallback(
    (flowId: string, version?: string) => {
      const targetIndex = findEntryIndexByFlowRef(entries, flowId, version);
      if (targetIndex === -1) return;
      selectFlowIndex(targetIndex);
    },
    [entries, selectFlowIndex],
  );

  const handleAdvancedModeChange = useCallback((next: boolean) => {
    setAdvancedMode(next);
    writeStudioUrlState({ advanced: next });
  }, []);

  if (!entry)
    return (
      <Alert>
        <AlertDescription>No flow files are available.</AlertDescription>
      </Alert>
    );

  function updateEntry(key: number, update: Partial<FlowEntry>) {
    setEntries((previous) =>
      previous.map((item) =>
        item.key === key ? { ...item, ...update } : item,
      ),
    );
  }

  return (
    <>
      <header className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 border-b bg-background px-4 py-2">
        <div className="flex min-w-0 items-center gap-2 text-sm font-semibold">
          <Workflow aria-hidden="true" className="h-4 w-4" />
          Logic Flow Studio
        </div>
        <div className="ml-auto flex items-center gap-2">
          <StudioAppearance />
        </div>
      </header>
      {(workspace || entry.revision) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b bg-background px-4 py-2 text-xs">
          {workspace && (
            <div className="flex min-w-0 items-center gap-2">
              <Label
                htmlFor="studio-flow-file"
                className="shrink-0 text-xs text-muted-foreground"
              >
                Flow
              </Label>
              <Select
                id="studio-flow-file"
                searchable
                searchPlaceholder="Search flows…"
                className="h-8 max-w-[65vw]"
                value={selected}
                onValueChange={(value) => selectFlowIndex(Number(value))}
                options={selectOptions}
              />
            </div>
          )}
          {entry.revision && (
            <>
              <p className="min-w-0 flex-1 break-words text-muted-foreground">
                Save writes to{" "}
                <span className="text-foreground">{entry.fileName}</span>
              </p>
              <Button
                className="h-8"
                type="button"
                size="sm"
                variant="outline"
                onClick={() => downloadFlow(entry.flow)}
              >
                Download JSON
              </Button>
            </>
          )}
        </div>
      )}
      <LogicStudio
        key={entry.key}
        value={entry.flow}
        catalog={data.catalog}
        subflows={subflows}
        availableSubflows={availableSubflows}
        onOpenSubflow={workspace ? handleOpenSubflow : undefined}
        advancedMode={advancedMode}
        onAdvancedModeChange={handleAdvancedModeChange}
        onChange={(flow) => updateEntry(entry.key, { flow })}
        onSave={
          entry.revision
            ? async (flow) => {
                const revision = await writeFlow(entry, flow);
                updateEntry(entry.key, { revision });
              }
            : downloadFlow
        }
        capability="author"
      />
      <StudioToaster />
    </>
  );
}

const container = document.getElementById("root");
if (container) {
  const root = createRoot(container);
  fetch("/document.json")
    .then(async (response) => {
      if (!response.ok) throw new Error("Could not load the flow and catalog.");
      return response.json() as Promise<StudioPayload>;
    })
    .then((data) => root.render(<Studio data={data} />))
    .catch(() =>
      root.render(
        <Alert variant="destructive">
          <AlertDescription>
            Could not load the flow and catalog.
          </AlertDescription>
        </Alert>,
      ),
    );
}
