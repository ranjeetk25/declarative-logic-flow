import { describe, expect, test } from "bun:test";
import { createLogicRunner } from "../src/connector";
import {
  assertTraceParity,
  decodeFlowHashUrl,
  encodeFlowHashUrl,
  generateBulkTestCases,
  generateDateBoundaryTestCases,
  runBulkSuite,
  runMultiTierParityCheck,
  splitFlatFactsToSnapshot,
  verifyConformanceBundle,
} from "../src/contract";
import {
  createLogicDocument,
  defineFactCatalog,
  evaluateFlow,
} from "../src/core";
import { createMySqlJsonFactAdapter } from "../src/mysql";
import { generateQaAutomationPack } from "../src/qa";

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
      nullable: false,
      allowedValues: [
        { value: "new-tier-0", label: "Tier 0" },
        { value: "new-tier-1", label: "Tier 1" },
        { value: "new-tier-3", label: "Tier 3" },
      ],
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
  },
});

const baseLogic = {
  initialState: "slot_timing",
  variables: {
    db: [
      "db.qualifier.counsellingTier",
      "db.profile.signup_one_year_goal",
      "db.profile.score",
      "db.qualifier.slotTime",
    ],
    req: [],
  },
  states: {
    slot_timing: {
      kind: "branch" as const,
      rules: [
        {
          id: "countdown_window",
          when: {
            op: "relativeOffset" as const,
            fact: "db.qualifier.slotTime",
            min: -5,
            max: -3,
            unit: "calendarDays" as const,
            timezone: "Asia/Kolkata",
          },
          target: "tier_matrix",
          output: { window: "countdown" },
        },
        {
          id: "post_slot_window",
          when: {
            op: "relativeOffset" as const,
            fact: "db.qualifier.slotTime",
            min: 3,
            max: 5,
            unit: "days" as const,
            mode: "elapsed" as const,
          },
          target: "out_follow_up",
        },
      ],
      defaultTarget: "tier_matrix",
    },
    tier_matrix: {
      kind: "decisionTable" as const,
      hitPolicy: "FIRST" as const,
      inputs: ["db.qualifier.counsellingTier", "db.profile.score"],
      rows: [
        {
          id: "vip_high_score",
          cells: {
            "db.qualifier.counsellingTier": {
              op: "eq" as const,
              fact: "db.qualifier.counsellingTier",
              value: "new-tier-0",
            },
            "db.profile.score": {
              op: "gte" as const,
              fact: "db.profile.score",
              value: 75,
            },
          },
          target: "out_fast_track",
          output: { track: "fast" },
        },
        {
          id: "never_matched_dead_row",
          cells: {
            "db.qualifier.counsellingTier": {
              op: "eq" as const,
              fact: "db.qualifier.counsellingTier",
              value: "impossible-tier",
            },
            "db.profile.score": {
              op: "gte" as const,
              fact: "db.profile.score",
              value: 999,
            },
          },
          target: "out_dead",
        },
      ],
      defaultTarget: "out_standard",
      defaultOutput: { track: "standard" },
    },
    out_fast_track: {
      kind: "terminal" as const,
      exitPort: "FAST_TRACK",
    },
    out_standard: {
      kind: "terminal" as const,
      exitPort: "STANDARD",
    },
    out_follow_up: {
      kind: "terminal" as const,
      exitPort: "FOLLOW_UP",
      output: { action: "send_followup" },
    },
    out_dead: {
      kind: "terminal" as const,
      exitPort: "DEAD",
    },
  },
};

const pilotDoc = createLogicDocument({
  id: "counselling_router",
  name: "Counselling Router",
  factCatalogVersion: catalog.version,
  timezone: "Asia/Kolkata",
  logic: baseLogic,
  conformanceVectors: [
    {
      id: "vec_vip_countdown",
      description: "Tier-0 high score during -4d countdown",
      snapshot: {
        db: {
          qualifier: {
            counsellingTier: "new-tier-0",
            slotTime: "2026-11-30 15:00:00",
          },
          profile: {
            signup_one_year_goal: "AI Leadership",
            score: 85,
          },
        },
        req: {},
      },
      clock: {
        nowIso: "2026-11-26T06:00:00.000Z",
        timezone: "Asia/Kolkata",
      },
      expected: {
        status: "completed",
        finalState: "out_fast_track",
        exitPort: "FAST_TRACK",
        outcome: { window: "countdown", track: "fast" },
        matchedNodeIds: ["slot_timing", "tier_matrix", "out_fast_track"],
        matchedRuleIds: ["countdown_window", "vip_high_score"],
      },
    },
    {
      id: "vec_post_slot",
      description: "Post slot +4d follow up",
      snapshot: {
        db: {
          qualifier: {
            counsellingTier: "new-tier-3",
            slotTime: "2026-11-20 10:00:00",
          },
          profile: {
            signup_one_year_goal: "Job switch",
            score: 50,
          },
        },
        req: {},
      },
      clock: {
        nowIso: "2026-11-24T10:00:00.000Z",
        timezone: "Asia/Kolkata",
      },
      expected: {
        status: "completed",
        finalState: "out_follow_up",
        exitPort: "FOLLOW_UP",
        outcome: { action: "send_followup" },
      },
    },
  ],
});

describe("contract bulk generator, coverage heatmap, URL codec, and 3-tier parity", () => {
  test("generates cartesian, pairwise, deterministic fuzz, and dateBoundary cases respecting constraints", () => {
    const cartesian = generateBulkTestCases(pilotDoc, catalog, {
      strategy: "cartesian",
      cartesianLimit: 200,
    });
    expect(cartesian.length).toBeGreaterThan(0);

    const pairwise = generateBulkTestCases(pilotDoc, catalog, {
      strategy: "pairwise",
    });
    expect(pairwise.length).toBeGreaterThan(0);

    const fuzzA = generateBulkTestCases(pilotDoc, catalog, {
      strategy: "fuzz",
      fuzzSeed: 1337,
      fuzzCount: 15,
    });
    const fuzzB = generateBulkTestCases(pilotDoc, catalog, {
      strategy: "fuzz",
      fuzzSeed: 1337,
      fuzzCount: 15,
    });
    expect(fuzzA.map((c) => c.snapshot)).toEqual(fuzzB.map((c) => c.snapshot));

    const constrained = generateBulkTestCases(pilotDoc, catalog, {
      strategy: "hybrid",
      constraints: [
        {
          id: "require_tier_0",
          predicate: (facts) =>
            facts["db.qualifier.counsellingTier"] === "new-tier-0",
        },
      ],
    });
    expect(constrained.length).toBeGreaterThan(0);
    for (const tc of constrained) {
      expect(tc.snapshot.db["db.qualifier.counsellingTier"]).toBe("new-tier-0");
    }
  });

  test("runBulkSuite tracks rowHits, rowNearMisses, and deadStates/deadRows accurately", () => {
    const bulk = runBulkSuite(pilotDoc, catalog, {
      strategy: "hybrid",
      fuzzSeed: 99,
      fuzzCount: 25,
    });
    expect(bulk.coverage.totalRuns).toBe(bulk.cases.length);
    expect(bulk.coverage.rowHits.vip_high_score).toBeGreaterThan(0);
    expect(bulk.coverage.deadRows).toContain("never_matched_dead_row");
    expect(bulk.coverage.deadStates).toContain("out_dead");
    expect(bulk.coverage.exitPortHits.FAST_TRACK).toBeGreaterThan(0);
    expect(bulk.coverage.exitPortHits.FOLLOW_UP).toBeGreaterThan(0);
  });

  test("verifies conformance bundle and enforces strict 3-tier parity (Pure TS === API Runner === MySQL Adapter)", async () => {
    const bundleReport = verifyConformanceBundle(pilotDoc, catalog);
    expect(bundleReport.ok).toBe(true);
    expect(bundleReport.checkedCount).toBe(2);

    const mysqlAdapter = createMySqlJsonFactAdapter({
      catalog,
      client: {
        async query<T = Record<string, unknown>>(sql: string): Promise<T[]> {
          if (sql.includes("FROM `profile`")) {
            return [
              {
                f_0: 85,
                f_1: {
                  question: "Goal?",
                  answer: "AI Leadership",
                },
              } as T,
            ];
          }
          if (sql.includes("FROM `qualifier_slot`")) {
            return [
              {
                f_0: "new-tier-0",
                f_1: "2026-11-30 15:00:00",
              } as T,
            ];
          }
          return [];
        },
      },
    });

    const apiRunnerWithOverride = createLogicRunner({
      document: pilotDoc,
      catalog,
    });

    const mysqlBackedRunner = createLogicRunner({
      document: pilotDoc,
      catalog,
      factProvider: mysqlAdapter,
    });

    // 3-tier parity on conformance vectors (using override for arbitrary vectors)
    const parityReport = await runMultiTierParityCheck(pilotDoc, [
      {
        name: "browser-pure-ts",
        async evaluate(vector, doc) {
          return evaluateFlow(
            doc,
            {
              snapshot: vector.snapshot,
              clock: vector.clock,
              currentState: vector.currentState,
              event: vector.event,
            },
            catalog,
          );
        },
      },
      {
        name: "api-connector-runner",
        async evaluate(vector) {
          return apiRunnerWithOverride.execute({
            overrideDbSnapshot: vector.snapshot.db,
            req: vector.snapshot.req,
            clock: vector.clock,
            currentState: vector.currentState,
            event: vector.event,
            dryRun: true,
          });
        },
      },
    ]);
    expect(parityReport.ok).toBe(true);
    expect(parityReport.mismatches).toEqual([]);

    // Live MySQL adapter normalization + trace parity against Pure TS on vec_vip_countdown
    const firstVector = pilotDoc.contract.conformanceVectors[0];
    expect(firstVector).toBeDefined();
    if (firstVector) {
      const pureRes = evaluateFlow(
        pilotDoc,
        { snapshot: firstVector.snapshot, clock: firstVector.clock },
        catalog,
      );
      const mysqlRes = await mysqlBackedRunner.execute({
        entityIds: { profileId: 101 },
        clock: firstVector.clock,
        dryRun: true,
      });
      assertTraceParity(pureRes, mysqlRes, "Pure TS vs MySQL JSON adapter");
    }

    // Divergent result triggers parity error
    const altered = evaluateFlow(
      pilotDoc,
      {
        snapshot: { db: { qualifier: {}, profile: { score: 10 } }, req: {} },
        clock: { nowIso: "2026-11-26T06:00:00.000Z" },
      },
      catalog,
    );
    const vec0 = pilotDoc.contract.conformanceVectors[0];
    if (vec0) {
      const expected0 = evaluateFlow(
        pilotDoc,
        { snapshot: vec0.snapshot, clock: vec0.clock },
        catalog,
      );
      expect(() => assertTraceParity(expected0, altered)).toThrow();
    }
  });

  test("roundtrips flow URL hash codec (#pako:) and exports QA pack", () => {
    const shareUrl = encodeFlowHashUrl(
      "https://studio.example.test/logic-studio#stale",
      pilotDoc,
    );
    expect(
      shareUrl.startsWith("https://studio.example.test/logic-studio#pako:"),
    ).toBe(true);

    const decoded = decodeFlowHashUrl(shareUrl);
    expect(decoded.contract.logicHash).toBe(pilotDoc.contract.logicHash);
    expect(decoded.id).toBe(pilotDoc.id);

    expect(() => decodeFlowHashUrl("https://example.com#notpako")).toThrow();

    const qaPack = generateQaAutomationPack(pilotDoc, {
      catalog,
      baseUrl: "https://api.example.com",
    });
    expect(qaPack.brunoFiles.length).toBeGreaterThan(0);
    expect(qaPack.vectors.length).toBeGreaterThan(0);
    expect(qaPack.openApiSpec.openapi).toBe("3.1.0");
  });

  test("splitFlatFactsToSnapshot skips forbidden keys & dateBoundary inherits catalog.defaultTimezone", () => {
    const poisoned = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","db.profile.score":88,"req.flag":true}',
    ) as Record<string, unknown>;
    const snap = splitFlatFactsToSnapshot(poisoned);
    expect(snap.db).toEqual({ "db.profile.score": 88 });
    expect(snap.req).toEqual({ "req.flag": true });
    expect(Object.hasOwn(snap.req, "__proto__")).toBe(false);
    expect(Object.hasOwn(snap.req, "constructor")).toBe(false);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();

    const istCatalog = defineFactCatalog({
      version: "1.0.0",
      defaultTimezone: "Asia/Kolkata",
      sources: {
        q: {
          table: "q",
          primaryKey: "id",
          entityIdKey: "profileId",
          rowStrategy: "singleByPk",
        },
      },
      facts: {
        "db.q.naiveAt": {
          namespace: "db",
          label: "Naive Timestamp",
          valueType: "date",
          sourceId: "q",
          column: "naive_at",
          // storedTimezone omitted -> inherits catalog.defaultTimezone ("Asia/Kolkata")
        },
      },
    });
    const dateDoc = createLogicDocument({
      id: "gen_default_tz",
      name: "Gen Default TZ",
      factCatalogVersion: istCatalog.version,
      timezone: "Asia/Kolkata",
      logic: {
        initialState: "check",
        variables: { db: ["db.q.naiveAt"], req: [] },
        states: {
          check: {
            kind: "branch",
            rules: [
              {
                id: "r_on",
                when: {
                  op: "onCalendarDate",
                  fact: "db.q.naiveAt",
                  date: "2026-11-25",
                  timezone: "Asia/Kolkata",
                },
                target: "ok",
              },
            ],
            defaultTarget: "miss",
          },
          ok: { kind: "terminal", exitPort: "OK" },
          miss: { kind: "terminal", exitPort: "MISS" },
        },
      },
    });
    const cases = generateDateBoundaryTestCases(dateDoc, istCatalog);
    expect(cases.length).toBeGreaterThan(0);
    // Formatted in naive IST wall-clock ("YYYY-MM-DD HH:mm:ss"), not UTC ISO!
    expect(
      cases.some((c) =>
        /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(
          String(c.snapshot.db["db.q.naiveAt"] ?? ""),
        ),
      ),
    ).toBe(true);
  });
});
