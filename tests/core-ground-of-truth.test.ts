import { expect, test } from "bun:test";
import {
  type FactCatalog,
  createLogicDocument,
  describeConditionNode,
  diffLogicDocuments,
  redactFactSnapshot,
} from "../src/core";

const catalog: FactCatalog = {
  version: "test",
  defaultTimezone: "UTC",
  sources: {},
  facts: {
    "req.user.email": {
      id: "req.user.email",
      namespace: "req",
      label: "Email",
      valueType: "string",
      pii: true,
    },
  },
};

test("redacts full, relative and nested keys without altering input", () => {
  const req = {
    "req.user.email": "one",
    "user.email": "two",
    user: { email: "three", age: 25 },
  };
  expect(redactFactSnapshot({ db: {}, req }, catalog).req).toEqual({
    "req.user.email": "***",
    "user.email": "***",
    user: { email: "***", age: 25 },
  });
  expect(req.user.email).toBe("three");
});

test("explains nested conditions without repeating sensitive rule literals", () => {
  const summary = describeConditionNode(
    {
      op: "not",
      condition: { op: "regex", fact: "req.user.email", value: "secret" },
    },
    catalog,
  );
  expect(summary).toContain("Email matches pattern");
  expect(summary).toContain("***");
  expect(summary).not.toContain("secret");
});

test("reports changed nodes, edges, rules and referenced facts independently", () => {
  const left = createLogicDocument({
    id: "flow",
    name: "Flow",
    factCatalogVersion: "test",
    logic: {
      initialState: "start",
      variables: { db: [], req: [] },
      states: {
        start: { kind: "branch", rules: [], defaultTarget: "end" },
        end: { kind: "terminal", exitPort: "end" },
      },
    },
  });
  const right = structuredClone(left);
  right.logic.states = {
    ...left.logic.states,
    start: {
      kind: "branch",
      rules: [
        {
          id: "email",
          when: { op: "isSet", fact: "req.user.email" },
          target: "end",
        },
      ],
      defaultTarget: "end",
    },
  };
  const diff = diffLogicDocuments(left, right);
  expect(diff.nodes.changed).toEqual(["start"]);
  expect(diff.edges.added).toHaveLength(1);
  expect(diff.rules.added).toEqual(["start/email"]);
  expect(diff.facts.added).toEqual(["req.user.email"]);
});
