// Dump real engine output for 14 real fixtures to prototype sample data
const {chromium}=require('playwright');const fs=require('fs');
(async()=>{const b=await chromium.launch();const p=await b.newPage();
await p.clock.setFixedTime('2026-11-23T10:30:00Z');
await p.route('**/app.js*',async r=>{const resp=await r.fetch();let t=await resp.text();t=t.replace('  function renderPredictions() {','  window.__GP={comparisonModels,FIXTURES,bestKey,oddsQuote};\n  function renderPredictions() {');r.fulfill({response:resp,body:t});});
await p.goto('http://127.0.0.1:8765/index.html',{waitUntil:'load'});await p.waitForFunction(()=>window.__GP,{timeout:60000});
const rows=await p.evaluate(()=>{const G=window.__GP;const pick=[];const F=G.FIXTURES.filter(f=>f.status==='NS'&&f.prediction);
 // choose a mix: priced first, then diverging, then agreeing
 F.forEach(f=>{const m=G.comparisonModels(f);f.__d=m.map(x=>G.bestKey(x.p)).join('');f.__o=m.map(x=>x.p.pOver>=.5?'O':'U').join('');});
 const take=(fn,n)=>{F.filter(fn).slice(0,n).forEach(f=>pick.includes(f)||pick.push(f))};
 take(f=>f.__d[0]===f.__d[1]&&f.__d[1]===f.__d[2]&&f.__o==='OOO',3);take(f=>f.__o==='OUO'||f.__o==='OUU',4);take(f=>new Set(f.__d).size===3,3);take(f=>f.__d==='111'&&f.__o==='UUU',2);take(f=>/^(.)\1\2?/.test(f.__d)&&f.__d[0]!==f.__d[2],2);
 return pick.slice(0,14).map(f=>{const m=f.__m=G.comparisonModels(f);const q=(mk,k)=>{const o=G.oddsQuote(f,mk,k);return o?o.value:null};
  const e=x=>({pHome:+x.p.pHome.toFixed(4),pDraw:+x.p.pDraw.toFixed(4),pAway:+x.p.pAway.toFixed(4),pOver:+x.p.pOver.toFixed(4),sc:[x.p.scoreH,x.p.scoreA],xg:+x.p.expTotal.toFixed(2),name:x.name});
  return {league:f.league||f.leagueName||'',home:f.home,away:f.away,date:f.date,m:m.map(e)};});});
fs.writeFileSync('/tmp/sample.json',JSON.stringify(rows));console.log(rows.length,rows[0].league,rows[0].home);await b.close();})();
