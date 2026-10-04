import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFArray, PDFDict, PDFName, PDFNumber, degrees } from "pdf-lib";
import { renderAnnotations, RENDER_STYLE } from "../src/render.js";
import type { ReadCubeClient } from "../src/readcube.js";

type Annotation = Awaited<ReturnType<ReadCubeClient["getAnnotations"]>>["annotations"][number];
const base: Annotation = { id: "highlight", item_id: "library:paper", type: "highlight", renderer: "html5",
  page_start: 0, page_end: 0, rects: [[40, 60, 100, 20], [40, 90, 70, 20]], fileInCurrentRecord: true };
const marks: Annotation[] = [base,
  { ...base, id: "ink", type: "freehand", renderer: "pspdfios", paths: [[[40, 60], [100, 110]], [[80, 80], [90, 90]]] },
  { ...base, id: "note", type: "note", position: [160, 180] },
];

test("pdfjs highlights retain bottom-left PDF rectangles and zero-based pages", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([300, 500]);
  const page = doc.addPage([300, 500]);
  page.drawText("Synthetic line one", { x: 40, y: 80, size: 12 });
  page.drawText("Synthetic line two", { x: 40, y: 65, size: 12 });
  const mark: Annotation = { ...base, renderer: "pdfjs", page_start: 1, page_end: 1,
    rects: [[40, 77, 100, 16], [40, 62, 100, 16]] };
  const result = await renderAnnotations(await doc.save(), [mark], RENDER_STYLE);
  assert.deepEqual(result.rendered, ["highlight"]);
  assert.deepEqual(result.skipped, []);
  const reread = await PDFDocument.load(result.bytes);
  assert.equal(reread.getPage(0).node.Annots(), undefined);
  const native = reread.context.lookup(reread.getPage(1).node.Annots()!.asArray()[0]!, PDFDict);
  assert.deepEqual(numbers(native, "Rect"), [40, 62, 140, 93]);
  assert.deepEqual(numbers(native, "QuadPoints"), [40, 93, 140, 93, 40, 77, 140, 77, 40, 78, 140, 78, 40, 62, 140, 62]);
});

test("pdfjs markup evidence does not relax unknown ink/note or geometry validation", async () => {
  const result = await renderAnnotations(await fixture(0, false), [
    { ...marks[1]!, renderer: "pdfjs" }, { ...marks[2]!, renderer: "pdfjs" },
    { ...base, id: "outside", renderer: "pdfjs", rects: [[500, 80, 10, 16]] },
    { ...base, id: "multipage", renderer: "pdfjs", page_end: 1 },
  ], RENDER_STYLE);
  assert.deepEqual(result.rendered, []);
  assert.deepEqual(result.skipped.map(mark => mark.reason), ["unverified_coordinate_renderer", "unverified_coordinate_renderer", "missing_or_out_of_bounds_rectangles", "multi_page_geometry_unsupported"]);
});
test("published pdfjs underline rectangles render a normalized red native underline without changing bounds", async () => {
  const result = await renderAnnotations(await fixture(0, false), [{ ...base, id: "underline", type: "underline", renderer: "pdfjs" }], RENDER_STYLE);
  assert.deepEqual(result.rendered, ["underline"]); assert.deepEqual(result.skipped, []);
  const doc = await PDFDocument.load(result.bytes); const mark = doc.context.lookup(doc.getPage(0).node.Annots()!.asArray()[0]!, PDFDict);
  assert.equal(mark.lookup(PDFName.of("Subtype"), PDFName).asString(), "/Underline"); assert.deepEqual(numbers(mark, "C"), [1, 0, 0]); assert.deepEqual(numbers(mark, "Rect"), [40, 60, 140, 110]);
});
function numbers(dict: PDFDict, key: string): number[] {
  return dict.lookup(PDFName.of(key), PDFArray).asArray().map(value => (value as PDFNumber).asNumber());
}
async function fixture(rotation: number, crop: boolean) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 400]);
  page.setRotation(degrees(rotation));
  if (crop) page.setCropBox(25, 50, 240, 300);
  page.drawText("Coordinate reference", { x: 40, y: 60, size: 12 });
  return doc.save({ useObjectStreams: false });
}

for (const rotation of [0, 90, 180, 270, -90, 450]) for (const cropped of [false, true]) {
  test(`native geometry remains in PDF user space at rotation ${rotation}, crop ${cropped}`, async () => {
    const source = await fixture(rotation, cropped);
    const copy = source.slice();
    const result = await renderAnnotations(source, marks, RENDER_STYLE);
    assert.deepEqual(source, copy);
    assert.deepEqual(result.rendered, ["highlight", "ink", "note"]);
    assert.deepEqual(result.skipped, []);
    const reread = await PDFDocument.load(result.bytes);
    const page = reread.getPage(0);
    assert.equal(page.getRotation().angle, rotation);
    assert.deepEqual(page.getMediaBox(), { x: 0, y: 0, width: 300, height: 400 });
    assert.deepEqual(page.getCropBox(), cropped ? { x: 25, y: 50, width: 240, height: 300 } : page.getMediaBox());
    const dicts = page.node.Annots()!.asArray().map(ref => reread.context.lookup(ref, PDFDict));
    assert.deepEqual(numbers(dicts[0]!, "Rect"), [40, 60, 140, 110]);
    assert.deepEqual(numbers(dicts[0]!, "QuadPoints"), [40, 80, 140, 80, 40, 60, 140, 60, 40, 110, 110, 110, 40, 90, 110, 90]);
    const ink = dicts[1]!.lookup(PDFName.of("InkList"), PDFArray);
    assert.deepEqual(ink.asArray().map(path => (path as PDFArray).asArray().map(n => (n as PDFNumber).asNumber())), [[40, 60, 100, 110], [80, 80, 90, 90]]);
    assert.deepEqual(numbers(dicts[2]!, "Rect"), [160, 180, 178, 198]);
  });
}

test("crop boundaries clip display without translating or discarding partial marks", async () => {
  const result = await renderAnnotations(await fixture(90, true), [
    { ...base, rects: [[10, 45, 50, 20]] },
    { ...marks[1]!, paths: [[[10, 45], [100, 110]]] },
    { ...marks[2]!, position: [260, 340] },
  ], RENDER_STYLE);
  assert.deepEqual(result.rendered, ["highlight", "ink", "note"]);
  const doc = await PDFDocument.load(result.bytes);
  const dicts = doc.getPage(0).node.Annots()!.asArray().map(ref => doc.context.lookup(ref, PDFDict));
  assert.deepEqual(numbers(dicts[0]!, "Rect"), [10, 45, 60, 65]);
  assert.deepEqual(numbers(dicts[2]!, "Rect"), [260, 340, 278, 358]);
});

test("inherited rotation and crop remain inherited and native marks are not duplicated", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 400]);
  const parent = page.node.Parent()!;
  parent.set(PDFName.of("Rotate"), PDFNumber.of(270));
  parent.set(PDFName.of("CropBox"), doc.context.obj([25, 50, 265, 350]));
  page.node.delete(PDFName.of("Rotate"));
  const first = await renderAnnotations(await doc.save(), marks, RENDER_STYLE);
  const repeated = await renderAnnotations(first.bytes, marks, RENDER_STYLE);
  assert.deepEqual(repeated.skipped.map(mark => mark.reason), Array(3).fill("already_present_in_source"));
  const reread = await PDFDocument.load(repeated.bytes);
  assert.equal(reread.getPage(0).getRotation().angle, 270);
  assert.equal(reread.getPage(0).node.has(PDFName.of("Rotate")), false);
  assert.equal(reread.getPage(0).node.has(PDFName.of("CropBox")), false);
  assert.equal(reread.getPage(0).node.Annots()!.size(), 3);
});

test("offset media origins and invalid page dictionaries remain explicit skips", async () => {
  for (const [key, value, reason] of [
    ["MediaBox", [10, 20, 310, 420], "offset_media_box_unverified"],
    ["MediaBox", [0, 0, 0, 400], "invalid_page_boxes"],
    ["CropBox", [500, 500, 600, 600], "invalid_page_boxes"],
    ["CropBox", [50, 50, 25, 25], "invalid_page_boxes"],
    ["Rotate", 45, "invalid_page_rotation"],
  ] as const) {
    const doc = await PDFDocument.create();
    const page = doc.addPage([300, 400]);
    page.node.set(PDFName.of(key), typeof value === "number" ? PDFNumber.of(value) : doc.context.obj([...value]));
    const result = await renderAnnotations(await doc.save(), marks, RENDER_STYLE);
    assert.deepEqual(result.rendered, []);
    assert.deepEqual(result.skipped.map(mark => mark.reason), Array(3).fill(reason));
  }
});

test("finite media bounds apply after cropping and zero-area notes are rejected", async () => {
  const annotations: Annotation[] = [
    { ...base, id: "outside", rects: [[299, 50, 10, 10]] },
    { ...base, id: "nan", rects: [[NaN, 50, 10, 10]] },
    { ...marks[1]!, id: "infinite", paths: [[[50, 50], [Infinity, 60]]] },
    { ...marks[2]!, id: "edge", position: [300, 50] },
    { ...base, id: "fractional-page", page_start: 0.5 },
  ];
  const result = await renderAnnotations(await fixture(90, true), annotations, RENDER_STYLE);
  assert.deepEqual(result.rendered, []);
  assert.deepEqual(result.skipped.map(mark => mark.reason), ["missing_or_out_of_bounds_rectangles", "missing_or_out_of_bounds_rectangles", "missing_or_out_of_bounds_paths", "degenerate_note_rectangle", "missing_or_invalid_page"]);
});
