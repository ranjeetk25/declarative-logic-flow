import type { LogicDocument } from "../core/types";

export const LOGIC_FLOW_APP_RESOURCE_URI =
  "ui://logic-flow/canvas.html" as const;

export interface LogicFlowAppHtmlOptions {
  title?: string;
  studioBaseUrl?: string;
  initialDocument?: LogicDocument;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Allow only safe Studio/preview URL schemes (`http:`, `https:`, relative `/`, or `#pako:` fragments).
 */
export function isSafeStudioUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith("//")) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control chars before scheme check
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  return (
    /^https?:\/\//i.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("#pako:")
  );
}

function serializeBootPayload(options?: LogicFlowAppHtmlOptions): string {
  const boot: Record<string, unknown> = {};
  if (
    options?.studioBaseUrl !== undefined &&
    isSafeStudioUrl(options.studioBaseUrl)
  ) {
    boot.studioBaseUrl = options.studioBaseUrl.trim();
  }
  if (options?.initialDocument !== undefined) {
    boot.initialDocument = options.initialDocument;
  }
  return JSON.stringify(boot)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const APP_CSS = `
:root {
  color-scheme: light dark;
  --lf-bg: var(--color-background-primary, #ffffff);
  --lf-surface: var(--color-background-secondary, #f4f4f5);
  --lf-surface-elevated: var(--color-background-tertiary, #fafafa);
  --lf-muted: var(--color-background-secondary, #f4f4f5);
  --lf-border: var(--color-border-primary, #e4e4e7);
  --lf-border-strong: var(--color-border-secondary, #d4d4d8);
  --lf-text: var(--color-text-primary, #09090b);
  --lf-text-muted: var(--color-text-secondary, #71717a);
  --lf-accent: var(--color-text-info, #18181b);
  --lf-accent-fg: var(--color-text-inverse, #fafafa);
  --lf-font-sans: var(--font-sans, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  --lf-font-mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  --lf-branch: #2563eb;
  --lf-decisionTable: #7c3aed;
  --lf-compute: #0891b2;
  --lf-step: #d97706;
  --lf-subflow: #4f46e5;
  --lf-terminal: #059669;
  --lf-matched: #16a34a;
  --lf-matched-bg: rgba(22, 163, 74, 0.12);
  --lf-error: #dc2626;
  --lf-error-bg: rgba(220, 38, 38, 0.12);
  --lf-warn: #d97706;
  --lf-warn-bg: rgba(217, 119, 6, 0.12);
  --lf-radius: 8px;
}

:root[data-theme="dark"] {
  color-scheme: dark;
  --lf-bg: var(--color-background-primary, #09090b);
  --lf-surface: var(--color-background-secondary, #18181b);
  --lf-surface-elevated: var(--color-background-tertiary, #27272a);
  --lf-muted: var(--color-background-secondary, #18181b);
  --lf-border: var(--color-border-primary, #27272a);
  --lf-border-strong: var(--color-border-secondary, #3f3f46);
  --lf-text: var(--color-text-primary, #fafafa);
  --lf-text-muted: var(--color-text-secondary, #a1a1aa);
  --lf-accent: var(--color-text-info, #fafafa);
  --lf-accent-fg: var(--color-text-inverse, #09090b);
  --lf-branch: #60a5fa;
  --lf-decisionTable: #a78bfa;
  --lf-compute: #22d3ee;
  --lf-step: #fbbf24;
  --lf-subflow: #818cf8;
  --lf-terminal: #34d399;
  --lf-matched: #22c55e;
  --lf-matched-bg: rgba(34, 197, 94, 0.16);
  --lf-error: #f87171;
  --lf-error-bg: rgba(248, 113, 113, 0.16);
  --lf-warn: #fbbf24;
  --lf-warn-bg: rgba(251, 191, 36, 0.16);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --lf-bg: var(--color-background-primary, #09090b);
    --lf-surface: var(--color-background-secondary, #18181b);
    --lf-surface-elevated: var(--color-background-tertiary, #27272a);
    --lf-muted: var(--color-background-secondary, #18181b);
    --lf-border: var(--color-border-primary, #27272a);
    --lf-border-strong: var(--color-border-secondary, #3f3f46);
    --lf-text: var(--color-text-primary, #fafafa);
    --lf-text-muted: var(--color-text-secondary, #a1a1aa);
    --lf-accent: var(--color-text-info, #fafafa);
    --lf-accent-fg: var(--color-text-inverse, #09090b);
    --lf-branch: #60a5fa;
    --lf-decisionTable: #a78bfa;
    --lf-compute: #22d3ee;
    --lf-step: #fbbf24;
    --lf-subflow: #818cf8;
    --lf-terminal: #34d399;
    --lf-matched: #22c55e;
    --lf-matched-bg: rgba(34, 197, 94, 0.16);
    --lf-error: #f87171;
    --lf-error-bg: rgba(248, 113, 113, 0.16);
    --lf-warn: #fbbf24;
    --lf-warn-bg: rgba(251, 191, 36, 0.16);
  }
}

* {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  background: var(--lf-bg);
  color: var(--lf-text);
  font-family: var(--lf-font-sans);
  font-size: 13px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}

.lf-app {
  display: flex;
  flex-direction: column;
  min-height: 620px;
  height: 100vh;
  background: var(--lf-bg);
  color: var(--lf-text);
}

.lf-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--lf-border);
  background: var(--lf-surface);
  flex-wrap: wrap;
}

.lf-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}

.lf-dot {
  width: 9px;
  height: 9px;
  border-radius: 999px;
  background: var(--lf-terminal);
  flex-shrink: 0;
}

.lf-title {
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
  margin: 0;
}

.lf-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--lf-border);
  background: var(--lf-bg);
  color: var(--lf-text-muted);
  font-family: var(--lf-font-mono);
  font-size: 11px;
  white-space: nowrap;
}

.lf-pill.is-ok {
  color: var(--lf-matched);
  background: var(--lf-matched-bg);
  border-color: transparent;
}

.lf-pill.is-error {
  color: var(--lf-error);
  background: var(--lf-error-bg);
  border-color: transparent;
}

.lf-pill.is-warn {
  color: var(--lf-warn);
  background: var(--lf-warn-bg);
  border-color: transparent;
}

.lf-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.lf-btn {
  appearance: none;
  border: 1px solid var(--lf-border);
  background: var(--lf-bg);
  color: var(--lf-text);
  font-family: var(--lf-font-sans);
  font-size: 12px;
  font-weight: 500;
  padding: 5px 10px;
  border-radius: 6px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
}

.lf-btn:hover:not(:disabled) {
  background: var(--lf-surface-elevated);
  border-color: var(--lf-border-strong);
}

.lf-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.lf-btn-primary {
  background: var(--lf-text);
  color: var(--lf-bg);
  border-color: var(--lf-text);
}

.lf-btn-primary:hover:not(:disabled) {
  opacity: 0.9;
  background: var(--lf-text);
}

.lf-banner {
  display: none;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--lf-border);
  background: var(--lf-warn-bg);
  color: var(--lf-text);
  font-size: 12px;
}

.lf-banner.is-visible {
  display: flex;
}

.lf-banner.is-error {
  background: var(--lf-error-bg);
}

.lf-workspace {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(320px, 1fr);
  flex: 1;
  min-height: 0;
}

@media (max-width: 900px) {
  .lf-workspace {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(300px, 1fr) minmax(280px, 1fr);
  }
}

.lf-canvas-pane {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid var(--lf-border);
  background: radial-gradient(circle, var(--lf-border) 1px, transparent 1px) 0 0 / 18px 18px var(--lf-bg);
  overflow: hidden;
}

@media (max-width: 900px) {
  .lf-canvas-pane {
    border-right: 0;
    border-bottom: 1px solid var(--lf-border);
  }
}

.lf-canvas-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--lf-border);
  background: var(--lf-surface);
  z-index: 3;
}

.lf-toolbar-group {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.lf-viewport {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  cursor: grab;
  touch-action: none;
}

.lf-viewport.is-panning {
  cursor: grabbing;
}

.lf-stage {
  position: absolute;
  top: 0;
  left: 0;
  transform-origin: 0 0;
  will-change: transform;
}

.lf-edges {
  position: absolute;
  top: 0;
  left: 0;
  overflow: visible;
  pointer-events: none;
}

.lf-edge-path {
  fill: none;
  stroke: var(--lf-border-strong);
  stroke-width: 1.75;
}

.lf-edge-path.is-active {
  stroke: var(--lf-matched);
  stroke-width: 2.75;
}

.lf-edge-label-bg {
  fill: var(--lf-bg);
  stroke: var(--lf-border);
  stroke-width: 1;
}

.lf-edge-label {
  fill: var(--lf-text-muted);
  font-family: var(--lf-font-mono);
  font-size: 10px;
  dominant-baseline: middle;
  text-anchor: middle;
}

.lf-edge-label.is-active {
  fill: var(--lf-matched);
  font-weight: 600;
}

.lf-nodes {
  position: relative;
}

.lf-node {
  position: absolute;
  width: 224px;
  min-height: 98px;
  padding: 10px 11px;
  border-radius: var(--lf-radius);
  border: 1px solid var(--lf-border);
  background: var(--lf-bg);
  color: var(--lf-text);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
  cursor: pointer;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: border-color 120ms ease, box-shadow 120ms ease, transform 120ms ease;
}

.lf-node:hover {
  border-color: var(--lf-border-strong);
}

.lf-node.is-visited {
  border-color: var(--lf-matched);
  background: linear-gradient(0deg, var(--lf-matched-bg), var(--lf-matched-bg)), var(--lf-bg);
}

.lf-node.is-final {
  border-color: var(--lf-matched);
  border-width: 2px;
  box-shadow: 0 0 0 3px var(--lf-matched-bg);
}

.lf-node.is-selected {
  outline: 2px solid var(--lf-accent);
  outline-offset: 2px;
}

.lf-node-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.lf-kind-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  font-family: var(--lf-font-mono);
  font-size: 10px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  border: 1px solid currentColor;
}

.lf-kind-branch { color: var(--lf-branch); }
.lf-kind-decisionTable { color: var(--lf-decisionTable); }
.lf-kind-compute { color: var(--lf-compute); }
.lf-kind-step { color: var(--lf-step); }
.lf-kind-subflow { color: var(--lf-subflow); }
.lf-kind-terminal { color: var(--lf-terminal); }

.lf-node-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--lf-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.lf-node-id {
  font-family: var(--lf-font-mono);
  font-size: 11px;
  color: var(--lf-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.lf-node-meta {
  font-size: 11px;
  color: var(--lf-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.lf-empty-canvas {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 24px;
  color: var(--lf-text-muted);
  pointer-events: none;
}

.lf-side-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--lf-bg);
}

.lf-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--lf-border);
  background: var(--lf-surface);
  overflow-x: auto;
}

.lf-tab {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--lf-text-muted);
  font-family: var(--lf-font-sans);
  font-size: 12px;
  font-weight: 500;
  padding: 5px 10px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
}

.lf-tab.is-active {
  background: var(--lf-bg);
  color: var(--lf-text);
  border-color: var(--lf-border);
}

.lf-tab-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.lf-card {
  border: 1px solid var(--lf-border);
  border-radius: var(--lf-radius);
  background: var(--lf-surface-elevated);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.lf-card.is-matched {
  border-color: var(--lf-matched);
  background: var(--lf-matched-bg);
}

.lf-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.lf-card-title {
  font-weight: 600;
  font-size: 12px;
}

.lf-mono {
  font-family: var(--lf-font-mono);
  font-size: 11px;
}

.lf-muted {
  color: var(--lf-text-muted);
  font-size: 12px;
}

.lf-table-wrap {
  width: 100%;
  overflow-x: auto;
  border: 1px solid var(--lf-border);
  border-radius: 6px;
  background: var(--lf-bg);
}

table.lf-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

table.lf-table th,
table.lf-table td {
  padding: 6px 8px;
  border-bottom: 1px solid var(--lf-border);
  border-right: 1px solid var(--lf-border);
  text-align: left;
  vertical-align: top;
}

table.lf-table th:last-child,
table.lf-table td:last-child {
  border-right: 0;
}

table.lf-table tr:last-child td {
  border-bottom: 0;
}

table.lf-table th {
  background: var(--lf-surface);
  font-size: 11px;
  font-weight: 600;
  color: var(--lf-text-muted);
}

table.lf-table tr.is-selected-row td {
  background: var(--lf-matched-bg);
}

table.lf-table tr.is-miss-row td {
  opacity: 0.72;
}

.lf-cell-badge {
  display: inline-block;
  padding: 2px 6px;
  border-radius: 4px;
  border: 1px solid var(--lf-border);
  background: var(--lf-surface);
  font-family: var(--lf-font-mono);
  font-size: 11px;
}

.lf-cell-trace {
  margin-top: 4px;
  font-family: var(--lf-font-mono);
  font-size: 10px;
}

.lf-cell-trace.is-pass {
  color: var(--lf-matched);
}

.lf-cell-trace.is-fail {
  color: var(--lf-error);
}

.lf-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

@media (max-width: 560px) {
  .lf-form-grid {
    grid-template-columns: 1fr;
  }
}

.lf-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.lf-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--lf-text-muted);
}

.lf-input,
.lf-textarea {
  width: 100%;
  border: 1px solid var(--lf-border);
  border-radius: 6px;
  background: var(--lf-bg);
  color: var(--lf-text);
  font-family: var(--lf-font-mono);
  font-size: 11px;
  padding: 6px 8px;
}

.lf-textarea {
  min-height: 92px;
  resize: vertical;
}

.lf-code {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--lf-border);
  background: var(--lf-bg);
  font-family: var(--lf-font-mono);
  font-size: 11px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

.lf-link-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--lf-branch);
  font-family: var(--lf-font-mono);
  font-size: 11px;
  padding: 0;
  cursor: pointer;
  text-decoration: underline;
}
`;

const APP_JS = `
(function () {
  "use strict";

  var SVG_NS = "http://www.w3.org/2000/svg";
  var NODE_W = 224;
  var NODE_H = 104;

  var state = {
    document: null,
    diagnostics: [],
    mermaid: "",
    previewUrl: null,
    logicHash: null,
    studioBaseUrl: null,
    flowId: null,
    evaluation: null,
    selectedStateId: null,
    activeTab: "inspector",
    hostCapabilities: {},
    hostContext: {},
    displayMode: "inline",
    statusText: "Ready",
    banner: null,
    zoom: 1,
    panX: 24,
    panY: 24,
    playgroundDirty: false,
    hasToolInputSnapshot: false
  };

  var rpcCounter = 1;
  var pendingRpc = new Map();
  var resizeObserver = null;
  var resizeRaf = 0;
  var lastSizeW = -1;
  var lastSizeH = -1;

  function nextId() {
    var id = rpcCounter;
    rpcCounter += 1;
    return id;
  }

  function hasParentHost() {
    return Boolean(window.parent && window.parent !== window);
  }

  function isSafeStudioUrl(url) {
    if (typeof url !== "string") return false;
    var trimmed = url.trim();
    if (!trimmed || trimmed.indexOf("//") === 0) return false;
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false;
    return (
      /^https?:\/\//i.test(trimmed) ||
      trimmed.charAt(0) === "/" ||
      trimmed.indexOf("#pako:") === 0
    );
  }

  function postToParent(payload) {
    if (!hasParentHost()) return;
    window.parent.postMessage(payload, "*");
  }

  function sendRequest(method, params) {
    if (!hasParentHost()) {
      return Promise.reject(new Error("No parent MCP Apps host"));
    }
    var id = nextId();
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        pendingRpc.delete(id);
        reject(new Error("RPC timeout for " + method));
      }, 20000);
      pendingRpc.set(id, { resolve: resolve, reject: reject, timer: timer });
      postToParent({
        jsonrpc: "2.0",
        id: id,
        method: method,
        params: params || {}
      });
    });
  }

  function sendNotification(method, params) {
    if (!hasParentHost()) return;
    postToParent({
      jsonrpc: "2.0",
      method: method,
      params: params || {}
    });
  }

  function sendResponse(id, result) {
    postToParent({
      jsonrpc: "2.0",
      id: id,
      result: result === undefined ? {} : result
    });
  }

  function sendRpcError(id, code, message) {
    postToParent({
      jsonrpc: "2.0",
      id: id,
      error: { code: code, message: message }
    });
  }

  function clearEl(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs) {
    var node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      var keys = Object.keys(attrs);
      for (var i = 0; i < keys.length; i += 1) {
        node.setAttribute(keys[i], String(attrs[keys[i]]));
      }
    }
    return node;
  }

  function formatScalar(v) {
    if (v === undefined) return "undefined";
    if (v === null) return "null";
    if (typeof v === "string") return JSON.stringify(v);
    if (Array.isArray(v)) return JSON.stringify(v);
    if (typeof v === "object") return JSON.stringify(v);
    return String(v);
  }

  function formatPredicate(p) {
    if (!p || typeof p !== "object") return "*";
    var op = p.op || "any";
    if (op === "any") return "*";
    if (["isSet", "isNotSet", "truthy", "falsy", "isValid", "isEmpty", "isNotEmpty"].includes(op)) {
      return op;
    }
    if (op === "eq" || op === "neq") {
      return (op === "eq" ? "= " : "!= ") + formatScalar(p.value);
    }
    if (op === "in" || op === "notIn" || op === "containsAny" || op === "containsAll") {
      return op + " " + JSON.stringify(Array.isArray(p.value) ? p.value : []);
    }
    if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
      var sym = op === "gt" ? ">" : op === "gte" ? ">=" : op === "lt" ? "<" : "<=";
      return sym + " " + String(p.value);
    }
    if (op === "between") {
      var l = p.minInclusive === false ? "(" : "[";
      var r = p.maxInclusive === false ? ")" : "]";
      return "between " + l + p.min + ", " + p.max + r;
    }
    if (op === "contains" || op === "notContains" || op === "startsWith" || op === "endsWith" || op === "regex") {
      return op + " " + JSON.stringify(p.value) + (p.ignoreCase ? " (i)" : "");
    }
    if (op === "relativeOffset") {
      var minLabel = p.min === null || p.min === undefined ? "-inf" : String(p.min);
      var maxLabel = p.max === null || p.max === undefined ? "+inf" : String(p.max);
      var suffix = p.mode ? " (" + p.mode + ")" : "";
      return "offset [" + minLabel + ", " + maxLabel + "] " + (p.unit || "days") + suffix;
    }
    if (op === "onCalendarDate" || op === "beforeDate" || op === "afterDate") {
      return op + " " + (p.date || "");
    }
    if (op === "dateBetween") {
      return "dateBetween [" + (p.minDate || "") + " .. " + (p.maxDate || "") + "]";
    }
    return op;
  }

  function formatCondition(node) {
    if (!node || typeof node !== "object") return "true";
    if (node.op === "all" || node.op === "anyGroup") {
      var joiner = node.op === "all" ? " AND " : " OR ";
      var items = Array.isArray(node.conditions) ? node.conditions : [];
      if (items.length === 0) return node.op + "()";
      var parts = [];
      for (var i = 0; i < items.length; i += 1) {
        parts.push(formatCondition(items[i]));
      }
      return "(" + parts.join(joiner) + ")";
    }
    if (node.op === "not") {
      return "NOT (" + formatCondition(node.condition) + ")";
    }
    var prefix = node.fact ? node.fact + " " : "";
    return prefix + formatPredicate(node);
  }

  function formatDerivedExpr(expr) {
    if (!expr || typeof expr !== "object") return "";
    if (expr.kind === "fact") return String(expr.fact || "");
    if (expr.kind === "const") return formatScalar(expr.value);
    if (expr.kind === "sum" || expr.kind === "coalesce") {
      var arr = Array.isArray(expr.inputs) ? expr.inputs : [];
      var mapped = [];
      for (var i = 0; i < arr.length; i += 1) {
        mapped.push(formatDerivedExpr(arr[i]));
      }
      return expr.kind + "(" + mapped.join(", ") + ")";
    }
    if (expr.kind === "weightedSum") {
      var terms = Array.isArray(expr.terms) ? expr.terms : [];
      var termStrs = [];
      for (var j = 0; j < terms.length; j += 1) {
        termStrs.push(terms[j].weight + " * " + terms[j].fact);
      }
      return "weightedSum(" + termStrs.join(" + ") + ")";
    }
    if (expr.kind === "clamp") {
      return "clamp(" + formatDerivedExpr(expr.expr) + ", " + expr.min + ", " + expr.max + ")";
    }
    if (expr.kind === "mapValue") {
      return "mapValue(" + expr.fact + ")";
    }
    if (expr.kind === "dateDiff") {
      return "dateDiff(" + expr.fact + ", " + expr.unit + ")";
    }
    return JSON.stringify(expr);
  }

  function applyTheme(theme) {
    if (theme !== "light" && theme !== "dark") return;
    document.documentElement.setAttribute("data-theme", theme);
    document.documentElement.style.colorScheme = theme;
  }

  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== "object") return;
    var keys = Object.keys(ctx);
    for (var i = 0; i < keys.length; i += 1) {
      state.hostContext[keys[i]] = ctx[keys[i]];
    }
    if (ctx.theme === "light" || ctx.theme === "dark") {
      applyTheme(ctx.theme);
    }
    if (ctx.styles && ctx.styles.variables && typeof ctx.styles.variables === "object") {
      var vars = ctx.styles.variables;
      var varKeys = Object.keys(vars);
      for (var j = 0; j < varKeys.length; j += 1) {
        var k = varKeys[j];
        var v = vars[k];
        if (k.indexOf("--") === 0 && typeof v === "string") {
          document.documentElement.style.setProperty(k, v);
        }
      }
    }
    if (ctx.displayMode === "inline" || ctx.displayMode === "fullscreen" || ctx.displayMode === "pip") {
      state.displayMode = ctx.displayMode;
    }
    var appEl = document.getElementById("lf-app");
    if (appEl && ctx.safeAreaInsets && typeof ctx.safeAreaInsets === "object") {
      var ins = ctx.safeAreaInsets;
      appEl.style.paddingTop = (Number(ins.top) || 0) + "px";
      appEl.style.paddingRight = (Number(ins.right) || 0) + "px";
      appEl.style.paddingBottom = (Number(ins.bottom) || 0) + "px";
      appEl.style.paddingLeft = (Number(ins.left) || 0) + "px";
    }
    if (typeof ctx.timeZone === "string" && !state.playgroundDirty) {
      var tzInput = document.getElementById("pg-tz");
      if (tzInput && !tzInput.value) {
        tzInput.value = ctx.timeZone;
      }
    }
    renderHeader();
  }

  function extractToolPayload(rawParams) {
    if (!rawParams || typeof rawParams !== "object") return null;
    if (rawParams.structuredContent && typeof rawParams.structuredContent === "object") {
      return rawParams.structuredContent;
    }
    if (typeof rawParams.result === "string") {
      var trimmedRes = rawParams.result.trim();
      if (trimmedRes.charAt(0) === "{" || trimmedRes.charAt(0) === "[") {
        try {
          var parsedRes = JSON.parse(trimmedRes);
          if (parsedRes && typeof parsedRes === "object") return parsedRes;
        } catch (_err) {
          // ignore non-JSON result string
        }
      }
    }
    if (Array.isArray(rawParams.content) && rawParams.content.length > 0) {
      for (var i = 0; i < rawParams.content.length; i += 1) {
        var block = rawParams.content[i];
        if (block && block.type === "text" && typeof block.text === "string") {
          var trimmed = block.text.trim();
          if (trimmed.charAt(0) === "{" || trimmed.charAt(0) === "[") {
            try {
              var parsed = JSON.parse(trimmed);
              if (parsed && typeof parsed === "object") return parsed;
            } catch (_err) {
              // ignore non-JSON text block
            }
          }
        }
      }
    }
    return rawParams;
  }

  function extractErrorText(rawParams) {
    if (!rawParams || typeof rawParams !== "object") return "Tool execution failed.";
    if (Array.isArray(rawParams.content) && rawParams.content.length > 0) {
      for (var i = 0; i < rawParams.content.length; i += 1) {
        var block = rawParams.content[i];
        if (block && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          return block.text.trim();
        }
      }
    }
    return "Tool execution failed.";
  }

  function prefillPlaygroundFromDocument(doc) {
    if (!doc || !doc.logic) return;
    var dbEl = document.getElementById("pg-db");
    var reqEl = document.getElementById("pg-req");
    var nowEl = document.getElementById("pg-now");
    var tzEl = document.getElementById("pg-tz");
    if (dbEl && !state.playgroundDirty && !state.hasToolInputSnapshot) {
      var dbObj = {};
      var dbKeys = doc.logic.variables && Array.isArray(doc.logic.variables.db) ? doc.logic.variables.db : [];
      for (var i = 0; i < dbKeys.length; i += 1) {
        dbObj[dbKeys[i]] = null;
      }
      dbEl.value = JSON.stringify(dbObj, null, 2);
    }
    if (reqEl && !state.playgroundDirty && !state.hasToolInputSnapshot) {
      var reqObj = {};
      var reqKeys = doc.logic.variables && Array.isArray(doc.logic.variables.req) ? doc.logic.variables.req : [];
      for (var j = 0; j < reqKeys.length; j += 1) {
        reqObj[reqKeys[j]] = null;
      }
      reqEl.value = JSON.stringify(reqObj, null, 2);
    }
    if (nowEl && !nowEl.value.trim()) {
      nowEl.value = new Date().toISOString();
    }
    if (tzEl && !state.playgroundDirty && !state.hasToolInputSnapshot) {
      tzEl.value = doc.timezone || state.hostContext.timeZone || "UTC";
    }
  }

  function applyToolInputArgs(args, isPartial) {
    if (!args || typeof args !== "object") return;
    state.statusText = isPartial ? "Streaming tool input..." : "Running tool...";
    if (typeof args.flowId === "string") {
      state.flowId = args.flowId;
    }
    if (args.document && typeof args.document === "object" && args.document.logic && args.document.logic.states) {
      loadDocument(args.document);
    }
    var dbSource = args.db || (args.snapshot && args.snapshot.db);
    var reqSource = args.req || (args.snapshot && args.snapshot.req);
    var dbEl = document.getElementById("pg-db");
    var reqEl = document.getElementById("pg-req");
    var nowEl = document.getElementById("pg-now");
    var tzEl = document.getElementById("pg-tz");
    var csEl = document.getElementById("pg-current-state");
    var evEl = document.getElementById("pg-event");

    if (dbEl && dbSource && typeof dbSource === "object") {
      dbEl.value = JSON.stringify(dbSource, null, 2);
      state.hasToolInputSnapshot = true;
    }
    if (reqEl && reqSource && typeof reqSource === "object") {
      reqEl.value = JSON.stringify(reqSource, null, 2);
      state.hasToolInputSnapshot = true;
    }
    if (nowEl && args.clock && typeof args.clock.nowIso === "string") {
      nowEl.value = args.clock.nowIso;
      state.hasToolInputSnapshot = true;
    }
    if (tzEl && args.clock && typeof args.clock.timezone === "string") {
      tzEl.value = args.clock.timezone;
      state.hasToolInputSnapshot = true;
    }
    if (csEl && typeof args.currentState === "string") {
      csEl.value = args.currentState;
      state.hasToolInputSnapshot = true;
    }
    if (evEl && typeof args.event === "string") {
      evEl.value = args.event;
      state.hasToolInputSnapshot = true;
    }
    renderHeader();
  }

  function loadDocument(doc) {
    var isNewDoc = !state.document || state.document.id !== doc.id;
    state.document = doc;
    state.flowId = doc.id || state.flowId;
    if (isNewDoc) {
      state.evaluation = null;
    }
    if (doc.contract && typeof doc.contract.logicHash === "string") {
      state.logicHash = doc.contract.logicHash;
    }
    if (isNewDoc && doc.ui && doc.ui.viewport && typeof doc.ui.viewport.zoom === "number") {
      state.panX = Number(doc.ui.viewport.x) || 24;
      state.panY = Number(doc.ui.viewport.y) || 24;
      state.zoom = Math.min(2.2, Math.max(0.35, doc.ui.viewport.zoom));
    }
    var states = doc.logic && doc.logic.states ? doc.logic.states : {};
    if (!state.selectedStateId || !Object.prototype.hasOwnProperty.call(states, state.selectedStateId)) {
      state.selectedStateId = doc.logic && doc.logic.initialState ? doc.logic.initialState : Object.keys(states)[0] || null;
    }
    prefillPlaygroundFromDocument(doc);
  }

  function applyToolResult(rawParams) {
    state.banner = null;
    if (rawParams && rawParams.isError === true) {
      state.banner = { kind: "error", text: extractErrorText(rawParams) };
      state.statusText = "Tool error";
      renderAll();
      return;
    }
    var payload = extractToolPayload(rawParams);
    if (!payload || typeof payload !== "object") {
      state.statusText = "Ready";
      renderAll();
      return;
    }
    if (payload.document && typeof payload.document === "object") {
      loadDocument(payload.document);
    }
    if (Array.isArray(payload.diagnostics)) {
      state.diagnostics = payload.diagnostics;
    }
    if (typeof payload.mermaid === "string") {
      state.mermaid = payload.mermaid;
    }
    if (typeof payload.previewUrl === "string") {
      state.previewUrl = isSafeStudioUrl(payload.previewUrl) ? payload.previewUrl.trim() : null;
    } else if (typeof payload.shareUrl === "string") {
      state.previewUrl = isSafeStudioUrl(payload.shareUrl) ? payload.shareUrl.trim() : null;
    }
    if (typeof payload.logicHash === "string") {
      state.logicHash = payload.logicHash;
    }
    var evalCandidate = null;
    if (payload.trace && payload.finalState !== undefined) {
      evalCandidate = payload;
    } else if (payload.result && typeof payload.result === "object" && payload.result.trace) {
      evalCandidate = payload.result;
    } else if (payload.evaluation && typeof payload.evaluation === "object" && payload.evaluation.trace) {
      evalCandidate = payload.evaluation;
    }
    if (evalCandidate) {
      state.evaluation = evalCandidate;
    }
    state.statusText = "Synced";
    renderAll();
  }

  function extractEdges(doc) {
    var edges = [];
    if (!doc || !doc.logic || !doc.logic.states) return edges;
    var stateIds = Object.keys(doc.logic.states);
    for (var i = 0; i < stateIds.length; i += 1) {
      var fromId = stateIds[i];
      var node = doc.logic.states[fromId];
      if (!node) continue;
      if (node.kind === "branch") {
        var rules = Array.isArray(node.rules) ? node.rules : [];
        for (var r = 0; r < rules.length; r += 1) {
          edges.push({
            from: fromId,
            to: rules[r].target,
            label: rules[r].label || rules[r].id,
            ruleId: rules[r].id
          });
        }
        if (node.defaultTarget) {
          edges.push({ from: fromId, to: node.defaultTarget, label: "default", ruleId: "__default__" });
        }
      } else if (node.kind === "decisionTable") {
        var rows = Array.isArray(node.rows) ? node.rows : [];
        var seenTargets = new Set();
        for (var d = 0; d < rows.length; d += 1) {
          if (rows[d].target && !seenTargets.has(rows[d].target)) {
            seenTargets.add(rows[d].target);
            edges.push({
              from: fromId,
              to: rows[d].target,
              label: rows[d].label || rows[d].id,
              ruleId: rows[d].id
            });
          }
        }
        if (node.defaultTarget) {
          edges.push({ from: fromId, to: node.defaultTarget, label: "default", ruleId: "__default__" });
        }
      } else if (node.kind === "compute") {
        if (node.next) {
          edges.push({ from: fromId, to: node.next, label: "next" });
        }
      } else if (node.kind === "step") {
        var transitions = Array.isArray(node.transitions) ? node.transitions : [];
        for (var t = 0; t < transitions.length; t += 1) {
          edges.push({
            from: fromId,
            to: transitions[t].target,
            label: transitions[t].event || transitions[t].id,
            ruleId: transitions[t].id
          });
        }
      } else if (node.kind === "subflow") {
        var routes = node.outputRoutes || {};
        var ports = Object.keys(routes);
        for (var p = 0; p < ports.length; p += 1) {
          edges.push({
            from: fromId,
            to: routes[ports[p]],
            label: ports[p]
          });
        }
        if (node.defaultTarget) {
          edges.push({ from: fromId, to: node.defaultTarget, label: "default" });
        }
      }
    }
    return edges;
  }

  function computeNodePositions(doc, edges) {
    var positions = {};
    var states = doc && doc.logic && doc.logic.states ? doc.logic.states : {};
    var stateIds = Object.keys(states);
    if (stateIds.length === 0) return positions;

    var uiPos = doc.ui && doc.ui.positions ? doc.ui.positions : {};
    var adjacency = {};
    for (var i = 0; i < stateIds.length; i += 1) {
      adjacency[stateIds[i]] = [];
    }
    for (var e = 0; e < edges.length; e += 1) {
      if (adjacency[edges[e].from] && states[edges[e].to]) {
        adjacency[edges[e].from].push(edges[e].to);
      }
    }

    var levels = {};
    var visited = new Set();
    var roots = [];
    if (doc.logic.initialState && states[doc.logic.initialState]) {
      roots.push(doc.logic.initialState);
    }
    for (var k = 0; k < stateIds.length; k += 1) {
      if (stateIds[k] !== doc.logic.initialState) roots.push(stateIds[k]);
    }

    var baseCol = 0;
    for (var r = 0; r < roots.length; r += 1) {
      var root = roots[r];
      if (visited.has(root)) continue;
      var queue = [{ id: root, depth: baseCol }];
      visited.add(root);
      var maxDepth = baseCol;
      while (queue.length > 0) {
        var item = queue.shift();
        levels[item.id] = item.depth;
        if (item.depth > maxDepth) maxDepth = item.depth;
        var nexts = adjacency[item.id] || [];
        for (var n = 0; n < nexts.length; n += 1) {
          var target = nexts[n];
          if (!visited.has(target)) {
            visited.add(target);
            queue.push({ id: target, depth: item.depth + 1 });
          }
        }
      }
      baseCol = maxDepth + 1;
    }

    var colCounts = {};
    for (var s = 0; s < stateIds.length; s += 1) {
      var id = stateIds[s];
      var existing = uiPos[id];
      if (existing && typeof existing.x === "number" && Number.isFinite(existing.x) && typeof existing.y === "number" && Number.isFinite(existing.y)) {
        positions[id] = { x: existing.x, y: existing.y };
      } else {
        var col = levels[id] || 0;
        var row = colCounts[col] || 0;
        colCounts[col] = row + 1;
        positions[id] = {
          x: col * 290 + 36,
          y: row * 144 + 36
        };
      }
    }
    return positions;
  }

  function getTraceStepForState(stateId) {
    if (!state.evaluation || !state.evaluation.trace || !Array.isArray(state.evaluation.trace.steps)) {
      return null;
    }
    var steps = state.evaluation.trace.steps;
    for (var i = steps.length - 1; i >= 0; i -= 1) {
      if (steps[i].stateId === stateId) return steps[i];
    }
    return null;
  }

  function isEdgeTraversed(edge) {
    if (!state.evaluation || !state.evaluation.trace || !Array.isArray(state.evaluation.trace.steps)) {
      return false;
    }
    var steps = state.evaluation.trace.steps;
    for (var i = 0; i < steps.length; i += 1) {
      var st = steps[i];
      if (st.stateId === edge.from && st.nextState === edge.to) {
        if (!edge.ruleId || !st.matchedRuleId || st.matchedRuleId === edge.ruleId) {
          return true;
        }
      }
    }
    return false;
  }

  function updateModelContextForSelection(stateId, node) {
    if (!hasParentHost()) return;
    var flowId = (state.document && state.document.id) || state.flowId || "unknown";
    var logicHash = state.logicHash || (state.document && state.document.contract && state.document.contract.logicHash) || "";
    sendRequest("ui/update-model-context", {
      content: [
        {
          type: "text",
          text: "Selected state '" + stateId + "' (" + node.kind + ") in flow '" + flowId + "'"
        }
      ],
      structuredContent: {
        selectedStateId: stateId,
        kind: node.kind,
        flowId: flowId,
        logicHash: logicHash
      }
    }).catch(function () {
      // host may not implement updateModelContext
    });
  }

  function updateModelContextForDryRun(evalResult) {
    if (!hasParentHost() || !evalResult) return;
    var flowId = (state.document && state.document.id) || state.flowId || (evalResult.trace && evalResult.trace.flowId) || "unknown";
    var logicHash = state.logicHash || (evalResult.trace && evalResult.trace.logicHash) || "";
    var visited = evalResult.trace && Array.isArray(evalResult.trace.visitedStates) ? evalResult.trace.visitedStates : [];
    sendRequest("ui/update-model-context", {
      content: [
        {
          type: "text",
          text: "Dry run for '" + flowId + "' finished with status=" + evalResult.status + ", finalState=" + evalResult.finalState + ", exitPort=" + String(evalResult.exitPort)
        }
      ],
      structuredContent: {
        flowId: flowId,
        logicHash: logicHash,
        status: evalResult.status,
        finalState: evalResult.finalState,
        exitPort: evalResult.exitPort,
        visitedStates: visited,
        outcome: evalResult.outcome
      }
    }).catch(function () {
      // host may not implement updateModelContext
    });
  }

  function selectState(stateId, switchTab) {
    if (!state.document || !state.document.logic || !state.document.logic.states) return;
    var states = state.document.logic.states;
    var node = Object.prototype.hasOwnProperty.call(states, stateId) ? states[stateId] : null;
    if (!node) return;
    state.selectedStateId = stateId;
    if (switchTab) {
      state.activeTab = switchTab;
    } else if (state.activeTab !== "inspector" && state.activeTab !== "matrix") {
      state.activeTab = "inspector";
    }
    renderAll();
    updateModelContextForSelection(stateId, node);
  }

  function renderHeader() {
    var titleEl = document.getElementById("lf-flow-title");
    var hashEl = document.getElementById("lf-hash-pill");
    var diagEl = document.getElementById("lf-diag-pill");
    var modeEl = document.getElementById("lf-mode-pill");
    var studioBtn = document.getElementById("btn-studio");
    var fsBtn = document.getElementById("btn-fullscreen");

    if (titleEl) {
      titleEl.textContent = state.document ? state.document.name || state.document.id : "Logic Flow Canvas";
    }
    if (hashEl) {
      var hash = state.logicHash || (state.document && state.document.contract && state.document.contract.logicHash) || "";
      if (hash) {
        hashEl.textContent = hash.slice(0, 12);
        hashEl.title = hash;
        hashEl.style.display = "inline-flex";
      } else {
        hashEl.style.display = "none";
      }
    }
    if (diagEl) {
      var errs = 0;
      var warns = 0;
      for (var i = 0; i < state.diagnostics.length; i += 1) {
        if (state.diagnostics[i].severity === "error") errs += 1;
        else if (state.diagnostics[i].severity === "warn") warns += 1;
      }
      diagEl.className = "lf-pill " + (errs > 0 ? "is-error" : warns > 0 ? "is-warn" : "is-ok");
      diagEl.textContent = errs === 1 ? "1 error" : errs + " errors";
      if (warns > 0) {
        diagEl.textContent += " · " + warns + " warn";
      }
    }
    if (modeEl) {
      var themeAttr = document.documentElement.getAttribute("data-theme") || "auto";
      modeEl.textContent = state.displayMode + " · " + themeAttr + " · " + state.statusText;
    }
    if (studioBtn) {
      var safePreviewUrl = isSafeStudioUrl(state.previewUrl) ? state.previewUrl.trim() : "";
      studioBtn.disabled = !safePreviewUrl;
      studioBtn.title = safePreviewUrl ? safePreviewUrl : "Preview URL available after flow validation";
    }
    if (fsBtn) {
      var avail = state.hostContext && Array.isArray(state.hostContext.availableDisplayModes)
        ? state.hostContext.availableDisplayModes
        : null;
      var canFs = !avail || avail.indexOf("fullscreen") !== -1;
      fsBtn.disabled = !canFs;
      fsBtn.textContent = state.displayMode === "fullscreen" ? "Exit Fullscreen" : "Fullscreen";
    }
  }

  function renderBanner() {
    var bannerEl = document.getElementById("lf-banner");
    var bannerText = document.getElementById("lf-banner-text");
    if (!bannerEl || !bannerText) return;
    if (!state.banner) {
      bannerEl.className = "lf-banner";
      bannerText.textContent = "";
      return;
    }
    bannerEl.className = "lf-banner is-visible" + (state.banner.kind === "error" ? " is-error" : "");
    bannerText.textContent = state.banner.text;
  }

  function applyStageTransform() {
    var stage = document.getElementById("lf-stage");
    if (!stage) return;
    stage.style.transform = "translate(" + state.panX + "px, " + state.panY + "px) scale(" + state.zoom + ")";
    var zoomLabel = document.getElementById("lf-zoom-label");
    if (zoomLabel) {
      zoomLabel.textContent = Math.round(state.zoom * 100) + "%";
    }
  }

  function summarizeStateNode(node) {
    if (!node) return "";
    if (node.kind === "branch") {
      var count = Array.isArray(node.rules) ? node.rules.length : 0;
      return count + (count === 1 ? " rule" : " rules") + " -> " + node.defaultTarget;
    }
    if (node.kind === "decisionTable") {
      var rows = Array.isArray(node.rows) ? node.rows.length : 0;
      return node.hitPolicy + " · " + rows + (rows === 1 ? " row" : " rows");
    }
    if (node.kind === "compute") {
      var assigns = Array.isArray(node.assignments) ? node.assignments.length : 0;
      return assigns + " assignments -> " + node.next;
    }
    if (node.kind === "step") {
      var trs = Array.isArray(node.transitions) ? node.transitions.length : 0;
      return (node.screen ? "screen: " + node.screen + " · " : "") + trs + " transitions";
    }
    if (node.kind === "subflow") {
      return "flow: " + (node.flowRef && node.flowRef.flowId ? node.flowRef.flowId : "");
    }
    if (node.kind === "terminal") {
      return "exitPort: " + (node.exitPort || "");
    }
    return "";
  }

  function renderCanvas() {
    var edgesSvg = document.getElementById("lf-edges");
    var nodesEl = document.getElementById("lf-nodes");
    var emptyEl = document.getElementById("lf-empty-canvas");
    var tracePill = document.getElementById("lf-canvas-trace-pill");
    if (!edgesSvg || !nodesEl || !emptyEl) return;

    clearEl(edgesSvg);
    clearEl(nodesEl);

    if (tracePill) {
      if (state.evaluation) {
        tracePill.style.display = "inline-flex";
        tracePill.className = "lf-pill " + (state.evaluation.status === "error" ? "is-error" : "is-ok");
        tracePill.textContent = state.evaluation.status + " -> " + state.evaluation.finalState;
      } else {
        tracePill.style.display = "none";
      }
    }

    if (!state.document || !state.document.logic || !state.document.logic.states) {
      emptyEl.style.display = "flex";
      return;
    }

    var states = state.document.logic.states;
    var stateIds = Object.keys(states);
    if (stateIds.length === 0) {
      emptyEl.style.display = "flex";
      return;
    }
    emptyEl.style.display = "none";

    var edges = extractEdges(state.document);
    var positions = computeNodePositions(state.document, edges);

    var maxX = 480;
    var maxY = 360;
    for (var i = 0; i < stateIds.length; i += 1) {
      var pos = positions[stateIds[i]];
      if (pos.x + NODE_W + 80 > maxX) maxX = pos.x + NODE_W + 80;
      if (pos.y + NODE_H + 80 > maxY) maxY = pos.y + NODE_H + 80;
    }
    edgesSvg.setAttribute("width", String(maxX));
    edgesSvg.setAttribute("height", String(maxY));
    edgesSvg.setAttribute("viewBox", "0 0 " + maxX + " " + maxY);
    nodesEl.style.width = maxX + "px";
    nodesEl.style.height = maxY + "px";

    var defs = svgEl("defs");
    var marker = svgEl("marker", {
      id: "lf-arrow",
      viewBox: "0 0 10 10",
      refX: "8",
      refY: "5",
      markerWidth: "6",
      markerHeight: "6",
      orient: "auto-start-reverse"
    });
    marker.appendChild(svgEl("path", { d: "M 0 1 L 10 5 L 0 9 z", fill: "var(--lf-border-strong)" }));
    defs.appendChild(marker);

    var markerActive = svgEl("marker", {
      id: "lf-arrow-active",
      viewBox: "0 0 10 10",
      refX: "8",
      refY: "5",
      markerWidth: "6",
      markerHeight: "6",
      orient: "auto-start-reverse"
    });
    markerActive.appendChild(svgEl("path", { d: "M 0 1 L 10 5 L 0 9 z", fill: "var(--lf-matched)" }));
    defs.appendChild(markerActive);
    edgesSvg.appendChild(defs);

    for (var e = 0; e < edges.length; e += 1) {
      var edge = edges[e];
      var fromPos = positions[edge.from];
      var toPos = positions[edge.to];
      if (!fromPos || !toPos) continue;
      var active = isEdgeTraversed(edge);

      var sx = fromPos.x + NODE_W;
      var sy = fromPos.y + NODE_H / 2;
      var tx = toPos.x;
      var ty = toPos.y + NODE_H / 2;
      var dStr;
      var lx;
      var ly;

      if (edge.from === edge.to) {
        var cx = fromPos.x + NODE_W / 2;
        var cy = fromPos.y;
        dStr = "M " + (cx - 24) + " " + cy + " C " + (cx - 34) + " " + (cy - 54) + ", " + (cx + 34) + " " + (cy - 54) + ", " + (cx + 24) + " " + cy;
        lx = cx;
        ly = cy - 42;
      } else if (tx >= sx + 20) {
        var dx = Math.max(40, (tx - sx) * 0.5);
        dStr = "M " + sx + " " + sy + " C " + (sx + dx) + " " + sy + ", " + (tx - dx) + " " + ty + ", " + tx + " " + ty;
        lx = (sx + tx) / 2;
        ly = (sy + ty) / 2;
      } else {
        var arcOffset = sy <= ty ? -56 : 56;
        dStr = "M " + sx + " " + sy + " C " + (sx + 64) + " " + (sy + arcOffset) + ", " + (tx - 64) + " " + (ty + arcOffset) + ", " + tx + " " + ty;
        lx = (sx + tx) / 2;
        ly = (sy + ty) / 2 + arcOffset * 0.55;
      }

      edgesSvg.appendChild(
        svgEl("path", {
          d: dStr,
          class: "lf-edge-path" + (active ? " is-active" : ""),
          "marker-end": active ? "url(#lf-arrow-active)" : "url(#lf-arrow)"
        })
      );

      if (edge.label) {
        var shortLabel = edge.label.length > 18 ? edge.label.slice(0, 17) + "…" : edge.label;
        var pillW = Math.max(36, shortLabel.length * 6.5 + 12);
        edgesSvg.appendChild(
          svgEl("rect", {
            x: lx - pillW / 2,
            y: ly - 9,
            width: pillW,
            height: 18,
            rx: 4,
            class: "lf-edge-label-bg"
          })
        );
        var txt = svgEl("text", {
          x: lx,
          y: ly,
          class: "lf-edge-label" + (active ? " is-active" : "")
        });
        txt.textContent = shortLabel;
        edgesSvg.appendChild(txt);
      }
    }

    var visitedSet = new Set(
      state.evaluation && state.evaluation.trace && Array.isArray(state.evaluation.trace.visitedStates)
        ? state.evaluation.trace.visitedStates
        : []
    );
    var finalId = state.evaluation ? state.evaluation.finalState : null;

    for (var s = 0; s < stateIds.length; s += 1) {
      var id = stateIds[s];
      var node = states[id];
      var nPos = positions[id];
      var cls = "lf-node";
      if (visitedSet.has(id)) cls += " is-visited";
      if (finalId === id) cls += " is-final";
      if (state.selectedStateId === id) cls += " is-selected";

      var card = el("button", cls);
      card.type = "button";
      card.style.left = nPos.x + "px";
      card.style.top = nPos.y + "px";
      card.setAttribute("data-state-id", id);

      var head = el("div", "lf-node-head");
      var badge = el("span", "lf-kind-badge lf-kind-" + node.kind, node.kind);
      head.appendChild(badge);

      if (finalId === id) {
        head.appendChild(
          el("span", "lf-pill is-ok", state.evaluation.status === "waiting_for_event" ? "WAITING" : "FINAL")
        );
      } else if (id === state.document.logic.initialState) {
        head.appendChild(el("span", "lf-pill", "START"));
      }

      card.appendChild(head);
      card.appendChild(el("div", "lf-node-title", node.label || id));
      card.appendChild(el("div", "lf-node-id", id));
      card.appendChild(el("div", "lf-node-meta", summarizeStateNode(node)));

      (function (targetStateId) {
        card.addEventListener("click", function () {
          selectState(targetStateId);
        });
      })(id);

      nodesEl.appendChild(card);
    }

    applyStageTransform();
  }

  function createTargetJumpButton(targetId) {
    var btn = el("button", "lf-link-btn", targetId);
    btn.type = "button";
    btn.addEventListener("click", function () {
      selectState(targetId);
    });
    return btn;
  }

  function renderLeafTraceList(leafTraces) {
    var wrap = el("div", "lf-card");
    wrap.appendChild(el("div", "lf-card-title", "Evaluated Predicates"));
    var tblWrap = el("div", "lf-table-wrap");
    var tbl = el("table", "lf-table");
    var thead = el("thead");
    var hr = el("tr");
    hr.appendChild(el("th", "", "Fact"));
    hr.appendChild(el("th", "", "Op"));
    hr.appendChild(el("th", "", "Actual"));
    hr.appendChild(el("th", "", "Result"));
    thead.appendChild(hr);
    tbl.appendChild(thead);

    var tbody = el("tbody");
    for (var i = 0; i < leafTraces.length; i += 1) {
      var lt = leafTraces[i];
      var tr = el("tr");
      tr.appendChild(el("td", "lf-mono", lt.fact));
      tr.appendChild(el("td", "lf-mono", lt.op + (lt.expected !== undefined ? " " + formatScalar(lt.expected) : "")));
      var actTd = el("td", "lf-mono", formatScalar(lt.actual) + (lt.detail ? " (" + lt.detail + ")" : ""));
      tr.appendChild(actTd);
      var resTd = el("td");
      resTd.appendChild(el("span", "lf-pill " + (lt.passed ? "is-ok" : "is-error"), lt.passed ? "PASS" : "FAIL"));
      tr.appendChild(resTd);
      tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
    tblWrap.appendChild(tbl);
    wrap.appendChild(tblWrap);
    return wrap;
  }

  function renderDecisionTableElement(stateId, node, step) {
    var wrap = el("div", "lf-table-wrap");
    var tbl = el("table", "lf-table");
    var inputs = Array.isArray(node.inputs) ? node.inputs : [];
    var rows = Array.isArray(node.rows) ? node.rows : [];
    var rowTraces = step && Array.isArray(step.rowTraces) ? step.rowTraces : [];

    var thead = el("thead");
    var hr = el("tr");
    hr.appendChild(el("th", "", "Row"));
    for (var i = 0; i < inputs.length; i += 1) {
      hr.appendChild(el("th", "lf-mono", inputs[i]));
    }
    hr.appendChild(el("th", "", "Target"));
    hr.appendChild(el("th", "", "Output"));
    if (rowTraces.length > 0) {
      hr.appendChild(el("th", "", "Trace"));
    }
    thead.appendChild(hr);
    tbl.appendChild(thead);

    var tbody = el("tbody");
    for (var r = 0; r < rows.length; r += 1) {
      var row = rows[r];
      var rt = null;
      for (var k = 0; k < rowTraces.length; k += 1) {
        if (rowTraces[k].rowId === row.id) {
          rt = rowTraces[k];
          break;
        }
      }
      var rowClass = "";
      if (rt) {
        rowClass = rt.selected ? "is-selected-row" : rt.matched ? "is-selected-row" : "is-miss-row";
      }
      var tr = el("tr", rowClass);

      var idTd = el("td");
      idTd.appendChild(el("div", "lf-mono", row.label ? row.label + " (" + row.id + ")" : row.id));
      if (row.enabled === false) {
        idTd.appendChild(el("span", "lf-pill", "disabled"));
      }
      if (row.priority !== undefined) {
        idTd.appendChild(el("span", "lf-pill", "P" + row.priority));
      }
      tr.appendChild(idTd);

      for (var c = 0; c < inputs.length; c += 1) {
        var factId = inputs[c];
        var cellTd = el("td");
        var pred = row.cells ? row.cells[factId] : null;
        cellTd.appendChild(el("span", "lf-cell-badge", formatPredicate(pred)));
        if (rt && Array.isArray(rt.cellTraces)) {
          var ct = null;
          for (var m = 0; m < rt.cellTraces.length; m += 1) {
            if (rt.cellTraces[m].fact === factId) {
              ct = rt.cellTraces[m];
              break;
            }
          }
          if (!ct && rt.cellTraces[c]) ct = rt.cellTraces[c];
          if (ct) {
            var traceNote = el(
              "div",
              "lf-cell-trace " + (ct.passed ? "is-pass" : "is-fail"),
              (ct.passed ? "PASS" : "FAIL") + " · " + formatScalar(ct.actual) + (ct.detail ? " (" + ct.detail + ")" : "")
            );
            cellTd.appendChild(traceNote);
          }
        }
        tr.appendChild(cellTd);
      }

      var tgtTd = el("td");
      if (row.target) {
        tgtTd.appendChild(createTargetJumpButton(row.target));
      } else {
        tgtTd.appendChild(el("span", "lf-muted", node.defaultTarget || "—"));
      }
      tr.appendChild(tgtTd);

      var outTd = el("td", "lf-mono", row.output ? JSON.stringify(row.output) : "—");
      tr.appendChild(outTd);

      if (rowTraces.length > 0) {
        var stTd = el("td");
        if (rt) {
          var badgeTxt = rt.selected ? "SELECTED" : rt.matched ? "MATCHED" : rt.enabled ? "MISS" : "DISABLED";
          var badgeCls = "lf-pill " + (rt.selected || rt.matched ? "is-ok" : "is-error");
          stTd.appendChild(el("span", badgeCls, badgeTxt));
        } else {
          stTd.appendChild(el("span", "lf-muted", "—"));
        }
        tr.appendChild(stTd);
      }

      tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
    wrap.appendChild(tbl);
    return wrap;
  }

  function renderInspectorTab(container) {
    if (!state.document || !state.selectedStateId || !state.document.logic || !state.document.logic.states || !Object.prototype.hasOwnProperty.call(state.document.logic.states, state.selectedStateId)) {
      container.appendChild(el("div", "lf-muted", "Select any state node on the canvas to inspect its rules, matrix cells, or execution trace."));
      return;
    }

    var stateId = state.selectedStateId;
    var node = state.document.logic.states[stateId];
    var step = getTraceStepForState(stateId);

    var headerCard = el("div", "lf-card" + (step ? " is-matched" : ""));
    var headRow = el("div", "lf-card-head");
    var left = el("div");
    left.appendChild(el("div", "lf-card-title", node.label || stateId));
    left.appendChild(el("div", "lf-mono lf-muted", stateId));
    headRow.appendChild(left);

    var badges = el("div", "lf-toolbar-group");
    badges.appendChild(el("span", "lf-kind-badge lf-kind-" + node.kind, node.kind));
    if (step) {
      badges.appendChild(el("span", "lf-pill is-ok", step.nextState ? "NEXT: " + step.nextState : "VISITED"));
      if (step.usedStub) badges.appendChild(el("span", "lf-pill is-warn", "STUBBED"));
    }
    headRow.appendChild(badges);
    headerCard.appendChild(headRow);
    if (node.description) {
      headerCard.appendChild(el("div", "lf-muted", node.description));
    }
    container.appendChild(headerCard);

    if (node.kind === "branch") {
      var rules = Array.isArray(node.rules) ? node.rules : [];
      for (var i = 0; i < rules.length; i += 1) {
        var rule = rules[i];
        var isMatched = Boolean(step && step.matchedRuleId === rule.id);
        var rc = el("div", "lf-card" + (isMatched ? " is-matched" : ""));
        var rh = el("div", "lf-card-head");
        rh.appendChild(el("span", "lf-card-title", rule.label || rule.id));
        var rBadges = el("div", "lf-toolbar-group");
        if (rule.enabled === false) rBadges.appendChild(el("span", "lf-pill", "disabled"));
        if (isMatched) rBadges.appendChild(el("span", "lf-pill is-ok", "MATCHED"));
        rBadges.appendChild(createTargetJumpButton(rule.target));
        rh.appendChild(rBadges);
        rc.appendChild(rh);
        rc.appendChild(el("pre", "lf-code", formatCondition(rule.when)));
        if (rule.output) {
          rc.appendChild(el("pre", "lf-code", "output: " + JSON.stringify(rule.output, null, 2)));
        }
        container.appendChild(rc);
      }

      var defaultMatched = Boolean(step && !step.matchedRuleId && step.nextState === node.defaultTarget);
      var defCard = el("div", "lf-card" + (defaultMatched ? " is-matched" : ""));
      var defHead = el("div", "lf-card-head");
      defHead.appendChild(el("span", "lf-card-title", "Default Fallback"));
      var defBadges = el("div", "lf-toolbar-group");
      if (defaultMatched) defBadges.appendChild(el("span", "lf-pill is-ok", "MATCHED"));
      defBadges.appendChild(createTargetJumpButton(node.defaultTarget));
      defHead.appendChild(defBadges);
      defCard.appendChild(defHead);
      if (node.defaultOutput) {
        defCard.appendChild(el("pre", "lf-code", JSON.stringify(node.defaultOutput, null, 2)));
      }
      container.appendChild(defCard);

      if (step && Array.isArray(step.leafTraces) && step.leafTraces.length > 0) {
        container.appendChild(renderLeafTraceList(step.leafTraces));
      }
    } else if (node.kind === "decisionTable") {
      var metaCard = el("div", "lf-card");
      var mh = el("div", "lf-card-head");
      mh.appendChild(el("span", "lf-card-title", "Decision Matrix"));
      var mBadges = el("div", "lf-toolbar-group");
      mBadges.appendChild(el("span", "lf-pill", "hitPolicy: " + node.hitPolicy));
      if (node.defaultTarget) {
        mBadges.appendChild(el("span", "lf-muted", "default:"));
        mBadges.appendChild(createTargetJumpButton(node.defaultTarget));
      }
      mh.appendChild(mBadges);
      metaCard.appendChild(mh);
      container.appendChild(metaCard);
      container.appendChild(renderDecisionTableElement(stateId, node, step));
    } else if (node.kind === "compute") {
      var cCard = el("div", "lf-card");
      var ch = el("div", "lf-card-head");
      ch.appendChild(el("span", "lf-card-title", "Derived Assignments"));
      ch.appendChild(createTargetJumpButton(node.next));
      cCard.appendChild(ch);
      var assigns = Array.isArray(node.assignments) ? node.assignments : [];
      var derived = state.evaluation && state.evaluation.derivedValues ? state.evaluation.derivedValues : null;
      for (var a = 0; a < assigns.length; a += 1) {
        var asg = assigns[a];
        var line = asg.key + " = " + formatDerivedExpr(asg.expr);
        var derivedKey = null;
        if (derived) {
          if (Object.prototype.hasOwnProperty.call(derived, asg.key)) {
            derivedKey = asg.key;
          } else if (
            typeof asg.key === "string" &&
            asg.key.indexOf("derived.") !== 0 &&
            Object.prototype.hasOwnProperty.call(derived, "derived." + asg.key)
          ) {
            derivedKey = "derived." + asg.key;
          }
        }
        if (derived && derivedKey !== null) {
          line += "  // => " + formatScalar(derived[derivedKey]);
        }
        cCard.appendChild(el("pre", "lf-code", line));
      }
      container.appendChild(cCard);
    } else if (node.kind === "step") {
      var sCard = el("div", "lf-card");
      sCard.appendChild(el("div", "lf-card-title", "Interactive Step" + (node.screen ? " · " + node.screen : "")));
      var transitions = Array.isArray(node.transitions) ? node.transitions : [];
      for (var t = 0; t < transitions.length; t += 1) {
        var tr = transitions[t];
        var tMatched = Boolean(step && step.matchedRuleId === tr.id);
        var tc = el("div", "lf-card" + (tMatched ? " is-matched" : ""));
        var th = el("div", "lf-card-head");
        th.appendChild(el("span", "lf-pill", "event: " + tr.event));
        th.appendChild(createTargetJumpButton(tr.target));
        tc.appendChild(th);
        if (tr.when) {
          tc.appendChild(el("pre", "lf-code", formatCondition(tr.when)));
        }
        sCard.appendChild(tc);
      }
      container.appendChild(sCard);
    } else if (node.kind === "subflow") {
      var sfCard = el("div", "lf-card");
      sfCard.appendChild(el("div", "lf-card-title", "Subflow Invocation"));
      sfCard.appendChild(el("pre", "lf-code", JSON.stringify({
        flowRef: node.flowRef,
        inputMap: node.inputMap || {},
        outputRoutes: node.outputRoutes || {},
        defaultTarget: node.defaultTarget || null,
        stub: node.stub || null
      }, null, 2)));
      if (step && step.subflowTrace) {
        sfCard.appendChild(el("div", "lf-card-title", "Child Trace"));
        sfCard.appendChild(el("pre", "lf-code", JSON.stringify(step.subflowTrace, null, 2)));
      }
      container.appendChild(sfCard);
    } else if (node.kind === "terminal") {
      var termCard = el("div", "lf-card");
      var termHead = el("div", "lf-card-head");
      termHead.appendChild(el("span", "lf-card-title", "Terminal State"));
      termHead.appendChild(el("span", "lf-pill is-ok", "exitPort: " + node.exitPort));
      termCard.appendChild(termHead);
      if (node.output) {
        termCard.appendChild(el("div", "lf-label", "Output"));
        termCard.appendChild(el("pre", "lf-code", JSON.stringify(node.output, null, 2)));
      }
      if (Array.isArray(node.effects) && node.effects.length > 0) {
        termCard.appendChild(el("div", "lf-label", "Declarative Effects"));
        termCard.appendChild(el("pre", "lf-code", JSON.stringify(node.effects, null, 2)));
      }
      container.appendChild(termCard);
    }
  }

  function renderMatrixTab(container) {
    if (!state.document || !state.document.logic || !state.document.logic.states) {
      container.appendChild(el("div", "lf-muted", "No flow document loaded yet."));
      return;
    }
    var states = state.document.logic.states;
    var stateIds = Object.keys(states);
    var count = 0;
    for (var i = 0; i < stateIds.length; i += 1) {
      var sid = stateIds[i];
      var node = states[sid];
      if (!node || node.kind !== "decisionTable") continue;
      count += 1;
      var step = getTraceStepForState(sid);
      var card = el("div", "lf-card" + (step ? " is-matched" : ""));
      var head = el("div", "lf-card-head");
      var left = el("div");
      left.appendChild(el("div", "lf-card-title", node.label || sid));
      left.appendChild(el("div", "lf-mono lf-muted", sid));
      head.appendChild(left);

      var right = el("div", "lf-toolbar-group");
      right.appendChild(el("span", "lf-pill", node.hitPolicy));
      right.appendChild(createTargetJumpButton(sid));
      head.appendChild(right);
      card.appendChild(head);
      card.appendChild(renderDecisionTableElement(sid, node, step));
      container.appendChild(card);
    }

    if (count === 0) {
      container.appendChild(el("div", "lf-muted", "This flow has no decisionTable nodes."));
    }
  }

  function renderPlaygroundResults(container) {
    clearEl(container);
    if (!state.evaluation) {
      container.appendChild(el("div", "lf-muted", "Run a dry run to inspect outcome, effects, derived values, and execution trace."));
      return;
    }
    var ev = state.evaluation;
    var summary = el("div", "lf-card" + (ev.status === "error" ? "" : " is-matched"));
    var sh = el("div", "lf-card-head");
    sh.appendChild(el("span", "lf-pill " + (ev.status === "error" ? "is-error" : "is-ok"), ev.status));
    var right = el("div", "lf-toolbar-group");
    right.appendChild(el("span", "lf-pill", "final: " + ev.finalState));
    if (ev.exitPort) right.appendChild(el("span", "lf-pill", "exit: " + ev.exitPort));
    sh.appendChild(right);
    summary.appendChild(sh);
    if (ev.error) {
      summary.appendChild(el("div", "lf-pill is-error", ev.error));
    }
    summary.appendChild(el("div", "lf-label", "Outcome"));
    summary.appendChild(el("pre", "lf-code", JSON.stringify(ev.outcome || {}, null, 2)));
    if (Array.isArray(ev.effects) && ev.effects.length > 0) {
      summary.appendChild(el("div", "lf-label", "Effects (" + ev.effects.length + ")"));
      summary.appendChild(el("pre", "lf-code", JSON.stringify(ev.effects, null, 2)));
    }
    if (ev.derivedValues && Object.keys(ev.derivedValues).length > 0) {
      summary.appendChild(el("div", "lf-label", "Derived Values"));
      summary.appendChild(el("pre", "lf-code", JSON.stringify(ev.derivedValues, null, 2)));
    }
    container.appendChild(summary);

    var steps = ev.trace && Array.isArray(ev.trace.steps) ? ev.trace.steps : [];
    var traceCard = el("div", "lf-card");
    traceCard.appendChild(el("div", "lf-card-title", "Trace Steps (" + steps.length + ")"));
    for (var i = 0; i < steps.length; i += 1) {
      var st = steps[i];
      var row = el("div", "lf-card");
      var rh = el("div", "lf-card-head");
      var left = el("div", "lf-toolbar-group");
      left.appendChild(el("span", "lf-pill", "#" + (i + 1)));
      left.appendChild(createTargetJumpButton(st.stateId));
      left.appendChild(el("span", "lf-kind-badge lf-kind-" + st.kind, st.kind));
      rh.appendChild(left);
      if (st.matchedRuleId) {
        rh.appendChild(el("span", "lf-pill is-ok", "rule: " + st.matchedRuleId));
      } else if (Array.isArray(st.matchedRowIds) && st.matchedRowIds.length > 0) {
        rh.appendChild(el("span", "lf-pill is-ok", "rows: " + st.matchedRowIds.join(", ")));
      }
      row.appendChild(rh);
      if (st.nextState) {
        row.appendChild(el("div", "lf-mono lf-muted", "nextState -> " + st.nextState));
      }
      traceCard.appendChild(row);
    }
    container.appendChild(traceCard);
  }

  function renderDiagnosticsTab(container) {
    var diagCard = el("div", "lf-card");
    diagCard.appendChild(el("div", "lf-card-title", "Static Diagnostics (" + state.diagnostics.length + ")"));
    if (state.diagnostics.length === 0) {
      diagCard.appendChild(el("div", "lf-muted", "No diagnostics reported."));
    } else {
      for (var i = 0; i < state.diagnostics.length; i += 1) {
        var d = state.diagnostics[i];
        var item = el("div", "lf-card");
        var ih = el("div", "lf-card-head");
        var sevCls = d.severity === "error" ? "is-error" : d.severity === "warn" ? "is-warn" : "is-ok";
        ih.appendChild(el("span", "lf-pill " + sevCls, d.severity.toUpperCase() + " · " + d.code));
        if (d.stateId) {
          ih.appendChild(createTargetJumpButton(d.stateId));
        }
        item.appendChild(ih);
        item.appendChild(el("div", "", d.message));
        if (d.gapSuggestion) {
          item.appendChild(el("pre", "lf-code", JSON.stringify(d.gapSuggestion, null, 2)));
        }
        diagCard.appendChild(item);
      }
    }
    container.appendChild(diagCard);

    var mermaidCard = el("div", "lf-card");
    var mh = el("div", "lf-card-head");
    mh.appendChild(el("span", "lf-card-title", "Mermaid Diagram"));
    if (state.mermaid) {
      var copyBtn = el("button", "lf-btn", "Copy Mermaid");
      copyBtn.type = "button";
      copyBtn.addEventListener("click", function () {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          navigator.clipboard.writeText(state.mermaid).catch(function () {});
        }
      });
      mh.appendChild(copyBtn);
    }
    mermaidCard.appendChild(mh);
    mermaidCard.appendChild(
      el("pre", "lf-code", state.mermaid || "Mermaid output appears once validate_and_analyze_flow completes.")
    );
    container.appendChild(mermaidCard);
  }

  function renderSideTabs() {
    var tabButtons = document.querySelectorAll(".lf-tab");
    for (var i = 0; i < tabButtons.length; i += 1) {
      var btn = tabButtons[i];
      var tabName = btn.getAttribute("data-tab");
      if (tabName === state.activeTab) {
        btn.classList.add("is-active");
      } else {
        btn.classList.remove("is-active");
      }
    }

    var inspectorPanel = document.getElementById("tab-inspector");
    var matrixPanel = document.getElementById("tab-matrix");
    var playgroundPanel = document.getElementById("tab-playground");
    var diagPanel = document.getElementById("tab-diagnostics");

    if (inspectorPanel) inspectorPanel.style.display = state.activeTab === "inspector" ? "flex" : "none";
    if (matrixPanel) matrixPanel.style.display = state.activeTab === "matrix" ? "flex" : "none";
    if (playgroundPanel) playgroundPanel.style.display = state.activeTab === "playground" ? "flex" : "none";
    if (diagPanel) diagPanel.style.display = state.activeTab === "diagnostics" ? "flex" : "none";

    if (inspectorPanel && state.activeTab === "inspector") {
      clearEl(inspectorPanel);
      renderInspectorTab(inspectorPanel);
    }
    if (matrixPanel && state.activeTab === "matrix") {
      clearEl(matrixPanel);
      renderMatrixTab(matrixPanel);
    }
    if (diagPanel && state.activeTab === "diagnostics") {
      clearEl(diagPanel);
      renderDiagnosticsTab(diagPanel);
    }
    var pgOut = document.getElementById("pg-results");
    if (pgOut) {
      renderPlaygroundResults(pgOut);
    }
  }

  function renderAll() {
    renderHeader();
    renderBanner();
    renderCanvas();
    renderSideTabs();
  }

  function invokeHostTool(name, args) {
    if (hasParentHost() && state.hostCapabilities && state.hostCapabilities.serverTools) {
      return sendRequest("tools/call", { name: name, arguments: args });
    }
    if (window.openai && typeof window.openai.callTool === "function") {
      return Promise.resolve(window.openai.callTool(name, args));
    }
    if (hasParentHost()) {
      return sendRequest("tools/call", { name: name, arguments: args });
    }
    return Promise.reject(new Error("Connect via an MCP Apps host or ChatGPT Apps SDK to run " + name + "."));
  }

  function runDryRun() {
    var dbEl = document.getElementById("pg-db");
    var reqEl = document.getElementById("pg-req");
    var nowEl = document.getElementById("pg-now");
    var tzEl = document.getElementById("pg-tz");
    var csEl = document.getElementById("pg-current-state");
    var evEl = document.getElementById("pg-event");
    var runBtn = document.getElementById("btn-run-dry-run");

    var dbVal = {};
    var reqVal = {};
    try {
      dbVal = dbEl && dbEl.value.trim() ? JSON.parse(dbEl.value) : {};
      reqVal = reqEl && reqEl.value.trim() ? JSON.parse(reqEl.value) : {};
    } catch (parseErr) {
      state.banner = {
        kind: "error",
        text: "Invalid JSON in Playground input: " + (parseErr && parseErr.message ? parseErr.message : String(parseErr))
      };
      renderBanner();
      return;
    }

    var nowIso = nowEl && nowEl.value.trim() ? nowEl.value.trim() : new Date().toISOString();
    var timezone = tzEl && tzEl.value.trim() ? tzEl.value.trim() : (state.document && state.document.timezone) || state.hostContext.timeZone || "UTC";
    var args = {
      db: dbVal,
      req: reqVal,
      clock: { nowIso: nowIso, timezone: timezone },
      allowStubs: true
    };
    if (state.document) args.document = state.document;
    if (state.document && state.document.id) args.flowId = state.document.id;
    else if (state.flowId) args.flowId = state.flowId;
    if (csEl && csEl.value.trim()) args.currentState = csEl.value.trim();
    if (evEl && evEl.value.trim()) args.event = evEl.value.trim();

    state.banner = null;
    state.statusText = "Running dry run...";
    if (runBtn) runBtn.disabled = true;
    renderHeader();
    renderBanner();

    invokeHostTool("dry_run_flow", args)
      .then(function (res) {
        applyToolResult(res);
        if (state.evaluation) {
          updateModelContextForDryRun(state.evaluation);
        }
      })
      .catch(function (err) {
        state.banner = {
          kind: "error",
          text: err && err.message ? err.message : String(err)
        };
        state.statusText = "Dry run failed";
        renderHeader();
        renderBanner();
      })
      .finally(function () {
        if (runBtn) runBtn.disabled = false;
      });
  }

  function scheduleSizeChanged() {
    if (!hasParentHost()) return;
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(function () {
      resizeRaf = 0;
      var root = document.documentElement;
      var rect = root.getBoundingClientRect();
      var w = Math.ceil(rect.width);
      var h = Math.ceil(Math.max(rect.height, document.body ? document.body.scrollHeight : 0));
      if (w !== lastSizeW || h !== lastSizeH) {
        lastSizeW = w;
        lastSizeH = h;
        sendNotification("ui/notifications/size-changed", { width: w, height: h });
      }
    });
  }

  function attachResizeObserver() {
    if (resizeObserver || typeof ResizeObserver === "undefined") return;
    resizeObserver = new ResizeObserver(function () {
      scheduleSizeChanged();
    });
    resizeObserver.observe(document.documentElement);
    scheduleSizeChanged();
  }

  function fitCanvas() {
    if (!state.document || !state.document.logic || !state.document.logic.states) {
      state.zoom = 1;
      state.panX = 24;
      state.panY = 24;
      applyStageTransform();
      return;
    }
    var vp = document.getElementById("lf-viewport");
    if (!vp) return;
    var edges = extractEdges(state.document);
    var positions = computeNodePositions(state.document, edges);
    var keys = Object.keys(positions);
    if (keys.length === 0) return;

    var minX = Infinity;
    var minY = Infinity;
    var maxX = -Infinity;
    var maxY = -Infinity;
    for (var i = 0; i < keys.length; i += 1) {
      var p = positions[keys[i]];
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x + NODE_W > maxX) maxX = p.x + NODE_W;
      if (p.y + NODE_H > maxY) maxY = p.y + NODE_H;
    }
    var rect = vp.getBoundingClientRect();
    var vw = Math.max(240, rect.width - 32);
    var vh = Math.max(200, rect.height - 32);
    var gw = Math.max(100, maxX - minX);
    var gh = Math.max(100, maxY - minY);
    var z = Math.min(1.1, Math.max(0.35, Math.min(vw / gw, vh / gh)));
    state.zoom = Math.round(z * 100) / 100;
    state.panX = Math.round((rect.width - gw * state.zoom) / 2 - minX * state.zoom);
    state.panY = Math.round((rect.height - gh * state.zoom) / 2 - minY * state.zoom);
    applyStageTransform();
  }

  function wireInteractions() {
    var tabs = document.querySelectorAll(".lf-tab");
    for (var i = 0; i < tabs.length; i += 1) {
      (function (btn) {
        btn.addEventListener("click", function () {
          var t = btn.getAttribute("data-tab");
          if (t) {
            state.activeTab = t;
            renderSideTabs();
          }
        });
      })(tabs[i]);
    }

    var zoomIn = document.getElementById("btn-zoom-in");
    var zoomOut = document.getElementById("btn-zoom-out");
    var zoomFit = document.getElementById("btn-zoom-fit");
    if (zoomIn) {
      zoomIn.addEventListener("click", function () {
        state.zoom = Math.min(2.2, Math.round((state.zoom + 0.15) * 100) / 100);
        applyStageTransform();
      });
    }
    if (zoomOut) {
      zoomOut.addEventListener("click", function () {
        state.zoom = Math.max(0.35, Math.round((state.zoom - 0.15) * 100) / 100);
        applyStageTransform();
      });
    }
    if (zoomFit) {
      zoomFit.addEventListener("click", fitCanvas);
    }

    var vp = document.getElementById("lf-viewport");
    if (vp) {
      var dragging = false;
      var startX = 0;
      var startY = 0;
      var origPanX = 0;
      var origPanY = 0;

      vp.addEventListener("pointerdown", function (evt) {
        if (evt.target && typeof evt.target.closest === "function" && evt.target.closest(".lf-node")) {
          return;
        }
        dragging = true;
        startX = evt.clientX;
        startY = evt.clientY;
        origPanX = state.panX;
        origPanY = state.panY;
        vp.classList.add("is-panning");
        if (typeof vp.setPointerCapture === "function") {
          vp.setPointerCapture(evt.pointerId);
        }
      });

      vp.addEventListener("pointermove", function (evt) {
        if (!dragging) return;
        state.panX = origPanX + (evt.clientX - startX);
        state.panY = origPanY + (evt.clientY - startY);
        applyStageTransform();
      });

      var endDrag = function () {
        dragging = false;
        vp.classList.remove("is-panning");
      };
      vp.addEventListener("pointerup", endDrag);
      vp.addEventListener("pointercancel", endDrag);

      vp.addEventListener("wheel", function (evt) {
        evt.preventDefault();
        var delta = evt.deltaY < 0 ? 0.1 : -0.1;
        state.zoom = Math.min(2.2, Math.max(0.35, Math.round((state.zoom + delta) * 100) / 100));
        applyStageTransform();
      }, { passive: false });
    }

    var runBtn = document.getElementById("btn-run-dry-run");
    if (runBtn) {
      runBtn.addEventListener("click", runDryRun);
    }

    var resetBtn = document.getElementById("btn-reset-playground");
    if (resetBtn) {
      resetBtn.addEventListener("click", function () {
        state.playgroundDirty = false;
        state.hasToolInputSnapshot = false;
        var csEl = document.getElementById("pg-current-state");
        var evEl = document.getElementById("pg-event");
        var nowEl = document.getElementById("pg-now");
        if (csEl) csEl.value = "";
        if (evEl) evEl.value = "";
        if (nowEl) nowEl.value = new Date().toISOString();
        if (state.document) prefillPlaygroundFromDocument(state.document);
      });
    }

    var studioBtn = document.getElementById("btn-studio");
    if (studioBtn) {
      studioBtn.addEventListener("click", function () {
        if (!isSafeStudioUrl(state.previewUrl)) return;
        var safeUrl = state.previewUrl.trim();
        if (hasParentHost()) {
          sendRequest("ui/open-link", { url: safeUrl }).catch(function () {});
        } else if (window.openai && typeof window.openai.openExternal === "function") {
          window.openai.openExternal({ href: safeUrl });
        } else {
          window.open(safeUrl, "_blank", "noopener,noreferrer");
        }
      });
    }

    var fsBtn = document.getElementById("btn-fullscreen");
    if (fsBtn) {
      fsBtn.addEventListener("click", function () {
        var nextMode = state.displayMode === "fullscreen" ? "inline" : "fullscreen";
        if (hasParentHost()) {
          sendRequest("ui/request-display-mode", { mode: nextMode })
            .then(function (res) {
              if (res && res.mode) state.displayMode = res.mode;
              else state.displayMode = nextMode;
              renderHeader();
            })
            .catch(function () {});
        } else if (window.openai && typeof window.openai.requestDisplayMode === "function") {
          Promise.resolve(window.openai.requestDisplayMode({ mode: nextMode })).then(function (res) {
            state.displayMode = res && res.mode ? res.mode : nextMode;
            renderHeader();
          });
        } else {
          state.displayMode = nextMode;
          renderHeader();
        }
      });
    }

    var dismissBtn = document.getElementById("lf-banner-dismiss");
    if (dismissBtn) {
      dismissBtn.addEventListener("click", function () {
        state.banner = null;
        renderBanner();
      });
    }

    var pgIds = ["pg-db", "pg-req", "pg-now", "pg-tz", "pg-current-state", "pg-event"];
    for (var p = 0; p < pgIds.length; p += 1) {
      var input = document.getElementById(pgIds[p]);
      if (input) {
        input.addEventListener("input", function () {
          state.playgroundDirty = true;
        });
      }
    }
  }

  function handleWindowMessage(event) {
    if (!hasParentHost() || event.source !== window.parent) return;
    var msg = event.data;
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      var waiter = pendingRpc.get(msg.id);
      if (!waiter) return;
      pendingRpc.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) {
        waiter.reject(new Error(msg.error.message || "JSON-RPC error"));
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && msg.id !== null && typeof msg.method === "string") {
      if (msg.method === "ui/resource-teardown") {
        if (resizeObserver) {
          resizeObserver.disconnect();
          resizeObserver = null;
        }
        sendResponse(msg.id, {});
        return;
      }
      if (msg.method === "ping") {
        sendResponse(msg.id, {});
        return;
      }
      sendRpcError(msg.id, -32601, "Method not found: " + msg.method);
      return;
    }

    if (typeof msg.method === "string") {
      if (msg.method === "ui/notifications/host-context-changed") {
        applyHostContext(msg.params);
        return;
      }
      if (msg.method === "ui/notifications/tool-input") {
        applyToolInputArgs(msg.params && msg.params.arguments, false);
        return;
      }
      if (msg.method === "ui/notifications/tool-input-partial") {
        applyToolInputArgs(msg.params && msg.params.arguments, true);
        return;
      }
      if (msg.method === "ui/notifications/tool-result") {
        applyToolResult(msg.params);
        return;
      }
      if (msg.method === "ui/notifications/tool-cancelled") {
        var reason = msg.params && msg.params.reason ? String(msg.params.reason) : "Tool execution cancelled.";
        state.banner = { kind: "warn", text: "Cancelled: " + reason };
        state.statusText = "Cancelled";
        renderHeader();
        renderBanner();
      }
    }
  }

  function syncOpenAiGlobals(globals) {
    var source = globals && typeof globals === "object" ? globals : window.openai;
    if (!source || typeof source !== "object") return;
    if (source.theme === "light" || source.theme === "dark") {
      applyTheme(source.theme);
    }
    if (source.toolInput) {
      applyToolInputArgs(source.toolInput, false);
    }
    if (source.toolOutput) {
      applyToolResult({ structuredContent: source.toolOutput });
    }
  }

  function loadBootData() {
    var bootEl = document.getElementById("__lf_boot");
    if (!bootEl || !bootEl.textContent) return;
    try {
      var boot = JSON.parse(bootEl.textContent);
      if (boot && typeof boot.studioBaseUrl === "string" && isSafeStudioUrl(boot.studioBaseUrl)) {
        state.studioBaseUrl = boot.studioBaseUrl.trim();
      }
      if (boot && boot.initialDocument && typeof boot.initialDocument === "object") {
        loadDocument(boot.initialDocument);
      }
    } catch (_err) {
      // ignore malformed boot payload
    }
  }

  function bootstrap() {
    var presetTheme = document.documentElement.getAttribute("data-theme");
    if (presetTheme === "dark" || presetTheme === "light") {
      applyTheme(presetTheme);
    } else if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) {
      applyTheme("dark");
    } else {
      applyTheme("light");
    }

    loadBootData();
    wireInteractions();
    window.addEventListener("message", handleWindowMessage);

    if (window.openai) {
      syncOpenAiGlobals(window.openai);
    }
    window.addEventListener("openai:set_globals", function (evt) {
      var globals = evt && evt.detail && evt.detail.globals ? evt.detail.globals : window.openai;
      syncOpenAiGlobals(globals);
    });

    renderAll();

    if (hasParentHost()) {
      state.statusText = "Connecting...";
      renderHeader();
      sendRequest("ui/initialize", {
        appInfo: { name: "LogicFlowCanvas", version: "0.1.0" },
        appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
        protocolVersion: "2026-01-26"
      })
        .then(function (res) {
          if (res && res.hostCapabilities) {
            state.hostCapabilities = res.hostCapabilities;
          }
          if (res && res.hostContext) {
            applyHostContext(res.hostContext);
          }
          state.statusText = "Connected";
          sendNotification("ui/notifications/initialized", {});
          attachResizeObserver();
          renderHeader();
        })
        .catch(function () {
          state.statusText = "Standalone";
          renderHeader();
        });
    } else {
      state.statusText = window.openai ? "ChatGPT SDK" : "Standalone";
      renderHeader();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap);
  } else {
    bootstrap();
  }
})();
`;

/**
 * Build the self-contained, CSP-safe MCP App HTML5 document (`ui://logic-flow/canvas.html`)
 * implementing the MCP Apps JSON-RPC bridge, `window.openai` compatibility, interactive pan/zoom
 * graph canvas, decision matrix viewer, dry-run playground, and diagnostics/Mermaid panels.
 */
export function buildLogicFlowAppHtml(
  options?: LogicFlowAppHtmlOptions,
): string {
  const safeTitle = escapeHtml(options?.title ?? "Logic Flow Canvas");
  const bootJson = serializeBootPayload(options);

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${safeTitle}</title>`,
    `  <style>${APP_CSS}</style>`,
    "</head>",
    "<body>",
    '  <div id="lf-app" class="lf-app">',
    '    <header class="lf-topbar">',
    '      <div class="lf-brand">',
    '        <span class="lf-dot" aria-hidden="true"></span>',
    `        <h1 id="lf-flow-title" class="lf-title">${safeTitle}</h1>`,
    '        <span id="lf-hash-pill" class="lf-pill" style="display:none"></span>',
    '        <span id="lf-diag-pill" class="lf-pill is-ok">0 errors</span>',
    "      </div>",
    '      <div class="lf-actions">',
    '        <span id="lf-mode-pill" class="lf-pill">inline</span>',
    '        <button id="btn-fullscreen" type="button" class="lf-btn">Fullscreen</button>',
    '        <button id="btn-studio" type="button" class="lf-btn" disabled>Open in Studio</button>',
    "      </div>",
    "    </header>",
    '    <div id="lf-banner" class="lf-banner" role="status">',
    '      <span id="lf-banner-text"></span>',
    '      <button id="lf-banner-dismiss" type="button" class="lf-btn">Dismiss</button>',
    "    </div>",
    '    <main class="lf-workspace">',
    '      <section class="lf-canvas-pane" aria-label="Flow graph canvas">',
    '        <div class="lf-canvas-toolbar">',
    '          <div class="lf-toolbar-group">',
    '            <button id="btn-zoom-out" type="button" class="lf-btn" title="Zoom out">-</button>',
    '            <span id="lf-zoom-label" class="lf-pill">100%</span>',
    '            <button id="btn-zoom-in" type="button" class="lf-btn" title="Zoom in">+</button>',
    '            <button id="btn-zoom-fit" type="button" class="lf-btn">Fit</button>',
    "          </div>",
    '          <div class="lf-toolbar-group">',
    '            <span id="lf-canvas-trace-pill" class="lf-pill" style="display:none"></span>',
    "          </div>",
    "        </div>",
    '        <div id="lf-viewport" class="lf-viewport">',
    '          <div id="lf-stage" class="lf-stage">',
    '            <svg id="lf-edges" class="lf-edges"></svg>',
    '            <div id="lf-nodes" class="lf-nodes"></div>',
    "          </div>",
    '          <div id="lf-empty-canvas" class="lf-empty-canvas">',
    "            <div>Waiting for flow document from tool result...</div>",
    "          </div>",
    "        </div>",
    "      </section>",
    '      <aside class="lf-side-pane" aria-label="Flow inspector and playground">',
    '        <nav class="lf-tabs" role="tablist">',
    '          <button type="button" class="lf-tab is-active" data-tab="inspector" role="tab">Inspector</button>',
    '          <button type="button" class="lf-tab" data-tab="matrix" role="tab">Matrix</button>',
    '          <button type="button" class="lf-tab" data-tab="playground" role="tab">Playground</button>',
    '          <button type="button" class="lf-tab" data-tab="diagnostics" role="tab">Diagnostics &amp; Mermaid</button>',
    "        </nav>",
    '        <div id="tab-inspector" class="lf-tab-body"></div>',
    '        <div id="tab-matrix" class="lf-tab-body" style="display:none"></div>',
    '        <div id="tab-playground" class="lf-tab-body" style="display:none">',
    '          <div class="lf-card">',
    '            <div class="lf-card-head">',
    '              <span class="lf-card-title">Dry Run Snapshot</span>',
    '              <div class="lf-toolbar-group">',
    '                <button id="btn-reset-playground" type="button" class="lf-btn">Reset</button>',
    '                <button id="btn-run-dry-run" type="button" class="lf-btn lf-btn-primary">Run Dry Run</button>',
    "              </div>",
    "            </div>",
    '            <div class="lf-field">',
    '              <label class="lf-label" for="pg-db">db (JSON)</label>',
    '              <textarea id="pg-db" class="lf-textarea" spellcheck="false">{}</textarea>',
    "            </div>",
    '            <div class="lf-field">',
    '              <label class="lf-label" for="pg-req">req (JSON)</label>',
    '              <textarea id="pg-req" class="lf-textarea" spellcheck="false">{}</textarea>',
    "            </div>",
    '            <div class="lf-form-grid">',
    '              <div class="lf-field">',
    '                <label class="lf-label" for="pg-now">clock.nowIso</label>',
    '                <input id="pg-now" class="lf-input" type="text" placeholder="2026-11-25T13:30:00.000Z">',
    "              </div>",
    '              <div class="lf-field">',
    '                <label class="lf-label" for="pg-tz">clock.timezone</label>',
    '                <input id="pg-tz" class="lf-input" type="text" placeholder="Asia/Kolkata">',
    "              </div>",
    '              <div class="lf-field">',
    '                <label class="lf-label" for="pg-current-state">currentState (optional)</label>',
    '                <input id="pg-current-state" class="lf-input" type="text" placeholder="step_state_id">',
    "              </div>",
    '              <div class="lf-field">',
    '                <label class="lf-label" for="pg-event">event (optional)</label>',
    '                <input id="pg-event" class="lf-input" type="text" placeholder="SUBMIT">',
    "              </div>",
    "            </div>",
    "          </div>",
    '          <div id="pg-results" class="lf-field"></div>',
    "        </div>",
    '        <div id="tab-diagnostics" class="lf-tab-body" style="display:none"></div>',
    "      </aside>",
    "    </main>",
    "  </div>",
    `  <script id="__lf_boot" type="application/json">${bootJson}</script>`,
    `  <script>${APP_JS}</script>`,
    "</body>",
    "</html>",
  ].join("\n");
}
