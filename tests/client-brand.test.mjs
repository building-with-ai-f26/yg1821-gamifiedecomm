// Tests for what only client brands do (pilot batches 2 and 3, Dec 26): the age and place check, prize types and the
// winner list. Run with the rest: npm test. Own server on a spare port with a throwaway file database; no AI, no emails.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hashPassword } from "../lib/auth.js";
import { readFileDb } from "../lib/store.js";
import { COUNTRIES, ageOn, readPlace, placeName, isOpen, excludableName, minAge } from "../lib/places.js";
import { isMoney, prizeKind } from "../lib/prizes.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-client-"));
const DB_FILE = path.join(DIR, "db.json");
const PORT = 4400 + Math.floor(Math.random() * 90), BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = "admin@test.local", PW = "test-only-password-123";
let server, errors = "";

function start() {
  server = spawn(process.execPath, ["server.js"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: {
    ...process.env, PORT: String(PORT), HOST: "127.0.0.1", DB_FILE, NODE_ENV: "test", APP_URL: BASE, DATABASE_URL: "", ANTHROPIC_API_KEY: "", BREVO_API_KEY: "",
    ADMIN_EMAILS: ADMIN, SUPER_ADMIN_EMAILS: ADMIN, ADMIN_PASSWORD_HASH: hashPassword(PW), STORE_VERIFY: "1", BOARD_REFRESH_MS: "0" } });
  server.stderr.on("data", (d) => { errors += d; });
  return new Promise((ok, no) => { server.stdout.on("data", (d) => String(d).includes("running") && ok()); server.on("exit", (code) => no(new Error(`server exited (${code}) ${errors.slice(0, 600)}`))); });
}
const stop = () => new Promise((r) => { server.removeAllListeners("exit"); server.on("exit", r); server.kill("SIGTERM"); });
async function call(p, body, cookie, brand, extra = {}) {
  const res = await fetch(BASE + p, { method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(brand ? { "X-Brand": brand } : {}), ...extra } });
  return { status: res.status, data: await res.json().catch(() => null), cookie: (res.headers.get("set-cookie") || "").split(";")[0] };
}
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
const state = async (cookie, brand) => ok(await call("/api/state", null, cookie, brand));
const v1 = (key, p, body) => call("/api/v1" + p, body, null, null, { Authorization: `Bearer ${key}` });
async function player(email) {
  const r = ok(await call("/api/auth/request", { email }));
  return (await call("/api/auth/verify", { token: new URL(r.devLink).searchParams.get("token") })).cookie;
}
const check = (cookie, brand, answers = {}) => call("/api/me/eligibility", { birthDate: "1990-05-04", country: "US", region: "US-PA", ...answers }, cookie, brand);
const saved = async () => { await new Promise((r) => setTimeout(r, 250)); return readFileDb(DB_FILE); }; // saves are written in batches
const savedUser = async (email) => Object.values((await saved()).users).find((u) => u.email === email);
const yearsAgo = (n) => `${new Date().getFullYear() - n}-01-01`;

let admin;
const brandOf = async (name) => ok(await call("/api/super/brand/new", { name }, admin)).id;
const keyOf = async (brand) => ok(await call("/api/admin/api/key/new", {}, admin, brand)).key;
async function contest(brand, name, extra = {}) {
  ok(await call("/api/admin/contest", { name, days: 7, entry: { type: "free" }, prizes: [{ upTo: 1, coins: 50 }], scoring: { rating: 5 }, quiz: { enabled: false }, ...extra }, admin, brand));
  return (await state(null, brand)).contests.find((c) => c.name === name).id;
}
const rate = (cookie, brand) => call("/api/action", { type: "rating", productId: "p1", stars: 4 }, cookie, brand);

before(async () => { await start(); admin = (await call("/api/auth/admin-login", { email: ADMIN, password: PW })).cookie; });
after(async () => { await stop(); if (errors) console.error("SERVER ERRORS\n" + errors.slice(0, 3000)); fs.rmSync(DIR, { recursive: true, force: true }); });

// ---------- lib/places.js and lib/prizes.js ----------
test("places: age on the day before, the day of and after a birthday, 29 February, and dates that aren't real", () => {
  assert.equal(ageOn("2013-12-27", "2026-12-26"), 12, "the day before turning 13");
  assert.equal(ageOn("2013-12-26", "2026-12-26"), 13, "on the birthday");
  assert.equal(ageOn("2012-02-29", "2025-02-28"), 12); assert.equal(ageOn("2012-02-29", "2025-03-01"), 13);
  assert.equal(ageOn("2026-12-26", "2026-12-26"), 0);
  for (const bad of ["2013-02-30", "2013-13-01", "2027-01-01", "1890-01-01", "13-01-2013", "2013-1-1", "", null, undefined, {}]) assert.equal(ageOn(bad, "2026-12-26"), null, String(bad));
});
test("places: every US state, DC and territory, every Indian state and union territory, each code once", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(COUNTRIES).map(([k, c]) => [k, c.regions.length])), { US: 56, IN: 36 });
  const codes = Object.values(COUNTRIES).flatMap((c) => c.regions.map((r) => r.code));
  assert.equal(new Set(codes).size, codes.length);
  for (const c of codes) assert.match(c, /^(US|IN)-[A-Z]{2}$/);
  assert.equal(minAge("US"), 13); assert.equal(minAge("IN"), 13);
  assert.equal(readPlace("US", "IN-MH"), null, "a state of another country"); assert.equal(readPlace("US", ""), null);
  for (const odd of ["constructor", "__proto__", "toString", "GB"]) { assert.equal(readPlace(odd, "x"), null, odd); assert.equal(excludableName(odd), null, odd); }
  assert.equal(placeName({ country: "IN", region: "IN-MH" }), "Maharashtra, India");
  assert.ok(isOpen({ country: "US", region: "US-NJ" })); assert.ok(!isOpen({ country: "US", region: "US-NJ" }, ["US-NJ"])); assert.ok(!isOpen({ country: "IN", region: "IN-MH" }, ["IN"]));
  assert.ok(!isOpen({ country: "other", region: null })); assert.ok(!isOpen(null));
});
test("prizes: money and near-money are spotted; coupons, goodies and amounts off are not", () => {
  for (const t of ["$500", "500 USD", "₹1,000", "Rs. 500", "Win $500!", "Visa gift card", "Visa prepaid gift card", "PayPal $20", "Cash", "10% cashback", "1 lakh rupees", "Prize money", "$100 cash prize", "２００ USD"]) assert.ok(isMoney(t), t);
  for (const t of ["20% off coupon", "$20 off coupon", "Cashmere scarf", "Tote bag", "Free AirPods", "Money clip", "$50 store voucher", "Coupon (no cash value)", "2 cinema tickets", "500 ml serum", "Playing cards", "Gift card", "iPhone 15", ""]) assert.ok(!isMoney(t), t);
  assert.equal(prizeKind({ note: "Tote", kind: "coupon" }), "coupon", "what the brand said wins");
  assert.equal(prizeKind({ note: "20% off" }), "coupon"); assert.equal(prizeKind({ note: "Free AirPods" }), "goodie"); assert.equal(prizeKind({ coins: 5 }), null);
});

// ---------- Batch 2: the check ----------
test("check: demo brands never ask", async () => {
  const p = await player("demo-only@test.local");
  for (const b of ["glowcart", "apple"]) { const s = await state(p, b); assert.equal(s.check, null, b); assert.equal(s.me.coins, 500, b); }
  assert.equal((await check(p, "apple")).status, 400);
});
test("check: nothing opens at a client brand before it (no wallet, coins or event), and every route refuses", async () => {
  const B = await brandOf("Gate Co"), key = await keyOf(B), cid = await contest(B, "Gate cup", { quiz: { enabled: true } });
  ok(await call("/api/admin/shop", { name: "Mug", cost: 1, stock: 5 }, admin, B));
  const p = await player("gate@test.local"), s = await state(p, B);
  assert.equal(s.me, null); assert.equal(s.check.status, "needed");
  assert.equal(s.contests.length, 1, "they can look around");
  assert.ok(!/1[368]\b/.test(s.check.message), "the age limit isn't given away before the answer");
  assert.equal(s.check.countries.find((c) => c.code === "US").regions.length, 56);
  assert.equal((await state(null, B)).check, null, "signed out: nothing to answer yet");
  const item = s.shop.find((i) => i.name === "Mug").id;
  for (const [route, body] of [["/api/join", { contestId: cid }], ["/api/quiz/start", { contestId: cid }], ["/api/action", { type: "rating", productId: "p1", stars: 5 }], ["/api/checkin", {}],
    ["/api/ads/start", {}], ["/api/redeem", { itemId: item }], ["/api/profile", { name: "Gatey" }]]) assert.equal((await call(route, body, p, B)).status, 403, route);
  assert.equal((await call("/api/join", { contestId: cid }, p, "apple")).status, 403, "naming a demo brand doesn't get round it");
  const u = await savedUser("gate@test.local");
  assert.equal(u.wallets[B], undefined); assert.deepEqual(u.joined, {}); assert.notEqual(u.name, "Gatey");
  const events = async () => ok(await v1(key, "/brand/events")).events.filter((e) => e.type === "player.registered");
  assert.equal((await events()).length, 0); assert.equal((await v1(key, "/brand/players?email=gate@test.local")).status, 404);
  // The store's own calls treat them as not a player yet, whatever they send.
  assert.equal((await v1(key, "/brand/shoppers/context", { email: "gate@test.local", externalId: "gate-1" })).status, 404);
  assert.equal(ok(await v1(key, "/brand/purchases", { orderId: "G-1", productId: "p1", email: "gate@test.local", amount: 5 })).player, false);

  // A mistake is a plain error and costs nothing.
  for (const bad of [{ birthDate: "" }, { birthDate: "1990-02-31" }, { birthDate: "2999-01-01" }, { country: "GB", region: "GB-LN" }, { region: "" }, { region: "IN-MH" }]) assert.equal((await check(p, B, bad)).status, 400, JSON.stringify(bad));
  const r = ok(await check(p, B));
  assert.equal(r.check, null); assert.equal(r.me.coins, 500);
  assert.equal((await events()).length, 1, "the brand hears of the player only now");
  ok(await check(p, B)); // a second tap changes nothing
  assert.equal((await state(p, B)).me.coins, 500); assert.equal((await events()).length, 1);
  ok(await call("/api/join", { contestId: cid }, p, B)); ok(await rate(p, B));

  // Kept: that they passed, and the place. Not the birth date, anywhere.
  const k = (await savedUser("gate@test.local")).checks[B];
  assert.deepEqual([k.ok, k.country, k.region], [true, "US", "US-PA"]);
  assert.deepEqual(Object.keys(k).sort(), ["at", "country", "ok", "placeAt", "region"]);
  const files = fs.readdirSync(DIR).map((f) => fs.readFileSync(path.join(DIR, f), "utf8")).join("\n");
  assert.ok(!files.includes("1990-05-04"), "the birth date is never written down");
  // The place stays private: not in what other players, the brand's events or its player look-up get.
  assert.ok(!JSON.stringify([await state(null, B), ok(await v1(key, "/brand/events")), ok(await v1(key, "/brand/players?email=gate@test.local"))]).includes("US-PA"));
});
test("check: too young is final at every client brand, asks no more here, and leaves the demos alone", async () => {
  const A = await brandOf("Young A"), B = await brandOf("Young B"), p = await player("young@test.local");
  const no = await check(p, A, { birthDate: yearsAgo(12) });
  assert.equal(no.status, 200); assert.equal(no.data.check.status, "refused"); assert.equal(no.data.me, null);
  assert.ok(!/\d/.test(no.data.check.message), "a polite no, without the limit");
  assert.equal((await check(p, A)).status, 403, "no second try with an older date");
  // Brand B asks as if new (or it would show they were seen elsewhere), then says no whatever the date.
  assert.equal((await state(p, B)).check.status, "needed");
  assert.equal(ok(await check(p, B)).check.status, "refused");
  for (const b of [A, B]) { assert.equal((await state(p, b)).me, null, b); assert.equal((await rate(p, b)).status, 403, b); }
  assert.equal((await state(p, "apple")).me.coins, 500);
  const u = await savedUser("young@test.local");
  assert.deepEqual(Object.keys(u.wallets), ["apple"]); assert.deepEqual(Object.keys(u.checks[A]).sort(), ["at", "ok"], "no place kept for someone refused");
  assert.ok(!JSON.stringify(ok(await call("/api/admin/overview", null, admin, A))).includes("age_checked"), "the brand isn't told who was refused");
  await stop(); await start();
  assert.equal((await check(p, A)).status, 403, "still final after a restart");
});
test("check: a store sign-in answers it too; the store's own ids wait until then", async () => {
  const B = await brandOf("Store Gate"), key = await keyOf(B), email = "store-gate@test.local";
  const link = async (body) => new URL(ok(await v1(key, "/brand/shoppers/token", { email, ...body })).url).searchParams.get("token");
  const ck = (await call("/api/auth/verify", { token: await link({ externalId: "sg-1", metadata: { tier: "gold" } }) })).cookie;
  assert.equal((await state(ck)).check.status, "needed");
  assert.equal((await v1(key, "/brand/players?externalId=sg-1")).status, 404, "not this brand's player yet");
  ok(await call("/api/auth/verify", { token: await link({ vendorId: "v-9" }), auto: true }, ck)); // a later link adds to what waits
  assert.equal(ok(await check(ck)).me.coins, 500);
  const who = ok(await v1(key, "/brand/players?externalId=sg-1"));
  assert.deepEqual([who.email, who.vendorId, who.metadata], [email, "v-9", { tier: "gold" }]);
  const reg = ok(await v1(key, "/brand/events")).events.filter((e) => e.type === "player.registered");
  assert.equal(reg.length, 1); assert.equal(reg[0].context.externalId, "sg-1", "the first event carries the store's id");
  assert.equal((await savedUser(email)).heldExt[B], undefined);
  // Someone refused: the ids are dropped.
  const t2 = new URL(ok(await v1(key, "/brand/shoppers/token", { email: "store-young@test.local", externalId: "sg-2" })).url).searchParams.get("token");
  const young = (await call("/api/auth/verify", { token: t2 })).cookie;
  assert.equal(ok(await check(young, null, { birthDate: yearsAgo(9) })).check.status, "refused");
  assert.equal((await v1(key, "/brand/players?externalId=sg-2")).status, 404);
  assert.ok(!JSON.stringify(await savedUser("store-young@test.local")).includes("sg-2"));
});
test("places: another country can look but not play; a place changes once in 30 days", async () => {
  const B = await brandOf("Move Co"), cid = await contest(B, "Move cup"), p = await player("move@test.local");
  const r = ok(await check(p, B, { country: "other", region: "" }));
  assert.equal(r.check.status, "closed"); assert.equal(r.me, null); assert.equal(r.check.place, "Another country");
  assert.equal((await call("/api/join", { contestId: cid }, p, B)).status, 403);
  assert.equal((await savedUser("move@test.local")).wallets[B], undefined);
  const again = await check(p, B); // straight to an open state
  assert.equal(again.status, 400); assert.match(again.data.error, /once every 30 days/);
  assert.ok(r.check.changeFrom > Date.now() + 29 * 864e5);
  const q = await player("move-2@test.local");
  ok(await check(q, B, { country: "IN", region: "IN-KA" }));
  assert.equal((await call("/api/me/eligibility", { country: "IN", region: "IN-MH" }, q, B)).status, 400, "just answered");
  ok(await call("/api/me/eligibility", { country: "IN", region: "IN-KA" }, q, B)); // the same place isn't a change
});
test("excluded places: super admins only, with a reason; players there keep what they have but can't join or earn more", async () => {
  const B = await brandOf("Closed Co"), first = await contest(B, "First cup"), second = await contest(B, "Second cup");
  ok(await call("/api/admin/shop", { name: "Mug", cost: 10, stock: 5 }, admin, B));
  const nj = await player("nj@test.local"), pa = await player("pa@test.local");
  ok(await check(nj, B, { region: "US-NJ" })); ok(await check(pa, B));
  ok(await call("/api/join", { contestId: first }, nj, B)); ok(await rate(nj, B));
  const set = (body, who = admin) => call("/api/super/places", body, who);
  assert.equal((await set({ code: "US-NJ", excluded: true, reason: "x" }, pa)).status, 403);
  assert.equal((await set({ code: "US-NJ", excluded: true })).status, 400, "needs a reason");
  for (const code of ["US-ZZ", "constructor", "", "GB"]) assert.equal((await set({ code, excluded: true, reason: "x" })).status, 400, code);
  assert.equal(ok(await set({ code: "US-NJ", excluded: true, reason: "Lawyer asked" })).name, "New Jersey, United States");
  assert.deepEqual(ok(await call("/api/super/places", null, admin)).excluded.map((x) => [x.code, x.reason]), [["US-NJ", "Lawyer asked"]]);

  const s = await state(nj, B);
  assert.equal(s.check.status, "closed"); assert.equal(s.me.coins, 500, "still sees their own coins"); assert.equal(s.me.joined[first].points, 5);
  for (const [route, body] of [["/api/join", { contestId: second }], ["/api/action", { type: "review", productId: "p1", text: "word ".repeat(31) }], ["/api/checkin", {}], ["/api/ads/start", {}]]) assert.equal((await call(route, body, nj, B)).status, 403, route);
  ok(await call("/api/redeem", { itemId: s.shop.find((i) => i.name === "Mug").id }, nj, B)); // earned coins can be spent
  ok(await call("/api/join", { contestId: second }, pa, B)); // other states are untouched
  const late = await player("nj-late@test.local");
  assert.equal(ok(await check(late, B, { region: "US-NJ" })).me, null, "new players there can't start");
  // The contest they joined before still pays them.
  assert.equal(ok(await call("/api/admin/contest/end", { id: first }, admin, B)).paid.length, 1);
  assert.equal((await state(nj, B)).me.coins, 540);
  await stop(); await start();
  assert.equal((await state(nj, B)).check.status, "closed", "kept over a restart");
  ok(await set({ code: "US-NJ", excluded: false, reason: "Cleared" }));
  assert.equal((await state(nj, B)).check, null);
  assert.equal((await state(late, B)).me.coins, 500, "the wallet opens once their place is open");
});

// ---------- Batch 3: prize types and the winner list ----------
test("prize types: a client brand says coupon or goodie, never money; demo brands are unchanged", async () => {
  const B = await brandOf("Prize Co");
  const save = (prize, brand = B) => call("/api/admin/contest", { name: "Prize cup", days: 7, prizes: [{ upTo: 1, coins: 0, ...prize }], scoring: { rating: 1 } }, admin, brand);
  for (const note of ["$500", "Visa gift card", "+ ₹1,000 cash"]) { const r = await save({ note, kind: "goodie" }); assert.equal(r.status, 400, note); assert.match(r.data.error, /never cash/); }
  const r = await save({ note: "Tote bag" });
  assert.equal(r.status, 400); assert.match(r.data.error, /coupon or a goodie/);
  assert.equal((await save({ note: "Tote bag", kind: "constructor" })).status, 400);
  ok(await save({ note: "Tote bag", kind: "goodie" })); ok(await save({ coins: 20 }));
  assert.deepEqual((await state(null, B)).contests.map((c) => c.prizes[0]).sort((a, b) => a.coins - b.coins), [{ upTo: 1, coins: 0, note: "Tote bag", kind: "goodie" }, { upTo: 1, coins: 20, note: "" }]);
  for (const name of ["$50 cash", "PayPal credit"]) assert.equal((await call("/api/admin/shop", { name, cost: 5 }, admin, B)).status, 400, name);
  ok(await call("/api/admin/shop", { name: "$5 off coupon", cost: 5 }, admin, B));
  ok(await save({ note: "Amazon gift card (demo prize)" }, "bonobos"));
});
test("winner list: coins, coupons and goodies of ended contests, filled in for goodies, for this brand's admins only", async () => {
  const B = await brandOf("Winner Co"), other = await brandOf("Winner Other"), key = await keyOf(B);
  const cid = await contest(B, "Win cup", { prizes: [{ upTo: 1, coins: 5, note: "Tote bag", kind: "goodie" }, { upTo: 2, coins: 0, note: "20% off", kind: "coupon" }, { upTo: 3, coins: 30 }] });
  const ps = [];
  for (const [i, region] of ["US-CA", "US-TX", "US-NY"].entries()) {
    const p = await player(`winner-${i}@test.local`); ps.push(p);
    ok(await check(p, B, { region })); ok(await call("/api/join", { contestId: cid }, p, B)); ok(await rate(p, B));
  }
  const list = async (who = admin, brand = B) => ok(await call("/api/admin/winners", null, who, brand));
  assert.deepEqual((await list()).winners, [], "nothing while it's live");
  ok(await call("/api/admin/contest/end", { id: cid }, admin, B));
  const w = (await list()).winners;
  assert.deepEqual(w.map((x) => [x.rank, x.email, x.place, x.coins, x.reward, x.kind, x.status]), [
    [1, "winner-0@test.local", "California, United States", 5, "Tote bag", "goodie", "to_send"],
    [2, "winner-1@test.local", "Texas, United States", 0, "20% off", "coupon", "issued"],
    [3, "winner-2@test.local", "New York, United States", 30, "", null, "paid"]]);
  assert.ok(!JSON.stringify(w).includes("u_"), "no internal player keys");

  const update = (body, who = admin, brand = B) => call("/api/admin/winners/update", { contestId: cid, rank: 1, status: "sent", ...body }, who, brand);
  assert.equal((await update({}, ps[0])).status, 403, "players can't");
  assert.equal((await update({}, admin, other)).status, 404, "not through another brand");
  for (const bad of [{ status: "constructor" }, { sentAt: "2026-02-31" }, { sentAt: "2999-01-01" }, { rank: 2 }]) assert.equal((await update(bad)).status, 400, JSON.stringify(bad));
  assert.equal((await update({ rank: 9 })).status, 404);
  ok(await update({ staffNote: "Asked for the address by email" }));
  let row = (await list()).winners[0];
  assert.deepEqual([row.status, row.sentAt, row.staffNote], ["sent", (await list()).today, "Asked for the address by email"]);
  // The winner sees the status and date, never the note; neither do other players or the brand's API.
  const s = await state(ps[0], B), coupon = s.me.coupons.find((c) => c.name.startsWith("Tote bag"));
  assert.deepEqual(coupon.goodie, { status: "sent", sentAt: row.sentAt });
  const outside = JSON.stringify([s, await state(ps[1], B), ok(await v1(key, "/brand/contests")), ok(await v1(key, "/brand/events"))]);
  assert.ok(!outside.includes("Asked for the address")); assert.ok(!outside.includes("US-CA")); assert.ok(!outside.includes("staffNote"));
  ok(await update({ status: "delivered" })); row = (await list()).winners[0];
  assert.equal(row.status, "delivered"); assert.ok(row.sentAt, "the date sent is kept"); assert.equal(row.staffNote, "Asked for the address by email");
  ok(await update({ status: "to_send" })); assert.equal((await list()).winners[0].sentAt, null);
  // A used coupon shows as used by itself.
  ok(await call("/api/admin/coupon", { code: w[1].code, status: "used" }, admin, B));
  assert.equal((await list()).winners[1].status, "used");
  // The API and events say the kind.
  assert.deepEqual(ok(await v1(key, "/brand/contests")).contests.find((c) => c.id === cid).winners.map((x) => x.kind), ["goodie", "coupon", null]);
  assert.equal(ok(await v1(key, "/brand/events")).events.find((e) => e.type === "prize.won" && e.data.rank === 1).data.kind, "goodie");
  await stop(); await start();
  assert.equal((await list()).winners.length, 3);
});
test("winner list: contests that ended before it existed are listed, and nothing was left unsaved", async () => {
  await stop();
  const file = readFileDb(DB_FILE);
  const c = file.contests.find((x) => x.brandId === "bonobos");
  // The same shape an older version saved: no kind, place or status.
  Object.assign(c, { status: "ended", endedAt: Date.now() - 864e5, winners: [{ name: "Old Winner", rank: 1, coins: 0, note: "Free AirPods", user: "u_gone", code: "WIN-OLD" }] });
  const { createStore } = await import("../lib/store.js");
  const s = await createStore({ file: DB_FILE }); const db = await s.load(); Object.assign(db.contests.find((x) => x.id === c.id), c); s.save(db); s.checkAll(true); await s.close();
  await start();
  const row = ok(await call("/api/admin/winners", null, admin, "bonobos")).winners.find((w) => w.contestId === c.id);
  assert.deepEqual([row.name, row.email, row.kind, row.status, row.place], ["Old Winner", "", "goodie", "to_send", ""]);
  ok(await call("/api/admin/winners/update", { contestId: c.id, rank: 1, status: "sent" }, admin, "bonobos"));
  const h = ok(await call("/api/health"));
  assert.deepEqual([h.failedSaves, h.rowsSetAside, h.unmarked, h.staleBoards], [0, 0, 0, 0], errors);
});
test("pages: no theme colour is defined as itself (it is then empty: lost borders and field edges, Dec 8 to 26)", () => {
  for (const f of fs.readdirSync(path.join(ROOT, "app")).filter((x) => x.endsWith(".html"))) assert.equal(fs.readFileSync(path.join(ROOT, "app", f), "utf8").match(/(--[\w-]+):\s*var\(\1\)/), null, f);
});
