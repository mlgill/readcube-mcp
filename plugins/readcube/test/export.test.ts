import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PDFDocument, degrees } from "pdf-lib";
import { renderAnnotations, RENDER_STYLE } from "../src/render.js";
import { exportPaperBundle, exportFilename, type ExportRequest } from "../src/export.js";
import { verifyDownload } from "../src/documents.js";
import { ReadCubeError, type ReadCubeClient } from "../src/readcube.js";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
type Annotation = Awaited<ReturnType<ReadCubeClient["getAnnotations"]>>["annotations"][number];
const annotation = (id: string, sha256: string): Annotation => ({ id, item_id: "library:paper", type: "highlight", sha256,
  text: "Example text", note: "Unicode note: αβ", page_start: 0, page_end: 0, rects: [[20, 20, 60, 12]], renderer: "html5", fileInCurrentRecord: true });
async function pdf() {
  const doc = await PDFDocument.create();
  doc.addPage([300, 400]).drawText("Example text", { x: 20, y: 20, size: 10 });
  return doc.save({ useObjectStreams: false });
}

test("native annotated copies preserve pages, Unicode notes, geometry and original bytes", async () => {
  const bytes = await pdf();
  const before = hash(bytes);
  const a = annotation("a1", before);
  const ink: Annotation = { ...a, id: "a2", type: "freehand", paths: [[[10, 50], [90, 80]]], renderer: "pspdfios" };
  const note: Annotation = { ...a, id: "a3", type: "note", position: [100, 100] };
  const result = await renderAnnotations(bytes, [a, ink, note], RENDER_STYLE);
  assert.equal(result.pageCount, 1);
  assert.deepEqual(result.rendered, ["a1", "a2", "a3"]);
  assert.deepEqual(result.skipped, []);
  assert.equal(hash(bytes), before);
  const reopened = await PDFDocument.load(result.bytes);
  assert.equal(reopened.getPage(0).node.Annots()?.size(), 3);
  const repeated = await renderAnnotations(result.bytes, [a], RENDER_STYLE);
  assert.equal(repeated.skipped[0]?.reason, "already_present_in_source");
});

test("unverified coordinate systems and invalid geometry are reported, never silently rendered", async () => {
  const bytes = await pdf();
  const a = annotation("a", hash(bytes));
  const result = await renderAnnotations(bytes, [
    { ...a, id: "unknown", renderer: "unknown" }, { ...a, id: "outside", rects: [[500, 500, 50, 10]] },
    { ...a, id: "multipage", page_end: 1 }, { ...a, id: "page", page_start: 5 },
    { ...a, id: "shape", type: "rectangle" },
  ], RENDER_STYLE);
  assert.equal(result.rendered.length, 0);
  assert.equal(result.skipped.length, 5);
  const rotated = await PDFDocument.load(bytes);
  rotated.getPage(0).setRotation(degrees(90));
  assert.equal((await renderAnnotations(await rotated.save(), [a], RENDER_STYLE)).skipped[0]?.reason, "rotated_page_unverified");
});

async function fixture() {
  const bytes = await pdf();
  const supplement = Buffer.from("value,unit\n1,nm\n");
  const sha = hash(bytes), suppSha = hash(supplement);
  const paper = { id: "paper", collection_id: "library", deleted: false, article: { title: "Fixture" },
    ext_ids: { doi: "10.1000/example" }, user_data: { notes: "Paper notes" }, list_ids: [], primary_file_hash: sha,
    files: [{ name: "../../paper.pdf", file_type: "pdf", type: "article", size: bytes.length, sha256: sha },
      { name: "../../paper.pdf", file_type: "csv", type: "supplement", size: supplement.length, sha256: suppSha }] };
  const annotations = { libraryId: "library", paperId: "paper", fileSha256: null, annotations: [annotation("a", sha)],
    returnedCount: 1, matchingCount: 1, activeCount: 1, sourceCount: 1, complete: true,
    pageConvention: "fixture", geometryConvention: "fixture", scope: "fixture", observationTime: "fixture" };
  const source: Pick<ReadCubeClient, "getPaper" | "getAnnotations" | "download"> = {
    getPaper: async () => paper, getAnnotations: async () => annotations,
    download: async (libraryId, paperId, selected, destination) => {
      const data = selected === sha ? bytes : supplement;
      await writeFile(destination, data, { flag: "wx", mode: 0o600 });
      return { ...await verifyDownload({ path: destination, expectedBytes: data.length, expectedSha256: selected, expectedType: selected === sha ? "pdf" : "other" }),
        libraryId, paperId, originalName: "fixture", fileType: selected === sha ? "pdf" : "csv", isPrimary: selected === sha };
    },
  };
  return { source, bytes, paper, annotations };
}
const request = (destination: string): ExportRequest => ({ libraryId: "library", paperId: "paper", destination,
  maxFileBytes: 1000000, maxTotalDownloadBytes: 2000000, maxAnnotations: 100, includeAnnotatedPdfs: true, renderStyle: RENDER_STYLE });

test("complete bundle reads back checksums and preserves names without traversal or collisions", async t => {
  const root = await mkdtemp(join(tmpdir(), "readcube-export-test-"));
  t.after(() => rm(root, { recursive: true }));
  const { source, bytes } = await fixture();
  const destination = join(root, "bundle");
  const result = await exportPaperBundle(source, request(destination));
  assert.equal(result.status, "complete");
  assert.equal(result.exportedOriginalFiles, 2);
  assert.equal(result.renderedAnnotationCount, 1);
  const manifest = JSON.parse(await readFile(join(destination, "manifest.json"), "utf8"));
  const paths = manifest.entries.map((entry: { path: string }) => entry.path);
  assert.equal(new Set(paths).size, paths.length);
  for (const entry of manifest.entries) {
    assert.ok(!entry.path.includes("../"));
    const saved = await readFile(join(destination, entry.path));
    assert.equal(hash(saved), entry.sha256);
    assert.equal(saved.length, entry.bytes);
  }
  const original = manifest.entries.find((entry: { kind: string }) => entry.kind === "original");
  assert.equal(original.originalName, "../../paper.pdf");
  assert.deepEqual(await readFile(join(destination, original.path)), Buffer.from(bytes));
  await assert.rejects(exportPaperBundle(source, request(destination)), /destination_exists/);
  assert.equal((await stat(destination)).mode & 0o777, 0o700);
  assert.equal((await stat(join(destination, "annotations.json"))).mode & 0o777, 0o600);
  assert.notEqual(exportFilename(null, "pdf", 0), exportFilename(null, "pdf", 1));
  assert.ok(exportFilename("a".repeat(200) + ".pdf", "pdf", 0).endsWith(".pdf"));
});

test("limits and truncated annotations stop before creating an export directory", async t => {
  const root = await mkdtemp(join(tmpdir(), "readcube-export-limit-"));
  t.after(() => rm(root, { recursive: true }));
  const { source, annotations } = await fixture();
  const destination = join(root, "bundle");
  await assert.rejects(exportPaperBundle(source, { ...request(destination), maxTotalDownloadBytes: 1 }), /export_exceeds_download_limit/);
  annotations.complete = false;
  await assert.rejects(exportPaperBundle(source, request(destination)), /annotation_export_would_be_truncated/);
  await assert.rejects(stat(destination), { code: "ENOENT" });
});

test("download failure and unsupported annotations leave an explicitly partial, recoverable bundle", async t => {
  const root = await mkdtemp(join(tmpdir(), "readcube-export-partial-"));
  t.after(() => rm(root, { recursive: true }));
  const { source, annotations } = await fixture();
  const originalDownload = source.download;
  let calls = 0;
  source.download = async (...args) => { if (++calls === 2) throw new ReadCubeError("permission_denied"); return originalDownload(...args); };
  const failed = await exportPaperBundle(source, request(join(root, "failed")));
  assert.equal(failed.status, "partial");
  assert.equal(failed.exportedOriginalFiles, 1);
  assert.equal(failed.problems[0]?.code, "permission_denied");
  source.download = originalDownload;
  annotations.annotations[0]!.renderer = "unknown";
  const skipped = await exportPaperBundle(source, request(join(root, "skipped")));
  assert.equal(skipped.status, "partial");
  assert.equal(skipped.annotationDataComplete, true);
  assert.equal(skipped.problems[0]?.code, "unverified_coordinate_renderer");
  const dataOnly = await exportPaperBundle(source, { ...request(join(root, "data-only")), includeAnnotatedPdfs: false });
  assert.equal(dataOnly.status, "complete");
  assert.equal(dataOnly.renderedAnnotationCount, 0);
});

test("source changes prevent a complete export claim", async t => {
  const root = await mkdtemp(join(tmpdir(), "readcube-export-change-"));
  t.after(() => rm(root, { recursive: true }));
  const { source, paper } = await fixture();
  let calls = 0;
  source.getPaper = async () => ++calls === 1 ? paper : { ...paper, article: { title: "Changed" } };
  const result = await exportPaperBundle(source, request(join(root, "bundle")));
  assert.equal(result.status, "partial");
  assert.equal(result.sourceStable, false);
  assert.equal(result.problems[0]?.code, "source_changed_during_export");
});
