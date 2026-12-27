// Automated tests for the game rules (Build 4). Run: npm test
//
// Starts its own copy of the server on a spare port with a throwaway database file (never Neon, never data/db.json),
// no AI key (no cost) and no Brevo key (no emails: sign-in links come back in the response, as in local dev).
// Quiz questions come from a ready-made pool written into the test database, so the quiz needs no AI call.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import net from "node:net";
import { hashPassword, verifyPassword, hashToken, SESSION_COOKIE } from "../lib/auth.js";
import { quotaFor, pickQuestions } from "../lib/quiz.js";
import { readFileDb, createStore } from "../lib/store.js";
import * as storeLib from "../lib/store.js";
import * as brandApiLib from "../lib/brandapi.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-test-"));
const DB_FILE = path.join(DIR, "db.json");
const PORT = 3950 + Math.floor(Math.random() * 40); // also used + 100, + 200 and + 300; never 4045 or 4190, which fetch refuses
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = "admin@test.local", ADMIN_PW = "test-only-password-123";
let server;
// TEST_DATABASE_URL: run the same tests on a local Postgres (tables are dropped first, so never point it at Neon).
const PG = process.env.TEST_DATABASE_URL || "";
if (PG && !/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(PG)) throw new Error("TEST_DATABASE_URL must be a local Postgres (localhost)");
async function pgQuery(sql, params) { const { default: pg } = await import("pg"); const c = new pg.Client({ connectionString: PG }); await c.connect(); try { return await c.query(sql, params); } finally { await c.end(); } }
if (PG) await pgQuery("drop table if exists app_row, app_log, app_state");
// Change the stopped server's database directly (file or Postgres), through the same storage code the server uses.
async function editDb(change) {
  const s = await createStore({ file: DB_FILE, databaseUrl: PG });
  const db = await s.load();
  change(db);
  s.save(db); s.checkAll(true);
  await s.close();
}

function start() {
  const env = {
    ...process.env, PORT: String(PORT), HOST: "127.0.0.1", DB_FILE, NODE_ENV: "test", APP_URL: BASE,
    DATABASE_URL: PG, ANTHROPIC_API_KEY: "", BREVO_API_KEY: "", ADMIN_EMAILS: `${ADMIN},brand-admin@test.local`, ADMIN_PASSWORD_HASH: hashPassword(ADMIN_PW),
    SUPER_ADMIN_EMAILS: `${ADMIN},not-an-admin@test.local`, // a super admin must also be an admin
    STORE_VERIFY: "1", // storage compares every row on each save and counts changes the server forgot to mark
    BOARD_REFRESH_MS: "0", // leaderboards redone right after each change, so tests can check ranks at once
    QUIZ_SECONDS: "2", // a short question timer, so the time-out test needn't wait 20 s
    QUIZ_READ_MAX_SECONDS: "6", // and a short limit on time reading an answer's result
  };
  server = spawn(process.execPath, ["server.js"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => { if (String(d).includes("running")) resolve(); });
    server.stderr.on("data", (d) => process.stderr.write(d));
    server.on("exit", (code) => reject(new Error(`server exited (${code})`)));
  });
}
async function stop() {
  // Windows terminates immediately without running the SIGTERM save handler. Let the 50 ms test batch land first.
  if (process.platform === "win32") await new Promise((r) => setTimeout(r, 200));
  return new Promise((r) => { server.removeAllListeners("exit"); server.on("exit", r); server.kill("SIGTERM"); });
}

async function call(p, body, cookie, brand, base = BASE) {
  const res = await fetch(base + p, {
    method: body ? "POST" : "GET",
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(brand ? { "X-Brand": brand } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null), cookie: (res.headers.get("set-cookie") || "").split(";")[0] };
}
async function player(email, base = BASE) {
  const r = await call("/api/auth/request", { email }, null, null, base);
  const token = new URL(r.data.devLink).searchParams.get("token");
  return (await call("/api/auth/verify", { token }, null, null, base)).cookie;
}
const me = async (cookie) => (await call("/api/state", null, cookie)).data.me;
// The age and place check a client brand asks for before anything opens (demo brands never ask). No brand: a store session's own.
async function pass(cookie, brand, answers = {}) {
  const r = await call("/api/me/eligibility", { birthDate: "1990-05-04", country: "US", region: "US-PA", ...answers }, cookie, brand);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.check, null, "may play");
  return r.data.me;
}
// The page never gets the internal user key (Batch 0c), so tests that need it read it from the saved database.
async function savedUser(email) {
  await new Promise((r) => setTimeout(r, 200)); // saves are written in batches
  const users = PG ? (await pgQuery("select data from app_row where kind = 'user'")).rows.map((r) => r.data) : Object.values(readFileDb(DB_FILE).users);
  return users.find((u) => u.email === email) || assert.fail(`no saved user ${email}`);
}
const userKey = async (email) => (await savedUser(email)).key;
// A contest launched by the admin for one test (no demo players, so ranks are predictable).
async function launch(admin, name, extra = {}, base = BASE) {
  const r = await call("/api/admin/contest", { name, days: 7, entry: { type: "free" }, prizes: [{ upTo: 1, coins: 300 }, { upTo: 2, coins: 100 }], scoring: { review: 10, rating: 3 }, quiz: { enabled: false }, ...extra }, admin, null, base);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return (await call("/api/state", null, admin, null, base)).data.contests.find((c) => c.name === name).id;
}
// A second server for one test: its own port and throwaway database (in dir, kept across its restarts), with settings
// the main test server doesn't use. preload: module source run before server.js (a fake clock, fixed random draws).
async function sideServer(dir, { env = {}, preload = "" } = {}) {
  const port = PORT + 300, base = `http://127.0.0.1:${port}`, args = ["server.js"];
  if (preload) { const f = path.join(dir, "preload.mjs"); fs.writeFileSync(f, preload); args.unshift("--import", pathToFileURL(f).href); }
  const srv = spawn(process.execPath, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: {
    ...process.env, PORT: String(port), HOST: "127.0.0.1", DB_FILE: path.join(dir, "db.json"), NODE_ENV: "test", APP_URL: base, DATABASE_URL: "",
    ANTHROPIC_API_KEY: "", BREVO_API_KEY: "", ADMIN_EMAILS: ADMIN, ADMIN_PASSWORD_HASH: hashPassword(ADMIN_PW), SUPER_ADMIN_EMAILS: ADMIN, STORE_VERIFY: "1", ...env,
  } });
  let errOut = "";
  srv.stderr.on("data", (d) => { errOut += d; });
  await new Promise((ok, no) => { srv.stdout.on("data", (d) => String(d).includes("running") && ok()); srv.on("exit", (code) => no(new Error(`side server exited (${code}):\n${errOut.slice(0, 800)}`))); });
  const stopSide = () => new Promise((r) => { srv.removeAllListeners("exit"); srv.on("exit", r); srv.kill("SIGTERM"); });
  return { base, stop: stopSide, signal: (sig) => srv.kill(sig), admin: async () => (await call("/api/auth/admin-login", { email: ADMIN, password: ADMIN_PW }, null, null, base)).cookie };
}

let admin, alice, bob, brandAdmin, notAdminSuper, quizId, demoId, bigId;
const bigCookies = [];
const Q = (n) => ({ question: `Test question ${n}?`, options: ["RIGHT", `wrong a${n}`, `wrong b${n}`, `wrong c${n}`], correct: 0, explanation: "test", difficulty: "easy", category: "general" });

before(async () => {
  await start();
  admin = (await call("/api/auth/admin-login", { email: ADMIN, password: ADMIN_PW })).cookie;
  alice = await player("alice@test.local");
  bob = await player("bob@test.local");
  brandAdmin = await player("brand-admin@test.local"); // signed in early: later tests use up the sign-in allowance
  notAdminSuper = await player("not-an-admin@test.local");
  await me(bob); // opens Bob's GlowCart wallet (his streak is set below)
  // A quiz contest, then stop the server and put two ready-made question sets in its pool (so no AI call is needed).
  quizId = await launch(admin, "Quiz Test", { scoring: { quiz_correct: 10, quiz_perfect: 5 }, quiz: { enabled: true, topic: "general", difficulty: "easy", questions: 3, maxPlays: 2 } });
  // A contest with one demo player far ahead (demo players are seeded; admins can't add them).
  demoId = await launch(admin, "Demo Test", { scoring: { purchase: 10 } });
  bigId = await launch(admin, "Big Board", { scoring: { purchase: 10 } });
  await stop();
  await editDb((db) => {
    db.contests.find((c) => c.id === demoId).seedPlayers = [{ name: "Demo Big", points: 1000, seeded: true }];
    // 22 players already in "Big Board" (made here, because 22 sign-ins would hit the sign-in rate limit).
    for (let i = 0; i < 22; i++) {
      const key = `u_big${String(i).padStart(11, "0")}`, token = `big-session-${i}`;
      db.users[key] = { ...JSON.parse(JSON.stringify(Object.values(db.users)[0])), key, email: `big${i}@test.local`, name: `Big ${i}`, joined: { [bigId]: { points: 0, plays: 0, bestQuiz: null, joinedAt: Date.now() } }, done: {} };
      db.sessions[hashToken(token)] = { user: key, exp: Date.now() + 86_400_000 };
      bigCookies.push(`${SESSION_COOKIE}=${token}`);
    }
    db.pools[quizId] = { key: "general|easy|3", sets: [{ questions: [Q(1), Q(2), Q(3)], uses: 0, t: 0 }, { questions: [Q(4), Q(5), Q(6)], uses: 0, t: 0 }] };
    // Bob opened the app yesterday on day 2 of his streak, so today is day 3.
    const bobUser = Object.values(db.users).find((u) => u.email === "bob@test.local");
    // Streaks live in the player's wallet for the brand (GlowCart, the default brand of a fresh database: India time).
    bobUser.wallets.glowcart.streak = { day: 2, last: new Date(Date.now() - 86_400_000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }), best: 2 };
  });
  await start();
});
after(async () => { await stop(); fs.rmSync(DIR, { recursive: true, force: true }); });

// ----- Admin password sign-in -----
test("password hashes verify only the right password", () => {
  const h = hashPassword("Correct horse 1");
  assert.ok(verifyPassword("Correct horse 1", h));
  assert.ok(!verifyPassword("correct horse 1", h));
  assert.ok(!verifyPassword("anything", "not-a-hash"));
});
test("admin password sign-in: wrong password and non-admin email are refused", async () => {
  assert.equal((await call("/api/auth/admin-login", { email: ADMIN, password: "nope-nope" })).status, 401);
  assert.equal((await call("/api/auth/admin-login", { email: "alice@test.local", password: ADMIN_PW })).status, 401);
  assert.equal((await call("/api/admin/overview", null, admin)).status, 200);
  assert.equal((await call("/api/admin/overview", null, alice)).status, 403);
});

// ----- Brand admins (Dec 10): invited per brand from /super, manage only that brand -----
test("brand admins manage only their own brand; staff keep every brand", async () => {
  const BA = "store-manager@test.local";
  assert.equal((await call("/api/super/admins/invite", { email: BA, brandId: "reformation" }, alice)).status, 403, "players can't invite");
  const inv = await call("/api/super/admins/invite", { email: BA, brandId: "reformation" }, admin);
  assert.equal(inv.status, 200, JSON.stringify(inv.data));
  assert.equal(inv.data.sent, false, "no email service in tests");
  assert.ok((await call("/api/super/admins", null, admin)).data.admins.some((a) => a.email === BA && a.brands.includes("reformation")));
  const ba = await player(BA);
  // Their own brand works, with or without asking for it; the brand list holds only theirs.
  const own = await call("/api/admin/overview", null, ba, "reformation");
  assert.equal(own.status, 200);
  assert.deepEqual(own.data.brands.map((b) => b.id), ["reformation"]);
  assert.equal(own.data.staff, false);
  assert.equal((await call("/api/admin/overview", null, ba)).data.brand.id, "reformation", "no brand asked: their first brand");
  // Another brand: refused for reading and changing.
  assert.equal((await call("/api/admin/overview", null, ba, "apple")).status, 403);
  assert.equal((await call("/api/admin/reports", null, ba, "apple")).status, 403);
  assert.equal((await call("/api/admin/contest", { name: "Sneaky", days: 1, prizes: [], scoring: {}, quiz: { enabled: false } }, ba, "apple")).status, 403);
  // Another brand's contest, reached through their own brand: not found.
  const appleContest = quizId; // launched under the default brand, not Reformation
  assert.equal((await call("/api/admin/contest/end", { id: appleContest }, ba, "reformation")).status, 404);
  assert.equal((await call("/api/admin/questions?id=" + appleContest, null, ba, "reformation")).status, 404);
  // Staff-only things.
  assert.equal((await call("/api/super/overview", null, ba)).status, 403);
  assert.equal((await call("/api/super/brand/new", { name: "Mine Now" }, ba)).status, 403);
  assert.equal((await call("/api/admin/reset", {}, ba)).status, 403);
  // Staff still manage every brand.
  const staffView = (await call("/api/admin/overview", null, admin, "apple")).data;
  assert.equal(staffView.staff, true);
  assert.ok(staffView.brands.length >= 6);
  // Their own password: too short refused; then email + password sign-in works, a wrong one doesn't.
  assert.equal((await call("/api/admin/password", { password: "short" }, ba)).status, 400);
  assert.equal((await call("/api/admin/password", { password: "Reformation-admin-1" }, ba)).status, 200);
  assert.equal((await call("/api/admin/password", { password: "x".repeat(12) }, admin)).status, 400, "staff use the shared password");
  const pw = await call("/api/auth/admin-login", { email: BA, password: "Reformation-admin-1" });
  assert.equal(pw.status, 200);
  assert.equal((await call("/api/admin/overview", null, pw.cookie, "reformation")).status, 200);
  assert.equal((await call("/api/auth/admin-login", { email: BA, password: ADMIN_PW })).status, 401, "the staff password isn't theirs");
  // The launch checklist in /super counts the invited admin.
  const check = (await call("/api/super/brand?id=reformation", null, admin)).data.onboarding;
  assert.equal(check.find((x) => x.id === "admin").done, true);
  assert.ok(check.every((x) => typeof x.done === "boolean" && x.label));
  // Removed: access ends at once.
  assert.equal((await call("/api/super/admins/remove", { email: BA }, admin)).status, 200);
  assert.equal((await call("/api/admin/overview", null, ba, "reformation")).status, 403);
  assert.ok([401, 403].includes((await call("/api/admin/overview", null, pw.cookie, "reformation")).status), "their admin session no longer opens the panel");
});

// ----- Points and the 5-contest limit -----
test("an Earn action credits every joined live contest that scores it, and no other", async () => {
  const a = await launch(admin, "Reviews Count", { scoring: { review: 10 } });
  const b = await launch(admin, "Ratings Only", { scoring: { rating: 3 } });
  for (const id of [a, b]) assert.equal((await call("/api/join", { contestId: id }, alice)).status, 200);
  const product = (await call("/api/state")).data.products[0].id;
  const r = await call("/api/action", { type: "review", productId: product, text: "word ".repeat(31) }, alice);
  assert.equal(r.status, 200);
  const m = await me(alice);
  assert.equal(m.joined[a].points, 10);
  assert.equal(m.joined[b].points, 0);
  assert.equal((await call("/api/action", { type: "review", productId: product, text: "word ".repeat(31) }, alice)).status, 400, "one review per product");
});
test("purchases and referrals count once per product, so they can't be repeated to farm points", async () => {
  const farmer = await player("farmer@test.local");
  const id = await launch(admin, "Farm Test", { scoring: { purchase: 10, referral: 5 } });
  assert.equal((await call("/api/join", { contestId: id }, farmer)).status, 200);
  const product = (await call("/api/state")).data.products[2].id;
  for (const type of ["purchase", "referral"]) {
    assert.equal((await call("/api/action", { type, productId: product }, farmer)).status, 200);
    assert.equal((await call("/api/action", { type, productId: product }, farmer)).status, 400, `second ${type} refused`);
  }
  assert.equal((await me(farmer)).joined[id].points, 15, "only the first of each counted");
});
test("coin ledger: welcome, entry fee, prize and redemption each write one line, and the check finds no mismatch", async () => {
  const ledgy = await player("ledgy@test.local");
  await me(ledgy); // opens the wallet: welcome coins
  const key = await userKey("ledgy@test.local");
  const id = await launch(admin, "Ledger Test", { entry: { type: "coins", fee: 20 }, scoring: { purchase: 10 }, prizes: [{ upTo: 1, coins: 50 }] });
  assert.equal((await call("/api/join", { contestId: id }, ledgy)).status, 200);
  await call("/api/action", { type: "purchase", productId: (await call("/api/state")).data.products[3].id }, ledgy);
  assert.equal((await call("/api/admin/contest/end", { id }, admin)).status, 200);
  const item = (await call("/api/state", null, ledgy)).data.shop.find((i) => i.stock > 0 && i.cost <= 530);
  assert.equal((await call("/api/redeem", { itemId: item.id }, ledgy)).status, 200);
  await new Promise((r) => setTimeout(r, 400)); // log lines are written in batches every 250 ms
  const all = PG ? (await pgQuery("select kind, data from app_log order by id")).rows : fs.readFileSync(DB_FILE + ".log.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const lines = all.filter((x) => x.kind === "ledger" && x.data.user === key).map((x) => x.data);
  assert.deepEqual(lines.map((l) => [l.kind, l.amount]), [["welcome", 500], ["entry_fee", -20], ["prize", 50], ["redeem", -item.cost]]);
  assert.equal(lines.at(-1).balance, (await me(ledgy)).coins, "the newest line shows the wallet balance");
  const check = (await call("/api/super/overview", null, admin)).data.ledger;
  assert.ok(check.checked > 0);
  assert.deepEqual(check.mismatches, []);
});
test("reviews under 30 words earn nothing", async () => {
  const product = (await call("/api/state")).data.products[1].id;
  const r = await call("/api/action", { type: "review", productId: product, text: "too short" }, alice);
  assert.equal(r.status, 400);
});
test("a player can be in at most 5 live contests", async () => {
  const carol = await player("carol@test.local");
  const ids = [];
  for (let i = 1; i <= 6; i++) ids.push(await launch(admin, `Limit ${i}`));
  for (const id of ids.slice(0, 5)) assert.equal((await call("/api/join", { contestId: id }, carol)).status, 200);
  const sixth = await call("/api/join", { contestId: ids[5] }, carol);
  assert.equal(sixth.status, 400);
  assert.match(sixth.data.error, /at most 5/);
});

// ----- Quiz scoring -----
test("quiz: points only for correct answers, perfect bonus, plays limited, answer key hidden", async () => {
  assert.equal((await call("/api/join", { contestId: quizId }, bob)).status, 200);
  const s = await call("/api/quiz/start", { contestId: quizId }, bob);
  assert.equal(s.status, 200, JSON.stringify(s.data));
  const shown = await answerAll(bob, s.data, (q) => q.options.indexOf("RIGHT"));
  assert.ok([...s.data.questions, ...shown].every((q) => !("correct" in q)), "no answer key sent to the browser");
  const f = await call("/api/quiz/finish", { quizId: s.data.quizId }, bob);
  assert.deepEqual([f.data.correct, f.data.perfect, f.data.points], [3, true, 3 * 10 + 5]);
  // Second play: all wrong = 0 points.
  const s2 = await call("/api/quiz/start", { contestId: quizId }, bob);
  const shown2 = await answerAll(bob, s2.data, (q) => q.options.findIndex((o) => o !== "RIGHT"));
  const asked = (first, later) => [...first.questions, ...later].map((q) => q.question), before = new Set(asked(s.data, shown)); // sets come in any order
  assert.ok(before.size >= 3 && asked(s2.data, shown2).every((q) => !before.has(q)), "never repeats questions a player has seen");
  const f2 = await call("/api/quiz/finish", { quizId: s2.data.quizId }, bob);
  assert.deepEqual([f2.data.correct, f2.data.points], [0, 0]);
  assert.equal((await call("/api/quiz/start", { contestId: quizId }, bob)).status, 400, "max 2 plays");
  assert.equal((await me(bob)).joined[quizId].points, 35);
});
test("quiz points go only to the contest the quiz was played in", async () => {
  const m = await me(bob);
  for (const [id, j] of Object.entries(m.joined)) if (id !== quizId) assert.equal(j.points, 0);
});

// ----- Prize payout -----
test("ending a contest pays coin prizes by rank and only once", async () => {
  const id = await launch(admin, "Payout Test", { scoring: { rating: 3 } });
  const dave = await player("winner@test.local"), erin = await player("erin@test.local");
  for (const c of [dave, erin]) await call("/api/join", { contestId: id }, c);
  const product = (await call("/api/state")).data.products[2].id;
  await call("/api/action", { type: "rating", productId: product, stars: 5 }, dave); // dave 3 pts, erin 0
  const before = { dave: (await me(dave)).coins, erin: (await me(erin)).coins };
  assert.equal((await call("/api/admin/contest/end", { id }, admin)).status, 200);
  assert.equal((await me(dave)).coins, before.dave + 300);
  assert.equal((await me(erin)).coins, before.erin, "0 points wins nothing, even inside the prize ranks (Dec 9 QA, G-01)");
  assert.equal((await call("/api/join", { contestId: id }, await player("late@test.local"))).status, 400, "ended contests can't be joined");
});

// ----- Login streak and leaderboards -----
test("login streak: day 1 credits streak points once per day", async () => {
  const fay = await player("fay@test.local");
  const id = await launch(admin, "Streak Test", { scoring: { streak: 5 } });
  await call("/api/join", { contestId: id }, fay);
  const r = await call("/api/checkin", {}, fay);
  assert.deepEqual([r.data.day, r.data.credited.find((c) => c.contestId === id)?.points], [1, 5]);
  const again = await call("/api/checkin", {}, fay);
  assert.equal(again.data.already, true);
  assert.equal((await me(fay)).joined[id].points, 5);
});
test("login streak: a new player who checks in before joining still gets today's bonus when they join", async () => {
  const gus = await player("gus@test.local");
  const id = await launch(admin, "Streak Join Later", { scoring: { streak: 5 } });
  const r = await call("/api/checkin", {}, gus); // signs in first: no contests joined yet
  assert.deepEqual([r.data.day, r.data.credited.length], [1, 0]);
  const j = await call("/api/join", { contestId: id }, gus);
  assert.equal(j.data.streakBonus, 5);
  assert.equal((await me(gus)).joined[id].points, 5);
  // A second contest joined the same day also gets today's bonus, but only once each.
  const id2 = await launch(admin, "Streak Join Later 2", { scoring: { streak: 5 } });
  await call("/api/join", { contestId: id2 }, gus);
  await call("/api/join", { contestId: id2 }, gus);
  assert.equal((await me(gus)).joined[id2].points, 5);
});
test("login streak: joining a contest on a no-bonus day or before checking in adds nothing", async () => {
  const hal = await player("hal@test.local");
  const id = await launch(admin, "Streak No Checkin", { scoring: { streak: 5 } });
  const j = await call("/api/join", { contestId: id }, hal);
  assert.equal(j.data.streakBonus || 0, 0);
  assert.equal((await me(hal)).joined[id].points, 0);
});
test("login streak: back-to-back days count up, day 3 pays double", async () => {
  const id = await launch(admin, "Streak Day 3", { scoring: { streak: 5 } });
  await call("/api/join", { contestId: id }, bob);
  const r = await call("/api/checkin", {}, bob);
  assert.equal(r.data.day, 3);
  assert.equal(r.data.credited.find((c) => c.contestId === id)?.points, 10);
});
// ----- Contest leaderboard rules (Build 5) -----
const board = async (id, cookie) => (await call("/api/state", null, cookie)).data.contests.find((c) => c.id === id);
test("contest ties: on equal points, whoever reached the score first ranks higher", async () => {
  const id = await launch(admin, "Tie Test", { scoring: { purchase: 10 } });
  const jay = await player("jay@test.local"), ivy = await player("ivy@test.local"); // jay signed up and joined first
  for (const c of [jay, ivy]) await call("/api/join", { contestId: id }, c);
  const product = (await call("/api/state")).data.products[0].id;
  await call("/api/action", { type: "purchase", productId: product }, ivy); // ivy reaches 10 first
  await new Promise((r) => setTimeout(r, 5));
  await call("/api/action", { type: "purchase", productId: product }, jay);
  assert.deepEqual([(await me(ivy)).joined[id].rank, (await me(jay)).joined[id].rank], [1, 2]);
});
test("demo players have no rank and never take a prize from a real player", async () => {
  const kim = await player("kim@test.local");
  await call("/api/profile", { name: "Kim" }, kim);
  await call("/api/join", { contestId: demoId }, kim);
  const product = (await call("/api/state")).data.products[0].id;
  await call("/api/action", { type: "purchase", productId: product }, kim); // 10 points vs the demo player's 1000
  const c = await board(demoId, kim);
  assert.deepEqual(c.leaderboard.map((r) => [r.name, r.rank, r.demo]), [["Demo Big", null, true], ["Kim", 1, false]]);
  assert.equal(c.leaderboard[1].prize.coins, 300);
  assert.equal(c.players, 1, "player count is real players only");
  const before = (await me(kim)).coins;
  await call("/api/admin/contest/end", { id: demoId }, admin);
  assert.equal((await me(kim)).coins, before + 300, "first real player gets the 1st prize");
});
test("contest leaderboards send the top 20 plus your own row, with no player ids or emails", async () => {
  const id = bigId, cookies = bigCookies;
  const product = (await call("/api/state")).data.products[0].id;
  for (let i = 0; i < 21; i++) assert.equal((await call("/api/action", { type: "purchase", productId: product }, cookies[i])).status, 200); // the 22nd stays on 0
  const c = await board(id, cookies[21]);
  assert.equal(c.players, 22);
  assert.equal(c.leaderboard.length, 21, "top 20 + your own row");
  assert.deepEqual([c.leaderboard[20].you, c.leaderboard[20].gap, c.leaderboard[20].rank], [true, true, null], "0 points: shown, but no rank (G-01)");
  const json = JSON.stringify((await call("/api/state")).data.contests);
  assert.ok(!/"user"|u_[0-9a-f]{16}|@/.test(json), "no player ids or emails in public contest data");
});
test("live updates: an open page is told when points change, with no player data", async () => {
  const ac = new AbortController();
  const res = await fetch(BASE + "/api/live", { signal: ac.signal });
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const reader = res.body.getReader();
  let text = "";
  const got = (async () => { while (!text.includes("event: change")) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); } })();
  const product = (await call("/api/state")).data.products[1].id;
  await call("/api/action", { type: "purchase", productId: product }, alice);
  await Promise.race([got, new Promise((_, no) => setTimeout(() => no(new Error("no change event within 3 s")), 3000))]);
  ac.abort();
  assert.match(text, /event: change\ndata: \d+/);
  assert.ok(!/@|u_|points/.test(text), "the message carries no player data");
});
test("general leaderboards count one brand only: points at brand A don't show on brand B's boards", async () => {
  const dana = await player("dana@test.local");
  const id = await launch(admin, "Board Brand Test", { scoring: { purchase: 25 } }); // default brand
  assert.equal((await call("/api/join", { contestId: id }, dana)).status, 200);
  await call("/api/action", { type: "purchase", productId: (await call("/api/state")).data.products[4].id }, dana);
  const home = (await call("/api/state", null, dana)).data.general;
  assert.ok(home.mine.mostPoints.value >= 25 && home.mine.mostPoints.rank >= 1);
  const other = (await call("/api/state", null, dana, "nike")).data.general;
  assert.equal(other.mine.mostPoints.value, 0, "no points at Nike");
  assert.equal(other.mine.mostPoints.rank, null);
  assert.ok(!other.mostPoints.some((r) => r.you), "not on Nike's board");
});
test("leaderboards show rewards and streaks, and your own rank", async () => {
  const g = (await call("/api/state", null, bob)).data.general;
  assert.ok(Array.isArray(g.rewards) && Array.isArray(g.longestStreak));
  assert.equal(g.mine.longestStreak.value, 3);
  assert.ok(g.mine.mostPoints.rank >= 1);
  assert.equal((await call("/api/state")).data.general.mine, null, "signed-out visitors get no personal ranks");
  assert.ok(!JSON.stringify(g).includes("@"), "no emails on public leaderboards");
});

test("admin password guessing is blocked after 5 tries (429)", async () => {
  let last;
  for (let i = 0; i < 6; i++) last = await call("/api/auth/admin-login", { email: ADMIN, password: `guess-${i}` });
  assert.equal(last.status, 429);
});

// ----- Quiz mix rules (pure functions, no server) -----
test("quiz mix: 5 questions = 3 brand + 1 industry + 1 general", () => {
  assert.deepEqual(quotaFor("mix", 5), { brand: 3, industry: 1, general: 1 });
  assert.deepEqual(quotaFor("general", 5), { brand: 0, industry: 0, general: 5 });
});
test("quiz checks drop questions that mention the brief, repeat, or have duplicate options", () => {
  const q = (question, extra = {}) => ({ question, options: ["a", "b", "c", "d"], correct_index: 0, explanation: "x", difficulty: "easy", category: "general", ...extra });
  const out = pickQuestions({ questions: [q("According to the brief, what?"), q("Same?"), q("same?"), q("Dupes?", { options: ["a", "a", "b", "c"] }), q("Fine one?"), q("Another?")] }, { quota: { brand: 0, industry: 0, general: 3 }, count: 3 });
  assert.deepEqual(out.map((x) => x.question).sort(), ["Another?", "Fine one?", "Same?"]);
});

// ----- Build 5 follow-ups (bug sheet): separate admin sign-in, saved winners, admin Reports -----
test("admin sign-in doesn't replace the player account open in the same browser", async () => {
  const both = `${alice}; ${admin}`;
  assert.equal((await me(both)).email, "alice@test.local");
  assert.equal((await call("/api/admin/overview", null, both)).status, 200);
  assert.equal((await call("/api/admin/overview", null, alice)).status, 403);
});

test("Reports: points per action per contest, coins spent, and coupons marked used", async () => {
  const carol = await player("reports@test.local");
  const id = await launch(admin, "Report Test", { scoring: { review: 10, rating: 3, streak: 5 } });
  const j = await call("/api/join", { contestId: id }, carol);
  assert.equal(j.status, 200, JSON.stringify(j.data));
  const { products, shop } = (await call("/api/state", null, carol)).data;
  assert.equal((await call("/api/action", { type: "rating", productId: products.at(-1).id, stars: 5 }, carol)).status, 200);
  const item = shop.filter((x) => x.stock > 0).sort((a, b) => a.cost - b.cost)[0];
  const red = await call("/api/redeem", { itemId: item.id }, carol);
  assert.equal(red.status, 200, JSON.stringify(red.data));

  let R = (await call("/api/admin/reports", null, admin)).data;
  assert.deepEqual(R.earn.find((c) => c.id === id).tally.rating, { count: 1, points: 3 });
  assert.ok(R.coins.shop >= item.cost && R.coins.welcome >= 500);
  const k = R.coupons.find((c) => c.code === red.data.code);
  assert.equal(k.status, "issued");
  assert.equal(k.cost, item.cost);
  assert.equal((await call("/api/admin/reports", null, carol)).status, 403); // players can't read reports
  assert.equal((await call("/api/admin/coupon", { code: red.data.code, status: "used" }, admin)).status, 200);
  R = (await call("/api/admin/reports", null, admin)).data;
  assert.equal(R.coupons.find((c) => c.code === red.data.code).status, "used");
  assert.equal((await me(carol)).coupons.find((c) => c.code === red.data.code).status, "used");
  // The tally is admin-only: players' contest data doesn't carry it.
  assert.equal((await call("/api/state", null, carol)).data.contests.find((c) => c.id === id).tally, undefined);
});

test("winners are saved on the contest when it ends", async () => {
  const dave = await player("winner@test.local");
  assert.equal((await call("/api/profile", { name: "Dave Winner" }, dave)).status, 200);
  const id = await launch(admin, "Winners Test");
  await call("/api/join", { contestId: id }, dave);
  const { products } = (await call("/api/state", null, dave)).data;
  await call("/api/action", { type: "rating", productId: products[0].id, stars: 4 }, dave);
  assert.equal((await call("/api/admin/contest/end", { id }, admin)).status, 200);
  const R = (await call("/api/admin/reports", null, admin)).data;
  const w = R.winners.find((c) => c.name === "Winners Test").winners;
  assert.deepEqual(w.map(({ name, rank, coins }) => ({ name, rank, coins })), [{ name: "Dave Winner", rank: 1, coins: 300 }]);
});

// ----- Ads (simulated) and My Profile history -----
test("sign-in code: right code signs in once; wrong codes lock it after 5 tries; one email's code can't sign in another", async () => {
  // Right code signs in, and works only once (the emailed link is used up too).
  let r = await call("/api/auth/request", { email: "coder@test.local" });
  assert.match(r.data.devCode, /^\d{4}$/);
  const ok = await call("/api/auth/code", { email: "coder@test.local", code: r.data.devCode });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.match((await me(ok.cookie)).name, /^Player \d{5}$/, "a new player's name doesn't come from the email");
  assert.equal((await call("/api/auth/code", { email: "coder@test.local", code: r.data.devCode })).status, 400);
  const token = new URL(r.data.devLink).searchParams.get("token");
  assert.equal((await call("/api/auth/verify", { token })).status, 400);

  // Someone else's code doesn't work for this email.
  const a = await call("/api/auth/request", { email: "codea@test.local" });
  const b = await call("/api/auth/request", { email: "codeb@test.local" });
  if (a.data.devCode !== b.data.devCode) assert.equal((await call("/api/auth/code", { email: "codeb@test.local", code: a.data.devCode })).status, 400);

  // 5 wrong tries and even the right code stops working.
  r = await call("/api/auth/request", { email: "guess@test.local" });
  const wrong = String((Number(r.data.devCode) + 1) % 10000).padStart(4, "0");
  for (let i = 1; i <= 5; i++) {
    const w = await call("/api/auth/code", { email: "guess@test.local", code: wrong });
    assert.equal(w.status, 400);
    assert.match(w.data.error, i < 5 ? new RegExp(`${5 - i} tr`) : /Too many wrong tries/);
  }
  assert.equal((await call("/api/auth/code", { email: "guess@test.local", code: r.data.devCode })).status, 400);
  assert.equal((await call("/api/auth/code", { email: "guess@test.local", code: "12a4" })).status, 400);
});

test("ads: points only after watching to the end, tracked per campaign; admin-only launch with https links", async () => {
  const viewer = await player("viewer@test.local");
  const O = (await call("/api/admin/overview", null, admin)).data;
  for (const a of O.ads) await call("/api/admin/ad/status", { id: a.id, status: "paused" }, admin); // only the test ad runs
  assert.equal((await call("/api/admin/ad", { name: "Bad link", creative: { url: "http://insecure.example" } }, admin)).status, 400);
  assert.equal((await call("/api/admin/ad", { name: "Not admin" }, viewer)).status, 403);
  assert.equal((await call("/api/admin/ad", { name: "Test ad", source: "network", seconds: 5, ecpm: 10, creative: { type: "card", headline: "Test", url: "https://example.com/" } }, admin)).status, 200);
  const id = await launch(admin, "Ad Test", { scoring: { ad: 4 } });
  await call("/api/join", { contestId: id }, viewer);

  const s = await call("/api/ads/start", {}, viewer);
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.equal(s.data.ad.creative.headline, "Test");
  assert.deepEqual(s.data.points, [{ contest: "Ad Test", points: 4 }]);
  assert.equal((await call("/api/ads/complete", { viewId: s.data.viewId }, viewer)).status, 400); // not played
  assert.equal((await call("/api/ads/play", { viewId: s.data.viewId }, alice)).status, 403); // someone else's view
  await call("/api/ads/play", { viewId: s.data.viewId }, viewer);
  assert.equal((await call("/api/ads/complete", { viewId: s.data.viewId }, viewer)).status, 400); // too early
  assert.equal((await call("/api/ads/click", { viewId: s.data.viewId }, viewer)).data.url, "https://example.com/");
  await new Promise((r) => setTimeout(r, 5000));
  const done = await call("/api/ads/complete", { viewId: s.data.viewId }, viewer);
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.equal(done.data.me.joined[id].points, 4);
  assert.equal(done.data.me.adsLeftToday, 4);
  assert.equal((await call("/api/ads/complete", { viewId: s.data.viewId }, viewer)).status, 400); // once per view

  const ad = (await call("/api/admin/overview", null, admin)).data.ads.find((a) => a.name === "Test ad");
  assert.deepEqual(ad.stats, { impressions: 1, plays: 1, completions: 1, clicks: 1 });
  assert.equal(ad.estRevenueUSD, 10 / 1000);
  const R = (await call("/api/admin/reports", null, admin)).data;
  assert.deepEqual(R.earn.find((c) => c.id === id).tally.ad, { count: 1, points: 4 });

  // My Profile → game history shows the ad points, newest first; it needs sign-in.
  const h = (await call("/api/me/history", null, viewer)).data.items;
  assert.equal(h[0].type, "ad_completed");
  assert.ok(h.some((x) => x.type === "points" && x.points === 4 && x.contest === "Ad Test"));
  assert.equal((await call("/api/me/history")).status, 401);
});
test("reward prizes (no coins) go to the winner's coupons when the contest ends", async () => {
  const id = await launch(admin, "Reward Prize Test", { scoring: { purchase: 10 }, prizes: [{ upTo: 1, coins: 0, note: "Free AirPods" }, { upTo: 3, coins: 0, note: "20% off coupon" }] });
  const rae = await player("rae@test.local");
  await call("/api/join", { contestId: id }, rae);
  const product = (await call("/api/state")).data.products[0].id;
  await call("/api/action", { type: "purchase", productId: product }, rae);
  const before = await me(rae);
  const r = await call("/api/admin/contest/end", { id }, admin);
  assert.deepEqual(r.data.paid.map(({ rank, coins, note }) => ({ rank, coins, note })), [{ rank: 1, coins: 0, note: "Free AirPods" }]);
  const after = await me(rae);
  assert.equal(after.coins, before.coins, "no coins for a reward-only prize");
  assert.match(after.coupons[0].name, /Free AirPods/);
  assert.match(after.coupons[0].code, /^WIN-/);
});
test("brand + industry quiz mix has no general-knowledge questions", () => {
  assert.deepEqual(quotaFor("brand_industry", 5), { brand: 3, industry: 2, general: 0 });
});
test("admin sees each quiz question with its answer and player stats; players can't", async () => {
  const qa = await player("qa@test.local");
  await call("/api/join", { contestId: quizId }, qa);
  const s = await call("/api/quiz/start", { contestId: quizId }, qa);
  assert.equal(s.status, 200, JSON.stringify(s.data));
  await call("/api/quiz/answer", { quizId: s.data.quizId, index: 0, choice: 0 }, qa);
  const r = await call(`/api/admin/questions?id=${quizId}`, null, admin);
  assert.equal(r.status, 200);
  const all = [...r.data.sets.flatMap((x) => x.questions), ...r.data.earlier];
  const asked = all.find((q) => q.question === s.data.questions[0].question);
  assert.ok(asked && asked.answered >= 1, "the answered question shows a play");
  assert.equal(r.data.sets[0].questions[0].answer, "RIGHT");
  assert.equal((await call(`/api/admin/questions?id=${quizId}`, null, qa)).status, 403);
});
test("balanced difficulty picks 1 easy, 3 medium and 1 hard when the AI offers them", () => {
  const mk = (i, category, difficulty) => ({ question: `Balanced q${i}?`, options: ["a", "b", "c", "d"], correct_index: 0, explanation: "x", difficulty, category });
  const parsed = { questions: [mk(1, "brand", "easy"), mk(2, "brand", "easy"), mk(3, "brand", "medium"), mk(4, "brand", "medium"), mk(5, "industry", "hard"), mk(6, "industry", "medium"), mk(7, "industry", "easy")] };
  const q = pickQuestions(parsed, { quota: quotaFor("brand_industry", 5), count: 5, difficulty: "balanced" });
  const n = (k, v) => q.filter((x) => x[k] === v).length;
  assert.deepEqual([n("difficulty", "easy"), n("difficulty", "medium"), n("difficulty", "hard")], [1, 3, 1]);
  assert.deepEqual([n("category", "brand"), n("category", "industry")], [3, 2]);
});
test("admin can add demo players to a contest: shown with no rank, never paid", async () => {
  const id = await launch(admin, "Demo Players Test", { scoring: { purchase: 10 }, prizes: [{ upTo: 3, coins: 100 }] });
  const r = await call("/api/admin/contest/demo-players", { id, count: 5, maxPoints: 200 }, admin);
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.demoPlayers.map((p) => p.points), [200, 160, 115, 75, 30]);
  const c = await board(id, alice);
  assert.ok(c.leaderboard.every((x) => x.demo && x.rank === null && !x.prize));
  assert.equal((await call("/api/admin/contest/demo-players", { id, count: 5 }, alice)).status, 403);
  const end = await call("/api/admin/contest/end", { id }, admin);
  assert.deepEqual(end.data.paid, [], "demo players are never paid");
});

// ----- Brands side by side (Post-Demo Day Step 1) -----
const state = async (cookie, brand) => (await call("/api/state", null, cookie, brand)).data;
test("brands: each brand shows only its own contests, catalog and currency", async () => {
  const id = await launch(admin, "Ignored", {}); // GlowCart (default brand)
  const r = await call("/api/admin/contest", { name: "Apple Only Contest", days: 3, scoring: { review: 5 }, quiz: { enabled: false } }, admin, "apple");
  assert.equal(r.status, 200);
  const glow = await state(alice), apple = await state(alice, "apple");
  assert.equal(glow.brand.id, "glowcart"); assert.equal(apple.brand.id, "apple");
  assert.equal(apple.brand.symbol, "$"); assert.equal(apple.brand.timeZone, "America/New_York");
  assert.ok(apple.contests.some((c) => c.name === "Apple Only Contest") && apple.contests.every((c) => c.brandId === "apple"));
  assert.ok(!glow.contests.some((c) => c.name === "Apple Only Contest") && glow.contests.some((c) => c.id === id));
  assert.ok(apple.products.some((p) => p.name === "iPhone 16") && !glow.products.some((p) => p.name === "iPhone 16"));
  assert.equal((await call("/api/state", null, alice, "no-such-brand")).status, 404, "an unknown brand is 'League not found' (Dec 9 QA, L-12)");
});
test("brands: one coins wallet per brand; spending on one leaves the other alone", async () => {
  const cara = await player("cara@test.local");
  const before = (await state(cara)).me.coins;
  const item = (await state(cara)).shop.find((x) => x.cost <= before && !x.grantsPass);
  assert.equal((await call("/api/redeem", { itemId: item.id }, cara)).status, 200);
  assert.equal((await state(cara)).me.coins, before - item.cost);
  const apple = (await state(cara, "apple")).me;
  assert.equal(apple.coins, 500, "a new brand opens with its own welcome coins");
  assert.equal(apple.coupons.length, 0, "GlowCart coupons don't show on Apple");
  assert.equal((await call("/api/redeem", { itemId: item.id }, cara, "apple")).status, 404, "another brand's shop item can't be bought here");
});
test("brands: editing one brand's facts clears only that brand's question pools", async () => {
  const pool = async (brand) => (await call("/api/admin/overview", null, admin, brand)).data.contests.find((c) => c.id === quizId)?.pool.sets;
  const had = await pool();
  assert.ok(had >= 1);
  const ov = (await call("/api/admin/overview", null, admin, "apple")).data;
  assert.equal(ov.brand.id, "apple");
  const r = await call("/api/admin/brand", { name: "Apple", industry: ov.brand.industry, market: ov.brand.market, currency: "USD", timeZone: "America/Chicago", facts: [...ov.brand.facts, "Test fact."] }, admin, "apple");
  assert.equal(r.status, 200);
  assert.equal(await pool(), had, "GlowCart's pool is untouched");
  assert.equal((await call("/api/admin/overview", null, admin, "apple")).data.brand.timeZone, "America/Chicago");
  assert.ok(!(await call("/api/admin/overview", null, admin)).data.brand.facts.includes("Test fact."), "facts never mix across brands");
});
test("brands: one-time migration keeps every contest, player and coin", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-mig-"));
  const file = path.join(dir, "db.json"), port = PORT + 100, base = `http://127.0.0.1:${port}`;
  const old = {
    version: 8, brand: { name: "Apple", industry: "Tech", market: "the United States", currency: "USD", facts: ["a", "b", "c"] },
    products: [{ id: "x1", name: "iPhone 16", emoji: "📱", price: 799, category: "iPhone", details: "" }], productStats: { x1: { reviews: 2, ratings: [5], purchases: 1 } },
    shop: [{ id: "s1", name: "₹250 GlowCart Voucher", category: "Coupons", emoji: "🎫", cost: 300, stock: 100 }, { id: "s7", name: "VIP Contest Entry Pass", category: "Passes", emoji: "🏆", cost: 400, stock: 50, grantsPass: true }], ads: [], pools: {}, loginTokens: {}, loginCodes: {}, sessions: {}, aiTotals: { calls: 0, ok: 0, costUSD: 0, okMs: 0 },
    contests: [
      { id: "winter", name: "GlowCart Winter League", status: "ended", endsAt: 1, desc: "", entry: { type: "free", fee: 0 }, prizes: [], scoring: { ad: 0, streak: 0 }, quiz: { enabled: false, topic: "mix" }, seedPlayers: [], tally: {} },
      { id: "apple-trivia", name: "Apple Trivia Live", status: "live", endsAt: Date.now() + 86_400_000, desc: "", entry: { type: "free", fee: 0 }, prizes: [], scoring: { ad: 0, streak: 0 }, quiz: { enabled: false, topic: "mix" }, seedPlayers: [], tally: {} },
    ],
    users: { u_old: { key: "u_old", email: "old@test.local", name: "Old", coins: 735, coupons: [{ code: "CRX-1", name: "Coupon" }], hasVipPass: true, streak: { day: 4, last: "2026-12-07", best: 6 }, joined: { "apple-trivia": { points: 40, plays: 1 } }, done: {}, seen: {}, history: [{ t: 1, what: "Welcome bonus", coins: 500 }], stats: { pointsEarned: 40, coinsEarned: 500, coinsSpent: 0, quizPlays: 1 }, createdAt: 1 } },
  };
  fs.writeFileSync(file, JSON.stringify(old));
  const env = { ...process.env, PORT: String(port), HOST: "127.0.0.1", DB_FILE: file, NODE_ENV: "test", APP_URL: base, DATABASE_URL: "", ANTHROPIC_API_KEY: "", BREVO_API_KEY: "", ADMIN_EMAILS: ADMIN, ADMIN_PASSWORD_HASH: hashPassword(ADMIN_PW) };
  const srv = spawn(process.execPath, ["server.js"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let errOut = "";
  srv.stderr.on("data", (d) => { errOut += d; });
  // Fail at once if the server crashes while migrating (instead of waiting forever for "running").
  await new Promise((ok, no) => { srv.stdout.on("data", (d) => String(d).includes("running") && ok()); srv.on("exit", (code) => no(new Error(`server exited (${code}) while migrating:\n${errOut.slice(0, 800)}`))); });
  srv.kill("SIGTERM"); await new Promise((r) => srv.on("exit", r));
  const db = readFileDb(file);
  const ledger = fs.readFileSync(file + ".log.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.kind === "ledger").map((x) => x.data);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(db.brands.apple.shop.map((i) => i.id), ["as1", "as2"], "v14: GlowCart's seed items in Apple's shop become Apple's own");
  assert.deepEqual(ledger.map((l) => [l.user, l.brandId, l.kind, l.balance]), [["u_old", "apple", "opening", 735]], "v13: one opening ledger line per wallet");
  assert.deepEqual(Object.keys(db.brands).sort(), ["amazon", "apple", "bonobos", "glowcart", "nike", "reformation"]);
  assert.ok(db.contests.some((c) => c.id === "nike-trivia" && c.brandId === "nike" && c.status === "live"), "v10 adds the demo brands' contests");
  assert.equal(db.defaultBrand, "apple");
  assert.equal(db.brands.apple.timeZone, "America/New_York");
  assert.equal(db.brands.apple.productStats.x1.reviews, 2, "the live brand keeps its catalog stats");
  assert.equal(db.brands.glowcart.products.length, 6, "GlowCart rebuilt from its seed");
  assert.deepEqual(db.contests.slice(0, 2).map((c) => [c.id, c.brandId]), [["winter", "glowcart"], ["apple-trivia", "apple"]]);
  const u = db.users.u_old;
  assert.equal(u.wallets.apple.coins, 735); assert.equal(u.wallets.apple.coupons[0].code, "CRX-1");
  assert.equal(u.wallets.apple.hasVipPass, true); assert.equal(u.wallets.apple.streak.best, 6);
  assert.equal(u.coins, undefined); assert.equal(u.joined["apple-trivia"].points, 40);
  for (const k of ["brand", "products", "productStats", "shop", "ads"]) assert.equal(db[k], undefined);
});
test("brands: admin adds a brand and sets its colors; players get them on /b/<slug>", async () => {
  const r = await call("/api/super/brand/new", { name: "Test Outfitters" }, admin);
  assert.equal(r.status, 200); assert.equal(r.data.id, "test-outfitters");
  assert.equal((await call("/api/super/brand/new", { name: "Test Outfitters" }, admin)).status, 409);
  assert.equal((await call("/api/super/brand/new", { name: "Nope" }, alice)).status, 403);
  const ov = (await call("/api/admin/overview", null, admin, "test-outfitters")).data;
  const save = await call("/api/admin/brand", { name: ov.brand.name, industry: "Outdoor", market: ov.brand.market, currency: "USD", facts: ["a", "b", "c"], tagline: "Go outside", theme: { acc: "#FF0000", bg: "#101010", card: "javascript:x" } }, admin, "test-outfitters");
  assert.equal(save.status, 200);
  const b = (await state(alice, "test-outfitters")).brand;
  assert.deepEqual(b.theme, { acc: "#ff0000", bg: "#101010" }, "only hex colors are kept");
  await call("/api/admin/brand", { name: ov.brand.name, industry: "Outdoor", market: ov.brand.market, currency: "USD", facts: ["a", "b", "c"], theme: { mode: "light", font: "serif", corners: "x;}", btnShape: "pill", side: "#000000", sideTxt: "red" } }, admin, "test-outfitters");
  assert.deepEqual((await state(alice, "test-outfitters")).brand.theme, { side: "#000000", mode: "light", font: "serif", btnShape: "pill" }, "only known choices are kept");
  assert.equal(b.tagline, "Go outside");
  const page = await fetch(`${BASE}/b/test-outfitters`);
  assert.equal(page.status, 200); assert.match(await page.text(), /<html/i);
  assert.equal((await fetch(`${BASE}/b/../server.js`)).status, 404);
});
test("brands: the four demo brands come with live contests and real-brand notes", async () => {
  for (const id of ["bonobos", "reformation", "nike", "amazon"]) {
    const st = await state(null, id);
    assert.equal(st.brand.real, true);
    assert.equal(st.brand.theme.mode, "light", "each demo brand has its website-style look");
    assert.equal(st.contests.filter((c) => c.status === "live").length, 2, id);
    assert.ok(st.contests.every((c) => c.leaderboard.length > 0), "demo players fill the boards");
  }
});
// ---------- Client API v1 ----------
async function v1(method, p, key, body) {
  const res = await fetch(BASE + p, { method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => null) };
}
test("client API: keys are per brand, shown once, revocable", async () => {
  assert.equal((await call("/api/admin/api/key/new", { label: "x" }, alice, "nike")).status, 403);
  const made = await call("/api/admin/api/key/new", { label: "Store" }, admin, "nike");
  assert.equal(made.status, 200); assert.match(made.data.key, /^crx_/);
  const key = made.data.key;
  const list = (await call("/api/admin/api", null, admin, "nike")).data;
  assert.ok(!JSON.stringify(list).includes(key), "the key itself is never shown again");
  assert.equal((await v1("GET", "/api/v1/brand", null)).status, 401);
  assert.equal((await v1("GET", "/api/v1/brand", "crx_wrongwrongwrongwrongwrong")).status, 401);
  const me = await v1("GET", "/api/v1/brand", key);
  assert.equal(me.status, 200); assert.equal(me.data.id, "nike", "the key decides the brand");
  assert.equal((await fetch(BASE + "/api/v1/brand", { headers: { Authorization: `Bearer ${key}`, "X-Brand": "apple" } }).then((r) => r.json())).id, "nike", "X-Brand can't switch brands");
  assert.equal((await v1("GET", "/api/v1/brand/leaderboard?contestId=apple-trivia", key)).status, 404, "can't read another brand's contest");
  await call("/api/admin/api/key/revoke", { id: list.keys[0].id }, admin, "nike");
  assert.equal((await v1("GET", "/api/v1/brand", key)).status, 401, "revoked keys stop working");
});
test("client API: catalog sync, purchases once per order, contests and leaderboard", async () => {
  const key = (await call("/api/admin/api/key/new", {}, admin, "amazon")).data.key;
  const bad = await v1("PUT", "/api/v1/brand/catalog", key, { products: [{ id: "a b", name: "X", price: 1 }] });
  assert.equal(bad.status, 400);
  const sync = await v1("PUT", "/api/v1/brand/catalog", key, { products: [{ id: "chino-1", name: "Stretch Chino", price: 98, category: "Pants" }, { id: "shirt-1", name: "Oxford Shirt", price: 79 }] });
  assert.equal(sync.status, 200); assert.equal(sync.data.products, 2);
  assert.deepEqual((await state(null, "amazon")).products.map((p) => p.id), ["chino-1", "shirt-1"]);
  const shopper = await player("buyer@test.local");
  await call("/api/join", { contestId: "amazon-league" }, shopper, "amazon");
  const before = (await state(shopper, "amazon")).me.joined["amazon-league"].points;
  const p1 = await v1("POST", "/api/v1/brand/purchases", key, { orderId: "ORD-1", email: "Buyer@Test.local", productId: "chino-1" });
  assert.equal(p1.status, 200); assert.equal(p1.data.player, true);
  const again = await v1("POST", "/api/v1/brand/purchases", key, { orderId: "ORD-1", email: "buyer@test.local", productId: "chino-1" });
  assert.equal(again.data.duplicate, true);
  const after = (await state(shopper, "amazon")).me.joined["amazon-league"].points;
  assert.ok(p1.data.credited.length > 0, "the league scores purchases");
  assert.equal(after - before, p1.data.credited.reduce((s, c) => s + c.points, 0), "credited once");
  const cs = await v1("GET", "/api/v1/brand/contests", key);
  assert.equal(cs.status, 200, JSON.stringify(cs.data));
  assert.deepEqual(cs.data.contests.map((c) => c.id).sort(), ["amazon-league", "amazon-trivia"]);
  const lb = await v1("GET", "/api/v1/brand/leaderboard?contestId=amazon-league", key);
  assert.ok(lb.data.leaderboard.every((r) => !("email" in r) && !("user" in r)), "no emails or ids");
  assert.ok(lb.data.leaderboard.some((r) => r.name), "real players only");
});
test("client API: store sign-in link opens only that brand's League; admins refused", async () => {
  const key = (await call("/api/admin/api/key/new", {}, admin, "reformation")).data.key;
  assert.equal((await v1("POST", "/api/v1/brand/shoppers/token", key, { email: ADMIN })).status, 403);
  assert.equal((await call("/api/super/admins/invite", { email: "ref-admin@test.local", brandId: "reformation" }, admin)).status, 200);
  assert.equal((await v1("POST", "/api/v1/brand/shoppers/token", key, { email: "ref-admin@test.local" })).status, 403, "brand admins too");
  const t = await v1("POST", "/api/v1/brand/shoppers/token", key, { email: "storeshopper@test.local" });
  assert.equal(t.status, 200);
  const token = new URL(t.data.url).searchParams.get("token");
  const v = await call("/api/auth/verify", { token });
  assert.equal(v.data.next, "/b/reformation");
  const st = await state(v.cookie, "apple");
  assert.equal(st.brand.id, "reformation", "a store session stays in its brand");
  assert.equal((await call("/api/auth/verify", { token })).status, 400, "one-time link");
});
test("contest deep link (Batch 5d): a store sign-in lands on a live contest of its own brand only, never another brand's or a URL", async () => {
  const key = (await call("/api/admin/api/key/new", {}, admin, "bonobos")).data.key;
  const verify = async (body) => {
    const t = await v1("POST", "/api/v1/brand/shoppers/token", key, { email: "deeplink@test.local" });
    const v = await call("/api/auth/verify", { token: new URL(t.data.url).searchParams.get("token"), ...body });
    assert.equal(v.status, 200, JSON.stringify(v.data)); return v.data.next;
  };
  assert.equal(await verify({ contest: "bonobos-league" }), "/b/bonobos#contest=bonobos-league");
  // Another brand's contest, a URL, a made-up id, a non-string, or a `next` address: the brand's page, nothing added.
  for (const bad of [{ contest: "apple-trivia" }, { contest: "https://evil.example/x" }, { contest: "//evil.example" }, { contest: "bonobos-league#x" },
    { contest: "no-such-contest" }, { contest: ["bonobos-league"] }, { next: "https://evil.example" }, { next: "bonobos-league" }])
    assert.equal(await verify(bad), "/b/bonobos", JSON.stringify(bad));
  // A contest of this brand that has ended: not used either.
  const made = await call("/api/admin/contest", { name: "Deep link ended", days: 1, entry: { type: "free" }, prizes: [{ upTo: 1, coins: 10 }], scoring: { review: 1 }, quiz: { enabled: false } }, admin, "bonobos");
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const ended = (await state(admin, "bonobos")).contests.find((c) => c.name === "Deep link ended").id;
  assert.equal((await call("/api/admin/contest/end", { id: ended }, admin, "bonobos")).status, 200);
  assert.equal(await verify({ contest: ended }), "/b/bonobos");
  // An emailed (non-store) link ignores it: the usual "/".
  const r = await call("/api/auth/request", { email: "deeplink-email@test.local" });
  const v = await call("/api/auth/verify", { token: new URL(r.data.devLink).searchParams.get("token"), contest: "bonobos-league" });
  assert.equal(v.data.next, "/");
});
test("no tap when already signed in as that shopper: {auto: true} uses the link only for the same account, never another brand's store session or an admin link", async () => {
  const mk = async (name) => { const r = await call("/api/super/brand/new", { name }, admin); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data.id; };
  const A = await mk("Auto Tap A"), Bb = await mk("Auto Tap B");
  const keyA = (await call("/api/admin/api/key/new", {}, admin, A)).data.key, keyB = (await call("/api/admin/api/key/new", {}, admin, Bb)).data.key;
  const made = await call("/api/admin/contest", { name: "Auto tap league", days: 7, entry: { type: "free" }, prizes: [{ upTo: 1, coins: 10 }], scoring: { review: 1 }, quiz: { enabled: false } }, admin, A);
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const cid = (await state(admin, A)).contests.find((c) => c.name === "Auto tap league").id;
  const link = async (k, body) => { const t = await v1("POST", "/api/v1/brand/shoppers/token", k, body); assert.equal(t.status, 200, JSON.stringify(t.data)); return new URL(t.data.url).searchParams.get("token"); };
  const verify = (body, cookie) => call("/api/auth/verify", body, cookie);
  const email = "auto-tap@test.local";
  const atA = (await verify({ token: await link(keyA, { email }) })).cookie; // first time: the tap
  assert.ok(atA);
  await pass(atA);

  // Same shopper, session locked to the same brand: signed in with no tap; the link is used up, its ids applied,
  // the existing session kept (no new cookie), and the contest deep link answered as usual.
  let token = await link(keyA, { email, externalId: "at-1", vendorId: "v-auto" });
  let r = await verify({ token, auto: true, next: "/", contest: cid }, atA);
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.deepEqual(r.data, { ok: true, next: `/b/${A}#contest=${cid}` });
  assert.equal(r.cookie, "", "the session is kept, not replaced");
  assert.equal((await verify({ token }, atA)).status, 400, "the link is used up");
  const who = await v1("GET", "/api/v1/brand/players?externalId=at-1", keyA);
  assert.equal(who.status, 200, JSON.stringify(who.data)); assert.equal(who.data.email, email); assert.equal(who.data.vendorId, "v-auto");
  assert.equal((await state(atA)).brand.id, A, "still the same store session, locked to A");

  // The shopper's own (unlocked) sign-in counts too, and stays unlocked.
  const own = await player(email);
  r = await verify({ token: await link(keyA, { email, adminId: "seller-1" }), auto: true, next: "/" }, own);
  assert.deepEqual(r.data, { ok: true, next: `/b/${A}` }); assert.equal(r.cookie, "");
  assert.equal((await v1("GET", "/api/v1/brand/players?externalId=at-1", keyA)).data.adminId, "seller-1");
  assert.equal((await state(own, Bb)).brand.id, Bb, "an unlocked session stays unlocked");

  // Everything else: {needsTap}, and the link still works with the tap.
  const tapStill = async (tk) => { const v = await verify({ token: tk }); assert.equal(v.status, 200, JSON.stringify(v.data)); assert.ok(v.cookie, "the tap signs in"); };
  // Another shopper's session: never switched into this account.
  const other = await player("auto-tap-other@test.local");
  token = await link(keyA, { email, externalId: "at-2" });
  r = await verify({ token, auto: true, next: "/" }, other);
  assert.deepEqual(r.data, { needsTap: true }); assert.equal(r.cookie, "");
  assert.equal((await v1("GET", "/api/v1/brand/players?externalId=at-1", keyA)).status, 200, "no context applied");
  await tapStill(token);
  // The same shopper, but a store session locked to another brand (another vendor): the tap replaces it.
  const atB = (await verify({ token: await link(keyB, { email }) })).cookie;
  token = await link(keyA, { email });
  assert.deepEqual((await verify({ token, auto: true, next: "/" }, atB)).data, { needsTap: true });
  assert.equal((await state(atB)).brand.id, Bb, "B's store session is untouched");
  await tapStill(token);
  // No session.
  token = await link(keyA, { email });
  assert.deepEqual((await verify({ token, auto: true, next: "/" })).data, { needsTap: true });
  await tapStill(token);
  // An admin link (next=/admin), even when signed in as that account: always the tap.
  const req = await call("/api/auth/request", { email });
  token = new URL(req.data.devLink).searchParams.get("token");
  assert.deepEqual((await verify({ token, auto: true, next: "/admin" }, own)).data, { needsTap: true });
  // An emailed (non-store) link for the same unlocked account: no tap, the usual "/".
  assert.deepEqual((await verify({ token, auto: true, next: "/" }, own)).data, { ok: true, next: "/" });
  assert.equal((await verify({ token }, own)).status, 400, "used up");
  // ...but not for an unlocked link while this browser holds a store session (it would stay brand-locked).
  token = new URL((await call("/api/auth/request", { email })).data.devLink).searchParams.get("token");
  assert.deepEqual((await verify({ token, auto: true, next: "/" }, atA)).data, { needsTap: true });
  // Only auto: true (the boolean) asks; a used or unknown link is the usual 400.
  token = await link(keyA, { email });
  assert.equal((await verify({ token, auto: "true", next: "/" })).status, 200, "a string is an ordinary tap");
  assert.equal((await verify({ token, auto: true, next: "/" }, atA)).status, 400);
  assert.equal((await verify({ token: "x".repeat(43), auto: true }, atA)).status, 400);
});
// A store session for a shopper email (one-time link from the brand's key, swapped for a session cookie).
async function storeSession(key, email) {
  const t = await v1("POST", "/api/v1/brand/shoppers/token", key, { email });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  return (await call("/api/auth/verify", { token: new URL(t.data.url).searchParams.get("token") })).cookie;
}
test("store sessions act only on their brand: no other brand's contests, quizzes or admin panel; normal sessions unaffected (Batch 0a)", async () => {
  const key = (await call("/api/admin/api/key/new", {}, admin, "nike")).data.key;
  const email = "scoped@test.local";
  const normal = await player(email); // the same shopper's own sign-in (not from a store)
  const store = await storeSession(key, email);
  const nike = await state(null, "nike"), amazon = await state(null, "amazon");
  const nikeId = nike.contests.find((c) => c.status === "live" && c.entry.type === "free").id;
  const amazonId = amazon.contests.find((c) => c.status === "live" && c.entry.type === "free").id;
  const only = new RegExp(`This sign-in is for ${nike.brand.name} only`);
  // X-Brand / ?brand can't move the store session to another brand.
  const st = await state(store, "amazon");
  assert.equal(st.brand.id, "nike", "the store's brand wins over X-Brand");
  assert.equal((await call("/api/state?brand=amazon", null, store)).data.brand.id, "nike", "and over ?brand");
  assert.equal(st.me.key, undefined, "the internal user key is never sent to the page (0c)");
  assert.match(st.me.pid, /^plr_/);
  // Another brand's contest is refused, whatever brand the page names.
  for (const brand of [undefined, "amazon", "nike"]) {
    const r = await call("/api/join", { contestId: amazonId }, store, brand);
    assert.equal(r.status, 403, `join with X-Brand ${brand}`); assert.match(r.data.error, only);
  }
  assert.equal((await call("/api/quiz/start", { contestId: quizId }, store, "glowcart")).status, 403, "no quiz at another brand");
  assert.equal((await call("/api/join", { contestId: nikeId }, store, "amazon")).status, 200, "its own brand works");
  // Check-in sent with another brand's X-Brand still lands on the store's brand wallet.
  assert.equal((await call("/api/checkin", {}, store, "amazon")).status, 200);
  assert.ok((await state(normal, "nike")).me.streak.last, "nike's streak moved");
  assert.equal((await state(normal, "amazon")).me.streak.last, null, "amazon's didn't");
  // A quiz the shopper opened at another brand in their own session can't be played from the store session.
  assert.equal((await call("/api/join", { contestId: quizId }, normal)).status, 200);
  const qz = (await call("/api/quiz/start", { contestId: quizId }, normal)).data;
  assert.ok(qz.quizId, JSON.stringify(qz));
  assert.equal((await call("/api/quiz/next", { quizId: qz.quizId, index: 0 }, store)).status, 403);
  assert.equal((await call("/api/quiz/answer", { quizId: qz.quizId, index: 0, choice: 0 }, store)).status, 403);
  assert.equal((await call("/api/quiz/finish", { quizId: qz.quizId }, store)).status, 403);
  await answerAll(normal, qz, () => 0); // a quiz is finished after its last answer (R1-2)
  assert.equal((await call("/api/quiz/finish", { quizId: qz.quizId }, normal)).status, 200, "the shopper's own session still can");
  // Normal sessions are unaffected: the same shopper joins another brand's contest from their own sign-in.
  assert.equal((await call("/api/join", { contestId: amazonId }, normal, "amazon")).status, 200);
  // A store session never opens the admin panel or /super, and doesn't steer an admin signed in in the same browser.
  assert.equal((await call("/api/admin/overview", null, store, "nike")).status, 401);
  assert.equal((await call("/api/super/overview", null, store)).status, 401);
  const ov = await call("/api/admin/overview", null, `${admin}; ${store}`, "amazon");
  assert.equal(ov.status, 200, JSON.stringify(ov.data));
  assert.deepEqual(ov.data.contests.map((c) => c.id).sort(), amazon.contests.map((c) => c.id).sort(), "the admin works on the brand they asked for");
});
test("client API: a purchase by email finds only this brand's players, even on a test key (Batch 0b)", async () => {
  const nikeKey = (await call("/api/admin/api/key/new", {}, admin, "nike")).data.key;
  const amazonKey = (await call("/api/admin/api/key/new", {}, admin, "amazon")).data.key;
  const amazonTest = (await call("/api/admin/api/key/new", { test: true }, admin, "amazon")).data.key;
  const email = "onlynike@test.local";
  const store = await storeSession(nikeKey, email);
  const before = (await state(store)).me; // opens their nike wallet; they have no amazon wallet
  const productId = (await state(null, "amazon")).products[0].id;
  const statsBefore = (await v1("GET", "/api/v1/brand/stats", amazonKey)).data;
  for (const k of [amazonTest, amazonKey]) {
    const p = await v1("POST", "/api/v1/brand/purchases", k, { orderId: `X-${k.slice(-6)}`, email, productId, amount: 10 });
    assert.equal(p.status, 200, JSON.stringify(p.data));
    assert.equal(p.data.player, false, "another brand's key can't tell this email has an account");
    assert.deepEqual(p.data.credited, []);
  }
  const after = (await state(store)).me;
  assert.equal(after.stats.purchases, before.stats.purchases, "the shopper's stats are untouched");
  assert.equal((await v1("GET", "/api/v1/brand/stats", amazonKey)).data.players, statsBefore.players, "no wallet opened at amazon");
  // The brand they do play at still finds them.
  const nikeProduct = (await state(null, "nike")).products[0].id;
  assert.equal((await v1("POST", "/api/v1/brand/purchases", nikeKey, { orderId: "N-1", email, productId: nikeProduct })).data.player, true);
  assert.equal((await state(store)).me.stats.purchases, before.stats.purchases + 1);
});
test("a store session sees only its own brand's stats and done actions, never what the shopper did at other brands (review fix)", async () => {
  const email = "twobrands@test.local";
  const normal = await player(email); // the shopper's own sign-in: plays at Bonobos only
  const bon = await state(normal, "bonobos");
  const bonId = bon.contests.find((c) => c.status === "live" && c.entry.type === "free" && c.scoring.rating > 0).id;
  const bonProduct = bon.products[0].id;
  assert.equal((await call("/api/join", { contestId: bonId }, normal, "bonobos")).status, 200);
  assert.equal((await call("/api/action", { type: "rating", productId: bonProduct, stars: 5 }, normal, "bonobos")).status, 200);
  const atBonobos = (await state(normal, "bonobos")).me;
  assert.equal(atBonobos.done[`rating:${bonProduct}`], 1, "Bonobos' own page still shows it");
  assert.ok(atBonobos.stats.contestsJoined >= 1 && atBonobos.stats.ratings >= 1 && atBonobos.stats.pointsEarned > 0);
  // Reformation mints a store sign-in link for the same email and opens it itself.
  const opened = Date.now();
  const store = await storeSession((await call("/api/admin/api/key/new", {}, admin, "reformation")).data.key, email);
  const m = (await state(store)).me;
  assert.deepEqual(m.done, {}, "no other brand's product keys");
  assert.equal(m.stats.contestsJoined, 0); assert.equal(m.stats.ratings, 0); assert.equal(m.stats.pointsEarned, 0); assert.equal(m.stats.quizPlays, 0);
  assert.equal(m.stats.coinsEarned, m.coins, "only this brand's welcome coins");
  assert.ok(m.createdAt >= opened - 1000, "'playing since' is when this brand's wallet opened, not the account");
  // The brand admin's player list shows this brand's numbers only, too.
  const row = (await call("/api/admin/overview", null, admin, "reformation")).data.users.find((u) => u.email === email);
  assert.equal(row.contests, 0); assert.equal(row.ratings, 0); assert.equal(row.contestsJoined, 0); assert.equal(row.pointsEarned, 0);
  // Bonobos' page still shows everything done there.
  const again = (await state(normal, "bonobos")).me;
  assert.equal(again.stats.ratings, atBonobos.stats.ratings); assert.equal(again.stats.contestsJoined, atBonobos.stats.contestsJoined);
  assert.equal(again.done[`rating:${bonProduct}`], 1);
});
test("client API: webhook URL must be public https; signatures verify", async () => {
  assert.equal((await call("/api/admin/api/webhook", { url: "http://example.com/hook" }, admin, "amazon")).status, 400);
  assert.equal((await call("/api/admin/api/webhook", { url: "https://10.0.0.5/hook" }, admin, "amazon")).status, 400);
  const ok = await call("/api/admin/api/webhook", { url: "https://example.com/hook" }, admin, "amazon");
  assert.equal(ok.status, 200); assert.match(ok.data.webhookSecret, /^whsec_/);
  const { signWebhook, verifyWebhook } = await import("../lib/brandapi.js");
  const sig = signWebhook("whsec_x", '{"a":1}');
  assert.equal(verifyWebhook("whsec_x", '{"a":1}', sig), true);
  assert.equal(verifyWebhook("whsec_x", '{"a":2}', sig), false);
  assert.equal(verifyWebhook("whsec_y", '{"a":1}', sig), false);
  await call("/api/admin/api/webhook", { url: "" }, admin, "amazon");
});
test("client API: contest end posts signed winners to the webhook", async () => {
  const http = await import("node:http");
  let got = null;
  const srv = http.createServer((req, res) => { let d = ""; req.on("data", (c) => (d += c)).on("end", () => { if (req.headers["x-credexon-event"] === "contest.ended") got = { body: d, sig: req.headers["x-credexon-signature"] }; res.end("ok"); }); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const hook = await call("/api/admin/api/webhook", { url: `http://127.0.0.1:${srv.address().port}/hook` }, admin, "nike");
  assert.equal(hook.status, 200, "local http allowed outside production");
  const winner = alice;
  const jn = await call("/api/join", { contestId: "nike-league" }, winner, "nike");
  if (jn.status !== 200) { srv.close(); assert.fail(JSON.stringify(jn.data)); }
  await call("/api/checkin", {}, winner, "nike"); // Day 1 streak points, so they rank
  await call("/api/admin/contest/end", { id: "nike-league" }, admin, "nike");
  for (let i = 0; i < 40 && !got; i++) await new Promise((r) => setTimeout(r, 50));
  srv.close();
  assert.ok(got, "webhook arrived");
  const { verifyWebhook } = await import("../lib/brandapi.js");
  assert.equal(verifyWebhook(hook.data.webhookSecret, got.body, got.sig), true);
  const ev = JSON.parse(got.body);
  assert.equal(ev.type, "contest.ended"); assert.equal(ev.data.contestId, "nike-league");
  assert.equal(ev.brandExternalId, null, "webhooks carry the brand's vendor id (none set for Nike)");
  assert.ok(Array.isArray(ev.data.winners));
  const w = ev.data.winners.find((x) => x.player?.email === "alice@test.local");
  assert.ok(w && /^plr_/.test(w.player.id), "winners carry the player id and email for the brand");
});
test("tracking: coupons check and redeem once, events feed, stats, test keys", async () => {
  const key = (await call("/api/admin/api/key/new", {}, admin, "reformation")).data.key;
  const testKey = (await call("/api/admin/api/key/new", { test: true }, admin, "reformation")).data.key;
  assert.match(testKey, /^crx_test_/);
  const st = await state(alice, "reformation");
  const item = st.shop.find((x) => x.cost <= st.me.coins && x.stock > 0);
  assert.ok(item, "an item alice can afford");
  const code = (await call("/api/redeem", { itemId: item.id }, alice, "reformation")).data.code;
  assert.match(code, /^CRX-/);
  assert.equal((await v1("GET", `/api/v1/brand/coupons?code=${code}`, (await call("/api/admin/api/key/new", {}, admin, "nike")).data.key)).status, 404, "another brand can't see it");
  const chk = await v1("GET", `/api/v1/brand/coupons?code=${code.toLowerCase()}`, key);
  assert.equal(chk.data.valid, true); assert.equal(chk.data.player.email, "alice@test.local"); assert.match(chk.data.player.id, /^plr_/);
  assert.deepEqual({ ...chk.data.player, id: undefined, email: undefined }, { id: undefined, email: undefined, name: st.me.name, marketingConsent: false, externalId: null, vendorId: null, adminId: null, metadata: {} }, "the shown name and the full (empty) context");
  const dry = await v1("POST", "/api/v1/brand/coupons/redeem", testKey, { code, orderId: "T-1", amount: 10 });
  assert.equal(dry.data.test, true);
  assert.equal((await v1("GET", `/api/v1/brand/coupons?code=${code}`, key)).data.valid, true, "test keys change nothing");
  const r1 = await v1("POST", "/api/v1/brand/coupons/redeem", key, { code, orderId: "R-1", amount: 120.5 });
  assert.equal(r1.status, 200); assert.equal(r1.data.status, "used");
  assert.equal((await v1("POST", "/api/v1/brand/coupons/redeem", key, { code, orderId: "R-1" })).data.duplicate, true, "same order again is a safe retry");
  assert.equal((await v1("POST", "/api/v1/brand/coupons/redeem", key, { code, orderId: "R-2" })).status, 409, "can't be used twice");
  const stats = (await v1("GET", "/api/v1/brand/stats", key)).data;
  assert.equal(stats.couponOrders, 1); assert.equal(stats.couponSales, 120.5);
  const feed = (await v1("GET", "/api/v1/brand/events?limit=500", key)).data;
  const types = feed.events.map((e) => e.type);
  assert.ok(types.includes("coupon.issued") && types.includes("coupon.used"), types.join());
  assert.ok(feed.events.every((e) => e.brandId === "reformation"), "only this brand's events");
  const used = feed.events.find((e) => e.type === "coupon.used");
  assert.equal(used.data.amount, 120.5); assert.equal(used.player.email, "alice@test.local");
  const after = (await v1("GET", `/api/v1/brand/events?after=${feed.next}`, key)).data;
  assert.equal(after.events.length, 0, "the cursor skips what was already read");
  const me = (await state(alice, "reformation")).me;
  assert.equal(me.pid, chk.data.player.id, "the page's player id matches the API's");
});
test("tracking: purchase by playerId with order value and a coupon; product links", async () => {
  const key = (await call("/api/admin/api/key/new", {}, admin, "bonobos")).data.key;
  await v1("PUT", "/api/v1/brand/catalog", key, { products: [{ id: "chino-1", name: "Stretch Chino", price: 98, url: "https://example.com/p/chino" }] });
  assert.equal((await v1("PUT", "/api/v1/brand/catalog", key, { products: [{ id: "x", name: "X", price: 1, url: "javascript:alert(1)" }] })).status, 400);
  const st = await state(alice, "bonobos");
  assert.equal(st.products[0].url, "https://example.com/p/chino");
  const item = st.shop.find((x) => x.cost <= st.me.coins && x.stock > 0);
  const code = (await call("/api/redeem", { itemId: item.id }, alice, "bonobos")).data.code;
  const p = await v1("POST", "/api/v1/brand/purchases", key, { orderId: "B-77", playerId: st.me.pid, productId: "chino-1", amount: 98, couponCode: code });
  assert.equal(p.status, 200); assert.equal(p.data.player, true); assert.equal(p.data.coupon.status, "used");
  const stats = (await v1("GET", "/api/v1/brand/stats", key)).data;
  assert.equal(stats.purchases, 1); assert.equal(stats.purchaseValue, 98); assert.equal(stats.couponSales, 98);
  const html = await fetch(`${BASE}/b/bonobos`).then((r) => r.text());
  assert.match(html, /utm_source: "credexon"/, "the page adds UTM tags to store links");
});
test("embed: only the widget page can be framed, by the brand's listed websites", async () => {
  const page = await fetch(`${BASE}/b/nike`);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  const w = await fetch(`${BASE}/embed/nike`);
  assert.equal(w.status, 200);
  assert.equal(w.headers.get("x-frame-options"), null);
  assert.match(w.headers.get("content-security-policy"), /frame-ancestors https:/);
  assert.equal((await call("/api/admin/api/embed", { origins: "http://shop.example.com" }, admin, "nike")).status, 400);
  // Anything but exact origins is refused with a reason, never cut or dropped (review fix).
  const saved = (await call("/api/admin/api", null, admin, "nike")).data.embedOrigins;
  const many = Array.from({ length: 11 }, (_, i) => `https://s${i}.shop.example.com`).join(", ");
  for (const [origins, why] of [["https://www.shop.example.com/some/page", /no path/], ["https://www.shop.example.com?x=1", /no path, query/], ["https://www.shop.example.com/#top", /#/],
    ["https://*.shop.example.com", /wildcard/i], ["*", /wildcard/i], ["https://user@www.shop.example.com", /user name/], [many, /Up to 10 websites: you entered 11/], ["shop.example.com", /Not a web address/]]) {
    const r = await call("/api/admin/api/embed", { origins }, admin, "nike");
    assert.equal(r.status, 400, origins); assert.match(r.data.error, why, origins);
  }
  assert.deepEqual((await call("/api/admin/api", null, admin, "nike")).data.embedOrigins, saved, "a refused list saves nothing");
  const ok = await call("/api/admin/api/embed", { origins: `https://www.shop.example.com/, https://www.shop.example.com, https://Shop.example.com:8443 ${many.split(", ").slice(0, 7).join(" ")} http://localhost:5173` }, admin, "nike");
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.deepEqual(ok.data.embedOrigins.slice(0, 2), ["https://www.shop.example.com", "https://shop.example.com:8443"], "a trailing / is fine, repeats count once");
  assert.equal(ok.data.embedOrigins.length, 10, "exactly 10 is allowed");
  assert.equal(ok.data.embedOrigins.at(-1), "http://localhost:5173", "http://localhost for local testing (not on the live site)");
  assert.match((await fetch(`${BASE}/embed/nike`)).headers.get("content-security-policy"), /frame-ancestors https:\/\/www\.shop\.example\.com /);
  await call("/api/admin/api/embed", { origins: "" }, admin, "nike");
  const js = await fetch(`${BASE}/embed.js`);
  assert.equal(js.status, 200); assert.match(js.headers.get("content-type"), /javascript/);
});

test("embed: Play gets a fresh link through a wait page; no sign-in link in the widget's address", async () => {
  const wait = await fetch(`${BASE}/auth/wait?brand=nike`);
  assert.equal(wait.status, 200);
  assert.match(wait.headers.get("content-security-policy"), /frame-ancestors 'none'/, "the wait page can't be framed");
  assert.equal(wait.headers.get("x-frame-options"), "DENY");
  const waitHtml = await wait.text();
  assert.match(waitHtml, /Getting you signed in/);
  assert.match(waitHtml, /\/b\/\$\{brand\}/, "the wait page falls back to the brand's League");
  // The widget no longer reads a sign-in link from its address, and embed.js no longer puts one there.
  const link = `${BASE}/auth/verify?token=SECRET-${"x".repeat(30)}`;
  const w = await fetch(`${BASE}/embed/nike?ref=shop.example.com&origin=https%3A%2F%2Fshop.example.com&play=${encodeURIComponent(link)}`);
  assert.equal(w.status, 200);
  const html = await w.text();
  assert.doesNotMatch(html, /SECRET-/, "the page never echoes a play param");
  assert.doesNotMatch(html, /get\("play"\)/, "the widget ignores ?play=");
  assert.doesNotMatch(html, /postMessage\([^)]*play_request[^)]*"\*"\)/, "a play request never goes to any origin");
  assert.match(html, /play_request/); assert.match(html, /\/auth\/wait\?brand=/);
  const js = await fetch(`${BASE}/embed.js`).then((r) => r.text());
  assert.doesNotMatch(js, /[?&]play=/, "embed.js keeps the link out of the iframe address");
  assert.match(js, /data-play-url-endpoint/); assert.match(js, /credentials: "same-origin"/);
  assert.doesNotMatch(js, /postMessage\([^)]*"\*"\)/, "embed.js posts only to the widget's own origin");
  // The sign-in page's "Back" goes to the brand's own League, not /play.
  const v = await fetch(`${BASE}/auth/verify`).then((r) => r.text());
  assert.match(v, /return `\/b\/\$\{brand\}/);
  assert.match(v, /hash\.get\("token"\)/, "the widget's link carries the token in the #fragment");
  assert.doesNotMatch(v, /location\.href = "\/play"/);
});

test("pages: every inline script in the app's pages parses", () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "app");
  for (const f of ["index.html", "admin.html", "site.html", "embed.html", "developers.html", "verify.html", "wait.html", "super.html"]) {
    const html = fs.readFileSync(path.join(dir, f), "utf8");
    for (const [, js] of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)) {
      assert.doesNotThrow(() => new Function(js), `${f} has a script that doesn't parse`);
    }
  }
});

test("docs embed test page loads embed.js only from a known League (?app= whitelist)", () => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "demo", "embed-test.html");
  const src = fs.readFileSync(file, "utf8").match(/function pickApp\(v\) \{[\s\S]*?\n\}/);
  assert.ok(src, "embed-test.html has pickApp()");
  const pickApp = new Function(`${src[0]}; return pickApp;`)();
  const LIVE = "https://credexon-league.onrender.com";
  for (const ok of [LIVE, "https://credexon-league-staging.onrender.com", "http://localhost:3000", "http://127.0.0.1:4100"]) assert.equal(pickApp(ok), ok);
  for (const bad of ["https://evil.example", "http://evil.example:3000", "https://credexon-league.onrender.com.evil.example",
    "http://localhost:3000.evil.example", "http://localhost", "https://localhost:3000", "http://localhost:3000/x", "javascript:alert(1)", "", null]) {
    assert.equal(pickApp(bad), LIVE, `falls back to live for ${bad}`);
  }
});

test("docs agree on the Sign me in tap: once the first time, none while already signed in as that shopper", async () => {
  const spec = await (await fetch(BASE + "/openapi.json")).json();
  const tok = spec.paths["/brand/shoppers/token"].post;
  const postman = await (await fetch(BASE + "/postman.json")).text();
  const embed = await (await fetch(BASE + "/embed.js")).text();
  const urlDesc = tok.responses[200].content["application/json"].schema.properties.url.description;
  for (const [where, text] of [["token description", tok.description], ["url description", urlDesc], ["embed.js", embed]]) {
    assert.match(text, /first time/, `${where} says the tap is only the first time`);
    assert.match(text, /no tap/i, `${where} says there is no tap when already signed in`);
  }
  for (const [where, text] of [["openapi.json", JSON.stringify(spec)], ["postman.json", postman], ["embed.js", embed]]) {
    assert.doesNotMatch(text, /taps \\?"Sign me in\\?" once\./, `${where} no longer says every sign-in needs a tap`);
    assert.doesNotMatch(text, /still taps/, `${where} no longer says the shopper still taps`);
  }
});

test("embed.js is served as JavaScript with a short public cache; pages stay no-cache", async () => {
  const js = await fetch(`${BASE}/embed.js`);
  assert.equal(js.status, 200);
  assert.equal(js.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(js.headers.get("cache-control"), "public, max-age=300");
  assert.equal((await fetch(`${BASE}/b/nike`)).headers.get("cache-control"), "no-cache");
  assert.equal((await fetch(`${BASE}/embed/nike`)).headers.get("cache-control"), "no-cache");
});

// embed.js in a tiny fake browser page (no real DOM): where the widget goes, mount/destroy, and message checks.
const EMBED_SRC = fs.readFileSync(path.join(ROOT, "app", "embed.js"), "utf8");
const LEAGUE = "https://league.test";
function fakePage({ scriptIn = "body", box = true, readyState = "complete", noBody = false } = {}) {
  class El {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.nodeType = 1; this.children = []; this.parentNode = null; this.attrs = {}; this.style = {}; this.ev = {}; this.id = ""; }
    setAttribute(k, v) { this.attrs[k] = String(v); } getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; } hasAttribute(k) { return k in this.attrs; }
    appendChild(c) { return this.insertBefore(c, null); }
    insertBefore(c, ref) {
      c.parentNode = this; const i = ref ? this.children.indexOf(ref) : -1; i < 0 ? this.children.push(c) : this.children.splice(i, 0, c);
      if (c.tagName === "IFRAME") c.contentWindow = { posted: [], postMessage(m, o) { this.posted.push([JSON.parse(JSON.stringify(m)), o]); } };
      return c;
    }
    removeChild(c) { this.children.splice(this.children.indexOf(c), 1); c.parentNode = null; if (c.tagName === "IFRAME") c.contentWindow = null; return c; }
    contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
    addEventListener(t, fn) { (this.ev[t] ||= []).push(fn); }
  }
  const html = new El("html"), head = html.appendChild(new El("head")), body = noBody ? null : html.appendChild(new El("body"));
  const all = (n) => [n, ...n.children.flatMap(all)];
  const winEv = {}, docEv = {}, warnings = [], domEvents = [];
  const document = {
    documentElement: html, head, body, readyState, currentScript: null,
    createElement: (t) => new El(t),
    getElementById: (id) => all(html).find((n) => n.id === id) || null,
    addEventListener: (t, fn) => (docEv[t] ||= []).push(fn),
  };
  const win = {
    document, URL, Promise, JSON, Object, String, Number, Boolean, Error, console: { warn: (m) => warnings.push(m), error: (e) => warnings.push(String(e)) },
    location: { href: "https://shop.test/p/1", origin: "https://shop.test", hostname: "shop.test" },
    dataLayer: [],
    addEventListener: (t, fn) => (winEv[t] ||= []).push(fn),
    removeEventListener: (t, fn) => { winEv[t] = (winEv[t] || []).filter((f) => f !== fn); },
    dispatchEvent: (e) => domEvents.push(e),
    CustomEvent: class { constructor(type, o) { this.type = type; this.detail = o.detail; } },
    setTimeout,
  };
  win.window = win;
  if (box) { const b = new El("div"); b.id = "credexon-league"; (body || html).appendChild(b); }
  const page = {
    win, document, head, body, warnings, domEvents, winEv,
    run(attrs = { "data-brand": "nike" }, where = scriptIn) {
      const s = new El("script"); s.src = `${LEAGUE}/embed.js`;
      for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
      (where === "head" ? head : body).appendChild(s);
      document.currentScript = s;
      new Function("window", "document", "location", "console", "CustomEvent", "fetch", EMBED_SRC)(win, document, win.location, win.console, win.CustomEvent, undefined);
      document.currentScript = null;
      return s;
    },
    ready() { document.readyState = "interactive"; (docEv.DOMContentLoaded || []).forEach((f) => f()); },
    frames: () => all(html).filter((n) => n.tagName === "IFRAME"),
    message(frame, data, origin = LEAGUE) { (winEv.message || []).slice().forEach((f) => f({ origin, source: frame.contentWindow, data: { source: "credexon", ...data } })); },
  };
  return page;
}

test("embed.js: auto-mount puts the widget in its box, never in <head>", () => {
  // As today: the box exists.
  let p = fakePage();
  p.run({ "data-brand": "nike", "data-play-url-endpoint": "/credexon/play-url" });
  let [f] = p.frames();
  assert.equal(p.frames().length, 1);
  assert.equal(f.parentNode.id, "credexon-league");
  assert.equal(f.src, `${LEAGUE}/embed/nike?ref=shop.test&origin=https%3A%2F%2Fshop.test`);
  assert.equal(p.winEv.message.length, 1);
  // No box, script in <body>: just before the script.
  p = fakePage({ box: false });
  const s = p.run();
  assert.equal(p.body.children.indexOf(p.frames()[0].parentNode), p.body.children.indexOf(s) - 1, "box goes just before the script");
  // No box, script in <head> while the page loads: waits, then uses the box if it appeared, else the end of <body>.
  p = fakePage({ box: false, scriptIn: "head", readyState: "loading" });
  p.run();
  assert.equal(p.frames().length, 0, "nothing mounted into <head>");
  const late = p.document.createElement("div"); late.id = "credexon-league"; p.body.appendChild(late);
  p.ready();
  assert.equal(p.frames()[0].parentNode, late);
  p = fakePage({ box: false, scriptIn: "head", readyState: "loading" });
  p.run({ "data-brand": "nike", "data-target": "league-here" });
  p.ready();
  assert.equal(p.frames()[0].parentNode.parentNode, p.body, "appended to <body>");
  assert.equal(p.head.children.filter((n) => n.tagName === "DIV").length, 0);
  // No box and no <body> at all: a console warning, nothing in <head>.
  p = fakePage({ box: false, scriptIn: "head", noBody: true });
  p.run();
  assert.equal(p.frames().length, 0);
  assert.match(p.warnings.join(" "), /no <body>/);
});

test("embed.js: loading twice reuses the API and doesn't add a second widget", () => {
  const p = fakePage();
  p.run();
  const CL = p.win.CredexonLeague, mount = CL.mount;
  p.run();
  assert.equal(p.win.CredexonLeague, CL); assert.equal(CL.mount, mount);
  assert.equal(p.frames().length, 1); assert.equal(p.winEv.message.length, 1);
  // A script without data-brand only sets up the API.
  const q = fakePage({ box: false }); q.run({});
  assert.equal(typeof q.win.CredexonLeague.mount, "function"); assert.equal(q.frames().length, 0);
});

test("embed.js: mount() widgets only hear their own iframe; destroy() removes the iframe and listener", async () => {
  const p = fakePage({ box: false });
  p.run({});
  const CL = p.win.CredexonLeague;
  const a = p.document.createElement("div"), b = p.document.createElement("div"); p.body.appendChild(a); p.body.appendChild(b);
  const wa = CL.mount(a, { brand: "nike", evil: "x", getPlayUrl: ({ contestId }) => `${LEAGUE}/auth/verify?token=${contestId}-${"t".repeat(24)}` });
  const wb = CL.mount(b, { brand: "apple" });
  const [fa, fb] = p.frames();
  assert.equal(fa.parentNode, a); assert.match(fb.src, /\/embed\/apple\?/);
  assert.equal(p.winEv.message.length, 2);
  const gotA = [], gotB = [], all = [];
  const offA = wa.on("play_click", (d) => gotA.push(d.contestId));
  wa.on("*", (d) => all.push(d.type));
  wb.on("play_click", (d) => gotB.push(d.contestId));
  p.message(fa, { type: "play_click", contestId: "c1" });
  p.message(fb, { type: "play_click", contestId: "c2" });
  p.message(fa, { type: "play_click", contestId: "evil" }, "https://evil.test"); // wrong origin
  p.message({ contentWindow: {} }, { type: "play_click", contestId: "other" }); // another window
  assert.deepEqual(gotA, ["c1"]); assert.deepEqual(gotB, ["c2"]); assert.deepEqual(all, ["play_click"]);
  // The page-wide DOM event and GTM push still happen.
  assert.equal(p.domEvents.filter((e) => e.type === "credexon:event").length, 2);
  assert.deepEqual(p.win.dataLayer.map((x) => x.event), ["credexon_play_click", "credexon_play_click"]);
  p.message(fa, { type: "height", height: 512 }); assert.equal(fa.style.height, "512px"); assert.notEqual(fb.style.height, "512px");
  // ready → config to the exact League origin; this widget's own getPlayUrl answers its play requests.
  p.message(fa, { type: "ready" });
  assert.deepEqual(fa.contentWindow.posted.at(-1), [{ type: "config", signIn: true, source: "credexon" }, LEAGUE]);
  p.message(fb, { type: "ready" });
  assert.equal(fb.contentWindow.posted.at(-1)[0].signIn, false, "the other widget has no link source");
  p.message(fa, { type: "play_request", rid: "r1", contestId: "c9" });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(fa.contentWindow.posted.at(-1), [{ type: "play_url", rid: "r1", url: `${LEAGUE}/auth/verify?token=c9-${"t".repeat(24)}`, source: "credexon" }, LEAGUE]);
  offA();
  p.message(fa, { type: "play_click", contestId: "c3" });
  assert.deepEqual(gotA, ["c1"], "off() stops the listener");
  // update(): a new brand reloads the same iframe.
  wa.update({ brand: "glowcart" });
  assert.equal(p.frames()[0], fa); assert.match(fa.src, /\/embed\/glowcart\?/);
  // destroy(): iframe and message listener gone; mounting again on the same box replaces the widget.
  wb.destroy(); wb.destroy();
  assert.equal(p.frames().length, 1); assert.equal(b.children.length, 0); assert.equal(p.winEv.message.length, 1);
  assert.equal(CL._frames.length, 1); assert.equal(CL._mounted.length, 1);
  const wa2 = CL.mount(a, { brand: "nike" });
  assert.equal(p.frames().length, 1); assert.equal(p.winEv.message.length, 1);
  wa2.destroy();
  assert.equal(p.frames().length, 0); assert.equal(p.winEv.message.length, 0); assert.equal(CL._mounted.length, 0);
  // Bad input never throws on the client's page.
  assert.doesNotThrow(() => CL.mount(null, { brand: "nike" }).destroy());
  const bad = CL.mount(a, { brand: "Nike!" });
  assert.equal(p.frames().length, 0, "an invalid brand mounts nothing");
  bad.update({ brand: "nike" }); assert.equal(p.frames().length, 1);
  bad.destroy();
});

test("embed.js: mount() into a box the <script data-brand> tag made keeps that box in the page", () => {
  for (const target of ["id", "element"]) {
    const p = fakePage({ box: false });
    p.run({ "data-brand": "nike" }); // no #credexon-league box: the script makes one
    const box = p.document.getElementById("credexon-league");
    assert.ok(box && p.body.contains(box)); assert.equal(p.frames().length, 1);
    const w = p.win.CredexonLeague.mount(target === "id" ? "credexon-league" : box, { brand: "apple" });
    assert.ok(p.body.contains(box), `${target}: the box is still in <body>`);
    assert.equal(p.frames().length, 1, `${target}: exactly one iframe on the page`);
    assert.equal(p.frames()[0].parentNode, box); assert.match(p.frames()[0].src, /\/embed\/apple\?/);
    assert.equal(p.winEv.message.length, 1); assert.equal(p.win.CredexonLeague._mounted.length, 1);
    // The box now belongs to the app's mount(): destroy() empties it but leaves it where it is.
    w.destroy();
    assert.equal(p.frames().length, 0); assert.ok(p.body.contains(box)); assert.equal(p.winEv.message.length, 0);
  }
  // A script-made widget destroyed on its own still takes its box with it, as before.
  const q = fakePage({ box: false });
  q.run({ "data-brand": "nike" });
  q.win.CredexonLeague._mounted[0].handle.destroy();
  assert.equal(q.document.getElementById("credexon-league"), null);
});

test("embed.js header: SPA snippets wait for the script instead of calling the bare global", () => {
  const header = EMBED_SRC.slice(0, EMBED_SRC.indexOf("*/"));
  for (const line of header.split("\n").filter((l) => /React:|Vue 3:|useEffect|onMounted/.test(l))) {
    assert.doesNotMatch(line, /[^.\w]CredexonLeague\.mount/, `bare global in: ${line.trim()}`);
  }
  assert.match(header, /loadCredexon\(\)/); assert.match(header, /let w = null/);
});

test("embed.js: data-open=\"popup\" reaches the widget's address; anything else stays a tab", () => {
  let p = fakePage();
  p.run({ "data-brand": "nike", "data-open": "popup" });
  assert.equal(p.frames()[0].src, `${LEAGUE}/embed/nike?ref=shop.test&origin=https%3A%2F%2Fshop.test&open=popup`);
  p = fakePage();
  p.run({ "data-brand": "nike", "data-open": " Popup " });
  assert.match(p.frames()[0].src, /&open=popup$/, "case and spaces are forgiven");
  for (const v of ["tab", "", "frame", "popup&x=1"]) {
    p = fakePage();
    p.run({ "data-brand": "nike", "data-open": v });
    assert.equal(p.frames()[0].src, `${LEAGUE}/embed/nike?ref=shop.test&origin=https%3A%2F%2Fshop.test`, v);
    assert.equal(/data-open/.test(p.warnings.join(" ")), v === "frame" || v === "popup&x=1", `warning for ${v}`);
  }
  // mount() and update(): the option switches the widget's address; play_open / play_close reach listeners and GTM.
  p = fakePage({ box: false }); p.run({});
  const box = p.document.createElement("div"); p.body.appendChild(box);
  const w = p.win.CredexonLeague.mount(box, { brand: "nike", open: "popup" });
  const f = p.frames()[0];
  assert.match(f.src, /&open=popup$/);
  const got = [];
  w.on("play_open", (d) => got.push(`open:${d.mode}`)); w.on("play_close", (d) => got.push(`close:${d.mode}`));
  p.message(f, { type: "play_open", mode: "popup", contestId: "c1" });
  p.message(f, { type: "play_close", mode: "popup" });
  assert.deepEqual(got, ["open:popup", "close:popup"]);
  assert.deepEqual(p.win.dataLayer.map((x) => x.event), ["credexon_play_open", "credexon_play_close"]);
  w.update({ open: "tab" });
  assert.equal(p.frames()[0], f); assert.doesNotMatch(f.src, /open=/);
  w.destroy();
});

// The widget page's own script (app/embed.html) with a fake browser: Play in tab and popup mode.
const WIDGET_JS = fs.readFileSync(path.join(ROOT, "app", "embed.html"), "utf8").match(/<script>([\s\S]*?)<\/script>/)[1];
async function fakeWidget({ open = "", signIn = false, blocked = false, games = false, lostName = false, params = {}, theme = {}, contests = null, bodyHeight = 299.6 } = {}) {
  const HOST = "https://shop.test", posted = [], opened = [], timers = [], intervals = new Set(), winEv = {}, els = {};
  const el = (id) => (els[id] ||= { innerHTML: "", textContent: "", hidden: false, insertAdjacentHTML(_, h) { this.innerHTML += h; } });
  let anchors = [];
  const document = {
    getElementById: el, referrer: "", body: { getBoundingClientRect: () => ({ height: bodyHeight }) },
    // scrollHeight is never less than the iframe's own height, so the widget must not report it (it could never shrink).
    documentElement: { scrollHeight: 900, dataset: {}, style: { props: {}, setProperty(k, v) { this.props[k] = v; }, removeProperty(k) { delete this.props[k]; } } },
    querySelectorAll: () => (anchors = [...els.list.innerHTML.matchAll(/<a class="btn" href="([^"]*)"[^>]*data-c="([^"]*)"/g)].map(([, href, c]) => {
      const a = { href: href.replace(/&amp;/g, "&"), dataset: { c }, ev: {}, addEventListener(t, fn) { this.ev[t] = fn; } };
      a.click = () => { const e = { prevented: false, preventDefault() { this.prevented = true; } }; a.ev.click(e); return e; };
      return a;
    })),
  };
  const parent = { postMessage: (m, o) => posted.push([JSON.parse(JSON.stringify(m)), o]) };
  const win = {
    screenX: 100, screenY: 50, outerWidth: 1280, outerHeight: 1000, screen: { availHeight: 900 },
    open(url, name, features) {
      if (blocked) return null;
      // Like a browser: a name that matches an open window reuses it (navigated only when a URL is given), unless
      // lostName (the browser can't find it by name, so a new window opens).
      const same = !lostName && name !== "_blank" && opened.find((o) => o.name === name && !o.closed);
      if (same) { same.reused++; if (url) same.url = url; return same; }
      // location: what the widget may do to the window. loads counts full navigations (href); a #fragment change is not one.
      const w = { url, name, features, closed: false, focused: 0, reused: 0, loads: 0, foreign: false, focus() { this.focused++; }, close() { this.closed = true; } };
      const at = () => { if (w.foreign) throw new Error("cross-origin"); return new URL(w.url || "about:blank", LEAGUE); };
      w.location = {
        get pathname() { return at().pathname; },
        set hash(h) { const u = at(); u.hash = h; w.url = u.href; },
        set href(u) { w.url = u; w.loads++; },
        replace(u) { w.replaced = u; w.url = u; },
      };
      opened.push(w); return w;
    },
  };
  const q = new URLSearchParams({ ref: "shop.test", origin: HOST, ...(open ? { open } : {}), ...params });
  const location = { pathname: "/embed/nike", search: `?${q}`, origin: LEAGUE, ancestorOrigins: [HOST] };
  const state = { brand: { id: "nike", name: "Nike", theme }, games: games ? [{ id: "spin", name: "Spin Wheel", cost: 10 }] : [],
    contests: contests || [{ id: "c1", status: "live", name: "Cup", endsAt: Date.now() + 864e5, players: 3, leaderboard: [], prizes: [] }] };
  new Function("window", "document", "location", "parent", "addEventListener", "fetch", "setTimeout", "clearTimeout", "setInterval", "clearInterval", WIDGET_JS)(
    win, document, location, parent, (t, fn) => (winEv[t] ||= []).push(fn), async () => ({ json: async () => state }),
    (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, () => {},
    (fn, ms) => { const t = { fn, ms }; intervals.add(t); return t; }, (t) => intervals.delete(t));
  await new Promise((r) => setImmediate(r));
  const fromHost = (data) => (winEv.message || []).forEach((fn) => fn({ origin: HOST, source: parent, data: { source: "credexon", ...data } }));
  if (signIn) fromHost({ type: "config", signIn: true });
  const events = () => posted.map(([m]) => m).filter((m) => /^play_(click|open|close)$/.test(m.type)).map((m) => `${m.type}${m.mode ? ":" + m.mode : ""}`);
  const polls = () => [...intervals].filter((t) => t.ms === 1000);
  return { HOST, posted, opened, anchors: () => anchors, fromHost, events, polls, timers: () => timers, root: document.documentElement, list: () => els.list.innerHTML };
}

test("embed widget: popup mode opens a centred ~480x800 window, uses the sign-in handshake and says when it closes", async () => {
  const w = await fakeWidget({ open: "popup", signIn: true });
  const [a] = w.anchors();
  const e = a.click();
  assert.ok(e.prevented);
  assert.equal(w.opened.length, 1);
  const [pop] = w.opened;
  assert.equal(pop.url, "/auth/wait?brand=nike&contest=c1"); assert.equal(pop.name, "credexon-nike");
  assert.equal(pop.features, "popup=yes,width=480,height=800,left=500,top=150,resizable=yes,scrollbars=yes");
  // Batch 2 handshake: the link is asked for from the host page only, and the popup goes to the #fragment link.
  const req = w.posted.find(([m]) => m.type === "play_request");
  assert.equal(req[1], w.HOST);
  w.fromHost({ type: "play_url", rid: req[0].rid, url: `${LEAGUE}/auth/verify?token=${"a".repeat(30)}` });
  assert.equal(pop.replaced, `${LEAGUE}/auth/verify#token=${"a".repeat(30)}&brand=nike&contest=c1`);
  assert.ok(w.posted.every(([m, o]) => !/^play_(open|close|request)$/.test(m.type) || o === w.HOST), "events go to the host's exact origin");
  // Play again while it is open: the same popup is opened by name (raised, not reloaded), nothing new opens.
  assert.equal(w.polls().length, 1);
  assert.ok(a.click().prevented);
  assert.equal(w.opened.length, 1); assert.equal(pop.reused, 1); assert.equal(pop.focused, 1);
  assert.equal(pop.url, pop.replaced, "same screen: not navigated"); assert.equal(pop.loads, 0);
  // Closed: one play_close, then the check stops.
  w.polls()[0].fn();
  assert.deepEqual(w.events(), ["play_click", "play_open:popup", "play_click"]);
  pop.closed = true;
  w.polls()[0].fn();
  assert.deepEqual(w.events(), ["play_click", "play_open:popup", "play_click", "play_close:popup"]);
  assert.equal(w.polls().length, 0, "polling stops after close");
  // Play after it closed opens a new popup.
  a.click();
  assert.equal(w.opened.length, 2); assert.equal(w.polls().length, 1);
});

test("embed widget: popup open + another screen (Play games) changes only its #fragment; a pending sign-in still finishes; a lost name never leaves a blank window", async () => {
  let w = await fakeWidget({ open: "popup", signIn: true, games: true });
  let [cup, games] = w.anchors();
  assert.equal(games.dataset.c, "games"); assert.match(games.href, /#games$/);
  cup.click();
  const [pop] = w.opened;
  const req = w.posted.find(([m]) => m.type === "play_request");
  // "Play games" while the popup still waits for its sign-in link: raised, not navigated, and the sign-in is kept.
  assert.ok(games.click().prevented);
  assert.equal(w.opened.length, 1); assert.equal(pop.reused, 1); assert.equal(pop.url, "/auth/wait?brand=nike&contest=c1"); assert.equal(pop.focused, 1);
  assert.equal(pop.loads, 0);
  assert.equal(w.posted.filter(([m]) => m.type === "play_request").length, 1, "no second link asked for");
  // The link arrives: the popup still signs in, now without the old contest (Games has no contest id).
  w.fromHost({ type: "play_url", rid: req[0].rid, url: `${LEAGUE}/auth/verify?token=${"a".repeat(30)}` });
  assert.equal(pop.replaced, `${LEAGUE}/auth/verify#token=${"a".repeat(30)}&brand=nike`);
  // Games again: just raised. A contest while "Sign me in" waits for the tap: only its #contest= changes (no reload).
  games.click(); assert.equal(pop.reused, 2); assert.equal(pop.url, pop.replaced);
  cup.click(); assert.equal(pop.url, `${LEAGUE}/auth/verify#contest=c1`); assert.equal(pop.loads, 0); assert.equal(pop.focused, 3);
  // On the League page: "Play games" changes only the fragment (a hashchange, never a reload under a quiz).
  pop.url = cup.href;
  games.click(); assert.equal(pop.url, cup.href.replace(/#.*$/, "#games")); assert.equal(pop.loads, 0);
  assert.deepEqual(w.events(), ["play_click", "play_open:popup", "play_click", "play_click", "play_click", "play_click"]);
  // The popup is somewhere else (another page, or another site we can't read): it is sent to the button's link.
  pop.url = `${LEAGUE}/rules`;
  cup.click(); assert.equal(pop.url, cup.href); assert.equal(pop.loads, 1);
  pop.foreign = true;
  games.click(); assert.equal(pop.url, games.href); assert.equal(pop.loads, 2);
  assert.equal(w.opened.length, 1);
  // The browser can't find the window by name: the blank window that opens is closed again, and the window the
  // widget holds is raised (same screen) or moved to the other screen by its fragment.
  w = await fakeWidget({ open: "popup", games: true, lostName: true });
  [cup, games] = w.anchors();
  cup.click(); cup.click();
  assert.equal(w.opened.length, 2); assert.equal(w.opened[1].url, ""); assert.ok(w.opened[1].closed); assert.equal(w.opened[0].focused, 1);
  games.click();
  assert.equal(w.opened.length, 3); assert.ok(w.opened[2].closed);
  assert.equal(w.opened[0].url, cup.href.replace(/#.*$/, "#games")); assert.equal(w.opened[0].loads, 0); assert.equal(w.opened[0].focused, 2);
  w.opened[0].closed = true; w.polls()[0].fn();
  assert.equal(w.events().at(-1), "play_close:popup", "the window the widget follows is the one checked");
});

test("embed widget: popup without a link source, a blocked popup, and tab mode (default)", async () => {
  // Popup, no sign-in source: the popup goes straight to the brand's League page.
  let w = await fakeWidget({ open: "popup" });
  let [a] = w.anchors();
  assert.ok(a.click().prevented);
  assert.equal(w.opened[0].url, a.href); assert.match(a.href, /^https:\/\/league\.test\/b\/nike\?/);
  assert.match(w.opened[0].features, /width=480,height=800/);
  assert.equal(w.posted.filter(([m]) => m.type === "play_request").length, 0);
  assert.deepEqual(w.events(), ["play_click", "play_open:popup"]);
  // Blocked popup: the link opens a tab itself (not prevented), reported as a tab; nothing to poll.
  w = await fakeWidget({ open: "popup", signIn: true, blocked: true });
  [a] = w.anchors();
  assert.equal(a.click().prevented, false);
  assert.deepEqual(w.events(), ["play_click", "play_open:tab"]); assert.equal(w.polls().length, 0);
  // Tab mode with sign-in: a plain new tab (no window features), the same handshake, no close polling.
  for (const open of ["", "tab", "frame"]) {
    w = await fakeWidget({ open, signIn: true });
    [a] = w.anchors();
    assert.ok(a.click().prevented);
    assert.equal(w.opened[0].url, "/auth/wait?brand=nike&contest=c1"); assert.equal(w.opened[0].name, "_blank"); assert.equal(w.opened[0].features, undefined);
    assert.equal(w.posted.filter(([m]) => m.type === "play_request").length, 1);
    assert.deepEqual(w.events(), ["play_click", "play_open:tab"]); assert.equal(w.polls().length, 0);
  }
  // Tab mode, no sign-in source: the plain link, as before.
  w = await fakeWidget();
  [a] = w.anchors();
  assert.equal(a.click().prevented, false); assert.equal(w.opened.length, 0);
  assert.deepEqual(w.events(), ["play_click", "play_open:tab"]);
});

test("embed widget: brand background and field colours, data-mode light/dark, and bad theme values ignored", async () => {
  const look = { mode: "light", bg: "#fbf8f3", card: "#ffffff", field: "#f5f5f7", txt: "#000000", mut: "#6b6b6b", line: "#e6e1d8", acc: "#111111", btn: "#222222", corners: "sharp" };
  // auto (default): the brand's own surfaces, background included (the widget is then boxed), and its accents.
  let w = await fakeWidget({ theme: look });
  let p = w.root.style.props;
  assert.equal(p["--bg"], "#fbf8f3"); assert.equal(p["--field"], "#f5f5f7"); assert.equal(p["--card"], "#ffffff"); assert.equal(p["--txt"], "#000000");
  assert.equal(p["--acc"], "#111111"); assert.equal(p["--btn"], "#222222"); assert.equal(p["--r"], "4px");
  assert.ok("boxed" in w.root.dataset && "field" in w.root.dataset);
  // dark / light: built-in surfaces on a transparent background; the brand's accents, button and corners stay.
  for (const [mode, card] of [["dark", "#1b1e38"], ["light", "#ffffff"]]) {
    w = await fakeWidget({ theme: { ...look, card: "#abcdef" }, params: { mode } });
    p = w.root.style.props;
    assert.equal(p["--bg"], "transparent", mode); assert.equal(p["--field"], "transparent", mode); assert.equal(p["--card"], card, mode);
    assert.equal(p["--acc"], "#111111", mode); assert.equal(p["--r"], "4px", mode);
    assert.ok(!("boxed" in w.root.dataset) && !("field" in w.root.dataset), mode);
  }
  // A brand light mode with no colours set gets the light surfaces; a theme value that isn't #rrggbb is never used.
  w = await fakeWidget({ theme: { mode: "light", bg: "red;background:url(x)", acc: "#12345", card: "expression(1)" } });
  p = w.root.style.props;
  assert.equal(p["--bg"], "transparent"); assert.equal(p["--card"], "#ffffff"); assert.equal(p["--acc"], undefined);
  // Unknown mode values: the brand's look (auto).
  for (const mode of ["Dark", "blue", "dark;x", ""]) {
    w = await fakeWidget({ theme: look, params: { mode } });
    assert.equal(w.root.style.props["--bg"], "#fbf8f3", mode);
  }
});

test("embed widget: data-layout=compact, data-contest and data-rows; bad values fall back to the defaults", async () => {
  const board = Array.from({ length: 21 }, (_, i) => ({ rank: i + 1, name: `P${i + 1}`, points: 100 - i }));
  const contests = [
    { id: "c1", status: "live", name: "Cup", endsAt: Date.now() + 864e5, players: 21, leaderboard: board, prizes: [] },
    { id: "c-2_b", status: "live", name: "Sprint", endsAt: Date.now() + 864e5, players: 21, leaderboard: board, prizes: [] },
    { id: "old", status: "ended", name: "Old cup", endsAt: Date.now() - 864e5, players: 2, leaderboard: board, prizes: [] },
  ];
  const rowsOf = (html) => (html.match(/<tr>/g) || []).length;
  // Defaults: every live contest, 3 rows each, the games card, full layout.
  let w = await fakeWidget({ contests, games: true });
  assert.equal(w.anchors().length, 3); assert.equal(rowsOf(w.list()), 6); assert.equal(w.root.dataset.layout, undefined);
  // compact: the layout flag for the CSS and no games card.
  w = await fakeWidget({ contests, games: true, params: { layout: "compact" } });
  assert.equal(w.root.dataset.layout, "compact"); assert.deepEqual(w.anchors().map((a) => a.dataset.c), ["c1", "c-2_b"]);
  // contest: only that one (no games card); rows: 3..20.
  w = await fakeWidget({ contests, games: true, params: { contest: "c-2_b", rows: "20" } });
  assert.deepEqual(w.anchors().map((a) => a.dataset.c), ["c-2_b"]); assert.equal(rowsOf(w.list()), 20);
  assert.match(w.list(), /Sprint/); assert.doesNotMatch(w.list(), /Cup/);
  // A contest that isn't live: a note and a plain link to the League, no Play button.
  w = await fakeWidget({ contests, params: { contest: "old" } });
  assert.equal(w.anchors().length, 0); assert.match(w.list(), /isn't running right now/); assert.match(w.list(), /href="https:\/\/league\.test\/b\/nike\?/);
  // Bad values are ignored: every contest, 3 rows, full layout.
  for (const params of [{ rows: "2" }, { rows: "21" }, { rows: "5.5" }, { rows: "-4" }, { rows: "1e1" }, { layout: "tiny" }, { contest: "<b>x</b>" }, { contest: "a".repeat(65) }]) {
    w = await fakeWidget({ contests, params });
    assert.equal(w.anchors().length, 2, JSON.stringify(params)); assert.equal(rowsOf(w.list()), 6, JSON.stringify(params));
    assert.equal(w.root.dataset.layout, undefined); assert.doesNotMatch(w.list(), /<b>/);
  }
  // The widget still reports its height: the content's own height (rounded up), not the page's scrollHeight.
  assert.ok(w.posted.some(([m]) => m.type === "height" && m.height === 300));
  assert.ok(!w.posted.some(([m]) => m.type === "height" && m.height === 900));
  w = await fakeWidget({ contests, params: { layout: "compact" }, bodyHeight: 120 });
  assert.deepEqual(w.posted.filter(([m]) => m.type === "height").map(([m]) => m.height), [120]);
});

test("embed widget: Play on a contest carries its id to the League (#contest=), through the wait page and the sign-in link (Batch 5d)", async () => {
  const contests = [
    { id: "c1", status: "live", name: "Cup", endsAt: Date.now() + 864e5, players: 3, leaderboard: [], prizes: [] },
    { id: "c-2_b", status: "live", name: "Sprint", endsAt: Date.now() + 864e5, players: 3, leaderboard: [], prizes: [] },
  ];
  // No sign-in source: the plain link opens the brand's League on that contest (the games card keeps #games).
  let w = await fakeWidget({ contests, games: true });
  let [cup, sprint, games] = w.anchors();
  assert.match(cup.href, /^https:\/\/league\.test\/b\/nike\?[^#]*#contest=c1$/); assert.match(sprint.href, /#contest=c-2_b$/);
  assert.match(games.href, /\/b\/nike\?[^#]*#games$/);
  assert.equal(sprint.click().prevented, false); assert.equal(w.opened.length, 0);
  // With sign-in: the wait page and the #fragment sign-in link both name the contest clicked.
  w = await fakeWidget({ contests, signIn: true });
  [, sprint] = w.anchors();
  sprint.click();
  assert.equal(w.opened[0].url, "/auth/wait?brand=nike&contest=c-2_b");
  const req = w.posted.find(([m]) => m.type === "play_request");
  assert.equal(req[0].contestId, "c-2_b");
  w.fromHost({ type: "play_url", rid: req[0].rid, url: `${LEAGUE}/auth/verify?token=${"b".repeat(30)}` });
  assert.equal(w.opened[0].replaced, `${LEAGUE}/auth/verify#token=${"b".repeat(30)}&brand=nike&contest=c-2_b`);
  // No link: the tab still goes to that contest.
  w = await fakeWidget({ contests, signIn: true });
  [cup] = w.anchors(); cup.click();
  const r2 = w.posted.find(([m]) => m.type === "play_request");
  w.fromHost({ type: "play_url", rid: r2[0].rid, url: "https://evil.example/auth/verify?token=" + "c".repeat(30) });
  assert.equal(w.opened[0].replaced, cup.href);
  // Popup open on one contest, Play on another: the same window, no reload, only #contest= changes (so the League's
  // hashchange runs and leaves an open quiz, game or ad alone); the same contest only raises it.
  w = await fakeWidget({ contests, open: "popup" });
  [cup, sprint] = w.anchors();
  cup.click(); const [pop] = w.opened;
  cup.click(); assert.equal(pop.url, cup.href); assert.equal(pop.reused, 1);
  sprint.click();
  assert.equal(pop.url, cup.href.replace(/#.*$/, "#contest=c-2_b"), "the query string (utm_content) is left as it was");
  assert.equal(pop.loads, 0); assert.equal(pop.reused, 2); assert.equal(w.opened.length, 1);
  cup.click(); assert.equal(pop.url, cup.href); assert.equal(pop.loads, 0);
  // Popup still waiting for its sign-in link on one contest, Play on another: the sign-in is kept and carries the new one.
  w = await fakeWidget({ contests, open: "popup", signIn: true });
  [cup, sprint] = w.anchors();
  cup.click(); const [p2] = w.opened;
  const r3 = w.posted.find(([m]) => m.type === "play_request");
  sprint.click();
  assert.equal(p2.url, "/auth/wait?brand=nike&contest=c1"); assert.equal(p2.loads, 0); assert.equal(w.opened.length, 1);
  assert.equal(w.posted.filter(([m]) => m.type === "play_request").length, 1);
  w.fromHost({ type: "play_url", rid: r3[0].rid, url: `${LEAGUE}/auth/verify?token=${"d".repeat(30)}` });
  assert.equal(p2.replaced, `${LEAGUE}/auth/verify#token=${"d".repeat(30)}&brand=nike&contest=c-2_b`);
  // No link within 8 s: the fallback is the new contest's League page.
  w = await fakeWidget({ contests, open: "popup", signIn: true });
  [cup, sprint] = w.anchors();
  cup.click(); sprint.click();
  const timer = w.timers().find((t) => t.ms === 8000); timer.fn();
  assert.equal(w.opened[0].replaced, sprint.href);
});

test("contest deep link pages: the wait page and sign-in page keep only a contest id; the League opens it only if it is this brand's", async () => {
  const script = (f) => fs.readFileSync(path.join(ROOT, "app", f), "utf8").match(/<script>([\s\S]*?)<\/script>/)[1];
  // /auth/wait: its fallback goes to the brand's page, with #contest= only for an id.
  const wait = (search) => {
    const go = { href: "" }, slow = { hidden: true }; let replaced = "";
    const timers = [];
    new Function("document", "location", "setTimeout", script("wait.html"))(
      { getElementById: (id) => (id === "go" ? go : slow) }, { search, replace: (u) => (replaced = u) }, (fn) => timers.push(fn));
    timers.forEach((fn) => fn());
    assert.equal(go.href, replaced); return replaced;
  };
  assert.equal(wait("?brand=nike&contest=c-2_b"), "/b/nike#contest=c-2_b");
  assert.equal(wait("?brand=nike"), "/b/nike");
  for (const c of ["https://evil.example", "x#y", "a/b", "a".repeat(65)]) assert.equal(wait(`?brand=nike&contest=${encodeURIComponent(c)}`), "/b/nike", c);
  assert.equal(wait("?contest=c1"), "/play");
  // /auth/verify: first asks with {auto: true} (no tap when already signed in as that shopper); on {needsTap} shows the
  // button, sends the contest id with the token on the tap and follows the server's answer.
  const verify = async (hash, answer, later = "", autoAnswer = { needsTap: true }) => {
    const loc = { search: "", hash, href: "" }, btn = {}, msg = { textContent: "Tap the button", appendChild() {} }, sent = [], ev = {}, hidden = [];
    const reply = (a) => ({ ok: a.ok !== false, status: a.ok === false ? 400 : 200, json: async () => a });
    new Function("location", "history", "document", "localStorage", "fetch", "addEventListener", script("verify.html"))(
      loc, { replaceState: (_, __, u) => hidden.push(u) }, { getElementById: (id) => (id === "go" ? btn : msg), createElement: () => ({}) }, { getItem: () => "" },
      async (url, o) => { const body = JSON.parse(o.body); sent.push(body); return reply(body.auto ? autoAnswer : answer); }, (t, fn) => (ev[t] = fn));
    await new Promise((r) => setImmediate(r));
    const auto = sent.shift();
    assert.equal(auto?.auto, true, "the page asks once with auto before showing the button");
    if (autoAnswer.ok === true) { assert.equal(sent.length, 0); return { auto, href: loc.href }; } // signed in with no tap
    if (autoAnswer.ok === false) { btn.onclick(); return { auto, back: loc.href, error: btn.textContent }; }
    assert.equal(btn.disabled, false, "the button is back after needsTap"); assert.equal(msg.textContent, "Tap the button");
    // The widget's popup moves this page to another contest before the tap (#contest=<id>; the token stays in the page).
    if (later) { loc.hash = later; ev.hashchange(); assert.deepEqual(hidden, ["/auth/verify", "/auth/verify"]); }
    assert.equal(sent.length, 0, "nothing else is sent before the tap");
    await btn.onclick();
    const href = loc.href;
    if (answer.ok === false) btn.onclick(); // the button is now "Back to the League"
    return { auto, body: sent[0], href, back: loc.href };
  };
  const tok = "t".repeat(30);
  let r = await verify(`#token=${tok}&brand=nike&contest=c-2_b`, { ok: true, next: "/b/nike#contest=c-2_b" });
  assert.deepEqual(r.auto, { token: tok, next: "/", contest: "c-2_b", auto: true });
  assert.deepEqual(r.body, { token: tok, next: "/", contest: "c-2_b" }); assert.equal(r.href, "/b/nike#contest=c-2_b");
  // Already signed in as that shopper: the server's answer to the auto check is followed with no tap.
  r = await verify(`#token=${tok}&brand=nike&contest=c-2_b`, {}, "", { ok: true, next: "/b/nike#contest=c-2_b" });
  assert.equal(r.href, "/b/nike#contest=c-2_b");
  // A used or expired link: the auto check shows the error at once, and the button goes back to the League.
  r = await verify(`#token=${tok}&brand=nike&contest=c1`, {}, "", { ok: false, error: "This sign-in link has expired" });
  assert.equal(r.back, "/b/nike#contest=c1"); assert.equal(r.error, "Back to the League");
  // An admin link (?next=/admin) never asks with auto: only the tap sends it.
  {
    const loc = { search: `?token=${tok}&next=/admin`, hash: "", href: "" }, btn = {}, sent = [];
    new Function("location", "history", "document", "localStorage", "fetch", "addEventListener", script("verify.html"))(
      loc, { replaceState() {} }, { getElementById: (id) => (id === "go" ? btn : { appendChild() {} }), createElement: () => ({}) }, { getItem: () => "" },
      async (url, o) => { sent.push(JSON.parse(o.body)); return { ok: true, status: 200, json: async () => ({ ok: true, next: "/admin" }) }; }, () => {});
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 0, "an admin link waits for the tap");
    await btn.onclick();
    assert.deepEqual(sent, [{ token: tok, next: "/admin" }]); assert.equal(loc.href, "/admin");
  }
  r = await verify(`#token=${tok}&brand=nike&contest=${encodeURIComponent("https://evil.example")}`, { ok: true, next: "/b/nike" });
  assert.deepEqual(r.body, { token: tok, next: "/" }, "a contest that isn't an id is never sent");
  r = await verify(`#token=${tok}&brand=nike&contest=c1`, { ok: true, next: "/b/nike#contest=c-2_b" }, "#contest=c-2_b");
  assert.deepEqual(r.body, { token: tok, next: "/", contest: "c-2_b" }, "the contest from the later #fragment is sent");
  r = await verify(`#token=${tok}&brand=nike&contest=c1`, { ok: true, next: "/b/nike#contest=c1" }, `#contest=${encodeURIComponent("a/b")}`);
  assert.deepEqual(r.body, { token: tok, next: "/", contest: "c1" }, "a later fragment that isn't an id changes nothing");
  // A used link: "Back to the League" goes to the brand's page on that contest.
  r = await verify(`#token=${tok}&brand=nike&contest=c1`, { ok: false, error: "This sign-in link has expired" });
  assert.equal(r.back, "/b/nike#contest=c1");
  // The player app: #contest=<id> opens that contest only if this brand's state has it; #games as before.
  const src = fs.readFileSync(path.join(ROOT, "app", "index.html"), "utf8").match(/function openFromHash\(\) \{[\s\S]*?\n\}/)[0];
  assert.match(fs.readFileSync(path.join(ROOT, "app", "index.html"), "utf8"), /refresh\(\)\.then\(\(\) => \{\s*openFromHash\(\);/);
  const app = (hash, { quiz = null } = {}) => {
    const did = [], D = { contests: [{ id: "c-2_b" }, { id: "old" }], games: [{ id: "spin" }] };
    new Function("location", "D", "C", "go", "openC", "QZ", "GM", "AD", `${src}; openFromHash();`)(
      { hash }, D, (id) => D.contests.find((c) => c.id === id), (s) => did.push(`go:${s}`), (id) => did.push(`open:${id}`), quiz, null, null);
    return did;
  };
  assert.deepEqual(app("#contest=c-2_b"), ["open:c-2_b"]);
  assert.deepEqual(app("#contest=old"), ["open:old"], "an ended contest of this brand shows its results");
  assert.deepEqual(app("#games"), ["go:games"]);
  for (const h of ["#contest=apple-trivia", "#contest=c-2_b/x", "#contest=", "#contest=<b>", "#other"]) assert.deepEqual(app(h), [], h);
  assert.deepEqual(app("#contest=c-2_b", { quiz: {} }), [], "never over an open quiz");
  assert.deepEqual(app("#games", { quiz: {} }), [], "#games too (the widget's popup changes only the fragment)");
});

test("embed widget: the brand background is painted on an inner box, never on html or body (no full-iframe fill)", () => {
  const html = fs.readFileSync(path.join(ROOT, "app", "embed.html"), "utf8");
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  // A body background would spread to the whole iframe canvas (square corners, empty space below filled in).
  assert.match(css, /html,body\{[^}]*background:transparent/);
  for (const rule of css.match(/(^|\})\s*[^{}]*\b(html|body)\b[^{}]*\{[^}]*\}/g) || []) assert.doesNotMatch(rule, /var\(--bg\)/, rule);
  assert.match(css, /\.box\{background:var\(--bg\)/); assert.match(css, /\[data-boxed\] \.box\{[^}]*border-radius:var\(--r\)/);
  // Everything the widget shows is inside the box.
  const body = html.match(/<body>([\s\S]*?)<script>/)[1].trim();
  assert.match(body, /^<div class="box">[\s\S]*id="list"[\s\S]*Powered by Credexon League[\s\S]*<\/div>$/);
});

test("embed.js: data-mode, data-layout, data-contest and data-rows reach the widget's address only when valid", () => {
  const base = `${LEAGUE}/embed/nike?ref=shop.test&origin=https%3A%2F%2Fshop.test`;
  let p = fakePage();
  p.run({ "data-brand": "nike", "data-mode": " Dark ", "data-layout": "compact", "data-contest": "c-2_b", "data-rows": "10" });
  assert.equal(p.frames()[0].src, `${base}&mode=dark&layout=compact&contest=c-2_b&rows=10`);
  assert.equal(p.frames()[0].style.cssText.includes("min-height:140px"), true, "compact starts shorter");
  assert.equal(p.warnings.length, 0);
  // Defaults add nothing; bad values are dropped with a warning each.
  p = fakePage();
  p.run({ "data-brand": "nike", "data-mode": "auto", "data-layout": "full", "data-rows": "3" });
  assert.equal(p.frames()[0].src, base); assert.equal(p.warnings.length, 0);
  p = fakePage();
  p.run({ "data-brand": "nike", "data-mode": "neon", "data-layout": "huge", "data-contest": "a&b=1", "data-rows": "50" });
  assert.equal(p.frames()[0].src, base);
  for (const a of ["data-mode", "data-layout", "data-contest", "data-rows"]) assert.ok(p.warnings.some((m) => m.includes(a)), a);
  // mount() and update(): numbers work too; changing the look reloads the widget at its new address.
  p = fakePage({ box: false }); p.run({});
  const box = p.document.createElement("div"); p.body.appendChild(box);
  const w = p.win.CredexonLeague.mount(box, { brand: "nike", mode: "light", rows: 5 });
  const f = p.frames()[0];
  assert.equal(f.src, `${base}&mode=light&rows=5`);
  p.message(f, { type: "height", height: 900 }); assert.equal(f.style.height, "900px");
  w.update({ layout: "compact", rows: 2 });
  assert.equal(p.frames()[0], f); assert.equal(f.src, `${base}&mode=light&layout=compact`); assert.equal(f.style.minHeight, "140px");
  assert.equal(f.style.height, "", "a reload clears the old height so the smaller widget can shrink the iframe");
  p.message(f, { type: "height", height: 180 }); assert.equal(f.style.height, "180px");
  // An update that doesn't change the address keeps the height (no reload).
  w.update({ rows: 2 }); assert.equal(f.style.height, "180px");
  w.destroy();
});

test("embed: the widget page is served the same whatever look/layout options its address has", async () => {
  const plain = await fetch(`${BASE}/embed/nike`).then((r) => r.text());
  const r = await fetch(`${BASE}/embed/nike?mode=%3Cscript%3E&layout=x&contest=%22%3E%3Cb%3E&rows=999`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-security-policy"), /frame-ancestors /);
  const html = await r.text();
  assert.equal(html, plain, "options are read by the page's own script, never written into it by the server");
  assert.match(html, /Powered by Credexon League/); assert.match(html, /href="\/rules"/);
});

test("embed popup: League pages send no Cross-Origin-Opener-Policy (it would make the popup look closed at once)", async () => {
  for (const p of ["/auth/wait?brand=nike", "/auth/verify", "/b/nike", "/embed/nike"]) {
    assert.equal((await fetch(BASE + p)).headers.get("cross-origin-opener-policy"), null, p);
  }
});

test("super admin: only Credexon super admins see all brands, with no player emails", async () => {
  for (const [who, cookie, want] of [["signed out", null, 401], ["player", alice, 403], ["brand admin, not super", brandAdmin, 403], ["on the super list but not an admin", notAdminSuper, 403]]) {
    assert.equal((await call("/api/super/overview", null, cookie)).status, want, who);
    assert.equal((await call("/api/super/brand?id=glowcart", null, cookie)).status, want, who);
  }
  const o = await call("/api/super/overview", null, admin);
  assert.equal(o.status, 200);
  assert.ok(o.data.brands.length >= 6, "every brand has a row");
  const g = o.data.brands.find((b) => b.id === "glowcart");
  assert.ok(g.players >= 2, "alice and bob have GlowCart wallets");
  assert.equal(g.trend.length, 30);
  assert.ok(g.quizPlays >= 1 && g.joins >= 1);
  assert.equal(typeof o.data.ai.dailyLimit, "number");
  const d = await call("/api/super/brand?id=glowcart", null, admin);
  assert.equal(d.status, 200);
  const quiz = d.data.contests.find((c) => c.id === quizId);
  assert.ok(quiz && quiz.top.every((p) => p.name && !("user" in p) && !("email" in p)));
  for (const body of [o.data, d.data]) assert.doesNotMatch(JSON.stringify(body), /@test\.local/, "no emails in the super admin view");
  for (const id of ["nope", "constructor", "__proto__"]) assert.equal((await call(`/api/super/brand?id=${id}`, null, admin)).status, 404, id);
  const page = await fetch(`${BASE}/super`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
});

test("super admin: plan, monthly usage and health counts; pausing a brand stops play but not looking", async () => {
  const g = (await call("/api/super/overview", null, admin)).data.brands.find((b) => b.id === "glowcart");
  assert.equal(g.usage.plan, "pilot");
  assert.match(g.usage.month, /^\d{4}-\d{2}$/);
  assert.ok(g.usage.activePlayers >= 1 && g.usage.quizPlays >= 1);
  assert.equal(typeof g.health.errors7d, "number"); assert.equal(typeof g.health.rateLimited7d, "number");
  assert.equal(g.paused, null);
  for (const [who, cookie] of [["player", alice], ["brand admin, not super", brandAdmin]])
    assert.equal((await call("/api/super/brand/pause", { id: "glowcart", paused: true }, cookie)).status, 403, who);
  assert.equal((await call("/api/super/brand/pause", { id: "constructor", paused: true }, admin)).status, 404);
  const p = await call("/api/super/brand/pause", { id: "glowcart", paused: true, reason: "Contract renewal" }, admin);
  try {
    assert.equal(p.status, 200);
    const st = await call("/api/state", null, alice, "glowcart");
    assert.equal(st.status, 200, "players can still look");
    assert.equal(st.data.brand.paused, true);
    for (const [path, body] of [["/api/join", { contestId: demoId }], ["/api/action", { action: "review", productId: "x" }], ["/api/quiz/start", { contestId: quizId }], ["/api/checkin", {}], ["/api/redeem", { itemId: "x" }], ["/api/games/play", { game: "spin" }]])
      assert.equal((await call(path, body, alice, "glowcart")).status, 423, path);
    // Naming another brand in X-Brand doesn't get round the pause: join and quiz start check the contest's own brand (review fix).
    for (const [path, body] of [["/api/join", { contestId: demoId }], ["/api/quiz/start", { contestId: quizId }]])
      assert.equal((await call(path, body, alice, "apple")).status, 423, `${path} with X-Brand apple`);
    const other = await call("/api/state", null, alice, "apple");
    assert.equal(other.data.brand.paused, false, "other brands keep running");
    const row = (await call("/api/super/overview", null, admin)).data.brands.find((b) => b.id === "glowcart");
    assert.equal(row.paused.reason, "Contract renewal");
  } finally {
    assert.equal((await call("/api/super/brand/pause", { id: "glowcart", paused: false }, admin)).status, 200);
  }
  assert.equal((await call("/api/state", null, alice, "glowcart")).data.brand.paused, false);
  assert.notEqual((await call("/api/join", { contestId: demoId }, alice, "glowcart")).status, 423, "resumed");
});
test("brand externalId (client's vendor id): only super admins set it, unique, in the client API and events, never in public views (Batch 4)", async () => {
  // Set when the brand is added, and checked like a shopper's externalId.
  assert.equal((await call("/api/super/brand/new", { name: "Vendor One", externalId: "bad id!" }, admin)).status, 400);
  const one = await call("/api/super/brand/new", { name: "Vendor One", externalId: "V-1001" }, admin);
  assert.equal(one.status, 200, JSON.stringify(one.data)); assert.equal(one.data.externalId, "V-1001");
  // Unique across brands: on a new brand and on a change.
  assert.equal((await call("/api/super/brand/new", { name: "Vendor Two", externalId: "V-1001" }, admin)).status, 409);
  assert.equal((await call("/api/super/brand/new", { name: "Vendor Two" }, admin)).status, 200);
  assert.equal((await call("/api/super/brand/external", { brandId: "vendor-two", externalId: "V-1001" }, admin)).status, 409);
  assert.equal((await call("/api/super/brand/external", { brandId: "vendor-two", externalId: 2002 }, admin)).data.externalId, "2002", "numeric ids become text");
  assert.equal((await call("/api/super/brand/external", { brandId: "vendor-one", externalId: "V-1001" }, admin)).status, 200, "a brand keeps its own id");
  assert.equal((await call("/api/super/brand/external", { brandId: "nope", externalId: "X" }, admin)).status, 404);
  assert.equal((await call("/api/super/brand/external", { brandId: "__proto__", externalId: "X" }, admin)).status, 404);
  // Only super admins: not players, not staff who aren't super admins, not invited brand admins.
  const BA = "vendor-admin@test.local";
  const inv = await call("/api/super/admins/invite", { email: BA, brandId: "vendor-one", externalRef: "ADM-77" }, admin);
  assert.equal(inv.status, 200); assert.equal(inv.data.externalRef, "ADM-77");
  assert.equal((await call("/api/super/admins/invite", { email: "x@test.local", brandId: "vendor-one", externalRef: "no spaces" }, admin)).status, 400);
  assert.equal((await call("/api/super/admins", null, admin)).data.admins.find((a) => a.email === BA).externalRef, "ADM-77", "shown in the admin list");
  assert.equal((await call("/api/super/admins/invite", { email: BA, brandId: "vendor-two" }, admin)).data.externalRef, "ADM-77", "left out: unchanged");
  const ba = await player(BA);
  for (const [who, cookie] of [["player", alice], ["staff, not super", brandAdmin], ["brand admin", ba]]) {
    assert.equal((await call("/api/super/brand/external", { brandId: "vendor-one", externalId: "HACK" }, cookie)).status, 403, who);
    assert.equal((await call("/api/super/brand/new", { name: "Sneaky", externalId: "HACK2" }, cookie)).status, 403, who);
  }
  // The brand's own admin page saves its profile but ignores externalId.
  const saved = await call("/api/admin/brand", { name: "Vendor One", industry: "Retail", market: "the United States", currency: "USD", facts: ["a", "b", "c"], externalId: "HACK" }, ba, "vendor-one");
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  // The client API: GET /api/v1/brand and every event carry it.
  const key = (await call("/api/admin/api/key/new", {}, admin, "vendor-one")).data.key;
  assert.equal((await v1("GET", "/api/v1/brand", key)).data.externalId, "V-1001", "unchanged by the brand admin");
  assert.equal((await v1("POST", "/api/v1/brand/purchases", key, { orderId: "VO-1", productId: "p1", email: "nobody-here@test.local", amount: 5 })).status, 200);
  const evs = (await v1("GET", "/api/v1/brand/events?limit=500", key)).data.events;
  assert.ok(evs.length && evs.every((e) => e.brandExternalId === "V-1001"), JSON.stringify(evs.map((e) => e.brandExternalId)));
  // /super shows it; players, the widget and the brand admin's views don't.
  assert.equal((await call("/api/super/brand?id=vendor-one", null, admin)).data.externalId, "V-1001");
  for (const [who, r] of [["player state", await call("/api/state", null, alice, "vendor-one")], ["admin overview", await call("/api/admin/overview", null, ba, "vendor-one")]]) {
    assert.equal(r.status, 200, who);
    assert.doesNotMatch(JSON.stringify(r.data), /V-1001/, `${who} doesn't show the vendor id`);
  }
  // Left out (or misspelled) is an error and never erases the id; empty clears it.
  for (const body of [{ brandId: "vendor-one" }, { brandId: "vendor-one", external_id: "" }]) {
    const r = await call("/api/super/brand/external", body, admin);
    assert.equal(r.status, 400, JSON.stringify(body)); assert.match(r.data.error, /externalId is required/);
  }
  assert.equal((await v1("GET", "/api/v1/brand", key)).data.externalId, "V-1001", "a call without externalId doesn't erase it");
  // The admin's Test webhook has the same shape as real events, brandExternalId included.
  const http = await import("node:http");
  let got = null;
  const srv = http.createServer((req, res) => { let d = ""; req.on("data", (c) => (d += c)).on("end", () => { got = d; res.end("ok"); }); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  assert.equal((await call("/api/admin/api/webhook", { url: `http://127.0.0.1:${srv.address().port}/hook` }, admin, "vendor-one")).status, 200);
  const sent = await call("/api/admin/api/webhook/test", {}, admin, "vendor-one");
  srv.close();
  assert.equal(sent.status, 200, JSON.stringify(sent.data)); assert.ok(got, "test webhook arrived");
  const tev = JSON.parse(got);
  assert.equal(tev.type, "webhook.test"); assert.equal(tev.brandExternalId, "V-1001"); assert.equal(tev.context, null);
  assert.deepEqual(Object.keys(tev).sort(), Object.keys(evs[0]).sort(), "same fields as a real event");
  await call("/api/admin/api/webhook", { url: "" }, admin, "vendor-one");
  assert.equal((await call("/api/super/brand/external", { brandId: "vendor-one", externalId: "" }, admin)).data.externalId, null);
  assert.equal((await call("/api/super/brand/external", { brandId: "vendor-one", externalId: "V-1001" }, admin)).data.externalId, "V-1001");
  assert.equal((await call("/api/super/brand/external", { brandId: "vendor-one", externalId: null }, admin)).data.externalId, null, "null clears it too");
  assert.equal((await v1("GET", "/api/v1/brand", key)).data.externalId, null);
  assert.equal((await call("/api/super/brand/new", { name: "Vendor Three", externalId: "V-1001" }, admin)).status, 200, "a cleared id can be used again");
});

// ----- Quiz: resume after a refresh, timer per question (Dec 9 bug sheet) -----
const RIGHT = (q) => q.options.indexOf("RIGHT");
test("quiz: a refresh brings back the same quiz with answers so far, no play used, even after a restart", async () => {
  const p = bigCookies[5];
  assert.equal((await call("/api/join", { contestId: quizId }, p)).status, 200);
  const s1 = await call("/api/quiz/start", { contestId: quizId }, p);
  assert.equal(s1.status, 200); assert.equal(s1.data.play, 1); assert.deepEqual(s1.data.answered, []);
  assert.ok(s1.data.questions.every((q) => q.correct === undefined), "no answer key before answering");
  assert.equal((await call("/api/quiz/answer", { quizId: s1.data.quizId, index: 0, choice: RIGHT(s1.data.questions[0]) }, p)).data.correct, true);
  const s2 = await call("/api/quiz/start", { contestId: quizId }, p); // what a refresh + Play (or Resume) does
  assert.equal(s2.data.resumed, true); assert.equal(s2.data.quizId, s1.data.quizId);
  assert.deepEqual(s2.data.questions[0], s1.data.questions[0], "same questions, same order");
  assert.equal(s2.data.questions.length, 2, "the answered question and the one now on screen, nothing after it (B1-3)");
  assert.equal(s2.data.answered.length, 1); assert.equal(s2.data.answered[0].correct, true);
  const st = (await call("/api/state", null, p)).data;
  assert.equal(st.me.joined[quizId].plays, 1, "no play used by resuming"); assert.equal(st.me.joined[quizId].openQuiz, true);
  assert.ok(!JSON.stringify(st).includes('"quizzes"'), "the open quiz (and its answer key) never goes to the page");
  assert.equal((await call("/api/quiz/answer", { quizId: s1.data.quizId, index: 2, choice: 0 }, p)).status, 400, "questions are answered in order");
  assert.equal((await call("/api/quiz/answer", { quizId: s1.data.quizId, index: 1, choice: 0 }, bigCookies[6])).status, 404, "another player can't answer it");
  await stop(); await start();
  const s3 = await call("/api/quiz/start", { contestId: quizId }, p);
  assert.equal(s3.data.quizId, s1.data.quizId, "still open after a restart"); assert.equal(s3.data.answered.length, 1);
  assert.deepEqual(s3.data.questions, s2.data.questions, "the same question on screen");
  await answerAll(p, s3.data, RIGHT);
  const f = await call("/api/quiz/finish", { quizId: s1.data.quizId }, p);
  assert.equal(f.status, 200); assert.equal(f.data.correct, 3);
  assert.equal((await call("/api/quiz/finish", { quizId: s1.data.quizId }, p)).status, 404, "finished once");
  const next = await call("/api/quiz/start", { contestId: quizId }, p);
  assert.notEqual(next.data.quizId, s1.data.quizId); assert.equal(next.data.play, 2, "a new quiz uses the next play");
});
test("quiz: each question has a timer; time's up or a late answer counts as wrong (checked by the server)", async () => {
  const p = bigCookies[6];
  assert.equal((await call("/api/join", { contestId: quizId }, p)).status, 200);
  const s = (await call("/api/quiz/start", { contestId: quizId }, p)).data;
  assert.equal(s.secondsPerQuestion, 2); assert.ok(s.secondsLeft > 0 && s.secondsLeft <= 2);
  const up = (await call("/api/quiz/answer", { quizId: s.quizId, index: 0, choice: -1 }, p)).data;
  assert.equal(up.timedOut, true); assert.equal(up.correct, false); assert.equal(typeof up.correctIndex, "number");
  // Dec 9 QA (L-01): time on the result isn't taken from the next question. 6 s reading, then question 2 is shown
  // with its full 2 s (before the fix its clock had run out after 2 s + 1.5 s + the 2 s grace).
  await new Promise((r) => setTimeout(r, 6000));
  assert.equal((await call("/api/quiz/next", { quizId: s.quizId, index: 2 }, p)).status, 400, "only the next question");
  assert.equal((await call("/api/quiz/next", { quizId: s.quizId, index: 1 }, bigCookies[5])).status, 404, "only your own quiz");
  const n1 = (await call("/api/quiz/next", { quizId: s.quizId, index: 1 }, p)).data;
  assert.equal(n1.secondsLeft, 2);
  const read = (await call("/api/quiz/answer", { quizId: s.quizId, index: 1, choice: RIGHT(n1.question) }, p)).data;
  assert.equal(read.correct, true, "reading the result didn't use up question 2's time");
  // Once a question is shown its clock runs: 2 s + the 2 s grace later, the right answer is too late.
  const n2 = (await call("/api/quiz/next", { quizId: s.quizId, index: 2 }, p)).data;
  assert.equal(n2.secondsLeft, 2);
  await new Promise((r) => setTimeout(r, 4300));
  const late = (await call("/api/quiz/answer", { quizId: s.quizId, index: 2, choice: RIGHT(n2.question) }, p)).data;
  assert.equal(late.timedOut, true); assert.equal(late.correct, false, "the right answer, too late, is wrong");
  assert.equal((await call("/api/quiz/finish", { quizId: s.quizId }, p)).data.correct, 1);
});

test("quiz: a quiz left open for 30 minutes is scored with the answers given", async () => {
  const p = bigCookies[7];
  assert.equal((await call("/api/join", { contestId: quizId }, p)).status, 200);
  const s = (await call("/api/quiz/start", { contestId: quizId }, p)).data;
  await call("/api/quiz/answer", { quizId: s.quizId, index: 0, choice: RIGHT(s.questions[0]) }, p);
  await stop();
  await editDb((db) => { const u = Object.values(db.users).find((x) => x.email === "big7@test.local"); u.quizzes[quizId].startedAt -= 31 * 60_000; });
  await start();
  const st = (await call("/api/state", null, p)).data;
  assert.equal(st.me.joined[quizId].openQuiz, undefined, "closed");
  assert.equal(st.me.joined[quizId].points, 10, "1 right answer x 10 points");
  assert.equal(st.me.joined[quizId].plays, 1);
});

test("start-up: a live contest that passed its end date while the server was down ends instead of crashing start-up", async () => {
  await stop();
  await editDb((db) => {
    const base = db.contests.find((c) => c.status === "live");
    db.contests.push({ ...structuredClone(base), id: "expired-while-down", name: "Expired while down", status: "live", endsAt: Date.now() - 60_000, tally: {}, seedPlayers: [] });
  });
  await start(); // before the fix, start-up threw "Cannot access 'TRACKED' before initialization"
  assert.equal((await call("/api/health")).data.ok, true);
  await stop();
  let c = null;
  await editDb((db) => { c = db.contests.find((x) => x.id === "expired-while-down"); });
  await start();
  assert.equal(c.status, "ended", "ended and paid at start-up");
});

// ----- Storage (rows) -----
test("storage: a save writes only the rows that changed", async () => {
  const lines = () => fs.readFileSync(DB_FILE, "utf8").split("\n").filter(Boolean);
  await new Promise((r) => setTimeout(r, 300)); // let earlier saves land
  const before = PG ? (await pgQuery("select now() as t")).rows[0].t : lines().length;
  assert.equal((await call("/api/join", { contestId: bigId }, alice, "glowcart")).status, 200);
  await new Promise((r) => setTimeout(r, 300));
  const added = PG ? (await pgQuery("select kind as k, data as d from app_row where updated_at > $1", [before])).rows : lines().slice(before).map((l) => JSON.parse(l));
  assert.ok(added.length > 0 && added.length <= 4, `one join writes a few rows, not the whole state (wrote ${added.map((x) => x.k).join(", ")})`);
  assert.ok(added.some((x) => x.k === "user" && x.d?.email === "alice@test.local"), "Alice's row is written");
  assert.ok(!added.some((x) => x.k === "user" && x.d?.email !== "alice@test.local"), "no other player is written");
});
test("storage: restart keeps every player, coin and session", async () => {
  const st = await me(alice);
  await stop(); await start();
  const again = await me(alice);
  assert.equal(again.coins, st.coins); assert.deepEqual(again.joined[bigId], st.joined[bigId]);
  assert.equal((await me(bigCookies[3])).name, "Big 3", "sessions made before the restart still sign in");
});

// ----- Product reviews -----
test("reviews: fresh and previously created v17 accounts keep a done map for the previous server version", async () => {
  const email = "review-rollback@test.local";
  await player(email);
  const u = await savedUser(email);
  assert.deepEqual(u.done, {}, "the previous action handler reads u.done[doneKey] on a fresh account");
  await stop();
  await editDb((db) => {
    db.version = 17;
    delete db.users[u.key].done; // accounts created by the previous review branch
  });
  await start();
  assert.deepEqual((await savedUser(email)).done, {}, "the startup migration also repairs existing v17 accounts");
});

test("reviews: only submissions of at most 2,000 characters can earn points or change review counts", async () => {
  const shopper = bigCookies[21];
  const brand = (await call("/api/super/brand/new", { name: "Review Length" }, admin)).data.id;
  await pass(shopper, brand);
  const contest = { name: "Review length", scoring: { review: 9 }, days: 7 };
  assert.equal((await call("/api/admin/contest", contest, admin, brand)).status, 200);
  const { products: [product], contests: [{ id }] } = await state(shopper, brand);
  assert.equal((await call("/api/join", { contestId: id }, shopper, brand)).status, 200);
  const submit = (text) => call("/api/action", { type: "review", productId: product.id, text }, shopper, brand);
  const list = async () => (await call("/api/admin/reviews", null, admin, brand)).data.reviews;
  const limit = "word ".repeat(30).padEnd(1998, "a") + "🌟";
  for (const tooLong of [limit + "a", limit.padEnd(96_000, "a")]) {
    const r = await submit(tooLong);
    assert.equal(r.status, 400);
    assert.match(r.data.error, /2,?000 characters/i);
  }
  assert.deepEqual(await list(), []);
  const before = await state(shopper, brand);
  assert.equal(before.me.stats.reviews, 0);
  assert.equal(before.me.joined[id].points, 0);
  const accepted = await submit(limit);
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.data.credited.map((c) => c.points), [9]);
  assert.deepEqual((await list()).map((r) => r.text), [limit]);
});

test("reviews: failed batch rejects all waiting saves and retries marked rows", async (t) => {
  const file = path.join(DIR, "review-retry.json");
  const store = await createStore({ file });
  const db = { reviews: {} };
  t.mock.method(fs, "appendFileSync", () => { throw new Error("simulated write failure"); }, { times: 1 });
  t.mock.method(console, "error", () => {}, { times: 1 });
  const results = await Promise.allSettled(["a", "b"].map((id) => {
    db.reviews[id] = { id, text: "example ".repeat(30) };
    store.mark("review", id);
    return store.save(db, { waitForWrite: true });
  }));
  assert.deepEqual(results.map((r) => r.reason?.message), ["simulated write failure", "simulated write failure"]);
  assert.equal(store.stats.failed, 1);
  await store.close();
  assert.deepEqual(readFileDb(file).reviews, db.reviews);
});

test("reviews: split UTF-8 and acknowledged saves and deletes survive an immediate forced restart", async (t) => {
  // Only this disposable child is killed. Disable verification so unmarked rows cannot be rescued.
  const file = path.join(DIR, "review-crash.json"), port = PORT + 200, base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PORT: String(port), HOST: "127.0.0.1", APP_URL: base, NODE_ENV: "test",
    DB_FILE: file, DATABASE_URL: "", STORE_VERIFY: "0", ANTHROPIC_API_KEY: "", BREVO_API_KEY: "", ADMIN_EMAILS: ADMIN };
  let child;
  const boot = async () => {
    child = spawn(process.execPath, ["server.js"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (d) => { if (String(d).includes("running")) resolve(); });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`review test server exited (${code})`)));
    });
    assert.equal((await call("/api/health", null, null, null, base)).data.storage, "file");
  };
  const crash = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve) => { child.once("exit", resolve); child.kill("SIGKILL"); });
  };
  t.after(crash);
  await boot();
  const api = (route, body, cookie) => call(route, body, cookie, "glowcart", base);
  const code = (await api("/api/auth/request", { email: ADMIN })).data.devCode;
  const { cookie } = await api("/api/auth/code", { email: ADMIN, code });
  const name = "Restart test";
  assert.equal((await api("/api/admin/contest", { name, scoring: { review: 17 } }, cookie)).status, 200);
  const { contests, products } = (await api("/api/state", null, cookie)).data;
  const contestId = contests.find((c) => c.name === name).id;
  assert.equal((await api("/api/join", { contestId }, cookie)).status, 200);

  const text = "बेहतरीन 🌟 " + "product ".repeat(28).trim();
  assert.equal(text.split(/\s+/).length, 30);
  const action = { type: "review", productId: products[0].id, text };
  const bytes = Buffer.from(JSON.stringify(action));
  // Force HTTP chunk boundaries inside a Hindi letter and a four-byte emoji.
  async function* chunks() {
    const a = bytes.indexOf("ब") + 1, b = bytes.indexOf("🌟") + 2;
    yield bytes.subarray(0, a);
    await new Promise((r) => setTimeout(r, 25));
    yield bytes.subarray(a, b);
    await new Promise((r) => setTimeout(r, 25));
    yield bytes.subarray(b);
  }
  const res = await fetch(base + "/api/action", { method: "POST", duplex: "half", body: chunks(),
    headers: { "Content-Type": "application/json", Cookie: cookie, "X-Brand": "glowcart" } });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).credited.map((c) => c.points), [17]);
  await crash();
  const saved = readFileDb(file);
  const rows = Object.values(saved.reviews || {});
  assert.equal(rows.length, 1, "the acknowledged review must already be on disk");
  assert.equal(rows[0].text, text, "split UTF-8 must reach disk intact");
  assert.ok(rows[0].earnedPoints && rows[0].createdAt > 0);
  const points = (db) => Object.values(db.users).find((u) => u.email === ADMIN)?.joined[contestId]?.points;
  assert.equal(points(saved), 17, "points must persist with the review");
  await boot();
  const list = async () => (await api("/api/admin/reviews", null, cookie)).data.reviews;
  const [review] = await list();
  assert.equal(review?.text, text);
  assert.equal(review.earnedPoints, true);
  assert.equal((await api("/api/admin/reviews/delete", { id: review.id }, cookie)).status, 200);
  await crash();
  const removed = readFileDb(file);
  assert.equal(removed.reviews?.[review.id], undefined, "the acknowledged deletion must already be on disk");
  assert.equal(points(removed), 17, "deleting the review must leave points intact");
  await boot();
  assert.deepEqual(await list(), []);
  assert.equal((await api("/api/state", null, cookie)).data.me.joined[contestId].points, 17);
  assert.equal((await api("/api/action", action, cookie)).status, 400, "the same product cannot earn again");
});

test("reviews: one durable private row per submission, labelled by actual contest credits", async () => {
  const brand = (await call("/api/super/brand/new", { name: "Review Shop" }, admin)).data.id;
  const email = "reviewer+shop@test.local", shopper = await player(email);
  for (const who of [shopper, bob]) await pass(who, brand);
  const list = async () => {
    const r = await call("/api/admin/reviews", null, admin, brand);
    assert.equal(r.status, 200);
    return r.data.reviews;
  };
  const submit = (who, text, earnedPoints) => call("/api/action", { type: "review", productId: "p1", text, earnedPoints, user: "untrusted-client-key" }, who, brand);
  const short = "honest ".repeat(29).trim(), text = "<b>Disappointed</b>\n" + short;
  assert.equal((await submit(shopper, short, true)).status, 400);
  assert.deepEqual(await list(), [], "29 words are refused and never saved");
  const unpaid = "Unrewarded " + short;
  assert.deepEqual((await submit(bob, unpaid, true)).data.credited, [], "no contests joined");
  for (const name of ["First", "Second"]) {
    const contest = { name, days: 7, scoring: { review: 5 }, quiz: { enabled: false } };
    assert.equal((await call("/api/admin/contest", contest, admin, brand)).status, 200);
  }
  const { contests, products } = await state(shopper, brand);
  for (const c of contests) assert.equal((await call("/api/join", { contestId: c.id }, shopper, brand)).status, 200);
  const result = await submit(shopper, text, false);
  assert.equal(result.data.credited.length, 2, "both contests award points for the same review");
  assert.equal((await submit(shopper, text, false)).status, 400, "duplicate rejected");
  const reviews = await list();
  assert.deepEqual(reviews.map((r) => [r.text, r.earnedPoints]), [[text, true], [unpaid, false]]);
  const [paid] = reviews;
  assert.ok(paid.id && paid.createdAt > 0);
  assert.equal(paid.productId, "p1");
  assert.equal(paid.productName, products[0].name);
  assert.ok(!JSON.stringify(await state(alice, brand)).includes("Disappointed"), "other shoppers cannot see reviews");

  const key = await userKey(email); // also waits for the save batch
  const row = PG ? (await pgQuery("select data from app_row where kind='review' and id=$1", [paid.id])).rows[0].data
    : readFileDb(DB_FILE).reviews[paid.id];
  assert.equal(row.text, text);
  assert.equal(row.brandId, brand);
  assert.equal(row.user, key, "a privacy deletion request can find this review by its author's internal key");
  assert.ok(!JSON.stringify(row).includes(email), "no reviewer email in storage");
  assert.ok(!JSON.stringify(reviews).includes(email), "no reviewer email in admin response");
  assert.ok(!JSON.stringify(reviews).includes(key), "no internal player key in admin response");
  assert.ok(!JSON.stringify(result.data).includes(key), "no internal player key in submission response");
  assert.equal((await call("/api/health")).data.unmarked, 0);
  await stop(); await start();
  assert.deepEqual(await list(), reviews, "including line breaks and both points flags after restart");
  assert.equal((await call("/api/admin/reviews/delete", { id: paid.id }, admin, brand)).status, 200);
  assert.deepEqual(await list(), [reviews[1]]);
  const after = await state(shopper, brand);
  for (const c of contests) assert.equal(after.me.joined[c.id].points, 5);
  assert.equal((await submit(shopper, text, false)).status, 400, "deletion cannot earn a second reward");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await call("/api/health")).data.unmarked, 0);
  await stop(); await start();
  assert.deepEqual(await list(), [reviews[1]], "deleted review stays deleted after restart");
  assert.equal((await call("/api/admin/product", { name: "Replacement" }, admin, brand)).status, 200);
  assert.equal((await call("/api/admin/product/delete", { id: "p1" }, admin, brand)).status, 200);
  assert.deepEqual(await list(), [], "removing the product removes its remaining reviews");
});

test("reviews: only admins of the selected brand can list or delete a review", async () => {
  const owner = "review-admin@test.local", brand = "apple", other = "nike";
  await call("/api/super/admins/invite", { email: owner, brandId: brand, sendEmail: false }, admin);
  const email = "another+reviewer@test.local";
  const manager = await player(owner), shopper = await player(email);
  const productId = (await state(shopper, other)).products[0].id;
  const text = "private ".repeat(30).trim();
  const body = { type: "review", productId, text: text + " " + email.toUpperCase() };
  assert.equal((await call("/api/action", body, shopper, other)).status, 200);
  const list = (who, b) => call("/api/admin/reviews", null, who, b);
  const listed = await list(admin, other);
  assert.equal(listed.status, 200);
  const review = listed.data.reviews.find((r) => r.text.startsWith(text));
  assert.equal(review.text, text + " [email removed]", "even an address pasted into the review is private");
  const { id } = review;
  const remove = (who, b) => call("/api/admin/reviews/delete", { id, brandId: other }, who, b);
  for (const [who, expected] of [[null, 401], [shopper, 403], [manager, 403]]) {
    assert.equal((await list(who, other)).status, expected);
    assert.equal((await remove(who, other)).status, expected);
  }
  assert.ok(!(await list(manager, brand)).data.reviews.some((r) => r.id === id));
  assert.equal((await remove(manager, brand)).status, 404, "another brand's review id is not found");
  assert.equal((await remove(admin, brand)).status, 404, "even for staff viewing a different brand");
  assert.ok((await list(admin, other)).data.reviews.some((r) => r.id === id), "unauthorized attempts left the row intact");
  assert.equal((await remove(admin, other)).status, 200);
});

test("reviews: identical product ids keep completion, counts and points separate by brand", async () => {
  const shopper = bigCookies[17];
  const shop = async (name, review) => {
    const brand = (await call("/api/super/brand/new", { name }, admin)).data.id;
    await pass(shopper, brand);
    const contest = { name, scoring: { review, rating: 3 }, days: 7 };
    assert.equal((await call("/api/admin/contest", contest, admin, brand)).status, 200);
    const { products, contests } = await state(shopper, brand);
    assert.equal(products[0].id, "p1");
    assert.equal((await call("/api/join", { contestId: contests[0].id }, shopper, brand)).status, 200);
    return brand;
  };
  const earn = (brand, type, productId = "p1") => call("/api/action", { type, productId, stars: 4, text: "useful ".repeat(30) }, shopper, brand);
  const check = async (brand, reviews, ratings, points) => {
    const { me, contests } = await state(shopper, brand);
    assert.deepEqual([me.done["review:p1"] || 0, me.done["rating:p1"] || 0], [Number(reviews > 0), ratings]);
    assert.deepEqual([me.stats.reviews, me.stats.ratings, me.joined[contests[0].id].points], [reviews, ratings, points]);
    const { actions } = (await call("/api/admin/reports", null, admin, brand)).data;
    assert.deepEqual([actions.reviews, actions.ratings], [reviews, ratings]);
  };
  const a = await shop("Review North", 10);
  for (const type of ["review", "rating"]) assert.equal((await earn(a, type)).status, 200);
  const b = await shop("Review South", 30);
  await check(b, 0, 0, 0);
  await check(a, 1, 1, 13);
  for (const type of ["review", "rating"]) assert.equal((await earn(b, type)).status, 200);
  assert.equal((await call("/api/admin/product", { name: "North only" }, admin, a)).status, 200);
  const extra = (await state(shopper, a)).products.find((p) => p.name === "North only");
  assert.equal((await earn(a, "review", extra.id)).status, 200);
  await check(a, 2, 1, 23);
  await check(b, 1, 1, 33);
  const [review] = (await call("/api/admin/reviews", null, admin, b)).data.reviews;
  assert.equal((await call("/api/admin/reviews/delete", { id: review.id }, admin, b)).status, 200);
  await stop(); await start();
  for (const brand of [a, b]) {
    for (const type of ["review", "rating"]) assert.equal((await earn(brand, type)).status, 400);
  }
  await check(a, 2, 1, 23);
  await check(b, 1, 1, 33);
});

test("reviews: legacy product actions use the original brand and never block a future brand", async () => {
  const shopper = bigCookies[20];
  const create = async (name) => (await call("/api/super/brand/new", { name }, admin)).data.id;
  const a = await create("Legacy East"), b = await create("Legacy West");
  await pass(shopper, a);
  await pass(shopper, b);
  const earn = (brand, type, productId = "p1") => call("/api/action", { type, productId, stars: 4, text: "helpful ".repeat(30) }, shopper, brand);
  assert.equal((await earn(a, "review")).status, 200);
  assert.equal((await call("/api/admin/product", { name: "Only East" }, admin, a)).status, 200);
  const extra = (await state(shopper, a)).products.find((p) => p.name === "Only East").id;
  await stop();
  await editDb((db) => {
    db.version = 16;
    const u = Object.values(db.users).find((x) => x.email === "big20@test.local");
    // The review of p1 has a recorded event. The other two old actions have no surviving logs.
    u.done = { ...u.wallets[a].done, [`review:${extra}`]: 1, "rating:p1": 1 };
    delete u.wallets[a].done;
  });
  await start();
  const check = async () => {
    const east = (await state(shopper, a)).me, west = (await state(shopper, b)).me;
    assert.deepEqual(east.done, { "review:p1": 1, [`review:${extra}`]: 1 });
    assert.deepEqual(west.done, {});
    assert.deepEqual([east.stats.reviews, west.stats.reviews, east.stats.ratings, west.stats.ratings], [2, 0, 0, 0]);
    assert.equal((await earn(a, "review")).status, 400);
    assert.equal((await earn(a, "review", extra)).status, 400);
    for (const brand of [a, b]) assert.equal((await earn(brand, "rating")).status, 400);
  };
  await check();
  await stop(); await start();
  await check();
  assert.equal((await earn(b, "review")).status, 200);
  const c = await create("Legacy South");
  await pass(shopper, c);
  assert.equal((await earn(c, "rating")).status, 200);
});

test("reviews: admin responses keep player keys private before and after payout", async () => {
  const brand = (await call("/api/super/brand/new", { name: "Review Privacy" }, admin)).data.id;
  const shopper = bigCookies[19], text = "helpful ".repeat(30).trim();
  const contest = { name: "Private reviews", scoring: { review: 12 }, prizes: [{ upTo: 1, coins: 75, note: "Gift", kind: "goodie" }] };
  await pass(shopper, brand);
  assert.equal((await call("/api/admin/contest", contest, admin, brand)).status, 200);
  const { contests: [{ id }], products, me } = await state(shopper, brand);
  assert.equal((await call("/api/join", { contestId: id }, shopper, brand)).status, 200);
  assert.equal((await call("/api/action", { type: "review", productId: products[0].id, text }, shopper, brand)).status, 200);
  const invite = { email: "review-observer@test.local", brandId: brand, sendEmail: false };
  assert.equal((await call("/api/super/admins/invite", invite, admin)).status, 200);

  // Opening Reviews fetches Overview as well. Check the complete responses, including event actors.
  const [playerKey, staffKey] = await Promise.all([userKey("big19@test.local"), userKey(ADMIN)]);
  const read = async (route, body = null) => {
    const { status, data } = await call("/api/admin/" + route, body, admin, brand);
    assert.equal(status, 200);
    const json = JSON.stringify(data);
    assert.ok(!json.includes(playerKey), route + " exposed the reviewer's key");
    assert.ok(!json.includes(staffKey), route + " exposed the staff key");
    return data;
  };
  const live = await read("overview");
  assert.ok(live.recentEvents.some((event) => event.type === "brand_admin_invited"));
  for (const row of [live.contests[0].leader, live.contests[0].bestRealPlayer]) {
    assert.deepEqual([row.name, row.rank, row.points], [me.name, 1, 12]);
  }
  const [review] = (await read("reviews")).reviews;
  assert.deepEqual([review.productId, review.text, review.earnedPoints], [products[0].id, text, true]);
  const { paid } = await read("contest/end", { id });
  const ended = await read("overview"), reports = await read("reports");
  for (const rows of [paid, ended.contests[0].winners, reports.winners[0].winners]) {
    assert.deepEqual(rows.map((w) => [w.name, w.rank, w.coins, w.note]), [[me.name, 1, 75, "Gift"]]);
  }
  assert.equal((await state(shopper, brand)).me.coins, me.coins + 75);
});

test("reviews: honest review notice, plain text display, reward label and safe CSV", () => {
  const page = fs.readFileSync(path.join(ROOT, "app/index.html"), "utf8");
  assert.match(page, /You get contest points for any honest review, good or bad\.<\/div>\s*<textarea\b/);
  const textarea = page.match(/<textarea\b[^>]*\bid="t-\$\{p\.id\}"[^>]*>/)[0];
  assert.match(textarea, /\bmaxlength="2000"/);
  const ids = textarea.match(/\baria-describedby="([^"]+)"/)[1].split(/\s+/);
  assert.ok(ids.some((id) => page.split(`id="${id}"`)[1]?.split("<")[0].includes("2,000 characters")),
    "the character limit is visible text associated with the review field");
  const panel = fs.readFileSync(path.join(ROOT, "app/admin.html"), "utf8");
  const esc = panel.match(/^const esc = .*$/m)[0];
  const render = panel.match(/^function renderReviews\([\s\S]*?^\}/m)[0];
  const csv = ["toCsv", "reviewsCsv"].map((f) => panel.match(new RegExp(`^function ${f}\\([\\s\\S]*?^\\}`, "m"))[0]).join("\n");
  const { renderReviews, reviewsCsv } = new Function(`${esc}\n${render}\n${csv}\nreturn { renderReviews, reviewsCsv };`)();
  const review = { id: "r1", productName: "<i>Product</i>", text: "<b>one & two</b>", createdAt: Date.now(), user: "private-reviewer-key" };
  for (const earnedPoints of [true, false]) {
    const html = renderReviews([{ ...review, earnedPoints }], "Asia/Kolkata");
    assert.ok(html.includes("&lt;b&gt;one &amp; two&lt;/b&gt;") && !html.includes(review.text));
    assert.ok(html.includes("&lt;i&gt;Product&lt;/i&gt;"));
    assert.equal(html.includes("Reviewer received contest points"), earnedPoints);
    assert.ok(!html.includes(review.user), "reviewer key must stay out of the rendered admin page");
    const out = reviewsCsv([{ ...review, earnedPoints, productName: "@item", text: '=1,"quoted"\nline' }]);
    assert.ok(out.includes(`"'@item","'=1,""quoted""\nline"`));
    assert.ok(out.endsWith(earnedPoints ? '"Yes"' : '"No"'));
    assert.ok(!out.includes(review.user), "reviewer key must stay out of the CSV");
  }
});
test("reviews: admin rules and player offers distinguish potential points from joined contest points", () => {
  const panel = fs.readFileSync(path.join(ROOT, "app/admin.html"), "utf8");
  const shop = fs.readFileSync(path.join(ROOT, "app/index.html"), "utf8");
  const helpers = (page) => [page.match(/^const esc = .*$/m)[0], page.match(/^const fmt = .*$/m)[0]].join("\n");
  const rules = new Function(helpers(panel) + "\n" + panel.match(/^const REVIEW_ACTIONS = [\s\S]*?^\}/m)[0] + "\nreturn reviewRules;")();
  const offer = new Function(helpers(shop) + "\n" + shop.match(/^function reviewOffer\([\s\S]*?^\}/m)[0] + "\nreturn reviewOffer;")();
  const first = { id: "one", status: "live", name: "Review <Club>", scoring: { review: 30, photo: 40, rating: 10 } };
  const second = { id: "two", status: "live", name: "Sprint", scoring: { review: 7, photo: 0, rating: 0 } };
  const ended = { ...first, id: "old", name: "Last year", status: "ended" };
  const list = [first, second];
  const html = rules([...list, ended], {});
  assert.match(html, /Review &lt;Club&gt;[\s\S]*\+30 pts[\s\S]*\+40 pts[\s\S]*\+10 pts/);
  assert.match(html, /Edit points/);
  assert.doesNotMatch(html, /Last year|<Club>/);
  assert.match(rules([ended], {}), /No live contests/);
  assert.doesNotMatch(rules([first], { pilotSafe: true }), /\+40 pts/);

  const me = { joined: {} };
  assert.match(offer("review", [], me), /0 pts.*No live contest/);
  assert.match(offer("review", list, null), /Sign in and join/);
  assert.match(offer("review", list, me), /0 pts.*Join before submitting.*Review &lt;Club&gt;.*\+30 pts/);
  me.joined.two = {};
  assert.match(offer("review", list, me), /\+7 pts.*Sprint/);
  assert.match(offer("photo", [second], me), /0 pts.*No live contest scores/);
  assert.match(offer("photo", list, me), /0 pts.*Join before submitting.*\+40 pts/);
  assert.match(offer("photo", list, me, false, true), /0 pts.*Contest limit reached/);
  me.joined.one = {};
  assert.match(offer("review", list, me), /\+37 pts.*Review &lt;Club&gt; \+30.*Sprint \+7/);
  assert.match(offer("photo", list, me), /\+40 pts/);
  assert.match(offer("rating", list, me), /\+10 pts/);
  assert.match(offer("rating", list, me, true), /0 pts.*paused/);
});

test("reviews: editing text, photo and rating points affects future actions only and leaves coins alone", async () => {
  const brand = "apple", who = bigCookies[18];
  const config = { name: "Review scoring", days: 7, scoring: { review: 30, photo: 40, rating: 10 }, quiz: { enabled: false } };
  const save = async (body) => assert.equal((await call("/api/admin/contest", body, admin, brand)).status, 200);
  await save(config);
  const { contests, products, me } = await state(who, brand);
  const id = contests.find((c) => c.name === config.name).id;
  const earn = async (productId, type) => {
    const r = await call("/api/action", { productId, type, stars: 4, text: "good ".repeat(30) }, who, brand);
    assert.equal(r.status, 200);
    return r.data.credited.map((c) => c.points);
  };
  assert.deepEqual(await earn(products[0].id, "review"), []);
  assert.equal((await call("/api/join", { contestId: id }, who, brand)).status, 200);
  for (const [key, value] of Object.entries(config.scoring)) assert.deepEqual(await earn(products[1].id, key), [value]);
  assert.equal((await state(who, brand)).me.joined[id].points, 80);
  await save({ ...config, id, scoring: { review: 7, photo: 0, rating: 6 } });
  assert.deepEqual(await earn(products[2].id, "review"), [7]);
  assert.deepEqual(await earn(products[2].id, "photo"), []);
  assert.deepEqual(await earn(products[2].id, "rating"), [6]);
  const after = await state(who, brand);
  assert.equal(after.me.joined[id].points, 93);
  assert.equal(after.me.coins, me.coins);
});
// ----- Dec 9 QA bug sheet: the rest -----
test("a player needs at least 1 point to get a rank or a prize (G-01)", async () => {
  const doer = await player("doer@test.local"), idle = await player("idle@test.local");
  const id = await launch(admin, "Zero Points Test"); // prizes for #1 and #2
  for (const c of [doer, idle]) assert.equal((await call("/api/join", { contestId: id }, c)).status, 200);
  const { products } = (await call("/api/state", null, doer)).data;
  await call("/api/action", { type: "rating", productId: products[0].id, stars: 4 }, doer);
  assert.equal((await me(idle)).joined[id].rank, null, "no rank at 0 points");
  assert.equal((await board(id, idle)).players, 2, "still counted as a player");
  const before = (await me(idle)).coins;
  assert.equal((await call("/api/admin/contest/end", { id }, admin)).status, 200);
  const w = (await call("/api/admin/reports", null, admin)).data.winners.find((c) => c.name === "Zero Points Test").winners;
  assert.equal(w.length, 1, "only the player with points is paid"); assert.equal(w[0].rank, 1);
  assert.equal((await me(idle)).coins, before, "0 points: no prize");
});
test("quiz answers must be one of the choices, or -1 for time's up (G-03)", async () => {
  const p = bigCookies[9];
  assert.equal((await call("/api/join", { contestId: quizId }, p)).status, 200);
  const s = (await call("/api/quiz/start", { contestId: quizId }, p)).data;
  for (const choice of [9, -2, 1.5, "a"]) assert.equal((await call("/api/quiz/answer", { quizId: s.quizId, index: 0, choice }, p)).status, 400, `choice ${choice}`);
  assert.equal((await call("/api/quiz/answer", { quizId: s.quizId, index: 0, choice: RIGHT(s.questions[0]) }, p)).data.correct, true);
});
test("an unknown brand in the address is 'League not found', never another brand (L-12)", async () => {
  for (const p of ["/b/no-such-brand", "/embed/no-such-brand"]) assert.equal((await fetch(BASE + p)).status, 404, p);
  const r = await call("/api/state", null, alice, "no-such-brand");
  assert.equal(r.status, 404); assert.match(r.data.error, /League not found/);
  assert.equal((await fetch(BASE + "/b/glowcart")).status, 200);
});
test("a connected store: no self-reported purchases or referrals; an old order never pays twice (G-02, G-04)", async () => {
  const shopper = await player("shopper@test.local");
  const st = (await call("/api/state", null, shopper, "apple")).data; // opens the Apple wallet
  const product = st.products[0].id;
  assert.equal(st.brand.storeConnected, false);
  const made = await call("/api/admin/api/key/new", { label: "Store" }, admin, "apple");
  assert.equal((await call("/api/state", null, shopper, "apple")).data.brand.storeConnected, true);
  for (const type of ["purchase", "referral"]) assert.equal((await call("/api/action", { type, productId: product }, shopper, "apple")).status, 400, type);
  assert.equal((await call("/api/action", { type: "rating", productId: product, stars: 5 }, shopper, "apple")).status, 200, "other actions still work");
  const order = { orderId: "OLD-1", email: "shopper@test.local", productId: product };
  assert.equal((await v1("POST", "/api/v1/brand/purchases", made.data.key, order)).data.duplicate, false);
  // The brand's list of recent orders has moved on (5,000 newer orders): the shopper's own wallet still remembers it.
  await stop();
  await editDb((db) => { db.brands.apple.api.orders = []; });
  await start();
  assert.equal((await v1("POST", "/api/v1/brand/purchases", made.data.key, order)).data.duplicate, true);
  const keyId = made.data.keys.find((k) => k.label === "Store" && !k.test).id;
  assert.equal((await call("/api/admin/api/key/revoke", { id: keyId }, admin, "apple")).status, 200);
});

// ----- Names never come from the email (Dec 9 QA, L-02) -----
test("new players get a 'Player 12345' name, never their email; old email-based names are hidden on boards", async () => {
  const fresh = await player("jane.doe.private@test.local");
  const m = await me(fresh);
  assert.match(m.name, /^Player \d{5}$/); assert.ok(!m.name.includes("jane"));
  // A player from before the fix, whose stored name is still the part of the email before the @.
  const old = await player("legacy.person@test.local");
  const id = await launch(admin, "Names Test");
  for (const c of [fresh, old]) assert.equal((await call("/api/join", { contestId: id }, c)).status, 200);
  const { products } = (await call("/api/state", null, old)).data;
  await call("/api/action", { type: "rating", productId: products[0].id, stars: 5 }, old);
  await stop();
  await editDb((db) => { Object.values(db.users).find((u) => u.email === "legacy.person@test.local").name = "legacy.person"; });
  await start();
  const board = async () => JSON.stringify((await call("/api/state", null, fresh)).data.contests.find((c) => c.id === id).leaderboard);
  assert.ok(!(await board()).includes("legacy"), "the old email-based name isn't on the board");
  assert.ok(!JSON.stringify((await call("/api/state", null, fresh)).data).includes("legacy"), "nor anywhere else another player sees");
  assert.match((await me(old)).name, /^Player \d{5}$/, "the player sees the same name, and can pick one");
  assert.equal((await call("/api/profile", { name: "Player 123" }, old)).status, 400, "Player + number names are the app's");
  assert.equal((await call("/api/profile", { name: "Legacy Pro" }, old)).status, 200);
  assert.ok((await board()).includes("Legacy Pro"));
});
// ----- Instant games (Dec 10): Spin Wheel and Scratch Card pay coins and coupons only, never contest points -----
const gamesOf = async (cookie, brand) => (await call("/api/state", null, cookie, brand)).data.games;
const pointsOf = (m) => Object.values(m.joined).reduce((s, j) => s + (j.points || 0), 0);
test("instant games: only Apple has them; a play takes the cost once and pays coins or a coupon, never points", async () => {
  const gamer = await player("gamer@test.local");
  assert.deepEqual((await gamesOf(gamer, "apple")).map((g) => [g.id, g.cost, g.daily, g.playsLeft]), [["spin", 5, 3, 3], ["scratch", 2, 3, 3]]);
  assert.deepEqual(await gamesOf(gamer, "glowcart"), [], "other brands have no games until /super adds them");
  assert.equal((await call("/api/games/play", { game: "spin" }, gamer, "glowcart")).status, 404);
  assert.equal((await call("/api/games/play", { game: "spin" }, null, "apple")).status, 401, "signed-in players only");
  const appleContest = (await call("/api/state", null, gamer, "apple")).data.contests.find((c) => c.status === "live" && c.entry.type === "free");
  assert.equal((await call("/api/join", { contestId: appleContest.id }, gamer, "apple")).status, 200);
  const before = (await call("/api/state", null, gamer, "apple")).data.me, glowBefore = (await call("/api/state", null, gamer, "glowcart")).data.me.coins;
  const odds = (await gamesOf(gamer, "apple"))[0].segments.reduce((s, x) => s + x.odds, 0);
  assert.ok(Math.abs(odds - 100) < 0.5, "players see the odds");
  let coins = before.coins;
  for (let i = 0; i < 3; i++) {
    const r = await call("/api/games/play", { game: "spin" }, gamer, "apple");
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(typeof r.data.index, "number");
    assert.ok(!("weight" in r.data.prize) && !("stock" in r.data.prize), "no settings leak to the player");
    coins += -5 + r.data.prize.coins;
    assert.equal(r.data.me.coins, coins, "the cost is taken once, the prize paid once");
    assert.equal(r.data.games.find((g) => g.id === "spin").playsLeft, 2 - i);
    if (r.data.prize.kind === "coupon") assert.ok(r.data.me.coupons.some((k) => k.code === r.data.prize.code && k.game === "spin"), "the coupon lands in My Coupons");
  }
  const fourth = await call("/api/games/play", { game: "spin" }, gamer, "apple");
  assert.equal(fourth.status, 400, "3 plays a day");
  assert.match(fourth.data.error, /No Spin Wheel plays left today/);
  const after = (await call("/api/state", null, gamer, "apple")).data.me;
  assert.equal(after.coins, coins);
  assert.equal(pointsOf(after), pointsOf(before), "games never pay contest points");
  assert.ok(!after.history.some((h) => h.what.startsWith("Prize")), "game wins aren't counted as contest prizes");
  assert.equal((await call("/api/state", null, gamer, "glowcart")).data.me.coins, glowBefore, "a play at Apple never touches the GlowCart wallet");
  // Scratch card has its own daily count.
  assert.equal((await call("/api/games/play", { game: "scratch" }, gamer, "apple")).status, 200);
  assert.equal((await call("/api/games/play", { game: "dice" }, gamer, "apple")).status, 404);
});

test("instant games: not enough coins, daily coin budget, and a brand's own code pool", async () => {
  const poor = await player("poor-gamer@test.local");
  const spinCfg = async () => structuredClone((await call("/api/admin/games", null, admin, "apple")).data.games.spin);
  const original = await spinCfg();
  const save = (config) => call("/api/admin/games", { game: "spin", config }, admin, "apple");
  try {
    // Budget 0: a coin prize would go over today's budget, so every play is "try again".
    const r1 = await save({ ...original, cost: 1, daily: 50, budget: 0, generous: true,
      segments: [{ label: "Try again", kind: "none", weight: 1 }, { label: "10 coins", kind: "coins", coins: 10, weight: 1000 }] });
    assert.equal(r1.status, 200, JSON.stringify(r1.data));
    assert.ok(r1.data.games.spin.avgPayout > 9);
    const start = (await call("/api/state", null, poor, "apple")).data.me.coins;
    for (let i = 0; i < 4; i++) assert.equal((await call("/api/games/play", { game: "spin" }, poor, "apple")).data.prize.kind, "none");
    assert.equal((await call("/api/state", null, poor, "apple")).data.me.coins, start - 4);
    // Too generous without the tick is refused.
    assert.match((await save({ ...original, segments: [{ label: "Try again", kind: "none", weight: 1 }, { label: "Big", kind: "coins", coins: 100, weight: 10 }] })).data.error, /On average/);
    // The brand's own codes: deduplicated, never shown back, handed out once each, then "try again".
    assert.equal((await call("/api/admin/codes", { name: "Test codes", codes: "AAA111\nBBB222\naaa111" }, alice, "apple")).status, 403, "admins only");
    const up = await call("/api/admin/codes", { name: "Test codes", codes: "AAA111\nBBB222\naaa111" }, admin, "apple");
    assert.equal(up.status, 200, JSON.stringify(up.data));
    assert.equal(up.data.added, 2);
    assert.deepEqual(up.data.pools.find((p) => p.id === "test-codes"), { id: "test-codes", name: "Test codes", total: 2, given: 0, left: 2, promised: 0, free: 2, inShop: false, waiting: 0 });
    assert.ok(!JSON.stringify(up.data).includes("AAA111"), "codes never leave the server");
    assert.equal((await save({ ...original, cost: 1, daily: 50, segments: [{ label: "Try again", kind: "none", weight: 1 }, { label: "Gift", kind: "coupon", coupon: "Store gift", pool: "nope", weight: 1000 }] })).status, 400, "unknown pool");
    assert.equal((await save({ ...original, cost: 1, daily: 50, segments: [{ label: "Try again", kind: "none", weight: 1 }, { label: "Gift", kind: "coupon", coupon: "Store gift", pool: "test-codes", weight: 1000 }] })).status, 200);
    const got = [];
    for (let i = 0; i < 20 && got.length < 2; i++) {
      const r = await call("/api/games/play", { game: "spin" }, poor, "apple");
      if (r.data.prize.kind === "coupon") got.push(r.data.prize.code);
    }
    assert.deepEqual(got.sort(), ["AAA111", "BBB222"], "each code once");
    for (let i = 0; i < 3; i++) assert.equal((await call("/api/games/play", { game: "spin" }, poor, "apple")).data.prize.kind, "none", "pool empty: try again");
    const mine = (await call("/api/state", null, poor, "apple")).data.me.coupons.filter((k) => k.game === "spin").map((k) => k.code).sort();
    assert.deepEqual(mine, ["AAA111", "BBB222"]);
    // Not enough coins.
    assert.equal((await save({ ...original, cost: 1000, daily: 50 })).status, 200);
    const broke = await call("/api/games/play", { game: "spin" }, poor, "apple");
    assert.equal(broke.status, 400);
    assert.match(broke.data.error, /more coins? to play/);
  } finally {
    assert.equal((await save(original)).status, 200);
  }
  const check = (await call("/api/super/overview", null, admin)).data.ledger;
  assert.deepEqual(check.mismatches, [], "every game coin went through the ledger");
});

test("game library: super admins add games to a brand; a brand admin sets up only their own brand's games", async () => {
  assert.equal((await call("/api/super/games", null, brandAdmin)).status, 403, "staff who aren't super admins can't open the library");
  const lib = (await call("/api/super/games", null, admin)).data;
  assert.deepEqual(lib.library.map((g) => g.id), ["spin", "scratch"]);
  assert.deepEqual(lib.brands.find((b) => b.id === "apple").games, { spin: "on", scratch: "on" });
  assert.deepEqual(lib.brands.find((b) => b.id === "nike").games, {});
  const GA = "game-admin@test.local";
  assert.equal((await call("/api/super/admins/invite", { email: GA, brandId: "nike" }, admin)).status, 200);
  const ga = await player(GA);
  assert.equal((await call("/api/admin/games", { game: "spin", config: {} }, ga, "nike")).status, 404, "not in Nike's library yet");
  assert.equal((await call("/api/admin/games", null, ga, "apple")).status, 403, "another brand's games");
  assert.equal((await call("/api/admin/games", { game: "spin", config: {} }, ga, "apple")).status, 403);
  assert.equal((await call("/api/admin/codes", { name: "x", codes: "ABC123" }, ga, "apple")).status, 403);
  const added = await call("/api/super/games", { brandId: "nike", game: "spin", add: true }, admin);
  assert.equal(added.data.brands.find((b) => b.id === "nike").games.spin, "off", "added switched off");
  assert.deepEqual(await gamesOf(ga, "nike"), [], "players don't see it until it's on");
  const cfg = (await call("/api/admin/games", null, ga, "nike")).data.games.spin;
  assert.equal((await call("/api/admin/games", { game: "spin", config: { ...cfg, on: true } }, ga, "nike")).status, 200);
  assert.deepEqual((await gamesOf(ga, "nike")).map((g) => g.id), ["spin"]);
  assert.equal((await call("/api/super/games", { brandId: "nike", game: "spin", add: false }, admin)).status, 200);
  assert.deepEqual(await gamesOf(ga, "nike"), [], "removed from the library: gone for players");
});
test("the one-time cleanup removes only the 7 named test accounts, with their sessions and winner rows (S-01)", async () => {
  const target = await player("player.a.1795402708427@test.example");
  const keep = await player("player.a.1795402708428@test.example"); // one digit off: stays
  const kPid = (await me(target), await me(keep)).pid;
  const tKey = await userKey("player.a.1795402708427@test.example"), kKey = await userKey("player.a.1795402708428@test.example");
  await stop();
  await editDb((db) => {
    db.version = 14; // as on the live database before this release
    delete db.brands.apple.games; // as before v16
    const c = db.contests[0]; c.winners = [...(c.winners || []), { user: tKey, name: "x", rank: 9 }, { user: kKey, name: "y", rank: 10 }];
  });
  await start();
  assert.equal(await me(target), null, "the removed account's session no longer signs in");
  assert.equal((await me(keep)).pid, kPid, "a similar email that isn't on the list stays");
  await stop();
  let after;
  await editDb((db) => { after = { target: !!db.users[tKey], keep: !!db.users[kKey], sessions: Object.values(db.sessions).filter((x) => x.user === tKey).length,
    winners: db.contests[0].winners.map((w) => w.user), version: db.version, appleGames: Object.keys(db.brands.apple.games || {}), glowGames: db.brands.glowcart.games }; });
  await start();
  assert.deepEqual([after.target, after.keep, after.sessions, after.version], [false, true, 0, 18]);
  assert.deepEqual([after.appleGames, after.glowGames], [["spin", "scratch"], undefined], "v16: only Apple gets the instant games");
  assert.ok(!after.winners.includes(tKey) && after.winners.includes(kKey));
});
test("client context on store sign-in: ids land on that brand's wallet only, stamp events, find purchases (Batch 3)", async () => {
  const key = (await call("/api/admin/api/key/new", {}, admin, "nike")).data.key;
  const testKey = (await call("/api/admin/api/key/new", { test: true }, admin, "nike")).data.key;
  const amazonKey = (await call("/api/admin/api/key/new", {}, admin, "amazon")).data.key;
  const tok = (k, body) => v1("POST", "/api/v1/brand/shoppers/token", k, body);
  const signIn = async (t) => (await call("/api/auth/verify", { token: new URL(t.data.url).searchParams.get("token") })).cookie;
  // Bad input: 400 with a clear message, nothing made.
  const email = "ctx-shopper@test.local";
  for (const bad of [{ externalId: "has space" }, { externalId: "x".repeat(81) }, { vendorId: "v/1" }, { adminId: { a: 1 } }, { metadata: [1] }, { metadata: "x" },
    { metadata: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, i])) }, { metadata: { "bad key": 1 } }, { metadata: { ["k".repeat(41)]: 1 } },
    { metadata: { a: "x".repeat(201) } }, { metadata: { a: { b: 1 } } }, { metadata: { a: null } }]) {
    const r = await tok(key, { email, ...bad });
    assert.equal(r.status, 400, JSON.stringify(bad)); assert.ok(r.data.error.length > 10, r.data.error);
  }
  const ctx = { externalId: "cust-1", vendorId: "v-9", adminId: "seller@shop.example", metadata: { tier: "gold", visits: 3, vip: true } };
  // A test key checks and answers, but changes nothing: its link signs no one in and stores no context.
  const dry = await tok(testKey, { email, ...ctx });
  assert.equal(dry.status, 200); assert.equal(dry.data.test, true); assert.equal(dry.data.playerId, null);
  assert.ok(!new URL(dry.data.url).searchParams.get("token"), "no sign-in token from a test key");
  assert.equal((await v1("POST", "/api/v1/brand/purchases", key, { orderId: "CTX-0", externalId: "cust-1", productId: (await state(null, "nike")).products[0].id })).data.player, false);
  // Live key: a new shopper, so no playerId yet. Sign-in opens the nike wallet with the context.
  const t1 = await tok(key, { email, ...ctx });
  assert.equal(t1.status, 200, JSON.stringify(t1.data)); assert.equal(t1.data.playerId, null, "no player at this brand yet");
  const shopper = await signIn(t1);
  const mine = await state(shopper, "nike");
  assert.ok(!JSON.stringify(mine).includes("cust-1") && !JSON.stringify(mine).includes("seller@shop.example"), "not even the shopper's own page shows the client's ids");
  assert.equal((await tok(key, { email })).data.playerId, mine.me.pid, "playerId once the shopper plays here");
  // Events at nike carry the context (and the player's current externalId); every other brand sees none of it.
  const feed = (await v1("GET", "/api/v1/brand/events?limit=500&types=player.registered", key)).data.events;
  const reg = feed.find((e) => e.player?.id === mine.me.pid);
  assert.ok(reg, "player.registered for the shopper");
  assert.deepEqual(reg.context, { ...ctx, metadata: ctx.metadata });
  assert.equal(reg.player.externalId, "cust-1");
  const others = feed.filter((e) => e.player?.id !== mine.me.pid);
  assert.ok(others.every((e) => e.context === null || e.context.externalId !== "cust-1"), "other players' events don't carry it");
  // A second nike player with their own id; a purchase by externalId credits only the right one.
  const other = await signIn(await tok(key, { email: "ctx-other@test.local", externalId: "cust-2" }));
  const id = (await call("/api/admin/contest", { name: "Ctx Purchases", days: 3, entry: { type: "free" }, prizes: [{ upTo: 1, coins: 10 }], scoring: { purchase: 7 }, quiz: { enabled: false } }, admin, "nike"));
  assert.equal(id.status, 200, JSON.stringify(id.data));
  const cid = (await state(admin, "nike")).contests.find((c) => c.name === "Ctx Purchases").id;
  for (const ck of [shopper, other]) assert.equal((await call("/api/join", { contestId: cid }, ck, "nike")).status, 200);
  const productId = (await state(null, "nike")).products[0].id;
  const p = await v1("POST", "/api/v1/brand/purchases", key, { orderId: "CTX-1", externalId: "cust-1", productId, amount: 5 });
  assert.equal(p.status, 200, JSON.stringify(p.data)); assert.equal(p.data.player, true);
  assert.deepEqual(p.data.credited, [{ contestId: cid, points: 7 }]);
  assert.equal((await state(shopper, "nike")).me.joined[cid].points, 7, "the right player got the points");
  assert.equal((await state(other, "nike")).me.joined[cid].points, 0, "the other player didn't");
  assert.equal((await v1("POST", "/api/v1/brand/purchases", key, { orderId: "CTX-2", externalId: "bad id", productId })).status, 400);
  assert.equal((await v1("POST", "/api/v1/brand/purchases", key, { orderId: "CTX-3", externalId: "nobody", productId })).data.player, false);
  const purchased = (await v1("GET", `/api/v1/brand/events?limit=500&types=purchase.recorded`, key)).data.events.find((e) => e.data.orderId === "CTX-1");
  assert.equal(purchased.context.vendorId, "v-9", "the purchase event is stamped with the vendor");
  // Another brand: the id finds no one, and its feed, stats and the shopper's page there show none of the context.
  const amazonProduct = (await state(null, "amazon")).products[0].id;
  assert.equal((await v1("POST", "/api/v1/brand/purchases", amazonKey, { orderId: "CTX-A", externalId: "cust-1", productId: amazonProduct })).data.player, false);
  const amazonFeed = JSON.stringify((await v1("GET", "/api/v1/brand/events?limit=500", amazonKey)).data);
  for (const s of ["cust-1", "v-9", "seller@shop.example", "gold"]) assert.ok(!amazonFeed.includes(s), `amazon's events never show ${s}`);
  const amazonToken = await tok(amazonKey, { email });
  assert.equal(amazonToken.data.playerId, null, "amazon can't tell the shopper plays at nike");
  // The same id at another brand is that brand's own business (no clash across brands).
  assert.equal((await tok(amazonKey, { email: "ctx-amazon@test.local", externalId: "cust-1" })).status, 200);
  // Nowhere else: other players' pages, leaderboards, the brand admin and /super.
  const seen = JSON.stringify([await state(alice, "nike"), (await call("/api/admin/overview", null, admin, "nike")).data,
    (await call("/api/super/overview", null, admin)).data, (await call("/api/super/brand?id=nike", null, admin)).data]);
  for (const s of ["cust-1", "v-9", "seller@shop.example"]) assert.ok(!seen.includes(s), `${s} isn't shown outside the brand's API`);
  // One id per player at a brand: another email can't take it.
  assert.equal((await tok(key, { email: "ctx-thief@test.local", externalId: "cust-1" })).status, 409);
  assert.equal((await tok(key, { email, externalId: "cust-1" })).status, 200, "the owner can sign in with it again");
  // A later sign-in replaces the fields it sends and keeps the rest; old events keep the vendor they had.
  await signIn(await tok(key, { email, externalId: "cust-1", vendorId: "v-10" }));
  await call("/api/checkin", {}, shopper, "nike");
  const all = (await v1("GET", "/api/v1/brand/events?limit=500", key)).data.events.filter((e) => e.player?.id === mine.me.pid);
  assert.equal(all.find((e) => e.type === "player.registered").context.vendorId, "v-9", "old events keep their vendor");
  assert.equal(all.at(-1).context.vendorId, "v-10", JSON.stringify(all.at(-1)));
  assert.deepEqual(all.at(-1).context.metadata, ctx.metadata, "the new sign-in sent no metadata, so the stored metadata stays");
  assert.equal(all.at(-1).context.adminId, "seller@shop.example", "and so does the adminId");
  // Review fix: a sign-in without an externalId never erases it, so purchases by the client's id still find the player.
  await signIn(await tok(key, { email, vendorId: "v-2" }));
  const byId = await v1("POST", "/api/v1/brand/purchases", key, { orderId: "CTX-K1", externalId: "cust-1", productId });
  assert.equal(byId.data.player, true, "externalId kept after a vendorId-only sign-in");
  assert.deepEqual(byId.data.credited, [{ contestId: cid, points: 7 }]);
  const latest = (await v1("GET", "/api/v1/brand/events?limit=500&types=purchase.recorded", key)).data.events.find((e) => e.data.orderId === "CTX-K1");
  assert.equal(latest.context.vendorId, "v-2"); assert.equal(latest.context.externalId, "cust-1");
  // metadata: {} clears the stored metadata (and keeps the ids).
  await signIn(await tok(key, { email, metadata: {} }));
  await v1("POST", "/api/v1/brand/purchases", key, { orderId: "CTX-K2", externalId: "cust-1", productId });
  const cleared = (await v1("GET", "/api/v1/brand/events?limit=500&types=purchase.recorded", key)).data.events.find((e) => e.data.orderId === "CTX-K2");
  assert.deepEqual(cleared.context, { externalId: "cust-1", vendorId: "v-2", adminId: "seller@shop.example", metadata: {} });
  // Review fix: an externalId another player took between token and sign-in is dropped, and this player keeps their old one.
  const race = await tok(key, { email, externalId: "cust-race", vendorId: "v-3" });
  assert.equal(race.status, 200);
  await signIn(await tok(key, { email: "ctx-racer@test.local", externalId: "cust-race" }));
  await signIn(race);
  assert.equal((await v1("POST", "/api/v1/brand/purchases", key, { orderId: "CTX-K3", externalId: "cust-1", productId })).data.player, true, "old externalId kept after a conflict");
  const raced = (await v1("GET", "/api/v1/brand/events?limit=500&types=purchase.recorded", key)).data.events.find((e) => e.data.orderId === "CTX-K3");
  assert.equal(raced.context.vendorId, "v-3", "the rest of the context is still applied");
  assert.equal(raced.player.id, mine.me.pid);
  // A test key never changes the stored context.
  assert.equal((await tok(testKey, { email, externalId: "cust-test" })).data.playerId, mine.me.pid);
  assert.equal((await v1("POST", "/api/v1/brand/purchases", key, { orderId: "CTX-4", externalId: "cust-test", productId })).data.player, false);
  assert.equal((await v1("POST", "/api/v1/brand/purchases", key, { orderId: "CTX-5", externalId: "cust-1", productId })).data.player, true);
});
// Developer guide review fixes: the guide describes these exactly, so pin them.
test("client API as documented: one purchase identifier with no fallback, non-League couponCode is a 404 that records nothing, admins of any brand can't be signed in", async () => {
  const key = (await call("/api/admin/api/key/new", {}, admin, "bonobos")).data.key;
  const productId = (await state(null, "bonobos")).products[0].id;
  const email = "nofallback@test.local";
  const t = await v1("POST", "/api/v1/brand/shoppers/token", key, { email, externalId: "nf-1" });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  await call("/api/auth/verify", { token: new URL(t.data.url).searchParams.get("token") });
  // Only the first identifier present is used: an unknown externalId never falls back to a matching email.
  assert.equal((await v1("POST", "/api/v1/brand/purchases", key, { orderId: "NF-1", productId, externalId: "nf-unknown", email })).data.player, false);
  assert.equal((await v1("POST", "/api/v1/brand/purchases", key, { orderId: "NF-2", productId, email })).data.player, true, "email alone finds the shopper");
  assert.equal((await v1("POST", "/api/v1/brand/purchases", key, { orderId: "NF-3", productId, externalId: "nf-1", email: "someone-else@test.local" })).data.player, true, "externalId wins over email");
  // couponCode that isn't one of this brand's League coupons: 404, and the order line isn't recorded.
  const before = (await v1("GET", "/api/v1/brand/stats", key)).data.purchases;
  for (const couponCode of ["SAVE10", "CRX-000000"]) {
    const r = await v1("POST", "/api/v1/brand/purchases", key, { orderId: "NF-C", productId, email, amount: 10, couponCode });
    assert.equal(r.status, 404, couponCode); assert.match(r.data.error, /couponCode/);
  }
  assert.equal((await v1("POST", "/api/v1/brand/purchases", key, { orderId: "NF-C", productId, email, amount: 10 })).data.duplicate, false, "the refused line was never recorded");
  assert.equal((await v1("GET", "/api/v1/brand/stats", key)).data.purchases, before + 1);
  // Sign-in refuses Credexon staff and brand admins of any brand, not only this one's.
  assert.equal((await call("/api/super/admins/invite", { email: "other-brand-admin@test.local", brandId: "reformation", sendEmail: false }, admin)).status, 200);
  assert.equal((await v1("POST", "/api/v1/brand/shoppers/token", key, { email: "other-brand-admin@test.local" })).status, 403, "another brand's admin");
  assert.equal((await v1("POST", "/api/v1/brand/shoppers/token", key, { email: ADMIN })).status, 403, "staff");
  // The guide says all of this, and no longer calls the events feed a complete record.
  const html = await (await fetch(BASE + "/developers")).text();
  assert.match(html, /There is no fallback/);
  assert.match(html, /brand admin accounts \(of any brand/);
  assert.match(html, /makes the whole call answer <b>404<\/b>/);
  assert.match(html, /id="level2-alone"/);
  assert.doesNotMatch(html, /complete record|still has every event|each one adds to the one before|doesn't need Level 1/);
  const spec = await (await fetch(BASE + "/openapi.json")).json();
  assert.match(spec.paths["/brand/purchases"].post.description, /no fallback/);
  assert.match(spec.paths["/brand/purchases"].post.requestBody.content["application/json"].schema.properties.couponCode.description, /404/);
});
// ---------- Shopper API (integration review follow-up): store sign-out, context updates and player lookup, this brand's players only ----------
test("shopper API: store sign-out ends only this brand's store sessions; context updates and lookups reach only this brand's players", async () => {
  const mk = async (name) => { const r = await call("/api/super/brand/new", { name }, admin); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data.id; };
  const A = await mk("Shopper Api A"), Bb = await mk("Shopper Api B");
  const keyA = (await call("/api/admin/api/key/new", {}, admin, A)).data.key;
  const testA = (await call("/api/admin/api/key/new", { test: true }, admin, A)).data.key;
  const keyB = (await call("/api/admin/api/key/new", {}, admin, Bb)).data.key;
  const tok = (k, body) => v1("POST", "/api/v1/brand/shoppers/token", k, body);
  const tokenOf = (t) => { assert.equal(t.status, 200, JSON.stringify(t.data)); return new URL(t.data.url).searchParams.get("token"); };
  const signIn = async (k, body) => (await call("/api/auth/verify", { token: tokenOf(await tok(k, body)) })).cookie;
  const signedIn = async (ck) => Boolean((await state(ck)).me);
  const look = (k, qs) => v1("GET", `/api/v1/brand/players?${new URLSearchParams(qs)}`, k);
  const signOut = (k, body) => v1("POST", "/api/v1/brand/shoppers/signout", k, body);
  const setCtx = (k, body) => v1("POST", "/api/v1/brand/shoppers/context", k, body);
  const email = "shopper-api@test.local";
  const own = await player(email); // the shopper's own sign-in (not from a store)
  const atA = await signIn(keyA, { email, externalId: "sa-1", vendorId: "v-a", metadata: { tier: "gold" } });
  const atA2 = await signIn(keyA, { email }); // a second device
  const atB = await signIn(keyB, { email, externalId: "sb-1" });
  const onlyA = await signIn(keyA, { email: "shopper-api-only-a@test.local", externalId: "oa-1" });
  for (const ck of [atA, atB, onlyA]) await pass(ck);
  // The shown name (publicName). A name the shopper picked is shown, even their email's first part (B1-9); a stored
  // email-based name they never picked stays hidden (checked in "names (B1-8, B1-9)").
  assert.equal((await call("/api/profile", { name: "shopper-api" }, own)).status, 200);
  const meA = (await state(atA)).me, pidA = meA.pid;
  assert.equal(meA.name, "shopper-api");

  // ---- Lookup: by playerId, externalId or email; the same object events carry, with the full context ----
  const wantA = { id: pidA, email, name: meA.name, marketingConsent: false, externalId: "sa-1", vendorId: "v-a", adminId: null, metadata: { tier: "gold" } };
  for (const qs of [{ playerId: pidA }, { externalId: "sa-1" }, { email: "Shopper-API@test.local" }]) {
    const r = await look(keyA, qs);
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.deepEqual(r.data, wantA, JSON.stringify(qs));
  }
  assert.deepEqual((await look(testA, { externalId: "sa-1" })).data, wantA, "test keys can read");
  for (const qs of [{}, { externalId: "bad id" }, { email: "not-an-email" }]) assert.equal((await look(keyA, qs)).status, 400, JSON.stringify(qs));
  assert.equal((await look(keyA, { externalId: "nobody" })).status, 404);
  assert.equal((await look(keyA, { email: "nobody-anywhere@test.local" })).status, 404);
  assert.equal((await look(keyA, { externalId: "nobody", email })).status, 404, "first identifier only, no fallback");
  // Brand B: never A's player, A's ids or A's context.
  assert.equal((await look(keyB, { playerId: pidA })).status, 404);
  assert.equal((await look(keyB, { externalId: "sa-1" })).status, 404);
  assert.equal((await look(keyB, { email: "shopper-api-only-a@test.local" })).status, 404, "plays only at A: unknown to B");
  const atBView = (await look(keyB, { email })).data;
  assert.deepEqual({ ...atBView, id: undefined }, { id: undefined, email, name: meA.name, marketingConsent: false, externalId: "sb-1", vendorId: null, adminId: null, metadata: {} });
  assert.notEqual(atBView.id, pidA, "player ids differ per brand");

  // ---- Context update: same checks and merge as sign-in ----
  for (const bad of [{ playerId: pidA, externalId: "has space" }, { playerId: pidA, vendorId: "v/1" }, { playerId: pidA, metadata: [1] }, { playerId: pidA, metadata: { a: { b: 1 } } },
    { vendorId: "v-x" }, { playerId: pidA }, { externalId: "sa-1" }, { email: "not-an-email", vendorId: "v-x" }]) {
    const r = await setCtx(keyA, bad);
    assert.equal(r.status, 400, JSON.stringify(bad)); assert.ok(r.data.error.length > 10, r.data.error);
  }
  const dry = await setCtx(testA, { playerId: pidA, vendorId: "v-test", metadata: {} });
  assert.equal(dry.status, 200, JSON.stringify(dry.data)); assert.equal(dry.data.test, true);
  assert.deepEqual(dry.data.player, { ...wantA, vendorId: "v-test", metadata: {} }, "a test key answers what would be stored");
  assert.deepEqual((await look(keyA, { playerId: pidA })).data, wantA, "and changes nothing");
  // Named by externalId alone: it isn't changed; other fields merge, the rest are kept.
  const up = await setCtx(keyA, { externalId: "sa-1", adminId: "seller-9" });
  assert.equal(up.status, 200, JSON.stringify(up.data)); assert.deepEqual(up.data, { ok: true, player: { ...wantA, adminId: "seller-9" } });
  // Named by email: a new externalId replaces the old one (index kept right), metadata {} clears.
  assert.equal((await setCtx(keyA, { email, externalId: "sa-2", metadata: {} })).status, 200);
  const now = { ...wantA, externalId: "sa-2", adminId: "seller-9", metadata: {} };
  assert.deepEqual((await look(keyA, { externalId: "sa-2" })).data, now);
  assert.equal((await look(keyA, { externalId: "sa-1" })).status, 404, "the old id no longer finds them");
  // One externalId per player at a brand: 409, as on sign-in. The freed id can be taken.
  assert.equal((await setCtx(keyA, { playerId: pidA, externalId: "oa-1" })).status, 409);
  assert.equal((await tok(keyA, { email: "shopper-api-taker@test.local", externalId: "sa-2" })).status, 409, "sign-in sees the moved id");
  assert.equal((await setCtx(keyA, { email: "shopper-api-only-a@test.local", externalId: "sa-1" })).status, 200);
  assert.equal((await look(keyA, { externalId: "sa-1" })).data.email, "shopper-api-only-a@test.local");
  // Brand B can't update A's player, by A's playerId, A's externalId, or the email of someone who plays only at A.
  for (const body of [{ playerId: pidA, vendorId: "evil" }, { externalId: "sa-2", vendorId: "evil" }, { email: "shopper-api-only-a@test.local", vendorId: "evil" }]) {
    const r = await setCtx(keyB, body);
    assert.equal(r.status, 404, JSON.stringify(body)); assert.doesNotMatch(JSON.stringify(r.data), /sa-2|seller-9|only-a/);
  }
  // B updates its own view of the same shopper only.
  assert.equal((await setCtx(keyB, { email, vendorId: "v-b" })).data.player.vendorId, "v-b");
  assert.deepEqual((await look(keyA, { playerId: pidA })).data, now, "A's context is untouched by B");

  // ---- Events carry the same player object (full context, shown name); B's feed has none of A's ids ----
  const evA = (await v1("GET", "/api/v1/brand/events?limit=500", keyA)).data.events.filter((e) => e.player?.id === pidA);
  assert.ok(evA.length, "the shopper has events at A");
  for (const e of evA) assert.deepEqual(e.player, now, e.type);
  const feedB = JSON.stringify((await v1("GET", "/api/v1/brand/events?limit=500", keyB)).data);
  for (const s of ["sa-1", "sa-2", "v-a", "seller-9", "oa-1", pidA]) assert.ok(!feedB.includes(s), `B's events never show ${s}`);
  // (The shopper's own pick "shopper-api" is their shown name, so B's events may show it: B1-9.)

  // ---- Sign-out ----
  for (const ck of [atA, atA2, atB, own, onlyA]) assert.ok(await signedIn(ck));
  assert.equal((await signOut(keyA, {})).status, 400);
  const pending = tokenOf(await tok(keyA, { email })); // an unused link of A's
  const pendingB = tokenOf(await tok(keyB, { email })); // and one of B's
  assert.deepEqual((await signOut(testA, { email })).data, { ok: true, sessionsEnded: 2, linksCancelled: 1, test: true }, "a test key counts");
  for (const ck of [atA, atA2]) assert.ok(await signedIn(ck), "and changes nothing");
  // B can't sign out A's player: by A's playerId or externalId B knows no one (same answer as a player with no sessions).
  for (const body of [{ playerId: pidA }, { externalId: "sa-2" }, { email: "shopper-api-only-a@test.local" }, { email: "nobody-anywhere@test.local" }, { externalId: "nobody" }, { playerId: "plr_0000000000000000" }])
    assert.deepEqual((await signOut(keyB, body)).data, { ok: true, sessionsEnded: 0, linksCancelled: 0 }, JSON.stringify(body));
  for (const ck of [atA, atA2, onlyA]) assert.ok(await signedIn(ck), "B's calls leave A's sessions alone");
  // A signs the shopper out: both of A's store sessions and A's unused link; B's store session, B's link and the
  // shopper's own sign-in stay.
  assert.deepEqual((await signOut(keyA, { externalId: "sa-2" })).data, { ok: true, sessionsEnded: 2, linksCancelled: 1 });
  for (const ck of [atA, atA2]) assert.equal(await signedIn(ck), false);
  assert.ok(await signedIn(atB), "B's store session is untouched"); assert.ok(await signedIn(own), "the shopper's own sign-in is untouched");
  assert.ok(await signedIn(onlyA), "A's other players are untouched");
  assert.equal((await call("/api/auth/verify", { token: pending })).status, 400, "A's unused link no longer signs in");
  assert.deepEqual((await signOut(keyA, { playerId: pidA })).data, { ok: true, sessionsEnded: 0, linksCancelled: 0 }, "again: nothing left");
  // B signs out its own session (by email), and its link.
  assert.deepEqual((await signOut(keyB, { email })).data, { ok: true, sessionsEnded: 1, linksCancelled: 1 });
  assert.equal(await signedIn(atB), false); assert.ok(await signedIn(own));
  assert.equal((await call("/api/auth/verify", { token: pendingB })).status, 400);
  // Signed out of the store, the shopper is still a player: the lookup and context are kept.
  assert.deepEqual((await look(keyA, { playerId: pidA })).data, now);

  // ---- Sign-out before the wallet opens: "Sign me in" tapped, the League page never loaded (no /api/state) ----
  const early = "shopper-api-early@test.local";
  const earlyCk = await signIn(keyA, { email: early }); // no context, so verify opens no wallet
  assert.equal((await look(keyA, { email: early })).status, 404, "not yet a player of A");
  assert.deepEqual((await signOut(keyB, { email: early })).data, { ok: true, sessionsEnded: 0, linksCancelled: 0 }, "B can't end A's session");
  assert.deepEqual((await signOut(testA, { email: early })).data, { ok: true, sessionsEnded: 1, linksCancelled: 0, test: true });
  assert.deepEqual((await signOut(keyA, { email: early })).data, { ok: true, sessionsEnded: 1, linksCancelled: 0 });
  assert.equal(await signedIn(earlyCk), false, "the store session locked to A is gone");
});
test("client API: catalog ids longer than 40 characters are refused, naming the product, never cut", async () => {
  const key = (await call("/api/admin/api/key/new", { test: true }, admin, "shopper-api-a")).data.key;
  const long = "x".repeat(41);
  const r = await v1("PUT", "/api/v1/brand/catalog", key, { products: [{ id: "ok-1", name: "Fine", price: 1 }, { id: long, name: "Long Sku Jacket", price: 2 }] });
  assert.equal(r.status, 400); assert.match(r.data.error, /products\[1\] \(Long Sku Jacket\): id is 41 characters; at most 40/);
  assert.match((await v1("PUT", "/api/v1/brand/catalog", key, { products: [{ id: "a b", name: "Spaced", price: 1 }] })).data.error, /products\[0\] \(Spaced\): id may have/);
  assert.match((await v1("PUT", "/api/v1/brand/catalog", key, { products: [{ name: "No Id", price: 1 }] })).data.error, /No Id\): id is missing/);
  assert.equal((await v1("PUT", "/api/v1/brand/catalog", key, { products: [null] })).status, 400, "not a 500");
  assert.match((await v1("PUT", "/api/v1/brand/catalog", key, { products: [{ id: "d", name: "One", price: 1 }, { id: "d", name: "Two", price: 1 }] })).data.error, /\(Two\): id d is repeated/);
  const ok = await v1("PUT", "/api/v1/brand/catalog", key, { products: [{ id: "x".repeat(40), name: "Exactly 40", price: 1 }] });
  assert.equal(ok.status, 200, JSON.stringify(ok.data)); assert.equal(ok.data.test, true);
});
// ---------- Backend starter kit (Batch 6): Postman collection and the Node / Python clients ----------
test("starter kit: /postman.json has one request per /api/v1 endpoint in /openapi.json and is current", async () => {
  const spec = await (await fetch(BASE + "/openapi.json")).json();
  const res = await fetch(BASE + "/postman.json");
  assert.equal(res.status, 200); assert.match(res.headers.get("content-type"), /application\/json/);
  const pm = await res.json();
  assert.match(pm.info.schema, /collection\/v2\.1\.0/);
  assert.deepEqual(pm.auth, { type: "bearer", bearer: [{ key: "token", value: "{{apiKey}}", type: "string" }] });
  assert.deepEqual(pm.variable.map((v) => v.key).sort(), ["apiKey", "baseUrl"]);
  assert.ok(!/crx_(?!test_paste)[\w-]{20,}/.test(JSON.stringify(pm)), "no real key in the collection");
  const want = Object.entries(spec.paths).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} /api/v1${p}`)).sort();
  const got = pm.item.map((i) => `${i.request.method} /${i.request.url.path.join("/")}`).sort();
  assert.deepEqual(got, want, "one item per endpoint");
  assert.ok(pm.item.every((i) => i.request.url.raw.startsWith("{{baseUrl}}/api/v1/")));
  const bodyOf = (p) => JSON.parse(pm.item.find((i) => i.request.url.path.join("/") === `api/v1${p}`).request.body.raw);
  const tok = bodyOf("/brand/shoppers/token");
  for (const k of ["email", "externalId", "vendorId", "adminId", "metadata"]) assert.ok(k in tok, `shoppers/token example has ${k}`);
  assert.ok("externalId" in bodyOf("/brand/purchases"), "purchases example has externalId");
  // The committed files match the generator (it writes both from one spec).
  const check = spawnSync(process.execPath, ["scripts/make-openapi.mjs", "--check"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(check.status, 0, check.stdout + check.stderr);
});
test("starter kit: /sdk files are served as downloads", async () => {
  for (const [file, type, text] of [["credexon.mjs", /^text\/javascript/, "export class CredexonClient"], ["credexon.py", /^text\/x-python/, "class CredexonClient"],
    ["credexon.d.ts", /^application\/typescript/, "export declare class CredexonClient"], ["embed.d.ts", /^application\/typescript/, "interface CredexonLeagueApi"]]) {
    const res = await fetch(`${BASE}/sdk/${file}`);
    assert.equal(res.status, 200, file);
    assert.match(res.headers.get("content-type"), type);
    // credexon.d.ts downloads as credexon.d.mts: TypeScript looks only for that name next to credexon.mjs.
    assert.equal(res.headers.get("content-disposition"), `attachment; filename="${file === "credexon.d.ts" ? "credexon.d.mts" : file}"`);
    assert.ok((await res.text()).includes(text), file);
  }
  assert.equal((await fetch(`${BASE}/sdk/nope.py`)).status, 404);
});
test("purchases: an externalId set by POST /brand/shoppers/context matches, with no sign-in link ever carrying it", async () => {
  const B = (await call("/api/super/brand/new", { name: "Context Purchase" }, admin)).data.id;
  const key = (await call("/api/admin/api/key/new", {}, admin, B)).data.key;
  assert.equal((await v1("PUT", "/api/v1/brand/catalog", key, { products: [{ id: "cp-1", name: "Mug", price: 12 }] })).status, 200);
  const email = "context-purchase@test.local";
  const ck = await player(email);
  await pass(ck, B);
  assert.ok((await state(ck, B)).me, "own sign-in opens a wallet at this brand (no externalId)");
  const buy = (orderId, who) => v1("POST", "/api/v1/brand/purchases", key, { orderId, productId: "cp-1", ...who });
  assert.equal((await buy("CP-0", { externalId: "cp-ext-1" })).data.player, false, "unknown externalId before it is set");
  const set = await v1("POST", "/api/v1/brand/shoppers/context", key, { email, externalId: "cp-ext-1" });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  const p = await buy("CP-1", { externalId: "cp-ext-1" });
  assert.equal(p.status, 200, JSON.stringify(p.data)); assert.equal(p.data.player, true, "matched by the context-set externalId");
});
// ---------- Developer guide (Batch 1): integration levels, SSO, embed reference, marketplaces ----------
test("developer guide: /developers serves every section, its links resolve, and every endpoint says its level", async () => {
  const res = await fetch(BASE + "/developers");
  assert.equal(res.status, 200); assert.match(res.headers.get("content-type"), /text\/html/);
  const html = await res.text();
  const ids = new Set([...html.matchAll(/<[a-z0-9]+[^>]* id="([^"]+)"/g)].map((m) => m[1]));
  for (const id of ["levels", "level-matrix", "level1-why", "quickstart", "sso", "signin", "play-url-endpoint", "provider", "embed", "embed-options", "embed-js", "embed-spa", "embed-events", "embed-sites", "embed-play", "marketplaces", "isolation", "starter-kit", "checklist", "limits"])
    assert.ok(ids.has(id), `section #${id}`);
  for (const [, href] of html.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.has(href), `link #${href} has a target`);
  // Every client API endpoint is in the level table, marked Required or Optional.
  const spec = await (await fetch(BASE + "/openapi.json")).json();
  const matrix = html.slice(html.indexOf('id="level-matrix"'), html.indexOf('id="level1-why"'));
  for (const [p, ops] of Object.entries(spec.paths)) {
    assert.ok(matrix.includes(`>${p}</a>`), `level table lists ${p}`);
    for (const [m, op] of Object.entries(ops)) assert.match(op.description || "", /Level [0-3]|Optional at every level/, `${m.toUpperCase()} ${p} description names its level`);
  }
  assert.match(matrix, /Required/); assert.match(matrix, /Optional/);
  // The new fields are documented in the spec.
  const tokenOk = spec.paths["/brand/shoppers/token"].post.responses[200].content["application/json"].schema.properties;
  assert.ok(tokenOk.playerId, "shoppers/token answers playerId");
  assert.ok(spec.paths["/brand/purchases"].post.requestBody.content["application/json"].schema.properties.externalId, "purchases take externalId");
  assert.ok(spec.components.schemas.Event.properties.context && spec.components.schemas.Event.properties.brandExternalId, "events carry context and brandExternalId");
  assert.ok(spec.components.schemas.Brand.properties.externalId, "GET /brand has externalId");
  // Every embed option and widget event embed.js knows is documented.
  const js = fs.readFileSync(path.join(ROOT, "app/embed.js"), "utf8");
  for (const [, opt, attr] of js.match(/var ATTRS = \{([^}]+)\}/)[1].matchAll(/(\w+): "(data-[\w-]+)"/g)) {
    assert.ok(html.includes(`<code>${attr}</code>`), `attribute ${attr}`);
    assert.ok(html.includes(`<code>${opt}</code>`), `mount() option ${opt}`);
  }
  for (const ev of ["ready", "view", "play_click", "play_open", "play_close"]) assert.ok(html.includes(`<td><code>${ev}</code></td>`), `widget event ${ev}`);
  assert.ok(!/<td><code>(height|play_request)<\/code><\/td>/.test(html), "internal messages aren't listed as events");
  // No sign-in link may be put in a page that is cached: the guide must not tell anyone to render one per request.
  assert.doesNotMatch(html, /Render it into the page per request/);
});
test("starter kit: the Node client's verifyWebhook agrees with the server's signatures", async () => {
  const sdk = await import("../app/sdk/credexon.mjs");
  const secret = "whsec_test_secret_for_the_sdk", body = JSON.stringify({ id: "evt_1", type: "prize.won", data: { note: "Café ☕" } });
  const header = brandApiLib.signWebhook(secret, body);
  assert.equal(sdk.verifyWebhook(secret, body, header), true);
  assert.equal(sdk.verifyWebhook(secret, Buffer.from(body), header), true, "a raw Buffer body works too");
  assert.equal(sdk.signWebhook(secret, body, 1765300000), brandApiLib.signWebhook(secret, body, 1765300000), "same signature as the server");
  assert.equal(brandApiLib.verifyWebhook(secret, body, sdk.signWebhook(secret, body)), true);
  assert.equal(sdk.verifyWebhook(secret, body + " ", header), false, "changed body");
  assert.equal(sdk.verifyWebhook("whsec_other", body, header), false, "wrong secret");
  assert.equal(sdk.verifyWebhook(secret, body, brandApiLib.signWebhook(secret, body, Math.floor(Date.now() / 1000) - 301)), false, "too old");
  assert.equal(sdk.verifyWebhook(secret, body, brandApiLib.signWebhook(secret, body, Math.floor(Date.now() / 1000) - 600), 900), true, "tolerance is adjustable");
  for (const bad of [undefined, "", "t=1,v1=abc", header + "\n", header.toUpperCase()]) assert.equal(sdk.verifyWebhook(secret, body, bad), false, String(bad));
});
test("starter kit: Node client round trip with a test key changes nothing", async () => {
  const { CredexonClient, CredexonError } = await import("../app/sdk/credexon.mjs");
  assert.throws(() => new CredexonClient({ apiKey: "sk_wrong" }), /crx_/);
  const testKey = (await call("/api/admin/api/key/new", { test: true, label: "SDK test" }, admin, "glowcart")).data.key;
  assert.match(testKey, /^crx_test_/);
  const client = new CredexonClient({ apiKey: testKey, baseUrl: BASE + "/api/v1/" }); // a trailing /api/v1 is fine
  assert.ok(!JSON.stringify(client).includes(testKey), "the key is kept out of JSON and logs");
  const brand = await client.brand();
  assert.equal(brand.id, "glowcart");
  const before = await client.stats();
  const productId = brand.products[0].id;
  const bought = await client.reportPurchase({ orderId: "SDK-TEST-1", productId, email: "alice@test.local", amount: 12.5 });
  assert.equal(bought.ok, true); assert.equal(bought.test, true); assert.equal(bought.duplicate, false);
  assert.equal((await client.reportPurchase({ orderId: "SDK-TEST-1", productId, email: "alice@test.local" })).duplicate, false, "the test call stored no order");
  assert.deepEqual(await client.stats(), before, "a test key changes nothing");
  const link = await client.shopperLink({ email: "sdk-shopper@test.local", externalId: "sdk-1", metadata: { tier: "gold" } });
  assert.equal(link.test, true); assert.equal(link.playerId, null);
  assert.ok(Array.isArray((await client.contests()).contests));
  const err = await client.getCoupon("CRX-NOPE00").catch((e) => e);
  assert.ok(err instanceof CredexonError); assert.equal(err.status, 404); assert.match(err.message, /Coupon not found/);
  assert.ok(!err.message.includes(testKey));
});
test("starter kit: Node client retries 429/503 with Retry-After, not other errors, and times out", async () => {
  const { CredexonClient } = await import("../app/sdk/credexon.mjs");
  const http = await import("node:http");
  const script = [];
  let hits = 0, auth = "";
  const srv = http.createServer((req, res) => {
    hits++; auth = req.headers.authorization;
    const [status, headers = {}] = script.shift() || [200];
    if (status === "hang") return; // never answers
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(status === 200 ? { id: "ok" } : { error: `status ${status}` }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const key = "crx_test_" + "a".repeat(32);
    const client = new CredexonClient({ apiKey: key, baseUrl: base });
    script.push([429, { "Retry-After": "0" }], [503, { "Retry-After": "0" }]);
    assert.deepEqual(await client.brand(), { id: "ok" });
    assert.equal(hits, 3, "two retries, then success"); assert.equal(auth, `Bearer ${key}`);
    hits = 0; script.push([429, { "Retry-After": "0" }], [429, { "Retry-After": "0" }], [429, { "Retry-After": "0" }], [429, { "Retry-After": "7" }]);
    const gaveUp = await client.brand().catch((e) => e);
    assert.equal(gaveUp.status, 429); assert.equal(gaveUp.retryAfter, 7); assert.equal(hits, 4, "at most 3 retries");
    hits = 0; script.push([400]);
    assert.equal((await client.stats().catch((e) => e)).status, 400); assert.equal(hits, 1, "a 400 is not retried");
    hits = 0; script.push([429, { "Retry-After": "3600" }]);
    assert.equal((await client.stats().catch((e) => e)).status, 429); assert.equal(hits, 1, "a Retry-After over maxWaitMs is not waited for");
    script.push(["hang"]);
    const slow = new CredexonClient({ apiKey: key, baseUrl: base, timeoutMs: 200, maxRetries: 0 });
    const timedOut = await slow.brand().catch((e) => e);
    assert.match(timedOut.message, /timed out/); assert.equal(timedOut.status, 0);
  } finally { srv.closeAllConnections(); srv.close(); }
});
// A fake API that answers from a script: [status, headers] per call, or "hang" to never answer. Counts the calls.
async function scriptedApi() {
  const http = await import("node:http");
  const api = { script: [], hits: 0 };
  api.srv = http.createServer((req, res) => {
    api.hits++;
    const [status, headers = {}] = api.script.shift() || [200];
    if (status === "hang") return;
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(status === 200 ? { ok: true } : { error: `status ${status}` }));
  });
  await new Promise((r) => api.srv.listen(0, "127.0.0.1", r));
  api.base = `http://127.0.0.1:${api.srv.address().port}`;
  api.close = () => { api.srv.closeAllConnections(); api.srv.close(); };
  return api;
}
test("starter kit: a coupon redeem without orderId is not retried after a lost answer (Node)", async () => {
  const { CredexonClient } = await import("../app/sdk/credexon.mjs");
  const api = await scriptedApi();
  try {
    const client = new CredexonClient({ apiKey: "crx_test_" + "b".repeat(32), baseUrl: api.base, timeoutMs: 200 });
    for (const status of [502, 503, 504]) {
      api.hits = 0; api.script.push([status, { "Retry-After": "0" }]);
      assert.equal((await client.redeemCoupon({ code: "CRX-ABC123" }).catch((e) => e)).status, status);
      assert.equal(api.hits, 1, `a ${status} without orderId is not retried (the redeem may have worked)`);
    }
    api.hits = 0; api.script.push(["hang"]);
    const lost = await client.redeemCoupon({ code: "CRX-ABC123", amount: 10 }).catch((e) => e);
    assert.match(lost.message, /timed out/); assert.equal(api.hits, 1, "a timeout without orderId is not retried");
    api.hits = 0; api.script.push([429, { "Retry-After": "0" }]);
    assert.deepEqual(await client.redeemCoupon({ code: "CRX-ABC123" }), { ok: true });
    assert.equal(api.hits, 2, "a 429 is still retried: the server refused it before changing anything");
    api.hits = 0; api.script.push([503, { "Retry-After": "0" }], ["hang"]);
    assert.deepEqual(await client.redeemCoupon({ code: "CRX-ABC123", orderId: "ORD-1" }), { ok: true });
    assert.equal(api.hits, 3, "with an orderId a 503 and a timeout are retried (the server answers duplicate: true)");
  } finally { api.close(); }
});
test("starter kit: a coupon redeem without order_id is not retried after a lost answer (Python)", async (t) => {
  if (spawnSync("python3", ["--version"]).status !== 0) return t.skip("python3 not installed");
  const api = await scriptedApi();
  // Run Python without blocking this process (the fake API runs here). -I: ignore the environment and user site.
  const py = (code) => new Promise((resolve) => {
    const p = spawn("python3", ["-I", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(path.join(ROOT, "app/sdk"))})\n${code}`]);
    let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    p.on("close", (status) => resolve({ status, out: out.trim() }));
  });
  try {
    const setup = `from credexon import CredexonClient, CredexonError\nc = CredexonClient(api_key="crx_test_${"c".repeat(32)}", base_url="${api.base}", timeout=0.3)\n`;
    const tryRedeem = (args) => `${setup}try:\n    print(c.redeem_coupon(${args}))\nexcept CredexonError as e:\n    print("error", e.status)`;
    api.hits = 0; api.script.push([503, { "Retry-After": "0" }]);
    assert.deepEqual(await py(tryRedeem(`"CRX-ABC123"`)), { status: 0, out: "error 503" });
    assert.equal(api.hits, 1, "a 503 without order_id is not retried");
    api.hits = 0; api.script.push(["hang"]);
    assert.deepEqual(await py(tryRedeem(`"CRX-ABC123"`)), { status: 0, out: "error 0" });
    assert.equal(api.hits, 1, "a timeout without order_id is not retried");
    api.hits = 0; api.script.push([429, { "Retry-After": "0" }]);
    assert.deepEqual(await py(tryRedeem(`"CRX-ABC123"`)), { status: 0, out: "{'ok': True}" });
    assert.equal(api.hits, 2, "a 429 is still retried");
    api.hits = 0; api.script.push([503, { "Retry-After": "0" }]);
    assert.deepEqual(await py(tryRedeem(`"CRX-ABC123", order_id="ORD-1"`)), { status: 0, out: "{'ok': True}" });
    assert.equal(api.hits, 2, "with an order_id a 503 is retried");
  } finally { api.close(); }
});
test("starter kit: both clients have the shopper calls (sign-out, context, lookup), and a test key changes nothing", async (t) => {
  const { CredexonClient } = await import("../app/sdk/credexon.mjs");
  const testKey = (await call("/api/admin/api/key/new", { test: true, label: "SDK shopper" }, admin, "shopper-api-b")).data.key;
  const c = new CredexonClient({ apiKey: testKey, baseUrl: BASE });
  const p = await c.findPlayer({ externalId: "sb-1" });
  assert.equal(p.email, "shopper-api@test.local"); assert.equal(p.vendorId, "v-b");
  assert.equal((await c.updateShopperContext({ externalId: "sb-1", vendorId: "v-sdk" })).player.vendorId, "v-sdk");
  assert.equal((await c.findPlayer({ email: "shopper-api@test.local" })).vendorId, "v-b", "test key: nothing stored");
  assert.deepEqual(await c.signOutShopper("shopper-api@test.local"), { ok: true, sessionsEnded: 0, linksCancelled: 0, test: true });
  await assert.rejects(c.findPlayer({ externalId: "nobody" }), (e) => e.status === 404);
  if (spawnSync("python3", ["--version"]).status !== 0) return t.skip("python3 not installed");
  const code = `import sys; sys.path.insert(0, ${JSON.stringify(path.join(ROOT, "app/sdk"))})
from credexon import CredexonClient, CredexonError
c = CredexonClient(api_key=${JSON.stringify(testKey)}, base_url=${JSON.stringify(BASE)})
print(c.find_player(external_id="sb-1")["vendorId"])
print(c.update_shopper_context(email="shopper-api@test.local", admin_id="py-1")["player"]["adminId"])
print(c.sign_out_shopper(external_id="sb-1"))
try:
    c.find_player(player_id="plr_0000000000000000")
except CredexonError as e:
    print("error", e.status)`;
  const out = await new Promise((resolve) => {
    const pr = spawn("python3", ["-I", "-c", code]); let o = "";
    pr.stdout.on("data", (d) => (o += d)); pr.stderr.on("data", (d) => (o += d)); pr.on("close", () => resolve(o.trim()));
  });
  assert.equal(out, "v-b\npy-1\n{'ok': True, 'sessionsEnded': 0, 'linksCancelled': 0, 'test': True}\nerror 404");
});
test("starter kit: TypeScript types cover every client method, embed option and event; Python has each method", async () => {
  const mjs = fs.readFileSync(path.join(ROOT, "app/sdk/credexon.mjs"), "utf8");
  const dts = fs.readFileSync(path.join(ROOT, "app/sdk/credexon.d.ts"), "utf8");
  const py = fs.readFileSync(path.join(ROOT, "app/sdk/credexon.py"), "utf8");
  // Methods of CredexonClient in credexon.mjs: lines "  name(args) {" inside the class (the constructor aside).
  const cls = mjs.slice(mjs.indexOf("export class CredexonClient"), mjs.indexOf("\n}\n", mjs.indexOf("export class CredexonClient")));
  const methods = [...cls.matchAll(/^  (?:async )?([a-zA-Z]\w*)\(/gm)].map((m) => m[1]).filter((m) => m !== "constructor");
  assert.ok(methods.length >= 14, `found ${methods.length} methods`);
  const { CredexonClient } = await import("../app/sdk/credexon.mjs");
  assert.deepEqual([...methods].sort(), Object.getOwnPropertyNames(CredexonClient.prototype).filter((m) => m !== "constructor").sort(), "the scan finds every method");
  const dtsClass = dts.slice(dts.indexOf("export declare class CredexonClient"));
  for (const m of methods) {
    assert.match(dtsClass, new RegExp(`^  ${m}(<[^>]*>)?\\(`, "m"), `credexon.d.ts declares ${m}()`);
    const snake = m.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
    assert.match(py, new RegExp(`^    def ${snake}\\(self`, "m"), `credexon.py has ${snake}()`);
  }
  for (const name of ["CredexonError", "signWebhook", "verifyWebhook", "VERSION", "DEFAULT_BASE_URL"]) assert.match(dts, new RegExp(`export declare (class|function|const) ${name}\\b`), name);
  // Every event type in the spec is in the EventType union and in the guide's table.
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, "app/openapi.json"), "utf8"));
  const guide = fs.readFileSync(path.join(ROOT, "app/developers.html"), "utf8");
  for (const t of spec.components.schemas.Event.properties.type.enum) {
    assert.ok(dts.includes(`| "${t}"`), `EventType has ${t}`);
    assert.ok(guide.includes(`<tr><td><code>${t}</code></td>`), `guide lists event type ${t}`);
  }
  // embed.d.ts: every option embed.js accepts, every widget event, and the global API.
  const ets = fs.readFileSync(path.join(ROOT, "app/sdk/embed.d.ts"), "utf8");
  const js = fs.readFileSync(path.join(ROOT, "app/embed.js"), "utf8");
  const opts = [...js.match(/var ATTRS = \{([^}]+)\}/)[1].matchAll(/(\w+): "data-/g)].map((m) => m[1]).concat(Object.keys(eval(`(${js.match(/var JS_ONLY = (\{[^}]+\})/)[1]})`)));
  const mountOpts = ets.slice(ets.indexOf("export interface MountOptions"), ets.indexOf("\n}\n", ets.indexOf("export interface MountOptions")));
  for (const o of opts) assert.match(mountOpts, new RegExp(`^  ${o}\\??:`, "m"), `MountOptions has ${o}`);
  assert.match(ets, /interface ScriptTagOptions[^{]*\{\s*target\?: string;/, "data-target is typed for the script tag");
  for (const ev of ["ready", "view", "play_click", "play_open", "play_close"]) assert.match(ets, new RegExp(`^  ${ev}: WidgetEventBase`, "m"), `event ${ev}`);
  for (const k of ["mount(el: Element | string, options: MountOptions): WidgetHandle", "setPlayUrlProvider(provider: PlayUrlProvider | null): void", "on<K extends WidgetEventType>", "update(options: Partial<MountOptions>): WidgetHandle", "destroy(): void", "CredexonLeague?: CredexonLeagueApi"])
    assert.ok(ets.includes(k), k);
});
test("developer guide: rate limits, test events, Play games and marketplace notes match the code", async () => {
  const html = await (await fetch(BASE + "/developers")).text();
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  // Both limits the code applies are documented (errors table and caveats).
  assert.match(server, /const API_PER_IP_PER_MIN = 3000;/); assert.match(server, /limit\(`v1:\$\{B\.id\}`, 120, 60_000\)/);
  assert.equal(html.match(/120 calls a minute for your brand[^<]*\(all its keys together\), or over 3,000 calls a minute from one IP address/g)?.length, 1, "errors table");
  assert.match(html, /<td>Rate limit<\/td><td>120 calls a minute per brand[^<]*, and 3,000 calls a minute per IP address/);
  // webhook.test: its id and seq as the server sends them, and receivers told not to dedupe it by seq.
  assert.match(server, /id: "evt_test_" \+ crypto\.randomBytes\(4\)\.toString\("hex"\), seq: null, type,/);
  assert.match(html, /<tr><td><code>webhook\.test<\/code><\/td>[^\n]*<code>evt_test_…<\/code>, <code>seq<\/code> is <code>null<\/code>[^\n]*Don't dedupe or sort it by <code>seq<\/code>/);
  // The widget's "Play games" asks for a link with contestId "games"; the guide says endpoints must accept it.
  const embedHtml = fs.readFileSync(path.join(ROOT, "app/embed.html"), "utf8");
  assert.match(embedHtml, /data-c="games">Play games<\/a>/); assert.match(embedHtml, /const contestId = a\.dataset\.c;/);
  assert.match(html, /For the <b>Play games<\/b> button \(instant games\) <code>contestId<\/code> is <code>"games"<\/code>: accept it/);
  // The provider example waits for embed.js; no bare global call in the guide.
  assert.doesNotMatch(html, /^CredexonLeague\.(setPlayUrlProvider|mount)\(/m);
  assert.match(html, /loadCredexon\(\)\.then\(\(CL\) =&gt; CL\.setPlayUrlProvider\(/);
  // Admin ids aren't promised through the API; adminId is free text; one receiver picks the secret before verifying.
  assert.doesNotMatch(html, /Credexon can also record your own id for each admin<\/td>/);
  assert.match(html, /it is not returned by the API, events or webhooks/);
  assert.match(html, /<code>adminId<\/code>[^\n]*Free text for your own use/);
  for (const id of ["one-receiver", "own-widget"]) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /use it <b>only<\/b> to choose that brand's secret/);
  assert.match(html, /One store session per browser/);
  // After verifying, the receiver routes only by the brand whose secret verified the body, never by the body's other field.
  assert.match(html, /<li>Route the event <b>only by the brand whose secret verified it<\/b>: the same field you used to pick the secret\. Take that brand's vendor id from your own mapping, not from the body's other field/);
  assert.match(html, /If the body's <code>brandExternalId<\/code> doesn't match your mapping for that <code>brandId<\/code>, reject the event/);
  assert.ok(html.includes("// verified for SECRETS[brandId]: route by that brandId only"));
  assert.ok(html.includes("if (event.brandExternalId !== VENDOR_IDS[brandId]) return res.sendStatus(400);"));
  assert.doesNotMatch(html, /route by event\.brandId \/ brandExternalId/);
  // The starter kit links the type downloads; the Node types are saved as credexon.d.mts (TypeScript never looks for
  // credexon.d.ts when importing ./credexon.mjs).
  assert.ok(html.includes(`<a href="/sdk/embed.d.ts" download>embed.d.ts</a>`));
  assert.ok(html.includes(`<a href="/sdk/credexon.d.ts" download="credexon.d.mts">credexon.d.mts</a>`));
  assert.match(html, /Save it as <code>credexon\.d\.mts<\/code> next to <code>credexon\.mjs<\/code>/);
  assert.doesNotMatch(html, /Put it next to <code>credexon\.mjs<\/code>/);
  const dtsHead = fs.readFileSync(path.join(ROOT, "app/sdk/credexon.d.ts"), "utf8").split("\n").slice(0, 6).join("\n");
  assert.match(dtsHead, /Save it as credexon\.d\.mts next to credexon\.mjs/); assert.doesNotMatch(dtsHead, /same name, \.d\.ts/);
  // externalId is set by a sign-in link or POST /brand/shoppers/context (applyExt indexes it either way), so purchases by
  // externalId match both: no doc may say only a sign-in link sets it.
  assert.match(server, /function applyExt[\s\S]{0,1000}indexUser\(u\);/);
  assert.match(server, /"POST \/api\/v1\/brand\/shoppers\/context"[\s\S]{0,900}applyExt\(u, B, ext\);/);
  for (const f of ["app/developers.html", "app/sdk/credexon.d.ts", "app/sdk/credexon.mjs", "app/sdk/credexon.py", "scripts/make-openapi.mjs", "app/openapi.json", "app/postman.json"]) {
    const t = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.doesNotMatch(t, /signed in through a[^.]{0,80}that carried it/, `${f}: old externalId wording`);
  }
  assert.equal(html.match(/matches only your players whose <code>externalId<\/code> you set, with a (<a href="#signin">)?sign-in link(<\/a>)? or/g)?.length, 2, "purchase field + limits row");
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, "app/openapi.json"), "utf8"));
  assert.match(spec.paths["/brand/purchases"].post.description, /externalId matches only your players whose externalId you set, with a sign-in link or POST \/brand\/shoppers\/context/);
});
test("starter kit: the play-url examples answer within the widget's 8 s", () => {
  // The widget (app/embed.html) gives up after 8 s; the examples' client must make one short try, no retries.
  assert.match(fs.readFileSync(path.join(ROOT, "app/embed.html"), "utf8"), /setTimeout\(\(\) => done\(""\), 8000\)/);
  const mjs = fs.readFileSync(path.join(ROOT, "app/sdk/credexon.mjs"), "utf8");
  assert.match(mjs, /new CredexonClient\(\{ apiKey: process\.env\.CREDEXON_API_KEY, timeoutMs: 5000, maxRetries: 0 \}\)/);
  const pyText = fs.readFileSync(path.join(ROOT, "app/sdk/credexon.py"), "utf8");
  assert.match(pyText, /play_client = CredexonClient\(api_key=os\.environ\["CREDEXON_API_KEY"\], timeout=5, max_retries=0\)/);
  assert.match(pyText, /link = play_client\.shopper_link\(/);
});
test("bulk vendor import in /super: dry run, per-row checks, clashes reported, super admins only (Batch 7)", async () => {
  const imp = (body, cookie = admin) => call("/api/super/brands/import", body, cookie);
  assert.equal((await call("/api/super/brand/new", { name: "Import Existing", externalId: "IMP-EXIST" }, admin)).status, 200);
  const csv = [
    "﻿name, Industry ,market,currency,timeZone,externalId",
    'Import Alpha,Fashion,the United Kingdom,gbp,Europe/London,IMP-1',
    '"Import Beta, Ltd","Home ""and"" Garden",,,,IMP-2',
    "Import Gamma,Toys",
    "",
    "Apple,Electronics,,,,IMP-3", // brand id clash with an existing brand
    "Import Delta,Books,,,,IMP-EXIST", // externalId clash with an existing brand
    "Import Eps,Books,,,,IMP-DUP", // the same externalId on two rows: both refused
    "Import Zeta,Books,,,,IMP-DUP",
    "Import Eta!,Food", "import eta,Food", // the same id from two names: both refused
    "Import Theta,,,,,IMP-9", // industry required
    "Import Iota,Food,,EUR", // unknown currency
    "Import Kappa,Food,,,Mars/Base", // unknown time zone
    "Import Lambda,Food,,,,bad id!", // externalId characters
    ",Food", // no name
    "Import Mu,Food,,,,IMP-10,extra", // more values than columns
  ].join("\r\n");
  const before = (await call("/api/super/overview", null, admin)).data.brands.length;
  // Dry run (also the default when dryRun is left out): shows what would happen and changes nothing.
  for (const body of [{ csv, dryRun: true }, { csv }]) {
    const dry = await imp(body);
    assert.equal(dry.status, 200, JSON.stringify(dry.data));
    assert.equal(dry.data.dryRun, true);
    assert.deepEqual([dry.data.rows, dry.data.ok, dry.data.refused], [15, 3, 12]);
  }
  assert.equal((await call("/api/super/overview", null, admin)).data.brands.length, before, "a dry run adds no brand");
  const dry = (await imp({ csv, dryRun: true })).data.results;
  const byLine = Object.fromEntries(dry.map((r) => [r.line, r]));
  assert.deepEqual(dry.filter((r) => r.status === "would_create").map((r) => [r.line, r.id, r.externalId]),
    [[2, "import-alpha", "IMP-1"], [3, "import-beta-ltd", "IMP-2"], [4, "import-gamma", null]], "line numbers count the header and blank lines");
  assert.match(byLine[6].error, /already exists/); assert.match(byLine[7].error, /externalId already belongs/);
  assert.match(byLine[8].error, /Same externalId as line 9/); assert.match(byLine[9].error, /Same externalId as line 8/);
  assert.match(byLine[10].error, /Same brand id .* line 11/); assert.match(byLine[11].error, /line 10/);
  assert.match(byLine[12].error, /industry is required/); assert.match(byLine[13].error, /currency/); assert.match(byLine[14].error, /timeZone/);
  assert.match(byLine[15].error, /externalId must be/); assert.match(byLine[16].error, /needs a name/); assert.match(byLine[17].error, /More values/);
  // A real run adds only the good rows (with a test key each when asked) and reports the rest.
  const real = await imp({ csv, dryRun: false, testKeys: true });
  assert.equal(real.status, 200, JSON.stringify(real.data));
  assert.deepEqual([real.data.dryRun, real.data.ok, real.data.refused], [false, 3, 12]);
  const made = real.data.results.filter((r) => r.status === "created");
  assert.deepEqual(made.map((r) => r.id), ["import-alpha", "import-beta-ltd", "import-gamma"]);
  assert.equal(real.data.results.filter((r) => r.testKey).length, 3, "test keys only for created brands");
  const brands = (await call("/api/super/overview", null, admin)).data.brands;
  assert.equal(brands.length, before + 3);
  const alpha = await v1("GET", "/api/v1/brand", made[0].testKey);
  assert.equal(alpha.status, 200); assert.match(made[0].testKey, /^crx_test_/);
  assert.deepEqual([alpha.data.id, alpha.data.externalId, alpha.data.currency, alpha.data.timeZone, alpha.data.market, alpha.data.industry],
    ["import-alpha", "IMP-1", "GBP", "Europe/London", "the United Kingdom", "Fashion"]);
  const beta = (await v1("GET", "/api/v1/brand", made[1].testKey)).data;
  assert.deepEqual([beta.name, beta.industry, beta.currency, beta.timeZone], ["Import Beta, Ltd", 'Home "and" Garden', "USD", "America/New_York"], "quotes and commas, defaults");
  // Imported again: every row now clashes, nothing more is added.
  const again = await imp({ csv, dryRun: false });
  assert.equal(again.data.ok, 0);
  assert.match(again.data.results.find((r) => r.line === 2).error, /already exists/);
  assert.equal((await call("/api/super/overview", null, admin)).data.brands.length, before + 3);
  // Whole-file checks: 200 rows at most, a header with name and industry, quotes closed.
  const rows = (n) => ["name,industry", ...Array.from({ length: n }, (_, i) => `Bulk Row ${i},Retail`)].join("\n");
  const big = await imp({ csv: rows(201), dryRun: true });
  assert.equal(big.status, 400); assert.match(big.data.error, /200/);
  const max = await imp({ csv: rows(200), dryRun: true });
  assert.equal(max.status, 200); assert.equal(max.data.ok, 200);
  assert.equal((await imp({ csv: "name,market\nX,Y" })).status, 400, "industry column required");
  assert.equal((await imp({ csv: 'name,industry\n"Open,Retail' })).status, 400, "unclosed quote");
  assert.equal((await imp({ csv: "name,industry\n" })).status, 400, "no rows");
  assert.equal((await imp({})).status, 400);
  // The dry run shows the market, currency and time zone each brand would get, defaults included.
  assert.deepEqual(dry.filter((r) => r.status === "would_create").map((r) => [r.market, r.currency, r.timeZone]),
    [["the United Kingdom", "GBP", "Europe/London"], ["the United States", "USD", "America/New_York"], ["the United States", "USD", "America/New_York"]]);
  // Spreadsheet-style headers work; an unknown or misspelt column is refused (it would otherwise fall back to a default).
  const styled = await imp({ csv: "Name,Industry,Market,Currency,Time Zone,Vendor ID\nHeader Style,Retail,,inr,Asia/Kolkata,HS-1", dryRun: true });
  assert.equal(styled.status, 200, JSON.stringify(styled.data));
  assert.deepEqual((({ id, externalId, currency, timeZone }) => [id, externalId, currency, timeZone])(styled.data.results[0]), ["header-style", "HS-1", "INR", "Asia/Kolkata"]);
  assert.equal((await imp({ csv: "name,industry,External_ID\nHeader Style,Retail,HS-1", dryRun: true })).data.results[0].externalId, "HS-1");
  for (const head of ["name,industry,timezon", "name,industry,Vendor", "name,industry,timeZone,TZ"]) {
    const bad = await imp({ csv: head + "\nHeader Bad,Retail,Europe/London", dryRun: true });
    assert.equal(bad.status, 400, head); assert.match(bad.data.error, /Unknown column "(timezon|Vendor|TZ)"/, head);
  }
  const twice = await imp({ csv: "name,industry,timeZone,time_zone\nHeader Twice,Retail,Europe/London,Asia/Kolkata", dryRun: true });
  assert.equal(twice.status, 400); assert.match(twice.data.error, /timeZone column twice/);
  // A blank header cell is fine (a trailing comma), but a value under it is refused on that row, never dropped.
  const blank = (await imp({ csv: "name,,industry,\nBlank Ok,,Retail,\nBlank Bad,Europe/London,Retail,", dryRun: true })).data.results;
  assert.deepEqual(blank.map((r) => r.status), ["would_create", "refused"]); assert.match(blank[1].error, /More values/);
  // Only super admins: not signed in, not players, not staff who aren't super admins, not brand admins.
  assert.equal((await imp({ csv, dryRun: true }, "")).status, 401, "not signed in");
  for (const [who, cookie] of [["player", alice], ["staff, not super", brandAdmin], ["super list, not staff", notAdminSuper]])
    assert.equal((await imp({ csv: "name,industry\nSneaky Import,Retail", dryRun: false }, cookie)).status, 403, who);
  assert.equal((await call("/api/super/overview", null, admin)).data.brands.length, before + 3);
  // One events line per real import; none for dry runs. No admin is invited.
  await new Promise((r) => setTimeout(r, 400));
  const all = PG ? (await pgQuery("select kind, data from app_log order by id")).rows : fs.readFileSync(DB_FILE + ".log.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const lines = all.filter((x) => x.kind === "events" && x.data.type === "brands_imported").map((x) => x.data);
  assert.deepEqual(lines.map((l) => [l.rows, l.ok, l.refused, l.testKeys]), [[15, 3, 12, true], [15, 0, 15, false]]);
  assert.ok(!(await call("/api/super/admins", null, admin)).data.admins.some((a) => a.brands.some((id) => id.startsWith("import-"))), "the import invites no one");
});
// ---------- Pilot-safe brands (Dec 13): what contest law makes risky is off, checked on the routes themselves ----------
test("pilot-safe brand: no purchase, referral or photo points, free entry only, no passes, games or network ads, even when the routes are called directly", async () => {
  const B = (await call("/api/super/brand/new", { name: "Pilot Safe Co" }, admin)).data.id;
  await pass(alice, B);
  const st = (await state(alice, B));
  assert.equal(st.brand.pilotSafe, true, "on for every new brand");
  for (const k of ["purchase", "referral", "photo"]) assert.ok(!(k in st.actions), k);
  for (const k of ["review", "rating", "streak", "quiz_correct", "ad"]) assert.ok(k in st.actions, k);
  const contest = (x) => call("/api/admin/contest", { name: "Safe League", days: 7, entry: { type: "free" }, prizes: [{ upTo: 1, coins: 50 }], scoring: { purchase: 50, referral: 20, photo: 15, rating: 3 }, quiz: { enabled: false }, ...x }, admin, B);
  for (const type of ["coins", "pass"]) { const r = await contest({ name: "Paid", entry: { type, fee: 50 } }); assert.equal(r.status, 400, type); assert.match(r.data.error, /free to enter/); }
  assert.equal((await contest({})).status, 200);
  const c = (await state(alice, B)).contests.find((x) => x.name === "Safe League");
  assert.deepEqual([c.scoring.purchase, c.scoring.referral, c.scoring.photo, c.scoring.rating], [0, 0, 0, 3]);
  assert.equal((await contest({ id: c.id, entry: { type: "coins", fee: 10 } })).status, 400, "an edit can't add an entry fee");
  assert.equal((await call("/api/join", { contestId: c.id }, alice, B)).status, 200);
  for (const type of ["purchase", "referral", "photo"]) assert.equal((await call("/api/action", { type, productId: "p1" }, alice, B)).status, 400, type);
  assert.equal((await call("/api/action", { type: "rating", productId: "p1", stars: 1 }, alice, B)).data.credited[0].points, 3, "honest low ratings score too");
  // A real order: recorded and counted as a sale, no points.
  const key = (await call("/api/admin/api/key/new", {}, admin, B)).data.key;
  const buy = await v1("POST", "/api/v1/brand/purchases", key, { orderId: "PS-1", email: "alice@test.local", productId: "p1", amount: 20 });
  assert.equal(buy.status, 200, JSON.stringify(buy.data)); assert.equal(buy.data.player, true); assert.deepEqual(buy.data.credited, []);
  assert.equal((await v1("GET", "/api/v1/brand/stats", key)).data.purchaseValue, 20);
  assert.equal((await v1("GET", "/api/v1/brand", key)).data.pilotSafe, true);
  assert.equal((await state(alice, B)).me.joined[c.id].points, 3);
  // Passes, games and the simulated ad network.
  assert.equal((await call("/api/admin/shop", { name: "Pass", cost: 1, stock: 5, grantsPass: true }, admin, B)).status, 400);
  assert.equal((await call("/api/admin/shop", { name: "Mug", cost: 1, stock: 5 }, admin, B)).status, 200);
  assert.equal((await call("/api/super/games", { brandId: B, game: "spin", add: true }, admin)).status, 400);
  assert.equal((await call("/api/admin/ad", { name: "Net", source: "network" }, admin, B)).status, 400);
  assert.equal((await call("/api/admin/ad", { name: "Own", source: "own" }, admin, B)).status, 200);
  assert.equal((await call("/api/ads/start", {}, alice, B)).data.ad.source, "own", "the brand's own ads still run");
  // New brands from the CSV import are pilot-safe too.
  assert.equal((await call("/api/super/brands/import", { csv: "name,industry\nPilot Import,Retail", dryRun: false }, admin)).data.ok, 1);
  assert.equal((await state(alice, "pilot-import")).brand.pilotSafe, true);
});
test("pilot-safe switch: super admins only, off needs a reason, on is refused over live paid entry, and it covers what was set up before", async () => {
  const B = (await call("/api/super/brand/new", { name: "Switch Co" }, admin)).data.id;
  await pass(alice, B);
  const set = (body, who = admin) => call("/api/super/brand/pilot-safe", { id: B, ...body }, who);
  const BA = "switch-admin@test.local";
  assert.equal((await call("/api/super/admins/invite", { email: BA, brandId: B }, admin)).status, 200);
  const ba = await player(BA);
  for (const [name, who] of [["player", alice], ["brand's own admin", ba], ["staff, not super", brandAdmin], ["super list, not staff", notAdminSuper]])
    assert.equal((await set({ on: false, reason: "let me" }, who)).status, 403, name);
  assert.equal((await set({ on: false, reason: "x" }, "")).status, 401);
  assert.match((await set({ on: false })).data.error, /reason/);
  assert.equal((await set({ on: "no", reason: "x" })).status, 400);
  assert.equal((await state(alice, B)).brand.pilotSafe, true, "nothing above changed it");
  assert.deepEqual((await set({ on: false, reason: "Lawyer cleared it" })).data, { ok: true, pilotSafe: false });
  // With it off, set up everything it forbids.
  const contest = (x) => call("/api/admin/contest", { days: 7, entry: { type: "free" }, prizes: [{ upTo: 1, coins: 50 }], scoring: { purchase: 50 }, quiz: { enabled: false }, ...x }, admin, B);
  assert.equal((await contest({ name: "Old rules" })).status, 200);
  assert.equal((await contest({ name: "Paid one", entry: { type: "coins", fee: 10 } })).status, 200);
  assert.equal((await call("/api/admin/shop", { name: "Old pass", cost: 1, stock: 5, grantsPass: true }, admin, B)).status, 200);
  assert.equal((await call("/api/super/games", { brandId: B, game: "spin", add: true }, admin)).status, 200);
  const cfg = (await call("/api/admin/games", null, admin, B)).data.games.spin;
  assert.equal((await call("/api/admin/games", { game: "spin", config: { ...cfg, on: true } }, admin, B)).status, 200);
  assert.equal((await call("/api/admin/ad", { name: "Net", source: "network" }, admin, B)).status, 200);
  const s0 = await state(alice, B), find = (n) => s0.contests.find((c) => c.name === n).id;
  assert.equal(s0.games.length, 1);
  assert.equal((await call("/api/join", { contestId: find("Old rules") }, alice, B)).status, 200);
  const passId = s0.shop.find((i) => i.name === "Old pass").id;
  // Back on: refused while the paid contest is live, then everything above stops at once.
  const no = await set({ on: true });
  assert.equal(no.status, 400); assert.match(no.data.error, /Paid one/);
  assert.equal((await call("/api/admin/contest/end", { id: find("Paid one") }, admin, B)).status, 200);
  assert.equal((await set({ on: true })).data.pilotSafe, true);
  const s1 = await state(alice, B);
  assert.equal(s1.contests.find((c) => c.name === "Old rules").scoring.purchase, 0, "an older contest stops scoring purchases");
  assert.deepEqual(s1.games, []); assert.ok(!s1.shop.some((i) => i.id === passId));
  const key = (await call("/api/admin/api/key/new", {}, admin, B)).data.key;
  assert.deepEqual((await v1("POST", "/api/v1/brand/purchases", key, { orderId: "SW-1", email: "alice@test.local", productId: "p1", amount: 5 })).data.credited, []);
  assert.equal((await call("/api/redeem", { itemId: passId }, alice, B)).status, 400);
  assert.equal((await call("/api/games/play", { game: "spin" }, alice, B)).status, 404);
  assert.equal((await call("/api/admin/games", { game: "spin", config: { ...cfg, on: true } }, admin, B)).status, 400);
  const net = (await call("/api/admin/overview", null, admin, B)).data.ads.find((a) => a.name === "Net").id;
  assert.equal((await call("/api/ads/start", {}, alice, B)).status, 404, "no network ad is served");
  assert.equal((await call("/api/admin/ad/status", { id: net, status: "paused" }, admin, B)).status, 200);
  assert.equal((await call("/api/admin/ad/status", { id: net, status: "active" }, admin, B)).status, 400);
  // Staff see the reason; the brand's own admin doesn't.
  const seen = (await call(`/api/super/brand?id=${B}`, null, admin)).data;
  assert.equal(seen.pilotSafeInfo.on, true); assert.equal(seen.onboarding.find((x) => x.id === "pilotsafe").done, true);
  const ov = await call("/api/admin/overview", null, ba, B);
  assert.equal(ov.status, 200); assert.ok(!JSON.stringify(ov.data).includes("Lawyer cleared it"));
});
test("pilot-safe: the demo brands are unchanged", async () => {
  for (const b of (await call("/api/super/overview", null, admin)).data.brands.filter((b) => ["glowcart", "apple", "bonobos", "reformation", "nike", "amazon"].includes(b.id))) assert.equal(b.pilotSafe, false, b.id);
  const glow = await state(alice, "glowcart");
  for (const k of ["purchase", "referral", "photo"]) assert.ok(k in glow.actions, k);
  assert.ok(glow.shop.some((i) => i.grantsPass)); assert.ok(glow.contests.some((c) => c.entry.type === "pass"));
  assert.deepEqual((await gamesOf(alice, "apple")).map((g) => g.id), ["spin", "scratch"]);
});
// ----- Contests and prizes (Dec 24 review: B1-1, B1-2, B2-2, B1-11, B1-12) -----
test("contest end pays from the board as it is at that moment, never a cached one up to 1 s old (B1-1)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-side-"));
  const side = await sideServer(dir, { env: { BOARD_REFRESH_MS: "1000" } }); // the live setting (the main test server uses 0)
  try {
    const sb = side.base, sadmin = await side.admin();
    const id = await launch(sadmin, "Last Second", {}, sb); // rating 3 points; prizes #1 300 coins, #2 100 coins
    const a = await player("first@test.local", sb), b = await player("second@test.local", sb);
    for (const p of [a, b]) assert.equal((await call("/api/join", { contestId: id }, p, null, sb)).status, 200);
    const products = (await call("/api/state", null, null, null, sb)).data.products;
    await call("/api/action", { type: "rating", productId: products[0].id, stars: 5 }, a, null, sb); // A: 3 points
    const before = { a: (await call("/api/state", null, a, null, sb)).data.me, b: (await call("/api/state", null, b, null, sb)).data.me }; // A's page loads the board: A first
    for (const p of products.slice(0, 2)) await call("/api/action", { type: "rating", productId: p.id, stars: 5 }, b, null, sb); // B: 6 points, now first
    const end = await call("/api/admin/contest/end", { id }, sadmin, null, sb); // well within the same second
    assert.equal(end.status, 200, JSON.stringify(end.data));
    assert.deepEqual(end.data.paid.map((w) => [w.rank, w.name, w.coins]), [[1, before.b.name, 300], [2, before.a.name, 100]], "paid by the points at the end");
    assert.equal((await call("/api/state", null, b, null, sb)).data.me.coins, before.b.coins + 300);
    assert.equal((await call("/api/state", null, a, null, sb)).data.me.coins, before.a.coins + 100);
    const c = (await call("/api/state", null, a, null, sb)).data.contests.find((x) => x.id === id);
    assert.equal(c.leaderboard[0].name, before.b.name, "the final board's #1 is the player paid as #1");
  } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
test("a contest closes at its end time, not up to a minute later: no joining, earning or new quizzes, and a quiz finished after it scores no points (B1-2)", async () => {
  const id = await launch(admin, "Ends Soon", { scoring: { rating: 3, streak: 5, quiz_correct: 10 }, quiz: { enabled: true, topic: "general", difficulty: "easy", questions: 3, maxPlays: 2 } });
  const early = bigCookies[8], late = bigCookies[10];
  assert.equal((await call("/api/join", { contestId: id }, early)).status, 200);
  const products = (await call("/api/state")).data.products;
  assert.equal((await call("/api/action", { type: "rating", productId: products[3].id, stars: 4 }, early)).data.credited.find((x) => x.contestId === id)?.points, 3);
  // The end time is a few seconds away (admins can only set whole days), and the contest has ready-made questions.
  await stop();
  const endsAt = Date.now() + 6000; // time to restart and start a quiz before it
  await editDb((db) => {
    db.contests.find((c) => c.id === id).endsAt = endsAt;
    db.pools[id] = { key: "general|easy|3", sets: [{ questions: [Q(11), Q(12), Q(13)], uses: 0, t: 0 }, { questions: [Q(14), Q(15), Q(16)], uses: 0, t: 0 }] };
  });
  await start(); // the start-up check ends only contests already past their end time
  const s = (await call("/api/quiz/start", { contestId: id }, early)).data; // started before the end time
  assert.equal(s.play, 1);
  assert.equal((await call("/api/quiz/answer", { quizId: s.quizId, index: 0, choice: RIGHT(s.questions[0]) }, early)).data.correct, true);
  await new Promise((r) => setTimeout(r, Math.max(0, endsAt - Date.now()) + 300));
  assert.equal((await board(id, early)).status, "live", "past the end time; the once-a-minute check hasn't ended it yet");
  const join = await call("/api/join", { contestId: id }, late);
  assert.equal(join.status, 400); assert.match(join.data.error, /ended/);
  const rate = await call("/api/action", { type: "rating", productId: products[4].id, stars: 4 }, early);
  assert.equal(rate.status, 200); assert.ok(!rate.data.credited.some((x) => x.contestId === id), "no Earn points after the end time");
  const ci = await call("/api/checkin", {}, early);
  assert.equal(ci.data.already, false); assert.ok(!ci.data.credited.some((x) => x.contestId === id), "no streak points after the end time");
  // The quiz started before the end time can still be finished and shows its score, but scores no points: it was
  // finished after the end time (as before for a quiz finished after the contest ended).
  const r = await call("/api/quiz/start", { contestId: id }, early);
  assert.equal(r.status, 200); assert.equal(r.data.resumed, true);
  await answerAll(early, r.data, RIGHT);
  const f = await call("/api/quiz/finish", { quizId: s.quizId }, early);
  assert.deepEqual([f.status, f.data.correct, f.data.points], [200, 3, 0]);
  assert.equal(f.data.me.joined[id].points, 3, "only the points scored before the end time");
  const again = await call("/api/quiz/start", { contestId: id }, early);
  assert.equal(again.status, 400, "no new quiz after the end time"); assert.match(again.data.error, /ended/);
  const end = await call("/api/admin/contest/end", { id }, admin);
  assert.equal(end.status, 200);
  assert.deepEqual(end.data.paid.map((w) => [w.rank, w.coins]), [[1, 300]], "one winner: the late joiner never got in");
});
test("player page (B1-2): Join switches off when the countdown reaches 0; a contest past its end time shows it closed", () => {
  const joinButton = new Function("joinLabel", "D", `${pageFunction("app/index.html", "joinButton")}; return joinButton;`)(() => "Join free", {});
  const open = joinButton({ id: "c1", status: "live", endsAt: Date.now() + 60_000, entry: { type: "free" } });
  assert.match(open, /onclick="join\('c1'\)"/); assert.match(open, /data-until="\d+"/); assert.ok(!open.includes("disabled") && open.includes("Join free"));
  const past = joinButton({ id: "c1", status: "live", endsAt: Date.now() - 1000, entry: { type: "free" } });
  assert.ok(past.includes("disabled") && past.includes("Entry closed"));
  // The page's 1-second ticker switches off a Join button already on screen once its end time passes.
  const tick = new Function("document", "countdownText", `${pageFunction("app/index.html", "tick")}; tick();`);
  const ended = { dataset: { until: String(Date.now() - 1) }, disabled: false, textContent: "Join free" };
  const running = { dataset: { until: String(Date.now() + 60_000) }, disabled: false, textContent: "Join free" };
  tick({ querySelectorAll: (sel) => (sel === ".cd" ? [] : [ended, running]) }, () => "");
  assert.deepEqual([ended.disabled, ended.textContent], [true, "Entry closed"]);
  assert.deepEqual([running.disabled, running.textContent], [false, "Join free"]);
});
test("contest ids are unique across all brands, with 10 random hex characters and a fallback for names with no Latin letters (B2-2)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-side-"));
  // The first two 5-byte random draws are the same, as if a new contest's random part came up twice.
  const side = await sideServer(dir, { preload: `import crypto from "node:crypto";
const real = crypto.randomBytes; let n = 0;
crypto.randomBytes = (size, ...rest) => (size === 5 && n++ < 2 ? Buffer.alloc(5, 0xab) : real.call(crypto, size, ...rest));` });
  try {
    const sb = side.base, sadmin = await side.admin();
    const make = async (name, brand) => assert.equal((await call("/api/admin/contest", { name, days: 7, quiz: { enabled: false } }, sadmin, brand, sb)).status, 200);
    await make("Dup Test", "glowcart"); await make("Dup Test", "glowcart"); await make("Dup Test", "apple");
    await make("दिवाली क्विज़", "glowcart"); await make("दिवाली क्विज़", "apple");
    const ids = [];
    for (const brand of ["glowcart", "apple"]) ids.push(...(await call("/api/state", null, null, brand, sb)).data.contests.filter((c) => c.name === "Dup Test" || c.name === "दिवाली क्विज़").map((c) => c.id));
    assert.equal(ids.length, 5); assert.equal(new Set(ids).size, 5, `no two the same: ${ids}`);
    assert.ok(ids.includes("dup-test-ababababab"), "the first draw was used");
    for (const id of ids) assert.match(id, /^(dup-test|contest)-[0-9a-f]{10}$/);
    assert.equal(ids.filter((id) => id.startsWith("contest-")).length, 2, "a name with no Latin letters gets 'contest-'");
    // The second "Dup Test" is a contest of its own: a player can join it.
    const p = await player("dup@test.local", sb);
    const second = (await call("/api/state", null, p, "glowcart", sb)).data.contests.filter((c) => c.name === "Dup Test").find((c) => c.id !== "dup-test-ababababab");
    assert.equal((await call("/api/join", { contestId: second.id }, p, "glowcart", sb)).status, 200);
  } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
test("paused brand (B1-11): an open quiz can be resumed and finished, no new one starts, and an ad started before the pause pays nothing", async () => {
  const id = await launch(admin, "Pause Edges", { scoring: { ad: 3 } });
  const viewer = bigCookies[12], quizzer = bigCookies[11];
  assert.equal((await call("/api/join", { contestId: id }, viewer)).status, 200);
  assert.equal((await call("/api/admin/ad", { name: "Pause ad", source: "own", seconds: 5, creative: { type: "card", headline: "Pause", url: "https://example.com/" } }, admin)).status, 200);
  let ad; // the server picks an ad at random: take the short one, so the open quiz isn't timed out while it plays
  for (let i = 0; i < 25 && ad?.data.seconds !== 5; i++) ad = await call("/api/ads/start", {}, viewer);
  assert.equal(ad.status, 200, JSON.stringify(ad.data));
  await call("/api/ads/play", { viewId: ad.data.viewId }, viewer);
  assert.equal((await call("/api/join", { contestId: quizId }, quizzer)).status, 200);
  const s = (await call("/api/quiz/start", { contestId: quizId }, quizzer)).data;
  await call("/api/quiz/answer", { quizId: s.quizId, index: 0, choice: RIGHT(s.questions[0]) }, quizzer);
  assert.equal((await call("/api/super/brand/pause", { id: "glowcart", paused: true, reason: "Test" }, admin)).status, 200);
  try {
    await new Promise((r) => setTimeout(r, ad.data.seconds * 1000));
    const done = await call("/api/ads/complete", { viewId: ad.data.viewId }, viewer);
    assert.equal(done.status, 423, "an ad finished during the pause earns nothing");
    assert.equal((await me(viewer)).joined[id].points, 0);
    const back = await call("/api/quiz/start", { contestId: quizId }, quizzer); // what Resume quiz calls
    assert.equal(back.status, 200, JSON.stringify(back.data)); assert.equal(back.data.resumed, true); assert.equal(back.data.quizId, s.quizId);
    await answerAll(quizzer, back.data, RIGHT);
    assert.equal((await call("/api/quiz/finish", { quizId: s.quizId }, quizzer)).data.correct, 3);
    const fresh = await call("/api/quiz/start", { contestId: quizId }, quizzer);
    assert.equal(fresh.status, 423, "a new quiz still can't start while paused"); assert.equal((await me(quizzer)).joined[quizId].plays, 1);
  } finally {
    assert.equal((await call("/api/super/brand/pause", { id: "glowcart", paused: false }, admin)).status, 200);
  }
});
test("login streak (B1-12): days count by the calendar in the brand's time zone, so a clock change doesn't reset it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-side-"));
  // The server's clock (Date.now) starts at TEST_CLOCK_AT.
  const clock = `const at = Number(process.env.TEST_CLOCK_AT), real = Date.now, shift = at - real(); Date.now = () => real() + shift;`;
  const checkIn = async (at) => {
    const side = await sideServer(dir, { env: { TEST_CLOCK_AT: String(at) }, preload: clock });
    try { return (await call("/api/checkin", {}, await player("dst@test.local", side.base), "apple", side.base)).data.day; } finally { await side.stop(); }
  };
  try {
    // Apple's days are New York days. Clocks go forward on Sunday 14 March 2027, so 15 March starts 23 hours later.
    assert.equal(await checkIn(Date.UTC(2027, 2, 14, 16)), 1, "14 March, noon");
    assert.equal(await checkIn(Date.UTC(2027, 2, 15, 4, 30)), 2, "15 March, 00:30: the next day");
    // Clocks go back on Sunday 7 November 2027: that day has 25 hours.
    assert.equal(await checkIn(Date.UTC(2027, 10, 6, 17)), 1, "6 November, noon (months later: Day 1 again)");
    assert.equal(await checkIn(Date.UTC(2027, 10, 8, 4, 30)), 2, "7 November, 23:30: the next day");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
// ----- Coins and coupons (Dec 24 bug review) -----
test("Rewards Shop (B1-5): the same redeem sent twice buys once, and a second VIP pass is refused while one is held", async () => {
  const tapper = await player("double-tap@test.local");
  const start = (await me(tapper)).coins; // GlowCart: the welcome coins
  const item = (await state(tapper)).shop.find((i) => !i.grantsPass && i.stock > 0 && i.cost * 2 <= start);
  // Two taps sent at once with one request id (a double tap, or the browser sending a request again): one purchase.
  const [r1, r2] = await Promise.all([1, 2].map(() => call("/api/redeem", { itemId: item.id, requestId: "tap-1" }, tapper)));
  assert.deepEqual([r1.status, r2.status], [200, 200], JSON.stringify([r1.data, r2.data]));
  assert.equal(r1.data.code, r2.data.code, "both answers name the one coupon");
  let m = await me(tapper);
  assert.equal(m.coins, start - item.cost, "paid once");
  assert.equal(m.coupons.filter((k) => k.itemId === item.id).length, 1);
  // A new tap (a new request id) is a new purchase.
  const r3 = await call("/api/redeem", { itemId: item.id, requestId: "tap-2" }, tapper);
  assert.equal(r3.status, 200); assert.notEqual(r3.data.code, r1.data.code);
  assert.equal((await me(tapper)).coins, start - 2 * item.cost);
  // The VIP pass isn't used up by joining, so a second one would be coins for nothing.
  const vip = await player("vip-twice@test.local");
  const pass = (await state(vip)).shop.find((i) => i.grantsPass);
  const id = await launch(admin, "VIP Coins", { scoring: { purchase: 10 }, prizes: [{ upTo: 1, coins: 1000 }] });
  assert.equal((await call("/api/join", { contestId: id }, vip)).status, 200);
  assert.equal((await call("/api/action", { type: "purchase", productId: (await state(vip)).products[4].id }, vip)).status, 200);
  assert.equal((await call("/api/admin/contest/end", { id }, admin)).status, 200);
  const rich = (await me(vip)).coins;
  assert.ok(rich >= 2 * pass.cost, "enough coins for two passes");
  assert.equal((await call("/api/redeem", { itemId: pass.id }, vip)).status, 200);
  const again = await call("/api/redeem", { itemId: pass.id }, vip);
  assert.equal(again.status, 400);
  assert.match(again.data.error, /already have/i);
  m = await me(vip);
  assert.equal(m.coins, rich - pass.cost, "the second pass took no coins");
  assert.equal(m.hasVipPass, true);
  assert.equal(m.coupons.filter((k) => k.itemId === pass.id).length, 1);
});

test("player page (B1-5): a second Redeem tap while the first is on its way sends nothing; a held VIP pass shows 'You have it'", async () => {
  const page = readPage("app/index.html"), escSrc = page.match(/^const esc = .*$/m)[0];
  const sent = [], answers = [];
  const redeem = new Function("api", "act", "track", "toast", "refresh", "signIn", `let ME = "plr_1";
    ${page.match(/^let redeeming\b.*$/m)?.[0] ?? ""}
    ${pageFunction("app/index.html", "redeem")}
    return redeem;`)((p, body) => { sent.push(body); return new Promise((ok) => answers.push(() => ok({ code: "CRX-AAAAAA" }))); },
    async (fn) => { try { return await fn(); } catch (e) {} }, () => {}, () => {}, async () => {}, () => {});
  const first = redeem("s2"); redeem("s2");
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 1, "the second tap sends nothing while the first is on its way");
  assert.ok(sent[0].requestId, "the purchase carries a request id");
  answers.forEach((ok) => ok()); await first;
  const third = redeem("s2");
  assert.equal(sent.length, 2, "after the answer, a new tap is a new purchase");
  assert.notEqual(sent[1].requestId, sent[0].requestId);
  answers.forEach((ok) => ok()); await third;
  // The Rewards Shop card: one VIP pass is enough.
  const cb = page.match(/D\.shop\.filter\([^\n]*?\)\.map\((\(i\) => \{[\s\S]*?\})\)\.join\(""\)/)?.[1];
  assert.ok(cb, "the shop item card template");
  const card = (meNow) => new Function("me", "fmt", `${escSrc}\nreturn ${cb};`)(meNow, String);
  const pass = { id: "s7", name: "VIP Contest Entry Pass", category: "Passes", emoji: "🏆", cost: 400, stock: 50, grantsPass: true };
  const held = card({ coins: 1000, hasVipPass: true })(pass);
  assert.match(held, /You have it/); assert.match(held, /<button[^>]*disabled/);
  const notHeld = card({ coins: 1000, hasVipPass: false })(pass);
  assert.match(notHeld, />Redeem</); assert.doesNotMatch(notHeld, /disabled/);
});

// A side server whose 3-byte random draws (coupon codes) can be set by the test: write hex values to <dir>/draws.
const DRAWS_PRELOAD = (dir) => `import crypto from "node:crypto"; import fs from "node:fs";
const real = crypto.randomBytes, file = ${JSON.stringify(path.join(dir, "draws"))};
crypto.randomBytes = (size, ...rest) => {
  const queue = size === 3 && fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(" ").filter(Boolean) : [];
  if (queue.length) { fs.writeFileSync(file, queue.slice(1).join(" ")); return Buffer.from(queue[0], "hex"); }
  return real.call(crypto, size, ...rest);
};`;
async function editSideDb(dir, change) {
  const s = await createStore({ file: path.join(dir, "db.json"), databaseUrl: "" });
  const db = await s.load();
  change(db);
  s.save(db); s.checkAll(true);
  await s.close();
}
test("coupon codes (B1-6): never the same code twice at one brand, and a checkout never takes another player's coupon", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-side-"));
  const draws = (...hex) => fs.writeFileSync(path.join(dir, "draws"), hex.join(" "));
  let side = await sideServer(dir, { preload: DRAWS_PRELOAD(dir) });
  try {
    const sb = side.base, sadmin = await side.admin(), A = "apple";
    const x = await player("code-x@test.local", sb), y = await player("code-y@test.local", sb);
    const pid = {};
    for (const [n, c] of [["x", x], ["y", y]]) pid[n] = (await call("/api/state", null, c, A, sb)).data.me.pid;
    // Rewards Shop (CRX-): Y's first draw is X's code, so Y gets another.
    draws("ababab", "ababab");
    const cx = (await call("/api/redeem", { itemId: "as2" }, x, A, sb)).data.code, cy = (await call("/api/redeem", { itemId: "as2" }, y, A, sb)).data.code;
    assert.equal(cx, "CRX-ABABAB");
    assert.notEqual(cy, cx, "a code already held at this brand is never given again");
    assert.match(cy, /^CRX-[0-9A-F]{6}$/);
    // Contest prizes (WIN-): two winners, the same first draw.
    const made = await call("/api/admin/contest", { name: "Code Cup", days: 7, entry: { type: "free" }, prizes: [{ upTo: 2, coins: 0, note: "Free case" }], scoring: { purchase: 10 }, quiz: { enabled: false } }, sadmin, A, sb);
    assert.equal(made.status, 200, JSON.stringify(made.data));
    const cup = (await call("/api/state", null, sadmin, A, sb)).data.contests.find((c) => c.name === "Code Cup").id;
    for (const c of [x, y]) {
      assert.equal((await call("/api/join", { contestId: cup }, c, A, sb)).status, 200);
      assert.equal((await call("/api/action", { type: "purchase", productId: "ap1" }, c, A, sb)).status, 200);
    }
    draws("cdcdcd", "cdcdcd");
    assert.equal((await call("/api/admin/contest/end", { id: cup }, sadmin, A, sb)).status, 200);
    const win = {};
    for (const [n, c] of [["x", x], ["y", y]]) win[n] = (await call("/api/state", null, c, A, sb)).data.me.coupons.find((k) => k.prize).code;
    assert.ok(Object.values(win).includes("WIN-CDCDCD"));
    assert.notEqual(win.x, win.y, "two winners never share a prize code");
    // Instant games (WIN- codes when the prize has no code pool of the brand's own): not a contest prize's code either.
    const spin = (await call("/api/admin/games", null, sadmin, A, sb)).data.games.spin;
    const set = await call("/api/admin/games", { game: "spin", config: { ...spin, on: true, cost: 1, daily: 50, segments: [{ label: "Try again", kind: "none", weight: 1 }, { label: "Gift", kind: "coupon", coupon: "Store gift", weight: 1000 }] } }, sadmin, A, sb);
    assert.equal(set.status, 200, JSON.stringify(set.data));
    draws("cdcdcd");
    let game = null;
    for (let i = 0; i < 5 && !game; i++) { const r = await call("/api/games/play", { game: "spin" }, x, A, sb); assert.equal(r.status, 200); if (r.data.prize.kind === "coupon") game = r.data.prize.code; }
    assert.match(game, /^WIN-[0-9A-F]{6}$/);
    assert.ok(!Object.values(win).includes(game), "a game's code is never a prize code already given");
    const key = (await call("/api/admin/api/key/new", { label: "Store" }, sadmin, A, sb)).data.key;
    // Codes two players got before codes were checked (made here by hand): the store's checkout picks the right one.
    await side.stop();
    await editSideDb(dir, (db) => {
      const u = (email) => Object.values(db.users).find((v) => v.email === email).wallets.apple.coupons;
      Object.assign(u("code-x@test.local").find((k) => k.code === "CRX-ABABAB"), { status: "used", usedAt: Date.now(), orderId: "o-1" });
      u("code-y@test.local").find((k) => k.code === cy).code = "CRX-ABABAB";
      u("code-y@test.local").find((k) => k.prize).code = win.x;
    });
    side = await sideServer(dir, { preload: DRAWS_PRELOAD(dir) });
    const api = async (method, p, body) => { const r = await fetch(side.base + "/api/v1" + p, { method, headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, data: await r.json().catch(() => null) }; };
    const check = await api("GET", "/brand/coupons?code=CRX-ABABAB");
    assert.equal(check.status, 200);
    assert.deepEqual([check.data.status, check.data.player.id], ["issued", pid.y], "the one not used yet: Y's");
    const retry = await api("POST", "/brand/coupons/redeem", { code: "CRX-ABABAB", orderId: "o-1" });
    assert.deepEqual([retry.status, retry.data.duplicate, retry.data.player.id], [200, true, pid.x], "a retry of X's order is X's coupon, and changes nothing");
    const used = await api("POST", "/brand/coupons/redeem", { code: "CRX-ABABAB", orderId: "o-2", amount: 10 });
    assert.deepEqual([used.status, used.data.status, used.data.orderId, used.data.player.id], [200, "used", "o-2", pid.y], JSON.stringify(used.data));
    assert.equal((await api("POST", "/brand/coupons/redeem", { code: "CRX-ABABAB", orderId: "o-3" })).status, 409, "both used now");
    // Two unused coupons with one code: refused, never a guess.
    assert.equal((await api("GET", `/brand/coupons?code=${win.x}`)).status, 409);
    assert.equal((await api("POST", "/brand/coupons/redeem", { code: win.x, orderId: "o-4" })).status, 409);
    for (const c of [x, y]) assert.equal((await call("/api/state", null, c, A, side.base)).data.me.coupons.find((k) => k.code === win.x).status, "issued", "neither was marked used");
    assert.equal((await call("/api/health", null, null, null, side.base)).data.unmarked, 0);
  } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("admin products (B2-11): saving a product keeps the cents in its price", async () => {
  const brand = (await call("/api/super/brand/new", { name: "Cents Store" }, admin)).data.id;
  assert.equal((await call("/api/admin/product", { name: "Echo Dot", price: "49.99", details: "Smart speaker" }, admin, brand)).status, 200);
  let p = (await state(null, brand)).products.find((x) => x.name === "Echo Dot");
  assert.equal(p.price, 49.99);
  // An edit that changes only the details sends the price back as the form shows it.
  assert.equal((await call("/api/admin/product", { id: p.id, name: p.name, price: String(p.price), details: "Smart speaker, 5th generation" }, admin, brand)).status, 200);
  p = (await state(null, brand)).products.find((x) => x.id === p.id);
  assert.deepEqual([p.price, p.details], [49.99, "Smart speaker, 5th generation"]);
  assert.equal((await call("/api/admin/product", { id: p.id, name: p.name, price: "12.5" }, admin, brand)).status, 200);
  assert.equal((await state(null, brand)).products.find((x) => x.id === p.id).price, 12.5);
  assert.match(readPage("app/admin.html"), /id="pr-price" type="number" min="0" step="0\.01"/, "the price field takes cents");
});

test("My Profile (B1-16): 'Coins won in prizes' counts contest prizes only, never Spin Wheel or Scratch Card wins", async () => {
  const lucky = await player("lucky-spin@test.local");
  const page = readPage("app/index.html");
  const profile = (st) => {
    const els = {};
    new Function("D", "$", "C", "timeLeft", "agoText", "PH", `const choicesCard = () => ""; ${page.match(/^const esc = .*$/m)[0]}\n${page.match(/^const fmt = .*$/m)[0]}\n${pageFunction("app/index.html", "renderProfile")}\nrenderProfile();`)(
      st, (id) => (els[id] ??= {}), (id) => st.contests.find((c) => c.id === id), () => "", () => "", []);
    return els.profilebody.innerHTML.match(/Coins won in prizes<\/td><td><b>([^<]*)<\/b>/)[1];
  };
  const save = (config) => call("/api/admin/games", { game: "spin", config }, admin, "apple");
  const original = structuredClone((await call("/api/admin/games", null, admin, "apple")).data.games.spin);
  try {
    assert.equal((await save({ ...original, cost: 1, daily: 50, budget: 100000, generous: true, segments: [{ label: "Try again", kind: "none", weight: 1 }, { label: "10 coins", kind: "coins", coins: 10, weight: 1000 }] })).status, 200);
    let won = 0;
    for (let i = 0; i < 5 && !won; i++) { const r = await call("/api/games/play", { game: "spin" }, lucky, "apple"); assert.equal(r.status, 200); won = r.data.prize.coins; }
    assert.equal(won, 10);
  } finally { assert.equal((await save(original)).status, 200); }
  const apple = await state(lucky, "apple");
  assert.equal(apple.me.stats.prizeCoins, 0, "a game win isn't a contest prize");
  assert.equal(profile(apple), "0");
  // A contest prize counts.
  const id = await launch(admin, "Prize Count", { scoring: { purchase: 10 }, prizes: [{ upTo: 1, coins: 250 }] });
  assert.equal((await call("/api/join", { contestId: id }, lucky)).status, 200);
  assert.equal((await call("/api/action", { type: "purchase", productId: (await state(lucky)).products[5].id }, lucky)).status, 200);
  assert.equal((await call("/api/admin/contest/end", { id }, admin)).status, 200);
  const glow = await state(lucky);
  assert.equal(glow.me.stats.prizeCoins, 250);
  assert.equal(profile(glow), "250");
});

test("Reset demo data (B3-5) works like a first start: coin ledger, AI totals and every demo brand's contests", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-side-"));
  const side = await sideServer(dir);
  try {
    const sb = side.base;
    assert.equal((await call("/api/admin/reset", {}, await side.admin(), null, sb)).status, 200);
    const sadmin = await side.admin(); // a reset signs everyone out
    const p = await player("after-reset@test.local", sb);
    const first = await call("/api/state", null, p, "glowcart", sb);
    assert.equal(first.status, 200, "a new player's first page load");
    assert.equal(first.data.me.coins, 500, "welcome coins");
    const item = first.data.shop.find((i) => i.id === "s2");
    const r = await call("/api/redeem", { itemId: item.id }, p, "glowcart", sb);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const after = (await call("/api/state", null, p, "glowcart", sb)).data;
    assert.deepEqual([after.me.coins, after.me.coupons.map((k) => k.code), after.shop.find((i) => i.id === item.id).stock], [500 - item.cost, [r.data.code], item.stock - 1]);
    for (const brand of ["bonobos", "reformation", "nike", "amazon"]) assert.equal((await call("/api/state", null, null, brand, sb)).data.contests.length, 2, `${brand}'s demo contests`);
    assert.equal((await call("/api/admin/overview", null, sadmin, null, sb)).status, 200, "the admin panel's AI cost totals");
    const ledger = (await call("/api/super/overview", null, sadmin, null, sb)).data.ledger;
    assert.ok(ledger.checked > 0); assert.deepEqual(ledger.mismatches, []);
  } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("player page (B1-13): a failed quiz answer or results request leaves a way on; an unscratched card never holds back live updates", async () => {
  const page = readPage("app/index.html"), escSrc = page.match(/^const esc = .*$/m)[0];
  // Saving an answer fails: the error shows with Try again (the same answer) and Close.
  const fb = { innerHTML: "" }, opts = [0, 1, 2, 3].map(() => ({ disabled: false, classList: { add() {} } })), sent = [], toasts = [];
  let down = true;
  const quiz = new Function("api", "toast", "track", "$", "document", "setTimeout", "nextStep", `${escSrc}
    let QZ = { quizId: "q1", contestId: "c1", i: 0, correct: 0, answered: false, total: 2, log: [],
      questions: [{ question: "Q1?", options: ["a", "b", "c", "d"], category: "general" }, { question: "Q2?", options: ["a", "b", "c", "d"], category: "general" }] };
    ${pageFunction("app/index.html", "answer")}
    ${pageFunction("app/index.html", "retryAnswer")}
    return { answer, retryAnswer, QZ: () => QZ };`)(
    async (p, body) => { sent.push(body); if (down) throw new Error("Network error"); return { correct: true, correctIndex: 1, explanation: "because" }; },
    (m) => toasts.push(m), () => {}, (id) => (id === "qfeedback" ? fb : id.startsWith("opt") ? opts[Number(id.slice(3))] : null),
    { querySelectorAll: () => opts }, () => 0, () => {});
  await quiz.answer(1);
  assert.deepEqual(toasts, ["Network error"]);
  assert.match(fb.innerHTML, /Network error/); assert.match(fb.innerHTML, /onclick="retryAnswer\(1\)"/); assert.match(fb.innerHTML, /onclick="closeQuiz\(\)"/);
  down = false;
  await quiz.retryAnswer(1);
  assert.deepEqual(sent.map((b) => b.choice), [1, 1], "Try again sends the same answer");
  assert.equal(quiz.QZ().correct, 1); assert.match(fb.innerHTML, /Correct/);
  // Getting the results fails: Try again works, and so does See results.
  const modal = [];
  let finishDown = true;
  const fin = new Function("api", "toast", "track", "refresh", "C", "quizModal", `${escSrc}
    let QZ = { quizId: "q1", contestId: "c1", moving: true, log: [] };
    ${pageFunction("app/index.html", "finishQuiz")}
    ${pageFunction("app/index.html", "retryFinish")}
    return { finishQuiz, retryFinish, QZ: () => QZ };`)(
    async () => { if (finishDown) throw new Error("Signed out"); return { correct: 2, total: 2, perfect: true, points: 20, playsLeft: 1 }; },
    () => {}, () => {}, () => {}, () => ({ id: "c1", name: "Cup" }), (html) => modal.push(html));
  await fin.finishQuiz();
  assert.equal(fin.QZ().moving, false, "See results works again");
  assert.match(modal.at(-1), /Signed out/); assert.match(modal.at(-1), /onclick="retryFinish\(\)"/);
  finishDown = false;
  await fin.retryFinish();
  assert.match(modal.at(-1), /Perfect score/);
  // Scratch card bought, not scratched yet: the balance shown is the new one, and live updates wait only while it's on screen.
  let gamesShown = true;
  const els = { bal: { textContent: "" }, "s-games": { classList: { contains: (c) => c === "on" && gamesShown } } };
  const g = new Function("api", "toast", "render", "scratchCard", "$", "fmt", "document", `
    let D = { me: { coins: 100 }, games: [{ id: "scratch", segments: [] }] }, GM = null, wheelTurn = 0, QZ = null, AD = null;
    ${pageFunction("app/index.html", "playGame")}
    ${page.match(/^const busy = .*$/m)[0]}
    return { playGame, busy, D: () => D, GM: () => GM };`)(
    async () => ({ index: 1, prize: { kind: "coins", coins: 5 }, me: { coins: 103 }, games: [] }), () => {}, () => {}, () => {},
    (id) => els[id] || null, String, { hidden: false, activeElement: null });
  await g.playGame("scratch");
  assert.equal(g.D().me.coins, 103, "a re-render before the card is scratched shows the balance after the play");
  assert.ok(g.GM(), "the card is still to be scratched");
  assert.ok(g.busy(), "live updates wait while the card is on screen");
  gamesShown = false;
  assert.ok(!g.busy(), "but not once the player has gone to another screen");
});

test("player page (B1-15): live updates the server refuses (too many open pages) catch up and try again later", () => {
  const made = [], timers = [], refreshed = [];
  class FakeES { constructor(url) { this.url = url; this.readyState = 0; made.push(this); } addEventListener() {} }
  FakeES.CLOSED = 2;
  new Function("window", "EventSource", "document", "$", "setTimeout", "liveRefresh", `let liveWaiting = false;
    ${pageFunction("app/index.html", "startLive")}
    startLive();`)({ EventSource: FakeES }, FakeES, { addEventListener() {} }, () => null, (f, ms) => timers.push({ f, ms }), () => refreshed.push(1));
  assert.equal(made.length, 1);
  made[0].readyState = 0; made[0].onerror(); // dropped: the browser reconnects by itself
  assert.equal(timers.length, 0);
  made[0].readyState = FakeES.CLOSED; made[0].onerror(); // refused (429): the browser never retries that
  assert.equal(timers.length, 1, "the page tries again itself");
  assert.ok(timers[0].ms >= 30_000 && timers[0].ms <= 120_000, `in about a minute, not at once (${timers[0].ms} ms)`);
  timers[0].f();
  assert.equal(refreshed.length, 1, "and catches up on what changed meanwhile");
  assert.deepEqual(made.map((e) => e.url), ["/api/live", "/api/live"]);
});
// Last: STORE_VERIFY checks that the server marked each changed player, session and review.
test("storage and boards: no unmarked changes, no stale leaderboards", async () => {
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await call("/api/health")).data.unmarked, 0, "see [store] unmarked change lines above");
  assert.equal((await call("/api/health")).data.staleBoards, 0, "see [boards] stale lines above: a change to a board without touchBoard()");
});
test("/super Export CSV: text that starts like a formula is written as text (CSV injection)", () => {
  const src = fs.readFileSync(path.join(ROOT, "app/super.html"), "utf8").match(/^function csvCell\(v\) \{.*\}$/m)?.[0];
  assert.ok(src, "csvCell in app/super.html");
  const csvCell = new Function(`${src}; return csvCell;`)();
  for (const bad of ['=HYPERLINK("http://x","Acme")', "+1+1", "-2+3", "@SUM(A1)", "\tTab", "\rCR"])
    assert.equal(csvCell(bad), `"'${bad.replace(/"/g, '""')}"`, bad);
  assert.equal(csvCell("Acme Shoes"), '"Acme Shoes"');
  assert.equal(csvCell('Say "hi"'), '"Say ""hi"""');
  assert.equal(csvCell(-5), '"-5"', "numbers stay numbers");
  assert.equal(csvCell(null), '""');
});

const readPage = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
function pageFunction(file, name) {
  const source = readPage(file).match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, "m"))?.[0];
  assert.ok(source, `${name} in ${file}`);
  return source;
}
function pageElements() {
  const elements = {};
  return (id) => (elements[id] ??= {});
}

test("refresh clears drafts when the account changes and identifies only the brand player ID", async () => {
  const me = { pid: "player-id", name: "Test Shopper", email: "shopper@test.local" };
  let currentPlayer = me;
  const calls = [];
  const page = new Function("api", "posthog", "render", "checkIn", `
    let D, ME, identified, checkedIn, checkOpen = "", PS = {}, analytics = "", asking = null, choicesSaved = 0, pendingJoin = null;
    const asksFirst = () => false, startPosthog = () => {};
    ${pageFunction("app/index.html", "startAnalytics")}
    ${pageFunction("app/index.html", "refresh")}
    return { refresh, drafts: () => PS };
  `)(async () => ({ contests: [], me: currentPlayer, brand: { demo: true } }), { identify: (...args) => calls.push(args) }, () => {}, () => {});
  await page.refresh();
  page.drafts().p1 = { draft: "Still editing" };
  await page.refresh();
  assert.equal(page.drafts().p1.draft, "Still editing");
  currentPlayer = { ...me, pid: "other-player" };
  await page.refresh();
  assert.deepEqual(page.drafts(), {});
  assert.deepEqual(calls, [[me.pid], [currentPlayer.pid]]);
});

test("PostHog masks click text and replay text on public pages and disables admin replay", () => {
  for (const file of ["app/index.html", "app/admin.html", "docs/index.html", "docs/prototype.html"]) {
    // The player page starts it from a function, once it knows whose League it is (demo brands: startPosthog(null)).
    const init = file === "app/index.html" ? `${pageFunction(file, "startPosthog")}; startPosthog(null);` : readPage(file).match(/^\s*posthog\.init\([\s\S]*?(?=<\/script>)/m)?.[0];
    assert.ok(init, `PostHog initialization in ${file}`);
    let options;
    new Function("posthog", init)({ init: (_, config) => { options = config; } });
    assert.equal(options.mask_all_text, true, `${file} click text`);
    if (file === "app/admin.html") {
      assert.equal(options.disable_session_recording, true, `${file} replay`);
    } else {
      assert.equal(options.session_recording?.maskTextSelector, "*", `${file} replay text`);
      assert.equal(options.session_recording?.maskAllInputs, true, `${file} replay inputs`);
    }
  }
});

test("player help shows the quiz timer, brand time zone and demo copy for demo brands", () => {
  const renderHelp = new Function("D", "$", "esc", "MODES", `${pageFunction("app/index.html", "renderHelp")}; renderHelp();`);
  const brands = [
    { name: "New Brand", timeZone: "Europe/London", demo: false, real: false, pilotSafe: true },
    { name: "New Brand", timeZone: "Europe/London", demo: false, real: false, pilotSafe: false },
    { name: "GlowCart", timeZone: "Asia/Kolkata", demo: true, real: false, pilotSafe: false },
    { name: "Apple", timeZone: "America/New_York", demo: true, real: true, pilotSafe: false },
    { name: "Prospect", timeZone: "America/New_York", demo: false, privateDemo: true, real: true, pilotSafe: true },
  ];
  for (const brand of brands) {
    const $ = pageElements();
    renderHelp({ brand, contests: [], actions: {}, products: [], shop: [], maxActiveContests: 5 }, $, String, {});
    const help = $("howtobody").innerHTML, about = $("aboutbody").innerHTML;
    assert.equal(help.match(/20 seconds per question/gi)?.length, 2, "both quiz descriptions show the timer");
    assert.ok(help.includes(brand.timeZone), `${brand.name} streak uses ${brand.timeZone}`);
    assert.ok(!/no timer|india time/i.test(help), "help omits outdated timer and time zone copy");
    assert.ok(about.includes("no purchase necessary"));
    assert.equal(/can see your email|date of birth/.test(help), !brand.demo && !brand.privateDemo, `${brand.name}: only a client brand sees emails and asks for age`);
    assert.equal(about.includes("Product page and build log"), brand.demo);
    assert.equal(about.includes('href="https://building-with-ai-f26.github.io/yg1821-gamifiedecomm/"'), brand.demo);
    if (brand.demo) {
      assert.ok(about.includes("About this demo") && about.includes("Built as a class project"), `${brand.name} demo disclosure`);
      assert.ok(about.includes(brand.real ? "a real brand used as a demo" : "a fictional brand"), `${brand.name} brand disclosure`);
    } else if (!brand.privateDemo) {
      assert.ok(about.includes("About this League") && !/fictional|class project|about this demo/i.test(about),
        `new brand copy with pilot-safe ${brand.pilotSafe ? "on" : "off"}`);
    }
  }
});

test("admin Reports labels coin activity with the selected brand time zone", () => {
  const renderReports = new Function("R", "O", "$", "esc", "fmt", `${pageFunction("app/admin.html", "renderReports")}; renderReports();`);
  const report = { coins: {}, days: [{ day: "2026-12-15", given: 500, spent: 0 }], couponTotals: {}, actions: {}, kinds: [], earn: [], winners: [], coupons: [] };
  for (const timeZone of ["Europe/London", "Asia/Kolkata"]) {
    const $ = pageElements();
    renderReports(report, { brand: { timeZone } }, $, String, String);
    const days = $("rp-days").innerHTML;
    assert.ok(days.includes(timeZone), `coin activity shows ${timeZone}`);
    assert.ok(!days.includes("India time"));
  }
});

// ----- Data safety (Dec 24 review: B3-1, B3-4, B2-10, B2-13, B2-14, B1-14) -----
// Postgres refuses a NUL character and half of a 2-part character (a lone surrogate, e.g. what .slice() leaves when it
// cuts an emoji in two). One such value in one row used to make every save fail until the next restart lost them all.
// JSON.stringify writes those two as \u0000 and \ud8xx-\udfxx escapes: none may ever reach the database.
const hasBadText = (v) => /\\u(?:0000|d[89a-f][0-9a-f]{2})/i.test(JSON.stringify(v));
const ASTRAL = "\u{20000}"; // a rare Chinese letter: 1 character, 2 JavaScript characters
const CODER = "\u{1F469}‍\u{1F4BB}"; // the woman-technologist emoji: 3 characters, 5 JavaScript characters
async function savedRow(kind, id) {
  await new Promise((r) => setTimeout(r, 300)); // saves are written in batches
  if (PG) return (await pgQuery("select data from app_row where kind = $1 and id = $2", [kind, id])).rows[0]?.data;
  const db = readFileDb(DB_FILE);
  return kind === "brand" ? db.brands[id] : kind === "user" ? db.users[id] : db.contests.find((c) => c.id === id);
}

test("data safety: names and admin text keep whole characters, never a NUL or half an emoji, and survive a restart", async () => {
  const shopper = await player("text-safety@test.local"), other = await player("text-safety-2@test.local");
  const named = await call("/api/profile", { name: "a" + ASTRAL.repeat(12) }, shopper);
  assert.equal(named.status, 200, JSON.stringify(named.data));
  assert.equal(named.data.name, "a" + ASTRAL.repeat(12), "13 characters fit in 24: cut by characters, never in half");
  const brand = (await call("/api/super/brand/new", { name: "Text Safety", industry: "Tech\u0000 gear", market: "m".repeat(39) + "😀" }, admin)).data.id;
  const ok = async (p, body) => { const r = await call(p, body, admin, brand); assert.equal(r.status, 200, `${p}: ${JSON.stringify(r.data)}`); };
  await ok("/api/admin/brand", { name: "Text Safety", industry: "Tech", market: "US", currency: "USD", facts: ["Fact one\u0000", "Fact two " + "😀".repeat(130), "Fact three"], tagline: "t".repeat(79) + "😀" });
  await ok("/api/admin/product", { name: "Coding Kit", emoji: CODER, price: 10, category: "k".repeat(29) + "😀", details: "d".repeat(399) + "😀" });
  await ok("/api/admin/shop", { name: "Sticker\u0000", emoji: CODER, category: "x".repeat(19) + "😀", cost: 10, stock: 5 });
  await ok("/api/admin/ad", { name: "a".repeat(59) + "😀", creative: { type: "card", emoji: CODER, headline: "h".repeat(59) + "😀", body: "b".repeat(159) + "😀", cta: "c".repeat(23) + "😀", url: "https://example.com/" } });
  await ok("/api/admin/contest", { name: "Cup\u0000 Final", desc: "x".repeat(199) + "😀", days: 7, prizes: [{ upTo: 1, coins: 10, note: "a" + "🏆".repeat(40), kind: "goodie" }], scoring: { rating: 3 } });
  await ok("/api/admin/codes", { name: "p".repeat(39) + "😀", codes: "CODE-1\nCODE-2\nCODE-3" });
  await pass(other, brand);
  const st = await state(other, brand), ov = (await call("/api/admin/overview", null, admin, brand)).data;
  assert.ok(!hasBadText(st) && !hasBadText(ov), "nothing the player page or admin panel gets has a NUL or half a character");
  const product = st.products.find((p) => p.name === "Coding Kit"), contest = st.contests.find((c) => c.name === "Cup Final");
  assert.equal(product.emoji, CODER, "the emoji is kept whole (it used to keep 4 JavaScript characters: half of the last one)");
  assert.equal(product.details, "d".repeat(399) + "😀");
  assert.equal(st.shop[0].emoji, CODER); assert.equal(st.shop[0].name, "Sticker");
  assert.equal(contest.desc, "x".repeat(199) + "😀");
  assert.equal(contest.prizes[0].note, "a" + "🏆".repeat(40));
  assert.equal(st.brand.facts, undefined, "players never get the facts"); assert.equal(ov.brand.facts[0], "Fact one"); assert.equal(ov.brand.facts[1], "Fact two " + "😀".repeat(130));
  assert.equal(ov.ads[0].creative.emoji, CODER);
  // Another player acts after the bad text: on Postgres, every save used to fail from here on, and a restart lost it all.
  assert.equal((await call("/api/join", { contestId: contest.id }, other, brand)).status, 200);
  const rated = await call("/api/action", { type: "rating", productId: product.id, stars: 4 }, other, brand);
  assert.equal(rated.status, 200, JSON.stringify(rated.data));
  assert.equal(rated.data.me.joined[contest.id].points, 3);
  for (const [kind, id] of [["brand", brand], ["contest", contest.id], ["user", await userKey("text-safety@test.local")]]) {
    const row = await savedRow(kind, id);
    assert.ok(row, `${kind} ${id} was saved`);
    assert.ok(!hasBadText(row), `${kind} ${id} has no NUL or half character`);
  }
  await stop(); await start();
  const again = await state(other, brand);
  assert.equal(again.me.joined[contest.id]?.points, 3, "the other player's join and points survive a restart");
  assert.equal(again.products.find((p) => p.id === product.id).emoji, CODER);
  assert.equal((await me(shopper)).name, "a" + ASTRAL.repeat(12));
});

test("data safety: the client API stores whole characters (catalog, order ids, metadata, key labels)", async () => {
  const brand = (await call("/api/super/brand/new", { name: "Api Text Safety" }, admin)).data.id;
  const key = (await call("/api/admin/api/key/new", { label: "l".repeat(39) + "😀" }, admin, brand)).data.key;
  const sync = await v1("PUT", "/api/v1/brand/catalog", key, { products: [{ id: "kit-1", name: "Kit\u0000", emoji: CODER, price: 5, category: "c".repeat(29) + "😀", details: "d".repeat(399) + "😀" }] });
  assert.equal(sync.status, 200, JSON.stringify(sync.data));
  const buy = await v1("POST", "/api/v1/brand/purchases", key, { orderId: "o".repeat(79) + "😀", email: "nobody-text@test.local", productId: "kit-1" });
  assert.equal(buy.status, 200, JSON.stringify(buy.data));
  const link = await v1("POST", "/api/v1/brand/shoppers/token", key, { email: "api-text@test.local", metadata: { note: "a\u0000b", tag: "x\ud835" } });
  assert.equal(link.status, 200, JSON.stringify(link.data));
  const cookie = (await call("/api/auth/verify", { token: new URL(link.data.url).searchParams.get("token") })).cookie;
  assert.ok(cookie, "signed in from the store link");
  await pass(cookie);
  const row = await savedRow("brand", brand);
  assert.ok(row, "the brand was saved");
  assert.ok(!hasBadText(row), "no NUL or half character in the brand's row");
  assert.equal(row.products[0].emoji, CODER); assert.equal(row.products[0].name, "Kit");
  assert.equal(row.products[0].details, "d".repeat(399) + "😀");
  assert.equal(row.api.orders[0], "o".repeat(79) + "😀:kit-1", "the order id is cut by whole characters");
  const u = await savedUser("api-text@test.local");
  assert.deepEqual(u.wallets[brand].ext.metadata, { note: "ab", tag: "x�" }, "metadata text has no NUL or half character");
});

test("data safety: sign-in refuses an email with a NUL or half a character (it could stop every save)", async () => {
  for (const email of ["nul\u0000x@test.local", "half\ud835@test.local"]) {
    const r = await call("/api/auth/request", { email });
    assert.equal(r.status, 400, `${JSON.stringify(email)}: ${JSON.stringify(r.data)}`);
  }
});

test("data safety: storage never writes a NUL or half a character, whatever the server hands it", async () => {
  const file = path.join(DIR, "safety-net.json");
  const s = await createStore({ file });
  await s.load();
  const db = { users: { u_net: { key: "u_net", name: "a\ud835", ["note\u0000"]: "x\u0000y", list: ["\udc00ok"] } }, sessions: {}, reviews: {}, brands: {}, pools: {}, contests: [],
    loginCodes: { "nul\u0000@x.test": { tries: 0 } }, version: 18 };
  s.save(db); s.checkAll(true);
  await s.close();
  const text = fs.readFileSync(file, "utf8");
  assert.ok(!/\\u(?:0000|d[89a-f])/i.test(text), "the saved file has no NUL or lone half character");
  const back = readFileDb(file);
  assert.deepEqual(back.users.u_net, { key: "u_net", name: "a�", note: "xy", list: ["�ok"] });
  assert.deepEqual(Object.keys(back.loginCodes), ["nul@x.test"]);
  assert.equal(db.users.u_net.name, "a\ud835", "the server's own copy in memory is left as it is");
});

test("data safety: a row the database refuses is set aside alone; every other row is still saved", async () => {
  assert.equal(typeof storeLib.rowStore, "function", "lib/store.js exports rowStore for this test");
  const dataError = () => Object.assign(new Error("invalid input syntax for type json"), { code: "22P02" });
  const writes = [];
  let down = false;
  const s = storeLib.rowStore(async (changes, lines) => {
    if (down) throw new Error("connection refused"); // not a data error: nothing is set aside, all of it is tried again
    if (changes.some(([, id]) => id === "u_bad") || lines.some(([, r]) => r.bad)) throw dataError();
    writes.push(...changes.map(([k, id]) => `${k}:${id}`), ...lines.map(([k]) => `log:${k}`));
  }, false);
  const db = { users: { u_ok: { n: 1 }, u_bad: { n: 1 }, u_ok2: { n: 1 } }, sessions: {}, reviews: {}, brands: {}, pools: {}, contests: [] };
  s.attach(db);
  for (const id of ["u_ok", "u_bad", "u_ok2"]) s.mark("user", id);
  s.append("events", { ok: 1 }); s.append("events", { bad: 1 });
  await s.sync();
  assert.deepEqual(writes.sort(), ["log:events", "user:u_ok", "user:u_ok2"], "the good rows and log line are saved");
  assert.equal(s.stats.failed, 1); assert.equal(s.stats.setAside, 2, "the bad row and the bad log line are set aside");
  assert.equal(s.stats.failingSince, null, "everything that can be stored is stored");
  writes.length = 0;
  s.mark("user", "u_ok"); db.users.u_ok.n = 2;
  await s.sync();
  assert.deepEqual(writes, ["user:u_ok"], "the set-aside row isn't tried again until it changes");
  // A database that is down is not a bad row: everything is kept and saved once it's back.
  writes.length = 0; down = true;
  db.users.u_ok2.n = 2; s.mark("user", "u_ok2");
  await s.sync();
  assert.equal(s.stats.setAside, 2, "nothing more set aside");
  assert.ok(Date.now() - s.stats.failingSince < 5000, "failing since now");
  down = false;
  await s.sync();
  assert.equal(s.stats.failingSince, null);
  assert.deepEqual(writes, ["user:u_ok2"], "saved once the database is back");
});

test("data safety: /api/health shows failed saves and set-aside rows", async () => {
  const h = (await call("/api/health")).data;
  assert.equal(h.failedSaves, 0); assert.equal(h.rowsSetAside, 0);
});

test("data safety (Postgres): a row Postgres refuses is set aside and the rest of the batch is saved", { skip: !PG && "needs TEST_DATABASE_URL" }, async () => {
  await stop();
  const s = await createStore({ databaseUrl: PG });
  try {
    const db = await s.load();
    // Row ids are made by the server, so this never happens in the app; Postgres refuses a NUL in a text column whatever
    // the JSON holds, which makes it a real "bad row" for the test.
    db.users.u_setaside_ok = { key: "u_setaside_ok", name: "ok" };
    db.users["u_setaside\u0000bad"] = { key: "bad", name: "bad" };
    s.mark("user", "u_setaside_ok"); s.mark("user", "u_setaside\u0000bad");
    await s.sync();
    assert.equal(s.stats.setAside, 1);
    assert.equal((await pgQuery("select count(*)::int as n from app_row where kind = 'user' and id = 'u_setaside_ok'")).rows[0].n, 1, "the good row was saved");
  } finally {
    await s.close();
    await pgQuery("delete from app_row where kind = 'user' and id = 'u_setaside_ok'");
    await start();
  }
});

test("deploy overlap (Postgres): rows the old copy saves while the new copy starts are taken in before it goes live", { skip: !PG && "needs TEST_DATABASE_URL" }, async () => {
  await stop();
  const s = await createStore({ databaseUrl: PG });
  try {
    await s.load();
    // The old copy saves a row (and announces it) after the new copy read every row, before it starts listening.
    const row = { key: "u_gapcheck", name: "Saved by the old copy" };
    const { default: pg } = await import("pg");
    const c = new pg.Client({ connectionString: PG }); await c.connect();
    await c.query("begin");
    await c.query("insert into app_row (kind, id, data) values ('user', 'u_gapcheck', $1::jsonb) on conflict (kind, id) do update set data = excluded.data", [JSON.stringify(row)]);
    await c.query("select pg_notify('crx_rows', $1)", [JSON.stringify({ from: "oldcopy", rows: [["user", "u_gapcheck"]] })]);
    await c.query("commit");
    await c.end();
    await new Promise((r) => setTimeout(r, 300));
    const heard = [];
    await s.listen((rows) => heard.push(...rows));
    assert.deepEqual(heard, [["user", "u_gapcheck", row]], "the new copy took in the old copy's row when it started listening");
  } finally {
    await s.close();
    await pgQuery("delete from app_row where kind = 'user' and id = 'u_gapcheck'");
    await start();
  }
});

test("built-in names (B2-10): a catalog product id like 'constructor' is refused and never breaks the brand's page", async () => {
  const brand = (await call("/api/super/brand/new", { name: "Proto Catalog" }, admin)).data.id;
  const key = (await call("/api/admin/api/key/new", { label: "Store" }, admin, brand)).data.key;
  for (const id of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
    const r = await v1("PUT", "/api/v1/brand/catalog", key, { products: [{ id, name: "Odd", price: 1 }, { id: "shoe-1", name: "Shoe", price: 2 }] });
    assert.equal(r.status, 400, `${id}: ${JSON.stringify(r.data)}`);
    assert.equal((await call("/api/state", null, null, brand)).status, 200, `${id}: the League page still works`);
  }
  assert.equal((await call("/api/admin/overview", null, admin, brand)).status, 200);
});

test("built-in names (B2-13): a brand name like 'constructor' is 'League not found', with no junk wallet", async () => {
  const shopper = await player("proto-brand@test.local");
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.equal((await call("/api/redeem", { itemId: "s1" }, shopper, name)).status, 404, `${name}: redeem`);
    assert.equal((await call("/api/checkin", {}, shopper, name)).status, 404, `${name}: check-in`);
    assert.equal((await call(`/api/state?brand=${encodeURIComponent(name)}`, null, shopper)).status, 404, `${name}: state`);
  }
  assert.equal((await fetch(BASE + "/b/constructor")).status, 404, "/b/constructor is the 'League not found' page");
  assert.equal((await fetch(BASE + "/embed/constructor")).status, 404);
  const u = await savedUser("proto-brand@test.local");
  assert.deepEqual(Object.keys(u.wallets || {}).filter((b) => !/^[a-z0-9-]+$/.test(b)), [], "no wallet named 'undefined'");
  assert.ok(!("undefined" in (u.wallets || {})));
  // Admin choices from a fixed list ignore built-in names too.
  const brand = (await call("/api/super/brand/new", { name: "Proto Choices" }, admin)).data.id;
  assert.equal((await call("/api/admin/brand", { name: "Proto Choices", industry: "x", market: "y", currency: "constructor", facts: ["a", "b", "c"] }, admin, brand)).status, 200);
  assert.equal((await state(null, brand)).brand.currency, "USD", "currency 'constructor' isn't taken");
  assert.equal((await call("/api/admin/contest", { name: "Proto Quiz", days: 7, quiz: { enabled: true, topic: "toString" } }, admin, brand)).status, 200);
  const c = (await state(null, brand)).contests.find((x) => x.name === "Proto Quiz");
  assert.ok(Object.hasOwn((await state(null, brand)).topics, c.quiz.topic), `topic ${c.quiz.topic} is a real topic`);
  assert.equal((await call("/api/admin/reviews/delete", { id: "constructor" }, admin, brand)).status, 404);
  assert.equal((await call("/api/health")).data.unmarked, 0, "every player these tests changed was marked");
});

test("player page (B2-14): a product's emoji is escaped like every other field", () => {
  const page = readPage("app/index.html");
  const card = page.match(/<div class="card prod"><div class="img">\$\{([^}]*)\}<\/div>/);
  assert.ok(card, "the product card");
  assert.equal(card[1], "esc(p.emoji)");
});

test("player page (B1-14): a Rewards Shop category with an apostrophe opens its tab and runs nothing else", () => {
  const page = readPage("app/index.html");
  const esc = page.match(/^const esc = .*$/m)[0];
  const tab = page.match(/cats\.map\(\(k\) => (`[^`]*`)\)\.join\(""\)/)?.[1];
  assert.ok(tab, "the category tab template");
  const make = new Function("cats", "shopCat", `${esc}\nreturn cats.map((k) => ${tab});`);
  const cats = ["All", "Men's", "x';redeem('s5')//"];
  const decode = (s) => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  make(cats, "All").forEach((html, i) => {
    const attrs = Object.fromEntries([...html.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, decode(v)]));
    const dataset = Object.fromEntries(Object.entries(attrs).filter(([k]) => k.startsWith("data-")).map(([k, v]) => [k.slice(5), v]));
    const calls = [], scope = { shopCat: "All" };
    // The browser runs onclick with `this` = the button; shopCat, render and redeem are the page's.
    assert.doesNotThrow(() => new Function("scope", "render", "redeem", `with (scope) { ${attrs.onclick} }`)
      .call({ dataset }, scope, () => calls.push("render"), () => calls.push("redeem")), cats[i]);
    assert.equal(scope.shopCat, cats[i], `the tab opens ${cats[i]}`);
    assert.deepEqual(calls, ["render"], `${cats[i]}: only render() runs`);
  });
});

// ----- Sign-in and admin fixes (Dec 24 review: B1-7, B2-3, B2-4, B2-6, B2-7, B2-8, B1-8, B1-9, B2-15) -----
const sideDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "credexon-side-"));
test("sign-in code (B1-7, B2-3): 10 wrong codes in a day turn codes off for that email; the emailed link still signs in", async () => {
  const email = "code-cap@test.local";
  const ask = async () => (await call("/api/auth/request", { email })).data;
  const wrongFor = (code) => String((Number(code) + 1) % 10000).padStart(4, "0");
  let last;
  for (let n = 0; n < 2; n++) { // two codes, 5 wrong tries each
    const r = await ask();
    for (let i = 0; i < 5; i++) last = await call("/api/auth/code", { email, code: wrongFor(r.devCode) });
  }
  assert.equal(last.status, 400);
  assert.match(last.data.error, /link in the email/, "the 10th wrong code tells the player to use the link");
  const r = await ask(); // a third code, still within the 3 per 15 minutes
  const right = await call("/api/auth/code", { email, code: r.devCode });
  assert.equal(right.status, 429, "even the right code is refused for the rest of the day: no more guessing");
  assert.match(right.data.error, /link in the email/);
  const v = await call("/api/auth/verify", { token: new URL(r.devLink).searchParams.get("token") });
  assert.equal(v.status, 200, "the emailed link still signs in: nobody is locked out");
  assert.equal((await me(v.cookie)).email, email);
  const other = (await call("/api/auth/request", { email: "code-cap-other@test.local" })).data;
  assert.equal((await call("/api/auth/code", { email: "code-cap-other@test.local", code: other.devCode })).status, 200, "other emails' codes still work");
});

test("sign-in (B2-3): when the sign-in email can't be sent, its code is dropped, so there's nothing to guess", async () => {
  const dir = sideDir();
  // A key with no sender address fails before any network call (lib/auth.js), like a Brevo outage.
  const side = await sideServer(dir, { env: { BREVO_API_KEY: "not-a-real-key", MAIL_FROM: "" } });
  try {
    assert.equal((await call("/api/auth/request", { email: "unsent@test.local" }, null, null, side.base)).status, 502);
    const guess = await call("/api/auth/code", { email: "unsent@test.local", code: "1234" }, null, null, side.base);
    assert.equal(guess.status, 400);
    assert.match(guess.data.error, /expired/, "no code waiting for guesses");
  } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("per-connection limits (B2-6): only the last X-Forwarded-For entry (added by Render's proxy) counts; a made-up first entry changes nothing", async () => {
  const dir = sideDir();
  const side = await sideServer(dir, { env: { TRUST_PROXY: "1" } }); // as in production
  const login = (i, xff) => fetch(side.base + "/api/auth/admin-login", { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": xff },
    body: JSON.stringify({ email: `nobody${i}@test.local`, password: "wrong" }) }).then((r) => r.status);
  try {
    const forged = [];
    for (let i = 0; i < 6; i++) forged.push(await login(i, `10.9.8.${i}, 203.0.113.50`));
    assert.deepEqual(forged, [401, 401, 401, 401, 401, 429], "a new made-up first entry each time doesn't get around the 5-tries limit");
    assert.equal(await login(9, "10.9.8.1, 203.0.113.51"), 401, "another real connection has its own allowance");
  } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("sign-in emails (B2-7): at most 10 a day to one address from one connection and 500 a day from one connection; the owner can still get one", { skip: process.platform === "win32" && "moves the server's clock with SIGUSR2" }, async () => {
  const dir = sideDir();
  // SIGUSR2 moves the server's clock 16 minutes on, past each 15-minute window.
  const clock = `let shift = 0; const real = Date.now; Date.now = () => real() + shift; process.on("SIGUSR2", () => { shift += 16 * 60_000; });`;
  const side = await sideServer(dir, { env: { TRUST_PROXY: "1" }, preload: clock });
  const later = async () => { side.signal("SIGUSR2"); await new Promise((r) => setTimeout(r, 150)); };
  const ask = (email, ip) => fetch(side.base + "/api/auth/request", { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": ip }, body: JSON.stringify({ email }) })
    .then(async (r) => ({ status: r.status, error: (await r.json()).error }));
  try {
    // One connection asking for one address: 3 per 15 minutes as before, and now at most 10 a day.
    const st = [];
    for (let w = 0; w < 4; w++) { for (let i = 0; i < 3; i++) st.push((await ask("inbox@test.local", "198.51.100.1")).status); await later(); }
    assert.deepEqual(st, [200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 429, 429]);
    const capped = await ask("inbox@test.local", "198.51.100.1");
    assert.equal(capped.status, 429); assert.match(capped.error, /to this address today/);
    assert.equal((await ask("inbox@test.local", "198.51.100.2")).status, 200, "the owner, on their own connection, still gets a sign-in email");
    // One connection asking for many addresses: 150 per 15 minutes as before, and now at most 500 a day.
    let sent = 0, refused;
    for (let w = 0; w < 4 && !refused; w++) {
      for (let i = 0; i < 150; i++) {
        const r = await ask(`many${w}-${i}@test.local`, "198.51.100.9");
        if (r.status === 200) sent++; else { assert.equal(r.status, 429); if (/today/.test(r.error)) { refused = r; break; } }
      }
      await later();
    }
    if (!refused) refused = await ask("many-last@test.local", "198.51.100.9");
    assert.equal(sent, 500);
    assert.equal(refused.status, 429); assert.match(refused.error, /from this connection today/);
    assert.equal((await ask("someone@test.local", "198.51.100.10")).status, 200, "other connections are unaffected");
  } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("admin Sign out (B2-4): ends /admin for an admin who signed in on the player app, and keeps the player app signed in", async () => {
  const pc = await player(ADMIN); // signed in on the player app: only the player cookie
  assert.equal((await call("/api/admin/overview", null, pc)).status, 200, "an admin's player sign-in opens /admin");
  assert.equal((await call("/api/super/overview", null, pc)).status, 200);
  assert.equal((await call("/api/auth/logout", { admin: true }, pc)).status, 200); // Sign out in /admin
  assert.equal((await call("/api/admin/overview", null, pc)).status, 401, "/admin is signed out");
  assert.equal((await call("/api/super/overview", null, pc)).status, 401);
  assert.equal((await me(pc)).email, ADMIN, "the player app stays signed in");
  const r = await call("/api/auth/request", { email: ADMIN });
  const back = await call("/api/auth/code", { email: ADMIN, code: r.data.devCode, admin: true });
  assert.equal((await call("/api/admin/overview", null, `${pc}; ${back.cookie}`)).status, 200, "signing in to /admin again works as usual");
});

test("webhooks (B2-8): loopback, private, link-local and metadata addresses and local names are refused; host names are checked when sending", async () => {
  const bad = ["https://127.0.0.2/", "https://0x7f000002/", "https://2130706434/", "https://127.1/", "https://[::1]/", "https://[::]/", "https://[::ffff:127.0.0.1]/",
    "https://[::ffff:a9fe:a9fe]/", "https://169.254.169.254/latest", "https://[fd00::1]/", "https://[fe80::1]/", "https://0.0.0.0/", "https://100.64.0.1/",
    "https://192.168.1.1/", "https://172.16.0.1/", "https://10.0.0.5/", "https://224.0.0.1/", "https://localhost/", "https://localhost./", "https://foo.localhost/",
    "https://printer.local/", "https://metadata.google.internal/", "https://intranet/", "http://example.com/hook"];
  for (const u of bad) assert.equal(brandApiLib.checkWebhookUrl(u), null, u);
  for (const u of ["https://example.com/hook", "https://8.8.8.8/x", "https://[2606:4700:4700::1111]/x", "https://hooks.example.co.uk/x"]) assert.ok(brandApiLib.checkWebhookUrl(u), u);
  assert.ok(brandApiLib.checkWebhookUrl("http://127.0.0.1:4000/h", { allowLocalHttp: true }), "local http only when testing on this machine");
  // A host name is checked at the addresses it resolves to, each time a webhook is sent (its DNS can change after saving).
  const resolveTo = (addrs) => new Promise((ok) => brandApiLib.makeSafeLookup((h, o, cb) => cb(null, addrs))("hooks.example.com", { all: true }, (err, list) => ok(err ? err.code : list)));
  assert.equal(await resolveTo([{ address: "10.0.0.5", family: 4 }]), "EPRIVATE");
  assert.equal(await resolveTo([{ address: "93.184.216.34", family: 4 }, { address: "::ffff:7f00:1", family: 6 }]), "EPRIVATE", "any private address refuses the host");
  assert.deepEqual(await resolveTo([{ address: "93.184.216.34", family: 4 }]), [{ address: "93.184.216.34", family: 4 }]);
  // The real sender: localhost resolves to this machine, so it never connects.
  assert.equal(await brandApiLib.postWebhook("https://localhost:9/hook", { body: "{}", headers: {} }).then(() => "sent", (e) => e.code), "EPRIVATE");
  for (const url of ["https://127.0.0.2/hook", "https://localhost./hook", "https://[::ffff:a9fe:a9fe]/"]) assert.equal((await call("/api/admin/api/webhook", { url }, admin, "amazon")).status, 400, url);
  // An address saved before this check is checked again when sending, and never connected to.
  let hits = 0;
  const tcp = net.createServer((s) => { hits++; s.destroy(); });
  await new Promise((r) => tcp.listen(0, "127.0.0.1", r));
  try {
    await stop();
    await editDb((db) => { db.brands.amazon.api ??= { keys: [] }; Object.assign(db.brands.amazon.api, { webhookUrl: `https://127.0.0.1:${tcp.address().port}/hook`, webhookSecret: "whsec_test" }); });
    await start();
    const t = await call("/api/admin/api/webhook/test", {}, admin, "amazon");
    assert.equal(t.status, 200); assert.equal(t.data.sent, false);
    assert.equal(hits, 0, "the server never connected to it");
  } finally {
    tcp.close();
    await call("/api/admin/api/webhook", { url: "" }, admin, "amazon");
  }
});

test("names (B1-8, B1-9): the name check never reveals an older player's email name; a player may pick their own email's first part", async () => {
  const old = await player("old.timer@test.local"), prober = await player("name-prober@test.local"), own = await player("own.part@test.local");
  const pick = await call("/api/profile", { name: "own.part" }, own);
  assert.equal(pick.status, 200);
  assert.equal(pick.data.name, "own.part", "the name they picked, not Player 12345");
  await me(old);
  await stop();
  await editDb((db) => { Object.values(db.users).find((u) => u.email === "old.timer@test.local").name = "old.timer"; }); // from before Dec 9
  await start();
  assert.match((await me(old)).name, /^Player \d{5}$/, "the old email-based name stays hidden");
  assert.equal((await me(own)).name, "own.part", "a picked name is still shown after a restart");
  const probe = await call("/api/profile", { name: "old.timer" }, prober);
  assert.equal(probe.status, 200, "'That name is taken' would reveal that someone with that email plays here");
  assert.equal((await call("/api/profile", { name: "own.part" }, prober)).status, 409, "a picked name is taken like any other");
  const id = await launch(admin, "Picked Names");
  assert.equal((await call("/api/join", { contestId: id }, own)).status, 200);
  const { products } = (await call("/api/state", null, own)).data;
  await call("/api/action", { type: "rating", productId: products[0].id, stars: 5 }, own);
  const board = (await call("/api/state", null, prober)).data.contests.find((c) => c.id === id).leaderboard;
  assert.ok(board.some((p) => p.name === "own.part"), "other players see the picked name");
  // The client API shows the brand the same names players see: the old email-based one stays hidden there too.
  const key = (await call("/api/admin/api/key/new", { test: true }, admin, "glowcart")).data.key;
  assert.match((await v1("GET", "/api/v1/brand/players?email=old.timer@test.local", key)).data.name, /^Player \d{5}$/);
  assert.equal((await v1("GET", "/api/v1/brand/players?email=own.part@test.local", key)).data.name, "own.part");
});

test("activity feed (B2-15): a brand admin sees only their brand's events, never what shared players did at other brands", async () => {
  const p = await player("two-brands@test.local");
  await call("/api/state", null, p, "amazon"); // opens an Amazon wallet, so Amazon's admin sees this player
  const ad = await call("/api/ads/start", {}, p, "glowcart");
  assert.equal(ad.status, 200, JSON.stringify(ad.data));
  await call("/api/ads/click", { viewId: ad.data.viewId }, p, "glowcart");
  const name = (await me(p)).name;
  const feed = async (brand) => (await call("/api/admin/overview", null, admin, brand)).data.recentEvents.filter((e) => e.user === name).map((e) => e.type);
  const amazon = await feed("amazon");
  assert.ok(amazon.includes("wallet_opened"), "Amazon's own events are there");
  assert.deepEqual(amazon.filter((t) => t !== "wallet_opened"), [], "no ads, sign-ins or registrations from elsewhere");
  const glow = await feed("glowcart");
  assert.ok(glow.includes("ad_served") && glow.includes("ad_clicked"), "GlowCart sees its own ad events");
  assert.equal((await call("/api/health")).data.unmarked, 0, "every player and session these tests changed was marked");
});

// ----- Quiz: one question at a time (B1-3), no set from old facts in a cleared pool (B3-3) -----
// Answers an open quiz to the end the way the page does: the question on screen, then POST /api/quiz/next for the next
// one, which the server sends only when its clock starts (B1-3). pick(question) -> choice. Returns the questions shown.
async function answerAll(cookie, s, pick, base = BASE) {
  const shown = [];
  for (let i = s.answered.length; i < s.total; i++) {
    const q = i === s.answered.length ? s.questions[i] : (await call("/api/quiz/next", { quizId: s.quizId, index: i }, cookie, null, base)).data.question;
    shown.push(q);
    const r = await call("/api/quiz/answer", { quizId: s.quizId, index: i, choice: pick(q) }, cookie, null, base);
    assert.equal(r.status, 200, JSON.stringify(r.data));
  }
  return shown;
}
test("quiz: the page gets each question only when its clock starts, so later questions can't be read ahead (B1-3)", async () => {
  const p = bigCookies[13];
  assert.equal((await call("/api/join", { contestId: quizId }, p)).status, 200);
  const texts = (x) => JSON.stringify(x).match(/Test question \d+\?/g) || [];
  const s = (await call("/api/quiz/start", { contestId: quizId }, p)).data;
  assert.equal(s.total, 3, "the page knows how many questions there are");
  assert.deepEqual(texts(s), [s.questions[0].question], "only the first question at the start");
  const a0 = (await call("/api/quiz/answer", { quizId: s.quizId, index: 0, choice: RIGHT(s.questions[0]) }, p)).data;
  assert.equal(a0.correct, true); assert.deepEqual(texts(a0), [], "an answer's result doesn't carry the next question");
  assert.equal((await call("/api/quiz/next", { quizId: s.quizId, index: 2 }, p)).status, 400, "not the question after the next");
  // The next question comes with its clock, without its answer key.
  const n1 = (await call("/api/quiz/next", { quizId: s.quizId, index: 1 }, p)).data;
  assert.equal(n1.secondsLeft, 2);
  assert.deepEqual(Object.keys(n1.question).sort(), ["category", "difficulty", "options", "question"]);
  assert.notEqual(n1.question.question, s.questions[0].question);
  // Play again, a refresh or close and come back: the questions answered and the one on screen, nothing after it.
  const back = (await call("/api/quiz/start", { contestId: quizId }, p)).data;
  assert.equal(back.resumed, true); assert.equal(back.total, 3); assert.equal(back.answered.length, 1);
  assert.deepEqual(back.questions, [s.questions[0], n1.question]);
  assert.deepEqual(texts(back), [s.questions[0].question, n1.question.question]);
  assert.equal((await call("/api/quiz/answer", { quizId: s.quizId, index: 1, choice: (RIGHT(n1.question) + 1) % 4 }, p)).data.correct, false);
  // A resume counts as showing the next question: it comes back with its clock started.
  const back2 = (await call("/api/quiz/start", { contestId: quizId }, p)).data;
  assert.equal(back2.questions.length, 3); assert.ok(back2.secondsLeft > 0 && back2.secondsLeft <= 2);
  assert.equal((await call("/api/quiz/answer", { quizId: s.quizId, index: 2, choice: RIGHT(back2.questions[2]) }, p)).data.correct, true);
  const f = await call("/api/quiz/finish", { quizId: s.quizId }, p);
  assert.deepEqual([f.status, f.data.correct, f.data.total, f.data.points], [200, 2, 3, 20]);
});
test("player page (B1-3): the quiz shows each question as the server sends it, carries on after Close and Play again, and ends on the score screen", async () => {
  const page = readPage("app/index.html");
  const section = page.slice(page.indexOf("// ---------- Quiz ----------"), page.indexOf("// ---------- Rendering ----------"));
  const esc = page.match(/^const esc = .*$/m)[0];
  const p = bigCookies[14];
  assert.equal((await call("/api/join", { contestId: quizId }, p)).status, 200);
  // The page's own quiz code, with its screen and server calls stood in for (api() calls the test server as this player).
  const el = {}, toasts = [], sent = [];
  const $ = (id) => (el[id] ??= { style: {}, classList: { add() {}, toggle() {} }, innerHTML: "", textContent: "" });
  const api = async (url, body) => {
    sent.push(url);
    const r = await call(url, body, p);
    if (r.status !== 200) throw new Error(r.data?.error || "Something went wrong");
    return r.data;
  };
  const D = { topics: { general: "General knowledge" }, brand: { name: "GlowCart" }, contests: [{ id: quizId, name: "Quiz Test", quiz: { topic: "general", difficulty: "easy" } }] };
  const ui = new Function("$", "document", "api", "track", "toast", "refresh", "D", "C",
    `${esc}\nlet liveWaiting = false;\n${section}\nreturn { startQuiz, answer, nextStep, closeQuiz, qz: () => QZ };`)(
    $, { querySelectorAll: () => [] }, api, () => {}, (m) => toasts.push(m), () => {}, D, (id) => D.contests.find((c) => c.id === id));
  const card = () => el.quizcard.innerHTML, shown = () => card().match(/<h2[^>]*>(.*?)<\/h2>/)[1];
  const option = (right) => { const o = ui.qz().questions[ui.qz().i].options; return right ? o.indexOf("RIGHT") : o.findIndex((x) => x !== "RIGHT"); };
  try {
    await ui.startQuiz(quizId);
    assert.match(card(), /Question 1 of 3/); assert.match(card(), /⏱ 2s/);
    const q1 = shown();
    await ui.answer(option(true));
    assert.match(el.qfeedback.innerHTML, /Correct!/); assert.match(el.qfeedback.innerHTML, /Next question/);
    await ui.nextStep();
    assert.match(card(), /Question 2 of 3/); assert.match(card(), /⏱ 2s/, "a full clock after reading the result");
    const q2 = shown();
    assert.notEqual(q2, q1);
    // ✕ Close, then Play again: the same question comes back, with the first answer kept.
    ui.closeQuiz();
    await ui.startQuiz(quizId);
    assert.match(card(), /Question 2 of 3/); assert.equal(shown(), q2);
    await ui.answer(option(false));
    assert.match(el.qfeedback.innerHTML, /Not quite/);
    await ui.nextStep();
    assert.match(card(), /Question 3 of 3/);
    const q3 = shown();
    assert.ok(![q1, q2].includes(q3));
    await ui.answer(option(true));
    assert.match(el.qfeedback.innerHTML, /See results/);
    await ui.nextStep();
    assert.match(card(), /Quiz complete/); assert.match(card(), /<b>2\/3<\/b>correct/); assert.match(card(), /\+20<\/b>points/);
    for (const q of [q1, q2, q3]) assert.ok(card().includes(q), `${q} in Review your answers`);
    assert.deepEqual(toasts, []);
    assert.deepEqual(sent, ["/api/quiz/start", "/api/quiz/answer", "/api/quiz/next", "/api/quiz/start", "/api/quiz/answer", "/api/quiz/next", "/api/quiz/answer", "/api/quiz/finish"]);
  } finally { ui.closeQuiz(); }
});
test("question pool: a set the AI wrote from old brand facts never goes into the pool the change cleared (B3-3)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-side-"));
  // A stand-in for the AI service (no network, no cost): each question says which facts it was written from, and a set
  // from the first facts takes 1.5 s, so the admin can change the facts while it is being written.
  const fakeAi = `let n = 0;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input?.url ?? input);
  if (!url.startsWith("http://ai.test.invalid/")) throw new Error("no network in tests: " + url);
  const v = String(init.body).includes("FACT-V2") ? "V2" : "V1", call = ++n;
  await new Promise((r) => setTimeout(r, v === "V1" ? 1500 : 20));
  const q = (cat, i) => ({ question: "[" + v + "] set " + call + " " + cat + " question " + i + "?", options: ["A", "B", "C", "D"], correct_index: 0, explanation: "x", difficulty: "medium", category: cat });
  const out = { questions: [q("brand", 1), q("brand", 2), q("brand", 3), q("industry", 1), q("general", 1)] };
  const msg = { id: "msg_" + call, type: "message", role: "assistant", model: "test", content: [{ type: "text", text: JSON.stringify(out) }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  return new Response(JSON.stringify(msg), { status: 200, headers: { "content-type": "application/json" } });
};`;
  const side = await sideServer(dir, { env: { ANTHROPIC_API_KEY: "test-not-a-real-key", ANTHROPIC_BASE_URL: "http://ai.test.invalid" }, preload: fakeAi });
  try {
    const sb = side.base, sadmin = await side.admin();
    const B = (await call("/api/admin/overview", null, sadmin, "glowcart", sb)).data.brand;
    const setFacts = (v) => call("/api/admin/brand", { name: B.name, industry: B.industry, market: B.market, currency: B.currency, timeZone: B.timeZone,
      facts: [`${v}: GlowCart was founded in 2019.`, `${v}: GlowCart ships across India.`, `${v}: GlowCart's best-seller is its serum.`] }, sadmin, "glowcart", sb);
    assert.equal((await setFacts("FACT-V1")).status, 200);
    const p1 = await player("pool1@test.local", sb), p2 = await player("pool2@test.local", sb);
    for (const p of [p1, p2]) assert.equal((await call("/api/join", { contestId: "trivia" }, p, "glowcart", sb)).status, 200);
    const first = call("/api/quiz/start", { contestId: "trivia" }, p1, "glowcart", sb); // empty pool: a set is written now
    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await setFacts("FACT-V2")).status, 200, "the admin changes the facts meanwhile");
    const s1 = await first;
    assert.equal(s1.status, 200, JSON.stringify(s1.data));
    assert.match(s1.data.questions[0].question, /^\[V2\]/, "the player who started it gets questions from the new facts");
    const s2 = await call("/api/quiz/start", { contestId: "trivia" }, p2, "glowcart", sb);
    assert.equal(s2.status, 200, JSON.stringify(s2.data));
    assert.match(s2.data.questions[0].question, /^\[V2\]/, "a player starting after the change gets questions from the new facts");
    const pool = (await call("/api/admin/questions?id=trivia", null, sadmin, "glowcart", sb)).data.sets.flatMap((s) => s.questions.map((q) => q.question));
    assert.ok(pool.length > 0 && pool.every((q) => q.startsWith("[V2]")), `only sets from the new facts: ${pool.filter((q) => !q.startsWith("[V2]")).slice(0, 2)}`);
  } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("question pool: a cut-off AI answer is tried again, a refused key isn't, and players never see the AI's own error (Dec 27)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-side-"));
  // A stand-in for the AI service. Calls 2 and 3 answer with text cut off halfway; after the fact "KEY-REFUSED" is set,
  // every call is refused the way an expired key is. "calls" in the question text shows how many were made.
  const fakeAi = `let n = 0;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input?.url ?? input);
  if (!url.startsWith("http://ai.test.invalid/")) throw new Error("no network in tests: " + url);
  const call = ++n, reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (JSON.parse(init.body).max_tokens < 16000) throw new Error("length limit too low");
  if (String(init.body).includes("KEY-REFUSED")) { console.log("REFUSED CALL"); return reply({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, 401); }
  const q = (cat, i) => ({ question: "call " + call + " " + cat + " question " + i + "?", options: ["A", "B", "C", "D"], correct_index: 0, explanation: "x", difficulty: "medium", category: cat });
  const text = JSON.stringify({ questions: [q("brand", 1), q("brand", 2), q("brand", 3), q("industry", 1), q("general", 1)] });
  const cut = call === 2 || call === 3;
  return reply({ id: "msg_" + call, type: "message", role: "assistant", model: "test", content: [{ type: "text", text: cut ? text.slice(0, 120) : text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
};`;
  const side = await sideServer(dir, { env: { ANTHROPIC_API_KEY: "test-not-a-real-key", ANTHROPIC_BASE_URL: "http://ai.test.invalid" }, preload: fakeAi });
  try {
    const sb = side.base, sadmin = await side.admin();
    const sets = async () => (await call("/api/admin/questions?id=trivia", null, sadmin, "glowcart", sb)).data.sets.length;
    assert.equal((await call("/api/admin/pool/refill", { id: "trivia" }, sadmin, "glowcart", sb)).status, 200);
    for (let i = 0; i < 100 && (await sets()) < 12; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(await sets(), 12, "two cut-off answers in a row don't leave the pool half full");
    assert.deepEqual([(await fetch(sb + "/api/health/alarm")).status, (await call("/api/super/overview", null, sadmin, null, sb)).data.alarm], [200, []], "cut-off answers alone raise no alarm");
    const B = (await call("/api/admin/overview", null, sadmin, "glowcart", sb)).data.brand;
    await call("/api/admin/brand", { name: B.name, industry: B.industry, market: B.market, currency: B.currency, timeZone: B.timeZone,
      facts: ["KEY-REFUSED: GlowCart was founded in 2019.", "GlowCart ships across India.", "GlowCart's best-seller is its serum."] }, sadmin, "glowcart", sb);
    const r = await call("/api/admin/pool/refill", { id: "trivia" }, sadmin, "glowcart", sb);
    assert.deepEqual([r.status, r.data.sets], [200, 0], "a refused key ends the filling at once");
    // The outside monitor hears that something is wrong, not what; /super says what; a brand's own admin doesn't see our key's state.
    const bell = await fetch(sb + "/api/health/alarm");
    assert.deepEqual([bell.status, await bell.json()], [503, { error: "Needs attention" }]);
    assert.equal((await fetch(sb + "/api/health/alarm", { method: "HEAD" })).status, 503);
    assert.deepEqual([(await fetch(sb + "/api/health")).status, (await call("/api/health", null, null, null, sb)).data.ok], [200, true], "Render restarts the app by this one");
    const alarm = async () => (await call("/api/super/overview", null, sadmin, null, sb)).data.alarm;
    assert.match((await alarm())[0].text, /API key was rejected/); assert.equal((await alarm()).length, 1);
    assert.equal((await call("/api/super/admins/invite", { email: "glow@test.local", brandId: "glowcart" }, sadmin, null, sb)).status, 200);
    const glow = await player("glow@test.local", sb), seen = (await call("/api/admin/overview", null, glow, "glowcart", sb)).data.ai;
    assert.ok(seen.recent.length && !/refused|Anthropic|API key/.test(JSON.stringify(seen)), JSON.stringify(seen.recent[0]));
    assert.equal((await call("/api/admin/quiz-preview", { topic: "mix" }, glow, "glowcart", sb)).data.error, "The quiz isn't ready right now. Please try again in a few minutes.");
    assert.match((await call("/api/admin/quiz-preview", { topic: "mix" }, sadmin, "glowcart", sb)).data.error, /API key was rejected/, "staff see why");
    const p = await player("nokey@test.local", sb);
    assert.equal((await call("/api/join", { contestId: "trivia" }, p, "glowcart", sb)).status, 200);
    const s = await call("/api/quiz/start", { contestId: "trivia" }, p, "glowcart", sb);
    assert.equal(s.status, 502);
    assert.equal(s.data.error, "The quiz isn't ready right now. Please try again in a few minutes.");
    assert.equal((await call("/api/state", null, p, "glowcart", sb)).data.me.joined.trivia.plays, 0, "no play used");
    await call("/api/admin/brand", { name: B.name, industry: B.industry, market: B.market, currency: B.currency, timeZone: B.timeZone, facts: B.facts }, sadmin, "glowcart", sb);
    assert.equal((await call("/api/admin/pool/refill", { id: "trivia" }, sadmin, "glowcart", sb)).data.sets, 1);
    assert.deepEqual([(await fetch(sb + "/api/health/alarm")).status, await alarm()], [200, []], "it clears by itself once an AI call works");
  } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("admin totals: a quiet brand's numbers stay the same, and equal Reports, when other brands fill the activity log (Dec 27)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-side-"));
  let side = await sideServer(dir);
  try {
    let sb = side.base, sadmin = await side.admin();
    const p = await player("quiet@test.local", sb), glow = (url, body) => call(url, body, p, "glowcart", sb);
    assert.equal((await glow("/api/join", { contestId: "winter" })).status, 200);
    const S = (await glow("/api/state")).data, item = S.shop.filter((x) => x.cost <= S.me.coins && x.stock > 0).sort((a, b) => a.cost - b.cost)[0];
    assert.equal((await glow("/api/action", { type: "review", productId: S.products[0].id, text: Array(35).fill("lovely").join(" ") })).status, 200);
    assert.equal((await glow("/api/redeem", { itemId: item.id, requestId: "quiet-1" })).status, 200);
    const admin = async (route) => (await call(route, null, sadmin, "glowcart", sb)).data;
    const seen = async () => { const o = await admin("/api/admin/overview"), c = o.contests.find((x) => x.id === "winter"), b = (await admin("/api/super/overview")).brands.find((x) => x.id === "glowcart");
      return { ...o.totals, avgQuizScore: 0, winter: [c.quizPlays, c.pointsAwarded, c.coinsPaid], super: [b.joins, b.quizPlays, b.newPlayers7d],
        log: [b.earnActions, b.active7d, b.activePrev7d, b.usage.activePlayers, b.trend.at(-1), o.users.find((u) => u.email === "quiet@test.local").lastSeen > 0] }; };
    const before = await seen();
    assert.equal(before.joins, 1); assert.equal(before.reviews, 1); assert.equal(before.coinsRedeemed, item.cost); assert.ok(before.pointsAwarded > 0 && before.winter[1] === before.pointsAwarded);
    assert.equal((await call("/api/admin/contest/end", { id: "winter" }, sadmin, "glowcart", sb)).status, 200);
    await side.stop();
    // Another brand writes more lines than the server keeps in memory, and this player has played two quizzes.
    fs.appendFileSync(path.join(dir, "db.json.log.jsonl"), Array.from({ length: 6000 }, (_, i) => JSON.stringify({ kind: "events", data: { t: Date.now(), type: "action", user: "u_busy" + (i % 50), brandId: "apple" } }) + "\n").join(""));
    const rows = fs.readFileSync(path.join(dir, "db.json"), "utf8").trim().split("\n").map((l) => JSON.parse(l)), me = rows.filter((r) => r.k === "user" && r.d?.email === "quiet@test.local").at(-1);
    me.d.joined.winter.plays = 2; me.d.stats.quizPlays = 2;
    fs.appendFileSync(path.join(dir, "db.json"), JSON.stringify(me) + "\n");
    side = await sideServer(dir); sb = side.base; sadmin = await side.admin();
    const after = await seen(), rep = await admin("/api/admin/reports"), paid = rep.winners.flatMap((w) => w.winners).reduce((n, w) => n + w.coins, 0);
    assert.ok(paid > 0);
    assert.deepEqual([before.log[0], before.log[1], before.log[4].joins], [1, 1, 1]);
    assert.ok((await admin("/api/admin/overview")).recentEvents.some((e) => e.type === "redeemed"), "the activity list still shows this brand's own lines");
    assert.deepEqual(after, { ...before, liveContests: before.liveContests - 1, quizPlays: 2, coinsPaidOut: paid, winter: [2, before.winter[1], paid], super: [1, 2, before.super[2]] });
    const points = rep.earn.flatMap((e) => Object.values(e.tally)).reduce((n, t) => n + t.points, 0);
    assert.deepEqual([after.quizPlays, after.reviews, after.coinsRedeemed, after.pointsAwarded, after.coinsPaidOut], [rep.actions.quizPlays, rep.actions.reviews, rep.coins.shop, points, rep.coins.prizes], "Overview and Reports say the same");
  } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("product loader: a second load from a file keeps each product's ratings and its once-per-player limit (Dec 27)", async () => {
  const { run } = await import("../scripts/load-products.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-side-")), side = await sideServer(dir), file = path.join(dir, "products.csv");
  try {
    const sb = side.base, sadmin = await side.admin();
    const made = await call("/api/super/brand/new", { name: "Loader Shop", industry: "Tea", market: "United States", currency: "USD" }, sadmin, null, sb);
    assert.equal(made.status, 200, JSON.stringify(made.data));
    const id = made.data.id ?? made.data.brand?.id, key = (await call("/api/admin/api/key/new", { label: "Product loader" }, sadmin, id, sb)).data.key;
    const load = async (csv, ...args) => { fs.writeFileSync(file, csv); const out = [];
      const code = await run([file, "--brand", id, ...args], { CREDEXON_API_KEY: key }, (s) => out.push(s), (url, o) => fetch(String(url).replace("http://localhost:3000", sb), o)); return { code, out: out.join("\n") }; };
    const products = async () => (await call("/api/state", null, null, id, sb)).data.products;
    assert.match((await load("id,name,price\nmint,Mint Tea,12\nrose,Rose Tea,14\n")).out, /Nothing was saved/);
    assert.deepEqual((await products()).map((p) => p.name), ["First product"]);
    assert.equal((await load("id,name,price\nmint,Mint Tea,12\nrose,Rose Tea,14\n", "--save")).code, 0);
    const c = await call("/api/admin/contest", { name: "Tea League", days: 3, scoring: { rating: 5 }, quiz: { enabled: false } }, sadmin, id, sb);
    assert.equal(c.status, 200, JSON.stringify(c.data));
    const contestId = (await call("/api/state", null, null, id, sb)).data.contests[0].id;
    const p = await player("tea@test.local", sb), tea = (url, body) => call(url, body, p, id, sb);
    assert.equal((await tea("/api/me/eligibility", { birthDate: "1990-05-05", country: "US", region: "US-TX" })).status, 200);
    assert.equal((await tea("/api/join", { contestId })).status, 200);
    const rate = () => tea("/api/action", { type: "rating", productId: "mint", stars: 5 });
    const first = await rate(); assert.equal(first.status, 200, JSON.stringify(first.data));
    const again = await load("id,name,price\nrose,Rose Tea,14\nmint,Mint Tea,13\n", "--save");
    assert.equal(again.code, 0, again.out); assert.match(again.out, /price: 12 → 13/);
    const now = await products();
    assert.deepEqual(now.map((x) => [x.id, x.price]), [["rose", 14], ["mint", 13]], "the file's order is the order on the page");
    assert.equal(now[1].ratingCount ?? now[1].stats?.ratings?.length ?? now[1].ratings, 1, JSON.stringify(now[1]));
    assert.match((await rate()).data.error, /Already done for this product/);
    assert.match((await load("id,name,price\nrose,Rose Tea,14\nmint-2,Mint Tea,13\n", "--save", "--remove")).out, /keep the old id/); assert.equal((await products()).length, 2);
  } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("quiz: a crowd on an empty pool costs one AI call, not one each, and never goes past the daily AI limit (Dec 27)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-side-"));
  const fakeAi = `let n = 0;
globalThis.fetch = async (input, init = {}) => {
  const call = ++n, q = (cat, i) => ({ question: "call " + call + " " + cat + " " + i + "?", options: ["A", "B", "C", "D"], correct_index: 0, explanation: "x", difficulty: "medium", category: cat });
  await new Promise((r) => setTimeout(r, 300));
  const reply = (body, status) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (String(init.body).includes("KEY-REFUSED")) return reply({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, 401);
  return reply({ id: "msg_" + call, type: "message", role: "assistant", model: "test", content: [{ type: "text", text: JSON.stringify({ questions: [q("brand", 1), q("brand", 2), q("brand", 3), q("industry", 1), q("general", 1)] }) }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }, 200);
};`;
  const side = await sideServer(dir, { env: { ANTHROPIC_API_KEY: "test-not-a-real-key", ANTHROPIC_BASE_URL: "http://ai.test.invalid", AI_DAILY_LIMIT: "4" }, preload: fakeAi });
  try {
    const sb = side.base, sadmin = await side.admin(), crowd = [];
    for (let i = 0; i < 8; i++) { const p = await player(`crowd${i}@test.local`, sb); assert.equal((await call("/api/join", { contestId: "trivia" }, p, "glowcart", sb)).status, 200); crowd.push(p); }
    const ai = async () => (await call("/api/admin/overview", null, sadmin, "glowcart", sb)).data.ai;
    const setFacts = async (fact) => { const B = (await call("/api/admin/overview", null, sadmin, "glowcart", sb)).data.brand;
      assert.equal((await call("/api/admin/brand", { name: B.name, industry: B.industry, market: B.market, currency: B.currency, timeZone: B.timeZone, facts: [fact, "GlowCart ships across India.", "Its best-seller is a serum."] }, sadmin, "glowcart", sb)).status, 200); };
    const start = () => Promise.all(crowd.map((p) => call("/api/quiz/start", { contestId: "trivia" }, p, "glowcart", sb)));
    await setFacts("KEY-REFUSED: founded in 2019.");
    const failed = await start();
    assert.ok(failed.every((r) => r.status === 502 && r.data.error === "The quiz isn't ready right now. Please try again in a few minutes."), JSON.stringify(failed.map((r) => r.data)));
    assert.equal((await ai()).calls, 1, "one failed call for all eight");
    await setFacts("Founded in 2019.");
    const good = await start();
    assert.deepEqual(good.map((r) => r.status), Array(8).fill(200), JSON.stringify(good.map((r) => r.data?.error)));
    assert.equal((await ai()).recent.filter((a) => a.purpose === "play").length, 2, "one good call for all eight");
    for (let i = 0; i < 60 && (await ai()).calls < 5; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 700));
    assert.equal((await ai()).calls, 5, "the filling stops at the daily limit of 4; the refused call doesn't count");
    const [B1, B2] = await Promise.all([1, 2].map(() => call("/api/admin/quiz-preview", { topic: "mix" }, sadmin, "glowcart", sb)));
    assert.deepEqual([B1.status, B2.status], [429, 429]);
  } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("alarm: old and single failures stay quiet; a contest that can't get questions, or a used-up limit, doesn't (Dec 27)", async () => {
  const MIN = 60_000, now = Date.now(), fail = (contestId, minutes) => ({ t: now - minutes * MIN, brandId: "glowcart", contestId, purpose: "pool", ok: false, error: "cut off", ms: 1 });
  // One start of the app on its own data, with these AI calls already in its log. Nothing reaches the AI service.
  const run = async (lines, env, check) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-side-"));
    fs.writeFileSync(path.join(dir, "db.json.log.jsonl"), lines.map((data) => JSON.stringify({ kind: "aiUsage", data })).join("\n") + (lines.length ? "\n" : ""));
    const side = await sideServer(dir, { env, preload: 'globalThis.fetch = async () => { throw new Error("no network in tests"); };' });
    try {
      const status = async () => (await fetch(side.base + "/api/health/alarm")).status;
      await check({ status, sb: side.base, list: async () => (await call("/api/super/overview", null, await side.admin(), null, side.base)).data.alarm.map((a) => a.text), admin: side.admin });
    } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
  };
  const KEY = { ANTHROPIC_API_KEY: "test-not-a-real-key" };
  const two = [fail("trivia", 11), fail("trivia", 10.5)];
  await run(two, {}, async ({ status }) => assert.equal(await status(), 200, "no key on purpose (local, staging)"));
  for (const [why, lines] of [["one failure", [fail("trivia", 11)]], ["over a day old", [fail("trivia", 1501), fail("trivia", 1500)]], ["just started failing", [fail("trivia", 3), fail("trivia", 2)]],
    ["a good call since", [...two, { ...fail("trivia", 5), ok: true }]], ["a contest that isn't there", [fail("gone", 11), fail("gone", 10.5)]]])
    await run(lines, KEY, async ({ status, list }) => assert.deepEqual([await status(), await list()], [200, []], why));
  await run(two, KEY, async ({ status, list, sb, admin }) => {
    const [text, ...more] = await list(); assert.match(text, /^GlowCart, ".+": no ready questions, and the last 2 AI calls/); assert.equal(more.length, 0); assert.equal(await status(), 503);
    const a = await admin(), pause = (paused) => call("/api/super/brand/pause", { id: "glowcart", paused, reason: "test" }, a, null, sb);
    await pause(true); assert.equal(await status(), 200, "a paused brand has no quiz to miss"); await pause(false); assert.equal(await status(), 503);
    await call("/api/admin/contest/end", { id: "trivia" }, a, "glowcart", sb); assert.equal(await status(), 200, "nor has an ended contest");
  });
  const today = [{ ...fail("gone", 0), ok: true }];
  await run(today, { ...KEY, AI_DAILY_LIMIT: "1" }, async ({ status, list }) => { assert.equal(await status(), 503); assert.match((await list())[0], /today's AI limit \(1 calls\) is used up/); });
  await run(today, { ...KEY, AI_DAILY_LIMIT: "2" }, async ({ status }) => assert.equal(await status(), 200));
});

test("quiz: an AI call that hangs is given up, and players waiting for it get the first set that is ready (Dec 27)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-side-"));
  // Every call with the fact "HANGS" never answers (it only ends when the app gives it up); the others answer at once.
  const fakeAi = `let n = 0;
globalThis.fetch = async (input, init = {}) => {
  if (String(init.body).includes("HANGS")) return new Promise((_, no) => init.signal?.addEventListener("abort", () => no(new DOMException("aborted", "AbortError"))));
  const call = ++n, q = (cat, i) => ({ question: "call " + call + " " + cat + " " + i + "?", options: ["A", "B", "C", "D"], correct_index: 0, explanation: "x", difficulty: "medium", category: cat });
  return new Response(JSON.stringify({ id: "msg_" + call, type: "message", role: "assistant", model: "test", content: [{ type: "text", text: JSON.stringify({ questions: [q("brand", 1), q("brand", 2), q("brand", 3), q("industry", 1), q("general", 1)] }) }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
};`;
  const side = await sideServer(dir, { env: { ANTHROPIC_API_KEY: "test-not-a-real-key", ANTHROPIC_BASE_URL: "http://ai.test.invalid", AI_TIMEOUT_MS: "3000" }, preload: fakeAi });
  try {
    const sb = side.base, sadmin = await side.admin();
    const B = (await call("/api/admin/overview", null, sadmin, "glowcart", sb)).data.brand;
    const setFacts = async (fact) => assert.equal((await call("/api/admin/brand", { name: B.name, industry: B.industry, market: B.market, currency: B.currency, timeZone: B.timeZone, facts: [fact, "GlowCart ships across India.", "Its best-seller is a serum."] }, sadmin, "glowcart", sb)).status, 200);
    const players = []; for (const who of ["hang1", "hang2"]) { const p = await player(`${who}@test.local`, sb); assert.equal((await call("/api/join", { contestId: "trivia" }, p, "glowcart", sb)).status, 200); players.push(p); }
    const start = (p) => call("/api/quiz/start", { contestId: "trivia" }, p, "glowcart", sb);
    await setFacts("HANGS: founded in 2019.");
    const first = start(players[0]); await new Promise((r) => setTimeout(r, 200));
    const from = Date.now(), second = start(players[1]); await new Promise((r) => setTimeout(r, 200));
    await setFacts("Founded in 2019."); // from now on the AI answers; the first call still hangs
    assert.equal((await call("/api/admin/pool/refill", { id: "trivia" }, sadmin, "glowcart", sb)).status, 200);
    const got = await second; assert.equal(got.status, 200, JSON.stringify(got.data)); assert.ok(Date.now() - from < 5500, `the second player waited ${Date.now() - from} ms for the hanging call`);
    const gaveUp = await first; assert.equal(gaveUp.status, 502, JSON.stringify(gaveUp.data)); assert.match(gaveUp.data.error, /isn't ready right now/);
    assert.equal((await call("/api/state", null, players[0], "glowcart", sb)).data.me.joined.trivia.plays, 0, "no play used");
    assert.equal((await start(players[0])).status, 200, "and the next try works");
  } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("AI limit and alarm: calls the AI service refused don't use up the day; too few ready sets ring the alarm (Dec 27)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-side-")), now = Date.now();
  const line = (extra) => JSON.stringify({ kind: "aiUsage", data: { t: now - 1000, brandId: "glowcart", contestId: "trivia", purpose: "pool", ok: false, error: "refused", ms: 1, ...extra } });
  fs.writeFileSync(path.join(dir, "db.json.log.jsonl"), [line({ refused: true }), line({ refused: true }), line({ refused: true })].join("\n") + "\n");
  const fakeAi = `let n = 0;
globalThis.fetch = async () => { const call = ++n, q = (cat, i) => ({ question: "call " + call + " " + cat + " " + i + "?", options: ["A", "B", "C", "D"], correct_index: 0, explanation: "x", difficulty: "medium", category: cat });
  return new Response(JSON.stringify({ id: "msg_" + call, type: "message", role: "assistant", model: "test", content: [{ type: "text", text: JSON.stringify({ questions: [q("brand", 1), q("brand", 2), q("brand", 3), q("industry", 1), q("general", 1)] }) }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } }); };`;
  const side = await sideServer(dir, { env: { ANTHROPIC_API_KEY: "test-not-a-real-key", ANTHROPIC_BASE_URL: "http://ai.test.invalid", AI_DAILY_LIMIT: "2" }, preload: fakeAi });
  try {
    const sb = side.base, sadmin = await side.admin(), sets = async () => (await call("/api/admin/questions?id=trivia", null, sadmin, "glowcart", sb)).data.sets.length;
    assert.equal((await call("/api/admin/pool/refill", { id: "trivia" }, sadmin, "glowcart", sb)).status, 200, "three refused calls leave the day's two");
    for (let i = 0; i < 60 && (await sets()) < 2; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(await sets(), 2);
    // Two sets and five plays each: a keen player's third play needs the AI, which is used up for today.
    assert.equal((await fetch(sb + "/api/health/alarm")).status, 503);
    assert.match((await call("/api/super/overview", null, sadmin, null, sb)).data.alarm.map((a) => a.text).join("\n"), /only 2 ready question sets, and today's AI limit \(2 calls\) is used up/);
  } finally { await side.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ----- After the Dec 24 fix review: quiz pages across a deploy (R1-2), codes after a stranger's wrong guesses (R1-3) -----
// Runs a page's own Quiz section (app/index.html), with its screen stood in for; api(url, body) answers its server calls.
function quizPage(html, api) {
  const section = html.slice(html.indexOf("// ---------- Quiz ----------"), html.indexOf("// ---------- Rendering ----------"));
  const esc = html.match(/^const esc = .*$/m)[0];
  const el = {}, toasts = [];
  const $ = (id) => (el[id] ??= { style: {}, classList: { add() {}, toggle() {} }, innerHTML: "", textContent: "" });
  const D = { topics: { general: "General knowledge" }, brand: { name: "GlowCart" }, contests: [{ id: quizId, name: "Quiz Test", quiz: { topic: "general", difficulty: "easy" } }] };
  const ui = new Function("$", "document", "api", "track", "toast", "refresh", "D", "C",
    `${esc}\nlet liveWaiting = false;\n${section}\nreturn { startQuiz, answer, nextStep, closeQuiz, qz: () => QZ };`)(
    $, { querySelectorAll: () => [] }, api, () => {}, (m) => toasts.push(m), () => {}, D, (id) => D.contests.find((c) => c.id === id));
  return { ui, el, toasts, card: () => el.quizcard?.innerHTML || "" };
}
test("quiz (R1-2): finishing before the last answer is refused, so a page from before B1-3 can't score unseen questions as wrong", async () => {
  const p = bigCookies[15];
  assert.equal((await call("/api/join", { contestId: quizId }, p)).status, 200);
  const s = (await call("/api/quiz/start", { contestId: quizId }, p)).data;
  assert.equal((await call("/api/quiz/answer", { quizId: s.quizId, index: 0, choice: RIGHT(s.questions[0]) }, p)).status, 200);
  const early = await call("/api/quiz/finish", { quizId: s.quizId }, p);
  assert.equal(early.status, 400, JSON.stringify(early.data));
  assert.match(early.data.error, /Reload the page/);
  const back = (await call("/api/quiz/start", { contestId: quizId }, p)).data; // what a reload and Resume quiz do
  assert.deepEqual([back.resumed, back.quizId, back.answered.length], [true, s.quizId, 1], "the same quiz carries on");
  assert.equal((await me(p)).joined[quizId].plays, 1, "no play lost");
  await answerAll(p, back, RIGHT);
  const f = await call("/api/quiz/finish", { quizId: s.quizId }, p);
  assert.deepEqual([f.status, f.data.correct, f.data.points], [200, 3, 35]);
});
test("player page (R1-2): a quiz page loaded before the deploy (it expects every question at the start) can't end the quiz early", async (t) => {
  const old = spawnSync("git", ["show", "7f10a9d:app/index.html"], { cwd: ROOT, encoding: "utf8" });
  if (old.status !== 0) return t.skip("the page from 7f10a9d isn't in this checkout (shallow clone)");
  const p = bigCookies[16];
  assert.equal((await call("/api/join", { contestId: quizId }, p)).status, 200);
  const api = async (url, body) => {
    const r = await call(url, body, p);
    if (r.status !== 200) throw new Error(r.data?.error || "Something went wrong");
    return r.data;
  };
  const pg = quizPage(old.stdout, api);
  try {
    await pg.ui.startQuiz(quizId);
    assert.match(pg.card(), /Question 1 of 1/, "the old page counts the questions it was sent");
    await pg.ui.answer(0);
    await pg.ui.nextStep(); // its "See results"
    assert.doesNotMatch(pg.card(), /Quiz complete/, "no score screen after one answer");
    assert.ok(pg.toasts.some((m) => /Reload the page/.test(m)), pg.toasts.join(" | "));
  } finally { pg.ui.closeQuiz(); }
  const st = (await call("/api/state", null, p)).data.me.joined[quizId];
  assert.deepEqual([st.plays, st.points, st.openQuiz], [1, 0, true], "nothing scored, and a reload carries on with the same quiz");
});
test("player page (R1-2): the quiz still works against a server from before B1-3 (deploy overlap or rollback); a missing question leaves Next to try again", async () => {
  const qs = [1, 2, 3].map((n) => { const { correct, explanation, ...shown } = Q(n); return shown; });
  // A server from before B1-3: every question at the start, no total, and /api/quiz/next sends only the clock.
  const answers = [];
  const older = async (url, body) => {
    if (url === "/api/quiz/start") return { quizId: "qz_old", play: 1, maxPlays: 2, pointsPerCorrect: 10, perfectBonus: 5, secondsPerQuestion: 20, questions: qs, answered: [], secondsLeft: 20 };
    if (url === "/api/quiz/answer") { answers.push(body.choice); return { correct: body.choice === 0, timedOut: false, correctIndex: 0, explanation: "test" }; }
    if (url === "/api/quiz/next") return { secondsLeft: 20 };
    if (url === "/api/quiz/finish") return { correct: answers.filter((c) => c === 0).length, total: 3, perfect: true, points: 35, playsLeft: 1 };
    throw new Error(`unexpected ${url}`);
  };
  const pg = quizPage(readPage("app/index.html"), older);
  try {
    await pg.ui.startQuiz(quizId);
    for (let i = 1; i <= 3; i++) {
      assert.match(pg.card(), new RegExp(`Question ${i} of 3`));
      assert.ok(pg.card().includes(`Test question ${i}?`));
      await pg.ui.answer(0);
      await pg.ui.nextStep();
    }
    assert.match(pg.card(), /Perfect score!/); assert.match(pg.card(), /<b>3\/3<\/b>correct/);
    assert.deepEqual(pg.toasts, []);
  } finally { pg.ui.closeQuiz(); }
  // Today's server shape, but /next answers without its question: a message, the same screen, and Next to try again.
  const missing = async (url) => {
    if (url === "/api/quiz/start") return { quizId: "qz_new", play: 1, maxPlays: 2, pointsPerCorrect: 10, perfectBonus: 5, secondsPerQuestion: 20, total: 3, questions: qs.slice(0, 1), answered: [], secondsLeft: 20 };
    if (url === "/api/quiz/answer") return { correct: true, timedOut: false, correctIndex: 0, explanation: "test" };
    if (url === "/api/quiz/next") return { secondsLeft: 20 };
    throw new Error(`unexpected ${url}`);
  };
  const pg2 = quizPage(readPage("app/index.html"), missing);
  try {
    await pg2.ui.startQuiz(quizId);
    await pg2.ui.answer(0);
    await assert.doesNotReject(pg2.ui.nextStep());
    assert.match(pg2.card(), /Question 1 of 3/, "still on the answered question");
    assert.match(pg2.el.qfeedback.innerHTML, /Next question/, "Next stays to try again");
    assert.equal(pg2.ui.qz().moving, false);
    assert.ok(pg2.toasts.some((m) => /next question/i.test(m)), pg2.toasts.join(" | "));
  } finally { pg2.ui.closeQuiz(); }
});
test("sign-in code (R1-3): wrong codes a stranger typed stop blocking an email's codes once its owner signs in with the emailed link", async () => {
  const email = "code-unlock@test.local";
  const wrongFor = (code) => String((Number(code) + 1) % 10000).padStart(4, "0");
  let r;
  for (let n = 0; n < 2; n++) { // a stranger asks twice (the emails go to the owner) and types 10 wrong codes
    r = (await call("/api/auth/request", { email })).data;
    for (let i = 0; i < 5; i++) await call("/api/auth/code", { email, code: wrongFor(r.devCode) });
  }
  // The owner opens the link in the latest email: signed in on that device, and codes work again for other devices.
  const v = await call("/api/auth/verify", { token: new URL(r.devLink).searchParams.get("token") });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  const mine = (await call("/api/auth/request", { email })).data;
  const ok = await call("/api/auth/code", { email, code: mine.devCode });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal((await me(ok.cookie)).email, email);
});
