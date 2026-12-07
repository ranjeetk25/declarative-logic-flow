import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BulkRunResult } from "../src/contract";
import {
  type LogicDocument,
  createLogicDocument,
  defineFactCatalog,
  describeDerivedExpr,
  describeRuleThenSentence,
  evaluateFlow,
} from "../src/core";
import {
  ConditionBuilder,
  DiagnosticsSidebar,
  FlowCanvas,
  LogicLiveViewer,
  PredicateEditor,
  RuleMatrixEditor,
} from "../src/react";
import { FactDescriptionHint } from "../src/react/ConditionBuilder";
import {
  PlaygroundDrawer,
  compareExpectedOutcome,
  computePlaygroundFingerprint,
} from "../src/react/PlaygroundDrawer";
import {
  BulkSuiteAbortedError,
  reconcileCoverageReachability,
  runBulkSuiteAsync,
} from "../src/react/bulkSuiteWorker";
import {
  formatExitPortLabel,
  formatOutputLabel,
  formatStateLabel,
} from "../src/react/displayLabels";
import {
  explainDerivedDateExpression,
  formatOutcomeDisplayValue,
} from "../src/react/tracePresentation";

const fulfillmentCatalog = defineFactCatalog({
  version: "fulfillment@1.0.0",
  defaultTimezone: "UTC",
  sources: {
    customer: {
      table: "customer_accounts",
      primaryKey: "id",
      entityIdKey: "customerId",
      rowStrategy: "singleByPk",
    },
  },
  facts: {
    "db.customer.accountTier": {
      namespace: "db",
      label: "Customer Account Tier",
      description: "Service tier assigned to the customer account.",
      valueType: "enum",
      nullable: true,
      allowedValues: [
        { value: "standard", label: "Standard" },
        { value: "priority", label: "Priority" },
        { value: "vip_platinum", label: "VIP Platinum" },
      ],
      sourceId: "customer",
      column: "account_tier",
    },
    "req.expediteRequested": {
      namespace: "req",
      label: "Expedited Shipping Requested",
      description: "Whether the order requests expedited warehouse dispatch.",
      valueType: "boolean",
      nullable: false,
    },
    "req.requestedShipDate": {
      namespace: "req",
      label: "Requested Ship Date",
      description: "Anchor date requested by the customer for dispatch.",
      valueType: "date",
      nullable: true,
      example: "2026-11-10",
    },
    "req.orderPriority": {
      namespace: "req",
      label: "Order Priority Code",
      description: "Priority routing classification for warehouse dispatch.",
      valueType: "enum",
      nullable: true,
      allowedValues: [
        { value: "normal", label: "Normal" },
        { value: "rush", label: "Rush" },
        { value: "critical", label: "Critical" },
      ],
    },
  },
});

function createSubflowChildDoc(): LogicDocument {
  return createLogicDocument({
    id: "warehouse_packing_sla",
    name: "Warehouse Packing SLA",
    version: 1,
    factCatalogVersion: fulfillmentCatalog.version,
    timezone: "UTC",
    interface: {
      inputs: ["req.orderPriority", "req.requestedShipDate"],
      exitPorts: {
        SCHEDULED: { outputKeys: ["dispatchWindowEnd"] },
      },
      outputDefs: {
        dispatchWindowEnd: {
          label: "Dispatch Window End",
          valueType: "date",
        },
      },
    },
    logic: {
      initialState: "packing_branch",
      variables: {
        db: [],
        req: ["req.orderPriority", "req.requestedShipDate"],
      },
      states: {
        packing_branch: {
          kind: "branch",
          label: "Packing SLA Rules",
          rules: [
            {
              id: "rush_plus_7",
              label: "Rush window (+7d)",
              when: {
                op: "eq",
                fact: "req.orderPriority",
                value: "rush",
              },
              target: "done_scheduled",
              outputExpressions: {
                dispatchWindowEnd: {
                  kind: "dateAdd",
                  fact: "req.requestedShipDate",
                  days: { kind: "const", value: 7 },
                  endOfDay: true,
                },
              },
            },
          ],
          defaultTarget: "done_scheduled",
          defaultOutputExpressions: {
            dispatchWindowEnd: {
              kind: "dateAdd",
              fact: "req.requestedShipDate",
              days: { kind: "const", value: 14 },
              endOfDay: true,
            },
          },
        },
        done_scheduled: {
          kind: "terminal",
          label: "Packing Scheduled",
          exitPort: "SCHEDULED",
        },
      },
    },
  });
}

function createOrderFulfillmentDoc(childDoc: LogicDocument): LogicDocument {
  return createLogicDocument({
    id: "order_fulfillment_policy",
    name: "Order Fulfillment Policy",
    version: 1,
    factCatalogVersion: fulfillmentCatalog.version,
    timezone: "UTC",
    interface: {
      inputs: [
        "db.customer.accountTier",
        "req.expediteRequested",
        "req.requestedShipDate",
        "req.orderPriority",
      ],
      exitPorts: {
        DISPATCH_READY: { outputKeys: ["dispatchWindowEnd", "serviceLevel"] },
      },
      outputDefs: {
        dispatchWindowEnd: {
          label: "Dispatch Window End",
          valueType: "date",
        },
        serviceLevel: {
          label: "Service Level",
          valueType: "string",
        },
      },
    },
    logic: {
      initialState: "dispatch_rules",
      variables: {
        db: ["db.customer.accountTier"],
        req: [
          "req.expediteRequested",
          "req.requestedShipDate",
          "req.orderPriority",
        ],
      },
      states: {
        dispatch_rules: {
          kind: "branch",
          label: "Dispatch Routing Rules",
          meta: { source: "OPS-POL-10" },
          rules: [
            {
              id: "rule_expedite_plus_7",
              label: "Expedited 7-day dispatch",
              meta: { source: "SOP-4.2" },
              when: {
                op: "eq",
                fact: "req.expediteRequested",
                value: true,
                missingPolicy: "failClosed",
              },
              target: "done_ready",
              output: { serviceLevel: "expedited" },
              outputExpressions: {
                dispatchWindowEnd: {
                  kind: "dateAdd",
                  fact: "req.requestedShipDate",
                  days: { kind: "const", value: 7 },
                  endOfDay: true,
                },
              },
            },
            {
              id: "rule_second_friday",
              label: "Batch 2nd Friday schedule",
              meta: { source: "SOP-5.1" },
              when: {
                op: "eq",
                fact: "req.orderPriority",
                value: "critical",
                missingPolicy: "failClosed",
              },
              target: "done_ready",
              output: { serviceLevel: "scheduled_batch" },
              outputExpressions: {
                dispatchWindowEnd: {
                  kind: "nextWeekday",
                  fact: "req.requestedShipDate",
                  weekday: 5,
                  occurrence: 2,
                  endOfDay: true,
                },
              },
            },
          ],
          defaultTarget: "packing_subflow",
        },
        packing_subflow: {
          kind: "subflow",
          label: "Packing SLA Step",
          flowRef: {
            flowId: childDoc.id,
            version: "1",
            pinnedLogicHash: childDoc.contract.logicHash,
          },
          outputRoutes: { SCHEDULED: "tier_table" },
          defaultTarget: "done_ready",
        },
        tier_table: {
          kind: "decisionTable",
          label: "Tier Dispatch Matrix",
          hitPolicy: "FIRST",
          inputs: ["db.customer.accountTier", "req.expediteRequested"],
          rows: [
            {
              id: "row_vip",
              label: "VIP Account",
              meta: { source: "TBL-VIP-1" },
              enabled: true,
              cells: {
                "db.customer.accountTier": {
                  op: "in",
                  fact: "db.customer.accountTier",
                  value: ["vip_platinum"],
                  missingPolicy: "failClosed",
                },
                "req.expediteRequested": {
                  op: "any",
                  fact: "req.expediteRequested",
                },
              },
              target: "done_ready",
              output: { serviceLevel: "concierge" },
              outputExpressions: {
                dispatchWindowEnd: {
                  kind: "dateAdd",
                  fact: "req.requestedShipDate",
                  days: { kind: "const", value: 2 },
                },
              },
            },
          ],
          defaultTarget: "done_ready",
          defaultOutput: { serviceLevel: "standard" },
        },
        calc_batch_date: {
          kind: "compute",
          label: "Batch Schedule Calculation",
          assignments: [
            {
              id: "assign_second_friday",
              key: "derived.batchDispatchDate",
              expr: {
                kind: "nextWeekday",
                fact: "req.requestedShipDate",
                weekday: 5,
                occurrence: 2,
                endOfDay: true,
              },
            },
          ],
          next: "done_ready",
        },
        done_ready: {
          kind: "terminal",
          label: "Dispatch Ready",
          exitPort: "DISPATCH_READY",
        },
      },
    },
    conformanceVectors: [
      {
        id: "vec_expedite_pass",
        description: "Expedited order sets 7-day window",
        snapshot: {
          db: {},
          req: {
            "req.expediteRequested": true,
            "req.requestedShipDate": "2026-11-10",
          },
        },
        clock: {
          nowIso: "2026-11-01T12:00:00.000Z",
          timezone: "UTC",
        },
        expected: {
          status: "completed",
          finalState: "done_ready",
          exitPort: "DISPATCH_READY",
          outcome: {
            serviceLevel: "expedited",
            dispatchWindowEnd: "2026-11-17T23:59:59.999Z",
          },
        },
      },
    ],
  });
}

test("prefers authored labels and gives generic state IDs contextual labels", () => {
  const fixture = createOrderFulfillmentDoc(createSubflowChildDoc());
  const doc: LogicDocument = {
    ...fixture,
    interface: {
      ...fixture.interface,
      exitPorts: {
        resolved: { description: "Dispatch is ready" },
        none: {},
      },
      outputDefs: {
        emiUrl: {
          label: "Authorised EMI link",
          allowedValues: [{ value: "ACTIVE", label: "Available" }],
        },
      },
    },
    logic: {
      ...fixture.logic,
      states: {
        pick: { kind: "branch", rules: [], defaultTarget: "none" },
        resolved: {
          kind: "terminal",
          label: "Fulfilment approved",
          exitPort: "resolved",
        },
        portOnly: { kind: "terminal", exitPort: "resolved" },
        none: { kind: "terminal", exitPort: "none" },
      },
    },
  };
  expect(formatStateLabel("pick", doc)).toBe("Check rules");
  expect(formatStateLabel("resolved", doc)).toBe("Fulfilment approved");
  expect(formatStateLabel("none", doc)).toBe("No rule applies");
  expect(formatExitPortLabel("resolved", doc)).toBe("Dispatch is ready");
  expect(formatExitPortLabel("resolved", fixture)).toBe("A rule matched");
  expect(formatOutputLabel("emiUrl", doc, fulfillmentCatalog, "Override")).toBe(
    "Authorised EMI link",
  );
  expect(formatOutputLabel("gstInvoiceIdUrl", doc, fulfillmentCatalog)).toBe(
    "GST invoice ID URL",
  );
  expect(
    formatOutcomeDisplayValue("ACTIVE", "emiUrl", doc, fulfillmentCatalog),
  ).toBe("Available");
  expect(
    describeRuleThenSentence(
      { target: "portOnly", output: { emiUrl: "ACTIVE" } },
      doc,
      fulfillmentCatalog,
      { style: "plain", assignmentStyle: "result" },
    ),
  ).toContain("Next step: Dispatch is ready");
});

test("shows day units once and preserves end-of-day in date explanations", () => {
  const catalog = defineFactCatalog({
    ...fulfillmentCatalog,
    facts: {
      ...fulfillmentCatalog.facts,
      "req.balanceDays": {
        namespace: "req",
        label: "MIT split: balance days",
        valueType: "number",
      },
    },
  });
  const expr = {
    kind: "dateAdd",
    fact: "req.requestedShipDate",
    days: { kind: "fact", fact: "req.balanceDays" },
    endOfDay: true,
  } as const;
  const prose = describeDerivedExpr(expr, catalog, { style: "plain" });
  expect(prose.text).toContain("+ MIT split: balance days (end of day)");
  expect(prose.text).not.toContain("days days");
  expect(prose.expressionSummary).toContain("endOfDay");

  const anchor = explainDerivedDateExpression({
    expr,
    snapshot: {
      db: {},
      req: { "req.requestedShipDate": "2026-11-10", "req.balanceDays": 7 },
    },
    computeMap: {},
    catalog,
    timezone: "UTC",
  });
  expect(anchor?.formulaSummary).toContain("+ 7 days (end of day)");
});

test("opens a selected branch rule or decision row in the rule editor", () => {
  const doc = createOrderFulfillmentDoc(createSubflowChildDoc());
  for (const [stateId, focusedRuleId] of [
    ["dispatch_rules", "rule_second_friday"],
    ["tier_table", "row_vip"],
  ] as const) {
    const html = renderToStaticMarkup(
      React.createElement(RuleMatrixEditor, {
        doc,
        stateId,
        focusedRuleId,
        catalog: fulfillmentCatalog,
        onChangeDocument: () => {},
        readOnly: true,
      }),
    );
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("border-primary ring-1 ring-primary");
  }
});

describe("Track 4: Bulk Suite Worker & Reachability Reconciliation", () => {
  test("runBulkSuiteAsync reports monotonic progress, evaluates composite subflows, and populates reachability fields", async () => {
    const childDoc = createSubflowChildDoc();
    const parentDoc = createOrderFulfillmentDoc(childDoc);
    const subflows = { [childDoc.id]: childDoc };

    const progressEvents: Array<{
      completed: number;
      total: number;
      phase?: string;
    }> = [];

    const result = await runBulkSuiteAsync(
      parentDoc,
      fulfillmentCatalog,
      {
        strategy: "pairwise",
        anchorClock: { nowIso: "2026-11-01T12:00:00.000Z", timezone: "UTC" },
      },
      {
        subflows,
        chunkSize: 2,
        includeSynthesizedRuleScenarios: true,
        onProgress: (p) => progressEvents.push(p),
      },
    );

    expect(result.cases.length).toBe(result.coverage.totalRuns);
    expect(result.coverage.totalRuns).toBeGreaterThan(0);
    expect(progressEvents.length).toBeGreaterThan(2);
    expect(progressEvents[0]?.phase).toBe("generating");
    expect(progressEvents.at(-1)?.phase).toBe("done");
    expect(progressEvents.at(-1)?.completed).toBe(result.coverage.totalRuns);

    const evalEvents = progressEvents.filter((p) => p.phase === "evaluating");
    for (let i = 1; i < evalEvents.length; i++) {
      const curr = evalEvents[i];
      const prev = evalEvents[i - 1];
      if (curr && prev) {
        expect(curr.completed).toBeGreaterThanOrEqual(prev.completed);
      }
    }

    expect(result.coverage.graphReachableStates).toContain("dispatch_rules");
    expect(result.coverage.graphReachableStates).toContain("packing_subflow");
    expect(result.coverage.staticallyUnreachableStates).toEqual([
      "calc_batch_date",
    ]);
    // Subflow step should have executed cleanly without stub fallback errors
    expect(result.coverage.stateHits.packing_subflow).toBeGreaterThan(0);
  });

  test("runBulkSuiteAsync aborts immediately via AbortSignal (pre-aborted and mid-run)", async () => {
    const childDoc = createSubflowChildDoc();
    const parentDoc = createOrderFulfillmentDoc(childDoc);

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      runBulkSuiteAsync(
        parentDoc,
        fulfillmentCatalog,
        { strategy: "pairwise" },
        { signal: preAborted.signal },
      ),
    ).rejects.toBeInstanceOf(BulkSuiteAbortedError);

    const midController = new AbortController();
    let seenEvalProgress = 0;
    await expect(
      runBulkSuiteAsync(
        parentDoc,
        fulfillmentCatalog,
        { strategy: "hybrid" },
        {
          chunkSize: 1,
          signal: midController.signal,
          onProgress: (p) => {
            if (p.phase === "evaluating" && p.completed >= 1) {
              seenEvalProgress = p.completed;
              midController.abort();
            }
          },
        },
      ),
    ).rejects.toBeInstanceOf(BulkSuiteAbortedError);
    expect(seenEvalProgress).toBeGreaterThanOrEqual(1);
  });

  test("reconcileCoverageReachability distinguishes graph-reachable 0-hit states from statically unreachable states", () => {
    const doc = createLogicDocument({
      id: "warehouse_dispatch_schedule",
      name: "Warehouse Dispatch Schedule",
      factCatalogVersion: fulfillmentCatalog.version,
      logic: {
        initialState: "entry_gate",
        variables: { db: ["db.customer.accountTier"], req: [] },
        states: {
          entry_gate: {
            kind: "branch",
            label: "Entry Gate",
            rules: [
              {
                id: "rare_vip",
                label: "Rare VIP path",
                when: {
                  op: "eq",
                  fact: "db.customer.accountTier",
                  value: "vip_platinum",
                },
                target: "rare_tier_step",
              },
            ],
            defaultTarget: "done_standard",
          },
          rare_tier_step: {
            kind: "terminal",
            label: "Rare Tier Step",
            exitPort: "RARE",
          },
          done_standard: {
            kind: "terminal",
            label: "Standard Dispatch",
            exitPort: "STANDARD",
          },
          orphan_step: {
            kind: "terminal",
            label: "Orphan Step",
            exitPort: "ORPHAN",
          },
        },
      },
    });

    const partialBulk: BulkRunResult = {
      cases: [],
      coverage: {
        totalRuns: 4,
        stateHits: {
          entry_gate: 4,
          done_standard: 4,
          rare_tier_step: 0,
          orphan_step: 0,
        },
        edgeHits: {},
        rowHits: {},
        rowNearMisses: {},
        exitPortHits: { STANDARD: 4, RARE: 0, ORPHAN: 0 },
        deadStates: ["orphan_step", "rare_tier_step"],
        deadRows: [],
      },
    };

    const reconciled = reconcileCoverageReachability(doc, partialBulk.coverage);
    expect(reconciled.graphReachableStates).toEqual([
      "done_standard",
      "entry_gate",
      "rare_tier_step",
    ]);
    expect(reconciled.staticallyUnreachableStates).toEqual(["orphan_step"]);
    expect(reconciled.unexercisedReachableStates).toEqual(["rare_tier_step"]);

    const playgroundHtml = renderToStaticMarkup(
      React.createElement(PlaygroundDrawer, {
        doc,
        catalog: fulfillmentCatalog,
        snapshot: { db: {}, req: {} },
        onChangeSnapshot: () => {},
        evaluationResult: null,
        onEvaluationResult: () => {},
        bulkResult: partialBulk,
        onBulkResult: () => {},
        defaultTab: "coverage",
      }),
    );
    expect(playgroundHtml).toContain(
      "0 hits in sampled inputs (Graph-reachable — needs matching scenario)",
    );
    expect(playgroundHtml).toContain("Unreachable in graph (DEAD)");
    expect(playgroundHtml).not.toContain("0 hits (DEAD)");
    expect(playgroundHtml).toContain("Run rule-covering scenarios");

    const sidebarHtml = renderToStaticMarkup(
      React.createElement(DiagnosticsSidebar, {
        doc,
        catalog: fulfillmentCatalog,
        coverage: partialBulk.coverage,
        onRunRuleCoverageScenarios: () => {},
      }),
    );
    expect(sidebarHtml).toContain("3/4 reachable in graph");
    expect(sidebarHtml).toContain("Run rule-covering scenarios");

    const canvasHtml = renderToStaticMarkup(
      React.createElement(FlowCanvas, {
        doc,
        selectedStateId: "entry_gate",
        onSelectState: () => {},
        onChangeDocument: () => {},
        coverage: partialBulk.coverage,
      }),
    );
    expect(canvasHtml).toContain("0 sampled");
    expect(canvasHtml).toContain("Unreachable");
  });
});

describe("Track 4: Playground Stale-Run Fix, Scenarios & Outcome Comparison", () => {
  test("computePlaygroundFingerprint is key-order invariant and sensitive to input/clock/logic mutations", () => {
    const fpA = computePlaygroundFingerprint({
      snapshot: {
        db: { "db.customer.accountTier": "priority", extra: 1 },
        req: { "req.expediteRequested": true, "req.orderPriority": "rush" },
      },
      clockNowIso: "2026-11-01T12:00:00.000Z",
      logicHash: "hash-1",
      timezone: "UTC",
    });
    const fpB = computePlaygroundFingerprint({
      snapshot: {
        req: { "req.orderPriority": "rush", "req.expediteRequested": true },
        db: { extra: 1, "db.customer.accountTier": "priority" },
      },
      clockNowIso: "2026-11-01T12:00:00.000Z",
      logicHash: "hash-1",
      timezone: "UTC",
    });
    expect(fpA).toBe(fpB);

    const fpChangedFact = computePlaygroundFingerprint({
      snapshot: {
        db: { "db.customer.accountTier": "vip_platinum", extra: 1 },
        req: { "req.expediteRequested": true, "req.orderPriority": "rush" },
      },
      clockNowIso: "2026-11-01T12:00:00.000Z",
      logicHash: "hash-1",
      timezone: "UTC",
    });
    expect(fpChangedFact).not.toBe(fpA);

    const fpChangedClock = computePlaygroundFingerprint({
      snapshot: {
        db: { "db.customer.accountTier": "priority", extra: 1 },
        req: { "req.expediteRequested": true, "req.orderPriority": "rush" },
      },
      clockNowIso: "2026-11-02T12:00:00.000Z",
      logicHash: "hash-1",
      timezone: "UTC",
    });
    expect(fpChangedClock).not.toBe(fpA);

    const fpChangedHash = computePlaygroundFingerprint({
      snapshot: {
        db: { "db.customer.accountTier": "priority", extra: 1 },
        req: { "req.expediteRequested": true, "req.orderPriority": "rush" },
      },
      clockNowIso: "2026-11-01T12:00:00.000Z",
      logicHash: "hash-2",
      timezone: "UTC",
    });
    expect(fpChangedHash).not.toBe(fpA);
  });

  test("PlaygroundDrawer restores a saved scenario without showing a stale-run banner or editing controls", () => {
    const childDoc = createSubflowChildDoc();
    const doc = createOrderFulfillmentDoc(childDoc);
    const subflows = { [childDoc.id]: childDoc };
    const snapshot = {
      db: {},
      req: {
        "req.expediteRequested": true,
        "req.requestedShipDate": "2026-11-10",
      },
    };
    const clock = { nowIso: "2026-11-01T12:00:00.000Z", timezone: "UTC" };
    const evalRes = evaluateFlow(
      doc,
      { snapshot, clock, subflows },
      fulfillmentCatalog,
    );

    const html = renderToStaticMarkup(
      React.createElement(PlaygroundDrawer, {
        doc,
        catalog: fulfillmentCatalog,
        subflows,
        snapshot,
        clock,
        evaluationResult: evalRes,
        onChangeSnapshot: () => {},
        onEvaluationResult: () => {},
        bulkResult: null,
        onBulkResult: () => {},
        activeScenarioKey: "vector:0",
      }),
    );

    expect(html).not.toContain("Showing the last run");
    expect(html).toContain("Test scenario");
    expect(html).toContain('data-value="vector:0"');
    expect(html).toContain("Expedited order sets 7-day window");
    expect(html).not.toContain("Add scenario to draft");
    // Visible text must hide raw factIds in Simple Mode while description hint has aria-label & title
    const visibleText = html.replace(/<[^>]+>/g, " ");
    expect(visibleText).not.toContain("req.expediteRequested");
    expect(visibleText).toContain("Expedited Shipping Requested");
    expect(html).toContain(
      'title="Whether the order requests expedited warehouse dispatch."',
    );
  });

  test("PlaygroundDrawer shows the matched rule and earlier failed conditions before the full trace", () => {
    const child = createSubflowChildDoc();
    const doc = createOrderFulfillmentDoc(child);
    const snapshot = {
      db: {},
      req: {
        "req.expediteRequested": false,
        "req.orderPriority": "critical",
        "req.requestedShipDate": "2026-11-10",
      },
    };
    const clock = { nowIso: "2026-11-01T12:00:00.000Z", timezone: "UTC" };
    const evaluationResult = evaluateFlow(
      doc,
      { snapshot, clock },
      fulfillmentCatalog,
    );
    const html = renderToStaticMarkup(
      React.createElement(PlaygroundDrawer, {
        doc,
        catalog: fulfillmentCatalog,
        snapshot,
        clock,
        evaluationResult,
        onChangeSnapshot: () => {},
        onEvaluationResult: () => {},
        bulkResult: null,
        onBulkResult: () => {},
        onSaveScenario: () => {},
      }),
    );

    const explanation = html.slice(
      html.indexOf("Why this outcome"),
      html.indexOf("Step-by-Step Outcomes", html.indexOf("Why this outcome")),
    );
    expect(explanation).toContain("Batch 2nd Friday schedule");
    expect(explanation).toContain("Expedited 7-day dispatch");
    expect(explanation).toContain("Expedited Shipping Requested");
    expect(explanation).toContain("Earlier rules that did not match");
    expect(html).toContain("Add scenario to draft");
  });

  test("compareExpectedOutcome compares expected vs actual outcome accurately", () => {
    const passCmp = compareExpectedOutcome(
      {
        serviceLevel: "expedited",
        dispatchWindowEnd: "2026-11-17T23:59:59.999Z",
      },
      {
        serviceLevel: "expedited",
        dispatchWindowEnd: "2026-11-17T23:59:59.999Z",
      },
    );
    expect(passCmp.passed).toBe(true);
    expect(passCmp.entries.serviceLevel?.passed).toBe(true);

    const failCmp = compareExpectedOutcome(
      {
        serviceLevel: "expedited",
        dispatchWindowEnd: "2026-11-17T23:59:59.999Z",
      },
      { serviceLevel: "standard" },
    );
    expect(failCmp.passed).toBe(false);
    expect(failCmp.entries.serviceLevel?.passed).toBe(false);
    expect(failCmp.entries.dispatchWindowEnd?.passed).toBe(false);
  });
});

describe("Track 4: Graph Viewport/Minimap, ReadOnly, Step Terminology, Rule Accuracy & A11y", () => {
  test("FlowCanvas enforces viewport height, minimap toggle, Add Step label, readOnly lock, and 2nd Friday ordinal", () => {
    const childDoc = createSubflowChildDoc();
    const doc = createOrderFulfillmentDoc(childDoc);

    const editableAdvHtml = renderToStaticMarkup(
      React.createElement(FlowCanvas, {
        doc,
        catalog: fulfillmentCatalog,
        selectedStateId: "dispatch_rules",
        onSelectState: () => {},
        onChangeDocument: () => {},
        advancedMode: true,
        readOnly: false,
        defaultShowMinimap: true,
      }),
    );
    expect(editableAdvHtml).toContain("min-h-[520px]");
    expect(editableAdvHtml).toContain("h-[calc(100vh-13rem)]");
    expect(editableAdvHtml).toContain('aria-label="Toggle minimap"');
    expect(editableAdvHtml).toContain('title="Toggle minimap"');
    expect(editableAdvHtml).toContain('data-testid="rf__minimap"');
    const minimapViewBox = editableAdvHtml.match(
      /<svg width="160" height="92" viewBox="([^"]+)"/,
    )?.[1];
    expect(minimapViewBox?.split(" ").map(Number).every(Number.isFinite)).toBe(
      true,
    );
    expect(editableAdvHtml).toContain("Add Step");
    expect(editableAdvHtml).not.toContain("Add State");

    const simpleHtml = renderToStaticMarkup(
      React.createElement(FlowCanvas, {
        doc,
        catalog: fulfillmentCatalog,
        selectedStateId: "calc_batch_date",
        onSelectState: () => {},
        onChangeDocument: () => {},
        advancedMode: false,
        readOnly: true,
      }),
    );
    expect(simpleHtml).not.toContain("Add Step");
    expect(simpleHtml).not.toContain("Auto-Layout");
    expect(simpleHtml).not.toContain("Extract Subflow");
    expect(simpleHtml).not.toContain("Unlock canvas");
    expect(simpleHtml).toContain("2nd Friday");
    expect(simpleHtml).not.toContain("2th Friday");

    const embeddedHtml = renderToStaticMarkup(
      React.createElement(FlowCanvas, {
        doc,
        catalog: fulfillmentCatalog,
        selectedStateId: "calc_batch_date",
        onSelectState: () => {},
        onChangeDocument: () => {},
        fitContainer: true,
      }),
    );
    expect(embeddedHtml).toContain("h-full min-h-0");
    expect(embeddedHtml).not.toContain("min-h-[520px]");
    expect(embeddedHtml).not.toContain("min-h-[380px]");
    expect(embeddedHtml).toContain("Browse steps");
    expect(embeddedHtml).toMatch(/<details class="[^"]+">/);

    // LogicLiveViewer wraps FlowCanvas with full height and uses describeRuleAssignments for 2nd Friday
    const liveHtml = renderToStaticMarkup(
      React.createElement(LogicLiveViewer, {
        flows: [
          {
            flowId: doc.id,
            name: doc.name,
            activeVersion: 1,
            runtimeMode: "active",
            lastActivatedAt: null,
            lastActivatedBy: null,
            logicHash: doc.contract.logicHash,
            bindingStatus: "db_active",
            bindings: [],
            runtimeScopes: [],
            draftBehindActive: false,
            catalogSkew: false,
            hasActiveStubs: false,
            exitPorts: ["DISPATCH_READY"],
            factIds: doc.interface.inputs,
          },
        ],
        catalog: fulfillmentCatalog,
        onLoadFlow: async () => {
          throw new Error("unused");
        },
        onDryRun: async () => {
          throw new Error("unused");
        },
      }),
    );
    expect(liveHtml).toContain("Data dictionary");
  });

  test("RuleMatrixEditor isolates each rule's own +7 days / 2nd Friday outcome, enforces readOnly, renders meta.source & Raw JSON", () => {
    const childDoc = createSubflowChildDoc();
    const doc = createOrderFulfillmentDoc(childDoc);
    const subflows = { [childDoc.id]: childDoc };

    // Evaluate with rule_expedite_plus_7 matching -> rule_second_friday must STILL show its OWN 2nd Friday, NOT expedited!
    const evalRes = evaluateFlow(
      doc,
      {
        snapshot: {
          db: {},
          req: {
            "req.expediteRequested": true,
            "req.orderPriority": "normal",
            "req.requestedShipDate": "2026-11-10",
          },
        },
        clock: { nowIso: "2026-11-01T12:00:00.000Z", timezone: "UTC" },
        subflows,
      },
      fulfillmentCatalog,
    );

    const branchSimpleReadOnly = renderToStaticMarkup(
      React.createElement(RuleMatrixEditor, {
        doc,
        stateId: "dispatch_rules",
        catalog: fulfillmentCatalog,
        evaluationResult: evalRes,
        readOnly: true,
        advancedMode: false,
        onChangeDocument: () => {},
      }),
    );
    expect(branchSimpleReadOnly).toContain("Requested Ship Date + 7 days");
    expect(branchSimpleReadOnly).toContain(
      "2nd Friday on or after Requested Ship Date",
    );
    expect(branchSimpleReadOnly).not.toContain("2th Friday");
    // Unmatched rule should NOT show Nov 17 from matched evaluationResult!
    expect(branchSimpleReadOnly).not.toContain("17 Nov");
    expect(branchSimpleReadOnly).toContain("SOP-4.2");
    expect(branchSimpleReadOnly).toContain("SOP-5.1");
    expect(branchSimpleReadOnly).toContain("OPS-POL-10");
    // Visible text hides raw fact IDs in Simple Mode
    const visibleBranchSimple = branchSimpleReadOnly.replace(/<[^>]+>/g, " ");
    expect(visibleBranchSimple).not.toContain("req.expediteRequested");
    expect(visibleBranchSimple).not.toContain("req.orderPriority");
    expect(visibleBranchSimple).toContain("Expedited Shipping Requested");
    // Read-only hides Add Rule & Delete Step
    expect(branchSimpleReadOnly).not.toContain("Add Rule");
    expect(branchSimpleReadOnly).not.toContain("Delete Step");
    expect(branchSimpleReadOnly).not.toContain("Delete State");

    const branchAdvEditable = renderToStaticMarkup(
      React.createElement(RuleMatrixEditor, {
        doc,
        stateId: "dispatch_rules",
        catalog: fulfillmentCatalog,
        evaluationResult: evalRes,
        readOnly: false,
        advancedMode: true,
        onChangeDocument: () => {},
      }),
    );
    expect(branchAdvEditable).toContain("Delete Step");
    expect(branchAdvEditable).not.toContain("Delete State");
    expect(branchAdvEditable).toContain("Raw JSON");
    expect(branchAdvEditable).toContain("Add Rule");

    const dtSimpleHtml = renderToStaticMarkup(
      React.createElement(RuleMatrixEditor, {
        doc,
        stateId: "tier_table",
        catalog: fulfillmentCatalog,
        readOnly: true,
        advancedMode: false,
        onChangeDocument: () => {},
      }),
    );
    expect(dtSimpleHtml).not.toContain("db.customer.accountTier");
    expect(dtSimpleHtml).toContain("Customer Account Tier");
    expect(dtSimpleHtml).toContain("TBL-VIP-1");

    const dtAdvHtml = renderToStaticMarkup(
      React.createElement(RuleMatrixEditor, {
        doc,
        stateId: "tier_table",
        catalog: fulfillmentCatalog,
        readOnly: false,
        advancedMode: true,
        onChangeDocument: () => {},
      }),
    );
    expect(dtAdvHtml).toContain("Raw JSON");
    expect(dtAdvHtml).toContain("db.customer.accountTier");
    expect(dtAdvHtml).toContain(
      'title="Service tier assigned to the customer account."',
    );
  });

  test("ConditionBuilder, PredicateEditor, and FactDescriptionHint use plain predicates and accessible description tooltips", () => {
    const hintHtml = renderToStaticMarkup(
      React.createElement(FactDescriptionHint, {
        factId: "req.expediteRequested",
        catalog: fulfillmentCatalog,
      }),
    );
    expect(hintHtml).toContain(
      'aria-label="About Expedited Shipping Requested: Whether the order requests expedited warehouse dispatch."',
    );
    expect(hintHtml).toContain(
      'title="Whether the order requests expedited warehouse dispatch."',
    );

    const missingHintHtml = renderToStaticMarkup(
      React.createElement(FactDescriptionHint, {
        factId: "unknown.fact",
        catalog: fulfillmentCatalog,
      }),
    );
    expect(missingHintHtml).toBe("");

    const plainTruthyHtml = renderToStaticMarkup(
      React.createElement(PredicateEditor, {
        value: { op: "truthy", fact: "req.expediteRequested" },
        catalog: fulfillmentCatalog,
        advancedMode: false,
        readOnly: true,
        onChange: () => {},
      }),
    );
    expect(plainTruthyHtml).toContain("is Yes");
    expect(plainTruthyHtml).not.toContain("is truthy");
    expect(plainTruthyHtml).not.toContain("Operator: truthy");

    const plainIsValidHtml = renderToStaticMarkup(
      React.createElement(PredicateEditor, {
        value: { op: "isValid", fact: "req.requestedShipDate" },
        catalog: fulfillmentCatalog,
        advancedMode: false,
        readOnly: true,
        onChange: () => {},
      }),
    );
    expect(plainIsValidHtml).toContain("has a valid date");
    expect(plainIsValidHtml).not.toContain("Operator: isValid");

    const plainInHtml = renderToStaticMarkup(
      React.createElement(PredicateEditor, {
        value: {
          op: "in",
          fact: "req.orderPriority",
          value: ["rush"],
        },
        catalog: fulfillmentCatalog,
        advancedMode: false,
        readOnly: true,
        onChange: () => {},
      }),
    );
    expect(plainInHtml).toContain("is one of");

    const advPredHtml = renderToStaticMarkup(
      React.createElement(PredicateEditor, {
        value: { op: "truthy", fact: "req.expediteRequested" },
        catalog: fulfillmentCatalog,
        advancedMode: true,
        readOnly: false,
        onChange: () => {},
      }),
    );
    expect(advPredHtml).toContain("is truthy");
    expect(advPredHtml).toContain("Operator: truthy");

    const advEqHtml = renderToStaticMarkup(
      React.createElement(PredicateEditor, {
        value: { op: "eq", fact: "req.orderPriority", value: "rush" },
        catalog: fulfillmentCatalog,
        advancedMode: true,
        readOnly: false,
        onChange: () => {},
      }),
    );
    expect(advEqHtml).toContain("equals (=)");

    const cbReadOnlyHtml = renderToStaticMarkup(
      React.createElement(ConditionBuilder, {
        value: {
          op: "all",
          conditions: [
            { op: "isValid", fact: "req.requestedShipDate" },
            {
              op: "not",
              condition: {
                op: "in",
                fact: "req.orderPriority",
                value: ["rush"],
              },
            },
          ],
        },
        catalog: fulfillmentCatalog,
        advancedMode: false,
        readOnly: true,
        onRemove: () => {},
        onChange: () => {},
      }),
    );
    expect(cbReadOnlyHtml).not.toContain("Remove group");
    expect(cbReadOnlyHtml).not.toContain("Remove condition");
    expect(cbReadOnlyHtml).not.toContain("Remove NOT group");

    const cbEditableHtml = renderToStaticMarkup(
      React.createElement(ConditionBuilder, {
        value: {
          op: "all",
          conditions: [
            {
              op: "not",
              condition: { op: "isSet", fact: "req.requestedShipDate" },
            },
          ],
        },
        catalog: fulfillmentCatalog,
        advancedMode: false,
        readOnly: false,
        onRemove: () => {},
        onChange: () => {},
      }),
    );
    expect(cbEditableHtml).toContain('title="Remove group"');
    expect(cbEditableHtml).toContain('title="Remove NOT group"');
  });
});
