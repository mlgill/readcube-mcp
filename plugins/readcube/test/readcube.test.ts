import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { ReadCubeClient, ReadCubeError } from "../src/readcube.js";

const pdf = Buffer.from("%PDF-1.7\nsynthetic fixture, not a complete PDF");
const sha256 = createHash("sha256").update(pdf).digest("hex");
const fixturePaper = (id: string, title: string, doi: string) => ({
  id, collection_id: "library-1", deleted: false,
  article: { title, authors: ["First Author", "Second Author"], year: 2026 },
  ext_ids: { doi }, user_data: { rating: 0, star: null }, list_ids: [],
  files: [{ name: null, size: pdf.length, sha256, file_type: "pdf", pages: null }], primary_file_hash: sha256,
});
const json = (value: unknown, headers: Record<string, string>) => new Response(JSON.stringify(value), {
  headers: { "content-type": "application/json", ...headers },
});

type Handler = (url: URL, options: RequestInit | undefined) => Response | Promise<Response>;
function fixture(handler: Handler) {
  const calls: Array<{ url: URL; options: RequestInit | undefined }> = [];
  const fetcher: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    calls.push({ url, options });
    assert.equal(options?.redirect, "manual");
    if (url.pathname === "/authentication/login") return json({ user: { id: "user-1" }, auth_token: "PRIVATE_TOKEN" }, {
      "set-cookie": "session=PRIVATE_COOKIE; Domain=readcube.com; Path=/; Secure; HttpOnly",
    });
    if (url.hostname.endsWith(".readcube.com")) assert.equal(new Headers(options?.headers).get("cookie"), "session=PRIVATE_COOKIE");
    if (url.pathname === "/collections") return json({ collections: [{ id: "library-1", name: null, shared: false, status: "active" }] }, {});
    return handler(url, options);
  };
  return { client: new ReadCubeClient(fetcher, async () => ({ email: "fixture@example.invalid", password: "PRIVATE_PASSWORD" })), calls };
}
async function expectCode(action: Promise<unknown>, code: string) {
  await assert.rejects(action, error => error instanceof ReadCubeError && error.code === code);
}

test("document roles preserve missing metadata and do not guess from file order", async () => {
  const paper = fixturePaper("p1", "Paper", "10.1000/p");
  const files = [
    { ...paper.files[0], type: "supplement" },
    { ...paper.files[0], sha256: "a".repeat(64), type: "unknown-role", name: "article.pdf" },
  ];
  const { client } = fixture(() => json({ status: "ok", item: { ...paper, files } }, {}));
  await client.connect("fixture-item", "fixture-vault");
  const result = await client.listDocuments("library-1", "p1");
  assert.equal(result.documents[0]?.role, "supplement");
  assert.equal(result.documents[0]?.isPrimary, true);
  assert.equal(result.documents[0]?.name, null);
  assert.equal(result.documents[1]?.role, "unknown");
  assert.equal(result.documents[1]?.isPrimary, false);
});

test("annotations preserve highlights, notes and drawing geometry but remove ownership", async () => {
  const paper = fixturePaper("p1", "Paper", "10.1000/p");
  const records = [
    { id: "a1", item_id: "library-1:p1", type: "highlight", sha256, text: "Selected text", note: "My note", has_note: true, page_start: 0,
      rects: [[1, 2, 3, 4]], user_email: "PRIVATE_EMAIL", user_id: "PRIVATE_ID", createdby: "PRIVATE_OWNER" },
    { id: "a2", item_id: "library-1:p1", type: "freehand", sha256, paths: [[[1, 2], [3, 4]]], stroke_width: [2], note: null },
    { id: "a3", item_id: "library-1:p1", type: "note", note: "Unlinked note" },
    { id: "a4", item_id: "library-1:p1", type: "highlight", sha256: "b".repeat(64), text: "Old file" },
    { id: "a5", item_id: "library-1:p1", type: "highlight", deleted: true },
  ];
  const { client } = fixture(url => json(url.pathname.endsWith("/annotations") ? { status: "ok", annotations: records } : { status: "ok", item: paper }, {}));
  await client.connect("fixture-item", "fixture-vault");
  const limited = await client.getAnnotations("library-1", "p1", null, 1);
  assert.equal(limited.complete, false);
  assert.equal(limited.matchingCount, 4);
  assert.equal(limited.returnedCount, 1);
  assert.equal(limited.sourceCount, 5);
  const all = await client.getAnnotations("library-1", "p1", null, 10);
  assert.equal(all.complete, true);
  assert.equal(all.annotations[0]?.page_start, 0);
  assert.equal(all.annotations[0]?.note, "My note");
  assert.deepEqual(all.annotations[1]?.paths, [[[1, 2], [3, 4]]]);
  assert.equal(all.annotations[2]?.fileInCurrentRecord, null);
  assert.equal(all.annotations[3]?.fileInCurrentRecord, false);
  assert.doesNotMatch(JSON.stringify(all), /PRIVATE_|user_email|createdby/);
  const filtered = await client.getAnnotations("library-1", "p1", sha256.toUpperCase(), 10);
  assert.equal(filtered.matchingCount, 2);
  await expectCode(client.getAnnotations("library-1", "p1", "c".repeat(64), 10), "file_not_in_record");
  await expectCode(client.getAnnotations("library-1", "p1", null, 0), "invalid_annotation_limit");
});

test("annotation identity, duplicate IDs, schema errors and failed reads never become empty results", async () => {
  for (const [records, code] of [
    [[{ id: "a1", item_id: "other-library:p1", type: "note" }], "record_identity_mismatch"],
    [[{ id: "a1", item_id: "library-1:p1", type: "note" }, { id: "a1", item_id: "library-1:p1", type: "note" }], "duplicate_annotation_id"],
    [[{ id: "a1", item_id: "library-1:p1", type: "note", note: { private: "SECRET" } }], "unexpected_response_schema"],
  ] as const) {
    const { client } = fixture(url => json(url.pathname.endsWith("/annotations") ? { status: "ok", annotations: records } : { status: "ok", item: fixturePaper("p1", "Paper", "10.1000/p") }, {}));
    await client.connect("fixture-item", "fixture-vault");
    await expectCode(client.getAnnotations("library-1", "p1", null, 10), code);
  }
  const { client } = fixture(url => url.pathname.endsWith("/annotations") ? new Response("private", { status: 403 }) : json({ status: "ok", item: fixturePaper("p1", "Paper", "10.1000/p") }, {}));
  await client.connect("fixture-item", "fixture-vault");
  await expectCode(client.getAnnotations("library-1", "p1", null, 10), "permission_denied");
});

test("authentication is explicit and in-memory; sessions and tokens stay out of results", async () => {
  const { client, calls } = fixture(() => { throw Error("unexpected"); });
  await expectCode(client.listLibraries(), "authentication_required");
  assert.equal(calls.length, 0);
  const result = await client.connect("fixture-item", "fixture-vault");
  assert.equal(result.connected, true);
  assert.equal(result.libraries[0]?.name, null);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|password|auth_token|Cookie/);
  client.disconnect();
  await expectCode(client.listLibraries(), "authentication_required");
});

test("credential failures are sanitized and make no network requests", async () => {
  const client = new ReadCubeClient(async () => { throw Error("should not call"); }, async () => { throw Error("PRIVATE_SECRET"); });
  await expectCode(client.connect("fixture-item", "fixture-vault"), "credential_access_failed");
  assert.equal(client.connected, false);
});

test("pagination resumes partial scans and keeps duplicate DOI records separate", async () => {
  const { client } = fixture(url => {
    assert.equal(url.searchParams.get("sort[]"), "title,asc");
    return url.searchParams.has("scroll_id")
      ? json({ status: "ok", items: [fixturePaper("p2", "Beta", "10.1000/same")], total: 2, scroll_id: "end" }, {})
      : json({ status: "ok", items: [fixturePaper("p1", "Alpha", "https://doi.org/10.1000/Same")], total: 2, scroll_id: "PRIVATE_SCROLL" }, {});
  });
  await client.connect("fixture-item", "fixture-vault");
  const request = { libraryId: "library-1", query: "10.1000/SAME", field: "doi" as const, pageSize: 1, maxPages: 1, cursor: null };
  const first = await client.search(request);
  assert.equal(first.complete, false);
  assert.equal(first.papers[0]?.id, "p1");
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE_SCROLL/);
  await expectCode(client.search({ ...request, query: "10.1000/other", cursor: first.nextCursor }), "cursor_query_mismatch");
  const last = await client.search({ ...request, cursor: first.nextCursor });
  assert.equal(last.complete, true);
  assert.equal(last.scannedTotal, 2);
  assert.equal(last.papers[0]?.id, "p2");
  await expectCode(client.search({ ...request, cursor: first.nextCursor }), "invalid_or_expired_cursor");
});

test("incomplete, repeated, or changing pages never become a false complete result", async () => {
  for (const code of ["incomplete_pagination", "pagination_repeated_item", "library_changed_during_scan"]) {
    let pages = 0;
    const { client } = fixture(() => {
      pages++;
      return json({ status: "ok", items: pages === 1 || code === "pagination_repeated_item" ? [fixturePaper("p1", "Alpha", "10.1000/a")] : [],
        total: code === "library_changed_during_scan" && pages > 1 ? 3 : 2, scroll_id: "cursor" }, {});
    });
    await client.connect("fixture-item", "fixture-vault");
    await expectCode(client.search({ libraryId: "library-1", query: null, field: "title", pageSize: 1, maxPages: 2, cursor: null }), code);
  }
});

test("missing metadata stays missing and record identity is verified", async () => {
  const paper = fixturePaper("p1", "Alpha", "10.1000/a");
  const { client } = fixture(() => json({ status: "ok", item: { ...paper, import_data: { secret: "PRIVATE_IMPORT" },
    files: paper.files.map(file => ({ ...file, source_url: "https://private.invalid/?Signature=SECRET", user_email: "owner@example.invalid" })) } }, {}));
  await client.connect("fixture-item", "fixture-vault");
  const result = await client.getPaper("library-1", "p1");
  assert.equal(result.article.abstract, undefined);
  assert.equal(result.user_data.rating, 0);
  assert.equal(result.files[0]?.name, null);
  assert.doesNotMatch(JSON.stringify(result), /Signature|PRIVATE_|owner@example|source_url/);
  await expectCode(client.getPaper("library-1", "p2"), "record_identity_mismatch");
});

test("paper reads preserve missing/null/object custom metadata and searches accept each shape", async () => {
  const records = [
    fixturePaper("missing", "Missing", "10.1000/missing"),
    { ...fixturePaper("null", "Null", "10.1000/null"), custom_metadata: null },
    { ...fixturePaper("object", "Object", "10.1000/object"), custom_metadata: { publisher: "Example", keywords: ["alpha", "beta"], nested: { source: "explicit" } } },
  ];
  const { client } = fixture(url => url.pathname.endsWith("/items")
    ? json({ status: "ok", items: records, total: records.length, scroll_id: null }, {})
    : json({ status: "ok", item: records.find(record => record.id === url.pathname.split("/").at(-1)) }, {}));
  await client.connect("fixture-item", "fixture-vault");
  for (const record of records) {
    const actual = await client.getPaper("library-1", record.id);
    assert.equal(Object.hasOwn(actual, "custom_metadata"), Object.hasOwn(record, "custom_metadata"));
    assert.deepEqual(actual.custom_metadata, "custom_metadata" in record ? record.custom_metadata : undefined);
  }
  const scan = await client.search({ libraryId: "library-1", query: null, field: "title", pageSize: 100, maxPages: 1, cursor: null });
  assert.equal(scan.complete, true);
  assert.equal(scan.papers.length, 3);
  for (const record of records) {
    const actual = scan.papers.find(paper => paper.id === record.id)!;
    assert.equal(actual.id, record.id);
    // The compact search projection intentionally excludes custom metadata.
    assert.equal(Object.hasOwn(actual, "custom_metadata"), false);
  }
});

test("HTTP failures are explicit, redacted, and not automatically retried", async () => {
  for (const [status, code] of [[401, "authentication_required"], [403, "permission_denied"], [404, "not_found"], [429, "rate_limited"], [500, "service_error"], [302, "unexpected_redirect"]] as const) {
    const { client, calls } = fixture(() => new Response("PRIVATE_ERROR_BODY", { status, headers: { "retry-after": "60", location: "https://untrusted.invalid" } }));
    await client.connect("fixture-item", "fixture-vault");
    await expectCode(client.getPaper("library-1", "p1"), code);
    assert.equal(calls.length, 3);
    if (status === 401) assert.equal(client.connected, false);
  }
});

test("download validates source hash and size, sends no cookie to CDN, and never overwrites", async t => {
  const directory = await mkdtemp(join(tmpdir(), "readcube-download-test-"));
  t.after(() => rm(directory, { recursive: true }));
  const destination = join(directory, "paper.pdf");
  const paper = fixturePaper("p1", "Alpha", "10.1000/a");
  const { client } = fixture((url, options) => {
    if (url.pathname.endsWith("files_with_urls")) return json({ p1: [{ ...paper.files[0], download_url: "https://d182ef1scqaxcz.cloudfront.net/test.pdf?Signature=PRIVATE_SIGNATURE" }] }, {});
    if (url.hostname === "d182ef1scqaxcz.cloudfront.net") {
      assert.equal(new Headers(options?.headers).has("cookie"), false);
      return new Response(pdf);
    }
    return json({ status: "ok", item: paper }, {});
  });
  await client.connect("fixture-item", "fixture-vault");
  const result = await client.download("library-1", "p1", sha256, destination, 1000);
  assert.equal(result.sourceIntegrityVerified, true);
  assert.equal(result.isPrimary, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|download_url|cloudfront/);
  assert.deepEqual(await readFile(destination), pdf);
  await writeFile(destination, "keep me");
  await expectCode(client.download("library-1", "p1", sha256, destination, 1000), "destination_exists");
  assert.equal(await readFile(destination, "utf8"), "keep me");
  assert.deepEqual(await readdir(directory), ["paper.pdf"]);
});

test("unapproved download hosts, oversize files, and checksum mismatches fail closed", async t => {
  const directory = await mkdtemp(join(tmpdir(), "readcube-download-test-"));
  t.after(() => rm(directory, { recursive: true }));
  const paper = fixturePaper("p1", "Alpha", "10.1000/a");
  for (const scenario of ["host", "integrity", "limit"] as const) {
    const { client } = fixture(url => {
      if (url.pathname.endsWith("files_with_urls")) return json({ p1: [{ ...paper.files[0], download_url: scenario === "host" ? "https://localhost/private" : "https://d182ef1scqaxcz.cloudfront.net/test.pdf" }] }, {});
      if (url.hostname === "d182ef1scqaxcz.cloudfront.net") return new Response(Buffer.alloc(pdf.length, "x"));
      return json({ status: "ok", item: paper }, {});
    });
    await client.connect("fixture-item", "fixture-vault");
    await expectCode(client.download("library-1", "p1", sha256, join(directory, scenario), scenario === "limit" ? 1 : 1000),
      scenario === "host" ? "unapproved_download_host" : scenario === "integrity" ? "download_integrity_failed" : "download_exceeds_limit");
  }
  assert.deepEqual(await readdir(directory), []);
});
