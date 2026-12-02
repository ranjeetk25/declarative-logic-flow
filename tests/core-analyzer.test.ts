import { describe, expect, test } from "bun:test";
import {
  type BranchStateNode,
  type ConditionNode,
  analyzeBranchStateRules,
  analyzeLogicDocument,
  createLogicDocument,
  defineFactCatalog,
  extractSubflowFromSelection,
  flowToMermaid,
  pinSubflowReference,
} from "../src/core";

const catalog = defineFactCatalog({
  version: "1.0.0",
  defaultTimezone: "Asia/Kolkata",
  sources: {
    profile: {
      table: "profile",
      primaryKey: "id",
      entityIdKey: "profileId",
      rowStrategy: "singleByPk",
    },
  },
  facts: {
    "db.profile.tier": {
      namespace: "db",
      label: "Tier",
      valueType: "enum",
      nullable: false,
      allowedValues: [
        { value: "tier-a", label: "Tier A" },
        { value: "tier-b", label: "Tier B" },
        { value: "tier-c", label: "Tier C" },
      ],
      sourceId: "profile",
      column: "meta",
      jsonPath: "$.tier",
    },
    "db.profile.score": {
      namespace: "db",
      label: "Score",
      valueType: "number",
      nullable: false,
      sourceId: "profile",
      column: "score",
    },
    "db.profile.legacyTag": {
      namespace: "db",
      label: "Legacy Tag",
      valueType: "string",
      deprecated: true,
      sourceId: "profile",
      column: "legacy_tag",
    },
  },
});

describe("core static analyzer, subflow extraction, and mermaid export", () => {
  test("detects MISSING_TARGET_STATE, UNREACHABLE_STATE, and CYCLE_WITHOUT_EXIT", () => {
    const broken = createLogicDocument({
      id: "broken_graph",
      name: "Broken Graph",
      factCatalogVersion: catalog.version,
      logic: {
        initialState: "loop_a",
        variables: { db: [], req: [] },
        states: {
          loop_a: {
            kind: "branch",
            rules: [],
            defaultTarget: "loop_b",
          },
          loop_b: {
            kind: "branch",
            rules: [],
            defaultTarget: "loop_a",
          },
          orphan: {
            kind: "branch",
            rules: [],
            defaultTarget: "non_existent",
          },
          done: {
            kind: "terminal",
            exitPort: "DONE",
          },
        },
      },
    });

    const codes = analyzeLogicDocument(broken, catalog).map((d) => d.code);
    expect(codes).toContain("CYCLE_WITHOUT_EXIT");
    expect(codes).toContain("UNREACHABLE_STATE");
    expect(codes).toContain("MISSING_TARGET_STATE");
  });

  test("allows bounded loops that have an exit path to a terminal state", () => {
    const loopWithExit = createLogicDocument({
      id: "retry_loop",
      name: "Retry Loop",
      factCatalogVersion: catalog.version,
      logic: {
        initialState: "retry",
        variables: { db: ["db.profile.score"], req: [] },
        states: {
          retry: {
            kind: "branch",
            rules: [
              {
                id: "pass",
                when: { op: "gte", fact: "db.profile.score", value: 50 },
                target: "done",
              },
            ],
            defaultTarget: "retry",
          },
          done: {
            kind: "terminal",
            exitPort: "DONE",
          },
        },
      },
    });

    const diags = analyzeLogicDocument(loopWithExit, catalog);
    expect(diags.some((d) => d.code === "CYCLE_WITHOUT_EXIT")).toBe(false);
    expect(diags.some((d) => d.code === "SELF_LOOP")).toBe(true);
  });

  test("detects UNIQUE_OVERLAP, SHADOWED_ROW, and UNCOVERED_DOMAIN_GAP with actionable gapSuggestion", () => {
    const overlapDoc = createLogicDocument({
      id: "unique_table",
      name: "Unique Table",
      factCatalogVersion: catalog.version,
      logic: {
        initialState: "matrix",
        variables: { db: ["db.profile.tier", "db.profile.score"], req: [] },
        states: {
          matrix: {
            kind: "decisionTable",
            hitPolicy: "UNIQUE",
            inputs: ["db.profile.tier", "db.profile.score"],
            rows: [
              {
                id: "r1",
                cells: {
                  "db.profile.tier": {
                    op: "eq",
                    fact: "db.profile.tier",
                    value: "tier-a",
                  },
                  "db.profile.score": {
                    op: "gte",
                    fact: "db.profile.score",
                    value: 50,
                  },
                },
                target: "out_1",
              },
              {
                id: "r2",
                cells: {
                  "db.profile.tier": {
                    op: "in",
                    fact: "db.profile.tier",
                    value: ["tier-a", "tier-b"],
                  },
                  "db.profile.score": {
                    op: "between",
                    fact: "db.profile.score",
                    min: 60,
                    max: 80,
                  },
                },
                target: "out_2",
              },
            ],
          },
          out_1: { kind: "terminal", exitPort: "OUT_1" },
          out_2: { kind: "terminal", exitPort: "OUT_2" },
        },
      },
    });

    const diags = analyzeLogicDocument(overlapDoc, catalog);
    expect(diags.some((d) => d.code === "UNIQUE_OVERLAP")).toBe(true);
    const gap = diags.find((d) => d.code === "UNCOVERED_DOMAIN_GAP");
    expect(gap).toBeDefined();
    expect(gap?.gapSuggestion).toBeDefined();

    // FIRST policy shadowing check
    const shadowedDoc = createLogicDocument({
      id: "shadowed_first",
      name: "Shadowed First",
      factCatalogVersion: catalog.version,
      logic: {
        initialState: "tbl",
        variables: { db: ["db.profile.tier"], req: [] },
        states: {
          tbl: {
            kind: "decisionTable",
            hitPolicy: "FIRST",
            inputs: ["db.profile.tier"],
            rows: [
              {
                id: "catch_all",
                cells: {
                  "db.profile.tier": { op: "any", fact: "db.profile.tier" },
                },
                target: "out_1",
              },
              {
                id: "never_reached",
                cells: {
                  "db.profile.tier": {
                    op: "eq",
                    fact: "db.profile.tier",
                    value: "tier-b",
                  },
                },
                target: "out_1",
              },
            ],
          },
          out_1: { kind: "terminal", exitPort: "OUT" },
        },
      },
    });
    expect(
      analyzeLogicDocument(shadowedDoc, catalog).some(
        (d) => d.code === "SHADOWED_ROW",
      ),
    ).toBe(true);
  });

  test("extractSubflowFromSelection splits cohesive subgraph cleanly and pins hash", () => {
    const monolith = createLogicDocument({
      id: "admission_monolith",
      name: "Admission Monolith",
      factCatalogVersion: catalog.version,
      logic: {
        initialState: "tier_check",
        variables: { db: ["db.profile.tier", "db.profile.score"], req: [] },
        states: {
          tier_check: {
            kind: "branch",
            rules: [
              {
                id: "to_retest",
                when: { op: "eq", fact: "db.profile.tier", value: "tier-c" },
                target: "retest_gate",
              },
            ],
            defaultTarget: "counselling",
          },
          retest_gate: {
            kind: "branch",
            rules: [
              {
                id: "retest_pass",
                when: { op: "gte", fact: "db.profile.score", value: 70 },
                target: "counselling",
              },
            ],
            defaultTarget: "rejected",
          },
          counselling: {
            kind: "terminal",
            exitPort: "COUNSELLING",
            output: { route: "book_slot" },
          },
          rejected: {
            kind: "terminal",
            exitPort: "REJECTED",
            output: { route: "reject" },
          },
        },
      },
    });

    const { updatedParent: parent, extractedChild: child } =
      extractSubflowFromSelection({
        parent: monolith,
        stateIds: ["retest_gate"],
        subflowId: "retest_flow",
        subflowName: "Retest Flow",
        entryStateId: "retest_gate",
      });

    expect(child.id).toBe("retest_flow");
    expect(Object.keys(child.interface.exitPorts).length).toBe(2);
    expect(parent.logic.states.subflow_retest_flow?.kind).toBe("subflow");

    const pinnedParent = pinSubflowReference(
      parent,
      "subflow_retest_flow",
      child,
    );
    const sfState = pinnedParent.logic.states.subflow_retest_flow;
    expect(sfState?.kind).toBe("subflow");
    if (sfState?.kind === "subflow") {
      expect(sfState.flowRef.pinnedLogicHash).toBe(child.contract.logicHash);
    }

    const mermaid = flowToMermaid(pinnedParent);
    expect(mermaid).toContain("flowchart");
    expect(mermaid).toContain("tier_check");
  });

  test("flags UNKNOWN_FACT, DEPRECATED_FACT, and SUBFLOW_CYCLE", () => {
    const docA = createLogicDocument({
      id: "flow_a",
      name: "Flow A",
      factCatalogVersion: catalog.version,
      logic: {
        initialState: "use_old",
        variables: {
          db: ["db.profile.legacyTag", "db.profile.doesNotExist"],
          req: [],
        },
        states: {
          use_old: {
            kind: "branch",
            rules: [
              {
                id: "r1",
                when: { op: "eq", fact: "db.profile.legacyTag", value: "old" },
                target: "call_b",
              },
            ],
            defaultTarget: "done",
          },
          call_b: {
            kind: "subflow",
            flowRef: { flowId: "flow_b" },
            outputRoutes: { DONE: "done" },
          },
          done: { kind: "terminal", exitPort: "DONE" },
        },
      },
    });
    const docB = createLogicDocument({
      id: "flow_b",
      name: "Flow B",
      factCatalogVersion: catalog.version,
      logic: {
        initialState: "call_a",
        variables: { db: [], req: [] },
        states: {
          call_a: {
            kind: "subflow",
            flowRef: { flowId: "flow_a" },
            outputRoutes: { DONE: "done" },
          },
          done: { kind: "terminal", exitPort: "DONE" },
        },
      },
    });

    const diags = analyzeLogicDocument(docA, catalog, {
      flow_a: docA,
      flow_b: docB,
    });
    const codes = diags.map((d) => d.code);
    expect(codes).toContain("DEPRECATED_FACT");
    expect(codes).toContain("UNKNOWN_FACT");
    expect(codes).toContain("SUBFLOW_CYCLE");
  });

  test("analyzeBranchStateRules detects BRANCH_UNREACHABLE_RULE and BRANCH_SHADOWED_RULE across boolean, numeric, set, and relativeOffset trees", () => {
    const state: BranchStateNode = {
      kind: "branch",
      rules: [
        {
          id: "contradiction",
          when: {
            op: "all",
            conditions: [
              { op: "gt", fact: "db.profile.score", value: 80 },
              { op: "lte", fact: "db.profile.score", value: 50 },
            ],
          },
          target: "done",
        },
        {
          id: "tier_broad",
          when: {
            op: "anyGroup",
            conditions: [
              { op: "eq", fact: "db.profile.tier", value: "tier-a" },
              { op: "eq", fact: "db.profile.tier", value: "tier-b" },
            ],
          },
          target: "done",
        },
        {
          id: "tier_narrow",
          when: {
            op: "all",
            conditions: [
              { op: "eq", fact: "db.profile.tier", value: "tier-a" },
              { op: "gte", fact: "db.profile.score", value: 60 },
            ],
          },
          target: "done",
        },
        {
          id: "window_broad",
          when: {
            op: "relativeOffset",
            fact: "req.slotAt",
            min: -10,
            max: 0,
            unit: "calendarDays",
          },
          target: "done",
        },
        {
          id: "window_narrow",
          when: {
            op: "relativeOffset",
            fact: "req.slotAt",
            min: -5,
            max: -3,
            unit: "calendarDays",
          },
          target: "done",
        },
        {
          id: "truthy_gate",
          when: { op: "truthy", fact: "req.discount" },
          target: "done",
        },
        {
          id: "gt_zero_shadowed",
          when: { op: "gt", fact: "req.discount", value: 0 },
          target: "done",
        },
        {
          id: "gte_zero_not_shadowed",
          when: { op: "gte", fact: "req.other", value: 0 },
          target: "done",
        },
        {
          id: "catch_all",
          when: { op: "any" },
          target: "done",
        },
        {
          id: "after_catch_all",
          when: { op: "isSet", fact: "req.later" },
          target: "done",
        },
      ],
      defaultTarget: "done",
    };

    const diags = analyzeBranchStateRules("branch_check", state);
    expect(diags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "warn",
          code: "BRANCH_UNREACHABLE_RULE",
          stateId: "branch_check",
          ruleId: "contradiction",
        }),
        expect.objectContaining({
          severity: "warn",
          code: "BRANCH_SHADOWED_RULE",
          stateId: "branch_check",
          ruleId: "tier_narrow",
        }),
        expect.objectContaining({
          severity: "warn",
          code: "BRANCH_SHADOWED_RULE",
          stateId: "branch_check",
          ruleId: "window_narrow",
        }),
        expect.objectContaining({
          severity: "warn",
          code: "BRANCH_SHADOWED_RULE",
          stateId: "branch_check",
          ruleId: "gt_zero_shadowed",
        }),
        expect.objectContaining({
          severity: "warn",
          code: "BRANCH_UNREACHABLE_RULE",
          stateId: "branch_check",
          ruleId: "after_catch_all",
        }),
      ]),
    );
    expect(diags.some((d) => d.ruleId === "gte_zero_not_shadowed")).toBe(false);

    // analyzeLogicDocument invokes branch analysis too
    const doc = createLogicDocument({
      id: "branch_doc",
      name: "Branch Doc",
      factCatalogVersion: catalog.version,
      logic: {
        initialState: "branch_check",
        variables: { db: ["db.profile.tier", "db.profile.score"], req: [] },
        states: {
          branch_check: {
            kind: "branch",
            rules: [
              {
                id: "r_set",
                when: { op: "isSet", fact: "db.profile.tier" },
                target: "done",
              },
              {
                id: "r_include_missing",
                when: {
                  op: "eq",
                  fact: "db.profile.tier",
                  value: "tier-a",
                  missingPolicy: "includeMissing",
                },
                target: "done",
              },
              {
                id: "r_strict_eq",
                when: { op: "eq", fact: "db.profile.tier", value: "tier-b" },
                target: "done",
              },
            ],
            defaultTarget: "done",
          },
          done: { kind: "terminal", exitPort: "DONE" },
        },
      },
    });
    const docDiags = analyzeLogicDocument(doc, catalog);
    expect(
      docDiags.some(
        (d) => d.code === "BRANCH_SHADOWED_RULE" && d.ruleId === "r_strict_eq",
      ),
    ).toBe(true);
    expect(docDiags.some((d) => d.ruleId === "r_include_missing")).toBe(false);
  });

  test("analyzeBranchStateRules emits BRANCH_ANALYSIS_BOUNDED when rules > 64, depth > 8, or clause checks > 2500", () => {
    const manyRulesState: BranchStateNode = {
      kind: "branch",
      rules: Array.from({ length: 65 }, (_, i) => ({
        id: `r_${i}`,
        when: { op: "eq", fact: "req.code", value: i },
        target: "done",
      })),
      defaultTarget: "done",
    };
    expect(analyzeBranchStateRules("many", manyRulesState)).toEqual([
      expect.objectContaining({
        severity: "info",
        code: "BRANCH_ANALYSIS_BOUNDED",
        stateId: "many",
      }),
    ]);

    let deepCond: ConditionNode = { op: "eq", fact: "req.x", value: 1 };
    for (let i = 0; i < 9; i++) {
      deepCond = { op: "not", condition: deepCond };
    }
    const deepState: BranchStateNode = {
      kind: "branch",
      rules: [{ id: "deep", when: deepCond, target: "done" }],
      defaultTarget: "done",
    };
    expect(analyzeBranchStateRules("deep_state", deepState)).toEqual([
      expect.objectContaining({
        severity: "info",
        code: "BRANCH_ANALYSIS_BOUNDED",
        stateId: "deep_state",
      }),
    ]);

    // 12 independent anyGroups of 2 clauses -> 2^12 = 4096 DNF clauses > 2500 budget
    const dnfBoomState: BranchStateNode = {
      kind: "branch",
      rules: [
        {
          id: "dnf_boom",
          when: {
            op: "all",
            conditions: Array.from({ length: 12 }, (_, i) => ({
              op: "anyGroup" as const,
              conditions: [
                { op: "eq" as const, fact: `req.f${i}`, value: "a" },
                { op: "eq" as const, fact: `req.f${i}`, value: "b" },
              ],
            })),
          },
          target: "done",
        },
      ],
      defaultTarget: "done",
    };
    expect(analyzeBranchStateRules("boom_state", dnfBoomState)).toEqual([
      expect.objectContaining({
        severity: "info",
        code: "BRANCH_ANALYSIS_BOUNDED",
        stateId: "boom_state",
      }),
    ]);
  });
});
