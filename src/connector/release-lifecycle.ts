import { analyzeLogicDocument } from "../core/analyzer";
import { canonicalizeJson, computeLogicHash } from "../core/canonical";
import {
  type ActivateVersionOptions,
  type FlowAuditEntry,
  type FlowDraftState,
  FlowNotFoundError,
  type FlowReleaseState,
  type FlowSummary,
  type FlowTransition,
  FlowVerificationError,
  type FlowVersionRecord,
  type ForkDraftOptions,
  type ImportBundleOptions,
  type LogicPromotionBundle,
  type PublishVersionOptions,
  type RuntimeMode,
  type SaveDraftOptions,
  VersionConflictError,
  type VersionedStorageAdapter,
  type VersionedStorageOptions,
} from "../core/ports";
import {
  signLogicPromotionBundle,
  verifyLogicPromotionBundle,
} from "../core/promotion";
import { sha256Hex } from "../core/sha256";
import { formatSubflowKey } from "../core/subflow";
import {
  type LogicDocument,
  MAX_SUBFLOW_DEPTH,
  type StaticDiagnostic,
  type SubflowRef,
} from "../core/types";
import { assertBoundedLogicDocument, parseLogicDocument } from "../schema";

export interface ReleaseSnapshot {
  release: FlowReleaseState;
  versions: FlowVersionRecord[];
  audit: FlowAuditEntry[];
}

export interface ReleaseReader {
  read(flowId: string): Promise<ReleaseSnapshot | null>;
  list(): Promise<ReleaseSnapshot[]>;
}

export interface ReleaseChange<T> {
  snapshot: ReleaseSnapshot;
  result: T;
  runtimeChanged?: boolean;
}

/** Persist the change atomically and keep the reader on the same snapshot as the write. */
export interface ReleaseStore extends ReleaseReader {
  getRelease?(flowId: string): Promise<FlowReleaseState | null>;
  getVersion?(
    flowId: string,
    version: number,
  ): Promise<FlowVersionRecord | null>;
  update<T>(
    flowId: string,
    change: (
      current: ReleaseSnapshot | null,
      reader: ReleaseReader,
    ) => Promise<ReleaseChange<T>>,
  ): Promise<Omit<ReleaseChange<T>, "snapshot">>;
}

function emptySnapshot(document: LogicDocument): ReleaseSnapshot {
  return {
    release: {
      flowId: document.id,
      name: document.name,
      description: document.description,
      activeVersion: null,
      runtimeMode: "off",
      draft: null,
      lastActivatedAt: null,
      lastActivatedBy: null,
    },
    versions: [],
    audit: [],
  };
}

export function legacyReleaseSnapshot(
  document: LogicDocument,
  updatedAt: string,
): ReleaseSnapshot {
  const version = document.version ?? 1;
  const snapshot = emptySnapshot(document);
  snapshot.release.activeVersion = version;
  snapshot.release.runtimeMode = "active";
  snapshot.versions.push({
    flowId: document.id,
    version,
    logicHash: document.contract.logicHash,
    document: { ...document, version },
    parityStatus: "unverified",
    createdAt: updatedAt,
    createdBy: null,
  });
  return snapshot;
}

function findVersion(
  snapshot: ReleaseSnapshot | null,
  version: number | null,
): FlowVersionRecord | null {
  return (
    snapshot?.versions.find((record) => record.version === version) ?? null
  );
}

function latestVersion(snapshot: ReleaseSnapshot | null): number {
  return (
    snapshot?.versions.reduce(
      (latest, record) => Math.max(latest, record.version),
      0,
    ) ?? 0
  );
}

function requireSnapshot(
  flowId: string,
  snapshot: ReleaseSnapshot | null,
): ReleaseSnapshot {
  if (!snapshot) throw new FlowNotFoundError(`Flow "${flowId}" was not found.`);
  return snapshot;
}

function requireActor(actor: string): void {
  if (!actor.trim()) throw new TypeError("Actor is required.");
}

function requireTransition({ actor, reason }: FlowTransition): void {
  requireActor(actor);
  if (!reason.trim()) throw new TypeError("Reason is required.");
}

function recordAudit(
  snapshot: ReleaseSnapshot,
  action: FlowAuditEntry["action"],
  fromVersion: number | null,
  toVersion: number | null,
  logicHash: string | null,
  transition: FlowTransition,
  createdAt: string,
): void {
  snapshot.audit.push({
    flowId: snapshot.release.flowId,
    action,
    fromVersion,
    toVersion,
    logicHash,
    actor: transition.actor,
    reason: transition.reason,
    createdAt,
  });
}

function applyActivation(
  snapshot: ReleaseSnapshot,
  record: FlowVersionRecord,
  transition: FlowTransition,
  timestamp: string,
): void {
  const { release } = snapshot;
  const fromVersion = release.activeVersion;
  const action =
    fromVersion !== null && record.version < fromVersion
      ? "rollback"
      : "activate";
  recordAudit(
    snapshot,
    action,
    fromVersion,
    record.version,
    record.logicHash,
    transition,
    timestamp,
  );
  release.activeVersion = record.version;
  release.name = record.document.name;
  release.description = record.document.description;
  release.lastActivatedAt = timestamp;
  release.lastActivatedBy = transition.actor;
}

function prepareDocument(raw: LogicDocument, flowId: string): LogicDocument {
  const document = structuredClone(parseLogicDocument(raw));
  if (document.id !== flowId)
    throw new TypeError(`Document ID must match flow "${flowId}".`);
  document.contract.logicHash = computeLogicHash(document.logic);
  return document;
}

function checkDraftHash(
  snapshot: ReleaseSnapshot | null,
  expected?: string | null,
): void {
  const actual = snapshot?.release.draft?.draftHash ?? null;
  if (expected !== undefined && expected !== actual) {
    throw new VersionConflictError(
      `Expected draft hash ${expected}, found ${actual}.`,
    );
  }
}

export class ReleaseLifecycle implements VersionedStorageAdapter {
  private readonly listeners = new Set<(flowId: string) => void>();

  constructor(
    private readonly store: ReleaseStore,
    private readonly options?: VersionedStorageOptions,
  ) {}

  onRuntimeChange(listener: (flowId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async update<T>(
    flowId: string,
    change: (
      snapshot: ReleaseSnapshot | null,
      reader: ReleaseReader,
    ) => Promise<ReleaseChange<T>>,
  ): Promise<T> {
    const { result, runtimeChanged } = await this.store.update(
      flowId,
      (snapshot, reader) => change(structuredClone(snapshot), reader),
    );
    if (runtimeChanged) {
      for (const listener of this.listeners) {
        try {
          listener(flowId);
        } catch {
          // The transition is already committed. A subscriber cannot reverse it.
        }
      }
    }
    return structuredClone(result);
  }

  async getRelease(flowId: string): Promise<FlowReleaseState | null> {
    return structuredClone(
      this.store.getRelease
        ? await this.store.getRelease(flowId)
        : ((await this.store.read(flowId))?.release ?? null),
    );
  }

  async listReleases(): Promise<FlowReleaseState[]> {
    const records = await this.store.list();
    return structuredClone(
      records
        .map(({ release }) => release)
        .sort((a, b) => a.flowId.localeCompare(b.flowId)),
    );
  }

  async getVersion(
    flowId: string,
    version: number,
  ): Promise<FlowVersionRecord | null> {
    return structuredClone(
      this.store.getVersion
        ? await this.store.getVersion(flowId, version)
        : findVersion(await this.store.read(flowId), version),
    );
  }

  async listVersions(flowId: string): Promise<FlowVersionRecord[]> {
    const snapshot = await this.store.read(flowId);
    return structuredClone(
      [...(snapshot?.versions ?? [])].sort((a, b) => b.version - a.version),
    );
  }

  async listAudit(flowId: string): Promise<FlowAuditEntry[]> {
    return structuredClone((await this.store.read(flowId))?.audit ?? []);
  }

  async getFlow(
    flowId: string,
    opts?: { version?: string },
  ): Promise<LogicDocument | null> {
    const snapshot = await this.store.read(flowId);
    const requested = opts?.version;
    if (
      requested !== undefined &&
      requested !== "latest" &&
      !/^[1-9]\d*$/.test(requested)
    )
      return null;
    const version =
      requested === "latest"
        ? latestVersion(snapshot)
        : requested
          ? Number(requested)
          : (snapshot?.release.activeVersion ?? null);
    return structuredClone(findVersion(snapshot, version)?.document ?? null);
  }

  async listFlows(): Promise<FlowSummary[]> {
    const summaries: FlowSummary[] = [];
    for (const snapshot of await this.store.list()) {
      const active = findVersion(snapshot, snapshot.release.activeVersion);
      if (active) {
        summaries.push({
          id: active.flowId,
          name: active.document.name,
          version: active.version,
          logicHash: active.logicHash,
          updatedAt: snapshot.release.lastActivatedAt ?? active.createdAt,
        });
      }
    }
    return summaries.sort((a, b) => a.id.localeCompare(b.id));
  }

  async saveDraft(
    flowId: string,
    raw: LogicDocument,
    options: SaveDraftOptions,
  ): Promise<FlowDraftState> {
    requireActor(options.actor);
    const document = prepareDocument(raw, flowId);
    return this.update(flowId, async (current) => {
      checkDraftHash(current, options.expectedDraftHash);
      if (
        options.expectedActiveVersion !== undefined &&
        options.expectedActiveVersion !==
          (current?.release.activeVersion ?? null)
      ) {
        throw new VersionConflictError(
          `Active version changed for flow "${flowId}".`,
        );
      }
      const snapshot = current ?? emptySnapshot(document);
      const { release } = snapshot;
      if (options.ownership) {
        const { domain, ownerTeam, owners, tags } = options.ownership;
        if (domain !== undefined) release.domain = domain;
        if (ownerTeam !== undefined) release.ownerTeam = ownerTeam;
        if (owners !== undefined) release.owners = [...owners];
        if (tags !== undefined) release.tags = [...tags];
      }
      const updatedAt = new Date().toISOString();
      const draft: FlowDraftState = {
        document,
        baseVersion: release.draft
          ? release.draft.baseVersion
          : release.activeVersion,
        draftHash: `sha256:${sha256Hex(canonicalizeJson(document))}`,
        logicHash: document.contract.logicHash,
        updatedAt,
        updatedBy: options.actor,
      };
      release.draft = draft;
      if (release.activeVersion === null) {
        release.name = document.name;
        release.description = document.description;
      }
      recordAudit(
        snapshot,
        "save_draft",
        draft.baseVersion,
        null,
        draft.logicHash,
        { actor: options.actor, reason: options.reason ?? "" },
        updatedAt,
      );
      return { snapshot, result: draft };
    });
  }

  async publishVersion(
    flowId: string,
    options: PublishVersionOptions,
  ): Promise<FlowVersionRecord> {
    requireActor(options.actor);
    const transition = { actor: options.actor, reason: options.reason ?? "" };
    if (options.activateImmediately) requireTransition(transition);
    return this.update(flowId, async (current, reader) => {
      const snapshot = requireSnapshot(flowId, current);
      const { release } = snapshot;
      const draft = release.draft;
      if (!draft)
        throw new FlowNotFoundError(
          `Draft for flow "${flowId}" was not found.`,
        );
      if (
        this.options?.requireIndependentReleaser &&
        options.activateImmediately
      )
        throw new Error("The activator must differ from the version author.");
      checkDraftHash(snapshot, options.expectedDraftHash);
      if (
        draft.baseVersion !== release.activeVersion &&
        !options.allowStaleBase
      ) {
        throw new VersionConflictError(
          `Draft for flow "${flowId}" is behind the active version.`,
        );
      }
      const version = latestVersion(snapshot) + 1;
      const document = { ...draft.document, version };
      await this.verify(
        document,
        reader,
        options.activateImmediately ? document : undefined,
      );
      const createdAt = new Date().toISOString();
      const record: FlowVersionRecord = {
        flowId,
        version,
        logicHash: draft.logicHash,
        document,
        changelog: options.changelog,
        parityStatus: options.parityStatus ?? "unverified",
        paritySummary: structuredClone(options.paritySummary),
        createdAt,
        createdBy: options.actor,
      };
      snapshot.versions.push(record);
      recordAudit(
        snapshot,
        "publish",
        draft.baseVersion,
        version,
        record.logicHash,
        transition,
        createdAt,
      );
      if (options.activateImmediately) {
        applyActivation(snapshot, record, transition, createdAt);
        draft.baseVersion = version;
      }
      return {
        snapshot,
        result: record,
        runtimeChanged: options.activateImmediately,
      };
    });
  }

  async activateVersion(
    flowId: string,
    version: number,
    options: ActivateVersionOptions,
  ): Promise<FlowVersionRecord> {
    requireTransition(options);
    return this.update(flowId, async (current, reader) => {
      const snapshot = requireSnapshot(flowId, current);
      if (
        options.expectedActiveVersion !== undefined &&
        options.expectedActiveVersion !== snapshot.release.activeVersion
      ) {
        throw new VersionConflictError(
          `Expected active version ${options.expectedActiveVersion}, found ${snapshot.release.activeVersion}.`,
        );
      }
      const record = findVersion(snapshot, version);
      if (!record)
        throw new FlowNotFoundError(
          `Version ${version} for flow "${flowId}" was not found.`,
        );
      if (
        this.options?.requireIndependentReleaser &&
        record.createdBy === options.actor
      )
        throw new Error("The activator must differ from the version author.");
      await this.verify(record.document, reader, record.document);
      applyActivation(snapshot, record, options, new Date().toISOString());
      return { snapshot, result: record, runtimeChanged: true };
    });
  }

  async forkDraftFromVersion(
    flowId: string,
    version: number,
    options: ForkDraftOptions,
  ): Promise<FlowDraftState> {
    const source = await this.getVersion(flowId, version);
    if (!source)
      throw new FlowNotFoundError(
        `Version ${version} for flow "${flowId}" was not found.`,
      );
    const target = options.targetFlowId ?? flowId;
    const { version: _version, ...sourceDraft } = source.document;
    const document = { ...sourceDraft, id: target };
    return this.saveDraft(target, document, options);
  }

  async exportBundle(
    flowId: string,
    version?: number,
  ): Promise<LogicPromotionBundle> {
    const signer = this.options?.promotionSigner;
    if (!signer) throw new Error("Promotion signer is required.");
    const selected = version ?? (await this.getRelease(flowId))?.activeVersion;
    const record =
      selected == null ? null : await this.getVersion(flowId, selected);
    if (!record)
      throw new FlowNotFoundError(
        `Published version for flow "${flowId}" was not found.`,
      );
    return signLogicPromotionBundle(record.document, signer);
  }

  async importBundle(
    bundle: LogicPromotionBundle,
    options: ImportBundleOptions,
  ): Promise<{ draft: FlowDraftState; version?: FlowVersionRecord }> {
    requireTransition(options);
    const signer = this.options?.promotionSigner;
    if (!signer) throw new Error("Promotion signer is required.");
    assertBoundedLogicDocument(bundle);
    await verifyLogicPromotionBundle(bundle, signer);
    const flowId = options.targetFlowId ?? bundle.document.id;
    const { version: _version, ...bundleDraft } = bundle.document;
    const raw = { ...bundleDraft, id: flowId };
    const document = prepareDocument(raw, flowId);
    return this.update(flowId, async (current, reader) => {
      checkDraftHash(current, options.expectedDraftHash);
      const snapshot = current ?? emptySnapshot(document);
      await this.verify(document, reader);
      const createdAt = new Date().toISOString();
      const draft: FlowDraftState = {
        document,
        baseVersion: snapshot.release.activeVersion,
        logicHash: document.contract.logicHash,
        draftHash: `sha256:${sha256Hex(canonicalizeJson(document))}`,
        updatedAt: createdAt,
        updatedBy: options.actor,
      };
      snapshot.release.draft = draft;
      let record: FlowVersionRecord | undefined;
      if (options.publish) {
        const version = latestVersion(snapshot) + 1;
        record = {
          flowId,
          version,
          document: { ...document, version },
          logicHash: draft.logicHash,
          parityStatus: "unverified",
          createdAt,
          createdBy: options.actor,
        };
        snapshot.versions.push(record);
        recordAudit(
          snapshot,
          "publish",
          draft.baseVersion,
          version,
          draft.logicHash,
          options,
          createdAt,
        );
      }
      recordAudit(
        snapshot,
        "bundle_import",
        draft.baseVersion,
        record?.version ?? null,
        draft.logicHash,
        options,
        createdAt,
      );
      return {
        snapshot,
        result: { draft, ...(record ? { version: record } : {}) },
      };
    });
  }

  async setRuntimeMode(
    flowId: string,
    mode: RuntimeMode,
    options: FlowTransition,
  ): Promise<FlowReleaseState> {
    requireTransition(options);
    if (mode !== "active" && mode !== "shadow" && mode !== "off")
      throw new TypeError(`Unknown runtime mode "${mode}".`);
    return this.update(flowId, async (current) => {
      const snapshot = requireSnapshot(flowId, current);
      const { release } = snapshot;
      const version = release.activeVersion;
      release.runtimeMode = mode;
      recordAudit(
        snapshot,
        "mode_change",
        version,
        version,
        findVersion(snapshot, version)?.logicHash ?? null,
        options,
        new Date().toISOString(),
      );
      return { snapshot, result: release, runtimeChanged: true };
    });
  }

  /** Compatibility entry point for callers that publish and activate in one operation. */
  async saveFlow(
    raw: LogicDocument,
    opts?: { expectedVersion?: number; author?: string },
  ): Promise<{ version: number; logicHash: string }> {
    if (this.options?.requireIndependentReleaser) {
      throw new VersionConflictError(
        "saveFlow cannot activate a version when independent release is required. Save a draft, publish it, and have an independent releaser activate it.",
      );
    }
    const document = prepareDocument(raw, raw.id);
    return this.update(document.id, async (current, reader) => {
      const currentVersion = latestVersion(current);
      if (
        opts?.expectedVersion !== undefined &&
        opts.expectedVersion !== currentVersion
      ) {
        throw new VersionConflictError(
          `Optimistic concurrency conflict for flow "${document.id}": expected version ${opts.expectedVersion}, actual version ${currentVersion}.`,
        );
      }
      const snapshot = current ?? emptySnapshot(document);
      const createdAt = new Date().toISOString();
      const actor = opts?.author?.trim() || "legacy";
      const version = currentVersion + 1;
      const published = { ...document, version };
      if (this.options) await this.verify(published, reader, published);
      const record: FlowVersionRecord = {
        flowId: document.id,
        version,
        logicHash: document.contract.logicHash,
        document: published,
        parityStatus: "unverified",
        createdAt,
        createdBy: actor,
      };
      snapshot.versions.push(record);
      if (!current) snapshot.release.runtimeMode = "active";
      const transition = { actor, reason: "Legacy saveFlow" };
      recordAudit(
        snapshot,
        "publish",
        snapshot.release.activeVersion,
        version,
        record.logicHash,
        transition,
        createdAt,
      );
      applyActivation(snapshot, record, transition, createdAt);
      return {
        snapshot,
        result: { version, logicHash: record.logicHash },
        runtimeChanged: true,
      };
    });
  }

  private async verify(
    document: LogicDocument,
    reader: ReleaseReader,
    candidate?: LogicDocument,
  ): Promise<void> {
    const errors: StaticDiagnostic[] = [];
    const releases = new Map<string, Promise<ReleaseSnapshot | null>>();
    const isCandidate = (ref: SubflowRef) =>
      candidate?.id === ref.flowId &&
      (ref.version === undefined ||
        ref.version === "latest" ||
        ref.version === String(candidate.version));
    const resolve = async (ref: SubflowRef): Promise<LogicDocument | null> => {
      if (isCandidate(ref)) return candidate ?? null;
      let pending = releases.get(ref.flowId);
      if (!pending) {
        pending = reader.read(ref.flowId);
        releases.set(ref.flowId, pending);
      }
      const release = await pending;
      const version =
        ref.version === undefined || ref.version === "latest"
          ? (release?.release.activeVersion ?? null)
          : Number(ref.version);
      const stored = findVersion(release, version);
      return (
        stored?.document ??
        (await this.options?.subflowResolver?.resolveSubflow(ref)) ??
        null
      );
    };

    const inspect = async (root: LogicDocument, affectedOnly: boolean) => {
      const subflows: Record<string, LogicDocument> = Object.create(null);
      const diagnostics: StaticDiagnostic[] = [];
      const checked = new Map<string, LogicDocument>();
      let affected = false;
      const report = (code: string, message: string, stateId?: string) => {
        diagnostics.push({ severity: "error", code, message, stateId });
      };
      const walk = async (parent: LogicDocument, path: readonly string[]) => {
        for (const [stateId, node] of Object.entries(parent.logic.states)) {
          if (node.kind !== "subflow") continue;
          const ref = node.flowRef;
          const key = formatSubflowKey(ref);
          if (isCandidate(ref)) affected = true;
          if (path.includes(ref.flowId)) {
            report(
              "SUBFLOW_CYCLE",
              `Subflow cycle detected involving "${key}".`,
              stateId,
            );
            continue;
          }
          if (path.length > MAX_SUBFLOW_DEPTH) {
            report(
              "SUBFLOW_DEPTH_LIMIT",
              `Subflow "${key}" exceeds the depth limit.`,
              stateId,
            );
            continue;
          }
          const child = subflows[key] ?? (await resolve(ref));
          if (
            !child ||
            child.id !== ref.flowId ||
            (ref.version !== undefined &&
              ref.version !== "latest" &&
              String(child.version ?? 1) !== ref.version)
          ) {
            report(
              "SUBFLOW_NOT_RESOLVED",
              `Subflow "${key}" could not be resolved.`,
              stateId,
            );
            continue;
          }
          subflows[key] = child;
          checked.set(key, child);
          if (!node.defaultTarget) {
            const declaredPorts = Object.keys(child.interface.exitPorts);
            const terminalPorts = Object.values(child.logic.states).flatMap(
              (state) => (state.kind === "terminal" ? [state.exitPort] : []),
            );
            for (const port of new Set([...declaredPorts, ...terminalPorts])) {
              if (!Object.hasOwn(node.outputRoutes, port)) {
                report(
                  "SUBFLOW_EXIT_NOT_ROUTED",
                  `Subflow "${key}" can exit at "${port}", which has no route.`,
                  stateId,
                );
              }
            }
          }
          await walk(child, [...path, child.id]);
        }
      };
      await walk(root, [root.id]);
      if (affectedOnly && !affected) return;
      for (const item of [root, ...checked.values()]) {
        if (computeLogicHash(item.logic) !== item.contract.logicHash) {
          report(
            "LOGIC_HASH_MISMATCH",
            `Flow "${item.id}" does not match its stored logic hash.`,
          );
        }
        diagnostics.push(
          ...analyzeLogicDocument(item, this.options?.catalog, subflows).filter(
            (d) => d.severity === "error",
          ),
        );
      }
      errors.push(
        ...diagnostics.map((diagnostic) =>
          affectedOnly
            ? {
                ...diagnostic,
                message: `Dependent flow "${root.id}": ${diagnostic.message}`,
              }
            : diagnostic,
        ),
      );
    };

    await inspect(document, false);
    if (candidate && errors.length === 0) {
      for (const snapshot of await reader.list()) {
        if (snapshot.release.flowId === candidate.id) continue;
        const active = findVersion(snapshot, snapshot.release.activeVersion);
        if (active) await inspect(active.document, true);
      }
    }
    if (errors.length) throw new FlowVerificationError(errors);
  }
}
