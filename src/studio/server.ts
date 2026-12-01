import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { FactCatalog, LogicDocument } from "../core";

const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Logic Flow Studio</title>
<link rel="stylesheet" href="/studio.css">
<main id="root"><p role="status">Loading Studio…</p></main>
<script type="module" src="/studio.js"></script>
</html>`;

export async function startStudioServer(options: {
  flow: LogicDocument;
  catalog: FactCatalog;
  port: number;
  assets: URL;
}): Promise<string> {
  const [js, css] = await Promise.all([
    readFile(new URL("studio.js", options.assets)),
    readFile(new URL("studio.css", options.assets)),
  ]);
  const files = new Map([
    ["/", { type: "text/html; charset=utf-8", body: page }],
    ["/studio.js", { type: "text/javascript; charset=utf-8", body: js }],
    ["/studio.css", { type: "text/css; charset=utf-8", body: css }],
    [
      "/document.json",
      {
        type: "application/json; charset=utf-8",
        body: JSON.stringify({ flow: options.flow, catalog: options.catalog }),
      },
    ],
  ]);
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
    if (req.method !== "GET") {
      res.writeHead(405, { Allow: "GET" }).end();
      return;
    }
    const file = files.get(req.url ?? "");
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": file.type }).end(file.body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Studio could not determine its listening port.");
  host = `127.0.0.1:${address.port}`;
  return `http://${host}`;
}
