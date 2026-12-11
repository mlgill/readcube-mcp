import { randomUUID } from "node:crypto";
import { normalizeDoi, normalizeDois } from "./doi.js";
import { ReadCubeError, type ReadCubeClient } from "./readcube.js";

type ScanOptions = { pageSize: number; maxPages: number };
type Candidate = { doi: string; existingPaperIds: string[]; uncertain: boolean };
type Outcome = {
  doi: string;
  status: "imported" | "already_present" | "uncertain" | "not_attempted";
  paperIds: string[];
  reason: string;
  writeFailureReason?: string | null;
};
type Result = { libraryId: string; outcomes: Outcome[]; retryPolicy: string };
type Plan = {
  libraryId: string;
  candidates: Candidate[];
  options: ScanOptions;
  generation: number;
  used: boolean;
  result?: Result;
};

// Tokens and receipts are process-local. Never automatically repeat an uncertain
// create: a lost response can still represent a successful remote write.
export class DoiImporter {
  #plans = new Map<string, Plan>();
  #uncertain = new Set<string>();
  constructor(private readonly client: ReadCubeClient) {}

  clearPlans() {
    this.#plans.clear();
  }

  async #scan(libraryId: string, options: ScanOptions) {
    const scan = await this.client.search({ libraryId, query: null, field: "title", cursor: null, ...options });
    if (!scan.complete) {
      this.client.discardSearch(scan.nextCursor);
      throw new ReadCubeError("import_requires_complete_library_scan");
    }
    const byDoi = new Map<string, string[]>();
    for (const paper of scan.papers) {
      const doi = typeof paper.ext_ids.doi === "string" ? normalizeDoi(paper.ext_ids.doi).normalized : null;
      if (doi) byDoi.set(doi, [...(byDoi.get(doi) ?? []), paper.id]);
    }
    return byDoi;
  }

  async preview(libraryId: string, dois: string[], options: ScanOptions) {
    if (!dois.length || dois.length > 100) throw new ReadCubeError("invalid_import_batch_size");
    const normalized = normalizeDois(dois);
    if (normalized.results.some((doi) => !doi.valid)) throw new ReadCubeError("invalid_doi");
    const libraries = await this.client.listLibraries();
    if (!libraries.some((library) => library.id === libraryId && library.status === "active"))
      throw new ReadCubeError("import_library_not_accessible");
    if (this.#plans.size >= 20) throw new ReadCubeError("too_many_import_plans");
    const existing = await this.#scan(libraryId, options);
    const candidates = normalized.uniqueDois.map((doi) => ({
      doi,
      existingPaperIds: existing.get(doi) ?? [],
      uncertain: this.#uncertain.has(`${libraryId}:${doi}`),
    }));
    const planToken = randomUUID();
    this.#plans.set(planToken, {
      libraryId,
      candidates: structuredClone(candidates),
      options: { ...options },
      generation: this.client.sessionGeneration,
      used: false,
    });
    return {
      libraryId,
      planToken,
      candidates,
      inputs: normalized.results,
      complete: true,
      scope: "All active records in the selected library; exact normalized DOI matching",
      metadataResolution: "ReadCube resolves metadata on creation; DOI syntax does not prove resolution",
      confirmation: "Confirm this exact plan token only after approval. No lists, merges or file downloads.",
    };
  }

  async confirm(planToken: string, approved: boolean): Promise<Result> {
    if (approved !== true) throw new ReadCubeError("import_approval_required");
    const plan = this.#plans.get(planToken);
    if (!plan) throw new ReadCubeError("invalid_import_plan");
    if (!this.client.connected || plan.generation !== this.client.sessionGeneration)
      throw new ReadCubeError("import_session_changed");
    if (plan.result) return plan.result;
    if (plan.used) throw new ReadCubeError("import_plan_already_consumed");
    plan.used = true;
    const outcomes: Outcome[] = [];
    let stopped = false;
    for (const candidate of plan.candidates) {
      if (stopped) {
        outcomes.push({
          doi: candidate.doi,
          status: "not_attempted",
          paperIds: [],
          reason: "prior_operation_stopped_batch",
        });
        continue;
      }
      const key = `${plan.libraryId}:${candidate.doi}`;
      let existing: string[];
      try {
        existing = (await this.#scan(plan.libraryId, plan.options)).get(candidate.doi) ?? [];
      } catch (error) {
        outcomes.push({
          doi: candidate.doi,
          status: "not_attempted",
          paperIds: [],
          reason: error instanceof ReadCubeError ? error.code : "duplicate_recheck_failed",
        });
        stopped = true;
        continue;
      }
      if (existing.length) {
        outcomes.push({
          doi: candidate.doi,
          status: "already_present",
          paperIds: existing,
          reason: "exact_doi_present_at_recheck",
        });
        continue;
      }
      // A preview never authorizes replacing a record removed since preview.
      if (candidate.existingPaperIds.length || this.#uncertain.has(key)) {
        outcomes.push({
          doi: candidate.doi,
          status: "not_attempted",
          paperIds: [],
          reason: candidate.existingPaperIds.length ? "preview_record_removed" : "prior_create_outcome_uncertain",
        });
        continue;
      }
      const paperId = randomUUID();
      // Record uncertainty before dispatch, including response/schema/readback failures.
      this.#uncertain.add(key);
      let writeFailureReason: string | null = null;
      try {
        await this.client.createDoiRecord(plan.libraryId, paperId, candidate.doi);
      } catch (error) {
        writeFailureReason = error instanceof ReadCubeError ? error.code : "create_failed";
      }
      // Independently read the exact attempted ID once even when the write
      // response is lost or rejected by the existing schema. Never repeat POST.
      try {
        if (plan.generation !== this.client.sessionGeneration) throw new ReadCubeError("import_session_changed");
        const paper = await this.client.getPaper(plan.libraryId, paperId);
        if (plan.generation !== this.client.sessionGeneration) throw new ReadCubeError("import_session_changed");
        if (paper.id !== paperId || paper.collection_id !== plan.libraryId || paper.deleted)
          throw new ReadCubeError("import_record_readback_mismatch");
        if (typeof paper.ext_ids.doi !== "string" || normalizeDoi(paper.ext_ids.doi).normalized !== candidate.doi)
          throw new ReadCubeError("import_doi_readback_mismatch");
        // Explicit merge, unsaved or response-identity conflicts contradict the
        // create contract; a matching diagnostic read cannot erase that evidence.
        if (writeFailureReason === "import_response_identity_mismatch")
          throw new ReadCubeError("import_response_identity_mismatch");
        this.#uncertain.delete(key);
        outcomes.push({
          doi: candidate.doi,
          status: "imported",
          paperIds: [paperId],
          writeFailureReason,
          reason:
            writeFailureReason === null
              ? "exact_id_and_doi_readback_verified"
              : "exact_id_and_doi_readback_verified_after_write_failure",
        });
        // A changed write contract warrants inspection before further dispatch,
        // even when the exact record can be recovered by its independent read.
        if (writeFailureReason !== null) stopped = true;
      } catch (error) {
        outcomes.push({
          doi: candidate.doi,
          status: "uncertain",
          paperIds: [paperId],
          writeFailureReason,
          reason: error instanceof ReadCubeError ? error.code : "readback_failed",
        });
        stopped = true;
      }
    }
    plan.result = {
      libraryId: plan.libraryId,
      outcomes,
      retryPolicy:
        "Consumed tokens return the same receipt. Uncertain creates are blocked in this process; inspect the exact record before any manual retry. After restart, inspect previous receipts before creating a new plan.",
    };
    return plan.result;
  }
}
