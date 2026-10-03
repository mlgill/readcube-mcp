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

test("preserves raw suffix punctuation, percent signs, dot segments, and Unicode case", () => {
  for (const suffix of ["a?b#c", "a.", "a;", "a:", "a/b", "a%2Fb", "a/../b", "ÄBC"]) {
    assert.equal(normalizeDoi(`10.1000/${suffix}`).normalized, `10.1000/${suffix.replace(/[A-Z]/g, c => c.toLowerCase())}`);
  }
  assert.equal(normalizeDoi("10.1000.10/ABC").normalized, "10.1000.10/abc");
});

test("decodes resolver URLs once, separating URL query and fragment from DOI data", () => {
  assert.equal(normalizeDoi("https://dx.doi.org/10.1000/A%3FB%23C?download=1#ref").normalized, "10.1000/a?b#c");
  assert.equal(normalizeDoi("https://doi.org/10.1000/A%252FB").normalized, "10.1000/a%2fb");
  assert.equal(normalizeDoi("https://doi.org/10.1000/a/../b").normalized, "10.1000/a/../b");
});

test("rejects malformed URLs, lookalike hosts, whitespace and control characters", () => {
  for (const input of ["", "10.1000/", "10.1000/a b", "10.1000/a\u0000b", "https://doi.org/10.1000/%ZZ", "https://doi.org/10.1000/a%0Ab", "https://doi.org.evil/10.1000/a", "https://user@doi.org/10.1000/a"]) {
    assert.equal(normalizeDoi(input).valid, false, input);
  }
});

test("reports invalid values and deduplicates canonical DOIs", () => {
  const result = normalizeDois(["10.1000/Example", "https://doi.org/10.1000/example", "not-a-doi"]);
  assert.deepEqual(result.uniqueDois, ["10.1000/example"]);
  assert.equal(result.results[2]?.valid, false);
});
