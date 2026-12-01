import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { MemoryStorageAdapter } from "../src/connector/storage";
import { decodeFlowHashUrl } from "../src/contract";
import { computeLogicHash } from "../src/core/canonical";
import { defineFactCatalog } from "../src/core/catalog";
import { createLogicDocument } from "../src/core/manifest";
import type { LogicDocument } from "../src/core/types";
import {
  LOGIC_FLOW_APP_RESOURCE_URI,
  buildLlmsTxt,
  buildLogicFlowAppHtml,
  createLogicMcpHttpHandler,
  createLogicMcpOperations,
  createLogicMcpServer,
  hasLogicMcpWritePermission,
  isSafeStudioUrl,
  normalizeOpenAiStrictToDocument,
  startLogicMcpStdioServer,
} from "../src/mcp";
import { getOpenAiStrictJsonSchema } from "../src/schema";

function buildTestCatalog() {
  return defineFactCatalog({
    version: "2.0.0",
    defaultTimezone: "Asia/Kolkata",
    sources: {
      profile: {
        table: "secret_profile_table",
        primaryKey: "id",
        entityIdKey: "profileId",
        rowStrategy: "singleByPk",
      },
      qualifier: {
        table: "secret_qualifier_table",
        primaryKey: "id",
        entityIdKey: "profileId",
        secondaryKeyColumn: "cohort_id",
        secondaryEntityIdKey: "cohortId",
        rowStrategy: "latestByCompositeKey",
      },
    },
    facts: {
      "db.qualifier.slotAt": {
        namespace: "db",
        label: "Qualifier Slot Timestamp",
        description: "Scheduled counselling slot in IST wall-clock time.",
        group: "counselling",
        valueType: "date",
        nullable: true,
        sourceId: "qualifier",
        column: "qualifier_slot",
        storedTimezone: "Asia/Kolkata",
      },
      "db.qualifier.counsellingTier": {
        namespace: "db",
        label: "Counselling Tier",
        group: "counselling",
        valueType: "enum",
        nullable: true,
        allowedValues: [
          { value: "T1", label: "Tier 1" },
          { value: "T2", label: "Tier 2" },
          { value: "LEGACY", label: "Legacy Tier", deprecated: true },
        ],
        sourceId: "qualifier",
        column: "meta",
        jsonPath: "$.counsellingTier",
      },
      "db.profile.score": {
        namespace: "db",
        label: "Admission Score",
        group: "exam",
        valueType: "number",
        sourceId: "profile",
        column: "score",
      },
      "req.confirmed": {
        namespace: "req",
        label: "Booking Confirmed",
        group: "request",
        valueType: "boolean",
      },
    },
  });
}

function buildCounsellingReminderDoc(): LogicDocument {
  return createLogicDocument({
    id: "counselling-reminder",
    name: "Counselling Reminder & Gate",
    description: "Evaluates countdown/same-day/elapsed slot windows in IST.",
    factCatalogVersion: "2.0.0",
    timezone: "Asia/Kolkata",
    logic: {
      initialState: "check_tier",
      variables: {
        db: ["db.qualifier.counsellingTier", "db.qualifier.slotAt"],
        req: ["req.confirmed"],
      },
      states: {
        check_tier: {
          kind: "branch",
          label: "Check Tier & Confirmation",
          rules: [
            {
              id: "r_confirmed_t1",
              label: "Tier 1 Confirmed",
              when: {
                op: "all",
                conditions: [
                  {
                    op: "eq",
                    fact: "db.qualifier.counsellingTier",
                    value: "T1",
                  },
                  { op: "eq", fact: "req.confirmed", value: true },
                ],
              },
              target: "slot_window_matrix",
            },
          ],
          defaultTarget: "done_skip",
        },
        slot_window_matrix: {
          kind: "decisionTable",
          label: "Slot Timing Matrix",
          hitPolicy: "FIRST",
          inputs: ["db.qualifier.slotAt"],
          rows: [
            {
              id: "row_countdown",
              label: "3-5 days before slot",
              cells: {
                "db.qualifier.slotAt": {
                  op: "relativeOffset",
                  fact: "db.qualifier.slotAt",
                  min: -5,
                  max: -3,
                  unit: "calendarDays",
                  mode: "window",
                  timezone: "Asia/Kolkata",
                },
              },
              target: "done_send",
              output: { template: "countdown_3_5", action: "send" },
            },
            {
              id: "row_same_day",
              label: "Same day as slot",
              cells: {
                "db.qualifier.slotAt": {
                  op: "relativeOffset",
                  fact: "db.qualifier.slotAt",
                  min: 0,
                  max: 0,
                  unit: "calendarDays",
                  timezone: "Asia/Kolkata",
                },
              },
              target: "done_send",
              output: { template: "same_day", action: "send" },
            },
            {
              id: "row_elapsed",
              label: "3+ days after slot",
              cells: {
                "db.qualifier.slotAt": {
                  op: "relativeOffset",
                  fact: "db.qualifier.slotAt",
                  min: 3,
                  max: null,
                  unit: "calendarDays",
                  mode: "elapsed",
                  timezone: "Asia/Kolkata",
                },
              },
              target: "done_send",
              output: { template: "followup_elapsed", action: "send" },
            },
          ],
          defaultTarget: "done_skip",
          defaultOutput: { action: "skip" },
        },
        done_send: {
          kind: "terminal",
          exitPort: "SEND",
          output: { status: "dispatched" },
        },
        done_skip: {
          kind: "terminal",
          exitPort: "SKIP",
          output: { status: "skipped" },
        },
      },
    },
    conformanceVectors: [
      {
        id: "vec_countdown_4d",
        snapshot: {
          db: {
            "db.qualifier.counsellingTier": "T1",
            "db.qualifier.slotAt": "2026-12-10 15:00:00",
          },
          req: { "req.confirmed": true },
        },
        clock: {
          nowIso: "2026-12-06T10:00:00+05:30",
          timezone: "Asia/Kolkata",
        },
        expected: {
          status: "completed",
          finalState: "done_send",
          exitPort: "SEND",
          outcome: {
            template: "countdown_3_5",
            action: "send",
            status: "dispatched",
          },
        },
      },
    ],
  });
}

async function postMcpRpc(
  handler: (req: Request) => Promise<Response>,
  payload: Record<string, unknown>,
  opts?: {
    url?: string;
    headers?: Record<string, string>;
    acceptHeader?: string;
  },
): Promise<{
  status: number;
  headers: Headers;
  json: Record<string, unknown>;
}> {
  const res = await handler(
    new Request(opts?.url ?? "http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: opts?.acceptHeader ?? "application/json, text/event-stream",
        ...opts?.headers,
      },
      body: JSON.stringify(payload),
    }),
  );
  const text = await res.text();
  const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  return { status: res.status, headers: res.headers, json };
}

function parseToolJsonText(rpcResponse: Record<string, unknown>): {
  result: Record<string, unknown>;
  payload: Record<string, unknown>;
} {
  const result = rpcResponse.result as Record<string, unknown>;
  const content = result.content as Array<{ type: string; text: string }>;
  const first = content[0];
  if (!first) {
    throw new Error("Missing content[0] in tool result.");
  }
  return {
    result,
    payload: JSON.parse(first.text) as Record<string, unknown>,
  };
}

describe("MCP server, HTTP transport, OAuth discovery, and stdio", () => {
  test("HTTP requires credentials and a flow capability by default", async () => {
    const catalog = buildTestCatalog();
    const unconfigured = createLogicMcpHttpHandler({ catalog });
    expect(
      (await unconfigured(new Request("http://localhost/api/flows"))).status,
    ).toBe(401);

    const handler = createLogicMcpHttpHandler({
      catalog,
      verifyBearerToken: async () => ({ subject: "test", permissions: [] }),
    });
    const headers = { authorization: "Bearer test" };
    expect(
      (await handler(new Request("http://localhost/api/flows", { headers })))
        .status,
    ).toBe(403);
    expect(
      (await handler(new Request("http://localhost/agent-prompt.md"))).status,
    ).toBe(401);
    expect(
      hasLogicMcpWritePermission({ subject: "test", permissions: ["write"] }),
    ).toBe(false);
  });

  test("HTTP accepts configured browser origins and enforces a body budget", async () => {
    const origin = "https://studio.example.test";
    const handler = createLogicMcpHttpHandler({
      catalog: buildTestCatalog(),
      allowUnauthenticated: true,
      allowedOrigins: [origin],
      maxRequestBytes: 32,
    });
    const preflight = await handler(
      new Request("http://localhost/api/validate", {
        method: "OPTIONS",
        headers: { origin },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
    const unrelatedOrigin = await handler(
      new Request("http://localhost/api/flows", {
        headers: { origin: "https://unrelated.example.test" },
      }),
    );
    expect(unrelatedOrigin.status).toBe(403);

    for (const path of ["/mcp", "/api/validate"]) {
      const res = await handler(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            description: "An ordinary length test value.",
          }),
        }),
      );
      expect(res.status).toBe(413);
    }
  });

  test("bulk diagnostics validates case budgets before generating cases", async () => {
    const catalog = buildTestCatalog();
    const operations = createLogicMcpOperations(
      { catalog },
      new MemoryStorageAdapter([buildCounsellingReminderDoc()]),
    );
    await expect(
      operations.generateAndRunBulkTests({
        flowId: "counselling-reminder",
        cartesianLimit: 1_001,
      }),
    ).rejects.toThrow("Bulk test counts must be between 1 and 1000.");
  });

  test("network documents, previews and conformance reports omit stored fixture values", async () => {
    const document = buildCounsellingReminderDoc();
    const marker = "synthetic-fixture-probe";
    const baseCatalog = buildTestCatalog();
    const factId = "req.fixtureProbe";
    const catalog = {
      ...baseCatalog,
      facts: {
        ...baseCatalog.facts,
        [factId]: {
          id: factId,
          namespace: "req" as const,
          label: "Fixture probe",
          valueType: "enum" as const,
          sensitivity: "secret" as const,
          allowedValues: [{ value: marker, label: "Probe value" }],
        },
      },
    };
    const logic = {
      ...document.logic,
      initialState: "fixture_probe",
      variables: {
        ...document.logic.variables,
        req: [...document.logic.variables.req, factId],
      },
      states: {
        ...document.logic.states,
        fixture_probe: {
          kind: "branch" as const,
          rules: [
            {
              id: "probe_set",
              when: { op: "isSet" as const, fact: factId },
              target: document.logic.initialState,
            },
          ],
          defaultTarget: document.logic.initialState,
        },
      },
    };
    const vector = document.contract.conformanceVectors[0];
    if (!vector) throw new Error("Missing test fixture.");
    const seeded: LogicDocument = {
      ...document,
      logic,
      contract: {
        ...document.contract,
        logicHash: computeLogicHash(logic),
        conformanceVectors: [
          {
            ...vector,
            snapshot: {
              ...vector.snapshot,
              req: { ...vector.snapshot.req, [factId]: marker },
            },
            expected: { ...vector.expected, outcome: { fixtureProbe: marker } },
          },
        ],
      },
    };
    const handler = createLogicMcpHttpHandler({
      catalog,
      allowUnauthenticated: true,
      initialDocuments: [seeded],
    });
    for (const path of ["/api/flows/counselling-reminder", "/api/evaluate"]) {
      const res = await handler(
        new Request(
          `http://localhost${path}`,
          path === "/api/evaluate"
            ? {
                method: "POST",
                body: JSON.stringify({
                  flowId: seeded.id,
                  snapshot: { req: { [factId]: marker } },
                }),
              }
            : undefined,
        ),
      );
      expect(res.status).toBe(200);
      const result = await res.json();
      expect(JSON.stringify(result)).not.toContain(marker);
      expect(result.document.contract.conformanceVectors).toEqual([]);
      expect(
        decodeFlowHashUrl(result.shareUrl).contract.conformanceVectors,
      ).toEqual([]);
    }
    for (const uri of [
      `logic-flow://flows/${seeded.id}`,
      LOGIC_FLOW_APP_RESOURCE_URI,
      "logic-flow://fact-catalog",
    ]) {
      const res = await postMcpRpc(handler, {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri },
      });
      expect(res.json.result).toBeDefined();
      expect(JSON.stringify(res.json.result)).not.toContain(marker);
    }
    const bulk = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "generate_and_run_bulk_tests",
        arguments: { flowId: seeded.id },
      },
    });
    const { payload } = parseToolJsonText(bulk.json);
    expect(payload.conformance).toMatchObject({ ok: false, checkedCount: 1 });
    expect(JSON.stringify(payload)).not.toContain(marker);
    const local = createLogicMcpOperations(
      { catalog },
      new MemoryStorageAdapter([seeded]),
    );
    expect(
      (await local.getFlow({ flowId: seeded.id })).document.contract
        .conformanceVectors,
    ).toHaveLength(1);
  });

  test("MCP JSON-RPC end-to-end: initialize, tools/list, tools/call, and MCP App resources", async () => {
    const catalog = buildTestCatalog();
    const initialDoc = buildCounsellingReminderDoc();
    const handler = createLogicMcpHttpHandler({
      name: "test-logic-mcp",
      allowUnauthenticated: true,
      version: "1.2.3",
      catalog,
      initialDocuments: [initialDoc],
      studioBaseUrl: "https://studio.example.test/logic",
    });

    // 1. initialize (also works with Accept: application/json only!)
    const initRes = await postMcpRpc(
      handler,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      },
      { acceptHeader: "application/json" },
    );
    expect(initRes.status).toBe(200);
    const initResult = initRes.json.result as Record<string, unknown>;
    expect((initResult.serverInfo as Record<string, unknown>).name).toBe(
      "test-logic-mcp",
    );

    // 2. tools/list verifies all 9 tools + UI _meta on visual tools
    const listToolsRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    expect(listToolsRes.status).toBe(200);
    const tools = (
      listToolsRes.json.result as {
        tools: Array<{
          name: string;
          _meta?: { ui?: { resourceUri?: string } };
        }>;
      }
    ).tools;
    const toolNames = tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      "dry_run_flow",
      "extract_subflow",
      "generate_and_run_bulk_tests",
      "get_flow",
      "get_flow_schema_guide",
      "list_fact_catalog",
      "list_flows",
      "save_flow",
      "validate_and_analyze_flow",
    ]);

    for (const visualTool of [
      "validate_and_analyze_flow",
      "dry_run_flow",
      "get_flow",
      "extract_subflow",
    ]) {
      const found = tools.find((t) => t.name === visualTool);
      expect(found?._meta?.ui?.resourceUri).toBe(LOGIC_FLOW_APP_RESOURCE_URI);
    }

    // 3. list_fact_catalog omits SQL mappings and filters cleanly
    const catalogRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "list_fact_catalog",
        arguments: { namespace: "db", tag: "counselling", search: "tier" },
      },
    });
    const { payload: catalogPayload } = parseToolJsonText(catalogRes.json);
    expect(catalogPayload.count).toBe(1);
    const facts = catalogPayload.facts as Array<Record<string, unknown>>;
    expect(facts[0]?.id).toBe("db.qualifier.counsellingTier");
    expect(facts[0]?.storedTimezone).toBe("Asia/Kolkata");
    expect(Array.isArray(facts[0]?.enumOptions)).toBe(true);
    expect(facts[0]?.sourceId).toBeUndefined();
    expect(facts[0]?.column).toBeUndefined();
    expect(facts[0]?.jsonPath).toBeUndefined();
    expect(JSON.stringify(catalogPayload)).not.toContain(
      "secret_qualifier_table",
    );

    // 4. get_flow_schema_guide with openai_strict_schema
    const guideRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "get_flow_schema_guide",
        arguments: { format: "openai_strict_schema" },
      },
    });
    const { payload: guidePayload } = parseToolJsonText(guideRes.json);
    expect(guidePayload.format).toBe("openai_strict_schema");
    expect(typeof guidePayload.markdown).toBe("string");
    expect(Array.isArray(guidePayload.operators)).toBe(true);
    expect(guidePayload.openAiStrictJsonSchema).toEqual(
      getOpenAiStrictJsonSchema(),
    );

    // 5. validate_and_analyze_flow: canonical doc with "auto" hash
    const draftDoc: LogicDocument = {
      ...initialDoc,
      contract: { ...initialDoc.contract, logicHash: "auto" },
    };
    const validateRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "validate_and_analyze_flow",
        arguments: { document: draftDoc },
      },
    });
    const { result: valResult, payload: valPayload } = parseToolJsonText(
      validateRes.json,
    );
    expect(valResult.isError).toBeUndefined();
    expect(valPayload.valid).toBe(true);
    expect(valPayload.logicHash).toBe(computeLogicHash(initialDoc.logic));
    expect(typeof valPayload.mermaid).toBe("string");
    expect(String(valPayload.shareUrl)).toStartWith(
      "https://studio.example.test/logic#pako:",
    );
    const decoded = decodeFlowHashUrl(String(valPayload.shareUrl));
    expect(decoded.id).toBe(initialDoc.id);
    expect(decoded.contract.logicHash).toBe(initialDoc.contract.logicHash);

    // 6. validate_and_analyze_flow: invalid document returns structured Zod issues
    const invalidValRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "validate_and_analyze_flow",
        arguments: { document: { schemaVersion: 1, id: "" } },
      },
    });
    const { payload: invalidPayload } = parseToolJsonText(invalidValRes.json);
    expect(invalidPayload.valid).toBe(false);
    expect(Array.isArray(invalidPayload.issues)).toBe(true);

    // 7. validate_and_analyze_flow: OpenAI Strict format normalization
    const strictValidationRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "validate_and_analyze_flow",
        arguments: {
          strictDocument: {
            id: "strict-flow",
            name: "Strict Flow",
            description: "Strict test",
            timezone: "Asia/Kolkata",
            initialState: "gate",
            states: [
              {
                id: "gate",
                kind: "branch",
                label: "Score Gate",
                hitPolicy: null,
                inputs: null,
                rows: null,
                rules: [
                  {
                    id: "r_pass",
                    label: "Pass >= 70",
                    combinator: "all",
                    conditions: [
                      {
                        op: "gte",
                        fact: "db.profile.score",
                        value: 70,
                        values: null,
                        min: null,
                        max: null,
                        unit: null,
                        mode: null,
                        date: null,
                        timezone: null,
                      },
                    ],
                    target: "passed",
                  },
                ],
                defaultTarget: "failed",
                exitPort: null,
                output: null,
              },
              {
                id: "passed",
                kind: "terminal",
                label: null,
                hitPolicy: null,
                inputs: null,
                rows: null,
                rules: null,
                defaultTarget: null,
                exitPort: "PASS",
                output: [{ key: "eligible", value: true }],
              },
              {
                id: "failed",
                kind: "terminal",
                label: null,
                hitPolicy: null,
                inputs: null,
                rows: null,
                rules: null,
                defaultTarget: null,
                exitPort: "FAIL",
                output: [{ key: "eligible", value: false }],
              },
            ],
          },
        },
      },
    });
    const { payload: strictPayload } = parseToolJsonText(
      strictValidationRes.json,
    );
    expect(strictPayload.valid).toBe(true);
    expect((strictPayload.document as LogicDocument).factCatalogVersion).toBe(
      "2.0.0",
    );

    // 8. dry_run_flow with relativeOffset negative countdown, same day, elapsed, and missing date
    const dryCountdown = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "dry_run_flow",
        arguments: {
          flowId: "counselling-reminder",
          snapshot: {
            db: {
              "db.qualifier.counsellingTier": "T1",
              "db.qualifier.slotAt": "2026-12-10 15:00:00",
            },
            req: { "req.confirmed": true },
          },
          clock: {
            nowIso: "2026-12-06T10:00:00+05:30",
            timezone: "Asia/Kolkata",
          },
        },
      },
    });
    const { payload: countdownPayload } = parseToolJsonText(dryCountdown.json);
    expect(countdownPayload.status).toBe("completed");
    expect(countdownPayload.exitPort).toBe("SEND");
    expect(countdownPayload.outcome).toEqual({
      template: "countdown_3_5",
      action: "send",
      status: "dispatched",
    });

    // IST same-day boundary: 2026-12-10 00:30 IST === 2026-12-09 19:00 UTC!
    const drySameDay = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "dry_run_flow",
        arguments: {
          flowId: "counselling-reminder",
          db: {
            "db.qualifier.counsellingTier": "T1",
            "db.qualifier.slotAt": "2026-12-10 15:00:00",
          },
          req: { "req.confirmed": true },
          clock: {
            nowIso: "2026-12-09T19:00:00.000Z",
            timezone: "Asia/Kolkata",
          },
        },
      },
    });
    const { payload: sameDayPayload } = parseToolJsonText(drySameDay.json);
    expect(sameDayPayload.outcome).toEqual({
      template: "same_day",
      action: "send",
      status: "dispatched",
    });

    // Elapsed window +4 days after slot -> followup_elapsed
    const dryElapsed = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "dry_run_flow",
        arguments: {
          flowId: "counselling-reminder",
          snapshot: {
            db: {
              "db.qualifier.counsellingTier": "T1",
              "db.qualifier.slotAt": "2026-12-10 15:00:00",
            },
            req: { "req.confirmed": true },
          },
          clock: {
            nowIso: "2026-12-14T12:00:00+05:30",
            timezone: "Asia/Kolkata",
          },
        },
      },
    });
    const { payload: elapsedPayload } = parseToolJsonText(dryElapsed.json);
    expect(elapsedPayload.outcome).toEqual({
      template: "followup_elapsed",
      action: "send",
      status: "dispatched",
    });

    // Missing/null slotAt -> fail-closed fallback to done_skip
    const dryMissingDate = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "dry_run_flow",
        arguments: {
          flowId: "counselling-reminder",
          snapshot: {
            db: {
              "db.qualifier.counsellingTier": "T1",
              "db.qualifier.slotAt": null,
            },
            req: { "req.confirmed": true },
          },
          clock: {
            nowIso: "2026-12-10T10:00:00+05:30",
            timezone: "Asia/Kolkata",
          },
        },
      },
    });
    const { payload: missingPayload } = parseToolJsonText(dryMissingDate.json);
    expect(missingPayload.exitPort).toBe("SKIP");
    expect(missingPayload.outcome).toEqual({
      action: "skip",
      status: "skipped",
    });

    // 9. generate_and_run_bulk_tests
    const bulkRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "generate_and_run_bulk_tests",
        arguments: {
          flowId: "counselling-reminder",
          strategy: "hybrid",
          anchorClock: {
            nowIso: "2026-12-10T12:00:00+05:30",
            timezone: "Asia/Kolkata",
          },
        },
      },
    });
    const { payload: bulkPayload } = parseToolJsonText(bulkRes.json);
    const coverage = bulkPayload.coverage as Record<string, unknown>;
    expect(Number(coverage.totalRuns)).toBeGreaterThan(0);
    expect(coverage.deadStates).toEqual([]);
    expect(coverage.deadRows).toEqual([]);
    expect((bulkPayload.conformance as { ok: boolean }).ok).toBe(true);

    // 10. extract_subflow with persist: true
    const extractRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "extract_subflow",
        arguments: {
          flowId: "counselling-reminder",
          stateIds: ["slot_window_matrix"],
          subflowId: "slot-window-child",
          subflowName: "Slot Window Child",
          entryStateId: "slot_window_matrix",
          persist: true,
        },
      },
    });
    const { payload: extractPayload } = parseToolJsonText(extractRes.json);
    expect(extractPayload.persisted).toBe(true);
    expect((extractPayload.child as LogicDocument).id).toBe(
      "slot-window-child",
    );
    expect(
      (extractPayload.parent as LogicDocument).logic.states.slot_window_matrix,
    ).toBeUndefined();

    // Preview the drafts together without activating either flow.
    const dryExtractedParent = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "dry_run_flow",
        arguments: {
          document: extractPayload.parent,
          subflows: { "slot-window-child": extractPayload.child },
          snapshot: {
            db: {
              "db.qualifier.counsellingTier": "T1",
              "db.qualifier.slotAt": "2026-12-10 15:00:00",
            },
            req: { "req.confirmed": true },
          },
          clock: {
            nowIso: "2026-12-06T10:00:00+05:30",
            timezone: "Asia/Kolkata",
          },
        },
      },
    });
    const { payload: extractedDryPayload } = parseToolJsonText(
      dryExtractedParent.json,
    );
    expect(extractedDryPayload.exitPort).toBe("SEND");
    expect(extractedDryPayload.outcome).toEqual({
      template: "countdown_3_5",
      action: "send",
      status: "dispatched",
    });

    // 11. resources/list & resources/read for ui://logic-flow/canvas.html & others
    const resList = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 15,
      method: "resources/list",
      params: {},
    });
    const resources = (
      resList.json.result as {
        resources: Array<{ uri: string; mimeType?: string }>;
      }
    ).resources;
    const canvasResource = resources.find(
      (r) => r.uri === LOGIC_FLOW_APP_RESOURCE_URI,
    );
    expect(canvasResource?.mimeType).toBe("text/html;profile=mcp-app");
    expect(
      resources.some((r) => r.uri === "logic-flow://flows/slot-window-child"),
    ).toBe(false);

    const readCanvasRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 16,
      method: "resources/read",
      params: { uri: LOGIC_FLOW_APP_RESOURCE_URI },
    });
    const canvasContents = (
      readCanvasRes.json.result as {
        contents: Array<{ uri: string; mimeType?: string; text: string }>;
      }
    ).contents;
    expect(canvasContents[0]?.mimeType).toBe("text/html;profile=mcp-app");
    expect(canvasContents[0]?.text).toContain("<!doctype html>");
    expect(canvasContents[0]?.text).toContain("dry_run_flow");

    const readLlmsRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 17,
      method: "resources/read",
      params: { uri: "logic-flow://llms.txt" },
    });
    const llmsContents = (
      readLlmsRes.json.result as {
        contents: Array<{ mimeType?: string; text: string }>;
      }
    ).contents;
    expect(llmsContents[0]?.mimeType).toBe("text/plain");
    expect(llmsContents[0]?.text).not.toContain("secret_profile_table");

    const readFlowRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 18,
      method: "resources/read",
      params: { uri: "logic-flow://flows/counselling-reminder" },
    });
    const flowContents = (
      readFlowRes.json.result as {
        contents: Array<{ mimeType?: string; text: string }>;
      }
    ).contents;
    expect(flowContents[0]?.mimeType).toBe("application/json");
    expect(JSON.parse(flowContents[0]?.text ?? "{}").id).toBe(
      "counselling-reminder",
    );
  });

  test("OAuth discovery, llms.txt, agent-prompt.md, openapi.json, REST endpoints, 401 auth, and write permissions", async () => {
    const catalog = buildTestCatalog();
    const initialDoc = buildCounsellingReminderDoc();

    const handler = createLogicMcpHttpHandler({
      name: "secured-logic-mcp",
      version: "2.0.0",
      catalog,
      initialDocuments: [initialDoc],
      basePath: "/logic",
      oauth: {
        issuerUrl: "https://auth.example.test",
        resourceUrl: "https://api.example.test/logic",
        authorizationEndpoint: "https://auth.example.test/oauth/authorize",
        tokenEndpoint: "https://auth.example.test/oauth/token",
        registrationEndpoint: "https://auth.example.test/oauth/register",
        scopesSupported: ["logic_flow_read", "logic_flow_write"],
      },
      requireAuth: true,
      verifyBearerToken: async (token) => {
        if (token === "reader-token") {
          return {
            subject: "user-readonly",
            permissions: ["logic_flow_read"],
          };
        }
        if (token === "writer-token") {
          return {
            subject: "user-writer",
            permissions: ["logic_flow_write"],
          };
        }
        return null;
      },
    });

    // 1. OAuth protected resource discovery (both path-inserted RFC 9728 and base-prefixed)
    const prMeta1 = await handler(
      new Request(
        "https://api.example.test/.well-known/oauth-protected-resource/logic",
      ),
    );
    expect(prMeta1.status).toBe(200);
    expect(await prMeta1.json()).toEqual({
      resource: "https://api.example.test/logic",
      authorization_servers: ["https://auth.example.test"],
      bearer_methods_supported: ["header"],
      scopes_supported: ["logic_flow_read", "logic_flow_write"],
    });

    const prMeta2 = await handler(
      new Request(
        "https://api.example.test/logic/.well-known/oauth-protected-resource",
      ),
    );
    expect(prMeta2.status).toBe(200);

    // 2. OAuth authorization server metadata (RFC 8414)
    const asMeta = await handler(
      new Request(
        "https://api.example.test/logic/.well-known/oauth-authorization-server",
      ),
    );
    expect(asMeta.status).toBe(200);
    const asJson = (await asMeta.json()) as Record<string, unknown>;
    expect(asJson.issuer).toBe("https://auth.example.test");
    expect(asJson.authorization_endpoint).toBe(
      "https://auth.example.test/oauth/authorize",
    );
    expect(asJson.token_endpoint).toBe("https://auth.example.test/oauth/token");
    expect(asJson.registration_endpoint).toBe(
      "https://auth.example.test/oauth/register",
    );

    // 3. Catalog-bearing discovery requires read access.
    const llmsRes = await handler(
      new Request("https://api.example.test/logic/llms.txt", {
        headers: { authorization: "Bearer reader-token" },
      }),
    );
    expect(llmsRes.status).toBe(200);
    expect(llmsRes.headers.get("content-type")).toContain("text/plain");
    const llmsText = await llmsRes.text();
    expect(llmsText).toContain("secured-logic-mcp");
    expect(llmsText).not.toContain("secret_profile_table");

    const promptRes = await handler(
      new Request("https://api.example.test/logic/agent-prompt.md", {
        headers: { authorization: "Bearer reader-token" },
      }),
    );
    expect(promptRes.status).toBe(200);
    expect(promptRes.headers.get("content-type")).toContain("text/markdown");
    const promptText = await promptRes.text();
    expect(promptText).toContain("relativeOffset");

    const openApiRes = await handler(
      new Request("https://api.example.test/logic/openapi.json"),
    );
    expect(openApiRes.status).toBe(200);
    const openApiJson = (await openApiRes.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
    };
    expect(openApiJson.openapi).toBe("3.1.0");
    expect(Object.keys(openApiJson.paths)).toEqual([
      "/api/catalog",
      "/api/flows",
      "/api/flows/{flowId}",
      "/api/validate",
      "/api/evaluate",
      "/api/bulk-test",
      "/api/extract-subflow",
    ]);

    // 4. 401 WWW-Authenticate on missing or invalid Bearer tokens
    const unauthMcp = await handler(
      new Request("https://api.example.test/logic/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(unauthMcp.status).toBe(401);
    expect(unauthMcp.headers.get("www-authenticate")).toContain(
      'Bearer resource_metadata="https://api.example.test/.well-known/oauth-protected-resource/logic"',
    );

    const badTokenRest = await handler(
      new Request("https://api.example.test/logic/api/evaluate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer invalid-token",
        },
        body: JSON.stringify({ flowId: "counselling-reminder" }),
      }),
    );
    expect(badTokenRest.status).toBe(401);
    expect(badTokenRest.headers.get("www-authenticate")).toContain(
      'error="invalid_token"',
    );

    // 5. Read-only token: REST /api/evaluate succeeds, MCP save_flow & REST POST /api/flows are denied
    const evalRest = await handler(
      new Request("https://api.example.test/logic/api/evaluate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer reader-token",
        },
        body: JSON.stringify({
          flowId: "counselling-reminder",
          snapshot: {
            db: {
              "db.qualifier.counsellingTier": "T1",
              "db.qualifier.slotAt": "2026-12-10 15:00:00",
            },
            req: { "req.confirmed": true },
          },
          clock: {
            nowIso: "2026-12-06T10:00:00+05:30",
            timezone: "Asia/Kolkata",
          },
        }),
      }),
    );
    expect(evalRest.status).toBe(200);
    const evalJson = (await evalRest.json()) as Record<string, unknown>;
    expect(evalJson.exitPort).toBe("SEND");

    const readonlySaveMcp = await postMcpRpc(
      handler,
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "save_flow",
          arguments: { document: initialDoc },
        },
      },
      {
        url: "https://api.example.test/logic/mcp",
        headers: { authorization: "Bearer reader-token" },
      },
    );
    expect(readonlySaveMcp.status).toBe(200);
    const deniedResult = readonlySaveMcp.json.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent?: { code?: string; error?: string };
    };
    expect(deniedResult.isError).toBe(true);
    expect(deniedResult.structuredContent?.code).toBe("FORBIDDEN");
    expect(deniedResult.content[0]?.text).toContain("Permission denied");

    const readonlyExtractPersist = await postMcpRpc(
      handler,
      {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "extract_subflow",
          arguments: {
            flowId: "counselling-reminder",
            stateIds: ["slot_window_matrix"],
            subflowId: "sub-RO",
            subflowName: "ReadOnly Fail",
            entryStateId: "slot_window_matrix",
            persist: true,
          },
        },
      },
      {
        url: "https://api.example.test/logic/mcp",
        headers: { authorization: "Bearer reader-token" },
      },
    );
    expect(
      (readonlyExtractPersist.json.result as Record<string, unknown>).isError,
    ).toBe(true);

    const readonlySaveRest = await handler(
      new Request("https://api.example.test/logic/api/flows", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer reader-token",
        },
        body: JSON.stringify({ document: initialDoc }),
      }),
    );
    expect(readonlySaveRest.status).toBe(403);

    // 6. Writer token succeeds on POST /api/flows and GET /api/flows/:id
    const writerSaveRest = await handler(
      new Request("https://api.example.test/logic/api/flows", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer writer-token",
        },
        body: JSON.stringify({
          document: { ...initialDoc, name: "Updated via REST" },
        }),
      }),
    );
    expect(writerSaveRest.status).toBe(200);
    const savedJson = (await writerSaveRest.json()) as Record<string, unknown>;
    expect(savedJson.version).toBe(1);
    expect(savedJson.draftHash).toEqual(expect.any(String));

    const getRest = await handler(
      new Request(
        "https://api.example.test/logic/api/flows/counselling-reminder",
        {
          headers: { authorization: "Bearer reader-token" },
        },
      ),
    );
    expect(getRest.status).toBe(200);
    const gotJson = (await getRest.json()) as {
      version: number;
      document: LogicDocument;
    };
    expect(gotJson.version).toBe(1);
    expect(gotJson.document.name).toBe(initialDoc.name);

    const draftRest = await handler(
      new Request(
        "https://api.example.test/logic/api/flows/counselling-reminder?version=draft",
        { headers: { authorization: "Bearer writer-token" } },
      ),
    );
    expect(draftRest.status).toBe(200);
    expect(await draftRest.json()).toMatchObject({
      baseVersion: 1,
      draftHash: savedJson.draftHash,
      document: { name: "Updated via REST" },
    });

    // 7. Unknown flow returns 404 on REST
    const missingFlowRest = await handler(
      new Request("https://api.example.test/logic/api/flows/does-not-exist", {
        headers: { authorization: "Bearer reader-token" },
      }),
    );
    expect(missingFlowRest.status).toBe(404);
  });

  test("Stateful session mode, permission matrix, OpenAI strict edge cases, and stdio transport", async () => {
    const catalog = buildTestCatalog();

    // Permission checks
    expect(hasLogicMcpWritePermission(undefined)).toBe(true);
    expect(
      hasLogicMcpWritePermission({ subject: "a", permissions: ["*"] }),
    ).toBe(false);
    expect(
      hasLogicMcpWritePermission({
        subject: "a",
        permissions: ["form_builder_management"],
      }),
    ).toBe(true);
    expect(
      hasLogicMcpWritePermission({
        subject: "a",
        permissions: ["flows:write"],
      }),
    ).toBe(true);
    expect(
      hasLogicMcpWritePermission({
        subject: "a",
        permissions: ["write"],
      }),
    ).toBe(false);
    expect(
      hasLogicMcpWritePermission({
        subject: "a",
        permissions: ["logic_flow_read", "flows:read"],
      }),
    ).toBe(false);

    // OpenAI strict normalization edge cases (decisionTable cells + null defaults)
    const normalized = normalizeOpenAiStrictToDocument(
      {
        id: "strict-dt",
        name: "Strict Decision Table",
        description: null,
        timezone: "UTC",
        initialState: "dt",
        states: [
          {
            id: "dt",
            kind: "decisionTable",
            label: "Matrix",
            hitPolicy: "FIRST",
            inputs: ["db.qualifier.counsellingTier", "db.qualifier.slotAt"],
            rows: [
              {
                id: "r1",
                label: "T1/T2 in window",
                cells: [
                  {
                    fact: "db.qualifier.counsellingTier",
                    predicate: {
                      op: "in",
                      fact: null,
                      value: null,
                      values: ["T1", "T2"],
                      min: null,
                      max: null,
                      unit: null,
                      mode: null,
                      date: null,
                      timezone: null,
                    },
                  },
                  {
                    fact: "db.qualifier.slotAt",
                    predicate: {
                      op: "onCalendarDate",
                      fact: "db.qualifier.slotAt",
                      value: null,
                      values: null,
                      min: null,
                      max: null,
                      unit: null,
                      mode: null,
                      date: "2026-12-10",
                      timezone: "Asia/Kolkata",
                    },
                  },
                ],
                target: "end_ok",
                output: [{ key: "matched", value: "yes" }],
              },
            ],
            rules: null,
            defaultTarget: "end_no",
            exitPort: null,
            output: null,
          },
          {
            id: "end_ok",
            kind: "terminal",
            label: null,
            hitPolicy: null,
            inputs: null,
            rows: null,
            rules: null,
            defaultTarget: null,
            exitPort: "OK",
            output: null,
          },
          {
            id: "end_no",
            kind: "terminal",
            label: null,
            hitPolicy: null,
            inputs: null,
            rows: null,
            rules: null,
            defaultTarget: null,
            exitPort: "NO",
            output: null,
          },
        ],
      },
      { catalog },
    );
    expect(normalized.logic.variables.db).toEqual([
      "db.qualifier.counsellingTier",
      "db.qualifier.slotAt",
    ]);

    // Stateful MCP HTTP session lifecycle
    const statefulHandler = createLogicMcpHttpHandler({
      catalog,
      allowUnauthenticated: true,
      enableStatefulSessions: true,
      maxSessions: 1,
    });

    const initialize = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "stateful-client", version: "1.0.0" },
      },
    };
    const initStateful = await postMcpRpc(statefulHandler, initialize);
    expect(initStateful.status).toBe(200);
    const sessionId = initStateful.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    expect(
      (await postMcpRpc(statefulHandler, { ...initialize, id: 2 })).status,
    ).toBe(503);

    const listWithSession = await postMcpRpc(
      statefulHandler,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { headers: { "mcp-session-id": sessionId ?? "" } },
    );
    expect(listWithSession.status).toBe(200);

    const delSession = await statefulHandler(
      new Request("http://localhost/mcp", {
        method: "DELETE",
        headers: { "mcp-session-id": sessionId ?? "" },
      }),
    );
    expect(delSession.status).toBe(200);

    const afterDelete = await postMcpRpc(
      statefulHandler,
      { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
      { headers: { "mcp-session-id": sessionId ?? "" } },
    );
    expect(afterDelete.status).toBe(404);

    // Direct createLogicMcpServer check
    const { server, storage } = createLogicMcpServer({ catalog });
    expect(server).toBeDefined();
    expect(await storage.listFlows()).toEqual([]);

    // Stdio transport smoke test with PassThrough streams
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const chunks: string[] = [];
    stdout.on("data", (buf) => {
      chunks.push(buf.toString("utf8"));
    });

    const started = await startLogicMcpStdioServer(
      { catalog, name: "stdio-test" },
      { stdin, stdout },
    );

    const waitForLine = () =>
      new Promise<string>((resolve) => {
        const check = () => {
          const joined = chunks.join("");
          const newlineIdx = joined.indexOf("\n");
          if (newlineIdx !== -1) {
            resolve(joined.slice(0, newlineIdx));
            return;
          }
          setTimeout(check, 5);
        };
        check();
      });

    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "stdio-client", version: "1.0.0" },
        },
      })}\n`,
    );

    const line = await waitForLine();
    const parsedStdio = JSON.parse(line) as {
      id: number;
      result: { serverInfo: { name: string } };
    };
    expect(parsedStdio.id).toBe(99);
    expect(parsedStdio.result.serverInfo.name).toBe("stdio-test");

    await started.close();
  });

  test("Additional edge cases: save_flow/get_flow versions, step pause/resume, subflow stubs, REST coverage", async () => {
    const catalog = buildTestCatalog();
    const stepAndStubDoc = createLogicDocument({
      id: "step-stub-flow",
      name: "Step & Stub Flow",
      factCatalogVersion: "2.0.0",
      timezone: "Asia/Kolkata",
      logic: {
        initialState: "wait_payment",
        variables: { db: ["db.profile.score"], req: ["req.confirmed"] },
        states: {
          wait_payment: {
            kind: "step",
            screen: "PAYMENT_SCREEN",
            transitions: [
              {
                id: "tr_submit",
                event: "SUBMIT",
                when: { op: "eq", fact: "req.confirmed", value: true },
                target: "child_subflow",
              },
            ],
            defaultOutput: { prompt: "awaiting_submit" },
          },
          child_subflow: {
            kind: "subflow",
            flowRef: { flowId: "missing-child" },
            outputRoutes: { OK: "done_ok" },
            stub: {
              enabled: true,
              exitPort: "OK",
              outcome: { fromStub: true },
            },
          },
          done_ok: {
            kind: "terminal",
            exitPort: "COMPLETE",
            output: { completed: true },
          },
        },
      },
    });

    const handler = createLogicMcpHttpHandler({
      catalog,
      initialDocuments: [stepAndStubDoc],
      verifyBearerToken: async (token) =>
        token === "ro"
          ? { subject: "reader", permissions: ["logic_flow_read"] }
          : { subject: "writer", permissions: ["logic_flow_write"] },
    });

    // 1. save_flow starts a draft and leaves version 1 accessible.
    const saveRes = await postMcpRpc(
      handler,
      {
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: {
          name: "save_flow",
          arguments: {
            document: { ...stepAndStubDoc, name: "Step & Stub Flow v2" },
          },
        },
      },
      { headers: { authorization: "Bearer wr" } },
    );
    const { payload: savePayload } = parseToolJsonText(saveRes.json);
    expect(savePayload.version).toBe(1);
    expect(savePayload.draftHash).toEqual(expect.any(String));

    const listRes = await postMcpRpc(
      handler,
      {
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: { name: "list_flows", arguments: {} },
      },
      { headers: { authorization: "Bearer ro" } },
    );
    const { payload: listPayload } = parseToolJsonText(listRes.json);
    expect(listPayload.count).toBe(1);

    const getV1 = await postMcpRpc(
      handler,
      {
        jsonrpc: "2.0",
        id: 103,
        method: "tools/call",
        params: {
          name: "get_flow",
          arguments: {
            flowId: "step-stub-flow",
            version: "1",
            studioBaseUrl: "https://preview.example.test",
          },
        },
      },
      { headers: { authorization: "Bearer ro" } },
    );
    const { payload: v1Payload } = parseToolJsonText(getV1.json);
    expect(v1Payload.version).toBe(1);
    expect((v1Payload.document as LogicDocument).name).toBe("Step & Stub Flow");
    expect(String(v1Payload.shareUrl)).toStartWith(
      "https://preview.example.test#pako:",
    );

    // 2. dry_run_flow pauses at step state, then resumes with currentState + event and honors allowStubs
    const pausedRes = await postMcpRpc(
      handler,
      {
        jsonrpc: "2.0",
        id: 104,
        method: "tools/call",
        params: {
          name: "dry_run_flow",
          arguments: {
            flowId: "step-stub-flow",
            snapshot: { db: {}, req: { "req.confirmed": false } },
            clock: { nowIso: "2026-11-25T10:00:00.000Z" },
          },
        },
      },
      { headers: { authorization: "Bearer ro" } },
    );
    const { payload: pausedPayload } = parseToolJsonText(pausedRes.json);
    expect(pausedPayload.status).toBe("waiting_for_event");
    expect(pausedPayload.finalState).toBe("wait_payment");

    const resumedStubbedRes = await postMcpRpc(
      handler,
      {
        jsonrpc: "2.0",
        id: 105,
        method: "tools/call",
        params: {
          name: "dry_run_flow",
          arguments: {
            flowId: "step-stub-flow",
            snapshot: { db: {}, req: { "req.confirmed": true } },
            clock: { nowIso: "2026-11-25T10:00:00.000Z" },
            currentState: "wait_payment",
            event: "SUBMIT",
            allowStubs: true,
          },
        },
      },
      { headers: { authorization: "Bearer ro" } },
    );
    const { payload: resumedPayload } = parseToolJsonText(
      resumedStubbedRes.json,
    );
    expect(resumedPayload.status).toBe("completed");
    expect(resumedPayload.exitPort).toBe("COMPLETE");
    expect(resumedPayload.outcome).toEqual({
      fromStub: true,
      completed: true,
    });

    // 3. Read-only caller can run extract_subflow with persist: false; invalid entryStateId returns tool error
    const roExtractDry = await postMcpRpc(
      handler,
      {
        jsonrpc: "2.0",
        id: 106,
        method: "tools/call",
        params: {
          name: "extract_subflow",
          arguments: {
            flowId: "step-stub-flow",
            stateIds: ["child_subflow", "done_ok"],
            subflowId: "child-ro-ok",
            subflowName: "Child RO OK",
            entryStateId: "child_subflow",
            persist: false,
          },
        },
      },
      { headers: { authorization: "Bearer ro" } },
    );
    const { result: roExResult, payload: roExPayload } = parseToolJsonText(
      roExtractDry.json,
    );
    expect(roExResult.isError).toBeUndefined();
    expect(roExPayload.persisted).toBe(false);

    // 4. REST /api/catalog, /api/flows, /api/validate, /api/bulk-test, /api/extract-subflow, and 400 malformed JSON
    const catRest = await handler(
      new Request("http://localhost/api/catalog?namespace=req", {
        headers: { authorization: "Bearer ro" },
      }),
    );
    expect(catRest.status).toBe(200);
    const catJson = (await catRest.json()) as { count: number };
    expect(catJson.count).toBe(1);

    const flowsRest = await handler(
      new Request("http://localhost/api/flows", {
        headers: { authorization: "Bearer ro" },
      }),
    );
    expect(flowsRest.status).toBe(200);
    expect(((await flowsRest.json()) as { count: number }).count).toBe(1);

    const validateRest = await handler(
      new Request("http://localhost/api/validate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer ro",
        },
        body: JSON.stringify({ document: stepAndStubDoc }),
      }),
    );
    expect(validateRest.status).toBe(200);
    expect(((await validateRest.json()) as { valid: boolean }).valid).toBe(
      true,
    );

    const bulkRest = await handler(
      new Request("http://localhost/api/bulk-test", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer ro",
        },
        body: JSON.stringify({
          flowId: "step-stub-flow",
          strategy: "pairwise",
        }),
      }),
    );
    expect(bulkRest.status).toBe(200);
    expect(
      ((await bulkRest.json()) as { coverage: { totalRuns: number } }).coverage
        .totalRuns,
    ).toBeGreaterThan(0);

    const badExtractRest = await handler(
      new Request("http://localhost/api/extract-subflow", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer wr",
        },
        body: JSON.stringify({
          flowId: "step-stub-flow",
          stateIds: ["done_ok"],
          subflowId: "bad-child",
          subflowName: "Bad Child",
          entryStateId: "not_in_selection",
        }),
      }),
    );
    expect(badExtractRest.status).toBe(400);

    const malformedJsonRest = await handler(
      new Request("http://localhost/api/evaluate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer ro",
        },
        body: "{bad-json",
      }),
    );
    expect(malformedJsonRest.status).toBe(400);

    // 5. GET /mcp without Accept: text/event-stream returns 406
    const badAcceptGet = await handler(
      new Request("http://localhost/mcp", {
        method: "GET",
        headers: { authorization: "Bearer ro" },
      }),
    );
    expect(badAcceptGet.status).toBe(406);
  });

  test("llms.txt & get_flow_schema_guide match tools/list, resources/list, and /openapi.json", async () => {
    const catalog = buildTestCatalog();
    const doc = buildCounsellingReminderDoc();
    const handler = createLogicMcpHttpHandler({
      catalog,
      allowUnauthenticated: true,
      initialDocuments: [doc],
    });

    const toolsRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 201,
      method: "tools/list",
      params: {},
    });
    const toolNames = (
      (toolsRes.json.result as { tools: Array<{ name: string }> }).tools ?? []
    ).map((t) => t.name);

    const resList = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 202,
      method: "resources/list",
      params: {},
    });
    const resourceUris = (
      (
        resList.json.result as {
          resources: Array<{ uri: string }>;
        }
      ).resources ?? []
    ).map((r) => r.uri);

    const templatesRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 203,
      method: "resources/templates/list",
      params: {},
    });
    const templateUris = (
      (
        templatesRes.json.result as {
          resourceTemplates: Array<{ uriTemplate: string }>;
        }
      ).resourceTemplates ?? []
    ).map((r) => r.uriTemplate);

    const guideLlmsRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 204,
      method: "tools/call",
      params: {
        name: "get_flow_schema_guide",
        arguments: { format: "llms" },
      },
    });
    const { payload: guideLlmsPayload } = parseToolJsonText(guideLlmsRes.json);
    const guideLlms = String(guideLlmsPayload.markdown);

    const guidePromptRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 205,
      method: "tools/call",
      params: {
        name: "get_flow_schema_guide",
        arguments: { format: "prompt" },
      },
    });
    const { payload: guidePromptPayload } = parseToolJsonText(
      guidePromptRes.json,
    );
    const guidePrompt = String(guidePromptPayload.markdown);

    const openApiRes = await handler(
      new Request("http://localhost/openapi.json"),
    );
    const openApiJson = (await openApiRes.json()) as {
      paths: Record<string, unknown>;
    };
    const openApiPaths = Object.keys(openApiJson.paths);

    const llmsTxt = buildLlmsTxt({ catalog }, "https://api.example.test/logic");
    for (const text of [llmsTxt, guideLlms]) {
      for (const toolName of toolNames) {
        expect(text).toContain(`\`${toolName}\``);
      }
      for (const uri of resourceUris.filter(
        (u) => !u.startsWith("logic-flow://flows/"),
      )) {
        expect(text).toContain(`\`${uri}\``);
      }
      for (const tpl of templateUris) {
        expect(text).toContain(`\`${tpl}\``);
      }
      for (const apiPath of openApiPaths) {
        expect(text).toContain(apiPath);
      }
      expect(text).toContain("/mcp");
      expect(text).toContain("/.well-known/oauth-protected-resource");
      expect(text).toContain("/.well-known/oauth-authorization-server");
      expect(text).toContain("/llms.txt");
      expect(text).toContain("/agent-prompt.md");
      expect(text).toContain("/openapi.json");

      // Nonexistent/legacy names removed
      expect(text).not.toContain("`list_facts`");
      expect(text).not.toContain("`validate_flow`");
      expect(text).not.toContain("logic-flow://facts");
      expect(text).not.toContain("logic-flow://schema");
      expect(text).not.toContain("logic-flow://agent-prompt");
    }

    for (const apiPath of openApiPaths) {
      expect(guidePrompt).toContain(apiPath);
    }
    expect(guidePrompt).toContain("flowRef");
    expect(guidePrompt).toContain("outputRoutes");
    expect(guidePrompt).toContain("inputMap");
  });

  test("getOpenAiStrictJsonSchema includes subflow fields and rejects prototype-pollution keys in MCP", async () => {
    const catalog = buildTestCatalog();
    const strictSchema = getOpenAiStrictJsonSchema() as {
      properties: {
        states: {
          items: {
            required: string[];
            properties: Record<string, unknown>;
          };
        };
      };
    };
    const stateProps = strictSchema.properties.states.items;
    expect(stateProps.required).toEqual(
      expect.arrayContaining(["flowRef", "outputRoutes", "inputMap"]),
    );
    expect(stateProps.properties.flowRef).toBeDefined();
    expect(stateProps.properties.outputRoutes).toBeDefined();
    expect(stateProps.properties.inputMap).toBeDefined();

    // Round-trip strict subflow state
    const normalizedSubflow = normalizeOpenAiStrictToDocument(
      {
        id: "strict-parent",
        name: "Strict Parent",
        description: null,
        timezone: "UTC",
        initialState: "invoke_child",
        states: [
          {
            id: "invoke_child",
            kind: "subflow",
            label: "Invoke Child",
            hitPolicy: null,
            inputs: null,
            rows: null,
            rules: null,
            defaultTarget: "fallback_end",
            exitPort: null,
            output: null,
            flowRef: {
              flowId: "child-flow",
              version: "1",
              pinnedLogicHash: null,
            },
            outputRoutes: [{ key: "OK", value: "ok_end" }],
            inputMap: [{ key: "req.confirmed", value: "req.confirmed" }],
          },
          {
            id: "ok_end",
            kind: "terminal",
            label: null,
            hitPolicy: null,
            inputs: null,
            rows: null,
            rules: null,
            defaultTarget: null,
            exitPort: "OK",
            output: null,
            flowRef: null,
            outputRoutes: null,
            inputMap: null,
          },
          {
            id: "fallback_end",
            kind: "terminal",
            label: null,
            hitPolicy: null,
            inputs: null,
            rows: null,
            rules: null,
            defaultTarget: null,
            exitPort: "FALLBACK",
            output: null,
            flowRef: null,
            outputRoutes: null,
            inputMap: null,
          },
        ],
      },
      { catalog },
    );
    expect(normalizedSubflow.logic.states.invoke_child?.kind).toBe("subflow");

    // Reject __proto__ / constructor in strictDocument
    for (const badKey of ["__proto__", "constructor", "prototype"]) {
      expect(() =>
        normalizeOpenAiStrictToDocument({
          id: "bad-strict",
          name: "Bad Strict",
          timezone: "UTC",
          initialState: "end",
          states: [
            {
              id: "end",
              kind: "terminal",
              exitPort: "DONE",
              output: [{ key: badKey, value: "bad" }],
            },
          ],
        }),
      ).toThrow(/Forbidden object key/);

      expect(() =>
        normalizeOpenAiStrictToDocument({
          id: "bad-state-id",
          name: "Bad State Id",
          timezone: "UTC",
          initialState: badKey,
          states: [
            {
              id: badKey,
              kind: "terminal",
              exitPort: "DONE",
            },
          ],
        }),
      ).toThrow(/Forbidden object key/);

      expect(() =>
        normalizeOpenAiStrictToDocument({
          id: "bad-subflow-routes",
          name: "Bad Subflow Routes",
          timezone: "UTC",
          initialState: "sf",
          states: [
            {
              id: "sf",
              kind: "subflow",
              flowRef: { flowId: "child" },
              outputRoutes: [{ key: badKey, value: "end" }],
              inputMap: [],
            },
            { id: "end", kind: "terminal", exitPort: "DONE" },
          ],
        }),
      ).toThrow(/Forbidden object key/);
    }

    // Reject __proto__ / constructor in subflows map via MCP tool calls & direct ops
    const handler = createLogicMcpHttpHandler({
      catalog,
      allowUnauthenticated: true,
    });
    const doc = buildCounsellingReminderDoc();
    const poisonedSubflows = JSON.parse(
      `{"__proto__": ${JSON.stringify(doc)}}`,
    ) as Record<string, unknown>;

    const ops = createLogicMcpOperations(
      { catalog },
      new MemoryStorageAdapter([doc]),
    );
    const directProtoRes = await ops.validateAndAnalyzeFlow({
      document: doc,
      subflows: poisonedSubflows,
    });
    expect(directProtoRes.valid).toBe(false);
    expect(String(directProtoRes.error)).toContain("Forbidden object key");

    const constructorSubflows = { constructor: doc };
    const valRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 301,
      method: "tools/call",
      params: {
        name: "validate_and_analyze_flow",
        arguments: {
          document: doc,
          subflows: constructorSubflows,
        },
      },
    });
    const { payload: valPayload } = parseToolJsonText(valRes.json);
    expect(valPayload.valid).toBe(false);
    expect(String(valPayload.error)).toContain("Forbidden object key");

    const dryRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 302,
      method: "tools/call",
      params: {
        name: "dry_run_flow",
        arguments: {
          document: doc,
          subflows: constructorSubflows,
        },
      },
    });
    const dryResult = dryRes.json.result as {
      isError?: boolean;
      structuredContent?: { code?: string; error?: string };
    };
    expect(dryResult.isError).toBe(true);
    expect(dryResult.structuredContent?.code).toBe("VALIDATION_ERROR");
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  test("appHtml blocks javascript: studio links, escapes </script>, tightens postMessage, and aligns UI state", async () => {
    expect(isSafeStudioUrl("https://studio.example.test/logic#pako:abc")).toBe(
      true,
    );
    expect(isSafeStudioUrl("http://localhost:3000/studio")).toBe(true);
    expect(isSafeStudioUrl("/studio#pako:abc")).toBe(true);
    expect(isSafeStudioUrl("#pako:abc")).toBe(true);
    expect(isSafeStudioUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeStudioUrl("  JaVaScRiPt:alert(1)")).toBe(false);
    expect(isSafeStudioUrl("data:text/html,<script>alert(1)</script>")).toBe(
      false,
    );
    expect(isSafeStudioUrl("vbscript:msgbox(1)")).toBe(false);
    expect(isSafeStudioUrl("//evil.example.com")).toBe(false);

    const docWithScriptTag = createLogicDocument({
      id: "xss-check",
      name: "Flow </script><script>alert(1)</script>",
      factCatalogVersion: "2.0.0",
      logic: {
        initialState: "done",
        variables: { db: [], req: [] },
        states: {
          done: {
            kind: "terminal",
            exitPort: "OK",
            output: { msg: "</script><img src=x onerror=alert(1)>" },
          },
        },
      },
    });

    const html = buildLogicFlowAppHtml({
      title: docWithScriptTag.name,
      studioBaseUrl: "javascript:alert(document.domain)",
      initialDocument: docWithScriptTag,
    });

    // Unsafe javascript: studioBaseUrl is omitted from boot payload and guarded in JS
    expect(html).not.toContain("javascript:alert(document.domain)");
    // </script> is escaped inside __lf_boot JSON and HTML title/h1
    const bootMatch =
      /<script id="__lf_boot" type="application\/json">([\s\S]*?)<\/script>/.exec(
        html,
      );
    expect(bootMatch).toBeTruthy();
    expect(bootMatch?.[1]).not.toContain("</script>");
    expect(bootMatch?.[1]).toContain("\\u003c/script\\u003e");
    expect(html).toContain("&lt;/script&gt;");

    // Regression checks for APP_JS security & UI polish
    expect(html).toContain("function isSafeStudioUrl(url)");
    expect(html).toContain(
      "if (!hasParentHost() || event.source !== window.parent) return;",
    );
    expect(html).toContain("validate_and_analyze_flow");
    expect(html).not.toContain("validate_flow");
    expect(html).toContain("state.evaluation = null;");
    expect(html).toContain(
      "step && !step.matchedRuleId && step.nextState === node.defaultTarget",
    );
    expect(html).toContain('"derived." + asg.key');
    expect(html).toContain(
      "Object.prototype.hasOwnProperty.call(states, state.selectedStateId)",
    );

    // Server shareUrl builder also strips unsafe studioBaseUrl schemes
    const catalog = buildTestCatalog();
    const handler = createLogicMcpHttpHandler({
      catalog,
      allowUnauthenticated: true,
      initialDocuments: [docWithScriptTag],
    });
    const shareRes = await postMcpRpc(handler, {
      jsonrpc: "2.0",
      id: 401,
      method: "tools/call",
      params: {
        name: "validate_and_analyze_flow",
        arguments: {
          document: docWithScriptTag,
          studioBaseUrl: "javascript:alert(1)",
        },
      },
    });
    const { payload: sharePayload } = parseToolJsonText(shareRes.json);
    expect(String(sharePayload.shareUrl)).toStartWith("#pako:");
    expect(String(sharePayload.previewUrl)).toStartWith("#pako:");
  });

  test("stateful sessions enforce per-request authInfo & authSubject, and malformed flowId encoding fails cleanly", async () => {
    const catalog = buildTestCatalog();
    const doc = buildCounsellingReminderDoc();
    let currentPermissions = ["logic_flow_write"];

    const handler = createLogicMcpHttpHandler({
      catalog,
      initialDocuments: [doc],
      enableStatefulSessions: true,
      requireAuth: true,
      verifyBearerToken: async (token) => {
        if (token === "user-a-token") {
          return {
            subject: "user-a",
            permissions: currentPermissions,
          };
        }
        if (token === "user-b-token") {
          return {
            subject: "user-b",
            permissions: ["logic_flow_write"],
          };
        }
        return null;
      },
    });

    // Initialize session as user-a with write scope
    const initRes = await postMcpRpc(
      handler,
      {
        jsonrpc: "2.0",
        id: 501,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "auth-client", version: "1.0.0" },
        },
      },
      { headers: { authorization: "Bearer user-a-token" } },
    );
    expect(initRes.status).toBe(200);
    const sid = initRes.headers.get("mcp-session-id") ?? "";
    expect(sid).toBeTruthy();

    // Different authenticated subject gets 403 session owner mismatch
    const hijackRes = await postMcpRpc(
      handler,
      { jsonrpc: "2.0", id: 502, method: "tools/list", params: {} },
      {
        headers: {
          authorization: "Bearer user-b-token",
          "mcp-session-id": sid,
        },
      },
    );
    expect(hijackRes.status).toBe(403);

    // Same subject with downgraded token permissions uses extra.authInfo -> FORBIDDEN on save_flow
    currentPermissions = ["logic_flow_read"];
    const downgradedSave = await postMcpRpc(
      handler,
      {
        jsonrpc: "2.0",
        id: 503,
        method: "tools/call",
        params: { name: "save_flow", arguments: { document: doc } },
      },
      {
        headers: {
          authorization: "Bearer user-a-token",
          "mcp-session-id": sid,
        },
      },
    );
    expect(downgradedSave.status).toBe(200);
    const downgradedResult = downgradedSave.json.result as {
      isError?: boolean;
      structuredContent?: { code?: string };
    };
    expect(downgradedResult.isError).toBe(true);
    expect(downgradedResult.structuredContent?.code).toBe("FORBIDDEN");

    // Malformed percent-encoding in flowId returns clean error instead of crashing
    const badRestFlow = await handler(
      new Request("http://localhost/api/flows/%E0%A4%A", {
        headers: { authorization: "Bearer user-a-token" },
      }),
    );
    expect(badRestFlow.status).toBe(400);

    const badMcpResource = await postMcpRpc(
      handler,
      {
        jsonrpc: "2.0",
        id: 504,
        method: "resources/read",
        params: { uri: "logic-flow://flows/%E0%A4%A" },
      },
      {
        headers: {
          authorization: "Bearer user-a-token",
          "mcp-session-id": sid,
        },
      },
    );
    expect(badMcpResource.status).toBe(200);
    expect(badMcpResource.json.error).toBeDefined();
  });
});
