import { randomUUID } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { z } from "zod";
import { DurableJournal } from "./durable-journal.js";
import {
  managementAccess,
  managementAccessSchema,
  managementBudget,
  managementFailure,
  managementId,
  managementIdentity,
  managementNeed,
  managementPaperSchema,
  managementPapers,
  managementSorted,
  type ManagementAccess,
  type ManagementPaper,
  type ManagementSource,
} from "./list-management.js";

const sort = z
  .array(z.string().regex(/^[a-z_]+,(asc|desc)$/))
  .min(1)
  .max(5);
export const managedSmartListSchema = z
  .object({
    id: managementId,
    collection_id: managementId,
    name: z.string().min(1),
    deleted: z.literal(false),
    query: z.string(),
    sort: z
      .array(z.string().regex(/^[a-z_]+,(asc|desc)$/))
      .max(5)
      .nullish(),
    search_mode: z.string().nullable().optional(),
    public_id: z.string().nullable().optional(),
    incomplete: z.boolean().nullish(),
  })
  .passthrough();
export type ManagedSmartList = z.infer<typeof managedSmartListSchema>;
export const smartListPatchSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(200)
      .refine((s) => s === s.trim())
      .optional(),
    query: z
      .string()
      .min(1)
      .max(16000)
      .refine((s) => s.trim().length > 0)
      .optional(),
    sort: sort.optional(),
    search_mode: z.string().min(1).max(100).nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0);
export type SmartListPatch = z.infer<typeof smartListPatchSchema>;
export const smartListManagementActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("edit-smart-list"), smartListId: managementId, patch: smartListPatchSchema }).strict(),
  z.object({ kind: z.literal("delete-smart-list"), smartListId: managementId }).strict(),
  z.object({ kind: z.literal("share-smart-list"), smartListId: managementId, enabled: z.boolean() }).strict(),
]);
export const smartListManagementInputSchema = managementBudget
  .extend({ action: smartListManagementActionSchema, fallbackSort: sort })
  .strict();
type Input = z.infer<typeof smartListManagementInputSchema>;
export interface SmartListManagementSource extends ManagementSource {
  readManagementSmartLists(libraryId: string): Promise<{ complete: boolean; lists: ManagedSmartList[] }>;
  queryLibrary(input: {
    libraryId: string;
    query: string;
    searchMode: string | null;
    sort: string[];
    pageSize: number;
    maxPages: number;
  }): Promise<{
    complete: boolean;
    papers: { id: string; collection_id: string; deleted: boolean; list_ids: string[] }[];
  }>;
  patchManagementSmartList(libraryId: string, smartListId: string, patch: SmartListPatch): Promise<unknown>;
  deleteManagementSmartList(libraryId: string, smartListId: string): Promise<unknown>;
  shareManagementSmartList(libraryId: string, smartListId: string, enabled: boolean): Promise<unknown>;
}
type Snapshot = { lists: ManagedSmartList[]; papers: ManagementPaper[] };
type Plan = {
  kind: "smart-list-management";
  planToken: string;
  generation: number;
  input: Input;
  access: ManagementAccess;
  before: Snapshot;
  expected: Snapshot;
  beforeMemberIds: string[];
  expectedMemberIds: string[];
  noop: boolean;
};
function capability(input: Input): keyof ManagementAccess["capabilities"] {
  return input.action.kind === "edit-smart-list"
    ? "editSmartLists"
    : input.action.kind === "delete-smart-list"
      ? "deleteSmartLists"
      : "shareSmartLists";
}
function comparable(snapshot: Snapshot, targetId: string) {
  const value = structuredClone(snapshot);
  const target = value.lists.find((l) => l.id === targetId);
  if (target) delete target.modified;
  return value;
}
function expectedMatch(plan: Plan, after: Snapshot) {
  if (plan.noop) return same(plan.before, after);
  if (plan.input.action.kind !== "share-smart-list")
    return same(
      comparable(plan.expected, plan.input.action.smartListId),
      comparable(after, plan.input.action.smartListId),
    );
  const actual = structuredClone(after),
    target = actual.lists.find((l) => l.id === plan.input.action.smartListId);
  if (!target) return false;
  if (plan.input.action.enabled) {
    if (typeof target.public_id !== "string" || target.public_id.length === 0) return false;
  } else if (target.public_id !== null) return false;
  // Provider chooses a new public ID. Only its presence is variable; all other projected state must agree.
  target.public_id = plan.expected.lists.find((l) => l.id === target.id)!.public_id;
  return same(comparable(plan.expected, target.id), comparable(actual, target.id));
}
export class SmartListManagementPlans {
  #plans = new Map<string, Plan>();
  #receipts = new Map<string, unknown>();
  #busy = new Set<string>();
  #uncertain = new Set<string>();
  constructor(private readonly source: SmartListManagementSource) {}
  clear() {
    this.#plans.clear();
    this.#receipts.clear();
  }
  async #snapshot(input: Input): Promise<Snapshot> {
    const result = await this.source.readManagementSmartLists(input.libraryId);
    managementNeed(result.complete === true, "management_incomplete_scope");
    const lists = z.array(managedSmartListSchema).parse(result.lists);
    managementIdentity(lists, input.libraryId);
    return { lists: managementSorted(lists), papers: await managementPapers(this.source, input) };
  }
  async #stable(input: Input) {
    const before = await this.#snapshot(input),
      after = await this.#snapshot(input);
    managementNeed(same(before, after), "management_scope_changed");
    return after;
  }
  async #members(input: Input, list: ManagedSmartList) {
    managementNeed(list.incomplete !== true, "management_smart_list_incomplete");
    const query = {
      libraryId: input.libraryId,
      query: list.query,
      searchMode: list.search_mode === undefined ? null : list.search_mode,
      sort: list.sort == null || list.sort.length === 0 ? input.fallbackSort : list.sort,
      pageSize: input.pageSize,
      maxPages: input.maxPages,
    };
    const first = await this.source.queryLibrary(query),
      second = await this.source.queryLibrary(query);
    managementNeed(first.complete === true && second.complete === true, "management_incomplete_query");
    z.array(managementPaperSchema).parse(first.papers);
    z.array(managementPaperSchema).parse(second.papers);
    managementIdentity(first.papers, input.libraryId);
    managementIdentity(second.papers, input.libraryId);
    const ids = first.papers.map((p) => p.id).sort();
    managementNeed(same(ids, second.papers.map((p) => p.id).sort()), "management_query_changed");
    return ids;
  }
  async preview(raw: Input) {
    const input = smartListManagementInputSchema.parse(raw),
      generation = this.source.sessionGeneration;
    managementNeed(
      !this.#busy.has(input.libraryId) && !this.#uncertain.has(input.libraryId),
      "management_reconciliation_required",
    );
    const access = await managementAccess(this.source, input.libraryId, capability(input)),
      before = await this.#stable(input),
      expected = structuredClone(before);
    const target = expected.lists.find((l) => l.id === input.action.smartListId);
    managementNeed(target, "management_smart_list_missing");
    const beforeMemberIds = await this.#members(input, target);
    let expectedMemberIds = beforeMemberIds,
      noop = false;
    switch (input.action.kind) {
      case "edit-smart-list":
        Object.assign(target, input.action.patch);
        managementNeed(
          !expected.lists.some((l) => l.id !== target.id && l.name.toLowerCase() === target.name.toLowerCase()),
          "management_smart_list_name_collision",
        );
        expectedMemberIds = await this.#members(input, target);
        noop = same(before, expected);
        break;
      case "delete-smart-list":
        managementNeed(target.public_id === null, "management_shared_list_delete_blocked");
        expected.lists = expected.lists.filter((l) => l.id !== target.id);
        expectedMemberIds = [];
        break;
      case "share-smart-list":
        managementNeed(target.public_id !== undefined, "management_public_state_unknown");
        noop = input.action.enabled ? target.public_id !== null : target.public_id === null;
        break;
    }
    managementNeed(same(before, await this.#stable(input)), "management_scope_changed");
    managementNeed(generation === this.source.sessionGeneration, "session_changed");
    const plan: Plan = {
      kind: "smart-list-management",
      planToken: randomUUID(),
      generation,
      input,
      access,
      before,
      expected,
      beforeMemberIds,
      expectedMemberIds,
      noop,
    };
    this.#plans.set(plan.planToken, structuredClone(plan));
    return {
      ...plan,
      requiresConfirmation: true,
      expectedPublicState:
        input.action.kind === "share-smart-list"
          ? input.action.enabled
            ? "provider-assigned-public-id"
            : "not-public"
          : "unchanged",
      externalExposure: input.action.kind === "share-smart-list" && input.action.enabled,
      reversible: input.action.kind !== "delete-smart-list",
      undo: "No automatic undo; disabling a public link cannot recall content already disclosed.",
      preservation: "Full projected papers and unrelated smart definitions; not server transaction isolation.",
    };
  }
  async confirm(token: string, confirmation: "apply", journalDirectory: string) {
    managementNeed(confirmation === "apply", "confirmation_required");
    if (this.#receipts.has(token)) return structuredClone(this.#receipts.get(token));
    const plan = this.#plans.get(token);
    managementNeed(plan && plan.generation === this.source.sessionGeneration, "invalid_or_expired_plan");
    managementNeed(
      !this.#busy.has(plan.input.libraryId) && !this.#uncertain.has(plan.input.libraryId),
      "management_reconciliation_required",
    );
    this.#plans.delete(token);
    this.#busy.add(plan.input.libraryId);
    let journal: DurableJournal | undefined,
      attempted = false,
      after: Snapshot | null = null,
      status = "blocked",
      reason: string | null = null,
      writeFailureReason: string | null = null,
      readFailureReason: string | null = null;
    try {
      try {
        managementNeed(
          same(plan.access, await managementAccess(this.source, plan.input.libraryId, capability(plan.input))),
          "management_access_changed",
        );
        managementNeed(same(plan.before, await this.#stable(plan.input)), "management_scope_changed");
        const current = plan.before.lists.find((l) => l.id === plan.input.action.smartListId)!;
        managementNeed(
          same(plan.beforeMemberIds, await this.#members(plan.input, current)),
          "management_query_changed",
        );
        if (plan.input.action.kind === "edit-smart-list")
          managementNeed(
            same(
              plan.expectedMemberIds,
              await this.#members(
                plan.input,
                plan.expected.lists.find((l) => l.id === current.id)!,
              ),
            ),
            "management_query_changed",
          );
        managementNeed(plan.generation === this.source.sessionGeneration, "session_changed");
        const scopeKey = JSON.stringify([plan.access.accountId, plan.input.libraryId]),
          targetKeys = plan.noop ? [] : [`smart-list:${current.id}`];
        await DurableJournal.assertTargetsAvailable(journalDirectory, scopeKey, targetKeys);
        journal = await DurableJournal.reserve(journalDirectory, token, { ...plan, scopeKey, targetKeys });
        managementNeed(plan.generation === this.source.sessionGeneration, "session_changed");
        managementNeed(
          same(plan.access, await managementAccess(this.source, plan.input.libraryId, capability(plan.input))),
          "management_access_changed",
        );
        managementNeed(same(plan.before, await this.#stable(plan.input)), "management_scope_changed");
        if (!plan.noop) {
          managementNeed(plan.generation === this.source.sessionGeneration, "session_changed");
          await journal.markAttempt(current.id, plan.before, plan.expected);
          managementNeed(plan.generation === this.source.sessionGeneration, "session_changed");
          attempted = true;
          this.#uncertain.add(plan.input.libraryId);
          try {
            const action = plan.input.action;
            if (action.kind === "edit-smart-list")
              await this.source.patchManagementSmartList(plan.input.libraryId, current.id, action.patch);
            else if (action.kind === "delete-smart-list")
              await this.source.deleteManagementSmartList(plan.input.libraryId, current.id);
            else await this.source.shareManagementSmartList(plan.input.libraryId, current.id, action.enabled);
          } catch (e) {
            writeFailureReason = managementFailure(e);
          }
        }
        try {
          after = await this.#stable(plan.input);
        } catch (e) {
          readFailureReason = managementFailure(e);
        }
        status =
          writeFailureReason === null &&
          readFailureReason === null &&
          after !== null &&
          expectedMatch(plan, after) &&
          plan.generation === this.source.sessionGeneration
            ? "verified"
            : "outcome-unknown";
        if (attempted)
          await journal.recordOutcome(current.id, {
            status,
            after,
            writeFailureReason,
            readFailureReason,
            retryAllowed: false,
          });
      } catch (e) {
        status = attempted ? "outcome-unknown" : "blocked";
        reason = managementFailure(e);
      }
      const receipt = {
        kind: "smart-list-management",
        planToken: token,
        status,
        reason,
        input: plan.input,
        attempted,
        after,
        writeFailureReason,
        readFailureReason,
        journalPath: journal?.path ?? null,
        retryAllowed: false,
      };
      if (journal) await journal.finish(receipt);
      if (status === "verified") this.#uncertain.delete(plan.input.libraryId);
      this.#receipts.set(token, receipt);
      return structuredClone(receipt);
    } finally {
      try {
        await journal?.close();
      } finally {
        this.#busy.delete(plan.input.libraryId);
      }
    }
  }
  async reconcile(path: string) {
    const saved = await DurableJournal.read(path),
      plan = saved.intent as Plan;
    managementNeed(
      plan?.kind === "smart-list-management" && plan.planToken === saved.planToken,
      "management_invalid_journal",
    );
    const input = smartListManagementInputSchema.parse(plan.input),
      access = managementAccessSchema.parse(await this.source.getManagementAccess(input.libraryId));
    managementNeed(
      access.accountId === plan.access.accountId && access.libraryId === input.libraryId,
      "management_access_changed",
    );
    const current = await this.#stable(input);
    return {
      status: expectedMatch(plan, current)
        ? "matches-expected"
        : same(current, plan.before)
          ? "matches-before"
          : "changed-or-partial",
      current,
      journal: saved,
      retryAllowed: false,
      readOnly: true,
      scope: "Readback does not override contradictory acknowledgment evidence or authorize retries.",
    };
  }
}
