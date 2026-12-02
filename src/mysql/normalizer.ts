import type { FactDef } from "../core/catalog";
import { parseToEpochMs } from "../core/dates";

export type CustomFactNormalizer = (rawValue: unknown) => unknown;

const MAX_JSON_UNWRAP_DEPTH = 4;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  if (
    Array.isArray(value) ||
    value instanceof Date ||
    value instanceof Uint8Array
  ) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isQuotedJsonString(text: string): boolean {
  return text.startsWith('"') && text.endsWith('"') && text.length >= 2;
}

function unwrapQuotedJsonString(value: unknown): unknown {
  let current: unknown = value;
  for (let depth = 0; depth < MAX_JSON_UNWRAP_DEPTH; depth++) {
    if (typeof current !== "string") return current;
    const trimmed = current.trim();
    if (!isQuotedJsonString(trimmed)) return current;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string" || parsed === null) {
        current = parsed;
        continue;
      }
      return current;
    } catch {
      return current;
    }
  }
  return current;
}

function isNullishValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" || trimmed.toLowerCase() === "null";
  }
  return false;
}

/**
 * Unwrap a polymorphic answer value stored as `{ answer, question }`,
 * JSON-encoded object/string, double-encoded JSON string, or bare scalar.
 * Plain objects without an `"answer"` key resolve to `null`.
 */
export function unwrapPolymorphicAnswer(rawValue: unknown): unknown {
  let current: unknown = rawValue;

  for (let depth = 0; depth < MAX_JSON_UNWRAP_DEPTH; depth++) {
    if (current === null || current === undefined) {
      return null;
    }

    if (typeof current === "string") {
      const trimmed = current.trim();
      if (trimmed.toLowerCase() === "null") {
        return null;
      }
      if (trimmed.startsWith("{") || isQuotedJsonString(trimmed)) {
        try {
          current = JSON.parse(trimmed);
          continue;
        } catch {
          return current;
        }
      }
      return current;
    }

    if (isPlainObject(current)) {
      if (!Object.hasOwn(current, "answer")) {
        return null;
      }
      current = current.answer;
      continue;
    }

    return current;
  }

  if (isPlainObject(current)) {
    return Object.hasOwn(current, "answer") ? (current.answer ?? null) : null;
  }
  return current ?? null;
}

function normalizeBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value === "bigint") {
    if (value === 1n) return true;
    if (value === 0n) return false;
    return null;
  }
  if (value instanceof Uint8Array) {
    if (value.length !== 1) return null;
    if (value[0] === 1) return true;
    if (value[0] === 0) return false;
    return null;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0") return false;
    return null;
  }
  return null;
}

function normalizeNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "bigint") {
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "" || trimmed.toLowerCase() === "null") {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeArrayItems(items: readonly unknown[]): string[] {
  const normalized: string[] = [];
  for (const item of items) {
    if (item === null || item === undefined) continue;
    if (typeof item === "string") {
      normalized.push(item);
    } else if (
      typeof item === "number" ||
      typeof item === "boolean" ||
      typeof item === "bigint"
    ) {
      normalized.push(String(item));
    } else {
      normalized.push(JSON.stringify(item));
    }
  }
  return normalized;
}

function normalizeStringArray(value: unknown): string[] | null {
  if (Array.isArray(value)) {
    return normalizeArrayItems(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "" || trimmed.toLowerCase() === "null") {
      return null;
    }
    if (trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return normalizeArrayItems(parsed);
        }
      } catch {
        return [value];
      }
    }
    return [value];
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return [String(value)];
  }
  return null;
}

function normalizeDate(value: unknown, timezone: string): string | null {
  const effectiveTimezone = timezone === "ISO" ? "UTC" : timezone;
  const epochMs = parseToEpochMs(value, effectiveTimezone);
  if (epochMs === null) return null;
  const date = new Date(epochMs);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeString(value: unknown): string | null {
  if (typeof value === "string") {
    return isNullishValue(value) ? null : value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : null;
  }
  if (typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return null;
}

/**
 * Normalize a raw SQL/JSON value into a deterministic JS primitive matching
 * the `FactDef`'s declared `valueType` and `extractorMode`.
 */
export function normalizeFactValue(
  rawValue: unknown,
  fact: FactDef,
  defaultTimezone = "UTC",
  customNormalizers?: Readonly<Record<string, CustomFactNormalizer>>,
): unknown {
  const custom = customNormalizers?.[fact.id];
  if (custom) {
    return custom(rawValue);
  }

  let value =
    fact.extractorMode === "polymorphicAnswerObject"
      ? unwrapPolymorphicAnswer(rawValue)
      : rawValue;

  value = unwrapQuotedJsonString(value);

  if (isNullishValue(value)) {
    return null;
  }

  switch (fact.valueType) {
    case "date":
      // The evaluator applies compatibility policies to the original string.
      // Converting it to ISO here would lose the source offset.
      if (fact.offsetPolicy === "ignore" || fact.offsetPolicy === "dayjs") {
        return value;
      }
      return normalizeDate(value, fact.storedTimezone ?? defaultTimezone);
    case "string[]":
      return normalizeStringArray(value);
    case "boolean":
      return normalizeBoolean(value);
    case "number":
      return normalizeNumber(value);
    case "string":
    case "enum":
      if (fact.extractorMode === "jsonArray") {
        return normalizeStringArray(value);
      }
      if (fact.extractorMode === "boolean") {
        return normalizeBoolean(value);
      }
      if (fact.extractorMode === "number") {
        return normalizeNumber(value);
      }
      return normalizeString(value);
  }
}
