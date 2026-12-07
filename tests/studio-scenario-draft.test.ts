import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createLogicDocument,
  defineFactCatalog,
  pinSubflowReference,
} from "../src/core";
import { StudioScenarioChanges } from "../src/react/StudioScenarioChanges";

test("compares a rule draft in its pinned parent without changing the saved reference", () => {
  const catalog = defineFactCatalog({ version: "1", facts: {}, sources: {} });
  const outputDefs = {
    deadline: { label: "Payment deadline", valueType: "date" as const },
  };
  const ports = { done: { outputKeys: ["deadline"] } };
  const child = (date: string) =>
    createLogicDocument({
      id: "deadline",
      name: "Deadline rule",
      factCatalogVersion: catalog.version,
      interface: { inputs: [], exitPorts: ports, outputDefs },
      logic: {
        initialState: "result",
        states: {
          result: {
            kind: "terminal",
            exitPort: "done",
            output: { deadline: date },
          },
        },
      },
    });
  const baseline = child("2026-12-20");
  const draft = child("2026-12-23");
  const parent = pinSubflowReference(
    createLogicDocument({
      id: "all-deadlines",
      name: "All deadlines",
      factCatalogVersion: catalog.version,
      interface: { inputs: [], exitPorts: ports, outputDefs },
      logic: {
        initialState: "calculate",
        states: {
          calculate: {
            kind: "subflow",
            flowRef: { flowId: baseline.id },
            outputRoutes: { done: "result" },
          },
          result: { kind: "terminal", exitPort: "done" },
        },
      },
    }),
    "calculate",
    baseline,
  );
  const original = JSON.stringify(parent);
  const html = renderToStaticMarkup(
    createElement(StudioScenarioChanges, {
      baseline,
      draft,
      parent,
      catalog,
      snapshot: { req: {}, db: {} },
      clock: { nowIso: "2026-12-02T00:00:00Z", timezone: "UTC" },
      invalidInputs: false,
      dirty: true,
    }),
  );
  expect(html).toContain("Scenario impact on All deadlines");
  expect(html).toContain("Saved 20 Dec");
  expect(html).toContain("Draft 23 Dec");
  const aggregate = renderToStaticMarkup(
    createElement(StudioScenarioChanges, {
      baseline: parent,
      draft: parent,
      aggregatePreview: true,
      previewBaselineSubflows: { deadline: baseline },
      previewSubflows: { deadline: draft },
      catalog,
      snapshot: { req: {}, db: {} },
      clock: { nowIso: "2026-12-02T00:00:00Z", timezone: "UTC" },
      invalidInputs: false,
      dirty: true,
    }),
  );
  expect(aggregate).toContain("Workspace deadline preview");
  expect(aggregate).toContain("Saved 20 Dec");
  expect(aggregate).toContain("Draft 23 Dec");
  expect(JSON.stringify(parent)).toBe(original);
});
