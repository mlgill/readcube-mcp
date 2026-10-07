import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { CrossLibraryCopyPlans, type CrossLibrarySource, type CrossLibraryContext, type CrossLibraryCopyInput } from "../src/cross-library.js";
import { DurableJournal } from "../src/durable-journal.js";
import { ReadCubeError } from "../src/readcube.js";
import type { ReadingSnapshot } from "../src/reading-state.js";

const input:CrossLibraryCopyInput={sourceLibraryId:"source",sourcePaperId:"source-paper",destinationLibraryId:"destination",pageSize:100,maxPages:10,destinationMembershipPolicy:"none"};
const sha="a".repeat(64),supp="b".repeat(64);
function record(id:string,libraryId:string,title:string,doi:string){return {id,collection_id:libraryId,deleted:false,article:{title,authors:["A Author"],journal:"Journal",year:2026,unknown:"preserve"},ext_ids:{doi,pmid:"123"},user_data:{tags:["Keep","Hierarchical/Child"],notes:"Important note",star:true,color:"#1ea4fc",created:"before",modified:"before",owner:"retain-owner",unknown:{inside:"keep"}},files:[{sha256:sha,size:123,name:"article.pdf",type:"article",file_type:"pdf",unknown:"keep"},{sha256:supp,size:456,name:"supplement.csv",type:"supplement",file_type:"csv"}],primary_file_hash:sha,primary_file_type:"pdf",list_ids:["source-list"],custom_metadata:{url:"https://publisher.example/article",field:"Keep"},created:"before",modified:"before",seq:7,opaque:{nested:"keep"}};}
async function fixture(){
  const directory=await mkdtemp(join(tmpdir(),"readcube-copy-test-"));await chmod(directory,0o700);
  const original:ReadingSnapshot={paper:record("source-paper","source","Original title","10.1234/source"),annotations:[{id:"note",item_id:"source:source-paper",type:"note",sha256:sha,note:"Keep note",position:[12,24],page_start:2,owner:"annotation-owner",created:"before",modified:"before",seq:8,unknown:"keep"},{id:"highlight",item_id:"source:source-paper",type:"highlight",sha256:sha,text:"Keep selected text",rects:[[1,2,3,4]],color_id:2,page_start:1,created:"before"}]};
  const existing:ReadingSnapshot={paper:record("existing","destination","Other title","10.1234/other"),annotations:[]};existing.paper.list_ids=[];
  const state={original,destination:[existing],generation:1,writes:0,scans:0,complete:true,mode:"normal",contexts:new Map<string,CrossLibraryContext>([["source",{accountId:"account",libraryId:"source",status:"active",permissions:{can_copy_item:true},shared:false}],["destination",{accountId:"account",libraryId:"destination",status:"active",permissions:{can_create_item:true},shared:true}]])};
  const source:CrossLibrarySource={get sessionGeneration(){return state.generation;},getCrossLibraryContext:async libraryId=>structuredClone(state.contexts.get(libraryId)!),getReadingSnapshot:async(libraryId,paperId)=>{
    if(libraryId==="source"&&paperId==="source-paper")return structuredClone(state.original);const result=state.destination.find(s=>s.paper.id===paperId&&s.paper.collection_id===libraryId);if(!result)throw new ReadCubeError("paper_not_found");return structuredClone(result);
  },scanCrossLibraryPapers:async libraryId=>{assert.equal(libraryId,"destination");state.scans++;return {complete:state.complete,papers:structuredClone(state.destination.map(s=>s.paper))};},copyCrossLibraryPaper:async(sourceLibraryId,paperId,destinationLibraryId)=>{
    assert.equal(sourceLibraryId,"source");assert.equal(paperId,"source-paper");assert.equal(destinationLibraryId,"destination");state.writes++;
    if(state.mode==="denied")throw new ReadCubeError("permission_denied");
    const copied=structuredClone(state.original);Object.assign(copied.paper,{id:"copied",collection_id:"destination",created:"after",modified:"after",seq:1,list_ids:[]});Object.assign(copied.paper.user_data as object,{created:"after",modified:"after"});
    copied.annotations=copied.annotations.map((a,i)=>({...a,id:`copied-note-${i}`,item_id:"destination:copied",created:"after",modified:"after",seq:1}));
    if(state.mode==="metadata-loss")delete copied.paper.opaque;
    if(state.mode==="tags-loss")(copied.paper.user_data as Record<string,unknown>).tags=[];
    if(state.mode==="notes-loss")(copied.paper.user_data as Record<string,unknown>).notes="";
    if(state.mode==="custom-loss")copied.paper.custom_metadata={};
    if(state.mode==="annotation-loss")copied.annotations.pop();
    if(state.mode==="geometry-loss")copied.annotations[0]!.position=[1,1];
    if(state.mode==="owner-change")copied.annotations[0]!.owner="new-owner";
    if(state.mode==="files-loss")copied.paper.files=(copied.paper.files as unknown[]).slice(0,1);
    if(state.mode==="primary-change")copied.paper.primary_file_hash=supp;
    if(state.mode==="membership")copied.paper.list_ids=["unapproved-destination-list"];
    if(state.mode==="source-change")(state.original.paper.user_data as Record<string,unknown>).notes="concurrent";
    if(state.mode==="existing-change")state.destination[0]!.paper.custom_metadata={changed:true};
    state.destination.push(copied);
    if(state.mode==="extra-arrival")state.destination.push({paper:record("other-new","destination","Concurrent title","10.1234/new"),annotations:[]});
    if(state.mode==="partial-after")state.complete=false;
    if(state.mode==="lost")throw new ReadCubeError("network_error");
    if(state.mode==="existing-id")return {paperId:"existing",paper:structuredClone(state.destination[0]!.paper)};
    const reply:{paperId:string;paper:Record<string,unknown>}={paperId:"copied",paper:{...structuredClone(copied.paper),type:"item"}};
    if(state.mode==="ack-contradiction")reply.paper.article={title:"Wrong acknowledgment"};
    if(state.mode==="ack-malformed")reply.paper.files=[...(reply.paper.files as unknown[]),(reply.paper.files as unknown[])[0]];
    return reply;
  }};
  return {state,source,directory,plans:new CrossLibraryCopyPlans(source)};
}
test("copy preserves files/primary/tags/notes/custom metadata and annotation geometry, retaining source",async()=>{
  const f=await fixture(),original=structuredClone(f.state.original),preview=await f.plans.preview(input);assert.equal(f.state.writes,0);assert.equal(preview.destinationShared,true);assert.deepEqual(preview.requestedDestinationListIds,[]);assert.deepEqual(preview.providerOptions,{copy_user_data:true,copy_files:"all",resolve:false,skip_resolve:true,merge:false});
  const receipt=await f.plans.confirm(preview.planToken,"apply",f.directory);assert.equal(receipt.status,"verified");assert.equal(receipt.returnedPaperId,"copied");assert.equal(receipt.sourceRemovalRequested,false);assert.deepEqual(receipt.observedDestinationListIds,[]);assert.equal(receipt.annotationContentPreserved,true);assert.equal(receipt.fileManifestPreserved,true);assert.equal(f.state.writes,1);assert.deepEqual(f.state.original,original);
  assert.deepEqual(await f.plans.confirm(preview.planToken,"apply",f.directory),receipt);assert.equal(f.state.writes,1);
  const restart=new CrossLibraryCopyPlans(f.source),reconciled=await restart.reconcile(receipt.journalPath!);assert.equal(reconciled.state,"matches-expected");assert.equal(reconciled.retryAllowed,false);assert.equal(f.state.writes,1);
});
test("journal close failure cannot strand a no-attempt copy reservation",async t=>{
  const f=await fixture(),preview=await f.plans.preview(input),reserve=DurableJournal.reserve,close=DurableJournal.prototype.close;
  const reservation=t.mock.method(DurableJournal,"reserve",async(...args:Parameters<typeof reserve>)=>{const journal=await reserve(...args);f.state.generation++;return journal;});
  const closing=t.mock.method(DurableJournal.prototype,"close",async function(this:DurableJournal){await close.call(this);throw new Error("synthetic_close_failure");});
  await assert.rejects(f.plans.confirm(preview.planToken,"apply",f.directory),/synthetic_close_failure/);
  closing.mock.restore();reservation.mock.restore();
  assert.equal(f.state.writes,0);f.plans.clear();
  const fresh=await f.plans.preview(input);
  assert.equal((await f.plans.confirm(fresh.planToken,"apply",f.directory)).status,"verified");
  assert.equal(f.state.writes,1);
});
test("journal and public results contain proofs and exact returned identity, never raw secret fields",async()=>{
  const f=await fixture(),secret="SYNTHETIC_COPY_SECRET";f.state.original.paper.provider_token=secret;(f.state.original.paper.files as Record<string,unknown>[])[0]!.download_url=`https://files.example/file?token=${secret}`;f.state.original.annotations[0]!.download_url=`https://example.test/?signed=${secret}`;
  const p=await f.plans.preview(input),r=await f.plans.confirm(p.planToken,"apply",f.directory);assert.equal(r.status,"verified");const raw=await readFile(r.journalPath!,"utf8");assert.equal(raw.includes(secret),false);assert.equal(JSON.stringify(p).includes(secret),false);assert.equal(JSON.stringify(r).includes(secret),false);
  const journal=await DurableJournal.read(r.journalPath!);assert.equal(journal.checkpoints.length,2);assert.deepEqual(journal.checkpoints[0]!.value,{destinationLibraryId:"destination",returnedPaperId:"copied",acknowledgment:"received"});assert.equal((journal.checkpoints[1]!.value as {acknowledgment:string}).acknowledgment,"accepted");
});
test("copy refuses same library, missing/denied source or destination capability and cross-account scope",async()=>{
  const f=await fixture();await assert.rejects(f.plans.preview({...input,destinationLibraryId:"source"}));
  for(const fault of ["source-denied","source-unknown","destination-denied","account","wrong-library"]){const g=await fixture();
    if(fault==="source-denied")g.state.contexts.get("source")!.permissions.can_copy_item=false;if(fault==="source-unknown")delete g.state.contexts.get("source")!.permissions.can_copy_item;
    if(fault==="destination-denied")g.state.contexts.get("destination")!.permissions.can_create_item=false;if(fault==="account")g.state.contexts.get("destination")!.accountId="other";if(fault==="wrong-library")g.state.contexts.get("destination")!.libraryId="other";
    await assert.rejects(g.plans.preview(input));assert.equal(g.state.writes,0);
  }
});
test("same DOI and same-title preprint/publication collisions require review, not adoption or merge",async()=>{
  for(const kind of ["doi","title","doiless"]){const f=await fixture(),row=f.state.destination[0]!.paper;
    if(kind==="doi")row.ext_ids={doi:"https://doi.org/10.1234/SOURCE"};else{row.article={title:" Original   TITLE ",journal:"bioRxiv"};row.ext_ids=kind==="doiless"?{}:{doi:"10.1101/preprint"};}
    await assert.rejects(f.plans.preview(input),/destination_collision/);assert.equal(f.state.writes,0);
  }
});
test("incomplete scans, duplicate IDs, identity mismatch and unstable inventory fail closed",async()=>{
  for(const kind of ["partial","duplicate","identity","drift"]){const f=await fixture();if(kind==="partial")f.state.complete=false;if(kind==="duplicate")f.state.destination.push(structuredClone(f.state.destination[0]!));if(kind==="identity")f.state.destination[0]!.paper.collection_id="wrong";
    if(kind==="drift"){const scan=f.source.scanCrossLibraryPapers;let count=0;f.source.scanCrossLibraryPapers=async(...args)=>{if(++count===2)f.state.destination[0]!.paper.opaque={changed:true};return scan(...args);};}
    await assert.rejects(f.plans.preview(input));assert.equal(f.state.writes,0);
  }
});
test("source and destination changes, permission revocation and session switch after preview dispatch nothing",async()=>{
  for(const kind of ["source","destination","permission","account","session"]){const f=await fixture(),p=await f.plans.preview(input);
    if(kind==="source")f.state.original.paper.opaque="changed";if(kind==="destination")f.state.destination[0]!.paper.opaque="changed";if(kind==="permission")f.state.contexts.get("source")!.permissions.can_copy_item=false;if(kind==="account")f.state.contexts.get("source")!.accountId="other";if(kind==="session")f.state.generation++;
    const r=await f.plans.confirm(p.planToken,"apply",f.directory);assert.equal(r.status,"blocked");assert.equal(r.attempted,false);assert.equal(f.state.writes,0);
  }
});
test("lost acknowledgment never adopts even an exact matching newly observed candidate",async()=>{
  const f=await fixture(),p=await f.plans.preview(input);f.state.mode="lost";const r=await f.plans.confirm(p.planToken,"apply",f.directory);assert.equal(r.status,"outcome-unknown");assert.equal(r.returnedPaperId,null);assert.deepEqual(r.candidateIds,["copied"]);assert.equal(r.writeFailureReason,"network_error");assert.equal(f.state.writes,1);
  assert.deepEqual(await f.plans.confirm(p.planToken,"apply",f.directory),r);const recovered=await new CrossLibraryCopyPlans(f.source).reconcile(r.journalPath!);assert.equal(recovered.state,"exact-destination-identity-unavailable");assert.equal(recovered.returnedPaperId,null);assert.equal(f.state.writes,1);
});
test("contradictory acknowledgment stays unknown even when copied state matches",async()=>{
  const f=await fixture(),p=await f.plans.preview(input);f.state.mode="ack-contradiction";const r=await f.plans.confirm(p.planToken,"apply",f.directory);assert.equal(r.status,"outcome-unknown");assert.equal(r.copyContentPreserved,true);assert.equal(r.writeFailureReason,"cross_library_copy_acknowledgment_contradiction");
  const result=await new CrossLibraryCopyPlans(f.source).reconcile(r.journalPath!);assert.equal(result.state,"matches-expected");assert.equal(result.acknowledgment,"contradictory");assert.equal(result.retryAllowed,false);assert.equal(f.state.writes,1);
});
test("preexisting returned destination ID is never treated as the created copy",async()=>{
  const f=await fixture(),p=await f.plans.preview(input);f.state.mode="existing-id";const r=await f.plans.confirm(p.planToken,"apply",f.directory);assert.equal(r.status,"outcome-unknown");assert.equal(r.returnedPaperId,"existing");assert.ok(r.verificationFailureReasons.includes("cross_library_exact_new_destination_identity_unavailable"));assert.equal(f.state.writes,1);
});
test("malformed acknowledgment metadata preserves exact identity durably and never permits retry",async()=>{
  const f=await fixture(),p=await f.plans.preview(input);f.state.mode="ack-malformed";const r=await f.plans.confirm(p.planToken,"apply",f.directory);assert.equal(r.status,"outcome-unknown");assert.equal(r.returnedPaperId,"copied");assert.notEqual(r.writeFailureReason,null);
  const result=await new CrossLibraryCopyPlans(f.source).reconcile(r.journalPath!);assert.equal(result.returnedPaperId,"copied");assert.equal(result.acknowledgment,"contradictory");assert.equal(result.retryAllowed,false);assert.equal(f.state.writes,1);
});
test("metadata, file, annotation, geometry, ownership and membership loss remains uncertain with source intact",async()=>{
  for(const mode of ["metadata-loss","tags-loss","notes-loss","custom-loss","annotation-loss","geometry-loss","owner-change","files-loss","primary-change","membership"]){const f=await fixture(),before=structuredClone(f.state.original),p=await f.plans.preview(input);f.state.mode=mode;const r=await f.plans.confirm(p.planToken,"apply",f.directory);assert.equal(r.status,"outcome-unknown",mode);assert.equal(r.sourceUnchanged,true);assert.deepEqual(f.state.original,before);assert.equal(f.state.writes,1);}
});
test("failed readback leaves observed source and destination policy facts unknown",async()=>{
  const f=await fixture(),read=f.source.getReadingSnapshot;f.source.getReadingSnapshot=async(...args)=>{if(f.state.writes>0)throw new ReadCubeError("network_error");return read(...args);};const p=await f.plans.preview(input),r=await f.plans.confirm(p.planToken,"apply",f.directory);
  assert.equal(r.status,"outcome-unknown");assert.equal(r.sourceRemovalRequested,false);assert.deepEqual(r.requestedDestinationListIds,[]);assert.equal(r.sourceUnchanged,null);assert.equal(r.observedDestinationListIds,null);assert.equal(f.state.writes,1);
});
test("concurrent source change, destination-existing change, extra arrival or incomplete readback is never verified",async()=>{
  for(const mode of ["source-change","existing-change","extra-arrival","partial-after"]){const f=await fixture(),p=await f.plans.preview(input);f.state.mode=mode;const r=await f.plans.confirm(p.planToken,"apply",f.directory);assert.equal(r.status,"outcome-unknown",mode);assert.equal(f.state.writes,1);}
});
test("same token and independent plan owners dispatch at most once",async()=>{
  const f=await fixture(),other=new CrossLibraryCopyPlans(f.source),p=await f.plans.preview(input),p2=await other.preview(input);
  const results=await Promise.allSettled([f.plans.confirm(p.planToken,"apply",f.directory),f.plans.confirm(p.planToken,"apply",f.directory),other.confirm(p2.planToken,"apply",f.directory)]);
  assert.equal(f.state.writes,1);assert.equal(results.filter(r=>r.status==="fulfilled"&&r.value.status==="verified").length,1);
});
test("unknown write reservation blocks a new token after restart even when no destination record exists",async()=>{
  const f=await fixture(),p=await f.plans.preview(input);f.state.mode="denied";const first=await f.plans.confirm(p.planToken,"apply",f.directory);assert.equal(first.status,"outcome-unknown");f.state.mode="normal";
  const restarted=new CrossLibraryCopyPlans(f.source),second=await restarted.preview(input);const result=await restarted.confirm(second.planToken,"apply",f.directory);assert.equal(result.status,"blocked");assert.equal(f.state.writes,1);
});
test("checkpoint survives interrupted final receipt and reconciliation uses exact ID without dispatch",async()=>{
  const f=await fixture(),p=await f.plans.preview(input),receipt=await f.plans.confirm(p.planToken,"apply",f.directory),journal=await DurableJournal.read(receipt.journalPath!);
  const crashDirectory=await mkdtemp(join(tmpdir(),"readcube-copy-crash-"));
  const script=`import { DurableJournal } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname,"../src/durable-journal.ts")).href)};
    const saved=JSON.parse(process.argv[2]),attempt=saved.attempts[0],checkpoint=saved.checkpoints[0];
    const journal=await DurableJournal.reserve(process.argv[1],saved.planToken,saved.intent);
    await journal.markAttempt(attempt.itemId,attempt.before,attempt.expected);
    await journal.recordCheckpoint(checkpoint.itemId,checkpoint.key,checkpoint.value);
    process.exit(23);`;
  const exit=await new Promise<number|null>((resolve,reject)=>{const child=spawn(process.execPath,["--import","tsx","--input-type=module","-e",script,crashDirectory,JSON.stringify(journal)],{stdio:"ignore"});child.once("error",reject);child.once("exit",resolve);});assert.equal(exit,23);
  const result=await new CrossLibraryCopyPlans(f.source).reconcile(join(crashDirectory,`${journal.planToken}.jsonl`));assert.equal(result.returnedPaperId,"copied");assert.equal(result.state,"matches-expected");assert.equal(result.retryAllowed,false);assert.equal(f.state.writes,1);
});
test("reconciliation refuses another account and works read-only after write capability is revoked",async()=>{
  const f=await fixture(),p=await f.plans.preview(input),r=await f.plans.confirm(p.planToken,"apply",f.directory);f.state.contexts.get("source")!.permissions.can_copy_item=false;f.state.contexts.get("destination")!.permissions.can_create_item=false;
  assert.equal((await new CrossLibraryCopyPlans(f.source).reconcile(r.journalPath!)).state,"matches-expected");f.state.contexts.get("source")!.accountId="other";await assert.rejects(new CrossLibraryCopyPlans(f.source).reconcile(r.journalPath!));assert.equal(f.state.writes,1);
});
