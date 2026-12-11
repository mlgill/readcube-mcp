import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ReadCubeError, type ReadCubeClient } from "./readcube.js";
import { readCompleteLibrary } from "./library-search.js";
import { manualRecordSchema, type ManualRecord } from "./record-schema.js";
export { manualRecordSchema } from "./record-schema.js";

type Source = Pick<
  ReadCubeClient,
  | "sessionGeneration"
  | "connected"
  | "listLibraries"
  | "scanPapers"
  | "discardSearch"
  | "createManualRecord"
  | "getPaper"
>;
type Budget = { pageSize: number; maxPages: number };
type Receipt = {
  libraryId: string;
  attemptedPaperId: string;
  status: "verified" | "outcome-unknown" | "not-attempted";
  reason: string;
  writeFailureReason: string | null;
  retryAllowed: false;
  input: ManualRecord;
};
type Plan = {
  libraryId: string;
  paperId: string;
  input: ManualRecord;
  generation: number;
  budget: Budget;
  consumed: boolean;
  receipt?: Receipt;
};
const signature = (input: ManualRecord) =>
  JSON.stringify([
    input.article.title.normalize("NFKC").toLowerCase(),
    input.article.authors.map((author) => author.normalize("NFKC").toLowerCase()).sort(),
    input.article.year,
  ]);
// Live manual creation canonicalizes a supplied year string to a number. The
// full read schema accepts both; no other field gets coercive comparison.
const sameArticleField = (field: string, actual: unknown, expected: unknown) =>
  field === "year" && (typeof actual === "number" || typeof actual === "string")
    ? String(actual) === expected
    : isDeepStrictEqual(actual, expected);

/** Manual records have no identifier-based resolution or merging. An exact
 * title/author/year collision blocks creation, never silently adopts a paper. */
export class ManualRecordPlans {
  #plans = new Map<string, Plan>();
  #uncertain = new Set<string>();
  constructor(private readonly source: Source) {}
  clear() {
    this.#plans.clear();
  }
  async #check(libraryId: string, input: ManualRecord, budget: Budget) {
    const libraries = await this.source.listLibraries();
    if (!libraries.some((library) => library.id === libraryId && library.status === "active"))
      throw new ReadCubeError("import_library_not_accessible");
    const scan = await readCompleteLibrary(this.source, { libraryId, ...budget });
    const key = signature(input);
    if (
      scan.papers.some((paper) => {
        if (
          typeof paper.article.title !== "string" ||
          paper.article.title.normalize("NFKC").toLowerCase() !== input.article.title.normalize("NFKC").toLowerCase()
        )
          return false;
        if (
          !Array.isArray(paper.article.authors) ||
          (typeof paper.article.year !== "string" && typeof paper.article.year !== "number")
        )
          return true;
        return (
          signature({
            article: {
              title: paper.article.title,
              authors: paper.article.authors,
              year: String(paper.article.year),
              journal: "",
            },
            custom_metadata: { date: "" },
          }) === key
        );
      })
    )
      throw new ReadCubeError("manual_record_duplicate_candidate");
    return scan.papers.length;
  }
  async preview(libraryId: string, raw: ManualRecord, budget: Budget) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(libraryId)) throw new ReadCubeError("invalid_source_id");
    const parsed = manualRecordSchema.safeParse(raw);
    if (!parsed.success) throw new ReadCubeError("invalid_manual_record");
    const input = parsed.data;
    if (this.#plans.size >= 20) throw new ReadCubeError("too_many_import_plans");
    const key = JSON.stringify([libraryId, signature(input)]);
    if (this.#uncertain.has(key)) throw new ReadCubeError("manual_record_outcome_requires_reconciliation");
    const generation = this.source.sessionGeneration;
    const libraryCount = await this.#check(libraryId, input, budget);
    if (generation !== this.source.sessionGeneration || !this.source.connected)
      throw new ReadCubeError("import_session_changed");
    const planToken = randomUUID(),
      paperId = randomUUID();
    this.#plans.set(planToken, {
      libraryId,
      paperId,
      input: structuredClone(input),
      generation,
      budget: { ...budget },
      consumed: false,
    });
    return {
      planToken,
      libraryId,
      attemptedPaperId: paperId,
      input,
      libraryCount,
      complete: true,
      requiresConfirmation: true,
      duplicatePolicy:
        "Exact normalized title/author/year candidates, and same-title records with missing author/year evidence, block creation; no fuzzy identity claim",
      resolve: false,
      merge: false,
      files: false,
    };
  }
  async confirm(planToken: string, approval: "apply"): Promise<Receipt> {
    if (approval !== "apply") throw new ReadCubeError("import_approval_required");
    const plan = this.#plans.get(planToken);
    if (!plan) throw new ReadCubeError("invalid_import_plan");
    if (!this.source.connected || plan.generation !== this.source.sessionGeneration)
      throw new ReadCubeError("import_session_changed");
    if (plan.receipt) return structuredClone(plan.receipt);
    if (plan.consumed) throw new ReadCubeError("import_plan_already_consumed");
    plan.consumed = true;
    const base = {
      libraryId: plan.libraryId,
      attemptedPaperId: plan.paperId,
      input: structuredClone(plan.input),
      retryAllowed: false as const,
    };
    const save = (receipt: Receipt) => {
      plan.receipt = structuredClone(receipt);
      return receipt;
    };
    try {
      await this.#check(plan.libraryId, plan.input, plan.budget);
    } catch (error) {
      return save({
        ...base,
        status: "not-attempted",
        reason: error instanceof ReadCubeError ? error.code : "duplicate_recheck_failed",
        writeFailureReason: null,
      });
    }
    if (plan.generation !== this.source.sessionGeneration || !this.source.connected)
      return save({ ...base, status: "not-attempted", reason: "import_session_changed", writeFailureReason: null });
    const key = JSON.stringify([plan.libraryId, signature(plan.input)]);
    this.#uncertain.add(key);
    let writeFailureReason: string | null = null;
    try {
      await this.source.createManualRecord(plan.libraryId, plan.paperId, plan.input);
    } catch (error) {
      writeFailureReason = error instanceof ReadCubeError ? error.code : "create_failed";
    }
    try {
      const paper = await this.source.getPaper(plan.libraryId, plan.paperId);
      if (
        plan.generation !== this.source.sessionGeneration ||
        paper.id !== plan.paperId ||
        paper.collection_id !== plan.libraryId ||
        paper.deleted ||
        Object.entries(plan.input.article).some(
          ([field, value]) => !sameArticleField(field, paper.article[field as keyof typeof paper.article], value),
        ) ||
        paper.custom_metadata?.date !== plan.input.custom_metadata.date ||
        Object.values(paper.ext_ids).some((value) => value !== null && value !== "") ||
        paper.files.length ||
        paper.list_ids.length
      )
        throw new ReadCubeError("manual_record_readback_mismatch");
      if (writeFailureReason === "import_response_identity_mismatch")
        throw new ReadCubeError("import_response_identity_mismatch");
      this.#uncertain.delete(key);
      return save({
        ...base,
        status: "verified",
        reason: writeFailureReason === null ? "exact_record_verified" : "exact_record_verified_after_write_failure",
        writeFailureReason,
      });
    } catch (error) {
      return save({
        ...base,
        status: "outcome-unknown",
        reason: error instanceof ReadCubeError ? error.code : "readback_failed",
        writeFailureReason,
      });
    }
  }
}

/** A restart never replays creation or infers ownership from a matching title. */
export async function reconcileManualRecordReceipt(
  source: Pick<Source, "sessionGeneration" | "getPaper">,
  raw: unknown,
) {
  const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
  const parsed = z
    .object({
      libraryId: id,
      attemptedPaperId: id,
      input: manualRecordSchema,
      writeFailureReason: z.string().nullable(),
    })
    .safeParse(raw);
  if (!parsed.success) throw new ReadCubeError("invalid_manual_record_receipt");
  const receipt = parsed.data,
    generation = source.sessionGeneration;
  try {
    const paper = await source.getPaper(receipt.libraryId, receipt.attemptedPaperId);
    const matches =
      generation === source.sessionGeneration &&
      paper.id === receipt.attemptedPaperId &&
      paper.collection_id === receipt.libraryId &&
      !paper.deleted &&
      Object.entries(receipt.input.article).every(([field, value]) =>
        sameArticleField(field, paper.article[field as keyof typeof paper.article], value),
      ) &&
      paper.custom_metadata?.date === receipt.input.custom_metadata.date &&
      Object.values(paper.ext_ids).every((value) => value === null || value === "") &&
      !paper.files.length &&
      !paper.list_ids.length;
    const conflict = receipt.writeFailureReason === "import_response_identity_mismatch";
    return {
      status: matches && !conflict ? "matches-approved-result" : "requires-investigation",
      attemptedPaperId: receipt.attemptedPaperId,
      retryAllowed: false,
      exactRecordMatches: matches,
      reason: conflict
        ? "import_response_identity_mismatch"
        : matches
          ? "Exact active attempted record matches supplied metadata; no creation replay"
          : "manual_record_readback_mismatch",
    };
  } catch (error) {
    return {
      status: "requires-investigation",
      attemptedPaperId: receipt.attemptedPaperId,
      retryAllowed: false,
      reason: error instanceof ReadCubeError ? error.code : "readback_failed",
    };
  }
}
