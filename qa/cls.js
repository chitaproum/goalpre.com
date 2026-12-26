const {chromium}=require('playwright');
(async()=>{const b=await chromium.launch();const p=await b.newPage({viewport:{width:1280,height:800}});
await p.addInitScript(()=>{window.__s=[];new PerformanceObserver(l=>{for(const e of l.getEntries())if(!e.hadRecentInput)window.__s.push({v:e.value,t:Math.round(e.startTime),src:(e.sources||[]).map(s=>(s.node&&(s.node.id||s.node.className||s.node.nodeName))+':'+Math.round(s.previousRect.y)+'->'+Math.round(s.currentRect.y))})}).observe({type:'layout-shift',buffered:true});});
await p.clock.setFixedTime('2026-11-23T10:30:00Z');
await p.goto('http://127.0.0.1:8765/index.html#view=predictions&mode=ou',{waitUntil:'load'});
await p.waitForSelector('tr.cx-row');await p.waitForTimeout(1500);
console.log(JSON.stringify(await p.evaluate(()=>window.__s),null,0));await b.close();})();
