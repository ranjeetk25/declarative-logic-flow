import { sha256Hex } from "./sha256";
import type { LogicGraph } from "./types";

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

/**
 * Compute the semantic logic checksum over `logic` ONLY (explicitly excluding
 * `ui` canvas coordinates and metadata so visual rearrangements never mutate
 * the behavioral contract hash).
 */
export function computeLogicHash(logic: LogicGraph): string {
  return `sha256:${sha256Hex(canonicalizeJson(logic))}`;
}
