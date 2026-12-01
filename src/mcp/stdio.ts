import type { Readable, Writable } from "node:stream";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { StorageAdapter } from "../core/ports";
import { createLogicMcpServer } from "./server";
import type { LogicMcpAuthClaims, LogicMcpServerConfig } from "./types";

export interface LogicMcpStdioOptions {
  authClaims?: LogicMcpAuthClaims;
  stdin?: Readable;
  stdout?: Writable;
  maxBufferSize?: number;
}

export interface StartedLogicMcpStdio {
  server: McpServer;
  storage: StorageAdapter;
  transport: StdioServerTransport;
  close: () => Promise<void>;
}

/**
 * Connect a Logic Flow MCP server instance to `StdioServerTransport`
 * for CLI, Claude Desktop, Cursor, and local IDE integrations.
 */
export async function startLogicMcpStdioServer(
  config: LogicMcpServerConfig,
  options?: LogicMcpStdioOptions,
): Promise<StartedLogicMcpStdio> {
  const { server, storage } = createLogicMcpServer(config, options?.authClaims);
  const transport = new StdioServerTransport(
    options?.stdin,
    options?.stdout,
    options?.maxBufferSize !== undefined
      ? { maxBufferSize: options.maxBufferSize }
      : undefined,
  );

  await server.connect(transport);

  return {
    server,
    storage,
    transport,
    close: async () => {
      await server.close();
    },
  };
}

/** Alias expected by the `declarative-logic-flow` CLI (`logic-flow mcp`). */
export const startLogicMcpStdio = startLogicMcpStdioServer;
