import { runBulkSuite } from "../contract";
import { canonicalizeJson } from "../core/canonical";
import { type FactCatalog, isSensitiveFact } from "../core/catalog";
import { evaluateFlow } from "../core/evaluator";
import { extractFactManifest } from "../core/manifest";
import { createShareableLogicDocument } from "../core/redact";
import { formatSubflowKey } from "../core/subflow";
import type {
  EvaluationResult,
  LogicDocument,
  LogicStateNode,
  StateTraceStep,
} from "../core/types";
import { parseLogicDocument } from "../schema";
import {
  generateBrunoFiles,
  generatePlaywrightSpecTs,
  generatePostmanCollection,
  generateVectorsCsv,
} from "./collections";
import { generateOpenApiSpec } from "./openapi";
import type { QaAutomationPack, QaExportOptions, QaVectorCase } from "./types";

function isNotImplementedError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith("NOT_IMPLEMENTED");
}

function extractMatchedRuleIds(steps: readonly StateTraceStep[]): string[] {
  const ids: string[] = [];
  for (const step of steps) {
    if (step.matchedRuleId) {
      ids.push(step.matchedRuleId);
    }
    if (step.matchedRowIds) {
      ids.push(...step.matchedRowIds);
    }
    if (step.outcomeChainTrace) {
      if (step.outcomeChainTrace.matchedInitialRuleId) {
        ids.push(step.outcomeChainTrace.matchedInitialRuleId);
      }
      for (const hop of step.outcomeChainTrace.hops) {
        ids.push(hop.transitionId);
      }
    }
  }
  return ids;
}

function makeUniqueCaseId(baseId: string, seen: Set<string>): string {
  if (!seen.has(baseId)) {
    seen.add(baseId);
    return baseId;
  }
  let counter = 2;
  while (seen.has(`${baseId}_${counter}`)) {
    counter++;
  }
  const unique = `${baseId}_${counter}`;
  seen.add(unique);
  return unique;
}

function diffSets(
  prevItems: readonly string[],
  currItems: readonly string[],
): { added: string[]; removed: string[]; common: string[] } {
  const prevSet = new Set(prevItems);
  const currSet = new Set(currItems);
  const added = [...currSet].filter((item) => !prevSet.has(item)).sort();
  const removed = [...prevSet].filter((item) => !currSet.has(item)).sort();
  const common = [...currSet].filter((item) => prevSet.has(item)).sort();
  return { added, removed, common };
}

function diffById<T extends { id: string }>(
  prevItems: readonly T[],
  currItems: readonly T[],
): { added: string[]; removed: string[]; modified: string[] } {
  const prevMap = new Map(prevItems.map((item) => [item.id, item]));
  const currMap = new Map(currItems.map((item) => [item.id, item]));

  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];

  for (const id of currMap.keys()) {
    if (!prevMap.has(id)) {
      added.push(id);
    }
  }
  for (const [id, prevItem] of prevMap.entries()) {
    const currItem = currMap.get(id);
    if (!currItem) {
      removed.push(id);
    } else if (canonicalizeJson(prevItem) !== canonicalizeJson(currItem)) {
      modified.push(id);
    }
  }

  added.sort();
  removed.sort();
  modified.sort();
  return { added, removed, modified };
}

function pushIdDiff(
  details: string[],
  label: string,
  diff: { added: string[]; removed: string[]; modified: string[] },
): void {
  if (diff.added.length > 0) {
    details.push(`added ${label} [${diff.added.join(", ")}]`);
  }
  if (diff.removed.length > 0) {
    details.push(`removed ${label} [${diff.removed.join(", ")}]`);
  }
  if (diff.modified.length > 0) {
    details.push(`modified ${label} [${diff.modified.join(", ")}]`);
  }
}

function describeStateModification(
  stateId: string,
  prev: LogicStateNode,
  curr: LogicStateNode,
): string[] {
  if (prev.kind !== curr.kind) {
    return [
      `- \`${stateId}\`: kind changed \`${prev.kind}\` -> \`${curr.kind}\``,
    ];
  }

  const details: string[] = [];
  switch (curr.kind) {
    case "branch": {
      const p = prev as Extract<LogicStateNode, { kind: "branch" }>;
      pushIdDiff(details, "rules", diffById(p.rules, curr.rules));
      if (p.defaultTarget !== curr.defaultTarget) {
        details.push(
          `defaultTarget \`${p.defaultTarget}\` -> \`${curr.defaultTarget}\``,
        );
      }
      if (
        canonicalizeJson(p.defaultOutput) !==
        canonicalizeJson(curr.defaultOutput)
      ) {
        details.push("defaultOutput updated");
      }
      break;
    }
    case "decisionTable": {
      const p = prev as Extract<LogicStateNode, { kind: "decisionTable" }>;
      if (p.hitPolicy !== curr.hitPolicy) {
        details.push(`hitPolicy \`${p.hitPolicy}\` -> \`${curr.hitPolicy}\``);
      }
      if (canonicalizeJson(p.inputs) !== canonicalizeJson(curr.inputs)) {
        details.push("inputs changed");
      }
      pushIdDiff(details, "rows", diffById(p.rows, curr.rows));
      if (p.defaultTarget !== curr.defaultTarget) {
        details.push(
          `defaultTarget \`${p.defaultTarget ?? "(none)"}\` -> \`${curr.defaultTarget ?? "(none)"}\``,
        );
      }
      break;
    }
    case "step": {
      const p = prev as Extract<LogicStateNode, { kind: "step" }>;
      pushIdDiff(
        details,
        "transitions",
        diffById(p.transitions, curr.transitions),
      );
      if (p.screen !== curr.screen) {
        details.push(
          `screen \`${p.screen ?? "(none)"}\` -> \`${curr.screen ?? "(none)"}\``,
        );
      }
      break;
    }
    case "compute": {
      const p = prev as Extract<LogicStateNode, { kind: "compute" }>;
      pushIdDiff(
        details,
        "assignments",
        diffById(p.assignments, curr.assignments),
      );
      if (p.next !== curr.next) {
        details.push(`next \`${p.next}\` -> \`${curr.next}\``);
      }
      break;
    }
    case "outcomeChain": {
      const p = prev as Extract<LogicStateNode, { kind: "outcomeChain" }>;
      if (p.outcomeKey !== curr.outcomeKey) {
        details.push(
          `outcomeKey \`${p.outcomeKey}\` -> \`${curr.outcomeKey}\``,
        );
      }
      if (p.initialOutcomeKey !== curr.initialOutcomeKey) {
        details.push(
          `initialOutcomeKey \`${p.initialOutcomeKey ?? "(none)"}\` -> \`${curr.initialOutcomeKey ?? "(none)"}\``,
        );
      }
      if (p.defaultOutcomeId !== curr.defaultOutcomeId) {
        details.push(
          `defaultOutcomeId \`${p.defaultOutcomeId}\` -> \`${curr.defaultOutcomeId}\``,
        );
      }
      if (p.evaluationMode !== curr.evaluationMode) {
        details.push(
          `evaluationMode \`${p.evaluationMode}\` -> \`${curr.evaluationMode}\``,
        );
      }
      if (p.visitPolicy !== curr.visitPolicy) {
        details.push(
          `visitPolicy \`${p.visitPolicy ?? "(none)"}\` -> \`${curr.visitPolicy ?? "(none)"}\``,
        );
      }
      if (p.next !== curr.next) {
        details.push(`next \`${p.next}\` -> \`${curr.next}\``);
      }
      pushIdDiff(details, "outcomes", diffById(p.outcomes, curr.outcomes));
      pushIdDiff(
        details,
        "initialRules",
        diffById(p.initialRules, curr.initialRules),
      );
      pushIdDiff(
        details,
        "transitions",
        diffById(p.transitions, curr.transitions),
      );
      if (
        canonicalizeJson(p.outputRoutes) !== canonicalizeJson(curr.outputRoutes)
      ) {
        details.push("outputRoutes updated");
      }
      if (canonicalizeJson(p.stages) !== canonicalizeJson(curr.stages)) {
        details.push("stages updated");
      }
      break;
    }
    case "subflow": {
      const p = prev as Extract<LogicStateNode, { kind: "subflow" }>;
      if (canonicalizeJson(p.flowRef) !== canonicalizeJson(curr.flowRef)) {
        details.push(
          `flowRef \`${formatSubflowKey(p.flowRef)}\` -> \`${formatSubflowKey(curr.flowRef)}\``,
        );
      }
      if (
        canonicalizeJson(p.outputRoutes) !== canonicalizeJson(curr.outputRoutes)
      ) {
        details.push("outputRoutes updated");
      }
      if (canonicalizeJson(p.inputMap) !== canonicalizeJson(curr.inputMap)) {
        details.push("inputMap updated");
      }
      if (p.defaultTarget !== curr.defaultTarget) {
        details.push(
          `defaultTarget \`${p.defaultTarget ?? "(none)"}\` -> \`${curr.defaultTarget ?? "(none)"}\``,
        );
      }
      break;
    }
    case "terminal": {
      const p = prev as Extract<LogicStateNode, { kind: "terminal" }>;
      if (p.exitPort !== curr.exitPort) {
        details.push(`exitPort \`${p.exitPort}\` -> \`${curr.exitPort}\``);
      }
      if (canonicalizeJson(p.output) !== canonicalizeJson(curr.output)) {
        details.push("output updated");
      }
      break;
    }
  }

  if (details.length === 0) {
    details.push("metadata/effects updated");
  }
  return [`- \`${stateId}\` (${curr.kind}): ${details.join("; ")}`];
}

function summarizeVectorDiffs(
  prev: LogicDocument,
  curr: LogicDocument,
  vectors: readonly QaVectorCase[],
  catalog: FactCatalog,
): string[] {
  if (vectors.length === 0) {
    return ["- No vectors available for behavioral comparison."];
  }

  const changedLines: string[] = [];
  let unchangedCount = 0;

  for (const vector of vectors) {
    let prevRes: EvaluationResult;
    let currRes: EvaluationResult;
    try {
      const evalInput = {
        snapshot: {
          db: vector.dbSeedFacts,
          req: vector.requestPayload.req,
        },
        clock: vector.requestPayload.clock,
        currentState: vector.requestPayload.currentState,
        event: vector.requestPayload.event,
      };
      prevRes = evaluateFlow(prev, evalInput, catalog);
      currRes = evaluateFlow(curr, evalInput, catalog);
    } catch (err) {
      if (isNotImplementedError(err)) {
        return [
          "- Behavioral evaluation skipped (`evaluateFlow` is not yet implemented).",
        ];
      }
      throw err;
    }

    const diffs: string[] = [];
    if (prevRes.status !== currRes.status) {
      diffs.push(`status \`${prevRes.status}\` -> \`${currRes.status}\``);
    }
    if (prevRes.finalState !== currRes.finalState) {
      diffs.push(
        `finalState \`${prevRes.finalState}\` -> \`${currRes.finalState}\``,
      );
    }
    if (prevRes.exitPort !== currRes.exitPort) {
      diffs.push(
        `exitPort \`${prevRes.exitPort ?? "null"}\` -> \`${currRes.exitPort ?? "null"}\``,
      );
    }
    if (
      canonicalizeJson(prevRes.outcome) !== canonicalizeJson(currRes.outcome)
    ) {
      diffs.push(
        `outcome \`${canonicalizeJson(prevRes.outcome)}\` -> \`${canonicalizeJson(currRes.outcome)}\``,
      );
    }

    if (diffs.length === 0) {
      unchangedCount++;
    } else {
      changedLines.push(`- \`${vector.caseId}\`: ${diffs.join("; ")}`);
    }
  }

  return [
    `- Evaluated ${vectors.length} vectors: ${unchangedCount} unchanged, ${changedLines.length} changed.`,
    ...changedLines,
  ];
}

function buildRegressionDiffMarkdown(
  prevRaw: LogicDocument,
  curr: LogicDocument,
  vectors: readonly QaVectorCase[],
  catalog: FactCatalog,
): string {
  const prev = parseLogicDocument(prevRaw);
  const prevManifest = extractFactManifest(prev, catalog);
  const currManifest = extractFactManifest(curr, catalog);

  const dbDiff = diffSets(prevManifest.dbFactIds, currManifest.dbFactIds);
  const reqDiff = diffSets(prevManifest.reqFactIds, currManifest.reqFactIds);
  const derivedDiff = diffSets(
    prevManifest.derivedFactIds,
    currManifest.derivedFactIds,
  );
  const subflowDiff = diffSets(
    prevManifest.subflowRefs.map(formatSubflowKey),
    currManifest.subflowRefs.map(formatSubflowKey),
  );

  const portDiff = diffSets(
    Object.keys(prev.interface.exitPorts),
    Object.keys(curr.interface.exitPorts),
  );
  const modifiedPorts = portDiff.common.filter(
    (port) =>
      canonicalizeJson(prev.interface.exitPorts[port]) !==
      canonicalizeJson(curr.interface.exitPorts[port]),
  );

  const stateDiff = diffSets(
    Object.keys(prev.logic.states),
    Object.keys(curr.logic.states),
  );
  const modifiedStateLines: string[] = [];
  for (const stateId of stateDiff.common) {
    const prevState = prev.logic.states[stateId];
    const currState = curr.logic.states[stateId];
    if (
      prevState &&
      currState &&
      canonicalizeJson(prevState) !== canonicalizeJson(currState)
    ) {
      modifiedStateLines.push(
        ...describeStateModification(stateId, prevState, currState),
      );
    }
  }

  const lines: string[] = [
    `# Regression Diff: ${curr.id}`,
    "",
    "## Contract & Hash",
    `- Version: \`v${prev.version ?? 1}\` -> \`v${curr.version ?? 1}\``,
    `- Logic Hash: \`${prev.contract.logicHash}\` -> \`${curr.contract.logicHash}\` (${prev.contract.logicHash === curr.contract.logicHash ? "unchanged" : "changed"})`,
  ];

  if (prev.logic.initialState !== curr.logic.initialState) {
    lines.push(
      `- Initial State: \`${prev.logic.initialState}\` -> \`${curr.logic.initialState}\``,
    );
  }

  lines.push("", "## Fact Manifest Changes");
  const hasFactChanges =
    dbDiff.added.length > 0 ||
    dbDiff.removed.length > 0 ||
    reqDiff.added.length > 0 ||
    reqDiff.removed.length > 0 ||
    derivedDiff.added.length > 0 ||
    derivedDiff.removed.length > 0 ||
    subflowDiff.added.length > 0 ||
    subflowDiff.removed.length > 0;

  if (!hasFactChanges) {
    lines.push("- No manifest changes.");
  } else {
    if (dbDiff.added.length > 0)
      lines.push(`- Added DB facts: ${dbDiff.added.join(", ")}`);
    if (dbDiff.removed.length > 0)
      lines.push(`- Removed DB facts: ${dbDiff.removed.join(", ")}`);
    if (reqDiff.added.length > 0)
      lines.push(`- Added request facts: ${reqDiff.added.join(", ")}`);
    if (reqDiff.removed.length > 0)
      lines.push(`- Removed request facts: ${reqDiff.removed.join(", ")}`);
    if (derivedDiff.added.length > 0)
      lines.push(`- Added derived facts: ${derivedDiff.added.join(", ")}`);
    if (derivedDiff.removed.length > 0)
      lines.push(`- Removed derived facts: ${derivedDiff.removed.join(", ")}`);
    if (subflowDiff.added.length > 0)
      lines.push(`- Added subflows: ${subflowDiff.added.join(", ")}`);
    if (subflowDiff.removed.length > 0)
      lines.push(`- Removed subflows: ${subflowDiff.removed.join(", ")}`);
  }

  lines.push("", "## Exit Port Changes");
  if (
    portDiff.added.length === 0 &&
    portDiff.removed.length === 0 &&
    modifiedPorts.length === 0
  ) {
    lines.push("- No exit port changes.");
  } else {
    if (portDiff.added.length > 0)
      lines.push(`- Added exit ports: ${portDiff.added.join(", ")}`);
    if (portDiff.removed.length > 0)
      lines.push(`- Removed exit ports: ${portDiff.removed.join(", ")}`);
    if (modifiedPorts.length > 0)
      lines.push(`- Modified exit ports: ${modifiedPorts.join(", ")}`);
  }

  lines.push("", "## State Graph Changes");
  if (
    stateDiff.added.length === 0 &&
    stateDiff.removed.length === 0 &&
    modifiedStateLines.length === 0
  ) {
    lines.push("- No state graph changes.");
  } else {
    for (const id of stateDiff.added) {
      const kind = curr.logic.states[id]?.kind ?? "unknown";
      lines.push(`- Added state \`${id}\` (${kind})`);
    }
    for (const id of stateDiff.removed) {
      const kind = prev.logic.states[id]?.kind ?? "unknown";
      lines.push(`- Removed state \`${id}\` (${kind})`);
    }
    lines.push(...modifiedStateLines);
  }

  lines.push(
    "",
    "## Behavioral Vector Comparison",
    ...summarizeVectorDiffs(prev, curr, vectors, catalog),
  );

  return `${lines.join("\n")}\n`;
}

/**
 * Generate a complete QA Automation Pack containing OpenAPI 3.1, golden + bulk
 * test vectors, RFC 4180 CSV matrix, Bruno `.bru` files, Postman v2.1 collection,
 * Playwright data-driven spec, and optional structural/behavioral regression diff.
 */
export function generateQaAutomationPack(
  rawDoc: LogicDocument,
  options: QaExportOptions,
): QaAutomationPack {
  return buildQaAutomationPack(rawDoc, options, true);
}

/** Network exports omit stored fixtures and exclude sensitive fact definitions. */
export function generateShareableQaAutomationPack(
  document: LogicDocument,
  options: QaExportOptions,
): QaAutomationPack {
  const manifest = extractFactManifest(document, options.catalog);
  const hasSensitiveInputs = [
    ...manifest.dbFactIds,
    ...manifest.reqFactIds,
    ...manifest.derivedFactIds,
  ].some((id) => isSensitiveFact(options.catalog.facts[id]));
  const catalog = {
    ...options.catalog,
    facts: Object.fromEntries(
      Object.entries(options.catalog.facts).filter(
        ([, fact]) => !isSensitiveFact(fact),
      ),
    ),
  };
  return buildQaAutomationPack(
    createShareableLogicDocument(document, options.catalog),
    {
      catalog,
      baseUrl: options.baseUrl,
      endpointPath: options.endpointPath,
      dryRunTarget: options.dryRunTarget,
      generatorOptions: { bounded: true },
    },
    !hasSensitiveInputs,
  );
}

function buildQaAutomationPack(
  rawDoc: LogicDocument,
  options: QaExportOptions,
  includeGeneratedCases: boolean,
): QaAutomationPack {
  const doc = parseLogicDocument(rawDoc);
  const defaultTimezone =
    doc.timezone ?? options.catalog.defaultTimezone ?? "UTC";
  const seenCaseIds = new Set<string>();
  const vectors: QaVectorCase[] = [];

  for (const vec of doc.contract.conformanceVectors) {
    const caseId = makeUniqueCaseId(vec.id, seenCaseIds);
    vectors.push({
      caseId,
      source: "golden",
      description: vec.description ?? `Golden vector ${vec.id}`,
      dbSeedFacts: { ...vec.snapshot.db },
      requestPayload: {
        req: { ...vec.snapshot.req },
        clock: {
          nowIso: vec.clock.nowIso,
          timezone: vec.clock.timezone ?? defaultTimezone,
        },
        ...(vec.currentState !== undefined
          ? { currentState: vec.currentState }
          : {}),
        ...(vec.event !== undefined ? { event: vec.event } : {}),
      },
      expected: {
        status: vec.expected.status,
        finalState: vec.expected.finalState,
        exitPort: vec.expected.exitPort,
        outcome: { ...vec.expected.outcome },
        matchedRuleIds: vec.expected.matchedRuleIds
          ? [...vec.expected.matchedRuleIds]
          : [],
        logicHash: doc.contract.logicHash,
      },
    });
  }

  try {
    const cases = includeGeneratedCases
      ? runBulkSuite(doc, options.catalog, options.generatorOptions).cases
      : [];
    for (const { testCase, result } of cases) {
      if (result.status === "error") continue;
      const caseId = makeUniqueCaseId(testCase.id, seenCaseIds);
      vectors.push({
        caseId,
        source: testCase.source,
        description: testCase.description,
        dbSeedFacts: { ...testCase.snapshot.db },
        requestPayload: {
          req: { ...testCase.snapshot.req },
          clock: {
            nowIso: testCase.clock.nowIso,
            timezone: testCase.clock.timezone ?? defaultTimezone,
          },
        },
        expected: {
          status: result.status,
          finalState: result.finalState,
          exitPort: result.exitPort,
          outcome: { ...result.outcome },
          matchedRuleIds: extractMatchedRuleIds(result.trace.steps),
          logicHash: result.trace.logicHash,
        },
      });
    }
  } catch (err) {
    if (!isNotImplementedError(err)) {
      throw err;
    }
  }

  const openApiSpec = generateOpenApiSpec(doc, options);
  const vectorsCsv = generateVectorsCsv(vectors);
  const brunoFiles = generateBrunoFiles(doc, vectors, options);
  const postmanCollection = generatePostmanCollection(doc, vectors, options);
  const playwrightSpecTs = generatePlaywrightSpecTs(doc, vectors, options);
  const regressionDiffMarkdown = options.previousDocument
    ? buildRegressionDiffMarkdown(
        options.previousDocument,
        doc,
        vectors,
        options.catalog,
      )
    : null;

  return {
    flowId: doc.id,
    logicHash: doc.contract.logicHash,
    openApiSpec,
    vectors,
    vectorsCsv,
    brunoFiles,
    postmanCollection,
    playwrightSpecTs,
    regressionDiffMarkdown,
  };
}
