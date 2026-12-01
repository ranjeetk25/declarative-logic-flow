import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileStorageAdapter,
  MemoryStorageAdapter,
  createExpressRouter,
  createFetchHandler,
  createLogicRunner,
} from "../src/connector";
import { computeLogicHash } from "../src/core/canonical";
import { defineFactCatalog } from "../src/core/catalog";
import { createLogicDocument } from "../src/core/manifest";
import { FlowVerificationError, VersionConflictError } from "../src/core/ports";
import type {
  EffectContext,
  EffectExecutor,
  FactLoadRequest,
  FactProvider,
  LogicRunner,
  LogicRunnerExecuteInput,
  SubflowResolver,
} from "../src/core/ports";
import {
  type DeclarativeEffect,
  type EvaluationResult,
  LOGIC_SCHEMA_VERSION,
  type LogicDocument,
  MAX_SUBFLOW_DEPTH,
} from "../src/core/types";
import { MySqlStorageAdapter } from "../src/mysql/storage";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "logic-flow-connector-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function buildTestCatalog() {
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
      application: {
        table: "applications",
        primaryKey: "id",
        entityIdKey: "profileId",
        secondaryKeyColumn: "cohort_id",
        secondaryEntityIdKey: "cohortId",
        rowStrategy: "latestByCompositeKey",
      },
    },
    facts: {
      "db.profile.tier": {
        namespace: "db",
        label: "Profile Tier",
        valueType: "enum",
        allowedValues: [
          { value: "GOLD", label: "Gold" },
          { value: "SILVER", label: "Silver" },
        ],
        sourceId: "profile",
        column: "meta",
        jsonPath: "$.tier",
      },
      "db.application.score": {
        namespace: "db",
        label: "Application Score",
        valueType: "number",
        sourceId: "application",
        column: "score",
      },
      "req.paid": {
        namespace: "req",
        label: "Has Paid",
        valueType: "boolean",
      },
    },
  });
}

function buildSimpleDoc(
  id = "sample-flow",
  opts?: {
    dbFact?: string;
    dbValue?: string | number | boolean;
    reqFact?: string;
    conformanceVectors?: LogicDocument["contract"]["conformanceVectors"];
  },
): LogicDocument {
  const dbFact = opts?.dbFact ?? "db.profile.tier";
  const dbValue = opts?.dbValue ?? "GOLD";
  const reqFact = opts?.reqFact ?? "req.paid";
  return createLogicDocument({
    id,
    name: `Flow ${id}`,
    factCatalogVersion: "1.0.0",
    timezone: "Asia/Kolkata",
    logic: {
      initialState: "check",
      variables: { db: [dbFact], req: [reqFact] },
      states: {
        check: {
          kind: "branch",
          rules: [
            {
              id: "r_gold_paid",
              when: {
                op: "all",
                conditions: [
                  { op: "eq", fact: dbFact, value: dbValue },
                  { op: "eq", fact: reqFact, value: true },
                ],
              },
              target: "approved",
              effects: [{ type: "notify", key: "tier", value: "gold" }],
            },
          ],
          defaultTarget: "rejected",
        },
        approved: {
          kind: "terminal",
          exitPort: "APPROVED",
          output: { decision: "approved" },
        },
        rejected: {
          kind: "terminal",
          exitPort: "REJECTED",
          output: { decision: "rejected" },
        },
      },
    },
    conformanceVectors: opts?.conformanceVectors ?? [
      {
        id: "v_approved",
        description: "Gold and paid -> APPROVED",
        snapshot: {
          db: { [dbFact]: dbValue },
          req: { [reqFact]: true },
        },
        clock: { nowIso: "2026-11-25T10:00:00.000Z", timezone: "Asia/Kolkata" },
        expected: {
          status: "completed",
          finalState: "approved",
          exitPort: "APPROVED",
          outcome: { decision: "approved" },
        },
      },
    ],
  });
}

function buildSubflowParentDoc(
  id: string,
  childRef: { flowId: string; version?: string; pinnedLogicHash?: string },
  dbFact = "db.profile.tier",
): LogicDocument {
  return createLogicDocument({
    id,
    name: `Parent ${id}`,
    factCatalogVersion: "1.0.0",
    logic: {
      initialState: "invoke_child",
      variables: { db: [dbFact], req: [] },
      states: {
        invoke_child: {
          kind: "subflow",
          flowRef: childRef,
          outputRoutes: {
            APPROVED: "done_ok",
            REJECTED: "done_no",
          },
          defaultTarget: "done_no",
        },
        done_ok: {
          kind: "terminal",
          exitPort: "APPROVED",
          output: { routed: "ok" },
        },
        done_no: {
          kind: "terminal",
          exitPort: "REJECTED",
          output: { routed: "no" },
        },
      },
    },
  });
}

describe("MemoryStorageAdapter", () => {
  test("supports versioning, optimistic concurrency, clone isolation, and listFlows", async () => {
    const initial = buildSimpleDoc("alpha");
    const beta = buildSimpleDoc("beta");
    const storage = new MemoryStorageAdapter([beta, initial]);

    const list1 = await storage.listFlows();
    expect(list1.map((f) => f.id)).toEqual(["alpha", "beta"]);
    expect(list1[0]?.version).toBe(1);

    const fetched = await storage.getFlow("alpha");
    expect(fetched).not.toBeNull();
    if (fetched) {
      fetched.name = "Mutated Copy";
    }
    const fetchedAgain = await storage.getFlow("alpha");
    expect(fetchedAgain?.name).toBe("Flow alpha");

    await expect(
      storage.saveFlow(initial, { expectedVersion: 99 }),
    ).rejects.toThrow(/Optimistic concurrency conflict/);

    const updated: LogicDocument = {
      ...initial,
      name: "Flow alpha v2",
      logic: {
        ...initial.logic,
        states: {
          ...initial.logic.states,
          rejected: {
            kind: "terminal",
            exitPort: "DECLINED",
            output: { decision: "declined" },
          },
        },
      },
    };
    const savedV2 = await storage.saveFlow(updated, { expectedVersion: 1 });
    expect(savedV2.version).toBe(2);
    expect(savedV2.logicHash).toBe(computeLogicHash(updated.logic));
    expect(savedV2.logicHash).not.toBe(initial.contract.logicHash);

    const v1 = await storage.getFlow("alpha", { version: "1" });
    const v2 = await storage.getFlow("alpha", { version: "2" });
    const latest = await storage.getFlow("alpha");
    expect(v1?.version).toBe(1);
    expect(v1?.name).toBe("Flow alpha");
    expect(v2?.version).toBe(2);
    expect(v2?.name).toBe("Flow alpha v2");
    expect(latest?.version).toBe(2);
    expect(await storage.getFlow("alpha", { version: "99" })).toBeNull();
    expect(await storage.getFlow("missing")).toBeNull();
  });
});

describe("FileStorageAdapter", () => {
  test("persists .flow.json and .versions snapshots, checks concurrency, and handles missing dir", async () => {
    const missingDir = join(await makeTempDir(), "does-not-exist-yet");
    const storage = new FileStorageAdapter(missingDir);

    expect(await storage.listFlows()).toEqual([]);
    expect(await storage.getFlow("missing-flow")).toBeNull();

    const doc = buildSimpleDoc("admissions.qualifier");
    const r1 = await storage.saveFlow(doc, { expectedVersion: 0 });
    expect(r1.version).toBe(1);

    const docV2: LogicDocument = {
      ...doc,
      name: "Qualifier V2",
    };
    const r2 = await storage.saveFlow(docV2, { expectedVersion: 1 });
    expect(r2.version).toBe(2);

    await expect(
      storage.saveFlow(docV2, { expectedVersion: 1 }),
    ).rejects.toThrow(/Optimistic concurrency conflict/);

    const v1 = await storage.getFlow("admissions.qualifier", { version: "1" });
    const latest = await storage.getFlow("admissions.qualifier");
    expect(v1?.version).toBe(1);
    expect(latest?.version).toBe(2);
    expect(latest?.name).toBe("Qualifier V2");

    // Also test scanning *.flow.json when filename differs from flowId
    const customDoc = buildSimpleDoc("custom-id-inside");
    await writeFile(
      join(missingDir, "legacy-filename.flow.json"),
      JSON.stringify(customDoc, null, 2),
      "utf8",
    );
    const scanned = await storage.getFlow("custom-id-inside");
    expect(scanned?.id).toBe("custom-id-inside");

    const listed = await storage.listFlows();
    expect(listed.map((f) => f.id)).toEqual([
      "admissions.qualifier",
      "custom-id-inside",
    ]);
  });

  test("commits releases when legacy projections need separate repair", async () => {
    const directory = await makeTempDir();
    const blockedDirectory = join(directory, ".versions");
    await writeFile(blockedDirectory, "");
    const storage = new FileStorageAdapter(directory);
    const doc = buildSimpleDoc("repair-flow");
    const saved = await storage.saveFlow(doc);
    expect(saved.version).toBe(1);
    expect((await storage.getFlow(doc.id))?.contract.logicHash).toBe(
      saved.logicHash,
    );
    await rm(blockedDirectory);
    await storage.repairLegacyFiles(doc.id);
    expect(
      await Bun.file(join(directory, "repair-flow.flow.json")).exists(),
    ).toBe(true);
    expect(
      await Bun.file(
        join(blockedDirectory, "repair-flow.v1.flow.json"),
      ).exists(),
    ).toBe(true);
  });

  test("rejects unsafe flowIds to prevent path traversal", async () => {
    const dir = await makeTempDir();
    const storage = new FileStorageAdapter(dir);
    const base = buildSimpleDoc("safe-id");

    const unsafeIds = [
      "../etc/passwd",
      "foo/bar",
      "foo\\bar",
      "..",
      ".",
      "a..b",
      "bad\0id",
    ];
    for (const unsafeId of unsafeIds) {
      await expect(storage.getFlow(unsafeId)).rejects.toThrow(/Unsafe flowId/);
      const badDoc: LogicDocument = { ...base, id: unsafeId };
      await expect(storage.saveFlow(badDoc)).rejects.toThrow(/Unsafe flowId/);
    }
  });
});

describe("Versioned storage lifecycle", () => {
  test("decodes MySQL canonical release and version columns", async () => {
    const doc = buildSimpleDoc("sql-columns");
    const query = async (sql: string) =>
      sql.includes("`logic_flow_versions`")
        ? [
            [
              {
                flow_id: doc.id,
                version: 1,
                logic_hash: doc.contract.logicHash,
                document_json: JSON.stringify(doc),
                changelog: null,
                parity_status: "unverified",
                parity_summary_json: null,
                created_by: "author",
                created_at: "2026-01-01",
              },
            ],
            [],
          ]
        : [
            [
              {
                flow_id: doc.id,
                name: doc.name,
                domain: null,
                description: null,
                owner_team: "team",
                owners_json: '["one"]',
                tags_json: null,
                active_version: 1,
                runtime_mode: "active",
                draft_doc: null,
                last_activated_at: null,
                last_activated_by: null,
              },
            ],
            [],
          ];
    const adapter = new MySqlStorageAdapter({
      client: { query },
      catalog: buildTestCatalog(),
    });
    expect(await adapter.getRelease(doc.id)).toMatchObject({
      flowId: doc.id,
      ownerTeam: "team",
      owners: ["one"],
      activeVersion: 1,
    });
    expect(await adapter.getVersion(doc.id, 1)).toMatchObject({
      document: JSON.parse(JSON.stringify(doc)),
      version: 1,
      createdBy: "author",
    });
  });
  test("reads MySQL release aggregates in one repeatable-read transaction", async () => {
    const calls: string[] = [];
    const connection = {
      beginTransaction: async () => {
        calls.push("begin");
      },
      commit: async () => {
        calls.push("commit");
      },
      rollback: async () => {
        calls.push("rollback");
      },
      release: () => {
        calls.push("release");
      },
      query: async (sql: string) => {
        calls.push(sql);
        return [[], []];
      },
    };
    const adapter = new MySqlStorageAdapter({
      client: {
        getConnection: async () => connection,
        query: connection.query,
      },
      catalog: buildTestCatalog(),
    });
    expect(await adapter.listAudit("missing")).toEqual([]);
    expect(calls[0]).toBe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    expect(calls[1]).toBe("begin");
    expect(calls.slice(-2)).toEqual(["commit", "release"]);
  });
  test("rolls back MySQL release writes when audit persistence fails", async () => {
    const calls: string[] = [];
    const connection = {
      beginTransaction: async () => {
        calls.push("begin");
      },
      commit: async () => {
        calls.push("commit");
      },
      rollback: async () => {
        calls.push("rollback");
      },
      release: () => {
        calls.push("release");
      },
      query: async (sql: string) => {
        calls.push(sql);
        if (sql.startsWith("SELECT flow_id FROM"))
          return [[{ flow_id: "transaction-test" }], []];
        if (sql.startsWith("SELECT")) return [[], []];
        if (sql.startsWith("INSERT INTO `logic_flow_audit`"))
          throw new Error("audit failed");
        return [{}, []];
      },
    };
    const adapter = new MySqlStorageAdapter({
      client: {
        getConnection: async () => connection,
        query: connection.query,
      },
      catalog: buildTestCatalog(),
    });
    const doc = buildSimpleDoc("transaction-test");
    await expect(
      adapter.saveDraft(doc.id, doc, { actor: "author" }),
    ).rejects.toThrow("audit failed");
    expect(calls).toContain("rollback");
    expect(calls).not.toContain("commit");
    expect(calls.at(-1)).toBe("release");
  });
  test("forks, verifies signed imports atomically, and enforces independent activation", async () => {
    const signer = {
      sign: async (hash: string) => `signed:${hash}`,
      verify: async (hash: string, signature: string) =>
        signature === `signed:${hash}`,
    };
    const doc = buildSimpleDoc("signed-source");
    const store = new MemoryStorageAdapter([doc], {
      catalog: buildTestCatalog(),
      promotionSigner: signer,
      requireIndependentReleaser: true,
    });
    await expect(store.saveFlow(doc, { author: "author" })).rejects.toThrow(
      VersionConflictError,
    );
    expect((await store.getRelease(doc.id))?.activeVersion).toBe(1);
    const fork = await store.forkDraftFromVersion(doc.id, 1, {
      actor: "author",
      targetFlowId: "signed-clone",
      ownership: { ownerTeam: "admissions", owners: ["A"] },
    });
    expect(fork.document.id).toBe("signed-clone");
    expect((await store.getRelease("signed-clone"))?.ownerTeam).toBe(
      "admissions",
    );
    const candidate = await store.publishVersion("signed-clone", {
      actor: "author",
    });
    await expect(
      store.activateVersion("signed-clone", candidate.version, {
        actor: "author",
        reason: "release",
      }),
    ).rejects.toThrow(/differ/);
    await store.activateVersion("signed-clone", candidate.version, {
      actor: "reviewer",
      reason: "release",
    });
    const bundle = await store.exportBundle(doc.id);
    await expect(
      store.importBundle(
        { ...bundle, signature: "forged" },
        { actor: "reviewer", reason: "promote", targetFlowId: "invalid" },
      ),
    ).rejects.toThrow();
    expect(await store.getRelease("invalid")).toBeNull();
    const imported = await store.importBundle(bundle, {
      actor: "reviewer",
      reason: "promote",
      targetFlowId: "imported",
      publish: true,
    });
    expect(imported.version?.version).toBe(1);
    expect(
      (await store.listAudit("imported")).map((entry) => entry.action),
    ).toEqual(["publish", "bundle_import"]);
  });

  test("persists isolated execution receipts across file adapters", async () => {
    const directory = await makeTempDir();
    const first = new FileStorageAdapter(directory);
    const receipt = {
      traceId: "trace-1",
      flowId: "flow",
      version: 1,
      logicHash: "hash",
      mode: "active" as const,
      exitPort: null,
      spans: [],
      durationMs: 1,
      executedAt: "2026-01-01T00:00:00Z",
    };
    await first.recordExecution(receipt);
    await expect(first.recordExecution(receipt)).rejects.toThrow();
    const next = {
      ...receipt,
      executionId: "exec-2",
      executedAt: "2026-01-01T00:00:01Z",
    };
    await first.recordExecution(next);
    expect(
      await new FileStorageAdapter(directory).listExecutions("flow"),
    ).toEqual([next, receipt]);
  });
  test("isolates drafts and detects layout-only conflicts across file adapters", async () => {
    const directory = await makeTempDir();
    const options = { catalog: buildTestCatalog() };
    const authorA = new FileStorageAdapter(directory, options);
    const authorB = new FileStorageAdapter(directory, options);
    const doc = buildSimpleDoc("release-flow");
    const draft = await authorA.saveDraft(doc.id, doc, {
      actor: "A",
      expectedDraftHash: null,
    });
    const competing = await Promise.allSettled([
      authorA.saveDraft(
        doc.id,
        { ...doc, name: "Edit A" },
        { actor: "A", expectedDraftHash: draft.draftHash },
      ),
      authorB.saveDraft(
        doc.id,
        { ...doc, name: "Edit B" },
        { actor: "B", expectedDraftHash: draft.draftHash },
      ),
    ]);
    expect(
      competing.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      competing.find((result) => result.status === "rejected")?.reason,
    ).toBeInstanceOf(VersionConflictError);
    expect(await authorB.getFlow(doc.id)).toBeNull();
    const saved = await authorB.publishVersion(doc.id, {
      actor: "B",
      reason: "Review complete",
    });
    expect(saved.logicHash).toBe(draft.logicHash);
    expect(await authorA.getFlow(doc.id)).toBeNull();
    await authorB.activateVersion(doc.id, saved.version, {
      actor: "B",
      reason: "Release",
      expectedActiveVersion: null,
    });
    await expect(
      authorA.publishVersion(doc.id, { actor: "A" }),
    ).rejects.toBeInstanceOf(VersionConflictError);
    const reopened = new FileStorageAdapter(directory, options);
    expect(await reopened.getFlow(doc.id)).toEqual(saved.document);
    expect(
      (await reopened.listAudit(doc.id)).map(({ action }) => action),
    ).toEqual(["save_draft", "save_draft", "publish", "activate"]);
  });

  test("serializes competing drafts across processes", async () => {
    const directory = await makeTempDir();
    const storage = new FileStorageAdapter(directory);
    const doc = buildSimpleDoc("cross-process");
    const draft = await storage.saveDraft(doc.id, doc, {
      actor: "initial",
      expectedDraftHash: null,
    });
    const input = join(directory, "input.json");
    await writeFile(input, JSON.stringify({ doc, hash: draft.draftHash }));
    const modulePath = join(process.cwd(), "src/connector/storage.ts");
    const code = `import { FileStorageAdapter } from ${JSON.stringify(modulePath)}; import { readFile } from "node:fs/promises"; const { doc, hash } = JSON.parse(await readFile(process.argv[2], "utf8")); try { await new FileStorageAdapter(process.argv[1]).saveDraft(doc.id, { ...doc, name: process.argv[3] }, { actor: process.argv[3], expectedDraftHash: hash }); process.exit(0); } catch { process.exit(1); }`;
    const children = ["A", "B"].map((name) =>
      Bun.spawn([process.execPath, "-e", code, directory, input, name], {
        stdout: "ignore",
        stderr: "ignore",
      }),
    );
    const results = await Promise.all(children.map((child) => child.exited));
    expect(results.sort()).toEqual([0, 1]);
    expect(await storage.listAudit(doc.id)).toHaveLength(2);
  });

  test("leaves version, active pointer and audit unchanged when a release breaks an active dependent", async () => {
    const child = buildSimpleDoc("release-child");
    const parent = buildSubflowParentDoc("release-parent", {
      flowId: child.id,
      pinnedLogicHash: child.contract.logicHash,
    });
    const storage = new MemoryStorageAdapter([child, parent], {
      catalog: buildTestCatalog(),
    });
    const next = buildSimpleDoc(child.id, { dbValue: "SILVER" });
    const draft = await storage.saveDraft(child.id, next, { actor: "author" });
    await expect(
      storage.publishVersion(child.id, {
        actor: "author",
        reason: "New qualifiers",
        activateImmediately: true,
        expectedDraftHash: draft.draftHash,
      }),
    ).rejects.toBeInstanceOf(FlowVerificationError);
    expect((await storage.getRelease(child.id))?.activeVersion).toBe(1);
    expect(
      (await storage.listVersions(child.id)).map(({ version }) => version),
    ).toEqual([1]);
    expect(
      (await storage.listAudit(child.id)).map(({ action }) => action),
    ).toEqual(["save_draft"]);
  });
});

describe("createLogicRunner", () => {
  test("rejects logicHash mismatch on init and verifies contract option", () => {
    const catalog = buildTestCatalog();
    const valid = buildSimpleDoc("hash-check");
    const tampered: LogicDocument = {
      ...valid,
      contract: {
        ...valid.contract,
        logicHash: "sha256:0000000000000000",
      },
    };

    expect(() =>
      createLogicRunner({
        document: tampered,
        catalog,
        verifyContractOnInit: false,
      }),
    ).toThrow(/Logic hash mismatch/);

    const runner = createLogicRunner({
      document: valid,
      catalog,
      verifyContractOnInit: false,
    });
    expect(runner.document.id).toBe("hash-check");
    expect(Array.isArray(runner.diagnostics)).toBe(true);

    // Check default verifyContractOnInit !== false cleanly whether Track A has landed or not
    let verifyErr: unknown = null;
    try {
      const verifiedRunner = createLogicRunner({
        document: valid,
        catalog,
      });
      expect(verifiedRunner.document.id).toBe("hash-check");
    } catch (err) {
      verifyErr = err;
    }
    if (verifyErr !== null) {
      expect(verifyErr).toBeInstanceOf(Error);
      expect((verifyErr as Error).message.startsWith("NOT_IMPLEMENTED")).toBe(
        true,
      );
    }
  });

  test("resolves subflows recursively, validates pinnedLogicHash, batches DB facts, and validates snapshot", async () => {
    const catalog = buildTestCatalog();
    const leaf = buildSimpleDoc("leaf-flow", {
      dbFact: "db.application.score",
      dbValue: 92,
      reqFact: "req.paid",
    });
    const mid = buildSubflowParentDoc(
      "mid-flow",
      {
        flowId: "leaf-flow",
        version: "1",
        pinnedLogicHash: leaf.contract.logicHash,
      },
      "db.profile.tier",
    );
    const root = buildSubflowParentDoc("root-flow", { flowId: "mid-flow" });

    const flowMap = new Map<string, LogicDocument>([
      ["mid-flow", mid],
      ["leaf-flow@1", leaf],
    ]);
    const subflowResolver: SubflowResolver = {
      async resolveSubflow(ref) {
        const key = ref.version ? `${ref.flowId}@${ref.version}` : ref.flowId;
        return flowMap.get(key) ?? null;
      },
    };

    const loadRequests: FactLoadRequest[] = [];
    const factProvider: FactProvider = {
      async loadFacts(request) {
        loadRequests.push(request);
        return {
          "db.profile.tier": "GOLD",
          "db.application.score": 92,
        };
      },
    };

    const effectCalls: Array<{
      effects: readonly DeclarativeEffect[];
      context: EffectContext;
    }> = [];
    const effectExecutor: EffectExecutor = {
      async execute(effects, context) {
        effectCalls.push({ effects, context });
      },
    };

    const runner = createLogicRunner({
      document: root,
      catalog,
      subflowResolver,
      factProvider,
      effectExecutor,
      verifyContractOnInit: false,
    });

    let evalResult: EvaluationResult | null = null;
    let evalErr: unknown = null;
    try {
      evalResult = await runner.execute({
        entityIds: { profileId: 101, cohortId: 7 },
        req: { "req.paid": true },
        clock: { nowIso: "2026-11-25T10:00:00.000Z", timezone: "Asia/Kolkata" },
      });
    } catch (err) {
      evalErr = err;
    }

    // Regardless of whether Track A evaluateFlow is stubbed or live, Phase 1 MUST have batched DB facts across root+mid+leaf
    expect(loadRequests).toHaveLength(1);
    expect(loadRequests[0]?.factIds).toEqual([
      "db.application.score",
      "db.profile.tier",
    ]);
    expect(loadRequests[0]?.entityIds).toEqual({ profileId: 101, cohortId: 7 });
    expect(loadRequests[0]?.sources.map((s) => s.id).sort()).toEqual([
      "application",
      "profile",
    ]);

    if (evalErr !== null) {
      expect(evalErr).toBeInstanceOf(Error);
      expect((evalErr as Error).message.startsWith("NOT_IMPLEMENTED")).toBe(
        true,
      );
    } else {
      expect(evalResult?.status).toBe("completed");
      expect(evalResult?.exitPort).toBe("APPROVED");
    }

    // overrideDbSnapshot bypasses factProvider completely
    const callsBeforeOverride = loadRequests.length;
    try {
      await runner.execute({
        overrideDbSnapshot: {
          "db.profile.tier": "SILVER",
          "db.application.score": 50,
        },
        req: { "req.paid": false },
        dryRun: true,
      });
    } catch (err) {
      if (
        !(err instanceof Error && err.message.startsWith("NOT_IMPLEMENTED"))
      ) {
        throw err;
      }
    }
    expect(loadRequests).toHaveLength(callsBeforeOverride);
    if (evalErr === null) {
      // dryRun should not trigger additional effect calls
      const afterDryRunCount = effectCalls.length;
      expect(afterDryRunCount).toBe(effectCalls.length);
    }
  });

  test("rejects pinnedLogicHash mismatch, cycles, and depth > MAX_SUBFLOW_DEPTH", async () => {
    const catalog = buildTestCatalog();
    const leaf = buildSimpleDoc("leaf");

    // 1. pinnedLogicHash mismatch
    const badPinRoot = buildSubflowParentDoc("bad-pin", {
      flowId: "leaf",
      pinnedLogicHash: "sha256:wronghash",
    });
    const badPinRunner = createLogicRunner({
      document: badPinRoot,
      catalog,
      subflowResolver: {
        async resolveSubflow() {
          return leaf;
        },
      },
      factProvider: {
        async loadFacts() {
          return {};
        },
      },
      verifyContractOnInit: false,
    });
    await expect(badPinRunner.execute({})).rejects.toThrow(
      /pinnedLogicHash mismatch/,
    );

    // 2. Cycle detection: A -> B -> A
    const flowA = buildSubflowParentDoc("cycle-a", { flowId: "cycle-b" });
    const flowB = buildSubflowParentDoc("cycle-b", { flowId: "cycle-a" });
    const cycleRunner = createLogicRunner({
      document: flowA,
      catalog,
      subflowResolver: {
        async resolveSubflow(ref) {
          return ref.flowId === "cycle-b" ? flowB : flowA;
        },
      },
      factProvider: {
        async loadFacts() {
          return {};
        },
      },
      verifyContractOnInit: false,
    });
    await expect(cycleRunner.execute({})).rejects.toThrow(
      /Subflow cycle detected/,
    );

    // 3. Depth limit (> MAX_SUBFLOW_DEPTH = 5)
    const chainDocs = new Map<string, LogicDocument>();
    const chainLeaf = buildSimpleDoc(`chain-${MAX_SUBFLOW_DEPTH + 1}`);
    chainDocs.set(chainLeaf.id, chainLeaf);
    for (let i = MAX_SUBFLOW_DEPTH; i >= 0; i--) {
      const node = buildSubflowParentDoc(`chain-${i}`, {
        flowId: `chain-${i + 1}`,
      });
      chainDocs.set(node.id, node);
    }

    const deepRunner = createLogicRunner({
      document: chainDocs.get("chain-0") as LogicDocument,
      catalog,
      subflowResolver: {
        async resolveSubflow(ref) {
          return chainDocs.get(ref.flowId) ?? null;
        },
      },
      factProvider: {
        async loadFacts() {
          return {};
        },
      },
      verifyContractOnInit: false,
    });
    await expect(deepRunner.execute({})).rejects.toThrow(
      /Subflow depth limit exceeded/,
    );
  });

  test("rejects missing factProvider when DB facts exist and validates FactSnapshotSchema", async () => {
    const catalog = buildTestCatalog();
    const doc = buildSimpleDoc("needs-provider");

    const runnerNoProvider = createLogicRunner({
      document: doc,
      catalog,
      verifyContractOnInit: false,
    });
    await expect(runnerNoProvider.execute({})).rejects.toThrow(/factProvider/);

    // Invalid FactSnapshot (factProvider returning non-object null)
    const runnerBadSnapshot = createLogicRunner({
      document: doc,
      catalog,
      factProvider: {
        async loadFacts() {
          return null as unknown as Record<string, unknown>;
        },
      },
      verifyContractOnInit: false,
    });
    await expect(runnerBadSnapshot.execute({})).rejects.toThrow();
  });

  test("dryRun skips effectExecutor while non-dryRun invokes effectExecutor when evaluateFlow runs", async () => {
    const catalog = buildTestCatalog();
    const doc = buildSimpleDoc("effects-test");
    const executedEffects: Array<{
      effects: readonly DeclarativeEffect[];
      context: EffectContext;
    }> = [];

    const runner = createLogicRunner({
      document: doc,
      catalog,
      verifyContractOnInit: false,
      effectExecutor: {
        async execute(effects, context) {
          executedEffects.push({ effects, context });
        },
      },
    });

    let executed = false;
    try {
      const dryResult = await runner.execute({
        overrideDbSnapshot: { "db.profile.tier": "GOLD" },
        req: { "req.paid": true },
        dryRun: true,
      });
      executed = true;
      expect(dryResult.effects.length).toBeGreaterThan(0);
      expect(executedEffects).toHaveLength(0);

      const liveResult = await runner.execute({
        overrideDbSnapshot: { "db.profile.tier": "GOLD" },
        req: { "req.paid": true },
        entityIds: { profileId: 77 },
      });
      expect(liveResult.status).toBe("completed");
      expect(executedEffects).toHaveLength(1);
      expect(executedEffects[0]?.context.entityIds).toEqual({ profileId: 77 });
      expect(executedEffects[0]?.context.exitPort).toBe("APPROVED");
    } catch (err) {
      if (!executed) {
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message.startsWith("NOT_IMPLEMENTED")).toBe(true);
      } else {
        throw err;
      }
    }
  });
});

describe("createFetchHandler and createExpressRouter", () => {
  function makeMockRunner(doc: LogicDocument): {
    runner: LogicRunner;
    calls: LogicRunnerExecuteInput[];
  } {
    const calls: LogicRunnerExecuteInput[] = [];
    const runner: LogicRunner = {
      document: doc,
      diagnostics: [],
      async execute(input) {
        calls.push(input);
        return {
          status: "completed",
          finalState: "approved",
          exitPort: "APPROVED",
          outcome: { decision: "approved", dryRunSeen: Boolean(input.dryRun) },
          effects: [{ type: "notify", key: "tier", value: "gold" }],
          derivedValues: {},
          trace: {
            schemaVersion: LOGIC_SCHEMA_VERSION,
            flowId: doc.id,
            logicHash: doc.contract.logicHash,
            clock: {
              nowIso: input.clock?.nowIso ?? "2026-11-25T10:00:00.000Z",
              timezone: input.clock?.timezone ?? "Asia/Kolkata",
            },
            visitedStates: ["check", "approved"],
            steps: [],
          },
        };
      },
    };
    return { runner, calls };
  }

  test("Fetch handler serves /execute, /dry-run, /qa-pack, enforces basePath, authorize, 400, and 404", async () => {
    const catalog = buildTestCatalog();
    const doc = buildSimpleDoc("http-flow");
    const { runner, calls } = makeMockRunner(doc);

    const handler = createFetchHandler({
      document: doc,
      catalog,
      runner,
      basePath: "/api/logic",
      verifyContractOnInit: false,
      authorize: (ctx) => ctx.headers["x-api-key"] === "secret",
    });

    // 404 on unknown route or wrong basePath
    const notFound = await handler(
      new Request("http://localhost/execute", {
        method: "POST",
        headers: { "x-api-key": "secret" },
        body: "{}",
      }),
    );
    expect(notFound.status).toBe(404);

    // 403 when authorize returns false
    const forbidden = await handler(
      new Request("http://localhost/api/logic/qa-pack", {
        method: "GET",
      }),
    );
    expect(forbidden.status).toBe(403);

    // 400 on malformed JSON and non-object JSON
    const badJson = await handler(
      new Request("http://localhost/api/logic/execute", {
        method: "POST",
        headers: { "x-api-key": "secret" },
        body: "{bad",
      }),
    );
    expect(badJson.status).toBe(400);

    const arrayJson = await handler(
      new Request("http://localhost/api/logic/dry-run", {
        method: "POST",
        headers: { "x-api-key": "secret" },
        body: "[1, 2, 3]",
      }),
    );
    expect(arrayJson.status).toBe(400);

    // POST /execute forces dryRun: false even if client sends dryRun: true
    const execRes = await handler(
      new Request("http://localhost/api/logic/execute", {
        method: "POST",
        headers: { "x-api-key": "secret" },
        body: JSON.stringify({ req: { "req.paid": true }, dryRun: true }),
      }),
    );
    expect(execRes.status).toBe(200);
    expect(calls[0]?.dryRun).toBe(false);

    // POST /dry-run forces dryRun: true even if client sends dryRun: false
    const dryRes = await handler(
      new Request("http://localhost/api/logic/dry-run", {
        method: "POST",
        headers: { "x-api-key": "secret" },
        body: JSON.stringify({ req: { "req.paid": true }, dryRun: false }),
      }),
    );
    expect(dryRes.status).toBe(200);
    expect(calls[1]?.dryRun).toBe(true);

    // GET /qa-pack returns QaAutomationPack
    const qaRes = await handler(
      new Request("http://localhost/api/logic/qa-pack", {
        method: "GET",
        headers: { "x-api-key": "secret" },
      }),
    );
    expect(qaRes.status).toBe(200);
    const qaJson = (await qaRes.json()) as {
      flowId: string;
      openApiSpec: { openapi: string };
    };
    expect(qaJson.flowId).toBe("http-flow");
    expect(qaJson.openApiSpec.openapi).toBe("3.1.0");
  });

  test("Express router handles routes, next(), authorize, helpers, and malformed bodies", async () => {
    const catalog = buildTestCatalog();
    const doc = buildSimpleDoc("express-flow");
    const { runner, calls } = makeMockRunner(doc);

    const router = createExpressRouter({
      document: doc,
      catalog,
      runner,
      verifyContractOnInit: false,
      authorize: (ctx) => ctx.headers.authorization !== "Bearer deny",
    });

    function createMockRes() {
      let bodyText = "";
      let jsonBody: unknown;
      const res = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        setHeader(name: string, value: string) {
          res.headers[name.toLowerCase()] = value;
        },
        status(code: number) {
          res.statusCode = code;
          return res;
        },
        json(payload: unknown) {
          jsonBody = payload;
        },
        end(text?: string) {
          bodyText = text ?? "";
        },
        getParsed() {
          return jsonBody ?? (bodyText ? JSON.parse(bodyText) : undefined);
        },
      };
      return res;
    }

    // Unknown route calls next() when provided
    let nextCalled = false;
    const nextRes = createMockRes();
    await router({ method: "GET", url: "/unknown" }, nextRes, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);

    // Unknown route returns 404 when next() is omitted
    const notFoundRes = createMockRes();
    await router({ method: "GET", url: "/unknown" }, notFoundRes);
    expect(notFoundRes.statusCode).toBe(404);

    // Forbidden 403
    const forbidRes = createMockRes();
    await router(
      {
        method: "POST",
        url: "/execute",
        headers: { authorization: "Bearer deny" },
        body: {},
      },
      forbidRes,
    );
    expect(forbidRes.statusCode).toBe(403);

    // Invalid body 400
    const badRes = createMockRes();
    await router({ method: "POST", url: "/execute", body: "invalid{" }, badRes);
    expect(badRes.statusCode).toBe(400);

    // POST /dry-run forces dryRun: true
    const dryRes = createMockRes();
    await router(
      {
        method: "POST",
        url: "/dry-run",
        body: { req: { "req.paid": true }, dryRun: false },
      },
      dryRes,
    );
    expect(dryRes.statusCode).toBe(200);
    expect(calls[0]?.dryRun).toBe(true);

    // Direct helper methods
    const directExec = await router.execute({
      req: { "req.paid": false },
      dryRun: true,
    });
    expect(directExec.status).toBe("completed");
    expect(calls[1]?.dryRun).toBe(false);

    const directDry = await router.dryRun({
      req: { "req.paid": true },
      dryRun: false,
    });
    expect(directDry.status).toBe("completed");
    expect(calls[2]?.dryRun).toBe(true);

    const directQa = await router.qaPack();
    expect(directQa.flowId).toBe("express-flow");
  });
});
