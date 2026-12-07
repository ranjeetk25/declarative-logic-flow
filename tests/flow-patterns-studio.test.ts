import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  analyzeLogicDocument,
  createLogicDocument,
  defineFactCatalog,
  evaluateFlow,
  recommendFlowPattern,
} from "../src/core";
import {
  DecisionTreeLens,
  LifecycleMatrixLens,
  LogicStudio,
  PivotGrid2DLens,
  ScorecardLens,
  WaterfallAndFunnelLens,
} from "../src/react";
import { parseLogicDocument } from "../src/schema";

const clock = { nowIso: "2026-12-07T12:00:00.000Z", timezone: "UTC" };

test("examples/outcome-chain.flow.json passes schema, static analysis, and all conformance vectors", () => {
  const root = resolve(import.meta.dir, "..");
  const rawCatalog = JSON.parse(
    readFileSync(resolve(root, "examples/outcome-chain.catalog.json"), "utf8"),
  );
  const catalog = defineFactCatalog(rawCatalog);
  const rawDoc = JSON.parse(
    readFileSync(resolve(root, "examples/outcome-chain.flow.json"), "utf8"),
  );
  const doc = parseLogicDocument(rawDoc);

  const diags = analyzeLogicDocument(doc, catalog);
  expect(diags.filter((d) => d.severity === "error")).toHaveLength(0);
  expect(doc.contract.conformanceVectors.length).toBeGreaterThanOrEqual(3);

  for (const vec of doc.contract.conformanceVectors) {
    const res = evaluateFlow(
      doc,
      { snapshot: vec.snapshot, clock: vec.clock },
      catalog,
    );
    expect(res.status).toBe(vec.expected.status);
    expect(res.finalState).toBe(vec.expected.finalState);
    expect(res.exitPort).toBe(vec.expected.exitPort);
    expect(res.outcome).toEqual(vec.expected.outcome);
  }
});

test("Zero-IR Pattern Lenses render cleanly across Studio fixtures in SSR", () => {
  // 1. PivotGrid2DLens
  const pivotDoc = recommendFlowPattern({
    waitsForExternalEvent: false,
    outputNature: "discrete_decision",
    canOutcomePromoteOrOverride: false,
    ruleShape: "two_d_matrix",
  }).skeletonDoc;
  const pivotState = pivotDoc.logic.states[pivotDoc.logic.initialState];
  expect(pivotState?.kind).toBe("decisionTable");
  if (pivotState?.kind === "decisionTable") {
    const pivotHtml = renderToStaticMarkup(
      createElement(PivotGrid2DLens, {
        state: pivotState,
        readOnly: false,
        onChangeState: () => {},
      }),
    );
    expect(pivotHtml).toContain("Row Fact");
    expect(pivotHtml).toContain("Col Fact");
    expect(pivotHtml).toContain("matched");
  }

  // 2. LifecycleMatrixLens
  const lifeDoc = recommendFlowPattern({
    waitsForExternalEvent: true,
  }).skeletonDoc;
  const lifeRes = evaluateFlow(lifeDoc, {
    snapshot: { db: {}, req: {} },
    clock,
  });
  const lifeHtml = renderToStaticMarkup(
    createElement(LifecycleMatrixLens, {
      doc: lifeDoc,
      evalResult: lifeRes,
      onTriggerEvent: () => {},
      readOnly: false,
    }),
  );
  expect(lifeHtml).toContain("Current waiting step");

  // 3. ScorecardLens
  const scDoc = recommendFlowPattern({
    waitsForExternalEvent: false,
    outputNature: "score_bands",
  }).skeletonDoc;
  const scSnap = { db: {}, req: { factorOne: 80, factorTwo: 70 } };
  const scRes = evaluateFlow(scDoc, { snapshot: scSnap, clock });
  const scHtml = renderToStaticMarkup(
    createElement(ScorecardLens, {
      doc: scDoc,
      evalResult: scRes,
      snapshot: scSnap,
    }),
  );
  expect(scHtml).toContain("<svg");
  expect(scHtml).toContain("Factor");

  // 4. WaterfallAndFunnelLens (waterfall + gatekeeperFunnel)
  const wfDoc = recommendFlowPattern({
    waitsForExternalEvent: false,
    outputNature: "waterfall_amount",
  }).skeletonDoc;
  const wfRes = evaluateFlow(wfDoc, {
    snapshot: { db: {}, req: { baseAmount: 100 } },
    clock,
  });
  const wfHtml = renderToStaticMarkup(
    createElement(WaterfallAndFunnelLens, {
      doc: wfDoc,
      mode: "waterfall",
      evalResult: wfRes,
    }),
  );
  expect(wfHtml).toContain("110");

  const gateDoc = recommendFlowPattern({
    waitsForExternalEvent: false,
    outputNature: "discrete_decision",
    canOutcomePromoteOrOverride: false,
    ruleShape: "fail_fast_gates",
  }).skeletonDoc;
  const gateRes = evaluateFlow(gateDoc, {
    snapshot: { db: {}, req: { checkOne: true, checkTwo: false } },
    clock,
  });
  const gateHtml = renderToStaticMarkup(
    createElement(WaterfallAndFunnelLens, {
      doc: gateDoc,
      mode: "gatekeeperFunnel",
      evalResult: gateRes,
      bulkResults: [gateRes],
    }),
  );
  expect(gateHtml).toContain("Pass");
  expect(gateHtml).toContain("Stop");

  // 5. DecisionTreeLens
  const treeDoc = recommendFlowPattern({
    waitsForExternalEvent: false,
    outputNature: "discrete_decision",
    canOutcomePromoteOrOverride: false,
    ruleShape: "nested_tree",
  }).skeletonDoc;
  const treeRes = evaluateFlow(treeDoc, {
    snapshot: { db: {}, req: { flagA: true, flagB: true } },
    clock,
  });
  const treeHtml = renderToStaticMarkup(
    createElement(DecisionTreeLens, {
      doc: treeDoc,
      trace: treeRes.trace,
    }),
  );
  expect(treeHtml).toContain("Root");
});

test("RuleMatrixEditor renders precedence band dividers for meta.group in LogicStudio", () => {
  const catalog = defineFactCatalog({
    version: "1.0.0",
    sources: {},
    facts: {
      "req.flag": {
        label: "Flag",
        valueType: "boolean",
        namespace: "req",
        nullable: false,
      },
    },
  });
  const bandedDoc = createLogicDocument({
    id: "banded-cascade",
    name: "Banded Cascade",
    factCatalogVersion: catalog.version,
    logic: {
      initialState: "choose",
      states: {
        choose: {
          kind: "branch",
          rules: [
            {
              id: "r1",
              label: "Manual override",
              when: { op: "truthy", fact: "req.flag" },
              target: "done",
              meta: { group: "Overrides" },
            },
            {
              id: "r2",
              label: "Global default",
              when: { op: "any" },
              target: "done",
              meta: { group: "Global Defaults" },
            },
          ],
          defaultTarget: "done",
        },
        done: { kind: "terminal", exitPort: "DONE" },
      },
    },
  });

  const html = renderToStaticMarkup(
    createElement(LogicStudio, {
      value: bandedDoc,
      catalog,
      readOnly: true,
    }),
  );
  expect(html).toContain("Overrides");
  expect(html).toContain("Global Defaults");
});
