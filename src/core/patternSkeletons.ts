import { createLogicDocument } from "./manifest";
import type { DetectedFlowPatternKind } from "./patterns";
import type {
  BranchRule,
  ConditionNode,
  DecisionTableRow,
  DerivedExpr,
  LogicDocument,
  LogicStateNode,
  OutcomeDef,
  OutcomeTransition,
} from "./types";

export interface PatternSkeletonSpec {
  stateKind: LogicStateNode["kind"];
  title: string;
  rationale: string;
  build: () => LogicDocument;
}

const tm = (exitPort = "resolved", label = "Done"): LogicStateNode => ({
  kind: "terminal",
  label,
  exitPort,
});
const rule = (
  id: string,
  when: ConditionNode,
  target: string,
  extra?: Partial<BranchRule>,
): BranchRule => ({ id, when, target, ...extra });
const br = (
  label: string,
  rules: BranchRule[],
  defaultTarget: string,
  defaultOutput?: Record<string, unknown>,
): LogicStateNode => ({
  kind: "branch",
  label,
  rules,
  defaultTarget,
  ...(defaultOutput ? { defaultOutput } : {}),
});
const cmp = (
  label: string,
  assignments: { id: string; key: string; expr: DerivedExpr }[],
  next: string,
): LogicStateNode => ({ kind: "compute", label, assignments, next });
const dt = (
  label: string,
  inputs: string[],
  rows: DecisionTableRow[],
  defaultTarget: string,
  defaultOutput?: Record<string, unknown>,
): LogicStateNode => ({
  kind: "decisionTable",
  label,
  hitPolicy: "FIRST",
  inputs,
  rows,
  defaultTarget,
  defaultOutput,
});
const oc = (
  outcomes: OutcomeDef[],
  transitions: OutcomeTransition[],
): LogicStateNode => ({
  kind: "outcomeChain",
  label: "Resolve Outcome",
  outcomeKey: "outcome",
  outcomes,
  initialRules: [],
  defaultOutcomeId: outcomes[0]?.id ?? "base",
  evaluationMode: "chained",
  transitions,
  next: "done",
});
const sk = (
  id: string,
  name: string,
  initialState: string,
  states: Record<string, LogicStateNode>,
) =>
  createLogicDocument({
    id,
    name,
    factCatalogVersion: "1.0.0",
    logic: { initialState, states },
  });
const done = tm();

export const PATTERN_SKELETONS: Record<
  DetectedFlowPatternKind,
  PatternSkeletonSpec
> = {
  lifecycleMatrix: {
    stateKind: "step",
    title: "Lifecycle Matrix",
    rationale: "Flow pauses for external events across guarded step states.",
    build: () =>
      sk("lifecycle-skeleton", "Lifecycle Flow", "pending", {
        pending: {
          kind: "step",
          label: "Pending",
          transitions: [
            {
              id: "tr_submit",
              event: "submit",
              when: { op: "truthy", fact: "req.isReady" },
              target: "done",
            },
          ],
        },
        done: tm("done", "Completed"),
      }),
  },
  scorecard: {
    stateKind: "compute",
    title: "Scorecard",
    rationale: "Weighted factor scoring feeds threshold band classification.",
    build: () => {
      const expr: DerivedExpr = {
        kind: "weightedSum",
        terms: [
          { fact: "req.primaryMetric", weight: 2, defaultValue: 0 },
          { fact: "req.secondaryMetric", weight: 1, defaultValue: 0 },
        ],
      };
      const r1 = rule(
        "band_high",
        { op: "gte", fact: "derived.totalScore", value: 70 },
        "done",
        { output: { band: "high" } },
      );
      return sk("scorecard-skeleton", "Scorecard Flow", "score", {
        score: cmp(
          "Compute Score",
          [{ id: "a_score", key: "derived.totalScore", expr }],
          "bands",
        ),
        bands: br("Score Bands", [r1], "done", { band: "standard" }),
        done,
      });
    },
  },
  calculationWaterfall: {
    stateKind: "compute",
    title: "Calculation Waterfall",
    rationale: "Sequential arithmetic adjustments and bounds yield a total.",
    build: () => {
      const e1: DerivedExpr = {
        kind: "sum",
        inputs: [
          { kind: "fact", fact: "req.baseAmount" },
          { kind: "const", value: 10 },
        ],
      };
      const e2: DerivedExpr = {
        kind: "clamp",
        expr: { kind: "fact", fact: "derived.subtotal" },
        min: 0,
        max: 1000,
      };
      return sk("waterfall-skeleton", "Waterfall Flow", "calc", {
        calc: cmp(
          "Calculate Total",
          [
            { id: "s_sub", key: "derived.subtotal", expr: e1 },
            { id: "s_clamp", key: "derived.finalAmount", expr: e2 },
          ],
          "done",
        ),
        done,
      });
    },
  },
  outcomeChain: {
    stateKind: "outcomeChain",
    title: "Outcome Chain",
    rationale: "Initial outcome can promote or override via guarded hops.",
    build: () =>
      sk("outcome-chain-skeleton", "Outcome Chain", "resolve", {
        resolve: oc(
          [
            { id: "base", label: "Base", rank: 1, tone: "neutral" },
            { id: "elevated", label: "Elevated", rank: 2, tone: "success" },
          ],
          [
            {
              id: "tr_promote",
              from: "base",
              to: "elevated",
              when: { op: "truthy", fact: "req.promoteFlag" },
            },
          ],
        ),
        done,
      }),
  },
  pivotGrid2D: {
    stateKind: "decisionTable",
    title: "2D Pivot Matrix",
    rationale: "Rules map combinations of 2-4 input dimensions to outputs.",
    build: () => {
      const row: DecisionTableRow = {
        id: "row_1",
        label: "Primary Cell",
        cells: {
          "req.dimensionA": { op: "eq", fact: "req.dimensionA", value: "A1" },
          "req.dimensionB": { op: "eq", fact: "req.dimensionB", value: "B1" },
        },
        target: "done",
        output: { result: "matched" },
      };
      return sk("pivot-grid-skeleton", "Pivot Matrix", "matrix", {
        matrix: dt(
          "Decision Matrix",
          ["req.dimensionA", "req.dimensionB"],
          [row],
          "done",
          { result: "fallback" },
        ),
        done,
      });
    },
  },
  gatekeeperFunnel: {
    stateKind: "branch",
    title: "Gatekeeper Funnel",
    rationale: "Sequential gates short-circuit failures before passing.",
    build: () =>
      sk("gatekeeper-skeleton", "Gatekeeper Funnel", "gate_1", {
        gate_1: br(
          "Gate 1",
          [rule("f1", { op: "falsy", fact: "req.checkOne" }, "rejected")],
          "gate_2",
        ),
        gate_2: br(
          "Gate 2",
          [rule("f2", { op: "falsy", fact: "req.checkTwo" }, "rejected")],
          "accepted",
        ),
        accepted: tm("pass", "Accepted"),
        rejected: tm("fail", "Rejected"),
      }),
  },
  decisionTree: {
    stateKind: "branch",
    title: "Decision Tree",
    rationale: "Multi-level acyclic branches subdivide cases into outcomes.",
    build: () =>
      sk("decision-tree-skeleton", "Decision Tree", "root", {
        root: br(
          "Root",
          [rule("r1", { op: "truthy", fact: "req.flagA" }, "left")],
          "right",
        ),
        left: br(
          "Left",
          [rule("r2", { op: "truthy", fact: "req.flagB" }, "done_a")],
          "done_b",
        ),
        right: br(
          "Right",
          [rule("r3", { op: "truthy", fact: "req.flagC" }, "done_a")],
          "done_b",
        ),
        done_a: tm("outcome_a", "Outcome A"),
        done_b: tm("outcome_b", "Outcome B"),
      }),
  },
  fallbackCascade: {
    stateKind: "branch",
    title: "Fallback Cascade",
    rationale: "First-match priority rules cascade down to a default outcome.",
    build: () =>
      sk("cascade-skeleton", "Fallback Cascade", "rules", {
        rules: br(
          "Priority Rules",
          [
            rule("r1", { op: "truthy", fact: "req.primaryFlag" }, "done", {
              output: { path: "primary" },
              meta: { group: "primary" },
            }),
            rule("r2", { op: "truthy", fact: "req.secondaryFlag" }, "done", {
              output: { path: "secondary" },
              meta: { group: "fallback" },
            }),
          ],
          "done",
          { path: "default" },
        ),
        done,
      }),
  },
};
