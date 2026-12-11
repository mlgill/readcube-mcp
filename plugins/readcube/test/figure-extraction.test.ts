import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";
import { test, type TestContext } from "node:test";
import { PDFDocument, degrees, rgb } from "pdf-lib";
import { popplerTool } from "./poppler.js";
import { extractFigure, sha256, type FigureExtractionRequest } from "../src/figure-extraction.js";

const execute = promisify(execFile);
const ppm = popplerTool("pdftoppm"),
  cairo = popplerTool("pdftocairo");
async function directory(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "readcube-figure-test-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
async function fixture(t: TestContext, angle = 0) {
  const dir = await directory(t),
    pdf = await PDFDocument.create();
  // The first page must not leak into the selected second-page output.
  pdf.addPage([100, 100]).drawRectangle({ x: 0, y: 0, width: 100, height: 100, color: rgb(0, 1, 0) });
  const page = pdf.addPage([220, 320]);
  page.setMediaBox(-10, -20, 220, 320);
  page.setCropBox(20, 30, 160, 240);
  page.setRotation(degrees(angle));
  page.drawRectangle({ x: 50, y: 80, width: 40, height: 60, color: rgb(1, 0, 0) });
  page.drawRectangle({ x: 50, y: 80, width: 40, height: 30, color: rgb(0, 0, 1) });
  const bytes = await pdf.save(),
    localPdf = join(dir, "original with spaces;$.pdf");
  await writeFile(localPdf, bytes);
  const crops: Record<number, FigureExtractionRequest["crop"]> = {
    0: { x: 30, y: 130, width: 40, height: 60 },
    90: { x: 50, y: 30, width: 60, height: 40 },
    180: { x: 90, y: 50, width: 40, height: 60 },
    270: { x: 130, y: 90, width: 60, height: 40 },
  };
  const request: FigureExtractionRequest = {
    localPdf,
    sourceSha256: sha256(bytes),
    physicalPage: 2,
    crop: crops[angle]!,
    formats: ["png", "svg"],
    pngDpi: 144,
    provenance: {
      sourceId: "synthetic:test",
      citation: "Synthetic colored rectangles, test fixture",
      version: null,
      sourceUrl: null,
      figureLabel: "region A",
    },
    destination: join(dir, "new output ;$"),
    pdftoppmPath: ppm,
    pdftocairoPath: cairo,
  };
  return { dir, pdf, page, bytes, request };
}

// Decode actual Poppler RGB/RGBA PNG output without adding an imaging dependency.
function pngPixels(bytes: Buffer) {
  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20);
  assert.equal(bytes[24], 8);
  assert.equal(bytes[28], 0);
  const channels = bytes[25] === 2 ? 3 : bytes[25] === 6 ? 4 : 0;
  assert.ok(channels > 0);
  const chunks: Buffer[] = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset),
      type = bytes.toString("ascii", offset + 4, offset + 8);
    if (type === "IDAT") chunks.push(bytes.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks)),
    stride = width * channels,
    decoded = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? decoded[y * stride + x - channels]! : 0;
      const up = y > 0 ? decoded[(y - 1) * stride + x]! : 0;
      const diagonal = y > 0 && x >= channels ? decoded[(y - 1) * stride + x - channels]! : 0;
      const p = left + up - diagonal,
        a = Math.abs(p - left),
        b = Math.abs(p - up),
        c = Math.abs(p - diagonal);
      const predictor =
        filter === 0
          ? 0
          : filter === 1
            ? left
            : filter === 2
              ? up
              : filter === 3
                ? Math.floor((left + up) / 2)
                : filter === 4
                  ? a <= b && a <= c
                    ? left
                    : b <= c
                      ? up
                      : diagonal
                  : NaN;
      assert.ok(Number.isFinite(predictor));
      decoded[y * stride + x] = (raw[y * (stride + 1) + 1 + x]! + predictor) & 255;
    }
  }
  return {
    width,
    height,
    pixel: (x: number, y: number) => [...decoded.subarray((y * width + x) * channels, (y * width + x) * channels + 3)],
  };
}

test("actual PNG pixels and native SVG preserve cropped content at all rotations and offset boxes", async (t) => {
  for (const angle of [0, 90, 180, 270]) {
    const { request, bytes } = await fixture(t, angle),
      originalStat = await lstat(request.localPdf);
    const manifest = await extractFigure(request);
    assert.equal(manifest.status, "complete", JSON.stringify(manifest.errors));
    assert.deepEqual(await readFile(request.localPdf), Buffer.from(bytes));
    assert.equal((await lstat(request.localPdf)).mtimeMs, originalStat.mtimeMs);
    assert.equal(manifest.source.sha256, request.sourceSha256);
    assert.deepEqual(manifest.geometry.nativeCrop, { x: 50, y: 80, width: 40, height: 60 });
    const pixels = pngPixels(await readFile(join(request.destination, "figure.png")));
    assert.equal(pixels.width, request.crop.width * 2);
    assert.equal(pixels.height, request.crop.height * 2);
    const positions: Record<number, [number, number]> = { 0: [20, 90], 90: [30, 20], 180: [20, 30], 270: [90, 20] };
    assert.deepEqual(pixels.pixel(...positions[angle]!), [0, 0, 255], `blue orientation at ${angle}`);
    const svg = await readFile(join(request.destination, "figure.svg"), "utf8");
    assert.match(svg, /<path\b/);
    assert.doesNotMatch(svg, /<image\b/);
    for (const output of manifest.outputs)
      assert.equal(output.sha256, sha256(await readFile(join(request.destination, output.file))));
    assert.ok(manifest.renderers.every((renderer) => renderer.version?.includes("version")));
    assert.deepEqual(JSON.parse(await readFile(join(request.destination, "manifest.json"), "utf8")), manifest);
    assert.deepEqual((await readdir(request.destination)).sort(), ["figure.png", "figure.svg", "manifest.json"]);
  }
});

test("existing directory, file, symlink, source and concurrent destination reservations cannot be clobbered", async (t) => {
  const { dir, request } = await fixture(t);
  await mkdir(request.destination);
  await writeFile(join(request.destination, "sentinel"), "keep");
  await assert.rejects(extractFigure(request), /destination_must_be_new/);
  assert.equal(await readFile(join(request.destination, "sentinel"), "utf8"), "keep");
  await assert.rejects(extractFigure({ ...request, destination: request.localPdf }), /destination_must_be_new/);
  const link = join(dir, "link");
  await symlink(request.destination, link);
  await assert.rejects(extractFigure({ ...request, destination: link }), /destination_must_be_new/);
  const concurrent = { ...request, destination: join(dir, "concurrent") };
  const results = await Promise.allSettled([extractFigure(concurrent), extractFigure(concurrent)]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(sha256(await readFile(request.localPdf)), request.sourceSha256);
});

test("CLI help is offline; valid extraction succeeds and failed requests exit nonzero", async (t) => {
  const cli = join(import.meta.dirname, "../scripts/extract-figure.ts");
  assert.match((await execute(process.execPath, ["--import", "tsx", cli, "--help"])).stdout, /one-based physical page/);
  await assert.rejects(execute(process.execPath, ["--import", "tsx", cli]));
  const { dir, request } = await fixture(t),
    requestPath = join(dir, "request.json");
  await writeFile(requestPath, JSON.stringify(request));
  assert.equal(
    JSON.parse((await execute(process.execPath, ["--import", "tsx", cli, requestPath])).stdout).status,
    "complete",
  );
  await assert.rejects(execute(process.execPath, ["--import", "tsx", cli, requestPath]), /destination_must_be_new/);
});
