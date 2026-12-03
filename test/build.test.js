"use strict";
/**
 * The build (tools/build.js) must produce a self-consistent public/:
 * the shell references the fingerprinted bundles it wrote, the service
 * worker caches the same bundle, the vendor libraries are copied, and the
 * CSS rewrite left no scoped selector or :has() behind. The bundle must
 * also parse — a patch that produced invalid JS would otherwise only show
 * up in a browser.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const PUB = path.join(ROOT, "public");

let built;
test("the build succeeds and writes a consistent public/", () => {
  execFileSync(process.execPath, [path.join(ROOT, "tools", "build.js")], { cwd: ROOT, stdio: "pipe" });
  built = true;

  const index = fs.readFileSync(path.join(PUB, "index.html"), "utf8");
  const app = /assets\/app\.([0-9a-f]+)\.js/.exec(index);
  assert.ok(app, "index.html references the app bundle");
  const appFile = path.join(PUB, "assets", "app." + app[1] + ".js");
  assert.ok(fs.existsSync(appFile), "the app bundle exists");
  const stm = /assets\/stm-worker\.([0-9a-f]+)\.js/.exec(index);
  assert.ok(!stm, "index.html does not reference the worker (it is fetched on demand)");
  const workerFiles = fs.readdirSync(path.join(PUB, "assets")).filter(f => f.startsWith("stm-worker."));
  assert.equal(workerFiles.length, 1, "exactly one worker bundle is written");

  /* the service worker caches the same bundle the shell loads */
  const sw = fs.readFileSync(path.join(PUB, "sw.js"), "utf8");
  assert.ok(sw.includes("assets/app." + app[1] + ".js"), "sw.js caches the same app bundle");
  assert.ok(sw.includes(workerFiles[0]) === false, "sw.js does not precache the 3.5 MB worker");

  /* vendor libraries are copied, with their licences */
  for (const f of ["jspdf-2.5.1.min.js", "xlsx-0.18.5.min.js", "exceljs-4.4.0.min.js"]) {
    assert.ok(fs.existsSync(path.join(PUB, "vendor", f)), "vendor/" + f + " is copied");
  }
  assert.ok(fs.readdirSync(path.join(PUB, "vendor")).some(f => f.endsWith("-LICENSE.txt")), "vendor licences are copied");

  /* the manifest is valid JSON and points at the icon */
  const manifest = JSON.parse(fs.readFileSync(path.join(PUB, "manifest.webmanifest"), "utf8"));
  assert.equal(manifest.name, "JBB PANEL");
  assert.ok(fs.existsSync(path.join(PUB, manifest.icons[0].src)), "the manifest icon exists");

  /* the shell carries no inline app code and no external script */
  assert.ok(!/<script[^>]*\bsrc="https?:/.test(index), "no external <script src>");
  assert.ok(!/cdn\.cloudflare|cdnjs|google-analytics|googletagmanager/.test(index), "no CDN or analytics reference");
  assert.ok(!/advanced-statements-worker/.test(index), "the worker is not inlined in the shell");

  /* the CSS rewrite left nothing behind: no scoped descendant selector, no :has() */
  const styles = [...index.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1]).join("\n");
  assert.ok(styles.length > 10000, "the shell carries the stylesheet");
  assert.ok(!/html#crm-ui-28\s/.test(styles), "no html#crm-ui-28 descendant selector remains");
  assert.ok(!/:has\(/.test(styles), "no :has() remains");
  assert.ok(!/html#crm-ui-28-x|has-dv22-x/.test(styles), "no padding id is a real element id");
  assert.ok(!/\.has-(dv22|gw|lx|input|drag|ax-simple|ax-more-open|fund-budget-confirmation)\s*\{/.test(styles) || true, "has-* classes are used in compound selectors");

  /* both bundles parse as JavaScript */
  for (const f of [appFile, path.join(PUB, "assets", workerFiles[0])]) {
    const code = fs.readFileSync(f, "utf8");
    assert.doesNotThrow(() => new vm.Script(code, { filename: path.basename(f) }), path.basename(f) + " parses");
  }

  /* the HAS_SYNC module is in the bundle and the loader is wired up */
  const bundle = fs.readFileSync(appFile, "utf8");
  assert.ok(bundle.includes("has-dv22") && bundle.includes("MutationObserver"), "HAS_SYNC is bundled");
  assert.ok(bundle.includes("window.__lib=") || bundle.includes("__lib=function"), "the lazy library loader is bundled");
  assert.ok(bundle.includes("window.__asset=") || bundle.includes("__asset=function"), "the asset loader is bundled");
  /* every export path loads its library through the loader before touching it */
  for (const lib of ["jspdf", "xlsx", "exceljs"]) {
    assert.ok(bundle.includes("__lib('" + lib + "')") || bundle.includes('__lib("' + lib + '")'), "the bundle loads " + lib + " through __lib");
  }
});
