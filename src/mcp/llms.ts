import type { FactCatalog, FactDef, FactValueType } from "../core/catalog";
import { LOGIC_SCHEMA_VERSION, NOT_SET_SENTINEL } from "../core/types";
import { isSafeStudioUrl } from "./appHtml";
import type { LogicMcpServerConfig } from "./types";

export interface OperatorReferenceEntry {
  op: string;
  valueTypes: string[];
  description: string;
  example: Record<string, unknown>;
}

const ALL_FACT_VALUE_TYPES: readonly FactValueType[] = [
  "enum",
  "string",
  "number",
  "boolean",
  "date",
  "string[]",
];

const OPERATOR_REFERENCE: readonly OperatorReferenceEntry[] = [
  {
    op: "any",
    valueTypes: [...ALL_FACT_VALUE_TYPES],
    description:
      "Wildcard predicate that always matches (useful for catch-all decision table cells).",
    example: { op: "any", fact: "db.qualifier.counsellingTier" },
  },
  {
    op: "isSet",
    valueTypes: [...ALL_FACT_VALUE_TYPES],
    description: "Matches when the fact value is not null and not undefined.",
    example: { op: "isSet", fact: "db.qualifier.slotAt" },
  },
  {
    op: "isNotSet",
    valueTypes: [...ALL_FACT_VALUE_TYPES],
    description: "Matches when the fact value is null or undefined.",
    example: { op: "isNotSet", fact: "db.qualifier.slotAt" },
  },
  {
    op: "eq",
    valueTypes: ["enum", "string", "number", "boolean"],
    description:
      "Strict equality against a scalar primitive; optional missingPolicy ('failClosed' | 'includeMissing').",
    example: {
      op: "eq",
      fact: "db.qualifier.counsellingTier",
      value: "T1",
      missingPolicy: "failClosed",
    },
  },
  {
    op: "neq",
    valueTypes: ["enum", "string", "number", "boolean"],
    description:
      "Strict inequality against a scalar primitive; optional missingPolicy ('failClosed' | 'includeMissing').",
    example: {
      op: "neq",
      fact: "db.profile.status",
      value: "DISQUALIFIED",
      missingPolicy: "failClosed",
    },
  },
  {
    op: "in",
    valueTypes: ["enum", "string", "number"],
    description: `Matches when the fact is in the allowed list; use "${NOT_SET_SENTINEL}" to include null/undefined.`,
    example: {
      op: "in",
      fact: "db.qualifier.counsellingTier",
      value: ["T1", "T2", NOT_SET_SENTINEL],
      missingPolicy: "failClosed",
    },
  },
  {
    op: "notIn",
    valueTypes: ["enum", "string", "number"],
    description: `Matches when the fact is not in the excluded list; supports "${NOT_SET_SENTINEL}".`,
    example: {
      op: "notIn",
      fact: "db.profile.status",
      value: ["BLOCKED", "DROPPED"],
      missingPolicy: "failClosed",
    },
  },
  {
    op: "gt",
    valueTypes: ["number"],
    description: "Matches when numeric fact > value.",
    example: { op: "gt", fact: "db.exam.score", value: 60 },
  },
  {
    op: "gte",
    valueTypes: ["number"],
    description: "Matches when numeric fact >= value.",
    example: { op: "gte", fact: "db.exam.score", value: 75 },
  },
  {
    op: "lt",
    valueTypes: ["number"],
    description: "Matches when numeric fact < value.",
    example: { op: "lt", fact: "db.exam.attempts", value: 3 },
  },
  {
    op: "lte",
    valueTypes: ["number"],
    description: "Matches when numeric fact <= value.",
    example: { op: "lte", fact: "db.exam.attempts", value: 2 },
  },
  {
    op: "between",
    valueTypes: ["number"],
    description:
      "Matches when numeric fact falls between min and max (defaults minInclusive: true, maxInclusive: true).",
    example: {
      op: "between",
      fact: "db.exam.score",
      min: 50,
      max: 80,
      minInclusive: true,
      maxInclusive: false,
    },
  },
  {
    op: "contains",
    valueTypes: ["string"],
    description:
      "Substring match on string facts (optional ignoreCase boolean).",
    example: {
      op: "contains",
      fact: "db.profile.goal",
      value: "AI",
      ignoreCase: true,
    },
  },
  {
    op: "notContains",
    valueTypes: ["string"],
    description:
      "Negated substring match on string facts (optional ignoreCase boolean).",
    example: {
      op: "notContains",
      fact: "db.profile.email",
      value: "spam",
      ignoreCase: true,
    },
  },
  {
    op: "startsWith",
    valueTypes: ["string"],
    description: "Prefix match on string facts (optional ignoreCase boolean).",
    example: {
      op: "startsWith",
      fact: "db.profile.phone",
      value: "+91",
    },
  },
  {
    op: "endsWith",
    valueTypes: ["string"],
    description: "Suffix match on string facts (optional ignoreCase boolean).",
    example: {
      op: "endsWith",
      fact: "db.profile.email",
      value: "@example.com",
      ignoreCase: true,
    },
  },
  {
    op: "containsAny",
    valueTypes: ["string[]"],
    description:
      "Matches when an array fact contains at least one element from value[].",
    example: {
      op: "containsAny",
      fact: "db.profile.tags",
      value: ["vip", "scholarship"],
    },
  },
  {
    op: "containsAll",
    valueTypes: ["string[]"],
    description:
      "Matches when an array fact contains every element in value[].",
    example: {
      op: "containsAll",
      fact: "db.profile.completedSteps",
      value: ["profile", "payment"],
    },
  },
  {
    op: "isEmpty",
    valueTypes: ["string", "string[]"],
    description:
      "Matches when a string or array fact is empty, null, or unset.",
    example: { op: "isEmpty", fact: "db.profile.tags" },
  },
  {
    op: "isNotEmpty",
    valueTypes: ["string", "string[]"],
    description:
      "Matches when a string or array fact is non-null and has length > 0.",
    example: { op: "isNotEmpty", fact: "db.profile.tags" },
  },
  {
    op: "relativeOffset",
    valueTypes: ["date"],
    description:
      "Signed offset (clock.now - factValue) within [min, max] in unit ('hours' | 'days' | 'calendarDays'); negative = countdown before anchor, positive = elapsed after anchor, null bound = open-ended.",
    example: {
      op: "relativeOffset",
      fact: "db.qualifier.slotAt",
      min: -5,
      max: -3,
      unit: "calendarDays",
      mode: "window",
      timezone: "Asia/Kolkata",
    },
  },
  {
    op: "onCalendarDate",
    valueTypes: ["date"],
    description:
      "Matches when the fact (or clock.nowIso if fact is omitted) falls on YYYY-MM-DD in timezone.",
    example: {
      op: "onCalendarDate",
      fact: "db.qualifier.slotAt",
      date: "2026-12-10",
      timezone: "Asia/Kolkata",
    },
  },
  {
    op: "beforeDate",
    valueTypes: ["date"],
    description:
      "Matches when the fact (or clock.nowIso if fact is omitted) is strictly before YYYY-MM-DD in timezone.",
    example: {
      op: "beforeDate",
      date: "2026-12-31",
      timezone: "Asia/Kolkata",
    },
  },
  {
    op: "afterDate",
    valueTypes: ["date"],
    description:
      "Matches when the fact (or clock.nowIso if fact is omitted) is strictly after YYYY-MM-DD in timezone.",
    example: {
      op: "afterDate",
      fact: "db.profile.createdAt",
      date: "2026-01-01",
      timezone: "UTC",
    },
  },
  {
    op: "dateBetween",
    valueTypes: ["date"],
    description:
      "Matches when the fact (or clock.nowIso if fact is omitted) falls within inclusive [minDate, maxDate] YYYY-MM-DD in timezone.",
    example: {
      op: "dateBetween",
      minDate: "2026-12-01",
      maxDate: "2026-12-15",
      timezone: "Asia/Kolkata",
    },
  },
  {
    op: "all",
    valueTypes: ["combinator"],
    description:
      "Logical AND combinator over conditions[] (valid in BranchRule.when and StepTransition.when).",
    example: {
      op: "all",
      conditions: [
        { op: "eq", fact: "req.hasPaidBookingFee", value: true },
        { op: "gte", fact: "db.exam.score", value: 60 },
      ],
    },
  },
  {
    op: "anyGroup",
    valueTypes: ["combinator"],
    description:
      "Logical OR combinator over conditions[] (valid in BranchRule.when and StepTransition.when).",
    example: {
      op: "anyGroup",
      conditions: [
        { op: "eq", fact: "db.qualifier.counsellingTier", value: "T1" },
        { op: "eq", fact: "db.qualifier.counsellingTier", value: "T2" },
      ],
    },
  },
  {
    op: "not",
    valueTypes: ["combinator"],
    description:
      "Logical negation combinator wrapping a single condition (valid in BranchRule.when and StepTransition.when).",
    example: {
      op: "not",
      condition: { op: "isSet", fact: "db.profile.blockedAt" },
    },
  },
];

/**
 * Return the full operator reference covering all 25 predicate operators from
 * `ConditionPredicate` plus the 3 recursive condition combinators (`all`, `anyGroup`, `not`).
 */
export function getOperatorReference(): OperatorReferenceEntry[] {
  return OPERATOR_REFERENCE.map((entry) => ({
    op: entry.op,
    valueTypes: [...entry.valueTypes],
    description: entry.description,
    example: { ...entry.example },
  }));
}

/**
 * Return all predicate operator names compatible with a given `FactValueType`.
 */
export function getSupportedOperatorsForValueType(
  valueType: FactValueType,
): string[] {
  return OPERATOR_REFERENCE.filter((entry) =>
    entry.valueTypes.includes(valueType),
  ).map((entry) => entry.op);
}

function normalizeBaseUrl(baseUrl?: string): string {
  if (!baseUrl) return "";
  return baseUrl.trim().replace(/\/+$/, "");
}

function endpointUrl(base: string, path: string): string {
  return base ? `${base}${path}` : path;
}

function sortedFacts(catalog: FactCatalog): FactDef[] {
  return Object.values(catalog.facts).sort((a, b) => a.id.localeCompare(b.id));
}

function formatAllowedValuesInline(fact: FactDef): string {
  if (!fact.allowedValues || fact.allowedValues.length === 0) return "";
  const items = fact.allowedValues.map((opt) =>
    opt.deprecated
      ? `\`${opt.value}\` (${opt.label}, deprecated)`
      : `\`${opt.value}\` (${opt.label})`,
  );
  return items.join(", ");
}

function formatSafeFactSummaryLine(
  fact: FactDef,
  defaultTimezone: string,
): string {
  const parts: string[] = [
    `- \`${fact.id}\``,
    `(${fact.namespace}, \`${fact.valueType}\``,
  ];
  if (fact.nullable) parts[1] += ", nullable";
  if (fact.deprecated) parts[1] += ", deprecated";
  parts[1] += ")";
  parts.push(`— ${fact.label}`);
  if (fact.valueType === "date") {
    parts.push(
      `[storedTimezone: \`${fact.storedTimezone ?? defaultTimezone}\`]`,
    );
  } else if (fact.storedTimezone) {
    parts.push(`[storedTimezone: \`${fact.storedTimezone}\`]`);
  }
  const allowed = formatAllowedValuesInline(fact);
  if (allowed) {
    parts.push(`| Allowed: ${allowed}`);
  }
  if (fact.description) {
    parts.push(`— ${fact.description}`);
  }
  return parts.join(" ");
}

function buildPatternRubricLines(): string[] {
  return [
    "### Pattern Selection Rubric (4-Question Diagnostic Guide / `recommendFlowPattern`)",
    "- **Q1 (`waitsForExternalEvent`)**: Does the flow pause for external events across states? -> `lifecycleMatrix` (`step`, view `lifecycleMatrix`).",
    '- **Q2 (`outputNature`)**: Does it compute `"score_bands"` (weighted/mapped factors feeding threshold bands) -> `scorecard` (`compute` + `branch`/`decisionTable`, view `scorecard`); or `"waterfall_amount"` (sequential arithmetic or additive collection via `decisionTable` `hitPolicy: "COLLECT"` + `collectMode: "sum"`) -> `calculationWaterfall` (view `waterfall`); or `"discrete_decision"` -> continue to Q3.',
    "- **Q3 (`canOutcomePromoteOrOverride`)**: Can an initial discrete outcome be promoted, demoted, or overridden across chained rules or ordered stages? -> `outcomeChain` (`outcomeChain`, view `outcomeChainFlow`).",
    '- **Q4 (`ruleShape`)**: For discrete decisions without outcome overrides: `"two_d_matrix"` -> `pivotGrid2D` (`decisionTable`, view `pivotGrid2D`); `"fail_fast_gates"` -> `gatekeeperFunnel` (`branch`, view `gatekeeperFunnel`); `"nested_tree"` -> `decisionTree` (`branch`, view `decisionTree`); `"priority_cascade"` (default) -> `fallbackCascade` (`branch`, view `ladder`).',
    "",
    "### UI View Preferences (`ui.preferredView` & `ui.stateViews`)",
    "- `ui.preferredView` sets the flow-level view ID; `ui.stateViews` (`Record<stateId, viewId>`) sets per-state view overrides.",
    "- Supported `PatternViewId` values: `standard`, `outcomeChainFlow`, `outcomeChainMatrix`, `outcomeChainSankey`, `pivotGrid2D`, `lifecycleMatrix`, `scorecard`, `waterfall`, `gatekeeperFunnel`, `decisionTree`, `ladder`.",
    "- `computeLogicHash` ignores `ui` completely (`positions`, `preferredView`, `stateViews`, `notes`, `viewport`), so changing UI view preferences never alters `contract.logicHash`.",
  ];
}

function buildStrictSchemaSummaryLines(): string[] {
  return [
    '- Top-level keys: `{ id, name, description, timezone, initialState, states }` (`states` is an **array** with `kind` in `["branch", "decisionTable", "terminal", "subflow", "outcomeChain"]`).',
    '- State fields (required/nullable): `id`, `kind`, `label`, `hitPolicy`, `collectMode` (`"overwrite" | "sum" | "appendArray"`), `inputs`, `rows`, `rules`, `defaultTarget`, `exitPort`, `output`, `flowRef`, `outputRoutes`, `inputMap`, `outcomeKey`, `defaultOutcomeId`, `evaluationMode` (`"chained" | "staged"`), `next`, `outcomes`, `initialRules`, `stages`, `transitions`.',
    '- `outcomeChain` strict fields: `stages` uses `[{ id, label }]`; `outcomes` uses `[{ id, label, rank, tone, output }]`; `initialRules` uses `[{ id, label, combinator, conditions, outcomeId, output }]`; `transitions` uses `[{ id, label, from, to, stage, priority, combinator, conditions, output }]` (`from` is `string[]`, use `["*"]` for wildcard).',
  ];
}

/**
 * Build structured `llms.txt` markdown summarizing endpoints, MCP tools/resources,
 * and the semantic fact catalog (strictly omitting raw SQL tables/columns/jsonPaths).
 */
export function buildLlmsTxt(
  config: LogicMcpServerConfig,
  baseUrl?: string,
): string {
  const name = config.name ?? "declarative-logic-flow";
  const version = config.version ?? "0.1.0";
  const base = normalizeBaseUrl(baseUrl);
  const facts = sortedFacts(config.catalog);

  const lines: string[] = [
    `# ${name} (v${version})`,
    "",
    `> Portable declarative state-flow & decision-matrix engine. Fact Catalog v${config.catalog.version} (defaultTimezone: \`${config.catalog.defaultTimezone}\`). All flows reference semantic \`factId\`s only—never raw SQL tables, columns, or JSON paths.`,
    "",
  ];

  if (config.studioBaseUrl && isSafeStudioUrl(config.studioBaseUrl)) {
    lines.push(`Studio Base URL: ${config.studioBaseUrl.trim()}`, "");
  }

  lines.push(
    "## HTTP Endpoints",
    "",
    `- \`POST ${endpointUrl(base, "/mcp")}\` — Streamable HTTP MCP endpoint (tools, resources, MCP Apps UI; also supports \`GET\`/\`DELETE\` for stateful sessions)`,
    `- \`GET ${endpointUrl(base, "/.well-known/oauth-protected-resource")}\` — RFC 9728 OAuth 2.1 Protected Resource Metadata`,
    `- \`GET ${endpointUrl(base, "/.well-known/oauth-authorization-server")}\` — RFC 8414 OAuth 2.1 Authorization Server Metadata`,
    `- \`GET ${endpointUrl(base, "/openapi.json")}\` — OpenAPI 3.1 schema for ChatGPT Actions and REST integrations`,
    `- \`GET ${endpointUrl(base, "/agent-prompt.md")}\` — Complete zero-MCP authoring system prompt`,
    `- \`GET ${endpointUrl(base, "/llms.txt")}\` — This LLM capability index`,
    `- \`GET ${endpointUrl(base, "/api/catalog")}\` — Registered semantic Fact Catalog (SQL mappings omitted)`,
    `- \`GET ${endpointUrl(base, "/api/flows")}\` — List persisted logic flow summaries`,
    `- \`POST ${endpointUrl(base, "/api/flows")}\` — Validate and persist a \`LogicDocument\` (write scope required)`,
    `- \`GET ${endpointUrl(base, "/api/flows/{flowId}")}\` — Fetch a persisted \`LogicDocument\` with diagnostics, Mermaid, and share URL`,
    `- \`POST ${endpointUrl(base, "/api/validate")}\` — Schema validation, static diagnostics, Mermaid export, and RFC 8785 \`logicHash\``,
    `- \`POST ${endpointUrl(base, "/api/evaluate")}\` — Pure deterministic evaluation with step/row/leaf trace`,
    `- \`POST ${endpointUrl(base, "/api/bulk-test")}\` — Generate combinatorial/fuzz/date-boundary tests and verify coverage & conformance`,
    `- \`POST ${endpointUrl(base, "/api/extract-subflow")}\` — Extract states into a standalone child flow and replace with a pinned \`subflow\` node`,
    "",
    "## MCP Tools & Resources",
    "",
    "### Tools",
    "- `list_fact_catalog` — List semantic facts, value types, allowed values, storedTimezones, and compatible operators (SQL mappings omitted)",
    "- `get_flow_schema_guide` — Retrieve authoring prompt (`prompt`), `llms.txt` index (`llms`), or `openai_strict_schema`, plus full operator reference",
    "- `list_flows` — List persisted flow summaries from storage",
    "- `get_flow` — Fetch a persisted `LogicDocument` by `flowId` and optional `version`, with diagnostics, Mermaid, and `#pako` share URL",
    "- `validate_and_analyze_flow` — Validate a `LogicDocument` (canonical or OpenAI Strict format), returning diagnostics, `logicHash`, Mermaid graph, and Studio preview URL",
    config.draftOnly
      ? "- `save_flow` — Validate and save a `LogicDocument` draft. Use `expectedDraftHash` for optimistic draft concurrency."
      : "- `save_flow` — Validate and persist a `LogicDocument` with optimistic version checking",
    "- `dry_run_flow` — Evaluate a flow against `db`, `req`, and `clock` inputs without side effects, returning outcome, effects, derived values, and full execution trace",
    "- `generate_and_run_bulk_tests` — Generate bulk test suites (`cartesian`, `pairwise`, `fuzz`, `dateBoundaries`, `hybrid`), measure coverage, and verify conformance vectors",
    "- `extract_subflow` — Extract a contiguous selection of states into a standalone child flow and replace with a pinned `subflow` node",
    "",
    "### Resources",
    "- `ui://logic-flow/canvas.html` — Interactive MCP App HTML canvas (`text/html;profile=mcp-app`) for graph visualization, decision matrices, and dry-run playback",
    "- `logic-flow://llms.txt` — Structured `llms.txt` index of endpoints, tools, and semantic facts",
    "- `logic-flow://fact-catalog` — Registered semantic Fact Catalog JSON (SQL mappings omitted)",
    "- `logic-flow://flows/{flowId}` — Read a persisted `LogicDocument` JSON by `flowId`",
    "",
    "## State Kinds, OpenAI Strict Format & Pattern Selection",
    "",
    '- State node kinds: `branch`, `decisionTable` (supports `collectMode`: `"overwrite" | "sum" | "appendArray"`), `compute`, `step`, `subflow`, `outcomeChain` (initial outcome derivation + `chained`/`staged` transitions), and `terminal`.',
    ...buildStrictSchemaSummaryLines(),
    "",
    ...buildPatternRubricLines(),
    "",
    `## Registered Facts (${facts.length})`,
    "",
  );

  if (facts.length === 0) {
    lines.push("_No facts registered in catalog._");
  } else {
    for (const fact of facts) {
      lines.push(
        formatSafeFactSummaryLine(fact, config.catalog.defaultTimezone),
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

function buildDetailedFactSection(catalog: FactCatalog): string[] {
  const facts = sortedFacts(catalog);
  const lines: string[] = [
    `## 3. Registered Facts (Catalog v${catalog.version}, Default Timezone: \`${catalog.defaultTimezone}\`)`,
    "",
    "Reference ONLY these semantic `factId`s (plus flow-local `derived.<key>` computed by `compute` states). Never invent DB table names, column names, or JSON paths.",
    "",
  ];

  if (facts.length === 0) {
    lines.push("_No facts registered in catalog._", "");
    return lines;
  }

  for (const fact of facts) {
    const ops = getSupportedOperatorsForValueType(fact.valueType)
      .map((op) => `\`${op}\``)
      .join(", ");
    const flags = [
      `namespace: \`${fact.namespace}\``,
      `valueType: \`${fact.valueType}\``,
      `storedTimezone: \`${fact.storedTimezone ?? catalog.defaultTimezone}\``,
    ];
    if (fact.nullable) flags.push("nullable: `true`");
    if (fact.deprecated) flags.push("deprecated: `true`");
    if (fact.group) flags.push(`group: \`${fact.group}\``);

    lines.push(`### \`${fact.id}\` — ${fact.label}`);
    lines.push(`- Metadata: ${flags.join(" | ")}`);
    if (fact.description) {
      lines.push(`- Description: ${fact.description}`);
    }
    if (fact.allowedValues && fact.allowedValues.length > 0) {
      lines.push(`- Allowed Values: ${formatAllowedValuesInline(fact)}`);
    }
    lines.push(`- Supported Operators: ${ops}`);
    lines.push("");
  }

  return lines;
}

/**
 * Build a complete zero-MCP system prompt documenting canonical `LogicDocument` IR
 * (`schemaVersion: 1`), the OpenAI Strict format option, all registered facts with
 * semantic metadata only, date/timezone rules, and operator examples.
 */
export function buildAgentPromptMarkdown(
  config: LogicMcpServerConfig,
  baseUrl?: string,
): string {
  const name = config.name ?? "declarative-logic-flow";
  const base = normalizeBaseUrl(baseUrl);
  const operators = getOperatorReference();

  const lines: string[] = [
    `# ${name} — Declarative Logic Flow Authoring Guide`,
    "",
    "You are authoring declarative business rules as a deterministic JSON state machine (`LogicDocument`).",
    "Follow these strict invariants:",
    `- Always set \`schemaVersion: ${LOGIC_SCHEMA_VERSION}\` and \`factCatalogVersion: "${config.catalog.version}"\`.`,
    "- Reference ONLY registered semantic `factId`s (`db.*`, `req.*`) or flow-local `derived.*` keys produced by `compute` states.",
    "- NEVER output raw SQL, table names, column names, JSONPaths, or executable JavaScript strings.",
    "- Every non-terminal path must terminate cleanly or pause at a `step` state; include `defaultTarget` / catch-all rows so evaluation is total and unambiguous.",
    "- `contract.logicHash` is an RFC 8785 canonical SHA-256 hash computed over `logic` (`computeLogicHash` ignores `ui`, including `positions`, `preferredView`, and `stateViews`); validators recompute/verify it automatically.",
    "",
    "## Endpoints",
    `- MCP Streamable HTTP: \`POST ${endpointUrl(base, "/mcp")}\``,
    `- Semantic fact catalog: \`GET ${endpointUrl(base, "/api/catalog")}\``,
    `- List / save flows: \`GET ${endpointUrl(base, "/api/flows")}\` / \`POST ${endpointUrl(base, "/api/flows")}\``,
    `- Get flow by ID: \`GET ${endpointUrl(base, "/api/flows/{flowId}")}\``,
    `- Validate & analyze: \`POST ${endpointUrl(base, "/api/validate")}\``,
    `- Pure dry run: \`POST ${endpointUrl(base, "/api/evaluate")}\``,
    `- Bulk test & coverage: \`POST ${endpointUrl(base, "/api/bulk-test")}\``,
    `- Extract subflow: \`POST ${endpointUrl(base, "/api/extract-subflow")}\``,
    `- OpenAPI spec: \`GET ${endpointUrl(base, "/openapi.json")}\``,
    `- Authoring prompt & index: \`GET ${endpointUrl(base, "/agent-prompt.md")}\` / \`GET ${endpointUrl(base, "/llms.txt")}\``,
    `- OAuth 2.1 discovery: \`GET ${endpointUrl(base, "/.well-known/oauth-protected-resource")}\` / \`GET ${endpointUrl(base, "/.well-known/oauth-authorization-server")}\``,
    "",
    `## 1. Canonical \`LogicDocument\` IR (\`schemaVersion: ${LOGIC_SCHEMA_VERSION}\`)`,
    "",
    "### State Node Kinds (`logic.states[stateId]`)",
    "- `branch`: Ordered `rules: [{ id, label?, enabled?, when: ConditionNode, target, output?, effects? }]` + `defaultTarget` + optional `defaultOutput`, `defaultEffects`.",
    `- \`decisionTable\`: \`{ hitPolicy: "FIRST" | "UNIQUE" | "COLLECT" | "PRIORITY", collectMode?: "overwrite" | "sum" | "appendArray", inputs: string[], rows: [{ id, label?, enabled?, priority?, cells: Record<factId, ConditionPredicate>, target?, output?, effects? }], defaultTarget?, defaultOutput?, defaultEffects? }\`. Omitted cells act as wildcard \`any\`.`,
    "- `compute`: `{ assignments: [{ id, key, expr: DerivedExpr }], next }`. `DerivedExpr` supports `fact`, `const`, `sum`, `weightedSum`, `clamp`, `coalesce`, `mapValue`, `dateDiff`, `dateAdd`, `nextWeekday`, and `dateBoundary`. `coalesce` supports `missing`, `nullish`, and `falsy` modes. `nextWeekday` accepts a fact, weekday (Sunday = 0), optional occurrence, inclusive, timezone, and endOfDay. `dateBoundary` accepts a fact, unit (week or month), boundary (start or end), optional timezone and weekStartsOn.",
    "- Branch rules, decision rows, transitions, and terminals accept an `outputExpressions` object keyed by outcome field. Branch, decision, and step defaults use `defaultOutputExpressions`. Use `truthy` and `falsy` for raw JavaScript truthiness and `isValid` to check a catalog fact's value type.",
    `- \`step\`: Interactive wait state \`{ screen?, transitions: [{ id, label?, event, when?, target, output?, effects? }], defaultOutput?, defaultEffects? }\`. Halts with \`status: "waiting_for_event"\` until resumed with \`currentState\` + \`event\`.`,
    "- `subflow`: Invokes a child flow `{ flowRef: { flowId, version?, pinnedLogicHash? }, inputMap?, outputRoutes: Record<exitPort, targetStateId>, defaultTarget?, stub? }`.",
    `- \`outcomeChain\`: Outcome derivation & promotion/override chain \`{ outcomeKey, initialOutcomeKey?, outcomes: [{ id, label?, description?, rank?, tone?, output?, outputExpressions?, effects?, target? }], initialSource?: "rules" | "existingOutcome", initialRules: [{ id, label?, enabled?, when, outcomeId, output?, outputExpressions?, effects? }], defaultOutcomeId, evaluationMode: "chained" | "staged", visitPolicy?: "noRevisit" | "allowRevisit", maxHops?, stages?: [{ id, label?, description? }], transitions: [{ id, label?, enabled?, from: string | string[] | "*", to, stage?, priority?, direction?: "promote" | "demote" | "lateral" | "override", onlyIfInitialIn?, when, output?, outputExpressions?, effects? }], outputRoutes?, next }\`.`,
    "- `terminal`: `{ exitPort, output?, effects? }`.",
    "",
    ...buildPatternRubricLines(),
    "",
    "### Minimal Canonical Example",
    "```json",
    JSON.stringify(
      {
        schemaVersion: LOGIC_SCHEMA_VERSION,
        id: "example-eligibility-flow",
        name: "Example Eligibility Flow",
        factCatalogVersion: config.catalog.version,
        timezone: config.catalog.defaultTimezone,
        interface: {
          inputs: [],
          exitPorts: {
            ELIGIBLE: { outputKeys: ["tier"] },
            INELIGIBLE: { outputKeys: ["reason"] },
          },
        },
        logic: {
          initialState: "check_eligibility",
          variables: { db: [], req: [] },
          states: {
            check_eligibility: {
              kind: "branch",
              rules: [
                {
                  id: "r_example",
                  when: { op: "eq", fact: "req.confirmed", value: true },
                  target: "eligible",
                },
              ],
              defaultTarget: "ineligible",
            },
            eligible: {
              kind: "terminal",
              exitPort: "ELIGIBLE",
              output: { tier: "standard" },
            },
            ineligible: {
              kind: "terminal",
              exitPort: "INELIGIBLE",
              output: { reason: "not_confirmed" },
            },
          },
        },
        ui: { positions: {} },
        contract: { logicHash: "auto", conformanceVectors: [] },
      },
      null,
      2,
    ),
    "```",
    "",
    "## 2. OpenAI Strict Format Option (`getOpenAiStrictJsonSchema`)",
    "",
    "When authoring inside OpenAI Strict Structured Outputs (`additionalProperties: false`, bounded depth, all keys required/nullable), emit the flat strict representation instead of `Record<string, ...>` maps:",
    ...buildStrictSchemaSummaryLines(),
    "- Key-value maps use arrays of pairs: `output` uses `[{ key, value }]` (scalar values), `outputRoutes` and `inputMap` use `[{ key, value }]` (string pairs), `flowRef` uses `{ flowId, version, pinnedLogicHash }`, and `decisionTable` `cells` use `[{ fact, predicate }]`.",
    `- Each \`rule\` uses \`{ id, label, combinator: "all" | "anyGroup", conditions: Predicate[], target }\`.`,
    "- Each `predicate` is a flat object requiring `op`, `fact`, `value`, `values` (for `in`/`notIn`), `min`, `max`, `unit`, `mode`, `date`, `timezone` (unused fields set to `null`).",
    "- The server validator normalizes this strict format into canonical `LogicDocument` (`schemaVersion: 1`).",
    "",
    ...buildDetailedFactSection(config.catalog),
    "## 4. Date & Timezone Rules",
    "",
    `- All evaluations run against an explicit \`clock: { nowIso, timezone }\` (defaults to document/catalog timezone \`${config.catalog.defaultTimezone}\`) — never wall-clock \`Date.now()\` nondeterminism.`,
    "- ISO-8601 timestamps with `Z` or explicit offset preserve their exact instant.",
    "- Naive timestamps (`YYYY-MM-DD HH:mm:ss`) and date-only strings (`YYYY-MM-DD`) are interpreted in the fact's `storedTimezone` (or catalog `defaultTimezone` when omitted).",
    `- \`relativeOffset\` evaluates signed difference \`clock.now - factValue\` in \`unit\` (\`"hours" | "days" | "calendarDays"\`):`,
    "  - Negative bounds (`min: -5, max: -3`): **countdown window** 3 to 5 units *before* the anchor date.",
    `  - Zero (\`min: 0, max: 0, unit: "calendarDays"\`): **same calendar day** as the anchor date in evaluation \`timezone\`.`,
    "  - Positive bounds (`min: 3, max: 5` or `min: 7, max: null`): **elapsed window** after the anchor date (`null` = open-ended).",
    `  - \`mode: "elapsed"\` rejects negative offsets (\`offset < 0\`).`,
    "- `onCalendarDate`, `beforeDate`, `afterDate`, and `dateBetween` accept explicit `YYYY-MM-DD` dates in `timezone`; omitting `fact` evaluates against `clock.nowIso`.",
    `- For \`in\` / \`notIn\`, use \`"${NOT_SET_SENTINEL}"\` to match missing/null values, and set \`missingPolicy\` (\`"failClosed"\` | \`"includeMissing"\`) on \`eq\` / \`neq\` / \`in\` / \`notIn\`.`,
    "",
    "## 5. Condition Operator & Combinator Reference",
    "",
  ];

  for (const entry of operators) {
    lines.push(
      `### \`${entry.op}\` (${entry.valueTypes.map((v) => `\`${v}\``).join(", ")})`,
    );
    lines.push(entry.description);
    lines.push("```json");
    lines.push(JSON.stringify(entry.example));
    lines.push("```");
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}
