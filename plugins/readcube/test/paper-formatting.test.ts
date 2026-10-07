import assert from "node:assert/strict";
import test from "node:test";
import { decodePaperTitleEntities, formatPaperLinks, formatPaperLinksSchema } from "../src/paper-formatting.js";

const record = { libraryId: "library-a", paperId: "paper-a", title: "Example paper", doi: "10.1000/example" };

test("formats reusable records in supplied order without altering input", () => {
  const records = [{ ...record, paperId: "second", title: "Second", doi: "DOI: 10.1000/SECOND" }, record];
  const before = structuredClone(records);
  const result = formatPaperLinks({ records });
  assert.equal(result.content, "Second\nhttps://doi.org/10.1000/second\n\nExample paper\nhttps://doi.org/10.1000/example");
  assert.equal(result.complete, true);
  assert.deepEqual(records, before);
  assert.equal(result.records[0]!.doi, records[0]!.doi);
  assert.equal(result.provenance.metadataVerified, false);
});

test("missing and invalid fields remain represented and make output incomplete", () => {
  const result = formatPaperLinks({ records: [
    { ...record, title: null, doi: null },
    { ...record, paperId: "bad", title: " \n ", doi: "https://doi.org.evil/10.1000/example" },
  ] });
  assert.equal(result.content, "[Missing title]\n[Missing DOI]\n\n[Missing title]\n[Invalid DOI]");
  assert.equal(result.records.length, 2);
  assert.equal(result.complete, false);
  assert.deepEqual(result.problems.filter(problem => problem.severity === "error").map(problem => problem.reason), ["missing_title", "missing_doi", "missing_title", "invalid_doi"]);
});

test("normalizes title controls and reports the transformations", () => {
  const result = formatPaperLinks({ records: [{ ...record, title: "A &amp; B\nNext\u202e" }] });
  assert.equal(result.content, "A & B Next\nhttps://doi.org/10.1000/example");
  assert.equal(result.complete, true);
  assert(result.problems.some(problem => problem.reason === "title_controls_normalized"));
});

test("decodes common and numeric title entities once and preserves unknown entities", () => {
  assert.equal(decodePaperTitleEntities("&quot;x&quot; &#65; &#x1F600; &unknown; &amp;lt; &#xD800; &#1114112;"), '"x" A 😀 &unknown; &lt; &#xD800; &#1114112;');
  assert.equal(formatPaperLinks({ records: [{ ...record, title: "A&#10;B" }] }).records[0]!.renderedTitle, "A B");
});

test("shared entity decoder handles punctuation and respects HTML entity case", () => {
  assert.equal(decodePaperTitleEntities("&lsquo;a&rsquo; &ldquo;b&rdquo; &ndash; &mdash; &hellip;"), "‘a’ “b” – — …");
  assert.equal(decodePaperTitleEntities("&AMP; &LT; &GT; &QUOT; &Amp; &NDASH; &constructor; &#0;"), '& < > " &Amp; &NDASH; &constructor; &#0;');
});

test("ordinary dotted DOI suffixes remain human-readable HTTPS resolver links", () => {
  assert.equal(formatPaperLinks({ records: [{ ...record, doi: "10.48550/arXiv.2608.12345" }] }).records[0]!.doiUrl,
    "https://doi.org/10.48550/arxiv.2608.12345");
});

test("DOI URLs encode reserved suffix punctuation, literal percent, and dot segments", () => {
  for (const doi of ["10.1000/a?b#c", "10.1000/a%2Fb", "10.1000/a/../b", "10.1000/..", "10.1000/ÄBC", "10.1000/a<&>!"]) {
    const result = formatPaperLinks({ records: [{ ...record, doi }] });
    const url = new URL(result.records[0]!.doiUrl!);
    assert.equal(url.search, ""); assert.equal(url.hash, "");
    assert.equal(decodeURIComponent(url.pathname.slice(1)), result.records[0]!.normalizedDoi);
  }
});

test("strict explicit inputs reject missing fields, unknown fields and duplicate pairs", () => {
  for (const input of [
    {}, { records: [{ ...record, doi: undefined }] },
    { records: [record], format: "html" }, { records: [record], send: true },
    { records: [{ ...record, extra: "x" }] },
    { records: [record, record] },
  ]) assert.equal(formatPaperLinksSchema.safeParse(input).success, false);
  assert.throws(() => formatPaperLinks({ records: [record, record] }), /invalid_paper_links_input/);
  assert.equal(formatPaperLinks({ records: [record, { ...record, libraryId: "other-library" }] }).records.length, 2);
});

test("empty explicitly supplied record set formats as empty, not fabricated content", () => {
  const result = formatPaperLinks({ records: [] });
  assert.equal(result.content, ""); assert.equal(result.complete, true); assert.deepEqual(result.problems, []);
});
