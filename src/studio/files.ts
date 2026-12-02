import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { computeLogicHash, isForbiddenObjectKey } from "../core/canonical";
import type { ConformanceVector, LogicDocument } from "../core/types";
import type { StudioParityReport } from "../react/types";
import { ConformanceVectorSchema, parseLogicDocument } from "../schema";

export type { StudioParityReport } from "../react/types";

export interface StudioFile {
  fileName: string;
  path: string;
  flow: LogicDocument;
  revision: string;
}

export interface StudioLoadOptions {
  subflowsDir?: string;
  scenariosPath?: string;
  parityReportPath?: string;
}

export type StudioFiles = (
  | { kind: "single"; entries: [StudioFile] }
  | { kind: "directory"; entries: StudioFile[] }
) & {
  parityReport?: StudioParityReport;
};

export class StudioConflictError extends Error {}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (isPlainObject(value)) {
    return sanitizePlainRecord(value);
  }
  return value;
}

function sanitizePlainRecord(
  record: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (isForbiddenObjectKey(key) || value === undefined) continue;
    out[key] = sanitizeJsonValue(value);
  }
  return out;
}

function validateAndSanitizeMeta(
  container: Record<string, unknown>,
  contextLabel: string,
): Record<string, unknown> | undefined {
  if (!Object.hasOwn(container, "meta") || container.meta === undefined) {
    return undefined;
  }
  if (!isPlainObject(container.meta)) {
    throw new Error(`Invalid meta on ${contextLabel}: expected an object.`);
  }
  return sanitizePlainRecord(container.meta);
}

/**
 * Re-attach permissive optional `meta` (on document, states, rules, rows, transitions)
 * and `interface.outputDefs` stripped by Zod's strict `z.object(...)` parser.
 */
export function preserveDocumentMetadata(
  raw: unknown,
  parsed: LogicDocument,
): LogicDocument {
  if (!isPlainObject(raw)) {
    return parsed;
  }

  let rootMeta: Record<string, unknown> | undefined;
  if (Object.hasOwn(raw, "meta") && raw.meta !== undefined) {
    if (!isPlainObject(raw.meta)) {
      throw new Error("Invalid document meta: expected an object.");
    }
    rootMeta = sanitizePlainRecord(raw.meta);
  }

  let nextInterface = parsed.interface;
  if (
    Object.hasOwn(raw, "interface") &&
    isPlainObject(raw.interface) &&
    Object.hasOwn(raw.interface, "outputDefs") &&
    raw.interface.outputDefs !== undefined
  ) {
    if (!isPlainObject(raw.interface.outputDefs)) {
      throw new Error("Invalid interface.outputDefs: expected an object.");
    }
    for (const [key, def] of Object.entries(raw.interface.outputDefs)) {
      if (isForbiddenObjectKey(key) || def === undefined) continue;
      if (!isPlainObject(def)) {
        throw new Error(
          `Invalid interface.outputDefs["${key}"]: expected an object.`,
        );
      }
    }
    nextInterface = {
      ...parsed.interface,
      outputDefs: sanitizePlainRecord(raw.interface.outputDefs),
    } as LogicDocument["interface"];
  }

  let nextLogic = parsed.logic;
  if (
    Object.hasOwn(raw, "logic") &&
    isPlainObject(raw.logic) &&
    Object.hasOwn(raw.logic, "states") &&
    isPlainObject(raw.logic.states)
  ) {
    const rawStates = raw.logic.states;
    const nextStates: Record<string, LogicDocument["logic"]["states"][string]> =
      {};

    for (const [stateId, parsedState] of Object.entries(parsed.logic.states)) {
      if (isForbiddenObjectKey(stateId)) continue;
      const rawState = Object.hasOwn(rawStates, stateId)
        ? rawStates[stateId]
        : undefined;
      if (!isPlainObject(rawState)) {
        nextStates[stateId] = parsedState;
        continue;
      }

      const stateMeta = validateAndSanitizeMeta(rawState, `state "${stateId}"`);
      let updatedState: LogicDocument["logic"]["states"][string] = parsedState;

      if (parsedState.kind === "branch" && Array.isArray(rawState.rules)) {
        const rawRules: unknown[] = rawState.rules;
        const nextRules = parsedState.rules.map((parsedRule, idx) => {
          const rawRule = rawRules[idx];
          if (!isPlainObject(rawRule)) return parsedRule;
          const ruleMeta = validateAndSanitizeMeta(
            rawRule,
            `rule "${parsedRule.id}" in state "${stateId}"`,
          );
          return ruleMeta ? { ...parsedRule, meta: ruleMeta } : parsedRule;
        });
        updatedState = { ...parsedState, rules: nextRules };
      } else if (
        parsedState.kind === "decisionTable" &&
        Array.isArray(rawState.rows)
      ) {
        const rawRows: unknown[] = rawState.rows;
        const nextRows = parsedState.rows.map((parsedRow, idx) => {
          const rawRow = rawRows[idx];
          if (!isPlainObject(rawRow)) return parsedRow;
          const rowMeta = validateAndSanitizeMeta(
            rawRow,
            `row "${parsedRow.id}" in state "${stateId}"`,
          );
          return rowMeta ? { ...parsedRow, meta: rowMeta } : parsedRow;
        });
        updatedState = { ...parsedState, rows: nextRows };
      } else if (
        parsedState.kind === "step" &&
        Array.isArray(rawState.transitions)
      ) {
        const rawTransitions: unknown[] = rawState.transitions;
        const nextTransitions = parsedState.transitions.map(
          (parsedTransition, idx) => {
            const rawTransition = rawTransitions[idx];
            if (!isPlainObject(rawTransition)) return parsedTransition;
            const transitionMeta = validateAndSanitizeMeta(
              rawTransition,
              `transition "${parsedTransition.id}" in state "${stateId}"`,
            );
            return transitionMeta
              ? { ...parsedTransition, meta: transitionMeta }
              : parsedTransition;
          },
        );
        updatedState = { ...parsedState, transitions: nextTransitions };
      }

      nextStates[stateId] = (
        stateMeta ? { ...updatedState, meta: stateMeta } : updatedState
      ) as LogicDocument["logic"]["states"][string];
    }

    nextLogic = {
      ...parsed.logic,
      states: nextStates,
    };
  }

  return {
    ...parsed,
    interface: nextInterface,
    logic: nextLogic,
    ...(rootMeta ? { meta: rootMeta } : {}),
  } as LogicDocument;
}

function fileRevision(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function parseStudioFlow(raw: unknown): LogicDocument {
  const base = parseLogicDocument(raw);
  if (base.contract.logicHash !== computeLogicHash(base.logic)) {
    throw new Error("The document's logic hash does not match its logic.");
  }
  return preserveDocumentMetadata(raw, base);
}

/**
 * Recursively discover `*.flow.json` files beneath `rootDir` (skipping `.git`,
 * `node_modules`, and symlinks), sorted deterministically by POSIX relative path.
 */
export async function discoverFlowFilePaths(
  rootDir: string,
): Promise<Array<{ relativePath: string; fullPath: string }>> {
  const realRoot = await realpath(rootDir);
  const results: Array<{ relativePath: string; fullPath: string }> = [];

  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") {
        continue;
      }
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (entry.isFile() && entry.name.endsWith(".flow.json")) {
        const relativePath = relative(realRoot, fullPath).split(sep).join("/");
        results.push({ relativePath, fullPath });
      }
    }
  }

  await walk(realRoot);
  results.sort((a, b) =>
    a.relativePath < b.relativePath
      ? -1
      : a.relativePath > b.relativePath
        ? 1
        : 0,
  );
  return results;
}

async function discoverJsonFilePaths(
  rootDir: string,
): Promise<Array<{ relativePath: string; fullPath: string }>> {
  const realRoot = await realpath(rootDir);
  const results: Array<{ relativePath: string; fullPath: string }> = [];

  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") {
        continue;
      }
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (entry.isFile() && entry.name.endsWith(".json")) {
        const relativePath = relative(realRoot, fullPath).split(sep).join("/");
        results.push({ relativePath, fullPath });
      }
    }
  }

  await walk(realRoot);
  results.sort((a, b) =>
    a.relativePath < b.relativePath
      ? -1
      : a.relativePath > b.relativePath
        ? 1
        : 0,
  );
  return results;
}

function flowBaseName(flowFilePath: string): string {
  const name = basename(flowFilePath);
  if (name.endsWith(".flow.json")) {
    return name.slice(0, -".flow.json".length);
  }
  if (name.endsWith(".json")) {
    return name.slice(0, -".json".length);
  }
  return name;
}

function parseVectorList(
  items: unknown[],
  sourcePath: string,
): ConformanceVector[] {
  const vectors: ConformanceVector[] = [];
  for (let i = 0; i < items.length; i++) {
    try {
      vectors.push(
        ConformanceVectorSchema.parse(items[i]) as ConformanceVector,
      );
    } catch (error) {
      throw new Error(
        `Invalid conformance vector at index ${i} in "${sourcePath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return vectors;
}

function extractVectorsForFlow(
  raw: unknown,
  flowId: string,
  sourcePath: string,
  allowBareArray: boolean,
): ConformanceVector[] {
  if (Array.isArray(raw)) {
    return allowBareArray ? parseVectorList(raw, sourcePath) : [];
  }
  if (!isPlainObject(raw)) {
    throw new Error(
      `Invalid scenarios file "${sourcePath}": expected a JSON array or object.`,
    );
  }

  const hasFlowIdField = Object.hasOwn(raw, "flowId");
  const hasListField =
    Object.hasOwn(raw, "scenarios") ||
    Object.hasOwn(raw, "conformanceVectors") ||
    Object.hasOwn(raw, "vectors");

  if (hasFlowIdField || hasListField) {
    if (hasFlowIdField && raw.flowId !== undefined) {
      if (typeof raw.flowId !== "string") {
        throw new Error(
          `Invalid scenarios file "${sourcePath}": "flowId" must be a string.`,
        );
      }
      if (raw.flowId !== flowId) {
        return [];
      }
    } else if (!allowBareArray) {
      return [];
    }

    const list = raw.scenarios ?? raw.conformanceVectors ?? raw.vectors;
    if (list === undefined) {
      return [];
    }
    if (!Array.isArray(list)) {
      throw new Error(
        `Invalid scenarios file "${sourcePath}": expected an array of scenarios.`,
      );
    }
    return parseVectorList(list, sourcePath);
  }

  if (Object.hasOwn(raw, "flows") && isPlainObject(raw.flows)) {
    if (!isForbiddenObjectKey(flowId) && Object.hasOwn(raw.flows, flowId)) {
      const entry = raw.flows[flowId];
      if (Array.isArray(entry)) {
        return parseVectorList(entry, sourcePath);
      }
      if (isPlainObject(entry)) {
        const list =
          entry.scenarios ?? entry.conformanceVectors ?? entry.vectors;
        if (Array.isArray(list)) {
          return parseVectorList(list, sourcePath);
        }
      }
      throw new Error(
        `Invalid scenarios entry for flow "${flowId}" in "${sourcePath}".`,
      );
    }
    return [];
  }

  if (!isForbiddenObjectKey(flowId) && Object.hasOwn(raw, flowId)) {
    const entry = raw[flowId];
    if (Array.isArray(entry)) {
      return parseVectorList(entry, sourcePath);
    }
    if (isPlainObject(entry)) {
      const list = entry.scenarios ?? entry.conformanceVectors ?? entry.vectors;
      if (Array.isArray(list)) {
        return parseVectorList(list, sourcePath);
      }
    }
    throw new Error(
      `Invalid scenarios entry for flow "${flowId}" in "${sourcePath}".`,
    );
  }

  return [];
}

async function readJsonForScenarios(filePath: string): Promise<unknown> {
  const text = await readFile(filePath, "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Invalid JSON in scenarios file "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Load sibling `<flowBase>.scenarios.json` / `<flowId>.scenarios.json` and optional
 * explicit `scenariosPath` vectors, merging them in-memory onto `flow.contract.conformanceVectors`
 * without mutating disk files or `logicHash`.
 */
export async function mergeExternalScenariosForFlow(
  flow: LogicDocument,
  flowFilePath: string,
  scenariosPath?: string,
  options?: { allowBareArray?: boolean },
): Promise<LogicDocument> {
  const flowDir = dirname(resolve(flowFilePath));
  const base = flowBaseName(flowFilePath);
  const candidatePaths = new Set<string>([
    resolve(flowDir, `${base}.scenarios.json`),
  ]);
  if (
    flow.id &&
    !flow.id.includes("/") &&
    !flow.id.includes("\\") &&
    flow.id !== "." &&
    flow.id !== ".."
  ) {
    candidatePaths.add(resolve(flowDir, `${flow.id}.scenarios.json`));
  }

  const collected: ConformanceVector[] = [];
  const loadedScenarioPaths = new Set<string>();

  for (const candidatePath of candidatePaths) {
    let raw: unknown;
    try {
      raw = await readJsonForScenarios(candidatePath);
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        (error as { code?: string }).code === "ENOENT"
      ) {
        continue;
      }
      throw error;
    }
    loadedScenarioPaths.add(candidatePath);
    collected.push(...extractVectorsForFlow(raw, flow.id, candidatePath, true));
  }

  if (scenariosPath !== undefined) {
    const resolvedScenarios = resolve(scenariosPath);
    const scenarioStat = await stat(resolvedScenarios);
    if (scenarioStat.isFile()) {
      const canonicalScenarioPath = await realpath(resolvedScenarios);
      if (
        !loadedScenarioPaths.has(resolvedScenarios) &&
        !loadedScenarioPaths.has(canonicalScenarioPath)
      ) {
        const raw = await readJsonForScenarios(resolvedScenarios);
        collected.push(
          ...extractVectorsForFlow(
            raw,
            flow.id,
            resolvedScenarios,
            options?.allowBareArray !== false,
          ),
        );
      }
    } else if (scenarioStat.isDirectory()) {
      const jsonFiles = await discoverJsonFilePaths(resolvedScenarios);
      for (const item of jsonFiles) {
        if (loadedScenarioPaths.has(item.fullPath)) continue;
        const fileName = basename(item.fullPath);
        const isExactNameMatch =
          fileName === `${base}.scenarios.json` ||
          fileName === `${flow.id}.scenarios.json` ||
          fileName === `${base}.json` ||
          fileName === `${flow.id}.json`;
        const isScenarioFile = fileName.endsWith(".scenarios.json");
        if (isExactNameMatch || isScenarioFile) {
          const raw = await readJsonForScenarios(item.fullPath);
          collected.push(
            ...extractVectorsForFlow(
              raw,
              flow.id,
              item.fullPath,
              isExactNameMatch,
            ),
          );
          continue;
        }
        let raw: unknown;
        try {
          raw = await readJsonForScenarios(item.fullPath);
        } catch {
          continue;
        }
        if (
          isPlainObject(raw) &&
          ((Object.hasOwn(raw, "flows") && isPlainObject(raw.flows)) ||
            (!isForbiddenObjectKey(flow.id) &&
              Object.hasOwn(raw, flow.id) &&
              (Array.isArray(raw[flow.id]) || isPlainObject(raw[flow.id]))))
        ) {
          collected.push(
            ...extractVectorsForFlow(raw, flow.id, item.fullPath, false),
          );
        }
      }
    } else {
      throw new Error(
        `Scenarios path "${scenariosPath}" is neither a file nor a directory.`,
      );
    }
  }

  if (collected.length === 0) {
    return flow;
  }

  const existing = flow.contract.conformanceVectors;
  const seenIds = new Set(existing.map((vector) => vector.id));
  const appended: ConformanceVector[] = [];
  for (const vector of collected) {
    if (seenIds.has(vector.id)) continue;
    seenIds.add(vector.id);
    appended.push(vector);
  }
  if (appended.length === 0) {
    return flow;
  }

  return {
    ...flow,
    contract: {
      ...flow.contract,
      conformanceVectors: [...existing, ...appended],
    },
  };
}

export function parseStudioParityReport(
  raw: unknown,
): StudioParityReport | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.totalAssertions !== "number" ||
    !Number.isFinite(raw.totalAssertions) ||
    raw.totalAssertions < 0
  ) {
    return null;
  }
  if (
    typeof raw.diffs !== "number" ||
    !Number.isFinite(raw.diffs) ||
    raw.diffs < 0
  ) {
    return null;
  }

  const report: StudioParityReport = {
    totalAssertions: raw.totalAssertions,
    diffs: raw.diffs,
  };
  if (typeof raw.flowId === "string") report.flowId = raw.flowId;
  if (typeof raw.logicHash === "string") report.logicHash = raw.logicHash;
  if (typeof raw.suiteName === "string") {
    report.suiteName = raw.suiteName;
  }
  if (
    typeof raw.suites === "number" &&
    Number.isFinite(raw.suites) &&
    raw.suites >= 0
  ) {
    report.suites = raw.suites;
  }
  if (
    typeof raw.passedAssertions === "number" &&
    Number.isFinite(raw.passedAssertions) &&
    raw.passedAssertions >= 0
  ) {
    report.passedAssertions = raw.passedAssertions;
  }
  if (typeof raw.ranAt === "string") {
    report.ranAt = raw.ranAt;
  }
  if (typeof raw.serviceRevision === "string") {
    report.serviceRevision = raw.serviceRevision;
  }
  if (typeof raw.runner === "string") report.runner = raw.runner;
  if (typeof raw.timezone === "string" || raw.timezone === null) {
    report.timezone = raw.timezone;
  }
  if (typeof raw.catalogVersion === "string") {
    report.catalogVersion = raw.catalogVersion;
  }
  for (const key of ["seededCases", "propertyCases"] as const) {
    const count = raw[key];
    if (
      typeof count === "number" &&
      Number.isSafeInteger(count) &&
      count >= 0
    ) {
      report[key] = count;
    }
  }
  if (Array.isArray(raw.serviceRules)) {
    const rules = [];
    for (const entry of raw.serviceRules) {
      if (
        !isPlainObject(entry) ||
        typeof entry.flowId !== "string" ||
        typeof entry.ruleId !== "string" ||
        !entry.flowId ||
        !entry.ruleId
      ) {
        return null;
      }
      rules.push({
        flowId: entry.flowId,
        ruleId: entry.ruleId,
        ...(typeof entry.label === "string" ? { label: entry.label } : {}),
        ...(typeof entry.source === "string" ? { source: entry.source } : {}),
      });
    }
    report.serviceRules = rules;
    if (raw.serviceRuleInventoryComplete === true) {
      report.serviceRuleInventoryComplete = true;
    }
  }
  if (typeof raw.summary === "string") {
    report.summary = raw.summary;
  }
  return report;
}

export async function loadParityReport(
  autoCandidatePath: string,
  explicitParityPath?: string,
): Promise<StudioParityReport | undefined> {
  if (explicitParityPath !== undefined) {
    const resolved = resolve(explicitParityPath);
    const rawText = await readFile(resolved, "utf8");
    const parsed = parseStudioParityReport(JSON.parse(rawText));
    if (!parsed) {
      throw new Error(
        `Invalid parity report "${explicitParityPath}": expected numeric totalAssertions and diffs fields.`,
      );
    }
    return parsed;
  }

  try {
    const rawText = await readFile(autoCandidatePath, "utf8");
    return parseStudioParityReport(JSON.parse(rawText)) ?? undefined;
  } catch {
    return undefined;
  }
}

async function readStudioFile(path: string, allowSymlink = false) {
  const file = await open(
    path,
    constants.O_RDONLY |
      constants.O_NONBLOCK |
      (allowSymlink ? 0 : constants.O_NOFOLLOW),
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Expected a regular file.");
    return { bytes: await file.readFile(), stat };
  } finally {
    await file.close();
  }
}

async function loadStudioFile(
  path: string,
  allowSymlink = false,
  displayFileName?: string,
): Promise<StudioFile> {
  try {
    const { bytes } = await readStudioFile(path, allowSymlink);
    const flow = parseStudioFlow(JSON.parse(bytes.toString("utf8")));
    return {
      fileName: displayFileName ?? basename(path),
      path,
      flow,
      revision: fileRevision(bytes),
    };
  } catch (error) {
    throw new Error(
      `Could not load flow "${path}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function allocateDisplayName(
  relativePath: string,
  prefix: string,
  usedFileNames: Set<string>,
): string {
  let candidate = relativePath;
  if (usedFileNames.has(candidate)) {
    candidate = `${prefix}/${relativePath}`;
    let counter = 2;
    while (usedFileNames.has(candidate)) {
      candidate = `${prefix}-${counter}/${relativePath}`;
      counter++;
    }
  }
  usedFileNames.add(candidate);
  return candidate;
}

export async function loadStudioFiles(
  source: ({ directory: string } | { file: string; write: boolean }) &
    StudioLoadOptions,
): Promise<StudioFiles> {
  if ("file" in source) {
    const absolute = resolve(source.file);
    const path = join(await realpath(dirname(absolute)), basename(absolute));
    const primary = await loadStudioFile(path, !source.write);
    const seenPaths = new Set<string>([primary.path]);
    try {
      seenPaths.add(await realpath(primary.path));
    } catch {
      // Keep primary.path only if realpath cannot be resolved.
    }
    const usedFileNames = new Set<string>([primary.fileName]);
    const extraSubflows: StudioFile[] = [];

    if (source.subflowsDir) {
      const realSubflowsDir = await realpath(source.subflowsDir);
      const subflowItems = await discoverFlowFilePaths(realSubflowsDir);
      const prefix = basename(realSubflowsDir);
      for (const item of subflowItems) {
        if (seenPaths.has(item.fullPath)) continue;
        seenPaths.add(item.fullPath);
        const displayName = allocateDisplayName(
          item.relativePath,
          prefix,
          usedFileNames,
        );
        extraSubflows.push(
          await loadStudioFile(item.fullPath, false, displayName),
        );
      }
    }

    const allowBareArray = extraSubflows.length === 0;
    const allEntries = [primary, ...extraSubflows];
    for (const entry of allEntries) {
      entry.flow = await mergeExternalScenariosForFlow(
        entry.flow,
        entry.path,
        source.scenariosPath,
        { allowBareArray },
      );
    }

    const parityReport = await loadParityReport(
      join(dirname(path), "parity.json"),
      source.parityReportPath,
    );

    if (extraSubflows.length > 0) {
      return {
        kind: "directory",
        entries: allEntries,
        ...(parityReport ? { parityReport } : {}),
      };
    }

    return {
      kind: "single",
      entries: [primary],
      ...(parityReport ? { parityReport } : {}),
    };
  }

  const directory = await realpath(source.directory);
  const discovered = await discoverFlowFilePaths(directory);
  const files: StudioFile[] = [];
  const seenPaths = new Set<string>();
  const usedFileNames = new Set<string>();

  for (const item of discovered) {
    seenPaths.add(item.fullPath);
    usedFileNames.add(item.relativePath);
    files.push(await loadStudioFile(item.fullPath, false, item.relativePath));
  }

  if (source.subflowsDir) {
    const realSubflowsDir = await realpath(source.subflowsDir);
    const subflowItems = await discoverFlowFilePaths(realSubflowsDir);
    const prefix = basename(realSubflowsDir);
    for (const item of subflowItems) {
      if (seenPaths.has(item.fullPath)) continue;
      seenPaths.add(item.fullPath);
      const displayName = allocateDisplayName(
        item.relativePath,
        prefix,
        usedFileNames,
      );
      files.push(await loadStudioFile(item.fullPath, false, displayName));
    }
  }

  if (files.length === 0) {
    throw new Error(`No .flow.json files found in "${directory}".`);
  }

  const allowBareArray = files.length === 1;
  for (const entry of files) {
    entry.flow = await mergeExternalScenariosForFlow(
      entry.flow,
      entry.path,
      source.scenariosPath,
      { allowBareArray },
    );
  }

  const parityReport = await loadParityReport(
    join(directory, "parity.json"),
    source.parityReportPath,
  );

  return {
    kind: "directory",
    entries: files,
    ...(parityReport ? { parityReport } : {}),
  };
}

async function readCurrentFile(entry: StudioFile) {
  try {
    if ((await realpath(dirname(entry.path))) !== dirname(entry.path)) {
      throw new Error("Flow directory changed.");
    }
    const current = await readStudioFile(entry.path);
    if (fileRevision(current.bytes) === entry.revision) return current.stat;
  } catch {
    // Missing files and replaced paths are also conflicts.
  }
  throw new StudioConflictError(
    "The flow file changed on disk. Restart Studio to load the latest version.",
  );
}

export async function saveStudioFile(
  entry: StudioFile,
  flow: LogicDocument,
): Promise<string> {
  const current = await readCurrentFile(entry);
  const bytes = Buffer.from(`${JSON.stringify(flow, null, 2)}\n`);
  const temporaryPath = join(
    dirname(entry.path),
    `.logic-flow-${randomUUID()}.tmp`,
  );
  const temporary = await open(temporaryPath, "wx", current.mode & 0o777);
  try {
    try {
      await temporary.writeFile(bytes);
      await temporary.chmod(current.mode & 0o777);
      await temporary.sync();
    } finally {
      await temporary.close();
    }
    const latest = await readCurrentFile(entry);
    const temporaryStat = await lstat(temporaryPath);
    if (
      latest.dev !== current.dev ||
      latest.ino !== current.ino ||
      !temporaryStat.isFile()
    ) {
      throw new StudioConflictError(
        "The flow file changed on disk. Restart Studio to load the latest version.",
      );
    }
    await rename(temporaryPath, entry.path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
  return fileRevision(bytes);
}
