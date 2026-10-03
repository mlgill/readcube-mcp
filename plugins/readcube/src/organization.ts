import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ReadCubeError } from "./readcube.js";
import { organizationActionSchema, type OrganizationAction, type MetadataRepairFields } from "./organization-schema.js";
export { organizationActionSchema, type OrganizationAction, type MetadataRepairFields } from "./organization-schema.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export type OrganizationList = { id: string; collection_id: string; name: string; deleted: boolean; item_ids: string[]; parent_id?: string | null | undefined };
export type OrganizationPaper = { id: string; collection_id: string; deleted: boolean; article: Record<string, unknown>; user_data: { tags?: string[] | null | undefined; rating?: number | null | undefined; modified?: string | number | null | undefined }; list_ids: string[] };
export type OrganizationSource = {
  readonly sessionGeneration: number;
  listLists(libraryId: string): Promise<OrganizationList[]>;
  getPaper(libraryId: string, paperId: string): Promise<OrganizationPaper>;
  createOrganizationList(libraryId: string, name: string): Promise<{ listId: string }>;
  addOrganizationListItems(libraryId: string, listId: string, paperIds: string[]): Promise<unknown>;
  addOrganizationTags(libraryId: string, paperId: string, tags: string[]): Promise<unknown>;
  setOrganizationRating(libraryId: string, paperId: string, rating: number | null): Promise<unknown>;
  repairOrganizationMetadata(libraryId: string, paperId: string, fields: MetadataRepairFields): Promise<unknown>;
};
type Snapshot = { lists: OrganizationList[] | null; papers: OrganizationPaper[] };
type Plan = { libraryId: string; action: OrganizationAction; generation: number; before: Snapshot };
type OrganizationResult = { status: "verified" | "outcome-unknown"; libraryId: string; action: OrganizationAction;
  writeResponseFailed: boolean; writeFailureReason: string | null; retryAllowed: false; after?: Snapshot; reason?: string; recovery?: string; candidateListIds?: string[] };

const unique = (values: string[]) => [...new Set(values)];
const sorted = (values: string[]) => unique(values).sort();
function comparablePaper(paper: OrganizationPaper) {
  const value = structuredClone(paper);
  delete value.user_data.modified;
  value.list_ids = sorted(value.list_ids);
  if (Array.isArray(value.user_data.tags)) value.user_data.tags = sorted(value.user_data.tags);
  return value;
}
function comparableList(list: OrganizationList) {
  // List enumeration's item_ids is shallow (observed empty for populated lists).
  // Only affected current paper.list_ids establish membership in this workflow.
  const { item_ids: _shallowMembership, ...metadata } = list;
  return metadata;
}
const same = isDeepStrictEqual;
function targetKey(libraryId: string, action: OrganizationAction) {
  return JSON.stringify([libraryId, action.kind, action.kind === "create-list" ? action.name : action.kind === "add-list-items" ? action.listId : action.paperId]);
}

/** Process-local plans bind an explicit action to a session and live preconditions.
 * A consumed plan is never retried, even when a write's response is lost. */
export class OrganizationPlans {
  #plans = new Map<string, Plan>();
  #uncertain = new Set<string>();
  #receipts = new Map<string, { generation: number; result: OrganizationResult }>();
  constructor(private readonly source: OrganizationSource) {}
  clear() { this.#plans.clear(); this.#receipts.clear(); }

  async #snapshot(libraryId: string, action: OrganizationAction): Promise<Snapshot> {
    const lists = action.kind === "create-list" || action.kind === "add-list-items" ? await this.source.listLists(libraryId) : null;
    if (lists?.some(list => list.collection_id !== libraryId || list.deleted)) throw new ReadCubeError("record_identity_mismatch");
    if (lists && new Set(lists.map(list => list.id)).size !== lists.length) throw new ReadCubeError("duplicate_list_id");
    if (action.kind === "create-list" && lists!.some(list => list.name === action.name)) throw new ReadCubeError("organization_list_name_exists");
    if (action.kind === "add-list-items" && !lists!.some(list => list.id === action.listId)) throw new ReadCubeError("organization_list_not_found");
    const paperIds = action.kind === "create-list" ? [] : action.kind === "add-list-items" ? unique(action.paperIds) : [action.paperId];
    const papers = [];
    for (const paperId of paperIds) {
      const paper = await this.source.getPaper(libraryId, paperId);
      if (paper.id !== paperId || paper.collection_id !== libraryId || paper.deleted) throw new ReadCubeError("record_identity_mismatch");
      papers.push(paper);
    }
    return { lists, papers };
  }

  async preview(libraryId: string, input: OrganizationAction) {
    if (!id.safeParse(libraryId).success) throw new ReadCubeError("invalid_source_id");
    const parsed = organizationActionSchema.safeParse(input);
    if (!parsed.success) throw new ReadCubeError("invalid_organization_action");
    const action = parsed.data;
    if (this.#uncertain.has(targetKey(libraryId, action))) throw new ReadCubeError("organization_outcome_requires_reconciliation");
    if (action.kind === "add-list-items") action.paperIds = unique(action.paperIds);
    if (action.kind === "add-tags") action.tags = unique(action.tags);
    const generation = this.source.sessionGeneration;
    const before = await this.#snapshot(libraryId, action);
    if (generation !== this.source.sessionGeneration) throw new ReadCubeError("organization_session_changed");
    for (const [token, plan] of this.#plans) if (plan.generation !== generation) this.#plans.delete(token);
    if (this.#plans.size >= 20) throw new ReadCubeError("organization_plan_capacity");
    const planToken = randomUUID();
    this.#plans.set(planToken, { libraryId, action: structuredClone(action), generation, before: structuredClone(before) });
    return { planToken, libraryId, action, before, requiresConfirmation: true,
      scope: "One explicit action. Metadata repairs cover only title/authors/journal from stated evidence; provenance is user-supplied, not independently verified. No record/list deletion, tag replacement, identifier/custom-field/date repair." };
  }

  async confirm(planToken: string, confirmation: "apply"): Promise<OrganizationResult> {
    if (confirmation !== "apply") throw new ReadCubeError("organization_confirmation_required");
    const receipt = this.#receipts.get(planToken);
    if (receipt && receipt.generation === this.source.sessionGeneration) return structuredClone(receipt.result);
    const plan = this.#plans.get(planToken);
    if (!plan) throw new ReadCubeError("organization_plan_unavailable");
    this.#plans.delete(planToken);
    if (plan.generation !== this.source.sessionGeneration) throw new ReadCubeError("organization_session_changed");
    const key = targetKey(plan.libraryId, plan.action);
    if (this.#uncertain.has(key)) throw new ReadCubeError("organization_outcome_requires_reconciliation");
    const current = await this.#snapshot(plan.libraryId, plan.action);
    if (plan.generation !== this.source.sessionGeneration) throw new ReadCubeError("organization_session_changed");
    if (!same(current.papers, plan.before.papers) || !same(current.lists?.map(comparableList), plan.before.lists?.map(comparableList))) throw new ReadCubeError("organization_precondition_changed");
    if (this.#uncertain.has(key)) throw new ReadCubeError("organization_outcome_requires_reconciliation");
    this.#uncertain.add(key);
    const { libraryId, action, before } = plan;
    let writeResponseFailed = false;
    let writeFailureReason: string | null = null;
    let createdListId: string | null = null;
    let candidateListIds: string[] | undefined;
    const saveReceipt = (result: OrganizationResult) => {
      // Receipt retention has the same explicit 20-plan bound. Export receipts
      // before clearing/restarting; discarded receipts never enable replay.
      if (this.#receipts.size >= 20) this.#receipts.delete(this.#receipts.keys().next().value!);
      this.#receipts.set(planToken, { generation: plan.generation, result: structuredClone(result) });
      return result;
    };
    try {
      switch (action.kind) {
        case "create-list": createdListId = (await this.source.createOrganizationList(libraryId, action.name)).listId; break;
        case "add-list-items": {
          const additions = before.papers.filter(paper => !paper.list_ids.includes(action.listId)).map(paper => paper.id);
          if (additions.length) await this.source.addOrganizationListItems(libraryId, action.listId, additions);
          break;
        }
        case "add-tags": {
          const existing = before.papers[0]!.user_data.tags;
          const additions = action.tags.filter(tag => !Array.isArray(existing) || !existing.includes(tag));
          if (additions.length) await this.source.addOrganizationTags(libraryId, action.paperId, additions);
          break;
        }
        case "set-rating":
          if (before.papers[0]!.user_data.rating !== action.rating) await this.source.setOrganizationRating(libraryId, action.paperId, action.rating);
          break;
        case "repair-metadata": {
          const article = before.papers[0]!.article;
          const changes = Object.fromEntries(Object.entries(action.fields).filter(([field, value]) => !same(article[field], value))) as MetadataRepairFields;
          if (Object.keys(changes).length) await this.source.repairOrganizationMetadata(libraryId, action.paperId, changes);
          break;
        }
      }
    } catch (error) { writeResponseFailed = true; writeFailureReason = error instanceof ReadCubeError ? error.code : "organization_write_failed"; }
    // Read back once, including after transport failures. Never blindly replay.
    try {
      if (plan.generation !== this.source.sessionGeneration) throw new Error("session_changed");
      const afterLists = before.lists === null ? null : await this.source.listLists(libraryId);
      const afterPapers: OrganizationPaper[] = [];
      for (const paper of before.papers) afterPapers.push(await this.source.getPaper(libraryId, paper.id));
      if (plan.generation !== this.source.sessionGeneration) throw new Error("session_changed");
      if (afterLists?.some(list => list.collection_id !== libraryId || list.deleted) || afterLists && new Set(afterLists.map(list => list.id)).size !== afterLists.length || afterPapers.some((paper, i) => paper.id !== before.papers[i]!.id || paper.collection_id !== libraryId || paper.deleted)) throw new Error("identity_mismatch");
      let verified: boolean;
      if (action.kind === "create-list") {
        const previous = new Set(before.lists!.map(list => list.id));
        const created = afterLists!.filter(list => !previous.has(list.id));
        candidateListIds = created.filter(list => list.name === action.name).map(list => list.id);
        verified = createdListId !== null && afterLists!.length === before.lists!.length + 1 && created.length === 1 && created[0]!.id === createdListId && created[0]!.name === action.name && created[0]!.parent_id === null
          && before.lists!.every(list => same(comparableList(list), comparableList(afterLists!.find(after => after.id === list.id)!)));
      } else {
        const expected = structuredClone(before.papers);
        for (const paper of expected) {
          if (action.kind === "add-list-items") paper.list_ids = unique([...paper.list_ids, action.listId]);
          if (action.kind === "add-tags") paper.user_data.tags = unique([...(Array.isArray(paper.user_data.tags) ? paper.user_data.tags : []), ...action.tags]);
          if (action.kind === "set-rating") paper.user_data.rating = action.rating;
          if (action.kind === "repair-metadata") paper.article = { ...paper.article, ...action.fields };
        }
        verified = expected.every((paper, i) => same(comparablePaper(paper), comparablePaper(afterPapers[i]!)));
        if (action.kind === "add-list-items") {
          const expectedLists = before.lists!;
          verified = verified && afterLists!.length === expectedLists.length
            && expectedLists.every(list => same(comparableList(list), comparableList(afterLists!.find(after => after.id === list.id)!)));
        }
      }
      if (verified) this.#uncertain.delete(key);
      return saveReceipt({ status: verified ? "verified" : "outcome-unknown", libraryId, action, writeResponseFailed, writeFailureReason,
        retryAllowed: false, ...(verified ? { after: { lists: afterLists, papers: afterPapers } } : { reason: action.kind === "create-list" && createdListId === null ? "organization_created_list_id_unavailable" : "organization_readback_mismatch",
          ...(candidateListIds === undefined ? {} : { candidateListIds }),
          recovery: "Preserve this receipt. Inspect affected get_paper list_ids/tags/rating and list_lists metadata; reconcile before any manual retry. Candidate list IDs are not ownership or cleanup authorization." }) });
    } catch (error) {
      return saveReceipt({ status: "outcome-unknown", libraryId, action, writeResponseFailed, writeFailureReason, retryAllowed: false,
        reason: error instanceof ReadCubeError ? error.code : "organization_readback_failed",
        recovery: "Preserve this receipt. Restore read access and inspect the exact target; a failed response does not prove the write failed. Reconcile before any manual retry, including after restart." });
    }
  }
}
