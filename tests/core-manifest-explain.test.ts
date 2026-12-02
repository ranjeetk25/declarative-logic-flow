import { describe, expect, test } from "bun:test";
import {
  buildFactUsageIndex,
  createLogicDocument,
  defineFactCatalog,
  evaluateFlow,
  extractCompositeFactManifest,
  resolveSubflowDocument,
  summarizeFlowContract,
} from "../src/core";

const underwritingCatalog = defineFactCatalog({
  version: "1.0.0",
  defaultTimezone: "UTC",
  sources: {
    applicant: {
      table: "applicant",
      primaryKey: "id",
      entityIdKey: "applicantId",
      rowStrategy: "singleByPk",
    },
  },
  facts: {
    "db.applicant.creditTier": {
      namespace: "db",
      label: "Credit tier",
      group: "Applicant Profile",
      valueType: "enum",
      sourceId: "applicant",
      column: "credit_tier",
      allowedValues: [
        { value: "prime", label: "Prime" },
        { value: "standard", label: "Standard" },
      ],
      example: "prime",
    },
    "db.applicant.income": {
      namespace: "db",
      label: "Annual income",
      group: "Applicant Profile",
      valueType: "number",
      sourceId: "applicant",
      column: "income",
      example: 85000,
    },
    "req.requestedAmount": {
      namespace: "req",
      label: "Requested loan amount",
      group: "Loan Request",
      valueType: "number",
      example: 25000,
    },
    "req.promoCode": {
      namespace: "req",
      label: "Promo code",
      group: "Loan Request",
      valueType: "string",
    },
    "req.legacyRateCode": {
      namespace: "req",
      label: "Legacy rate code",
      group: "Legacy",
      valueType: "string",
      audience: "legacy",
      legacyNote: "Old system value, not used by current pricing.",
    },
    "req.internalTraceTag": {
      namespace: "req",
      label: "Internal trace tag",
      valueType: "string",
      audience: "diagnostic",
    },
  },
});

const pricingChild = createLogicDocument({
  id: "pricing_child",
  name: "Pricing Rule Chain",
  version: 2,
  factCatalogVersion: underwritingCatalog.version,
  logic: {
    initialState: "calc_ratio",
    variables: {
      db: ["db.applicant.creditTier", "db.applicant.income"],
      req: ["req.requestedAmount"],
      derived: ["derived.debtToIncome"],
    },
    states: {
      calc_ratio: {
        kind: "compute",
        label: "Compute leverage",
        assignments: [
          {
            id: "dti",
            key: "derived.debtToIncome",
            expr: {
              kind: "weightedSum",
              terms: [
                { fact: "req.requestedAmount", weight: 1 },
                { fact: "db.applicant.income", weight: -0.25 },
              ],
            },
          },
        ],
        next: "decide_rate",
      },
      decide_rate: {
        kind: "branch",
        label: "Rate tier decision",
        rules: [
          {
            id: "prime_low_ratio",
            label: "Prime low leverage",
            when: {
              op: "all",
              conditions: [
                { op: "eq", fact: "db.applicant.creditTier", value: "prime" },
                { op: "lte", fact: "derived.debtToIncome", value: 10000 },
              ],
            },
            target: "priced",
            output: {
              aprPercent: 4.5,
              approved: true,
              "appliedRule.pricing": "PRIME_LOW",
            },
          },
        ],
        defaultTarget: "priced",
        defaultOutput: {
          aprPercent: 7.9,
          approved: true,
          "appliedRule.pricing": "STANDARD_BASE",
        },
      },
      priced: {
        kind: "terminal",
        exitPort: "PRICED",
      },
    },
  },
});

const eligibilityChild = createLogicDocument({
  id: "eligibility_child",
  name: "Eligibility Check",
  version: 1,
  factCatalogVersion: underwritingCatalog.version,
  logic: {
    initialState: "check_promo",
    variables: { db: [], req: ["req.promoCode"] },
    states: {
      check_promo: {
        kind: "branch",
        label: "Check promotional waiver",
        rules: [
          {
            id: "vip_waiver",
            label: "VIP waiver",
            when: { op: "eq", fact: "req.promoCode", value: "VIP" },
            target: "eligible",
            output: { feeWaived: true },
          },
        ],
        defaultTarget: "eligible",
        defaultOutput: { feeWaived: false },
      },
      eligible: {
        kind: "terminal",
        exitPort: "ELIGIBLE",
      },
    },
  },
});

const compositeMaster = createLogicDocument({
  id: "underwriting_master",
  name: "Underwriting Master",
  version: 1,
  factCatalogVersion: underwritingCatalog.version,
  interface: {
    inputs: [
      "db.applicant.creditTier",
      "db.applicant.income",
      "req.requestedAmount",
      "req.legacyRateCode",
    ],
    exitPorts: {
      COMPLETE: { description: "Finished underwriting" },
    },
  },
  logic: {
    initialState: "step_pricing",
    variables: {
      db: ["db.applicant.creditTier", "db.applicant.income"],
      req: ["req.requestedAmount", "req.legacyRateCode"],
    },
    states: {
      step_pricing: {
        kind: "subflow",
        label: "Calculate APR",
        flowRef: {
          flowId: "pricing_child",
          version: "2",
          pinnedLogicHash: pricingChild.contract.logicHash,
        },
        inputMap: {
          "db.applicant.creditTier": "db.applicant.creditTier",
          "req.requestedAmount": "req.requestedAmount",
        },
        outputRoutes: { PRICED: "step_eligibility" },
      },
      step_eligibility: {
        kind: "subflow",
        label: "Check Eligibility",
        flowRef: {
          flowId: "eligibility_child",
          version: "1",
          pinnedLogicHash: eligibilityChild.contract.logicHash,
        },
        outputRoutes: { ELIGIBLE: "finish" },
      },
      finish: {
        kind: "terminal",
        exitPort: "COMPLETE",
        output: {
          auditLabel: "completed",
        },
        outputExpressions: {
          legacyEchoRate: { kind: "fact", fact: "req.legacyRateCode" },
          "appliedRule.master": { kind: "const", value: "MASTER_DONE" },
        },
      },
    },
  },
});

describe("resolveSubflowDocument, composite manifest, usage index, and flow contract summary", () => {
  test("resolveSubflowDocument resolves versioned, bare, @latest, and .id fallback keys", () => {
    const v1 = createLogicDocument({
      id: "child_a",
      name: "Child A v1",
      version: 1,
      factCatalogVersion: "1.0.0",
      logic: {
        initialState: "done",
        variables: { db: [], req: [] },
        states: { done: { kind: "terminal", exitPort: "OK" } },
      },
    });
    const v2 = createLogicDocument({
      id: "child_a",
      name: "Child A v2",
      version: 2,
      factCatalogVersion: "1.0.0",
      logic: {
        initialState: "done",
        variables: { db: [], req: [] },
        states: { done: { kind: "terminal", exitPort: "OK" } },
      },
    });

    expect(
      resolveSubflowDocument(
        { flowId: "child_a", version: "2" },
        { child_a: v1, "child_a@2": v2 },
      )?.version,
    ).toBe(2);

    expect(
      resolveSubflowDocument({ flowId: "child_a" }, { "child_a@latest": v2 })
        ?.version,
    ).toBe(2);

    expect(
      resolveSubflowDocument({ flowId: "child_a" }, { custom_alias: v1 })?.id,
    ).toBe("child_a");

    expect(resolveSubflowDocument({ flowId: "missing" }, { child_a: v1 })).toBe(
      undefined,
    );
  });

  test("extractCompositeFactManifest aggregates multi-child inputs, compute transitive readers, unresolved subflows, and trace-scoped activePathFactIds", () => {
    const subflows = {
      "pricing_child@2": pricingChild,
      "eligibility_child@1": eligibilityChild,
    };

    const evalRes = evaluateFlow(
      compositeMaster,
      {
        snapshot: {
          db: {
            "db.applicant.creditTier": "prime",
            "db.applicant.income": 100000,
          },
          req: {
            "req.requestedAmount": 20000,
            "req.legacyRateCode": "OLD-7",
          },
        },
        clock: { nowIso: "2026-12-01T12:00:00.000Z" },
        subflows,
      },
      underwritingCatalog,
    );
    expect(evalRes.status).toBe("completed");

    const manifest = extractCompositeFactManifest(
      compositeMaster,
      underwritingCatalog,
      subflows,
      evalRes.trace,
    );

    expect(manifest.dbFactIds).toEqual([
      "db.applicant.creditTier",
      "db.applicant.income",
    ]);
    expect(manifest.reqFactIds).toEqual([
      "req.legacyRateCode",
      "req.promoCode",
      "req.requestedAmount",
    ]);
    expect(manifest.allFactIds).toEqual([
      "db.applicant.creditTier",
      "db.applicant.income",
      "req.legacyRateCode",
      "req.promoCode",
      "req.requestedAmount",
    ]);
    expect(manifest.derivedFactIds).toEqual(["derived.debtToIncome"]);
    expect(manifest.unresolvedSubflows).toEqual([]);

    // Compute transitive propagation: db.applicant.income feeds derived.debtToIncome
    // which is read in decide_rate condition
    const incomeReaders = manifest.readersByFact["db.applicant.income"] ?? [];
    expect(incomeReaders.some((r) => r.stateId === "calc_ratio")).toBe(true);
    expect(
      incomeReaders.some(
        (r) => r.stateId === "decide_rate" && r.role === "condition",
      ),
    ).toBe(true);

    expect(manifest.factsByState.step_pricing).toEqual([
      "db.applicant.creditTier",
      "db.applicant.income",
      "req.requestedAmount",
    ]);
    expect(manifest.factsByState.step_eligibility).toEqual(["req.promoCode"]);

    // Missing child flow surfaces in unresolvedSubflows without crashing
    const partialManifest = extractCompositeFactManifest(
      compositeMaster,
      underwritingCatalog,
      { "pricing_child@2": pricingChild },
    );
    expect(partialManifest.unresolvedSubflows).toEqual(["eligibility_child"]);
  });

  test("extractCompositeFactManifest activePathFactIds skips unreached branch/subflow inputs", () => {
    const gatedMaster = createLogicDocument({
      id: "gated_master",
      name: "Gated Master",
      factCatalogVersion: underwritingCatalog.version,
      logic: {
        initialState: "gate",
        variables: {
          db: ["db.applicant.creditTier"],
          req: ["req.requestedAmount"],
        },
        states: {
          gate: {
            kind: "branch",
            rules: [
              {
                id: "skip_promo",
                when: {
                  op: "eq",
                  fact: "db.applicant.creditTier",
                  value: "prime",
                },
                target: "step_pricing",
              },
            ],
            defaultTarget: "step_eligibility",
          },
          step_pricing: {
            kind: "subflow",
            flowRef: { flowId: "pricing_child", version: "2" },
            outputRoutes: { PRICED: "done" },
          },
          step_eligibility: {
            kind: "subflow",
            flowRef: { flowId: "eligibility_child", version: "1" },
            outputRoutes: { ELIGIBLE: "done" },
          },
          done: { kind: "terminal", exitPort: "DONE" },
        },
      },
    });

    const subflows = {
      "pricing_child@2": pricingChild,
      "eligibility_child@1": eligibilityChild,
    };

    const res = evaluateFlow(
      gatedMaster,
      {
        snapshot: {
          db: {
            "db.applicant.creditTier": "prime",
            "db.applicant.income": 120000,
          },
          req: { "req.requestedAmount": 10000, "req.promoCode": "VIP" },
        },
        clock: { nowIso: "2026-12-01T12:00:00.000Z" },
        subflows,
      },
      underwritingCatalog,
    );

    const manifest = extractCompositeFactManifest(
      gatedMaster,
      underwritingCatalog,
      subflows,
      res.trace,
    );

    // step_eligibility was not visited so req.promoCode is excluded from activePathFactIds
    expect(manifest.activePathFactIds).toContain("db.applicant.creditTier");
    expect(manifest.activePathFactIds).toContain("db.applicant.income");
    expect(manifest.activePathFactIds).toContain("req.requestedAmount");
    expect(manifest.activePathFactIds).not.toContain("req.promoCode");
  });

  test("buildFactUsageIndex indexes workspace docs including compute expressions and inputMap", () => {
    const index = buildFactUsageIndex(
      [compositeMaster, pricingChild, eligibilityChild],
      underwritingCatalog,
    );
    expect(
      index["req.requestedAmount"]?.some((r) => r.role === "inputMap"),
    ).toBe(true);
    expect(
      index["req.requestedAmount"]?.some(
        (r) => r.flowId === "pricing_child" && r.role === "expression",
      ),
    ).toBe(true);
    expect(
      index["req.requestedAmount"]?.some(
        (r) => r.flowId === "pricing_child" && r.role === "condition",
      ),
    ).toBe(true);
    expect(
      index["req.promoCode"]?.some(
        (r) => r.flowId === "eligibility_child" && r.ruleId === "vip_waiver",
      ),
    ).toBe(true);
  });

  test("summarizeFlowContract classifies primary/legacy/diagnostic outputs, computes inputMap overrides/inheritance, and preserves metadata on pin drift", () => {
    const driftedPricingChild = {
      ...pricingChild,
      contract: {
        ...pricingChild.contract,
        logicHash: "sha256:drifted_hash",
      },
    };

    const summary = summarizeFlowContract(
      compositeMaster,
      underwritingCatalog,
      {
        "pricing_child@2": driftedPricingChild,
        "eligibility_child@1": eligibilityChild,
      },
    );

    expect(summary.isComposite).toBe(true);
    expect(summary.totalUniqueInputs).toBe(5);
    expect(summary.hasAnyPinDrift).toBe(true);

    // Non-date domain outputs classify cleanly into primary, legacy, and diagnostic
    const primaryKeys = summary.primaryOutputs.map((o) => o.key);
    expect(primaryKeys).toEqual([
      "aprPercent",
      "approved",
      "feeWaived",
      "auditLabel",
    ]);

    const legacyKeys = summary.legacyOutputs.map((o) => o.key);
    expect(legacyKeys).toEqual(["legacyEchoRate"]);
    const legacyEcho = summary.legacyOutputs[0];
    expect(legacyEcho?.isPassThroughEcho).toBe(true);

    const diagnosticKeys = summary.diagnosticOutputs.map((o) => o.key);
    expect(diagnosticKeys).toEqual([
      "appliedRule.pricing",
      "appliedRule.master",
    ]);

    // Step 1: pricing_child with pin drift preserves child metadata
    const step1 = summary.steps[0];
    expect(step1?.stateId).toBe("step_pricing");
    expect(step1?.pinStatus.hasDrift).toBe(true);
    expect(step1?.childFlowName).toBe("Pricing Rule Chain");
    expect(step1?.ruleCount).toBe(1);
    expect(step1?.emittedOutputKeys).toEqual([
      "aprPercent",
      "approved",
      "appliedRule.pricing",
    ]);
    expect(step1?.primaryOutputKeys).toEqual(["aprPercent", "approved"]);
    // Identity k -> k mappings are excluded from overriddenInputMap
    expect(step1?.overriddenInputMap).toEqual({});
    expect(step1?.inheritedFactIds).toEqual([
      "db.applicant.creditTier",
      "db.applicant.income",
      "req.requestedAmount",
    ]);

    // Step 2: req.promoCode is missing from compositeMaster.interface.inputs
    const step2 = summary.steps[1];
    expect(step2?.missingFromParentInterface).toEqual(["req.promoCode"]);
    expect(step2?.inheritedFactIds).toEqual([]);
  });

  test("summarizeFlowContract respects isolateInputs: true and non-identity inputMap overrides", () => {
    const isolatedMaster = createLogicDocument({
      id: "isolated_master",
      name: "Isolated Master",
      factCatalogVersion: underwritingCatalog.version,
      interface: {
        inputs: [
          "db.applicant.creditTier",
          "db.applicant.income",
          "req.requestedAmount",
        ],
        exitPorts: { DONE: {} },
      },
      logic: {
        initialState: "run_isolated",
        variables: {
          db: ["db.applicant.creditTier", "db.applicant.income"],
          req: ["req.requestedAmount"],
        },
        states: {
          run_isolated: {
            kind: "subflow",
            flowRef: { flowId: "pricing_child", version: "2" },
            isolateInputs: true,
            inputMap: {
              "db.applicant.creditTier": "prime",
              "req.requestedAmount": "req.requestedAmount",
            },
            outputRoutes: { PRICED: "done" },
          },
          done: { kind: "terminal", exitPort: "DONE" },
        },
      },
    });

    const summary = summarizeFlowContract(isolatedMaster, underwritingCatalog, {
      "pricing_child@2": pricingChild,
    });
    const step = summary.steps[0];
    expect(step?.isolateInputs).toBe(true);
    expect(step?.overriddenInputMap).toEqual({
      "db.applicant.creditTier": "prime",
    });
    // req.requestedAmount was explicitly passed via inputMap, db.applicant.income was omitted under isolateInputs: true
    expect(step?.inheritedFactIds).toEqual(["req.requestedAmount"]);
    expect(step?.missingFromParentInterface).toEqual(["db.applicant.income"]);
  });
});
