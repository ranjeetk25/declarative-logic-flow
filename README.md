# `declarative-logic-flow`

Portable, declarative state-flow & decision-matrix engine with MySQL 8 JSON adapters, shadcn/ui visual studio, bulk property/combinatorial testing, QA spec exporters, and cross-app MCP + OAuth 2.1 + OpenAPI 3.1 AI authoring (ChatGPT, Claude, and Gemini).

## Package Subpaths

- `declarative-logic-flow/core` — Zero-DOM/zero-Node deterministic evaluator, RFC 8785 canonicalizer & `logicHash`, hyperrectangle static analyzer, signed date-offset evaluator (`Asia/Kolkata`, `UTC`, etc.), subflow extraction (`extractSubflowFromSelection`), and Mermaid generator.
- `declarative-logic-flow/schema` — Zod v3 validators and OpenAI Structured Outputs (`additionalProperties: false`) strict JSON schema helper (`getOpenAiStrictJsonSchema`).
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

## Supported Logic Types

1. Stateless conditional branching (`branch`) and N-dimensional Decision Tables (`FIRST`, `UNIQUE`, `COLLECT`, `PRIORITY`).
2. Composable boolean AST combinators (`all`, `anyGroup`, `not`) with depth bounds (`MAX_CONDITION_DEPTH = 8`).
3. Pure derived score/value computation (`compute` with `weightedSum`, `clamp`, `coalesce`, `mapValue`, `dateDiff`).
4. Stateful multi-step wizards (`step` returning `waiting_for_event` until `event` resumes).
5. Modular composable subflows (`subflow` with `pinnedLogicHash`, input mapping, exit port routing, playground stubs, and cycle protection).
6. Signed date-based rules (`relativeOffset` e.g. `-5..-3` countdown, `0` same calendar day, `+3..+5` after slot, `>= 7` elapsed days; plus `onCalendarDate`, `beforeDate`, `afterDate`, `dateBetween`).

## Development (Bun 1.4+)

```sh
bun install
bun run typecheck
bun run lint
bun test
bun run build
```
