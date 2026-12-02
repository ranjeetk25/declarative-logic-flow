/**
 * Domain-agnostic Fact Catalog & SafeJsonPath registry.
 *
 * Host applications declare their own tables, columns, JSON paths, and
 * value domains via `defineFactCatalog(...)`. Logic JSON references ONLY
 * semantic `factId`s (never raw SQL, tables, or JSON paths).
 */

import type { DateOffsetPolicy } from "./dates";
import type { ScalarPrimitive } from "./types";

export const SAFE_JSON_PATH_REGEX =
  /^\$(\.[a-zA-Z_][a-zA-Z0-9_]{0,63}|\[[0-9]{1,4}\]){1,10}$/;

declare const SAFE_JSON_PATH_BRAND: unique symbol;

/** Branded JSONPath validated against SAFE_JSON_PATH_REGEX. */
export type SafeJsonPath = string & { readonly [SAFE_JSON_PATH_BRAND]: true };

export type JsonPathSegment =
  | { kind: "key"; key: string }
  | { kind: "index"; index: number };

/** Validate and brand a literal MySQL JSONPath subset (`$.foo.bar[0]`). */
export function validateSafeJsonPath(path: string): SafeJsonPath {
  if (!SAFE_JSON_PATH_REGEX.test(path)) {
    throw new Error(
      `Unsafe or unsupported JSON path "${path}". Allowed syntax: $.key.nested[0] matching ${SAFE_JSON_PATH_REGEX.source}`,
    );
  }
  return path as SafeJsonPath;
}

/** Parse a validated SafeJsonPath into structured key/index segments. */
export function parseSafeJsonPathSegments(
  path: SafeJsonPath,
): JsonPathSegment[] {
  const segments: JsonPathSegment[] = [];
  let cursor = 1; // skip leading "$"
  while (cursor < path.length) {
    if (path[cursor] === ".") {
      cursor++;
      const end = path.slice(cursor).search(/[.[]/);
      const len = end === -1 ? path.length - cursor : end;
      segments.push({ kind: "key", key: path.slice(cursor, cursor + len) });
      cursor += len;
    } else if (path[cursor] === "[") {
      const close = path.indexOf("]", cursor);
      const idx = Number(path.slice(cursor + 1, close));
      segments.push({ kind: "index", index: idx });
      cursor = close + 1;
    } else {
      throw new Error(`Invalid character in SafeJsonPath at index ${cursor}`);
    }
  }
  return segments;
}

export type FactNamespace = "db" | "req" | "derived";

export type FactValueType =
  | "enum"
  | "string"
  | "number"
  | "boolean"
  | "date"
  | "string[]";

export type RowSelectionStrategy =
  | "singleByPk"
  | "latestByCompositeKey"
  | "settingsJson";

export type JsonExtractorMode =
  | "scalar"
  | "polymorphicAnswerObject"
  | "jsonArray"
  | "boolean"
  | "number";

export interface FactEnumOption {
  value: string;
  label: string;
  deprecated?: boolean;
}

export interface FactSourceDef {
  id: string;
  table: string;
  /** Primary key column name, or composite key columns in SQL table. */
  primaryKey: string;
  /** Entity key name passed at runtime (`entityIds[entityKey]`, e.g. `"profileId"`). */
  entityIdKey: string;
  /** Optional second filter column for composite lookups (e.g. `cohort_id`). */
  secondaryKeyColumn?: string;
  secondaryEntityIdKey?: string;
  rowStrategy: RowSelectionStrategy;
  /** Column ordered descending when `rowStrategy === "latestByCompositeKey"` (default `"id"`). */
  orderByColumn?: string;
}

export type FactAudience = "primary" | "legacy" | "diagnostic";

export const REDACTED_EXAMPLE_MASK = "[REDACTED]" as const;

export interface FactDef {
  /** Namespaced id, e.g. `"db.qualifier.counsellingTier"` or `"req.hasPaidBookingFee"`. */
  id: string;
  namespace: FactNamespace;
  label: string;
  description?: string;
  group?: string;
  valueType: FactValueType;
  /** Opt in to accepting finite numbers encoded as nonblank strings. */
  coercion?: "numericString";
  nullable?: boolean;
  allowedValues?: readonly FactEnumOption[];
  /** Optional example value(s) used to seed Playground scenarios. Masked when sensitive. */
  example?: ScalarPrimitive | readonly ScalarPrimitive[];
  /** Primary student/user-facing value, legacy compatibility value, or internal diagnostic field. */
  audience?: FactAudience;
  /** Plain-language explanation shown when `audience === "legacy"`. */
  legacyNote?: string;
  /** For `namespace === "db"`: source ID from `FactCatalog.sources`. */
  sourceId?: string;
  /** SQL column name (e.g., `"meta"`, `"status"`, `"qualifier_slot"`). */
  column?: string;
  /** Validated MySQL JSONPath when reading inside a JSON column. */
  jsonPath?: SafeJsonPath;
  /** How raw SQL/JSON values are normalized into clean JS primitives. */
  extractorMode?: JsonExtractorMode;
  /** Timezone of naive database timestamps (`"UTC"`, `"Asia/Kolkata"`, `"ISO"`). */
  storedTimezone?: string;
  /** How explicit offsets in stored ISO date strings are interpreted. */
  offsetPolicy?: DateOffsetPolicy;
  /** Mask this fact in diagnostic snapshots and traces. */
  pii?: boolean;
  sensitivity?: "public" | "internal" | "pii" | "secret";
  deprecated?: boolean;
}

export interface FactCatalog {
  version: string;
  defaultTimezone: string;
  sources: Readonly<Record<string, FactSourceDef>>;
  facts: Readonly<Record<string, FactDef>>;
}

export function isSensitiveFact(
  fact?: Pick<FactDef, "pii" | "sensitivity">,
): boolean {
  return (
    fact?.pii === true ||
    fact?.sensitivity === "pii" ||
    fact?.sensitivity === "secret"
  );
}

/** Mask `example` on sensitive facts so PII/secrets never leak into UI or serialized catalogs. */
export function redactFactDef(fact: FactDef): FactDef {
  if (!isSensitiveFact(fact) || fact.example === undefined) return fact;
  return { ...fact, example: REDACTED_EXAMPLE_MASK };
}

/** Return a copy of `catalog` with `example` masked on all sensitive facts. */
export function redactFactCatalog(catalog: FactCatalog): FactCatalog {
  let changed = false;
  const facts: Record<string, FactDef> = {};
  for (const [id, fact] of Object.entries(catalog.facts)) {
    const redacted = redactFactDef(fact);
    if (redacted !== fact) changed = true;
    facts[id] = redacted;
  }
  return changed ? { ...catalog, facts } : catalog;
}

export interface FactDefInput extends Omit<FactDef, "id" | "jsonPath"> {
  jsonPath?: string;
}

export interface FactCatalogInput {
  version: string;
  defaultTimezone?: string;
  sources: Record<string, Omit<FactSourceDef, "id">>;
  facts: Record<string, FactDefInput>;
}

const VALID_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;

function assertSqlIdentifier(name: string, kind: string): void {
  if (!VALID_IDENTIFIER.test(name)) {
    throw new Error(`Invalid SQL ${kind} identifier "${name}".`);
  }
}

/**
 * Define and validate a host project's `FactCatalog`. Ensures every DB fact
 * references a registered source, valid SQL identifiers, and a validated `SafeJsonPath`.
 */
export function defineFactCatalog(input: FactCatalogInput): FactCatalog {
  const sources: Record<string, FactSourceDef> = {};
  for (const [id, src] of Object.entries(input.sources)) {
    assertSqlIdentifier(src.table, "table");
    assertSqlIdentifier(src.primaryKey, "primaryKey");
    if (src.secondaryKeyColumn)
      assertSqlIdentifier(src.secondaryKeyColumn, "secondaryKeyColumn");
    if (src.orderByColumn)
      assertSqlIdentifier(src.orderByColumn, "orderByColumn");
    sources[id] = { id, ...src };
  }

  const facts: Record<string, FactDef> = {};
  for (const [id, fact] of Object.entries(input.facts)) {
    const prefix = `${fact.namespace}.`;
    if (!id.startsWith(prefix)) {
      throw new Error(
        `Fact "${id}" must start with its namespace prefix "${prefix}".`,
      );
    }
    if (
      fact.offsetPolicy !== undefined &&
      (fact.valueType !== "date" ||
        !["preserve", "ignore", "dayjs"].includes(fact.offsetPolicy))
    ) {
      throw new Error(
        `Fact "${id}" must declare a valid offsetPolicy on a date fact.`,
      );
    }
    if (fact.namespace === "db") {
      if (!fact.sourceId || !sources[fact.sourceId]) {
        throw new Error(
          `DB fact "${id}" references unknown sourceId "${fact.sourceId ?? ""}".`,
        );
      }
      if (!fact.column) {
        throw new Error(`DB fact "${id}" must specify a SQL column.`);
      }
      assertSqlIdentifier(fact.column, "column");
    }
    const validatedPath =
      fact.jsonPath !== undefined
        ? validateSafeJsonPath(fact.jsonPath)
        : undefined;
    const maskedExample =
      fact.example === undefined
        ? undefined
        : isSensitiveFact(fact)
          ? REDACTED_EXAMPLE_MASK
          : Array.isArray(fact.example)
            ? [...fact.example]
            : fact.example;
    facts[id] = {
      ...fact,
      id,
      jsonPath: validatedPath,
      ...(maskedExample !== undefined ? { example: maskedExample } : {}),
    };
  }

  return {
    version: input.version,
    defaultTimezone: input.defaultTimezone ?? "UTC",
    sources,
    facts,
  };
}

/** Extract the namespace prefix of a fact ID. */
export function factNamespaceOf(factId: string): FactNamespace | null {
  if (factId.startsWith("db.")) return "db";
  if (factId.startsWith("req.")) return "req";
  if (factId.startsWith("derived.")) return "derived";
  return null;
}

const KNOWN_NAMESPACE_PREFIX = /^(?:req|db|derived|settings)\./;

/**
 * Convert a raw camelCase, PascalCase, snake_case, kebab-case, or dotted
 * identifier into clean sentence-case text (e.g. `"req.qualifierSlotEndDate"` ->
 * `"Qualifier slot end date"`, `"counCfgFullFee"` -> `"Coun cfg full fee"`).
 */
export function humanizeIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(KNOWN_NAMESPACE_PREFIX, "");
  const spaced = stripped
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([a-zA-Z])([0-9]+)/g, "$1 $2")
    .replace(/([0-9]+)([a-zA-Z])/g, "$1 $2")
    .replace(/[._\-/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!spaced) return trimmed;
  const lower = spaced
    .toLowerCase()
    .replace(/\b(?:emi|id|url|gst)\b/g, (word) => word.toUpperCase());
  return `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
}

function isHumanReadableLabel(label: string, factId: string): boolean {
  const trimmed = label.trim();
  if (!trimmed) return false;
  if (trimmed.includes(" ")) return true;
  if (trimmed === factId) return false;
  const rawShort = factId.replace(KNOWN_NAMESPACE_PREFIX, "");
  if (
    trimmed === rawShort &&
    (/^[a-z]/.test(trimmed) ||
      /[._\-]/.test(trimmed) ||
      /[a-z][A-Z]|[A-Z]{2,}[a-z]|[a-zA-Z]\d|\d[a-zA-Z]/.test(trimmed))
  ) {
    return false;
  }
  if (!/^[A-Z]/.test(trimmed)) return false;
  if (/[._]/.test(trimmed)) return false;
  if (/[a-z][A-Z]|[A-Z]{2,}[a-z]/.test(trimmed)) return false;
  if (/^[A-Z0-9]{5,}$/.test(trimmed)) return false;
  return true;
}

/**
 * Return a clean human-readable label for `factId`. Uses `catalog.facts[factId]?.label`
 * when it is already a human phrase, or falls back to `humanizeIdentifier(...)` when
 * missing or set to a raw camelCase/dotted identifier.
 */
export function formatFactLabel(factId: string, catalog?: FactCatalog): string {
  const factDef =
    catalog && Object.hasOwn(catalog.facts, factId)
      ? catalog.facts[factId]
      : undefined;
  const rawLabel = factDef?.label?.trim();
  if (rawLabel && isHumanReadableLabel(rawLabel, factId)) {
    return rawLabel;
  }
  return humanizeIdentifier(rawLabel || factId);
}
