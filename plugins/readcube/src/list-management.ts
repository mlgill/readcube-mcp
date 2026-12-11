import { randomUUID } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { z } from "zod";
import { ReadCubeError } from "./readcube.js";
import { DurableJournal } from "./durable-journal.js";

export const managementId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const managementBudget = z.object({
  libraryId: managementId,
  pageSize: z.number().int().min(1).max(100),
  maxPages: z.number().int().min(1).max(50),
});
export const managementAccessSchema = z
  .object({
    accountId: managementId,
    libraryId: managementId,
    capabilities: z
      .object({
        editLists: z.boolean().nullable(),
        deleteLists: z.boolean().nullable(),
        editSmartLists: z.boolean().nullable(),
        deleteSmartLists: z.boolean().nullable(),
        shareSmartLists: z.boolean().nullable(),
      })
      .strict(),
  })
  .strict();
export type ManagementAccess = z.infer<typeof managementAccessSchema>;
export const managementPaperSchema = z
  .object({ id: managementId, collection_id: managementId, deleted: z.literal(false), list_ids: z.array(managementId) })
  .passthrough();
export type ManagementPaper = z.infer<typeof managementPaperSchema>;
export const managementListSchema = z
  .object({
    id: managementId,
    collection_id: managementId,
    name: z.string().min(1),
    deleted: z.literal(false),
    parent_id: managementId.nullable(),
    public_id: z.string().nullable().optional(),
  })
  .passthrough();
export type ManagementList = z.infer<typeof managementListSchema>;
export interface ManagementSource {
  sessionGeneration: number;
  getManagementAccess(libraryId: string): Promise<ManagementAccess>;
  scanManagementPapers(
    input: z.infer<typeof managementBudget>,
  ): Promise<{ complete: boolean; papers: ManagementPaper[] }>;
}
export interface ListManagementSource extends ManagementSource {
  readManagementLists(libraryId: string): Promise<{ complete: boolean; lists: ManagementList[] }>;
  deleteManagementList(libraryId: string, listId: string): Promise<unknown>;
  reparentOrganizationList(libraryId: string, listId: string, parentId: string | null): Promise<unknown>;
}
export function managementNeed(value: unknown, code: string): asserts value {
  if (!value) throw new ReadCubeError(code);
}
export const managementFailure = (e: unknown) =>
  e instanceof ReadCubeError
    ? e.code
    : e instanceof Error && /^[a-z][a-z_]{1,100}$/.test(e.message)
      ? e.message
      : "management_operation_failed";
export const managementSorted = <T extends { id: string }>(rows: T[]) =>
  [...rows].sort((a, b) => a.id.localeCompare(b.id));
export function managementIdentity(rows: { id: string; collection_id: string }[], libraryId: string) {
  managementNeed(
    rows.every((r) => r.collection_id === libraryId) && new Set(rows.map((r) => r.id)).size === rows.length,
    "management_scope_identity_mismatch",
  );
}
export async function managementAccess(
  source: ManagementSource,
  libraryId: string,
  capability: keyof ManagementAccess["capabilities"],
) {
  const access = managementAccessSchema.parse(await source.getManagementAccess(libraryId));
  managementNeed(access.libraryId === libraryId, "management_scope_identity_mismatch");
  managementNeed(access.capabilities[capability] === true, "management_permission_unverified_or_denied");
  return access;
}
export async function managementPapers(source: ManagementSource, input: z.infer<typeof managementBudget>) {
  const result = await source.scanManagementPapers(input);
  managementNeed(result.complete === true, "management_incomplete_scope");
  const papers = z.array(managementPaperSchema).parse(result.papers);
  managementIdentity(papers, input.libraryId);
  return managementSorted(papers);
}
export const listManagementActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("delete-empty-list"), listId: managementId }).strict(),
  z
    .object({
      kind: z.literal("reparent-lists"),
      mappings: z
        .array(z.object({ listId: managementId, parentId: managementId.nullable() }).strict())
        .min(1)
        .max(100),
    })
    .strict(),
]);
export const listManagementInputSchema = managementBudget.extend({ action: listManagementActionSchema }).strict();
type Input = z.infer<typeof listManagementInputSchema>;
type Snapshot = { lists: ManagementList[]; papers: ManagementPaper[] };
type Step = { itemId: string; before: Snapshot; expected: Snapshot; listId: string; parentId?: string | null };
type StepOutcome = {
  itemId: string;
  status: "verified" | "outcome-unknown";
  writeFailureReason: string | null;
  readFailureReason: string | null;
  after: Snapshot | null;
  retryAllowed: false;
};
type Plan = {
  kind: "list-management";
  planToken: string;
  generation: number;
  input: Input;
  access: ManagementAccess;
  before: Snapshot;
  expected: Snapshot;
  steps: Step[];
};

function validHierarchy(lists: ManagementList[]) {
  for (const list of lists) {
    const visited = new Set<string>([list.id]);
    let parent = list.parent_id;
    while (parent !== null) {
      managementNeed(!visited.has(parent), "management_list_cycle");
      visited.add(parent);
      const node = lists.find((l) => l.id === parent);
      managementNeed(node, "management_parent_missing");
      parent = node.parent_id;
    }
  }
}
function project(input: Input, before: Snapshot) {
  validHierarchy(before.lists);
  const state = structuredClone(before),
    steps: Step[] = [];
  if (input.action.kind === "delete-empty-list") {
    const listId = input.action.listId,
      list = state.lists.find((l) => l.id === listId);
    managementNeed(list, "management_list_missing");
    managementNeed(list.public_id === null, "management_shared_list_delete_blocked");
    managementNeed(!state.lists.some((l) => l.parent_id === list.id), "management_list_has_children");
    managementNeed(!state.papers.some((p) => p.list_ids.includes(list.id)), "management_list_not_empty");
    const previous = structuredClone(state);
    state.lists = state.lists.filter((l) => l.id !== list.id);
    steps.push({ itemId: list.id, listId: list.id, before: previous, expected: structuredClone(state) });
  } else {
    const mappings = input.action.mappings;
    managementNeed(new Set(mappings.map((m) => m.listId)).size === mappings.length, "management_duplicate_mapping");
    const final = structuredClone(state.lists);
    for (const m of mappings) {
      const list = final.find((l) => l.id === m.listId);
      managementNeed(list, "management_list_missing");
      list.parent_id = m.parentId;
    }
    validHierarchy(final);
    for (const m of mappings) {
      const list = final.find((l) => l.id === m.listId)!;
      managementNeed(
        !final.some(
          (l) => l.id !== list.id && l.parent_id === list.parent_id && l.name.toLowerCase() === list.name.toLowerCase(),
        ),
        "management_list_name_collision",
      );
    }
    const pending = mappings.filter((m) => state.lists.find((l) => l.id === m.listId)!.parent_id !== m.parentId);
    // Choose only transitions whose intermediate hierarchy is valid; no temporary parent is invented.
    while (pending.length) {
      let advanced = false;
      for (let i = 0; i < pending.length; i++) {
        const m = pending[i]!,
          candidate = structuredClone(state);
        candidate.lists.find((l) => l.id === m.listId)!.parent_id = m.parentId;
        try {
          validHierarchy(candidate.lists);
        } catch {
          continue;
        }
        const target = candidate.lists.find((l) => l.id === m.listId)!;
        if (
          candidate.lists.some(
            (l) =>
              l.id !== target.id &&
              l.parent_id === target.parent_id &&
              l.name.toLowerCase() === target.name.toLowerCase(),
          )
        )
          continue;
        steps.push({
          itemId: m.listId,
          listId: m.listId,
          parentId: m.parentId,
          before: structuredClone(state),
          expected: structuredClone(candidate),
        });
        state.lists = candidate.lists;
        pending.splice(i, 1);
        advanced = true;
        break;
      }
      managementNeed(advanced, "management_no_safe_reparent_order");
    }
  }
  return { steps, expected: state };
}
export class ListManagementPlans {
  #plans = new Map<string, Plan>();
  #receipts = new Map<string, unknown>();
  #busy = new Set<string>();
  #uncertain = new Set<string>();
  constructor(private readonly source: ListManagementSource) {}
  clear() {
    this.#plans.clear();
    this.#receipts.clear(); /* Unknown library outcomes stay blocked in this process. */
  }
  async #snapshot(input: Input): Promise<Snapshot> {
    const inventory = await this.source.readManagementLists(input.libraryId);
    managementNeed(inventory.complete === true, "management_incomplete_scope");
    const lists = z.array(managementListSchema).parse(inventory.lists);
    managementIdentity(lists, input.libraryId);
    return { lists: managementSorted(lists), papers: await managementPapers(this.source, input) };
  }
  async #stable(input: Input) {
    const first = await this.#snapshot(input),
      second = await this.#snapshot(input);
    managementNeed(same(first, second), "management_scope_changed");
    return second;
  }
  async preview(raw: Input) {
    const input = listManagementInputSchema.parse(raw),
      generation = this.source.sessionGeneration;
    managementNeed(
      !this.#busy.has(input.libraryId) && !this.#uncertain.has(input.libraryId),
      "management_reconciliation_required",
    );
    const access = await managementAccess(
      this.source,
      input.libraryId,
      input.action.kind === "delete-empty-list" ? "deleteLists" : "editLists",
    );
    const before = await this.#stable(input),
      { steps, expected } = project(input, before);
    managementNeed(generation === this.source.sessionGeneration, "session_changed");
    const plan: Plan = {
      kind: "list-management",
      planToken: randomUUID(),
      generation,
      input,
      access,
      before,
      expected,
      steps,
    };
    this.#plans.set(plan.planToken, structuredClone(plan));
    return {
      ...plan,
      requiresConfirmation: true,
      reversible: input.action.kind !== "delete-empty-list",
      undo: "No automatic undo; a fresh exact-state preview is required.",
      preservation: "Full projected paper and unrelated list state; provider transaction isolation is unavailable.",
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
    let journal: DurableJournal | undefined;
    const outcomes: StepOutcome[] = [],
      attemptedIds: string[] = [];
    let status = "verified",
      reason: string | null = null;
    // Temporary exclusion is not evidence of a dispatched write. Only an
    // attempted, not durably verified operation retains the uncertain guard.
    try {
      try {
        const capability = plan.input.action.kind === "delete-empty-list" ? "deleteLists" : "editLists";
        managementNeed(
          same(plan.access, await managementAccess(this.source, plan.input.libraryId, capability)),
          "management_access_changed",
        );
        managementNeed(same(plan.before, await this.#stable(plan.input)), "management_scope_changed");
        managementNeed(plan.generation === this.source.sessionGeneration, "session_changed");
        const scopeKey = JSON.stringify([plan.access.accountId, plan.input.libraryId]),
          targetKeys = plan.steps.map((s) => `list:${s.itemId}`);
        await DurableJournal.assertTargetsAvailable(journalDirectory, scopeKey, targetKeys);
        journal = await DurableJournal.reserve(journalDirectory, token, { ...plan, scopeKey, targetKeys });
        for (const step of plan.steps) {
          managementNeed(plan.generation === this.source.sessionGeneration, "session_changed");
          managementNeed(
            same(plan.access, await managementAccess(this.source, plan.input.libraryId, capability)),
            "management_access_changed",
          );
          managementNeed(same(step.before, await this.#stable(plan.input)), "management_scope_changed");
          managementNeed(plan.generation === this.source.sessionGeneration, "session_changed");
          await journal.markAttempt(step.itemId, step.before, step.expected);
          managementNeed(plan.generation === this.source.sessionGeneration, "session_changed");
          attemptedIds.push(step.itemId);
          this.#uncertain.add(plan.input.libraryId);
          let writeFailureReason: string | null = null,
            readFailureReason: string | null = null,
            after: Snapshot | null = null;
          try {
            if (plan.input.action.kind === "delete-empty-list")
              await this.source.deleteManagementList(plan.input.libraryId, step.listId);
            else await this.source.reparentOrganizationList(plan.input.libraryId, step.listId, step.parentId!);
          } catch (e) {
            writeFailureReason = managementFailure(e);
          }
          try {
            after = await this.#stable(plan.input);
          } catch (e) {
            readFailureReason = managementFailure(e);
          }
          const verified =
            writeFailureReason === null &&
            readFailureReason === null &&
            same(after, step.expected) &&
            plan.generation === this.source.sessionGeneration;
          const outcome: StepOutcome = {
            itemId: step.itemId,
            status: verified ? "verified" : "outcome-unknown",
            writeFailureReason,
            readFailureReason,
            after,
            retryAllowed: false,
          };
          await journal.recordOutcome(step.itemId, outcome);
          outcomes.push(outcome);
          if (!verified) {
            status = "outcome-unknown";
            break;
          }
        }
      } catch (e) {
        status = attemptedIds.length ? "outcome-unknown" : "blocked";
        reason = managementFailure(e);
      }
      const receipt = {
        kind: "list-management",
        planToken: token,
        status,
        reason,
        input: plan.input,
        outcomes,
        attemptedIds,
        unattemptedIds: plan.steps.filter((s) => !attemptedIds.includes(s.itemId)).map((s) => s.itemId),
        journalPath: journal?.path ?? null,
        retryAllowed: false,
      };
      if (journal) await journal.finish(receipt);
      if (
        outcomes.length === attemptedIds.length &&
        outcomes.every(
          (outcome) =>
            outcome.status === "verified" && outcome.writeFailureReason === null && outcome.readFailureReason === null,
        )
      )
        this.#uncertain.delete(plan.input.libraryId);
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
      intent = saved.intent as Plan;
    managementNeed(
      intent?.kind === "list-management" && intent.planToken === saved.planToken,
      "management_invalid_journal",
    );
    const input = listManagementInputSchema.parse(intent.input);
    const access = managementAccessSchema.parse(await this.source.getManagementAccess(input.libraryId));
    managementNeed(
      access.accountId === intent.access.accountId && access.libraryId === input.libraryId,
      "management_access_changed",
    );
    const current = await this.#stable(input);
    return {
      status: same(current, intent.expected)
        ? "matches-expected"
        : same(current, intent.before)
          ? "matches-before"
          : "changed-or-partial",
      current,
      journal: saved,
      retryAllowed: false,
      readOnly: true,
      scope: "State match does not override failed or missing acknowledgments and does not authorize retry or undo.",
    };
  }
}
