# `declarative-logic-flow`

[![CI](https://github.com/ranjeetk25/declarative-logic-flow/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ranjeetk25/declarative-logic-flow/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/declarative-logic-flow)](https://www.npmjs.com/package/declarative-logic-flow)
[![Docs](https://img.shields.io/badge/docs-oss.ranjeetkumar.org-blue)](https://oss.ranjeetkumar.org/logic-flow/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Portable, declarative state-flow & decision-matrix engine with MySQL 8 JSON adapters, shadcn/ui visual studio, bulk property/combinatorial testing, QA spec exporters, and cross-app MCP + OAuth 2.1 + OpenAPI 3.1 AI authoring (ChatGPT, Claude, and Gemini).

**Full Documentation & API Reference:** <https://oss.ranjeetkumar.org/logic-flow/>

## Install

```sh
bun add declarative-logic-flow zod
# or
npm install declarative-logic-flow zod
```

## Quick start

```ts
import { evaluateFlowWithOutput, defineFactCatalog } from "declarative-logic-flow/core";
import { LogicDocumentSchema } from "declarative-logic-flow/schema";
import { z } from "zod";
import flowJson from "./examples/deadline.flow.json";
import catalogJson from "./examples/deadline.catalog.json";

const flow = LogicDocumentSchema.parse(flowJson);
const catalog = defineFactCatalog(catalogJson);
const outcome = z.object({ rule: z.enum(["MIT", "FALLBACK"]), deadline: z.string().nullable() });

const result = evaluateFlowWithOutput(flow, {
  snapshot: { db: {}, req: { applicationAt: "2026-11-25 23:30:00", deadlineDays: "5" } },
  clock: { nowIso: "2026-12-01T00:00:00Z" },
}, outcome, catalog);
```

## Try the deadline flow with the CLI

```sh
npx logic-flow test node_modules/declarative-logic-flow/examples/deadline.flow.json --catalog node_modules/declarative-logic-flow/examples/deadline.catalog.json
npx logic-flow studio node_modules/declarative-logic-flow/examples/deadline.flow.json --catalog node_modules/declarative-logic-flow/examples/deadline.catalog.json
```

Open the loopback URL printed by Studio. Select **Select fee deadline** on the canvas to see each rule's conditions and computed output. **Save** downloads the edited JSON. The CLI ships the browser bundle and styles.

Open **Appearance** to choose Light, Dark, or System and a Neutral, Blue, Green, or Violet shadcn/ui palette. Studio remembers both choices in your browser. Embedded React hosts can render one `<StudioToaster />` to show action confirmations alongside the Studio's inline validation and errors.

### Compute a deadline in the flow

The example has a fixed MIT deadline followed by a days-from-application MIT deadline. The two row IDs identify their paths in the trace. Both return the business rule `MIT`.

```ts
import { evaluateFlowWithOutput, type BranchRule } from "declarative-logic-flow/core";
import { z } from "zod";

const outcome = z.object({
  rule: z.enum(["MIT", "FALLBACK"]),
  deadline: z.string().nullable(),
});

const applicationRule = {
  id: "mit-application-days",
  when: {
    op: "all",
    conditions: [
      { op: "truthy", fact: "req.applicationAt" },
      { op: "truthy", fact: "req.deadlineDays" },
    ],
  },
  target: "done",
  output: { rule: "MIT" },
  outputExpressions: {
    deadline: {
      kind: "dateAdd",
      fact: "req.applicationAt",
      days: { kind: "fact", fact: "req.deadlineDays" },
      timezone: "Asia/Kolkata",
      endOfDay: true,
    },
  },
} satisfies BranchRule<Pick<z.infer<typeof outcome>, "rule">>;

const result = evaluateFlowWithOutput(flow, {
  snapshot: {
    db: {},
    req: { applicationAt: "2026-11-25 23:30:00", deadlineDays: "5" },
  },
  clock: { nowIso: "2026-12-01T00:00:00Z" },
}, outcome, catalog);

if (result.status === "completed") {
  const { rule, deadline } = result.outcome;
  // "MIT", "2026-11-30T18:29:59.999Z"
}
```

Load `flow` with `LogicDocumentSchema.parse` from `declarative-logic-flow/schema` and construct `catalog` with `defineFactCatalog` from `declarative-logic-flow/core`. See the [flow](examples/deadline.flow.json) and the [catalog](examples/deadline.catalog.json) for the complete inputs.

- `dateAdd` accepts a signed day count or `direction: -1` for subtraction. It rounds fractional days with `Math.round` after applying the direction. It returns a UTC ISO timestamp or `null` for invalid dates or offsets. The fact's `storedTimezone` determines how timestamps without offsets are read. The expression or flow timezone determines the local calendar day.
- Date facts can set `offsetPolicy`. The default `"preserve"` uses the instant in an ISO string. `"ignore"` reads the digits as local time in `storedTimezone`. `"dayjs"` projects the UTC clock from an offset-bearing ISO string into `storedTimezone`, matching the Day.js timezone parsing behavior for those inputs. For example, in IST, the input `2026-12-01T12:00:00+05:30` resolves to `06:30Z` with `"ignore"` and `01:00Z` with `"dayjs"`. Date objects and epoch numbers remain instants. Unparseable dates yield `null` in date expressions.
- `{ kind: "nextWeekday", fact: "req.anchor", weekday: 5, occurrence: 2, endOfDay: true }` returns the second Friday strictly after the anchor in the expression or flow timezone. Weekdays run from Sunday (`0`) through Saturday (`6`). Set `inclusive: true` to count a matching anchor day as the first occurrence. To keep a fallback rule, compute the deadline before branching and check the resulting derived fact with `truthy`.
- `{ kind: "dateBoundary", fact: "req.anchor", unit: "month", boundary: "end" }` returns the last millisecond of the anchor's month in the flow timezone. Choose `"start"` for its first millisecond or `unit: "week"` for a weekly boundary. Weeks begin on Monday by default. Set `weekStartsOn: 0` for Sunday.
- `{ kind: "coalesce", mode: "falsy", inputs: [{ kind: "fact", fact: "req.days" }, { kind: "const", value: 12 }] }` applies the default for JavaScript falsy values. Direct fact inputs are checked before coercion, so `"0"` still resolves to numeric `0` on a number fact with `numericString` coercion. Use `mode: "nullish"` for `null` or `undefined` only. The default `"missing"` also skips `NaN`. If all inputs are skipped, the expression returns `null`.
- `truthy` and `falsy` read the raw JavaScript value. `isValid` checks the value against its catalog type. With `coercion: "numericString"` on a number fact, `"0"` stays truthy while numeric conditions and expressions see `0`. Invalid numeric text remains available to raw truthiness checks.
- `outputExpressions` can be used on branch rules, decision rows, step transitions, and terminals. Defaults use `defaultOutputExpressions`. A computed field wins over a static field of the same name.
- Omit `logic.variables` and `interface.inputs` when calling `createLogicDocument` to populate them from referenced facts. Use `inferFlowInputs` to inspect the minimal input list for an existing flow that still declares extra variables.

### Open a Studio workspace

```sh
logic-flow studio --dir flows/ --catalog fee-deadline.catalog.json --write
```

Choose a top-level `.flow.json` file in the picker. All flows use the same catalog. **Save** writes back to the selected file with `--write` and downloads JSON by default. The Playground resolves child flows from the same workspace. Expand a rule to see its condition results and use **Use evaluation clock** to restore the timestamp and timezone from an earlier run.

In an editable workspace, run a Test scenario to add the current inputs and expected results to the draft. Save the flow to keep the scenario across sessions. Policy supports grouping rules by step or outcome.

### Compare a flow with existing code

Attach parity results with `studio --parity report.json` or the React `parityReport` prop. Include the tested flow ID and hash, service revision, flow timezone, fact catalog version, run timestamp, and runner. Set `meta.sourceRevision` to the current service revision for drift detection. After authorizing an approver, hosts can use `recordFlowApproval` from the core package to record the approver, timestamp, logic hash, timezone, and optional catalog version. Trust can download a printable sign-off summary.

Use `compareParity` from `declarative-logic-flow/contract` with ordinary reference and candidate functions. Both receive the generated input and the same clock. Supply your own fast-check arbitrary or use `buildCatalogSnapshotArbitrary(flow, catalog)` to generate snapshots from the catalog and flow. `compareFlowParity` wraps engine evaluation and counts matched rules automatically.

```ts
const report = await compareParity({
  reference: (input, { clock }) => legacyDeadline(input, clock.nowIso),
  candidate: (input, { clock }) => runFlowDeadline(input, clock),
  arbitrary: buildCatalogSnapshotArbitrary(flow, catalog),
  clock: { nowIso: "2026-12-01T12:00:00Z", timezone: "Asia/Kolkata" },
  seed: 20261201,
  numRuns: 500,
});
```

On failure the report contains the smallest input found by shrinking and both observations. Pass the reported `seed` and `path` to replay it with the same arbitrary and clock.

## Install integrations

Core, contract testing, QA export, and the standalone Studio CLI work with a plain install. Use `declarative-logic-flow/core` for the engine alone. Install peer dependencies for the integration you import.

- For the MySQL adapter, run `npm install mysql2`.
- For the MCP server or CLI, run `npm install @modelcontextprotocol/sdk @modelcontextprotocol/ext-apps`.
- For the embedded React Studio, run `npm install react react-dom @xyflow/react elkjs lucide-react class-variance-authority clsx tailwind-merge @radix-ui/react-dialog @radix-ui/react-popover @radix-ui/react-select @radix-ui/react-slider @radix-ui/react-slot @radix-ui/react-tabs @radix-ui/react-tooltip`.
- To run a generated Playwright spec, run `npm install --save-dev @playwright/test` in the project that will run it.

## Package Subpaths

- `declarative-logic-flow/core` — Zero-DOM/zero-Node deterministic evaluator, RFC 8785 canonicalizer & `logicHash`, hyperrectangle static analyzer, signed date-offset evaluator (`Asia/Kolkata`, `UTC`, etc.), subflow extraction (`extractSubflowFromSelection`), and Mermaid generator.
- `declarative-logic-flow/schema` — Zod v4 validators, Draft-07 JSON Schema, and OpenAI Structured Outputs (`additionalProperties: false`) strict JSON schema helper (`getOpenAiStrictJsonSchema`).
- `declarative-logic-flow/contract` — 4-tier bulk test generator (`cartesian`, `covertable` pairwise, `fast-check` fuzz, date/AST boundary seeds), coverage heatmaps, 3-tier trace parity assertions (`runMultiTierParityCheck`, `assertTraceParity`), and `#pako:` share URL codec.
- `declarative-logic-flow/mysql` — Parameterized SQL query builder (`mysql2/promise` `.execute()` / `.query()` compatible) with polymorphic `{ answer, question }` normalization.
- `declarative-logic-flow/connector` — Versioned memory and file storage, fixed and dynamic runners, and Fetch and Express adapters.
- `declarative-logic-flow/qa` — Flow-typed OpenAPI `3.1.0`, Bruno `.bru` requests, Postman v2.1 collection, RFC 4180 CSV matrix, Playwright test template, and structural/behavioral regression diffs.
- `declarative-logic-flow/react` — Visual studio (`<LogicStudio />`), `@xyflow/react` v12 canvas + `elkjs` auto-layout, Decision Matrix with 1-click gap rules, Pill + Date-Offset timeline editor, and Time-Travel Playground.
- `declarative-logic-flow/mcp` — Streamable HTTP `/mcp` server, RFC 9728 / RFC 8414 OAuth 2.1 metadata, MCP Apps (`ui://logic-flow/canvas.html`, MIME `text/html;profile=mcp-app`), `/llms.txt`, `/openapi.json`, `/api/*` REST JSON actions, and `stdio` server.

## Live releases

Supply a catalog, versioned storage, and a `FlowBindingManifest` to `createDynamicLogicRunner`. The same runner serves live execution and the management API. `saveDraft` saves candidate changes. `publishVersion` verifies and creates an immutable version. `activateVersion` switches live traffic with an actor, reason, and optional expected version.

`MySqlStorageAdapter.ensureTables()` provisions the four standard tables explicitly. Applications can use an existing schema without running provisioning at startup. To sign and verify promotion bundles across environments, configure a host `PromotionSigner` trusted by both environments.

Use the Fetch or Express handler's `authenticate` hook to return the caller's verified actor and capability. The live explorer, draft Studio, and release history give separate operational views. Execution policies support loading and effect deadlines, scoped spans, metrics, and optional redacted receipts. Effect executors should honor the supplied abort signal and deduplicate deliveries using each effect's `idempotencyKey`.

Use the runner's `spanExporter` option to send completed spans to a host tracing system. Receipts include a redacted snapshot, its SHA-256 digest, and the selected branch's static output. Keep sensitive data in catalog-declared facts and use opaque request IDs for correlation.

See [Ground of Truth](docs/GROUND_OF_TRUTH_PRD.md) for the full contract.

## Upgrading to 0.1.1

- Rule regexes use the RE2 syntax supported by RE2JS. Patterns have a 512-code-unit limit and a combined counted-repeat expansion limit of 128. Input strings have a 64 Ki-code-unit limit. Unsupported patterns, including backreferences and lookaround assertions, produce an evaluation error. Review existing regex rules before rollout.
- Share links allow up to 512 KiB of encoded text and 2 MiB of decoded JSON. Document validation limits nesting to 64 levels and the total number of values to 50,000. The published package omits source maps.
- Network bulk tests and QA exports cap input domains, pairwise planning, and synthesized cases. Direct callers can opt into the same budgets with `bounded: true` in `BulkGeneratorOptions`.
- Configure the connector's `authenticate` guard for network routes. Use `trustCompatibilityMount: true` only when host middleware already protects the compatibility routes. Live HTTP requests reject caller-supplied clock and state. Use `resolveLiveExecutionContext` to provide server-owned values. Network QA packs require author access.
- MCP HTTP requires a bearer verifier by default. For trusted local use, set `allowUnauthenticated: true` explicitly. Configure `allowedHosts` for hosts beyond loopback and `allowedOrigins` for cross-origin browser clients. Verified tokens need the appropriate `logic_flow_read` or `logic_flow_write` scope. HTTP saves stage drafts. Use the release workflow to publish and activate. `/llms.txt` and `/agent-prompt.md` require authentication by default. Set `protectDiscoveryEndpoints: true` to protect `/openapi.json` as well.

## Supported Logic Types

1. Stateless conditional branching (`branch`) and N-dimensional Decision Tables (`FIRST`, `UNIQUE`, `COLLECT`, `PRIORITY`).
2. Composable boolean AST combinators (`all`, `anyGroup`, `not`) with depth bounds (`MAX_CONDITION_DEPTH = 8`).
3. Pure derived score/value computation (`compute` with `weightedSum`, `clamp`, `coalesce`, `mapValue`, `dateDiff`).
4. Stateful multi-step wizards (`step` returning `waiting_for_event` until `event` resumes).
5. Modular composable subflows (`subflow` with `pinnedLogicHash`, implicit parent→child snapshot pass-through or opt-in `isolateInputs: true` with explicit `inputMap` overrides, exit port routing, playground stubs, and cycle protection). By default (`isolateInputs` omitted or `false`), child subflows inherit the parent's `db`, `req`, and `derived` facts and layer `inputMap` overrides on top; set `isolateInputs: true` to pass only `inputMap`-mapped values.
6. Signed date-based rules (`relativeOffset` e.g. `-5..-3` countdown, `0` same calendar day, `+3..+5` after slot, `>= 7` elapsed days; plus `onCalendarDate`, `beforeDate`, `afterDate`, `dateBetween`).

## Development (Bun 1.4+)

```sh
bun install
bun run typecheck
bun run lint
bun test
bun run build
bun run verify:pack
```

- Documentation & API Reference: <https://oss.ranjeetkumar.org/logic-flow/>
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md)
- Security: [SECURITY.md](SECURITY.md)
- Changelog: [CHANGELOG.md](CHANGELOG.md)

## License

[MIT](./LICENSE) © 2026 Masai School
