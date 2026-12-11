import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ReadCubeError, type ReadCubeClient } from "./readcube.js";
import {
  pdfRectToRendered,
  rectWithin,
  readPdfLayout,
  type PdfLayoutPage,
  type PdfRect,
  type PdfWord,
} from "./pdf-geometry.js";

type Annotation = Awaited<ReturnType<ReadCubeClient["getAnnotations"]>>["annotations"][number];
type Source = Pick<ReadCubeClient, "sessionGeneration" | "getPaper" | "getAnnotations">;
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const annotationContextSchema = z
  .object({
    libraryId: id,
    paperId: id,
    fileSha256: z.string().regex(/^[a-f0-9]{64}$/i),
    path: z.string().refine(isAbsolute),
    pdftotextPath: z.string().refine(isAbsolute),
    maxFileBytes: z
      .number()
      .int()
      .positive()
      .max(512 * 1024 * 1024),
    maxPages: z.number().int().min(1).max(1000),
    maxTextBytes: z
      .number()
      .int()
      .positive()
      .max(32 * 1024 * 1024),
    maxWords: z.number().int().positive().max(1000000),
    maxAnnotations: z.number().int().min(1).max(5000),
    maxContextChars: z.number().int().min(1).max(20000),
    maxOutputBytes: z
      .number()
      .int()
      .positive()
      .max(64 * 1024 * 1024),
    geometryTolerancePt: z.number().min(0).max(3),
    regionPaddingPt: z.number().min(0).max(50),
  })
  .strict();
export type AnnotationContextInput = z.infer<typeof annotationContextSchema>;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function capture(path: string, maxBytes: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
    throw new ReadCubeError("annotation_pdf_unreadable");
  });
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size < 1 || before.size > maxBytes)
      throw new ReadCubeError("annotation_pdf_not_regular_or_over_budget");
    const chunks: Buffer[] = [];
    let count = 0;
    const buffer = Buffer.alloc(65536);
    while (true) {
      const read = await handle.read(buffer, 0, buffer.length, null);
      if (!read.bytesRead) break;
      count += read.bytesRead;
      if (count > before.size || count > maxBytes) throw new ReadCubeError("annotation_pdf_changed");
      chunks.push(Buffer.from(buffer.subarray(0, read.bytesRead)));
    }
    const after = await handle.stat();
    if (
      count !== before.size ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      throw new ReadCubeError("annotation_pdf_changed");
    return Buffer.concat(chunks);
  } finally {
    await handle.close();
  }
}
function intersection(a: PdfRect, b: PdfRect) {
  return (
    Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  );
}
function bandContainsCenter(a: PdfRect, b: PdfRect, rotation: number) {
  return rotation % 180 === 0
    ? b.y + b.height / 2 >= a.y && b.y + b.height / 2 <= a.y + a.height
    : b.x + b.width / 2 >= a.x && b.x + b.width / 2 <= a.x + a.width;
}
function containsAdvance(a: PdfRect, b: PdfWord, rotation: number, tolerance: number) {
  // A tall long-word box on a horizontal page (or inverse after page rotation)
  // may contain independently rotated text. Require full 2D enclosure there,
  // rather than treating a middle-of-word vertical slice as whole-word evidence.
  const advance = rotation % 180 === 0 ? b.width : b.height,
    perpendicular = rotation % 180 === 0 ? b.height : b.width;
  if (b.text.length >= 3 && perpendicular > advance)
    return (
      b.x >= a.x - tolerance &&
      b.y >= a.y - tolerance &&
      b.x + b.width <= a.x + a.width + tolerance &&
      b.y + b.height <= a.y + a.height + tolerance
    );
  return rotation % 180 === 0
    ? b.x >= a.x - tolerance && b.x + b.width <= a.x + a.width + tolerance
    : b.y >= a.y - tolerance && b.y + b.height <= a.y + a.height + tolerance;
}
function textOf(words: PdfWord[]) {
  return words.map((word) => word.text).join(" ");
}
function matchingText(text: string) {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim();
}
function paragraphContext(words: PdfWord[], selected: PdfWord[], maxChars: number) {
  const paragraph = textOf(words);
  let offset = 0;
  const spans = words.map((word) => {
    const start = offset;
    offset += word.text.length + 1;
    return { index: word.index, start, end: offset - 1 };
  });
  const selectedIndexes = new Set(selected.map((word) => word.index));
  const relevant = spans.filter((span) => selectedIndexes.has(span.index));
  const sentences: { text: string; truncated: boolean }[] = [];
  let start = 0;
  for (const end of [...paragraph.matchAll(/[.!?](?=\s|$)/g)]
    .map((match) => match.index! + 1)
    .concat(paragraph.length)) {
    if (end <= start) continue;
    if (relevant.some((span) => span.start < end && span.end > start)) {
      const value = paragraph.slice(start, end).trim();
      sentences.push({ text: value.slice(0, maxChars), truncated: value.length > maxChars });
    }
    start = end;
  }
  // Keep the candidate selection visible even when the preceding paragraph is
  // long. The returned paragraph window is explicitly truncated, not complete.
  const first = relevant[0]?.start ?? 0;
  const windowStart =
    paragraph.length <= maxChars
      ? 0
      : Math.max(0, Math.min(first - Math.floor(maxChars / 3), paragraph.length - maxChars));
  return {
    paragraph: paragraph.slice(windowStart, windowStart + maxChars),
    paragraphTruncated: paragraph.length > maxChars,
    paragraphWindowStart: windowStart,
    sentences,
    contextPrecision:
      "Poppler layout block, not guaranteed author paragraph; sentence boundaries are punctuation-based",
  };
}

/** Selection text, stored annotation quote and block context are deliberately
 * different evidence. A freehand region never establishes selected text. */
export function contextForAnnotation(
  annotation: Annotation,
  page: PdfLayoutPage | undefined,
  input: Pick<AnnotationContextInput, "maxContextChars" | "geometryTolerancePt" | "regionPaddingPt">,
) {
  const markup = annotation.type === "highlight" || annotation.type === "underline";
  const base = {
    annotationId: annotation.id,
    annotationType: annotation.type,
    fileSha256: annotation.sha256 ?? null,
    sourceRenderer: annotation.renderer ?? null,
    sourcePageStart: annotation.page_start ?? null,
    physicalPage: annotation.page_start == null ? null : annotation.page_start + 1,
    storedText: annotation.text ?? null,
    storedSelectedText: markup ? (annotation.text ?? null) : null,
    note: annotation.note ?? null,
    hasNote: annotation.has_note ?? null,
    selectedText: null as string | null,
    selectedWordCandidateText: null as string | null,
    storedQuoteMatchesPdfCandidate: null as boolean | null,
    segments: [] as { blockId: string; selectedWordText: string; context: ReturnType<typeof paragraphContext> }[],
    region: null as {
      renderedRectPoints: PdfRect;
      renderedPageWidthPoints: number;
      renderedPageHeightPoints: number;
      coordinateConvention: string;
      intent: string;
      cropExported: false;
    } | null,
    textPrecision:
      "Verbatim whole-word candidate with reconstructed whitespace; advance-axis enclosure and perpendicular center-band matching, not character-level exactness",
  };
  if (!page || annotation.page_start == null || !Number.isInteger(annotation.page_start))
    return { ...base, status: "unavailable", reason: "annotation_page_missing_or_outside_inspection_budget" };
  if (annotation.page_end != null && annotation.page_end !== annotation.page_start)
    return { ...base, status: "uncertain", reason: "multi_page_annotation_geometry_unsupported" };
  if (
    annotation.renderer !== "html5" &&
    annotation.renderer !== "pspdfios" &&
    !(
      annotation.renderer === "pdfjs" &&
      (annotation.type === "highlight" || annotation.type === "underline" || annotation.type === "note")
    )
  )
    return { ...base, status: "uncertain", reason: "unverified_annotation_coordinate_renderer" };
  if (page.geometry.mediaBox.x !== 0 || page.geometry.mediaBox.y !== 0)
    return { ...base, status: "uncertain", reason: "offset_media_box_annotation_origin_unverified" };
  let rects: PdfRect[];
  if (markup) {
    if (!annotation.rects?.length) return { ...base, status: "uncertain", reason: "missing_selection_rectangles" };
    rects = annotation.rects.map(([x, y, width, height]) => ({ x, y, width, height }));
  } else if (annotation.type === "freehand") {
    const points = annotation.paths?.flat();
    if (!points?.length || annotation.paths!.some((path) => path.length < 2))
      return { ...base, status: "uncertain", reason: "missing_drawing_paths" };
    const xs = points.map((point) => point[0]),
      ys = points.map((point) => point[1]);
    rects = [
      {
        x: Math.min(...xs),
        y: Math.min(...ys),
        width: Math.max(...xs) - Math.min(...xs),
        height: Math.max(...ys) - Math.min(...ys),
      },
    ];
  } else
    return {
      ...base,
      status: annotation.type === "note" ? "note-only" : "uncertain",
      reason: annotation.type === "note" ? "note_has_no_verified_text_selection" : "unsupported_annotation_type",
    };
  if (rects.some((rect) => !rectWithin(rect, page.geometry.mediaBox.width, page.geometry.mediaBox.height, 0)))
    return { ...base, status: "uncertain", reason: "annotation_geometry_invalid_or_outside_media_box" };
  const rendered = rects.map((rect) => pdfRectToRendered(page.geometry, rect));
  if (
    rendered.some(
      (rect) => !rectWithin(rect, page.geometry.renderedWidth, page.geometry.renderedHeight, input.geometryTolerancePt),
    )
  )
    return { ...base, status: "uncertain", reason: "annotation_geometry_outside_visible_crop_box" };
  const left = Math.max(0, Math.min(...rendered.map((rect) => rect.x)) - input.regionPaddingPt),
    top = Math.max(0, Math.min(...rendered.map((rect) => rect.y)) - input.regionPaddingPt);
  const right = Math.min(
      page.geometry.renderedWidth,
      Math.max(...rendered.map((rect) => rect.x + rect.width)) + input.regionPaddingPt,
    ),
    bottom = Math.min(
      page.geometry.renderedHeight,
      Math.max(...rendered.map((rect) => rect.y + rect.height)) + input.regionPaddingPt,
    );
  base.region = {
    renderedRectPoints: { x: left, y: top, width: right - left, height: bottom - top },
    renderedPageWidthPoints: page.geometry.renderedWidth,
    renderedPageHeightPoints: page.geometry.renderedHeight,
    coordinateConvention:
      "Rendered CropBox top-left points; convert to pixels using explicit DPI/72; physicalPage is one-based",
    intent: markup
      ? "selection geometry"
      : "Drawing bounds only; circle/freehand may target text, a figure or table; intent remains uncertain",
    cropExported: false,
  };
  if (!markup) return { ...base, status: "region-only", reason: "drawing_intent_uncertain_no_selected_text_claim" };
  const partialWords: PdfWord[] = [];
  for (const block of page.blocks) {
    const hits = block.words.filter((word) =>
      rendered.some((rect) => intersection(rect, word) > 0 && bandContainsCenter(rect, word, page.geometry.rotation)),
    );
    if (!hits.length) continue;
    const full = hits.filter((word) =>
      rendered.some(
        (rect) =>
          bandContainsCenter(rect, word, page.geometry.rotation) &&
          containsAdvance(rect, word, page.geometry.rotation, input.geometryTolerancePt),
      ),
    );
    partialWords.push(...hits.filter((word) => !full.includes(word)));
    base.segments.push({
      blockId: block.id,
      selectedWordText: textOf(hits),
      context: paragraphContext(block.words, hits, input.maxContextChars),
    });
  }
  base.selectedWordCandidateText = base.segments.length
    ? base.segments.map((segment) => segment.selectedWordText).join("\n\n")
    : null;
  if (!base.selectedWordCandidateText)
    return {
      ...base,
      status: "unavailable",
      reason:
        page.wordCount === 0 ? "page_has_no_extractable_text_ocr_unavailable" : "selection_has_no_matching_pdf_words",
    };
  if (base.storedSelectedText !== null && base.storedSelectedText.length > 0)
    base.storedQuoteMatchesPdfCandidate =
      matchingText(base.storedSelectedText) === matchingText(base.selectedWordCandidateText);
  if (partialWords.length)
    return { ...base, status: "uncertain", reason: "selection_cuts_word_bounds_character_selection_unavailable" };
  base.selectedText = base.selectedWordCandidateText;
  return {
    ...base,
    status: base.storedQuoteMatchesPdfCandidate === false ? "uncertain" : "matched-whole-words",
    reason: base.storedQuoteMatchesPdfCandidate === false ? "stored_quote_pdf_geometry_mismatch" : null,
  };
}

export async function extractAnnotationContext(source: Source, value: AnnotationContextInput) {
  const parsed = annotationContextSchema.safeParse(value);
  if (!parsed.success) throw new ReadCubeError("invalid_annotation_context_input");
  const input = parsed.data;
  const generation = source.sessionGeneration;
  const before = await source.getPaper(input.libraryId, input.paperId);
  const file = before.files.find((file) => file.sha256.toLowerCase() === input.fileSha256.toLowerCase());
  if (
    before.id !== input.paperId ||
    before.collection_id !== input.libraryId ||
    before.deleted ||
    !file ||
    file.file_type?.toLowerCase() !== "pdf"
  )
    throw new ReadCubeError("annotation_context_current_pdf_identity_required");
  const first = await source.getAnnotations(input.libraryId, input.paperId, input.fileSha256, input.maxAnnotations);
  const bytes = await capture(input.path, input.maxFileBytes);
  if (bytes.length !== file.size || digest(bytes) !== input.fileSha256.toLowerCase())
    throw new ReadCubeError("annotation_context_local_file_identity_mismatch");
  const layout = await readPdfLayout(bytes, input);
  const after = await source.getPaper(input.libraryId, input.paperId);
  const second = await source.getAnnotations(input.libraryId, input.paperId, input.fileSha256, input.maxAnnotations);
  const projection = (paper: typeof before) => ({
    id: paper.id,
    libraryId: paper.collection_id,
    deleted: paper.deleted,
    title: paper.article.title,
    files: paper.files,
  });
  const annotationProjection = (result: typeof first) => ({
    libraryId: result.libraryId,
    paperId: result.paperId,
    fileSha256: result.fileSha256,
    annotations: result.annotations,
    matchingCount: result.matchingCount,
    complete: result.complete,
  });
  if (
    generation !== source.sessionGeneration ||
    !isDeepStrictEqual(projection(before), projection(after)) ||
    !isDeepStrictEqual(annotationProjection(first), annotationProjection(second))
  )
    throw new ReadCubeError("annotation_context_source_changed");
  if (
    first.annotations.some(
      (annotation) =>
        annotation.item_id !== `${input.libraryId}:${input.paperId}` ||
        annotation.sha256?.toLowerCase() !== input.fileSha256.toLowerCase() ||
        !annotation.fileInCurrentRecord,
    )
  )
    throw new ReadCubeError("annotation_context_annotation_identity_mismatch");
  let outputBytes = 0;
  const annotations = first.annotations.map((annotation) => {
    const result = contextForAnnotation(
      annotation,
      annotation.page_start == null ? undefined : layout.pages[annotation.page_start],
      input,
    );
    outputBytes += Buffer.byteLength(JSON.stringify(result), "utf8");
    if (outputBytes > input.maxOutputBytes) throw new ReadCubeError("annotation_context_output_budget_exceeded");
    return result;
  });
  const result = {
    libraryId: input.libraryId,
    paperId: input.paperId,
    title: before.article.title ?? null,
    fileSha256: input.fileSha256.toLowerCase(),
    path: input.path,
    bytes: bytes.length,
    pageCount: layout.pageCount,
    inspectedPages: layout.inspectedPages,
    extractionPolicy: {
      geometryTolerancePt: input.geometryTolerancePt,
      regionPaddingPt: input.regionPaddingPt,
      maxContextChars: input.maxContextChars,
      maxOutputBytes: input.maxOutputBytes,
      maxWords: input.maxWords,
      maxPages: input.maxPages,
      maxTextBytes: input.maxTextBytes,
    },
    annotations,
    returnedCount: annotations.length,
    matchingAnnotationCount: first.matchingCount,
    annotationScanComplete: first.complete,
    pdfInspectionComplete: layout.complete,
    complete:
      first.complete &&
      annotations.every(
        (annotation) => annotation.status === "matched-whole-words" || annotation.status === "note-only",
      ),
    verification:
      "Two current record/annotation reads; exact attached descriptor, captured local byte count and SHA-256; PDF word geometry is independent of stored annotation quote",
    boundary:
      "No OCR, external model, character-level selection, figure/table semantic recognition or circle-intent inference. Region exports are a separate explicit rendered crop step; cropExported=false until produced.",
    libraryWritten: false,
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > input.maxOutputBytes)
    throw new ReadCubeError("annotation_context_output_budget_exceeded");
  return result;
}
