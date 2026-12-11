// Local, explicitly selected PDF pages only. No network or ReadCube mutations.
import { constants } from "node:fs";
import { open, writeFile, mkdir, lstat, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename, dirname, isAbsolute, join } from "node:path";
import { PDFDocument, PDFName } from "pdf-lib";
import { z } from "zod";

const execute = promisify(execFile);
const absolute = z
  .string()
  .min(1)
  .refine((p) => isAbsolute(p) && !/[\x00-\x1f]/.test(p));
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const inspectionRequestSchema = z
  .object({
    schemaVersion: z.literal(1),
    sourcePath: absolute,
    destinationDirectory: absolute,
    expectedSha256: z.string().regex(/^[a-f0-9]{64}$/),
    pdftotextPath: absolute,
    maxFileBytes: positive,
    maxPages: positive,
    maxTextBytes: positive,
  })
  .strict();
export const ocrRequestSchema = inspectionRequestSchema
  .extend({
    nitroApplicationPath: absolute,
    pages: z
      .array(positive)
      .min(1)
      .refine((p) => new Set(p).size === p.length),
    // Empty text is not proof of a scan: callers must inspect page images first.
    visualReviewConfirmed: z.literal(true),
  })
  .strict();
type Request = z.infer<typeof inspectionRequestSchema>;
type OcrRequest = z.infer<typeof ocrRequestSchema>;
export type Command = (
  file: string,
  args: string[],
  options: { encoding: "utf8"; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;
export const localCommand: Command = async (file, args, options) => execute(file, args, options);
export const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}
const normalizeText = (text: string) => text.normalize("NFKC").replace(/\s+/g, " ").trim();

async function capture(path: string, maxBytes: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    check(before.isFile() && before.size > 0 && before.size <= maxBytes, "ocr_source_type_or_budget");
    const parts: Buffer[] = [];
    let count = 0;
    const chunk = Buffer.alloc(65536);
    while (true) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      count += bytesRead;
      check(count <= before.size && count <= maxBytes, "ocr_source_changed");
      parts.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
    const after = await file.stat();
    check(
      count === before.size &&
        before.size === after.size &&
        before.mtimeMs === after.mtimeMs &&
        before.ctimeMs === after.ctimeMs,
      "ocr_source_changed",
    );
    return Buffer.concat(parts);
  } finally {
    await file.close();
  }
}

async function writeNew(path: string, value: unknown) {
  const data = typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n";
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(data);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function prepare(input: Request) {
  const parent = await realpath(dirname(input.destinationDirectory));
  const info = await lstat(parent);
  check(
    info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0,
    "ocr_private_owned_parent_required",
  );
  check(
    join(parent, basename(input.destinationDirectory)) === input.destinationDirectory,
    "ocr_canonical_destination_required",
  );
  const tool = await realpath(input.pdftotextPath);
  check(basename(tool) === "pdftotext" && (await lstat(tool)).isFile(), "ocr_pdftotext_unavailable");
  const bytes = await capture(input.sourcePath, input.maxFileBytes);
  check(sha256(bytes) === input.expectedSha256, "ocr_source_hash_mismatch");
  check(bytes.subarray(0, 5).toString() === "%PDF-", "ocr_pdf_required");
  // Exclusive mkdir is also the attempt reservation. Never rerun into an old attempt.
  await mkdir(input.destinationDirectory, { mode: 0o700 });
  await writeNew(join(input.destinationDirectory, "request.json"), input);
  await writeFile(join(input.destinationDirectory, "original.pdf"), bytes, { flag: "wx", mode: 0o600 });
  return bytes;
}

export async function inspectPdf(path: string, input: Request, command: Command) {
  const bytes = await capture(path, input.maxFileBytes);
  const pdf = await PDFDocument.load(bytes, {
    ignoreEncryption: false,
    updateMetadata: false,
    throwOnInvalidObject: true,
  });
  const pages = pdf.getPages();
  check(pages.length > 0 && pages.length <= input.maxPages, "ocr_page_budget_exceeded");
  const geometry = pages.map((p) => ({
    media: p.getMediaBox(),
    crop: p.getCropBox(),
    rotation: p.getRotation().angle,
  }));
  const hasAnnotations = pages.some((p) => (p.node.Annots()?.size() ?? 0) > 0);
  // A conservative refusal for forms/signatures avoids flattening or invalidating them.
  const hasAcroForm = pdf.catalog.has(PDFName.of("AcroForm"));
  const extracted = await command(input.pdftotextPath, ["-enc", "UTF-8", "-layout", path, "-"], {
    encoding: "utf8",
    maxBuffer: input.maxTextBytes,
  });
  const textPages = extracted.stdout.split("\f");
  if (textPages.at(-1)?.trim() === "") textPages.pop();
  check(textPages.length === pages.length, "ocr_extracted_page_count_mismatch");
  check(sha256(await capture(path, input.maxFileBytes)) === sha256(bytes), "ocr_source_changed");
  const pageText = textPages.map((text, i) => {
    const normalized = normalizeText(text);
    return {
      page: i + 1,
      characters: normalized.length,
      lettersOrDigits: (normalized.match(/[\p{L}\p{N}]/gu) ?? []).length,
      textSha256: sha256(normalized),
      text: text.trim(),
      status: normalized.length === 0 ? "textless-review-required" : "text-present",
    };
  });
  return {
    sha256: sha256(bytes),
    bytes: bytes.length,
    pageCount: pages.length,
    geometry,
    hasAnnotations,
    hasAcroForm,
    pageText,
    extractionWarnings: extracted.stderr.trim(),
    limitations:
      "Text presence is not proof of complete, correct OCR. Figure-only/blank pages need visual review; sparse or garbled text needs separate inspection. Native text is not evidence OCR was previously run.",
  };
}
type Inspection = Awaited<ReturnType<typeof inspectPdf>>;

export function selectPages(before: Inspection, pages: number[]) {
  check(
    pages.length > 0 &&
      new Set(pages).size === pages.length &&
      pages.every((p) => Number.isInteger(p) && p > 0 && p <= before.pageCount),
    "ocr_invalid_page_selection",
  );
  check(!before.hasAcroForm && !before.hasAnnotations, "ocr_forms_or_embedded_annotations_require_separate_review");
  check(
    pages.every((p) => before.pageText[p - 1]!.characters === 0),
    "ocr_existing_text_preserved_select_textless_pages_only",
  );
}

export function verifyOcr(before: Inspection, after: Inspection, pages: number[]) {
  check(
    before.pageCount === after.pageCount && JSON.stringify(before.geometry) === JSON.stringify(after.geometry),
    "ocr_page_geometry_changed",
  );
  check(
    before.hasAnnotations === after.hasAnnotations && before.hasAcroForm === after.hasAcroForm,
    "ocr_document_structure_changed",
  );
  for (const page of before.pageText) {
    const result = after.pageText[page.page - 1]!;
    if (pages.includes(page.page)) check(result.lettersOrDigits > 0, "ocr_selected_page_still_textless");
    else check(page.textSha256 === result.textSha256, "ocr_unselected_page_text_changed");
  }
  check(before.sha256 !== after.sha256, "ocr_output_unchanged");
}

function literal(value: string) {
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

export function nitroScript(applicationPath: string) {
  check(isAbsolute(applicationPath) && !/[\x00-\x1f]/.test(applicationPath), "ocr_invalid_application_path");
  // The working path arrives as an argument, never executable source text.
  // No custom timeout. Native macOS approval remains in control.
  return `on run argv
  set workPath to item 1 of argv
  tell application ${literal(applicationPath)}
    repeat with existingDocument in documents
      if path of existingDocument is workPath then error "ocr_document_already_open"
      if performing ocr of existingDocument then error "ocr_application_busy"
    end repeat
    set openedDocument to open (POSIX file workPath as alias)
    if openedDocument is missing value then error "ocr_open_failed"
    if class of openedDocument is list then set openedDocument to item 1 of openedDocument
    if path of openedDocument is not workPath then error "ocr_opened_document_mismatch"
    ocr openedDocument
    repeat while performing ocr of openedDocument
      delay 0.25
    end repeat
    save openedDocument
    close openedDocument saving no
  end tell
  return "ocr-saved"
end run
`;
}

async function application(path: string, command: Command) {
  const info = await lstat(path);
  check(info.isDirectory() && !info.isSymbolicLink(), "ocr_nitro_application_required");
  const plist = join(path, "Contents", "Info.plist");
  const id = (
    await command("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleIdentifier", plist], {
      encoding: "utf8",
      maxBuffer: 4096,
    })
  ).stdout.trim();
  check(["com.gonitro.NitroPDFPro", "com.gonitro.NitroPDFPro-setapp"].includes(id), "ocr_nitro_application_required");
  const version = (
    await command("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleShortVersionString", plist], {
      encoding: "utf8",
      maxBuffer: 4096,
    })
  ).stdout.trim();
  return { id, version, path };
}

export async function runInspection(request: unknown, command: Command) {
  const input = inspectionRequestSchema.parse(request);
  await prepare(input);
  const inspection = await inspectPdf(join(input.destinationDirectory, "original.pdf"), input, command);
  const report = { status: "inspected", inspection, libraryWritten: false };
  await writeNew(join(input.destinationDirectory, "inspection.json"), report);
  return report;
}

export async function runNitroOcr(request: unknown, command: Command, platform: string) {
  const input: OcrRequest = ocrRequestSchema.parse(request);
  check(platform === "darwin", "ocr_macos_required");
  const app = await application(input.nitroApplicationPath, command);
  const bytes = await prepare(input);
  const before = await inspectPdf(join(input.destinationDirectory, "original.pdf"), input, command);
  await writeNew(join(input.destinationDirectory, "before.json"), before);
  selectPages(before, input.pages);
  // Nitro may OCR additional pages when opening/saving a mixed document.
  // Never expose native-text pages to that conversion: isolate the selected pages
  // and splice only their checked results back into a freshly loaded original.
  const original = await PDFDocument.load(bytes, { updateMetadata: false });
  const selected = await PDFDocument.create();
  const selectedPages = await selected.copyPages(
    original,
    input.pages.map((p) => p - 1),
  );
  for (const page of selectedPages) selected.addPage(page);
  const workingPath = join(input.destinationDirectory, "ocr.pdf");
  await writeFile(workingPath, await selected.save(), { flag: "wx", mode: 0o600 });
  const scriptPath = join(input.destinationDirectory, "run.applescript");
  await writeNew(scriptPath, nitroScript(input.nitroApplicationPath));
  await writeNew(join(input.destinationDirectory, "dispatch.json"), {
    status: "outcome-unknown",
    observedAt: new Date().toISOString(),
    app,
    pages: input.pages,
    workingPath,
  });
  try {
    const result = await command("/usr/bin/osascript", [scriptPath, workingPath], {
      encoding: "utf8",
      maxBuffer: 65536,
    });
    check(result.stdout.trim() === "ocr-saved", "ocr_app_completion_unverified");
    const ocrInspection = await inspectPdf(workingPath, input, command);
    check(
      ocrInspection.pageCount === input.pages.length && !ocrInspection.hasAcroForm && !ocrInspection.hasAnnotations,
      "ocr_selected_document_structure_changed",
    );
    check(
      JSON.stringify(ocrInspection.geometry) === JSON.stringify(input.pages.map((p) => before.geometry[p - 1])),
      "ocr_page_geometry_changed",
    );
    const converted = await PDFDocument.load(await capture(workingPath, input.maxFileBytes), { updateMetadata: false });
    const replacementPages = await original.copyPages(converted, converted.getPageIndices());
    for (let i = 0; i < input.pages.length; i++) {
      const position = input.pages[i]! - 1;
      original.removePage(position);
      original.insertPage(position, replacementPages[i]!);
    }
    const outputPath = join(input.destinationDirectory, "processed.pdf");
    await writeFile(outputPath, await original.save(), { flag: "wx", mode: 0o600 });
    const after = await inspectPdf(outputPath, input, command);
    await writeNew(join(input.destinationDirectory, "after.json"), after);
    verifyOcr(before, after, input.pages);
    check(
      sha256(await capture(input.sourcePath, input.maxFileBytes)) === input.expectedSha256 &&
        sha256(await capture(join(input.destinationDirectory, "original.pdf"), input.maxFileBytes)) ===
          input.expectedSha256,
      "ocr_original_changed",
    );
    const receipt = {
      status: "ready-for-visual-review",
      observedAt: new Date().toISOString(),
      app,
      originalSha256: before.sha256,
      outputSha256: after.sha256,
      outputPath,
      pages: input.pages,
      originalPreserved: true,
      pageGeometryPreserved: true,
      unselectedTextPreserved: true,
      selectedPagesHaveText: true,
      visualReview: "pending",
      libraryWritten: false,
      limitations:
        "Render and review before upload. OCR accuracy and visual preservation are not established by text gain. Original preserved; never retry an ambiguous application operation automatically.",
    };
    await writeNew(join(input.destinationDirectory, "receipt.json"), receipt);
    return receipt;
  } catch (error) {
    const reason =
      error instanceof Error && /^ocr_[a-z_]+$/.test(error.message)
        ? error.message
        : "ocr_application_or_validation_failed";
    // Native diagnostics may contain private paths/text: retain only in the private
    // attempt directory, never the CLI output. No credentials are supplied here.
    const diagnostic =
      error !== null && typeof error === "object" && "stderr" in error && typeof error.stderr === "string"
        ? error.stderr.slice(0, 65536)
        : null;
    await writeNew(join(input.destinationDirectory, "failure.json"), {
      status: "outcome-unknown",
      reason,
      libraryWritten: false,
      diagnostic,
      recovery:
        "Preserve this directory and inspect the exact working document in Nitro. Do not rerun, overwrite, close unrelated documents or upload an unverified output.",
    });
    throw new Error(reason);
  }
}
