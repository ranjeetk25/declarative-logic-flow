import { expect, test } from "bun:test";
import {
  buildOutcomeChainCoverageSummary,
  buildRuleCoverageMatrix,
  runBulkSuite,
  synthesizeRuleCoverageScenarios,
} from "../src/contract";
import {
  type LogicDocument,
  createLogicDocument,
  defineFactCatalog,
  evaluateFlow,
} from "../src/core";
import {
  buildAgentPromptMarkdown,
  buildLlmsTxt,
  createLogicMcpOperations,
  normalizeOpenAiStrictToDocument,
} from "../src/mcp";
import { generateQaAutomationPack } from "../src/qa";
import { runBulkSuiteAsync } from "../src/react/bulkSuiteWorker";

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
      label: "VIP Flag",
      valueType: "boolean",
      namespace: "req",
      nullable: false,
    },
    "req.expedite": {
      label: "Expedite",
      valueType: "boolean",
      namespace: "req",
      nullable: false,
    },
    "req.region": {
      label: "Region",
      valueType: "enum",
      namespace: "req",
      nullable: false,
      allowedValues: [
        { value: "NORTH", label: "North" },
        { value: "SOUTH", label: "South" },
      ],
    },
  },
});

const sixOutcomeDoc: LogicDocument = createLogicDocument({
  id: "six-priority-chain",
  name: "Six Priority Chain",
  factCatalogVersion: catalog.version,
  timezone: "UTC",
  interface: {
    inputs: ["req.score", "req.boost", "req.vip", "req.expedite", "req.region"],
    exitPorts: { DONE: { description: "Completed" } },
  },
  logic: {
    initialState: "route",
    variables: {
      db: [],
      req: ["req.score", "req.boost", "req.vip", "req.expedite", "req.region"],
    },
    states: {
      route: {
        kind: "outcomeChain",
        outcomeKey: "priority",
        initialOutcomeKey: "initialPriority",
        outcomes: [
          { id: "P1", label: "Priority 1", rank: 1, output: { slaHours: 48 } },
          { id: "P2", label: "Priority 2", rank: 2, output: { slaHours: 24 } },
          { id: "P3", label: "Priority 3", rank: 3, output: { slaHours: 12 } },
          { id: "P4", label: "Priority 4", rank: 4, output: { slaHours: 6 } },
          { id: "P5", label: "Priority 5", rank: 5, output: { slaHours: 2 } },
          { id: "P6", label: "Priority 6", rank: 6, output: { slaHours: 1 } },
        ],
        initialRules: [
          {
            id: "init_p1",
            label: "Low score",
            when: { op: "lt", fact: "req.score", value: 40 },
            outcomeId: "P1",
          },
          {
            id: "init_p2",
            label: "Mid score",
            when: { op: "between", fact: "req.score", min: 40, max: 70 },
            outcomeId: "P2",
          },
        ],
        defaultOutcomeId: "P3",
        evaluationMode: "chained",
        transitions: [
          {
            id: "tr_p1_p2",
            label: "Boost P1 to P2",
            from: "P1",
            to: "P2",
            when: { op: "truthy", fact: "req.boost" },
          },
          {
            id: "tr_p2_p4",
            label: "VIP P2 to P4",
            from: "P2",
            to: "P4",
            when: { op: "truthy", fact: "req.vip" },
          },
          {
            id: "tr_p4_p5",
            label: "Expedite P4 to P5",
            from: "P4",
            to: "P5",
            when: { op: "truthy", fact: "req.expedite" },
          },
          {
            id: "tr_p3_p6",
            label: "North VIP P3 to P6",
            from: "P3",
            to: "P6",
            when: {
              op: "all",
              conditions: [
                { op: "eq", fact: "req.region", value: "NORTH" },
                { op: "truthy", fact: "req.vip" },
              ],
            },
          },
        ],
        next: "done",
      },
      done: { kind: "terminal", exitPort: "DONE" },
    },
  },
});

test("synthesizeRuleCoverageScenarios, buildRuleCoverageMatrix, and bulkSuite cover 6-outcome chain transitions", async () => {
  const synthesized = synthesizeRuleCoverageScenarios(sixOutcomeDoc, catalog);
  const targetedIds = new Set(synthesized.map((s) => s.targetRuleId));
  expect(targetedIds.has("init_p1")).toBe(true);
  expect(targetedIds.has("init_p2")).toBe(true);
  expect(targetedIds.has("tr_p1_p2")).toBe(true);
  expect(targetedIds.has("tr_p2_p4")).toBe(true);
  expect(targetedIds.has("tr_p4_p5")).toBe(true);
  expect(targetedIds.has("tr_p3_p6")).toBe(true);

  const matrix = buildRuleCoverageMatrix(
    sixOutcomeDoc,
    synthesized.map((s) => s.vector),
    catalog,
  );
  expect(matrix.totalRules).toBe(6);
  expect(matrix.coveredRules).toBe(6);
  expect(matrix.neverHitRules).toHaveLength(0);

  const bulk = runBulkSuite(sixOutcomeDoc, catalog, { strategy: "pairwise" });
  expect(bulk.coverage.outcomeChainCoverage).toHaveLength(1);
  expect(bulk.coverage.outcomeChainCoverage?.[0]?.totalTransitions).toBe(4);

  const asyncBulk = await runBulkSuiteAsync(
    sixOutcomeDoc,
    catalog,
    { strategy: "pairwise" },
    { includeSynthesizedRuleScenarios: true },
  );
  expect(asyncBulk.coverage.outcomeChainCoverage?.[0]?.coveredTransitions).toBe(
    4,
  );
  const summary = buildOutcomeChainCoverageSummary(
    sixOutcomeDoc,
    asyncBulk.cases.map((c) => c.result),
  );
  expect(summary[0]?.deadTransitions).toHaveLength(0);
});

test("QA automation pack exports OpenAPI, CSV, Playwright, and regression diff for outcomeChain", () => {
  const updatedDoc: LogicDocument = {
    ...sixOutcomeDoc,
    version: 2,
    logic: {
      ...sixOutcomeDoc.logic,
      states: {
        ...sixOutcomeDoc.logic.states,
        route: {
          ...(sixOutcomeDoc.logic.states.route as Extract<
            typeof sixOutcomeDoc.logic.states.route,
            { kind: "outcomeChain" }
          >),
          evaluationMode: "staged",
          stages: [{ id: "s1", label: "Stage 1" }],
        },
      },
    },
  };
  const pack = generateQaAutomationPack(sixOutcomeDoc, {
    catalog,
    previousDocument: updatedDoc,
    generatorOptions: { strategy: "pairwise" },
  });
  const outcomeProps = (
    pack.openApiSpec as {
      components: {
        schemas: {
          EvaluationResult: {
            properties: { outcome: { properties: Record<string, unknown> } };
          };
        };
      };
    }
  ).components.schemas.EvaluationResult.properties.outcome.properties;
  expect(outcomeProps.priority).toEqual({ type: "string" });
  expect(outcomeProps.initialPriority).toEqual({ type: "string" });
  expect(pack.vectorsCsv).toContain("priority");
  expect(pack.playwrightSpecTs).toContain("six-priority-chain");
  expect(pack.regressionDiffMarkdown).toContain("evaluationMode");
});

test("MCP strict normalization round-trips outcomeChain and guide/llms include pattern rubric", async () => {
  const normalized = normalizeOpenAiStrictToDocument(
    {
      id: "strict-oc",
      name: "Strict Outcome Chain",
      description: "Strict test",
      timezone: "UTC",
      initialState: "route",
      states: [
        {
          id: "route",
          kind: "outcomeChain",
          label: "Route",
          hitPolicy: null,
          collectMode: null,
          inputs: null,
          rows: null,
          rules: null,
          defaultTarget: null,
          exitPort: null,
          output: null,
          flowRef: null,
          outputRoutes: null,
          inputMap: null,
          outcomeKey: "priority",
          defaultOutcomeId: "P1",
          evaluationMode: "chained",
          next: "done",
          stages: null,
          outcomes: [
            { id: "P1", label: "P1", rank: 1, tone: "neutral", output: null },
            { id: "P2", label: "P2", rank: 2, tone: "success", output: null },
          ],
          initialRules: [
            {
              id: "init_1",
              label: "Init",
              combinator: "all",
              conditions: [
                {
                  op: "gte",
                  fact: "req.score",
                  value: 50,
                  values: null,
                  min: null,
                  max: null,
                  unit: null,
                  mode: null,
                  date: null,
                  timezone: null,
                },
              ],
              outcomeId: "P1",
              output: null,
            },
          ],
          transitions: [
            {
              id: "tr_1",
              label: "Promote",
              from: ["P1"],
              to: "P2",
              stage: null,
              priority: 10,
              combinator: "all",
              conditions: [
                {
                  op: "truthy",
                  fact: "req.boost",
                  value: null,
                  values: null,
                  min: null,
                  max: null,
                  unit: null,
                  mode: null,
                  date: null,
                  timezone: null,
                },
              ],
              output: null,
            },
          ],
        },
        {
          id: "done",
          kind: "terminal",
          label: "Done",
          hitPolicy: null,
          collectMode: null,
          inputs: null,
          rows: null,
          rules: null,
          defaultTarget: null,
          exitPort: "DONE",
          output: null,
          flowRef: null,
          outputRoutes: null,
          inputMap: null,
          outcomeKey: null,
          defaultOutcomeId: null,
          evaluationMode: null,
          next: null,
          stages: null,
          outcomes: null,
          initialRules: null,
          transitions: null,
        },
      ],
    },
    { catalog },
  );

  const evalRes = evaluateFlow(
    normalized,
    {
      snapshot: { db: {}, req: { score: 60, boost: true } },
      clock: { nowIso: "2026-12-07T12:00:00.000Z", timezone: "UTC" },
    },
    catalog,
  );
  expect(evalRes.status).toBe("completed");
  expect(evalRes.outcome.priority).toBe("P2");

  const ops = createLogicMcpOperations(
    { catalog },
    {
      listFlows: async () => [],
      getFlow: async () => null,
      saveFlow: async () => {
        throw new Error("readonly");
      },
    },
  );
  const validated = await ops.validateAndAnalyzeFlow({ document: normalized });
  expect(validated.valid).toBe(true);
  const dryRun = await ops.dryRunFlow({
    document: normalized,
    req: { score: 60, boost: true },
    clock: { nowIso: "2026-12-07T12:00:00.000Z", timezone: "UTC" },
  });
  expect(dryRun.outcome.priority).toBe("P2");

  const llms = buildLlmsTxt({ catalog });
  const prompt = buildAgentPromptMarkdown({ catalog });
  expect(llms).toContain("recommendFlowPattern");
  expect(prompt).toContain("outcomeChain");
  expect(prompt).toContain("preferredView");
  expect(prompt).toContain("stateViews");
});
