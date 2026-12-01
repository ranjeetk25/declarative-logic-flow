import {
  type FactCatalog,
  type FactDef,
  type FactSourceDef,
  factNamespaceOf,
  validateSafeJsonPath,
} from "../core/catalog";
import { type LogicCause, LogicCauseError } from "../core/observability";
import type { FactLoadRequest, FactProvider } from "../core/ports";
import { type CustomFactNormalizer, normalizeFactValue } from "./normalizer";

export interface SqlQueryExecutor {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<T[]>;
}

export interface CreateMySqlAdapterOptions {
  client: SqlQueryExecutor | unknown;
  catalog: FactCatalog;
  customNormalizers?: Readonly<Record<string, CustomFactNormalizer>>;
}

export interface BuiltSourceSelectQuery {
  sql: string;
  params: unknown[];
  aliases: ReadonlyArray<{ alias: string; fact: FactDef }>;
}

interface MySqlExecuteCapable {
  execute(sql: string, params?: unknown[]): Promise<unknown>;
}

interface MySqlQueryCapable {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

const SAFE_SQL_IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;

/**
 * Explicitly validate a SQL identifier (table, column, primaryKey, alias)
 * independent of `defineFactCatalog` so unvalidated catalogs cannot inject SQL.
 */
export function assertSafeIdentifier(name: string, kind: string): string {
  if (typeof name !== "string" || !SAFE_SQL_IDENTIFIER_REGEX.test(name)) {
    throw new Error(`Invalid SQL ${kind} identifier "${String(name)}".`);
  }
  return name;
}

function quoteIdentifier(name: string, kind: string): string {
  return `\`${assertSafeIdentifier(name, kind)}\``;
}

function isPresentScalarId(value: unknown): value is string | number {
  if (typeof value === "string") {
    return value.trim() !== "";
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  return false;
}

function normalizePkValues(
  rawPk: unknown,
  source: FactSourceDef,
): Array<string | number> | null {
  if (rawPk === undefined || rawPk === null) return null;

  if (Array.isArray(rawPk)) {
    if (rawPk.length === 0) return null;
    const values: Array<string | number> = [];
    for (const item of rawPk) {
      if (!isPresentScalarId(item)) {
        throw new Error(
          `Source "${source.id}" received an invalid entityId element for "${source.entityIdKey}".`,
        );
      }
      values.push(item);
    }
    return values;
  }

  if (typeof rawPk === "string") {
    return rawPk.trim() === "" ? null : [rawPk];
  }
  if (typeof rawPk === "number") {
    return Number.isFinite(rawPk) ? [rawPk] : null;
  }

  throw new Error(
    `Source "${source.id}" received an invalid "${source.entityIdKey}" value.`,
  );
}

/**
 * Build a static-aliased MySQL 8 SELECT projection expression (`... AS \`f_i\``)
 * for a single DB fact, validating column identifier and SafeJsonPath(s).
 */
export function buildJsonExtractExpression(
  fact: FactDef,
  aliasIndex: number,
): string {
  if (!fact.column) {
    throw new Error(`DB fact "${fact.id}" must specify a SQL column.`);
  }
  const col = quoteIdentifier(fact.column, "column");
  const alias = quoteIdentifier(`f_${aliasIndex}`, "alias");

  if (fact.jsonPath === undefined) {
    if (
      fact.valueType === "date" &&
      (fact.storedTimezone !== undefined ||
        (fact.offsetPolicy !== undefined && fact.offsetPolicy !== "preserve"))
    ) {
      return `CAST(${col} AS CHAR) AS ${alias}`;
    }
    return `${col} AS ${alias}`;
  }

  const safePath = validateSafeJsonPath(fact.jsonPath);
  const extractExpr = `JSON_EXTRACT(${col}, '${safePath}')`;

  if (fact.extractorMode === "polymorphicAnswerObject") {
    const answerPath = validateSafeJsonPath(`${safePath}.answer`);
    const answerExtract = `JSON_EXTRACT(${col}, '${answerPath}')`;
    return `CASE JSON_TYPE(${extractExpr}) WHEN 'STRING' THEN JSON_UNQUOTE(${extractExpr}) WHEN 'OBJECT' THEN CASE JSON_TYPE(${answerExtract}) WHEN 'NULL' THEN NULL WHEN 'ARRAY' THEN ${answerExtract} ELSE JSON_UNQUOTE(${answerExtract}) END WHEN 'NULL' THEN NULL ELSE ${extractExpr} END AS ${alias}`;
  }

  if (fact.extractorMode === "jsonArray" || fact.valueType === "string[]") {
    return `CASE WHEN JSON_TYPE(${extractExpr}) = 'NULL' THEN NULL ELSE ${extractExpr} END AS ${alias}`;
  }

  return `CASE WHEN JSON_TYPE(${extractExpr}) = 'NULL' THEN NULL ELSE JSON_UNQUOTE(${extractExpr}) END AS ${alias}`;
}

function validateSecondaryKeyConfig(source: FactSourceDef): void {
  if (source.secondaryKeyColumn && !source.secondaryEntityIdKey) {
    throw new Error(
      `Source "${source.id}" configures secondaryKeyColumn "${source.secondaryKeyColumn}" without secondaryEntityIdKey.`,
    );
  }
  if (!source.secondaryKeyColumn && source.secondaryEntityIdKey) {
    throw new Error(
      `Source "${source.id}" configures secondaryEntityIdKey "${source.secondaryEntityIdKey}" without secondaryKeyColumn.`,
    );
  }
}

/**
 * Build one parameterized SELECT query for a group of DB facts sharing a source.
 * Returns `null` when required runtime `entityIds` are absent (skip query).
 */
export function buildSourceSelectQuery(
  source: FactSourceDef,
  facts: readonly FactDef[],
  entityIds: Readonly<Record<string, unknown>>,
): BuiltSourceSelectQuery | null {
  const table = quoteIdentifier(source.table, "table");
  const pkCol = quoteIdentifier(source.primaryKey, "primaryKey");
  const secCol =
    source.secondaryKeyColumn !== undefined
      ? quoteIdentifier(source.secondaryKeyColumn, "secondaryKeyColumn")
      : undefined;
  const orderCol =
    source.orderByColumn !== undefined
      ? quoteIdentifier(source.orderByColumn, "orderByColumn")
      : undefined;

  if (facts.length === 0) {
    return null;
  }

  const selectClauses: string[] = [];
  const aliases: Array<{ alias: string; fact: FactDef }> = [];
  for (const [idx, fact] of facts.entries()) {
    selectClauses.push(buildJsonExtractExpression(fact, idx));
    aliases.push({ alias: `f_${idx}`, fact });
  }
  const selectList = selectClauses.join(", ");

  switch (source.rowStrategy) {
    case "singleByPk": {
      const pkValues = normalizePkValues(entityIds[source.entityIdKey], source);
      if (!pkValues) return null;

      const placeholders = pkValues.map(() => "?").join(", ");
      const params: unknown[] = [...pkValues];
      let whereClause = `WHERE ${pkCol} IN (${placeholders})`;

      if (secCol && source.secondaryEntityIdKey) {
        const secVal = entityIds[source.secondaryEntityIdKey];
        if (isPresentScalarId(secVal)) {
          whereClause += ` AND ${secCol} = ?`;
          params.push(secVal);
        }
      }

      return {
        sql: `SELECT ${selectList} FROM ${table} ${whereClause}`,
        params,
        aliases,
      };
    }

    case "latestByCompositeKey": {
      validateSecondaryKeyConfig(source);

      const pkVal = entityIds[source.entityIdKey];
      if (!isPresentScalarId(pkVal)) {
        if (Array.isArray(pkVal)) {
          throw new Error(
            `Source "${source.id}" (latestByCompositeKey) requires a scalar "${source.entityIdKey}" value.`,
          );
        }
        return null;
      }

      const params: unknown[] = [pkVal];
      let whereClause = `WHERE ${pkCol} = ?`;

      if (secCol && source.secondaryEntityIdKey) {
        const secVal = entityIds[source.secondaryEntityIdKey];
        if (!isPresentScalarId(secVal)) {
          if (Array.isArray(secVal)) {
            throw new Error(
              `Source "${source.id}" (latestByCompositeKey) requires a scalar "${source.secondaryEntityIdKey}" value.`,
            );
          }
          return null;
        }
        whereClause += ` AND ${secCol} = ?`;
        params.push(secVal);
      }

      const effectiveOrderCol =
        orderCol ?? quoteIdentifier("id", "orderByColumn");
      return {
        sql: `SELECT ${selectList} FROM ${table} ${whereClause} ORDER BY ${effectiveOrderCol} DESC LIMIT 1`,
        params,
        aliases,
      };
    }

    case "settingsJson": {
      validateSecondaryKeyConfig(source);

      const params: unknown[] = [];
      let whereClause = "";
      const isGlobalLookup =
        source.entityIdKey === "" || source.entityIdKey === "*";

      if (!isGlobalLookup) {
        const pkVal = entityIds[source.entityIdKey];
        if (!isPresentScalarId(pkVal)) {
          if (Array.isArray(pkVal)) {
            throw new Error(
              `Source "${source.id}" (settingsJson) requires a scalar "${source.entityIdKey}" value.`,
            );
          }
          return null;
        }
        whereClause = `WHERE ${pkCol} = ?`;
        params.push(pkVal);

        if (secCol && source.secondaryEntityIdKey) {
          const secVal = entityIds[source.secondaryEntityIdKey];
          if (isPresentScalarId(secVal)) {
            whereClause += ` AND ${secCol} = ?`;
            params.push(secVal);
          }
        }
      }

      const parts = [`SELECT ${selectList} FROM ${table}`];
      if (whereClause) parts.push(whereClause);
      if (orderCol) parts.push(`ORDER BY ${orderCol} DESC`);
      parts.push("LIMIT 1");

      return {
        sql: parts.join(" "),
        params,
        aliases,
      };
    }

    default: {
      const strategy: never = source.rowStrategy;
      throw new Error(
        `Unsupported rowStrategy "${String(strategy)}" on source "${source.id}".`,
      );
    }
  }
}

function unwrapQueryRows(result: unknown): Record<string, unknown>[] {
  if (!Array.isArray(result)) {
    throw new Error("MySQL client returned an unexpected non-array result.");
  }
  // mysql2/promise `.execute()` and `.query()` return `[RowDataPacket[], FieldPacket[]]`.
  if (result.length >= 1 && Array.isArray(result[0])) {
    return result[0] as Record<string, unknown>[];
  }
  return result as Record<string, unknown>[];
}

async function runSqlQuery(
  client: unknown,
  sql: string,
  params: readonly unknown[],
): Promise<Record<string, unknown>[]> {
  if (typeof client !== "object" || client === null) {
    throw new Error(
      "MySQL client must be an object implementing execute(sql, params) or query(sql, params).",
    );
  }

  const mutableParams = [...params];
  const candidate = client as Partial<MySqlExecuteCapable & MySqlQueryCapable>;

  if (typeof candidate.execute === "function") {
    const raw = await (candidate as MySqlExecuteCapable).execute(
      sql,
      mutableParams,
    );
    return unwrapQueryRows(raw);
  }

  if (typeof candidate.query === "function") {
    const raw = await (candidate as MySqlQueryCapable).query(
      sql,
      mutableParams,
    );
    return unwrapQueryRows(raw);
  }

  throw new Error(
    "MySQL client must implement execute(sql, params) or query(sql, params).",
  );
}

function groupRequestedDbFacts(
  factIds: readonly string[],
  catalog: FactCatalog,
): Map<string, { source: FactSourceDef; facts: FactDef[] }> {
  const seen = new Set<string>();
  const grouped = new Map<
    string,
    { source: FactSourceDef; facts: FactDef[] }
  >();

  for (const factId of factIds) {
    if (factNamespaceOf(factId) !== "db") continue;
    if (seen.has(factId)) continue;
    seen.add(factId);

    const fact = catalog.facts[factId];
    if (!fact) {
      throw new Error(`Unknown DB fact "${factId}" in fact catalog.`);
    }
    if (fact.namespace !== "db") {
      throw new Error(
        `DB fact "${factId}" has mismatched namespace "${fact.namespace}".`,
      );
    }

    const sourceId = fact.sourceId;
    const source = sourceId ? catalog.sources[sourceId] : undefined;
    if (!sourceId || !source) {
      throw new Error(
        `DB fact "${factId}" references unknown sourceId "${sourceId ?? ""}".`,
      );
    }

    let bucket = grouped.get(sourceId);
    if (!bucket) {
      bucket = { source, facts: [] };
      grouped.set(sourceId, bucket);
    }
    bucket.facts.push(fact);
  }

  return grouped;
}

/**
 * Create a `FactProvider` backed by MySQL 8 JSON extraction queries.
 * Selects only the requested DB facts, batched into 1 query per `sourceId`.
 */
export function createMySqlJsonFactAdapter(
  options: CreateMySqlAdapterOptions,
): FactProvider {
  return {
    async loadFacts(
      request: FactLoadRequest,
    ): Promise<Record<string, unknown>> {
      const catalog = request.catalog ?? options.catalog;
      const grouped = groupRequestedDbFacts(request.factIds, catalog);
      if (grouped.size === 0) {
        return {};
      }

      const result: Record<string, unknown> = {};

      const attempts = await Promise.allSettled(
        Array.from(grouped.values(), async ({ source, facts }) => {
          if (request.signal?.aborted) return;
          const span = request.span?.start(`logic.source.${source.id}`, {
            factCount: facts.length,
          });
          try {
            const built = buildSourceSelectQuery(
              source,
              facts,
              request.entityIds,
            );
            const rows = built
              ? await runSqlQuery(options.client, built.sql, built.params)
              : [];
            const row = rows[0];
            if (request.signal?.aborted) {
              span?.end("timeout");
              return;
            }
            if (row && built) {
              for (const { alias, fact } of built.aliases) {
                result[fact.id] = normalizeFactValue(
                  row[alias],
                  fact,
                  catalog.defaultTimezone,
                  options.customNormalizers,
                );
              }
            } else {
              for (const fact of facts) result[fact.id] = null;
            }
            span?.end("ok", { queried: Boolean(built), rowHit: Boolean(row) });
          } catch {
            span?.end("error");
            throw new LogicCauseError({
              kind: "Defect",
              phase: "loadFacts",
              message: `Fact source "${source.id}" failed`,
            });
          }
        }),
      );
      const failures: LogicCause[] = attempts.flatMap((attempt) =>
        attempt.status === "rejected" &&
        attempt.reason instanceof LogicCauseError
          ? [attempt.reason.logicCause]
          : [],
      );
      if (failures.length) {
        throw new LogicCauseError(
          failures.length === 1 && failures[0]
            ? failures[0]
            : { kind: "Parallel", causes: failures },
        );
      }

      return result;
    },
  };
}
