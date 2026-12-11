#!/usr/bin/env node
import { createServer } from "./index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { credentialsFromOnePassword } from "./credentials.js";

await createServer(fetch, credentialsFromOnePassword).connect(new StdioServerTransport());
