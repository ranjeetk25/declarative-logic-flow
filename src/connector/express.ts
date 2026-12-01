import { Buffer } from "node:buffer";
import { ZodError, z } from "zod";
import { LogicMetrics } from "../core/observability";
import {
  type EntitySearchResult,
  type FlowCapability,
  FlowNotFoundError,
  type FlowPrincipal,
  FlowVerificationError,
  type LogicRunner,
  type LogicRunnerExecuteInput,
  VersionConflictError,
  type VersionedStorageAdapter,
  hasFlowCapability,
} from "../core/ports";
import type {
  EvaluationResult,
  LogicDocument,
  StaticDiagnostic,
} from "../core/types";
import {
  generateQaAutomationPack,
  generateShareableQaAutomationPack,
} from "../qa/exporter";
import type { QaAutomationPack } from "../qa/types";
import {
  type CreateDynamicLogicRunnerOptions,
  type DynamicLogicRunner,
  LegacyEffectIdempotencyKeyRequiredError,
  createDynamicLogicRunner,
} from "./dynamicRunner";
import {
  HttpBadRequestError,
  type LiveExecutionContextResolver,
  handleManagementRoute,
  matchManagementRoute,
  prepareLiveExecution,
  redactHttpEvaluation,
} from "./management";
import { type CreateLogicRunnerOptions, createLogicRunner } from "./runner";

export interface LogicHttpRequestContext {
  method: string;
  path: string;
  headers: Readonly<Record<string, string | undefined>>;
}

interface SharedLogicHttpHandlerOptions
  extends Omit<CreateLogicRunnerOptions, "document"> {
  /** Optional already-initialized runner; if omitted, `createLogicRunner(options)` is used. */
  runner?: LogicRunner;
  document?: LogicDocument;
  storage?: VersionedStorageAdapter;
  bindings?: CreateDynamicLogicRunnerOptions["bindings"];
  cacheTtlMs?: CreateDynamicLogicRunnerOptions["cacheTtlMs"];
  executeLegacy?: CreateDynamicLogicRunnerOptions["executeLegacy"];
  onShadowResult?: CreateDynamicLogicRunnerOptions["onShadowResult"];
  /** Reuse the runner already used for host execution. */
  dynamicRunner?: DynamicLogicRunner;
  /** Route the compatibility endpoints to this managed flow. */
  defaultFlowId?: string;
  /** Optional base path prefix to strip before matching `/execute`, `/dry-run`, `/qa-pack`. */
  basePath?: string;
  /** Maximum raw body bytes. A host Express parser must enforce its own limit. */
  maxRequestBytes?: number;
  /** Optional base URL embedded into `GET /qa-pack` artifacts. */
  qaBaseUrl?: string;
  /** Optional endpoint path embedded into `GET /qa-pack` artifacts. */
  qaEndpointPath?: string;
  /** Optional authorization guard; returning `false` responds with HTTP 403. */
  authorize?: (ctx: LogicHttpRequestContext) => boolean | Promise<boolean>;
  /** Enable legacy routes only on mounts already secured by host middleware. */
  trustCompatibilityMount?: boolean;
  authenticate?: (
    ctx: LogicHttpRequestContext,
  ) => FlowPrincipal | null | Promise<FlowPrincipal | null>;
  /** Resolve trusted state and time for a live HTTP execution. */
  resolveLiveExecutionContext?: LiveExecutionContextResolver;
  searchEntities?: (
    flowId: string,
    query: string,
  ) => Promise<EntitySearchResult[]>;
}

function requiredCapability(method: string, path: string): FlowCapability {
  if (path === "/metrics" || path === "/catalog" || path === "/flows/live")
    return "viewer";
  if (
    path.endsWith("/execute") ||
    /\/(activate|mode|import-bundle)$/.test(path)
  )
    return "releaser";
  if (/\/(executions|entities)$/.test(path)) return "debugger";
  if (path.endsWith("/export-bundle") || path.endsWith("/qa-pack"))
    return "author";
  if (method !== "GET" && !path.endsWith("/dry-run")) return "author";
  return "viewer";
}

function validateViewerDryRun(
  principal: FlowPrincipal,
  input: LogicRunnerExecuteInput,
): void {
  if (
    principal.capability === "viewer" &&
    (Object.keys(input.entityIds ?? {}).length > 0 ||
      input.overrideDbSnapshot === undefined)
  ) {
    throw new HttpBadRequestError(
      "Viewer dry-runs require an entity-free snapshot",
    );
  }
}

async function authenticateRequest(
  options: HandlerOptions,
  context: LogicHttpRequestContext,
  modern: boolean,
): Promise<FlowPrincipal | null> {
  if (options.authenticate) {
    const principal = await options.authenticate(context);
    return principal &&
      hasFlowCapability(
        principal.capability,
        requiredCapability(context.method, context.path),
      )
      ? principal
      : null;
  }
  if (options.authorize)
    return (await options.authorize(context))
      ? { actor: "legacy", capability: "releaser" }
      : null;
  return !modern && options.trustCompatibilityMount === true
    ? { actor: "legacy", capability: "releaser" }
    : null;
}

export interface LogicHttpHandlerOptions extends SharedLogicHttpHandlerOptions {
  document: LogicDocument;
}

export interface LogicHttpManagementOptions
  extends SharedLogicHttpHandlerOptions {
  storage: VersionedStorageAdapter;
}

type HandlerOptions = LogicHttpHandlerOptions | LogicHttpManagementOptions;

export interface ExpressLikeRequest {
  method?: string;
  url?: string;
  path?: string;
  baseUrl?: string;
  headers?: Readonly<Record<string, string | string[] | undefined>>;
  body?: unknown;
  on?: (event: string, listener: (chunk: unknown) => void) => void;
}

export interface ExpressLikeResponse {
  statusCode: number;
  status?: (code: number) => ExpressLikeResponse;
  setHeader?: (name: string, value: string) => unknown;
  json?: (body: unknown) => unknown;
  send?: (body: unknown) => unknown;
  end?: (body?: string) => unknown;
}

export type ExpressNextFunction = (err?: unknown) => void;

export interface LogicExpressRouter {
  (
    req: ExpressLikeRequest,
    res: ExpressLikeResponse,
    next?: ExpressNextFunction,
  ): Promise<void>;
  readonly runner: LogicRunner;
  execute(
    req: ExpressLikeRequest,
    res: ExpressLikeResponse,
    next?: ExpressNextFunction,
  ): Promise<void>;
  execute(input: LogicRunnerExecuteInput): Promise<EvaluationResult>;
  dryRun(
    req: ExpressLikeRequest,
    res: ExpressLikeResponse,
    next?: ExpressNextFunction,
  ): Promise<void>;
  dryRun(input: LogicRunnerExecuteInput): Promise<EvaluationResult>;
  qaPack(
    req: ExpressLikeRequest,
    res: ExpressLikeResponse,
    next?: ExpressNextFunction,
  ): Promise<void>;
  qaPack(): Promise<QaAutomationPack>;
}

export type LogicManagementExpressRouter = Omit<
  LogicExpressRouter,
  "runner"
> & {
  (
    req: ExpressLikeRequest,
    res: ExpressLikeResponse,
    next?: ExpressNextFunction,
  ): Promise<void>;
  readonly runner: LogicRunner | undefined;
};

const ExecuteBodySchema = z
  .object({
    entityIds: z
      .record(z.string(), z.union([z.string(), z.number()]))
      .optional(),
    req: z.record(z.string(), z.unknown()).optional(),
    clock: z
      .object({
        nowIso: z.string().min(1),
        timezone: z.string().optional(),
      })
      .optional(),
    currentState: z.string().optional(),
    event: z.string().optional(),
    dryRun: z.boolean().optional(),
    allowStubs: z.boolean().optional(),
    traceparent: z.string().max(512).optional(),
    traceId: z.string().max(128).optional(),
    requestId: z.string().max(191).optional(),
    idempotencyKey: z.string().min(1).max(512).optional(),
    actor: z.string().max(191).optional(),
    overrideDbSnapshot: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
class HttpForbiddenError extends Error {}
class HttpPayloadTooLargeError extends Error {}

function requestBodyLimit(options: HandlerOptions): number {
  const limit = options.maxRequestBytes ?? 1024 * 1024;
  if (!Number.isSafeInteger(limit) || limit <= 0)
    throw new RangeError("maxRequestBytes must be a positive safe integer");
  return limit;
}

function normalizeBasePath(basePath: string | undefined): string {
  if (!basePath) return "";
  const trimmed = basePath.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "/") return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function normalizeRoutePath(
  rawPathname: string,
  normalizedBasePath: string,
  alreadyStrippedBaseUrl?: string,
): string | null {
  const pathOnly = rawPathname.split("?")[0] ?? "/";
  const cleanPath =
    pathOnly.length > 1 ? pathOnly.replace(/\/+$/, "") : pathOnly || "/";

  if (!normalizedBasePath) {
    return cleanPath;
  }

  if (
    alreadyStrippedBaseUrl &&
    normalizeBasePath(alreadyStrippedBaseUrl) === normalizedBasePath
  ) {
    return cleanPath;
  }

  if (cleanPath === normalizedBasePath) {
    return "/";
  }
  if (cleanPath.startsWith(`${normalizedBasePath}/`)) {
    return cleanPath.slice(normalizedBasePath.length);
  }
  return null;
}

function headersToRecord(
  headers:
    | Headers
    | Readonly<Record<string, string | string[] | undefined>>
    | undefined,
): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  if (!headers) return result;
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    headers.forEach((value, key) => {
      result[key.toLowerCase()] = value;
    });
    return result;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      result[key.toLowerCase()] = value.join(", ");
    } else {
      result[key.toLowerCase()] = value;
    }
  }
  return result;
}

function validateExecuteBody(rawBody: unknown): LogicRunnerExecuteInput {
  if (!isPlainObject(rawBody)) {
    throw new HttpBadRequestError("Request body must be a JSON object.");
  }
  const parsed = ExecuteBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new HttpBadRequestError(
      `Invalid execution payload: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    );
  }
  return parsed.data as LogicRunnerExecuteInput;
}

function parseRequestJson(text: string): unknown {
  if (!text.trim()) {
    throw new HttpBadRequestError(
      "Request body must be a non-empty JSON object.",
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpBadRequestError("Malformed JSON request body.");
  }
}

async function readFetchJsonObject(
  req: Request,
  limit: number,
): Promise<unknown> {
  const reader = req.body?.getReader();
  if (!reader) return parseRequestJson("");
  const decoder = new TextDecoder();
  let text = "";
  let totalBytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > limit) {
        void reader.cancel().catch(() => undefined);
        throw new HttpPayloadTooLargeError();
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return parseRequestJson(text + decoder.decode());
}

async function readExpressBody(
  req: ExpressLikeRequest,
  limit: number,
): Promise<unknown> {
  if (req.body !== undefined) {
    if (typeof req.body === "string") {
      if (Buffer.byteLength(req.body) > limit)
        throw new HttpPayloadTooLargeError();
      return parseRequestJson(req.body);
    }
    return req.body;
  }

  if (typeof req.on !== "function") {
    throw new HttpBadRequestError("Request body must be a JSON object.");
  }

  const raw = await new Promise<string>((resolveBody, rejectBody) => {
    const decoder = new TextDecoder();
    let text = "";
    let totalBytes = 0;
    req.on?.("data", (chunk) => {
      if (totalBytes > limit) return;
      const data = chunk instanceof Uint8Array ? chunk : String(chunk);
      totalBytes +=
        typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
      if (totalBytes > limit) {
        text = "";
        rejectBody(new HttpPayloadTooLargeError());
        return;
      }
      text +=
        typeof data === "string"
          ? decoder.decode() + data
          : decoder.decode(data, { stream: true });
    });
    req.on?.("end", () => {
      if (totalBytes <= limit) resolveBody(text + decoder.decode());
    });
    req.on?.("error", (err) => {
      rejectBody(err);
    });
  });

  return parseRequestJson(raw);
}

function resolveHandlers(options: HandlerOptions) {
  const runner =
    options.runner ??
    (options.document
      ? createLogicRunner({ ...options, document: options.document })
      : undefined);
  const dynamicRunner =
    options.dynamicRunner ??
    (options.storage
      ? createDynamicLogicRunner({
          ...options,
          storage: options.storage,
          bindings: options.bindings ?? [],
        })
      : undefined);
  const defaultFlowId = options.defaultFlowId;
  if (defaultFlowId !== undefined && !dynamicRunner)
    throw new Error("defaultFlowId requires a dynamic runner");

  return {
    runner,
    rootFlowId: defaultFlowId ?? runner?.document.id,
    hasRoot: runner !== undefined || defaultFlowId !== undefined,
    dynamicRunner,
    async execute(input: LogicRunnerExecuteInput) {
      if (defaultFlowId !== undefined && dynamicRunner)
        return dynamicRunner.execute(defaultFlowId, input);
      if (runner) return runner.execute(input);
      throw new FlowNotFoundError("Default flow was not configured");
    },
    async qaPack(shareable = false): Promise<QaAutomationPack> {
      const document =
        defaultFlowId !== undefined && dynamicRunner
          ? (await dynamicRunner.resolve(defaultFlowId))?.document
          : runner?.document;
      if (!document)
        throw new FlowNotFoundError(
          "Default flow has no active declarative document",
        );
      const generate = shareable
        ? generateShareableQaAutomationPack
        : generateQaAutomationPack;
      return generate(document, {
        catalog: options.catalog,
        baseUrl: options.qaBaseUrl,
        endpointPath:
          options.qaEndpointPath ??
          (shareable
            ? `${normalizeBasePath(options.basePath)}/dry-run`
            : undefined),
      });
    },
    findManagementRoute(method: string, path: string | null) {
      const route = matchManagementRoute(method, path);
      return route?.action === "catalog" ||
        route?.action === "metrics" ||
        options.storage
        ? route
        : null;
    },
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
    },
  });
}

function sendExpressJson(
  res: ExpressLikeResponse,
  statusCode: number,
  payload: unknown,
): void {
  res.statusCode = statusCode;
  res.setHeader?.("Content-Type", "application/json; charset=utf-8");
  if (typeof res.status === "function") {
    const chained = res.status(statusCode);
    if (chained && typeof chained.json === "function") {
      chained.json(payload);
      return;
    }
    if (chained && typeof chained.send === "function") {
      chained.send(JSON.stringify(payload));
      return;
    }
  }
  if (typeof res.json === "function") {
    res.json(payload);
    return;
  }
  if (typeof res.send === "function") {
    res.send(JSON.stringify(payload));
    return;
  }
  res.end?.(JSON.stringify(payload));
}

function mapErrorResponse(err: unknown): {
  status: number;
  body: { error: string; diagnostics?: readonly StaticDiagnostic[] };
} {
  if (err instanceof HttpForbiddenError)
    return { status: 403, body: { error: "Forbidden" } };
  if (err instanceof HttpPayloadTooLargeError)
    return { status: 413, body: { error: "Request body too large" } };
  const error = err instanceof Error ? err.message : String(err);
  if (
    err instanceof HttpBadRequestError ||
    err instanceof LegacyEffectIdempotencyKeyRequiredError ||
    err instanceof ZodError
  ) {
    return { status: 400, body: { error } };
  }
  if (err instanceof FlowNotFoundError) return { status: 404, body: { error } };
  if (err instanceof VersionConflictError)
    return { status: 409, body: { error } };
  if (err instanceof FlowVerificationError)
    return { status: 422, body: { error, diagnostics: err.diagnostics } };
  return { status: 500, body: { error: "Internal server error" } };
}

/**
 * Create a Web Fetch API handler (`(req: Request) => Promise<Response>`) exposing:
 * - `POST /execute`
 * - `POST /dry-run`
 * - `GET /qa-pack`
 */
export function createFetchHandler(
  config: HandlerOptions,
): (req: Request) => Promise<Response> {
  const options = {
    ...config,
    metrics:
      config.metrics ?? config.dynamicRunner?.metrics ?? new LogicMetrics(),
  };
  const handlers = resolveHandlers(options);
  const normalizedBase = normalizeBasePath(options.basePath);
  const bodyLimit = requestBodyLimit(options);

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url, "http://localhost");
    const routePath = normalizeRoutePath(url.pathname, normalizedBase);
    const method = req.method.toUpperCase();

    const isMatchedRoute =
      handlers.hasRoot &&
      ((method === "POST" &&
        (routePath === "/execute" || routePath === "/dry-run")) ||
        (method === "GET" && routePath === "/qa-pack"));
    const management = handlers.findManagementRoute(method, routePath);

    if ((!isMatchedRoute && !management) || routePath === null) {
      return jsonResponse(404, { error: "Not Found" });
    }

    const principal = await authenticateRequest(
      options,
      {
        method,
        path: routePath,
        headers: headersToRecord(req.headers),
      },
      !!management,
    );
    if (!principal) {
      return jsonResponse(403, { error: "Forbidden" });
    }

    try {
      if (management) {
        if (
          (url.searchParams.get("target") ??
            url.searchParams.get("version")) === "draft" &&
          !hasFlowCapability(principal.capability, "author")
        )
          return jsonResponse(403, { error: "Forbidden" });
        if (
          management.action === "metrics" &&
          url.searchParams.get("format") === "prometheus"
        )
          return new Response(options.metrics?.toPrometheus() ?? "", {
            headers: {
              "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
            },
          });
        return jsonResponse(
          200,
          await handleManagementRoute(
            management,
            url.searchParams,
            async () => {
              const body = await readFetchJsonObject(req, bodyLimit);
              if (
                isPlainObject(body) &&
                (((body.target === "draft" ||
                  body.target === "inline" ||
                  body.document !== undefined) &&
                  !hasFlowCapability(principal.capability, "author")) ||
                  (body.activateImmediately === true &&
                    !hasFlowCapability(principal.capability, "releaser")))
              )
                throw new HttpForbiddenError();
              return isPlainObject(body)
                ? {
                    ...body,
                    ...(options.authenticate && { actor: principal.actor }),
                    requestId:
                      req.headers.get("x-request-id") ?? body.requestId,
                    traceparent:
                      req.headers.get("traceparent") ?? body.traceparent,
                    idempotencyKey:
                      req.headers.get("idempotency-key") ?? body.idempotencyKey,
                  }
                : body;
            },
            validateExecuteBody,
            {
              ...options,
              principal,
              runner: handlers.dynamicRunner,
            },
          ),
        );
      }
      if (routePath === "/qa-pack") {
        return jsonResponse(200, await handlers.qaPack(true));
      }

      const rawBody = await readFetchJsonObject(req, bodyLimit);
      const body = validateExecuteBody(rawBody);
      const forceDryRun = routePath === "/dry-run";
      if (forceDryRun) validateViewerDryRun(principal, body);
      const input = {
        ...body,
        ...(options.authenticate && { actor: principal.actor }),
        requestId: req.headers.get("x-request-id") ?? body.requestId,
        traceparent: req.headers.get("traceparent") ?? body.traceparent,
        idempotencyKey:
          req.headers.get("idempotency-key") ?? body.idempotencyKey,
        dryRun: forceDryRun,
      };
      const result = await handlers.execute(
        forceDryRun
          ? input
          : await prepareLiveExecution(
              input,
              handlers.rootFlowId ?? "",
              principal,
              options.resolveLiveExecutionContext,
            ),
      );
      return jsonResponse(200, redactHttpEvaluation(result, options.catalog));
    } catch (err) {
      const { status, body } = mapErrorResponse(err);
      return jsonResponse(status, body);
    }
  };
}

/**
 * Create an Express-compatible middleware/router exposing `/execute`, `/dry-run`,
 * `/qa-pack`, plus `.execute`, `.dryRun`, and `.qaPack` helpers.
 */
export function createExpressRouter(
  options: LogicHttpHandlerOptions,
): LogicExpressRouter;
export function createExpressRouter(
  options: HandlerOptions,
): LogicManagementExpressRouter;
export function createExpressRouter(
  config: HandlerOptions,
): LogicManagementExpressRouter {
  const options = {
    ...config,
    metrics:
      config.metrics ?? config.dynamicRunner?.metrics ?? new LogicMetrics(),
  };
  const handlers = resolveHandlers(options);
  const normalizedBase = normalizeBasePath(options.basePath);
  const bodyLimit = requestBodyLimit(options);

  async function checkAuthorized(
    method: string,
    path: string,
    req: ExpressLikeRequest,
    res: ExpressLikeResponse,
  ): Promise<FlowPrincipal | null> {
    const principal = await authenticateRequest(
      options,
      {
        method,
        path,
        headers: headersToRecord(req.headers),
      },
      path.startsWith("/flows/") || path === "/catalog" || path === "/metrics",
    );
    if (!principal) {
      sendExpressJson(res, 403, { error: "Forbidden" });
      return null;
    }
    return principal;
  }

  async function handleExecuteRoute(
    req: ExpressLikeRequest,
    res: ExpressLikeResponse,
    routePath: "/execute" | "/dry-run",
    forceDryRun: boolean,
  ): Promise<void> {
    const principal = await checkAuthorized("POST", routePath, req, res);
    if (!principal) return;
    try {
      const rawBody = await readExpressBody(req, bodyLimit);
      const body = validateExecuteBody(rawBody);
      if (forceDryRun) validateViewerDryRun(principal, body);
      const headers = headersToRecord(req.headers);
      const input = {
        ...body,
        ...(options.authenticate && { actor: principal.actor }),
        requestId: headers["x-request-id"] ?? body.requestId,
        traceparent: headers.traceparent ?? body.traceparent,
        idempotencyKey: headers["idempotency-key"] ?? body.idempotencyKey,
        dryRun: forceDryRun,
      };
      const result = await handlers.execute(
        forceDryRun
          ? input
          : await prepareLiveExecution(
              input,
              handlers.rootFlowId ?? "",
              principal,
              options.resolveLiveExecutionContext,
            ),
      );
      sendExpressJson(res, 200, redactHttpEvaluation(result, options.catalog));
    } catch (err) {
      const { status, body } = mapErrorResponse(err);
      sendExpressJson(res, status, body);
    }
  }

  async function handleQaPackRoute(
    req: ExpressLikeRequest,
    res: ExpressLikeResponse,
  ): Promise<void> {
    if (!(await checkAuthorized("GET", "/qa-pack", req, res))) return;
    try {
      sendExpressJson(res, 200, await handlers.qaPack(true));
    } catch (err) {
      const { status, body } = mapErrorResponse(err);
      sendExpressJson(res, status, body);
    }
  }

  const router = async (
    req: ExpressLikeRequest,
    res: ExpressLikeResponse,
    next?: ExpressNextFunction,
  ): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const rawPath = req.path ?? req.url ?? "/";
    const routePath = normalizeRoutePath(rawPath, normalizedBase, req.baseUrl);
    const management = handlers.findManagementRoute(method, routePath);
    if (management && routePath !== null) {
      const principal = await checkAuthorized(method, routePath, req, res);
      if (!principal) return;
      try {
        const query = new URL(req.url ?? rawPath, "http://localhost")
          .searchParams;
        if (
          (query.get("target") ?? query.get("version")) === "draft" &&
          !hasFlowCapability(principal.capability, "author")
        ) {
          sendExpressJson(res, 403, { error: "Forbidden" });
          return;
        }
        if (
          management.action === "metrics" &&
          query.get("format") === "prometheus"
        ) {
          res.statusCode = 200;
          res.setHeader?.(
            "Content-Type",
            "text/plain; version=0.0.4; charset=utf-8",
          );
          res.end?.(options.metrics?.toPrometheus() ?? "");
          return;
        }
        const body = await handleManagementRoute(
          management,
          query,
          async () => {
            const raw = await readExpressBody(req, bodyLimit);
            if (
              isPlainObject(raw) &&
              (((raw.target === "draft" ||
                raw.target === "inline" ||
                raw.document !== undefined) &&
                !hasFlowCapability(principal.capability, "author")) ||
                (raw.activateImmediately === true &&
                  !hasFlowCapability(principal.capability, "releaser")))
            )
              throw new HttpForbiddenError();
            return isPlainObject(raw)
              ? {
                  ...raw,
                  ...(options.authenticate && { actor: principal.actor }),
                  requestId:
                    headersToRecord(req.headers)["x-request-id"] ??
                    raw.requestId,
                  traceparent:
                    headersToRecord(req.headers).traceparent ?? raw.traceparent,
                  idempotencyKey:
                    headersToRecord(req.headers)["idempotency-key"] ??
                    raw.idempotencyKey,
                }
              : raw;
          },
          validateExecuteBody,
          {
            ...options,
            principal,
            runner: handlers.dynamicRunner,
          },
        );
        sendExpressJson(res, 200, body);
      } catch (err) {
        const { status, body } = mapErrorResponse(err);
        sendExpressJson(res, status, body);
      }
      return;
    }

    if (handlers.hasRoot && method === "POST" && routePath === "/execute") {
      await handleExecuteRoute(req, res, "/execute", false);
      return;
    }
    if (handlers.hasRoot && method === "POST" && routePath === "/dry-run") {
      await handleExecuteRoute(req, res, "/dry-run", true);
      return;
    }
    if (handlers.hasRoot && method === "GET" && routePath === "/qa-pack") {
      await handleQaPackRoute(req, res);
      return;
    }

    if (next) {
      next();
      return;
    }
    sendExpressJson(res, 404, { error: "Not Found" });
  };

  const executeHelper = (async (
    reqOrInput: ExpressLikeRequest | LogicRunnerExecuteInput,
    res?: ExpressLikeResponse,
  ): Promise<EvaluationResult | undefined> => {
    if (res !== undefined && typeof res === "object" && res !== null) {
      await handleExecuteRoute(
        reqOrInput as ExpressLikeRequest,
        res,
        "/execute",
        false,
      );
      return undefined;
    }
    const body = validateExecuteBody(reqOrInput);
    return handlers.execute({ ...body, dryRun: false });
  }) as LogicExpressRouter["execute"];

  const dryRunHelper = (async (
    reqOrInput: ExpressLikeRequest | LogicRunnerExecuteInput,
    res?: ExpressLikeResponse,
  ): Promise<EvaluationResult | undefined> => {
    if (res !== undefined && typeof res === "object" && res !== null) {
      await handleExecuteRoute(
        reqOrInput as ExpressLikeRequest,
        res,
        "/dry-run",
        true,
      );
      return undefined;
    }
    const body = validateExecuteBody(reqOrInput);
    return handlers.execute({ ...body, dryRun: true });
  }) as LogicExpressRouter["dryRun"];

  const qaPackHelper = (async (
    req?: ExpressLikeRequest,
    res?: ExpressLikeResponse,
  ): Promise<QaAutomationPack | undefined> => {
    if (req !== undefined && res !== undefined) {
      await handleQaPackRoute(req, res);
      return undefined;
    }
    return handlers.qaPack();
  }) as LogicExpressRouter["qaPack"];

  Object.defineProperty(router, "runner", {
    value: handlers.runner,
    enumerable: true,
    writable: false,
  });
  router.execute = executeHelper;
  router.dryRun = dryRunHelper;
  router.qaPack = qaPackHelper;

  return router as LogicManagementExpressRouter;
}
