import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { ReadCubeError, type ReadCubeClient } from "./readcube.js";
import { renderAnnotations, RENDER_STYLE } from "./render.js";

export type ExportRequest = {
  libraryId: string;
  paperId: string;
  destination: string;
  maxFileBytes: number;
  maxTotalDownloadBytes: number;
  maxAnnotations: number;
  includeAnnotatedPdfs: boolean;
  renderStyle: typeof RENDER_STYLE;
};
type Entry = {
  path: string;
  kind: string;
  bytes: number;
  sha256: string;
  sourceSha256?: string;
  originalName?: string | null | undefined;
};
type Source = Pick<ReadCubeClient, "getPaper" | "getAnnotations" | "download">;
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");

export function exportFilename(name: string | null | undefined, type: string | null | undefined, index: number) {
  const suffix = typeof type === "string" && /^[a-z0-9]{1,12}$/i.test(type) ? type.toLowerCase() : "bin";
  const raw = typeof name === "string" && name.trim() ? name : `unnamed.${suffix}`;
  const cleaned = raw.replace(/[\\/:\x00-\x1f\x7f]/g, "_").replace(/^\.+/, "_");
  const extension = cleaned.match(/\.[a-z0-9]{1,12}$/i)?.[0];
  const safe =
    cleaned.length <= 150
      ? cleaned
      : extension === undefined
        ? cleaned.slice(0, 150)
        : cleaned.slice(0, 150 - extension.length) + extension;
  return `${String(index + 1).padStart(3, "0")}-${safe}`;
}

export async function exportPaperBundle(client: Source, input: ExportRequest) {
  if (!isAbsolute(input.destination)) throw new ReadCubeError("absolute_destination_required");
  for (const value of [input.maxFileBytes, input.maxTotalDownloadBytes]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new ReadCubeError("invalid_export_limit");
  }
  if (input.renderStyle !== RENDER_STYLE) throw new ReadCubeError("unsupported_render_style");
  const paper = await client.getPaper(input.libraryId, input.paperId);
  const annotations = await client.getAnnotations(input.libraryId, input.paperId, null, input.maxAnnotations);
  if (!annotations.complete) throw new ReadCubeError("annotation_export_would_be_truncated");
  const total = paper.files.reduce((sum, file) => sum + file.size, 0);
  if (
    !Number.isSafeInteger(total) ||
    total > input.maxTotalDownloadBytes ||
    paper.files.some((file) => file.size > input.maxFileBytes)
  ) {
    throw new ReadCubeError("export_exceeds_download_limit");
  }
  // Exclusive directory creation is the no-overwrite boundary. Partial outputs
  // belong to this export and remain recoverable with an incomplete manifest.
  try {
    await mkdir(input.destination, { mode: 0o700 });
  } catch (error) {
    throw new ReadCubeError(
      (error as NodeJS.ErrnoException).code === "EEXIST" ? "destination_exists" : "destination_unavailable",
    );
  }
  const entries: Entry[] = [];
  const rendering: Array<{
    path: string;
    sourceSha256: string;
    rendered: string[];
    skipped: Array<{ id: string; reason: string }>;
    pageCount: number;
  }> = [];
  const problems: Array<{ code: string; file?: string; annotationId?: string }> = [];
  let originals = 0;
  let downloadedBytes = 0;
  let annotationDataComplete = false;
  let sourceStable = false;
  async function save(path: string, bytes: Uint8Array, kind: string, extra: Partial<Entry>) {
    await writeFile(join(input.destination, path), bytes, { flag: "wx", mode: 0o600 });
    const entry = { ...extra, path, kind, bytes: bytes.length, sha256: digest(bytes) };
    entries.push(entry);
    return entry;
  }
  try {
    await mkdir(join(input.destination, "originals"), { mode: 0o700 });
    if (input.includeAnnotatedPdfs) await mkdir(join(input.destination, "annotated"), { mode: 0o700 });
    await save("paper.json", json(paper), "metadata", {});
    await save("annotations.json", json(annotations), "annotations", {});
    // A plain-text companion preserves Unicode and does not execute note markup.
    const text = annotations.annotations
      .map((a) =>
        [
          `Annotation ${a.id} (${a.type})`,
          `Source page index: ${a.page_start == null ? "unknown" : a.page_start}`,
          `File SHA-256: ${a.sha256 == null ? "unlinked" : a.sha256}`,
          typeof a.text === "string" ? `Highlighted text:\n${a.text}` : "",
          typeof a.note === "string" ? `Note:\n${a.note}` : "",
        ]
          .filter((line) => line !== "")
          .join("\n"),
      )
      .join("\n\n---\n\n");
    await save("annotations.txt", Buffer.from(text + "\n"), "annotation-text", {});
    annotationDataComplete = true;
    for (let index = 0; index < paper.files.length; index++) {
      const file = paper.files[index]!;
      const filename = exportFilename(file.name, file.file_type, index);
      const path = `originals/${filename}`;
      const remainingBytes = input.maxTotalDownloadBytes - downloadedBytes;
      if (remainingBytes < 1) throw new ReadCubeError("export_exceeds_download_limit");
      const downloaded = await client.download(
        input.libraryId,
        input.paperId,
        file.sha256,
        join(input.destination, path),
        Math.min(input.maxFileBytes, remainingBytes),
      );
      downloadedBytes += downloaded.bytes;
      if (
        !downloaded.sourceIntegrityVerified ||
        downloaded.sha256 !== file.sha256.toLowerCase() ||
        downloaded.bytes !== file.size
      ) {
        throw new ReadCubeError("source_changed_during_export");
      }
      entries.push({
        path,
        kind: file.type === "supplement" ? "supplement" : "original",
        bytes: downloaded.bytes,
        sha256: downloaded.sha256,
        sourceSha256: file.sha256,
        originalName: file.name,
      });
      originals++;
      const selected = annotations.annotations.filter((a) => a.sha256?.toLowerCase() === file.sha256.toLowerCase());
      if (input.includeAnnotatedPdfs && selected.length) {
        if (file.file_type?.toLowerCase() !== "pdf") {
          for (const a of selected) problems.push({ code: "annotations_on_non_pdf_file", annotationId: a.id });
          continue;
        }
        try {
          const rendered = await renderAnnotations(
            await readFile(join(input.destination, path)),
            selected,
            input.renderStyle,
          );
          const annotatedPath = `annotated/${filename}.annotated.pdf`;
          await save(annotatedPath, rendered.bytes, "annotated-pdf", { sourceSha256: file.sha256 });
          rendering.push({
            path: annotatedPath,
            sourceSha256: file.sha256,
            rendered: rendered.rendered,
            skipped: rendered.skipped,
            pageCount: rendered.pageCount,
          });
          for (const skipped of rendered.skipped) problems.push({ code: skipped.reason, annotationId: skipped.id });
        } catch {
          problems.push({ code: "pdf_render_failed", file: path });
        }
      }
    }
    if (input.includeAnnotatedPdfs)
      for (const a of annotations.annotations) {
        if (a.fileInCurrentRecord !== true)
          problems.push({ code: "annotation_not_linked_to_current_file", annotationId: a.id });
      }
    const afterPaper = await client.getPaper(input.libraryId, input.paperId);
    const afterAnnotations = await client.getAnnotations(input.libraryId, input.paperId, null, input.maxAnnotations);
    sourceStable =
      afterAnnotations.complete &&
      JSON.stringify(afterPaper) === JSON.stringify(paper) &&
      JSON.stringify(afterAnnotations.annotations) === JSON.stringify(annotations.annotations);
    if (!sourceStable) problems.push({ code: "source_changed_during_export" });
    for (const entry of entries) {
      const bytes = await readFile(join(input.destination, entry.path));
      if (bytes.length !== entry.bytes || digest(bytes) !== entry.sha256)
        throw new ReadCubeError("export_readback_failed");
    }
  } catch (error) {
    problems.push({ code: error instanceof ReadCubeError ? error.code : "export_file_operation_failed" });
  }
  const manifest = {
    formatVersion: 1,
    status: problems.length === 0 ? "complete" : "partial",
    libraryId: input.libraryId,
    paperId: input.paperId,
    exportedAt: new Date().toISOString(),
    scope:
      "All files attached to this record, projected bibliographic/user metadata, annotation JSON/text, and requested supported annotated PDF copies. Not publisher-discovered files, extracted figures, or an exact ReadCube visual facsimile.",
    expectedOriginalFiles: paper.files.length,
    exportedOriginalFiles: originals,
    annotationDataComplete,
    sourceStable,
    renderingRequested: input.includeAnnotatedPdfs,
    renderStyle: input.includeAnnotatedPdfs ? input.renderStyle : null,
    styleDescription:
      "Normalized yellow highlights, red 2-point ink and yellow note icons; source style remains in annotations.json",
    entries,
    rendering,
    problems,
  };
  // Manifest is written last. Its own checksum is returned separately.
  const bytes = json(manifest);
  await writeFile(join(input.destination, "manifest.json"), bytes, { flag: "wx", mode: 0o600 });
  const readback = await readFile(join(input.destination, "manifest.json"));
  if (digest(readback) !== digest(bytes)) throw new ReadCubeError("manifest_readback_failed");
  return {
    destination: input.destination,
    status: manifest.status,
    expectedOriginalFiles: paper.files.length,
    exportedOriginalFiles: originals,
    annotationCount: annotations.returnedCount,
    annotationDataComplete,
    sourceStable,
    renderedAnnotationCount: rendering.reduce((sum, item) => sum + item.rendered.length, 0),
    manifestSha256: digest(bytes),
    problems,
    scope: manifest.scope,
  };
}
