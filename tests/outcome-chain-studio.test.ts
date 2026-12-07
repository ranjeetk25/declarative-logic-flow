import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type LogicDocument,
  type OutcomeChainStateNode,
  canonicalizeJson,
  createLogicDocument,
  defineFactCatalog,
  evaluateFlow,
} from "../src/core";
import {
  LogicLiveViewer,
  LogicStudio,
  OutcomeChainEditor,
  OutcomeChainJourneyBanner,
  OutcomeChainMatrix,
  OutcomeChainSankey,
  OutcomeChainVisualizer,
  PatternCreationPicker,
  PatternViewBar,
  setDocumentDefaultView,
  writeSessionViewOverride,
} from "../src/react";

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
  },
});

const chainState: OutcomeChainStateNode = {
  kind: "outcomeChain",
  label: "Priority Routing",
  outcomeKey: "priority",
  initialOutcomeKey: "initialPriority",
  outcomes: [
    { id: "P1", label: "Priority 1", rank: 1, tone: "neutral" },
    { id: "P2", label: "Priority 2", rank: 2, tone: "info" },
    { id: "P3", label: "Priority 3", rank: 3, tone: "success" },
  ],
  initialRules: [
    {
      id: "init_p1",
      label: "Low score starts P1",
      when: { op: "lt", fact: "req.score", value: 60 },
      outcomeId: "P1",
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
    },
    {
      id: "tr_p2_p3",
      label: "VIP P2 to P3",
      from: "P2",
      to: "P3",
      priority: 10,
      when: { op: "truthy", fact: "req.vip" },
    },
  ],
  next: "done",
};

const doc: LogicDocument = createLogicDocument({
  id: "studio-chain-test",
  name: "Studio Chain Test",
  factCatalogVersion: catalog.version,
  timezone: "UTC",
  interface: {
    inputs: ["req.score", "req.boost", "req.vip"],
    exitPorts: { DONE: { description: "Completed" } },
  },
  logic: {
    initialState: "route",
    variables: { db: [], req: ["req.score", "req.boost", "req.vip"] },
    states: {
      route: chainState,
      done: { kind: "terminal", exitPort: "DONE" },
    },
  },
});

const evalRes = evaluateFlow(
  doc,
  {
    snapshot: { db: {}, req: { score: 40, boost: true, vip: true } },
    clock: { nowIso: "2026-12-07T12:00:00.000Z", timezone: "UTC" },
  },
  catalog,
);
const ocTrace = evalRes.trace.steps[0]?.outcomeChainTrace;

test("OutcomeChainVisualizer, Matrix, Sankey, JourneyBanner, Editor, and Picker render cleanly in SSR", () => {
  expect(ocTrace).toBeDefined();
  if (!ocTrace) return;

  const mapHtml = renderToStaticMarkup(
    createElement(OutcomeChainVisualizer, {
      state: chainState,
      catalog,
      trace: ocTrace,
      readOnly: false,
    }),
  );
  expect(mapHtml).toContain("Priority 1");
  expect(mapHtml).toContain("Priority 3");
  expect(mapHtml).toContain("<svg");

  const matrixHtml = renderToStaticMarkup(
    createElement(OutcomeChainMatrix, {
      state: chainState,
      catalog,
      trace: ocTrace,
      readOnly: false,
      onCreateTransition: () => {},
    }),
  );
  expect(matrixHtml).toContain("Base / Stays");
  expect(matrixHtml).toContain("Fired");

  const sankeyHtml = renderToStaticMarkup(
    createElement(OutcomeChainSankey, {
      state: chainState,
      results: [evalRes],
    }),
  );
  expect(sankeyHtml).toContain("<svg");
  expect(sankeyHtml).toContain("Priority 1");

  const bannerHtml = renderToStaticMarkup(
    createElement(OutcomeChainJourneyBanner, {
      state: chainState,
      trace: ocTrace,
      catalog,
    }),
  );
  expect(bannerHtml).toContain("Base:");
  expect(bannerHtml).toContain("Final:");

  const editorHtml = renderToStaticMarkup(
    createElement(OutcomeChainEditor, {
      stateId: "route",
      state: chainState,
      catalog,
      trace: ocTrace,
      bulkResults: [evalRes],
      readOnly: false,
    }),
  );
  expect(editorHtml).toContain("Flow Map");
  expect(editorHtml).toContain("Matrix");
  expect(editorHtml).toContain("Corpus Flow");

  const pickerHtml = renderToStaticMarkup(
    createElement(PatternCreationPicker, {
      onSelectPattern: () => {},
    }),
  );
  expect(pickerHtml).toContain("Outcome Promotion Chain");
  expect(pickerHtml).toContain("Help me choose");
});

test("View Pill persistence isolates doc.ui until explicit Set as default view, and Studio + LiveViewer render parity", () => {
  const beforeUi = canonicalizeJson(doc.ui);
  // Session override never mutates doc.ui
  writeSessionViewOverride(doc.id, "outcomeChainMatrix", "route");
  expect(canonicalizeJson(doc.ui)).toBe(beforeUi);

  // Explicit author persistence updates ui.stateViews without mutating logicHash
  const persisted = setDocumentDefaultView(doc, "outcomeChainMatrix", "route");
  expect(persisted.ui.stateViews?.route).toBe("outcomeChainMatrix");
  expect(persisted.contract.logicHash).toBe(doc.contract.logicHash);

  const viewBarHtml = renderToStaticMarkup(
    createElement(PatternViewBar, {
      doc,
      stateId: "route",
      sessionOverride: "outcomeChainMatrix",
      onSelectSessionView: () => {},
      onSetDefaultView: () => {},
      readOnly: false,
    }),
  );
  expect(viewBarHtml).toContain("Set as default view");

  const studioHtml = renderToStaticMarkup(
    createElement(LogicStudio, {
      value: doc,
      catalog,
      readOnly: true,
    }),
  );
  expect(studioHtml).toContain("Priority Routing");

  const liveRecord = {
    flowId: doc.id,
    name: doc.name,
    activeVersion: 1,
    latestPublishedVersion: 1,
    runtimeMode: "active" as const,
    logicHash: doc.contract.logicHash,
    bindingStatus: "db_active" as const,
    bindings: ["POST /api/route"],
    runtimeScopes: [],
    draftBehindActive: false,
    catalogSkew: false,
    hasActiveStubs: false,
    exitPorts: ["DONE"],
    factIds: ["req.score", "req.boost", "req.vip"],
    tags: [],
    owners: [],
    updatedAt: "2026-12-07T12:00:00.000Z",
    updatedBy: "system",
    lastActivatedAt: null,
    lastActivatedBy: null,
  };
  const viewerHtml = renderToStaticMarkup(
    createElement(LogicLiveViewer, {
      flows: [liveRecord],
      catalog,
      initialFlowId: doc.id,
      onLoadFlow: async () => ({
        live: liveRecord,
        document: doc,
        explanation: null,
        diagnostics: [],
      }),
      onDryRun: async () => evalRes,
    }),
  );
  expect(viewerHtml).toContain("Studio Chain Test");
});
