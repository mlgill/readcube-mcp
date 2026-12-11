import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ReadCubeError } from "./readcube.js";
import { normalizeDoi } from "./doi.js";
import type { ReadingSnapshot } from "./reading-state.js";
import { DurableJournal } from "./durable-journal.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const budgetSchema = z
  .object({ pageSize: z.number().int().min(1).max(100), maxPages: z.number().int().min(1).max(50) })
  .strict();
export type PaperManagementBudget = z.infer<typeof budgetSchema>;
export const paperColors = ["#fe3018", "#fe8e23", "#fed12f", "#00d127", "#1ea4fc", "#fd8afc", "#bfbfbf"] as const;
export const paperManagementActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("set-flag"), paperId: id, flagged: z.boolean() }).strict(),
  z.object({ kind: z.literal("set-color"), paperId: id, color: z.enum(paperColors).nullable() }).strict(),
  z
    .object({
      kind: z.literal("correct-doi"),
      paperId: id,
      expectedDoi: z.string().nullable(),
      doi: z.string().min(1).max(2000),
      evidence: z.string().trim().min(1).max(4000),
      confirmedSameWork: z.literal(true),
    })
    .strict(),
  z
    .object({
      kind: z.literal("set-custom-field"),
      paperId: id,
      field: z.string().regex(/^[a-zA-Z0-9_]{1,128}$/),
      value: z.string().min(1).max(20000),
    })
    .strict(),
]);
export type PaperManagementAction = z.infer<typeof paperManagementActionSchema>;
export const paperManagementContextSchema = z
  .object({
    accountId: id,
    libraryId: id,
    status: z.string(),
    permissions: z.record(z.string(), z.boolean().nullable()),
    customFields: z.array(
      z.object({ field: z.string(), type: z.string(), lookups: z.array(z.unknown()).optional() }).passthrough(),
    ),
  })
  .strict();
export type PaperManagementContext = z.infer<typeof paperManagementContextSchema>;
export type PaperManagementPatch = {
  user_data?: { star?: boolean; color?: string | null };
  ext_ids?: { doi: string };
  custom_metadata?: Record<string, string>;
};
export type PaperManagementSource = {
  readonly sessionGeneration: number;
  getPaperManagementContext(libraryId: string): Promise<PaperManagementContext>;
  getReadingSnapshot(libraryId: string, paperId: string): Promise<ReadingSnapshot>;
  scanPaperManagementLibrary(
    libraryId: string,
    budget: PaperManagementBudget,
  ): Promise<{ papers: Record<string, unknown>[]; complete: boolean }>;
  patchPaperManagement(libraryId: string, paperId: string, patch: PaperManagementPatch): Promise<unknown>;
};
function fail(code: string): never {
  throw new ReadCubeError(code);
}
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("paper_management_schema_invalid");
  return value as Record<string, unknown>;
}
function safeReason(error: unknown) {
  return error instanceof ReadCubeError ? error.code : "paper_management_operation_failed";
}
function context(value: unknown, libraryId: string): PaperManagementContext {
  const parsed = paperManagementContextSchema.safeParse(value);
  if (!parsed.success || parsed.data.libraryId !== libraryId || parsed.data.status !== "active")
    fail("paper_management_context_invalid");
  if (new Set(parsed.data.customFields.map((row) => row.field)).size !== parsed.data.customFields.length)
    fail("paper_management_duplicate_field_definition");
  return parsed.data;
}
function paper(value: unknown, libraryId: string): Record<string, unknown> {
  const row = object(value);
  if (!id.safeParse(row.id).success || row.collection_id !== libraryId || row.deleted !== false)
    fail("paper_management_identity_mismatch");
  object(row.article);
  object(row.user_data);
  object(row.ext_ids);
  if (!Array.isArray(row.files) || !Array.isArray(row.list_ids)) fail("paper_management_schema_invalid");
  return row;
}
function snapshot(value: ReadingSnapshot, libraryId: string, paperId: string): ReadingSnapshot {
  if (paper(value.paper, libraryId).id !== paperId || !Array.isArray(value.annotations))
    fail("paper_management_identity_mismatch");
  const seq = value.paper.seq;
  if (seq !== undefined && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0))
    fail("paper_management_revision_invalid");
  const seen = new Set<string>();
  for (const row of value.annotations) {
    if (!id.safeParse(row.id).success || row.item_id !== `${libraryId}:${paperId}` || seen.has(String(row.id)))
      fail("paper_management_annotation_identity_mismatch");
    seen.add(String(row.id));
  }
  return structuredClone(value);
}
function stable(value: ReadingSnapshot, allowRevision: boolean) {
  const result = structuredClone(value);
  delete result.paper.modified;
  delete object(result.paper.user_data).modified;
  if (allowRevision) delete result.paper.seq;
  result.annotations.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return result;
}
function matches(before: ReadingSnapshot, after: ReadingSnapshot, expected: ReadingSnapshot) {
  const a = before.paper.seq,
    b = after.paper.seq;
  const revisionValid =
    (a === undefined && b === undefined) ||
    (typeof a === "number" &&
      Number.isSafeInteger(a) &&
      a >= 0 &&
      typeof b === "number" &&
      Number.isSafeInteger(b) &&
      b >= a);
  return revisionValid && isDeepStrictEqual(stable(after, true), stable(expected, true));
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => [key, canonical(child)]),
    );
  return value;
}
const digest = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
const snapshotProofSchema = z
  .object({
    kind: z.literal("paper-management-snapshot-proof"),
    libraryId: id,
    paperId: id,
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
  })
  .strict();
function snapshotProof(value: ReadingSnapshot) {
  const seq = value.paper.seq;
  if (seq !== undefined && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0))
    fail("paper_management_revision_invalid");
  return snapshotProofSchema.parse({
    kind: "paper-management-snapshot-proof",
    libraryId: value.paper.collection_id,
    paperId: value.paper.id,
    digest: digest(stable(value, true)),
    revision: seq === undefined ? null : seq,
  });
}
function rawDoi(row: Record<string, unknown>): string | null {
  const value = object(row.ext_ids).doi;
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") fail("paper_management_doi_schema_invalid");
  return value;
}
const normalizedDoi = (row: Record<string, unknown>) => {
  const value = rawDoi(row);
  return value === null ? null : normalizeDoi(value).normalized;
};
const title = (row: Record<string, unknown>) => {
  const value = object(row.article).title;
  return typeof value === "string" ? value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim() : "";
};
function version(row: Record<string, unknown>) {
  const ext = object(row.ext_ids),
    article = object(row.article),
    doi = normalizedDoi(row);
  if (
    (typeof ext.arxiv === "string" && ext.arxiv) ||
    doi?.startsWith("10.1101/") ||
    (typeof article.journal === "string" && /\b(?:arxiv|biorxiv|medrxiv|preprint)\b/i.test(article.journal))
  )
    return "preprint";
  return "undetermined";
}
export type DuplicateCandidate = {
  paperIds: string[];
  reason: "same-doi" | "same-title";
  normalizedDoi: string | null;
  classification: "review-required" | "possible-version-relationship";
  autoMergeAllowed: false;
};
/** Candidates only: same DOI is evidence, never authorization to merge. */
export function identifyDuplicateCandidates(
  libraryId: string,
  records: Record<string, unknown>[],
): DuplicateCandidate[] {
  id.parse(libraryId);
  const ids = new Set<string>(),
    dois = new Map<string, Record<string, unknown>[]>(),
    titles = new Map<string, Record<string, unknown>[]>();
  for (const input of records) {
    const row = paper(input, libraryId),
      key = String(row.id);
    if (ids.has(key)) fail("paper_management_duplicate_record_id");
    ids.add(key);
    const doi = normalizedDoi(row),
      name = title(row);
    if (doi) {
      const list = dois.get(doi);
      if (list) list.push(row);
      else dois.set(doi, [row]);
    }
    if (name) {
      const list = titles.get(name);
      if (list) list.push(row);
      else titles.set(name, [row]);
    }
  }
  const result: DuplicateCandidate[] = [];
  for (const [doi, rows] of dois)
    if (rows.length > 1)
      result.push({
        paperIds: rows.map((row) => String(row.id)).sort(),
        reason: "same-doi",
        normalizedDoi: doi,
        classification: new Set(rows.map(version)).size > 1 ? "possible-version-relationship" : "review-required",
        autoMergeAllowed: false,
      });
  for (const rows of titles.values())
    if (
      rows.length > 1 &&
      !(rows.every((row) => normalizedDoi(row) !== null) && new Set(rows.map(normalizedDoi)).size === 1)
    ) {
      result.push({
        paperIds: rows.map((row) => String(row.id)).sort(),
        reason: "same-title",
        normalizedDoi: null,
        classification:
          new Set(rows.map(normalizedDoi)).size > 1 || rows.some((row) => version(row) === "preprint")
            ? "possible-version-relationship"
            : "review-required",
        autoMergeAllowed: false,
      });
    }
  return result;
}
type Plan = {
  libraryId: string;
  action: PaperManagementAction;
  budget: PaperManagementBudget;
  generation: number;
  context: PaperManagementContext;
  before: ReadingSnapshot;
  expected: ReadingSnapshot;
  patch: PaperManagementPatch;
};
export type PaperManagementReceipt = {
  status: "verified" | "outcome-unknown";
  libraryId: string;
  accountId: string;
  action: PaperManagementAction;
  attempted: boolean;
  writeFailureReason: string | null;
  verificationFailureReason: string | null;
  retryAllowed: false;
  journalPath: string;
  preservation: string;
};

export class PaperManagementPlans {
  #plans = new Map<string, Plan>();
  #receipts = new Map<string, PaperManagementReceipt>();
  #inflight = new Set<string>();
  #uncertain = new Set<string>();
  #targetInflight = new Set<string>();
  constructor(private readonly source: PaperManagementSource) {}
  clear() {
    this.#plans.clear();
    this.#receipts.clear();
  }
  async inspect(libraryId: string) {
    id.parse(libraryId);
    const current = context(await this.source.getPaperManagementContext(libraryId), libraryId);
    return {
      accountId: current.accountId,
      libraryId: current.libraryId,
      status: current.status,
      permissions: current.permissions,
      customFields: current.customFields.map((field) => ({ field: field.field, type: field.type })),
      customFieldSupport: current.customFields.map((field) => ({
        field: field.field,
        type: field.type,
        writable:
          ["text", "textarea"].includes(field.type) &&
          /^[a-zA-Z0-9_]{1,128}$/.test(field.field) &&
          !["__proto__", "prototype", "constructor"].includes(field.field),
        limitation: "Only nonempty text/textarea values; other normalization contracts remain unverified",
      })),
      libraryAdministration: {
        mutationsImplemented: false,
        reason: "Exact notification and member-permission verification not implemented",
      },
    };
  }
  async #scan(libraryId: string, budget: PaperManagementBudget) {
    const first = await this.source.scanPaperManagementLibrary(libraryId, budget),
      second = await this.source.scanPaperManagementLibrary(libraryId, budget);
    if (!first.complete || !second.complete) fail("paper_management_incomplete_scan");
    const order = (rows: Record<string, unknown>[]) =>
      rows.map((row) => paper(row, libraryId)).sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const left = order(first.papers),
      right = order(second.papers);
    identifyDuplicateCandidates(libraryId, left);
    identifyDuplicateCandidates(libraryId, right);
    if (!isDeepStrictEqual(left, right)) fail("paper_management_scan_changed");
    return left;
  }
  async duplicates(libraryId: string, inputBudget: PaperManagementBudget) {
    id.parse(libraryId);
    const budget = budgetSchema.parse(inputBudget),
      generation = this.source.sessionGeneration;
    const before = context(await this.source.getPaperManagementContext(libraryId), libraryId);
    const rows = await this.#scan(libraryId, budget);
    const after = context(await this.source.getPaperManagementContext(libraryId), libraryId);
    if (generation !== this.source.sessionGeneration || !isDeepStrictEqual(before, after))
      fail("paper_management_context_changed");
    return {
      libraryId,
      accountId: before.accountId,
      complete: true,
      recordsScanned: rows.length,
      candidates: identifyDuplicateCandidates(libraryId, rows),
      autoMergeAllowed: false,
      coverage:
        "Exact normalized DOI and exact normalized title only; missing titles/identifiers and differently titled versions may not be detected",
    };
  }
  async readiness(libraryId: string, paperIds: string[], operation: "delete" | "merge" | "copy" | "move" | "restore") {
    id.parse(libraryId);
    z.array(id).min(1).max(100).parse(paperIds);
    z.enum(["delete", "merge", "copy", "move", "restore"]).parse(operation);
    if (new Set(paperIds).size !== paperIds.length) fail("paper_management_duplicate_record_id");
    const generation = this.source.sessionGeneration,
      current = context(await this.source.getPaperManagementContext(libraryId), libraryId);
    for (const paperId of paperIds)
      snapshot(await this.source.getReadingSnapshot(libraryId, paperId), libraryId, paperId);
    if (
      generation !== this.source.sessionGeneration ||
      !isDeepStrictEqual(current, context(await this.source.getPaperManagementContext(libraryId), libraryId))
    )
      fail("paper_management_context_changed");
    const gaps = {
      delete: [
        "Deletion semantics and exact deleted-record readback not verified",
        "No paper restore contract established",
      ],
      merge: ["Conflicting-field and annotation preservation not verified", "No reversible merge contract established"],
      copy: [
        "Use preview_cross_library_copy with an explicit destination and membership policy",
        "Full cross-library preservation has synthetic coverage; live copy acceptance remains unverified",
      ],
      move: [
        "Copy preservation and source-deletion verification required before a move",
        "No atomic move or rollback contract established",
      ],
      restore: ["No paper restore contract established; library archive restore is a different operation"],
    };
    return {
      libraryId,
      accountId: current.accountId,
      paperIds,
      operation,
      ready: false,
      dispatchAllowed: false,
      gaps: gaps[operation],
      permissions: current.permissions,
    };
  }
  async preview(libraryId: string, input: PaperManagementAction, inputBudget: PaperManagementBudget) {
    id.parse(libraryId);
    const action = paperManagementActionSchema.parse(input),
      budget = budgetSchema.parse(inputBudget),
      generation = this.source.sessionGeneration;
    const current = context(await this.source.getPaperManagementContext(libraryId), libraryId);
    if (this.#uncertain.has(JSON.stringify([current.accountId, libraryId, action.paperId])))
      fail("paper_management_outcome_requires_reconciliation");
    if (current.permissions.can_create_item !== true) fail("paper_management_write_permission_unverified");
    const before = snapshot(await this.source.getReadingSnapshot(libraryId, action.paperId), libraryId, action.paperId),
      expected = structuredClone(before);
    let patch: PaperManagementPatch;
    if (action.kind === "set-flag") {
      patch = { user_data: { star: action.flagged } };
      object(expected.paper.user_data).star = action.flagged;
    } else if (action.kind === "set-color") {
      patch = { user_data: { color: action.color } };
      object(expected.paper.user_data).color = action.color;
    } else if (action.kind === "correct-doi") {
      if (rawDoi(before.paper) !== action.expectedDoi) fail("paper_management_original_doi_changed");
      const doi = normalizeDoi(action.doi).normalized;
      if (!doi) fail("paper_management_invalid_doi");
      action.doi = doi;
      const rows = await this.#scan(libraryId, budget);
      if (!rows.some((row) => row.id === action.paperId)) fail("paper_management_record_missing_from_scan");
      if (rows.some((row) => row.id !== action.paperId && normalizedDoi(row) === doi))
        fail("paper_management_doi_collision");
      patch = { ext_ids: { doi } };
      object(expected.paper.ext_ids).doi = doi;
    } else {
      const field = current.customFields.find((row) => row.field === action.field);
      if (
        !field ||
        !["text", "textarea"].includes(field.type) ||
        ["__proto__", "prototype", "constructor"].includes(action.field)
      )
        fail("paper_management_custom_field_unsupported");
      patch = { custom_metadata: { [action.field]: action.value } };
      if (expected.paper.custom_metadata === null || expected.paper.custom_metadata === undefined)
        expected.paper.custom_metadata = {};
      object(expected.paper.custom_metadata)[action.field] = action.value;
    }
    const again = snapshot(await this.source.getReadingSnapshot(libraryId, action.paperId), libraryId, action.paperId);
    if (
      generation !== this.source.sessionGeneration ||
      !isDeepStrictEqual(before, again) ||
      !isDeepStrictEqual(current, context(await this.source.getPaperManagementContext(libraryId), libraryId))
    )
      fail("paper_management_precondition_changed");
    const planToken = randomUUID();
    this.#plans.set(planToken, { libraryId, action, budget, generation, context: current, before, expected, patch });
    return structuredClone({
      planToken,
      libraryId,
      accountId: current.accountId,
      action,
      patch,
      noOp: isDeepStrictEqual(before, expected),
      preservation:
        "All returned record and annotation content checked; only record modified timestamps and monotonic seq may change",
      verification: "Source-contract and synthetic tests only; no live acceptance claimed",
    });
  }
  async confirm(planToken: string, confirmation: "apply", receiptDirectory: string): Promise<PaperManagementReceipt> {
    if (confirmation !== "apply") fail("paper_management_confirmation_required");
    const prior = this.#receipts.get(planToken);
    if (prior) return structuredClone(prior);
    if (this.#inflight.has(planToken)) fail("paper_management_dispatch_in_progress");
    const plan = this.#plans.get(planToken);
    if (!plan) fail("paper_management_plan_unavailable");
    this.#inflight.add(planToken);
    try {
      if (plan.generation !== this.source.sessionGeneration) fail("paper_management_session_changed");
      const current = context(await this.source.getPaperManagementContext(plan.libraryId), plan.libraryId);
      if (!isDeepStrictEqual(current, plan.context) || current.permissions.can_create_item !== true)
        fail("paper_management_context_changed");
      const now = snapshot(
        await this.source.getReadingSnapshot(plan.libraryId, plan.action.paperId),
        plan.libraryId,
        plan.action.paperId,
      );
      if (!isDeepStrictEqual(now, plan.before)) fail("paper_management_precondition_changed");
      if (plan.action.kind === "correct-doi") {
        const rows = await this.#scan(plan.libraryId, plan.budget);
        const doi = plan.action.doi;
        if (rows.some((row) => row.id !== plan.action.paperId && normalizedDoi(row) === doi))
          fail("paper_management_doi_collision");
      }
      if (
        !isDeepStrictEqual(
          snapshot(
            await this.source.getReadingSnapshot(plan.libraryId, plan.action.paperId),
            plan.libraryId,
            plan.action.paperId,
          ),
          plan.before,
        ) ||
        !isDeepStrictEqual(
          context(await this.source.getPaperManagementContext(plan.libraryId), plan.libraryId),
          plan.context,
        )
      )
        fail("paper_management_precondition_changed");
      if (plan.generation !== this.source.sessionGeneration) fail("paper_management_session_changed");
      const targetKey = JSON.stringify([plan.context.accountId, plan.libraryId, plan.action.paperId]);
      if (this.#uncertain.has(targetKey) || this.#targetInflight.has(targetKey))
        fail("paper_management_outcome_requires_reconciliation");
      this.#targetInflight.add(targetKey);
      let journal: DurableJournal;
      try {
        journal = await DurableJournal.reserve(receiptDirectory, planToken, {
          kind: "paper-management",
          accountId: plan.context.accountId,
          libraryId: plan.libraryId,
          action: plan.action,
          contextDigest: digest(plan.context),
          scopeKey: JSON.stringify([plan.context.accountId, plan.libraryId]),
          targetKeys: ["paper:" + plan.action.paperId],
        });
      } catch (error) {
        this.#targetInflight.delete(targetKey);
        throw error;
      }
      this.#plans.delete(planToken);
      try {
        const attempted = !isDeepStrictEqual(plan.before, plan.expected);
        const receipt: PaperManagementReceipt = {
          status: "outcome-unknown",
          libraryId: plan.libraryId,
          accountId: plan.context.accountId,
          action: plan.action,
          attempted,
          writeFailureReason: null,
          verificationFailureReason: null,
          retryAllowed: false,
          journalPath: journal.path,
          preservation: "All returned record/annotation content; record modified timestamps and monotonic seq excepted",
        };
        await journal.markAttempt(plan.action.paperId, snapshotProof(plan.before), snapshotProof(plan.expected));
        this.#uncertain.add(targetKey);
        if (attempted)
          try {
            if (plan.generation !== this.source.sessionGeneration) {
              receipt.attempted = false;
              fail("paper_management_session_changed");
            }
            await this.source.patchPaperManagement(plan.libraryId, plan.action.paperId, plan.patch);
          } catch (error) {
            receipt.writeFailureReason = safeReason(error);
          }
        try {
          if (plan.action.kind === "correct-doi") {
            const doi = plan.action.doi,
              rows = await this.#scan(plan.libraryId, plan.budget);
            if (rows.some((row) => row.id !== plan.action.paperId && normalizedDoi(row) === doi))
              fail("paper_management_doi_collision");
          }
          const after = snapshot(
            await this.source.getReadingSnapshot(plan.libraryId, plan.action.paperId),
            plan.libraryId,
            plan.action.paperId,
          );
          if (
            plan.generation !== this.source.sessionGeneration ||
            !isDeepStrictEqual(
              context(await this.source.getPaperManagementContext(plan.libraryId), plan.libraryId),
              plan.context,
            )
          )
            fail("paper_management_context_changed");
          if (!matches(plan.before, after, plan.expected)) fail("paper_management_preservation_failed");
          // Contradictory acknowledgment evidence remains uncertain even if state happens to match.
          if (receipt.writeFailureReason === null) receipt.status = "verified";
          else receipt.verificationFailureReason = "paper_management_write_acknowledgment_failed";
        } catch (error) {
          receipt.verificationFailureReason = safeReason(error);
        }
        await journal.recordOutcome(plan.action.paperId, receipt);
        await journal.finish(receipt);
        if (receipt.status === "verified") this.#uncertain.delete(targetKey);
        this.#receipts.set(planToken, structuredClone(receipt));
        return receipt;
      } finally {
        this.#targetInflight.delete(targetKey);
        await journal.close();
      }
    } finally {
      this.#inflight.delete(planToken);
    }
  }
  async reconcile(journalPath: string) {
    const journal = await DurableJournal.read(journalPath),
      intent = object(journal.intent);
    if (
      intent.kind !== "paper-management" ||
      !id.safeParse(intent.libraryId).success ||
      !id.safeParse(intent.accountId).success
    )
      fail("paper_management_journal_invalid");
    const libraryId = String(intent.libraryId),
      current = context(await this.source.getPaperManagementContext(libraryId), libraryId);
    if (current.accountId !== intent.accountId) fail("paper_management_account_changed");
    const outcomes = [];
    for (const attempt of journal.attempts) {
      const before = snapshotProofSchema.parse(attempt.before),
        expected = snapshotProofSchema.parse(attempt.expected);
      if (
        before.libraryId !== libraryId ||
        expected.libraryId !== libraryId ||
        before.paperId !== attempt.itemId ||
        expected.paperId !== attempt.itemId
      )
        fail("paper_management_journal_identity_mismatch");
      try {
        const after = snapshot(
          await this.source.getReadingSnapshot(libraryId, attempt.itemId),
          libraryId,
          attempt.itemId,
        );
        const proof = snapshotProof(after),
          revisionValid =
            before.revision === null
              ? proof.revision === null
              : proof.revision !== null && proof.revision >= before.revision;
        outcomes.push({
          paperId: attempt.itemId,
          state:
            revisionValid && proof.digest === expected.digest
              ? "matches-expected"
              : revisionValid && proof.digest === before.digest
                ? "matches-before"
                : "changed",
          retryAllowed: false,
        });
      } catch (error) {
        outcomes.push({ paperId: attempt.itemId, state: "unverified", reason: safeReason(error), retryAllowed: false });
      }
    }
    return {
      libraryId,
      accountId: current.accountId,
      outcomes,
      incompleteTail: journal.incompleteTail,
      retryAllowed: false,
      reconciliationOnly: true,
      warning: "Read-only state comparison does not override contradictory acknowledgments or authorize a retry",
    };
  }
}
