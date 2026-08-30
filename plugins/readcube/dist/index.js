#!/usr/bin/env node

// src/index.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// src/doi.ts
var DOI_PATTERN = /^10\.\d{4,9}\/\S+$/i;
function normalizeDoi(input) {
  let value = input.trim();
  value = value.replace(/^doi\s*:\s*/i, "");
  value = value.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
  value = value.split(/[?#]/, 1)[0] ?? value;
  value = value.replace(/[\s.,;:]+$/g, "").toLowerCase();
  return {
    input,
    normalized: DOI_PATTERN.test(value) ? value : null,
    valid: DOI_PATTERN.test(value)
  };
}
function normalizeDois(inputs) {
  const results = inputs.map(normalizeDoi);
  const uniqueDois = [...new Set(results.flatMap((result) => result.normalized ? [result.normalized] : []))];
  return { results, uniqueDois };
}

// src/environment.ts
import { execFile } from "child_process";
import { access, readFile, readdir, stat } from "fs/promises";
import { homedir } from "os";
import path from "path";
import { promisify } from "util";
var execFileAsync = promisify(execFile);
async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}
async function readAppVersion(infoPlist) {
  if (!await exists(infoPlist)) return null;
  try {
    const { stdout } = await execFileAsync("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", infoPlist]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}
async function inspectEnvironment() {
  const userHome = homedir();
  const appPath = "/Applications/ReadCube.app";
  const infoPlist = path.join(appPath, "Contents", "Info.plist");
  const applicationSupportPath = path.join(userHome, "Library", "Application Support", "ReadCube");
  const supportExists = await exists(applicationSupportPath);
  const entries = supportExists ? await readdir(applicationSupportPath, { withFileTypes: true }) : [];
  const legacyDatabases = await Promise.all(entries.filter((entry) => entry.isFile() && /^[0-9a-f-]+\.db$/i.test(entry.name)).map(async (entry) => {
    const databasePath = path.join(applicationSupportPath, entry.name);
    const details = await stat(databasePath);
    return { path: databasePath, modifiedAt: details.mtime.toISOString(), sizeBytes: details.size };
  }));
  const configFiles = entries.filter((entry) => entry.isFile() && /^config_[0-9a-f-]+\.json$/i.test(entry.name)).map((entry) => path.join(applicationSupportPath, entry.name));
  const configuredLibraryPaths = [];
  for (const configFile of configFiles) {
    try {
      const config = JSON.parse(await readFile(configFile, "utf8"));
      if (typeof config.libraryPath === "string" && !configuredLibraryPaths.includes(config.libraryPath)) {
        configuredLibraryPaths.push(config.libraryPath);
      }
    } catch {
    }
  }
  return {
    app: { installed: await exists(appPath), path: appPath, version: await readAppVersion(infoPlist) },
    applicationSupport: { exists: supportExists, path: applicationSupportPath },
    configuredLibraryPaths,
    legacyDatabases,
    warning: legacyDatabases.length > 0 ? "Legacy SQLite databases were found. They are reported for diagnostics only and must not be treated as current library state." : null
  };
}

// src/index.ts
var server = new McpServer({ name: "readcube", version: "0.1.0" });
server.registerTool(
  "get_status",
  {
    description: "Report implemented and planned ReadCube MCP capabilities without accessing the library.",
    inputSchema: {}
  },
  async () => ({
    content: [{
      type: "text",
      text: JSON.stringify({
        version: "0.1.0",
        mode: "read-only foundation",
        implemented: ["get_status", "normalize_dois", "inspect_local_environment"],
        planned: ["current library lookup", "document retrieval", "DOI import", "organization", "verified export"]
      })
    }]
  })
);
server.registerTool(
  "normalize_dois",
  {
    description: "Normalize DOI URLs and labels into canonical lowercase DOI strings and report invalid inputs.",
    inputSchema: {
      dois: z.array(z.string()).min(1).max(500)
    }
  },
  async ({ dois }) => ({
    content: [{ type: "text", text: JSON.stringify(normalizeDois(dois)) }]
  })
);
server.registerTool(
  "inspect_local_environment",
  {
    description: "Inspect the local ReadCube installation and legacy storage paths without reading paper contents or changing files.",
    inputSchema: {}
  },
  async () => ({
    content: [{ type: "text", text: JSON.stringify(await inspectEnvironment()) }]
  })
);
var transport = new StdioServerTransport();
await server.connect(transport);
