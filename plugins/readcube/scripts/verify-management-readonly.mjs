import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

// Every identifier and output is explicit; this script contains no mutations.
const [entrypoint, itemId, vaultId, keychainServiceName, libraryId, sharedLibraryId, output] = process.argv.slice(2);
if (
  !entrypoint ||
  !itemId ||
  !vaultId ||
  !keychainServiceName ||
  !libraryId ||
  !sharedLibraryId ||
  !output ||
  !isAbsolute(entrypoint) ||
  !isAbsolute(output)
) {
  throw new Error(
    "Usage: verify-management-readonly.mjs ABS_ENTRYPOINT ITEM_REF VAULT_REF KEYCHAIN_SERVICE_NAME PERSONAL_LIBRARY SHARED_LIBRARY ABS_NEW_REPORT",
  );
}
const client = new Client({ name: "readcube-management-readonly-verifier", version: "1.0.0" });
const report = { readOnly: true, checks: [], libraryId, sharedLibraryId };
async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  const data = JSON.parse(result.content.find((x) => x.type === "text").text);
  if (result.isError) throw new Error(`${name}:${data.error}`);
  return data;
}
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entrypoint] }));
  const status = await call("get_status", {});
  report.version = status.version;
  await call("connect_readcube", { onePasswordItemId: itemId, onePasswordVaultId: vaultId, keychainServiceName });
  const access = await call("inspect_paper_management", { libraryId });
  report.checks.push({ name: "paper-capability-inspection", result: access });
  const inventory = await call("inventory_tags", { libraryId, pageSize: 100, maxPages: 50 });
  if (!inventory.scanComplete) throw new Error("tag_scan_incomplete");
  report.checks.push({
    name: "tag-inventory",
    records: inventory.paperCount,
    tags: inventory.tags.length,
    unknownTagRecords: inventory.unknownTagRecordIds.length,
  });
  const tag = inventory.tags.find((t) => t.count > 0);
  if (!tag) throw new Error("no_tagged_record_for_readonly_preview");
  const tags = await call("preview_tag_consolidation", {
    libraryId,
    pageSize: 100,
    maxPages: 50,
    mappings: [{ from: tag.name, to: "__readcube_readonly_preview__" }],
    selectedPaperIds: [tag.paperIds[0]],
  });
  report.checks.push({
    name: "tag-preview-only",
    changes: tags.changes.length,
    requiresConfirmation: tags.requiresConfirmation,
  });
  const lists = await call("list_lists", { libraryId });
  const list = lists.find((x) => Object.hasOwn(x, "parent_id"));
  if (!list) throw new Error("no_ordinary_list_for_readonly_preview");
  const lp = await call("preview_list_management", {
    libraryId,
    pageSize: 100,
    maxPages: 50,
    action: { kind: "reparent-lists", mappings: [{ listId: list.id, parentId: list.parent_id }] },
  });
  report.checks.push({
    name: "list-noop-preview",
    steps: lp.steps.length,
    requiresConfirmation: lp.requiresConfirmation,
  });
  const smartLists = await call("list_smart_lists", { libraryId });
  const smart = smartLists.find((x) => x.name === "ChemLLM");
  if (!smart) throw new Error("explicit_ChemLLM_test_list_missing");
  const sp = await call("preview_smart_list_management", {
    libraryId,
    pageSize: 100,
    maxPages: 50,
    fallbackSort: ["title,asc"],
    action: { kind: "edit-smart-list", smartListId: smart.id, patch: { name: smart.name } },
  });
  report.checks.push({ name: "smart-noop-preview", noop: sp.noop, members: sp.beforeMemberIds.length });
  const pp = await call("preview_paper_management", {
    libraryId,
    pageSize: 100,
    maxPages: 50,
    action: { kind: "set-flag", paperId: tag.paperIds[0], flagged: true },
  });
  report.checks.push({ name: "paper-flag-preview-only", noOp: pp.noOp });
  const duplicate = await call("find_duplicate_candidates", { libraryId, pageSize: 100, maxPages: 50 });
  report.checks.push({
    name: "duplicate-candidates",
    records: duplicate.recordsScanned,
    candidates: duplicate.candidates.length,
    autoMergeAllowed: duplicate.autoMergeAllowed,
  });
  const accessible = await call("list_libraries", {});
  const sharedState = accessible.find((l) => l.id === sharedLibraryId);
  if (!sharedState) throw new Error("explicit_shared_library_missing");
  if (sharedState.status !== "active") {
    report.checks.push({
      name: "shared-library-settings",
      status: "blocked",
      reason: "Selected shared library is inactive; no reactivation or settings preview attempted.",
    });
    report.status = "verified-readonly-with-blocked-shared-settings";
  } else {
    const shared = await call("inspect_shared_library", { libraryId: sharedLibraryId });
    report.checks.push({
      name: "shared-library-inventory",
      role: shared.role,
      members: shared.members.length,
      settingsSupported: shared.settingsSupported,
    });
    if (typeof shared.description !== "string") throw new Error("shared_description_missing");
    const settings = await call("preview_library_settings", {
      libraryId: sharedLibraryId,
      action: { kind: "edit-library-settings", name: null, description: shared.description },
    });
    report.checks.push({
      name: "shared-settings-noop-preview",
      noOp: settings.noOp,
      notificationsRequested: settings.notificationsRequested,
    });
    report.status = "verified-readonly";
  }
} catch (error) {
  report.status = "stopped";
  report.error = error.message;
  process.exitCode = 1;
} finally {
  await writeFile(output, JSON.stringify(report, null, 2), { flag: "wx", mode: 0o600 });
  await client.close();
  console.log(JSON.stringify(report));
}
