import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  buildCatalogFactArbitrary,
  buildCatalogSnapshotArbitrary,
  compareFlowParity,
  compareParity,
} from "../src/contract";
import { createLogicDocument, defineFactCatalog } from "../src/core";

const clock = { nowIso: "2026-12-01T12:00:00.000Z", timezone: "Asia/Kolkata" };

describe("function parity", () => {
  test("compares async and sync functions with a fixed clock and counts candidate rule hits", async () => {
    const report = await compareParity({
      clock,
      arbitrary: fc.constant({ value: 1 }),
      seed: 42,
      numRuns: 4,
      reference: async ({ value }, context) => ({
        value,
        date: context.clock.nowIso,
      }),
      candidate: ({ value }, context) => ({
        decision: { date: context.clock.nowIso, value },
        rule: "eligible",
      }),
      compare: async (reference, candidate) =>
        reference.date === candidate.decision.date &&
        reference.value === candidate.decision.value,
      ruleIds: (candidate) => [candidate.rule, candidate.rule],
    });

    expect(report).toMatchObject({ ok: true, seed: 42, numRuns: 4 });
    expect(report.ruleHits).toEqual({ eligible: 4 });
    expect(report.counterexample).toBeNull();
  });

  test("shrinks a mismatch and replays it by seed and path", async () => {
    const options = {
      arbitrary: fc.integer({ min: 0, max: 500 }),
      clock,
      reference: (value: number) => value,
      candidate: (value: number) => (value >= 25 ? value + 1 : value),
      ruleIds: () => ["checked"],
      seed: 42,
      numRuns: 30,
    };
    const report = await compareParity(options);

    expect(report.ok).toBe(false);
    expect(report.numShrinks).toBeGreaterThan(0);
    expect(report.ruleHits).toEqual({ checked: report.numRuns });
    expect(report.counterexample).toEqual({
      input: 25,
      reference: { ok: true, value: 25 },
      candidate: { ok: true, value: 26 },
    });
    if (report.path === null) throw new Error("Expected a replay path.");

    const replay = await compareParity({
      ...options,
      seed: report.seed,
      path: report.path,
    });
    expect(replay.counterexample).toEqual(report.counterexample);
  });

  test("reports exceptions alongside the other implementation's result", async () => {
    const report = await compareParity({
      clock,
      arbitrary: fc.constant("input"),
      reference: () => {
        throw new Error("reference failed");
      },
      candidate: async () => 2,
    });

    expect(report.ok).toBe(false);
    expect(report.counterexample).toEqual({
      input: "input",
      reference: { ok: false, error: new Error("reference failed") },
      candidate: { ok: true, value: 2 },
    });
  });

  test("compares catalog-generated flow snapshots and includes unhit rules", async () => {
    const catalog = defineFactCatalog({
      version: "1.0.0",
      defaultTimezone: "UTC",
      sources: {},
      facts: {
        "req.tier": {
          namespace: "req",
          label: "Tier",
          valueType: "enum",
          allowedValues: [{ value: "vip", label: "VIP" }],
        },
      },
    });
    const document = createLogicDocument({
      id: "parity",
      name: "Parity",
      factCatalogVersion: catalog.version,
      logic: {
        initialState: "route",
        variables: { db: [], req: ["req.tier"] },
        states: {
          route: {
            kind: "branch",
            defaultTarget: "regular",
            rules: [
              {
                id: "vip",
                when: { fact: "req.tier", op: "eq", value: "vip" },
                target: "vip",
              },
              {
                id: "disabled",
                enabled: false,
                when: { fact: "req.tier", op: "eq", value: "vip" },
                target: "vip",
              },
            ],
          },
          regular: {
            kind: "terminal",
            exitPort: "DONE",
            output: { vip: false },
          },
          vip: { kind: "terminal", exitPort: "DONE", output: { vip: true } },
        },
      },
    });

    const sampledValues = fc.sample(
      buildCatalogFactArbitrary(catalog.facts["req.tier"], ["custom"]),
      { seed: 42, numRuns: 100 },
    );
    expect(sampledValues).toContain("custom");
    const sampledSnapshots = fc.sample(
      buildCatalogSnapshotArbitrary(document, catalog, { anchorClock: clock }),
      { seed: 42, numRuns: 100 },
    );
    expect(
      sampledSnapshots.some((input) => input.req["req.tier"] === "vip"),
    ).toBe(true);

    const report = await compareFlowParity({
      document,
      catalog,
      clock,
      seed: 42,
      numRuns: 100,
      reference: (input) => ({ vip: input.req["req.tier"] === "vip" }),
    });

    expect(report.ok).toBe(true);
    expect(report.ruleHits.vip).toBeGreaterThan(0);
    expect(report.ruleHits.disabled).toBe(0);
  });
});
