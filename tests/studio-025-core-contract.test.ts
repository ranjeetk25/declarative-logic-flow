import { describe, expect, it } from "bun:test";
import {
  buildRuleCoverageMatrix,
  previewScenarioImpact,
  runBulkSuite,
  synthesizeRuleCoverageScenarios,
} from "../src/contract";
import {
  LOGIC_SCHEMA_VERSION,
  type LogicDocument,
  NOT_SET_SENTINEL,
  canonicalizeJson,
  computeLogicHash,
  computeSemanticFlowDiff,
  defineFactCatalog,
  describeConditionNode,
  describeDerivedExpr,
  describeRuleAssignments,
  describeRuleThenSentence,
  detectDuplicateFlowNames,
  formatOrdinal,
  formatOutputValueDisplay,
} from "../src/core";

const ORDER_CATALOG = defineFactCatalog({
  version: "1.0.0",
  defaultTimezone: "UTC",
  sources: {
    orders: {
      table: "orders",
      primaryKey: "id",
      entityIdKey: "orderId",
      rowStrategy: "singleByPk",
    },
  },
  facts: {
    "db.manualOverrideDate": {
      namespace: "db",
      label: "Manual Override Date",
      valueType: "date",
      nullable: true,
      sourceId: "orders",
      column: "manual_override_date",
    },
    "db.orderPlacedDate": {
      namespace: "db",
      label: "Order Placed Date",
      valueType: "date",
      sourceId: "orders",
      column: "placed_at",
    },
    "db.contractAnchorDate": {
      namespace: "db",
      label: "Contract Anchor Date",
      valueType: "date",
      sourceId: "orders",
      column: "anchor_at",
    },
    "db.accountTier": {
      namespace: "db",
      label: "Account Tier",
      valueType: "enum",
      sourceId: "orders",
      column: "account_tier",
      allowedValues: [
        { value: "ENTERPRISE", label: "Enterprise Account" },
        { value: "STANDARD", label: "Standard Account" },
        { value: "TRIAL", label: "Trial Account" },
      ],
    },
    "db.vipFlag": {
      namespace: "db",
      label: "VIP Flag",
      valueType: "boolean",
      sourceId: "orders",
      column: "is_vip",
    },
    "req.expediteDays": {
      namespace: "req",
      label: "Expedite Days",
      valueType: "number",
    },
    "req.leadWindowDays": {
      namespace: "req",
      label: "Lead Window Days",
      valueType: "number",
    },
    "req.regionCode": {
      namespace: "req",
      label: "Region Code",
      valueType: "string",
    },
    "req.secretToken": {
      namespace: "req",
      label: "Secret Token",
      valueType: "string",
      pii: true,
    },
  },
});

function buildOrderSlaDocuments(): {
  parent: LogicDocument;
  child: LogicDocument;
} {
  const childLogic: LogicDocument["logic"] = {
    initialState: "checkTier",
    variables: {
      db: ["db.accountTier", "db.orderPlacedDate"],
      req: ["req.expediteDays"],
    },
    states: {
      checkTier: {
        kind: "branch",
        label: "Check Account Tier",
        rules: [
          {
            id: "child-ent",
            label: "Enterprise Fast-Track",
            when: {
              op: "eq",
              fact: "db.accountTier",
              value: "ENTERPRISE",
            },
            target: "childFastTrack",
            output: { slaTrack: "EXPEDITED" },
          },
        ],
        defaultTarget: "childStandard",
        defaultOutput: { slaTrack: "STANDARD" },
      },
      childFastTrack: {
        kind: "terminal",
        label: "Expedited Outcome",
        exitPort: "expedited",
        outputExpressions: {
          dispatchDeadline: {
            kind: "dateAdd",
            fact: "db.orderPlacedDate",
            days: { kind: "const", value: 2 },
            endOfDay: true,
          },
        },
      },
      childStandard: {
        kind: "terminal",
        label: "Standard Outcome",
        exitPort: "standard",
        outputExpressions: {
          dispatchDeadline: {
            kind: "dateAdd",
            fact: "db.orderPlacedDate",
            days: { kind: "fact", fact: "req.expediteDays" },
          },
        },
      },
    },
  };

  const child: LogicDocument = {
    schemaVersion: LOGIC_SCHEMA_VERSION,
    id: "sla-dispatch-child",
    name: "Dispatch SLA Subflow",
    version: 1,
    factCatalogVersion: "1.0.0",
    timezone: "UTC",
    interface: {
      inputs: ["db.accountTier", "db.orderPlacedDate", "req.expediteDays"],
      exitPorts: {
        expedited: { outputKeys: ["slaTrack", "dispatchDeadline"] },
        standard: { outputKeys: ["slaTrack", "dispatchDeadline"] },
      },
      outputDefs: {
        slaTrack: {
          label: "SLA Track",
          valueType: "enum",
          allowedValues: [
            { value: "EXPEDITED", label: "Expedited SLA" },
            { value: "STANDARD", label: "Standard SLA" },
          ],
        },
      },
    },
    logic: childLogic,
    ui: { positions: {} },
    contract: {
      logicHash: computeLogicHash(childLogic),
      conformanceVectors: [],
    },
  };

  const parentLogic: LogicDocument["logic"] = {
    initialState: "routeOrder",
    variables: {
      db: [
        "db.manualOverrideDate",
        "db.orderPlacedDate",
        "db.contractAnchorDate",
        "db.accountTier",
        "db.vipFlag",
      ],
      req: ["req.expediteDays"],
    },
    states: {
      routeOrder: {
        kind: "branch",
        label: "Route Order SLA",
        rules: [
          {
            id: "r-override",
            label: "Manual Override Window",
            when: { op: "isValid", fact: "db.manualOverrideDate" },
            target: "doneOverride",
            output: { routeMode: "MANUAL_OVERRIDE" },
            outputExpressions: {
              dueAt: { kind: "fact", fact: "db.manualOverrideDate" },
            },
          },
          {
            id: "r-vip",
            label: "VIP Priority Routing",
            when: { op: "truthy", fact: "db.vipFlag" },
            target: "delegateDispatch",
            output: { routeMode: "VIP_PRIORITY" },
          },
          {
            id: "r-large-expedite",
            label: "Extended Expedite Window",
            when: { op: "gte", fact: "req.expediteDays", value: 10 },
            target: "doneExtended",
            output: { routeMode: "EXTENDED_WINDOW" },
            outputExpressions: {
              dueAt: {
                kind: "dateAdd",
                fact: "db.contractAnchorDate",
                days: { kind: "fact", fact: "req.expediteDays" },
              },
            },
          },
        ],
        defaultTarget: "doneDefault",
        defaultOutput: { routeMode: "DEFAULT_QUEUE" },
      },
      delegateDispatch: {
        kind: "subflow",
        label: "Run Dispatch Subflow",
        flowRef: { flowId: "sla-dispatch-child", version: "1" },
        outputRoutes: {
          expedited: "doneSubflowExpedited",
          standard: "doneSubflowStandard",
        },
      },
      doneOverride: {
        kind: "terminal",
        label: "Manual Override Complete",
        exitPort: "override",
      },
      doneExtended: {
        kind: "terminal",
        label: "Extended Window Complete",
        exitPort: "extended",
      },
      doneSubflowExpedited: {
        kind: "terminal",
        label: "Subflow Expedited Complete",
        exitPort: "vipExpedited",
      },
      doneSubflowStandard: {
        kind: "terminal",
        label: "Subflow Standard Complete",
        exitPort: "vipStandard",
      },
      doneDefault: {
        kind: "terminal",
        label: "Default Queue Complete",
        exitPort: "default",
        output: { note: "Standard queue fallback" },
      },
    },
  };

  const parent: LogicDocument = {
    schemaVersion: LOGIC_SCHEMA_VERSION,
    id: "order-sla-router",
    name: "Order SLA Router",
    version: 1,
    factCatalogVersion: "1.0.0",
    timezone: "UTC",
    meta: {
      owner: "operations-platform",
      tags: ["sla", "routing"],
    },
    interface: {
      inputs: [
        "db.manualOverrideDate",
        "db.orderPlacedDate",
        "db.contractAnchorDate",
        "db.accountTier",
        "db.vipFlag",
        "req.expediteDays",
      ],
      exitPorts: {
        override: { outputKeys: ["routeMode", "dueAt"] },
        extended: { outputKeys: ["routeMode", "dueAt"] },
        vipExpedited: {
          outputKeys: ["routeMode", "slaTrack", "dispatchDeadline"],
        },
        vipStandard: {
          outputKeys: ["routeMode", "slaTrack", "dispatchDeadline"],
        },
        default: { outputKeys: ["routeMode", "note"] },
      },
      outputDefs: {
        routeMode: {
          label: "Routing Mode",
          valueType: "enum",
          allowedValues: [
            { value: "MANUAL_OVERRIDE", label: "Manual Override" },
            { value: "VIP_PRIORITY", label: "VIP Priority" },
            { value: "EXTENDED_WINDOW", label: "Extended Window" },
            { value: "DEFAULT_QUEUE", label: "Default Queue" },
          ],
        },
      },
    },
    logic: parentLogic,
    ui: { positions: {} },
    contract: {
      logicHash: computeLogicHash(parentLogic),
      conformanceVectors: [],
    },
  };

  return { parent, child };
}

describe("0.2.5 Core Contract, Prose, Ordinals, Diff & Rule-Scenario Coverage", () => {
  it("computeLogicHash strips presentation meta recursively while preserving behavioral keys and RFC 8785 canonicalizeJson", () => {
    const { parent } = buildOrderSlaDocuments();
    const baseHash = computeLogicHash(parent.logic);

    const routeState = parent.logic.states.routeOrder;
    if (routeState?.kind !== "branch") throw new Error("Expected branch");

    const decoratedLogic: LogicDocument["logic"] = {
      ...parent.logic,
      states: {
        ...parent.logic.states,
        routeOrder: {
          ...routeState,
          meta: {
            source: "policies/order-sla.ts#L12",
            description: "Entry branch",
          },
          rules: routeState.rules.map((r, idx) => ({
            ...r,
            meta: { source: `policies/order-sla.ts#L${20 + idx}` },
          })),
        },
      },
    };
    expect(computeLogicHash(decoratedLogic)).toBe(baseHash);

    // Behavioral change to an output literally named "meta" MUST change the hash
    const behavioralLogic: LogicDocument["logic"] = {
      ...parent.logic,
      states: {
        ...parent.logic.states,
        doneDefault: {
          kind: "terminal",
          exitPort: "default",
          output: { meta: "behavioral-payload" },
        },
      },
    };
    expect(computeLogicHash(behavioralLogic)).not.toBe(baseHash);

    // RFC 8785 canonicalizer keeps key sorting and -0 normalization
    expect(canonicalizeJson({ b: 1, a: -0, c: undefined })).toBe(
      '{"a":0,"b":1}',
    );
  });

  it("detectDuplicateFlowNames catches normalized collisions across distinct IDs without false positives", () => {
    const diags = detectDuplicateFlowNames([
      { id: "flow-a", name: "Order Approval Policy" },
      { id: "flow-b", name: "  order   approval   policy " },
      { id: "flow-a", name: "Order Approval Policy" },
      { id: "flow-c", name: "Unique Shipping Policy" },
    ]);
    expect(diags).toHaveLength(1);
    expect(diags[0]?.severity).toBe("warn");
    expect(diags[0]?.code).toBe("DUPLICATE_FLOW_NAME");
    expect(diags[0]?.message).toContain("flow-a");
    expect(diags[0]?.message).toContain("flow-b");

    expect(
      detectDuplicateFlowNames([
        { id: "flow-1", name: "Policy Alpha" },
        { id: "flow-2", name: "Policy Beta" },
      ]),
    ).toEqual([]);
  });

  it("formatOrdinal handles English suffixes and teen exceptions accurately", () => {
    expect(formatOrdinal(1)).toBe("1st");
    expect(formatOrdinal(2)).toBe("2nd");
    expect(formatOrdinal(2)).not.toBe("2th");
    expect(formatOrdinal(3)).toBe("3rd");
    expect(formatOrdinal(4)).toBe("4th");
    expect(formatOrdinal(11)).toBe("11th");
    expect(formatOrdinal(12)).toBe("12th");
    expect(formatOrdinal(13)).toBe("13th");
    expect(formatOrdinal(21)).toBe("21st");
    expect(formatOrdinal(22)).toBe("22nd");
    expect(formatOrdinal(23)).toBe("23rd");
    expect(formatOrdinal(101)).toBe("101st");
    expect(formatOrdinal(111)).toBe("111th");
    expect(formatOrdinal(112)).toBe("112th");
    expect(formatOrdinal(113)).toBe("113th");
  });

  it("formatOutputValueDisplay resolves outputDefs, catalog allowedValues, sensitive masking, and primitives", () => {
    const { parent } = buildOrderSlaDocuments();
    expect(
      formatOutputValueDisplay(
        "routeMode",
        "VIP_PRIORITY",
        parent,
        ORDER_CATALOG,
      ),
    ).toEqual({ label: "VIP Priority", rawCode: "VIP_PRIORITY" });

    expect(
      formatOutputValueDisplay(
        "db.accountTier",
        "ENTERPRISE",
        parent,
        ORDER_CATALOG,
      ),
    ).toEqual({ label: "Enterprise Account", rawCode: "ENTERPRISE" });

    expect(
      formatOutputValueDisplay(
        "req.secretToken",
        "tok_live_123",
        parent,
        ORDER_CATALOG,
      ),
    ).toEqual({ label: "***" });

    expect(
      formatOutputValueDisplay("enabled", true, parent, ORDER_CATALOG),
    ).toEqual({
      label: "Yes",
      rawCode: "true",
    });
    expect(
      formatOutputValueDisplay("note", null, parent, ORDER_CATALOG),
    ).toEqual({
      label: "None",
      rawCode: "null",
    });
    expect(
      formatOutputValueDisplay("note", undefined, parent, ORDER_CATALOG),
    ).toEqual({ label: "Not set" });
    expect(
      formatOutputValueDisplay("tags", [true, false], parent, ORDER_CATALOG),
    ).toEqual({ label: "Yes, No" });
  });

  it("describeConditionNode preserves legacy technical mode and adds plain-language mode", () => {
    // Technical / default mode unchanged
    expect(
      describeConditionNode(
        { op: "isValid", fact: "db.manualOverrideDate" },
        ORDER_CATALOG,
      ),
    ).toBe("Manual Override Date has a valid value");
    expect(
      describeConditionNode(
        { op: "truthy", fact: "db.vipFlag" },
        ORDER_CATALOG,
      ),
    ).toBe("VIP Flag is truthy");
    expect(
      describeConditionNode(
        {
          op: "in",
          fact: "db.accountTier",
          value: ["ENTERPRISE", NOT_SET_SENTINEL],
        },
        ORDER_CATALOG,
      ),
    ).toBe('Account Tier is one of Enterprise Account, "__not_set__"');

    // Plain mode
    expect(
      describeConditionNode(
        { op: "isValid", fact: "db.manualOverrideDate" },
        ORDER_CATALOG,
        { style: "plain" },
      ),
    ).toBe("Manual Override Date has a valid date");
    expect(
      describeConditionNode(
        { op: "isSet", fact: "db.manualOverrideDate" },
        ORDER_CATALOG,
        { style: "plain" },
      ),
    ).toBe("Manual Override Date is set");
    expect(
      describeConditionNode(
        { op: "isValid", fact: "req.emiDocURL" },
        {
          ...ORDER_CATALOG,
          facts: {
            ...ORDER_CATALOG.facts,
            "req.emiDocURL": {
              id: "req.emiDocURL",
              namespace: "req",
              label: "fallback.emiDocURL",
              valueType: "string",
            },
          },
        },
        { style: "plain" },
      ),
    ).toBe("Fallback EMI doc URL has a valid value");
    expect(
      describeConditionNode(
        { op: "truthy", fact: "db.vipFlag" },
        ORDER_CATALOG,
        { style: "plain" },
      ),
    ).toBe("VIP Flag is Yes");
    expect(
      describeConditionNode(
        { op: "falsy", fact: "db.vipFlag" },
        ORDER_CATALOG,
        { style: "plain" },
      ),
    ).toBe("VIP Flag is No");
    expect(
      describeConditionNode(
        { op: "truthy", fact: "req.regionCode" },
        ORDER_CATALOG,
        { style: "plain" },
      ),
    ).toBe("Region Code is provided");
    expect(
      describeConditionNode(
        { op: "falsy", fact: "req.regionCode" },
        ORDER_CATALOG,
        { style: "plain" },
      ),
    ).toBe("Region Code is not set");
    expect(
      describeConditionNode(
        {
          op: "in",
          fact: "db.accountTier",
          value: ["ENTERPRISE", NOT_SET_SENTINEL],
        },
        ORDER_CATALOG,
        { style: "plain" },
      ),
    ).toBe("Account Tier is one of: Enterprise Account, Not set");
    expect(
      describeConditionNode(
        { op: "notIn", fact: "db.accountTier", value: ["TRIAL"] },
        ORDER_CATALOG,
        { style: "plain" },
      ),
    ).toBe("Account Tier is none of: Trial Account");
  });

  it("describeDerivedExpr handles all 11 expression kinds including dynamic offsets, negative weightedSum, nextWeekday, and non-linear fallbacks", () => {
    expect(
      describeDerivedExpr({ kind: "const", value: 42 }, ORDER_CATALOG).text,
    ).toBe("42");

    expect(
      describeDerivedExpr(
        { kind: "fact", fact: "db.orderPlacedDate" },
        ORDER_CATALOG,
      ).text,
    ).toBe("Order Placed Date");

    expect(
      describeDerivedExpr(
        {
          kind: "dateAdd",
          fact: "db.orderPlacedDate",
          days: { kind: "const", value: 1 },
        },
        ORDER_CATALOG,
      ).text,
    ).toBe("Order Placed Date + 1 day");

    expect(
      describeDerivedExpr(
        {
          kind: "dateAdd",
          fact: "db.orderPlacedDate",
          days: { kind: "const", value: 7 },
          direction: -1,
          endOfDay: true,
        },
        ORDER_CATALOG,
      ).text,
    ).toBe("Order Placed Date - 7 days (end of day)");

    expect(
      describeDerivedExpr(
        {
          kind: "dateAdd",
          fact: "db.orderPlacedDate",
          days: { kind: "fact", fact: "req.expediteDays" },
        },
        ORDER_CATALOG,
      ).text,
    ).toBe("Order Placed Date + Expedite Days");

    expect(
      describeDerivedExpr(
        {
          kind: "dateAdd",
          fact: "db.contractAnchorDate",
          days: {
            kind: "weightedSum",
            terms: [{ fact: "req.leadWindowDays", weight: -1 }],
          },
        },
        ORDER_CATALOG,
      ).text,
    ).toBe("Contract Anchor Date - Lead Window Days");

    expect(
      describeDerivedExpr(
        {
          kind: "nextWeekday",
          fact: "db.contractAnchorDate",
          weekday: 5,
          occurrence: 2,
          inclusive: true,
        },
        ORDER_CATALOG,
      ).text,
    ).toBe("2nd Friday on or after Contract Anchor Date");

    expect(
      describeDerivedExpr(
        {
          kind: "dateBoundary",
          fact: "db.orderPlacedDate",
          unit: "month",
          boundary: "end",
        },
        ORDER_CATALOG,
      ).text,
    ).toBe("End of month of Order Placed Date");

    expect(
      describeDerivedExpr(
        {
          kind: "dateDiff",
          fact: "db.orderPlacedDate",
          unit: "calendarDays",
        },
        ORDER_CATALOG,
      ).text,
    ).toBe("Calendar days since Order Placed Date");

    expect(
      describeDerivedExpr(
        {
          kind: "coalesce",
          inputs: [
            { kind: "fact", fact: "db.manualOverrideDate" },
            { kind: "fact", fact: "db.orderPlacedDate" },
          ],
        },
        ORDER_CATALOG,
      ).text,
    ).toBe("First available of: Manual Override Date, Order Placed Date");

    expect(
      describeDerivedExpr(
        {
          kind: "sum",
          inputs: [
            { kind: "fact", fact: "req.expediteDays" },
            { kind: "const", value: 3 },
          ],
        },
        ORDER_CATALOG,
      ).text,
    ).toBe("Expedite Days + 3");

    expect(
      describeDerivedExpr(
        {
          kind: "weightedSum",
          terms: [
            { fact: "req.expediteDays", weight: 2 },
            { fact: "req.leadWindowDays", weight: -1 },
          ],
        },
        ORDER_CATALOG,
      ).text,
    ).toBe("2 × Expedite Days - Lead Window Days");

    expect(
      describeDerivedExpr(
        {
          kind: "clamp",
          expr: { kind: "fact", fact: "req.expediteDays" },
          min: 1,
          max: 30,
        },
        ORDER_CATALOG,
      ).text,
    ).toBe("Clamp Expedite Days between 1 and 30");

    expect(
      describeDerivedExpr(
        {
          kind: "mapValue",
          fact: "db.accountTier",
          mapping: { ENTERPRISE: 2, STANDARD: 5 },
          fallback: 7,
        },
        ORDER_CATALOG,
      ).text,
    ).toBe("Map Account Tier: ENTERPRISE -> 2; STANDARD -> 5; otherwise 7");

    // Deeply nested non-linear expression sets exact: false with full expressionSummary
    const deeplyNested = describeDerivedExpr(
      {
        kind: "sum",
        inputs: [
          {
            kind: "clamp",
            min: 0,
            max: 14,
            expr: {
              kind: "coalesce",
              inputs: [
                { kind: "fact", fact: "req.expediteDays" },
                { kind: "const", value: 5 },
              ],
            },
          },
          { kind: "const", value: 1 },
        ],
      },
      ORDER_CATALOG,
    );
    expect(deeplyNested.exact).toBe(false);
    expect(deeplyNested.expressionSummary).toContain("clamp(coalesce(");
  });

  it("describeRuleAssignments and describeRuleThenSentence isolate each rule's own outputs from target terminals", () => {
    const { parent } = buildOrderSlaDocuments();
    const routeState = parent.logic.states.routeOrder;
    if (routeState?.kind !== "branch") throw new Error("Expected branch");
    const overrideRule = routeState.rules[0];
    if (!overrideRule) throw new Error("Expected rule");

    // Inject misleading outputs onto target terminal and sibling default to prove isolation
    const docWithTargetOutputs: LogicDocument = {
      ...parent,
      logic: {
        ...parent.logic,
        states: {
          ...parent.logic.states,
          doneOverride: {
            kind: "terminal",
            label: "Manual Override Complete",
            exitPort: "override",
            output: { unrelatedTerminalField: "SHOULD_NOT_LEAK" },
          },
        },
      },
    };

    const assignments = describeRuleAssignments(
      overrideRule,
      docWithTargetOutputs,
      ORDER_CATALOG,
      { style: "plain" },
    );
    expect(assignments.map((a) => a.outputKey)).toEqual(["routeMode", "dueAt"]);
    expect(assignments[0]?.valueText).toBe("Manual Override");
    expect(assignments[1]?.valueText).toBe("Manual Override Date");

    const sentence = describeRuleThenSentence(
      overrideRule,
      docWithTargetOutputs,
      ORDER_CATALOG,
      { style: "plain" },
    );
    expect(sentence).toBe(
      "Set Routing Mode to Manual Override, Due at to Manual Override Date, then go to Manual Override Complete",
    );
    expect(sentence).not.toContain("SHOULD_NOT_LEAK");
  });

  it("computeSemanticFlowDiff reports metadata, interface, state, rule order, when, and then changes", () => {
    const { parent } = buildOrderSlaDocuments();
    const branch = parent.logic.states.routeOrder;
    if (branch?.kind !== "branch") throw new Error("Expected branch");
    const [rule0, rule1, rule2] = branch.rules;
    if (!rule0 || !rule1 || !rule2) throw new Error("Expected 3 rules");

    const nextDoc: LogicDocument = {
      ...parent,
      name: "Order SLA Router v2",
      meta: { ...parent.meta, owner: "revops-team" },
      interface: {
        ...parent.interface,
        inputs: [...parent.interface.inputs, "req.regionCode"],
      },
      logic: {
        ...parent.logic,
        states: {
          ...parent.logic.states,
          routeOrder: {
            ...branch,
            rules: [
              // Swapped VIP above Override and tweaked expedite threshold + output
              rule1,
              rule0,
              {
                ...rule2,
                when: { op: "gte", fact: "req.expediteDays", value: 14 },
                output: { routeMode: "EXTENDED_WINDOW", priorityCode: "P1" },
              },
              {
                id: "r-new",
                label: "Region Escalation",
                when: { op: "eq", fact: "req.regionCode", value: "EMEA" },
                target: "doneEscalated",
              },
            ],
          },
          doneEscalated: {
            kind: "terminal",
            label: "Escalated Complete",
            exitPort: "escalated",
          },
        },
      },
    };

    const diff = computeSemanticFlowDiff(parent, nextDoc, ORDER_CATALOG);
    const kinds = new Set(diff.map((d) => d.kind));
    expect(kinds.has("metadata")).toBe(true);
    expect(kinds.has("interface")).toBe(true);
    expect(kinds.has("state_added")).toBe(true);
    expect(kinds.has("rule_added")).toBe(true);
    expect(kinds.has("rule_reordered")).toBe(true);
    expect(kinds.has("rule_when_changed")).toBe(true);
    expect(kinds.has("rule_then_changed")).toBe(true);
  });

  it("synthesizeRuleCoverageScenarios, buildRuleCoverageMatrix, previewScenarioImpact, and runBulkSuite cover root+subflow rules and reachability", () => {
    const { parent, child } = buildOrderSlaDocuments();
    const nowIso = "2026-11-25T12:00:00.000Z";
    const subflows = { [child.id]: child };

    const synthesized = synthesizeRuleCoverageScenarios(parent, ORDER_CATALOG, {
      nowIso,
      subflows,
    });

    // Should hit all 3 root rules + child rule + fallback
    expect(synthesized.length).toBeGreaterThanOrEqual(5);
    expect(synthesized.some((s) => s.id === "synthesized-fallback")).toBe(true);

    // Date facts in synthesized snapshots must be staggered and not all equal to nowIso
    const nonOverrideScenario = synthesized.find(
      (s) => s.targetRuleId === "r-large-expedite",
    );
    expect(nonOverrideScenario).toBeDefined();
    expect(
      nonOverrideScenario?.vector.snapshot.db["db.contractAnchorDate"],
    ).not.toBe(nowIso);
    expect(
      nonOverrideScenario?.vector.snapshot.db["db.orderPlacedDate"],
    ).not.toBe(
      nonOverrideScenario?.vector.snapshot.db["db.contractAnchorDate"],
    );

    const vectors = synthesized.map((s) => s.vector);
    const matrix = buildRuleCoverageMatrix(parent, vectors, ORDER_CATALOG, {
      subflows,
    });
    expect(matrix.totalRules).toBe(4);
    expect(matrix.coveredRules).toBe(4);
    expect(matrix.neverHitRules).toHaveLength(0);
    expect(matrix.scenarios.every((s) => s.passedExpected === true)).toBe(true);

    // Modify expedite threshold in nextDoc and verify impact preview catches affected scenario(s)
    const branch = parent.logic.states.routeOrder;
    if (branch?.kind !== "branch") throw new Error("Expected branch");
    const nextParent: LogicDocument = {
      ...parent,
      logic: {
        ...parent.logic,
        states: {
          ...parent.logic.states,
          routeOrder: {
            ...branch,
            rules: branch.rules.map((r) =>
              r.id === "r-large-expedite"
                ? {
                    ...r,
                    when: { op: "gte", fact: "req.expediteDays", value: 99 },
                  }
                : r,
            ),
          },
        },
      },
    };
    const impact = previewScenarioImpact(
      parent,
      nextParent,
      vectors,
      ORDER_CATALOG,
      { subflows },
    );
    expect(impact.length).toBeGreaterThanOrEqual(1);
    const affected = impact.find(
      (item) => item.scenarioId === nonOverrideScenario?.id,
    );
    expect(affected).toBeDefined();
    expect(affected?.changedOutputs.some((c) => c.key === "routeMode")).toBe(
      true,
    );

    // runBulkSuite distinguishes graphReachableStates from staticallyUnreachableStates
    const docWithOrphan: LogicDocument = {
      ...parent,
      logic: {
        ...parent.logic,
        states: {
          ...parent.logic.states,
          orphanState: {
            kind: "terminal",
            label: "Orphan Terminal",
            exitPort: "default",
          },
        },
      },
    };
    const bulk = runBulkSuite(docWithOrphan, ORDER_CATALOG, {
      strategy: "hybrid",
      fuzzCount: 10,
      subflows,
    });
    expect(bulk.coverage.staticallyUnreachableStates).toEqual(["orphanState"]);
    expect(bulk.coverage.graphReachableStates).toContain("routeOrder");
    expect(bulk.coverage.graphReachableStates).not.toContain("orphanState");
    expect(bulk.coverage.deadStates).toContain("orphanState");
    expect(Array.isArray(bulk.coverage.unexercisedReachableStates)).toBe(true);
  });
});
