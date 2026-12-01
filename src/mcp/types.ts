import type { FactCatalog } from "../core/catalog";
import type {
  FactProvider,
  StorageAdapter,
  SubflowResolver,
} from "../core/ports";
import type { LogicDocument } from "../core/types";

export interface LogicMcpAuthClaims {
  subject: string;
  permissions: readonly string[];
}

export interface LogicMcpServerConfig {
  name?: string;
  version?: string;
  catalog: FactCatalog;
  storage?: StorageAdapter;
  factProvider?: FactProvider;
  subflowResolver?: SubflowResolver;
  /** Public base URL of the host studio used to construct `#pako:...` preview links. */
  studioBaseUrl?: string;
  /** Optional custom pre-compiled MCP App HTML bundle (ui://logic-flow/canvas.html). */
  mcpAppHtml?: string;
  /** Optional pre-seeded documents when running statelessly via CLI/in-memory. */
  initialDocuments?: readonly LogicDocument[];
}

export interface OAuthMetadataConfig {
  issuerUrl: string;
  resourceUrl: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopesSupported?: readonly string[];
}
