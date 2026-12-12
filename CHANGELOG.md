# Changelog

All notable changes to `declarative-logic-flow` are documented in this file.
Future releases are managed via [Changesets](https://github.com/changesets/changesets).

## 0.2.6

- **Outcome Promotion Chains & Pattern-Aware Studio:** Added outcome chain modeling, analysis, coverage, and Studio visual editors/lenses (`OutcomeChainEditor`, `OutcomeChainMatrix`, `OutcomeChainSankey`, `OutcomeChainVisualizer`, `PatternCreationPicker`, `PatternViewBar`).

## 0.2.5

- **Studio Persona Review & Plain-Language Explanations:** Added plain-language rule descriptions, semantic flow diffs (`computeSemanticFlowDiff`), and rule-scenario synthesis (`synthesizeRuleCoverageScenarios`, `buildRuleCoverageMatrix`).

## 0.2.4

- **Studio UX Explanations:** Enhanced Studio explanation views, diagnostics, and trace inspection.

## 0.2.3

- **Studio Release:** Studio layout, playground, and rule matrix refinements.

## 0.2.2

- **Studio Release:** Initial Studio 0.2.2 visual editing improvements.

## 0.2.0

- **Computed Deadlines & Standalone Studio:** Added `dateAdd`, `nextWeekday`, `dateBoundary`, `coalesce`, `offsetPolicy` (`preserve`, `ignore`, `dayjs`), and the standalone `logic-flow studio` CLI.

## 0.1.1

- **Security & Bounds Hardening:**
  - Enforced RE2JS regex limits (512 code units, 128 counted-repeat expansion, 64 Ki-code-unit inputs).
  - Bounded share links (512 KiB encoded, 2 MiB decoded) and document validation (64 nesting levels, 50,000 values).
  - Required `authenticate` guard for network connector routes and bearer token verifier (`logic_flow_read` / `logic_flow_write`) for MCP HTTP by default.

## 0.1.0

- Initial release of `declarative-logic-flow` (`core`, `schema`, `contract`, `mysql`, `connector`, `qa`, `react`, `mcp`, and `logic-flow` CLI).
