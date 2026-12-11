import { randomUUID } from "node:crypto";
import { sourceProvenance } from "./source-provenance.js";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  AttachmentPlans,
  attachmentHasPrimary,
  attachmentIdentityMatches,
  inspectAttachmentFile,
  validateAttachmentInput,
  type AttachmentReceipt,
  type AttachmentSource,
  type AttachmentPaper,
} from "./attachment.js";
import { attachmentInputSchema } from "./attachment-schema.js";
import { normalizeDoi } from "./doi.js";
import type { DoiImporter } from "./import.js";
import type { OrganizationPlans, OrganizationSource } from "./organization.js";
import { ReadCubeError } from "./readcube.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const saveInputSchema = z
  .object({
    libraryId: id,
    record: z.union([
      z.object({ kind: z.literal("existing"), paperId: id, doi: z.string().min(1) }).strict(),
      z
        .object({ kind: z.literal("existing"), paperId: id, doi: z.null(), title: z.string().trim().min(1).max(2000) })
        .strict(),
      z
        .object({
          kind: z.literal("doi"),
          doi: z.string().min(1),
          pageSize: z.number().int().min(1).max(100),
          maxPages: z.number().int().min(1).max(50),
        })
        .strict(),
    ]),
    files: z.array(attachmentInputSchema.omit({ libraryId: true, paperId: true })).max(20),
    primaryAvailability: z
      .object({
        status: z.enum(["selected", "unavailable", "not-requested"]),
        evidence: z.string().trim().min(1).max(2000).nullable(),
      })
      .strict(),
    organization: z
      .object({ listId: id.nullable(), tags: z.array(z.string().trim().min(1).max(200)).max(100) })
      .strict(),
    sourceCoverage: z
      .object({
        checkedSources: z
          .array(
            z
              .object({
                url: z.string().url(),
                status: z.enum(["checked", "inaccessible", "failed"]),
                evidence: z.string().trim().min(1).max(2000),
              })
              .strict(),
          )
          .max(50),
        supplements: z.enum(["not-checked", "listed-sources-only", "incomplete"]),
      })
      .strict(),
  })
  .strict();
type SaveInput = z.infer<typeof saveInputSchema>;
type SaveReceipt = {
  planToken: string;
  libraryId: string;
  doi: string | null;
  paperId: string | null;
  importReceipt: Awaited<ReturnType<DoiImporter["confirm"]>> | null;
  status: "blocked" | "pending" | "partial" | "verified" | "outcome-unknown";
  reason: string | null;
  files: AttachmentReceipt[];
  requestedFiles: { fileName: string; sha256: string; bytes: number; role: string; version: string }[];
  requestedOrganization: SaveInput["organization"];
  primaryAvailability: SaveInput["primaryAvailability"];
  organization: Awaited<ReturnType<OrganizationPlans["confirm"]>>[];
  sourceCoverage: SaveInput["sourceCoverage"];
  exhaustivePublisherCoverage: false;
  rollbackDeletionPerformed: false;
  retryAllowed: false;
};
type Plan = {
  input: SaveInput;
  generation: number;
  doi: string | null;
  paperId: string | null;
  beforePaper: AttachmentPaper | null;
  expectedPaper: AttachmentPaper | null;
  beforeList: Omit<Awaited<ReturnType<OrganizationSource["listLists"]>>[number], "item_ids"> | null;
  importToken: string | null;
  locals: { bytes: number; sha256: string; pages: number | null }[];
  attachmentTokens: string[];
  receipt: SaveReceipt | null;
  blockedReason: string | null;
  busy: boolean;
  orgStarted: boolean;
};
const failure = (error: unknown) => (error instanceof ReadCubeError ? error.code : "save_workflow_failed");

/** Explicit coordinator over reusable DOI, local-file, attachment and additive
 * organization workflows. Acquisition/discovery happens before this preview.
 * Partial saves retain their exact record/file tokens; no automatic rollback. */
export class PaperSavePlans {
  #plans = new Map<string, Plan>();
  constructor(
    private readonly source: AttachmentSource & Pick<OrganizationSource, "listLists">,
    private readonly importer: Pick<DoiImporter, "preview" | "confirm">,
    private readonly attachments: AttachmentPlans,
    private readonly organization: Pick<OrganizationPlans, "preview" | "confirm">,
  ) {}
  clear() {
    this.#plans.clear();
  }
  async preview(value: SaveInput) {
    const parsed = saveInputSchema.safeParse(value);
    if (!parsed.success) throw new ReadCubeError("invalid_save_input");
    const input = parsed.data;
    const doi = input.record.doi === null ? null : normalizeDoi(input.record.doi).normalized;
    if (input.record.doi !== null && doi === null) throw new ReadCubeError("save_invalid_doi");
    const identity =
      input.record.doi === null
        ? {
            doi: null,
            title: input.record.title,
            evidence: "Explicit selected record identity",
            confirmed: true as const,
          }
        : { doi: doi!, evidence: "Explicit selected record identity", confirmed: true as const };
    const safeProvenance = (value: string) => {
      const url = new URL(value);
      if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash)
        throw new ReadCubeError("save_invalid_provenance_url");
      return sourceProvenance(url).url;
    };
    for (const file of input.files) if (file.sourceUrl !== null) file.sourceUrl = safeProvenance(file.sourceUrl);
    for (const row of input.sourceCoverage.checkedSources) row.url = safeProvenance(row.url);
    if (
      input.files.some((file) =>
        doi === null
          ? file.identity.doi !== null ||
            !("title" in identity) ||
            file.identity.title.trim().replace(/\s+/g, " ").toLowerCase() !==
              identity.title.trim().replace(/\s+/g, " ").toLowerCase()
          : file.identity.doi === null || normalizeDoi(file.identity.doi).normalized !== doi,
      )
    )
      throw new ReadCubeError("save_file_record_doi_mismatch");
    if (
      input.sourceCoverage.supplements === "listed-sources-only" &&
      (!input.sourceCoverage.checkedSources.length ||
        input.sourceCoverage.checkedSources.some((row) => row.status !== "checked"))
    )
      throw new ReadCubeError("save_incomplete_source_coverage");
    if (input.files.filter((file) => file.role === "primary").length > 1)
      throw new ReadCubeError("save_multiple_primary_files");
    if (
      (input.primaryAvailability.status === "selected") !== input.files.some((file) => file.role === "primary") ||
      (input.primaryAvailability.status === "unavailable" && input.primaryAvailability.evidence === null) ||
      (!input.files.length && input.primaryAvailability.evidence === null)
    )
      throw new ReadCubeError("save_explicit_primary_availability_required");
    const generation = this.source.sessionGeneration;
    let paperId: string | null = input.record.kind === "existing" ? input.record.paperId : null;
    let beforePaper: AttachmentPaper | null = null;
    let importToken: string | null = null;
    if (input.record.kind === "doi") {
      const recordPlan = await this.importer.preview(input.libraryId, [doi!], {
        pageSize: input.record.pageSize,
        maxPages: input.record.maxPages,
      });
      const candidate = recordPlan.candidates[0]!;
      if (candidate.uncertain || candidate.existingPaperIds.length > 1)
        throw new ReadCubeError("save_record_requires_identity_selection_or_reconciliation");
      importToken = recordPlan.planToken;
      paperId = candidate.existingPaperIds[0] ?? null;
    }
    if (paperId !== null) {
      const paper = await this.source.getPaper(input.libraryId, paperId);
      if (
        paper.id !== paperId ||
        paper.collection_id !== input.libraryId ||
        paper.deleted ||
        !attachmentIdentityMatches(identity, paper)
      )
        throw new ReadCubeError("save_record_identity_mismatch");
      beforePaper = structuredClone(paper);
    }
    let beforeList: Plan["beforeList"] = null;
    if (input.organization.listId !== null) {
      const list = (await this.source.listLists(input.libraryId)).find(
        (list) => list.id === input.organization.listId && list.collection_id === input.libraryId && !list.deleted,
      );
      if (!list) throw new ReadCubeError("save_destination_list_not_found");
      const { item_ids: _shallow, ...metadata } = list;
      beforeList = structuredClone(metadata);
    }
    const locals: Plan["locals"] = [];
    for (const file of input.files) {
      const attachment = validateAttachmentInput({
        ...file,
        libraryId: input.libraryId,
        paperId: paperId ?? "pending-record",
      });
      locals.push((await inspectAttachmentFile(attachment)).local);
    }
    if (new Set(locals.map((local) => local.sha256)).size !== locals.length)
      throw new ReadCubeError("save_duplicate_file_hashes");
    const needsPrimaryFirst =
      !attachmentHasPrimary(beforePaper) && input.files.some((file) => file.role === "supplement");
    if (needsPrimaryFirst && input.files[0]?.role !== "primary")
      throw new ReadCubeError("save_supplements_require_verified_primary_first");
    let blockedReason: string | null = null;
    const attachmentPreviews = [];
    try {
      if (paperId !== null) {
        for (const file of input.files) {
          // A later supplement is conditional on the explicitly first primary
          // being verified. Never fabricate a primary in the current snapshot.
          if (needsPrimaryFirst && file.role === "supplement") continue;
          const preview = await this.attachments.preview({ ...file, libraryId: input.libraryId, paperId });
          attachmentPreviews.push(preview);
          if (preview.blockedReason !== null) blockedReason = preview.blockedReason;
        }
      } else if (input.files.length && !this.source.attachmentUploadCapability().enabled)
        blockedReason = this.source.attachmentUploadCapability().reason;
      if (generation !== this.source.sessionGeneration) throw new ReadCubeError("save_session_changed");
      if (this.#plans.size >= 20) throw new ReadCubeError("save_plan_capacity");
      // Keep the first exact preview token. Later files receive fresh previews
      // only after earlier verified, explicitly approved file changes. Dispose
      // advisory later previews so a 20-file save does not exhaust token capacity.
      for (let index = 1; index < attachmentPreviews.length; index++)
        this.attachments.discardPreview(attachmentPreviews[index]!.planToken);
      if (blockedReason !== null && attachmentPreviews[0])
        this.attachments.discardPreview(attachmentPreviews[0].planToken);
      const attachmentTokens = blockedReason === null && attachmentPreviews[0] ? [attachmentPreviews[0].planToken] : [];
      const planToken = randomUUID();
      this.#plans.set(planToken, {
        input: structuredClone(input),
        generation,
        doi,
        paperId,
        beforePaper,
        expectedPaper: structuredClone(beforePaper),
        beforeList,
        importToken,
        locals,
        attachmentTokens,
        receipt: null,
        blockedReason,
        busy: false,
        orgStarted: false,
      });
      return {
        planToken,
        libraryId: input.libraryId,
        doi,
        existingPaperId: paperId,
        createsRecord: paperId === null,
        files: input.files.map((file, index) => ({ ...file, ...locals[index] })),
        attachmentPreviews,
        organization: input.organization,
        primaryAvailability: input.primaryAvailability,
        sourceCoverage: input.sourceCoverage,
        blockedReason,
        requiresConfirmation: true,
        boundary:
          "Downloaded/supplied local files with explicit inspected identity/version evidence. Source discovery and acquisition are separate; supplements cover only stated sources. No deletion/rollback; uncertain steps require reconciliation.",
      };
    } catch (error) {
      for (const preview of attachmentPreviews) this.attachments.discardPreview(preview.planToken);
      throw error;
    }
  }
  #plan(token: string) {
    const plan = this.#plans.get(token);
    if (!plan) throw new ReadCubeError("save_plan_unavailable");
    if (plan.generation !== this.source.sessionGeneration) throw new ReadCubeError("save_session_changed");
    return plan;
  }
  async confirm(token: string, confirmation: "save") {
    if (confirmation !== "save") throw new ReadCubeError("save_confirmation_required");
    const plan = this.#plan(token);
    if (plan.receipt) return structuredClone(plan.receipt);
    return this.#execute(token, plan, false);
  }
  async resume(token: string, confirmation: "resume") {
    if (confirmation !== "resume") throw new ReadCubeError("save_confirmation_required");
    const plan = this.#plan(token);
    if (!plan.receipt || plan.receipt.status === "blocked") throw new ReadCubeError("save_not_dispatched");
    if (plan.receipt.status === "verified" || plan.receipt.status === "partial") return structuredClone(plan.receipt);
    return this.#execute(token, plan, true);
  }
  async #execute(token: string, plan: Plan, resume: boolean): Promise<SaveReceipt> {
    if (plan.busy) throw new ReadCubeError("save_in_progress");
    plan.busy = true;
    const receipt: SaveReceipt = plan.receipt ?? {
      planToken: token,
      libraryId: plan.input.libraryId,
      doi: plan.doi,
      paperId: plan.paperId,
      importReceipt: null,
      status: "pending",
      reason: null,
      files: [],
      requestedFiles: plan.input.files.map((file, index) => ({
        fileName: file.fileName,
        sha256: plan.locals[index]!.sha256,
        bytes: plan.locals[index]!.bytes,
        role: file.role,
        version: file.version,
      })),
      requestedOrganization: structuredClone(plan.input.organization),
      primaryAvailability: plan.input.primaryAvailability,
      organization: [],
      sourceCoverage: plan.input.sourceCoverage,
      exhaustivePublisherCoverage: false,
      rollbackDeletionPerformed: false,
      retryAllowed: false,
    };
    plan.receipt = receipt;
    try {
      if (plan.blockedReason !== null) {
        receipt.status = "blocked";
        receipt.reason = plan.blockedReason;
        return structuredClone(receipt);
      }
      // Check every local file again before creating a record or adding anything.
      for (let index = 0; index < plan.input.files.length; index++) {
        const captured = await inspectAttachmentFile({
          ...plan.input.files[index]!,
          libraryId: plan.input.libraryId,
          paperId: plan.paperId ?? "pending-record",
        });
        if (!isDeepStrictEqual(captured.local, plan.locals[index]))
          throw new ReadCubeError("save_source_changed_since_preview");
      }
      this.#plan(token);
      if (
        !resume &&
        plan.beforePaper !== null &&
        !isDeepStrictEqual(await this.source.getPaper(plan.input.libraryId, plan.paperId!), plan.beforePaper)
      )
        throw new ReadCubeError("save_record_changed_since_preview");
      if (plan.paperId === null) {
        if (resume) throw new ReadCubeError("save_uncertain_import_requires_manual_reconciliation");
        receipt.importReceipt = await this.importer.confirm(plan.importToken!, true);
        const outcome = receipt.importReceipt.outcomes[0]!;
        receipt.paperId = outcome.paperIds.length === 1 ? outcome.paperIds[0]! : null;
        if (
          !["imported", "already_present"].includes(outcome.status) ||
          outcome.paperIds.length !== 1 ||
          outcome.writeFailureReason != null
        )
          throw new ReadCubeError("save_import_not_cleanly_verified");
        plan.paperId = outcome.paperIds[0]!;
        receipt.paperId = plan.paperId;
        plan.beforePaper = await this.source.getPaper(plan.input.libraryId, plan.paperId);
        plan.expectedPaper = structuredClone(plan.beforePaper);
      }
      for (let index = 0; index < plan.input.files.length; index++) {
        this.#plan(token);
        if (receipt.files[index]?.status === "verified") continue;
        const current = await this.source.getPaper(plan.input.libraryId, plan.paperId);
        if (!receipt.files[index] && !this.#samePaper(current, plan.expectedPaper!))
          throw new ReadCubeError("save_approved_descriptor_or_record_precondition_changed");
        const expectedPrimary =
          receipt.files.find((file) => file.status === "verified" && file.role === "primary")?.sha256 ??
          plan.beforePaper?.primary_file_hash ??
          null;
        const actualPrimary = current.primary_file_hash ?? null;
        if (
          actualPrimary !== expectedPrimary &&
          !(
            receipt.files[index] &&
            plan.input.files[index]!.role === "primary" &&
            actualPrimary === plan.locals[index]!.sha256
          )
        )
          throw new ReadCubeError("save_unapproved_primary_change");
        const comparable = (paper: AttachmentPaper) => {
          const cloned = structuredClone(paper);
          const { files: _files, primary_file_hash: _primary, primary_file_type: _type, ...metadata } = cloned;
          delete cloned.user_data.modified;
          return metadata;
        };
        if (plan.beforePaper !== null && !isDeepStrictEqual(comparable(current), comparable(plan.beforePaper)))
          throw new ReadCubeError("save_unrelated_record_fields_changed");
        const expectedHashes = new Set([
          ...(plan.beforePaper?.files.map((file) => file.sha256.toLowerCase()) ?? []),
          ...receipt.files.filter((file) => file.status === "verified").map((file) => file.sha256),
        ]);
        const currentHashes = new Set(current.files.map((file) => file.sha256.toLowerCase()));
        // A pending step may already have exactly its own uploaded file. Any
        // other concurrent file cannot be folded into a refreshed approval.
        if (receipt.files[index] && plan.locals[index]) expectedHashes.add(plan.locals[index]!.sha256);
        if (
          current.files.length !== currentHashes.size ||
          [...currentHashes].some((hash) => !expectedHashes.has(hash)) ||
          [...expectedHashes].some((hash) => !currentHashes.has(hash) && hash !== plan.locals[index]?.sha256)
        )
          throw new ReadCubeError("save_unapproved_descriptor_set_change");
        let attachmentToken = plan.attachmentTokens[index];
        if (!attachmentToken) {
          attachmentToken = (
            await this.attachments.preview({
              ...plan.input.files[index]!,
              libraryId: plan.input.libraryId,
              paperId: plan.paperId,
            })
          ).planToken;
          plan.attachmentTokens[index] = attachmentToken;
        }
        const result =
          resume && receipt.files[index]
            ? await this.attachments.reconcile(attachmentToken, "resume")
            : await this.attachments.confirm(attachmentToken, "attach");
        receipt.files[index] = result;
        if (result.status !== "verified") {
          receipt.status = result.status;
          receipt.reason = result.reason;
          return structuredClone(receipt);
        }
        plan.expectedPaper!.files = structuredClone(result.verifiedDescriptors!);
        plan.expectedPaper!.primary_file_hash = result.verifiedPrimaryHash;
        plan.expectedPaper!.primary_file_type = result.verifiedPrimaryType;
        if (result.writeFailureReason !== null) {
          receipt.status = "pending";
          receipt.reason = "recovered_attachment_write_failure; inspect exact receipt before explicit resume";
          return structuredClone(receipt);
        }
      }
      if (plan.orgStarted) throw new ReadCubeError("save_organization_requires_manual_reconciliation");
      if (!this.#samePaper(await this.source.getPaper(plan.input.libraryId, plan.paperId), plan.expectedPaper!))
        throw new ReadCubeError("save_record_changed_before_organization");
      if (plan.beforeList !== null) {
        const list = (await this.source.listLists(plan.input.libraryId)).find(
          (list) => list.id === plan.input.organization.listId,
        );
        if (!list) throw new ReadCubeError("save_destination_list_not_found");
        const { item_ids: _shallow, ...metadata } = list;
        if (!isDeepStrictEqual(metadata, plan.beforeList))
          throw new ReadCubeError("save_destination_list_changed_since_preview");
      }
      plan.orgStarted = true;
      const actions = [
        ...(plan.input.organization.listId === null
          ? []
          : [{ kind: "add-list-items" as const, listId: plan.input.organization.listId, paperIds: [plan.paperId] }]),
        ...(plan.input.organization.tags.length
          ? [{ kind: "add-tags" as const, paperId: plan.paperId, tags: plan.input.organization.tags }]
          : []),
      ];
      for (const action of actions) {
        this.#plan(token);
        const preview = await this.organization.preview(plan.input.libraryId, action);
        if (
          preview.before.papers.length !== 1 ||
          !this.#samePaper(preview.before.papers[0] as unknown as AttachmentPaper, plan.expectedPaper!)
        )
          throw new ReadCubeError("save_record_changed_at_organization_preview");
        if (action.kind === "add-list-items") {
          const list = preview.before.lists?.find((row) => row.id === action.listId);
          if (!list) throw new ReadCubeError("save_destination_list_not_found");
          const { item_ids: _shallow, ...metadata } = list;
          if (!isDeepStrictEqual(metadata, plan.beforeList))
            throw new ReadCubeError("save_destination_list_changed_at_organization_preview");
        }
        const result = await this.organization.confirm(preview.planToken, "apply");
        receipt.organization.push(structuredClone(result));
        if (result.status !== "verified" || result.writeFailureReason !== null) {
          receipt.status = "outcome-unknown";
          receipt.reason = result.reason ?? result.writeFailureReason;
          return structuredClone(receipt);
        }
        const expected = structuredClone(plan.expectedPaper!);
        if (action.kind === "add-list-items") {
          if (!Array.isArray(expected.list_ids)) throw new ReadCubeError("save_membership_projection_unavailable");
          expected.list_ids = [...new Set([...expected.list_ids, action.listId])];
        } else {
          const tags = expected.user_data.tags;
          if (tags !== undefined && tags !== null && !Array.isArray(tags))
            throw new ReadCubeError("save_tags_projection_unavailable");
          expected.user_data.tags = [...new Set([...(Array.isArray(tags) ? tags : []), ...action.tags])];
        }
        if (
          result.after?.papers.length !== 1 ||
          !this.#samePaper(result.after.papers[0] as unknown as AttachmentPaper, expected)
        )
          throw new ReadCubeError("save_unapproved_organization_readback_change");
        plan.expectedPaper = expected;
      }
      receipt.status =
        plan.input.primaryAvailability.status === "unavailable" ||
        plan.input.sourceCoverage.supplements === "incomplete"
          ? "partial"
          : "verified";
      receipt.reason =
        receipt.status === "partial"
          ? "record_and_available_requested_steps_verified; primary_or_source_coverage_explicitly_unavailable"
          : "record_files_roles_download_equivalence_and_requested_organization_verified";
      return structuredClone(receipt);
    } catch (error) {
      receipt.status = "outcome-unknown";
      receipt.reason = failure(error);
      return structuredClone(receipt);
    } finally {
      plan.busy = false;
    }
  }
  #samePaper(a: AttachmentPaper, b: AttachmentPaper) {
    const clean = (paper: AttachmentPaper) => {
      const result = structuredClone(paper);
      delete result.user_data.modified;
      result.primary_file_hash = result.primary_file_hash ?? null;
      result.primary_file_type = result.primary_file_type ?? null;
      result.files.sort((left, right) => left.sha256.localeCompare(right.sha256));
      if (Array.isArray(result.list_ids)) result.list_ids.sort();
      if (Array.isArray(result.user_data.tags)) result.user_data.tags.sort();
      return result;
    };
    return isDeepStrictEqual(clean(a), clean(b));
  }
}
