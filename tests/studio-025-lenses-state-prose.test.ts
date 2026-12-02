import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type FactCatalog,
  type LogicDocument,
  computeLogicHash,
  createLogicDocument,
  defineFactCatalog,
  evaluateFlow,
  recordFlowApproval,
} from "../src/core";
import { LogicDocumentDiff } from "../src/react/LogicDocumentDiff";
import { LogicStudio } from "../src/react/LogicStudio";
import { StudioHeader } from "../src/react/StudioHeader";
import {
  computeEvaluationInputFingerprint,
  rankStudioSearchItems,
  readStudioUrlState,
  syncLogicDocument,
  writeStudioUrlState,
} from "../src/react/studioState";
import {
  compareStudioServiceRules,
  getStudioTrustStatus,
  renderPrintableStudioReport,
} from "../src/react/studioTrust";
import {
  buildBecauseLine,
  buildResultExplanationCards,
  computeCounterfactualLine,
  extractUnifiedStepRows,
  formatExplanationExport,
} from "../src/react/tracePresentation";
import {
  CommandDialog,
  CommandInput,
  CommandList,
} from "../src/react/ui/command";
import { Dialog, DialogContent, DialogTitle } from "../src/react/ui/dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../src/react/ui/popover";
import { StudioAppearance } from "../src/studio/StudioAppearance";
import { buildWorkspaceFlowPickerOptions } from "../src/studio/client";

const slaCatalog: FactCatalog = defineFactCatalog({
  version: "sla-policy@1.0.0",
  defaultTimezone: "UTC",
  sources: {
    account_settings: {
      table: "account_settings",
      primaryKey: "id",
      entityIdKey: "accountId",
      rowStrategy: "singleByPk",
    },
  },
  facts: {
    "req.tier": {
      namespace: "req",
      label: "Service tier",
      valueType: "string",
      allowedValues: [
        { value: "standard", label: "Standard Tier" },
        { value: "pro", label: "Pro Tier" },
        { value: "enterprise", label: "Enterprise Tier" },
      ],
      example: "pro",
    },
    "req.expedited": {
      namespace: "req",
      label: "Expedited handling",
      valueType: "boolean",
      example: true,
    },
    "req.baseDate": {
      namespace: "req",
      label: "Order anchor date",
      valueType: "date",
      example: "2026-10-01",
    },
    "db.overrideDays": {
      namespace: "db",
      label: "Account buffer days",
      valueType: "number",
      nullable: true,
      sourceId: "account_settings",
      column: "override_days",
      example: 5,
    },
  },
});

function createChildSlaDoc(overrides?: Partial<LogicDocument>): LogicDocument {
  const base = createLogicDocument({
    id: "child_dispatch_sla",
    name: "Dispatch Schedule",
    description: "Computes target dispatch date from anchor date and tier.",
    version: 1,
    factCatalogVersion: slaCatalog.version,
    timezone: "UTC",
    interface: {
      inputs: ["req.tier", "req.expedited", "req.baseDate", "db.overrideDays"],
      exitPorts: {
        resolved: { outputKeys: ["dispatchDate", "serviceChannel"] },
      },
    },
    logic: {
      initialState: "select_schedule",
      variables: {
        db: ["db.overrideDays"],
        req: ["req.tier", "req.expedited", "req.baseDate"],
      },
      states: {
        select_schedule: {
          kind: "branch",
          label: "Select dispatch rule",
          meta: { source: "Policy Section 2.1" },
          rules: [
            {
              id: "rule_expedited_pro",
              label: "Expedited Pro SLA",
              enabled: true,
              meta: { source: "SLA §2.1a" },
              when: {
                op: "all",
                conditions: [
                  { op: "eq", fact: "req.tier", value: "pro" },
                  { op: "truthy", fact: "req.expedited" },
                ],
              },
              target: "done_resolved",
              output: { serviceChannel: "PRIORITY" },
              outputExpressions: {
                dispatchDate: {
                  kind: "dateAdd",
                  fact: "req.baseDate",
                  days: { kind: "fact", fact: "db.overrideDays" },
                  direction: 1,
                  endOfDay: true,
                },
              },
            },
            {
              id: "rule_enterprise_friday",
              label: "Enterprise Biweekly Dispatch",
              enabled: true,
              meta: { source: "SLA §2.1b" },
              when: { op: "eq", fact: "req.tier", value: "enterprise" },
              target: "done_resolved",
              output: { serviceChannel: "DEDICATED" },
              outputExpressions: {
                dispatchDate: {
                  kind: "nextWeekday",
                  fact: "req.baseDate",
                  weekday: 5,
                  occurrence: 2,
                },
              },
            },
            {
              id: "rule_standard_fallback",
              label: "Standard Dispatch",
              enabled: true,
              when: { op: "any" },
              target: "done_resolved",
              output: { serviceChannel: "STANDARD" },
              outputExpressions: {
                dispatchDate: {
                  kind: "dateAdd",
                  fact: "req.baseDate",
                  days: { kind: "const", value: 7 },
                  direction: 1,
                },
              },
            },
          ],
          defaultTarget: "done_resolved",
        },
        done_resolved: {
          kind: "terminal",
          label: "Schedule resolved",
          exitPort: "resolved",
        },
      },
    },
    conformanceVectors: [
      {
        id: "vec_pro_expedited",
        description: "Pro tier with expedited handling",
        snapshot: {
          db: { "db.overrideDays": 3 },
          req: {
            "req.tier": "pro",
            "req.expedited": true,
            "req.baseDate": "2026-10-01",
          },
        },
        clock: { nowIso: "2026-10-01T10:00:00.000Z", timezone: "UTC" },
        expected: {
          status: "completed",
          finalState: "done_resolved",
          exitPort: "resolved",
          outcome: {
            serviceChannel: "PRIORITY",
            dispatchDate: "2026-10-04T23:59:59.999Z",
          },
        },
      },
      {
        id: "vec_standard_default",
        description: "Standard tier fallback",
        snapshot: {
          db: {},
          req: {
            "req.tier": "standard",
            "req.expedited": false,
            "req.baseDate": "2026-10-01",
          },
        },
        clock: { nowIso: "2026-10-01T10:00:00.000Z", timezone: "UTC" },
        expected: {
          status: "completed",
          finalState: "done_resolved",
          exitPort: "resolved",
          outcome: {
            serviceChannel: "STANDARD",
            dispatchDate: "2026-10-08T00:00:00.000Z",
          },
        },
      },
    ],
  });

  return {
    ...base,
    meta: {
      owner: "Fulfillment Ops",
      approvedBy: "Policy Lead",
      approvedAt: "2026-09-20",
      source: "Ops Handbook v4",
      tags: ["sla", "dispatch"],
      changelog: [{ version: 1, author: "Ops", summary: "Initial SLA matrix" }],
      hidden: true,
    },
    interface: {
      ...base.interface,
      outputDefs: {
        serviceChannel: {
          label: "Fulfillment Channel",
          valueType: "enum",
          allowedValues: [
            { value: "PRIORITY", label: "Priority Air" },
            { value: "DEDICATED", label: "Dedicated Courier" },
            { value: "STANDARD", label: "Standard Ground" },
          ],
        },
        dispatchDate: {
          label: "Target Dispatch Date",
          valueType: "date",
        },
      },
    },
    ...overrides,
  };
}

function createParentMasterDoc(
  childDoc: LogicDocument,
  pinnedHash?: string,
): LogicDocument {
  const base = createLogicDocument({
    id: "master_fulfillment_flow",
    name: "Order Fulfillment Policy",
    description: "Master policy orchestrating dispatch SLA.",
    version: 2,
    factCatalogVersion: slaCatalog.version,
    timezone: "UTC",
    interface: {
      inputs: ["req.tier", "req.expedited", "req.baseDate", "db.overrideDays"],
      exitPorts: {
        resolved: { outputKeys: ["dispatchDate", "serviceChannel"] },
      },
    },
    logic: {
      initialState: "dispatch_step",
      variables: {
        db: ["db.overrideDays"],
        req: ["req.tier", "req.expedited", "req.baseDate"],
      },
      states: {
        dispatch_step: {
          kind: "subflow",
          label: "Dispatch Schedule Step",
          flowRef: {
            flowId: childDoc.id,
            version: "1",
            pinnedLogicHash: pinnedHash ?? computeLogicHash(childDoc.logic),
          },
          outputRoutes: { resolved: "done_master" },
          defaultTarget: "done_master",
        },
        done_master: {
          kind: "terminal",
          label: "Fulfillment Complete",
          exitPort: "resolved",
        },
      },
    },
    conformanceVectors: childDoc.contract.conformanceVectors.map((vec) => ({
      ...vec,
      expected: {
        ...vec.expected,
        finalState: "done_master",
      },
    })),
  });

  return {
    ...base,
    meta: {
      owner: "Fulfillment Governance",
      approvedBy: "Director of Operations",
      approvedAt: "2026-09-25",
      source: "Master Policy §1",
      tags: ["master", "fulfillment"],
      changelog: "v2: Added subflow orchestration",
    },
    interface: {
      ...base.interface,
      outputDefs: childDoc.interface.outputDefs,
    },
  };
}

function withMockBrowserEnv(
  initialUrl: string,
  fn: (mocks: {
    sessionStore: Map<string, string>;
    localStore: Map<string, string>;
    getCurrentUrl: () => string;
  }) => void,
): void {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const sessionStore = new Map<string, string>();
  const localStore = new Map<string, string>();
  let currentUrl = new URL(initialUrl);

  const mockWindow = {
    location: {
      get href() {
        return currentUrl.href;
      },
      get search() {
        return currentUrl.search;
      },
      get hash() {
        return currentUrl.hash;
      },
      get pathname() {
        return currentUrl.pathname;
      },
    },
    history: {
      state: null,
      replaceState(_state: unknown, _title: string, nextHref: string) {
        currentUrl = new URL(nextHref, currentUrl.origin);
      },
    },
    sessionStorage: {
      getItem: (k: string) => sessionStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        sessionStore.set(k, String(v));
      },
      removeItem: (k: string) => {
        sessionStore.delete(k);
      },
    },
    localStorage: {
      getItem: (k: string) => {
        localStore.get(k);
        throw new Error("localStorage must never be read for studioState");
      },
      setItem: () => {
        throw new Error("localStorage must never be written for studioState");
      },
    },
  };

  (globalThis as Record<string, unknown>).window = mockWindow;
  try {
    fn({
      sessionStore,
      localStore,
      getCurrentUrl: () => currentUrl.href,
    });
  } finally {
    (globalThis as Record<string, unknown>).window = prevWindow;
  }
}

describe("Studio 0.2.5: Per-Tab URL State, Fingerprints & Search Ranking", () => {
  test("readStudioUrlState and writeStudioUrlState isolate per tab via URL + sessionStorage and never touch localStorage", () => {
    withMockBrowserEnv(
      "http://localhost:3100/?flowId=order_flow&view=policy&tab=rules&now=2026-10-05&edit=1&advanced=1#pako:abc123",
      ({ sessionStore, getCurrentUrl }) => {
        const parsed = readStudioUrlState();
        expect(parsed).toEqual({
          flowId: "order_flow",
          view: "policy",
          tab: "rules",
          now: "2026-10-05",
          edit: true,
          advanced: true,
        });

        writeStudioUrlState({
          view: "explain",
          edit: false,
          scenario: "vector:0",
          step: "pick",
          rule: "extension",
          q: "Accepted extension",
        });

        const updatedUrl = new URL(getCurrentUrl());
        expect(updatedUrl.searchParams.get("flowId")).toBe("order_flow");
        expect(updatedUrl.searchParams.get("view")).toBe("explain");
        expect(updatedUrl.searchParams.get("scenario")).toBe("vector:0");
        expect(readStudioUrlState()).toMatchObject({
          step: "pick",
          rule: "extension",
          q: "Accepted extension",
        });
        expect(updatedUrl.searchParams.get("edit")).toBeNull();
        expect(updatedUrl.searchParams.get("advanced")).toBe("1");
        expect(updatedUrl.hash).toBe("#pako:abc123");

        const storedRaw = sessionStore.get(
          "logic-flow-studio.tab-session-state",
        );
        expect(storedRaw).toBeDefined();
        const stored = JSON.parse(storedRaw ?? "{}") as Record<string, unknown>;
        expect(stored.view).toBe("explain");
        expect(stored.edit).toBe(false);
      },
    );

    withMockBrowserEnv(
      "http://localhost:3100/?tab=graph#tab=rules&rule=legacy&other=kept",
      ({ getCurrentUrl }) => {
        expect(readStudioUrlState()).toMatchObject({
          tab: "graph",
          rule: "legacy",
        });
        writeStudioUrlState({ rule: undefined });
        expect(readStudioUrlState()).toEqual({ tab: "graph" });
        expect(new URL(getCurrentUrl()).hash).toBe("#other=kept");
      },
    );

    // Fallback to sessionStorage ONLY when window.location.search is empty
    withMockBrowserEnv("http://localhost:3100/", ({ sessionStore }) => {
      sessionStore.set(
        "logic-flow-studio.tab-session-state",
        JSON.stringify({
          flowId: "tab_saved_flow",
          view: "trust",
          tab: "diagnostics",
          now: "2026-11-01",
          edit: true,
          advanced: false,
        }),
      );
      expect(readStudioUrlState()).toEqual({
        flowId: "tab_saved_flow",
        view: "trust",
        tab: "diagnostics",
        now: "2026-11-01",
        edit: true,
        advanced: false,
      });
    });
  });

  test("computeEvaluationInputFingerprint is deterministic across key order and sensitive to inputs", () => {
    const fp1 = computeEvaluationInputFingerprint(
      { db: { a: 1, b: 2 }, req: { z: true, a: "x" } },
      "2026-10-01T00:00:00.000Z",
      "sha256:111",
    );
    const fp2 = computeEvaluationInputFingerprint(
      { req: { a: "x", z: true }, db: { b: 2, a: 1 } },
      "2026-10-01T00:00:00.000Z",
      "sha256:111",
    );
    const fpDiffClock = computeEvaluationInputFingerprint(
      { db: { a: 1, b: 2 }, req: { z: true, a: "x" } },
      "2026-10-02T00:00:00.000Z",
      "sha256:111",
    );
    const fpDiffHash = computeEvaluationInputFingerprint(
      { db: { a: 1, b: 2 }, req: { z: true, a: "x" } },
      "2026-10-01T00:00:00.000Z",
      "sha256:222",
    );

    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fpDiffClock);
    expect(fp1).not.toBe(fpDiffHash);
  });

  test("rankStudioSearchItems ranks whole-token and prefix title matches above substring matches (Bug #11)", () => {
    const items = [
      { id: "approval_flow", title: "Approval Flow", kind: "flow" as const },
      { id: "prod_check", title: "Production Check", kind: "rule" as const },
      { id: "pro_tier", title: "PRO Tier", kind: "rule" as const },
      {
        id: "std_rule",
        title: "Standard Route",
        subtitle: "pro",
        kind: "rule" as const,
      },
    ];

    const ranked = rankStudioSearchItems("PRO", items);
    expect(ranked.map((i) => i.id)).toEqual([
      "pro_tier",
      "prod_check",
      "std_rule",
      "approval_flow",
    ]);
  });
});

describe("Studio 0.2.5: Bug #2 Per-Rule Prose, Because Line & Counterfactuals", () => {
  test("extractUnifiedStepRows gives each rule 1..N its own isolated output & dynamic expr prose", () => {
    const doc = createChildSlaDoc();
    const clock = { nowIso: "2026-10-01T10:00:00.000Z", timezone: "UTC" };
    const snapshot = {
      db: { "db.overrideDays": 3 },
      req: {
        "req.tier": "pro",
        "req.expedited": true,
        "req.baseDate": "2026-10-01",
      },
    };
    const evalResult = evaluateFlow(doc, { snapshot, clock }, slaCatalog);
    const rows = extractUnifiedStepRows({
      doc,
      catalog: slaCatalog,
      snapshot,
      evaluationResult: evalResult,
      clock,
    });

    expect(rows.length).toBe(1);
    const step = rows[0];
    expect(step?.allEvaluatedRules.length).toBe(3);

    const rule1 = step?.allEvaluatedRules[0];
    const rule2 = step?.allEvaluatedRules[1];
    const rule3 = step?.allEvaluatedRules[2];

    // Rule 1 uses dynamic fact offset "+ Account buffer days days" & PRIORITY -> "Priority Air"
    expect(rule1?.thenSummary).toContain("Priority Air");
    expect(rule1?.thenSummary).toContain("Account buffer days");
    expect(rule1?.sourceAnchor).toBe("SLA §2.1a");

    // Rule 2 MUST have its own output ("Dedicated Courier") & ordinal ("2nd Friday"), NEVER Rule 1's output
    expect(rule2?.thenSummary).toContain("Dedicated Courier");
    expect(rule2?.thenSummary).toContain("2nd Friday");
    expect(rule2?.thenSummary).not.toContain("Priority Air");
    expect(rule2?.sourceAnchor).toBe("SLA §2.1b");

    // Rule 3 MUST have its own output ("Standard Ground") & "+ 7 days", NEVER Rule 1's output
    expect(rule3?.thenSummary).toContain("Standard Ground");
    expect(rule3?.thenSummary).toContain("7 days");
    expect(rule3?.thenSummary).not.toContain("Priority Air");

    expect(step?.becauseLine).toContain("rule 1");
  });

  test("buildResultExplanationCards, buildBecauseLine, computeCounterfactualLine, and formatExplanationExport", () => {
    const childDoc = createChildSlaDoc();
    const masterDoc = createParentMasterDoc(childDoc);
    const subflows = { [childDoc.id]: childDoc };
    const clock = { nowIso: "2026-10-01T10:00:00.000Z", timezone: "UTC" };
    const snapshot = {
      db: { "db.overrideDays": 3 },
      req: {
        "req.tier": "pro",
        "req.expedited": true,
        "req.baseDate": "2026-10-01",
      },
    };
    const evalResult = evaluateFlow(
      masterDoc,
      { snapshot, clock, subflows },
      slaCatalog,
    );
    const stepRows = extractUnifiedStepRows({
      doc: masterDoc,
      catalog: slaCatalog,
      subflows,
      snapshot,
      evaluationResult: evalResult,
      clock,
    });

    const cards = buildResultExplanationCards({
      doc: masterDoc,
      catalog: slaCatalog,
      subflows,
      snapshot,
      evaluationResult: evalResult,
      primaryOutputs: [
        {
          key: "serviceChannel",
          label: "Fulfillment Channel",
          valueType: "enum",
          audience: "primary",
          producedByStateIds: ["dispatch_step"],
          isPassThroughEcho: false,
        },
        {
          key: "dispatchDate",
          label: "Target Dispatch Date",
          valueType: "date",
          audience: "primary",
          producedByStateIds: ["dispatch_step"],
          isPassThroughEcho: false,
        },
      ],
      stepRows,
      clock,
    });

    expect(cards.length).toBe(2);
    const channelCard = cards[0];
    expect(channelCard?.formattedValue).toBe("Priority Air");
    expect(channelCard?.becauseLine).toContain("because");
    expect(channelCard?.becauseLine).toContain("rule 1");
    expect(channelCard?.counterfactualLine).toContain("Would change to");
    expect(channelCard?.counterfactualLine).toContain("if");
    expect(channelCard?.counterfactualLine).toContain("were");

    const standaloneBecause = buildBecauseLine({
      stepRow: stepRows[0],
      doc: masterDoc,
      catalog: slaCatalog,
    });
    expect(standaloneBecause).toContain("because");

    const directCf = computeCounterfactualLine({
      doc: masterDoc,
      catalog: slaCatalog,
      subflows,
      snapshot,
      clock,
      outputKey: "serviceChannel",
      currentValue: "PRIORITY",
      matchedStep: stepRows[0],
      evaluationResult: evalResult,
    });
    expect(directCf).toContain("Would change to");

    const textExport = formatExplanationExport(
      cards,
      masterDoc,
      clock.nowIso,
      "text",
    );
    expect(textExport).toContain("Order Fulfillment Policy");
    expect(textExport).toContain("Priority Air");
    expect(textExport).toContain("Would change to");

    const mdExport = formatExplanationExport(
      cards,
      masterDoc,
      clock.nowIso,
      "markdown",
    );
    expect(mdExport).toContain("# Order Fulfillment Policy");
    expect(mdExport).toContain("### Fulfillment Channel: Priority Air");
  });
});

describe("Studio 0.2.5: 4 Persona Lenses, Picker Grouping, Escape/A11y & Diff", () => {
  test("<LogicStudio /> defaults to read-only even when advancedMode is true", () => {
    const doc = createChildSlaDoc({ meta: { hidden: false } });
    const html = renderToStaticMarkup(
      React.createElement(LogicStudio, {
        value: doc,
        catalog: slaCatalog,
        advancedMode: true,
        writable: true,
        onSave: async () => {},
        onPublish: async () => {},
      }),
    );

    expect(html).toContain("Read-Only");
    expect(html).toContain("Rule Coverage");
    expect(html).toContain("Edit");
    expect(html).not.toContain(">Save</button>");
    expect(html).not.toContain(">Publish</button>");
  });

  test("<LogicStudio /> Explain lens shows because + counterfactual + export and hides Graph/hashes/Save", () => {
    const doc = createChildSlaDoc();
    const html = renderToStaticMarkup(
      React.createElement(LogicStudio, {
        value: doc,
        catalog: slaCatalog,
        lensView: "explain",
        onSave: async () => {},
      }),
    );

    expect(html).toContain("because");
    expect(html).toContain("Would change to");
    expect(html).toContain("Copy explanation");
    expect(html).toContain("Export Markdown");
    expect(html).toContain("Paste JSON record");
    expect(html).not.toContain(">Graph</button>");
    expect(html).not.toContain("sha256");
    expect(html).not.toContain("inputMap");
    expect(html).not.toContain(">Save</button>");
  });

  test("<LogicStudio /> Policy lens shows plain rules + Scenario Matrix and hides raw req.*/sha256", () => {
    const doc = createChildSlaDoc();
    const html = renderToStaticMarkup(
      React.createElement(LogicStudio, {
        value: doc,
        catalog: slaCatalog,
        lensView: "policy",
      }),
    );

    expect(html).toContain("Ranked Rules by Step");
    expect(html).toContain('aria-label="Search policy rules"');
    expect(html).toContain("<details");
    expect(html).toContain("Result:");
    expect(html).toContain("Scenario Matrix");
    expect(html).toContain("Live Edit Impact");
    expect(html).toContain("Priority Air");
    expect(html).toContain("Dedicated Courier");
    expect(html).not.toContain("req.");
    expect(html).not.toContain("sha256");
  });

  test("<LogicStudio /> Trust lens renders parityReport, governance meta, semantic diff, impact & re-pin", () => {
    const childDoc = createChildSlaDoc();
    const driftedMaster = createParentMasterDoc(childDoc, "sha256:drifted_old");
    const html = renderToStaticMarkup(
      React.createElement(LogicStudio, {
        value: driftedMaster,
        catalog: slaCatalog,
        subflows: { [childDoc.id]: childDoc },
        lensView: "trust",
        writable: true,
        parityReport: {
          suiteName: "SLA Parity Suite",
          totalAssertions: 24,
          passedAssertions: 24,
          diffs: 0,
          ranAt: "2026-10-01T09:00:00.000Z",
        },
        onVerifyApiParity: async (d) => ({
          ok: true,
          logicHash: d.contract.logicHash,
          checkedCount: 2,
          mismatches: [],
        }),
      }),
    );

    expect(html).toContain("SLA Parity Suite");
    expect(html).toContain("24 / 24 assertions passed");
    expect(html).toContain("Fulfillment Governance");
    expect(html).toContain("Director of Operations");
    expect(html).toContain("Semantic Diff");
    expect(html).toContain("Change-Impact Preview");
    expect(html).toContain("Export Policy &amp; Verification Report");
    expect(html).toContain("Re-pin to current child");
    expect(html).toContain("Download printable sign-off");
  });

  test("Trust flags changes to approved logic and preserves stale parity provenance", () => {
    const flow = createChildSlaDoc({ meta: { sourceRevision: "new-service" } });
    const doc = {
      ...flow,
      meta: recordFlowApproval(flow, "Casey", "2026-10-01T09:00:00Z"),
    };
    const report = {
      flowId: doc.id,
      logicHash: doc.meta.approvedLogicHash,
      serviceRevision: "old-service",
      runner: "Contract test",
      totalAssertions: 24,
      diffs: 0,
    };
    const status = getStudioTrustStatus(doc, report, "sha256:new-logic");
    expect(status.approval).toBe("Changed since approval");
    expect(status.staleReasons).toEqual([
      "Flow logic changed",
      "Service revision changed",
    ]);
    expect(status.report).toBe(report);
    const changedContext = getStudioTrustStatus(
      { ...doc, timezone: "Asia/Kolkata" },
      { ...report, timezone: null, catalogVersion: "old-catalog" },
      flow.contract.logicHash,
      slaCatalog.version,
    );
    expect(changedContext.approval).toBe("Changed since approval");
    expect(changedContext.staleReasons).toContain("Flow timezone changed");
    expect(changedContext.staleReasons).toContain("Fact catalog changed");
    expect(
      getStudioTrustStatus(
        doc,
        { ...report, flowId: "other" },
        "sha256:new-logic",
      ).report,
    ).toBeUndefined();
    const html = renderToStaticMarkup(
      React.createElement(LogicStudio, {
        value: doc,
        catalog: slaCatalog,
        lensView: "trust",
        parityReport: report,
      }),
    );
    expect(html).toContain("Parity is stale");
    expect(html).toContain("old-service");
    expect(html).toContain("Contract test");
    expect(html).not.toContain("Parity verified");
  });

  test("Trust compares a controlled draft to its saved baseline", () => {
    const saved = createChildSlaDoc({ name: "Saved flow name" });
    const html = renderToStaticMarkup(
      React.createElement(LogicStudio, {
        value: { ...saved, name: "Draft flow name" },
        baselineDocument: saved,
        catalog: slaCatalog,
        lensView: "trust",
      }),
    );
    expect(html).toContain("Saved flow name");
    expect(html).toContain("Draft flow name");
    expect(html).not.toContain("No logic changes from baseline.");
  });

  test("service rule comparison is flow-scoped and printable reports escape metadata", () => {
    const both = { flowId: "flow-a", ruleId: "matched" };
    const serviceOnly = { flowId: "flow-b", ruleId: "shared-id" };
    const flowOnly = { flowId: "flow-a", ruleId: "shared-id" };
    expect(
      compareStudioServiceRules([both, flowOnly], [both, serviceOnly]),
    ).toEqual({
      onlyInService: [serviceOnly],
      onlyInFlow: [flowOnly],
    });
    const printed = renderPrintableStudioReport([
      "Fee deadline <draft>",
      "Owner: <script>",
    ]);
    expect(printed).toContain("Fee deadline &lt;draft&gt;");
    expect(printed).toContain("@media print");
    expect(printed).not.toContain("<script>");
  });

  test("buildWorkspaceFlowPickerOptions groups subflows, hides internal meta.hidden, and disambiguates duplicate names", () => {
    const childA = createChildSlaDoc({
      id: "sla_channel_a",
      name: "Shared Dispatch",
      meta: { hidden: true },
    });
    const childB = createChildSlaDoc({
      id: "sla_channel_b",
      name: "Shared Dispatch",
      meta: { hidden: false },
    });
    const parent = createParentMasterDoc(childA);

    const entries = [
      { key: 0, flow: parent },
      { key: 1, flow: childA },
      { key: 2, flow: childB },
    ];

    const hiddenByDefault = buildWorkspaceFlowPickerOptions({
      entries,
      showHidden: false,
      activeIndex: 0,
    });
    expect(hiddenByDefault.hasHiddenSubflows).toBe(true);
    expect(hiddenByDefault.options.some((o) => o.value === "1")).toBe(false);
    expect(hiddenByDefault.options.find((o) => o.value === "0")?.group).toBe(
      "Flows",
    );
    expect(
      hiddenByDefault.options.find((o) => o.value === "2")?.label,
    ).toContain("sla_channel_b");

    const showingHidden = buildWorkspaceFlowPickerOptions({
      entries,
      showHidden: true,
      activeIndex: 0,
    });
    const childOption = showingHidden.options.find((o) => o.value === "1");
    expect(childOption?.group).toBe("Used inside Order Fulfillment Policy");
    expect(childOption?.label).toContain("sla_channel_a");
    expect(childOption?.label).toContain("Order Fulfillment Policy");
  });

  test("StudioAppearance, StudioHeader, Dialog/Command/Popover render accessible labels and semantic diff support", () => {
    const appearanceHtml = renderToStaticMarkup(
      React.createElement(StudioAppearance),
    );
    expect(appearanceHtml).toContain('aria-label="Appearance &amp; theme"');
    expect(appearanceHtml).toContain('title="Appearance &amp; theme"');

    const doc = createChildSlaDoc();
    const headerHtml = renderToStaticMarkup(
      React.createElement(StudioHeader, {
        doc,
        catalog: slaCatalog,
        canUndo: false,
        canRedo: false,
        readOnly: false,
        lensView: "logic",
        onLensViewChange: () => {},
        editMode: true,
        onEditModeChange: () => {},
        writable: true,
        onUndo: () => {},
        onRedo: () => {},
        onChangeDocument: () => {},
        onSave: async () => {},
      }),
    );
    expect(headerHtml).toContain('aria-label="Persona view"');
    expect(headerHtml).toContain('aria-label="Edit mode"');
    expect(headerHtml).toContain(">Save</button>");

    const explainHeaderHtml = renderToStaticMarkup(
      React.createElement(StudioHeader, {
        doc,
        catalog: slaCatalog,
        canUndo: true,
        canRedo: true,
        readOnly: false,
        lensView: "explain",
        onLensViewChange: () => {},
        editMode: true,
        onEditModeChange: () => {},
        writable: true,
        onUndo: () => {},
        onRedo: () => {},
        onChangeDocument: () => {},
        onSave: async () => {},
        onPublish: async () => {},
      }),
    );
    expect(explainHeaderHtml).not.toContain('aria-label="Edit mode"');
    expect(explainHeaderHtml).not.toContain('aria-label="Advanced"');
    expect(explainHeaderHtml).not.toContain(">Save</button>");
    expect(explainHeaderHtml).not.toContain(">Publish</button>");

    const synced = syncLogicDocument(doc, { syncManifest: false });
    expect(synced.meta?.owner).toBe("Fulfillment Ops");
    expect(synced.interface.outputDefs?.serviceChannel?.label).toBe(
      "Fulfillment Channel",
    );
    expect(synced.contract.logicHash).toBe(doc.contract.logicHash);

    const diffHtml = renderToStaticMarkup(
      React.createElement(LogicDocumentDiff, {
        diff: {
          nodes: { added: [], removed: [], changed: [] },
          edges: { added: [], removed: [], changed: [] },
          rules: { added: [], removed: [], changed: [] },
          facts: { added: [], removed: [], changed: [] },
        },
        semanticChanges: [
          {
            kind: "rule_then_changed",
            stateId: "select_schedule",
            ruleId: "rule_expedited_pro",
            summary: "Updated Expedited Pro SLA output",
            before: "Standard Ground",
            after: "Priority Air",
          },
        ],
      }),
    );
    expect(diffHtml).toContain("Updated Expedited Pro SLA output");
    expect(diffHtml).toContain("Priority Air");

    // Verify Dialog, CommandDialog, and Popover render cleanly in SSR
    const uiHtml = renderToStaticMarkup(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(
          Dialog,
          { open: false },
          React.createElement(
            DialogContent,
            null,
            React.createElement(DialogTitle, null, "Confirm"),
          ),
        ),
        React.createElement(
          CommandDialog,
          { open: false, shouldFilter: false },
          React.createElement(CommandInput, { placeholder: "Search" }),
          React.createElement(CommandList, null),
        ),
        React.createElement(
          Popover,
          { open: false },
          React.createElement(PopoverTrigger, null, "Open"),
          React.createElement(PopoverContent, null, "Body"),
        ),
      ),
    );
    expect(uiHtml).toContain("Open");
  });
});
