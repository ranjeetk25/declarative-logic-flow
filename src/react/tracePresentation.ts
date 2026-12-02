import {
  type BranchRule,
  type BranchStateNode,
  type ComputeStateNode,
  type DecisionTableRow,
  type DecisionTableStateNode,
  type DerivedExpr,
  type EvaluationResult,
  type FactCatalog,
  type FactReaderRef,
  type FactSnapshot,
  type FlowContractSummary,
  type LeafTrace,
  type LogicDocument,
  type LogicStateNode,
  type OutputFieldSummary,
  type RowTrace,
  type RuleTrace,
  type StateTraceStep,
  canonicalizeJson,
  describeConditionNode,
  factNamespaceOf,
  formatFactLabel,
  humanizeIdentifier,
  isSensitiveFact,
  parseToEpochMs,
  resolveSubflowDocument,
  summarizeFlowContract,
  toCalendarDateString,
} from "../core";
import {
  type DeadlineCountdownInfo,
  formatDeadlineCountdown,
  formatShortCalendarDate,
  isForbiddenObjectKey,
  pluralize,
  stripForbiddenKeys,
} from "./studioState";

export function traceEntryStatus(
  entry: Pick<RuleTrace, "enabled" | "matched" | "selected" | "skipped">,
): string {
  if (!entry.enabled) return "Disabled";
  if (entry.skipped) return "Skipped after earlier match";
  if (entry.selected) return "Selected";
  if (entry.matched) return "Matched";
  return "Did not match";
}

export function formatEvaluationErrorMessage(
  error: string,
  advancedMode: boolean,
): string {
  if (advancedMode) return error;
  if (/pinnedLogicHash|sha256:/i.test(error)) {
    return "A step in this flow was updated and needs to be synced in Advanced mode before running.";
  }
  return error.replace(/\bSubflow\b/gi, "Step");
}

// ============================================================================
// Snapshot Fact Resolution, Mutation & Strict Client Validation
// ============================================================================

function isPlainRecord(val: unknown): val is Readonly<Record<string, unknown>> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function readNestedPath(
  record: Readonly<Record<string, unknown>> | undefined,
  dottedPath: string,
): { exists: boolean; value: unknown } {
  if (!record || !dottedPath.includes(".")) {
    return { exists: false, value: undefined };
  }
  const parts = dottedPath.split(".");
  let cur: unknown = record;
  for (const part of parts) {
    if (!part || isForbiddenObjectKey(part) || !isPlainRecord(cur)) {
      return { exists: false, value: undefined };
    }
    if (!Object.hasOwn(cur, part)) {
      return { exists: false, value: undefined };
    }
    cur = cur[part];
  }
  return { exists: true, value: cur };
}

export function resolveSnapshotFactEntry(
  snapshot: FactSnapshot,
  factId: string,
  derivedValues?: Readonly<Record<string, unknown>>,
): {
  exists: boolean;
  namespace: "db" | "req" | "derived";
  storedKey: string;
  value: unknown;
} {
  const ns = factNamespaceOf(factId);
  if (ns === "db") {
    if (Object.hasOwn(snapshot.db, factId)) {
      return {
        exists: true,
        namespace: "db",
        storedKey: factId,
        value: snapshot.db[factId],
      };
    }
    const shortKey = factId.slice(3);
    if (Object.hasOwn(snapshot.db, shortKey)) {
      return {
        exists: true,
        namespace: "db",
        storedKey: shortKey,
        value: snapshot.db[shortKey],
      };
    }
    const nested = readNestedPath(snapshot.db, shortKey);
    if (nested.exists) {
      return {
        exists: true,
        namespace: "db",
        storedKey: factId,
        value: nested.value,
      };
    }
    return {
      exists: false,
      namespace: "db",
      storedKey: factId,
      value: undefined,
    };
  }

  if (ns === "req") {
    if (Object.hasOwn(snapshot.req, factId)) {
      return {
        exists: true,
        namespace: "req",
        storedKey: factId,
        value: snapshot.req[factId],
      };
    }
    const shortKey = factId.slice(4);
    if (Object.hasOwn(snapshot.req, shortKey)) {
      return {
        exists: true,
        namespace: "req",
        storedKey: shortKey,
        value: snapshot.req[shortKey],
      };
    }
    const nested = readNestedPath(snapshot.req, shortKey);
    if (nested.exists) {
      return {
        exists: true,
        namespace: "req",
        storedKey: factId,
        value: nested.value,
      };
    }
    return {
      exists: false,
      namespace: "req",
      storedKey: factId,
      value: undefined,
    };
  }

  if (ns === "derived") {
    const shortKey = factId.slice(8);
    if (derivedValues && Object.hasOwn(derivedValues, factId)) {
      return {
        exists: true,
        namespace: "derived",
        storedKey: factId,
        value: derivedValues[factId],
      };
    }
    if (derivedValues && Object.hasOwn(derivedValues, shortKey)) {
      return {
        exists: true,
        namespace: "derived",
        storedKey: shortKey,
        value: derivedValues[shortKey],
      };
    }
    return {
      exists: false,
      namespace: "derived",
      storedKey: factId,
      value: undefined,
    };
  }

  if (derivedValues && Object.hasOwn(derivedValues, factId)) {
    return {
      exists: true,
      namespace: "derived",
      storedKey: factId,
      value: derivedValues[factId],
    };
  }
  if (Object.hasOwn(snapshot.req, factId)) {
    return {
      exists: true,
      namespace: "req",
      storedKey: factId,
      value: snapshot.req[factId],
    };
  }
  if (Object.hasOwn(snapshot.db, factId)) {
    return {
      exists: true,
      namespace: "db",
      storedKey: factId,
      value: snapshot.db[factId],
    };
  }
  return {
    exists: false,
    namespace: "req",
    storedKey: factId,
    value: undefined,
  };
}

export function writeSnapshotFactValue(
  snapshot: FactSnapshot,
  factId: string,
  nextValue: unknown,
  catalog?: FactCatalog,
): FactSnapshot {
  if (isForbiddenObjectKey(factId)) return snapshot;
  const ns =
    factNamespaceOf(factId) === "db" ||
    catalog?.facts[factId]?.namespace === "db"
      ? "db"
      : "req";
  const prefix = `${ns}.`;
  const shortKey = factId.startsWith(prefix)
    ? factId.slice(prefix.length)
    : factId;
  const sourceSection = snapshot[ns];
  const nextSection: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(sourceSection)) {
    if (!isForbiddenObjectKey(key)) {
      nextSection[key] = val;
    }
  }

  // Determine canonical storage key respecting existing snapshot convention
  const usesShortKey =
    !Object.hasOwn(nextSection, factId) &&
    (Object.hasOwn(nextSection, shortKey) ||
      (Object.keys(nextSection).length > 0 &&
        Object.keys(nextSection).every((k) => !k.startsWith(prefix))));
  const targetKey =
    !isForbiddenObjectKey(shortKey) && usesShortKey ? shortKey : factId;

  delete nextSection[factId];
  if (!isForbiddenObjectKey(shortKey)) {
    delete nextSection[shortKey];
  }

  if (nextValue !== undefined) {
    nextSection[targetKey] = stripForbiddenKeys(nextValue);
  }

  return ns === "db"
    ? { ...snapshot, db: nextSection }
    : { ...snapshot, req: nextSection };
}

export interface FactValidationIssue {
  factId: string;
  label: string;
  message: string;
}

const STRICT_FINITE_NUMBER_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

export function isStrictValidNumberInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_FINITE_NUMBER_RE.test(trimmed)) return false;
  return Number.isFinite(Number(trimmed));
}

export function normalizeTimezoneForDisplay(
  tz: string | undefined,
  fallback = "UTC",
): string {
  if (!tz || tz === "ISO") return fallback;
  return tz;
}

export function isStrictValidDateValue(
  value: unknown,
  storedTimezone = "UTC",
): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  // Require recognizable YYYY-MM-DD prefix or valid ISO date to prevent accidental numeric strings like "42" parsing as 2042
  if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return false;
  return (
    parseToEpochMs(trimmed, normalizeTimezoneForDisplay(storedTimezone)) !==
    null
  );
}

export function validateFactInputs(params: {
  snapshot: FactSnapshot;
  factIds: readonly string[];
  catalog: FactCatalog;
  rawDrafts: Readonly<Record<string, string>>;
  badNativeDateFactIds?: ReadonlySet<string>;
  jsonErrorMessage?: string | null;
}): FactValidationIssue[] {
  const {
    snapshot,
    factIds,
    catalog,
    rawDrafts,
    badNativeDateFactIds,
    jsonErrorMessage,
  } = params;
  const issues: FactValidationIssue[] = [];
  const seen = new Set<string>();

  const candidateIds = new Set<string>([
    ...factIds,
    ...Object.keys(rawDrafts),
    ...(badNativeDateFactIds ?? []),
  ]);

  for (const factId of candidateIds) {
    if (seen.has(factId) || factNamespaceOf(factId) === "derived") continue;
    const def = catalog.facts[factId];
    const label = formatFactLabel(factId, catalog);

    if (badNativeDateFactIds?.has(factId)) {
      seen.add(factId);
      issues.push({
        factId,
        label,
        message: "Enter a complete, valid calendar date (YYYY-MM-DD).",
      });
      continue;
    }

    const draft = Object.hasOwn(rawDrafts, factId)
      ? rawDrafts[factId]
      : undefined;
    if (draft !== undefined) {
      const trimmed = draft.trim();
      if (trimmed !== "") {
        if (def?.valueType === "number") {
          if (!isStrictValidNumberInput(trimmed)) {
            seen.add(factId);
            issues.push({
              factId,
              label,
              message: `"${trimmed}" is not a valid number.`,
            });
            continue;
          }
        } else if (def?.valueType === "date") {
          const tz = def.storedTimezone ?? catalog.defaultTimezone ?? "UTC";
          if (!isStrictValidDateValue(trimmed, tz)) {
            seen.add(factId);
            issues.push({
              factId,
              label,
              message: `"${trimmed}" is not a valid date (use YYYY-MM-DD).`,
            });
            continue;
          }
        }
      }
    }

    const entry = resolveSnapshotFactEntry(snapshot, factId);
    if (!entry.exists || entry.value === undefined || entry.value === null) {
      continue;
    }

    if (def?.valueType === "date") {
      if (entry.value === "") continue;
      const tz = def.storedTimezone ?? catalog.defaultTimezone ?? "UTC";
      if (!isStrictValidDateValue(entry.value, tz)) {
        seen.add(factId);
        issues.push({
          factId,
          label,
          message:
            "Invalid date value — choose a valid calendar date or clear.",
        });
      }
    } else if (def?.valueType === "number") {
      const val = entry.value;
      const validNumber =
        (typeof val === "number" && Number.isFinite(val)) ||
        (def.coercion === "numericString" &&
          typeof val === "string" &&
          isStrictValidNumberInput(val));
      if (!validNumber) {
        seen.add(factId);
        issues.push({
          factId,
          label,
          message: "Invalid numeric value — enter a finite number or clear.",
        });
      }
    } else if (def?.valueType === "boolean") {
      if (typeof entry.value !== "boolean") {
        seen.add(factId);
        issues.push({
          factId,
          label,
          message: "Expected Yes (true) or No (false).",
        });
      }
    }
  }

  if (jsonErrorMessage) {
    issues.push({
      factId: "__snapshot_json__",
      label: "Raw input JSON",
      message: jsonErrorMessage,
    });
  }

  return issues;
}

// ============================================================================
// Plain-Language "Used by" Tags & Value Formatting
// ============================================================================

export function cleanStepDisplayName(rawLabel: string): string {
  const trimmed = rawLabel.trim();
  if (!trimmed) return "Step";
  const strippedPrefix = trimmed.replace(/^Fee deadline:\s*/i, "");
  if (
    /^[a-z][a-zA-Z0-9._-]+$/.test(strippedPrefix) &&
    !strippedPrefix.includes(" ")
  ) {
    return humanizeIdentifier(strippedPrefix);
  }
  return strippedPrefix;
}

export function formatUsedBySummary(
  readers: readonly FactReaderRef[] | undefined,
  currentFlowId: string,
  isComposite: boolean,
): string | null {
  if (!readers || readers.length === 0) return null;

  const concrete = readers.filter(
    (r) =>
      r.role === "condition" ||
      r.role === "expression" ||
      r.role === "decisionTable",
  );
  const effective = concrete.length > 0 ? concrete : readers;

  const seenKeys = new Set<string>();
  const labels: string[] = [];

  for (const ref of effective) {
    const dedupeKey = `${ref.flowId}::${ref.stateId}::${ref.ruleId ?? ref.role}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const stepName = isComposite
      ? cleanStepDisplayName(ref.flowName || ref.stateLabel)
      : ref.flowId === currentFlowId
        ? cleanStepDisplayName(
            ref.ruleLabel || ref.stateLabel || ref.flowName || "Rule",
          )
        : cleanStepDisplayName(ref.flowName || ref.stateLabel);

    let item = stepName;
    if (isComposite) {
      if (ref.priority !== undefined) {
        item = `${stepName} (rule ${ref.priority})`;
      } else if (ref.ruleLabel) {
        item = `${stepName} (${ref.ruleLabel})`;
      }
    } else if (ref.priority !== undefined && ref.ruleLabel) {
      item = `${ref.ruleLabel} (rule ${ref.priority})`;
    } else if (ref.priority !== undefined) {
      item = `${stepName} (rule ${ref.priority})`;
    }
    labels.push(item);
  }

  if (labels.length === 0) return null;
  const first = labels[0];
  if (!first) return null;
  const remaining = labels.length - 1;
  return remaining > 0
    ? `Used by: ${first} and ${remaining} more`
    : `Used by: ${first}`;
}

export function formatFactDisplayValue(
  value: unknown,
  factId: string | undefined,
  catalog: FactCatalog,
  timezone?: string,
): string {
  if (value === undefined) return "Not set";
  if (value === null) return "None";
  const def = factId ? catalog.facts[factId] : undefined;
  if (isSensitiveFact(def)) return "[REDACTED]";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (def?.allowedValues?.length && typeof value === "string") {
    const opt = def.allowedValues.find((o) => o.value === value);
    if (opt) return opt.label;
  }
  if (
    def?.valueType === "date" ||
    (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value.trim()))
  ) {
    const formatted = formatShortCalendarDate(
      value,
      normalizeTimezoneForDisplay(
        timezone ?? def?.storedTimezone ?? catalog.defaultTimezone,
      ),
    );
    if (formatted) return formatted;
  }
  if (typeof value === "string") return value === "" ? '""' : value;
  if (typeof value === "number") return String(value);
  return JSON.stringify(value);
}

export function formatLeafOperatorPlain(leaf: LeafTrace): string {
  switch (leaf.op) {
    case "isSet":
      return "must be set";
    case "isNotSet":
      return "must not be set";
    case "truthy":
      return "must be enabled / set";
    case "falsy":
      return "must be off / unset";
    case "isValid":
      return "must have a valid value";
    case "isEmpty":
      return "must be empty";
    case "isNotEmpty":
      return "must not be empty";
    case "eq":
      return "equals";
    case "neq":
      return "does not equal";
    case "in":
      return "is one of";
    case "notIn":
      return "is not one of";
    case "gt":
      return "is greater than";
    case "gte":
      return "is at least";
    case "lt":
      return "is less than";
    case "lte":
      return "is at most";
    case "between":
      return "is between";
    case "relativeOffset":
      return "offset window";
    case "onCalendarDate":
      return "is on date";
    case "beforeDate":
      return "is before";
    case "afterDate":
      return "is after";
    case "dateBetween":
      return "is within dates";
    default:
      return humanizeIdentifier(leaf.op).toLowerCase();
  }
}

// ============================================================================
// Derived Date Arithmetic & Unified Per-Step Outcome View-Model
// ============================================================================

const WEEKDAY_SHORT = [
  "Sun",
  "Mon",
  "Tue",
  "Wed",
  "Thu",
  "Fri",
  "Sat",
] as const;
const WEEKDAY_LONG = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

function formatOrdinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

export interface DateAnchorLink {
  anchorFactId: string;
  anchorLabel: string;
  anchorRawValue: unknown;
  anchorEpochMs: number | null;
  anchorCalendarDay: string | null;
  anchorShortDate: string | null;
  offsetDays: number | null;
  connectorLabel: string;
  formulaSummary: string;
}

function collectComputeAssignmentMap(
  doc: LogicDocument,
): Record<string, DerivedExpr> {
  const out: Record<string, DerivedExpr> = {};
  for (const state of Object.values(doc.logic.states)) {
    if (state.kind !== "compute") continue;
    for (const item of state.assignments) {
      const normalizedKey = item.key.startsWith("derived.")
        ? item.key
        : `derived.${item.key}`;
      out[item.key] = item.expr;
      out[normalizedKey] = item.expr;
    }
  }
  return out;
}

function evaluateNumericDerivedExpr(
  expr: DerivedExpr,
  snapshot: FactSnapshot,
  derivedValues: Readonly<Record<string, unknown>> | undefined,
  computeMap: Readonly<Record<string, DerivedExpr>>,
  depth = 0,
): { value: number | null; label?: string } {
  if (depth > 6) return { value: null };
  switch (expr.kind) {
    case "const":
      return {
        value: typeof expr.value === "number" ? expr.value : Number(expr.value),
      };
    case "fact": {
      const resolved = resolveSnapshotFactEntry(
        snapshot,
        expr.fact,
        derivedValues,
      );
      if (
        resolved.exists &&
        resolved.value !== undefined &&
        resolved.value !== null
      ) {
        const num = Number(resolved.value);
        if (Number.isFinite(num)) return { value: num, label: expr.fact };
      }
      const assigned = computeMap[expr.fact];
      if (assigned) {
        return evaluateNumericDerivedExpr(
          assigned,
          snapshot,
          derivedValues,
          computeMap,
          depth + 1,
        );
      }
      return { value: null, label: expr.fact };
    }
    case "coalesce": {
      for (const child of expr.inputs) {
        const res = evaluateNumericDerivedExpr(
          child,
          snapshot,
          derivedValues,
          computeMap,
          depth + 1,
        );
        if (res.value !== null && Number.isFinite(res.value)) {
          if (expr.mode === "falsy" && res.value === 0) continue;
          return res;
        }
      }
      return { value: null };
    }
    case "sum": {
      let total = 0;
      for (const child of expr.inputs) {
        const res = evaluateNumericDerivedExpr(
          child,
          snapshot,
          derivedValues,
          computeMap,
          depth + 1,
        );
        if (res.value === null) return { value: null };
        total += res.value;
      }
      return { value: total };
    }
    case "clamp": {
      const inner = evaluateNumericDerivedExpr(
        expr.expr,
        snapshot,
        derivedValues,
        computeMap,
        depth + 1,
      );
      if (inner.value === null) return { value: null };
      return { value: Math.min(expr.max, Math.max(expr.min, inner.value)) };
    }
    default:
      return { value: null };
  }
}

export function explainDerivedDateExpression(params: {
  expr: DerivedExpr;
  snapshot: FactSnapshot;
  derivedValues?: Readonly<Record<string, unknown>>;
  computeMap: Readonly<Record<string, DerivedExpr>>;
  catalog: FactCatalog;
  timezone: string;
}): DateAnchorLink | null {
  const { expr, snapshot, derivedValues, computeMap, catalog, timezone } =
    params;

  const buildAnchorInfo = (factId: string) => {
    const entry = resolveSnapshotFactEntry(snapshot, factId, derivedValues);
    const def = catalog.facts[factId];
    const storedTz = normalizeTimezoneForDisplay(
      def?.storedTimezone ?? timezone ?? catalog.defaultTimezone,
    );
    const epochMs =
      entry.value !== undefined && entry.value !== null
        ? parseToEpochMs(entry.value, storedTz, def?.offsetPolicy)
        : null;
    const shortDate =
      epochMs !== null
        ? formatShortCalendarDate(new Date(epochMs), timezone)
        : null;
    const calendarDay =
      epochMs !== null ? toCalendarDateString(epochMs, timezone) : null;
    return {
      anchorFactId: factId,
      anchorLabel: formatFactLabel(factId, catalog),
      anchorRawValue: entry.value,
      anchorEpochMs: epochMs,
      anchorCalendarDay: calendarDay || null,
      anchorShortDate: shortDate,
    };
  };

  if (expr.kind === "dateAdd") {
    // Check if the anchor itself is a computed derived expression (e.g., bundledFridayDeadline)
    const nestedCompute =
      factNamespaceOf(expr.fact) === "derived"
        ? computeMap[expr.fact]
        : undefined;
    const daysInfo = evaluateNumericDerivedExpr(
      expr.days,
      snapshot,
      derivedValues,
      computeMap,
    );
    const rawDays = daysInfo.value;
    const signedDays =
      rawDays !== null ? rawDays * (expr.direction ?? 1) : null;

    if (nestedCompute && (signedDays === 0 || signedDays === null)) {
      return explainDerivedDateExpression({
        ...params,
        expr: nestedCompute,
      });
    }

    const base = buildAnchorInfo(expr.fact);
    const dateSuffix = base.anchorShortDate ? ` (${base.anchorShortDate})` : "";

    if (signedDays === null) {
      return {
        ...base,
        offsetDays: null,
        connectorLabel: "offset",
        formulaSummary: `${base.anchorLabel}${dateSuffix}`,
      };
    }

    if (signedDays === 0) {
      return {
        ...base,
        offsetDays: 0,
        connectorLabel: "same day",
        formulaSummary: `${base.anchorLabel}${dateSuffix}`,
      };
    }

    const absDays = Math.abs(signedDays);
    const signSymbol = signedDays < 0 ? "-" : "+";
    return {
      ...base,
      offsetDays: signedDays,
      connectorLabel: `${signSymbol}${absDays}d`,
      formulaSummary: `${base.anchorLabel}${dateSuffix} ${signSymbol} ${pluralize(absDays, "day")}`,
    };
  }

  if (expr.kind === "nextWeekday") {
    const base = buildAnchorInfo(expr.fact);
    const dateSuffix = base.anchorShortDate ? ` (${base.anchorShortDate})` : "";
    const occ = expr.occurrence ?? 1;
    const dayLong = WEEKDAY_LONG[expr.weekday] ?? "weekday";
    const dayShort = WEEKDAY_SHORT[expr.weekday] ?? "day";
    const connector =
      occ > 1 ? `${formatOrdinal(occ)} ${dayShort}` : `next ${dayShort}`;
    return {
      ...base,
      offsetDays: null,
      connectorLabel: connector,
      formulaSummary: `${base.anchorLabel}${dateSuffix} → ${occ > 1 ? `${formatOrdinal(occ)} ${dayLong}` : `next ${dayLong}`}`,
    };
  }

  if (expr.kind === "dateBoundary") {
    const base = buildAnchorInfo(expr.fact);
    const dateSuffix = base.anchorShortDate ? ` (${base.anchorShortDate})` : "";
    return {
      ...base,
      offsetDays: null,
      connectorLabel: `${expr.boundary} of ${expr.unit}`,
      formulaSummary: `${base.anchorLabel}${dateSuffix} → ${expr.boundary} of ${expr.unit}`,
    };
  }

  if (expr.kind === "fact") {
    const nestedCompute =
      factNamespaceOf(expr.fact) === "derived"
        ? computeMap[expr.fact]
        : undefined;
    if (nestedCompute) {
      return explainDerivedDateExpression({
        ...params,
        expr: nestedCompute,
      });
    }
    const base = buildAnchorInfo(expr.fact);
    const dateSuffix = base.anchorShortDate ? ` (${base.anchorShortDate})` : "";
    return {
      ...base,
      offsetDays: 0,
      connectorLabel: "same day",
      formulaSummary: `${base.anchorLabel}${dateSuffix}`,
    };
  }

  return null;
}

export interface SkippedRuleDetail {
  index: number;
  id: string;
  label: string;
  status: string;
  enabled: boolean;
  skipped: boolean;
  matched: boolean;
  selected: boolean;
  leaves: readonly LeafTrace[];
}

export interface RuleChipItem {
  index: number;
  id: string;
  label: string;
  state: "matched" | "failed" | "not_reached" | "disabled";
}

export interface UnifiedStepRow {
  stepNumber: number;
  stateId: string;
  stepLabel: string;
  kind: LogicStateNode["kind"];
  childFlowId?: string;
  childFlowVersion?: string;
  reached: boolean;
  usedStub?: boolean;
  matchedRuleId: string | null;
  matchedRuleCode: string | null;
  matchedRuleLabel: string;
  matchedRuleIndex: number | null;
  totalRuleCount: number;
  ruleChipStrip: readonly RuleChipItem[];
  primaryOutputKey: string | null;
  primaryOutputLabel: string | null;
  primaryValue: unknown;
  primaryIsDate: boolean;
  formattedPrimaryValue: string;
  countdown: DeadlineCountdownInfo | null;
  whySummary: string;
  anchorLink: DateAnchorLink | null;
  allEvaluatedRules: readonly SkippedRuleDetail[];
  skippedHigherPriorityRules: readonly SkippedRuleDetail[];
  bypassedLowerPriorityRules: readonly SkippedRuleDetail[];
}

function isDiagnosticRuleOutputKey(
  key: string,
  allKeys: readonly string[],
  contractOutputsByKey: ReadonlyMap<string, OutputFieldSummary>,
): boolean {
  const meta = contractOutputsByKey.get(key);
  if (meta?.audience === "diagnostic") return true;
  if (key.startsWith("appliedRule.")) return true;
  if (key === "rule" && allKeys.length > 1) return true;
  return false;
}

function mapChildSnapshot(
  parentSnapshot: FactSnapshot,
  inputMap: Readonly<Record<string, string>> | undefined,
  isolateInputs: boolean | undefined,
): FactSnapshot {
  const nextDb: Record<string, unknown> = isolateInputs
    ? {}
    : { ...parentSnapshot.db };
  const nextReq: Record<string, unknown> = isolateInputs
    ? {}
    : { ...parentSnapshot.req };

  if (inputMap) {
    for (const [childKey, sourceRef] of Object.entries(inputMap)) {
      if (isForbiddenObjectKey(childKey)) continue;
      const sourceNs = factNamespaceOf(sourceRef);
      const resolvedVal = sourceNs
        ? resolveSnapshotFactEntry(parentSnapshot, sourceRef).value
        : sourceRef;
      const targetNs = factNamespaceOf(childKey) === "db" ? "db" : "req";
      if (resolvedVal !== undefined) {
        if (targetNs === "db") nextDb[childKey] = resolvedVal;
        else nextReq[childKey] = resolvedVal;
      }
    }
  }
  return { db: nextDb, req: nextReq };
}

function buildTracesBreakdown(
  entries: readonly (RuleTrace | RowTrace)[],
  astLabelsById: ReadonlyMap<string, string>,
): {
  chips: RuleChipItem[];
  allRules: SkippedRuleDetail[];
  skippedHigherPriority: SkippedRuleDetail[];
  bypassedLowerPriority: SkippedRuleDetail[];
  selectedIndex: number | null;
} {
  const chips: RuleChipItem[] = [];
  const allRules: SkippedRuleDetail[] = [];
  let selectedIdx: number | null = null;

  entries.forEach((entry, i) => {
    const id = "ruleId" in entry ? entry.ruleId : entry.rowId;
    const skipped = "skipped" in entry && entry.skipped === true;
    const leaves = "leafTraces" in entry ? entry.leafTraces : entry.cellTraces;
    const label =
      entry.label || astLabelsById.get(id) || humanizeIdentifier(id);

    const chipState: RuleChipItem["state"] = !entry.enabled
      ? "disabled"
      : entry.selected
        ? "matched"
        : skipped
          ? "not_reached"
          : "failed";

    if (entry.selected && selectedIdx === null) {
      selectedIdx = i + 1;
    }

    chips.push({
      index: i + 1,
      id,
      label,
      state: chipState,
    });

    allRules.push({
      index: i + 1,
      id,
      label,
      status: traceEntryStatus({
        enabled: entry.enabled,
        matched: entry.matched,
        selected: entry.selected,
        skipped: skipped ? true : undefined,
      }),
      enabled: entry.enabled,
      skipped,
      matched: entry.matched,
      selected: entry.selected,
      leaves,
    });
  });

  const skippedHigherPriority =
    selectedIdx !== null
      ? allRules.slice(0, selectedIdx - 1).filter((r) => !r.selected)
      : allRules.filter((r) => !r.selected && !r.skipped);

  const bypassedLowerPriority =
    selectedIdx !== null
      ? allRules.slice(selectedIdx).filter((r) => !r.selected)
      : [];

  return {
    chips,
    allRules,
    skippedHigherPriority,
    bypassedLowerPriority,
    selectedIndex: selectedIdx,
  };
}

function analyzeBranchOrTableExecution(params: {
  flowDoc: LogicDocument;
  stateId: string;
  state: BranchStateNode | DecisionTableStateNode;
  stepTrace: StateTraceStep | undefined;
  snapshot: FactSnapshot;
  derivedValues: Readonly<Record<string, unknown>> | undefined;
  outcome: Readonly<Record<string, unknown>>;
  preferredPrimaryKeys: readonly string[];
  contractOutputsByKey: ReadonlyMap<string, OutputFieldSummary>;
  catalog: FactCatalog;
  clock: { nowIso: string; timezone: string };
  realNowIso?: string;
}): Omit<
  UnifiedStepRow,
  | "stepNumber"
  | "stateId"
  | "stepLabel"
  | "kind"
  | "childFlowId"
  | "childFlowVersion"
  | "usedStub"
> {
  const {
    flowDoc,
    state,
    stepTrace,
    snapshot,
    derivedValues,
    outcome,
    preferredPrimaryKeys,
    contractOutputsByKey,
    catalog,
    clock,
    realNowIso,
  } = params;
  const computeMap = collectComputeAssignmentMap(flowDoc);
  const evalTz = normalizeTimezoneForDisplay(
    clock.timezone || flowDoc.timezone || catalog.defaultTimezone,
  );

  const astItems: readonly (BranchRule | DecisionTableRow)[] =
    state.kind === "branch" ? state.rules : state.rows;
  const astLabelsById = new Map<string, string>();
  for (const item of astItems) {
    if (item.label) astLabelsById.set(item.id, item.label);
  }

  const rawTraces: readonly (RuleTrace | RowTrace)[] =
    (state.kind === "branch" ? stepTrace?.ruleTraces : stepTrace?.rowTraces) ??
    [];

  const breakdown = buildTracesBreakdown(rawTraces, astLabelsById);

  const matchedItemId =
    state.kind === "branch"
      ? (stepTrace?.matchedRuleId ?? null)
      : (stepTrace?.matchedRowIds?.[0] ?? null);

  const matchedAstItem = matchedItemId
    ? astItems.find((item) => item.id === matchedItemId)
    : undefined;

  // Determine emitted keys on the winning rule/row or default fallback
  const emittedStatic = matchedAstItem
    ? matchedAstItem.output
    : state.defaultOutput;
  const emittedExprs = matchedAstItem
    ? matchedAstItem.outputExpressions
    : state.defaultOutputExpressions;

  // Also inspect terminal target if the rule routes straight to a terminal state
  const targetStateId = matchedAstItem
    ? matchedAstItem.target
    : state.defaultTarget;
  const targetTerminal =
    targetStateId && flowDoc.logic.states[targetStateId]?.kind === "terminal"
      ? flowDoc.logic.states[targetStateId]
      : undefined;

  const combinedStatic = {
    ...(targetTerminal?.kind === "terminal"
      ? targetTerminal.output
      : undefined),
    ...emittedStatic,
  };
  const combinedExprs = {
    ...(targetTerminal?.kind === "terminal"
      ? targetTerminal.outputExpressions
      : undefined),
    ...emittedExprs,
  };

  const candidateKeys = [
    ...new Set([
      ...preferredPrimaryKeys,
      ...Object.keys(combinedExprs),
      ...Object.keys(combinedStatic),
    ]),
  ];

  const primaryKey =
    candidateKeys.find(
      (k) =>
        !isDiagnosticRuleOutputKey(k, candidateKeys, contractOutputsByKey) &&
        contractOutputsByKey.get(k)?.audience !== "legacy",
    ) ??
    preferredPrimaryKeys[0] ??
    null;

  const diagnosticKey = candidateKeys.find((k) =>
    isDiagnosticRuleOutputKey(k, candidateKeys, contractOutputsByKey),
  );
  const diagnosticVal =
    diagnosticKey !== undefined
      ? (outcome[diagnosticKey] ?? combinedStatic[diagnosticKey])
      : undefined;
  const matchedRuleCode =
    typeof diagnosticVal === "string" && diagnosticVal.trim() !== ""
      ? diagnosticVal
      : matchedItemId;

  const matchedRuleLabel = !stepTrace
    ? "Not reached"
    : matchedAstItem
      ? matchedAstItem.label || humanizeIdentifier(matchedAstItem.id)
      : rawTraces.length > 0
        ? "No rule matched (fallback)"
        : "Default path";

  const primaryValue =
    primaryKey !== null && Object.hasOwn(outcome, primaryKey)
      ? outcome[primaryKey]
      : primaryKey !== null && Object.hasOwn(combinedStatic, primaryKey)
        ? combinedStatic[primaryKey]
        : undefined;

  const winningExpr =
    primaryKey !== null ? combinedExprs[primaryKey] : undefined;

  const anchorLink = winningExpr
    ? explainDerivedDateExpression({
        expr: winningExpr,
        snapshot,
        derivedValues,
        computeMap,
        catalog,
        timezone: evalTz,
      })
    : null;

  const outputMeta =
    primaryKey !== null ? contractOutputsByKey.get(primaryKey) : undefined;
  const factMeta = primaryKey !== null ? catalog.facts[primaryKey] : undefined;

  const primaryIsDate = Boolean(
    outputMeta?.valueType === "date" ||
      factMeta?.valueType === "date" ||
      anchorLink !== null ||
      (typeof primaryValue === "string" &&
        isStrictValidDateValue(primaryValue, evalTz)),
  );

  const countdown =
    primaryIsDate && primaryValue !== null && primaryValue !== undefined
      ? formatDeadlineCountdown(primaryValue, clock, realNowIso)
      : null;

  const formattedPrimaryValue = !stepTrace
    ? "—"
    : primaryKey === null
      ? matchedAstItem?.target
        ? cleanStepDisplayName(
            flowDoc.logic.states[matchedAstItem.target]?.label ||
              humanizeIdentifier(matchedAstItem.target),
          )
        : "Completed"
      : primaryValue === null || primaryValue === undefined
        ? "Not applicable"
        : countdown
          ? countdown.formattedDate
          : formatFactDisplayValue(primaryValue, primaryKey, catalog, evalTz);

  let whySummary = "—";
  if (stepTrace) {
    if (anchorLink) {
      whySummary = anchorLink.formulaSummary;
    } else if (primaryValue === null) {
      whySummary = "No rule conditions matched current inputs";
    } else if (matchedAstItem && "when" in matchedAstItem) {
      whySummary = describeConditionNode(matchedAstItem.when, catalog);
    } else if (matchedAstItem && "cells" in matchedAstItem) {
      const parts = Object.values(matchedAstItem.cells).map((c) =>
        describeConditionNode(c, catalog),
      );
      whySummary = parts.length > 0 ? parts.join(" and ") : "Matched table row";
    } else {
      whySummary = "Fallback outcome";
    }
  }

  return {
    reached: Boolean(stepTrace),
    matchedRuleId: matchedItemId,
    matchedRuleCode: matchedRuleCode ?? null,
    matchedRuleLabel,
    matchedRuleIndex: breakdown.selectedIndex,
    totalRuleCount: astItems.length,
    ruleChipStrip: breakdown.chips,
    primaryOutputKey: primaryKey,
    primaryOutputLabel: primaryKey
      ? outputMeta?.label || formatFactLabel(primaryKey, catalog)
      : null,
    primaryValue,
    primaryIsDate,
    formattedPrimaryValue,
    countdown,
    whySummary,
    anchorLink,
    allEvaluatedRules: breakdown.allRules,
    skippedHigherPriorityRules: breakdown.skippedHigherPriority,
    bypassedLowerPriorityRules: breakdown.bypassedLowerPriority,
  };
}

export function extractUnifiedStepRows(params: {
  doc: LogicDocument;
  catalog: FactCatalog;
  subflows?: Readonly<Record<string, LogicDocument>>;
  snapshot: FactSnapshot;
  evaluationResult: EvaluationResult | null;
  clock: { nowIso: string; timezone: string };
  realNowIso?: string;
  contractSummary?: FlowContractSummary;
}): UnifiedStepRow[] {
  const {
    doc,
    catalog,
    subflows,
    snapshot,
    evaluationResult,
    clock,
    realNowIso,
  } = params;

  const contract =
    params.contractSummary ?? summarizeFlowContract(doc, catalog, subflows);
  const contractOutputsByKey = new Map<string, OutputFieldSummary>();
  for (const out of contract.outputs) {
    contractOutputsByKey.set(out.key, out);
  }

  const traceSteps = evaluationResult?.trace.steps ?? [];
  const outcome = evaluationResult?.outcome ?? {};
  const derivedValues = evaluationResult?.derivedValues;
  const evalTz = normalizeTimezoneForDisplay(
    clock.timezone || doc.timezone || catalog.defaultTimezone,
  );

  // Build ordered list of states to display: visited states first (excluding terminals),
  // followed by any unreached non-terminal contract steps.
  const orderedEntries: Array<{
    stateId: string;
    state: LogicStateNode;
    traceStep?: StateTraceStep;
  }> = [];
  const seenStateIds = new Set<string>();

  for (const ts of traceSteps) {
    const state = doc.logic.states[ts.stateId];
    if (!state || state.kind === "terminal") continue;
    seenStateIds.add(ts.stateId);
    orderedEntries.push({ stateId: ts.stateId, state, traceStep: ts });
  }

  for (const stepSummary of contract.steps) {
    if (seenStateIds.has(stepSummary.stateId)) continue;
    const state = doc.logic.states[stepSummary.stateId];
    if (!state || state.kind === "terminal") continue;
    seenStateIds.add(stepSummary.stateId);
    orderedEntries.push({ stateId: stepSummary.stateId, state });
  }

  // Fallback if contract.steps didn't list non-terminal states
  if (orderedEntries.length === 0) {
    for (const [stateId, state] of Object.entries(doc.logic.states)) {
      if (state.kind === "terminal") continue;
      orderedEntries.push({ stateId, state });
    }
  }

  // On standalone single-chain flows (e.g. `calculate` compute + `pick` branch),
  // if `calculate` only prepares internal defaults for `pick`, keep the table clean:
  // still support `compute` nodes uniformly, with human-friendly step titles!
  const rows: UnifiedStepRow[] = [];

  orderedEntries.forEach(({ stateId, state, traceStep }, idx) => {
    const stepContract = contract.steps.find((s) => s.stateId === stateId);
    const preferredPrimaryKeys = stepContract?.primaryOutputKeys ?? [];

    const resolveFriendlyStepLabel = (): string => {
      if (state.label) return cleanStepDisplayName(state.label);
      if (stateId === "pick")
        return cleanStepDisplayName(doc.name || "Select rule");
      if (stateId === "calculate") return "Prepare default values";
      return cleanStepDisplayName(humanizeIdentifier(stateId));
    };

    if (state.kind === "subflow") {
      const childDoc = resolveSubflowDocument(state.flowRef, subflows);
      const childTrace = traceStep?.subflowTrace;

      if (childDoc && !traceStep?.usedStub) {
        const childContract = summarizeFlowContract(
          childDoc,
          catalog,
          subflows,
        );
        const childOutputsMap = new Map<string, OutputFieldSummary>(
          contractOutputsByKey,
        );
        for (const co of childContract.outputs) {
          if (!childOutputsMap.has(co.key)) childOutputsMap.set(co.key, co);
        }

        const childPrimaryKeys =
          preferredPrimaryKeys.length > 0
            ? preferredPrimaryKeys
            : childContract.primaryOutputs.map((o) => o.key);

        const childSnapshot = mapChildSnapshot(
          snapshot,
          state.inputMap,
          state.isolateInputs,
        );

        // Locate primary decision state inside the child flow (branch or decisionTable)
        const childDecisionTrace = childTrace?.steps.find(
          (cs) => cs.kind === "branch" || cs.kind === "decisionTable",
        );
        const childDecisionEntry = Object.entries(childDoc.logic.states).find(
          ([cid, cstate]) =>
            (childDecisionTrace && cid === childDecisionTrace.stateId) ||
            cstate.kind === "branch" ||
            cstate.kind === "decisionTable",
        );

        if (
          childDecisionEntry &&
          (childDecisionEntry[1].kind === "branch" ||
            childDecisionEntry[1].kind === "decisionTable")
        ) {
          const analyzed = analyzeBranchOrTableExecution({
            flowDoc: childDoc,
            stateId: childDecisionEntry[0],
            state: childDecisionEntry[1],
            stepTrace: childDecisionTrace,
            snapshot: childSnapshot,
            derivedValues,
            outcome,
            preferredPrimaryKeys: childPrimaryKeys,
            contractOutputsByKey: childOutputsMap,
            catalog,
            clock,
            realNowIso,
          });

          rows.push({
            stepNumber: idx + 1,
            stateId,
            stepLabel: cleanStepDisplayName(
              state.label || childDoc.name || humanizeIdentifier(stateId),
            ),
            kind: "subflow",
            childFlowId: state.flowRef.flowId,
            childFlowVersion: state.flowRef.version,
            usedStub: traceStep?.usedStub,
            ...analyzed,
            reached: Boolean(traceStep),
          });
          return;
        }
      }

      // Stubbed or unresolved child step fallback
      const stubPrimaryKey = preferredPrimaryKeys[0] ?? null;
      const stubVal =
        stubPrimaryKey !== null ? outcome[stubPrimaryKey] : undefined;
      const stubCountdown =
        stubVal !== undefined &&
        stubVal !== null &&
        typeof stubVal === "string" &&
        isStrictValidDateValue(stubVal, evalTz)
          ? formatDeadlineCountdown(stubVal, clock, realNowIso)
          : null;

      rows.push({
        stepNumber: idx + 1,
        stateId,
        stepLabel: resolveFriendlyStepLabel(),
        kind: "subflow",
        childFlowId: state.flowRef.flowId,
        childFlowVersion: state.flowRef.version,
        reached: Boolean(traceStep),
        usedStub: traceStep?.usedStub,
        matchedRuleId: null,
        matchedRuleCode: null,
        matchedRuleLabel: !traceStep
          ? "Not reached"
          : traceStep.usedStub
            ? "Simulated test value"
            : "Completed step",
        matchedRuleIndex: null,
        totalRuleCount: 0,
        ruleChipStrip: [],
        primaryOutputKey: stubPrimaryKey,
        primaryOutputLabel: stubPrimaryKey
          ? formatFactLabel(stubPrimaryKey, catalog)
          : null,
        primaryValue: stubVal,
        primaryIsDate: stubCountdown !== null,
        formattedPrimaryValue: !traceStep
          ? "—"
          : stubCountdown
            ? stubCountdown.formattedDate
            : stubVal !== undefined
              ? formatFactDisplayValue(
                  stubVal,
                  stubPrimaryKey ?? undefined,
                  catalog,
                  evalTz,
                )
              : "Completed",
        countdown: stubCountdown,
        whySummary: traceStep?.usedStub
          ? "Returned configured test value"
          : "Child step completed",
        anchorLink: null,
        allEvaluatedRules: [],
        skippedHigherPriorityRules: [],
        bypassedLowerPriorityRules: [],
      });
      return;
    }

    if (state.kind === "branch" || state.kind === "decisionTable") {
      const analyzed = analyzeBranchOrTableExecution({
        flowDoc: doc,
        stateId,
        state,
        stepTrace: traceStep,
        snapshot,
        derivedValues,
        outcome,
        preferredPrimaryKeys,
        contractOutputsByKey,
        catalog,
        clock,
        realNowIso,
      });
      rows.push({
        stepNumber: idx + 1,
        stateId,
        stepLabel: resolveFriendlyStepLabel(),
        kind: state.kind,
        ...analyzed,
      });
      return;
    }

    if (state.kind === "compute") {
      const computeState: ComputeStateNode = state;
      const computedSummaries = computeState.assignments.map((a) => {
        const key = a.key.startsWith("derived.") ? a.key : `derived.${a.key}`;
        const val = derivedValues?.[key] ?? derivedValues?.[a.key] ?? undefined;
        const label = formatFactLabel(key, catalog);
        return val !== undefined
          ? `${label}: ${formatFactDisplayValue(val, key, catalog, evalTz)}`
          : label;
      });
      rows.push({
        stepNumber: idx + 1,
        stateId,
        stepLabel: resolveFriendlyStepLabel(),
        kind: "compute",
        reached: Boolean(traceStep),
        matchedRuleId: null,
        matchedRuleCode: null,
        matchedRuleLabel: !traceStep
          ? "Not reached"
          : `Calculated ${pluralize(computeState.assignments.length, "helper value")}`,
        matchedRuleIndex: null,
        totalRuleCount: computeState.assignments.length,
        ruleChipStrip: [],
        primaryOutputKey: null,
        primaryOutputLabel: null,
        primaryValue: undefined,
        primaryIsDate: false,
        formattedPrimaryValue: !traceStep
          ? "—"
          : computedSummaries.slice(0, 2).join(" · ") || "Prepared",
        countdown: null,
        whySummary:
          computedSummaries.length > 0
            ? computedSummaries.join("; ")
            : "No helper calculations",
        anchorLink: null,
        allEvaluatedRules: [],
        skippedHigherPriorityRules: [],
        bypassedLowerPriorityRules: [],
      });
      return;
    }

    if (state.kind === "step") {
      const matchedTr = state.transitions.find(
        (t) => t.id === traceStep?.matchedRuleId,
      );
      const breakdown = buildTracesBreakdown(
        traceStep?.ruleTraces ?? [],
        new Map(
          state.transitions.map((t) => [
            t.id,
            t.label ? `${t.label} (${t.event})` : `On ${t.event}`,
          ]),
        ),
      );
      rows.push({
        stepNumber: idx + 1,
        stateId,
        stepLabel: resolveFriendlyStepLabel(),
        kind: "step",
        reached: Boolean(traceStep),
        matchedRuleId: traceStep?.matchedRuleId ?? null,
        matchedRuleCode: traceStep?.matchedRuleId ?? null,
        matchedRuleLabel: !traceStep
          ? "Not reached"
          : matchedTr
            ? matchedTr.label || `Event: ${matchedTr.event}`
            : "Waiting for event",
        matchedRuleIndex: breakdown.selectedIndex,
        totalRuleCount: state.transitions.length,
        ruleChipStrip: breakdown.chips,
        primaryOutputKey: null,
        primaryOutputLabel: null,
        primaryValue: undefined,
        primaryIsDate: false,
        formattedPrimaryValue: !traceStep
          ? "—"
          : matchedTr
            ? cleanStepDisplayName(
                doc.logic.states[matchedTr.target]?.label ||
                  humanizeIdentifier(matchedTr.target),
              )
            : "Waiting",
        countdown: null,
        whySummary: matchedTr?.when
          ? describeConditionNode(matchedTr.when, catalog)
          : matchedTr
            ? `Triggered by ${matchedTr.event}`
            : "Awaiting step transition event",
        anchorLink: null,
        allEvaluatedRules: breakdown.allRules,
        skippedHigherPriorityRules: breakdown.skippedHigherPriority,
        bypassedLowerPriorityRules: breakdown.bypassedLowerPriority,
      });
    }
  });

  return rows;
}

// ============================================================================
// Baseline Snapshot Diffing & Outcome Impact Calculation
// ============================================================================

export interface SnapshotFactDiff {
  factId: string;
  label: string;
  beforeValue: unknown;
  afterValue: unknown;
  beforeDisplay: string;
  afterDisplay: string;
  inCurrentFlowScope: boolean;
}

export function diffSnapshots(params: {
  baseline: FactSnapshot;
  current: FactSnapshot;
  currentScopeFactIds: readonly string[];
  catalog: FactCatalog;
  timezone?: string;
}): {
  allDiffs: SnapshotFactDiff[];
  inScopeDiffs: SnapshotFactDiff[];
  otherStepDiffs: SnapshotFactDiff[];
} {
  const { baseline, current, currentScopeFactIds, catalog, timezone } = params;
  const scopeSet = new Set(currentScopeFactIds);

  const candidateIds = new Set<string>(currentScopeFactIds);
  const addSnapshotKeys = (snap: FactSnapshot) => {
    for (const k of Object.keys(snap.db)) {
      candidateIds.add(k.startsWith("db.") ? k : `db.${k}`);
    }
    for (const k of Object.keys(snap.req)) {
      candidateIds.add(k.startsWith("req.") ? k : `req.${k}`);
    }
  };
  addSnapshotKeys(baseline);
  addSnapshotKeys(current);

  const allDiffs: SnapshotFactDiff[] = [];
  for (const factId of candidateIds) {
    if (factNamespaceOf(factId) === "derived") continue;
    const beforeEntry = resolveSnapshotFactEntry(baseline, factId);
    const afterEntry = resolveSnapshotFactEntry(current, factId);
    const beforeCanon =
      beforeEntry.value === undefined
        ? "__undefined__"
        : canonicalizeJson(beforeEntry.value);
    const afterCanon =
      afterEntry.value === undefined
        ? "__undefined__"
        : canonicalizeJson(afterEntry.value);
    if (beforeCanon === afterCanon) continue;

    const inScope = scopeSet.has(factId);
    allDiffs.push({
      factId,
      label: formatFactLabel(factId, catalog),
      beforeValue: beforeEntry.value,
      afterValue: afterEntry.value,
      beforeDisplay: formatFactDisplayValue(
        beforeEntry.value,
        factId,
        catalog,
        timezone,
      ),
      afterDisplay: formatFactDisplayValue(
        afterEntry.value,
        factId,
        catalog,
        timezone,
      ),
      inCurrentFlowScope: inScope,
    });
  }

  allDiffs.sort((a, b) => a.label.localeCompare(b.label));
  return {
    allDiffs,
    inScopeDiffs: allDiffs.filter((d) => d.inCurrentFlowScope),
    otherStepDiffs: allDiffs.filter((d) => !d.inCurrentFlowScope),
  };
}

export interface OutcomeImpactDiff {
  key: string;
  label: string;
  beforeDisplay: string;
  afterDisplay: string;
  ruleChanged: boolean;
  beforeRuleLabel: string | null;
  afterRuleLabel: string | null;
}

export function diffOutcomeImpacts(params: {
  beforeSteps: readonly UnifiedStepRow[];
  afterSteps: readonly UnifiedStepRow[];
  primaryOutputs: readonly OutputFieldSummary[];
  beforeOutcome: Readonly<Record<string, unknown>>;
  afterOutcome: Readonly<Record<string, unknown>>;
  catalog: FactCatalog;
  timezone: string;
}): OutcomeImpactDiff[] {
  const {
    beforeSteps,
    afterSteps,
    primaryOutputs,
    beforeOutcome,
    afterOutcome,
    catalog,
    timezone,
  } = params;

  const impacts: OutcomeImpactDiff[] = [];
  const seenKeys = new Set<string>();

  for (const out of primaryOutputs) {
    seenKeys.add(out.key);
    const bVal = beforeOutcome[out.key];
    const aVal = afterOutcome[out.key];
    const bStep = beforeSteps.find((s) => s.primaryOutputKey === out.key);
    const aStep = afterSteps.find((s) => s.primaryOutputKey === out.key);
    const ruleChanged = Boolean(
      bStep &&
        aStep &&
        (bStep.matchedRuleId !== aStep.matchedRuleId ||
          bStep.matchedRuleCode !== aStep.matchedRuleCode),
    );
    const valChanged =
      canonicalizeJson(bVal ?? null) !== canonicalizeJson(aVal ?? null);
    if (!valChanged && !ruleChanged) continue;

    impacts.push({
      key: out.key,
      label: out.label || formatFactLabel(out.key, catalog),
      beforeDisplay: formatFactDisplayValue(bVal, out.key, catalog, timezone),
      afterDisplay: formatFactDisplayValue(aVal, out.key, catalog, timezone),
      ruleChanged,
      beforeRuleLabel: bStep?.matchedRuleLabel ?? null,
      afterRuleLabel: aStep?.matchedRuleLabel ?? null,
    });
  }

  return impacts;
}
