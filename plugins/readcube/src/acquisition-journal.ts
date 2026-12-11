import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  acquisitionDocumentSchema,
  acquisitionInputSchema,
  acquisitionDirectoryIdentity,
  acquisitionCoverage,
  acquisitionIdentityVerification,
  publicationIdentity,
  syncDirectory,
  type AcquisitionInput,
  type AcquisitionPublication,
  type AcquisitionReceipt,
  type DocumentAcquisitions,
} from "./acquisition.js";
import { inspectAttachmentFile } from "./attachment.js";
import { ReadCubeError } from "./readcube.js";
import { sourceProvenance } from "./source-provenance.js";

const hash = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
function need(ok: unknown, code: string): asserts ok {
  if (!ok) throw new ReadCubeError(code);
}
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const decimal = z.string().regex(/^(?:0|[1-9][0-9]*)$/);
const timestamp = z.iso.datetime({ precision: 3 });
const directoryIdentitySchema = z.object({ dev: decimal, ino: decimal }).strict();
const fileIdentitySchema = directoryIdentitySchema.extend({ size: decimal, mtimeNs: decimal }).strict();
const previewSchema = z
  .object({
    planToken: z.uuid(),
    document: acquisitionDocumentSchema,
    approvedOrigins: acquisitionInputSchema.shape.approvedOrigins,
    expectedBytes: acquisitionInputSchema.shape.expectedBytes,
    expectedSha256: acquisitionInputSchema.shape.expectedSha256,
    checkedSources: acquisitionInputSchema.shape.checkedSources,
    supplementCoverage: acquisitionInputSchema.shape.supplementCoverage,
    discoveryBoundary: z.string().min(1),
    requiresConfirmation: z.literal(true),
  })
  .strict();
const headerSchema = z
  .object({
    schema_version: z.literal(2),
    status: z.literal("started"),
    attempt_id: z.uuid(),
    observed_at: timestamp,
    paper_title: z.string().trim().min(1).max(2000),
    preview: previewSchema,
    sourceKind: acquisitionInputSchema.shape.sourceKind,
    sourceUrlSha256: digest,
    directory_identity: directoryIdentitySchema,
    journal_identity: directoryIdentitySchema,
  })
  .strict();
const publicationSchema = z
  .object({
    planToken: z.uuid(),
    document: acquisitionDocumentSchema,
    bytes: z.number().int().positive(),
    sha256: digest,
    pages: z.number().int().positive().nullable(),
    fileIdentity: fileIdentitySchema,
    directoryIdentity: directoryIdentitySchema,
    sourceKind: acquisitionInputSchema.shape.sourceKind,
    sourceUrlSha256: digest,
    expectedBytes: acquisitionInputSchema.shape.expectedBytes,
    expectedSha256: acquisitionInputSchema.shape.expectedSha256,
    checkedSources: acquisitionInputSchema.shape.checkedSources,
    supplementCoverage: acquisitionInputSchema.shape.supplementCoverage,
  })
  .strict();
const checkpointSchema = z
  .object({
    schema_version: z.literal(2),
    status: z.literal("validated-before-publication"),
    attempt_id: z.uuid(),
    observed_at: timestamp,
    started_sha256: digest,
    checkpoint: publicationSchema,
  })
  .strict();
const receiptSchema = z
  .object({
    status: z.enum(["verified-local", "failed"]),
    path: z.string().min(1),
    bytes: z.number().int().positive().nullable(),
    sha256: digest.nullable(),
    version: acquisitionDocumentSchema.shape.version,
    role: acquisitionDocumentSchema.shape.role,
    sourceKind: acquisitionInputSchema.shape.sourceKind,
    sourceUrl: z.string().url(),
    sourceUrlSha256: digest,
    checkedSources: acquisitionInputSchema.shape.checkedSources,
    supplementCoverage: z.string().min(1),
    reason: z.string().nullable(),
    identityVerification: z.string().min(1),
    libraryWritten: z.literal(false),
    retryAllowed: z.literal(false),
  })
  .strict();
const finishedSchema = z
  .object({
    schema_version: z.literal(2),
    status: z.literal("finished"),
    attempt_id: z.uuid(),
    observed_at: timestamp,
    checkpoint_sha256: digest.nullable(),
    receipt: receiptSchema,
  })
  .strict();
type Header = z.infer<typeof headerSchema>;
type Preview = Awaited<ReturnType<DocumentAcquisitions["preview"]>>;

/** A private attempt journal, not a network retry or attachment authorization. */
export class AcquisitionJournal {
  #checkpointHash: string | null = null;
  #closed = false;
  private constructor(
    private readonly file: FileHandle,
    private readonly header: Header,
    private readonly headerHash: string,
  ) {}
  static async create(directory: string, title: string, preview: Preview, input: AcquisitionInput) {
    const directoryIdentity = await acquisitionDirectoryIdentity(directory);
    need(preview.document.path === join(directory, preview.document.fileName), "journal_destination_scope_mismatch");
    const file = await open(join(directory, "acquisition.jsonl"), "wx", 0o600);
    try {
      const stat = await file.stat({ bigint: true });
      const header = headerSchema.parse({
        schema_version: 2,
        status: "started",
        attempt_id: preview.planToken,
        observed_at: new Date().toISOString(),
        paper_title: title,
        preview,
        sourceKind: input.sourceKind,
        sourceUrlSha256: sourceProvenance(new URL(input.document.sourceUrl!)).sourceUrlSha256,
        directory_identity: directoryIdentity,
        journal_identity: { dev: stat.dev.toString(), ino: stat.ino.toString() },
      });
      const line = JSON.stringify(header) + "\n";
      await file.writeFile(line);
      await file.sync();
      await syncDirectory(directory);
      return new AcquisitionJournal(file, header, hash(line));
    } catch (error) {
      await file.close();
      throw error;
    }
  }
  async beforePublish(value: AcquisitionPublication) {
    need(!this.#closed && this.#checkpointHash === null, "journal_checkpoint_already_recorded");
    const checkpoint = publicationSchema.parse(value);
    validateBinding(this.header, checkpoint);
    const record = checkpointSchema.parse({
      schema_version: 2,
      status: "validated-before-publication",
      attempt_id: this.header.attempt_id,
      observed_at: new Date().toISOString(),
      started_sha256: this.headerHash,
      checkpoint,
    });
    const line = JSON.stringify(record) + "\n";
    await this.file.writeFile(line);
    await this.file.sync();
    this.#checkpointHash = hash(line);
  }
  async finish(receipt: AcquisitionReceipt) {
    need(!this.#closed, "journal_closed");
    const observedAt = new Date().toISOString();
    const row = finishedSchema.parse({
      schema_version: 2,
      status: "finished",
      attempt_id: this.header.attempt_id,
      observed_at: observedAt,
      checkpoint_sha256: this.#checkpointHash,
      receipt,
    });
    await this.file.writeFile(JSON.stringify(row) + "\n");
    await this.file.sync();
    return observedAt;
  }
  async close() {
    if (!this.#closed) {
      this.#closed = true;
      await this.file.close();
    }
  }
}

function safeProvenance(value: string) {
  const url = new URL(value);
  return (
    url.protocol === "https:" && !url.username && !url.password && !url.hash && sourceProvenance(url).url === value
  );
}
function validateBinding(header: Header, checkpoint: AcquisitionPublication) {
  need(
    header.attempt_id === header.preview.planToken && checkpoint.planToken === header.attempt_id,
    "journal_attempt_mismatch",
  );
  need(isDeepStrictEqual(header.preview.document, checkpoint.document), "journal_document_mismatch");
  need(isDeepStrictEqual(header.directory_identity, checkpoint.directoryIdentity), "journal_directory_mismatch");
  need(
    header.sourceKind === checkpoint.sourceKind && header.sourceUrlSha256 === checkpoint.sourceUrlSha256,
    "journal_source_mismatch",
  );
  need(
    header.preview.expectedBytes === checkpoint.expectedBytes &&
      header.preview.expectedSha256 === checkpoint.expectedSha256,
    "journal_expected_integrity_mismatch",
  );
  need(
    isDeepStrictEqual(header.preview.checkedSources, checkpoint.checkedSources) &&
      header.preview.supplementCoverage === checkpoint.supplementCoverage,
    "journal_coverage_mismatch",
  );
  need(
    checkpoint.bytes <= checkpoint.document.maxBytes && String(checkpoint.bytes) === checkpoint.fileIdentity.size,
    "journal_size_mismatch",
  );
  need(
    checkpoint.expectedBytes === null || checkpoint.bytes === checkpoint.expectedBytes,
    "journal_source_integrity_mismatch",
  );
  need(
    checkpoint.expectedSha256 === null || checkpoint.sha256 === checkpoint.expectedSha256.toLowerCase(),
    "journal_source_integrity_mismatch",
  );
  need(
    checkpoint.document.sourceUrl !== null &&
      safeProvenance(checkpoint.document.sourceUrl) &&
      checkpoint.checkedSources.every((row) => safeProvenance(row.url)),
    "journal_unsafe_source_provenance",
  );
  need(
    checkpoint.document.role === "primary"
      ? checkpoint.document.mediaType === "pdf" && checkpoint.document.version !== "supplement"
      : checkpoint.document.version === "supplement",
    "journal_role_version_mismatch",
  );
}

const journalLimit = 1024 * 1024;
async function readJournal(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = await file.stat({ bigint: true });
    need(before.isFile() && before.size > 0n && before.size <= BigInt(journalLimit), "journal_size_or_type_invalid");
    const chunks: Buffer[] = [];
    let size = 0;
    const buffer = Buffer.alloc(65536);
    while (true) {
      const read = await file.read(buffer, 0, Math.min(buffer.length, journalLimit - size + 1), null);
      if (!read.bytesRead) break;
      size += read.bytesRead;
      need(size <= journalLimit, "journal_size_or_type_invalid");
      chunks.push(Buffer.from(buffer.subarray(0, read.bytesRead)));
    }
    const after = await file.stat({ bigint: true }),
      named = await lstat(path, { bigint: true });
    need(
      !named.isSymbolicLink() &&
        before.dev === named.dev &&
        before.ino === named.ino &&
        before.size === after.size &&
        before.mtimeNs === after.mtimeNs &&
        before.ctimeNs === after.ctimeNs &&
        BigInt(size) === before.size,
      "journal_changed_during_inspection",
    );
    const bytes = Buffer.concat(chunks),
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return {
      text,
      sha256: hash(bytes),
      identity: { dev: before.dev.toString(), ino: before.ino.toString() },
      size: before.size.toString(),
      mtimeNs: before.mtimeNs.toString(),
    };
  } finally {
    await file.close();
  }
}

export type AcquisitionRecoveryReport = {
  schema_version: 1;
  status: "verified-recovered-local" | "verified-local" | "uncertain";
  reason: string | null;
  inspected_at: string;
  attempt_directory: string;
  journal_sha256: string | null;
  attempt_id: string | null;
  download_observed_at: string | null;
  validated_at: string | null;
  paper_title: string | null;
  publication: AcquisitionPublication | null;
  independentExpectedBytes: number | null;
  independentExpectedSha256: string | null;
  expectedBytesMatched: boolean | null;
  expectedSha256Matched: boolean | null;
  sourceIntegrityVerified: boolean;
  localCheckpointIntegrityVerified: boolean;
  libraryWritten: false;
  networkAccessed: false;
  originalFilesModified: false;
  retryAllowed: false;
};

/** Offline inspection only. A completed parser read without a durable checkpoint
 * never establishes success, including legacy started-only attempts. */
export async function inspectAcquisitionAttempt(
  directory: string,
  afterFileInspection: (() => Promise<void>) | null,
): Promise<AcquisitionRecoveryReport> {
  const report: AcquisitionRecoveryReport = {
    schema_version: 1,
    status: "uncertain",
    reason: null,
    inspected_at: new Date().toISOString(),
    attempt_directory: directory,
    journal_sha256: null,
    attempt_id: null,
    download_observed_at: null,
    validated_at: null,
    paper_title: null,
    publication: null,
    independentExpectedBytes: null,
    independentExpectedSha256: null,
    expectedBytesMatched: null,
    expectedSha256Matched: null,
    sourceIntegrityVerified: false,
    localCheckpointIntegrityVerified: false,
    libraryWritten: false,
    networkAccessed: false,
    originalFilesModified: false,
    retryAllowed: false,
  };
  try {
    need(isAbsolute(directory) && resolve(directory) === directory, "absolute_canonical_attempt_directory_required");
    const directoryIdentity = await acquisitionDirectoryIdentity(directory),
      journalPath = join(directory, "acquisition.jsonl");
    const journal = await readJournal(journalPath);
    report.journal_sha256 = journal.sha256;
    need(journal.text.endsWith("\n"), "journal_truncated");
    const lines = journal.text.slice(0, -1).split("\n");
    need(lines.length >= 1 && lines.length <= 3 && lines.every((line) => line.length > 0), "journal_sequence_invalid");
    const rows: unknown[] = lines.map((line) => JSON.parse(line));
    const first = rows[0];
    need(
      typeof first === "object" && first !== null && "schema_version" in first && first.schema_version === 2,
      "legacy_journal_lacks_durable_publication_proof",
    );
    const header = headerSchema.parse(first);
    need(
      isDeepStrictEqual(header.directory_identity, directoryIdentity) &&
        isDeepStrictEqual(header.journal_identity, journal.identity),
      "journal_or_directory_substituted",
    );
    report.attempt_id = header.attempt_id;
    report.paper_title = header.paper_title;
    need(lines.length >= 2, "journal_lacks_durable_publication_checkpoint");
    const validated = checkpointSchema.parse(rows[1]);
    need(
      validated.attempt_id === header.attempt_id && validated.started_sha256 === hash(lines[0]! + "\n"),
      "journal_checkpoint_binding_mismatch",
    );
    need(Date.parse(validated.observed_at) >= Date.parse(header.observed_at), "journal_timestamp_order_invalid");
    const checkpoint = validated.checkpoint;
    validateBinding(header, checkpoint);
    need(
      checkpoint.document.path === join(directory, checkpoint.document.fileName) &&
        checkpoint.document.fileName !== "acquisition.jsonl",
      "journal_destination_scope_mismatch",
    );
    let finished: z.infer<typeof finishedSchema> | null = null;
    if (lines.length === 3) {
      finished = finishedSchema.parse(rows[2]);
      need(
        finished.attempt_id === header.attempt_id && finished.checkpoint_sha256 === hash(lines[1]! + "\n"),
        "journal_finished_binding_mismatch",
      );
      need(Date.parse(finished.observed_at) >= Date.parse(validated.observed_at), "journal_timestamp_order_invalid");
      const receipt = finished.receipt;
      need(receipt.status === "verified-local" && receipt.reason === null, "journal_contradictory_finished_receipt");
      need(
        receipt.path === checkpoint.document.path &&
          receipt.bytes === checkpoint.bytes &&
          receipt.sha256 === checkpoint.sha256 &&
          receipt.role === checkpoint.document.role &&
          receipt.version === checkpoint.document.version &&
          receipt.sourceKind === checkpoint.sourceKind &&
          receipt.sourceUrl === checkpoint.document.sourceUrl &&
          receipt.sourceUrlSha256 === checkpoint.sourceUrlSha256 &&
          isDeepStrictEqual(receipt.checkedSources, checkpoint.checkedSources),
        "journal_finished_receipt_mismatch",
      );
      need(
        receipt.supplementCoverage === acquisitionCoverage(checkpoint.supplementCoverage) &&
          receipt.identityVerification === acquisitionIdentityVerification,
        "journal_finished_provenance_mismatch",
      );
    }
    need(
      isDeepStrictEqual(await publicationIdentity(checkpoint.document.path), checkpoint.fileIdentity),
      "publication_file_substituted_or_changed",
    );
    const inspection = await inspectAttachmentFile(checkpoint.document);
    need(
      inspection.local.bytes === checkpoint.bytes &&
        inspection.local.sha256 === checkpoint.sha256 &&
        inspection.local.pages === checkpoint.pages,
      "publication_bytes_or_parser_mismatch",
    );
    // Explicit audit/test observer, never read from journal data or a CLI flag.
    // All file, directory and journal invariants are checked again afterwards.
    if (afterFileInspection !== null) await afterFileInspection();
    need(
      isDeepStrictEqual(await publicationIdentity(checkpoint.document.path), checkpoint.fileIdentity) &&
        isDeepStrictEqual(await acquisitionDirectoryIdentity(directory), directoryIdentity),
      "publication_changed_during_inspection",
    );
    const after = await readJournal(journalPath);
    need(
      after.sha256 === journal.sha256 &&
        isDeepStrictEqual(after.identity, journal.identity) &&
        after.size === journal.size &&
        after.mtimeNs === journal.mtimeNs,
      "journal_changed_during_inspection",
    );
    report.status = finished === null ? "verified-recovered-local" : "verified-local";
    report.download_observed_at = finished === null ? null : finished.observed_at;
    report.validated_at = validated.observed_at;
    report.publication = checkpoint;
    report.independentExpectedBytes = checkpoint.expectedBytes;
    report.independentExpectedSha256 = checkpoint.expectedSha256;
    report.expectedBytesMatched =
      checkpoint.expectedBytes === null ? null : checkpoint.expectedBytes === checkpoint.bytes;
    report.expectedSha256Matched =
      checkpoint.expectedSha256 === null ? null : checkpoint.expectedSha256.toLowerCase() === checkpoint.sha256;
    report.sourceIntegrityVerified = checkpoint.expectedSha256 !== null;
    report.localCheckpointIntegrityVerified = true;
  } catch (error) {
    report.reason = error instanceof ReadCubeError ? error.code : "acquisition_reconciliation_unverified";
  }
  return report;
}

export async function reconcileAcquisition(directory: string, reportPath: string) {
  need(
    isAbsolute(directory) && resolve(directory) === directory && (await realpath(directory)) === directory,
    "absolute_canonical_attempt_directory_required",
  );
  await acquisitionDirectoryIdentity(directory);
  need(
    isAbsolute(reportPath) &&
      resolve(reportPath) === reportPath &&
      (await realpath(dirname(reportPath))) === dirname(reportPath),
    "absolute_canonical_report_path_required",
  );
  need(reportPath !== directory && !reportPath.startsWith(directory + sep), "separate_recovery_report_required");
  const report = await inspectAcquisitionAttempt(directory, null);
  const file = await open(reportPath, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(report, null, 2) + "\n");
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDirectory(dirname(reportPath));
  return report;
}
