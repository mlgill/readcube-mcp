import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, chmod, appendFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableJournal } from "../src/durable-journal.js";
const directory = () => mkdtemp(join(tmpdir(), "readcube-journal-test-"));
test("journal durable intent, exclusive token, immutable one-dispatch item and read-only restart", async () => {
  const dir = await directory(); const j = await DurableJournal.reserve(dir, "token", { scope: "account/library" });
  assert.equal((await stat(j.path)).mode & 0o777, 0o600);
  await assert.rejects(DurableJournal.reserve(dir,"token", {}), /EEXIST/);
  await j.markAttempt("paper", {tags:["a"]}, {tags:["b"]});
  await assert.rejects(j.markAttempt("paper", {}, {}), /already_reserved/);
  await j.close();
  const recovered = await DurableJournal.read(j.path);
  assert.equal(recovered.attempts.length, 1); assert.equal(recovered.retryAllowed,false);
  assert.equal(recovered.attempts[0]!.outcome, undefined);
});
test("journal atomically prevents competing token target dispatch and retains uncertain restart lock", async () => {
  const dir = await directory(); const intent = { scopeKey: "account/library", targetKeys: ["paper:a"] };
  const results = await Promise.allSettled([DurableJournal.reserve(dir,"one",intent),DurableJournal.reserve(dir,"two",intent)]);
  assert.equal(results.filter(r=>r.status === "fulfilled").length,1);
  const success = results.find(r=>r.status === "fulfilled") as PromiseFulfilledResult<DurableJournal>;
  await success.value.markAttempt("a",{},{}); await success.value.close();
  await assert.rejects(DurableJournal.assertTargetsAvailable(dir,intent.scopeKey,intent.targetKeys), /requires_reconciliation/);
  await assert.rejects(DurableJournal.reserve(dir,"three",intent), /EEXIST/);
});
test("only verified outcomes release target locks; partial tail remains non-retryable", async () => {
  const dir = await directory(); const intent = { scopeKey:"account/library",targetKeys:["paper:a"] };
  const j = await DurableJournal.reserve(dir,"done",intent);
  await j.markAttempt("a",{},{}); await j.recordOutcome("a",{status:"verified"}); await j.finish({ok:true}); await j.close();
  await DurableJournal.assertTargetsAvailable(dir,intent.scopeKey,intent.targetKeys);
  await appendFile(j.path,'{"interrupted":');
  const read = await DurableJournal.read(j.path); assert.equal(read.incompleteTail,true); assert.deepEqual(read.receipt,{ok:true});
});
test("journal rejects nonprivate directory and corruption", async () => {
  const dir = await directory(); await chmod(dir,0o755);
  await assert.rejects(DurableJournal.reserve(dir,"bad",{}),/private_owned/);
  await chmod(dir,0o700); const j = await DurableJournal.reserve(dir,"good",{}); await j.close();
  const text = await readFile(j.path,"utf8"); assert.match(text,/checksum/);
  await appendFile(j.path,'{"payload":"bad","checksum":"wrong"}\n');
  await assert.rejects(DurableJournal.read(j.path), /checksum_mismatch/);
});
test("clean no-dispatch finish releases locks but lost acknowledgement does not",async()=>{
  const dir=await directory();const intent={scopeKey:"account/library",targetKeys:["paper:a"]};
  const noop=await DurableJournal.reserve(dir,"noop",intent);await noop.finish({status:"no-op"});await noop.close();await DurableJournal.assertTargetsAvailable(dir,intent.scopeKey,intent.targetKeys);
  const lost=await DurableJournal.reserve(dir,"lost",intent);await lost.markAttempt("a",{},{});await lost.recordOutcome("a",{status:"verified",writeResponseFailed:true});await lost.finish({status:"unknown"});await lost.close();await assert.rejects(DurableJournal.assertTargetsAvailable(dir,intent.scopeKey,intent.targetKeys),/requires_reconciliation/);
});
test("partial target acquisition collision leaves conservative locks and no attempted dispatch",async()=>{
  const dir=await directory();const occupied=await DurableJournal.reserve(dir,"occupied",{scopeKey:"scope",targetKeys:["b"]});
  await assert.rejects(DurableJournal.reserve(dir,"partial",{scopeKey:"scope",targetKeys:["a","b"]}),/EEXIST/);
  const partial=await DurableJournal.read(join(dir,"partial.jsonl"));assert.equal(partial.attempts.length,0);
  await assert.rejects(DurableJournal.assertTargetsAvailable(dir,"scope",["a"]),/requires_reconciliation/);
  await occupied.close();
});
test("acknowledged identity checkpoint survives restart without dispatch or success authorization",async()=>{
  const dir=await directory();const journal=await DurableJournal.reserve(dir,"copy",{scopeKey:"account",targetKeys:["copy:source:destination"]});
  await assert.rejects(journal.recordCheckpoint("source","destination-record-id",{}),/invalid_checkpoint/);
  await journal.markAttempt("source",{libraryId:"source-library"},{libraryId:"destination-library"});
  await journal.recordCheckpoint("source","destination-record-id",{libraryId:"destination-library",paperId:"exact-returned-id"});
  await assert.rejects(journal.recordCheckpoint("source","destination-record-id",{paperId:"replacement"}),/invalid_checkpoint/);
  await journal.close();const recovered=await DurableJournal.read(journal.path);
  assert.deepEqual(recovered.checkpoints,[{itemId:"source",key:"destination-record-id",value:{libraryId:"destination-library",paperId:"exact-returned-id"}}]);
  assert.equal(recovered.attempts[0]!.outcome,undefined);assert.equal(recovered.retryAllowed,false);
  await assert.rejects(DurableJournal.assertTargetsAvailable(dir,"account",["copy:source:destination"]),/requires_reconciliation/);
});
test("checkpoint cannot follow outcome; older journals expose empty checkpoint list",async()=>{
  const dir=await directory();const journal=await DurableJournal.reserve(dir,"old",{});await journal.markAttempt("a",{},{});await journal.recordOutcome("a",{status:"verified"});
  await assert.rejects(journal.recordCheckpoint("a","late",{}),/invalid_checkpoint/);await journal.finish({});await journal.close();assert.deepEqual((await DurableJournal.read(journal.path)).checkpoints,[]);
});
test("caller object mutation cannot change queued durable intent or checkpoint evidence",async()=>{
  const dir=await directory();const intent={scopeKey:"account",targetKeys:["paper:a"],action:{value:"approved"}};
  const pending=DurableJournal.reserve(dir,"immutable",intent);intent.action.value="mutated";const journal=await pending;
  const before={tag:"before"};const attempt=journal.markAttempt("a",before,{tag:"after"});before.tag="changed";await attempt;
  const identity={paperId:"acknowledged"};const checkpoint=journal.recordCheckpoint("a","id",identity);identity.paperId="changed";await checkpoint;await journal.close();
  const recovered=await DurableJournal.read(journal.path);assert.equal((recovered.intent as typeof intent).action.value,"approved");assert.deepEqual(recovered.attempts[0]!.before,{tag:"before"});assert.deepEqual(recovered.checkpoints[0]!.value,{paperId:"acknowledged"});
});
test("mutating an outcome after submission cannot unlock an uncertain target",async()=>{
  const dir=await directory();const journal=await DurableJournal.reserve(dir,"outcome",{scopeKey:"account",targetKeys:["paper:a"]});await journal.markAttempt("a",{},{});
  const outcome={status:"outcome-unknown"};const pending=journal.recordOutcome("a",outcome);outcome.status="verified";await pending;await journal.finish({});await journal.close();
  await assert.rejects(DurableJournal.assertTargetsAvailable(dir,"account",["paper:a"]),/requires_reconciliation/);
});
