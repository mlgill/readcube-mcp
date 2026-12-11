import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ReadCubeError } from "./readcube.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/i);
const text = z.string().max(100000);
export const readingActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("set-read-state"), paperId: id, unread: z.boolean() }).strict(),
  z.object({ kind: z.literal("set-record-notes"), paperId: id, notes: text.nullable() }).strict(),
  z.object({ kind: z.literal("edit-annotation-note"), paperId: id, annotationId: id, note: text }).strict(),
  z
    .object({
      kind: z.literal("create-note"),
      paperId: id,
      fileSha256: hash,
      pageIndex: z.number().int().nonnegative(),
      position: z.tuple([z.number().finite().nonnegative(), z.number().finite().nonnegative()]),
      note: text.min(1),
      colorId: z.number().int().min(1).max(12),
      geometryEvidence: z.string().min(1).max(2000),
      confirmedPdfSpace: z.literal(true),
    })
    .strict(),
]);
export type ReadingAction = z.infer<typeof readingActionSchema>;
export type ReadingSnapshot = { paper: Record<string, unknown>; annotations: Record<string, unknown>[] };
export type CreatedNote = {
  id: string;
  type: "note";
  sha256: string;
  page_start: number;
  position: [number, number];
  note: string;
  color_id: number;
  renderer: "pdfjs";
  source: "reader";
};
type TimestampField = { present: false } | { present: true; value: string | null };
type ReadHistory = {
  last_read: string | null;
  last_read_total: string | null;
  view_count: number | null;
  view_count_total: number;
};
export type ReadingSource = {
  readonly sessionGeneration: number;
  getReadingSnapshot(libraryId: string, paperId: string): Promise<ReadingSnapshot>;
  setReadingState(libraryId: string, paperId: string, unread: boolean): Promise<unknown>;
  setReadingNotes(libraryId: string, paperId: string, notes: string | null): Promise<unknown>;
  editReadingAnnotation(
    libraryId: string,
    paperId: string,
    annotationId: string,
    note: string,
    type: string,
  ): Promise<unknown>;
  createReadingNote(libraryId: string, paperId: string, note: CreatedNote): Promise<unknown>;
};
type Plan = {
  libraryId: string;
  action: ReadingAction;
  generation: number;
  before: ReadingSnapshot;
  expected: ReadingSnapshot;
  created: CreatedNote | null;
};
export type ReadingReceipt = {
  status: "verified" | "outcome-unknown";
  libraryId: string;
  action: ReadingAction;
  annotationId: string | null;
  attempted: boolean;
  noOp: boolean;
  writeFailureReason: string | null;
  verificationFailureReason: string | null;
  beforeDigest: string;
  expectedDigest: string | null;
  afterDigest: string | null;
  retryAllowed: false;
  creationProof: { unchangedDigest: string; note: CreatedNote } | null;
  annotationProof: { unchangedDigest: string; originalLastAnnotated: TimestampField } | null;
  lastAnnotated: { before: TimestampField; after: TimestampField | null } | null;
  readHistory: { before: ReadHistory; after: ReadHistory | null; rule: "first-view" | "undo-single-view" } | null;
  readingProof: { expectedBaselineDigest: string; rule: "first-view" | "undo-single-view" } | null;
  revision: { before: number | null; after: number | null };
  preservation: "All returned content fields; modified/monotonic seq, selected annotation timestamp and supported read-history effects reported separately";
};
const timestampFieldSchema = z.discriminatedUnion("present", [
  z.object({ present: z.literal(false) }).strict(),
  z.object({ present: z.literal(true), value: z.string().nullable() }).strict(),
]);
const createdNoteSchema = z
  .object({
    id,
    type: z.literal("note"),
    sha256: hash,
    page_start: z.number().int().nonnegative(),
    position: z.tuple([z.number().finite().nonnegative(), z.number().finite().nonnegative()]),
    note: text.min(1),
    color_id: z.number().int().min(1).max(12),
    renderer: z.literal("pdfjs"),
    source: z.literal("reader"),
  })
  .strict();
const historySchema = z
  .object({
    last_read: z.string().nullable(),
    last_read_total: z.string().nullable(),
    view_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    view_count_total: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export const readingReceiptSchema = z
  .object({
    status: z.enum(["verified", "outcome-unknown"]),
    libraryId: id,
    action: readingActionSchema,
    annotationId: id.nullable(),
    attempted: z.boolean(),
    noOp: z.boolean(),
    writeFailureReason: z.string().nullable(),
    verificationFailureReason: z.string().nullable(),
    beforeDigest: hash,
    expectedDigest: hash.nullable(),
    afterDigest: hash.nullable(),
    retryAllowed: z.literal(false),
    creationProof: z.object({ unchangedDigest: hash, note: createdNoteSchema }).strict().nullable(),
    annotationProof: z
      .object({ unchangedDigest: hash, originalLastAnnotated: timestampFieldSchema })
      .strict()
      .nullable(),
    lastAnnotated: z
      .object({ before: timestampFieldSchema, after: timestampFieldSchema.nullable() })
      .strict()
      .nullable(),
    readHistory: z
      .object({
        before: historySchema,
        after: historySchema.nullable(),
        rule: z.enum(["first-view", "undo-single-view"]),
      })
      .strict()
      .nullable(),
    readingProof: z
      .object({ expectedBaselineDigest: hash, rule: z.enum(["first-view", "undo-single-view"]) })
      .strict()
      .nullable(),
    revision: z
      .object({
        before: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
        after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
      })
      .strict(),
    preservation: z.literal(
      "All returned content fields; modified/monotonic seq, selected annotation timestamp and supported read-history effects reported separately",
    ),
  })
  .strict();

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}
function stable(snapshot: ReadingSnapshot): ReadingSnapshot {
  const result = structuredClone(snapshot);
  const user = result.paper.user_data as Record<string, unknown>;
  delete user.modified;
  delete result.paper.modified;
  result.annotations.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  for (const row of result.annotations) delete row.modified;
  return result;
}
const same = (a: ReadingSnapshot, b: ReadingSnapshot) => isDeepStrictEqual(stable(a), stable(b));
const digest = (value: ReadingSnapshot) => {
  const result = stable(value);
  delete result.paper.seq;
  return createHash("sha256")
    .update(JSON.stringify(canonical(result)))
    .digest("hex");
};
function validRevision(before: ReadingSnapshot, after: ReadingSnapshot) {
  const a = before.paper.seq,
    b = after.paper.seq;
  return (
    (a === undefined && b === undefined) ||
    (typeof a === "number" &&
      Number.isSafeInteger(a) &&
      a >= 0 &&
      typeof b === "number" &&
      Number.isSafeInteger(b) &&
      b >= a)
  );
}
function sameAfter(before: ReadingSnapshot, after: ReadingSnapshot, expected: ReadingSnapshot) {
  if (!validRevision(before, after)) return false;
  const adjusted = structuredClone(expected);
  if (Object.hasOwn(after.paper, "seq")) adjusted.paper.seq = after.paper.seq;
  return same(after, adjusted);
}
function timestampField(snapshot: ReadingSnapshot): TimestampField {
  const user = snapshot.paper.user_data as Record<string, unknown>;
  if (!Object.hasOwn(user, "last_annotated")) return { present: false };
  const value = user.last_annotated;
  if (value !== null && (typeof value !== "string" || !Number.isFinite(Date.parse(value))))
    fail("reading_annotation_timestamp_invalid");
  return { present: true, value: value as string | null };
}
function restoreTimestamp(snapshot: ReadingSnapshot, original: TimestampField) {
  const user = snapshot.paper.user_data as Record<string, unknown>;
  if (original.present) user.last_annotated = original.value;
  else delete user.last_annotated;
}
function annotationTimestampValid(after: ReadingSnapshot, annotationId: string, original: TimestampField) {
  const current = timestampField(after),
    row = after.annotations.find((row) => row.id === annotationId);
  if (!current.present || typeof current.value !== "string" || !row || row.modified !== current.value) return false;
  return !original.present || original.value === null || Date.parse(current.value) >= Date.parse(original.value);
}
function readHistory(snapshot: ReadingSnapshot): ReadHistory {
  const user = snapshot.paper.user_data as Record<string, unknown>;
  const parsed = historySchema.safeParse(
    Object.fromEntries(
      ["last_read", "last_read_total", "view_count", "view_count_total"].map((field) => [field, user[field]]),
    ),
  );
  if (!parsed.success) fail("reading_history_not_supported");
  return parsed.data;
}
function readRule(action: ReadingAction, snapshot: ReadingSnapshot) {
  if (
    action.kind !== "set-read-state" ||
    (snapshot.paper.user_data as Record<string, unknown>).unread === action.unread
  )
    return null;
  const history = readHistory(snapshot),
    unread = (snapshot.paper.user_data as Record<string, unknown>).unread;
  if (
    !action.unread &&
    unread === true &&
    history.last_read === null &&
    history.last_read_total === null &&
    history.view_count === null &&
    history.view_count_total === 0
  )
    return "first-view" as const;
  if (
    action.unread &&
    unread === false &&
    typeof history.last_read === "string" &&
    Number.isFinite(Date.parse(history.last_read)) &&
    history.last_read_total === history.last_read &&
    history.view_count === 1 &&
    history.view_count_total === 1
  )
    return "undo-single-view" as const;
  fail("reading_history_not_supported");
}
function applyReadHistory(
  snapshot: ReadingSnapshot,
  rule: "first-view" | "undo-single-view",
  timestamp: string | null,
) {
  Object.assign(
    snapshot.paper.user_data as Record<string, unknown>,
    rule === "first-view"
      ? { last_read: timestamp, last_read_total: timestamp, view_count: 1, view_count_total: 1 }
      : { last_read: null, last_read_total: null, view_count: null, view_count_total: 0 },
  );
}
function readTimestampValid(snapshot: ReadingSnapshot) {
  const user = snapshot.paper.user_data as Record<string, unknown>;
  return (
    typeof user.modified === "string" &&
    Number.isFinite(Date.parse(user.modified)) &&
    user.last_read === user.modified &&
    user.last_read_total === user.modified
  );
}
const key = (libraryId: string, paperId: string) => JSON.stringify([libraryId, paperId]);
function fail(code: string): never {
  throw new ReadCubeError(code);
}
function validate(snapshot: ReadingSnapshot, libraryId: string, paperId: string) {
  if (
    snapshot.paper.id !== paperId ||
    snapshot.paper.collection_id !== libraryId ||
    snapshot.paper.deleted !== false ||
    typeof snapshot.paper.user_data !== "object" ||
    snapshot.paper.user_data === null ||
    Array.isArray(snapshot.paper.user_data) ||
    !Array.isArray(snapshot.paper.files)
  )
    fail("reading_identity_mismatch");
  if (
    Object.hasOwn(snapshot.paper, "seq") &&
    (typeof snapshot.paper.seq !== "number" || !Number.isSafeInteger(snapshot.paper.seq) || snapshot.paper.seq < 0)
  )
    fail("reading_invalid_revision");
  const ids = new Set<string>();
  for (const row of snapshot.annotations) {
    if (!id.safeParse(row.id).success || row.item_id !== `${libraryId}:${paperId}` || ids.has(String(row.id)))
      fail("reading_identity_mismatch");
    ids.add(String(row.id));
  }
}
function expected(action: ReadingAction, before: ReadingSnapshot, created: CreatedNote | null) {
  const result = structuredClone(before);
  const user = result.paper.user_data as Record<string, unknown>;
  if (action.kind === "set-read-state") user.unread = action.unread;
  if (action.kind === "set-record-notes") user.notes = action.notes;
  if (action.kind === "edit-annotation-note") {
    const row = result.annotations.find((row) => row.id === action.annotationId);
    if (!row || row.deleted === true || !["note", "highlight", "underline", "strikethrough"].includes(String(row.type)))
      fail("reading_annotation_not_editable");
    row.note = action.note;
    if (row.type !== "note") row.has_note = Boolean(action.note);
  }
  if (created) {
    user.has_annotations = true;
    result.annotations.push({ ...created, item_id: `${before.paper.collection_id}:${action.paperId}` });
  }
  return result;
}

/** One consumed token dispatches at most once. Raw snapshots stay process-local;
 * restart reconciliation compares digest-only receipts and never writes. */
export class ReadingPlans {
  #plans = new Map<string, Plan>();
  #receipts = new Map<string, { generation: number; receipt: ReadingReceipt }>();
  #uncertain = new Set<string>();
  constructor(private readonly source: ReadingSource) {}
  clear() {
    this.#plans.clear();
    this.#receipts.clear();
  }
  async #read(libraryId: string, paperId: string) {
    const result = await this.source.getReadingSnapshot(libraryId, paperId);
    validate(result, libraryId, paperId);
    return result;
  }
  async preview(libraryId: string, input: ReadingAction) {
    if (!id.safeParse(libraryId).success) fail("invalid_source_id");
    const parsed = readingActionSchema.safeParse(input);
    if (!parsed.success) fail("invalid_reading_action");
    const action = parsed.data;
    if (this.#uncertain.has(key(libraryId, action.paperId))) fail("reading_outcome_requires_reconciliation");
    const generation = this.source.sessionGeneration;
    const before = await this.#read(libraryId, action.paperId);
    let created: CreatedNote | null = null;
    if (action.kind === "create-note") {
      const file = (before.paper.files as Record<string, unknown>[]).find(
        (file) => typeof file.sha256 === "string" && file.sha256.toLowerCase() === action.fileSha256.toLowerCase(),
      );
      if (
        !file ||
        file.file_type !== "pdf" ||
        typeof file.pages !== "number" ||
        !Number.isInteger(file.pages) ||
        action.pageIndex >= file.pages
      )
        fail("reading_annotation_file_unverified");
      created = {
        id: randomUUID(),
        type: "note",
        sha256: action.fileSha256.toLowerCase(),
        page_start: action.pageIndex,
        position: action.position,
        note: action.note,
        color_id: action.colorId,
        renderer: "pdfjs",
        source: "reader",
      };
    }
    const after = expected(action, before, created);
    const historyRule = readRule(action, before);
    if (historyRule) applyReadHistory(after, historyRule, null);
    const annotationAction = action.kind === "create-note" || action.kind === "edit-annotation-note";
    if (annotationAction) timestampField(before);
    if (generation !== this.source.sessionGeneration) fail("reading_session_changed");
    for (const [token, plan] of this.#plans) if (plan.generation !== generation) this.#plans.delete(token);
    if (this.#plans.size >= 20) fail("reading_plan_capacity");
    const planToken = randomUUID();
    this.#plans.set(planToken, { libraryId, action, generation, before, expected: after, created });
    const user = before.paper.user_data as Record<string, unknown>;
    const selected =
      action.kind === "edit-annotation-note" ? before.annotations.find((row) => row.id === action.annotationId)! : null;
    return {
      planToken,
      libraryId,
      action,
      annotationId: created?.id ?? (action.kind === "edit-annotation-note" ? action.annotationId : null),
      beforeDigest: digest(before),
      noOp: created === null && same(before, after),
      requiresConfirmation: true,
      originalReadingState: Object.hasOwn(user, "unread") ? { present: true, value: user.unread } : { present: false },
      originalNotes: Object.hasOwn(user, "notes") ? { present: true, value: user.notes } : { present: false },
      originalAnnotation: selected
        ? {
            id: selected.id,
            item_id: selected.item_id,
            type: selected.type,
            sha256: selected.sha256,
            page_start: selected.page_start,
            page_end: selected.page_end,
            note: Object.hasOwn(selected, "note") ? { present: true, value: selected.note } : { present: false },
            has_note: Object.hasOwn(selected, "has_note")
              ? { present: true, value: selected.has_note }
              : { present: false },
          }
        : null,
      annotationCount: before.annotations.length,
      allowedServerEffects: {
        modified: "Record/annotation modification timestamps",
        seq: "Safe integer monotonic server revision; reported in receipt",
        last_annotated: annotationAction
          ? "Selected annotation modification timestamp only; must equal its exact persisted modified value"
          : "Must remain unchanged",
        readHistory:
          historyRule === "first-view"
            ? "last_read/last_read_total equal persisted modified; view_count/view_count_total become1"
            : historyRule === "undo-single-view"
              ? "last_read/last_read_total/view_count become null; view_count_total becomes0"
              : "Must remain unchanged",
      },
      originalReadHistory:
        action.kind === "set-read-state"
          ? Object.fromEntries(
              ["last_read", "last_read_total", "view_count", "view_count_total"].map((field) => [
                field,
                Object.hasOwn(user, field) ? { present: true, value: user[field] } : { present: false },
              ]),
            )
          : null,
      scope:
        "Selected reading state or note text only; no geometry edits, annotation deletion, or record deletion. Missing/null/empty originals are not silently normalized. New note positions are explicit bottom-left PDF-space coordinates on a zero-based source page.",
    };
  }
  async confirm(planToken: string, confirmation: "apply"): Promise<ReadingReceipt> {
    if (confirmation !== "apply") fail("reading_confirmation_required");
    const cached = this.#receipts.get(planToken);
    if (cached?.generation === this.source.sessionGeneration) return structuredClone(cached.receipt);
    const plan = this.#plans.get(planToken);
    if (!plan) fail("reading_plan_unavailable");
    this.#plans.delete(planToken);
    if (plan.generation !== this.source.sessionGeneration) fail("reading_session_changed");
    const target = key(plan.libraryId, plan.action.paperId);
    if (this.#uncertain.has(target)) fail("reading_outcome_requires_reconciliation");
    const current = await this.#read(plan.libraryId, plan.action.paperId);
    if (plan.generation !== this.source.sessionGeneration) fail("reading_session_changed");
    if (!same(current, plan.before)) fail("reading_precondition_changed");
    if (this.#uncertain.has(target)) fail("reading_outcome_requires_reconciliation");
    const noOp = !plan.created && same(plan.before, plan.expected);
    const historyRule = readRule(plan.action, plan.before);
    this.#uncertain.add(target);
    let failure: string | null = null;
    if (!noOp)
      try {
        const action = plan.action;
        if (action.kind === "set-read-state")
          await this.source.setReadingState(plan.libraryId, action.paperId, action.unread);
        if (action.kind === "set-record-notes")
          await this.source.setReadingNotes(plan.libraryId, action.paperId, action.notes);
        if (action.kind === "edit-annotation-note")
          await this.source.editReadingAnnotation(
            plan.libraryId,
            action.paperId,
            action.annotationId,
            action.note,
            String(plan.before.annotations.find((row) => row.id === action.annotationId)!.type),
          );
        if (plan.created) await this.source.createReadingNote(plan.libraryId, action.paperId, plan.created);
      } catch (error) {
        failure = error instanceof ReadCubeError ? error.code : "write_failed";
      }
    let after: ReadingSnapshot | null = null;
    let verified = false;
    let verificationFailure: string | null = null;
    let lastAnnotatedAfter: TimestampField | null = null;
    let historyAfter: ReadHistory | null = null;
    const annotationId =
      plan.created?.id ?? (plan.action.kind === "edit-annotation-note" ? plan.action.annotationId : null);
    const originalLastAnnotated = annotationId ? timestampField(plan.before) : null;
    let expectedState = structuredClone(plan.expected);
    try {
      after = await this.#read(plan.libraryId, plan.action.paperId);
      if (historyRule) {
        historyAfter = readHistory(after);
        if (historyRule === "first-view" && !readTimestampValid(after)) fail("reading_history_timestamp_invalid");
        applyReadHistory(
          expectedState,
          historyRule,
          historyRule === "first-view" ? String((after.paper.user_data as Record<string, unknown>).modified) : null,
        );
      }
      if (annotationId) lastAnnotatedAfter = timestampField(after);
      if (annotationId && !noOp) {
        if (!annotationTimestampValid(after, annotationId, originalLastAnnotated!))
          fail("reading_annotation_timestamp_invalid");
        restoreTimestamp(expectedState, timestampField(after));
      }
      if (plan.created) {
        const row = after.annotations.find((row) => row.id === plan.created!.id);
        // Creation has service-assigned ownership/timestamps. Preserve all old
        // annotations and verify every submitted field before accepting these
        // new fields into the exact subsequent reconciliation ledger.
        if (
          row &&
          row.deleted !== true &&
          Object.entries(plan.created).every(([field, value]) => isDeepStrictEqual(row[field], value)) &&
          row.item_id === `${plan.libraryId}:${plan.action.paperId}`
        ) {
          const expectedAfter = structuredClone(expectedState);
          expectedAfter.annotations[expectedAfter.annotations.length - 1] = structuredClone(row);
          verified = sameAfter(plan.before, after, expectedAfter);
        }
      } else verified = sameAfter(plan.before, after, expectedState);
      verified =
        verified &&
        plan.generation === this.source.sessionGeneration &&
        failure !== "reading_response_identity_mismatch";
      if (!verified) verificationFailure = "reading_readback_mismatch";
    } catch (error) {
      verificationFailure = error instanceof ReadCubeError ? error.code : "reading_readback_failed";
    }
    const receipt: ReadingReceipt = {
      status: verified ? "verified" : "outcome-unknown",
      libraryId: plan.libraryId,
      action: plan.action,
      annotationId: plan.created?.id ?? (plan.action.kind === "edit-annotation-note" ? plan.action.annotationId : null),
      attempted: !noOp,
      noOp,
      writeFailureReason: failure,
      beforeDigest: digest(plan.before),
      verificationFailureReason: verificationFailure,
      expectedDigest:
        verified && after
          ? digest(after)
          : plan.created || (!noOp && (annotationId !== null || historyRule !== null))
            ? null
            : digest(plan.expected),
      afterDigest: after ? digest(after) : null,
      retryAllowed: false,
      creationProof: plan.created
        ? {
            unchangedDigest: digest({ paper: plan.expected.paper, annotations: plan.before.annotations }),
            note: plan.created,
          }
        : null,
      annotationProof: annotationId
        ? {
            unchangedDigest: digest(
              plan.created ? { paper: plan.expected.paper, annotations: plan.before.annotations } : plan.expected,
            ),
            originalLastAnnotated: originalLastAnnotated!,
          }
        : null,
      lastAnnotated: annotationId ? { before: originalLastAnnotated!, after: lastAnnotatedAfter } : null,
      readHistory: historyRule ? { before: readHistory(plan.before), after: historyAfter, rule: historyRule } : null,
      readingProof: historyRule ? { expectedBaselineDigest: digest(plan.expected), rule: historyRule } : null,
      revision: {
        before: typeof plan.before.paper.seq === "number" ? plan.before.paper.seq : null,
        after: typeof after?.paper.seq === "number" ? after.paper.seq : null,
      },
      preservation:
        "All returned content fields; modified/monotonic seq, selected annotation timestamp and supported read-history effects reported separately",
    };
    this.#receipts.set(planToken, { generation: plan.generation, receipt: structuredClone(receipt) });
    if (verified) this.#uncertain.delete(target);
    return receipt;
  }
  async reconcile(input: ReadingReceipt) {
    // Reconciliation never dispatches. An ambiguous create without an exact
    // verified digest requires investigation, not a guessed new expectation.
    const parsed = readingReceiptSchema.safeParse(input);
    if (!parsed.success) fail("invalid_reading_receipt");
    input = parsed.data;
    const isAnnotation = input.action.kind === "create-note" || input.action.kind === "edit-annotation-note";
    if (
      (input.creationProof !== null) !== (input.action.kind === "create-note") ||
      (input.annotationProof !== null) !== isAnnotation ||
      (input.lastAnnotated !== null) !== isAnnotation ||
      (input.readingProof !== null && input.action.kind !== "set-read-state") ||
      (input.readingProof !== null) !== (input.readHistory !== null)
    )
      fail("invalid_reading_receipt");
    if (input.action.kind === "create-note" && input.creationProof) {
      const action = input.action,
        note = input.creationProof.note;
      if (
        note.sha256 !== action.fileSha256.toLowerCase() ||
        note.page_start !== action.pageIndex ||
        note.note !== action.note ||
        note.color_id !== action.colorId ||
        !isDeepStrictEqual(note.position, action.position) ||
        input.annotationProof!.unchangedDigest !== input.creationProof.unchangedDigest
      )
        fail("invalid_reading_receipt");
    }
    if (input.action.kind === "edit-annotation-note" && input.annotationId !== input.action.annotationId)
      fail("invalid_reading_receipt");
    const generation = this.source.sessionGeneration;
    const current = await this.#read(input.libraryId, input.action.paperId);
    if (generation !== this.source.sessionGeneration) fail("reading_session_changed");
    const currentDigest = digest(current);
    const knownExpectedMatches = input.expectedDigest === null || currentDigest === input.expectedDigest;
    let verified = input.expectedDigest !== null && knownExpectedMatches;
    if (input.creationProof) {
      const proof = input.creationProof;
      if (
        input.action.kind !== "create-note" ||
        !hash.safeParse(proof.unchangedDigest).success ||
        !id.safeParse(proof.note.id).success ||
        proof.note.id !== input.annotationId
      )
        fail("invalid_reading_receipt");
      const row = current.annotations.find((row) => row.id === proof.note.id);
      const unchanged = structuredClone(current);
      unchanged.annotations = unchanged.annotations.filter((row) => row.id !== proof.note.id);
      if (input.annotationProof) restoreTimestamp(unchanged, input.annotationProof.originalLastAnnotated);
      verified =
        !!row &&
        row.deleted !== true &&
        row.item_id === `${input.libraryId}:${input.action.paperId}` &&
        Object.entries(proof.note).every(([field, value]) => isDeepStrictEqual(row[field], value)) &&
        digest(unchanged) === proof.unchangedDigest;
    }
    if (input.annotationProof && !input.noOp) {
      const unchanged = structuredClone(current);
      if (input.creationProof)
        unchanged.annotations = unchanged.annotations.filter((row) => row.id !== input.creationProof!.note.id);
      restoreTimestamp(unchanged, input.annotationProof.originalLastAnnotated);
      verified = input.creationProof ? verified : digest(unchanged) === input.annotationProof.unchangedDigest;
      verified =
        verified &&
        input.annotationId !== null &&
        annotationTimestampValid(current, input.annotationId, input.annotationProof.originalLastAnnotated);
    }
    if (input.readingProof) {
      if (
        input.action.kind !== "set-read-state" ||
        input.action.unread !== (input.readingProof.rule === "undo-single-view")
      )
        fail("invalid_reading_receipt");
      const adjusted = structuredClone(current);
      if (input.readingProof.rule === "first-view") {
        verified = readTimestampValid(current);
        const user = adjusted.paper.user_data as Record<string, unknown>;
        user.last_read = null;
        user.last_read_total = null;
      } else verified = true;
      verified = verified && digest(adjusted) === input.readingProof.expectedBaselineDigest;
    }
    // Proofs support an initially unavailable exact digest; they must never
    // weaken a known verified ledger (including the new row's server fields).
    verified = verified && knownExpectedMatches && input.writeFailureReason !== "reading_response_identity_mismatch";
    const minimumSeq =
      input.revision.before === null
        ? null
        : input.revision.after === null
          ? input.revision.before
          : Math.max(input.revision.before, input.revision.after);
    verified =
      verified &&
      (minimumSeq === null
        ? input.revision.after === null && current.paper.seq === undefined
        : typeof current.paper.seq === "number" && current.paper.seq >= minimumSeq);
    if (verified) this.#uncertain.delete(key(input.libraryId, input.action.paperId));
    return {
      status: verified
        ? "verified"
        : currentDigest === input.beforeDigest
          ? "unchanged-do-not-retry"
          : "requires-investigation",
      libraryId: input.libraryId,
      paperId: input.action.paperId,
      currentDigest,
      original: input,
      retryAllowed: false,
      writes: 0,
    };
  }
}
