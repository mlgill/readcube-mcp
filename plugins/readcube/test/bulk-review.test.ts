import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";
import { renderBulkReview, exportBulkReview, type BulkReview } from "../src/bulk-review.js";
const input:BulkReview={title:"Review",libraryId:"library",items:[{id:"a",label:"</script><img onerror=alert(1)>",proposedChange:{tag:"</textarea><script>bad</script>"},status:"proposed",outcome:null,reversible:false}]};
test("review escapes record content and exports proposals only",()=>{const html=renderBulkReview(input);assert.equal(html.includes("<img onerror"),false);assert.equal(html.includes("<script>bad"),false);assert.match(html,/requiresNewPreview:true,authorizesMutation:false/);assert.match(html,/connect-src 'none'/);assert.match(html,/No undo is offered/);});
test("review export private, new destination only, rejects duplicate identity",async()=>{const dir=await mkdtemp(join(tmpdir(),"readcube-review-test-"));const path=join(dir,"review.html");await exportBulkReview(path,input);assert.equal((await stat(path)).mode&0o777,0o600);await assert.rejects(exportBulkReview(path,input),/EEXIST/);assert.throws(()=>renderBulkReview({...input,items:[input.items[0]!,input.items[0]!]}),/duplicate_identity/);});

test("offline review executes selection export without authorizing writes and rejects invalid JSON",async()=>{
  const html=renderBulkReview(input),script=html.match(/<script>([\s\S]*)<\/script>/)![1]!;
  let click:(()=>void)|undefined,exported:Blob|undefined,downloads=0;
  const error={textContent:""};
  const rows=[
    {dataset:{id:"selected"},checkbox:{checked:true,disabled:false},textarea:{value:'{"tag":"edited"}'}},
    {dataset:{id:"unselected"},checkbox:{checked:false,disabled:false},textarea:{value:'{}'}},
    {dataset:{id:"completed"},checkbox:{checked:true,disabled:true},textarea:{value:'{}'}},
  ].map(row=>({...row,querySelector:(selector:string)=>selector==="input"?row.checkbox:row.textarea}));
  const document={getElementById:(id:string)=>id==="export"?{addEventListener:(_event:string,handler:()=>void)=>{click=handler;}}:id==="library"?{dataset:{id:"library"}}:error,
    querySelectorAll:()=>rows,createElement:()=>({href:"",download:"",click:()=>{downloads++;}})};
  runInNewContext(script,{document,Blob,URL:{createObjectURL:(blob:Blob)=>{exported=blob;return "blob:synthetic";},revokeObjectURL:()=>{}}});
  assert.ok(click);click();assert.equal(downloads,1);
  assert.deepEqual(JSON.parse(await exported!.text()),{libraryId:"library",items:[{id:"selected",proposedChange:{tag:"edited"}}],requiresNewPreview:true,authorizesMutation:false});
  rows[0]!.textarea.value="invalid";click();assert.equal(downloads,1);assert.match(error.textContent,/Invalid proposal JSON/);
});
