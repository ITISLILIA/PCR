const fly=require("/root/dc-deploy/tools/fly.js");
const crypto=require("crypto");
function splitBundle(b){return b.split(/[\u200b\u200c\u200d\u2060\ufeff]+/).map(s=>s.trim()).filter(Boolean)}
function toPem(b64){return "-----BEGIN PUBLIC KEY-----\n"+b64.replace(/(.{64})/g,"$1\n").replace(/\n+$/,"")+"\n-----END PUBLIC KEY-----"}
async function send(p){const b=fly.encryptApiPayload(p);const r=await fly.postFly(b);let out;try{out=JSON.stringify(fly.decryptApiPayload(r.body)).slice(0,400)}catch(e){out="RAW["+r.body.length+"] "+r.body.slice(0,120)}return {s:r.status,out}}
function now(){return Date.now()}
async function batch(){for(let i=0;i<5;i++){try{const b=fly.encryptApiPayload({action:"search_batch_open",source:"main",wd:"罗小黑",pg:1});const r=await fly.postFly(b);if(r.body.length>100){return fly.decryptApiPayload(r.body)}}catch(e){}await new Promise(r=>setTimeout(r,800))}throw new Error("open failed")}
(async()=>{
// With only PUBLIC keys, the client can only ENCRYPT (not sign). So proofs = RSA-encrypt of each part.
// 522 earlier suggests PKCS1 encrypt got accepted shape-wise. Try the exact repro many times to see if 522 is deterministic or rate-limit.
const results={};
for(let round=0;round<6;round++){
  const open=await batch();
  const keys=splitBundle(open.proof_bundle);const t=open.ticket;const parts=open.parts;
  const enc=(buf,i,pad)=>crypto.publicEncrypt({key:toPem(keys[i]),padding:pad},Buffer.from(buf)).toString("base64");
  const variants={
    "PKCS1(part)":parts.map((p,i)=>enc(p,i,crypto.constants.RSA_PKCS1_PADDING)),
    "PKCS1(ticket.part)":parts.map((p,i)=>enc(t+"."+p,i,crypto.constants.RSA_PKCS1_PADDING)),
    "PKCS1(json{t,p})":parts.map((p,i)=>enc(JSON.stringify({ticket:t,part:p}),i,crypto.constants.RSA_PKCS1_PADDING)),
  };
  for(const [lbl,proofs] of Object.entries(variants)){
    const r=await send({action:"search_batch_part",source:"main",wd:"罗小黑",ticket:t,proofs});
    const key=lbl+" -> "+r.s;
    results[key]=(results[key]||0)+1;
  }
}
console.log(JSON.stringify(results,null,2));
})();
