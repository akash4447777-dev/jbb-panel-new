"use strict";
/**
 * Live server tests. Boots server.js on a free port with a throw-away file
 * store (no Supabase needed) and drives the same routes the panel uses.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const net = require("node:net");
const path = require("node:path");
const R = require("../server/statements-core.js");

const ROOT = path.join(__dirname, "..");
const OWNER = { id: "owner@example.com", password: "owner-password", name: "Owner" };
const SECOND = { id: "second@example.com", password: "second-password", name: "Second" };
const sleep = ms => new Promise(r => setTimeout(r, ms));

let server, base, dir, log = "";
const state = { token: "", user: null, ver: 0, data: null };

function freePort() {
  return new Promise((ok, no) => {
    const s = net.createServer();
    s.on("error", no);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => ok(p)); });
  });
}

async function call(method, url, { token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.authorization = "Bearer " + token;
  let payload;
  if (body !== undefined) { h["content-type"] = "application/json"; payload = JSON.stringify(body); }
  const r = await fetch(base + url, { method, headers: h, body: payload, redirect: "manual" });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
  return { status: r.status, headers: r.headers, text, json };
}

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "jbb-server-test-"));
  const port = await freePort();
  base = "http://127.0.0.1:" + port;
  server = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: dir, STORE_MODE: "file", NODE_ENV: "test" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  server.stdout.on("data", d => { log += d; });
  server.stderr.on("data", d => { log += d; });
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(base + "/api/health"); if (r.ok) return; } catch (e) { /* not up yet */ }
    await sleep(100);
  }
  throw new Error("server did not start:\n" + log);
});

test.after(() => {
  if (server) server.kill();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});

test("health probe is public and reports the file store", async () => {
  const r = await call("GET", "/api/health");
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.store, "file");
  assert.equal(r.json.demo, true);
});

test("the panel shell and its assets are public", async () => {
  const page = await call("GET", "/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.match(page.text, /<title>JBB PANEL<\/title>/);
  assert.match(page.text, /assets\/app\.[0-9a-f]{10}\.js/);
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.match(page.headers.get("cache-control"), /no-cache/);
  assert.equal(page.headers.get("etag") !== null, true);

  for (const [url, type] of [["/index.html", /text\/html/], ["/sw.js", /javascript/], ["/manifest.webmanifest", /manifest\+json/], ["/icon.svg", /image\/svg\+xml/]]) {
    const r = await call("GET", url);
    assert.equal(r.status, 200, url);
    assert.match(r.headers.get("content-type"), type, url);
  }

  const bundle = /assets\/(app\.[0-9a-f]{10}\.js)/.exec(page.text)[1];
  const js = await call("GET", "/assets/" + bundle, { headers: { "accept-encoding": "br" } });
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type"), /javascript/);
  assert.equal(js.headers.get("content-encoding"), "br");
  assert.match(js.headers.get("cache-control"), /immutable/);
  assert.ok(Number(js.headers.get("content-length")) > 100000);

  const again = await call("GET", "/assets/" + bundle, { headers: { "if-none-match": js.headers.get("etag") } });
  assert.equal(again.status, 304);

  const vendor = await call("GET", "/vendor/jspdf-2.5.1.min.js");
  assert.equal(vendor.status, 200);
  assert.match(vendor.headers.get("cache-control"), /immutable/);
});

test("every byte of data needs a login", async () => {
  for (const url of ["/data", "/data/ver", "/me", "/users", "/security", "/security/audit", "/statements/preferences", "/server.js", "/package.json", "/src/panel.html", "/assets/..%2fserver.js"]) {
    const r = await call("GET", url);
    assert.equal(r.status, 401, url);
    assert.equal(r.json.login, true, url);
  }
  const bad = await call("GET", "/data", { token: "1.2.3.deadbeef" });
  assert.equal(bad.status, 401);
});

test("registration: the first account is the active Super Admin", async () => {
  const r = await call("POST", "/auth/register", { body: OWNER });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, status: "active" });
  const dup = await call("POST", "/auth/register", { body: OWNER });
  assert.equal(dup.status, 400);
  const short = await call("POST", "/auth/register", { body: { id: "x@example.com", password: "123" } });
  assert.equal(short.status, 400);
  const second = await call("POST", "/auth/register", { body: SECOND });
  assert.equal(second.status, 200);
  assert.equal(second.json.status, "pending");
  const pending = await call("POST", "/auth/login", { body: SECOND });
  assert.equal(pending.status, 403);
});

test("login returns a signed token and never the password hash", async () => {
  const wrong = await call("POST", "/auth/login", { body: { id: OWNER.id, password: "nope-nope" } });
  assert.equal(wrong.status, 401);
  const r = await call("POST", "/auth/login", { body: { id: OWNER.id, password: OWNER.password } });
  assert.equal(r.status, 200);
  assert.equal(r.json.token.split(".").length, 4);
  assert.equal(r.json.user.role, "super");
  assert.equal(r.json.user.status, "active");
  assert.equal(r.json.user.email, OWNER.id);
  assert.equal("h" in r.json.user, false);
  assert.equal("salt" in r.json.user, false);
  state.token = r.json.token;
  state.user = r.json.user;
  const me = await call("GET", "/me", { token: state.token });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.id, state.user.id);
  const tampered = state.token.slice(0, -1) + (state.token.endsWith("a") ? "b" : "a");
  assert.equal((await call("GET", "/me", { token: tampered })).status, 401);
});

test("data is read as one consistent snapshot", async () => {
  const r = await call("GET", "/data", { token: state.token });
  assert.equal(r.status, 200);
  assert.equal(r.json.securityVersion, 15);
  assert.ok(Array.isArray(r.json.data.w) && r.json.data.w.length > 0);
  assert.ok(Array.isArray(r.json.data.adv) && r.json.data.adv.length > 0);
  assert.ok(Array.isArray(r.json.data.cos) && r.json.data.cos.length > 0);
  state.ver = r.json.ver;
  state.data = r.json.data;
  const ver = await call("GET", "/data/ver", { token: state.token });
  assert.equal(ver.json.ver, state.ver);
});

test("saving is compare-and-swap and audited", async () => {
  const next = JSON.parse(JSON.stringify(state.data));
  next.w[0].n = "RAMESH KUMAR EDITED";
  const put = await call("PUT", "/data", { token: state.token, body: { base: state.ver, data: next } });
  assert.equal(put.status, 200);
  assert.equal(put.json.ok, true);
  assert.equal(put.json.ver, state.ver + 1);
  assert.equal(put.json.pendingApprovals, 0);     // a Super Admin's own save needs no approval

  const stale = await call("PUT", "/data", { token: state.token, body: { base: state.ver, data: next } });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.conflict, true);
  assert.equal(stale.json.ver, state.ver + 1);

  const read = await call("GET", "/data", { token: state.token });
  assert.equal(read.json.ver, state.ver + 1);
  assert.equal(read.json.data.w[0].n, "RAMESH KUMAR EDITED");
  state.ver = read.json.ver;
  state.data = read.json.data;

  const audit = await call("GET", "/security/audit", { token: state.token });
  assert.equal(audit.status, 200);
  assert.ok(audit.json.events.length >= 2);
  assert.equal(audit.json.events[0].seq > audit.json.events[1].seq, true);
  assert.equal(audit.json.events[0].event.stream, "data");
  assert.equal(audit.json.events[0].event.action, "dataset-update");
  assert.match(audit.json.events[0].hash, /^[a-f0-9]{64}$/);

  const verify = await call("POST", "/security/verify", { token: state.token });
  assert.equal(verify.status, 200);
  assert.equal(verify.json.ok, true);
  assert.equal(verify.json.events, audit.json.events[0].seq);
});

test("an invalid dataset is rejected without changing anything", async () => {
  const bad = await call("PUT", "/data", { token: state.token, body: { base: state.ver, data: { w: "not-an-array" } } });
  assert.equal(bad.status, 422);
  const ver = await call("GET", "/data/ver", { token: state.token });
  assert.equal(ver.json.ver, state.ver);
});

test("security centre: state, users and company access", async () => {
  const s = await call("GET", "/security", { token: state.token });
  assert.equal(s.status, 200);
  assert.equal(s.json.version, 15);
  assert.equal(s.json.initialized, true);
  assert.equal(s.json.limitsUnit, "paise");
  assert.ok(s.json.companies.length > 0);

  const users = await call("GET", "/users", { token: state.token });
  assert.equal(users.status, 200);
  assert.equal(users.json.users.length, 2);
  assert.equal(users.json.users.every(u => !("h" in u) && !("salt" in u)), true);

  const added = await call("POST", "/users/add", { token: state.token, body: { id: "third@example.com", password: "third-password", name: "Third" } });
  assert.equal(added.status, 200);
  const third = (await call("GET", "/users", { token: state.token })).json.users.find(u => u.email === "third@example.com");
  assert.equal(third.role, "admin");
  assert.equal(third.status, "active");

  const login = await call("POST", "/auth/login", { body: { id: "third@example.com", password: "third-password" } });
  assert.equal(login.status, 200);
  const scoped = await call("GET", "/security", { token: login.json.token });
  assert.equal(scoped.status, 403);          // no company assigned yet
  const access = await call("POST", "/security/access", { token: state.token, body: { id: third.id, role: "viewer", companies: [1] } });
  assert.equal(access.status, 200);
  const relogin = await call("POST", "/auth/login", { body: { id: "third@example.com", password: "third-password" } });
  assert.equal(relogin.status, 200);              // the access change bumps the account version
  const scoped2 = await call("GET", "/security", { token: relogin.json.token });
  assert.equal(scoped2.status, 200);
  assert.deepEqual(scoped2.json.companies.map(c => c.id), [1]);
  assert.equal((await call("PUT", "/data", { token: relogin.json.token, body: { base: state.ver, data: state.data } })).status, 403);   // viewers are read-only
  assert.equal((await call("GET", "/users", { token: relogin.json.token })).status, 403);                                              // not a Super Admin

  const blocked = await call("POST", "/users/act", { token: state.token, body: { uid: third.id, act: "block" } });
  assert.equal(blocked.status, 200);
  assert.equal((await call("POST", "/auth/login", { body: { id: "third@example.com", password: "third-password" } })).status, 403);
});

test("statement export settings and reports", async () => {
  const none = await call("GET", "/statements/preferences", { token: state.token });
  assert.equal(none.status, 200);
  assert.equal(none.json.preferences, null);

  const options = R.options({ from: "2026-01-01", to: "2026-12-31", companies: [1] });
  const saved = await call("PUT", "/statements/preferences", { token: state.token, body: { base: 0, options } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.preferences.version, 1);
  const conflict = await call("PUT", "/statements/preferences", { token: state.token, body: { base: 0, options } });
  assert.equal(conflict.status, 409);
  const read = await call("GET", "/statements/preferences", { token: state.token });
  assert.equal(read.json.preferences.options.from, "2026-01-01");

  const before = (await call("GET", "/data/ver", { token: state.token })).json.ver;
  const report = await call("POST", "/statements/report", { token: state.token, body: { format: "csv", options } });
  assert.equal(report.status, 200);
  assert.ok(Array.isArray(report.json.report.workers));
  assert.ok(report.json.report.workers.length > 0);
  assert.equal(report.json.auditVersion, before + 1);      // the export itself is an audited event

  const clientData = await call("POST", "/statements/report", { token: state.token, body: { format: "csv", options, data: state.data } });
  assert.equal(clientData.status, 422);
  const badFormat = await call("POST", "/statements/report", { token: state.token, body: { format: "exe", options } });
  assert.equal(badFormat.status, 422);
  const center = await call("GET", "/statements/center", { token: state.token });
  assert.equal(center.status, 200);
  assert.equal(center.json.center, null);
});

test("changing the password invalidates old tokens", async () => {
  const r = await call("POST", "/auth/password", { token: state.token, body: { old: OWNER.password, next: "new-owner-password" } });
  assert.equal(r.status, 200);
  assert.equal((await call("GET", "/me", { token: state.token })).status, 401);
  const again = await call("POST", "/auth/login", { body: { id: OWNER.id, password: "new-owner-password" } });
  assert.equal(again.status, 200);
  state.token = again.json.token;
  assert.equal((await call("GET", "/me", { token: state.token })).status, 200);
});

test("the store survives a restart and the audit chain still verifies", async () => {
  const before = await call("POST", "/security/verify", { token: state.token });
  assert.equal(before.json.ok, true);
  server.kill();
  await sleep(300);
  server = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: { ...process.env, PORT: base.split(":").pop(), HOST: "127.0.0.1", DATA_DIR: dir, STORE_MODE: "file" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  server.stdout.on("data", d => { log += d; });
  server.stderr.on("data", d => { log += d; });
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(base + "/api/health"); if (r.ok) break; } catch (e) { /* not up yet */ }
    await sleep(100);
  }
  const me = await call("GET", "/me", { token: state.token });
  assert.equal(me.status, 200);
  const after = await call("POST", "/security/verify", { token: state.token });
  assert.equal(after.status, 200);
  assert.equal(after.json.ok, true);
  assert.equal(after.json.events, before.json.events);
  assert.equal(after.json.head, before.json.head);
});
