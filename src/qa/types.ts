import type {
  BulkGeneratorOptions,
  GeneratedTestCase,
} from "../contract/types";
import type { FactCatalog } from "../core/catalog";
import type { LogicDocument } from "../core/types";

export interface QaVectorCase {
  caseId: string;
  source: GeneratedTestCase["source"] | "golden";
  description: string;
  dbSeedFacts: Record<string, unknown>;
  requestPayload: {
    req: Record<string, unknown>;
    clock: { nowIso: string; timezone: string };
    currentState?: string;
    event?: string;
  };
  expected: {
    status: "completed" | "waiting_for_event";
    finalState: string;
    exitPort: string | null;
    outcome: Record<string, unknown>;
    matchedRuleIds: string[];
    logicHash: string;
  };
}

export interface QaExportOptions {
  catalog: FactCatalog;
  baseUrl?: string;
  endpointPath?: string;
  /** Select the requested published version when targeting a management dry-run route. */
  dryRunTarget?: string;
  generatorOptions?: BulkGeneratorOptions;
  /** Optional previous version for automated regression diff report. */
  previousDocument?: LogicDocument;
}

export interface BrunoFile {
  filename: string;
  content: string;
}

export interface QaAutomationPack {
  flowId: string;
  logicHash: string;
  openApiSpec: Record<string, unknown>;
  vectors: QaVectorCase[];
  vectorsCsv: string;
  brunoFiles: BrunoFile[];
  postmanCollection: Record<string, unknown>;
  playwrightSpecTs: string;
  regressionDiffMarkdown: string | null;
}
