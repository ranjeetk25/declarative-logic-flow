import { sha256Hex } from "./sha256";
import type { LogicDocument, LogicDocumentMeta, LogicGraph } from "./types";

/**
 * Canonicalize an arbitrary JSON-compatible value following RFC 8785 (JCS):
 * - Object keys sorted by UTF-16 code unit order (standard JS `<` comparison).
 * - Undefined object properties omitted (matching JSON.stringify).
 * - Non-finite numbers normalized to `null` (matching JSON.stringify).
 * - Zero insignificant whitespace.
 */
export function canonicalizeJson(value: unknown): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined ||
      typeof item === "function" ||
      typeof item === "symbol"
        ? "null"
        : canonicalizeJson(item),
    );
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const entries: string[] = [];
    for (const key of keys) {
      const prop = record[key];
      if (
        prop === undefined ||
        typeof prop === "function" ||
        typeof prop === "symbol"
      ) {
        continue;
      }
      entries.push(`${JSON.stringify(key)}:${canonicalizeJson(prop)}`);
    }
    return `{${entries.join(",")}}`;
  }
  return "null";
}

const FORBIDDEN_OBJECT_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * Return `true` when `key` is a dangerous JavaScript object prototype key
 * (`"__proto__"`, `"constructor"`, `"prototype"`) that must not be written dynamically.
 */
export function isForbiddenObjectKey(key: string): boolean {
  return FORBIDDEN_OBJECT_KEYS.has(key);
}

function stripAstMapMeta(prop: unknown): Record<string, unknown> {
  const mapSrc = prop as Record<string, unknown>;
  const mapOut: Record<string, unknown> = {};
  for (const mapKey of Object.keys(mapSrc)) {
    if (isForbiddenObjectKey(mapKey)) continue;
    mapOut[mapKey] = stripAstNodeMeta(mapSrc[mapKey]);
  }
  return mapOut;
}

function stripObjectMeta(
  value: unknown,
  nestedAstKeys?: ReadonlySet<string>,
  nestedMapOfAstKeys?: ReadonlySet<string>,
): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) =>
      stripObjectMeta(item, nestedAstKeys, nestedMapOfAstKeys),
    );
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (key === "meta" || isForbiddenObjectKey(key)) continue;
    const prop = src[key];
    if (nestedAstKeys?.has(key)) {
      out[key] = stripAstNodeMeta(prop);
    } else if (
      nestedMapOfAstKeys?.has(key) &&
      prop !== null &&
      typeof prop === "object" &&
      !Array.isArray(prop)
    ) {
      out[key] = stripAstMapMeta(prop);
    } else {
      out[key] = prop;
    }
  }
  return out;
}

function stripAstNodeMeta(node: unknown): unknown {
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.map((item) => stripAstNodeMeta(item));
  }
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (key === "meta" || isForbiddenObjectKey(key)) continue;
    const prop = src[key];
    if (key === "conditions" || key === "inputs" || key === "terms") {
      out[key] = Array.isArray(prop)
        ? prop.map((item) => stripAstNodeMeta(item))
        : prop;
    } else if (key === "condition" || key === "days" || key === "expr") {
      out[key] = stripAstNodeMeta(prop);
    } else {
      out[key] = prop;
    }
  }
  return out;
}

const AST_VALUE_KEYS = new Set(["when", "expr"]);
const AST_RECORD_KEYS = new Set([
  "cells",
  "outputExpressions",
  "defaultOutputExpressions",
]);

function stripRuleLikeMeta(item: unknown): unknown {
  if (item === null || typeof item !== "object" || Array.isArray(item)) {
    return item;
  }
  const src = item as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (key === "meta" || isForbiddenObjectKey(key)) continue;
    const prop = src[key];
    if (AST_VALUE_KEYS.has(key)) {
      out[key] = stripAstNodeMeta(prop);
    } else if (
      AST_RECORD_KEYS.has(key) &&
      prop !== null &&
      typeof prop === "object" &&
      !Array.isArray(prop)
    ) {
      out[key] = stripAstMapMeta(prop);
    } else if (
      (key === "effects" || key === "defaultEffects") &&
      Array.isArray(prop)
    ) {
      out[key] = prop.map((eff) => stripObjectMeta(eff));
    } else {
      out[key] = prop;
    }
  }
  return out;
}

function stripStateNodeMeta(state: unknown): unknown {
  if (state === null || typeof state !== "object" || Array.isArray(state)) {
    return state;
  }
  const src = state as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (key === "meta" || isForbiddenObjectKey(key)) continue;
    const prop = src[key];
    if (
      (key === "rules" ||
        key === "rows" ||
        key === "transitions" ||
        key === "assignments" ||
        key === "outcomes" ||
        key === "initialRules" ||
        key === "stages") &&
      Array.isArray(prop)
    ) {
      out[key] = prop.map((item) => stripRuleLikeMeta(item));
    } else if (
      (key === "effects" || key === "defaultEffects") &&
      Array.isArray(prop)
    ) {
      out[key] = prop.map((eff) => stripObjectMeta(eff));
    } else if (
      (key === "outputExpressions" || key === "defaultOutputExpressions") &&
      prop !== null &&
      typeof prop === "object" &&
      !Array.isArray(prop)
    ) {
      out[key] = stripAstMapMeta(prop);
    } else if (key === "flowRef" || key === "stub") {
      out[key] = stripObjectMeta(prop);
    } else {
      out[key] = prop;
    }
  }
  return out;
}

/**
 * Strip optional presentation-only `meta` fields from structural `LogicGraph`
 * objects while preserving user-defined dictionary map keys verbatim.
 */
export function stripLogicGraphMeta(logic: LogicGraph): unknown {
  if (logic === null || typeof logic !== "object") return logic;
  const src = logic as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (key === "meta" || isForbiddenObjectKey(key)) continue;
    const prop = src[key];
    if (
      key === "states" &&
      prop !== null &&
      typeof prop === "object" &&
      !Array.isArray(prop)
    ) {
      const statesSrc = prop as Record<string, unknown>;
      const statesOut: Record<string, unknown> = {};
      for (const stateId of Object.keys(statesSrc)) {
        if (isForbiddenObjectKey(stateId)) continue;
        statesOut[stateId] = stripStateNodeMeta(statesSrc[stateId]);
      }
      out.states = statesOut;
    } else {
      out[key] = prop;
    }
  }
  return out;
}

/**
 * Compute the semantic logic checksum over `logic` ONLY (explicitly excluding
 * `ui` canvas coordinates and presentation-only `meta` so visual or
 * source-reference annotations never mutate the behavioral contract hash).
 */
export function computeLogicHash(logic: LogicGraph): string {
  return `sha256:${sha256Hex(canonicalizeJson(stripLogicGraphMeta(logic)))}`;
}

/** Build approval metadata after the host has authorized the named approver. */
export function recordFlowApproval(
  doc: LogicDocument,
  approvedBy: string,
  approvedAt: string,
  catalogVersion?: string,
): LogicDocumentMeta {
  const actor = approvedBy.trim();
  const timestamp = new Date(approvedAt);
  if (!actor || !Number.isFinite(timestamp.getTime())) {
    throw new Error("Approval requires an approver and a valid timestamp.");
  }
  return {
    ...doc.meta,
    approvedBy: actor,
    approvedAt: timestamp.toISOString(),
    approvedLogicHash: computeLogicHash(doc.logic),
    approvedTimezone: doc.timezone ?? null,
    approvedCatalogVersion: catalogVersion,
  };
}
