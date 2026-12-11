import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { DurableJournal } from "./durable-journal.js";
import { managementFailure } from "./list-management.js";
import type { OrganizationPaper } from "./organization.js";
import { ReadCubeError } from "./readcube.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const tag = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim() === value);
const transportTags = z.array(tag).max(100);
export const tagInventorySchema = z
  .object({ libraryId: id, pageSize: z.number().int().min(1).max(100), maxPages: z.number().int().min(1).max(50) })
  .strict();
export const tagConsolidationSchema = tagInventorySchema
  .extend({
    mappings: z
      .array(z.object({ from: tag, to: tag }).strict())
      .min(1)
      .max(1000),
    selectedPaperIds: z.array(id).min(1).max(10000),
  })
  .strict();
type Scope = z.infer<typeof tagInventorySchema>;
export type TagSource = {
  readonly sessionGeneration: number;
  scanPapers(input: Scope & { cursor: null }): Promise<{
    papers: OrganizationPaper[];
    complete: boolean;
    sourceTotal: number | null;
    scannedTotal: number;
    nextCursor: string | null;
  }>;
  discardSearch(cursor: string | null): void;
  getPaper(libraryId: string, paperId: string): Promise<OrganizationPaper>;
  setManagementTags(libraryId: string, paperId: string, tags: string[]): Promise<unknown>;
  assertTagWritePermission(libraryId: string): Promise<{ accountId: string }>;
};
function need(value: unknown, code: string): asserts value {
  if (!value) throw new ReadCubeError(code);
}
function comparable(paper: OrganizationPaper) {
  const result = structuredClone(paper);
  delete result.user_data.modified;
  result.list_ids.sort();
  if (Array.isArray(result.user_data.tags)) result.user_data.tags.sort();
  return result;
}
const same = (a: OrganizationPaper, b: OrganizationPaper) => isDeepStrictEqual(comparable(a), comparable(b));
async function stableScan(source: TagSource, scope: Scope) {
  async function scan() {
    const result = await source.scanPapers({ ...scope, cursor: null });
    source.discardSearch(result.nextCursor);
    need(
      result.complete && result.sourceTotal === result.scannedTotal && result.papers.length <= result.scannedTotal,
      "tag_inventory_incomplete",
    );
    need(new Set(result.papers.map((p) => p.id)).size === result.papers.length, "tag_inventory_duplicate_identity");
    need(
      result.papers.every((p) => p.collection_id === scope.libraryId && !p.deleted),
      "tag_inventory_identity_mismatch",
    );
    return {
      papers: result.papers.map(comparable).sort((a, b) => a.id.localeCompare(b.id)),
      sourceTotal: result.sourceTotal,
    };
  }
  const generation = source.sessionGeneration;
  const first = await scan();
  const second = await scan();
  need(generation === source.sessionGeneration && isDeepStrictEqual(first, second), "tag_inventory_changed");
  return second.papers;
}
export async function inventoryTags(source: TagSource, request: Scope) {
  const scope = tagInventorySchema.parse(request);
  const papers = await stableScan(source, scope);
  const tags = new Map<string, string[]>();
  const unknownTagRecordIds = papers.filter((p) => !Array.isArray(p.user_data.tags)).map((p) => p.id);
  for (const paper of papers)
    if (Array.isArray(paper.user_data.tags))
      for (const tag of new Set(paper.user_data.tags)) {
        const ids = tags.get(tag);
        if (ids) ids.push(paper.id);
        else tags.set(tag, [paper.id]);
      }
  return {
    libraryId: scope.libraryId,
    complete: unknownTagRecordIds.length === 0,
    scanComplete: true,
    unknownTagRecordIds,
    countsCoverKnownTagsOnly: unknownTagRecordIds.length > 0,
    paperCount: papers.length,
    tags: [...tags]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, paperIds]) => ({ name, count: paperIds.length, paperIds })),
    hierarchyInferred: false,
  };
}
type Change = { paperId: string; before: OrganizationPaper; expected: OrganizationPaper };
type Plan = {
  accountId: string;
  libraryId: string;
  generation: number;
  changes: Change[];
  mappings: { from: string; to: string }[];
};
export class TagManagementPlans {
  #plans = new Map<string, Plan>();
  constructor(
    private readonly source: TagSource,
    private readonly journalDirectory: string,
  ) {}
  clear() {
    this.#plans.clear();
  }
  async preview(request: z.infer<typeof tagConsolidationSchema>) {
    const input = tagConsolidationSchema.parse(request);
    need(new Set(input.selectedPaperIds).size === input.selectedPaperIds.length, "tag_duplicate_selection");
    const mappings = new Map(input.mappings.map((m) => [m.from, m.to]));
    need(
      mappings.size === input.mappings.length && input.mappings.every((m) => m.from !== m.to),
      "tag_mapping_ambiguous",
    );
    // Simultaneous explicit substitutions; chains/cycles are never silently interpreted.
    need(
      input.mappings.every((m) => !mappings.has(m.to)),
      "tag_mapping_chain_or_cycle",
    );
    const access = await this.source.assertTagWritePermission(input.libraryId);
    need(typeof access.accountId === "string" && access.accountId.length > 0, "tag_account_unknown");
    const generation = this.source.sessionGeneration;
    const papers = await stableScan(this.source, {
      libraryId: input.libraryId,
      pageSize: input.pageSize,
      maxPages: input.maxPages,
    });
    need(
      input.selectedPaperIds.every((id) => papers.some((p) => p.id === id)),
      "tag_selection_missing",
    );
    need(
      input.mappings.every((m) => papers.some((p) => p.user_data.tags?.includes(m.from))),
      "tag_mapping_source_missing",
    );
    const changes: Change[] = [];
    for (const paper of papers.filter((p) => input.selectedPaperIds.includes(p.id))) {
      need(Array.isArray(paper.user_data.tags), "tag_selected_record_unknown_tags");
      const expected = structuredClone(paper);
      expected.user_data.tags = [
        ...new Set(paper.user_data.tags!.map((tag) => (mappings.has(tag) ? mappings.get(tag)! : tag))),
      ].sort();
      transportTags.parse(expected.user_data.tags);
      if (!same(paper, expected)) changes.push({ paperId: paper.id, before: paper, expected });
    }
    need(generation === this.source.sessionGeneration, "tag_session_changed");
    const planToken = randomUUID();
    const plan = {
      accountId: access.accountId,
      libraryId: input.libraryId,
      generation,
      changes,
      mappings: input.mappings,
    };
    this.#plans.set(planToken, structuredClone(plan));
    return {
      planToken,
      ...structuredClone(plan),
      unknownTagRecordIds: papers.filter((p) => !Array.isArray(p.user_data.tags)).map((p) => p.id),
      requiresConfirmation: true,
      undo: "Only a separately previewed, concurrently guarded exact restoration; alias merges have no global inverse.",
    };
  }
  async confirm(planToken: string, confirmation: "apply") {
    need(confirmation === "apply", "tag_confirmation_required");
    const plan = this.#plans.get(planToken);
    need(plan, "tag_plan_unavailable");
    this.#plans.delete(planToken);
    need(plan.generation === this.source.sessionGeneration, "tag_session_changed");
    need(
      (await this.source.assertTagWritePermission(plan.libraryId)).accountId === plan.accountId,
      "tag_account_changed",
    );
    // Validate the whole batch before its first write, then each item just before dispatch.
    for (const change of plan.changes)
      need(same(await this.source.getPaper(plan.libraryId, change.paperId), change.before), "tag_precondition_changed");
    const journal = await DurableJournal.reserve(this.journalDirectory, planToken, {
      kind: "tag-consolidation",
      ...plan,
      scopeKey: JSON.stringify([plan.accountId, plan.libraryId]),
      targetKeys: plan.changes.map((c) => "paper:" + c.paperId),
    });
    const outcomes: { paperId: string; status: string; writeResponseFailed: boolean }[] = [];
    // stopReasonCode names the failed check (for example permission_denied or tag_account_changed); stopReason keeps its original values.
    let stopReason: string | null = null,
      stopReasonCode: string | null = null;
    try {
      for (const change of plan.changes) {
        try {
          if (
            plan.generation !== this.source.sessionGeneration ||
            !same(await this.source.getPaper(plan.libraryId, change.paperId), change.before)
          ) {
            stopReason = "precondition-changed";
            break;
          }
          need(
            (await this.source.assertTagWritePermission(plan.libraryId)).accountId === plan.accountId,
            "tag_account_changed",
          );
          need(plan.generation === this.source.sessionGeneration, "tag_session_changed");
        } catch (error) {
          stopReason = "permission-or-precondition-check-failed";
          stopReasonCode = managementFailure(error);
          break;
        }
        await journal.markAttempt(change.paperId, change.before, change.expected);
        let failed = false;
        try {
          await this.source.setManagementTags(plan.libraryId, change.paperId, change.expected.user_data.tags!);
        } catch {
          failed = true;
        }
        let verified = false;
        try {
          verified =
            plan.generation === this.source.sessionGeneration &&
            same(await this.source.getPaper(plan.libraryId, change.paperId), change.expected);
        } catch {
          /* unknown remains unknown */
        }
        const outcome = {
          paperId: change.paperId,
          status: verified && !failed ? "verified" : "outcome-unknown",
          matchesExpected: verified,
          writeResponseFailed: failed,
        };
        await journal.recordOutcome(change.paperId, outcome);
        outcomes.push(outcome);
        if (!verified || failed) {
          stopReason = "write-or-readback-unverified";
          break;
        }
      }
      const receipt = {
        planToken,
        libraryId: plan.libraryId,
        status: outcomes.some((o) => o.status === "outcome-unknown")
          ? "outcome-unknown"
          : stopReason !== null
            ? "partial"
            : "verified",
        stopReason,
        stopReasonCode,
        outcomes,
        notAttemptedPaperIds: plan.changes
          .filter((c) => !outcomes.some((o) => o.paperId === c.paperId))
          .map((c) => c.paperId),
        journalPath: journal.path,
        retryAllowed: false,
      };
      await journal.finish(receipt);
      return receipt;
    } finally {
      await journal.close();
    }
  }
  async previewRestoration(path: string, libraryId: string, selectedPaperIds: string[]) {
    id.parse(libraryId);
    z.array(id).min(1).max(10000).parse(selectedPaperIds);
    need(new Set(selectedPaperIds).size === selectedPaperIds.length, "tag_duplicate_selection");
    const journal = await DurableJournal.read(path);
    const intent = journal.intent as Plan & { kind: string };
    need(
      intent.kind === "tag-consolidation" &&
        intent.libraryId === libraryId &&
        !journal.incompleteTail &&
        Object.hasOwn(journal, "receipt"),
      "tag_restoration_receipt_ineligible",
    );
    const generation = this.source.sessionGeneration;
    need((await this.source.assertTagWritePermission(libraryId)).accountId === intent.accountId, "tag_account_changed");
    const changes: Change[] = [];
    for (const paperId of selectedPaperIds) {
      const attempt = journal.attempts.find((a) => a.itemId === paperId);
      need(
        attempt &&
          attempt.outcome !== null &&
          typeof attempt.outcome === "object" &&
          "status" in attempt.outcome &&
          attempt.outcome.status === "verified",
        "tag_restoration_requires_verified_item",
      );
      need(
        !("writeResponseFailed" in attempt.outcome && attempt.outcome.writeResponseFailed === true) &&
          !("writeFailureReason" in attempt.outcome && attempt.outcome.writeFailureReason != null),
        "tag_restoration_requires_verified_item",
      );
      const before = attempt.before as OrganizationPaper;
      const expected = attempt.expected as OrganizationPaper;
      const intended = intent.changes.find((change) => change.paperId === paperId);
      need(
        intended && same(intended.before, before) && same(intended.expected, expected),
        "tag_restoration_intent_mismatch",
      );
      need(
        before.id === paperId &&
          expected.id === paperId &&
          before.collection_id === libraryId &&
          expected.collection_id === libraryId &&
          Array.isArray(before.user_data.tags),
        "tag_restoration_identity_mismatch",
      );
      const current = await this.source.getPaper(libraryId, paperId);
      need(same(current, expected), "tag_restoration_precondition_changed");
      const restored = structuredClone(current);
      restored.user_data.tags = structuredClone(before.user_data.tags);
      transportTags.parse(restored.user_data.tags);
      changes.push({ paperId, before: current, expected: restored });
    }
    need(generation === this.source.sessionGeneration, "tag_session_changed");
    const plan: Plan = { accountId: intent.accountId, libraryId, generation, changes, mappings: [] };
    const planToken = randomUUID();
    this.#plans.set(planToken, structuredClone(plan));
    return {
      planToken,
      ...structuredClone(plan),
      restoresJournalPath: path,
      requiresConfirmation: true,
      scope: "Exact per-record tags only; any concurrent projected metadata or membership change blocks restoration.",
    };
  }
  async reconcile(path: string, libraryId: string) {
    const journal = await DurableJournal.read(path);
    const intent = journal.intent as Plan & { kind: string };
    need(intent.kind === "tag-consolidation" && intent.libraryId === libraryId, "tag_receipt_scope_mismatch");
    need((await this.source.assertTagWritePermission(libraryId)).accountId === intent.accountId, "tag_account_changed");
    const outcomes = [];
    for (const attempt of journal.attempts) {
      let status = "readback-unavailable";
      try {
        const current = await this.source.getPaper(libraryId, attempt.itemId);
        status = same(current, attempt.expected as OrganizationPaper)
          ? "matches-expected"
          : same(current, attempt.before as OrganizationPaper)
            ? "matches-before"
            : "changed";
      } catch {
        /* read-only */
      }
      outcomes.push({ paperId: attempt.itemId, status });
    }
    return {
      journalPath: path,
      libraryId,
      outcomes,
      retryAllowed: false,
      readOnly: true,
      incompleteTail: journal.incompleteTail,
    };
  }
}
