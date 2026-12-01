# `declarative-logic-flow` — Ground of Truth PRD & Core Non-Negotiables

**Status:** Canonical Package Specification

**Scope:** `declarative-logic-flow` (`core`, `mysql`, `connector`, `react`) — 100% host-agnostic, zero coupling to any specific host database, router, or business domain, and **zero external runtime dependencies** added for observability.

---

## 1. Product Vision & Single Ground-of-Truth Guarantee

`declarative-logic-flow` separates **Live Visibility** from **Rule Authoring & Release Control**, while guaranteeing cryptographically, runtime-wise, and observability-wise that **what stakeholders inspect is identical to what the API executes**.

### Two Distinct Surfaces & 4 Capability Tiers

| Surface | Component | Audience | Purpose |
| :--- | :--- | :--- | :--- |
| **Live Logic Explorer** | `<LogicLiveViewer />` | PMs, Ops, Support, QA, Execs, Engineers | Read-only single source of truth for **what the API executes right now**, plain-English rules, Data Dictionary, visual/stateful graph, counterfactual Explain & Waterfall trace |
| **Logic Studio & Release Manager** | `<LogicStudio />` + `<VersionHistoryPanel />` | Rule Authors, Tech/Product Owners | Edit **Drafts**, test against real snapshots/suites, inspect **diffs**, **publish** immutable versions, export/import signed bundles, and **activate/rollback** |

#### 4-Tier Capability Model (Enforced via Host Auth Hook & React Props)
1. **`viewer`**: Browse live flows, Data Dictionary, plain-English rules, diagrams, audit timeline, coverage gaps, and simulated What-If inputs (never accesses real customer records).
2. **`debugger`**: Everything in `viewer` + Explain Decision / Dry-Run on real entity IDs (`loadRealSnapshot`, `searchEntities`) and inspect recent execution receipts (with PII masked per catalog).
3. **`author`**: Edit/save drafts, `forkDraftFromVersion`, clone flows, publish immutable candidate versions, export signed bundles.
4. **`releaser`**: Switch `activeVersion`, rollback, toggle `runtimeMode` (`active` / `shadow` / `off`), import verified bundles, and optionally enforce 4-eyes approval (`actor !== version.createdBy`).

---

## 2. Effect-Inspired Zero-Dependency Observability & Reliability Layer

Inspired by [Effect](https://effect.website/) (`withSpan`, `annotateLogs`, `withLogSpan`, `tracerLogger`, `Redacted`, `Cause`, `Metric`), `declarative-logic-flow/core` and `declarative-logic-flow/connector` bake these primitives natively in TypeScript (~200 LOC, zero external dependency):

1. **Hierarchical OpenTelemetry-Style Spans (`LogicSpan`)**
   - Every execution produces a nested span tree correlated by `traceId`, `spanId`, `parentSpanId`, `startTimeMs`, `durationMs`, `status` (`"ok" | "error" | "timeout"`), structured `attributes`, and timestamped `events[]`.
   - Standard span hierarchy:
     - `logic.run` (accepts external W3C `traceparent` / `traceId` / `requestId` so logic traces link directly into host APM)
       - `logic.phase1.loadFacts` → `logic.source.<sourceId>` (SQL query duration, cache/row hit)
       - `logic.phase2.evaluate` → `logic.state.<stateId>` → `logic.subflow.<childFlowId>` (inherits `traceId`, links `parentSpanId`)
       - `logic.phase3.executeEffects` → `logic.effect.<effectType>` (idempotency key, retry count, duration)
   - Host can register a `SpanExporter` (e.g., to OTel/Jaeger/Datadog) and `<LogicLiveViewer />` renders a **Waterfall Timeline**.

2. **Scoped Structured Logging (`LogicLogger`, `annotateLogs`, `withLogSpan`)**
   - Propagates structured annotations (`{ traceId, spanId, flowId, version, logicHash, mode, actor, entityIds }`) automatically across fact loading, rule evaluation, subflows, and effect execution.
   - `withLogSpan(label)` appends operation durations (`loadFacts=14ms`, `evaluate=2ms`, `effects=9ms`).
   - Built-in sinks: `jsonLogger`, `prettyLogger`, `spanEventLogger` (attaches logs as events onto the active `LogicSpan`, matching Effect's `Logger.tracerLogger`), and `minimumLogLevel` (`"debug" | "info" | "warn" | "error"`).

3. **`Redacted<T>` Secret & PII Wrapper**
   - `FactDef` supports `sensitivity?: "public" | "internal" | "pii" | "secret"` (plus convenience `pii?: boolean`).
   - Sensitive facts and connector secrets/headers wrap in `Redacted.make(value)` whose `toString()`, `toJSON()`, and Node inspect symbol serialize as `"<redacted>"`.
   - Only trusted Phase 2 evaluation boundaries unwrap `Redacted.value(v)`; logs, traces, error causes, execution receipts, and `#pako:` URLs can never leak PII/secrets.

4. **Rich Typed `LogicCause` Failure Model**
   - Replaces flat `error?: string` on `EvaluationResult` with a discriminated union:
     - `Fail` (expected domain/validation/conflict/missing-fact/stub-blocked failure with `code`, `phase`, `stateId`, `retryable`)
     - `Defect` (unexpected runtime crash with phase + safe message)
     - `Timeout` (Phase 1 or Phase 3 exceeded `timeoutMs`)
     - `Sequential` / `Parallel` (preserves *all* failures when multiple DB sources or multiple `DeclarativeEffect`s partially succeed/fail)

5. **Built-In Runtime Metrics (`LogicMetrics`)**
   - In-memory counters & latency histograms per `(flowId, version, mode)`:
     - `logic_flow_executions_total` (by `status`, `exitPort`)
     - `logic_flow_duration_ms`, `logic_flow_fact_load_ms`
     - `logic_flow_shadow_mismatch_total`
     - `logic_flow_effect_errors_total` (by `effectType`)
   - Exposed via `GET /metrics` (JSON + Prometheus text format) and surfaced as health KPIs in `/flows/live`.

6. **Execution Policy (`timeoutMs`, `effectPolicy`, `idempotencyKey`)**
   - Configurable Phase 1 / Phase 3 `timeoutMs` + explicit `onTimeout: "fail_closed" | "fallback"`.
   - Phase 3 supports `effectPolicy: "fail_fast" | "continue_and_report"` and attaches deterministic `idempotencyKey` (`${traceId}:${effectIndex}:${effectType}`) to each `DeclarativeEffect` so retries never double-execute side effects.

---

## 3. Persona Guarantees (Full Coverage)

### Technical Persona
- **Dynamic Runner Consistency:** `createDynamicLogicRunner` resolves `activeVersion` via a bounded TTL cache with immediate local invalidation on `activateVersion` / rollback and exposes `getActiveStatus()`.
- **Code-vs-DB Drift Visibility:** Host registers `FlowBindingManifest[]` at boot (`flowId`, `bindings`, `fallbackBehavior`: `"builtin" | "legacy" | "fail_closed"`, `ownerTeam`, `tags`). `/flows/live` surfaces `db_active`, `builtin_default`, `legacy_fallback`, or `orphaned`.
- **Production Stub Lock:** Live `/execute` hard-enforces `allowStubs = false` (rejects with `Fail` if a subflow stub would be relied on); `/flows/live` & Studio loudly flag any `SubflowStateNode.stub.enabled === true`.
- **Catalog Skew & Subflow Blast Radius:** `/flows/live` flags `CATALOG_VERSION_MISMATCH` when `doc.factCatalogVersion !== catalog.version`. Before activating/rolling back, `findDependentFlows` lists all parent flows (pinned and unpinned) referencing the target flow, and immutable versions referenced by active parents cannot be archived/deleted.
- **Stateful Multi-Step Support:** Simulator & Live Viewer support `StepStateNode` flows (`currentState` + `event` inputs and `waiting_for_event` state highlighting).

### Non-Technical / Operations Persona
- **Counterfactual "Why Didn't Higher Rule Match?":** Explain Decision renders both the winning path AND evaluated-and-failed higher-priority rules/rows (`RowTrace` / `LeafTrace`) with the exact failing predicate highlighted (`Expected <= 15, Actual: 18`) using human labels & enum labels.
- **Entity Search & Outcome/Fact Search:** Optional host `searchEntities(query)` callback lets Ops look up cases by name/email/code without raw IDs; `/flows/live` indexes flows by name, `ownerTeam`, outcomes/exit ports, facts used, and code bindings.
- **Plain-English Rules + Disabled Rule Visibility:** `explainLogicDocument` uses `FactCatalog` labels/enum labels + readable relative dates and explicitly badges any rule with `enabled: false` (`DISABLED`) rather than hiding it.
- **Business Data Dictionary Tab:** Built-in searchable tab in `<LogicLiveViewer />` showing every fact's business label, description, allowed values, sensitivity (`PII`/`Secret`), and source table.
- **Scope Clarity:** Host-provided `runtimeScopes` (`[{ scopeId, label, mode }]`) surfaces global vs segment/cohort/tenant activation without coupling `declarative-logic-flow` to host domain tables.

### Product Manager Persona
- **No Silent Live Mutations & Stale-Draft Guard:** `saveDraft` never alters `activeVersion`; every draft stores `baseVersion`, and Studio blocks blind publish when `baseVersion !== activeVersion` (`Draft Behind Live`).
- **PM-Readable Coverage Gaps & Overlaps:** Translates `StaticDiagnostic.gapSuggestion` and unreachable-rule diagnostics into plain-English edge cases right in `/flows/live` and pre-publish Studio checks.
- **Shadow Parity Readiness:** Flows in `shadow` mode surface `shadowParitySummary` (`comparedCount`, `matchRatePct`, `lastMismatchAt`) beside the `shadow → active` transition.
- **Fork & Clone Workflows:** Supports `forkDraftFromVersion(flowId, version)` to branch a draft from any historical immutable version, plus cloning a flow into a new `flowId`.
- **Ownership & Metadata:** Flow metadata includes `ownerTeam`, `owners`, and `tags` for clear operational accountability.

### Stakeholder / Audit / Compliance Persona
- **Cryptographic Verification & Execution Receipts:** `/flows/live` displays `activeVersion`, `logicHash`, `lastActivatedAt`, `lastActivatedBy`, and optional `logic_flow_executions` receipts (`traceId`, `version`, `logicHash`, `redactedSnapshotHash`, `spans`, `cause`, `exitPort`, `outcome`) for point-in-time proof (*"What rule & inputs decided Case X on Nov 15?"*).
- **Immutable History & Audit Trail:** Published versions are immutable; `save_draft`, `publish`, `activate`, `rollback`, `mode_change`, and `bundle_import` append `(actor, from_version, to_version, logic_hash, reason, created_at)`.
- **Cross-Environment Signed Promotion Bundle:** Export/Import a self-contained JSON bundle (`LogicDocument` + `logicHash` + `conformanceVectors` + `factCatalogVersion`) verified via SHA-256 (`computedHash === bundle.logicHash`) for Dev → Staging → Prod promotion.
- **PII-Safe Export:** Markdown/Mermaid spec exports and `#pako:` share links exclude all runtime snapshots.

---

## 4. Core Non-Negotiables (12 Enforced Invariants)

1. **Zero Host Coupling:** `declarative-logic-flow` never imports or references host schemas, routers, or frameworks (`admissions`, `global_settings`, `cohorts`, `trpc`, etc.) and adds zero observability npm dependencies.
2. **Drafts Never Execute as Live Traffic:** Production `/execute` resolves `activeVersion` only; drafts execute solely via explicit `/dry-run` with `target: "draft"`.
3. **Production Stub Lock:** Live `/execute` strictly enforces `allowStubs = false`; test stubs cannot run on production endpoints.
4. **Immutable Published Versions:** Once published in `logic_flow_versions`, `document_json` and `logic_hash` are immutable and cannot be deleted while referenced by an active parent flow.
5. **Mandatory Static Verification on Publish, Activation & Rollback:** `publishVersion` and `activateVersion` (including rollbacks) run `analyzeLogicDocument(doc, catalog, resolvedSubflows)` and block on any error diagnostic.
6. **Mandatory Reason & Actor on State Transitions:** `activateVersion`, rollback, `setRuntimeMode`, and `importBundle` reject empty `actor` or empty `reason`.
7. **Optimistic Concurrency Control:** `saveDraft` enforces `expectedDraftHash`; `activateVersion` enforces `expectedActiveVersion` (throwing `VersionConflictError`).
8. **Stale-Draft Clobber Guard:** `publishVersion` rejects when `draft.baseVersion !== activeVersion` unless `allowStaleBase: true` is explicitly passed.
9. **Dynamic Runner Synchronization:** `activateVersion` immediately invalidates the local runner cache and multi-instance caches converge within `cacheTtlMs`.
10. **Code-vs-DB Honesty:** `/flows/live` reconciles stored flows against boot `FlowBindingManifest[]` and flags unwired, fallback-only, or catalog-skewed flows.
11. **PII & Secret Isolation (`Redacted<T>`):** Facts marked `pii` or `secret` never appear unmasked in logs, `LogicSpan`s, `LogicCause`s, execution receipts, or `#pako:` share links.
12. **Deterministic Idempotency & Bounded Timeouts:** Phase 1/3 calls run under configured `timeoutMs` with structured `LogicCause`, and emitted `DeclarativeEffect`s carry deterministic `idempotencyKey`s.

---

## 5. Standard Storage Schema (`declarative-logic-flow/mysql`)

Configurable `tablePrefix` (default `logic_flow_`):

1. **`${prefix}flows`**: `flow_id (PK)`, `name`, `domain`, `description`, `owner_team`, `tags_json`, `active_version`, `draft_doc (JSON)`, `draft_base_version`, `draft_hash`, `draft_updated_at`, `draft_updated_by`, `runtime_mode ('active'|'shadow'|'off')`, `bindings_json (JSON)`, `last_activated_at`, `last_activated_by`, `created_at`, `updated_at`.
2. **`${prefix}versions`**: `(flow_id, version) (PK)`, `logic_hash`, `document_json (JSON)`, `changelog`, `parity_status ('unverified'|'passed'|'failed')`, `parity_summary_json (JSON)`, `created_by`, `created_at`. *(Immutable.)*
3. **`${prefix}audit`**: `id (AI PK)`, `flow_id`, `action`, `from_version`, `to_version`, `logic_hash`, `actor`, `reason`, `created_at`.
4. **`${prefix}executions`** *(Execution Receipts — optional/enabled via `ExecutionAuditStore`)*: `trace_id (PK)`, `flow_id`, `version`, `logic_hash`, `mode ('active'|'shadow'|'dry_run')`, `entity_ids_json (JSON)`, `redacted_snapshot_json (JSON)`, `exit_port`, `outcome_json (JSON)`, `shadow_match (TINYINT NULL)`, `cause_json (JSON NULL)`, `spans_json (JSON)`, `duration_ms`, `executed_at`.

---

## 6. Connector HTTP Surface (`createFetchHandler` / `createExpressRouter`)

| Method & Path | Purpose |
| :--- | :--- |
| `GET /catalog` | Returns host `FactCatalog` metadata (labels, enum options, `sensitivity`/`pii`, source info) |
| `GET /metrics` | Returns `LogicMetrics` snapshot (`?format=json\|prometheus`) |
| `GET /flows/live` | Reconciled live flows (`activeVersion`, `runtimeMode`, `bindingStatus`, `bindings`, `runtimeScopes`, `draftBehindActive`, `catalogSkew`, `hasActiveStubs`, `ownerTeam`, `shadowParitySummary`) |
| `GET /flows/:id` | Fetch `active` (default), `draft`, or `version` + diagnostics (including plain-English coverage gaps) + Mermaid + `explainLogicDocument` |
| `GET /flows/:id/versions` | Immutable version history (`vN`, `logicHash`, `changelog`, `parityStatus`, `isActive`) |
| `GET /flows/:id/audit` | Append-only audit timeline |
| `GET /flows/:id/executions` | Recent redacted execution receipts (`traceId`, `spans`, `cause`, `shadowMatch`, counterfactual trace) |
| `GET /flows/:id/dependents` | Parent flows referencing `:id` as a subflow (blast radius) |
| `GET /flows/:id/export-bundle` | Signed promotion bundle (`LogicDocument` + `logicHash` + `conformanceVectors` + `factCatalogVersion`) |
| `POST /flows/import-bundle` | Verify SHA-256 `logicHash`, run analyzer, and create draft/version with audit entry |
| `PUT /flows/:id/draft` | Save draft (`expectedDraftHash` optimistic lock) |
| `POST /flows/:id/fork` | Fork a new draft from any historical `vN` (or clone to a new `flowId`) |
| `POST /flows/:id/publish` | Freeze draft into immutable `vN` (analyzer gate + stale-base guard) |
| `POST /flows/:id/activate` | Switch `activeVersion` / rollback (`actor`, `reason`, analyzer + blast-radius check, cache invalidation) |
| `POST /flows/:id/mode` | Switch `runtimeMode` (`active` / `shadow` / `off`) with mandatory `actor` + `reason` |
| `POST /flows/:id/dry-run` | Evaluate `active`, `draft`, `vN`, or inline `document` (supports `currentState` + `event` + `entityIds` + optional `searchEntities`) |
| `POST /flows/:id/execute` | Execute live `activeVersion` (`allowStubs: false`, accepts incoming `traceparent`/`traceId`, emits `LogicSpan` + `LogicCause` + `Metrics`) |
| `GET /flows/:id/qa-pack` | Export QA pack for `active` or specified version |

---

## 7. MVP vs Phase 2 Boundary

- **Core Ground of Truth (MVP — Next Implementation Scope):**
  - Effect-inspired zero-dep observability (`src/core/observability.ts`: `LogicSpan`, `LogicLogger` + `annotateLogs`/`withLogSpan`/`spanEventLogger`, `Redacted<T>`, `LogicCause`, `LogicMetrics`, `GET /metrics`).
  - `VersionedStorageAdapter` + `ExecutionAuditStore` across `MemoryStorageAdapter`, `FileStorageAdapter`, and `MySqlStorageAdapter` (standard 4-table schema).
  - `explainLogicDocument` (with disabled/stub flags & gap plain-English summaries), `diffLogicDocuments`, `FactDef.sensitivity`/`pii`.
  - `createDynamicLogicRunner` (TTL cache + instant invalidation, `timeoutMs`, `allowStubs: false`, `idempotencyKey`, `traceparent`) + `FlowBindingManifest` + full HTTP connector routes (including bundle export/import & fork).
  - `<LogicLiveViewer />` (4-tier capability props, plain-English rules, counterfactual Explain Decision + Waterfall trace, stateful `currentState`/`event` simulation, Data Dictionary tab, audit/executions, PII-safe export) + `<VersionHistoryPanel />` in `declarative-logic-flow/react`.
  - End-to-end proof in `repos/logic-flow-demo` (`127.0.0.1:3308`).
- **Phase 2 Extension Hooks (Interfaces Reserved, Optional Host Wiring):**
  - Enforced per-flow `approvalPolicy: "peer_review"` workflow UI (multi-step review queue).
  - Batch Impact Preview (`POST /flows/:id/impact-preview`) across large historical sample batches.
  - Scheduled `effectiveFrom` future activation cron/worker.
