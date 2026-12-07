import { expect, test } from "bun:test";
import {
  type LogicDocument,
  type OutcomeChainStateNode,
  type OutcomeDef,
  computeLogicHash,
  convertBranchToOutcomeChain,
  createLogicDocument,
  defineFactCatalog,
  evaluateFlow,
  expandRankShiftTransitions,
} from "../src/core";
import { getOpenAiStrictJsonSchema, parseLogicDocument } from "../src/schema";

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
    "req.vip": {
      label: "VIP Tier",
      valueType: "boolean",
      namespace: "req",
      nullable: false,
    },
    "req.capApplied": {
      label: "Cap Applied",
      valueType: "boolean",
      namespace: "req",
      nullable: false,
    },
    "req.overrideHigh": {
      label: "High Override",
      valueType: "boolean",
      namespace: "req",
      nullable: false,
    },
    "req.couponA": {
      label: "Coupon A",
      valueType: "boolean",
      namespace: "req",
      nullable: false,
    },
    "req.couponB": {
      label: "Coupon B",
      valueType: "boolean",
      namespace: "req",
      nullable: false,
    },
  },
});

const OUTCOMES_P1_P4: OutcomeDef[] = [
  {
    id: "P1",
    label: "Priority 1",
    rank: 1,
    tone: "neutral",
    output: { tierLabel: "Base P1", baseFee: 100 },
    effects: [{ type: "audit", payload: { settled: "P1" } }],
  },
  {
    id: "P2",
    label: "Priority 2",
    rank: 2,
    tone: "info",
    output: { tierLabel: "Upgraded P2", baseFee: 80 },
    effects: [{ type: "audit", payload: { settled: "P2" } }],
  },
  {
    id: "P3",
    label: "Priority 3",
    rank: 3,
    tone: "success",
    output: { tierLabel: "Express P3", baseFee: 50 },
    outputExpressions: {
      computedBonus: {
        kind: "sum",
        inputs: [
          { kind: "fact", fact: "req.score" },
          { kind: "const", value: 10 },
        ],
      },
    },
    effects: [{ type: "audit", payload: { settled: "P3" } }],
  },
  {
    id: "P4",
    label: "Priority 4",
    rank: 4,
    tone: "warning",
    output: { tierLabel: "Executive P4", baseFee: 0 },
    target: "exec_done",
  },
];

function makeChainDoc(
  chainState: OutcomeChainStateNode,
  extraStates: LogicDocument["logic"]["states"] = {},
): LogicDocument {
  return createLogicDocument({
    id: "priority-routing",
    name: "Priority Routing",
    factCatalogVersion: catalog.version,
    timezone: "UTC",
    interface: {
      inputs: ["req.score", "req.boost", "req.vip"],
      exitPorts: {
        DONE: { description: "Completed" },
        EXEC: { description: "Executive" },
      },
    },
    logic: {
      initialState: "route",
      variables: { db: [], req: ["req.score", "req.boost", "req.vip"] },
      states: {
        route: chainState,
        done: { kind: "terminal", exitPort: "DONE" },
        exec_done: { kind: "terminal", exitPort: "EXEC" },
        ...extraStates,
      },
    },
  });
}

const clock = { nowIso: "2026-12-07T12:00:00.000Z", timezone: "UTC" };

test("outcomeChain chained mode executes P1 -> P2 -> P3 multi-hop promotions with output/effect precedence", () => {
  const doc = makeChainDoc({
    kind: "outcomeChain",
    outcomeKey: "priority",
    initialOutcomeKey: "initialPriority",
    outcomes: OUTCOMES_P1_P4,
    initialRules: [
      {
        id: "init_p1",
        label: "Low score starts at P1",
        when: { op: "lt", fact: "req.score", value: 60 },
        outcomeId: "P1",
        output: { initSourceNote: "rule-p1", tierLabel: "From Rule P1" },
        effects: [{ type: "notify", payload: { step: "initial" } }],
      },
    ],
    defaultOutcomeId: "P2",
    evaluationMode: "chained",
    transitions: [
      {
        id: "tr_p1_p2",
        label: "Boost P1 to P2",
        from: "P1",
        to: "P2",
        priority: 10,
        when: { op: "truthy", fact: "req.boost" },
        output: { hop1Note: "boosted" },
        effects: [{ type: "notify", payload: { step: "hop1" } }],
      },
      {
        id: "tr_p2_p3",
        label: "VIP P2 to P3",
        from: "P2",
        to: "P3",
        priority: 10,
        when: { op: "truthy", fact: "req.vip" },
        output: { tierLabel: "VIP Override P3" },
        effects: [{ type: "notify", payload: { step: "hop2" } }],
      },
      {
        id: "tr_p2_p4_blocked",
        label: "Only if initial was P2",
        from: "P2",
        to: "P4",
        priority: 20,
        onlyIfInitialIn: ["P2"],
        when: { op: "truthy", fact: "req.vip" },
      },
    ],
    next: "done",
  });

  const res = evaluateFlow(
    doc,
    { snapshot: { db: {}, req: { score: 40, boost: true, vip: true } }, clock },
    catalog,
  );
  expect(res.status).toBe("completed");
  expect(res.finalState).toBe("done");
  expect(res.outcome).toEqual({
    tierLabel: "VIP Override P3",
    baseFee: 50,
    computedBonus: 50,
    initSourceNote: "rule-p1",
    hop1Note: "boosted",
    priority: "P3",
    initialPriority: "P1",
  });
  expect(res.effects.map((e) => e.payload)).toEqual([
    { step: "initial" },
    { step: "hop1" },
    { step: "hop2" },
    { settled: "P3" },
  ]);

  const step = res.trace.steps[0];
  expect(step?.kind).toBe("outcomeChain");
  expect(step?.outcomeChainTrace?.initialOutcomeId).toBe("P1");
  expect(step?.outcomeChainTrace?.matchedInitialRuleId).toBe("init_p1");
  expect(step?.outcomeChainTrace?.finalOutcomeId).toBe("P3");
  expect(step?.outcomeChainTrace?.stoppedReason).toBe("settled");
  expect(
    step?.outcomeChainTrace?.hops.map((h) => [h.from, h.to, h.direction]),
  ).toEqual([
    ["P1", "P2", "promote"],
    ["P2", "P3", "promote"],
  ]);
  expect(
    step?.outcomeChainTrace?.evaluatedTransitions.some(
      (t) =>
        t.transitionId === "tr_p2_p4_blocked" &&
        t.skippedReason === "initial_outcome_mismatch",
    ),
  ).toBe(true);
});

test("outcomeChain chained noRevisit prevents cycles and records counterfactual block", () => {
  const doc = makeChainDoc({
    kind: "outcomeChain",
    outcomeKey: "priority",
    outcomes: OUTCOMES_P1_P4,
    initialRules: [],
    defaultOutcomeId: "P1",
    evaluationMode: "chained",
    transitions: [
      {
        id: "tr_1_2",
        from: "P1",
        to: "P2",
        when: { op: "any" },
      },
      {
        id: "tr_2_1",
        from: "P2",
        to: "P1",
        when: { op: "any" },
      },
    ],
    next: "done",
  });

  const res = evaluateFlow(
    doc,
    { snapshot: { db: {}, req: {} }, clock },
    catalog,
  );
  expect(res.status).toBe("completed");
  expect(res.outcome.priority).toBe("P2");
  const chainTrace = res.trace.steps[0]?.outcomeChainTrace;
  expect(chainTrace?.stoppedReason).toBe("no_revisit_guard");
  expect(chainTrace?.hops).toHaveLength(1);
  expect(
    chainTrace?.evaluatedTransitions.some(
      (t) =>
        t.transitionId === "tr_2_1" &&
        t.matched === true &&
        t.skippedReason === "outcome_already_visited",
    ),
  ).toBe(true);
});

test("outcomeChain staged mode executes ordered stages and allows intentional revisit", () => {
  const doc = makeChainDoc({
    kind: "outcomeChain",
    outcomeKey: "priority",
    outcomes: OUTCOMES_P1_P4,
    initialRules: [
      {
        id: "init_p1",
        when: { op: "any" },
        outcomeId: "P1",
      },
    ],
    defaultOutcomeId: "P1",
    evaluationMode: "staged",
    stages: [
      { id: "boost", label: "Boost Stage" },
      { id: "cap", label: "Cap Stage" },
      { id: "override", label: "Override Stage" },
    ],
    transitions: [
      {
        id: "st1_p1_p3",
        stage: "boost",
        from: "P1",
        to: "P3",
        when: { op: "truthy", fact: "req.boost" },
      },
      {
        id: "st2_p3_p1",
        stage: "cap",
        from: "P3",
        to: "P1",
        when: { op: "truthy", fact: "req.capApplied" },
      },
      {
        id: "st3_any_p4",
        stage: "override",
        from: "*",
        to: "P4",
        when: { op: "truthy", fact: "req.overrideHigh" },
      },
    ],
    next: "done",
  });

  const res = evaluateFlow(
    doc,
    {
      snapshot: {
        db: {},
        req: { boost: true, capApplied: true, overrideHigh: false },
      },
      clock,
    },
    catalog,
  );
  expect(res.status).toBe("completed");
  expect(res.outcome.priority).toBe("P1");
  expect(res.trace.steps[0]?.outcomeChainTrace?.visitPolicy).toBe(
    "allowRevisit",
  );
  expect(
    res.trace.steps[0]?.outcomeChainTrace?.hops.map((h) => [
      h.stage,
      h.from,
      h.to,
      h.direction,
    ]),
  ).toEqual([
    ["boost", "P1", "P3", "promote"],
    ["cap", "P3", "P1", "demote"],
  ]);

  const overrideRes = evaluateFlow(
    doc,
    {
      snapshot: {
        db: {},
        req: { boost: true, capApplied: true, overrideHigh: true },
      },
      clock,
    },
    catalog,
  );
  expect(overrideRes.outcome.priority).toBe("P4");
  expect(overrideRes.finalState).toBe("exec_done");
  expect(overrideRes.exitPort).toBe("EXEC");
});

test("outcomeChain maxHops stops bounded chains cleanly and existingOutcome resumes prior outcome", () => {
  const doc = makeChainDoc(
    {
      kind: "outcomeChain",
      outcomeKey: "priority",
      initialSource: "existingOutcome",
      outcomes: OUTCOMES_P1_P4,
      initialRules: [],
      defaultOutcomeId: "P1",
      evaluationMode: "chained",
      visitPolicy: "allowRevisit",
      maxHops: 2,
      transitions: [
        { id: "p2_p3", from: "P2", to: "P3", when: { op: "any" } },
        { id: "p3_p2", from: "P3", to: "P2", when: { op: "any" } },
      ],
      outputRoutes: { P2: "exec_done" },
      next: "done",
    },
    {
      seed: {
        kind: "branch",
        rules: [],
        defaultTarget: "route",
        defaultOutput: { priority: "P2" },
      },
    },
  );
  const seededDoc: LogicDocument = {
    ...doc,
    logic: { ...doc.logic, initialState: "seed" },
  };
  const res = evaluateFlow(
    seededDoc,
    { snapshot: { db: {}, req: {} }, clock },
    catalog,
  );
  expect(res.status).toBe("completed");
  expect(res.outcome.priority).toBe("P2");
  expect(res.finalState).toBe("exec_done");
  const chainStep = res.trace.steps[1]?.outcomeChainTrace;
  expect(chainStep?.initialOutcomeId).toBe("P2");
  expect(chainStep?.hops).toHaveLength(2);
  expect(chainStep?.stoppedReason).toBe("max_hops");
});

test("DecisionTable collectMode supports sum and appendArray while preserving overwrite default", () => {
  const buildTableDoc = (collectMode?: "overwrite" | "sum" | "appendArray") =>
    createLogicDocument({
      id: "modifiers",
      name: "Modifiers",
      factCatalogVersion: catalog.version,
      timezone: "UTC",
      interface: {
        inputs: ["req.couponA", "req.couponB"],
        exitPorts: { DONE: {} },
      },
      logic: {
        initialState: "table",
        variables: { db: [], req: ["req.couponA", "req.couponB"] },
        states: {
          table: {
            kind: "decisionTable",
            hitPolicy: "COLLECT",
            collectMode,
            inputs: ["req.couponA", "req.couponB"],
            rows: [
              {
                id: "r1",
                cells: { "req.couponA": { op: "truthy", fact: "req.couponA" } },
                output: {
                  discount: 10,
                  tags: "PROMO_A",
                  flatList: ["A1", "A2"],
                },
              },
              {
                id: "r2",
                cells: { "req.couponB": { op: "truthy", fact: "req.couponB" } },
                output: {
                  discount: 15,
                  tags: "PROMO_B",
                  flatList: ["B1"],
                },
              },
            ],
            defaultTarget: "done",
          },
          done: { kind: "terminal", exitPort: "DONE" },
        },
      },
    });

  const input = {
    snapshot: { db: {}, req: { couponA: true, couponB: true } },
    clock,
  };

  const overwriteRes = evaluateFlow(buildTableDoc(), input, catalog);
  expect(overwriteRes.outcome.discount).toBe(15);
  expect(overwriteRes.outcome.tags).toBe("PROMO_B");

  const sumRes = evaluateFlow(buildTableDoc("sum"), input, catalog);
  expect(sumRes.status).toBe("error");
  expect(sumRes.error).toContain('collectMode "sum"');

  const sumNumericDoc = createLogicDocument({
    id: "sum-only",
    name: "Sum Only",
    factCatalogVersion: catalog.version,
    timezone: "UTC",
    interface: {
      inputs: ["req.couponA", "req.couponB"],
      exitPorts: { DONE: {} },
    },
    logic: {
      initialState: "table",
      variables: { db: [], req: ["req.couponA", "req.couponB"] },
      states: {
        table: {
          kind: "decisionTable",
          hitPolicy: "COLLECT",
          collectMode: "sum",
          inputs: ["req.couponA", "req.couponB"],
          rows: [
            {
              id: "r1",
              cells: { "req.couponA": { op: "truthy", fact: "req.couponA" } },
              output: { discount: 10 },
            },
            {
              id: "r2",
              cells: { "req.couponB": { op: "truthy", fact: "req.couponB" } },
              output: { discount: 15 },
            },
          ],
          defaultTarget: "done",
        },
        done: { kind: "terminal", exitPort: "DONE" },
      },
    },
  });
  expect(evaluateFlow(sumNumericDoc, input, catalog).outcome.discount).toBe(25);

  const appendRes = evaluateFlow(buildTableDoc("appendArray"), input, catalog);
  expect(appendRes.status).toBe("completed");
  expect(appendRes.outcome.tags).toEqual(["PROMO_A", "PROMO_B"]);
  expect(appendRes.outcome.flatList).toEqual(["A1", "A2", "B1"]);
});

test("convertBranchToOutcomeChain, expandRankShiftTransitions, hash invariance, and schemas", () => {
  const branchDoc = createLogicDocument({
    id: "branch-to-chain",
    name: "Branch To Chain",
    factCatalogVersion: catalog.version,
    timezone: "UTC",
    interface: { inputs: ["req.score"], exitPorts: { DONE: {} } },
    logic: {
      initialState: "choose",
      variables: { db: [], req: ["req.score"] },
      states: {
        choose: {
          kind: "branch",
          rules: [
            {
              id: "high",
              label: "High",
              when: { op: "gte", fact: "req.score", value: 80 },
              target: "done_p3",
            },
          ],
          defaultTarget: "done_p1",
        },
        done_p3: { kind: "terminal", exitPort: "DONE", output: { tier: "P3" } },
        done_p1: { kind: "terminal", exitPort: "DONE", output: { tier: "P1" } },
      },
    },
  });

  const converted = convertBranchToOutcomeChain(branchDoc, "choose", {
    outcomeKey: "tier",
  });
  expect(converted.logic.states.choose?.kind).toBe("outcomeChain");
  const highRes = evaluateFlow(
    converted,
    { snapshot: { db: {}, req: { score: 90 } }, clock },
    catalog,
  );
  expect(highRes.outcome.tier).toBe("P3");

  const shifted = expandRankShiftTransitions({
    outcomes: OUTCOMES_P1_P4,
    selectedOutcomeIds: ["P1", "P3", "P4"],
    shift: 1,
    when: { op: "truthy", fact: "req.boost" },
  });
  expect(shifted.map((t) => [t.from, t.to, t.direction])).toEqual([
    ["P1", "P2", "promote"],
    ["P3", "P4", "promote"],
  ]);

  const chainDoc = makeChainDoc({
    kind: "outcomeChain",
    outcomeKey: "priority",
    outcomes: OUTCOMES_P1_P4,
    initialRules: [
      {
        id: "r1",
        when: { op: "gte", fact: "req.score", value: 50 },
        outcomeId: "P2",
      },
    ],
    defaultOutcomeId: "P1",
    evaluationMode: "staged",
    stages: [{ id: "s1", label: "Stage 1" }],
    transitions: shifted,
    next: "done",
  });

  const withMeta: LogicDocument = {
    ...chainDoc,
    ui: {
      ...chainDoc.ui,
      preferredView: "outcomeChainFlow",
      stateViews: { route: "outcomeChainMatrix" },
    },
    logic: {
      ...chainDoc.logic,
      states: {
        ...chainDoc.logic.states,
        route: {
          ...(chainDoc.logic.states.route as OutcomeChainStateNode),
          meta: { group: "core" },
          outcomes: OUTCOMES_P1_P4.map((o) => ({
            ...o,
            meta: { sourceRef: o.id },
          })),
          stages: [{ id: "s1", label: "Stage 1", meta: { color: "blue" } }],
          transitions: shifted.map((t) => ({ ...t, meta: { note: "auto" } })),
        },
      },
    },
  };
  expect(computeLogicHash(withMeta.logic)).toBe(
    computeLogicHash(chainDoc.logic),
  );

  const parsed = parseLogicDocument(withMeta);
  expect(parsed.ui.preferredView).toBe("outcomeChainFlow");
  expect(parsed.ui.stateViews?.route).toBe("outcomeChainMatrix");

  const strict = getOpenAiStrictJsonSchema() as {
    properties: {
      states: {
        items: {
          properties: {
            kind: { enum: string[] };
            outcomeKey: unknown;
            transitions: unknown;
          };
        };
      };
    };
  };
  expect(strict.properties.states.items.properties.kind.enum).toContain(
    "outcomeChain",
  );
  expect(strict.properties.states.items.properties.outcomeKey).toBeDefined();
  expect(strict.properties.states.items.properties.transitions).toBeDefined();
});
