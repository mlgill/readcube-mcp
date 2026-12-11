import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { PDFDocument, PDFName, PDFNumber } from "pdf-lib";
import { z } from "zod";
import { pdfPageGeometry, rectWithin, type PdfPageGeometry, type PdfRect } from "./pdf-geometry.js";

const absolutePath = z
  .string()
  .min(1)
  .refine((value) => isAbsolute(value) && !value.includes("\0"));
const text = z.string().trim().min(1);
const sourceUrl = z.url().refine((value) => {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
});
export const figureExtractionRequestSchema = z
  .object({
    localPdf: absolutePath,
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    physicalPage: z.number().int().positive(),
    crop: z
      .object({
        x: z.number().nonnegative(),
        y: z.number().nonnegative(),
        width: z.number().positive(),
        height: z.number().positive(),
      })
      .strict(),
    formats: z
      .array(z.enum(["png", "svg"]))
      .min(1)
      .max(2)
      .refine((value) => new Set(value).size === value.length),
    pngDpi: z.number().positive().max(2400).nullable(),
    provenance: z
      .object({
        sourceId: text,
        citation: text,
        version: text.nullable(),
        sourceUrl: sourceUrl.nullable(),
        figureLabel: text.nullable(),
      })
      .strict(),
    destination: absolutePath,
    pdftoppmPath: absolutePath.nullable(),
    pdftocairoPath: absolutePath.nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.formats.includes("png") !== (value.pngDpi !== null && value.pdftoppmPath !== null) ||
      (!value.formats.includes("png") && (value.pngDpi !== null || value.pdftoppmPath !== null)) ||
      value.formats.includes("svg") !== (value.pdftocairoPath !== null)
    ) {
      context.addIssue({
        code: "custom",
        message: "Provide DPI and executable paths for requested formats; use null for unused settings",
      });
    }
  });
export type FigureExtractionRequest = z.infer<typeof figureExtractionRequestSchema>;
type Format = FigureExtractionRequest["formats"][number];
const execute = promisify(execFile);
export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fail = (message: string): never => {
  throw new Error(`figure_${message}`);
};

/** Inverse of pdfPointToRendered: displayed top-left CropBox points -> native PDF user space. */
export function displayedCropToPdf(page: PdfPageGeometry, crop: PdfRect): PdfRect {
  if (!rectWithin(crop, page.renderedWidth, page.renderedHeight, 0)) return fail("crop_out_of_bounds");
  const points = [
    [crop.x, crop.y],
    [crop.x + crop.width, crop.y],
    [crop.x, crop.y + crop.height],
    [crop.x + crop.width, crop.y + crop.height],
  ].map(([x, y]) => {
    switch (page.rotation) {
      case 0:
        return [page.cropBox.x + x!, page.cropBox.y + page.cropBox.height - y!];
      case 90:
        return [page.cropBox.x + y!, page.cropBox.y + x!];
      case 180:
        return [page.cropBox.x + page.cropBox.width - x!, page.cropBox.y + y!];
      case 270:
        return [page.cropBox.x + page.cropBox.width - y!, page.cropBox.y + page.cropBox.height - x!];
      default:
        return fail("unsupported_rotation");
    }
  });
  const xs = points.map((point) => point[0]!),
    ys = points.map((point) => point[1]!);
  return {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  };
}

async function executable(path: string, name: string) {
  try {
    const resolved = await realpath(path);
    if (basename(resolved) !== name || !(await lstat(resolved)).isFile()) return fail("invalid_renderer_path");
    await access(resolved, constants.X_OK);
    return resolved;
  } catch {
    return fail("renderer_unavailable");
  }
}

type Output = {
  format: Format;
  file: string;
  sha256: string;
  bytes: number;
  pixelWidth: number | null;
  pixelHeight: number | null;
};
type Renderer = { format: Format; requestedPath: string; resolvedPath: string; version: string | null; args: string[] };
export type FigureExtractionManifest = {
  schemaVersion: 1;
  status: "complete" | "partial" | "failed";
  request: FigureExtractionRequest;
  source: { resolvedPath: string; sha256: string; bytes: number; pageCount: number };
  geometry: { page: PdfPageGeometry; displayedCrop: PdfRect; nativeCrop: PdfRect; coordinateConvention: string };
  renderers: Renderer[];
  outputs: Output[];
  errors: { format: Format; code: string }[];
  disclosure: string;
};

/** Local-only extraction. The caller explicitly chooses executables. Never invokes a shell,
 * installs software, changes the source, infers a crop, or overwrites a destination. */
export async function extractFigure(rawRequest: unknown): Promise<FigureExtractionManifest> {
  const parsed = figureExtractionRequestSchema.safeParse(rawRequest);
  if (!parsed.success) return fail("invalid_request");
  const request = parsed.data;
  let sourcePath: string, source: Buffer;
  try {
    sourcePath = await realpath(request.localPdf);
    if (!(await lstat(sourcePath)).isFile()) return fail("source_not_file");
    source = await readFile(sourcePath);
  } catch {
    return fail("source_unavailable");
  }
  if (sha256(source) !== request.sourceSha256) return fail("source_hash_mismatch");
  let pdf: PDFDocument;
  try {
    pdf = await PDFDocument.load(source, {
      ignoreEncryption: false,
      throwOnInvalidObject: true,
      updateMetadata: false,
    });
  } catch {
    return fail("invalid_or_encrypted_pdf");
  }
  const page = pdf.getPages()[request.physicalPage - 1];
  if (!page) return fail("page_out_of_bounds");
  // Non-default UserUnit changes the meaning of a point. Reject rather than silently scale.
  const unit = page.node.get(PDFName.of("UserUnit"));
  if (unit !== undefined) {
    const resolved = pdf.context.lookup(unit);
    if (!(resolved instanceof PDFNumber) || resolved.asNumber() !== 1) return fail("unsupported_user_unit");
  }
  let geometry: PdfPageGeometry;
  try {
    geometry = pdfPageGeometry(request.physicalPage, page.getMediaBox(), page.getCropBox(), page.getRotation().angle);
  } catch {
    return fail("unsupported_page_geometry");
  }
  const nativeCrop = displayedCropToPdf(geometry, request.crop);
  if (request.pngDpi !== null) {
    const width = Math.ceil((request.crop.width * request.pngDpi) / 72),
      height = Math.ceil((request.crop.height * request.pngDpi) / 72);
    if (width > 32768 || height > 32768 || width * height > 100_000_000) return fail("png_dimensions_exceed_limit");
  }
  const renderers: Renderer[] = [];
  for (const format of request.formats) {
    const requestedPath = format === "png" ? request.pdftoppmPath! : request.pdftocairoPath!;
    renderers.push({
      format,
      requestedPath,
      resolvedPath: await executable(requestedPath, format === "png" ? "pdftoppm" : "pdftocairo"),
      version: null,
      args: [],
    });
  }
  // Reserve a new private directory atomically; an existing directory, file or symlink fails.
  try {
    await mkdir(request.destination, { mode: 0o700 });
  } catch {
    return fail("destination_must_be_new_with_existing_parent");
  }
  const manifest: FigureExtractionManifest = {
    schemaVersion: 1,
    status: "failed",
    request,
    source: { resolvedPath: sourcePath, sha256: sha256(source), bytes: source.length, pageCount: pdf.getPageCount() },
    geometry: {
      page: geometry,
      displayedCrop: request.crop,
      nativeCrop,
      coordinateConvention:
        "one-based physical page; displayed CropBox top-left points, 72 points per inch; x,y,width,height",
    },
    renderers,
    outputs: [],
    errors: [],
    disclosure:
      "SVG is rendered directly from PDF by Poppler Cairo, preserving supported vector content. Existing raster artwork and renderer fallback regions may remain raster. Text may become outlines. This is a clipped visual region, not semantic figure or caption detection; inspect the output. Clipping is not secure redaction and can retain nonvisible vector content. PNG uses a white background. Source PDF bytes are preserved.",
  };
  let staging: string | undefined;
  try {
    staging = await mkdtemp(join(request.destination, ".figure-stage-"));
    const cropped = await PDFDocument.create();
    const [selected] = await cropped.copyPages(pdf, [request.physicalPage - 1]);
    selected!.setMediaBox(nativeCrop.x, nativeCrop.y, nativeCrop.width, nativeCrop.height);
    selected!.setCropBox(nativeCrop.x, nativeCrop.y, nativeCrop.width, nativeCrop.height);
    cropped.addPage(selected!);
    const croppedPath = join(staging, "region.pdf");
    await writeFile(croppedPath, await cropped.save({ useObjectStreams: false, updateFieldAppearances: false }), {
      flag: "wx",
      mode: 0o600,
    });
    for (const renderer of renderers) {
      try {
        const version = await execute(renderer.resolvedPath, ["-v"], { encoding: "utf8", maxBuffer: 1024 * 1024 });
        renderer.version = `${version.stdout}\n${version.stderr}`.trim().split("\n")[0]!.slice(0, 256);
        if (!renderer.version.startsWith(`${renderer.format === "png" ? "pdftoppm" : "pdftocairo"} version `))
          throw new Error("version_unverified");
        const outputPath = join(staging, `figure.${renderer.format}`);
        renderer.args =
          renderer.format === "png"
            ? ["-png", "-singlefile", "-cropbox", "-r", String(request.pngDpi), croppedPath, join(staging, "figure")]
            : ["-svg", "-f", "1", "-l", "1", croppedPath, outputPath];
        await execute(renderer.resolvedPath, renderer.args, { encoding: "utf8", maxBuffer: 1024 * 1024 });
        if (!(await lstat(outputPath)).isFile()) throw new Error("output_not_file");
        const bytes = await readFile(outputPath);
        let pixelWidth: number | null = null,
          pixelHeight: number | null = null;
        if (renderer.format === "png") {
          if (
            bytes.length < 33 ||
            !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
            bytes.toString("ascii", 12, 16) !== "IHDR"
          )
            throw new Error("invalid_png");
          pixelWidth = bytes.readUInt32BE(16);
          pixelHeight = bytes.readUInt32BE(20);
          if (
            pixelWidth !== Math.ceil((request.crop.width * request.pngDpi!) / 72) ||
            pixelHeight !== Math.ceil((request.crop.height * request.pngDpi!) / 72)
          )
            throw new Error("png_geometry_mismatch");
        } else {
          const svg = bytes.toString("utf8");
          const root = svg.match(/<svg\b[^>]*>/)?.[0];
          if (!root || !svg.includes("</svg>")) throw new Error("invalid_svg");
          const width = Number(root.match(/\bwidth="([\d.]+)pt"/)?.[1]),
            height = Number(root.match(/\bheight="([\d.]+)pt"/)?.[1]);
          if (
            Math.abs(width - request.crop.width) > 0.001 ||
            Math.abs(height - request.crop.height) > 0.001 ||
            !Number.isFinite(width) ||
            !Number.isFinite(height)
          )
            throw new Error("svg_geometry_mismatch");
        }
        const file = `figure.${renderer.format}`;
        await writeFile(join(request.destination, file), bytes, { flag: "wx", mode: 0o600 });
        manifest.outputs.push({
          format: renderer.format,
          file,
          sha256: sha256(bytes),
          bytes: bytes.length,
          pixelWidth,
          pixelHeight,
        });
      } catch {
        manifest.errors.push({ format: renderer.format, code: "renderer_failed_or_output_invalid" });
      }
    }
  } catch {
    for (const format of request.formats)
      if (
        !manifest.outputs.some((output) => output.format === format) &&
        !manifest.errors.some((error) => error.format === format)
      )
        manifest.errors.push({ format, code: "region_preparation_failed" });
  } finally {
    if (staging !== undefined) await rm(staging, { recursive: true, force: true });
  }
  manifest.status =
    manifest.outputs.length === request.formats.length
      ? "complete"
      : manifest.outputs.length > 0
        ? "partial"
        : "failed";
  await writeFile(join(request.destination, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  return manifest;
}
