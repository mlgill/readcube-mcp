import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderBibliography, exportListBibliography, verifyBibliographyPublication } from "../src/bibliography.js";
import { ReadCubeError, type ReadCubeClient } from "../src/readcube.js";

const record = (id: string, title: string | null) => ({
  id,
  collection_id: "library",
  deleted: false,
  article: { title, authors: ["Literal Author"], year: "2026", journal: "Synthetic Journal", pagination: "e10-e20" },
  ext_ids: {},
  user_data: {},
  list_ids: ["list"],
  files: [],
});
function fixture() {
  const state = {
    records: [record("one", "Synthetic paper"), record("two", null)],
    scans: 0,
    partial: false,
    changed: false,
    discarded: [] as (string | null)[],
  };
  const source = {
    sessionGeneration: 1,
    async listLists() {
      return [
        { id: "list", collection_id: "library", deleted: false, name: "Synthetic list", item_ids: [], parent_id: null },
      ];
    },
    discardSearch(cursor: string | null) {
      state.discarded.push(cursor);
    },
    async scanPapers() {
      state.scans++;
      if (state.changed && state.scans === 2) state.records[0]!.list_ids = [];
      return {
        papers: structuredClone(state.records),
        complete: !state.partial,
        nextCursor: state.partial ? "cursor" : null,
        total: state.records.length,
        pagesScanned: 1,
        observationTime: "2026-10-03T12:00:00Z",
      };
    },
  };
  return {
    state,
    source: source as unknown as Pick<
      ReadCubeClient,
      "scanPapers" | "listLists" | "discardSearch" | "sessionGeneration"
    >,
  };
}

test("all citation formats preserve DOI-less identities and report missing metadata", () => {
  const papers = [record("one", "Title"), record("two", null)];
  for (const format of ["bibtex", "ris", "csl-json", "paper-list"] as const) {
    const rendered = renderBibliography(papers, format);
    assert.equal(rendered.citationKeys.length, 2);
    assert.notEqual(rendered.citationKeys[0]!.key, rendered.citationKeys[1]!.key);
    assert.deepEqual(renderBibliography(papers, format), rendered);
    assert.ok(rendered.problems.some((problem) => problem.paperId === "two" && problem.field === "title"));
    assert.ok(rendered.problems.some((problem) => problem.field === "doi"));
    if (format === "csl-json") {
      const csl = JSON.parse(rendered.content);
      assert.deepEqual(csl[0].author, [{ literal: "Literal Author" }]);
      assert.equal(csl.length, 2);
    }
    if (format === "ris") {
      assert.match(rendered.content, /SP  - e10\nEP  - e20/);
    }
  }
});

test("BibTeX braces/backslashes and RIS record-breaking controls cannot inject extra records", () => {
  const paper = record("one", "Title } % \\ \nER  - \nTY  - JOUR\u0000");
  paper.article.authors = ["Group and Partners}"];
  const bib = renderBibliography([paper], "bibtex");
  assert.match(bib.content, /\\\}/);
  assert.match(bib.content, /\\%/);
  assert.match(bib.content, /\\textbackslash\{\}/);
  assert.equal((bib.content.match(/@misc\{/g) ?? []).length, 1);
  const ris = renderBibliography([paper], "ris");
  assert.equal((ris.content.match(/^TY  - /gm) ?? []).length, 1);
  assert.equal((ris.content.match(/^ER  - /gm) ?? []).length, 1);
  assert.ok(ris.problems.some((problem) => problem.reason === "controls_normalized_in_citation_output"));
});

test("complete stable list export uses paper memberships and verifies private output bytes without overwrites", async () => {
  const { source } = fixture();
  const parent = await mkdtemp(join(tmpdir(), "bibliography-test-"));
  const directory = join(parent, "export");
  const result = await exportListBibliography(source, {
    libraryId: "library",
    listId: "list",
    format: "csl-json",
    destinationDirectory: directory,
    pageSize: 100,
    maxPages: 50,
  });
  assert.equal(result.status, "complete");
  if (result.status !== "complete") return;
  assert.equal(result.memberCount, 2);
  assert.equal(result.exportedCount, 2);
  assert.equal(result.libraryRecordCount, 2);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(directory, "manifest.json"))).mode & 0o777, 0o600);
  const content = await readFile(join(directory, "bibliography.csl.json"), "utf8");
  const manifestText = await readFile(join(directory, "manifest.json"), "utf8");
  assert.equal(JSON.parse(content).length, 2);
  assert.deepEqual(await verifyBibliographyPublication(directory, "bibliography.csl.json", content, manifestText), {
    sha256: result.file.sha256,
    bytes: result.file.bytes,
  });
  await assert.rejects(
    exportListBibliography(source, {
      libraryId: "library",
      listId: "list",
      format: "csl-json",
      destinationDirectory: directory,
      pageSize: 100,
      maxPages: 50,
    }),
  );
  await writeFile(join(directory, "bibliography.csl.json"), "truncated");
  await assert.rejects(
    verifyBibliographyPublication(directory, "bibliography.csl.json", content, manifestText),
    (error) => error instanceof ReadCubeError && error.code === "bibliography_publication_mismatch",
  );
});

test("incomplete scans discard cursors and membership races fail before publishing", async () => {
  for (const mode of ["partial", "changed"] as const) {
    const { source, state } = fixture();
    state[mode] = true;
    const parent = await mkdtemp(join(tmpdir(), "bibliography-test-"));
    const directory = join(parent, "export");
    await assert.rejects(
      exportListBibliography(source, {
        libraryId: "library",
        listId: "list",
        format: "ris",
        destinationDirectory: directory,
        pageSize: 1,
        maxPages: 1,
      }),
      (error) =>
        error instanceof ReadCubeError &&
        error.code ===
          (mode === "partial" ? "bibliography_requires_complete_library_scan" : "bibliography_source_changed"),
    );
    await assert.rejects(stat(directory), { code: "ENOENT" });
    if (mode === "partial") assert.deepEqual(state.discarded, ["cursor"]);
  }
});
