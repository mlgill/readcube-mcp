import { randomUUID } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { z } from "zod";
import { ReadCubeError, smartListSchema, type ReadCubeClient } from "./readcube.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const nativeQuerySchema = z
  .object({
    libraryId: id,
    query: z
      .string()
      .min(1)
      .max(16000)
      .refine((s) => s.trim().length > 0),
    searchMode: z.string().min(1).max(100).nullable(),
    sort: z
      .array(z.string().regex(/^[a-z_]+,(asc|desc)$/))
      .min(1)
      .max(5),
    pageSize: z.number().int().min(1).max(100),
    maxPages: z.number().int().min(1).max(50),
  })
  .strict();
export const smartListCreateSchema = nativeQuerySchema.extend({
  name: z
    .string()
    .min(1)
    .max(200)
    .refine((s) => s === s.trim()),
});
export const smartListMembersSchema = z
  .object({
    libraryId: id,
    smartListId: id,
    pageSize: z.number().int().min(1).max(100),
    maxPages: z.number().int().min(1).max(50),
    // Explicit fallback affects ordering only, never the saved query or mode.
    fallbackSort: nativeQuerySchema.shape.sort,
  })
  .strict();
type Source = Pick<
  ReadCubeClient,
  "sessionGeneration" | "queryLibrary" | "listSmartLists" | "getSmartList" | "createSmartList"
>;
type Input = z.infer<typeof smartListCreateSchema>;
type SmartList = z.infer<typeof smartListSchema>;
type Query = Awaited<ReturnType<Source["queryLibrary"]>>;
type Plan = { input: Input; before: SmartList[]; generation: number; matches: Query };
const identities = (result: Query) => result.papers.map((p) => p.id).sort();
const listState = (lists: SmartList[]) => [...lists].sort((a, b) => a.id.localeCompare(b.id));
const matchingName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const failure = (e: unknown) => (e instanceof ReadCubeError ? e.code : "smart_list_operation_failed");

export async function queryLibraryStable(source: Source, raw: z.infer<typeof nativeQuerySchema>) {
  const input = nativeQuerySchema.parse(raw),
    generation = source.sessionGeneration;
  const first = await source.queryLibrary(input),
    second = await source.queryLibrary(input);
  if (generation !== source.sessionGeneration) throw new ReadCubeError("session_changed");
  const membershipStable = first.complete && second.complete && same(identities(first), identities(second));
  return {
    ...second,
    complete: membershipStable,
    membershipStable,
    scope: input,
    matchSemantics: "ReadCube native server query; two current membership snapshots, not a transaction",
    firstObservationTime: first.observationTime,
  };
}

export async function smartListMembers(source: Source, raw: z.infer<typeof smartListMembersSchema>) {
  const input = smartListMembersSchema.parse(raw),
    generation = source.sessionGeneration;
  const list = await source.getSmartList(input.libraryId, input.smartListId);
  if (list.incomplete === true) throw new ReadCubeError("smart_list_incomplete");
  const result = await queryLibraryStable(source, {
    libraryId: input.libraryId,
    query: list.query,
    searchMode: list.search_mode === undefined ? null : list.search_mode,
    sort: list.sort == null || list.sort.length === 0 ? input.fallbackSort : list.sort,
    pageSize: input.pageSize,
    maxPages: input.maxPages,
  });
  const after = await source.getSmartList(input.libraryId, input.smartListId);
  if (generation !== source.sessionGeneration || !same(list, after)) throw new ReadCubeError("smart_list_changed");
  return { ...result, smartList: list };
}

export class SmartListPlans {
  #plans = new Map<string, Plan>();
  #receipts = new Map<string, { generation: number; receipt: Record<string, unknown> }>();
  #blocked = new Set<string>();
  constructor(private readonly source: Source) {}
  clear() {
    this.#plans.clear();
    this.#receipts.clear();
    this.#blocked.clear();
  }
  async preview(raw: Input) {
    const input = smartListCreateSchema.parse(raw),
      generation = this.source.sessionGeneration;
    const key = JSON.stringify([input.libraryId, input.name.toLowerCase()]);
    if (this.#blocked.has(key)) throw new ReadCubeError("smart_list_outcome_requires_reconciliation");
    if (this.#plans.size >= 20) throw new ReadCubeError("too_many_smart_list_plans");
    const before = await this.source.listSmartLists(input.libraryId);
    if (before.some((list) => matchingName(list.name, input.name))) throw new ReadCubeError("smart_list_name_exists");
    const { name: _name, ...query } = input;
    const matches = await queryLibraryStable(this.source, query);
    if (!matches.complete) throw new ReadCubeError("smart_list_preview_incomplete");
    if (
      generation !== this.source.sessionGeneration ||
      !same(listState(before), listState(await this.source.listSmartLists(input.libraryId)))
    )
      throw new ReadCubeError("smart_lists_changed");
    const token = randomUUID();
    this.#plans.set(token, structuredClone({ input, before, generation, matches }));
    return {
      planToken: token,
      input,
      matches,
      requiresConfirmation: true,
      scope:
        "Create one smart list. Does not assign tags, move papers, convert ordinary lists, or change existing smart lists.",
    };
  }
  async confirm(token: string, confirmation: "apply") {
    if (confirmation !== "apply") throw new ReadCubeError("confirmation_required");
    const cached = this.#receipts.get(token);
    if (cached && cached.generation === this.source.sessionGeneration) return structuredClone(cached.receipt);
    const plan = this.#plans.get(token);
    if (!plan || plan.generation !== this.source.sessionGeneration) throw new ReadCubeError("invalid_or_expired_plan");
    const { input, before } = plan,
      key = JSON.stringify([input.libraryId, input.name.toLowerCase()]);
    if (this.#blocked.has(key)) throw new ReadCubeError("smart_list_outcome_requires_reconciliation");
    // Reserve before the first await, including direct concurrent callers.
    this.#plans.delete(token);
    this.#blocked.add(key);
    try {
      const current = await this.source.listSmartLists(input.libraryId);
      if (!same(listState(before), listState(current))) throw new ReadCubeError("smart_lists_changed");
      if (plan.generation !== this.source.sessionGeneration) throw new ReadCubeError("session_changed");
    } catch (e) {
      this.#blocked.delete(key);
      throw e;
    }
    let returned: SmartList | null = null,
      after: SmartList | null = null;
    let writeFailureReason: string | null = null,
      readFailureReason: string | null = null;
    let candidates: SmartList[] = [],
      preserved = false;
    try {
      returned = await this.source.createSmartList(input.libraryId, input);
    } catch (e) {
      writeFailureReason = failure(e);
    }
    try {
      const lists = await this.source.listSmartLists(input.libraryId);
      candidates = lists.filter(
        (list) => !before.some((old) => old.id === list.id) && matchingName(list.name, input.name),
      );
      preserved = before.every((old) =>
        same(
          old,
          lists.find((list) => list.id === old.id),
        ),
      );
      if (returned !== null) after = await this.source.getSmartList(input.libraryId, returned.id);
    } catch (e) {
      readFailureReason = failure(e);
    }
    const expected = (list: SmartList | null) =>
      list !== null &&
      list.collection_id === input.libraryId &&
      !list.deleted &&
      list.name === input.name &&
      list.query === input.query &&
      same(list.sort, input.sort) &&
      (list.search_mode === undefined ? null : list.search_mode) === input.searchMode &&
      list.incomplete !== true;
    const verified =
      plan.generation === this.source.sessionGeneration &&
      writeFailureReason === null &&
      readFailureReason === null &&
      expected(returned) &&
      expected(after) &&
      returned!.id === after!.id &&
      !before.some((old) => old.id === returned!.id) &&
      candidates.length === 1 &&
      candidates[0]!.id === returned!.id &&
      preserved;
    const receipt = {
      status: verified ? "verified" : "outcome-unknown",
      input,
      before,
      returned,
      after,
      candidateIds: candidates.map((list) => list.id),
      preservedExistingSmartLists: preserved,
      writeFailureReason,
      readFailureReason,
      retryAllowed: false,
      observationTime: new Date().toISOString(),
    };
    if (verified) this.#blocked.delete(key);
    this.#receipts.set(token, { generation: plan.generation, receipt });
    if (this.#receipts.size > 20) this.#receipts.delete(this.#receipts.keys().next().value!);
    return structuredClone(receipt);
  }
}
