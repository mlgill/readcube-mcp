import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { test } from "node:test";
import { PDFDocument, StandardFonts, degrees } from "pdf-lib";
import { pdfPageGeometry, pdfRectToRendered, readPdfLayout, parsePdfLayout } from "../src/pdf-geometry.js";

test("native rectangles map to displayed rotated CropBox without double transform", () => {
  const media = { x: 0, y: 0, width: 600, height: 800 }, crop = { x: 30, y: 40, width: 500, height: 700 }, rect = { x: 50, y: 100, width: 60, height: 20 };
  for (const [angle, expected] of [[0, { x: 20, y: 620, width: 60, height: 20 }], [90, { x: 60, y: 20, width: 20, height: 60 }], [180, { x: 420, y: 60, width: 60, height: 20 }], [270, { x: 620, y: 420, width: 20, height: 60 }]] as const) assert.deepEqual(pdfRectToRendered(pdfPageGeometry(1, media, crop, angle), rect), expected);
  assert.throws(() => pdfPageGeometry(1, media, crop, 45)); assert.throws(() => pdfPageGeometry(1, media, { ...crop, width: 1000 }, 0));
});

test("layout parser bounds pages/words and rejects malformed or inconsistent geometry", () => {
  const geometry = pdfPageGeometry(1, { x: 0, y: 0, width: 100, height: 100 }, { x: 0, y: 0, width: 100, height: 100 }, 0);
  const xml = '<page width="100" height="100"><flow><block xMin="1" yMin="2" xMax="30" yMax="12"><line><word xMin="1" yMin="2" xMax="30" yMax="12">A &amp; B</word></line></block></flow></page>';
  assert.equal(parsePdfLayout(xml, [geometry], 1)[0]!.blocks[0]!.words[0]!.text, "A & B");
  assert.throws(() => parsePdfLayout(xml, [geometry], 0), /word_budget/); assert.throws(() => parsePdfLayout(xml.replace('width="100"', 'width="200"'), [geometry], 1), /geometry_mismatch/);
});

test("actual Poppler bounds agree with native text across all right-angle rotations and crops", async t => {
  const binary = "/opt/homebrew/bin/pdftotext"; try { await access(binary); } catch { t.skip("Explicit Poppler executable absent; no install attempted"); return; }
  for (const angle of [0, 90, 180, 270]) {
    const pdf = await PDFDocument.create(); const font = await pdf.embedFont(StandardFonts.Helvetica); const page = pdf.addPage([600, 800]); page.setCropBox(30, 40, 500, 700); page.setRotation(degrees(angle)); page.drawText("Evidence", { x: 50, y: 100, size: 12, font });
    const layout = await readPdfLayout(await pdf.save(), { pdftotextPath: binary, maxPages: 1, maxTextBytes: 100000, maxWords: 100 });
    const word = layout.pages[0]!.blocks.flatMap(block => block.words)[0]!;
    const native = { x: 50, y: 100 - 2.484, width: font.widthOfTextAtSize("Evidence", 12), height: 11.1 };
    const transformed = pdfRectToRendered(layout.pages[0]!.geometry, native);
    assert.ok(Math.abs(word.x - transformed.x) < 0.05, `rotation ${angle} x ${word.x} vs ${transformed.x}`); assert.ok(Math.abs(word.y - transformed.y) < 0.05, `rotation ${angle} y ${word.y} vs ${transformed.y}`);
    assert.ok(Math.abs(word.width - transformed.width) < 0.05); assert.ok(Math.abs(word.height - transformed.height) < 0.05); assert.equal(word.text, "Evidence");
  }
});
test("actual two-column layout and blank/scanned-like page remain separate block/no-text evidence", async t => {
  const binary = "/opt/homebrew/bin/pdftotext"; try { await access(binary); } catch { t.skip("Explicit Poppler executable absent; no install attempted"); return; }
  const pdf = await PDFDocument.create(); const font = await pdf.embedFont(StandardFonts.Helvetica); const page = pdf.addPage([600, 800]);
  page.drawText("Left column selected words.", { x: 30, y: 700, size: 12, font }); page.drawText("Right unrelated paragraph.", { x: 330, y: 700, size: 12, font }); pdf.addPage([600, 800]);
  const result = await readPdfLayout(await pdf.save(), { pdftotextPath: binary, maxPages: 2, maxTextBytes: 100000, maxWords: 100 });
  assert.equal(result.pages[0]!.blocks.length, 2); assert.ok(result.pages[0]!.blocks.every(block => !(block.words.some(word => word.text === "Left") && block.words.some(word => word.text === "Right")))); assert.equal(result.pages[1]!.wordCount, 0); assert.equal(result.pages[1]!.blocks.length, 0);
});
