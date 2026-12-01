import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { type LogicDocument, formatSubflowKey } from "../core";
import { LogicStudio } from "../react/LogicStudio";
import { Button } from "../react/ui/button";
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
  if (!entry) return <p role="alert">No flow files are available.</p>;

  function updateEntry(key: number, update: Partial<FlowEntry>) {
    setEntries((previous) =>
      previous.map((item) =>
        item.key === key ? { ...item, ...update } : item,
      ),
    );
  }

  return (
    <>
      {(workspace || entry.revision) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b bg-card px-3 py-1.5 text-xs">
          {workspace && (
            <label className="flex items-center gap-2 font-medium">
              <span className="text-muted-foreground">Flow file</span>
              <select
                className="min-h-8 min-w-0 max-w-[65vw] rounded-md border border-input bg-background px-2 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                value={selected}
                onChange={(event) => setSelected(Number(event.target.value))}
              >
                {entries.map((item, index) => (
                  <option key={item.key} value={index}>
                    {item.fileName}
                  </option>
                ))}
              </select>
            </label>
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
      root.render(<p role="alert">Could not load the flow and catalog.</p>),
    );
}
