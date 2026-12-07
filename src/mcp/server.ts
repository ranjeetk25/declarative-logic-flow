import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type CallToolResult,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { ZodError, type ZodIssue, z } from "zod";
import { redactHttpEvaluation } from "../connector/management";
import { MemoryStorageAdapter } from "../connector/storage";
import {
  BulkGenerationLimitError,
  type BulkGenerationStrategy,
  type CoverageReport,
  type ParityCheckReport,
  encodeFlowHashUrl,
  runBulkSuite,
  verifyConformanceBundle,
} from "../contract";
import { analyzeLogicDocument } from "../core/analyzer";
import {
  canonicalizeJson,
  computeLogicHash,
  isForbiddenObjectKey,
} from "../core/canonical";
import {
  type FactCatalog,
  type FactDef,
  type FactNamespace,
  isSensitiveFact,
} from "../core/catalog";
import { evaluateFlow } from "../core/evaluator";
import { createLogicDocument, extractFactManifest } from "../core/manifest";
import { flowToMermaid } from "../core/mermaid";
import {
  type FlowSummary,
  type StorageAdapter,
  VersionConflictError,
  type VersionedStorageAdapter,
} from "../core/ports";
import {
  createShareableLogicDocument,
  redactFactSnapshot,
  redactStaticDiagnostics,
} from "../core/redact";
import {
  extractSubflowFromSelection,
  formatSubflowKey,
  pinSubflowReference,
} from "../core/subflow";
import {
  type ClockInput,
  type ConditionNode,
  type ConditionPredicate,
  type EvaluationResult,
  type LogicDocument,
  type LogicStateNode,
  MAX_SUBFLOW_DEPTH,
  type ScalarPrimitive,
  type StaticDiagnostic,
} from "../core/types";
import { getOpenAiStrictJsonSchema, parseLogicDocument } from "../schema";
import {
  LOGIC_FLOW_APP_RESOURCE_URI,
  buildLogicFlowAppHtml,
  isSafeStudioUrl,
} from "./appHtml";
import {
  type OperatorReferenceEntry,
  buildAgentPromptMarkdown,
  buildLlmsTxt,
  getOperatorReference,
  getSupportedOperatorsForValueType,
} from "./llms";
import type { LogicMcpAuthClaims, LogicMcpServerConfig } from "./types";

const UI_TOOL_META = {
  ui: {
    resourceUri: LOGIC_FLOW_APP_RESOURCE_URI,
  },
};

const MAX_SAMPLE_TRACES = 20;
const MAX_BULK_TEST_COUNT = 1_000;
const WRITE_PERMISSIONS = new Set([
  "logic_flow_write",
  "flows:write",
  "form_builder_management",
]);
const READ_PERMISSIONS = new Set(["logic_flow_read", "flows:read"]);

// ============================================================================
// Error & Authorization Helpers
// ============================================================================

/** Error thrown when an authenticated caller lacks required write permissions. */
export class LogicMcpPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LogicMcpPermissionError";
  }
}

/** Error thrown when a requested flow cannot be located in storage. */
export class LogicMcpNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LogicMcpNotFoundError";
  }
}

/** Error thrown when tool/REST arguments fail input validation. */
export class LogicMcpValidationError extends Error {
  readonly issues?: readonly ZodIssue[];

  constructor(message: string, issues?: readonly ZodIssue[]) {
    super(message);
    this.name = "LogicMcpValidationError";
    this.issues = issues;
  }
}

/**
 * Check whether `claims` grants mutating flow write access.
 * Unauthenticated/local mode (`claims === undefined`) is allowed by default.
 */
export function hasLogicMcpWritePermission(
  claims?: LogicMcpAuthClaims,
): boolean {
  if (!claims) return true;
  return claims.permissions.some((permission) =>
    WRITE_PERMISSIONS.has(permission),
  );
}

export function hasLogicMcpReadPermission(claims: LogicMcpAuthClaims): boolean {
  return (
    hasLogicMcpWritePermission(claims) ||
    claims.permissions.some((permission) => READ_PERMISSIONS.has(permission))
  );
}

/**
 * Throw `LogicMcpPermissionError` when `claims` is present without write capability.
 */
export function assertLogicMcpWritePermission(
  claims?: LogicMcpAuthClaims,
): void {
  if (!hasLogicMcpWritePermission(claims)) {
    throw new LogicMcpPermissionError(
      "Permission denied. The logic_flow_write capability is required.",
    );
  }
}

// ============================================================================
// OpenAI Strict Format Normalization
// ============================================================================

const StrictScalarSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

const StrictKvPairSchema = z.object({
  key: z.string().min(1),
  value: StrictScalarSchema,
});

const StrictPredicateSchema = z.object({
  op: z.enum([
    "any",
    "isSet",
    "isNotSet",
    "truthy",
    "falsy",
    "isValid",
    "eq",
    "neq",
    "in",
    "notIn",
    "gt",
    "gte",
    "lt",
    "lte",
    "between",
    "contains",
    "notContains",
    "startsWith",
    "endsWith",
    "regex",
    "containsAny",
    "containsAll",
    "isEmpty",
    "isNotEmpty",
    "relativeOffset",
    "onCalendarDate",
    "beforeDate",
    "afterDate",
  ]),
  fact: z.string().nullable().optional(),
  value: StrictScalarSchema.optional(),
  values: z.array(StrictScalarSchema).nullable().optional(),
  min: z.number().nullable().optional(),
  max: z.number().nullable().optional(),
  unit: z.enum(["hours", "days", "calendarDays"]).nullable().optional(),
  mode: z.enum(["window", "elapsed"]).nullable().optional(),
  date: z.string().nullable().optional(),
  timezone: z.string().nullable().optional(),
});

const StrictRowCellSchema = z.object({
  fact: z.string().min(1),
  predicate: StrictPredicateSchema,
});

const StrictRowSchema = z.object({
  id: z.string().min(1),
  label: z.string().nullable().optional(),
  cells: z.array(StrictRowCellSchema),
  target: z.string().nullable().optional(),
  output: z.array(StrictKvPairSchema).nullable().optional(),
});

const StrictRuleSchema = z.object({
  id: z.string().min(1),
  label: z.string().nullable().optional(),
  combinator: z.enum(["all", "anyGroup"]),
  conditions: z.array(StrictPredicateSchema),
  target: z.string().min(1),
});

const StrictOutcomeStageSchema = z.object({
  id: z.string().min(1),
  label: z.string().nullable().optional(),
});

const StrictOutcomeDefSchema = z.object({
  id: z.string().min(1),
  label: z.string().nullable().optional(),
  rank: z.number().nullable().optional(),
  tone: z
    .enum(["neutral", "info", "success", "warning", "destructive"])
    .nullable()
    .optional(),
  output: z.array(StrictKvPairSchema).nullable().optional(),
});

const StrictOutcomeInitialRuleSchema = z.object({
  id: z.string().min(1),
  label: z.string().nullable().optional(),
  combinator: z.enum(["all", "anyGroup"]),
  conditions: z.array(StrictPredicateSchema),
  outcomeId: z.string().min(1),
  output: z.array(StrictKvPairSchema).nullable().optional(),
});

const StrictOutcomeTransitionSchema = z.object({
  id: z.string().min(1),
  label: z.string().nullable().optional(),
  from: z.array(z.string()),
  to: z.string().min(1),
  stage: z.string().nullable().optional(),
  priority: z.number().nullable().optional(),
  combinator: z.enum(["all", "anyGroup"]),
  conditions: z.array(StrictPredicateSchema),
  output: z.array(StrictKvPairSchema).nullable().optional(),
});

const StrictStateSchema = z.object({
  id: z.string().min(1),
  kind: z.enum([
    "branch",
    "decisionTable",
    "terminal",
    "subflow",
    "outcomeChain",
  ]),
  label: z.string().nullable().optional(),
  hitPolicy: z
    .enum(["FIRST", "UNIQUE", "COLLECT", "PRIORITY"])
    .nullable()
    .optional(),
  collectMode: z
    .enum(["overwrite", "sum", "appendArray"])
    .nullable()
    .optional(),
  inputs: z.array(z.string()).nullable().optional(),
  rows: z.array(StrictRowSchema).nullable().optional(),
  rules: z.array(StrictRuleSchema).nullable().optional(),
  defaultTarget: z.string().nullable().optional(),
  exitPort: z.string().nullable().optional(),
  output: z.array(StrictKvPairSchema).nullable().optional(),
  flowRef: z
    .object({
      flowId: z.string().min(1),
      version: z.string().nullable().optional(),
      pinnedLogicHash: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  outputRoutes: z
    .array(z.object({ key: z.string(), value: z.string() }))
    .nullable()
    .optional(),
  inputMap: z
    .array(z.object({ key: z.string(), value: z.string() }))
    .nullable()
    .optional(),
  outcomeKey: z.string().nullable().optional(),
  defaultOutcomeId: z.string().nullable().optional(),
  evaluationMode: z.enum(["chained", "staged"]).nullable().optional(),
  next: z.string().nullable().optional(),
  stages: z.array(StrictOutcomeStageSchema).nullable().optional(),
  outcomes: z.array(StrictOutcomeDefSchema).nullable().optional(),
  initialRules: z.array(StrictOutcomeInitialRuleSchema).nullable().optional(),
  transitions: z.array(StrictOutcomeTransitionSchema).nullable().optional(),
});

const OpenAiStrictDocumentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  version: z.number().int().positive().nullable().optional(),
  factCatalogVersion: z.string().min(1).nullable().optional(),
  timezone: z.string().min(1),
  initialState: z.string().min(1),
  states: z.array(StrictStateSchema).min(1),
});

type StrictPredicateInput = z.infer<typeof StrictPredicateSchema>;
type StrictKvPairInput = z.infer<typeof StrictKvPairSchema>;

function assertSafeObjectKey(key: string, context: string): string {
  if (isForbiddenObjectKey(key)) {
    throw new LogicMcpValidationError(
      `Forbidden object key "${key}" in ${context}.`,
    );
  }
  return key;
}

function kvPairsToRecord(
  pairs: readonly StrictKvPairInput[] | null | undefined,
): Record<string, unknown> | undefined {
  if (!pairs || pairs.length === 0) return undefined;
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    assertSafeObjectKey(pair.key, "key-value output");
    out[pair.key] = pair.value;
  }
  return out;
}

function normalizeStrictPredicate(
  pred: StrictPredicateInput,
  fallbackFact?: string,
): ConditionPredicate {
  const resolvedFact =
    pred.fact ??
    (fallbackFact && fallbackFact !== "clock.now" ? fallbackFact : undefined);

  switch (pred.op) {
    case "any":
      return resolvedFact ? { op: "any", fact: resolvedFact } : { op: "any" };

    case "isSet":
    case "isNotSet":
    case "truthy":
    case "falsy":
    case "isValid":
    case "isEmpty":
    case "isNotEmpty":
      return { op: pred.op, fact: resolvedFact ?? "" };

    case "eq":
    case "neq":
      return {
        op: pred.op,
        fact: resolvedFact ?? "",
        value: pred.value ?? null,
      };

    case "in":
    case "notIn":
    case "containsAny":
    case "containsAll": {
      const arr: ScalarPrimitive[] = Array.isArray(pred.values)
        ? [...pred.values]
        : pred.value !== undefined && pred.value !== null
          ? [pred.value]
          : [];
      return {
        op: pred.op,
        fact: resolvedFact ?? "",
        value: arr,
      };
    }

    case "gt":
    case "gte":
    case "lt":
    case "lte":
      return {
        op: pred.op,
        fact: resolvedFact ?? "",
        value: pred.value as number,
      };

    case "between":
      return {
        op: "between",
        fact: resolvedFact ?? "",
        min: pred.min as number,
        max: pred.max as number,
      };

    case "contains":
    case "notContains":
    case "startsWith":
    case "endsWith":
    case "regex":
      return {
        op: pred.op,
        fact: resolvedFact ?? "",
        value: pred.value as string,
      };

    case "relativeOffset":
      return {
        op: "relativeOffset",
        fact: resolvedFact ?? "",
        min: pred.min ?? null,
        max: pred.max ?? null,
        unit: pred.unit ?? "days",
        ...(pred.mode ? { mode: pred.mode } : {}),
        ...(pred.timezone ? { timezone: pred.timezone } : {}),
      };

    case "onCalendarDate":
    case "beforeDate":
    case "afterDate":
      return {
        op: pred.op,
        ...(resolvedFact ? { fact: resolvedFact } : {}),
        date: pred.date ?? "",
        ...(pred.timezone ? { timezone: pred.timezone } : {}),
      };
  }
}

function normalizeStrictCondition(
  combinator: "all" | "anyGroup",
  conditions: readonly StrictPredicateInput[],
): ConditionNode {
  return {
    op: combinator,
    conditions: conditions.map((cond) => normalizeStrictPredicate(cond)),
  };
}

/**
 * Convert an OpenAI Strict Structured Output flow document (matching
 * `getOpenAiStrictJsonSchema()`) into a validated canonical `LogicDocument`.
 */
export function normalizeOpenAiStrictToDocument(
  rawStrict: unknown,
  options?: { catalog?: FactCatalog },
): LogicDocument {
  const strict = OpenAiStrictDocumentSchema.parse(rawStrict);
  const states: Record<string, LogicStateNode> = {};

  for (const state of strict.states) {
    assertSafeObjectKey(state.id, "strict state.id");
    if (state.outcomeKey) {
      assertSafeObjectKey(state.outcomeKey, "outcomeChain outcomeKey");
    }
    for (const outcome of state.outcomes ?? []) {
      assertSafeObjectKey(outcome.id, "outcomeChain outcome.id");
    }
    for (const stage of state.stages ?? []) {
      assertSafeObjectKey(stage.id, "outcomeChain stage.id");
    }
    const labelProp = state.label ? { label: state.label } : {};

    switch (state.kind) {
      case "branch": {
        const rules = (state.rules ?? []).map((rule) => ({
          id: rule.id,
          ...(rule.label ? { label: rule.label } : {}),
          when: normalizeStrictCondition(rule.combinator, rule.conditions),
          target: rule.target,
        }));
        states[state.id] = {
          kind: "branch",
          ...labelProp,
          rules,
          defaultTarget: state.defaultTarget ?? "",
          defaultOutput: kvPairsToRecord(state.output),
        };
        break;
      }

      case "decisionTable": {
        const rows = (state.rows ?? []).map((row) => {
          const cells: Record<string, ConditionPredicate> = {};
          for (const cell of row.cells) {
            assertSafeObjectKey(cell.fact, "decisionTable cell.fact");
            cells[cell.fact] = normalizeStrictPredicate(
              cell.predicate,
              cell.fact,
            );
          }
          return {
            id: row.id,
            ...(row.label ? { label: row.label } : {}),
            cells,
            ...(row.target ? { target: row.target } : {}),
            output: kvPairsToRecord(row.output),
          };
        });
        const inputs =
          state.inputs ??
          Array.from(new Set(rows.flatMap((row) => Object.keys(row.cells))));
        states[state.id] = {
          kind: "decisionTable",
          ...labelProp,
          hitPolicy: state.hitPolicy ?? "FIRST",
          ...(state.collectMode ? { collectMode: state.collectMode } : {}),
          inputs,
          rows,
          ...(state.defaultTarget
            ? { defaultTarget: state.defaultTarget }
            : {}),
          defaultOutput: kvPairsToRecord(state.output),
        };
        break;
      }

      case "terminal": {
        states[state.id] = {
          kind: "terminal",
          ...labelProp,
          exitPort: state.exitPort ?? "",
          output: kvPairsToRecord(state.output),
        };
        break;
      }

      case "subflow": {
        if (state.flowRef) {
          assertSafeObjectKey(state.flowRef.flowId, "subflow flowRef.flowId");
        }
        const outputRoutes: Record<string, string> = {};
        for (const entry of state.outputRoutes ?? []) {
          assertSafeObjectKey(entry.key, "subflow outputRoutes");
          outputRoutes[entry.key] = entry.value;
        }
        const inputMap: Record<string, string> = {};
        for (const entry of state.inputMap ?? []) {
          assertSafeObjectKey(entry.key, "subflow inputMap");
          inputMap[entry.key] = entry.value;
        }
        states[state.id] = {
          kind: "subflow",
          ...labelProp,
          flowRef: {
            flowId: state.flowRef?.flowId ?? state.id,
            ...(state.flowRef?.version
              ? { version: state.flowRef.version }
              : {}),
            ...(state.flowRef?.pinnedLogicHash
              ? { pinnedLogicHash: state.flowRef.pinnedLogicHash }
              : {}),
          },
          ...(Object.keys(inputMap).length > 0 ? { inputMap } : {}),
          outputRoutes,
          ...(state.defaultTarget
            ? { defaultTarget: state.defaultTarget }
            : {}),
        };
        break;
      }

      case "outcomeChain": {
        const outcomeKey = assertSafeObjectKey(
          state.outcomeKey ?? "outcome",
          "outcomeChain outcomeKey",
        );
        const outcomes = (state.outcomes ?? []).map((outcome) => {
          const output = kvPairsToRecord(outcome.output);
          return {
            id: outcome.id,
            ...(outcome.label ? { label: outcome.label } : {}),
            ...(outcome.rank !== undefined && outcome.rank !== null
              ? { rank: outcome.rank }
              : {}),
            ...(outcome.tone ? { tone: outcome.tone } : {}),
            ...(output ? { output } : {}),
          };
        });
        const initialRules = (state.initialRules ?? []).map((rule) => {
          assertSafeObjectKey(rule.outcomeId, "outcomeChain rule.outcomeId");
          const output = kvPairsToRecord(rule.output);
          return {
            id: rule.id,
            ...(rule.label ? { label: rule.label } : {}),
            when: normalizeStrictCondition(rule.combinator, rule.conditions),
            outcomeId: rule.outcomeId,
            ...(output ? { output } : {}),
          };
        });
        const stages = state.stages
          ? state.stages.map((stage) => ({
              id: stage.id,
              ...(stage.label ? { label: stage.label } : {}),
            }))
          : undefined;
        const transitions = (state.transitions ?? []).map((tr) => {
          assertSafeObjectKey(tr.to, "outcomeChain transition.to");
          if (tr.stage) {
            assertSafeObjectKey(tr.stage, "outcomeChain transition.stage");
          }
          for (const fromId of tr.from) {
            assertSafeObjectKey(fromId, "outcomeChain transition.from");
          }
          const from: string | readonly string[] = tr.from.includes("*")
            ? "*"
            : tr.from.length === 1
              ? (tr.from[0] ?? "")
              : tr.from;
          const output = kvPairsToRecord(tr.output);
          return {
            id: tr.id,
            ...(tr.label ? { label: tr.label } : {}),
            from,
            to: tr.to,
            ...(tr.stage ? { stage: tr.stage } : {}),
            ...(tr.priority !== undefined && tr.priority !== null
              ? { priority: tr.priority }
              : {}),
            when: normalizeStrictCondition(tr.combinator, tr.conditions),
            ...(output ? { output } : {}),
          };
        });
        const defaultOutcomeId = assertSafeObjectKey(
          state.defaultOutcomeId ?? outcomes[0]?.id ?? "",
          "outcomeChain defaultOutcomeId",
        );
        states[state.id] = {
          kind: "outcomeChain",
          ...labelProp,
          outcomeKey,
          outcomes,
          initialRules,
          defaultOutcomeId,
          evaluationMode: state.evaluationMode ?? "chained",
          ...(stages ? { stages } : {}),
          transitions,
          next: state.next ?? "",
        };
        break;
      }
    }
  }

  const manifest = extractFactManifest(
    {
      initialState: strict.initialState,
      variables: { db: [], req: [] },
      states,
    },
    options?.catalog,
  );

  const candidate = createLogicDocument({
    id: strict.id,
    name: strict.name,
    description: strict.description ?? undefined,
    version: strict.version ?? 1,
    factCatalogVersion:
      strict.factCatalogVersion ?? options?.catalog?.version ?? "1.0.0",
    timezone: strict.timezone,
    logic: {
      initialState: strict.initialState,
      variables: {
        db: manifest.dbFactIds,
        req: manifest.reqFactIds,
        ...(manifest.derivedFactIds.length > 0
          ? { derived: manifest.derivedFactIds }
          : {}),
      },
      states,
    },
  });

  return parseLogicDocument(candidate);
}

// ============================================================================
// Sanitized Fact Catalog Projection
// ============================================================================

export interface SafeFactCatalogEntry {
  id: string;
  namespace: FactNamespace;
  label: string;
  description?: string;
  group?: string;
  valueType: FactDef["valueType"];
  nullable: boolean;
  deprecated: boolean;
  enumOptions: Array<{ value: string; label: string; deprecated?: boolean }>;
  storedTimezone: string;
  supportedOperators: string[];
}

export interface ListFactCatalogResult {
  catalogVersion: string;
  defaultTimezone: string;
  count: number;
  facts: SafeFactCatalogEntry[];
}

function projectSafeFact(
  fact: FactDef,
  defaultTimezone: string,
): SafeFactCatalogEntry {
  return {
    id: fact.id,
    namespace: fact.namespace,
    label: fact.label,
    ...(fact.description !== undefined
      ? { description: fact.description }
      : {}),
    ...(fact.group !== undefined ? { group: fact.group } : {}),
    valueType: fact.valueType,
    nullable: fact.nullable === true,
    deprecated: fact.deprecated === true,
    enumOptions: fact.allowedValues
      ? fact.allowedValues.map((opt) => ({
          value: opt.value,
          label: opt.label,
          ...(opt.deprecated ? { deprecated: true } : {}),
        }))
      : [],
    storedTimezone: fact.storedTimezone ?? defaultTimezone,
    supportedOperators: getSupportedOperatorsForValueType(fact.valueType),
  };
}

function matchesTagFilter(fact: FactDef, rawTag: string): boolean {
  const tag = rawTag.trim().toLowerCase();
  if (!tag) return true;
  if (fact.group?.toLowerCase() === tag) return true;
  if (fact.namespace.toLowerCase() === tag) return true;
  return fact.id.toLowerCase().includes(tag);
}

function matchesSearchFilter(fact: FactDef, rawSearch: string): boolean {
  const query = rawSearch.trim().toLowerCase();
  if (!query) return true;
  const fields = [
    fact.id,
    fact.label,
    fact.description ?? "",
    fact.group ?? "",
    ...(fact.allowedValues?.flatMap((opt) => [opt.value, opt.label]) ?? []),
  ];
  return fields.some((field) => field.toLowerCase().includes(query));
}

// ============================================================================
// Shared Core Execution Operations (MCP Tools + REST JSON Actions)
// ============================================================================

export interface ValidateFlowResult {
  valid: boolean;
  logicHash?: string;
  diagnostics: StaticDiagnostic[];
  mermaid?: string;
  shareUrl?: string;
  previewUrl?: string;
  document?: LogicDocument;
  error?: string;
  issues?: ZodIssue[];
}

export interface GetFlowResult {
  flowId: string;
  version: number;
  logicHash: string;
  document: LogicDocument;
  diagnostics: StaticDiagnostic[];
  mermaid: string;
  shareUrl: string;
  previewUrl: string;
  draftHash?: string;
  baseVersion?: number | null;
}

export interface SaveFlowResult {
  flowId: string;
  name: string;
  version: number;
  logicHash: string;
  shareUrl: string;
  previewUrl: string;
  summary: FlowSummary;
  diagnostics: StaticDiagnostic[];
  mermaid: string;
  document: LogicDocument;
  draftHash?: string;
  baseVersion?: number | null;
}

export interface DryRunFlowResult extends EvaluationResult {
  flowId: string;
  logicHash: string;
  mermaid: string;
  diagnostics: StaticDiagnostic[];
  shareUrl: string;
  previewUrl: string;
  document: LogicDocument;
}

export interface BulkSampleTraceSummary {
  id: string;
  source: string;
  description: string;
  snapshot: { db: Record<string, unknown>; req: Record<string, unknown> };
  clock: ClockInput;
  status: EvaluationResult["status"];
  finalState: string;
  exitPort: string | null;
  outcome: Record<string, unknown>;
  visitedStates: readonly string[];
}

export interface BulkTestsToolResult {
  flowId: string;
  logicHash: string;
  totalCases: number;
  coverage: CoverageReport;
  conformance: ParityCheckReport;
  sampleTraces: BulkSampleTraceSummary[];
}

export interface ExtractSubflowResult {
  persisted: boolean;
  parent: LogicDocument;
  child: LogicDocument;
  document: LogicDocument;
  mermaid: string;
  childMermaid: string;
  diagnostics: StaticDiagnostic[];
  childDiagnostics: StaticDiagnostic[];
  shareUrl: string;
  previewUrl: string;
  childShareUrl: string;
}

export interface GuideResult {
  format: "prompt" | "llms" | "openai_strict_schema";
  catalogVersion: string;
  defaultTimezone: string;
  markdown: string;
  operators: OperatorReferenceEntry[];
  openAiStrictJsonSchema?: Record<string, unknown>;
}

export interface LogicMcpOperations {
  listFactCatalog(input?: {
    namespace?: FactNamespace;
    tag?: string;
    search?: string;
  }): ListFactCatalogResult;
  getFlowSchemaGuide(input?: {
    format?: "prompt" | "llms" | "openai_strict_schema";
  }): GuideResult;
  listFlows(): Promise<{ flows: FlowSummary[]; count: number }>;
  getFlow(
    input: { flowId: string; version?: string; studioBaseUrl?: string },
    authClaims?: LogicMcpAuthClaims,
  ): Promise<GetFlowResult>;
  validateAndAnalyzeFlow(input: {
    document?: unknown;
    strictDocument?: unknown;
    subflows?: Record<string, unknown>;
    studioBaseUrl?: string;
  }): Promise<ValidateFlowResult>;
  saveFlow(
    input: {
      document?: unknown;
      strictDocument?: unknown;
      expectedVersion?: number;
      expectedDraftHash?: string | null;
      bumpVersion?: boolean;
      studioBaseUrl?: string;
    },
    authClaims?: LogicMcpAuthClaims,
  ): Promise<SaveFlowResult>;
  dryRunFlow(input: {
    flowId?: string;
    version?: string;
    document?: unknown;
    strictDocument?: unknown;
    snapshot?: {
      db?: Record<string, unknown>;
      req?: Record<string, unknown>;
      derived?: Record<string, unknown>;
    };
    db?: Record<string, unknown>;
    req?: Record<string, unknown>;
    clock?: ClockInput;
    currentState?: string;
    event?: string;
    allowStubs?: boolean;
    subflows?: Record<string, unknown>;
    studioBaseUrl?: string;
  }): Promise<DryRunFlowResult>;
  generateAndRunBulkTests(input: {
    flowId?: string;
    version?: string;
    document?: unknown;
    strictDocument?: unknown;
    strategy?: BulkGenerationStrategy;
    cartesianLimit?: number;
    fuzzSeed?: number;
    fuzzCount?: number;
    anchorClock?: ClockInput;
  }): Promise<BulkTestsToolResult>;
  extractSubflow(
    input: {
      flowId?: string;
      version?: string;
      document?: unknown;
      strictDocument?: unknown;
      stateIds: readonly string[];
      subflowId: string;
      subflowName: string;
      entryStateId: string;
      persist?: boolean;
      studioBaseUrl?: string;
    },
    authClaims?: LogicMcpAuthClaims,
  ): Promise<ExtractSubflowResult>;
}

function recomputeDocumentHash(doc: LogicDocument): LogicDocument {
  const logicHash = computeLogicHash(doc.logic);
  return {
    ...doc,
    contract: {
      ...doc.contract,
      logicHash,
    },
  };
}

function parseInputDocument(
  input: { document?: unknown; strictDocument?: unknown },
  catalog: FactCatalog,
): LogicDocument {
  if (input.strictDocument !== undefined) {
    return normalizeOpenAiStrictToDocument(input.strictDocument, { catalog });
  }
  if (input.document !== undefined) {
    return parseLogicDocument(input.document);
  }
  throw new LogicMcpValidationError(
    'Provide either "document" or "strictDocument".',
  );
}

async function resolveDocumentInput(
  input: {
    flowId?: string;
    version?: string;
    document?: unknown;
    strictDocument?: unknown;
  },
  catalog: FactCatalog,
  storage: StorageAdapter,
): Promise<LogicDocument> {
  if (input.strictDocument !== undefined || input.document !== undefined) {
    try {
      const parsed = parseInputDocument(input, catalog);
      return input.strictDocument !== undefined
        ? parsed
        : recomputeDocumentHash(parsed);
    } catch (err) {
      if (err instanceof ZodError) {
        throw new LogicMcpValidationError(
          `Document validation failed: ${err.issues.map((i) => i.message).join("; ")}`,
          err.issues,
        );
      }
      throw err;
    }
  }

  if (input.flowId) {
    const stored = await storage.getFlow(
      input.flowId,
      input.version ? { version: input.version } : undefined,
    );
    if (!stored) {
      throw new LogicMcpNotFoundError(
        `Flow "${input.flowId}"${input.version ? ` (version ${input.version})` : ""} not found.`,
      );
    }
    return stored;
  }

  throw new LogicMcpValidationError(
    'Provide either "flowId", "document", or "strictDocument".',
  );
}

async function resolveSubflowsMap(params: {
  rootDoc: LogicDocument;
  explicitSubflows?: Record<string, unknown>;
  config: LogicMcpServerConfig;
  storage: StorageAdapter;
}): Promise<Record<string, LogicDocument>> {
  const resolved: Record<string, LogicDocument> = {};

  if (params.explicitSubflows) {
    for (const [key, rawDoc] of Object.entries(params.explicitSubflows)) {
      assertSafeObjectKey(key, "subflows entry");
      const parsed = recomputeDocumentHash(parseLogicDocument(rawDoc));
      assertSafeObjectKey(parsed.id, "subflow document id");
      const versionedKey = formatSubflowKey({
        flowId: parsed.id,
        version: String(parsed.version ?? 1),
      });
      assertSafeObjectKey(versionedKey, "subflow versioned key");
      resolved[key] = parsed;
      if (!Object.hasOwn(resolved, parsed.id)) {
        resolved[parsed.id] = parsed;
      }
      if (!Object.hasOwn(resolved, versionedKey)) {
        resolved[versionedKey] = parsed;
      }
    }
  }

  const visitedKeys = new Set<string>([
    params.rootDoc.id,
    formatSubflowKey({
      flowId: params.rootDoc.id,
      version: String(params.rootDoc.version ?? 1),
    }),
  ]);

  const queue: Array<{ doc: LogicDocument; depth: number }> = [
    { doc: params.rootDoc, depth: 0 },
  ];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || current.depth >= MAX_SUBFLOW_DEPTH) continue;

    const manifest = extractFactManifest(current.doc, params.config.catalog);
    for (const ref of manifest.subflowRefs) {
      assertSafeObjectKey(ref.flowId, "subflow ref flowId");
      const refKey = formatSubflowKey(ref);
      assertSafeObjectKey(refKey, "subflow ref key");
      let child =
        (Object.hasOwn(resolved, refKey) ? resolved[refKey] : undefined) ??
        (ref.version === undefined && Object.hasOwn(resolved, ref.flowId)
          ? resolved[ref.flowId]
          : undefined);

      if (!child) {
        let candidate: LogicDocument | null = null;
        if (params.config.subflowResolver) {
          candidate = await params.config.subflowResolver.resolveSubflow(ref);
        }
        if (!candidate) {
          candidate = await params.storage.getFlow(
            ref.flowId,
            ref.version ? { version: ref.version } : undefined,
          );
        }
        if (candidate) {
          child = parseLogicDocument(candidate);
          assertSafeObjectKey(child.id, "resolved subflow id");
          resolved[refKey] = child;
          if (ref.version === undefined) {
            resolved[ref.flowId] = child;
          }
        }
      }

      if (child && !visitedKeys.has(refKey)) {
        visitedKeys.add(refKey);
        queue.push({ doc: child, depth: current.depth + 1 });
      }
    }
  }

  return resolved;
}

function buildShareUrl(
  doc: LogicDocument,
  studioBaseUrl: string | undefined,
  config: LogicMcpServerConfig,
): string {
  const rawBase = (studioBaseUrl ?? config.studioBaseUrl ?? "").trim();
  const safeBase = rawBase === "" || isSafeStudioUrl(rawBase) ? rawBase : "";
  return encodeFlowHashUrl(safeBase, doc);
}

function requireDraftStorage(storage: StorageAdapter): VersionedStorageAdapter {
  const versioned = storage as Partial<VersionedStorageAdapter> &
    StorageAdapter;
  if (
    typeof versioned.saveDraft !== "function" ||
    typeof versioned.getRelease !== "function"
  ) {
    throw new LogicMcpValidationError(
      "Authoring requires versioned draft storage.",
    );
  }
  return versioned as VersionedStorageAdapter;
}

export function networkDiscoveryConfig(
  config: LogicMcpServerConfig,
): LogicMcpServerConfig {
  if (!config.redactNetworkResponses) return config;
  const facts = Object.fromEntries(
    Object.entries(config.catalog.facts).map(([id, fact]) => [
      id,
      isSensitiveFact(fact) ? { ...fact, allowedValues: undefined } : fact,
    ]),
  );
  return { ...config, catalog: { ...config.catalog, facts } };
}

function responseDocument(
  doc: LogicDocument,
  config: LogicMcpServerConfig,
): LogicDocument {
  if (!config.redactNetworkResponses) return doc;
  try {
    return createShareableLogicDocument(doc, config.catalog);
  } catch {
    throw new LogicMcpPermissionError(
      "This flow contains sensitive comparisons and cannot be shared.",
    );
  }
}

/**
 * Create the shared operational engine used by both MCP tool handlers
 * and HTTP JSON Action endpoints.
 */
export function createLogicMcpOperations(
  config: LogicMcpServerConfig,
  storage: StorageAdapter,
): LogicMcpOperations {
  const discoveryConfig = networkDiscoveryConfig(config);
  const responseDiagnostics = (diagnostics: StaticDiagnostic[]) =>
    config.redactNetworkResponses
      ? redactStaticDiagnostics(diagnostics, config.catalog)
      : diagnostics;
  return {
    listFactCatalog(input) {
      const allFacts = Object.values(discoveryConfig.catalog.facts).sort(
        (a, b) => a.id.localeCompare(b.id),
      );

      const filtered = allFacts.filter((fact) => {
        if (input?.namespace && fact.namespace !== input.namespace) {
          return false;
        }
        if (input?.tag && !matchesTagFilter(fact, input.tag)) {
          return false;
        }
        if (input?.search && !matchesSearchFilter(fact, input.search)) {
          return false;
        }
        return true;
      });

      return {
        catalogVersion: config.catalog.version,
        defaultTimezone: config.catalog.defaultTimezone,
        count: filtered.length,
        facts: filtered.map((fact) =>
          projectSafeFact(fact, config.catalog.defaultTimezone),
        ),
      };
    },

    getFlowSchemaGuide(input) {
      const format = input?.format ?? "prompt";
      const markdown =
        format === "llms"
          ? buildLlmsTxt(discoveryConfig)
          : buildAgentPromptMarkdown(discoveryConfig);
      return {
        format,
        catalogVersion: config.catalog.version,
        defaultTimezone: config.catalog.defaultTimezone,
        markdown,
        operators: getOperatorReference(),
        ...(format === "openai_strict_schema"
          ? { openAiStrictJsonSchema: getOpenAiStrictJsonSchema() }
          : {}),
      };
    },

    async listFlows() {
      const flows = await storage.listFlows();
      return { flows, count: flows.length };
    },

    async getFlow(input, authClaims) {
      if (input.version === "draft") assertLogicMcpWritePermission(authClaims);
      const draft =
        input.version === "draft"
          ? (await requireDraftStorage(storage).getRelease(input.flowId))?.draft
          : undefined;
      const doc =
        input.version === "draft"
          ? draft?.document
          : await storage.getFlow(
              input.flowId,
              input.version ? { version: input.version } : undefined,
            );
      if (!doc) {
        throw new LogicMcpNotFoundError(
          `Flow "${input.flowId}"${input.version ? ` (version ${input.version})` : ""} not found.`,
        );
      }

      const subflows = await resolveSubflowsMap({
        rootDoc: doc,
        config,
        storage,
      });
      const diagnostics = analyzeLogicDocument(doc, config.catalog, subflows);
      const mermaid = flowToMermaid(doc);
      const shareable = responseDocument(doc, config);
      const shareUrl = buildShareUrl(shareable, input.studioBaseUrl, config);

      return {
        flowId: doc.id,
        version: draft ? (draft.baseVersion ?? 0) : (doc.version ?? 1),
        logicHash: doc.contract.logicHash,
        document: shareable,
        diagnostics: responseDiagnostics(diagnostics),
        mermaid,
        shareUrl,
        previewUrl: shareUrl,
        ...(draft && {
          draftHash: draft.draftHash,
          baseVersion: draft.baseVersion,
        }),
      };
    },

    async validateAndAnalyzeFlow(input) {
      if (input.document === undefined && input.strictDocument === undefined) {
        return {
          valid: false,
          diagnostics: [],
          error: 'Provide either "document" or "strictDocument".',
        };
      }

      let normalizedDoc: LogicDocument;
      let subflows: Record<string, LogicDocument>;
      try {
        const parsed = parseInputDocument(input, config.catalog);
        normalizedDoc = recomputeDocumentHash(parsed);
        subflows = await resolveSubflowsMap({
          rootDoc: normalizedDoc,
          explicitSubflows: input.subflows,
          config,
          storage,
        });
      } catch (err) {
        if (err instanceof ZodError) {
          return {
            valid: false,
            diagnostics: [],
            error: `Schema validation failed: ${err.issues.map((i) => i.message).join("; ")}`,
            issues: err.issues,
          };
        }
        if (err instanceof LogicMcpValidationError && err.issues) {
          return {
            valid: false,
            diagnostics: [],
            error: err.message,
            issues: [...err.issues],
          };
        }
        return {
          valid: false,
          diagnostics: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }

      const diagnostics = analyzeLogicDocument(
        normalizedDoc,
        config.catalog,
        subflows,
      );
      const mermaid = flowToMermaid(normalizedDoc);
      const shareable = responseDocument(normalizedDoc, config);
      const shareUrl = buildShareUrl(shareable, input.studioBaseUrl, config);
      const hasErrors = diagnostics.some((d) => d.severity === "error");

      return {
        valid: !hasErrors,
        logicHash: normalizedDoc.contract.logicHash,
        diagnostics: responseDiagnostics(diagnostics),
        mermaid,
        shareUrl,
        previewUrl: shareUrl,
        document: shareable,
      };
    },

    async saveFlow(input, authClaims) {
      assertLogicMcpWritePermission(authClaims);

      let parsedDoc: LogicDocument;
      try {
        parsedDoc = recomputeDocumentHash(
          parseInputDocument(input, config.catalog),
        );
      } catch (err) {
        if (err instanceof ZodError) {
          throw new LogicMcpValidationError(
            `Cannot save invalid flow document: ${err.issues.map((i) => i.message).join("; ")}`,
            err.issues,
          );
        }
        throw err;
      }

      const shareable = responseDocument(parsedDoc, config);
      const draft = config.draftOnly
        ? await requireDraftStorage(storage).saveDraft(
            parsedDoc.id,
            parsedDoc,
            {
              actor: authClaims?.subject ?? "mcp",
              reason: "MCP draft save",
              expectedActiveVersion:
                input.expectedVersion === 0 ? null : input.expectedVersion,
              expectedDraftHash: input.expectedDraftHash,
            },
          )
        : undefined;
      const saved = draft
        ? { version: draft.baseVersion ?? 0, logicHash: draft.logicHash }
        : await storage.saveFlow(parsedDoc, {
            expectedVersion: input.expectedVersion,
            author: authClaims?.subject,
          });

      const savedDoc: LogicDocument = {
        ...shareable,
        ...(!draft && { version: saved.version }),
        contract: {
          ...parsedDoc.contract,
          logicHash: saved.logicHash,
        },
      };

      const subflows = await resolveSubflowsMap({
        rootDoc: savedDoc,
        config,
        storage,
      });
      const diagnostics = analyzeLogicDocument(
        savedDoc,
        config.catalog,
        subflows,
      );
      const mermaid = flowToMermaid(savedDoc);
      const shareUrl = buildShareUrl(savedDoc, input.studioBaseUrl, config);

      return {
        flowId: savedDoc.id,
        name: savedDoc.name,
        version: saved.version,
        logicHash: saved.logicHash,
        shareUrl,
        previewUrl: shareUrl,
        summary: {
          id: savedDoc.id,
          name: savedDoc.name,
          version: saved.version,
          logicHash: saved.logicHash,
        },
        diagnostics: responseDiagnostics(diagnostics),
        mermaid,
        document: savedDoc,
        ...(draft && {
          draftHash: draft.draftHash,
          baseVersion: draft.baseVersion,
        }),
      };
    },

    async dryRunFlow(input) {
      const doc = await resolveDocumentInput(input, config.catalog, storage);
      const shareable = responseDocument(doc, config);
      const subflows = await resolveSubflowsMap({
        rootDoc: doc,
        explicitSubflows: input.subflows,
        config,
        storage,
      });

      const snapshot = {
        db: input.snapshot?.db ?? input.db ?? {},
        req: input.snapshot?.req ?? input.req ?? {},
      };

      const defaultTz = doc.timezone ?? config.catalog.defaultTimezone ?? "UTC";
      const clock: ClockInput = {
        nowIso: input.clock?.nowIso ?? new Date().toISOString(),
        timezone: input.clock?.timezone ?? defaultTz,
      };

      const evaluation = evaluateFlow(
        doc,
        {
          snapshot,
          clock,
          currentState: input.currentState,
          event: input.event,
          subflows,
          allowStubs: input.allowStubs ?? false,
        },
        config.catalog,
      );

      const diagnostics = analyzeLogicDocument(doc, config.catalog, subflows);
      const mermaid = flowToMermaid(doc);
      const shareUrl = buildShareUrl(shareable, input.studioBaseUrl, config);

      return {
        ...(config.redactNetworkResponses
          ? redactHttpEvaluation(evaluation, config.catalog)
          : evaluation),
        flowId: doc.id,
        logicHash: doc.contract.logicHash,
        mermaid,
        diagnostics: responseDiagnostics(diagnostics),
        shareUrl,
        previewUrl: shareUrl,
        document: shareable,
      };
    },

    async generateAndRunBulkTests(input) {
      for (const count of [input.cartesianLimit, input.fuzzCount]) {
        if (
          count !== undefined &&
          (!Number.isSafeInteger(count) ||
            count < 1 ||
            count > MAX_BULK_TEST_COUNT)
        ) {
          throw new LogicMcpValidationError(
            `Bulk test counts must be between 1 and ${MAX_BULK_TEST_COUNT}.`,
          );
        }
      }
      const doc = await resolveDocumentInput(input, config.catalog, storage);
      responseDocument(doc, config);
      let bulkResult: ReturnType<typeof runBulkSuite>;
      try {
        bulkResult = runBulkSuite(doc, config.catalog, {
          strategy: input.strategy,
          cartesianLimit: input.cartesianLimit,
          fuzzSeed: input.fuzzSeed,
          fuzzCount: input.fuzzCount,
          anchorClock: input.anchorClock,
          bounded: config.redactNetworkResponses,
        });
      } catch (error) {
        if (error instanceof BulkGenerationLimitError) {
          throw new LogicMcpValidationError(error.message);
        }
        throw error;
      }

      const conformance = verifyConformanceBundle(doc, config.catalog);
      const sampleTraces: BulkSampleTraceSummary[] = bulkResult.cases
        .slice(0, MAX_SAMPLE_TRACES)
        .map(({ testCase, result }) => ({
          id: testCase.id,
          source: testCase.source,
          description: config.redactNetworkResponses
            ? testCase.source
            : testCase.description,
          snapshot: config.redactNetworkResponses
            ? redactFactSnapshot(testCase.snapshot, config.catalog)
            : testCase.snapshot,
          clock: testCase.clock,
          status: result.status,
          finalState: result.finalState,
          exitPort: result.exitPort,
          outcome: result.outcome,
          visitedStates: result.trace.visitedStates,
        }));

      return {
        flowId: doc.id,
        logicHash: doc.contract.logicHash,
        totalCases: bulkResult.cases.length,
        coverage: bulkResult.coverage,
        conformance: config.redactNetworkResponses
          ? {
              ...conformance,
              mismatches: conformance.mismatches.map((_, index) => ({
                vectorId: `check-${index + 1}`,
                tierA: "expected",
                tierB: "evaluator",
                diffs: ["Conformance check failed."],
              })),
            }
          : conformance,
        sampleTraces,
      };
    },

    async extractSubflow(input, authClaims) {
      if (input.persist) {
        assertLogicMcpWritePermission(authClaims);
      }
      assertSafeObjectKey(input.subflowId, "subflowId");

      const parentDoc = await resolveDocumentInput(
        input,
        config.catalog,
        storage,
      );
      if (input.subflowId === parentDoc.id) {
        throw new LogicMcpValidationError(
          "The child flow ID must differ from the parent flow ID.",
        );
      }

      const { updatedParent, extractedChild } = extractSubflowFromSelection({
        parent: parentDoc,
        stateIds: input.stateIds,
        subflowId: input.subflowId,
        subflowName: input.subflowName,
        entryStateId: input.entryStateId,
      });

      let finalChild = parseLogicDocument(extractedChild);
      let finalParent = parseLogicDocument(updatedParent);
      const shareableChild = responseDocument(finalChild, config);
      const shareableParent = responseDocument(finalParent, config);

      if (input.persist && config.draftOnly) {
        const versioned = requireDraftStorage(storage);
        const actor = authClaims?.subject ?? "mcp";
        const parentRelease = await versioned.getRelease(finalParent.id);
        const childRelease = await versioned.getRelease(finalChild.id);
        const existingChildDraft = childRelease?.draft;
        if (!childRelease) {
          await versioned.saveDraft(finalChild.id, finalChild, {
            actor,
            reason: "MCP subflow extraction",
            expectedActiveVersion: null,
            expectedDraftHash: null,
          });
        } else if (
          childRelease.activeVersion !== null ||
          existingChildDraft?.updatedBy !== actor ||
          canonicalizeJson(existingChildDraft.document) !==
            canonicalizeJson(finalChild)
        ) {
          throw new VersionConflictError(
            "Subflow extraction requires a new child flow ID.",
          );
        }
        await versioned.saveDraft(finalParent.id, finalParent, {
          actor,
          reason: "MCP subflow extraction",
          expectedActiveVersion: parentRelease?.activeVersion ?? null,
          expectedDraftHash: parentRelease?.draft?.draftHash ?? null,
        });
      } else if (input.persist) {
        const savedChild = await storage.saveFlow(finalChild, {
          author: authClaims?.subject,
        });
        finalChild = {
          ...finalChild,
          version: savedChild.version,
          contract: {
            ...finalChild.contract,
            logicHash: savedChild.logicHash,
          },
        };

        for (const [stateId, state] of Object.entries(
          finalParent.logic.states,
        )) {
          if (
            state.kind === "subflow" &&
            state.flowRef.flowId === finalChild.id
          ) {
            finalParent = pinSubflowReference(finalParent, stateId, finalChild);
          }
        }

        const savedParent = await storage.saveFlow(finalParent, {
          author: authClaims?.subject,
        });
        finalParent = {
          ...finalParent,
          version: savedParent.version,
          contract: {
            ...finalParent.contract,
            logicHash: savedParent.logicHash,
          },
        };
      }

      const childRefKey = formatSubflowKey({
        flowId: finalChild.id,
        version: String(finalChild.version ?? 1),
      });
      const subflowMap: Record<string, LogicDocument> = {
        [childRefKey]: finalChild,
        [finalChild.id]: finalChild,
      };

      const childDiagnostics = analyzeLogicDocument(finalChild, config.catalog);
      const parentDiagnostics = analyzeLogicDocument(
        finalParent,
        config.catalog,
        subflowMap,
      );
      const parentMermaid = flowToMermaid(finalParent);
      const childMermaid = flowToMermaid(finalChild);
      const parentShareUrl = buildShareUrl(
        config.redactNetworkResponses ? shareableParent : finalParent,
        input.studioBaseUrl,
        config,
      );
      const childShareUrl = buildShareUrl(
        config.redactNetworkResponses ? shareableChild : finalChild,
        input.studioBaseUrl,
        config,
      );

      return {
        persisted: Boolean(input.persist),
        parent: config.redactNetworkResponses ? shareableParent : finalParent,
        child: config.redactNetworkResponses ? shareableChild : finalChild,
        document: config.redactNetworkResponses ? shareableParent : finalParent,
        mermaid: parentMermaid,
        childMermaid,
        diagnostics: responseDiagnostics(parentDiagnostics),
        childDiagnostics: responseDiagnostics(childDiagnostics),
        shareUrl: parentShareUrl,
        previewUrl: parentShareUrl,
        childShareUrl,
      };
    },
  };
}

// ============================================================================
// MCP Tool Result Formatting
// ============================================================================

function jsonToolResult(payload: unknown): CallToolResult {
  const structuredContent =
    typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : { result: payload };

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
    structuredContent,
  };
}

function errorToolResult(err: unknown): CallToolResult {
  const message = err instanceof Error ? err.message : String(err);
  const code =
    err instanceof LogicMcpPermissionError
      ? "FORBIDDEN"
      : err instanceof LogicMcpNotFoundError
        ? "NOT_FOUND"
        : err instanceof LogicMcpValidationError
          ? "VALIDATION_ERROR"
          : err instanceof VersionConflictError
            ? "VERSION_CONFLICT"
            : "ERROR";

  return {
    isError: true,
    content: [
      {
        type: "text",
        text: message,
      },
    ],
    structuredContent: {
      error: message,
      code,
      ...(err instanceof LogicMcpValidationError && err.issues
        ? { issues: err.issues }
        : {}),
    },
  };
}

async function runToolSafely<T>(
  fn: () => T | Promise<T>,
): Promise<CallToolResult> {
  try {
    const result = await fn();
    return jsonToolResult(result);
  } catch (err) {
    return errorToolResult(err);
  }
}

function resolveToolAuthClaims(
  fallbackClaims: LogicMcpAuthClaims | undefined,
  extra?: {
    authInfo?: {
      clientId?: string;
      scopes?: readonly string[];
    };
  },
): LogicMcpAuthClaims | undefined {
  if (extra?.authInfo) {
    return {
      subject: extra.authInfo.clientId ?? fallbackClaims?.subject ?? "caller",
      permissions: [...(extra.authInfo.scopes ?? [])],
    };
  }
  return fallbackClaims;
}

// ============================================================================
// MCP Server Factory
// ============================================================================

/**
 * Create a configured `McpServer` (`@modelcontextprotocol/sdk@1.32.2`) exposing
 * Logic Flow authoring/validation/dry-run/bulk-test/subflow tools and
 * `ui://logic-flow/canvas.html` MCP App resources.
 */
export function createLogicMcpServer(
  config: LogicMcpServerConfig,
  authClaims?: LogicMcpAuthClaims,
): { server: McpServer; storage: StorageAdapter } {
  const storage =
    config.storage ?? new MemoryStorageAdapter(config.initialDocuments);
  const ops = createLogicMcpOperations(config, storage);

  const server = new McpServer(
    {
      name: config.name ?? "declarative-logic-flow",
      version: config.version ?? "0.1.0",
    },
    {
      instructions:
        "Declarative state-flow & decision-matrix authoring server. Use `list_fact_catalog` and `get_flow_schema_guide` before authoring flows, `validate_and_analyze_flow` to check static diagnostics, and `dry_run_flow` to test execution traces.",
    },
  );

  // --------------------------------------------------------------------------
  // Tools
  // --------------------------------------------------------------------------

  server.registerTool(
    "list_fact_catalog",
    {
      title: "List Fact Catalog",
      description:
        "List semantic facts registered in the host FactCatalog (omitting raw SQL mappings), including value types, enum options, storedTimezone, and compatible operators.",
      inputSchema: {
        namespace: z
          .enum(["db", "req", "derived"])
          .optional()
          .describe("Optional fact namespace filter"),
        tag: z
          .string()
          .optional()
          .describe("Optional group/tag substring filter"),
        search: z
          .string()
          .optional()
          .describe("Optional case-insensitive search string"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => runToolSafely(() => ops.listFactCatalog(args)),
  );

  server.registerTool(
    "get_flow_schema_guide",
    {
      title: "Get Flow Schema & Authoring Guide",
      description:
        "Retrieve LogicDocument IR authoring instructions, full operator reference, and optionally the OpenAI Strict JSON Schema.",
      inputSchema: {
        format: z
          .enum(["prompt", "llms", "openai_strict_schema"])
          .optional()
          .describe(
            "Output format: prompt (default), llms, or openai_strict_schema",
          ),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => runToolSafely(() => ops.getFlowSchemaGuide(args)),
  );

  server.registerTool(
    "list_flows",
    {
      title: "List Saved Flows",
      description:
        "List persisted flow summaries from the configured storage adapter.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => runToolSafely(() => ops.listFlows()),
  );

  server.registerTool(
    "get_flow",
    {
      title: "Get Flow",
      description:
        "Fetch a persisted LogicDocument by flowId and optional version, returning static diagnostics, Mermaid diagram, and shareable #pako URL.",
      inputSchema: {
        flowId: z.string().min(1),
        version: z
          .string()
          .optional()
          .describe('Published version or "draft" with write access'),
        studioBaseUrl: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
      _meta: UI_TOOL_META,
    },
    async (args, extra) =>
      runToolSafely(() =>
        ops.getFlow(args, resolveToolAuthClaims(authClaims, extra)),
      ),
  );

  server.registerTool(
    "validate_and_analyze_flow",
    {
      title: "Validate and Analyze Flow",
      description:
        "Validate a canonical LogicDocument or OpenAI Strict document, recompute its RFC 8785 logicHash, run static hyperrectangle & graph analysis, and generate Mermaid + #pako preview URL.",
      inputSchema: {
        document: z.unknown().optional(),
        strictDocument: z.unknown().optional(),
        subflows: z.record(z.string(), z.unknown()).optional(),
        studioBaseUrl: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
      _meta: UI_TOOL_META,
    },
    async (args) => runToolSafely(() => ops.validateAndAnalyzeFlow(args)),
  );

  server.registerTool(
    "save_flow",
    {
      title: "Save Flow",
      description: config.draftOnly
        ? "Validate and save a canonical or OpenAI Strict flow document as a draft. Supply expectedDraftHash for optimistic draft concurrency."
        : "Validate a canonical or OpenAI Strict flow document, recompute its RFC 8785 logicHash, and persist it via StorageAdapter.",
      inputSchema: {
        document: z.unknown().optional(),
        strictDocument: z.unknown().optional(),
        expectedVersion: z.number().int().nonnegative().optional(),
        expectedDraftHash: z.string().nullable().optional(),
        bumpVersion: z.boolean().optional(),
        studioBaseUrl: z.string().optional(),
      },
      annotations: { readOnlyHint: false },
    },
    async (args, extra) =>
      runToolSafely(() =>
        ops.saveFlow(args, resolveToolAuthClaims(authClaims, extra)),
      ),
  );

  server.registerTool(
    "dry_run_flow",
    {
      title: "Dry Run Flow",
      description:
        "Purely evaluate a flow against db/req snapshot facts and an explicit clock without side effects, returning outcome, effects, derived values, execution trace, Mermaid, and preview URL.",
      inputSchema: {
        flowId: z.string().optional(),
        version: z.string().optional(),
        document: z.unknown().optional(),
        strictDocument: z.unknown().optional(),
        snapshot: z
          .object({
            db: z.record(z.string(), z.unknown()).optional(),
            req: z.record(z.string(), z.unknown()).optional(),
            derived: z.record(z.string(), z.unknown()).optional(),
          })
          .optional(),
        db: z.record(z.string(), z.unknown()).optional(),
        req: z.record(z.string(), z.unknown()).optional(),
        clock: z
          .object({
            nowIso: z.string().min(1),
            timezone: z.string().optional(),
          })
          .optional(),
        currentState: z.string().optional(),
        event: z.string().optional(),
        allowStubs: z.boolean().optional(),
        subflows: z.record(z.string(), z.unknown()).optional(),
        studioBaseUrl: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
      _meta: UI_TOOL_META,
    },
    async (args) => runToolSafely(() => ops.dryRunFlow(args)),
  );

  server.registerTool(
    "generate_and_run_bulk_tests",
    {
      title: "Generate and Run Bulk Tests",
      description:
        "Generate combinatorial/fuzz/date-boundary test suites, run them through the pure evaluator, report coverage metrics (dead states, dead rows, near misses), and verify embedded conformance vectors.",
      inputSchema: {
        flowId: z.string().optional(),
        version: z.string().optional(),
        document: z.unknown().optional(),
        strictDocument: z.unknown().optional(),
        strategy: z
          .enum(["cartesian", "pairwise", "fuzz", "dateBoundaries", "hybrid"])
          .optional(),
        cartesianLimit: z.number().int().positive().optional(),
        fuzzSeed: z.number().int().optional(),
        fuzzCount: z.number().int().positive().optional(),
        anchorClock: z
          .object({
            nowIso: z.string().min(1),
            timezone: z.string().optional(),
          })
          .optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => runToolSafely(() => ops.generateAndRunBulkTests(args)),
  );

  server.registerTool(
    "extract_subflow",
    {
      title: "Extract Subflow",
      description:
        "Extract a contiguous selection of states into a standalone child flow document and replace the selection with a pinned subflow node in the parent flow.",
      inputSchema: {
        flowId: z.string().optional(),
        version: z.string().optional(),
        document: z.unknown().optional(),
        strictDocument: z.unknown().optional(),
        stateIds: z.array(z.string().min(1)).min(1),
        subflowId: z.string().min(1),
        subflowName: z.string().min(1),
        entryStateId: z.string().min(1),
        persist: z.boolean().optional(),
        studioBaseUrl: z.string().optional(),
      },
      annotations: { readOnlyHint: false },
      _meta: UI_TOOL_META,
    },
    async (args, extra) =>
      runToolSafely(() =>
        ops.extractSubflow(args, resolveToolAuthClaims(authClaims, extra)),
      ),
  );

  // --------------------------------------------------------------------------
  // Resources
  // --------------------------------------------------------------------------

  server.registerResource(
    "logic-flow-canvas",
    LOGIC_FLOW_APP_RESOURCE_URI,
    {
      title: "Logic Flow Interactive Canvas",
      description:
        "Self-contained interactive MCP App canvas for flow graphs, decision tables, and dry-run trace playback.",
      mimeType: "text/html;profile=mcp-app",
    },
    async (uri) => {
      let initialDocument = config.initialDocuments?.[0];
      if (initialDocument && config.redactNetworkResponses) {
        try {
          initialDocument = responseDocument(initialDocument, config);
        } catch (error) {
          if (!(error instanceof LogicMcpPermissionError)) throw error;
          initialDocument = undefined;
        }
      }
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "text/html;profile=mcp-app",
            text:
              config.mcpAppHtml ??
              buildLogicFlowAppHtml({
                title: config.name ?? "Logic Flow Canvas",
                studioBaseUrl: config.studioBaseUrl,
                initialDocument,
              }),
          },
        ],
      };
    },
  );

  server.registerResource(
    "logic-flow-llms",
    "logic-flow://llms.txt",
    {
      title: "Logic Flow LLM Capability Index",
      description:
        "Structured llms.txt index of endpoints, tools, and semantic facts.",
      mimeType: "text/plain",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.toString(),
          mimeType: "text/plain",
          text: buildLlmsTxt(networkDiscoveryConfig(config)),
        },
      ],
    }),
  );

  server.registerResource(
    "logic-flow-fact-catalog",
    "logic-flow://fact-catalog",
    {
      title: "Semantic Fact Catalog",
      description:
        "Registered semantic fact catalog with types, enum options, and stored timezones (raw SQL mappings omitted).",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.toString(),
          mimeType: "application/json",
          text: JSON.stringify(ops.listFactCatalog(), null, 2),
        },
      ],
    }),
  );

  server.registerResource(
    "logic-flow-document",
    new ResourceTemplate("logic-flow://flows/{flowId}", {
      list: async () => {
        const flows = await storage.listFlows();
        return {
          resources: flows.map((flow) => ({
            uri: `logic-flow://flows/${encodeURIComponent(flow.id)}`,
            name: flow.name || flow.id,
            mimeType: "application/json",
          })),
        };
      },
      complete: {
        flowId: async (value) => {
          const flows = await storage.listFlows();
          return flows
            .map((flow) => flow.id)
            .filter((id) => id.startsWith(value));
        },
      },
    }),
    {
      title: "Persisted Logic Flow Document",
      description: "Read a persisted LogicDocument JSON by flowId.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.flowId)
        ? variables.flowId[0]
        : variables.flowId;
      let flowId = "";
      if (rawId) {
        try {
          flowId = decodeURIComponent(rawId);
        } catch {
          throw new McpError(
            ErrorCode.InvalidParams,
            `Invalid flowId encoding "${rawId}".`,
          );
        }
      }
      if (!flowId) {
        throw new McpError(
          ErrorCode.InvalidParams,
          "Missing flowId parameter.",
        );
      }
      const doc = await storage.getFlow(flowId);
      if (!doc) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Flow "${flowId}" not found.`,
        );
      }
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "application/json",
            text: JSON.stringify(responseDocument(doc, config), null, 2),
          },
        ],
      };
    },
  );

  return { server, storage };
}
