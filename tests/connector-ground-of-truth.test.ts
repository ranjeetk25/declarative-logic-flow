import { describe, expect, test } from "bun:test";
import {
  MemoryStorageAdapter,
  createDynamicLogicRunner,
  createExpressRouter,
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
      (await viewer(new Request("http://localhost/flows/example/qa-pack")))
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

  test("compatibility routes need authorization and use trusted live execution context", async () => {
    const closed = createFetchHandler({ catalog, document });
    const execute = () =>
      new Request("http://localhost/execute", { method: "POST", body: "{}" });
    expect((await closed(execute())).status).toBe(403);
    const trusted = createFetchHandler({
      catalog,
      document,
      authenticate: () => ({ actor: "releaser", capability: "releaser" }),
      resolveLiveExecutionContext(_input, flowId, principal) {
        expect(flowId).toBe(document.id);
        expect(principal.actor).toBe("releaser");
        return { clock: { nowIso: "2026-01-01T12:00:00.000Z" } };
      },
    });
    const response = await trusted(execute());
    expect(response.status).toBe(200);
    expect((await response.json()).trace.clock.nowIso).toBe(
      "2026-01-01T12:00:00.000Z",
    );
  });

  test("managed dry runs and publishing accept stored documents without optional payload fields", async () => {
    const storage = new MemoryStorageAdapter([document]);
    const active = await storage.getRelease(document.id);
    await storage.saveDraft(document.id, document, {
      actor: "author",
      expectedActiveVersion: active?.activeVersion,
    });
    const handler = createFetchHandler({
      catalog,
      storage,
      authenticate: () => ({ actor: "author", capability: "author" }),
    });
    const request = (action: string, body: object) =>
      handler(
        new Request(`http://localhost/flows/${document.id}/${action}`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
      );
    expect((await request("dry-run", { target: "draft" })).status).toBe(200);
    expect((await request("publish", {})).status).toBe(200);
  });

  test("enforces raw request limits on both HTTP adapters", async () => {
    const config = {
      catalog,
      document,
      authorize: () => true,
      maxRequestBytes: 24,
    };
    const body = JSON.stringify({ req: { name: "Example" } });
    const fetch = createFetchHandler(config);
    const response = await fetch(
      new Request("http://localhost/dry-run", { method: "POST", body }),
    );
    expect(response.status).toBe(413);
    const express = createExpressRouter(config);
    const callbacks = new Map<string, (chunk?: unknown) => void>();
    const res = { statusCode: 0 };
    const request = express(
      {
        method: "POST",
        path: "/dry-run",
        on: (event, next) => {
          callbacks.set(event, next);
        },
      },
      res,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(callbacks.has("data")).toBe(true);
    callbacks.get("data")?.(body.slice(0, 12));
    callbacks.get("data")?.(body.slice(12));
    callbacks.get("end")?.();
    await request;
    expect(res.statusCode).toBe(413);
  });

  test("records individual receipts in a shared trace", async () => {
    const storage = new MemoryStorageAdapter([document]);
    const runner = createLogicRunner({
      catalog,
      document,
      executionAuditStore: storage,
    });
    const traceId = "12345678901234567890123456789012";
    await runner.execute({ traceId, dryRun: true });
    await runner.execute({ traceId });
    const receipts = await storage.listExecutions(document.id);
    expect(receipts.map((receipt) => receipt.traceId)).toEqual([
      traceId,
      traceId,
    ]);
    expect(new Set(receipts.map((receipt) => receipt.executionId)).size).toBe(
      2,
    );
  });

  test("phase-three timeouts are typed and effects need stable request keys for HTTP", async () => {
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
    let waitForTimeout = false;
    const runner = createLogicRunner({
      document: withEffect,
      catalog,
      verifyContractOnInit: false,
      executionPolicy: { timeoutMs: { executeEffects: 5 } },
      effectExecutor: {
        async execute(effects) {
          seen.push(effects[0]?.idempotencyKey ?? "");
          if (waitForTimeout) await new Promise(() => {});
        },
      },
    });
    const result = await runner.execute({
      traceId: "12345678901234567890123456789012",
      requireEffectIdempotencyKey: true,
    });
    expect(result.cause).toMatchObject({ code: "IDEMPOTENCY_KEY_REQUIRED" });
    expect(seen).toHaveLength(0);
    const request = {
      requireEffectIdempotencyKey: true,
      idempotencyKey: "application-decision-42",
      actor: "worker",
      entityIds: { applicationId: "42" },
    };
    await runner.execute(request);
    await runner.execute(request);
    await runner.execute({ ...request, actor: "other-worker" });
    expect(seen).toHaveLength(3);
    expect(seen[0]).toBe(seen[1]);
    expect(seen[0]).not.toBe(seen[2]);
    expect(seen[0]).toEndWith(":0:notify");
    waitForTimeout = true;
    const timedOut = await runner.execute(request);
    expect(timedOut.cause).toEqual({
      kind: "Timeout",
      phase: "executeEffects",
      timeoutMs: 5,
    });
  });
});
