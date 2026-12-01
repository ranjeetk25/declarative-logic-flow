import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  ExecutionAuditStore,
  ExecutionReceipt,
  VersionedStorageOptions,
} from "../core/ports";
import type { LogicDocument } from "../core/types";
import { parseLogicDocument } from "../schema";
import {
  type ReleaseChange,
  ReleaseLifecycle,
  type ReleaseReader,
  type ReleaseSnapshot,
  type ReleaseStore,
  legacyReleaseSnapshot,
} from "./release-lifecycle";

const SAFE_FLOW_ID_RE = /^[a-zA-Z0-9._-]+$/;
const FLOW_EXTENSION = ".flow.json";
const RELEASE_EXTENSION = ".release.json";

function isEnoentError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

/** Validate a flow identifier before using it as a path component. */
export function assertSafeFlowId(flowId: string): void {
  if (
    flowId === "." ||
    flowId.includes("..") ||
    !SAFE_FLOW_ID_RE.test(flowId)
  ) {
    throw new Error(
      `Unsafe flowId "${flowId}": must match ${SAFE_FLOW_ID_RE.source} and cannot contain "..".`,
    );
  }
}

class WriteQueue {
  private pending = Promise.resolve();

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

type Change<T> = (
  current: ReleaseSnapshot | null,
  reader: ReleaseReader,
) => Promise<ReleaseChange<T>>;

class MemoryReleaseStore implements ReleaseStore {
  private readonly releases = new Map<string, ReleaseSnapshot>();
  private readonly writes = new WriteQueue();

  constructor(documents?: readonly LogicDocument[]) {
    for (const raw of documents ?? []) {
      const seed = legacyReleaseSnapshot(
        structuredClone(parseLogicDocument(raw)),
        new Date().toISOString(),
      );
      const { flowId } = seed.release;
      const existing = this.releases.get(flowId);
      if (!existing) {
        this.releases.set(flowId, seed);
        continue;
      }
      const record = seed.versions[0];
      if (!record) continue;
      existing.versions = existing.versions.filter(
        ({ version }) => version !== record.version,
      );
      existing.versions.push(record);
      if (record.version >= (existing.release.activeVersion ?? 0))
        existing.release = seed.release;
    }
  }

  async read(flowId: string): Promise<ReleaseSnapshot | null> {
    return this.releases.get(flowId) ?? null;
  }

  async list(): Promise<ReleaseSnapshot[]> {
    return [...this.releases.values()];
  }

  update<T>(
    flowId: string,
    change: Change<T>,
  ): Promise<Omit<ReleaseChange<T>, "snapshot">> {
    return this.writes.run(async () => {
      const { snapshot, ...outcome } = await change(
        await this.read(flowId),
        this,
      );
      this.releases.set(flowId, snapshot);
      return outcome;
    });
  }
}

/** In-memory versioned storage with isolated reads and serialized release transitions. */
export class MemoryStorageAdapter
  extends ReleaseLifecycle
  implements ExecutionAuditStore
{
  private readonly executions = new Map<string, ExecutionReceipt>();
  constructor(
    initialDocuments?: readonly LogicDocument[],
    options?: VersionedStorageOptions,
  ) {
    super(new MemoryReleaseStore(initialDocuments), options);
  }

  async recordExecution(receipt: ExecutionReceipt): Promise<void> {
    const id = receipt.executionId ?? receipt.traceId;
    if (this.executions.has(id))
      throw new Error(`Execution receipt "${id}" already exists.`);
    this.executions.set(id, structuredClone(receipt));
  }
  async listExecutions(
    flowId: string,
    options?: { limit?: number },
  ): Promise<ExecutionReceipt[]> {
    return structuredClone(
      [...this.executions.values()]
        .filter((item) => item.flowId === flowId)
        .sort((a, b) => b.executedAt.localeCompare(a.executedAt))
        .slice(0, options?.limit ?? 100),
    );
  }
}

const directoryQueues = new Map<string, WriteQueue>();

async function filesIn(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch (error) {
    if (isEnoentError(error)) return [];
    throw error;
  }
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if (isEnoentError(error)) return null;
    throw error;
  }
}

async function atomicWrite(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

class FileReleaseStore implements ReleaseStore {
  private readonly directory: string;
  private readonly releasesDir: string;
  private readonly versionsDir: string;
  private readonly writes: WriteQueue;

  constructor(directory: string) {
    this.directory = resolve(directory);
    this.releasesDir = join(this.directory, ".releases");
    this.versionsDir = join(this.directory, ".versions");
    const writes = directoryQueues.get(this.directory) ?? new WriteQueue();
    directoryQueues.set(this.directory, writes);
    this.writes = writes;
  }

  // A single directory lock also protects cross-flow reference validation. A
  // crashed writer leaves the lock in place: fail closed rather than guessing
  // that another process is dead and permitting concurrent commits.
  private async withDirectoryLock<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(this.directory, { recursive: true });
    const lock = join(this.directory, ".release-write-lock");
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        await mkdir(lock);
        break;
      } catch (error) {
        if (
          !(
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "EEXIST"
          )
        )
          throw error;
        if (Date.now() >= deadline)
          throw new Error(
            `Timed out waiting for release lock ${lock}; check for a stopped writer before removing it.`,
          );
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    try {
      return await operation();
    } finally {
      await rm(lock, { recursive: true, force: true });
    }
  }

  private async readLegacyFile(path: string): Promise<ReleaseSnapshot | null> {
    const raw = await readJson<unknown>(path);
    if (raw === null) return null;
    return legacyReleaseSnapshot(
      parseLogicDocument(raw),
      (await stat(path)).mtime.toISOString(),
    );
  }

  private async readLegacyVersions(
    snapshot: ReleaseSnapshot,
  ): Promise<ReleaseSnapshot> {
    const prefix = `${snapshot.release.flowId}.v`;
    for (const file of await filesIn(this.versionsDir)) {
      if (!file.startsWith(prefix) || !file.endsWith(FLOW_EXTENSION)) continue;
      const version = file.slice(prefix.length, -FLOW_EXTENSION.length);
      if (!/^[1-9]\d*$/.test(version)) continue;
      const historical = await this.readLegacyFile(
        join(this.versionsDir, file),
      );
      if (!historical || historical.release.flowId !== snapshot.release.flowId)
        continue;
      const record = historical.versions[0];
      if (!record) continue;
      if (
        String(record.version) !== version ||
        snapshot.versions.some((item) => item.version === record.version)
      )
        continue;
      snapshot.versions.push(record);
    }
    return snapshot;
  }

  async read(flowId: string): Promise<ReleaseSnapshot | null> {
    assertSafeFlowId(flowId);
    const stored = await readJson<ReleaseSnapshot>(
      join(this.releasesDir, `${flowId}${RELEASE_EXTENSION}`),
    );
    if (stored) return stored;
    const canonicalName = `${flowId}${FLOW_EXTENSION}`;
    const canonical = await this.readLegacyFile(
      join(this.directory, canonicalName),
    );
    if (canonical?.release.flowId === flowId)
      return this.readLegacyVersions(canonical);

    let latest: ReleaseSnapshot | null = null;
    for (const file of await filesIn(this.directory)) {
      if (!file.endsWith(FLOW_EXTENSION) || file === canonicalName) continue;
      const candidate = await this.readLegacyFile(join(this.directory, file));
      if (candidate?.release.flowId !== flowId) continue;
      if (
        (candidate.release.activeVersion ?? 0) >
        (latest?.release.activeVersion ?? 0)
      )
        latest = candidate;
    }
    return latest ? this.readLegacyVersions(latest) : null;
  }

  async list(): Promise<ReleaseSnapshot[]> {
    const releases = new Map<string, ReleaseSnapshot>();
    for (const file of await filesIn(this.releasesDir)) {
      if (!file.endsWith(RELEASE_EXTENSION)) continue;
      const stored = await readJson<ReleaseSnapshot>(
        join(this.releasesDir, file),
      );
      if (stored) releases.set(stored.release.flowId, stored);
    }
    const legacyIds = new Set<string>();
    for (const file of await filesIn(this.directory)) {
      if (!file.endsWith(FLOW_EXTENSION)) continue;
      const stored = await this.readLegacyFile(join(this.directory, file));
      if (stored && !releases.has(stored.release.flowId))
        legacyIds.add(stored.release.flowId);
    }
    for (const flowId of legacyIds) {
      const stored = await this.read(flowId);
      if (stored) releases.set(flowId, stored);
    }
    return [...releases.values()];
  }

  update<T>(
    flowId: string,
    change: Change<T>,
  ): Promise<Omit<ReleaseChange<T>, "snapshot">> {
    assertSafeFlowId(flowId);
    return this.writes.run(() =>
      this.withDirectoryLock(async () => {
        const { snapshot, ...outcome } = await change(
          await this.read(flowId),
          this,
        );
        await mkdir(this.releasesDir, { recursive: true });
        await atomicWrite(
          join(this.releasesDir, `${flowId}${RELEASE_EXTENSION}`),
          snapshot,
        );
        return outcome;
      }),
    );
  }

  mirrorLegacyFiles(flowId: string, version?: number): Promise<void> {
    return this.writes.run(() =>
      this.withDirectoryLock(async () => {
        const snapshot = await this.read(flowId);
        if (!snapshot) return;
        const records = snapshot.versions.filter(
          (record) => version === undefined || record.version === version,
        );
        if (!records.length) return;
        await mkdir(this.versionsDir, { recursive: true });
        for (const record of records) {
          await atomicWrite(
            join(
              this.versionsDir,
              `${flowId}.v${record.version}${FLOW_EXTENSION}`,
            ),
            record.document,
          );
          if (snapshot.release.activeVersion === record.version) {
            await atomicWrite(
              join(this.directory, `${flowId}${FLOW_EXTENSION}`),
              record.document,
            );
          }
        }
      }),
    );
  }
}

/** Filesystem storage with atomic release records and backwards-compatible `.flow.json` reads. */
export class FileStorageAdapter
  extends ReleaseLifecycle
  implements ExecutionAuditStore
{
  private readonly files: FileReleaseStore;
  private readonly executionDir: string;

  constructor(directory: string, options?: VersionedStorageOptions) {
    const files = new FileReleaseStore(directory);
    super(files, options);
    this.files = files;
    this.executionDir = join(resolve(directory), ".executions");
  }

  async recordExecution(receipt: ExecutionReceipt): Promise<void> {
    const id = receipt.executionId ?? receipt.traceId;
    assertSafeFlowId(id);
    await mkdir(this.executionDir, { recursive: true });
    const target = join(this.executionDir, `${id}.json`);
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(receipt), {
        encoding: "utf8",
        flag: "wx",
      });
      await link(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  async listExecutions(
    flowId: string,
    options?: { limit?: number },
  ): Promise<ExecutionReceipt[]> {
    const records = await Promise.all(
      (await filesIn(this.executionDir))
        .filter((file) => file.endsWith(".json"))
        .map((file) =>
          readJson<ExecutionReceipt>(join(this.executionDir, file)),
        ),
    );
    return records
      .filter(
        (item): item is ExecutionReceipt =>
          item !== null && item.flowId === flowId,
      )
      .sort((a, b) => b.executedAt.localeCompare(a.executedAt))
      .slice(0, options?.limit ?? 100);
  }

  override async getFlow(
    flowId: string,
    opts?: { version?: string },
  ): Promise<LogicDocument | null> {
    const version = opts?.version;
    if (
      version !== undefined &&
      (version.includes("..") || /[/\\\0]/.test(version))
    ) {
      throw new Error(`Unsafe version specifier "${version}".`);
    }
    return super.getFlow(flowId, opts);
  }

  override async saveFlow(
    document: LogicDocument,
    opts?: { expectedVersion?: number; author?: string },
  ) {
    assertSafeFlowId(document.id);
    const saved = await super.saveFlow(document, opts);
    try {
      await this.files.mirrorLegacyFiles(document.id, saved.version);
    } catch {
      // The release is committed. Repair projections separately without retrying the save.
    }
    return saved;
  }

  /** Rebuild legacy projections from the authoritative release after a mirror failure. */
  repairLegacyFiles(flowId: string): Promise<void> {
    assertSafeFlowId(flowId);
    return this.files.mirrorLegacyFiles(flowId);
  }
}
