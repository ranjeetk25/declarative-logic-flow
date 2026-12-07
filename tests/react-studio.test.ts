import { describe, expect, test } from "bun:test";
import pako from "pako";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BulkRunResult } from "../src/contract";
import type { LiveFlowRecord } from "../src/core/ports";

test("live explorer and history respect viewer capability", () => {
  const flow: LiveFlowRecord = {
    flowId: "flow",
    name: "Example",
    activeVersion: 1,
    runtimeMode: "active",
    lastActivatedAt: null,
    lastActivatedBy: null,
    logicHash: "hash",
    bindingStatus: "db_active",
    bindings: [],
    runtimeScopes: [],
    draftBehindActive: false,
    catalogSkew: false,
    hasActiveStubs: false,
    exitPorts: [],
    factIds: [],
  };
  const explorer = renderToStaticMarkup(
    React.createElement(LogicLiveViewer, {
      flows: [flow],
      catalog: testCatalog,
      onLoadFlow: async () => {
        throw new Error("unused");
      },
      onDryRun: async () => {
        throw new Error("unused");
      },
    }),
  );
  expect(explorer).toContain("Data dictionary");
  expect(explorer).toContain("Find a flow");
  const history = renderToStaticMarkup(
    React.createElement(VersionHistoryPanel, {
      release: { ...flow, draft: null },
      versions: [],
      audit: [],
      dependents: [],
      capability: "viewer",
      onLoadVersion: async () => createFixtureDoc(),
      onSetRuntimeMode: async () => {},
      onImportBundle: async () => {},
    }),
  );
  expect(history).not.toContain("Import verified bundle");
  expect(history).not.toContain("Change runtime mode");
});
import { runBulkSuite } from "../src/contract";
import {
  type ConditionNode,
  type LogicDocument,
  NOT_SET_SENTINEL,
  type StaticDiagnostic,
  analyzeLogicDocument,
  canonicalizeJson,
  computeLogicHash,
  createLogicDocument,
  defineFactCatalog,
  evaluateFlow,
} from "../src/core";
import {
  ConditionBuilder,
  DateTimeline,
  DiagnosticsSidebar,
  FlowCanvas,
  FlowComposition,
  LogicLiveViewer,
  LogicStudio,
  PlaygroundDrawer,
  PredicateEditor,
  RuleMatrixEditor,
  StudioHeader,
  VersionHistoryPanel,
  addBranchRule,
  addDecisionTableColumn,
  addDecisionTableRow,
  addState,
  addStepTransition,
  applyGapSuggestion,
  buildDateOffsetPreset,
  buttonVariants,
  canRedo,
  canUndo,
  coerceScalarInput,
  computeElkAutoLayout,
  computeFallbackLayeredLayout,
  connectStates,
  createStudioHistory,
  decodeStudioHashUrl,
  detectDateOffsetPreset,
  encodeStudioHashUrl,
  extractSubflowSelection,
  formatPredicateSummary,
  inferEntryStateId,
  isForbiddenObjectKey,
  lookupRowCoverage,
  moveDecisionTableRow,
  pushStudioHistory,
  reconcileControlledValueSync,
  redoStudioHistory,
  removeBranchRule,
  removeDecisionTableColumn,
  removeDecisionTableRow,
  removeState,
  removeStepTransition,
  renameState,
  reorderDecisionTableColumn,
  setInitialState,
  shiftIsoByDays,
  stripForbiddenKeys,
  undoStudioHistory,
  updateBranchRule,
  updateDecisionTableCell,
  updateDecisionTableHitPolicy,
  updateDecisionTableRow,
  updateDocumentMeta,
  updateState,
  updateStatePositions,
  updateStepTransition,
  updateUiViewport,
} from "../src/react";

const testCatalog = defineFactCatalog({
  version: "1.0.0",
  defaultTimezone: "Asia/Kolkata",
  sources: {
    profile: {
      table: "profile",
      primaryKey: "id",
      entityIdKey: "profileId",
      rowStrategy: "singleByPk",
    },
    qualifier: {
      table: "qualifier_slot",
      primaryKey: "id",
      entityIdKey: "profileId",
      secondaryKeyColumn: "cohort_id",
      secondaryEntityIdKey: "cohortId",
      rowStrategy: "latestByCompositeKey",
    },
  },
  facts: {
    "db.qualifier.counsellingTier": {
      namespace: "db",
      label: "Counselling Tier",
      valueType: "enum",
      nullable: true,
      allowedValues: [
        { value: "new-tier-0", label: "Tier 0" },
        { value: "new-tier-1", label: "Tier 1" },
        { value: "new-tier-3", label: "Tier 3" },
      ],
      sourceId: "qualifier",
      column: "meta",
      jsonPath: "$.counsellingTier",
    },
    "db.profile.score": {
      namespace: "db",
      label: "Score",
      valueType: "number",
      nullable: false,
      sourceId: "profile",
      column: "score",
    },
    "db.qualifier.slotTime": {
      namespace: "db",
      label: "Slot Time",
      valueType: "date",
      nullable: true,
      storedTimezone: "Asia/Kolkata",
      sourceId: "qualifier",
      column: "slot_time",
    },
    "req.hasPaidBookingFee": {
      namespace: "req",
      label: "Has Paid Booking Fee",
      valueType: "boolean",
      nullable: false,
    },
  },
});

function createFixtureDoc(): LogicDocument {
  return createLogicDocument({
    id: "admissions_routing",
    name: "Admissions Routing",
    version: 1,
    factCatalogVersion: testCatalog.version,
    timezone: "Asia/Kolkata",
    logic: {
      initialState: "slot_gate",
      variables: {
        db: [
          "db.qualifier.counsellingTier",
          "db.profile.score",
          "db.qualifier.slotTime",
        ],
        req: ["req.hasPaidBookingFee"],
      },
      states: {
        slot_gate: {
          kind: "branch",
          label: "Slot Window Gate",
          rules: [
            {
              id: "r_countdown",
              label: "Countdown -5..-3d",
              when: {
                op: "all",
                conditions: [
                  buildDateOffsetPreset(
                    "countdown_5_3",
                    "db.qualifier.slotTime",
                    "Asia/Kolkata",
                  ),
                  {
                    op: "eq",
                    fact: "req.hasPaidBookingFee",
                    value: true,
                    missingPolicy: "failClosed",
                  },
                ],
              },
              target: "tier_matrix",
            },
          ],
          defaultTarget: "compute_score",
        },
        compute_score: {
          kind: "compute",
          label: "Derived Score",
          assignments: [
            {
              id: "a1",
              key: "derived.daysFromSlot",
              expr: {
                kind: "dateDiff",
                fact: "db.qualifier.slotTime",
                unit: "calendarDays",
                timezone: "Asia/Kolkata",
              },
            },
          ],
          next: "tier_matrix",
        },
        tier_matrix: {
          kind: "decisionTable",
          label: "Tier Decision Matrix",
          hitPolicy: "FIRST",
          inputs: ["db.qualifier.counsellingTier", "req.hasPaidBookingFee"],
          rows: [
            {
              id: "row_tier0_paid",
              label: "Tier 0 Paid",
              enabled: true,
              cells: {
                "db.qualifier.counsellingTier": {
                  op: "in",
                  fact: "db.qualifier.counsellingTier",
                  value: ["new-tier-0"],
                  missingPolicy: "failClosed",
                },
                "req.hasPaidBookingFee": {
                  op: "eq",
                  fact: "req.hasPaidBookingFee",
                  value: true,
                },
              },
              target: "confirm_step",
              output: { route: "fast_track" },
            },
          ],
          defaultTarget: "done_review",
          defaultOutput: { route: "manual_review" },
        },
        confirm_step: {
          kind: "step",
          label: "Confirm Booking Step",
          screen: "confirm_screen",
          transitions: [
            {
              id: "tr_confirm",
              event: "CONFIRM",
              when: {
                op: "not",
                condition: {
                  op: "isNotSet",
                  fact: "db.qualifier.counsellingTier",
                },
              },
              target: "child_subflow",
            },
          ],
        },
        child_subflow: {
          kind: "subflow",
          label: "Verify Subflow",
          flowRef: { flowId: "kyc_verify", version: "1" },
          inputMap: { "req.tier": "db.qualifier.counsellingTier" },
          outputRoutes: { APPROVED: "done_approved" },
          defaultTarget: "done_review",
          stub: {
            enabled: true,
            exitPort: "APPROVED",
            outcome: { verified: true },
          },
        },
        done_approved: {
          kind: "terminal",
          label: "Approved",
          exitPort: "APPROVED",
          output: { decision: "approved" },
        },
        done_review: {
          kind: "terminal",
          label: "Manual Review",
          exitPort: "REVIEW",
          output: { decision: "review" },
        },
      },
    },
    ui: {
      positions: {
        slot_gate: { x: 40, y: 100 },
        compute_score: { x: 300, y: 40 },
        tier_matrix: { x: 300, y: 200 },
        confirm_step: { x: 580, y: 120 },
        child_subflow: { x: 840, y: 120 },
        done_approved: { x: 1100, y: 60 },
        done_review: { x: 1100, y: 220 },
      },
    },
  });
}

test("Playground shows failed, disabled and skipped rules with the captured clock", () => {
  const doc = createLogicDocument({
    id: "trace_playground",
    name: "Trace Playground",
    factCatalogVersion: testCatalog.version,
    logic: {
      initialState: "route",
      variables: { db: [], req: ["req.hasPaidBookingFee"] },
      states: {
        route: {
          kind: "branch",
          rules: [
            {
              id: "fee_not_paid",
              when: { op: "eq", fact: "req.hasPaidBookingFee", value: false },
              target: "other",
            },
            {
              id: "fee_paid",
              when: { op: "eq", fact: "req.hasPaidBookingFee", value: true },
              target: "review",
            },
            {
              id: "disabled_rule",
              enabled: false,
              when: { op: "any" },
              target: "other",
            },
            { id: "later_rule", when: { op: "any" }, target: "other" },
          ],
          defaultTarget: "other",
        },
        review: {
          kind: "step",
          transitions: [
            { id: "approve", event: "CONFIRM", target: "done" },
            { id: "reject", event: "REJECT", target: "other" },
            { id: "later_transition", event: "CONFIRM", target: "other" },
          ],
        },
        done: { kind: "terminal", exitPort: "DONE" },
        other: { kind: "terminal", exitPort: "OTHER" },
      },
    },
  });
  const snapshot = { db: {}, req: { "req.hasPaidBookingFee": true } };
  const clock = {
    nowIso: "2026-11-28T23:45:00.000Z",
    timezone: "America/Toronto",
  };
  const result = evaluateFlow(
    doc,
    { snapshot, clock, event: "CONFIRM" },
    testCatalog,
  );

  expect(result.finalState).toBe("done");
  expect(result.trace.clock).toEqual(clock);
  expect(result.trace.steps[0]?.ruleTraces).toMatchObject([
    { ruleId: "fee_not_paid", matched: false, leafTraces: [{ passed: false }] },
    { ruleId: "fee_paid", selected: true },
    { ruleId: "disabled_rule", enabled: false, leafTraces: [] },
    { ruleId: "later_rule", skipped: true, leafTraces: [] },
  ]);
  expect(result.trace.steps[1]?.ruleTraces).toMatchObject([
    { ruleId: "approve", selected: true },
    { ruleId: "later_transition", skipped: true, leafTraces: [] },
  ]);

  const html = renderToStaticMarkup(
    React.createElement(PlaygroundDrawer, {
      doc,
      catalog: testCatalog,
      snapshot,
      onChangeSnapshot: () => {},
      evaluationResult: result,
      onEvaluationResult: () => {},
      bulkResult: null,
      onBulkResult: () => {},
    }),
  );
  expect(html).toContain("Did not match");
  expect(html).toContain("Disabled");
  expect(html).toContain("Skipped after earlier match");
  expect(html).toContain("Use evaluation clock");
  expect(html).toContain(clock.nowIso);
  expect(html).toContain(clock.timezone);
});

describe("Track C studioState headless helpers", () => {
  test("undo/redo history stack tracks mutations and recomputes logicHash", () => {
    const initial = createFixtureDoc();
    let history = createStudioHistory(initial, 3);
    expect(canUndo(history)).toBe(false);
    expect(canRedo(history)).toBe(false);

    // Pushing an identical doc is a no-op
    history = pushStudioHistory(history, initial);
    expect(canUndo(history)).toBe(false);

    // Mutate rule and verify logicHash updates
    const doc1 = updateDecisionTableHitPolicy(
      history.present,
      "tier_matrix",
      "COLLECT",
    );
    expect(doc1.contract.logicHash).not.toBe(initial.contract.logicHash);
    expect(doc1.contract.logicHash).toBe(computeLogicHash(doc1.logic));
    history = pushStudioHistory(history, doc1);
    expect(canUndo(history)).toBe(true);

    // Mutate 3 more times to exercise maxHistory cap = 3
    const doc2 = addDecisionTableRow(history.present, "tier_matrix", {
      id: "row_extra_1",
    });
    const doc3 = addDecisionTableRow(doc2, "tier_matrix", {
      id: "row_extra_2",
    });
    const doc4 = addDecisionTableRow(doc3, "tier_matrix", {
      id: "row_extra_3",
    });
    history = pushStudioHistory(history, doc2);
    history = pushStudioHistory(history, doc3);
    history = pushStudioHistory(history, doc4);
    expect(history.past.length).toBe(3);

    // Continuous drag update (recordHistory: false) replaces present without adding past entry
    const moved = updateStatePositions(history.present, {
      slot_gate: { x: 500, y: 500 },
    });
    history = pushStudioHistory(history, moved, { recordHistory: false });
    expect(history.past.length).toBe(3);
    expect(history.present.ui.positions.slot_gate).toEqual({ x: 500, y: 500 });

    // Undo and redo restore exact snapshots
    history = undoStudioHistory(history);
    expect(canRedo(history)).toBe(true);
    expect(history.present.contract.logicHash).toBe(doc3.contract.logicHash);

    history = redoStudioHistory(history);
    expect(history.present.contract.logicHash).toBe(moved.contract.logicHash);
  });

  test("logicHash stays invariant on UI position/viewport edits and mutates on rule edits", () => {
    const doc = createFixtureDoc();
    const origHash = doc.contract.logicHash;

    const repositioned = updateStatePositions(doc, {
      slot_gate: { x: 999, y: 777 },
      tier_matrix: { x: 123, y: 456 },
    });
    expect(repositioned.contract.logicHash).toBe(origHash);

    const zoomed = updateUiViewport(repositioned, { x: 10, y: 20, zoom: 1.5 });
    expect(zoomed.contract.logicHash).toBe(origHash);

    const renamedMeta = updateDocumentMeta(zoomed, {
      name: "Renamed Routing",
      timezone: "UTC",
    });
    expect(renamedMeta.name).toBe("Renamed Routing");
    expect(renamedMeta.timezone).toBe("UTC");
    expect(renamedMeta.contract.logicHash).toBe(origHash);

    const cellEdited = updateDecisionTableCell(
      zoomed,
      "tier_matrix",
      "row_tier0_paid",
      "db.qualifier.counsellingTier",
      {
        op: "in",
        fact: "db.qualifier.counsellingTier",
        value: ["new-tier-0", NOT_SET_SENTINEL],
        missingPolicy: "includeMissing",
      },
    );
    expect(cellEdited.contract.logicHash).not.toBe(origHash);
    expect(cellEdited.contract.logicHash).toBe(
      computeLogicHash(cellEdited.logic),
    );
  });

  test("state CRUD, renameState, connectStates, and decision table/branch/step mutations", () => {
    let doc = createFixtureDoc();

    // Add + connect + rename + setInitial + remove state
    doc = addState(doc, {
      id: "extra_branch",
      kind: "branch",
      position: { x: 50, y: 50 },
    });
    expect(doc.logic.states.extra_branch?.kind).toBe("branch");

    doc = connectStates(doc, "extra_branch", "done_review", {
      label: "To review",
    });
    const extraBranch = doc.logic.states.extra_branch;
    expect(extraBranch?.kind).toBe("branch");
    if (extraBranch?.kind === "branch") {
      expect(extraBranch.rules.length).toBe(1);
      expect(extraBranch.rules[0]?.target).toBe("done_review");
    }

    doc = renameState(doc, "extra_branch", "renamed_branch");
    expect(doc.logic.states.extra_branch).toBeUndefined();
    expect(doc.logic.states.renamed_branch?.kind).toBe("branch");

    doc = setInitialState(doc, "renamed_branch");
    expect(doc.logic.initialState).toBe("renamed_branch");

    doc = removeState(doc, "renamed_branch");
    expect(doc.logic.states.renamed_branch).toBeUndefined();
    expect(doc.logic.initialState).not.toBe("renamed_branch");

    // Decision table columns & rows
    doc = addDecisionTableColumn(doc, "tier_matrix", "db.profile.score");
    doc = reorderDecisionTableColumn(doc, "tier_matrix", 2, 0);
    let table = doc.logic.states.tier_matrix;
    if (table?.kind === "decisionTable") {
      expect(table.inputs[0]).toBe("db.profile.score");
    }

    doc = addDecisionTableRow(doc, "tier_matrix", { id: "row_second" });
    doc = moveDecisionTableRow(doc, "tier_matrix", 1, 0);
    doc = updateDecisionTableRow(doc, "tier_matrix", "row_second", {
      label: "Second Moved First",
    });
    table = doc.logic.states.tier_matrix;
    if (table?.kind === "decisionTable") {
      expect(table.rows[0]?.id).toBe("row_second");
      expect(table.rows[0]?.label).toBe("Second Moved First");
    }

    doc = removeDecisionTableColumn(doc, "tier_matrix", "db.profile.score");
    doc = removeDecisionTableRow(doc, "tier_matrix", "row_second");
    table = doc.logic.states.tier_matrix;
    if (table?.kind === "decisionTable") {
      expect(table.inputs).not.toContain("db.profile.score");
      expect(table.rows.length).toBe(1);
    }

    // Branch rules and step transitions
    doc = addBranchRule(doc, "slot_gate", {
      id: "r_added",
      target: "done_review",
    });
    doc = updateBranchRule(doc, "slot_gate", "r_added", { enabled: false });
    doc = removeBranchRule(doc, "slot_gate", "r_added");

    doc = addStepTransition(doc, "confirm_step", {
      id: "tr_cancel",
      event: "CANCEL",
      target: "done_review",
    });
    doc = updateStepTransition(doc, "confirm_step", "tr_cancel", {
      label: "Cancel flow",
    });
    doc = removeStepTransition(doc, "confirm_step", "tr_cancel");
    const step = doc.logic.states.confirm_step;
    if (step?.kind === "step") {
      expect(step.transitions.length).toBe(1);
    }

    // Guard against removing last remaining state
    const minimal = createLogicDocument({
      id: "single",
      name: "Single",
      factCatalogVersion: "1.0.0",
      logic: {
        initialState: "only",
        variables: { db: [], req: [] },
        states: {
          only: { kind: "terminal", exitPort: "DONE" },
        },
      },
    });
    expect(() => removeState(minimal, "only")).toThrow();
  });

  test("applyGapSuggestion inserts gap-filling row and resolves uncovered domain gap", () => {
    const gapDoc = createLogicDocument({
      id: "gap_flow",
      name: "Gap Flow",
      factCatalogVersion: testCatalog.version,
      logic: {
        initialState: "dt",
        variables: {
          db: ["db.qualifier.counsellingTier"],
          req: [],
        },
        states: {
          dt: {
            kind: "decisionTable",
            hitPolicy: "FIRST",
            inputs: ["db.qualifier.counsellingTier"],
            rows: [
              {
                id: "r0",
                cells: {
                  "db.qualifier.counsellingTier": {
                    op: "in",
                    fact: "db.qualifier.counsellingTier",
                    value: ["new-tier-0", "new-tier-1"],
                    missingPolicy: "failClosed",
                  },
                },
                target: "done",
              },
            ],
          },
          done: {
            kind: "terminal",
            exitPort: "DONE",
          },
        },
      },
    });

    const diagsBefore = analyzeLogicDocument(gapDoc, testCatalog);
    const gapDiag = diagsBefore.find(
      (d) => d.code === "UNCOVERED_DOMAIN_GAP" && d.gapSuggestion !== undefined,
    );
    expect(gapDiag).toBeDefined();
    if (!gapDiag) throw new Error("Expected UNCOVERED_DOMAIN_GAP diagnostic");

    const filledDoc = applyGapSuggestion(gapDoc, gapDiag);
    const dt = filledDoc.logic.states.dt;
    expect(dt?.kind).toBe("decisionTable");
    if (dt?.kind === "decisionTable") {
      expect(dt.rows.length).toBe(2);
    }

    const diagsAfter = analyzeLogicDocument(filledDoc, testCatalog);
    const remainingGaps = diagsAfter.filter(
      (d) => d.code === "UNCOVERED_DOMAIN_GAP",
    );
    expect(remainingGaps.length).toBe(0);
  });

  test("extractSubflowSelection splits cohesive subgraph and preserves runtime evaluation", () => {
    const doc = createFixtureDoc();
    const selection = ["tier_matrix", "confirm_step"];
    expect(inferEntryStateId(doc, selection)).toBe("tier_matrix");

    const { updatedParent, extractedChild } = extractSubflowSelection(doc, {
      stateIds: selection,
      subflowId: "tier_and_confirm",
      subflowName: "Tier & Confirm",
    });

    expect(updatedParent.logic.states.tier_matrix).toBeUndefined();
    expect(updatedParent.logic.states.confirm_step).toBeUndefined();
    const sfNode = updatedParent.logic.states.subflow_tier_and_confirm;
    expect(sfNode?.kind).toBe("subflow");
    if (sfNode?.kind === "subflow") {
      expect(sfNode.flowRef.pinnedLogicHash).toBe(
        extractedChild.contract.logicHash,
      );
    }

    const clock = {
      nowIso: "2026-11-20T06:00:00.000Z",
      timezone: "Asia/Kolkata",
    };
    const snapshot = {
      db: {
        "db.qualifier.counsellingTier": "new-tier-0",
        "db.qualifier.slotTime": "2026-11-24 10:00:00",
      },
      req: {
        "req.hasPaidBookingFee": true,
      },
    };

    const origRes = evaluateFlow(
      doc,
      { snapshot, clock, event: "CONFIRM", allowStubs: true },
      testCatalog,
    );
    const splitRes = evaluateFlow(
      updatedParent,
      {
        snapshot,
        clock,
        event: "CONFIRM",
        allowStubs: true,
        subflows: {
          [`${extractedChild.id}@1`]: extractedChild,
          [extractedChild.id]: extractedChild,
        },
      },
      testCatalog,
    );
    expect(splitRes.status).toBe(origRes.status);
    expect(splitRes.exitPort).toBe(origRes.exitPort);
    expect(splitRes.outcome).toEqual(origRes.outcome);
  });

  test("date offset presets build valid predicates, detect presets, and shift IST dates", () => {
    const countdown = buildDateOffsetPreset(
      "countdown_5_3",
      "db.qualifier.slotTime",
      "Asia/Kolkata",
    );
    expect(countdown).toEqual({
      op: "relativeOffset",
      fact: "db.qualifier.slotTime",
      min: -5,
      max: -3,
      unit: "calendarDays",
      mode: "window",
      timezone: "Asia/Kolkata",
    });
    expect(detectDateOffsetPreset(countdown)).toBe("countdown_5_3");

    const sameDay = buildDateOffsetPreset("same_day", "db.qualifier.slotTime");
    expect(sameDay.min).toBe(0);
    expect(sameDay.max).toBe(0);
    expect(sameDay.unit).toBe("calendarDays");
    expect(detectDateOffsetPreset(sameDay)).toBe("same_day");

    const afterSlot = buildDateOffsetPreset(
      "after_slot_3_5",
      "db.qualifier.slotTime",
    );
    expect(afterSlot.min).toBe(3);
    expect(afterSlot.max).toBe(5);
    expect(detectDateOffsetPreset(afterSlot)).toBe("after_slot_3_5");

    const elapsed7 = buildDateOffsetPreset(
      "elapsed_7_plus",
      "db.qualifier.slotTime",
    );
    expect(elapsed7.min).toBe(7);
    expect(elapsed7.max).toBeNull();
    expect(elapsed7.mode).toBe("elapsed");
    expect(detectDateOffsetPreset(elapsed7)).toBe("elapsed_7_plus");

    expect(
      detectDateOffsetPreset({
        op: "relativeOffset",
        fact: "db.qualifier.slotTime",
        min: 1,
        max: 2,
        unit: "hours",
      }),
    ).toBe("custom");

    // IST midnight boundary check for same-day vs countdown
    const doc = createFixtureDoc();
    const resMatch = evaluateFlow(
      doc,
      {
        snapshot: {
          db: {
            "db.qualifier.counsellingTier": "new-tier-0",
            "db.qualifier.slotTime": "2026-11-25 10:00:00",
          },
          req: { "req.hasPaidBookingFee": true },
        },
        clock: {
          nowIso: "2026-11-21T19:00:00.000Z", // 2026-11-22 00:30 IST -> -3 calendar days from Nov 25
          timezone: "Asia/Kolkata",
        },
        event: "CONFIRM",
        allowStubs: true,
      },
      testCatalog,
    );
    expect(resMatch.trace.visitedStates).toContain("tier_matrix");
    expect(resMatch.trace.visitedStates).not.toContain("compute_score");

    expect(shiftIsoByDays("2026-11-25T12:00:00.000Z", -4)).toBe(
      "2026-11-21T12:00:00.000Z",
    );
    const shiftedFallback = Date.parse(shiftIsoByDays("invalid-date", 4));
    const expectedAround = Date.now() + 4 * 86_400_000;
    expect(Math.abs(shiftedFallback - expectedAround)).toBeLessThan(60_000);
  });

  test("#pako: URL codec roundtrip and error guards", () => {
    const doc = createFixtureDoc();
    const url = encodeStudioHashUrl(
      "https://studio.example.test/flow#old",
      doc,
    );
    expect(url.startsWith("https://studio.example.test/flow#pako:")).toBe(true);

    const decoded = decodeStudioHashUrl(url);
    expect(decoded).toEqual(doc);

    expect(() => decodeStudioHashUrl("")).toThrow();
    expect(() => decodeStudioHashUrl("https://example.com#other")).toThrow();
    expect(() => decodeStudioHashUrl("#pako:!!!invalid!!!")).toThrow();
  });

  test("formatPredicateSummary, lookupRowCoverage, and layout helpers handle edge cases", async () => {
    const complexCond: ConditionNode = {
      op: "all",
      conditions: [
        {
          op: "anyGroup",
          conditions: [
            {
              op: "in",
              fact: "db.qualifier.counsellingTier",
              value: ["new-tier-0", NOT_SET_SENTINEL],
            },
            {
              op: "between",
              fact: "db.profile.score",
              min: 10,
              max: 50,
              minInclusive: false,
            },
          ],
        },
        { op: "not", condition: { op: "isNotSet", fact: "db.profile.score" } },
      ],
    };
    const summary = formatPredicateSummary(complexCond, testCatalog);
    expect(summary).toContain("ALL(");
    expect(summary).toContain("Not Set");
    expect(summary).toContain("(10..50]");
    expect(summary).toContain("NOT(not set)");

    const doc = createFixtureDoc();
    const fallbackLayout = computeFallbackLayeredLayout(doc);
    expect(Object.keys(fallbackLayout).sort()).toEqual(
      Object.keys(doc.logic.states).sort(),
    );

    const autoLayout = await computeElkAutoLayout(doc);
    expect(Object.keys(autoLayout).sort()).toEqual(
      Object.keys(doc.logic.states).sort(),
    );

    const bulk = runBulkSuite(doc, testCatalog, { strategy: "pairwise" });
    const cov = lookupRowCoverage(
      bulk.coverage,
      "tier_matrix",
      "row_tier0_paid",
    );
    expect(typeof cov.hits).toBe("number");
    expect(lookupRowCoverage(null, "tier_matrix", "row_tier0_paid")).toEqual({
      hits: 0,
      nearMisses: 0,
      isDead: false,
    });
    expect(
      lookupRowCoverage(
        {
          totalRuns: 3,
          stateHits: {},
          edgeHits: {},
          rowHits: { "table_b:r1": 2 },
          rowNearMisses: { "table_b:r1": 1 },
          exitPortHits: {},
          deadStates: [],
          deadRows: [],
        },
        "table_b",
        "r1",
      ),
    ).toEqual({ hits: 2, nearMisses: 1, isDead: false });
  });
});

describe("Track C React Studio SSR rendering", () => {
  test("renders <LogicStudio /> cleanly via renderToStaticMarkup (editable & readOnly)", () => {
    const doc = createFixtureDoc();

    const editableHtml = renderToStaticMarkup(
      React.createElement(LogicStudio, {
        value: doc,
        catalog: testCatalog,
        availableSubflows: [
          {
            id: "kyc_verify",
            name: "KYC Verify",
            version: 1,
            logicHash: "sha256:abc123",
          },
        ],
        onLoadRealSnapshot: async () => ({ db: {}, req: {} }),
        onVerifyApiParity: async (d) => ({
          ok: true,
          logicHash: d.contract.logicHash,
          checkedCount: 0,
          mismatches: [],
        }),
        onSave: async () => {},
        onPublish: async () => {},
      }),
    );

    expect(editableHtml).toContain("Admissions Routing");
    expect(editableHtml).toContain("Slot Window Gate");
    expect(editableHtml).toMatch(/aria-haspopup="menu"[^>]*>Export/);
    expect(editableHtml).toContain("Load Real Snapshot");
    expect(editableHtml).toContain("Verify API Parity");
    expect(editableHtml).toContain("Static Analysis");
    expect(editableHtml).toMatch(
      /aria-selected="true"[^>]*>(?:(?!<\/button>)[\s\S])*Overview<\/button>/,
    );
    expect(editableHtml).toContain("Graph</button>");

    const readOnlyHtml = renderToStaticMarkup(
      React.createElement(LogicStudio, {
        value: doc,
        catalog: testCatalog,
        readOnly: true,
      }),
    );
    expect(readOnlyHtml).toContain("Read-Only");
    expect(readOnlyHtml).toContain("Admissions Routing");
    expect(readOnlyHtml).not.toContain("Drag nodes to reposition");
  });

  test("renders <ConditionBuilder /> and <PredicateEditor /> across date & sentinel variants", () => {
    const node: ConditionNode = {
      op: "all",
      conditions: [
        {
          op: "in",
          fact: "db.qualifier.counsellingTier",
          value: ["new-tier-0", NOT_SET_SENTINEL],
          missingPolicy: "includeMissing",
        },
        buildDateOffsetPreset(
          "elapsed_7_plus",
          "db.qualifier.slotTime",
          "Asia/Kolkata",
        ),
        {
          op: "not",
          condition: {
            op: "dateBetween",
            fact: "db.qualifier.slotTime",
            minDate: "2026-11-01",
            maxDate: "2026-11-30",
            timezone: "Asia/Kolkata",
          },
        },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(ConditionBuilder, {
        value: node,
        catalog: testCatalog,
        onChange: () => {},
      }),
    );
    expect(html).toContain("ALL (AND)");
    expect(html).toContain(NOT_SET_SENTINEL);
    expect(html).toContain("Date Presets:");
    expect(html).toContain("NOT (Negate)");

    const predHtml = renderToStaticMarkup(
      React.createElement(PredicateEditor, {
        value: {
          op: "relativeOffset",
          fact: "db.qualifier.slotTime",
          min: -5,
          max: -3,
          unit: "calendarDays",
          mode: "window",
          timezone: "Asia/Kolkata",
        },
        fixedFact: "db.qualifier.slotTime",
        catalog: testCatalog,
        onChange: () => {},
      }),
    );
    expect(predHtml).toContain("Countdown (-5..-3d)");
    expect(predHtml).toContain("calendarDays");
  });

  test("shows explicit authoring controls and scoped diagnostics for branch rules", () => {
    const doc = updateBranchRule(
      createFixtureDoc(),
      "slot_gate",
      "r_countdown",
      {
        meta: {
          source:
            "https://github.com/example/service/blob/abcdef/deadline.ts#L18",
        },
      },
    );
    const html = renderToStaticMarkup(
      React.createElement(RuleMatrixEditor, {
        doc,
        stateId: "slot_gate",
        catalog: testCatalog,
        diagnostics: [
          {
            severity: "error",
            code: "UNKNOWN_FACT",
            stateId: "slot_gate",
            ruleId: "r_countdown",
            message: "Choose an existing fact",
          },
          {
            severity: "error",
            code: "UNKNOWN_FACT",
            stateId: "another_step",
            ruleId: "r_countdown",
            message: "Error from another step",
          },
        ],
        onChangeDocument: () => {},
      }),
    );
    expect(html).toContain('aria-label="Rule priority and outcomes"');
    expect(html).toContain('aria-label="Edit rule Countdown -5..-3d"');
    expect(html).toContain('aria-label="Move Countdown -5..-3d earlier"');
    expect(html).toContain('aria-label="Move Countdown -5..-3d later"');
    expect(html).toContain(
      'href="https://github.com/example/service/blob/abcdef/deadline.ts#L18"',
    );
    expect(html).toContain("Choose an existing fact");
    expect(html).not.toContain("Error from another step");
    const preview = renderToStaticMarkup(
      React.createElement(RuleMatrixEditor, {
        doc,
        stateId: "slot_gate",
        catalog: testCatalog,
        readOnly: true,
        onChangeDocument: () => {},
      }),
    );
    expect(preview).toContain("Countdown -5..-3d");
    expect(preview).not.toContain('aria-label="Edit rule Countdown -5..-3d"');
  });

  test("marks statically shadowed and unreachable rules and attributes validation errors", () => {
    const feeUnpaid = {
      op: "eq",
      fact: "req.hasPaidBookingFee",
      value: false,
    } as const;
    let doc = updateBranchRule(createFixtureDoc(), "slot_gate", "r_countdown", {
      when: feeUnpaid,
    });
    doc = addBranchRule(doc, "slot_gate", {
      id: "shadowed",
      when: feeUnpaid,
    });
    doc = addBranchRule(doc, "slot_gate", {
      id: "unreachable",
      when: {
        op: "all",
        conditions: [feeUnpaid, { ...feeUnpaid, value: true }],
      },
    });
    doc = addBranchRule(doc, "slot_gate", {
      id: "invalid_regex",
      enabled: false,
      when: {
        op: "regex",
        fact: "db.qualifier.counsellingTier",
        value: "(",
      },
    });
    const diagnostics = analyzeLogicDocument(doc, testCatalog);
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "BRANCH_SHADOWED_RULE",
          ruleId: "shadowed",
        }),
        expect.objectContaining({
          code: "BRANCH_UNREACHABLE_RULE",
          ruleId: "unreachable",
        }),
        expect.objectContaining({
          code: "INVALID_REGEX",
          ruleId: "invalid_regex",
          severity: "error",
        }),
      ]),
    );
    const html = renderToStaticMarkup(
      React.createElement(RuleMatrixEditor, {
        doc,
        stateId: "slot_gate",
        focusedRuleId: "invalid_regex",
        catalog: testCatalog,
        diagnostics,
        onChangeDocument: () => {},
      }),
    );
    expect(html).toContain("Shadowed by earlier rules");
    expect(html).toContain("Cannot match");
    expect(html).toContain("1 error");
    expect(html).toContain("Regular expression is invalid");
  });

  test("shows inline fixed-day editing and distinct scenario trace statuses", () => {
    let doc = updateBranchRule(createFixtureDoc(), "slot_gate", "r_countdown", {
      outputExpressions: {
        deadline: {
          kind: "dateAdd",
          fact: "db.qualifier.slotTime",
          direction: -1,
          days: { kind: "const", value: 3 },
          endOfDay: true,
        },
      },
    });
    doc = addBranchRule(doc, "slot_gate", { id: "winner", label: "Winner" });
    doc = addBranchRule(doc, "slot_gate", { id: "unreached" });
    const evaluationResult = evaluateFlow(
      doc,
      {
        snapshot: { db: {}, req: { "req.hasPaidBookingFee": false } },
        clock: { nowIso: "2026-12-03T00:00:00.000Z", timezone: "Asia/Kolkata" },
      },
      testCatalog,
    );
    const html = renderToStaticMarkup(
      React.createElement(RuleMatrixEditor, {
        doc,
        stateId: "slot_gate",
        catalog: testCatalog,
        evaluationResult,
        onChangeDocument: () => {},
      }),
    );
    expect(html).toContain(
      'aria-label="Deadline day adjustment for Countdown -5..-3d"',
    );
    expect(html).toContain('value="-3"');
    expect(html).toContain("Applied to this scenario");
    expect(html).toContain("Checked and skipped");
    expect(html).toContain("Not reached");
    expect(html).not.toContain("Shadowed by earlier rules");
    expect(html).not.toContain("Cannot match");
    expect(html).toContain("Edit rule");
  });

  test("renders <RuleMatrixEditor /> across all 6 state node kinds", () => {
    const doc = createFixtureDoc();
    const bulk: BulkRunResult = runBulkSuite(doc, testCatalog, {
      strategy: "pairwise",
    });
    const gapDiag: StaticDiagnostic = {
      severity: "warn",
      code: "UNCOVERED_DOMAIN_GAP",
      stateId: "tier_matrix",
      message: "Missing Tier 3 coverage",
      gapSuggestion: {
        "db.qualifier.counsellingTier": {
          op: "in",
          fact: "db.qualifier.counsellingTier",
          value: ["new-tier-3"],
        },
      },
    };

    for (const stateId of Object.keys(doc.logic.states)) {
      const simpleHtml = renderToStaticMarkup(
        React.createElement(RuleMatrixEditor, {
          doc,
          stateId,
          catalog: testCatalog,
          diagnostics: [gapDiag],
          coverage: bulk.coverage,
          availableSubflows: [
            {
              id: "kyc_verify",
              name: "KYC Verify",
              version: 1,
              logicHash: "sha256:abc",
            },
          ],
          onOpenSubflow: () => {},
          onChangeDocument: () => {},
        }),
      );
      expect(simpleHtml.length).toBeGreaterThan(100);
      expect(simpleHtml).not.toContain("Pin Drift");
      expect(simpleHtml).not.toContain("sha256:");
      if (stateId === "child_subflow") {
        expect(simpleHtml).toContain("Open step rules");
        expect(simpleHtml).not.toContain("Open Subflow");
      }

      const advancedHtml = renderToStaticMarkup(
        React.createElement(RuleMatrixEditor, {
          doc,
          stateId,
          catalog: testCatalog,
          diagnostics: [gapDiag],
          coverage: bulk.coverage,
          advancedMode: true,
          availableSubflows: [
            {
              id: "kyc_verify",
              name: "KYC Verify",
              version: 1,
              logicHash: "sha256:abc",
            },
          ],
          onOpenSubflow: () => {},
          onChangeDocument: () => {},
        }),
      );
      expect(advancedHtml.length).toBeGreaterThan(100);
      if (stateId === "tier_matrix") {
        expect(advancedHtml).toContain("Fill Gap Row");
        expect(advancedHtml).toContain("row_tier0_paid");
      }
      if (stateId === "child_subflow") {
        expect(advancedHtml).toContain("Open step rules");
        expect(advancedHtml).toContain("Stub Enabled");
      }
    }
  });

  test("renders <FlowCanvas />, <DiagnosticsSidebar />, <PlaygroundDrawer />, and <StudioHeader /> cleanly", () => {
    const doc = createFixtureDoc();
    const diags = analyzeLogicDocument(doc, testCatalog);
    const bulk = runBulkSuite(doc, testCatalog, { strategy: "dateBoundaries" });
    const evalRes = evaluateFlow(
      doc,
      {
        snapshot: {
          db: {
            "db.qualifier.counsellingTier": "new-tier-0",
            "db.qualifier.slotTime": "2026-11-29 10:00:00",
          },
          req: { "req.hasPaidBookingFee": true },
        },
        clock: {
          nowIso: "2026-11-25T06:00:00.000Z",
          timezone: "Asia/Kolkata",
        },
        event: "CONFIRM",
        allowStubs: true,
      },
      testCatalog,
    );

    const canvasHtml = renderToStaticMarkup(
      React.createElement(FlowCanvas, {
        doc,
        selectedStateId: "tier_matrix",
        selectedStateIds: ["tier_matrix", "confirm_step"],
        onSelectState: () => {},
        onChangeDocument: () => {},
        diagnostics: diags,
        coverage: bulk.coverage,
        evaluationResult: evalRes,
      }),
    );
    expect(canvasHtml).toContain("Extract Subflow (2)");
    expect(canvasHtml).toContain("Slot Window Gate");
    expect(canvasHtml.match(/Auto-Layout/g)).toHaveLength(1);

    const sidebarHtml = renderToStaticMarkup(
      React.createElement(DiagnosticsSidebar, {
        doc,
        catalog: testCatalog,
        diagnostics: diags,
        onSelectState: () => {},
        onApplyGapSuggestion: () => {},
      }),
    );
    expect(sidebarHtml).toContain("Static Analysis");
    expect(sidebarHtml).toContain("Findings");
    expect(sidebarHtml).toContain("Apply Gap Rule");

    const playgroundHtml = renderToStaticMarkup(
      React.createElement(PlaygroundDrawer, {
        doc,
        catalog: testCatalog,
        snapshot: { db: {}, req: {} },
        onChangeSnapshot: () => {},
        evaluationResult: evalRes,
        onEvaluationResult: () => {},
        bulkResult: bulk,
        onBulkResult: () => {},
        onLoadRealSnapshot: async () => ({ db: {}, req: {} }),
        onVerifyApiParity: async (d) => ({
          ok: true,
          logicHash: d.contract.logicHash,
          checkedCount: 1,
          mismatches: [],
        }),
      }),
    );
    expect(playgroundHtml).toContain("Time-Travel &amp; Trace");
    expect(playgroundHtml).toContain("Step-by-Step Execution Trace");
    expect(playgroundHtml).toContain("row_tier0_paid");

    const headerHtml = renderToStaticMarkup(
      React.createElement(StudioHeader, {
        doc,
        catalog: testCatalog,
        canUndo: true,
        canRedo: false,
        onUndo: () => {},
        onRedo: () => {},
        onChangeDocument: () => {},
        onAutoLayout: async () => {},
        onExportQaPack: () => {},
        onSave: async () => {},
        onPublish: async () => {},
      }),
    );
    expect(headerHtml).toContain("Admissions Routing");
    expect(headerHtml).toMatch(/aria-haspopup="menu"[^>]*>Export/);
  });

  test("uncontrolled <LogicStudio /> and async controlled value sync never revert edits or undo/redo", () => {
    const initial = createFixtureDoc();
    let history = createStudioHistory(initial);
    const edit1 = updateDocumentMeta(history.present, {
      name: "Local Uncontrolled Edit 1",
    });
    history = pushStudioHistory(history, edit1);
    const edit2 = addState(history.present, {
      id: "added_node",
      kind: "branch",
    });
    history = pushStudioHistory(history, edit2);

    // 1. Uncontrolled re-render with identical or cloned initial `value` must NOT revert edits
    const sameRefSync = reconcileControlledValueSync({
      incomingValue: initial,
      prevValue: initial,
      currentHistory: history,
      lastEmittedDoc: null,
      pendingEmittedCanonicals: [],
    });
    expect(sameRefSync.nextHistory).toBeNull();

    const clonedInitialSync = reconcileControlledValueSync({
      incomingValue: createFixtureDoc(),
      prevValue: initial,
      currentHistory: history,
      lastEmittedDoc: null,
      pendingEmittedCanonicals: [],
    });
    expect(clonedInitialSync.nextHistory).toBeNull();

    // Undo and redo remain intact and are NOT reverted by initial prop re-render
    const undone = undoStudioHistory(history);
    expect(undone.present.name).toBe("Local Uncontrolled Edit 1");
    expect(undone.present.logic.states.added_node).toBeUndefined();
    const afterUndoSync = reconcileControlledValueSync({
      incomingValue: createFixtureDoc(),
      prevValue: initial,
      currentHistory: undone,
      lastEmittedDoc: null,
      pendingEmittedCanonicals: [],
    });
    expect(afterUndoSync.nextHistory).toBeNull();

    const redone = redoStudioHistory(undone);
    expect(redone.present.logic.states.added_node).toBeDefined();

    // 2. Async controlled host delivering delayed `edit1` echo does NOT revert `edit2`
    const asyncEchoSync = reconcileControlledValueSync({
      incomingValue: edit1,
      prevValue: initial,
      currentHistory: history,
      lastEmittedDoc: edit2,
      pendingEmittedCanonicals: [
        canonicalizeJson(edit1),
        canonicalizeJson(edit2),
      ],
    });
    expect(asyncEchoSync.nextHistory).toBeNull();
    expect(asyncEchoSync.consumedPendingIndex).toBe(0);

    // 3. External prop change with a different flow `id` resets history cleanly via createStudioHistory
    const otherFlow = createLogicDocument({
      id: "other_flow",
      name: "Other Flow",
      factCatalogVersion: testCatalog.version,
      logic: {
        initialState: "end",
        variables: { db: [], req: [] },
        states: { end: { kind: "terminal", exitPort: "DONE" } },
      },
    });
    const switchedSync = reconcileControlledValueSync({
      incomingValue: otherFlow,
      prevValue: initial,
      currentHistory: history,
      lastEmittedDoc: null,
      pendingEmittedCanonicals: [],
    });
    expect(switchedSync.didSwitchFlowId).toBe(true);
    expect(switchedSync.nextHistory).not.toBeNull();
    expect(switchedSync.nextHistory?.present.id).toBe("other_flow");
    expect(switchedSync.nextHistory?.past.length).toBe(0);
    expect(switchedSync.nextHistory?.future.length).toBe(0);

    // Uncontrolled SSR render works cleanly without onChange
    const uncontrolledHtml = renderToStaticMarkup(
      React.createElement(LogicStudio, {
        value: initial,
        catalog: testCatalog,
      }),
    );
    expect(uncontrolledHtml).toContain("Admissions Routing");

    // Empty controlled selection (`selectedStateIds=[]`) is respected on FlowCanvas
    const emptySelCanvasHtml = renderToStaticMarkup(
      React.createElement(FlowCanvas, {
        doc: initial,
        selectedStateId: "slot_gate",
        selectedStateIds: [],
        onSelectState: () => {},
        onChangeDocument: () => {},
      }),
    );
    expect(emptySelCanvasHtml).toContain("Extract Subflow (0)");
  });

  test("extractSubflowSelection rejects disconnected selections and accepts connected subgraphs", () => {
    const doc = createFixtureDoc();

    // Disconnected selection: slot_gate does not directly reach confirm_step within {slot_gate, confirm_step}
    expect(() =>
      extractSubflowSelection(doc, {
        stateIds: ["slot_gate", "confirm_step"],
        subflowId: "bad_subflow",
        subflowName: "Bad Subflow",
      }),
    ).toThrow(/disconnected|not reachable/i);

    // Disconnected selection with branch/terminal pair having no direct edge inside selection
    expect(() =>
      extractSubflowSelection(doc, {
        stateIds: ["compute_score", "done_approved"],
        subflowId: "bad_subflow_2",
        subflowName: "Bad Subflow 2",
      }),
    ).toThrow(/disconnected|not reachable/i);

    // Empty selection throws
    expect(() =>
      extractSubflowSelection(doc, {
        stateIds: [],
        subflowId: "empty_sf",
        subflowName: "Empty",
      }),
    ).toThrow();

    // Connected selection succeeds cleanly (tier_matrix -> confirm_step -> child_subflow)
    const valid = extractSubflowSelection(doc, {
      stateIds: ["tier_matrix", "confirm_step", "child_subflow"],
      subflowId: "connected_sf",
      subflowName: "Connected SF",
    });
    expect(valid.extractedChild.id).toBe("connected_sf");
    expect(valid.updatedParent.logic.states.subflow_connected_sf?.kind).toBe(
      "subflow",
    );
  });

  test("applyGapSuggestion handles empty rows fallback target, relativeOffset, NOT_SET_SENTINEL, and column ordering", () => {
    const emptyDtDoc = createLogicDocument({
      id: "empty_dt_gap",
      name: "Empty DT Gap",
      factCatalogVersion: testCatalog.version,
      logic: {
        initialState: "dt",
        variables: {
          db: ["db.qualifier.slotTime", "db.qualifier.counsellingTier"],
          req: [],
        },
        states: {
          dt: {
            kind: "decisionTable",
            hitPolicy: "FIRST",
            inputs: ["db.qualifier.slotTime", "db.qualifier.counsellingTier"],
            rows: [],
          },
          done_term: {
            kind: "terminal",
            exitPort: "DONE",
          },
        },
      },
    });

    const diagOutOfOrder: StaticDiagnostic = {
      severity: "warn",
      code: "UNCOVERED_DOMAIN_GAP",
      stateId: "dt",
      message: "Uncovered gap across tier and slotTime",
      gapSuggestion: {
        "db.qualifier.counsellingTier": {
          op: "in",
          fact: "db.qualifier.counsellingTier",
          value: ["new-tier-3", NOT_SET_SENTINEL],
          missingPolicy: "includeMissing",
        },
        "db.qualifier.slotTime": {
          op: "relativeOffset",
          fact: "db.qualifier.slotTime",
          min: -5,
          max: -3,
          unit: "calendarDays",
          mode: "window",
          timezone: "Asia/Kolkata",
        },
      },
    };

    const filled = applyGapSuggestion(emptyDtDoc, diagOutOfOrder);
    const dt = filled.logic.states.dt;
    expect(dt?.kind).toBe("decisionTable");
    if (dt?.kind === "decisionTable") {
      expect(dt.rows.length).toBe(1);
      const inserted = dt.rows[0];
      expect(inserted?.target).toBe("done_term");
      expect(Object.keys(inserted?.cells ?? {})).toEqual([
        "db.qualifier.slotTime",
        "db.qualifier.counsellingTier",
      ]);
      expect(inserted?.cells["db.qualifier.slotTime"]).toEqual({
        op: "relativeOffset",
        fact: "db.qualifier.slotTime",
        min: -5,
        max: -3,
        unit: "calendarDays",
        mode: "window",
        timezone: "Asia/Kolkata",
      });
      expect(inserted?.cells["db.qualifier.counsellingTier"]).toEqual({
        op: "in",
        fact: "db.qualifier.counsellingTier",
        value: ["new-tier-3", NOT_SET_SENTINEL],
        missingPolicy: "includeMissing",
      });
    }

    // Output-only decision table (existing rows all lack target, no defaultTarget) keeps target undefined
    const outputOnlyDoc = createLogicDocument({
      id: "output_only_dt",
      name: "Output Only DT",
      factCatalogVersion: testCatalog.version,
      logic: {
        initialState: "dt",
        variables: { db: ["db.qualifier.counsellingTier"], req: [] },
        states: {
          dt: {
            kind: "decisionTable",
            hitPolicy: "FIRST",
            inputs: ["db.qualifier.counsellingTier"],
            rows: [
              {
                id: "r0",
                cells: {
                  "db.qualifier.counsellingTier": {
                    op: "in",
                    fact: "db.qualifier.counsellingTier",
                    value: ["new-tier-0"],
                  },
                },
                output: { tierGroup: "A" },
              },
            ],
          },
          done_term: { kind: "terminal", exitPort: "DONE" },
        },
      },
    });
    const outputOnlyFilled = applyGapSuggestion(outputOnlyDoc, {
      severity: "warn",
      code: "UNCOVERED_DOMAIN_GAP",
      stateId: "dt",
      message: "Gap",
      gapSuggestion: {
        "db.qualifier.counsellingTier": {
          op: "notIn",
          fact: "db.qualifier.counsellingTier",
          value: ["new-tier-0"],
        },
      },
    });
    const outputDt = outputOnlyFilled.logic.states.dt;
    if (outputDt?.kind === "decisionTable") {
      expect(outputDt.rows[1]?.target).toBeUndefined();
    }
  });

  test("guards against prototype pollution and unsafe encodeStudioHashUrl protocols", () => {
    expect(isForbiddenObjectKey("__proto__")).toBe(true);
    expect(isForbiddenObjectKey("constructor")).toBe(true);
    expect(isForbiddenObjectKey("prototype")).toBe(true);
    expect(isForbiddenObjectKey("safeKey")).toBe(false);

    const polluted = JSON.parse(
      '{"__proto__":{"polluted":"yes"},"constructor":"bad","prototype":"bad","ok":{"nested":1,"constructor":"bad"}}',
    ) as Record<string, unknown>;
    const cleaned = stripForbiddenKeys(polluted);
    expect(Object.hasOwn(cleaned, "__proto__")).toBe(false);
    expect(Object.hasOwn(cleaned, "constructor")).toBe(false);
    expect(Object.hasOwn(cleaned, "prototype")).toBe(false);
    expect(cleaned.ok).toEqual({ nested: 1 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const doc = createFixtureDoc();

    // State & decision table helpers reject forbidden prototype keys
    for (const forbidden of ["__proto__", "constructor", "prototype"]) {
      expect(() => addState(doc, { id: forbidden, kind: "branch" })).toThrow();
      expect(() => renameState(doc, "slot_gate", forbidden)).toThrow();
      expect(() =>
        addDecisionTableColumn(doc, "tier_matrix", forbidden),
      ).toThrow();
      expect(() =>
        updateDecisionTableCell(
          doc,
          "tier_matrix",
          "row_tier0_paid",
          forbidden,
          { op: "any" },
        ),
      ).toThrow();
      expect(() =>
        addDecisionTableRow(doc, "tier_matrix", { id: forbidden }),
      ).toThrow();
      expect(() =>
        addDecisionTableRow(doc, "tier_matrix", {
          id: "safe_row",
          cells: { [forbidden]: { op: "any" } },
        }),
      ).toThrow();
    }

    // encodeStudioHashUrl rejects dangerous URI schemes
    expect(() => encodeStudioHashUrl("javascript:alert(1)", doc)).toThrow();
    expect(() => encodeStudioHashUrl("  JaVaScRiPt:alert(1)", doc)).toThrow();
    expect(() => encodeStudioHashUrl("java\nscript:alert(1)", doc)).toThrow();
    expect(() =>
      encodeStudioHashUrl("data:text/html,<script>alert(1)</script>", doc),
    ).toThrow();
    expect(() => encodeStudioHashUrl("vbscript:msgbox(1)", doc)).toThrow();

    // decodeStudioHashUrl strips forbidden keys embedded inside compressed JSON
    const docJson = JSON.stringify(doc).replace(
      '"decision":"approved"',
      '"decision":"approved","constructor":{"polluted":true},"__proto__":{"x":1}',
    );
    const compressed = pako.deflate(docJson);
    const b64 = Buffer.from(compressed)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const decoded = decodeStudioHashUrl(`#pako:${b64}`);
    const terminal = decoded.logic.states.done_approved;
    expect(terminal?.kind).toBe("terminal");
    if (terminal?.kind === "terminal") {
      expect(Object.hasOwn(terminal.output ?? {}, "constructor")).toBe(false);
      expect(Object.hasOwn(terminal.output ?? {}, "__proto__")).toBe(false);
      expect(terminal.output?.decision).toBe("approved");
    }
  });

  test("scalar coercion, null select mapping, and Tailwind v3 compatibility SSR checks", () => {
    // String valueType preserves literal "null", "true", "false"
    expect(coerceScalarInput("null", "string")).toBe("null");
    expect(coerceScalarInput("true", "string")).toBe("true");
    expect(coerceScalarInput("false", "string")).toBe("false");
    expect(coerceScalarInput(NOT_SET_SENTINEL, "string")).toBe(
      NOT_SET_SENTINEL,
    );

    // Enum preserves literals too
    expect(coerceScalarInput("null", "enum")).toBe("null");
    expect(coerceScalarInput("true", "enum")).toBe("true");

    // Boolean & number coerce appropriately
    expect(coerceScalarInput("true", "boolean")).toBe(true);
    expect(coerceScalarInput("false", "boolean")).toBe(false);
    expect(coerceScalarInput("null", "boolean")).toBeNull();
    expect(coerceScalarInput("-5", "number")).toBe(-5);
    expect(coerceScalarInput("-3", "number")).toBe(-3);
    expect(coerceScalarInput("null", "number")).toBeNull();

    // PredicateEditor maps null cleanly to __null__ on enum and boolean selects
    const enumNullHtml = renderToStaticMarkup(
      React.createElement(PredicateEditor, {
        value: {
          op: "eq",
          fact: "db.qualifier.counsellingTier",
          value: null,
        },
        fixedFact: "db.qualifier.counsellingTier",
        catalog: testCatalog,
        onChange: () => {},
      }),
    );
    expect(enumNullHtml).toContain('data-value="__null__"');
    expect(enumNullHtml).toContain(">null</span>");

    const boolNullHtml = renderToStaticMarkup(
      React.createElement(PredicateEditor, {
        value: {
          op: "eq",
          fact: "req.hasPaidBookingFee",
          value: null,
        },
        fixedFact: "req.hasPaidBookingFee",
        catalog: testCatalog,
        onChange: () => {},
      }),
    );
    expect(boolNullHtml).toContain('data-value="__null__"');
    expect(boolNullHtml).toContain(">null</span>");

    // relativeOffset negative min/max render as string draft inputs (-5, -3)
    const negOffsetHtml = renderToStaticMarkup(
      React.createElement(PredicateEditor, {
        value: {
          op: "relativeOffset",
          fact: "db.qualifier.slotTime",
          min: -5,
          max: -3,
          unit: "calendarDays",
          mode: "window",
          timezone: "Asia/Kolkata",
        },
        fixedFact: "db.qualifier.slotTime",
        catalog: testCatalog,
        onChange: () => {},
      }),
    );
    expect(negOffsetHtml).toContain('value="-5"');
    expect(negOffsetHtml).toContain('value="-3"');
    expect(negOffsetHtml).toContain('inputMode="decimal"');

    // Saved null values stay in the snapshot while advanced fact editors are collapsed.
    const doc = createFixtureDoc();
    const playgroundNullHtml = renderToStaticMarkup(
      React.createElement(PlaygroundDrawer, {
        doc,
        catalog: testCatalog,
        snapshot: {
          db: { "db.qualifier.counsellingTier": null },
          req: { "req.hasPaidBookingFee": null },
        },
        onChangeSnapshot: () => {},
        evaluationResult: null,
        onEvaluationResult: () => {},
        bulkResult: null,
        onBulkResult: () => {},
      }),
    );
    expect(playgroundNullHtml).toContain("Test scenario");
    expect(playgroundNullHtml).toMatch(
      /aria-expanded="false"[^>]*>Edit all input facts/,
    );
    expect(playgroundNullHtml).not.toContain("DB Facts Snapshot");

    // RuleMatrixEditor uses Tailwind v3-compatible opacity-50 (no opacity-55) and renders DerivedExpr JSON
    const disabledRowDoc = updateDecisionTableRow(
      doc,
      "tier_matrix",
      "row_tier0_paid",
      { enabled: false },
    );
    const dtHtml = renderToStaticMarkup(
      React.createElement(RuleMatrixEditor, {
        doc: disabledRowDoc,
        stateId: "tier_matrix",
        catalog: testCatalog,
        onChangeDocument: () => {},
      }),
    );
    expect(dtHtml).not.toContain("opacity-55");
    expect(dtHtml).toContain("opacity-50");

    const computeWithSum = updateState(doc, "compute_score", {
      kind: "compute",
      label: "Derived Sum",
      assignments: [
        {
          id: "a_sum",
          key: "derived.total",
          expr: {
            kind: "sum",
            inputs: [{ kind: "fact", fact: "db.profile.score" }],
          },
        },
      ],
      next: "tier_matrix",
    });
    const computeSimpleHtml = renderToStaticMarkup(
      React.createElement(RuleMatrixEditor, {
        doc: computeWithSum,
        stateId: "compute_score",
        catalog: testCatalog,
        onChangeDocument: () => {},
      }),
    );
    expect(computeSimpleHtml).toContain("Formula:");
    expect(computeSimpleHtml).not.toContain("Assignment a_sum JSON");

    const computeHtml = renderToStaticMarkup(
      React.createElement(RuleMatrixEditor, {
        doc: computeWithSum,
        stateId: "compute_score",
        catalog: testCatalog,
        advancedMode: true,
        onChangeDocument: () => {},
      }),
    );
    expect(computeHtml).toContain("Assignment a_sum JSON");
    expect(computeHtml).toContain("&quot;kind&quot;: &quot;sum&quot;");
    expect(buttonVariants()).toContain("[&_svg]:h-4 [&_svg]:w-4");
    expect(buttonVariants()).not.toContain("size-4");
  });

  test("Simple Mode, Today clock, simulated date labels, legacy separation, and invalid-input result hiding", () => {
    const todayClock = {
      nowIso: new Date().toISOString(),
      timezone: "Asia/Kolkata",
    };
    const simulatedClock = {
      nowIso: "2026-11-25T12:00:00.000Z",
      timezone: "Asia/Kolkata",
    };

    const dateCatalog = defineFactCatalog({
      version: "date-ux@1",
      defaultTimezone: "Asia/Kolkata",
      sources: {},
      facts: {
        "req.anchorDate": {
          namespace: "req",
          label: "Anchor slot date",
          valueType: "date",
          nullable: true,
          example: "2026-12-01",
        },
        "req.legacyTargetDate": {
          namespace: "req",
          label: "Legacy target date",
          valueType: "date",
          nullable: true,
          audience: "legacy",
          legacyNote: "Old system value, not shown to end users",
          example: "2026-12-12",
        },
      },
    });

    const childDoc = createLogicDocument({
      id: "child_schedule",
      name: "Primary target date",
      factCatalogVersion: dateCatalog.version,
      timezone: "Asia/Kolkata",
      interface: {
        inputs: ["req.anchorDate"],
        exitPorts: {
          resolved: { outputKeys: ["primaryTargetDate"] },
        },
      },
      logic: {
        initialState: "decide_primary",
        variables: { db: [], req: ["req.anchorDate"] },
        states: {
          decide_primary: {
            kind: "branch",
            label: "Primary target rules",
            rules: [
              {
                id: "primary_plus_7",
                label: "Slot date plus 7 days",
                enabled: true,
                when: { op: "isSet", fact: "req.anchorDate" },
                target: "done",
                outputExpressions: {
                  primaryTargetDate: {
                    kind: "dateAdd",
                    fact: "req.anchorDate",
                    days: { kind: "const", value: 7 },
                    endOfDay: true,
                  },
                },
              },
            ],
            defaultTarget: "done",
          },
          done: { kind: "terminal", exitPort: "resolved" },
        },
      },
      ui: { positions: {}, viewport: { x: 0, y: 0, zoom: 1 } },
    });

    const masterDocWithPinDrift = createLogicDocument({
      id: "master_schedule_drift",
      name: "All schedule targets",
      factCatalogVersion: dateCatalog.version,
      timezone: "Asia/Kolkata",
      interface: {
        inputs: ["req.anchorDate", "req.legacyTargetDate"],
        exitPorts: {
          resolved: {
            outputKeys: ["primaryTargetDate", "req.legacyTargetDate"],
          },
        },
      },
      logic: {
        initialState: "step_primary",
        variables: { db: [], req: ["req.anchorDate", "req.legacyTargetDate"] },
        states: {
          step_primary: {
            kind: "subflow",
            label: "Primary target date",
            flowRef: {
              flowId: "child_schedule",
              version: "1",
              pinnedLogicHash: "sha256:stale_hash_mismatch",
            },
            outputRoutes: { resolved: "done" },
            defaultTarget: "done",
          },
          done: {
            kind: "terminal",
            exitPort: "resolved",
            outputExpressions: {
              "req.legacyTargetDate": {
                kind: "dateAdd",
                fact: "req.legacyTargetDate",
                days: { kind: "const", value: 0 },
                endOfDay: true,
              },
            },
          },
        },
      },
      ui: { positions: {}, viewport: { x: 0, y: 0, zoom: 1 } },
    });

    const masterDoc = createLogicDocument({
      id: "master_schedule",
      name: "All schedule targets",
      factCatalogVersion: dateCatalog.version,
      timezone: "Asia/Kolkata",
      interface: {
        inputs: ["req.anchorDate", "req.legacyTargetDate"],
        exitPorts: {
          resolved: {
            outputKeys: ["primaryTargetDate", "req.legacyTargetDate"],
          },
        },
      },
      logic: {
        initialState: "step_primary",
        variables: { db: [], req: ["req.anchorDate", "req.legacyTargetDate"] },
        states: {
          step_primary: {
            kind: "subflow",
            label: "Primary target date",
            flowRef: {
              flowId: "child_schedule",
              version: "1",
              pinnedLogicHash: childDoc.contract.logicHash,
            },
            outputRoutes: { resolved: "done" },
            defaultTarget: "done",
          },
          done: {
            kind: "terminal",
            exitPort: "resolved",
            outputExpressions: {
              "req.legacyTargetDate": {
                kind: "dateAdd",
                fact: "req.legacyTargetDate",
                days: { kind: "const", value: 0 },
                endOfDay: true,
              },
            },
          },
        },
      },
      ui: { positions: {}, viewport: { x: 0, y: 0, zoom: 1 } },
    });

    const subflows = { child_schedule: childDoc };
    const snapshot = {
      db: {},
      req: {
        "req.anchorDate": "2026-12-01",
        "req.legacyTargetDate": "2026-12-12",
      },
    };
    const simEval = evaluateFlow(
      masterDoc,
      { snapshot, clock: simulatedClock, subflows },
      dateCatalog,
    );
    expect(simEval.status).toBe("completed");

    // 1. Simple Mode Studio hides Pin Drift, sha256, Subflow, DB Facts, Request Facts, Branch Shadowing (even on pin drift!)
    const studioSimpleHtml = renderToStaticMarkup(
      React.createElement(LogicStudio, {
        value: masterDocWithPinDrift,
        catalog: dateCatalog,
        subflows,
        onChange: () => {},
      }),
    );
    expect(studioSimpleHtml).not.toContain("Pin Drift");
    expect(studioSimpleHtml).not.toContain("sha256");
    expect(studioSimpleHtml).not.toContain("DB Facts");
    expect(studioSimpleHtml).not.toContain("Request Facts");
    expect(studioSimpleHtml).not.toContain("Branch Shadowing");
    expect(studioSimpleHtml).not.toContain("2026-11-25");

    // 2. Playground with simulated clock labels countdown explicitly and hides 12 Dec from primary view
    const simPgHtml = renderToStaticMarkup(
      React.createElement(PlaygroundDrawer, {
        doc: masterDoc,
        catalog: dateCatalog,
        subflows,
        snapshot,
        clock: simulatedClock,
        evaluationResult: simEval,
        bulkResult: null,
        onChangeSnapshot: () => {},
        onEvaluationResult: () => {},
        onBulkResult: () => {},
      }),
    );
    expect(simPgHtml).toContain("from simulated 25 Nov");
    expect(simPgHtml).toContain("Technical details");
    expect(simPgHtml).not.toContain("12 Dec");

    // 3. Invalid input hides stale target date results completely
    const invalidPgHtml = renderToStaticMarkup(
      React.createElement(PlaygroundDrawer, {
        doc: masterDoc,
        catalog: dateCatalog,
        subflows,
        snapshot: {
          db: {},
          req: {
            "req.anchorDate": "not-a-date",
            "req.legacyTargetDate": "2026-12-12",
          },
        },
        clock: todayClock,
        evaluationResult: simEval,
        bulkResult: null,
        onChangeSnapshot: () => {},
        onEvaluationResult: () => {},
        onBulkResult: () => {},
      }),
    );
    expect(invalidPgHtml).toContain("Results hidden while");
    expect(invalidPgHtml).not.toContain("08 Dec");

    // 4. DateTimeline hides dots when invalid and renders swimlane when valid
    const validTimelineHtml = renderToStaticMarkup(
      React.createElement(DateTimeline, {
        doc: masterDoc,
        catalog: dateCatalog,
        subflows,
        snapshot,
        evaluationResult: simEval,
        clock: simulatedClock,
      }),
    );
    expect(validTimelineHtml).toContain("Simulated");

    const invalidTimelineHtml = renderToStaticMarkup(
      React.createElement(DateTimeline, {
        doc: masterDoc,
        catalog: dateCatalog,
        subflows,
        snapshot,
        evaluationResult: simEval,
        clock: todayClock,
        hasInvalidInputs: true,
      }),
    );
    expect(invalidTimelineHtml).toContain("Results hidden while");
    expect(invalidTimelineHtml).not.toContain("08 Dec");

    // 5. FlowComposition in Advanced Mode reveals Pin Drift & Old system label
    const compAdvHtml = renderToStaticMarkup(
      React.createElement(FlowComposition, {
        document: masterDocWithPinDrift,
        catalog: dateCatalog,
        subflows,
        evaluationResult: simEval,
        clock: simulatedClock,
        advancedMode: true,
      }),
    );
    expect(compAdvHtml).toContain("Old system value, not shown to end users");
    expect(compAdvHtml).toContain("Pin");
  });
});
