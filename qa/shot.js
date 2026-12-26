const {chromium}=require('playwright');
(async()=>{const b=await chromium.launch();const p=await b.newPage({viewport:{width:1280,height:900}});
await p.clock.setFixedTime('2026-11-23T10:30:00Z');
await p.goto('http://127.0.0.1:8765/index.html#view=predictions&mode=ou',{waitUntil:'load'});
await p.waitForSelector('tr.cx-row');await p.click('tr.cx-row >> nth=1');
const t=await p.locator('tr.cx-row').first().evaluate(r=>[...r.children].map(c=>[c.className,Math.round(c.getBoundingClientRect().width),Math.round(c.getBoundingClientRect().height)]));console.log(JSON.stringify(t));
await p.locator('#view-predictions .table-wrap').scrollIntoViewIfNeeded();await p.screenshot({path:'/tmp/cx.png'});await b.close();})();
