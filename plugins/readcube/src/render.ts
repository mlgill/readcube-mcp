import { PDFDocument, PDFHexString, PDFName, PDFDict } from "pdf-lib";
import { ReadCubeError, type ReadCubeClient } from "./readcube.js";

type Annotation = Awaited<ReturnType<ReadCubeClient["getAnnotations"]>>["annotations"][number];
export const RENDER_STYLE = "normalized-yellow-highlights-red-ink" as const;

/** PDF-space coordinates only; originals are never modified. Unknown geometry
 * is reported rather than converted heuristically. Colors are explicitly
 * normalized, not presented as an exact ReadCube visual facsimile. */
export async function renderAnnotations(source: Uint8Array, annotations: Annotation[], style: typeof RENDER_STYLE) {
  if (style !== RENDER_STYLE) throw new ReadCubeError("unsupported_render_style");
  const doc = await PDFDocument.load(source, { updateMetadata: false });
  const pages = doc.getPages();
  const skipped: Array<{ id: string; reason: string }> = [];
  const rendered: string[] = [];
  for (const annotation of annotations) {
    const skip = (reason: string) => {
      skipped.push({ id: annotation.id, reason });
    };
    // The published viewer uses the same sync rectangles for highlights and
    // underlines; underline display draws only their bottom edge. This does
    // not establish arbitrary pdfjs ink geometry or source-exact colors.
    const verifiedPdfjsMarkup =
      annotation.renderer === "pdfjs" && (annotation.type === "highlight" || annotation.type === "underline");
    if (annotation.renderer !== "html5" && annotation.renderer !== "pspdfios" && !verifiedPdfjsMarkup) {
      skip("unverified_coordinate_renderer");
      continue;
    }
    if (annotation.page_start == null || !Number.isInteger(annotation.page_start) || !pages[annotation.page_start]) {
      skip("missing_or_invalid_page");
      continue;
    }
    if (annotation.page_end != null && annotation.page_end !== annotation.page_start) {
      skip("multi_page_geometry_unsupported");
      continue;
    }
    const page = pages[annotation.page_start]!;
    // Native annotation dictionaries use default PDF user space. /Rotate and
    // /CropBox affect display, not the stored coordinates: transforming again
    // would rotate or translate marks away from the page content.
    const rotation = page.getRotation().angle;
    if (!Number.isFinite(rotation) || rotation % 90 !== 0) {
      skip("invalid_page_rotation");
      continue;
    }
    const box = page.getMediaBox();
    const crop = page.getCropBox();
    const validBox = (value: typeof box) =>
      Object.values(value).every(Number.isFinite) && value.width > 0 && value.height > 0;
    if (
      !validBox(box) ||
      !validBox(crop) ||
      Math.min(box.x + box.width, crop.x + crop.width) <= Math.max(box.x, crop.x) ||
      Math.min(box.y + box.height, crop.y + crop.height) <= Math.max(box.y, crop.y)
    ) {
      skip("invalid_page_boxes");
      continue;
    }
    // ReadCube source geometry has only been established on zero-origin media
    // boxes. A crop alone does not change that origin; an offset media box may.
    if (box.x !== 0 || box.y !== 0) {
      skip("offset_media_box_unverified");
      continue;
    }
    const inBounds = (x: number, y: number) =>
      Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x <= box.width && y <= box.height;
    const contents = [annotation.text, annotation.note]
      .filter((text): text is string => typeof text === "string" && text.length > 0)
      .join("\n\n");
    const base = {
      Type: "Annot",
      P: page.ref,
      F: 4,
      NM: PDFHexString.fromText(`readcube:${annotation.id}`),
      Contents: PDFHexString.fromText(contents),
      T: PDFHexString.fromText("ReadCube export"),
    };
    let native: PDFDict;
    if (annotation.type === "highlight" || annotation.type === "underline") {
      const rects = annotation.rects;
      if (
        !rects?.length ||
        rects.some(([x, y, w, h]) => w <= 0 || h <= 0 || !inBounds(x, y) || !inBounds(x + w, y + h))
      ) {
        skip("missing_or_out_of_bounds_rectangles");
        continue;
      }
      const xs = rects.flatMap(([x, , w]) => [x, x + w]);
      const ys = rects.flatMap(([, y, , h]) => [y, y + h]);
      native = doc.context.obj({
        ...base,
        Subtype: annotation.type === "underline" ? "Underline" : "Highlight",
        C: annotation.type === "underline" ? [1, 0, 0] : [1, 1, 0],
        CA: annotation.type === "underline" ? 1 : 0.3,
        Rect: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
        QuadPoints: rects.flatMap(([x, y, w, h]) => [x, y + h, x + w, y + h, x, y, x + w, y]),
      });
    } else if (annotation.type === "freehand") {
      const paths = annotation.paths;
      if (!paths?.length || paths.some((path) => path.length < 2 || path.some(([x, y]) => !inBounds(x, y)))) {
        skip("missing_or_out_of_bounds_paths");
        continue;
      }
      const xs = paths.flatMap((path) => path.map(([x]) => x));
      const ys = paths.flatMap((path) => path.map(([, y]) => y));
      native = doc.context.obj({
        ...base,
        Subtype: "Ink",
        C: [1, 0, 0],
        CA: 1,
        Rect: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
        InkList: paths.map((path) => path.flat()),
        BS: { W: 2, S: "S" },
        Border: [0, 0, 2],
      });
    } else if (annotation.type === "note") {
      if (!annotation.position || !inBounds(...annotation.position)) {
        skip("missing_or_invalid_note_position");
        continue;
      }
      const [x, y] = annotation.position;
      if (x === box.width || y === box.height) {
        skip("degenerate_note_rectangle");
        continue;
      }
      native = doc.context.obj({
        ...base,
        Subtype: "Text",
        Name: "Comment",
        C: [1, 1, 0],
        Rect: [x, y, Math.min(x + 18, box.width), Math.min(y + 18, box.height)],
        Open: false,
      });
    } else {
      skip("unsupported_annotation_type");
      continue;
    }
    // An existing exported annotation is preserved rather than duplicated.
    const existing = page.node.Annots();
    let duplicate = false;
    if (existing)
      for (const ref of existing.asArray()) {
        const value = doc.context.lookup(ref);
        if (value instanceof PDFDict) {
          const name = value.get(PDFName.of("NM"));
          if (name instanceof PDFHexString && name.decodeText() === `readcube:${annotation.id}`) duplicate = true;
        }
      }
    if (duplicate) {
      skip("already_present_in_source");
      continue;
    }
    page.node.addAnnot(doc.context.register(native));
    rendered.push(annotation.id);
  }
  const bytes = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
  const reread = await PDFDocument.load(bytes, { updateMetadata: false });
  if (reread.getPageCount() !== pages.length) throw new ReadCubeError("rendered_page_count_mismatch");
  const found = new Set<string>();
  for (const page of reread.getPages())
    for (const ref of page.node.Annots()?.asArray() ?? []) {
      const value = reread.context.lookup(ref);
      if (value instanceof PDFDict) {
        const name = value.get(PDFName.of("NM"));
        if (name instanceof PDFHexString) found.add(name.decodeText());
      }
    }
  if (rendered.some((id) => !found.has(`readcube:${id}`))) throw new ReadCubeError("rendered_annotations_missing");
  return {
    bytes,
    pageCount: pages.length,
    rendered,
    skipped,
    style,
    coordinateConvention: "zero-based pages; PDF user-space coordinates; rectangles are x,y,width,height",
  };
}
