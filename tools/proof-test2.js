const fly=require("/root/dc-deploy/tools/fly.js");
const crypto=require("crypto");
function splitBundle(b){return b.split(/[\u200b\u200c\u200d\u2060\ufeff]+/).map(s=>s.trim()).filter(Boolean)}
function toPem(b64){return "-----BEGIN PUBLIC KEY-----\n"+b64.replace(/(.{64})/g,"$1\n").replace(/\n+$/,"")+"\n-----END PUBLIC KEY-----"}
async function send(p){const b=fly.encryptApiPayload(p);const r=await fly.postFly(b);let out;try{out=JSON.stringify(fly.decryptApiPayload(r.body)).slice(0,600)}catch(e){out="RAW["+r.body.length+"] "+r.body.slice(0,200)}return {s:r.status,out}}
(async()=>{
const open=fly.decryptApiPayload((await fly.postFly(fly.encryptApiPayload({action:"search_batch_open",source:"main",wd:"罗小黑",pg:1}))).body);
const keys=splitBundle(open.proof_bundle);const t=open.ticket;const parts=open.parts;
const enc=(buf,i,pad)=>crypto.publicEncrypt({key:toPem(keys[i]),padding:pad},Buffer.from(buf)).toString("base64");
const trials=[
 ["PKCS1 partB64(proof:part)",{proofs:parts.map((p,i)=>enc(p,i,crypto.constants.RSA_PKCS1_PADDING))},"proofs"],
 ["PKCS1 sha256(part)",{proofs:parts.map((p,i)=>enc(crypto.createHash("sha256").update(p).digest(),i,crypto.constants.RSA_PKCS1_PADDING))},"proofs"],
 ["PKCS1 ticket+part",{proofs:parts.map((p,i)=>enc(t+"."+p,i,crypto.constants.RSA_PKCS1_PADDING))},"proofs"],
 ["PKCS1 as part field",{part:parts.map((p,i)=>enc(p,i,crypto.constants.RSA_PKCS1_PADDING))},"part"],
 ["PKCS1 proofs:proof field",{proof:parts.map((p,i)=>enc(p,i,crypto.constants.RSA_PKCS1_PADDING))},"proof"],
 ["PKCS1 proofs b64url",{proofs:parts.map((p,i)=>enc(p,i,crypto.constants.RSA_PKCS1_PADDING).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,""))},"proofs"],
];
for(const [lbl,extra] of trials){
  const r=await send({action:"search_batch_part",source:"main",wd:"罗小黑",ticket:t,...extra});
  console.log(lbl.padEnd(30),r.s,r.out);
}
})();
