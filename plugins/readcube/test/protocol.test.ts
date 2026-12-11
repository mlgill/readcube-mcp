import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("standalone acquisition preview needs no ReadCube record or session but retains explicit identity and limits", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "readcube-acquisition-protocol-"));
  t.after(() => rm(directory, { recursive: true }));
  const bundle = join(directory, "index.mjs");
  await copyFile(new URL("../dist/index.js", import.meta.url), bundle);
  const client = new Client({ name: "readcube-acquisition-test", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [bundle], cwd: directory });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const acquisition = tools.tools.find((tool) => tool.name === "preview_document_acquisition");
    assert.ok(acquisition);
    const documentSchema = acquisition.inputSchema.properties!.document as { required: string[] };
    assert.deepEqual(
      [...documentSchema.required].sort(),
      ["path", "fileName", "maxBytes", "role", "mediaType", "version", "sourceUrl", "identity"].sort(),
    );
    assert.deepEqual(
      [...acquisition.inputSchema.required!].sort(),
      [
        "document",
        "sourceKind",
        "approvedOrigins",
        "maxRedirects",
        "expectedSha256",
        "expectedBytes",
        "checkedSources",
        "supplementCoverage",
      ].sort(),
    );
    const attachment = tools.tools.find((tool) => tool.name === "preview_document_attachment");
    assert.ok(attachment);
    for (const name of ["libraryId", "paperId", "primaryPolicy", "identity", "maxBytes"]) {
      assert.ok(attachment.inputSchema.required!.includes(name), `Attachment still requires ${name}`);
    }

    // Preview only: the reserved example host must never be fetched, and no
    // connection or confirmation is sent to the isolated server process.
    const document = {
      path: join(directory, "source.pdf"),
      fileName: "source.pdf",
      maxBytes: 1000000,
      role: "primary",
      mediaType: "pdf",
      version: "preprint",
      sourceUrl: "https://publisher.example/source.pdf",
      identity: { doi: "10.1000/TEST", evidence: "Synthetic inspected identity and version evidence", confirmed: true },
    };
    const input = {
      document,
      sourceKind: "open-repository",
      approvedOrigins: ["https://publisher.example"],
      maxRedirects: 2,
      expectedSha256: null,
      expectedBytes: null,
      checkedSources: [
        { url: "https://publisher.example/paper", status: "checked", evidence: "Synthetic scoped source evidence" },
      ],
      supplementCoverage: "not-checked",
    };
    const preview = await client.callTool({ name: "preview_document_acquisition", arguments: input });
    assert.notEqual(preview.isError, true, JSON.stringify(preview));
    const data = JSON.parse((preview.content as Array<{ text: string }>)[0]!.text);
    assert.match(data.planToken, /^[0-9a-f-]{36}$/i);
    assert.equal(data.requiresConfirmation, true);
    assert.deepEqual(data.document, { ...document, identity: { ...document.identity, doi: "10.1000/test" } });
    assert.deepEqual(data.approvedOrigins, input.approvedOrigins);
    assert.equal(data.expectedBytes, null);
    assert.equal(data.expectedSha256, null);
    assert.equal(data.supplementCoverage, "not-checked");

    for (const key of ["identity", "maxBytes"]) {
      const incomplete: Record<string, unknown> = { ...document };
      delete incomplete[key];
      const rejected = await client.callTool({
        name: "preview_document_acquisition",
        arguments: { ...input, document: incomplete },
      });
      assert.equal(rejected.isError, true, `Acquisition must not infer missing ${key}`);
    }
    const unauthenticated = await client.callTool({ name: "list_libraries", arguments: {} });
    assert.equal(unauthenticated.isError, true);
    assert.match(JSON.stringify(unauthenticated), /authentication_required/);
    assert.deepEqual(
      await readdir(directory),
      ["index.mjs"],
      "Preview must not publish a download or other local artifacts",
    );
  } finally {
    await client.close();
  }
});

test("standalone bundle exposes truthful status and read-only verification over MCP", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "readcube-bundle-test-"));
  t.after(() => rm(directory, { recursive: true }));
  const bundle = join(directory, "index.mjs");
  await copyFile(new URL("../dist/index.js", import.meta.url), bundle);
  const client = new Client({ name: "readcube-test", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [bundle], cwd: directory });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.ok(tools.tools.length >= 20, "Existing tools remain available alongside added capabilities");
    assert.equal(new Set(tools.tools.map((tool) => tool.name)).size, tools.tools.length);
    assert.equal(tools.tools.find((tool) => tool.name === "preview_recommendations")?.annotations?.readOnlyHint, true);
    assert.equal(tools.tools.find((tool) => tool.name === "preview_doi_import")?.annotations?.readOnlyHint, true);
    assert.equal(tools.tools.find((tool) => tool.name === "confirm_doi_import")?.annotations?.readOnlyHint, false);
    assert.equal(
      tools.tools.find((tool) => tool.name === "preview_organization_change")?.annotations?.readOnlyHint,
      true,
    );
    assert.equal(
      tools.tools.find((tool) => tool.name === "confirm_organization_change")?.annotations?.readOnlyHint,
      false,
    );
    assert.equal(
      tools.tools.find((tool) => tool.name === "patch_paper"),
      undefined,
    );
    for (const name of ["list_smart_lists", "query_library", "get_smart_list_papers", "preview_smart_list"]) {
      assert.equal(tools.tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
    }
    assert.equal(tools.tools.find((tool) => tool.name === "confirm_smart_list")?.annotations?.readOnlyHint, false);
    const managementReads = [
      "inventory_tags",
      "preview_tag_consolidation",
      "reconcile_tag_consolidation",
      "preview_tag_restoration",
      "preview_list_management",
      "reconcile_list_management",
      "preview_smart_list_management",
      "reconcile_smart_list_management",
      "inspect_paper_management",
      "find_duplicate_candidates",
      "inspect_paper_operation_readiness",
      "preview_paper_management",
      "reconcile_paper_management",
      "inspect_shared_library",
      "inspect_library_operation_readiness",
      "preview_library_settings",
      "reconcile_library_settings",
      "preview_cross_library_copy",
      "reconcile_cross_library_copy",
    ];
    for (const name of managementReads)
      assert.equal(tools.tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true, name);
    for (const name of [
      "confirm_tag_consolidation",
      "confirm_list_management",
      "confirm_smart_list_management",
      "confirm_paper_management",
      "confirm_library_settings",
      "confirm_cross_library_copy",
    ]) {
      const tool = tools.tools.find((tool) => tool.name === name)!;
      assert.equal(tool.annotations?.readOnlyHint, false, name);
      assert.equal(
        tool.inputSchema.properties?.journalDirectory,
        undefined,
        "Recovery directory cannot be caller-selected",
      );
      assert.ok(tool.inputSchema.required?.includes("confirmation"), name);
    }
    const copy = tools.tools.find((tool) => tool.name === "preview_cross_library_copy")!;
    assert.deepEqual(
      [...copy.inputSchema.required!].sort(),
      [
        "sourceLibraryId",
        "sourcePaperId",
        "destinationLibraryId",
        "destinationMembershipPolicy",
        "pageSize",
        "maxPages",
      ].sort(),
    );
    const unauthenticatedCopy = await client.callTool({
      name: "preview_cross_library_copy",
      arguments: {
        sourceLibraryId: "source",
        sourcePaperId: "paper",
        destinationLibraryId: "destination",
        destinationMembershipPolicy: "none",
        pageSize: 10,
        maxPages: 1,
      },
    });
    assert.equal(unauthenticatedCopy.isError, true);
    assert.match(JSON.stringify(unauthenticatedCopy), /authentication_required/);
    const unauthenticatedSmart = await client.callTool({
      name: "list_smart_lists",
      arguments: { libraryId: "library" },
    });
    assert.equal(unauthenticatedSmart.isError, true);
    for (const name of [
      "get_paper",
      "search_papers",
      "list_papers",
      "list_lists",
      "list_libraries",
      "get_annotations",
      "list_documents",
    ]) {
      assert.equal(tools.tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
    }
    assert.equal(tools.tools.find((tool) => tool.name === "download_document")?.annotations?.readOnlyHint, false);
    assert.equal(tools.tools.find((tool) => tool.name === "export_paper_bundle")?.annotations?.readOnlyHint, false);
    assert.equal(tools.tools.find((tool) => tool.name === "search_library")?.annotations?.readOnlyHint, true);
    assert.equal(tools.tools.find((tool) => tool.name === "build_local_text_index")?.annotations?.readOnlyHint, false);
    assert.equal(tools.tools.find((tool) => tool.name === "search_local_text_index")?.annotations?.readOnlyHint, true);
    assert.equal(
      tools.tools.find((tool) => tool.name === "export_list_bibliography")?.annotations?.readOnlyHint,
      false,
    );
    assert.equal(
      tools.tools.find((tool) => tool.name === "reconcile_organization_receipt")?.annotations?.readOnlyHint,
      true,
    );
    for (const name of [
      "read_reading_evidence",
      "extract_annotation_context",
      "preview_reading_change",
      "reconcile_reading_receipt",
    ]) {
      assert.equal(tools.tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
    }
    for (const name of ["export_reading_packet", "export_reading_region", "confirm_reading_change"]) {
      assert.equal(tools.tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, false);
    }
    for (const name of [
      "resolve_document_input",
      "preview_document_acquisition",
      "preview_document_attachment",
      "preview_paper_save",
    ]) {
      assert.equal(tools.tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
    }
    for (const name of [
      "confirm_document_acquisition",
      "confirm_document_attachment",
      "resume_document_attachment",
      "confirm_paper_save",
      "resume_paper_save",
    ]) {
      assert.equal(tools.tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, false);
    }
    const status = await client.callTool({ name: "get_status", arguments: {} });
    const statusContent = status.content as Array<{ type: string; text: string }>;
    const statusData = JSON.parse(statusContent[0]!.text);
    const statusText = JSON.stringify(status);
    const packageVersion = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
    assert.equal(statusData.version, packageVersion);
    assert.equal(client.getServerVersion()?.version, packageVersion);
    assert.equal(statusData.localHelpers.nitroOcr.entry, "dist/nitro-ocr.js");
    assert.equal(statusData.localHelpers.nitroOcr.libraryWrites, false);
    assert.equal(statusData.localHelpers.nitroOcr.automaticUpload, false);
    assert.match(statusText, /Unofficial ReadCube web services/);
    assert.equal(statusData.attachmentUpload.enabled, true);
    assert.equal(statusData.attachmentUpload.reason, null);
    for (const name of [
      "preview_manual_record",
      "reconcile_manual_record_receipt",
      "inspect_document_input",
      "discover_document_sources",
      "search_current_text_index",
      "search_current_concept_index",
    ])
      assert.equal(tools.tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
    for (const name of ["confirm_manual_record", "build_current_text_index"])
      assert.equal(tools.tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, false);
    const manual = await client.callTool({
      name: "preview_manual_record",
      arguments: {
        libraryId: "fixture",
        record: {
          article: { title: "Fixture", authors: [], year: "2026", journal: "" },
          custom_metadata: { date: "2026" },
        },
        pageSize: 100,
        maxPages: 1,
      },
    });
    assert.equal(manual.isError, true);
    assert.match(JSON.stringify(manual), /authentication_required/);
    const reading = await client.callTool({
      name: "preview_reading_change",
      arguments: {
        libraryId: "fixture",
        action: { kind: "set-read-state", paperId: "fixture", unread: false },
      },
    });
    assert.equal(reading.isError, true);
    assert.match(JSON.stringify(reading), /authentication_required/);
    const context = await client.callTool({
      name: "extract_annotation_context",
      arguments: {
        libraryId: "fixture",
        paperId: "fixture",
        fileSha256: "a".repeat(64),
        path: join(directory, "fixture.pdf"),
        pdftotextPath: process.execPath,
        maxFileBytes: 1000,
        maxPages: 1,
        maxTextBytes: 1000,
        maxWords: 100,
        maxAnnotations: 10,
        maxContextChars: 100,
        maxOutputBytes: 10000,
        geometryTolerancePt: 0,
        regionPaddingPt: 0,
      },
    });
    assert.equal(context.isError, true);
    assert.match(JSON.stringify(context), /authentication_required/);
    const packet = await client.callTool({
      name: "export_reading_packet",
      arguments: {
        libraryId: "fixture",
        papers: [{ paperId: "fixture", fileSha256: null }],
        destination: join(directory, "packet"),
        pdftotextPath: process.execPath,
        maxFileBytes: 1000,
        maxTotalDownloadBytes: 1000,
        maxPagesPerFile: 1,
        maxTextBytesPerFile: 1000,
      },
    });
    assert.equal(packet.isError, true);
    assert.match(JSON.stringify(packet), /reading_executable_unavailable/);
    const current = await client.callTool({
      name: "build_current_text_index",
      arguments: {
        libraryId: "fixture",
        paperIds: ["fixture"],
        localFiles: [],
        destination: join(directory, "current-index"),
        pdftotextPath: process.execPath,
        maxFileBytes: 1000,
        maxPagesPerFile: 10,
        maxTextBytesPerFile: 1000,
      },
    });
    assert.equal(current.isError, true);
    assert.match(JSON.stringify(current), /authentication_required/);
    const resolved = await client.callTool({
      name: "resolve_document_input",
      arguments: { input: { kind: "doi", doi: "10.1000/Test?part#one" } },
    });
    assert.notEqual(resolved.isError, true);
    const resolvedData = JSON.parse((resolved.content as Array<{ text: string }>)[0]!.text);
    assert.equal(resolvedData.discoveryPerformed, false);
    assert.equal(decodeURIComponent(new URL(resolvedData.resolverUrl).pathname.slice(1)), "10.1000/test?part#one");
    const unauthenticated = await client.callTool({ name: "list_libraries", arguments: {} });
    assert.equal(unauthenticated.isError, true);
    assert.match(JSON.stringify(unauthenticated), /authentication_required/);
    const path = join(directory, "download.pdf");
    await writeFile(path, "<html>login</html>");
    const result = await client.callTool({
      name: "verify_document_download",
      arguments: {
        path,
        expectedType: "pdf",
        expectedBytes: null,
        expectedSha256: null,
      },
    });
    const content = result.content as Array<{ type: string; text: string }>;
    assert.equal(JSON.parse(content[0]!.text).passedAvailableChecks, false);
    const missing = await client.callTool({
      name: "verify_document_download",
      arguments: {
        path: join(directory, "missing"),
        expectedType: "pdf",
        expectedBytes: null,
        expectedSha256: null,
      },
    });
    assert.equal(missing.isError, true);
    assert.match(JSON.stringify(missing), /not_found/);
    const doi = await client.callTool({ name: "normalize_dois", arguments: { dois: ["10.1000/Test;"] } });
    assert.match(JSON.stringify(doi), /10.1000\/test;/);
    const snapshot = {
      libraryId: "fixture-library",
      observedAt: "2026-10-03T00:00:00Z",
      complete: true,
      records: [{ id: "fixture-record", title: "Synthetic paper", notes: "Distinct private local phrase", files: [] }],
    };
    const index = await client.callTool({
      name: "build_local_text_index",
      arguments: {
        destination: join(directory, "notes-index"),
        snapshot,
        pdftotextPath: process.execPath,
        maxFileBytes: 1000,
        maxPagesPerFile: 10,
        maxTextBytesPerFile: 1000,
      },
    });
    assert.notEqual(index.isError, true);
    const indexData = JSON.parse((index.content as Array<{ text: string }>)[0]!.text);
    assert.equal(indexData.complete, true);
    const textSearch = await client.callTool({
      name: "search_local_text_index",
      arguments: {
        indexPath: indexData.path,
        currentSnapshot: snapshot,
        query: "private local",
        mode: "phrase",
        maxResults: 10,
        maxIndexBytes: 10000,
        maxVerifyFileBytes: 1000,
        maxPassageChars: 100,
      },
    });
    assert.notEqual(textSearch.isError, true);
    const searchData = JSON.parse((textSearch.content as Array<{ text: string }>)[0]!.text);
    assert.equal(searchData.results[0].recordId, "fixture-record");
    assert.equal(searchData.results[0].kind, "notes");
    assert.equal(searchData.retrieval, "lexical_only");
  } finally {
    await client.close();
  }
});

test("a tag-management failure reaches the agent as its own code instead of readcube_operation_failed", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "readcube-tag-error-protocol-"));
  t.after(() => rm(directory, { recursive: true }));
  const bundle = join(directory, "index.mjs");
  await copyFile(new URL("../dist/index.js", import.meta.url), bundle);
  const client = new Client({ name: "readcube-tag-error-test", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [bundle], cwd: directory });
  try {
    await client.connect(transport);
    // The repeated paper ID is rejected before any session or network access.
    const result = await client.callTool({
      name: "preview_tag_consolidation",
      arguments: {
        libraryId: "fixture",
        pageSize: 10,
        maxPages: 1,
        mappings: [{ from: "Alias", to: "Canonical" }],
        selectedPaperIds: ["paper", "paper"],
      },
    });
    assert.equal(result.isError, true);
    assert.equal(JSON.parse((result.content as Array<{ text: string }>)[0]!.text).error, "tag_duplicate_selection");
  } finally {
    await client.close();
  }
});
