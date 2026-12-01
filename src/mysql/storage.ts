import {
  type ReleaseChange,
  ReleaseLifecycle,
  type ReleaseReader,
  type ReleaseSnapshot,
  type ReleaseStore,
} from "../connector/release-lifecycle";
import type {
  ExecutionAuditStore,
  ExecutionReceipt,
  FlowAuditEntry,
  FlowReleaseState,
  FlowVersionRecord,
  VersionedStorageOptions,
} from "../core/ports";
import { assertSafeIdentifier } from "./adapter";

const exactFlowId =
  "flow_id = ? AND CAST(flow_id AS BINARY) = CAST(? AS BINARY)";

interface Connection {
  query(sql: string, values?: unknown[]): Promise<unknown>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
}
interface Pool {
  getConnection(): Promise<Connection>;
  query(sql: string, values?: unknown[]): Promise<unknown>;
}
export interface MySqlStorageAdapterOptions extends VersionedStorageOptions {
  client: unknown;
  tablePrefix?: string;
}

function rows(result: unknown): Record<string, unknown>[] {
  if (!Array.isArray(result)) throw new TypeError("Expected MySQL rows.");
  return (Array.isArray(result[0]) ? result[0] : result) as Record<
    string,
    unknown
  >[];
}
function json<T>(value: unknown): T {
  return (typeof value === "string" ? JSON.parse(value) : value) as T;
}

function decodeReceiptIdentity(
  value: string,
): Pick<ExecutionReceipt, "executionId" | "traceId"> {
  // Use the existing primary-key column without altering existing installations.
  const separator = value.indexOf(":");
  return separator === -1
    ? { traceId: value }
    : {
        executionId: value.slice(0, separator),
        traceId: value.slice(separator + 1),
      };
}

function releaseRow(row: Record<string, unknown>): FlowReleaseState {
  const document =
    row.draft_doc == null
      ? null
      : json<FlowVersionRecord["document"]>(row.draft_doc);
  return {
    flowId: String(row.flow_id),
    name: String(row.name),
    ...(row.domain == null ? {} : { domain: String(row.domain) }),
    ...(row.description == null
      ? {}
      : { description: String(row.description) }),
    ...(row.owner_team == null ? {} : { ownerTeam: String(row.owner_team) }),
    ...(row.owners_json == null
      ? {}
      : { owners: json<string[]>(row.owners_json) }),
    ...(row.tags_json == null ? {} : { tags: json<string[]>(row.tags_json) }),
    activeVersion:
      row.active_version == null ? null : Number(row.active_version),
    runtimeMode: row.runtime_mode as FlowReleaseState["runtimeMode"],
    draft: document
      ? {
          document,
          baseVersion:
            row.draft_base_version == null
              ? null
              : Number(row.draft_base_version),
          logicHash: document.contract.logicHash,
          draftHash: String(row.draft_hash),
          updatedAt: String(row.draft_updated_at),
          updatedBy: String(row.draft_updated_by),
        }
      : null,
    lastActivatedAt:
      row.last_activated_at == null ? null : String(row.last_activated_at),
    lastActivatedBy:
      row.last_activated_by == null ? null : String(row.last_activated_by),
  };
}
function versionRow(row: Record<string, unknown>): FlowVersionRecord {
  return {
    flowId: String(row.flow_id),
    version: Number(row.version),
    logicHash: String(row.logic_hash),
    document: json(row.document_json),
    ...(row.changelog == null ? {} : { changelog: String(row.changelog) }),
    parityStatus: row.parity_status as FlowVersionRecord["parityStatus"],
    ...(row.parity_summary_json == null
      ? {}
      : { paritySummary: json(row.parity_summary_json) }),
    createdBy: row.created_by == null ? null : String(row.created_by),
    createdAt: String(row.created_at),
  };
}
function auditRow(row: Record<string, unknown>): FlowAuditEntry {
  return {
    flowId: String(row.flow_id),
    action: row.action as FlowAuditEntry["action"],
    fromVersion: row.from_version == null ? null : Number(row.from_version),
    toVersion: row.to_version == null ? null : Number(row.to_version),
    logicHash: row.logic_hash == null ? null : String(row.logic_hash),
    actor: String(row.actor),
    reason: String(row.reason),
    createdAt: String(row.created_at),
  };
}

class MySqlReleaseStore implements ReleaseStore {
  readonly flows: string;
  readonly versions: string;
  readonly audit: string;
  readonly executions: string;
  constructor(
    readonly pool: Pool,
    prefix: string,
  ) {
    this.flows = `\`${assertSafeIdentifier(`${prefix}flows`, "table")}\``;
    this.versions = `\`${assertSafeIdentifier(`${prefix}versions`, "table")}\``;
    this.audit = `\`${assertSafeIdentifier(`${prefix}audit`, "table")}\``;
    this.executions = `\`${assertSafeIdentifier(`${prefix}executions`, "table")}\``;
  }
  private reader(
    client: Pick<Connection, "query">,
    lock = false,
  ): ReleaseReader {
    const read = async (id: string): Promise<ReleaseSnapshot | null> => {
      const flow = rows(
        await client.query(
          `SELECT * FROM ${this.flows} WHERE ${exactFlowId}${lock ? " FOR UPDATE" : ""}`,
          [id, id],
        ),
      )[0];
      if (!flow || flow.name == null) return null;
      const versions = rows(
        await client.query(
          `SELECT * FROM ${this.versions} WHERE ${exactFlowId} ORDER BY version${lock ? " FOR UPDATE" : ""}`,
          [id, id],
        ),
      );
      const audit = rows(
        await client.query(
          `SELECT * FROM ${this.audit} WHERE ${exactFlowId} ORDER BY id${lock ? " FOR UPDATE" : ""}`,
          [id, id],
        ),
      );
      return {
        release: releaseRow(flow),
        versions: versions.map(versionRow),
        audit: audit.map(auditRow),
      };
    };
    return {
      read,
      list: async () => {
        const ids = rows(
          await client.query(
            `SELECT flow_id FROM ${this.flows} WHERE name IS NOT NULL ORDER BY flow_id${lock ? " FOR UPDATE" : ""}`,
          ),
        );
        return (
          await Promise.all(ids.map((r) => read(String(r.flow_id))))
        ).filter((s): s is ReleaseSnapshot => s !== null);
      },
    };
  }
  private async consistentRead<T>(
    operation: (reader: ReleaseReader) => Promise<T>,
  ): Promise<T> {
    const conn = await this.pool.getConnection();
    try {
      await conn.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      await conn.beginTransaction();
      const result = await operation(this.reader(conn));
      await conn.commit();
      return result;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }
  read(id: string) {
    return this.consistentRead((reader) => reader.read(id));
  }
  list() {
    return this.consistentRead((reader) => reader.list());
  }
  async getRelease(id: string): Promise<FlowReleaseState | null> {
    const row = rows(
      await this.pool.query(
        `SELECT * FROM ${this.flows} WHERE ${exactFlowId}`,
        [id, id],
      ),
    )[0];
    return row?.name == null ? null : releaseRow(row);
  }
  async getVersion(
    id: string,
    version: number,
  ): Promise<FlowVersionRecord | null> {
    const row = rows(
      await this.pool.query(
        `SELECT * FROM ${this.versions} WHERE ${exactFlowId} AND version = ?`,
        [id, id, version],
      ),
    )[0];
    return row ? versionRow(row) : null;
  }
  async update<T>(
    id: string,
    change: (
      current: ReleaseSnapshot | null,
      reader: ReleaseReader,
    ) => Promise<ReleaseChange<T>>,
  ): Promise<Omit<ReleaseChange<T>, "snapshot">> {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO ${this.flows} (flow_id) VALUES (?) ON DUPLICATE KEY UPDATE flow_id = flow_id`,
        [id],
      );
      const locked = rows(
        await conn.query(
          `SELECT flow_id FROM ${this.flows} WHERE ${exactFlowId} FOR UPDATE`,
          [id, id],
        ),
      );
      if (!locked.length)
        throw new Error("Flow ID conflicts with the existing MySQL collation.");
      const reader = this.reader(conn, true);
      const previous = await reader.read(id);
      const { snapshot, ...outcome } = await change(previous, reader);
      const release = snapshot.release;
      await conn.query(
        `UPDATE ${this.flows} SET name=?, domain=?, description=?, owner_team=?, owners_json=?, tags_json=?, active_version=?, draft_doc=?, draft_base_version=?, draft_hash=?, draft_updated_at=?, draft_updated_by=?, runtime_mode=?, last_activated_at=?, last_activated_by=? WHERE ${exactFlowId}`,
        [
          release.name,
          release.domain ?? null,
          release.description ?? null,
          release.ownerTeam ?? null,
          release.owners ? JSON.stringify(release.owners) : null,
          release.tags ? JSON.stringify(release.tags) : null,
          release.activeVersion,
          release.draft ? JSON.stringify(release.draft.document) : null,
          release.draft?.baseVersion ?? null,
          release.draft?.draftHash ?? null,
          release.draft?.updatedAt ?? null,
          release.draft?.updatedBy ?? null,
          release.runtimeMode,
          release.lastActivatedAt,
          release.lastActivatedBy,
          id,
          id,
        ],
      );
      for (const record of snapshot.versions.slice(
        previous?.versions.length ?? 0,
      )) {
        await conn.query(
          `INSERT INTO ${this.versions} (flow_id, version, logic_hash, document_json, changelog, parity_status, parity_summary_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            record.version,
            record.logicHash,
            JSON.stringify(record.document),
            record.changelog ?? null,
            record.parityStatus,
            record.paritySummary == null
              ? null
              : JSON.stringify(record.paritySummary),
            record.createdBy,
            record.createdAt,
          ],
        );
      }
      for (const entry of snapshot.audit.slice(previous?.audit.length ?? 0)) {
        await conn.query(
          `INSERT INTO ${this.audit} (flow_id, action, from_version, to_version, logic_hash, actor, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            entry.action,
            entry.fromVersion,
            entry.toVersion,
            entry.logicHash,
            entry.actor,
            entry.reason,
            entry.createdAt,
          ],
        );
      }
      await conn.commit();
      return outcome;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }
}

/** DDL is explicit: applications must call ensureTables during provisioning, never at construction. */
export class MySqlStorageAdapter
  extends ReleaseLifecycle
  implements ExecutionAuditStore
{
  private readonly sql: MySqlReleaseStore;
  constructor(options: MySqlStorageAdapterOptions) {
    const sql = new MySqlReleaseStore(
      options.client as Pool,
      options.tablePrefix ?? "logic_flow_",
    );
    super(sql, options);
    this.sql = sql;
  }
  async ensureTables(): Promise<void> {
    const { pool, flows, versions, audit, executions } = this.sql;
    await pool.query(
      `CREATE TABLE IF NOT EXISTS ${flows} (flow_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PRIMARY KEY, name TEXT NULL, domain VARCHAR(191) NULL, description TEXT NULL, owner_team VARCHAR(191) NULL, owners_json JSON NULL, tags_json JSON NULL, active_version INT NULL, draft_doc JSON NULL, draft_base_version INT NULL, draft_hash VARCHAR(80) NULL, draft_updated_at VARCHAR(40) NULL, draft_updated_by VARCHAR(191) NULL, runtime_mode ENUM('active', 'shadow', 'off') NOT NULL DEFAULT 'off', bindings_json JSON NULL, last_activated_at VARCHAR(40) NULL, last_activated_by VARCHAR(191) NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB`,
    );
    await pool.query(
      `CREATE TABLE IF NOT EXISTS ${versions} (flow_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, version INT NOT NULL, logic_hash VARCHAR(80) NOT NULL, document_json JSON NOT NULL, changelog TEXT NULL, parity_status ENUM('unverified', 'passed', 'failed') NOT NULL, parity_summary_json JSON NULL, created_by VARCHAR(191) NULL, created_at VARCHAR(40) NOT NULL, PRIMARY KEY(flow_id, version)) ENGINE=InnoDB`,
    );
    await pool.query(
      `CREATE TABLE IF NOT EXISTS ${audit} (id BIGINT AUTO_INCREMENT PRIMARY KEY, flow_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, action VARCHAR(32) NOT NULL, from_version INT NULL, to_version INT NULL, logic_hash VARCHAR(80) NULL, actor VARCHAR(191) NOT NULL, reason TEXT NOT NULL, created_at VARCHAR(40) NOT NULL, INDEX(flow_id, id)) ENGINE=InnoDB`,
    );
    await pool.query(
      `CREATE TABLE IF NOT EXISTS ${executions} (trace_id VARCHAR(191) PRIMARY KEY, flow_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, version INT NULL, logic_hash VARCHAR(80) NOT NULL, mode ENUM('active', 'shadow', 'dry_run') NOT NULL, entity_ids_json JSON NULL, redacted_snapshot_json JSON NULL, redacted_snapshot_hash VARCHAR(80) NULL, exit_port VARCHAR(191) NULL, outcome_json JSON NULL, shadow_match TINYINT NULL, cause_json JSON NULL, spans_json JSON NOT NULL, trace_json JSON NULL, duration_ms DOUBLE NOT NULL, executed_at VARCHAR(40) NOT NULL, INDEX(flow_id, executed_at)) ENGINE=InnoDB`,
    );
  }
  async recordExecution(r: ExecutionReceipt): Promise<void> {
    await this.sql.pool.query(
      `INSERT INTO ${this.sql.executions} (trace_id, flow_id, version, logic_hash, mode, entity_ids_json, redacted_snapshot_json, redacted_snapshot_hash, exit_port, outcome_json, shadow_match, cause_json, spans_json, trace_json, duration_ms, executed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        r.executionId ? `${r.executionId}:${r.traceId}` : r.traceId,
        r.flowId,
        r.version,
        r.logicHash,
        r.mode,
        r.entityIds ? JSON.stringify(r.entityIds) : null,
        r.redactedSnapshot ? JSON.stringify(r.redactedSnapshot) : null,
        r.redactedSnapshotHash ?? null,
        r.exitPort,
        r.outcome ? JSON.stringify(r.outcome) : null,
        r.shadowMatch == null ? null : Number(r.shadowMatch),
        r.cause ? JSON.stringify(r.cause) : null,
        JSON.stringify(r.spans),
        r.trace ? JSON.stringify(r.trace) : null,
        r.durationMs,
        r.executedAt,
      ],
    );
  }
  async listExecutions(
    flowId: string,
    options?: { limit?: number },
  ): Promise<ExecutionReceipt[]> {
    const limit = Math.max(
      0,
      Math.min(10000, Math.floor(options?.limit ?? 100)),
    );
    return rows(
      await this.sql.pool.query(
        `SELECT * FROM ${this.sql.executions} WHERE ${exactFlowId} ORDER BY executed_at DESC LIMIT ?`,
        [flowId, flowId, limit],
      ),
    ).map(
      (r): ExecutionReceipt => ({
        ...decodeReceiptIdentity(String(r.trace_id)),
        flowId: String(r.flow_id),
        version: r.version == null ? null : Number(r.version),
        logicHash: String(r.logic_hash),
        mode: r.mode as ExecutionReceipt["mode"],
        ...(r.entity_ids_json == null
          ? {}
          : { entityIds: json(r.entity_ids_json) }),
        ...(r.redacted_snapshot_json == null
          ? {}
          : { redactedSnapshot: json(r.redacted_snapshot_json) }),
        ...(r.redacted_snapshot_hash == null
          ? {}
          : { redactedSnapshotHash: String(r.redacted_snapshot_hash) }),
        exitPort: r.exit_port == null ? null : String(r.exit_port),
        ...(r.outcome_json == null ? {} : { outcome: json(r.outcome_json) }),
        ...(r.shadow_match == null
          ? {}
          : { shadowMatch: Boolean(r.shadow_match) }),
        ...(r.cause_json == null ? {} : { cause: json(r.cause_json) }),
        spans: json(r.spans_json),
        ...(r.trace_json == null ? {} : { trace: json(r.trace_json) }),
        durationMs: Number(r.duration_ms),
        executedAt: String(r.executed_at),
      }),
    );
  }
}
