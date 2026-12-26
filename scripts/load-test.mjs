// Load test: many brands, many players and many people playing at once (Dec 2026, "scaling").
// Run: npm run load -- --brands 20 --players 5000 --vus 2000 --think 1500 --seconds 60 --sse 300
//
// Starts its own copy of the server on a spare port with a throwaway database (never Neon, never data/db.json), no AI
// key (no cost) and no Brevo key (no emails). Quiz questions come from ready-made pools written into the database.
// Fills it with --brands brands × --players players (each with a wallet, in 2 contests, with points), then --vus
// simulated players use the app at once for --seconds seconds, each from its own IP address (TRUST_PROXY), like real
// shoppers on their own phones:
//   look at the app (GET /api/state) 45% · Earn action 15% · quiz play (start, 5 answers, finish) 12% · join 6% ·
//   daily check-in 6% · sign in as a new player 8% · redeem in the Rewards Shop 4% · coin history 4%
// --sse open live-update connections (GET /api/live) are held the whole time and count the "change" messages.
// Prints, per route: requests, p50/p95/p99 time, errors (5xx or no answer), refusals (4xx: game rules and limits);
// plus memory, start-up time, and what each save wrote (rows, time) from the store's own log.
// --app <dir> runs another copy of the app (e.g. an older commit) with the same data, to compare before and after.
// --pg <url> uses a local Postgres instead of a file (tables are dropped first; localhost only).
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { hashToken, SESSION_COOKIE } from "../lib/auth.js";
import { readFileDb } from "../lib/store.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const BRANDS = Number(arg("brands", 20)), PLAYERS = Number(arg("players", 5000)), VUS = Number(arg("vus", 200));
const THINK = Number(arg("think", 0)); // average pause between a player's taps, in ms (0 = none: as fast as possible)
const SECONDS = Number(arg("seconds", 60)), SSE = Number(arg("sse", 300)), APP = path.resolve(arg("app", ROOT)), PG = arg("pg", "");
if (PG && !/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(PG)) throw new Error("--pg must be a local Postgres (localhost)");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-load-"));
const DB_FILE = path.join(DIR, "db.json");
const PORT = 4100 + Math.floor(Math.random() * 400), BASE = `http://127.0.0.1:${PORT}`;

let server, startMs = 0;
const saves = [];
function start() {
  const env = { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", DB_FILE, NODE_ENV: "test", APP_URL: BASE, DATABASE_URL: PG, ANTHROPIC_API_KEY: "",
    BREVO_API_KEY: "", ADMIN_EMAILS: "", TRUST_PROXY: "1", STORE_LOG: "1" };
  const t0 = performance.now();
  const prof = arg("profile", "") ? ["--cpu-prof", `--cpu-prof-dir=${path.resolve(arg("profile"))}`] : []; // --profile <dir>: CPU profile of the server
  server = spawn(process.execPath, ["--max-old-space-size=4096", ...prof, "server.js"], { cwd: APP, env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", (d) => {
    for (const m of String(d).matchAll(/\[store\] saved (\d+) rows, (\d+) log lines in ([\d.]+) ms/g)) saves.push({ t: Date.now(), rows: +m[1], lines: +m[2], ms: +m[3] });
  });
  return new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => { if (String(d).includes("running")) { startMs = performance.now() - t0; resolve(); } });
    server.stderr.on("data", (d) => process.stderr.write(d));
    server.on("exit", (code) => reject(new Error(`server exited (${code})`)));
  });
}
const stop = () => new Promise((r) => { server.removeAllListeners("exit"); server.on("exit", r); server.kill("SIGTERM"); });
const rssMb = () => { try { return Number(execFileSync("ps", ["-o", "rss=", "-p", String(server.pid)]).toString().trim()) / 1024; } catch { return 0; } };

// ---- Fill: brands, contests, pools, players, sessions ----
const Q = (b, s, n) => ({ question: `Load question ${b}-${s}-${n}?`, options: ["Right", `Wrong a${n}`, `Wrong b${n}`, `Wrong c${n}`], correct: 0, explanation: "load test", difficulty: "easy", category: "general" });
function fill() {
  const db = readFileDb(DB_FILE);
  const base = db.brands.glowcart, league = db.contests.find((c) => c.id === "winter"), trivia = db.contests.find((c) => c.id === "trivia");
  const sessions = []; // [cookie, brandId]
  for (let b = 0; b < BRANDS; b++) {
    const id = `load${b}`;
    db.brands[id] = { ...structuredClone(base), id, slug: id, name: `Load Brand ${b}`, api: undefined };
    const cs = [{ ...structuredClone(league), id: `${id}-league`, brandId: id, name: `Load ${b} League` },
      { ...structuredClone(trivia), id: `${id}-trivia`, brandId: id, name: `Load ${b} Trivia` }];
    for (const c of cs) {
      c.quiz.maxPlays = 50; // so quiz plays don't run out during the test
      db.contests.push(c);
      db.pools[c.id] = { key: `${c.quiz.topic}|${c.quiz.difficulty}|${c.quiz.questions}`, sets: Array.from({ length: 150 }, (_, s) => ({ questions: Array.from({ length: c.quiz.questions }, (_, n) => Q(b, s, n)), uses: 0, t: 0 })) };
    }
    for (let i = 0; i < PLAYERS; i++) {
      const key = `u_load${b}x${i}`;
      const joined = Object.fromEntries(cs.map((c) => [c.id, { points: Math.floor(Math.random() * 900), plays: 0, bestQuiz: null, joinedAt: Date.now() - i, lastScoredAt: Date.now() - i }]));
      db.users[key] = {
        key, email: `p${i}@load${b}.test`, name: `Player ${b}-${i}`, joined, done: {}, seen: {},
        wallets: { [id]: { coins: 500 + (i % 400), coupons: [], hasVipPass: false, ads: null, streak: { day: 1, last: null, best: 3 },
          history: Array.from({ length: 8 }, (_, k) => ({ t: Date.now() - k * 1000, what: "Welcome bonus", coins: 0 })) } },
        stats: { quizPlays: 0, quizCorrect: 0, reviews: 0, ratings: 0, referrals: 0, purchases: 0, pointsEarned: 500, coinsEarned: 500, coinsSpent: 0, contestsJoined: 2 },
        createdAt: Date.now(),
        checks: { [id]: { ok: true, at: Date.now(), country: "US", region: "US-PA", placeAt: Date.now() } }, // load brands are client brands: without the age and place check every action is refused
      };
      // Sessions for the players who will be active during the test (spread over all brands).
      if (i < Math.ceil((VUS * 4) / BRANDS)) {
        const token = crypto.randomBytes(32).toString("base64url");
        db.sessions[hashToken(token)] = { user: key, exp: Date.now() + 86_400_000 };
        sessions.push([`${SESSION_COOKIE}=${token}`, id]);
      }
    }
  }
  // Written as one object (the old format): both this version and older ones read it (this one splits it into rows).
  fs.writeFileSync(DB_FILE, JSON.stringify(db));
  return { sessions, bytes: fs.statSync(DB_FILE).size };
}

// ---- Measuring ----
const stats = new Map(); // route -> { ms: [], ok, refused, errors, limited }
const noAnswer = new Map(); // why a request got no answer -> count
const noAnswerAt = []; // when (to tell a start-up rush of new connections from trouble during the run)
function rec(route, ms, status) {
  const s = stats.get(route) || { ms: [], ok: 0, refused: 0, errors: 0, limited: 0 };
  stats.set(route, s);
  s.ms.push(ms);
  if (status >= 200 && status < 300) s.ok++; else if (status === 429) s.limited++; else if (status >= 400 && status < 500) s.refused++; else s.errors++;
}
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
async function call(route, p, { body, cookie, brand, ip }) {
  const t = performance.now();
  let status = 0, data = null, setCookie = "";
  try {
    const r = await fetch(BASE + p, { method: body ? "POST" : "GET", headers: { "X-Forwarded-For": ip, "Accept-Encoding": "gzip", ...(body ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}), ...(brand ? { "X-Brand": brand } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
    status = r.status; data = await r.json().catch(() => null); setCookie = (r.headers.get("set-cookie") || "").split(";")[0];
  } catch (err) { status = 0; const why = `${err.name}: ${err.cause?.code || err.cause?.message || err.message}`; noAnswer.set(why, (noAnswer.get(why) || 0) + 1); noAnswerAt.push(Date.now()); }
  rec(route, performance.now() - t, status);
  if (!status) await new Promise((r) => setTimeout(r, 1000)); // a phone that got no answer waits a moment before trying again
  return { status, data, cookie: setCookie };
}

// One simulated player: a session (or none until they sign in), a brand, an IP.
async function vu(n, sessions, until) {
  const ip = `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
  let [cookie, brand] = sessions[n % sessions.length];
  let st = null, signups = 0;
  const o = () => ({ cookie, brand, ip });
  const pause = (f = 1) => THINK ? new Promise((ok) => setTimeout(ok, THINK * f * (0.5 + Math.random()))) : null;
  if (THINK) await new Promise((ok) => setTimeout(ok, Math.random() * THINK * 2)); // don't all start in the same instant
  while (Date.now() < until) {
    await pause();
    const r = Math.random() * 100;
    if (r < 45 || !st) { const x = await call("state", "/api/state", o()); if (x.data?.contests) st = x.data; }
    else if (r < 60) {
      const p = st.products[Math.floor(Math.random() * st.products.length)];
      const type = ["review", "rating", "referral", "purchase", "photo"][Math.floor(Math.random() * 5)];
      await call("action", "/api/action", { ...o(), body: { type, productId: p.id, stars: 5, text: "Great product that I really enjoyed using every single day of the week and would happily recommend to friends family and coworkers who want something good." } });
    } else if (r < 72) {
      const c = st.contests.find((x) => x.quiz?.enabled && st.me?.joined?.[x.id]) || st.contests.find((x) => x.quiz?.enabled);
      const q = await call("quiz/start", "/api/quiz/start", { ...o(), body: { contestId: c.id } });
      if (q.status === 200) {
        // Each next question comes from /api/quiz/next, as on the page (older commits sent them all at the start).
        for (let i = 0; i < (q.data.total ?? q.data.questions.length); i++) {
          let cur = q.data.questions[i];
          if (!cur) cur = (await call("quiz/next", "/api/quiz/next", { ...o(), body: { quizId: q.data.quizId, index: i } })).data?.question;
          await pause(); await call("quiz/answer", "/api/quiz/answer", { ...o(), body: { quizId: q.data.quizId, index: i, choice: Math.random() < 0.7 ? cur?.options.indexOf("Right") ?? 0 : 1 } });
        }
        await call("quiz/finish", "/api/quiz/finish", { ...o(), body: { quizId: q.data.quizId } });
      }
    } else if (r < 78) await call("join", "/api/join", { ...o(), body: { contestId: st.contests[Math.floor(Math.random() * st.contests.length)].id } });
    else if (r < 84) await call("checkin", "/api/checkin", { ...o(), body: {} });
    else if (r < 92 && signups < 3) {
      // A new shopper signs in (dev mode: the link comes back in the reply, as locally), then keeps playing as them.
      signups++;
      const email = `new${n}x${signups}x${crypto.randomBytes(3).toString("hex")}@load.test`;
      const a = await call("auth/request", "/api/auth/request", { ...o(), body: { email } });
      const token = a.data?.devLink && new URL(a.data.devLink).searchParams.get("token");
      if (token) { const v = await call("auth/verify", "/api/auth/verify", { ...o(), body: { token } }); if (v.cookie) { cookie = v.cookie; st = null; await call("me/eligibility", "/api/me/eligibility", { ...o(), body: { birthDate: "1990-05-04", country: "US", region: "US-PA" } }); } }
    } else if (r < 96) {
      const item = st.shop?.find((i) => i.stock > 0 && i.cost <= (st.me?.coins || 0) && !i.grantsPass);
      if (item) await call("redeem", "/api/redeem", { ...o(), body: { itemId: item.id } });
    } else await call("me/history", "/api/me/history", o());
  }
}

// Live-update connections: count "change" messages.
let liveChanges = 0, liveOpen = 0;
const liveAborts = [];
async function live(n) {
  const ac = new AbortController(); liveAborts.push(ac);
  try {
    const r = await fetch(BASE + "/api/live", { headers: { "X-Forwarded-For": `172.16.${(n >> 8) & 255}.${n & 255}` }, signal: ac.signal });
    if (r.status !== 200) return;
    liveOpen++;
    const dec = new TextDecoder();
    for await (const chunk of r.body) liveChanges += (dec.decode(chunk).match(/event: change/g) || []).length;
  } catch { /* closed at the end */ }
}

// Event-loop delay seen from outside: a health check every 200 ms.
const probe = [];
async function probeLoop(until) {
  while (Date.now() < until) {
    const t = performance.now();
    try { await fetch(BASE + "/api/health", { headers: { "X-Forwarded-For": "192.168.0.1" } }); } catch { /* counted as slow */ }
    probe.push(performance.now() - t);
    await new Promise((r) => setTimeout(r, 200));
  }
}

// ---- Run ----
const label = APP === ROOT ? "this version" : path.basename(APP);
console.log(`Load test (${label}, ${PG ? "local Postgres" : "file storage"}): ${BRANDS} brands × ${PLAYERS} players = ${(BRANDS * PLAYERS).toLocaleString()} players, ${VUS} playing at once${THINK ? ` (about ${(THINK / 1000).toFixed(1)} s between taps)` : " (no pauses)"} for ${SECONDS} s, ${SSE} live connections`);
if (PG) { const { default: pg } = await import("pg"); const c = new pg.Client({ connectionString: PG }); await c.connect(); await c.query("drop table if exists app_row, app_log, app_state"); await c.end(); }
// First start makes the seed database (always in a file: fast); then fill it. With --pg the filled state goes into
// Postgres as the old one-row app_state, so this version also runs its one-time split into rows, as on the first deploy.
{
  const env = { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", DB_FILE, NODE_ENV: "test", APP_URL: BASE, DATABASE_URL: "", ANTHROPIC_API_KEY: "", BREVO_API_KEY: "", ADMIN_EMAILS: "" };
  const s = spawn(process.execPath, ["server.js"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((ok) => s.stdout.on("data", (d) => String(d).includes("running") && ok()));
  await new Promise((r) => { s.on("exit", r); s.kill("SIGTERM"); });
}
const { sessions, bytes } = fill();
if (PG) {
  const { default: pg } = await import("pg"); const c = new pg.Client({ connectionString: PG }); await c.connect();
  await c.query("create table app_state (id int primary key, data jsonb not null, updated_at timestamptz not null default now())");
  await c.query("insert into app_state (id, data) values (1, $1::jsonb)", [fs.readFileSync(DB_FILE, "utf8")]);
  await c.end();
}
console.log(`Filled: ${(bytes / 1048576).toFixed(0)} MB of state, ${sessions.length} signed-in players ready`);
await start();
console.log(`Server started in ${(startMs / 1000).toFixed(1)} s, memory ${rssMb().toFixed(0)} MB`);
saves.length = 0;
try {
  const until = Date.now() + SECONDS * 1000;
  for (let i = 0; i < SSE; i++) live(i);
  const mem = [];
  const memTimer = setInterval(() => mem.push(rssMb()), 1000);
  const t0 = Date.now();
  await Promise.all([probeLoop(until), ...Array.from({ length: VUS }, (_, n) => vu(n, sessions, until))]);
  clearInterval(memTimer);
  const secs = (Date.now() - t0) / 1000;
  await new Promise((r) => setTimeout(r, 600));
  for (const ac of liveAborts) ac.abort();

  let total = 0, errors = 0;
  console.log(`\n${"route".padEnd(14)} ${"requests".padStart(8)} ${"p50 ms".padStart(8)} ${"p95 ms".padStart(8)} ${"p99 ms".padStart(8)} ${"errors".padStart(7)} ${"refused".padStart(8)} ${"429".padStart(5)}`);
  for (const [route, s] of [...stats].sort((a, b) => b[1].ms.length - a[1].ms.length)) {
    total += s.ms.length; errors += s.errors;
    console.log(`${route.padEnd(14)} ${String(s.ms.length).padStart(8)} ${pct(s.ms, 50).toFixed(0).padStart(8)} ${pct(s.ms, 95).toFixed(0).padStart(8)} ${pct(s.ms, 99).toFixed(0).padStart(8)} ${String(s.errors).padStart(7)} ${String(s.refused).padStart(8)} ${String(s.limited).padStart(5)}`);
  }
  console.log(`\nTotal: ${total} requests in ${secs.toFixed(0)} s = ${(total / secs).toFixed(0)}/s · errors (5xx or no answer): ${errors}`);
  if (noAnswer.size) {
    const bySec = new Map(); for (const t of noAnswerAt) { const k = Math.floor((t - t0) / 10_000) * 10; bySec.set(k, (bySec.get(k) || 0) + 1); }
    console.log(`No answer: ${[...noAnswer].map(([w, n]) => `${n}× ${w}`).join(" · ")} · by 10 s from the start: ${[...bySec].sort((a, b) => a[0] - b[0]).map(([k, n]) => `${k}s: ${n}`).join(", ")}`);
  }
  const fiveXX = [...stats.values()].reduce((n, s) => n + s.errors, 0) - [...noAnswer.values()].reduce((n, x) => n + x, 0);
  if (fiveXX) console.log(`Server errors (5xx): ${fiveXX}`);
  console.log(`Health check while loaded (event-loop delay): p50 ${pct(probe, 50).toFixed(0)} ms · p95 ${pct(probe, 95).toFixed(0)} ms · max ${Math.max(...probe).toFixed(0)} ms`);
  console.log(`Memory: ${Math.min(...mem).toFixed(0)}–${Math.max(...mem).toFixed(0)} MB · live connections open: ${liveOpen}/${SSE}, "change" messages received: ${liveChanges}`);
  if (saves.length) {
    const ms = saves.map((s) => s.ms), rows = saves.map((s) => s.rows);
    console.log(`Saves: ${saves.length} · rows per save p50 ${pct(rows, 50)} · p95 ${pct(rows, 95)} · max ${Math.max(...rows)} · time per save p50 ${pct(ms, 50).toFixed(1)} ms · p95 ${pct(ms, 95).toFixed(1)} ms · max ${Math.max(...ms).toFixed(1)} ms`);
  } else console.log("Saves: no store log (an older version saves the whole state each time: " + (bytes / 1048576).toFixed(0) + " MB per save)");
} finally {
  if (server.exitCode === null) await stop();
  fs.rmSync(DIR, { recursive: true, force: true });
}
