import { describe, expect, test } from "bun:test";
import {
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
});
