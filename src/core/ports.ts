import type { FactCatalog, FactSourceDef } from "./catalog";
import type {
  LogicCause,
  LogicRunMetadata,
  LogicSpan,
  SpanContext,
} from "./observability";
import type {
  ClockInput,
  DeclarativeEffect,
  EvaluationResult,
  ExecutionTrace,
  LogicDocument,
  StaticDiagnostic,
  SubflowRef,
} from "./types";

/** Snapshot of loaded facts passed into the pure evaluator. */
export interface FactSnapshot {
  db: Record<string, unknown>;
  req: Record<string, unknown>;
  derived?: Record<string, unknown>;
}

/** Result of Phase 1 static AST walk (`extractFactManifest`). */
export interface FactManifest {
  dbFactIds: string[];
  reqFactIds: string[];
  derivedFactIds: string[];
  /** Facts referenced without a registered catalog definition (when checked against a catalog). */
  unknownFactIds: string[];
  subflowRefs: SubflowRef[];
}

/** Batched request passed to a host `FactProvider`. */
export interface FactLoadRequest {
  factIds: readonly string[];
  entityIds: Readonly<Record<string, string | number>>;
  catalog: FactCatalog;
  /** Source definitions grouped for convenience. */
  sources: readonly FactSourceDef[];
  signal?: ExecutionSignal;
  span?: SpanContext;
}

/** Host-provided data loader (MySQL, Postgres, HTTP, or in-memory mock). */
export interface FactProvider {
  loadFacts(request: FactLoadRequest): Promise<Record<string, unknown>>;
}

export interface FlowSummary {
  id: string;
  name: string;
  version: number;
  logicHash: string;
  updatedAt?: string;
}

/** Host persistence port (`global_settings`, SQL table, S3, or local `.flow.json` files). */
export interface StorageAdapter {
  getFlow(
    flowId: string,
    opts?: { version?: string },
  ): Promise<LogicDocument | null>;
  saveFlow(
    doc: LogicDocument,
    opts?: { expectedVersion?: number; author?: string },
  ): Promise<{ version: number; logicHash: string }>;
  listFlows(): Promise<FlowSummary[]>;
}

export type RuntimeMode = "active" | "shadow" | "off";
export type FlowBindingStatus =
  | "db_active"
  | "builtin_default"
  | "legacy_fallback"
  | "orphaned";

export const FLOW_CAPABILITIES = [
  "viewer",
  "debugger",
  "author",
  "releaser",
] as const;
export type FlowCapability = (typeof FLOW_CAPABILITIES)[number];

export function hasFlowCapability(
  granted: FlowCapability,
  required: FlowCapability,
): boolean {
  return (
    FLOW_CAPABILITIES.indexOf(granted) >= FLOW_CAPABILITIES.indexOf(required)
  );
}

export interface FlowPrincipal {
  actor: string;
  capability: FlowCapability;
}

export interface FlowRuntimeScope {
  scopeId: string;
  label: string;
  mode: RuntimeMode;
}

export interface FlowOwnership {
  domain?: string;
  ownerTeam?: string;
  owners?: readonly string[];
  tags?: readonly string[];
}

export interface ShadowParitySummary {
  comparedCount: number;
  matchRatePct: number;
  lastMismatchAt: string | null;
}

export interface FlowBindingManifest extends FlowOwnership {
  flowId: string;
  bindings: readonly string[];
  fallbackBehavior: "builtin" | "legacy" | "fail_closed";
  builtinDocument?: LogicDocument;
  runtimeScopes?: readonly FlowRuntimeScope[];
}

export interface FlowDraftState {
  document: LogicDocument;
  baseVersion: number | null;
  logicHash: string;
  draftHash: string;
  updatedAt: string;
  updatedBy: string;
}

export interface FlowVersionRecord {
  flowId: string;
  version: number;
  logicHash: string;
  document: LogicDocument;
  changelog?: string;
  parityStatus: "unverified" | "passed" | "failed";
  paritySummary?: unknown;
  createdAt: string;
  createdBy: string | null;
}

export interface FlowAuditEntry {
  flowId: string;
  action:
    | "save_draft"
    | "publish"
    | "activate"
    | "rollback"
    | "mode_change"
    | "bundle_import";
  fromVersion: number | null;
  toVersion: number | null;
  logicHash: string | null;
  actor: string;
  reason: string;
  createdAt: string;
}

export interface FlowReleaseState extends FlowOwnership {
  flowId: string;
  name: string;
  description?: string;
  activeVersion: number | null;
  runtimeMode: RuntimeMode;
  draft: FlowDraftState | null;
  lastActivatedAt: string | null;
  lastActivatedBy: string | null;
}

export interface LiveFlowRecord extends Omit<FlowReleaseState, "draft"> {
  logicHash: string | null;
  bindingStatus: FlowBindingStatus;
  bindings: readonly string[];
  runtimeScopes: readonly FlowRuntimeScope[];
  draftBehindActive: boolean;
  catalogSkew: boolean;
  hasActiveStubs: boolean;
  exitPorts: readonly string[];
  factIds: readonly string[];
  shadowParitySummary?: ShadowParitySummary;
}

export interface FlowTransition {
  actor: string;
  reason: string;
}

export interface SaveDraftOptions {
  actor: string;
  reason?: string;
  expectedDraftHash?: string | null;
  expectedActiveVersion?: number | null;
  ownership?: FlowOwnership;
}

export interface PublishVersionOptions {
  actor: string;
  reason?: string;
  changelog?: string;
  allowStaleBase?: boolean;
  activateImmediately?: boolean;
  expectedDraftHash?: string | null;
  parityStatus?: FlowVersionRecord["parityStatus"];
  paritySummary?: unknown;
}

export interface ActivateVersionOptions extends FlowTransition {
  expectedActiveVersion?: number | null;
}

export interface VersionedStorageOptions {
  catalog: FactCatalog;
  subflowResolver?: SubflowResolver;
  promotionSigner?: PromotionSigner;
  requireIndependentReleaser?: boolean;
}

export interface ForkDraftOptions extends SaveDraftOptions {
  targetFlowId?: string;
}

export interface PromotionSigner {
  sign(integrityHash: string): Promise<string>;
  verify(integrityHash: string, signature: string): Promise<boolean>;
}

export interface LogicPromotionBundle {
  schemaVersion: 1;
  document: LogicDocument;
  logicHash: string;
  factCatalogVersion: string;
  conformanceVectors: LogicDocument["contract"]["conformanceVectors"];
  /** SHA-256 of the canonical bundle fields, excluding this digest and signature. */
  integrityHash: string;
  signature: string;
}

export interface ImportBundleOptions extends FlowTransition {
  targetFlowId?: string;
  expectedDraftHash?: string | null;
  publish?: boolean;
}

export type ExecutionMode = "active" | "shadow" | "dry_run";
export interface ExecutionReceipt {
  /** Unique execution identity. Older receipts are keyed by trace ID. */
  executionId?: string;
  traceId: string;
  flowId: string;
  version: number | null;
  logicHash: string;
  mode: ExecutionMode;
  entityIds?: Readonly<Record<string, string | number>>;
  redactedSnapshot?: FactSnapshot;
  redactedSnapshotHash?: string;
  exitPort: string | null;
  outcome?: Readonly<Record<string, unknown>>;
  shadowMatch?: boolean;
  cause?: LogicCause;
  spans: readonly LogicSpan[];
  trace?: ExecutionTrace;
  durationMs: number;
  executedAt: string;
}

export interface ExecutionAuditStore {
  recordExecution(receipt: ExecutionReceipt): Promise<void>;
  listExecutions(
    flowId: string,
    options?: { limit?: number },
  ): Promise<ExecutionReceipt[]>;
}

export function supportsExecutionAuditStore(
  storage: unknown,
): storage is ExecutionAuditStore {
  if (!storage || typeof storage !== "object") return false;
  const candidate = storage as Partial<ExecutionAuditStore>;
  return (
    typeof candidate.recordExecution === "function" &&
    typeof candidate.listExecutions === "function"
  );
}

export interface EntitySearchResult {
  label: string;
  entityIds: Readonly<Record<string, string | number>>;
}

export interface VersionedStorageAdapter extends StorageAdapter {
  getRelease(flowId: string): Promise<FlowReleaseState | null>;
  listReleases(): Promise<FlowReleaseState[]>;
  getVersion(
    flowId: string,
    version: number,
  ): Promise<FlowVersionRecord | null>;
  listVersions(flowId: string): Promise<FlowVersionRecord[]>;
  listAudit(flowId: string): Promise<FlowAuditEntry[]>;
  saveDraft(
    flowId: string,
    document: LogicDocument,
    options: SaveDraftOptions,
  ): Promise<FlowDraftState>;
  publishVersion(
    flowId: string,
    options: PublishVersionOptions,
  ): Promise<FlowVersionRecord>;
  activateVersion(
    flowId: string,
    version: number,
    options: ActivateVersionOptions,
  ): Promise<FlowVersionRecord>;
  setRuntimeMode(
    flowId: string,
    mode: RuntimeMode,
    options: FlowTransition,
  ): Promise<FlowReleaseState>;
  forkDraftFromVersion(
    flowId: string,
    version: number,
    options: ForkDraftOptions,
  ): Promise<FlowDraftState>;
  exportBundle(flowId: string, version?: number): Promise<LogicPromotionBundle>;
  importBundle(
    bundle: LogicPromotionBundle,
    options: ImportBundleOptions,
  ): Promise<{ draft: FlowDraftState; version?: FlowVersionRecord }>;
  onRuntimeChange?(listener: (flowId: string) => void): () => void;
}

export class VersionConflictError extends Error {
  override name = "VersionConflictError";
}

export class FlowNotFoundError extends Error {
  override name = "FlowNotFoundError";
}

export class FlowVerificationError extends Error {
  override name = "FlowVerificationError";

  constructor(readonly diagnostics: readonly StaticDiagnostic[]) {
    super("Flow failed static verification");
  }
}

export function supportsVersionedStorage(
  storage: StorageAdapter | undefined,
): storage is VersionedStorageAdapter {
  return (
    storage !== undefined &&
    typeof (storage as Partial<VersionedStorageAdapter>).publishVersion ===
      "function"
  );
}

/** Resolves referenced child subflows during runner execution or static verification. */
export interface SubflowResolver {
  resolveSubflow(ref: SubflowRef): Promise<LogicDocument | null>;
}

export interface EffectContext {
  entityIds: Readonly<Record<string, string | number>>;
  outcome: Readonly<Record<string, unknown>>;
  exitPort: string | null;
  trace: ExecutionTrace;
  signal?: ExecutionSignal;
  span?: SpanContext;
}

export interface ExecutionSignal {
  readonly aborted: boolean;
  readonly reason?: unknown;
}

export interface ExecutionPolicy {
  timeoutMs?: { loadFacts?: number; executeEffects?: number };
  onTimeout?: "fail_closed" | "fallback";
  effectPolicy?: "fail_fast" | "continue_and_report";
}

/** Executes declarative `effects[]` emitted by Phase 2 pure evaluation. */
export interface EffectExecutor {
  execute(
    effects: readonly DeclarativeEffect[],
    context: EffectContext,
  ): Promise<void>;
}

export interface LogicRunnerExecuteInput {
  entityIds?: Readonly<Record<string, string | number>>;
  req?: Readonly<Record<string, unknown>>;
  clock?: ClockInput;
  currentState?: string;
  event?: string;
  /** Skip Phase 3 side effects (returns pure decision + trace only). */
  dryRun?: boolean;
  /** Override DB fact loading with a direct snapshot (used in 3-tier parity tests). */
  overrideDbSnapshot?: Readonly<Record<string, unknown>>;
  allowStubs?: boolean;
  traceparent?: string;
  traceId?: string;
  /** Stable host request key for retries across different traces. */
  idempotencyKey?: string;
  /** Require a stable key before dispatching effects. */
  requireEffectIdempotencyKey?: boolean;
  requestId?: string;
  actor?: string;
}

export interface LogicRunner {
  readonly document: LogicDocument;
  readonly diagnostics: readonly StaticDiagnostic[];
  execute(input: LogicRunnerExecuteInput): Promise<EvaluationResult>;
  /** Connectors may return correlated telemetry alongside the pure evaluation. */
  executeInstrumented?(
    input: LogicRunnerExecuteInput,
  ): Promise<EvaluationResult & LogicRunMetadata>;
}
