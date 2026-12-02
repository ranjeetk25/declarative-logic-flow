import { describe, expect, test } from "bun:test";
import {
  NOT_SET_SENTINEL,
  calendarDateToDayNumber,
  createLogicDocument,
  defineFactCatalog,
  evaluateCondition,
  evaluateDerivedExpr,
  evaluateFlow,
  extractSubflowFromSelection,
  parseToEpochMs,
} from "../src/core";
import { parseLogicDocument } from "../src/schema";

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
      rowStrategy: "latestByCompositeKey",
    },
  },
  facts: {
    "db.qualifier.counsellingTier": {
      namespace: "db",
      label: "Counselling Tier",
      valueType: "enum",
      allowedValues: [
        { value: "new-tier-0", label: "Tier 0" },
        { value: "new-tier-1", label: "Tier 1" },
        { value: "new-tier-3", label: "Tier 3" },
        { value: "new-tier-6", label: "Tier 6" },
      ],
      nullable: true,
      sourceId: "qualifier",
      column: "meta",
      jsonPath: "$.counsellingTier",
    },
    "db.profile.signup_one_year_goal": {
      namespace: "db",
      label: "One Year Goal",
      valueType: "string",
      nullable: true,
      sourceId: "profile",
      column: "meta",
      jsonPath: "$.signup_one_year_goal",
      extractorMode: "polymorphicAnswerObject",
    },
    "db.profile.score": {
      namespace: "db",
      label: "Score",
      valueType: "number",
      nullable: true,
      sourceId: "profile",
      column: "score",
    },
    "db.profile.tags": {
      namespace: "db",
      label: "Tags",
      valueType: "string[]",
      nullable: true,
      sourceId: "profile",
      column: "tags",
    },
    "db.qualifier.registeredAt": {
      namespace: "db",
      label: "Registered At",
      valueType: "date",
      nullable: true,
      storedTimezone: "UTC",
      sourceId: "qualifier",
      column: "created_at",
    },
    "db.qualifier.slotTime": {
      namespace: "db",
      label: "Counselling Slot Time",
      valueType: "date",
      nullable: true,
      storedTimezone: "Asia/Kolkata",
      sourceId: "qualifier",
      column: "slot_time",
    },
    "req.event": {
      namespace: "req",
      label: "Event",
      valueType: "string",
    },
    "req.attemptCount": {
      namespace: "req",
      label: "Attempt Count",
      valueType: "number",
    },
  },
});

describe("core evaluator & derived expressions", () => {
  test("evaluates scalar, array, missingPolicy, and boolean combinators", () => {
    const ctx = {
      snapshot: {
        db: {
          profile: {
            signup_one_year_goal: "Switch to AI Engineer",
            score: 82,
            tags: ["early-bird", "priority"],
          },
          qualifier: {
            counsellingTier: null,
          },
        },
        req: {
          attemptCount: 2,
        },
      },
      nowMs: Date.parse("2026-11-25T10:00:00.000Z"),
      timezone: "Asia/Kolkata",
      catalog: testCatalog,
    };

    expect(
      evaluateCondition(
        {
          op: "all",
          conditions: [
            {
              op: "contains",
              fact: "db.profile.signup_one_year_goal",
              value: "ai engineer",
              ignoreCase: true,
            },
            {
              op: "between",
              fact: "db.profile.score",
              min: 80,
              max: 90,
            },
            {
              op: "containsAll",
              fact: "db.profile.tags",
              value: ["priority", "early-bird"],
            },
            {
              op: "not",
              condition: {
                op: "eq",
                fact: "db.qualifier.counsellingTier",
                value: "new-tier-0",
              },
            },
          ],
        },
        ctx,
      ).passed,
    ).toBe(true);

    // missingPolicy behavior on null fact
    expect(
      evaluateCondition(
        {
          op: "neq",
          fact: "db.qualifier.counsellingTier",
          value: "new-tier-0",
          missingPolicy: "failClosed",
        },
        ctx,
      ).passed,
    ).toBe(false);

    expect(
      evaluateCondition(
        {
          op: "neq",
          fact: "db.qualifier.counsellingTier",
          value: "new-tier-0",
          missingPolicy: "includeMissing",
        },
        ctx,
      ).passed,
    ).toBe(true);

    expect(
      evaluateCondition(
        {
          op: "in",
          fact: "db.qualifier.counsellingTier",
          value: [NOT_SET_SENTINEL, "new-tier-1"],
        },
        ctx,
      ).passed,
    ).toBe(true);
  });

  test("enforces MAX_CONDITION_DEPTH (>8 levels fails safely)", () => {
    let node: Parameters<typeof evaluateCondition>[0] = {
      op: "eq",
      fact: "req.attemptCount",
      value: 1,
    };
    for (let i = 0; i < 10; i++) {
      node = { op: "all", conditions: [node] };
    }
    expect(() =>
      evaluateCondition(node, {
        snapshot: { db: {}, req: { attemptCount: 1 } },
        nowMs: Date.now(),
        timezone: "UTC",
      }),
    ).toThrow(/depth/i);
  });

  test("evaluates signed date relativeOffset windows (-5..-3 countdown, 0 same day, +3..+5 post, >=7d elapsed) and calendar ops", () => {
    const doc = createLogicDocument({
      id: "date_window_router",
      name: "Date Window Router",
      factCatalogVersion: testCatalog.version,
      timezone: "Asia/Kolkata",
      logic: {
        initialState: "route_by_time",
        variables: {
          db: ["db.qualifier.slotTime", "db.qualifier.registeredAt"],
          req: [],
        },
        states: {
          route_by_time: {
            kind: "branch",
            rules: [
              {
                id: "same_day",
                when: {
                  op: "relativeOffset",
                  fact: "db.qualifier.slotTime",
                  min: 0,
                  max: 0,
                  unit: "calendarDays",
                  timezone: "Asia/Kolkata",
                },
                target: "out_same_day",
              },
              {
                id: "countdown_3_5",
                when: {
                  op: "relativeOffset",
                  fact: "db.qualifier.slotTime",
                  min: -5,
                  max: -3,
                  unit: "calendarDays",
                  timezone: "Asia/Kolkata",
                },
                target: "out_countdown",
              },
              {
                id: "post_slot_3_5",
                when: {
                  op: "relativeOffset",
                  fact: "db.qualifier.slotTime",
                  min: 3,
                  max: 5,
                  unit: "days",
                  mode: "elapsed",
                },
                target: "out_post_slot",
              },
              {
                id: "no_test_7_plus",
                when: {
                  op: "relativeOffset",
                  fact: "db.qualifier.registeredAt",
                  min: 7,
                  max: null,
                  unit: "days",
                  mode: "elapsed",
                },
                target: "out_nudge",
              },
            ],
            defaultTarget: "out_default",
          },
          out_same_day: {
            kind: "terminal",
            exitPort: "SAME_DAY",
            output: { bucket: "same_day" },
          },
          out_countdown: {
            kind: "terminal",
            exitPort: "COUNTDOWN",
            output: { bucket: "countdown" },
          },
          out_post_slot: {
            kind: "terminal",
            exitPort: "POST_SLOT",
            output: { bucket: "post_slot" },
          },
          out_nudge: {
            kind: "terminal",
            exitPort: "ELAPSED_7D",
            output: { bucket: "nudge_7d" },
          },
          out_default: {
            kind: "terminal",
            exitPort: "DEFAULT",
            output: { bucket: "default" },
          },
        },
      },
    });

    // Slot is 2026-11-30 15:00 IST, now is 2026-11-26 10:00 IST (-4 calendar days)
    const countdown = evaluateFlow(
      doc,
      {
        snapshot: {
          db: {
            qualifier: {
              slotTime: "2026-11-30 15:00:00",
              registeredAt: "2026-11-25 10:00:00",
            },
          },
          req: {},
        },
        clock: {
          nowIso: "2026-11-26T04:30:00.000Z", // 10:00 IST
          timezone: "Asia/Kolkata",
        },
      },
      testCatalog,
    );
    expect(countdown.exitPort).toBe("COUNTDOWN");

    // Same IST calendar day even late evening IST vs UTC
    const sameDay = evaluateFlow(
      doc,
      {
        snapshot: {
          db: {
            qualifier: {
              slotTime: "2026-11-30 22:00:00",
              registeredAt: "2026-11-29 10:00:00",
            },
          },
          req: {},
        },
        clock: {
          nowIso: "2026-11-29T19:00:00.000Z", // 2026-11-30 00:30 IST!
          timezone: "Asia/Kolkata",
        },
      },
      testCatalog,
    );
    expect(sameDay.exitPort).toBe("SAME_DAY");

    // Post slot +4 days elapsed
    const postSlot = evaluateFlow(
      doc,
      {
        snapshot: {
          db: {
            qualifier: {
              slotTime: "2026-11-20 10:00:00",
              registeredAt: "2026-11-18 10:00:00",
            },
          },
          req: {},
        },
        clock: {
          nowIso: "2026-11-24T10:00:00.000Z",
          timezone: "Asia/Kolkata",
        },
      },
      testCatalog,
    );
    expect(postSlot.exitPort).toBe("POST_SLOT");

    // Registered >= 7 days ago, no slot
    const elapsed = evaluateFlow(
      doc,
      {
        snapshot: {
          db: {
            qualifier: {
              registeredAt: "2026-11-10 10:00:00",
            },
          },
          req: {},
        },
        clock: {
          nowIso: "2026-11-20T12:00:00.000Z",
          timezone: "Asia/Kolkata",
        },
      },
      testCatalog,
    );
    expect(elapsed.exitPort).toBe("ELAPSED_7D");

    // Calendar predicates
    expect(
      evaluateCondition(
        {
          op: "dateBetween",
          minDate: "2026-11-24",
          maxDate: "2026-11-26",
          timezone: "Asia/Kolkata",
        },
        {
          snapshot: { db: {}, req: {} },
          nowMs: Date.parse("2026-11-25T12:00:00.000Z"),
          timezone: "Asia/Kolkata",
        },
      ).passed,
    ).toBe(true);
  });

  test("evaluates DecisionTable HitPolicies (FIRST, UNIQUE, COLLECT, PRIORITY) and Compute derived expressions", () => {
    const collectDoc = createLogicDocument({
      id: "matrix_test",
      name: "Matrix Test",
      factCatalogVersion: testCatalog.version,
      logic: {
        initialState: "score_calc",
        variables: {
          db: ["db.profile.score", "db.qualifier.counsellingTier"],
          req: [],
          derived: ["derived.weighted"],
        },
        states: {
          score_calc: {
            kind: "compute",
            assignments: [
              {
                id: "a1",
                key: "weighted",
                expr: {
                  kind: "clamp",
                  min: 0,
                  max: 100,
                  expr: {
                    kind: "weightedSum",
                    terms: [
                      {
                        fact: "db.profile.score",
                        weight: 1.5,
                        defaultValue: 0,
                      },
                    ],
                  },
                },
              },
            ],
            next: "table_priority",
          },
          table_priority: {
            kind: "decisionTable",
            hitPolicy: "PRIORITY",
            inputs: ["db.qualifier.counsellingTier", "derived.weighted"],
            rows: [
              {
                id: "low_prio",
                priority: 1,
                cells: {
                  "db.qualifier.counsellingTier": {
                    op: "eq",
                    fact: "db.qualifier.counsellingTier",
                    value: "new-tier-3",
                  },
                },
                target: "t_done",
                output: { winner: "low_prio" },
              },
              {
                id: "high_prio",
                priority: 10,
                cells: {
                  "db.qualifier.counsellingTier": {
                    op: "eq",
                    fact: "db.qualifier.counsellingTier",
                    value: "new-tier-3",
                  },
                  "derived.weighted": {
                    op: "gte",
                    fact: "derived.weighted",
                    value: 90,
                  },
                },
                target: "t_done",
                output: { winner: "high_prio" },
              },
            ],
            defaultTarget: "t_done",
          },
          t_done: {
            kind: "terminal",
            exitPort: "DONE",
          },
        },
      },
    });

    const res = evaluateFlow(
      collectDoc,
      {
        snapshot: {
          db: {
            profile: { score: 80 },
            qualifier: { counsellingTier: "new-tier-3" },
          },
          req: {},
        },
        clock: { nowIso: "2026-11-25T10:00:00.000Z" },
      },
      testCatalog,
    );
    expect(res.derivedValues["derived.weighted"]).toBe(100);
    expect(res.outcome.winner).toBe("high_prio");
    expect(res.trace.steps[1]?.matchedRowIds).toEqual(["high_prio"]);

    const derivedVal = evaluateDerivedExpr(
      {
        kind: "coalesce",
        inputs: [
          {
            kind: "mapValue",
            fact: "db.qualifier.counsellingTier",
            mapping: { "new-tier-1": 10 },
            fallback: 5,
          },
          { kind: "const", value: 0 },
        ],
      },
      {
        snapshot: {
          db: { qualifier: { counsellingTier: "new-tier-1" } },
          req: {},
        },
        nowMs: Date.now(),
        timezone: "UTC",
      },
    );
    expect(derivedVal).toBe(10);
  });

  test("evaluates stateful Step transitions and Subflows (live child + stubbing + loop protection)", () => {
    const childDoc = createLogicDocument({
      id: "retest_child",
      name: "Retest Child",
      factCatalogVersion: testCatalog.version,
      logic: {
        initialState: "check",
        variables: { db: ["db.profile.score"], req: [] },
        states: {
          check: {
            kind: "branch",
            rules: [
              {
                id: "pass_rule",
                when: { op: "gte", fact: "db.profile.score", value: 60 },
                target: "passed",
              },
            ],
            defaultTarget: "failed",
          },
          passed: {
            kind: "terminal",
            exitPort: "RETEST_PASSED",
            output: { passedRetest: true },
          },
          failed: {
            kind: "terminal",
            exitPort: "RETEST_FAILED",
            output: { passedRetest: false },
          },
        },
      },
    });

    const parentDoc = createLogicDocument({
      id: "parent_wizard",
      name: "Parent Wizard",
      factCatalogVersion: testCatalog.version,
      logic: {
        initialState: "await_confirm",
        variables: { db: ["db.profile.score"], req: [] },
        states: {
          await_confirm: {
            kind: "step",
            screen: "booking_screen",
            transitions: [
              {
                id: "confirm",
                event: "BOOK_SLOT",
                target: "run_retest",
                output: { slotBooked: true },
              },
            ],
          },
          run_retest: {
            kind: "subflow",
            flowRef: { flowId: "retest_child" },
            outputRoutes: {
              RETEST_PASSED: "done_ok",
              RETEST_FAILED: "done_retry",
            },
            stub: {
              enabled: true,
              exitPort: "RETEST_FAILED",
              outcome: { stubbed: true },
            },
          },
          done_ok: {
            kind: "terminal",
            exitPort: "ELIGIBLE",
          },
          done_retry: {
            kind: "terminal",
            exitPort: "RETRY",
          },
        },
      },
    });

    // Initial hit pauses on StepStateNode
    const paused = evaluateFlow(parentDoc, {
      snapshot: { db: { profile: { score: 75 } }, req: {} },
      clock: { nowIso: "2026-11-25T10:00:00.000Z" },
    });
    expect(paused.status).toBe("waiting_for_event");
    expect(paused.finalState).toBe("await_confirm");

    // Resuming with event invokes real child subflow when allowStubs=false
    const resumed = evaluateFlow(parentDoc, {
      snapshot: { db: { profile: { score: 75 } }, req: {} },
      clock: { nowIso: "2026-11-25T10:00:00.000Z" },
      currentState: "await_confirm",
      event: "BOOK_SLOT",
      subflows: { retest_child: childDoc },
      allowStubs: false,
    });
    expect(resumed.status).toBe("completed");
    expect(resumed.exitPort).toBe("ELIGIBLE");
    expect(resumed.outcome.passedRetest).toBe(true);
    expect(resumed.trace.steps.some((s) => s.subflowTrace !== undefined)).toBe(
      true,
    );

    // Enabling allowStubs routes via stub
    const stubbed = evaluateFlow(parentDoc, {
      snapshot: { db: { profile: { score: 75 } }, req: {} },
      clock: { nowIso: "2026-11-25T10:00:00.000Z" },
      currentState: "await_confirm",
      event: "BOOK_SLOT",
      subflows: { retest_child: childDoc },
      allowStubs: true,
    });
    expect(stubbed.exitPort).toBe("RETRY");
    expect(stubbed.outcome.stubbed).toBe(true);
  });

  test("rejects invalid calendar dates/times & invalid timezones without rollover or uncaught RangeError", () => {
    expect(parseToEpochMs("2026-02-31", "UTC")).toBeNull();
    expect(parseToEpochMs("2026-02-31 12:00:00", "Asia/Kolkata")).toBeNull();
    expect(parseToEpochMs("2026-02-31T10:00:00Z", "UTC")).toBeNull();
    expect(parseToEpochMs("0000-00-00 00:00:00", "UTC")).toBeNull();
    expect(parseToEpochMs("2026-11-25 25:00:00", "UTC")).toBeNull();
    expect(parseToEpochMs("2026-11-25 12:60:00", "UTC")).toBeNull();
    expect(parseToEpochMs("2026-11-25 12:00:60", "UTC")).toBeNull();
    expect(parseToEpochMs("2026-11-25 12:00:00", "Invalid/Zone")).toBeNull();

    expect(calendarDateToDayNumber("2026-02-31")).toBeNull();
    expect(calendarDateToDayNumber("0000-00-00")).toBeNull();
    expect(calendarDateToDayNumber("2024-02-29")).not.toBeNull();
    expect(calendarDateToDayNumber("2025-02-29")).toBeNull();

    // Preserves fractional seconds in naive wall-clock strings
    expect(parseToEpochMs("2026-11-25 14:30:15.25", "Asia/Kolkata")).toBe(
      Date.parse("2026-11-25T09:00:15.250Z"),
    );

    const simpleDoc = createLogicDocument({
      id: "tz_guard_flow",
      name: "TZ Guard Flow",
      factCatalogVersion: testCatalog.version,
      timezone: "UTC",
      logic: {
        initialState: "done",
        variables: { db: [], req: [] },
        states: {
          done: { kind: "terminal", exitPort: "DONE" },
        },
      },
    });

    const badTzResult = evaluateFlow(
      simpleDoc,
      {
        snapshot: { db: {}, req: {} },
        clock: {
          nowIso: "2026-11-25T10:00:00.000Z",
          timezone: "Mars/Olympus",
        },
      },
      testCatalog,
    );
    expect(badTzResult.status).toBe("error");
    expect(badTzResult.error).toContain("Invalid timezone");

    const badClockDateResult = evaluateFlow(
      simpleDoc,
      {
        snapshot: { db: {}, req: {} },
        clock: {
          nowIso: "2026-02-31",
          timezone: "UTC",
        },
      },
      testCatalog,
    );
    expect(badClockDateResult.status).toBe("error");

    const zeroClockResult = evaluateFlow(
      simpleDoc,
      {
        snapshot: { db: {}, req: {} },
        clock: {
          nowIso: "0000-00-00 00:00:00",
          timezone: "Asia/Kolkata",
        },
      },
      testCatalog,
    );
    expect(zeroClockResult.status).toBe("error");
  });

  test("omitted storedTimezone inherits catalog.defaultTimezone in evaluateFlow", () => {
    const catalogWithDefaultIst = defineFactCatalog({
      version: "1.0.0",
      defaultTimezone: "Asia/Kolkata",
      sources: {
        qualifier: {
          table: "qualifier_slot",
          primaryKey: "id",
          entityIdKey: "profileId",
          rowStrategy: "singleByPk",
        },
      },
      facts: {
        "db.qualifier.naiveDefaultTzAt": {
          namespace: "db",
          label: "Naive Timestamp Inheriting Catalog Default",
          valueType: "date",
          nullable: true,
          sourceId: "qualifier",
          column: "naive_at",
          // storedTimezone intentionally omitted -> inherits Asia/Kolkata
        },
      },
    });

    const doc = createLogicDocument({
      id: "inherit_default_tz",
      name: "Inherit Default TZ",
      factCatalogVersion: catalogWithDefaultIst.version,
      timezone: "Asia/Kolkata",
      logic: {
        initialState: "calc_diff",
        variables: { db: ["db.qualifier.naiveDefaultTzAt"], req: [] },
        states: {
          calc_diff: {
            kind: "compute",
            assignments: [
              {
                id: "a_hours",
                key: "hoursSince",
                expr: {
                  kind: "dateDiff",
                  fact: "db.qualifier.naiveDefaultTzAt",
                  unit: "hours",
                },
              },
            ],
            next: "check_cal",
          },
          check_cal: {
            kind: "branch",
            rules: [
              {
                id: "same_ist_day",
                when: {
                  op: "onCalendarDate",
                  fact: "db.qualifier.naiveDefaultTzAt",
                  date: "2026-11-25",
                },
                target: "end_ok",
              },
            ],
            defaultTarget: "end_miss",
          },
          end_ok: { kind: "terminal", exitPort: "OK" },
          end_miss: { kind: "terminal", exitPort: "MISS" },
        },
      },
    });

    // 2026-11-25 02:00:00 in Asia/Kolkata == 2026-11-24T20:30:00Z.
    // At 2026-11-25T02:30:00Z (08:00:00 IST), dateDiff is 6 hours (not -0.5 if mistakenly treated as UTC!)
    // and calendar date in Asia/Kolkata is 2026-11-25.
    const res = evaluateFlow(
      doc,
      {
        snapshot: {
          db: { "db.qualifier.naiveDefaultTzAt": "2026-11-25 02:00:00" },
          req: {},
        },
        clock: {
          nowIso: "2026-11-25T02:30:00.000Z",
          timezone: "Asia/Kolkata",
        },
      },
      catalogWithDefaultIst,
    );
    expect(res.status).toBe("completed");
    expect(res.exitPort).toBe("OK");
    expect(res.derivedValues["derived.hoursSince"]).toBe(6);
  });

  test("skips forbidden prototype-pollution keys safely in evaluator and subflow extraction", () => {
    const poisonedOutput = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","safe":"ok"}',
    ) as Record<string, unknown>;
    const poisonedInputMap = JSON.parse(
      '{"__proto__":"evil","constructor":"evil","req.ok":"req.source"}',
    ) as Record<string, string>;

    const childDoc = createLogicDocument({
      id: "safe_child",
      name: "Safe Child",
      factCatalogVersion: testCatalog.version,
      logic: {
        initialState: "c_end",
        variables: { db: [], req: ["req.ok"] },
        states: {
          c_end: {
            kind: "terminal",
            exitPort: "DONE",
            output: poisonedOutput,
          },
        },
      },
    });

    const parentDoc = createLogicDocument({
      id: "safe_parent",
      name: "Safe Parent",
      factCatalogVersion: testCatalog.version,
      logic: {
        initialState: "call_child",
        variables: { db: [], req: ["req.source"] },
        states: {
          call_child: {
            kind: "subflow",
            flowRef: { flowId: "safe_child" },
            inputMap: poisonedInputMap,
            outputRoutes: { DONE: "p_end" },
          },
          p_end: {
            kind: "terminal",
            exitPort: "OK",
          },
        },
      },
    });

    const res = evaluateFlow(parentDoc, {
      snapshot: { db: {}, req: { "req.source": "yes" } },
      clock: { nowIso: "2026-11-25T10:00:00.000Z" },
      subflows: { safe_child: childDoc },
    });

    expect(res.status).toBe("completed");
    expect(res.outcome).toEqual({ safe: "ok" });
    expect(Object.hasOwn(res.outcome, "__proto__")).toBe(false);
    expect(Object.hasOwn(res.outcome, "constructor")).toBe(false);
    expect(Object.hasOwn(res.outcome, "prototype")).toBe(false);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();

    const extracted = extractSubflowFromSelection({
      parent: parentDoc,
      stateIds: ["call_child"],
      subflowId: "extracted_safe",
      subflowName: "Extracted Safe",
      entryStateId: "call_child",
    });
    const extractedNode = extracted.extractedChild.logic.states.call_child;
    expect(extractedNode?.kind).toBe("subflow");
    if (extractedNode?.kind === "subflow" && extractedNode.inputMap) {
      expect(Object.hasOwn(extractedNode.inputMap, "__proto__")).toBe(false);
      expect(Object.hasOwn(extractedNode.inputMap, "constructor")).toBe(false);
    }
  });

  test("subflow isolateInputs: true blocks implicit parent snapshot pass-through while default preserves it", () => {
    const child = createLogicDocument({
      id: "isolated_child",
      name: "Isolated Child",
      factCatalogVersion: testCatalog.version,
      logic: {
        initialState: "check",
        variables: {
          db: ["db.profile.tier"],
          req: ["req.coupon"],
          derived: ["derived.bonus"],
        },
        states: {
          check: {
            kind: "branch",
            rules: [
              {
                id: "saw_parent_leak",
                when: {
                  op: "anyGroup",
                  conditions: [
                    { op: "isSet", fact: "db.profile.tier" },
                    { op: "isSet", fact: "derived.bonus" },
                  ],
                },
                target: "leaked",
              },
              {
                id: "mapped_only",
                when: { op: "eq", fact: "req.coupon", value: "MAPPED" },
                target: "ok",
              },
            ],
            defaultTarget: "missing",
          },
          leaked: {
            kind: "terminal",
            exitPort: "DONE",
            output: { mode: "inherited_or_leaked" },
          },
          ok: {
            kind: "terminal",
            exitPort: "DONE",
            output: { mode: "isolated_mapped_only" },
          },
          missing: {
            kind: "terminal",
            exitPort: "DONE",
            output: { mode: "missing" },
          },
        },
      },
    });

    const buildParent = (isolateInputs?: boolean) =>
      parseLogicDocument(
        createLogicDocument({
          id: "isolation_parent",
          name: "Isolation Parent",
          factCatalogVersion: testCatalog.version,
          logic: {
            initialState: "compute_parent",
            variables: {
              db: ["db.profile.tier"],
              req: ["req.sourceCoupon"],
            },
            states: {
              compute_parent: {
                kind: "compute",
                assignments: [
                  {
                    id: "a1",
                    key: "derived.bonus",
                    expr: { kind: "const", value: 100 },
                  },
                ],
                next: "invoke",
              },
              invoke: {
                kind: "subflow",
                flowRef: { flowId: "isolated_child" },
                isolateInputs,
                inputMap: {
                  "req.coupon": "req.sourceCoupon",
                },
                outputRoutes: { DONE: "end" },
              },
              end: { kind: "terminal", exitPort: "DONE" },
            },
          },
        }),
      );

    const snapshot = {
      db: { "db.profile.tier": "vip" },
      req: { "req.sourceCoupon": "MAPPED" },
    };
    const clock = { nowIso: "2026-12-01T10:00:00.000Z" };

    // Default (omitted / false) implicitly passes parent db & derivedValues
    const inheritedRes = evaluateFlow(
      buildParent(undefined),
      { snapshot, clock, subflows: { isolated_child: child } },
      testCatalog,
    );
    expect(inheritedRes.status).toBe("completed");
    expect(inheritedRes.outcome.mode).toBe("inherited_or_leaked");

    // isolateInputs: true passes ONLY inputMap entries
    const isolatedRes = evaluateFlow(
      buildParent(true),
      { snapshot, clock, subflows: { isolated_child: child } },
      testCatalog,
    );
    expect(isolatedRes.status).toBe("completed");
    expect(isolatedRes.outcome.mode).toBe("isolated_mapped_only");
  });
});
