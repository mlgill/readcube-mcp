#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { normalizeDois } from "./doi.js";
import { inspectEnvironment } from "./environment.js";

const server = new McpServer({ name: "readcube", version: "0.1.0" });

server.registerTool(
  "get_status",
  {
    description: "Report implemented and planned ReadCube MCP capabilities without accessing the library.",
    inputSchema: {},
  },
  async () => ({
    content: [{
      type: "text",
      text: JSON.stringify({
        version: "0.1.0",
        mode: "read-only foundation",
        implemented: ["get_status", "normalize_dois", "inspect_local_environment"],
        planned: ["current library lookup", "document retrieval", "DOI import", "organization", "verified export"],
      }),
    }],
  }),
);

server.registerTool(
  "normalize_dois",
  {
    description: "Normalize DOI URLs and labels into canonical lowercase DOI strings and report invalid inputs.",
    inputSchema: {
      dois: z.array(z.string()).min(1).max(500),
    },
  },
  async ({ dois }) => ({
    content: [{ type: "text", text: JSON.stringify(normalizeDois(dois)) }],
  }),
);

server.registerTool(
  "inspect_local_environment",
  {
    description: "Inspect the local ReadCube installation and legacy storage paths without reading paper contents or changing files.",
    inputSchema: {},
  },
  async () => ({
    content: [{ type: "text", text: JSON.stringify(await inspectEnvironment()) }],
  }),
);

const transport = new StdioServerTransport();
await server.connect(transport);
