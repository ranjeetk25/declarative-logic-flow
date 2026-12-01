/**
 * Domain-agnostic Fact Catalog & SafeJsonPath registry.
 *
 * Host applications declare their own tables, columns, JSON paths, and
 * value domains via `defineFactCatalog(...)`. Logic JSON references ONLY
 * semantic `factId`s (never raw SQL, tables, or JSON paths).
 */

import type { DateOffsetPolicy } from "./dates";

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

export function isSensitiveFact(fact?: FactDef): boolean {
  return (
    fact?.pii === true ||
    fact?.sensitivity === "pii" ||
    fact?.sensitivity === "secret"
  );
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
    facts[id] = {
      ...fact,
      id,
      jsonPath: validatedPath,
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
