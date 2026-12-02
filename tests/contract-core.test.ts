import { describe, expect, test } from "bun:test";
import { generateExampleSnapshot } from "../src";
import {
  canonicalizeJson,
  computeLogicHash,
  createLogicDocument,
  defineFactCatalog,
  extractFactManifest,
  matchesRelativeOffset,
  parseSafeJsonPathSegments,
  parseToEpochMs,
  toCalendarDateString,
  validateSafeJsonPath,
} from "../src/core";

describe("shared contract primitives", () => {
  test("SafeJsonPath enforces strict literal subset", () => {
    expect(String(validateSafeJsonPath("$.counsellingTier"))).toBe(
      "$.counsellingTier",
    );
    expect(
      parseSafeJsonPathSegments(
        validateSafeJsonPath("$.intentModel.result.category[0]"),
      ),
    ).toEqual([
      { kind: "key", key: "intentModel" },
      { kind: "key", key: "result" },
      { kind: "key", key: "category" },
      { kind: "index", index: 0 },
    ]);

    expect(() => validateSafeJsonPath("$.*")).toThrow();
    expect(() => validateSafeJsonPath("$..secret")).toThrow();
    expect(() => validateSafeJsonPath("$.a'; DROP TABLE x;--")).toThrow();
  });

  test("RFC 8785 canonicalizer and logicHash ignore UI position changes", () => {
    const logic = {
      initialState: "start",
      variables: { db: ["db.qualifier.counsellingTier"], req: ["req.event"] },
      states: {
        start: {
          kind: "terminal" as const,
          exitPort: "DONE",
          output: { b: 2, a: 1 },
        },
      },
    };
    const docA = createLogicDocument({
      id: "demo",
      name: "Demo",
      factCatalogVersion: "1.0.0",
      logic,
      ui: { positions: { start: { x: 0, y: 0 } } },
    });
    const docB = createLogicDocument({
      id: "demo",
      name: "Demo",
      factCatalogVersion: "1.0.0",
      logic,
      ui: { positions: { start: { x: 420, y: 180 } } },
    });

    expect(docA.contract.logicHash).toBe(docB.contract.logicHash);
    expect(canonicalizeJson({ b: 2, a: 1, c: undefined })).toBe(
      '{"a":1,"b":2}',
    );
  });

  test("extractFactManifest collects all DB, req, derived, and subflow refs", () => {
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
        "db.profile.signup_one_year_goal": {
          namespace: "db",
          label: "One year goal",
          valueType: "string",
          sourceId: "profile",
          column: "meta",
          jsonPath: "$.signup_one_year_goal",
          extractorMode: "polymorphicAnswerObject",
        },
      },
    });

    const doc = createLogicDocument({
      id: "test",
      name: "Test",
      factCatalogVersion: "1.0.0",
      logic: {
        initialState: "check",
        variables: { db: [], req: [] },
        states: {
          check: {
            kind: "branch",
            rules: [
              {
                id: "r1",
                when: {
                  op: "all",
                  conditions: [
                    {
                      op: "eq",
                      fact: "db.profile.signup_one_year_goal",
                      value: "AI",
                    },
                    { op: "eq", fact: "req.paid", value: true },
                  ],
                },
                target: "sub",
              },
            ],
            defaultTarget: "done",
          },
          sub: {
            kind: "subflow",
            flowRef: { flowId: "retest-flow", version: "2" },
            outputRoutes: { OK: "done" },
          },
          done: { kind: "terminal", exitPort: "OK" },
        },
      },
    });

    const manifest = extractFactManifest(doc, catalog);
    expect(manifest.dbFactIds).toEqual(["db.profile.signup_one_year_goal"]);
    expect(manifest.reqFactIds).toEqual(["req.paid"]);
    expect(manifest.unknownFactIds).toEqual(["req.paid"]);
    expect(manifest.subflowRefs).toEqual([
      { flowId: "retest-flow", version: "2" },
    ]);
  });

  test("date math supports negative countdown, same-day, +3..+5 window, and IST wall clock", () => {
    const slotIst = "2026-12-10 15:00:00"; // 2026-12-10 09:30:00Z
    const slotEpoch = parseToEpochMs(slotIst, "Asia/Kolkata");
    expect(slotEpoch).not.toBeNull();
    expect(toCalendarDateString(slotEpoch as number, "Asia/Kolkata")).toBe(
      "2026-12-10",
    );

    // -4 days before slot (Dec 6 IST) matches [-5, -3]
    const dec6 = parseToEpochMs("2026-12-06T10:00:00+05:30") as number;
    expect(
      matchesRelativeOffset({
        nowMs: dec6,
        anchorRaw: slotIst,
        storedTimezone: "Asia/Kolkata",
        evalTimezone: "Asia/Kolkata",
        min: -5,
        max: -3,
        unit: "calendarDays",
      }),
    ).toEqual({ matched: true, offset: -4 });

    // On slot day (Dec 10 IST 00:30 IST = Dec 9 19:00 UTC)
    const dec10Early = parseToEpochMs("2026-12-10T00:30:00+05:30") as number;
    expect(
      matchesRelativeOffset({
        nowMs: dec10Early,
        anchorRaw: slotIst,
        storedTimezone: "Asia/Kolkata",
        evalTimezone: "Asia/Kolkata",
        min: 0,
        max: 0,
        unit: "calendarDays",
      }),
    ).toEqual({ matched: true, offset: 0 });

    // +4 days after slot (Dec 14 IST) matches [+3, +5]
    const dec14 = parseToEpochMs("2026-12-14T12:00:00+05:30") as number;
    expect(
      matchesRelativeOffset({
        nowMs: dec14,
        anchorRaw: slotIst,
        storedTimezone: "Asia/Kolkata",
        evalTimezone: "Asia/Kolkata",
        min: 3,
        max: 5,
        unit: "calendarDays",
      }),
    ).toEqual({ matched: true, offset: 4 });
  });

  test("generateExampleSnapshot defaults clock to Today and seeds from catalog examples, allowedValues, and AST defaults across subflows", () => {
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
        "db.profile.plan": {
          namespace: "db",
          label: "Plan",
          valueType: "enum",
          sourceId: "profile",
          column: "plan",
          allowedValues: [
            { value: "deprecated_v0", label: "Legacy", deprecated: true },
            { value: "pro", label: "Pro" },
          ],
        },
        "db.profile.secretPhone": {
          namespace: "db",
          label: "Phone",
          valueType: "string",
          pii: true,
          example: "+91-9999999999",
          sourceId: "profile",
          column: "phone",
        },
        "req.submittedAt": {
          namespace: "req",
          label: "Submitted at",
          valueType: "date",
          storedTimezone: "Asia/Kolkata",
        },
        "req.seatCount": {
          namespace: "req",
          label: "Seat count",
          valueType: "number",
          example: 5,
        },
        "req.tags": {
          namespace: "req",
          label: "Tags",
          valueType: "string[]",
          example: ["priority", "annual"],
        },
      },
    });

    const child = createLogicDocument({
      id: "seat_child",
      name: "Seat Child",
      factCatalogVersion: catalog.version,
      logic: {
        initialState: "check",
        variables: {
          db: ["db.profile.secretPhone"],
          req: ["req.seatCount", "req.tags"],
        },
        states: {
          check: {
            kind: "branch",
            rules: [
              {
                id: "large_team",
                when: { op: "gte", fact: "req.seatCount", value: 3 },
                target: "done",
              },
            ],
            defaultTarget: "done",
          },
          done: { kind: "terminal", exitPort: "OK" },
        },
      },
    });

    const parent = createLogicDocument({
      id: "quote_master",
      name: "Quote Master",
      factCatalogVersion: catalog.version,
      timezone: "Asia/Kolkata",
      logic: {
        initialState: "check_date",
        variables: {
          db: ["db.profile.plan"],
          req: ["req.submittedAt"],
        },
        states: {
          check_date: {
            kind: "branch",
            rules: [
              {
                id: "recent",
                when: {
                  op: "relativeOffset",
                  fact: "req.submittedAt",
                  min: -7,
                  max: 7,
                  unit: "calendarDays",
                },
                target: "sub",
              },
            ],
            defaultTarget: "sub",
          },
          sub: {
            kind: "subflow",
            flowRef: { flowId: "seat_child" },
            outputRoutes: { OK: "done" },
          },
          done: { kind: "terminal", exitPort: "DONE" },
        },
      },
    });

    const todayBefore = new Date().toISOString().slice(0, 10);
    const { snapshot, clock } = generateExampleSnapshot(parent, catalog, {
      subflows: { seat_child: child },
    });
    const todayAfter = new Date().toISOString().slice(0, 10);

    expect(
      clock.nowIso.slice(0, 10) === todayBefore ||
        clock.nowIso.slice(0, 10) === todayAfter,
    ).toBe(true);
    expect(clock.timezone).toBe("Asia/Kolkata");
    expect(snapshot.db["db.profile.plan"]).toBe("pro");
    expect(snapshot.db["db.profile.secretPhone"]).toBe("[REDACTED]");
    expect(snapshot.req["req.seatCount"]).toBe(5);
    expect(snapshot.req["req.tags"]).toEqual(["priority", "annual"]);
    expect(typeof snapshot.req["req.submittedAt"]).toBe("string");
  });
});
