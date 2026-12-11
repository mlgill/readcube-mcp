import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { DurableJournal } from "./durable-journal.js";
import { ReadCubeError } from "./readcube.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const libraryManagementActionSchema = z
  .object({
    kind: z.literal("edit-library-settings"),
    name: z.string().trim().min(1).max(200).nullable(),
    description: z.string().max(10000).nullable(),
  })
  .strict()
  .refine(
    (value) => value.name !== null || value.description !== null,
    "At least one setting must be explicit; null leaves a setting unchanged",
  );
export type LibraryManagementAction = z.infer<typeof libraryManagementActionSchema>;
export type LibraryManagementSnapshot = {
  accountId: string;
  collection: Record<string, unknown>;
  editable: Record<string, unknown>;
};
export type LibraryManagementSource = {
  readonly sessionGeneration: number;
  getLibraryManagementSnapshot(libraryId: string): Promise<LibraryManagementSnapshot>;
  listLibraryManagementLibraries(): Promise<{
    accountId: string;
    libraries: Record<string, unknown>[];
    complete: boolean;
  }>;
  patchLibraryManagement(libraryId: string, patch: { name: string; description: string }): Promise<unknown>;
};
function fail(code: string): never {
  throw new ReadCubeError(code);
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("library_management_schema_invalid");
  return value as Record<string, unknown>;
}
function identity(value: Record<string, unknown>, expected: string) {
  const keys = ["id", "collection_id"].filter((key) => Object.hasOwn(value, key));
  if (!keys.length || keys.some((key) => value[key] !== expected)) fail("library_management_identity_mismatch");
}
function validate(value: LibraryManagementSnapshot, libraryId: string) {
  if (!id.safeParse(value.accountId).success) fail("library_management_account_invalid");
  const collection = object(value.collection),
    editable = object(value.editable);
  identity(collection, libraryId);
  identity(editable, libraryId);
  if (
    collection.status !== "active" ||
    editable.status !== "active" ||
    collection.shared !== true ||
    editable.shared !== true
  )
    fail("library_management_active_shared_library_required");
  object(collection.user);
  object(editable.role_settings);
  if (!Array.isArray(editable.members)) fail("library_management_members_unavailable");
  if (
    typeof collection.name !== "string" ||
    typeof editable.name !== "string" ||
    collection.name !== editable.name ||
    typeof collection.description !== "string" ||
    typeof editable.description !== "string" ||
    collection.description !== editable.description
  )
    fail("library_management_settings_projection_unsupported");
  return structuredClone(value);
}
function writable(value: LibraryManagementSnapshot) {
  const user = object(value.collection.user);
  if (user.can_manage_collection !== true || !["owner", "admin"].includes(String(user.role)))
    fail("library_management_write_permission_unverified");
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
function stable(value: LibraryManagementSnapshot) {
  const result = structuredClone(value);
  // Observed collection revision timestamp; unknown fields remain compared.
  delete result.collection.updated_at;
  delete result.editable.updated_at;
  return result;
}
const digest = (value: LibraryManagementSnapshot) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(stable(value))))
    .digest("hex");
const proofSchema = z
  .object({
    kind: z.literal("library-management-snapshot-proof"),
    accountId: id,
    libraryId: id,
    digest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const proof = (value: LibraryManagementSnapshot, libraryId: string) =>
  proofSchema.parse({
    kind: "library-management-snapshot-proof",
    accountId: value.accountId,
    libraryId,
    digest: digest(value),
  });
const normalizedName = (name: string) => name.normalize("NFKC").trim().toLowerCase();
const reason = (error: unknown) =>
  error instanceof ReadCubeError ? error.code : "library_management_operation_failed";
type Plan = {
  libraryId: string;
  action: LibraryManagementAction;
  generation: number;
  before: LibraryManagementSnapshot;
  expected: LibraryManagementSnapshot;
  patch: { name: string; description: string };
};
export type LibraryManagementReceipt = {
  status: "verified" | "outcome-unknown";
  accountId: string;
  libraryId: string;
  action: LibraryManagementAction;
  attempted: boolean;
  journalPath: string;
  writeFailureReason: string | null;
  verificationFailureReason: string | null;
  retryAllowed: false;
  notificationsRequested: false;
};

/** Library settings only. Member mutations and sharing never dispatch here. */
export class LibraryManagementPlans {
  #plans = new Map<string, Plan>();
  #receipts = new Map<string, LibraryManagementReceipt>();
  #inflight = new Set<string>();
  #targets = new Set<string>();
  #uncertain = new Set<string>();
  constructor(private readonly source: LibraryManagementSource) {}
  clear() {
    this.#plans.clear();
    this.#receipts.clear();
  }
  async #read(libraryId: string) {
    return validate(await this.source.getLibraryManagementSnapshot(libraryId), libraryId);
  }
  async inspect(libraryId: string) {
    id.parse(libraryId);
    const generation = this.source.sessionGeneration,
      before = await this.#read(libraryId),
      after = await this.#read(libraryId);
    if (generation !== this.source.sessionGeneration || !isDeepStrictEqual(before, after))
      fail("library_management_snapshot_changed");
    const user = object(before.collection.user),
      members = before.editable.members as unknown[];
    return {
      accountId: before.accountId,
      libraryId,
      name: before.collection.name,
      description: before.collection.description,
      role: typeof user.role === "string" ? user.role : null,
      capabilities: Object.fromEntries(
        Object.entries(user).filter(
          ([key, value]) => /^can_[a-z_]+$/.test(key) && (typeof value === "boolean" || value === null),
        ),
      ),
      members: members.map((value) => {
        const row = object(value);
        return {
          id: typeof row.id === "string" ? row.id : null,
          type: typeof row.type === "string" ? row.type : null,
          name: typeof row.name === "string" ? row.name : null,
          email: typeof row.email === "string" ? row.email : null,
          role: typeof row.role === "string" ? row.role : null,
        };
      }),
      roleSettings: Object.fromEntries(
        Object.entries(object(before.editable.role_settings)).filter(
          ([key, value]) => /^(?:member|viewer)_[a-z_]+$/.test(key) && typeof value === "boolean",
        ),
      ),
      membershipCompleteness: "Current stable provider response only; no independent pagination contract claimed",
      publicSharing: {
        publicIdPresent: typeof before.collection.public_id === "string" && before.collection.public_id.length > 0,
        discoverable: typeof before.collection.discoverable === "boolean" ? before.collection.discoverable : null,
      },
      settingsSupported: user.can_manage_collection === true && ["owner", "admin"].includes(String(user.role)),
      unsupportedMutations: [
        "create-library",
        "invite-member",
        "change-member-role",
        "remove-member",
        "change-role-permissions",
        "public-sharing",
        "delete-library",
        "archive-library",
        "restore-library",
      ],
    };
  }
  async readiness(
    libraryId: string,
    operation:
      | "create-library"
      | "invite-member"
      | "change-member-role"
      | "remove-member"
      | "change-role-permissions"
      | "public-sharing"
      | "delete-library"
      | "archive-library"
      | "restore-library",
  ) {
    z.enum([
      "create-library",
      "invite-member",
      "change-member-role",
      "remove-member",
      "change-role-permissions",
      "public-sharing",
      "delete-library",
      "archive-library",
      "restore-library",
    ]).parse(operation);
    const inventory = await this.inspect(libraryId);
    return {
      accountId: inventory.accountId,
      libraryId,
      operation,
      ready: false,
      dispatchAllowed: false,
      notificationsRequested: false,
      gaps:
        operation === "create-library"
          ? [
              "Server-assigned identity and lost-acknowledgment reconciliation not implemented",
              "Account creation entitlement not independently verified",
            ]
          : [
              "Exact mutation response and complete member/public-state verification not implemented",
              "Notification, role-change and irreversible effects require an exact approved action",
            ],
      capabilities: inventory.capabilities,
    };
  }
  async #checkName(libraryId: string, accountId: string, name: string) {
    const first = await this.source.listLibraryManagementLibraries(),
      second = await this.source.listLibraryManagementLibraries();
    if (!first.complete || !second.complete) fail("library_management_inventory_incomplete");
    if (first.accountId !== accountId || second.accountId !== accountId) fail("library_management_account_changed");
    function names(rows: Record<string, unknown>[]) {
      const seen = new Set<string>();
      return rows
        .map((row) => {
          const value = object(row),
            key = typeof value.id === "string" ? value.id : value.collection_id;
          if (
            !id.safeParse(key).success ||
            seen.has(String(key)) ||
            (Object.hasOwn(value, "id") && Object.hasOwn(value, "collection_id") && value.id !== value.collection_id)
          )
            fail("library_management_inventory_identity_invalid");
          seen.add(String(key));
          if (value.name !== null && typeof value.name !== "string")
            fail("library_management_inventory_schema_invalid");
          if (typeof value.status !== "string") fail("library_management_inventory_schema_invalid");
          return { id: String(key), name: value.name, status: value.status };
        })
        .sort((a, b) => a.id.localeCompare(b.id));
    }
    const a = names(first.libraries),
      b = names(second.libraries);
    if (!isDeepStrictEqual(a, b)) fail("library_management_inventory_changed");
    if (!a.some((row) => row.id === libraryId)) fail("library_management_target_missing_from_inventory");
    if (
      a.some(
        (row) =>
          row.id !== libraryId && typeof row.name === "string" && normalizedName(row.name) === normalizedName(name),
      )
    )
      fail("library_management_name_collision");
  }
  async preview(libraryId: string, input: LibraryManagementAction) {
    id.parse(libraryId);
    const action = libraryManagementActionSchema.parse(input),
      generation = this.source.sessionGeneration,
      before = await this.#read(libraryId);
    writable(before);
    if (this.#uncertain.has(JSON.stringify([before.accountId, libraryId])))
      fail("library_management_outcome_requires_reconciliation");
    const expected = structuredClone(before),
      name = action.name === null ? String(before.collection.name) : action.name,
      description = action.description === null ? String(before.collection.description) : action.description;
    if (action.name !== null && action.name !== before.collection.name)
      await this.#checkName(libraryId, before.accountId, name);
    expected.collection.name = name;
    expected.editable.name = name;
    expected.collection.description = description;
    expected.editable.description = description;
    const again = await this.#read(libraryId);
    if (generation !== this.source.sessionGeneration || !isDeepStrictEqual(before, again))
      fail("library_management_precondition_changed");
    const planToken = randomUUID(),
      patch = { name, description };
    this.#plans.set(planToken, { libraryId, action, generation, before, expected, patch });
    return structuredClone({
      planToken,
      accountId: before.accountId,
      libraryId,
      action,
      patch,
      noOp: isDeepStrictEqual(before, expected),
      notificationsRequested: false,
      preservation: "All returned collection and editable/member fields except updated_at timestamps",
      verification: "Source-backed and synthetic only; live acceptance is separate",
    });
  }
  async confirm(planToken: string, confirmation: "apply", receiptDirectory: string): Promise<LibraryManagementReceipt> {
    if (confirmation !== "apply") fail("library_management_confirmation_required");
    const cached = this.#receipts.get(planToken);
    if (cached) return structuredClone(cached);
    if (this.#inflight.has(planToken)) fail("library_management_dispatch_in_progress");
    const plan = this.#plans.get(planToken);
    if (!plan) fail("library_management_plan_unavailable");
    this.#inflight.add(planToken);
    const target = JSON.stringify([plan.before.accountId, plan.libraryId]);
    let ownsTarget = false;
    try {
      if (this.#targets.has(target) || this.#uncertain.has(target))
        fail("library_management_outcome_requires_reconciliation");
      this.#targets.add(target);
      ownsTarget = true;
      if (plan.generation !== this.source.sessionGeneration) fail("library_management_session_changed");
      const before = await this.#read(plan.libraryId);
      writable(before);
      if (!isDeepStrictEqual(before, plan.before)) fail("library_management_precondition_changed");
      if (plan.action.name !== null && plan.action.name !== plan.before.collection.name)
        await this.#checkName(plan.libraryId, before.accountId, plan.patch.name);
      if (
        !isDeepStrictEqual(await this.#read(plan.libraryId), plan.before) ||
        plan.generation !== this.source.sessionGeneration
      )
        fail("library_management_precondition_changed");
      const journal = await DurableJournal.reserve(receiptDirectory, planToken, {
        kind: "library-management",
        accountId: before.accountId,
        libraryId: plan.libraryId,
        action: plan.action,
        scopeKey: JSON.stringify([before.accountId, plan.libraryId]),
        targetKeys: ["library:" + plan.libraryId],
      });
      this.#plans.delete(planToken);
      try {
        const receipt: LibraryManagementReceipt = {
          status: "outcome-unknown",
          accountId: before.accountId,
          libraryId: plan.libraryId,
          action: plan.action,
          attempted: !isDeepStrictEqual(plan.before, plan.expected),
          journalPath: journal.path,
          writeFailureReason: null,
          verificationFailureReason: null,
          retryAllowed: false,
          notificationsRequested: false,
        };
        await journal.markAttempt(
          plan.libraryId,
          proof(plan.before, plan.libraryId),
          proof(plan.expected, plan.libraryId),
        );
        this.#uncertain.add(target);
        if (receipt.attempted)
          try {
            if (plan.generation !== this.source.sessionGeneration) {
              receipt.attempted = false;
              fail("library_management_session_changed");
            }
            await this.source.patchLibraryManagement(plan.libraryId, plan.patch);
          } catch (error) {
            receipt.writeFailureReason = reason(error);
          }
        try {
          if (plan.action.name !== null && plan.action.name !== plan.before.collection.name)
            await this.#checkName(plan.libraryId, before.accountId, plan.patch.name);
          const after = await this.#read(plan.libraryId);
          if (after.accountId !== before.accountId || plan.generation !== this.source.sessionGeneration)
            fail("library_management_account_or_session_changed");
          if (digest(after) !== digest(plan.expected)) fail("library_management_preservation_failed");
          if (receipt.writeFailureReason === null) receipt.status = "verified";
          else receipt.verificationFailureReason = "library_management_write_acknowledgment_failed";
        } catch (error) {
          receipt.verificationFailureReason = reason(error);
        }
        await journal.recordOutcome(plan.libraryId, receipt);
        await journal.finish(receipt);
        if (receipt.status === "verified") this.#uncertain.delete(target);
        this.#receipts.set(planToken, structuredClone(receipt));
        return receipt;
      } finally {
        await journal.close();
      }
    } finally {
      this.#inflight.delete(planToken);
      if (ownsTarget) this.#targets.delete(target);
    }
  }
  async reconcile(journalPath: string) {
    const journal = await DurableJournal.read(journalPath),
      intent = object(journal.intent);
    if (
      intent.kind !== "library-management" ||
      !id.safeParse(intent.libraryId).success ||
      !id.safeParse(intent.accountId).success
    )
      fail("library_management_journal_invalid");
    const libraryId = String(intent.libraryId),
      outcomes = [];
    for (const attempt of journal.attempts) {
      const before = proofSchema.parse(attempt.before),
        expected = proofSchema.parse(attempt.expected);
      if (
        before.accountId !== intent.accountId ||
        expected.accountId !== intent.accountId ||
        before.libraryId !== libraryId ||
        expected.libraryId !== libraryId ||
        attempt.itemId !== libraryId
      )
        fail("library_management_journal_identity_mismatch");
      try {
        const after = await this.#read(libraryId);
        if (after.accountId !== intent.accountId) fail("library_management_account_changed");
        const value = digest(after);
        outcomes.push({
          libraryId,
          state:
            value === expected.digest ? "matches-expected" : value === before.digest ? "matches-before" : "changed",
          retryAllowed: false,
        });
      } catch (error) {
        outcomes.push({ libraryId, state: "unverified", reason: reason(error), retryAllowed: false });
      }
    }
    return {
      libraryId,
      accountId: intent.accountId,
      outcomes,
      incompleteTail: journal.incompleteTail,
      retryAllowed: false,
      reconciliationOnly: true,
      warning:
        "State comparison neither overrides failed acknowledgments nor authorizes retry or releases unresolved target locks",
    };
  }
}
