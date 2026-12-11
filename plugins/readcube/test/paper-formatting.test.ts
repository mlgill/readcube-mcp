import assert from "node:assert/strict";
import test from "node:test";
import { formatPaperLinks } from "../src/paper-formatting.js";

const record = { libraryId: "library-a", paperId: "paper-a", title: "Example paper", doi: "10.1000/example" };

test("formats reusable records in supplied order without altering input", () => {
  const records = [{ ...record, paperId: "second", title: "Second", doi: "DOI: 10.1000/SECOND" }, record];
  const before = structuredClone(records);
  const result = formatPaperLinks({ records });
  assert.equal(
    result.content,
    "Second\nhttps://doi.org/10.1000/second\n\nExample paper\nhttps://doi.org/10.1000/example",
  );
  assert.equal(result.complete, true);
  assert.deepEqual(records, before);
  assert.equal(result.records[0]!.doi, records[0]!.doi);
  assert.equal(result.provenance.metadataVerified, false);
});

test("missing and invalid fields remain represented and make output incomplete", () => {
  const result = formatPaperLinks({
    records: [
      { ...record, title: null, doi: null },
      { ...record, paperId: "bad", title: " \n ", doi: "https://doi.org.evil/10.1000/example" },
    ],
  });
  assert.equal(result.content, "[Missing title]\n[Missing DOI]\n\n[Missing title]\n[Invalid DOI]");
  assert.equal(result.records.length, 2);
  assert.equal(result.complete, false);
  assert.deepEqual(
    result.problems.filter((problem) => problem.severity === "error").map((problem) => problem.reason),
    ["missing_title", "missing_doi", "missing_title", "invalid_doi"],
  );
});

test("normalizes title controls and reports the transformations", () => {
  const result = formatPaperLinks({ records: [{ ...record, title: "A &amp; B\nNext\u202e" }] });
  assert.equal(result.content, "A & B Next\nhttps://doi.org/10.1000/example");
  assert.equal(result.complete, true);
  assert(result.problems.some((problem) => problem.reason === "title_controls_normalized"));
});
