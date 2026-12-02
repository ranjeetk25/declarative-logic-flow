import { Workflow } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  type LogicDocument,
  detectDuplicateFlowNames,
  formatSubflowKey,
} from "../core";
import { LogicStudio } from "../react/LogicStudio";
import {
  type StudioLensView,
  readStudioUrlState,
  writeStudioUrlState,
} from "../react/studioState";
import { Alert, AlertDescription } from "../react/ui/alert";
import { Button } from "../react/ui/button";
import { Checkbox } from "../react/ui/checkbox";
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

export function buildWorkspaceFlowPickerOptions(params: {
  entries: readonly FlowEntry[];
  showHidden?: boolean;
  activeIndex?: number;
}): {
  options: SelectOption[];
  hasHiddenSubflows: boolean;
} {
  const { entries, showHidden = false, activeIndex = -1 } = params;
  const parentNamesByChildId = new Map<string, string[]>();

  for (const { flow } of entries) {
    const parentName = flow.name?.trim() || flow.id;
    for (const state of Object.values(flow.logic.states)) {
      if (state.kind !== "subflow") continue;
      const list = parentNamesByChildId.get(state.flowRef.flowId) ?? [];
      if (!list.includes(parentName)) {
        list.push(parentName);
        parentNamesByChildId.set(state.flowRef.flowId, list);
      }
    }
  }

  const duplicateDiags = detectDuplicateFlowNames(entries.map((e) => e.flow));
  const duplicateNames = new Set<string>();
  const nameCounts = new Map<string, number>();
  for (const item of entries) {
    const baseName = (item.flow.name?.trim() || item.fileName || item.flow.id)
      .replace(/\s+/g, " ")
      .toLowerCase();
    nameCounts.set(baseName, (nameCounts.get(baseName) ?? 0) + 1);
  }
  for (const [norm, count] of nameCounts) {
    if (count > 1) duplicateNames.add(norm);
  }
  if (duplicateDiags.length > 0) {
    for (const item of entries) {
      const norm = item.flow.name.trim().replace(/\s+/g, " ").toLowerCase();
      if ((nameCounts.get(norm) ?? 0) > 1) {
        duplicateNames.add(norm);
      }
    }
  }

  let hasHiddenSubflows = false;
  const mainFlows: SelectOption[] = [];
  const subflowGroups = new Map<string, SelectOption[]>();

  entries.forEach((item, index) => {
    const isHidden = item.flow.meta?.hidden === true;
    if (isHidden) {
      hasHiddenSubflows = true;
    }
    if (isHidden && !showHidden && index !== activeIndex) {
      return;
    }

    const baseName = item.flow.name?.trim() || item.fileName || item.flow.id;
    const normalizedBase = baseName.replace(/\s+/g, " ").toLowerCase();
    const parents = parentNamesByChildId.get(item.flow.id) ?? [];

    let label: string;
    if (duplicateNames.has(normalizedBase)) {
      const parentLabel = parents.length > 0 ? parents.join(", ") : undefined;
      label = `${baseName} — ${item.flow.id}${parentLabel ? ` (in ${parentLabel})` : ""}`;
    } else if (
      item.fileName &&
      item.flow.name &&
      item.flow.name !== item.fileName
    ) {
      label = `${baseName} (${item.fileName})`;
    } else {
      label = baseName;
    }

    if (parents.length > 0) {
      const groupName = `Used inside ${parents[0]}`;
      const bucket = subflowGroups.get(groupName) ?? [];
      bucket.push({
        value: String(index),
        label,
        group: groupName,
      });
      subflowGroups.set(groupName, bucket);
    } else {
      mainFlows.push({
        value: String(index),
        label,
        group: "Flows",
      });
    }
  });

  return {
    options: [...mainFlows, ...Array.from(subflowGroups.values()).flat()],
    hasHiddenSubflows,
  };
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
  const [savedFlows, setSavedFlows] = useState(
    () => new Map(initialEntries.map(({ key, flow }) => [key, flow])),
  );

  const initialUrlState = useMemo(() => readStudioUrlState(), []);

  const [selected, setSelected] = useState<number>(() => {
    const matched = findEntryIndexByFlowRef(
      initialEntries,
      initialUrlState.flowId,
    );
    return matched !== -1 ? matched : 0;
  });

  const [showHiddenSubflows, setShowHiddenSubflows] = useState(false);
  const [lensView, setLensView] = useState<StudioLensView>(
    () => initialUrlState.view ?? "logic",
  );
  const [editMode, setEditMode] = useState<boolean>(
    () => initialUrlState.edit ?? false,
  );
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

  const { options: selectOptions, hasHiddenSubflows } = useMemo(
    () =>
      buildWorkspaceFlowPickerOptions({
        entries,
        showHidden: showHiddenSubflows,
        activeIndex: selected,
      }),
    [entries, showHiddenSubflows, selected],
  );

  const entry = entries[selected];

  useEffect(() => {
    if (!entry) return;
    document.title = `${entry.flow.name} · Logic Flow Studio`;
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
      if (nextState.view !== undefined) {
        setLensView(nextState.view);
      }
      if (nextState.edit !== undefined) {
        setEditMode(nextState.edit);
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
      const flowChanged = readStudioUrlState().flowId !== target.flow.id;
      writeStudioUrlState({
        flowId: target.flow.id,
        ...(flowChanged
          ? { step: undefined, rule: undefined, scenario: undefined }
          : {}),
      });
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

  const handleLensViewChange = useCallback((next: StudioLensView) => {
    setLensView(next);
    writeStudioUrlState({ view: next });
  }, []);

  const handleEditModeChange = useCallback((next: boolean) => {
    setEditMode(next);
    writeStudioUrlState({ edit: next });
  }, []);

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

  const isHostWritable = data.writable ?? Boolean(entry.revision);

  function updateEntry(key: number, update: Partial<FlowEntry>) {
    setEntries((previous) =>
      previous.map((item) =>
        item.key === key ? { ...item, ...update } : item,
      ),
    );
  }

  return (
    <>
      <header className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 border-b bg-background px-3 py-2 sm:px-4">
        <div className="flex min-w-0 items-center gap-2 text-sm font-semibold">
          <Workflow aria-hidden="true" className="h-4 w-4" />
          Logic Flow Studio
        </div>
        <div className="ml-auto flex items-center gap-2">
          <StudioAppearance />
        </div>
      </header>
      {(workspace || entry.revision) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b bg-background px-3 py-2 text-xs sm:px-4">
          {workspace && (
            <div className="flex min-w-0 flex-wrap items-center gap-3">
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
              {hasHiddenSubflows && (
                <div className="flex items-center gap-1.5">
                  <Checkbox
                    id="studio-show-hidden-subflows"
                    checked={showHiddenSubflows}
                    onCheckedChange={(checked) =>
                      setShowHiddenSubflows(checked === true)
                    }
                    aria-label="Show internal subflows"
                  />
                  <Label
                    htmlFor="studio-show-hidden-subflows"
                    className="cursor-pointer text-xs text-muted-foreground hover:text-foreground"
                  >
                    Show internal subflows
                  </Label>
                </div>
              )}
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
        className="px-3 py-3 sm:px-4"
        value={entry.flow}
        baselineDocument={savedFlows.get(entry.key)}
        catalog={data.catalog}
        subflows={subflows}
        availableSubflows={availableSubflows}
        onOpenSubflow={workspace ? handleOpenSubflow : undefined}
        lensView={lensView}
        onLensViewChange={handleLensViewChange}
        editMode={editMode}
        onEditModeChange={handleEditModeChange}
        writable={isHostWritable}
        parityReport={data.parityReport}
        advancedMode={advancedMode}
        onAdvancedModeChange={handleAdvancedModeChange}
        onChange={(flow) => updateEntry(entry.key, { flow })}
        onSave={
          entry.revision && isHostWritable
            ? async (flow) => {
                const revision = await writeFlow(entry, flow);
                updateEntry(entry.key, { revision });
                setSavedFlows((previous) =>
                  new Map(previous).set(entry.key, flow),
                );
              }
            : downloadFlow
        }
        capability="author"
      />
      <StudioToaster />
    </>
  );
}

const container =
  typeof document !== "undefined" ? document.getElementById("root") : null;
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
