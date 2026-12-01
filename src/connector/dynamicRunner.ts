import { computeLogicHash } from "../core/canonical";
import { extractFactManifest } from "../core/manifest";
import { LogicMetrics } from "../core/observability";
import {
  type ExecutionAuditStore,
  type ExecutionReceipt,
  type FlowBindingManifest,
  FlowNotFoundError,
  type LiveFlowRecord,
  type LogicRunnerExecuteInput,
  type SubflowResolver,
  type VersionedStorageAdapter,
} from "../core/ports";
import type { EvaluationResult, LogicDocument } from "../core/types";
import { type CreateLogicRunnerOptions, createLogicRunner } from "./runner";
import { assertSafeFlowId } from "./storage";

export interface CreateDynamicLogicRunnerOptions
  extends Omit<CreateLogicRunnerOptions, "document"> {
  storage: VersionedStorageAdapter;
  bindings: readonly FlowBindingManifest[];
  /** Max age of cached release state. Use 0 to resolve every request. */
  cacheTtlMs?: number;
  /** Host-controlled fallback used when a binding declares legacy execution. */
  executeLegacy?: (
    flowId: string,
    input: LogicRunnerExecuteInput,
  ) => Promise<EvaluationResult>;
  /** Optional shadow observation. Its failure cannot override the authoritative result. */
  onShadowResult?: (
    observation: { flowId: string; version: number } & (
      | { result: EvaluationResult }
      | { error: unknown }
    ),
  ) => void | Promise<void>;
}

export interface ResolvedLiveFlow {
  live: RuntimeLiveFlowRecord;
  /** Declarative document actually selected for live execution, when available. */
  document: LogicDocument | null;
}

export interface RuntimeLiveFlowRecord extends LiveFlowRecord {
  /** Hash of the persisted active version, independent of the effective runtime binding. */
  activeLogicHash: string | null;
}

export interface DynamicLogicRunner {
  readonly metrics?: LogicMetrics;
  resolve(flowId: string): Promise<ResolvedLiveFlow | null>;
  getActiveStatus(flowId: string): Promise<RuntimeLiveFlowRecord | null>;
  listLiveFlows(): Promise<RuntimeLiveFlowRecord[]>;
  execute(
    flowId: string,
    input: LogicRunnerExecuteInput,
  ): Promise<EvaluationResult>;
  dryRun(
    document: LogicDocument,
    input: LogicRunnerExecuteInput,
  ): Promise<EvaluationResult>;
  invalidate(flowId?: string): void;
  dispose(): void;
}

export class LegacyEffectIdempotencyKeyRequiredError extends Error {}

interface RuntimeSelection extends ResolvedLiveFlow {
  shadowDocument: LogicDocument | null;
}

export function createStorageSubflowResolver(
  storage: VersionedStorageAdapter,
  fallback?: SubflowResolver,
): SubflowResolver {
  return {
    async resolveSubflow(ref) {
      const version =
        ref.version === undefined || ref.version === "latest"
          ? (await storage.getRelease(ref.flowId))?.activeVersion
          : /^v?[1-9]\d*$/.test(ref.version)
            ? Number(ref.version.replace(/^v/, ""))
            : undefined;
      const stored =
        version == null || !Number.isSafeInteger(version)
          ? null
          : await storage.getVersion(ref.flowId, version);
      return stored?.document ?? (await fallback?.resolveSubflow(ref)) ?? null;
    },
  };
}

export function createDynamicLogicRunner(
  config: CreateDynamicLogicRunnerOptions,
): DynamicLogicRunner {
  const options = { ...config, metrics: config.metrics ?? new LogicMetrics() };
  const { storage } = options;
  const ttlMs = options.cacheTtlMs ?? 5_000;
  if (!Number.isFinite(ttlMs) || ttlMs < 0)
    throw new RangeError("cacheTtlMs must be finite and nonnegative");

  const bindings = new Map<string, FlowBindingManifest>();
  for (const binding of options.bindings) {
    assertSafeFlowId(binding.flowId);
    if (bindings.has(binding.flowId))
      throw new Error(`Duplicate binding for flow "${binding.flowId}"`);
    if (binding.fallbackBehavior === "builtin") {
      const doc = binding.builtinDocument;
      if (
        !doc ||
        doc.id !== binding.flowId ||
        computeLogicHash(doc.logic) !== doc.contract.logicHash
      ) {
        throw new Error(
          `Invalid builtin document for flow "${binding.flowId}"`,
        );
      }
    }
    bindings.set(binding.flowId, structuredClone(binding));
  }

  const subflowResolver = createStorageSubflowResolver(
    storage,
    options.subflowResolver,
  );
  const shadowStats = new Map<
    string,
    { comparedCount: number; matches: number; lastMismatchAt: string | null }
  >();
  const cache = new Map<
    string,
    { expiresAt: number; selection: Promise<RuntimeSelection | null> }
  >();
  function invalidate(flowId?: string): void {
    if (flowId === undefined) cache.clear();
    else cache.delete(flowId);
  }
  const unsubscribe = storage.onRuntimeChange?.(invalidate);

  async function load(flowId: string): Promise<RuntimeSelection | null> {
    const binding = bindings.get(flowId);
    const release = await storage.getRelease(flowId);
    if (!binding && !release) return null;

    const activeVersion = release?.activeVersion ?? null;
    const runtimeMode = release?.runtimeMode ?? "off";
    const bound = (binding?.bindings.length ?? 0) > 0;
    const published =
      activeVersion !== null
        ? await storage.getVersion(flowId, activeVersion)
        : null;
    const builtin =
      bound && binding?.fallbackBehavior === "builtin"
        ? binding.builtinDocument
        : undefined;
    const legacy =
      bound &&
      binding?.fallbackBehavior === "legacy" &&
      options.executeLegacy !== undefined;
    const activeDocument =
      bound && runtimeMode === "active" ? published?.document : undefined;
    const document = activeDocument ?? builtin ?? null;

    return {
      live: {
        flowId,
        name: release?.name ?? document?.name ?? flowId,
        domain: release?.domain ?? binding?.domain,
        description: release?.description ?? document?.description,
        activeVersion,
        runtimeMode,
        lastActivatedAt: release?.lastActivatedAt ?? null,
        lastActivatedBy: release?.lastActivatedBy ?? null,
        logicHash: document?.contract.logicHash ?? null,
        activeLogicHash: published?.logicHash ?? null,
        bindingStatus: activeDocument
          ? "db_active"
          : builtin
            ? "builtin_default"
            : legacy
              ? "legacy_fallback"
              : "orphaned",
        bindings: binding?.bindings ?? [],
        runtimeScopes: binding?.runtimeScopes ?? [],
        draftBehindActive:
          release?.draft != null && release.draft.baseVersion !== activeVersion,
        catalogSkew:
          document != null &&
          document.factCatalogVersion !== options.catalog.version,
        hasActiveStubs:
          document != null &&
          Object.values(document.logic.states).some(
            (state) => state.kind === "subflow" && state.stub?.enabled === true,
          ),
        exitPorts: document ? Object.keys(document.interface.exitPorts) : [],
        factIds: document
          ? [
              ...extractFactManifest(document, options.catalog).dbFactIds,
              ...extractFactManifest(document, options.catalog).reqFactIds,
            ]
          : [],
        ownerTeam: release?.ownerTeam ?? binding?.ownerTeam,
        owners: release?.owners ?? binding?.owners,
        tags: release?.tags ?? binding?.tags,
      },
      document,
      shadowDocument:
        bound && runtimeMode === "shadow"
          ? (published?.document ?? null)
          : null,
    };
  }

  function select(flowId: string): Promise<RuntimeSelection | null> {
    assertSafeFlowId(flowId);
    const now = Date.now();
    const existing = cache.get(flowId);
    if (existing && existing.expiresAt > now) return existing.selection;
    const selection = load(flowId);
    if (ttlMs === 0) return selection;
    const entry = { expiresAt: now + ttlMs, selection };
    cache.set(flowId, entry);
    void selection.then(
      (runtime) => {
        if (!runtime && cache.get(flowId) === entry) cache.delete(flowId);
      },
      () => {
        if (cache.get(flowId) === entry) cache.delete(flowId);
      },
    );
    return selection;
  }

  function executeDocument(
    document: LogicDocument,
    input: LogicRunnerExecuteInput,
    executionMode?: "active" | "shadow" | "dry_run",
    executionAuditStore = options.executionAuditStore,
  ) {
    return createLogicRunner({
      ...options,
      subflowResolver,
      document,
      executionMode,
      executionAuditStore,
    }).execute(input);
  }

  function executeLegacy(flowId: string, input: LogicRunnerExecuteInput) {
    if (input.requireEffectIdempotencyKey && !input.idempotencyKey)
      throw new LegacyEffectIdempotencyKeyRequiredError(
        "Legacy live execution requires an idempotency key",
      );
    return options.executeLegacy?.(flowId, input) ?? null;
  }

  function withShadowSummary(
    live: RuntimeLiveFlowRecord,
  ): RuntimeLiveFlowRecord {
    const stats = shadowStats.get(`${live.flowId}:${live.activeVersion}`);
    return structuredClone({
      ...live,
      shadowParitySummary: stats && {
        comparedCount: stats.comparedCount,
        matchRatePct: (100 * stats.matches) / stats.comparedCount,
        lastMismatchAt: stats.lastMismatchAt,
      },
    });
  }

  return {
    metrics: options.metrics,
    async resolve(flowId) {
      const selection = await select(flowId);
      if (!selection) return null;
      return {
        live: withShadowSummary(selection.live),
        document: structuredClone(selection.document),
      };
    },
    async getActiveStatus(flowId) {
      const selection = await select(flowId);
      return selection ? withShadowSummary(selection.live) : null;
    },
    async listLiveFlows() {
      const releases = await storage.listReleases();
      const ids = [
        ...new Set([
          ...bindings.keys(),
          ...releases.map((release) => release.flowId),
        ]),
      ].sort();
      const selections = await Promise.all(ids.map(select));
      return selections.flatMap((selection) =>
        selection ? [withShadowSummary(selection.live)] : [],
      );
    },
    async execute(flowId, input) {
      const selection = await select(flowId);
      if (!selection)
        throw new FlowNotFoundError(`Flow "${flowId}" was not found`);

      let result = selection.document
        ? await executeDocument(selection.document, input)
        : selection.live.bindingStatus === "legacy_fallback" &&
            !input.dryRun &&
            options.executeLegacy
          ? await executeLegacy(flowId, input)
          : null;
      if (!result)
        throw new FlowNotFoundError(
          `Flow "${flowId}" has no executable declarative binding`,
        );
      if (
        !input.dryRun &&
        result.cause?.kind === "Timeout" &&
        result.cause.phase === "loadFacts" &&
        options.executionPolicy?.onTimeout === "fallback" &&
        options.executeLegacy
      ) {
        result = (await executeLegacy(flowId, input)) ?? result;
      }

      const version = selection.live.activeVersion;
      const shadowDocument = selection.shadowDocument;
      if (!input.dryRun && shadowDocument && version !== null) {
        let shadowReceipt: ExecutionReceipt | undefined;
        const receiptStore = options.executionAuditStore;
        const shadowAudit: ExecutionAuditStore | undefined = receiptStore && {
          recordExecution: async (receipt) => {
            shadowReceipt = receipt;
          },
          listExecutions: (...args) => receiptStore.listExecutions(...args),
        };
        // Reuse the authoritative clock so both evaluations see the same instant.
        const observation = await Promise.resolve()
          .then(() =>
            executeDocument(
              shadowDocument,
              {
                ...input,
                clock: result.trace.clock,
                dryRun: true,
                allowStubs: false,
                traceId: undefined,
                traceparent: undefined,
                requestId: input.requestId ?? result.observability?.traceId,
              },
              "shadow",
              shadowAudit,
            ),
          )
          .then(
            (shadowResult) => ({ result: shadowResult }),
            (error: unknown) => ({ error }),
          );
        if ("result" in observation && observation.result) {
          const comparable = (r: EvaluationResult) =>
            JSON.stringify({
              status: r.status,
              exitPort: r.exitPort,
              outcome: r.outcome,
              effects: r.effects.map(
                ({ idempotencyKey: _key, ...effect }) => effect,
              ),
            });
          const match = comparable(result) === comparable(observation.result);
          if (shadowReceipt && options.executionAuditStore) {
            try {
              await options.executionAuditStore.recordExecution({
                ...shadowReceipt,
                shadowMatch: match,
              });
            } catch {
              /* Audit failure must not override the decision. */
            }
          }
          const statsKey = `${flowId}:${version}`;
          const stats = shadowStats.get(statsKey) ?? {
            comparedCount: 0,
            matches: 0,
            lastMismatchAt: null,
          };
          stats.comparedCount++;
          if (match) stats.matches++;
          else {
            stats.lastMismatchAt = new Date().toISOString();
            options.metrics
              ?.counter("logic_flow_shadow_mismatch_total")
              .increment({ flowId, version: String(version), mode: "shadow" });
          }
          shadowStats.set(statsKey, stats);
        }
        try {
          await options.onShadowResult?.({ flowId, version, ...observation });
        } catch {
          // A telemetry failure cannot change the decision returned to the host.
        }
      }
      return result;
    },
    dryRun(document, input) {
      return executeDocument(document, { ...input, dryRun: true });
    },
    invalidate,
    dispose() {
      unsubscribe?.();
      invalidate();
    },
  };
}
