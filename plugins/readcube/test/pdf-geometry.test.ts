import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { test } from "node:test";
import { PDFDocument, StandardFonts, degrees } from "pdf-lib";
import { pdfRectToRendered, readPdfLayout } from "../src/pdf-geometry.js";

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
