const https=require("https");
function req(u,method,body){return new Promise(r=>{const url=new URL(u);const o={hostname:url.hostname,path:url.pathname+url.search,method,headers:{Origin:"https://videox.bfmzdx.cn",Referer:"https://videox.bfmzdx.cn/","User-Agent":"Mozilla/5.0","Accept":"*/*"},rejectUnauthorized:false,timeout:15000};if(body){o.headers["Content-Type"]="application/x-www-form-urlencoded";o.headers["Content-Length"]=Buffer.byteLength(body);}const rq=https.request(o,res=>{let s="";res.on("data",c=>s+=c);res.on("end",()=>r({c:res.statusCode,b:s.slice(0,90)}));});rq.on("error",e=>r({c:0,b:e.message}));rq.on("timeout",()=>{rq.destroy();r({c:0,b:"timeout"})});if(body)rq.write(body);rq.end();});}
(async()=>{
const pages={qq:"https://v.qq.com/x/cover/mzc00200l2xorrx/g4101ulmjxo.html",youku:"https://v.youku.com/v_show/id_XNjQ5ODc4OTU0OA==.html",qiyi:"https://www.iqiyi.com/v_1koc7phpa8s.html",bilibili:"https://www.bilibili.com/bangumi/play/ep2243434?theme=movie",mgtv:"https://www.mgtv.com/b/765449/23655947.html"};
const eng={qq:"api.php",qiyi:"qiyi/api.php",youku:"huohua/api.php",bilibili:"huohua/api.php",mgtv:"kedou/api.php"};
for(const[k,page]of Object.entries(pages)){
  const base="https://jxvip6.bfmzdx.cn/"+eng[k];
  const enc=encodeURIComponent(page);
  // POST url=form
  const p1=await req(base,"POST","url="+enc);
  // POST json body {url}
  const p2=await req(base,"POST",JSON.stringify({url:page}));
  // GET with ?v= or ?link=
  const g1=await req(base+"?url="+enc+"&type=m3u8","GET");
  console.log(k.padEnd(9),"POSTform",p1.c,p1.b.slice(0,50),"| POSTjson",p2.c,p2.b.slice(0,40));
}
})();
