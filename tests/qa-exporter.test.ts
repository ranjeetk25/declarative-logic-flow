import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli";
import { runBulkSuite, verifyConformanceBundle } from "../src/contract";
import { defineFactCatalog } from "../src/core/catalog";
import { createLogicDocument } from "../src/core/manifest";
import type { LogicDocument } from "../src/core/types";
import { generateQaAutomationPack } from "../src/qa";
import { generateShareableQaAutomationPack } from "../src/qa/exporter";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "logic-flow-qa-"));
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

function buildQaCatalog() {
  return defineFactCatalog({
    version: "2.0.0",
    defaultTimezone: "Asia/Kolkata",
    sources: {
      profile: {
        table: "profile",
        primaryKey: "id",
        entityIdKey: "profileId",
        rowStrategy: "singleByPk",
      },
      cohortMember: {
        table: "cohort_members",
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
        label: "Counselling Tier",
        valueType: "enum",
        nullable: true,
        allowedValues: [
          { value: "TIER_1", label: "Tier 1" },
          { value: "TIER_2", label: "Tier 2" },
        ],
        sourceId: "profile",
        column: "meta",
        jsonPath: "$.tier",
      },
      "db.cohort.tags": {
        namespace: "db",
        label: "Cohort Tags",
        valueType: "string[]",
        sourceId: "cohortMember",
        column: "tags",
      },
      "db.cohort.slotDate": {
        namespace: "db",
        label: "Qualifier Slot",
        valueType: "date",
        sourceId: "cohortMember",
        column: "slot_date",
      },
      "req.channel": {
        namespace: "req",
        label: "Channel",
        valueType: "enum",
        allowedValues: [
          { value: "WEB", label: "Web" },
          { value: "APP", label: "Mobile App" },
        ],
      },
      "req.promoNote": {
        namespace: "req",
        label: "Promo Note",
        valueType: "string",
        nullable: true,
      },
      "req.hasPaid": {
        namespace: "req",
        label: "Has Paid",
        valueType: "boolean",
      },
    },
  });
}

function buildQaDocV1(): LogicDocument {
  return createLogicDocument({
    id: "counselling-router",
    name: "Counselling Router",
    description: "Routes applicant into counselling tier buckets.",
    version: 1,
    factCatalogVersion: "2.0.0",
    timezone: "Asia/Kolkata",
    interface: {
      inputs: ["db.profile.tier", "req.channel", "req.hasPaid"],
      exitPorts: {
        FAST_TRACK: {
          description: "Eligible for priority slot",
          outputKeys: ["bucket", "priority", "extraPortKey"],
        },
        STANDARD: {
          description: "Standard queue",
          outputKeys: ["bucket"],
        },
      },
    },
    logic: {
      initialState: "route_tier",
      variables: {
        db: ["db.profile.tier"],
        req: ["req.channel", "req.hasPaid"],
      },
      states: {
        route_tier: {
          kind: "branch",
          rules: [
            {
              id: "rule_fast_track",
              when: {
                op: "all",
                conditions: [
                  { op: "eq", fact: "db.profile.tier", value: "TIER_1" },
                  { op: "eq", fact: "req.hasPaid", value: true },
                ],
              },
              target: "fast_track",
              output: { ruleNote: "vip" },
            },
          ],
          defaultTarget: "standard",
        },
        fast_track: {
          kind: "terminal",
          exitPort: "FAST_TRACK",
          output: { bucket: "fast", priority: 1, note: 'quote "here", ok' },
        },
        standard: {
          kind: "terminal",
          exitPort: "STANDARD",
          output: { bucket: "standard", priority: 2 },
        },
      },
    },
    conformanceVectors: [
      {
        id: 'Case, 1 "VIP"',
        description: 'Handles comma, "quotes",\nand newline cleanly',
        snapshot: {
          db: { "db.profile.tier": "TIER_1" },
          req: { "req.channel": "WEB", "req.hasPaid": true },
        },
        clock: { nowIso: "2026-11-25T10:00:00.000Z", timezone: "Asia/Kolkata" },
        expected: {
          status: "completed",
          finalState: "fast_track",
          exitPort: "FAST_TRACK",
          outcome: {
            ruleNote: "vip",
            bucket: "fast",
            priority: 1,
            note: 'quote "here", ok',
          },
          matchedRuleIds: ["rule_fast_track"],
        },
      },
      {
        id: "case_2_waiting",
        description: "Standard fallback",
        snapshot: {
          db: { "db.profile.tier": "TIER_2" },
          req: { "req.channel": "APP", "req.hasPaid": false },
        },
        clock: { nowIso: "2026-11-25T10:00:00.000Z", timezone: "Asia/Kolkata" },
        expected: {
          status: "completed",
          finalState: "standard",
          exitPort: "STANDARD",
          outcome: { bucket: "standard", priority: 2 },
        },
      },
    ],
  });
}

function buildQaDocV2(): LogicDocument {
  return createLogicDocument({
    id: "counselling-router",
    name: "Counselling Router",
    description: "Routes applicant into counselling tier buckets (v2).",
    version: 2,
    factCatalogVersion: "2.0.0",
    timezone: "Asia/Kolkata",
    interface: {
      inputs: [
        "db.profile.tier",
        "db.cohort.tags",
        "req.channel",
        "req.hasPaid",
        "req.promoNote",
      ],
      exitPorts: {
        FAST_TRACK: {
          description: "Eligible for priority slot",
          outputKeys: ["bucket", "priority"],
        },
        ESCALATED: {
          description: "Manual review",
          outputKeys: ["bucket"],
        },
      },
    },
    logic: {
      initialState: "route_tier",
      variables: {
        db: ["db.profile.tier", "db.cohort.tags"],
        req: ["req.channel", "req.hasPaid", "req.promoNote"],
      },
      states: {
        route_tier: {
          kind: "branch",
          rules: [
            {
              id: "rule_fast_track",
              when: {
                op: "all",
                conditions: [
                  { op: "eq", fact: "db.profile.tier", value: "TIER_1" },
                  { op: "eq", fact: "req.hasPaid", value: true },
                ],
              },
              target: "fast_track",
            },
            {
              id: "rule_escalate_vip",
              when: {
                op: "containsAny",
                fact: "db.cohort.tags",
                value: ["VIP"],
              },
              target: "escalated",
            },
          ],
          defaultTarget: "escalated",
        },
        fast_track: {
          kind: "terminal",
          exitPort: "FAST_TRACK",
          output: { bucket: "fast", priority: 1 },
        },
        escalated: {
          kind: "terminal",
          exitPort: "ESCALATED",
          output: { bucket: "escalated" },
        },
      },
    },
    conformanceVectors: buildQaDocV1().contract.conformanceVectors,
  });
}

describe("generateQaAutomationPack", () => {
  test("shareable automation uses synthetic cases and omits stored fixtures", () => {
    const doc = buildQaDocV1();
    const pack = generateShareableQaAutomationPack(doc, {
      catalog: buildQaCatalog(),
      endpointPath: "/flows/qa-flow/dry-run",
      dryRunTarget: "v1",
    });
    expect(pack.vectors.length).toBeGreaterThan(0);
    expect(pack.vectors.every((vector) => vector.source !== "golden")).toBe(
      true,
    );
    expect(JSON.stringify(pack)).not.toContain(
      doc.contract.conformanceVectors[0]?.description,
    );
    expect(pack.playwrightSpecTs).toContain('target: "v1",');
  });

  test("produces OpenAPI 3.1.0 derived from manifest, catalog, exitPorts, and outputs", () => {
    const catalog = buildQaCatalog();
    const doc = buildQaDocV1();
    const pack = generateQaAutomationPack(doc, {
      catalog,
      baseUrl: "https://api.example.com",
      endpointPath: "/flows/counselling/execute",
    });

    expect(pack.flowId).toBe(doc.id);
    expect(pack.logicHash).toBe(doc.contract.logicHash);
    expect(pack.regressionDiffMarkdown).toBeNull();

    const spec = pack.openApiSpec as {
      openapi: string;
      paths: Record<string, unknown>;
      components: {
        schemas: {
          EntityIds: {
            properties: Record<string, unknown>;
            required: string[];
          };
          ReqFacts: {
            properties: Record<string, { type?: unknown; enum?: unknown[] }>;
          };
          DbFacts: {
            properties: Record<string, { type?: unknown; enum?: unknown[] }>;
          };
          EvaluationResult: {
            properties: {
              finalState: { enum: string[] };
              exitPort: { type: string[]; enum: Array<string | null> };
              outcome: { properties: Record<string, unknown> };
            };
          };
        };
      };
    };

    expect(spec.openapi).toBe("3.1.0");
    expect(Object.keys(spec.paths).sort()).toEqual([
      "/dry-run",
      "/execute",
      "/qa-pack",
    ]);

    expect(
      spec.components.schemas.EntityIds.properties.profileId,
    ).toBeDefined();
    expect(spec.components.schemas.EntityIds.required).toEqual(["profileId"]);

    expect(
      spec.components.schemas.ReqFacts.properties["req.channel"]?.enum,
    ).toEqual(["WEB", "APP"]);
    expect(
      spec.components.schemas.ReqFacts.properties["req.hasPaid"]?.type,
    ).toBe("boolean");

    expect(
      spec.components.schemas.DbFacts.properties["db.profile.tier"]?.type,
    ).toEqual(["string", "null"]);
    expect(
      spec.components.schemas.DbFacts.properties["db.profile.tier"]?.enum,
    ).toEqual(["TIER_1", "TIER_2", null]);

    expect(
      spec.components.schemas.EvaluationResult.properties.finalState.enum,
    ).toEqual(["fast_track", "route_tier", "standard"]);
    expect(
      spec.components.schemas.EvaluationResult.properties.exitPort.enum,
    ).toEqual(["FAST_TRACK", "STANDARD", null]);
    expect(
      Object.keys(
        spec.components.schemas.EvaluationResult.properties.outcome.properties,
      ).sort(),
    ).toEqual(["bucket", "extraPortKey", "note", "priority", "ruleNote"]);
  });

  test("generates Bruno .bru files, Postman v2.1, RFC 4180 CSV, Playwright spec, and bulk vectors when available", () => {
    const catalog = buildQaCatalog();
    const doc = buildQaDocV1();
    const pack = generateQaAutomationPack(doc, {
      catalog,
      baseUrl: "http://127.0.0.1:4010",
      endpointPath: "/api/execute",
    });

    // Golden vectors are always present
    expect(pack.vectors.length).toBeGreaterThanOrEqual(2);
    expect(pack.vectors[0]?.source).toBe("golden");
    expect(pack.vectors[0]?.expected.matchedRuleIds).toEqual([
      "rule_fast_track",
    ]);

    // Probe whether Track A runBulkSuite is live or stubbed
    let bulkLive = false;
    try {
      const bulk = runBulkSuite(doc, catalog);
      bulkLive = bulk.cases.length > 0;
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message.startsWith("NOT_IMPLEMENTED")).toBe(true);
    }
    if (bulkLive) {
      expect(pack.vectors.some((v) => v.source !== "golden")).toBe(true);
    }

    // Bruno files
    const envFile = pack.brunoFiles.find(
      (f) => f.filename === "environments/local.bru",
    );
    expect(envFile?.content).toContain("baseUrl: http://127.0.0.1:4010");
    const firstCaseBru = pack.brunoFiles.find((f) =>
      f.filename.startsWith("cases/001-"),
    );
    expect(firstCaseBru).toBeDefined();
    expect(firstCaseBru?.filename).toMatch(/^cases\/001-[a-z0-9-]+\.bru$/);
    expect(firstCaseBru?.content).toContain("meta {");
    expect(firstCaseBru?.content).toContain("post {");
    expect(firstCaseBru?.content).toContain("url: {{baseUrl}}/api/execute");
    expect(firstCaseBru?.content).toContain("headers {");
    expect(firstCaseBru?.content).toContain("body:json {");
    expect(firstCaseBru?.content).toContain("assert {");
    expect(firstCaseBru?.content).toContain("tests {");

    // Postman v2.1
    const postman = pack.postmanCollection as {
      info: { schema: string };
      item: Array<{
        event: Array<{ script: { exec: string[] } }>;
      }>;
    };
    expect(postman.info.schema).toBe(
      "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    );
    const execScript = postman.item[0]?.event[0]?.script.exec.join("\n") ?? "";
    expect(execScript).toContain("pm.test(");
    expect(execScript).toContain("pm.response.to.have.status(200)");
    expect(execScript).toContain("json.finalState");
    expect(execScript).toContain("json.exitPort");
    expect(execScript).toContain("json.outcome");
    expect(execScript).toContain("json.trace.logicHash");

    // RFC 4180 CSV escaping for commas, doubled quotes, and newlines
    expect(pack.vectorsCsv).toContain('"Case, 1 ""VIP"""');
    expect(pack.vectorsCsv).toContain(
      '"Handles comma, ""quotes"",\nand newline cleanly"',
    );
    expect(pack.vectorsCsv).toContain('""here\\""');
    expect(pack.vectorsCsv).toContain("\r\n");

    // Playwright spec
    expect(pack.playwrightSpecTs).toContain(
      'import { expect, test } from "@playwright/test";',
    );
    expect(pack.playwrightSpecTs).toContain("const VECTORS");
    expect(pack.playwrightSpecTs).toContain("expect(body.finalState).toBe");
    expect(pack.playwrightSpecTs).toContain(
      "expect(body.trace.logicHash).toBe",
    );
  });

  test("generates structural & behavioral regressionDiffMarkdown when previousDocument is provided", () => {
    const catalog = buildQaCatalog();
    const v1 = buildQaDocV1();
    const v2 = buildQaDocV2();

    const pack = generateQaAutomationPack(v2, {
      catalog,
      previousDocument: v1,
    });

    const diff = pack.regressionDiffMarkdown;
    expect(diff).not.toBeNull();
    expect(diff).toContain("# Regression Diff: counselling-router");
    expect(diff).toContain(v1.contract.logicHash);
    expect(diff).toContain(v2.contract.logicHash);
    expect(diff).toContain("Added DB facts: db.cohort.tags");
    expect(diff).toContain("Added request facts: req.promoNote");
    expect(diff).toContain("Added exit ports: ESCALATED");
    expect(diff).toContain("Removed exit ports: STANDARD");
    expect(diff).toContain("Added state `escalated` (terminal)");
    expect(diff).toContain("Removed state `standard` (terminal)");
    expect(diff).toContain("added rules [rule_escalate_vip]");
  });
});

describe("CLI runCli", () => {
  function makeCapturedIo() {
    const stdout: string[] = [];
    const stderr: string[] = [];
    return {
      io: {
        stdout: (text: string) => stdout.push(text),
        stderr: (text: string) => stderr.push(text),
      },
      stdout,
      stderr,
    };
  }

  test("supports --help, validate, qa-export, test, and error exits", async () => {
    const dir = await makeTempDir();
    const catalog = buildQaCatalog();
    const docV1 = buildQaDocV1();
    const docV2 = buildQaDocV2();

    const catalogFile = join(dir, "catalog.json");
    const flowV1File = join(dir, "flow.v1.json");
    const flowV2File = join(dir, "flow.v2.json");
    const badHashFile = join(dir, "bad-hash.json");
    const outDir = join(dir, "qa-out");

    await writeFile(catalogFile, JSON.stringify(catalog, null, 2), "utf8");
    await writeFile(flowV1File, JSON.stringify(docV1, null, 2), "utf8");
    await writeFile(flowV2File, JSON.stringify(docV2, null, 2), "utf8");
    await writeFile(
      badHashFile,
      JSON.stringify(
        {
          ...docV1,
          contract: { ...docV1.contract, logicHash: "sha256:bad" },
        },
        null,
        2,
      ),
      "utf8",
    );

    // --help
    const helpIo = makeCapturedIo();
    expect(await runCli(["--help"], helpIo.io)).toBe(0);
    expect(helpIo.stdout.join("\n")).toContain("Usage: logic-flow");

    // unknown command
    const unknownIo = makeCapturedIo();
    expect(await runCli(["nope"], unknownIo.io)).toBe(1);
    expect(unknownIo.stderr.join("\n")).toContain("Unknown command");

    // validate valid flow + catalog
    const valIo = makeCapturedIo();
    expect(
      await runCli(
        ["validate", flowV1File, "--catalog", catalogFile],
        valIo.io,
      ),
    ).toBe(0);
    const valJson = JSON.parse(valIo.stdout.join("\n")) as {
      ok: boolean;
      flowId: string;
    };
    expect(valJson.ok).toBe(true);
    expect(valJson.flowId).toBe("counselling-router");

    // validate tampered logicHash fails
    const badValIo = makeCapturedIo();
    expect(await runCli(["validate", badHashFile], badValIo.io)).toBe(1);
    expect(badValIo.stderr.join("\n")).toContain("Logic hash mismatch");

    // qa-export writes all artifacts to --out
    const qaIo = makeCapturedIo();
    expect(
      await runCli(
        [
          "qa-export",
          flowV2File,
          "--catalog",
          catalogFile,
          "--prev",
          flowV1File,
          "--out",
          outDir,
          "--base-url",
          "https://qa.example.com",
          "--endpoint",
          "/api/execute",
        ],
        qaIo.io,
      ),
    ).toBe(0);

    const openApiRaw = await readFile(join(outDir, "openapi.json"), "utf8");
    expect(JSON.parse(openApiRaw).openapi).toBe("3.1.0");
    const diffRaw = await readFile(join(outDir, "regression-diff.md"), "utf8");
    expect(diffRaw).toContain("# Regression Diff: counselling-router");
    const specRaw = await readFile(join(outDir, "logic-flow.spec.ts"), "utf8");
    expect(specRaw).toContain("https://qa.example.com");

    // test subcommand: behaves cleanly whether Track A is live or stubbed
    const testIo = makeCapturedIo();
    const testExit = await runCli(
      ["test", flowV1File, "--catalog", catalogFile],
      testIo.io,
    );
    let conformanceLive = false;
    try {
      verifyConformanceBundle(docV1, catalog);
      conformanceLive = true;
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message.startsWith("NOT_IMPLEMENTED")).toBe(true);
    }
    if (conformanceLive) {
      expect(testExit).toBe(0);
    } else {
      expect(testExit).toBe(1);
      expect(testIo.stderr.join("\n")).toContain("NOT_IMPLEMENTED");
    }

    // test invalid strategy fails cleanly
    const badStrategyIo = makeCapturedIo();
    expect(
      await runCli(
        ["test", flowV1File, "--bulk", "--strategy", "invalidStrategy"],
        badStrategyIo.io,
      ),
    ).toBe(1);
    expect(badStrategyIo.stderr.join("\n")).toContain("invalid strategy");
  });
});
