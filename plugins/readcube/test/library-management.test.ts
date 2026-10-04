import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LibraryManagementPlans, type LibraryManagementSnapshot, type LibraryManagementSource } from "../src/library-management.js";
import { ReadCubeError } from "../src/readcube.js";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "library-management-")); await chmod(directory, 0o700);
  const state = {
    snapshot: { accountId: "account", collection: { id: "library", name: "Shared", description: "Before", status: "active", shared: true,
      user: { role: "owner", can_manage_collection: true, can_copy_item: false }, public_id: null, discoverable: false, unknown: "preserve", updated_at: "before" },
    editable: { id: "library", name: "Shared", description: "Before", status: "active", shared: true, role_settings: { member_copy_item: false, viewer_copy_item: false },
      members: [{ id: "member", type: "user", role: "viewer", name: "Example", email: "example@example.invalid", unknown: "preserve" }], unknown: "preserve", updated_at: "before" } } as LibraryManagementSnapshot,
    inventory: [{ id: "library", name: "Shared", status: "active" }, { id: "other", name: "Other", status: "active" }],
    complete: true, writes: 0, scans: 0, mode: "normal", mutateScan: false,
  };
  const source: LibraryManagementSource = { sessionGeneration: 1,
    getLibraryManagementSnapshot: async () => structuredClone(state.snapshot),
    listLibraryManagementLibraries: async () => { state.scans++; const libraries = structuredClone(state.inventory); if (state.mutateScan && state.scans % 2 === 0) libraries[1]!.name = "Concurrent";
      return { accountId: state.snapshot.accountId, libraries, complete: state.complete }; },
    patchLibraryManagement: async (_id, patch) => { state.writes++;
      if (state.mode === "permission") throw new ReadCubeError("permission_denied");
      Object.assign(state.snapshot.collection, patch, { updated_at: "after" }); Object.assign(state.snapshot.editable, patch, { updated_at: "after" });
      state.inventory[0]!.name = patch.name;
      if (state.mode === "member-loss") state.snapshot.editable.members = [];
      if (state.mode === "role-loss") state.snapshot.editable.role_settings = {};
      if (state.mode === "sharing-change") state.snapshot.collection.discoverable = true;
      if (state.mode === "name-race") state.inventory[1]!.name = patch.name;
      if (state.mode === "unknown-loss") delete state.snapshot.collection.unknown;
      if (state.mode === "identity") state.snapshot.collection.id = "wrong";
      if (state.mode === "lost") throw new ReadCubeError("transport_error");
      return { status: "ok" };
    },
  };
  return { state, source, plans: new LibraryManagementPlans(source), directory, cleanup: () => rm(directory, { recursive: true, force: true }) };
}
async function using(fn: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) { const f = await fixture(); try { await fn(f); } finally { await f.cleanup(); } }
const rename = { kind: "edit-library-settings", name: "Renamed", description: null } as const;

test("library inspection reports explicit capabilities and members without raw provider fields", () => using(async f => {
  f.state.snapshot.collection.signed_url = "SECRET_PROVIDER_URL";
  const result = await f.plans.inspect("library"); assert.equal(result.capabilities.can_manage_collection, true); assert.equal(result.capabilities.can_copy_item, false);
  assert.equal(result.members[0]!.role, "viewer"); assert.equal(result.members[0]!.email, "example@example.invalid"); assert.equal(result.settingsSupported, true);
  assert(!JSON.stringify(result).includes("SECRET_PROVIDER_URL")); assert(!JSON.stringify(result).includes('"unknown"'));
  assert.equal(f.state.writes, 0);
}));
test("safe name and description changes preserve members, role permissions and sharing without notifications", () => using(async f => {
  const originalMembers = structuredClone(f.state.snapshot.editable.members);
  const preview = await f.plans.preview("library", rename); assert.deepEqual(preview.patch, { name: "Renamed", description: "Before" });
  const receipt = await f.plans.confirm(preview.planToken, "apply", f.directory); assert.equal(receipt.status, "verified"); assert.equal(receipt.notificationsRequested, false);
  assert.deepEqual(await f.plans.confirm(preview.planToken, "apply", f.directory), receipt); assert.equal(f.state.writes, 1);
  const description = await f.plans.preview("library", { kind: "edit-library-settings", name: null, description: "" });
  assert.equal((await f.plans.confirm(description.planToken, "apply", f.directory)).status, "verified");
  assert.equal(f.state.snapshot.collection.description, ""); assert.deepEqual(f.state.snapshot.editable.members, originalMembers);
  assert.equal(f.state.snapshot.collection.discoverable, false); assert.equal(f.state.snapshot.collection.unknown, "preserve");
}));
test("name collisions and incomplete or changing inventories block changes", () => using(async f => {
  await assert.rejects(f.plans.preview("library", { ...rename, name: " other " }), /name_collision/);
  f.state.complete = false; await assert.rejects(f.plans.preview("library", rename), /inventory_incomplete/);
  f.state.complete = true; f.state.mutateScan = true; await assert.rejects(f.plans.preview("library", rename), /inventory_changed/);
  f.state.mutateScan = false;
  const preview = await f.plans.preview("library", rename); f.state.inventory[1]!.name = "Renamed";
  await assert.rejects(f.plans.confirm(preview.planToken, "apply", f.directory), /name_collision/); assert.equal(f.state.writes, 0);
}));
test("visibility and owner role without a verified capability never authorize settings", () => using(async f => {
  const user = f.state.snapshot.collection.user as Record<string,unknown>;
  delete user.can_manage_collection; await assert.rejects(f.plans.preview("library", rename), /permission_unverified/);
  user.can_manage_collection = true; user.role = "member"; await assert.rejects(f.plans.preview("library", rename), /permission_unverified/);
  user.role = "owner"; const preview = await f.plans.preview("library", rename); user.can_manage_collection = false;
  await assert.rejects(f.plans.confirm(preview.planToken, "apply", f.directory), /permission_unverified/);
  assert.equal(f.state.writes, 0);
}));
test("exact library/account scope and full preconditions block stale settings", () => using(async f => {
  await assert.rejects(f.plans.preview("wrong", rename), /identity_mismatch/);
  const preview = await f.plans.preview("library", rename), original = structuredClone(f.state.snapshot);
  f.state.snapshot.accountId = "other"; await assert.rejects(f.plans.confirm(preview.planToken, "apply", f.directory), /precondition_changed/);
  f.state.snapshot = structuredClone(original); (f.state.snapshot.editable.members as Record<string,unknown>[])[0]!.role = "admin";
  await assert.rejects(f.plans.confirm(preview.planToken, "apply", f.directory), /precondition_changed/); assert.equal(f.state.writes, 0);
}));
test("unverified null/missing setting projection and nonshared library fail closed", () => using(async f => {
  f.state.snapshot.collection.description = null; await assert.rejects(f.plans.preview("library", rename), /projection_unsupported/);
  f.state.snapshot.collection.description = "Before"; f.state.snapshot.collection.shared = false;
  await assert.rejects(f.plans.preview("library", rename), /active_shared_library_required/); assert.equal(f.state.writes, 0);
}));
test("lost acknowledgment or unrelated preservation failures remain uncertain and block retry after restart", async () => {
  for (const mode of ["lost", "member-loss", "role-loss", "sharing-change", "unknown-loss", "identity", "permission", "name-race"]) await using(async f => {
    const preview = await f.plans.preview("library", rename); f.state.mode = mode;
    const receipt = await f.plans.confirm(preview.planToken, "apply", f.directory); assert.equal(receipt.status, "outcome-unknown", mode);
    await f.plans.confirm(preview.planToken, "apply", f.directory); assert.equal(f.state.writes, 1);
    if (mode === "lost") {
      const restarted = new LibraryManagementPlans(f.source), reconciled = await restarted.reconcile(receipt.journalPath);
      assert.equal(reconciled.outcomes[0]!.state, "matches-expected"); assert.equal(reconciled.retryAllowed, false);
      const again = await restarted.preview("library", { ...rename, name: "Again" });
      await assert.rejects(restarted.confirm(again.planToken, "apply", f.directory)); assert.equal(f.state.writes, 1);
    }
  });
});
test("private journals contain only digest proofs, no raw member/provider data", () => using(async f => {
  f.state.snapshot.collection.signed_url = "DO_NOT_RETAIN_SECRET";
  (f.state.snapshot.editable.members as Record<string,unknown>[])[0]!.token = "DO_NOT_RETAIN_MEMBER_TOKEN";
  const preview = await f.plans.preview("library", rename), receipt = await f.plans.confirm(preview.planToken, "apply", f.directory);
  const text = await readFile(receipt.journalPath, "utf8"); assert(text.includes("snapshot-proof")); assert(!text.includes("DO_NOT_RETAIN")); assert(!text.includes("example@example.invalid"));
  const restarted = new LibraryManagementPlans(f.source); assert.equal((await restarted.reconcile(receipt.journalPath)).outcomes[0]!.state, "matches-expected");
}));
test("no-op and concurrent token confirms never duplicate writes", () => using(async f => {
  const noop = await f.plans.preview("library", { ...rename, name: "Shared" }); assert.equal(noop.noOp, true);
  const receipt = await f.plans.confirm(noop.planToken, "apply", f.directory); assert.equal(receipt.attempted, false); assert.equal(receipt.status, "verified");
  const preview = await f.plans.preview("library", rename);
  const results = await Promise.allSettled([f.plans.confirm(preview.planToken, "apply", f.directory), f.plans.confirm(preview.planToken, "apply", f.directory)]);
  assert.equal(results.filter(row => row.status === "fulfilled").length, 1); assert.equal(f.state.writes, 1);
}));
test("session generation change prevents library settings writes under another login", () => using(async f => {
  const preview = await f.plans.preview("library", rename); Object.defineProperty(f.source, "sessionGeneration", { value: 2 });
  await assert.rejects(f.plans.confirm(preview.planToken, "apply", f.directory), /session_changed/); assert.equal(f.state.writes, 0);
}));
test("member invitations, role/public controls, lifecycle and create are explicit non-dispatch readiness gaps", () => using(async f => {
  for (const operation of ["invite-member", "change-member-role", "remove-member", "change-role-permissions", "public-sharing", "create-library", "delete-library", "archive-library", "restore-library"] as const) {
    const result = await f.plans.readiness("library", operation); assert.equal(result.ready, false); assert.equal(result.dispatchAllowed, false); assert.equal(result.notificationsRequested, false);
  }
  assert.equal(f.state.writes, 0);
}));
