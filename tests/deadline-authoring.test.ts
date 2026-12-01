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
  evaluateFlow,
  evaluateFlowWithOutput,
  inferFlowInputs,
} from "../src/core";
import { LogicDocumentSchema } from "../src/schema";

dayjs.extend(utc);
dayjs.extend(timezone);

const ist = "Asia/Kolkata";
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
