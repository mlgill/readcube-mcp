import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ReadCubeError } from "./readcube.js";
import {
  organizationActionSchema,
  type OrganizationAction,
  type MetadataRepairFields,
  type RecordMetadataFields,
} from "./organization-schema.js";
export { organizationActionSchema, type OrganizationAction, type MetadataRepairFields } from "./organization-schema.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export type OrganizationList = {
  id: string;
  collection_id: string;
  name: string;
  deleted: boolean;
  item_ids: string[];
  parent_id?: string | null | undefined;
};
export type OrganizationPaper = {
  id: string;
  collection_id: string;
  deleted: boolean;
  article: Record<string, unknown>;
  user_data: {
    tags?: string[] | null | undefined;
    rating?: number | null | undefined;
    modified?: string | number | null | undefined;
  };
  list_ids: string[];
};
export type OrganizationSource = {
  readonly sessionGeneration: number;
  listLists(libraryId: string): Promise<OrganizationList[]>;
  getPaper(libraryId: string, paperId: string): Promise<OrganizationPaper>;
  createOrganizationList(libraryId: string, name: string): Promise<{ listId: string }>;
  addOrganizationListItems(libraryId: string, listId: string, paperIds: string[]): Promise<unknown>;
  renameOrganizationList(libraryId: string, listId: string, name: string): Promise<unknown>;
  removeOrganizationListItems(libraryId: string, listId: string, paperIds: string[]): Promise<unknown>;
  setOrganizationTags(libraryId: string, paperId: string, tags: string[]): Promise<unknown>;
  addOrganizationTags(libraryId: string, paperId: string, tags: string[]): Promise<unknown>;
  setOrganizationRating(libraryId: string, paperId: string, rating: number | null): Promise<unknown>;
  repairOrganizationMetadata(libraryId: string, paperId: string, fields: MetadataRepairFields): Promise<unknown>;
  repairOrganizationRecordFields?(libraryId: string, paperId: string, fields: RecordMetadataFields): Promise<unknown>;
  reparentOrganizationList?(libraryId: string, listId: string, parentId: string | null): Promise<unknown>;
};
export type OrganizationSnapshot = { lists: OrganizationList[] | null; papers: OrganizationPaper[] };
type Snapshot = OrganizationSnapshot;
type Plan = { libraryId: string; action: OrganizationAction; generation: number; before: Snapshot };
type OrganizationResult = {
  status: "verified" | "outcome-unknown";
  libraryId: string;
  action: OrganizationAction;
  writeResponseFailed: boolean;
  writeFailureReason: string | null;
  retryAllowed: false;
  before: Snapshot;
  expected: Snapshot;
  after?: Snapshot;
  reason?: string;
  recovery?: string;
  candidateListIds?: string[];
  steps: {
    paperId: string;
    stage: string;
    status: "verified" | "outcome-unknown";
    writeFailureReason: string | null;
  }[];
  paperOutcomes: {
    paperId: string;
    status: "verified" | "unchanged" | "partial-or-changed" | "readback-unavailable";
  }[];
  attemptedPaperIds: string[];
  notAttemptedPaperIds: string[];
};

const unique = (values: string[]) => [...new Set(values)];
const sorted = (values: string[]) => unique(values).sort();
function comparablePaper(paper: OrganizationPaper) {
  const value = structuredClone(paper);
  delete value.user_data.modified;
  if (typeof value.article.year === "number") value.article.year = String(value.article.year);
  value.list_ids = sorted(value.list_ids);
  if (Array.isArray(value.user_data.tags)) value.user_data.tags = sorted(value.user_data.tags);
  return value;
}
function comparableList(list: OrganizationList) {
  // List enumeration's item_ids is shallow (observed empty for populated lists).
  // Only affected current paper.list_ids establish membership in this workflow.
  const { item_ids: _shallowMembership, ...metadata } = list;
  // Published mapListData and live root-list rename both use absent/null parent
  // to represent a root list. A non-null parent still compares exactly.
  if (metadata.parent_id === undefined) metadata.parent_id = null;
  return metadata;
}
const comparableLists = (lists: OrganizationList[]) =>
  lists.map(comparableList).sort((a, b) => a.id.localeCompare(b.id));
const same = isDeepStrictEqual;
function targetKey(libraryId: string, action: OrganizationAction) {
  return "paperId" in action || "paperIds" in action
    ? paperIds(action).map((paperId) => JSON.stringify([libraryId, "paper", paperId]))
    : [JSON.stringify([libraryId, "list", action.kind === "create-list" ? action.name : action.listId])];
}

const usesLists = (action: OrganizationAction) =>
  ["create-list", "rename-list", "reparent-list", "add-list-items", "remove-list-items", "move-list-items"].includes(
    action.kind,
  );
function paperIds(action: OrganizationAction) {
  return "paperIds" in action ? unique(action.paperIds) : "paperId" in action ? [action.paperId] : [];
}
function expectedSnapshot(action: OrganizationAction, before: Snapshot): Snapshot {
  const expected = structuredClone(before);
  if (action.kind === "rename-list") expected.lists!.find((list) => list.id === action.listId)!.name = action.name;
  if (action.kind === "reparent-list")
    expected.lists!.find((list) => list.id === action.listId)!.parent_id = action.parentId;
  for (const paper of expected.papers) {
    if (action.kind === "add-list-items") paper.list_ids = unique([...paper.list_ids, action.listId]);
    if (action.kind === "remove-list-items") paper.list_ids = paper.list_ids.filter((id) => id !== action.listId);
    if (action.kind === "move-list-items")
      paper.list_ids = unique([
        ...paper.list_ids.filter((id) => !action.sourceListIds.includes(id)),
        action.destinationListId,
      ]);
    if (action.kind === "add-tags")
      paper.user_data.tags = unique([
        ...(Array.isArray(paper.user_data.tags) ? paper.user_data.tags : []),
        ...action.tags,
      ]);
    if (action.kind === "remove-tags" && Array.isArray(paper.user_data.tags))
      paper.user_data.tags = paper.user_data.tags.filter((tag) => !action.tags.includes(tag));
    if (action.kind === "rename-tag" && Array.isArray(paper.user_data.tags))
      paper.user_data.tags = unique(paper.user_data.tags.map((tag) => (tag === action.tag ? action.renameTo : tag)));
    if (action.kind === "set-rating") paper.user_data.rating = action.rating;
    if (action.kind === "repair-metadata") paper.article = { ...paper.article, ...action.fields };
    if (action.kind === "repair-record-fields") {
      const record = paper as OrganizationPaper & {
        ext_ids?: Record<string, unknown>;
        custom_metadata?: Record<string, unknown> | null;
      };
      for (const group of ["article", "ext_ids", "custom_metadata"] as const)
        if (action.fields[group]) {
          record[group] = { ...record[group] };
          // The published editor clears by empty string; live scoped restoration
          // established that the service removes these keys, preserving others.
          for (const [field, value] of Object.entries(action.fields[group]!)) {
            if (value === "") delete record[group]![field];
            else record[group]![field] = value;
          }
        }
    }
  }
  return expected;
}

/** Process-local plans bind an explicit action to a session and live preconditions.
 * A consumed plan is never retried, even when a write's response is lost. */
export class OrganizationPlans {
  #plans = new Map<string, Plan>();
  #uncertain = new Set<string>();
  #receipts = new Map<string, { generation: number; result: OrganizationResult }>();
  constructor(private readonly source: OrganizationSource) {}
  clear() {
    this.#plans.clear();
    this.#receipts.clear();
  }

  async #snapshot(libraryId: string, action: OrganizationAction): Promise<Snapshot> {
    const lists = usesLists(action) ? await this.source.listLists(libraryId) : null;
    if (lists?.some((list) => list.collection_id !== libraryId || list.deleted))
      throw new ReadCubeError("record_identity_mismatch");
    if (lists && new Set(lists.map((list) => list.id)).size !== lists.length)
      throw new ReadCubeError("duplicate_list_id");
    if (action.kind === "create-list" && lists!.some((list) => list.name === action.name))
      throw new ReadCubeError("organization_list_name_exists");
    if (
      (action.kind === "rename-list" || action.kind === "add-list-items" || action.kind === "remove-list-items") &&
      !lists!.some((list) => list.id === action.listId)
    )
      throw new ReadCubeError("organization_list_not_found");
    if (action.kind === "rename-list" && lists!.some((list) => list.id !== action.listId && list.name === action.name))
      throw new ReadCubeError("organization_list_name_exists");
    if (action.kind === "reparent-list") {
      if (
        !lists!.some((list) => list.id === action.listId) ||
        (action.parentId !== null && !lists!.some((list) => list.id === action.parentId))
      )
        throw new ReadCubeError("organization_list_not_found");
      const visited = new Set<string>([action.listId]);
      let parent = action.parentId;
      while (parent !== null) {
        if (visited.has(parent)) throw new ReadCubeError("organization_list_parent_cycle");
        visited.add(parent);
        const node = lists!.find((list) => list.id === parent);
        if (!node) throw new ReadCubeError("organization_list_parent_unknown");
        parent = node.parent_id === undefined ? null : node.parent_id;
      }
      if (!this.source.reparentOrganizationList) throw new ReadCubeError("organization_action_unavailable");
    }
    if (action.kind === "repair-record-fields" && !this.source.repairOrganizationRecordFields)
      throw new ReadCubeError("organization_action_unavailable");
    if (
      action.kind === "move-list-items" &&
      [action.destinationListId, ...action.sourceListIds].some((id) => !lists!.some((list) => list.id === id))
    )
      throw new ReadCubeError("organization_list_not_found");
    if (action.kind === "move-list-items" && action.sourceListIds.includes(action.destinationListId))
      throw new ReadCubeError("organization_destination_is_source");
    const papers = [];
    for (const paperId of paperIds(action)) {
      const paper = await this.source.getPaper(libraryId, paperId);
      if (paper.id !== paperId || paper.collection_id !== libraryId || paper.deleted)
        throw new ReadCubeError("record_identity_mismatch");
      papers.push(paper);
    }
    return { lists, papers };
  }

  async preview(libraryId: string, input: OrganizationAction) {
    if (!id.safeParse(libraryId).success) throw new ReadCubeError("invalid_source_id");
    const parsed = organizationActionSchema.safeParse(input);
    if (!parsed.success) throw new ReadCubeError("invalid_organization_action");
    const action = parsed.data;
    if (targetKey(libraryId, action).some((key) => this.#uncertain.has(key)))
      throw new ReadCubeError("organization_outcome_requires_reconciliation");
    if ("paperIds" in action) action.paperIds = unique(action.paperIds);
    if ("tags" in action) action.tags = unique(action.tags);
    if (action.kind === "move-list-items") action.sourceListIds = unique(action.sourceListIds);
    const generation = this.source.sessionGeneration;
    const before = await this.#snapshot(libraryId, action);
    if (generation !== this.source.sessionGeneration) throw new ReadCubeError("organization_session_changed");
    for (const [token, plan] of this.#plans) if (plan.generation !== generation) this.#plans.delete(token);
    if (this.#plans.size >= 20) throw new ReadCubeError("organization_plan_capacity");
    const planToken = randomUUID();
    this.#plans.set(planToken, {
      libraryId,
      action: structuredClone(action),
      generation,
      before: structuredClone(before),
    });
    return {
      planToken,
      libraryId,
      action,
      before,
      expected: expectedSnapshot(action, before),
      requiresConfirmation: true,
      scope:
        "One explicit action on selected records. Moves verify destination before removing specified sources and preserve other memberships. Tag rename/removal preserves unrelated tags. Metadata repairs cover only title/authors/journal from stated evidence. No record/list deletion or identifier/date repair.",
    };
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
    if (key.some((key) => this.#uncertain.has(key)))
      throw new ReadCubeError("organization_outcome_requires_reconciliation");
    const current = await this.#snapshot(plan.libraryId, plan.action);
    if (plan.generation !== this.source.sessionGeneration) throw new ReadCubeError("organization_session_changed");
    if (
      !same(current.papers, plan.before.papers) ||
      !same(
        current.lists === null ? null : comparableLists(current.lists),
        plan.before.lists === null ? null : comparableLists(plan.before.lists),
      )
    )
      throw new ReadCubeError("organization_precondition_changed");
    if (key.some((key) => this.#uncertain.has(key)))
      throw new ReadCubeError("organization_outcome_requires_reconciliation");
    for (const target of key) this.#uncertain.add(target);
    const { libraryId, action, before } = plan;
    const expectedState = expectedSnapshot(action, before);
    const steps: OrganizationResult["steps"] = [];
    const attempted = new Set<string>();
    const dispatchLedger = () => ({
      attemptedPaperIds: [...attempted],
      notAttemptedPaperIds: before.papers
        .filter(
          (paper, index) =>
            !attempted.has(paper.id) && !same(comparablePaper(paper), comparablePaper(expectedState.papers[index]!)),
        )
        .map((paper) => paper.id),
    });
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
    const runStep = async (
      paper: OrganizationPaper,
      stage: string,
      expected: OrganizationPaper,
      write: () => Promise<unknown>,
    ) => {
      if (plan.generation !== this.source.sessionGeneration) throw new ReadCubeError("organization_session_changed");
      const current = await this.source.getPaper(libraryId, paper.id);
      if (!same(comparablePaper(current), comparablePaper(paper)))
        throw new ReadCubeError("organization_precondition_changed");
      if (before.lists) {
        const lists = await this.source.listLists(libraryId);
        if (!same(comparableLists(lists), comparableLists(before.lists)))
          throw new ReadCubeError("organization_precondition_changed");
      }
      let failure: string | null = null;
      if (plan.generation !== this.source.sessionGeneration) throw new ReadCubeError("organization_session_changed");
      attempted.add(paper.id);
      try {
        await write();
      } catch (error) {
        failure = error instanceof ReadCubeError ? error.code : "organization_write_failed";
      }
      try {
        const after = await this.source.getPaper(libraryId, paper.id);
        if (
          plan.generation !== this.source.sessionGeneration ||
          !same(comparablePaper(after), comparablePaper(expected))
        )
          throw new ReadCubeError("organization_readback_mismatch");
        steps.push({ paperId: paper.id, stage, status: "verified", writeFailureReason: failure });
        if (failure !== null) throw new ReadCubeError(failure);
        return after;
      } catch (error) {
        if (!steps.some((step) => step.paperId === paper.id && step.stage === stage))
          steps.push({ paperId: paper.id, stage, status: "outcome-unknown", writeFailureReason: failure });
        throw error;
      }
    };
    try {
      switch (action.kind) {
        case "create-list":
          createdListId = (await this.source.createOrganizationList(libraryId, action.name)).listId;
          break;
        case "rename-list":
          if (before.lists!.find((list) => list.id === action.listId)!.name !== action.name)
            await this.source.renameOrganizationList(libraryId, action.listId, action.name);
          break;
        case "reparent-list":
          if (before.lists!.find((list) => list.id === action.listId)!.parent_id !== action.parentId)
            await this.source.reparentOrganizationList!(libraryId, action.listId, action.parentId);
          break;
        case "add-list-items": {
          const additions = before.papers
            .filter((paper) => !paper.list_ids.includes(action.listId))
            .map((paper) => paper.id);
          if (additions.length) {
            for (const paperId of additions) attempted.add(paperId);
            await this.source.addOrganizationListItems(libraryId, action.listId, additions);
          }
          break;
        }
        case "add-tags": {
          const existing = before.papers[0]!.user_data.tags;
          const additions = action.tags.filter((tag) => !Array.isArray(existing) || !existing.includes(tag));
          if (additions.length) {
            attempted.add(action.paperId);
            await this.source.addOrganizationTags(libraryId, action.paperId, additions);
          }
          break;
        }
        case "remove-list-items":
        case "move-list-items": {
          for (const original of before.papers) {
            let paper = original;
            if (action.kind === "move-list-items" && !paper.list_ids.includes(action.destinationListId)) {
              const expected = structuredClone(paper);
              expected.list_ids = unique([...expected.list_ids, action.destinationListId]);
              paper = await runStep(paper, "add-destination", expected, () =>
                this.source.addOrganizationListItems(libraryId, action.destinationListId, [paper.id]),
              );
            }
            const sources = action.kind === "move-list-items" ? action.sourceListIds : [action.listId];
            for (const listId of sources) {
              if (!paper.list_ids.includes(listId)) continue;
              const expected = structuredClone(paper);
              expected.list_ids = expected.list_ids.filter((id) => id !== listId);
              paper = await runStep(paper, `remove-source:${listId}`, expected, () =>
                this.source.removeOrganizationListItems(libraryId, listId, [paper.id]),
              );
            }
          }
          break;
        }
        case "remove-tags":
        case "rename-tag": {
          for (const paper of before.papers) {
            const expected = expectedState.papers.find((target) => target.id === paper.id)!;
            if (same(comparablePaper(paper), comparablePaper(expected))) continue;
            await runStep(paper, action.kind, expected, () =>
              this.source.setOrganizationTags(libraryId, paper.id, expected.user_data.tags as string[]),
            );
          }
          break;
        }
        case "set-rating":
          if (before.papers[0]!.user_data.rating !== action.rating) {
            attempted.add(action.paperId);
            await this.source.setOrganizationRating(libraryId, action.paperId, action.rating);
          }
          break;
        case "repair-metadata": {
          const article = before.papers[0]!.article;
          const changes = Object.fromEntries(
            Object.entries(action.fields).filter(([field, value]) => !same(article[field], value)),
          ) as MetadataRepairFields;
          if (Object.keys(changes).length) {
            attempted.add(action.paperId);
            await this.source.repairOrganizationMetadata(libraryId, action.paperId, changes);
          }
          break;
        }
        case "repair-record-fields": {
          if (!same(comparablePaper(before.papers[0]!), comparablePaper(expectedState.papers[0]!))) {
            attempted.add(action.paperId);
            await this.source.repairOrganizationRecordFields!(libraryId, action.paperId, action.fields);
          }
          break;
        }
      }
    } catch (error) {
      writeResponseFailed = true;
      writeFailureReason = error instanceof ReadCubeError ? error.code : "organization_write_failed";
    }
    // Read back once, including after transport failures. Never blindly replay.
    try {
      if (plan.generation !== this.source.sessionGeneration) throw new Error("session_changed");
      const afterLists = before.lists === null ? null : await this.source.listLists(libraryId);
      const afterPapers: OrganizationPaper[] = [];
      const readFailures: string[] = [];
      for (const paper of before.papers) {
        try {
          const after = await this.source.getPaper(libraryId, paper.id);
          if (after.id !== paper.id || after.collection_id !== libraryId || after.deleted)
            throw new ReadCubeError("record_identity_mismatch");
          afterPapers.push(after);
        } catch (error) {
          readFailures.push(error instanceof ReadCubeError ? error.code : "organization_readback_failed");
        }
      }
      if (plan.generation !== this.source.sessionGeneration) throw new Error("session_changed");
      if (
        afterLists?.some((list) => list.collection_id !== libraryId || list.deleted) ||
        (afterLists && new Set(afterLists.map((list) => list.id)).size !== afterLists.length)
      )
        throw new Error("identity_mismatch");
      let verified: boolean;
      if (action.kind === "create-list") {
        const previous = new Set(before.lists!.map((list) => list.id));
        const created = afterLists!.filter((list) => !previous.has(list.id));
        candidateListIds = created.filter((list) => list.name === action.name).map((list) => list.id);
        verified =
          createdListId !== null &&
          afterLists!.length === before.lists!.length + 1 &&
          created.length === 1 &&
          created[0]!.id === createdListId &&
          created[0]!.name === action.name &&
          created[0]!.parent_id === null &&
          before.lists!.every((list) =>
            same(comparableList(list), comparableList(afterLists!.find((after) => after.id === list.id)!)),
          );
      } else {
        const expected = expectedState.papers;
        verified = expected.every((paper) => {
          const after = afterPapers.find((after) => after.id === paper.id);
          return after !== undefined && same(comparablePaper(paper), comparablePaper(after));
        });
        if (before.lists !== null) {
          const expectedLists = expectedState.lists!;
          verified =
            verified &&
            afterLists!.length === expectedLists.length &&
            expectedLists.every((list) =>
              same(comparableList(list), comparableList(afterLists!.find((after) => after.id === list.id)!)),
            );
        }
      }
      if (verified) for (const target of key) this.#uncertain.delete(target);
      const paperOutcomes: OrganizationResult["paperOutcomes"] = before.papers.map((paper, index) => {
        const after = afterPapers.find((after) => after.id === paper.id);
        return {
          paperId: paper.id,
          status:
            after === undefined
              ? "readback-unavailable"
              : same(comparablePaper(after), comparablePaper(expectedState.papers[index]!))
                ? "verified"
                : same(comparablePaper(after), comparablePaper(paper))
                  ? "unchanged"
                  : "partial-or-changed",
        };
      });
      return saveReceipt({
        status: verified ? "verified" : "outcome-unknown",
        libraryId,
        action,
        before,
        expected: expectedState,
        steps,
        writeResponseFailed,
        writeFailureReason,
        paperOutcomes,
        ...dispatchLedger(),
        retryAllowed: false,
        after: { lists: afterLists, papers: afterPapers },
        ...(!verified
          ? {
              reason:
                readFailures[0] ??
                (action.kind === "create-list" && createdListId === null
                  ? "organization_created_list_id_unavailable"
                  : "organization_readback_mismatch"),
              ...(candidateListIds === undefined ? {} : { candidateListIds }),
              recovery:
                "Preserve this receipt. Inspect affected get_paper list_ids/tags/rating and list_lists metadata; reconcile before any manual retry. Candidate list IDs are not ownership or cleanup authorization.",
            }
          : {}),
      });
    } catch (error) {
      return saveReceipt({
        status: "outcome-unknown",
        libraryId,
        action,
        before,
        expected: expectedState,
        steps,
        writeResponseFailed,
        writeFailureReason,
        retryAllowed: false,
        paperOutcomes: before.papers.map((paper) => ({ paperId: paper.id, status: "readback-unavailable" })),
        ...dispatchLedger(),
        reason: error instanceof ReadCubeError ? error.code : "organization_readback_failed",
        recovery:
          "Preserve this receipt. Restore read access and inspect the exact target; a failed response does not prove the write failed. Reconcile before any manual retry, including after restart.",
      });
    }
  }
}

/** Read-only receipt reconciliation after restart. It does not consume a new
 * plan, unblock an old plan or authorize repeating any previously sent write. */
export async function reconcileOrganizationReceipt(source: OrganizationSource, rawReceipt: unknown) {
  const paper = z
    .object({
      id,
      collection_id: id,
      deleted: z.boolean(),
      article: z.record(z.string(), z.unknown()),
      user_data: z
        .object({
          tags: z.array(z.string()).nullish(),
          rating: z.number().nullish(),
          modified: z.union([z.string(), z.number()]).nullish(),
        })
        .passthrough(),
      list_ids: z.array(id),
    })
    .passthrough();
  const list = z
    .object({
      id,
      collection_id: id,
      name: z.string(),
      deleted: z.boolean(),
      item_ids: z.array(z.string()),
      parent_id: id.nullish(),
    })
    .passthrough();
  const parsed = z
    .object({
      libraryId: id,
      action: organizationActionSchema,
      before: z.object({ lists: z.array(list).max(10000).nullable(), papers: z.array(paper).max(100) }),
    })
    .safeParse(rawReceipt);
  if (!parsed.success) throw new ReadCubeError("invalid_organization_receipt");
  const receipt = parsed.data;
  if (
    receipt.before.papers.some((paper) => paper.collection_id !== receipt.libraryId || paper.deleted) ||
    !same(sorted(receipt.before.papers.map((paper) => paper.id)), sorted(paperIds(receipt.action))) ||
    new Set(receipt.before.papers.map((paper) => paper.id)).size !== receipt.before.papers.length
  )
    throw new ReadCubeError("invalid_organization_receipt");
  if (receipt.action.kind === "create-list")
    return {
      status: "requires-investigation",
      retryAllowed: false,
      reason:
        "List creation requires its exact returned ID; a matching new name does not establish ownership. Inspect the original receipt without repeating creation.",
    };
  if (
    usesLists(receipt.action) &&
    (receipt.before.lists === null ||
      receipt.before.lists.some((list) => list.collection_id !== receipt.libraryId || list.deleted))
  )
    throw new ReadCubeError("invalid_organization_receipt");
  if (
    receipt.before.lists !== null &&
    new Set(receipt.before.lists.map((list) => list.id)).size !== receipt.before.lists.length
  )
    throw new ReadCubeError("invalid_organization_receipt");
  const listIds =
    "listId" in receipt.action
      ? [receipt.action.listId]
      : receipt.action.kind === "move-list-items"
        ? [receipt.action.destinationListId, ...receipt.action.sourceListIds]
        : [];
  if (
    listIds.some((id) => !receipt.before.lists?.some((list) => list.id === id)) ||
    (receipt.action.kind === "move-list-items" &&
      receipt.action.sourceListIds.includes(receipt.action.destinationListId))
  )
    throw new ReadCubeError("invalid_organization_receipt");
  const expected = expectedSnapshot(receipt.action, receipt.before);
  const generation = source.sessionGeneration;
  const outcomes = [];
  for (const before of receipt.before.papers) {
    try {
      const current = await source.getPaper(receipt.libraryId, before.id);
      if (current.id !== before.id || current.collection_id !== receipt.libraryId || current.deleted)
        throw new ReadCubeError("record_identity_mismatch");
      outcomes.push({
        paperId: before.id,
        status: same(
          comparablePaper(current),
          comparablePaper(expected.papers.find((paper) => paper.id === before.id)!),
        )
          ? "matches-approved-result"
          : same(comparablePaper(current), comparablePaper(before))
            ? "matches-before"
            : "partial-or-changed",
        current,
      });
    } catch (error) {
      outcomes.push({
        paperId: before.id,
        status: "readback-unavailable",
        reason: error instanceof ReadCubeError ? error.code : "organization_readback_failed",
        current: null,
      });
    }
  }
  const currentLists = receipt.before.lists === null ? null : await source.listLists(receipt.libraryId);
  const listsMatch =
    currentLists === null
      ? expected.lists === null
      : same(comparableLists(currentLists), comparableLists(expected.lists!));
  if (generation !== source.sessionGeneration) throw new ReadCubeError("organization_session_changed");
  return {
    status:
      listsMatch && outcomes.every((outcome) => outcome.status === "matches-approved-result")
        ? "matches-approved-result"
        : "requires-investigation",
    libraryId: receipt.libraryId,
    outcomes,
    listsMatch,
    currentLists,
    retryAllowed: false,
    scope:
      "Read-only projected-state comparison against the saved approval receipt. No write, automatic retry, rollback, plan reactivation or ownership inference.",
  };
}
