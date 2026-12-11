import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test, { type TestContext } from "node:test";
import { createRequire } from "node:module";
import { degrees, PDFDocument, rgb } from "pdf-lib";
import { popplerTool } from "./poppler.js";
import { extractAnnotationContext } from "../src/annotation-context.js";
import { exportReadingPacket, exportReadingRegion } from "../src/reading.js";

// Poppler comes from PATH; a missing tool fails the test.
const pdftotextPath = popplerTool("pdftotext");
const pdftoppmPath = popplerTool("pdftoppm");
// The installed CommonJS dependency exposes its implementation as default.
const UPNG = createRequire(import.meta.url)("@pdf-lib/upng").default as typeof import("@pdf-lib/upng");
const crop = { x: 20.25, y: 30.5, width: 200.5, height: 300.25 };
const mark = { x: 47.125, y: 89.375, width: 93.625, height: 61.25 };
const anchors = [
  { x: 58, y: 100, color: [1, 0, 0] as const },
  { x: 123, y: 102, color: [0, 1, 0] as const },
  { x: 63, y: 136, color: [0, 0, 1] as const },
];
function pixels(bytes: Uint8Array) {
  const decoded = UPNG.decode(Uint8Array.from(bytes).buffer);
  return { width: decoded.width, height: decoded.height, rgba: new Uint8Array(UPNG.toRGBA8(decoded)[0]!) };
}
// Independent analytic oracle: do not reuse the implementation's geometry helpers.
function displayed(x: number, y: number, rotation: number) {
  const left = x - crop.x,
    bottom = y - crop.y;
  switch (rotation) {
    case 0:
      return [left, crop.height - bottom] as const;
    case 90:
      return [bottom, left] as const;
    case 180:
      return [crop.width - left, bottom] as const;
    case 270:
      return [crop.height - bottom, crop.width - left] as const;
    default:
      throw new Error("Explicit supported test rotation required");
  }
}
async function fixture(t: TestContext, data: Uint8Array, annotation: Record<string, unknown>) {
  const directory = await mkdtemp(join(tmpdir(), "readcube-o17-"));
  t.after(() => rm(directory, { recursive: true }));
  const sha256 = createHash("sha256").update(data).digest("hex"),
    path = join(directory, "source.pdf");
  await writeFile(path, data, { flag: "wx", mode: 0o600 });
  const paper = {
    id: "paper",
    collection_id: "library",
    deleted: false,
    article: { title: "Isolated O17 fixture" },
    user_data: { notes: null },
    files: [{ sha256, size: data.length, file_type: "pdf" }],
  };
  const annotations = [
    {
      id: "mark",
      item_id: "library:paper",
      sha256,
      fileInCurrentRecord: true,
      renderer: "html5",
      page_start: 0,
      page_end: 0,
      ...annotation,
    },
  ];
  const source = {
    sessionGeneration: 1,
    async getPaper() {
      return structuredClone(paper);
    },
    async getAnnotations() {
      return {
        libraryId: "library",
        paperId: "paper",
        fileSha256: sha256,
        annotations: structuredClone(annotations),
        matchingCount: 1,
        complete: true,
      };
    },
    async download(_library: string, _paper: string, _hash: string, destination: string) {
      await writeFile(destination, data, { flag: "wx", mode: 0o600 });
      return { passedAvailableChecks: true };
    },
  };
  const input = {
    libraryId: "library",
    paperId: "paper",
    fileSha256: sha256,
    path,
    pdftotextPath,
    maxFileBytes: 1000000,
    maxPages: 1,
    maxTextBytes: 100000,
    maxWords: 1000,
    maxAnnotations: 10,
    maxOutputBytes: 1000000,
    maxContextChars: 1000,
    geometryTolerancePt: 0.1,
    regionPaddingPt: 0,
  };
  return { directory, path, source, input, sha256 };
}
// Explicit opt-in evidence export. Normal tests clean their own temporary directories.
async function retain(path: string, name: string) {
  const target = process.env.READCUBE_O17_ARTIFACT_DIR;
  if (target === undefined) return;
  assert.ok(isAbsolute(target), "Artifact directory must be explicitly absolute");
  await mkdir(target, { recursive: true, mode: 0o700 });
  await copyFile(path, join(target, name), constants.COPYFILE_EXCL);
}

// 150 DPI gives a non-integer pixel scale, the harder case for crop rounding.
for (const rotation of [0, 90, 180, 270])
  for (const dpi of [150]) {
    test(`O17 fractional annotation context to meaningful pixels: rotation ${rotation}, DPI ${dpi}`, async (t) => {
      const doc = await PDFDocument.create(),
        page = doc.addPage([300, 400]);
      page.setCropBox(crop.x, crop.y, crop.width, crop.height);
      page.setRotation(degrees(rotation));
      for (const anchor of anchors)
        page.drawRectangle({
          x: anchor.x - 4,
          y: anchor.y - 4,
          width: 8,
          height: 8,
          color: rgb(anchor.color[0], anchor.color[1], anchor.color[2]),
        });
      // A distant magenta distractor makes a misplaced crop observably wrong.
      page.drawRectangle({ x: 175, y: 240, width: 20, height: 20, color: rgb(1, 0, 1) });
      const f = await fixture(t, await doc.save(), {
        type: "freehand",
        paths: [
          [
            [mark.x, mark.y],
            [mark.x + mark.width, mark.y],
            [mark.x + mark.width, mark.y + mark.height],
            [mark.x, mark.y + mark.height],
            [mark.x, mark.y],
          ],
        ],
      });
      const context = await extractAnnotationContext(f.source as never, f.input),
        selected = context.annotations[0]!;
      assert.equal(selected.status, "region-only");
      assert.equal(selected.selectedText, null);
      assert.equal(selected.physicalPage, 1);
      assert.equal(context.libraryWritten, false);
      const points = selected.region!.renderedRectPoints;
      const corners = [
        displayed(mark.x, mark.y, rotation),
        displayed(mark.x + mark.width, mark.y + mark.height, rotation),
      ];
      assert.deepEqual(points, {
        x: Math.min(...corners.map((p) => p[0])),
        y: Math.min(...corners.map((p) => p[1])),
        width: rotation % 180 ? mark.height : mark.width,
        height: rotation % 180 ? mark.width : mark.height,
      });
      const scale = dpi / 72;
      const x = Math.max(0, Math.floor(points.x * scale)),
        y = Math.max(0, Math.floor(points.y * scale));
      const right = Math.min(
        Math.ceil(selected.region!.renderedPageWidthPoints * scale),
        Math.ceil((points.x + points.width) * scale),
      );
      const bottom = Math.min(
        Math.ceil(selected.region!.renderedPageHeightPoints * scale),
        Math.ceil((points.y + points.height) * scale),
      );
      const region = { x, y, width: right - x, height: bottom - y };
      const result = await exportReadingRegion(f.source as never, {
        libraryId: "library",
        paperId: "paper",
        fileSha256: f.sha256,
        page: selected.physicalPage!,
        dpi,
        region,
        destination: join(f.directory, "region"),
        pdftoppmPath,
        maxFileBytes: 1000000,
        maxRenderPixels: 1000000,
        maxOutputBytes: 1000000,
      });
      const image = pixels(await readFile(result.path));
      assert.equal(image.width, region.width);
      assert.equal(image.height, region.height);
      for (const anchor of anchors) {
        const position = displayed(anchor.x, anchor.y, rotation);
        const px = Math.floor(position[0] * scale) - x,
          py = Math.floor(position[1] * scale) - y;
        // A 3x3 interior patch proves identity and orientation, not merely dimensions.
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const offset = ((py + dy) * image.width + px + dx) * 4;
            assert.deepEqual([...image.rgba.subarray(offset, offset + 4)], [...anchor.color.map((v) => v * 255), 255]);
          }
      }
      let magenta = 0;
      for (let i = 0; i < image.rgba.length; i += 4)
        if (image.rgba[i]! > 240 && image.rgba[i + 1]! < 15 && image.rgba[i + 2]! > 240) magenta++;
      assert.equal(magenta, 0, "Distant content must not leak into the selected mark");
      assert.equal(result.libraryWritten, false);
      assert.equal(result.sourceStable, true);
      await retain(result.path, `rotation-${rotation}-dpi-${dpi}.png`);
    });
  }

test("O17 real raster-only page renders content but never claims extracted annotation text or OCR", async (t) => {
  // Rasterize visible text first; embed ONLY that raster in the final PDF.
  const original = await PDFDocument.create();
  original.addPage([300, 400]).drawText("SCAN ONLY 731", { x: 30, y: 200, size: 22 });
  const text = await fixture(t, await original.save(), {
    type: "highlight",
    rects: [[30, 195, 240, 30]],
    text: "SCAN ONLY 731",
  });
  const rendered = await exportReadingRegion(text.source as never, {
    libraryId: "library",
    paperId: "paper",
    fileSha256: text.sha256,
    page: 1,
    dpi: 144,
    region: null,
    destination: join(text.directory, "raster"),
    pdftoppmPath,
    maxFileBytes: 1000000,
    maxRenderPixels: 1000000,
    maxOutputBytes: 1000000,
  });
  const doc = await PDFDocument.create(),
    raster = await doc.embedPng(await readFile(rendered.path));
  doc.addPage([300, 400]).drawImage(raster, { x: 0, y: 0, width: 300, height: 400 });
  const f = await fixture(t, await doc.save(), {
    type: "highlight",
    rects: [[30, 195, 240, 30]],
    text: "SCAN ONLY 731",
  });
  const context = await extractAnnotationContext(f.source as never, f.input),
    selected = context.annotations[0]!;
  assert.equal(context.complete, false);
  assert.equal(selected.reason, "page_has_no_extractable_text_ocr_unavailable");
  assert.equal(selected.selectedText, null);
  assert.equal(selected.selectedWordCandidateText, null);
  assert.equal(selected.storedSelectedText, "SCAN ONLY 731");
  assert.deepEqual(selected.segments, []);
  const packet = await exportReadingPacket(f.source as never, {
    libraryId: "library",
    papers: [{ paperId: "paper", fileSha256: f.sha256 }],
    destination: join(f.directory, "packet"),
    pdftotextPath,
    maxFileBytes: 1000000,
    maxTotalDownloadBytes: 1000000,
    maxPagesPerFile: 1,
    maxTextBytesPerFile: 100000,
  });
  assert.equal(packet.complete, false);
  assert.deepEqual(packet.papers[0]!.textlessPages, [1]);
  assert.equal(packet.papers[0]!.reason, "reading_textless_pages_ocr_unavailable");
  const proof = await exportReadingRegion(f.source as never, {
    libraryId: "library",
    paperId: "paper",
    fileSha256: f.sha256,
    page: 1,
    dpi: 144,
    region: null,
    destination: join(f.directory, "proof"),
    pdftoppmPath,
    maxFileBytes: 1000000,
    maxRenderPixels: 1000000,
    maxOutputBytes: 1000000,
  });
  const visible = pixels(await readFile(proof.path));
  let dark = 0;
  for (let i = 0; i < visible.rgba.length; i += 4) if (visible.rgba[i]! < 50) dark++;
  assert.ok(dark > 1000, "Raster-only page contains visible text pixels, not a blank vector page");
  await retain(proof.path, "image-only-visible-text.png");
  await retain(f.path, "image-only-source.pdf");
});
