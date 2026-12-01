import type {
  ClockInput,
  ConformanceVector,
  EvaluationResult,
  ExecutionTrace,
  LogicDocument,
} from "../core/types";

export type BulkGenerationStrategy =
  | "cartesian"
  | "pairwise"
  | "fuzz"
  | "dateBoundaries"
  | "hybrid";

export interface DomainConstraint {
  id: string;
  description?: string;
  /** Keep generated input only when predicate returns true. */
  predicate: (facts: Readonly<Record<string, unknown>>) => boolean;
}

export interface BulkGeneratorOptions {
  strategy?: BulkGenerationStrategy;
  /** Bound synthesis for untrusted documents and network requests. */
  bounded?: boolean;
  cartesianLimit?: number;
  fuzzSeed?: number;
  fuzzCount?: number;
  anchorClock?: ClockInput;
  constraints?: readonly DomainConstraint[];
  /** Custom fact value overrides for specific fact IDs. */
  domainOverrides?: Readonly<Record<string, readonly unknown[]>>;
}

export class BulkGenerationLimitError extends RangeError {}

export interface GeneratedTestCase {
  id: string;
  source: "cartesian" | "pairwise" | "fuzz" | "dateBoundary" | "astSeed";
  description: string;
  snapshot: {
    db: Record<string, unknown>;
    req: Record<string, unknown>;
  };
  clock: ClockInput;
}

export interface CoverageReport {
  totalRuns: number;
  stateHits: Record<string, number>;
  edgeHits: Record<string, number>;
  rowHits: Record<string, number>;
  rowNearMisses: Record<string, number>;
  exitPortHits: Record<string, number>;
  deadStates: string[];
  deadRows: string[];
}

export interface BulkRunResult {
  cases: Array<{
    testCase: GeneratedTestCase;
    result: EvaluationResult;
  }>;
  coverage: CoverageReport;
}

export interface ParityCheckMismatch {
  vectorId: string;
  tierA: string;
  tierB: string;
  diffs: string[];
}

export interface ParityCheckReport {
  ok: boolean;
  logicHash: string;
  checkedCount: number;
  mismatches: ParityCheckMismatch[];
}

export interface ContractRunnerTier {
  name: string;
  evaluate: (
    vector: ConformanceVector,
    doc: LogicDocument,
  ) => Promise<EvaluationResult>;
}

export type { ClockInput, ConformanceVector, EvaluationResult, ExecutionTrace };
