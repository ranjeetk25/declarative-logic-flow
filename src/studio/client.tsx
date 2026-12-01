import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { FactCatalog, LogicDocument } from "../core";
import { LogicStudio } from "../react/LogicStudio";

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

function Studio({
  flow,
  catalog,
}: { flow: LogicDocument; catalog: FactCatalog }) {
  const [current, setCurrent] = useState(flow);
  return (
    <LogicStudio
      value={current}
      catalog={catalog}
      onChange={setCurrent}
      onSave={downloadFlow}
      capability="author"
    />
  );
}

const container = document.getElementById("root");
if (container) {
  const root = createRoot(container);
  fetch("/document.json")
    .then(async (response) => {
      if (!response.ok) throw new Error("Could not load the flow and catalog.");
      return response.json();
    })
    .then(({ flow, catalog }) =>
      root.render(<Studio flow={flow} catalog={catalog} />),
    )
    .catch(() =>
      root.render(<p role="alert">Could not load the flow and catalog.</p>),
    );
}
