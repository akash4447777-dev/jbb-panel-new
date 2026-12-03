"use strict";
/**
 * JBB PANEL — server
 *
 * Same data and same API as the original panel (Supabase table `kv` + the
 * hash-chained `crm_audit` ledger), tuned for speed:
 *
 *   • static files are served gzip/brotli-compressed, with ETag and immutable
 *     caching for fingerprinted assets
 *   • the dataset and the user list are kept in memory as short-lived,
 *     consistent snapshots (row + its signed audit seal together), so opening
 *     a screen or polling for changes never re-downloads ~350 KB from the DB
 *   • writes always go through the audited `crm_secure_commit` RPC, exactly as
 *     before — nothing is ever written without an audit entry
 *
 * Environment (same names as the old deployment, so values can be copied over):
 *   SUPABASE_URL, SUPABASE_KEY      service-role key. Without them the server
 *                                   runs in local/demo mode on ./data/store.json
 *   AUTH_SECRET                     32+ random characters (signs login tokens)
 *   AUDIT_SIGNING_KEY               32+ random characters (signs audit entries)
 *   OWNER                           Gmail/mobile allowed to create the first account
 *   PORT, HOST, PUBLIC_URL, API_KEY optional
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");

const E = process.env;
const PORT = Number(E.PORT || 3000);
const HOST = E.HOST || "0.0.0.0";
const ROOT = __dirname;
const PUB = path.join(ROOT, "public");
const FD = path.join(ROOT, "files");
const DATA_DIR = E.DATA_DIR || path.join(ROOT, "data");
const SU = (E.SUPABASE_URL || "").replace(/\/$/, "");
const SK = E.SUPABASE_KEY || "";
const HAS_DB = !!(SU && SK) && E.STORE_MODE !== "file";
const OWNER = String(E.OWNER || "").trim().toLowerCase();
const API_KEY = E.API_KEY || "";
const BASE = (E.PUBLIC_URL || "").replace(/\/$/, "");
const SNAP_TTL_MS = Number(E.SNAP_TTL_MS || 1500);
const USERS_TTL_MS = Number(E.USERS_TTL_MS || 3000);
const MAX_BODY = 40e6;

const SC = require("./server/security-core.cjs");

/* ------------------------------------------------------------------ *
 * secrets: required with Supabase, auto-generated for local/demo mode
 * ------------------------------------------------------------------ */
function localSecret(name) {
  if (E[name] && E[name].length >= 32) return E[name];
  if (HAS_DB) return E[name] || "";
  const file = path.join(DATA_DIR, name.toLowerCase() + ".key");
  try {
    const v = fs.readFileSync(file, "utf8").trim();
    if (v.length >= 32) return v;
  } catch (e) {}
  const v = crypto.randomBytes(32).toString("hex");
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, v, { mode: 0o600 });
  } catch (e) {
    console.warn("[boot] could not persist " + name + ":", e.message);
  }
  return v;
}
const SECRET = localSecret("AUTH_SECRET");
const AUDIT_KEY = localSecret("AUDIT_SIGNING_KEY");

/* ------------------------------------------------------------------ *
 * storage
 * ------------------------------------------------------------------ */
const dbh = () => {
  const h = { apikey: SK, "Content-Type": "application/json" };
  if (SK.startsWith("eyJ")) h.Authorization = "Bearer " + SK;
  return h;
};

const { demoSeed } = require("./server/demo-seed.cjs");

function makeFileStore() {
  const FILE = path.join(DATA_DIR, "store.json");
  const SEED = path.join(DATA_DIR, "demo-seed.json");
  let doc = null;
  const load = () => {
    if (doc) return doc;
    try {
      doc = JSON.parse(fs.readFileSync(FILE, "utf8"));
    } catch (e) {
      doc = { kv: {}, audit: [], head: "" };
    }
    return doc;
  };
  const save = () => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(doc));
    fs.renameSync(tmp, FILE);
  };
  /* first boot: create the dataset + the signed baseline the panel expects */
  const seed = () => {
    const d = load();
    if (d.kv.data) return;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(SEED, "utf8"));
    } catch (e) {
      data = demoSeed();
    }
    const put = (key, value, action) => {
      const stateText = SC.canonical(value);
      const event = {
        id: crypto.randomUUID(), stream: key, at: new Date().toISOString(),
        actor: { id: "system", name: "Local demo seed", role: "super" }, action, changes: [],
        stateHash: SC.hash(stateText), previousHead: d.head || ""
      };
      const eventText = SC.canonical(event);
      const mac = SC.mac(eventText, AUDIT_KEY);
      const hash = SC.hash((d.head || "") + "\n" + eventText + "\n" + mac);
      d.kv[key] = { ver: 1, value: JSON.parse(stateText) };
      d.audit.push({ seq: d.audit.length + 1, stream: key, recorded_at: new Date().toISOString(), event_text: eventText, event_mac: mac, prev_hash: d.head || "", hash });
      d.head = hash;
    };
    put("data", { __crmEnvelope: 1, data, security: { thresholds: {}, approvals: [] } }, "local-seed");
    put("users", { list: [] }, "local-seed");
    save();
    console.log("[store] file mode: seeded demo data (" + (data.w || []).length + " workers, " + (data.adv || []).length + " advances)");
  };
  const pick = (row, cols) => {
    const out = {};
    for (const c of String(cols || "").split(",")) if (c && c in row) out[c] = row[c];
    return out;
  };
  const dbGet = async (key, cols) => {
    const row = load().kv[key];
    return row ? pick(row, cols) : null;
  };
  const json = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o) });
  /* a tiny stand-in for the handful of PostgREST calls the panel makes */
  const fetcher = async (url, opt = {}) => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/rest\/v1\//, "");
    const q = u.searchParams;
    const method = String(opt.method || "GET").toUpperCase();
    const d = load();
    if (p === "kv" && method === "GET") {
      const row = d.kv[q.get("key").replace(/^eq\./, "")];
      return json(row ? [pick(row, q.get("select"))] : []);
    }
    if (p === "crm_audit_head") return json([{ hash: d.head || "" }]);
    if (p === "crm_audit" && method === "GET") {
      let rows = d.audit.slice();
      if (q.get("stream")) rows = rows.filter(r => r.stream === q.get("stream").replace(/^eq\./, ""));
      if (q.get("seq")) {
        const m = /^(lt|gt|eq)\.(\d+)$/.exec(q.get("seq"));
        const n = m ? +m[2] : NaN;
        rows = m ? rows.filter(r => (m[1] === "lt" ? r.seq < n : m[1] === "gt" ? r.seq > n : r.seq === n)) : [];
      }
      rows.sort((a, b) => ((q.get("order") || "").includes("desc") ? b.seq - a.seq : a.seq - b.seq));
      const limit = Number(q.get("limit") || 0);
      return json(limit ? rows.slice(0, limit) : rows);
    }
    if (p === "rpc/crm_secure_commit" && method === "POST") {
      const a = JSON.parse(opt.body);
      const current = d.kv[a.p_key] ? d.kv[a.p_key].ver : 0;
      const previous = d.head || "";
      const event = JSON.parse(a.p_event_text);
      if (event.previousHead !== previous) return json({ ok: false, conflict: true, headConflict: true, ver: current });
      if (current !== a.p_base) return json({ ok: false, conflict: true, ver: current });
      const next = current + 1;
      d.kv[a.p_key] = { ver: next, value: JSON.parse(a.p_state_text) };
      const hash = SC.hash(previous + "\n" + a.p_event_text + "\n" + a.p_mac);
      d.audit.push({ seq: d.audit.length + 1, stream: a.p_key, recorded_at: new Date().toISOString(), event_text: a.p_event_text, event_mac: a.p_mac, prev_hash: previous, hash });
      d.head = hash;
      save();
      return json({ ok: true, ver: next, head: hash });
    }
    return { ok: false, status: 404, json: async () => [], text: async () => "not found" };
  };
  return { dbGet, fetcher, seed, url: "http://file.local" };
}

function makeSupabaseStore() {
  const httpFetch = (url, opt) => fetch(url, Object.assign({ signal: AbortSignal.timeout(20000) }, opt));
  const dbGet = async (key, cols) => {
    const r = await httpFetch(`${SU}/rest/v1/kv?key=eq.${key}&select=${cols}`, { headers: dbh() });
    if (!r.ok) throw new Error("DB read failed " + r.status + " " + (await r.text()).slice(0, 150));
    return (await r.json())[0] || null;
  };
  return { dbGet, fetcher: httpFetch, seed: () => {}, url: SU };
}

const STORE = HAS_DB ? makeSupabaseStore() : makeFileStore();
const { dbGet } = STORE;

const baseSecurity = require("./server/security-service.cjs")({
  url: STORE.url, headers: dbh, dbGet, key: AUDIT_KEY, fetcher: STORE.fetcher
});

/* ------------------------------------------------------------------ *
 * consistent snapshots
 *
 * A row and the audit entry that seals it are always read together and cached
 * together, so a stale row can never be compared against a newer seal.
 * ------------------------------------------------------------------ */
function snapshot(ttl, load) {
  let value = null, at = 0, inflight = null, force = false, gen = 0;
  return {
    async get() {
      if (value && !force && Date.now() - at < ttl) return value;
      if (!inflight) {
        const g = gen;
        inflight = (async () => {
          try {
            const v = await load();
            if (g === gen) { value = v; at = Date.now(); force = false; }
            return v;
          } catch (e) {
            if (!value) throw e;
            console.error("[snapshot] refresh failed, serving the last good copy:", e.message);
            force = false;
            return value;
          } finally {
            inflight = null;
          }
        })();
      }
      return inflight;
    },
    fresh() { force = true; },
    invalidate() { gen++; value = null; at = 0; force = true; },
    peek: () => value
  };
}

const dataSnap = snapshot(SNAP_TTL_MS, async () => {
  const row = await dbGet("data", "ver,value");
  const sealed = await baseSecurity.checkStored("data", row, true);
  const last = await baseSecurity.latest("data");
  return { row, sealed, last };
});

const usersSnap = snapshot(USERS_TTL_MS, async () => {
  const r = await dbGet("users", "ver,value");
  const sealed = await baseSecurity.checkStored("users", r, true);
  return { ver: r ? r.ver : 0, list: r ? (r.value.list || []) : [], sealed, row: r };
});

const SECURITY = Object.assign({}, baseSecurity, {
  async readData(user) {
    const s = await dataSnap.get();
    if (!s.sealed && !SC.isSuper(user)) SC.fail(503, "Security baseline missing. Super Admin must initialize Security Center before access.");
    return { row: s.row, env: SC.unpack(s.row?.value) };
  },
  async latest(stream) {
    if (stream === "data") return (await dataSnap.get()).last;
    return baseSecurity.latest(stream);
  },
  async commit(stream, base, value, user, action, changes, extra) {
    const r = await baseSecurity.commit(stream, base, value, user, action, changes, extra);
    const snap = stream === "users" ? usersSnap : dataSnap;
    if (r && r.ok) snap.invalidate();
    else if (r && (r.conflict || r.headConflict)) snap.fresh();
    return r;
  },
  async mutate(user, action, fn) {
    const r = await baseSecurity.mutate(user, action, fn);
    dataSnap.invalidate();
    return r;
  },
  async restore(user, seq, index) {
    const r = await baseSecurity.restore(user, seq, index);
    dataSnap.invalidate();
    return r;
  }
});

/* ------------------------------------------------------------------ *
 * users / auth
 * ------------------------------------------------------------------ */
async function users() { return usersSnap.get(); }

async function saveUsers(mut, actor = null, action = "account-registration") {
  for (let i = 0; i < 6; i++) {
    usersSnap.invalidate();
    const u = await users();
    if (u.list.length && !u.sealed && !SC.isSuper(actor)) SC.fail(503, "Super Admin must initialize the security baseline first.");
    const list = JSON.parse(JSON.stringify(u.list));
    const res = mut(list);
    if (res && res.err) return res;
    const ids = new Set([...u.list.map(x => x.id), ...list.map(x => x.id)]);
    const changes = [];
    for (const id of ids) {
      const old = u.list.find(x => x.id === id), next = list.find(x => x.id === id);
      if (!SC.equal(old, next)) changes.push({ collection: "users", id, company: "", before: old ? pub(old) : null, after: next ? pub(next) : null, credentialChanged: !!(old && next && (old.h !== next.h || old.salt !== next.salt)) });
    }
    const result = await SECURITY.commit("users", u.ver, { list }, actor, action, changes);
    if (result.ok) { usersSnap.invalidate(); return res; }
  }
  throw new Error("Users busy, try again");
}

const normId = s => {
  s = String(s || "").trim().toLowerCase();
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) return { em: s };
  const d = s.replace(/\D/g, "");
  return d.length >= 10 ? { ph: d.slice(-10) } : null;
};
const findU = (list, id) => {
  const n = normId(id);
  return n ? list.find(u => (n.em && u.em === n.em) || (n.ph && u.ph === n.ph)) : null;
};
const hp = (p, s) => crypto.scryptSync(String(p), s, 32).toString("hex");
const pub = SC.pub;
const sign = s => crypto.createHmac("sha256", SECRET).update(s).digest("hex");
const same = SC.safeEqual;
const mkTok = u => {
  const b = u.id + "." + (Date.now() + 30 * 864e5) + "." + (u.av || 0);
  return b + "." + sign(b);
};
const isOwner = u => !!(OWNER && u && ((u.em && u.em === OWNER) || (u.ph && OWNER.replace(/\D/g, "").slice(-10) === u.ph)));
async function auth(req) {
  const t = String(req.headers.authorization || "").replace(/^Bearer /, "");
  const p = t.split(".");
  if (SECRET.length < 32 || p.length !== 4 || !same(sign(p.slice(0, 3).join(".")), p[3]) || +p[1] < Date.now()) return null;
  const us = await users();
  const u = us.list.find(x => x.id === p[0]);
  if (!us.sealed && !(u?.role === "super" && isOwner(u))) return null;
  return u && u.status === "active" && String(u.av || 0) === p[2] ? u : null;
}

const tries = new Map();
const blocked = k => { const t = tries.get(k); return t && t.n >= 6 && Date.now() - t.t < 6e5; };
const fail = k => { const t = tries.get(k) || { n: 0, t: 0 }; t.n++; t.t = Date.now(); tries.set(k, t); };

/* ------------------------------------------------------------------ *
 * sending (email / WhatsApp / SMS) — unchanged from the old server
 * ------------------------------------------------------------------ */
const has = {
  email: () => !!(E.BREVO_API_KEY || (E.SMTP_USER && E.SMTP_PASS)),
  whatsapp: () => !!(E.WA_TOKEN && E.WA_PHONE_ID),
  sms: () => !!(E.TWILIO_SID && E.TWILIO_TOKEN && E.TWILIO_FROM && BASE)
};
async function email(d) {
  if (E.BREVO_API_KEY) {
    const r = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": E.BREVO_API_KEY, "Content-Type": "application/json", accept: "application/json" }, body: JSON.stringify({ sender: { name: d.company, email: E.BREVO_SENDER || E.SMTP_USER }, to: [{ email: d.to, name: d.name }], subject: `${d.company} - Advance statement ${d.month}`, textContent: d.text, attachment: [{ name: d.filename, content: d.pdf }] }) });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.message || "Brevo error " + r.status); }
    return;
  }
  const t = require("nodemailer").createTransport({ host: E.SMTP_HOST || "smtp.gmail.com", port: +(E.SMTP_PORT || 465), secure: +(E.SMTP_PORT || 465) === 465, auth: { user: E.SMTP_USER, pass: E.SMTP_PASS } });
  await t.sendMail({ from: `"${d.company}" <${E.SMTP_USER}>`, to: d.to, subject: `${d.company} - Advance statement ${d.month}`, text: d.text, attachments: [{ filename: d.filename, content: Buffer.from(d.pdf, "base64"), contentType: "application/pdf" }] });
}
async function whatsapp(d) {
  const g = "https://graph.facebook.com/v20.0/" + E.WA_PHONE_ID, h = { Authorization: "Bearer " + E.WA_TOKEN }, fd = new FormData();
  fd.append("messaging_product", "whatsapp");
  fd.append("type", "application/pdf");
  fd.append("file", new Blob([Buffer.from(d.pdf, "base64")], { type: "application/pdf" }), d.filename);
  let r = await fetch(g + "/media", { method: "POST", headers: h, body: fd }), j = await r.json();
  if (!j.id) throw new Error((j.error && j.error.message) || "WhatsApp upload failed");
  const m = E.WA_TEMPLATE
    ? { type: "template", template: { name: E.WA_TEMPLATE, language: { code: E.WA_LANG || "en" }, components: [{ type: "header", parameters: [{ type: "document", document: { id: j.id, filename: d.filename } }] }, { type: "body", parameters: [d.name, d.month, String(Math.round(d.amount))].map(text => ({ type: "text", text })) }] } }
    : { type: "document", document: { id: j.id, filename: d.filename, caption: d.text } };
  r = await fetch(g + "/messages", { method: "POST", headers: { ...h, "Content-Type": "application/json" }, body: JSON.stringify({ messaging_product: "whatsapp", to: d.to, ...m }) });
  j = await r.json();
  if (j.error) throw new Error(j.error.message);
}
async function sms(d) {
  const t = crypto.randomBytes(12).toString("hex");
  fs.mkdirSync(FD, { recursive: true });
  fs.writeFileSync(path.join(FD, t + ".pdf"), Buffer.from(d.pdf, "base64"));
  const p = new URLSearchParams({ To: "+" + d.to, From: E.TWILIO_FROM, Body: `${d.company}: ${d.month} advance baaki Rs ${Math.round(d.amount)}. Statement: ${BASE}/f/${t}.pdf` });
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${E.TWILIO_SID}/Messages.json`, { method: "POST", headers: { Authorization: "Basic " + Buffer.from(E.TWILIO_SID + ":" + E.TWILIO_TOKEN).toString("base64") }, body: p }), j = await r.json();
  if (j.code || j.error_message) throw new Error(j.message || j.error_message);
}
const CH = { email, whatsapp, sms };

/* ------------------------------------------------------------------ *
 * http plumbing
 * ------------------------------------------------------------------ */
const H = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type,x-api-key,Authorization",
  "Access-Control-Allow-Methods": "GET,POST,PUT,OPTIONS"
};

function send(res, code, body, headers) {
  const req = res.req || {};
  let payload = typeof body === "string" ? body : JSON.stringify(body);
  const h = Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Vary: "Accept-Encoding" }, H, headers || {});
  if (code === 204) { res.writeHead(code, h); return res.end(); }
  const ae = String((req.headers && req.headers["accept-encoding"]) || "");
  if (Buffer.byteLength(payload) > 1024 && /\bgzip\b/.test(ae)) {
    payload = zlib.gzipSync(Buffer.from(payload), { level: 6 });
    h["Content-Encoding"] = "gzip";
  }
  h["Content-Length"] = Buffer.byteLength(payload);
  res.writeHead(code, h);
  res.end(req.method === "HEAD" ? undefined : payload);
}

function readBody(req) {
  return new Promise((ok, no) => {
    let b = "";
    req.on("data", d => { b += d; if (b.length > MAX_BODY) { no(new Error("Too large")); req.destroy(); } });
    req.on("end", () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(e); } });
    req.on("error", no);
  });
}
/* parsed once per request, so a route can peek at the body before handing it on */
const body = req => req.__body || (req.__body = readBody(req));

const securityRoutes = require("./server/security-routes.cjs")({ service: SECURITY, dbGet, users, saveUsers, out: (res, c, o) => send(res, c, o), body });
const statementRoutes = require("./server/statements-routes.cjs")({ service: SECURITY, out: (res, c, o) => send(res, c, o), body, saveUsers });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8"
};
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".webmanifest", ".svg", ".txt"]);
const zipCache = new Map();

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (e) { return send(res, 400, { error: "Bad request" }); }
  if (rel === "/" || rel === "") rel = "/index.html";
  const file = path.normalize(path.join(PUB, rel));
  if (!file.startsWith(PUB + path.sep) || rel.split("/").some(seg => seg.startsWith("."))) return send(res, 403, { error: "Forbidden" });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, { error: "Not found" });
    const ext = path.extname(file).toLowerCase();
    const etag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
    /* fingerprinted assets never change under the same URL */
    const immutable = /\.[0-9a-f]{8,}\.(js|css)$/.test(file) || rel.startsWith("/vendor/");
    const headers = {
      "Content-Type": MIME[ext] || "application/octet-stream",
      ETag: etag,
      "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      "X-Content-Type-Options": "nosniff",
      Vary: "Accept-Encoding"
    };
    if (req.headers["if-none-match"] === etag) { res.writeHead(304, headers); return res.end(); }
    const accept = String(req.headers["accept-encoding"] || "");
    const enc = COMPRESSIBLE.has(ext) ? (/\bbr\b/.test(accept) ? "br" : /\bgzip\b/.test(accept) ? "gzip" : "") : "";
    if (!enc) {
      headers["Content-Length"] = st.size;
      res.writeHead(200, headers);
      return req.method === "HEAD" ? res.end() : fs.createReadStream(file).pipe(res);
    }
    const key = file + "|" + enc;
    let z = zipCache.get(key);
    if (!z || z.mtimeMs !== st.mtimeMs || z.size !== st.size) {
      const raw = fs.readFileSync(file);
      const buf = enc === "br"
        ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
        : zlib.gzipSync(raw, { level: 6 });
      z = { mtimeMs: st.mtimeMs, size: st.size, buf };
      zipCache.set(key, z);
    }
    headers["Content-Encoding"] = enc;
    headers["Content-Length"] = z.buf.length;
    res.writeHead(200, headers);
    if (req.method === "HEAD") return res.end();
    res.end(z.buf);
  });
}

/* ------------------------------------------------------------------ *
 * routes
 * ------------------------------------------------------------------ */
const PUBLIC_FILE = /^\/(index\.html|sw\.js|manifest\.webmanifest|icon\.svg|assets\/[\w.-]+|vendor\/[\w.-]+)$/;
const app = http.createServer(async (req, res) => {
  try {
    const u = req.url.split("?")[0].replace(/\/+$/, "") || "/";
    const M = req.method.toUpperCase();

    if (M === "OPTIONS") { res.writeHead(204, H); return res.end(); }

    /* public liveness probe — also used by the keep-alive workflow */
    if (M === "GET" && u === "/api/health") {
      return send(res, 200, { ok: true, store: HAS_DB ? "supabase" : "file", demo: !HAS_DB, uptime: Math.round(process.uptime()), dataCached: !!dataSnap.peek(), usersCached: !!usersSnap.peek() });
    }
    if (M === "GET" && u === "/health" && API_KEY && req.headers["x-api-key"] === API_KEY) {
      return send(res, 200, { ok: true, email: has.email(), whatsapp: has.whatsapp(), sms: has.sms() });
    }
    if (M === "GET" && /^\/f\/[a-f0-9]{24}\.pdf$/.test(u)) {
      const f = path.join(FD, path.basename(u));
      if (!fs.existsSync(f)) return send(res, 404, { error: "Not found" });
      res.writeHead(200, { "Content-Type": "application/pdf", ...H });
      return res.end(fs.readFileSync(f));
    }
    if (M === "GET" && u === "/auth/status") {
      return send(res, 200, { server: true, storage: true, store: HAS_DB ? "supabase" : "file", owner: !!OWNER, securityVersion: 15, securityConfigured: SECRET.length >= 32 && AUDIT_KEY.length >= 32, demo: !HAS_DB });
    }
    if ((u.startsWith("/auth/") || u.startsWith("/security") || u.startsWith("/statements") || u.startsWith("/data")) && (SECRET.length < 32 || AUDIT_KEY.length < 32)) {
      return send(res, 503, { error: "Set AUTH_SECRET and a separate AUDIT_SIGNING_KEY (32+ random characters each); apply migrations/015_security.sql." });
    }
    /* No database configured: the file store below stands in for Supabase, so
       every route keeps working (local/demo mode). Nothing is blocked here. */

    if (M === "POST" && u === "/auth/register") {
      const d = await body(req), n = normId(d.id);
      if (!n) return send(res, 400, { error: "Sahi Gmail ya 10 digit mobile number likho" });
      if (String(d.password || "").length < 6) return send(res, 400, { error: "Password kam se kam 6 akshar ka ho" });
      const name = String(d.name || "").trim().slice(0, 40) || "User";
      const r = await saveUsers(list => {
        if (findU(list, d.id)) return { err: "Ye Gmail / number pehle se registered hai" };
        const first = !list.length;
        if (first && HAS_DB && !isOwner(n)) return { err: "Pehla account sirf owner ka ho sakta hai. Render mein OWNER set karo." };
        const salt = crypto.randomBytes(8).toString("hex");
        list.push({ id: crypto.randomBytes(6).toString("hex"), name, ...n, salt, h: hp(d.password, salt), role: first ? "super" : "admin", status: first ? "active" : "pending", at: new Date().toISOString() });
        return { ok: true, status: first ? "active" : "pending" };
      });
      return r.err ? send(res, 400, { error: r.err }) : send(res, 200, r);
    }

    if (M === "POST" && u === "/auth/login") {
      const d = await body(req), k = (req.socket.remoteAddress || "") + "|" + String(d.id).toLowerCase();
      if (blocked(k)) return send(res, 429, { error: "Bahut galat try. 10 minute baad dobara karo." });
      const us = await users(), x = findU(us.list, d.id);
      if (!x || !same(hp(d.password || "", x.salt), x.h)) { fail(k); return send(res, 401, { error: "Gmail/number ya password galat hai" }); }
      if (!us.sealed && !(x.role === "super" && isOwner(x))) return send(res, 403, { error: "Super Admin must initialize Security Center first." });
      if (x.status === "pending") return send(res, 403, { error: "Aapki request Super Admin ke paas hai. Approve hone par login chalega." });
      if (x.status !== "active") return send(res, 403, { error: "Ye account band hai. Super Admin se baat karo." });
      tries.delete(k);
      return send(res, 200, { token: mkTok(x), user: pub(x) });
    }

    /* The panel itself (page, bundle, libraries, service worker) is public;
       everything below this line — every byte of data — needs a login. */
    if ((M === "GET" || M === "HEAD") && (u === "/" || PUBLIC_FILE.test(u))) return serveStatic(req, res, u);

    const me = await auth(req);
    if (!me) return send(res, 401, { error: "Login karo", login: true });

    /* A save may reuse the cached row when the client's base version matches it;
       the audited commit below still does the real compare-and-swap. */
    if (M === "PUT" && u === "/data") {
      try {
        const input = await body(req);
        const cached = dataSnap.peek();
        if (!cached || (cached.row?.ver || 0) !== Number(input.base)) dataSnap.fresh();
      } catch (e) { dataSnap.fresh(); }
    }
    if (M === "POST" && u === "/statements/report") dataSnap.fresh();

    if (await statementRoutes(req, res, u, M, me)) return;
    if (await securityRoutes(req, res, u, M, me)) return;

    if (M === "GET" && u === "/me") return send(res, 200, { user: pub(me) });

    if (M === "POST" && u === "/auth/password") {
      const d = await body(req);
      if (!same(hp(d.old || "", me.salt), me.h)) return send(res, 400, { error: "Current password galat hai" });
      if (String(d.next || "").length < 6) return send(res, 400, { error: "Naya password kam se kam 6 akshar ka ho" });
      await saveUsers(l => {
        const x = l.find(y => y.id === me.id);
        x.salt = crypto.randomBytes(8).toString("hex");
        x.h = hp(d.next, x.salt);
        x.av = (x.av || 0) + 1;
        return { ok: true };
      }, me, "password-change");
      return send(res, 200, { ok: true });
    }

    if (M === "POST" && u === "/send") {
      SC.writer(me);
      const d = await body(req);
      const { env } = await SECURITY.readData(me);
      const worker = (env.data.w || []).find(w => String(w.id) === String(d.workerId));
      if (!worker || !SC.can(me, worker.c)) return send(res, 403, { error: "Worker/company access denied." });
      if (!CH[d.channel]) return send(res, 400, { error: "Unknown channel" });
      if (!has[d.channel]()) return send(res, 400, { error: d.channel + " is not set up on the server" });
      if (!d.to || !d.pdf) return send(res, 400, { error: "Missing recipient or PDF" });
      await CH[d.channel](d);
      return send(res, 200, { ok: true });
    }

    if (u.startsWith("/users")) {
      if (me.role !== "super") return send(res, 403, { error: "Sirf Super Admin" });
      if (M === "GET" && u === "/users") {
        return send(res, 200, { users: (await users()).list.map(pub).sort((a, b) => (b.status === "pending") - (a.status === "pending")) });
      }
      if (M === "POST" && u === "/users/add") {
        const d = await body(req), n = normId(d.id);
        if (!n || String(d.password || "").length < 6) return send(res, 400, { error: "Sahi Gmail/number aur 6+ akshar ka password do" });
        const r = await saveUsers(l => {
          if (findU(l, d.id)) return { err: "Pehle se registered hai" };
          const salt = crypto.randomBytes(8).toString("hex");
          l.push({ id: crypto.randomBytes(6).toString("hex"), name: String(d.name || "").trim().slice(0, 40) || "User", ...n, salt, h: hp(d.password, salt), role: "admin", status: "active", at: new Date().toISOString() });
          return { ok: true };
        }, me, "user-create");
        return r.err ? send(res, 400, { error: r.err }) : send(res, 200, r);
      }
      if (M === "POST" && u === "/users/act") {
        const d = await body(req);
        const r = await saveUsers(l => {
          const x = l.find(y => y.id === d.uid);
          if (!x) return { err: "User nahi mila" };
          if (d.act === "approve") { x.status = "active"; x.role = "admin"; }
          else if (d.act === "block") { if (x.id === me.id) return { err: "Apne aap ko block nahi kar sakte" }; x.status = "blocked"; }
          else if (d.act === "unblock") x.status = "active";
          else if (d.act === "reset") {
            if (String(d.value || "").length < 6) return { err: "Password kam se kam 6 akshar ka ho" };
            x.salt = crypto.randomBytes(8).toString("hex");
            x.h = hp(d.value, x.salt);
          } else if (d.act === "remove") { if (x.id === me.id) return { err: "Apne aap ko remove nahi kar sakte" }; l.splice(l.indexOf(x), 1); }
          else return { err: "Unknown action" };
          x.av = (x.av || 0) + 1;
          return { ok: true };
        }, me, "user-" + d.act);
        return r.err ? send(res, 400, { error: r.err }) : send(res, 200, r);
      }
    }

    if (M === "GET" || M === "HEAD") return serveStatic(req, res, u);
    return send(res, 404, { error: "Not found" });
  } catch (e) {
    send(res, e.status || 500, { error: e.status ? e.message : "Server operation failed. No unconfirmed change should be treated as saved." });
  }
});

function boot() {
  if (!fs.existsSync(path.join(PUB, "index.html"))) {
    console.error("[boot] public/index.html is missing. Run `npm run build` (or `npm start`, which builds first).");
    process.exit(1);
  }
  STORE.seed();
  if (!HAS_DB) console.log("[boot] SUPABASE_URL / SUPABASE_KEY not set — running in local/demo mode (data/store.json)");
  app.listen(PORT, HOST, () => {
    console.log("JBB PANEL running on http://" + HOST + ":" + PORT + "  (" + (HAS_DB ? "supabase" : "file/demo") + ")");
    /* warm the snapshots so the first screen is served from memory */
    Promise.all([dataSnap.get(), usersSnap.get()]).catch(e => console.error("[boot] warm-up failed:", e.message));
  });
}

if (require.main === module) boot();
module.exports = { app, boot, dataSnap, usersSnap };
