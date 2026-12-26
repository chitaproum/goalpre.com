// Consistency QA: engines, tips, badges. Run: NODE_PATH=$(npm root -g) node qa/consistency.js [baseUrl]
const {chromium}=require('playwright');const fs=require('fs');
const base=process.argv[2]||'http://127.0.0.1:8765';
(async()=>{
const b=await chromium.launch();const ctx=await b.newContext({viewport:{width:1280,height:800}});const p=await ctx.newPage();
const errs=[];p.on('pageerror',e=>errs.push(e.message));
await p.clock.setFixedTime('2026-11-23T10:30:00Z');
await p.route('**/app.js*',async r=>{const resp=await r.fetch();let t=await resp.text();
 t=t.replace('  function renderPredictions() {','  window.__GP={predictPoisson,predictKpi,predictAi,comparisonModels,FIXTURES,bestKey,setPeriod,state,renderPredictions};\n  function renderPredictions() {');
 r.fulfill({response:resp,body:t});});
await p.goto(base+'/index.html#view=predictions',{waitUntil:'load'});
await p.waitForFunction(()=>window.__GP,{timeout:60000});
const res=await p.evaluate(()=>{
 const G=window.__GP,F=G.FIXTURES.slice(0,3000);const bad={sum:0,tip:0,xg:0,ens:0,ouTip:0,range:0};let n=0,div=0,ouDiv=0,xgFlip=0,mkt=0;const ex=[];
 F.forEach(f=>{const m=G.comparisonModels(f);n++;
  m.forEach(x=>{const p=x.p;if(Math.abs(p.pHome+p.pDraw+p.pAway-1)>0.011)bad.sum++;if(p.pOver<0||p.pOver>1||[p.pHome,p.pDraw,p.pAway].some(v=>v<0||v>1))bad.range++;
   const k=G.bestKey(p);const mx=Math.max(p.pHome,p.pDraw,p.pAway);const pk=k==='1'?p.pHome:k==='2'?p.pAway:p.pDraw;if(pk<mx-1e-9)bad.tip++;});
  if(Math.abs(m[1].p.expTotal-m[0].p.expTotal)>1e-9||Math.abs(m[2].p.expTotal-m[0].p.expTotal)>1e-9)bad.xg++;
  const a=m[2].p,ai=a._ai||{};const P=m[0].p,K=m[1].p;
  const w=ai.hasMarket?[.40,.35,.25]:[.40/.75,.35/.75,0];
  if(!ai.hasMarket){const e=w[0]*P.pHome+w[1]*K.pHome;if(Math.abs(e-a.pHome)>0.02){bad.ens++;if(ex.length<3)ex.push([f.home,f.away,e,a.pHome]);}}else mkt++;
  const ks=m.map(x=>G.bestKey(x.p));if(!(ks[0]===ks[1]&&ks[1]===ks[2]))div++;
  const os=m.map(x=>x.p.pOver>=.5);if(!(os[0]===os[1]&&os[1]===os[2]))ouDiv++;
  if(K.expTotal>=3&&K.pOver<.5)xgFlip++;
 });
 return {n,bad,div,ouDiv,mkt,xgFlip,ex};});
console.log(JSON.stringify(res));
// UI-level checks
await p.evaluate(()=>{window.__GP.setPeriod('all');});
await p.waitForSelector('tr.cx-row');
const ui=await p.evaluate(()=>{
 const rows=[...document.querySelectorAll('tr.cx-row')];const out={rows:rows.length,aboveFold:rows.filter(r=>r.getBoundingClientRect().bottom<innerHeight).length,h:rows[0].getBoundingClientRect().height};
 // chip vs call parity for the first 200 rows
 let mism=0;rows.slice(0,200).forEach(r=>{const chips=[...r.querySelectorAll('.cx-chip')].map(c=>c.getAttribute('aria-label'));const call=r.querySelector('.cx-call b').textContent;const ens=chips[2]||'';
  const lab=ens.split(': ')[1]||'';const tip=lab.replace(/ \d+%$/,'');const okHome=/^1/.test(call)&&tip==='Home win',okAway=/^2/.test(call)&&tip==='Away win',okX=/^X/.test(call)&&tip==='Draw';
  if(!(okHome||okAway||okX))mism++;});out.chipCallMismatch=mism;return out;});
console.log(JSON.stringify(ui));
await p.click('.mode-btn[data-mode=ou]');
const ou=await p.evaluate(()=>{const rows=[...document.querySelectorAll('tr.cx-row')];let m=0,chk=0;rows.slice(0,300).forEach(r=>{const call=r.querySelector('.cx-call b').textContent;const e=r.querySelectorAll('.cx-chip')[2].getAttribute('aria-label');chk++;if(!e.includes(call))m++;});
 const d=document.querySelectorAll('tr.cx-detail');let flipNoNote=0;rows.slice(0,300).forEach((r,i)=>{const chips=[...r.querySelectorAll('.cx-chip')].map(c=>c.textContent.replace(/[PKE]/,''));const diverges=!(chips[0]===chips[1]&&chips[1]===chips[2]);const has=!!document.getElementById(r.dataset.detail).querySelector('.cx-diverge');if(diverges!==has)flipNoNote++;});return {rows:rows.length,callMismatch:m,checked:chk,flipNoNote};});
console.log(JSON.stringify(ou));
console.log('pageerrors',errs);
await b.close();})();
