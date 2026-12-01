import { z } from "zod";
import {
  createShareableLogicDocument,
  explainLogicDocument,
  redactExecutionTrace,
  redactFactSnapshot,
  redactStaticDiagnostics,
} from "../core";
import { analyzeLogicDocument } from "../core/analyzer";
import { type FactCatalog, isSensitiveFact } from "../core/catalog";
import { extractFactManifest } from "../core/manifest";
import { flowToMermaid } from "../core/mermaid";
import type { LogicMetrics } from "../core/observability";
import type { LogicCause } from "../core/observability";
import {
  type EntitySearchResult,
  type ExecutionAuditStore,
  FlowNotFoundError,
  type FlowPrincipal,
  type LogicRunnerExecuteInput,
  type SubflowResolver,
  type VersionedStorageAdapter,
} from "../core/ports";
import { formatSubflowKey } from "../core/subflow";
import {
  type EvaluationResult,
  type LogicDocument,
  MAX_SUBFLOW_DEPTH,
} from "../core/types";
import { generateShareableQaAutomationPack } from "../qa/exporter";
import { parseLogicDocument } from "../schema";
import {
  type DynamicLogicRunner,
  createStorageSubflowResolver,
} from "./dynamicRunner";
import { assertSafeFlowId } from "./storage";

const Hash = z.string().min(1).nullable().optional();
const Version = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const Actor = z.string().trim().min(1);
const OptionalReason = z.string().optional();
const Ownership = z
  .object({
    domain: z.string().optional(),
    ownerTeam: z.string().optional(),
    owners: z.array(z.string()).optional(),
    tags: z.array(z.string()).optional(),
  })
  .optional();
const TransitionSchema = z.object({
  actor: Actor,
  reason: z.string().trim().min(1),
});

const SaveDraftSchema = z.object({
  document: z.unknown(),
  actor: Actor,
  reason: OptionalReason,
  expectedDraftHash: Hash,
  ownership: Ownership,
});
const PublishSchema = z
  .object({
    actor: Actor,
    reason: OptionalReason,
    changelog: z.string().optional(),
    allowStaleBase: z.boolean().optional(),
    activateImmediately: z.boolean().optional(),
    expectedDraftHash: Hash,
    parityStatus: z.enum(["unverified", "passed", "failed"]).optional(),
    paritySummary: z.unknown().optional(),
  })
  .superRefine((body, ctx) => {
    if (body.activateImmediately && !body.reason?.trim())
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reason"],
        message: "Immediate activation requires a reason",
      });
  });
const ActivateSchema = TransitionSchema.extend({
  version: Version,
  expectedActiveVersion: Version.nullable().optional(),
});
const ModeSchema = TransitionSchema.extend({
  mode: z.enum(["active", "shadow", "off"]),
});
const DryRunSchema = z.object({
  target: z.string().optional(),
  document: z.unknown().optional(),
});

export class HttpBadRequestError extends Error {
  override name = "HttpBadRequestError";
}

export type LiveExecutionContextResolver = (
  input: Readonly<LogicRunnerExecuteInput>,
  flowId: string,
  principal: FlowPrincipal,
) =>
  | Pick<LogicRunnerExecuteInput, "clock" | "currentState">
  | Promise<Pick<LogicRunnerExecuteInput, "clock" | "currentState">>;

export async function prepareLiveExecution(
  input: LogicRunnerExecuteInput,
  flowId: string,
  principal?: FlowPrincipal,
  resolveContext?: LiveExecutionContextResolver,
): Promise<LogicRunnerExecuteInput> {
  if (input.overrideDbSnapshot !== undefined)
    throw new HttpBadRequestError(
      "Live execution cannot override the database snapshot",
    );
  if (input.currentState !== undefined || input.clock !== undefined)
    throw new HttpBadRequestError(
      "Live execution requires server-controlled state and time",
    );
  if (
    input.idempotencyKey !== undefined &&
    (input.idempotencyKey.trim().length === 0 ||
      input.idempotencyKey.length > 512)
  )
    throw new HttpBadRequestError("Invalid idempotency key");
  const context =
    principal && (await resolveContext?.(input, flowId, principal));
  return {
    ...input,
    actor: principal?.actor,
    currentState: context?.currentState,
    clock: context?.clock,
    dryRun: false,
    requireEffectIdempotencyKey: true,
  };
}

function normalizeTarget(target: string | null | undefined): string {
  if (target === undefined || target === null || target === "active")
    return "active";
  if (target === "draft") return target;
  if (
    /^v?[1-9]\d*$/.test(target) &&
    Number.isSafeInteger(Number(target.replace(/^v/, "")))
  ) {
    return target.startsWith("v") ? target : `v${target}`;
  }
  throw new HttpBadRequestError(
    "Expected target active, draft, or a published version vN",
  );
}

export function redactHttpEvaluation(
  result: EvaluationResult,
  catalog: FactCatalog,
): EvaluationResult {
  const derivedValues = redactFactSnapshot(
    { db: {}, req: {}, derived: result.derivedValues },
    catalog,
  ).derived;
  return {
    ...result,
    derivedValues: derivedValues ?? {},
    trace: redactExecutionTrace(result.trace, catalog),
  };
}

function safeCause(cause: LogicCause): LogicCause {
  if (cause.kind === "Defect")
    return {
      kind: "Defect",
      phase: cause.phase,
      message: "Logic execution failed",
    };
  if (cause.kind === "Sequential" || cause.kind === "Parallel")
    return {
      kind: cause.kind,
      causes: cause.causes.map(safeCause),
    };
  return cause;
}

type ManagementRoute =
  | { action: "catalog" }
  | { action: "live" }
  | { action: "metrics" }
  | { action: "import-bundle" }
  | {
      action:
        | "detail"
        | "versions"
        | "audit"
        | "dependents"
        | "draft"
        | "publish"
        | "activate"
        | "mode"
        | "dry-run"
        | "execute"
        | "qa-pack"
        | "executions"
        | "entities"
        | "fork"
        | "export-bundle";
      encodedFlowId: string;
    };

const flowRoutes: Readonly<Record<string, ManagementRoute["action"]>> = {
  "GET ": "detail",
  "GET versions": "versions",
  "GET audit": "audit",
  "GET dependents": "dependents",
  "GET executions": "executions",
  "GET entities": "entities",
  "GET export-bundle": "export-bundle",
  "POST fork": "fork",
  "PUT draft": "draft",
  "POST publish": "publish",
  "POST activate": "activate",
  "POST mode": "mode",
  "POST dry-run": "dry-run",
  "POST execute": "execute",
  "GET qa-pack": "qa-pack",
};

export function matchManagementRoute(
  method: string,
  path: string | null,
): ManagementRoute | null {
  if (method === "GET" && path === "/catalog") return { action: "catalog" };
  if (method === "GET" && path === "/metrics") return { action: "metrics" };
  if (method === "POST" && path === "/flows/import-bundle")
    return { action: "import-bundle" };
  if (method === "GET" && path === "/flows/live") return { action: "live" };
  const matched = path && /^\/flows\/([^/]+)(?:\/([^/]+))?$/.exec(path);
  if (!matched) return null;
  const action = flowRoutes[`${method} ${matched[2] ?? ""}`];
  if (
    !action ||
    action === "catalog" ||
    action === "live" ||
    action === "metrics" ||
    action === "import-bundle"
  )
    return null;
  return { action, encodedFlowId: matched[1] as string };
}

interface ManagementOptions {
  catalog: FactCatalog;
  storage?: VersionedStorageAdapter;
  runner?: DynamicLogicRunner;
  subflowResolver?: SubflowResolver;
  qaBaseUrl?: string;
  qaEndpointPath?: string;
  metrics?: LogicMetrics;
  executionAuditStore?: ExecutionAuditStore;
  searchEntities?: (
    flowId: string,
    query: string,
  ) => Promise<EntitySearchResult[]>;
  principal?: FlowPrincipal;
  resolveLiveExecutionContext?: LiveExecutionContextResolver;
}

async function describeSubflows(
  document: LogicDocument,
  resolver: SubflowResolver,
): Promise<Record<string, LogicDocument>> {
  const resolved: Record<string, LogicDocument> = Object.create(null);
  const visited = new Set<string>();
  async function visit(parent: LogicDocument, depth: number): Promise<void> {
    if (depth > MAX_SUBFLOW_DEPTH) return;
    for (const ref of extractFactManifest(parent).subflowRefs) {
      const key = formatSubflowKey(ref);
      if (visited.has(key)) continue;
      visited.add(key);
      const child = await resolver.resolveSubflow(ref);
      if (!child) continue;
      resolved[key] = child;
      await visit(child, depth + 1);
    }
  }
  await visit(document, 1);
  return resolved;
}

export async function handleManagementRoute(
  route: ManagementRoute,
  query: URLSearchParams,
  readBody: () => Promise<unknown>,
  validateInput: (body: unknown) => LogicRunnerExecuteInput,
  options: ManagementOptions,
): Promise<unknown> {
  const { storage, runner, catalog } = options;
  if (route.action === "catalog")
    return {
      ...catalog,
      facts: Object.fromEntries(
        Object.entries(catalog.facts).map(([id, fact]) => [
          id,
          isSensitiveFact(fact) ? { ...fact, allowedValues: undefined } : fact,
        ]),
      ),
    };
  if (route.action === "metrics") return options.metrics?.snapshot() ?? [];
  if (!storage || !runner)
    throw new FlowNotFoundError("Flow management is unavailable");
  if (route.action === "live") return { flows: await runner.listLiveFlows() };
  if (route.action === "import-bundle") {
    const { bundle, ...input } = z
      .object({
        bundle: z.any(),
        actor: Actor,
        reason: z.string().trim().min(1),
        targetFlowId: z.string().optional(),
        expectedDraftHash: Hash,
        publish: z.boolean().optional(),
      })
      .parse(await readBody());
    const imported = await storage.importBundle(bundle, {
      ...input,
      actor: options.principal?.actor ?? input.actor,
    });
    runner.invalidate();
    return imported;
  }

  let flowId: string;
  try {
    flowId = decodeURIComponent(route.encodedFlowId);
    assertSafeFlowId(flowId);
  } catch {
    throw new HttpBadRequestError("Invalid flow ID");
  }

  const getDocument = async (target: string): Promise<LogicDocument | null> => {
    if (target === "active")
      return (await runner.resolve(flowId))?.document ?? null;
    const document =
      target === "draft"
        ? (await storage.getRelease(flowId))?.draft?.document
        : (await storage.getVersion(flowId, Number(target.slice(1))))?.document;
    if (!document)
      throw new FlowNotFoundError(`Flow "${flowId}" has no ${target} document`);
    return document;
  };

  switch (route.action) {
    case "detail": {
      const target = normalizeTarget(
        query.get("target") ?? query.get("version"),
      );
      const [selected, state] = await Promise.all([
        runner.resolve(flowId),
        storage.getRelease(flowId),
      ]);
      if (!selected && !state)
        throw new FlowNotFoundError(`Flow "${flowId}" was not found`);
      const document =
        target === "active"
          ? (selected?.document ?? null)
          : target === "draft"
            ? (state?.draft?.document ?? null)
            : await getDocument(target);
      if (!document && target !== "active")
        throw new FlowNotFoundError(
          `Flow "${flowId}" has no ${target} document`,
        );
      const resolver = createStorageSubflowResolver(
        storage,
        options.subflowResolver,
      );
      let publicDocument = document;
      if (
        document &&
        options.principal &&
        !["author", "releaser"].includes(options.principal.capability)
      ) {
        try {
          publicDocument = createShareableLogicDocument(document, catalog);
        } catch {
          publicDocument = null;
        }
      }
      const release = state
        ? {
            ...state,
            draft:
              target === "draft" &&
              (!options.principal ||
                ["author", "releaser"].includes(options.principal.capability))
                ? state.draft
                : undefined,
          }
        : null;
      return {
        ...(target === "active" ? selected?.live : undefined),
        target,
        document: publicDocument,
        diagnostics: document
          ? redactStaticDiagnostics(
              analyzeLogicDocument(
                document,
                catalog,
                await describeSubflows(document, resolver),
              ),
              catalog,
            )
          : [],
        mermaid: publicDocument ? flowToMermaid(publicDocument) : null,
        explanation: publicDocument
          ? explainLogicDocument(publicDocument, catalog)
          : null,
        live: selected?.live ?? null,
        release,
      };
    }
    case "versions": {
      const [release, versions] = await Promise.all([
        storage.getRelease(flowId),
        storage.listVersions(flowId),
      ]);
      return {
        versions: versions.map(({ document: _document, ...version }) => ({
          ...version,
          isActive: release?.activeVersion === version.version,
        })),
      };
    }
    case "audit":
      return { audit: await storage.listAudit(flowId) };
    case "executions":
      return {
        executions: (
          (await options.executionAuditStore?.listExecutions(flowId, {
            limit: Math.min(100, Math.max(1, Number(query.get("limit")) || 20)),
          })) ?? []
        ).map((receipt) => ({
          executionId: receipt.executionId,
          traceId: receipt.traceId,
          flowId: receipt.flowId,
          version: receipt.version,
          logicHash: receipt.logicHash,
          mode: receipt.mode,
          redactedSnapshot: receipt.redactedSnapshot
            ? redactFactSnapshot(receipt.redactedSnapshot, catalog)
            : undefined,
          redactedSnapshotHash: receipt.redactedSnapshotHash,
          exitPort: receipt.exitPort,
          shadowMatch: receipt.shadowMatch,
          cause: receipt.cause && safeCause(receipt.cause),
          trace: receipt.trace
            ? redactExecutionTrace(receipt.trace, catalog)
            : undefined,
          spans: receipt.spans.map(
            ({
              name,
              traceId,
              spanId,
              parentSpanId,
              startTimeMs,
              durationMs,
              status,
            }) => ({
              name,
              traceId,
              spanId,
              parentSpanId,
              startTimeMs,
              durationMs,
              status,
              attributes: {},
              events: [],
            }),
          ),
          durationMs: receipt.durationMs,
          executedAt: receipt.executedAt,
        })),
      };
    case "entities":
      return {
        entities:
          (await options.searchEntities?.(flowId, query.get("query") ?? "")) ??
          [],
      };
    case "export-bundle":
      return storage.exportBundle(
        flowId,
        query.has("version")
          ? Version.parse(Number(query.get("version")))
          : undefined,
      );
    case "fork": {
      const { version, ...input } = z
        .object({
          version: Version,
          actor: Actor,
          reason: OptionalReason,
          targetFlowId: z.string().optional(),
          expectedDraftHash: Hash,
          ownership: Ownership,
        })
        .parse(await readBody());
      const draft = await storage.forkDraftFromVersion(flowId, version, {
        ...input,
        actor: options.principal?.actor ?? input.actor,
      });
      runner.invalidate();
      return { draft };
    }
    case "dependents": {
      const flows = await runner.listLiveFlows();
      const parents = await Promise.all(
        flows
          .filter((flow) => flow.flowId !== flowId)
          .map(async (flow) => {
            const live = await runner.resolve(flow.flowId);
            const active =
              flow.activeVersion !== null
                ? await storage.getVersion(flow.flowId, flow.activeVersion)
                : null;
            const candidates = [live?.document, active?.document];
            return candidates
              .filter(
                (doc, idx): doc is LogicDocument =>
                  doc != null &&
                  (idx === 0 ||
                    candidates[0]?.contract.logicHash !==
                      doc.contract.logicHash) &&
                  extractFactManifest(doc).subflowRefs.some(
                    (ref) => ref.flowId === flowId,
                  ),
              )
              .map((doc) => ({
                flowId: flow.flowId,
                version: doc.version ?? null,
                logicHash: doc.contract.logicHash,
              }));
          }),
      );
      return { dependents: parents.flat() };
    }
    case "draft": {
      const { document: raw, ...input } = SaveDraftSchema.parse(
        await readBody(),
      );
      const document = parseLogicDocument(raw);
      if (document.id !== flowId)
        throw new HttpBadRequestError(
          "Draft document ID must match the flow ID",
        );
      const draft = await storage.saveDraft(flowId, document, {
        ...input,
        actor: options.principal?.actor ?? input.actor,
      });
      runner.invalidate(flowId);
      return { draft };
    }
    case "publish": {
      const input = PublishSchema.parse(await readBody());
      const version = await storage.publishVersion(flowId, {
        ...input,
        actor: options.principal?.actor ?? input.actor,
      });
      runner.invalidate(flowId);
      return { version };
    }
    case "activate": {
      const { version: number, ...input } = ActivateSchema.parse(
        await readBody(),
      );
      const version = await storage.activateVersion(flowId, number, {
        ...input,
        actor: options.principal?.actor ?? input.actor,
      });
      runner.invalidate(flowId);
      return { version };
    }
    case "mode": {
      const { mode, ...input } = ModeSchema.parse(await readBody());
      const release = await storage.setRuntimeMode(flowId, mode, {
        ...input,
        actor: options.principal?.actor ?? input.actor,
      });
      runner.invalidate(flowId);
      const { draft: _draft, ...metadata } = release;
      return { release: metadata };
    }
    case "dry-run": {
      const body = await readBody();
      const input = validateInput(body);
      if (
        options.principal?.capability === "viewer" &&
        (Object.keys(input.entityIds ?? {}).length > 0 ||
          input.overrideDbSnapshot === undefined)
      )
        throw new HttpBadRequestError(
          "Viewer dry-runs require an entity-free snapshot",
        );
      const { document: raw, target } = DryRunSchema.parse(body);
      if (raw !== undefined && target !== undefined && target !== "inline") {
        throw new HttpBadRequestError(
          "Choose either a stored target or an inline document",
        );
      }
      const document =
        raw !== undefined
          ? parseLogicDocument(raw)
          : await getDocument(normalizeTarget(target));
      if (!document)
        throw new FlowNotFoundError(
          `Flow "${flowId}" has no active declarative document`,
        );
      if (document.id !== flowId)
        throw new HttpBadRequestError(
          "Dry-run document ID must match the flow ID",
        );
      return redactHttpEvaluation(
        await runner.dryRun(document, input),
        catalog,
      );
    }
    case "execute": {
      const input = validateInput(await readBody());
      return redactHttpEvaluation(
        await runner.execute(
          flowId,
          await prepareLiveExecution(
            input,
            flowId,
            options.principal,
            options.resolveLiveExecutionContext,
          ),
        ),
        catalog,
      );
    }
    case "qa-pack": {
      const target = normalizeTarget(
        query.get("target") ?? query.get("version"),
      );
      if (target === "draft")
        throw new HttpBadRequestError(
          "QA packs require an active or published version",
        );
      const document = await getDocument(target);
      if (!document)
        throw new FlowNotFoundError(
          `Flow "${flowId}" has no active declarative document`,
        );
      return generateShareableQaAutomationPack(document, {
        catalog,
        baseUrl: options.qaBaseUrl,
        endpointPath:
          options.qaEndpointPath ??
          `/flows/${encodeURIComponent(flowId)}/dry-run`,
        dryRunTarget: target,
      });
    }
  }
}
