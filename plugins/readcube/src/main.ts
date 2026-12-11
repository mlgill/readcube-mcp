#!/usr/bin/env node
import { createServer } from "./index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { credentialsFromOnePassword } from "./credentials.js";
import { homedir } from "node:os";
import { join } from "node:path";

await createServer(
  fetch,
  credentialsFromOnePassword,
  join(homedir(), ".local", "state", "readcube-management-journals"),
).connect(new StdioServerTransport());
