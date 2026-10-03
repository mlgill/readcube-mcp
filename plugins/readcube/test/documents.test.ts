import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyDownload } from "../src/documents.js";

test("verifies bytes and hash without claiming PDF content validity", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "readcube-test-"));
  t.after(() => rm(directory, { recursive: true }));
  const path = join(directory, "sample.pdf");
  const data = Buffer.from("%PDF-1.7\nnot a complete PDF");
  await writeFile(path, data);
  const result = await verifyDownload({ path, expectedBytes: data.length, expectedSha256: createHash("sha256").update(data).digest("hex"), expectedType: "pdf" });
  assert.equal(result.passedAvailableChecks, true);
  assert.equal(result.sourceIntegrityVerified, true);
  assert.match(result.contentValidation, /not performed/);
  const unknown = await verifyDownload({ path, expectedBytes: null, expectedSha256: null, expectedType: "pdf" });
  assert.equal(unknown.sourceIntegrityVerified, false);
  assert.equal(unknown.checks.expectedBytes, null);
  const mismatch = await verifyDownload({ path, expectedBytes: data.length + 1, expectedSha256: "0".repeat(64), expectedType: "pdf" });
  assert.equal(mismatch.passedAvailableChecks, false);
  assert.equal(mismatch.checks.expectedSha256, false);
});

test("rejects empty files and HTML disguised as PDF, permits non-PDF supplements", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "readcube-test-"));
  t.after(() => rm(directory, { recursive: true }));
  const path = join(directory, "download.pdf");
  for (const data of ["", "<html>Login required</html>"]) {
    await writeFile(path, data);
    const result = await verifyDownload({ path, expectedBytes: null, expectedSha256: null, expectedType: "pdf" });
    assert.equal(result.passedAvailableChecks, false);
  }
  await writeFile(path, "supplemental data");
  const result = await verifyDownload({ path, expectedBytes: null, expectedSha256: null, expectedType: "other" });
  assert.equal(result.checks.pdfHeader, null);
  assert.equal(result.passedAvailableChecks, true);
  await assert.rejects(verifyDownload({ path: directory, expectedBytes: null, expectedSha256: null, expectedType: "other" }));
  await assert.rejects(verifyDownload({ path: join(directory, "missing"), expectedBytes: null, expectedSha256: null, expectedType: "other" }));
});

test("requires explicit valid expectations and an absolute path", async () => {
  await assert.rejects(verifyDownload({ path: "relative.pdf", expectedBytes: null, expectedSha256: null, expectedType: "pdf" }));
  await assert.rejects(verifyDownload({ path: "/unused", expectedBytes: -1, expectedSha256: null, expectedType: "pdf" }));
  await assert.rejects(verifyDownload({ path: "/unused", expectedBytes: null, expectedSha256: "bad", expectedType: "pdf" }));
});
