const {chromium}=require('playwright');(async()=>{const b=await chromium.launch();const p=await b.newPage({viewport:{width:1280,height:800}});const e=[];p.on('pageerror',x=>e.push(x.message));
await p.addInitScript(()=>{window.__c=0;new PerformanceObserver(l=>{for(const x of l.getEntries())if(!x.hadRecentInput)window.__c+=x.value}).observe({type:'layout-shift',buffered:true})});
await p.goto('file://'+process.cwd()+'/prototype/matchday-prototype.html');await p.click('tr.row >> nth=1');await p.click('[data-m=ou]');await p.click('#theme');
console.log(JSON.stringify({rows:await p.locator('tr.row').count(),above:await p.evaluate(()=>[...document.querySelectorAll('tr.row')].filter(r=>r.getBoundingClientRect().bottom<innerHeight).length),cls:await p.evaluate(()=>window.__c),err:e}));
await p.screenshot({path:'/tmp/proto.png'});await b.close()})();
