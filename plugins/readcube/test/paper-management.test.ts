import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, chmod, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PaperManagementPlans,
  identifyDuplicateCandidates,
  type PaperManagementSource,
  type PaperManagementContext,
} from "../src/paper-management.js";
import type { ReadingSnapshot } from "../src/reading-state.js";
import { ReadCubeError } from "../src/readcube.js";

const budget = { pageSize: 100, maxPages: 50 };
function record(id: string, doi: string | null, title: string) {
  return {
    id,
    collection_id: "library",
    deleted: false,
    article: { title, authors: ["A. Author"], year: "2026", untouched: "raw" },
    ext_ids: doi === null ? {} : { doi },
    user_data: { tags: ["Unrelated"], notes: "Keep", star: false, color: null, modified: "before", extra: "keep" },
    files: [{ sha256: "a".repeat(64), size: 10, extra: "keep" }],
    list_ids: ["other"],
    custom_metadata: { existing: "keep", label: "old" },
    seq: 1,
    unknown: "keep",
  };
}
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "paper-management-"));
  await chmod(directory, 0o700);
  const state = {
    data: {
      paper: record("paper", "10.1234/old", "Title"),
      annotations: [{ id: "note", item_id: "library:paper", note: "Keep", owner: "private" }],
    } as ReadingSnapshot,
    context: {
      accountId: "account",
      libraryId: "library",
      status: "active",
      permissions: { can_create_item: true, can_copy_item: false },
      customFields: [
        { field: "label", type: "text" },
        { field: "bool", type: "bool" },
      ],
    } as PaperManagementContext,
    other: [] as Record<string, unknown>[],
    complete: true,
    scans: 0,
    writes: 0,
    mode: "normal",
    scanMutate: false,
    contextReads: 0,
  };
  const source: PaperManagementSource = {
    sessionGeneration: 1,
    getPaperManagementContext: async () => {
      state.contextReads++;
      return structuredClone(state.context);
    },
    getReadingSnapshot: async (_lib, id) => {
      if (id !== "paper") throw new ReadCubeError("not_found");
      return structuredClone(state.data);
    },
    scanPaperManagementLibrary: async () => {
      state.scans++;
      const papers = structuredClone([state.data.paper, ...state.other]);
      if (state.scanMutate && state.scans % 2 === 0) papers[0]!.unknown = "changed";
      return { papers, complete: state.complete };
    },
    patchPaperManagement: async (_lib, _id, patch) => {
      state.writes++;
      if (state.mode === "permission") throw new ReadCubeError("permission_denied");
      for (const [field, value] of Object.entries(patch)) Object.assign(state.data.paper[field] as object, value);
      (state.data.paper.user_data as Record<string, unknown>).modified = "after";
      state.data.paper.seq = 2;
      if (state.mode === "metadata-loss") state.data.paper.unknown = "lost";
      if (state.mode === "annotation-loss") state.data.annotations = [];
      if (state.mode === "identity") state.data.paper.collection_id = "wrong";
      if (state.mode === "regressing-seq") state.data.paper.seq = 0;
      if (state.mode === "doi-race") state.other.push(record("racing", "10.1234/new", "Other"));
      if (state.mode === "lost") throw new ReadCubeError("transport_error");
      return { status: "ok" };
    },
  };
  return {
    state,
    source,
    plans: new PaperManagementPlans(source),
    directory,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}
async function using(fn: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture();
  try {
    await fn(f);
  } finally {
    await f.cleanup();
  }
}

test("exact DOI and DOIless title candidates never imply merge; versions remain related", () => {
  const a = record("a", "10.1234/X", "Title"),
    b = record("b", "https://doi.org/10.1234/x", "Other"),
    c = record("c", null, "Same title"),
    d = record("d", null, " same   TITLE "),
    pre = record("pre", "10.1101/12345", "Version title"),
    pub = record("pub", "10.5678/final", "Version title");
  const result = identifyDuplicateCandidates("library", [a, b, c, d, pre, pub]);
  assert.equal(result.length, 3);
  assert.equal(result[0]!.reason, "same-doi");
  assert.equal(result.find((row) => row.paperIds.includes("pre"))!.classification, "possible-version-relationship");
  assert(result.every((row) => row.autoMergeAllowed === false));
  assert.throws(() => identifyDuplicateCandidates("library", [a, a]), /duplicate_record_id/);
  assert.throws(() => identifyDuplicateCandidates("wrong", [a]), /identity_mismatch/);
});
test("duplicate inventory requires complete stable scans and correct account context", () =>
  using(async (f) => {
    f.state.other.push(record("other", "10.1234/old", "Other"));
    const result = await f.plans.duplicates("library", budget);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.recordsScanned, 2);
    f.state.complete = false;
    await assert.rejects(f.plans.duplicates("library", budget), /incomplete_scan/);
    f.state.complete = true;
    f.state.scanMutate = true;
    await assert.rejects(f.plans.duplicates("library", budget), /scan_changed/);
    assert.equal(f.state.writes, 0);
  }));
test("flags, colors and declared text fields preserve raw unknown content and annotations", () =>
  using(async (f) => {
    for (const action of [
      { kind: "set-flag", paperId: "paper", flagged: true } as const,
      { kind: "set-color", paperId: "paper", color: "#1ea4fc" } as const,
      { kind: "set-color", paperId: "paper", color: null } as const,
      { kind: "set-custom-field", paperId: "paper", field: "label", value: "New" } as const,
    ]) {
      const preview = await f.plans.preview("library", action, budget),
        receipt = await f.plans.confirm(preview.planToken, "apply", f.directory);
      assert.equal(receipt.status, "verified");
      assert.deepEqual(await f.plans.confirm(preview.planToken, "apply", f.directory), receipt);
      const saved = await readFile(receipt.journalPath, "utf8");
      assert(saved.includes("snapshot-proof"));
      assert(!saved.includes('\\"unknown\\":'));
    }
    assert.equal(f.state.writes, 4);
    assert.equal(f.state.data.annotations[0]!.owner, "private");
    assert.deepEqual((f.state.data.paper.user_data as Record<string, unknown>).tags, ["Unrelated"]);
    assert.equal((f.state.data.paper.custom_metadata as Record<string, unknown>).existing, "keep");
  }));
test("journals retain digest proofs rather than raw source secrets or signed URLs", () =>
  using(async (f) => {
    f.state.data.paper.provider_secret = "DO_NOT_RETAIN_PROVIDER_SECRET";
    (f.state.data.paper.files as Record<string, unknown>[])[0]!.download_url =
      "https://example.invalid/file?token=DO_NOT_RETAIN_FILE_URL";
    f.state.data.annotations[0]!.download_url = "https://example.invalid/file?signature=DO_NOT_RETAIN_SIGNED_URL";
    const preview = await f.plans.preview("library", { kind: "set-flag", paperId: "paper", flagged: true }, budget);
    const receipt = await f.plans.confirm(preview.planToken, "apply", f.directory),
      saved = await readFile(receipt.journalPath, "utf8");
    assert(!saved.includes("DO_NOT_RETAIN"));
    assert.equal(
      (await new PaperManagementPlans(f.source).reconcile(receipt.journalPath)).outcomes[0]!.state,
      "matches-expected",
    );
  }));
test("DOI correction has exact old-value precondition and never resolver-merges", () =>
  using(async (f) => {
    const action = {
      kind: "correct-doi",
      paperId: "paper",
      expectedDoi: "10.1234/old",
      doi: "https://doi.org/10.1234/NEW",
      evidence: "Verified paper title and authors against publication",
      confirmedSameWork: true,
    } as const;
    const preview = await f.plans.preview("library", action, budget);
    assert.deepEqual(preview.patch, { ext_ids: { doi: "10.1234/new" } });
    const receipt = await f.plans.confirm(preview.planToken, "apply", f.directory);
    assert.equal(receipt.status, "verified");
    await assert.rejects(f.plans.preview("library", action, budget), /original_doi_changed/);
  }));
test("a DOI collision arriving during dispatch stays uncertain despite exact target readback", () =>
  using(async (f) => {
    const preview = await f.plans.preview(
      "library",
      {
        kind: "correct-doi",
        paperId: "paper",
        expectedDoi: "10.1234/old",
        doi: "10.1234/new",
        evidence: "Verified",
        confirmedSameWork: true,
      },
      budget,
    );
    f.state.mode = "doi-race";
    const receipt = await f.plans.confirm(preview.planToken, "apply", f.directory);
    assert.equal(receipt.status, "outcome-unknown");
    assert.equal(receipt.verificationFailureReason, "paper_management_doi_collision");
    assert.equal(f.state.writes, 1);
  }));
test("DOI collisions, incomplete scans and concurrent duplicate arrival block dispatch", () =>
  using(async (f) => {
    const action = {
      kind: "correct-doi",
      paperId: "paper",
      expectedDoi: "10.1234/old",
      doi: "10.1234/new",
      evidence: "Verified",
      confirmedSameWork: true,
    } as const;
    f.state.complete = false;
    await assert.rejects(f.plans.preview("library", action, budget), /incomplete_scan/);
    f.state.complete = true;
    const preview = await f.plans.preview("library", action, budget);
    f.state.other.push(record("other", "10.1234/new", "Other"));
    await assert.rejects(f.plans.confirm(preview.planToken, "apply", f.directory), /doi_collision/);
    await assert.rejects(f.plans.preview("library", action, budget), /doi_collision/);
    assert.equal(f.state.writes, 0);
  }));
test("missing and revoked permissions, wrong scope, custom schema changes and unsupported types fail closed", () =>
  using(async (f) => {
    const action = { kind: "set-flag", paperId: "paper", flagged: true } as const;
    delete f.state.context.permissions.can_create_item;
    await assert.rejects(f.plans.preview("library", action, budget), /permission_unverified/);
    f.state.context.permissions.can_create_item = true;
    await assert.rejects(f.plans.preview("wrong", action, budget), /context_invalid/);
    await assert.rejects(
      f.plans.preview("library", { kind: "set-custom-field", paperId: "paper", field: "bool", value: "true" }, budget),
      /custom_field_unsupported/,
    );
    const preview = await f.plans.preview("library", action, budget);
    f.state.context.permissions.can_create_item = false;
    await assert.rejects(f.plans.confirm(preview.planToken, "apply", f.directory), /context_changed/);
    assert.equal(f.state.writes, 0);
  }));
test("before state, account and session changes block confirmation and preview objects cannot mutate stored plans", () =>
  using(async (f) => {
    const preview = await f.plans.preview("library", { kind: "set-flag", paperId: "paper", flagged: true }, budget);
    preview.patch.user_data!.star = false;
    const before = structuredClone(f.state.data);
    f.state.data.paper.unknown = "concurrent";
    await assert.rejects(f.plans.confirm(preview.planToken, "apply", f.directory), /precondition_changed/);
    f.state.data = before;
    f.state.context.accountId = "other";
    await assert.rejects(f.plans.confirm(preview.planToken, "apply", f.directory), /context_changed/);
    f.state.context.accountId = "account";
    assert.equal((await f.plans.confirm(preview.planToken, "apply", f.directory)).status, "verified");
    assert.equal((f.state.data.paper.user_data as Record<string, unknown>).star, true);
  }));
test("lost acknowledgments and preservation/identity damage remain uncertain, never blindly retried", async () => {
  for (const mode of ["lost", "metadata-loss", "annotation-loss", "identity", "regressing-seq", "permission"])
    await using(async (f) => {
      const action = { kind: "set-flag", paperId: "paper", flagged: true } as const;
      const preview = await f.plans.preview("library", action, budget);
      f.state.mode = mode;
      const receipt = await f.plans.confirm(preview.planToken, "apply", f.directory);
      assert.equal(receipt.status, "outcome-unknown", mode);
      await f.plans.confirm(preview.planToken, "apply", f.directory);
      assert.equal(f.state.writes, 1);
      await assert.rejects(f.plans.preview("library", action, budget), /requires_reconciliation/);
      if (mode === "lost") {
        const restarted = new PaperManagementPlans(f.source),
          reconciled = await restarted.reconcile(receipt.journalPath);
        assert.equal(reconciled.outcomes[0]!.state, "matches-expected");
        assert.equal(reconciled.retryAllowed, false);
        assert.equal(f.state.writes, 1);
        const newPreview = await restarted.preview(
          "library",
          { kind: "set-flag", paperId: "paper", flagged: false },
          budget,
        );
        await assert.rejects(restarted.confirm(newPreview.planToken, "apply", f.directory));
        assert.equal(f.state.writes, 1);
      }
    });
});
test("no-op has durable verified receipt and no dispatch; simultaneous confirm dispatches once", () =>
  using(async (f) => {
    const noOp = await f.plans.preview("library", { kind: "set-flag", paperId: "paper", flagged: false }, budget);
    assert.equal(noOp.noOp, true);
    assert.equal((await f.plans.confirm(noOp.planToken, "apply", f.directory)).attempted, false);
    assert.equal(f.state.writes, 0);
    const preview = await f.plans.preview("library", { kind: "set-flag", paperId: "paper", flagged: true }, budget);
    const results = await Promise.allSettled([
      f.plans.confirm(preview.planToken, "apply", f.directory),
      f.plans.confirm(preview.planToken, "apply", f.directory),
    ]);
    assert.equal(results.filter((row) => row.status === "fulfilled").length, 1);
    assert.equal(f.state.writes, 1);
  }));
test("session generation change invalidates the preview and cannot cross account sessions", () =>
  using(async (f) => {
    const preview = await f.plans.preview("library", { kind: "set-flag", paperId: "paper", flagged: true }, budget);
    Object.defineProperty(f.source, "sessionGeneration", { value: 2 });
    await assert.rejects(f.plans.confirm(preview.planToken, "apply", f.directory), /session_changed/);
    assert.equal(f.state.writes, 0);
  }));
test("readiness refuses delete, merge, copy, move and invented paper restore", () =>
  using(async (f) => {
    for (const op of ["delete", "merge", "copy", "move", "restore"] as const) {
      const result = await f.plans.readiness("library", ["paper"], op);
      assert.equal(result.ready, false);
      assert.equal(result.dispatchAllowed, false);
      assert(result.gaps.length > 0);
    }
    const inspection = await f.plans.inspect("library");
    assert.equal(inspection.customFieldSupport.find((row) => row.field === "bool")!.writable, false);
    assert.equal(inspection.libraryAdministration.mutationsImplemented, false);
    assert.equal(f.state.writes, 0);
  }));
