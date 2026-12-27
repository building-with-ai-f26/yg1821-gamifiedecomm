// Tests for private demos (Dec 27): a hidden League with a prospect's own products, made in /super for one booked call,
// that deletes itself. Run with the rest: npm test. Own server on a spare port with a throwaway file database, no
// emails, and a stand-in for the AI service (0.4 s an answer). TEST_DATABASE_URL=<local Postgres> runs them there instead
// (its tables are dropped first, so never point it at Neon).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hashPassword } from "../lib/auth.js";
import { createStore, readFileDb } from "../lib/store.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-private-"));
const DB_FILE = path.join(DIR, "db.json"), PRELOAD = path.join(DIR, "preload.mjs");
const PORT = 4500 + Math.floor(Math.random() * 90), BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = "admin@test.local", PW = "test-only-password-123", DAY = 86_400_000;
const PG = process.env.TEST_DATABASE_URL || "";
if (PG && !/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(PG)) throw new Error("TEST_DATABASE_URL must be a local Postgres (localhost)");
let server, errors = "";
async function pgQuery(sql) { const { default: pg } = await import("pg"); const c = new pg.Client({ connectionString: PG }); await c.connect(); try { return (await c.query(sql)).rows; } finally { await c.end(); } }
fs.writeFileSync(PRELOAD, `let n = 0;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input?.url ?? input);
  if (!url.startsWith("http://ai.test.invalid/")) throw new Error("no network in tests: " + url);
  const call = ++n, q = (cat, i) => ({ question: "call " + call + " " + cat + " question " + i + "?", options: ["A", "B", "C", "D"], correct_index: 0, explanation: "x", difficulty: "medium", category: cat });
  await new Promise((r) => setTimeout(r, 400));
  return new Response(JSON.stringify({ id: "msg_" + call, type: "message", role: "assistant", model: "test", stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    content: [{ type: "text", text: JSON.stringify({ questions: [q("brand", 1), q("brand", 2), q("brand", 3), q("industry", 1), q("industry", 2)] }) }] }), { status: 200, headers: { "content-type": "application/json" } });
};`);

function start() {
  server = spawn(process.execPath, ["--import", pathToFileURL(PRELOAD).href, "server.js"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: {
    ...process.env, PORT: String(PORT), HOST: "127.0.0.1", DB_FILE, NODE_ENV: "test", APP_URL: BASE, DATABASE_URL: PG, BREVO_API_KEY: "",
    ANTHROPIC_API_KEY: "test-not-a-real-key", ANTHROPIC_BASE_URL: "http://ai.test.invalid",
    ADMIN_EMAILS: ADMIN, SUPER_ADMIN_EMAILS: ADMIN, ADMIN_PASSWORD_HASH: hashPassword(PW), STORE_VERIFY: "1", BOARD_REFRESH_MS: "0" } });
  server.stderr.on("data", (d) => { errors += d; });
  return new Promise((ok, no) => { server.stdout.on("data", (d) => String(d).includes("running") && ok()); server.on("exit", (code) => no(new Error(`server exited (${code}) ${errors.slice(0, 600)}`))); });
}
const stop = () => new Promise((r) => { server.removeAllListeners("exit"); server.on("exit", r); server.kill("SIGTERM"); });
async function editDb(fn) { // the server must be stopped
  const s = await createStore({ file: DB_FILE, databaseUrl: PG }), db = await s.load();
  fn(db); s.save(db); s.checkAll(true); await s.close();
}
async function call(p, body, cookie, brand) {
  const res = await fetch(BASE + p, { method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(brand ? { "X-Brand": brand } : {}) } });
  const text = await res.text(); let data = null; try { data = JSON.parse(text); } catch {}
  return { status: res.status, data, text, robots: res.headers.get("x-robots-tag"), cookie: (res.headers.get("set-cookie") || "").split(";")[0] };
}
const ok = (r) => { assert.equal(r.status, 200, r.text.slice(0, 300)); return r.data; };
const state = async (cookie, brand) => ok(await call("/api/state", null, cookie, brand));
async function player(email) {
  const r = ok(await call("/api/auth/request", { email }));
  return (await call("/api/auth/verify", { token: new URL(r.devLink).searchParams.get("token") })).cookie;
}
// What is really stored, read past the server. On Postgres: the rows themselves, put together the way the file reader does.
async function saved() {
  await new Promise((r) => setTimeout(r, PG ? 600 : 250));
  if (!PG) return readFileDb(DB_FILE);
  const lines = (await pgQuery("select kind, id, data from app_row")).map((r) => JSON.stringify({ k: r.kind, i: r.id, d: r.data }));
  const f = path.join(DIR, "rows.jsonl"); fs.writeFileSync(f, lines.join("\n")); return readFileDb(f);
}
const logLines = async () => PG ? (await pgQuery("select kind, data from app_log order by id")).map((r) => JSON.stringify(r)) : fs.readFileSync(DB_FILE + ".log.jsonl", "utf8").trim().split("\n");
const overview = async () => ok(await call("/api/super/overview", null, admin));
const health = async () => { const h = ok(await call("/api/health")); assert.deepEqual([h.failedSaves, h.rowsSetAside, h.unmarked, h.staleBoards], [0, 0, 0, 0], errors); };

const PRODUCTS = ["name, price, category, details", "Trail Runner 2, $120, Shoes, Light trail shoe, recycled mesh", "Summit Jacket, \"$1,249.50\", Jackets, Three-layer shell", "Camp Mug, 18, Kitchen", "Wool Socks, 22.5, Socks, Merino blend",
  "Day Pack, 85, Bags, 22 litres", "Rain Hat, 35, Hats, Packs flat", "Head Lamp, 45, Lights, 400 lumens", "Trek Poles, 99.99, Gear, Folding"].join("\n");
const FORM = { name: "Zephyrine Outfitters", industry: "Outdoor clothing", market: "the United States", facts: "Founded in 1994 in Portland, Oregon.\nIts first product was a rain hat.\nIt repairs its own jackets for free.", products: PRODUCTS };
const make = async (extra = {}) => ok(await call("/api/super/private-demo/new", { ...FORM, ...extra }, admin));
const remove = (id, cookie = admin) => call("/api/super/private-demo/delete", { id }, cookie);
let admin;

before(async () => { if (PG) await pgQuery("drop table if exists app_row, app_log, app_state"); await start(); admin = (await call("/api/auth/admin-login", { email: ADMIN, password: PW })).cookie; });
after(async () => { await stop(); if (errors) console.error("SERVER ERRORS\n" + errors.slice(0, 3000)); fs.rmSync(DIR, { recursive: true, force: true }); });

test("private demo: made in /super with its own products; hidden address, note, noindex, and no default fact", async () => {
  const d = await make();
  assert.match(d.id, /^pd-[0-9a-f]{32}$/);
  assert.equal(d.url, `${BASE}/b/${d.id}`);
  assert.ok(!/zephyr/i.test(d.url), "the address doesn't say whose demo it is");
  assert.ok(Math.abs(d.expiresAt - Date.now() - 7 * DAY) < 60_000);
  const s = await state(null, d.id);
  assert.deepEqual([s.brand.name, s.brand.privateDemo, s.brand.demo, s.brand.pilotSafe], [FORM.name, true, false, true]);
  assert.deepEqual(s.products.map((p) => [p.name, p.price, p.category]).slice(0, 3), [["Trail Runner 2", 120, "Shoes"], ["Summit Jacket", 1249.5, "Jackets"], ["Camp Mug", 18, "Kitchen"]]);
  assert.equal(s.products[0].details, "Light trail shoe, recycled mesh");
  assert.equal(s.products.length, 8);
  assert.deepEqual(s.brand.facts, FORM.facts.split("\n"));
  assert.ok(!JSON.stringify(s).includes("is a brand running"));
  assert.deepEqual(s.contests.map((c) => c.status), ["live", "live"]);
  for (const c of s.contests) { assert.ok(!/zephyr/i.test(c.id), "contest ids stay in the logs, so they don't name the brand"); assert.equal(c.endsAt, d.expiresAt); }
  // Every address that can show it asks search engines to stay away; other brands' pages don't.
  for (const p of [`/b/${d.id}`, `/embed/${d.id}`, `/play?brand=${d.id}`, `/api/state?brand=${d.id}`]) { const r = await call(p); assert.equal(r.status, 200, p); assert.match(r.robots || "", /noindex/, p); }
  for (const p of ["/b/apple", "/embed/apple", "/", "/play"]) assert.equal((await call(p)).robots, null, p);
  // Not named on any page or answer a visitor can open without the address.
  for (const p of ["/", "/play", "/b/apple", "/developers", "/api/state", "/api/state?brand=apple", "/api/places", "/api/health"]) assert.ok(!/zephyr/i.test((await call(p)).text), p);
  for (const f of ["index.html", "embed.html", "admin.html"]) assert.match(fs.readFileSync(path.join(ROOT, "app", f), "utf8"), /Private demo, not affiliated with or endorsed by \$\{/, f);
  // The same brand name can be used again, and even a name one of our demos has.
  const again = await make(), nike = await make({ name: "Nike" });
  assert.notEqual(again.id, d.id); assert.equal((await state(null, nike.id)).brand.privateDemo, true);
  assert.equal((await state(null, "nike")).brand.privateDemo, false);
  for (const x of [d, again, nike]) ok(await remove(x.id));
});

test("private demo: only super admins, and unclear input is refused with a reason", async () => {
  const p = await player("nobody@test.local");
  for (const c of [null, p]) { assert.ok([401, 403].includes((await call("/api/super/private-demo/new", FORM, c)).status)); assert.ok([401, 403].includes((await remove("apple", c)).status)); }
  const lines = PRODUCTS.split("\n").slice(1), bad = async (extra, why) => { const r = await call("/api/super/private-demo/new", { ...FORM, ...extra }, admin); assert.equal(r.status, 400, why); assert.match(r.data.error, why); };
  await bad({ name: "" }, /needs a name/); await bad({ industry: "" }, /industry/);
  await bad({ facts: "One.\nTwo.\nTwo." }, /at least 3 facts.*has 2/);
  await bad({ products: lines.slice(0, 7).join("\n") }, /8 to 10 products.*has 7/);
  await bad({ products: [...lines, ...lines].join("\n") }, /8 to 10 products/);
  const swap = (l) => ({ products: [l, ...lines.slice(1)].join("\n") });
  await bad(swap("Tent, $1,299.00, Tents, Big"), /comma out of the price/);
  await bad(swap("Tent, free, Tents"), /Product 1 \(Tent\): the price comes second/); await bad(swap("Tent, 0, Tents"), /more than 0/);
  await bad(swap("Tent, 20"), /category comes third/); await bad(swap("camp mug, 20, Mugs"), /twice/); await bad(swap(", 20, Mugs"), /needs a name/);
  await bad({ currency: "EUR" }, /currency/);
  assert.equal((await overview()).privateDemos.length, 0, "nothing was made");
  // Pasted from a spreadsheet: tabs between the columns, so a comma in the price is fine.
  const d = await make({ products: ["Name\tPrice\tCategory\tDetails", "Tent\t$1,299.00\tTents\tSleeps 4, two doors", ...lines.slice(1).map((l, i) => `Item ${i}\t${i + 5}\tGear\t`)].join("\n") });
  const t = (await state(null, d.id)).products[0];
  assert.deepEqual([t.name, t.price, t.category, t.details], ["Tent", 1299, "Tents", "Sleeps 4, two doors"]);
  ok(await remove(d.id));
});

test("private demo: no games, API keys, webhooks, brand admins or vendor id, pilot-safe stays on, and no age question", async () => {
  const d = await make(), p = await player("visitor@test.local");
  for (const [route, body, brand] of [["/api/admin/api/key/new", {}, d.id], ["/api/admin/api/key/new", { test: true }, d.id], ["/api/admin/api/webhook", { url: "https://example.com/hook" }, d.id],
    ["/api/super/admins/invite", { email: "them@zephyr.example", brandId: d.id }], ["/api/super/games", { brandId: d.id, game: "spin", add: true }], ["/api/super/brand/external", { brandId: d.id, externalId: "V-1" }],
    ["/api/super/brand/pilot-safe", { id: d.id, on: false, reason: "try" }]]) { const r = await call(route, body, admin, brand); assert.equal(r.status, 400, `${route} ${r.text}`); }
  const B = (await saved()).brands[d.id];
  assert.deepEqual([B.pilotSafe.on, B.api?.keys?.length || 0, B.api?.webhookUrl || "", B.games || null], [true, 0, "", null]);
  assert.ok(!Object.values((await saved()).brandAdmins).some((a) => a.brands.includes(d.id)));
  // Money is still never a prize there.
  assert.equal((await call("/api/admin/contest", { name: "Win $500 cash", days: 3, scoring: {}, quiz: {} }, admin, d.id)).status, 400);
  const s = await state(p, d.id);
  assert.equal(s.check, null); assert.equal(s.me.coins, 500);
  assert.equal((await call("/api/me/eligibility", { birthDate: "1990-01-01", country: "US", region: "US-PA" }, p, d.id)).status, 400);
  // A new contest's id doesn't name the brand either.
  ok(await call("/api/admin/contest", { name: "Zephyrine Weekend Cup", days: 3, entry: { type: "free" }, prizes: [{ upTo: 1, coins: 50 }], scoring: { rating: 5 }, quiz: { enabled: false } }, admin, d.id));
  assert.ok((await state(null, d.id)).contests.every((c) => !/zephyr/i.test(c.id)));
  ok(await remove(d.id));
});

test("private demo: stays out of the client list, games library and another brand's reports", async () => {
  const before = await overview(), d = await make(), p = await player("both@test.local");
  const cid = (await state(null, d.id)).contests.find((c) => c.quiz.enabled).id;
  const report = async () => ok(await call("/api/admin/reports", null, admin, "bonobos")).actions;
  await state(p, "bonobos"); const r0 = await report();
  ok(await call("/api/join", { contestId: cid }, p, d.id));
  ok(await call("/api/quiz/start", { contestId: cid }, p, d.id));
  const o = await overview();
  assert.deepEqual(o.brands.map((b) => b.id), before.brands.map((b) => b.id), "not a client");
  assert.ok(!ok(await call("/api/super/games", null, admin)).brands.some((b) => b.id === d.id));
  assert.deepEqual(o.privateDemos.map((x) => [x.id, x.name, x.players, x.quizPlays, x.expiresAt]), [[d.id, FORM.name, 1, 1, d.expiresAt]]);
  assert.ok(o.privateDemos[0].aiCalls >= 1);
  assert.deepEqual(await report(), r0, "a quiz played at the private demo doesn't count in Bonobos' report");
  assert.equal(ok(await call("/api/admin/overview", null, admin, d.id)).brands.find((b) => b.id === d.id).name, `${FORM.name} (private demo)`);
  ok(await remove(d.id));
  assert.deepEqual((await overview()).brands.map((b) => [b.id, b.quizPlays]), before.brands.map((b) => [b.id, b.quizPlays]));
});

test("private demo: seeded brands, client brands and unknown ids can never be deleted this way", async () => {
  const client = ok(await call("/api/super/brand/new", { name: "Real Client" }, admin)).id;
  const ids = Object.keys((await saved()).brands);
  assert.deepEqual(["glowcart", "apple", "bonobos", "reformation", "nike", "amazon", client].filter((x) => !ids.includes(x)), []);
  for (const id of ids) { const r = await remove(id); assert.equal(r.status, 400, id); assert.match(r.data.error, /Only a private demo/); }
  for (const id of ["no-such", "", null, undefined, "constructor", "__proto__", ["apple"], { id: "apple" }, "pd-" + "0".repeat(32)]) assert.ok([400, 404].includes((await remove(id)).status), String(id));
  // Even with the flag on its row (a slip in the data), a brand without a private demo's own id is safe, by hand and at expiry.
  await stop();
  await editDb((db) => { for (const id of ["apple", client]) db.brands[id].privateDemo = { at: 1, by: "x", expiresAt: 2 }; });
  await start();
  for (const id of ["apple", client]) { assert.equal((await remove(id)).status, 400, id); assert.equal((await state(null, id)).brand.privateDemo, false); }
  assert.deepEqual(Object.keys((await saved()).brands).sort(), [...ids].sort());
  await stop(); await editDb((db) => { for (const id of ["apple", client]) delete db.brands[id].privateDemo; }); await start();
});

test("private demo: deleting it takes everything of it, and a player keeps everything at another brand", async () => {
  const d = await make(), p = await player("keeper@test.local"), only = await player("only-demo@test.local");
  const demo = await state(null, d.id), quiz = demo.contests.find((c) => c.quiz.enabled).id, league = demo.contests.find((c) => !c.quiz.enabled).id;
  const apple = (await state(null, "bonobos")).contests.find((c) => c.scoring.rating > 0 && c.status === "live").id, product = (await state(null, "bonobos")).products[0].id;
  // At another brand: joined, points, coins spent on a coupon, a review.
  ok(await call("/api/join", { contestId: apple }, p, "bonobos"));
  ok(await call("/api/action", { type: "rating", productId: product, stars: 5 }, p, "bonobos"));
  ok(await call("/api/redeem", { itemId: (await state(p, "bonobos")).shop.find((i) => i.cost <= 500).id }, p, "bonobos"));
  // At the private demo: both contests, a rating, a review, a coupon, an open quiz.
  for (const who of [p, only]) { for (const c of [quiz, league]) ok(await call("/api/join", { contestId: c }, who, d.id)); ok(await call("/api/quiz/start", { contestId: quiz }, who, d.id)); }
  ok(await call("/api/action", { type: "rating", productId: "p1", stars: 4 }, p, d.id));
  ok(await call("/api/action", { type: "review", productId: "p2", text: "This jacket kept me dry for two days of steady rain and it still looks new. The hood fits over a hat, the pockets are deep, and the zips never stuck once on the whole trip." }, p, d.id));
  ok(await call("/api/redeem", { itemId: "s1" }, p, d.id));
  const mine = await state(p, "bonobos"), key = (await saved());
  assert.ok(Object.values(key.reviews).some((r) => r.brandId === d.id)); assert.ok(key.pools[quiz]);
  const ledger0 = (await overview()).ledger; assert.equal(ledger0.mismatches.length, 0);

  assert.equal((await call(`/b/${d.id}`)).status, 200);
  ok(await remove(d.id));
  for (const page of [`/b/${d.id}`, `/embed/${d.id}`]) { const r = await call(page); assert.equal(r.status, 404, page); assert.match(r.text, /League not found/); assert.ok(!/zephyr/i.test(r.text)); assert.match(r.robots, /noindex/); }
  assert.deepEqual([(await call("/api/state", null, p, d.id)).status, (await call("/api/state", null, p, d.id)).data.error], [404, "League not found"]);
  for (const [route, body] of [["/api/join", { contestId: league }], ["/api/quiz/start", { contestId: quiz }], ["/api/action", { type: "rating", productId: "p1", stars: 4 }]]) assert.equal((await call(route, body, p, d.id)).status, 404, route);
  assert.equal((await call("/api/join", { contestId: league }, p, "bonobos")).status, 404);
  assert.equal((await remove(d.id)).status, 404, "a second click finds nothing");

  const db = await saved(), u = Object.values(db.users).find((x) => x.email === "keeper@test.local"), o = Object.values(db.users).find((x) => x.email === "only-demo@test.local");
  assert.ok(!db.brands[d.id]); assert.ok(!db.contests.some((c) => c.brandId === d.id)); assert.ok(!db.pools[quiz]); assert.ok(!Object.values(db.reviews).some((r) => r.brandId === d.id));
  for (const x of [u, o]) for (const id of [d.id, quiz, league]) for (const map of ["wallets", "joined", "seen", "quizzes", "checks"]) assert.ok(!(id in (x[map] || {})), `${x.email} ${map} ${id}`);
  // The other brand is exactly as it was: coins, coupons, points, stats, history.
  const after = await state(p, "bonobos"), same = ({ coins, coupons, joined, stats, streak, done, history, createdAt }) => ({ coins, coupons, joined, stats, streak, done, history, createdAt });
  assert.deepEqual(same(after.me), same(mine.me));
  assert.deepEqual(after.contests.map((c) => c.leaderboard), mine.contests.map((c) => c.leaderboard));
  // Someone who only had the demo still has their account, and starts elsewhere with nothing from it.
  const fresh = (await state(only, "bonobos")).me;
  assert.deepEqual([fresh.coins, fresh.stats.quizPlays, fresh.stats.contestsJoined, fresh.stats.coinsEarned], [500, 0, 0, 500]);
  const ledger = (await overview()).ledger; assert.equal(ledger.mismatches.length, 0, JSON.stringify(ledger.mismatches));
  ok(await call("/api/me/history", null, p, "bonobos")); ok(await call("/api/admin/overview", null, admin, "bonobos"));
  await health();
});

test("private demo: deleted while a quiz and a question set are being written, nothing of it comes back", async () => {
  const d = await make(), p = await player("midway@test.local"), cid = (await state(null, d.id)).contests.find((c) => c.quiz.enabled).id;
  ok(await call("/api/join", { contestId: cid }, p, d.id));
  const fill = call("/api/admin/pool/refill", { id: cid }, admin, d.id); // the AI takes 0.4 s
  await new Promise((r) => setTimeout(r, 100));
  const quiz = call("/api/quiz/start", { contestId: cid }, p, d.id);
  await new Promise((r) => setTimeout(r, 100));
  ok(await remove(d.id));
  assert.deepEqual([(await quiz).status, (await quiz).data.error], [400, "This contest has ended"]);
  assert.equal((await fill).data.sets, 0);
  await new Promise((r) => setTimeout(r, 900));
  const db = await saved(), u = Object.values(db.users).find((x) => x.email === "midway@test.local");
  assert.ok(!db.pools[cid]); assert.ok(!db.contests.some((c) => c.id === cid)); assert.deepEqual([u.wallets[d.id], u.quizzes?.[cid], u.joined[cid]], [undefined, undefined, undefined]);
  await health();
});

test("private demo: deleted by itself after 7 days, without paying prizes; one with time left stays", async () => {
  const old = await make({ name: "Old Demo" }), young = await make({ name: "Young Demo" }), p = await player("late@test.local");
  const cid = (await state(null, old.id)).contests.find((c) => c.scoring.rating > 0).id;
  ok(await call("/api/join", { contestId: cid }, p, old.id)); ok(await call("/api/action", { type: "rating", productId: "p1", stars: 4 }, p, old.id));
  await stop();
  await editDb((db) => { // eight days later: its end date and its contests' have passed
    db.brands[old.id].privateDemo.expiresAt = Date.now() - 1000;
    for (const c of db.contests) if (c.brandId === old.id) c.endsAt = Date.now() - 1000;
    // What the other copy of the app could save again during a deploy: a contest whose private demo is gone.
    db.contests.push({ ...structuredClone(db.contests.find((c) => c.id === cid)), id: "contest-0000000000", brandId: "pd-" + "a".repeat(32) });
  });
  const from = (await logLines()).length;
  await start();
  const db = await saved();
  assert.ok(!db.brands[old.id]); assert.ok(db.brands[young.id]);
  assert.ok(!db.contests.some((c) => c.brandId === old.id || c.id === "contest-0000000000"));
  const fresh = (await logLines()).slice(from).join("\n");
  assert.match(fresh, /private_demo_deleted/); assert.ok(!/prize_paid|contest_ended/.test(fresh), "no prizes for a demo that expired");
  const u = Object.values(db.users).find((x) => x.email === "late@test.local");
  assert.deepEqual([u.wallets[old.id], u.wallets.glowcart, u.joined[cid]], [undefined, undefined, undefined]);
  assert.equal((await call(`/b/${old.id}`)).status, 404); assert.equal((await call(`/b/${young.id}`)).status, 200);
  assert.deepEqual((await overview()).privateDemos.map((x) => x.id), [young.id]);
  assert.equal((await overview()).ledger.mismatches.length, 0);
  ok(await remove(young.id));
  await health();
});
