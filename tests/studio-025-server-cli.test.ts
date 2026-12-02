import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runCli } from "../src/cli";
import {
  type ConformanceVector,
  type LogicDocument,
  createLogicDocument,
  defineFactCatalog,
} from "../src/core";
import {
  type StudioParityReport,
  loadStudioFiles,
  parseStudioFlow,
} from "../src/studio/files";
import { startStudioServer } from "../src/studio/server";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "logic-flow-studio-025-"));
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

function buildGenericCatalog() {
  return defineFactCatalog({
    version: "1.0.0",
    defaultTimezone: "UTC",
    sources: {
      customer: {
        table: "customers",
        primaryKey: "id",
        entityIdKey: "customerId",
        rowStrategy: "singleByPk",
      },
    },
    facts: {
      "req.orderTotal": {
        namespace: "req",
        label: "Order Total",
        valueType: "number",
      },
      "req.inStock": {
        namespace: "req",
        label: "In Stock",
        valueType: "boolean",
      },
      "db.customerTier": {
        namespace: "db",
        label: "Customer Tier",
        valueType: "enum",
        allowedValues: [
          { value: "GOLD", label: "Gold" },
          { value: "STANDARD", label: "Standard" },
        ],
        sourceId: "customer",
        column: "tier",
      },
    },
  });
}

function buildChildInventoryFlow(name = "Inventory Check"): LogicDocument {
  return createLogicDocument({
    id: "inventory-check",
    name,
    version: 1,
    factCatalogVersion: "1.0.0",
    timezone: "UTC",
    interface: {
      inputs: ["req.inStock"],
      exitPorts: {
        IN_STOCK: { outputKeys: ["stockStatus"] },
        OUT_OF_STOCK: { outputKeys: ["stockStatus"] },
      },
    },
    logic: {
      initialState: "check_stock",
      variables: { db: [], req: ["req.inStock"] },
      states: {
        check_stock: {
          kind: "branch",
          rules: [
            {
              id: "rule_available",
              label: "Item available",
              when: { op: "truthy", fact: "req.inStock" },
              target: "in_stock",
            },
          ],
          defaultTarget: "out_of_stock",
        },
        in_stock: {
          kind: "terminal",
          exitPort: "IN_STOCK",
          output: { stockStatus: "AVAILABLE" },
        },
        out_of_stock: {
          kind: "terminal",
          exitPort: "OUT_OF_STOCK",
          output: { stockStatus: "BACKORDERED" },
        },
      },
    },
    conformanceVectors: [
      {
        id: "child_in_stock",
        snapshot: { db: {}, req: { "req.inStock": true } },
        clock: { nowIso: "2026-06-01T10:00:00.000Z", timezone: "UTC" },
        expected: {
          status: "completed",
          finalState: "in_stock",
          exitPort: "IN_STOCK",
          outcome: { stockStatus: "AVAILABLE" },
        },
      },
    ],
  });
}

function buildParentOrderRoutingFlow(
  childDoc: LogicDocument,
  options?: { name?: string; vectors?: ConformanceVector[] },
): LogicDocument {
  return createLogicDocument({
    id: "order-routing",
    name: options?.name ?? "Order Routing",
    version: 1,
    factCatalogVersion: "1.0.0",
    timezone: "UTC",
    interface: {
      inputs: ["req.orderTotal", "req.inStock", "db.customerTier"],
      exitPorts: {
        APPROVED: { outputKeys: ["decision", "stockStatus"] },
        REVIEW_REQUIRED: { outputKeys: ["decision", "stockStatus"] },
      },
    },
    logic: {
      initialState: "invoke_inventory",
      variables: {
        db: ["db.customerTier"],
        req: ["req.orderTotal", "req.inStock"],
      },
      states: {
        invoke_inventory: {
          kind: "subflow",
          label: "Check inventory subflow",
          flowRef: {
            flowId: childDoc.id,
            version: String(childDoc.version ?? 1),
            pinnedLogicHash: childDoc.contract.logicHash,
          },
          outputRoutes: {
            IN_STOCK: "tier_check",
            OUT_OF_STOCK: "review",
          },
          defaultTarget: "review",
        },
        tier_check: {
          kind: "branch",
          rules: [
            {
              id: "rule_gold_fast_approve",
              label: "Gold tier auto approve",
              when: {
                op: "all",
                conditions: [
                  { op: "eq", fact: "db.customerTier", value: "GOLD" },
                  { op: "lte", fact: "req.orderTotal", value: 1000 },
                ],
              },
              target: "approved",
            },
          ],
          defaultTarget: "review",
        },
        approved: {
          kind: "terminal",
          exitPort: "APPROVED",
          output: { decision: "AUTO_APPROVED" },
        },
        review: {
          kind: "terminal",
          exitPort: "REVIEW_REQUIRED",
          output: { decision: "MANUAL_REVIEW" },
        },
      },
    },
    conformanceVectors: options?.vectors ?? [
      {
        id: "parent_gold_in_stock",
        snapshot: {
          db: { "db.customerTier": "GOLD" },
          req: { "req.inStock": true, "req.orderTotal": 250 },
        },
        clock: { nowIso: "2026-06-01T10:00:00.000Z", timezone: "UTC" },
        expected: {
          status: "completed",
          finalState: "approved",
          exitPort: "APPROVED",
          outcome: { decision: "AUTO_APPROVED", stockStatus: "AVAILABLE" },
        },
      },
      {
        id: "parent_out_of_stock",
        snapshot: {
          db: { "db.customerTier": "GOLD" },
          req: { "req.inStock": false, "req.orderTotal": 250 },
        },
        clock: { nowIso: "2026-06-01T10:00:00.000Z", timezone: "UTC" },
        expected: {
          status: "completed",
          finalState: "review",
          exitPort: "REVIEW_REQUIRED",
          outcome: { decision: "MANUAL_REVIEW", stockStatus: "BACKORDERED" },
        },
      },
    ],
  });
}

function buildTierTableFlow(): LogicDocument {
  return createLogicDocument({
    id: "tier-classifier",
    name: "Tier Classifier",
    version: 1,
    factCatalogVersion: "1.0.0",
    timezone: "UTC",
    interface: {
      inputs: ["db.customerTier", "req.orderTotal"],
      exitPorts: {
        STANDARD_QUEUE: { outputKeys: ["queue"] },
        PRIORITY_QUEUE: { outputKeys: ["queue"] },
      },
    },
    logic: {
      initialState: "classify_table",
      variables: { db: ["db.customerTier"], req: ["req.orderTotal"] },
      states: {
        classify_table: {
          kind: "decisionTable",
          hitPolicy: "FIRST",
          inputs: ["db.customerTier", "req.orderTotal"],
          rows: [
            {
              id: "row_priority",
              label: "Gold priority",
              cells: {
                "db.customerTier": {
                  op: "eq",
                  fact: "db.customerTier",
                  value: "GOLD",
                },
                "req.orderTotal": {
                  op: "gte",
                  fact: "req.orderTotal",
                  value: 500,
                },
              },
              target: "priority",
            },
          ],
          defaultTarget: "standard",
        },
        priority: {
          kind: "terminal",
          exitPort: "PRIORITY_QUEUE",
          output: { queue: "PRIORITY" },
        },
        standard: {
          kind: "terminal",
          exitPort: "STANDARD_QUEUE",
          output: { queue: "STANDARD" },
        },
      },
    },
  });
}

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

describe("Studio HTTP server deep-links, SPA routing, writable & parity", () => {
  test("serves GET/HEAD deep-link queries, extensionless SPA paths, sourcemaps, and 404s for unknown assets/flows", async () => {
    const dir = await makeTempDir();
    const catalog = buildGenericCatalog();
    const flow = buildChildInventoryFlow();
    await Promise.all([
      writeFile(join(dir, "inventory.flow.json"), JSON.stringify(flow)),
      writeFile(join(dir, "studio.js"), "console.info('studio');"),
      writeFile(join(dir, "studio.css"), "body { margin: 0; }"),
      writeFile(join(dir, "studio.js.map"), JSON.stringify({ version: 3 })),
      writeFile(join(dir, "studio.css.map"), JSON.stringify({ version: 3 })),
    ]);

    const files = await loadStudioFiles({ directory: dir });
    const server = await startStudioServer({
      files,
      catalog,
      port: 0,
      assets: pathToFileURL(`${dir}/`),
      write: false,
    });

    try {
      const deepLinkGet = await fetch(
        `${server.url}/?flowId=inventory-check&tab=graph&view=logic`,
      );
      expect(deepLinkGet.status).toBe(200);
      expect(deepLinkGet.headers.get("content-type")).toBe(
        "text/html; charset=utf-8",
      );
      const deepLinkHtml = await deepLinkGet.text();
      expect(deepLinkHtml).toContain('<main id="root">');
      expect(deepLinkHtml).toContain(
        `<title>${flow.name} · Logic Flow Studio</title>`,
      );

      const deepLinkHead = await fetch(
        `${server.url}/?flowId=inventory-check&tab=rules&view=explain`,
        { method: "HEAD" },
      );
      expect(deepLinkHead.status).toBe(200);
      expect(deepLinkHead.headers.get("content-type")).toBe(
        "text/html; charset=utf-8",
      );
      expect(await deepLinkHead.text()).toBe("");

      const spaRoute = await fetch(`${server.url}/workspace/inventory-check`);
      expect(spaRoute.status).toBe(200);
      expect(spaRoute.headers.get("content-type")).toBe(
        "text/html; charset=utf-8",
      );
      expect(await spaRoute.text()).toContain('<main id="root">');

      const spaExplain = await fetch(`${server.url}/explain?tab=trust`);
      expect(spaExplain.status).toBe(200);
      expect(await spaExplain.text()).toContain('<main id="root">');

      // Sourcemaps served when present
      expect((await fetch(`${server.url}/studio.js.map`)).status).toBe(200);
      expect((await fetch(`${server.url}/studio.css.map`)).status).toBe(200);

      // Unknown static asset extensions must return 404
      for (const path of [
        "/missing.js",
        "/missing.css",
        "/missing.map",
        "/unknown.json",
        "/favicon.ico",
        "/logo.png",
        "/icon.svg",
        "/font.woff2",
      ]) {
        const res = await fetch(`${server.url}${path}`);
        expect(res.status).toBe(404);
      }

      // Unknown /flows/* paths on GET and read-only PUT
      expect((await fetch(`${server.url}/flows/0`)).status).toBe(404);
      expect((await fetch(`${server.url}/flows/999`)).status).toBe(404);
      expect(
        (await fetch(`${server.url}/flows/999`, { method: "PUT" })).status,
      ).toBe(405);

      // Absent parity report returns 404 on /parity.json
      expect((await fetch(`${server.url}/parity.json`)).status).toBe(404);

      // Concurrent deep-link requests never share server-side mutable tab/flow state
      const [r1, r2, docRes] = await Promise.all([
        fetch(`${server.url}/?flowId=flow-a&tab=rules&view=policy`),
        fetch(`${server.url}/?flowId=flow-b&tab=playground&view=trust`),
        fetch(`${server.url}/document.json`),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(docRes.status).toBe(200);
      const docPayload = (await docRes.json()) as {
        writable?: boolean;
        parityReport?: StudioParityReport;
      };
      expect(docPayload.writable).toBe(false);
      expect(docPayload.parityReport).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  test("exposes writable flag, auto-discovered parity.json, and explicit --parity report on /document.json and /parity.json", async () => {
    const dir = await makeTempDir();
    const catalog = buildGenericCatalog();
    const flow = buildChildInventoryFlow();
    const autoParity: StudioParityReport = {
      suiteName: "core-parity",
      suites: 3,
      totalAssertions: 42,
      passedAssertions: 42,
      diffs: 0,
      ranAt: "2026-06-01T12:00:00.000Z",
      summary: "All tiers matched.",
    };
    const explicitParity: StudioParityReport = {
      suiteName: "explicit-parity",
      flowId: flow.id,
      logicHash: flow.contract.logicHash,
      serviceRevision: "revision-under-test",
      runner: "contract tests",
      timezone: null,
      catalogVersion: "inventory@1",
      seededCases: 90,
      propertyCases: 10,
      serviceRules: [
        { flowId: flow.id, ruleId: "has_inventory", label: "Has inventory" },
      ],
      serviceRuleInventoryComplete: true,
      suites: 5,
      totalAssertions: 100,
      passedAssertions: 99,
      diffs: 1,
      ranAt: "2026-06-01T13:00:00.000Z",
    };

    await Promise.all([
      writeFile(join(dir, "inventory.flow.json"), JSON.stringify(flow)),
      writeFile(join(dir, "parity.json"), JSON.stringify(autoParity)),
      writeFile(
        join(dir, "custom-parity.json"),
        JSON.stringify(explicitParity),
      ),
      writeFile(join(dir, "studio.js"), ""),
      writeFile(join(dir, "studio.css"), ""),
    ]);

    const autoFiles = await loadStudioFiles({ directory: dir });
    const writableServer = await startStudioServer({
      files: autoFiles,
      catalog,
      port: 0,
      assets: pathToFileURL(`${dir}/`),
      write: true,
    });

    try {
      const payload = await (
        await fetch(`${writableServer.url}/document.json`)
      ).json();
      expect(payload.writable).toBe(true);
      expect(payload.parityReport).toEqual(autoParity);

      const parityRes = await fetch(`${writableServer.url}/parity.json`);
      expect(parityRes.status).toBe(200);
      expect(await parityRes.json()).toEqual(autoParity);

      // PUT /flows/999 on writable server returns 404
      const missingFlowPut = await fetch(`${writableServer.url}/flows/999`, {
        method: "PUT",
        headers: {
          Origin: writableServer.url,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(flow),
      });
      expect(missingFlowPut.status).toBe(404);
    } finally {
      await writableServer.close();
    }

    const explicitFiles = await loadStudioFiles({
      directory: dir,
      parityReportPath: join(dir, "custom-parity.json"),
    });
    const explicitServer = await startStudioServer({
      files: explicitFiles,
      catalog,
      port: 0,
      assets: pathToFileURL(`${dir}/`),
      write: false,
    });
    try {
      const payload = await (
        await fetch(`${explicitServer.url}/document.json`)
      ).json();
      expect(payload.writable).toBe(false);
      expect(payload.parityReport).toEqual(explicitParity);
      expect(
        await (await fetch(`${explicitServer.url}/parity.json`)).json(),
      ).toEqual(explicitParity);
    } finally {
      await explicitServer.close();
    }
  });
});

describe("Permissive meta & interface.outputDefs preservation", () => {
  test("parseStudioFlow, loadStudioFiles, /document.json, and PUT save round-trip preserve meta and outputDefs without changing logicHash", async () => {
    const dir = await makeTempDir();
    const catalog = buildGenericCatalog();
    const baseBranch = buildChildInventoryFlow();
    const baseTable = buildTierTableFlow();

    const docWithMeta = {
      ...baseBranch,
      meta: {
        owner: "platform-routing",
        source: "Policy Handbook v2",
        changelog: [
          {
            version: 1,
            date: "2026-06-01",
            summary: "Initial routing policy",
          },
        ],
      },
      interface: {
        ...baseBranch.interface,
        outputDefs: {
          stockStatus: {
            label: "Stock Status",
            valueType: "enum",
            allowedValues: [
              { value: "AVAILABLE", label: "Available" },
              { value: "BACKORDERED", label: "Backordered" },
            ],
          },
        },
      },
      logic: {
        ...baseBranch.logic,
        states: {
          ...baseBranch.logic.states,
          check_stock: {
            ...baseBranch.logic.states.check_stock,
            meta: { source: "Section 3.1" },
            rules: (
              baseBranch.logic.states.check_stock as Extract<
                LogicDocument["logic"]["states"][string],
                { kind: "branch" }
              >
            ).rules.map((r) => ({
              ...r,
              meta: { source: "Rule 3.1.a", description: "Stock check" },
            })),
          },
        },
      },
    };

    const tableWithMeta = {
      ...baseTable,
      logic: {
        ...baseTable.logic,
        states: {
          ...baseTable.logic.states,
          classify_table: {
            ...baseTable.logic.states.classify_table,
            meta: { source: "Section 4" },
            rows: (
              baseTable.logic.states.classify_table as Extract<
                LogicDocument["logic"]["states"][string],
                { kind: "decisionTable" }
              >
            ).rows.map((row) => ({
              ...row,
              meta: { source: "Row 4.1" },
            })),
          },
        },
      },
    };

    const parsed = parseStudioFlow(docWithMeta) as unknown as Record<
      string,
      unknown
    >;
    expect(parsed.meta).toEqual(docWithMeta.meta);
    expect((parsed.interface as Record<string, unknown>).outputDefs).toEqual(
      docWithMeta.interface.outputDefs,
    );

    const parsedTable = parseStudioFlow(tableWithMeta) as unknown as Record<
      string,
      unknown
    >;
    const tableState = (
      (parsedTable.logic as Record<string, unknown>).states as Record<
        string,
        Record<string, unknown>
      >
    ).classify_table;
    expect(tableState?.meta).toEqual({ source: "Section 4" });
    expect((tableState?.rows as Record<string, unknown>[])[0]?.meta).toEqual({
      source: "Row 4.1",
    });

    const branchPath = join(dir, "inventory.flow.json");
    await Promise.all([
      writeFile(branchPath, JSON.stringify(docWithMeta, null, 2)),
      writeFile(join(dir, "studio.js"), ""),
      writeFile(join(dir, "studio.css"), ""),
    ]);

    const files = await loadStudioFiles({ file: branchPath, write: true });
    expect(files.entries[0].flow.contract.logicHash).toBe(
      baseBranch.contract.logicHash,
    );

    const server = await startStudioServer({
      files,
      catalog,
      port: 0,
      assets: pathToFileURL(`${dir}/`),
      write: true,
    });

    try {
      const loadedPayload = await (
        await fetch(`${server.url}/document.json`)
      ).json();
      expect(loadedPayload.flow.meta).toEqual(docWithMeta.meta);
      expect(loadedPayload.flow.interface.outputDefs).toEqual(
        docWithMeta.interface.outputDefs,
      );
      expect(loadedPayload.flow.logic.states.check_stock.meta).toEqual({
        source: "Section 3.1",
      });
      expect(loadedPayload.flow.logic.states.check_stock.rules[0].meta).toEqual(
        {
          source: "Rule 3.1.a",
          description: "Stock check",
        },
      );

      const updatedDoc = {
        ...docWithMeta,
        name: "Inventory Check Updated",
      };
      const putRes = await fetch(`${server.url}/flows/0`, {
        method: "PUT",
        headers: {
          Origin: server.url,
          "Content-Type": "application/json",
          "If-Match": `"${loadedPayload.target.revision}"`,
        },
        body: JSON.stringify(updatedDoc),
      });
      expect(putRes.status).toBe(200);

      const diskSaved = JSON.parse(
        await readFile(branchPath, "utf8"),
      ) as Record<string, unknown>;
      expect(diskSaved.name).toBe("Inventory Check Updated");
      expect(diskSaved.meta).toEqual(docWithMeta.meta);
      expect(
        (diskSaved.interface as Record<string, unknown>).outputDefs,
      ).toEqual(docWithMeta.interface.outputDefs);
      const savedState = (
        (diskSaved.logic as Record<string, unknown>).states as Record<
          string,
          Record<string, unknown>
        >
      ).check_stock;
      expect(savedState?.meta).toEqual({ source: "Section 3.1" });
      expect((savedState?.rules as Record<string, unknown>[])[0]?.meta).toEqual(
        {
          source: "Rule 3.1.a",
          description: "Stock check",
        },
      );
      expect((diskSaved.contract as { logicHash: string }).logicHash).toBe(
        baseBranch.contract.logicHash,
      );
    } finally {
      await server.close();
    }
  });
});

describe("Recursive discovery, --subflows, and external scenarios merging", () => {
  test("recursively discovers nested flows, loads --subflows, and merges external scenarios without mutating disk files", async () => {
    const dir = await makeTempDir();
    const flowsDir = join(dir, "flows");
    const nestedSubflowsDir = join(flowsDir, "subflows");
    const externalSubflowsDir = join(dir, "extra-subflows");
    await mkdir(nestedSubflowsDir, { recursive: true });
    await mkdir(externalSubflowsDir, { recursive: true });

    const childFlow = buildChildInventoryFlow();
    const parentFlow = buildParentOrderRoutingFlow(childFlow);
    const tierFlow = buildTierTableFlow();

    const parentPath = join(flowsDir, "order-routing.flow.json");
    const childPath = join(nestedSubflowsDir, "inventory-check.flow.json");
    const extraPath = join(externalSubflowsDir, "tier-classifier.flow.json");

    const parentDiskJson = `${JSON.stringify(parentFlow, null, 2)}\n`;
    await writeFile(parentPath, parentDiskJson);
    await writeFile(childPath, JSON.stringify(childFlow, null, 2));
    await writeFile(extraPath, JSON.stringify(tierFlow, null, 2));

    // Sibling scenarios file for order-routing (also includes duplicate id to test dedup)
    const siblingScenarios: ConformanceVector[] = [
      parentFlow.contract.conformanceVectors[0] as ConformanceVector,
      {
        id: "sibling_standard_tier",
        snapshot: {
          db: { "db.customerTier": "STANDARD" },
          req: { "req.inStock": true, "req.orderTotal": 100 },
        },
        clock: { nowIso: "2026-06-01T10:00:00.000Z", timezone: "UTC" },
        expected: {
          status: "completed",
          finalState: "review",
          exitPort: "REVIEW_REQUIRED",
          outcome: { decision: "MANUAL_REVIEW", stockStatus: "AVAILABLE" },
        },
      },
    ];
    await writeFile(
      join(flowsDir, "order-routing.scenarios.json"),
      JSON.stringify(siblingScenarios, null, 2),
    );

    // Explicit scenarios file targeting order-routing via Format B
    const explicitScenariosPath = join(dir, "extra-scenarios.json");
    await writeFile(
      explicitScenariosPath,
      JSON.stringify(
        {
          flowId: "order-routing",
          scenarios: [
            {
              id: "explicit_high_total_gold",
              snapshot: {
                db: { "db.customerTier": "GOLD" },
                req: { "req.inStock": true, "req.orderTotal": 2500 },
              },
              clock: { nowIso: "2026-06-01T10:00:00.000Z", timezone: "UTC" },
              expected: {
                status: "completed",
                finalState: "review",
                exitPort: "REVIEW_REQUIRED",
                outcome: {
                  decision: "MANUAL_REVIEW",
                  stockStatus: "AVAILABLE",
                },
              },
            },
          ],
        },
        null,
        2,
      ),
    );

    // 1. Recursive directory discovery
    const recursiveOnly = await loadStudioFiles({ directory: flowsDir });
    expect(recursiveOnly.kind).toBe("directory");
    expect(recursiveOnly.entries.map((e) => e.fileName)).toEqual([
      "order-routing.flow.json",
      "subflows/inventory-check.flow.json",
    ]);

    // 2. Directory + external --subflows + --scenarios
    const withSubflowsAndScenarios = await loadStudioFiles({
      directory: flowsDir,
      subflowsDir: externalSubflowsDir,
      scenariosPath: explicitScenariosPath,
    });
    expect(withSubflowsAndScenarios.entries.map((e) => e.fileName)).toEqual([
      "order-routing.flow.json",
      "subflows/inventory-check.flow.json",
      "tier-classifier.flow.json",
    ]);
    const loadedParent = withSubflowsAndScenarios.entries[0]?.flow;
    expect(loadedParent).toBeDefined();
    expect(loadedParent?.contract.logicHash).toBe(
      parentFlow.contract.logicHash,
    );
    expect(loadedParent?.contract.conformanceVectors.map((v) => v.id)).toEqual([
      "parent_gold_in_stock",
      "parent_out_of_stock",
      "sibling_standard_tier",
      "explicit_high_total_gold",
    ]);

    // 3. Single file + external --subflows turns payload into directory entries with primary first
    const singleWithSubflows = await loadStudioFiles({
      file: parentPath,
      write: false,
      subflowsDir: nestedSubflowsDir,
    });
    expect(singleWithSubflows.kind).toBe("directory");
    expect(singleWithSubflows.entries.map((e) => e.flow.id)).toEqual([
      "order-routing",
      "inventory-check",
    ]);

    // Disk .flow.json file remained byte-for-byte untouched
    expect(await readFile(parentPath, "utf8")).toBe(parentDiskJson);
  });
});

describe("CLI test, validate, and studio flags", () => {
  test("passes logic-flow test for composite parent flows via sibling subflows, --subflows, --scenarios, and embedded doc.subflows", async () => {
    const dir = await makeTempDir();
    const catalog = buildGenericCatalog();
    const childFlow = buildChildInventoryFlow();
    const parentFlow = buildParentOrderRoutingFlow(childFlow);

    const catalogPath = join(dir, "catalog.json");
    await writeFile(catalogPath, JSON.stringify(catalog, null, 2));

    // A. Sibling subflow auto-discovery in nested subflows/ directory
    const siblingDir = join(dir, "workspace");
    await mkdir(join(siblingDir, "subflows"), { recursive: true });
    const siblingParentPath = join(siblingDir, "order-routing.flow.json");
    await writeFile(siblingParentPath, JSON.stringify(parentFlow, null, 2));
    await writeFile(
      join(siblingDir, "subflows", "inventory-check.flow.json"),
      JSON.stringify(childFlow, null, 2),
    );

    const siblingIo = makeCapturedIo();
    expect(
      await runCli(
        ["test", siblingParentPath, "--catalog", catalogPath],
        siblingIo.io,
      ),
    ).toBe(0);
    const siblingResult = JSON.parse(siblingIo.stdout.join("\n")) as {
      ok: boolean;
      conformance: { ok: boolean; checkedCount: number };
    };
    expect(siblingResult.ok).toBe(true);
    expect(siblingResult.conformance.checkedCount).toBe(2);

    // B. Separate parent & --subflows dir + --scenarios file
    const isolatedParentDir = join(dir, "isolated-parent");
    const externalSubflowsDir = join(dir, "external-subflows");
    await mkdir(isolatedParentDir, { recursive: true });
    await mkdir(externalSubflowsDir, { recursive: true });
    const isolatedParentPath = join(
      isolatedParentDir,
      "order-routing.flow.json",
    );
    const scenariosPath = join(dir, "order-scenarios.json");
    await writeFile(isolatedParentPath, JSON.stringify(parentFlow, null, 2));
    await writeFile(
      join(externalSubflowsDir, "inventory-check.flow.json"),
      JSON.stringify(childFlow, null, 2),
    );
    await writeFile(
      scenariosPath,
      JSON.stringify(
        [
          {
            id: "cli_external_vector",
            snapshot: {
              db: { "db.customerTier": "STANDARD" },
              req: { "req.inStock": true, "req.orderTotal": 100 },
            },
            clock: { nowIso: "2026-06-01T10:00:00.000Z", timezone: "UTC" },
            expected: {
              status: "completed",
              finalState: "review",
              exitPort: "REVIEW_REQUIRED",
              outcome: { decision: "MANUAL_REVIEW", stockStatus: "AVAILABLE" },
            },
          },
        ],
        null,
        2,
      ),
    );

    const externalIo = makeCapturedIo();
    expect(
      await runCli(
        [
          "test",
          isolatedParentPath,
          "--subflows",
          externalSubflowsDir,
          "--scenarios",
          scenariosPath,
          "--catalog",
          catalogPath,
        ],
        externalIo.io,
      ),
    ).toBe(0);
    const externalResult = JSON.parse(externalIo.stdout.join("\n")) as {
      ok: boolean;
      conformance: { ok: boolean; checkedCount: number };
    };
    expect(externalResult.ok).toBe(true);
    expect(externalResult.conformance.checkedCount).toBe(3);

    // C. Embedded doc.subflows in raw JSON
    const embeddedPath = join(dir, "embedded-parent.flow.json");
    await writeFile(
      embeddedPath,
      JSON.stringify(
        {
          ...parentFlow,
          subflows: {
            "inventory-check": childFlow,
          },
        },
        null,
        2,
      ),
    );
    const embeddedIo = makeCapturedIo();
    expect(
      await runCli(
        ["test", embeddedPath, "--catalog", catalogPath],
        embeddedIo.io,
      ),
    ).toBe(0);
    const embeddedResult = JSON.parse(embeddedIo.stdout.join("\n")) as {
      ok: boolean;
      conformance: { ok: boolean; checkedCount: number };
    };
    expect(embeddedResult.ok).toBe(true);
    expect(embeddedResult.conformance.checkedCount).toBe(2);
  });

  test("validate surfaces duplicate display-name warnings on stderr and diagnostics with exit code 0, and studio --help lists new flags", async () => {
    const dir = await makeTempDir();
    const subflowsDir = join(dir, "subflows");
    await mkdir(subflowsDir, { recursive: true });

    const catalog = buildGenericCatalog();
    const childSameName = buildChildInventoryFlow("Shared Policy Name");
    const parentSameName = buildParentOrderRoutingFlow(childSameName, {
      name: "Shared Policy Name",
    });

    const catalogPath = join(dir, "catalog.json");
    const parentPath = join(dir, "order-routing.flow.json");
    const childPath = join(subflowsDir, "inventory-check.flow.json");

    await Promise.all([
      writeFile(catalogPath, JSON.stringify(catalog, null, 2)),
      writeFile(parentPath, JSON.stringify(parentSameName, null, 2)),
      writeFile(childPath, JSON.stringify(childSameName, null, 2)),
    ]);

    const valIo = makeCapturedIo();
    const code = await runCli(
      [
        "validate",
        parentPath,
        "--subflows",
        subflowsDir,
        "--catalog",
        catalogPath,
      ],
      valIo.io,
    );
    expect(code).toBe(0);
    expect(valIo.stderr.join("\n")).toContain("DUPLICATE_FLOW_NAME");
    expect(valIo.stderr.join("\n")).toContain("Shared Policy Name");

    const parsedSummary = JSON.parse(valIo.stdout.join("\n")) as {
      ok: boolean;
      diagnostics: Array<{ severity: string; code: string; message: string }>;
    };
    expect(parsedSummary.ok).toBe(true);
    expect(
      parsedSummary.diagnostics.some(
        (d) =>
          d.severity === "warn" &&
          d.code === "DUPLICATE_FLOW_NAME" &&
          d.message.includes("Shared Policy Name"),
      ),
    ).toBe(true);

    // Also verify validate --dir mode
    const dirValIo = makeCapturedIo();
    const dirCode = await runCli(
      ["validate", "--dir", dir, "--catalog", catalogPath],
      dirValIo.io,
    );
    expect(dirCode).toBe(0);
    expect(dirValIo.stderr.join("\n")).toContain("DUPLICATE_FLOW_NAME");
    const dirSummary = JSON.parse(dirValIo.stdout.join("\n")) as {
      ok: boolean;
      flows: Array<{ flowId: string; ok: boolean }>;
      diagnostics: Array<{ code: string }>;
    };
    expect(dirSummary.ok).toBe(true);
    expect(dirSummary.flows.length).toBe(2);
    expect(
      dirSummary.diagnostics.some((d) => d.code === "DUPLICATE_FLOW_NAME"),
    ).toBe(true);

    // Verify studio --help documents --subflows, --scenarios, --parity, and --write
    const helpIo = makeCapturedIo();
    expect(await runCli(["studio", "--help"], helpIo.io)).toBe(0);
    const helpText = helpIo.stdout.join("\n");
    expect(helpText).toContain("--subflows");
    expect(helpText).toContain("--scenarios");
    expect(helpText).toContain("--parity");
    expect(helpText).toContain("--write");
  });
});
