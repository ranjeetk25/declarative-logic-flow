import * as fc from "fast-check";
import type { FactCatalog } from "../core/catalog";
import { evaluateFlow } from "../core/evaluator";
import type {
  ClockInput,
  EvaluationInput,
  EvaluationResult,
  ExecutionTrace,
  LogicDocument,
} from "../core/types";
import { buildCatalogSnapshotArbitrary } from "./generators";

export interface ParityContext {
  readonly clock: Readonly<ClockInput>;
}

type ParityFunction<Input, Output> = (
  input: Input,
  context: ParityContext,
) => Output | PromiseLike<Output>;

export type ParityComparator<Input, Reference, Candidate> = (
  reference: Reference,
  candidate: Candidate,
  input: Input,
  context: ParityContext,
) => boolean | PromiseLike<boolean>;

export interface FunctionParityOptions<Input, Reference, Candidate> {
  arbitrary: fc.Arbitrary<Input>;
  clock: ClockInput;
  reference: ParityFunction<Input, Reference>;
  candidate: ParityFunction<Input, Candidate>;
  /** Defaults to comparing primitives, arrays, plain records and Date values. */
  compare?: ParityComparator<Input, Reference, Candidate>;
  /** Each returned ID is counted at most once per input, through the first mismatch. */
  ruleIds?: (candidate: Candidate) => Iterable<string>;
  numRuns?: number;
  seed?: number;
  /** Replay a failure with the seed and path from its report. */
  path?: string;
}

export type ParityObservation<Output> =
  | { ok: true; value: Output }
  | { ok: false; error: unknown };

export interface FunctionParityReport<Input, Reference, Candidate> {
  ok: boolean;
  seed: number;
  path: string | null;
  numRuns: number;
  numShrinks: number;
  ruleHits: Record<string, number>;
  counterexample: {
    input: Input;
    reference: ParityObservation<Reference>;
    candidate: ParityObservation<Candidate>;
    comparisonError?: unknown;
  } | null;
}

function equalValues(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  ) {
    return false;
  }
  if (a instanceof Date || b instanceof Date) {
    return (
      a instanceof Date &&
      b instanceof Date &&
      Object.is(a.getTime(), b.getTime())
    );
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false;
  } else {
    const prototypeA = Object.getPrototypeOf(a);
    const prototypeB = Object.getPrototypeOf(b);
    if (
      (prototypeA !== Object.prototype && prototypeA !== null) ||
      (prototypeB !== Object.prototype && prototypeB !== null)
    )
      return false;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) => Object.hasOwn(right, key) && equalValues(left[key], right[key]),
    )
  );
}

async function observe<Input, Output>(
  run: ParityFunction<Input, Output>,
  input: Input,
  context: ParityContext,
): Promise<ParityObservation<Output>> {
  try {
    return { ok: true, value: await run(input, context) };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Compare two implementations on the same generated inputs and fixed clock. A thrown value is a mismatch. */
export async function compareParity<Input, Reference, Candidate>(
  options: FunctionParityOptions<Input, Reference, Candidate>,
): Promise<FunctionParityReport<Input, Reference, Candidate>> {
  if (options.path !== undefined && options.seed === undefined) {
    throw new TypeError("Parity replay requires the original seed.");
  }
  if (
    options.numRuns !== undefined &&
    (!Number.isSafeInteger(options.numRuns) || options.numRuns < 1)
  ) {
    throw new RangeError("Parity numRuns must be a positive safe integer.");
  }

  const context: ParityContext = Object.freeze({
    clock: Object.freeze({ ...options.clock }),
  });
  const compare = options.compare ?? equalValues;
  const ruleHits = new Map<string, number>();
  let counterexample: FunctionParityReport<
    Input,
    Reference,
    Candidate
  >["counterexample"] = null;
  const property = fc.asyncProperty(options.arbitrary, async (input) => {
    const reference = await observe(options.reference, input, context);
    const candidate = await observe(options.candidate, input, context);
    const mismatch = { input, reference, candidate };

    try {
      if (!counterexample && candidate.ok && options.ruleIds) {
        for (const id of new Set(options.ruleIds(candidate.value))) {
          ruleHits.set(id, (ruleHits.get(id) ?? 0) + 1);
        }
      }
      if (
        reference.ok &&
        candidate.ok &&
        (await compare(reference.value, candidate.value, input, context))
      ) {
        return true;
      }
      counterexample = mismatch;
    } catch (comparisonError) {
      counterexample = { ...mismatch, comparisonError };
    }
    return false;
  });

  const run = await fc.check(property, {
    numRuns: options.numRuns,
    seed: options.seed,
    path: options.path,
  });
  return {
    ok: !run.failed && !run.interrupted,
    seed: run.seed,
    path: run.counterexamplePath,
    numRuns: run.numRuns,
    numShrinks: run.numShrinks,
    ruleHits: Object.fromEntries(ruleHits),
    counterexample,
  };
}

type Snapshot = EvaluationInput["snapshot"];

export interface FlowParityOptions<Reference>
  extends Omit<
    FunctionParityOptions<Snapshot, Reference, EvaluationResult>,
    "candidate" | "arbitrary" | "ruleIds"
  > {
  document: LogicDocument;
  catalog: FactCatalog;
  /** Defaults to a shrinking snapshot generator built from the flow and catalog. */
  arbitrary?: fc.Arbitrary<Snapshot>;
}

function* matchedRuleIds(trace: ExecutionTrace): Iterable<string> {
  for (const step of trace.steps) {
    if (step.matchedRuleId !== undefined) yield step.matchedRuleId;
    if (step.matchedRowIds) yield* step.matchedRowIds;
    if (step.outcomeChainTrace) {
      if (step.outcomeChainTrace.matchedInitialRuleId !== undefined) {
        yield step.outcomeChainTrace.matchedInitialRuleId;
      }
      for (const hop of step.outcomeChainTrace.hops) {
        yield hop.transitionId;
      }
    }
    if (step.subflowTrace) yield* matchedRuleIds(step.subflowTrace);
  }
}

/** Compare a reference function with a flow. By default, compare the reference value with the completed flow's outcome. */
export async function compareFlowParity<Reference>(
  options: FlowParityOptions<Reference>,
): Promise<FunctionParityReport<Snapshot, Reference, EvaluationResult>> {
  const { document, catalog, clock } = options;
  const report = await compareParity({
    ...options,
    arbitrary:
      options.arbitrary ??
      buildCatalogSnapshotArbitrary(document, catalog, { anchorClock: clock }),
    candidate: (snapshot, context) =>
      evaluateFlow(document, { snapshot, clock: context.clock }, catalog),
    compare:
      options.compare ??
      ((reference, candidate) =>
        candidate.status === "completed" &&
        equalValues(reference, candidate.outcome)),
    ruleIds: (candidate) => matchedRuleIds(candidate.trace),
  });
  const ruleHits = new Map<string, number>();
  for (const state of Object.values(document.logic.states)) {
    switch (state.kind) {
      case "branch":
        for (const rule of state.rules) ruleHits.set(rule.id, 0);
        break;
      case "decisionTable":
        for (const row of state.rows) ruleHits.set(row.id, 0);
        break;
      case "step":
        for (const transition of state.transitions)
          ruleHits.set(transition.id, 0);
        break;
      case "outcomeChain":
        for (const rule of state.initialRules) ruleHits.set(rule.id, 0);
        for (const tr of state.transitions) ruleHits.set(tr.id, 0);
        break;
    }
  }
  return {
    ...report,
    ruleHits: { ...Object.fromEntries(ruleHits), ...report.ruleHits },
  };
}
