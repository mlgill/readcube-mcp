import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";

export type DownloadCheck = {
  path: string;
  expectedBytes: number | null;
  expectedSha256: string | null;
  expectedType: "pdf" | "other";
};

/** Local byte checks only: no network, parsing, library access, or file writes. */
export async function verifyDownload(input: DownloadCheck) {
  if (!isAbsolute(input.path)) throw new Error("An absolute file path is required.");
  if (input.expectedBytes !== null && (!Number.isSafeInteger(input.expectedBytes) || input.expectedBytes < 0)) {
    throw new Error("expectedBytes must be a nonnegative safe integer or null.");
  }
  if (input.expectedSha256 !== null && !/^[a-f0-9]{64}$/i.test(input.expectedSha256)) {
    throw new Error("expectedSha256 must contain 64 hexadecimal characters or be null.");
  }
  // Nonblocking open lets us reject pipes instead of waiting for a writer.
  const file = await open(input.path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile()) throw new Error("The selected path is not a regular file.");
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let bytes = 0;
    let header = Buffer.alloc(0);
    while (true) {
      const read = await file.read(buffer, 0, buffer.length, null);
      if (read.bytesRead === 0) break;
      const chunk = buffer.subarray(0, read.bytesRead);
      if (header.length < 5) header = Buffer.concat([header, chunk]).subarray(0, 5);
      hash.update(chunk);
      bytes += read.bytesRead;
    }
    const after = await file.stat();
    const sha256 = hash.digest("hex");
    const checks = {
      nonempty: bytes > 0,
      stableDuringRead:
        before.size === after.size &&
        bytes === after.size &&
        before.mtimeMs === after.mtimeMs &&
        before.ctimeMs === after.ctimeMs,
      pdfHeader: input.expectedType === "pdf" ? header.toString("ascii") === "%PDF-" : null,
      expectedBytes: input.expectedBytes === null ? null : bytes === input.expectedBytes,
      expectedSha256: input.expectedSha256 === null ? null : sha256 === input.expectedSha256.toLowerCase(),
    };
    return {
      path: input.path,
      bytes,
      sha256,
      checks,
      passedAvailableChecks: Object.values(checks).every((check) => check !== false),
      sourceIntegrityVerified: checks.stableDuringRead && checks.expectedSha256 === true,
      contentValidation:
        "not performed; a PDF header alone does not prove a readable, complete, or correctly identified document",
    };
  } finally {
    await file.close();
  }
}
