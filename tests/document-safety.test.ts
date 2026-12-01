import { expect, test } from "bun:test";
import pako from "pako";
import {
  BulkGenerationLimitError,
  decodeFlowHashUrl,
  encodeFlowHashUrl,
  generateBulkTestCases,
} from "../src/contract";
import { createLogicDocument, evaluateCondition } from "../src/core";
import { generateVectorsCsv } from "../src/qa/collections";
import { getStandardJsonSchema, parseLogicDocument } from "../src/schema";

const doc = createLogicDocument({
  id: "document-safety",
  name: "Document safety",
  factCatalogVersion: "1",
  logic: {
    initialState: "done",
    variables: { db: [], req: [] },
    states: { done: { kind: "terminal", exitPort: "DONE" } },
  },
});

test("bounded bulk generation accepts small pairwise domains and caps larger planning work", () => {
  const catalog = {
    version: "1",
    defaultTimezone: "UTC",
    sources: {},
    facts: {},
  };
  const pairwiseDoc = {
    ...doc,
    interface: { ...doc.interface, inputs: ["req.color", "req.size"] },
  };
  expect(
    generateBulkTestCases(pairwiseDoc, catalog, {
      strategy: "pairwise",
      bounded: true,
      domainOverrides: {
        "req.color": ["green", "blue"],
        "req.size": ["small", "large"],
      },
    }),
  ).toHaveLength(4);

  const colors = Array.from({ length: 40 }, (_, index) => `color-${index}`);
  const sizes = Array.from({ length: 40 }, (_, index) => `size-${index}`);
  expect(() =>
    generateBulkTestCases(pairwiseDoc, catalog, {
      strategy: "hybrid",
      bounded: true,
      domainOverrides: { "req.color": colors, "req.size": sizes },
    }),
  ).toThrow(BulkGenerationLimitError);
  expect(() =>
    generateBulkTestCases(pairwiseDoc, catalog, {
      strategy: "fuzz",
      bounded: true,
      fuzzCount: 1_001,
    }),
  ).toThrow("requested cases");
});

test("RE2 conditions preserve ordinary patterns and bound subject length", () => {
  const regex = { op: "regex" as const, fact: "req.name", ignoreCase: true };
  const context = {
    snapshot: { db: {}, req: { name: "Studio-123" } },
    nowMs: 0,
    timezone: "UTC",
  };
  expect(
    evaluateCondition({ ...regex, value: "^studio-[0-9]+$" }, context).passed,
  ).toBe(true);
  expect(() =>
    evaluateCondition({ ...regex, value: "(?=Studio)" }, context),
  ).toThrow("unsupported");
  expect(
    evaluateCondition(
      { ...regex, value: "^S" },
      {
        ...context,
        snapshot: { db: {}, req: { name: "S".repeat(65_537) } },
      },
    ).passed,
  ).toBe(false);
});

test("document schema caps structural work and keeps the Draft-07 root reference", () => {
  let nested: unknown = "ui label";
  for (let depth = 0; depth < 65; depth++) nested = { child: nested };
  expect(() => parseLogicDocument({ ...doc, metadata: nested })).toThrow(
    "nesting",
  );
  expect(() =>
    parseLogicDocument({ ...doc, metadata: new Array(50_001).fill("label") }),
  ).toThrow("50,000");
  const jsonSchema = getStandardJsonSchema();
  expect(jsonSchema.$ref).toBe("#/definitions/LogicDocument");
  expect(jsonSchema.definitions).toHaveProperty("LogicDocument");
  expect(parseLogicDocument(doc)).toEqual(doc);
});

test("share links round-trip UTF-8 and enforce encoded and decoded bounds", () => {
  const sample = { ...doc, description: "東京 🚀".repeat(5_000) };
  expect(
    decodeFlowHashUrl(encodeFlowHashUrl("https://studio.test/", sample)),
  ).toEqual(sample);
  expect(() =>
    decodeFlowHashUrl(`#pako:${"A".repeat(512 * 1024 + 1)}`),
  ).toThrow("Encoded flow payload");
  const large = { ...doc, description: "label ".repeat(360_000) };
  expect(() => encodeFlowHashUrl("https://studio.test/", large)).toThrow(
    "2 MiB",
  );
  const payload = Buffer.from(pako.deflate(JSON.stringify(large))).toString(
    "base64url",
  );
  expect(() => decodeFlowHashUrl(`#pako:${payload}`)).toThrow(
    "Inflated flow payload",
  );
});

test("CSV renders a formula-like label as text", () => {
  const csv = generateVectorsCsv([
    {
      caseId: "ordinary-case",
      source: "golden",
      description: "=1+1",
      dbSeedFacts: {},
      requestPayload: {
        req: {},
        clock: { nowIso: "2026-12-01T00:00:00Z", timezone: "UTC" },
      },
      expected: {
        status: "completed",
        finalState: "done",
        exitPort: "DONE",
        outcome: {},
        matchedRuleIds: [],
        logicHash: doc.contract.logicHash,
      },
    },
  ]);
  expect(csv).toContain(`ordinary-case,golden,"'=1+1",`);
});
