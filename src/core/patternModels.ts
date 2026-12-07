import { isForbiddenObjectKey } from "./canonical";
import { humanizeIdentifier } from "./catalog";
import {
  describeConditionNode,
  describeDerivedExpr,
  formatStateLabel,
} from "./explain";
import { collectStateTargets } from "./graphTopology";
import type {
  ConditionNode,
  ConditionPredicate,
  DecisionTableRow,
  DecisionTableStateNode,
  DerivedExpr,
  EvaluationResult,
  LogicDocument,
  LogicStateNode,
  OutcomeChainStateNode,
  StateTraceStep,
} from "./types";

export * from "./patternGraphModels";

const normK = (k: string) => (k.startsWith("derived.") ? k : `derived.${k}`);
const getSt = (states: Readonly<Record<string, LogicStateNode>>, id: string) =>
  !isForbiddenObjectKey(id) && Object.hasOwn(states, id)
    ? states[id]
    : undefined;

function readNum(
  record: Readonly<Record<string, unknown>> | undefined,
  key: string,
): number | undefined {
  if (!record || isForbiddenObjectKey(key)) return undefined;
  const nk = normK(key);
  const raw = Object.hasOwn(record, nk)
    ? record[nk]
    : Object.hasOwn(record, key)
      ? record[key]
      : undefined;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function readPath(
  obj: Readonly<Record<string, unknown>>,
  path: string,
): unknown {
  if (Object.hasOwn(obj, path)) return obj[path];
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (
      isForbiddenObjectKey(part) ||
      cur === null ||
      typeof cur !== "object" ||
      !Object.hasOwn(cur, part)
    ) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function resolveScorecardFactNum(
  factId: string,
  derived: Readonly<Record<string, unknown>> | undefined,
  snapshot:
    | {
        db: Readonly<Record<string, unknown>>;
        req: Readonly<Record<string, unknown>>;
      }
    | undefined,
  defaultValue?: number,
): number | undefined {
  const fromDerived = readNum(derived, factId);
  if (fromDerived !== undefined) return fromDerived;
  if (snapshot) {
    let raw: unknown;
    if (factId.startsWith("req.")) {
      raw =
        readPath(snapshot.req, factId) ??
        readPath(snapshot.req, factId.slice(4));
    } else if (factId.startsWith("db.")) {
      raw =
        readPath(snapshot.db, factId) ?? readPath(snapshot.db, factId.slice(3));
    }
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "boolean") return raw ? 1 : 0;
  }
  return defaultValue !== undefined && Number.isFinite(defaultValue)
    ? defaultValue
    : undefined;
}

export interface OutcomeChainFlowSummary {
  totalRuns: number;
  initialCounts: Record<string, number>;
  finalCounts: Record<string, number>;
  flowPairs: Array<{ from: string; to: string; count: number }>;
  transitionCounts: Record<string, number>;
  deadOutcomes: string[];
  deadTransitions: string[];
}

export function buildOutcomeChainFlowSummary(
  state: OutcomeChainStateNode,
  results: readonly EvaluationResult[],
): OutcomeChainFlowSummary {
  const initialCounts: Record<string, number> = {};
  const finalCounts: Record<string, number> = {};
  const transitionCounts: Record<string, number> = {};
  const pairs = new Map<string, { from: string; to: string; count: number }>();
  const seen = new Set<string>();
  let totalRuns = 0;
  for (const res of results) {
    for (const step of res.trace.steps) {
      const oc = step.outcomeChainTrace;
      if (step.kind !== "outcomeChain" || !oc) continue;
      if (state.outcomeKey && oc.outcomeKey !== state.outcomeKey) continue;
      totalRuns++;
      const { initialOutcomeId: init, finalOutcomeId: fin } = oc;
      seen.add(init);
      seen.add(fin);
      if (!isForbiddenObjectKey(init))
        initialCounts[init] = (initialCounts[init] ?? 0) + 1;
      if (!isForbiddenObjectKey(fin))
        finalCounts[fin] = (finalCounts[fin] ?? 0) + 1;
      const pk = `${init}\0${fin}`;
      const cur = pairs.get(pk);
      if (cur) cur.count++;
      else pairs.set(pk, { from: init, to: fin, count: 1 });
      for (const h of oc.hops) {
        seen.add(h.from);
        seen.add(h.to);
        if (!isForbiddenObjectKey(h.transitionId)) {
          transitionCounts[h.transitionId] =
            (transitionCounts[h.transitionId] ?? 0) + 1;
        }
      }
    }
  }
  return {
    totalRuns,
    initialCounts,
    finalCounts,
    flowPairs: [...pairs.values()].sort(
      (a, b) =>
        b.count - a.count ||
        a.from.localeCompare(b.from) ||
        a.to.localeCompare(b.to),
    ),
    transitionCounts,
    deadOutcomes: state.outcomes.map((o) => o.id).filter((id) => !seen.has(id)),
    deadTransitions: state.transitions
      .map((t) => t.id)
      .filter((id) => !Object.hasOwn(transitionCounts, id)),
  };
}

export interface PivotNumericGap {
  factId: string;
  from: number;
  to: number;
  fromInclusive: boolean;
  toInclusive: boolean;
  description: string;
}

export interface PivotGridModel {
  rowFact?: string;
  colFact?: string;
  extraFacts: string[];
  extraFactOptions: Record<string, string[]>;
  rowBuckets: Array<{ key: string; label: string }>;
  colBuckets: Array<{ key: string; label: string }>;
  cells: Record<string, Record<string, DecisionTableRow[]>>;
  numericGaps: PivotNumericGap[];
  activeRowId?: string;
  activeRowIds: string[];
}

function summarizePred(p: ConditionPredicate | undefined): string {
  if (!p || p.op === "any") return "*";
  if (p.op === "eq") return `= ${String(p.value)}`;
  if (p.op === "neq") return `!= ${String(p.value)}`;
  if (p.op === "in") return `in [${p.value.map(String).join(", ")}]`;
  if (p.op === "notIn") return `not in [${p.value.map(String).join(", ")}]`;
  if (p.op === "gt") return `> ${p.value}`;
  if (p.op === "gte") return `>= ${p.value}`;
  if (p.op === "lt") return `< ${p.value}`;
  if (p.op === "lte") return `<= ${p.value}`;
  if (p.op === "between") {
    const l = p.minInclusive === false ? "(" : "[";
    const r = p.maxInclusive === false ? ")" : "]";
    return `${l}${p.min}, ${p.max}${r}`;
  }
  return describeConditionNode(p);
}

interface NumInterval {
  min: number;
  max: number;
  minInc: boolean;
  maxInc: boolean;
}

function toInterval(p: ConditionPredicate | undefined): NumInterval | null {
  if (!p) return null;
  if (
    p.op === "eq" &&
    typeof p.value === "number" &&
    Number.isFinite(p.value)
  ) {
    return { min: p.value, max: p.value, minInc: true, maxInc: true };
  }
  if (p.op === "gt")
    return {
      min: p.value,
      max: Number.POSITIVE_INFINITY,
      minInc: false,
      maxInc: false,
    };
  if (p.op === "gte")
    return {
      min: p.value,
      max: Number.POSITIVE_INFINITY,
      minInc: true,
      maxInc: false,
    };
  if (p.op === "lt")
    return {
      min: Number.NEGATIVE_INFINITY,
      max: p.value,
      minInc: false,
      maxInc: false,
    };
  if (p.op === "lte")
    return {
      min: Number.NEGATIVE_INFINITY,
      max: p.value,
      minInc: false,
      maxInc: true,
    };
  if (p.op === "between") {
    return {
      min: p.min,
      max: p.max,
      minInc: p.minInclusive !== false,
      maxInc: p.maxInclusive !== false,
    };
  }
  return null;
}

function detectAxisGaps(
  factId: string,
  rows: readonly DecisionTableRow[],
): PivotNumericGap[] {
  const ivs = rows
    .filter((r) => r.enabled !== false)
    .map((r) => toInterval(r.cells[factId]))
    .filter((x): x is NumInterval => x !== null)
    .sort((a, b) => a.min - b.min || a.max - b.max);
  const first = ivs[0];
  if (!first || ivs.length < 2) return [];
  const gaps: PivotNumericGap[] = [];
  let maxEnd = first.max;
  let maxInc = first.maxInc;
  for (const cur of ivs.slice(1)) {
    if (
      Number.isFinite(maxEnd) &&
      Number.isFinite(cur.min) &&
      (maxEnd < cur.min || (maxEnd === cur.min && !maxInc && !cur.minInc))
    ) {
      gaps.push({
        factId,
        from: maxEnd,
        to: cur.min,
        fromInclusive: !maxInc,
        toInclusive: !cur.minInc,
        description: `Uncovered range between ${maxEnd} and ${cur.min} on ${factId}.`,
      });
    }
    if (cur.max > maxEnd || (cur.max === maxEnd && cur.maxInc)) {
      maxEnd = cur.max;
      maxInc = cur.maxInc;
    }
  }
  return gaps;
}

export function buildPivotGridModel(
  state: DecisionTableStateNode,
  traceStep?: StateTraceStep,
  axes?: {
    rowFact?: string;
    colFact?: string;
    filters?: Readonly<Record<string, string>>;
  },
): PivotGridModel {
  const rowFact = axes?.rowFact ?? state.inputs[0];
  const colFact = axes?.colFact ?? state.inputs.find((f) => f !== rowFact);
  const extraFacts = state.inputs.filter((f) => f !== rowFact && f !== colFact);
  const extraFactOptions: Record<string, string[]> = {};
  for (const ef of extraFacts) {
    if (!isForbiddenObjectKey(ef)) {
      extraFactOptions[ef] = [
        ...new Set(state.rows.map((r) => summarizePred(r.cells[ef]))),
      ];
    }
  }
  const filters = axes?.filters ?? {};
  const filtered = state.rows.filter((r) =>
    extraFacts.every((ef) => {
      const fv = Object.hasOwn(filters, ef) ? filters[ef] : undefined;
      return !fv || fv === "*" || summarizePred(r.cells[ef]) === fv;
    }),
  );
  const rowBuckets = new Map<string, { key: string; label: string }>();
  const colBuckets = new Map<string, { key: string; label: string }>();
  const cells: Record<string, Record<string, DecisionTableRow[]>> = {};
  for (const row of filtered) {
    const rk = rowFact ? summarizePred(row.cells[rowFact]) : "*";
    const ck = colFact ? summarizePred(row.cells[colFact]) : "*";
    if (isForbiddenObjectKey(rk) || isForbiddenObjectKey(ck)) continue;
    if (!rowBuckets.has(rk)) rowBuckets.set(rk, { key: rk, label: rk });
    if (!colBuckets.has(ck)) colBuckets.set(ck, { key: ck, label: ck });
    cells[rk] ??= {};
    cells[rk][ck] ??= [];
    cells[rk][ck].push(row);
  }
  const activeRowIds = traceStep?.matchedRowIds
    ? [...traceStep.matchedRowIds]
    : [];
  return {
    rowFact,
    colFact,
    extraFacts,
    extraFactOptions,
    rowBuckets: [...rowBuckets.values()],
    colBuckets: [...colBuckets.values()],
    cells,
    numericGaps: [
      ...(rowFact ? detectAxisGaps(rowFact, filtered) : []),
      ...(colFact ? detectAxisGaps(colFact, filtered) : []),
    ],
    activeRowId: activeRowIds[0],
    activeRowIds,
  };
}

export interface ScorecardFactor {
  key: string;
  label: string;
  weight: number;
  minPoints: number;
  maxPoints: number;
  activePoints?: number;
}

export interface ScorecardBand {
  id: string;
  label: string;
  min?: number;
  max?: number;
  target: string;
  matched?: boolean;
}

export interface ScorecardModel {
  computeStateId: string;
  branchStateId: string;
  scoreKey: string;
  factors: ScorecardFactor[];
  minScore: number;
  maxScore: number;
  bands: ScorecardBand[];
  activeTotalScore?: number;
  activeBandId?: string;
}

function bandBounds(node: ConditionNode, scoreKey: string) {
  const out: { min?: number; max?: number } = {};
  const setMin = (v: number) => {
    out.min = out.min !== undefined ? Math.max(out.min, v) : v;
  };
  const setMax = (v: number) => {
    out.max = out.max !== undefined ? Math.min(out.max, v) : v;
  };
  const walk = (n: ConditionNode) => {
    if (n.op === "all") {
      for (const c of n.conditions) walk(c);
      return;
    }
    if (!("fact" in n) || !n.fact || normK(n.fact) !== scoreKey) return;
    if (n.op === "gt" || n.op === "gte") setMin(n.value);
    else if (n.op === "lt" || n.op === "lte") setMax(n.value);
    else if (n.op === "between") {
      setMin(n.min);
      setMax(n.max);
    } else if (n.op === "eq" && typeof n.value === "number") {
      setMin(n.value);
      setMax(n.value);
    }
  };
  walk(node);
  return out;
}

function mapRange(
  e: Extract<DerivedExpr, { kind: "mapValue" }>,
): [number, number] {
  const nums = [
    ...Object.values(e.mapping),
    ...(e.fallback !== undefined ? [e.fallback] : []),
  ].filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return nums.length > 0 ? [Math.min(...nums), Math.max(...nums)] : [0, 0];
}

export function buildScorecardModel(
  doc: LogicDocument,
  evalResult?: EvaluationResult,
  snapshot?: {
    db: Readonly<Record<string, unknown>>;
    req: Readonly<Record<string, unknown>>;
  },
): ScorecardModel | null {
  const states = doc.logic.states;
  for (const [cid, cSt] of Object.entries(states)) {
    if (isForbiddenObjectKey(cid) || cSt.kind !== "compute") continue;
    const hasScoreOp = cSt.assignments.some(
      (a) => a.expr.kind === "weightedSum" || a.expr.kind === "mapValue",
    );
    if (!hasScoreOp) continue;

    const mapRanges = new Map<string, [number, number]>();
    let clamp: [number, number] | undefined;
    let primaryKey: string | undefined;
    let hasWeightedSum = false;
    for (const a of cSt.assignments) {
      const nk = normK(a.key);
      if (a.expr.kind === "mapValue") {
        mapRanges.set(nk, mapRange(a.expr));
        primaryKey ??= nk;
      } else if (a.expr.kind === "weightedSum") {
        hasWeightedSum = true;
        primaryKey = nk;
      } else if (
        a.expr.kind === "sum" &&
        !hasWeightedSum &&
        mapRanges.size > 0
      ) {
        const feedsMap = a.expr.inputs.some(
          (i) => i.kind === "fact" && mapRanges.has(normK(i.fact)),
        );
        if (feedsMap) primaryKey = nk;
      } else if (a.expr.kind === "clamp") {
        primaryKey = nk;
        clamp = [a.expr.min, a.expr.max];
      }
    }
    if (!primaryKey) continue;

    let cursor = cSt.next;
    const seen = new Set([cid]);
    while (!seen.has(cursor)) {
      seen.add(cursor);
      const nxt = getSt(states, cursor);
      if (!nxt) break;
      if (nxt.kind === "compute") {
        cursor = nxt.next;
        continue;
      }
      if (nxt.kind !== "branch") break;
      const ws = cSt.assignments.find((a) => a.expr.kind === "weightedSum");
      const factors: ScorecardFactor[] =
        ws?.expr.kind === "weightedSum"
          ? ws.expr.terms.map((t) => {
              const r = mapRanges.get(normK(t.fact));
              const raw = resolveScorecardFactNum(
                t.fact,
                evalResult?.derivedValues,
                snapshot,
                t.defaultValue,
              );
              return {
                key: t.fact,
                label: humanizeIdentifier(t.fact),
                weight: t.weight,
                minPoints: r
                  ? Math.min(r[0] * t.weight, r[1] * t.weight)
                  : Math.min(0, t.weight),
                maxPoints: r
                  ? Math.max(r[0] * t.weight, r[1] * t.weight)
                  : Math.max(0, t.weight),
                activePoints: raw !== undefined ? raw * t.weight : undefined,
              };
            })
          : cSt.assignments
              .filter(
                (
                  a,
                ): a is typeof a & {
                  expr: Extract<DerivedExpr, { kind: "mapValue" }>;
                } => a.expr.kind === "mapValue",
              )
              .map((a) => {
                const [mn, mx] = mapRange(a.expr);
                return {
                  key: normK(a.key),
                  label: humanizeIdentifier(a.key),
                  weight: 1,
                  minPoints: mn,
                  maxPoints: mx,
                  activePoints: readNum(evalResult?.derivedValues, a.key),
                };
              });
      const bStep = evalResult?.trace.steps.find((s) => s.stateId === cursor);
      const bands: ScorecardBand[] = [
        ...nxt.rules.map((r) => ({
          id: r.id,
          label: r.label?.trim() || humanizeIdentifier(r.id),
          ...bandBounds(r.when, primaryKey),
          target: r.target,
          matched: bStep ? bStep.matchedRuleId === r.id : undefined,
        })),
        {
          id: "__default__",
          label: "Default",
          target: nxt.defaultTarget,
          matched: bStep ? !bStep.matchedRuleId : undefined,
        },
      ];
      return {
        computeStateId: cid,
        branchStateId: cursor,
        scoreKey: primaryKey,
        factors,
        minScore: clamp?.[0] ?? factors.reduce((s, f) => s + f.minPoints, 0),
        maxScore: clamp?.[1] ?? factors.reduce((s, f) => s + f.maxPoints, 0),
        bands,
        activeTotalScore: readNum(evalResult?.derivedValues, primaryKey),
        activeBandId: bStep
          ? (bStep.matchedRuleId ?? "__default__")
          : undefined,
      };
    }
  }
  return null;
}

export interface WaterfallStep {
  id: string;
  label: string;
  kind: "base" | "delta" | "clamp" | "total";
  value?: number;
  expressionText?: string;
  activeValue?: number;
}

export interface WaterfallModel {
  steps: WaterfallStep[];
  finalTotal?: number;
}

export function buildWaterfallModel(
  doc: LogicDocument,
  evalResult?: EvaluationResult,
): WaterfallModel {
  const states = doc.logic.states;
  const order: string[] = [];
  const visited = new Set<string>();
  const q = getSt(states, doc.logic.initialState)
    ? [doc.logic.initialState]
    : [];
  while (q.length > 0) {
    const id = q.shift();
    if (!id || visited.has(id)) continue;
    visited.add(id);
    order.push(id);
    const st = getSt(states, id);
    if (!st) continue;
    for (const t of collectStateTargets(st, { includeDisabled: false })) {
      if (!visited.has(t) && getSt(states, t)) q.push(t);
    }
  }
  for (const id of Object.keys(states)) {
    if (!isForbiddenObjectKey(id) && !visited.has(id)) order.push(id);
  }
  const steps: WaterfallStep[] = [];
  for (const id of order) {
    const st = getSt(states, id);
    if (!st) continue;
    if (st.kind === "compute") {
      st.assignments.forEach((a, idx) => {
        const last = idx === st.assignments.length - 1;
        let kind: WaterfallStep["kind"] = "delta";
        let value: number | undefined;
        if (a.expr.kind === "const" || a.expr.kind === "fact") {
          kind = "base";
          if (a.expr.kind === "const" && typeof a.expr.value === "number")
            value = a.expr.value;
        } else if (a.expr.kind === "clamp") {
          kind = "clamp";
        } else if (a.expr.kind === "sum") {
          kind = last ? "total" : "delta";
          const cs = a.expr.inputs.filter(
            (x): x is Extract<DerivedExpr, { kind: "const" }> =>
              x.kind === "const" && typeof x.value === "number",
          );
          if (cs.length === 1 && a.expr.inputs.length > 1 && cs[0])
            value = cs[0].value as number;
        }
        steps.push({
          id: a.id,
          label: humanizeIdentifier(a.key),
          kind,
          value,
          expressionText: describeDerivedExpr(a.expr).text,
          activeValue: readNum(evalResult?.derivedValues, a.key),
        });
      });
    } else if (
      st.kind === "decisionTable" &&
      st.hitPolicy === "COLLECT" &&
      st.collectMode === "sum"
    ) {
      const dtStep = evalResult?.trace.steps.find((s) => s.stateId === id);
      const matched = new Set(dtStep?.matchedRowIds ?? []);
      let sumTotal = 0;
      for (const row of st.rows) {
        if (row.enabled === false) continue;
        let val = Object.values(row.output ?? {}).find(
          (v): v is number => typeof v === "number" && Number.isFinite(v),
        );
        let expressionText: string | undefined;
        if (val === undefined && row.outputExpressions) {
          const expr = Object.values(row.outputExpressions)[0];
          if (expr) {
            expressionText = describeDerivedExpr(expr).text;
            if (expr.kind === "const" && typeof expr.value === "number")
              val = expr.value;
          }
        }
        const activeValue = dtStep
          ? matched.has(row.id)
            ? (val ?? 0)
            : 0
          : undefined;
        if (activeValue !== undefined) sumTotal += activeValue;
        steps.push({
          id: row.id,
          label: row.label?.trim() || humanizeIdentifier(row.id),
          kind: "delta",
          value: val,
          expressionText,
          activeValue,
        });
      }
      steps.push({
        id: `${id}__total`,
        label: `${formatStateLabel(id, doc)} Total`,
        kind: "total",
        activeValue: dtStep ? sumTotal : undefined,
      });
    }
  }
  const lastActive = [...steps]
    .reverse()
    .find((s) => s.activeValue !== undefined);
  return { steps, finalTotal: lastActive?.activeValue };
}

export interface GatekeeperFunnelGate {
  stateId: string;
  label: string;
  passTarget: string;
  failTargets: string[];
  status?: "passed" | "stopped" | "skipped";
  bulkPassCount?: number;
  bulkTotalCount?: number;
}

export interface GatekeeperFunnelModel {
  gates: GatekeeperFunnelGate[];
  activeStopGateId?: string;
  totalBulkRuns: number;
}

export function buildGatekeeperFunnelModel(
  doc: LogicDocument,
  evalResult?: EvaluationResult,
  bulkResults?: readonly EvaluationResult[],
): GatekeeperFunnelModel {
  const states = doc.logic.states;
  const gates: GatekeeperFunnelGate[] = [];
  const seen = new Set<string>();
  let cursor = doc.logic.initialState;
  while (cursor && !seen.has(cursor)) {
    const node = getSt(states, cursor);
    if (!node || node.kind !== "compute") break;
    seen.add(cursor);
    cursor = node.next;
  }
  seen.clear();
  let activeStopGateId: string | undefined;

  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const st = getSt(states, cursor);
    if (!st || st.kind !== "branch") break;
    const failSet = new Set<string>();
    const nonTerms: string[] = [];
    for (const r of st.rules) {
      if (r.enabled === false) continue;
      if (getSt(states, r.target)?.kind === "terminal") failSet.add(r.target);
      else nonTerms.push(r.target);
    }
    const defTerm = getSt(states, st.defaultTarget)?.kind === "terminal";
    const passTarget =
      !defTerm || !nonTerms[0] ? st.defaultTarget : nonTerms[0];
    if (defTerm && passTarget !== st.defaultTarget)
      failSet.add(st.defaultTarget);
    failSet.delete(passTarget);

    let status: GatekeeperFunnelGate["status"];
    if (evalResult) {
      const s = evalResult.trace.steps.find((x) => x.stateId === cursor);
      if (!s) status = "skipped";
      else if (s.nextState === passTarget || !failSet.has(s.nextState ?? ""))
        status = "passed";
      else {
        status = "stopped";
        activeStopGateId ??= cursor;
      }
    }
    let bulkPassCount: number | undefined;
    let bulkTotalCount: number | undefined;
    if (bulkResults && bulkResults.length > 0) {
      bulkTotalCount = 0;
      bulkPassCount = 0;
      for (const res of bulkResults) {
        const s = res.trace.steps.find((x) => x.stateId === cursor);
        if (!s) continue;
        bulkTotalCount++;
        if (s.nextState === passTarget || !failSet.has(s.nextState ?? ""))
          bulkPassCount++;
      }
    }
    gates.push({
      stateId: cursor,
      label: formatStateLabel(cursor, doc),
      passTarget,
      failTargets: [...failSet],
      status,
      bulkPassCount,
      bulkTotalCount,
    });
    cursor = passTarget;
  }
  return { gates, activeStopGateId, totalBulkRuns: bulkResults?.length ?? 0 };
}
