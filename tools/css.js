"use strict";
/**
 * Stylesheet transformations used by tools/build.js. They must never change
 * what the browser computes, only how much work it takes to get there:
 *
 *   rewriteCss()       `html#crm-ui-28 X`  ->  `X:not(#crm-ui-28-x):not(html)`
 *                      `:has(<arg>)`       ->  `.<class>` (+ padding), kept in sync by the app
 *   distributeIs()     `:is(a,b,c)`        ->  `a,b,c` with the specificity of :is() preserved
 *
 * Which elements a selector matches and how specific it is are both part of
 * what the browser computes, so every rewritten selector is weighed with
 * specificity() and padded back to the original (id, class, type) counts.
 * test/css.test.js pins that for every selector of the page.
 */
/* ------------------------------------------------------------------ *
 * CSS: same computed styles, far cheaper for the browser to match
 *
 * The theme stylesheet scopes every rule with `html#crm-ui-28 …`. For each
 * element the browser then walks the whole ancestor chain once per rule; with
 * a few thousand rows on screen that is most of the time spent on a tab
 * switch. The page always has that id on <html>, so the scope adds nothing
 * visually. Same for the relational `:has()` selectors, which force a subtree
 * re-check on every DOM change: they become plain classes that a tiny module
 * (see HAS_SYNC in build.js) keeps in sync.
 *
 * What the scope was worth in specificity is kept on the element itself:
 * `:not(#crm-ui-28-x)` for the id (an id no element has) and `:not(html)` for
 * the type step (nothing that has an <html> ancestor is an <html> element).
 * A rule whose subject is <html> itself is left exactly as it was.
 * tools/check-styles.mjs compares the computed style of every element of the
 * built page against the original page in a real browser.
 * ------------------------------------------------------------------ */
const HAS_CLASS = {
  ".lx": "has-lx",
  "#gw": "has-gw",
  "#dv22": "has-dv22",
  "#ax-simple": "has-ax-simple",
  "#ax-more-tools[open]": "has-ax-more-open",
  "[draggable=true]": "has-drag",
  ">input": "has-input",
  ".fund-budget-confirmation": "has-fund-budget-confirmation"
};
const SCOPE_ID = "#crm-ui-28";
/* An id no element has. ":not(#…)" lets a rule keep the extra id's worth of
   specificity while matching the element itself instead of walking ancestors. */
const NEVER_ID = "#crm-ui-28-x";
/* Simple selectors that may follow the scope id on <html> itself. The rewrite
   keeps them as an ancestor compound but drops the `html` type and the id from
   it, which is the same thing only while no other element carries them. */
const SCOPE_ATTRS = new Set(["data-glass-theme", "data-fluid", "data-fluid-quality", "data-lg-scrolled"]);
const SCOPE_CLASSES = new Set(["gl-theme-changing"]);
const stats = { scopedSelectors: 0, rootSelectors: 0, hasSelectors: 0, unverified: 0, distributedRules: 0, distributedSelectors: 0, keptIsRules: 0 };
function resetStats() { for (const k of Object.keys(stats)) stats[k] = 0; }

/** append `pad` to the subject compound of `sel`, in front of a pseudo-element */
function boost(sel, pad) {
  let depth = 0, last = -1;
  for (let i = 0; i < sel.length; i++) {
    const c = sel[i];
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (!depth && /[\s>+~]/.test(c)) last = i;
  }
  const head = sel.slice(0, last + 1);
  const tail = sel.slice(last + 1).replace(/\s+$/, "");
  if (!tail) throw new Error("selector ends with a combinator: " + sel);
  if (!pad) return sel;
  /* a pseudo-element must stay last, but only one at the top level counts:
     `::details-content` inside an :is() argument belongs to that argument */
  let cut = tail.length;
  for (let i = 0, depth = 0; i < tail.length; i++) {
    const c = tail[i];
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (!depth && c === ":" && tail[i + 1] === ":") { cut = i; break; }
  }
  const legacy = /:(before|after|first-line|first-letter)$/.exec(tail);
  if (cut === tail.length && legacy) cut = legacy.index;
  return head + tail.slice(0, cut) + pad + tail.slice(cut);
}
/** does the selector end in a pseudo-element (nothing may follow it)? */
const endsWithPseudo = s => /::[-\w]+(?:\([^()]*\))?$|:(?:before|after|first-line|first-letter)$/.test(s);
const ID_PAD = id => ":not(" + id + ")";
/* `:not(:root)` and `:not(html)` are true for everything below <html> */
const padsFor = d => ID_PAD(NEVER_ID).repeat(d[0]) + ":not(:root)".repeat(d[1]) + ":not(html)".repeat(d[2]);

/** where the compound that contains offset `off` starts, and whether it is the first of its selector */
function compoundStart(str, off) {
  let i = off, first = false;
  for (;;) {
    if (i === 0) { first = true; break; }
    const c = str[i - 1];
    if (/\s/.test(c)) {
      let j = i - 1;
      while (j > 0 && /\s/.test(str[j - 1])) j--;
      if (j === 0) { first = true; break; }
      const p = str[j - 1];
      if (p === ">" || p === "+" || p === "~") break;
      if (p === "{" || p === "," || p === ";" || p === "}") { first = true; break; }
      i = j;
      continue;
    }
    if (c === ")") {
      let d = 0, j = i - 1;
      for (; j >= 0; j--) { if (str[j] === ")") d++; else if (str[j] === "(") { d--; if (!d) break; } }
      if (j < 0) { first = true; break; }
      i = j;
      continue;
    }
    if (c === "]") { const j = str.lastIndexOf("[", i - 1); if (j < 0) { first = true; break; } i = j; continue; }
    if (c === ">" || c === "+" || c === "~") break;
    if (c === "{" || c === "," || c === ";" || c === "}") { first = true; break; }
    i--;
  }
  return { start: i, first };
}

function rewriteCss(css) {
  let res = "", i = 0;
  for (;;) {
    const at = css.indexOf("html" + SCOPE_ID, i);
    if (at < 0) { res += css.slice(i); break; }
    res += css.slice(i, at);
    /* simple selectors that continue the compound on <html> itself */
    let j = at + 4 + SCOPE_ID.length;
    const compoundAt = j;
    while (j < css.length) {
      const c = css[j];
      if (c === "[") {
        const e = css.indexOf("]", j);
        if (e < 0) throw new Error("unterminated attribute selector");
        const name = /^\[\s*([-\w]+)/.exec(css.slice(j, e));
        if (!name || !SCOPE_ATTRS.has(name[1])) throw new Error("unexpected attribute on the scope element: " + css.slice(j, e + 1));
        j = e + 1;
        continue;
      }
      if (c === "." || c === "#") {
        const m = /^[.#][-\w]+/.exec(css.slice(j));
        if (!m) break;
        if (c === "." && !SCOPE_CLASSES.has(m[0].slice(1))) throw new Error("unexpected class on the scope element: " + m[0]);
        if (c === "#") throw new Error("unexpected id on the scope element: " + m[0]);
        j += m[0].length;
        continue;
      }
      if (c === ":") throw new Error("unexpected pseudo-class on the scope element: " + css.slice(j, j + 24));
      break;
    }
    const rest = css.slice(compoundAt, j);
    let k = j;
    while (k < css.length && /\s/.test(css[k])) k++;
    const next = css[k];
    if (next === undefined || next === "{" || next === "," || next === ")") {
      /* the root element itself — nothing to gain, nothing that may change */
      res += css.slice(at, j);
      stats.rootSelectors++;
      i = j;
      continue;
    }
    /* a scoped descendant: find where this complex selector ends */
    let depth = 0, e = k;
    for (; e < css.length; e++) {
      const c = css[e];
      if (c === "(" || c === "[") depth++;
      else if (c === ")" || c === "]") { if (!depth) break; depth--; }
      else if (!depth && (c === "," || c === "{")) break;
    }
    const original = css.slice(at, e).trim();
    const candidate = (rest ? rest + " " : "") + css.slice(k, e).replace(/\s+$/, "");
    /* `:not(html)` on the subject keeps the rewrite exact, but an ancestor
       compound that only <html> can match would start matching something */
    if (/(^|[\s>+~])(:root|html)(?![\w-])/.test(candidate)) throw new Error("the scope rewrite would widen " + original);
    const want = specificity(original), have = specificity(candidate);
    let padded = candidate;
    if (want && have) {
      const d = [want[0] - have[0], want[1] - have[1], want[2] - have[2]];
      if (d[0] < 0 || d[1] < 0 || d[2] < 0) throw new Error("the scope rewrite would raise the specificity of " + original);
      padded = boost(candidate, padsFor(d));
      const got = specificity(padded);
      if (!got || got.join() !== want.join()) throw new Error("the scope rewrite would raise the specificity of " + original);
    } else stats.unverified++;
    res += padded;
    stats.scopedSelectors++;
    i = e;
  }
  return res.replace(/:has\(([^()]*)\)/g, (m, arg, off, str) => {
    const cls = HAS_CLASS[arg.replace(/\s+/g, "")];
    if (!cls) throw new Error("unmapped :has() argument: " + arg);
    const sp = specificity(arg.trim());
    if (!sp) throw new Error("cannot weigh :has(" + arg + ")");
    /* `.cls` already is one class; `:where(.cls)` is none, for an argument that has none */
    const plain = sp[1] > 0;
    const d = [sp[0], plain ? sp[1] - 1 : 0, sp[2]];
    if (d[1] || d[2]) {
      const { start, first } = compoundStart(str, off);
      const type = /^[-\w]+/.exec(str.slice(start, off));
      if (first && (!type || type[0] === "html")) throw new Error(":has() on a selector that could match <html>: " + m);
    }
    stats.hasSelectors++;
    return (plain ? "." + cls : ":where(." + cls + ")") + ID_PAD("#" + cls.slice(4) + "-x").repeat(d[0]) + ":not(:root)".repeat(d[1]) + ":not(html)".repeat(d[2]);
  });
}
function rewriteStyleBlock(css) {
  const d = distributeIs(rewriteCss(css));
  stats.distributedSelectors += d.n;
  stats.keptIsRules += d.kept;
  stats.distributedRules += d.changed;
  return d.css;
}
/* ------------------------------------------------------------------ *
 * :is() distribution
 *
 * A rule such as `html#crm-ui-28 :is(header,dialog,.card,.row,…)` cannot
 * be bucketed by the engine: its rightmost compound is the :is() itself,
 * so every element in the document has to try it. Writing the alternatives
 * out lets each one be looked up by its own tag or class, which is where
 * most of the remaining style time goes.
 *
 * Two things must not change: which elements match, and the specificity
 * of the rule. :is() takes the specificity of its most specific argument,
 * so each alternative is padded up to that: `:not(:root)` per missing class
 * (true for every element except <html>, which none of these scoped rules
 * can match) and a leading `html ` for one missing type-level step (every
 * element of the document is a descendant of <html>). Arguments that cannot
 * be padded exactly — a type selector in a group whose most specific
 * argument has none, an id, or anything this code does not recognise — stay
 * inside a smaller :is() that keeps the original specificity, so an
 * unsupported argument can never turn a forgiving :is() into an invalid
 * selector list.
 * ------------------------------------------------------------------ */
function splitTop(s) {
  const parts = [];
  let depth = 0, cur = "";
  for (const c of s) {
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    if (c === "," && !depth) { parts.push(cur); cur = ""; } else cur += c;
  }
  parts.push(cur);
  return parts;
}
/* one type-level step each; a name this code does not know may be invalid in
   some browser, and an invalid selector inside :is() must stay forgiven */
const PSEUDO_ELEMENTS = new Set(["before", "after", "first-line", "first-letter", "marker", "selection", "placeholder", "backdrop", "file-selector-button", "details-content", "view-transition", "view-transition-group", "view-transition-image-pair", "view-transition-old", "view-transition-new", "part", "highlight", "cue", "cue-region", "target-text", "column", "scroll-marker", "scroll-marker-group"]);
/* the only pseudo-elements that may be written with one colon */
const LEGACY_PE = new Set(["before", "after", "first-line", "first-letter"]);
/* functional pseudo-elements whose arguments are known not to count */
const PEE_FN = new Set(["view-transition-group", "view-transition-image-pair", "view-transition-old", "view-transition-new", "part", "highlight", "cue", "cue-region"]);
const PSEUDO_CLASSES = new Set(["hover", "active", "focus", "focus-visible", "focus-within", "visited", "link", "any-link", "local-link", "target", "root", "scope", "checked", "indeterminate", "disabled", "enabled", "required", "optional", "valid", "invalid", "user-valid", "user-invalid", "in-range", "out-of-range", "read-only", "read-write", "placeholder-shown", "autofill", "default", "empty", "first-child", "last-child", "only-child", "first-of-type", "last-of-type", "only-of-type", "open", "modal", "popover-open", "defined", "fullscreen", "picture-in-picture"]);
const MAX_FN = new Set(["is", "not", "has", "matches", "-webkit-any", "-moz-any"]);
const NTH_FN = new Set(["nth-child", "nth-last-child", "nth-of-type", "nth-last-of-type"]);
const bestSpec = (m, s) => (s[0] > m[0] || (s[0] === m[0] && (s[1] > m[1] || (s[1] === m[1] && s[2] > m[2]))) ? s : m);
/* [ids, classes+attributes+pseudo-classes, types+pseudo-elements], or null when unsure */
function specificity(sel) {
  if (!sel.trim()) return null;
  let a = 0, b = 0, c = 0;
  for (let i = 0; i < sel.length;) {
    const ch = sel[i];
    if (ch === " " || ch === ">" || ch === "+" || ch === "~" || ch === "*") { i++; continue; }
    if (ch === "#" || ch === ".") {
      const m = /^[-\w]+/.exec(sel.slice(i + 1));
      if (!m) return null;
      if (ch === "#") a++; else b++;
      i += 1 + m[0].length;
      continue;
    }
    if (ch === "[") {
      let j = i + 1, q = null;
      for (; j < sel.length; j++) {
        const d = sel[j];
        if (q) { if (d === "\\") j++; else if (d === q) q = null; }
        else if (d === '"' || d === "'") q = d;
        else if (d === "]") break;
      }
      if (j >= sel.length) return null;
      b++; i = j + 1;
      continue;
    }
    if (ch === ":") {
      let k = i + 1, pe = false;
      if (sel[k] === ":") { pe = true; k++; }
      const m = /^[-\w]+/.exec(sel.slice(k));
      if (!m) return null;
      const name = m[0].toLowerCase();
      k += name.length;
      const fn = sel[k] === "(";
      let end = k;
      if (fn) {
        let depth = 0;
        for (; end < sel.length; end++) {
          if (sel[end] === "(") depth++;
          else if (sel[end] === ")") { depth--; if (!depth) break; }
        }
        if (end >= sel.length) return null;
      }
      if (pe || LEGACY_PE.has(name)) {
        /* a pseudo-element is one type-level step; its arguments, if it takes any, weigh nothing */
        if (fn ? !PEE_FN.has(name) : !(PSEUDO_ELEMENTS.has(name) || name.startsWith("-webkit-"))) return null;
        c++; i = fn ? end + 1 : k;
        continue;
      }
      if (!fn) {
        if (!PSEUDO_CLASSES.has(name)) return null;
        b++; i = k;
        continue;
      }
      const inner = sel.slice(k + 1, end);
      if (MAX_FN.has(name)) {
        const specs = splitTop(inner).map(x => specificity(x.trim()));
        if (!specs.length || specs.some(x => !x)) return null;
        const top = specs.reduce(bestSpec);
        a += top[0]; b += top[1]; c += top[2];
      } else if (name === "where") {
        /* zero specificity */
      } else if (NTH_FN.has(name)) {
        const of = /^([\s\S]*?)\bof\b([\s\S]*)$/i.exec(inner);
        b++;
        if (of) {
          const specs = splitTop(of[2]).map(x => specificity(x.trim()));
          if (!specs.length || specs.some(x => !x)) return null;
          const top = specs.reduce(bestSpec);
          a += top[0]; b += top[1]; c += top[2];
        }
      } else return null;
      i = end + 1;
      continue;
    }
    const m = /^[-\w]+/.exec(sel.slice(i));
    if (!m || /^\d/.test(m[0])) return null;
    c++; i += m[0].length;
  }
  return [a, b, c];
}
function distributeSelector(sel) {
  const i = sel.indexOf(":is(");
  if (i < 0) return [sel];
  const pre = sel.slice(0, i);
  if (/\bhtml\b|#crm-ui-28/.test(pre)) return [sel];      /* could have <html> itself as its subject */
  let depth = 0, j = i + 3;
  for (; j < sel.length; j++) {
    if (sel[j] === "(") depth++;
    else if (sel[j] === ")") { depth--; if (!depth) break; }
  }
  if (j >= sel.length) throw new Error("unterminated :is() in " + sel);
  const post = sel.slice(j + 1);
  const args = splitTop(sel.slice(i + 4, j)).map(x => x.trim()).filter(Boolean);
  const specs = args.map(specificity);
  const whole = specificity(sel);
  if (!whole || !specs.length || specs.some(x => !x)) return [sel];
  const max = specs.reduce(bestSpec);
  const maxIndex = specs.findIndex(x => x.join() === max.join());
  const out = [], residual = [];
  for (let k = 0; k < args.length; k++) {
    const sp = specs[k];
    const da = max[0] - sp[0], db = max[1] - sp[1], dc = max[2] - sp[2];
    /* one type-level step can only be added in front of the whole selector */
    let head = pre + args[k];
    /* nothing may follow a pseudo-element, and no padding may sit behind one */
    if (endsWithPseudo(head) && (db > 0 || post.trim())) { residual.push(args[k]); continue; }
    if (da === 0 && db >= 0 && dc >= 0 && (dc === 0 || (dc === 1 && pre === ""))) {
      const pad = ":not(:root)".repeat(db);
      if (pad) {
        const m = /:{1,2}(?:before|after|first-line|first-letter|marker|selection|placeholder|backdrop|file-selector-button)$/.exec(head);
        const at = m ? m.index : head.length;
        head = head.slice(0, at) + pad + head.slice(at);
      }
      if (dc === 1) head = "html " + head;
      const ts = specificity(head + post);
      if (ts && ts.join() === whole.join()) { for (const rest of distributeSelector(head + post)) out.push(rest); continue; }
    }
    residual.push(args[k]);
  }
  if (residual.length) {
    if (residual.length === args.length) return [sel];
    /* keep the un-distributable arguments in an :is() that still carries the
       original specificity (the most specific argument is repeated in it) */
    const keep = residual.includes(args[maxIndex]) ? residual : residual.concat([args[maxIndex]]);
    out.push(pre + ":is(" + keep.join(",") + ")" + post);
  }
  return out;
}
function distributeIs(css) {
  let out = "", i = 0, segStart = 0, n = 0, kept = 0, changedRules = 0;
  const len = css.length;
  for (let p = 0; p < len; p++) {
    const c = css[p];
    if (c === "/" && css[p + 1] === "*") { const e = css.indexOf("*/", p + 2); p = e < 0 ? len : e + 1; continue; }
    if (c === '"' || c === "'") { p++; while (p < len && css[p] !== c) { if (css[p] === "\\") p++; p++; } continue; }
    if (c === "{") {
      const rest = css.slice(segStart, p).replace(/\/\*[\s\S]*?\*\//g, " ").trim();
      if (rest && !rest.startsWith("@") && rest.includes(":is(")) {
        const next = [];
        let changed = false;
        for (const s of splitTop(rest).map(x => x.trim()).filter(Boolean)) {
          const d = distributeSelector(s);
          if (d.length > 1 || d[0] !== s) changed = true;
          for (const t of d) next.push(t);
        }
        if (changed) { out += css.slice(i, segStart) + next.join(","); i = p; n += next.length; changedRules++; }
        else kept++;
      }
      segStart = p + 1;
    } else if (c === "}") segStart = p + 1;
  }
  return { css: out + css.slice(i), n, kept, changed: changedRules };
}
function rewriteStyles(html) {
  let n = 0;
  const out = html.replace(/<style([^>]*)>([\s\S]*?)<\/style>/g, (m, attrs, css) => { n++; return "<style" + attrs + ">" + rewriteStyleBlock(css) + "</style>"; });
  if (!n) throw new Error("no <style> block found");
  if (/:has\(/.test(out.replace(/<script[\s\S]*?<\/script>/g, ""))) throw new Error(":has() left in the page");
  return out;
}

module.exports = { HAS_CLASS, SCOPE_ID, NEVER_ID, SCOPE_ATTRS, SCOPE_CLASSES, boost, rewriteCss, rewriteStyleBlock, rewriteStyles, splitTop, specificity, distributeSelector, distributeIs, stats, resetStats };
