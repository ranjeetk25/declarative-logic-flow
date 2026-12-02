#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { FileStorageAdapter } from "./connector/storage";
import {
  type BulkGenerationStrategy,
  type ParityCheckMismatch,
  type ParityCheckReport,
  runBulkSuite,
  verifyConformanceBundle,
} from "./contract";
import * as analyzerModule from "./core/analyzer";
import {
  canonicalizeJson,
  computeLogicHash,
  isForbiddenObjectKey,
} from "./core/canonical";
import {
  type FactCatalog,
  type FactCatalogInput,
  defineFactCatalog,
} from "./core/catalog";
import { evaluateFlow } from "./core/evaluator";
import { extractFactManifest } from "./core/manifest";
import { formatSubflowKey } from "./core/subflow";
import type {
  ConformanceVector,
  EvaluationResult,
  ExecutionTrace,
  LogicDocument,
  StaticDiagnostic,
} from "./core/types";
import { generateQaAutomationPack } from "./qa";
import { parseLogicDocument } from "./schema";
import {
  discoverFlowFilePaths,
  mergeExternalScenariosForFlow,
  parseStudioFlow,
  preserveDocumentMetadata,
} from "./studio/files";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (text) => process.stdout.write(`${text}\n`),
  stderr: (text) => process.stderr.write(`${text}\n`),
};

const VALID_STRATEGIES = new Set<BulkGenerationStrategy>([
  "cartesian",
  "pairwise",
  "fuzz",
  "dateBoundaries",
  "hybrid",
]);

const STUDIO_USAGE =
  "studio (<flowFile> | --dir <flowsDir>) --catalog <catalogFile> [--subflows <dir>] [--scenarios <path>] [--parity <file>] [--port <port>] [--write]";

function isNotImplementedError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith("NOT_IMPLEMENTED");
}

function printHelp(io: CliIo): void {
  io.stdout(
    [
      "Usage: logic-flow <command> [options]",
      "",
      "Commands:",
      "  validate (<flowFile> | --dir <flowsDir>) [--catalog <catalogFile>] [--subflows <dir>] [--scenarios <path>]",
      "      Validate document schema, logicHash, fact manifest, and static diagnostics.",
      "  test <flowFile> [--catalog <catalogFile>] [--subflows <dir>] [--scenarios <path>] [--bulk] [--strategy <strategy>]",
      "      Verify embedded and external conformance vectors and optional bulk test generation.",
      "  qa-export <flowFile> --catalog <catalogFile> [--out <dir>] [--base-url <url>] [--endpoint <path>] [--prev <prevFlowFile>]",
      "      Generate OpenAPI 3.1, Bruno, Postman, CSV, Playwright, and regression diff.",
      `  ${STUDIO_USAGE}`,
      "      Edit one file or a directory of .flow.json files. Enable disk saves with --write.",
      "  mcp [--dir <flowsDir>] [--catalog <catalogFile>]",
      "      Launch the Logic Flow MCP stdio server.",
      "",
      "Options:",
      "  -h, --help    Show this help message",
    ].join("\n"),
  );
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

function parseArgs(
  argv: readonly string[],
  booleanFlags: ReadonlySet<string>,
): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;

    if (token === "-h" || token === "--help") {
      flags.set("help", true);
      continue;
    }

    if (token.startsWith("--")) {
      const eqIndex = token.indexOf("=");
      if (eqIndex !== -1) {
        const key = token.slice(2, eqIndex);
        const value = token.slice(eqIndex + 1);
        flags.set(key, value);
        continue;
      }

      const key = token.slice(2);
      if (booleanFlags.has(key)) {
        flags.set(key, true);
        continue;
      }

      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new Error(`Missing value for flag "--${key}".`);
      }
      flags.set(key, next);
      i++;
      continue;
    }

    if (token.startsWith("-")) {
      throw new Error(`Unknown flag "${token}".`);
    }

    positionals.push(token);
  }

  return { positionals, flags };
}

function getStringFlag(
  flags: Map<string, string | boolean>,
  name: string,
): string | undefined {
  const val = flags.get(name);
  return typeof val === "string" ? val : undefined;
}

async function readJsonFile(filePath: string): Promise<unknown> {
  const raw = await readFile(resolve(filePath), "utf8");
  return JSON.parse(raw);
}

async function loadFlowDocumentWithRaw(filePath: string): Promise<{
  doc: LogicDocument;
  parsed: LogicDocument;
  raw: unknown;
  resolvedPath: string;
}> {
  const resolvedPath = resolve(filePath);
  const raw = await readJsonFile(resolvedPath);
  const parsed = parseLogicDocument(raw);
  const computed = computeLogicHash(parsed.logic);
  if (parsed.contract.logicHash !== computed) {
    throw new Error(
      `Logic hash mismatch in "${filePath}": contract has "${parsed.contract.logicHash}", computed "${computed}".`,
    );
  }
  const doc = preserveDocumentMetadata(raw, parsed);
  return { doc, parsed, raw, resolvedPath };
}

async function loadFlowDocument(filePath: string): Promise<LogicDocument> {
  const { doc } = await loadFlowDocumentWithRaw(filePath);
  return doc;
}

function createSubflowRegistry() {
  const subflows: Record<string, LogicDocument> = Object.create(null);
  const highestVersionById = new Map<string, number>();

  const register = (childDoc: LogicDocument, explicitKey?: string) => {
    if (explicitKey && !isForbiddenObjectKey(explicitKey)) {
      subflows[explicitKey] = childDoc;
    }
    if (isForbiddenObjectKey(childDoc.id)) return;
    const versionNum = childDoc.version ?? 0;
    const prevVersion = highestVersionById.get(childDoc.id) ?? -1;
    if (versionNum >= prevVersion) {
      highestVersionById.set(childDoc.id, versionNum);
      subflows[childDoc.id] = childDoc;
      const latestKey = formatSubflowKey({ flowId: childDoc.id });
      if (!isForbiddenObjectKey(latestKey)) {
        subflows[latestKey] = childDoc;
      }
    }
    if (childDoc.version !== undefined) {
      const versionedKey = formatSubflowKey({
        flowId: childDoc.id,
        version: String(childDoc.version),
      });
      if (!isForbiddenObjectKey(versionedKey)) {
        subflows[versionedKey] ??= childDoc;
      }
    }
  };

  return { subflows, register };
}

async function resolveCliSubflows(
  primaryFlowPath: string,
  rawPrimary: unknown,
  subflowsDir?: string,
  excludedRealPaths?: Set<string>,
): Promise<{
  subflows: Record<string, LogicDocument>;
  discoveredDocs: LogicDocument[];
}> {
  const { subflows, register } = createSubflowRegistry();
  const discoveredDocs: LogicDocument[] = [];
  const seenFilePaths = new Set<string>(excludedRealPaths);

  let primaryRealPath = resolve(primaryFlowPath);
  try {
    primaryRealPath = await realpath(primaryRealPath);
  } catch {
    // Keep resolved path when realpath fails.
  }
  seenFilePaths.add(primaryRealPath);

  if (
    typeof rawPrimary === "object" &&
    rawPrimary !== null &&
    !Array.isArray(rawPrimary) &&
    Object.hasOwn(rawPrimary, "subflows")
  ) {
    const rawSubflows = (rawPrimary as Record<string, unknown>).subflows;
    if (
      typeof rawSubflows === "object" &&
      rawSubflows !== null &&
      !Array.isArray(rawSubflows)
    ) {
      for (const [key, rawSub] of Object.entries(rawSubflows)) {
        if (isForbiddenObjectKey(key)) continue;
        const subDoc = parseStudioFlow(rawSub);
        register(subDoc, key);
        discoveredDocs.push(subDoc);
      }
    }
  }

  const primaryDir = dirname(resolve(primaryFlowPath));
  try {
    const siblingItems = await discoverFlowFilePaths(primaryDir);
    for (const item of siblingItems) {
      if (seenFilePaths.has(item.fullPath)) continue;
      try {
        const { doc: sibDoc } = await loadFlowDocumentWithRaw(item.fullPath);
        seenFilePaths.add(item.fullPath);
        register(sibDoc);
        discoveredDocs.push(sibDoc);
      } catch {
        // Ignore unrelated or malformed sibling files during auto-discovery.
      }
    }
  } catch {
    // Ignore errors when scanning sibling directory.
  }

  if (subflowsDir !== undefined) {
    const subflowItems = await discoverFlowFilePaths(subflowsDir);
    for (const item of subflowItems) {
      if (seenFilePaths.has(item.fullPath)) continue;
      const { doc: subDoc } = await loadFlowDocumentWithRaw(item.fullPath);
      seenFilePaths.add(item.fullPath);
      register(subDoc);
      discoveredDocs.push(subDoc);
    }
  }

  return { subflows, discoveredDocs };
}

function collectDuplicateFlowNameWarnings(
  docs: readonly LogicDocument[],
): StaticDiagnostic[] {
  const uniqueById = new Map<string, LogicDocument>();
  for (const doc of docs) {
    if (!uniqueById.has(doc.id)) {
      uniqueById.set(doc.id, doc);
    }
  }
  const uniqueDocs = [...uniqueById.values()];
  const maybeDetect = (
    analyzerModule as {
      detectDuplicateFlowNames?: (
        docsArg: readonly Pick<LogicDocument, "id" | "name">[],
      ) => StaticDiagnostic[];
    }
  ).detectDuplicateFlowNames;
  if (typeof maybeDetect === "function") {
    return maybeDetect(uniqueDocs);
  }
  const idsByName = new Map<string, string[]>();
  for (const doc of uniqueDocs) {
    const trimmed = doc.name.trim();
    if (!trimmed) continue;
    const ids = idsByName.get(trimmed) ?? [];
    if (!ids.includes(doc.id)) {
      ids.push(doc.id);
    }
    idsByName.set(trimmed, ids);
  }
  const warnings: StaticDiagnostic[] = [];
  for (const [name, ids] of idsByName.entries()) {
    if (ids.length >= 2) {
      warnings.push({
        severity: "warn",
        code: "DUPLICATE_FLOW_NAME",
        message: `Duplicate flow display name "${name}" shared by flows: ${ids.join(", ")}.`,
      });
    }
  }
  return warnings;
}

function collectMatchedRuleIds(trace: ExecutionTrace): string[] {
  const ids: string[] = [];
  for (const step of trace.steps) {
    if (step.matchedRuleId !== undefined) {
      ids.push(step.matchedRuleId);
    }
    if (step.matchedRowIds) {
      for (const rowId of step.matchedRowIds) {
        ids.push(rowId);
      }
    }
  }
  return ids;
}

function diffResultAgainstExpected(
  result: EvaluationResult,
  vector: ConformanceVector,
): string[] {
  const diffs: string[] = [];
  const { expected } = vector;

  if (result.status !== expected.status) {
    const errSuffix = result.error ? ` (error: ${result.error})` : "";
    diffs.push(
      `status: expected ${expected.status}, got ${result.status}${errSuffix}`,
    );
  }
  if (result.finalState !== expected.finalState) {
    diffs.push(
      `finalState: expected ${expected.finalState}, got ${result.finalState}`,
    );
  }
  if (result.exitPort !== expected.exitPort) {
    diffs.push(
      `exitPort: expected ${String(expected.exitPort)}, got ${String(result.exitPort)}`,
    );
  }

  const expectedOutcome = canonicalizeJson(expected.outcome);
  const actualOutcome = canonicalizeJson(result.outcome);
  if (actualOutcome !== expectedOutcome) {
    diffs.push(`outcome: expected ${expectedOutcome}, got ${actualOutcome}`);
  }

  if (expected.matchedNodeIds !== undefined) {
    const expectedNodes = canonicalizeJson(expected.matchedNodeIds);
    const actualNodes = canonicalizeJson(result.trace.visitedStates);
    if (actualNodes !== expectedNodes) {
      diffs.push(
        `matchedNodeIds: expected ${expectedNodes}, got ${actualNodes}`,
      );
    }
  }

  if (expected.matchedRuleIds !== undefined) {
    const expectedRules = canonicalizeJson(expected.matchedRuleIds);
    const actualRules = canonicalizeJson(collectMatchedRuleIds(result.trace));
    if (actualRules !== expectedRules) {
      diffs.push(
        `matchedRuleIds: expected ${expectedRules}, got ${actualRules}`,
      );
    }
  }

  return diffs;
}

function verifyConformanceWithSubflows(
  doc: LogicDocument,
  parsedLogic: LogicDocument["logic"],
  catalog: FactCatalog | undefined,
  subflows: Readonly<Record<string, LogicDocument>>,
): ParityCheckReport {
  const computedHash = computeLogicHash(parsedLogic);
  const mismatches: ParityCheckMismatch[] = [];

  if (doc.contract.logicHash !== computedHash) {
    mismatches.push({
      vectorId: "__logicHash__",
      tierA: "document.contract.logicHash",
      tierB: "computedLogicHash",
      diffs: [
        `logicHash mismatch: expected ${computedHash}, got ${doc.contract.logicHash}`,
      ],
    });
  }

  for (const vector of doc.contract.conformanceVectors) {
    const result = evaluateFlow(
      doc,
      {
        snapshot: vector.snapshot,
        clock: vector.clock,
        currentState: vector.currentState,
        event: vector.event,
        subflows,
      },
      catalog,
    );
    const diffs = diffResultAgainstExpected(result, vector);
    if (diffs.length > 0) {
      mismatches.push({
        vectorId: vector.id,
        tierA: "expected",
        tierB: "evaluator",
        diffs,
      });
    }
  }

  return {
    ok: mismatches.length === 0,
    logicHash: computedHash,
    checkedCount: doc.contract.conformanceVectors.length,
    mismatches,
  };
}

async function loadCatalogFile(filePath: string): Promise<FactCatalog> {
  const raw = await readJsonFile(filePath);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(
      `Invalid catalog file "${filePath}": expected JSON object.`,
    );
  }

  const obj = raw as Record<string, unknown>;
  const rawSources =
    typeof obj.sources === "object" && obj.sources !== null
      ? (obj.sources as Record<string, Record<string, unknown>>)
      : {};
  const rawFacts =
    typeof obj.facts === "object" && obj.facts !== null
      ? (obj.facts as Record<string, Record<string, unknown>>)
      : {};

  const sources: FactCatalogInput["sources"] = {};
  for (const [key, src] of Object.entries(rawSources)) {
    const { id: _ignored, ...rest } = src;
    sources[key] = rest as unknown as FactCatalogInput["sources"][string];
  }

  const facts: FactCatalogInput["facts"] = {};
  for (const [key, fact] of Object.entries(rawFacts)) {
    const { id: _ignored, ...rest } = fact;
    facts[key] = rest as unknown as FactCatalogInput["facts"][string];
  }

  return defineFactCatalog({
    version: typeof obj.version === "string" ? obj.version : "1.0.0",
    defaultTimezone:
      typeof obj.defaultTimezone === "string" ? obj.defaultTimezone : "UTC",
    sources,
    facts,
  });
}

async function runValidateCommand(
  args: readonly string[],
  io: CliIo,
): Promise<number> {
  const parsed = parseArgs(args, new Set());
  if (parsed.flags.get("help")) {
    printHelp(io);
    return 0;
  }

  const dirPath = getStringFlag(parsed.flags, "dir");
  const subflowsDir = getStringFlag(parsed.flags, "subflows");
  const scenariosPath = getStringFlag(parsed.flags, "scenarios");
  const catalogPath = getStringFlag(parsed.flags, "catalog");
  const catalog = catalogPath ? await loadCatalogFile(catalogPath) : undefined;

  if (!dirPath && parsed.positionals.length === 0) {
    io.stderr("Error: validate requires <flowFile> or --dir <flowsDir>.");
    return 1;
  }

  if (dirPath || parsed.positionals.length > 1) {
    const targetPaths: string[] = [];
    if (dirPath) {
      const discovered = await discoverFlowFilePaths(dirPath);
      if (discovered.length === 0) {
        throw new Error(`No .flow.json files found in "${dirPath}".`);
      }
      for (const item of discovered) {
        targetPaths.push(item.fullPath);
      }
    }
    for (const pos of parsed.positionals) {
      targetPaths.push(resolve(pos));
    }

    const loadedEntries: Array<{
      doc: LogicDocument;
      raw: unknown;
      realPath: string;
    }> = [];
    const loadedRealPaths = new Set<string>();
    const { subflows, register } = createSubflowRegistry();
    const allDocsForNames: LogicDocument[] = [];

    for (const filePath of targetPaths) {
      const { doc, raw } = await loadFlowDocumentWithRaw(filePath);
      const docWithScenarios = await mergeExternalScenariosForFlow(
        doc,
        filePath,
        scenariosPath,
        { allowBareArray: false },
      );
      let canonicalPath = resolve(filePath);
      try {
        canonicalPath = await realpath(canonicalPath);
      } catch {
        // Keep resolved path when realpath fails.
      }
      loadedRealPaths.add(canonicalPath);
      loadedEntries.push({
        doc: docWithScenarios,
        raw,
        realPath: canonicalPath,
      });
      register(docWithScenarios);
      allDocsForNames.push(docWithScenarios);
    }

    for (const entry of loadedEntries) {
      const resolved = await resolveCliSubflows(
        entry.realPath,
        entry.raw,
        subflowsDir,
        loadedRealPaths,
      );
      for (const [k, v] of Object.entries(resolved.subflows)) {
        if (!isForbiddenObjectKey(k) && !Object.hasOwn(subflows, k)) {
          subflows[k] = v;
        }
      }
      for (const extraDoc of resolved.discoveredDocs) {
        register(extraDoc);
        allDocsForNames.push(extraDoc);
      }
    }

    const subflowsArg = Object.keys(subflows).length > 0 ? subflows : undefined;
    const duplicateWarnings = collectDuplicateFlowNameWarnings(allDocsForNames);

    const flowResults = loadedEntries.map((entry) => {
      const manifest = extractFactManifest(entry.doc, catalog);
      let diagnostics: StaticDiagnostic[] = [];
      let analyzerSkipped = false;
      try {
        diagnostics = analyzerModule.analyzeLogicDocument(
          entry.doc,
          catalog,
          subflowsArg,
        );
      } catch (err) {
        if (isNotImplementedError(err)) {
          analyzerSkipped = true;
        } else {
          throw err;
        }
      }
      const errors = diagnostics.filter((d) => d.severity === "error");
      const hasUnknownFacts = Boolean(
        catalog && manifest.unknownFactIds.length > 0,
      );
      return {
        ok: errors.length === 0 && !hasUnknownFacts,
        flowId: entry.doc.id,
        version: entry.doc.version ?? 1,
        logicHash: entry.doc.contract.logicHash,
        manifest,
        diagnostics,
        ...(analyzerSkipped ? { analyzerStatus: "NOT_IMPLEMENTED" } : {}),
      };
    });

    const ok = flowResults.every((r) => r.ok);
    const summary = {
      ok,
      flows: flowResults,
      diagnostics: duplicateWarnings,
    };

    if (!ok) {
      io.stderr(JSON.stringify(summary, null, 2));
      return 1;
    }

    for (const warning of duplicateWarnings) {
      io.stderr(`Warning [${warning.code}]: ${warning.message}`);
    }
    io.stdout(JSON.stringify(summary, null, 2));
    return 0;
  }

  const flowFile = parsed.positionals[0] as string;
  const { doc, raw } = await loadFlowDocumentWithRaw(flowFile);
  const docWithScenarios = await mergeExternalScenariosForFlow(
    doc,
    flowFile,
    scenariosPath,
  );
  const { subflows, discoveredDocs } = await resolveCliSubflows(
    flowFile,
    raw,
    subflowsDir,
  );
  const subflowsArg = Object.keys(subflows).length > 0 ? subflows : undefined;
  const manifest = extractFactManifest(docWithScenarios, catalog);

  let diagnostics: StaticDiagnostic[] = [];
  let analyzerSkipped = false;
  try {
    diagnostics = analyzerModule.analyzeLogicDocument(
      docWithScenarios,
      catalog,
      subflowsArg,
    );
  } catch (err) {
    if (isNotImplementedError(err)) {
      analyzerSkipped = true;
    } else {
      throw err;
    }
  }

  const duplicateWarnings = collectDuplicateFlowNameWarnings([
    docWithScenarios,
    ...discoveredDocs,
  ]);
  const seenDiagKeys = new Set(
    diagnostics.map((d) => `${d.code}:${d.message}`),
  );
  for (const warning of duplicateWarnings) {
    const key = `${warning.code}:${warning.message}`;
    if (!seenDiagKeys.has(key)) {
      seenDiagKeys.add(key);
      diagnostics.push(warning);
    }
  }

  const errors = diagnostics.filter((d) => d.severity === "error");
  const hasUnknownFacts = Boolean(
    catalog && manifest.unknownFactIds.length > 0,
  );
  const ok = errors.length === 0 && !hasUnknownFacts;

  const summary = {
    ok,
    flowId: docWithScenarios.id,
    version: docWithScenarios.version ?? 1,
    logicHash: docWithScenarios.contract.logicHash,
    manifest,
    diagnostics,
    ...(analyzerSkipped ? { analyzerStatus: "NOT_IMPLEMENTED" } : {}),
  };

  if (!ok) {
    io.stderr(JSON.stringify(summary, null, 2));
    return 1;
  }

  for (const warning of duplicateWarnings) {
    io.stderr(`Warning [${warning.code}]: ${warning.message}`);
  }
  io.stdout(JSON.stringify(summary, null, 2));
  return 0;
}

async function runTestCommand(
  args: readonly string[],
  io: CliIo,
): Promise<number> {
  const parsed = parseArgs(args, new Set(["bulk"]));
  if (parsed.flags.get("help")) {
    printHelp(io);
    return 0;
  }

  const flowFile = parsed.positionals[0];
  if (!flowFile) {
    io.stderr("Error: test requires <flowFile>.");
    return 1;
  }

  const {
    doc,
    parsed: parsedBase,
    raw,
  } = await loadFlowDocumentWithRaw(flowFile);
  const subflowsDir = getStringFlag(parsed.flags, "subflows");
  const scenariosPath = getStringFlag(parsed.flags, "scenarios");
  const docWithScenarios = await mergeExternalScenariosForFlow(
    doc,
    flowFile,
    scenariosPath,
  );
  const { subflows } = await resolveCliSubflows(flowFile, raw, subflowsDir);
  const hasSubflows = Object.keys(subflows).length > 0;

  const catalogPath = getStringFlag(parsed.flags, "catalog");
  const catalog = catalogPath ? await loadCatalogFile(catalogPath) : undefined;
  const runBulk = parsed.flags.get("bulk") === true;
  const strategyRaw = getStringFlag(parsed.flags, "strategy");

  if (
    strategyRaw !== undefined &&
    !VALID_STRATEGIES.has(strategyRaw as BulkGenerationStrategy)
  ) {
    io.stderr(
      `Error: invalid strategy "${strategyRaw}". Expected one of: ${[...VALID_STRATEGIES].join(", ")}.`,
    );
    return 1;
  }

  let conformanceReport: ParityCheckReport;
  try {
    if (hasSubflows) {
      conformanceReport = verifyConformanceWithSubflows(
        docWithScenarios,
        parsedBase.logic,
        catalog,
        subflows,
      );
    } else {
      const docForVerify: LogicDocument = {
        ...docWithScenarios,
        logic: parsedBase.logic,
      };
      conformanceReport = verifyConformanceBundle(docForVerify, catalog);
    }
  } catch (err) {
    if (isNotImplementedError(err)) {
      io.stderr(
        `Error: ${err instanceof Error ? err.message : "NOT_IMPLEMENTED"}`,
      );
      return 1;
    }
    throw err;
  }

  if (!conformanceReport.ok) {
    io.stderr(
      JSON.stringify({ ok: false, conformance: conformanceReport }, null, 2),
    );
    return 1;
  }

  let bulkSummary: unknown;
  if (runBulk) {
    const effectiveCatalog: FactCatalog = catalog ?? {
      version: docWithScenarios.factCatalogVersion,
      defaultTimezone: docWithScenarios.timezone ?? "UTC",
      sources: {},
      facts: {},
    };
    const bulkResult = runBulkSuite(docWithScenarios, effectiveCatalog, {
      strategy: strategyRaw as BulkGenerationStrategy | undefined,
    });
    bulkSummary = {
      totalCases: bulkResult.cases.length,
      coverage: bulkResult.coverage,
    };
  }

  io.stdout(
    JSON.stringify(
      {
        ok: true,
        flowId: docWithScenarios.id,
        logicHash: docWithScenarios.contract.logicHash,
        conformance: conformanceReport,
        ...(bulkSummary !== undefined ? { bulk: bulkSummary } : {}),
      },
      null,
      2,
    ),
  );
  return 0;
}

async function runQaExportCommand(
  args: readonly string[],
  io: CliIo,
): Promise<number> {
  const parsed = parseArgs(args, new Set());
  if (parsed.flags.get("help")) {
    printHelp(io);
    return 0;
  }

  const flowFile = parsed.positionals[0];
  if (!flowFile) {
    io.stderr("Error: qa-export requires <flowFile>.");
    return 1;
  }

  const catalogPath = getStringFlag(parsed.flags, "catalog");
  if (!catalogPath) {
    io.stderr("Error: qa-export requires --catalog <catalogFile>.");
    return 1;
  }

  const doc = await loadFlowDocument(flowFile);
  const catalog = await loadCatalogFile(catalogPath);
  const prevPath = getStringFlag(parsed.flags, "prev");
  const previousDocument = prevPath
    ? await loadFlowDocument(prevPath)
    : undefined;
  const baseUrl = getStringFlag(parsed.flags, "base-url");
  const endpointPath = getStringFlag(parsed.flags, "endpoint");
  const outDir = getStringFlag(parsed.flags, "out");

  const pack = generateQaAutomationPack(doc, {
    catalog,
    baseUrl,
    endpointPath,
    previousDocument,
  });

  if (!outDir) {
    io.stdout(JSON.stringify(pack, null, 2));
    return 0;
  }

  const resolvedOut = resolve(outDir);
  await mkdir(resolvedOut, { recursive: true });

  const filesWritten: string[] = [];

  const writeArtifact = async (relativePath: string, content: string) => {
    const target = resolve(resolvedOut, relativePath);
    if (!target.startsWith(`${resolvedOut}${sep}`)) {
      throw new Error(`Unsafe output path "${relativePath}".`);
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
    filesWritten.push(relativePath);
  };

  await writeArtifact(
    "openapi.json",
    `${JSON.stringify(pack.openApiSpec, null, 2)}\n`,
  );
  await writeArtifact(
    "vectors.json",
    `${JSON.stringify(pack.vectors, null, 2)}\n`,
  );
  await writeArtifact("vectors.csv", `${pack.vectorsCsv}\n`);
  await writeArtifact(
    "postman_collection.json",
    `${JSON.stringify(pack.postmanCollection, null, 2)}\n`,
  );
  await writeArtifact("logic-flow.spec.ts", pack.playwrightSpecTs);

  for (const brunoFile of pack.brunoFiles) {
    await writeArtifact(join("bruno", brunoFile.filename), brunoFile.content);
  }

  if (pack.regressionDiffMarkdown !== null) {
    await writeArtifact("regression-diff.md", pack.regressionDiffMarkdown);
  }

  io.stdout(
    JSON.stringify(
      {
        ok: true,
        outDir: resolvedOut,
        flowId: pack.flowId,
        logicHash: pack.logicHash,
        vectorCount: pack.vectors.length,
        filesWritten,
      },
      null,
      2,
    ),
  );
  return 0;
}

async function runMcpCommand(
  args: readonly string[],
  io: CliIo,
): Promise<number> {
  const parsed = parseArgs(args, new Set());
  if (parsed.flags.get("help")) {
    printHelp(io);
    return 0;
  }

  const flowsDir = getStringFlag(parsed.flags, "dir") ?? ".";
  const catalogPath = getStringFlag(parsed.flags, "catalog");
  const catalog: FactCatalog = catalogPath
    ? await loadCatalogFile(catalogPath)
    : {
        version: "1.0.0",
        defaultTimezone: "UTC",
        sources: {},
        facts: {},
      };

  const storage = new FileStorageAdapter(flowsDir);
  const mcpModulePath = "./mcp/index.js";

  let mcpModule: Record<string, unknown>;
  try {
    mcpModule = (await import(mcpModulePath)) as Record<string, unknown>;
  } catch (err) {
    io.stderr(
      `Failed to load MCP server module "${mcpModulePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }

  const config = {
    catalog,
    storage,
  };

  if (typeof mcpModule.startLogicMcpStdio === "function") {
    await (mcpModule.startLogicMcpStdio as (cfg: unknown) => Promise<void>)(
      config,
    );
    return 0;
  }

  if (typeof mcpModule.runStdioMcpServer === "function") {
    await (mcpModule.runStdioMcpServer as (cfg: unknown) => Promise<void>)(
      config,
    );
    return 0;
  }

  if (typeof mcpModule.createLogicMcpServer === "function") {
    const server = await (
      mcpModule.createLogicMcpServer as (cfg: unknown) => Promise<{
        connect?: (transport: unknown) => Promise<void>;
      }>
    )(config);
    const stdioTransportPath = "@modelcontextprotocol/sdk/server/stdio.js";
    const { StdioServerTransport } = (await import(stdioTransportPath)) as {
      StdioServerTransport: new () => unknown;
    };
    if (typeof server?.connect === "function") {
      await server.connect(new StdioServerTransport());
      return 0;
    }
  }

  io.stderr("MCP module loaded, but no compatible stdio entrypoint was found.");
  return 1;
}

async function runStudioCommand(
  args: readonly string[],
  io: CliIo,
): Promise<number> {
  const { positionals, flags } = parseArgs(args, new Set(["write"]));
  if (flags.has("help")) {
    io.stdout(`Usage: logic-flow ${STUDIO_USAGE}`);
    return 0;
  }
  const flowPath = positionals[0];
  const directory = getStringFlag(flags, "dir");
  const catalogPath = getStringFlag(flags, "catalog");
  const subflowsDir = getStringFlag(flags, "subflows");
  const scenariosPath = getStringFlag(flags, "scenarios");
  const parityReportPath = getStringFlag(flags, "parity");
  const port = Number(getStringFlag(flags, "port") ?? "0");
  const write = flags.get("write") === true;
  const single = flowPath && positionals.length === 1 && !flags.has("dir");
  const workspace = directory && positionals.length === 0;
  const source = workspace
    ? { directory, subflowsDir, scenariosPath, parityReportPath }
    : single
      ? { file: flowPath, write, subflowsDir, scenariosPath, parityReportPath }
      : undefined;
  if (!source || !catalogPath || (flags.has("write") && !write)) {
    throw new Error(`Usage: logic-flow ${STUDIO_USAGE}`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("--port must be an integer from 0 to 65535.");
  }

  const { loadStudioFiles } = await import("./studio/files");
  const [files, catalog] = await Promise.all([
    loadStudioFiles(source),
    loadCatalogFile(catalogPath),
  ]);
  const { startStudioServer } = await import("./studio/server");
  const { url } = await startStudioServer({
    files,
    catalog,
    write,
    port,
    assets: new URL("./studio/", import.meta.url),
    parityReport: files.parityReport,
  });
  io.stdout(`Studio running at ${url}\nPress Ctrl+C to stop.`);
  return 0;
}

/**
 * Execute the `declarative-logic-flow` CLI command pipeline.
 */
export async function runCli(
  argv: readonly string[],
  io: CliIo = DEFAULT_IO,
): Promise<number> {
  const command = argv[0];
  if (
    !command ||
    command === "-h" ||
    command === "--help" ||
    command === "help"
  ) {
    printHelp(io);
    return 0;
  }

  const rest = argv.slice(1);
  try {
    switch (command) {
      case "validate":
        return await runValidateCommand(rest, io);
      case "test":
        return await runTestCommand(rest, io);
      case "qa-export":
        return await runQaExportCommand(rest, io);
      case "mcp":
        return await runMcpCommand(rest, io);
      case "studio":
        return await runStudioCommand(rest, io);
      default:
        io.stderr(`Unknown command "${command}".`);
        printHelp(io);
        return 1;
    }
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

function isExecutedAsCli(): boolean {
  const meta = import.meta as ImportMeta & { main?: boolean };
  if (typeof meta.main === "boolean") {
    return meta.main;
  }
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    return (
      realpathSync(resolve(entryArg)) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isExecutedAsCli()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(
        `Fatal: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
