import { expect, test } from "bun:test";
import {
  buildDecisionTreeModel,
  buildGatekeeperFunnelModel,
  buildLifecycleMatrixModel,
  buildOutcomeChainFlowSummary,
  buildPivotGridModel,
  buildScorecardModel,
  buildWaterfallModel,
  createLogicDocument,
  defineFactCatalog,
  detectFlowPatterns,
  evaluateFlow,
  recommendFlowPattern,
  resolveEffectiveView,
} from "../src/core";

const catalog = defineFactCatalog({
  version: "1.0.0",
  sources: {},
  facts: {
    "req.a": {
      label: "A",
      valueType: "number",
      namespace: "req",
      nullable: false,
    },
    "req.b": {
      label: "B",
      valueType: "number",
      namespace: "req",
      nullable: false,
    },
    "req.flag": {
      label: "Flag",
      valueType: "boolean",
      namespace: "req",
      nullable: false,
    },
    "req.region": {
      label: "Region",
      valueType: "string",
      namespace: "req",
      nullable: false,
    },
    "req.plan": {
      label: "Plan",
      valueType: "string",
      namespace: "req",
      nullable: false,
    },
  },
});

const clock = { nowIso: "2026-12-07T12:00:00.000Z", timezone: "UTC" };

test("recommendFlowPattern and detectFlowPatterns cover all 8 patterns", () => {
  const cases: Array<
    readonly [
      Parameters<typeof recommendFlowPattern>[0],
      ReturnType<typeof recommendFlowPattern>["patternKind"],
    ]
  > = [
    [{ waitsForExternalEvent: true }, "lifecycleMatrix"],
    [
      { waitsForExternalEvent: false, outputNature: "score_bands" },
      "scorecard",
    ],
    [
      { waitsForExternalEvent: false, outputNature: "waterfall_amount" },
      "calculationWaterfall",
    ],
    [
      {
        waitsForExternalEvent: false,
        outputNature: "discrete_decision",
        canOutcomePromoteOrOverride: true,
      },
      "outcomeChain",
    ],
    [
      {
        waitsForExternalEvent: false,
        outputNature: "discrete_decision",
        canOutcomePromoteOrOverride: false,
        ruleShape: "two_d_matrix",
      },
      "pivotGrid2D",
    ],
    [
      {
        waitsForExternalEvent: false,
        outputNature: "discrete_decision",
        canOutcomePromoteOrOverride: false,
        ruleShape: "fail_fast_gates",
      },
      "gatekeeperFunnel",
    ],
    [
      {
        waitsForExternalEvent: false,
        outputNature: "discrete_decision",
        canOutcomePromoteOrOverride: false,
        ruleShape: "nested_tree",
      },
      "decisionTree",
    ],
    [
      {
        waitsForExternalEvent: false,
        outputNature: "discrete_decision",
        canOutcomePromoteOrOverride: false,
        ruleShape: "priority_cascade",
      },
      "fallbackCascade",
    ],
  ];

  for (const [answers, expectedKind] of cases) {
    const rec = recommendFlowPattern(answers);
    expect(rec.patternKind).toBe(expectedKind);
    const detected = detectFlowPatterns(rec.skeletonDoc);
    expect(
      detected.some(
        (d) => d.kind === rec.patternKind && d.confidence === "exact",
      ),
    ).toBe(true);
  }
});

test("resolveEffectiveView implements 4-layer precedence and invalid view fallback", () => {
  const rec = recommendFlowPattern({
    waitsForExternalEvent: false,
    outputNature: "discrete_decision",
    canOutcomePromoteOrOverride: true,
  });
  const doc = {
    ...rec.skeletonDoc,
    ui: {
      ...rec.skeletonDoc.ui,
      preferredView: "outcomeChainMatrix",
      stateViews: {
        [rec.skeletonDoc.logic.initialState]: "outcomeChainSankey",
      },
    },
  };
  const detected = detectFlowPatterns(doc);

  // Layer 1: session override wins (including standard)
  expect(
    resolveEffectiveView({
      doc,
      stateId: doc.logic.initialState,
      sessionOverride: "standard",
      detectedPatterns: detected,
    }),
  ).toEqual({ viewId: "standard", source: "session" });

  // Layer 2a: stateViews beats preferredView
  expect(
    resolveEffectiveView({
      doc,
      stateId: doc.logic.initialState,
      detectedPatterns: detected,
    }),
  ).toEqual({ viewId: "outcomeChainSankey", source: "doc_state" });

  // Layer 2b: invalid view triggers fallback notice
  const badDoc = {
    ...rec.skeletonDoc,
    ui: { ...rec.skeletonDoc.ui, preferredView: "scorecard" },
  };
  const fb = resolveEffectiveView({
    doc: badDoc,
    detectedPatterns: detectFlowPatterns(badDoc),
  });
  expect(fb.source).toBe("fallback");
  expect(fb.viewId).toBe("outcomeChainFlow");
  expect(fb.fallbackNotice).toBeDefined();
});

test("pure patternModels builders project scorecard, pivot, waterfall, funnel, tree, lifecycle, and outcomeChain summary", () => {
  // Scorecard with req.* weightedSum
  const scDoc = recommendFlowPattern({
    waitsForExternalEvent: false,
    outputNature: "score_bands",
  }).skeletonDoc;
  const scRes = evaluateFlow(scDoc, {
    snapshot: { db: {}, req: { factorOne: 80, factorTwo: 70 } },
    clock,
  });
  const scModel = buildScorecardModel(scDoc, scRes, {
    db: {},
    req: { factorOne: 80, factorTwo: 70 },
  });
  expect(scModel?.factors.length).toBeGreaterThan(0);
  expect(scModel?.factors[0]?.activePoints).toBeDefined();

  // Clamp-only compute should NOT detect as scorecard
  const clampWaterfall = createLogicDocument({
    id: "clamp-wf",
    name: "Clamp Waterfall",
    factCatalogVersion: catalog.version,
    logic: {
      initialState: "calc",
      states: {
        calc: {
          kind: "compute",
          assignments: [
            { id: "a1", key: "base", expr: { kind: "fact", fact: "req.a" } },
            {
              id: "a2",
              key: "capped",
              expr: {
                kind: "clamp",
                expr: { kind: "fact", fact: "derived.base" },
                min: 0,
                max: 100,
              },
            },
          ],
          next: "branch",
        },
        branch: {
          kind: "branch",
          rules: [
            {
              id: "r1",
              when: { op: "gte", fact: "derived.capped", value: 50 },
              target: "done",
            },
          ],
          defaultTarget: "done",
        },
        done: { kind: "terminal", exitPort: "DONE" },
      },
    },
  });
  expect(
    detectFlowPatterns(clampWaterfall).some((d) => d.kind === "scorecard"),
  ).toBe(false);
  expect(
    detectFlowPatterns(clampWaterfall).some(
      (d) => d.kind === "calculationWaterfall",
    ),
  ).toBe(true);
  const wfModel = buildWaterfallModel(
    clampWaterfall,
    evaluateFlow(
      clampWaterfall,
      { snapshot: { db: {}, req: { a: 120 } }, clock },
      catalog,
    ),
  );
  expect(wfModel.steps.length).toBeGreaterThanOrEqual(2);
  expect(wfModel.finalTotal).toBe(100);

  // Pivot grid with numeric eq has no false gap at [lt 50, eq 50, gt 50]
  const pivotDoc = createLogicDocument({
    id: "pivot",
    name: "Pivot",
    factCatalogVersion: catalog.version,
    logic: {
      initialState: "grid",
      states: {
        grid: {
          kind: "decisionTable",
          hitPolicy: "FIRST",
          inputs: ["req.a", "req.plan"],
          rows: [
            {
              id: "r1",
              cells: {
                "req.a": { op: "lt", fact: "req.a", value: 50 },
                "req.plan": { op: "eq", fact: "req.plan", value: "S" },
              },
              output: { res: 1 },
            },
            {
              id: "r2",
              cells: {
                "req.a": { op: "eq", fact: "req.a", value: 50 },
                "req.plan": { op: "eq", fact: "req.plan", value: "S" },
              },
              output: { res: 2 },
            },
            {
              id: "r3",
              cells: {
                "req.a": { op: "gt", fact: "req.a", value: 50 },
                "req.plan": { op: "eq", fact: "req.plan", value: "S" },
              },
              output: { res: 3 },
            },
          ],
          defaultTarget: "done",
        },
        done: { kind: "terminal", exitPort: "DONE" },
      },
    },
  });
  const gridState = pivotDoc.logic.states.grid;
  if (gridState?.kind === "decisionTable") {
    const pm = buildPivotGridModel(gridState);
    expect(pm.numericGaps).toHaveLength(0);
    expect(pm.rowFact).toBe("req.a");
    expect(pm.colFact).toBe("req.plan");
  }

  // Gatekeeper funnel + Decision tree active-path isolation + Lifecycle matrix + OutcomeChain summary
  const gateDoc = recommendFlowPattern({
    waitsForExternalEvent: false,
    outputNature: "discrete_decision",
    canOutcomePromoteOrOverride: false,
    ruleShape: "fail_fast_gates",
  }).skeletonDoc;
  const gateRes = evaluateFlow(gateDoc, {
    snapshot: { db: {}, req: { checkOne: true, checkTwo: true } },
    clock,
  });
  const funnel = buildGatekeeperFunnelModel(gateDoc, gateRes, [gateRes]);
  expect(funnel.gates).toHaveLength(2);
  expect(funnel.gates[0]?.status).toBe("passed");

  const treeDoc = recommendFlowPattern({
    waitsForExternalEvent: false,
    outputNature: "discrete_decision",
    canOutcomePromoteOrOverride: false,
    ruleShape: "nested_tree",
  }).skeletonDoc;
  const treeRes = evaluateFlow(treeDoc, {
    snapshot: { db: {}, req: { flagA: false, flagC: true } },
    clock,
  });
  const treeModel = buildDecisionTreeModel(
    treeDoc,
    treeDoc.logic.initialState,
    treeRes.trace,
  );
  expect(treeModel.root?.active).toBe(true);
  // Left child wasn't visited, so even if it targets shared leaf, edge under left must be inactive
  const leftEdge = treeModel.root?.edges[0];
  expect(leftEdge?.active).toBe(false);
  expect(leftEdge?.child?.active).toBe(false);

  const lifeDoc = recommendFlowPattern({
    waitsForExternalEvent: true,
  }).skeletonDoc;
  const lifeRes = evaluateFlow(lifeDoc, {
    snapshot: { db: {}, req: {} },
    clock,
  });
  const lifeModel = buildLifecycleMatrixModel(lifeDoc, lifeRes);
  expect(lifeModel.currentWaitingStateId).toBe(lifeDoc.logic.initialState);
  expect(lifeModel.availableEvents.length).toBeGreaterThan(0);

  const ocDoc = recommendFlowPattern({
    waitsForExternalEvent: false,
    outputNature: "discrete_decision",
    canOutcomePromoteOrOverride: true,
  }).skeletonDoc;
  const ocState = ocDoc.logic.states[ocDoc.logic.initialState];
  if (ocState?.kind === "outcomeChain") {
    const ocRes = evaluateFlow(ocDoc, {
      snapshot: { db: {}, req: { promoteFlag: true } },
      clock,
    });
    const summary = buildOutcomeChainFlowSummary(ocState, [ocRes]);
    expect(summary.totalRuns).toBe(1);
  }
});
