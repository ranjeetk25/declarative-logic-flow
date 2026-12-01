import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ZodError, z } from "zod";
import { MemoryStorageAdapter } from "../connector/storage";
import { VersionConflictError } from "../core/ports";
import { buildAgentPromptMarkdown, buildLlmsTxt } from "./llms";
import {
  LogicMcpNotFoundError,
  LogicMcpPermissionError,
  LogicMcpValidationError,
  createLogicMcpOperations,
  createLogicMcpServer,
  hasLogicMcpReadPermission,
  networkDiscoveryConfig,
} from "./server";
import type {
  LogicMcpAuthClaims,
  LogicMcpServerConfig,
  OAuthMetadataConfig,
} from "./types";

export interface LogicMcpHttpHandlerOptions extends LogicMcpServerConfig {
  /** Optional OAuth 2.1 metadata served at RFC 9728 / RFC 8414 well-known endpoints. */
  oauth?: OAuthMetadataConfig;
  /** Optional mount prefix (e.g. `"/logic-flow"`). Defaults to `""`. */
  basePath?: string;
  /** Explicitly require authentication. It is also required by default. */
  requireAuth?: boolean;
  /** Enable trusted HTTP without Bearer authentication when OAuth and a verifier are absent. */
  allowUnauthenticated?: boolean;
  /** Explicitly set discovery visibility. By default, catalog-bearing discovery requires authentication. */
  protectDiscoveryEndpoints?: boolean;
  /** Verify the token's signature, issuer, audience, lifetime, and relevant scopes. */
  verifyBearerToken?: (
    token: string,
    req: Request,
  ) => Promise<LogicMcpAuthClaims | null>;
  /** Expose `/api/*` REST JSON Action routes & OpenAPI 3.1 spec (default: `true`). */
  enableJsonActionsRest?: boolean;
  /** Enable stateful `Mcp-Session-Id` tracking instead of stateless per-request transport (default: `false`). */
  enableStatefulSessions?: boolean;
  /** Return `application/json` directly from `POST /mcp` instead of SSE streams (default: `true`). */
  enableJsonResponse?: boolean;
  /** Additional trusted browser origins. Same-origin requests are accepted by default. */
  allowedOrigins?: readonly string[];
  /** Allowed request hostnames. When unauthenticated, defaults to loopback only. */
  allowedHosts?: readonly string[];
  /** Maximum request body size in bytes (default: 1 MiB). */
  maxRequestBytes?: number;
  /** Maximum concurrently tracked stateful sessions (default: 128). */
  maxSessions?: number;
  /** Idle time in milliseconds before a stateful session expires (default: 30 minutes). */
  sessionIdleTimeoutMs?: number;
}

class RestBadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestBadRequestError";
  }
}

class RequestBodyTooLargeError extends Error {}

const RestSaveBodySchema = z.object({
  document: z.unknown().optional(),
  strictDocument: z.unknown().optional(),
  expectedVersion: z.number().int().nonnegative().optional(),
  expectedDraftHash: z.string().nullable().optional(),
  bumpVersion: z.boolean().optional(),
  studioBaseUrl: z.string().optional(),
});

const RestValidateBodySchema = z.object({
  document: z.unknown().optional(),
  strictDocument: z.unknown().optional(),
  subflows: z.record(z.string(), z.unknown()).optional(),
  studioBaseUrl: z.string().optional(),
});

const RestEvaluateBodySchema = z.object({
  flowId: z.string().optional(),
  version: z.string().optional(),
  document: z.unknown().optional(),
  strictDocument: z.unknown().optional(),
  snapshot: z
    .object({
      db: z.record(z.string(), z.unknown()).optional(),
      req: z.record(z.string(), z.unknown()).optional(),
      derived: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  db: z.record(z.string(), z.unknown()).optional(),
  req: z.record(z.string(), z.unknown()).optional(),
  clock: z
    .object({
      nowIso: z.string().min(1),
      timezone: z.string().optional(),
    })
    .optional(),
  currentState: z.string().optional(),
  event: z.string().optional(),
  allowStubs: z.boolean().optional(),
  subflows: z.record(z.string(), z.unknown()).optional(),
  studioBaseUrl: z.string().optional(),
});

const RestBulkTestBodySchema = z.object({
  flowId: z.string().optional(),
  version: z.string().optional(),
  document: z.unknown().optional(),
  strictDocument: z.unknown().optional(),
  strategy: z
    .enum(["cartesian", "pairwise", "fuzz", "dateBoundaries", "hybrid"])
    .optional(),
  cartesianLimit: z.number().int().positive().optional(),
  fuzzSeed: z.number().int().optional(),
  fuzzCount: z.number().int().positive().optional(),
  anchorClock: z
    .object({
      nowIso: z.string().min(1),
      timezone: z.string().optional(),
    })
    .optional(),
});

const RestExtractSubflowBodySchema = z.object({
  flowId: z.string().optional(),
  version: z.string().optional(),
  document: z.unknown().optional(),
  strictDocument: z.unknown().optional(),
  stateIds: z.array(z.string().min(1)).min(1),
  subflowId: z.string().min(1),
  subflowName: z.string().min(1),
  entryStateId: z.string().min(1),
  persist: z.boolean().optional(),
  studioBaseUrl: z.string().optional(),
});

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers":
    "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Accept, Last-Event-ID",
  "access-control-expose-headers": "Mcp-Session-Id, WWW-Authenticate",
};

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

function normalizeBasePath(basePath: string | undefined): string {
  if (!basePath) return "";
  const trimmed = basePath.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "/") return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function cleanPathname(pathname: string): string {
  const pathOnly = pathname.split("?")[0] ?? "/";
  if (pathOnly.length > 1) {
    return pathOnly.replace(/\/+$/, "");
  }
  return pathOnly || "/";
}

function stripBasePath(
  pathname: string,
  normalizedBase: string,
): string | null {
  const clean = cleanPathname(pathname);
  if (!normalizedBase) return clean;
  if (clean === normalizedBase) return "/";
  if (clean.startsWith(`${normalizedBase}/`)) {
    return clean.slice(normalizedBase.length);
  }
  return null;
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function textResponse(
  status: number,
  contentType: string,
  body: string,
): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": contentType,
    },
  });
}

function resolveRequestOrigin(req: Request): string {
  try {
    const parsed = new URL(req.url, "http://localhost");
    return parsed.origin === "null" ? "http://localhost" : parsed.origin;
  } catch {
    return "http://localhost";
  }
}

function buildProtectedResourceMetadataUrl(
  req: Request,
  normalizedBase: string,
  oauth?: OAuthMetadataConfig,
): string {
  let origin = resolveRequestOrigin(req);
  if (oauth?.resourceUrl) {
    try {
      const parsed = new URL(oauth.resourceUrl);
      if (parsed.origin !== "null") {
        origin = parsed.origin;
      }
    } catch {
      // fallback to request origin
    }
  }
  return `${origin}/.well-known/oauth-protected-resource${normalizedBase}`;
}

function buildUnauthorizedResponse(
  req: Request,
  normalizedBase: string,
  oauth: OAuthMetadataConfig | undefined,
  message: string,
  errorCode?: string,
): Response {
  const params: string[] = [];
  if (oauth) {
    const metadataUrl = buildProtectedResourceMetadataUrl(
      req,
      normalizedBase,
      oauth,
    );
    params.push(`resource_metadata="${metadataUrl}"`);
  }
  if (errorCode) params.push(`error="${errorCode}"`);
  const wwwAuth = params.length ? `Bearer ${params.join(", ")}` : "Bearer";

  return jsonResponse(401, { error: message }, { "www-authenticate": wwwAuth });
}

function allowsUnauthenticated(options: LogicMcpHttpHandlerOptions): boolean {
  return (
    options.allowUnauthenticated === true &&
    !options.requireAuth &&
    !options.oauth &&
    !options.verifyBearerToken
  );
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^\s*Bearer\s+(.+)\s*$/i.exec(header);
  if (!match || !match[1]) return null;
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

async function authenticateRequest(
  req: Request,
  options: LogicMcpHttpHandlerOptions,
  normalizedBase: string,
): Promise<
  | { ok: true; claims?: LogicMcpAuthClaims; token?: string }
  | { ok: false; response: Response }
> {
  if (allowsUnauthenticated(options)) {
    return { ok: true };
  }

  const token = extractBearerToken(req);
  if (!token) {
    return {
      ok: false,
      response: buildUnauthorizedResponse(
        req,
        normalizedBase,
        options.oauth,
        "Unauthorized: Bearer token is required.",
      ),
    };
  }

  if (!options.verifyBearerToken) {
    return {
      ok: false,
      response: buildUnauthorizedResponse(
        req,
        normalizedBase,
        options.oauth,
        "Unauthorized: No token verifier is configured.",
        "invalid_token",
      ),
    };
  }

  let claims: LogicMcpAuthClaims | null = null;
  try {
    claims = await options.verifyBearerToken(token, req);
  } catch {
    claims = null;
  }

  if (
    !claims ||
    typeof claims.subject !== "string" ||
    !claims.subject.trim() ||
    !Array.isArray(claims.permissions) ||
    !claims.permissions.every((permission) => typeof permission === "string")
  ) {
    return {
      ok: false,
      response: buildUnauthorizedResponse(
        req,
        normalizedBase,
        options.oauth,
        "Unauthorized: Invalid or expired bearer token.",
        "invalid_token",
      ),
    };
  }

  if (!hasLogicMcpReadPermission(claims)) {
    return {
      ok: false,
      response: jsonResponse(403, {
        error: "A Logic Flow capability is required.",
      }),
    };
  }

  return {
    ok: true,
    claims: { subject: claims.subject, permissions: [...claims.permissions] },
    token,
  };
}

async function readBoundedBody(req: Request, limit: number): Promise<string> {
  const contentLength = req.headers.get("content-length");
  if (contentLength && Number(contentLength) > limit) {
    void req.body?.cancel().catch(() => {});
    throw new RequestBodyTooLargeError();
  }
  if (!req.body) return "";
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        void reader.cancel().catch(() => {});
        throw new RequestBodyTooLargeError();
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

async function readJsonBody(req: Request, limit: number): Promise<unknown> {
  const text = await readBoundedBody(req, limit);
  if (!text.trim()) {
    throw new RestBadRequestError(
      "Request body must be a non-empty JSON object.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RestBadRequestError("Malformed JSON request body.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RestBadRequestError("Request body must be a JSON object.");
  }
  return parsed;
}

function mapRestErrorToResponse(err: unknown): Response {
  if (err instanceof RequestBodyTooLargeError) {
    return jsonResponse(413, {
      error: "Request body exceeds the configured limit.",
    });
  }
  if (err instanceof LogicMcpPermissionError) {
    return jsonResponse(403, { error: err.message });
  }
  if (err instanceof LogicMcpNotFoundError) {
    return jsonResponse(404, { error: err.message });
  }
  if (err instanceof VersionConflictError) {
    return jsonResponse(409, { error: err.message });
  }
  if (err instanceof LogicMcpValidationError) {
    return jsonResponse(400, {
      error: err.message,
      ...(err.issues ? { issues: err.issues } : {}),
    });
  }
  if (err instanceof RestBadRequestError) {
    return jsonResponse(400, { error: err.message });
  }
  if (err instanceof ZodError) {
    return jsonResponse(400, {
      error: err.issues.map((i) => i.message).join("; "),
      issues: err.issues,
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  return jsonResponse(400, { error: message });
}

function normalizeMcpPostRequest(
  req: Request,
  enableJsonResponse: boolean,
): Request {
  if (!enableJsonResponse || req.method.toUpperCase() !== "POST") {
    return req;
  }
  const accept = req.headers.get("accept");
  const allowsJson =
    !accept || accept.includes("*/*") || accept.includes("application/json");
  if (!allowsJson || accept?.includes("text/event-stream")) {
    return req;
  }
  const headers = new Headers(req.headers);
  headers.set(
    "accept",
    accept
      ? `${accept}, text/event-stream`
      : "application/json, text/event-stream",
  );
  return new Request(req, { headers });
}

function buildOAuthProtectedResourceMetadata(
  oauth: OAuthMetadataConfig,
): Record<string, unknown> {
  return {
    resource: oauth.resourceUrl,
    authorization_servers: [oauth.issuerUrl],
    bearer_methods_supported: ["header"],
    scopes_supported: oauth.scopesSupported
      ? [...oauth.scopesSupported]
      : ["logic_flow_read", "logic_flow_write"],
  };
}

function buildOAuthAuthorizationServerMetadata(
  oauth: OAuthMetadataConfig,
): Record<string, unknown> {
  return {
    issuer: oauth.issuerUrl,
    authorization_endpoint: oauth.authorizationEndpoint,
    token_endpoint: oauth.tokenEndpoint,
    ...(oauth.registrationEndpoint
      ? { registration_endpoint: oauth.registrationEndpoint }
      : {}),
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    scopes_supported: oauth.scopesSupported
      ? [...oauth.scopesSupported]
      : ["logic_flow_read", "logic_flow_write"],
  };
}

/**
 * Build an OpenAPI 3.1.0 specification describing the Logic Flow REST JSON Action
 * endpoints for ChatGPT Actions, Gemini Extensions, and HTTP clients.
 */
export function buildMcpOpenApiSpec(
  options: LogicMcpHttpHandlerOptions,
  serverBaseUrl: string,
): Record<string, unknown> {
  const hasAuth = !allowsUnauthenticated(options);
  const spec: Record<string, unknown> = {
    openapi: "3.1.0",
    info: {
      title: `${options.name ?? "declarative-logic-flow"} API`,
      version: options.version ?? "0.1.0",
      description:
        "Declarative state-flow & decision-matrix authoring, validation, dry-run evaluation, bulk testing, and subflow extraction API.",
    },
    servers: [{ url: serverBaseUrl.replace(/\/+$/, "") || "/" }],
    paths: {
      "/api/catalog": {
        get: {
          operationId: "listFactCatalog",
          summary: "List semantic facts from the registered FactCatalog",
          parameters: [
            {
              name: "namespace",
              in: "query",
              required: false,
              schema: { type: "string", enum: ["db", "req", "derived"] },
            },
            {
              name: "tag",
              in: "query",
              required: false,
              schema: { type: "string" },
            },
            {
              name: "search",
              in: "query",
              required: false,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": {
              description: "Sanitized semantic fact catalog",
              content: {
                "application/json": {
                  schema: { type: "object", additionalProperties: true },
                },
              },
            },
          },
        },
      },
      "/api/flows": {
        get: {
          operationId: "listFlows",
          summary: "List persisted logic flow summaries",
          responses: {
            "200": {
              description: "List of persisted flow summaries",
              content: {
                "application/json": {
                  schema: { type: "object", additionalProperties: true },
                },
              },
            },
          },
        },
        post: {
          operationId: "saveFlow",
          summary: "Validate and save a LogicDocument draft",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/SaveFlowRequest" },
              },
            },
          },
          responses: {
            "200": {
              description: "Saved draft, draft hash, and #pako shareUrl",
              content: {
                "application/json": {
                  schema: { type: "object", additionalProperties: true },
                },
              },
            },
          },
        },
      },
      "/api/flows/{flowId}": {
        get: {
          operationId: "getFlow",
          summary: "Get a persisted LogicDocument with diagnostics and Mermaid",
          parameters: [
            {
              name: "flowId",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
            {
              name: "version",
              in: "query",
              required: false,
              description: 'Published version or "draft" with write access',
              schema: { type: "string" },
            },
            {
              name: "studioBaseUrl",
              in: "query",
              required: false,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": {
              description: "Flow document, diagnostics, Mermaid, and shareUrl",
              content: {
                "application/json": {
                  schema: { type: "object", additionalProperties: true },
                },
              },
            },
            "404": {
              description: "Flow not found",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
          },
        },
      },
      "/api/validate": {
        post: {
          operationId: "validateAndAnalyzeFlow",
          summary: "Validate and statically analyze a flow document",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ValidateFlowRequest" },
              },
            },
          },
          responses: {
            "200": {
              description: "Validation and static analysis result",
              content: {
                "application/json": {
                  schema: { type: "object", additionalProperties: true },
                },
              },
            },
          },
        },
      },
      "/api/evaluate": {
        post: {
          operationId: "dryRunFlow",
          summary: "Pure deterministic dry-run evaluation with trace",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/EvaluateFlowRequest" },
              },
            },
          },
          responses: {
            "200": {
              description: "EvaluationResult with trace, Mermaid, and shareUrl",
              content: {
                "application/json": {
                  schema: { type: "object", additionalProperties: true },
                },
              },
            },
          },
        },
      },
      "/api/bulk-test": {
        post: {
          operationId: "generateAndRunBulkTests",
          summary:
            "Generate combinatorial/fuzz/date-boundary tests and check coverage",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/BulkTestRequest" },
              },
            },
          },
          responses: {
            "200": {
              description:
                "Coverage report, conformance parity check, and sample traces",
              content: {
                "application/json": {
                  schema: { type: "object", additionalProperties: true },
                },
              },
            },
          },
        },
      },
      "/api/extract-subflow": {
        post: {
          operationId: "extractSubflow",
          summary:
            "Extract a selection of states into a reusable child subflow",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ExtractSubflowRequest" },
              },
            },
          },
          responses: {
            "200": {
              description: "Updated parent and extracted child flow documents",
              content: {
                "application/json": {
                  schema: { type: "object", additionalProperties: true },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        ValidateFlowRequest: {
          type: "object",
          properties: {
            document: { type: "object", additionalProperties: true },
            strictDocument: { type: "object", additionalProperties: true },
            subflows: { type: "object", additionalProperties: true },
            studioBaseUrl: { type: "string" },
          },
        },
        SaveFlowRequest: {
          type: "object",
          properties: {
            document: { type: "object", additionalProperties: true },
            strictDocument: { type: "object", additionalProperties: true },
            expectedVersion: { type: "integer" },
            expectedDraftHash: { type: ["string", "null"] },
            bumpVersion: { type: "boolean" },
            studioBaseUrl: { type: "string" },
          },
        },
        EvaluateFlowRequest: {
          type: "object",
          properties: {
            flowId: { type: "string" },
            version: { type: "string" },
            document: { type: "object", additionalProperties: true },
            strictDocument: { type: "object", additionalProperties: true },
            snapshot: {
              type: "object",
              properties: {
                db: { type: "object", additionalProperties: true },
                req: { type: "object", additionalProperties: true },
                derived: { type: "object", additionalProperties: true },
              },
            },
            db: { type: "object", additionalProperties: true },
            req: { type: "object", additionalProperties: true },
            clock: {
              type: "object",
              required: ["nowIso"],
              properties: {
                nowIso: { type: "string", format: "date-time" },
                timezone: { type: "string" },
              },
            },
            currentState: { type: "string" },
            event: { type: "string" },
            allowStubs: { type: "boolean" },
            subflows: { type: "object", additionalProperties: true },
            studioBaseUrl: { type: "string" },
          },
        },
        BulkTestRequest: {
          type: "object",
          properties: {
            flowId: { type: "string" },
            version: { type: "string" },
            document: { type: "object", additionalProperties: true },
            strictDocument: { type: "object", additionalProperties: true },
            strategy: {
              type: "string",
              enum: [
                "cartesian",
                "pairwise",
                "fuzz",
                "dateBoundaries",
                "hybrid",
              ],
            },
            cartesianLimit: { type: "integer" },
            fuzzSeed: { type: "integer" },
            fuzzCount: { type: "integer" },
            anchorClock: {
              type: "object",
              required: ["nowIso"],
              properties: {
                nowIso: { type: "string", format: "date-time" },
                timezone: { type: "string" },
              },
            },
          },
        },
        ExtractSubflowRequest: {
          type: "object",
          required: ["stateIds", "subflowId", "subflowName", "entryStateId"],
          properties: {
            flowId: { type: "string" },
            version: { type: "string" },
            document: { type: "object", additionalProperties: true },
            strictDocument: { type: "object", additionalProperties: true },
            stateIds: { type: "array", items: { type: "string" } },
            subflowId: { type: "string" },
            subflowName: { type: "string" },
            entryStateId: { type: "string" },
            persist: { type: "boolean" },
            studioBaseUrl: { type: "string" },
          },
        },
        ErrorResponse: {
          type: "object",
          required: ["error"],
          properties: {
            error: { type: "string" },
          },
        },
      },
      ...(hasAuth
        ? {
            securitySchemes: {
              BearerAuth: {
                type: "http",
                scheme: "bearer",
                bearerFormat: "JWT",
              },
            },
          }
        : {}),
    },
    ...(hasAuth ? { security: [{ BearerAuth: [] }] } : {}),
  };

  return spec;
}

function isInitializeMessage(body: unknown): boolean {
  const isInit = (item: unknown) =>
    typeof item === "object" &&
    item !== null &&
    (item as { method?: unknown }).method === "initialize";
  return Array.isArray(body) ? body.some(isInit) : isInit(body);
}

interface StatefulSessionEntry {
  server: McpServer;
  transport: WebStandardStreamableHTTPServerTransport;
  authSubject?: string;
  lastUsedAt: number;
}

function positiveLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError("HTTP resource limits must be positive integers.");
  }
  return value;
}

/**
 * Create a Web Standard Fetch `(req: Request) => Promise<Response>` handler
 * serving MCP Streamable HTTP (`/mcp`), OAuth RFC 9728/8414 discovery,
 * LLM capability guides (`/llms.txt`, `/agent-prompt.md`, `/openapi.json`),
 * and optional REST JSON Action routes (`/api/*`).
 */
export function createLogicMcpHttpHandler(
  options: LogicMcpHttpHandlerOptions,
): (req: Request) => Promise<Response> {
  const storage =
    options.storage ?? new MemoryStorageAdapter(options.initialDocuments);
  const serverConfig: LogicMcpServerConfig = {
    ...options,
    storage,
    draftOnly: true,
    redactNetworkResponses: true,
  };
  const discoveryConfig = networkDiscoveryConfig(serverConfig);
  const ops = createLogicMcpOperations(serverConfig, storage);
  const normalizedBase = normalizeBasePath(options.basePath);
  const enableJsonRest = options.enableJsonActionsRest !== false;
  const enableJsonResponse = options.enableJsonResponse ?? true;
  const maxRequestBytes = positiveLimit(options.maxRequestBytes, 1024 * 1024);
  const maxSessions = positiveLimit(options.maxSessions, 128);
  const sessionIdleTimeoutMs = positiveLimit(
    options.sessionIdleTimeoutMs,
    30 * 60 * 1000,
  );
  const allowUnauthenticated = allowsUnauthenticated(options);
  const allowedHosts =
    options.allowedHosts ?? (allowUnauthenticated ? LOOPBACK_HOSTS : undefined);
  const sessions = new Map<string, StatefulSessionEntry>();
  let pendingSessionCount = 0;

  async function handleMcpEndpoint(
    req: Request,
    authClaims: LogicMcpAuthClaims | undefined,
    bearerToken: string | undefined,
  ): Promise<Response> {
    const method = req.method.toUpperCase();
    const normalizedReq = normalizeMcpPostRequest(req, enableJsonResponse);
    let parsedBody: unknown;
    if (method === "POST") {
      try {
        parsedBody = JSON.parse(
          await readBoundedBody(normalizedReq, maxRequestBytes),
        );
      } catch (err) {
        if (err instanceof RequestBodyTooLargeError)
          return mapRestErrorToResponse(err);
        return jsonResponse(400, {
          jsonrpc: "2.0",
          error: { code: -32700, message: "Parse error: Invalid JSON" },
          id: null,
        });
      }
    }
    const authInfo: AuthInfo | undefined =
      authClaims && bearerToken
        ? {
            token: bearerToken,
            clientId: authClaims.subject,
            scopes: [...authClaims.permissions],
          }
        : undefined;

    if (options.enableStatefulSessions) {
      const now = Date.now();
      for (const [sessionId, entry] of sessions) {
        if (now - entry.lastUsedAt >= sessionIdleTimeoutMs) {
          sessions.delete(sessionId);
          void entry.server.close().catch(() => {});
        }
      }
      const sessionId = req.headers.get("mcp-session-id");
      if (sessionId) {
        const entry = sessions.get(sessionId);
        if (!entry) {
          return jsonResponse(404, {
            jsonrpc: "2.0",
            error: { code: -32001, message: "Session not found" },
            id: null,
          });
        }
        if (
          entry.authSubject !== undefined &&
          entry.authSubject !== authClaims?.subject
        ) {
          return jsonResponse(403, {
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Forbidden: session owner mismatch",
            },
            id: null,
          });
        }
        entry.lastUsedAt = now;
        return entry.transport.handleRequest(normalizedReq, {
          authInfo,
          parsedBody,
        });
      }

      if (method !== "POST") {
        return jsonResponse(400, {
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Bad Request: Mcp-Session-Id header is required",
          },
          id: null,
        });
      }

      if (!isInitializeMessage(parsedBody)) {
        return jsonResponse(400, {
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Bad Request: Mcp-Session-Id header is required",
          },
          id: null,
        });
      }

      if (sessions.size + pendingSessionCount >= maxSessions) {
        return jsonResponse(503, {
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Stateful session capacity reached.",
          },
          id: null,
        });
      }
      let initialized = false;
      const { server } = createLogicMcpServer(serverConfig, authClaims);
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse,
        onsessioninitialized: (sid) => {
          initialized = true;
          pendingSessionCount--;
          sessions.set(sid, {
            server,
            transport,
            authSubject: authClaims?.subject,
            lastUsedAt: Date.now(),
          });
        },
        onsessionclosed: async (sid) => {
          sessions.delete(sid);
          await server.close();
        },
      });
      pendingSessionCount++;
      try {
        await server.connect(transport);
        return await transport.handleRequest(normalizedReq, {
          parsedBody,
          authInfo,
        });
      } finally {
        if (!initialized) {
          pendingSessionCount--;
          await server.close();
        }
      }
    }

    const { server } = createLogicMcpServer(serverConfig, authClaims);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse,
    });
    await server.connect(transport);

    let isSse = false;
    try {
      const res = await transport.handleRequest(normalizedReq, {
        authInfo,
        parsedBody,
      });
      isSse =
        res.headers.get("content-type")?.includes("text/event-stream") ?? false;
      if (isSse && req.signal) {
        req.signal.addEventListener(
          "abort",
          () => {
            void transport.close().catch(() => {});
            void server.close().catch(() => {});
          },
          { once: true },
        );
      }
      return res;
    } finally {
      if (!isSse) {
        await transport.close();
        await server.close();
      }
    }
  }

  async function dispatch(req: Request, url: URL): Promise<Response> {
    const method = req.method.toUpperCase();
    const rawCleanPath = cleanPathname(url.pathname);

    if (method === "OPTIONS") {
      return new Response(null, { status: 204 });
    }

    // 1. RFC 9728 / RFC 8414 OAuth Well-Known Metadata (always public)
    const isProtectedResourceWellKnown =
      method === "GET" &&
      (rawCleanPath ===
        `${normalizedBase}/.well-known/oauth-protected-resource` ||
        (normalizedBase !== "" &&
          rawCleanPath ===
            `/.well-known/oauth-protected-resource${normalizedBase}`));

    if (isProtectedResourceWellKnown) {
      if (!options.oauth) {
        return jsonResponse(404, { error: "OAuth metadata not configured." });
      }
      return jsonResponse(
        200,
        buildOAuthProtectedResourceMetadata(options.oauth),
      );
    }

    const isAuthServerWellKnown =
      method === "GET" &&
      (rawCleanPath ===
        `${normalizedBase}/.well-known/oauth-authorization-server` ||
        (normalizedBase !== "" &&
          rawCleanPath ===
            `/.well-known/oauth-authorization-server${normalizedBase}`));

    if (isAuthServerWellKnown) {
      if (!options.oauth) {
        return jsonResponse(404, {
          error: "OAuth authorization server metadata not configured.",
        });
      }
      return jsonResponse(
        200,
        buildOAuthAuthorizationServerMetadata(options.oauth),
      );
    }

    const routePath = stripBasePath(url.pathname, normalizedBase);
    if (routePath === null) {
      return jsonResponse(404, { error: "Not Found" });
    }

    const effectiveBaseUrl = `${resolveRequestOrigin(req)}${normalizedBase}`;

    // 2. Public Discovery / Authoring Endpoints
    const isDiscoveryRoute =
      method === "GET" &&
      (routePath === "/llms.txt" ||
        routePath === "/agent-prompt.md" ||
        routePath === "/openapi.json");

    if (isDiscoveryRoute) {
      if (
        options.protectDiscoveryEndpoints ??
        (!allowUnauthenticated && routePath !== "/openapi.json")
      ) {
        const auth = await authenticateRequest(req, options, normalizedBase);
        if (!auth.ok) return auth.response;
      }

      if (routePath === "/llms.txt") {
        return textResponse(
          200,
          "text/plain; charset=utf-8",
          buildLlmsTxt(discoveryConfig, effectiveBaseUrl),
        );
      }
      if (routePath === "/agent-prompt.md") {
        return textResponse(
          200,
          "text/markdown; charset=utf-8",
          buildAgentPromptMarkdown(discoveryConfig, effectiveBaseUrl),
        );
      }
      return jsonResponse(200, buildMcpOpenApiSpec(options, effectiveBaseUrl));
    }

    // 3. Identify Protected Endpoint
    const isMcpRoute = routePath === "/mcp";
    const flowByIdPrefix = "/api/flows/";
    const isGetFlowById =
      enableJsonRest &&
      method === "GET" &&
      routePath.startsWith(flowByIdPrefix) &&
      routePath.length > flowByIdPrefix.length &&
      !routePath.slice(flowByIdPrefix.length).includes("/");

    const isRestRoute =
      enableJsonRest &&
      ((method === "GET" &&
        (routePath === "/api/catalog" ||
          routePath === "/facts" ||
          routePath === "/api/flows" ||
          isGetFlowById)) ||
        (method === "POST" &&
          (routePath === "/api/flows" ||
            routePath === "/api/validate" ||
            routePath === "/validate" ||
            routePath === "/api/evaluate" ||
            routePath === "/dry-run" ||
            routePath === "/api/bulk-test" ||
            routePath === "/api/extract-subflow")));

    if (!isMcpRoute && !isRestRoute) {
      return jsonResponse(404, { error: "Not Found" });
    }

    // 4. Auth Enforcement
    const auth = await authenticateRequest(req, options, normalizedBase);
    if (!auth.ok) {
      return auth.response;
    }

    // 5. Dispatch MCP Streamable HTTP
    if (isMcpRoute) {
      return handleMcpEndpoint(req, auth.claims, auth.token);
    }

    // 6. Dispatch REST JSON Action Endpoints
    try {
      if (
        method === "GET" &&
        (routePath === "/api/catalog" || routePath === "/facts")
      ) {
        const nsParam = url.searchParams.get("namespace") ?? undefined;
        const namespace = nsParam
          ? z.enum(["db", "req", "derived"]).parse(nsParam)
          : undefined;
        const tag = url.searchParams.get("tag") ?? undefined;
        const search = url.searchParams.get("search") ?? undefined;
        return jsonResponse(
          200,
          ops.listFactCatalog({ namespace, tag, search }),
        );
      }

      if (method === "GET" && routePath === "/api/flows") {
        return jsonResponse(200, await ops.listFlows());
      }

      if (method === "POST" && routePath === "/api/flows") {
        const body = RestSaveBodySchema.parse(
          await readJsonBody(req, maxRequestBytes),
        );
        return jsonResponse(200, await ops.saveFlow(body, auth.claims));
      }

      if (isGetFlowById) {
        let flowId: string;
        try {
          flowId = decodeURIComponent(routePath.slice(flowByIdPrefix.length));
        } catch {
          throw new RestBadRequestError("Malformed flowId encoding.");
        }
        const version = url.searchParams.get("version") ?? undefined;
        const studioBaseUrl =
          url.searchParams.get("studioBaseUrl") ?? undefined;
        return jsonResponse(
          200,
          await ops.getFlow({ flowId, version, studioBaseUrl }, auth.claims),
        );
      }

      if (
        method === "POST" &&
        (routePath === "/api/validate" || routePath === "/validate")
      ) {
        const body = RestValidateBodySchema.parse(
          await readJsonBody(req, maxRequestBytes),
        );
        return jsonResponse(200, await ops.validateAndAnalyzeFlow(body));
      }

      if (
        method === "POST" &&
        (routePath === "/api/evaluate" || routePath === "/dry-run")
      ) {
        const body = RestEvaluateBodySchema.parse(
          await readJsonBody(req, maxRequestBytes),
        );
        return jsonResponse(200, await ops.dryRunFlow(body));
      }

      if (method === "POST" && routePath === "/api/bulk-test") {
        const body = RestBulkTestBodySchema.parse(
          await readJsonBody(req, maxRequestBytes),
        );
        return jsonResponse(200, await ops.generateAndRunBulkTests(body));
      }

      if (method === "POST" && routePath === "/api/extract-subflow") {
        const body = RestExtractSubflowBodySchema.parse(
          await readJsonBody(req, maxRequestBytes),
        );
        return jsonResponse(200, await ops.extractSubflow(body, auth.claims));
      }

      return jsonResponse(404, { error: "Not Found" });
    } catch (err) {
      return mapRestErrorToResponse(err);
    }
  }

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const host = req.headers.get("host");
    if (
      allowedHosts &&
      (!allowedHosts.includes(url.hostname) ||
        (host && host.toLowerCase() !== url.host))
    ) {
      return jsonResponse(403, { error: "Request host is not allowed." });
    }
    const origin = req.headers.get("origin");
    if (
      origin !== null &&
      (origin === "null" ||
        (origin !== url.origin && !options.allowedOrigins?.includes(origin)))
    ) {
      return jsonResponse(403, { error: "Request origin is not allowed." });
    }
    const response = await dispatch(req, url);
    const headers = new Headers(response.headers);
    headers.append("vary", "Origin");
    if (req.headers.has("authorization")) {
      headers.set("cache-control", "no-store");
    }
    if (origin !== null) {
      for (const [name, value] of Object.entries(CORS_HEADERS)) {
        headers.set(name, value);
      }
      headers.set("access-control-allow-origin", origin);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}
