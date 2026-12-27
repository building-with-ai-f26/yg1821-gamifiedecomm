// Tests for keeping control of a brand's League (Dec 27): the lock, contract dates, the message to the brand, the record of
// who did what, and the sales numbers. Own server on a spare port with a throwaway file database; no AI, no emails.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hashPassword } from "../lib/auth.js";
import { readFileDb } from "../lib/store.js";
import { okWhileLocked, realDay, dayName, daysBetween, longestContest, adminStep, superStep, NO_STEP, STEP_NAMES } from "../lib/control.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-control-"));
const DB_FILE = path.join(DIR, "db.json");
const PORT = 4700 + Math.floor(Math.random() * 90), BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = "admin@test.local", PW = "test-only-password-123", DAY = 86_400_000;
let server, errors = "", admin;

function start({ preload = "", env = {} } = {}) {
  const args = ["server.js"];
  if (preload) { const f = path.join(DIR, "preload.mjs"); fs.writeFileSync(f, preload); args.unshift("--import", pathToFileURL(f).href); }
  server = spawn(process.execPath, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: {
    ...process.env, PORT: String(PORT), HOST: "127.0.0.1", DB_FILE, NODE_ENV: "test", APP_URL: BASE, DATABASE_URL: "", ANTHROPIC_API_KEY: "", BREVO_API_KEY: "",
    ADMIN_EMAILS: `${ADMIN},staff@test.local`, SUPER_ADMIN_EMAILS: ADMIN, ADMIN_PASSWORD_HASH: hashPassword(PW), STORE_VERIFY: "1", BOARD_REFRESH_MS: "0", ...env } });
  server.stderr.on("data", (d) => { errors += d; });
  return new Promise((ok, no) => { server.stdout.on("data", (d) => String(d).includes("running") && ok()); server.on("exit", (code) => no(new Error(`server exited (${code}) ${errors.slice(0, 600)}`))); });
}
const stop = () => new Promise((r) => { server.removeAllListeners("exit"); server.on("exit", r); server.kill("SIGTERM"); });
async function call(p, body, cookie, brand, { method, ...headers } = {}) {
  const res = await fetch(BASE + p, { method: method || (body ? "POST" : "GET"), body: body ? JSON.stringify(body) : undefined,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(brand ? { "X-Brand": brand } : {}), ...headers } });
  return { status: res.status, data: await res.json().catch(() => null), cookie: (res.headers.get("set-cookie") || "").split(";")[0] };
}
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
const state = async (cookie, brand) => ok(await call("/api/state", null, cookie, brand));
const v1 = (key, p, body, method) => call("/api/v1/brand" + p, body, null, null, { Authorization: `Bearer ${key}`, method });
async function player(email) {
  const r = ok(await call("/api/auth/request", { email }));
  return (await call("/api/auth/verify", { token: new URL(r.devLink).searchParams.get("token") })).cookie;
}
async function signedInAdmin(email, brand) { // a brand's own admin
  ok(await call("/api/super/admins/invite", { email, brandId: brand, sendEmail: false }, admin));
  const r = ok(await call("/api/auth/request", { email }));
  return (await call("/api/auth/code", { email, code: r.devCode, admin: true })).cookie;
}
const check = (cookie, brand, answers = {}) => call("/api/me/eligibility", { birthDate: "1990-05-04", country: "US", region: "US-PA", ...answers }, cookie, brand);
const saved = async () => { await new Promise((r) => setTimeout(r, 300)); return readFileDb(DB_FILE); };
const savedUser = async (email) => Object.values((await saved()).users).find((u) => u.email === email);
// Changes one stored row while the server is stopped (the last line for a row counts).
function editRow(kind, list, id, change) { const row = readFileDb(DB_FILE)[list][id] ?? readFileDb(DB_FILE)[list].find((x) => x.id === id); change(row); fs.appendFileSync(DB_FILE, JSON.stringify({ k: kind, i: id, d: row }) + "\n"); }
const brandOf = async (name) => ok(await call("/api/super/brand/new", { name }, admin)).id;
const keyOf = async (brand, test = false) => ok(await call("/api/admin/api/key/new", { test }, admin, brand)).key;
const lock = (id, reason = "Secret reason", locked = true) => call("/api/super/brand/lock", { id, locked, reason }, admin);
const unlock = (id) => lock(id, "", false);
const superBrand = async (id) => ok(await call(`/api/super/brand?id=${id}`, null, admin));
const steps = async (id) => ok(await call(`/api/super/steps?id=${id}`, null, admin)).steps;
const contestBody = (name, extra = {}) => ({ name, days: 7, entry: { type: "free" }, prizes: [{ upTo: 1, coins: 50 }], scoring: { rating: 5 }, quiz: { enabled: false }, ...extra });
const launch = (brand, name, extra, cookie = admin) => call("/api/admin/contest", contestBody(name, extra), cookie, brand);
async function contest(brand, name, extra) { ok(await launch(brand, name, extra)); return (await state(null, brand)).contests.find((c) => c.name === name).id; }
const routesIn = (prefix) => [...fs.readFileSync(path.join(ROOT, "server.js"), "utf8").matchAll(/^  "((?:GET|POST|PUT) \/api\/[a-z0-9/-]+)": /gm)].map((m) => m[1]).filter((r) => r.split(" ")[1].startsWith(prefix));

before(async () => { await start(); admin = (await call("/api/auth/admin-login", { email: ADMIN, password: PW })).cookie; });
after(async () => { await stop(); if (errors) console.error("SERVER ERRORS\n" + errors.slice(0, 3000)); fs.rmSync(DIR, { recursive: true, force: true }); });

// ---------- lib/control.js ----------
test("control: days, the longest contest that fits, and lines that never fail", () => {
  assert.equal(realDay("2027-01-31"), "2027-01-31");
  for (const bad of ["2027-02-30", "2027-13-01", "31-01-2027", "2027-1-1", "1999-01-01", "", null, undefined, {}, 20270131]) assert.equal(realDay(bad), null, String(bad));
  assert.equal(dayName("2027-01-31"), "31 January 2027"); assert.equal(daysBetween("2026-12-27", "2027-01-03"), 7); assert.equal(daysBetween("2027-01-03", "2026-12-27"), -7);
  const dayIn = (tz, t) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(t), now = Date.parse("2027-01-10T20:00:00Z"); // 11 January in India
  assert.equal(longestContest({ endsOn: "2027-01-15", timeZone: "Asia/Kolkata" }, dayIn, now), 4);
  assert.equal(longestContest({ endsOn: "2027-01-15", timeZone: "America/New_York" }, dayIn, now), 5);
  assert.equal(longestContest({ endsOn: "2027-01-11", timeZone: "Asia/Kolkata" }, dayIn, now), 0, "the last day itself");
  assert.equal(longestContest({ endsOn: "2028-01-01", timeZone: "Asia/Kolkata" }, dayIn, now), 90);
  for (const b of [{}, null, [], { id: {} }]) { assert.equal(typeof (adminStep("POST /api/admin/product/delete", b, { B: {}, contest: String })), "string"); assert.ok(Array.isArray(superStep("POST /api/super/admins/remove", b, { brandsOf: () => [] }))); }
  assert.equal(adminStep("POST /api/admin/something-new", { password: "x" }, {}), "something-new", "a new route is kept by its name, never its content");
});
test("record: every route that changes something at a brand has its line, or says why not", () => {
  for (const area of ["admin", "super"]) { // each area by its own list: both have a "games"
    const names = routesIn(`/api/${area}/`).filter((r) => !r.startsWith("GET ")).map((r) => r.split(" ")[1].slice(`/api/${area}/`.length));
    assert.ok(names.length > 8); assert.deepEqual(names.filter((r) => !STEP_NAMES[area].includes(r) && !NO_STEP.has(r)), [], area);
    assert.deepEqual(STEP_NAMES[area].filter((r) => !names.includes(r)), [], `${area}: lines for routes that are gone`);
  }
});

// ---------- Lock ----------
test("lock: only a super admin, with a reason, never a private demo; pausing is refused while it's on", async () => {
  const B = await brandOf("Who Co"), own = await signedInAdmin("who@brand.test", B), staff = (await call("/api/auth/admin-login", { email: "staff@test.local", password: PW })).cookie;
  for (const [route, body] of [["lock", { id: B, locked: true, reason: "x" }], ["contract", { id: B, paid: false }], ["notice", { id: B, text: "x" }]])
    for (const [who, c] of [["nobody", null], ["the brand", own], ["staff who isn't super admin", staff]]) assert.ok([401, 403].includes((await call(`/api/super/brand/${route}`, body, c)).status), `${route}: ${who}`);
  for (const c of [null, own, staff]) assert.ok([401, 403].includes((await call(`/api/super/steps?id=${B}`, null, c)).status));
  assert.equal((await lock(B, "  ")).status, 400); assert.equal((await lock("constructor")).status, 404); assert.equal((await call("/api/super/brand/lock", { id: B, reason: "x" }, admin)).status, 400);
  assert.equal((await unlock(B)).status, 400, "not locked");
  const pd = ok(await call("/api/super/private-demo/new", { name: "Gone Co", industry: "Shoes", facts: "Gone Co sells shoes.\nGone Co is in Ohio.\nGone Co ships fast.", products: "name, price, category, details\nShoe, 10, Shoes, Light\nBoot, 20, Shoes, Warm\nSock, 5, Socks, Soft\nHat, 5, Hats, Soft\nCap, 6, Hats, Soft\nBag, 7, Bags, Big\nBelt, 8, Belts, Long\nLace, 2, Shoes, Red" }, admin));
  for (const [route, body] of [["lock", { locked: true, reason: "x" }], ["contract", { paid: true }], ["notice", { text: "x" }]]) assert.equal((await call(`/api/super/brand/${route}`, { id: pd.id, ...body }, admin)).status, 400, route);
  ok(await call("/api/admin/shop", { name: "Mug", cost: 1, stock: 5 }, admin, pd.id));
  ok(await call("/api/super/private-demo/delete", { id: pd.id }, admin)); await saved();
  assert.ok(!fs.readFileSync(DB_FILE + ".log.jsonl", "utf8").split("\n").some((l) => l.includes('"steps"') && l.includes(pd.id)), "a private demo leaves no steps behind");
  ok(await lock(B)); assert.equal((await call("/api/super/brand/pause", { id: B, paused: false }, admin)).status, 400); assert.equal((await call("/api/super/brand/pause", { id: B, paused: true }, admin)).status, 400);
});

test("lock: players keep what they have and see 'paused'; nobody new gets in, is asked their age or gets coins", async () => {
  const B = await brandOf("Shut Co"), key = await keyOf(B), cid = await contest(B, "Shut cup", { quiz: { enabled: true } });
  ok(await call("/api/admin/shop", { name: "Mug", cost: 1, stock: 5 }, admin, B));
  const old = await player("old@test.local"), fresh = await player("fresh@test.local"), kid = await player("kid@test.local");
  ok(await check(old, B)); ok(await call("/api/join", { contestId: cid }, old, B)); ok(await call("/api/redeem", { itemId: (await state(old, B)).shop[0].id }, old, B));
  ok(await lock(B));
  const s = await state(old, B);
  assert.equal(s.brand.paused, true); assert.equal(s.me.coins, 499); assert.equal(s.me.coupons.length, 1); assert.equal(s.check, null);
  assert.doesNotMatch(JSON.stringify(s), /lock|Secret reason/i, "players are only told it is paused");
  for (const [route, body] of [["/api/join", { contestId: cid }], ["/api/action", { type: "rating", productId: "p1", stars: 5 }], ["/api/checkin", {}], ["/api/redeem", { itemId: "x" }], ["/api/quiz/start", { contestId: cid }]]) assert.equal((await call(route, body, old, B)).status, 423, route);
  ok(await call("/api/profile", { name: "Oldie" }, old, B)); ok(await call("/api/me/choices", { marketing: true }, old, B)); ok(await call("/api/me/choices", { marketing: false }, old, B));

  const n = await state(fresh, B);
  assert.equal(n.me, null); assert.equal(n.check.status, "paused"); assert.match(n.check.message, /paused for now/); assert.equal(n.contests.length, 1);
  // Every player route, by someone who isn't a player here: refused, never a server error, and nothing opens.
  for (const r of routesIn("/api/").filter((x) => !/^\w+ \/api\/(admin|super|v1|auth|live|health)/.test(x))) {
    const [method, p] = r.split(" "), res = await call(p, method === "GET" ? null : { contestId: cid, type: "rating", productId: "p1", stars: 5, itemId: "x", name: "Newbie", marketing: true, birthDate: "1990-05-04", country: "US", region: "US-PA" }, fresh, B);
    assert.ok(res.status < 500, `${r}: ${res.status}`); if (method === "POST") assert.ok(res.status >= 400, `${r} answered ${res.status}`);
  }
  assert.equal((await check(kid, B, { birthDate: `${new Date().getFullYear() - 9}-01-01` })).status, 423, "a form that was open: refused before the answer is kept");
  for (const email of ["fresh@test.local", "kid@test.local"]) { const u = await savedUser(email); assert.equal(u.wallets?.[B], undefined, email); assert.equal(u.checks?.[B], undefined, email); assert.equal(u.tooYoung, undefined, email); }
  assert.equal((await v1(key, "/players?email=fresh@test.local")).status, 404);

  ok(await unlock(B));
  assert.equal((await state(fresh, B)).check.status, "needed"); assert.equal(ok(await check(fresh, B)).me.coins, 500); ok(await call("/api/join", { contestId: cid }, old, B));
});
test("lock: a demo brand too, and someone refused for their age or place stays refused", async () => {
  ok(await lock("nike"));
  const p = await player("demo-lock@test.local"), s = await state(p, "nike");
  assert.equal(s.me, null); assert.equal(s.check.status, "paused"); assert.equal((await savedUser("demo-lock@test.local")).wallets?.nike, undefined);
  ok(await unlock("nike")); assert.equal((await state(p, "nike")).me.coins, 500);

  const A = await brandOf("Age Co"), B2 = await brandOf("Age Two"), young = await player("young@test.local"), moved = await player("moved@test.local");
  ok(await check(young, A)); ok(await check(moved, A, { region: "US-NJ" }));
  ok(await check(young, B2, { birthDate: `${new Date().getFullYear() - 9}-01-01` })); // too young: out everywhere
  ok(await call("/api/super/places", { code: "US-NJ", excluded: true, reason: "test" }, admin));
  ok(await lock(A));
  assert.equal((await state(young, A)).check.status, "refused"); assert.equal((await state(young, A)).me, null); assert.equal((await call("/api/me/choices", { marketing: true }, young, A)).status, 403);
  const m = await state(moved, A); assert.equal(m.check.status, "closed"); assert.equal(m.me.coins, 500);
  ok(await unlock(A)); const nj = await player("never@test.local"); assert.equal(ok(await check(nj, A, { region: "US-NJ" })).me, null); ok(await lock(A));
  assert.equal((await state(nj, A)).check.status, "closed", "also without a wallet: 'can't start yet' would sound like later");
  ok(await call("/api/super/places", { code: "US-NJ", excluded: false, reason: "test" }, admin));
});
test("lock: a store sign-in link still signs in; the store's ids wait and nothing opens until it is unlocked", async () => {
  for (const B of [await brandOf("Link Co"), "bonobos"]) {
    const key = await keyOf(B); ok(await lock(B));
    const email = `link-${B}@test.local`, link = ok(await v1(key, "/shoppers/token", { email, externalId: "cust-1" }));
    const r = await call("/api/auth/verify", { token: new URL(link.url).searchParams.get("token") });
    ok(r); assert.ok(r.cookie); assert.equal((await state(r.cookie, B)).check.status, "paused"); assert.equal((await savedUser(email)).wallets?.[B], undefined);
    ok(await unlock(B)); if (B !== "bonobos") ok(await check(r.cookie, B)); else await state(r.cookie, B);
    assert.equal(ok(await v1(key, "/players?externalId=cust-1")).player?.email ?? ok(await v1(key, "/players?externalId=cust-1")).email, email, B);
  }
});

test("lock: the brand's own admins and API can look and serve players, nothing else; Credexon staff still can", async () => {
  const B = await brandOf("Hold Co"), own = await signedInAdmin("hold@brand.test", B), key = await keyOf(B), cid = await contest(B, "Hold cup");
  ok(await call("/api/admin/shop", { name: "Mug", cost: 1, stock: 5 }, admin, B));
  const p = await player("hold-p@test.local"); ok(await check(p, B)); ok(await call("/api/redeem", { itemId: (await state(p, B)).shop[0].id }, p, B));
  const code = (await state(p, B)).me.coupons[0].code;
  ok(await launch(B, "Before", {}, own));
  ok(await lock(B));
  const allowed = ["winners/update", "coupon", "codes", "reviews/delete", "api/key/new", "api/key/revoke", "api/webhook", "api/webhook/test", "password"].map((r) => `POST /api/admin/${r}`);
  for (const r of routesIn("/api/admin/")) {
    const [method, path] = r.split(" ");
    if (method === "GET") { const res = await call(path + (path.endsWith("questions") ? `?id=${cid}` : ""), null, own, B); assert.equal(res.status, 200, r); continue; }
    if (r === "POST /api/admin/reset") continue; // staff only, and it would start all data again
    const res = await call(path, r === "POST /api/admin/password" ? { password: "a-new-password-1" } : {}, own, B);
    assert.equal(res.status === 423, !allowed.includes(r), `${r} answered ${res.status}`);
    assert.equal(okWhileLocked(r), allowed.includes(r), r);
  }
  const refused = await launch(B, "After", {}, own); assert.match(refused.data.error, /Credexon has locked this League/); assert.doesNotMatch(refused.data.error, /Secret/);
  ok(await call("/api/admin/api/key/new", { label: "new one" }, own, B)); ok(await call("/api/admin/coupon", { code, status: "used" }, own, B)); ok(await call("/api/admin/coupon", { code, status: "issued" }, own, B));
  ok(await launch(B, "By staff", {}, admin));

  const apiOk = ["POST /api/v1/brand/purchases", "POST /api/v1/brand/coupons/redeem", "POST /api/v1/brand/shoppers/token", "POST /api/v1/brand/shoppers/signout"];
  const full = { orderId: "L-1", productId: "p1", email: "hold-p@test.local", code, amount: 10, products: [{ id: "a", name: "A", price: 1 }], metadata: { a: 1 } };
  for (const r of routesIn("/api/v1/")) {
    const [method, p2] = r.split(" "), q = { "/leaderboard": `?contestId=${cid}`, "/coupons": `?code=${code}`, "/players": "?email=hold-p@test.local" }[p2.replace("/api/v1/brand", "")] || "";
    const res = await v1(key, p2.replace("/api/v1/brand", "") + q, method === "GET" ? null : full, method);
    assert.equal(res.status, method === "GET" || apiOk.includes(r) ? 200 : 423, `${r}: ${JSON.stringify(res.data)?.slice(0, 200)}`);
  }
  const sold = await superBrand(B); assert.deepEqual([sold.ordersValue, sold.couponOrders], [10, 1], "a purchase reported while locked is kept");
  assert.ok((await steps(B)).some((s) => s.what === `Coupon ending ${code.slice(-3)} marked used`)); assert.doesNotMatch(JSON.stringify(await steps(B)), new RegExp(code), "never a whole code");
  assert.equal(ok(await v1(key, "")).paused, true); assert.equal((await superBrand(B)).name, "Hold Co", "the catalog wasn't replaced"); assert.notEqual((await state(null, B)).products[0].id, "a");
});
test("lock: the private reason, and what the contract says, are in nothing the brand, its API or a shopper can read; the message is in the admin panel only", async () => {
  const B = await brandOf("Quiet Co"), own = await signedInAdmin("quiet@brand.test", B), key = await keyOf(B); await contest(B, "Quiet cup");
  ok(await call("/api/super/brand/contract", { id: B, endsOn: "2031-03-31", paid: false, note: "Hushnote" }, admin));
  ok(await call("/api/super/brand/pause", { id: B, paused: true, reason: "Hushpause" }, admin));
  ok(await lock(B, "Hushlock")); ok(await call("/api/super/brand/notice", { id: B, text: "Please <b>call</b> us" }, admin));
  const texts = [];
  for (const r of routesIn("/api/admin/").filter((x) => x.startsWith("GET ") && !x.endsWith("questions"))) texts.push([r, (await call(r.split(" ")[1], null, own, B)).data]);
  for (const r of ["", "/contests", "/stats", "/events", "/players?email=x@y.zz"]) texts.push([`v1 ${r}`, (await v1(key, r)).data]);
  texts.push(["state", await state(null, B)], ["state, signed in", await state(await player("quiet-p@test.local"), B)]);
  for (const [r, d] of texts) { assert.doesNotMatch(JSON.stringify(d), /Hush|2031-03-31|pausedBefore|byLock/, r); if (r !== "GET /api/admin/overview") assert.doesNotMatch(JSON.stringify(d), /Please <b>|locked/i, r); }
  const { control } = texts.find(([r]) => r === "GET /api/admin/overview")[1];
  assert.equal(control.notice, "Please <b>call</b> us"); assert.ok(control.lockedSince > Date.now() - 60_000); assert.deepEqual(Object.keys(control), ["lockedSince", "pausedSince", "notice"]);
  const d = ok(await unlock(B)); assert.equal(d.paused, true, "it was paused before the lock"); assert.equal((await superBrand(B)).paused.reason, "Hushpause"); assert.equal((await superBrand(B)).notice, null, "the message goes with the lock");
});
test("lock: locking twice, a restart and a roll back leave it right", async () => {
  const B = await brandOf("Twice Co"); await contest(B, "Twice cup");
  ok(await lock(B, "One")); assert.equal(readFileDb(DB_FILE).brands[B].locked.reason, "One", "stored before it says so"); const at = (await superBrand(B)).locked.at; ok(await lock(B, "Two"));
  assert.deepEqual((await superBrand(B)).locked, { at, reason: "Two" });
  await stop();
  assert.ok(readFileDb(DB_FILE).brands[B].paused.byLock);
  editRow("brand", "brands", B, (x) => { delete x.paused; }); // the release before the lock can resume it: the pause is gone, the lock is still on the row
  assert.equal(readFileDb(DB_FILE).brands[B].paused, undefined);
  await start();
  assert.equal((await state(null, B)).brand.paused, true, "paused again at start");
  const r = ok(await unlock(B)); assert.deepEqual([r.locked, r.paused], [false, false]); assert.equal((await state(null, B)).brand.paused, false);
});
test("lock: a request that was already on its way is refused when its body arrives after the lock or the pause", async () => {
  const B = await brandOf("Slow Co"), own = await signedInAdmin("slow@brand.test", B), p = await player("slow-p@test.local"), cid = await contest(B, "Slow cup"); ok(await check(p, B)); ok(await call("/api/join", { contestId: cid }, p, B));
  const slow = (url, cookie) => { // the headers go out now, the body later
    let req; const answer = new Promise((done, no) => { req = http.request(BASE + url, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie, "X-Brand": B } }, (res) => { res.resume(); done(res.statusCode); }); req.on("error", no); req.write("{"); });
    return (body) => { req.end(JSON.stringify(body).slice(1)); return answer; };
  };
  const launchLater = slow("/api/admin/contest", own), rateLater = slow("/api/action", p);
  await new Promise((r) => setTimeout(r, 150)); ok(await lock(B));
  assert.equal(await launchLater(contestBody("Sneaked in")), 423); assert.equal(await rateLater({ type: "rating", productId: "p1", stars: 5 }), 423);
  assert.ok(!(await state(null, B)).contests.some((c) => c.name === "Sneaked in"));
});
test("lock: no AI questions for anyone; a contest still ends on its date and pays", async () => {
  const B = await brandOf("End Co"), cid = await contest(B, "End cup", { quiz: { enabled: true } }), p = await player("end@test.local");
  ok(await check(p, B)); ok(await call("/api/join", { contestId: cid }, p, B)); ok(await call("/api/action", { type: "rating", productId: "p1", stars: 5 }, p, B));
  ok(await lock(B));
  for (const [route, body] of [["pool/refill", { id: cid }], ["quiz-preview", { topic: "mix", difficulty: "easy" }]]) { const r = await call(`/api/admin/${route}`, body, admin, B); assert.equal(r.status, 423, route); assert.match(r.data.error, /[Uu]nlock it in \/super/); }
  await stop();
  editRow("contest", "contests", cid, (x) => { x.endsAt = Date.now() - 1000; });
  await start();
  for (let i = 0; i < 40 && (await state(p, B)).me.coins === 500; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal((await state(p, B)).me.coins, 550, "the prize is paid into the locked League");
  assert.equal((await superBrand(B)).lockFacts.coins, 550);
});

// ---------- Contract ----------
test("contract: dates, paid and the note are checked and kept; the list shows what needs a look", async () => {
  const B = await brandOf("Term Co"), set = (x) => call("/api/super/brand/contract", { id: B, ...x }, admin), list = async () => ok(await call("/api/super/overview", null, admin)).contracts.find((c) => c.id === B)?.text;
  assert.equal(await list(), undefined, "nobody can use it yet");
  await signedInAdmin("term@brand.test", B); assert.equal(await list(), "No end date set");
  for (const bad of [{ endsOn: "2027-02-30" }, { endsOn: "31/01/2027" }, { paid: "yes" }]) assert.equal((await set(bad)).status, 400, JSON.stringify(bad));
  const tz = "America/New_York", day = (n) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(Date.now() + n * DAY);
  ok(await set({ endsOn: day(40), paid: false, note: "Trial" }));
  const paidAt = (await superBrand(B)).contract.paidAt; assert.equal(await list(), "Not paid, marked 0 days ago");
  await new Promise((r) => setTimeout(r, 20)); ok(await set({ note: "Trial, part 2" }));
  let k = (await superBrand(B)).contract; assert.equal(k.paidAt, paidAt, "a new note doesn't restart 'since when'"); assert.equal(k.endsOn, day(40), "a field left out stays"); assert.equal(k.daysLeft, 40);
  ok(await set({ paid: false, note: "Trial, part 3" })); assert.equal((await superBrand(B)).contract.paidAt, paidAt, "nor does saving the same answer again, as the page does");
  ok(await set({ paid: true })); assert.equal(await list(), undefined);
  ok(await set({ endsOn: day(1) })); assert.match(await list(), /^1 day left, until /); ok(await set({ endsOn: day(0) })); assert.equal(await list(), "Today is the last day"); ok(await set({ endsOn: day(-3) })); assert.match(await list(), /^Ended 3 days ago/);
  ok(await lock(B)); assert.equal(await list(), "Locked for 0 days"); ok(await unlock(B));
  ok(await set({ endsOn: "", paid: null, note: "" })); assert.equal((await superBrand(B)).contract, null);
  assert.ok(!ok(await call("/api/super/overview", null, admin)).contracts.some((c) => ["glowcart", "apple"].includes(c.id)), "our own demos have no contract");
});
test("contract: no contest can be set to end after the last day, by the brand or by us; a running one can still be corrected", async () => {
  const B = await brandOf("Last Co"), own = await signedInAdmin("last@brand.test", B), set = (endsOn) => call("/api/super/brand/contract", { id: B, endsOn }, admin), tz = "America/New_York";
  ok(await call("/api/super/brand/contract", { id: B, paid: false, note: "Hushnote" }, admin));
  const day = (n) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(Date.now() + n * DAY), long = await contest(B, "Long one", { days: 60 });
  ok(await set(day(10)));
  for (const c of [own, admin]) { const r = await launch(B, "Too long", { days: 11 }, c); assert.equal(r.status, 400); assert.match(r.data.error, /at most/); assert.match(r.data.error, /can last 10 days/); assert.doesNotMatch(r.data.error, /paid|Hushnote/); }
  ok(await launch(B, "Fits", { days: 10 }, own));
  assert.equal((await launch(B, "Longer", { id: long, days: 11 }, own)).status, 400);
  ok(await set(day(1))); // less than a new contest's usual 7 days
  ok(await launch(B, "Long one, fixed", { id: long, days: undefined }, own)); // no new end date: a wrong prize can be put right
  assert.equal((await launch(B, "Shorter", { id: long, days: 2 }, own)).status, 400); ok(await launch(B, "Shorter", { id: long, days: 1 }, own));
  const zone = async (timeZone) => ok(await call("/api/admin/brand", { name: "Last Co", facts: ["One fact here", "Two facts here", "Three facts here"], timeZone }, own, B));
  await zone("Pacific/Kiritimati"); // the first zone to reach a new day
  ok(await set("")); // so that the next date is a new one, whatever day it is in New York
  ok(await set(new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Kiritimati" }).format(Date.now())));
  await zone("Etc/GMT+12"); // the last one: a day or more behind
  ok(await call("/api/super/brand/contract", { id: B, endsOn: (await superBrand(B)).contract.endsOn, paid: true, note: "" }, admin)); // the page sends the same date again
  assert.equal((await superBrand(B)).contract.timeZone, "Pacific/Kiritimati", "the brand can't move the last day with its own time zone");
  const r = await launch(B, "One more", { days: 1 }, own); assert.equal(r.status, 400); assert.match(r.data.error, /no contest can be launched now/);
});

// ---------- Record of steps ----------
test("record: who changed what, in words, for Credexon only; no secrets and nothing about shoppers", async () => {
  const B = await brandOf("Log Co"), own = await signedInAdmin("log@brand.test", B), key = await keyOf(B), testKey = await keyOf(B, true), cid = await contest(B, "Log cup", { prizes: [{ upTo: 1, note: "Tote bag", kind: "goodie" }], scoring: { review: 5 } });
  const p = await player("log-p@test.local"); ok(await check(p, B)); ok(await call("/api/join", { contestId: cid }, p, B)); ok(await call("/api/action", { type: "review", productId: "p1", text: "SECRETreview ".repeat(31) }, p, B));
  ok(await call("/api/admin/product", { name: "Lamp", price: 5 }, own, B));
  const lamp = (await state(null, B)).products.find((x) => x.name === "Lamp").id; ok(await call("/api/admin/product/delete", { id: lamp }, own, B));
  ok(await call("/api/admin/contest/end", { id: cid }, own, B));
  ok(await call("/api/admin/winners/update", { contestId: cid, rank: 1, status: "sent", staffNote: "SECRETaddress" }, own, B));
  ok(await call("/api/admin/codes", { name: "Ten off", codes: "SECRET-CODE-1\nSECRET-CODE-2" }, own, B));
  ok(await call("/api/admin/password", { password: "SECRETpassword" }, own, B));
  ok(await call("/api/admin/api/webhook", { url: "https://hooks.example.com/SECRETpath" }, own, B));
  const review = ok(await call("/api/admin/reviews", null, own, B)).reviews[0].id; ok(await call("/api/admin/reviews/delete", { id: review }, own, B));
  ok(await call("/api/admin/brand", { name: "Log Company", facts: ["One fact here", "Two facts here", "Three facts here"], timeZone: "Asia/Kolkata" }, own, B));
  ok(await v1(key, "/catalog", { products: [{ id: "a", name: "A", price: 1 }] }, "PUT")); ok(await v1(testKey, "/catalog", { products: [{ id: "a", name: "A", price: 1 }, { id: "b", name: "B", price: 1 }] }, "PUT"));
  assert.equal((await call("/api/admin/product/delete", { id: "nope" }, own, B)).status, 404); // refused: not a step
  ok(await call("/api/super/brand/contract", { id: B, endsOn: "2031-03-31" }, admin)); ok(await call("/api/super/brand/contract", { id: B, endsOn: "2031-04-30", paid: true }, admin)); ok(await lock(B, "Didn't pay")); ok(await unlock(B));
  ok(await call("/api/super/admins/remove", { email: "log@brand.test" }, admin)); // names no brand: all of theirs
  const all = await steps(B), what = all.map((s) => s.what).reverse();
  assert.deepEqual(what, ["Brand added", "Brand admin invited: log@brand.test", "Live API key made", "Test API key made", "Contest launched: Log cup, 7 days", "Product added: Lamp", "Product removed: Lamp", "Contest ended by hand, prizes paid: Log cup",
    "Goodie of winner #1 in Log cup: sent", 'Discount codes, list "Ten off": 2 added', "Set their own admin password", "Webhook set to hooks.example.com", "A review deleted", "Brand profile saved, name Log Co → Log Company, time zone America/New_York → Asia/Kolkata",
    "Catalog replaced through the API: 1 products", "Contract: none → until 31 March 2031", "Contract: until 31 March 2031 → until 30 April 2031, paid", "League locked: Didn't pay", "League unlocked", "Brand admin removed: log@brand.test"]);
  assert.deepEqual(all.find((s) => s.what === "Product added: Lamp"), { ...all.find((s) => s.what === "Product added: Lamp"), side: "Brand", who: "log@brand.test" });
  assert.equal(all.find((s) => s.what === "League unlocked").side, "Credexon"); assert.deepEqual([all.find((s) => s.step.includes("v1")).side, all.find((s) => s.step.includes("v1")).who], ["Their API", ""]);
  await saved(); assert.doesNotMatch(JSON.stringify(all) + JSON.stringify((await steps("glowcart"))), /SECRET|crx_|whsec|log-p@/); assert.doesNotMatch(JSON.stringify(await steps("glowcart")), /Log Co/, "never under the default brand");
  await stop(); await start(); assert.equal((await steps(B)).length, all.length, "kept over a restart");
});
test("record: an invitation is kept even when its email can't be sent", async () => {
  const B = await brandOf("Mail Co");
  await stop(); // a copy with a made-up mail key, whose mail service refuses every email
  await start({ env: { BREVO_API_KEY: "made-up", MAIL_FROM: "x@test.local" }, preload: 'const f = globalThis.fetch; globalThis.fetch = (u, o) => (String(u).includes("brevo.com") ? Promise.resolve(new Response("{}", { status: 500 })) : f(u, o));' });
  const r = await call("/api/super/admins/invite", { email: "nomail@brand.test", brandId: B }, admin);
  await stop(); await start();
  assert.equal(r.status, 502, JSON.stringify(r.data));
  assert.ok((await steps(B)).some((s) => s.what === "Brand admin invited: nomail@brand.test"));
});

test("record: a change that stands although the database didn't confirm it has its line, and says so; lines tell what was done", async () => {
  const B = await brandOf("Fail Co"), own = await signedInAdmin("fail@brand.test", B);
  ok(await call("/api/admin/product", { name: "Lamp", price: 5 }, own, B)); const lamp = (await state(null, B)).products.find((x) => x.name === "Lamp").id;
  ok(await call("/api/admin/ad", { name: "Own ad", source: "own" }, own, B)); const ad = ok(await call("/api/admin/overview", null, own, B)).ads[0].id;
  ok(await call("/api/admin/ad/status", { id: ad, status: "live" }, own, B)); // anything but "paused" switches it on
  ok(await launch(B, "Very long", { days: 400, quiz: { enabled: true } }, own)); ok(await launch(B, "Odd", { days: "7 days, agreed until 2030" }, own));
  const cid = (await state(null, B)).contests.find((c) => c.name === "Very long").id; ok(await call("/api/admin/pool/refill", { id: cid }, own, B)); // no AI key: it answers, with nothing written
  await call("/api/admin/api/webhook/test", {}, own, B);
  await saved(); await stop();
  // A copy whose files can't be written for a while: a folder stands where each file should be.
  await start({ preload: `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; const no = () => fs.existsSync(${JSON.stringify(path.join(DIR, "full"))});
    for (const f of ["appendFileSync", "writeFileSync"]) { const was = fs[f]; fs[f] = (...a) => { if (no()) throw new Error("disk full"); return was(...a); }; }
    for (const f of ["appendFile", "writeFile"]) { const was = fs.promises[f]; fs.promises[f] = async (...a) => { if (no()) throw new Error("disk full"); return was(...a); }; } syncBuiltinESMExports();` });
  fs.writeFileSync(path.join(DIR, "full"), "");
  const quiet = errors;
  for (const r of [await lock(B, "Not paid"), await call("/api/admin/product/delete", { id: lamp }, admin, B)]) { assert.equal(r.status, 503, JSON.stringify(r.data)); assert.match(r.data.error, /This is changed, but the database hasn't confirmed it yet/); }
  fs.rmSync(path.join(DIR, "full"));
  for (let i = 0; i < 100 && !readFileDb(DB_FILE).brands[B].locked; i++) await new Promise((r) => setTimeout(r, 100));
  await saved(); errors = quiet;
  await stop(); await start();
  assert.equal((await superBrand(B)).locked.reason, "Not paid");
  assert.deepEqual((await steps(B)).map((s) => s.what).reverse(), ["Brand added", "Brand admin invited: fail@brand.test", "Product added: Lamp", "Ad campaign launched: Own ad", "Ad campaign resumed: Own ad", "Contest launched: Very long, 90 days", "Contest launched: Odd, 7 days", "Quiz questions asked for Very long: 0 sets ready", "League locked: Not paid", "Product removed: Lamp"]);
});

// ---------- Sales numbers ----------
test("sales: an order with a League coupon counts once and in full, whichever way the store reports it", async () => {
  const B = await brandOf("Sale Co"), key = await keyOf(B); ok(await v1(key, "/catalog", { products: [{ id: "a", name: "A", price: 1 }, { id: "b", name: "B", price: 1 }, { id: "c", name: "C", price: 1 }] }, "PUT"));
  ok(await call("/api/admin/shop", { name: "Mug", cost: 1, stock: 50 }, admin, B));
  const p = await player("sale@test.local"), other = await player("sale-2@test.local"); ok(await check(p, B)); ok(await check(other, B));
  const item = (await state(p, B)).shop[0].id, coupon = async () => { ok(await call("/api/redeem", { itemId: item }, p, B)); const all = (await state(p, B)).me.coupons; return all.sort((x, y) => y.t - x.t)[0].code; };
  const line = (orderId, productId, amount, couponCode, email = "sale@test.local") => v1(key, "/purchases", { orderId, productId, email, ...(amount === null ? {} : { amount }), couponCode });
  const redeem = (code, orderId, amount) => v1(key, "/coupons/redeem", { code, orderId, ...(amount === null ? {} : { amount }) });
  const setBack = (code) => call("/api/admin/coupon", { code, status: "issued" }, admin, B);
  let seen = 0, n = 0;
  const added = async (what, want, run) => { ok(await call("/api/health")); const code = await coupon(); await run(code, `S-${++n}`); const d = await superBrand(B); assert.equal(Math.round((d.couponSales - seen) * 100) / 100, want, what); assert.equal(d.couponOrders, n, `${what}: one order`); seen = d.couponSales; };
  await added("two lines", 120, async (c, o) => { ok(await line(o, "a", 70, c)); ok(await line(o, "b", 50, c)); });
  await added("the total, then its lines", 120, async (c, o) => { ok(await redeem(c, o, 120)); ok(await line(o, "a", 70, c)); ok(await line(o, "b", 50, c)); });
  await added("used without an amount, then its lines", 120, async (c, o) => { ok(await redeem(c, o, null)); ok(await line(o, "a", 70, c)); ok(await line(o, "b", 50, c)); });
  await added("the first line, the total, the other line", 120, async (c, o) => { ok(await line(o, "a", 70, c)); assert.equal(ok(await redeem(c, o, 120)).duplicate, true); ok(await line(o, "b", 50, c)); });
  await added("a free order: 0 is an amount", 0, async (c, o) => { ok(await redeem(c, o, 0)); ok(await line(o, "a", 70, c)); });
  await added("a line sent twice", 70.1, async (c, o) => { ok(await line(o, "a", 70.1, c)); assert.equal(ok(await line(o, "a", 70.1, c)).duplicate, true); });
  await added("the coupon again on another order", 70, async (c, o) => { ok(await line(o, "a", 70, c)); assert.match(ok(await line(o + "-x", "a", 33, c)).coupon.error, /already used/); });
  await added("another shopper's order", 60, async (c, o) => { ok(await line(o, "a", 20, c, "sale-2@test.local")); await saved(); ok(await line(o, "b", 40, c, "nobody@test.local")); });
  await added("the total after one line, the other line without the coupon", 120, async (c, o) => { ok(await line(o, "a", 70, c)); ok(await redeem(c, o, 120)); ok(await line(o, "b", 50)); });
  await added("a lower total after all lines (a discount)", 108, async (c, o) => { ok(await line(o, "a", 70, c)); ok(await line(o, "b", 50, c)); ok(await redeem(c, o, 108)); await saved(); ok(await redeem(c, o, 108)); });
  await added("two coupons in one order, both with its total", 120, async (c, o) => { ok(await redeem(c, o, 120)); const c2 = await coupon(); assert.equal(ok(await redeem(c2, o, 120)).duplicate, false); assert.equal(ok(await redeem(c2, o, 120)).duplicate, true); assert.equal((await redeem(c2, o + "-x", 9)).status, 409); });
  await added("two coupons, each on a line, then the total with the second", 125, async (c, o) => { const c2 = await coupon(); ok(await line(o, "a", 70, c)); ok(await line(o, "b", 50, c2)); assert.equal(Math.round(((await superBrand(B)).couponSales - seen) * 100) / 100, 120); ok(await redeem(c2, o, 125)); });
  await added("set back to unused by hand, then the same order again", 100, async (c, o) => { ok(await redeem(c, o, 100)); ok(await setBack(c)); assert.equal((await superBrand(B)).couponSales, seen); assert.equal((await superBrand(B)).couponOrders, n - 1); ok(await redeem(c, o, 100)); });
  await added("two coupons, the first set back: the order stays, on the other", 90, async (c, o) => { const c2 = await coupon(); ok(await redeem(c, o, 90)); ok(await redeem(c2, o, 90)); ok(await setBack(c)); await saved(); ok(await redeem(c2, o, 90)); });
  const hand = await coupon(); ok(await call("/api/admin/coupon", { code: hand, status: "used" }, admin, B)); ok(await setBack(hand)); assert.equal((await superBrand(B)).couponSales, seen, "marked by hand: it never had a sale"); assert.equal((await superBrand(B)).couponOrders, n);
  const t = ok(await v1(key, "/stats")); assert.equal(t.couponSales, seen); assert.equal("noAmount" in t, false, "ours, not the brand's");
  const d = await superBrand(B); assert.equal(d.ordersValue, t.purchaseValue); assert.equal(d.trackedSales, undefined, "never one number"); assert.equal(d.noAmount, 0, "every amount came in the end");
  ok(await line("N-1", "a", null)); ok(await line("N-1", "b", 0)); assert.equal((await superBrand(B)).noAmount, 1, "0 is an amount, nothing isn't");
  const c = await coupon(); ok(await redeem(c, "N-2", null)); assert.equal((await superBrand(B)).noAmount, 2); ok(await setBack(c)); assert.equal((await superBrand(B)).noAmount, 1); assert.equal((await superBrand(B)).couponOrders, n);
  await saved(); assert.equal((await call("/api/health")).data.unmarked, 0, "see [store] unmarked change lines above");
});

// ---------- Pages ----------
const page = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const fn = (file, name) => page(file).match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, "m"))?.[0] || assert.fail(`${name} in ${file}`);
test("super page: private words are left out of the client report; a slow answer never puts another brand's buttons on screen", async () => {
  const src = page("app/super.html");
  assert.match(src, /<span class="noprint">: \$\{esc\(d\.paused\.reason\)\}<\/span>/); for (const id of ["control", "steps"]) assert.match(src, new RegExp(`<div class="card noprint" id="${id}">`));
  assert.equal(src.match(/d\.locked\.reason/g).length, 1, "only on the control card"); assert.match(src, /\.noprint\{display:none!important\}/);
  const detail = { innerHTML: "", scrollIntoView() {}, insertAdjacentHTML() {} }, waiting = {};
  const open = new Function("$", "api", "document", "O", "waiting", `let selected = null, D = null; const esc = String; ${fn("app/super.html", "openBrand").replace(/const admins = [\s\S]*/, '$("detail").innerHTML = "card of " + d.id; }')} return openBrand;`)(
    () => detail, (p) => (p.includes("/brand?id=") ? new Promise((yes, no) => { waiting[p.split("id=")[1]] = { yes, no }; }) : Promise.resolve({ admins: [], steps: [] })), { querySelectorAll: () => [] }, { brands: [] }, waiting);
  const a = open("acme", true), b = open("bolt", true); assert.match(detail.innerHTML, /Loading/);
  waiting.bolt.yes({ id: "bolt" }); await b; waiting.acme.yes({ id: "acme" }); await a; assert.equal(detail.innerHTML, "card of bolt");
  const c = open("acme", true); assert.match(detail.innerHTML, /Loading/, "the old card goes at once"); waiting.acme.no(new Error("offline")); await c; assert.match(detail.innerHTML, /Couldn't open this brand: offline/);
});
test("admin page: the lock, the pause and the message are shown, as text", () => {
  const note = new Function("O", "esc", `${fn("app/admin.html", "controlNote")} return controlNote;`)({ staff: false }, (s) => String(s).replace(/</g, "&lt;"));
  assert.equal(note({}), ""); assert.match(note({ lockedSince: 1, pausedSince: 1 }), /locked this League/); assert.doesNotMatch(note({ lockedSince: 1, pausedSince: 1 }), /paused this League/); assert.match(note({ pausedSince: 1 }), /paused this League/);
  assert.match(note({ notice: "<img onerror=x>" }), /&lt;img/);
});
test("player page: at a locked League a new shopper gets one plain message, not the sign-in form again", async () => {
  const shown = [], D = { brand: { name: "Shut Co" }, check: { status: "paused", message: "This League is paused for now, so new players can't start yet." }, me: null };
  const signIn = new Function("D", "checkModal", "quizModal", "api", "esc", "checkClose", `const PLACES = null; ${fn("app/index.html", "checkForm")} ${fn("app/index.html", "signIn")} return signIn;`)(D, (h) => shown.push(h), () => assert.fail("asked to sign in again"), () => assert.fail("asked for places"), String, "[Close]");
  await signIn(); assert.equal(shown.length, 1); assert.match(shown[0], /paused for now/); assert.doesNotMatch(shown[0], /date of birth|State/i);
});
