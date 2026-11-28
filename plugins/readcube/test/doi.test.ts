import assert from "node:assert/strict";
import test from "node:test";
import { normalizeDoi, normalizeDois } from "../src/doi.js";

test("normalizes DOI labels and URLs", () => {
  assert.deepEqual(normalizeDoi("https://doi.org/10.1038/ABC.123"), {
    input: "https://doi.org/10.1038/ABC.123",
    normalized: "10.1038/abc.123",
    valid: true,
  });
  assert.equal(normalizeDoi("doi: 10.1000/Example; ").normalized, "10.1000/example;");
});

test("reports invalid values and deduplicates canonical DOIs", () => {
  const result = normalizeDois(["10.1000/Example", "https://doi.org/10.1000/example", "not-a-doi"]);
  assert.deepEqual(result.uniqueDois, ["10.1000/example"]);
  assert.equal(result.results[2]?.valid, false);
});
