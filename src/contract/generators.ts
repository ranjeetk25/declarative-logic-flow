import {
  makeAsync as iterateCovertable,
  make as makeCovertable,
} from "covertable";
import * as fc from "fast-check";
import { canonicalizeJson, isForbiddenObjectKey } from "../core/canonical";
import {
  type FactCatalog,
  type FactDef,
  REDACTED_EXAMPLE_MASK,
  factNamespaceOf,
  isSensitiveFact,
} from "../core/catalog";
import {
  calendarDateToDayNumber,
  isValidTimezone,
  parseToEpochMs,
  toCalendarDateString,
} from "../core/dates";
import { evaluateCondition, evaluateFlow } from "../core/evaluator";
import { logicDocumentBudgetError } from "../core/logicDocumentBudget";
import {
  extractCompositeFactManifest,
  extractFactManifest,
} from "../core/manifest";
import { compileSafeRegex } from "../core/safeRegex";
import { resolveSubflowDocument } from "../core/subflow";
import {
  type ClockInput,
  type ConditionNode,
  type ConditionPredicate,
  type ConformanceVector,
  type DateOffsetUnit,
  type DerivedExpr,
  type EvaluationInput,
  type ExecutionTrace,
  type LogicDocument,
  NOT_SET_SENTINEL,
  type ScalarPrimitive,
} from "../core/types";
import { enumerateOutcomeChainTargets } from "./outcomeChainCoverage";
import {
  BulkGenerationLimitError,
  type BulkGeneratorOptions,
  type DomainConstraint,
  type GeneratedTestCase,
} from "./types";

export interface EvaluationSnapshot {
  db: Record<string, unknown>;
  req: Record<string, unknown>;
}

const DEFAULT_ANCHOR_NOW_ISO = "2026-11-25T12:00:00.000Z";
const DEFAULT_CARTESIAN_LIMIT = 1000;
const DEFAULT_FUZZ_SEED = 42;
const DEFAULT_FUZZ_COUNT = 30;
const MAX_BOUNDED_FACTS = 24;
const MAX_BOUNDED_DOMAIN_VALUES = 64;
const MAX_BOUNDED_AST_ENTRIES = 256;
const MAX_BOUNDED_PAIR_COMBINATIONS = 1_024;
const MAX_BOUNDED_OPTIONS_COUNT = 1_000;
const MAX_BOUNDED_CASES = 2_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

/**
 * Sentinel symbol indicating a fact key should be omitted completely from the
 * generated `db`/`req` snapshot (used to exercise missing-key fuzzing & `isNotSet`).
 */
export const OMITTED_FACT_SENTINEL: unique symbol = Symbol("OMITTED_FACT");

function checkGenerationBudget(
  bounded: boolean | undefined,
  count: number,
  max: number,
  label: string,
): void {
  if (bounded && count > max)
    throw new BulkGenerationLimitError(
      `Bulk generation exceeds the ${max} ${label} limit.`,
    );
}

interface ScannedPredicate {
  factId?: string;
  predicate: ConditionPredicate;
}

interface ScannedDateDiff {
  fact: string;
  unit: DateOffsetUnit;
  timezone?: string;
}

interface AstScanResult {
  predicates: ScannedPredicate[];
  dateDiffs: ScannedDateDiff[];
  mapValueLiterals: Map<string, string[]>;
}

function collectConditionPredicates(
  node: ConditionNode,
  out: ScannedPredicate[],
): void {
  if (node.op === "all" || node.op === "anyGroup") {
    for (const child of node.conditions) {
      collectConditionPredicates(child, out);
    }
    return;
  }
  if (node.op === "not") {
    collectConditionPredicates(node.condition, out);
    return;
  }
  out.push({ factId: node.fact, predicate: node });
}

function collectDerivedExpressions(
  expr: DerivedExpr,
  dateDiffs: ScannedDateDiff[],
  mapValueLiterals: Map<string, string[]>,
): void {
  switch (expr.kind) {
    case "dateDiff":
      dateDiffs.push({
        fact: expr.fact,
        unit: expr.unit,
        timezone: expr.timezone,
      });
      break;
    case "mapValue": {
      const existing = mapValueLiterals.get(expr.fact) ?? [];
      for (const key of Object.keys(expr.mapping)) {
        existing.push(key);
      }
      mapValueLiterals.set(expr.fact, existing);
      break;
    }
    case "sum":
    case "coalesce":
      for (const input of expr.inputs) {
        collectDerivedExpressions(input, dateDiffs, mapValueLiterals);
      }
      break;
    case "clamp":
      collectDerivedExpressions(expr.expr, dateDiffs, mapValueLiterals);
      break;
    case "fact":
    case "const":
    case "weightedSum":
      break;
  }
}

function scanDocumentAst(doc: LogicDocument): AstScanResult {
  const predicates: ScannedPredicate[] = [];
  const dateDiffs: ScannedDateDiff[] = [];
  const mapValueLiterals = new Map<string, string[]>();

  for (const state of Object.values(doc.logic.states)) {
    switch (state.kind) {
      case "branch":
        for (const rule of state.rules) {
          collectConditionPredicates(rule.when, predicates);
        }
        break;
      case "decisionTable":
        for (const row of state.rows) {
          for (const [colKey, cell] of Object.entries(row.cells)) {
            predicates.push({
              factId: cell.fact ?? colKey,
              predicate: cell,
            });
          }
        }
        break;
      case "compute":
        for (const assignment of state.assignments) {
          collectDerivedExpressions(
            assignment.expr,
            dateDiffs,
            mapValueLiterals,
          );
        }
        break;
      case "step":
        for (const tr of state.transitions) {
          if (tr.when) {
            collectConditionPredicates(tr.when, predicates);
          }
        }
        break;
      case "outcomeChain":
        for (const rule of state.initialRules) {
          collectConditionPredicates(rule.when, predicates);
        }
        for (const tr of state.transitions) {
          collectConditionPredicates(tr.when, predicates);
        }
        break;
      case "subflow":
      case "terminal":
        break;
    }
  }

  return { predicates, dateDiffs, mapValueLiterals };
}

function resolveAnchorClock(
  doc: LogicDocument,
  catalog: FactCatalog,
  options?: BulkGeneratorOptions,
): { nowIso: string; timezone: string; nowMs: number } {
  const nowIso = options?.anchorClock?.nowIso ?? DEFAULT_ANCHOR_NOW_ISO;
  const timezone =
    options?.anchorClock?.timezone ??
    doc.timezone ??
    catalog.defaultTimezone ??
    "UTC";
  const parsed = parseToEpochMs(nowIso, timezone);
  const nowMs =
    parsed ?? parseToEpochMs(DEFAULT_ANCHOR_NOW_ISO, "UTC") ?? Date.now();
  return { nowIso, timezone, nowMs };
}

function deduplicateValues(values: readonly unknown[]): unknown[] {
  const seen = new Set<string>();
  const result: unknown[] = [];
  for (const val of values) {
    const key =
      val === OMITTED_FACT_SENTINEL
        ? "__OMITTED_FACT_SENTINEL__"
        : canonicalizeJson(val);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(val);
    }
  }
  return result;
}

function addCalendarDays(dateStr: string, deltaDays: number): string | null {
  const dayNum = calendarDateToDayNumber(dateStr);
  if (dayNum === null) return null;
  const shifted = new Date((dayNum + deltaDays) * MS_PER_DAY);
  const y = String(shifted.getUTCFullYear()).padStart(4, "0");
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatNaiveWallClockInTimezone(
  epochMs: number,
  timezone: string,
): string {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(epochMs));
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const hourNum = Number(map.hour ?? "0");
  const hour = String(hourNum === 24 ? 0 : hourNum).padStart(2, "0");
  const year = map.year ?? "1970";
  const month = map.month ?? "01";
  const day = map.day ?? "01";
  const minute = map.minute ?? "00";
  const second = map.second ?? "00";
  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

function formatEpochForStoredTimezone(
  epochMs: number,
  storedTimezone?: string,
): string {
  // Naive wall-clock strings truncate sub-second ms in parseToEpochMs; preserve ISO when ms != 0.
  if (
    storedTimezone &&
    storedTimezone !== "ISO" &&
    storedTimezone !== "UTC" &&
    isValidTimezone(storedTimezone) &&
    epochMs % 1000 === 0
  ) {
    return formatNaiveWallClockInTimezone(epochMs, storedTimezone);
  }
  return new Date(epochMs).toISOString();
}

function computeAnchorEpochForOffset(
  nowMs: number,
  offset: number,
  unit: DateOffsetUnit,
  evalTimezone: string,
): number {
  if (unit === "hours") {
    return nowMs - offset * MS_PER_HOUR;
  }
  if (unit === "days") {
    return nowMs - offset * MS_PER_DAY;
  }
  // calendarDays: offset = nowDay - anchorDay  =>  anchorDay = nowDay - offset
  const nowCalStr = toCalendarDateString(nowMs, evalTimezone);
  const targetCalStr = addCalendarDays(nowCalStr, -offset);
  if (!targetCalStr) {
    return nowMs - offset * MS_PER_DAY;
  }
  const noonMs = parseToEpochMs(`${targetCalStr} 12:00:00`, evalTimezone);
  return noonMs ?? nowMs - offset * MS_PER_DAY;
}

function extractNumericBoundariesForFact(
  factId: string,
  predicates: readonly ScannedPredicate[],
): number[] {
  const nums: number[] = [];
  const pushBoundaryTriplet = (v: number) => {
    if (!Number.isFinite(v)) return;
    nums.push(v - 1, v, v + 1);
  };

  for (const item of predicates) {
    if (item.factId !== factId) continue;
    const p = item.predicate;
    switch (p.op) {
      case "eq":
      case "neq":
        if (typeof p.value === "number") pushBoundaryTriplet(p.value);
        break;
      case "in":
      case "notIn":
        for (const v of p.value) {
          if (typeof v === "number") pushBoundaryTriplet(v);
        }
        break;
      case "gt":
      case "gte":
      case "lt":
      case "lte":
        pushBoundaryTriplet(p.value);
        break;
      case "between":
        pushBoundaryTriplet(p.min);
        pushBoundaryTriplet(p.max);
        break;
      default:
        break;
    }
  }
  return nums;
}

function extractStringLiteralsForFact(
  factId: string,
  scan: AstScanResult,
): string[] {
  const strs: string[] = [];
  for (const item of scan.predicates) {
    if (item.factId !== factId) continue;
    const p = item.predicate;
    switch (p.op) {
      case "eq":
      case "neq":
        if (typeof p.value === "string" && p.value !== NOT_SET_SENTINEL) {
          strs.push(p.value);
        }
        break;
      case "in":
      case "notIn":
        for (const v of p.value) {
          if (typeof v === "string" && v !== NOT_SET_SENTINEL) {
            strs.push(v);
          }
        }
        break;
      case "contains":
      case "notContains":
      case "startsWith":
      case "endsWith":
      case "regex":
        strs.push(p.value);
        break;
      default:
        break;
    }
  }
  const mapLiterals = scan.mapValueLiterals.get(factId);
  if (mapLiterals) {
    strs.push(...mapLiterals);
  }
  return strs;
}

function extractStringArrayDomainForFact(
  factId: string,
  predicates: readonly ScannedPredicate[],
  nullable?: boolean,
): unknown[] {
  const itemSet = new Set<string>();
  const explicitArrays: unknown[] = [];

  for (const item of predicates) {
    if (item.factId !== factId) continue;
    const p = item.predicate;
    if (p.op === "containsAny" || p.op === "containsAll") {
      const items: string[] = [];
      for (const v of p.value) {
        if (typeof v === "string" && v !== NOT_SET_SENTINEL) {
          itemSet.add(v);
          items.push(v);
        }
      }
      if (items.length > 0) explicitArrays.push(items);
    } else if (
      (p.op === "eq" || p.op === "neq") &&
      typeof p.value === "string" &&
      p.value !== NOT_SET_SENTINEL
    ) {
      itemSet.add(p.value);
    } else if (p.op === "in" || p.op === "notIn") {
      for (const v of p.value) {
        if (typeof v === "string" && v !== NOT_SET_SENTINEL) {
          itemSet.add(v);
        }
      }
    }
  }

  const uniqueItems = [...itemSet];
  const domain: unknown[] = [[]];
  for (const single of uniqueItems) {
    domain.push([single]);
  }
  if (uniqueItems.length > 1) {
    domain.push(uniqueItems);
  }
  domain.push(...explicitArrays);
  if (uniqueItems.length === 0) {
    domain.push(["__unknown_item__"]);
  }
  if (nullable) {
    domain.push(null);
  }
  return deduplicateValues(domain);
}

function extractUnknownFactLiterals(
  factId: string,
  scan: AstScanResult,
): unknown[] {
  const literals: unknown[] = [];
  for (const item of scan.predicates) {
    if (item.factId !== factId) continue;
    const p = item.predicate;
    switch (p.op) {
      case "eq":
      case "neq":
        if (p.value !== NOT_SET_SENTINEL) literals.push(p.value);
        break;
      case "in":
      case "notIn":
        for (const v of p.value) {
          if (v !== NOT_SET_SENTINEL) literals.push(v);
        }
        break;
      case "gt":
      case "gte":
      case "lt":
      case "lte":
        literals.push(p.value - 1, p.value, p.value + 1);
        break;
      case "between":
        literals.push(p.min - 1, p.min, p.min + 1, p.max - 1, p.max, p.max + 1);
        break;
      case "contains":
      case "notContains":
      case "startsWith":
      case "endsWith":
      case "regex":
        literals.push(p.value, "");
        break;
      case "containsAny":
      case "containsAll": {
        const arr = p.value.filter((v) => v !== NOT_SET_SENTINEL);
        literals.push([], arr);
        break;
      }
      default:
        break;
    }
  }
  const mapLiterals = scan.mapValueLiterals.get(factId);
  if (mapLiterals) {
    literals.push(...mapLiterals);
  }
  const deduped = deduplicateValues(literals);
  return deduped.length > 0 ? deduped : [null, "unknown"];
}

function collectInputFactIds(
  doc: LogicDocument,
  catalog: FactCatalog,
): string[] {
  const manifest = extractFactManifest(doc, catalog);
  const factSet = new Set<string>([
    ...manifest.dbFactIds,
    ...manifest.reqFactIds,
    ...manifest.unknownFactIds.filter((id) => !id.startsWith("derived.")),
    ...doc.interface.inputs.filter((id) => !id.startsWith("derived.")),
  ]);
  return [...factSet].sort();
}

/**
 * Derive finite candidate domains for every input fact referenced by `doc`.
 */
export function buildCandidateDomains(
  doc: LogicDocument,
  catalog: FactCatalog,
  options?: BulkGeneratorOptions,
): Record<string, unknown[]> {
  if (options?.bounded) {
    const message = logicDocumentBudgetError(doc);
    if (message) throw new BulkGenerationLimitError(message);
  }
  const inputFactIds = collectInputFactIds(doc, catalog);
  checkGenerationBudget(
    options?.bounded,
    inputFactIds.length,
    MAX_BOUNDED_FACTS,
    "input facts",
  );
  const scan = scanDocumentAst(doc);
  checkGenerationBudget(
    options?.bounded,
    scan.predicates.length + scan.dateDiffs.length,
    MAX_BOUNDED_AST_ENTRIES,
    "predicates and date operations",
  );
  const anchor = resolveAnchorClock(doc, catalog, options);
  const domains: Record<string, unknown[]> = {};

  for (const factId of inputFactIds) {
    const override = options?.domainOverrides?.[factId];
    if (override && override.length > 0) {
      checkGenerationBudget(
        options?.bounded,
        override.length,
        MAX_BOUNDED_DOMAIN_VALUES,
        "values per input domain",
      );
      domains[factId] = deduplicateValues(override);
      continue;
    }

    const factDef: FactDef | undefined = catalog.facts[factId];
    if (!factDef) {
      domains[factId] = extractUnknownFactLiterals(factId, scan);
      continue;
    }

    switch (factDef.valueType) {
      case "boolean": {
        const vals: unknown[] = [true, false];
        if (factDef.nullable) vals.push(null);
        domains[factId] = vals;
        break;
      }
      case "enum": {
        checkGenerationBudget(
          options?.bounded,
          factDef.allowedValues?.length ?? 0,
          MAX_BOUNDED_DOMAIN_VALUES,
          "values per input domain",
        );
        const enumVals: unknown[] = (factDef.allowedValues ?? []).map(
          (v) => v.value,
        );
        if (enumVals.length === 0) {
          enumVals.push(
            ...extractStringLiteralsForFact(factId, scan),
            "__unknown_enum__",
          );
        }
        if (factDef.nullable) enumVals.push(null);
        domains[factId] = deduplicateValues(enumVals);
        break;
      }
      case "number": {
        const scannedNums = extractNumericBoundariesForFact(
          factId,
          scan.predicates,
        );
        const rawVals: unknown[] =
          scannedNums.length > 0 ? [...scannedNums, 0] : [0, 1, 50, 100];
        const deduped = deduplicateValues(rawVals).sort((a, b) =>
          typeof a === "number" && typeof b === "number" ? a - b : 0,
        );
        if (factDef.nullable) deduped.push(null);
        domains[factId] = deduplicateValues(deduped);
        break;
      }
      case "string": {
        const literals = extractStringLiteralsForFact(factId, scan);
        const vals: unknown[] = [...literals, "", "__unknown_string__"];
        if (factDef.nullable) vals.push(null);
        domains[factId] = deduplicateValues(vals);
        break;
      }
      case "date": {
        const offsets = [-5, -3, 0, 3, 5];
        const vals: unknown[] = offsets.map((d) =>
          new Date(anchor.nowMs + d * MS_PER_DAY).toISOString(),
        );
        for (const item of scan.predicates) {
          if (item.factId !== factId) continue;
          const p = item.predicate;
          if (
            p.op === "onCalendarDate" ||
            p.op === "beforeDate" ||
            p.op === "afterDate"
          ) {
            const evalTz = p.timezone ?? anchor.timezone;
            for (const delta of [-1, 0, 1]) {
              const shifted = addCalendarDays(p.date, delta);
              const ms = shifted
                ? parseToEpochMs(`${shifted} 12:00:00`, evalTz)
                : null;
              if (ms !== null) vals.push(new Date(ms).toISOString());
            }
          } else if (p.op === "dateBetween") {
            const evalTz = p.timezone ?? anchor.timezone;
            for (const baseDate of [p.minDate, p.maxDate]) {
              for (const delta of [-1, 0, 1]) {
                const shifted = addCalendarDays(baseDate, delta);
                const ms = shifted
                  ? parseToEpochMs(`${shifted} 12:00:00`, evalTz)
                  : null;
                if (ms !== null) vals.push(new Date(ms).toISOString());
              }
            }
          }
        }
        if (factDef.nullable) vals.push(null);
        domains[factId] = deduplicateValues(vals);
        break;
      }
      case "string[]": {
        domains[factId] = extractStringArrayDomainForFact(
          factId,
          scan.predicates,
          factDef.nullable,
        );
        break;
      }
    }
  }

  for (const domain of Object.values(domains)) {
    checkGenerationBudget(
      options?.bounded,
      domain.length,
      MAX_BOUNDED_DOMAIN_VALUES,
      "values per input domain",
    );
  }
  return domains;
}

/**
 * Split a flat `{ [factId]: value }` map into `{ db, req }` snapshot buckets.
 * Keys equal to `OMITTED_FACT_SENTINEL` are omitted from both buckets.
 */
export function splitFlatFactsToSnapshot(
  flat: Readonly<Record<string, unknown>>,
): { db: Record<string, unknown>; req: Record<string, unknown> } {
  const db: Record<string, unknown> = {};
  const req: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(flat)) {
    if (isForbiddenObjectKey(key) || value === OMITTED_FACT_SENTINEL) {
      continue;
    }
    if (key.startsWith("db.")) {
      db[key] = value;
    } else {
      req[key] = value;
    }
  }
  return { db, req };
}

function stripOmittedSentinels(
  flat: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(flat)) {
    if (!isForbiddenObjectKey(key) && value !== OMITTED_FACT_SENTINEL) {
      clean[key] = value;
    }
  }
  return clean;
}

function passesConstraints(
  flat: Readonly<Record<string, unknown>>,
  constraints?: readonly DomainConstraint[],
): boolean {
  if (!constraints || constraints.length === 0) return true;
  const clean = stripOmittedSentinels(flat);
  for (const constraint of constraints) {
    try {
      if (!constraint.predicate(clean)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function computeDomainProduct(
  factIds: readonly string[],
  domains: Readonly<Record<string, readonly unknown[]>>,
  stopAbove: number,
): number {
  let product = 1;
  for (const id of factIds) {
    const size = domains[id]?.length ?? 1;
    product *= size;
    if (product > stopAbove) {
      return product;
    }
  }
  return product;
}

function* iterateCartesian(
  factIds: readonly string[],
  domains: Readonly<Record<string, readonly unknown[]>>,
): Generator<Record<string, unknown>> {
  if (factIds.length === 0) {
    yield {};
    return;
  }

  const indices = new Array<number>(factIds.length).fill(0);
  const lengths = factIds.map((id) => domains[id]?.length ?? 0);
  if (lengths.some((len) => len === 0)) {
    return;
  }

  while (true) {
    const row: Record<string, unknown> = {};
    for (let i = 0; i < factIds.length; i++) {
      const id = factIds[i];
      const idx = indices[i] ?? 0;
      if (id !== undefined) {
        row[id] = domains[id]?.[idx];
      }
    }
    yield row;

    let pos = factIds.length - 1;
    while (pos >= 0) {
      const nextIdx = (indices[pos] ?? 0) + 1;
      const maxLen = lengths[pos] ?? 0;
      if (nextIdx < maxLen) {
        indices[pos] = nextIdx;
        break;
      }
      indices[pos] = 0;
      pos--;
    }
    if (pos < 0) break;
  }
}

function generateCartesianRows(
  factIds: readonly string[],
  domains: Readonly<Record<string, readonly unknown[]>>,
  cartesianLimit: number,
  constraints?: readonly DomainConstraint[],
): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  const product = computeDomainProduct(factIds, domains, cartesianLimit);
  const maxInspected =
    product <= cartesianLimit ? product : cartesianLimit * 20;

  let inspected = 0;
  for (const row of iterateCartesian(factIds, domains)) {
    inspected++;
    if (passesConstraints(row, constraints)) {
      rows.push(row);
      if (rows.length >= cartesianLimit) {
        break;
      }
    }
    if (inspected >= maxInspected) {
      break;
    }
  }
  return rows;
}

function generatePairwiseRows(
  factIds: readonly string[],
  domains: Readonly<Record<string, readonly unknown[]>>,
  constraints?: readonly DomainConstraint[],
  bounded?: boolean,
): Record<string, unknown>[] {
  if (factIds.length === 0) {
    const empty: Record<string, unknown> = {};
    return passesConstraints(empty, constraints) ? [empty] : [];
  }

  if (factIds.length === 1) {
    const singleFact = factIds[0];
    if (singleFact === undefined) return [];
    const values = domains[singleFact] ?? [];
    const rows: Record<string, unknown>[] = [];
    for (const val of values) {
      const row: Record<string, unknown> = { [singleFact]: val };
      if (passesConstraints(row, constraints)) {
        rows.push(row);
      }
    }
    return rows;
  }

  const factors: Record<string, unknown[]> = {};
  let values = 0;
  let pairs = 0;
  for (const id of factIds) {
    const domain = domains[id];
    const effectiveDomain = domain && domain.length > 0 ? [...domain] : [null];
    pairs += values * effectiveDomain.length;
    values += effectiveDomain.length;
    checkGenerationBudget(
      bounded,
      pairs,
      MAX_BOUNDED_PAIR_COMBINATIONS,
      "pairwise combinations",
    );
    factors[id] = effectiveDomain;
  }

  const hasConstraints = Boolean(constraints && constraints.length > 0);
  const pairwiseOptions = {
    postFilter: hasConstraints
      ? (row: Record<string, unknown>) => {
          for (const id of factIds) {
            if (!Object.prototype.hasOwnProperty.call(row, id)) {
              return true;
            }
          }
          return passesConstraints(row, constraints);
        }
      : undefined,
  };
  if (bounded) {
    const rows: Record<string, unknown>[] = [];
    let generated = 0;
    for (const row of iterateCovertable(factors, pairwiseOptions)) {
      checkGenerationBudget(
        true,
        ++generated,
        MAX_BOUNDED_CASES,
        "pairwise cases",
      );
      if (passesConstraints(row, constraints)) rows.push(row);
    }
    return rows;
  }

  return makeCovertable(factors, pairwiseOptions).filter((row) =>
    passesConstraints(row, constraints),
  );
}

/** Generate valid and malformed values, including the omitted-fact sentinel. */
export function buildCatalogFactArbitrary(
  factDef?: FactDef,
  candidates: readonly unknown[] = [],
): fc.Arbitrary<unknown> {
  const baseChoices: fc.Arbitrary<unknown>[] = [
    fc.constant(OMITTED_FACT_SENTINEL),
    fc.constant(null),
    fc.constant(""),
    fc.record({ answer: fc.string(), question: fc.string() }),
    fc.string(),
    fc.oneof(
      fc.integer({ min: -1000, max: 1000 }),
      fc.double({
        min: -1000,
        max: 1000,
        noNaN: true,
        noDefaultInfinity: true,
      }),
    ),
    fc.boolean(),
    fc.array(fc.string(), { maxLength: 4 }),
  ];

  if (factDef?.valueType === "enum" && factDef.allowedValues?.length) {
    const enumVals = factDef.allowedValues.map((v) => v.value);
    baseChoices.push(fc.constantFrom(...enumVals));
  } else if (factDef?.valueType === "date") {
    baseChoices.push(
      fc
        .date({
          min: new Date("2020-01-01T00:00:00.000Z"),
          max: new Date("2030-12-31T23:59:59.999Z"),
          noInvalidDate: true,
        })
        .map((d) => d.toISOString()),
    );
  }

  if (candidates.length > 0) {
    baseChoices.push(fc.constantFrom(...candidates));
  }
  return fc.oneof(...baseChoices);
}

/** Generate shrinking snapshots using catalog types and flow-specific boundaries. */
export function buildCatalogSnapshotArbitrary(
  document: LogicDocument,
  catalog: FactCatalog,
  options?: Pick<
    BulkGeneratorOptions,
    "anchorClock" | "bounded" | "domainOverrides"
  >,
): fc.Arbitrary<EvaluationInput["snapshot"]> {
  const domains = buildCandidateDomains(document, catalog, options);
  const shape = Object.fromEntries(
    Object.entries(domains).map(([id, values]) => [
      id,
      buildCatalogFactArbitrary(catalog.facts[id], values),
    ]),
  );
  return fc.record(shape).map(splitFlatFactsToSnapshot);
}

function generateFuzzRows(
  factIds: readonly string[],
  catalog: FactCatalog,
  options?: BulkGeneratorOptions,
): Record<string, unknown>[] {
  const seed = options?.fuzzSeed ?? DEFAULT_FUZZ_SEED;
  const numRuns = options?.fuzzCount ?? DEFAULT_FUZZ_COUNT;
  if (numRuns <= 0) return [];

  if (factIds.length === 0) {
    const empty: Record<string, unknown> = {};
    return passesConstraints(empty, options?.constraints) ? [empty] : [];
  }

  const shape: Record<string, fc.Arbitrary<unknown>> = {};
  for (const id of factIds) {
    shape[id] = buildCatalogFactArbitrary(catalog.facts[id]);
  }

  const samples = fc.sample(fc.record(shape), { seed, numRuns });
  return samples.filter((row) => passesConstraints(row, options?.constraints));
}

function pickBaselineFlatFacts(
  factIds: readonly string[],
  domains: Readonly<Record<string, readonly unknown[]>>,
  constraints?: readonly DomainConstraint[],
): Record<string, unknown> {
  const baseline: Record<string, unknown> = {};
  for (const id of factIds) {
    const vals = domains[id] ?? [];
    const preferred = vals.find(
      (v) => v !== null && v !== "" && v !== "__unknown_string__",
    );
    baseline[id] = preferred !== undefined ? preferred : vals[0];
  }

  if (passesConstraints(baseline, constraints)) {
    return baseline;
  }

  let probed = 0;
  for (const candidate of iterateCartesian(factIds, domains)) {
    probed++;
    if (passesConstraints(candidate, constraints)) {
      return candidate;
    }
    if (probed >= 250) {
      break;
    }
  }
  return baseline;
}

/**
 * Generate date-boundary test cases for `relativeOffset`, `dateDiff`,
 * `onCalendarDate`, `beforeDate`, `afterDate`, and `dateBetween` AST nodes.
 */
export function generateDateBoundaryTestCases(
  doc: LogicDocument,
  catalog: FactCatalog,
  options?: BulkGeneratorOptions,
): GeneratedTestCase[] {
  const domains = buildCandidateDomains(doc, catalog, options);
  const inputFactIds = collectInputFactIds(doc, catalog);
  const baseline = pickBaselineFlatFacts(
    inputFactIds,
    domains,
    options?.constraints,
  );
  const scan = scanDocumentAst(doc);
  const anchor = resolveAnchorClock(doc, catalog, options);
  const baseClock: ClockInput = {
    nowIso: anchor.nowIso,
    timezone: anchor.timezone,
  };

  const cases: GeneratedTestCase[] = [];
  const seenSignatures = new Set<string>();
  let seq = 1;
  let attempts = 0;

  const pushDateCase = (
    flat: Record<string, unknown>,
    clock: ClockInput,
    description: string,
  ) => {
    checkGenerationBudget(
      options?.bounded,
      ++attempts,
      MAX_BOUNDED_CASES,
      "date cases",
    );
    if (!passesConstraints(flat, options?.constraints)) return;
    const snapshot = splitFlatFactsToSnapshot(flat);
    const sig = canonicalizeJson({ snapshot, clock });
    if (seenSignatures.has(sig)) return;
    seenSignatures.add(sig);
    cases.push({
      id: `dateBoundary-${seq++}`,
      source: "dateBoundary",
      description,
      snapshot,
      clock,
    });
  };

  const emitRelativeOffsetCases = (
    factId: string,
    unit: DateOffsetUnit,
    evalTimezone: string,
    offsets: ReadonlySet<number>,
  ) => {
    const sortedOffsets = [...offsets].sort((a, b) => a - b);
    for (const offset of sortedOffsets) {
      const anchorMs = computeAnchorEpochForOffset(
        anchor.nowMs,
        offset,
        unit,
        evalTimezone,
      );
      const formatted = formatDateBoundaryInput(anchorMs, factId);
      const flat: Record<string, unknown> = {
        ...baseline,
        [factId]: formatted,
      };
      pushDateCase(
        flat,
        baseClock,
        `dateBoundary: ${factId} offset=${offset} ${unit} (${evalTimezone})`,
      );
    }
  };

  function formatDateBoundaryInput(epochMs: number, factId: string) {
    const fact = catalog.facts[factId];
    if (fact?.offsetPolicy === "dayjs" || fact?.offsetPolicy === "ignore") {
      return epochMs;
    }
    return formatEpochForStoredTimezone(
      epochMs,
      fact?.storedTimezone ?? catalog.defaultTimezone,
    );
  }

  for (const item of scan.predicates) {
    const p = item.predicate;
    if (p.op === "relativeOffset") {
      const offsets = new Set<number>([-5, -3, 0, 3, 5]);
      if (p.min !== null) {
        offsets.add(p.min - 1);
        offsets.add(p.min);
        offsets.add(p.min + 1);
      }
      if (p.max !== null) {
        offsets.add(p.max - 1);
        offsets.add(p.max);
        offsets.add(p.max + 1);
      }
      const elapsedN = p.min ?? p.max ?? 7;
      offsets.add(-1);
      offsets.add(0);
      offsets.add(elapsedN - 1);
      offsets.add(elapsedN);
      offsets.add(elapsedN + 1);

      const factId = item.factId ?? p.fact;
      if (!factId.startsWith("derived.")) {
        emitRelativeOffsetCases(
          factId,
          p.unit,
          p.timezone ?? anchor.timezone,
          offsets,
        );
      }
    } else if (
      p.op === "onCalendarDate" ||
      p.op === "beforeDate" ||
      p.op === "afterDate"
    ) {
      const evalTimezone = p.timezone ?? anchor.timezone;
      const targetFact = item.factId ?? p.fact;
      for (const delta of [-1, 0, 1]) {
        const shiftedDate = addCalendarDays(p.date, delta);
        if (!shiftedDate) continue;
        const targetMs = parseToEpochMs(
          `${shiftedDate} 12:00:00`,
          evalTimezone,
        );
        if (targetMs === null) continue;

        if (targetFact && !targetFact.startsWith("derived.")) {
          const formatted = formatDateBoundaryInput(targetMs, targetFact);
          pushDateCase(
            { ...baseline, [targetFact]: formatted },
            baseClock,
            `dateBoundary: ${p.op} ${targetFact}=${shiftedDate} (${evalTimezone})`,
          );
        } else {
          pushDateCase(
            { ...baseline },
            {
              nowIso: new Date(targetMs).toISOString(),
              timezone: anchor.timezone,
            },
            `dateBoundary: ${p.op} clock=${shiftedDate} (${evalTimezone})`,
          );
        }
      }
    } else if (p.op === "dateBetween") {
      const evalTimezone = p.timezone ?? anchor.timezone;
      const targetFact = item.factId ?? p.fact;
      const calDates = new Set<string>();
      for (const anchorDate of [p.minDate, p.maxDate]) {
        for (const delta of [-1, 0, 1]) {
          const shifted = addCalendarDays(anchorDate, delta);
          if (shifted) calDates.add(shifted);
        }
      }

      for (const calDate of calDates) {
        const targetMs = parseToEpochMs(`${calDate} 12:00:00`, evalTimezone);
        if (targetMs === null) continue;

        if (targetFact && !targetFact.startsWith("derived.")) {
          const formatted = formatDateBoundaryInput(targetMs, targetFact);
          pushDateCase(
            { ...baseline, [targetFact]: formatted },
            baseClock,
            `dateBoundary: dateBetween ${targetFact}=${calDate} (${evalTimezone})`,
          );
        } else {
          pushDateCase(
            { ...baseline },
            {
              nowIso: new Date(targetMs).toISOString(),
              timezone: anchor.timezone,
            },
            `dateBoundary: dateBetween clock=${calDate} (${evalTimezone})`,
          );
        }
      }
    }
  }

  for (const dd of scan.dateDiffs) {
    if (dd.fact.startsWith("derived.")) continue;
    const offsets = new Set<number>([-5, -3, -1, 0, 3, 5, 6, 7, 8]);
    emitRelativeOffsetCases(
      dd.fact,
      dd.unit,
      dd.timezone ?? anchor.timezone,
      offsets,
    );
  }

  return cases;
}

/**
 * Generate AST-seeded boundary and exact-match test cases by scanning
 * numeric, string, equality, array, and missingness predicates across `doc`.
 */
export function generateAstSeedTestCases(
  doc: LogicDocument,
  catalog: FactCatalog,
  options?: BulkGeneratorOptions,
): GeneratedTestCase[] {
  const domains = buildCandidateDomains(doc, catalog, options);
  const inputFactIds = collectInputFactIds(doc, catalog);
  const baseline = pickBaselineFlatFacts(
    inputFactIds,
    domains,
    options?.constraints,
  );
  const scan = scanDocumentAst(doc);
  const anchor = resolveAnchorClock(doc, catalog, options);
  const clock: ClockInput = {
    nowIso: anchor.nowIso,
    timezone: anchor.timezone,
  };

  const seedsByFact = new Map<string, unknown[]>();
  let attempts = 0;
  const addSeed = (factId: string | undefined, value: unknown) => {
    if (!factId || factId.startsWith("derived.")) return;
    checkGenerationBudget(
      options?.bounded,
      ++attempts,
      MAX_BOUNDED_CASES,
      "AST seeds",
    );
    const list = seedsByFact.get(factId) ?? [];
    list.push(value);
    seedsByFact.set(factId, list);
  };

  for (const item of scan.predicates) {
    const p = item.predicate;
    const factId = item.factId ?? ("fact" in p ? p.fact : undefined);
    if (!factId || factId.startsWith("derived.")) continue;

    switch (p.op) {
      case "gt":
      case "gte":
      case "lt":
      case "lte":
        addSeed(factId, p.value - 1);
        addSeed(factId, p.value);
        addSeed(factId, p.value + 1);
        break;
      case "between":
        addSeed(factId, p.min - 1);
        addSeed(factId, p.min);
        addSeed(factId, p.min + 1);
        addSeed(factId, p.max - 1);
        addSeed(factId, p.max);
        addSeed(factId, p.max + 1);
        break;
      case "eq":
      case "neq":
        if (p.value === NOT_SET_SENTINEL) {
          addSeed(factId, OMITTED_FACT_SENTINEL);
          addSeed(factId, null);
          addSeed(factId, "");
        } else {
          addSeed(factId, p.value);
          if (typeof p.value === "number") {
            addSeed(factId, p.value - 1);
            addSeed(factId, p.value + 1);
          } else if (typeof p.value === "boolean") {
            addSeed(factId, !p.value);
          } else if (typeof p.value === "string") {
            addSeed(factId, "__ast_non_match__");
          } else {
            addSeed(factId, "__ast_non_null__");
          }
        }
        break;
      case "in":
      case "notIn":
        for (const v of p.value) {
          if (v === NOT_SET_SENTINEL) {
            addSeed(factId, OMITTED_FACT_SENTINEL);
            addSeed(factId, null);
            addSeed(factId, "");
          } else {
            addSeed(factId, v);
            if (typeof v === "number") {
              addSeed(factId, v - 1);
              addSeed(factId, v + 1);
            }
          }
        }
        addSeed(factId, "__ast_non_match__");
        break;
      case "isSet":
      case "isNotSet":
        addSeed(factId, OMITTED_FACT_SENTINEL);
        addSeed(factId, null);
        addSeed(factId, "");
        addSeed(factId, baseline[factId] ?? "present");
        break;
      case "truthy":
      case "falsy":
      case "isValid":
        for (const value of [
          OMITTED_FACT_SENTINEL,
          null,
          "",
          0,
          "0",
          false,
          "invalid",
          baseline[factId],
        ]) {
          addSeed(factId, value);
        }
        break;
      case "isEmpty":
      case "isNotEmpty":
        addSeed(factId, "");
        addSeed(factId, []);
        addSeed(factId, null);
        addSeed(factId, OMITTED_FACT_SENTINEL);
        addSeed(factId, baseline[factId] ?? "non_empty");
        break;
      case "contains":
      case "notContains":
      case "startsWith":
      case "endsWith":
      case "regex":
        addSeed(factId, p.value);
        if (p.ignoreCase) {
          addSeed(factId, p.value.toUpperCase());
          addSeed(factId, p.value.toLowerCase());
        }
        if (p.op === "startsWith") {
          addSeed(factId, `${p.value}_suffix`);
        } else if (p.op === "endsWith") {
          addSeed(factId, `prefix_${p.value}`);
        } else {
          addSeed(factId, `prefix_${p.value}_suffix`);
        }
        addSeed(factId, "");
        addSeed(factId, "__ast_non_match__");
        break;
      case "containsAny":
      case "containsAll": {
        const items = p.value.filter((v) => v !== NOT_SET_SENTINEL);
        addSeed(factId, items);
        for (const single of items) {
          addSeed(factId, [single]);
        }
        addSeed(factId, []);
        break;
      }
      case "any":
      case "relativeOffset":
      case "onCalendarDate":
      case "beforeDate":
      case "afterDate":
      case "dateBetween":
        break;
    }
  }

  const cases: GeneratedTestCase[] = [];
  const seenSnapshots = new Set<string>();
  let seq = 1;

  for (const [factId, rawSeeds] of seedsByFact.entries()) {
    const uniqueSeeds = deduplicateValues(rawSeeds);
    for (const seedVal of uniqueSeeds) {
      const flat: Record<string, unknown> = {
        ...baseline,
        [factId]: seedVal,
      };
      if (!passesConstraints(flat, options?.constraints)) continue;
      const snapshot = splitFlatFactsToSnapshot(flat);
      const sig = canonicalizeJson(snapshot);
      if (seenSnapshots.has(sig)) continue;
      seenSnapshots.add(sig);

      const valDesc =
        seedVal === OMITTED_FACT_SENTINEL
          ? "<omitted>"
          : JSON.stringify(seedVal);
      cases.push({
        id: `astSeed-${seq++}`,
        source: "astSeed",
        description: `astSeed: ${factId}=${valDesc}`,
        snapshot,
        clock,
      });
    }
  }

  return cases;
}

function rowsToCases(
  rows: readonly Record<string, unknown>[],
  source: GeneratedTestCase["source"],
  clock: ClockInput,
): GeneratedTestCase[] {
  return rows.map((row, idx) => ({
    id: `${source}-${idx + 1}`,
    source,
    description: `${source} case #${idx + 1}`,
    snapshot: splitFlatFactsToSnapshot(row),
    clock,
  }));
}

/**
 * Generate a comprehensive bulk suite of test cases for a `LogicDocument`
 * across Cartesian, Pairwise (`covertable`), Date-Boundary, AST-Seeded, and
 * Fast-Check Fuzzing tiers.
 */
export function generateBulkTestCases(
  doc: LogicDocument,
  catalog: FactCatalog,
  options?: BulkGeneratorOptions,
): GeneratedTestCase[] {
  const strategy = options?.strategy ?? "hybrid";
  const cartesianLimit = options?.cartesianLimit ?? DEFAULT_CARTESIAN_LIMIT;
  if (options?.bounded) {
    const fuzzCount = options.fuzzCount ?? DEFAULT_FUZZ_COUNT;
    if (
      !Number.isSafeInteger(cartesianLimit) ||
      cartesianLimit < 1 ||
      !Number.isSafeInteger(fuzzCount) ||
      fuzzCount < 0
    ) {
      throw new BulkGenerationLimitError(
        "Bulk generation requires valid integer case counts.",
      );
    }
    checkGenerationBudget(
      true,
      Math.max(cartesianLimit, fuzzCount),
      MAX_BOUNDED_OPTIONS_COUNT,
      "requested cases per strategy",
    );
  }
  const domains = buildCandidateDomains(doc, catalog, options);
  const inputFactIds = collectInputFactIds(doc, catalog);
  const anchor = resolveAnchorClock(doc, catalog, options);
  const clock: ClockInput = {
    nowIso: anchor.nowIso,
    timezone: anchor.timezone,
  };

  switch (strategy) {
    case "cartesian": {
      const rows = generateCartesianRows(
        inputFactIds,
        domains,
        cartesianLimit,
        options?.constraints,
      );
      return rowsToCases(rows, "cartesian", clock);
    }
    case "pairwise": {
      const rows = generatePairwiseRows(
        inputFactIds,
        domains,
        options?.constraints,
        options?.bounded,
      );
      return rowsToCases(rows, "pairwise", clock);
    }
    case "fuzz": {
      const rows = generateFuzzRows(inputFactIds, catalog, options);
      return rowsToCases(rows, "fuzz", clock);
    }
    case "dateBoundaries": {
      return generateDateBoundaryTestCases(doc, catalog, options);
    }
    case "hybrid": {
      const product = computeDomainProduct(
        inputFactIds,
        domains,
        cartesianLimit,
      );
      const combinatorialCases =
        product <= cartesianLimit
          ? rowsToCases(
              generateCartesianRows(
                inputFactIds,
                domains,
                cartesianLimit,
                options?.constraints,
              ),
              "cartesian",
              clock,
            )
          : rowsToCases(
              generatePairwiseRows(
                inputFactIds,
                domains,
                options?.constraints,
                options?.bounded,
              ),
              "pairwise",
              clock,
            );

      const dateCases = generateDateBoundaryTestCases(doc, catalog, options);
      const astCases = generateAstSeedTestCases(doc, catalog, options);
      const fuzzCases = rowsToCases(
        generateFuzzRows(inputFactIds, catalog, options),
        "fuzz",
        clock,
      );

      checkGenerationBudget(
        options?.bounded,
        combinatorialCases.length +
          dateCases.length +
          astCases.length +
          fuzzCases.length,
        MAX_BOUNDED_CASES,
        "total cases",
      );
      return [...combinatorialCases, ...dateCases, ...astCases, ...fuzzCases];
    }
  }
}

export interface ExampleSnapshotOptions {
  subflows?: Readonly<Record<string, LogicDocument>>;
  anchorClock?: { nowIso: string; timezone?: string };
}

function collectCompositeAstScan(
  doc: LogicDocument,
  subflows?: Readonly<Record<string, LogicDocument>>,
  visited: Set<string> = new Set(),
): AstScanResult {
  const combinedPredicates: ScannedPredicate[] = [];
  const combinedDateDiffs: ScannedDateDiff[] = [];
  const combinedMapLiterals = new Map<string, string[]>();

  const visitDoc = (current: LogicDocument) => {
    if (visited.has(current.id)) return;
    visited.add(current.id);
    const local = scanDocumentAst(current);
    combinedPredicates.push(...local.predicates);
    combinedDateDiffs.push(...local.dateDiffs);
    for (const [k, vals] of local.mapValueLiterals.entries()) {
      const existing = combinedMapLiterals.get(k) ?? [];
      existing.push(...vals);
      combinedMapLiterals.set(k, existing);
    }
    for (const state of Object.values(current.logic.states)) {
      if (state.kind !== "subflow") continue;
      const child = resolveSubflowDocument(state.flowRef, subflows);
      if (child) visitDoc(child);
    }
  };

  visitDoc(doc);
  return {
    predicates: combinedPredicates,
    dateDiffs: combinedDateDiffs,
    mapValueLiterals: combinedMapLiterals,
  };
}

/**
 * Generate a single realistic baseline snapshot and clock (defaulting to Today)
 * seeded from catalog `example` values, `allowedValues`, AST literals, and
 * type-appropriate date/primitive defaults across `doc` and resolved `subflows`.
 */
export function generateExampleSnapshot(
  doc: LogicDocument,
  catalog: FactCatalog,
  options?: ExampleSnapshotOptions,
): {
  snapshot: EvaluationSnapshot;
  clock: { nowIso: string; timezone: string };
} {
  const nowIso = options?.anchorClock?.nowIso ?? new Date().toISOString();
  const timezone =
    options?.anchorClock?.timezone ??
    doc.timezone ??
    catalog.defaultTimezone ??
    "UTC";
  const nowMs = parseToEpochMs(nowIso, timezone) ?? Date.now();
  const roundedNowMs = Math.floor(nowMs / 1000) * 1000;

  const manifest = extractCompositeFactManifest(
    doc,
    catalog,
    options?.subflows,
  );
  const scan = collectCompositeAstScan(doc, options?.subflows);
  const flat: Record<string, unknown> = {};

  for (const factId of manifest.allFactIds) {
    if (isForbiddenObjectKey(factId)) continue;
    const factDef = Object.hasOwn(catalog.facts, factId)
      ? catalog.facts[factId]
      : undefined;

    if (
      factDef?.example !== undefined &&
      !isSensitiveFact(factDef) &&
      factDef.example !== REDACTED_EXAMPLE_MASK
    ) {
      if (Array.isArray(factDef.example)) {
        if (factDef.valueType === "string[]") {
          flat[factId] = [...factDef.example];
          continue;
        }
        if (factDef.example.length > 0) {
          flat[factId] = factDef.example[0];
          continue;
        }
      } else {
        flat[factId] = factDef.example;
        continue;
      }
    }

    if (!factDef) {
      const literals = extractUnknownFactLiterals(factId, scan).filter(
        (v) => v !== null && v !== "__unknown__",
      );
      flat[factId] = literals.length > 0 ? literals[0] : "example";
      continue;
    }

    switch (factDef.valueType) {
      case "enum": {
        const preferred =
          factDef.allowedValues?.find((o) => !o.deprecated)?.value ??
          factDef.allowedValues?.[0]?.value;
        if (preferred !== undefined) {
          flat[factId] = preferred;
        } else {
          const strs = extractStringLiteralsForFact(factId, scan).filter(
            (s) => s.length > 0,
          );
          flat[factId] = strs[0] ?? "example";
        }
        break;
      }
      case "boolean":
        flat[factId] = true;
        break;
      case "number": {
        const nums = extractNumericBoundariesForFact(factId, scan.predicates);
        flat[factId] = nums.find((n) => Number.isFinite(n)) ?? 1;
        break;
      }
      case "date": {
        flat[factId] = formatEpochForStoredTimezone(
          roundedNowMs,
          factDef.storedTimezone ?? catalog.defaultTimezone ?? timezone,
        );
        break;
      }
      case "string": {
        if (isSensitiveFact(factDef)) {
          flat[factId] = REDACTED_EXAMPLE_MASK;
        } else {
          const strs = extractStringLiteralsForFact(factId, scan).filter(
            (s) => s.length > 0,
          );
          flat[factId] = strs[0] ?? "example";
        }
        break;
      }
      case "string[]": {
        const domain = extractStringArrayDomainForFact(
          factId,
          scan.predicates,
          factDef.nullable,
        );
        const nonEmpty = domain.find(
          (v) =>
            Array.isArray(v) && v.length > 0 && v[0] !== "__unknown_item__",
        );
        flat[factId] = Array.isArray(nonEmpty) ? nonEmpty : [];
        break;
      }
    }
  }

  return {
    snapshot: splitFlatFactsToSnapshot(flat),
    clock: { nowIso, timezone },
  };
}

// ============================================================================
// Rule-Targeted Scenario Synthesizer (0.2.5)
// ============================================================================

export interface SynthesizedScenario {
  id: string;
  title: string;
  description: string;
  targetStateId?: string;
  targetRuleId?: string;
  targetRuleIndex?: number;
  vector: ConformanceVector;
}

const STAGGERED_DATE_DAY_OFFSETS = [-14, -9, -4, 3, 7, 12, 18, 25] as const;
const MAX_DNF_CONJUNCTIONS = 24;

interface SynthesisLiteral {
  pred: ConditionPredicate;
  negated: boolean;
}

interface ComputeDerivationInfo {
  expr: DerivedExpr;
}

function decisionRowToCondition(
  cells: Readonly<Record<string, ConditionPredicate>>,
): ConditionNode {
  const preds = Object.entries(cells).map(([colKey, pred]) =>
    pred.op === "any" && !pred.fact
      ? { op: "any" as const, fact: colKey }
      : pred,
  );
  if (preds.length === 0) return { op: "any" };
  if (preds.length === 1) return preds[0] ?? { op: "any" };
  return { op: "all", conditions: preds };
}

function remapConditionFacts(
  node: ConditionNode,
  mapFact: (factId: string) => string,
): ConditionNode {
  if (node.op === "all" || node.op === "anyGroup") {
    return {
      op: node.op,
      conditions: node.conditions.map((c) => remapConditionFacts(c, mapFact)),
    };
  }
  if (node.op === "not") {
    return {
      op: "not",
      condition: remapConditionFacts(node.condition, mapFact),
    };
  }
  if (!node.fact) return node;
  return { ...node, fact: mapFact(node.fact) };
}

function conditionToDnf(
  node: ConditionNode,
  negated = false,
): SynthesisLiteral[][] {
  if (node.op === "not") {
    return conditionToDnf(node.condition, !negated);
  }
  if (node.op === "all" || node.op === "anyGroup") {
    const isConjunction =
      (node.op === "all" && !negated) || (node.op === "anyGroup" && negated);
    if (node.conditions.length === 0) {
      if (node.op === "all") return negated ? [] : [[]];
      return negated ? [[]] : [];
    }
    if (isConjunction) {
      let acc: SynthesisLiteral[][] = [[]];
      for (const child of node.conditions) {
        const childBranches = conditionToDnf(child, negated);
        if (childBranches.length === 0) return [];
        const next: SynthesisLiteral[][] = [];
        for (const left of acc) {
          for (const right of childBranches) {
            next.push([...left, ...right]);
            if (next.length >= MAX_DNF_CONJUNCTIONS) break;
          }
          if (next.length >= MAX_DNF_CONJUNCTIONS) break;
        }
        acc = next;
      }
      return acc;
    }
    const union: SynthesisLiteral[][] = [];
    for (const child of node.conditions) {
      for (const branch of conditionToDnf(child, negated)) {
        union.push(branch);
        if (union.length >= MAX_DNF_CONJUNCTIONS) return union;
      }
    }
    return union;
  }
  if (node.op === "any") {
    return negated ? [] : [[]];
  }
  return [[{ pred: node, negated }]];
}

function formatDateWitness(
  epochMs: number,
  factId: string,
  catalog: FactCatalog,
  fallbackTimezone: string,
): unknown {
  const factDef = Object.hasOwn(catalog.facts, factId)
    ? catalog.facts[factId]
    : undefined;
  if (factDef?.offsetPolicy === "dayjs" || factDef?.offsetPolicy === "ignore") {
    return epochMs;
  }
  return formatEpochForStoredTimezone(
    epochMs,
    factDef?.storedTimezone ?? catalog.defaultTimezone ?? fallbackTimezone,
  );
}

function buildLiteralWitnesses(
  lit: SynthesisLiteral,
  factId: string,
  catalog: FactCatalog,
  nowMs: number,
  timezone: string,
  domainCandidates: readonly unknown[],
): unknown[] {
  const p = lit.pred;
  const factDef = Object.hasOwn(catalog.facts, factId)
    ? catalog.facts[factId]
    : undefined;
  const witnesses: unknown[] = [];

  const nonSetValues = [OMITTED_FACT_SENTINEL, null, ""];
  const presentFallback =
    domainCandidates.find(
      (v) =>
        v !== OMITTED_FACT_SENTINEL &&
        v !== null &&
        v !== "" &&
        v !== false &&
        v !== 0,
    ) ??
    (factDef?.valueType === "boolean"
      ? true
      : factDef?.valueType === "number"
        ? 1
        : factDef?.valueType === "date"
          ? formatDateWitness(nowMs - 4 * MS_PER_DAY, factId, catalog, timezone)
          : factDef?.valueType === "string[]"
            ? ["item"]
            : "present");

  switch (p.op) {
    case "any":
      break;
    case "isSet":
    case "isValid":
      if (!lit.negated) {
        if (factDef?.valueType === "date") {
          witnesses.push(
            formatDateWitness(
              nowMs - 4 * MS_PER_DAY,
              factId,
              catalog,
              timezone,
            ),
          );
        }
        witnesses.push(presentFallback, ...domainCandidates);
      } else {
        witnesses.push(...nonSetValues);
      }
      break;
    case "isNotSet":
      if (!lit.negated) {
        witnesses.push(...nonSetValues);
      } else {
        witnesses.push(presentFallback, ...domainCandidates);
      }
      break;
    case "truthy":
      if (!lit.negated) {
        witnesses.push(true, presentFallback, ...domainCandidates);
      } else {
        witnesses.push(false, OMITTED_FACT_SENTINEL, null, "", 0);
      }
      break;
    case "falsy":
      if (!lit.negated) {
        witnesses.push(false, OMITTED_FACT_SENTINEL, null, "", 0);
      } else {
        witnesses.push(true, presentFallback, ...domainCandidates);
      }
      break;
    case "isEmpty":
      if (!lit.negated) {
        witnesses.push([], "", null, OMITTED_FACT_SENTINEL);
      } else {
        witnesses.push(presentFallback, ["item"], "non_empty");
      }
      break;
    case "isNotEmpty":
      if (!lit.negated) {
        witnesses.push(presentFallback, ["item"], "non_empty");
      } else {
        witnesses.push([], "", null, OMITTED_FACT_SENTINEL);
      }
      break;
    case "eq":
      if (!lit.negated) {
        if (p.value === NOT_SET_SENTINEL) {
          witnesses.push(...nonSetValues);
        } else {
          witnesses.push(p.value);
        }
      } else {
        if (p.value === NOT_SET_SENTINEL) {
          witnesses.push(presentFallback, ...domainCandidates);
        } else {
          witnesses.push(...domainCandidates);
          if (typeof p.value === "boolean") witnesses.push(!p.value);
          else if (typeof p.value === "number")
            witnesses.push(p.value + 1, p.value - 1);
          else if (typeof p.value === "string")
            witnesses.push("__other_value__", OMITTED_FACT_SENTINEL);
          else witnesses.push("other", OMITTED_FACT_SENTINEL);
        }
      }
      break;
    case "neq":
      if (!lit.negated) {
        if (p.value === NOT_SET_SENTINEL) {
          witnesses.push(presentFallback, ...domainCandidates);
        } else {
          witnesses.push(...domainCandidates);
          if (typeof p.value === "boolean") witnesses.push(!p.value);
          else if (typeof p.value === "number")
            witnesses.push(p.value + 1, p.value - 1);
          else if (typeof p.value === "string")
            witnesses.push("__other_value__", OMITTED_FACT_SENTINEL);
          else witnesses.push("other", OMITTED_FACT_SENTINEL);
        }
      } else {
        if (p.value === NOT_SET_SENTINEL) {
          witnesses.push(...nonSetValues);
        } else {
          witnesses.push(p.value);
        }
      }
      break;
    case "in":
      if (!lit.negated) {
        for (const v of p.value) {
          if (v === NOT_SET_SENTINEL) witnesses.push(...nonSetValues);
          else witnesses.push(v);
        }
      } else {
        witnesses.push(...domainCandidates, "__other_value__");
        if (!p.value.includes(NOT_SET_SENTINEL)) {
          witnesses.push(OMITTED_FACT_SENTINEL);
        }
      }
      break;
    case "notIn":
      if (!lit.negated) {
        witnesses.push(...domainCandidates, "__other_value__");
        if (!p.value.includes(NOT_SET_SENTINEL)) {
          witnesses.push(OMITTED_FACT_SENTINEL);
        }
      } else {
        for (const v of p.value) {
          if (v === NOT_SET_SENTINEL) witnesses.push(...nonSetValues);
          else witnesses.push(v);
        }
      }
      break;
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      witnesses.push(
        p.value - 1,
        p.value,
        p.value + 1,
        p.value - 10,
        p.value + 10,
      );
      if (lit.negated) witnesses.push(OMITTED_FACT_SENTINEL);
      break;
    case "between":
      witnesses.push(
        p.min - 1,
        p.min,
        p.min + 1,
        Math.round((p.min + p.max) / 2),
        p.max - 1,
        p.max,
        p.max + 1,
      );
      if (lit.negated) witnesses.push(OMITTED_FACT_SENTINEL);
      break;
    case "contains":
    case "notContains":
    case "startsWith":
    case "endsWith":
    case "regex":
      witnesses.push(
        p.value,
        `${p.value}_suffix`,
        `prefix_${p.value}`,
        `prefix_${p.value}_suffix`,
        "__non_matching__",
        "",
      );
      if (p.op === "regex") {
        const compiled = compileSafeRegex(p.value, p.ignoreCase ? "i" : "");
        if (compiled?.("sample-123")) {
          witnesses.push("sample-123");
        }
      }
      break;
    case "containsAny":
    case "containsAll": {
      const items = p.value.filter(
        (v): v is ScalarPrimitive => v !== NOT_SET_SENTINEL,
      );
      witnesses.push(items, ...items.map((x) => [x]), [], ["__other__"]);
      break;
    }
    case "relativeOffset": {
      const evalTz = p.timezone ?? timezone;
      const offsets = new Set<number>([-10, -5, -1, 0, 1, 5, 10]);
      if (p.min !== null) {
        offsets.add(p.min - 1);
        offsets.add(p.min);
        offsets.add(p.min + 1);
      }
      if (p.max !== null) {
        offsets.add(p.max - 1);
        offsets.add(p.max);
        offsets.add(p.max + 1);
      }
      if (p.min !== null && p.max !== null) {
        offsets.add(Math.round((p.min + p.max) / 2));
      }
      for (const offset of offsets) {
        const anchorMs = computeAnchorEpochForOffset(
          nowMs,
          offset,
          p.unit,
          evalTz,
        );
        witnesses.push(formatDateWitness(anchorMs, factId, catalog, timezone));
      }
      if (lit.negated) witnesses.push(OMITTED_FACT_SENTINEL);
      break;
    }
    case "onCalendarDate":
    case "beforeDate":
    case "afterDate": {
      const evalTz = p.timezone ?? timezone;
      for (const delta of [-5, -1, 0, 1, 5]) {
        const shifted = addCalendarDays(p.date, delta);
        const ms = shifted
          ? parseToEpochMs(`${shifted} 12:00:00`, evalTz)
          : null;
        if (ms !== null) {
          witnesses.push(formatDateWitness(ms, factId, catalog, timezone));
        }
      }
      if (lit.negated) witnesses.push(OMITTED_FACT_SENTINEL);
      break;
    }
    case "dateBetween": {
      const evalTz = p.timezone ?? timezone;
      for (const base of [p.minDate, p.maxDate]) {
        for (const delta of [-2, -1, 0, 1, 2]) {
          const shifted = addCalendarDays(base, delta);
          const ms = shifted
            ? parseToEpochMs(`${shifted} 12:00:00`, evalTz)
            : null;
          if (ms !== null) {
            witnesses.push(formatDateWitness(ms, factId, catalog, timezone));
          }
        }
      }
      if (lit.negated) witnesses.push(OMITTED_FACT_SENTINEL);
      break;
    }
  }

  return deduplicateValues([...witnesses, ...domainCandidates]);
}

function matchesAllLiteralsForFact(
  factId: string,
  candidateVal: unknown,
  literals: readonly SynthesisLiteral[],
  catalog: FactCatalog,
  nowMs: number,
  timezone: string,
): boolean {
  const flat: Record<string, unknown> = {};
  if (candidateVal !== OMITTED_FACT_SENTINEL) {
    flat[factId] = candidateVal;
  }
  const snapshot = splitFlatFactsToSnapshot(flat);
  for (const lit of literals) {
    const res = evaluateCondition(lit.pred, {
      snapshot,
      nowMs,
      timezone,
      catalog,
    });
    const expected = !lit.negated;
    if (res.passed !== expected) return false;
  }
  return true;
}

function buildNeutralStaggeredBaseline(
  doc: LogicDocument,
  catalog: FactCatalog,
  nowMs: number,
  timezone: string,
  subflows?: Readonly<Record<string, LogicDocument>>,
): Record<string, unknown> {
  const manifest = extractCompositeFactManifest(doc, catalog, subflows);
  const scan = collectCompositeAstScan(doc, subflows);
  const flat: Record<string, unknown> = {};
  let dateIdx = 0;

  for (const factId of manifest.allFactIds) {
    if (isForbiddenObjectKey(factId) || factId.startsWith("derived.")) {
      continue;
    }
    const factDef = Object.hasOwn(catalog.facts, factId)
      ? catalog.facts[factId]
      : undefined;

    if (!factDef) continue;

    switch (factDef.valueType) {
      case "date": {
        const dayOffset =
          STAGGERED_DATE_DAY_OFFSETS[
            dateIdx % STAGGERED_DATE_DAY_OFFSETS.length
          ] ?? -7;
        dateIdx++;
        const anchorMs = nowMs + dayOffset * MS_PER_DAY;
        flat[factId] = formatDateWitness(anchorMs, factId, catalog, timezone);
        break;
      }
      case "boolean":
        flat[factId] = false;
        break;
      case "number":
        flat[factId] = 0;
        break;
      case "string[]":
        flat[factId] = [];
        break;
      case "enum": {
        const preferred =
          factDef.allowedValues?.find((o) => !o.deprecated)?.value ??
          factDef.allowedValues?.[0]?.value;
        if (preferred !== undefined) {
          flat[factId] = preferred;
        } else {
          const strs = extractStringLiteralsForFact(factId, scan).filter(
            (s) => s.length > 0,
          );
          if (strs[0] !== undefined) flat[factId] = strs[0];
        }
        break;
      }
      case "string":
        // Leave optional strings omitted in neutral baseline unless constrained
        break;
    }
  }

  return flat;
}

function collectDerivedExpressionsMap(
  doc: LogicDocument,
  subflows?: Readonly<Record<string, LogicDocument>>,
  visited: Set<string> = new Set(),
): Map<string, ComputeDerivationInfo> {
  const map = new Map<string, ComputeDerivationInfo>();
  const visitDoc = (current: LogicDocument) => {
    if (visited.has(current.id)) return;
    visited.add(current.id);
    for (const state of Object.values(current.logic.states)) {
      if (state.kind === "compute") {
        for (const a of state.assignments) {
          const key = a.key.startsWith("derived.") ? a.key : `derived.${a.key}`;
          map.set(key, { expr: a.expr });
        }
      } else if (state.kind === "subflow") {
        const child = resolveSubflowDocument(state.flowRef, subflows);
        if (child) visitDoc(child);
      }
    }
  };
  visitDoc(doc);
  return map;
}

function translateDerivedLiteralsToInputs(
  literals: readonly SynthesisLiteral[],
  derivedMap: ReadonlyMap<string, ComputeDerivationInfo>,
): SynthesisLiteral[] {
  const out: SynthesisLiteral[] = [];
  for (const lit of literals) {
    const factId = lit.pred.fact;
    if (!factId || !factId.startsWith("derived.")) {
      out.push(lit);
      continue;
    }
    const info = derivedMap.get(factId);
    if (!info) {
      out.push(lit);
      continue;
    }
    const expr = info.expr;
    if (expr.kind === "fact") {
      out.push({
        pred: { ...lit.pred, fact: expr.fact },
        negated: lit.negated,
      });
    } else if (expr.kind === "dateDiff") {
      // derived = now - expr.fact in expr.unit -> translate numeric comparisons into relativeOffset
      const p = lit.pred;
      if (
        p.op === "eq" ||
        p.op === "gt" ||
        p.op === "gte" ||
        p.op === "lt" ||
        p.op === "lte" ||
        p.op === "between"
      ) {
        if (p.op === "eq" && typeof p.value === "number") {
          out.push({
            pred: {
              op: "relativeOffset",
              fact: expr.fact,
              min: p.value,
              max: p.value,
              unit: expr.unit,
              timezone: expr.timezone,
            },
            negated: lit.negated,
          });
        } else if (p.op === "gt") {
          out.push({
            pred: {
              op: "relativeOffset",
              fact: expr.fact,
              min: p.value + 1,
              max: null,
              unit: expr.unit,
              timezone: expr.timezone,
            },
            negated: lit.negated,
          });
        } else if (p.op === "gte") {
          out.push({
            pred: {
              op: "relativeOffset",
              fact: expr.fact,
              min: p.value,
              max: null,
              unit: expr.unit,
              timezone: expr.timezone,
            },
            negated: lit.negated,
          });
        } else if (p.op === "lt") {
          out.push({
            pred: {
              op: "relativeOffset",
              fact: expr.fact,
              min: null,
              max: p.value - 1,
              unit: expr.unit,
              timezone: expr.timezone,
            },
            negated: lit.negated,
          });
        } else if (p.op === "lte") {
          out.push({
            pred: {
              op: "relativeOffset",
              fact: expr.fact,
              min: null,
              max: p.value,
              unit: expr.unit,
              timezone: expr.timezone,
            },
            negated: lit.negated,
          });
        } else if (p.op === "between") {
          out.push({
            pred: {
              op: "relativeOffset",
              fact: expr.fact,
              min: p.min,
              max: p.max,
              unit: expr.unit,
              timezone: expr.timezone,
            },
            negated: lit.negated,
          });
        }
      } else if (
        p.op === "isValid" ||
        p.op === "isSet" ||
        p.op === "isNotSet"
      ) {
        out.push({
          pred: { ...p, fact: expr.fact },
          negated: lit.negated,
        });
      }
    } else if (expr.kind === "mapValue") {
      // Find matching keys in mapping
      const matchingKeys: string[] = [];
      for (const [k, mapped] of Object.entries(expr.mapping)) {
        if (lit.pred.op === "eq" && mapped === lit.pred.value && !lit.negated) {
          matchingKeys.push(k);
        } else if (
          lit.pred.op === "gt" &&
          typeof mapped === "number" &&
          mapped > lit.pred.value &&
          !lit.negated
        ) {
          matchingKeys.push(k);
        } else if (
          lit.pred.op === "gte" &&
          typeof mapped === "number" &&
          mapped >= lit.pred.value &&
          !lit.negated
        ) {
          matchingKeys.push(k);
        }
      }
      if (matchingKeys.length > 0) {
        out.push({
          pred: { op: "in", fact: expr.fact, value: matchingKeys },
          negated: false,
        });
      }
    } else if (expr.kind === "coalesce") {
      const firstFact = expr.inputs.find(
        (i): i is Extract<DerivedExpr, { kind: "fact" }> => i.kind === "fact",
      );
      if (firstFact) {
        out.push({
          pred: { ...lit.pred, fact: firstFact.fact },
          negated: lit.negated,
        });
      }
    }
  }
  return out;
}

function traceMatchesTargetRule(
  trace: ExecutionTrace,
  targetSubflowId: string | undefined,
  targetStateId: string,
  targetRuleId: string,
): boolean {
  const walk = (current: ExecutionTrace, isRoot: boolean): boolean => {
    const matchesThisFlow = isRoot
      ? targetSubflowId === undefined
      : current.flowId === targetSubflowId;
    for (const step of current.steps) {
      if (matchesThisFlow && step.stateId === targetStateId) {
        if (step.matchedRuleId === targetRuleId) return true;
        if (step.matchedRowIds?.includes(targetRuleId)) return true;
        if (
          step.rowTraces?.some((rt) => rt.rowId === targetRuleId && rt.matched)
        ) {
          return true;
        }
        if (step.outcomeChainTrace) {
          if (step.outcomeChainTrace.matchedInitialRuleId === targetRuleId) {
            return true;
          }
          if (
            step.outcomeChainTrace.hops.some(
              (h) => h.transitionId === targetRuleId,
            )
          ) {
            return true;
          }
        }
      }
      if (step.subflowTrace && walk(step.subflowTrace, false)) {
        return true;
      }
    }
    return false;
  };
  return walk(trace, true);
}

function collectTraceMatchedIds(trace: ExecutionTrace): {
  matchedNodeIds: string[];
  matchedRuleIds: string[];
} {
  const matchedNodeIds: string[] = [];
  const matchedRuleIds: string[] = [];
  const walk = (current: ExecutionTrace) => {
    for (const step of current.steps) {
      if (!matchedNodeIds.includes(step.stateId)) {
        matchedNodeIds.push(step.stateId);
      }
      if (step.matchedRuleId) matchedRuleIds.push(step.matchedRuleId);
      if (step.matchedRowIds) matchedRuleIds.push(...step.matchedRowIds);
      if (step.outcomeChainTrace) {
        if (step.outcomeChainTrace.matchedInitialRuleId) {
          matchedRuleIds.push(step.outcomeChainTrace.matchedInitialRuleId);
        }
        for (const hop of step.outcomeChainTrace.hops) {
          matchedRuleIds.push(hop.transitionId);
        }
      }
      if (step.subflowTrace) walk(step.subflowTrace);
    }
  };
  walk(trace);
  return { matchedNodeIds, matchedRuleIds };
}

interface EnumeratedRuleTarget {
  subflowId?: string;
  stateId: string;
  stateKind: "branch" | "decisionTable" | "step" | "outcomeChain";
  ruleId: string;
  ruleIndex: number;
  ruleLabel: string;
  targetCondition: ConditionNode;
  priorConditions: ConditionNode[];
  pathConditions: ConditionNode[];
  event?: string;
  currentState?: string;
}

function enumerateRuleTargetsForDoc(
  doc: LogicDocument,
  subflows: Readonly<Record<string, LogicDocument>> | undefined,
  subflowId: string | undefined,
  parentPathConditions: readonly ConditionNode[],
  mapFactFn: (factId: string) => string,
  callStack: Set<string>,
  out: EnumeratedRuleTarget[],
  fallbackTargets: Array<{
    subflowId?: string;
    stateId: string;
    allRuleConditions: ConditionNode[];
    pathConditions: ConditionNode[];
  }>,
  terminalPathsByExitPort?: Map<string, ConditionNode[]>,
): void {
  const states = doc.logic.states;
  const visited = new Set<string>();
  const queue: Array<{ stateId: string; path: ConditionNode[] }> = [];

  if (doc.logic.initialState && Object.hasOwn(states, doc.logic.initialState)) {
    queue.push({
      stateId: doc.logic.initialState,
      path: [...parentPathConditions],
    });
    visited.add(doc.logic.initialState);
  }

  const enqueue = (targetId: string | undefined, path: ConditionNode[]) => {
    if (
      !targetId ||
      isForbiddenObjectKey(targetId) ||
      !Object.hasOwn(states, targetId) ||
      visited.has(targetId)
    ) {
      return;
    }
    visited.add(targetId);
    queue.push({ stateId: targetId, path });
  };

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    const state = states[item.stateId];
    if (!state) continue;

    switch (state.kind) {
      case "branch": {
        const priorEnabledConds: ConditionNode[] = [];
        for (const [idx, rule] of state.rules.entries()) {
          if (rule.enabled === false) continue;
          const mappedWhen = remapConditionFacts(rule.when, mapFactFn);
          out.push({
            subflowId,
            stateId: item.stateId,
            stateKind: "branch",
            ruleId: rule.id,
            ruleIndex: idx,
            ruleLabel: rule.label?.trim() || rule.id,
            targetCondition: mappedWhen,
            priorConditions: [...priorEnabledConds],
            pathConditions: [...item.path],
          });
          const rulePath: ConditionNode[] = [
            ...item.path,
            ...priorEnabledConds.map((c) => ({
              op: "not" as const,
              condition: c,
            })),
            mappedWhen,
          ];
          enqueue(rule.target, rulePath);
          priorEnabledConds.push(mappedWhen);
        }
        fallbackTargets.push({
          subflowId,
          stateId: item.stateId,
          allRuleConditions: [...priorEnabledConds],
          pathConditions: [...item.path],
        });
        enqueue(state.defaultTarget, [
          ...item.path,
          ...priorEnabledConds.map((c) => ({
            op: "not" as const,
            condition: c,
          })),
        ]);
        break;
      }
      case "decisionTable": {
        const orderedRows = state.rows
          .map((row, idx) => ({ row, idx }))
          .filter((entry) => entry.row.enabled !== false);
        if (state.hitPolicy === "PRIORITY") {
          orderedRows.sort(
            (a, b) => (b.row.priority ?? 0) - (a.row.priority ?? 0),
          );
        }

        const priorConds: ConditionNode[] = [];
        for (const { row, idx } of orderedRows) {
          const rowCond = remapConditionFacts(
            decisionRowToCondition(row.cells),
            mapFactFn,
          );
          const needsFalsifyPrior = state.hitPolicy !== "COLLECT";
          out.push({
            subflowId,
            stateId: item.stateId,
            stateKind: "decisionTable",
            ruleId: row.id,
            ruleIndex: idx,
            ruleLabel: row.label?.trim() || row.id,
            targetCondition: rowCond,
            priorConditions: needsFalsifyPrior ? [...priorConds] : [],
            pathConditions: [...item.path],
          });
          enqueue(row.target, [...item.path, rowCond]);
          priorConds.push(rowCond);
        }
        if (state.defaultTarget) {
          fallbackTargets.push({
            subflowId,
            stateId: item.stateId,
            allRuleConditions: [...priorConds],
            pathConditions: [...item.path],
          });
          enqueue(state.defaultTarget, [
            ...item.path,
            ...priorConds.map((c) => ({ op: "not" as const, condition: c })),
          ]);
        }
        break;
      }
      case "compute":
        enqueue(state.next, item.path);
        break;
      case "step": {
        const priorByEvent = new Map<string, ConditionNode[]>();
        for (const [idx, tr] of state.transitions.entries()) {
          const mappedWhen = tr.when
            ? remapConditionFacts(tr.when, mapFactFn)
            : { op: "any" as const };
          const priorForEvent = priorByEvent.get(tr.event) ?? [];
          out.push({
            subflowId,
            stateId: item.stateId,
            stateKind: "step",
            ruleId: tr.id,
            ruleIndex: idx,
            ruleLabel: tr.label?.trim() || tr.event || tr.id,
            targetCondition: mappedWhen,
            priorConditions: [...priorForEvent],
            pathConditions: [...item.path],
            event: tr.event,
            currentState: subflowId === undefined ? item.stateId : undefined,
          });
          priorForEvent.push(mappedWhen);
          priorByEvent.set(tr.event, priorForEvent);
          enqueue(tr.target, [...item.path, mappedWhen]);
        }
        break;
      }
      case "subflow": {
        const childDoc = resolveSubflowDocument(state.flowRef, subflows);
        const childExitPaths = new Map<string, ConditionNode[]>();
        if (childDoc && !state.stub?.enabled && !callStack.has(childDoc.id)) {
          const nextStack = new Set(callStack);
          nextStack.add(childDoc.id);
          const childMapper = (childFactId: string): string => {
            if (
              state.inputMap &&
              !isForbiddenObjectKey(childFactId) &&
              Object.hasOwn(state.inputMap, childFactId)
            ) {
              const mapped = state.inputMap[childFactId];
              if (mapped && factNamespaceOf(mapped) !== null) {
                return mapFactFn(mapped);
              }
            }
            return mapFactFn(childFactId);
          };
          enumerateRuleTargetsForDoc(
            childDoc,
            subflows,
            childDoc.id,
            item.path,
            childMapper,
            nextStack,
            out,
            fallbackTargets,
            childExitPaths,
          );
        }
        for (const [port, tgt] of Object.entries(state.outputRoutes)) {
          const portPaths = childExitPaths.get(port);
          const nextPath =
            portPaths && portPaths.length > 0
              ? [
                  ...item.path,
                  { op: "anyGroup" as const, conditions: portPaths },
                ]
              : item.path;
          enqueue(tgt, nextPath);
        }
        enqueue(state.defaultTarget, item.path);
        break;
      }
      case "outcomeChain": {
        const entries = enumerateOutcomeChainTargets({
          subflowId,
          stateId: item.stateId,
          state,
          pathConditions: item.path,
          mapFactFn,
          remapCondition: remapConditionFacts,
        });
        for (const entry of entries) {
          out.push(entry.target);
          if (entry.routeToState) {
            enqueue(entry.routeToState, entry.routePath ?? item.path);
          }
        }
        for (const routeTarget of Object.values(state.outputRoutes ?? {})) {
          enqueue(routeTarget, item.path);
        }
        for (const outcome of state.outcomes) {
          if (outcome.target) enqueue(outcome.target, item.path);
        }
        enqueue(state.next, item.path);
        break;
      }
      case "terminal":
        if (terminalPathsByExitPort) {
          const list = terminalPathsByExitPort.get(state.exitPort) ?? [];
          list.push(
            item.path.length === 0
              ? { op: "any" }
              : item.path.length === 1
                ? (item.path[0] ?? { op: "any" })
                : { op: "all", conditions: item.path },
          );
          terminalPathsByExitPort.set(state.exitPort, list);
        }
        break;
    }
  }
}

/**
 * Synthesize rule-targeted `ConformanceVector` scenarios for every reachable rule
 * in priority order (including composite subflows), plus an unmatched fallback
 * vector when a default path exists. Every generated scenario is executed through
 * `evaluateFlow` to verify rule matching and capture real expected outcomes.
 */
export function synthesizeRuleCoverageScenarios(
  doc: LogicDocument,
  catalog?: FactCatalog,
  options?: {
    nowIso?: string;
    subflows?: Readonly<Record<string, LogicDocument>>;
  },
): SynthesizedScenario[] {
  const effectiveCatalog: FactCatalog = catalog ?? {
    version: "0",
    defaultTimezone: doc.timezone ?? "UTC",
    sources: {},
    facts: {},
  };
  const nowIso = options?.nowIso ?? DEFAULT_ANCHOR_NOW_ISO;
  const timezone = doc.timezone ?? effectiveCatalog.defaultTimezone ?? "UTC";
  const nowMs =
    parseToEpochMs(nowIso, timezone) ??
    parseToEpochMs(DEFAULT_ANCHOR_NOW_ISO, "UTC") ??
    Date.now();
  const clock: ClockInput = { nowIso, timezone };

  const baseline = buildNeutralStaggeredBaseline(
    doc,
    effectiveCatalog,
    nowMs,
    timezone,
    options?.subflows,
  );
  const domains = buildCandidateDomains(doc, effectiveCatalog, {
    anchorClock: clock,
  });
  const derivedMap = collectDerivedExpressionsMap(doc, options?.subflows);

  const ruleTargets: EnumeratedRuleTarget[] = [];
  const fallbackTargets: Array<{
    subflowId?: string;
    stateId: string;
    allRuleConditions: ConditionNode[];
    pathConditions: ConditionNode[];
  }> = [];

  enumerateRuleTargetsForDoc(
    doc,
    options?.subflows,
    undefined,
    [],
    (id) => id,
    new Set([doc.id]),
    ruleTargets,
    fallbackTargets,
  );

  const trySolveAndVerify = (
    conjunctionCondition: ConditionNode,
    verifyFn: (result: ReturnType<typeof evaluateFlow>) => boolean,
    opts?: { currentState?: string; event?: string },
  ): {
    snapshot: { db: Record<string, unknown>; req: Record<string, unknown> };
    result: ReturnType<typeof evaluateFlow>;
  } | null => {
    const dnfBranches = conditionToDnf(conjunctionCondition, false);

    for (const rawBranch of dnfBranches) {
      const literals = translateDerivedLiteralsToInputs(rawBranch, derivedMap);
      const byFact = new Map<string, SynthesisLiteral[]>();
      for (const lit of literals) {
        const factId = lit.pred.fact;
        if (!factId) continue;
        const list = byFact.get(factId) ?? [];
        list.push(lit);
        byFact.set(factId, list);
      }

      const candidateLists = new Map<string, unknown[]>();
      let impossible = false;

      for (const [factId, factLits] of byFact.entries()) {
        if (factId.startsWith("derived.")) continue;
        const domain = domains[factId] ?? [];
        const rawWitnesses: unknown[] = [];
        for (const lit of factLits) {
          rawWitnesses.push(
            ...buildLiteralWitnesses(
              lit,
              factId,
              effectiveCatalog,
              nowMs,
              timezone,
              domain,
            ),
          );
        }
        const uniqueCandidates = deduplicateValues(rawWitnesses);
        const passing = uniqueCandidates.filter((val) =>
          matchesAllLiteralsForFact(
            factId,
            val,
            factLits,
            effectiveCatalog,
            nowMs,
            timezone,
          ),
        );
        if (passing.length === 0) {
          impossible = true;
          break;
        }
        candidateLists.set(factId, passing);
      }
      if (impossible) continue;

      const flatBase: Record<string, unknown> = { ...baseline };
      for (const [factId, candidates] of candidateLists.entries()) {
        flatBase[factId] = candidates[0];
      }

      const candidatesToTry: Array<Record<string, unknown>> = [flatBase];
      // Also generate single-fact variations for secondary witnesses when first run doesn't verify
      for (const [factId, candidates] of candidateLists.entries()) {
        for (let i = 1; i < Math.min(candidates.length, 4); i++) {
          candidatesToTry.push({ ...flatBase, [factId]: candidates[i] });
        }
      }

      for (const candidateFlat of candidatesToTry) {
        const snapshot = splitFlatFactsToSnapshot(candidateFlat);
        const result = evaluateFlow(
          doc,
          {
            snapshot,
            clock,
            currentState: opts?.currentState,
            event: opts?.event,
            subflows: options?.subflows,
          },
          effectiveCatalog,
        );
        if (
          (result.status === "completed" ||
            result.status === "waiting_for_event") &&
          verifyFn(result)
        ) {
          return { snapshot, result };
        }
      }
    }

    return null;
  };

  const scenarios: SynthesizedScenario[] = [];
  const usedIds = new Set<string>();
  const makeUniqueId = (base: string): string => {
    if (!usedIds.has(base)) {
      usedIds.add(base);
      return base;
    }
    let counter = 2;
    while (usedIds.has(`${base}-${counter}`)) counter++;
    const next = `${base}-${counter}`;
    usedIds.add(next);
    return next;
  };

  for (const target of ruleTargets) {
    const combinedCondition: ConditionNode = {
      op: "all",
      conditions: [
        ...target.pathConditions,
        ...target.priorConditions.map((c) => ({
          op: "not" as const,
          condition: c,
        })),
        target.targetCondition,
      ],
    };

    const solved = trySolveAndVerify(
      combinedCondition,
      (res) =>
        traceMatchesTargetRule(
          res.trace,
          target.subflowId,
          target.stateId,
          target.ruleId,
        ),
      { currentState: target.currentState, event: target.event },
    );

    if (!solved) continue;

    const { matchedNodeIds, matchedRuleIds } = collectTraceMatchedIds(
      solved.result.trace,
    );
    const id = makeUniqueId(
      target.subflowId
        ? `synthesized-${target.subflowId}-${target.stateId}-${target.ruleId}`
        : `synthesized-${target.stateId}-${target.ruleId}`,
    );
    const title = `Hits rule ${target.ruleIndex + 1}: ${target.ruleLabel}`;
    const description = target.subflowId
      ? `Synthesized scenario reaching rule ${target.ruleIndex + 1} (${target.ruleLabel}) in subflow ${target.subflowId}/${target.stateId}.`
      : `Synthesized scenario reaching rule ${target.ruleIndex + 1} (${target.ruleLabel}) in ${target.stateId}.`;

    scenarios.push({
      id,
      title,
      description,
      targetStateId: target.stateId,
      targetRuleId: target.ruleId,
      targetRuleIndex: target.ruleIndex,
      vector: {
        id,
        description: title,
        snapshot: solved.snapshot,
        clock,
        ...(target.currentState ? { currentState: target.currentState } : {}),
        ...(target.event ? { event: target.event } : {}),
        expected: {
          status:
            solved.result.status === "waiting_for_event"
              ? "waiting_for_event"
              : "completed",
          finalState: solved.result.finalState,
          exitPort: solved.result.exitPort,
          outcome: solved.result.outcome,
          matchedNodeIds,
          matchedRuleIds,
        },
      },
    });
  }

  // Synthesize an unmatched fallback scenario when a default path is reachable
  for (const fb of fallbackTargets) {
    const fallbackCondition: ConditionNode = {
      op: "all",
      conditions: [
        ...fb.pathConditions,
        ...fb.allRuleConditions.map((c) => ({
          op: "not" as const,
          condition: c,
        })),
      ],
    };
    const solved = trySolveAndVerify(fallbackCondition, (res) => {
      const checkTrace = (trace: ExecutionTrace, isRoot: boolean): boolean => {
        const isTargetFlow = isRoot
          ? fb.subflowId === undefined
          : trace.flowId === fb.subflowId;
        for (const step of trace.steps) {
          if (isTargetFlow && step.stateId === fb.stateId) {
            return (
              !step.matchedRuleId &&
              (!step.matchedRowIds || step.matchedRowIds.length === 0)
            );
          }
          if (step.subflowTrace && checkTrace(step.subflowTrace, false)) {
            return true;
          }
        }
        return false;
      };
      return checkTrace(res.trace, true);
    });

    if (solved) {
      const { matchedNodeIds, matchedRuleIds } = collectTraceMatchedIds(
        solved.result.trace,
      );
      const id = makeUniqueId("synthesized-fallback");
      const title = "Fallback: Default outcome (unmatched)";
      scenarios.push({
        id,
        title,
        description: `Synthesized fallback scenario exercising the unmatched default path in ${fb.subflowId ? `${fb.subflowId}/${fb.stateId}` : fb.stateId}.`,
        targetStateId: fb.stateId,
        vector: {
          id,
          description: title,
          snapshot: solved.snapshot,
          clock,
          expected: {
            status:
              solved.result.status === "waiting_for_event"
                ? "waiting_for_event"
                : "completed",
            finalState: solved.result.finalState,
            exitPort: solved.result.exitPort,
            outcome: solved.result.outcome,
            matchedNodeIds,
            matchedRuleIds,
          },
        },
      });
      break;
    }
  }

  return scenarios;
}
