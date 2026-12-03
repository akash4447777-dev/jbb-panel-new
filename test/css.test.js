"use strict";
/**
 * Stylesheet transformation tests (no browser needed).
 *
 * tools/css.js rewrites selectors so the browser matches them faster. These
 * tests pin the three things that must not change: the declarations of every
 * rule, the specificity of every selector, and the set of elements a rule
 * matches (checked structurally here and in a real browser by
 * tools/check-styles.mjs).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const CSS = require("../tools/css.js");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "src", "panel.html"), "utf8");
const BLOCKS = [...SOURCE.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1]);
const S = CSS.specificity;

/** style rules of a stylesheet in source order: { prelude, body, inAt }; keyframe stops are not rules */
function parseRules(css) {
  const out = [], stack = [];
  let segStart = 0;
  for (let p = 0; p < css.length; p++) {
    const c = css[p];
    if (c === "/" && css[p + 1] === "*") { const e = css.indexOf("*/", p + 2); p = e < 0 ? css.length : e + 1; continue; }
    if (c === '"' || c === "'") { p++; while (p < css.length && css[p] !== c) { if (css[p] === "\\") p++; p++; } continue; }
    if (c === "{") {
      const prelude = css.slice(segStart, p).replace(/\/\*[\s\S]*?\*\//g, " ").trim();
      if (prelude.startsWith("@")) {
        const name = /^@([-\w]+)/.exec(prelude)[1].toLowerCase();
        stack.push(name.endsWith("keyframes") ? "keyframes" : "at");
      } else {
        let d = 0, e = p;
        for (; e < css.length; e++) { if (css[e] === "{") d++; else if (css[e] === "}") { d--; if (!d) break; } }
        if (!stack.includes("keyframes")) out.push({ prelude, body: css.slice(p + 1, e), inAt: stack.length > 0 });
        p = e;
      }
      segStart = p + 1;
    } else if (c === "}") { stack.pop(); segStart = p + 1; }
    else if (c === ";" && !stack.length) segStart = p + 1;
  }
  return out;
}
const norm = s => s.replace(/\s+/g, " ").replace(/\s*([,>+~])\s*/g, "$1").trim();
const selectors = rule => CSS.splitTop(rule.prelude).map(norm).filter(Boolean);
/** every alternative an :is() selector stands for, as a set of plain selectors */
function expand(sel) {
  const i = sel.indexOf(":is(");
  if (i < 0) return [sel];
  let depth = 0, j = i + 3;
  for (; j < sel.length; j++) { if (sel[j] === "(") depth++; else if (sel[j] === ")") { depth--; if (!depth) break; } }
  const pre = sel.slice(0, i), post = sel.slice(j + 1);
  const out = new Set();
  for (const arg of CSS.splitTop(sel.slice(i + 4, j)).map(x => x.trim()).filter(Boolean))
    for (const a of expand(arg)) for (const b of expand(pre + a + post)) out.add(b);
  return [...out];
}
/** remove what the rewrite may add and nothing else: the padding and the `html ` step */
const stripPads = s => s.replace(/:not\(:root\)/g, "").replace(/:not\(html\)/g, "").replace(/:not\(#[-\w]+-x\)/g, "").replace(/^html /, "");
const sameSet = (a, b) => a.length === b.length && a.every(x => b.includes(x));
/** a pad behind a pseudo-element would make the selector invalid */
function padAfterPseudo(s) {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (!depth && c === ":" && s[i + 1] === ":") return s.slice(i).includes(":not(");
  }
  return /:(?:before|after|first-line|first-letter):not\(/.test(s);
}

test("specificity() follows the cascade rules", () => {
  assert.deepEqual(S("header h1"), [0, 0, 2]);
  assert.deepEqual(S("html#crm-ui-28 header h1"), [1, 0, 3]);
  assert.deepEqual(S("header h1:not(#crm-ui-28-x):not(html)"), [1, 0, 3]);
  assert.deepEqual(S(".card:not(:root):not(#crm-ui-28-x)"), [1, 2, 0]);
  assert.deepEqual(S("html .dv-headline:not(#crm-ui-28-x):not(html)"), [1, 1, 2]);
  assert.deepEqual(S(":is(h1,h2,.dv-headline,.kpi b)"), [0, 1, 1]);      // most specific argument
  assert.deepEqual(S(":is(header,dialog,.card)"), [0, 1, 0]);
  assert.deepEqual(S(":where(#a.b)"), [0, 0, 0]);
  assert.deepEqual(S("a:hover::before"), [0, 1, 2]);
  assert.deepEqual(S("input[type=checkbox]"), [0, 1, 1]);
  assert.deepEqual(S('line[stroke="#edf1f5"]'), [0, 1, 1]);
  assert.deepEqual(S("details>summary"), [0, 0, 2]);
  assert.deepEqual(S(".g thead tr:nth-child(3) th"), [0, 2, 3]);
  assert.deepEqual(S(".g thead tr:nth-child(3 of .x) th"), [0, 3, 3]);
  assert.deepEqual(S(":not(.a, #b)"), [1, 0, 0]);
  assert.deepEqual(S(":root"), [0, 1, 0]);
  assert.deepEqual(S("details::details-content"), [0, 0, 2]);
  assert.deepEqual(S("::view-transition-old(root)"), [0, 0, 1]);
  assert.deepEqual(S("progress::-webkit-progress-bar"), [0, 0, 2]);
  assert.equal(S(""), null);
  assert.equal(S("::details-contnt"), null);       // not a known pseudo-element
  assert.equal(S("::slotted(.x)"), null);
  assert.equal(S(":lang(hi)"), null);
  assert.equal(S("svg|rect"), null);
  assert.equal(S("0%"), null);
});

test("the scope rewrite keeps every declaration and every specificity", () => {
  let scoped = 0, rootRules = 0, hasRules = 0, untouched = 0, rewritten = 0;
  CSS.resetStats();
  for (const block of BLOCKS) {
    const out = CSS.rewriteCss(block);
    const a = parseRules(block), b = parseRules(out);
    assert.equal(a.length, b.length, "rule count changed");
    for (let i = 0; i < a.length; i++) {
      assert.equal(a[i].body, b[i].body, "declarations changed for " + a[i].prelude.slice(0, 80));
      const sa = selectors(a[i]), sb = selectors(b[i]);
      assert.equal(sa.length, sb.length, "selector count changed for " + a[i].prelude.slice(0, 80));
      for (let k = 0; k < sa.length; k++) {
        const pa = S(sa[k]), pb = S(sb[k]);
        assert.ok(pa && pb, "selector not understood: " + sa[k] + " -> " + sb[k]);
        assert.deepEqual(pb, pa, "specificity changed: " + sa[k] + " -> " + sb[k]);
        const isRoot = /^html#crm-ui-28(?:[.#][-\w]+|\[[^\]]*\])*$/.test(sa[k]);
        if (isRoot) {
          /* a rule whose subject is <html> itself is left exactly as it was */
          assert.equal(sb[k], sa[k]);
          rootRules++;
          continue;
        }
        if (sa[k] === sb[k]) { untouched++; continue; }
        rewritten++;
        if (sa[k].includes("#crm-ui-28")) {
          assert.equal(sb[k].replace(/:not\(#crm-ui-28-x\)/g, "").includes("#crm-ui-28"), false, "ancestor scope left in " + sb[k]);
          scoped++;
        } else assert.equal(sa[k].includes(":has("), true, "selector changed without a scope or :has(): " + sa[k]);
        if (sa[k].includes(":has(")) {
          hasRules++;
          assert.equal(sb[k].includes(":has("), false, ":has() left in " + sb[k]);
          for (const m of sa[k].matchAll(/:has\(([^()]*)\)/g)) {
            const cls = CSS.HAS_CLASS[m[1].replace(/\s+/g, "")];
            assert.ok(sb[k].includes("." + cls), "missing class for :has(" + m[1] + ")");
          }
        }
      }
    }
  }
  assert.ok(scoped > 400, "expected the theme's scoped rules, found " + scoped);
  assert.ok(rootRules > 0 && rootRules < 60, "root rules: " + rootRules);
  assert.ok(hasRules >= 15, ":has() rules: " + hasRules);
  assert.ok(untouched > 500 && rewritten > 400, "untouched " + untouched + ", rewritten " + rewritten);
  assert.equal(CSS.stats.unverified, 0, "selectors that could not be weighed");
  assert.equal(CSS.stats.scopedSelectors, scoped);
  assert.equal(CSS.stats.rootSelectors, rootRules);
});

test("the padding relies on ids and classes that the page never uses", () => {
  const never = new Set([CSS.NEVER_ID.slice(1)]);
  for (const block of BLOCKS) for (const m of CSS.rewriteCss(block).matchAll(/:not\(#([-\w]+)\)/g)) never.add(m[1]);
  assert.ok(never.size >= 5, "expected the padding ids, found " + [...never]);
  for (const id of never) {
    assert.match(id, /-x$/);
    assert.equal(new RegExp("[\"'(#]" + id + "(?![\w-])").test(SOURCE), false, "#" + id + " exists in the page");
  }
  assert.equal(/:not\(html\)|:not\(:root\)|:not\(#/.test(SOURCE), false, "the source already contains padding-like selectors");
  /* only <html> may carry the attributes and classes that stay on the scope compound */
  assert.throws(() => CSS.rewriteCss("html#crm-ui-28[lang=hi] .x{color:red}"), /unexpected attribute/);
  assert.throws(() => CSS.rewriteCss("html#crm-ui-28.dark .x{color:red}"), /unexpected class/);
  assert.throws(() => CSS.rewriteCss("html#crm-ui-28:hover .x{color:red}"), /unexpected pseudo-class/);
  assert.throws(() => CSS.rewriteCss(".x:has(.nope){color:red}"), /unmapped :has\(\)/);
  assert.throws(() => CSS.rewriteCss("html#crm-ui-28 :root .x{color:red}"), /would widen/);
  assert.throws(() => CSS.rewriteCss("html#crm-ui-28 html .x{color:red}"), /would widen/);
  assert.throws(() => CSS.rewriteCss("html#crm-ui-28 .x >{color:red}"), /ends with a combinator/);
  /* a selector that already carries padding is padded only by what is missing */
  assert.equal(CSS.rewriteCss("html#crm-ui-28 .x:not(html){color:red}"), ".x:not(html):not(#crm-ui-28-x):not(html){color:red}");
});

test("the built CSS has the same rules and declarations as the source", () => {
  CSS.resetStats();
  const before = BLOCKS.flatMap(parseRules), after = BLOCKS.map(CSS.rewriteStyleBlock).flatMap(parseRules);
  assert.equal(after.length, before.length);
  for (let i = 0; i < before.length; i++) {
    assert.equal(after[i].body, before[i].body, "declarations changed for " + before[i].prelude.slice(0, 80));
    assert.equal(after[i].inAt, before[i].inAt);
  }
  const css = BLOCKS.map(CSS.rewriteStyleBlock).join("\n");
  assert.equal(/:has\(/.test(css), false);
  assert.equal(/html#crm-ui-28(?:[.#][-\w]+|\[[^\]]*\])*\s+[^\s,{>+~]/.test(css), false, "a descendant scope survived");
  assert.ok(CSS.stats.scopedSelectors > 400);
  assert.ok(CSS.stats.distributedRules > 100, "distributed rules: " + CSS.stats.distributedRules);
  assert.ok(CSS.stats.keptIsRules < 20, "rules left as :is(): " + CSS.stats.keptIsRules);
});

test("expanding :is() keeps specificity, arguments and nothing else", () => {
  let expanded = 0, residuals = 0, refused = 0;
  for (const block of BLOCKS) {
    const pre = CSS.rewriteCss(block);
    const out = CSS.distributeIs(pre).css;
    const a = parseRules(pre), b = parseRules(out);
    assert.equal(a.length, b.length);
    for (let i = 0; i < a.length; i++) {
      assert.equal(a[i].body, b[i].body, "declarations changed for " + a[i].prelude.slice(0, 80));
      for (const s0 of selectors(a[i])) {
        if (!s0.includes(":is(")) continue;
        const outs = CSS.distributeSelector(s0).map(norm);
        const sp0 = S(s0), want = expand(stripPads(s0));
        assert.ok(sp0, "selector not understood: " + s0);
        const got = new Set();
        for (const t of outs) {
          assert.deepEqual(S(t), sp0, "specificity changed: " + s0 + " -> " + t);
          const plain = expand(stripPads(t));
          for (const x of plain) { assert.ok(want.includes(x), "matches something new: " + s0 + " -> " + t); got.add(x); }
          assert.equal(padAfterPseudo(t), false, "padding behind a pseudo-element: " + t);
        }
        assert.ok(sameSet([...got], want), "an alternative was lost: " + s0 + " -> " + outs.join(","));
        if (outs.length > 1 || outs[0] !== s0) expanded++;
        if (outs.some(t => t.includes(":is("))) residuals++; else refused++;
      }
    }
  }
  assert.ok(expanded > 100, "expanded selectors: " + expanded);
  assert.ok(residuals > 0 && residuals < 60, "selectors that keep an :is(): " + residuals);
  assert.ok(refused > 0, "fully expanded selectors: " + refused);
});

test("distribution refuses what it cannot prove", () => {
  const P = ":not(#crm-ui-28-x):not(html)";
  /* an id inside :is() cannot be padded */
  assert.deepEqual(CSS.distributeSelector(":is(.dv-button.primary,#ax-generate-all)" + P), ["#ax-generate-all" + P, ":is(.dv-button.primary,#ax-generate-all)" + P]);
  /* a type selector in a group whose most specific argument has none */
  assert.deepEqual(CSS.distributeSelector(":is(header,dialog,.lgc)" + P), [".lgc" + P, ":is(header,dialog,.lgc)" + P]);
  /* nothing may follow a pseudo-element: that argument stays inside the forgiving :is() */
  assert.deepEqual(CSS.distributeSelector(":is(dialog,details::details-content)" + P), ["html dialog" + P, ":is(details::details-content)" + P]);
  /* a rule whose subject could be <html> is never touched */
  assert.deepEqual(CSS.distributeSelector("html#crm-ui-28:is(.a,.b)"), ["html#crm-ui-28:is(.a,.b)"]);
  /* exact cases */
  assert.deepEqual(CSS.distributeSelector(":is(.dv22,.dv22-head)" + P), [".dv22" + P, ".dv22-head" + P]);
  assert.deepEqual(CSS.distributeSelector(":is(h1,.dv-headline,.kpi b)" + P), [
    "h1:not(:root)" + P,
    "html .dv-headline" + P,
    ".kpi b" + P
  ]);
  assert.deepEqual(CSS.distributeSelector(":is(#dlg,#dlg2)>:is(b.up,b:first-child,h2)" + P), [
    "#dlg>b.up" + P, "#dlg>b:first-child" + P, "#dlg>h2:not(:root)" + P,
    "#dlg2>b.up" + P, "#dlg2>b:first-child" + P, "#dlg2>h2:not(:root)" + P
  ]);
});

test("rewriteStyles() only touches <style> blocks and is repeatable", () => {
  const withoutStyles = html => html.replace(/<style[^>]*>[\s\S]*?<\/style>/g, "");
  CSS.resetStats();
  const out = CSS.rewriteStyles(SOURCE);
  const first = { ...CSS.stats };
  assert.equal(withoutStyles(out), withoutStyles(SOURCE));
  assert.equal(/:has\(/.test(withoutStyles(out).replace(/<script[\s\S]*?<\/script>/g, "")), false);
  CSS.resetStats();
  assert.equal(CSS.rewriteStyles(SOURCE), out);
  assert.deepEqual({ ...CSS.stats }, first);
  assert.equal(first.unverified, 0);
  assert.throws(() => CSS.rewriteStyles("<p>no styles</p>"), /no <style> block/);
});
