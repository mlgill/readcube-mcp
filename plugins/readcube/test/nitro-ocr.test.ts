import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, realpath, rm, mkdir, stat, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument, degrees } from "pdf-lib";
import { runInspection, runNitroOcr, sha256, localCommand, type Command } from "../src/nitro-ocr.js";

async function executable(name: string) {
  for (const directory of process.env.PATH === undefined ? [] : process.env.PATH.split(":")) {
    try {
      return await realpath(join(directory, name));
    } catch {
      /* absence is explicitly skipped below */
    }
  }
  return null;
}
const pdftotext = await executable("pdftotext");
const skip = pdftotext === null ? "installed pdftotext unavailable; no installation attempted" : false;
test("packaged OCR helper runs without project dependencies and rejects incomplete requests", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "readcube-ocr-package-")));
  t.after(() => rm(directory, { recursive: true }));
  const entry = join(directory, "nitro-ocr.mjs");
  await copyFile(new URL("../dist/nitro-ocr.js", import.meta.url), entry);
  const result = await localCommand(process.execPath, [entry, "--help"], { encoding: "utf8", maxBuffer: 10000 });
  assert.match(result.stdout, /Local PDFs only; no network or ReadCube writes/);
  const request = join(directory, "invalid.json");
  await writeFile(request, "{}", { flag: "wx", mode: 0o600 });
  await assert.rejects(localCommand(process.execPath, [entry, "ocr", request], { encoding: "utf8", maxBuffer: 10000 }));
});
async function fixture(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "readcube-ocr-test-")));
  t.after(() => rm(directory, { recursive: true }));
  const pdf = await PDFDocument.create();
  pdf.addPage([300, 400]).drawText("Native text must survive", { x: 20, y: 200, size: 12 });
  pdf.addPage([300, 400]);
  const bytes = Buffer.from(await pdf.save());
  const sourcePath = join(directory, "source.pdf");
  await writeFile(sourcePath, bytes, { flag: "wx", mode: 0o600 });
  const app = join(directory, "Nitro Test.app");
  await mkdir(app);
  const input = {
    schemaVersion: 1 as const,
    sourcePath,
    destinationDirectory: join(directory, "inspection"),
    expectedSha256: sha256(bytes),
    pdftotextPath: pdftotext!,
    maxFileBytes: 1000000,
    maxPages: 10,
    maxTextBytes: 100000,
  };
  const ocr = {
    ...input,
    destinationDirectory: join(directory, "ocr"),
    nitroApplicationPath: app,
    pages: [2],
    visualReviewConfirmed: true as const,
  };
  return { directory, pdf, bytes, input, ocr };
}
test(
  "inspection reports text per page, leaves the source PDF unchanged and refuses to overwrite an earlier report",
  { skip },
  async (t) => {
    const f = await fixture(t);
    const report = await runInspection(f.input, localCommand);
    assert.deepEqual(
      report.inspection.pageText.map((p) => p.status),
      ["text-present", "textless-review-required"],
    );
    assert.equal(report.libraryWritten, false);
    assert.equal(sha256(await readFile(f.input.sourcePath)), f.input.expectedSha256);
    assert.equal((await stat(join(f.input.destinationDirectory, "inspection.json"))).mode & 0o777, 0o600);
    await assert.rejects(runInspection(f.input, localCommand), /EEXIST/);
  },
);
function fakeApp(mode: "success" | "failure" | "rotated", calls: string[]): Command {
  return async (file, args, options) => {
    calls.push(file);
    if (file === "/usr/libexec/PlistBuddy")
      return {
        stdout: args[1]!.includes("Identifier") ? "com.gonitro.NitroPDFPro-setapp" : "test-version",
        stderr: "",
      };
    if (file === "/usr/bin/osascript") {
      assert.equal(JSON.parse(await readFile(join(args[1]!, "..", "dispatch.json"), "utf8")).status, "outcome-unknown");
      if (mode === "failure") throw new Error("ambiguous native failure");
      const pdf = await PDFDocument.load(await readFile(args[1]!));
      assert.equal(pdf.getPageCount(), 1); // native text never enters Nitro
      pdf.getPage(0).drawText("OCR test result", { x: 20, y: 200, size: 12 });
      if (mode === "rotated") pdf.getPage(0).setRotation(degrees(90));
      await writeFile(args[1]!, await pdf.save());
      return { stdout: "ocr-saved\n", stderr: "" };
    }
    return localCommand(file, args, options);
  };
}
test("mocked native execution records provenance but never claims visual or live acceptance", { skip }, async (t) => {
  const f = await fixture(t);
  const calls: string[] = [];
  const receipt = await runNitroOcr(f.ocr, fakeApp("success", calls), "darwin");
  assert.equal(receipt.status, "ready-for-visual-review");
  assert.equal(receipt.visualReview, "pending");
  assert.equal(receipt.originalPreserved, true);
  assert.equal(receipt.libraryWritten, false);
  assert.equal(calls.filter((c) => c === "/usr/bin/osascript").length, 1);
  await assert.rejects(runNitroOcr(f.ocr, fakeApp("success", calls), "darwin"), /EEXIST/);
  assert.equal(calls.filter((c) => c === "/usr/bin/osascript").length, 1);
});
for (const mode of ["failure", "rotated"] as const)
  test(`native ${mode} is retained and never retried`, { skip }, async (t) => {
    const f = await fixture(t);
    const calls: string[] = [];
    await assert.rejects(runNitroOcr(f.ocr, fakeApp(mode, calls), "darwin"));
    const failure = JSON.parse(await readFile(join(f.ocr.destinationDirectory, "failure.json"), "utf8"));
    assert.equal(failure.status, "outcome-unknown");
    assert.equal(sha256(await readFile(f.input.sourcePath)), f.input.expectedSha256);
    await assert.rejects(runNitroOcr(f.ocr, fakeApp(mode, calls), "darwin"), /EEXIST/);
    assert.equal(calls.filter((c) => c === "/usr/bin/osascript").length, 1);
  });
test("wrong platform and pre-existing native text stop before native dispatch", { skip }, async (t) => {
  const f = await fixture(t);
  const calls: string[] = [];
  await assert.rejects(runNitroOcr(f.ocr, fakeApp("success", calls), "linux"), /macos_required/);
  assert.equal(calls.length, 0);
  await assert.rejects(
    runNitroOcr({ ...f.ocr, pages: [1] }, fakeApp("success", calls), "darwin"),
    /existing_text_preserved/,
  );
  assert.equal(calls.includes("/usr/bin/osascript"), false);
});
