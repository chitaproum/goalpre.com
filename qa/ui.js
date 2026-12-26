// UI QA: CLS, deep links, density parity, contrast in both themes. NODE_PATH=$(npm root -g) node qa/ui.js
const {chromium}=require('playwright');
const base=process.argv[2]||'http://127.0.0.1:8765';
function lum(c){const a=c.map(v=>{v/=255;return v<=.03928?v/12.92:Math.pow((v+.055)/1.055,2.4)});return .2126*a[0]+.7152*a[1]+.0722*a[2]}
(async()=>{const b=await chromium.launch();const out={};
for(const theme of ['light','dark']){
 const ctx=await b.newContext({viewport:{width:1280,height:800},colorScheme:theme});const p=await ctx.newPage();const errs=[];p.on('pageerror',e=>errs.push(e.message));
 await p.addInitScript(t=>{try{localStorage.setItem('pb_theme',t);localStorage.setItem('theme',t)}catch(e){}},theme);
 await p.addInitScript(()=>{window.__cls=0;new PerformanceObserver(l=>{for(const e of l.getEntries())if(!e.hadRecentInput)window.__cls+=e.value}).observe({type:'layout-shift',buffered:true});});
 await p.clock.setFixedTime('2026-11-23T10:30:00Z');
 await p.goto(base+'/index.html',{waitUntil:'load'});await p.waitForTimeout(1500);await p.evaluate(()=>{window.__cls=0});
 await p.click('.nav-btn[data-view=predictions]');await p.click('.mode-btn[data-mode=ou]');
 await p.waitForSelector('tr.cx-row');await p.waitForTimeout(800);
 const r={};r.activeMode=await p.locator('.mode-btn.active').innerText();
 r.cls=await p.evaluate(()=>window.__cls);
 r.theme=await p.evaluate(()=>document.documentElement.getAttribute('data-theme'));
 // toggle open/close shouldn't shift siblings above
 const rel=()=>p.evaluate(()=>{const t=document.querySelector('tr.cx-row').getBoundingClientRect().top-document.querySelector('tr.cx-row ~ tr.cx-row').getBoundingClientRect().top;return t});const y0=await rel();await p.click('.cx-toggle >> nth=1');
 r.rowYStable=Math.abs(y0-await rel())<1;r.clsAfterToggle=await p.evaluate(()=>window.__cls);
 r.ariaExpanded=await p.locator('.cx-toggle').first().getAttribute('aria-expanded');
 await p.keyboard.press('Escape');
 // contrast of key text
 r.contrast=await p.evaluate(()=>{const get=(el)=>{const cs=getComputedStyle(el);const parse=s=>s.match(/[\d.]+/g).map(Number);let bg=null,n=el;while(n){const c=parse(getComputedStyle(n).backgroundColor);if(c.length<4||c[3]>0.5){bg=c;break}n=n.parentElement}return{fg:parse(cs.color).slice(0,3),bg:(bg||[255,255,255]).slice(0,3)}};
  const sel=['.cx-call','.cx-note','.book-note','.scope-note','.cx-teams b','.density-switch .ds-label','.how-hint','.confidence-legend'];const res={};sel.forEach(s=>{const e=document.querySelector(s);if(e)res[s]=get(e)});return res});
 const ratios={};for(const [k,v] of Object.entries(r.contrast)){const l1=lum(v.fg),l2=lum(v.bg);ratios[k]=+((Math.max(l1,l2)+.05)/(Math.min(l1,l2)+.05)).toFixed(2)}r.contrast=ratios;
 // density detailed parity
 await p.click('[data-density=detailed]');r.detailedRows=await p.locator('#predBody tr').count();r.detailedHasComparison=await p.locator('table.pred-table.comparison-mode').count();
 await p.click('[data-density=compact]');
 // hash deep link from insight tag
 await p.goto(base+'/index.html',{waitUntil:'load'});await p.waitForSelector('.hi-tag');
 await p.locator('.hi-tag',{hasText:'Over 2.5'}).first().click();await p.waitForSelector('tr.cx-row');
 r.deepLinkMode=await p.locator('.mode-btn.active').innerText();
 await p.goto(base+'/index.html#view=how',{waitUntil:'load'});
 r.howDetails=await p.locator('#view-how details.math-block').count();r.howEngineCards=await p.locator('.engine-card').count();
 r.staleToggleText=await p.locator('#view-how').evaluate(e=>/Data toggle|Every tip on this site is produced by a Poisson/.test(e.textContent));
 r.errs=errs;out[theme]=r;await ctx.close();}
console.log(JSON.stringify(out,null,1));await b.close();})();
