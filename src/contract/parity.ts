import { canonicalizeJson, computeLogicHash } from "../core/canonical";
import type { FactCatalog } from "../core/catalog";
import { evaluateFlow } from "../core/evaluator";
import type {
  ConformanceVector,
  EvaluationResult,
  ExecutionTrace,
  LogicDocument,
} from "../core/types";
import type {
  ContractRunnerTier,
  ParityCheckMismatch,
  ParityCheckReport,
} from "./types";

function diffExecutionTraces(
  a: ExecutionTrace,
  b: ExecutionTrace,
  prefix: string,
  diffs: string[],
): void {
  if (a.logicHash !== b.logicHash) {
    diffs.push(`${prefix}.logicHash: ${a.logicHash} !== ${b.logicHash}`);
  }

  const visitedA = canonicalizeJson(a.visitedStates);
  const visitedB = canonicalizeJson(b.visitedStates);
  if (visitedA !== visitedB) {
    diffs.push(`${prefix}.visitedStates: ${visitedA} !== ${visitedB}`);
  }

  if (a.steps.length !== b.steps.length) {
    diffs.push(
      `${prefix}.steps.length: ${a.steps.length} !== ${b.steps.length}`,
    );
  }

  const stepCount = Math.min(a.steps.length, b.steps.length);
  for (let i = 0; i < stepCount; i++) {
    const sa = a.steps[i];
    const sb = b.steps[i];
    if (!sa || !sb) continue;
    const stepPrefix = `${prefix}.steps[${i}]`;

    if (sa.stateId !== sb.stateId) {
      diffs.push(`${stepPrefix}.stateId: ${sa.stateId} !== ${sb.stateId}`);
    }
    if (sa.kind !== sb.kind) {
      diffs.push(`${stepPrefix}.kind: ${sa.kind} !== ${sb.kind}`);
    }
    if ((sa.matchedRuleId ?? null) !== (sb.matchedRuleId ?? null)) {
      diffs.push(
        `${stepPrefix}.matchedRuleId: ${String(sa.matchedRuleId ?? null)} !== ${String(sb.matchedRuleId ?? null)}`,
      );
    }

    const rowsA = canonicalizeJson(sa.matchedRowIds ?? null);
    const rowsB = canonicalizeJson(sb.matchedRowIds ?? null);
    if (rowsA !== rowsB) {
      diffs.push(`${stepPrefix}.matchedRowIds: ${rowsA} !== ${rowsB}`);
    }

    if ((sa.nextState ?? null) !== (sb.nextState ?? null)) {
      diffs.push(
        `${stepPrefix}.nextState: ${String(sa.nextState ?? null)} !== ${String(sb.nextState ?? null)}`,
      );
    }

    if (Boolean(sa.usedStub) !== Boolean(sb.usedStub)) {
      diffs.push(
        `${stepPrefix}.usedStub: ${Boolean(sa.usedStub)} !== ${Boolean(sb.usedStub)}`,
      );
    }

    const leavesA = sa.leafTraces ?? [];
    const leavesB = sb.leafTraces ?? [];
    if (leavesA.length !== leavesB.length) {
      diffs.push(
        `${stepPrefix}.leafTraces.length: ${leavesA.length} !== ${leavesB.length}`,
      );
    }
    const leafCount = Math.min(leavesA.length, leavesB.length);
    for (let j = 0; j < leafCount; j++) {
      const la = leavesA[j];
      const lb = leavesB[j];
      if (!la || !lb) continue;
      if (la.fact !== lb.fact) {
        diffs.push(
          `${stepPrefix}.leafTraces[${j}].fact: ${la.fact} !== ${lb.fact}`,
        );
      }
      if (la.op !== lb.op) {
        diffs.push(`${stepPrefix}.leafTraces[${j}].op: ${la.op} !== ${lb.op}`);
      }
      if (la.passed !== lb.passed) {
        diffs.push(
          `${stepPrefix}.leafTraces[${j}].passed: ${la.passed} !== ${lb.passed}`,
        );
      }
    }

    if ((sa.subflowTrace !== undefined) !== (sb.subflowTrace !== undefined)) {
      diffs.push(
        `${stepPrefix}.subflowTrace presence mismatch: ${sa.subflowTrace !== undefined} !== ${sb.subflowTrace !== undefined}`,
      );
    } else if (sa.subflowTrace && sb.subflowTrace) {
      diffExecutionTraces(
        sa.subflowTrace,
        sb.subflowTrace,
        `${stepPrefix}.subflowTrace`,
        diffs,
      );
    }
  }
}

/**
 * Compare two `EvaluationResult` payloads across outputs, effects, derivedValues,
 * and canonical execution traces (including recursive subflow traces and leaf verdicts).
 */
export function diffEvaluationResults(
  a: EvaluationResult,
  b: EvaluationResult,
): string[] {
  const diffs: string[] = [];

  if (a.status !== b.status) {
    diffs.push(`status: ${a.status} !== ${b.status}`);
  }
  if (a.finalState !== b.finalState) {
    diffs.push(`finalState: ${a.finalState} !== ${b.finalState}`);
  }
  if (a.exitPort !== b.exitPort) {
    diffs.push(`exitPort: ${String(a.exitPort)} !== ${String(b.exitPort)}`);
  }

  const outcomeA = canonicalizeJson(a.outcome);
  const outcomeB = canonicalizeJson(b.outcome);
  if (outcomeA !== outcomeB) {
    diffs.push(`outcome: ${outcomeA} !== ${outcomeB}`);
  }

  const effectsA = canonicalizeJson(a.effects);
  const effectsB = canonicalizeJson(b.effects);
  if (effectsA !== effectsB) {
    diffs.push(`effects: ${effectsA} !== ${effectsB}`);
  }

  const derivedA = canonicalizeJson(a.derivedValues);
  const derivedB = canonicalizeJson(b.derivedValues);
  if (derivedA !== derivedB) {
    diffs.push(`derivedValues: ${derivedA} !== ${derivedB}`);
  }

  diffExecutionTraces(a.trace, b.trace, "trace", diffs);
  return diffs;
}

/**
 * Assert strict parity between two `EvaluationResult`s, throwing a descriptive
 * error listing every discrepancy when any mismatch exists.
 */
export function assertTraceParity(
  a: EvaluationResult,
  b: EvaluationResult,
  context?: string,
): void {
  const diffs = diffEvaluationResults(a, b);
  if (diffs.length > 0) {
    const header = context
      ? `Trace parity mismatch (${context}):`
      : "Trace parity mismatch:";
    throw new Error(`${header}\n - ${diffs.join("\n - ")}`);
  }
}

function collectMatchedRuleIds(trace: ExecutionTrace): string[] {
  const ids: string[] = [];
  for (const step of trace.steps) {
    if (step.matchedRuleId !== undefined) {
      ids.push(step.matchedRuleId);
    }
    if (step.matchedRowIds) {
      for (const rowId of step.matchedRowIds) {
        ids.push(rowId);
      }
    }
  }
  return ids;
}

function diffResultAgainstExpected(
  result: EvaluationResult,
  vector: ConformanceVector,
): string[] {
  const diffs: string[] = [];
  const { expected } = vector;

  if (result.status !== expected.status) {
    const errSuffix = result.error ? ` (error: ${result.error})` : "";
    diffs.push(
      `status: expected ${expected.status}, got ${result.status}${errSuffix}`,
    );
  }
  if (result.finalState !== expected.finalState) {
    diffs.push(
      `finalState: expected ${expected.finalState}, got ${result.finalState}`,
    );
  }
  if (result.exitPort !== expected.exitPort) {
    diffs.push(
      `exitPort: expected ${String(expected.exitPort)}, got ${String(result.exitPort)}`,
    );
  }

  const expectedOutcome = canonicalizeJson(expected.outcome);
  const actualOutcome = canonicalizeJson(result.outcome);
  if (actualOutcome !== expectedOutcome) {
    diffs.push(`outcome: expected ${expectedOutcome}, got ${actualOutcome}`);
  }

  if (expected.matchedNodeIds !== undefined) {
    const expectedNodes = canonicalizeJson(expected.matchedNodeIds);
    const actualNodes = canonicalizeJson(result.trace.visitedStates);
    if (actualNodes !== expectedNodes) {
      diffs.push(
        `matchedNodeIds: expected ${expectedNodes}, got ${actualNodes}`,
      );
    }
  }

  if (expected.matchedRuleIds !== undefined) {
    const expectedRules = canonicalizeJson(expected.matchedRuleIds);
    const actualRules = canonicalizeJson(collectMatchedRuleIds(result.trace));
    if (actualRules !== expectedRules) {
      diffs.push(
        `matchedRuleIds: expected ${expectedRules}, got ${actualRules}`,
      );
    }
  }

  return diffs;
}

/**
 * Verify a `LogicDocument`'s `logicHash` and execute every conformance vector
 * using the pure TypeScript `evaluateFlow` reference evaluator.
 */
export function verifyConformanceBundle(
  doc: LogicDocument,
  catalog?: FactCatalog,
): ParityCheckReport {
  const computedHash = computeLogicHash(doc.logic);
  const mismatches: ParityCheckMismatch[] = [];

  if (doc.contract.logicHash !== computedHash) {
    mismatches.push({
      vectorId: "__logicHash__",
      tierA: "document.contract.logicHash",
      tierB: "computedLogicHash",
      diffs: [
        `logicHash mismatch: expected ${computedHash}, got ${doc.contract.logicHash}`,
      ],
    });
  }

  for (const vector of doc.contract.conformanceVectors) {
    const result = evaluateFlow(
      doc,
      {
        snapshot: vector.snapshot,
        clock: vector.clock,
        currentState: vector.currentState,
        event: vector.event,
      },
      catalog,
    );
    const diffs = diffResultAgainstExpected(result, vector);
    if (diffs.length > 0) {
      mismatches.push({
        vectorId: vector.id,
        tierA: "expected",
        tierB: "evaluator",
        diffs,
      });
    }
  }

  return {
    ok: mismatches.length === 0,
    logicHash: computedHash,
    checkedCount: doc.contract.conformanceVectors.length,
    mismatches,
  };
}

/**
 * Run all conformance vectors across multiple runner tiers (e.g. pure TS,
 * host API, MySQL live runner) and verify both expected outcomes and cross-tier parity.
 */
export async function runMultiTierParityCheck(
  doc: LogicDocument,
  tiers: readonly ContractRunnerTier[],
): Promise<ParityCheckReport> {
  const computedHash = computeLogicHash(doc.logic);
  const mismatches: ParityCheckMismatch[] = [];

  if (doc.contract.logicHash !== computedHash) {
    mismatches.push({
      vectorId: "__logicHash__",
      tierA: "document.contract.logicHash",
      tierB: "computedLogicHash",
      diffs: [
        `logicHash mismatch: expected ${computedHash}, got ${doc.contract.logicHash}`,
      ],
    });
  }

  const tier0 = tiers[0];
  if (!tier0) {
    mismatches.push({
      vectorId: "__tiers__",
      tierA: "expected",
      tierB: "tiers",
      diffs: ["At least one ContractRunnerTier is required."],
    });
    return {
      ok: false,
      logicHash: computedHash,
      checkedCount: doc.contract.conformanceVectors.length,
      mismatches,
    };
  }

  for (const vector of doc.contract.conformanceVectors) {
    const evaluated: Array<{
      tier: ContractRunnerTier;
      result?: EvaluationResult;
      error?: string;
    }> = [];
    for (const tier of tiers) {
      try {
        const result = await tier.evaluate(vector, doc);
        evaluated.push({ tier, result });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        evaluated.push({ tier, error: message });
      }
    }

    const baseEntry = evaluated[0];
    if (!baseEntry || baseEntry.result === undefined) {
      mismatches.push({
        vectorId: vector.id,
        tierA: "expected",
        tierB: tier0.name,
        diffs: [
          `Tier "${tier0.name}" failed: ${baseEntry?.error ?? "no result"}`,
        ],
      });
      for (let k = 1; k < evaluated.length; k++) {
        const entryK = evaluated[k];
        if (entryK?.error) {
          mismatches.push({
            vectorId: vector.id,
            tierA: tier0.name,
            tierB: entryK.tier.name,
            diffs: [`Tier "${entryK.tier.name}" failed: ${entryK.error}`],
          });
        }
      }
      continue;
    }

    const expectedDiffs = diffResultAgainstExpected(baseEntry.result, vector);
    if (expectedDiffs.length > 0) {
      mismatches.push({
        vectorId: vector.id,
        tierA: "expected",
        tierB: tier0.name,
        diffs: expectedDiffs,
      });
    }

    for (let k = 1; k < evaluated.length; k++) {
      const entryK = evaluated[k];
      if (!entryK) continue;
      if (entryK.result === undefined) {
        mismatches.push({
          vectorId: vector.id,
          tierA: tier0.name,
          tierB: entryK.tier.name,
          diffs: [
            `Tier "${entryK.tier.name}" failed: ${entryK.error ?? "no result"}`,
          ],
        });
        continue;
      }

      const parityDiffs = diffEvaluationResults(
        baseEntry.result,
        entryK.result,
      );
      if (parityDiffs.length > 0) {
        mismatches.push({
          vectorId: vector.id,
          tierA: tier0.name,
          tierB: entryK.tier.name,
          diffs: parityDiffs,
        });
      }
    }
  }

  return {
    ok: mismatches.length === 0,
    logicHash: computedHash,
    checkedCount: doc.contract.conformanceVectors.length,
    mismatches,
  };
}
