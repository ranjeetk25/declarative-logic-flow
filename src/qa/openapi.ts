import { isForbiddenObjectKey } from "../core/canonical";
import type { FactCatalog, FactDef } from "../core/catalog";
import { extractFactManifest } from "../core/manifest";
import type { LogicDocument } from "../core/types";
import type { QaExportOptions } from "./types";

function factDefToJsonSchema(
  factId: string,
  factDef: FactDef | undefined,
): Record<string, unknown> {
  if (!factDef) {
    return {
      description: `Unregistered fact "${factId}"`,
    };
  }

  const nullable = factDef.nullable === true;
  const schema: Record<string, unknown> = {};

  switch (factDef.valueType) {
    case "enum": {
      const enumValues = factDef.allowedValues?.map((opt) => opt.value) ?? [];
      schema.type = nullable ? ["string", "null"] : "string";
      if (enumValues.length > 0) {
        schema.enum = nullable ? [...enumValues, null] : enumValues;
      }
      break;
    }
    case "string":
      schema.type = nullable ? ["string", "null"] : "string";
      break;
    case "date":
      schema.type = nullable ? ["string", "null"] : "string";
      schema.format = "date-time";
      break;
    case "number":
      schema.type = nullable ? ["number", "null"] : "number";
      break;
    case "boolean":
      schema.type = nullable ? ["boolean", "null"] : "boolean";
      break;
    case "string[]":
      schema.type = nullable ? ["array", "null"] : "array";
      schema.items = { type: "string" };
      break;
  }

  if (factDef.label) {
    schema.title = factDef.label;
  }
  if (factDef.description || factDef.label) {
    schema.description = factDef.description ?? factDef.label;
  }
  if (factDef.deprecated) {
    schema.deprecated = true;
  }

  return schema;
}

function collectEntityIdKeys(
  dbFactIds: readonly string[],
  catalog: FactCatalog,
): string[] {
  const keys = new Set<string>();
  for (const factId of dbFactIds) {
    const def = catalog.facts[factId];
    if (!def?.sourceId) continue;
    const source = catalog.sources[def.sourceId];
    if (!source) continue;
    keys.add(source.entityIdKey);
    if (source.secondaryEntityIdKey) {
      keys.add(source.secondaryEntityIdKey);
    }
  }
  return [...keys].sort();
}

function inferJsonValueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "object":
      return "object";
    default:
      return "string";
  }
}

function recordOutputKeyType(
  target: Map<string, Set<string>>,
  key: string,
  type?: string,
): void {
  if (isForbiddenObjectKey(key)) return;
  let types = target.get(key);
  if (!types) {
    types = new Set<string>();
    target.set(key, types);
  }
  if (type !== undefined) {
    types.add(type);
  }
}

function recordOutputMap(
  target: Map<string, Set<string>>,
  output: Readonly<Record<string, unknown>> | undefined,
): void {
  if (!output) return;
  for (const [key, value] of Object.entries(output)) {
    recordOutputKeyType(
      target,
      key,
      value !== undefined ? inferJsonValueType(value) : undefined,
    );
  }
}

function collectOutcomeProperties(
  doc: LogicDocument,
): Record<string, Record<string, unknown>> {
  const keyTypes = new Map<string, Set<string>>();

  for (const portSpec of Object.values(doc.interface.exitPorts)) {
    if (!portSpec.outputKeys) continue;
    for (const key of portSpec.outputKeys) {
      recordOutputKeyType(keyTypes, key);
    }
  }

  for (const state of Object.values(doc.logic.states)) {
    switch (state.kind) {
      case "terminal":
        recordOutputMap(keyTypes, state.output);
        break;
      case "branch":
        for (const rule of state.rules) {
          recordOutputMap(keyTypes, rule.output);
        }
        recordOutputMap(keyTypes, state.defaultOutput);
        break;
      case "decisionTable":
        for (const row of state.rows) {
          recordOutputMap(keyTypes, row.output);
        }
        recordOutputMap(keyTypes, state.defaultOutput);
        break;
      case "step":
        for (const tr of state.transitions) {
          recordOutputMap(keyTypes, tr.output);
        }
        recordOutputMap(keyTypes, state.defaultOutput);
        break;
      case "outcomeChain":
        if (state.outcomeKey) {
          recordOutputKeyType(keyTypes, state.outcomeKey, "string");
        }
        if (state.initialOutcomeKey) {
          recordOutputKeyType(keyTypes, state.initialOutcomeKey, "string");
        }
        for (const outcome of state.outcomes) {
          recordOutputMap(keyTypes, outcome.output);
        }
        for (const rule of state.initialRules) {
          recordOutputMap(keyTypes, rule.output);
        }
        for (const tr of state.transitions) {
          recordOutputMap(keyTypes, tr.output);
        }
        break;
      case "compute":
      case "subflow":
        break;
    }
  }

  const properties: Record<string, Record<string, unknown>> = {};
  const sortedKeys = [...keyTypes.keys()].sort();
  for (const key of sortedKeys) {
    const types = [...(keyTypes.get(key) ?? [])].sort();
    if (types.length === 0) {
      properties[key] = {};
    } else if (types.length === 1) {
      properties[key] = { type: types[0] };
    } else {
      properties[key] = { type: types };
    }
  }
  return properties;
}

function collectExitPorts(doc: LogicDocument): string[] {
  const ports = new Set<string>(Object.keys(doc.interface.exitPorts));
  for (const state of Object.values(doc.logic.states)) {
    if (state.kind === "terminal") {
      ports.add(state.exitPort);
    }
  }
  return [...ports].sort();
}

function collectStepEvents(doc: LogicDocument): string[] {
  const events = new Set<string>();
  for (const state of Object.values(doc.logic.states)) {
    if (state.kind === "step") {
      for (const tr of state.transitions) {
        events.add(tr.event);
      }
    }
  }
  return [...events].sort();
}

function buildFactMapSchema(
  factIds: readonly string[],
  catalog: FactCatalog,
  description: string,
): Record<string, unknown> {
  const properties: Record<string, Record<string, unknown>> = {};
  for (const factId of factIds) {
    properties[factId] = factDefToJsonSchema(factId, catalog.facts[factId]);
  }
  return {
    type: "object",
    description,
    properties,
    additionalProperties: true,
  };
}

/**
 * Generate an OpenAPI 3.1.0 specification derived from the flow's static fact
 * manifest, exit ports, state graph, and host `FactCatalog`.
 */
export function generateOpenApiSpec(
  doc: LogicDocument,
  options: QaExportOptions,
): Record<string, unknown> {
  const manifest = extractFactManifest(doc, options.catalog);
  const entityIdKeys = collectEntityIdKeys(manifest.dbFactIds, options.catalog);
  const stateIds = Object.keys(doc.logic.states).sort();
  const exitPorts = collectExitPorts(doc);
  const stepEvents = collectStepEvents(doc);
  const outcomeProperties = collectOutcomeProperties(doc);
  const defaultTimezone =
    doc.timezone ?? options.catalog.defaultTimezone ?? "UTC";
  const baseUrl = (options.baseUrl ?? "http://localhost:3000").replace(
    /\/+$/,
    "",
  );

  const entityIdProperties: Record<string, Record<string, unknown>> = {};
  for (const key of entityIdKeys) {
    entityIdProperties[key] = { type: ["string", "integer"] };
  }

  return {
    openapi: "3.1.0",
    info: {
      title: `${doc.name} (${doc.id})`,
      version: String(doc.version ?? 1),
      description:
        doc.description ??
        `Executable decision flow "${doc.id}" (logicHash: ${doc.contract.logicHash}).`,
      "x-logic-flow": {
        flowId: doc.id,
        logicHash: doc.contract.logicHash,
        factCatalogVersion: doc.factCatalogVersion,
      },
    },
    servers: [{ url: baseUrl }],
    paths: {
      "/execute": {
        post: {
          operationId: `execute_${doc.id}`,
          summary: `Execute flow "${doc.id}" with Phase 3 side effects`,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ExecuteRequest" },
              },
            },
          },
          responses: {
            "200": {
              description: "Flow evaluation result",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/EvaluationResult" },
                },
              },
            },
            "400": {
              description: "Invalid request payload",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
            "403": {
              description: "Forbidden",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
          },
        },
      },
      "/dry-run": {
        post: {
          operationId: `dryRun_${doc.id}`,
          summary: `Dry-run flow "${doc.id}" without dispatching side effects`,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ExecuteRequest" },
              },
            },
          },
          responses: {
            "200": {
              description: "Pure evaluation result without side effects",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/EvaluationResult" },
                },
              },
            },
            "400": {
              description: "Invalid request payload",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
            "403": {
              description: "Forbidden",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
          },
        },
      },
      "/qa-pack": {
        get: {
          operationId: `getQaPack_${doc.id}`,
          summary: `Export QA automation pack for flow "${doc.id}"`,
          responses: {
            "200": {
              description: "QA Automation Pack bundle",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    additionalProperties: true,
                  },
                },
              },
            },
            "403": {
              description: "Forbidden",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        EntityIds: {
          type: "object",
          description:
            "Primary and secondary entity identifiers used to load DB facts.",
          properties: entityIdProperties,
          ...(entityIdKeys.length > 0 ? { required: entityIdKeys } : {}),
          additionalProperties: { type: ["string", "number"] },
        },
        ReqFacts: buildFactMapSchema(
          manifest.reqFactIds,
          options.catalog,
          "Request-scoped facts required by the flow.",
        ),
        DbFacts: buildFactMapSchema(
          manifest.dbFactIds,
          options.catalog,
          "Database-backed facts required by the flow (for overrideDbSnapshot).",
        ),
        ClockInput: {
          type: "object",
          properties: {
            nowIso: {
              type: "string",
              format: "date-time",
              description: "ISO-8601 instant used for all date evaluations.",
            },
            timezone: {
              type: "string",
              default: defaultTimezone,
              description:
                "IANA timezone for calendar-day & offset calculations.",
            },
          },
          required: ["nowIso"],
        },
        ExecuteRequest: {
          type: "object",
          properties: {
            entityIds: { $ref: "#/components/schemas/EntityIds" },
            req: { $ref: "#/components/schemas/ReqFacts" },
            clock: { $ref: "#/components/schemas/ClockInput" },
            currentState: {
              type: "string",
              ...(stateIds.length > 0 ? { enum: stateIds } : {}),
            },
            event: {
              type: "string",
              ...(stepEvents.length > 0 ? { examples: stepEvents } : {}),
            },
            dryRun: {
              type: "boolean",
              default: false,
            },
            overrideDbSnapshot: { $ref: "#/components/schemas/DbFacts" },
          },
        },
        EvaluationResult: {
          type: "object",
          required: [
            "status",
            "finalState",
            "exitPort",
            "outcome",
            "effects",
            "derivedValues",
            "trace",
          ],
          properties: {
            status: {
              type: "string",
              enum: ["completed", "waiting_for_event", "error"],
            },
            finalState: {
              type: "string",
              ...(stateIds.length > 0 ? { enum: stateIds } : {}),
            },
            exitPort: {
              type: ["string", "null"],
              ...(exitPorts.length > 0 ? { enum: [...exitPorts, null] } : {}),
            },
            outcome: {
              type: "object",
              properties: outcomeProperties,
              additionalProperties: true,
            },
            effects: {
              type: "array",
              items: {
                type: "object",
                required: ["type"],
                properties: {
                  type: { type: "string" },
                  key: { type: "string" },
                  value: {},
                  payload: {
                    type: "object",
                    additionalProperties: true,
                  },
                },
              },
            },
            derivedValues: {
              type: "object",
              additionalProperties: true,
            },
            trace: {
              type: "object",
              required: [
                "schemaVersion",
                "flowId",
                "logicHash",
                "clock",
                "visitedStates",
                "steps",
              ],
              properties: {
                schemaVersion: { type: "integer", const: 1 },
                flowId: { type: "string" },
                logicHash: { type: "string" },
                clock: {
                  type: "object",
                  required: ["nowIso", "timezone"],
                  properties: {
                    nowIso: { type: "string" },
                    timezone: { type: "string" },
                  },
                },
                visitedStates: {
                  type: "array",
                  items: { type: "string" },
                },
                steps: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: true,
                  },
                },
              },
            },
            error: { type: "string" },
          },
        },
        ErrorResponse: {
          type: "object",
          required: ["error"],
          properties: {
            error: { type: "string" },
          },
        },
      },
    },
  };
}
