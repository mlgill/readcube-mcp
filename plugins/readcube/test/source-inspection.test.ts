import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { DocumentSourceInspector, discloseSourceUrl, inspectSourceHtml } from "../src/source-inspection.js";
import type { PublicTransport } from "../src/acquisition.js";

const source = "https://journals.plos.org/plosbiology/article?id=10.1371/journal.pbio.3002238";
const head = '<head><meta name="citation_doi" content="10.1371/journal.pbio.3002238"><meta name="citation_title" content="A &amp; B"><meta name="citation_author" content="Researcher"><meta name="citation_pdf_url" content="/plosbiology/article/file?id=10.1371/journal.pbio.3002238&amp;type=printable"></head>';
const policy = { pages: [{ url: source, kind: "publisher" as const }], expectedDoi: "10.1371/journal.pbio.3002238", approvedOrigins: ["https://journals.plos.org"], maxRedirects: 2, maxBytes: 100000, maxCandidates: 30 };

test("publisher identity is separate from reference candidates and ambiguous metadata stays ambiguous", () => {
  const result = inspectSourceHtml(`${head}<body>Related DOI: 10.1000/related<h2>References</h2>10.1000/reference</body>`, source, policy.expectedDoi, 30);
  assert.deepEqual(result.documentDois, [policy.expectedDoi]); assert.equal(result.identityStatus, "candidate-identified");
  assert.equal(result.title, "A & B"); assert.deepEqual(result.authors, ["Researcher"]);
  assert.ok(result.doiCandidates.some(row => row.doi === "10.1000/reference" && row.context === "reference"));
  const ambiguous = inspectSourceHtml(head.replace("</head>", '<meta name="prism.doi" content="10.1000/other"></head>'), source, null, 30);
  assert.equal(ambiguous.identityStatus, "ambiguous"); assert.equal(inspectSourceHtml(head, source, "10.1000/other", 30).identityStatus, "conflicting");
});

test("scoped supplement inventory preserves PDF/non-PDF roles and public PLOS identifiers", () => {
  const result = inspectSourceHtml(`${head}<div class="supplementary-material"><h3>S1 File. Supporting method (PDF)</h3><a href="/plosbiology/article/file?type=supplementary&amp;id=10.1371/journal.pbio.3002238.s001">Download</a><a href="https://doi.org/10.1371/journal.pbio.3002238.s001">DOI</a></div><div class="supplementary-material"><h3>S1 Data. Table (XLSX)</h3><a href="/plosbiology/article/file?id=10.1371/journal.pbio.3002238.s005&amp;type=supplementary">Download</a></div><h2>References</h2>`, source, policy.expectedDoi, 30);
  assert.deepEqual(result.files.map(row => [row.role, row.mediaType]), [["primary", "pdf"], ["supplement", "pdf"], ["supplement", "xlsx"]]);
  assert.match(result.files[2]!.url, /id=10.1371%2Fjournal.pbio.3002238.s005/); assert.equal(result.resultsTruncated, false);
  assert.equal(result.doiAbsenceEstablished, false); assert.match(result.supplementScope, /no JavaScript/);
  assert.equal(inspectSourceHtml(`${head}<a href="/extra.pdf">PDF</a>`, source, null, 1).resultsTruncated, true);
  const duplicate = inspectSourceHtml(`${head}<a href="/plosbiology/article/file?id=10.1371/journal.pbio.3002238&amp;type=printable">PDF</a>`, source, null, 30);
  assert.equal(duplicate.files.length, 1); assert.equal(duplicate.files[0]!.role, "primary");
});

test("signed queries are withheld, unsafe links rejected, and unknown identity is not DOI absence", () => {
  const result = inspectSourceHtml('<head><title>DOI-less report</title></head><a href="https://public.example/file.pdf?signature=SECRET">Download PDF</a><a href="https://127.0.0.1/file.pdf">PDF</a>', "https://public.example/report", null, 20);
  assert.equal(result.identityStatus, "unresolved"); assert.equal(result.doiAbsenceEstablished, false); assert.equal(result.redactedLinks, 1); assert.equal(result.unsafeLinks, 1); assert.equal(result.files.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  const disclosure = discloseSourceUrl(`${source}&token=SECRET`); assert.equal(disclosure.redacted, true); assert.match(disclosure.url, /3002238/); assert.doesNotMatch(JSON.stringify(disclosure), /SECRET/);
  assert.equal(discloseSourceUrl(`${source}&id=10.1371/journal.pbio.3000000`).redacted, true);
  const preprint = inspectSourceHtml('<head><title>Preprint</title></head><a href="/pdf/2401.12345v2">Download PDF</a>', "https://arxiv.org/abs/2401.12345v2", null, 20);
  assert.deepEqual(preprint.preprintIdentifiers, ["2401.12345v2"]); assert.equal(preprint.files[0]!.version, "preprint");
});

test("DOI resolver URL queries cannot leak through identity or prose evidence", () => {
  const result = inspectSourceHtml('<head><meta name="citation_doi" content="https://doi.org/10.1000/a?token=SECRET"><title>Paper https://public.example/private?token=SECRET</title></head><body>DOI: https://doi.org/10.1000/a?token=SECRET https://public.example/10.1000/not-identity?token=SECRET DOI: 10.1000/raw?suffix</body>', "https://public.example/paper", null, 20);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|not-identity/); assert.deepEqual(result.documentDois, ["10.1000/a"]);
  assert.ok(result.doiCandidates.some(row => row.doi === "10.1000/raw?suffix"));
  assert.ok(result.doiCandidates.some(row => row.source === "text" && row.doi === "10.1000/a"));
});

function fixture() {
  let calls = 0; let canceled = 0;
  const controls = { addresses: [{ address: "8.8.8.8", family: 4 }], status: 200, location: null as string | null, mediaType: "text/html" as string | null, body: Buffer.from(head) };
  const transport: PublicTransport = async (_url, pinned) => { calls++; assert.equal(pinned.address, "8.8.8.8"); return { status: controls.status, location: controls.location, mediaType: controls.mediaType, body: (async function*() { yield controls.body; })(), cancel() { canceled++; } }; };
  return { controls, inspector: new DocumentSourceInspector(async () => controls.addresses, transport), calls: () => calls, canceled: () => canceled };
}

test("explicit origins and public DNS gate every redirect without visiting unapproved targets", async () => {
  const f = fixture(); f.controls.status = 302; f.controls.location = "https://other.example/landing?token=SECRET";
  const result = await f.inspector.discover(policy); assert.equal(f.calls(), 1); assert.equal(f.canceled(), 1); assert.equal(result.checkedSources[0]!.status, "inaccessible"); assert.equal(result.checkedSources[0]!.nextOrigin, "https://other.example"); assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  const mixed = fixture(); mixed.controls.addresses.push({ address: "127.0.0.1", family: 4 });
  const denied = await mixed.inspector.discover(policy); assert.equal(mixed.calls(), 0); assert.equal(denied.checkedSources[0]!.reason, "source_nonpublic_dns_rejected");
});

test("inaccessible/challenge/non-HTML/budget failures preserve incomplete coverage and cancellation", async () => {
  for (const mode of ["denied", "challenge", "pdf", "budget", "redirect"] as const) {
    const f = fixture(); const input = { ...policy };
    if (mode === "denied") f.controls.status = 403;
    if (mode === "challenge") f.controls.body = Buffer.from("<title>Sign in</title>");
    if (mode === "pdf") f.controls.mediaType = "application/pdf";
    if (mode === "budget") input.maxBytes = 1;
    if (mode === "redirect") { f.controls.status = 302; f.controls.location = source; input.maxRedirects = 0; }
    const result = await f.inspector.discover(input); assert.equal(result.checkedScopeComplete, false, mode); assert.equal(result.supplementAbsenceEstablished, false); assert.equal(f.canceled(), 1);
  }
  const f = fixture(); await assert.rejects(f.inspector.discover({ ...policy, expectedDoi: "invalid" }), /invalid_expected_doi/); assert.equal(f.calls(), 0);
});

test("DOI inspection preserves suffix path identity and exposes a next-origin boundary", async () => {
  let observed: URL | undefined;
  const transport: PublicTransport = async url => { observed = url; return { status: 302, location: "https://publisher.example/paper", mediaType: null, body: (async function*() {})(), cancel() {} }; };
  const inspector = new DocumentSourceInspector(async () => [{ address: "8.8.8.8", family: 4 }], transport);
  const result = await inspector.inspect({ kind: "doi", doi: "10.1000/a/../b?c#d", approvedOrigins: ["https://doi.org"], maxRedirects: 1, maxBytes: 1000, maxCandidates: 20 });
  assert.equal(decodeURIComponent(observed!.pathname.slice(1)), "10.1000/a/../b?c#d"); assert.equal(observed!.search + observed!.hash, ""); assert.equal("checkedSources" in result && result.checkedSources[0]!.nextOrigin, "https://publisher.example");
});

test("cross-source role disagreements remain unknown and omitted URLs make inventory incomplete", async () => {
  const transport: PublicTransport = async url => ({ status: 200, location: null, mediaType: "text/html", body: (async function*() { yield Buffer.from(url.pathname === "/publisher" ? '<head><meta name="citation_pdf_url" content="https://public.example/shared.pdf"></head><a href="https://public.example/secret.pdf?token=SECRET">Download PDF</a>' : '<head></head><a class="supplement" href="https://public.example/shared.pdf">Supporting PDF</a>'); })(), cancel() {} });
  const inspector = new DocumentSourceInspector(async () => [{ address: "8.8.8.8", family: 4 }], transport);
  const result = await inspector.discover({ ...policy, pages: [{ url: "https://public.example/publisher", kind: "publisher" }, { url: "https://public.example/repository", kind: "repository" }, { url: "https://public.example/publisher", kind: "publisher" }], approvedOrigins: ["https://public.example"], expectedDoi: null });
  assert.equal(result.files.length, 1); assert.equal(result.files[0]!.role, "unknown"); assert.match(result.files[0]!.evidence, /Conflicting/);
  assert.equal(result.checkedScopeComplete, true); assert.equal(result.inventoryComplete, false); assert.doesNotMatch(JSON.stringify(result), /SECRET/);
});

test("local PDF inspection captures immutable bytes, keeps references separate and reports page limits", async t => {
  const binary = "/opt/homebrew/bin/pdftotext"; try { await access(binary); } catch { t.skip("Explicit installed pdftotext unavailable; no installation attempted"); return; }
  const directory = await mkdtemp(join(tmpdir(), "readcube-source-test-"));
  try {
    const pdf = await PDFDocument.create(); const font = await pdf.embedFont(StandardFonts.Helvetica); pdf.setTitle("Inspected document");
    const page = pdf.addPage(); page.drawText("Document title\nDOI: 10.1000/primary\nReferences\n10.1000/reference", { x: 20, y: 700, size: 12, font }); pdf.addPage();
    const path = join(directory, "paper.pdf"); const bytes = await pdf.save(); await writeFile(path, bytes);
    const inspector = fixture().inspector; const result = await inspector.inspect({ kind: "local-pdf", path, pdftotextPath: binary, expectedDoi: "10.1000/primary", maxFileBytes: 100000, maxTextBytes: 100000, maxPages: 1, maxCandidates: 20 });
    assert.ok("documentDois" in result); if (!("documentDois" in result)) return;
    assert.deepEqual(result.documentDois, ["10.1000/primary"]); assert.equal(result.identityStatus, "candidate-identified"); assert.equal(result.extractionComplete, false); assert.equal(result.inspectedPages, 1); assert.equal(result.bytes, bytes.length); assert.equal(result.sha256.length, 64); assert.equal(result.titleEvidence[0], "Document title");
    assert.ok(result.doiCandidates.some(row => row.doi === "10.1000/reference" && row.context === "reference")); assert.equal(result.doiAbsenceEstablished, false);
    await assert.rejects(inspector.inspect({ kind: "local-pdf", path, pdftotextPath: binary, expectedDoi: null, maxFileBytes: 1, maxTextBytes: 100000, maxPages: 1, maxCandidates: 20 }), /source_pdf_over_budget/);
  } finally { await rm(directory, { recursive: true }); }
});
