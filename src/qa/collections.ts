import type { LogicDocument } from "../core/types";
import type { BrunoFile, QaExportOptions, QaVectorCase } from "./types";

function normalizeBaseUrl(options: QaExportOptions): string {
  return (options.baseUrl ?? "http://localhost:3000").replace(/\/+$/, "");
}

function normalizeEndpointPath(options: QaExportOptions): string {
  const raw = options.endpointPath?.trim() || "/execute";
  return raw.startsWith("/") ? raw : `/${raw}`;
}

function buildVectorRequestBody(
  vector: QaVectorCase,
  options: QaExportOptions,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    req: vector.requestPayload.req,
    clock: vector.requestPayload.clock,
    ...(options.dryRunTarget && { target: options.dryRunTarget }),
  };
  if (vector.requestPayload.currentState !== undefined) {
    body.currentState = vector.requestPayload.currentState;
  }
  if (vector.requestPayload.event !== undefined) {
    body.event = vector.requestPayload.event;
  }
  body.overrideDbSnapshot = vector.dbSeedFacts;
  return body;
}

function sanitizeCaseSlug(caseId: string): string {
  const slug = caseId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "case";
}

function escapeSingleLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim();
}

/**
 * Generate Bruno `.bru` files (`environments/local.bru` + `cases/001-<slug>.bru`...)
 * with `meta`, `post`, `headers`, `body:json`, `assert`, and `tests` blocks.
 */
export function generateBrunoFiles(
  doc: LogicDocument,
  vectors: readonly QaVectorCase[],
  options: QaExportOptions,
): BrunoFile[] {
  const baseUrl = normalizeBaseUrl(options);
  const endpointPath = normalizeEndpointPath(options);
  const files: BrunoFile[] = [
    {
      filename: "environments/local.bru",
      content: ["vars {", `  baseUrl: ${baseUrl}`, "}", ""].join("\n"),
    },
  ];

  vectors.forEach((vector, index) => {
    const seq = index + 1;
    const prefix = String(seq).padStart(3, "0");
    const slug = sanitizeCaseSlug(vector.caseId);
    const filename = `cases/${prefix}-${slug}.bru`;
    const metaName = escapeSingleLine(
      `${vector.caseId} - ${vector.description}`,
    );
    const requestJson = JSON.stringify(
      buildVectorRequestBody(vector, options),
      null,
      2,
    )
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n");

    const exitPortAssert =
      vector.expected.exitPort === null
        ? "  res.body.exitPort: isNull"
        : `  res.body.exitPort: eq ${vector.expected.exitPort}`;

    const content = [
      "meta {",
      `  name: ${metaName}`,
      "  type: http",
      `  seq: ${seq}`,
      "}",
      "",
      "post {",
      `  url: {{baseUrl}}${endpointPath}`,
      "  body: json",
      "  auth: none",
      "}",
      "",
      "headers {",
      "  Content-Type: application/json",
      `  X-Logic-Flow-Id: ${doc.id}`,
      `  X-Logic-Hash: ${vector.expected.logicHash}`,
      "}",
      "",
      "body:json {",
      requestJson,
      "}",
      "",
      "assert {",
      "  res.status: eq 200",
      `  res.body.status: eq ${vector.expected.status}`,
      `  res.body.finalState: eq ${vector.expected.finalState}`,
      exitPortAssert,
      `  res.body.trace.logicHash: eq ${vector.expected.logicHash}`,
      "}",
      "",
      "tests {",
      '  test("matches expected logic-flow contract", function () {',
      "    const body = res.getBody();",
      "    expect(res.getStatus()).to.equal(200);",
      `    expect(body.status).to.equal(${JSON.stringify(vector.expected.status)});`,
      `    expect(body.finalState).to.equal(${JSON.stringify(vector.expected.finalState)});`,
      `    expect(body.exitPort).to.equal(${JSON.stringify(vector.expected.exitPort)});`,
      `    expect(body.outcome).to.deep.equal(${JSON.stringify(vector.expected.outcome)});`,
      `    expect(body.trace && body.trace.logicHash).to.equal(${JSON.stringify(vector.expected.logicHash)});`,
      "  });",
      "}",
      "",
    ].join("\n");

    files.push({ filename, content });
  });

  return files;
}

/**
 * Generate a Postman Collection v2.1 JSON object with `pm.test(...)` contract assertions.
 */
export function generatePostmanCollection(
  doc: LogicDocument,
  vectors: readonly QaVectorCase[],
  options: QaExportOptions,
): Record<string, unknown> {
  const baseUrl = normalizeBaseUrl(options);
  const endpointPath = normalizeEndpointPath(options);
  const pathSegments = endpointPath.split("/").filter((s) => s.length > 0);

  const items = vectors.map((vector) => {
    const requestBody = buildVectorRequestBody(vector, options);
    const execLines = [
      'pm.test("HTTP status is 200", function () {',
      "  pm.response.to.have.status(200);",
      "});",
      `pm.test(${JSON.stringify(`Contract output matches ${vector.caseId}`)}, function () {`,
      "  const json = pm.response.json();",
      `  pm.expect(json.status).to.eql(${JSON.stringify(vector.expected.status)});`,
      `  pm.expect(json.finalState).to.eql(${JSON.stringify(vector.expected.finalState)});`,
      `  pm.expect(json.exitPort).to.eql(${JSON.stringify(vector.expected.exitPort)});`,
      `  pm.expect(json.outcome).to.eql(${JSON.stringify(vector.expected.outcome)});`,
      `  pm.expect(json.trace && json.trace.logicHash).to.eql(${JSON.stringify(vector.expected.logicHash)});`,
      "});",
    ];

    return {
      name: `${vector.caseId}: ${vector.description}`,
      request: {
        method: "POST",
        header: [
          {
            key: "Content-Type",
            value: "application/json",
          },
          {
            key: "X-Logic-Flow-Id",
            value: doc.id,
          },
        ],
        body: {
          mode: "raw",
          raw: JSON.stringify(requestBody, null, 2),
          options: {
            raw: {
              language: "json",
            },
          },
        },
        url: {
          raw: `{{baseUrl}}${endpointPath}`,
          host: ["{{baseUrl}}"],
          path: pathSegments,
        },
      },
      event: [
        {
          listen: "test",
          script: {
            type: "text/javascript",
            exec: execLines,
          },
        },
      ],
    };
  });

  return {
    info: {
      _postman_id: `${doc.id}-${doc.contract.logicHash.replace(/^sha256:/, "").slice(0, 12)}`,
      name: `${doc.name} (${doc.id})`,
      description:
        doc.description ??
        `QA contract collection for flow "${doc.id}" (${doc.contract.logicHash})`,
      schema:
        "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    },
    variable: [
      {
        key: "baseUrl",
        value: baseUrl,
        type: "string",
      },
      {
        key: "logicHash",
        value: doc.contract.logicHash,
        type: "string",
      },
    ],
    item: items,
  };
}

function escapeCsvCell(value: string): string {
  // Preserve formula-like text when a spreadsheet opens the CSV.
  if (/^[\t\r\n]|^\s*[=+\-@＝＋－＠]/u.test(value)) {
    return `"'${value.replace(/"/g, '""')}"`;
  }
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Generate an RFC 4180 CSV test matrix from QA vectors.
 */
export function generateVectorsCsv(vectors: readonly QaVectorCase[]): string {
  const headers = [
    "caseId",
    "source",
    "description",
    "dbSeedFactsJson",
    "requestPayloadJson",
    "expectedStatus",
    "expectedFinalState",
    "expectedExitPort",
    "expectedOutcomeJson",
    "expectedMatchedRuleIds",
    "expectedLogicHash",
  ];

  const rows = vectors.map((vector) => {
    const cells = [
      vector.caseId,
      vector.source,
      vector.description,
      JSON.stringify(vector.dbSeedFacts),
      JSON.stringify(vector.requestPayload),
      vector.expected.status,
      vector.expected.finalState,
      vector.expected.exitPort ?? "",
      JSON.stringify(vector.expected.outcome),
      JSON.stringify(vector.expected.matchedRuleIds),
      vector.expected.logicHash,
    ];
    return cells.map(escapeCsvCell).join(",");
  });

  return [headers.map(escapeCsvCell).join(","), ...rows].join("\r\n");
}

/**
 * Generate a data-driven `@playwright/test` TypeScript spec iterating over embedded `VECTORS`.
 */
export function generatePlaywrightSpecTs(
  doc: LogicDocument,
  vectors: readonly QaVectorCase[],
  options: QaExportOptions,
): string {
  const baseUrl = normalizeBaseUrl(options);
  const endpointPath = normalizeEndpointPath(options);
  const vectorsJson = JSON.stringify(vectors, null, 2);

  return `import { expect, test } from "@playwright/test";

interface QaPlaywrightVector {
  caseId: string;
  source: string;
  description: string;
  dbSeedFacts: Record<string, unknown>;
  requestPayload: {
    req: Record<string, unknown>;
    clock: { nowIso: string; timezone: string };
    currentState?: string;
    event?: string;
  };
  expected: {
    status: "completed" | "waiting_for_event";
    finalState: string;
    exitPort: string | null;
    outcome: Record<string, unknown>;
    matchedRuleIds: string[];
    logicHash: string;
  };
}

const BASE_URL = process.env.LOGIC_FLOW_BASE_URL ?? ${JSON.stringify(baseUrl)};
const ENDPOINT = ${JSON.stringify(endpointPath)};
const VECTORS: readonly QaPlaywrightVector[] = ${vectorsJson};

test.describe(${JSON.stringify(`${doc.name} (${doc.id}) - ${doc.contract.logicHash}`)}, () => {
  for (const vector of VECTORS) {
    test(\`\${vector.caseId}: \${vector.description}\`, async ({ request }) => {
      const response = await request.post(\`\${BASE_URL}\${ENDPOINT}\`, {
        data: {
          req: vector.requestPayload.req,
          clock: vector.requestPayload.clock,
          ${options.dryRunTarget ? `target: ${JSON.stringify(options.dryRunTarget)},` : ""}
          ...(vector.requestPayload.currentState !== undefined
            ? { currentState: vector.requestPayload.currentState }
            : {}),
          ...(vector.requestPayload.event !== undefined
            ? { event: vector.requestPayload.event }
            : {}),
          overrideDbSnapshot: vector.dbSeedFacts,
        },
      });

      expect(response.status()).toBe(200);
      const body = (await response.json()) as {
        status: string;
        finalState: string;
        exitPort: string | null;
        outcome: Record<string, unknown>;
        trace: { logicHash: string };
      };

      expect(body.status).toBe(vector.expected.status);
      expect(body.finalState).toBe(vector.expected.finalState);
      expect(body.exitPort).toBe(vector.expected.exitPort);
      expect(body.outcome).toEqual(vector.expected.outcome);
      expect(body.trace.logicHash).toBe(vector.expected.logicHash);
    });
  }
});
`;
}
