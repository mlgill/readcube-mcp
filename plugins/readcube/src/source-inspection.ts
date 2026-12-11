import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PDFDocument } from "pdf-lib";
import { z } from "zod";
import { checkedUrl, isPublicAddress, type PublicResolver, type PublicTransport } from "./acquisition.js";
import { normalizeDoi } from "./doi.js";
import { ReadCubeError } from "./readcube.js";
import { sourceProvenance } from "./source-provenance.js";

const execute = promisify(execFile);
const network = {
  approvedOrigins: z.array(z.string().url()).min(1).max(30),
  maxRedirects: z.number().int().min(0).max(8),
  maxBytes: z
    .number()
    .int()
    .positive()
    .max(8 * 1024 * 1024),
  maxCandidates: z.number().int().min(1).max(500),
};
export const inspectDocumentInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("doi"), doi: z.string().min(1), ...network }).strict(),
  z.object({ kind: z.literal("url"), url: z.string().url(), expectedDoi: z.string().nullable(), ...network }).strict(),
  z
    .object({
      kind: z.literal("local-pdf"),
      path: z.string().refine(isAbsolute),
      pdftotextPath: z.string().refine(isAbsolute),
      expectedDoi: z.string().nullable(),
      maxFileBytes: z
        .number()
        .int()
        .positive()
        .max(512 * 1024 * 1024),
      maxTextBytes: z
        .number()
        .int()
        .positive()
        .max(8 * 1024 * 1024),
      maxPages: z.number().int().min(1).max(1000),
      maxCandidates: z.number().int().min(1).max(500),
    })
    .strict(),
]);
export const discoverDocumentSourcesSchema = z
  .object({
    pages: z
      .array(z.object({ url: z.string().url(), kind: z.enum(["publisher", "repository"]) }).strict())
      .min(1)
      .max(30),
    expectedDoi: z.string().nullable(),
    ...network,
  })
  .strict();
type IdentityEvidence = {
  doi: string;
  original: string;
  source: "metadata" | "url" | "text";
  context: "document-identifier" | "body-candidate" | "reference";
  evidence: string;
};
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const knownFailure = (error: unknown) => (error instanceof ReadCubeError ? error.code : "source_inspection_failed");

/** Preserve known public scholarly query identifiers; signed/unknown query
 * values never enter tool evidence. Redacted URLs are not download candidates. */
export function discloseSourceUrl(value: string) {
  return sourceProvenance(checkedUrl(value));
}
function entities(value: string) {
  return value.replace(/&(?:amp|quot|apos|lt|gt|nbsp);|&#(?:x[\da-f]+|\d+);/gi, (entity) => {
    if (entity.startsWith("&#")) {
      const code =
        entity[2]?.toLowerCase() === "x"
          ? Number.parseInt(entity.slice(3, -1), 16)
          : Number.parseInt(entity.slice(2, -1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "�";
    }
    return (
      { "&amp;": "&", "&quot;": '"', "&apos;": "'", "&lt;": "<", "&gt;": ">", "&nbsp;": " " } as Record<string, string>
    )[entity.toLowerCase()]!;
  });
}
function text(value: string) {
  return entities(
    value
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
      .replace(/<[^>]*>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}
function attributes(tag: string) {
  const result: Record<string, string> = {};
  for (const match of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g))
    result[match[1]!.toLowerCase()] = entities(match[2] ?? match[3] ?? match[4]!);
  return result;
}
function safeText(value: string) {
  return value.replace(/https?:\/\/[^\s<>"']+/gi, (raw) => {
    try {
      const url = new URL(raw);
      url.username = "";
      url.password = "";
      return sourceProvenance(url).url;
    } catch {
      return "[redacted URL]";
    }
  });
}
function evidence(
  value: string,
  source: IdentityEvidence["source"],
  context: IdentityEvidence["context"],
): IdentityEvidence | null {
  const doi = normalizeDoi(value).normalized;
  const original = safeText(value);
  return doi === null ? null : { doi, original, source, context, evidence: original.slice(0, 300) };
}
function textDois(value: string): IdentityEvidence[] {
  const result: IdentityEvidence[] = [];
  const references = value.search(/(?:^|\n)\s*(?:References|Bibliography)\s*(?:\n|$)/i);
  const urls = [...value.matchAll(/https?:\/\/[^\s<>"']+/gi)];
  for (const match of value.matchAll(/10\.\d{4,9}\/[^\s<>"']+/g)) {
    const url = urls.find((url) => match.index! >= url.index! && match.index! < url.index! + url[0].length);
    // A resolver URL's query is transport data, not DOI suffix data. DOI-like
    // substrings inside arbitrary signed download URLs are not identifiers.
    if (url && !/^https?:\/\/(?:dx\.)?doi\.org\//i.test(url[0])) continue;
    const entry = evidence(
      url?.[0] ?? match[0],
      "text",
      references >= 0 && match.index! >= references
        ? "reference"
        : url || /doi\s*:?\s*$/i.test(value.slice(Math.max(0, match.index! - 32), match.index))
          ? "document-identifier"
          : "body-candidate",
    );
    if (entry) result.push(entry);
  }
  return result;
}
type SourceFile = {
  url: string;
  sourceUrlSha256: string;
  role: "primary" | "supplement" | "unknown";
  roleConflict?: boolean;
  mediaType: string | null;
  evidence: string;
  version: "version-of-record" | "preprint" | "unknown";
};
function mergeFiles(files: SourceFile[]) {
  const byUrl = new Map<string, SourceFile>();
  const conflictingRoles = new Set<string>();
  for (const file of files) {
    if (file.roleConflict) {
      conflictingRoles.add(file.url);
      byUrl.set(file.url, file);
      continue;
    }
    if (conflictingRoles.has(file.url)) continue;
    const prior = byUrl.get(file.url);
    if (!prior) byUrl.set(file.url, file);
    else if (prior.role === "unknown" && file.role !== "unknown") byUrl.set(file.url, file);
    else if (file.role !== "unknown" && prior.role !== "unknown" && file.role !== prior.role) {
      conflictingRoles.add(file.url);
      byUrl.set(file.url, {
        ...file,
        role: "unknown",
        roleConflict: true,
        evidence: "Conflicting primary/supplement link roles; explicit inspection required",
      });
    }
  }
  return [...byUrl.values()];
}
export function inspectSourceHtml(html: string, sourceUrl: string, expectedDoi: string | null, maxCandidates: number) {
  const source = checkedUrl(sourceUrl);
  const candidates: IdentityEvidence[] = [];
  const meta = new Map<string, string[]>();
  // Metadata only from the head; referenced papers' embedded metadata cannot
  // silently become the current document's identity.
  const head = html.match(/<head\b[^>]*>([\s\S]*?)<\/head\s*>/i)?.[1] ?? "";
  for (const match of head.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    const name = (attrs.name ?? attrs.property ?? "").toLowerCase();
    const content = attrs.content;
    if (!content) continue;
    meta.set(name, [...(meta.get(name) ?? []), content]);
    if (["citation_doi", "dc.identifier", "prism.doi"].includes(name)) {
      const entry = evidence(content, "metadata", "document-identifier");
      if (entry) candidates.push(entry);
    }
  }
  const urlDoi =
    source.hostname === "doi.org" || source.hostname === "dx.doi.org"
      ? normalizeDoi(source.toString()).normalized
      : source.hostname === "journals.plos.org"
        ? normalizeDoi(source.searchParams.get("id") ?? "").normalized
        : null;
  if (urlDoi) candidates.push(evidence(urlDoi, "url", "document-identifier")!);
  const visible = html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ");
  candidates.push(...textDois(entities(visible.replace(/<[^>]*>/g, "\n"))));
  const unique = [
    ...new Map(candidates.map((entry) => [JSON.stringify([entry.doi, entry.source, entry.context]), entry])).values(),
  ];
  const documentDois = [
    ...new Set(
      unique
        .filter((entry) => entry.context === "document-identifier" && entry.source !== "text")
        .map((entry) => entry.doi),
    ),
  ];
  const expected = expectedDoi === null ? null : normalizeDoi(expectedDoi).normalized;
  if (expectedDoi !== null && expected === null) throw new ReadCubeError("invalid_expected_doi");
  const preprints = [
    ...new Set(
      [...text(visible).matchAll(/\barxiv\s*:\s*((?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v\d+)?)/gi)].map(
        (match) => match[1]!,
      ),
    ),
  ];
  if (source.hostname === "arxiv.org") {
    const id = source.pathname.match(/^\/(?:abs|pdf)\/((?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v\d+)?)(?:\.pdf)?$/i)?.[1];
    if (id) preprints.push(id);
  }
  const files: SourceFile[] = [];
  let redactedLinks = 0;
  let unsafeLinks = 0;
  const add = (value: string, role: "primary" | "supplement" | "unknown", mediaType: string | null, proof: string) => {
    try {
      const target = new URL(value, source);
      target.hash = "";
      const disclosure = discloseSourceUrl(target.toString());
      if (disclosure.redacted) {
        redactedLinks++;
        return;
      }
      files.push({
        url: disclosure.url,
        sourceUrlSha256: disclosure.sourceUrlSha256,
        role,
        mediaType,
        evidence: safeText(proof).slice(0, 500),
        version:
          source.hostname === "arxiv.org"
            ? "preprint"
            : source.hostname === "journals.plos.org" && role === "primary"
              ? "version-of-record"
              : "unknown",
      });
    } catch {
      unsafeLinks++;
    }
  };
  for (const value of meta.get("citation_pdf_url") ?? [])
    add(value, "primary", "pdf", "document citation_pdf_url metadata");
  const blocks = [
    ...html.matchAll(
      /<div\b[^>]*class=["'][^"']*\bsupplementary-material\b[^"']*["'][^>]*>([\s\S]*?)(?=<div\b[^>]*class=["'][^"']*\bsupplementary-material\b|<h2\b|$)/gi,
    ),
  ];
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    const attrs = attributes(match[1]!);
    if (!attrs.href || attrs.href.startsWith("#")) continue;
    const block = blocks.find((block) => match.index! >= block.index! && match.index! < block.index! + block[0].length);
    const label = text(match[2]!);
    const proof = block ? text(block[1]!) : label;
    const suffix = attrs.href.match(/\.([a-z0-9]+)(?:[?#]|$)/i)?.[1]?.toLowerCase();
    const knownSuffix =
      suffix && ["pdf", "xlsx", "xls", "csv", "zip", "docx", "txt", "fasta", "rmd", "tif", "tiff"].includes(suffix);
    const kind = knownSuffix
      ? suffix
      : (proof.match(/\((PDF|XLSX|XLS|CSV|ZIP|DOCX|TXT|FASTA|RMD|TIFF)\)/i)?.[1]?.toLowerCase() ?? null);
    const fileEndpoint = /(?:\/|^)article\/file\?/.test(attrs.href) || /(?:download|full[- ]?text|pdf)/i.test(label);
    if ((!kind && !fileEndpoint) || (!knownSuffix && !fileEndpoint)) continue;
    const role =
      block ||
      /supplement|supporting[- ]?information/i.test(`${attrs.class ?? ""} ${label}`) ||
      /[?&]type=supplementary(?:&|$)/.test(attrs.href)
        ? "supplement"
        : /(?:download|full[- ]?text).*pdf|pdf.*(?:download|full[- ]?text)/i.test(label)
          ? "primary"
          : "unknown";
    add(attrs.href, role, kind, proof);
  }
  const uniqueFiles = mergeFiles(files);
  const title =
    meta.get("citation_title")?.[0] ?? (text(head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "") || null);
  return {
    source: discloseSourceUrl(source.toString()).url,
    sourceSha256: digest(html),
    title: title === null ? null : safeText(title),
    authors: (meta.get("citation_author") ?? []).map(safeText),
    doiCandidates: unique.slice(0, maxCandidates),
    documentDois,
    preprintIdentifiers: [...new Set(preprints)],
    identityStatus:
      expected !== null && documentDois.some((doi) => doi !== expected)
        ? "conflicting"
        : documentDois.length > 1
          ? "ambiguous"
          : documentDois.length === 1
            ? "candidate-identified"
            : "unresolved",
    expectedDoi: expected,
    files: uniqueFiles.slice(0, maxCandidates),
    resultsTruncated: unique.length > maxCandidates || uniqueFiles.length > maxCandidates,
    redactedLinks,
    unsafeLinks,
    doiAbsenceEstablished: false,
    supplementScope:
      "Only links present in this inspected HTML response; no JavaScript widgets, linked repository inventories, or exhaustive publisher claim",
    libraryWritten: false,
  };
}

export class DocumentSourceInspector {
  constructor(
    private readonly resolver: PublicResolver,
    private readonly transport: PublicTransport,
  ) {}
  async #page(value: string, policy: z.infer<typeof discoverDocumentSourcesSchema>) {
    let url = checkedUrl(value);
    const visited = new Set<string>();
    for (const origin of policy.approvedOrigins)
      if (checkedUrl(origin).origin !== origin) throw new ReadCubeError("source_exact_origins_required");
    for (let redirects = 0; redirects <= policy.maxRedirects; redirects++) {
      if (!policy.approvedOrigins.includes(url.origin))
        return { status: "inaccessible" as const, reason: "source_origin_not_approved", nextOrigin: url.origin };
      if (visited.has(url.toString())) throw new ReadCubeError("source_redirect_loop");
      visited.add(url.toString());
      const addresses = await this.resolver(url.hostname);
      if (!addresses.length || addresses.some((row) => !isPublicAddress(row.address)))
        throw new ReadCubeError("source_nonpublic_dns_rejected");
      const response = await this.transport(url, addresses[0]!);
      try {
        if (response.status >= 300 && response.status < 400) {
          if (!response.location || redirects === policy.maxRedirects)
            throw new ReadCubeError("source_redirect_budget_exhausted");
          url = checkedUrl(new URL(response.location, url).toString());
          continue;
        }
        if (response.status !== 200)
          return {
            status: "inaccessible" as const,
            reason:
              response.status === 401 || response.status === 403 ? "source_access_unavailable" : "source_http_failure",
            nextOrigin: null,
          };
        if (!["text/html", "application/xhtml+xml"].includes(response.mediaType!))
          return {
            status: "inaccessible" as const,
            reason: "source_not_html; acquire or inspect PDF separately",
            nextOrigin: null,
          };
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of response.body) {
          bytes += chunk.byteLength;
          if (bytes > policy.maxBytes) throw new ReadCubeError("source_page_exceeds_budget");
          chunks.push(Buffer.from(chunk));
        }
        const html = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
        if (
          /<(?:title|h1)[^>]*>\s*(?:sign in|log in|access denied|checking your browser|just a moment|verify you are human|captcha)/i.test(
            html,
          )
        )
          return { status: "inaccessible" as const, reason: "source_login_or_challenge_page", nextOrigin: null };
        return {
          status: "checked" as const,
          result: inspectSourceHtml(html, url.toString(), policy.expectedDoi, policy.maxCandidates),
          reason: null,
          nextOrigin: null,
        };
      } finally {
        response.cancel();
      }
    }
    throw new ReadCubeError("source_redirect_budget_exhausted");
  }
  async discover(value: z.infer<typeof discoverDocumentSourcesSchema>) {
    const parsed = discoverDocumentSourcesSchema.safeParse(value);
    if (!parsed.success) throw new ReadCubeError("invalid_source_discovery_input");
    const input = parsed.data;
    if (input.expectedDoi !== null && normalizeDoi(input.expectedDoi).normalized === null)
      throw new ReadCubeError("invalid_expected_doi");
    const checkedSources = [];
    for (const page of input.pages) {
      try {
        checkedSources.push({
          url: discloseSourceUrl(page.url).url,
          kind: page.kind,
          ...(await this.#page(page.url, input)),
        });
      } catch (error) {
        checkedSources.push({
          url: (() => {
            try {
              return discloseSourceUrl(page.url).url;
            } catch {
              return null;
            }
          })(),
          kind: page.kind,
          status: "failed" as const,
          reason: knownFailure(error),
          nextOrigin: null,
        });
      }
    }
    const files = mergeFiles(checkedSources.flatMap((page) => ("result" in page ? page.result.files : [])));
    const checkedScopeComplete = checkedSources.every(
      (page) => page.status === "checked" && "result" in page && !page.result.resultsTruncated,
    );
    return {
      checkedSources,
      files,
      checkedScopeComplete,
      inventoryComplete:
        checkedScopeComplete &&
        checkedSources.every(
          (page) => "result" in page && page.result.redactedLinks === 0 && page.result.unsafeLinks === 0,
        ),
      supplementAbsenceEstablished: false,
      coverage:
        "Listed inspected HTML sources only, not all publisher/repository files; page inspection completeness is separate from usable link inventory completeness",
      libraryWritten: false,
    };
  }
  async inspect(value: z.infer<typeof inspectDocumentInputSchema>) {
    const parsed = inspectDocumentInputSchema.safeParse(value);
    if (!parsed.success) throw new ReadCubeError("invalid_document_inspection_input");
    const input = parsed.data;
    if (input.kind !== "local-pdf") {
      const doi =
        input.kind === "doi"
          ? normalizeDoi(input.doi).normalized
          : input.expectedDoi === null
            ? null
            : normalizeDoi(input.expectedDoi).normalized;
      if ((input.kind === "doi" || input.expectedDoi !== null) && doi === null) throw new ReadCubeError("invalid_doi");
      const url = input.kind === "doi" ? `https://doi.org/${encodeURIComponent(doi!)}` : input.url;
      return this.discover({
        pages: [{ url, kind: "publisher" }],
        expectedDoi: doi,
        approvedOrigins: input.approvedOrigins,
        maxRedirects: input.maxRedirects,
        maxBytes: input.maxBytes,
        maxCandidates: input.maxCandidates,
      });
    }
    const binary = await realpath(input.pdftotextPath).catch(() => {
      throw new ReadCubeError("pdftotext_unavailable");
    });
    if (basename(binary) !== "pdftotext" || !(await lstat(binary)).isFile())
      throw new ReadCubeError("pdftotext_unavailable");
    const handle = await open(input.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
      () => {
        throw new ReadCubeError("source_pdf_unreadable");
      },
    );
    let bytes: Buffer;
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size < 1 || before.size > input.maxFileBytes)
        throw new ReadCubeError("source_pdf_over_budget_or_not_regular");
      const chunks: Buffer[] = [];
      let count = 0;
      const buffer = Buffer.alloc(65536);
      while (true) {
        const read = await handle.read(buffer, 0, buffer.length, null);
        if (!read.bytesRead) break;
        count += read.bytesRead;
        if (count > before.size || count > input.maxFileBytes) throw new ReadCubeError("source_pdf_changed");
        chunks.push(Buffer.from(buffer.subarray(0, read.bytesRead)));
      }
      const after = await handle.stat();
      if (
        count !== before.size ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs
      )
        throw new ReadCubeError("source_pdf_changed");
      bytes = Buffer.concat(chunks);
    } finally {
      await handle.close();
    }
    let pdf: PDFDocument;
    try {
      pdf = await PDFDocument.load(bytes, { ignoreEncryption: false, throwOnInvalidObject: true });
    } catch {
      throw new ReadCubeError("source_pdf_invalid_or_encrypted");
    }
    const directory = await mkdtemp(join(tmpdir(), "readcube-source-inspection-"));
    try {
      const snapshot = join(directory, "source.pdf");
      await writeFile(snapshot, bytes, { flag: "wx", mode: 0o600 });
      let extracted: string;
      try {
        extracted = (
          await execute(binary, ["-enc", "UTF-8", "-f", "1", "-l", String(input.maxPages), snapshot, "-"], {
            maxBuffer: input.maxTextBytes,
            encoding: "utf8",
          })
        ).stdout;
      } catch {
        throw new ReadCubeError("source_pdf_text_extraction_failed_or_over_budget");
      }
      const candidates = textDois(extracted);
      const unique = [
        ...new Map(candidates.map((entry) => [JSON.stringify([entry.doi, entry.context]), entry])).values(),
      ];
      const documentDois = [
        ...new Set(unique.filter((entry) => entry.context === "document-identifier").map((entry) => entry.doi)),
      ];
      const expected = input.expectedDoi === null ? null : normalizeDoi(input.expectedDoi).normalized;
      if (input.expectedDoi !== null && expected === null) throw new ReadCubeError("invalid_expected_doi");
      return {
        kind: input.kind,
        path: input.path,
        sha256: digest(bytes),
        bytes: bytes.length,
        pageCount: pdf.getPageCount(),
        inspectedPages: Math.min(input.maxPages, pdf.getPageCount()),
        extractionComplete: pdf.getPageCount() <= input.maxPages,
        title: pdf.getTitle() === undefined ? null : safeText(pdf.getTitle()!),
        titleEvidence: extracted
          .split("\f")[0]!
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .slice(0, 20)
          .map((line) => safeText(line).slice(0, 300)),
        authorMetadata: pdf.getAuthor() === undefined ? null : safeText(pdf.getAuthor()!),
        doiCandidates: unique.slice(0, input.maxCandidates),
        documentDois,
        doiAbsenceEstablished: false,
        expectedDoi: expected,
        identityStatus:
          expected !== null && documentDois.some((doi) => doi !== expected)
            ? "conflicting"
            : documentDois.length > 1
              ? "ambiguous"
              : documentDois.length === 1
                ? "candidate-identified"
                : "unresolved",
        preprintIdentifiers: [
          ...new Set(
            [...extracted.matchAll(/\barxiv\s*:\s*((?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v\d+)?)/gi)].map(
              (match) => match[1]!,
            ),
          ),
        ],
        resultsTruncated: unique.length > input.maxCandidates,
        boundary: extracted.trim()
          ? "Extracted candidates are evidence, not automatic record identity; references/versions remain separate. No external model or OCR."
          : "No extractable text; identity unresolved, OCR unavailable",
        libraryWritten: false,
      };
    } finally {
      await rm(directory, { recursive: true });
    }
  }
}
