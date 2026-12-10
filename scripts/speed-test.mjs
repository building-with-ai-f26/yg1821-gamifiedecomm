// Speed test (Build 5): how fast is the app with many players?
// Run: npm run speed -- --players 1000      (default 1000; try 100 and 5000 to see the trend)
//
// Starts its own copy of the server on a spare port with a throwaway database (never Neon, never data/db.json),
// no AI key and no Brevo key, fills it with fake players, then measures:
//   - the stored record: how many bytes every save sends to the database, and how long turning it into JSON takes
//   - GET /api/state (what every page load and refresh asks for): time and download size, signed out and signed in
//   - POST /api/action (an Earn action, which changes points and saves): time
// Numbers are from this laptop; the live server is slower per request but the trend with more players is the point.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { hashToken, SESSION_COOKIE } from "../lib/auth.js";
import { readFileDb } from "../lib/store.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, d) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : d; };
const PLAYERS = Number(arg("players", 1000));
const ROUNDS = Number(arg("rounds", 40));
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-speed-"));
const DB_FILE = path.join(DIR, "db.json");
const PORT = 4000 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
let server;

function start() {
  const env = { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", DB_FILE, NODE_ENV: "test", APP_URL: BASE, DATABASE_URL: "", ANTHROPIC_API_KEY: "", BREVO_API_KEY: "", ADMIN_EMAILS: "" };
  server = spawn(process.execPath, ["server.js"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => { if (String(d).includes("running")) resolve(); });
    server.stderr.on("data", (d) => process.stderr.write(d));
    server.on("exit", (code) => reject(new Error(`server exited (${code})`)));
  });
}
const stop = () => new Promise((r) => { server.removeAllListeners("exit"); server.on("exit", r); server.kill("SIGTERM"); });

// Fill the database with PLAYERS fake players, each in 1–5 live contests with some points and history,
// plus a full event log and an AI cost log the size a busy month would leave.
function fill() {
  const db = readFileDb(DB_FILE);
  const live = db.contests.filter((c) => c.status === "live").map((c) => c.id);
  const sessions = [];
  for (let i = 0; i < PLAYERS; i++) {
    const key = "u_speed" + i;
    const joined = {};
    for (const id of live.slice(0, 1 + (i % live.length))) joined[id] = { points: Math.floor(Math.random() * 800), plays: i % 5, bestQuiz: null, joinedAt: Date.now() };
    db.users[key] = {
      key, email: `p${i}@speed.test`, name: `Player ${i}`, joined, done: {}, seen: {},
      // One Credexon coins wallet per brand (Post-Demo Day Step 1); fake players already have a GlowCart wallet.
      wallets: { glowcart: { coins: 500, coupons: [], hasVipPass: false, ads: null, streak: { day: 1 + (i % 7), last: null, best: 1 + (i % 7) },
        history: Array.from({ length: 10 }, (_, k) => ({ t: Date.now() - k * 1000, what: "Points", coins: 0 })) } },
      stats: { quizPlays: i % 5, quizCorrect: i % 20, reviews: 0, ratings: 0, referrals: 0, purchases: 0, pointsEarned: Math.floor(Math.random() * 2000), coinsEarned: 500 + (i % 300), coinsSpent: 0, contestsJoined: Object.keys(joined).length },
      createdAt: Date.now(),
    };
    const token = crypto.randomBytes(32).toString("base64url");
    db.sessions[hashToken(token)] = { user: key, exp: Date.now() + 86_400_000 };
    if (i < ROUNDS * 2) sessions.push(token);
  }
  db.events = Array.from({ length: 5000 }, (_, k) => ({ t: Date.now() - k, type: "points", user: "u_speed" + (k % PLAYERS), contestId: live[0], points: 5, reason: "Purchase with brand coupon: Winter Glow Serum" }));
  db.aiUsage = Array.from({ length: 3000 }, (_, k) => ({ t: Date.now() - k, model: "claude-haiku-5-5", input: 2500, output: 1200, cost: 0.0009, ms: 9000, contestId: live[0], purpose: "pool", prompt: "v2" }));
  fs.writeFileSync(DB_FILE, JSON.stringify(db));
  return sessions;
}

async function time(fn) { const t = performance.now(); const r = await fn(); return { ms: performance.now() - t, r }; }
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const fmt = (a) => `median ${pct(a, 50).toFixed(1)} ms · p95 ${pct(a, 95).toFixed(1)} ms`;

await start(); await stop(); // first run writes the seed database
const sessions = fill();
await start();
try {

  // Like a browser: asks for gzip, and counts the bytes actually downloaded.
  const get = (cookie) => new Promise((resolve, reject) => {
    http.get(BASE + "/api/state", { headers: { "accept-encoding": "gzip", ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}) } }, (res) => {
      let n = 0; res.on("data", (d) => { n += d.length; }); res.on("end", () => resolve(n));
    }).on("error", reject);
  });
  const out = [], inn = [], act = [];
  let outBytes = 0, inBytes = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const a = await time(() => get()); out.push(a.ms); outBytes = a.r;
    const b = await time(() => get(sessions[i])); inn.push(b.ms); inBytes = b.r;
    const c = await time(() => fetch(BASE + "/api/action", {
      method: "POST", headers: { "Content-Type": "application/json", cookie: `${SESSION_COOKIE}=${sessions[ROUNDS + i]}` },
      body: JSON.stringify({ type: "purchase", productId: "p1" }),
    }).then((r) => { if (!r.ok) throw new Error(`action ${r.status}`); return r.arrayBuffer(); }));
    act.push(c.ms);
  }
  await stop();
  // What the server wrote on its last save: the same JSON a save sends to Postgres.
  const json = fs.readFileSync(DB_FILE, "utf8");
  const state = JSON.parse(json);
  const t0 = performance.now(); JSON.stringify(state); const stringifyMs = performance.now() - t0;
  const keys = ["users", "events", "aiUsage", "pools", "sessions", "contests"];
  const parts = keys.filter((k) => state[k]).map((k) => `${k} ${(JSON.stringify(state[k]).length / 1024).toFixed(0)} KB`).join(", ");
  console.log(`\nSpeed test: ${PLAYERS} players, ${ROUNDS} rounds (this laptop, local file storage)\n`);
  console.log(`Stored record (sent to the database on every save): ${(json.length / 1024).toFixed(0)} KB, JSON in ${stringifyMs.toFixed(1)} ms`);
  console.log(`  biggest parts: ${parts}`);
  console.log(`GET /api/state signed out: ${fmt(out)} · ${(outBytes / 1024).toFixed(0)} KB download`);
  console.log(`GET /api/state signed in:  ${fmt(inn)} · ${(inBytes / 1024).toFixed(0)} KB download`);
  console.log(`POST /api/action (Earn):   ${fmt(act)}`);
} finally {
  if (server.exitCode === null) await stop();
  fs.rmSync(DIR, { recursive: true, force: true });
}
