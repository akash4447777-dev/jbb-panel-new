"use strict";
/**
 * Build the panel front-end from src/panel.html (the original single-file panel).
 *
 *   node tools/build.js
 *
 * What it produces in public/:
 *   index.html                    shell: styles + markup, no inline app code
 *   assets/app.<hash>.js          every app module in one fingerprinted bundle
 *   assets/stm-worker.<hash>.js   the 3.5 MB statement-export worker, loaded only
 *                                 when a statement export is actually started
 *   sw.js                         service worker (app shell only, never data)
 *   manifest.webmanifest, icon.svg
 *
 * The three spreadsheet/PDF libraries are no longer blocking <script> tags from a
 * CDN; vendor/ is copied to public/vendor and each file is fetched the first time
 * an export runs.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "src", "panel.html");
const OUT = path.join(ROOT, "public");
const ASSETS = path.join(OUT, "assets");
const VENDOR = path.join(ROOT, "vendor");
/* third-party libraries, fetched on demand (see window.__lib in the bundle) */
const LIBS = { jspdf: "jspdf-2.5.1.min.js", xlsx: "xlsx-0.18.5.min.js", exceljs: "exceljs-4.4.0.min.js" };

const sha = s => crypto.createHash("sha256").update(s).digest("hex").slice(0, 10);

/**
 * The worker is embedded as a JSON string, but the source contains a few
 * regex escapes (\d, \s …) that were never escaped for JSON, so JSON.parse
 * throws on it. Decode the string literal directly and keep such escapes
 * exactly as written.
 */
function decodeJsonString(text) {
  let i = 0;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (text[i] !== '"') throw new Error("statement worker: expected a JSON string");
  i++;
  const parts = [];
  let start = i, tolerated = 0;
  while (i < text.length) {
    const c = text[i++];
    if (c === '"') { parts.push(text.slice(start, i - 1)); return { code: parts.join(""), tolerated }; }
    if (c !== "\\") continue;
    const e = text[i++];
    if (e === "u") {
      parts.push(text.slice(start, i - 2), String.fromCharCode(parseInt(text.slice(i, i + 4), 16)));
      i += 4;
      start = i;
      continue;
    }
    const decoded = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" }[e];
    parts.push(text.slice(start, i - 2));
    if (decoded === undefined) { parts.push("\\" + e); tolerated++; } else parts.push(decoded);
    start = i;
  }
  throw new Error("statement worker: unterminated string");
}

const CSS = require("./css.js");
const { rewriteStyles, stats: cssStats, resetStats } = CSS;

const HAS_SYNC = `(function(){
/* keeps the classes that replaced the :has() selectors in sync with the DOM */
var body=document.body,main=document.querySelector('main');
function set(el,cls,on){if(el&&el.classList.contains(cls)!==on)el.classList.toggle(cls,on)}
function syncDetails(root){var d=root.querySelectorAll('details');for(var i=0;i<d.length;i++)set(d[i],'has-drag',!!d[i].querySelector('[draggable=true]'))}
function syncList(){
  var dv=!!document.getElementById('dv22'),gw=!!document.getElementById('gw');
  set(body,'has-dv22',dv);set(main,'has-dv22',dv);set(main,'has-gw',gw);
  set(body,'has-lx',!!document.querySelector('.lx'));
  set(body,'has-ax-simple',!!document.getElementById('ax-simple'));
  set(body,'has-ax-more-open',!!document.querySelector('#ax-more-tools[open]'));
  syncDetails(document);
}
function syncTop(){var bar=document.querySelector('#top>.bar:first-child');if(bar)set(bar,'has-input',!!(bar.firstElementChild&&bar.firstElementChild.tagName==='INPUT'))}
function syncDlg2(){var d=document.getElementById('dlg2');if(d)set(d,'has-fund-budget-confirmation',!!d.querySelector('.fund-budget-confirmation'))}
function onMut(records){
  for(var i=0;i<records.length;i++){
    var t=records[i].target;
    if(t.id==='list')syncList();
    else if(t.id==='top')syncTop();
    else if(t.id==='dlg2')syncDlg2();
    else{var d=t.nodeType===1?t.closest('details'):null;if(d)set(d,'has-drag',!!d.querySelector('[draggable=true]'))}
  }
}
new MutationObserver(onMut).observe(body,{childList:true,subtree:true});
document.addEventListener('toggle',function(e){var t=e.target;if(t&&t.id==='ax-more-tools')set(body,'has-ax-more-open',t.open)},true);
syncList();syncTop();syncDlg2();
})();`;

/* ------------------------------------------------------------------ *
 * patches: [name, find, replace, expectedCount]
 * ------------------------------------------------------------------ */
const PATCHES = [
  /* --- API base: the panel can sit on a different origin than its API (?api=https://…) --- */
  ["api-base-sync", "const r=await fetch(p,{method:m,headers:{", "const r=await fetch(window.__u(p),{method:m,headers:{", 1],
  ["api-base-status", 'const r=await fetch("/auth/status",{', 'const r=await fetch(window.__u("/auth/status"),{', 1],
  ["api-base-security", "await fetch(path,{method,headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},bod", "await fetch(window.__u(path),{method,headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},bod", 1],
  ["api-base-statements", "response=await fetch(path,{method,headers:{'Content-Type':'application/json',Authorization:'Bearer '+started},b", "response=await fetch(window.__u(path),{method,headers:{'Content-Type':'application/json',Authorization:'Bearer '+started},b", 1],
  ["api-base-dashboard", "await fetch('/security',{headers:{Authorization:'Bearer '+auth},", "await fetch(window.__u('/security'),{headers:{Authorization:'Bearer '+auth},", 1],

  /* --- demo-mode note on the login screen (local server without a database) --- */
  ["demo-flag", "if(!st||!st.server){boot();return}", "window.__demo=!!(st&&st.demo);if(!st||!st.server){boot();return}", 1],
  ["demo-note", '<p class="mu">Gmail ya Mobile number se login karo</p>', '<p class="mu">Gmail ya Mobile number se login karo</p>${window.__demo?\'<p class="mu" style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:8px 10px;color:#92400e">Demo server: sample data only. Asli data ke liye panel ko Supabase wale server par chalayein.</p>\':\'\'}', 1],

  /* --- statement export worker: fetch on demand instead of 3.5 MB inline --- */
  ["stm-worker", "const element=get('advanced-statements-worker');if(!element)throw Error('The embedded export worker is missing. Download the complete v17 HTML, not a partial page.');const payload=JSON.parse(element.textContent),url=URL.createObjectURL(new Blob([payload],{type:'text/javascript'}));S.worker=new Worker(url);S.workerUrl=url;", "const url=window.__asset('stm');S.worker=new Worker(url);S.workerUrl=url;", 1],
  ["money-formatter", "function money(n){return new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format((n||0)/100);}", "const __inr=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}),__inrMemo=new Map();function money(n){const v=(n||0)/100;let s=__inrMemo.get(v);if(s===undefined){if(__inrMemo.size>6000)__inrMemo.clear();s=__inr.format(v);__inrMemo.set(v,s)}return s}", 1],

  /* --- number/date formatting and collation: build the Intl objects once, reuse the answers --- */
  ["fmt-formatter", 'const fmt=n=>(+n||0).toLocaleString("en-IN",{maximumFractionDigits:2});', 'const fmt=n=>window.__f("inr-max2","en-IN",{maximumFractionDigits:2},+n||0);', 1],
  ["num-formatter", 'const num=n=>Math.round(+n||0).toLocaleString("en-IN"),rs=n=>"₹"+num(n);', 'const num=n=>window.__f("inr-int","en-IN",undefined,Math.round(+n||0)),rs=n=>"₹"+num(n);', 1],
  ["num0-formatter", 'const num0=n=>Math.round(+n||0).toLocaleString("en-IN"),sht=n=>String(n||"").slice(0,5);', 'const num0=n=>window.__f("inr-int","en-IN",undefined,Math.round(+n||0)),sht=n=>String(n||"").slice(0,5);', 1],
  ["fmt2-formatter", "fmt=n=>'₹'+(+n||0).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})", "fmt=n=>'₹'+window.__f('inr-2','en-IN',{minimumFractionDigits:2,maximumFractionDigits:2},+n||0)", 1],
  ["R-formatter", "(p/100).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})", "window.__f('inr-2','en-IN',{minimumFractionDigits:2,maximumFractionDigits:2},p/100)", 2],
  ["MON-formatter", 'const MON=m=>new Date(m+"-01T00:00:00").toLocaleDateString("en-IN",{month:"long",year:"numeric"}),', 'const __mon={},__monFmt=new Intl.DateTimeFormat("en-IN",{month:"long",year:"numeric"}),MON=m=>__mon[m]||(__mon[m]=__monFmt.format(new Date(m+"-01T00:00:00"))),', 1],
  ["collator-hi", "String(a.n).localeCompare(String(b.n),'hi',{numeric:true})", "window.__cmp.hi(String(a.n),String(b.n))", 1],
  ["collator-num", "String(a.id).localeCompare(String(b.id),undefined,{numeric:true})", "window.__cmp.num(String(a.id),String(b.id))", 3],
  ["collator-num2", "b.id.localeCompare(a.id,undefined,{numeric:true})", "window.__cmp.num(b.id,a.id)", 1],
  ["valid-date", "function validDate(s){if(!/^\\d{4}-\\d{2}-\\d{2}$/.test(s))return false;const [y,m,d]=s.split('-').map(Number),t=new Date(Date.UTC(y,m-1,d));return y>=1900&&y<=2199&&t.getUTCFullYear()===y&&t.getUTCMonth()===m-1&&t.getUTCDate()===d;}", "const __vd=new Map();function validDate(s){let v=__vd.get(s);if(v===undefined){if(__vd.size>20000)__vd.clear();if(!/^\\d{4}-\\d{2}-\\d{2}$/.test(s))v=false;else{const [y,m,d]=s.split('-').map(Number),t=new Date(Date.UTC(y,m-1,d));v=y>=1900&&y<=2199&&t.getUTCFullYear()===y&&t.getUTCMonth()===m-1&&t.getUTCDate()===d}__vd.set(s,v)}return v}", 1],
  ["stm-index", "const st=id=>{const cur=D.adv.filter(a=>a.w==id&&a.t!=\"n\"&&a.d.startsWith(gm)).sort(", "const st=(id,src)=>{const cur=(src||D.adv).filter(a=>a.w==id&&a.t!=\"n\"&&a.d.startsWith(gm)).sort(", 1],
  ["stm-list", "const L=D.w.filter(wf).map(w=>({w,s:st(w.id)})).filter(x=>x.s.cur.length).sort((a,b)=>a.w.n.localeCompare(b.w.n))", "const __byW=new Map();for(const a of D.adv){const k=String(a.w);let l=__byW.get(k);if(!l)__byW.set(k,l=[]);l.push(a)}const L=D.w.filter(wf).map(w=>({w,s:st(w.id,__byW.get(String(w.id))||[])})).filter(x=>x.s.cur.length).sort((a,b)=>window.__cmp.def(a.w.n,b.w.n))", 1],
  ["dlg2-confirm-class", "if(prompt)prompt.className='fund-budget-confirmation';", "if(prompt){prompt.className='fund-budget-confirmation';document.getElementById('dlg2')?.classList.add('has-fund-budget-confirmation')}", 1],

  /* --- theme picker (appearance only): no forced style/layout passes --- */
  ["glass-sync", "const lg=document.getElementById('lg'),login=!!lg&&getComputedStyle(lg).display!=='none';", "const lg=document.getElementById('lg'),login=!!lg&&lg.style.display==='flex';", 1],
  ["glass-move", "function move(group){const active=group.querySelector('button[aria-pressed=true]'),pill=group.querySelector('.lg-selector');if(!active||!pill||!group.clientWidth)return;", "const __mv=new WeakSet();function move(group){if(__mv.has(group))return;__mv.add(group);requestAnimationFrame(()=>{__mv.delete(group);moveNow(group)})}function moveNow(group){const active=group.querySelector('button[aria-pressed=true]'),pill=group.querySelector('.lg-selector');if(!active||!pill||!group.clientWidth)return;", 1],

  /* --- lazy libraries --- */
  ["lib-att-pdf", 'function attPdf(id,kind){try{if(!window.jspdf)throw Error("PDF library load nahi hui. Internet check karke page reload karein.");', "async function attPdf(id,kind){try{await window.__lib('jspdf');", 1],
  ["lib-att-pdf-all", 'function attPdfAll(kind){try{if(!window.jspdf)throw Error("PDF library load nahi hui. Internet check karke page reload karein.");', "async function attPdfAll(kind){try{await window.__lib('jspdf');", 1],
  ["lib-att-excel", "async function attendanceExcel(people,kind,month){\nconst reports=", "async function attendanceExcel(people,kind,month){await window.__lib('exceljs');const reports=", 1],
  ["lib-xlsx-exp", 'function exp(){if(!window.XLSX)return box("Excel library did not load. Check internet and reload.");', "async function exp(){await window.__lib('xlsx');", 1],
  ["lib-xlsx-tpl", 'function tpl(){if(!window.XLSX)return box("Excel library did not load.");', "async function tpl(){await window.__lib('xlsx');", 1],
  ["lib-xlsx-read", "function read(file){const fr=new FileReader();", "async function read(file){await window.__lib('xlsx');const fr=new FileReader();", 1],
  ["lib-xlsx-sheet", "function exportX(all){", "async function exportX(all){await window.__lib('xlsx');", 1],
  ["lib-ledger-pdf", 'if(!window.jspdf)return say("PDF library load nahi hui");', "await window.__lib('jspdf');", 1],
  ["lib-ledger-xls", "window.ledXls=async()=>{", "window.ledXls=async()=>{await window.__lib('exceljs');", 1],
  ["lib-att-styled", "async function exportStyled(all){if(!window.ExcelJS)return false;", "async function exportStyled(all){await window.__lib('exceljs');", 1],
  ["lib-att-export-pdf", 'async function exportPdf(all,shareWhatsApp=false){if(!window.jspdf){xm("PDF library load nahi hui. Internet check karo.");return false;}', "async function exportPdf(all,shareWhatsApp=false){await window.__lib('jspdf');", 1],
  ["lib-statement-xlsx", "if(!window.ExcelJS)throw new Error('Excel library is not available. Connect to the internet and reload, or use CSV.');", "await window.__lib('exceljs');", 1],
  ["lib-statement-pdf", "if(!window.jspdf)throw new Error('PDF library is not available. Connect to the internet and reload, or use CSV.');", "await window.__lib('jspdf');", 1],
  ["lib-auto-nil", "try{const wb=new ExcelJS.Workbook();await wb.xlsx.load(", "try{await window.__lib('exceljs');const wb=new ExcelJS.Workbook();await wb.xlsx.load(", 1]
];

/* ------------------------------------------------------------------ *
 * split the source
 * ------------------------------------------------------------------ */
const html = fs.readFileSync(SRC, "utf8");
const bodyStart = html.indexOf("<body>");
const bodyEnd = html.lastIndexOf("</body>");
if (bodyStart < 0 || bodyEnd < 0) throw new Error("src/panel.html: <body> not found");
resetStats();
let head = rewriteStyles(html.slice(0, bodyStart));
let body = rewriteStyles(html.slice(bodyStart, bodyEnd));
/* every rewritten selector must have been weighed; see tools/css.js */
if (cssStats.unverified) throw new Error(cssStats.unverified + " rewritten selector(s) could not be checked against the cascade rules");

const modules = [];
let workerCode = null;
let toleratedEscapes = 0;
let removed = 0;

body = body.replace(/<script([^>]*)>([\s\S]*?)<\/script>/g, (m, attrs, code) => {
  if (/advanced-statements-worker/.test(attrs)) { const d = decodeJsonString(code); workerCode = d.code; toleratedEscapes = d.tolerated; return ""; }
  if (/\bsrc=/.test(attrs)) { removed++; return ""; }           // CDN libraries + analytics beacon
  modules.push(code);
  return "";
});
if (!workerCode) throw new Error("statement worker block not found");
if (modules.length < 20) throw new Error("unexpected module count: " + modules.length);
modules.push(HAS_SYNC);

let app = modules.join("\n;\n");
for (const [name, find, replace, count] of PATCHES) {
  const n = app.split(find).length - 1;
  if (n !== count) throw new Error(`patch "${name}" matched ${n} time(s), expected ${count}`);
  app = app.split(find).join(replace);
}

/* nothing should still reach for the libraries without going through the loader */
for (const [label, re] of [["jspdf", /\bnew (?:window\.)?jspdf\.jsPDF/], ["ExcelJS", /\bnew ExcelJS\.Workbook/], ["XLSX", /\bXLSX\.(?:read|write|utils)\b/]]) {
  const left = (app.match(re) || []).length;
  if (left) console.warn(`  note: ${left} direct ${label} use(s) remain (expected only in already-guarded helpers)`);
}

const appHash = sha(app);
const stmHash = sha(workerCode);
const assetMap = {
  stm: `stm-worker.${stmHash}.js`,
  jspdf: "../vendor/" + LIBS.jspdf,
  xlsx: "../vendor/" + LIBS.xlsx,
  exceljs: "../vendor/" + LIBS.exceljs
};

const prelude = `/* JBB PANEL — built ${new Date().toISOString().slice(0, 10)} from src/panel.html. Do not edit; run "node tools/build.js". */
(function(){
'use strict';
var q=new URLSearchParams(location.search);
window.__apiBase=(q.get('api')||window.JBB_API||'').replace(/\\/+$/,'');
window.__u=function(p){return /^(https?:)?\\/\\//.test(p)?p:(window.__apiBase+p)};
var assets=${JSON.stringify(assetMap)};
/* Intl objects are expensive to build, so every call site shares one instance
   and remembers the strings it has already produced. */
window.__f=function(key,locale,options,value){
  var memo=__fMemo[key]||(__fMemo[key]=new Map());
  var k=value===0?(1/value<0?'-0':'0'):value;
  var hit=memo.get(k);
  if(hit!==undefined)return hit;
  var nf=__fNf[key]||(__fNf[key]=new Intl.NumberFormat(locale,options));
  var s=nf.format(value);
  if(memo.size>6000)memo.clear();
  memo.set(k,s);
  return s;
};
var __fMemo={},__fNf={};
window.__cmp={hi:new Intl.Collator('hi',{numeric:true}).compare,num:new Intl.Collator(undefined,{numeric:true}).compare,def:new Intl.Collator().compare};
var base=(document.currentScript&&document.currentScript.src||'').replace(/[^/]*$/,'');
window.__asset=function(name){return base+assets[name]};
var libs={};
window.__libReady=function(name){return name==='jspdf'?!!window.jspdf:name==='xlsx'?!!window.XLSX:name==='exceljs'?!!window.ExcelJS:true};
window.__lib=function(name){
  if(window.__libReady(name))return Promise.resolve();
  if(libs[name])return libs[name];
  return libs[name]=new Promise(function(ok,no){
    var s=document.createElement('script');
    s.src=window.__asset(name);s.async=true;
    s.onload=function(){ok()};
    s.onerror=function(){delete libs[name];no(new Error('Library load nahi hui: '+name))};
    document.head.appendChild(s);
  });
};
})();
`;

const bundle = prelude + app;

/* ------------------------------------------------------------------ *
 * write
 * ------------------------------------------------------------------ */
fs.rmSync(ASSETS, { recursive: true, force: true });
fs.mkdirSync(ASSETS, { recursive: true });
for (const name of Object.values(LIBS)) {
  if (!fs.existsSync(path.join(VENDOR, name))) throw new Error("vendor/" + name + " is missing (run `npm run vendor` or restore vendor/)");
}
fs.rmSync(path.join(OUT, "vendor"), { recursive: true, force: true });
fs.cpSync(VENDOR, path.join(OUT, "vendor"), { recursive: true });
fs.writeFileSync(path.join(ASSETS, `app.${appHash}.js`), bundle);
fs.writeFileSync(path.join(ASSETS, `stm-worker.${stmHash}.js`), workerCode);

const SW = `/* JBB PANEL service worker — caches the app shell only, never business data. */
const CACHE='jbb-${appHash}';
const SHELL=['./','index.html','assets/app.${appHash}.js','icon.svg','manifest.webmanifest'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(SHELL)).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{
  const req=e.request;
  if(req.method!=='GET')return;
  const url=new URL(req.url);
  if(url.origin!==location.origin)return;
  if(/^\\/(api|auth|data|users|me|security|statements|send|health|f)\\//.test(url.pathname))return;
  const immutable=/\\.[0-9a-f]{8,}\\.(js|css)$/.test(url.pathname)||url.pathname.indexOf('/vendor/')>=0;
  if(immutable){
    e.respondWith(caches.match(req).then(hit=>hit||fetch(req).then(r=>{if(r.ok){const c=r.clone();caches.open(CACHE).then(x=>x.put(req,c))}return r})));
    return;
  }
  e.respondWith(fetch(req).then(r=>{if(r.ok){const c=r.clone();caches.open(CACHE).then(x=>x.put(req,c))}return r}).catch(()=>caches.match(req).then(hit=>hit||caches.match('index.html'))));
});
`;
fs.writeFileSync(path.join(OUT, "sw.js"), SW);

fs.writeFileSync(path.join(OUT, "icon.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#60a5fa"/><stop offset="1" stop-color="#2563eb"/></linearGradient></defs><rect width="128" height="128" rx="28" fill="url(#g)"/><path d="M74 30v50c0 9-6 15-15 15-8 0-14-5-15-13h-14c1 16 13 27 29 27 17 0 29-11 29-29V30z" fill="#fff"/></svg>\n`);

fs.writeFileSync(path.join(OUT, "manifest.webmanifest"), JSON.stringify({
  name: "JBB PANEL",
  short_name: "JBB Panel",
  start_url: "./",
  scope: "./",
  display: "standalone",
  background_color: "#ffffff",
  theme_color: "#16a34a",
  icons: [{ src: "icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }]
}, null, 2) + "\n");

/* head: keep the early theme script inline, add app metadata */
head = head.replace(/<title>JBB PANEL<\/title>/, '<title>JBB PANEL</title>\n<meta name="description" content="JBB PANEL — workers, advances, attendance, settlements and statements.">\n<meta name="theme-color" content="#16a34a">\n<link rel="icon" href="icon.svg" type="image/svg+xml">\n<link rel="manifest" href="manifest.webmanifest">');
if (!/rel="manifest"/.test(head)) throw new Error("title not found in <head>");

const page = `${head}${body}\n<script>if('serviceWorker' in navigator&&/^https?:$/.test(location.protocol)&&!new URLSearchParams(location.search).get('api'))navigator.serviceWorker.register('sw.js').catch(function(){});</script>\n<script src="assets/app.${appHash}.js"></script>\n</body>\n</html>\n`;
fs.writeFileSync(path.join(OUT, "index.html"), page);

const kb = n => (n / 1024).toFixed(0) + " KB";
console.log("modules:", modules.length, "| removed external scripts:", removed, "| worker escapes repaired:", toleratedEscapes, "| scoped selectors:", cssStats.scopedSelectors, "| :has() selectors:", cssStats.hasSelectors, "| :is() rules expanded:", cssStats.distributedRules, "(", cssStats.distributedSelectors, "selectors ), untouched :is() rules:", cssStats.keptIsRules);
console.log("index.html          ", kb(Buffer.byteLength(page)));
console.log(`assets/app.${appHash}.js`.padEnd(36), kb(Buffer.byteLength(bundle)));
console.log(`assets/stm-worker.${stmHash}.js`.padEnd(36), kb(Buffer.byteLength(workerCode)));
