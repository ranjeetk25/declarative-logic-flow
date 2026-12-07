import { expect, test } from "bun:test";
import {
  type OutcomeChainStateNode,
  analyzeLogicDocument,
  computeSemanticFlowDiff,
  createLogicDocument,
  defineFactCatalog,
  evaluateFlow,
  explainLogicDocument,
  extractCompositeFactManifest,
  flowToMermaid,
  inferFlowInputs,
  summarizeFlowContract,
} from "../src/core";

const catalog = defineFactCatalog({
  version: "1.0.0",
  sources: {},
  facts: {
    "req.score": {
      label: "Score",
      valueType: "number",
      namespace: "req",
      nullable: false,
    },
    "req.boost": {
      label: "Boost Eligible",
      valueType: "boolean",
      namespace: "req",
      nullable: false,
    },
    "req.override": {
      label: "Override Flag",
      valueType: "boolean",
      namespace: "req",
      nullable: false,
    },
  },
});

const baseOutcomes = [
  { id: "P1", label: "Priority 1", rank: 1 },
  { id: "P2", label: "Priority 2", rank: 2 },
  { id: "P3", label: "Priority 3", rank: 3 },
  { id: "P4", label: "Priority 4", rank: 4 },
];

function wrapChain(chain: OutcomeChainStateNode) {
  return createLogicDocument({
    id: "chain-analyzer-test",
    name: "Chain Analyzer Test",
    factCatalogVersion: catalog.version,
    timezone: "UTC",
    interface: {
      inputs: ["req.score", "req.boost", "req.override"],
      exitPorts: { DONE: { description: "Done" } },
    },
    logic: {
      initialState: "route",
      variables: {
        db: [],
        req: ["req.score", "req.boost", "req.override"],
      },
      states: {
        route: chain,
        done: { kind: "terminal", exitPort: "DONE" },
      },
    },
  });
}

test("outcomeChainAnalyzer catches unknown outcomes, duplicate outcomes/stages, staged config, unreachable subgraphs, cycles, and shadowing", () => {
  const broken = wrapChain({
    kind: "outcomeChain",
    outcomeKey: "priority",
    outcomes: [
      ...baseOutcomes,
      { id: "P5", label: "Unreachable Self Loop", rank: 5 },
      { id: "P2", label: "Dup P2", rank: 6 },
    ],
    initialRules: [
      {
        id: "init_any",
        when: { op: "any" },
        outcomeId: "P1",
      },
      {
        id: "init_shadowed",
        when: { op: "gte", fact: "req.score", value: 50 },
        outcomeId: "P2",
      },
      {
        id: "init_unknown",
        when: { op: "truthy", fact: "req.override" },
        outcomeId: "MISSING_OUT",
      },
    ],
    defaultOutcomeId: "MISSING_DEF",
    evaluationMode: "staged",
    stages: [
      { id: "s1", label: "Stage 1" },
      { id: "s1", label: "Dup Stage" },
    ],
    transitions: [
      {
        id: "tr_self",
        stage: "s1",
        from: "P1",
        to: "P1",
        when: { op: "truthy", fact: "req.boost" },
      },
      {
        id: "tr_bad_stage",
        stage: "unknown_stage",
        from: "P3",
        to: "P3",
        when: { op: "any" },
      },
      {
        id: "tr_shadow_top",
        stage: "s1",
        from: "P1",
        to: "P2",
        priority: 20,
        when: { op: "any" },
      },
      {
        id: "tr_shadow_low",
        stage: "s1",
        from: "P1",
        to: "P3",
        priority: 10,
        when: { op: "truthy", fact: "req.boost" },
      },
      {
        id: "tr_unreachable_loop",
        stage: "s1",
        from: "P5",
        to: "P5",
        when: { op: "any" },
      },
      {
        id: "tr_multi_not_shadowed",
        stage: "s1",
        from: ["P1", "P2"],
        to: "P4",
        priority: 5,
        when: { op: "truthy", fact: "req.override" },
      },
    ],
    next: "done",
  });

  const diags = analyzeLogicDocument(broken, catalog);
  const codes = new Set(diags.map((d) => d.code));
  expect(codes.has("OUTCOME_CHAIN_DUPLICATE_OUTCOME")).toBe(true);
  expect(codes.has("OUTCOME_CHAIN_UNKNOWN_OUTCOME")).toBe(true);
  expect(codes.has("OUTCOME_CHAIN_STAGED_CONFIG")).toBe(true);
  expect(codes.has("OUTCOME_CHAIN_SELF_TRANSITION")).toBe(true);
  expect(codes.has("OUTCOME_CHAIN_UNREACHABLE_OUTCOME")).toBe(true);
  expect(codes.has("OUTCOME_CHAIN_ALWAYS_PROMOTED")).toBe(true);
  expect(codes.has("OUTCOME_CHAIN_SHADOWED_INITIAL_RULE")).toBe(true);

  const shadowedTrIds = diags
    .filter((d) => d.code === "OUTCOME_CHAIN_SHADOWED_TRANSITION")
    .map((d) => d.ruleId);
  expect(shadowedTrIds).toContain("tr_shadow_low");
  expect(shadowedTrIds).not.toContain("tr_multi_not_shadowed");

  // Unbounded allowRevisit cycle -> error; maxHops: 0 -> warn
  const unboundedCycle = wrapChain({
    kind: "outcomeChain",
    outcomeKey: "priority",
    outcomes: baseOutcomes.slice(0, 2),
    initialRules: [],
    defaultOutcomeId: "P1",
    evaluationMode: "chained",
    visitPolicy: "allowRevisit",
    transitions: [
      {
        id: "c1",
        from: "P1",
        to: "P2",
        when: { op: "truthy", fact: "req.boost" },
      },
      {
        id: "c2",
        from: "P2",
        to: "P1",
        when: { op: "truthy", fact: "req.boost" },
      },
    ],
    next: "done",
  });
  expect(
    analyzeLogicDocument(unboundedCycle, catalog).find(
      (d) => d.code === "OUTCOME_CHAIN_CYCLE",
    )?.severity,
  ).toBe("error");

  const zeroHopCycle = wrapChain({
    ...(unboundedCycle.logic.states.route as OutcomeChainStateNode),
    maxHops: 0,
  });
  expect(
    analyzeLogicDocument(zeroHopCycle, catalog).find(
      (d) => d.code === "OUTCOME_CHAIN_CYCLE",
    )?.severity,
  ).toBe("warn");
});

test("explain, semantic diff, mermaid subgraph, and manifest cover outcomeChain and collectMode", () => {
  const docA = wrapChain({
    kind: "outcomeChain",
    outcomeKey: "priority",
    initialOutcomeKey: "initialPriority",
    outcomes: baseOutcomes.slice(0, 3),
    initialRules: [
      {
        id: "r1",
        label: "High Score",
        when: { op: "gte", fact: "req.score", value: 80 },
        outcomeId: "P2",
      },
      {
        id: "r2",
        label: "Mid Score",
        when: { op: "gte", fact: "req.score", value: 50 },
        outcomeId: "P1",
      },
    ],
    defaultOutcomeId: "P1",
    evaluationMode: "chained",
    transitions: [
      {
        id: "t1",
        label: "Boost Upgrade",
        from: ["P1", "P1"],
        to: "P3",
        when: { op: "truthy", fact: "req.boost" },
      },
    ],
    next: "done",
  });

  const explained = explainLogicDocument(docA, catalog);
  expect(explained.nodes[0]?.rules.length).toBeGreaterThanOrEqual(3);

  const contract = summarizeFlowContract(docA, catalog);
  expect(contract.primaryOutputs.some((o) => o.key === "priority")).toBe(true);

  const mermaid = flowToMermaid(docA);
  expect(mermaid).toContain("subgraph");
  expect(mermaid).toContain("[outcomeChain]");
  // Duplicate from entries must not produce duplicate edges
  expect(mermaid.match(/-->\|"Boost Upgrade"\|/g)?.length).toBe(1);

  const inferred = inferFlowInputs(docA);
  expect(inferred.req).toEqual(["req.boost", "req.score"]);

  const evalRes = evaluateFlow(
    docA,
    {
      snapshot: { db: {}, req: { score: 40, boost: true, override: false } },
      clock: { nowIso: "2026-12-07T12:00:00.000Z", timezone: "UTC" },
    },
    catalog,
  );
  const compManifest = extractCompositeFactManifest(
    docA,
    catalog,
    undefined,
    evalRes.trace,
  );
  expect(compManifest.activePathFactIds).toContain("req.boost");
  expect(compManifest.activePathFactIds).toContain("req.score");

  // Semantic diff: outcome, initialRules reorder, transition, initialSource, maxHops, collectMode
  const docB = wrapChain({
    ...(docA.logic.states.route as OutcomeChainStateNode),
    initialSource: "existingOutcome",
    maxHops: 4,
    outcomes: [
      ...baseOutcomes.slice(0, 3),
      { id: "P4", label: "Priority 4", rank: 4, target: "done" },
    ],
    initialRules: [
      {
        id: "r2",
        label: "Mid Score",
        when: { op: "gte", fact: "req.score", value: 50 },
        outcomeId: "P1",
      },
      {
        id: "r1",
        label: "High Score",
        when: { op: "gte", fact: "req.score", value: 80 },
        outcomeId: "P2",
      },
    ],
    transitions: [
      {
        id: "t1",
        label: "Boost Upgrade",
        from: ["P1", "P1"],
        to: "P3",
        when: { op: "truthy", fact: "req.override" },
      },
    ],
  });
  const diff = computeSemanticFlowDiff(docA, docB, catalog);
  const diffKinds = new Set(diff.map((d) => d.kind));
  expect(diffKinds.has("outcome_added")).toBe(true);
  expect(diffKinds.has("transition_when_changed")).toBe(true);
  expect(diffKinds.has("state_changed")).toBe(true);
  expect(
    diff.some(
      (d) =>
        d.summary.toLowerCase().includes("reordered") ||
        d.kind === "initial_rule_changed",
    ),
  ).toBe(true);

  const dtBase = createLogicDocument({
    id: "dt",
    name: "DT",
    factCatalogVersion: catalog.version,
    logic: {
      initialState: "t",
      states: {
        t: {
          kind: "decisionTable",
          hitPolicy: "COLLECT",
          collectMode: "overwrite",
          inputs: ["req.boost"],
          rows: [],
          defaultTarget: "done",
        },
        done: { kind: "terminal", exitPort: "DONE" },
      },
    },
  });
  const dtSum = createLogicDocument({
    ...dtBase,
    logic: {
      ...dtBase.logic,
      states: {
        ...dtBase.logic.states,
        t: {
          ...(dtBase.logic.states.t as Extract<
            typeof dtBase.logic.states.t,
            { kind: "decisionTable" }
          >),
          collectMode: "sum",
        },
      },
    },
  });
  const dtDiff = computeSemanticFlowDiff(dtBase, dtSum, catalog);
  expect(
    dtDiff.some(
      (d) => d.summary.includes("collectMode") || d.summary.includes("collect"),
    ),
  ).toBe(true);
});
