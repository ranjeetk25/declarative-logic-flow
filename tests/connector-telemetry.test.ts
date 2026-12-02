import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { createLogicRunner } from "../src/connector";
import { defineFactCatalog } from "../src/core/catalog";
import { createLogicDocument } from "../src/core/manifest";
import type { LogicSpan } from "../src/core/observability";
import type { ExecutionReceipt } from "../src/core/ports";

const catalog = defineFactCatalog({
  version: "1",
  defaultTimezone: "UTC",
  sources: {},
  facts: {},
});
function effectFlow(...effectTypes: string[]) {
  return createLogicDocument({
    id: "telemetry",
    name: "Telemetry",
    factCatalogVersion: "1",
    logic: {
      initialState: "done",
      variables: { db: [], req: [] },
      states: {
        done: {
          kind: "terminal",
          exitPort: "ok",
          output: { approved: true },
          effects: effectTypes.map((type) => ({ type })),
        },
      },
    },
  });
}

test("exports completed spans with request correlation and records public outcome", async () => {
  const exports: LogicSpan[][] = [];
  const receipts: ExecutionReceipt[] = [];
  const runner = createLogicRunner({
    document: effectFlow("notify"),
    catalog,
    verifyContractOnInit: false,
    spanExporter: {
      export(spans) {
        exports.push([...spans]);
      },
    },
    effectExecutor: { async execute() {} },
    executionAuditStore: {
      async recordExecution(receipt) {
        receipts.push(receipt);
      },
      async listExecutions() {
        return [];
      },
    },
  });
  const clock = {
    nowIso: "2026-11-28T23:45:00.000Z",
    timezone: "America/Toronto",
  };
  const result = await runner.execute({
    requestId: "request-123",
    traceId: "12345678901234567890123456789012",
    clock,
  });
  expect(result.status).not.toBe("error");
  expect(exports).toHaveLength(1);
  const [spans] = exports;
  assert.ok(spans);
  const root = spans.find((span) => span.name === "logic.run");
  const phase = spans.find(
    (span) => span.name === "logic.phase3.executeEffects",
  );
  const effect = spans.find((span) => span.name === "logic.effect.notify");
  assert.ok(root && phase && effect);
  expect(root.attributes.requestId).toBe("request-123");
  expect(phase.parentSpanId).toBe(root.spanId);
  expect(effect.parentSpanId).toBe(phase.spanId);
  expect(
    spans.every(
      (span) => span.traceId === root.traceId && span.durationMs >= 0,
    ),
  ).toBe(true);
  expect(receipts).toHaveLength(1);
  expect(receipts[0]?.outcome).toEqual({ approved: true });
  expect(result.trace.clock).toEqual(clock);
  expect(receipts[0]?.trace?.clock).toEqual(result.trace.clock);
});

test("phase 3 aborts pending effects and stops dispatching after the deadline", async () => {
  const started: string[] = [];
  const runner = createLogicRunner({
    document: effectFlow("first", "blocked", "last"),
    catalog,
    verifyContractOnInit: false,
    executionPolicy: {
      effectPolicy: "continue_and_report",
      timeoutMs: { executeEffects: 20 },
    },
    effectExecutor: {
      async execute([effect], { signal }) {
        assert.ok(effect);
        started.push(effect.type);
        if (effect.type === "blocked") {
          assert.ok(signal instanceof AbortSignal);
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        }
      },
    },
  });
  const result = await runner.execute({});
  expect(started).toEqual(["first", "blocked"]);
  expect(result.cause).toEqual({
    kind: "Timeout",
    phase: "executeEffects",
    timeoutMs: 20,
  });
  expect(
    result.observability?.spans.find(
      ({ name }) => name === "logic.effect.blocked",
    )?.status,
  ).toBe("timeout");
});
