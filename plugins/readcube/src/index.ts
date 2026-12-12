import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { mkdir } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { normalizeDois } from "./doi.js";
import { inspectEnvironment } from "./environment.js";
import { verifyDownload } from "./documents.js";
import { ReadCubeClient, ReadCubeError } from "./readcube.js";
import type { CredentialProvider } from "./credentials.js";
import { exportPaperBundle } from "./export.js";
import { RENDER_STYLE } from "./render.js";
import { DoiImporter } from "./import.js";
import { candidateSchema, previewCurrentRecommendations } from "./recommendations.js";
import { OrganizationPlans, organizationActionSchema, reconcileOrganizationReceipt } from "./organization.js";
import { bibliographyInputSchema, exportListBibliography } from "./bibliography.js";
import { searchLibrary, librarySearchSchema } from "./library-search.js";
import { buildTextIndex, buildTextIndexSchema, searchTextIndex, searchTextIndexSchema } from "./text-index.js";
import { AttachmentPlans, attachmentInputSchema, pendingAttachmentRecoverySchema } from "./attachment.js";
import {
  DocumentAcquisitions,
  acquisitionInputSchema,
  publicDnsResolver,
  publicHttpsTransport,
  resolveDocumentInput,
} from "./acquisition.js";
import { PaperSavePlans, saveInputSchema } from "./save.js";
import { ManualRecordPlans, manualRecordSchema, reconcileManualRecordReceipt } from "./record.js";
import {
  DocumentSourceInspector,
  inspectDocumentInputSchema,
  discoverDocumentSourcesSchema,
} from "./source-inspection.js";
import {
  buildCurrentTextIndex,
  buildCurrentTextIndexSchema,
  searchCurrentTextIndex,
  searchCurrentTextIndexSchema,
  searchCurrentConceptIndex,
  searchCurrentConceptIndexSchema,
} from "./text-snapshot.js";
import {
  exportReadingPacket,
  readingPacketSchema,
  readReadingEvidence,
  readReadingEvidenceSchema,
  exportReadingRegion,
  readingRegionSchema,
} from "./reading.js";
import { ReadingPlans, readingActionSchema, readingReceiptSchema } from "./reading-state.js";
import { extractAnnotationContext, annotationContextSchema } from "./annotation-context.js";
import {
  SmartListPlans,
  nativeQuerySchema,
  smartListCreateSchema,
  smartListMembersSchema,
  queryLibraryStable,
  smartListMembers,
} from "./smart-lists.js";
import { TagManagementPlans, inventoryTags, tagInventorySchema, tagConsolidationSchema } from "./tag-management.js";
import { ListManagementPlans, listManagementInputSchema } from "./list-management.js";
import { SmartListManagementPlans, smartListManagementInputSchema } from "./smart-list-management.js";
import { PaperManagementPlans, paperManagementActionSchema } from "./paper-management.js";
import { exportBulkReview, bulkReviewSchema } from "./bulk-review.js";
import { LibraryManagementPlans, libraryManagementActionSchema } from "./library-management.js";
import { CrossLibraryCopyPlans, crossLibraryCopyInputSchema } from "./cross-library.js";
import { browserSelectionCaptureExpression, getSelectedPapers, selectionSnapshotSchema } from "./selection.js";
import { resolveSelectedPapers, resolveSelectionSchema } from "./selection-resolution.js";
import { formatPaperLinks, formatPaperLinksSchema } from "./paper-formatting.js";

// Outside dependencies are arguments so a test can run the whole server against fakes.
// The stdio entry point (src/main.ts) passes the real network client, credential reader and journal directory.
export function createServer(
  fetcher: typeof fetch,
  credentials: CredentialProvider,
  managementJournalDirectory: string,
) {
  const server = new McpServer({ name: "readcube", version: "0.16.2" });
  const readcube = new ReadCubeClient(fetcher, credentials);
  const doiImporter = new DoiImporter(readcube);
  const organization = new OrganizationPlans(readcube);
  const attachments = new AttachmentPlans(readcube);
  const acquisitions = new DocumentAcquisitions(publicDnsResolver, publicHttpsTransport, null);
  const saves = new PaperSavePlans(readcube, doiImporter, attachments, organization);
  const manualRecords = new ManualRecordPlans(readcube);
  const readingPlans = new ReadingPlans(readcube);
  const smartPlans = new SmartListPlans(readcube);
  // One canonical directory, fixed by the entry point, across all management tools and restarts.
  // Tool callers cannot choose another directory to evade unresolved target reservations.
  async function prepareManagementJournal() {
    await mkdir(managementJournalDirectory, { recursive: true, mode: 0o700 });
    return managementJournalDirectory;
  }
  function checkedManagementJournal(path: string) {
    if (
      dirname(resolve(path)) !== managementJournalDirectory ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i.test(basename(path))
    )
      throw new ReadCubeError("management_receipt_directory_mismatch");
    return resolve(path);
  }
  const tagManagement = new TagManagementPlans(readcube, managementJournalDirectory);
  const listManagement = new ListManagementPlans(readcube);
  const smartManagement = new SmartListManagementPlans(readcube);
  const paperManagement = new PaperManagementPlans(readcube);
  const libraryManagement = new LibraryManagementPlans(readcube);
  const crossLibraryCopies = new CrossLibraryCopyPlans(readcube);
  const sourceInspector = new DocumentSourceInspector(publicDnsResolver, publicHttpsTransport);
  // Serialize session operations so reconnect/disconnect cannot mix accounts with
  // an in-flight operation. Local helper tools remain independent of this queue.
  let sessionQueue: Promise<unknown> = Promise.resolve();
  function withSession(operation: () => Promise<unknown> | unknown) {
    const result = sessionQueue.then(async () => {
      try {
        return { content: [{ type: "text" as const, text: JSON.stringify(await operation()) }] };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error: error instanceof ReadCubeError ? error.code : "readcube_operation_failed",
                retryAfterSeconds: error instanceof ReadCubeError ? error.retryAfterSeconds : undefined,
                fields: error instanceof ReadCubeError ? error.fields : undefined,
              }),
            },
          ],
        };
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
      content: [
        {
          type: "text",
          text: JSON.stringify({
            version: "0.16.2",
            mode: "experimental ReadCube reads, guarded writes, recommendation previews and verified exports",
            connected: readcube.connected,
            implemented: [
              "get_status",
              "normalize_dois",
              "inspect_local_environment",
              "verify_document_download",
              "restore_pending_attachment",
              "get_browser_selection_reader",
              "get_selected_papers",
              "resolve_selected_papers",
              "format_paper_links",
              "connect_readcube",
              "disconnect_readcube",
              "list_libraries",
              "list_lists",
              "list_papers",
              "search_papers",
              "get_paper",
              "list_documents",
              "get_annotations",
              "download_document",
              "export_paper_bundle",
              "preview_doi_import",
              "confirm_doi_import",
              "preview_recommendations",
              "preview_organization_change",
              "confirm_organization_change",
              "search_library",
              "build_local_text_index",
              "search_local_text_index",
              "export_list_bibliography",
              "reconcile_organization_receipt",
              "resolve_document_input",
              "preview_document_acquisition",
              "confirm_document_acquisition",
              "preview_document_attachment",
              "confirm_document_attachment",
              "resume_document_attachment",
              "preview_paper_save",
              "confirm_paper_save",
              "resume_paper_save",
              "preview_manual_record",
              "confirm_manual_record",
              "reconcile_manual_record_receipt",
              "inspect_document_input",
              "discover_document_sources",
              "build_current_text_index",
              "search_current_text_index",
              "search_current_concept_index",
              "export_reading_packet",
              "read_reading_evidence",
              "export_reading_region",
              "extract_annotation_context",
              "preview_reading_change",
              "confirm_reading_change",
              "reconcile_reading_receipt",
              "list_smart_lists",
              "query_library",
              "get_smart_list_papers",
              "preview_smart_list",
              "confirm_smart_list",
              "inventory_tags",
              "preview_tag_consolidation",
              "confirm_tag_consolidation",
              "reconcile_tag_consolidation",
              "preview_tag_restoration",
              "preview_list_management",
              "confirm_list_management",
              "reconcile_list_management",
              "preview_smart_list_management",
              "confirm_smart_list_management",
              "reconcile_smart_list_management",
              "inspect_paper_management",
              "find_duplicate_candidates",
              "inspect_paper_operation_readiness",
              "preview_paper_management",
              "confirm_paper_management",
              "reconcile_paper_management",
              "export_bulk_review",
              "inspect_shared_library",
              "inspect_library_operation_readiness",
              "preview_library_settings",
              "confirm_library_settings",
              "reconcile_library_settings",
              "preview_cross_library_copy",
              "confirm_cross_library_copy",
              "reconcile_cross_library_copy",
            ],
            attachmentUpload: readcube.attachmentUploadCapability(),
            libraryAccess: "Unofficial ReadCube web services; explicit 1Password login; session in process memory only",
            releaseVerification: {
              selectedPapers: {
                hostBrowserRequired: true,
                capture:
                  "Read-only DOM callback on an explicitly selected authenticated ReadCube browser tab; MCP does not discover or control tabs.",
                liveReadOnly: [
                  "2026-10-07: five DOM-selected rows matched the displayed count; the locally built MCP resolved all five to unique current records and produced five HTTPS DOI links without library writes",
                ],
                limits: [
                  "Caller-supplied selection evidence is not an independently attested live browser read",
                  "Selected row count must match the UI count; offscreen or unknown layouts remain incomplete",
                  "No automatic Slack sending, clipboard changes, library writes or desktop selection adapter",
                ],
              },
              management: {
                sourceBacked: [
                  "tag set, list deletion/reparent, smart-list edit/delete/sharing, narrow paper metadata PATCH, shared-library name/description PATCH, single-record no-merge cross-library copy",
                ],
                liveReadOnly: [
                  "explicit capability booleans for personal and two shared libraries",
                  "ordinary and smart-list detail reads",
                  "unpaginated inventory shape; absent public state preserved as unknown",
                ],
                liveWrites: [],
                limits: [
                  "unknown public state blocks list deletion/sharing",
                  "paper delete/restore/merge and library invitations/role/public controls unavailable",
                  "cross-library content preservation not yet live verified",
                  "bulk review is an offline snapshot, not live progress",
                ],
              },
              liveSmartLists: [
                "source client: scRNA saved-rule reads and two complete 132-record result snapshots",
                "built MCP: three requested tag-query smart lists created and exact definitions independently verified",
                "full 2025-record tag scan independently confirms no existing records carry the three requested tags",
              ],
              live: [
                "current reads and complete scans",
                "original/PDF/XLSX retrieval",
                "notes and supported annotated bundles",
                "DOI and recommendation previews",
                "explicit top-level list creation and empty-list readback",
                "approved DOI creation and instrumented merged:null response recovery on 0.6.1",
                "approved additive membership/tag edits, rating set/clear and author repair",
                "combined filters over 1979 current records",
                "four bibliography formats with exact count/hash verification",
                "public acquisition of two repository PDFs with parsing/hash and visual identity checks",
              ],
              livePhase123: [
                "post-fix DOI import",
                "DOI-less creation with independently reconciled numeric year",
                "list rename/nesting and selected membership/tag moves/removals with restoration",
                "title/journal/date/year/identifier/custom bibliographic metadata patches and exact restoration",
                "public publisher identity and 24-link supplement inventory",
                "primary PDF and PDF/XLSX supplement attachment with exact role/hash/redownload verification",
                "exact ReadCube S3 bucket upload destination",
                "existing-file primary promotion and exact restoration without reupload",
                "lost-PUT acknowledgement with restart-assisted exact-state recovery and no retransmission",
                "combined save with explicit incomplete source coverage",
                "scoped PDF/record-note phrase and concept-expansion search with current service snapshots",
              ],
              liveReadingAndAnnotations: [
                "source workflow: two exact current PDFs with 30 extracted physical pages and freshly revalidated cited comparison evidence",
                "source workflow: checked comparison synthesis with page/record/file provenance and explicit version differences",
                "source workflow: highlight candidates and separate block context on two current annotated PDFs; ambiguous geometry remains visible",
                "source workflow: two freehand regions exported and visually checked without inferring drawing intent",
                "source workflow: dedicated synthetic record note set/clear, note creation and edit/restore, supported first-view/undo-single-view, cached receipts and read-only reconciliation",
              ],
              syntheticOnly: [
                "normal manual-create numeric-year receipt",
                "rotated/cropped source-page extension",
                "normalized underline rendering and textless/column/partial-character annotation cases",
                "process-local interrupted-upload resume and concurrent-state fault cases",
                "reading-write lost-response, exact-ledger drift and restart-recovery faults",
              ],
              pending: [
                "user recommendation-quality evaluation",
                "source-exact annotation styling",
                "arbitrary prior reading-history transitions",
              ],
            },
            localHelpers: {
              nitroOcr: {
                entry: "dist/nitro-ocr.js",
                operations: ["inspect", "ocr"],
                platform: "macOS with Nitro PDF Pro for OCR; installed pdftotext required",
                libraryWrites: false,
                automaticUpload: false,
                boundary:
                  "Local pre-upload preparation, not an MCP tool or automatic OCR inside reading/search. Explicit visually reviewed textless pages only; preserve originals and review output before attachment.",
              },
            },
            planned: [
              "semantic retrieval",
              "additional PDF geometry and source-style support",
              "automatic figure detection and structured table extraction",
              "unconfigured collection-defined fields",
            ],
          }),
        },
      ],
    }),
  );

  server.registerTool(
    "normalize_dois",
    {
      description:
        "Normalize DOI labels and resolver URLs without stripping suffix punctuation. valid means syntax only, not registered or resolved. ASCII case is folded; URL paths are percent-decoded once.",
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
      description:
        "Inspect the local ReadCube installation and legacy storage paths without reading paper contents or changing files.",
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
      description:
        "Read a user-selected local download and report its byte count, SHA-256, and optional source comparisons. Does not download, parse PDF content, or prove paper identity. Use null when an exact source size or checksum is unknown, never a rounded UI size.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        path: z.string().min(1),
        expectedBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
        expectedSha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/i)
          .nullable(),
        expectedType: z.enum(["pdf", "other"]),
      },
    },
    async (input) => {
      try {
        return { content: [{ type: "text" as const, text: JSON.stringify(await verifyDownload(input)) }] };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Do not emit filesystem exception details or document contents.
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error: "Could not verify the selected local file.",
                reason:
                  code === "ENOENT"
                    ? "not_found"
                    : code === "EACCES"
                      ? "permission_denied"
                      : "invalid_or_unreadable_file",
              }),
            },
          ],
        };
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

  server.registerTool(
    "inventory_tags",
    {
      description:
        "Inventory exact tag names/counts/record IDs after two stable complete-library scans. Missing tag fields stay unknown and are reported, never silently empty. Does not infer hierarchy or normalize names.",
      inputSchema: tagInventorySchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => inventoryTags(readcube, input)),
  );
  server.registerTool(
    "preview_tag_consolidation",
    {
      description:
        "Preview explicit alias/name/hierarchical-tag mappings on exact selected records. Requires verified tag-write capability and stable complete scope. Merge aliases simultaneously, preserve unrelated tags and membership; no inferred slash hierarchy. Review each before/after before confirming.",
      inputSchema: tagConsolidationSchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => tagManagement.preview(input)),
  );
  server.registerTool(
    "confirm_tag_consolidation",
    {
      description:
        "Apply a reviewed tag consolidation/restoration token once with durable private write-ahead per-item receipts and exact readback. Stop on failed/uncertain responses; never blind-retry. Alias merges have no global inverse; restoration needs a separate exact-state preview.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("apply") },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ planToken, confirmation }) =>
      withSession(async () => {
        await prepareManagementJournal();
        return tagManagement.confirm(planToken, confirmation);
      }),
  );
  server.registerTool(
    "reconcile_tag_consolidation",
    {
      description:
        "Read-only comparison of a durable tag receipt and current exact records. Never repeats mutations or releases unresolved dispatch reservations.",
      inputSchema: { journalPath: z.string().min(1), libraryId: sourceId },
      annotations: readAnnotations,
    },
    async ({ journalPath, libraryId }) =>
      withSession(() => tagManagement.reconcile(checkedManagementJournal(journalPath), libraryId)),
  );
  server.registerTool(
    "preview_tag_restoration",
    {
      description:
        "Preview restoration of selected exact per-record tags from a verified completed consolidation receipt. Current record state must still equal the approved result. No automatic undo or restoration after uncertain writes.",
      inputSchema: {
        journalPath: z.string().min(1),
        libraryId: sourceId,
        selectedPaperIds: z.array(sourceId).min(1).max(10000),
      },
      annotations: readAnnotations,
    },
    async ({ journalPath, libraryId, selectedPaperIds }) =>
      withSession(() =>
        tagManagement.previewRestoration(checkedManagementJournal(journalPath), libraryId, selectedPaperIds),
      ),
  );
  server.registerTool(
    "preview_list_management",
    {
      description:
        "Preview deletion of one verified empty, childless, explicitly unshared ordinary list, or explicit reparent mappings for flatten/reorganization. Validate stable full paper/list scope, permissions, cycles and name collisions; preserve papers and other lists. Unknown public state blocks deletion. No paper deletion.",
      inputSchema: listManagementInputSchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => listManagement.preview(input)),
  );
  server.registerTool(
    "confirm_list_management",
    {
      description:
        "Apply one reviewed list-management token with durable per-step receipts, current permission/scope checks and readback. Deleted lists have no guaranteed undo. Failed/unknown acknowledgments stop the batch and block replay.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("apply") },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ planToken, confirmation }) =>
      withSession(async () => listManagement.confirm(planToken, confirmation, await prepareManagementJournal())),
  );
  server.registerTool(
    "reconcile_list_management",
    {
      description:
        "Read-only exact-state comparison of a saved ordinary-list management journal. Does not authorize retry, rollback or automatic lock release.",
      inputSchema: { journalPath: z.string().min(1) },
      annotations: readAnnotations,
    },
    async ({ journalPath }) => withSession(() => listManagement.reconcile(checkedManagementJournal(journalPath))),
  );
  server.registerTool(
    "preview_smart_list_management",
    {
      description:
        "Preview exact saved-rule/name/sort edits, deletion or separate public-sharing changes. Show query membership impact, require explicit permission and stable full scope; missing sharing state blocks delete/share. Enabling public sharing exposes content externally and needs explicit user approval.",
      inputSchema: smartListManagementInputSchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => smartManagement.preview(input)),
  );
  server.registerTool(
    "confirm_smart_list_management",
    {
      description:
        "Apply one approved saved smart-list change once with durable receipt, current permission/scope checks and independent readback. No guaranteed undo for deletion or already disclosed public content. No retries after uncertain writes.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("apply") },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ planToken, confirmation }) =>
      withSession(async () => smartManagement.confirm(planToken, confirmation, await prepareManagementJournal())),
  );
  server.registerTool(
    "reconcile_smart_list_management",
    {
      description:
        "Read-only reconciliation of an exact saved smart-list management journal. Current state matches cannot override contradictory acknowledgments or authorize replay.",
      inputSchema: { journalPath: z.string().min(1) },
      annotations: readAnnotations,
    },
    async ({ journalPath }) => withSession(() => smartManagement.reconcile(checkedManagementJournal(journalPath))),
  );
  server.registerTool(
    "inspect_paper_management",
    {
      description:
        "Read actual library capabilities and collection-defined field types; report supported metadata changes and gaps. Visibility is not write permission.",
      inputSchema: { libraryId: sourceId },
      annotations: readAnnotations,
    },
    async ({ libraryId }) => withSession(() => paperManagement.inspect(libraryId)),
  );
  server.registerTool(
    "find_duplicate_candidates",
    {
      description:
        "Read-only duplicate candidates from two stable full-library scans. DOI/title matches require human review; preprint/publication differences are not auto-merged. No deletion or merging.",
      inputSchema: { libraryId: sourceId, pageSize: scanSchema.pageSize, maxPages: scanSchema.maxPages },
      annotations: readAnnotations,
    },
    async ({ libraryId, pageSize, maxPages }) =>
      withSession(() => paperManagement.duplicates(libraryId, { pageSize, maxPages })),
  );
  server.registerTool(
    "inspect_paper_operation_readiness",
    {
      description:
        "Read exact target records and explain current blockers for delete/merge/copy/move/restore. This is a readiness report, not an executable preview; full copy/merge preservation and paper restore remain unverified.",
      inputSchema: {
        libraryId: sourceId,
        paperIds: z.array(sourceId).min(1).max(100),
        operation: z.enum(["delete", "merge", "copy", "move", "restore"]),
      },
      annotations: readAnnotations,
    },
    async ({ libraryId, paperIds, operation }) =>
      withSession(() => paperManagement.readiness(libraryId, paperIds, operation)),
  );
  server.registerTool(
    "preview_paper_management",
    {
      description:
        "Preview explicit star/color, evidence-backed same-work DOI correction without resolver/merge, or supported collection-defined text field changes. Check actual permission, exact identity, full raw preservation snapshots and DOI collisions. Unknown custom-field types stay unsupported.",
      inputSchema: {
        libraryId: sourceId,
        action: paperManagementActionSchema,
        pageSize: scanSchema.pageSize,
        maxPages: scanSchema.maxPages,
      },
      annotations: readAnnotations,
    },
    async ({ libraryId, action, pageSize, maxPages }) =>
      withSession(() => paperManagement.preview(libraryId, action, { pageSize, maxPages })),
  );
  server.registerTool(
    "confirm_paper_management",
    {
      description:
        "Apply a reviewed narrow metadata token once, preserving unrelated raw metadata, files and annotations. Persist private digest-based evidence before dispatch. Failed/uncertain acknowledgments block replay; no automatic deletion, merge, resolver or file change.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("apply") },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ planToken, confirmation }) =>
      withSession(async () => paperManagement.confirm(planToken, confirmation, await prepareManagementJournal())),
  );
  server.registerTool(
    "reconcile_paper_management",
    {
      description:
        "Read-only digest verification for an exact private paper-management journal after restart. Retains acknowledgment uncertainty; no replay or automatic undo.",
      inputSchema: { journalPath: z.string().min(1) },
      annotations: readAnnotations,
    },
    async ({ journalPath }) => withSession(() => paperManagement.reconcile(checkedManagementJournal(journalPath))),
  );
  server.registerTool(
    "export_bulk_review",
    {
      description:
        "Create a private offline HTML review of proposed changes, selectable/editable proposals and per-item outcome snapshot. Exported selections require fresh previews and approval; the page never writes to ReadCube and is not live progress. Never mark irreversible operations undoable.",
      inputSchema: { path: z.string().min(1), review: bulkReviewSchema },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ path, review }) => withSession(() => exportBulkReview(path, review)),
  );
  server.registerTool(
    "inspect_shared_library",
    {
      description:
        "Read stable shared-library settings, actual permissions and current member-role inventory. No member notifications or changes; report unsupported administrative mutations explicitly.",
      inputSchema: { libraryId: sourceId },
      annotations: readAnnotations,
    },
    async ({ libraryId }) => withSession(() => libraryManagement.inspect(libraryId)),
  );
  server.registerTool(
    "inspect_library_operation_readiness",
    {
      description:
        "Explain verification gaps for library creation, invitations, role/permission changes, public sharing and library lifecycle actions. Read-only readiness, not an executable preview; these mutations remain unavailable.",
      inputSchema: {
        libraryId: sourceId,
        operation: z.enum([
          "create-library",
          "invite-member",
          "change-member-role",
          "remove-member",
          "change-role-permissions",
          "public-sharing",
          "delete-library",
          "archive-library",
          "restore-library",
        ]),
      },
      annotations: readAnnotations,
    },
    async ({ libraryId, operation }) => withSession(() => libraryManagement.readiness(libraryId, operation)),
  );
  server.registerTool(
    "preview_library_settings",
    {
      description:
        "Preview name/description changes to an exact active shared library with verified owner/admin capability. Null explicitly leaves a field unchanged. Preserve membership, roles, permissions and public state; no invitations/notifications or sharing changes.",
      inputSchema: { libraryId: sourceId, action: libraryManagementActionSchema },
      annotations: readAnnotations,
    },
    async ({ libraryId, action }) => withSession(() => libraryManagement.preview(libraryId, action)),
  );
  server.registerTool(
    "confirm_library_settings",
    {
      description:
        "Apply one approved shared-library name/description token with private durable digest receipts, exact acknowledgment and full state verification. Never changes members or public sharing; uncertain outcomes block replay.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("apply") },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ planToken, confirmation }) =>
      withSession(async () => libraryManagement.confirm(planToken, confirmation, await prepareManagementJournal())),
  );
  server.registerTool(
    "reconcile_library_settings",
    {
      description:
        "Read-only exact account/library digest reconciliation of a saved settings receipt. Does not override failed acknowledgments, replay writes or release unresolved target locks.",
      inputSchema: { journalPath: z.string().min(1) },
      annotations: readAnnotations,
    },
    async ({ journalPath }) => withSession(() => libraryManagement.reconcile(checkedManagementJournal(journalPath))),
  );

  server.registerTool(
    "preview_cross_library_copy",
    {
      description:
        "Preview one exact cross-library copy with explicit destination visibility, complete duplicate checks, content/file/note/annotation preservation checks and no destination list memberships. Source is retained. Public-client and synthetic verification only; live copy acceptance is not established.",
      inputSchema: crossLibraryCopyInputSchema,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => crossLibraryCopies.preview(input)),
  );
  server.registerTool(
    "confirm_cross_library_copy",
    {
      description:
        "Apply one approved copy token. Creates a new record visible to destination readers, preserves the source, and checks content/annotation/file manifest preservation. Durable identity checkpoint and full readback; uncertain or partial copies are not retried or automatically deleted. Never performs a move or merge.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("apply") },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ planToken, confirmation }) =>
      withSession(async () => crossLibraryCopies.confirm(planToken, confirmation, await prepareManagementJournal())),
  );
  server.registerTool(
    "reconcile_cross_library_copy",
    {
      description:
        "Read-only reconciliation of an exact durable copy journal against source and destination. Never adopts an unacknowledged candidate, retries, deletes, releases uncertain locks or overrides contradictory acknowledgment.",
      inputSchema: { journalPath: z.string().min(1) },
      annotations: readAnnotations,
    },
    async ({ journalPath }) => withSession(() => crossLibraryCopies.reconcile(checkedManagementJournal(journalPath))),
  );

  server.registerTool(
    "list_smart_lists",
    {
      description:
        "Read active smart-list definitions in one explicit library. Smart lists are separate from ordinary lists; their members are native query results, not paper.list_ids.",
      inputSchema: { libraryId: sourceId },
      annotations: readAnnotations,
    },
    async ({ libraryId }) => withSession(() => readcube.listSmartLists(libraryId)),
  );
  server.registerTool(
    "query_library",
    {
      description:
        "Evaluate ReadCube native advanced query syntax directly on the server twice. Supports field queries, Boolean logic, parentheses, ranges and relative dates. Explicit null mode omits the search_mode parameter. Check complete/membershipStable before claiming absence or acting on all matches. No local approximation or mutation.",
      inputSchema: nativeQuerySchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => queryLibraryStable(readcube, input)),
  );
  server.registerTool(
    "get_smart_list_papers",
    {
      description:
        "Read the exact saved smart-list query and search mode, evaluate twice, and recheck the definition. Returns current matching records; complete requires stable complete membership. fallbackSort is only used when the saved list has no sort. Does not modify the list or tag papers.",
      inputSchema: smartListMembersSchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => smartListMembers(readcube, input)),
  );
  server.registerTool(
    "preview_smart_list",
    {
      description:
        "Preview creation of one named smart list using any ReadCube native query. Requires explicit sort, search mode (null means provider default), and scan budgets. Rejects duplicate smart-list names and incomplete/unstable query results. Ordinary lists of the same name are not converted or edited. No writes.",
      inputSchema: smartListCreateSchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => smartPlans.preview(input)),
  );
  server.registerTool(
    "confirm_smart_list",
    {
      description:
        "Create one approved smart-list preview at most once, recheck existing definitions and verify the returned exact ID/name/query/sort/mode plus preservation. Retain receipt. Unknown outcomes must be investigated, never automatically retried; no edit/delete/rollback or tag assignment.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("apply") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ planToken, confirmation }) => withSession(() => smartPlans.confirm(planToken, confirmation)),
  );

  server.registerTool(
    "export_reading_packet",
    {
      description:
        "Export evidence for 1–10 explicitly selected current records and exact attached PDFs into a new private directory. Requires explicit download/page/text budgets and installed pdftotext. Verifies source identity twice, preserves record notes, and reports unavailable, textless or partial coverage. No synthesis, OCR, external model or library edits.",
      inputSchema: readingPacketSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (input) => withSession(() => exportReadingPacket(readcube, input)),
  );

  server.registerTool(
    "read_reading_evidence",
    {
      description:
        "Read selected physical PDF pages from a reading packet with fresh current-record checks, exact local PDF hashes and page-text re-extraction. Returns bounded text, page citation IDs and separately attributed current record notes for grounded summaries/comparisons. Rejects stale or altered evidence; no synthesis or library edits.",
      inputSchema: readReadingEvidenceSchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => readReadingEvidence(readcube, input)),
  );

  server.registerTool(
    "export_reading_region",
    {
      description:
        "Render an explicitly selected physical PDF page or rectangle from an exact current attached PDF into a new private directory. Coordinates are rendered CropBox top-left pixels at the explicit DPI. Verifies source/hash/dimensions and records provenance. Requires installed pdftoppm and full-page pixel budget. Not automatic figure detection, embedded-image extraction, OCR or structured table extraction; no library edits.",
      inputSchema: readingRegionSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (input) => withSession(() => exportReadingRegion(readcube, input)),
  );

  server.registerTool(
    "extract_annotation_context",
    {
      description:
        "Extract current highlight/underline whole-word candidates and separate sentence/layout-block context from an exact attached local PDF. Retains stored quote/note separately, flags mismatches and partial-word ambiguity, and proposes freehand crop bounds without inferring intent. Requires installed pdftotext and explicit geometry/text/page budgets. No OCR, library edits or automatic crop export.",
      inputSchema: annotationContextSchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => extractAnnotationContext(readcube, input)),
  );

  server.registerTool(
    "preview_reading_change",
    {
      description:
        "Preview an explicit read/unread, record-note, annotation-note edit or new PDF note. Reads complete record/annotation state and preserves unrelated fields. Read-state edits support only established first-view/undo-single-view histories; other transitions fail before writing. New note placement requires user-confirmed PDF-space coordinates; no geometry edits or deletions. Reading/summarizing alone never authorizes changes. Review original/proposed values and server effects before confirmation.",
      inputSchema: { libraryId: sourceId, action: readingActionSchema },
      annotations: readAnnotations,
    },
    async ({ libraryId, action }) => withSession(() => readingPlans.preview(libraryId, action)),
  );

  server.registerTool(
    "confirm_reading_change",
    {
      description:
        "Apply one explicitly approved reading-change preview after exact current-state rechecks. Dispatches at most once and independently verifies content preservation, with documented server revision/timestamp effects reported separately. Unknown outcomes are not retried; preserve the receipt for reconciliation. Does not delete annotations or alter existing geometry.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("apply") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ planToken, confirmation }) => withSession(() => readingPlans.confirm(planToken, confirmation)),
  );

  server.registerTool(
    "reconcile_reading_receipt",
    {
      description:
        "Read-only comparison of a saved reading-change receipt against exact current record/annotation state. Never replays an edit or permits a retry. Unresolved creates or conflicting identity evidence require investigation.",
      inputSchema: { receipt: readingReceiptSchema },
      annotations: readAnnotations,
    },
    async ({ receipt }) => withSession(() => readingPlans.reconcile(receipt)),
  );

  server.registerTool(
    "connect_readcube",
    {
      description:
        "Sign in to ReadCube's unofficial web service using an explicitly selected 1Password login item and vault (26-character IDs, never secrets). On macOS, keychainServiceName is required and names the Keychain entry holding a 1Password service-account token; desktop approval is used only when that entry is absent. Session stays in memory. Does not alter library records.",
      inputSchema: {
        onePasswordItemId: z.string().regex(/^[a-z0-9]{26}$/),
        onePasswordVaultId: z.string().regex(/^[a-z0-9]{26}$/),
        keychainServiceName: z.string().min(1).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ onePasswordItemId, onePasswordVaultId, keychainServiceName }) =>
      withSession(() => {
        doiImporter.clearPlans();
        organization.clear();
        attachments.clear();
        saves.clear();
        manualRecords.clear();
        readingPlans.clear();
        smartPlans.clear();
        tagManagement.clear();
        listManagement.clear();
        smartManagement.clear();
        paperManagement.clear();
        libraryManagement.clear();
        crossLibraryCopies.clear();
        return readcube.connect(onePasswordItemId, onePasswordVaultId, keychainServiceName);
      }),
  );

  server.registerTool(
    "preview_doi_import",
    {
      description:
        "Preview exact normalized DOI imports after a complete scan of the selected library. No writes. Fails when the explicit scan budget cannot cover the whole library. DOI syntax does not prove resolution. Approval is required before confirming the returned process-local token.",
      inputSchema: {
        libraryId: sourceId,
        dois: z.array(z.string()).min(1).max(100),
        pageSize: scanSchema.pageSize,
        maxPages: scanSchema.maxPages,
      },
      annotations: readAnnotations,
    },
    async ({ libraryId, dois, pageSize, maxPages }) =>
      withSession(() => doiImporter.preview(libraryId, dois, { pageSize, maxPages })),
  );

  server.registerTool(
    "confirm_doi_import",
    {
      description:
        "Import an explicitly approved preview token, rechecking all library records before each create, then reading the exact attempted record once. Transport/HTTP/schema failures can recover only through active exact-ID/library/DOI readback; receipts retain the sanitized write failure. Explicit merged/unsaved/response-identity conflicts remain uncertain. Stops remaining creates after any failed write response or uncertain readback; never retries POST. No merges, list edits or file downloads. Repeated tokens return their original receipt; preserve receipts across process restarts.",
      inputSchema: { planToken: z.string().uuid(), approved: z.literal(true) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ planToken, approved }) => withSession(() => doiImporter.confirm(planToken, approved)),
  );

  server.registerTool(
    "preview_recommendations",
    {
      description:
        "Read-only preview of supplied email/RSS/scite/web candidate observations against one explicit interest list. Two complete library scans check identifier and membership stability; pageSize/maxPages apply per scan. Keeps candidate and trigger DOI distinct, preserves every source reason, and retains unresolved items. Saved is not liked/read; trigger-list matches are context, not a relevance score. Does not fetch sources, import, rank, sync, or schedule anything.",
      inputSchema: {
        libraryId: sourceId,
        interestListId: sourceId,
        candidates: z.array(candidateSchema).min(1).max(500),
        pageSize: scanSchema.pageSize,
        maxPages: scanSchema.maxPages,
      },
      annotations: readAnnotations,
    },
    async (input) => withSession(() => previewCurrentRecommendations(readcube, input)),
  );

  server.registerTool(
    "disconnect_readcube",
    {
      description:
        "Clear the MCP's in-memory ReadCube session and search cursors. Does not log other devices out or revoke the server-side session.",
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async () =>
      withSession(() => {
        doiImporter.clearPlans();
        organization.clear();
        attachments.clear();
        saves.clear();
        manualRecords.clear();
        readingPlans.clear();
        smartPlans.clear();
        tagManagement.clear();
        listManagement.clear();
        smartManagement.clear();
        paperManagement.clear();
        libraryManagement.clear();
        crossLibraryCopies.clear();
        return readcube.disconnect();
      }),
  );

  server.registerTool(
    "preview_manual_record",
    {
      description:
        "Preview a DOI-less record with explicit title, authors, year, journal and date after a complete current-library duplicate scan. Missing fields use explicit empty strings/arrays. No identifier resolution, fuzzy adoption, merging, files or library writes. Review inspected source identity first.",
      inputSchema: {
        libraryId: sourceId,
        record: manualRecordSchema,
        pageSize: scanSchema.pageSize,
        maxPages: scanSchema.maxPages,
      },
      annotations: readAnnotations,
    },
    async ({ libraryId, record, pageSize, maxPages }) =>
      withSession(() => manualRecords.preview(libraryId, record, { pageSize, maxPages })),
  );

  server.registerTool(
    "confirm_manual_record",
    {
      description:
        "Create one approved manual record after repeating the complete duplicate scan. Verifies exact attempted ID, metadata and absence of identifiers/files/lists. Never repeats creation; contradictory acknowledgements stay uncertain. Retain the receipt for read-only reconciliation after restart.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("apply") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ planToken, confirmation }) => withSession(() => manualRecords.confirm(planToken, confirmation)),
  );

  server.registerTool(
    "reconcile_manual_record_receipt",
    {
      description:
        "Compare a saved manual-create receipt with its exact current record, without replaying creation or overriding contradictory acknowledgement evidence.",
      inputSchema: { receipt: z.record(z.string(), z.unknown()) },
      annotations: readAnnotations,
    },
    async ({ receipt }) => withSession(() => reconcileManualRecordReceipt(readcube, receipt)),
  );

  server.registerTool(
    "inspect_document_input",
    {
      description:
        "Inspect an explicit DOI, public HTML URL or local PDF for candidate identifiers, title/authors and version evidence. Exact origins and all budgets are required. Local PDF extraction uses an explicit installed pdftotext. Conflicts, references, access failures and unresolved identity remain visible. No import, attachment, OCR or external model.",
      inputSchema: { input: inspectDocumentInputSchema },
      annotations: readAnnotations,
    },
    async ({ input }) => withSession(() => sourceInspector.inspect(input)),
  );

  server.registerTool(
    "discover_document_sources",
    {
      description:
        "Inspect listed public publisher/repository HTML pages for primary and PDF/non-PDF supplemental links. Conflicting roles remain unknown; redacted or unsafe links make the usable inventory incomplete. Exact origins and budgets required. Never establishes exhaustive publisher coverage or supplement absence; no library writes or access bypass.",
      inputSchema: discoverDocumentSourcesSchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => sourceInspector.discover(input)),
  );

  server.registerTool(
    "resolve_document_input",
    {
      description:
        "Normalize an explicit DOI or a caller-identified URL/local file. Does not fetch sources, extract a DOI, prove identity, or create a record; unresolved identity needs inspected evidence before a save preview.",
      inputSchema: {
        input: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("doi"), doi: z.string().min(1) }).strict(),
          z.object({ kind: z.literal("url"), url: z.string().url(), expectedDoi: z.string().min(1) }).strict(),
          z.object({ kind: z.literal("local-file"), path: z.string().min(1), expectedDoi: z.string().min(1) }).strict(),
        ]),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ input }) => withSession(() => resolveDocumentInput(input)),
  );

  server.registerTool(
    "preview_document_acquisition",
    {
      description:
        "Preview one explicitly inspected public HTTPS document download to a NEW local path. Requires exact approved redirect origins, limits, DOI or explicit DOI-less title identity/version evidence and scoped supplement coverage. No download or library writes. No institutional authentication or exhaustive supplement claim.",
      inputSchema: acquisitionInputSchema.shape,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => withSession(() => acquisitions.preview(input)),
  );

  server.registerTool(
    "confirm_document_acquisition",
    {
      description:
        "Download an approved source once with pinned public DNS, bounded redirects/bytes, structural file validation and optional independent checksum. Publishes a private non-overwriting local file, not a ReadCube attachment. Cached receipts prevent token replay; failed downloads require a fresh preview.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("download") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ planToken, confirmation }) => withSession(() => acquisitions.confirm(planToken, confirmation)),
  );

  server.registerTool(
    "preview_document_attachment",
    {
      description:
        "Preview attaching one inspected local file to an exact record by DOI or explicit DOI-less title evidence. Binds local bytes, current descriptors and primary identity. Uploads accept only the live-verified ReadCube S3 bucket. Existing same-hash files are verified without reupload; primary replacement must be explicit.",
      inputSchema: attachmentInputSchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => attachments.preview(input)),
  );

  server.registerTool(
    "confirm_document_attachment",
    {
      description:
        "Apply an explicitly approved attachment preview once. Verify exact saved descriptors, roles and redownloaded bytes. Never repeat uncertain initiation or upload; no deletion/rollback. Check blocked/pending/outcome-unknown receipts. Unknown upload destinations fail closed and receive no session credentials.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("attach") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ planToken, confirmation }) => withSession(() => attachments.confirm(planToken, confirmation)),
  );

  server.registerTool(
    "resume_document_attachment",
    {
      description:
        "Explicitly resume a retained attachment receipt: read known pending upload once and finalize only its exact completed hash. May finalize/promote approved work, so this is not read-only. Never retransmits bytes or repeats an uncertain initiation/finalization. Restarted processes require manual exact-state reconciliation.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("resume") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ planToken, confirmation }) => withSession(() => attachments.reconcile(planToken, confirmation)),
  );

  server.registerTool(
    "restore_pending_attachment",
    {
      description:
        "Read-only recovery of a known pending upload after a process restart. Requires its original full preview, pending receipt and exact pre-upload get_paper snapshot. Revalidates local bytes, unchanged current record, original upload ID and current server status before restoring the original plan token. Never creates a record, initiates an upload, retransmits bytes or finalizes. Unknown/failed receipts and changed state stay blocked. A separately checkpointed resume is still required.",
      inputSchema: pendingAttachmentRecoverySchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => attachments.restorePending(input)),
  );

  server.registerTool(
    "preview_paper_save",
    {
      description:
        "Preview existing-record or DOI import plus explicitly selected local files and additive list/tags as one approved scope. Discovery/download happen first. Preserves versions, local hashes, source coverage and current-record preconditions. No writes. An unavailable primary can be explicit record-only partial work; disabled upload blocks file-bearing saves before import.",
      inputSchema: saveInputSchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => saves.preview(input)),
  );

  server.registerTool(
    "confirm_paper_save",
    {
      description:
        "Apply one explicitly approved combined save. Reuses guarded DOI import, attachment and organization operations, retaining nested per-step receipts. Never merges/deletes/rolls back or silently adopts concurrent changes. Partial/unavailable and uncertain outcomes are not complete success; preserve receipt before disconnect.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("save") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ planToken, confirmation }) => withSession(() => saves.confirm(planToken, confirmation)),
  );

  server.registerTool(
    "resume_paper_save",
    {
      description:
        "Explicitly resume retained unfinished file steps in the same process after inspecting their receipt. Reconciles known upload state without duplicate record/byte submission; uncertain import or organization steps require manual reconciliation. Terminal verified/partial receipts are returned unchanged.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("resume") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ planToken, confirmation }) => withSession(() => saves.resume(planToken, confirmation)),
  );

  server.registerTool(
    "preview_organization_change",
    {
      description:
        "Preview one explicit list create/rename/reparent, selected membership/tag change, rating, or evidence-backed bibliographic metadata repair. Date changes require matching year; empty strings explicitly clear supported fields. Moves verify destination before source removal; unrelated state is preserved. No deletion, DOI replacement or arbitrary custom fields. Membership comes from paper.list_ids, not shallow item_ids.",
      inputSchema: { libraryId: sourceId, action: organizationActionSchema },
      annotations: readAnnotations,
    },
    async ({ libraryId, action }) => withSession(() => organization.preview(libraryId, action)),
  );

  server.registerTool(
    "confirm_organization_change",
    {
      description:
        "Apply an approved organization preview token once. Recheck preview state and verify exact resulting fields plus preserved projected metadata. Lost responses are reconciled by a read; list creation requires exact returned ID. Consumed tokens return cached receipts without dispatch. Uncertain targets stay blocked. Preserve receipts across restart. No deletion or automatic rollback.",
      inputSchema: { planToken: z.string().uuid(), confirmation: z.literal("apply") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ planToken, confirmation }) => withSession(() => organization.confirm(planToken, confirmation)),
  );

  server.registerTool(
    "reconcile_organization_receipt",
    {
      description:
        "Read-only comparison of a saved organization receipt with exact current targets, including after restart. Reports matching approved/before, partial/changed or unavailable records separately. Never repeats writes, reactivates plans, rolls back or infers ownership from list names. Preserve the original receipt and obtain a fresh approval for any further changes.",
      inputSchema: { receipt: z.record(z.string(), z.unknown()) },
      annotations: readAnnotations,
    },
    async ({ receipt }) => withSession(() => reconcileOrganizationReceipt(readcube, receipt)),
  );

  server.registerTool(
    "export_list_bibliography",
    {
      description:
        "Export one selected list as BibTeX, RIS, CSL JSON or a plain paper list into a NEW absolute directory. Two complete current-library scans establish stable membership and metadata; never use shallow list.item_ids. Private bibliography/manifest files are read back and hashed. Preserves DOI-less/duplicate-DOI record identities and reports missing metadata. No library changes or overwrites; inspect partial status and manifest warnings.",
      inputSchema: bibliographyInputSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (input) => withSession(() => exportListBibliography(readcube, input)),
  );

  server.registerTool(
    "get_browser_selection_reader",
    {
      description:
        "Return a reusable read-only DOM callback for host browser tools to capture ReadCube selection. This tool does NOT access tabs. Choose the exact browser/tab first; never substitute a desktop selection. Run the callback only through the host's supported read-only browser evaluate API, then validate its snapshot with get_selected_papers.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            expression: browserSelectionCaptureExpression,
            metadata: ["browserId", "tabId", "libraryId", "observedAt"],
            source: "host-browser-dom",
            browserAccessPerformed: false,
            instructions:
              "Pass explicit browserId, tabId, libraryId and current ISO observedAt as the callback argument. The callback reads the actual page URL. Inspect capture issues and validate the snapshot. Multiple plausible ReadCube tabs require user choice; never pick the first tab. Do not click, scroll, reload, change selection, read hidden application state or extract credentials to fill gaps.",
          }),
        },
      ],
    }),
  );

  server.registerTool(
    "get_selected_papers",
    {
      description:
        "Validate caller-supplied ReadCube browser selection evidence, preserving row order and exact browser/tab/library provenance. Does not read the browser or resolve current record identities. Inspect complete and issues; count mismatch, unknown count or unsupported layout cannot authorize downstream all-selected operations.",
      inputSchema: { snapshot: selectionSnapshotSchema },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ snapshot }) => withSession(() => getSelectedPapers(snapshot)),
  );

  server.registerTool(
    "resolve_selected_papers",
    {
      description:
        "Resolve a complete explicit browser selection snapshot to current ReadCube records, preserving order and separate duplicate record identities. Ambiguous, missing, conflicting or unstable evidence is not silently guessed. Supplies reusable paper IDs/metadata for other workflows; performs no library changes.",
      inputSchema: resolveSelectionSchema.shape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (input) => withSession(() => resolveSelectedPapers(readcube, input)),
  );

  server.registerTool(
    "format_paper_links",
    {
      description:
        "Format any explicit ordered paper set as plain-text title, newline, DOI URL, with a blank line between papers. Reports missing/invalid fields and normalization; does not resolve metadata, send messages, copy to clipboard or save files.",
      inputSchema: formatPaperLinksSchema.shape,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => withSession(() => formatPaperLinks(input)),
  );

  server.registerTool(
    "list_libraries",
    {
      description:
        "List the current authenticated ReadCube personal/shared libraries. A null source name is preserved; never select the first library implicitly.",
      inputSchema: {},
      annotations: readAnnotations,
    },
    async () => withSession(() => readcube.listLibraries()),
  );

  server.registerTool(
    "list_lists",
    {
      description:
        "Read active list metadata within one explicit ReadCube library. item_ids may be empty even for populated lists; use current paper.list_ids to verify selected membership or a complete paper scan to enumerate all members.",
      inputSchema: { libraryId: sourceId },
      annotations: readAnnotations,
    },
    async ({ libraryId }) => withSession(() => readcube.listLists(libraryId)),
  );

  server.registerTool(
    "list_papers",
    {
      description:
        "Read bounded pages of current paper metadata from one library. Pass cursor=null to start and explicit pageSize/maxPages. complete=false means partial; continue with nextCursor and the same library/pageSize. Cursor is single-use and process-local. No absence claims from partial results.",
      inputSchema: scanSchema,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => readcube.search({ ...input, query: null, field: "title" })),
  );

  server.registerTool(
    "search_papers",
    {
      description:
        "Search a current library by title/author substring or exact normalized DOI. Scans live metadata in bounded pages, retaining separate records for duplicate DOIs. Pass cursor=null initially; continue a partial scan with the same query, field, library and pageSize. Returned papers are matches from this call, not previous pages. complete must be true before claiming absence.",
      inputSchema: { ...scanSchema, query: z.string().min(1).max(1000), field: z.enum(["title", "doi", "authors"]) },
      annotations: readAnnotations,
    },
    async (input) => withSession(() => readcube.search(input)),
  );

  server.registerTool(
    "search_library",
    {
      description:
        "Combine list/tag/author/year/journal/rating/read-state and file/PDF/annotation filters. AND across filters and every supplied list/tag. Two bounded full-record scans must agree; no per-paper fetch loop. Explicit page/result limits, missing metadata and partial results remain visible. Unknown is not false; incomplete results cannot prove absence.",
      inputSchema: librarySearchSchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => searchLibrary(readcube, input)),
  );

  server.registerTool(
    "build_local_text_index",
    {
      description:
        "Build a private local lexical PDF/record-note index from an explicit current scoped snapshot and verified local files. Requires a NEW absolute destination, explicit installed pdftotext path and byte/page limits. No downloads, external models, OCR, annotation extraction or library writes. Caller snapshot freshness is not independently verified. Reports missing, invalid and textless sources rather than claiming full coverage; earlier generations are retained.",
      inputSchema: buildTextIndexSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (input) => withSession(() => buildTextIndex(input)),
  );

  server.registerTool(
    "search_local_text_index",
    {
      description:
        "Search a selected private local index by phrase or all terms within a page/note. Requires a fresh explicitly supplied current scoped snapshot and byte/result/passage limits. Verifies local source identities, suppresses stale/removed files and notes, and returns record/hash/page passages with coverage. Lexical only, not semantic retrieval; incomplete coverage cannot prove absence. No library or local writes.",
      inputSchema: searchTextIndexSchema.shape,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => withSession(() => searchTextIndex(input)),
  );

  server.registerTool(
    "build_current_text_index",
    {
      description:
        "Build a private local PDF/record-note index from two current service reads of explicit selected records and verified local PDF bindings. Requires a NEW directory, explicit installed pdftotext and limits. No automatic downloads, OCR, external models or library writes. Reports unknown/missing/textless sources; never implies whole-library coverage.",
      inputSchema: buildCurrentTextIndexSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (input) => withSession(() => buildCurrentTextIndex(readcube, input)),
  );

  server.registerTool(
    "search_current_text_index",
    {
      description:
        "Search private indexed PDF pages and record notes by phrase/all terms after two fresh service reads of explicit selected records. Verifies bound local bytes and suppresses stale/removed sources. Returns record/hash/page passages and coverage. Lexical only; incomplete coverage cannot prove absence.",
      inputSchema: searchCurrentTextIndexSchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => searchCurrentTextIndex(readcube, input)),
  );

  server.registerTool(
    "search_current_concept_index",
    {
      description:
        "Search an explicit private index using caller-supplied concept phrase alternatives: OR within each concept, AND across concepts on a page/note. Fresh current-service scope and local-byte checks apply. Evidence-backed lexical expansion, not embedding/semantic search or inferred synonyms; no model calls or library writes.",
      inputSchema: searchCurrentConceptIndexSchema.shape,
      annotations: readAnnotations,
    },
    async (input) => withSession(() => searchCurrentConceptIndex(readcube, input)),
  );

  server.registerTool(
    "get_paper",
    {
      description:
        "Read one current paper's bibliographic fields, identifiers, available user metadata, list memberships, and file descriptors. Missing fields stay missing. Omits account ownership metadata, signed URLs and credentials. Use get_annotations for annotation bodies.",
      inputSchema: { libraryId: sourceId, paperId: sourceId },
      annotations: readAnnotations,
    },
    async ({ libraryId, paperId }) => withSession(() => readcube.getPaper(libraryId, paperId)),
  );

  server.registerTool(
    "list_documents",
    {
      description:
        "List files attached to one current paper, preserving names, sizes, hashes and file types. Primary identity comes from the record's primary hash; article/supplement role comes from file.type. Missing roles remain unknown, never inferred from extension or order. Does not discover unattached publisher files.",
      inputSchema: { libraryId: sourceId, paperId: sourceId },
      annotations: readAnnotations,
    },
    async ({ libraryId, paperId }) => withSession(() => readcube.listDocuments(libraryId, paperId)),
  );

  server.registerTool(
    "get_annotations",
    {
      description:
        "Read highlights, notes and freehand geometry for one current paper. Pass fileSha256=null for all files, including unlinked annotations, or an attached file's hash to filter. Supply maxAnnotations explicitly; complete=false means output was truncated, not that annotations are absent. Preserves raw source page/geometry values and excludes account ownership metadata. Does not render an annotated PDF or modify the library.",
      inputSchema: {
        libraryId: sourceId,
        paperId: sourceId,
        fileSha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/i)
          .nullable(),
        maxAnnotations: z.number().int().min(1).max(5000),
      },
      annotations: readAnnotations,
    },
    async ({ libraryId, paperId, fileSha256, maxAnnotations }) =>
      withSession(() => readcube.getAnnotations(libraryId, paperId, fileSha256, maxAnnotations)),
  );

  server.registerTool(
    "download_document",
    {
      description:
        "Download one original file selected by SHA-256 from get_paper into an explicit absolute local path. Requires an existing destination directory and explicit maximum bytes; never overwrites. Verifies against ReadCube's exact size and checksum before publishing the file. Signed URLs and session cookies are never returned. PDF parsing/identity checking remains separate; use export_paper_bundle for supported annotated copies.",
      inputSchema: {
        libraryId: sourceId,
        paperId: sourceId,
        fileSha256: z.string().regex(/^[a-f0-9]{64}$/i),
        destination: z.string().min(1),
        maxBytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ libraryId, paperId, fileSha256, destination, maxBytes }) =>
      withSession(() => readcube.download(libraryId, paperId, fileSha256, destination, maxBytes)),
  );

  server.registerTool(
    "export_paper_bundle",
    {
      description:
        "Export all attached files for one paper, metadata, annotation JSON/text, and optionally annotated PDF copies to a NEW absolute directory. Never overwrites or changes the library. Supply explicit per-file/total download byte limits and annotation limit. Rendering uses normalized yellow highlights/red ink, not exact source styling, and only verified geometry. Unsupported marks and any failures produce status=partial with reasons in manifest.json; never call such a bundle complete. Original bytes and exported checksums are verified. Scope excludes unattached publisher files and extracted figures.",
      inputSchema: {
        libraryId: sourceId,
        paperId: sourceId,
        destination: z.string().min(1),
        maxFileBytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
        maxTotalDownloadBytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
        maxAnnotations: z.number().int().min(1).max(5000),
        includeAnnotatedPdfs: z.boolean(),
        renderStyle: z.literal(RENDER_STYLE),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (input) => withSession(() => exportPaperBundle(readcube, input)),
  );

  return server;
}
