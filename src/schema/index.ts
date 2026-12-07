import { z } from "zod";
import { logicDocumentBudgetError } from "../core/logicDocumentBudget";
import {
  type DerivedExpr,
  LOGIC_SCHEMA_VERSION,
  type LogicDocument,
} from "../core/types";

const BoundedDocumentInputSchema = z.unknown().superRefine((raw, ctx) => {
  const message = logicDocumentBudgetError(raw);
  if (message) ctx.addIssue({ code: "custom", message });
});

/** Check document size before recursive parsing, traversal, or hashing. */
export function assertBoundedLogicDocument(raw: unknown): void {
  BoundedDocumentInputSchema.parse(raw);
}

const ScalarPrimitiveSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);
const CalendarDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD calendar date");

export const ConditionPredicateSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("any"), fact: z.string().optional() }),
  z.object({ op: z.literal("isSet"), fact: z.string().min(1) }),
  z.object({
    op: z.enum(["truthy", "falsy", "isValid"]),
    fact: z.string().min(1),
  }),
  z.object({ op: z.literal("isNotSet"), fact: z.string().min(1) }),
  z.object({
    op: z.enum(["eq", "neq"]),
    fact: z.string().min(1),
    value: ScalarPrimitiveSchema,
    missingPolicy: z.enum(["failClosed", "includeMissing"]).optional(),
  }),
  z.object({
    op: z.enum(["in", "notIn"]),
    fact: z.string().min(1),
    value: z.array(ScalarPrimitiveSchema),
    missingPolicy: z.enum(["failClosed", "includeMissing"]).optional(),
  }),
  z.object({
    op: z.enum(["gt", "gte", "lt", "lte"]),
    fact: z.string().min(1),
    value: z.number(),
  }),
  z.object({
    op: z.literal("between"),
    fact: z.string().min(1),
    min: z.number(),
    max: z.number(),
    minInclusive: z.boolean().optional(),
    maxInclusive: z.boolean().optional(),
  }),
  z.object({
    op: z.enum(["contains", "notContains", "startsWith", "endsWith", "regex"]),
    fact: z.string().min(1),
    value: z.string(),
    ignoreCase: z.boolean().optional(),
  }),
  z.object({
    op: z.enum(["containsAny", "containsAll"]),
    fact: z.string().min(1),
    value: z.array(ScalarPrimitiveSchema),
  }),
  z.object({
    op: z.enum(["isEmpty", "isNotEmpty"]),
    fact: z.string().min(1),
  }),
  z.object({
    op: z.literal("relativeOffset"),
    fact: z.string().min(1),
    min: z.number().nullable(),
    max: z.number().nullable(),
    unit: z.enum(["hours", "days", "calendarDays"]),
    mode: z.enum(["window", "elapsed"]).optional(),
    timezone: z.string().optional(),
  }),
  z.object({
    op: z.enum(["onCalendarDate", "beforeDate", "afterDate"]),
    fact: z.string().optional(),
    date: CalendarDateSchema,
    timezone: z.string().optional(),
  }),
  z.object({
    op: z.literal("dateBetween"),
    fact: z.string().optional(),
    minDate: CalendarDateSchema,
    maxDate: CalendarDateSchema,
    timezone: z.string().optional(),
  }),
]);

export const ConditionNodeSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    ConditionPredicateSchema,
    z.object({
      op: z.enum(["all", "anyGroup"]),
      conditions: z.array(ConditionNodeSchema),
    }),
    z.object({
      op: z.literal("not"),
      condition: ConditionNodeSchema,
    }),
  ]),
);

export const DerivedExprSchema: z.ZodType<DerivedExpr> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("fact"), fact: z.string().min(1) }),
    z.object({ kind: z.literal("const"), value: ScalarPrimitiveSchema }),
    z.object({ kind: z.literal("sum"), inputs: z.array(DerivedExprSchema) }),
    z.object({
      kind: z.literal("weightedSum"),
      terms: z.array(
        z.object({
          fact: z.string().min(1),
          weight: z.number(),
          defaultValue: z.number().optional(),
        }),
      ),
    }),
    z.object({
      kind: z.literal("clamp"),
      expr: DerivedExprSchema,
      min: z.number(),
      max: z.number(),
    }),
    z.object({
      kind: z.literal("coalesce"),
      inputs: z.array(DerivedExprSchema),
      mode: z.enum(["missing", "nullish", "falsy"]).optional(),
    }),
    z.object({
      kind: z.literal("mapValue"),
      fact: z.string().min(1),
      mapping: z.record(z.string(), ScalarPrimitiveSchema),
      fallback: ScalarPrimitiveSchema.optional(),
    }),
    z.object({
      kind: z.literal("dateAdd"),
      fact: z.string().min(1),
      days: DerivedExprSchema,
      timezone: z.string().optional(),
      endOfDay: z.boolean().optional(),
      direction: z.union([z.literal(1), z.literal(-1)]).optional(),
    }),
    z.object({
      kind: z.literal("nextWeekday"),
      fact: z.string().min(1),
      weekday: z.number().int().min(0).max(6),
      occurrence: z.number().int().positive().optional(),
      inclusive: z.boolean().optional(),
      timezone: z.string().optional(),
      endOfDay: z.boolean().optional(),
    }),
    z.object({
      kind: z.literal("dateBoundary"),
      fact: z.string().min(1),
      unit: z.enum(["week", "month"]),
      boundary: z.enum(["start", "end"]),
      timezone: z.string().optional(),
      weekStartsOn: z.number().int().min(0).max(6).optional(),
    }),
    z.object({
      kind: z.literal("dateDiff"),
      fact: z.string().min(1),
      unit: z.enum(["hours", "days", "calendarDays"]),
      timezone: z.string().optional(),
    }),
  ]),
);

export const OutputExpressionsSchema = z.record(
  z.string().min(1),
  DerivedExprSchema,
);

export const DeclarativeEffectSchema = z.object({
  type: z.string().min(1),
  key: z.string().optional(),
  value: z.unknown().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

export const BranchStateNodeSchema = z.object({
  kind: z.literal("branch"),
  label: z.string().optional(),
  description: z.string().optional(),
  rules: z.array(
    z.object({
      id: z.string().min(1),
      label: z.string().optional(),
      enabled: z.boolean().optional(),
      when: ConditionNodeSchema,
      target: z.string().min(1),
      output: z.record(z.string(), z.unknown()).optional(),
      outputExpressions: z
        .record(z.string().min(1), DerivedExprSchema)
        .optional(),
      effects: z.array(DeclarativeEffectSchema).optional(),
    }),
  ),
  defaultTarget: z.string().min(1),
  defaultOutput: z.record(z.string(), z.unknown()).optional(),
  defaultOutputExpressions: z
    .record(z.string().min(1), DerivedExprSchema)
    .optional(),
  defaultEffects: z.array(DeclarativeEffectSchema).optional(),
});

export const DecisionTableStateNodeSchema = z.object({
  kind: z.literal("decisionTable"),
  label: z.string().optional(),
  description: z.string().optional(),
  hitPolicy: z.enum(["FIRST", "UNIQUE", "COLLECT", "PRIORITY"]),
  collectMode: z.enum(["overwrite", "sum", "appendArray"]).optional(),
  inputs: z.array(z.string().min(1)),
  rows: z.array(
    z.object({
      id: z.string().min(1),
      label: z.string().optional(),
      enabled: z.boolean().optional(),
      priority: z.number().optional(),
      cells: z.record(z.string(), ConditionPredicateSchema),
      target: z.string().optional(),
      output: z.record(z.string(), z.unknown()).optional(),
      outputExpressions: z
        .record(z.string().min(1), DerivedExprSchema)
        .optional(),
      effects: z.array(DeclarativeEffectSchema).optional(),
    }),
  ),
  defaultTarget: z.string().optional(),
  defaultOutput: z.record(z.string(), z.unknown()).optional(),
  defaultOutputExpressions: z
    .record(z.string().min(1), DerivedExprSchema)
    .optional(),
  defaultEffects: z.array(DeclarativeEffectSchema).optional(),
});

export const ComputeStateNodeSchema = z.object({
  kind: z.literal("compute"),
  label: z.string().optional(),
  description: z.string().optional(),
  assignments: z.array(
    z.object({
      id: z.string().min(1),
      key: z.string().min(1),
      expr: DerivedExprSchema,
    }),
  ),
  next: z.string().min(1),
});

export const StepStateNodeSchema = z.object({
  kind: z.literal("step"),
  label: z.string().optional(),
  description: z.string().optional(),
  screen: z.string().optional(),
  transitions: z.array(
    z.object({
      id: z.string().min(1),
      label: z.string().optional(),
      event: z.string().min(1),
      when: ConditionNodeSchema.optional(),
      target: z.string().min(1),
      output: z.record(z.string(), z.unknown()).optional(),
      outputExpressions: z
        .record(z.string().min(1), DerivedExprSchema)
        .optional(),
      effects: z.array(DeclarativeEffectSchema).optional(),
    }),
  ),
  defaultOutput: z.record(z.string(), z.unknown()).optional(),
  defaultOutputExpressions: z
    .record(z.string().min(1), DerivedExprSchema)
    .optional(),
  defaultEffects: z.array(DeclarativeEffectSchema).optional(),
});

export const SubflowStateNodeSchema = z.object({
  kind: z.literal("subflow"),
  label: z.string().optional(),
  description: z.string().optional(),
  flowRef: z.object({
    flowId: z.string().min(1),
    version: z.string().optional(),
    pinnedLogicHash: z.string().optional(),
  }),
  inputMap: z.record(z.string(), z.string()).optional(),
  isolateInputs: z.boolean().optional(),
  outputRoutes: z.record(z.string(), z.string()),
  defaultTarget: z.string().optional(),
  stub: z
    .object({
      enabled: z.boolean(),
      exitPort: z.string().min(1),
      outcome: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});

export const OutcomeToneSchema = z.enum([
  "neutral",
  "info",
  "success",
  "warning",
  "destructive",
]);

export const OutcomeTransitionDirectionSchema = z.enum([
  "promote",
  "demote",
  "lateral",
  "override",
]);

export const OutcomeDefSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  description: z.string().optional(),
  rank: z.number().optional(),
  tone: OutcomeToneSchema.optional(),
  output: z.record(z.string(), z.unknown()).optional(),
  outputExpressions: OutputExpressionsSchema.optional(),
  effects: z.array(DeclarativeEffectSchema).optional(),
  target: z.string().min(1).optional(),
});

export const OutcomeDerivationRuleSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  enabled: z.boolean().optional(),
  when: ConditionNodeSchema,
  outcomeId: z.string().min(1),
  output: z.record(z.string(), z.unknown()).optional(),
  outputExpressions: OutputExpressionsSchema.optional(),
  effects: z.array(DeclarativeEffectSchema).optional(),
});

export const OutcomeStageDefSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  description: z.string().optional(),
});

export const OutcomeTransitionSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  enabled: z.boolean().optional(),
  from: z.union([z.string().min(1), z.array(z.string().min(1))]),
  to: z.string().min(1),
  stage: z.string().min(1).optional(),
  priority: z.number().optional(),
  direction: OutcomeTransitionDirectionSchema.optional(),
  onlyIfInitialIn: z.array(z.string().min(1)).optional(),
  when: ConditionNodeSchema,
  output: z.record(z.string(), z.unknown()).optional(),
  outputExpressions: OutputExpressionsSchema.optional(),
  effects: z.array(DeclarativeEffectSchema).optional(),
});

export const OutcomeChainStateNodeSchema = z.object({
  kind: z.literal("outcomeChain"),
  label: z.string().optional(),
  description: z.string().optional(),
  outcomeKey: z.string().min(1),
  initialOutcomeKey: z.string().min(1).optional(),
  outcomes: z.array(OutcomeDefSchema),
  initialSource: z.enum(["rules", "existingOutcome"]).optional(),
  initialRules: z.array(OutcomeDerivationRuleSchema),
  defaultOutcomeId: z.string().min(1),
  evaluationMode: z.enum(["chained", "staged"]),
  visitPolicy: z.enum(["noRevisit", "allowRevisit"]).optional(),
  maxHops: z.number().int().positive().optional(),
  stages: z.array(OutcomeStageDefSchema).optional(),
  transitions: z.array(OutcomeTransitionSchema),
  outputRoutes: z.record(z.string(), z.string()).optional(),
  next: z.string().min(1),
});

export const TerminalStateNodeSchema = z.object({
  kind: z.literal("terminal"),
  label: z.string().optional(),
  description: z.string().optional(),
  exitPort: z.string().min(1),
  output: z.record(z.string(), z.unknown()).optional(),
  outputExpressions: z.record(z.string().min(1), DerivedExprSchema).optional(),
  effects: z.array(DeclarativeEffectSchema).optional(),
});

export const LogicStateNodeSchema = z.discriminatedUnion("kind", [
  BranchStateNodeSchema,
  DecisionTableStateNodeSchema,
  ComputeStateNodeSchema,
  StepStateNodeSchema,
  SubflowStateNodeSchema,
  OutcomeChainStateNodeSchema,
  TerminalStateNodeSchema,
]);

export const LogicGraphSchema = z.object({
  initialState: z.string().min(1),
  variables: z.object({
    db: z.array(z.string()),
    req: z.array(z.string()),
    derived: z.array(z.string()).optional(),
  }),
  states: z.record(z.string(), LogicStateNodeSchema),
});

export const ConformanceVectorSchema = z.object({
  id: z.string().min(1),
  description: z.string().optional(),
  snapshot: z.object({
    db: z.record(z.string(), z.unknown()),
    req: z.record(z.string(), z.unknown()),
  }),
  clock: z.object({
    nowIso: z.string().min(1),
    timezone: z.string().optional(),
  }),
  currentState: z.string().optional(),
  event: z.string().optional(),
  expected: z.object({
    status: z.enum(["completed", "waiting_for_event"]),
    finalState: z.string().min(1),
    exitPort: z.string().nullable(),
    outcome: z.record(z.string(), z.unknown()),
    matchedNodeIds: z.array(z.string()).optional(),
    matchedRuleIds: z.array(z.string()).optional(),
  }),
});

const LogicDocumentShape = z.object({
  schemaVersion: z.literal(LOGIC_SCHEMA_VERSION),
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  version: z.number().int().positive().optional(),
  factCatalogVersion: z.string().min(1),
  timezone: z.string().optional(),
  interface: z.object({
    inputs: z.array(z.string()),
    exitPorts: z.record(
      z.string(),
      z.object({
        description: z.string().optional(),
        outputKeys: z.array(z.string()).optional(),
      }),
    ),
  }),
  logic: LogicGraphSchema,
  ui: z.object({
    viewport: z
      .object({ x: z.number(), y: z.number(), zoom: z.number() })
      .optional(),
    positions: z.record(z.string(), z.object({ x: z.number(), y: z.number() })),
    collapsedGroups: z.array(z.string()).optional(),
    notes: z.record(z.string(), z.string()).optional(),
    preferredView: z.string().optional(),
    stateViews: z.record(z.string(), z.string()).optional(),
  }),
  contract: z.object({
    logicHash: z.string().min(1),
    conformanceVectors: z.array(ConformanceVectorSchema),
  }),
});

export const LogicDocumentSchema =
  BoundedDocumentInputSchema.pipe(LogicDocumentShape);

export const FactSnapshotSchema = z.object({
  db: z.record(z.string(), z.unknown()),
  req: z.record(z.string(), z.unknown()),
  derived: z.record(z.string(), z.unknown()).optional(),
});

/** Parse and validate an unknown value as a `LogicDocument`. */
export function parseLogicDocument(raw: unknown): LogicDocument {
  return LogicDocumentSchema.parse(raw) as unknown as LogicDocument;
}

/** Standard JSON Schema 2020-12 / Draft-07 representation (for Gemini `responseJsonSchema` & MCP). */
export function getStandardJsonSchema(): Record<string, unknown> {
  const { $schema, definitions, ...document } = z.toJSONSchema(
    LogicDocumentShape,
    {
      target: "draft-07",
    },
  );
  return {
    $schema,
    $ref: "#/definitions/LogicDocument",
    definitions: {
      ...(definitions as Record<string, unknown> | undefined),
      LogicDocument: document,
    },
  };
}

/**
 * Bounded-depth, strict OpenAI Structured Outputs schema (`additionalProperties: false`,
 * all fields required/nullable, array-of-pairs for maps) so ChatGPT / OpenAI API
 * `json_schema` strict mode compiles cleanly without exceeding nesting limits.
 */
export function getOpenAiStrictJsonSchema(): Record<string, unknown> {
  const kvPair = {
    type: "object",
    additionalProperties: false,
    required: ["key", "value"],
    properties: {
      key: { type: "string" },
      value: { type: ["string", "number", "boolean", "null"] },
    },
  };

  const stringKvPair = {
    type: "object",
    additionalProperties: false,
    required: ["key", "value"],
    properties: {
      key: { type: "string" },
      value: { type: "string" },
    },
  };

  const predicate = {
    type: "object",
    additionalProperties: false,
    required: [
      "op",
      "fact",
      "value",
      "values",
      "min",
      "max",
      "unit",
      "mode",
      "date",
      "timezone",
    ],
    properties: {
      op: {
        type: "string",
        enum: [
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
          "contains",
          "notContains",
          "relativeOffset",
          "onCalendarDate",
          "beforeDate",
          "afterDate",
        ],
      },
      fact: { type: ["string", "null"] },
      value: { type: ["string", "number", "boolean", "null"] },
      values: {
        type: ["array", "null"],
        items: { type: ["string", "number", "boolean", "null"] },
      },
      min: { type: ["number", "null"] },
      max: { type: ["number", "null"] },
      unit: {
        type: ["string", "null"],
        enum: ["hours", "days", "calendarDays", null],
      },
      mode: { type: ["string", "null"], enum: ["window", "elapsed", null] },
      date: { type: ["string", "null"] },
      timezone: { type: ["string", "null"] },
    },
  };

  return {
    type: "object",
    additionalProperties: false,
    required: [
      "id",
      "name",
      "description",
      "timezone",
      "initialState",
      "states",
    ],
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      description: { type: ["string", "null"] },
      timezone: { type: "string" },
      initialState: { type: "string" },
      states: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: [
            "id",
            "kind",
            "label",
            "hitPolicy",
            "collectMode",
            "inputs",
            "rows",
            "rules",
            "defaultTarget",
            "exitPort",
            "output",
            "flowRef",
            "outputRoutes",
            "inputMap",
            "outcomeKey",
            "defaultOutcomeId",
            "evaluationMode",
            "next",
            "outcomes",
            "initialRules",
            "stages",
            "transitions",
          ],
          properties: {
            id: { type: "string" },
            kind: {
              type: "string",
              enum: [
                "branch",
                "decisionTable",
                "terminal",
                "subflow",
                "outcomeChain",
              ],
            },
            label: { type: ["string", "null"] },
            hitPolicy: {
              type: ["string", "null"],
              enum: ["FIRST", "UNIQUE", "COLLECT", "PRIORITY", null],
            },
            collectMode: {
              type: ["string", "null"],
              enum: ["overwrite", "sum", "appendArray", null],
            },
            inputs: { type: ["array", "null"], items: { type: "string" } },
            rows: {
              type: ["array", "null"],
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "label", "cells", "target", "output"],
                properties: {
                  id: { type: "string" },
                  label: { type: ["string", "null"] },
                  cells: {
                    type: "array",
                    items: {
                      type: "object",
                      additionalProperties: false,
                      required: ["fact", "predicate"],
                      properties: {
                        fact: { type: "string" },
                        predicate,
                      },
                    },
                  },
                  target: { type: ["string", "null"] },
                  output: { type: ["array", "null"], items: kvPair },
                },
              },
            },
            rules: {
              type: ["array", "null"],
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "label", "combinator", "conditions", "target"],
                properties: {
                  id: { type: "string" },
                  label: { type: ["string", "null"] },
                  combinator: { type: "string", enum: ["all", "anyGroup"] },
                  conditions: { type: "array", items: predicate },
                  target: { type: "string" },
                },
              },
            },
            defaultTarget: { type: ["string", "null"] },
            exitPort: { type: ["string", "null"] },
            output: { type: ["array", "null"], items: kvPair },
            flowRef: {
              type: ["object", "null"],
              additionalProperties: false,
              required: ["flowId", "version", "pinnedLogicHash"],
              properties: {
                flowId: { type: "string" },
                version: { type: ["string", "null"] },
                pinnedLogicHash: { type: ["string", "null"] },
              },
            },
            outputRoutes: {
              type: ["array", "null"],
              items: stringKvPair,
            },
            inputMap: {
              type: ["array", "null"],
              items: stringKvPair,
            },
            outcomeKey: { type: ["string", "null"] },
            defaultOutcomeId: { type: ["string", "null"] },
            evaluationMode: {
              type: ["string", "null"],
              enum: ["chained", "staged", null],
            },
            next: { type: ["string", "null"] },
            outcomes: {
              type: ["array", "null"],
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "label", "rank", "tone", "output"],
                properties: {
                  id: { type: "string" },
                  label: { type: ["string", "null"] },
                  rank: { type: ["number", "null"] },
                  tone: {
                    type: ["string", "null"],
                    enum: [
                      "neutral",
                      "info",
                      "success",
                      "warning",
                      "destructive",
                      null,
                    ],
                  },
                  output: { type: ["array", "null"], items: kvPair },
                },
              },
            },
            initialRules: {
              type: ["array", "null"],
              items: {
                type: "object",
                additionalProperties: false,
                required: [
                  "id",
                  "label",
                  "combinator",
                  "conditions",
                  "outcomeId",
                  "output",
                ],
                properties: {
                  id: { type: "string" },
                  label: { type: ["string", "null"] },
                  combinator: { type: "string", enum: ["all", "anyGroup"] },
                  conditions: { type: "array", items: predicate },
                  outcomeId: { type: "string" },
                  output: { type: ["array", "null"], items: kvPair },
                },
              },
            },
            stages: {
              type: ["array", "null"],
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "label"],
                properties: {
                  id: { type: "string" },
                  label: { type: ["string", "null"] },
                },
              },
            },
            transitions: {
              type: ["array", "null"],
              items: {
                type: "object",
                additionalProperties: false,
                required: [
                  "id",
                  "label",
                  "from",
                  "to",
                  "stage",
                  "priority",
                  "combinator",
                  "conditions",
                  "output",
                ],
                properties: {
                  id: { type: "string" },
                  label: { type: ["string", "null"] },
                  from: { type: "array", items: { type: "string" } },
                  to: { type: "string" },
                  stage: { type: ["string", "null"] },
                  priority: { type: ["number", "null"] },
                  combinator: { type: "string", enum: ["all", "anyGroup"] },
                  conditions: { type: "array", items: predicate },
                  output: { type: ["array", "null"], items: kvPair },
                },
              },
            },
          },
        },
      },
    },
  };
}
