import { readFile } from "node:fs/promises";
import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from "node:http";
import type { FactCatalog, LogicDocument } from "../core";
import { appearanceBootstrap } from "./appearance-state";
import {
  StudioConflictError,
  type StudioFile,
  type StudioFiles,
  type StudioParityReport,
  parseStudioFlow,
  saveStudioFile,
} from "./files";

export type { StudioParityReport } from "./files";

const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Logic Flow Studio</title>
<script>${appearanceBootstrap}</script>
<link rel="stylesheet" href="/studio.css">
<main id="root"><p role="status">Loading Studio…</p></main>
<script type="module" src="/studio.js"></script>
</html>`;

const STATIC_ASSET_EXT_RE =
  /\.(?:js|mjs|cjs|css|map|json|ico|png|svg|woff2|woff|ttf|otf|webp|jpg|jpeg|gif|wasm)$/i;

function renderStudioPage(files: StudioFiles, url: URL): string {
  const flowId = (
    url.searchParams.get("flowId") ?? url.searchParams.get("flow")
  )?.trim();
  const entry =
    files.entries.find((item) => item.flow.id === flowId) ??
    files.entries.find((item) => item.fileName === flowId) ??
    files.entries[0];
  if (!entry) return page;
  const escapedName = entry.flow.name
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return page.replace(
    "<title>Logic Flow Studio</title>",
    () => `<title>${escapedName} · Logic Flow Studio</title>`,
  );
}

interface StudioTarget {
  key: number;
  fileName: string;
  revision?: string;
}

export type StudioPayload = {
  catalog: FactCatalog;
  writable?: boolean;
  parityReport?: StudioParityReport;
} & (
  | { flow: LogicDocument; target?: StudioTarget }
  | { entries: (StudioTarget & { flow: LogicDocument })[] }
);

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  isHead = false,
): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  if (isHead) {
    res.end();
    return;
  }
  res.end(JSON.stringify(body));
}

const MAX_SAVE_BYTES = 10 * 1024 * 1024;

class SaveTooLargeError extends Error {}

async function readSaveBody(req: IncomingMessage): Promise<unknown> {
  if (Number(req.headers["content-length"]) > MAX_SAVE_BYTES) {
    req.resume();
    throw new SaveTooLargeError();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_SAVE_BYTES) {
      req.resume();
      throw new SaveTooLargeError();
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function saveRequest(
  req: IncomingMessage,
  res: ServerResponse,
  entry: StudioFile,
  pending: Set<StudioFile>,
): Promise<void> {
  if (
    req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json"
  ) {
    sendJson(res, 415, { error: "Expected application/json." });
    return;
  }
  let flow: LogicDocument;
  try {
    flow = parseStudioFlow(await readSaveBody(req));
    if (flow.id !== entry.flow.id)
      throw new Error("The flow ID cannot be changed.");
  } catch (error) {
    if (error instanceof SaveTooLargeError) {
      sendJson(res, 413, {
        error: "Flow documents larger than 10 MB cannot be saved.",
      });
      return;
    }
    sendJson(res, 400, {
      error: error instanceof Error ? error.message : "Invalid flow document.",
    });
    return;
  }
  if (req.headers["if-match"] !== `"${entry.revision}"` || pending.has(entry)) {
    sendJson(res, 409, {
      error:
        "This flow changed or is being saved in another tab. Download your changes before reloading Studio.",
    });
    return;
  }
  pending.add(entry);
  try {
    entry.revision = await saveStudioFile(entry, flow);
    entry.flow = flow;
    sendJson(res, 200, { revision: entry.revision });
  } catch (error) {
    if (error instanceof StudioConflictError) {
      sendJson(res, 409, { error: error.message });
    } else {
      sendJson(res, 500, {
        error:
          "Could not write the flow file. Check write access to its directory and retry.",
      });
    }
  } finally {
    pending.delete(entry);
  }
}

export async function startStudioServer(options: {
  files: StudioFiles;
  catalog: FactCatalog;
  port: number;
  assets: URL;
  write: boolean;
  parityReport?: StudioParityReport;
}): Promise<{ url: string; close: () => Promise<void> }> {
  const effectiveParityReport =
    options.parityReport ?? options.files.parityReport;
  const [js, css, jsMap, cssMap] = await Promise.all([
    readFile(new URL("studio.js", options.assets)),
    readFile(new URL("studio.css", options.assets)),
    readFile(new URL("studio.js.map", options.assets)).catch(() => undefined),
    readFile(new URL("studio.css.map", options.assets)).catch(() => undefined),
  ]);
  const assets = new Map<string, { type: string; body: string | Buffer }>([
    ["/studio.js", { type: "text/javascript; charset=utf-8", body: js }],
    ["/studio.css", { type: "text/css; charset=utf-8", body: css }],
  ]);
  if (jsMap !== undefined) {
    assets.set("/studio.js.map", {
      type: "application/json; charset=utf-8",
      body: jsMap,
    });
  }
  if (cssMap !== undefined) {
    assets.set("/studio.css.map", {
      type: "application/json; charset=utf-8",
      body: cssMap,
    });
  }
  const pending = new Set<StudioFile>();
  const getTarget = (entry: StudioFile, key: number): StudioTarget => ({
    key,
    fileName: entry.fileName,
    ...(options.write ? { revision: entry.revision } : {}),
  });
  let host = "";
  const server = createServer((req, res) => {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'",
    );
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    if (req.headers.host !== host) {
      res.writeHead(403).end();
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400).end();
      return;
    }
    const pathname = parsedUrl.pathname;

    if (req.method === "PUT" && options.write) {
      if (req.headers.origin !== `http://${host}`) {
        res.writeHead(403).end();
        return;
      }
      const match = /^\/flows\/(\d+)$/.exec(pathname);
      const entry = match && options.files.entries[Number(match[1])];
      if (!entry) {
        res.writeHead(404).end();
        return;
      }
      void saveRequest(req, res, entry, pending);
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    const isHead = req.method === "HEAD";

    if (pathname === "/document.json") {
      const catalog = options.catalog;
      const files = options.files;
      const parityField = effectiveParityReport
        ? { parityReport: effectiveParityReport }
        : {};
      const data: StudioPayload =
        files.kind === "single"
          ? {
              flow: files.entries[0].flow,
              catalog,
              writable: Boolean(options.write),
              ...parityField,
              ...(options.write
                ? { target: getTarget(files.entries[0], 0) }
                : {}),
            }
          : {
              catalog,
              writable: Boolean(options.write),
              ...parityField,
              entries: files.entries.map((entry, key) => ({
                ...getTarget(entry, key),
                flow: entry.flow,
              })),
            };
      sendJson(res, 200, data, isHead);
      return;
    }

    if (pathname === "/parity.json") {
      if (!effectiveParityReport) {
        res.writeHead(404).end();
        return;
      }
      sendJson(res, 200, effectiveParityReport, isHead);
      return;
    }

    const file = assets.get(pathname);
    if (file) {
      res.writeHead(200, { "Content-Type": file.type });
      if (isHead) {
        res.end();
      } else {
        res.end(file.body);
      }
      return;
    }

    if (
      pathname === "/flows" ||
      pathname.startsWith("/flows/") ||
      STATIC_ASSET_EXT_RE.test(pathname)
    ) {
      res.writeHead(404).end();
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (isHead) {
      res.end();
    } else {
      res.end(renderStudioPage(options.files, parsedUrl));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Studio could not determine its listening port.");
  host = `127.0.0.1:${address.port}`;
  return {
    url: `http://${host}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
