import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { browserSelectionCaptureExpression, getSelectedPapers, selectionSnapshotSchema } from "../src/selection.js";
import { selectionBrowser, selectionFixture } from "./fixtures/selection-browser.js";

const metadata = { browserId: "chrome", tabId: "tab-12", libraryId: "lib-1", observedAt: "2026-10-07T15:00:00Z" };
const row = { title: " Paper one ", paperId: null, doi: null, authors: [], year: null };
const snapshot = { source: { kind: "browser-dom", browserId: metadata.browserId, tabId: metadata.tabId, observedAt: metadata.observedAt, url: "https://app.readcube.com/library/lib-1/smartlist/list?query=tag:reading" }, libraryId: "lib-1", selectedCount: 1, rows: [row] };

test("selection normalizes evidence and preserves order without resolving or writing", () => {
  const result = getSelectedPapers({ ...snapshot, selectedCount: 2, rows: [row, { ...row, title: "Second\n  paper", doi: "https://doi.org/10.1234/ABC", authors: [" Ada   Lovelace "], year: "2026" }] });
  assert.equal(result.complete, true); assert.equal(result.libraryWritten, false);
  assert.deepEqual(result.snapshot.rows.map(r => r.title), ["Paper one", "Second paper"]);
  assert.equal(result.snapshot.rows[1]!.doi, "10.1234/abc");
  assert.deepEqual(result.snapshot.rows[1]!.authors, ["Ada Lovelace"]);
  assert.equal(snapshot.rows[0]!.title, " Paper one ");
});

test("unknown counts and virtualized omissions are incomplete; explicit zero is complete", () => {
  assert.deepEqual(getSelectedPapers({ ...snapshot, selectedCount: null }).issues, ["selected_count_unknown"]);
  assert.deepEqual(getSelectedPapers({ ...snapshot, selectedCount: 8 }).issues, ["selected_count_mismatch"]);
  assert.equal(getSelectedPapers({ ...snapshot, selectedCount: 0, rows: [] }).complete, true);
  assert.equal(getSelectedPapers({ ...snapshot, selectedCount: 2, rows: [{ ...row, paperId: "p" }, { ...row, paperId: "p" }] }).complete, false);
  // Same titles are not deduplicated: they can represent different records.
  assert.equal(getSelectedPapers({ ...snapshot, selectedCount: 2, rows: [row, row] }).snapshot.rows.length, 2);
});

test("strict evidence requires all fields and rejects unsafe origins and wrong libraries", () => {
  for (const url of ["http://app.readcube.com/library/lib-1", "https://app.readcube.com.evil.test/library/lib-1", "https://evil.test/library/lib-1", "https://user:pass@app.readcube.com/library/lib-1", "https://app.readcube.com/library/lib-2", "https://app.readcube.com/library/lib-1wrong", "https://app.readcube.com/"]) {
    assert.throws(() => getSelectedPapers({ ...snapshot, source: { ...snapshot.source, url } }));
  }
  for (const value of [{ ...snapshot, selectedCount: undefined }, { ...snapshot, extra: true }, { ...snapshot, rows: [{ ...row, title: " " }] }, { ...snapshot, rows: [{ ...row, doi: "not a DOI" }] }, { ...snapshot, source: { ...snapshot.source, observedAt: "yesterday" } }, { ...snapshot, source: { ...snapshot.source, tabId: "" } }, { ...snapshot, selectedCount: -1 }]) {
    assert.equal(selectionSnapshotSchema.safeParse(value).success, false);
  }
});

let browser: Awaited<ReturnType<typeof selectionBrowser>>;
before(async () => { browser = await selectionBrowser(); });
after(async () => { await browser?.close(); });
const label = (text: string, style: string) => `<span class="papers-label-secondary papers-label-secondary--bold text" style="${style}">${text}</span>`;
const title = (text: string, style: string) => `<div class="cell"><rcp-katex-paragraph style="${style}">${text}</rcp-katex-paragraph></div>`;
const selected = (contents: string) => `<data-view-table-row class="selected" style="display:block">${contents}</data-view-table-row>`;
const capture = (labels: string[], rows: string[], url: string) => browser.capture(browserSelectionCaptureExpression, labels.join("") + rows.join(""), url, metadata);

async function assertFixtureCapture(expression: string) {
  const result = await browser.capture(expression, await selectionFixture(), snapshot.source.url, metadata);
  assert.equal(getSelectedPapers(result).complete, true);
  assert.deepEqual(result.rows, [{ ...row, title: "First" }, { ...row, title: "Second" }]);
  assert.equal(result.source.tabId, metadata.tabId);
}

test("real browser reads reordered title columns and excludes unselected and hidden rows", async () => {
  await assertFixtureCapture(browserSelectionCaptureExpression);
});

test("negative control: broken selectors cannot pass the same fixture success assertions", async () => {
  for (const selector of [".cell rcp-katex-paragraph", "data-view-table-row.selected", ".papers-label-secondary.papers-label-secondary--bold.text"]) {
    assert.ok(browserSelectionCaptureExpression.includes(selector));
    await assert.rejects(() => assertFixtureCapture(browserSelectionCaptureExpression.replace(selector, ".does-not-exist")));
  }
  await assertFixtureCapture(browserSelectionCaptureExpression);
});

test("real browser capture fails closed on conflicting, malformed, nested or hidden counts", async () => {
  const one = selected(title("First", ""));
  assert.equal((await capture([], [one], snapshot.source.url)).selectedCount, null);
  for (const conflicting of ["2 of 72 Selected", "1 of 73 Selected", "5 of 3 Selected", "Selected count unavailable", "1 of 9007199254740992 Selected", "<b>1 of 72 Selected</b>"]) {
    assert.equal((await capture([label("1 of 72 Selected", ""), label(conflicting, "")], [one], snapshot.source.url)).selectedCount, null, conflicting);
  }
  assert.equal((await capture([label("1 of 72 Selected", ""), label("1 of 72 Selected", "")], [one], snapshot.source.url)).selectedCount, 1);
  for (const style of ["display:none", "visibility:hidden"]) {
    assert.equal((await capture([label("1 of 72 Selected", style)], [one], snapshot.source.url)).selectedCount, null);
    const visible = await capture([label("1 of 72 Selected", ""), label("5 of 72 Selected", style)], [selected(title("First", "") + title("Hidden title", style))], snapshot.source.url);
    assert.equal(getSelectedPapers(visible).complete, true);
    assert.equal(visible.rows[0]!.title, "First");
  }
});

test("real browser rejects unknown title layouts and reports virtualized missing selections", async () => {
  for (const content of ["", title("First", "") + title("Second", ""), "<rcp-katex-paragraph>Outside a cell</rcp-katex-paragraph>"]) {
    await assert.rejects(() => capture([], [selected(content)], snapshot.source.url), /selection_title_layout_unrecognized/);
  }
  const one = selected(title("First", ""));
  await assert.rejects(() => capture([], [one], "https://app.readcube.com/library/other"), /selection_library_mismatch/);
  await assert.rejects(() => capture([], [one], "https://evil.test/library/lib-1"), /selection_unsafe_origin/);
  const missing = getSelectedPapers(await capture([label("5 of 72 Selected", "")], [one], snapshot.source.url));
  assert.equal(missing.complete, false);
  assert.deepEqual(missing.issues, ["selected_count_mismatch"]);
});
