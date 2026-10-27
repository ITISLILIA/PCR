const fly=require("/root/dc-deploy/tools/fly.js");
const crypto=require("crypto");
function splitBundle(b){return b.split(/[\u200b\u200c\u200d\u2060\ufeff]+/).map(s=>s.trim()).filter(Boolean)}
function toPem(b64){return "-----BEGIN PUBLIC KEY-----\n"+b64.replace(/(.{64})/g,"$1\n").replace(/\n+$/,"")+"\n-----END PUBLIC KEY-----"}
async function send(p){const b=fly.encryptApiPayload(p);const r=await fly.postFly(b);let out;try{out=JSON.stringify(fly.decryptApiPayload(r.body)).slice(0,600)}catch(e){out="RAW["+r.body.length+"] "+r.body.slice(0,180)}return {s:r.status,out}}
async function batch(){const open=fly.decryptApiPayload((await fly.postFly(fly.encryptApiPayload({action:"search_batch_open",source:"main",wd:"罗小黑",pg:1}))).body);return {keys:splitBundle(open.proof_bundle),t:open.ticket,parts:open.parts,open}}
(async()=>{
// Reproduce the exact 522 case: PKCS1 encrypt raw part, proofs array
for(let attempt=0;attempt<3;attempt++){
  const {keys,t,parts}=await batch();
  const enc=(buf,i)=>crypto.publicEncrypt({key:toPem(keys[i]),padding:crypto.constants.RSA_PKCS1_PADDING},Buffer.from(buf)).toString("base64");
  const proofs=parts.map((p,i)=>enc(p,i));
  const r=await send({action:"search_batch_part",source:"main",wd:"罗小黑",ticket:t,proofs});
  console.log("attempt"+attempt,"PKCS1-raw-part:",r.s,r.out);
}
// What if proofs should be raw buffer-encrypted whole message = each part individually but payload is proof_version or concatenation
const {keys,t,parts,open}=await batch();
const enc=(buf,i)=>crypto.publicEncrypt({key:toPem(keys[i]),padding:crypto.constants.RSA_PKCS1_PADDING},Buffer.from(buf)).toString("base64");
// encrypt the ticket+part canonical string used by typical proof-of-possession
for(const [lbl,fn] of [["ticket|part",p=>"ticket="+t+"&part="+p],["JSON{ticket,part}",p=>JSON.stringify({ticket:t,part:p})],["part+proof_version",p=>p+"|"+open.proof_version],["wd+part",p=>"罗小黑"+p]]){
  const proofs=parts.map((p,i)=>enc(fn(p),i));
  const r=await send({action:"search_batch_part",source:"main",wd:"罗小黑",ticket:t,proofs});
  console.log(lbl.padEnd(24),r.s,r.out);
}
})();
