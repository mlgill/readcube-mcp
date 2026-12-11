import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import {
  AttachmentPlans,
  type AttachmentInput,
  type AttachmentPaper,
  type AttachmentSource,
} from "../src/attachment.js";
import { PaperSavePlans, saveInputSchema } from "../src/save.js";
import { OrganizationPlans, type OrganizationSource } from "../src/organization.js";
import type { DoiImporter } from "../src/import.js";
import { ReadCubeError } from "../src/readcube.js";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "readcube-synthetic-save-"));
  const files: Omit<AttachmentInput, "libraryId" | "paperId">[] = [];
  const bytes = new Map<string, { bytes: number; sha256: string }>();
  for (let i = 0; i < 2; i++) {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    pdf.setTitle(`Synthetic ${i}`);
    const data = await pdf.save();
    const path = join(dir, `file-${i}.pdf`);
    await writeFile(path, data);
    const file = {
      path,
      fileName: `file-${i}.pdf`,
      maxBytes: 1000000,
      role: "supplement" as const,
      primaryPolicy: "require-missing" as const,
      mediaType: "pdf" as const,
      version: "supplement" as const,
      sourceUrl: "https://publisher.example/paper?token=SECRET",
      identity: { doi: "10.1000/test", evidence: "Synthetic inspected evidence", confirmed: true as const },
    };
    files.push(file);
    bytes.set(file.fileName, { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  }
  const paper: AttachmentPaper = {
    id: "paper",
    collection_id: "library",
    deleted: false,
    ext_ids: { doi: "10.1000/test" },
    article: { title: "Unchanged" },
    user_data: {},
    list_ids: [],
    files: [{ name: "primary.pdf", size: 100, sha256: "1".repeat(64), file_type: "pdf", type: "article" }],
    primary_file_hash: "1".repeat(64),
    primary_file_type: "pdf",
  };
  const list = {
    id: "list",
    collection_id: "library",
    deleted: false,
    name: "Approved destination",
    parent_id: null,
    item_ids: [],
  };
  const controls = {
    enabled: true,
    importUncertain: false,
    lostFirstReply: false,
    mutateDescriptorAfterFirst: false,
    mutateListAfterFirst: false,
    mutationReads: -1,
  };
  const calls = { attachment: 0, import: 0, organization: 0 };
  const source: AttachmentSource & Pick<OrganizationSource, "listLists"> = {
    sessionGeneration: 1,
    attachmentUploadCapability: () => ({
      enabled: controls.enabled,
      reason: controls.enabled ? null : "unverified_origin",
    }),
    getPaper: async () => {
      if (controls.mutationReads > 0 && --controls.mutationReads === 0) {
        if (controls.mutateDescriptorAfterFirst) paper.files[0]!.name = "Concurrent rename";
        if (controls.mutateListAfterFirst) list.name = "Concurrent rename";
      }
      return structuredClone(paper);
    },
    listLists: async () => [structuredClone(list)],
    requestFileAttachment: async (_lib, _id, request) => {
      calls.attachment++;
      paper.files.push({
        name: request.file_name,
        size: request.file_size,
        sha256: request.hash,
        file_type: "pdf",
        type: "supplement",
      });
      if (calls.attachment === 1 && controls.lostFirstReply) throw new ReadCubeError("network_error");
      return { kind: "attached" };
    },
    uploadAttachmentBytes: async () => {
      throw Error("not needed");
    },
    readPendingUpload: async () => null,
    promoteAttachment: async (_library, _paper, hash) => {
      paper.primary_file_hash = hash;
      paper.primary_file_type = "pdf";
      for (const file of paper.files) file.type = file.sha256 === hash ? "article" : "supplement";
    },
    download: async (_lib, _id, hash) => {
      const file = [...bytes.values()].find((file) => file.sha256 === hash)!;
      if (calls.attachment === 1 && (controls.mutateDescriptorAfterFirst || controls.mutateListAfterFirst))
        controls.mutationReads = 2;
      return { ...file, passedAvailableChecks: true };
    },
  };
  const importer: Pick<DoiImporter, "preview" | "confirm"> = {
    preview: async () => ({
      libraryId: "library",
      planToken: "00000000-0000-0000-0000-000000000001",
      candidates: [{ doi: "10.1000/test", existingPaperIds: [], uncertain: false }],
      inputs: [],
      complete: true,
      scope: "synthetic",
      metadataResolution: "synthetic",
      confirmation: "synthetic",
    }),
    confirm: async () => {
      calls.import++;
      return {
        libraryId: "library",
        outcomes: [
          {
            doi: "10.1000/test",
            status: controls.importUncertain ? "uncertain" : "imported",
            paperIds: ["paper"],
            reason: controls.importUncertain ? "unknown" : "verified",
            writeFailureReason: controls.importUncertain ? "network_error" : null,
          },
        ],
        retryPolicy: "never repeat",
      };
    },
  };
  const unsupported = async () => {
    throw Error("not in this save scope");
  };
  const organization = new OrganizationPlans({
    sessionGeneration: 1,
    listLists: source.listLists,
    getPaper: async () => structuredClone(paper) as never,
    createOrganizationList: unsupported,
    renameOrganizationList: unsupported,
    removeOrganizationListItems: unsupported,
    setOrganizationTags: unsupported,
    setOrganizationRating: unsupported,
    repairOrganizationMetadata: unsupported,
    addOrganizationListItems: async (_lib, listId) => {
      calls.organization++;
      paper.list_ids = [listId];
    },
    addOrganizationTags: async (_lib, _id, tags) => {
      calls.organization++;
      paper.user_data.tags = [
        ...new Set([...(Array.isArray(paper.user_data.tags) ? paper.user_data.tags : []), ...tags]),
      ];
    },
  });
  const attachments = new AttachmentPlans(source);
  const plans = new PaperSavePlans(source, importer, attachments, organization);
  const input = saveInputSchema.parse({
    libraryId: "library",
    record: { kind: "existing", paperId: "paper", doi: "10.1000/test" },
    files,
    primaryAvailability: { status: "not-requested", evidence: "Supplements only" },
    organization: { listId: "list", tags: [] },
    sourceCoverage: {
      checkedSources: [
        { url: "https://publisher.example?token=SECRET", status: "checked", evidence: "Scoped checked page" },
      ],
      supplements: "listed-sources-only",
    },
  });
  return { dir, input, plans, source, paper, controls, calls, organization, attachments };
}
async function using(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture();
  try {
    await run(f);
  } finally {
    await rm(f.dir, { recursive: true });
  }
}

test("primaryless combined saves reject supplement-only and supplement-before-primary without any mutations", async () => {
  for (const record of ["existing", "doi"] as const)
    for (const order of ["only-supplements", "primary-last"] as const)
      await using(async (f) => {
        f.paper.primary_file_hash = null;
        f.paper.primary_file_type = null;
        f.paper.files = [];
        if (record === "doi") f.input.record = { kind: "doi", doi: "10.1000/test", pageSize: 100, maxPages: 20 };
        if (order === "primary-last") {
          f.input.files[1]!.role = "primary";
          f.input.files[1]!.version = "version-of-record";
          f.input.primaryAvailability = { status: "selected", evidence: "Selected primary is last" };
        }
        await assert.rejects(f.plans.preview(f.input), /save_supplements_require_verified_primary_first/);
        assert.deepEqual(f.calls, { attachment: 0, import: 0, organization: 0 });
      });
});

test("existing and imported primaryless records establish explicitly first primary before supplements", async () => {
  for (const record of ["existing", "doi"] as const)
    await using(async (f) => {
      f.paper.primary_file_hash = null;
      f.paper.primary_file_type = null;
      f.paper.files = [];
      if (record === "doi") f.input.record = { kind: "doi", doi: "10.1000/test", pageSize: 100, maxPages: 20 };
      f.input.files[0]!.role = "primary";
      f.input.files[0]!.version = "version-of-record";
      f.input.primaryAvailability = { status: "selected", evidence: "Primary is explicitly first" };
      const attach = f.source.requestFileAttachment;
      f.source.requestFileAttachment = async (...args) => {
        if (f.calls.attachment === 1)
          assert.ok(f.paper.primary_file_hash, "supplement dispatch needs verified earlier primary");
        return attach(...args);
      };
      const preview = await f.plans.preview(f.input);
      assert.equal(preview.attachmentPreviews.length, record === "existing" ? 1 : 0);
      assert.deepEqual(f.calls, { attachment: 0, import: 0, organization: 0 });
      const receipt = await f.plans.confirm(preview.planToken, "save");
      assert.equal(receipt.status, "verified", receipt.reason!);
      assert.deepEqual(
        receipt.files.map((file) => [file.role, file.status]),
        [
          ["primary", "verified"],
          ["supplement", "verified"],
        ],
      );
      assert.equal(f.calls.import, record === "doi" ? 1 : 0);
      assert.equal(f.calls.attachment, 2);
    });
});

test("later attachment identity and role errors are rejected before primary or import mutations", async () => {
  for (const record of ["existing", "doi"] as const)
    for (const fault of ["identity", "role"] as const)
      await using(async (f) => {
        f.paper.primary_file_hash = null;
        f.paper.files = [];
        if (record === "doi") f.input.record = { kind: "doi", doi: "10.1000/test", pageSize: 100, maxPages: 20 };
        f.input.files[0]!.role = "primary";
        f.input.files[0]!.version = "version-of-record";
        f.input.primaryAvailability = { status: "selected", evidence: "Primary first" };
        if (fault === "identity") f.input.files[1]!.identity.doi = "10.1000/other";
        else f.input.files[1]!.version = "version-of-record";
        await assert.rejects(
          f.plans.preview(f.input),
          fault === "identity" ? /save_file_record_doi_mismatch/ : /invalid_attachment_identity_or_role/,
        );
        assert.deepEqual(f.calls, { attachment: 0, import: 0, organization: 0 });
      });
});

test("save verifies multiple local files and preserves nested organization receipt; duplicate confirm cannot replay", () =>
  using(async (f) => {
    const preview = await f.plans.preview(f.input);
    assert.doesNotMatch(JSON.stringify(preview), /SECRET/);
    const receipt = await f.plans.confirm(preview.planToken, "save");
    assert.equal(receipt.status, "verified", receipt.reason!);
    assert.equal(receipt.files.length, 2);
    assert.equal(receipt.requestedFiles.length, 2);
    assert.equal(receipt.organization[0]?.action.kind, "add-list-items");
    assert.ok(receipt.organization[0]?.after);
    assert.doesNotMatch(JSON.stringify(receipt), /SECRET/);
    assert.deepEqual(await f.plans.confirm(preview.planToken, "save"), receipt);
    assert.equal(f.calls.attachment, 2);
    assert.equal(f.calls.organization, 1);
  }));

test("original record and primary preconditions are retained through combined approval", () =>
  using(async (f) => {
    const preview = await f.plans.preview(f.input);
    f.paper.primary_file_hash = null;
    const receipt = await f.plans.confirm(preview.planToken, "save");
    assert.equal(receipt.status, "outcome-unknown");
    assert.equal(f.calls.attachment, 0);
  }));

test("unverified upload origin blocks a file-bearing new-record save before any writes", () =>
  using(async (f) => {
    f.input.record = { kind: "doi", doi: "10.1000/test", pageSize: 100, maxPages: 20 };
    f.input.files[0]!.role = "primary";
    f.input.files[0]!.version = "version-of-record";
    f.input.primaryAvailability = { status: "selected", evidence: "Explicit first primary" };
    f.controls.enabled = false;
    const preview = await f.plans.preview(f.input);
    assert.equal(preview.blockedReason, "unverified_origin");
    const receipt = await f.plans.confirm(preview.planToken, "save");
    assert.equal(receipt.status, "blocked");
    assert.deepEqual(f.calls, { import: 0, attachment: 0, organization: 0 });
  }));

test("existing DOI-less record saves files by exact identity without invoking DOI import", () =>
  using(async (f) => {
    f.paper.ext_ids = {};
    f.input.record = { kind: "existing", paperId: "paper", doi: null, title: "Unchanged" };
    for (const file of f.input.files)
      file.identity = { doi: null, title: "Unchanged", evidence: "Inspected supplied document", confirmed: true };
    const preview = await f.plans.preview(f.input);
    const receipt = await f.plans.confirm(preview.planToken, "save");
    assert.equal(receipt.status, "verified", receipt.reason!);
    assert.equal(receipt.doi, null);
    assert.equal(f.calls.import, 0);
    assert.equal(receipt.files.length, 2);
    f.input.files[0]!.identity = { doi: null, title: "Wrong paper", evidence: "Mismatch", confirmed: true };
    await assert.rejects(f.plans.preview(f.input), /save_file_record_doi_mismatch/);
  }));

test("concurrent same-hash descriptor drift and destination rename cannot be adopted into refreshed approval", async () => {
  for (const mode of ["mutateDescriptorAfterFirst", "mutateListAfterFirst"] as const)
    await using(async (f) => {
      f.controls[mode] = true;
      const preview = await f.plans.preview(f.input);
      const receipt = await f.plans.confirm(preview.planToken, "save");
      assert.equal(receipt.status, "outcome-unknown", mode);
      assert.equal(f.calls.organization, 0);
      if (mode === "mutateDescriptorAfterFirst") assert.equal(f.calls.attachment, 1);
    });
});

test("lost attachment response recovered by exact bytes stops remaining steps until explicit resume", () =>
  using(async (f) => {
    f.controls.lostFirstReply = true;
    const preview = await f.plans.preview(f.input);
    let receipt = await f.plans.confirm(preview.planToken, "save");
    assert.equal(receipt.status, "pending");
    assert.equal(f.calls.attachment, 1);
    assert.equal(f.calls.organization, 0);
    receipt = await f.plans.resume(preview.planToken, "resume");
    assert.equal(receipt.status, "verified", receipt.reason!);
    assert.equal(f.calls.attachment, 2);
  }));

test("uncertain DOI create retains exact attempted record and nested import receipt and never retries", () =>
  using(async (f) => {
    f.input.record = { kind: "doi", doi: "10.1000/test", pageSize: 100, maxPages: 20 };
    f.controls.importUncertain = true;
    f.input.files[0]!.role = "primary";
    f.input.files[0]!.version = "version-of-record";
    f.input.primaryAvailability = { status: "selected", evidence: "Explicit first primary" };
    const preview = await f.plans.preview(f.input);
    const receipt = await f.plans.confirm(preview.planToken, "save");
    assert.equal(receipt.status, "outcome-unknown");
    assert.equal(receipt.paperId, "paper");
    assert.equal(receipt.importReceipt?.outcomes[0]?.writeFailureReason, "network_error");
    await f.plans.resume(preview.planToken, "resume");
    assert.equal(f.calls.import, 1);
    assert.equal(f.calls.attachment, 0);
  }));

test("explicit unavailable PDF can save record-only but must report partial, not complete file success", () =>
  using(async (f) => {
    f.input.record = { kind: "doi", doi: "10.1000/test", pageSize: 100, maxPages: 20 };
    f.input.files = [];
    f.input.primaryAvailability = {
      status: "unavailable",
      evidence: "Publisher full text inaccessible; no legitimate available source",
    };
    f.input.organization.listId = null;
    f.controls.enabled = false;
    const preview = await f.plans.preview(f.input);
    assert.equal(preview.blockedReason, null);
    const receipt = await f.plans.confirm(preview.planToken, "save");
    assert.equal(receipt.status, "partial", receipt.reason!);
    assert.equal(receipt.files.length, 0);
    assert.equal(receipt.paperId, "paper");
    assert.equal(f.calls.import, 1);
    assert.deepEqual(await f.plans.resume(preview.planToken, "resume"), receipt);
    assert.equal(f.calls.import, 1);
  }));

test("each organization token remains bound to the original save approval after an earlier verified action", () =>
  using(async (f) => {
    f.input.organization.tags = ["approved-tag"];
    const originalPreview = f.organization.preview.bind(f.organization);
    f.organization.preview = async (library, action) => {
      if (action.kind === "add-tags") f.paper.user_data.notes = "Concurrent unapproved note";
      return originalPreview(library, action);
    };
    const preview = await f.plans.preview(f.input);
    const receipt = await f.plans.confirm(preview.planToken, "save");
    assert.equal(receipt.status, "outcome-unknown");
    assert.equal(receipt.reason, "save_record_changed_at_organization_preview");
    assert.equal(f.calls.organization, 1);
    assert.equal(receipt.organization.length, 1);
    assert.equal(receipt.organization[0]?.status, "verified");
    assert.deepEqual(receipt.requestedOrganization.tags, ["approved-tag"]);
    assert.equal(f.paper.user_data.tags, undefined);
  }));

test("a second approved additive action uses only the exact verified membership delta", () =>
  using(async (f) => {
    f.input.organization.tags = ["approved-tag"];
    const preview = await f.plans.preview(f.input);
    const receipt = await f.plans.confirm(preview.planToken, "save");
    assert.equal(receipt.status, "verified", receipt.reason!);
    assert.equal(f.calls.organization, 2);
    assert.equal(receipt.organization.length, 2);
    assert.deepEqual(f.paper.list_ids, ["list"]);
    assert.deepEqual(f.paper.user_data.tags, ["approved-tag"]);
  }));
