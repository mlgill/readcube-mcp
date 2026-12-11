import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { renderBulkReview, exportBulkReview, type BulkReview } from "../src/bulk-review.js";
const input: BulkReview = {
  title: "Review",
  libraryId: "library",
  items: [
    {
      id: "a",
      label: "</script><img onerror=alert(1)>",
      proposedChange: { tag: "</textarea><script>bad</script>" },
      status: "proposed",
      outcome: null,
      reversible: false,
    },
  ],
};
test("review escapes record content and exports proposals only", () => {
  const html = renderBulkReview(input);
  assert.equal(html.includes("<img onerror"), false);
  assert.equal(html.includes("<script>bad"), false);
  assert.match(html, /requiresNewPreview:true,authorizesMutation:false/);
  assert.match(html, /connect-src 'none'/);
});
test("review export private, new destination only, rejects duplicate identity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "readcube-review-test-"));
  const path = join(dir, "review.html");
  await exportBulkReview(path, input);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await assert.rejects(exportBulkReview(path, input), /EEXIST/);
  assert.throws(() => renderBulkReview({ ...input, items: [input.items[0]!, input.items[0]!] }), /duplicate_identity/);
});
