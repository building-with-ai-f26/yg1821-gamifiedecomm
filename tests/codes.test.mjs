// Tests for a brand's own discount codes (Dec 27): pasted in under Rewards Shop, given out once each by shop items, contest prizes
// and games. Run with the rest: npm test. Own server on a spare port with a throwaway file database; no AI, no emails.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hashPassword } from "../lib/auth.js";
import { createStore, readFileDb } from "../lib/store.js";
import { readCodes } from "../lib/games.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-codes-"));
const DB_FILE = path.join(DIR, "db.json");
const PORT = 4600 + Math.floor(Math.random() * 90), BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = "admin@test.local", PW = "test-only-password-123";
let server, admin, brand, errors = "";

function start() {
  server = spawn(process.execPath, ["server.js"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: {
    ...process.env, PORT: String(PORT), HOST: "127.0.0.1", DB_FILE, NODE_ENV: "test", APP_URL: BASE, DATABASE_URL: "", ANTHROPIC_API_KEY: "", BREVO_API_KEY: "",
    ADMIN_EMAILS: ADMIN, SUPER_ADMIN_EMAILS: ADMIN, ADMIN_PASSWORD_HASH: hashPassword(PW), STORE_VERIFY: "1", BOARD_REFRESH_MS: "0" } });
  server.stderr.on("data", (d) => { errors += d; });
  return new Promise((ok, no) => { server.stdout.on("data", (d) => String(d).includes("running") && ok()); server.on("exit", (code) => no(new Error(`server exited (${code}) ${errors.slice(0, 600)}`))); });
}
const stop = () => new Promise((r) => { server.removeAllListeners("exit"); server.on("exit", r); server.kill("SIGTERM"); });
async function call(p, body, cookie, B = brand, extra = {}) {
  const res = await fetch(BASE + p, { method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(B ? { "X-Brand": B } : {}), ...extra } });
  const text = await res.text(); let data = null; try { data = JSON.parse(text); } catch {}
  return { status: res.status, data, text, cookie: (res.headers.get("set-cookie") || "").split(";")[0] };
}
const ok = (r) => { assert.equal(r.status, 200, r.text.slice(0, 300)); return r.data; };
const refused = (r, words) => { assert.equal(r.status, 400, r.text.slice(0, 300)); assert.match(r.data.error, words); };
async function player(email, B = brand) {
  const r = ok(await call("/api/auth/request", { email })), c = (await call("/api/auth/verify", { token: new URL(r.devLink).searchParams.get("token") })).cookie;
  ok(await call("/api/me/eligibility", { birthDate: "1990-05-04", country: "US", region: "US-PA" }, c, B));
  return c;
}
const me = async (c, B) => ok(await call("/api/state", null, c, B)).me;
const addCodes = (name, codes, extra = {}, B) => call("/api/admin/codes", { name, codes, ...extra }, admin, B);
const overview = async (B) => ok(await call("/api/admin/overview", null, admin, B));
const list = async (name) => (await overview()).codeLists.find((p) => p.name === name);
const contestBody = (name, prizes, extra = {}) => ({ name, days: 7, entry: { type: "free" }, prizes, scoring: { rating: 5 }, quiz: { enabled: false }, ...extra });
const saveContest = (name, prizes, extra) => call("/api/admin/contest", contestBody(name, prizes, extra), admin);
const contestId = async (name) => (await overview()).contests.find((c) => c.name === name).id;
const redeem = (c, itemId, requestId) => call("/api/redeem", { itemId, requestId }, c);
async function shopItem(name, extra = {}) { ok(await call("/api/admin/shop", { name, category: "Coupons", emoji: "🎟️", cost: 100, stock: 5, ...extra }, admin)); return (await overview()).shop.find((i) => i.name === name); }

before(async () => {
  await start(); admin = (await call("/api/auth/admin-login", { email: ADMIN, password: PW }, null, null)).cookie;
  brand = ok(await call("/api/super/brand/new", { name: "Codes Co" }, admin, null)).id;
  ok(await call("/api/admin/product", { name: "Second thing", price: 5, category: "Things" }, admin));
});
after(async () => { await stop(); if (errors) console.error("SERVER ERRORS\n" + errors.slice(0, 3000)); fs.rmSync(DIR, { recursive: true, force: true }); });

test("readCodes: one per line, kept as pasted; anything else is refused with its line number", () => {
  assert.deepEqual(readCodes("Discount code\r\nsave-7K2q\r\n\r\n\"SAVE_9\"\nSAVE-7k2Q\nold1", ["OLD1"]), { codes: ["save-7K2q", "SAVE_9"], repeats: 2 });
  assert.match(readCodes("abC123,0,active").error, /^Line 1: "abC123,0,active"/);
  assert.match(readCodes("GOOD-1\nGOOD-2 GOOD-3").error, /^Line 2/);
  assert.match(readCodes("GOOD-1\nab").error, /^Line 2/); assert.match(readCodes("GOOD-1\n" + "x".repeat(41)).error, /^Line 2/);
  assert.match(readCodes("GOOD-1\nwin-a1b2c3").error, /looks like a League code/);
  assert.match(readCodes("GOOD-1\nकोड-१").error, /^Line 2/);
  assert.deepEqual(readCodes("GOOD-1\ncode"), { codes: ["GOOD-1", "code"], repeats: 0 }, "a title only counts on the first line");
  assert.deepEqual(readCodes(null), { codes: [], repeats: 0 });
});

test("shop: an item gives each code once, exactly as pasted; players never learn the list or the codes left", async () => {
  assert.equal(ok(await addCodes("20% off", "save-Aa1\nsave-Bb2")).added, 2);
  const pool = (await list("20% off")).id, item = await shopItem("20% off your order", { pool, stock: 9 });
  assert.equal(item.stock, 0, "an older release would say sold out"); assert.equal(item.free, 2);
  const a = await player("a@test.local"), b = await player("b@test.local"), seen = await call("/api/state", null, a);
  assert.equal(seen.data.shop.find((i) => i.id === item.id).stock, 2);
  assert.ok(!/"pool"|save-Aa1|save-Bb2|20-off/.test(seen.text));
  const first = ok(await redeem(a, item.id, "tap-1"));
  assert.equal(first.code, "save-Aa1");
  assert.ok(readFileDb(DB_FILE).brands[brand].codePools[pool].given === 1, "saved before the shopper sees it");
  assert.deepEqual([(ok(await redeem(a, item.id, "tap-1"))).code, (await list("20% off")).given], ["save-Aa1", 1], "a double tap takes no second code");
  const coins = [(await me(a)).coins, (await me(b)).coins];
  const last = await Promise.all([redeem(a, item.id, "tap-2"), redeem(b, item.id, "tap-3")]);
  assert.deepEqual(last.map((r) => r.status).sort(), [200, 400]);
  assert.match(last.find((r) => r.status === 400).data.error, /Out of stock/);
  const now = [(await me(a)).coins, (await me(b)).coins];
  assert.equal(coins[0] + coins[1] - now[0] - now[1], 100, "only the one who got it paid");
  ok(await call("/api/admin/shop", { ...item, stock: 7, cost: 90 }, admin));
  assert.equal((await overview()).shop.find((i) => i.id === item.id).stock, 0, "a price change keeps it linked");
  ok(await call("/api/admin/shop", { ...item, pool: "", stock: 3 }, admin));
  assert.match(ok(await redeem(b, item.id, "tap-4")).code, /^CRX-/, "unlinked: League codes again");
  for (const bad of ["nope", "constructor", "__proto__"]) refused(await call("/api/admin/shop", { name: "X", cost: 1, pool: bad }, admin), /isn't there/);
  assert.deepEqual(ok(await call("/api/super/overview", null, admin, null)).ledger.mismatches, []);
});

test("codes: no repeats across lists, no mixed-up lists, limits, replace, and only the brand's own admin", async () => {
  refused(await addCodes("$20 off", "NEW-1"), /too close to "20% off"/);
  refused(await addCodes("Other", "SAVE-AA1"), /already added these codes, to the list "20% off"/);
  assert.deepEqual((({ added, repeats }) => [added, repeats])(ok(await addCodes("Other", "SAVE-AA1\nOTHER-1"))), [1, 1]);
  refused(await addCodes("Other", "OTHER-2\nOTHER-3,used"), /^Line 2/); assert.equal((await list("Other")).total, 1, "nothing from a refused paste is kept");
  refused(await addCodes("😀", "ZZZ-1"), /name/);
  const big = Array.from({ length: 5000 }, (_, i) => "B".repeat(35) + String(i).padStart(5, "0")).join("\n");
  assert.equal(ok(await addCodes("Big", big)).added, 5000, "5,000 codes of 40 characters fit in one paste");
  refused(await addCodes("Big", "ONE-MORE"), /up to 5,000/);
  const r = ok(await addCodes("Big", "FRESH-1\nFRESH-2", { replace: true })); assert.deepEqual([r.added, r.removed], [2, 5000]);
  assert.equal(ok(await addCodes("Big", big.split("\n")[0])).added, 1, "a removed code can come back");
  ok(await call("/api/super/admins/invite", { email: "nike@test.local", brandId: "nike" }, admin, null));
  const link = ok(await call("/api/auth/request", { email: "nike@test.local" })).devLink, other = (await call("/api/auth/verify", { token: new URL(link).searchParams.get("token") })).cookie;
  assert.equal((await call("/api/admin/codes", { name: "Big", codes: "HACK-1" }, other)).status, 403);
});

test("contest: launch needs a code for every winning rank, and keeps them from the shop", async () => {
  ok(await addCodes("Prize codes", "PRIZE-001-AAA\nPRIZE-002-BBB"));
  const pool = (await list("Prize codes")).id, prize = { upTo: 3, coins: 0, note: "30% off", pool };
  refused(await saveContest("Cup", [prize]), /need 3 codes .* 2 are free\. Add 1 more/);
  refused(await saveContest("Cup", [{ ...prize, kind: "goodie" }]), /Coupon/); refused(await saveContest("Cup", [{ ...prize, note: "" }]), /what your codes give/);
  refused(await saveContest("Cup", [{ ...prize, pool: "constructor" }]), /isn't there/);
  ok(await addCodes("Prize codes", "PRIZE-003-CCC"));
  const item = await shopItem("30% off", { pool }); assert.equal(item.free, 3);
  ok(await saveContest("Cup", [prize]));
  const id = await contestId("Cup"), l = await list("Prize codes"); assert.deepEqual([l.left, l.promised, l.free], [3, 3, 0]);
  const p = await player("c1@test.local"), q = await player("c2@test.local"), seen = await call("/api/state", null, p);
  assert.equal(seen.data.shop.find((i) => i.id === item.id).stock, 0); assert.ok(!seen.text.includes('"pool"'));
  assert.equal(seen.data.contests.find((c) => c.id === id).prizes[0].kind, "coupon");
  refused(await redeem(p, item.id, "x"), /Out of stock/);
  ok(await saveContest("Cup", [prize], { id })); // its own codes don't count against it
  refused(await saveContest("Cup 2", [{ ...prize, upTo: 1 }]), /need 1 code .* 0 are free/);
  refused(await addCodes("Prize codes", "ONLY-ONE-1", { replace: true }), /need 3 codes/);
  assert.equal(ok(await addCodes("Prize codes", "SWAP-0001-AAA\nSWAP-0002-BBB\nSWAP-0003-CCC", { replace: true })).removed, 3, "expired codes can be swapped while the contest runs");
  for (const [c, n] of [[p, 2], [q, 1]]) { ok(await call("/api/join", { contestId: id }, c)); const products = (await call("/api/state", null, c)).data.products; for (let i = 0; i < n; i++) ok(await call("/api/action", { type: "rating", productId: products[i].id, stars: 5 }, c)); }
  const ended = await call("/api/admin/contest/end", { id }, admin); ok(ended);
  assert.deepEqual([(await me(p)).coupons[0].code, (await me(q)).coupons[0].code], ["SWAP-0001-AAA", "SWAP-0002-BBB"]);
  assert.deepEqual((({ given, promised, free }) => [given, promised, free])(await list("Prize codes")), [2, 0, 1], "the third rank's code is free again");
  // Admin sees only the ends of a given code, and can't mark it used: the store's checkout knows it, League doesn't.
  const pages = [ended, ...await Promise.all(["overview", "reports", "winners"].map((x) => call("/api/admin/" + x, null, admin)))];
  for (const r of pages) assert.ok(!/SWAP-000|save-Aa1/.test(r.text), r.text.match(/.{40}(SWAP-000|save-Aa1).{20}/)?.[0]);
  const w = pages[3].data.winners.filter((x) => x.contest === "Cup"); assert.deepEqual(w.map((x) => [x.code, x.status]), [["SWA…AAA", "issued"], ["SWA…BBB", "issued"]]);
  const rep = pages[2].data; assert.ok(rep.coupons.find((k) => k.code === "SWA…AAA").own); assert.equal(rep.couponTotals.own, 4);
  assert.equal((await call("/api/admin/coupon", { code: "SWAP-0001-AAA", status: "used" }, admin)).status, 404);
  const key = ok(await call("/api/admin/api/key/new", {}, admin)).key, v1 = await call("/api/v1/brand/coupons?code=SWAP-0001-AAA", null, null, null, { Authorization: `Bearer ${key}` });
  assert.equal(v1.status, 404, "the client API still answers only for League codes");
});

test("contest: a winner with no code left waits, isn't counted as issued, and gets the next code added", async () => {
  ok(await addCodes("Late", "LATE-0001-AAA")); const pool = (await list("Late")).id;
  ok(await saveContest("Late cup", [{ upTo: 1, coins: 10, note: "Free tote", kind: "coupon", pool }]));
  const id = await contestId("Late cup"), p = await player("late@test.local"); ok(await call("/api/join", { contestId: id }, p)); ok(await call("/api/action", { type: "rating", productId: (await call("/api/state", null, p)).data.products[0].id, stars: 4 }, p));
  await stop();
  const s = await createStore({ file: DB_FILE }), db = await s.load(); db.brands[brand].codePools[pool].codes = []; s.save(db); s.checkAll(true); await s.close(); // what two copies running at once could leave
  await start();
  const issued = async () => ok(await call("/api/admin/reports", null, admin)).couponTotals.issued, before = await issued();
  ok(await call("/api/admin/contest/end", { id }, admin));
  const k = (await me(p)).coupons[0]; assert.deepEqual([k.code, k.waiting, (await me(p)).coins], [null, id, 510]);
  assert.equal(await issued(), before); assert.equal((await list("Late")).waiting, 1);
  const status = async () => { const w = ok(await call("/api/admin/winners", null, admin)).winners.find((x) => x.contest === "Late cup"); return [w.status, w.code]; };
  assert.deepEqual(await status(), ["waiting", null]);
  assert.equal(ok(await addCodes("Late", "LATE-0002-BBB\nLATE-0003-CCC")).sent, 1);
  assert.deepEqual([(await me(p)).coupons[0].code, await status(), await issued()], ["LATE-0002-BBB", ["issued", "LAT…BBB"], before + 1]);
  await stop(); await start();
  assert.equal((await me(p)).coupons[0].code, "LATE-0002-BBB", "still there after a restart");
  const h = ok(await call("/api/health")); assert.deepEqual([h.failedSaves, h.rowsSetAside, h.unmarked], [0, 0, 0], errors);
});

test("games: the wheel can't take a code kept for a live contest; it lands on Try again", async () => {
  ok(await addCodes("Wheel", "WHEEL-01-AAA", {}, "apple")); const pool = (await overview("apple")).codeLists[0].id;
  const g = ok(await call("/api/admin/games", null, admin, "apple")).games.spin, { name, avgPayout, couponChance, odds, paidToday, stats, ...base } = g;
  ok(await call("/api/admin/games", { game: "spin", config: { ...base, cost: 1, daily: 50, segments: [{ label: "Try again", kind: "none", weight: 1 }, { label: "Gift", kind: "coupon", coupon: "Gift", pool, weight: 1000 }] } }, admin, "apple"));
  ok(await call("/api/admin/contest", contestBody("Wheel cup", [{ upTo: 1, coins: 0, note: "10% off", pool }]), admin, "apple"));
  const link = ok(await call("/api/auth/request", { email: "wheel@test.local" })).devLink, p = (await call("/api/auth/verify", { token: new URL(link).searchParams.get("token") }, null, "apple")).cookie;
  for (let i = 0; i < 6; i++) assert.equal(ok(await call("/api/games/play", { game: "spin" }, p, "apple")).prize.kind, "none");
});

test("codes: a copied column title, a date or a status is never taken for a code", () => {
  for (const title of ["coupon_code", "Discount code", "discount-codes", "couponcode", "Voucher", "Name", "Codes"]) assert.deepEqual(readCodes(`${title}\nZZ-1`), { codes: ["ZZ-1"], repeats: 0 }, title);
  for (const no of ["2026-12-27", "active", "Used", "TRUE"]) assert.match(readCodes(`ZZ-1\n${no}`).error, /^Line 2: .*doesn't look like a code/, no);
});

test("codes: a page opened before a deploy, which knows no code lists, leaves a prize's and an item's list as they are", async () => {
  ok(await addCodes("Old tab", "OT-1\nOT-2\nOT-3")); const pool = (await list("Old tab")).id;
  const item = await shopItem("Old tab item", { pool }), prize = { upTo: 1, coins: 0, note: "Old tab prize", kind: "coupon" };
  ok(await saveContest("Old tab cup", [{ ...prize, pool }])); const id = await contestId("Old tab cup");
  const now = async () => { const o = await overview(); return [o.contests.find((c) => c.id === id).prizes[0].pool, o.shop.find((i) => i.id === item.id).pool]; };
  ok(await saveContest("Old tab cup 2", [prize], { id })); ok(await call("/api/admin/shop", { id: item.id, name: "Old tab item", cost: 120 }, admin));
  assert.deepEqual(await now(), [pool, pool]);
  ok(await saveContest("Old tab cup 3", [{ ...prize, pool: "" }], { id })); ok(await call("/api/admin/shop", { id: item.id, name: "Old tab item", cost: 120, pool: "" }, admin));
  assert.deepEqual(await now(), [undefined, undefined], "today's page sends an empty list to take it off");
});

test("codes: added to the wrong list, they can be taken out and moved, but not while a live contest needs them", async () => {
  ok(await addCodes("Ten off", "MOVE-1\nMOVE-2")); ok(await addCodes("Twenty off", "TW-1"));
  const ten = (await list("Ten off")).id;
  refused(await addCodes("Twenty off", "MOVE-1\nMOVE-2"), /already added these codes, to the list "Ten off"/);
  refused(await addCodes("Ten off", ""), /No codes found/);
  ok(await saveContest("Needs ten", [{ upTo: 1, coins: 0, note: "10% off", kind: "coupon", pool: ten }]));
  refused(await addCodes("Ten off", "", { replace: true }), /live contests need 1 code/);
  ok(await call("/api/admin/contest/end", { id: await contestId("Needs ten") }, admin));
  assert.equal(ok(await addCodes("Ten off", "", { replace: true })).removed, 2);
  assert.equal(ok(await addCodes("Twenty off", "MOVE-1\nMOVE-2")).added, 2);
});

test("codes: when a redemption can't be saved the shopper is told, keeps the coins, and the code goes to somebody else later", { skip: process.getuid?.() === 0 && "root can write to a read-only file" }, async () => {
  ok(await addCodes("Fragile", "FR-1\nFR-2")); const pool = (await list("Fragile")).id, item = await shopItem("Fragile item", { pool });
  const a = await player("fragile-a@test.local"), b = await player("fragile-b@test.local"), before = await me(a), files = [DB_FILE, DB_FILE + ".log.jsonl"];
  await new Promise((r) => setTimeout(r, 300)); // everything so far is written
  for (const f of files) fs.chmodSync(f, 0o444);
  let tries;
  try { tries = await Promise.all([redeem(a, item.id, "same-tap"), redeem(a, item.id, "same-tap")]); } finally { for (const f of files) fs.chmodSync(f, 0o644); }
  for (const r of tries) { assert.equal(r.status, 503, r.text.slice(0, 200)); assert.ok(!r.text.includes("FR-"), "the code isn't shown"); assert.match(r.data.error, /nothing was taken/); }
  const now = await me(a);
  assert.deepEqual([now.coins, now.coupons.length, now.history.length], [before.coins, before.coupons.length, before.history.length]);
  assert.deepEqual([now.stats.coinsEarned, now.stats.coinsSpent], [before.stats.coinsEarned, before.stats.coinsSpent]);
  assert.deepEqual([(await list("Fragile")).given, (await list("Fragile")).free], [0, 2]);
  const got = [ok(await redeem(b, item.id)).code, ok(await redeem(a, item.id, "same-tap")).code];
  assert.deepEqual(got.toSorted(), ["FR-1", "FR-2"], "both codes are still there, one each");
  assert.equal(ok(await call("/api/super/overview", null, admin, null)).ledger.mismatches.length, 0);
  assert.equal((await me(a)).coins, before.coins - 100);
  errors = errors.replace(/.*save failed.*\n/g, ""); // expected here
});

test("codes: when a wheel prize can't be saved the player keeps the coins and the play, and the code stays free", { skip: process.getuid?.() === 0 && "root can write to a read-only file" }, async () => {
  for (const c of (await overview("apple")).contests.filter((x) => x.name === "Wheel cup")) ok(await call("/api/admin/contest/end", { id: c.id }, admin, "apple"));
  const link = ok(await call("/api/auth/request", { email: "wheel-2@test.local" })).devLink, p = (await call("/api/auth/verify", { token: new URL(link).searchParams.get("token") }, null, "apple")).cookie;
  const spin = async () => ok(await call("/api/admin/games", null, admin, "apple")).games.spin, free = async () => (await overview("apple")).codeLists[0].free;
  const before = await me(p, "apple"), stats = (await spin()).stats, files = [DB_FILE, DB_FILE + ".log.jsonl"];
  assert.equal(await free(), 1); await new Promise((r) => setTimeout(r, 300));
  const play = () => call("/api/games/play", { game: "spin" }, p, "apple");
  let r; for (const f of files) fs.chmodSync(f, 0o444);
  // The gift is 1000 to 1; the rare "Try again" pays nothing and isn't what is tested here.
  try { r = await play(); if (r.status === 200) r = await play(); } finally { for (const f of files) fs.chmodSync(f, 0o644); }
  assert.equal(r.status, 503, r.text.slice(0, 200)); assert.ok(!r.text.includes("WHEEL-01"));
  const now = await me(p, "apple");
  assert.ok(before.coins - now.coins <= 1 && now.coupons.length === 0, "nothing taken for the failed play");
  assert.equal(await free(), 1); assert.equal((await spin()).stats.coupons, stats.coupons);
  let won; for (let i = 0; i < 5 && !won; i++) won = ok(await play()).prize.code;
  assert.equal(won, "WHEEL-01-AAA", "the next play wins the same code");
  assert.equal(ok(await call("/api/super/overview", null, admin, null)).ledger.mismatches.length, 0);
  errors = errors.replace(/.*save failed.*\n/g, "");
});

test("codes: staff and the client API see how many coupons are the brand's own codes", async () => {
  const b = ok(await call("/api/super/overview", null, admin, null)).brands.find((x) => x.id === brand);
  assert.ok(b.couponsOwn >= 2 && b.couponsOwn <= b.couponsIssued, JSON.stringify([b.couponsOwn, b.couponsIssued]));
});

test("private demo: real discount codes are refused", async () => {
  const id = ok(await call("/api/super/private-demo/new", { name: "Prospect Ltd", industry: "Gifts", facts: "One fact.\nTwo facts.\nThree facts.", products: Array.from({ length: 8 }, (_, i) => `Thing ${i}, ${i + 5}, Gifts`).join("\n") }, admin, null)).id;
  assert.equal((await addCodes("Real", "REAL-1", {}, id)).status, 400);
});
