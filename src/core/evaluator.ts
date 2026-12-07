import { computeLogicHash, isForbiddenObjectKey } from "./canonical";
import { type FactCatalog, factNamespaceOf, isSensitiveFact } from "./catalog";
import {
  addCalendarDays,
  calendarDateToDayNumber,
  computeDateOffset,
  dateBoundary,
  isValidTimezone,
  matchesRelativeOffset,
  nextWeekday,
  parseToEpochMs,
  toCalendarDateString,
} from "./dates";
import { Redacted } from "./observability";
import { evaluateOutcomeChainState } from "./outcomeChain";
import { INVALID_REGEX_MESSAGE, compileSafeRegex } from "./safeRegex";
import { formatSubflowKey, resolveSubflowDocument } from "./subflow";
import {
  type ConditionNode,
  type ConditionPredicate,
  type DeclarativeEffect,
  type DerivedExpr,
  type EvaluationInput,
  type EvaluationResult,
  type ExecutionTrace,
  LOGIC_SCHEMA_VERSION,
  type LeafTrace,
  type LogicDocument,
  type LogicGraph,
  MAX_CONDITION_DEPTH,
  MAX_FLOW_STEPS,
  MAX_SUBFLOW_DEPTH,
  NOT_SET_SENTINEL,
  type RowTrace,
  type RuleTrace,
  type ScalarPrimitive,
  type StateTraceStep,
} from "./types";

const MAX_DERIVED_DEPTH = 32;

export interface EvaluateConditionContext {
  snapshot: {
    db: Readonly<Record<string, unknown>>;
    req: Readonly<Record<string, unknown>>;
    derived?: Readonly<Record<string, unknown>>;
  };
  nowMs: number;
  timezone: string;
  catalog?: FactCatalog;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOwn(
  record: Readonly<Record<string, unknown>> | undefined,
  key: string,
): unknown {
  if (!record || !isRecord(record)) return undefined;
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function hasOwnKey(
  record: Readonly<Record<string, unknown>> | undefined,
  key: string,
): boolean {
  return Boolean(record && isRecord(record) && Object.hasOwn(record, key));
}

function isMissing(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "number" && Number.isNaN(value))
  );
}

function isScalarPrimitive(value: unknown): value is string | number | boolean {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function isEmptyValue(value: unknown): boolean {
  if (isMissing(value)) return true;
  if (value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object" && value !== null) {
    return Object.keys(value).length === 0;
  }
  return false;
}

function normalizeTimezone(tz: string | undefined, fallback = "UTC"): string {
  if (!tz || tz === "ISO") return fallback;
  return tz;
}

function resolveDateFactOptions(
  catalog: FactCatalog | undefined,
  factId: string,
) {
  const factDef =
    catalog &&
    !isForbiddenObjectKey(factId) &&
    Object.hasOwn(catalog.facts, factId)
      ? catalog.facts[factId]
      : undefined;
  return {
    storedTimezone: normalizeTimezone(
      factDef?.storedTimezone ?? catalog?.defaultTimezone,
      "UTC",
    ),
    offsetPolicy:
      factDef?.valueType === "date" ? factDef.offsetPolicy : undefined,
  };
}

function parseDateFact(
  raw: unknown,
  factId: string,
  ctx: EvaluateConditionContext,
) {
  const { storedTimezone, offsetPolicy } = resolveDateFactOptions(
    ctx.catalog,
    factId,
  );
  return parseToEpochMs(raw, storedTimezone, offsetPolicy);
}

function readNestedPath(
  root: Readonly<Record<string, unknown>> | undefined,
  dottedKey: string,
): unknown {
  if (!root || !isRecord(root)) return undefined;
  const parts = dottedKey.split(".");
  let cur: unknown = root;
  let sensitive = false;
  for (const part of parts) {
    if (isForbiddenObjectKey(part)) {
      return undefined;
    }
    if (cur instanceof Redacted) {
      cur = Redacted.value(cur);
      sensitive = true;
    }
    if (!isRecord(cur) || !Object.hasOwn(cur, part)) {
      return undefined;
    }
    cur = cur[part];
  }
  return sensitive && !(cur instanceof Redacted) ? Redacted.make(cur) : cur;
}

/**
 * Resolve a fact value from `snapshot` respecting namespace precedence and
 * short-key / safe dotted-object fallbacks without throwing on malformed runtime objects.
 */
function resolveFactValue(
  factId: string,
  ctx: EvaluateConditionContext,
): unknown {
  const { db, req, derived } = ctx.snapshot;
  const ns = factNamespaceOf(factId);

  if (ns === "db") {
    if (hasOwnKey(db, factId)) return readOwn(db, factId);
    const shortKey = factId.slice(3);
    if (hasOwnKey(db, shortKey)) return readOwn(db, shortKey);
    return readNestedPath(db, shortKey);
  }
  if (ns === "req") {
    if (hasOwnKey(req, factId)) return readOwn(req, factId);
    const shortKey = factId.slice(4);
    if (hasOwnKey(req, shortKey)) return readOwn(req, shortKey);
    return readNestedPath(req, shortKey);
  }
  if (ns === "derived") {
    if (hasOwnKey(derived, factId)) return readOwn(derived, factId);
    const shortKey = factId.slice(8);
    if (hasOwnKey(derived, shortKey)) return readOwn(derived, shortKey);
    return readNestedPath(derived, shortKey);
  }

  if (hasOwnKey(derived, factId)) return readOwn(derived, factId);
  if (hasOwnKey(req, factId)) return readOwn(req, factId);
  if (hasOwnKey(db, factId)) return readOwn(db, factId);
  return undefined;
}

function getRawFactValue(
  factId: string,
  ctx: EvaluateConditionContext,
): unknown {
  const raw = resolveFactValue(factId, ctx);
  return !(raw instanceof Redacted) &&
    isSensitiveFact(ctx.catalog?.facts[factId])
    ? Redacted.make(raw)
    : raw;
}

function getCoercedFactValue(
  factId: string,
  ctx: EvaluateConditionContext,
): unknown {
  const raw = getRawFactValue(factId, ctx);
  const fact = ctx.catalog?.facts[factId];
  const redacted = raw instanceof Redacted;
  let value = redacted ? Redacted.value(raw) : raw;
  if (
    fact?.valueType === "number" &&
    fact.coercion === "numericString" &&
    typeof value === "string" &&
    value.trim() !== ""
  ) {
    const number = Number(value);
    if (Number.isFinite(number)) value = number;
  }
  return redacted ? Redacted.make(value) : value;
}

export function getFactValue(
  factId: string,
  ctx: EvaluateConditionContext,
): unknown {
  const value = getCoercedFactValue(factId, ctx);
  return value instanceof Redacted ? Redacted.value(value) : value;
}

function protectLeafTrace(
  trace: LeafTrace,
  ctx: EvaluateConditionContext,
): LeafTrace {
  if (
    !isSensitiveFact(ctx.catalog?.facts[trace.fact]) &&
    !(getRawFactValue(trace.fact, ctx) instanceof Redacted)
  )
    return trace;
  const { detail: _detail, ...safe } = trace;
  return {
    ...safe,
    actual: "***",
    ...(Object.hasOwn(trace, "expected") && { expected: "***" }),
  };
}

function evalDerivedRecursive(
  expr: DerivedExpr,
  ctx: EvaluateConditionContext,
  depth: number,
  readFact: (factId: string, raw?: boolean) => unknown,
): unknown {
  if (depth > MAX_DERIVED_DEPTH) {
    throw new Error(
      `Derived expression exceeded maximum nesting depth (${MAX_DERIVED_DEPTH}).`,
    );
  }

  switch (expr.kind) {
    case "fact":
      return readFact(expr.fact);
    case "const":
      return expr.value;
    case "sum": {
      let total = 0;
      for (const item of expr.inputs) {
        const v = evalDerivedRecursive(item, ctx, depth + 1, readFact);
        if (typeof v === "number" && Number.isFinite(v)) {
          total += v;
        }
      }
      return total;
    }
    case "weightedSum": {
      let total = 0;
      for (const term of expr.terms) {
        const raw = readFact(term.fact);
        const val =
          typeof raw === "number" && Number.isFinite(raw)
            ? raw
            : (term.defaultValue ?? 0);
        if (Number.isFinite(val) && Number.isFinite(term.weight)) {
          total += val * term.weight;
        }
      }
      return total;
    }
    case "clamp": {
      const val = evalDerivedRecursive(expr.expr, ctx, depth + 1, readFact);
      if (typeof val !== "number" || !Number.isFinite(val)) return null;
      return Math.min(expr.max, Math.max(expr.min, val));
    }
    case "coalesce": {
      const shouldUse =
        expr.mode === "falsy"
          ? Boolean
          : expr.mode === "nullish"
            ? (value: unknown) => value !== null && value !== undefined
            : (value: unknown) => !isMissing(value);
      for (const item of expr.inputs) {
        if (expr.mode === "falsy" && item.kind === "fact") {
          if (readFact(item.fact, true)) return readFact(item.fact);
          continue;
        }
        const val = evalDerivedRecursive(item, ctx, depth + 1, readFact);
        if (shouldUse(val)) return val;
      }
      return null;
    }
    case "mapValue": {
      const raw = readFact(expr.fact);
      if (
        raw !== null &&
        raw !== undefined &&
        !(typeof raw === "number" && Number.isNaN(raw))
      ) {
        const key = String(raw);
        if (Object.hasOwn(expr.mapping, key)) {
          return expr.mapping[key];
        }
      }
      return expr.fallback ?? null;
    }
    case "dateAdd": {
      const timezone =
        expr.timezone ?? ctx.timezone ?? ctx.catalog?.defaultTimezone ?? "UTC";
      const anchor = parseDateFact(readFact(expr.fact), expr.fact, ctx);
      const days = evalDerivedRecursive(expr.days, ctx, depth + 1, readFact);
      return anchor === null || typeof days !== "number"
        ? null
        : addCalendarDays(
            anchor,
            days * (expr.direction ?? 1),
            timezone,
            expr.endOfDay,
          );
    }
    case "nextWeekday": {
      const timezone =
        expr.timezone ?? ctx.timezone ?? ctx.catalog?.defaultTimezone ?? "UTC";
      const anchor = parseDateFact(readFact(expr.fact), expr.fact, ctx);
      return anchor === null
        ? null
        : nextWeekday(
            anchor,
            timezone,
            expr.weekday,
            expr.occurrence,
            expr.inclusive,
            expr.endOfDay,
          );
    }
    case "dateBoundary": {
      const timezone =
        expr.timezone ?? ctx.timezone ?? ctx.catalog?.defaultTimezone ?? "UTC";
      const anchor = parseDateFact(readFact(expr.fact), expr.fact, ctx);
      return anchor === null
        ? null
        : dateBoundary(
            anchor,
            timezone,
            expr.unit,
            expr.boundary,
            expr.weekStartsOn,
          );
    }
    case "dateDiff": {
      const evalTimezone = normalizeTimezone(
        expr.timezone ?? ctx.timezone ?? ctx.catalog?.defaultTimezone,
        "UTC",
      );
      const raw = readFact(expr.fact);
      const anchorMs = parseDateFact(raw, expr.fact, ctx);
      if (anchorMs === null) return null;
      const offset = computeDateOffset(
        ctx.nowMs,
        anchorMs,
        expr.unit,
        evalTimezone,
      );
      return Number.isFinite(offset) ? offset : null;
    }
  }
}

/**
 * Evaluate a pure `DerivedExpr` AST against the current fact snapshot and clock.
 */
export function evaluateDerivedExpr(
  expr: DerivedExpr,
  ctx: EvaluateConditionContext,
): unknown {
  let sensitive = false;
  const value = evalDerivedRecursive(expr, ctx, 0, (factId, raw) => {
    const fact = raw
      ? getRawFactValue(factId, ctx)
      : getCoercedFactValue(factId, ctx);
    if (!(fact instanceof Redacted)) return fact;
    sensitive = true;
    return Redacted.value(fact);
  });
  return sensitive ? Redacted.make(value) : value;
}

function evaluatePredicate(
  pred: ConditionPredicate,
  ctx: EvaluateConditionContext,
): LeafTrace {
  switch (pred.op) {
    case "any": {
      const actual =
        pred.fact !== undefined ? getFactValue(pred.fact, ctx) : undefined;
      return {
        fact: pred.fact ?? "*",
        op: pred.op,
        actual,
        passed: true,
      };
    }

    case "truthy":
    case "falsy": {
      const raw = resolveFactValue(pred.fact, ctx);
      const actual = raw instanceof Redacted ? Redacted.value(raw) : raw;
      return {
        fact: pred.fact,
        op: pred.op,
        actual,
        passed: Boolean(actual) === (pred.op === "truthy"),
      };
    }
    case "isValid": {
      const actual = getFactValue(pred.fact, ctx);
      const fact = ctx.catalog?.facts[pred.fact];
      let passed = false;
      switch (fact?.valueType) {
        case "date":
          passed = parseDateFact(actual, pred.fact, ctx) !== null;
          break;
        case "number":
          passed = typeof actual === "number" && Number.isFinite(actual);
          break;
        case "boolean":
          passed = typeof actual === "boolean";
          break;
        case "string":
          passed = typeof actual === "string";
          break;
        case "enum":
          passed =
            typeof actual === "string" &&
            Boolean(fact.allowedValues?.some(({ value }) => value === actual));
          break;
        case "string[]":
          passed =
            Array.isArray(actual) &&
            actual.every((value) => typeof value === "string");
          break;
      }
      return { fact: pred.fact, op: pred.op, actual, passed };
    }
    case "isSet": {
      const actual = getFactValue(pred.fact, ctx);
      return {
        fact: pred.fact,
        op: pred.op,
        actual,
        passed: !isMissing(actual),
      };
    }

    case "isNotSet": {
      const actual = getFactValue(pred.fact, ctx);
      return {
        fact: pred.fact,
        op: pred.op,
        actual,
        passed: isMissing(actual),
      };
    }

    case "eq": {
      const actual = getFactValue(pred.fact, ctx);
      const passed = isMissing(actual)
        ? pred.value === null ||
          pred.value === NOT_SET_SENTINEL ||
          pred.missingPolicy === "includeMissing"
        : actual === pred.value;
      return {
        fact: pred.fact,
        op: pred.op,
        expected: pred.value,
        actual,
        passed,
      };
    }

    case "neq": {
      const actual = getFactValue(pred.fact, ctx);
      const passed = isMissing(actual)
        ? pred.value === null || pred.value === NOT_SET_SENTINEL
          ? false
          : pred.missingPolicy === "includeMissing"
        : actual !== pred.value;
      return {
        fact: pred.fact,
        op: pred.op,
        expected: pred.value,
        actual,
        passed,
      };
    }

    case "in": {
      const actual = getFactValue(pred.fact, ctx);
      let passed = false;
      if (isMissing(actual)) {
        passed =
          pred.value.includes(NOT_SET_SENTINEL) ||
          pred.value.includes(null) ||
          pred.missingPolicy === "includeMissing";
      } else if (isScalarPrimitive(actual)) {
        passed = pred.value.includes(actual as ScalarPrimitive);
      }
      return {
        fact: pred.fact,
        op: pred.op,
        expected: pred.value,
        actual,
        passed,
      };
    }

    case "notIn": {
      const actual = getFactValue(pred.fact, ctx);
      let passed = false;
      if (isMissing(actual)) {
        passed =
          pred.value.includes(NOT_SET_SENTINEL) || pred.value.includes(null)
            ? false
            : pred.missingPolicy === "includeMissing";
      } else if (isScalarPrimitive(actual)) {
        passed = !pred.value.includes(actual as ScalarPrimitive);
      }
      return {
        fact: pred.fact,
        op: pred.op,
        expected: pred.value,
        actual,
        passed,
      };
    }

    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const actual = getFactValue(pred.fact, ctx);
      let passed = false;
      if (
        typeof actual === "number" &&
        Number.isFinite(actual) &&
        typeof pred.value === "number" &&
        Number.isFinite(pred.value)
      ) {
        if (pred.op === "gt") passed = actual > pred.value;
        else if (pred.op === "gte") passed = actual >= pred.value;
        else if (pred.op === "lt") passed = actual < pred.value;
        else passed = actual <= pred.value;
      }
      return {
        fact: pred.fact,
        op: pred.op,
        expected: pred.value,
        actual,
        passed,
      };
    }

    case "between": {
      const actual = getFactValue(pred.fact, ctx);
      const minInc = pred.minInclusive ?? true;
      const maxInc = pred.maxInclusive ?? true;
      let passed = false;
      if (
        typeof actual === "number" &&
        Number.isFinite(actual) &&
        Number.isFinite(pred.min) &&
        Number.isFinite(pred.max)
      ) {
        const minOk = minInc ? actual >= pred.min : actual > pred.min;
        const maxOk = maxInc ? actual <= pred.max : actual < pred.max;
        passed = minOk && maxOk;
      }
      return {
        fact: pred.fact,
        op: pred.op,
        expected: {
          min: pred.min,
          max: pred.max,
          minInclusive: minInc,
          maxInclusive: maxInc,
        },
        actual,
        passed,
      };
    }

    case "contains":
    case "notContains":
    case "startsWith":
    case "endsWith": {
      const actual = getFactValue(pred.fact, ctx);
      let passed = false;
      if (typeof actual === "string" && typeof pred.value === "string") {
        const hay = pred.ignoreCase ? actual.toLowerCase() : actual;
        const needle = pred.ignoreCase ? pred.value.toLowerCase() : pred.value;
        if (pred.op === "contains") passed = hay.includes(needle);
        else if (pred.op === "notContains") passed = !hay.includes(needle);
        else if (pred.op === "startsWith") passed = hay.startsWith(needle);
        else passed = hay.endsWith(needle);
      }
      return {
        fact: pred.fact,
        op: pred.op,
        expected: pred.value,
        actual,
        passed,
      };
    }

    case "regex": {
      const matches = compileSafeRegex(pred.value, pred.ignoreCase ? "i" : "");
      if (!matches) throw new Error(INVALID_REGEX_MESSAGE);
      const actual = getFactValue(pred.fact, ctx);
      return {
        fact: pred.fact,
        op: pred.op,
        expected: pred.value,
        actual,
        passed: typeof actual === "string" && matches(actual),
      };
    }

    case "containsAny":
    case "containsAll": {
      const actual = getFactValue(pred.fact, ctx);
      let passed = false;
      if (Array.isArray(actual)) {
        if (pred.op === "containsAny") {
          passed = pred.value.some((item) => actual.includes(item));
        } else {
          passed = pred.value.every((item) => actual.includes(item));
        }
      }
      return {
        fact: pred.fact,
        op: pred.op,
        expected: pred.value,
        actual,
        passed,
      };
    }

    case "isEmpty":
    case "isNotEmpty": {
      const actual = getFactValue(pred.fact, ctx);
      const empty = isEmptyValue(actual);
      return {
        fact: pred.fact,
        op: pred.op,
        actual,
        passed: pred.op === "isEmpty" ? empty : !empty,
      };
    }

    case "relativeOffset": {
      const actual = getFactValue(pred.fact, ctx);
      const evalTimezone = normalizeTimezone(
        pred.timezone ?? ctx.timezone ?? ctx.catalog?.defaultTimezone,
        "UTC",
      );
      const res = matchesRelativeOffset({
        nowMs: ctx.nowMs,
        anchorRaw: actual,
        ...resolveDateFactOptions(ctx.catalog, pred.fact),
        evalTimezone,
        min: pred.min,
        max: pred.max,
        unit: pred.unit,
        mode: pred.mode,
      });
      return {
        fact: pred.fact,
        op: pred.op,
        expected: {
          min: pred.min,
          max: pred.max,
          unit: pred.unit,
          mode: pred.mode,
          timezone: evalTimezone,
        },
        actual,
        passed: res.matched,
        detail:
          res.offset === null
            ? "unparseable_or_missing_date"
            : `offset=${res.offset} (${pred.unit})`,
      };
    }

    case "onCalendarDate":
    case "beforeDate":
    case "afterDate":
    case "dateBetween": {
      const evalTimezone = normalizeTimezone(
        pred.timezone ?? ctx.timezone ?? ctx.catalog?.defaultTimezone,
        "UTC",
      );
      const hasFact = pred.fact !== undefined && pred.fact !== "";
      const factName = hasFact && pred.fact ? pred.fact : "clock.now";
      let actual: unknown;
      let targetMs: number | null;
      if (hasFact && pred.fact) {
        actual = getFactValue(pred.fact, ctx);
        targetMs = parseDateFact(actual, pred.fact, ctx);
      } else {
        targetMs = ctx.nowMs;
        actual = toCalendarDateString(ctx.nowMs, evalTimezone);
      }

      const expected =
        pred.op === "dateBetween"
          ? { minDate: pred.minDate, maxDate: pred.maxDate }
          : pred.date;

      if (targetMs === null) {
        return {
          fact: factName,
          op: pred.op,
          expected,
          actual,
          passed: false,
          detail: "unparseable_or_missing_date",
        };
      }

      const targetDateStr = toCalendarDateString(targetMs, evalTimezone);
      const targetDay = calendarDateToDayNumber(targetDateStr);
      if (targetDay === null) {
        return {
          fact: factName,
          op: pred.op,
          expected,
          actual,
          passed: false,
          detail: "unparseable_or_missing_date",
        };
      }

      if (pred.op === "dateBetween") {
        const minDay = calendarDateToDayNumber(pred.minDate);
        const maxDay = calendarDateToDayNumber(pred.maxDate);
        const passed =
          minDay !== null &&
          maxDay !== null &&
          targetDay >= minDay &&
          targetDay <= maxDay;
        return {
          fact: factName,
          op: pred.op,
          expected,
          actual,
          passed,
          detail:
            minDay === null || maxDay === null
              ? "invalid_reference_date"
              : `date=${targetDateStr}`,
        };
      }

      const refDay = calendarDateToDayNumber(pred.date);
      if (refDay === null) {
        return {
          fact: factName,
          op: pred.op,
          expected,
          actual,
          passed: false,
          detail: "invalid_reference_date",
        };
      }

      const passed =
        pred.op === "onCalendarDate"
          ? targetDay === refDay
          : pred.op === "beforeDate"
            ? targetDay < refDay
            : targetDay > refDay;

      return {
        fact: factName,
        op: pred.op,
        expected,
        actual,
        passed,
        detail: `date=${targetDateStr}`,
      };
    }
  }
}

function evalConditionRecursive(
  node: ConditionNode,
  ctx: EvaluateConditionContext,
  depth: number,
  leafTraces: LeafTrace[],
): boolean {
  if (depth > MAX_CONDITION_DEPTH) {
    throw new Error(
      `Condition AST exceeded MAX_CONDITION_DEPTH (${MAX_CONDITION_DEPTH}).`,
    );
  }

  if (node.op === "all") {
    let allPassed = true;
    for (const child of node.conditions) {
      if (!evalConditionRecursive(child, ctx, depth + 1, leafTraces)) {
        allPassed = false;
      }
    }
    return allPassed;
  }

  if (node.op === "anyGroup") {
    let anyPassed = false;
    for (const child of node.conditions) {
      if (evalConditionRecursive(child, ctx, depth + 1, leafTraces)) {
        anyPassed = true;
      }
    }
    return anyPassed;
  }

  if (node.op === "not") {
    const childPassed = evalConditionRecursive(
      node.condition,
      ctx,
      depth + 1,
      leafTraces,
    );
    return !childPassed;
  }

  const trace = evaluatePredicate(node, ctx);
  leafTraces.push(protectLeafTrace(trace, ctx));
  return trace.passed;
}

/**
 * Evaluate a `ConditionNode` non-short-circuiting so `leafTraces` captures every
 * leaf verdict in evaluation order. Throws if AST depth exceeds `MAX_CONDITION_DEPTH`.
 */
export function evaluateCondition(
  node: ConditionNode,
  ctx: EvaluateConditionContext,
): { passed: boolean; leafTraces: LeafTrace[] } {
  const leafTraces: LeafTrace[] = [];
  const passed = evalConditionRecursive(node, ctx, 0, leafTraces);
  return { passed, leafTraces };
}

function mergeOutput(
  target: Record<string, unknown>,
  patch?: Readonly<Record<string, unknown>>,
): void {
  if (!patch) return;
  for (const [k, v] of Object.entries(patch)) {
    if (isForbiddenObjectKey(k)) continue;
    target[k] = v;
  }
}

function mergeOutputExpressions(
  target: Record<string, unknown>,
  expressions: Readonly<Record<string, DerivedExpr>> | undefined,
  ctx: EvaluateConditionContext,
): void {
  for (const [key, expr] of Object.entries(expressions ?? {})) {
    if (!isForbiddenObjectKey(key))
      target[key] = evaluateDerivedExpr(expr, ctx);
  }
}

function appendEffects(
  list: DeclarativeEffect[],
  incoming?: readonly DeclarativeEffect[],
): void {
  if (!incoming) return;
  for (const eff of incoming) {
    list.push({ ...eff });
  }
}

type CollectMode = "overwrite" | "sum" | "appendArray";

function applyCollectValue(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
  mode: CollectMode,
  stateId: string,
): void {
  if (isForbiddenObjectKey(key)) return;
  if (mode === "overwrite") {
    target[key] = value;
    return;
  }
  if (mode === "sum") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(
        `DecisionTable "${stateId}" collectMode "sum" requires finite numeric output for "${key}".`,
      );
    }
    const existing = Object.hasOwn(target, key) ? target[key] : undefined;
    if (
      existing !== undefined &&
      (typeof existing !== "number" || !Number.isFinite(existing))
    ) {
      throw new Error(
        `DecisionTable "${stateId}" collectMode "sum" requires finite numeric existing value for "${key}".`,
      );
    }
    target[key] = (existing ?? 0) + value;
    return;
  }
  const base = Array.isArray(target[key])
    ? [...(target[key] as unknown[])]
    : Object.hasOwn(target, key) && target[key] !== undefined
      ? [target[key]]
      : [];
  if (Array.isArray(value)) {
    base.push(...value);
  } else {
    base.push(value);
  }
  target[key] = base;
}

function mergeCollectOutput(
  target: Record<string, unknown>,
  patch: Readonly<Record<string, unknown>> | undefined,
  mode: CollectMode,
  stateId: string,
): void {
  if (!patch) return;
  for (const [k, v] of Object.entries(patch)) {
    applyCollectValue(target, k, v, mode, stateId);
  }
}

function mergeCollectOutputExpressions(
  target: Record<string, unknown>,
  expressions: Readonly<Record<string, DerivedExpr>> | undefined,
  ctx: EvaluateConditionContext,
  mode: CollectMode,
  stateId: string,
): void {
  for (const [key, expr] of Object.entries(expressions ?? {})) {
    if (isForbiddenObjectKey(key)) continue;
    applyCollectValue(
      target,
      key,
      evaluateDerivedExpr(expr, ctx),
      mode,
      stateId,
    );
  }
}

interface InternalFlowState {
  subflowDepth: number;
  callStack: ReadonlySet<string>;
  fallbackTimezone?: string;
  initialDerived?: Readonly<Record<string, unknown>>;
  eventRef: { consumed: boolean };
}

function buildErrorResult(params: {
  finalState: string;
  outcome: Record<string, unknown>;
  effects: DeclarativeEffect[];
  derivedValues: Record<string, unknown>;
  trace: ExecutionTrace;
  error: string;
}): EvaluationResult {
  return {
    status: "error",
    finalState: params.finalState,
    exitPort: null,
    outcome: params.outcome,
    effects: params.effects,
    derivedValues: params.derivedValues,
    trace: params.trace,
    error: params.error,
  };
}

function evaluateFlowInternal(
  docOrGraph: LogicDocument | LogicGraph,
  input: EvaluationInput,
  catalog: FactCatalog | undefined,
  internal: InternalFlowState,
): EvaluationResult {
  const isDoc = "logic" in docOrGraph;
  const graph = isDoc ? docOrGraph.logic : docOrGraph;
  const flowId = isDoc ? docOrGraph.id : "inline-graph";
  const logicHash = isDoc
    ? docOrGraph.contract.logicHash
    : computeLogicHash(graph);
  const docTimezone = isDoc ? docOrGraph.timezone : undefined;
  const timezone = normalizeTimezone(
    input.clock.timezone ??
      docTimezone ??
      internal.fallbackTimezone ??
      catalog?.defaultTimezone,
    "UTC",
  );

  const derivedValues: Record<string, unknown> = internal.initialDerived
    ? { ...internal.initialDerived }
    : {};
  const outcome: Record<string, unknown> = {};
  const effects: DeclarativeEffect[] = [];
  const visitedStates: string[] = [];
  const steps: StateTraceStep[] = [];

  const trace: ExecutionTrace = {
    schemaVersion: LOGIC_SCHEMA_VERSION,
    flowId,
    logicHash,
    clock: { nowIso: input.clock.nowIso, timezone },
    visitedStates,
    steps,
  };

  let currentStateId = input.currentState ?? graph.initialState;

  let nowMs: number | null = null;
  let clockError: string | null = null;
  if (!isValidTimezone(timezone)) {
    clockError = `Invalid timezone "${timezone}".`;
  } else {
    try {
      nowMs = parseToEpochMs(input.clock.nowIso, timezone);
    } catch (err) {
      clockError = err instanceof Error ? err.message : String(err);
    }
  }
  if (nowMs === null || clockError !== null) {
    return buildErrorResult({
      finalState: currentStateId,
      outcome,
      effects,
      derivedValues,
      trace,
      error: clockError ?? `Invalid clock.nowIso "${input.clock.nowIso}".`,
    });
  }

  for (let stepCount = 0; ; stepCount++) {
    if (stepCount >= MAX_FLOW_STEPS) {
      return buildErrorResult({
        finalState: currentStateId,
        outcome,
        effects,
        derivedValues,
        trace,
        error: `Execution exceeded MAX_FLOW_STEPS (${MAX_FLOW_STEPS}).`,
      });
    }

    const state = Object.hasOwn(graph.states, currentStateId)
      ? graph.states[currentStateId]
      : undefined;

    if (!state) {
      return buildErrorResult({
        finalState: currentStateId,
        outcome,
        effects,
        derivedValues,
        trace,
        error: `Unknown state "${currentStateId}".`,
      });
    }

    visitedStates.push(currentStateId);

    const ctx: EvaluateConditionContext = {
      snapshot: {
        db: input.snapshot.db,
        req: input.snapshot.req,
        derived: derivedValues,
      },
      nowMs,
      timezone,
      catalog,
    };

    const stateSpan = input.span?.start(`logic.state.${currentStateId}`, {
      kind: state.kind,
    });
    try {
      switch (state.kind) {
        case "branch": {
          const allLeafTraces: LeafTrace[] = [];
          const ruleTraces: RuleTrace[] = [];
          let matchedRule: (typeof state.rules)[number] | undefined;

          for (const rule of state.rules) {
            if (rule.enabled === false || matchedRule) {
              ruleTraces.push({
                ruleId: rule.id,
                label: rule.label,
                enabled: rule.enabled !== false,
                matched: false,
                selected: false,
                ...(rule.enabled !== false && { skipped: true }),
                leafTraces: [],
              });
              continue;
            }
            const res = evaluateCondition(rule.when, ctx);
            allLeafTraces.push(...res.leafTraces);
            ruleTraces.push({
              ruleId: rule.id,
              label: rule.label,
              enabled: true,
              matched: res.passed,
              selected: res.passed,
              leafTraces: res.leafTraces,
            });
            if (res.passed) {
              matchedRule = rule;
            }
          }

          if (matchedRule) {
            mergeOutput(outcome, matchedRule.output);
            mergeOutputExpressions(outcome, matchedRule.outputExpressions, ctx);
            appendEffects(effects, matchedRule.effects);
            steps.push({
              stateId: currentStateId,
              kind: "branch",
              matchedRuleId: matchedRule.id,
              leafTraces: allLeafTraces,
              ruleTraces,
              nextState: matchedRule.target,
            });
            currentStateId = matchedRule.target;
          } else {
            mergeOutput(outcome, state.defaultOutput);
            mergeOutputExpressions(
              outcome,
              state.defaultOutputExpressions,
              ctx,
            );
            appendEffects(effects, state.defaultEffects);
            steps.push({
              stateId: currentStateId,
              kind: "branch",
              leafTraces: allLeafTraces,
              ruleTraces,
              nextState: state.defaultTarget,
            });
            currentStateId = state.defaultTarget;
          }
          break;
        }

        case "decisionTable": {
          const rowTraces: RowTrace[] = [];
          const matchedEntries: Array<{
            row: (typeof state.rows)[number];
            trace: RowTrace;
          }> = [];

          for (const row of state.rows) {
            if (row.enabled === false) {
              rowTraces.push({
                rowId: row.id,
                label: row.label,
                enabled: false,
                matched: false,
                selected: false,
                cellTraces: [],
              });
              continue;
            }

            const columns: string[] = [...state.inputs];
            for (const cellKey of Object.keys(row.cells)) {
              if (!columns.includes(cellKey)) columns.push(cellKey);
            }

            const cellTraces: LeafTrace[] = [];
            let rowMatched = true;

            for (const colKey of columns) {
              const pred = Object.hasOwn(row.cells, colKey)
                ? row.cells[colKey]
                : undefined;
              if (!pred) {
                cellTraces.push(
                  protectLeafTrace(
                    {
                      fact: colKey,
                      op: "any",
                      actual: getFactValue(colKey, ctx),
                      passed: true,
                    },
                    ctx,
                  ),
                );
                continue;
              }

              const effectivePred: ConditionPredicate =
                pred.op === "any" && !pred.fact
                  ? { op: "any", fact: colKey }
                  : pred;
              const res = evaluateCondition(effectivePred, ctx);
              cellTraces.push(...res.leafTraces);
              if (!res.passed) rowMatched = false;
            }

            const rowTrace: RowTrace = {
              rowId: row.id,
              label: row.label,
              enabled: true,
              matched: rowMatched,
              selected: false,
              cellTraces,
            };
            rowTraces.push(rowTrace);
            if (rowMatched) {
              matchedEntries.push({ row, trace: rowTrace });
            }
          }

          let nextState: string | undefined;
          let selectedRowIds: string[] = [];

          if (state.hitPolicy === "UNIQUE" && matchedEntries.length > 1) {
            const conflictingIds = matchedEntries.map((e) => e.row.id);
            steps.push({
              stateId: currentStateId,
              kind: "decisionTable",
              matchedRowIds: conflictingIds,
              rowTraces,
            });
            return buildErrorResult({
              finalState: currentStateId,
              outcome,
              effects,
              derivedValues,
              trace,
              error: `UNIQUE decisionTable "${currentStateId}" matched multiple rows: ${conflictingIds.join(", ")}.`,
            });
          }

          if (matchedEntries.length === 0) {
            mergeOutput(outcome, state.defaultOutput);
            mergeOutputExpressions(
              outcome,
              state.defaultOutputExpressions,
              ctx,
            );
            appendEffects(effects, state.defaultEffects);
            nextState = state.defaultTarget;
          } else if (state.hitPolicy === "COLLECT") {
            const collectMode = state.collectMode ?? "overwrite";
            for (const entry of matchedEntries) {
              entry.trace.selected = true;
              mergeCollectOutput(
                outcome,
                entry.row.output,
                collectMode,
                currentStateId,
              );
              mergeCollectOutputExpressions(
                outcome,
                entry.row.outputExpressions,
                ctx,
                collectMode,
                currentStateId,
              );
              appendEffects(effects, entry.row.effects);
            }
            selectedRowIds = matchedEntries.map((e) => e.row.id);
            nextState =
              matchedEntries.find((e) => e.row.target !== undefined)?.row
                .target ?? state.defaultTarget;
          } else {
            let chosen = matchedEntries[0];
            if (!chosen) {
              return buildErrorResult({
                finalState: currentStateId,
                outcome,
                effects,
                derivedValues,
                trace,
                error: `DecisionTable "${currentStateId}" failed to select a matched row.`,
              });
            }
            if (state.hitPolicy === "PRIORITY") {
              for (let i = 1; i < matchedEntries.length; i++) {
                const candidate = matchedEntries[i];
                if (
                  candidate &&
                  (candidate.row.priority ?? 0) > (chosen.row.priority ?? 0)
                ) {
                  chosen = candidate;
                }
              }
            }
            chosen.trace.selected = true;
            mergeOutput(outcome, chosen.row.output);
            mergeOutputExpressions(outcome, chosen.row.outputExpressions, ctx);
            appendEffects(effects, chosen.row.effects);
            selectedRowIds = [chosen.row.id];
            nextState = chosen.row.target ?? state.defaultTarget;
          }

          if (!nextState) {
            steps.push({
              stateId: currentStateId,
              kind: "decisionTable",
              matchedRowIds: selectedRowIds,
              rowTraces,
            });
            return buildErrorResult({
              finalState: currentStateId,
              outcome,
              effects,
              derivedValues,
              trace,
              error: `DecisionTable "${currentStateId}" resolved no target state and has no defaultTarget.`,
            });
          }

          steps.push({
            stateId: currentStateId,
            kind: "decisionTable",
            matchedRowIds: selectedRowIds,
            rowTraces,
            nextState,
          });
          currentStateId = nextState;
          break;
        }

        case "compute": {
          for (const assignment of state.assignments) {
            if (isForbiddenObjectKey(assignment.key)) continue;
            const derivedKey = assignment.key.startsWith("derived.")
              ? assignment.key
              : `derived.${assignment.key}`;
            if (isForbiddenObjectKey(derivedKey)) continue;
            const val = evaluateDerivedExpr(assignment.expr, ctx);
            derivedValues[derivedKey] = val;
          }
          steps.push({
            stateId: currentStateId,
            kind: "compute",
            nextState: state.next,
          });
          currentStateId = state.next;
          break;
        }

        case "step": {
          const stepLeafTraces: LeafTrace[] = [];
          const ruleTraces: RuleTrace[] = [];
          let matchedTransition: (typeof state.transitions)[number] | undefined;

          if (input.event !== undefined && !internal.eventRef.consumed) {
            for (const tr of state.transitions) {
              if (tr.event !== input.event) continue;
              if (matchedTransition) {
                ruleTraces.push({
                  ruleId: tr.id,
                  label: tr.label,
                  enabled: true,
                  matched: false,
                  selected: false,
                  skipped: true,
                  leafTraces: [],
                });
                continue;
              }
              const res = tr.when
                ? evaluateCondition(tr.when, ctx)
                : { passed: true, leafTraces: [] };
              stepLeafTraces.push(...res.leafTraces);
              ruleTraces.push({
                ruleId: tr.id,
                label: tr.label,
                enabled: true,
                matched: res.passed,
                selected: res.passed,
                leafTraces: res.leafTraces,
              });
              if (res.passed) {
                matchedTransition = tr;
              }
            }
          }

          if (matchedTransition) {
            internal.eventRef.consumed = true;
            mergeOutput(outcome, matchedTransition.output);
            mergeOutputExpressions(
              outcome,
              matchedTransition.outputExpressions,
              ctx,
            );
            appendEffects(effects, matchedTransition.effects);
            steps.push({
              stateId: currentStateId,
              kind: "step",
              matchedRuleId: matchedTransition.id,
              ruleTraces,
              leafTraces:
                stepLeafTraces.length > 0 ? stepLeafTraces : undefined,
              nextState: matchedTransition.target,
            });
            currentStateId = matchedTransition.target;
          } else {
            mergeOutput(outcome, state.defaultOutput);
            mergeOutputExpressions(
              outcome,
              state.defaultOutputExpressions,
              ctx,
            );
            appendEffects(effects, state.defaultEffects);
            steps.push({
              stateId: currentStateId,
              kind: "step",
              ruleTraces,
              leafTraces:
                stepLeafTraces.length > 0 ? stepLeafTraces : undefined,
            });
            return {
              status: "waiting_for_event",
              finalState: currentStateId,
              exitPort: null,
              outcome,
              effects,
              derivedValues,
              trace,
            };
          }
          break;
        }

        case "subflow": {
          if (input.allowStubs && state.stub?.enabled) {
            mergeOutput(outcome, state.stub.outcome);
            const stubPort = state.stub.exitPort;
            const nextState = Object.hasOwn(state.outputRoutes, stubPort)
              ? state.outputRoutes[stubPort]
              : state.defaultTarget;

            if (!nextState) {
              steps.push({
                stateId: currentStateId,
                kind: "subflow",
                usedStub: true,
              });
              return buildErrorResult({
                finalState: currentStateId,
                outcome,
                effects,
                derivedValues,
                trace,
                error: `Subflow "${currentStateId}" stub exitPort "${stubPort}" has no route and no defaultTarget.`,
              });
            }

            steps.push({
              stateId: currentStateId,
              kind: "subflow",
              usedStub: true,
              nextState,
            });
            currentStateId = nextState;
            break;
          }

          const nextDepth = internal.subflowDepth + 1;
          if (nextDepth > MAX_SUBFLOW_DEPTH) {
            steps.push({
              stateId: currentStateId,
              kind: "subflow",
            });
            return buildErrorResult({
              finalState: currentStateId,
              outcome,
              effects,
              derivedValues,
              trace,
              error: `Subflow execution exceeded MAX_SUBFLOW_DEPTH (${MAX_SUBFLOW_DEPTH}).`,
            });
          }

          const refKey = formatSubflowKey(state.flowRef);
          const childDoc = resolveSubflowDocument(
            state.flowRef,
            input.subflows,
          );

          if (!childDoc) {
            steps.push({
              stateId: currentStateId,
              kind: "subflow",
            });
            return buildErrorResult({
              finalState: currentStateId,
              outcome,
              effects,
              derivedValues,
              trace,
              error: `Subflow "${refKey}" could not be resolved.`,
            });
          }

          if (
            state.flowRef.pinnedLogicHash &&
            childDoc.contract.logicHash !== state.flowRef.pinnedLogicHash
          ) {
            steps.push({
              stateId: currentStateId,
              kind: "subflow",
            });
            return buildErrorResult({
              finalState: currentStateId,
              outcome,
              effects,
              derivedValues,
              trace,
              error: `Subflow "${childDoc.id}" pinnedLogicHash mismatch: expected "${state.flowRef.pinnedLogicHash}", got "${childDoc.contract.logicHash}".`,
            });
          }

          if (internal.callStack.has(childDoc.id)) {
            steps.push({
              stateId: currentStateId,
              kind: "subflow",
            });
            return buildErrorResult({
              finalState: currentStateId,
              outcome,
              effects,
              derivedValues,
              trace,
              error: `Subflow cycle detected invoking "${childDoc.id}".`,
            });
          }

          const childDb: Record<string, unknown> = {};
          const childReq: Record<string, unknown> = {};
          const childDerived: Record<string, unknown> = {};
          if (state.isolateInputs !== true) {
            mergeOutput(childDb, input.snapshot.db);
            mergeOutput(childReq, input.snapshot.req);
            mergeOutput(childDerived, derivedValues);
          }

          if (state.inputMap) {
            for (const [childKey, src] of Object.entries(state.inputMap)) {
              if (isForbiddenObjectKey(childKey)) continue;
              const mappedValue =
                factNamespaceOf(src) !== null ? getRawFactValue(src, ctx) : src;
              if (childKey.startsWith("db.")) {
                childDb[childKey] = mappedValue;
              } else if (childKey.startsWith("derived.")) {
                childDerived[childKey] = mappedValue;
              } else {
                childReq[childKey] = mappedValue;
              }
            }
          }

          const nextStack = new Set(internal.callStack);
          nextStack.add(childDoc.id);

          const childSpan = stateSpan?.start(`logic.subflow.${childDoc.id}`);
          const childInput: EvaluationInput = {
            snapshot: {
              db: childDb,
              req: childReq,
            },
            clock: input.clock,
            event: internal.eventRef.consumed ? undefined : input.event,
            subflows: input.subflows,
            allowStubs: input.allowStubs,
            span: childSpan,
          };

          const childResult = evaluateFlowInternal(
            childDoc,
            childInput,
            catalog,
            {
              subflowDepth: nextDepth,
              callStack: nextStack,
              fallbackTimezone: timezone,
              initialDerived: childDerived,
              eventRef: internal.eventRef,
            },
          );
          childSpan?.end(childResult.status === "error" ? "error" : "ok");

          if (childResult.status === "error") {
            stateSpan?.end("error");
            steps.push({
              stateId: currentStateId,
              kind: "subflow",
              subflowTrace: childResult.trace,
            });
            return buildErrorResult({
              finalState: currentStateId,
              outcome,
              effects,
              derivedValues,
              trace,
              error: childResult.error ?? "Subflow execution failed.",
            });
          }

          mergeOutput(outcome, childResult.outcome);
          appendEffects(effects, childResult.effects);
          mergeOutput(derivedValues, childResult.derivedValues);

          if (childResult.status === "waiting_for_event") {
            steps.push({
              stateId: currentStateId,
              kind: "subflow",
              subflowTrace: childResult.trace,
            });
            return {
              status: "waiting_for_event",
              finalState: currentStateId,
              exitPort: null,
              outcome,
              effects,
              derivedValues,
              trace,
            };
          }

          const exitPort = childResult.exitPort ?? "";
          const nextState = Object.hasOwn(state.outputRoutes, exitPort)
            ? state.outputRoutes[exitPort]
            : state.defaultTarget;

          if (!nextState) {
            stateSpan?.end("error");
            steps.push({
              stateId: currentStateId,
              kind: "subflow",
              subflowTrace: childResult.trace,
            });
            return buildErrorResult({
              finalState: currentStateId,
              outcome,
              effects,
              derivedValues,
              trace,
              error: `Subflow "${currentStateId}" has no outputRoute for exitPort "${exitPort}" and no defaultTarget.`,
            });
          }

          steps.push({
            stateId: currentStateId,
            kind: "subflow",
            nextState,
            subflowTrace: childResult.trace,
          });
          currentStateId = nextState;
          break;
        }

        case "outcomeChain": {
          const res = evaluateOutcomeChainState({
            stateId: currentStateId,
            state,
            ctx,
            outcome,
            effects,
            deps: { evaluateCondition, evaluateDerivedExpr },
          });
          steps.push(res.step);
          currentStateId = res.nextState;
          break;
        }

        case "terminal": {
          mergeOutput(outcome, state.output);
          mergeOutputExpressions(outcome, state.outputExpressions, ctx);
          appendEffects(effects, state.effects);
          steps.push({
            stateId: currentStateId,
            kind: "terminal",
          });
          return {
            status: "completed",
            finalState: currentStateId,
            exitPort: state.exitPort,
            outcome,
            effects,
            derivedValues,
            trace,
          };
        }
      }
    } catch (err) {
      stateSpan?.end("error");
      return buildErrorResult({
        finalState: currentStateId,
        outcome,
        effects,
        derivedValues,
        trace,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      stateSpan?.end();
    }
  }
}

/**
 * Pure Phase 2 state-machine evaluator for a `LogicDocument` or `LogicGraph`.
 */
export function evaluateFlow(
  doc: LogicDocument | LogicGraph,
  input: EvaluationInput,
  catalog?: FactCatalog,
): EvaluationResult {
  const initialCallStack = new Set<string>();
  if ("logic" in doc) {
    initialCallStack.add(doc.id);
  }
  return evaluateFlowInternal(doc, input, catalog, {
    subflowDepth: 0,
    callStack: initialCallStack,
    eventRef: { consumed: false },
  });
}

/** Validate completed outcomes against a caller-owned schema (for example, Zod). */
export function evaluateFlowWithOutput<Output extends object>(
  flow: LogicDocument | LogicGraph,
  input: EvaluationInput,
  schema: { parse(value: unknown): Output },
  catalog?: FactCatalog,
):
  | (Omit<EvaluationResult, "outcome"> & {
      status: "completed";
      outcome: Output;
    })
  | (EvaluationResult & { status: "waiting_for_event" | "error" }) {
  const result = evaluateFlow(flow, input, catalog);
  if (result.status !== "completed")
    return { ...result, status: result.status };
  return {
    ...result,
    status: result.status,
    outcome: schema.parse(result.outcome),
  };
}
