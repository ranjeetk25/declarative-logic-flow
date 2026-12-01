import { randomUUID } from "node:crypto";
import { verifyConformanceBundle } from "../contract";
import { analyzeLogicDocument } from "../core/analyzer";
import { canonicalizeJson, computeLogicHash } from "../core/canonical";
import type { FactCatalog, FactSourceDef } from "../core/catalog";
import { evaluateFlow } from "../core/evaluator";
import { extractFactManifest } from "../core/manifest";
import {
  type LogicCause,
  type LogicLogger,
  type LogicMetrics,
  Redacted,
  type SpanExporter,
  annotateLogs,
  createLogicTrace,
} from "../core/observability";
import type {
  EffectExecutor,
  ExecutionAuditStore,
  ExecutionPolicy,
  FactProvider,
  LogicRunner,
  LogicRunnerExecuteInput,
  SubflowResolver,
} from "../core/ports";
import {
  protectFactSnapshot,
  redactExecutionTrace,
  redactFactSnapshot,
} from "../core/redact";
import { sha256Hex } from "../core/sha256";
import { formatSubflowKey } from "../core/subflow";
import {
  type EvaluationResult,
  type LogicDocument,
  MAX_SUBFLOW_DEPTH,
  type StaticDiagnostic,
  type SubflowRef,
} from "../core/types";
import { FactSnapshotSchema, parseLogicDocument } from "../schema";

export interface CreateLogicRunnerOptions {
  document: LogicDocument;
  catalog: FactCatalog;
  factProvider?: FactProvider;
  subflowResolver?: SubflowResolver;
  effectExecutor?: EffectExecutor;
  verifyContractOnInit?: boolean;
  executionPolicy?: ExecutionPolicy;
  metrics?: LogicMetrics;
  logger?: LogicLogger;
  spanExporter?: SpanExporter;
  executionAuditStore?: ExecutionAuditStore;
  executionMode?: "active" | "shadow" | "dry_run";
}

function isNotImplementedError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith("NOT_IMPLEMENTED");
}

function assertLogicHashMatches(doc: LogicDocument): void {
  const computed = computeLogicHash(doc.logic);
  if (doc.contract.logicHash !== computed) {
    throw new Error(
      `Logic hash mismatch for flow "${doc.id}": document contract specifies "${doc.contract.logicHash}", computed "${computed}".`,
    );
  }
}

function collectSourcesForFacts(
  factIds: readonly string[],
  catalog: FactCatalog,
): FactSourceDef[] {
  const byId = new Map<string, FactSourceDef>();
  for (const factId of factIds) {
    const def = catalog.facts[factId];
    if (!def?.sourceId) continue;
    const source = catalog.sources[def.sourceId];
    if (source) {
      byId.set(source.id, source);
    }
  }
  return [...byId.values()];
}

async function resolveSubflowsRecursively(params: {
  parentDoc: LogicDocument;
  refs: readonly SubflowRef[];
  depth: number;
  ancestorKeys: ReadonlySet<string>;
  ancestorFlowIds: ReadonlySet<string>;
  catalog: FactCatalog;
  subflowResolver?: SubflowResolver;
  resolvedSubflows: Record<string, LogicDocument>;
  dbFactIds: Set<string>;
}): Promise<void> {
  for (const ref of params.refs) {
    const key = formatSubflowKey(ref);
    if (
      params.ancestorKeys.has(key) ||
      (ref.version === undefined && params.ancestorFlowIds.has(ref.flowId))
    ) {
      throw new Error(`Subflow cycle detected involving "${key}".`);
    }

    if (params.depth > MAX_SUBFLOW_DEPTH) {
      throw new Error(
        `Subflow depth limit exceeded: "${key}" at depth ${params.depth} exceeds MAX_SUBFLOW_DEPTH (${MAX_SUBFLOW_DEPTH}).`,
      );
    }

    let child = params.resolvedSubflows[key];
    if (!child) {
      if (!params.subflowResolver) {
        throw new Error(
          `Subflow "${key}" referenced by "${params.parentDoc.id}", but no subflowResolver was provided.`,
        );
      }
      const resolved = await params.subflowResolver.resolveSubflow(ref);
      if (!resolved) {
        throw new Error(`Subflow "${key}" could not be resolved.`);
      }
      child = structuredClone(parseLogicDocument(resolved));
      assertLogicHashMatches(child);
      params.resolvedSubflows[key] = child;
      if (ref.version === undefined) {
        params.resolvedSubflows[ref.flowId] = child;
      }
    }

    if (
      ref.pinnedLogicHash !== undefined &&
      child.contract.logicHash !== ref.pinnedLogicHash
    ) {
      throw new Error(
        `Subflow "${key}" pinnedLogicHash mismatch: expected "${ref.pinnedLogicHash}", got "${child.contract.logicHash}".`,
      );
    }

    const childManifest = extractFactManifest(child, params.catalog);
    for (const factId of childManifest.dbFactIds) {
      params.dbFactIds.add(factId);
    }

    if (childManifest.subflowRefs.length > 0) {
      const nextAncestorKeys = new Set(params.ancestorKeys);
      nextAncestorKeys.add(key);
      nextAncestorKeys.add(`${child.id}@${child.version ?? 1}`);
      const nextAncestorFlowIds = new Set(params.ancestorFlowIds);
      nextAncestorFlowIds.add(child.id);

      await resolveSubflowsRecursively({
        parentDoc: child,
        refs: childManifest.subflowRefs,
        depth: params.depth + 1,
        ancestorKeys: nextAncestorKeys,
        ancestorFlowIds: nextAncestorFlowIds,
        catalog: params.catalog,
        subflowResolver: params.subflowResolver,
        resolvedSubflows: params.resolvedSubflows,
        dbFactIds: params.dbFactIds,
      });
    }
  }
}

/**
 * Create a production 3-phase `LogicRunner`:
 * 1. Phase 1: Extract fact manifest, resolve subflows, batch-load DB facts, validate snapshot.
 * 2. Phase 2: Execute pure deterministic flow evaluation (`allowStubs: false`).
 * 3. Phase 3: Dispatch side effects via `effectExecutor` unless `dryRun` or status is `"error"`.
 */
export function createLogicRunner(
  options: CreateLogicRunnerOptions,
): LogicRunner {
  const doc = structuredClone(parseLogicDocument(options.document));
  assertLogicHashMatches(doc);

  if (options.verifyContractOnInit !== false) {
    const report = verifyConformanceBundle(doc, options.catalog);
    if (!report.ok) {
      const details = report.mismatches
        .map((m) => `${m.vectorId}: ${m.diffs.join("; ")}`)
        .join(" | ");
      throw new Error(
        `Conformance bundle verification failed for "${doc.id}": ${details}`,
      );
    }
  }

  let diagnostics: StaticDiagnostic[] = [];
  try {
    diagnostics = analyzeLogicDocument(doc, options.catalog);
  } catch (err) {
    if (!isNotImplementedError(err)) {
      throw err;
    }
  }

  return {
    document: doc,
    diagnostics,
    async execute(input: LogicRunnerExecuteInput): Promise<EvaluationResult> {
      const started = Date.now();
      const executionId = randomUUID();
      const mode =
        options.executionMode ?? (input.dryRun ? "dry_run" : "active");
      const telemetry = createLogicTrace({
        traceparent: input.traceparent,
        traceId: input.traceId,
        attributes: {
          flowId: doc.id,
          version: doc.version ?? 1,
          logicHash: doc.contract.logicHash,
          mode,
          ...(input.requestId && { requestId: input.requestId }),
        },
      });
      const labels = {
        flowId: doc.id,
        version: String(doc.version ?? 1),
        mode,
      };
      const logger =
        options.logger &&
        annotateLogs(options.logger, {
          ...labels,
          traceId: telemetry.traceId,
          logicHash: doc.contract.logicHash,
          ...(input.actor && { actor: Redacted.make(input.actor) }),
          ...(input.entityIds && { entityIds: Redacted.make(input.entityIds) }),
        });
      let phase: "loadFacts" | "evaluate" | "executeEffects" = "loadFacts";
      let span = telemetry.root.start("logic.phase1.loadFacts");
      let cause: LogicCause | undefined;
      let result: EvaluationResult | undefined;
      let safeSnapshot: ReturnType<typeof redactFactSnapshot> | undefined;
      const timeout = async <T>(
        fn: (signal: AbortSignal) => Promise<T>,
        ms?: number,
      ): Promise<T> => {
        const controller = new AbortController();
        if (ms === undefined) return fn(controller.signal);
        if (!Number.isFinite(ms) || ms <= 0)
          throw new RangeError("timeoutMs must be positive");
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            fn(controller.signal),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                controller.abort();
                reject({ timeoutMs: ms });
              }, ms);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      try {
        const rootManifest = extractFactManifest(doc, options.catalog);
        const requiredRefs =
          input.dryRun && input.allowStubs
            ? rootManifest.subflowRefs.filter((ref) => {
                const matching = Object.values(doc.logic.states).filter(
                  (state) =>
                    state.kind === "subflow" &&
                    formatSubflowKey(state.flowRef) === formatSubflowKey(ref),
                );
                return matching.some(
                  (state) => state.kind === "subflow" && !state.stub?.enabled,
                );
              })
            : rootManifest.subflowRefs;
        const dbFactIdSet = new Set<string>(rootManifest.dbFactIds);
        const resolvedSubflows: Record<string, LogicDocument> = {};

        const dbSnapshot = await timeout(async (signal) => {
          if (requiredRefs.length > 0) {
            const rootVersionKey = `${doc.id}@${doc.version ?? 1}`;
            const rootLatestKey = `${doc.id}@latest`;
            await resolveSubflowsRecursively({
              parentDoc: doc,
              refs: requiredRefs,
              depth: 1,
              ancestorKeys: new Set([rootVersionKey, rootLatestKey]),
              ancestorFlowIds: new Set([doc.id]),
              catalog: options.catalog,
              subflowResolver: options.subflowResolver,
              resolvedSubflows,
              dbFactIds: dbFactIdSet,
            });
          }

          signal.throwIfAborted();
          const allDbFactIds = [...dbFactIdSet].sort();
          if (input.overrideDbSnapshot !== undefined) {
            return { ...input.overrideDbSnapshot };
          }
          if (allDbFactIds.length > 0) {
            if (!options.factProvider) {
              throw new Error(
                `Flow "${doc.id}" requires DB facts [${allDbFactIds.join(", ")}], but no factProvider or overrideDbSnapshot was supplied.`,
              );
            }
            return options.factProvider.loadFacts({
              factIds: allDbFactIds,
              entityIds: input.entityIds ?? {},
              catalog: options.catalog,
              sources: collectSourcesForFacts(allDbFactIds, options.catalog),
              signal,
              span,
            });
          }
          return {};
        }, options.executionPolicy?.timeoutMs?.loadFacts);

        const snapshot = FactSnapshotSchema.parse({
          db: dbSnapshot,
          req: { ...(input.req ?? {}) },
        });
        safeSnapshot = redactFactSnapshot(snapshot, options.catalog);

        const clock = {
          nowIso: input.clock?.nowIso ?? new Date().toISOString(),
          timezone:
            input.clock?.timezone ??
            doc.timezone ??
            options.catalog.defaultTimezone ??
            "UTC",
        };

        logger?.log(
          "debug",
          "Logic facts loaded",
          { spanId: span.spanId, durationMs: Date.now() - started },
          span,
        );
        span.end();
        options.metrics
          ?.histogram("logic_flow_fact_load_ms")
          .observe(labels, Date.now() - started);
        phase = "evaluate";
        const evaluationStarted = Date.now();
        span = telemetry.root.start("logic.phase2.evaluate");
        result = evaluateFlow(
          doc,
          {
            snapshot: protectFactSnapshot(snapshot, options.catalog),
            clock,
            currentState: input.currentState,
            event: input.event,
            subflows: resolvedSubflows,
            allowStubs: input.dryRun === true && input.allowStubs === true,
            span,
          },
          options.catalog,
        );

        logger?.log(
          "debug",
          "Logic decision evaluated",
          { spanId: span.spanId, durationMs: Date.now() - evaluationStarted },
          span,
        );
        span.end(result.status === "error" ? "error" : "ok");
        if (result.status === "error")
          cause = result.cause ?? {
            kind: "Fail",
            code: "EVALUATION_FAILED",
            phase,
            retryable: false,
          };
        const effectKeyPrefix = input.idempotencyKey
          ? sha256Hex(
              canonicalizeJson([
                doc.id,
                input.actor ?? null,
                input.entityIds ?? {},
                input.req ?? {},
                input.event ?? null,
                input.idempotencyKey,
              ]),
            )
          : executionId;
        result.effects = result.effects.map((effect, index) => ({
          ...effect,
          idempotencyKey: `${effectKeyPrefix}:${index}:${effect.type}`,
        }));
        if (
          !input.dryRun &&
          result.status !== "error" &&
          result.effects.length > 0 &&
          options.effectExecutor &&
          input.requireEffectIdempotencyKey &&
          !input.idempotencyKey
        ) {
          cause = {
            kind: "Fail",
            code: "IDEMPOTENCY_KEY_REQUIRED",
            phase: "executeEffects",
            retryable: false,
          };
        }
        if (
          !cause &&
          !input.dryRun &&
          result.status !== "error" &&
          result.effects.length > 0 &&
          options.effectExecutor
        ) {
          const decision = result;
          const executor = options.effectExecutor;
          const effectsStarted = Date.now();
          phase = "executeEffects";
          span = telemetry.root.start("logic.phase3.executeEffects");
          const effectCauses: LogicCause[] = [];
          try {
            await timeout(async (signal) => {
              for (const effect of decision.effects) {
                if (signal.aborted) break;
                const effectSpan = span.start(`logic.effect.${effect.type}`, {
                  idempotencyKey: effect.idempotencyKey ?? "",
                  retryCount: 0,
                });
                try {
                  await executor.execute([effect], {
                    entityIds: input.entityIds ?? {},
                    outcome: decision.outcome,
                    exitPort: decision.exitPort,
                    trace: decision.trace,
                    signal,
                    span: effectSpan,
                  });
                  effectSpan.end(signal.aborted ? "timeout" : "ok");
                } catch {
                  effectSpan.end(signal.aborted ? "timeout" : "error");
                  if (signal.aborted) break;
                  options.metrics
                    ?.counter("logic_flow_effect_errors_total")
                    .increment({ ...labels, effectType: effect.type });
                  effectCauses.push({
                    kind: "Defect",
                    phase: "executeEffects",
                    message: "Effect execution failed",
                  });
                  if (
                    options.executionPolicy?.effectPolicy !==
                    "continue_and_report"
                  )
                    break;
                }
              }
            }, options.executionPolicy?.timeoutMs?.executeEffects);
          } catch (error) {
            if (
              typeof error !== "object" ||
              error === null ||
              !("timeoutMs" in error)
            )
              throw error;
            effectCauses.push({
              kind: "Timeout",
              phase: "executeEffects",
              timeoutMs: Number(error.timeoutMs),
            });
          }
          if (effectCauses.length)
            cause =
              effectCauses.length === 1
                ? effectCauses[0]
                : { kind: "Sequential", causes: effectCauses };
          logger?.log(
            "debug",
            "Logic effects completed",
            { spanId: span.spanId, durationMs: Date.now() - effectsStarted },
            span,
          );
          span.end(
            effectCauses.some(({ kind }) => kind === "Timeout")
              ? "timeout"
              : cause
                ? "error"
                : "ok",
          );
        }
      } catch (error) {
        if (
          !options.executionPolicy &&
          !options.metrics &&
          !options.executionAuditStore &&
          !options.logger &&
          !options.spanExporter
        )
          throw error;
        const blockedStub =
          input.dryRun !== true &&
          Object.values(doc.logic.states).some(
            (state) => state.kind === "subflow" && state.stub?.enabled === true,
          ) &&
          error instanceof Error &&
          /Subflow/.test(error.message);
        cause = blockedStub
          ? {
              kind: "Fail",
              code: "STUB_BLOCKED",
              phase: "evaluate",
              retryable: false,
            }
          : error instanceof Error && "logicCause" in error
            ? (error.logicCause as LogicCause)
            : typeof error === "object" &&
                error !== null &&
                "timeoutMs" in error &&
                phase !== "evaluate"
              ? { kind: "Timeout", phase, timeoutMs: Number(error.timeoutMs) }
              : { kind: "Defect", phase, message: "Logic execution failed" };
        span.end(cause.kind === "Timeout" ? "timeout" : "error");
      }
      if (!result)
        result = {
          status: "error",
          finalState: "",
          exitPort: null,
          outcome: {},
          effects: [],
          derivedValues: {},
          trace: {
            schemaVersion: doc.schemaVersion,
            flowId: doc.id,
            logicHash: doc.contract.logicHash,
            clock: {
              nowIso: input.clock?.nowIso ?? new Date().toISOString(),
              timezone: input.clock?.timezone ?? doc.timezone ?? "UTC",
            },
            visitedStates: [],
            steps: [],
          },
        };
      if (cause) {
        result.status = "error";
        result.cause = cause;
        result.error = undefined;
      }
      logger?.log(
        cause ? "error" : "info",
        "Logic execution completed",
        {
          spanId: telemetry.root.spanId,
          status: result.status,
          durationMs: Date.now() - started,
        },
        telemetry.root,
      );
      telemetry.root.end(cause ? "error" : "ok");
      result.observability = {
        traceId: telemetry.traceId,
        spans: telemetry.spans,
      };
      if (options.spanExporter) {
        try {
          void Promise.resolve(
            options.spanExporter.export(telemetry.spans),
          ).catch(() => undefined);
        } catch {
          // Observability exporters must not change execution decisions.
        }
      }
      options.metrics?.counter("logic_flow_executions_total").increment({
        ...labels,
        status: result.status,
        exitPort: result.exitPort ?? "",
      });
      options.metrics
        ?.histogram("logic_flow_duration_ms")
        .observe(labels, Date.now() - started);
      if (options.executionAuditStore) {
        try {
          await options.executionAuditStore.recordExecution({
            executionId,
            traceId: telemetry.traceId,
            flowId: doc.id,
            version: doc.version ?? null,
            logicHash: doc.contract.logicHash,
            mode,
            redactedSnapshot: safeSnapshot,
            redactedSnapshotHash: safeSnapshot
              ? `sha256:${sha256Hex(canonicalizeJson(safeSnapshot))}`
              : undefined,
            exitPort: result.exitPort,
            outcome: result.outcome,
            cause,
            spans: telemetry.spans,
            trace: redactExecutionTrace(result.trace, options.catalog),
            durationMs: Date.now() - started,
            executedAt: new Date(started).toISOString(),
          });
        } catch {
          options.metrics
            ?.counter("logic_flow_audit_errors_total")
            .increment(labels);
          logger?.log("error", "Logic execution receipt write failed");
        }
      }
      return result;
    },
  };
}
