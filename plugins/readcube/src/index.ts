#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { normalizeDois } from "./doi.js";
import { inspectEnvironment } from "./environment.js";
import { verifyDownload } from "./documents.js";
import { ReadCubeClient, ReadCubeError } from "./readcube.js";
import { credentialsFromOnePassword } from "./credentials.js";
import { exportPaperBundle } from "./export.js";
import { RENDER_STYLE } from "./render.js";
import { DoiImporter } from "./import.js";
import { candidateSchema, previewCurrentRecommendations } from "./recommendations.js";
import { OrganizationPlans, organizationActionSchema } from "./organization.js";

const server = new McpServer({ name: "readcube", version: "0.6.2" });
const readcube = new ReadCubeClient(fetch, credentialsFromOnePassword);
const doiImporter = new DoiImporter(readcube);
const organization = new OrganizationPlans(readcube);
// Serialize session operations so reconnect/disconnect cannot mix accounts with
// an in-flight operation. Local helper tools remain independent of this queue.
let sessionQueue: Promise<unknown> = Promise.resolve();
function withSession(operation: () => Promise<unknown> | unknown) {
  const result = sessionQueue.then(async () => {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(await operation()) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({
        error: error instanceof ReadCubeError ? error.code : "readcube_operation_failed",
        retryAfterSeconds: error instanceof ReadCubeError ? error.retryAfterSeconds : null,
        fields: error instanceof ReadCubeError ? error.fields : undefined,
      }) }] };
    }
  });
  sessionQueue = result.catch(() => {});
  return result;
}

server.registerTool(
  "get_status",
  {
    description: "Report implemented and planned ReadCube MCP capabilities without accessing the library.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => ({
    content: [{
      type: "text",
      text: JSON.stringify({
        version: "0.6.2",
        mode: "experimental ReadCube reads, guarded writes, recommendation previews and verified exports",
        connected: readcube.connected,
        implemented: ["get_status", "normalize_dois", "inspect_local_environment", "verify_document_download",
          "connect_readcube", "disconnect_readcube", "list_libraries", "list_lists", "list_papers", "search_papers", "get_paper", "list_documents", "get_annotations", "download_document", "export_paper_bundle", "preview_doi_import", "confirm_doi_import", "preview_recommendations", "preview_organization_change", "confirm_organization_change"],
        libraryAccess: "Unofficial ReadCube web services; explicit 1Password login; session in process memory only",
        releaseVerification: {
          live: ["current reads and complete scans", "original/PDF/XLSX retrieval", "notes and supported annotated bundles", "DOI and recommendation previews", "explicit top-level list creation and empty-list readback", "approved DOI creation and instrumented merged:null response recovery on 0.6.1", "approved additive membership/tag edits, rating set/clear and author repair"],
          syntheticOnly: ["merged:null validator fix and batch continuation", "title/journal repair", "rotated/cropped source-page extension"],
          pending: ["live server import acceptance after merged:null validator fix", "user recommendation-quality evaluation", "source-exact annotation styling"],
        },
        planned: ["additional PDF geometry and source-style support", "identifier/custom-field/date metadata repair", "publisher-file discovery and figure extraction"],
      }),
    }],
  }),
);

server.registerTool(
  "normalize_dois",
  {
    description: "Normalize DOI labels and resolver URLs without stripping suffix punctuation. valid means syntax only, not registered or resolved. ASCII case is folded; URL paths are percent-decoded once.",
    annotations: { readOnlyHint: true, openWorldHint: false },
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
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {},
  },
  async () => ({
    content: [{ type: "text", text: JSON.stringify(await inspectEnvironment()) }],
  }),
);

server.registerTool(
  "verify_document_download",
  {
    description: "Read a user-selected local download and report its byte count, SHA-256, and optional source comparisons. Does not download, parse PDF content, or prove paper identity. Use null when an exact source size or checksum is unknown, never a rounded UI size.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      path: z.string().min(1),
      expectedBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
      expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i).nullable(),
      expectedType: z.enum(["pdf", "other"]),
    },
  },
  async (input) => {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(await verifyDownload(input)) }] };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Do not emit filesystem exception details or document contents.
      return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({
        error: "Could not verify the selected local file.",
        reason: code === "ENOENT" ? "not_found" : code === "EACCES" ? "permission_denied" : "invalid_or_unreadable_file",
      }) }] };
    }
  },
);

const sourceId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const readAnnotations = { readOnlyHint: true, openWorldHint: true };
const scanSchema = {
  libraryId: sourceId,
  pageSize: z.number().int().min(1).max(100),
  maxPages: z.number().int().min(1).max(50),
  cursor: z.string().uuid().nullable(),
};

server.registerTool("connect_readcube", {
  description: "Sign in to ReadCube's unofficial web service using an explicitly selected 1Password login item and vault (26-character IDs, never secrets). Prefers the existing Keychain-backed ReadCube vault reader. Desktop approval is used only when that Keychain entry is absent. Session stays in memory. Does not alter library records.",
  inputSchema: { onePasswordItemId: z.string().regex(/^[a-z0-9]{26}$/), onePasswordVaultId: z.string().regex(/^[a-z0-9]{26}$/) },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
}, async ({ onePasswordItemId, onePasswordVaultId }) => withSession(() => {
  doiImporter.clearPlans();
  organization.clear();
  return readcube.connect(onePasswordItemId, onePasswordVaultId);
}));

server.registerTool("preview_doi_import", {
  description: "Preview exact normalized DOI imports after a complete scan of the selected library. No writes. Fails when the explicit scan budget cannot cover the whole library. DOI syntax does not prove resolution. Approval is required before confirming the returned process-local token.",
  inputSchema: { libraryId: sourceId, dois: z.array(z.string()).min(1).max(100),
    pageSize: scanSchema.pageSize, maxPages: scanSchema.maxPages },
  annotations: readAnnotations,
}, async ({ libraryId, dois, pageSize, maxPages }) => withSession(() => doiImporter.preview(libraryId, dois, { pageSize, maxPages })));

server.registerTool("confirm_doi_import", {
  description: "Import an explicitly approved preview token, rechecking all library records before each create, then reading the exact attempted record once. Transport/HTTP/schema failures can recover only through active exact-ID/library/DOI readback; receipts retain the sanitized write failure. Explicit merged/unsaved/response-identity conflicts remain uncertain. Stops remaining creates after any failed write response or uncertain readback; never retries POST. No merges, list edits or file downloads. Repeated tokens return their original receipt; preserve receipts across process restarts.",
  inputSchema: { planToken: z.string().uuid(), approved: z.literal(true) },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, async ({ planToken, approved }) => withSession(() => doiImporter.confirm(planToken, approved)));

server.registerTool("preview_recommendations", {
  description: "Read-only preview of supplied email/RSS/scite/web candidate observations against one explicit interest list. Two complete library scans check identifier and membership stability; pageSize/maxPages apply per scan. Keeps candidate and trigger DOI distinct, preserves every source reason, and retains unresolved items. Saved is not liked/read; trigger-list matches are context, not a relevance score. Does not fetch sources, import, rank, sync, or schedule anything.",
  inputSchema: { libraryId: sourceId, interestListId: sourceId, candidates: z.array(candidateSchema).min(1).max(500),
    pageSize: scanSchema.pageSize, maxPages: scanSchema.maxPages },
  annotations: readAnnotations,
}, async input => withSession(() => previewCurrentRecommendations(readcube, input)));

server.registerTool("disconnect_readcube", {
  description: "Clear the MCP's in-memory ReadCube session and search cursors. Does not log other devices out or revoke the server-side session.",
  inputSchema: {}, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}, async () => withSession(() => { doiImporter.clearPlans(); organization.clear(); return readcube.disconnect(); }));

server.registerTool("preview_organization_change", {
  description: "Preview one explicit action: create a top-level list, add selected records to a list, add tags, set/clear a rating, or repair title/authors/journal using stated evidence. Reads current preconditions and returns a session-bound token; no library writes. Membership comes from selected paper.list_ids; shallow list item_ids is not total membership evidence. No deletion, tag replacement or identifier/custom-field/date repair.",
  inputSchema: { libraryId: sourceId, action: organizationActionSchema }, annotations: readAnnotations,
}, async ({ libraryId, action }) => withSession(() => organization.preview(libraryId, action)));

server.registerTool("confirm_organization_change", {
  description: "Apply an approved organization preview token once. Requires confirmation=apply, rechecks preview state, and independently verifies exact resulting fields and preserved projected metadata. Lost responses are reconciled by a read; list creation requires the exact returned ID. Consumed tokens return cached receipts without dispatch. Uncertain targets stay blocked in this process. Preserve receipts and inspect exact records before any manual retry after restart. No deletes or identifier/custom-field/date repair.",
  inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("apply") },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
}, async ({ planToken, confirmation }) => withSession(() => organization.confirm(planToken, confirmation)));

server.registerTool("list_libraries", {
  description: "List the current authenticated ReadCube personal/shared libraries. A null source name is preserved; never select the first library implicitly.",
  inputSchema: {}, annotations: readAnnotations,
}, async () => withSession(() => readcube.listLibraries()));

server.registerTool("list_lists", {
  description: "Read active list metadata within one explicit ReadCube library. item_ids may be empty even for populated lists; use current paper.list_ids to verify selected membership or a complete paper scan to enumerate all members.",
  inputSchema: { libraryId: sourceId }, annotations: readAnnotations,
}, async ({ libraryId }) => withSession(() => readcube.listLists(libraryId)));

server.registerTool("list_papers", {
  description: "Read bounded pages of current paper metadata from one library. Pass cursor=null to start and explicit pageSize/maxPages. complete=false means partial; continue with nextCursor and the same library/pageSize. Cursor is single-use and process-local. No absence claims from partial results.",
  inputSchema: scanSchema, annotations: readAnnotations,
}, async (input) => withSession(() => readcube.search({ ...input, query: null, field: "title" })));

server.registerTool("search_papers", {
  description: "Search a current library by title/author substring or exact normalized DOI. Scans live metadata in bounded pages, retaining separate records for duplicate DOIs. Pass cursor=null initially; continue a partial scan with the same query, field, library and pageSize. Returned papers are matches from this call, not previous pages. complete must be true before claiming absence.",
  inputSchema: { ...scanSchema, query: z.string().min(1).max(1000), field: z.enum(["title", "doi", "authors"]) },
  annotations: readAnnotations,
}, async (input) => withSession(() => readcube.search(input)));

server.registerTool("get_paper", {
  description: "Read one current paper's bibliographic fields, identifiers, available user metadata, list memberships, and file descriptors. Missing fields stay missing. Omits account ownership metadata, signed URLs and credentials. Use get_annotations for annotation bodies.",
  inputSchema: { libraryId: sourceId, paperId: sourceId }, annotations: readAnnotations,
}, async ({ libraryId, paperId }) => withSession(() => readcube.getPaper(libraryId, paperId)));

server.registerTool("list_documents", {
  description: "List files attached to one current paper, preserving names, sizes, hashes and file types. Primary identity comes from the record's primary hash; article/supplement role comes from file.type. Missing roles remain unknown, never inferred from extension or order. Does not discover unattached publisher files.",
  inputSchema: { libraryId: sourceId, paperId: sourceId }, annotations: readAnnotations,
}, async ({ libraryId, paperId }) => withSession(() => readcube.listDocuments(libraryId, paperId)));

server.registerTool("get_annotations", {
  description: "Read highlights, notes and freehand geometry for one current paper. Pass fileSha256=null for all files, including unlinked annotations, or an attached file's hash to filter. Supply maxAnnotations explicitly; complete=false means output was truncated, not that annotations are absent. Preserves raw source page/geometry values and excludes account ownership metadata. Does not render an annotated PDF or modify the library.",
  inputSchema: { libraryId: sourceId, paperId: sourceId, fileSha256: z.string().regex(/^[a-f0-9]{64}$/i).nullable(), maxAnnotations: z.number().int().min(1).max(5000) },
  annotations: readAnnotations,
}, async ({ libraryId, paperId, fileSha256, maxAnnotations }) => withSession(() => readcube.getAnnotations(libraryId, paperId, fileSha256, maxAnnotations)));

server.registerTool("download_document", {
  description: "Download one original file selected by SHA-256 from get_paper into an explicit absolute local path. Requires an existing destination directory and explicit maximum bytes; never overwrites. Verifies against ReadCube's exact size and checksum before publishing the file. Signed URLs and session cookies are never returned. PDF parsing/identity checking remains separate; use export_paper_bundle for supported annotated copies.",
  inputSchema: { libraryId: sourceId, paperId: sourceId, fileSha256: z.string().regex(/^[a-f0-9]{64}$/i),
    destination: z.string().min(1), maxBytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
}, async ({ libraryId, paperId, fileSha256, destination, maxBytes }) => withSession(() => readcube.download(libraryId, paperId, fileSha256, destination, maxBytes)));

server.registerTool("export_paper_bundle", {
  description: "Export all attached files for one paper, metadata, annotation JSON/text, and optionally annotated PDF copies to a NEW absolute directory. Never overwrites or changes the library. Supply explicit per-file/total download byte limits and annotation limit. Rendering uses normalized yellow highlights/red ink, not exact source styling, and only verified geometry. Unsupported marks and any failures produce status=partial with reasons in manifest.json; never call such a bundle complete. Original bytes and exported checksums are verified. Scope excludes unattached publisher files and extracted figures.",
  inputSchema: { libraryId: sourceId, paperId: sourceId, destination: z.string().min(1),
    maxFileBytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    maxTotalDownloadBytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    maxAnnotations: z.number().int().min(1).max(5000), includeAnnotatedPdfs: z.boolean(), renderStyle: z.literal(RENDER_STYLE) },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
}, async input => withSession(() => exportPaperBundle(readcube, input)));

const transport = new StdioServerTransport();
await server.connect(transport);
