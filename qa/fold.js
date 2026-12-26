const {chromium}=require('playwright');(async()=>{const b=await chromium.launch();const p=await b.newPage({viewport:{width:1280,height:800}});
await p.clock.setFixedTime('2026-11-23T10:30:00Z');await p.goto('http://127.0.0.1:8765/index.html#view=predictions&mode=ou',{waitUntil:'load'});
await p.waitForSelector('tr.cx-row');await p.evaluate(()=>window.__x=0);
const res={};
for(const d of ['compact','detailed']){await p.click('[data-density='+d+']');await p.evaluate(()=>window.__GPS&&0);
 await p.evaluate(()=>{const t=document.querySelector('#predHead');window.scrollTo(0,t.getBoundingClientRect().top+scrollY-70)});
 res[d]=await p.evaluate(()=>{const rows=[...document.querySelectorAll('#predBody > tr:not(.cx-detail):not(.stats-row)')].filter(r=>r.offsetHeight);const vh=innerHeight;const n=rows.filter(r=>{const b=r.getBoundingClientRect();return b.top>=64&&b.bottom<=vh}).length;return {rows:n,h:Math.round(rows[0].getBoundingClientRect().height)}});}
console.log(JSON.stringify(res));await b.close()})();
