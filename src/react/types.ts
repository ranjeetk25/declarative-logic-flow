import type { BulkRunResult, ParityCheckReport } from "../contract/types";
import type { FactCatalog } from "../core/catalog";
import type {
  FactSnapshot,
  FlowCapability,
  FlowDraftState,
  FlowReleaseState,
  FlowVersionRecord,
  PublishVersionOptions,
  SaveDraftOptions,
} from "../core/ports";
import type {
  EvaluationInput,
  EvaluationResult,
  LogicDocument,
  StaticDiagnostic,
} from "../core/types";
import type { QaAutomationPack } from "../qa/types";

/** Version-aware callbacks. The host supplies the authenticated actor. */
export interface LogicStudioRelease {
  state: FlowReleaseState;
  activeDocument: LogicDocument | null;
  onSaveDraft: (
    document: LogicDocument,
    options: Pick<SaveDraftOptions, "expectedDraftHash">,
  ) => Promise<FlowDraftState>;
  onPublishVersion: (
    options: Pick<
      PublishVersionOptions,
      "changelog" | "expectedDraftHash" | "allowStaleBase"
    >,
  ) => Promise<FlowVersionRecord>;
}

export interface LogicStudioProps {
  /** Controlled or initial logic document. */
  value: LogicDocument;
  onChange?: (next: LogicDocument) => void;
  /** Host project's FactCatalog (admissions, payments, lms, etc.). */
  catalog: FactCatalog;
  /** Optional pre-resolved subflows for inspecting/linking `subflow` nodes. */
  availableSubflows?: ReadonlyArray<{
    id: string;
    name: string;
    version: number;
    logicHash: string;
  }>;
  /** Optional documents for resolving subflow calls during Playground evaluation. */
  subflows?: EvaluationInput["subflows"];
  onOpenSubflow?: (flowId: string, version?: string) => void;
  onCreateSubflow?: (extracted: LogicDocument) => Promise<void> | void;
  /** Optional host integration hooks for live DB snapshots and 3-tier parity checks. */
  onLoadRealSnapshot?: (
    entityIds: Record<string, string | number>,
  ) => Promise<FactSnapshot>;
  onVerifyApiParity?: (doc: LogicDocument) => Promise<ParityCheckReport>;
  onExportQaPack?: (pack: QaAutomationPack) => void;
  onSave?: (doc: LogicDocument) => Promise<void> | void;
  onPublish?: (doc: LogicDocument) => Promise<void> | void;
  /** When supplied, replaces the legacy save and publish actions with draft controls. */
  release?: LogicStudioRelease;
  readOnly?: boolean;
  /** UI capability; host endpoints must enforce authorization independently. Defaults to legacy authoring behavior. */
  capability?: FlowCapability;
  /** Default view complexity mode. Defaults to false (Simple mode for ops/product users). */
  defaultAdvancedMode?: boolean;
  advancedMode?: boolean;
  onAdvancedModeChange?: (advanced: boolean) => void;
  className?: string;
}

export interface StudioEvaluationViewState {
  snapshot: FactSnapshot;
  result: EvaluationResult | null;
  diagnostics: StaticDiagnostic[];
  bulkResult: BulkRunResult | null;
}
