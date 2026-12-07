import { isForbiddenObjectKey } from "./canonical";
import { collectStateTargets } from "./graphTopology";
import { extractFactManifest } from "./manifest";
import { PATTERN_SKELETONS } from "./patternSkeletons";
import { resolveSubflowDocument } from "./subflow";
import type { DerivedExpr, LogicDocument, LogicStateNode } from "./types";

export type DetectedFlowPatternKind =
  | "outcomeChain"
  | "scorecard"
  | "pivotGrid2D"
  | "calculationWaterfall"
  | "gatekeeperFunnel"
  | "decisionTree"
  | "lifecycleMatrix"
  | "fallbackCascade";

export type PatternViewId =
  | "standard"
  | "outcomeChainFlow"
  | "outcomeChainMatrix"
  | "outcomeChainSankey"
  | "pivotGrid2D"
  | "lifecycleMatrix"
  | "scorecard"
  | "waterfall"
  | "gatekeeperFunnel"
  | "decisionTree"
  | "ladder";

export interface DetectedFlowPattern {
  kind: DetectedFlowPatternKind;
  confidence: "exact" | "heuristic";
  stateIds: readonly string[];
  defaultViewId: PatternViewId;
  summary: string;
  diagnostics?: readonly string[];
}

export interface EffectiveViewResolution {
  viewId: string;
  source: "session" | "doc_state" | "doc_flow" | "auto" | "fallback";
  fallbackNotice?: string;
}

export interface PatternDiagnosticAnswers {
  waitsForExternalEvent: boolean;
  outputNature?: "score_bands" | "waterfall_amount" | "discrete_decision";
  canOutcomePromoteOrOverride?: boolean;
  ruleShape?:
    | "fail_fast_gates"
    | "two_d_matrix"
    | "nested_tree"
    | "priority_cascade";
}

export interface PatternRecommendation {
  patternKind: DetectedFlowPatternKind;
  viewId: PatternViewId;
  recommendedStateKind: LogicStateNode["kind"];
  title: string;
  rationale: string;
  skeletonDoc: LogicDocument;
}

const META: Record<
  DetectedFlowPatternKind,
  readonly [number, PatternViewId, string]
> = {
  outcomeChain: [0, "outcomeChainFlow", "Outcome chain transitions."],
  lifecycleMatrix: [1, "lifecycleMatrix", "Event-driven lifecycle steps."],
  scorecard: [2, "scorecard", "Weighted/mapped scoring with threshold bands."],
  pivotGrid2D: [3, "pivotGrid2D", "Multi-dimensional decision matrix."],
  calculationWaterfall: [
    4,
    "waterfall",
    "Sequential arithmetic or collect-sum waterfall.",
  ],
  gatekeeperFunnel: [
    5,
    "gatekeeperFunnel",
    "Fail-fast sequential gatekeeper branches.",
  ],
  decisionTree: [6, "decisionTree", "Acyclic multi-level decision tree."],
  fallbackCascade: [7, "ladder", "Ordered priority fallback cascade."],
};

const WF_OPS = new Set(["sum", "clamp", "weightedSum", "dateAdd"]);
const SC_OPS = new Set(["weightedSum", "mapValue", "clamp"]);
const normK = (k: string) => (k.startsWith("derived.") ? k : `derived.${k}`);
const getSt = (states: Readonly<Record<string, LogicStateNode>>, id: string) =>
  !isForbiddenObjectKey(id) && Object.hasOwn(states, id)
    ? states[id]
    : undefined;

function exprFacts(expr: DerivedExpr, out = new Set<string>()): Set<string> {
  if ("fact" in expr && expr.fact) out.add(expr.fact);
  if (expr.kind === "dateAdd") exprFacts(expr.days, out);
  else if (expr.kind === "clamp") exprFacts(expr.expr, out);
  else if (expr.kind === "sum" || expr.kind === "coalesce")
    for (const item of expr.inputs) exprFacts(item, out);
  else if (expr.kind === "weightedSum")
    for (const t of expr.terms) out.add(t.fact);
  return out;
}

function findAcyclicTree(
  initial: string,
  states: Readonly<Record<string, LogicStateNode>>,
  branchIds: readonly string[],
): string[] {
  const adj = new Map<string, string[]>(branchIds.map((id) => [id, []]));
  const inDeg = new Map<string, number>(branchIds.map((id) => [id, 0]));
  for (const id of branchIds) {
    const st = states[id];
    if (!st) continue;
    const targets = collectStateTargets(st, { includeDisabled: false });
    for (const t of new Set(targets)) {
      if (getSt(states, t)?.kind === "branch") {
        adj.get(id)?.push(t);
        inDeg.set(t, (inDeg.get(t) ?? 0) + 1);
      }
    }
  }
  const roots = new Set([
    ...(getSt(states, initial)?.kind === "branch" ? [initial] : []),
    ...branchIds.filter((id) => (inDeg.get(id) ?? 0) === 0),
    ...branchIds,
  ]);
  let best: string[] = [];
  for (const root of roots) {
    const color = new Map<string, 1 | 2>();
    const reach: string[] = [];
    let cyclic = false;
    const dfs = (id: string) => {
      color.set(id, 1);
      reach.push(id);
      for (const nxt of adj.get(id) ?? []) {
        if (color.get(nxt) === 1) cyclic = true;
        else if (!color.has(nxt)) dfs(nxt);
        if (cyclic) return;
      }
      color.set(id, 2);
    };
    dfs(root);
    if (!cyclic && reach.length >= 3 && reach.length > best.length)
      best = reach;
  }
  return best;
}

function findGatekeepers(
  states: Readonly<Record<string, LogicStateNode>>,
  branchIds: readonly string[],
): string[] {
  const passMap = new Map<string, string>();
  const multiReject = new Set<string>();
  for (const id of branchIds) {
    const st = states[id];
    if (!st || st.kind !== "branch") continue;
    const terms = new Set<string>();
    const nonTerms: string[] = [];
    for (const r of st.rules) {
      if (r.enabled === false) continue;
      if (getSt(states, r.target)?.kind === "terminal") terms.add(r.target);
      else nonTerms.push(r.target);
    }
    const defTerm = getSt(states, st.defaultTarget)?.kind === "terminal";
    if (terms.size >= 2 && !terms.has(st.defaultTarget)) multiReject.add(id);
    if (terms.size >= 1 && (!defTerm || !terms.has(st.defaultTarget))) {
      passMap.set(id, st.defaultTarget);
    } else if (defTerm && nonTerms[0]) {
      passMap.set(id, nonTerms[0]);
    }
  }
  const reachedAsPass = new Set(passMap.values());
  const chained = new Set<string>();
  for (const [id, pass] of passMap) {
    if (
      passMap.has(pass) ||
      (getSt(states, pass)?.kind === "terminal" && reachedAsPass.has(id))
    ) {
      chained.add(id);
      chained.add(pass);
    }
  }
  return branchIds.filter((id) => chained.has(id) || multiReject.has(id));
}

function findScorecard(
  states: Readonly<Record<string, LogicStateNode>>,
  computeIds: readonly string[],
): { exact: string[]; heuristic: string[] } {
  const exact = new Set<string>();
  const heuristic: string[] = [];
  for (const cid of computeIds) {
    const st = states[cid];
    if (!st || st.kind !== "compute") continue;
    const hasScoreOp = st.assignments.some(
      (a) => a.expr.kind === "weightedSum" || a.expr.kind === "mapValue",
    );
    if (!hasScoreOp) continue;
    const keys = new Set<string>();
    let hasWeighted = false;
    for (const a of st.assignments) {
      if (a.expr.kind === "weightedSum") hasWeighted = true;
      if (SC_OPS.has(a.expr.kind)) keys.add(normK(a.key));
    }
    let cursor = st.next;
    const seen = new Set([cid]);
    let fed = false;
    while (!seen.has(cursor)) {
      seen.add(cursor);
      const nxt = getSt(states, cursor);
      if (!nxt) break;
      if (nxt.kind === "compute") {
        for (const a of nxt.assignments) {
          if ([...exprFacts(a.expr)].some((d) => keys.has(normK(d))))
            keys.add(normK(a.key));
        }
        cursor = nxt.next;
        continue;
      }
      if (nxt.kind === "branch" || nxt.kind === "decisionTable") {
        const m = extractFactManifest({
          initialState: cursor,
          variables: { db: [], req: [] },
          states: { [cursor]: nxt },
        });
        const used = [...m.dbFactIds, ...m.reqFactIds, ...m.derivedFactIds];
        if (used.some((f) => keys.has(normK(f)))) {
          exact.add(cid);
          exact.add(cursor);
          fed = true;
        }
      }
      break;
    }
    if (!fed && hasWeighted) heuristic.push(cid);
  }
  return { exact: [...exact], heuristic };
}

/** Deterministically detect and rank structural flow patterns in `doc`. */
export function detectFlowPatterns(
  doc: LogicDocument,
  subflows?: Readonly<Record<string, LogicDocument>>,
): DetectedFlowPattern[] {
  const states = doc.logic.states;
  const ids = Object.keys(states).filter((id) => !isForbiddenObjectKey(id));
  const ofK = (k: LogicStateNode["kind"]) =>
    ids.filter((id) => states[id]?.kind === k);
  const subs = ofK("subflow").filter((id) => {
    const s = states[id];
    return s?.kind === "subflow" && resolveSubflowDocument(s.flowRef, subflows);
  }).length;
  const out: DetectedFlowPattern[] = [];
  const add = (
    kind: DetectedFlowPatternKind,
    confidence: "exact" | "heuristic",
    stateIds: string[],
    diagnostics?: readonly string[],
  ) =>
    out.push({
      kind,
      confidence,
      stateIds,
      defaultViewId: META[kind][1],
      summary: META[kind][2],
      ...(diagnostics ? { diagnostics } : {}),
    });

  const ocIds = ofK("outcomeChain");
  if (ocIds.length > 0)
    add(
      "outcomeChain",
      "exact",
      ocIds,
      subs > 0 ? [`Resolved ${subs} child subflow(s).`] : undefined,
    );
  const stepIds = ofK("step");
  if (stepIds.length > 0) add("lifecycleMatrix", "exact", stepIds);

  const computeIds = ofK("compute");
  const branchIds = ofK("branch");
  const dtIds = ofK("decisionTable");
  const sc = findScorecard(states, computeIds);
  if (sc.exact.length > 0) add("scorecard", "exact", sc.exact);
  else if (sc.heuristic.length > 0)
    add("scorecard", "heuristic", sc.heuristic, [
      "Add downstream branch reading derived score.",
    ]);

  const dt24: string[] = [];
  const dtWide: string[] = [];
  const wfIds = new Set<string>();
  for (const id of dtIds) {
    const s = states[id];
    if (s?.kind !== "decisionTable") continue;
    if (s.inputs.length >= 2 && s.inputs.length <= 4) dt24.push(id);
    else if (s.inputs.length > 4) dtWide.push(id);
    if (s.hitPolicy === "COLLECT" && s.collectMode === "sum") wfIds.add(id);
  }
  if (dt24.length > 0) add("pivotGrid2D", "exact", dt24);
  else if (dtWide.length > 0)
    add("pivotGrid2D", "heuristic", dtWide, ["Slice extra axes as filters."]);

  for (const id of computeIds) {
    const s = states[id];
    if (s?.kind !== "compute") continue;
    if (getSt(states, s.next)?.kind === "compute") {
      wfIds.add(id);
      wfIds.add(s.next);
    }
    const wfCount = s.assignments.filter((a) => WF_OPS.has(a.expr.kind)).length;
    const baseCount = s.assignments.filter(
      (a) => a.expr.kind === "const" || a.expr.kind === "fact",
    ).length;
    if (wfCount >= 1 && wfCount + baseCount >= 2) wfIds.add(id);
  }
  if (wfIds.size > 0) add("calculationWaterfall", "exact", [...wfIds]);

  const gates = findGatekeepers(states, branchIds);
  if (gates.length > 0) add("gatekeeperFunnel", "exact", gates);
  const treeIds = findAcyclicTree(doc.logic.initialState, states, branchIds);
  if (treeIds.length >= 3) add("decisionTree", "exact", treeIds);

  const cascadeIds = branchIds.filter((id) => {
    const s = states[id];
    return (
      s?.kind === "branch" &&
      (s.rules.length >= 2 ||
        s.rules.some((r) => typeof r.meta?.group === "string" && r.meta.group))
    );
  });
  if (cascadeIds.length > 0) add("fallbackCascade", "exact", cascadeIds);

  return out.sort((a, b) =>
    a.confidence !== b.confidence
      ? a.confidence === "exact"
        ? -1
        : 1
      : META[a.kind][0] - META[b.kind][0],
  );
}

function deriveEligibleViews(
  doc: LogicDocument,
  detected: readonly DetectedFlowPattern[],
): Set<string> {
  const views = new Set<string>(["standard"]);
  for (const p of detected) {
    views.add(p.defaultViewId);
    if (p.kind === "outcomeChain") {
      views.add("outcomeChainMatrix");
      views.add("outcomeChainSankey");
    }
  }
  if (Object.values(doc.logic.states).some((s) => s.kind === "branch")) {
    views.add("ladder");
  }
  return views;
}

/** Resolve active view across session override, state view, doc view, and auto. */
export function resolveEffectiveView(params: {
  doc: LogicDocument;
  stateId?: string;
  sessionOverride?: string | null;
  detectedPatterns: readonly DetectedFlowPattern[];
  eligibleViewIds?: ReadonlySet<string>;
}): EffectiveViewResolution {
  const auto = params.detectedPatterns[0]?.defaultViewId ?? "standard";
  const eligible =
    params.eligibleViewIds ??
    deriveEligibleViews(params.doc, params.detectedPatterns);
  const pick = (
    raw: string | undefined,
    source: "session" | "doc_state" | "doc_flow",
  ): EffectiveViewResolution | null => {
    const v = raw?.trim();
    if (!v) return null;
    if (v === "standard" || eligible.has(v)) return { viewId: v, source };
    return {
      viewId: auto,
      source: "fallback",
      fallbackNotice: `View "${v}" (${source}) is not eligible; fell back to "${auto}".`,
    };
  };
  const { stateId, doc } = params;
  const sv =
    stateId &&
    !isForbiddenObjectKey(stateId) &&
    doc.ui.stateViews &&
    Object.hasOwn(doc.ui.stateViews, stateId)
      ? doc.ui.stateViews[stateId]
      : undefined;
  return (
    pick(params.sessionOverride ?? undefined, "session") ??
    pick(sv, "doc_state") ??
    pick(doc.ui.preferredView, "doc_flow") ?? {
      viewId: auto,
      source: "auto",
    }
  );
}

/** 4-question domain-agnostic rubric returning a pattern & `LogicDocument` skeleton. */
export function recommendFlowPattern(
  answers: PatternDiagnosticAnswers,
): PatternRecommendation {
  let kind: DetectedFlowPatternKind = "fallbackCascade";
  if (answers.waitsForExternalEvent) kind = "lifecycleMatrix";
  else if (answers.outputNature === "score_bands") kind = "scorecard";
  else if (answers.outputNature === "waterfall_amount")
    kind = "calculationWaterfall";
  else if (answers.canOutcomePromoteOrOverride) kind = "outcomeChain";
  else if (answers.ruleShape === "two_d_matrix") kind = "pivotGrid2D";
  else if (answers.ruleShape === "fail_fast_gates") kind = "gatekeeperFunnel";
  else if (answers.ruleShape === "nested_tree") kind = "decisionTree";
  const spec = PATTERN_SKELETONS[kind];
  return {
    patternKind: kind,
    viewId: META[kind][1],
    recommendedStateKind: spec.stateKind,
    title: spec.title,
    rationale: spec.rationale,
    skeletonDoc: spec.build(),
  };
}
