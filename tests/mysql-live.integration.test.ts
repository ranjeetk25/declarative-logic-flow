import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import { createLogicRunner } from "../src/connector";
import { runMultiTierParityCheck } from "../src/contract";
import {
  type FactCatalog,
  LOGIC_SCHEMA_VERSION,
  type LogicDocument,
  type LogicGraph,
  computeLogicHash,
  defineFactCatalog,
  evaluateFlow,
} from "../src/core";
import { createMySqlJsonFactAdapter } from "../src/mysql";

const MYSQL_HOST = process.env.LOGIC_FLOW_MYSQL_HOST ?? "127.0.0.1";
const MYSQL_PORT = Number(process.env.LOGIC_FLOW_MYSQL_PORT ?? "3308");
const MYSQL_USER = process.env.LOGIC_FLOW_MYSQL_USER ?? "root";
const MYSQL_PASSWORD = process.env.LOGIC_FLOW_MYSQL_PASSWORD ?? "";
const MYSQL_DATABASE =
  process.env.LOGIC_FLOW_MYSQL_DATABASE ?? "logic_flow_test";

function makeLiveCatalog(): FactCatalog {
  return defineFactCatalog({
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
        table: "qualifier_attempts",
        primaryKey: "profile_id",
        entityIdKey: "profileId",
        secondaryKeyColumn: "cohort_id",
        secondaryEntityIdKey: "cohortId",
        rowStrategy: "latestByCompositeKey",
        orderByColumn: "attempt_no",
      },
      globalSettings: {
        table: "global_settings",
        primaryKey: "setting_key",
        entityIdKey: "*",
        rowStrategy: "settingsJson",
      },
      cohortSettings: {
        table: "cohort_settings",
        primaryKey: "cohort_id",
        entityIdKey: "cohortId",
        secondaryKeyColumn: "namespace",
        secondaryEntityIdKey: "settingsNs",
        rowStrategy: "settingsJson",
        orderByColumn: "version",
      },
    },
    facts: {
      "db.profile.signupGoal": {
        namespace: "db",
        label: "Signup Goal",
        valueType: "string",
        sourceId: "profile",
        column: "meta",
        jsonPath: "$.signup_one_year_goal",
        extractorMode: "polymorphicAnswerObject",
      },
      "db.profile.tracks": {
        namespace: "db",
        label: "Tracks",
        valueType: "string[]",
        sourceId: "profile",
        column: "meta",
        jsonPath: "$.selected_tracks",
        extractorMode: "jsonArray",
      },
      "db.profile.isVerified": {
        namespace: "db",
        label: "Is Verified",
        valueType: "boolean",
        sourceId: "profile",
        column: "is_verified",
      },
      "db.profile.score": {
        namespace: "db",
        label: "Profile Score",
        valueType: "number",
        sourceId: "profile",
        column: "meta",
        jsonPath: "$.score",
      },
      "db.qualifier.slotAt": {
        namespace: "db",
        label: "Qualifier Slot",
        valueType: "date",
        sourceId: "qualifier",
        column: "qualifier_slot",
        storedTimezone: "Asia/Kolkata",
      },
      "db.qualifier.tier": {
        namespace: "db",
        label: "Counselling Tier",
        valueType: "enum",
        sourceId: "qualifier",
        column: "meta",
        jsonPath: "$.counsellingTier",
      },
      "db.settings.cutoff": {
        namespace: "db",
        label: "Global Cutoff",
        valueType: "number",
        sourceId: "globalSettings",
        column: "value_json",
        jsonPath: "$.cutoff",
      },
      "db.cohort.allowRetest": {
        namespace: "db",
        label: "Cohort Allow Retest",
        valueType: "boolean",
        sourceId: "cohortSettings",
        column: "settings_json",
        jsonPath: "$.allowRetest",
      },
    },
  });
}

function makeLiveDocument(
  profile101Facts: Record<string, unknown>,
  profile102Facts: Record<string, unknown>,
): LogicDocument {
  const logic: LogicGraph = {
    initialState: "verifyGate",
    variables: {
      db: [
        "db.profile.isVerified",
        "db.profile.score",
        "db.qualifier.tier",
        "db.profile.tracks",
      ],
      req: [],
    },
    states: {
      verifyGate: {
        kind: "branch",
        label: "Verified & High Score?",
        rules: [
          {
            id: "rule_verified_high_score",
            label: "Verified and score >= 80",
            when: {
              op: "all",
              conditions: [
                {
                  fact: "db.profile.isVerified",
                  op: "eq",
                  value: true,
                },
                {
                  fact: "db.profile.score",
                  op: "gte",
                  value: 80,
                },
              ],
            },
            target: "tierDecision",
          },
        ],
        defaultTarget: "retestOutcome",
      },
      tierDecision: {
        kind: "decisionTable",
        label: "Assign Counselling Route",
        hitPolicy: "FIRST",
        inputs: ["db.qualifier.tier", "db.profile.tracks"],
        rows: [
          {
            id: "r1",
            label: "A1 Onward Fast-Track",
            cells: {
              "db.qualifier.tier": {
                fact: "db.qualifier.tier",
                op: "eq",
                value: "A1",
              },
              "db.profile.tracks": {
                fact: "db.profile.tracks",
                op: "containsAny",
                value: ["onward"],
              },
            },
            target: "verifiedOutcome",
            output: {
              route: "fast_track_a1",
              priority: 1,
            },
          },
        ],
        defaultTarget: "verifiedOutcome",
        defaultOutput: {
          route: "standard_verified",
          priority: 2,
        },
      },
      verifiedOutcome: {
        kind: "terminal",
        label: "Verified Outcome",
        exitPort: "VERIFIED_ELIGIBLE",
      },
      retestOutcome: {
        kind: "terminal",
        label: "Retest / Review Outcome",
        exitPort: "NEEDS_REVIEW",
        output: {
          route: "needs_review",
          priority: 9,
        },
      },
    },
  };

  return {
    schemaVersion: LOGIC_SCHEMA_VERSION,
    id: "live-mysql-admissions-pilot",
    version: 1,
    name: "Live MySQL Admissions Pilot",
    factCatalogVersion: "1.0.0",
    timezone: "Asia/Kolkata",
    interface: {
      inputs: [
        "db.profile.isVerified",
        "db.profile.score",
        "db.qualifier.tier",
        "db.profile.tracks",
      ],
      exitPorts: {
        VERIFIED_ELIGIBLE: { description: "Verified Eligible" },
        NEEDS_REVIEW: { description: "Needs Review" },
      },
    },
    logic,
    ui: {
      positions: {},
    },
    contract: {
      logicHash: computeLogicHash(logic),
      conformanceVectors: [
        {
          id: "live-p101",
          description: "Profile 101 live MySQL row",
          snapshot: {
            db: profile101Facts,
            req: {},
          },
          clock: {
            nowIso: "2026-03-16T00:00:00.000Z",
            timezone: "Asia/Kolkata",
          },
          expected: {
            status: "completed",
            exitPort: "VERIFIED_ELIGIBLE",
            finalState: "verifiedOutcome",
            outcome: {
              route: "fast_track_a1",
              priority: 1,
            },
          },
        },
        {
          id: "live-p102",
          description: "Profile 102 live MySQL row",
          snapshot: {
            db: profile102Facts,
            req: {},
          },
          clock: {
            nowIso: "2026-03-16T00:00:00.000Z",
            timezone: "Asia/Kolkata",
          },
          expected: {
            status: "completed",
            exitPort: "NEEDS_REVIEW",
            finalState: "retestOutcome",
            outcome: {
              route: "needs_review",
              priority: 9,
            },
          },
        },
      ],
    },
  };
}

let pool: Pool | null = null;
let liveMySqlAvailable = false;

beforeAll(async () => {
  try {
    pool = mysql.createPool({
      host: MYSQL_HOST,
      port: MYSQL_PORT,
      user: MYSQL_USER,
      password: MYSQL_PASSWORD,
      database: MYSQL_DATABASE,
      waitForConnections: true,
      connectionLimit: 4,
    });

    const [rows] = await pool.query<
      (RowDataPacket & { profileCount: number })[]
    >(
      "SELECT COUNT(*) AS profileCount FROM profile WHERE id IN (101, 102, 103)",
    );
    if (Number(rows[0]?.profileCount) !== 3) {
      throw new Error(
        "The live MySQL suite requires the preprovisioned demo fixtures.",
      );
    }
    liveMySqlAvailable = true;
  } catch (err) {
    if (process.env.LOGIC_FLOW_REQUIRE_LIVE_MYSQL === "1") {
      throw err;
    }
    liveMySqlAvailable = false;
  }
});

afterAll(async () => {
  if (pool) {
    await pool.end();
    pool = null;
  }
});

describe("Live MySQL 8.0 integration (logic_flow_test)", () => {
  test("extracts polymorphic JSON, arrays, booleans, latest composite rows, and settings from live MySQL", async () => {
    if (!liveMySqlAvailable || !pool) {
      return;
    }
    const catalog = makeLiveCatalog();
    const adapter = createMySqlJsonFactAdapter({
      client: pool,
      catalog,
    });

    const sources = Object.values(catalog.sources);
    const facts = await adapter.loadFacts({
      factIds: [
        "db.profile.signupGoal",
        "db.profile.tracks",
        "db.profile.isVerified",
        "db.profile.score",
        "db.qualifier.slotAt",
        "db.qualifier.tier",
        "db.settings.cutoff",
        "db.cohort.allowRetest",
      ],
      entityIds: {
        profileId: 101,
        cohortId: 452,
        settingsNs: "logicFlow",
      },
      catalog,
      sources,
    });

    expect(facts["db.profile.signupGoal"]).toBe("Job Switch");
    expect(facts["db.profile.tracks"]).toEqual(["onward", "jodhpur"]);
    expect(facts["db.profile.isVerified"]).toBe(true);
    expect(facts["db.profile.score"]).toBe(92.5);
    expect(facts["db.qualifier.tier"]).toBe("A1");
    expect(facts["db.qualifier.slotAt"]).toBe("2026-03-15T05:00:00.000Z");
    expect(facts["db.settings.cutoff"]).toBe(75);
    expect(facts["db.cohort.allowRetest"]).toBe(true);
  });

  test("handles plain string goal, null answer object, and unverified profile", async () => {
    if (!liveMySqlAvailable || !pool) {
      return;
    }
    const catalog = makeLiveCatalog();
    const adapter = createMySqlJsonFactAdapter({ client: pool, catalog });

    const sources = Object.values(catalog.sources);
    const p102 = await adapter.loadFacts({
      factIds: [
        "db.profile.signupGoal",
        "db.profile.isVerified",
        "db.profile.score",
      ],
      entityIds: { profileId: 102 },
      catalog,
      sources,
    });
    expect(p102["db.profile.signupGoal"]).toBe("Upskill");
    expect(p102["db.profile.isVerified"]).toBe(false);
    expect(p102["db.profile.score"]).toBe(64);

    const p103 = await adapter.loadFacts({
      factIds: ["db.profile.signupGoal", "db.profile.tracks"],
      entityIds: { profileId: 103 },
      catalog,
      sources,
    });
    expect(p103["db.profile.signupGoal"]).toBeNull();
    expect(p103["db.profile.tracks"]).toEqual([]);
  });

  test("evaluates live MySQL facts with 100% parity against in-memory evaluation", async () => {
    if (!liveMySqlAvailable || !pool) {
      return;
    }
    const catalog = makeLiveCatalog();
    const adapter = createMySqlJsonFactAdapter({ client: pool, catalog });

    const sources = Object.values(catalog.sources);
    const profile101Facts = await adapter.loadFacts({
      factIds: [
        "db.profile.isVerified",
        "db.profile.score",
        "db.qualifier.tier",
        "db.profile.tracks",
      ],
      entityIds: { profileId: 101, cohortId: 452 },
      catalog,
      sources,
    });

    const profile102Facts = await adapter.loadFacts({
      factIds: [
        "db.profile.isVerified",
        "db.profile.score",
        "db.qualifier.tier",
        "db.profile.tracks",
      ],
      entityIds: { profileId: 102, cohortId: 452 },
      catalog,
      sources,
    });

    const doc = makeLiveDocument(profile101Facts, profile102Facts);

    const directEval = await evaluateFlow(doc, {
      snapshot: { db: profile101Facts, req: {} },
      clock: {
        nowIso: "2026-03-16T00:00:00.000Z",
        timezone: "Asia/Kolkata",
      },
    });
    expect(directEval.error).toBeUndefined();
    expect(directEval.status).toBe("completed");
    expect(directEval.exitPort).toBe("VERIFIED_ELIGIBLE");
    expect(directEval.outcome).toEqual({
      route: "fast_track_a1",
      priority: 1,
    });

    const runner = createLogicRunner({
      document: doc,
      catalog,
      factProvider: adapter,
      verifyContractOnInit: true,
    });

    const entityIdsByVector: Record<string, Record<string, number>> = {
      "live-p101": { profileId: 101, cohortId: 452 },
      "live-p102": { profileId: 102, cohortId: 452 },
    };

    const parity = await runMultiTierParityCheck(doc, [
      {
        name: "in-memory-bundle",
        evaluate: async (vector, d) =>
          evaluateFlow(d, {
            snapshot: vector.snapshot,
            clock: vector.clock,
          }),
      },
      {
        name: "live-mysql-8-connector-runner",
        evaluate: async (vector) =>
          runner.execute({
            entityIds: entityIdsByVector[vector.id] ?? {},
            req: vector.snapshot.req,
            clock: vector.clock,
            dryRun: true,
          }),
      },
    ]);

    expect(parity.ok).toBe(true);
    expect(parity.checkedCount).toBe(2);
    expect(parity.mismatches).toEqual([]);
  });
});
