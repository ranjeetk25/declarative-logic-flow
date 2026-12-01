import { type FactCatalog, factNamespaceOf } from "./catalog";
import { calendarDateToDayNumber, toCalendarDateString } from "./dates";
import { INVALID_REGEX_MESSAGE, compileSafeRegex } from "./safeRegex";
import { formatSubflowKey } from "./subflow";
import {
  type ConditionNode,
  type ConditionPredicate,
  type DerivedExpr,
  type LogicDocument,
  type LogicGraph,
  type LogicStateNode,
  NOT_SET_SENTINEL,
  type ScalarPrimitive,
  type StaticDiagnostic,
} from "./types";

const MAX_BOX_PIECES = 2048;
const MAX_GAP_DIAGNOSTICS = 8;
const MS_PER_DAY = 86_400_000;
const OTHER_SENTINEL = "__logic_flow_other__";

// ============================================================================
// Graph & AST Traversal Helpers
// ============================================================================

function getAllDeclaredTargets(state: LogicStateNode): string[] {
  switch (state.kind) {
    case "branch":
      return [...state.rules.map((r) => r.target), state.defaultTarget];
    case "decisionTable": {
      const out: string[] = [];
      for (const row of state.rows) {
        if (row.target !== undefined) out.push(row.target);
      }
      if (state.defaultTarget !== undefined) out.push(state.defaultTarget);
      return out;
    }
    case "compute":
      return [state.next];
    case "step":
      return state.transitions.map((t) => t.target);
    case "subflow": {
      const out = Object.values(state.outputRoutes);
      if (state.defaultTarget !== undefined) out.push(state.defaultTarget);
      return out;
    }
    case "terminal":
      return [];
  }
}

function getRuntimeTargets(state: LogicStateNode): string[] {
  switch (state.kind) {
    case "branch": {
      const out: string[] = [];
      for (const rule of state.rules) {
        if (rule.enabled !== false) out.push(rule.target);
      }
      out.push(state.defaultTarget);
      return out;
    }
    case "decisionTable": {
      const out: string[] = [];
      for (const row of state.rows) {
        if (row.enabled !== false && row.target !== undefined) {
          out.push(row.target);
        }
      }
      if (state.defaultTarget !== undefined) out.push(state.defaultTarget);
      return out;
    }
    case "compute":
      return [state.next];
    case "step":
      return state.transitions.map((t) => t.target);
    case "subflow": {
      const out = Object.values(state.outputRoutes);
      if (state.defaultTarget !== undefined) out.push(state.defaultTarget);
      return out;
    }
    case "terminal":
      return [];
  }
}

function walkConditionPredicates(
  node: ConditionNode,
  visit: (pred: ConditionPredicate) => void,
): void {
  if (node.op === "all" || node.op === "anyGroup") {
    for (const child of node.conditions) {
      walkConditionPredicates(child, visit);
    }
    return;
  }
  if (node.op === "not") {
    walkConditionPredicates(node.condition, visit);
    return;
  }
  visit(node);
}

function walkDerivedExprFacts(
  expr: DerivedExpr,
  visit: (factId: string) => void,
): void {
  switch (expr.kind) {
    case "fact":
    case "mapValue":
    case "dateDiff":
    case "nextWeekday":
    case "dateBoundary":
      visit(expr.fact);
      break;
    case "dateAdd":
      visit(expr.fact);
      walkDerivedExprFacts(expr.days, visit);
      break;
    case "sum":
    case "coalesce":
      for (const item of expr.inputs) walkDerivedExprFacts(item, visit);
      break;
    case "weightedSum":
      for (const term of expr.terms) visit(term.fact);
      break;
    case "clamp":
      walkDerivedExprFacts(expr.expr, visit);
      break;
    case "const":
      break;
  }
}

// ============================================================================
// Tarjan Strongly Connected Components
// ============================================================================

function findSccs(
  nodes: readonly string[],
  adj: ReadonlyMap<string, readonly string[]>,
): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  function strongConnect(v: string): void {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    const neighbors = adj.get(v) ?? [];
    for (const w of neighbors) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(
          v,
          Math.min(
            lowlink.get(v) ?? Number.POSITIVE_INFINITY,
            lowlink.get(w) ?? Number.POSITIVE_INFINITY,
          ),
        );
      } else if (onStack.has(w)) {
        lowlink.set(
          v,
          Math.min(
            lowlink.get(v) ?? Number.POSITIVE_INFINITY,
            indices.get(w) ?? Number.POSITIVE_INFINITY,
          ),
        );
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component: string[] = [];
      while (true) {
        const w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      sccs.push(component);
    }
  }

  for (const node of nodes) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }

  return sccs;
}

// ============================================================================
// 1D Interval Arithmetic (Numbers, Dates, Relative Offsets)
// ============================================================================

interface Interval1D {
  lo: number;
  hi: number;
  loOpen: boolean;
  hiOpen: boolean;
}

function snapIntegerInterval(iv: Interval1D): Interval1D | null {
  let lo = iv.lo;
  let hi = iv.hi;
  let loOpen = iv.loOpen;
  let hiOpen = iv.hiOpen;

  if (Number.isFinite(lo)) {
    lo = loOpen ? Math.floor(lo) + 1 : Math.ceil(lo);
    loOpen = false;
  } else {
    loOpen = true;
  }

  if (Number.isFinite(hi)) {
    hi = hiOpen ? Math.ceil(hi) - 1 : Math.floor(hi);
    hiOpen = false;
  } else {
    hiOpen = true;
  }

  if (lo > hi) return null;
  return { lo, hi, loOpen, hiOpen };
}

function isNonEmptyInterval(iv: Interval1D): boolean {
  if (Number.isNaN(iv.lo) || Number.isNaN(iv.hi)) return false;
  if (iv.lo > iv.hi) return false;
  if (iv.lo === iv.hi && (iv.loOpen || iv.hiOpen)) return false;
  return true;
}

function normalizeIntervals(
  raw: readonly Interval1D[],
  isInteger: boolean,
): Interval1D[] {
  const cleaned: Interval1D[] = [];
  for (const iv of raw) {
    const item = isInteger
      ? snapIntegerInterval(iv)
      : {
          lo: iv.lo,
          hi: iv.hi,
          loOpen: iv.lo === Number.NEGATIVE_INFINITY ? true : iv.loOpen,
          hiOpen: iv.hi === Number.POSITIVE_INFINITY ? true : iv.hiOpen,
        };
    if (item && isNonEmptyInterval(item)) {
      cleaned.push(item);
    }
  }

  cleaned.sort((a, b) => {
    if (a.lo !== b.lo) return a.lo - b.lo;
    if (a.loOpen === b.loOpen) return 0;
    return a.loOpen ? 1 : -1;
  });

  const merged: Interval1D[] = [];
  for (const iv of cleaned) {
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push({ ...iv });
      continue;
    }
    const touches =
      iv.lo < prev.hi ||
      (iv.lo === prev.hi && (!prev.hiOpen || !iv.loOpen)) ||
      (isInteger &&
        Number.isFinite(prev.hi) &&
        Number.isFinite(iv.lo) &&
        prev.hi + 1 >= iv.lo);

    if (touches) {
      if (iv.hi > prev.hi) {
        prev.hi = iv.hi;
        prev.hiOpen = iv.hiOpen;
      } else if (iv.hi === prev.hi) {
        prev.hiOpen = prev.hiOpen && iv.hiOpen;
      }
    } else {
      merged.push({ ...iv });
    }
  }

  return merged;
}

function intersectIntervals(
  a: readonly Interval1D[],
  b: readonly Interval1D[],
  isInteger: boolean,
): Interval1D[] {
  const out: Interval1D[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ia = a[i];
    const ib = b[j];
    if (!ia || !ib) break;
    const lo = ia.lo > ib.lo ? ia.lo : ib.lo;
    const loOpen =
      ia.lo > ib.lo
        ? ia.loOpen
        : ib.lo > ia.lo
          ? ib.loOpen
          : ia.loOpen || ib.loOpen;
    const hi = ia.hi < ib.hi ? ia.hi : ib.hi;
    const hiOpen =
      ia.hi < ib.hi
        ? ia.hiOpen
        : ib.hi < ia.hi
          ? ib.hiOpen
          : ia.hiOpen || ib.hiOpen;

    const cand = { lo, hi, loOpen, hiOpen };
    if (isNonEmptyInterval(cand)) out.push(cand);

    if (ia.hi < ib.hi || (ia.hi === ib.hi && ia.hiOpen && !ib.hiOpen)) {
      i++;
    } else {
      j++;
    }
  }
  return normalizeIntervals(out, isInteger);
}

function complementIntervals(
  a: readonly Interval1D[],
  isInteger: boolean,
): Interval1D[] {
  const out: Interval1D[] = [];
  let cursor = Number.NEGATIVE_INFINITY;
  let cursorOpen = true;

  for (const iv of a) {
    if (iv.lo > cursor || (iv.lo === cursor && !cursorOpen && iv.loOpen)) {
      out.push({
        lo: cursor,
        hi: iv.lo,
        loOpen: cursorOpen,
        hiOpen: !iv.loOpen,
      });
    }
    if (iv.hi > cursor || (iv.hi === cursor && (cursorOpen || !iv.hiOpen))) {
      cursor = iv.hi;
      cursorOpen = !iv.hiOpen;
    }
  }

  if (cursor < Number.POSITIVE_INFINITY) {
    out.push({
      lo: cursor,
      hi: Number.POSITIVE_INFINITY,
      loOpen: cursorOpen,
      hiOpen: true,
    });
  }

  return normalizeIntervals(out, isInteger);
}

function subtractIntervals(
  a: readonly Interval1D[],
  b: readonly Interval1D[],
  isInteger: boolean,
): Interval1D[] {
  return intersectIntervals(a, complementIntervals(b, isInteger), isInteger);
}

// ============================================================================
// Abstract Dimension Sets & Hyperrectangle Box Algebra
// ============================================================================

type AtomDimSet = {
  kind: "atom";
  atoms: ReadonlySet<string>;
  includesMissing: boolean;
};

type IntervalDimSet = {
  kind: "interval";
  isInteger: boolean;
  intervals: readonly Interval1D[];
  includesMissing: boolean;
};

type DimSet = AtomDimSet | IntervalDimSet;

function isEmptyDim(dim: DimSet): boolean {
  if (dim.includesMissing) return false;
  if (dim.kind === "atom") return dim.atoms.size === 0;
  return dim.intervals.length === 0;
}

function intersectDim(a: DimSet, b: DimSet): DimSet {
  const includesMissing = a.includesMissing && b.includesMissing;
  if (a.kind === "atom" && b.kind === "atom") {
    const atoms = new Set<string>();
    const [smaller, larger] =
      a.atoms.size <= b.atoms.size ? [a.atoms, b.atoms] : [b.atoms, a.atoms];
    for (const k of smaller) {
      if (larger.has(k)) atoms.add(k);
    }
    return { kind: "atom", atoms, includesMissing };
  }
  if (a.kind === "interval" && b.kind === "interval") {
    return {
      kind: "interval",
      isInteger: a.isInteger && b.isInteger,
      intervals: intersectIntervals(
        a.intervals,
        b.intervals,
        a.isInteger && b.isInteger,
      ),
      includesMissing,
    };
  }
  return { kind: "atom", atoms: new Set(), includesMissing };
}

function subtractDim(a: DimSet, b: DimSet): DimSet {
  const includesMissing = a.includesMissing && !b.includesMissing;
  if (a.kind === "atom" && b.kind === "atom") {
    const atoms = new Set<string>();
    for (const k of a.atoms) {
      if (!b.atoms.has(k)) atoms.add(k);
    }
    return { kind: "atom", atoms, includesMissing };
  }
  if (a.kind === "interval" && b.kind === "interval") {
    const isInt = a.isInteger && b.isInteger;
    return {
      kind: "interval",
      isInteger: isInt,
      intervals: subtractIntervals(a.intervals, b.intervals, isInt),
      includesMissing,
    };
  }
  return a;
}

type Box = readonly DimSet[];

function intersectBoxes(a: Box, b: Box): Box | null {
  const out: DimSet[] = [];
  for (let d = 0; d < a.length; d++) {
    const dimA = a[d];
    const dimB = b[d];
    if (!dimA || !dimB) return null;
    const inter = intersectDim(dimA, dimB);
    if (isEmptyDim(inter)) return null;
    out.push(inter);
  }
  return out;
}

function subtractBox(h: Box, b: Box, remainingBudget: number): Box[] {
  if (intersectBoxes(h, b) === null) return [h];
  if (remainingBudget <= 1) return [h];

  const out: Box[] = [];
  const rem = [...h];

  for (let d = 0; d < h.length; d++) {
    const remD = rem[d];
    const bD = b[d];
    if (!remD || !bD) continue;
    const diff = subtractDim(remD, bD);
    if (!isEmptyDim(diff)) {
      if (out.length + 1 >= remainingBudget) {
        out.push([...rem]);
        return out;
      }
      const piece = [...rem];
      piece[d] = diff;
      out.push(piece);
    }
    const updated = intersectDim(remD, bD);
    rem[d] = updated;
    if (isEmptyDim(updated)) break;
  }

  return out;
}

function subtractBoxes(
  regions: Box[],
  b: Box,
  maxPieces = MAX_BOX_PIECES,
): Box[] {
  const next: Box[] = [];
  for (let i = 0; i < regions.length; i++) {
    const h = regions[i];
    if (!h) continue;
    if (next.length >= maxPieces) {
      next.push(h);
      continue;
    }
    const split = subtractBox(h, b, maxPieces - next.length);
    for (const piece of split) {
      next.push(piece);
    }
  }
  return next;
}

// ============================================================================
// Decision Table Dimension Encoding & Gap Suggestion Synthesis
// ============================================================================

type DimDomainKind =
  | { kind: "boolean" }
  | {
      kind: "enum";
      nonDeprecated: string[];
      allOptions: string[];
    }
  | { kind: "string" }
  | { kind: "number" }
  | { kind: "date" }
  | { kind: "relativeOffset"; unit: "hours" | "days" | "calendarDays" };

interface DimMeta {
  key: string;
  colKey: string;
  factId: string;
  nullable: boolean;
  domain: DimDomainKind;
  allAtomKeys: Set<string>;
  gapAtomKeys: Set<string>;
  atomValues: Map<string, ScalarPrimitive>;
}

function atomKey(val: ScalarPrimitive): string {
  if (val === null) return "null";
  if (typeof val === "boolean") return `b:${val}`;
  if (typeof val === "number") return `n:${val}`;
  return `s:${val}`;
}

function dayNumberToDateStr(day: number): string {
  return toCalendarDateString(day * MS_PER_DAY, "UTC");
}

function inferDimMeta(
  colKey: string,
  factId: string,
  predicates: readonly {
    pred: ConditionPredicate;
    rowIndex: number;
  }[],
  catalog?: FactCatalog,
  forceKind?: DimDomainKind,
): DimMeta {
  const factDef = catalog?.facts[factId];
  const nullable = factDef?.nullable === true;
  const atomValues = new Map<string, ScalarPrimitive>();
  const mentionedKeys = new Set<string>();

  const registerAtom = (v: ScalarPrimitive) => {
    if (v === null || v === NOT_SET_SENTINEL) return;
    const k = atomKey(v);
    mentionedKeys.add(k);
    atomValues.set(k, v);
  };

  let sawNumericOp = false;
  let sawDateOp = false;
  let sawPatternOp = false;
  let sawEmptyStringCheck = false;

  for (const { pred } of predicates) {
    switch (pred.op) {
      case "eq":
      case "neq":
        registerAtom(pred.value);
        if (typeof pred.value === "number") sawNumericOp = true;
        break;
      case "in":
      case "notIn":
        for (const v of pred.value) {
          registerAtom(v);
          if (typeof v === "number") sawNumericOp = true;
        }
        break;
      case "gt":
      case "gte":
      case "lt":
      case "lte":
      case "between":
        sawNumericOp = true;
        break;
      case "onCalendarDate":
      case "beforeDate":
      case "afterDate":
      case "dateBetween":
        sawDateOp = true;
        break;
      case "contains":
      case "notContains":
      case "startsWith":
      case "endsWith":
      case "regex":
      case "containsAny":
      case "containsAll":
        sawPatternOp = true;
        break;
      case "isEmpty":
      case "isNotEmpty":
        sawEmptyStringCheck = true;
        break;
      default:
        break;
    }
  }

  let domain: DimDomainKind;
  if (forceKind) {
    domain = forceKind;
  } else if (factDef?.valueType === "boolean") {
    domain = { kind: "boolean" };
  } else if (factDef?.valueType === "enum" && factDef.allowedValues?.length) {
    domain = {
      kind: "enum",
      nonDeprecated: factDef.allowedValues
        .filter((o) => !o.deprecated)
        .map((o) => o.value),
      allOptions: factDef.allowedValues.map((o) => o.value),
    };
  } else if (factDef?.valueType === "number" || sawNumericOp) {
    domain = { kind: "number" };
  } else if (factDef?.valueType === "date" || sawDateOp) {
    domain = { kind: "date" };
  } else {
    domain = { kind: "string" };
  }

  const allAtomKeys = new Set<string>(mentionedKeys);
  const gapAtomKeys = new Set<string>();

  if (domain.kind === "boolean") {
    for (const b of [true, false]) {
      const k = atomKey(b);
      atomValues.set(k, b);
      allAtomKeys.add(k);
      gapAtomKeys.add(k);
    }
  } else if (domain.kind === "enum") {
    for (const opt of domain.allOptions) {
      const k = atomKey(opt);
      atomValues.set(k, opt);
      allAtomKeys.add(k);
    }
    for (const opt of domain.nonDeprecated) {
      gapAtomKeys.add(atomKey(opt));
    }
    if (gapAtomKeys.size === 0) {
      gapAtomKeys.add(OTHER_SENTINEL);
      allAtomKeys.add(OTHER_SENTINEL);
    }
  } else if (domain.kind === "string") {
    if (sawEmptyStringCheck) {
      const k = atomKey("");
      atomValues.set(k, "");
      allAtomKeys.add(k);
    }
    for (const k of allAtomKeys) {
      gapAtomKeys.add(k);
    }
    allAtomKeys.add(OTHER_SENTINEL);
    gapAtomKeys.add(OTHER_SENTINEL);
    if (sawPatternOp) {
      for (const { pred, rowIndex } of predicates) {
        if (
          pred.op === "contains" ||
          pred.op === "notContains" ||
          pred.op === "startsWith" ||
          pred.op === "endsWith" ||
          pred.op === "regex" ||
          pred.op === "containsAny" ||
          pred.op === "containsAll"
        ) {
          allAtomKeys.add(
            `__w:${rowIndex}:${pred.op}:${JSON.stringify(pred.value)}`,
          );
        }
      }
    }
  }

  return {
    key: `${factId}::${domain.kind === "relativeOffset" ? domain.unit : "base"}`,
    colKey,
    factId,
    nullable,
    domain,
    allAtomKeys,
    gapAtomKeys,
    atomValues,
  };
}

function stringMatchesPattern(
  candidate: string,
  pred: Extract<
    ConditionPredicate,
    { op: "contains" | "notContains" | "startsWith" | "endsWith" | "regex" }
  >,
): boolean {
  if (pred.op === "regex") {
    const matches = compileSafeRegex(pred.value, pred.ignoreCase ? "i" : "");
    return matches?.(candidate) ?? false;
  }
  const hay = pred.ignoreCase ? candidate.toLowerCase() : candidate;
  const needle = pred.ignoreCase ? pred.value.toLowerCase() : pred.value;
  switch (pred.op) {
    case "contains":
      return hay.includes(needle);
    case "notContains":
      return !hay.includes(needle);
    case "startsWith":
      return hay.startsWith(needle);
    case "endsWith":
      return hay.endsWith(needle);
  }
}

function fullDim(meta: DimMeta, forGap: boolean): DimSet {
  const includesMissing = forGap ? meta.nullable : true;
  if (
    meta.domain.kind === "number" ||
    meta.domain.kind === "date" ||
    meta.domain.kind === "relativeOffset"
  ) {
    const isInt =
      meta.domain.kind === "date" ||
      (meta.domain.kind === "relativeOffset" &&
        meta.domain.unit === "calendarDays");
    return {
      kind: "interval",
      isInteger: isInt,
      intervals: [
        {
          lo: Number.NEGATIVE_INFINITY,
          hi: Number.POSITIVE_INFINITY,
          loOpen: true,
          hiOpen: true,
        },
      ],
      includesMissing,
    };
  }
  return {
    kind: "atom",
    atoms: new Set(forGap ? meta.gapAtomKeys : meta.allAtomKeys),
    includesMissing,
  };
}

function predicateToDimSet(
  pred: ConditionPredicate | undefined,
  meta: DimMeta,
  rowIndex: number,
): DimSet {
  if (!pred || pred.op === "any") {
    return fullDim(meta, false);
  }

  if (
    meta.domain.kind === "number" ||
    meta.domain.kind === "date" ||
    meta.domain.kind === "relativeOffset"
  ) {
    const isInt =
      meta.domain.kind === "date" ||
      (meta.domain.kind === "relativeOffset" &&
        meta.domain.unit === "calendarDays");
    const fullIv: Interval1D[] = [
      {
        lo: Number.NEGATIVE_INFINITY,
        hi: Number.POSITIVE_INFINITY,
        loOpen: true,
        hiOpen: true,
      },
    ];

    switch (pred.op) {
      case "isSet":
        return {
          kind: "interval",
          isInteger: isInt,
          intervals: fullIv,
          includesMissing: false,
        };
      case "isNotSet":
      case "isEmpty":
        return {
          kind: "interval",
          isInteger: isInt,
          intervals: [],
          includesMissing: true,
        };
      case "isNotEmpty":
        return {
          kind: "interval",
          isInteger: isInt,
          intervals: fullIv,
          includesMissing: false,
        };
      case "eq":
        if (pred.value === null || pred.value === NOT_SET_SENTINEL) {
          return {
            kind: "interval",
            isInteger: isInt,
            intervals: [],
            includesMissing: true,
          };
        }
        return {
          kind: "interval",
          isInteger: isInt,
          intervals:
            typeof pred.value === "number" && Number.isFinite(pred.value)
              ? normalizeIntervals(
                  [
                    {
                      lo: pred.value,
                      hi: pred.value,
                      loOpen: false,
                      hiOpen: false,
                    },
                  ],
                  isInt,
                )
              : [],
          includesMissing: pred.missingPolicy === "includeMissing",
        };
      case "neq":
        if (pred.value === null || pred.value === NOT_SET_SENTINEL) {
          return {
            kind: "interval",
            isInteger: isInt,
            intervals: fullIv,
            includesMissing: false,
          };
        }
        return {
          kind: "interval",
          isInteger: isInt,
          intervals:
            typeof pred.value === "number" && Number.isFinite(pred.value)
              ? subtractIntervals(
                  fullIv,
                  [
                    {
                      lo: pred.value,
                      hi: pred.value,
                      loOpen: false,
                      hiOpen: false,
                    },
                  ],
                  isInt,
                )
              : fullIv,
          includesMissing: pred.missingPolicy === "includeMissing",
        };
      case "in": {
        const hasMissing =
          pred.value.includes(null) || pred.value.includes(NOT_SET_SENTINEL);
        const pts: Interval1D[] = [];
        for (const v of pred.value) {
          if (typeof v === "number" && Number.isFinite(v)) {
            pts.push({ lo: v, hi: v, loOpen: false, hiOpen: false });
          }
        }
        return {
          kind: "interval",
          isInteger: isInt,
          intervals: normalizeIntervals(pts, isInt),
          includesMissing:
            hasMissing || pred.missingPolicy === "includeMissing",
        };
      }
      case "notIn": {
        const hasMissing =
          pred.value.includes(null) || pred.value.includes(NOT_SET_SENTINEL);
        const pts: Interval1D[] = [];
        for (const v of pred.value) {
          if (typeof v === "number" && Number.isFinite(v)) {
            pts.push({ lo: v, hi: v, loOpen: false, hiOpen: false });
          }
        }
        return {
          kind: "interval",
          isInteger: isInt,
          intervals: subtractIntervals(
            fullIv,
            normalizeIntervals(pts, isInt),
            isInt,
          ),
          includesMissing: hasMissing
            ? false
            : pred.missingPolicy === "includeMissing",
        };
      }
      case "gt":
        return {
          kind: "interval",
          isInteger: isInt,
          intervals: normalizeIntervals(
            [
              {
                lo: pred.value,
                hi: Number.POSITIVE_INFINITY,
                loOpen: true,
                hiOpen: true,
              },
            ],
            isInt,
          ),
          includesMissing: false,
        };
      case "gte":
        return {
          kind: "interval",
          isInteger: isInt,
          intervals: normalizeIntervals(
            [
              {
                lo: pred.value,
                hi: Number.POSITIVE_INFINITY,
                loOpen: false,
                hiOpen: true,
              },
            ],
            isInt,
          ),
          includesMissing: false,
        };
      case "lt":
        return {
          kind: "interval",
          isInteger: isInt,
          intervals: normalizeIntervals(
            [
              {
                lo: Number.NEGATIVE_INFINITY,
                hi: pred.value,
                loOpen: true,
                hiOpen: true,
              },
            ],
            isInt,
          ),
          includesMissing: false,
        };
      case "lte":
        return {
          kind: "interval",
          isInteger: isInt,
          intervals: normalizeIntervals(
            [
              {
                lo: Number.NEGATIVE_INFINITY,
                hi: pred.value,
                loOpen: true,
                hiOpen: false,
              },
            ],
            isInt,
          ),
          includesMissing: false,
        };
      case "between":
        return {
          kind: "interval",
          isInteger: isInt,
          intervals: normalizeIntervals(
            [
              {
                lo: pred.min,
                hi: pred.max,
                loOpen: !(pred.minInclusive ?? true),
                hiOpen: !(pred.maxInclusive ?? true),
              },
            ],
            isInt,
          ),
          includesMissing: false,
        };
      case "relativeOffset": {
        const rawMin = pred.min ?? Number.NEGATIVE_INFINITY;
        const lo = pred.mode === "elapsed" ? Math.max(0, rawMin) : rawMin;
        const hi = pred.max ?? Number.POSITIVE_INFINITY;
        return {
          kind: "interval",
          isInteger: isInt,
          intervals: normalizeIntervals(
            [
              {
                lo,
                hi,
                loOpen: lo === Number.NEGATIVE_INFINITY,
                hiOpen: hi === Number.POSITIVE_INFINITY,
              },
            ],
            isInt,
          ),
          includesMissing: false,
        };
      }
      case "onCalendarDate": {
        const day = calendarDateToDayNumber(pred.date);
        return {
          kind: "interval",
          isInteger: true,
          intervals:
            day === null
              ? []
              : [{ lo: day, hi: day, loOpen: false, hiOpen: false }],
          includesMissing: false,
        };
      }
      case "beforeDate": {
        const day = calendarDateToDayNumber(pred.date);
        return {
          kind: "interval",
          isInteger: true,
          intervals:
            day === null
              ? []
              : normalizeIntervals(
                  [
                    {
                      lo: Number.NEGATIVE_INFINITY,
                      hi: day,
                      loOpen: true,
                      hiOpen: true,
                    },
                  ],
                  true,
                ),
          includesMissing: false,
        };
      }
      case "afterDate": {
        const day = calendarDateToDayNumber(pred.date);
        return {
          kind: "interval",
          isInteger: true,
          intervals:
            day === null
              ? []
              : normalizeIntervals(
                  [
                    {
                      lo: day,
                      hi: Number.POSITIVE_INFINITY,
                      loOpen: true,
                      hiOpen: true,
                    },
                  ],
                  true,
                ),
          includesMissing: false,
        };
      }
      case "dateBetween": {
        const minDay = calendarDateToDayNumber(pred.minDate);
        const maxDay = calendarDateToDayNumber(pred.maxDate);
        return {
          kind: "interval",
          isInteger: true,
          intervals:
            minDay === null || maxDay === null
              ? []
              : normalizeIntervals(
                  [{ lo: minDay, hi: maxDay, loOpen: false, hiOpen: false }],
                  true,
                ),
          includesMissing: false,
        };
      }
      default:
        return {
          kind: "interval",
          isInteger: isInt,
          intervals: [],
          includesMissing: false,
        };
    }
  }

  // Atom domain
  const universe = meta.allAtomKeys;
  switch (pred.op) {
    case "isSet":
      return {
        kind: "atom",
        atoms: new Set(universe),
        includesMissing: false,
      };
    case "isNotSet":
      return { kind: "atom", atoms: new Set(), includesMissing: true };
    case "isEmpty": {
      const atoms = new Set<string>();
      const emptyKey = atomKey("");
      if (universe.has(emptyKey)) atoms.add(emptyKey);
      return { kind: "atom", atoms, includesMissing: true };
    }
    case "isNotEmpty": {
      const atoms = new Set(universe);
      atoms.delete(atomKey(""));
      return { kind: "atom", atoms, includesMissing: false };
    }
    case "eq": {
      if (pred.value === null || pred.value === NOT_SET_SENTINEL) {
        return { kind: "atom", atoms: new Set(), includesMissing: true };
      }
      return {
        kind: "atom",
        atoms: new Set([atomKey(pred.value)]),
        includesMissing: pred.missingPolicy === "includeMissing",
      };
    }
    case "neq": {
      if (pred.value === null || pred.value === NOT_SET_SENTINEL) {
        return {
          kind: "atom",
          atoms: new Set(universe),
          includesMissing: false,
        };
      }
      const atoms = new Set(universe);
      atoms.delete(atomKey(pred.value));
      return {
        kind: "atom",
        atoms,
        includesMissing: pred.missingPolicy === "includeMissing",
      };
    }
    case "in": {
      const hasMissing =
        pred.value.includes(null) || pred.value.includes(NOT_SET_SENTINEL);
      const atoms = new Set<string>();
      for (const v of pred.value) {
        if (v !== null && v !== NOT_SET_SENTINEL) atoms.add(atomKey(v));
      }
      return {
        kind: "atom",
        atoms,
        includesMissing: hasMissing || pred.missingPolicy === "includeMissing",
      };
    }
    case "notIn": {
      const hasMissing =
        pred.value.includes(null) || pred.value.includes(NOT_SET_SENTINEL);
      const atoms = new Set(universe);
      for (const v of pred.value) {
        if (v !== null && v !== NOT_SET_SENTINEL) atoms.delete(atomKey(v));
      }
      return {
        kind: "atom",
        atoms,
        includesMissing: hasMissing
          ? false
          : pred.missingPolicy === "includeMissing",
      };
    }
    case "contains":
    case "notContains":
    case "startsWith":
    case "endsWith":
    case "regex": {
      const atoms = new Set<string>();
      for (const k of universe) {
        const val = meta.atomValues.get(k);
        if (typeof val === "string" && stringMatchesPattern(val, pred)) {
          atoms.add(k);
        }
      }
      if (meta.domain.kind === "string") {
        atoms.add(OTHER_SENTINEL);
        atoms.add(`__w:${rowIndex}:${pred.op}:${JSON.stringify(pred.value)}`);
      }
      return { kind: "atom", atoms, includesMissing: false };
    }
    case "containsAny":
    case "containsAll": {
      const atoms = new Set<string>();
      if (meta.domain.kind === "string") {
        atoms.add(OTHER_SENTINEL);
        atoms.add(`__w:${rowIndex}:${pred.op}:${JSON.stringify(pred.value)}`);
      }
      return { kind: "atom", atoms, includesMissing: false };
    }
    default:
      return { kind: "atom", atoms: new Set(), includesMissing: false };
  }
}

function synthesizeGapPredicate(
  dim: DimSet,
  meta: DimMeta,
): ConditionPredicate {
  const fact = meta.factId;
  if (dim.kind === "atom") {
    if (dim.atoms.size === 0 && dim.includesMissing) {
      return { op: "isNotSet", fact };
    }

    const hasOther = dim.atoms.has(OTHER_SENTINEL);
    if (hasOther) {
      const excluded: ScalarPrimitive[] = [];
      for (const k of meta.gapAtomKeys) {
        if (k === OTHER_SENTINEL) continue;
        if (!dim.atoms.has(k)) {
          const val = meta.atomValues.get(k);
          if (val !== undefined) excluded.push(val);
        }
      }
      const policy = dim.includesMissing
        ? { missingPolicy: "includeMissing" as const }
        : {};
      if (excluded.length === 0) {
        if (dim.includesMissing === meta.nullable) {
          return { op: "any", fact };
        }
        return { op: "isSet", fact };
      }
      const [onlyExcluded] = excluded;
      if (excluded.length === 1 && onlyExcluded !== undefined) {
        return { op: "neq", fact, value: onlyExcluded, ...policy };
      }
      return { op: "notIn", fact, value: excluded, ...policy };
    }

    const allGapCovered =
      dim.atoms.size === meta.gapAtomKeys.size &&
      [...meta.gapAtomKeys].every((k) => dim.atoms.has(k));

    if (allGapCovered && dim.includesMissing === meta.nullable) {
      return { op: "any", fact };
    }
    if (allGapCovered && !dim.includesMissing && meta.nullable) {
      return { op: "isSet", fact };
    }

    const values: ScalarPrimitive[] = [];
    for (const k of dim.atoms) {
      const v = meta.atomValues.get(k);
      if (v !== undefined) values.push(v);
    }

    const policy = dim.includesMissing
      ? { missingPolicy: "includeMissing" as const }
      : {};

    const [firstValue] = values;
    if (values.length === 1 && firstValue !== undefined) {
      return { op: "eq", fact, value: firstValue, ...policy };
    }
    if (values.length > 1) {
      return { op: "in", fact, value: values, ...policy };
    }
    return { op: "isNotSet", fact };
  }

  // Interval domain
  if (dim.intervals.length === 0 && dim.includesMissing) {
    return { op: "isNotSet", fact };
  }

  const onlyInterval =
    dim.intervals.length === 1 ? dim.intervals[0] : undefined;
  const isFull =
    onlyInterval !== undefined &&
    onlyInterval.lo === Number.NEGATIVE_INFINITY &&
    onlyInterval.hi === Number.POSITIVE_INFINITY;

  if (isFull) {
    if (dim.includesMissing === meta.nullable) {
      return { op: "any", fact };
    }
    if (!dim.includesMissing) {
      return { op: "isSet", fact };
    }
  }

  if (meta.domain.kind === "relativeOffset") {
    const iv = dim.intervals[0];
    if (!iv) return { op: "isNotSet", fact };
    return {
      op: "relativeOffset",
      fact,
      min: Number.isFinite(iv.lo) ? iv.lo : null,
      max: Number.isFinite(iv.hi) ? iv.hi : null,
      unit: meta.domain.unit,
    };
  }

  if (meta.domain.kind === "date") {
    const iv = dim.intervals[0];
    if (!iv) return { op: "isNotSet", fact };
    if (iv.lo === iv.hi && Number.isFinite(iv.lo)) {
      return {
        op: "onCalendarDate",
        fact: fact === "clock.now" ? undefined : fact,
        date: dayNumberToDateStr(iv.lo),
      };
    }
    if (iv.lo === Number.NEGATIVE_INFINITY && Number.isFinite(iv.hi)) {
      return {
        op: "beforeDate",
        fact: fact === "clock.now" ? undefined : fact,
        date: dayNumberToDateStr(iv.hiOpen ? iv.hi : iv.hi + 1),
      };
    }
    if (Number.isFinite(iv.lo) && iv.hi === Number.POSITIVE_INFINITY) {
      return {
        op: "afterDate",
        fact: fact === "clock.now" ? undefined : fact,
        date: dayNumberToDateStr(iv.loOpen ? iv.lo : iv.lo - 1),
      };
    }
    return {
      op: "dateBetween",
      fact: fact === "clock.now" ? undefined : fact,
      minDate: dayNumberToDateStr(iv.loOpen ? iv.lo + 1 : iv.lo),
      maxDate: dayNumberToDateStr(iv.hiOpen ? iv.hi - 1 : iv.hi),
    };
  }

  // Number domain
  const comp = complementIntervals(dim.intervals, dim.isInteger);
  const compArePoints =
    comp.length > 0 &&
    comp.every(
      (c) => Number.isFinite(c.lo) && c.lo === c.hi && !c.loOpen && !c.hiOpen,
    );
  if (compArePoints) {
    const policy = dim.includesMissing
      ? { missingPolicy: "includeMissing" as const }
      : {};
    const firstComp = comp[0];
    if (comp.length === 1 && firstComp !== undefined) {
      return { op: "neq", fact, value: firstComp.lo, ...policy };
    }
    return { op: "notIn", fact, value: comp.map((c) => c.lo), ...policy };
  }

  const iv = dim.intervals[0];
  if (!iv) return { op: "isNotSet", fact };
  const policy = dim.includesMissing
    ? { missingPolicy: "includeMissing" as const }
    : {};

  if (iv.lo === iv.hi && Number.isFinite(iv.lo)) {
    return { op: "eq", fact, value: iv.lo, ...policy };
  }
  if (iv.lo === Number.NEGATIVE_INFINITY && Number.isFinite(iv.hi)) {
    return {
      op: iv.hiOpen ? "lt" : "lte",
      fact,
      value: iv.hi,
    };
  }
  if (Number.isFinite(iv.lo) && iv.hi === Number.POSITIVE_INFINITY) {
    return {
      op: iv.loOpen ? "gt" : "gte",
      fact,
      value: iv.lo,
    };
  }
  return {
    op: "between",
    fact,
    min: iv.lo,
    max: iv.hi,
    minInclusive: !iv.loOpen,
    maxInclusive: !iv.hiOpen,
  };
}

function analyzeDecisionTable(
  stateId: string,
  state: Extract<LogicStateNode, { kind: "decisionTable" }>,
  catalog: FactCatalog | undefined,
  diagnostics: StaticDiagnostic[],
): void {
  const enabledRows = state.rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => row.enabled !== false);

  const columns: string[] = [...state.inputs];
  for (const { row } of enabledRows) {
    for (const k of Object.keys(row.cells)) {
      if (!columns.includes(k)) columns.push(k);
    }
  }

  if (columns.length === 0) return;

  // Determine dimension descriptors per column / relativeOffset unit
  const dimMetas: DimMeta[] = [];
  const relativeUnitsByFact = new Map<string, Set<string>>();
  const predsByFact = new Map<
    string,
    Array<{ pred: ConditionPredicate; rowIndex: number; colKey: string }>
  >();

  for (const colKey of columns) {
    for (const { row, index } of enabledRows) {
      const pred = Object.hasOwn(row.cells, colKey)
        ? row.cells[colKey]
        : undefined;
      if (!pred) continue;
      const factId =
        pred.op === "any" ? (pred.fact ?? colKey) : (pred.fact ?? "clock.now");
      let list = predsByFact.get(factId);
      if (!list) {
        list = [];
        predsByFact.set(factId, list);
      }
      list.push({ pred, rowIndex: index, colKey });
      if (pred.op === "relativeOffset") {
        let units = relativeUnitsByFact.get(factId);
        if (!units) {
          units = new Set();
          relativeUnitsByFact.set(factId, units);
        }
        units.add(pred.unit);
      }
    }
  }

  const seenDimKeys = new Set<string>();
  for (const colKey of columns) {
    const factPreds = predsByFact.get(colKey) ?? [];
    const relUnits = relativeUnitsByFact.get(colKey);

    if (relUnits && relUnits.size > 0) {
      for (const unit of relUnits) {
        const typedUnit = unit as "hours" | "days" | "calendarDays";
        const meta = inferDimMeta(
          colKey,
          colKey,
          factPreds.map((p) => ({ pred: p.pred, rowIndex: p.rowIndex })),
          catalog,
          { kind: "relativeOffset", unit: typedUnit },
        );
        if (!seenDimKeys.has(meta.key)) {
          seenDimKeys.add(meta.key);
          dimMetas.push(meta);
        }
      }
    } else {
      const meta = inferDimMeta(
        colKey,
        colKey,
        factPreds.map((p) => ({ pred: p.pred, rowIndex: p.rowIndex })),
        catalog,
      );
      if (!seenDimKeys.has(meta.key)) {
        seenDimKeys.add(meta.key);
        dimMetas.push(meta);
      }
    }
  }

  // Also include any extra factIds that appeared inside cells with a different pred.fact than colKey
  for (const [factId, factPreds] of predsByFact.entries()) {
    const colKey = factPreds[0]?.colKey ?? factId;
    const relUnits = relativeUnitsByFact.get(factId);
    if (relUnits && relUnits.size > 0) {
      for (const unit of relUnits) {
        const typedUnit = unit as "hours" | "days" | "calendarDays";
        const meta = inferDimMeta(
          colKey,
          factId,
          factPreds.map((p) => ({ pred: p.pred, rowIndex: p.rowIndex })),
          catalog,
          { kind: "relativeOffset", unit: typedUnit },
        );
        if (!seenDimKeys.has(meta.key)) {
          seenDimKeys.add(meta.key);
          dimMetas.push(meta);
        }
      }
    } else {
      const meta = inferDimMeta(
        colKey,
        factId,
        factPreds.map((p) => ({ pred: p.pred, rowIndex: p.rowIndex })),
        catalog,
      );
      if (!seenDimKeys.has(meta.key)) {
        seenDimKeys.add(meta.key);
        dimMetas.push(meta);
      }
    }
  }

  // Build abstract box for each enabled row
  const rowBoxes: Array<{
    row: (typeof state.rows)[number];
    index: number;
    box: Box;
    empty: boolean;
  }> = [];

  for (const { row, index } of enabledRows) {
    const dims: DimSet[] = [];
    let empty = false;

    for (const meta of dimMetas) {
      const cellPred = Object.hasOwn(row.cells, meta.colKey)
        ? row.cells[meta.colKey]
        : undefined;

      let dimSet: DimSet;
      if (!cellPred || cellPred.op === "any") {
        dimSet = fullDim(meta, false);
      } else {
        const cellFact = cellPred.fact ?? "clock.now";
        if (cellFact !== meta.factId) {
          dimSet = fullDim(meta, false);
        } else if (meta.domain.kind === "relativeOffset") {
          if (cellPred.op === "relativeOffset") {
            dimSet =
              cellPred.unit === meta.domain.unit
                ? predicateToDimSet(cellPred, meta, index)
                : {
                    kind: "interval",
                    isInteger: meta.domain.unit === "calendarDays",
                    intervals: [
                      {
                        lo: Number.NEGATIVE_INFINITY,
                        hi: Number.POSITIVE_INFINITY,
                        loOpen: true,
                        hiOpen: true,
                      },
                    ],
                    includesMissing: false,
                  };
          } else {
            dimSet = predicateToDimSet(cellPred, meta, index);
          }
        } else {
          dimSet = predicateToDimSet(cellPred, meta, index);
        }
      }

      if (isEmptyDim(dimSet)) empty = true;
      dims.push(dimSet);
    }

    rowBoxes.push({ row, index, box: dims, empty });
  }

  // 1. UNIQUE pairwise overlap check
  if (state.hitPolicy === "UNIQUE") {
    for (let i = 0; i < rowBoxes.length; i++) {
      const a = rowBoxes[i];
      if (!a || a.empty) continue;
      for (let j = i + 1; j < rowBoxes.length; j++) {
        const b = rowBoxes[j];
        if (!b || b.empty) continue;
        if (intersectBoxes(a.box, b.box) !== null) {
          diagnostics.push({
            severity: "error",
            code: "UNIQUE_OVERLAP",
            stateId,
            rowId: b.row.id,
            message: `Rows "${a.row.id}" and "${b.row.id}" overlap in UNIQUE decisionTable "${stateId}".`,
          });
        }
      }
    }
  }

  // 2. FIRST / PRIORITY shadowing check (multi-row sequential subtraction)
  if (state.hitPolicy === "FIRST" || state.hitPolicy === "PRIORITY") {
    const ordered = [...rowBoxes];
    if (state.hitPolicy === "PRIORITY") {
      ordered.sort(
        (a, b) =>
          (b.row.priority ?? 0) - (a.row.priority ?? 0) || a.index - b.index,
      );
    }

    const priorBoxes: Box[] = [];
    for (const item of ordered) {
      if (item.empty) continue;
      let remaining: Box[] = [item.box];
      for (const prior of priorBoxes) {
        remaining = subtractBoxes(remaining, prior, MAX_BOX_PIECES);
        if (remaining.length === 0) break;
      }
      if (remaining.length === 0) {
        diagnostics.push({
          severity: "warn",
          code: "SHADOWED_ROW",
          stateId,
          rowId: item.row.id,
          message: `Row "${item.row.id}" in ${state.hitPolicy} decisionTable "${stateId}" is completely shadowed by preceding rows.`,
        });
      }
      priorBoxes.push(item.box);
    }
  }

  // 3. Uncovered domain gap check
  const fullGapBox: Box = dimMetas.map((m) => fullDim(m, true));
  let uncovered: Box[] = [fullGapBox];

  for (const item of rowBoxes) {
    if (item.empty) continue;
    uncovered = subtractBoxes(uncovered, item.box, MAX_BOX_PIECES);
    if (uncovered.length === 0) break;
  }

  if (uncovered.length > 0) {
    const severity = state.defaultTarget ? "info" : "warn";
    const count = Math.min(uncovered.length, MAX_GAP_DIAGNOSTICS);
    for (let i = 0; i < count; i++) {
      const piece = uncovered[i];
      if (!piece) continue;
      const gapSuggestion: Record<string, ConditionPredicate> = {};
      for (let d = 0; d < dimMetas.length; d++) {
        const meta = dimMetas[d];
        const slice = piece[d];
        if (!meta || !slice) continue;
        // For multiple relativeOffset sub-dims on same col, avoid overwriting with an unconstrained "any"
        const pred = synthesizeGapPredicate(slice, meta);
        if (!Object.hasOwn(gapSuggestion, meta.colKey) || pred.op !== "any") {
          gapSuggestion[meta.colKey] = pred;
        }
      }
      diagnostics.push({
        severity,
        code: "UNCOVERED_DOMAIN_GAP",
        stateId,
        message: `DecisionTable "${stateId}" has an uncovered input domain gap${state.defaultTarget ? " (falls back to defaultTarget)" : ""}.`,
        gapSuggestion,
      });
    }
  }
}

// ============================================================================
// Public Analyzer Entrypoint
// ============================================================================

/**
 * Perform sound static analysis on a `LogicDocument` or `LogicGraph`:
 * - Graph structural checks (missing initial/target, unreachable states, cycles/self-loops, subflow cycles & hash mismatch)
 * - Catalog checks (unknown facts, deprecated facts, deprecated enum values)
 * - Hyperrectangle abstract interpretation of decision tables (UNIQUE overlaps, FIRST/PRIORITY shadowing, domain gaps)
 */
export function analyzeLogicDocument(
  input: LogicDocument | LogicGraph,
  catalog?: FactCatalog,
  subflows?: Readonly<Record<string, LogicDocument>>,
): StaticDiagnostic[] {
  const isDoc = "logic" in input;
  const graph = isDoc ? input.logic : input;
  const diagnostics: StaticDiagnostic[] = [];

  const states = graph.states;
  const hasInitial =
    Boolean(graph.initialState) && Object.hasOwn(states, graph.initialState);

  if (!hasInitial) {
    diagnostics.push({
      severity: "error",
      code: "MISSING_INITIAL_STATE",
      stateId: graph.initialState || undefined,
      message: `Initial state "${graph.initialState}" does not exist in graph.states.`,
    });
  }

  // 1. Missing targets across all states
  for (const [stateId, state] of Object.entries(states)) {
    const seenMissing = new Set<string>();
    for (const targetId of getAllDeclaredTargets(state)) {
      if (!Object.hasOwn(states, targetId) && !seenMissing.has(targetId)) {
        seenMissing.add(targetId);
        diagnostics.push({
          severity: "error",
          code: "MISSING_TARGET_STATE",
          stateId,
          message: `State "${stateId}" references missing target state "${targetId}".`,
        });
      }
    }
  }

  // 2. Reachability from initialState & adjacency construction
  const adj = new Map<string, string[]>();
  const reverseAdj = new Map<string, string[]>();
  const terminalIds: string[] = [];

  for (const [stateId, state] of Object.entries(states)) {
    const targets = getRuntimeTargets(state).filter((t) =>
      Object.hasOwn(states, t),
    );
    adj.set(stateId, targets);
    for (const t of targets) {
      let rev = reverseAdj.get(t);
      if (!rev) {
        rev = [];
        reverseAdj.set(t, rev);
      }
      rev.push(stateId);
    }
    if (state.kind === "terminal") {
      terminalIds.push(stateId);
    }
  }

  const reachable = new Set<string>();
  if (hasInitial) {
    const queue = [graph.initialState];
    reachable.add(graph.initialState);
    while (queue.length > 0) {
      const cur = queue.shift();
      if (cur === undefined) break;
      for (const nxt of adj.get(cur) ?? []) {
        if (!reachable.has(nxt)) {
          reachable.add(nxt);
          queue.push(nxt);
        }
      }
    }

    for (const stateId of Object.keys(states)) {
      if (!reachable.has(stateId)) {
        diagnostics.push({
          severity: "warn",
          code: "UNREACHABLE_STATE",
          stateId,
          message: `State "${stateId}" is unreachable from initialState "${graph.initialState}".`,
        });
      }
    }
  }

  // 3. Reverse BFS from terminals + SCC cycle/self-loop detection
  const canReachTerminal = new Set<string>(terminalIds);
  const revQueue = [...terminalIds];
  while (revQueue.length > 0) {
    const cur = revQueue.shift();
    if (cur === undefined) break;
    for (const prev of reverseAdj.get(cur) ?? []) {
      if (!canReachTerminal.has(prev)) {
        canReachTerminal.add(prev);
        revQueue.push(prev);
      }
    }
  }

  const activeNodes = hasInitial ? [...reachable] : Object.keys(states);
  const sccs = findSccs(activeNodes, adj);

  for (const scc of sccs) {
    const rep = scc[0];
    if (rep === undefined) continue;
    const hasSelfEdge =
      scc.length === 1 && (adj.get(rep)?.includes(rep) ?? false);
    if ((scc.length > 1 || hasSelfEdge) && !canReachTerminal.has(rep)) {
      diagnostics.push({
        severity: "error",
        code: "CYCLE_WITHOUT_EXIT",
        stateId: rep,
        message: `Cycle involving [${scc.join(", ")}] cannot exit to any terminal state.`,
      });
    }
  }

  for (const stateId of activeNodes) {
    const state = states[stateId];
    if (
      state &&
      state.kind !== "step" &&
      (adj.get(stateId)?.includes(stateId) ?? false)
    ) {
      diagnostics.push({
        severity: canReachTerminal.has(stateId) ? "warn" : "error",
        code: "SELF_LOOP",
        stateId,
        message: `Non-step state "${stateId}" has a direct self-loop.`,
      });
    }
  }

  // 4. Subflow cycles & pinnedLogicHash checks
  const rootId = isDoc ? input.id : "__inline__";
  const visitingStack = new Set<string>([rootId]);
  const visitedFlows = new Set<string>([rootId]);

  const walkSubflows = (docGraph: LogicGraph, path: string[]) => {
    for (const [stateId, state] of Object.entries(docGraph.states)) {
      if (state.kind !== "subflow") continue;
      const refKey = formatSubflowKey(state.flowRef);
      const child = subflows?.[refKey] ?? subflows?.[state.flowRef.flowId];

      if (
        child &&
        state.flowRef.pinnedLogicHash &&
        child.contract.logicHash !== state.flowRef.pinnedLogicHash
      ) {
        diagnostics.push({
          severity: "error",
          code: "SUBFLOW_HASH_MISMATCH",
          stateId,
          message: `Subflow "${state.flowRef.flowId}" pinnedLogicHash "${state.flowRef.pinnedLogicHash}" does not match "${child.contract.logicHash}".`,
        });
      }

      const targetFlowId = child ? child.id : state.flowRef.flowId;
      if (visitingStack.has(targetFlowId)) {
        diagnostics.push({
          severity: "error",
          code: "SUBFLOW_CYCLE",
          stateId,
          message: `Subflow cycle detected: ${[...path, targetFlowId].join(" -> ")}.`,
        });
        continue;
      }

      if (child && !visitedFlows.has(child.id)) {
        visitedFlows.add(child.id);
        visitingStack.add(child.id);
        walkSubflows(child.logic, [...path, child.id]);
        visitingStack.delete(child.id);
      }
    }
  };

  walkSubflows(graph, [rootId]);

  // 5. Catalog checks (unknown facts, deprecated facts, deprecated enum values)
  if (catalog) {
    const reportedUnknown = new Set<string>();
    const reportedDeprecatedFact = new Set<string>();
    const reportedDeprecatedEnum = new Set<string>();
    const reportedAtAnyState = new Set<string>();

    const checkFact = (factId: string, stateId?: string) => {
      const ns = factNamespaceOf(factId);
      if (stateId) reportedAtAnyState.add(factId);

      if (ns !== "derived" && !Object.hasOwn(catalog.facts, factId)) {
        const key = `${stateId ?? ""}::${factId}`;
        if (!reportedUnknown.has(key)) {
          reportedUnknown.add(key);
          diagnostics.push({
            severity: "warn",
            code: "UNKNOWN_FACT",
            factId,
            stateId,
            message: `Fact "${factId}" is not registered in catalog "${catalog.version}".`,
          });
        }
        return;
      }

      const def = Object.hasOwn(catalog.facts, factId)
        ? catalog.facts[factId]
        : undefined;
      if (def?.deprecated) {
        const key = `${stateId ?? ""}::${factId}`;
        if (!reportedDeprecatedFact.has(key)) {
          reportedDeprecatedFact.add(key);
          diagnostics.push({
            severity: "warn",
            code: "DEPRECATED_FACT",
            factId,
            stateId,
            message: `Fact "${factId}" is marked deprecated in catalog "${catalog.version}".`,
          });
        }
      }
    };

    const checkPredicateCatalog = (
      pred: ConditionPredicate,
      stateId: string,
      opts: { ruleId?: string; rowId?: string; fallbackFact?: string },
    ) => {
      if (
        pred.op === "regex" &&
        !compileSafeRegex(pred.value, pred.ignoreCase ? "i" : "")
      ) {
        diagnostics.push({
          severity: "error",
          code: "INVALID_REGEX",
          message: INVALID_REGEX_MESSAGE,
          factId: pred.fact,
          stateId,
          ruleId: opts.ruleId,
          rowId: opts.rowId,
        });
      }
      const factId =
        pred.op === "any" ? (pred.fact ?? opts.fallbackFact) : pred.fact;
      if (!factId) return;
      checkFact(factId, stateId);

      const def = Object.hasOwn(catalog.facts, factId)
        ? catalog.facts[factId]
        : undefined;
      if (!def?.allowedValues) return;

      const deprecatedValues = new Set(
        def.allowedValues.filter((o) => o.deprecated).map((o) => o.value),
      );
      if (deprecatedValues.size === 0) return;

      const checkVal = (val: ScalarPrimitive) => {
        if (typeof val !== "string" || !deprecatedValues.has(val)) return;
        const key = `${stateId}::${factId}::${val}`;
        if (!reportedDeprecatedEnum.has(key)) {
          reportedDeprecatedEnum.add(key);
          diagnostics.push({
            severity: "warn",
            code: "DEPRECATED_ENUM_VALUE",
            factId,
            stateId,
            ruleId: opts.ruleId,
            rowId: opts.rowId,
            message: `Enum option "${val}" for fact "${factId}" is marked deprecated.`,
          });
        }
      };

      if (pred.op === "eq" || pred.op === "neq") {
        checkVal(pred.value);
      } else if (
        pred.op === "in" ||
        pred.op === "notIn" ||
        pred.op === "containsAny" ||
        pred.op === "containsAll"
      ) {
        for (const v of pred.value) checkVal(v);
      }
    };

    for (const [stateId, state] of Object.entries(states)) {
      const checkOutput = (
        output: Readonly<Record<string, DerivedExpr>> | undefined,
      ) => {
        for (const expr of Object.values(output ?? {})) {
          walkDerivedExprFacts(expr, (id) => checkFact(id, stateId));
        }
      };
      if ("defaultOutputExpressions" in state)
        checkOutput(state.defaultOutputExpressions);
      switch (state.kind) {
        case "branch":
          for (const rule of state.rules) {
            checkOutput(rule.outputExpressions);
            walkConditionPredicates(rule.when, (pred) =>
              checkPredicateCatalog(pred, stateId, { ruleId: rule.id }),
            );
          }
          break;
        case "decisionTable":
          for (const col of state.inputs) checkFact(col, stateId);
          for (const row of state.rows) {
            checkOutput(row.outputExpressions);
            for (const [colKey, cell] of Object.entries(row.cells)) {
              checkPredicateCatalog(cell, stateId, {
                rowId: row.id,
                fallbackFact: colKey,
              });
            }
          }
          break;
        case "compute":
          for (const assignment of state.assignments) {
            walkDerivedExprFacts(assignment.expr, (factId) =>
              checkFact(factId, stateId),
            );
          }
          break;
        case "step":
          for (const tr of state.transitions) {
            checkOutput(tr.outputExpressions);
            if (tr.when) {
              walkConditionPredicates(tr.when, (pred) =>
                checkPredicateCatalog(pred, stateId, { ruleId: tr.id }),
              );
            }
          }
          break;
        case "subflow":
          if (state.inputMap) {
            for (const src of Object.values(state.inputMap)) {
              if (factNamespaceOf(src) !== null) checkFact(src, stateId);
            }
          }
          break;
        case "terminal":
          checkOutput(state.outputExpressions);
          break;
      }
    }

    for (const factId of [...graph.variables.db, ...graph.variables.req]) {
      if (!reportedAtAnyState.has(factId)) {
        checkFact(factId);
      }
    }
  }

  // 6. Decision table hyperrectangle analysis
  for (const [stateId, state] of Object.entries(states)) {
    if (state.kind === "decisionTable") {
      analyzeDecisionTable(stateId, state, catalog, diagnostics);
    }
  }

  return diagnostics;
}
