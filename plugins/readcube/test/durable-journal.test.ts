import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableJournal } from "../src/durable-journal.js";
const directory = () => mkdtemp(join(tmpdir(), "readcube-journal-test-"));
test("journal atomically prevents competing token target dispatch and retains uncertain restart lock", async () => {
  const dir = await directory();
  const intent = { scopeKey: "account/library", targetKeys: ["paper:a"] };
  const results = await Promise.allSettled([
    DurableJournal.reserve(dir, "one", intent),
    DurableJournal.reserve(dir, "two", intent),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const success = results.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<DurableJournal>;
  await success.value.markAttempt("a", {}, {});
  await success.value.close();
  await assert.rejects(
    DurableJournal.assertTargetsAvailable(dir, intent.scopeKey, intent.targetKeys),
    /requires_reconciliation/,
  );
  await assert.rejects(DurableJournal.reserve(dir, "three", intent), /EEXIST/);
});
test("only verified outcomes release target locks; partial tail remains non-retryable", async () => {
  const dir = await directory();
  const intent = { scopeKey: "account/library", targetKeys: ["paper:a"] };
  const j = await DurableJournal.reserve(dir, "done", intent);
  await j.markAttempt("a", {}, {});
  await j.recordOutcome("a", { status: "verified" });
  await j.finish({ ok: true });
  await j.close();
  await DurableJournal.assertTargetsAvailable(dir, intent.scopeKey, intent.targetKeys);
  await appendFile(j.path, '{"interrupted":');
  const read = await DurableJournal.read(j.path);
  assert.equal(read.incompleteTail, true);
  assert.deepEqual(read.receipt, { ok: true });
});
test("clean no-dispatch finish releases locks but lost acknowledgement does not", async () => {
  const dir = await directory();
  const intent = { scopeKey: "account/library", targetKeys: ["paper:a"] };
  const noop = await DurableJournal.reserve(dir, "noop", intent);
  await noop.finish({ status: "no-op" });
  await noop.close();
  await DurableJournal.assertTargetsAvailable(dir, intent.scopeKey, intent.targetKeys);
  const lost = await DurableJournal.reserve(dir, "lost", intent);
  await lost.markAttempt("a", {}, {});
  await lost.recordOutcome("a", { status: "verified", writeResponseFailed: true });
  await lost.finish({ status: "unknown" });
  await lost.close();
  await assert.rejects(
    DurableJournal.assertTargetsAvailable(dir, intent.scopeKey, intent.targetKeys),
    /requires_reconciliation/,
  );
});
