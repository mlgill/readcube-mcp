import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import { AttachmentPlans, inspectAttachmentFile, type AttachmentInput, type AttachmentPaper, type AttachmentSource, type PendingUpload } from "../src/attachment.js";
import { ReadCubeClient, ReadCubeError, parseFileAttachmentReply } from "../src/readcube.js";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "readcube-synthetic-attachment-"));
  const pdf = await PDFDocument.create(); pdf.addPage();
  const bytes = await pdf.save(); const path = join(dir, "source.pdf"); await writeFile(path, bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const input: AttachmentInput = { libraryId: "library", paperId: "paper", path, fileName: "source.pdf", maxBytes: 1000000, role: "supplement", primaryPolicy: "require-missing", mediaType: "pdf", version: "supplement", sourceUrl: "https://publisher.example/source.pdf", identity: { doi: "10.1000/test", evidence: "Synthetic source title and DOI inspected", confirmed: true } };
  let paper: AttachmentPaper = { id: "paper", collection_id: "library", deleted: false, ext_ids: { doi: "10.1000/test" }, article: { title: "Synthetic", authors: ["Unchanged"] }, user_data: { notes: "Unchanged", modified: 1 }, files: [], primary_file_hash: null };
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
      if (controls.wrongDescriptor) paper.files[0]!.size++;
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

test("production transport has no guessed upload origins and rejects hostile URLs before network calls", async () => {
  let requests = 0;
  const client = new ReadCubeClient(async () => { requests++; throw Error("must not dispatch"); }, async () => { throw Error("must not authenticate"); });
  assert.equal(client.attachmentUploadCapability().enabled, false);
  for (const url of ["http://localhost/private", "https://evil.example/signed", "https://d182ef1scqaxcz.cloudfront.net/file", "https://user:pass@sync.readcube.com/file"]) await assert.rejects(client.uploadAttachmentBytes(url, new Uint8Array([1]), "application/octet-stream"), /unapproved_upload_host/);
  assert.equal(requests, 0);
});

test("raw contradictory file response identity cannot be masked by malformed paper metadata", () => {
  for (const overrides of [{ id: "other" }, { collection_id: "other" }, { deleted: true }, { type: "other" }]) assert.throws(() => parseFileAttachmentReply({ item: { id: "paper", collection_id: "library", deleted: false, article: "PRIVATE_MALFORMED", ...overrides } }, "library", "paper"), /attachment_response_identity_mismatch/);
  for (const merged of [true, "true", 0, [], {}]) assert.throws(() => parseFileAttachmentReply({ merged, item: { article: "PRIVATE_MALFORMED" } }, "library", "paper"), /attachment_response_identity_mismatch/);
});

test("extra descriptors and unproved supplement/primary-type role changes cannot be credited", async () => {
  for (const mode of ["extra", "role", "primary-type"] as const) await using(async f => {
    const original = f.source.requestFileAttachment;
    f.source.requestFileAttachment = async (...args) => { const reply = await original(...args); if (reply.kind === "attached") { if (mode === "extra") f.getPaper().files.push({ name: "unapproved.pdf", size: 1, sha256: "1".repeat(64), file_type: "pdf", type: "supplement" }); if (mode === "role") f.getPaper().files[0]!.type = "unknown"; if (mode === "primary-type") f.getPaper().primary_file_type = "xlsx"; } return reply; };
    const preview = await f.plans.preview(f.input); assert.equal((await f.plans.confirm(preview.planToken, "attach")).status, "outcome-unknown");
  });
});

test("existing identical content preserves its original filename instead of attempting a rename", () => using(async f => {
  f.attach(); f.getPaper().files[0]!.name = "original.pdf";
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
