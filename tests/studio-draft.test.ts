import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createLogicDocument,
  defineFactCatalog,
  diffLogicDocuments,
} from "../src/core";
import { LogicDocumentDiff } from "../src/react/LogicDocumentDiff";
import {
  StudioHeader,
  type StudioHeaderProps,
} from "../src/react/StudioHeader";
import {
  countStudioDraftChanges,
  getStudioDraftChanges,
} from "../src/react/studioDraft";

const catalog = defineFactCatalog({ version: "1", sources: {}, facts: {} });
const saved = createLogicDocument({
  id: "deadline",
  name: "Deadline",
  factCatalogVersion: catalog.version,
  logic: {
    initialState: "done",
    variables: { db: [], req: [] },
    states: { done: { kind: "terminal", exitPort: "DONE" } },
  },
});

function renderHeader(props: Partial<StudioHeaderProps>) {
  return renderToStaticMarkup(
    createElement(StudioHeader, {
      doc: saved,
      catalog,
      canUndo: false,
      canRedo: false,
      onUndo: () => {},
      onRedo: () => {},
      onChangeDocument: () => {},
      onSave: () => {},
      editTarget: "deadline.flow.json",
      ...props,
    }),
  );
}

test("counts changes against saved contents and tracks layout changes", () => {
  const draft = {
    ...saved,
    name: "Updated deadline",
    ui: { positions: { done: { x: 5, y: 10 } } },
  };
  expect(countStudioDraftChanges(saved, structuredClone(saved))).toBe(0);
  expect(countStudioDraftChanges(saved, draft)).toBe(2);
  expect(getStudioDraftChanges(saved, draft)[1]?.summary).toBe(
    "Graph layout updated",
  );
  expect(countStudioDraftChanges(draft, structuredClone(draft))).toBe(0);
  expect(countStudioDraftChanges(draft, saved)).toBe(2);
});

test("classifies default view preference changes separately from graph layout", () => {
  const draft = {
    ...saved,
    ui: {
      ...saved.ui,
      preferredView: "scorecard",
      stateViews: { done: "ladder" },
    } as typeof saved.ui,
  };
  const changes = getStudioDraftChanges(saved, draft);
  expect(changes).toHaveLength(1);
  expect(changes[0]?.summary).toBe("Default view preference updated");
});

test("shows the file, unsaved count and review action while editing or previewing a draft", () => {
  for (const editMode of [true, false]) {
    const html = renderHeader({
      editMode,
      readOnly: !editMode,
      draftChangeCount: 2,
      draftReview: createElement("p", null, "Changed rule"),
    });
    expect(html).toContain("deadline.flow.json");
    expect(html).toContain(editMode ? "Editing rules" : "Preview");
    expect(html).toContain("Saves to");
    expect(html).toContain("2 unsaved changes");
    expect(html).toContain("Review changes");
    expect(html).toContain('title="Save deadline.flow.json"');
  }
});

test("editing applies distinct chrome and explains Advanced settings", () => {
  const editing = renderHeader({ editMode: true, draftChangeCount: 0 });
  const preview = renderHeader({ editMode: false, draftChangeCount: 0 });
  expect(editing).toContain("border-info/60 ring-1 ring-info/20");
  expect(preview).not.toContain("border-info/60 ring-1 ring-info/20");
  expect(editing).toContain('aria-label="What Advanced shows"');
  expect(editing).toContain("internal IDs and calculation settings");
});

test("a read-only host cannot use the file save action", () => {
  const locked = renderHeader({
    readOnly: true,
    writable: false,
    draftChangeCount: 1,
  });
  expect(locked).toContain("Read-Only");
  expect(locked).not.toContain('title="Save deadline.flow.json"');
});

test("review identifies changed rule offsets separately from structural effects", () => {
  const deadlineDocument = (offset: number) =>
    createLogicDocument({
      id: "deadline",
      name: "Deadline",
      factCatalogVersion: catalog.version,
      logic: {
        initialState: "choose",
        states: {
          choose: {
            kind: "branch",
            defaultTarget: "done",
            rules: [
              {
                id: "regular",
                label: "Regular payment",
                when: { op: "truthy", fact: "req.eligible" },
                target: "done",
                outputExpressions: {
                  dueDate: {
                    kind: "dateAdd",
                    fact: "req.baseDate",
                    days: { kind: "const", value: Math.abs(offset) },
                    direction: offset < 0 ? -1 : 1,
                  },
                },
              },
            ],
          },
          done: { kind: "terminal", exitPort: "DONE" },
        },
      },
    });
  const savedDeadline = deadlineDocument(-1);
  const draftDeadline = deadlineDocument(3);
  const semanticChanges = getStudioDraftChanges(savedDeadline, draftDeadline);
  expect(semanticChanges).toHaveLength(1);
  expect(semanticChanges[0]?.summary).toContain("Regular payment");
  expect(semanticChanges[0]?.parameters).toEqual([
    {
      outputKey: "dueDate",
      label: "Due date · Adjust by days",
      before: "-1 day",
      after: "3 days",
    },
  ]);
  const html = renderToStaticMarkup(
    createElement(LogicDocumentDiff, {
      diff: diffLogicDocuments(savedDeadline, draftDeadline),
      semanticChanges,
      compact: true,
    }),
  );
  expect(html).toContain(">Due date · Adjust by days</div>");
  expect(html).toContain(">-1 day</dd>");
  expect(html).toContain(">3 days</dd>");
  expect(html).toContain("<details");
  expect(html).toContain("Affected steps, rules and inputs");
});

test("disables a clean file save and offers a distinct JSON download action", () => {
  const clean = renderHeader({ editMode: true, draftChangeCount: 0 });
  expect(clean).toContain("No unsaved changes");
  expect(clean).toMatch(/disabled="" title="Save deadline\.flow\.json"/);
  expect(clean).not.toContain("Review changes");

  const download = renderHeader({ editMode: true, saveAction: "download" });
  expect(download).toContain("Download JSON");
  expect(download).not.toContain('title="Save deadline.flow.json"');
});
