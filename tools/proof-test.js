const fly=require("/root/dc-deploy/tools/fly.js");
const crypto=require("crypto");
function splitBundle(b){return b.split(/[\u200b\u200c\u200d\u2060\ufeff]+/).map(s=>s.trim()).filter(Boolean)}
function toPem(b64){return "-----BEGIN PUBLIC KEY-----\n"+b64.replace(/(.{64})/g,"$1\n").replace(/\n+$/,"")+"\n-----END PUBLIC KEY-----"}
async function send(p){const b=fly.encryptApiPayload(p);const r=await fly.postFly(b);let out;try{out=JSON.stringify(fly.decryptApiPayload(r.body)).slice(0,500)}catch(e){out="RAW "+r.body.slice(0,150)}return {s:r.status,out}}
(async()=>{
const open=fly.decryptApiPayload((await fly.postFly(fly.encryptApiPayload({action:"search_batch_open",source:"main",wd:"罗小黑",pg:1}))).body);
const keys=splitBundle(open.proof_bundle);
console.log("keys found=",keys.length,"part count=",open.parts.length);
const t=open.ticket;
const proofsA=open.parts.map((p,i)=>crypto.publicEncrypt({key:toPem(keys[i]),padding:crypto.constants.RSA_PKCS1_PADDING},Buffer.from(p)).toString("base64"));
let r=await send({action:"search_batch_part",source:"main",wd:"罗小黑",ticket:t,proofs:proofsA});console.log("A PKCS1:",r.s,r.out);
const proofsB=open.parts.map((p,i)=>crypto.publicEncrypt({key:toPem(keys[i]),padding:crypto.constants.RSA_PKCS1_OAEP_PADDING},Buffer.from(p)).toString("base64"));
r=await send({action:"search_batch_part",source:"main",wd:"罗小黑",ticket:t,proofs:proofsB});console.log("B OAEP:",r.s,r.out);
r=await send({action:"search_batch_part",source:"main",wd:"罗小黑",ticket:t,proofs:proofsA.map(s=>s.replace(/\+/g,"-").replace(/\//g,"_"))});console.log("C b64url:",r.s,r.out);
})();
