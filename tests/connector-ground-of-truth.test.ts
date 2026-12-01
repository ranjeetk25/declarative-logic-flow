import { describe, expect, test } from "bun:test";
import {
  MemoryStorageAdapter,
  createDynamicLogicRunner,
  createFetchHandler,
  createLogicRunner,
} from "../src/connector";
import { defineFactCatalog } from "../src/core/catalog";
import { createLogicDocument } from "../src/core/manifest";
import { LogicMetrics } from "../src/core/observability";

const catalog = defineFactCatalog({
  version: "1",
  defaultTimezone: "UTC",
  sources: {},
  facts: {},
});
const document = createLogicDocument({
  id: "example",
  name: "Example",
  factCatalogVersion: "1",
  logic: {
    initialState: "done",
    variables: { db: [], req: [] },
    states: {
      done: { kind: "terminal", exitPort: "ok", output: { approved: true } },
    },
  },
});

describe("ground of truth connector", () => {
  test("reports shadow divergence without changing the authoritative decision", async () => {
    const storage = new MemoryStorageAdapter([document], { catalog });
    const active = await storage.getRelease(document.id);
    const draft = await storage.saveDraft(
      document.id,
      createLogicDocument({
        id: document.id,
        name: document.name,
        factCatalogVersion: catalog.version,
        logic: {
          ...document.logic,
          states: {
            done: {
              kind: "terminal",
              exitPort: "ok",
              output: { approved: false },
            },
          },
        },
      }),
      { actor: "author" },
    );
    const candidate = await storage.publishVersion(document.id, {
      actor: "author",
      expectedDraftHash: draft.draftHash,
    });
    await storage.activateVersion(document.id, candidate.version, {
      actor: "releaser",
      reason: "stage candidate",
      expectedActiveVersion: active?.activeVersion,
    });
    await storage.setRuntimeMode(document.id, "shadow", {
      actor: "releaser",
      reason: "compare candidate",
    });
    const runner = createDynamicLogicRunner({
      catalog,
      storage,
      executionAuditStore: storage,
      verifyContractOnInit: false,
      bindings: [
        {
          flowId: document.id,
          bindings: ["test"],
          fallbackBehavior: "builtin",
          builtinDocument: document,
        },
      ],
    });
    const result = await runner.execute(document.id, {});
    expect(result.outcome).toEqual({ approved: true });
    const shadow = (await storage.listExecutions(document.id)).find(
      ({ mode }) => mode === "shadow",
    );
    expect(shadow).toMatchObject({
      shadowMatch: false,
      outcome: { approved: false },
      version: candidate.version,
    });
    expect(
      (await runner.getActiveStatus(document.id))?.shadowParitySummary,
    ).toMatchObject({ comparedCount: 1, matchRatePct: 0 });
    runner.dispose();
  });

  test("records correlated traces and metrics without exposing runtime inputs", async () => {
    const metrics = new LogicMetrics();
    const receipts: unknown[] = [];
    const runner = createLogicRunner({
      document,
      catalog,
      metrics,
      verifyContractOnInit: false,
      executionAuditStore: {
        async recordExecution(value) {
          receipts.push(value);
        },
        async listExecutions() {
          return [];
        },
      },
    });
    const result = await runner.execute({
      traceId: "12345678901234567890123456789012",
      entityIds: { id: "private-entity" },
    });
    expect(result.observability?.traceId).toBe(
      "12345678901234567890123456789012",
    );
    expect(result.observability?.spans.map((s) => s.name)).toContain(
      "logic.run",
    );
    expect(JSON.stringify(receipts)).not.toContain("private-entity");
    expect(
      metrics
        .snapshot()
        .some((sample) => sample.name === "logic_flow_executions_total"),
    ).toBe(true);
  });

  test("defaults management routes to closed and enforces capability levels", async () => {
    const storage = new MemoryStorageAdapter([document]);
    const closed = createFetchHandler({ catalog, storage });
    expect((await closed(new Request("http://localhost/metrics"))).status).toBe(
      403,
    );
    const viewer = createFetchHandler({
      catalog,
      storage,
      authenticate: () => ({ actor: "viewer", capability: "viewer" }),
    });
    expect(
      (await viewer(new Request("http://localhost/metrics?format=prometheus")))
        .status,
    ).toBe(200);
    expect(
      (await viewer(new Request("http://localhost/flows/example/executions")))
        .status,
    ).toBe(403);
    expect(
      (
        await viewer(
          new Request("http://localhost/flows/example/execute", {
            method: "POST",
            body: "{}",
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await viewer(
          new Request("http://localhost/flows/example/dry-run", {
            method: "POST",
            body: JSON.stringify({
              entityIds: { id: "123" },
              overrideDbSnapshot: {},
            }),
          }),
        )
      ).status,
    ).toBe(400);
  });

  test("phase-three timeouts are typed and effects receive deterministic keys", async () => {
    const withEffect = createLogicDocument({
      id: "effects",
      name: "Effects",
      factCatalogVersion: "1",
      logic: {
        initialState: "done",
        variables: { db: [], req: [] },
        states: {
          done: {
            kind: "terminal",
            exitPort: "ok",
            effects: [{ type: "notify" }],
          },
        },
      },
    });
    const seen: string[] = [];
    const runner = createLogicRunner({
      document: withEffect,
      catalog,
      verifyContractOnInit: false,
      executionPolicy: { timeoutMs: { executeEffects: 5 } },
      effectExecutor: {
        async execute(effects) {
          seen.push(effects[0]?.idempotencyKey ?? "");
          await new Promise(() => {});
        },
      },
    });
    const result = await runner.execute({
      traceId: "12345678901234567890123456789012",
    });
    expect(result.cause).toEqual({
      kind: "Timeout",
      phase: "executeEffects",
      timeoutMs: 5,
    });
    expect(seen).toEqual(["12345678901234567890123456789012:0:notify"]);
  });
});
