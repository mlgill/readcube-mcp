import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { contextForAnnotation, extractAnnotationContext } from "../src/annotation-context.js";
import { pdfPageGeometry, type PdfLayoutPage } from "../src/pdf-geometry.js";

const geometry = pdfPageGeometry(1, { x: 0, y: 0, width: 600, height: 800 }, { x: 0, y: 0, width: 600, height: 800 }, 0);
const settings = { maxContextChars: 1000, geometryTolerancePt: 0.1, regionPaddingPt: 2 };
const word = (text: string, x: number, index: number) => ({ text, x, y: 100, width: 40, height: 10, index, lineIndex: 0 });
const page: PdfLayoutPage = { geometry, wordCount: 6, blocks: [
  { id: "1:left", x: 10, y: 100, width: 140, height: 10, words: [word("Prior.", 10, 0), word("Selected", 60, 1), word("phrase.", 110, 2)] },
  { id: "1:right", x: 300, y: 100, width: 140, height: 10, words: [word("Unrelated", 300, 0), word("other", 350, 1), word("column.", 400, 2)] },
] };
function annotation(overrides: Record<string, unknown>) { return { id: "annotation", item_id: "library:paper", type: "highlight", sha256: "a".repeat(64), renderer: "html5", page_start: 0, page_end: 0, rects: [[60, 690, 90, 10]], text: "Selected phrase.", note: "My note", fileInCurrentRecord: true, ...overrides } as Parameters<typeof contextForAnnotation>[0]; }

test("selected words, stored quote, note, sentence and column-local block context remain separate", () => {
  const result = contextForAnnotation(annotation({}), page, settings);
  assert.equal(result.status, "matched-whole-words"); assert.equal(result.selectedText, "Selected phrase."); assert.equal(result.storedSelectedText, "Selected phrase."); assert.equal(result.note, "My note"); assert.equal(result.storedQuoteMatchesPdfCandidate, true);
  assert.equal(result.segments[0]!.context.paragraph, "Prior. Selected phrase."); assert.deepEqual(result.segments[0]!.context.sentences.map(sentence => sentence.text), ["Selected phrase."]);
  assert.doesNotMatch(JSON.stringify(result.segments), /Unrelated|other column/); assert.equal(result.region!.cropExported, false); assert.equal(result.physicalPage, 1);
});

test("partial-word geometry and cached quote mismatches never establish exact character selection", () => {
  const partial = contextForAnnotation(annotation({ rects: [[70, 690, 30, 10]], text: "lected" }), page, settings);
  assert.equal(partial.status, "uncertain"); assert.equal(partial.selectedText, null); assert.equal(partial.selectedWordCandidateText, "Selected"); assert.equal(partial.storedSelectedText, "lected");
  const mismatch = contextForAnnotation(annotation({ text: "Different quotation" }), page, settings); assert.equal(mismatch.status, "uncertain"); assert.equal(mismatch.storedQuoteMatchesPdfCandidate, false); assert.equal(mismatch.selectedText, "Selected phrase.");
});
test("font-height differences do not discard whole words or select adjacent-line ascent overlap", () => {
  const neighbor = { ...word("Neighbor", 60, 0), y: 110.5 };
  const rows = { ...page, blocks: [...page.blocks, { id: "1:neighbor", x: 60, y: 110.5, width: 40, height: 10, words: [neighbor] }], wordCount: 7 };
  const result = contextForAnnotation(annotation({ rects: [[60, 688.5, 90, 8]] }), rows, settings);
  assert.equal(result.selectedText, "Selected phrase."); assert.equal(result.segments.length, 1); assert.doesNotMatch(JSON.stringify(result.segments), /Neighbor/);
});
test("rotated word advance axis preserves partial-character uncertainty at 90 and270 degrees", () => {
  for (const rotation of [90, 270]) {
    const rotatedGeometry = pdfPageGeometry(1, geometry.mediaBox, geometry.cropBox, rotation);
    const bounds = rotation === 90 ? { x: 690, y: 60, width: 10, height: 40 } : { x: 100, y: 500, width: 10, height: 40 };
    const rotated = { geometry: rotatedGeometry, wordCount: 1, blocks: [{ ...bounds, id: "rotated", words: [{ ...bounds, text: "Selected", index: 0, lineIndex: 0 }] }] };
    assert.equal(contextForAnnotation(annotation({ text: "Selected", rects: [[60, 690, 40, 10]] }), rotated, settings).selectedText, "Selected");
    assert.equal(contextForAnnotation(annotation({ text: "lected", rects: [[70, 690, 30, 10]] }), rotated, settings).selectedText, null);
  }
});
test("independently vertical long-word bounds cannot claim a middle-of-word slice as selected whole text", () => {
  const vertical = { ...word("Vertical", 60, 0), y: 100, width: 10, height: 80 };
  const verticalPage = { ...page, wordCount: 1, blocks: [{ id: "vertical", x: 60, y: 100, width: 10, height: 80, words: [vertical] }] };
  assert.equal(contextForAnnotation(annotation({ rects: [[60, 650, 10, 20]], text: "rtic" }), verticalPage, settings).selectedText, null);
});
test("published underline sync rectangles select the same PDF words, not only the drawn one-point edge", () => {
  const result = contextForAnnotation(annotation({ type: "underline", renderer: "pdfjs" }), page, settings);
  assert.equal(result.status, "matched-whole-words"); assert.equal(result.selectedText, "Selected phrase.");
  assert.equal(contextForAnnotation(annotation({ type: "underline", renderer: "pdfjs", rects: [[60, 690, 90, 1]] }), page, settings).selectedText, null);
});

test("freehand/circle remains region evidence even over text, while note text is never selected text", () => {
  const result = contextForAnnotation(annotation({ type: "freehand", paths: [[[60, 690], [150, 690], [150, 700], [60, 700], [60, 690]]] }), page, settings);
  assert.equal(result.status, "region-only"); assert.equal(result.selectedText, null); assert.equal(result.selectedWordCandidateText, null); assert.match(result.region!.intent, /figure or table/);
  const note = contextForAnnotation(annotation({ type: "note", position: [70, 690] }), page, settings); assert.equal(note.status, "note-only"); assert.equal(note.storedSelectedText, null); assert.equal(note.note, "My note");
});

test("unknown renderer, multi-page, crop clipping and scanned/no-text pages remain explicit", () => {
  assert.equal(contextForAnnotation(annotation({ renderer: "unknown" }), page, settings).status, "uncertain");
  assert.equal(contextForAnnotation(annotation({ page_end: 1 }), page, settings).status, "uncertain");
  assert.equal(contextForAnnotation(annotation({}), undefined, settings).status, "unavailable");
  assert.equal(contextForAnnotation(annotation({}), { ...page, wordCount: 0, blocks: [] }, settings).reason, "page_has_no_extractable_text_ocr_unavailable");
  const cropped = { ...page, geometry: pdfPageGeometry(1, geometry.mediaBox, { x: 200, y: 0, width: 400, height: 800 }, 0) };
  assert.equal(contextForAnnotation(annotation({}), cropped, settings).reason, "annotation_geometry_outside_visible_crop_box");
});

test("context budgets are visible and do not concatenate selected separate columns", () => {
  const result = contextForAnnotation(annotation({ rects: [[60, 690, 90, 10], [300, 690, 140, 10]], text: null }), page, { ...settings, maxContextChars: 8 });
  assert.equal(result.segments.length, 2); assert.equal(result.selectedText, "Selected phrase.\n\nUnrelated other column."); assert.equal(result.segments[0]!.context.paragraphTruncated, true); assert.ok(result.segments.every(segment => segment.context.paragraph.length <= 8));
});

test("current context verifies file/annotation identities twice and fails changed sources without library writes", async t => {
  const binary = "/opt/homebrew/bin/pdftotext"; try { await access(binary); } catch { t.skip("Explicit installed Poppler absent; no install attempted"); return; }
  const directory = await mkdtemp(join(tmpdir(), "readcube-annotation-test-"));
  try {
    const doc = await PDFDocument.create(); const font = await doc.embedFont(StandardFonts.Helvetica); doc.addPage([600, 800]).drawText("Selected phrase.", { x: 60, y: 690, size: 12, font }); const bytes = await doc.save(), hash = createHash("sha256").update(bytes).digest("hex"), path = join(directory, "source.pdf"); await writeFile(path, bytes);
    const paper = { id: "paper", collection_id: "library", deleted: false, article: { title: "Synthetic" }, files: [{ sha256: hash, size: bytes.length, file_type: "PDF" }] };
    const annotations = [annotation({ sha256: hash, rects: [[60, 687.516, 90.048, 11.1]] })];
    let annotationCalls = 0, changed = false;
    const source = { sessionGeneration: 1, async getPaper() { return structuredClone(paper); }, async getAnnotations() { annotationCalls++; return { libraryId: "library", paperId: "paper", fileSha256: hash, annotations: structuredClone(changed && annotationCalls % 2 === 0 ? annotations.map(row => ({ ...row, note: "Changed" })) : annotations), matchingCount: 1, complete: true }; } } as unknown as Parameters<typeof extractAnnotationContext>[0];
    const input = { libraryId: "library", paperId: "paper", fileSha256: hash, path, pdftotextPath: binary, maxFileBytes: 100000, maxPages: 1, maxTextBytes: 100000, maxWords: 1000, maxAnnotations: 10, maxOutputBytes: 100000, ...settings };
    const result = await extractAnnotationContext(source, input); assert.equal(result.complete, true, JSON.stringify(result.annotations)); assert.equal(result.annotations[0]!.selectedText, "Selected phrase."); assert.equal(result.libraryWritten, false); assert.equal(annotationCalls, 2);
    await assert.rejects(extractAnnotationContext(source, { ...input, maxOutputBytes: 1 }), /annotation_context_output_budget_exceeded/);
    changed = true; await assert.rejects(extractAnnotationContext(source, input), /annotation_context_source_changed/);
    changed = false; await assert.rejects(extractAnnotationContext(source, { ...input, fileSha256: "0".repeat(64) }), /current_pdf_identity/);
    const link = join(directory, "link.pdf"); await symlink(path, link); await assert.rejects(extractAnnotationContext(source, { ...input, path: link }), /annotation_pdf_unreadable/);
    await writeFile(path, Buffer.from("changed")); await assert.rejects(extractAnnotationContext(source, input), /local_file_identity_mismatch/);
  } finally { await rm(directory, { recursive: true }); }
});
