// Tests for what a brand and its shoppers meet in the first days (Dec 27): names in every script, welcome coins, facts kept
// from players, contests that end while someone plays, and limits on what an admin can type. Own server on a spare port with
// a throwaway file database; no AI, no emails.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hashPassword } from "../lib/auth.js";
import { readFileDb } from "../lib/store.js";
import { NO_STEP, STEP_NAMES } from "../lib/control.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-first-"));
const DB_FILE = path.join(DIR, "db.json");
const PORT = 4800 + Math.floor(Math.random() * 90), BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = "admin@test.local", PW = "test-only-password-123";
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
// Changes one stored row while the server is stopped (the last line for a row counts).
function editRow(kind, list, id, change) { const row = readFileDb(DB_FILE)[list][id] ?? readFileDb(DB_FILE)[list].find((x) => x.id === id); change(row); fs.appendFileSync(DB_FILE, JSON.stringify({ k: kind, i: id, d: row }) + "\n"); }
const brandOf = async (name) => ok(await call("/api/super/brand/new", { name }, admin)).id;
const keyOf = async (brand, test = false) => ok(await call("/api/admin/api/key/new", { test }, admin, brand)).key;
const superBrand = async (id) => ok(await call(`/api/super/brand?id=${id}`, null, admin));
const launch = (brand, name, extra, cookie = admin) => call("/api/admin/contest", contestBody(name, extra), cookie, brand);
const steps = async (id) => ok(await call(`/api/super/steps?id=${id}`, null, admin)).steps;
const contestBody = (name, extra = {}) => ({ name, days: 7, entry: { type: "free" }, prizes: [{ upTo: 1, coins: 50 }], scoring: { rating: 5 }, quiz: { enabled: false }, ...extra });
async function contest(brand, name, extra) { ok(await launch(brand, name, extra)); return (await state(null, brand)).contests.find((c) => c.name === name).id; }
const routesIn = (prefix) => [...fs.readFileSync(path.join(ROOT, "server.js"), "utf8").matchAll(/^  "((?:GET|POST|PUT) \/api\/[a-z0-9/-]+)": /gm)].map((m) => m[1]).filter((r) => r.split(" ")[1].startsWith(prefix));

before(async () => { await start(); admin = (await call("/api/auth/admin-login", { email: ADMIN, password: PW })).cookie; });
after(async () => { await stop(); if (errors) console.error("SERVER ERRORS\n" + errors.slice(0, 3000)); fs.rmSync(DIR, { recursive: true, force: true }); });

test("names: Hindi, Tamil and other names keep their marks; nothing piles up, nothing invisible", async () => {
  const p = await player("names-1@test.local"), set = (name) => call("/api/profile", { name }, p);
  for (const n of ["प्रिया शर्मा", "ख़ाँ साहब", "கார்த்திக் கிருஷ்ணமூர்த்தி", "తేజస్విని", "José"]) assert.equal(ok(await set(n)).name, n.normalize("NFC"));
  assert.equal(ok(await set("Jose\u0301 A")).name, "José A".normalize("NFC"));
  assert.equal(ok(await set("Kim\u3164   Lee\u200b")).name, "Kim Lee");
  assert.equal(ok(await set("Zed" + "\u0301".repeat(30))).name, "Zed\u0301"); assert.equal(ok(await set("कम" + "\u0947".repeat(30))).name, "कम" + "\u0947".repeat(3));
  for (const n of ["\u3164\u3164", "..", "-- --", "\u0301\u0301\u0301", "x"]) assert.equal((await set(n)).status, 400, JSON.stringify(n));
  assert.equal([...ok(await set("க்".repeat(24))).name].length, 48, "24 letters, each with its mark");
  assert.match((await set("Venkata Satyanarayana Rao")).data.error, /at most 24 characters, spaces included \(this has 25\)/); // refused, not cut
  for (const n of ["Maria D'Souza", "రాజ్\u200cకుమార్"]) assert.equal(ok(await set(n)).name, n.normalize("NFC")); assert.equal(ok(await set("Pat O’Brien")).name, "Pat O'Brien");
});
test("names: one that looks like another player's, a sample player's or the app's own is refused; a freed one can be taken", async () => {
  const a = await player("names-2@test.local"), b = await player("names-3@test.local"), set = (who, name) => call("/api/profile", { name }, who);
  ok(await set(a, "Zara Ilyas"));
  for (const n of ["zara  ilyas", "ZARA.ILYAS", "Zаrа Ilyas", "Zara Ilyas-", "Zarà Ilyas", "Ｚara Ilyas", "Zara llyas", "Zara\u3164 Ilyas", "Vikram  L", "Vikrаm L"]) assert.equal((await set(b, n)).status, 409, n);
  for (const n of ["Player.12345", "Рlayer 12345", "Player １２", "P1ayer 7"]) assert.equal((await set(b, n)).status, 400, n);
  for (const n of ["Zara Ilya", "Zaralilyas", "Vikram P", "Vikram I", "Player One"]) ok(await set(b, n));
  ok(await set(a, "Priya L")); ok(await set(b, "Priya I")); assert.equal((await set(a, "Priya l")).status, 409, "a small l looks like a capital I");
  const c = await player("names-4@test.local"); for (const n of ["Player 5I437", "Player 1O234", "Player 1०234"]) assert.equal((await set(c, n)).status, 400, n);
  ok(await set(a, "Rohan Dcosta")); for (const n of ["R०han Dcosta", "Rohan Dcᴏsta", "Rohan D'Costa", "Rohan D\u02bcCosta"]) assert.equal((await set(c, n)).status, 409, n);
  ok(await set(a, "zara ilyas")); ok(await set(a, "Zed Quill")); ok(await set(c, "Zara Ilyas")); assert.equal((await set(a, "Zara Ilyas")).status, 409);
  for (let i = 0; i < 20; i++) await set(c, "x"); assert.equal((await set(c, "Someone Else")).status, 429, "20 tries in 10 minutes");
});
test("contest and shop item names: at most 60 characters, refused not cut; a longer one saved before can still be edited", async () => {
  const B = await brandOf("Name Lengths"), sixty = "a".repeat(59) + "😀";
  const id = await contest(B, sixty); ok(await call("/api/admin/shop", { name: sixty, cost: 5, stock: 1 }, admin, B));
  const no = await launch(B, sixty + "b"); assert.equal(no.status, 400); assert.match(no.data.error, /at most 60 characters \(this has 61\)/);
  assert.equal((await call("/api/admin/shop", { name: sixty + "b", cost: 5, stock: 1 }, admin, B)).status, 400);
  await saved(); await stop(); editRow("contest", "contests", id, (c) => { c.name = "L".repeat(90); }); await start(); admin = (await call("/api/auth/admin-login", { email: ADMIN, password: PW })).cookie;
  ok(await call("/api/admin/contest", { ...contestBody("L".repeat(90), { desc: "new words" }), id, days: undefined }, admin, B));
  assert.equal((await call("/api/admin/contest", { ...contestBody("L".repeat(91)), id }, admin, B)).status, 400);
});
test("activity: every kind of line a brand can see has words in admin.html", () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8"), html = read("app/admin.html");
  const block = html.slice(html.indexOf("const EVENT_TEXT = {"), html.indexOf("const cname ="));
  const T = new Function("cname", block + "return EVENT_TEXT;")(String), kinds = new Set();
  // lines that name no brand and no contest never reach a brand; ad_ and coupon_ are put together from a status
  const NO_BRAND = ["test_players_removed", "analytics_choice", "ledger_mismatch", "signin_code_wrong", "age_checked", "brands_imported", "place_excluded", "place_opened", "admin_password_set", "private_demo_deleted"];
  for (const line of read("server.js").split("\n")) for (const m of line.matchAll(/(?<![\w.])log\(([^;]*?)(?:, \{|\)|, \w)|keepLog\("events", \{[^}]*type: ("[a-z_]+")/g)) for (const q of (m[1] || m[2] || "").matchAll(/"([a-z_]+)"/g)) kinds.add(q[1]);
  for (const k of ["ad_", "coupon_"]) kinds.delete(k); for (const k of ["ad_active", "ad_paused", "coupon_used", "coupon_issued"]) kinds.add(k);
  assert.ok(kinds.size > 60); assert.deepEqual([...kinds].filter((k) => !T[k] && !NO_BRAND.includes(k)), []);
  for (const k of Object.keys(T)) assert.ok(!/undefined|_/.test(T[k]({ user: "Kim", coins: 1, points: 1, contestId: "c", reason: "r", action: "rating", productId: "p", play: 1, correct: 1, total: 5, rank: 1, note: "n", status: 200, item: "i", name: "n", game: "spin", cost: 1, kind: "coins", prize: "p", count: 1, pool: "p", day: 1, facts: 3, code: "C", event: "contest.won", attempt: 1, products: 2, credited: 0 })), k);
});
test("welcome coins: 500 unless a super admin set the brand's own number, used only when a wallet opens", async () => {
  const B = await brandOf("Welcome Co"), own = await signedInAdmin("own@brand.test", B), staff = (await call("/api/auth/admin-login", { email: "staff@test.local", password: PW })).cookie;
  const set = (coins, id = B, who = admin) => call("/api/super/brand/welcome-coins", { id, coins }, who);
  const join = async (email) => { const c = await player(email); ok(await check(c, B)); return [c, (await state(c, B)).me]; };
  const [first, m1] = await join("w1@test.local");
  assert.equal(m1.coins, 500, "nothing changes by itself"); assert.equal((await state(null, B)).brand.welcomeCoins, 500);
  for (const who of [null, own, staff]) assert.ok([401, 403].includes((await set(0, B, who)).status));
  for (const bad of [-1, 1.5, "200", null, undefined, 5001, NaN]) assert.equal((await set(bad)).status, 400, String(bad));
  assert.equal((await set(0, "constructor")).status, 404); assert.equal((await set(0, "glowcart")).status, 400, "demo brands stay at 500");
  assert.equal((await call("/api/super/brand?id=glowcart", null, admin)).data.welcomeCoins, null);

  ok(await set(0)); assert.equal((await superBrand(B)).welcomeCoins, 0); assert.equal((await state(null, B)).brand.welcomeCoins, 0);
  const [zero, m2] = await join("w2@test.local");
  assert.equal(m2.coins, 0); assert.deepEqual(m2.history, []); assert.equal(m2.stats.coinsEarned, 0);
  assert.equal((await state(first, B)).me.coins, 500, "an open wallet keeps what it has");
  const items = ok(await call("/api/me/history", null, zero, B)).items; assert.equal(items.find((x) => x.type === "wallet_opened").text, "Welcome to Welcome Co League");
  const key = await keyOf(B); const ev = (await v1(key, "/events?types=player.registered")).data.events; assert.deepEqual(ev.map((e) => e.data.coins), [500, 0]);

  ok(await set(200)); const [, m3] = await join("w3@test.local"); assert.equal(m3.coins, 200);
  assert.equal(ok(await call("/api/admin/reports", null, own, B)).coins.welcome, 700);
  const led = ok(await call("/api/super/overview", null, admin)).ledger; if (led) assert.deepEqual(led.mismatches, []);
  assert.ok((await steps(B)).some((s) => s.what === "Welcome coins for new players: 0"));
  const names = routesIn("/api/super/").filter((r) => !r.startsWith("GET ")).map((r) => r.split(" ")[1].slice(11)); assert.deepEqual(names.filter((r) => !STEP_NAMES.super.includes(r) && !NO_STEP.has(r)), []);
  await stop(); await start(); assert.equal((await state(null, B)).brand.welcomeCoins, 200, "kept after a restart");
});
test("facts: only the brand's admins and its own API get them, never a player or visitor", async () => {
  const B = await brandOf("Fact Co"), key = await keyOf(B), p = await player("facts@test.local"); ok(await check(p, B));
  ok(await call("/api/admin/brand", { name: "Fact Co", industry: "Tea", market: "US", currency: "USD", timeZone: "America/New_York", facts: "Secret one\nSecret two\nSecret three" }, admin, B));
  for (const who of [null, p]) assert.ok(!JSON.stringify(await state(who, B)).includes("Secret"));
  assert.equal(ok(await call("/api/admin/overview", null, admin, B)).brand.facts.length, 3); assert.equal((await v1(key, "")).data.facts[0], "Secret one");
});
test("a contest that closes while someone plays: an action that would now earn 0 is refused and not used up; an ended one can't be edited", async () => {
  const B = await brandOf("Closing Co"), id = await contest(B, "Closes Soon"), p = await player("closing@test.local"); ok(await check(p, B));
  ok(await call("/api/join", { contestId: id }, p, B));
  const product = (await state(p, B)).products[0].id, rate = (extra) => call("/api/action", { type: "rating", productId: product, stars: 5, ...extra }, p, B);
  await saved(); await stop(); const endsAt = Date.now() + 2500; editRow("contest", "contests", id, (c) => { c.endsAt = endsAt; }); await start(); admin = (await call("/api/auth/admin-login", { email: ADMIN, password: PW })).cookie;
  await new Promise((r) => setTimeout(r, Math.max(0, endsAt - Date.now()) + 50));
  const late = await rate({ expects: true }); assert.equal(late.status, 400); assert.match(late.data.error, /0 points now/);
  const me = (await state(p, B)).me; assert.equal(me.done[`rating:${product}`], undefined, "still to be done"); assert.equal(me.stats.ratings, 0);
  for (const extra of [{ prizes: [{ upTo: 1, coins: 1 }] }, { days: 7 }]) assert.match((await call("/api/admin/contest", { ...contestBody("Closes Soon", extra), id }, admin, B)).data.error, /has ended/, "nor in the minute before it is paid");
  const next = await contest(B, "The Next One"); ok(await call("/api/join", { contestId: next }, p, B));
  assert.equal(ok(await rate({ expects: true })).me.joined[next].points, 5, "and it counts in the next contest");
  ok(await call("/api/admin/contest/end", { id }, admin, B));
  assert.match((await call("/api/admin/contest", { ...contestBody("Renamed"), id }, admin, B)).data.error, /has ended/);
});
test("numbers an admin types: at most a million, and a prize that isn't one is left out", async () => {
  const B = await brandOf("Number Co"), big = 1_000_001;
  for (const extra of [{ prizes: [{ upTo: 1, coins: big }] }, { prizes: [{ upTo: big, coins: 5 }] }, { scoring: { rating: big } }]) assert.match((await launch(B, "Too Much", extra)).data.error, /at most 1,000,000/);
  for (const extra of [{ cost: big }, { cost: 5, stock: big }]) assert.equal((await call("/api/admin/shop", { name: "Mug", stock: 1, ...extra }, admin, B)).status, 400);
  ok(await launch(B, "Fine", { prizes: [null, 7, { upTo: 1, coins: 1_000_000 }] })); assert.equal((await state(null, B)).contests.find((c) => c.name === "Fine").prizes.length, 1);
  assert.equal((await call("/api/admin/ad", { name: "Long", creative: { type: "card", headline: "Hi", url: "https://example.com/" + "a".repeat(2000) } }, admin, B)).status, 400);
});
test("sign-in link: it leads back to the client brand's League; asked for at a demo, it names no brand", async () => {
  const B = await brandOf("Link Co"), link = async (brand, email) => new URL(ok(await call("/api/auth/request", { email }, null, brand)).devLink).searchParams.get("brand");
  assert.equal(await link(B, "link-1@test.local"), B); assert.equal(await link("glowcart", "link-2@test.local"), null);
});
test("quiz sets: players get different ones, picked at random; a cut-off answer's cost is on record; saving the same brand and catalog keeps them", async () => {
  // A stand-in for the AI service (no network, no cost). Its first answer is cut off, as when the model runs out of room.
  const fakeAi = `let n = 0;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input?.url ?? input); if (!url.startsWith("http://ai.test.invalid/")) throw new Error("no network in tests: " + url);
  if (String(init.body).includes("AI-DOWN")) { await new Promise((r) => setTimeout(r, 400)); return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "down" } }), { status: 500, headers: { "content-type": "application/json" } }); }
  const call = ++n, cut = call === 1, q = (cat, i) => ({ question: "Set " + call + " " + cat + " question " + i + "?", options: ["A", "B", "C", "D"], correct_index: 0, explanation: "x", difficulty: "medium", category: cat });
  const text = JSON.stringify({ questions: [q("brand", 1), q("brand", 2), q("brand", 3), q("industry", 1), q("general", 1)] });
  return new Response(JSON.stringify({ id: "msg_" + call, type: "message", role: "assistant", model: "test", content: [{ type: "text", text: cut ? text.slice(0, 80) : text }], stop_reason: cut ? "max_tokens" : "end_turn", stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 2000 } }), { status: 200, headers: { "content-type": "application/json" } });
};`;
  await stop(); await start({ preload: fakeAi, env: { ANTHROPIC_API_KEY: "test-not-a-real-key", ANTHROPIC_BASE_URL: "http://ai.test.invalid" } });
  admin = (await call("/api/auth/admin-login", { email: ADMIN, password: PW })).cookie;
  const B = await brandOf("Quiz Co"), id = await contest(B, "Quiz Cup", { quiz: { enabled: true, topic: "mix", difficulty: "mixed", questions: 5, maxPlays: 5 } });
  ok(await call("/api/admin/pool/refill", { id }, admin, B));
  const sets = async () => ok(await call(`/api/admin/questions?id=${id}`, null, admin, B)).sets.length;
  for (let i = 0; i < 100 && (await sets()) < 12; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(await sets(), 12);
  await saved(); const cut = fs.readFileSync(DB_FILE + ".log.jsonl", "utf8").split("\n").filter((l) => l.includes('"max_tokens"')); assert.equal(cut.length, 1);
  const line = JSON.parse(cut[0]), rec = line.d ?? line.data ?? line; assert.deepEqual([rec.ok, rec.input_tokens, rec.output_tokens], [false, 1000, 2000]); assert.ok(rec.costUSD > 0);
  const first = new Set(), setOf = (q) => q.question.split(" ")[1];
  for (let i = 0; i < 8; i++) {
    const p = await player(`quiz-${i}@test.local`); ok(await check(p, B)); ok(await call("/api/join", { contestId: id }, p, B));
    const q = ok(await call("/api/quiz/start", { contestId: id }, p, B)); first.add(setOf(q.questions[0]));
  }
  assert.ok(first.size > 1, "handed out in order, all eight would get the same set"); // false alarm: 1 in 12 to the 7th
  const O = ok(await call("/api/admin/overview", null, admin, B)), brandForm = { name: O.brand.name, industry: O.brand.industry, market: O.brand.market, currency: O.brand.currency, timeZone: O.brand.timeZone };
  const facts = ["One", "Two", "Three"]; assert.equal(ok(await call("/api/admin/brand", { ...brandForm, facts }, admin, B)).poolsCleared, true);
  ok(await call("/api/admin/pool/refill", { id }, admin, B)); const had = await sets(); assert.ok(had >= 1);
  assert.equal(ok(await call("/api/admin/brand", { ...brandForm, facts, tagline: "New words" }, admin, B)).poolsCleared, false);
  const key = await keyOf(B), products = [{ id: "sku-1", name: "Mug", price: 5 }]; ok(await v1(key, "/catalog", { products }, "PUT")); assert.equal(await sets(), 0, "a new catalog clears them");
  ok(await call("/api/admin/pool/refill", { id }, admin, B)); ok(await v1(key, "/catalog", { products }, "PUT")); assert.ok((await sets()) >= 1, "the same catalog again doesn't");
  // The AI service is down: five taps by one player are answered together, not one after the other, and use no play.
  ok(await call("/api/admin/brand", { ...brandForm, facts: ["AI-DOWN", "Two", "Three"] }, admin, B));
  const p = await player("tapper@test.local"); ok(await check(p, B)); ok(await call("/api/join", { contestId: id }, p, B));
  const t = Date.now(), taps = await Promise.all([0, 60, 120, 180, 240].map(async (ms) => { await new Promise((r) => setTimeout(r, ms)); const r = await call("/api/quiz/start", { contestId: id }, p, B); return { ...r, at: Date.now() - t }; }));
  for (const r of taps) { assert.ok(r.status >= 500, JSON.stringify(r.data)); assert.ok(!/anthropic|api key|ai service/i.test(r.data.error), r.data.error); }
  assert.ok(Math.max(...taps.map((r) => r.at)) - Math.min(...taps.map((r) => r.at)) < 350, `together: ${taps.map((r) => r.at)}`); assert.equal((await state(p, B)).me.joined[id].plays, 0);
});
