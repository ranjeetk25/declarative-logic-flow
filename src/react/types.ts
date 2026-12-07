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

export type StudioLensView = "explain" | "policy" | "logic" | "trust";

export interface StudioWorkspaceScenario {
  label: string;
  snapshot: FactSnapshot;
  clock: EvaluationInput["clock"];
  event?: EvaluationInput["event"];
  currentState?: EvaluationInput["currentState"];
}

export interface StudioServiceRule {
  flowId: string;
  ruleId: string;
  source?: string;
  label?: string;
}

export interface StudioParityReport {
  flowId?: string;
  logicHash?: string;
  suiteName?: string;
  suites?: number;
  totalAssertions: number;
  passedAssertions?: number;
  diffs: number;
  ranAt?: string;
  serviceRevision?: string;
  timezone?: string | null;
  catalogVersion?: string;
  seededCases?: number;
  propertyCases?: number;
  runner?: string;
  serviceRules?: StudioServiceRule[];
  serviceRuleInventoryComplete?: boolean;
  summary?: string;
}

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
  /** Last saved version for identifying changes in a controlled draft. */
  baselineDocument?: LogicDocument;
  /** File name or other host-specific destination shown while editing. */
  editTarget?: string;
  /** Optional parent composition to preview with the selected child draft. */
  parentPreviewDocument?: LogicDocument;
  /** The parent scenario used for a composition comparison. */
  parentPreviewScenario?: StudioWorkspaceScenario;
  /** Workspace rule files to use in the what-if comparison. */
  previewSubflows?: EvaluationInput["subflows"];
  previewBaselineSubflows?: EvaluationInput["subflows"];
  workspaceHasDrafts?: boolean;
  workspaceHasSavedChanges?: boolean;
  /** Keep the scenario visible across workspace navigation. */
  initialWorkspaceScenario?: StudioWorkspaceScenario;
  /** Move keyboard focus to Rules when the host opens a step. */
  focusRulesOnOpen?: boolean;
  onWorkspaceScenarioChange?: (scenario: StudioWorkspaceScenario) => void;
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
  /** The host navigates to a separate editable document in the same workspace. */
  openSubflowsInWorkspace?: boolean;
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
  /** Controlled or uncontrolled persona lens (`explain` | `policy` | `logic` | `trust`). */
  lensView?: StudioLensView;
  defaultLensView?: StudioLensView;
  onLensViewChange?: (view: StudioLensView) => void;
  /** Explicit authoring toggle (defaults to read-only `false`). */
  editMode?: boolean;
  defaultEditMode?: boolean;
  onEditModeChange?: (edit: boolean) => void;
  /** Whether the host environment supports persistence/editing. */
  writable?: boolean;
  /** Optional host-provided parity test summary for the Trust lens. */
  parityReport?: StudioParityReport;
  /** Optional callback notified after a subflow pin hash is updated. */
  onRepinSubflow?: (stateId: string, newHash: string) => void;
  className?: string;
}

export interface StudioEvaluationViewState {
  snapshot: FactSnapshot;
  result: EvaluationResult | null;
  diagnostics: StaticDiagnostic[];
  bulkResult: BulkRunResult | null;
}
