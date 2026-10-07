import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import { AttachmentPlans, attachmentIdentityMatches, inspectAttachmentFile, type AttachmentInput, type AttachmentPaper, type AttachmentSource, type PendingUpload } from "../src/attachment.js";
import { ReadCubeClient, ReadCubeError, parseFileAttachmentReply } from "../src/readcube.js";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "readcube-synthetic-attachment-"));
  const pdf = await PDFDocument.create(); pdf.addPage();
  const bytes = await pdf.save(); const path = join(dir, "source.pdf"); await writeFile(path, bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const input: AttachmentInput = { libraryId: "library", paperId: "paper", path, fileName: "source.pdf", maxBytes: 1000000, role: "supplement", primaryPolicy: "require-missing", mediaType: "pdf", version: "supplement", sourceUrl: "https://publisher.example/source.pdf", identity: { doi: "10.1000/test", evidence: "Synthetic source title and DOI inspected", confirmed: true } };
  let paper: AttachmentPaper = { id: "paper", collection_id: "library", deleted: false, ext_ids: { doi: "10.1000/test" }, article: { title: "Synthetic", authors: ["Unchanged"] }, user_data: { notes: "Unchanged", modified: 1 }, files: [{ name: "primary.pdf", size: 100, sha256: "1".repeat(64), file_type: "pdf", type: "article" }], primary_file_hash: "1".repeat(64), primary_file_type: "pdf" };
  const controls = { enabled: true, pending: { status: "completed", hash: sha256 } as PendingUpload, initiateLost: false, uploadLost: false, finalizeLost: false, promoteLost: false, mutateArticle: false, wrongDescriptor: false, wrongDownload: false, conflictingResponse: false };
  const calls = { initiate: 0, upload: 0, finalize: 0, promote: 0, pending: 0, download: 0 };
  const attach = () => { paper.files.push({ name: input.fileName, size: bytes.length, sha256, file_type: "pdf", type: "supplement", pages: 1 }); };
  const source: AttachmentSource = {
    sessionGeneration: 1,
    attachmentUploadCapability: () => ({ enabled: controls.enabled, reason: controls.enabled ? null : "unverified_upload_origin" }),
    getPaper: async () => structuredClone(paper),
    requestFileAttachment: async (_lib, _paper, request) => {
      assert.deepEqual(request, { file_name: input.fileName, file_size: bytes.length, primary: false, hash: sha256, resolve: false, skip_resolve: true, merge: false, source_url: input.sourceUrl });
      if (calls.initiate === 0) {
        calls.initiate++; if (controls.initiateLost) throw new ReadCubeError("network_error");
        return { kind: "upload", uploadId: "upload", uploadUrl: "https://upload.synthetic.example/private-signature" };
      }
      calls.finalize++; attach();
      if (controls.wrongDescriptor) paper.files.find(file => file.sha256 === sha256)!.size++;
      if (controls.mutateArticle) paper.article = { title: "Changed" };
      if (controls.conflictingResponse) throw new ReadCubeError("attachment_response_identity_mismatch");
      if (controls.finalizeLost) throw new ReadCubeError("network_error");
      return { kind: "attached" };
    },
    uploadAttachmentBytes: async (_url, actual, media) => { calls.upload++; assert.deepEqual(Buffer.from(actual), Buffer.from(bytes)); assert.equal(media, "application/pdf"); if (controls.uploadLost) throw new ReadCubeError("network_error"); },
    readPendingUpload: async () => { calls.pending++; return structuredClone(controls.pending); },
    promoteAttachment: async (_lib, _paper, hash) => { calls.promote++; paper.primary_file_hash = hash; paper.primary_file_type = "pdf"; for (const file of paper.files) file.type = file.sha256 === hash ? "article" : "supplement"; if (controls.promoteLost) throw new ReadCubeError("network_error"); },
    download: async () => { calls.download++; return { bytes: bytes.length, sha256: controls.wrongDownload ? "0".repeat(64) : sha256, passedAvailableChecks: true }; },
  };
  return { dir, path, bytes, sha256, input, controls, calls, source, plans: new AttachmentPlans(source), attach, getPaper: () => paper, setPaper: (value: AttachmentPaper) => { paper = value; } };
}
async function using(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) { const f = await fixture(); try { await run(f); } finally { await rm(f.dir, { recursive: true }); } }

test("attachment verifies exact saved supplement descriptor and downloaded bytes; consumed approval cannot replay", () => using(async f => {
  const preview = await f.plans.preview(f.input);
  assert.equal(preview.blockedReason, null); assert.equal(preview.local.pages, 1);
  const receipt = await f.plans.confirm(preview.planToken, "attach");
  assert.equal(receipt.status, "verified"); assert.equal(receipt.downloadEquivalent, true);
  assert.deepEqual(f.calls, { initiate: 1, upload: 1, finalize: 1, promote: 0, pending: 1, download: 1 });
  assert.deepEqual(await f.plans.confirm(preview.planToken, "attach"), receipt);
  assert.doesNotMatch(JSON.stringify(receipt), /private-signature|upload.synthetic/);
}));

test("unverified upload origin blocks before any server initiation or bytes dispatch", () => using(async f => {
  f.controls.enabled = false;
  const preview = await f.plans.preview(f.input); assert.equal(preview.blockedReason, "unverified_upload_origin");
  const receipt = await f.plans.confirm(preview.planToken, "attach"); assert.equal(receipt.status, "blocked");
  assert.equal(f.calls.initiate + f.calls.upload, 0);
}));

test("supplements without a verified existing primary reject preview and changed confirmation before writes", async () => {
  for (const phase of ["preview", "confirm"] as const) for (const missing of [null, undefined, "", "2".repeat(64)]) await using(async f => {
    const preview = phase === "confirm" ? await f.plans.preview(f.input) : null;
    f.getPaper().primary_file_hash = missing;
    await assert.rejects(preview ? f.plans.confirm(preview.planToken, "attach") : f.plans.preview(f.input), /attachment_supplement_requires_existing_primary/);
    assert.deepEqual(f.calls, { initiate: 0, upload: 0, finalize: 0, promote: 0, pending: 0, download: 0 });
  });
});

test("historical pending supplement without a primary cannot restore or finalize", () => using(async f => {
  f.controls.pending = { status: "uploading", hash: null };
  const paperBefore = structuredClone(f.getPaper());
  const preview = await f.plans.preview(f.input);
  const receipt = await f.plans.confirm(preview.planToken, "attach");
  paperBefore.files = []; paperBefore.primary_file_hash = null; paperBefore.primary_file_type = null;
  preview.beforePrimarySha256 = null;
  receipt.beforeDescriptors = []; receipt.beforePrimaryHash = null; receipt.beforePrimaryType = null;
  f.setPaper(structuredClone(paperBefore));
  const before = { ...f.calls };
  await assert.rejects(new AttachmentPlans(f.source).restorePending({ preview, receipt, paperBefore }), /attachment_supplement_requires_existing_primary/);
  f.controls.pending = { status: "completed", hash: f.sha256 };
  const resumed = await f.plans.reconcile(preview.planToken, "resume");
  assert.equal(resumed.status, "outcome-unknown");
  assert.equal(f.calls.initiate, before.initiate); assert.equal(f.calls.upload, before.upload);
  assert.equal(f.calls.finalize, 0); assert.equal(f.calls.promote, 0);
}));

test("primary promotion is separate, exact and requires approval to replace the previewed primary", () => using(async f => {
  f.input.role = "primary"; f.input.version = "version-of-record";
  f.getPaper().primary_file_hash = "1".repeat(64);
  await assert.rejects(f.plans.preview(f.input), /attachment_primary_already_exists/);
  f.input.primaryPolicy = "replace-exact-previewed";
  const preview = await f.plans.preview(f.input); assert.equal(preview.beforePrimarySha256, "1".repeat(64));
  f.controls.promoteLost = true;
  const receipt = await f.plans.confirm(preview.planToken, "attach");
  assert.equal(receipt.status, "verified"); assert.equal(receipt.writeFailureReason, "network_error"); assert.equal(f.calls.promote, 1);
  assert.equal(f.getPaper().primary_file_hash, f.sha256);
}));

test("pending uploads resume by exact known upload status without retransmission", () => using(async f => {
  f.controls.pending = { status: "uploading", hash: null };
  const preview = await f.plans.preview(f.input);
  assert.equal((await f.plans.confirm(preview.planToken, "attach")).status, "pending");
  f.controls.pending = { status: "completed", hash: f.sha256 };
  assert.equal((await f.plans.reconcile(preview.planToken, "resume")).status, "verified");
  assert.equal(f.calls.initiate, 1); assert.equal(f.calls.upload, 1); assert.equal(f.calls.finalize, 1);
}));

test("restart restores only a known pending plan and resumes without another upload", () => using(async f => {
  f.controls.pending = { status: "uploading", hash: null };
  const paperBefore = structuredClone(f.getPaper());
  const preview = await f.plans.preview(f.input);
  const receipt = await f.plans.confirm(preview.planToken, "attach");
  const restarted = new AttachmentPlans(f.source);
  f.controls.pending = { status: "completed", hash: f.sha256 };
  const callsBefore = { ...f.calls };
  const restored = await restarted.restorePending({ preview, receipt, paperBefore });
  assert.equal(restored.planToken, preview.planToken); assert.equal(restored.libraryWritten, false); assert.equal(restored.bytesUploaded, false);
  assert.equal(f.calls.initiate, callsBefore.initiate); assert.equal(f.calls.upload, callsBefore.upload); assert.equal(f.calls.finalize, 0);
  assert.equal((await restarted.reconcile(restored.planToken, "resume")).status, "verified");
  assert.equal(f.calls.initiate, 1); assert.equal(f.calls.upload, 1); assert.equal(f.calls.finalize, 1);
  await assert.rejects(restarted.restorePending({ preview, receipt, paperBefore }), /recovery_plan_invalid/);
}));

test("concurrent pending recovery claims the original plan only once", () => using(async f => {
  f.controls.pending = { status: "uploading", hash: null };
  const paperBefore = structuredClone(f.getPaper());
  const preview = await f.plans.preview(f.input);
  const receipt = await f.plans.confirm(preview.planToken, "attach");
  const restarted = new AttachmentPlans(f.source);
  const outcomes = await Promise.allSettled([
    restarted.restorePending({ preview, receipt, paperBefore }),
    restarted.restorePending({ preview, receipt, paperBefore }),
  ]);
  assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(outcomes.filter(result => result.status === "rejected").length, 1);
  assert.equal(f.calls.initiate, 1); assert.equal(f.calls.upload, 1); assert.equal(f.calls.finalize, 0);
  f.controls.pending = { status: "completed", hash: f.sha256 };
  assert.equal((await restarted.reconcile(preview.planToken, "resume")).status, "verified");
  assert.equal(f.calls.finalize, 1);
}));

test("pending plan recovery rejects uncertain receipts, changed evidence and unknown server state without writes", async () => {
  for (const change of ["unknown", "failed", "missing-upload", "changed-file", "changed-record", "changed-before", "wrong-hash", "wrong-token", "server-missing", "server-failed", "server-wrong-hash", "session"] as const) await using(async f => {
    f.controls.pending = { status: "uploading", hash: null };
    const paperBefore = structuredClone(f.getPaper());
    const preview = await f.plans.preview(f.input);
    const receipt = await f.plans.confirm(preview.planToken, "attach");
    if (change === "unknown") receipt.status = "outcome-unknown";
    if (change === "failed") receipt.stage = "finalizing";
    if (change === "missing-upload") receipt.uploadId = null;
    if (change === "changed-file") await writeFile(f.path, "not a PDF");
    if (change === "changed-record") f.getPaper().user_data.notes = "User changed this";
    if (change === "changed-before") paperBefore.user_data.notes = "Wrong saved snapshot";
    if (change === "wrong-hash") receipt.sha256 = "0".repeat(64);
    if (change === "wrong-token") receipt.planToken = "00000000-0000-4000-8000-000000000099";
    if (change === "server-missing") f.controls.pending = null;
    if (change === "server-failed") f.controls.pending = { status: "failed", hash: null };
    if (change === "server-wrong-hash") f.controls.pending = { status: "completed", hash: "0".repeat(64) };
    if (change === "session") f.source.readPendingUpload = async () => { Object.defineProperty(f.source, "sessionGeneration", { value: 2 }); return { status: "uploading", hash: null }; };
    const callsBefore = { ...f.calls };
    await assert.rejects(new AttachmentPlans(f.source).restorePending({ preview, receipt, paperBefore }));
    assert.equal(f.calls.initiate, callsBefore.initiate); assert.equal(f.calls.upload, callsBefore.upload); assert.equal(f.calls.finalize, 0);
  });
});

test("lost upload acknowledgement reconciles known pending state, never repeats PUT", () => using(async f => {
  f.controls.uploadLost = true;
  const preview = await f.plans.preview(f.input);
  assert.equal((await f.plans.confirm(preview.planToken, "attach")).status, "outcome-unknown");
  assert.equal((await f.plans.reconcile(preview.planToken, "resume")).status, "verified");
  assert.equal(f.calls.upload, 1);
}));

test("lost initiation cannot retry; exact finalization readback can recover once", () => using(async f => {
  f.controls.initiateLost = true;
  const preview = await f.plans.preview(f.input);
  assert.equal((await f.plans.confirm(preview.planToken, "attach")).status, "outcome-unknown");
  assert.equal((await f.plans.reconcile(preview.planToken, "resume")).status, "outcome-unknown");
  await assert.rejects(f.plans.preview(f.input), /attachment_requires_reconciliation/);
  assert.equal(f.calls.initiate, 1); assert.equal(f.calls.upload, 0);
}));

test("lost finalization recovers by descriptor and byte equivalence without repeating POST", () => using(async f => {
  f.controls.finalizeLost = true;
  const preview = await f.plans.preview(f.input);
  const receipt = await f.plans.confirm(preview.planToken, "attach");
  assert.equal(receipt.status, "verified"); assert.equal(receipt.writeFailureReason, "network_error");
  assert.equal(f.calls.finalize, 1);
}));

test("descriptor conflicts, unrelated metadata damage, failed redownload and contradictory acknowledgements stay uncertain", async () => {
  for (const control of ["wrongDescriptor", "mutateArticle", "wrongDownload", "conflictingResponse"] as const) await using(async f => {
    f.controls[control] = true;
    const preview = await f.plans.preview(f.input);
    const receipt = await f.plans.confirm(preview.planToken, "attach");
    assert.equal(receipt.status, "outcome-unknown", control);
    assert.equal(receipt.retryAllowed, false);
    await assert.rejects(f.plans.preview(f.input), /attachment_requires_reconciliation/);
    assert.equal(f.calls.finalize, 1);
  });
});

test("local-byte and record/session preconditions reject changes before any writes", async () => {
  for (const change of ["file", "paper", "session"] as const) await using(async f => {
    const preview = await f.plans.preview(f.input);
    if (change === "file") await writeFile(f.path, "<html>login</html>");
    if (change === "paper") f.getPaper().user_data.notes = "Changed";
    if (change === "session") Object.defineProperty(f.source, "sessionGeneration", { value: 2 });
    await assert.rejects(f.plans.confirm(preview.planToken, "attach"));
    assert.equal(f.calls.initiate, 0);
  });
});

test("identical existing hash skips upload and verifies; primary-as-supplement cannot be silently demoted", () => using(async f => {
  f.attach(); f.controls.enabled = false;
  let preview = await f.plans.preview(f.input);
  assert.equal((await f.plans.confirm(preview.planToken, "attach")).status, "verified");
  assert.equal(f.calls.initiate + f.calls.upload + f.calls.finalize, 0);
  f.getPaper().primary_file_hash = f.sha256;
  await assert.rejects(f.plans.preview(f.input), /attachment_role_conflict/);
}));

test("PDF header is insufficient: HTML, truncated PDF, wrong record DOI and oversize source fail closed", () => using(async f => {
  await writeFile(f.path, "%PDF-1.7\nnot a document");
  await assert.rejects(inspectAttachmentFile(f.input), /attachment_pdf_unreadable_or_encrypted/);
  await writeFile(f.path, "<html>login</html>");
  await assert.rejects(inspectAttachmentFile(f.input), /attachment_not_pdf/);
  await writeFile(f.path, f.bytes);
  await assert.rejects(inspectAttachmentFile({ ...f.input, maxBytes: 1 }), /attachment_source_size_or_type_invalid/);
  f.getPaper().ext_ids.doi = "10.1000/other";
  await assert.rejects(f.plans.preview(f.input), /attachment_record_identity_mismatch/);
}));

test("production transport permits only the observed exact ReadCube bucket and rejects hostile destinations", async () => {
  let requests = 0;
  const client = new ReadCubeClient(async () => { requests++; throw Error("must not dispatch"); }, async () => { throw Error("must not authenticate"); });
  assert.equal(client.attachmentUploadCapability().enabled, true);
  for (const url of ["http://localhost/private", "https://evil.example/signed", "https://d182ef1scqaxcz.cloudfront.net/file", "https://user:pass@sync.readcube.com/file", "https://s3.amazonaws.com/other-bucket/file", "https://s3.amazonaws.com/sync.objects.readcube.com.evil/file", "https://s3.amazonaws.com/sync.objects.readcube.com/../other/file", "https://s3.amazonaws.com/sync.objects.readcube.com/"]) await assert.rejects(client.uploadAttachmentBytes(url, new Uint8Array([1]), "application/octet-stream"), /unapproved_upload_host/);
  assert.equal(requests, 0);
  const allowed = new ReadCubeClient(async (_url, options) => {
    assert.equal(options?.method, "PUT"); assert.equal(options?.redirect, "manual");
    assert.equal(new Headers(options?.headers).has("Cookie"), false);
    assert.equal(new Headers(options?.headers).has("Authorization"), false);
    return new Response(null, { status: 200 });
  }, async () => { throw Error("must not authenticate"); });
  await allowed.uploadAttachmentBytes("https://s3.amazonaws.com/sync.objects.readcube.com/synthetic-key?signature=test", new Uint8Array([1]), "application/octet-stream");
});

test("DOI-less attachment binds exact selected record title and never credits invalid DOI equality", () => using(async f => {
  f.getPaper().ext_ids = {};
  const identity = { doi: null, title: "Synthetic", evidence: "Inspected supplied synthetic document", confirmed: true as const };
  const preview = await f.plans.preview({ ...f.input, identity });
  assert.equal((await f.plans.confirm(preview.planToken, "attach")).status, "verified");
  await assert.rejects(f.plans.preview({ ...f.input, identity: { ...identity, title: "Another paper" } }), /attachment_record_identity_mismatch/);
  f.getPaper().ext_ids.doi = "bad";
  assert.equal(attachmentIdentityMatches({ doi: "also-bad", evidence: "test", confirmed: true }, f.getPaper()), false);
  await assert.rejects(f.plans.preview({ ...f.input, identity }), /attachment_record_identity_mismatch/);
}));

test("DOI-less title or DOI changes after preview stop attachment without writes", async () => {
  for (const mode of ["title", "doi"] as const) await using(async f => {
    f.getPaper().ext_ids = {};
    const preview = await f.plans.preview({ ...f.input, identity: { doi: null, title: "Synthetic", evidence: "Inspected source", confirmed: true } });
    if (mode === "title") f.getPaper().article = { title: "Changed" };
    else f.getPaper().ext_ids.doi = "10.1000/new";
    await assert.rejects(f.plans.confirm(preview.planToken, "attach"), /attachment_record_identity_mismatch/);
    assert.equal(f.calls.initiate, 0);
  });
});

test("raw contradictory file response identity cannot be masked by malformed paper metadata", () => {
  for (const overrides of [{ id: "other" }, { collection_id: "other" }, { deleted: true }, { type: "other" }]) assert.throws(() => parseFileAttachmentReply({ item: { id: "paper", collection_id: "library", deleted: false, article: "PRIVATE_MALFORMED", ...overrides } }, "library", "paper"), /attachment_response_identity_mismatch/);
  for (const merged of [true, "true", 0, [], {}]) assert.throws(() => parseFileAttachmentReply({ merged, item: { article: "PRIVATE_MALFORMED" } }, "library", "paper"), /attachment_response_identity_mismatch/);
});

test("attachment acknowledgement validates identity independently from the full GET projection", () => {
  assert.deepEqual(parseFileAttachmentReply({ status: "ok", item: { id: "paper", collection_id: "library" } }, "library", "paper"), { kind: "attached" });
  assert.throws(() => parseFileAttachmentReply({ status: "ok", item: { id: "paper" } }, "library", "paper"), /unexpected_response_schema/);
  assert.throws(() => parseFileAttachmentReply({ status: "error", item: { id: "paper", collection_id: "library" } }, "library", "paper"), /unexpected_response_schema/);
});

test("extra descriptors and unproved supplement/primary-type role changes cannot be credited", async () => {
  for (const mode of ["extra", "role", "primary-type"] as const) await using(async f => {
    const original = f.source.requestFileAttachment;
    f.source.requestFileAttachment = async (...args) => { const reply = await original(...args); if (reply.kind === "attached") { if (mode === "extra") f.getPaper().files.push({ name: "unapproved.pdf", size: 1, sha256: "2".repeat(64), file_type: "pdf", type: "supplement" }); if (mode === "role") f.getPaper().files.find(file => file.sha256 === f.sha256)!.type = "unknown"; if (mode === "primary-type") f.getPaper().primary_file_type = "xlsx"; } return reply; };
    const preview = await f.plans.preview(f.input); assert.equal((await f.plans.confirm(preview.planToken, "attach")).status, "outcome-unknown");
  });
});

test("unexpected provider promotion of a supplement remains unresolved even when bytes match", () => using(async f => {
  const original = f.source.requestFileAttachment;
  f.source.requestFileAttachment = async (...args) => {
    const reply = await original(...args);
    if (reply.kind === "attached") {
      f.getPaper().primary_file_hash = f.sha256;
      f.getPaper().primary_file_type = "pdf";
      f.getPaper().files.find(file => file.sha256 === f.sha256)!.type = "article";
    }
    return reply;
  };
  const preview = await f.plans.preview(f.input);
  const receipt = await f.plans.confirm(preview.planToken, "attach");
  assert.equal(receipt.status, "outcome-unknown");
  assert.equal(receipt.reason, "attachment_primary_role_changed");
  assert.equal(receipt.downloadEquivalent, false);
  assert.equal(f.calls.upload, 1); assert.equal(f.calls.finalize, 1); assert.equal(f.calls.promote, 0);
  assert.deepEqual(await f.plans.confirm(preview.planToken, "attach"), receipt);
  assert.equal(f.calls.upload, 1); assert.equal(f.calls.finalize, 1);
}));

test("existing identical content preserves its original filename instead of attempting a rename", () => using(async f => {
  f.attach(); f.getPaper().files.find(file => file.sha256 === f.sha256)!.name = "original.pdf";
  const preview = await f.plans.preview(f.input); const receipt = await f.plans.confirm(preview.planToken, "attach");
  assert.equal(receipt.status, "verified"); assert.equal(receipt.savedFileName, "original.pdf"); assert.equal(f.calls.initiate, 0);
  await assert.rejects(f.plans.preview({ ...f.input, role: "primary", version: "supplement" }), /invalid_attachment_identity_or_role/);
}));

test("marker-only/truncated ZIP and inconsistent local/central CRC fail structural archive validation", () => using(async f => {
  const input = { ...f.input, mediaType: "xlsx" as const, fileName: "file.xlsx" };
  await writeFile(f.path, Buffer.from("PK\x03\x04[Content_Types].xml xl/workbook.xml PK\x05\x06"));
  await assert.rejects(inspectAttachmentFile(input), /attachment_archive_integrity_failed_or_unsupported/);
  const name = Buffer.from("hello.txt"); const body = Buffer.from("hi");
  let crc = 0xffffffff; for (const byte of body) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0); } crc = (crc ^ 0xffffffff) >>> 0;
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(body.length, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50); central.writeUInt32LE(crc, 16); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(body.length, 24); central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(local.length + name.length + body.length, 16);
  const archive = Buffer.concat([local, name, body, central, name, end]); await writeFile(f.path, archive);
  assert.equal((await inspectAttachmentFile({ ...input, mediaType: "zip" })).local.bytes, archive.length);
  archive.writeUInt32LE(0, 14); await writeFile(f.path, archive);
  await assert.rejects(inspectAttachmentFile({ ...input, mediaType: "zip" }), /attachment_archive_integrity_failed_or_unsupported/);
}));
