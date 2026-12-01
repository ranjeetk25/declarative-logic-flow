import { Workflow } from "lucide-react";
import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { type LogicDocument, formatSubflowKey } from "../core";
import { LogicStudio } from "../react/LogicStudio";
import { Alert, AlertDescription } from "../react/ui/alert";
import { Button } from "../react/ui/button";
import { Label } from "../react/ui/label";
import { Select } from "../react/ui/select";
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
  const [entries, setEntries] = useState<FlowEntry[]>(() =>
    workspace ? data.entries : [{ key: 0, ...data.target, flow: data.flow }],
  );
  const [selected, setSelected] = useState(0);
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
  const entry = entries[selected];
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
          <Workflow aria-hidden="true" className="size-4" />
          Logic Flow Studio
        </div>
        <div className="ml-auto flex items-center gap-2">
          <StudioAppearance />
        </div>
      </header>
      {(workspace || entry.revision) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b bg-background px-4 py-2 text-xs">
          {workspace && (
            <div className="flex items-center gap-2">
              <Label
                htmlFor="studio-flow-file"
                className="text-xs text-muted-foreground"
              >
                Flow file
              </Label>
              <Select
                id="studio-flow-file"
                className="max-w-[65vw]"
                value={selected}
                onValueChange={(value) => setSelected(Number(value))}
                options={entries.map((item, index) => ({
                  value: String(index),
                  label: item.fileName ?? item.flow.name,
                }))}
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
