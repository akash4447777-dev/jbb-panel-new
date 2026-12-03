/**
 * Compare the computed style of every element of the built page
 * (public/index.html) against the original page (src/panel.html) in a real
 * browser. The CSS rewrite in tools/css.js must never change what the
 * browser computes — only how much work it takes to get there — so this
 * script fails (exit 1) if a single element differs in any property, size
 * or visibility.
 *
 *   npm run build && npm run test:styles
 *
 * Needs the devDependencies puppeteer-core + @sparticuz/chromium
 * (`npm install`). On a headless Linux box without the system libraries,
 * point LD_LIBRARY_PATH at the chromium libs, e.g.
 *   LD_LIBRARY_PATH=/tmp/chrlibs/lib npm run test:styles
 */
import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { demoSeed } = require("../server/demo-seed.cjs");

let chromium, puppeteer;
try {
  chromium = (await import("@sparticuz/chromium")).default;
  puppeteer = (await import("puppeteer-core")).default;
} catch (e) {
  console.error("tools/check-styles.mjs needs puppeteer-core and @sparticuz/chromium.\nRun `npm install` first (they are devDependencies).");
  process.exit(1);
}

if (!fs.existsSync(path.join(ROOT, "public", "index.html"))) {
  console.error("public/index.html is missing. Run `npm run build` first.");
  process.exit(1);
}

/* ------------------------------------------------------------------ *
 * seed data: the server's demo dataset, widened so every tab renders
 * plenty of rows, plus a super user the page can boot as.
 * ------------------------------------------------------------------ */
function seedData() {
  const d = demoSeed();
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const names = ["RAMESH KUMAR", "SURESH YADAV", "MAHESH SINGH", "VINOD YADAV", "JEETENDRA NATH", "SUNITA MEENA", "GIRISH MUNDA", "KUNJ BEHERA", "SUMIT TALUKDER", "VIJENDRA SHEKHAWAT", "PAYAL MALL", "ANIL VERMA", "RAJU PRASAD", "MOHAN LAL", "KAILASH YADAV", "BIRJU RAM", "CHANDNI DEVI", "DEEPAK SAH", "EKNATH SHINDE", "FARHAN KHAN", "GEETA RANI", "HARISH CHANDRA", "INDER KUMAR", "JAGDISH PRASAD"];
  d.w = names.map((n, i) => ({ id: i + 1, n, c: i % 2 ? "2" : "1", r: "", wg: 0 }));
  d.adv = [];
  let id = 1;
  for (let n = 0; n < 60; n++) {
    for (let k = 0; k < 2; k++) {
      const w = 1 + ((n * 2 + k) % d.w.length);
      d.adv.push({ id: id++, d: day(n), w, t: (n + k) % 3 ? "g" : "n", amt: 500 + ((n * 37 + k * 911) % 49500), note: (n + k) % 3 ? "CASH" : "NILL" });
    }
  }
  d.a = {};
  for (let n = 0; n < 20; n++) for (const w of d.w) {
    const v = (n + w.id) % 11;
    if (v < 8) d.a[day(n) + "|" + w.id] = "P";
    else if (v < 9) d.a[day(n) + "|" + w.id] = "H";
    else if (v < 10) d.a[day(n) + "|" + w.id] = "A";
  }
  d.s = [{ id: 101, n: "MANAGER A", g: "m" }, { id: 102, n: "MANAGER B", g: "m" }, { id: 103, n: "OFFICE ONE", g: "o" }, { id: 104, n: "OFFICE TWO", g: "o" }];
  d.ex = [];
  for (let n = 0; n < 15; n++) d.ex.push({ no: n + 1, d: day(n * 2), c: (n % 2) + 1, br: "Shop 1 - Main", dp: "Accounts", cat: "Rent & Lease", sub: "", v: "VENDOR " + (n + 1), ds: "Monthly expense " + (n + 1), inv: "INV-" + (100 + n), amt: 1000 + n * 137, g: 0.18, md: "Bank Transfer", st: "paid", ap: "" });
  d.inc = [];
  for (let n = 0; n < 8; n++) d.inc.push({ no: n + 1, d: day(n * 3), c: (n % 2) + 1, br: "Shop 1 - Main", party: "CUSTOMER " + (n + 1), ref: "REF-" + (200 + n), src: "Retail Sales", amt: 5000 + n * 733, md: "UPI" });
  d.u = [{ id: 1, u: "demo", r: "super", s: "x", h: "y" }];
  d.nx = 1000; d.ni = 1000;
  return JSON.stringify(d);
}
const DATA = seedData();

/* ------------------------------------------------------------------ */
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };
function serve(root, page, port) {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split("?")[0]);
    if (p === "/") p = "/" + page;
    const f = path.join(root, p);
    if (!f.startsWith(root) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); return res.end("nf"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(f)] || "application/octet-stream" });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise(r => server.listen(port, "127.0.0.1", () => r(server)));
}
const A = { root: path.join(ROOT, "src"), page: "panel.html", port: 4590 };
const B = { root: path.join(ROOT, "public"), page: "index.html", port: 4591 };
const sA = await serve(A.root, A.page, A.port), sB = await serve(B.root, B.page, B.port);
const browser = await puppeteer.launch({ args: [...chromium.args, "--no-sandbox"], executablePath: await chromium.executablePath(), headless: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function settle(page) {
  let last = "", same = 0;
  for (let i = 0; i < 50; i++) {
    const cur = await page.evaluate(() => { const l = document.getElementById("list"); return document.body.querySelectorAll("*").length + ":" + (l ? l.offsetHeight : 0) + ":" + Math.round(document.body.getBoundingClientRect().height); });
    if (cur === last) { if (++same >= 4) return; } else { same = 0; last = cur; }
    await sleep(120);
  }
}
async function quiesce(page) {
  let calm = 0;
  for (let i = 0; i < 40 && calm < 2; i++) {
    const running = await page.evaluate(() => document.getAnimations().filter(a => a.playState === "running").length);
    calm = running === 0 ? calm + 1 : 0;
    await sleep(150);
  }
}
async function snap(cfg, port) {
  const page = await browser.newPage();
  await page.setViewport({ width: 412, height: 915, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.evaluateOnNewDocument((d) => { try { localStorage.setItem("biz_v2", d); sessionStorage.setItem("biz_me", "1"); } catch (e) {} }, DATA);
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded", timeout: 120000 });
  await page.waitForSelector("#nav button", { timeout: 120000 });
  await sleep(800);
  /* The source defers off-screen rows with content-visibility:auto; whether a row
     still remembers its rendered height is timing dependent, so pin every row to
     "rendered" on both sides before comparing. */
  await page.addStyleTag({ content: "#list>.row{content-visibility:visible!important}" });
  await settle(page);
  const collect = (label) => page.evaluate((label) => {
    const out = [];
    const walk = (el, pathStr) => {
      if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "LINK" || el.tagName === "IFRAME") return;
      const cs = getComputedStyle(el);
      const props = [];
      for (let i = 0; i < cs.length; i++) { const p = cs[i]; const v = cs.getPropertyValue(p); if (v !== "" && v !== "initial") props.push(p + ":" + v); }
      const r = el.getBoundingClientRect();
      out.push([pathStr, el.tagName + (el.id ? "#" + el.id : "") + (el.className && typeof el.className === "string" ? (() => { const k = el.className.trim().split(/\s+/).filter(c => !/^has-/.test(c)); return k.length ? "." + k.join(".") : ""; })() : ""), props.join(";"), Math.round(r.width) + "x" + Math.round(r.height), cs.display + "/" + cs.visibility + "/" + cs.opacity]);
      for (let i = 0; i < el.children.length; i++) walk(el.children[i], pathStr + "/" + i);
    };
    walk(document.body, "");
    return { label, rows: out };
  }, label);
  const res = [];
  res.push(await collect("login"));
  await page.evaluate(() => { const lg = document.getElementById("lg"); if (lg) lg.style.display = "none"; });
  await sleep(200);
  for (const t of ["dash", "work", "att", "adv", "aentry", "stm", "fund", "pay", "security"]) {
    await page.evaluate((t) => go(t), t);
    await sleep(150);
    await settle(page);
    await quiesce(page);
    res.push(await collect("tab-" + t));
  }
  await page.evaluate(() => { go("work"); });
  await sleep(300);
  await page.evaluate(() => { const r = document.querySelector("#list .row"); if (r) r.click(); });
  await sleep(200);
  await settle(page);
  res.push(await collect("worker-dialog"));
  for (let i = 0; i < 6; i++) {
    const shown = await page.evaluate(() => { const d = document.getElementById("dlg"); if (!d) return false; if (d.open) d.close(); return getComputedStyle(d).display !== "none"; });
    if (!shown) break;
    await sleep(200);
  }
  await page.evaluate(() => { go("dash"); });
  await sleep(150);
  await settle(page);
  await quiesce(page);
  res.push(await collect("dash-again"));
  await page.close();
  return res;
}

let a, b;
for (let attempt = 0; attempt < 3; attempt++) {
  [a, b] = [await snap(A, A.port), await snap(B, B.port)];
  const bad = a.some((x, i) => x.rows.length !== b[i].rows.length || x.rows.some((r, k) => r[0] !== b[i].rows[k][0] || r[1] !== b[i].rows[k][1]));
  if (!bad) break;
  console.log("DOM shape differed between the two pages (attempt " + attempt + "), retrying");
}
let totalDiff = 0, totalEls = 0;
const propCount = {};
for (let i = 0; i < a.length; i++) {
  const ra = a[i].rows, rb = b[i].rows;
  let diff = 0; const examples = [];
  const n = Math.max(ra.length, rb.length);
  for (let k = 0; k < n; k++) {
    const x = ra[k], y = rb[k];
    if (!x || !y) { diff++; if (examples.length < 40) examples.push({ path: (x || y)[0], only: x ? "A" : "B", tag: (x || y)[1] }); continue; }
    if (x[0] !== y[0] || x[1] !== y[1]) { diff++; if (examples.length < 6) examples.push({ path: x[0], a: x[1], b: y[1] }); continue; }
    if (x[2] !== y[2] || x[3] !== y[3] || x[4] !== y[4]) {
      diff++;
      const pa = new Map(x[2].split(";").map(s => { const i = s.indexOf(":"); return [s.slice(0, i), s.slice(i + 1)]; }));
      const pb = new Map(y[2].split(";").map(s => { const i = s.indexOf(":"); return [s.slice(0, i), s.slice(i + 1)]; }));
      const changed = [];
      for (const [p, v] of pa) if (pb.get(p) !== v) { changed.push(p + ": " + v + " -> " + pb.get(p)); propCount[p] = (propCount[p] || 0) + 1; }
      for (const [p, v] of pb) if (!pa.has(p)) { changed.push(p + ": (none) -> " + v); propCount[p] = (propCount[p] || 0) + 1; }
      if (x[3] !== y[3]) changed.push("size " + x[3] + " -> " + y[3]);
      if (x[4] !== y[4]) changed.push("vis " + x[4] + " -> " + y[4]);
      if (examples.length < 4) examples.push({ path: x[0], tag: x[1], changed: changed.slice(0, 6) });
    }
  }
  totalDiff += diff; totalEls += ra.length;
  console.log(a[i].label.padEnd(16), "elements", String(ra.length).padStart(5), "| B", String(rb.length).padStart(5), "| differing", diff);
  for (const e of examples) console.log("   ", JSON.stringify(e).slice(0, 420));
}
console.log("TOTAL elements", totalEls, "differing", totalDiff);
console.log("changed properties:", Object.entries(propCount).sort((x, y) => y[1] - x[1]).slice(0, 40).map(e => e[0] + "=" + e[1]).join(" "));
await browser.close(); sA.close(); sB.close();
process.exit(totalDiff ? 1 : 0);
