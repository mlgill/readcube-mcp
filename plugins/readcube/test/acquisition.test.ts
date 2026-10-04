import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import { DocumentAcquisitions, allocateDownloadDirectory, isPublicAddress, resolveDocumentInput, type AcquisitionInput, type PublicTransport } from "../src/acquisition.js";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "readcube-synthetic-acquisition-"));
  const pdf = await PDFDocument.create(); pdf.addPage(); const bytes = await pdf.save();
  const input: AcquisitionInput = { document: { libraryId: "library", paperId: "paper", path: join(dir, "source.pdf"), fileName: "source.pdf", maxBytes: 1000000, role: "primary", primaryPolicy: "require-missing", mediaType: "pdf", version: "preprint", sourceUrl: "https://publisher.example/paper.pdf?token=SECRET", identity: { doi: "10.1000/test", evidence: "Inspected source identity/version", confirmed: true } }, sourceKind: "open-repository", approvedOrigins: ["https://publisher.example"], maxRedirects: 2, expectedBytes: bytes.length, expectedSha256: createHash("sha256").update(bytes).digest("hex"), checkedSources: [{ url: "https://publisher.example/paper?private=SECRET", status: "checked", evidence: "One scoped source checked" }], supplementCoverage: "not-checked" };
  const controls = { addresses: [{ address: "8.8.8.8", family: 4 }], status: 200, location: null as string | null, media: "application/pdf", body: bytes as Uint8Array };
  let calls = 0; let cancellations = 0;
  const transport: PublicTransport = async (url, pinned) => { calls++; assert.equal(url.hostname, "publisher.example"); assert.equal(pinned.address, "8.8.8.8"); return { status: controls.status, location: controls.location, mediaType: controls.media, body: (async function*() { yield controls.body; })(), cancel() { cancellations++; } }; };
  return { dir, bytes, input, controls, acquisition: new DocumentAcquisitions(async () => controls.addresses, transport, null), calls: () => calls, cancellations: () => cancellations };
}
async function using(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) { const f = await fixture(); try { await run(f); } finally { await rm(f.dir, { recursive: true }); } }

test("explicit public acquisition verifies bytes/parser/hash, redacts signed provenance, and never replays", () => using(async f => {
  const preview = await f.acquisition.preview(f.input); assert.doesNotMatch(JSON.stringify(preview), /SECRET/);
  const receipt = await f.acquisition.confirm(preview.planToken, "download");
  assert.equal(receipt.status, "verified-local"); assert.equal(receipt.libraryWritten, false);
  assert.match(receipt.supplementCoverage, /absence not established/); assert.doesNotMatch(JSON.stringify(receipt), /SECRET/);
  assert.deepEqual(await readFile(f.input.document.path), Buffer.from(f.bytes));
  assert.deepEqual(await f.acquisition.confirm(preview.planToken, "download"), receipt); assert.equal(f.calls(), 1);
}));

test("DOI-less acquisition requires explicit title and keeps inspected identity wording", () => using(async f => {
  f.input.document.identity = { doi: null, title: "Inspected DOI-less report", evidence: "Title inspected in supplied document", confirmed: true };
  const preview = await f.acquisition.preview(f.input);
  const receipt = await f.acquisition.confirm(preview.planToken, "download");
  assert.equal(receipt.status, "verified-local");
  assert.match(receipt.identityVerification, /document identity/);
  assert.equal(f.calls(), 1);
  await assert.rejects(f.acquisition.preview({ ...f.input, document: { ...f.input.document, identity: { doi: null, evidence: "Inspected", confirmed: true } } } as any), /invalid_acquisition_input/);
}));

test("pre-import acquisition needs no library, paper or attachment policy", () => using(async f => {
  delete f.input.document.libraryId;
  delete f.input.document.paperId;
  delete f.input.document.primaryPolicy;
  const preview = await f.acquisition.preview(f.input);
  assert.equal("paperId" in preview.document, false);
  assert.equal("libraryId" in preview.document, false);
  const receipt = await f.acquisition.confirm(preview.planToken, "download");
  assert.equal(receipt.status, "verified-local");
  assert.equal(receipt.libraryWritten, false);
  assert.deepEqual(await readFile(f.input.document.path), Buffer.from(f.bytes));
}));

test("generic filenames and repeated downloads have distinct paper-scoped directories", () => using(async f => {
  const a = await allocateDownloadDirectory(f.dir, f.input.document.identity);
  const b = await allocateDownloadDirectory(f.dir, { doi: "10.1000/other", confirmed: true, evidence: "Other paper" });
  const repeat = await allocateDownloadDirectory(f.dir, f.input.document.identity);
  assert.notEqual(join(a, "main.pdf"), join(b, "main.pdf"));
  assert.notEqual(join(a, "main.pdf"), join(repeat, "main.pdf"));
  assert.equal(a.slice(0,-6), repeat.slice(0,-6));
}));

test("mixed public/private DNS, unsafe redirect and unapproved redirect reject before target fetch", async () => {
  for (const mode of ["dns", "internal", "other-host"] as const) await using(async f => {
    if (mode === "dns") f.controls.addresses.push({ address: "127.0.0.1", family: 4 });
    else { f.controls.status = 302; f.controls.location = mode === "internal" ? "https://127.0.0.1/private" : "https://other.example/private"; }
    const preview = await f.acquisition.preview(f.input);
    assert.equal((await f.acquisition.confirm(preview.planToken, "download")).status, "failed");
    assert.equal(f.calls(), mode === "dns" ? 0 : 1);
    await assert.rejects(readFile(f.input.document.path));
  });
});

test("HTML/login, malformed PDF, oversize and source-integrity mismatch never publish a file", async () => {
  for (const mode of ["html", "pdf", "oversize", "hash", "denied"] as const) await using(async f => {
    if (mode === "html") f.controls.media = "text/html";
    if (mode === "pdf") { f.controls.body = Buffer.from("%PDF-1.7\ninvalid"); f.input.expectedBytes = null; f.input.expectedSha256 = null; }
    if (mode === "oversize") f.input.document.maxBytes = 1;
    if (mode === "hash") f.input.expectedSha256 = "0".repeat(64);
    if (mode === "denied") f.controls.status = 403;
    if (mode === "oversize") f.input.expectedBytes = null;
    const preview = await f.acquisition.preview(f.input);
    const receipt = await f.acquisition.confirm(preview.planToken, "download"); assert.equal(receipt.status, "failed", mode);
    await assert.rejects(readFile(f.input.document.path)); assert.equal(f.cancellations(), 1);
  });
});

test("public address guard canonicalizes equivalent IPv6 and rejects reserved/transition forms", () => {
  for (const value of ["127.0.0.1", "10.1.1.1", "192.168.1.1", "169.254.169.254", "100.100.100.100", "203.0.113.1", "::1", "::ffff:8.8.8.8", "2001:db8::1", "2001:0db8:0000:0000:0000:0000:0000:1", "2001:0000::1", "2001::1", "2001:0020::1", "2002:0808:0808::1", "fc00::1", "fe80::1"]) assert.equal(isPublicAddress(value), false, value);
  assert.equal(isPublicAddress("8.8.8.8"), true); assert.equal(isPublicAddress("2001:4860:4860::8888"), true);
});

test("DOI resolver escapes reserved suffix characters and reports discovery as unperformed", () => {
  const resolved = resolveDocumentInput({ kind: "doi", doi: "10.1000/a?b#c" }); const url = new URL(resolved.resolverUrl);
  assert.equal(decodeURIComponent(url.pathname.slice(1)), "10.1000/a?b#c"); assert.equal(url.search + url.hash, ""); assert.equal(resolved.discoveryPerformed, false);
  for (const doi of ["10.1000/a/../b", "10.1000/..", "10.1000/a//b", "10.1000/a/./b"]) assert.equal(decodeURIComponent(new URL(resolveDocumentInput({ kind: "doi", doi }).resolverUrl).pathname.slice(1)), doi);
  assert.throws(() => resolveDocumentInput({ kind: "url", url: "https://localhost/private", expectedDoi: "10.1000/test" }));
});
