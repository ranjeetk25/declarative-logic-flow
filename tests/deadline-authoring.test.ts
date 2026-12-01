import { expect, test } from "bun:test";
import dayjs from "dayjs";
import timezone from "dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import { z } from "zod";
import {
  Redacted,
  addCalendarDays,
  createLogicDocument,
  defineFactCatalog,
  evaluateCondition,
  evaluateDerivedExpr,
  evaluateFlow,
  evaluateFlowWithOutput,
  inferFlowInputs,
  parseToEpochMs,
} from "../src/core";
import { normalizeFactValue } from "../src/mysql/normalizer";
import { DerivedExprSchema, LogicDocumentSchema } from "../src/schema";

dayjs.extend(utc);
dayjs.extend(timezone);

const ist = "Asia/Kolkata";
const expr = (input: unknown) => DerivedExprSchema.parse(input);

test("date facts can opt into Day.js string parsing while retaining instant inputs", () => {
  const anchor = "2026-12-01T12:00:00+05:30";
  expect(parseToEpochMs(anchor, ist)).toBe(Date.parse(anchor));
  expect(parseToEpochMs(anchor, ist, "ignore")).toBe(Date.parse(anchor));
  for (const input of [
    anchor,
    "2026-12-01T12:00:00.123Z",
    "2026-12-01 12:00:00",
    "2026-12-01T02:00:00+05:30",
  ]) {
    expect(parseToEpochMs(input, ist, "dayjs")).toBe(
      dayjs.tz(input, ist).valueOf(),
    );
  }
  expect(parseToEpochMs("not-a-date", ist, "dayjs")).toBeNull();
  expect(parseToEpochMs(new Date(anchor), ist, "dayjs")).toBe(
    Date.parse(anchor),
  );

  const compatibilityCatalog = defineFactCatalog({
    version: "1",
    sources: {},
    facts: {
      "req.anchor": {
        namespace: "req",
        label: "Legacy deadline",
        valueType: "date",
        storedTimezone: ist,
        offsetPolicy: "dayjs",
      },
    },
  });
  const ctx = {
    snapshot: { db: {}, req: { anchor: "2026-12-01T02:00:00+05:30" } },
    catalog: compatibilityCatalog,
    timezone: ist,
    nowMs: Date.parse("2026-12-01T12:00:00Z"),
  };
  const dbFact = compatibilityCatalog.facts["req.anchor"];
  if (!dbFact) throw new Error("Missing compatibility date fact");
  expect(normalizeFactValue(anchor, dbFact)).toBe(anchor);
  expect(
    evaluateCondition({ op: "isValid", fact: "req.anchor" }, ctx).passed,
  ).toBe(true);
  expect(
    evaluateCondition(
      { op: "onCalendarDate", fact: "req.anchor", date: "2026-11-30" },
      ctx,
    ).passed,
  ).toBe(true);
  expect(
    evaluateDerivedExpr(
      expr({ kind: "dateDiff", fact: "req.anchor", unit: "calendarDays" }),
      ctx,
    ),
  ).toBe(1);
});

test("weekday expressions can pick the second Friday strictly after an IST anchor", () => {
  const friday = expr({
    kind: "nextWeekday",
    fact: "req.anchor",
    weekday: 5,
    occurrence: 2,
    endOfDay: true,
  });
  for (const [anchor, expected] of [
    ["2026-12-03T19:00:00Z", "2026-12-18T18:29:59.999Z"],
    ["2026-12-05T00:00:00Z", "2026-12-18T18:29:59.999Z"],
    ["not-a-date", null],
  ] as const) {
    expect(
      evaluateDerivedExpr(friday, {
        snapshot: { db: {}, req: { anchor } },
        timezone: ist,
        nowMs: 0,
      }),
    ).toBe(expected);
  }

  const flow = createLogicDocument({
    id: "bundled-weekday",
    name: "Bundled weekday deadline",
    factCatalogVersion: "1",
    timezone: ist,
    logic: {
      initialState: "calculate",
      states: {
        calculate: {
          kind: "compute",
          assignments: [{ id: "friday", key: "friday", expr: friday }],
          next: "choose",
        },
        choose: {
          kind: "branch",
          rules: [
            {
              id: "bundled",
              when: { op: "truthy", fact: "derived.friday" },
              outputExpressions: {
                deadline: { kind: "fact", fact: "derived.friday" },
              },
              target: "done",
            },
          ],
          defaultTarget: "done",
          defaultOutput: { deadline: "fallback" },
        },
        done: { kind: "terminal", exitPort: "done" },
      },
    },
  });
  expect(LogicDocumentSchema.safeParse(flow).success).toBe(true);
  expect(inferFlowInputs(flow).req).toEqual(["req.anchor"]);
  for (const [anchor, deadline] of [
    ["2026-12-03T19:00:00Z", "2026-12-18T18:29:59.999Z"],
    ["not-a-date", "fallback"],
  ]) {
    const result = evaluateFlow(flow, {
      snapshot: { db: {}, req: { anchor } },
      clock: { nowIso: "2026-12-01T00:00:00Z" },
    });
    expect(result.outcome).toEqual({ deadline });
  }
});

test("date boundaries use the flow timezone and configurable start of week", () => {
  const ctx = {
    snapshot: { db: {}, req: { anchor: "2026-12-01T00:00:00Z" } },
    nowMs: 0,
    timezone: ist,
  };
  for (const [unit, boundary, weekStartsOn, expected] of [
    ["week", "start", 0, "2026-11-28T18:30:00.000Z"],
    ["week", "end", 1, "2026-12-06T18:29:59.999Z"],
    ["month", "start", undefined, "2026-11-30T18:30:00.000Z"],
    ["month", "end", undefined, "2026-12-31T18:29:59.999Z"],
  ] as const) {
    expect(
      evaluateDerivedExpr(
        expr({
          kind: "dateBoundary",
          fact: "req.anchor",
          unit,
          boundary,
          weekStartsOn,
        }),
        ctx,
      ),
    ).toBe(expected);
  }
});

test("coalesce modes distinguish nullish from raw falsy before coercion", () => {
  const coalesce = (mode: string | undefined, days: unknown) =>
    evaluateDerivedExpr(
      expr({
        kind: "coalesce",
        mode,
        inputs: [
          { kind: "fact", fact: "req.days" },
          { kind: "const", value: 12 },
        ],
      }),
      { catalog, snapshot: { db: {}, req: { days } }, nowMs: 0, timezone: ist },
    );
  expect(coalesce("falsy", 0)).toBe(12);
  expect(coalesce("falsy", "0")).toBe(0);
  expect(coalesce("falsy", "")).toBe(12);
  expect(coalesce("falsy", false)).toBe(12);
  expect(coalesce("nullish", false)).toBe(false);
  expect(coalesce("nullish", undefined)).toBe(12);
  expect(coalesce("nullish", Number.NaN)).toBeNaN();
  expect(coalesce(undefined, Number.NaN)).toBe(12);
});

const catalog = defineFactCatalog({
  version: "1",
  defaultTimezone: ist,
  sources: {},
  facts: {
    "req.anchor": {
      namespace: "req",
      label: "Anchor",
      valueType: "date",
      storedTimezone: ist,
    },
    "req.days": {
      namespace: "req",
      label: "Days",
      valueType: "number",
      coercion: "numericString",
    },
  },
});
const output = z.object({
  rule: z.enum(["MIT", "FALLBACK"]),
  deadline: z.string().nullable(),
});
const doc = createLogicDocument({
  id: "deadline",
  name: "Deadline",
  factCatalogVersion: "1",
  timezone: ist,
  logic: {
    initialState: "pick",
    states: {
      pick: {
        kind: "branch",
        defaultTarget: "done",
        defaultOutput: { rule: "FALLBACK", deadline: null },
        rules: [
          {
            id: "application-days",
            label: "MIT",
            target: "done",
            when: {
              op: "all",
              conditions: [
                { op: "truthy", fact: "req.anchor" },
                { op: "truthy", fact: "req.days" },
              ],
            },
            output: { rule: "MIT" },
            outputExpressions: {
              deadline: {
                kind: "dateAdd",
                fact: "req.anchor",
                days: { kind: "fact", fact: "req.days" },
                endOfDay: true,
              },
            },
          },
        ],
      },
      done: { kind: "terminal", exitPort: "done" },
    },
  },
});

test("deadline branches preserve raw truthiness and use coerced days for IST date math", () => {
  expect(LogicDocumentSchema.safeParse(doc).success).toBe(true);
  expect(inferFlowInputs(doc).req).toEqual(["req.anchor", "req.days"]);
  expect(doc.logic.variables.req).toEqual(doc.interface.inputs);
  const anchors = [
    undefined,
    null,
    "",
    "not-a-date",
    "2026-11-25 23:30:00",
    "2026-11-30 13:30:00",
  ];
  const offsets = [
    undefined,
    null,
    false,
    Number.NaN,
    0,
    "",
    "0",
    "abc",
    "5",
    -3,
    2.5,
    -2.5,
  ];
  for (const anchor of anchors) {
    for (const days of offsets) {
      const result = evaluateFlowWithOutput(
        doc,
        {
          snapshot: { db: {}, req: { anchor, days } },
          clock: { nowIso: "2026-12-01T00:00:00Z" },
        },
        output,
        catalog,
      );
      if (result.status !== "completed")
        throw new Error("Deadline flow did not complete");
      const rule: "MIT" | "FALLBACK" = result.outcome.rule;
      const parsed =
        anchor && dayjs(anchor).isValid() ? dayjs.tz(anchor, ist) : null;
      const expected =
        parsed?.isValid() && Number.isFinite(Number(days))
          ? parsed.add(Number(days), "day").endOf("day").toISOString()
          : null;
      expect({ rule, deadline: result.outcome.deadline }).toEqual(
        anchor && days
          ? { rule: "MIT", deadline: expected }
          : { rule: "FALLBACK", deadline: null },
      );
    }
  }
});

test("validity is independent of presence and raw truthiness", () => {
  const ctx = {
    catalog,
    nowMs: 0,
    timezone: ist,
    snapshot: { db: {}, req: { days: "abc", anchor: "not-a-date" } },
  };
  for (const fact of ["req.days", "req.anchor"]) {
    expect(evaluateCondition({ op: "truthy", fact }, ctx).passed).toBe(true);
    expect(evaluateCondition({ op: "isValid", fact }, ctx).passed).toBe(false);
  }
  const numericZero = { ...ctx, snapshot: { db: {}, req: { days: "0" } } };
  expect(
    evaluateCondition({ op: "truthy", fact: "req.days" }, numericZero).passed,
  ).toBe(true);
  expect(
    evaluateCondition({ op: "isValid", fact: "req.days" }, numericZero).passed,
  ).toBe(true);
  expect(
    evaluateCondition({ op: "eq", fact: "req.days", value: 0 }, numericZero)
      .passed,
  ).toBe(true);
});

test("computed dates cross DST as calendar days and preserve sensitivity", () => {
  const start = Date.parse("2026-03-07T17:00:00.123Z");
  expect(addCalendarDays(start, 1, "America/New_York")).toBe(
    "2026-03-08T16:00:00.123Z",
  );
  expect(addCalendarDays(start, 1, "America/New_York", true)).toBe(
    "2026-03-09T03:59:59.999Z",
  );
  expect(addCalendarDays(start, 1, "Not/AZone")).toBeNull();
  const result = evaluateFlow(
    doc,
    {
      snapshot: {
        db: {},
        req: { anchor: Redacted.make("2026-11-25"), days: "5" },
      },
      clock: { nowIso: "2026-12-01T00:00:00Z" },
    },
    catalog,
  );
  expect(result.outcome.deadline).toBeInstanceOf(Redacted);
  expect(JSON.stringify(result)).not.toContain("2026-11-25");
  expect(JSON.stringify(result)).not.toContain("2026-11-30");
});
