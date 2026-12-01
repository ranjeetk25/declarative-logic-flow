import { expect, test } from "bun:test";
import {
  type FactCatalog,
  LogicMetrics,
  Redacted,
  annotateLogs,
  createLogicDocument,
  createLogicLogger,
  createLogicTrace,
  createShareableLogicDocument,
  evaluateCondition,
  evaluateFlow,
  jsonLogger,
  parseTraceparent,
  protectFactSnapshot,
  signLogicPromotionBundle,
  spanEventLogger,
  verifyLogicPromotionBundle,
  withLogSpan,
} from "../src/core";

const catalog: FactCatalog = {
  version: "test",
  defaultTimezone: "UTC",
  sources: {},
  facts: {
    "req.user.email": {
      id: "req.user.email",
      namespace: "req",
      label: "Email",
      valueType: "string",
      sensitivity: "secret",
    },
  },
};

test("derived facts keep source sensitivity through subsequent computations and traces", () => {
  const doc = createLogicDocument({
    id: "derived-sensitivity",
    name: "Derived sensitivity",
    factCatalogVersion: catalog.version,
    logic: {
      initialState: "derive",
      variables: { db: [], req: ["req.user.email"] },
      states: {
        derive: {
          kind: "compute",
          assignments: [
            {
              id: "email",
              key: "email",
              expr: { kind: "fact", fact: "req.user.email" },
            },
            {
              id: "class",
              key: "class",
              expr: {
                kind: "mapValue",
                fact: "derived.email",
                mapping: { "alice@example.com": "selected" },
              },
            },
          ],
          next: "decide",
        },
        decide: {
          kind: "branch",
          rules: [
            {
              id: "matches",
              when: { op: "eq", fact: "derived.class", value: "selected" },
              target: "done",
            },
          ],
          defaultTarget: "other",
        },
        done: { kind: "terminal", exitPort: "DONE" },
        other: { kind: "terminal", exitPort: "OTHER" },
      },
    },
  });
  const result = evaluateFlow(
    doc,
    {
      snapshot: { db: {}, req: { user: { email: "alice@example.com" } } },
      clock: { nowIso: "2026-12-01T00:00:00Z" },
    },
    catalog,
  );
  expect(result.exitPort).toBe("DONE");
  expect(JSON.stringify(result.derivedValues)).not.toContain(
    "alice@example.com",
  );
  expect(JSON.stringify(result.derivedValues)).not.toContain("selected");
  expect(result.trace.steps[1]?.leafTraces?.[0]?.actual).toBe("***");
});

test("sensitive facts remain usable without appearing in traces", () => {
  const snapshot = protectFactSnapshot(
    { db: {}, req: { user: { email: "alice@example.com" } } },
    catalog,
  );
  const result = evaluateCondition(
    { op: "eq", fact: "req.user.email", value: "alice@example.com" },
    { snapshot, nowMs: 0, timezone: "UTC" },
  );
  expect(result.passed).toBe(true);
  expect(result.leafTraces[0]).toMatchObject({
    actual: "***",
    expected: "***",
    passed: true,
  });
  expect(JSON.stringify(snapshot)).toContain("<redacted>");
  expect(JSON.stringify(result)).not.toContain("alice@example.com");
});

test("traceparent correlates spans, events and logs without serializing secrets", async () => {
  const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  let now = 0;
  const trace = createLogicTrace({ traceparent, now: () => now++ });
  const phase = trace.root.start("logic.phase1.loadFacts");
  const lines: string[] = [];
  const sink = jsonLogger((line) => lines.push(line));
  const logger = createLogicLogger((entry) => {
    sink(entry);
    spanEventLogger(entry);
  }, "debug");
  const scoped = annotateLogs(logger, { entityId: Redacted.make("secret-id") });
  await withLogSpan(scoped, phase, "loadFacts", async (log) => {
    log.log("info", "started");
  });
  phase.end();
  trace.root.end();
  const [root, child] = trace.spans;
  expect(child?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
  expect(child?.parentSpanId).toBe(trace.root.spanId);
  expect(root?.parentSpanId).toBe("00f067aa0ba902b7");
  expect(child?.events).toHaveLength(2);
  expect(JSON.stringify({ lines, spans: trace.spans })).not.toContain(
    "secret-id",
  );
  expect(lines[0]).toContain("<redacted>");
  expect(
    parseTraceparent(traceparent.replace(/-01$/, "-01-extension")),
  ).toBeUndefined();
});

test("metrics group by stable labels and expose cumulative histogram buckets", () => {
  const metrics = new LogicMetrics();
  const counter = metrics.counter("logic_flow_executions_total");
  counter.increment({ version: "1", flowId: 'flow"1' });
  counter.increment({ flowId: 'flow"1', version: "1" });
  const histogram = metrics.histogram("logic_flow_duration_ms");
  histogram.observe({ flowId: "flow" }, 7);
  histogram.observe({ flowId: "flow" }, 25);
  expect(metrics.snapshot()[0]?.value).toBe(2);
  expect(metrics.toPrometheus()).toContain(
    'logic_flow_duration_ms_bucket{flowId="flow",le="10"} 1',
  );
  expect(metrics.toPrometheus()).toContain(
    'logic_flow_duration_ms_bucket{flowId="flow",le="+Inf"} 2',
  );
  expect(metrics.toPrometheus()).toContain('flowId="flow\\"1"');
});

test("promotion signatures cover metadata and share links omit vectors", async () => {
  const document = createLogicDocument({
    id: "promotion",
    name: "Promotion",
    factCatalogVersion: "test",
    logic: {
      initialState: "end",
      variables: { db: [], req: [] },
      states: { end: { kind: "terminal", exitPort: "end" } },
    },
  });
  const signer = {
    sign: async (digest: string) => `fixture:${digest}`,
    verify: async (digest: string, signature: string) =>
      signature === `fixture:${digest}`,
  };
  const bundle = await signLogicPromotionBundle(document, signer);
  await expect(
    verifyLogicPromotionBundle(bundle, signer),
  ).resolves.toBeUndefined();
  await expect(
    verifyLogicPromotionBundle(
      {
        ...bundle,
        document: { ...document, name: "Tampered" },
      },
      signer,
    ),
  ).rejects.toThrow("integrity");
  const shareable = createShareableLogicDocument(
    {
      ...document,
      contract: {
        ...document.contract,
        conformanceVectors: [
          {
            id: "fixture",
            snapshot: { db: {}, req: { email: "customer@example.com" } },
            clock: { nowIso: "2026-01-01T00:00:00Z" },
            expected: {
              status: "completed",
              finalState: "end",
              exitPort: "end",
              outcome: {},
            },
          },
        ],
      },
    },
    catalog,
  );
  expect(JSON.stringify(shareable)).not.toContain("customer@example.com");
  expect(shareable.contract.logicHash).toBe(document.contract.logicHash);
});
