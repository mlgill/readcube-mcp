import test from "node:test";
import assert from "node:assert/strict";
import { ReadCubeClient } from "../src/readcube.js";

async function client(reply:unknown){
  const source=new ReadCubeClient(async(url)=>{
    const path=new URL(String(url)).pathname;
    if(path==="/authentication/login")return new Response(JSON.stringify({user:{id:"account"}}),{headers:{"content-type":"application/json","set-cookie":"session=synthetic; Domain=readcube.com; Path=/; Secure"}});
    if(path==="/collections")return Response.json({collections:[]});
    return Response.json(reply);
  },async()=>({email:"synthetic",password:"synthetic"}));
  await source.connect("item","vault");return source;
}
const ordinary={id:"target",collection_id:"library",name:"Ordinary",deleted:false,item_ids:[],parent_id:null,public_id:null};
const smart={id:"target",collection_id:"library",name:"Research",deleted:false,query:"tag:old",sort:["title,asc"],search_mode:null,public_id:null};
const paper={id:"target",collection_id:"library",deleted:false,article:{title:"Title"},ext_ids:{doi:"10.1234/old"},user_data:{star:false,tags:["old"]},list_ids:[],files:[]};
test("review regression: delete acknowledgments must report deleted true, not just matching identity",async()=>{
  await assert.rejects((await client({status:"ok",list:ordinary})).deleteManagementList("library","target"));
  await assert.rejects((await client({status:"ok",smartlist:smart})).deleteManagementSmartList("library","target"));
});
test("review regression: smart-list patch acknowledgment cannot contradict requested fields",async()=>{
  await assert.rejects((await client({status:"ok",smartlist:smart})).patchManagementSmartList("library","target",{name:"Renamed"}));
});
test("review regression: enabled sharing acknowledgment must expose explicit public ID",async()=>{
  await assert.rejects((await client({status:"ok",object:smart})).shareManagementSmartList("library","target",true));
});
test("review regression: paper metadata acknowledgment cannot contradict requested flag",async()=>{
  await assert.rejects((await client({status:"ok",item:paper})).patchPaperManagement("library","target",{user_data:{star:true}}));
});
