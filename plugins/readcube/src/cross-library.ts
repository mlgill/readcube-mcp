import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { z } from "zod";
import { DurableJournal } from "./durable-journal.js";
import { normalizeDoi } from "./doi.js";
import { ReadCubeError } from "./readcube.js";
import type { ReadingSnapshot } from "./reading-state.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  hash = z.string().regex(/^[a-f0-9]{64}$/i);
const budgetSchema = z
  .object({ pageSize: z.number().int().min(1).max(100), maxPages: z.number().int().min(1).max(50) })
  .strict();
export const crossLibraryCopyInputSchema = budgetSchema
  .extend({
    sourceLibraryId: id,
    sourcePaperId: id,
    destinationLibraryId: id,
    destinationMembershipPolicy: z.literal("none"),
  })
  .strict()
  .refine(
    (v) => v.sourceLibraryId !== v.destinationLibraryId,
    "Copy requires different source and destination libraries",
  );
export type CrossLibraryCopyInput = z.infer<typeof crossLibraryCopyInputSchema>;
export const crossLibraryContextSchema = z
  .object({
    accountId: id,
    libraryId: id,
    status: z.string(),
    permissions: z.record(z.string(), z.boolean().nullable()),
    shared: z.boolean().nullable().optional(),
  })
  .passthrough();
export type CrossLibraryContext = z.infer<typeof crossLibraryContextSchema>;
export interface CrossLibrarySource {
  readonly sessionGeneration: number;
  getCrossLibraryContext(libraryId: string): Promise<CrossLibraryContext>;
  getReadingSnapshot(libraryId: string, paperId: string): Promise<ReadingSnapshot>;
  scanCrossLibraryPapers(
    libraryId: string,
    budget: z.infer<typeof budgetSchema>,
  ): Promise<{ complete: boolean; papers: Record<string, unknown>[] }>;
  /** Strict single saved, unmerged response. Raw response stays process-local. */
  copyCrossLibraryPaper(
    sourceLibraryId: string,
    paperId: string,
    destinationLibraryId: string,
  ): Promise<{ paperId: string; paper: Record<string, unknown> }>;
}
const fileSchema = z
  .object({
    sha256: hash,
    size: z.number().int().nonnegative(),
    name: z.string().nullish(),
    type: z.string().nullish(),
    file_type: z.string().nullish(),
  })
  .passthrough();
const paperSchema = z
  .object({
    id,
    collection_id: id,
    deleted: z.literal(false),
    article: z.record(z.string(), z.unknown()),
    ext_ids: z.record(z.string(), z.unknown()),
    user_data: z.record(z.string(), z.unknown()),
    files: z.array(fileSchema),
    list_ids: z.array(id),
    primary_file_hash: hash.nullish(),
  })
  .passthrough();
const annotationSchema = z
  .object({ id, item_id: z.string(), type: z.string().min(1), sha256: hash.nullish() })
  .passthrough();
function need(value: unknown, code: string): asserts value {
  if (!value) throw new ReadCubeError(code);
}
function failure(error: unknown) {
  return error instanceof ReadCubeError
    ? error.code
    : error instanceof Error && /^[a-z][a-z_]{1,100}$/.test(error.message)
      ? error.message
      : "cross_library_operation_failed";
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}
const digest = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
function ordered<T>(values: T[]) {
  return [...values].sort((a, b) => JSON.stringify(canonical(a)).localeCompare(JSON.stringify(canonical(b))));
}
function validateRevision(row: Record<string, unknown>) {
  if (Object.hasOwn(row, "seq"))
    need(
      typeof row.seq === "number" && Number.isSafeInteger(row.seq) && row.seq >= 0,
      "cross_library_revision_invalid",
    );
  for (const key of ["created", "modified"])
    if (Object.hasOwn(row, key))
      need(
        row[key] === null ||
          typeof row[key] === "string" ||
          (typeof row[key] === "number" && Number.isFinite(row[key])),
        "cross_library_timestamp_invalid",
      );
}
function validatePaper(value: unknown, libraryId: string, paperId?: string) {
  const parsed = paperSchema.parse(value);
  need(
    parsed.collection_id === libraryId && (paperId === undefined || parsed.id === paperId),
    "cross_library_identity_mismatch",
  );
  need(new Set(parsed.list_ids).size === parsed.list_ids.length, "cross_library_duplicate_membership");
  need(
    new Set(parsed.files.map((f) => f.sha256.toLowerCase())).size === parsed.files.length,
    "cross_library_duplicate_file_identity",
  );
  if (parsed.primary_file_hash != null)
    need(
      parsed.files.some((f) => f.sha256.toLowerCase() === parsed.primary_file_hash!.toLowerCase()),
      "cross_library_primary_file_missing",
    );
  validateRevision(parsed);
  validateRevision(parsed.user_data);
  if (Object.hasOwn(parsed.user_data, "tags") && parsed.user_data.tags !== null)
    z.array(z.string()).parse(parsed.user_data.tags);
  return structuredClone(parsed) as Record<string, unknown>;
}
function validateSnapshot(value: ReadingSnapshot, libraryId: string, paperId: string): ReadingSnapshot {
  const paper = validatePaper(value.paper, libraryId, paperId),
    annotations = z.array(annotationSchema).parse(value.annotations);
  need(
    new Set(annotations.map((a) => a.id)).size === annotations.length,
    "cross_library_duplicate_annotation_identity",
  );
  for (const row of annotations) {
    need(row.item_id === `${libraryId}:${paperId}`, "cross_library_annotation_identity_mismatch");
    validateRevision(row);
    if (row.sha256 != null)
      need(
        (paper.files as z.infer<typeof fileSchema>[]).some((f) => f.sha256.toLowerCase() === row.sha256!.toLowerCase()),
        "cross_library_annotation_file_missing",
      );
  }
  return { paper, annotations: structuredClone(annotations) };
}
function sourceState(value: ReadingSnapshot) {
  const copy = structuredClone(value);
  copy.annotations.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  // Only unordered collections are sorted. No content, identity, or revision is removed.
  copy.paper.files = ordered(copy.paper.files as unknown[]);
  copy.paper.list_ids = [...(copy.paper.list_ids as string[])].sort();
  const user = copy.paper.user_data as Record<string, unknown>;
  if (Array.isArray(user.tags)) user.tags = [...user.tags].sort();
  return copy;
}
function copyPaperContent(value: Record<string, unknown>) {
  const copy = structuredClone(value);
  for (const key of ["id", "collection_id", "seq", "created", "modified"]) delete copy[key];
  // bulk_single wraps item responses with this known discriminator. Other values are not ignored.
  if (copy.type === "item") delete copy.type;
  copy.list_ids = [];
  copy.files = ordered(copy.files as unknown[]);
  const user = copy.user_data as Record<string, unknown>;
  delete user.created;
  delete user.modified;
  if (Array.isArray(user.tags)) user.tags = [...user.tags].sort();
  return copy;
}
function copyAnnotationContent(values: Record<string, unknown>[]) {
  return ordered(
    values.map((row) => {
      const copy = structuredClone(row);
      for (const key of ["id", "item_id", "seq", "created", "modified"]) delete copy[key];
      return copy;
    }),
  );
}
function copyProof(snapshot: ReadingSnapshot) {
  return {
    paperDigest: digest(copyPaperContent(snapshot.paper)),
    annotationsDigest: digest(copyAnnotationContent(snapshot.annotations)),
    fileManifestDigest: digest({
      files: ordered(snapshot.paper.files as unknown[]),
      primary_file_hash: snapshot.paper.primary_file_hash,
      primary_file_type: snapshot.paper.primary_file_type,
    }),
  };
}
const snapshotProofSchema = z.object({ paperDigest: hash, annotationsDigest: hash, fileManifestDigest: hash }).strict();
function inventoryProof(rows: Record<string, unknown>[]) {
  return rows
    .map((row) => ({ paperId: String(row.id), digest: digest(row) }))
    .sort((a, b) => a.paperId.localeCompare(b.paperId));
}
const projectedProofSchema = z.array(z.object({ paperId: id, digest: hash }).strict());
function doi(paper: Record<string, unknown>) {
  const raw = (paper.ext_ids as Record<string, unknown>).doi;
  if (raw == null || raw === "") return null;
  need(typeof raw === "string", "cross_library_doi_invalid");
  const value = normalizeDoi(raw).normalized;
  need(value !== null, "cross_library_doi_invalid");
  return value;
}
function normalizedTitle(paper: Record<string, unknown>) {
  const raw = (paper.article as Record<string, unknown>).title;
  return typeof raw === "string" ? raw.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim() : "";
}
function collisions(source: Record<string, unknown>, rows: Record<string, unknown>[]) {
  const sourceDoi = doi(source),
    title = normalizedTitle(source);
  need(sourceDoi !== null || title.length > 0, "cross_library_duplicate_detection_identity_missing");
  return rows
    .filter(
      (row) => (sourceDoi !== null && doi(row) === sourceDoi) || (title.length > 0 && normalizedTitle(row) === title),
    )
    .map((row) => String(row.id));
}
function matchesProjection(raw: unknown, projection: unknown): boolean {
  if (Array.isArray(projection))
    return (
      Array.isArray(raw) && raw.length === projection.length && projection.every((v, i) => matchesProjection(raw[i], v))
    );
  if (projection !== null && typeof projection === "object")
    return (
      raw !== null &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      Object.entries(projection).every(
        ([key, value]) => Object.hasOwn(raw, key) && matchesProjection((raw as Record<string, unknown>)[key], value),
      )
    );
  return same(raw, projection);
}
type ContextPair = { source: CrossLibraryContext; destination: CrossLibraryContext };
type Plan = {
  input: CrossLibraryCopyInput;
  generation: number;
  context: ContextPair;
  source: ReadingSnapshot;
  destination: Record<string, unknown>[];
};
const intentSchema = z
  .object({
    kind: z.literal("cross-library-copy"),
    planToken: z.string().uuid(),
    accountId: id,
    input: crossLibraryCopyInputSchema,
    sourceDigest: hash,
    copyProof: snapshotProofSchema,
    destinationProof: projectedProofSchema,
    contextDigest: hash,
    scopeKey: z.string(),
    targetKeys: z.array(z.string()),
  })
  .strict();
type Intent = z.infer<typeof intentSchema>;
const acknowledgmentSchema = z
  .object({
    destinationLibraryId: id,
    returnedPaperId: id,
    acknowledgment: z.enum(["received", "accepted", "contradictory"]),
    returnedPaperDigest: hash.optional(),
  })
  .strict();
const acknowledgmentValidationSchema = z
  .object({
    acknowledgment: z.enum(["accepted", "contradictory"]),
    returnedPaperDigest: hash.optional(),
    reason: z.string().nullable(),
  })
  .strict();
export type CrossLibraryCopyReceipt = {
  kind: "cross-library-copy";
  planToken: string;
  accountId: string;
  sourceLibraryId: string;
  sourcePaperId: string;
  destinationLibraryId: string;
  status: "verified" | "outcome-unknown" | "blocked";
  attempted: boolean;
  returnedPaperId: string | null;
  writeFailureReason: string | null;
  verificationFailureReasons: string[];
  sourceUnchanged: boolean | null;
  destinationExistingProjectionPreserved: boolean | null;
  copyContentPreserved: boolean | null;
  annotationContentPreserved: boolean | null;
  fileManifestPreserved: boolean | null;
  candidateIds: string[];
  journalPath: string | null;
  retryAllowed: false;
  sourceRemovalRequested: false;
  requestedDestinationListIds: [];
  observedDestinationListIds: string[] | null;
  preservation: string;
};
const preservation =
  "Copy all returned bibliographic/custom/user content, file descriptors/hash/primary bindings, notes and annotation content/geometry. New record/annotation identities and known server seq/created/modified fields may differ; ownership and unknown fields may not. Source ordinary memberships remain in source; destination starts with none. Existing destination verification covers projected records, not their unreturned fields or annotations. File bytes are not independently downloaded.";

export class CrossLibraryCopyPlans {
  #plans = new Map<string, Plan>();
  #receipts = new Map<string, CrossLibraryCopyReceipt>();
  #busy = new Set<string>();
  #uncertain = new Set<string>();
  constructor(private readonly source: CrossLibrarySource) {}
  clear() {
    this.#plans.clear();
    this.#receipts.clear();
  }
  async #context(input: CrossLibraryCopyInput, requireWrite: boolean) {
    const source = crossLibraryContextSchema.parse(await this.source.getCrossLibraryContext(input.sourceLibraryId)),
      destination = crossLibraryContextSchema.parse(
        await this.source.getCrossLibraryContext(input.destinationLibraryId),
      );
    need(
      source.libraryId === input.sourceLibraryId &&
        destination.libraryId === input.destinationLibraryId &&
        source.accountId === destination.accountId,
      "cross_library_account_or_library_mismatch",
    );
    need(source.status === "active" && destination.status === "active", "cross_library_inactive_library");
    if (requireWrite)
      need(
        source.permissions.can_copy_item === true && destination.permissions.can_create_item === true,
        "cross_library_permission_unverified_or_denied",
      );
    return { source, destination };
  }
  async #sourceSnapshot(input: CrossLibraryCopyInput) {
    return validateSnapshot(
      await this.source.getReadingSnapshot(input.sourceLibraryId, input.sourcePaperId),
      input.sourceLibraryId,
      input.sourcePaperId,
    );
  }
  async #inventory(input: CrossLibraryCopyInput) {
    const scan = async () => {
      const result = await this.source.scanCrossLibraryPapers(input.destinationLibraryId, {
        pageSize: input.pageSize,
        maxPages: input.maxPages,
      });
      need(result.complete === true, "cross_library_destination_incomplete");
      const rows = result.papers.map((p) => validatePaper(p, input.destinationLibraryId));
      need(new Set(rows.map((r) => r.id)).size === rows.length, "cross_library_duplicate_destination_id");
      return rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    };
    const first = await scan(),
      second = await scan();
    need(same(first, second), "cross_library_destination_changed");
    return second;
  }
  async preview(raw: CrossLibraryCopyInput) {
    const input = crossLibraryCopyInputSchema.parse(raw),
      generation = this.source.sessionGeneration,
      context = await this.#context(input, true),
      key = JSON.stringify([context.source.accountId, input.destinationLibraryId]);
    need(!this.#uncertain.has(key) && !this.#busy.has(key), "cross_library_reconciliation_required");
    const source = await this.#sourceSnapshot(input),
      destination = await this.#inventory(input);
    need(collisions(source.paper, destination).length === 0, "cross_library_destination_collision");
    need(
      same(sourceState(source), sourceState(await this.#sourceSnapshot(input))) &&
        same(context, await this.#context(input, true)) &&
        generation === this.source.sessionGeneration,
      "cross_library_precondition_changed",
    );
    const token = randomUUID();
    this.#plans.set(token, structuredClone({ input, generation, context, source, destination }));
    return {
      planToken: token,
      input,
      accountId: context.source.accountId,
      sourceFileCount: (source.paper.files as unknown[]).length,
      sourceAnnotationCount: source.annotations.length,
      sourceListIds: source.paper.list_ids,
      requestedDestinationListIds: [],
      destinationRecordCount: destination.length,
      destinationShared: context.destination.shared === undefined ? null : context.destination.shared,
      providerOptions: { copy_user_data: true, copy_files: "all", resolve: false, skip_resolve: true, merge: false },
      requiresConfirmation: true,
      sourceRemovalRequested: false,
      preservation,
      warning:
        "Creates a new destination record visible to that library's readers. Full preservation is checked after creation; a failed or uncertain result may leave a partial copy. No automatic cleanup, adoption, retry, merge, or move.",
      verification: "Public-client contract and synthetic tests only; live copy acceptance is not established.",
    };
  }
  async confirm(planToken: string, confirmation: "apply", journalDirectory: string): Promise<CrossLibraryCopyReceipt> {
    need(confirmation === "apply", "confirmation_required");
    const previous = this.#receipts.get(planToken);
    if (previous) return structuredClone(previous);
    const plan = this.#plans.get(planToken);
    need(plan, "invalid_or_expired_plan");
    const { input } = plan,
      key = JSON.stringify([plan.context.source.accountId, input.destinationLibraryId]);
    need(!this.#busy.has(key) && !this.#uncertain.has(key), "cross_library_reconciliation_required");
    this.#plans.delete(planToken);
    this.#busy.add(key);
    let journal: DurableJournal | undefined,
      reservedAttempt = false;
    const receipt: CrossLibraryCopyReceipt = {
      kind: "cross-library-copy",
      planToken,
      accountId: plan.context.source.accountId,
      sourceLibraryId: input.sourceLibraryId,
      sourcePaperId: input.sourcePaperId,
      destinationLibraryId: input.destinationLibraryId,
      status: "blocked",
      attempted: false,
      returnedPaperId: null,
      writeFailureReason: null,
      verificationFailureReasons: [],
      sourceUnchanged: null,
      destinationExistingProjectionPreserved: null,
      copyContentPreserved: null,
      annotationContentPreserved: null,
      fileManifestPreserved: null,
      candidateIds: [],
      journalPath: null,
      retryAllowed: false,
      sourceRemovalRequested: false,
      requestedDestinationListIds: [],
      observedDestinationListIds: null,
      preservation,
    };
    try {
      need(plan.generation === this.source.sessionGeneration, "cross_library_session_changed");
      need(same(plan.context, await this.#context(input, true)), "cross_library_permission_or_account_changed");
      need(
        same(sourceState(plan.source), sourceState(await this.#sourceSnapshot(input))),
        "cross_library_source_changed",
      );
      const current = await this.#inventory(input);
      need(same(current, plan.destination), "cross_library_destination_changed");
      need(collisions(plan.source.paper, current).length === 0, "cross_library_destination_collision");
      const intent: Intent = intentSchema.parse({
        kind: "cross-library-copy",
        planToken,
        accountId: plan.context.source.accountId,
        input,
        sourceDigest: digest(sourceState(plan.source)),
        copyProof: copyProof(plan.source),
        destinationProof: inventoryProof(plan.destination),
        contextDigest: digest(plan.context),
        scopeKey: key,
        targetKeys: ["cross-library-copy-destination", `copy-from:${input.sourceLibraryId}:${input.sourcePaperId}`],
      });
      journal = await DurableJournal.reserve(journalDirectory, planToken, intent);
      receipt.journalPath = journal.path;
      // Revalidate after durable reservation, before its dispatch marker.
      need(
        same(plan.context, await this.#context(input, true)) &&
          same(sourceState(plan.source), sourceState(await this.#sourceSnapshot(input))) &&
          same(plan.destination, await this.#inventory(input)) &&
          plan.generation === this.source.sessionGeneration,
        "cross_library_precondition_changed",
      );
      await journal.markAttempt(
        input.sourcePaperId,
        { sourceDigest: intent.sourceDigest, destinationProof: intent.destinationProof },
        { copyProof: intent.copyProof, destinationLibraryId: input.destinationLibraryId, destinationListIds: [] },
      );
      reservedAttempt = true;
      need(plan.generation === this.source.sessionGeneration, "cross_library_session_changed");
      receipt.attempted = true;
      receipt.status = "outcome-unknown";
      this.#uncertain.add(key);
      let identityCheckpointWritten = false,
        validationCheckpointWritten = false;
      try {
        const reply = await this.source.copyCrossLibraryPaper(
          input.sourceLibraryId,
          input.sourcePaperId,
          input.destinationLibraryId,
        );
        id.parse(reply.paperId);
        receipt.returnedPaperId = reply.paperId;
        await journal.recordCheckpoint(input.sourcePaperId, "destination-record-id", {
          destinationLibraryId: input.destinationLibraryId,
          returnedPaperId: reply.paperId,
          acknowledgment: "received",
        });
        identityCheckpointWritten = true;
        const returned = validatePaper(reply.paper, input.destinationLibraryId, reply.paperId);
        const acceptable =
          reply.paperId !== input.sourcePaperId &&
          !plan.destination.some((p) => p.id === reply.paperId) &&
          (returned.list_ids as string[]).length === 0 &&
          digest(copyPaperContent(returned)) === intent.copyProof.paperDigest;
        await journal.recordCheckpoint(input.sourcePaperId, "copy-acknowledgment-validation", {
          acknowledgment: acceptable ? "accepted" : "contradictory",
          returnedPaperDigest: digest(copyPaperContent(returned)),
          reason: acceptable ? null : "cross_library_copy_acknowledgment_contradiction",
        });
        validationCheckpointWritten = true;
        need(acceptable, "cross_library_copy_acknowledgment_contradiction");
      } catch (error) {
        receipt.writeFailureReason = failure(error);
        if (identityCheckpointWritten && !validationCheckpointWritten)
          await journal.recordCheckpoint(input.sourcePaperId, "copy-acknowledgment-validation", {
            acknowledgment: "contradictory",
            reason: receipt.writeFailureReason,
          });
      }
      try {
        const afterSource = await this.#sourceSnapshot(input);
        receipt.sourceUnchanged = same(sourceState(plan.source), sourceState(afterSource));
        if (!receipt.sourceUnchanged) receipt.verificationFailureReasons.push("cross_library_source_changed");
      } catch (error) {
        receipt.verificationFailureReasons.push(failure(error));
      }
      let destination: Record<string, unknown>[] | null = null;
      try {
        destination = await this.#inventory(input);
        receipt.candidateIds = destination
          .filter((row) => !plan.destination.some((old) => old.id === row.id))
          .map((row) => String(row.id));
        receipt.destinationExistingProjectionPreserved = same(
          destination.filter((row) => plan.destination.some((old) => old.id === row.id)),
          plan.destination,
        );
        if (!receipt.destinationExistingProjectionPreserved)
          receipt.verificationFailureReasons.push("cross_library_destination_existing_state_changed");
        if (receipt.returnedPaperId !== null && !same(receipt.candidateIds, [receipt.returnedPaperId]))
          receipt.verificationFailureReasons.push("cross_library_unexpected_new_destination_records");
      } catch (error) {
        receipt.verificationFailureReasons.push(failure(error));
      }
      if (
        receipt.returnedPaperId !== null &&
        !plan.destination.some((row) => row.id === receipt.returnedPaperId) &&
        receipt.returnedPaperId !== input.sourcePaperId
      ) {
        try {
          const first = validateSnapshot(
              await this.source.getReadingSnapshot(input.destinationLibraryId, receipt.returnedPaperId),
              input.destinationLibraryId,
              receipt.returnedPaperId,
            ),
            second = validateSnapshot(
              await this.source.getReadingSnapshot(input.destinationLibraryId, receipt.returnedPaperId),
              input.destinationLibraryId,
              receipt.returnedPaperId,
            );
          need(same(sourceState(first), sourceState(second)), "cross_library_copied_record_changed");
          receipt.observedDestinationListIds = structuredClone(second.paper.list_ids as string[]);
          const proof = copyProof(second);
          receipt.copyContentPreserved =
            proof.paperDigest === intent.copyProof.paperDigest && (second.paper.list_ids as string[]).length === 0;
          receipt.annotationContentPreserved = proof.annotationsDigest === intent.copyProof.annotationsDigest;
          receipt.fileManifestPreserved = proof.fileManifestDigest === intent.copyProof.fileManifestDigest;
          if (!receipt.copyContentPreserved || !receipt.annotationContentPreserved || !receipt.fileManifestPreserved)
            receipt.verificationFailureReasons.push("cross_library_copy_preservation_failed");
          const row = destination?.find((p) => p.id === receipt.returnedPaperId);
          need(row && matchesProjection(second.paper, row), "cross_library_destination_projection_mismatch");
        } catch (error) {
          receipt.verificationFailureReasons.push(failure(error));
        }
      } else receipt.verificationFailureReasons.push("cross_library_exact_new_destination_identity_unavailable");
      // The source must remain unchanged through all destination reads, not just immediately after dispatch.
      try {
        const finalSourceUnchanged = same(sourceState(plan.source), sourceState(await this.#sourceSnapshot(input)));
        receipt.sourceUnchanged = receipt.sourceUnchanged !== false && finalSourceUnchanged;
        need(finalSourceUnchanged, "cross_library_source_changed");
      } catch (error) {
        if (receipt.sourceUnchanged !== false) receipt.sourceUnchanged = null;
        receipt.verificationFailureReasons.push(failure(error));
      }
      try {
        need(
          same(plan.context, await this.#context(input, true)) && plan.generation === this.source.sessionGeneration,
          "cross_library_permission_or_session_changed",
        );
      } catch (error) {
        receipt.verificationFailureReasons.push(failure(error));
      }
      if (
        receipt.writeFailureReason === null &&
        receipt.verificationFailureReasons.length === 0 &&
        receipt.sourceUnchanged === true &&
        receipt.destinationExistingProjectionPreserved === true &&
        receipt.copyContentPreserved === true &&
        receipt.annotationContentPreserved === true &&
        receipt.fileManifestPreserved === true &&
        receipt.returnedPaperId !== null &&
        same(receipt.candidateIds, [receipt.returnedPaperId])
      )
        receipt.status = "verified";
    } catch (error) {
      receipt.verificationFailureReasons.push(failure(error));
      receipt.status = receipt.attempted ? "outcome-unknown" : "blocked";
    }
    try {
      if (journal) {
        if (reservedAttempt) await journal.recordOutcome(input.sourcePaperId, receipt);
        await journal.finish(receipt);
      }
      if (receipt.status === "verified") this.#uncertain.delete(key);
      this.#receipts.set(planToken, structuredClone(receipt));
      return structuredClone(receipt);
    } finally {
      try {
        await journal?.close();
      } finally {
        this.#busy.delete(key);
      }
    }
  }
  async reconcile(path: string) {
    const journal = await DurableJournal.read(path),
      intent = intentSchema.parse(journal.intent);
    need(journal.planToken === intent.planToken, "cross_library_journal_identity_mismatch");
    const generation = this.source.sessionGeneration;
    const context = await this.#context(intent.input, false);
    need(context.source.accountId === intent.accountId, "cross_library_account_or_library_mismatch");
    const checkpoint = journal.checkpoints.find(
        (c) => c.itemId === intent.input.sourcePaperId && c.key === "destination-record-id",
      ),
      ack = checkpoint ? acknowledgmentSchema.parse(checkpoint.value) : null;
    const validationCheckpoint = journal.checkpoints.find(
        (c) => c.itemId === intent.input.sourcePaperId && c.key === "copy-acknowledgment-validation",
      ),
      ackValidation = validationCheckpoint ? acknowledgmentValidationSchema.parse(validationCheckpoint.value) : null;
    if (ack)
      need(
        ack.destinationLibraryId === intent.input.destinationLibraryId &&
          !intent.destinationProof.some((p) => p.paperId === ack.returnedPaperId) &&
          ack.returnedPaperId !== intent.input.sourcePaperId,
        "cross_library_journal_identity_mismatch",
      );
    const destination = await this.#inventory(intent.input),
      candidateIds = destination
        .filter((row) => !intent.destinationProof.some((old) => old.paperId === row.id))
        .map((row) => String(row.id));
    let sourceUnchanged = digest(sourceState(await this.#sourceSnapshot(intent.input))) === intent.sourceDigest;
    const existingProjectionPreserved = same(
      inventoryProof(destination.filter((row) => intent.destinationProof.some((old) => old.paperId === row.id))),
      intent.destinationProof,
    );
    let state = "exact-destination-identity-unavailable",
      copyContentPreserved: boolean | null = null,
      annotationContentPreserved: boolean | null = null,
      fileManifestPreserved: boolean | null = null;
    if (ack) {
      try {
        const copied = validateSnapshot(
            await this.source.getReadingSnapshot(intent.input.destinationLibraryId, ack.returnedPaperId),
            intent.input.destinationLibraryId,
            ack.returnedPaperId,
          ),
          again = validateSnapshot(
            await this.source.getReadingSnapshot(intent.input.destinationLibraryId, ack.returnedPaperId),
            intent.input.destinationLibraryId,
            ack.returnedPaperId,
          );
        need(same(sourceState(copied), sourceState(again)), "cross_library_copied_record_changed");
        const proof = copyProof(copied);
        copyContentPreserved =
          proof.paperDigest === intent.copyProof.paperDigest && (copied.paper.list_ids as string[]).length === 0;
        annotationContentPreserved = proof.annotationsDigest === intent.copyProof.annotationsDigest;
        fileManifestPreserved = proof.fileManifestDigest === intent.copyProof.fileManifestDigest;
        state =
          sourceUnchanged &&
          existingProjectionPreserved &&
          copyContentPreserved &&
          annotationContentPreserved &&
          fileManifestPreserved
            ? "matches-expected"
            : "changed-or-partial";
      } catch {
        state = "readback-unavailable";
      }
    }
    sourceUnchanged =
      sourceUnchanged && digest(sourceState(await this.#sourceSnapshot(intent.input))) === intent.sourceDigest;
    if ((!sourceUnchanged || !same(candidateIds, ack ? [ack.returnedPaperId] : [])) && state === "matches-expected")
      state = "changed-or-partial";
    need(
      same(context, await this.#context(intent.input, false)) && generation === this.source.sessionGeneration,
      "cross_library_permission_or_session_changed",
    );
    return {
      kind: "cross-library-copy-reconciliation",
      sourceLibraryId: intent.input.sourceLibraryId,
      sourcePaperId: intent.input.sourcePaperId,
      destinationLibraryId: intent.input.destinationLibraryId,
      returnedPaperId: ack?.returnedPaperId ?? null,
      state,
      sourceUnchanged,
      existingProjectionPreserved,
      copyContentPreserved,
      annotationContentPreserved,
      fileManifestPreserved,
      candidateIds,
      acknowledgment: ackValidation?.acknowledgment ?? ack?.acknowledgment ?? "unavailable",
      incompleteTail: journal.incompleteTail,
      readOnly: true,
      retryAllowed: false,
      sourceRemovalRequested: false,
      warning:
        "Diagnostic state only. Candidate IDs do not establish ownership. Neither matching state nor a returned ID overrides failed acknowledgments, authorizes retry/cleanup, or permits a move.",
    };
  }
}
