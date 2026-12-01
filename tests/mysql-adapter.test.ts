import { describe, expect, test } from "bun:test";
import type { Pool as MySql2Pool, RowDataPacket } from "mysql2/promise";
import { type FactCatalog, defineFactCatalog } from "../src/core";
import {
  type SqlQueryExecutor,
  assertSafeIdentifier,
  buildJsonExtractExpression,
  buildSourceSelectQuery,
  createMySqlJsonFactAdapter,
  normalizeFactValue,
  unwrapPolymorphicAnswer,
} from "../src/mysql";

function makeTestCatalog(): FactCatalog {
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
        column: "payload",
        jsonPath: "$.cutoff",
      },
      "db.cohort.mode": {
        namespace: "db",
        label: "Cohort Mode",
        valueType: "string",
        sourceId: "cohortSettings",
        column: "config_json",
        jsonPath: "$.mode",
      },
      "req.hasPaid": {
        namespace: "req",
        label: "Has Paid",
        valueType: "boolean",
      },
    },
  });
}

describe("MySQL 8 JSON Adapter & Normalizer", () => {
  describe("client compatibility", () => {
    test("works with custom SqlQueryExecutor returning flat Record[]", async () => {
      const catalog = makeTestCatalog();
      const recorded: Array<{ sql: string; params?: readonly unknown[] }> = [];

      const executor: SqlQueryExecutor = {
        async query<T = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ): Promise<T[]> {
          recorded.push({ sql, params });
          return [
            {
              f_0: { answer: "AI", question: "Goal?" },
              f_1: "85",
            },
          ] as T[];
        },
      };

      const adapter = createMySqlJsonFactAdapter({ client: executor, catalog });
      const res = await adapter.loadFacts({
        factIds: ["db.profile.signupGoal", "db.profile.score"],
        entityIds: { profileId: 101 },
        catalog,
        sources: Object.values(catalog.sources),
      });

      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.params).toEqual([101]);
      expect(res).toEqual({
        "db.profile.signupGoal": "AI",
        "db.profile.score": 85,
      });
    });

    test("prefers .execute() on mysql2/promise Pool/Connection and unwraps [rows, fields]", async () => {
      const catalog = makeTestCatalog();
      const calls: Array<{ method: string; sql: string; params?: unknown[] }> =
        [];

      const mysql2PoolLike = {
        async execute(sql: string, params?: unknown[]) {
          calls.push({ method: "execute", sql, params });
          const rows = [
            { f_0: "AI", f_1: Buffer.from([1]) },
          ] as RowDataPacket[];
          const fields = [{ name: "f_0" }, { name: "f_1" }];
          return [rows, fields] as const;
        },
        async query(sql: string, params?: unknown[]) {
          calls.push({ method: "query", sql, params });
          return [[], []];
        },
      };

      const adapter = createMySqlJsonFactAdapter({
        client: mysql2PoolLike as unknown as MySql2Pool,
        catalog,
      });

      const res = await adapter.loadFacts({
        factIds: ["db.profile.signupGoal", "db.profile.isVerified"],
        entityIds: { profileId: "user-42" },
        catalog,
        sources: Object.values(catalog.sources),
      });

      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe("execute");
      expect(calls[0]?.params).toEqual(["user-42"]);
      expect(res).toEqual({
        "db.profile.signupGoal": "AI",
        "db.profile.isVerified": true,
      });
    });

    test("unwraps [rows, fields] tuple from .query() when .execute() is absent", async () => {
      const catalog = makeTestCatalog();
      const mysql2QueryOnly = {
        async query(_sql: string, _params?: unknown[]) {
          return [[{ f_0: 75 }], [{ name: "f_0" }]];
        },
      };

      const adapter = createMySqlJsonFactAdapter({
        client: mysql2QueryOnly,
        catalog,
      });
      const res = await adapter.loadFacts({
        factIds: ["db.settings.cutoff"],
        entityIds: {},
        catalog,
        sources: Object.values(catalog.sources),
      });

      expect(res).toEqual({ "db.settings.cutoff": 75 });
    });
  });

  describe("SQL injection safety", () => {
    test("rejects malicious table, column, primaryKey, secondaryKeyColumn, and orderByColumn identifiers", () => {
      const baseCatalog = makeTestCatalog();
      const profileSource = baseCatalog.sources.profile;
      const goalFact = baseCatalog.facts["db.profile.signupGoal"];
      expect(profileSource).toBeDefined();
      expect(goalFact).toBeDefined();
      if (!profileSource || !goalFact) return;

      expect(() =>
        assertSafeIdentifier("profile; DROP TABLE users;--", "table"),
      ).toThrow();

      expect(() =>
        buildSourceSelectQuery(
          { ...profileSource, table: "profile` WHERE 1=1;--" },
          [goalFact],
          { profileId: 1 },
        ),
      ).toThrow();

      expect(() =>
        buildSourceSelectQuery(
          { ...profileSource, primaryKey: "id OR 1=1" },
          [goalFact],
          { profileId: 1 },
        ),
      ).toThrow();

      expect(() =>
        buildSourceSelectQuery(
          {
            ...profileSource,
            secondaryKeyColumn: "cohort_id; --",
            secondaryEntityIdKey: "cohortId",
          },
          [goalFact],
          { profileId: 1, cohortId: 2 },
        ),
      ).toThrow();

      expect(() =>
        buildSourceSelectQuery(
          {
            ...profileSource,
            rowStrategy: "latestByCompositeKey",
            orderByColumn: "id DESC; DROP TABLE x",
          },
          [goalFact],
          { profileId: 1 },
        ),
      ).toThrow();

      expect(() =>
        buildSourceSelectQuery(
          profileSource,
          [{ ...goalFact, column: "meta`; DROP TABLE x;--" }],
          { profileId: 1 },
        ),
      ).toThrow();
    });

    test("rejects malicious jsonPath and over-nested polymorphic answerPath", () => {
      const baseCatalog = makeTestCatalog();
      const profileSource = baseCatalog.sources.profile;
      const goalFact = baseCatalog.facts["db.profile.signupGoal"];
      if (!profileSource || !goalFact) throw new Error("Missing test fixtures");

      const maliciousPaths = [
        "$.*",
        "$..secret",
        "$.a'; DROP TABLE x;--",
        "$.a[0].b' OR '1'='1",
      ];

      for (const badPath of maliciousPaths) {
        const unsafeFact = {
          ...goalFact,
          jsonPath: badPath as unknown as typeof goalFact.jsonPath,
        };
        expect(() =>
          buildSourceSelectQuery(profileSource, [unsafeFact], { profileId: 1 }),
        ).toThrow();
      }

      // 10 segments is max for SAFE_JSON_PATH_REGEX; appending `.answer` makes 11 segments
      const maxDepthPath = "$.a.b.c.d.e.f.g.h.i.j";
      const tooDeepPolyFact = {
        ...goalFact,
        jsonPath: maxDepthPath as unknown as typeof goalFact.jsonPath,
      };
      expect(() => buildJsonExtractExpression(tooDeepPolyFact, 0)).toThrow();
    });

    test("uses static f_i aliases and never interpolates factId or runtime entityIds into SQL", async () => {
      const maliciousFactId = "db.profile.x`; DROP TABLE profile;--";
      const unvalidatedCatalog: FactCatalog = {
        version: "1.0.0",
        defaultTimezone: "UTC",
        sources: {
          profile: {
            id: "profile",
            table: "profile",
            primaryKey: "id",
            entityIdKey: "profileId",
            rowStrategy: "singleByPk",
          },
        },
        facts: {
          [maliciousFactId]: {
            id: maliciousFactId,
            namespace: "db",
            label: "Malicious Fact ID",
            valueType: "string",
            sourceId: "profile",
            column: "meta",
            jsonPath: "$.goal" as NonNullable<
              FactCatalog["facts"][string]["jsonPath"]
            >,
          },
        },
      };

      const captured: Array<{ sql: string; params: readonly unknown[] }> = [];
      const client: SqlQueryExecutor = {
        async query<T = Record<string, unknown>>(
          sql: string,
          params: readonly unknown[] = [],
        ): Promise<T[]> {
          captured.push({ sql, params });
          return [{ f_0: "safe-value" }] as T[];
        },
      };

      const adapter = createMySqlJsonFactAdapter({
        client,
        catalog: unvalidatedCatalog,
      });

      const entityInjection = "1 OR 1=1; DROP TABLE profile;--";
      const out = await adapter.loadFacts({
        factIds: [maliciousFactId],
        entityIds: { profileId: entityInjection },
        catalog: unvalidatedCatalog,
        sources: Object.values(unvalidatedCatalog.sources),
      });

      expect(captured).toHaveLength(1);
      const sql = captured[0]?.sql ?? "";
      expect(sql).toContain("AS `f_0`");
      expect(sql).not.toContain("DROP TABLE");
      expect(sql).not.toContain(maliciousFactId);
      expect(sql).not.toContain("1 OR 1=1");
      expect(sql).toContain("WHERE `id` IN (?)");
      expect(captured[0]?.params).toEqual([entityInjection]);
      expect(out[maliciousFactId]).toBe("safe-value");
    });
  });

  describe("selective batching & RowSelectionStrategy modes", () => {
    test("returns {} and executes 0 queries when 0 DB facts are requested", async () => {
      const catalog = makeTestCatalog();
      let queryCount = 0;
      const client: SqlQueryExecutor = {
        async query() {
          queryCount++;
          return [];
        },
      };

      const adapter = createMySqlJsonFactAdapter({ client, catalog });
      const res = await adapter.loadFacts({
        factIds: ["req.hasPaid", "derived.totalScore"],
        entityIds: { profileId: 1 },
        catalog,
        sources: Object.values(catalog.sources),
      });

      expect(res).toEqual({});
      expect(queryCount).toBe(0);
    });

    test("ignores req.*/derived.*, deduplicates DB facts, and batches 1 query per sourceId", async () => {
      const catalog = makeTestCatalog();
      const queries: Array<{ sql: string; params: readonly unknown[] }> = [];

      const client: SqlQueryExecutor = {
        async query<T = Record<string, unknown>>(
          sql: string,
          params: readonly unknown[] = [],
        ): Promise<T[]> {
          queries.push({ sql, params });
          if (sql.includes("FROM `profile`")) {
            return [{ f_0: "AI", f_1: ["FSD", "DA"] }] as T[];
          }
          if (sql.includes("FROM `qualifier_attempts`")) {
            return [{ f_0: "2026-12-10 15:00:00", f_1: "TIER_1" }] as T[];
          }
          return [] as T[];
        },
      };

      const adapter = createMySqlJsonFactAdapter({ client, catalog });
      const res = await adapter.loadFacts({
        factIds: [
          "req.hasPaid",
          "derived.eligibility",
          "db.profile.signupGoal",
          "db.profile.signupGoal",
          "db.profile.tracks",
          "db.qualifier.slotAt",
          "db.qualifier.tier",
        ],
        entityIds: { profileId: 55, cohortId: 9 },
        catalog,
        sources: Object.values(catalog.sources),
      });

      expect(queries).toHaveLength(2);
      expect(queries[0]?.sql).toContain("`f_0`");
      expect(queries[0]?.sql).toContain("`f_1`");
      expect(queries[0]?.sql).not.toContain("`f_2`");
      expect(res).toEqual({
        "db.profile.signupGoal": "AI",
        "db.profile.tracks": ["FSD", "DA"],
        "db.qualifier.slotAt": "2026-12-10T09:30:00.000Z",
        "db.qualifier.tier": "TIER_1",
      });
    });

    test("throws explicit error for unknown db fact or unknown sourceId", async () => {
      const catalog = makeTestCatalog();
      const client: SqlQueryExecutor = {
        async query() {
          return [];
        },
      };
      const adapter = createMySqlJsonFactAdapter({ client, catalog });

      await expect(
        adapter.loadFacts({
          factIds: ["db.profile.doesNotExist"],
          entityIds: { profileId: 1 },
          catalog,
          sources: Object.values(catalog.sources),
        }),
      ).rejects.toThrow(/Unknown DB fact/);

      const brokenCatalog: FactCatalog = {
        ...catalog,
        facts: {
          ...catalog.facts,
          "db.ghost.field": {
            id: "db.ghost.field",
            namespace: "db",
            label: "Ghost",
            valueType: "string",
            sourceId: "missingSource",
            column: "col",
          },
        },
      };
      await expect(
        adapter.loadFacts({
          factIds: ["db.ghost.field"],
          entityIds: { profileId: 1 },
          catalog: brokenCatalog,
          sources: Object.values(brokenCatalog.sources),
        }),
      ).rejects.toThrow(/unknown sourceId/);
    });

    test("singleByPk supports scalar id, array ids with IN (?, ?), optional secondary key, empty rows, and missing entityId", async () => {
      const catalog = makeTestCatalog();
      const profileSrc = catalog.sources.profile;
      const goalFact = catalog.facts["db.profile.signupGoal"];
      if (!profileSrc || !goalFact) throw new Error("Missing test fixtures");

      const multiQuery = buildSourceSelectQuery(profileSrc, [goalFact], {
        profileId: [10, 20, 30],
      });
      expect(multiQuery?.sql).toContain("WHERE `id` IN (?, ?, ?)");
      expect(multiQuery?.params).toEqual([10, 20, 30]);

      const secQuery = buildSourceSelectQuery(
        {
          ...profileSrc,
          secondaryKeyColumn: "cohort_id",
          secondaryEntityIdKey: "cohortId",
        },
        [goalFact],
        { profileId: 10, cohortId: 4 },
      );
      expect(secQuery?.sql).toContain("WHERE `id` IN (?) AND `cohort_id` = ?");
      expect(secQuery?.params).toEqual([10, 4]);

      let executed = 0;
      const emptyClient: SqlQueryExecutor = {
        async query() {
          executed++;
          return [];
        },
      };
      const adapter = createMySqlJsonFactAdapter({
        client: emptyClient,
        catalog,
      });

      // Missing entityId -> skips query and returns null
      const skipped = await adapter.loadFacts({
        factIds: ["db.profile.signupGoal", "db.profile.score"],
        entityIds: {},
        catalog,
        sources: Object.values(catalog.sources),
      });
      expect(executed).toBe(0);
      expect(skipped).toEqual({
        "db.profile.signupGoal": null,
        "db.profile.score": null,
      });

      // 0 rows returned -> sets all facts to null
      const emptyRows = await adapter.loadFacts({
        factIds: ["db.profile.signupGoal", "db.profile.score"],
        entityIds: { profileId: 999 },
        catalog,
        sources: Object.values(catalog.sources),
      });
      expect(executed).toBe(1);
      expect(emptyRows).toEqual({
        "db.profile.signupGoal": null,
        "db.profile.score": null,
      });
    });

    test("latestByCompositeKey orders DESC LIMIT 1, validates secondaryEntityIdKey, and skips on missing keys", async () => {
      const catalog = makeTestCatalog();
      const qualSrc = catalog.sources.qualifier;
      const tierFact = catalog.facts["db.qualifier.tier"];
      if (!qualSrc || !tierFact) throw new Error("Missing test fixtures");

      const built = buildSourceSelectQuery(qualSrc, [tierFact], {
        profileId: 77,
        cohortId: 12,
      });
      expect(built?.sql).toContain(
        "FROM `qualifier_attempts` WHERE `profile_id` = ? AND `cohort_id` = ? ORDER BY `attempt_no` DESC LIMIT 1",
      );
      expect(built?.params).toEqual([77, 12]);

      // Default orderByColumn to "id" when omitted
      const builtDefaultOrder = buildSourceSelectQuery(
        { ...qualSrc, orderByColumn: undefined },
        [tierFact],
        { profileId: 77, cohortId: 12 },
      );
      expect(builtDefaultOrder?.sql).toContain("ORDER BY `id` DESC LIMIT 1");

      // Missing secondaryEntityIdKey in catalog throws explicit error
      expect(() =>
        buildSourceSelectQuery(
          { ...qualSrc, secondaryEntityIdKey: undefined },
          [tierFact],
          { profileId: 77, cohortId: 12 },
        ),
      ).toThrow(/without secondaryEntityIdKey/);

      // Absent secondaryEntityIdKey in entityIds skips query -> null
      let calls = 0;
      const client: SqlQueryExecutor = {
        async query<T = Record<string, unknown>>(): Promise<T[]> {
          calls++;
          return [{ f_0: "TIER_1" }] as T[];
        },
      };
      const adapter = createMySqlJsonFactAdapter({ client, catalog });
      const res = await adapter.loadFacts({
        factIds: ["db.qualifier.tier"],
        entityIds: { profileId: 77 }, // missing cohortId
        catalog,
        sources: Object.values(catalog.sources),
      });
      expect(calls).toBe(0);
      expect(res).toEqual({ "db.qualifier.tier": null });
    });

    test("settingsJson handles global wildcard '*' / '' and keyed + ordered lookups", async () => {
      const catalog = makeTestCatalog();
      const globalSrc = catalog.sources.globalSettings;
      const cohortSrc = catalog.sources.cohortSettings;
      const cutoffFact = catalog.facts["db.settings.cutoff"];
      const modeFact = catalog.facts["db.cohort.mode"];
      if (!globalSrc || !cohortSrc || !cutoffFact || !modeFact) {
        throw new Error("Missing test fixtures");
      }

      const globalWildcard = buildSourceSelectQuery(
        globalSrc,
        [cutoffFact],
        {},
      );
      expect(globalWildcard?.sql).toMatch(
        /^SELECT .+ FROM `global_settings` LIMIT 1$/,
      );
      expect(globalWildcard?.params).toEqual([]);

      const globalEmptyKey = buildSourceSelectQuery(
        { ...globalSrc, entityIdKey: "" },
        [cutoffFact],
        {},
      );
      expect(globalEmptyKey?.sql).toMatch(
        /^SELECT .+ FROM `global_settings` LIMIT 1$/,
      );

      const cohortQuery = buildSourceSelectQuery(cohortSrc, [modeFact], {
        cohortId: 5,
        settingsNs: "admissions",
      });
      expect(cohortQuery?.sql).toContain(
        "FROM `cohort_settings` WHERE `cohort_id` = ? AND `namespace` = ? ORDER BY `version` DESC LIMIT 1",
      );
      expect(cohortQuery?.params).toEqual([5, "admissions"]);

      // Absent required entityIds[entityIdKey] for keyed settingsJson skips query -> null
      expect(buildSourceSelectQuery(cohortSrc, [modeFact], {})).toBeNull();
    });
  });

  describe("SQL extraction expressions", () => {
    test("generates exact polymorphicAnswerObject, jsonArray, scalar jsonPath, and plain column SQL", () => {
      const catalog = makeTestCatalog();
      const goalFact = catalog.facts["db.profile.signupGoal"];
      const tracksFact = catalog.facts["db.profile.tracks"];
      const tierFact = catalog.facts["db.qualifier.tier"];
      const verifiedFact = catalog.facts["db.profile.isVerified"];
      if (!goalFact || !tracksFact || !tierFact || !verifiedFact) {
        throw new Error("Missing test fixtures");
      }

      expect(buildJsonExtractExpression(goalFact, 0)).toBe(
        "CASE JSON_TYPE(JSON_EXTRACT(`meta`, '$.signup_one_year_goal')) WHEN 'STRING' THEN JSON_UNQUOTE(JSON_EXTRACT(`meta`, '$.signup_one_year_goal')) WHEN 'OBJECT' THEN CASE JSON_TYPE(JSON_EXTRACT(`meta`, '$.signup_one_year_goal.answer')) WHEN 'NULL' THEN NULL WHEN 'ARRAY' THEN JSON_EXTRACT(`meta`, '$.signup_one_year_goal.answer') ELSE JSON_UNQUOTE(JSON_EXTRACT(`meta`, '$.signup_one_year_goal.answer')) END WHEN 'NULL' THEN NULL ELSE JSON_EXTRACT(`meta`, '$.signup_one_year_goal') END AS `f_0`",
      );

      expect(buildJsonExtractExpression(tracksFact, 1)).toBe(
        "CASE WHEN JSON_TYPE(JSON_EXTRACT(`meta`, '$.selected_tracks')) = 'NULL' THEN NULL ELSE JSON_EXTRACT(`meta`, '$.selected_tracks') END AS `f_1`",
      );

      expect(buildJsonExtractExpression(tierFact, 2)).toBe(
        "CASE WHEN JSON_TYPE(JSON_EXTRACT(`meta`, '$.counsellingTier')) = 'NULL' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(`meta`, '$.counsellingTier')) END AS `f_2`",
      );

      expect(buildJsonExtractExpression(verifiedFact, 3)).toBe(
        "`is_verified` AS `f_3`",
      );
    });
  });

  describe("TS normalization", () => {
    test("unwrapPolymorphicAnswer handles objects, JSON strings, double-encoded JSON, bare strings, arrays, and missing answer", () => {
      expect(
        unwrapPolymorphicAnswer({
          answer: "AI",
          question: "What is your 1-year goal?",
        }),
      ).toBe("AI");

      expect(
        unwrapPolymorphicAnswer(
          '{"answer":"AI","question":"What is your 1-year goal?"}',
        ),
      ).toBe("AI");

      expect(
        unwrapPolymorphicAnswer(
          JSON.stringify(JSON.stringify({ answer: "AI", question: "Goal?" })),
        ),
      ).toBe("AI");

      expect(unwrapPolymorphicAnswer("AI")).toBe("AI");
      expect(
        unwrapPolymorphicAnswer({ answer: ["A", "B"], question: "Skills" }),
      ).toEqual(["A", "B"]);
      expect(
        unwrapPolymorphicAnswer({ answer: null, question: "Goal?" }),
      ).toBeNull();
      expect(unwrapPolymorphicAnswer({ question: "Only question" })).toBeNull();
      expect(unwrapPolymorphicAnswer(["A", "B"])).toEqual(["A", "B"]);
    });

    test("normalizeFactValue handles polymorphicAnswerObject edge cases including { answer: '' }", () => {
      const catalog = makeTestCatalog();
      const goalFact = catalog.facts["db.profile.signupGoal"];
      const tracksFact = catalog.facts["db.profile.tracks"];
      if (!goalFact || !tracksFact) throw new Error("Missing test fixtures");

      const polyTracksFact = {
        ...tracksFact,
        extractorMode: "polymorphicAnswerObject" as const,
      };

      expect(
        normalizeFactValue(
          { answer: "AI", question: "Q" },
          goalFact,
          "Asia/Kolkata",
        ),
      ).toBe("AI");
      expect(
        normalizeFactValue(
          '{"answer":"Backend","question":"Q"}',
          goalFact,
          "Asia/Kolkata",
        ),
      ).toBe("Backend");
      expect(normalizeFactValue("AI", goalFact, "Asia/Kolkata")).toBe("AI");
      expect(
        normalizeFactValue(
          { answer: ["A", "B"], question: "Q" },
          polyTracksFact,
          "Asia/Kolkata",
        ),
      ).toEqual(["A", "B"]);
      expect(
        normalizeFactValue(
          { answer: null, question: "Q" },
          goalFact,
          "Asia/Kolkata",
        ),
      ).toBeNull();
      expect(
        normalizeFactValue(
          { answer: "", question: "Q" },
          goalFact,
          "Asia/Kolkata",
        ),
      ).toBeNull();
    });

    test("coerces nullish, booleans, numbers, arrays, dates, strings, and customNormalizers", () => {
      const catalog = makeTestCatalog();
      const tierFact = catalog.facts["db.qualifier.tier"];
      const boolFact = catalog.facts["db.profile.isVerified"];
      const numFact = catalog.facts["db.profile.score"];
      const arrFact = catalog.facts["db.profile.tracks"];
      const dateFact = catalog.facts["db.qualifier.slotAt"];
      if (!tierFact || !boolFact || !numFact || !arrFact || !dateFact) {
        throw new Error("Missing test fixtures");
      }

      // Nullish coercions
      for (const nullish of [null, undefined, "", "   ", "null", '"null"']) {
        expect(normalizeFactValue(nullish, tierFact)).toBeNull();
        expect(normalizeFactValue(nullish, boolFact)).toBeNull();
        expect(normalizeFactValue(nullish, numFact)).toBeNull();
        expect(normalizeFactValue(nullish, arrFact)).toBeNull();
        expect(normalizeFactValue(nullish, dateFact)).toBeNull();
      }

      // Booleans
      for (const truthy of [
        true,
        "true",
        "TRUE",
        "True",
        1,
        "1",
        Buffer.from([1]),
        new Uint8Array([1]),
      ]) {
        expect(normalizeFactValue(truthy, boolFact)).toBe(true);
      }
      for (const falsy of [
        false,
        "false",
        "FALSE",
        "False",
        0,
        "0",
        Buffer.from([0]),
        new Uint8Array([0]),
      ]) {
        expect(normalizeFactValue(falsy, boolFact)).toBe(false);
      }
      for (const invalidBool of [
        "yes",
        2,
        Buffer.from([2]),
        Buffer.from([1, 0]),
        {},
      ]) {
        expect(normalizeFactValue(invalidBool, boolFact)).toBeNull();
      }

      // Numbers
      expect(normalizeFactValue(85, numFact)).toBe(85);
      expect(normalizeFactValue("85", numFact)).toBe(85);
      expect(normalizeFactValue("0", numFact)).toBe(0);
      expect(normalizeFactValue(0, numFact)).toBe(0);
      expect(normalizeFactValue(99n, numFact)).toBe(99);
      expect(normalizeFactValue("", numFact)).toBeNull();
      expect(normalizeFactValue("   ", numFact)).toBeNull();
      expect(normalizeFactValue("abc", numFact)).toBeNull();
      expect(normalizeFactValue(Number.NaN, numFact)).toBeNull();
      expect(normalizeFactValue(Number.POSITIVE_INFINITY, numFact)).toBeNull();
      expect(normalizeFactValue(true, numFact)).toBeNull();

      // Arrays
      expect(normalizeFactValue(["a", null, undefined, "b"], arrFact)).toEqual([
        "a",
        "b",
      ]);
      expect(normalizeFactValue('["a","b"]', arrFact)).toEqual(["a", "b"]);
      expect(normalizeFactValue([], arrFact)).toEqual([]);
      expect(normalizeFactValue("[]", arrFact)).toEqual([]);
      expect(normalizeFactValue("single", arrFact)).toEqual(["single"]);

      // Dates
      expect(
        normalizeFactValue("2026-12-10 15:00:00", dateFact, "Asia/Kolkata"),
      ).toBe("2026-12-10T09:30:00.000Z");

      // String / Enum scalar primitives
      expect(normalizeFactValue(42, tierFact)).toBe("42");
      expect(normalizeFactValue("TIER_1", tierFact)).toBe("TIER_1");

      // Custom normalizer takes precedence
      expect(
        normalizeFactValue("raw-custom", tierFact, "UTC", {
          [tierFact.id]: (raw) => `CUSTOM:${String(raw)}`,
        }),
      ).toBe("CUSTOM:raw-custom");
    });
  });
});
