import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lookup } from "node:dns/promises";
import { link, lstat, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { attachmentInputSchema, type AttachmentInput } from "./attachment-schema.js";
import { inspectAttachmentFile } from "./attachment.js";
import { normalizeDoi } from "./doi.js";
import { ReadCubeError } from "./readcube.js";
import { sourceProvenance } from "./source-provenance.js";

export async function allocateDownloadDirectory(root: string, identity: AttachmentInput["identity"]) {
  if (!isAbsolute(root)) throw new ReadCubeError("absolute_destination_required");
  const canonicalRoot = await realpath(root);
  const key = identity.doi === null ? `title:${identity.title}` : `doi:${normalizeDoi(identity.doi).normalized}`;
  const prefix = createHash("sha256").update(key).digest("hex").slice(0, 20);
  // Each attempt is isolated even if journal filenames and paper titles collide.
  return mkdtemp(join(canonicalRoot, `paper-${prefix}-`));
}

const httpsUrl = z.string().url();
// Acquisition precedes library import. Optional legacy attachment fields remain
// accepted for existing clients, but are neither required nor used to download.
export const acquisitionDocumentSchema = attachmentInputSchema
  .omit({ libraryId: true, paperId: true, primaryPolicy: true })
  .extend({
    libraryId: attachmentInputSchema.shape.libraryId.optional(),
    paperId: attachmentInputSchema.shape.paperId.optional(),
    primaryPolicy: attachmentInputSchema.shape.primaryPolicy.optional(),
  })
  .strict();
export const acquisitionInputSchema = z
  .object({
    document: acquisitionDocumentSchema,
    sourceKind: z.enum(["publisher", "open-repository", "user-supplied"]),
    approvedOrigins: z.array(httpsUrl).min(1).max(20),
    maxRedirects: z.number().int().min(0).max(8),
    expectedSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/i)
      .nullable(),
    expectedBytes: z
      .number()
      .int()
      .positive()
      .max(512 * 1024 * 1024)
      .nullable(),
    checkedSources: z
      .array(
        z
          .object({
            url: httpsUrl,
            status: z.enum(["checked", "inaccessible", "failed"]),
            evidence: z.string().trim().min(1).max(2000),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    supplementCoverage: z.enum(["not-checked", "listed-sources-only"]),
  })
  .strict();
export type AcquisitionInput = z.infer<typeof acquisitionInputSchema>;
export type PublicResponse = {
  status: number;
  location: string | null;
  mediaType: string | null;
  body: AsyncIterable<Uint8Array>;
  cancel(): void;
};
export type PublicTransport = (url: URL, pinnedAddress: { address: string; family: number }) => Promise<PublicResponse>;
export type PublicResolver = (hostname: string) => Promise<{ address: string; family: number }[]>;

export function isPublicAddress(address: string) {
  if (isIP(address) === 4) {
    const octets = address.split(".").map(Number);
    const [a, b, c] = octets as [number, number, number, number];
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || b === 2)) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  // Only global-unicast IPv6; reject documentation, transition/tunnel ranges
  // and all loopback, mapped IPv4, link-local, multicast and private ranges.
  if (isIP(address) !== 6) return false;
  const canonical = new URL(`https://[${address}]/`).hostname.slice(1, -1);
  const first = Number.parseInt(canonical.split(":")[0]!, 16);
  const second = Number.parseInt(canonical.split(":")[1] || "0", 16);
  return (
    first >= 0x2000 &&
    first <= 0x3fff &&
    first !== 0x2002 &&
    first !== 0x3fff &&
    !(first === 0x2001 && (second < 0x200 || second === 0xdb8))
  );
}
export function checkedUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ReadCubeError("acquisition_invalid_url");
  }
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    isIP(url.hostname.replace(/^\[|\]$/g, "")) ||
    !url.hostname.includes(".") ||
    /\.(?:localhost|local|internal|home|lan|test|invalid|onion)$/i.test(url.hostname)
  )
    throw new ReadCubeError("acquisition_unsafe_url");
  return url;
}
function publicUrl(url: URL) {
  return sourceProvenance(url).url;
}
const failure = (error: unknown) => (error instanceof ReadCubeError ? error.code : "acquisition_failed");

// The DNS result is pinned into the socket lookup, retaining TLS SNI/hostname
// verification. A second DNS lookup cannot rebind a checked host to localhost.
export const publicHttpsTransport: PublicTransport = (url, pinnedAddress) =>
  new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: "GET",
        headers: { Accept: "application/pdf,application/octet-stream,text/plain,text/csv" },
        lookup: (_host, options, callback) => {
          if (typeof options === "object" && options.all) callback(null, [pinnedAddress]);
          else callback(null, pinnedAddress.address, pinnedAddress.family);
        },
      },
      (response) =>
        resolve({
          status: response.statusCode ?? 0,
          location: response.headers.location ?? null,
          mediaType:
            typeof response.headers["content-type"] === "string"
              ? response.headers["content-type"].split(";")[0]!.trim().toLowerCase()
              : null,
          body: response,
          cancel: () => {
            response.destroy();
          },
        }),
    );
    req.on("error", () => reject(new ReadCubeError("acquisition_network_error")));
    req.end();
  });
export const publicDnsResolver: PublicResolver = (hostname) => lookup(hostname, { all: true, verbatim: true });

export type AcquisitionReceipt = {
  status: "verified-local" | "failed";
  path: string;
  bytes: number | null;
  sha256: string | null;
  version: AttachmentInput["version"];
  role: AttachmentInput["role"];
  sourceKind: AcquisitionInput["sourceKind"];
  sourceUrl: string;
  sourceUrlSha256: string;
  checkedSources: { url: string; status: string; evidence: string }[];
  supplementCoverage: string;
  reason: string | null;
  identityVerification: string;
  libraryWritten: false;
  retryAllowed: false;
};
export const acquisitionIdentityVerification =
  "caller-confirmed inspected document identity/version evidence; parsing/byte validation is independent";
export const acquisitionCoverage = (coverage: AcquisitionInput["supplementCoverage"]) =>
  coverage === "listed-sources-only"
    ? "caller-reported checked listed sources only; not all publisher files"
    : "not checked; absence not established";
export type PublicationIdentity = { dev: string; ino: string; size: string; mtimeNs: string };
export type DirectoryIdentity = { dev: string; ino: string };
export type AcquisitionPublication = {
  planToken: string;
  document: AcquisitionInput["document"];
  bytes: number;
  sha256: string;
  pages: number | null;
  fileIdentity: PublicationIdentity;
  directoryIdentity: DirectoryIdentity;
  sourceKind: AcquisitionInput["sourceKind"];
  sourceUrlSha256: string;
  expectedBytes: number | null;
  expectedSha256: string | null;
  checkedSources: AcquisitionInput["checkedSources"];
  supplementCoverage: AcquisitionInput["supplementCoverage"];
};
export type AcquisitionPublicationObserver = {
  beforePublish(checkpoint: AcquisitionPublication): Promise<void>;
  afterPublish(checkpoint: AcquisitionPublication): Promise<void>;
};
export async function syncDirectory(directory: string) {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
export async function publicationIdentity(path: string): Promise<PublicationIdentity> {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new ReadCubeError("acquisition_publication_not_regular");
  return {
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
    size: stat.size.toString(),
    mtimeNs: stat.mtimeNs.toString(),
  };
}
export async function acquisitionDirectoryIdentity(path: string): Promise<DirectoryIdentity> {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(path)) !== path)
    throw new ReadCubeError("acquisition_directory_not_canonical");
  return { dev: stat.dev.toString(), ino: stat.ino.toString() };
}
const sameIdentity = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);

/** Source discovery is deliberately separate from file acquisition: the caller
 * inspects DOI/publisher/repository pages, supplies exact source/file evidence
 * and reports inaccessible pages. This does not claim all publisher supplements. */
export class DocumentAcquisitions {
  #plans = new Map<string, AcquisitionInput>();
  #receipts = new Map<string, AcquisitionReceipt>();
  constructor(
    private readonly resolve: PublicResolver,
    private readonly transport: PublicTransport,
    private readonly publication: AcquisitionPublicationObserver | null,
  ) {}
  async preview(value: AcquisitionInput) {
    const parsed = acquisitionInputSchema.safeParse(value);
    if (!parsed.success) throw new ReadCubeError("invalid_acquisition_input");
    const input = parsed.data;
    if (!isAbsolute(input.document.path)) throw new ReadCubeError("absolute_destination_required");
    if (input.document.sourceUrl === null) throw new ReadCubeError("acquisition_source_and_identity_required");
    if (input.document.identity.doi === null) {
      if (
        !("title" in input.document.identity) ||
        typeof input.document.identity.title !== "string" ||
        !input.document.identity.title.trim()
      )
        throw new ReadCubeError("acquisition_source_and_identity_required");
    } else {
      const doi = normalizeDoi(input.document.identity.doi).normalized;
      if (!doi) throw new ReadCubeError("acquisition_source_and_identity_required");
      input.document.identity.doi = doi;
    }
    const source = checkedUrl(input.document.sourceUrl);
    for (const origin of input.approvedOrigins)
      if (checkedUrl(origin).origin !== origin) throw new ReadCubeError("acquisition_exact_origins_required");
    for (const checked of input.checkedSources) checkedUrl(checked.url);
    if (!input.approvedOrigins.includes(source.origin))
      throw new ReadCubeError("acquisition_source_origin_not_approved");
    if (
      input.supplementCoverage === "listed-sources-only" &&
      input.checkedSources.some((row) => row.status !== "checked")
    )
      throw new ReadCubeError("acquisition_incomplete_source_coverage");
    if (input.expectedBytes !== null && input.expectedBytes > input.document.maxBytes)
      throw new ReadCubeError("acquisition_expected_size_exceeds_limit");
    try {
      await lstat(input.document.path);
      throw new ReadCubeError("destination_exists");
    } catch (error) {
      if (error instanceof ReadCubeError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new ReadCubeError("destination_unavailable");
    }
    if (this.#plans.size >= 20 || this.#receipts.size >= 20) throw new ReadCubeError("acquisition_plan_capacity");
    const planToken = randomUUID();
    this.#plans.set(planToken, structuredClone(input));
    return {
      planToken,
      document: { ...input.document, sourceUrl: publicUrl(source) },
      approvedOrigins: input.approvedOrigins,
      expectedBytes: input.expectedBytes,
      expectedSha256: input.expectedSha256,
      checkedSources: input.checkedSources.map((row) => ({ ...row, url: publicUrl(new URL(row.url)) })),
      supplementCoverage: input.supplementCoverage,
      discoveryBoundary:
        "Explicitly supplied inspected source; no automatic publisher crawl, paid access, institutional login, or exhaustive supplement claim",
      requiresConfirmation: true,
    };
  }
  async confirm(token: string, confirmation: "download"): Promise<AcquisitionReceipt> {
    if (confirmation !== "download") throw new ReadCubeError("acquisition_confirmation_required");
    const receipt = this.#receipts.get(token);
    if (receipt) return structuredClone(receipt);
    const input = this.#plans.get(token);
    if (!input) throw new ReadCubeError("acquisition_plan_unavailable");
    this.#plans.delete(token);
    const initial = checkedUrl(input.document.sourceUrl!);
    let directory: string | null = null;
    const finish = (
      status: AcquisitionReceipt["status"],
      reason: string | null,
      bytes: number | null,
      sha256: string | null,
    ) => {
      const result: AcquisitionReceipt = {
        status,
        path: input.document.path,
        bytes,
        sha256,
        role: input.document.role,
        version: input.document.version,
        sourceKind: input.sourceKind,
        sourceUrl: publicUrl(initial),
        sourceUrlSha256: createHash("sha256").update(initial.toString()).digest("hex"),
        checkedSources: input.checkedSources.map((row) => ({ ...row, url: publicUrl(new URL(row.url)) })),
        supplementCoverage: acquisitionCoverage(input.supplementCoverage),
        reason,
        identityVerification: acquisitionIdentityVerification,
        libraryWritten: false,
        retryAllowed: false,
      };
      this.#receipts.set(token, result);
      return structuredClone(result);
    };
    try {
      let url = initial;
      const visited = new Set<string>();
      let response: PublicResponse | null = null;
      for (let redirects = 0; redirects <= input.maxRedirects; redirects++) {
        if (visited.has(url.toString())) throw new ReadCubeError("acquisition_redirect_loop");
        visited.add(url.toString());
        if (!input.approvedOrigins.includes(url.origin))
          throw new ReadCubeError("acquisition_redirect_origin_not_approved");
        const addresses = await this.resolve(url.hostname);
        if (!addresses.length || addresses.some((row) => !isPublicAddress(row.address)))
          throw new ReadCubeError("acquisition_nonpublic_dns_rejected");
        response = await this.transport(url, addresses[0]!);
        if (response.status >= 300 && response.status < 400) {
          response.cancel();
          if (!response.location || redirects === input.maxRedirects)
            throw new ReadCubeError("acquisition_redirect_budget_exhausted");
          url = checkedUrl(new URL(response.location, url).toString());
          response = null;
          continue;
        }
        break;
      }
      if (!response) throw new ReadCubeError("acquisition_no_response");
      try {
        if (response.status !== 200)
          throw new ReadCubeError(
            response.status === 401 || response.status === 403
              ? "acquisition_access_unavailable"
              : "acquisition_http_failure",
          );
        if (response.mediaType === "text/html" || response.mediaType === "application/xhtml+xml")
          throw new ReadCubeError("acquisition_html_or_login_response");
        if (
          input.document.mediaType === "pdf" &&
          !["application/pdf", "application/octet-stream"].includes(response.mediaType!)
        )
          throw new ReadCubeError("acquisition_media_type_mismatch");
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of response.body) {
          bytes += chunk.byteLength;
          if (bytes > input.document.maxBytes) throw new ReadCubeError("acquisition_exceeds_limit");
          chunks.push(Buffer.from(chunk));
        }
        const data = Buffer.concat(chunks);
        const sha256 = createHash("sha256").update(data).digest("hex");
        if (
          bytes === 0 ||
          (input.expectedBytes !== null && bytes !== input.expectedBytes) ||
          (input.expectedSha256 !== null && sha256 !== input.expectedSha256.toLowerCase())
        )
          throw new ReadCubeError("acquisition_source_integrity_mismatch");
        directory = await mkdtemp(join(dirname(input.document.path), ".readcube-acquisition-"));
        const temporary = join(directory, "file");
        await writeFile(temporary, data, { flag: "wx", mode: 0o600 });
        const captured = await inspectAttachmentFile({ ...input.document, path: temporary });
        if (captured.local.bytes !== bytes || captured.local.sha256 !== sha256)
          throw new ReadCubeError("acquisition_validated_bytes_changed");
        if (this.publication === null) {
          await link(temporary, input.document.path);
          return finish("verified-local", null, bytes, sha256);
        }
        const fileHandle = await open(temporary, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          await fileHandle.sync();
        } finally {
          await fileHandle.close();
        }
        const fileIdentity = await publicationIdentity(temporary);
        const destinationDirectory = await realpath(dirname(input.document.path));
        const directoryIdentity = await acquisitionDirectoryIdentity(destinationDirectory);
        const checkpoint: AcquisitionPublication = {
          planToken: token,
          document: { ...input.document, sourceUrl: publicUrl(initial) },
          bytes,
          sha256,
          pages: captured.local.pages,
          fileIdentity,
          directoryIdentity,
          sourceKind: input.sourceKind,
          sourceUrlSha256: createHash("sha256").update(initial.toString()).digest("hex"),
          expectedBytes: input.expectedBytes,
          expectedSha256: input.expectedSha256,
          checkedSources: input.checkedSources.map((row) => ({ ...row, url: publicUrl(new URL(row.url)) })),
          supplementCoverage: input.supplementCoverage,
        };
        await this.publication.beforePublish(structuredClone(checkpoint));
        if (
          !sameIdentity(fileIdentity, await publicationIdentity(temporary)) ||
          !sameIdentity(directoryIdentity, await acquisitionDirectoryIdentity(destinationDirectory)) ||
          (await realpath(dirname(input.document.path))) !== destinationDirectory
        )
          throw new ReadCubeError("acquisition_publication_changed");
        await link(temporary, input.document.path); // no overwrite, even a racing destination
        await syncDirectory(destinationDirectory);
        if (
          !sameIdentity(fileIdentity, await publicationIdentity(input.document.path)) ||
          (await realpath(dirname(input.document.path))) !== destinationDirectory ||
          !sameIdentity(directoryIdentity, await acquisitionDirectoryIdentity(destinationDirectory))
        )
          throw new ReadCubeError("acquisition_published_identity_changed");
        await this.publication.afterPublish(structuredClone(checkpoint));
        if (
          !sameIdentity(fileIdentity, await publicationIdentity(input.document.path)) ||
          !sameIdentity(directoryIdentity, await acquisitionDirectoryIdentity(destinationDirectory))
        )
          throw new ReadCubeError("acquisition_published_identity_changed");
        return finish("verified-local", null, bytes, sha256);
      } finally {
        response.cancel();
      }
    } catch (error) {
      return finish("failed", failure(error), null, null);
    } finally {
      if (directory !== null) await rm(directory, { recursive: true });
    }
  }
}

export function resolveDocumentInput(
  value:
    | { kind: "doi"; doi: string }
    | { kind: "url"; url: string; expectedDoi: string }
    | { kind: "local-file"; path: string; expectedDoi: string },
) {
  const doi = normalizeDoi(value.kind === "doi" ? value.doi : value.expectedDoi).normalized;
  if (!doi) throw new ReadCubeError("invalid_doi");
  if (value.kind === "url") checkedUrl(value.url);
  if (value.kind === "local-file" && !isAbsolute(value.path)) throw new ReadCubeError("absolute_source_path_required");
  return {
    doi,
    input: value.kind === "url" ? { ...value, url: publicUrl(new URL(value.url)) } : value,
    resolverUrl: `https://doi.org/${encodeURIComponent(doi)}`,
    nextStep:
      value.kind === "local-file"
        ? "inspect local bytes and identity/version evidence before attachment preview"
        : "inspect exact DOI/publisher/open-repository source pages, enumerate scoped supplements, then preview explicit candidate download",
    discoveryPerformed: false,
    libraryWritten: false,
  };
}
