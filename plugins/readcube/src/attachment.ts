import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { PDFDocument } from "pdf-lib";
import { inflateRawSync } from "node:zlib";
import { normalizeDoi } from "./doi.js";
import { ReadCubeError } from "./readcube.js";
import { attachmentInputSchema, pendingAttachmentRecoverySchema, type AttachmentInput } from "./attachment-schema.js";
import { sourceProvenance } from "./source-provenance.js";
export { attachmentInputSchema, type AttachmentInput } from "./attachment-schema.js";
export { pendingAttachmentRecoverySchema } from "./attachment-schema.js";

export type AttachmentFile = {
  name?: string | null | undefined;
  size: number;
  sha256: string;
  file_type?: string | null | undefined;
  type?: string | null | undefined;
  pages?: number | null | undefined;
};
export type AttachmentPaper = {
  id: string;
  collection_id: string;
  deleted: boolean;
  ext_ids: Record<string, unknown>;
  files: AttachmentFile[];
  primary_file_hash?: string | null | undefined;
  user_data: Record<string, unknown>;
  [key: string]: unknown;
};
export type AttachmentRequest = {
  file_name: string;
  file_size: number;
  primary: false;
  hash: string;
  resolve: false;
  skip_resolve: true;
  merge: false;
  source_url?: string;
};
export type AttachmentReply = { kind: "attached" } | { kind: "upload"; uploadId: string; uploadUrl: string };
export type PendingUpload = { status: "uploading" | "completed" | "failed"; hash: string | null } | null;
export type AttachmentSource = {
  readonly sessionGeneration: number;
  attachmentUploadCapability(): { enabled: boolean; reason: string | null };
  getPaper(libraryId: string, paperId: string): Promise<AttachmentPaper>;
  requestFileAttachment(libraryId: string, paperId: string, request: AttachmentRequest): Promise<AttachmentReply>;
  uploadAttachmentBytes(
    uploadUrl: string,
    bytes: Uint8Array,
    mediaType: "application/pdf" | "application/octet-stream",
  ): Promise<void>;
  readPendingUpload(libraryId: string, uploadId: string): Promise<PendingUpload>;
  promoteAttachment(libraryId: string, paperId: string, sha256: string): Promise<unknown>;
  download(
    libraryId: string,
    paperId: string,
    sha256: string,
    destination: string,
    maxBytes: number,
  ): Promise<{ bytes: number; sha256: string; passedAvailableChecks: boolean }>;
};
type Local = { bytes: number; sha256: string; pages: number | null };
export type AttachmentReceipt = {
  planToken: string;
  libraryId: string;
  paperId: string;
  doi: string | null;
  uploadId: string | null;
  fileName: string;
  savedFileName: string | null;
  sha256: string;
  bytes: number;
  role: AttachmentInput["role"];
  version: AttachmentInput["version"];
  status: "blocked" | "pending" | "verified" | "outcome-unknown";
  stage: string;
  reason: string | null;
  writeFailureReason: string | null;
  retryAllowed: false;
  downloadEquivalent: boolean;
  identityVerification: "caller-confirmed evidence; not independently extracted";
  sourceUrl: string | null;
  beforeDescriptors: AttachmentFile[];
  beforePrimaryHash: string | null;
  beforePrimaryType: string | null;
  verifiedDescriptors: AttachmentFile[] | null;
  verifiedPrimaryHash: string | null;
  verifiedPrimaryType: string | null;
};
type Plan = {
  input: AttachmentInput;
  generation: number;
  before: AttachmentPaper;
  verifiedPaper: AttachmentPaper | null;
  local: Local;
  stage: "preview" | "initiating" | "uploading" | "pending" | "finalizing" | "promoting" | "verifying" | "finished";
  uploadId: string | null;
  receipt: AttachmentReceipt | null;
  busy: boolean;
  contradictory: boolean;
};
const reason = (error: unknown) => (error instanceof ReadCubeError ? error.code : "attachment_operation_failed");
const key = (input: AttachmentInput, local: Local) => JSON.stringify([input.libraryId, input.paperId, local.sha256]);
export function attachmentIdentityMatches(identity: AttachmentInput["identity"], paper: AttachmentPaper) {
  if (identity.doi !== null) {
    const expected = normalizeDoi(identity.doi).normalized;
    return (
      expected !== null &&
      typeof paper.ext_ids.doi === "string" &&
      normalizeDoi(paper.ext_ids.doi).normalized === expected
    );
  }
  if (
    paper.ext_ids.doi != null ||
    typeof paper.article !== "object" ||
    paper.article === null ||
    !("title" in paper.article) ||
    typeof paper.article.title !== "string"
  )
    return false;
  const title = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
  return title(paper.article.title) === title(identity.title);
}
function sourceUrl(value: string | null) {
  if (value === null) return null;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash)
    throw new ReadCubeError("invalid_attachment_source_url");
  return sourceProvenance(url).url;
}
/** Validate every selected file before a combined workflow can mutate a record. */
export function validateAttachmentInput(value: AttachmentInput): AttachmentInput {
  const parsed = attachmentInputSchema.safeParse(value);
  if (!parsed.success) throw new ReadCubeError("invalid_attachment_input");
  const input = parsed.data;
  input.sourceUrl = sourceUrl(input.sourceUrl);
  if (input.identity.doi !== null) {
    const doi = normalizeDoi(input.identity.doi).normalized;
    if (doi === null) throw new ReadCubeError("invalid_attachment_identity_or_role");
    input.identity.doi = doi;
  }
  if (
    (input.role === "primary" && (input.mediaType !== "pdf" || input.version === "supplement")) ||
    (input.role === "supplement" && input.version !== "supplement")
  )
    throw new ReadCubeError("invalid_attachment_identity_or_role");
  return input;
}
export function attachmentHasPrimary(paper: AttachmentPaper | null): boolean {
  if (paper === null) return false;
  const hash = paper.primary_file_hash;
  return (
    typeof hash === "string" &&
    /^[a-fA-F0-9]{64}$/.test(hash) &&
    paper.files.filter((file) => file.sha256.toLowerCase() === hash.toLowerCase()).length === 1
  );
}
function requireSupplementPrimary(input: AttachmentInput, paper: AttachmentPaper) {
  // ReadCube can promote the first upload even when primary:false is sent.
  if (input.role === "supplement" && !attachmentHasPrimary(paper))
    throw new ReadCubeError("attachment_supplement_requires_existing_primary");
}
function comparable(paper: AttachmentPaper) {
  const result = structuredClone(paper);
  const { files: _files, primary_file_hash: _primary, primary_file_type: _primaryType, ...metadata } = result;
  delete result.user_data.modified;
  return metadata;
}

function checkedZip(data: Buffer, maxBytes: number): Set<string> {
  let end = -1;
  for (let index = data.length - 22; index >= Math.max(0, data.length - 65557); index--) {
    if (data.readUInt32LE(index) === 0x06054b50 && index + 22 + data.readUInt16LE(index + 20) === data.length) {
      end = index;
      break;
    }
  }
  const invalid = () => {
    throw new ReadCubeError("attachment_archive_integrity_failed_or_unsupported");
  };
  if (end < 0 || data.readUInt16LE(end + 4) || data.readUInt16LE(end + 6)) return invalid();
  const count = data.readUInt16LE(end + 10);
  const length = data.readUInt32LE(end + 12);
  const start = data.readUInt32LE(end + 16);
  if (count < 1 || count > 10000 || count !== data.readUInt16LE(end + 8) || start + length !== end) return invalid();
  const names = new Set<string>();
  const extents: [number, number][] = [];
  let offset = start;
  let expanded = 0;
  for (let entry = 0; entry < count; entry++) {
    if (offset + 46 > end || data.readUInt32LE(offset) !== 0x02014b50) return invalid();
    const flags = data.readUInt16LE(offset + 8);
    const method = data.readUInt16LE(offset + 10);
    const crc = data.readUInt32LE(offset + 16);
    const compressed = data.readUInt32LE(offset + 20);
    const size = data.readUInt32LE(offset + 24);
    const nameBytes = data.readUInt16LE(offset + 28);
    const extraBytes = data.readUInt16LE(offset + 30);
    const commentBytes = data.readUInt16LE(offset + 32);
    const local = data.readUInt32LE(offset + 42);
    if (
      flags & 1 ||
      ![0, 8].includes(method) ||
      data.readUInt16LE(offset + 34) ||
      compressed === 0xffffffff ||
      size === 0xffffffff ||
      local === 0xffffffff ||
      offset + 46 + nameBytes + extraBytes + commentBytes > end ||
      local + 30 > start ||
      data.readUInt32LE(local) !== 0x04034b50
    )
      return invalid();
    const name = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(offset + 46, offset + 46 + nameBytes));
    if (names.has(name) || name.startsWith("/") || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(name) || name.includes("\0"))
      return invalid();
    names.add(name);
    const localName = data.readUInt16LE(local + 26);
    const localExtra = data.readUInt16LE(local + 28);
    const bodyStart = local + 30 + localName + localExtra;
    const bodyEnd = bodyStart + compressed;
    if (
      data.readUInt16LE(local + 6) !== flags ||
      data.readUInt16LE(local + 8) !== method ||
      !data.subarray(local + 30, local + 30 + localName).equals(data.subarray(offset + 46, offset + 46 + nameBytes)) ||
      bodyEnd > start ||
      extents.some(([a, b]) => local < b && bodyEnd > a)
    )
      return invalid();
    let extentEnd = bodyEnd;
    if (flags & 8) {
      if (
        ![0, crc].includes(data.readUInt32LE(local + 14)) ||
        ![0, compressed].includes(data.readUInt32LE(local + 18)) ||
        ![0, size].includes(data.readUInt32LE(local + 22)) ||
        bodyEnd + 12 > start
      )
        return invalid();
      const descriptorStart = data.readUInt32LE(bodyEnd) === 0x08074b50 ? bodyEnd + 4 : bodyEnd;
      if (
        descriptorStart + 12 > start ||
        data.readUInt32LE(descriptorStart) !== crc ||
        data.readUInt32LE(descriptorStart + 4) !== compressed ||
        data.readUInt32LE(descriptorStart + 8) !== size
      )
        return invalid();
      extentEnd = descriptorStart + 12;
    } else if (
      data.readUInt32LE(local + 14) !== crc ||
      data.readUInt32LE(local + 18) !== compressed ||
      data.readUInt32LE(local + 22) !== size
    )
      return invalid();
    if (extents.some(([a, b]) => local < b && extentEnd > a)) return invalid();
    extents.push([local, extentEnd]);
    expanded += size;
    if (expanded > maxBytes) return invalid();
    let content: Buffer;
    try {
      content =
        method === 0
          ? data.subarray(bodyStart, bodyEnd)
          : inflateRawSync(data.subarray(bodyStart, bodyEnd), {
              maxOutputLength: Math.max(1, maxBytes - expanded + size),
            });
    } catch {
      return invalid();
    }
    if (content.length !== size) return invalid();
    let computed = 0xffffffff;
    for (const byte of content) {
      computed ^= byte;
      for (let bit = 0; bit < 8; bit++) computed = (computed >>> 1) ^ (computed & 1 ? 0xedb88320 : 0);
    }
    if ((computed ^ 0xffffffff) >>> 0 !== crc) return invalid();
    offset += 46 + nameBytes + extraBytes + commentBytes;
  }
  if (offset !== end) return invalid();
  return names;
}

/** Capture a bounded regular file, reject replacement/change while reading and
 * parse supported formats. Identity/version still requires inspected evidence. */
export async function inspectAttachmentFile<T extends Pick<AttachmentInput, "path" | "maxBytes" | "mediaType">>(
  input: T,
): Promise<{ local: Local; data: Uint8Array }> {
  if (!isAbsolute(input.path)) throw new ReadCubeError("absolute_source_path_required");
  const handle = await open(input.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(() => {
    throw new ReadCubeError("attachment_source_unreadable");
  });
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size < 1 || before.size > input.maxBytes)
      throw new ReadCubeError("attachment_source_size_or_type_invalid");
    const chunks: Buffer[] = [];
    let received = 0;
    const buffer = Buffer.alloc(64 * 1024);
    while (true) {
      const read = await handle.read(buffer, 0, buffer.length, null);
      if (!read.bytesRead) break;
      received += read.bytesRead;
      if (received > input.maxBytes || received > before.size) throw new ReadCubeError("attachment_source_changed");
      chunks.push(Buffer.from(buffer.subarray(0, read.bytesRead)));
    }
    const after = await handle.stat();
    if (
      received !== before.size ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      throw new ReadCubeError("attachment_source_changed");
    const data = Buffer.concat(chunks);
    let pages: number | null = null;
    if (input.mediaType === "pdf") {
      if (data.subarray(0, 5).toString("ascii") !== "%PDF-") throw new ReadCubeError("attachment_not_pdf");
      try {
        const pdf = await PDFDocument.load(data, { ignoreEncryption: false, throwOnInvalidObject: true });
        pages = pdf.getPageCount();
        if (pages < 1) throw Error();
      } catch {
        throw new ReadCubeError("attachment_pdf_unreadable_or_encrypted");
      }
    } else if (input.mediaType === "xlsx" || input.mediaType === "zip") {
      const names = checkedZip(data, input.maxBytes);
      if (input.mediaType === "xlsx" && (!names.has("[Content_Types].xml") || !names.has("xl/workbook.xml")))
        throw new ReadCubeError("attachment_not_xlsx");
    } else {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
      if (text.includes("\0") || /^\s*(?:<!doctype\s+html|<html|<form)/i.test(text))
        throw new ReadCubeError("attachment_not_supported_text");
    }
    return { local: { bytes: received, sha256: createHash("sha256").update(data).digest("hex"), pages }, data };
  } finally {
    await handle.close();
  }
}

/** One upload per approved plan. Reconciliation only reads known upload state
 * and finalizes an observed completed upload; it never retransmits bytes or
 * retries an uncertain initiating/finalizing request. No timer or polling loop. */
export class AttachmentPlans {
  #plans = new Map<string, Plan>();
  #locks = new Map<string, string>();
  constructor(private readonly source: AttachmentSource) {}
  clear() {
    this.#plans.clear(); /* uncertain locks deliberately survive reconnect */
  }
  async restorePending(value: unknown) {
    const parsed = pendingAttachmentRecoverySchema.safeParse(value);
    if (!parsed.success) throw new ReadCubeError("invalid_pending_attachment_recovery");
    const { preview, receipt, paperBefore } = parsed.data;
    const parsedInput = attachmentInputSchema.safeParse(preview.input);
    if (!parsedInput.success) throw new ReadCubeError("invalid_pending_attachment_recovery");
    const input = parsedInput.data;
    const token = preview.planToken;
    if (
      typeof token !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(token) ||
      preview.blockedReason !== null ||
      input.primaryPolicy !== "require-missing" ||
      this.#plans.has(token) ||
      this.#plans.size >= 20
    ) {
      throw new ReadCubeError("pending_attachment_recovery_plan_invalid");
    }
    input.sourceUrl = sourceUrl(input.sourceUrl);
    const before = paperBefore as AttachmentPaper;
    if (!before.ext_ids || !before.user_data || !Array.isArray(before.files))
      throw new ReadCubeError("pending_attachment_recovery_before_invalid");
    this.#identity(input, before);
    requireSupplementPrimary(input, before);
    const generation = this.source.sessionGeneration;
    const { local } = await inspectAttachmentFile(input);
    if (
      !isDeepStrictEqual(local, preview.local) ||
      preview.beforePrimarySha256 !== (before.primary_file_hash ?? null) ||
      receipt.status !== "pending" ||
      receipt.stage !== "pending" ||
      receipt.planToken !== token ||
      typeof receipt.uploadId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(receipt.uploadId) ||
      receipt.libraryId !== input.libraryId ||
      receipt.paperId !== input.paperId ||
      receipt.doi !== input.identity.doi ||
      receipt.sha256 !== local.sha256 ||
      receipt.bytes !== local.bytes ||
      receipt.fileName !== input.fileName ||
      receipt.role !== input.role ||
      receipt.version !== input.version ||
      receipt.sourceUrl !== input.sourceUrl ||
      receipt.retryAllowed !== false ||
      receipt.downloadEquivalent !== false ||
      receipt.verifiedDescriptors !== null ||
      receipt.verifiedPrimaryHash !== null ||
      receipt.verifiedPrimaryType !== null ||
      !isDeepStrictEqual(receipt.beforeDescriptors, before.files) ||
      receipt.beforePrimaryHash !== (before.primary_file_hash ?? null) ||
      receipt.beforePrimaryType !== (typeof before.primary_file_type === "string" ? before.primary_file_type : null) ||
      typeof receipt.reason !== "string" ||
      !(receipt.writeFailureReason === null || typeof receipt.writeFailureReason === "string")
    ) {
      throw new ReadCubeError("pending_attachment_recovery_evidence_mismatch");
    }
    const lockKey = key(input, local);
    if (this.#locks.has(lockKey)) throw new ReadCubeError("attachment_requires_reconciliation");
    const current = await this.source.getPaper(input.libraryId, input.paperId);
    this.#identity(input, current);
    if (!isDeepStrictEqual(current, before)) throw new ReadCubeError("pending_attachment_recovery_record_changed");
    const pending = await this.source.readPendingUpload(input.libraryId, receipt.uploadId);
    if (generation !== this.source.sessionGeneration) throw new ReadCubeError("attachment_session_changed");
    if (
      !pending ||
      pending.status === "failed" ||
      (pending.status === "completed" && pending.hash?.toLowerCase() !== local.sha256) ||
      (pending.hash !== null && pending.hash.toLowerCase() !== local.sha256)
    )
      throw new ReadCubeError("pending_attachment_recovery_upload_unverified");
    // Reads above yield; another recovery may have claimed this plan meanwhile.
    if (this.#plans.has(token) || this.#locks.has(lockKey) || this.#plans.size >= 20)
      throw new ReadCubeError("pending_attachment_recovery_plan_invalid");
    const plan: Plan = {
      input: structuredClone(input),
      generation,
      before: structuredClone(before),
      verifiedPaper: null,
      local,
      stage: "pending",
      uploadId: receipt.uploadId,
      receipt: null,
      busy: false,
      contradictory: false,
    };
    this.#receipt(token, plan, "pending", receipt.reason, receipt.writeFailureReason);
    this.#plans.set(token, plan);
    this.#locks.set(lockKey, token);
    return {
      status: "restored-pending-plan",
      planToken: token,
      libraryId: input.libraryId,
      paperId: input.paperId,
      sha256: local.sha256,
      uploadId: receipt.uploadId,
      pendingStatus: pending.status,
      libraryWritten: false,
      bytesUploaded: false,
      nextStep: "Explicit resume only; original bytes will not be retransmitted",
    };
  }
  discardPreview(token: string) {
    const plan = this.#plans.get(token);
    if (plan?.stage === "preview" && plan.receipt === null && !plan.busy) this.#plans.delete(token);
  }
  async preview(value: AttachmentInput) {
    const input = validateAttachmentInput(value);
    const generation = this.source.sessionGeneration;
    const before = await this.source.getPaper(input.libraryId, input.paperId);
    this.#identity(input, before);
    requireSupplementPrimary(input, before);
    const { local } = await inspectAttachmentFile(input);
    if (generation !== this.source.sessionGeneration) throw new ReadCubeError("attachment_session_changed");
    if (this.#locks.has(key(input, local))) throw new ReadCubeError("attachment_requires_reconciliation");
    if (this.#plans.size >= 20) throw new ReadCubeError("attachment_plan_capacity");
    const existing = before.files.filter((file) => file.sha256.toLowerCase() === local.sha256);
    if (
      input.role === "primary" &&
      before.primary_file_hash != null &&
      before.primary_file_hash.toLowerCase() !== local.sha256 &&
      input.primaryPolicy === "require-missing"
    )
      throw new ReadCubeError("attachment_primary_already_exists");
    if (existing.length > 1 || existing.some((file) => file.size !== local.bytes))
      throw new ReadCubeError("attachment_descriptor_conflict");
    if (input.role === "supplement" && before.primary_file_hash?.toLowerCase() === local.sha256)
      throw new ReadCubeError("attachment_role_conflict");
    const planToken = randomUUID();
    this.#plans.set(planToken, {
      input: structuredClone(input),
      generation,
      before: structuredClone(before),
      verifiedPaper: null,
      local,
      stage: "preview",
      uploadId: null,
      receipt: null,
      busy: false,
      contradictory: false,
    });
    const capability = this.source.attachmentUploadCapability();
    return {
      planToken,
      input,
      local,
      existingFile: existing[0] ?? null,
      beforePrimarySha256: before.primary_file_hash ?? null,
      blockedReason: existing.length || capability.enabled ? null : capability.reason,
      steps: existing.length
        ? [
            "verify saved descriptor and downloaded bytes",
            ...(input.role === "primary" && before.primary_file_hash?.toLowerCase() !== local.sha256
              ? ["explicitly promote to primary and verify"]
              : []),
          ]
        : [
            "initiate existing-record attachment",
            "upload immutable verified bytes",
            "read pending once; resume if still uploading",
            "finalize completed exact hash",
            "verify descriptor and downloaded bytes",
            ...(input.role === "primary" ? ["explicitly promote to primary and verify"] : []),
          ],
      requiresConfirmation: true,
      identityVerification: "caller-confirmed evidence; not independently extracted",
      formatValidation:
        "PDF structural parsing; ZIP directory/decompression/CRC integrity; XLSX container markers only, not workbook semantic parsing",
      supplementCoverage: "one explicitly selected file, not all publisher supplements",
    };
  }
  #identity(input: AttachmentInput, paper: AttachmentPaper) {
    if (
      paper.id !== input.paperId ||
      paper.collection_id !== input.libraryId ||
      paper.deleted ||
      !attachmentIdentityMatches(input.identity, paper)
    )
      throw new ReadCubeError("attachment_record_identity_mismatch");
  }
  #receipt(
    token: string,
    plan: Plan,
    status: AttachmentReceipt["status"],
    receiptReason: string | null,
    writeFailureReason: string | null,
  ): AttachmentReceipt {
    const { input, local } = plan;
    const verified = status === "verified" ? plan.verifiedPaper : null;
    const receipt: AttachmentReceipt = {
      planToken: token,
      libraryId: input.libraryId,
      paperId: input.paperId,
      doi: input.identity.doi,
      uploadId: plan.uploadId,
      fileName: input.fileName,
      savedFileName: verified?.files.find((file) => file.sha256.toLowerCase() === local.sha256)?.name ?? null,
      sha256: local.sha256,
      bytes: local.bytes,
      role: input.role,
      version: input.version,
      sourceUrl: input.sourceUrl,
      status,
      stage: plan.stage,
      reason: receiptReason,
      writeFailureReason,
      retryAllowed: false,
      downloadEquivalent: status === "verified",
      identityVerification: "caller-confirmed evidence; not independently extracted",
      beforeDescriptors: structuredClone(plan.before.files),
      beforePrimaryHash: plan.before.primary_file_hash ?? null,
      beforePrimaryType: typeof plan.before.primary_file_type === "string" ? plan.before.primary_file_type : null,
      verifiedDescriptors: verified ? structuredClone(verified.files) : null,
      verifiedPrimaryHash: verified?.primary_file_hash ?? null,
      verifiedPrimaryType: typeof verified?.primary_file_type === "string" ? verified.primary_file_type : null,
    };
    plan.receipt = receipt;
    return structuredClone(receipt);
  }
  async confirm(token: string, confirmation: "attach") {
    if (confirmation !== "attach") throw new ReadCubeError("attachment_confirmation_required");
    const plan = this.#plan(token);
    if (plan.receipt) return structuredClone(plan.receipt);
    if (plan.busy) throw new ReadCubeError("attachment_in_progress");
    plan.busy = true;
    try {
      const current = await this.source.getPaper(plan.input.libraryId, plan.input.paperId);
      this.#identity(plan.input, current);
      requireSupplementPrimary(plan.input, current);
      if (!isDeepStrictEqual(current, plan.before)) throw new ReadCubeError("attachment_precondition_changed");
      const captured = await inspectAttachmentFile(plan.input);
      if (!isDeepStrictEqual(captured.local, plan.local))
        throw new ReadCubeError("attachment_source_changed_since_preview");
      this.#session(plan);
      const existing = current.files.some((file) => file.sha256.toLowerCase() === plan.local.sha256);
      if (!existing && !this.source.attachmentUploadCapability().enabled)
        return this.#receipt(token, plan, "blocked", this.source.attachmentUploadCapability().reason, null);
      const lockKey = key(plan.input, plan.local);
      if (this.#locks.has(lockKey)) throw new ReadCubeError("attachment_requires_reconciliation");
      this.#locks.set(lockKey, token);
      try {
        if (!existing) {
          plan.stage = "initiating";
          const reply = await this.source.requestFileAttachment(
            plan.input.libraryId,
            plan.input.paperId,
            this.#request(plan),
          );
          this.#session(plan);
          if (reply.kind === "upload") {
            plan.uploadId = reply.uploadId;
            plan.stage = "uploading";
            await this.source.uploadAttachmentBytes(
              reply.uploadUrl,
              captured.data,
              plan.input.mediaType === "pdf" ? "application/pdf" : "application/octet-stream",
            );
            plan.stage = "pending";
            return await this.#pending(token, plan);
          }
        }
        return await this.#verify(token, plan, null, true);
      } catch (error) {
        if (reason(error) === "attachment_response_identity_mismatch") plan.contradictory = true;
        return await this.#recover(token, plan, reason(error));
      }
    } finally {
      plan.busy = false;
    }
  }
  #plan(token: string) {
    const plan = this.#plans.get(token);
    if (!plan) throw new ReadCubeError("attachment_plan_unavailable");
    this.#session(plan);
    return plan;
  }
  #session(plan: Plan) {
    if (plan.generation !== this.source.sessionGeneration) throw new ReadCubeError("attachment_session_changed");
  }
  #request(plan: Plan): AttachmentRequest {
    return {
      file_name: plan.input.fileName,
      file_size: plan.local.bytes,
      primary: false,
      hash: plan.local.sha256,
      resolve: false,
      skip_resolve: true,
      merge: false,
      ...(plan.input.sourceUrl === null ? {} : { source_url: plan.input.sourceUrl }),
    };
  }
  async reconcile(token: string, confirmation: "resume") {
    if (confirmation !== "resume") throw new ReadCubeError("attachment_confirmation_required");
    const plan = this.#plan(token);
    if (plan.stage === "preview" || !plan.receipt || plan.receipt.status === "blocked")
      throw new ReadCubeError("attachment_not_dispatched");
    if (plan.receipt.status === "verified") return structuredClone(plan.receipt);
    if (plan.busy) throw new ReadCubeError("attachment_in_progress");
    plan.busy = true;
    try {
      if (plan.contradictory)
        return this.#receipt(
          token,
          plan,
          "outcome-unknown",
          "contradictory_server_response_requires_manual_reconciliation",
          plan.receipt.writeFailureReason,
        );
      if (plan.uploadId !== null && (plan.stage === "pending" || plan.stage === "uploading"))
        return await this.#pending(token, plan);
      return await this.#recover(token, plan, plan.receipt.writeFailureReason);
    } catch (error) {
      return this.#receipt(token, plan, "outcome-unknown", reason(error), plan.receipt?.writeFailureReason ?? null);
    } finally {
      plan.busy = false;
    }
  }
  async #pending(token: string, plan: Plan) {
    this.#session(plan);
    const pending = await this.source.readPendingUpload(plan.input.libraryId, plan.uploadId!);
    if (!pending || pending.status === "uploading")
      return this.#receipt(
        token,
        plan,
        "pending",
        pending
          ? "server_processing_upload; explicit resume reads once"
          : "pending_upload_not_visible; no retransmission",
        plan.receipt?.writeFailureReason ?? null,
      );
    if (pending.status === "failed")
      return this.#receipt(
        token,
        plan,
        "outcome-unknown",
        "server_reported_upload_failure; no retransmission",
        plan.receipt?.writeFailureReason ?? null,
      );
    if (pending.hash?.toLowerCase() !== plan.local.sha256) {
      plan.contradictory = true;
      return this.#receipt(token, plan, "outcome-unknown", "pending_upload_hash_mismatch", null);
    }
    const current = await this.source.getPaper(plan.input.libraryId, plan.input.paperId);
    this.#identity(plan.input, current);
    if (current.files.some((file) => file.sha256.toLowerCase() === plan.local.sha256))
      return this.#verify(token, plan, plan.receipt?.writeFailureReason ?? null, true);
    requireSupplementPrimary(plan.input, current);
    if (!isDeepStrictEqual(current, plan.before))
      throw new ReadCubeError("attachment_precondition_changed_before_finalization");
    this.#session(plan);
    plan.stage = "finalizing";
    try {
      const reply = await this.source.requestFileAttachment(
        plan.input.libraryId,
        plan.input.paperId,
        this.#request(plan),
      );
      if (reply.kind !== "attached") throw new ReadCubeError("attachment_finalization_not_acknowledged");
      return await this.#verify(token, plan, plan.receipt?.writeFailureReason ?? null, true);
    } catch (error) {
      if (reason(error) === "attachment_response_identity_mismatch") plan.contradictory = true;
      return this.#recover(token, plan, reason(error));
    }
  }
  async #recover(token: string, plan: Plan, failure: string | null) {
    if (plan.contradictory)
      return this.#receipt(
        token,
        plan,
        "outcome-unknown",
        "contradictory_server_response_requires_manual_reconciliation",
        failure,
      );
    // Lost upload acknowledgement is reconciled with pending state, never PUT.
    if (plan.stage === "uploading" && plan.uploadId !== null)
      return this.#receipt(
        token,
        plan,
        "outcome-unknown",
        "upload_acknowledgement_lost; resume checks known upload",
        failure,
      );
    try {
      return await this.#verify(token, plan, failure, false);
    } catch (error) {
      return this.#receipt(token, plan, "outcome-unknown", reason(error), failure);
    }
  }
  async #verify(
    token: string,
    plan: Plan,
    failure: string | null,
    allowPromotion: boolean,
  ): Promise<AttachmentReceipt> {
    this.#session(plan);
    let after = await this.source.getPaper(plan.input.libraryId, plan.input.paperId);
    this.#identity(plan.input, after);
    if (!isDeepStrictEqual(comparable(after), comparable(plan.before)))
      throw new ReadCubeError("attachment_unrelated_record_fields_changed");
    for (const prior of plan.before.files) {
      const candidate = after.files.find((file) => file.sha256.toLowerCase() === prior.sha256.toLowerCase());
      // Promotion may change article/supplement role labels for the explicitly
      // previewed old/new primary only; bytes/name/type/size still must survive.
      const promotionRole =
        plan.input.role === "primary" &&
        (prior.sha256.toLowerCase() === plan.local.sha256 ||
          prior.sha256.toLowerCase() === plan.before.primary_file_hash?.toLowerCase());
      const stripRole = (file: AttachmentFile) => {
        const { type: _role, ...rest } = file;
        return rest;
      };
      if (
        !candidate ||
        !(promotionRole
          ? isDeepStrictEqual(stripRole(candidate), stripRole(prior)) &&
            ["article", "supplement"].includes(candidate.type ?? "")
          : isDeepStrictEqual(candidate, prior))
      )
        throw new ReadCubeError("attachment_prior_descriptor_changed");
    }
    const matches = after.files.filter((file) => file.sha256.toLowerCase() === plan.local.sha256);
    const descriptor = matches[0];
    const existing = plan.before.files.find((file) => file.sha256.toLowerCase() === plan.local.sha256);
    if (after.files.length !== plan.before.files.length + (existing ? 0 : 1))
      throw new ReadCubeError("attachment_unrelated_extra_descriptors");
    if (
      matches.length !== 1 ||
      !descriptor ||
      descriptor.size !== plan.local.bytes ||
      descriptor.name !== (existing ? existing.name : plan.input.fileName) ||
      (plan.input.mediaType === "pdf" && descriptor.file_type?.toLowerCase() !== "pdf")
    )
      throw new ReadCubeError("attachment_saved_descriptor_unverified");
    const originalPrimary = plan.before.primary_file_hash?.toLowerCase() ?? null;
    const currentPrimary = after.primary_file_hash?.toLowerCase() ?? null;
    if (plan.input.role === "supplement" && currentPrimary !== originalPrimary)
      throw new ReadCubeError("attachment_primary_role_changed");
    if (plan.input.role === "supplement" && after.primary_file_type !== plan.before.primary_file_type)
      throw new ReadCubeError("attachment_primary_type_changed");
    if (plan.input.role === "supplement" && descriptor.type?.toLowerCase() !== "supplement")
      throw new ReadCubeError("attachment_supplement_role_unverified");
    if (plan.input.role === "primary" && currentPrimary !== plan.local.sha256) {
      if (!allowPromotion) throw new ReadCubeError("attachment_primary_promotion_not_verified");
      if (currentPrimary !== originalPrimary) throw new ReadCubeError("attachment_primary_precondition_changed");
      this.#session(plan);
      plan.stage = "promoting";
      let promotionFailure: string | null = null;
      try {
        await this.source.promoteAttachment(plan.input.libraryId, plan.input.paperId, plan.local.sha256);
      } catch (error) {
        promotionFailure = reason(error);
      }
      return this.#verify(token, plan, promotionFailure ?? failure, false);
    }
    if (plan.input.role === "primary" && descriptor.type !== "article")
      throw new ReadCubeError("attachment_primary_article_role_unverified");
    if (plan.input.role === "primary" && after.primary_file_type !== "pdf")
      throw new ReadCubeError("attachment_primary_file_type_unverified");
    this.#session(plan);
    plan.stage = "verifying";
    const directory = await mkdtemp(join(tmpdir(), "readcube-attachment-verification-"));
    try {
      const download = await this.source.download(
        plan.input.libraryId,
        plan.input.paperId,
        plan.local.sha256,
        join(directory, "file"),
        plan.input.maxBytes,
      );
      if (
        !download.passedAvailableChecks ||
        download.bytes !== plan.local.bytes ||
        download.sha256.toLowerCase() !== plan.local.sha256
      )
        throw new ReadCubeError("attachment_download_equivalence_failed");
      const final = await this.source.getPaper(plan.input.libraryId, plan.input.paperId);
      if (!isDeepStrictEqual(final, after)) throw new ReadCubeError("attachment_record_changed_during_verification");
      this.#session(plan);
      plan.stage = "finished";
      this.#locks.delete(key(plan.input, plan.local));
      plan.verifiedPaper = structuredClone(final);
      return this.#receipt(token, plan, "verified", "exact_saved_descriptor_role_and_download_verified", failure);
    } finally {
      await rm(directory, { recursive: true });
    }
  }
}
