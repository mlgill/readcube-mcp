import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createWriteStream } from "node:fs";
import { link, lstat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CookieJar } from "tough-cookie";
import { z } from "zod";
import type { CredentialProvider } from "./credentials.js";
import { normalizeDoi } from "./doi.js";
import {
  metadataRepairFieldsSchema,
  recordMetadataFieldsSchema,
  type MetadataRepairFields,
  type RecordMetadataFields,
} from "./organization-schema.js";
import { manualRecordSchema, type ManualRecord } from "./record-schema.js";
import { verifyDownload } from "./documents.js";
import type { AttachmentRequest, AttachmentReply, PendingUpload } from "./attachment.js";

const SERVICES = "https://services.readcube.com";
const SYNC = "https://sync.readcube.com";
const LOGIN = `${SERVICES}/authentication/login`;
const JSON_LIMIT_BYTES = 8 * 1024 * 1024;
const MAX_SEARCH_CURSORS = 20;
// Observed on the authenticated Files download path. Never allow arbitrary URLs
// or the whole cloudfront.net namespace, and never send session cookies here.
const DOWNLOAD_HOSTS = new Set(["d182ef1scqaxcz.cloudfront.net"]);
// Observed on an authorized unique-file upload and exact saved-byte readback.
// S3 is a shared host: authorize only ReadCube's exact path-style bucket.
const UPLOAD_DESTINATIONS = new Map([["s3.amazonaws.com", "/sync.objects.readcube.com/"]]);
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/i);
const fileSchema = z.object({
  name: z.string().nullish(),
  size: z.number().int().nonnegative(),
  sha256: hash,
  type: z.string().nullish(),
  file_type: z.string().nullish(),
  pages: z.number().nullish(),
});
const paperSchema = z.object({
  id: identifier,
  collection_id: identifier,
  deleted: z.boolean(),
  article: z.object({
    title: z.string().nullable().optional(),
    authors: z.array(z.string()).nullish(),
    year: z.union([z.number(), z.string(), z.null()]).optional(),
    journal: z.string().nullable().optional(),
    journal_abbrev: z.string().nullable().optional(),
    abstract: z.string().nullable().optional(),
    volume: z.string().nullable().optional(),
    issue: z.string().nullable().optional(),
    pagination: z.string().nullable().optional(),
    isbn: z.string().nullable().optional(),
    issn: z.string().nullable().optional(),
  }),
  ext_ids: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
  user_data: z.object({
    rating: z.number().nullable().optional(),
    notes: z.string().nullable().optional(),
    tags: z.array(z.string()).nullish(),
    star: z.union([z.boolean(), z.number(), z.null()]).optional(),
    color: z.union([z.number(), z.string(), z.null()]).optional(),
    unread: z.boolean().nullish(),
    has_annotations: z.boolean().nullish(),
    created: z.union([z.string(), z.number()]).nullish(),
    modified: z.union([z.string(), z.number()]).nullish(),
  }),
  list_ids: z.array(z.string()),
  files: z.array(fileSchema),
  primary_file_hash: hash.nullish(),
  primary_file_type: z.string().nullish(),
  item_type: z.string().nullish(),
  custom_metadata: z.record(z.string(), z.unknown()).nullish(),
});
type Paper = z.infer<typeof paperSchema>;
const librarySchema = z.object({
  id: identifier,
  name: z.string().nullable(),
  shared: z.boolean(),
  status: z.string(),
  description: z.string().nullable().optional(),
});
const listSchema = z.object({
  id: identifier,
  collection_id: identifier,
  name: z.string(),
  deleted: z.boolean(),
  item_ids: z.array(z.string()),
  parent_id: identifier.nullish(),
  public_id: z.string().nullish(),
});
export const smartListSchema = z.object({
  id: identifier,
  collection_id: identifier,
  name: z.string(),
  deleted: z.boolean(),
  query: z.string(),
  sort: z.array(z.string()).nullish(),
  search_mode: z.string().nullish(),
  created: z.string().nullish(),
  modified: z.string().nullish(),
  incomplete: z.boolean().nullish(),
  public_id: z.string().nullish(),
});
// Preserve content and drawing geometry, but exclude account ownership fields.
// Page/coordinate values are source values, not inferred PDF page labels.
const point = z.tuple([z.number(), z.number()]);
const annotationSchema = z.object({
  id: identifier,
  item_id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}:[a-zA-Z0-9_-]{1,128}$/),
  type: z.string(),
  sha256: hash.nullish(),
  text: z.string().nullish(),
  note: z.string().nullish(),
  has_note: z.boolean().nullish(),
  deleted: z.boolean().optional(),
  page_start: z.number().int().nonnegative().nullish(),
  page_end: z.number().int().nonnegative().nullish(),
  rects: z.array(z.tuple([z.number(), z.number(), z.number(), z.number()])).nullish(),
  paths: z.array(z.array(point)).nullish(),
  color_id: z.number().nullish(),
  position: point.nullish(),
  stroke_opacity: z.number().nullish(),
  stroke_width: z.array(z.number()).nullish(),
  source: z.string().nullish(),
  renderer: z.string().nullish(),
  created: z.string().nullish(),
  modified: z.string().nullish(),
});

export class ReadCubeError extends Error {
  retryAfterSeconds?: number;
  fields?: string[];
  constructor(public readonly code: string) {
    super(code);
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const error = new ReadCubeError("unexpected_response_schema");
    const known = new Set([
      "user",
      "id",
      "collections",
      "name",
      "shared",
      "status",
      "description",
      "lists",
      "items",
      "item",
      "total",
      "scroll_id",
      "collection_id",
      "deleted",
      "article",
      "authors",
      "title",
      "year",
      "journal",
      "journal_abbrev",
      "abstract",
      "volume",
      "issue",
      "pagination",
      "isbn",
      "issn",
      "ext_ids",
      "user_data",
      "rating",
      "notes",
      "tags",
      "star",
      "color",
      "unread",
      "has_annotations",
      "created",
      "modified",
      "list_ids",
      "files",
      "size",
      "sha256",
      "type",
      "file_type",
      "pages",
      "primary_file_hash",
      "primary_file_type",
      "item_type",
      "item_ids",
      "download_url",
    ]);
    for (const field of [
      "annotations",
      "item_id",
      "text",
      "note",
      "has_note",
      "page_start",
      "page_end",
      "rects",
      "paths",
      "position",
      "color_id",
      "stroke_opacity",
      "stroke_width",
      "source",
      "renderer",
      "custom_metadata",
      "parent_id",
      "result",
      "object",
      "saved",
      "merged",
    ])
      known.add(field);
    error.fields = [
      ...new Set(
        result.error.issues.map((issue) =>
          issue.path
            .map((part) => (typeof part === "number" ? "[]" : known.has(String(part)) ? String(part) : "?"))
            .join("."),
        ),
      ),
    ].slice(0, 10);
    throw error;
  }
  return result.data;
}

function checkedId(value: string) {
  return parse(identifier, value);
}

// Exported for offline contract tests; this function never dispatches a write.
export function parseFileAttachmentReply(raw: unknown, libraryId: string, paperId: string): AttachmentReply {
  if (
    typeof raw === "object" &&
    raw !== null &&
    "merged" in raw &&
    raw.merged !== undefined &&
    raw.merged !== null &&
    raw.merged !== false
  )
    throw new ReadCubeError("attachment_response_identity_mismatch");
  if (typeof raw === "object" && raw !== null && "item" in raw && typeof raw.item === "object" && raw.item !== null) {
    const item = raw.item;
    if (
      ("id" in item && item.id !== paperId) ||
      ("collection_id" in item && item.collection_id !== libraryId) ||
      ("deleted" in item && item.deleted !== false) ||
      ("type" in item && item.type !== "item")
    )
      throw new ReadCubeError("attachment_response_identity_mismatch");
  }
  // add_file acknowledges identity but does not promise the full GET metadata
  // projection. The workflow independently GETs and verifies all saved fields.
  const reply = parse(
    z.object({
      status: z.literal("ok"),
      item: z
        .object({
          id: identifier,
          collection_id: identifier,
          deleted: z.literal(false).optional(),
          type: z.literal("item").optional(),
        })
        .nullish(),
      upload_id: identifier.nullish(),
      upload_url: z.string().url().nullish(),
    }),
    raw,
  );
  if (reply.item) {
    if (
      reply.item.id !== paperId ||
      reply.item.collection_id !== libraryId ||
      reply.item.deleted ||
      reply.upload_id ||
      reply.upload_url
    )
      throw new ReadCubeError("attachment_response_identity_mismatch");
    return { kind: "attached" };
  }
  if (!reply.upload_id || !reply.upload_url) throw new ReadCubeError("attachment_response_incomplete");
  return { kind: "upload", uploadId: reply.upload_id, uploadUrl: reply.upload_url };
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.headers.get("content-type")?.includes("application/json")) {
    await response.body?.cancel();
    throw new ReadCubeError("unexpected_response_type");
  }
  if (!response.body) throw new ReadCubeError("empty_response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > JSON_LIMIT_BYTES) throw new ReadCubeError("response_too_large");
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof ReadCubeError) throw error;
    throw new ReadCubeError("invalid_json_response");
  } finally {
    reader.releaseLock();
  }
}

export type SearchRequest = {
  libraryId: string;
  query: string | null;
  field: "title" | "doi" | "authors";
  pageSize: number;
  maxPages: number;
  cursor: string | null;
};
type Scan = {
  libraryId: string;
  query: string | null;
  field: SearchRequest["field"];
  pageSize: number;
  projection: "summary" | "full";
  scroll: string | null;
  total: number | null;
  seen: Set<string>;
};

function summary(paper: Paper) {
  return {
    id: paper.id,
    libraryId: paper.collection_id,
    ...paper.article,
    abstract: undefined,
    ext_ids: paper.ext_ids,
    list_ids: paper.list_ids,
    fileCount: paper.files.length,
  };
}

export class ReadCubeClient {
  #jar = new CookieJar();
  #connected = false;
  #accountId: string | null = null;
  #sessionGeneration = 0;
  #scans = new Map<string, Scan>();
  constructor(
    private readonly fetcher: typeof fetch,
    private readonly credentials: CredentialProvider,
  ) {}

  get connected() {
    return this.#connected;
  }
  get sessionGeneration() {
    return this.#sessionGeneration;
  }
  disconnect() {
    this.#sessionGeneration++;
    this.#connected = false;
    this.#accountId = null;
    this.#jar = new CookieJar();
    this.#scans.clear();
    return { connected: false, sessionStorage: "cleared from this process; not a server-side logout" };
  }

  async #request(url: string, options: RequestInit) {
    let response: Response;
    try {
      response = await this.fetcher(url, { ...options, redirect: "manual" });
    } catch {
      throw new ReadCubeError("network_error");
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) {
        this.disconnect();
        throw new ReadCubeError("authentication_required");
      }
      if (response.status === 403) throw new ReadCubeError("permission_denied");
      if (response.status === 404) throw new ReadCubeError("not_found");
      if (response.status === 429) {
        const retry = response.headers.get("retry-after");
        const error = new ReadCubeError("rate_limited");
        if (retry !== null && /^\d+$/.test(retry)) error.retryAfterSeconds = Number(retry);
        throw error;
      }
      throw new ReadCubeError(
        response.status >= 300 && response.status < 400 ? "unexpected_redirect" : "service_error",
      );
    }
    return response;
  }

  async connect(onePasswordItemId: string, onePasswordVaultId: string, keychainServiceName?: string) {
    this.disconnect();
    try {
      let credentials;
      try {
        credentials = await this.credentials(onePasswordItemId, onePasswordVaultId, keychainServiceName);
      } catch (error) {
        // Only a missing setting's name passes through; every other credential failure stays opaque.
        if (error instanceof Error && error.message === "credential_setting_missing")
          throw Object.assign(new ReadCubeError("credential_setting_missing"), {
            fields: [String((error as Error & { setting?: unknown }).setting)],
          });
        throw new ReadCubeError("credential_access_failed");
      }
      const body = new URLSearchParams({ client: "webapp", api: "", client_version: "", ...credentials });
      const response = await this.#request(LOGIN, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
      const data = await readJson(response);
      // Login has no status property. Verify user presence, then a protected read.
      const login = parse(z.object({ user: z.object({ id: z.union([z.string().min(1), z.number().int()]) }) }), data);
      for (const cookie of response.headers.getSetCookie()) await this.#jar.setCookie(cookie, LOGIN);
      if (!(await this.#jar.getCookieString(`${SERVICES}/collections`)))
        throw new ReadCubeError("authentication_required");
      this.#connected = true;
      this.#accountId = String(login.user.id);
      const libraries = await this.listLibraries();
      return { connected: true, experimental: true, sessionStorage: "process memory only", libraries };
    } catch (error) {
      this.disconnect();
      if (error instanceof ReadCubeError) throw error;
      throw new ReadCubeError("authentication_failed");
    }
  }

  async #get(base: typeof SERVICES | typeof SYNC, path: string) {
    if (!this.#connected) throw new ReadCubeError("authentication_required");
    const generation = this.#sessionGeneration;
    const url = base + path;
    const cookie = await this.#jar.getCookieString(url);
    if (generation !== this.#sessionGeneration) throw new ReadCubeError("session_changed");
    if (!cookie) {
      this.disconnect();
      throw new ReadCubeError("authentication_required");
    }
    const response = await this.#request(url, { headers: { Cookie: cookie, Accept: "application/json" } });
    if (generation !== this.#sessionGeneration) {
      await response.body?.cancel();
      throw new ReadCubeError("session_changed");
    }
    for (const value of response.headers.getSetCookie()) await this.#jar.setCookie(value, url);
    return readJson(response);
  }

  async listLibraries() {
    const data = parse(z.object({ collections: z.array(librarySchema) }), await this.#get(SERVICES, "/collections"));
    return data.collections;
  }

  /** Explicit provider capability inspection, not permission inferred from visibility.
   * Unknown capability values stay null. This contains no credentials. */
  async getManagementContext(libraryId: string) {
    checkedId(libraryId);
    const raw = parse(
      z.object({
        collection: z.object({
          id: identifier,
          status: z.string(),
          name: z.string().nullable().optional(),
          shared: z.boolean().optional(),
          public_id: z.string().nullish(),
          user: z.record(z.string(), z.unknown()).optional(),
          custom_fields: z
            .array(
              z.object({ field: z.string().min(1), type: z.string().min(1), lookups: z.array(z.unknown()).optional() }),
            )
            .optional(),
        }),
      }),
      await this.#get(SERVICES, `/collections/${libraryId}`),
    ).collection;
    if (raw.id !== libraryId || this.#accountId === null) throw new ReadCubeError("record_identity_mismatch");
    const permissions: Record<string, boolean | null> = {};
    if (raw.user !== undefined)
      for (const [key, value] of Object.entries(raw.user)) {
        if (/^can_[a-z_]+$/.test(key)) permissions[key] = typeof value === "boolean" ? value : null;
      }
    return {
      accountId: this.#accountId,
      libraryId,
      status: raw.status,
      name: raw.name,
      shared: raw.shared,
      public_id: raw.public_id,
      permissions,
      customFields: raw.custom_fields,
    };
  }

  async getManagementAccess(libraryId: string) {
    const c = await this.getManagementContext(libraryId);
    const capability = (key: string) =>
      c.status === "active" && c.permissions[key] === true
        ? true
        : c.status !== "active" || c.permissions[key] === false
          ? false
          : null;
    return {
      accountId: c.accountId,
      libraryId,
      capabilities: {
        editLists: capability("can_manage_list"),
        deleteLists: capability("can_manage_list"),
        editSmartLists: capability("can_manage_smartlist"),
        deleteSmartLists: capability("can_manage_smartlist"),
        shareSmartLists: capability("can_publish_list"),
      },
    };
  }

  async assertTagWritePermission(libraryId: string) {
    const c = await this.getManagementContext(libraryId);
    if (c.status !== "active" || c.permissions.can_tag_item !== true)
      throw new ReadCubeError("tag_write_permission_unverified");
    return { accountId: c.accountId, libraryId };
  }

  async getPaperManagementContext(libraryId: string) {
    const c = await this.getManagementContext(libraryId);
    if (c.customFields === undefined) throw new ReadCubeError("custom_field_schema_unavailable");
    return {
      accountId: c.accountId,
      libraryId,
      status: c.status,
      permissions: c.permissions,
      customFields: c.customFields,
    };
  }

  /** Raw collection/member snapshots are internal comparison material only.
   * Management journals store digests, never these payloads. */
  async getLibraryManagementSnapshot(libraryId: string) {
    checkedId(libraryId);
    const collection = parse(
      z.object({ collection: z.record(z.string(), z.unknown()) }),
      await this.#get(SERVICES, `/collections/${libraryId}`),
    ).collection;
    const editable = parse(
      z.object({ collection: z.record(z.string(), z.unknown()) }),
      await this.#get(SERVICES, `/collections/${libraryId}/members`),
    ).collection;
    if (this.#accountId === null) throw new ReadCubeError("authentication_required");
    for (const row of [collection, editable]) {
      if (
        (!("id" in row) && !("collection_id" in row)) ||
        ("id" in row && row.id !== libraryId) ||
        ("collection_id" in row && row.collection_id !== libraryId)
      )
        throw new ReadCubeError("record_identity_mismatch");
    }
    return { accountId: this.#accountId, collection, editable };
  }

  async listLibraryManagementLibraries() {
    const data = parse(
      z.object({ collections: z.array(librarySchema), total: z.number().int().nonnegative().optional() }),
      await this.#get(SERVICES, "/collections"),
    );
    if (this.#accountId === null) throw new ReadCubeError("authentication_required");
    if (
      new Set(data.collections.map((l) => l.id)).size !== data.collections.length ||
      (data.total !== undefined && data.total !== data.collections.length)
    )
      throw new ReadCubeError("incomplete_library_inventory");
    return {
      accountId: this.#accountId,
      libraries: data.collections,
      complete: data.total !== undefined && data.total === data.collections.length,
    };
  }

  async patchLibraryManagement(libraryId: string, input: { name: string; description: string }) {
    const patch = parse(
      z
        .object({
          name: z
            .string()
            .min(1)
            .max(200)
            .refine((s) => s === s.trim()),
          description: z.string().max(10000),
        })
        .strict(),
      input,
    );
    if (!this.#connected) throw new ReadCubeError("authentication_required");
    const generation = this.#sessionGeneration;
    const url = `${SERVICES}/collections/${checkedId(libraryId)}`;
    const cookie = await this.#jar.getCookieString(url);
    if (generation !== this.#sessionGeneration) throw new ReadCubeError("session_changed");
    if (!cookie) {
      this.disconnect();
      throw new ReadCubeError("authentication_required");
    }
    const response = await this.#request(url, {
      method: "PATCH",
      headers: { Cookie: cookie, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (generation !== this.#sessionGeneration) {
      await response.body?.cancel();
      throw new ReadCubeError("session_changed");
    }
    for (const value of response.headers.getSetCookie()) await this.#jar.setCookie(value, url);
    const raw = await readJson(response);
    const data = parse(z.object({ collection: librarySchema }), raw);
    if (
      data.collection.id !== libraryId ||
      data.collection.name !== patch.name ||
      data.collection.description !== patch.description ||
      data.collection.status !== "active" ||
      !data.collection.shared
    )
      throw new ReadCubeError("management_response_field_mismatch");
    for (const acknowledgement of [
      raw,
      typeof raw === "object" && raw !== null && "collection" in raw ? raw.collection : null,
    ]) {
      if (
        typeof acknowledgement === "object" &&
        acknowledgement !== null &&
        (("saved" in acknowledgement && acknowledgement.saved !== true) ||
          ("merged" in acknowledgement && acknowledgement.merged !== null && acknowledgement.merged !== false) ||
          (acknowledgement === raw && "status" in acknowledgement && acknowledgement.status !== "ok"))
      ) {
        throw new ReadCubeError("management_response_contradiction");
      }
    }
    return { libraryId, name: data.collection.name, description: data.collection.description };
  }

  async scanPaperManagementLibrary(libraryId: string, budget: { pageSize: number; maxPages: number }) {
    const scan = await this.scanPapers({ libraryId, ...budget, cursor: null });
    this.discardSearch(scan.nextCursor);
    return { papers: scan.papers, complete: scan.complete };
  }

  async getCrossLibraryContext(libraryId: string) {
    const c = await this.getManagementContext(libraryId);
    return { accountId: c.accountId, libraryId, status: c.status, permissions: c.permissions, shared: c.shared };
  }

  async scanCrossLibraryPapers(libraryId: string, budget: { pageSize: number; maxPages: number }) {
    return this.scanPaperManagementLibrary(libraryId, budget);
  }

  /** Single-copy source-backed primitive, exposed only through guarded plans.
   * No caller-selected ID exists in the inspected provider contract. */
  async copyCrossLibraryPaper(sourceLibraryId: string, paperId: string, destinationLibraryId: string) {
    checkedId(sourceLibraryId);
    checkedId(paperId);
    checkedId(destinationLibraryId);
    if (sourceLibraryId === destinationLibraryId) throw new ReadCubeError("copy_same_library");
    if (!this.#connected) throw new ReadCubeError("authentication_required");
    const generation = this.#sessionGeneration;
    const url = `${SYNC}/collections/${destinationLibraryId}/bulk_single`;
    const cookie = await this.#jar.getCookieString(url);
    if (generation !== this.#sessionGeneration) throw new ReadCubeError("session_changed");
    if (!cookie) {
      this.disconnect();
      throw new ReadCubeError("authentication_required");
    }
    const response = await this.#request(url, {
      method: "POST",
      headers: { Cookie: cookie, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "item",
        action_name: "create_copy",
        data: [
          {
            data: {
              from_collection_id: sourceLibraryId,
              item_id: paperId,
              copy_user_data: true,
              copy_files: "all",
              resolve: false,
              skip_resolve: true,
              merge: false,
            },
          },
        ],
      }),
    });
    if (generation !== this.#sessionGeneration) {
      await response.body?.cancel();
      throw new ReadCubeError("session_changed");
    }
    for (const value of response.headers.getSetCookie()) await this.#jar.setCookie(value, url);
    const raw = await readJson(response);
    // Validate the acknowledgement and destination identity here. The workflow
    // durably checkpoints that identity before validating the remaining content.
    // A malformed metadata field must not discard an otherwise exact new ID.
    const data = parse(
      z.object({
        result: z
          .array(
            z.object({
              saved: z.literal(true),
              merged: z.union([z.literal(false), z.null()]),
              object: z
                .object({
                  id: identifier,
                  collection_id: identifier,
                  deleted: z.literal(false),
                  type: z.literal("item"),
                })
                .passthrough(),
            }),
          )
          .length(1),
      }),
      raw,
    );
    if (
      typeof raw === "object" &&
      raw !== null &&
      (("status" in raw && raw.status !== "ok") ||
        ("saved" in raw && raw.saved !== true) ||
        ("merged" in raw && raw.merged !== null && raw.merged !== false))
    )
      throw new ReadCubeError("copy_acknowledgment_conflict");
    const copied = data.result[0]!.object;
    if (copied.collection_id !== destinationLibraryId || copied.deleted || copied.id === paperId)
      throw new ReadCubeError("copy_response_identity_mismatch");
    return {
      paperId: copied.id,
      paper: structuredClone((raw as { result: { object: Record<string, unknown> }[] }).result[0]!.object),
    };
  }

  async scanManagementPapers(input: { libraryId: string; pageSize: number; maxPages: number }) {
    const result = await this.scanPaperManagementLibrary(input.libraryId, input);
    return {
      complete: result.complete,
      papers: result.papers.map((p) => {
        if (p.deleted) throw new ReadCubeError("record_identity_mismatch");
        return { ...p, deleted: false as const };
      }),
    };
  }

  async readManagementLists(libraryId: string) {
    // The published client getAllByCollectionId/query path treats this exact
    // parameterless endpoint as a whole inventory, without pagination. Reject
    // unknown envelope/pagination fields instead of inventing a missing total.
    const data = parse(
      z
        .object({
          status: z.literal("ok"),
          lists: z.array(listSchema),
          total: z.number().int().nonnegative().optional(),
          refinements: z.record(z.string(), z.unknown()).optional(),
          total_human: z.string().optional(),
        })
        .strict(),
      await this.#get(SYNC, `/collections/${checkedId(libraryId)}/lists`),
    );
    if (
      (data.total !== undefined && data.total !== data.lists.length) ||
      new Set(data.lists.map((l) => l.id)).size !== data.lists.length
    )
      throw new ReadCubeError("incomplete_list_inventory");
    if (data.lists.some((l) => l.collection_id !== libraryId)) throw new ReadCubeError("record_identity_mismatch");
    const lists = data.lists.filter((l) => !l.deleted);
    const completeLists = [];
    for (const list of lists) {
      const detail = await this.getManagementList(libraryId, list.id);
      // Missing public state is not silently treated as unshared.
      completeLists.push(
        parse(listSchema.extend({ deleted: z.literal(false), parent_id: identifier.nullable() }), detail),
      );
    }
    return {
      complete: true,
      lists: completeLists,
      completenessEvidence:
        "Published-client unpaginated whole-inventory contract; workflow must compare two stable snapshots. No server transaction guarantee.",
    };
  }

  async getManagementList(libraryId: string, listId: string) {
    const data = parse(
      z.object({ status: z.literal("ok"), list: listSchema }),
      await this.#get(SYNC, `/collections/${checkedId(libraryId)}/lists/${checkedId(listId)}`),
    );
    if (data.list.id !== listId || data.list.collection_id !== libraryId || data.list.deleted)
      throw new ReadCubeError("record_identity_mismatch");
    return data.list;
  }

  async readManagementSmartLists(libraryId: string) {
    const data = parse(
      z
        .object({
          status: z.literal("ok"),
          smartlists: z.array(smartListSchema),
          total: z.number().int().nonnegative().optional(),
          refinements: z.record(z.string(), z.unknown()).optional(),
          total_human: z.string().optional(),
        })
        .strict(),
      await this.#get(SYNC, `/collections/${checkedId(libraryId)}/smartlists`),
    );
    if (
      (data.total !== undefined && data.total !== data.smartlists.length) ||
      new Set(data.smartlists.map((l) => l.id)).size !== data.smartlists.length
    )
      throw new ReadCubeError("incomplete_smart_list_inventory");
    if (data.smartlists.some((l) => l.collection_id !== libraryId)) throw new ReadCubeError("record_identity_mismatch");
    const lists = data.smartlists.filter((l) => !l.deleted);
    const completeLists = [];
    for (const list of lists) {
      const detail = await this.getSmartList(libraryId, list.id);
      completeLists.push(parse(smartListSchema.extend({ deleted: z.literal(false) }), detail));
    }
    return {
      complete: true,
      lists: completeLists,
      completenessEvidence:
        "Published-client unpaginated whole-inventory contract; workflow must compare two stable snapshots. No server transaction guarantee.",
    };
  }

  discardSearch(cursor: string | null) {
    if (cursor !== null) this.#scans.delete(cursor);
  }

  // Published web client dataItem.bulkPost contract (chunk-2M5BD7G4.js).
  // Internal transport primitive; only the preview/confirm workflow exposes it.
  async createDoiRecord(libraryId: string, paperId: string, doi: string) {
    checkedId(libraryId);
    checkedId(paperId);
    if (normalizeDoi(doi).normalized !== doi) throw new ReadCubeError("invalid_doi");
    return this.#createBulkRecord(
      libraryId,
      paperId,
      { id: paperId, ext_ids: { doi }, resolve: true, resolve_files: false, merge: false },
      doi,
    );
  }

  async createManualRecord(libraryId: string, paperId: string, input: ManualRecord) {
    checkedId(libraryId);
    checkedId(paperId);
    const parsed = manualRecordSchema.safeParse(input);
    if (!parsed.success) throw new ReadCubeError("invalid_manual_record");
    return this.#createBulkRecord(
      libraryId,
      paperId,
      {
        ...parsed.data,
        id: paperId,
        ext_ids: {},
        resolve: false,
        skip_resolve: true,
        resolve_files: false,
        merge: false,
      },
      null,
    );
  }

  async #createBulkRecord(libraryId: string, paperId: string, item: unknown, doi: string | null) {
    if (!this.#connected) throw new ReadCubeError("authentication_required");
    const url = `${SYNC}/collections/${libraryId}/bulk`;
    const cookie = await this.#jar.getCookieString(url);
    if (!cookie) {
      this.disconnect();
      throw new ReadCubeError("authentication_required");
    }
    const response = await this.#request(url, {
      method: "POST",
      headers: { Cookie: cookie, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        data: [{ type: "item", action: "create", id: paperId, data: item }],
        include_lists: true,
      }),
    });
    for (const value of response.headers.getSetCookie()) await this.#jar.setCookie(value, url);
    const raw: unknown = await readJson(response);
    // Contradictory acknowledgements must block recovery even when another
    // field is malformed. Safety decisions never depend on diagnostic paths.
    if (typeof raw === "object" && raw !== null && "result" in raw && Array.isArray(raw.result)) {
      for (const row of raw.result) {
        if (typeof row !== "object" || row === null) continue;
        const fields: string[] = [];
        if ("merged" in row && row.merged !== undefined && row.merged !== null && row.merged !== false) {
          fields.push("result.[].merged");
        }
        if ("saved" in row && row.saved === false) fields.push("result.[].saved");
        if ("object" in row && typeof row.object === "object" && row.object !== null) {
          const object = row.object;
          for (const [field, expected] of [
            ["id", paperId],
            ["collection_id", libraryId],
            ["type", "item"],
          ] as const) {
            if (field in object && object[field as keyof typeof object] !== expected)
              fields.push(`result.[].object.${field}`);
          }
          if ("deleted" in object && object.deleted === true) fields.push("result.[].object.deleted");
          if (
            "ext_ids" in object &&
            typeof object.ext_ids === "object" &&
            object.ext_ids !== null &&
            "doi" in object.ext_ids
          ) {
            const responseDoi = object.ext_ids.doi;
            if (
              doi === null
                ? responseDoi !== null && responseDoi !== "" && responseDoi !== undefined
                : typeof responseDoi !== "string" || normalizeDoi(responseDoi).normalized !== doi
            )
              fields.push("result.[].object.ext_ids.doi");
          }
          if (
            doi === null &&
            "ext_ids" in object &&
            typeof object.ext_ids === "object" &&
            object.ext_ids !== null &&
            Object.values(object.ext_ids).some((value) => value !== undefined && value !== null && value !== "")
          )
            fields.push("result.[].object.ext_ids");
        }
        if (fields.length) {
          const conflict = new ReadCubeError("import_response_identity_mismatch");
          conflict.fields = fields;
          throw conflict;
        }
      }
    }
    const data = parse(
      z.object({
        result: z.array(
          z.object({
            saved: z.boolean(),
            merged: z.boolean().nullish(),
            object: paperSchema.extend({ type: z.literal("item") }).nullish(),
          }),
        ),
      }),
      raw,
    );
    const saved = data.result[0];
    if (
      data.result.length !== 1 ||
      !saved?.saved ||
      saved.merged === true ||
      !saved.object ||
      saved.object.id !== paperId ||
      saved.object.collection_id !== libraryId ||
      saved.object.deleted ||
      (doi === null
        ? Object.values(saved.object.ext_ids).some((value) => value !== null && value !== "")
        : typeof saved.object.ext_ids.doi !== "string" || normalizeDoi(saved.object.ext_ids.doi).normalized !== doi)
    ) {
      throw new ReadCubeError("import_response_identity_mismatch");
    }
    return { paperId };
  }

  async listLists(libraryId: string) {
    const data = parse(
      z.object({
        status: z.literal("ok"),
        lists: z.array(listSchema),
        total: z.number().int().nonnegative().optional(),
      }),
      await this.#get(SYNC, `/collections/${checkedId(libraryId)}/lists`),
    );
    if (data.total !== undefined && data.total !== data.lists.length)
      throw new ReadCubeError("incomplete_list_inventory");
    if (data.lists.some((list) => list.collection_id !== libraryId))
      throw new ReadCubeError("record_identity_mismatch");
    if (new Set(data.lists.map((list) => list.id)).size !== data.lists.length)
      throw new ReadCubeError("duplicate_list_id");
    return data.lists.filter((list) => !list.deleted);
  }

  async listSmartLists(libraryId: string) {
    const data = parse(
      z.object({
        status: z.literal("ok"),
        smartlists: z.array(smartListSchema),
        total: z.number().int().nonnegative().optional(),
      }),
      await this.#get(SYNC, `/collections/${checkedId(libraryId)}/smartlists`),
    );
    if (data.total !== undefined && data.total !== data.smartlists.length)
      throw new ReadCubeError("incomplete_smart_list_inventory");
    if (data.smartlists.some((list) => list.collection_id !== libraryId))
      throw new ReadCubeError("record_identity_mismatch");
    if (new Set(data.smartlists.map((list) => list.id)).size !== data.smartlists.length)
      throw new ReadCubeError("duplicate_smart_list_id");
    return data.smartlists.filter((list) => !list.deleted);
  }

  async getSmartList(libraryId: string, smartListId: string) {
    const data = parse(
      z.object({ status: z.literal("ok"), smartlist: smartListSchema }),
      await this.#get(SYNC, `/collections/${checkedId(libraryId)}/smartlists/${checkedId(smartListId)}`),
    );
    if (data.smartlist.collection_id !== libraryId || data.smartlist.id !== smartListId || data.smartlist.deleted)
      throw new ReadCubeError("record_identity_mismatch");
    return data.smartlist;
  }

  /** Server evaluates its native query language; never approximate it locally. */
  async queryLibrary(request: {
    libraryId: string;
    query: string;
    searchMode: string | null;
    sort: string[];
    pageSize: number;
    maxPages: number;
  }) {
    checkedId(request.libraryId);
    if (!request.query.trim() || request.query.length > 16000) throw new ReadCubeError("invalid_library_query");
    if (
      !Number.isInteger(request.pageSize) ||
      request.pageSize < 1 ||
      request.pageSize > 100 ||
      !Number.isInteger(request.maxPages) ||
      request.maxPages < 1 ||
      request.maxPages > 50 ||
      !request.sort.length ||
      request.sort.some((value) => !/^[a-z_]+,(asc|desc)$/.test(value))
    )
      throw new ReadCubeError("invalid_scan_limits");
    const papers: Paper[] = [],
      seen = new Set<string>();
    let scroll: string | null = null,
      total: number | null = null;
    for (let page = 0; page < request.maxPages; page++) {
      const params = new URLSearchParams({ query: request.query, size: String(request.pageSize) });
      for (const value of request.sort) params.append("sort[]", value);
      if (request.searchMode !== null) params.set("search_mode", request.searchMode);
      if (scroll !== null) params.set("scroll_id", scroll);
      const data = parse(
        z.object({
          status: z.literal("ok"),
          items: z.array(paperSchema),
          total: z.number().int().nonnegative(),
          scroll_id: z.string().nullable(),
        }),
        await this.#get(SYNC, `/collections/${request.libraryId}/items?${params}`),
      );
      if (total !== null && total !== data.total) throw new ReadCubeError("query_changed_during_scan");
      total = data.total;
      for (const paper of data.items) {
        if (paper.collection_id !== request.libraryId || paper.deleted)
          throw new ReadCubeError("record_identity_mismatch");
        if (seen.has(paper.id)) throw new ReadCubeError("pagination_repeated_item");
        seen.add(paper.id);
        papers.push(paper);
      }
      if (seen.size > total) throw new ReadCubeError("inconsistent_total");
      if (seen.size === total)
        return { papers, complete: true, total, pagesScanned: page + 1, observationTime: new Date().toISOString() };
      if (!data.items.length || !data.scroll_id) throw new ReadCubeError("incomplete_pagination");
      scroll = data.scroll_id;
    }
    return {
      papers,
      complete: false,
      total,
      pagesScanned: request.maxPages,
      observationTime: new Date().toISOString(),
    };
  }

  // Narrow organization transports matching the published web client. They are
  // exposed only through session-bound preview/confirm plans, never a raw tool.
  async #organizationWrite(path: string, method: "POST" | "PATCH" | "DELETE", body: unknown) {
    if (!this.#connected) throw new ReadCubeError("authentication_required");
    const generation = this.#sessionGeneration;
    const url = SYNC + path;
    const cookie = await this.#jar.getCookieString(url);
    if (generation !== this.#sessionGeneration) throw new ReadCubeError("session_changed");
    if (!cookie) {
      this.disconnect();
      throw new ReadCubeError("authentication_required");
    }
    const response = await this.#request(url, {
      method,
      headers: { Cookie: cookie, Accept: "application/json", "Content-Type": "application/json" },
      ...(method === "DELETE" ? {} : { body: JSON.stringify(body) }),
    });
    if (generation !== this.#sessionGeneration) {
      await response.body?.cancel();
      throw new ReadCubeError("session_changed");
    }
    for (const value of response.headers.getSetCookie()) await this.#jar.setCookie(value, url);
    // Exact outcomes are established by independent reads, including failures.
    const data = await readJson(response);
    parse(z.object({ status: z.literal("ok") }), data);
    if (
      typeof data === "object" &&
      data !== null &&
      (("saved" in data && data.saved === false) ||
        ("merged" in data && data.merged !== undefined && data.merged !== null && data.merged !== false))
    ) {
      throw new ReadCubeError("organization_response_contradiction");
    }
    return data;
  }

  async deleteManagementList(libraryId: string, listId: string) {
    const data = parse(
      z.object({ status: z.literal("ok"), list: listSchema }),
      await this.#organizationWrite(
        `/collections/${checkedId(libraryId)}/lists/${checkedId(listId)}`,
        "DELETE",
        undefined,
      ),
    );
    if (data.list.id !== listId || data.list.collection_id !== libraryId || data.list.deleted !== true)
      throw new ReadCubeError("management_response_identity_mismatch");
    return data.list;
  }

  async patchManagementSmartList(
    libraryId: string,
    smartListId: string,
    fields: { name?: string; query?: string; sort?: string[]; search_mode?: string | null },
  ) {
    const patch = parse(
      z
        .object({
          name: z.string().min(1).max(200).optional(),
          query: z.string().min(1).max(16000).optional(),
          sort: z
            .array(z.string().regex(/^[a-z_]+,(asc|desc)$/))
            .min(1)
            .optional(),
          search_mode: z.string().nullable().optional(),
        })
        .strict(),
      fields,
    );
    if (Object.keys(patch).length === 0) throw new ReadCubeError("invalid_management_action");
    const data = parse(
      z.object({ status: z.literal("ok"), smartlist: smartListSchema }),
      await this.#organizationWrite(
        `/collections/${checkedId(libraryId)}/smartlists/${checkedId(smartListId)}`,
        "PATCH",
        { smartlist: patch },
      ),
    );
    if (data.smartlist.id !== smartListId || data.smartlist.collection_id !== libraryId || data.smartlist.deleted)
      throw new ReadCubeError("management_response_identity_mismatch");
    for (const [key, value] of Object.entries(patch))
      if (!isDeepStrictEqual(data.smartlist[key as keyof typeof data.smartlist], value))
        throw new ReadCubeError("management_response_field_mismatch");
    return data.smartlist;
  }

  async deleteManagementSmartList(libraryId: string, smartListId: string) {
    const data = parse(
      z.object({ status: z.literal("ok"), smartlist: smartListSchema }),
      await this.#organizationWrite(
        `/collections/${checkedId(libraryId)}/smartlists/${checkedId(smartListId)}`,
        "DELETE",
        undefined,
      ),
    );
    if (
      data.smartlist.id !== smartListId ||
      data.smartlist.collection_id !== libraryId ||
      data.smartlist.deleted !== true
    )
      throw new ReadCubeError("management_response_identity_mismatch");
    return data.smartlist;
  }

  async shareManagementSmartList(libraryId: string, smartListId: string, enabled: boolean) {
    if (typeof enabled !== "boolean") throw new ReadCubeError("invalid_management_action");
    const data = parse(
      z.object({ status: z.literal("ok"), object: smartListSchema }),
      await this.#organizationWrite(
        `/collections/${checkedId(libraryId)}/${enabled ? "enable_public" : "disable_public"}?type=smartlist&id=${checkedId(smartListId)}`,
        "POST",
        {},
      ),
    );
    if (data.object.id !== smartListId || data.object.collection_id !== libraryId || data.object.deleted)
      throw new ReadCubeError("management_response_identity_mismatch");
    if (enabled ? typeof data.object.public_id !== "string" || !data.object.public_id : data.object.public_id !== null)
      throw new ReadCubeError("management_response_field_mismatch");
    return data.object;
  }

  async patchPaperManagement(
    libraryId: string,
    paperId: string,
    patch: {
      user_data?: { star?: boolean; color?: string | null };
      ext_ids?: { doi: string };
      custom_metadata?: Record<string, string | number | boolean>;
    },
  ) {
    const fields = parse(
      z
        .object({
          user_data: z
            .object({
              star: z.boolean().optional(),
              color: z
                .enum(["#fe3018", "#fe8e23", "#fed12f", "#00d127", "#1ea4fc", "#fd8afc", "#bfbfbf"])
                .nullable()
                .optional(),
            })
            .strict()
            .optional(),
          ext_ids: z
            .object({ doi: z.string().min(1) })
            .strict()
            .optional(),
          custom_metadata: z
            .record(z.string().regex(/^[a-zA-Z0-9_]+$/), z.union([z.string(), z.number().finite(), z.boolean()]))
            .optional(),
        })
        .strict(),
      patch,
    );
    if (!Object.keys(fields).length) throw new ReadCubeError("invalid_management_action");
    const data = parse(
      z.object({ status: z.literal("ok"), item: paperSchema }),
      await this.#organizationWrite(`/collections/${checkedId(libraryId)}/items/${checkedId(paperId)}`, "PATCH", {
        item: fields,
      }),
    );
    if (data.item.id !== paperId || data.item.collection_id !== libraryId || data.item.deleted)
      throw new ReadCubeError("management_response_identity_mismatch");
    for (const [section, values] of Object.entries(fields)) {
      if (values === undefined) throw new ReadCubeError("invalid_management_action");
      for (const [key, value] of Object.entries(values)) {
        const actual = data.item[section as "user_data" | "ext_ids" | "custom_metadata"];
        if (!actual || !isDeepStrictEqual((actual as Record<string, unknown>)[key], value))
          throw new ReadCubeError("management_response_field_mismatch");
      }
    }
    return data.item;
  }

  async createOrganizationList(libraryId: string, name: string) {
    checkedId(libraryId);
    if (typeof name !== "string" || !name.trim() || name.length > 200 || name !== name.trim())
      throw new ReadCubeError("invalid_organization_action");
    const data = parse(
      z.object({ status: z.literal("ok"), list: listSchema }),
      await this.#organizationWrite(`/collections/${libraryId}/lists`, "POST", {
        list: { collection_id: libraryId, name, parent_id: null },
      }),
    );
    if (
      data.list.collection_id !== libraryId ||
      data.list.deleted ||
      data.list.name !== name ||
      data.list.parent_id !== null
    )
      throw new ReadCubeError("organization_list_response_identity_mismatch");
    return { listId: data.list.id };
  }

  async createSmartList(
    libraryId: string,
    input: { name: string; query: string; sort: string[]; searchMode: string | null },
  ) {
    checkedId(libraryId);
    const smartlist = {
      collection_id: libraryId,
      name: input.name,
      query: input.query,
      sort: input.sort,
      ...(input.searchMode === null ? {} : { search_mode: input.searchMode }),
    };
    const data = parse(
      z.object({ status: z.literal("ok"), smartlist: smartListSchema }),
      await this.#organizationWrite(`/collections/${libraryId}/smartlists`, "POST", { smartlist }),
    );
    if (data.smartlist.collection_id !== libraryId || data.smartlist.deleted)
      throw new ReadCubeError("smart_list_response_identity_mismatch");
    return data.smartlist;
  }

  async addOrganizationListItems(libraryId: string, listId: string, paperIds: string[]) {
    checkedId(libraryId);
    checkedId(listId);
    if (!Array.isArray(paperIds) || paperIds.length < 1 || paperIds.length > 100)
      throw new ReadCubeError("invalid_organization_action");
    for (const paperId of paperIds) checkedId(paperId);
    return this.#organizationWrite(`/collections/${libraryId}/lists/${listId}/add_items`, "POST", {
      item_ids: paperIds,
    });
  }

  async addOrganizationTags(libraryId: string, paperId: string, tags: string[]) {
    checkedId(libraryId);
    checkedId(paperId);
    if (
      !Array.isArray(tags) ||
      tags.length < 1 ||
      tags.length > 100 ||
      tags.some((tag) => typeof tag !== "string" || !tag.trim() || tag.length > 200 || tag !== tag.trim())
    )
      throw new ReadCubeError("invalid_organization_action");
    return this.#organizationWrite(`/collections/${libraryId}/items/${paperId}/add_tags`, "POST", { tags });
  }

  async renameOrganizationList(libraryId: string, listId: string, name: string) {
    checkedId(libraryId);
    checkedId(listId);
    if (typeof name !== "string" || !name.trim() || name !== name.trim() || name.length > 200)
      throw new ReadCubeError("invalid_organization_action");
    return this.#organizationWrite(`/collections/${libraryId}/lists/${listId}`, "PATCH", {
      list: { id: listId, collection_id: libraryId, name },
    });
  }

  async removeOrganizationListItems(libraryId: string, listId: string, paperIds: string[]) {
    checkedId(libraryId);
    checkedId(listId);
    if (!Array.isArray(paperIds) || !paperIds.length || paperIds.length > 100)
      throw new ReadCubeError("invalid_organization_action");
    for (const paperId of paperIds) checkedId(paperId);
    return this.#organizationWrite(`/collections/${libraryId}/lists/${listId}/remove_items`, "POST", {
      item_ids: paperIds,
    });
  }

  async setOrganizationTags(libraryId: string, paperId: string, tags: string[]) {
    checkedId(libraryId);
    checkedId(paperId);
    if (
      !Array.isArray(tags) ||
      tags.length > 100 ||
      tags.some((tag) => typeof tag !== "string" || !tag.trim() || tag !== tag.trim() || tag.length > 200)
    )
      throw new ReadCubeError("invalid_organization_action");
    return this.#organizationWrite(`/collections/${libraryId}/items/${paperId}/set_tags`, "POST", { tags });
  }

  async setManagementTags(libraryId: string, paperId: string, tags: string[]) {
    checkedId(libraryId);
    checkedId(paperId);
    if (
      !Array.isArray(tags) ||
      tags.length > 100 ||
      new Set(tags).size !== tags.length ||
      tags.some((tag) => typeof tag !== "string" || !tag.trim() || tag !== tag.trim() || tag.length > 200)
    )
      throw new ReadCubeError("invalid_organization_action");
    const data = parse(
      z.object({ status: z.literal("ok"), item: paperSchema }),
      await this.#organizationWrite(`/collections/${libraryId}/items/${paperId}/set_tags`, "POST", { tags }),
    );
    if (data.item.id !== paperId || data.item.collection_id !== libraryId || data.item.deleted)
      throw new ReadCubeError("management_response_identity_mismatch");
    if (
      !Array.isArray(data.item.user_data.tags) ||
      !isDeepStrictEqual([...data.item.user_data.tags].sort(), [...tags].sort())
    )
      throw new ReadCubeError("management_response_field_mismatch");
    return data.item;
  }

  async setOrganizationRating(libraryId: string, paperId: string, rating: number | null) {
    checkedId(libraryId);
    checkedId(paperId);
    if (rating !== null && (!Number.isInteger(rating) || rating < 1 || rating > 5))
      throw new ReadCubeError("invalid_organization_action");
    return this.#organizationWrite(`/collections/${libraryId}/items/${paperId}`, "PATCH", {
      item: { user_data: { rating } },
    });
  }

  async repairOrganizationMetadata(libraryId: string, paperId: string, fields: MetadataRepairFields) {
    checkedId(libraryId);
    checkedId(paperId);
    const parsed = metadataRepairFieldsSchema.safeParse(fields);
    if (!parsed.success) throw new ReadCubeError("invalid_metadata_repair");
    return this.#organizationWrite(`/collections/${libraryId}/items/${paperId}`, "PATCH", {
      item: { article: parsed.data },
    });
  }

  async repairOrganizationRecordFields(libraryId: string, paperId: string, fields: RecordMetadataFields) {
    checkedId(libraryId);
    checkedId(paperId);
    const parsed = recordMetadataFieldsSchema.safeParse(fields);
    if (!parsed.success) throw new ReadCubeError("invalid_metadata_repair");
    return this.#organizationWrite(`/collections/${libraryId}/items/${paperId}`, "PATCH", { item: parsed.data });
  }

  async reparentOrganizationList(libraryId: string, listId: string, parentId: string | null) {
    checkedId(libraryId);
    checkedId(listId);
    if (parentId !== null) checkedId(parentId);
    return this.#organizationWrite(`/collections/${libraryId}/lists/${listId}`, "PATCH", {
      list: { id: listId, collection_id: libraryId, parent_id: parentId },
    });
  }

  attachmentUploadCapability() {
    return { enabled: true, reason: null };
  }

  // Published chunk-T34E3OLF.js createUpload + chunk-2M5BD7G4.js addFile.
  // The same hash request is the documented finalization after pending completes.
  async requestFileAttachment(
    libraryId: string,
    paperId: string,
    request: AttachmentRequest,
  ): Promise<AttachmentReply> {
    checkedId(libraryId);
    checkedId(paperId);
    const payload = parse(
      z
        .object({
          file_name: z
            .string()
            .min(1)
            .max(240)
            .refine((value) => !/[\\/\x00-\x1f]/.test(value)),
          file_size: z.number().int().positive(),
          primary: z.literal(false),
          hash,
          resolve: z.literal(false),
          skip_resolve: z.literal(true),
          merge: z.literal(false),
          source_url: z.string().url().optional(),
        })
        .strict(),
      request,
    );
    if (!this.attachmentUploadCapability().enabled) throw new ReadCubeError("upload_origin_not_verified");
    if (!this.#connected) throw new ReadCubeError("authentication_required");
    const url = `${SYNC}/collections/${libraryId}/items/${paperId}/add_file`;
    const cookie = await this.#jar.getCookieString(url);
    if (!cookie) {
      this.disconnect();
      throw new ReadCubeError("authentication_required");
    }
    const response = await this.#request(url, {
      method: "POST",
      headers: { Cookie: cookie, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    for (const value of response.headers.getSetCookie()) await this.#jar.setCookie(value, url);
    const raw = await readJson(response);
    const reply = parseFileAttachmentReply(raw, libraryId, paperId);
    if (reply.kind === "upload") this.#uploadUrl(reply.uploadUrl);
    return reply;
  }

  #uploadUrl(value: string) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new ReadCubeError("invalid_upload_url");
    }
    const prefix = UPLOAD_DESTINATIONS.get(url.hostname);
    if (
      url.protocol !== "https:" ||
      !prefix ||
      !url.pathname.startsWith(prefix) ||
      url.pathname.length === prefix.length ||
      url.port ||
      url.username ||
      url.password ||
      url.hash
    )
      throw new ReadCubeError("unapproved_upload_host");
    return url;
  }

  async uploadAttachmentBytes(
    uploadUrl: string,
    bytes: Uint8Array,
    mediaType: "application/pdf" | "application/octet-stream",
  ) {
    const url = this.#uploadUrl(uploadUrl);
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength < 1 ||
      !["application/pdf", "application/octet-stream"].includes(mediaType)
    )
      throw new ReadCubeError("invalid_upload_bytes");
    // No Cookie/Authorization, redirect forwarding, retries or session handling.
    // Only a signed exact approved origin receives the explicitly approved bytes.
    let response: Response;
    try {
      response = await this.fetcher(url.toString(), {
        method: "PUT",
        redirect: "manual",
        headers: { Accept: "application/json", "Content-Type": mediaType },
        body: Buffer.from(bytes),
      });
    } catch {
      throw new ReadCubeError("attachment_upload_network_error");
    }
    await response.body?.cancel();
    if (response.status !== 200)
      throw new ReadCubeError(
        response.status >= 300 && response.status < 400
          ? "attachment_upload_redirect_rejected"
          : "attachment_upload_not_acknowledged",
      );
  }

  async readPendingUpload(libraryId: string, uploadId: string): Promise<PendingUpload> {
    checkedId(libraryId);
    checkedId(uploadId);
    const rows = parse(
      z.record(identifier, z.object({ status: z.enum(["uploading", "completed", "failed"]), hash: hash.nullish() })),
      await this.#get(SYNC, `/collections/${libraryId}/items/uploads_pending`),
    );
    const row = rows[uploadId];
    return row ? { status: row.status, hash: row.hash ?? null } : null;
  }

  async promoteAttachment(libraryId: string, paperId: string, sha256: string) {
    checkedId(libraryId);
    checkedId(paperId);
    parse(hash, sha256);
    return this.#organizationWrite(`/collections/${libraryId}/items/${paperId}/set_primary`, "POST", { hash: sha256 });
  }

  async getPaper(libraryId: string, paperId: string) {
    const data = parse(
      z.object({ status: z.literal("ok"), item: paperSchema }),
      await this.#get(SYNC, `/collections/${checkedId(libraryId)}/items/${checkedId(paperId)}`),
    );
    if (data.item.id !== paperId || data.item.collection_id !== libraryId)
      throw new ReadCubeError("record_identity_mismatch");
    if (data.item.deleted) throw new ReadCubeError("paper_deleted");
    return data.item;
  }

  /** Internal write preconditions retain every returned JSON field. These raw
   * snapshots are never registered as a tool or included in public receipts. */
  async getReadingSnapshot(libraryId: string, paperId: string) {
    checkedId(libraryId);
    checkedId(paperId);
    const rawPaper = await this.#get(SYNC, `/collections/${libraryId}/items/${paperId}`);
    const paper = parse(z.object({ status: z.literal("ok"), item: paperSchema }), rawPaper).item;
    if (paper.id !== paperId || paper.collection_id !== libraryId || paper.deleted)
      throw new ReadCubeError("record_identity_mismatch");
    const rawAnnotations = await this.#get(SYNC, `/collections/${libraryId}/items/${paperId}/annotations`);
    const rows = parse(
      z.object({ status: z.literal("ok"), annotations: z.array(annotationSchema) }),
      rawAnnotations,
    ).annotations;
    const seen = new Set<string>();
    for (const row of rows) {
      if (row.item_id !== `${libraryId}:${paperId}` || seen.has(row.id))
        throw new ReadCubeError("record_identity_mismatch");
      seen.add(row.id);
    }
    return {
      paper: structuredClone((rawPaper as { item: Record<string, unknown> }).item),
      annotations: structuredClone((rawAnnotations as { annotations: Record<string, unknown>[] }).annotations),
    };
  }

  async #readingWrite(
    libraryId: string,
    paperId: string,
    path: string,
    method: "POST" | "PATCH",
    body: unknown,
    bulk: boolean,
    annotationId: string | null,
  ) {
    checkedId(libraryId);
    checkedId(paperId);
    if (!this.#connected) throw new ReadCubeError("authentication_required");
    const url = SYNC + path;
    const cookie = await this.#jar.getCookieString(url);
    if (!cookie) {
      this.disconnect();
      throw new ReadCubeError("authentication_required");
    }
    const response = await this.#request(url, {
      method,
      headers: { Cookie: cookie, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    for (const value of response.headers.getSetCookie()) await this.#jar.setCookie(value, url);
    const raw = await readJson(response);
    if (annotationId !== null && typeof raw === "object" && raw !== null) {
      const annotation = "annotation" in raw ? raw.annotation : raw;
      if (
        typeof annotation === "object" &&
        annotation !== null &&
        (("id" in annotation && annotation.id !== annotationId) ||
          ("item_id" in annotation && annotation.item_id !== `${libraryId}:${paperId}`) ||
          ("deleted" in annotation && annotation.deleted === true))
      )
        throw new ReadCubeError("reading_response_identity_mismatch");
    }
    const candidates =
      bulk && typeof raw === "object" && raw !== null && "result" in raw && Array.isArray(raw.result)
        ? raw.result
        : [raw];
    for (const candidate of candidates) {
      if (typeof candidate !== "object" || candidate === null) continue;
      if (
        ("saved" in candidate && candidate.saved === false) ||
        ("merged" in candidate &&
          candidate.merged !== undefined &&
          candidate.merged !== null &&
          candidate.merged !== false)
      )
        throw new ReadCubeError("reading_response_identity_mismatch");
      const object = "object" in candidate ? candidate.object : "item" in candidate ? candidate.item : undefined;
      if (
        typeof object === "object" &&
        object !== null &&
        (("id" in object && object.id !== paperId) ||
          ("collection_id" in object && object.collection_id !== libraryId) ||
          ("deleted" in object && object.deleted === true) ||
          ("type" in object && object.type !== "item"))
      )
        throw new ReadCubeError("reading_response_identity_mismatch");
    }
    if (bulk) {
      const result = parse(
        z.object({
          result: z.array(
            z.object({ saved: z.literal(true), object: z.object({ id: identifier, collection_id: identifier }) }),
          ),
        }),
        raw,
      ).result;
      if (result.length !== 1 || result[0]!.object.id !== paperId || result[0]!.object.collection_id !== libraryId)
        throw new ReadCubeError("reading_response_identity_mismatch");
    } else parse(z.object({ status: z.literal("ok") }), raw);
  }

  async setReadingState(libraryId: string, paperId: string, unread: boolean) {
    if (typeof unread !== "boolean") throw new ReadCubeError("invalid_reading_action");
    return this.#readingWrite(
      libraryId,
      paperId,
      `/collections/${checkedId(libraryId)}/bulk_single`,
      "POST",
      {
        type: "item",
        action_name: unread ? "unview" : "view",
        data: [{ id: checkedId(paperId), data: {} }],
        include_lists: true,
      },
      true,
      null,
    );
  }

  async setReadingNotes(libraryId: string, paperId: string, notes: string | null) {
    if (notes !== null && (typeof notes !== "string" || notes.length > 100000))
      throw new ReadCubeError("invalid_reading_action");
    return this.#readingWrite(
      libraryId,
      paperId,
      `/collections/${checkedId(libraryId)}/items/${checkedId(paperId)}/set_notes`,
      "POST",
      { notes },
      false,
      null,
    );
  }

  async editReadingAnnotation(
    libraryId: string,
    paperId: string,
    annotationId: string,
    note: string,
    selectedType: string,
  ) {
    checkedId(annotationId);
    if (
      typeof note !== "string" ||
      note.length > 100000 ||
      !["note", "highlight", "underline", "strikethrough"].includes(selectedType)
    )
      throw new ReadCubeError("invalid_reading_action");
    return this.#readingWrite(
      libraryId,
      paperId,
      `/collections/${checkedId(libraryId)}/items/${checkedId(paperId)}/annotations/${annotationId}`,
      "PATCH",
      selectedType === "note" ? { note } : { note, has_note: Boolean(note) },
      false,
      annotationId,
    );
  }

  async createReadingNote(
    libraryId: string,
    paperId: string,
    note: {
      id: string;
      sha256: string;
      page_start: number;
      position: [number, number];
      note: string;
      color_id: number;
      renderer: "pdfjs";
      source: "reader";
      type: "note";
    },
  ) {
    parse(
      annotationSchema.omit({ item_id: true }).extend({
        type: z.literal("note"),
        sha256: hash,
        note: z.string().max(100000),
        color_id: z.number().int().min(1).max(12),
        renderer: z.literal("pdfjs"),
        source: z.literal("reader"),
        position: point,
      }),
      note,
    );
    return this.#readingWrite(
      libraryId,
      paperId,
      `/collections/${checkedId(libraryId)}/bulk_single`,
      "POST",
      { type: "item", action_name: "add_annotation", data: [{ id: checkedId(paperId), data: note }] },
      true,
      null,
    );
  }

  async listDocuments(libraryId: string, paperId: string) {
    const paper = await this.getPaper(libraryId, paperId);
    return {
      libraryId,
      paperId,
      title: paper.article.title,
      documents: paper.files.map((file) => ({
        ...file,
        isPrimary:
          paper.primary_file_hash == null ? null : paper.primary_file_hash.toLowerCase() === file.sha256.toLowerCase(),
        role: file.type === "supplement" ? "supplement" : file.type === "article" ? "article" : "unknown",
        roleEvidence: "ReadCube file.type; unknown is not inferred from extension or file order",
      })),
      scope: "Files attached to this record; not all files available from its publisher",
    };
  }

  async getAnnotations(libraryId: string, paperId: string, fileSha256: string | null, maxAnnotations: number) {
    if (!Number.isSafeInteger(maxAnnotations) || maxAnnotations < 1 || maxAnnotations > 5000)
      throw new ReadCubeError("invalid_annotation_limit");
    if (fileSha256 !== null) parse(hash, fileSha256);
    const paper = await this.getPaper(libraryId, paperId);
    const hashes = new Set(paper.files.map((file) => file.sha256.toLowerCase()));
    if (fileSha256 !== null && !hashes.has(fileSha256.toLowerCase())) throw new ReadCubeError("file_not_in_record");
    const data = parse(
      z.object({ status: z.literal("ok"), annotations: z.array(annotationSchema) }),
      await this.#get(SYNC, `/collections/${checkedId(libraryId)}/items/${checkedId(paperId)}/annotations`),
    );
    const seen = new Set<string>();
    for (const annotation of data.annotations) {
      if (annotation.item_id !== `${libraryId}:${paperId}`) throw new ReadCubeError("record_identity_mismatch");
      if (seen.has(annotation.id)) throw new ReadCubeError("duplicate_annotation_id");
      seen.add(annotation.id);
    }
    const active = data.annotations.filter((annotation) => annotation.deleted !== true);
    const selected = active.filter(
      (annotation) => fileSha256 === null || annotation.sha256?.toLowerCase() === fileSha256.toLowerCase(),
    );
    return {
      libraryId,
      paperId,
      fileSha256,
      annotations: selected.slice(0, maxAnnotations).map((annotation) => ({
        ...annotation,
        fileInCurrentRecord: annotation.sha256 == null ? null : hashes.has(annotation.sha256.toLowerCase()),
      })),
      returnedCount: Math.min(selected.length, maxAnnotations),
      matchingCount: selected.length,
      activeCount: active.length,
      sourceCount: data.annotations.length,
      complete: selected.length <= maxAnnotations,
      pageConvention: "Source page_start/page_end preserved without conversion; not printed page labels",
      geometryConvention: "Source geometry preserved; no coordinate conversion or PDF rendering performed",
      scope: "Annotations returned by the ReadCube record endpoint; fileSha256=null includes unlinked annotations",
      observationTime: new Date().toISOString(),
    };
  }

  async search(request: SearchRequest) {
    return this.#scan(request, summary, "summary");
  }

  /** Full projected current records, sharing existing pagination safeguards. */
  async scanPapers(request: { libraryId: string; pageSize: number; maxPages: number; cursor: string | null }) {
    return this.#scan({ ...request, query: null, field: "title" }, (paper: Paper) => paper, "full");
  }

  async #scan<T>(request: SearchRequest, project: (paper: Paper) => T, projection: Scan["projection"]) {
    checkedId(request.libraryId);
    if (
      !Number.isInteger(request.pageSize) ||
      request.pageSize < 1 ||
      request.pageSize > 100 ||
      !Number.isInteger(request.maxPages) ||
      request.maxPages < 1 ||
      request.maxPages > 50
    )
      throw new ReadCubeError("invalid_scan_limits");
    if (request.query !== null && !request.query.trim()) throw new ReadCubeError("empty_search_query");
    const doi = request.field === "doi" && request.query !== null ? normalizeDoi(request.query).normalized : null;
    if (request.field === "doi" && request.query !== null && doi === null) throw new ReadCubeError("invalid_doi");
    const previous = request.cursor === null ? null : this.#scans.get(request.cursor);
    if (request.cursor !== null && !previous) throw new ReadCubeError("invalid_or_expired_cursor");
    if (
      previous &&
      ["libraryId", "query", "field", "pageSize"].some(
        (key) => previous[key as keyof Scan] !== request[key as keyof SearchRequest],
      )
    )
      throw new ReadCubeError("cursor_query_mismatch");
    if (previous && previous.projection !== projection) throw new ReadCubeError("cursor_projection_mismatch");
    if (!previous && this.#scans.size >= MAX_SEARCH_CURSORS) throw new ReadCubeError("too_many_open_searches");
    const scan: Scan = previous
      ? { ...previous, seen: new Set(previous.seen) }
      : {
          libraryId: request.libraryId,
          query: request.query,
          field: request.field,
          pageSize: request.pageSize,
          projection,
          scroll: null,
          total: null,
          seen: new Set(),
        };
    const papers: T[] = [];
    let complete = false;
    let pagesScanned = 0;
    for (; pagesScanned < request.maxPages;) {
      const parameters = new URLSearchParams({ size: String(scan.pageSize), "sort[]": "title,asc" });
      if (scan.scroll !== null) parameters.set("scroll_id", scan.scroll);
      const data = parse(
        z.object({
          status: z.literal("ok"),
          items: z.array(paperSchema),
          total: z.number().int().nonnegative(),
          scroll_id: z.string().nullable(),
        }),
        await this.#get(SYNC, `/collections/${scan.libraryId}/items?${parameters}`),
      );
      pagesScanned++;
      if (scan.total !== null && scan.total !== data.total) throw new ReadCubeError("library_changed_during_scan");
      scan.total = data.total;
      for (const paper of data.items) {
        if (paper.collection_id !== scan.libraryId) throw new ReadCubeError("record_identity_mismatch");
        if (scan.seen.has(paper.id)) throw new ReadCubeError("pagination_repeated_item");
        scan.seen.add(paper.id);
        if (paper.deleted) continue;
        const matches =
          request.query === null ||
          (request.field === "doi"
            ? typeof paper.ext_ids.doi === "string" && normalizeDoi(paper.ext_ids.doi).normalized === doi
            : request.field === "title"
              ? paper.article.title?.toLowerCase().includes(request.query.toLowerCase()) === true
              : paper.article.authors?.some((author) => author.toLowerCase().includes(request.query!.toLowerCase())) ===
                true);
        if (matches) papers.push(project(paper));
      }
      if (scan.seen.size > data.total) throw new ReadCubeError("inconsistent_total");
      complete = scan.seen.size === data.total;
      if (complete) break;
      if (data.items.length === 0 || !data.scroll_id) throw new ReadCubeError("incomplete_pagination");
      scan.scroll = data.scroll_id;
    }
    if (request.cursor !== null) this.#scans.delete(request.cursor);
    const nextCursor = complete ? null : randomUUID();
    if (nextCursor !== null) this.#scans.set(nextCursor, scan);
    return {
      papers,
      complete,
      nextCursor,
      scannedTotal: scan.seen.size,
      sourceTotal: scan.total,
      pagesScanned,
      scope: { libraryId: scan.libraryId, query: scan.query, field: scan.field },
      matchSemantics:
        scan.query === null
          ? "list all active records"
          : scan.field === "doi"
            ? "exact normalized DOI"
            : "case-insensitive substring",
      observationTime: new Date().toISOString(),
    };
  }

  async download(libraryId: string, paperId: string, fileSha256: string, destination: string, maxBytes: number) {
    parse(hash, fileSha256);
    if (!isAbsolute(destination)) throw new ReadCubeError("absolute_destination_required");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new ReadCubeError("invalid_download_limit");
    try {
      await lstat(destination);
      throw new ReadCubeError("destination_exists");
    } catch (error) {
      if (error instanceof ReadCubeError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new ReadCubeError("destination_unavailable");
    }
    const paper = await this.getPaper(libraryId, paperId);
    const source = paper.files.find((file) => file.sha256.toLowerCase() === fileSha256.toLowerCase());
    if (!source) throw new ReadCubeError("file_not_in_record");
    if (source.size > maxBytes) throw new ReadCubeError("download_exceeds_limit");
    const query = new URLSearchParams({ "item_ids[]": paperId });
    const data = parse(
      z.record(identifier, z.array(fileSchema.extend({ download_url: z.string().optional() }))),
      await this.#get(SYNC, `/collections/${libraryId}/items/files_with_urls?${query}`),
    );
    const file = data[paperId]?.find((file) => file.sha256.toLowerCase() === fileSha256.toLowerCase());
    if (!file?.download_url) throw new ReadCubeError("download_unavailable");
    if (file.size !== source.size) throw new ReadCubeError("file_metadata_changed");
    let url: URL;
    try {
      url = new URL(file.download_url);
    } catch {
      throw new ReadCubeError("invalid_download_url");
    }
    if (url.protocol !== "https:" || !DOWNLOAD_HOSTS.has(url.hostname) || url.port || url.username || url.password)
      throw new ReadCubeError("unapproved_download_host");
    const response = await this.#request(url.toString(), { method: "GET" });
    if (!response.body) throw new ReadCubeError("empty_download");
    const temporary = join(dirname(destination), `.readcube-${randomUUID()}.part`);
    let received = 0;
    let ownsTemporary = false;
    try {
      const output = createWriteStream(temporary, { flags: "wx", mode: 0o600 });
      output.once("open", () => {
        ownsTemporary = true;
      });
      await pipeline(
        Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            received += chunk.length;
            callback(
              received > maxBytes || received > source.size ? new ReadCubeError("download_exceeds_limit") : null,
              chunk,
            );
          },
        }),
        output,
      );
      const verification = await verifyDownload({
        path: temporary,
        expectedBytes: source.size,
        expectedSha256: source.sha256,
        expectedType: source.file_type?.toLowerCase() === "pdf" ? "pdf" : "other",
      });
      if (!verification.passedAvailableChecks) throw new ReadCubeError("download_integrity_failed");
      // Atomic no-clobber publication; rename would overwrite an existing file.
      await link(temporary, destination);
      return {
        ...verification,
        path: destination,
        libraryId,
        paperId,
        originalName: source.name,
        fileType: source.file_type,
        isPrimary:
          paper.primary_file_hash == null
            ? null
            : paper.primary_file_hash.toLowerCase() === source.sha256.toLowerCase(),
      };
    } catch (error) {
      if (error instanceof ReadCubeError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      throw new ReadCubeError(code === "EEXIST" ? "destination_exists" : "download_or_file_write_failed");
    } finally {
      if (ownsTemporary) await unlink(temporary).catch(() => {});
    }
  }
}
