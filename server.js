// Credexon League — local server (Build 2)
// Serves the player app (/) and the brand admin panel (/admin), stores demo data in data/db.json,
// and generates contest quiz questions with Claude via the official Anthropic SDK.
// Run: npm start   (reads ANTHROPIC_API_KEY and ANTHROPIC_MODEL from .env)

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { QuizSchema, buildQuizPrompt, pickQuestions, norm, PROMPT_VERSIONS } from "./lib/quiz.js";
import { seedBrands, glowcartBrand, glowcartProfile, seedAds, TIME_ZONES, NEW_DEMO_BRANDS, demoContests, privateDemoContests, privateDemoShop, appleBrand, BRAND_LOOKS } from "./lib/brands.js";
import { createStore, LOG_KINDS } from "./lib/store.js";
import { COUNTED, NOT_COUNTED, newTotals, addLine, brandTotals, contestTotals, forgetBrand, activeOn, sumOf, lastDays, utcDay } from "./lib/totals.js";
import { cleanText, cleanName, nameKeys, nameLetters, APP_NAME } from "./lib/text.js";
import { parseCsv as readCsv } from "./lib/csv.js";
import * as auth from "./lib/auth.js";
import { hit, peek, clear as clearLimit } from "./lib/ratelimit.js";
import * as brandApi from "./lib/brandapi.js";
import { PRIZE_KINDS, GOODIE_STATUSES, prizeKind, isMoney } from "./lib/prizes.js";
import { COUNTRIES, OTHER, readPlace, placeName, placeZone, minAge, isOpen, excludableName, ageOn } from "./lib/places.js";
import { okWhileLocked, realDay, dayName, daysBetween, longestContest, adminStep, superStep, NO_STEP } from "./lib/control.js";
import { GAMES, GAME_INFO, pickSegment, expectedPayout, couponChance, odds, validateGameConfig, defaultGames, readCodes, LEAGUE_CODE } from "./lib/games.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.join(ROOT, "app");
const DATA_DIR = path.join(ROOT, "data");
const DB_FILE = process.env.DB_FILE || path.join(DATA_DIR, "db.json"); // DB_FILE lets you run a separate test copy
const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === "production";
// Render needs 0.0.0.0; locally we only listen on this computer.
const HOST = process.env.HOST || (IS_PROD ? "0.0.0.0" : "127.0.0.1");
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).trim().replace(/\/$/, "");
// Brand admins: comma-separated emails allowed into /admin and /api/admin/*.
const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // password sign-ins last 12 hours (magic-link sessions: 30 days)
const ADMIN_EMAILS = new Set(String(process.env.ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean));
// Behind Render's proxy the real visitor IP is in X-Forwarded-For. Each proxy *adds* the address it got the request from
// to the end of that header, and everything before it is whatever the caller sent (anyone can make it up). So only the
// entries Render's own proxies added are trusted (B2-6: the first entry let anyone get around every per-connection limit).
// TRUST_PROXY = how many entries Render's edge adds: 3 in production. Measured on staging on 24 Dec: every request
// arrives with 3 entries (the visitor's address as Cloudflare saw it, then two proxy addresses that change from request
// to request); the visitor's address was always 3rd from the end, matching Cloudflare's CF-Connecting-IP, also when the
// caller sent made-up entries. With 1, limits were counted per proxy, shared by strangers and easy to dodge. Set
// TRUST_PROXY in the environment only if that changes; 0 ignores the header. Locally the header is ignored unless it is set.
const TRUST_PROXY = /^\d+$/.test(process.env.TRUST_PROXY || "") ? Number(process.env.TRUST_PROXY) : IS_PROD ? 3 : 0;
// Safety cap on AI spend: max quiz generations per day across all players.
const AI_DAILY_LIMIT = Number(process.env.AI_DAILY_LIMIT) || 300;
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS) || 120_000; // one AI call is given up after this (shorter in tests)
const POOL_LOOK_MS = 3000; // how often a waiting player looks in the question pool again
const OTHER_COPY_MS = Number(process.env.OTHER_COPY_MS) || 5 * 60_000; // by then the copy a deploy replaces has stopped (shorter in tests)
const MODEL = process.env.ANTHROPIC_MODEL || "claude-haiku-5-5";

// USD per million tokens [input, output]. Used to show cost per quiz in the admin panel.
const PRICES = {
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-sonnet-5-5": [2, 10],
  "claude-opus-5-5": [4, 20],
};

// All API calls per connection per minute. A class on one Wi-Fi shares an IP, and 50 open pages reloading
// leaderboards after live changes make ~1,000 calls a minute between them.
const API_PER_IP_PER_MIN = 3000;
// Sign-in emails a day (B2-7), on top of 150 per 15 minutes per connection and 3 per 15 minutes per address:
// a class or office sharing one connection signs in many times a day, but nobody needs thousands.
const EMAILS_PER_CONNECTION_DAY = 500, EMAILS_PER_ADDRESS_DAY = 10; // the address cap counts per address and connection
const MAX_ACTIVE_CONTESTS = 5; // a player can be in at most 5 live contests at once
const WELCOME_COINS = 500; // what a new player gets, unless a super admin gave the brand its own number
const WELCOME_MAX = 5000;
const welcomeCoins = (B) => B.welcomeCoins ?? WELCOME_COINS; // read only when a wallet is opened; 0 = none

// Point rules a contest can switch on. 0 = this contest doesn't score that action.
const ACTIONS = {
  review: "Text review (30+ words)",
  photo: "Photo review",
  rating: "Star rating",
  referral: "Friend signs up via your link",
  purchase: "Purchase with brand coupon",
  ad: "Watch a sponsored ad to the end",
  quiz_correct: "Quiz: each correct answer",
  quiz_perfect: "Quiz: perfect-score bonus",
  streak: "Daily login streak (Day 1 points; Day 3 ×2, Day 5 ×3, Day 7 ×5)",
};
// Login streak (from the Credexon scoring sheet: Day 1 +5, Day 3 +10, Day 5 +15, Day 7 +25 when a contest's streak value is 5).
// Days 2, 4 and 6 keep the streak going without points; after Day 7 it starts again at Day 1. Days follow the brand's time zone.
const STREAK_MULTIPLIER = { 1: 1, 3: 2, 5: 3, 7: 5 };
// One date formatter per time zone, reused (making one per call was 3% of the server's time under load).
const dayFormat = new Map();
const dayIn = (tz, t = Date.now()) => {
  tz ||= "Asia/Kolkata";
  if (!dayFormat.has(tz)) dayFormat.set(tz, new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }));
  return dayFormat.get(tz).format(t); // "2026-11-30"
};
// The calendar day before a "YYYY-MM-DD" day. Not dayIn(tz, now - 24 hours): on the days clocks change, 24 hours back
// is two days back or still today, which reset login streaks in US and UK time zones (B1-12).
const dayBefore = (day) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); };
const validTz = (tz) => { try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; } };

// Quiz topics the brand admin can pick per contest. Default is a mix: mostly brand questions, plus industry and general knowledge.
// Brand questions may only use facts from the brand profile + catalog; industry and general questions must be well-established facts.
const TOPICS = {
  mix: "Good mix: brand + industry + general knowledge",
  brand_industry: "Brand + industry (no general knowledge)",
  brand_mix: "Brand only: story, products & launches",
  brand_story: "Brand only: story & facts",
  brand_products: "Brand only: products & best-sellers",
  brand_launches: "Brand only: launches, collections & offers",
  industry: "Industry knowledge only",
  general: "General knowledge only",
};
const DEFAULT_TOPIC = "mix";
// Currencies a brand can price its catalog in (symbol shown to players and used in quiz price questions).
const CURRENCIES = { USD: "$", GBP: "£", INR: "₹" };

const DIFFICULTIES = ["easy", "medium", "hard", "mixed", "balanced"]; // balanced = 1 easy, 3 medium, 1 hard per 5

// ---------- Seed data (fictional brand) ----------
// ---------- Ads (Build 5, simulated) ----------
// Brands run ad campaigns from the admin panel: from a partner ad network (simulated here: no real network is
// connected, revenue is an estimate from the eCPM the admin enters) or their own creative. Players watch an ad to
// the end in Rewards Shop → Earn for points in contests that score "ad". Tracked per campaign: impressions (ad
// served), plays (player pressed play), completions (watched to the end) and clicks (on the ad's link).
const AD_DAILY_CAP = 5; // completed ads per player per day (brand time zone)
// Instant games (Dec 10): only Apple has them for now (owner, Dec 10); other brands get games from the game library in /super.
const SEED_GAME_BRANDS = ["apple"];
function withSeedGames(brands) {
  for (const id of SEED_GAME_BRANDS) if (brands[id] && !brands[id].games) brands[id].games = defaultGames(true);
  return brands;
}
function seed() {
  const day = 86400000;
  const now = Date.now();
  const rivals = (scale) =>
    [["Vikram L", 640], ["Priya S", 585], ["Tara B", 520], ["Arjun M", 470], ["Neha K", 410], ["Rohan D", 355],
     ["Aisha T", 290], ["Kabir V", 240], ["Meera J", 180], ["Dev P", 130], ["Sana R", 85], ["Ishaan G", 40]]
      .map(([name, pts]) => ({ name, points: Math.round(pts * scale), seeded: true }));
  return {
    brands: withSeedGames(seedBrands()), // see lib/brands.js; Apple gets the instant games
    defaultBrand: "glowcart",
    contests: [
      {
        id: "winter", brandId: "glowcart", name: "GlowCart Winter League", tag: "FREE ENTRY · 30 days", status: "live", endsAt: now + 12 * day,
        desc: "Season-long. Earn points for reviews, referrals, purchases and the daily quiz. Top players win coins.",
        entry: { type: "free", fee: 0 },
        prizes: [{ upTo: 1, coins: 1000, note: "Winter Hamper" }, { upTo: 2, coins: 600 }, { upTo: 3, coins: 400 }, { upTo: 10, coins: 150 }],
        scoring: { review: 10, photo: 15, rating: 3, referral: 20, purchase: 30, ad: 3, quiz_correct: 10, quiz_perfect: 25, streak: 5 },
        quiz: { enabled: true, topic: "mix", difficulty: "mixed", questions: 5, maxPlays: 5 },
        seedPlayers: rivals(1),
      },
      {
        id: "trivia", brandId: "glowcart", name: "GlowCart Trivia Cup", tag: "FREE ENTRY · Quiz only · 7 days", status: "live", endsAt: now + 5 * day,
        desc: "Quiz contest: AI-written questions about GlowCart, the beauty & e-commerce industry, and general knowledge. Only quiz points count.",
        entry: { type: "free", fee: 0 },
        prizes: [{ upTo: 1, coins: 1000 }, { upTo: 2, coins: 500 }, { upTo: 3, coins: 250 }],
        scoring: { review: 0, photo: 0, rating: 0, referral: 0, purchase: 0, quiz_correct: 10, quiz_perfect: 25, streak: 0 },
        quiz: { enabled: true, topic: "mix", difficulty: "medium", questions: 5, maxPlays: 5 },
        seedPlayers: rivals(0.35),
      },
      {
        id: "weekend", brandId: "glowcart", name: "Weekend Sprint", tag: "50-COIN ENTRY · 3 days", status: "live", endsAt: now + 2 * day,
        desc: "Short and competitive. Pay 50 coins to enter; bigger prizes for the top 10. Reviews and purchases only.",
        entry: { type: "coins", fee: 50 },
        prizes: [{ upTo: 1, coins: 2500 }, { upTo: 2, coins: 1500 }, { upTo: 3, coins: 1000 }, { upTo: 10, coins: 300 }],
        scoring: { review: 15, photo: 20, rating: 5, referral: 0, purchase: 40, quiz_correct: 0, quiz_perfect: 0, streak: 5 },
        quiz: { enabled: false, topic: "brand_launches", difficulty: "easy", questions: 5, maxPlays: 5 },
        seedPlayers: rivals(0.4),
      },
      {
        id: "vip", brandId: "glowcart", name: "VIP Insiders Cup", tag: "VIP PASS · invite only", status: "live", endsAt: now + 6 * day,
        desc: "For VIP pass holders (buy one in the Rewards Shop). Hard quiz on GlowCart products.",
        entry: { type: "pass", fee: 0 },
        prizes: [{ upTo: 1, coins: 3000, note: "Full Spring collection" }, { upTo: 2, coins: 1500 }, { upTo: 3, coins: 1000 }],
        scoring: { review: 10, photo: 15, rating: 3, referral: 20, purchase: 30, ad: 3, quiz_correct: 15, quiz_perfect: 40, streak: 5 },
        quiz: { enabled: true, topic: "brand_products", difficulty: "hard", questions: 5, maxPlays: 3 },
        seedPlayers: rivals(0.7),
      },
    ],
    version: 18,
    excludedPlaces: {}, // "US-NJ" or "IN" -> { at, by, reason } (Dec 26)
    brandAdmins: {}, // email -> { brands: [ids], passwordHash?, invitedAt, invitedBy } (Dec 10)
    pools: {},
    users: {},
    reviews: {},
    loginTokens: {}, // sha256(token) -> { email, exp }
    loginCodes: {}, // email -> { hash: sha256(email:code), exp, tries } (one live code per email)
    sessions: {}, // sha256(session) -> { user, exp }
    events: [],
    aiUsage: [],
    track: [],
  };
}

// ---------- Storage ----------
// Postgres (Neon) when DATABASE_URL is set, otherwise the local data/db.json file. See lib/store.js.
// Rows (Dec 2026): a save writes only the rows that changed. Mark changed players, sessions and reviews.
// The tests set STORE_VERIFY=1, which fails on any unmarked change.
const STORE_VERIFY = process.env.STORE_VERIFY === "1";
const store = await createStore({ file: DB_FILE, databaseUrl: process.env.DATABASE_URL, verify: STORE_VERIFY });
let db;
// A new database: the seed, every demo brand's contests, and the logs (coin ledger, AI totals) set up. Used on first
// start and by "Reset demo data", so a reset works like a first start (B3-5: it had no coin ledger and no AI totals).
async function freshDb() {
  db = seed();
  for (const make of NEW_DEMO_BRANDS) db.contests.push(...demoContests(db.brands[make().id]));
  await loadLogs();
}
async function load() {
  db = await store.load();
  if (!db) { await freshDb(); save(); return; }
  // Upgrade older demo data: brand profile + brand-only quiz topics.
  if (!db.brands) {
    if (!Array.isArray(db.brand?.facts)) db.brand = glowcartProfile();
    db.brand.market ??= "India"; // brands before Demo Day were all Indian, priced in rupees
    db.brand.currency ??= "INR";
  }
  // v3: the default quiz became a brand + industry + general mix.
  if ((db.version || 0) < 3) {
    for (const c of db.contests) if (c.quiz.topic === "brand_mix" && ["winter", "trivia"].includes(c.id)) c.quiz.topic = "mix";
    const t = db.contests.find((c) => c.id === "trivia");
    if (t) t.desc = "Quiz contest: AI-written questions about GlowCart, the beauty & e-commerce industry, and general knowledge. Only quiz points count.";
    db.version = 3;
  }
  for (const c of db.contests) if (!Object.hasOwn(TOPICS, c.quiz.topic)) c.quiz.topic = DEFAULT_TOPIC;
  // v4: sign-in. Older name-only demo players stay on leaderboards but can't sign in.
  db.loginTokens ??= {};
  db.loginCodes ??= {};
  db.sessions ??= {};
  db.reviews ??= {};
  db.pools ??= {}; // contestId -> ready-made quiz sets (see "Question pools")
  db.excludedPlaces ??= {}; // "US-NJ" or "IN" -> { at, by, reason }: closed for every client brand (set in /super)
  // v5 (Build 4): login streaks. Existing contests score the streak (5 = sheet values), except quiz-only contests.
  if ((db.version || 0) < 5) {
    for (const c of db.contests) c.scoring.streak ??= c.id === "trivia" ? 0 : 5;
    for (const u of Object.values(db.users)) u.streak ??= { day: 0, last: null, best: 0 };
    db.version = 5;
  }
  db.version = Math.max(db.version || 0, 5);
  await loadLogs();
  // v7 (Build 5): per-contest tallies of points by kind, and winners saved on ended contests (admin Reports).
  // Older contests are filled in once from the activity log the server still holds.
  if (db.version < 7) {
    const kindOf = (reason = "") => reason.startsWith("Login streak") ? "streak" : reason.startsWith("Quiz") ? "quiz"
      : Object.keys(ACTIONS).find((k) => reason.startsWith(ACTIONS[k] + ":")) || "other";
    for (const c of db.contests) {
      if (!c.tally) {
        c.tally = {};
        for (const e of db.events) if (e.type === "points" && e.contestId === c.id) {
          const t = (c.tally[kindOf(e.reason)] ??= { count: 0, points: 0 });
          t.count++; t.points += e.points;
        }
      }
      if (c.status === "ended" && !c.winners) c.winners = db.events.filter((e) => e.type === "prize_paid" && e.contestId === c.id)
        .map((e) => ({ name: db.users[e.user]?.name || "Player", rank: e.rank, coins: e.coins, note: "" }));
    }
    db.version = 7;
  }
  // v8 (Build 5): ads. Seasonal and VIP contests score a fully watched ad (3 points); demo campaigns added once.
  if (db.version < 8) {
    for (const c of db.contests) c.scoring.ad ??= ["winter", "vip"].includes(c.id) ? 3 : 0;
    if (!db.brands) db.ads ??= seedAds();
    db.version = 8;
  }
  if (db.version < 9) migrateToBrands();
  // v10: the four new demo brands (Bonobos, Reformation, Nike, Amazon) and their demo contests, added once.
  if (db.version < 10) {
    for (const make of NEW_DEMO_BRANDS) {
      const B = make();
      if (db.brands[B.id]) continue;
      db.brands[B.id] = B;
      for (const c of demoContests(B)) if (!db.contests.some((x) => x.id === c.id)) db.contests.push(c);
    }
    // Apple came from the single-brand data (Demo Day): give it its colors, tagline and real-brand note.
    const A = db.brands.apple, seedA = appleBrand();
    if (A && !A.real) Object.assign(A, { real: true, tagline: A.tagline || seedA.tagline, theme: Object.keys(A.theme || {}).length ? A.theme : seedA.theme });
    db.version = 10;
  }
  // v11: the demo brands' pages take the look of each brand's own website. A theme an admin already changed
  // (it has a light/dark mode set) is left alone.
  if (db.version < 11) {
    for (const [id, look] of Object.entries(BRAND_LOOKS)) if (db.brands[id] && !db.brands[id].theme?.mode) db.brands[id].theme = { ...look };
    db.version = 11;
  }
  // A locked League must also be paused: that is what every player rule reads. The release before the lock can resume one
  // (after a roll back), because it doesn't know the lock.
  for (const B of Object.values(db.brands)) if (B.locked && !B.paused) B.paused = { at: B.locked.at, reason: "", byLock: true };
  // v12: brand admins, invited per brand from /super.
  if (db.version < 12) { db.brandAdmins ??= {}; db.version = 12; }
  // v13: the coin ledger starts with each wallet's current balance, so later lines add up from here. Only adds log lines.
  if (db.version < 13) {
    for (const u of Object.values(db.users)) for (const [brandId, W] of Object.entries(u.wallets || {}))
      keepLog("ledger", { t: Date.now(), user: u.key, brandId, amount: W.coins, balance: W.coins, kind: "opening", what: "Opening balance (ledger started)" });
    db.version = 13;
  }
  // v14: Apple's shop still held GlowCart's seed items (s1-s7, carried over when brands were split on Dec 8). Replace
  // them with Apple's own seed items, only if every item is still one of GlowCart's. Coupons players already hold stay.
  if (db.version < 14) {
    const A = db.brands.apple, glow = new Set(["s1", "s2", "s3", "s4", "s5", "s6", "s7"]);
    if (A?.shop?.length && A.shop.every((i) => glow.has(i.id))) {
      A.shop = appleBrand().shop;
      keepLog("events", { t: Date.now(), type: "shop_replaced", brandId: "apple", why: "GlowCart seed items" }); // not log(): brand events aren't set up yet while loading
    }
    db.version = 14;
  }
  // v15 (Dec 9 QA, S-01): remove the 7 test accounts the security tests left on the live database (Dec 2, when a laptop
  // copy pointed at it). Exact emails only; their sessions go too, and they leave any saved winners list. Approved by
  // the owner on Dec 9. A database without these accounts (every local copy, every test) is not changed.
  if (db.version < 15) {
    const gone = new Set(["admin@test.example",
      ...["1795402708427", "1795404156264", "1795404822616"].flatMap((n) => [`player.a.${n}@test.example`, `player.b.${n}@test.example`])]);
    const keys = new Set(Object.values(db.users).filter((u) => gone.has(u.email)).map((u) => u.key));
    if (keys.size) {
      for (const k of keys) { delete db.users[k]; markUser({ key: k }); }
      for (const [h, s] of Object.entries(db.sessions)) if (keys.has(s.user)) dropSession(h);
      for (const c of db.contests) if (Array.isArray(c.winners)) c.winners = c.winners.filter((w) => !keys.has(w.user));
      keepLog("events", { t: Date.now(), type: "test_players_removed", count: keys.size });
      console.log(`[migrate] removed ${keys.size} test account(s) left by the Dec 2 security tests`);
    }
    db.version = 15;
  }
  // v16 (Dec 10): instant games (Spin Wheel, Scratch Card). Only Apple gets them for now (owner, Dec 10); every other
  // brand has none until a super admin adds games from the game library in /super.
  if (db.version < 16) {
    withSeedGames(db.brands);
    db.version = 16;
  }
  if (db.version < 17) {
    migrateProductActions();
    db.version = 17;
  }
  if (db.version < 18) {
    // v17 briefly created players without the product-action map that older releases read.
    for (const u of Object.values(db.users)) u.done ??= {};
    db.version = 18;
  }
  save();
  // Migrations may have changed any row: compare them all once (expected, not "unmarked") and save, before the server
  // takes requests (with 100,000 players this takes about a second; done later it would stall players).
  store.checkAll(true);
  await store.sync();
}
// v17: different brands can both sell a product called p1. Prefer the recorded action's
// brand. When old logs have expired, only move a count if one wallet's catalog matches.
function migrateProductActions() {
  function move(u, brandId, key) {
    const wallet = u?.wallets?.[brandId];
    if (!wallet || !u.done?.[key]) return;
    (wallet.done ??= {})[key] = u.done[key];
    delete u.done[key];
    markUser(u);
  }
  for (const e of db.track) if (e.type === "action.done" && e.data) move(db.users[e.user], e.brandId, `${e.data.action}:${e.data.productId}`);
  for (const e of db.events) if (e.type === "action") move(db.users[e.user], e.brandId, `${e.action}:${e.productId}`);
  for (const u of Object.values(db.users)) {
    for (const key of Object.keys(u.done || {})) {
      const productId = key.slice(key.indexOf(":") + 1);
      const matches = Object.keys(u.wallets || {}).filter((id) => db.brands[id]?.products.some((p) => p.id === productId));
      if (matches.length === 1) move(u, matches[0], key);
      else {
        // No reliable attribution. Keep the count private and guard only the possible original brands.
        // A future brand with the same product id must still accept the player's first review.
        (u.unassignedActions ??= {})[key] = { count: u.done[key], brands: matches };
        delete u.done[key];
        markUser(u);
      }
    }
  }
}
// v9 (after Demo Day): brands side by side. The one brand the app held (db.brand + products, stats, shop, ads) becomes
// db.brands[<its id>]; GlowCart is rebuilt from its seed data if it isn't that brand; every contest gets a brandId;
// each player's coins, coupons, VIP pass, streak and ad count move into a wallet for that brand. Nothing is deleted.
function migrateToBrands() {
  const cur = db.brand;
  const id = cur.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "brand";
  const tz = /united states|\busa?\b/i.test(cur.market || "") ? "America/New_York" : cur.currency === "GBP" ? "Europe/London" : "Asia/Kolkata";
  db.brands = {
    [id]: { id, slug: id, theme: {}, name: cur.name, industry: cur.industry, market: cur.market, currency: cur.currency, timeZone: tz, facts: cur.facts,
      products: db.products || [], productStats: db.productStats || {}, shop: db.shop || [], ads: db.ads || [] },
  };
  if (id !== "glowcart") db.brands.glowcart = glowcartBrand(); // fresh from the seed (Yash, Dec 8: no Neon restore)
  db.defaultBrand = id;
  const glowIds = new Set(["winter", "trivia", "weekend", "vip"]);
  for (const c of db.contests) c.brandId ??= glowIds.has(c.id) || /glowcart/i.test(`${c.name} ${c.desc}`) ? "glowcart" : id;
  for (const u of Object.values(db.users)) {
    u.wallets ??= {};
    u.wallets[id] ??= { coins: u.coins ?? 0, coupons: u.coupons || [], hasVipPass: Boolean(u.hasVipPass), streak: u.streak || { day: 0, last: null, best: 0 }, ads: u.ads || null, history: u.history || [] };
    for (const k of ["coins", "coupons", "hasVipPass", "streak", "ads", "history"]) delete u[k];
  }
  for (const k of ["brand", "products", "productStats", "shop", "ads"]) delete db[k];
  db.version = 9;
}
// v6 (Build 5): the activity and AI-call logs live outside the state record (see lib/store.js).
// Keep the newest LOG_KEEP lines of each in memory for the admin panel; older lines stay in the database.
const LOG_KEEP = 5000;
// Brand events (client API events feed) are kept longer: about 10 MB at most.
const keepFor = (kind) => (["track", "ledger", "steps"].includes(kind) ? 50_000 : LOG_KEEP);
async function loadLogs() {
  const addAi = (t, a) => ({ calls: t.calls + 1, ok: t.ok + (a.ok ? 1 : 0), costUSD: t.costUSD + (a.ok ? a.costUSD || 0 : 0), okMs: t.okMs + (a.ok ? a.ms || 0 : 0) });
  const moved = {};
  for (const kind of LOG_KINDS) {
    // Lines still inside the state record (data from before Build 5, or written by an older version during a
    // rollback) move to the log table/file; the next save stores the state with empty lists, so they move once.
    const old = Array.isArray(db[kind]) ? db[kind] : [];
    const kept = await store.loadLog(kind, keepFor(kind));
    for (const row of old) store.append(kind, row);
    db[kind] = [...kept, ...old].slice(-keepFor(kind));
    moved[kind] = old;
  }
  // All-time AI totals, kept in the state so the admin cost panel stays right after old lines leave memory.
  if (db.aiTotals) db.aiTotals = moved.aiUsage.reduce(addAi, db.aiTotals);
  else db.aiTotals = db.aiUsage.reduce(addAi, { calls: 0, ok: 0, costUSD: 0, okMs: 0 });
  db.version = Math.max(db.version, 6);
}
// Admin totals (lib/totals.js): never count db.events or db.aiUsage for a number on a page. They hold only the newest
// lines of all brands together; `totals` has every line.
let totals = null; // null while load() runs: the lines it writes are added by countLogs() just after
// The brand a line belongs to: its contest's, or the one it names. None for a line of neither, or of a deleted private demo.
function brandOfLine(line, contestAt = (id) => db.contests.find((c) => c.id === id)) {
  const id = line.contestId ? contestAt(line.contestId)?.brandId : line.brandId;
  return id && Object.hasOwn(db.brands, id) ? id : null;
}
// Adds up every stored line, once at start-up (and after "Reset demo data"). The site opens after it, so its time is logged.
async function countLogs() {
  const t0 = Date.now(), fresh = newTotals(), byId = new Map(db.contests.map((c) => [c.id, c]));
  let n = 0;
  await store.sync(); // the lines load() wrote are in the log before it is read
  await store.eachLine(COUNTED, NOT_COUNTED, (kind, line) => { n++; addLine(fresh, kind, line, brandOfLine(line, (id) => byId.get(id))); });
  totals = fresh;
  console.log(`[totals] added up ${n} log lines in ${Date.now() - t0} ms`);
}
function keepLog(kind, row) {
  if (totals && COUNTED.includes(kind)) addLine(totals, kind, row, brandOfLine(row));
  db[kind].push(row);
  if (db[kind].length > keepFor(kind)) db[kind].splice(0, db[kind].length - keepFor(kind));
  store.append(kind, row);
}
// `changes` goes up on every save, so cached leaderboards are worked out again only after something changed.
let changes = 0;
// waitForWrite: resolves once it is stored. When that fails the change still stands and is tried again, and the error says so
// (unsaved), unless the route takes it back (savedOrUndone).
function save(options) {
  changes++; const pending = store.save(db, options); notifyLive();
  return options?.waitForWrite ? pending.catch((err) => { throw Object.assign(err, { unsaved: true }); }) : pending;
}
// A player changed: their row is written with the next save (see lib/store.js). Anything that changes a player who isn't
// the signed-in caller (ctx.user, marked after every request) must call this.
function markUser(u) { if (u) store.mark("user", u.key); }
function setSession(hash, s) { db.sessions[hash] = s; store.mark("session", hash); }
function dropSession(hash) { delete db.sessions[hash]; store.mark("session", hash); }
function dropReview(id) { delete db.reviews[id]; store.mark("review", id); }
// Production: compare every row every 10 minutes, so a change that was never marked is still saved (and logged).
if (IS_PROD) setInterval(() => store.checkAll(), 10 * 60_000).unref();

// ---------- Live updates (Build 5) ----------
// Open pages keep one Server-Sent Events connection (GET /api/live). After a change the server sends "change"
// (at most once a second) and pages reload /api/state, so leaderboards and points move without a refresh.
// One-way and built into Node and browsers: no websocket library needed. The message carries no data about players.
const liveClients = new Set();
const LIVE_MAX = 500, LIVE_PER_IP = 100; // a whole class on one Wi-Fi shares an IP (Demo Day: 30-50 phones)
function openLive(req, res, ip) {
  let fromIp = 0;
  for (const c of liveClients) if (c.ip === ip) fromIp++;
  if (liveClients.size >= LIVE_MAX || fromIp >= LIVE_PER_IP) { res.writeHead(429, { "Content-Type": "text/plain", "Retry-After": "30" }); return res.end("Too many live connections"); }
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.write("retry: 5000\n\n");
  const c = { res, ip };
  liveClients.add(c);
  req.on("close", () => liveClients.delete(c));
}
let liveTimer = null;
function notifyLive() {
  liveTimer ??= setTimeout(() => {
    liveTimer = null;
    for (const c of liveClients) c.res.write(`event: change\ndata: ${changes}\n\n`);
  }, 1000);
}
// A comment line every 25 s keeps proxies from closing quiet connections.
setInterval(() => { for (const c of liveClients) c.res.write(": ping\n\n"); }, 25_000).unref();
await load();
// One dropped connection while reading the log must not keep the site closed.
for (let left = 2; ; left--) try { await countLogs(); break; } catch (err) { if (!left) throw err; console.error("[totals] couldn't read the log, trying again:", err.message); await sleep(2000); }
// Deploys overlap the old and new copy of the app for a minute or so (Render starts the new one before stopping the old).
// Each copy hears which rows the other saved (Postgres NOTIFY) and takes them in, so neither works from stale rows.
// Objects are updated in place, so a request in progress keeps working on the same player, brand or contest.
// This is for that overlap only: two copies taking traffic for long could still both change one row at once.
function replaceInPlace(target, data) { for (const k of Object.keys(target)) delete target[k]; return Object.assign(target, data); }
// Started at the end of this file, just before the server goes live (see store.listen there).
function takeInOtherCopy(rows) {
  for (const [kind, id, data] of rows) {
    if (kind === "meta") {
      const gone = { ...db.goneDemos, ...data.state.goneDemos }; // both copies' deletions: neither may forget the other's (see deletePrivateDemo)
      Object.assign(db, data.state);
      if (Object.keys(gone).length) db.goneDemos = gone;
      const at = new Map(data.contestOrder.map((x, i) => [x, i]));
      db.contests.sort((a, b) => (at.get(a.id) ?? 1e9) - (at.get(b.id) ?? 1e9));
    } else if (kind === "contest") {
      const c = db.contests.find((x) => x.id === id);
      if (data === null) { if (c) db.contests.splice(db.contests.indexOf(c), 1); } else if (c) replaceInPlace(c, data); else db.contests.push(data);
    } else {
      const m = db[{ user: "users", session: "sessions", review: "reviews", brand: "brands", pool: "pools" }[kind]];
      if (!m) continue;
      if (data === null) delete m[id]; else if (m[id]) replaceInPlace(m[id], data); else m[id] = data;
    }
  }
  idx = null; boardEpoch++; changes++; notifyLive();
  console.log(`[store] took in ${rows.length} row(s) saved by another copy of the app`);
}

const adViews = new Map(); // viewId -> { user, adId, t, playedAt, clicked, done } (in memory: a view lasts minutes)
// Open quizzes (Dec 9 bug sheet: a refresh used up a play). A started quiz is kept on the player's own row,
// u.quizzes[contestId] = { id, contestId, play, questions (with the answer key), answers, askedAt, startedAt }, so a
// refresh, a restart or the other copy during a deploy brings back the same quiz: same questions, answers so far, no
// play lost. The answer key never goes to the browser (publicUser leaves u.quizzes out). One open quiz per contest.
// Timer: each question has QUIZ_SECONDS from when it was shown. The first: from the start. The next: from when the page
// shows it (POST /api/quiz/next), so time on the answer's result isn't taken from it (Dec 9 QA, L-01); at most
// QUIZ_READ_MAX_MS after the answer before it, so the clock can't be held back for long. An answer after the
// deadline, or a "time's up" (choice -1), is wrong. qz.answeredAt is set while the next question waits to be shown.
// An open quiz ends by itself QUIZ_TTL_MS after it started: the next start or page load scores the answers so far.
const QUIZ_SECONDS = Number(process.env.QUIZ_SECONDS || 20), QUIZ_READ_MAX_MS = Number(process.env.QUIZ_READ_MAX_SECONDS || 10) * 1000, QUIZ_GRACE_MS = 2000, QUIZ_TTL_MS = 30 * 60_000;
const quizStarting = new Map(); // "user:contest" -> the start in progress (a second tap or a refresh waits for it)
const quizDeadline = (qz) => (qz.answeredAt != null ? qz.answeredAt + QUIZ_READ_MAX_MS : qz.askedAt) + QUIZ_SECONDS * 1000;
const quizSecondsLeft = (qz) => Math.max(0, Math.min(QUIZ_SECONDS, Math.ceil((quizDeadline(qz) - Date.now()) / 1000)));
// The page shows the next question: its clock starts now (or at the reading limit). Returns true if anything changed.
function showNextQuestion(qz) {
  if (qz.answeredAt == null) return false;
  qz.askedAt = Math.min(Date.now(), qz.answeredAt + QUIZ_READ_MAX_MS);
  delete qz.answeredAt;
  return true;
}
function openQuiz(u, quizId) { return Object.values(u.quizzes || {}).find((q) => q.id === quizId) || null; }
// A question as the page gets it: no answer key.
const publicQuestion = ({ question, options, difficulty, category }) => ({ question, options, difficulty, category });
// What the page gets for an open quiz: the questions answered so far and the one on screen, never the ones after it, so
// they can't be read or looked up before their clock starts (B1-3); how many there are; the answers so far; time left.
// Each next question comes from POST /api/quiz/next when the page shows it.
function quizView(u, c, qz) {
  return {
    quizId: qz.id, play: qz.play, maxPlays: c.quiz.maxPlays, topic: TOPICS[c.quiz.topic], difficulty: c.quiz.difficulty,
    pointsPerCorrect: c.scoring.quiz_correct, perfectBonus: c.scoring.quiz_perfect, secondsPerQuestion: QUIZ_SECONDS,
    total: qz.questions.length,
    questions: qz.questions.slice(0, qz.answers.length + 1).map(publicQuestion),
    answered: qz.answers.map((choice, i) => ({ choice, correct: choice === qz.questions[i].correct, correctIndex: qz.questions[i].correct, explanation: qz.questions[i].explanation })),
    secondsLeft: quizSecondsLeft(qz),
  };
}
// Scores an open quiz (unanswered questions count as wrong) and closes it. Points only while the contest is open: a quiz
// finished (or closed after 30 minutes) past the contest's end time shows its score but adds no points (B1-2).
function scoreQuiz(u, qz, how = "finished") {
  const c = contestById(qz.contestId), j = u.joined[c.id];
  delete u.quizzes[qz.contestId];
  markUser(u);
  const correct = qz.questions.filter((q, i) => qz.answers[i] === q.correct).length;
  const total = qz.questions.length;
  const perfect = correct === total;
  // Nor for a player who can't earn here any more (their place closed while the quiz was open).
  const points = isLive(c) && !checkStatus(u, brandOf(c)) ? correct * (c.scoring.quiz_correct || 0) + (perfect ? c.scoring.quiz_perfect || 0 : 0) : 0;
  if (points > 0) credit(u, c, points, `Quiz: ${correct}/${total} correct${perfect ? " (perfect!)" : ""}`, "quiz");
  u.stats.quizCorrect += correct;
  if (j) j.correct = (j.correct ?? j.bestQuiz ?? 0) + correct; // this contest's right answers (brand stats); before Dec 11 only the best play was kept
  if (j) j.bestQuiz = Math.max(j.bestQuiz ?? 0, correct);
  log("quiz_completed", { user: u.key, contestId: c.id, correct, total, points, ...(how !== "finished" ? { how } : {}) });
  return { correct, total, perfect, points, ended: !isLive(c), playsLeft: c.quiz.maxPlays - (j?.plays || 0) };
}
// Quizzes left open past QUIZ_TTL_MS are scored with the answers given (checked when the player next loads the app).
function closeOldQuizzes(u) {
  let closed = false;
  for (const [id, qz] of Object.entries(u?.quizzes || {})) {
    if (!db.contests.some((c) => c.id === id)) { delete u.quizzes[id]; markUser(u); closed = true; } // its private demo was deleted
    else if (Date.now() - qz.startedAt > QUIZ_TTL_MS) { scoreQuiz(u, qz, "expired"); closed = true; }
  }
  if (closed) save();
}

// ---------- Helpers ----------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };
const contestById = (id) => db.contests.find((c) => c.id === id) || fail(404, "Contest not found");
// Open for play: live and its end time not passed. autoEndContests() ends and pays a contest up to a minute after its end
// time; from the end time on it takes no joins, Earn, streak or ad points, and no quiz starts or quiz points (B1-2).
const isLive = (c) => c.status === "live" && (!c.endsAt || c.endsAt > Date.now());
// Admin routes: the contest must belong to the brand being managed, so a brand admin can't touch another brand's contest.
// Admin routes change contests through this (prizes, demo players, dates), so its board is redone (touchBoard).
const brandContest = (id, B) => { const c = contestById(id); if (c.brandId !== B.id) fail(404, "Contest not found"); touchBoard(c); return c; };
// The signed-in player comes from the session cookie (set in the HTTP handler), never from the request body.
function requireUser(ctx) {
  return ctx.user || fail(401, "Please sign in first");
}
// A session made by a brand's store sign-in link (ctx.brandScope) plays only that brand. Player routes refuse
// anything of another brand with 403; normal sessions are unaffected.
function checkScope(ctx, brandId) {
  if (ctx.brandScope && brandId !== ctx.brandScope) fail(403, `This sign-in is for ${db.brands[ctx.brandScope]?.name || "one store"} only`);
}
// Player routes look contests up through this (never bare contestById), so a store session can't reach another brand's contest.
const playerContest = (ctx, id) => { const c = contestById(id); checkScope(ctx, c.brandId); return c; };
// A paused brand refuses new play (PAUSED_BLOCKS checks the page's brand). Routes that take the brand from a contest id
// check that contest's brand too, so X-Brand naming another brand can't get round the pause (Dec 11 review).
function refusePaused(B) {
  if (B?.paused) fail(423, `${B.name}'s League is paused for now. Your points and coins are safe.`);
}
// Locked brand (Dec 27): B.locked = { at, by, reason }, set only in /super. Locking also pauses the League (B.paused with
// byLock), so everything a pause stops is stopped by that. On top: no new players (checkStatus), no AI (generateQuiz), and
// the brand's own admins and API may only look, download, and serve players and winners (okWhileLocked). The reason is
// private: it goes on B.locked and in the record of steps, never into log(), which the brand's admins see. Players are only
// ever told "paused".
function refuseLocked(route, ctx) {
  if (ctx.brand.locked && !ctx.staff && !okWhileLocked(route)) fail(423, "Credexon has locked this League, so this can't be changed. You can still look at everything, download it, and serve your players and winners. Contact Credexon.");
}
// The record of steps: who changed what at a brand, for /super only. user is the admin's key (none for the brand's own API).
function keepStep(brandId, ctx, step, what) {
  if (!hasBrand(brandId) || PRIVATE_DEMO_ID.test(brandId)) return;
  keepLog("steps", { t: Date.now(), brandId, user: ctx.user?.key || null, staff: Boolean(ctx.user && isStaff(ctx.user)), step, what: cleanText(String(what), 400) });
}
// Called before a route runs; the function it returns writes the lines once the route has worked, or once it has changed
// something that the database hasn't confirmed yet (no answer then: out is undefined).
function stepsFor(route, b, ctx) {
  const [, , area] = route.split("/"), name = route.split(" ")[1];
  if (route.startsWith("GET ") || !["admin", "super", "v1"].includes(area)) return null;
  // The change is made by then: a line that can't be worked out must not turn the answer into an error.
  const answer = (line, out, otherwise) => { try { return typeof line === "function" ? line(out) : line; } catch { return otherwise; } };
  if (area === "v1") return route === "PUT /api/v1/brand/catalog" && !ctx.apiTest ? () => keepStep(ctx.brand.id, ctx, name, `Catalog replaced through the API: ${ctx.brand.products.length} products`) : null;
  if (area === "admin") {
    if (NO_STEP.has(name.slice("/api/admin/".length))) return null;
    const B = ctx.brand, line = adminStep(route, b, { B, contest: (id) => db.contests.find((c) => c.id === id && c.brandId === B.id)?.name || String(id), contestDays });
    return (out) => keepStep(B.id, ctx, name, answer(line, out, name));
  }
  const lines = superStep(route, b, { brandsOf: (email) => [...(db.brandAdmins[auth.normalizeEmail(email)]?.brands || [])], contractText: (id) => contractText(db.brands[id]?.contract) });
  return (out) => { for (const [id, what] of answer(lines, out, [])) keepStep(String(id), ctx, name, what); };
}
const contestDays = (days) => Math.min(90, Math.max(1, num(days, 7)));
const contractText = (k) => (k ? [k.endsOn ? `until ${dayName(k.endsOn)}` : "no end date", k.paid === null ? "" : k.paid ? "paid" : "not paid", k.note].filter(Boolean).join(", ") : "none");
// Two kinds of admin (Dec 10): Credexon staff (ADMIN_EMAILS, every brand) and brand admins, invited per brand by a
// super admin and stored in db.brandAdmins (email -> { brands, passwordHash?, invitedAt, invitedBy }).
const isStaff = (u) => Boolean(u?.email && ADMIN_EMAILS.has(u.email));
const brandAdminOf = (email) => (email && db.brandAdmins?.[email]) || null;
const isAdmin = (u) => isStaff(u) || Boolean(brandAdminOf(u?.email)?.brands?.length);
// The brands an admin may manage: all for staff, the invited ones for a brand admin.
const adminBrands = (u) => (isStaff(u) ? Object.keys(db.brands) : (brandAdminOf(u?.email)?.brands || []).filter((id) => db.brands[id]));
// Super admins (Credexon staff) see every client brand at /super. They must also be admins, so they sign in through the
// admin sign-in, and a brand's store sign-in link (which refuses admin emails) can never reach /super.
const SUPER_ADMIN_EMAILS = new Set(String(process.env.SUPER_ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean));
const isSuperAdmin = (u) => isStaff(u) && SUPER_ADMIN_EMAILS.has(u.email); // brand admins are never super admins
// ---------- Brands (Post-Demo Day Step 1) ----------
// Each request works on one brand: the player app and admin send it in the X-Brand header (from the page's ?brand=
// link); without one, the default brand. Contests belong to the brand in their brandId.
// hasBrand: only real brands, never a built-in name such as "constructor" or "__proto__" (B2-13).
const hasBrand = (id) => Object.hasOwn(db.brands, String(id));
const brandById = (id) => (hasBrand(id) ? db.brands[id] : null) || db.brands[db.defaultBrand] || Object.values(db.brands)[0];
const brandOf = (c) => brandById(c.brandId);
const brandContests = (B) => db.contests.filter((c) => c.brandId === B.id);
// The demo brands seeded by the app (GlowCart, Apple and the demo stores) carry a "demo" note in the player app's
// footer; a client brand added from /super doesn't (Dec 9 QA, L-10).
const DEMO_BRANDS = new Set(Object.keys(seedBrands()));
const storeConnected = (B) => (B.api?.keys || []).some((k) => !k.test); // has a live client API key
// Private demos (Dec 27): a League with a prospect's own products, made in /super for one booked call. B.privateDemo =
// { at, by, expiresAt }; the address is a long random id, so it can't be guessed and doesn't say whose demo it is. Deleted
// by itself after PRIVATE_DEMO_DAYS (see deletePrivateDemo). Both the flag and the id must match, so no other brand can
// ever count as one: a client brand's id is at most 30 characters and this one is 35.
const PRIVATE_DEMO_DAYS = 7, PRIVATE_DEMO_ID = /^pd-[0-9a-f]{32}$/;
const isPrivateDemo = (B) => Boolean(B?.privateDemo) && PRIVATE_DEMO_ID.test(B.id) && !DEMO_BRANDS.has(B.id);
const refusePrivateDemo = (B, what) => { if (isPrivateDemo(B)) fail(400, `A private demo can't have ${what}`); };
// Pilot-safe brands (Dec 13, approved by the owner): a real brand's League leaves out what contest law makes risky. No
// points for purchases, referrals or photo reviews (the last two are simulated), free entry only (no coin fee, no VIP
// pass), no instant games, no simulated network ads. B.pilotSafe = { on, at, by, reason }: on for every new brand, off
// for the demo brands; only a super admin changes it, with a reason to switch it off. The rules are applied when a
// route runs, so an older contest that still has purchase points in its settings gives none.
const PILOT_OFF = ["photo", "referral", "purchase"];
const isPilotSafe = (B) => Boolean(B?.pilotSafe?.on);
const actionsFor = (B) => isPilotSafe(B) ? Object.fromEntries(Object.entries(ACTIONS).filter(([k]) => !PILOT_OFF.includes(k))) : ACTIONS;
const scoringFor = (B, scoring) => isPilotSafe(B) ? { ...scoring, ...Object.fromEntries(PILOT_OFF.map((k) => [k, 0])) } : scoring;
const scoringOf = (c) => scoringFor(brandOf(c), c.scoring); // what the contest really scores now: use this, not c.scoring
// At a client brand the login streak is there only while a live contest gives points for it (Dec 27). With 0 in all of them
// it is hidden from players and not counted: nothing should ask a teenager to come back every day. Demos always have it.
const streakOn = (B) => !asksAge(B) || brandContests(B).some((c) => isLive(c) && scoringOf(c).streak > 0);
const adAllowed = (B, ad) => !(isPilotSafe(B) && ad.source === "network");
// What players see. An item that gives the brand's own codes has as many in stock as codes are free; which list isn't sent.
const shopFor = (B) => B.shop.filter((i) => !(isPilotSafe(B) && i.grantsPass)).map(({ pool, ...i }) => (pool ? { ...i, stock: stockOf(B, { ...i, pool }) } : i));
const prizesOf = (c) => c.prizes.map(({ pool, ...p }) => p);
// ---- Age and place check at client brands (pilot batch 2, Dec 26; lib/places.js has the ages and places) ----
// A client brand is any brand that isn't one of our demos, whether or not pilot-safe mode is on. A shopper answers once per
// brand: date of birth, country, state. Until then nothing opens there: no wallet, no welcome coins, no player.registered
// event. The birth date is used once and never stored; kept is u.checks[brandId] = { ok, at, country, region, placeAt,
// under18 }, and later the two answers (see choicesOf).
// Under age: refused at every client brand (u.tooYoung), with no second try. Each brand asks again even if another brand
// already did: a store can open a session for any email, so skipping the question would show that shopper plays elsewhere.
const isClientBrand = (B) => !DEMO_BRANDS.has(B.id);
// Private demos don't ask, like our other demos: nothing real can be won there, and a joke answer typed on a call would
// shut that person out of every client brand for good. The no-money rule for prizes still applies to them.
const asksAge = (B) => isClientBrand(B) && !isPrivateDemo(B);
const PLACE_CHANGE_MS = 30 * 86_400_000; // a place can be changed once in 30 days: people move, but it isn't a way round a closed state
const excludedCodes = () => Object.keys(db.excludedPlaces);
// Why this shopper can't play here, or null when they can.
// needed: not answered yet; refused: under age; closed: their place isn't open (now); paused: the brand is locked and they
// aren't a player yet, so they can't become one now (also at a demo brand, which asks nothing). A lock never makes someone
// who is refused or whose place is closed look fine.
function checkStatus(u, B) {
  if (!u) return null;
  const asks = asksAge(B), k = asks && Object.hasOwn(u.checks || {}, B.id) ? u.checks[B.id] : null;
  if (k && (!k.ok || u.tooYoung)) return "refused";
  if (k && !isOpen(k, excludedCodes())) return "closed";
  if (B.locked && !u.wallets?.[B.id]) return "paused";
  return asks && !k ? "needed" : null;
}
// Under age: off this brand's boards and without prizes too, also where they had passed before (the next player moves up).
// The brand on a store sign-in's log line: at a client brand only for its players, or its admins would see people who
// were refused or haven't answered yet.
const signedInAt = (u, brandId) => (brandId && (DEMO_BRANDS.has(brandId) || u.wallets?.[brandId]) ? { brandId } : {});
const refusedHere = (u, B) => Boolean(u.tooYoung) && asksAge(B);
const CHECK_MESSAGES = {
  needed: "Answer the two questions about your age and where you live first",
  refused: "Sorry, you can't take part in this League.",
  closed: "This League isn't open where you live right now.",
  paused: "This League is paused for now, so new players can't start yet.",
};
// Refuses a player action at B. walletOk: allowed with a wallet even when their place has closed since (spending coins,
// changing a name): they keep what they have, but can't join or earn more.
function refuseUnchecked(u, B, { walletOk = false } = {}) {
  const status = checkStatus(u, B);
  if (status && !(walletOk && status === "closed" && u.wallets?.[B.id])) fail(status === "paused" ? 423 : 403, CHECK_MESSAGES[status]);
}
// What the page shows about it. A player whose place closed later still sees their own coins and coupons (me is sent too).
function checkView(u, B) {
  const status = checkStatus(u, B);
  if (!status) return null;
  const k = u.checks?.[B.id];
  return { status, message: CHECK_MESSAGES[status],
    ...(status === "closed" ? placeView(k) : {}) };
}
const placeView = (k) => ({ place: placeName(k), changeFrom: k.placeAt + PLACE_CHANGE_MS });
// ---- Two questions after the check (Dec 27): marketing emails from the brand, and analytics ----
// Asked of every player at a client brand, one at a time and once each. Neither is a yes until they say so, and nothing in
// the League depends on the answer. Kept on the check: k.marketing and k.analytics = { yes, at, via }, via = "email" or
// "store" (which kind of sign-in gave it: a brand can open a store session itself, so a disputed yes can be looked up) or
// "age" (taken back for them). After a No the page never asks again by itself (New York bars it for the next calendar
// year); My Profile changes either one at any time.
// k.under18 is also kept there, never the birth date and never shown to the player, other players or the brand; /super
// counts them. It isn't worked out again, so it stays after they turn 18.
const CHOICES = ["marketing", "analytics"];
// Nobody under 18 in India may be tracked, even with a yes (from 13 May 2027), so the analytics question isn't asked, at
// any brand once they told one of them that they live there. A check from before the note was kept counts as under 18.
const noTracking = (u) => Object.values(u.checks || {}).some((k) => k.ok && k.country === "IN" && k.under18 !== false);
// This player's answers here: true, false, or null when not asked yet; no analytics key when it isn't offered.
function choicesOf(u, B) {
  const k = asksAge(B) ? u.checks?.[B.id] : null;
  if (!k?.ok) return null;
  return { marketing: k.marketing?.yes ?? null, ...(noTracking(u) ? {} : { analytics: k.analytics?.yes ?? null }) };
}
const wantsMarketing = (u, B) => !u.tooYoung && choicesOf(u, B)?.marketing === true;
// Saves an answer. The brand hears of a marketing answer only when it changes something for them (player.marketing).
function setChoice(u, brandId, choice, yes, via) {
  const k = u.checks[brandId], changed = (k[choice]?.yes === true) !== yes;
  k[choice] = { yes, at: Date.now(), via };
  if (!changed) return;
  if (choice === "marketing") log("marketing_choice", { user: u.key, brandId, marketingConsent: yes, via });
  else log("analytics_choice", { user: u.key, yes, via }); // no brand: its admins have no use for this one
}
// A store session (made with a brand's API key, so the brand could open one itself) never gets the analytics answer, nor
// the fact that the question isn't offered: that would tell the brand who is under 18 in India. Nothing is measured there.
// Taken out while the answer is written, wherever the player stands in it (some routes send them at the top, others as "me").
const hideFromStore = (ctx) => (ctx.brandScope ? (key, value) => (key === "analytics" ? undefined : value) : undefined);
// The signed-in player as this brand's page may show them: null until they pass the check (or have a wallet from before).
const playerHere = (u, B) => { const status = checkStatus(u, B); return !status || (status === "closed" && u.wallets?.[B.id]) ? u : null; };

// A product's review, rating and purchase counts. Own entries only: a product id such as "constructor" must never read a
// built-in JavaScript value (B2-10); a product without counts yet has none.
const statsOf = (B, id) => (Object.hasOwn(B.productStats, id) ? B.productStats[id] : { reviews: 0, ratings: [], purchases: 0 });
// What every visitor's page gets. Not the brand's facts: the quiz answers are in them, and maybe the brand's own notes.
const brandView = (B) => ({ id: B.id, slug: B.slug, name: B.name, tagline: B.tagline || "", real: Boolean(B.real), demo: DEMO_BRANDS.has(B.id), privateDemo: isPrivateDemo(B), storeConnected: storeConnected(B), industry: B.industry, market: B.market, currency: B.currency, timeZone: B.timeZone, theme: B.theme || {}, symbol: CURRENCIES[B.currency], paused: Boolean(B.paused), pilotSafe: isPilotSafe(B), hasAds: B.ads.some((a) => a.status === "active" && adAllowed(B, a)), hasStreak: streakOn(B), welcomeCoins: welcomeCoins(B) });
// Brand look (admin → Brand & products): colors as hex, plus light/dark, fonts, heading case, corners and button shape.
// Anything else is dropped, so a theme can never inject CSS.
const THEME_KEYS = ["acc", "accTxt", "btn", "btnTxt", "bg", "card", "side", "sideTxt", "txt", "mut", "line", "field"];
const THEME_CHOICES = { mode: ["dark", "light"], font: ["system", "arial", "helvetica", "serif", "mono"], head: ["system", "arial", "helvetica", "serif", "mono"], hcase: ["none", "upper"], corners: ["sharp", "soft", "round"], btnShape: ["square", "rounded", "pill"] };
const cleanTheme = (t = {}) => ({
  ...Object.fromEntries(THEME_KEYS.filter((k) => /^#[0-9a-f]{6}$/i.test(t[k] || "")).map((k) => [k, t[k].toLowerCase()])),
  ...Object.fromEntries(Object.entries(THEME_CHOICES).filter(([k, ok]) => ok.includes(t[k])).map(([k]) => [k, t[k]])),
});
// One Credexon coins wallet per brand: each brand runs League on its own site, so coins, coupons, the VIP pass,
// the login streak and the daily ad count belong to that brand. A player's first visit to a brand opens its wallet
// with the welcome coins.
// ext: the client's own ids for this shopper (store sign-in, Batch 3), put on a new wallet before its first event.
function walletOf(u, B, ext) {
  u.wallets ??= {};
  if (!u.wallets[B.id]) {
    if (!hasBrand(B.id)) fail(404, "League not found"); // a private demo deleted while this request was running
    refuseUnchecked(u, B); // no wallet at a client brand before the age and place check, whichever route asks
    markUser(u);
    // The store's ids that waited for the check (see applyExt) go on the new wallet, before its first event.
    if (!ext && u.heldExt?.[B.id]) { const held = u.heldExt[B.id]; delete u.heldExt[B.id]; return applyExt(u, B, held); }
    u.wallets[B.id] = { coins: 0, coupons: [], hasVipPass: false, streak: { day: 0, last: null, best: 0 }, ads: null, history: [], openedAt: Date.now(), ...(ext ? { ext } : {}) };
    indexUser(u);
    moveCoins(u, B, welcomeCoins(B), "welcome", "Welcome bonus");
    log("wallet_opened", { user: u.key, brandId: B.id, coins: welcomeCoins(B) });
    save();
  }
  return u.wallets[B.id];
}
// Every coin change in a wallet goes through here (Dec 10): it updates the balance, the player's coin history and
// stats, and writes one ledger line with the balance after it. Nothing else may change W.coins (checkLedger finds it).
// kind: welcome | prize | entry_fee | redeem | game_cost | game_win. Returns the wallet.
function moveCoins(u, B, amount, kind, what, ref) {
  const W = u.wallets[B.id];
  amount = Math.round(amount);
  if (!amount) return W;
  if (W.coins + amount < 0) fail(400, "Not enough coins");
  markUser(u);
  W.coins += amount;
  if (amount > 0) u.stats.coinsEarned += amount; else u.stats.coinsSpent -= amount;
  W.history.unshift({ t: Date.now(), what, coins: amount });
  keepLog("ledger", { t: Date.now(), user: u.key, brandId: B.id, amount, balance: W.coins, kind, what, ...(ref ? { ref } : {}) });
  return W;
}
// The ledger check: each wallet's newest ledger line must show its current balance, and each line must follow from the
// one before it (balance before + amount = balance after). A wallet with no line in memory (only the newest 50,000 are
// held) is counted as not checked. Names only, never emails.
function checkLedger() {
  const last = new Map(), broken = new Map();
  for (const r of db.ledger) {
    const k = r.user + "|" + r.brandId, prev = last.get(k);
    if (prev && r.kind !== "opening" && prev.balance + r.amount !== r.balance) broken.set(k, r.t);
    last.set(k, r);
  }
  const mismatches = [];
  let checked = 0, unchecked = 0;
  for (const u of Object.values(db.users)) for (const [brandId, W] of Object.entries(u.wallets || {})) {
    const k = u.key + "|" + brandId, r = last.get(k);
    if (!r) { unchecked++; continue; }
    checked++;
    if (r.balance !== W.coins || broken.has(k)) mismatches.push({ name: publicName(u), brandId, wallet: W.coins, ledger: r.balance, chainBroken: broken.has(k) });
  }
  return { at: Date.now(), checked, unchecked, mismatches };
}
// Once a day the server runs the check and logs any mismatch (shown in /super too, worked out fresh on each visit).
setInterval(() => { const r = checkLedger(); if (r.mismatches.length) { console.error(`[ledger] ${r.mismatches.length} wallet(s) don't match the ledger`); log("ledger_mismatch", { count: r.mismatches.length }); save(); } }, 86_400_000).unref();
// ---- Player indexes (Dec 2026, scaling) ----
// Who has a wallet at each brand, who is in each contest, and each email's player, so leaderboards, sign-in, admin
// counts and coupon look-ups don't go through every player in the app. Worked out from db.users when first needed
// (and again after a reset or a change saved by another copy); kept up to date by newUser, walletOf and join.
// Look-ups re-check the player itself, so an extra entry can never show the wrong player.
let idx = null;
function index() {
  if (!idx) { idx = { email: new Map(), brand: new Map(), contest: new Map(), ext: new Map(), name: new Map() }; for (const u of Object.values(db.users)) indexUser(u); }
  return idx;
}
function indexUser(u) {
  if (!idx) return;
  const add = (m, id) => { let s = m.get(id); if (!s) m.set(id, (s = new Set())); s.add(u.key); };
  if (u.email) idx.email.set(u.email, u.key);
  if (!/^Player \d+$/.test(u.name)) for (const k of nameKeys(publicName(u))) add(idx.name, k); // the app's own names can't be picked
  for (const [b, W] of Object.entries(u.wallets || {})) {
    add(idx.brand, b);
    if (W.ext?.externalId) { let m = idx.ext.get(b); if (!m) idx.ext.set(b, (m = new Map())); m.set(W.ext.externalId, u.key); } // brandId -> externalId -> user key
  }
  for (const c of Object.keys(u.joined || {})) add(idx.contest, c);
}
const usersIn = (m, id) => { const out = []; for (const k of index()[m].get(id) || []) if (db.users[k]) out.push(db.users[k]); return out; };
const brandPlayers = (B) => usersIn("brand", B.id).filter((u) => u.wallets?.[B.id]);
const contestPlayers = (c) => usersIn("contest", c.id).filter((u) => u.joined[c.id]);
function userByEmail(email) { const u = db.users[index().email.get(email)]; return u && u.email === email ? u : null; }
// The player a brand knows by its own user id (externalId), looked up only among that brand's players.
function userByExternalId(B, id) { const u = db.users[index().ext.get(B.id)?.get(id)]; return u?.wallets?.[B.id]?.ext?.externalId === id ? u : null; }
// Names never come from the email (Dec 9 QA, L-02): a new player is "Player 12345" until they pick a name. Players who
// signed up before that still have the part of their email before the @ stored as their name; publicName() shows them
// as "Player 12345" too (nothing stored changes), until they pick a name in My Profile. A name the player picked
// (nameChosen, B1-9) is always shown, even if it happens to be the first part of their own email.
const defaultName = (key) => "Player " + (parseInt(crypto.createHash("sha256").update(key).digest("hex").slice(0, 8), 16) % 90000 + 10000);
const emailName = (email) => String(email).split("@")[0].replace(/[^a-zA-Z0-9 ._-]/g, "").slice(0, 24) || "Player";
const publicName = (u) => (u.email && !u.nameChosen && u.name === emailName(u.email) ? defaultName(u.key) : u.name);
// Whether another player (real, or a sample one on a board) shows a name that looks the same (nameKeys in lib/text.js).
// The index only says whom to look at; each one is compared again, so an old entry of a renamed player does no harm.
function nameTaken(name, me) {
  const keys = nameKeys(name), same = (n) => nameKeys(n).some((k) => keys.includes(k));
  return keys.some((k) => [...(index().name.get(k) || [])].some((id) => id !== me.key && db.users[id] && same(publicName(db.users[id]))))
    || db.contests.some((c) => c.seedPlayers.some((p) => same(p.name)));
}
// A saved winner's name, hidden the same way if it was the email-based one (and not a name the player picked).
const winnerName = (w) => { const u = w.user && db.users[w.user]; return u?.email && w.name === emailName(u.email) && !(u.nameChosen && u.name === w.name) ? defaultName(u.key) : w.name; };
function newUser(email) {
  const key = "u_" + crypto.randomBytes(8).toString("hex");
  const name = defaultName(key);
  db.users[key] = {
    key, email, name, joined: {}, done: {}, seen: {}, wallets: {}, // older releases read done; new actions use the brand wallet
    stats: { quizPlays: 0, quizCorrect: 0, reviews: 0, ratings: 0, referrals: 0, purchases: 0, pointsEarned: 0, coinsEarned: 0, coinsSpent: 0, contestsJoined: 0 },
    createdAt: Date.now(),
  };
  markUser(db.users[key]); indexUser(db.users[key]);
  log("registered", { user: key });
  return db.users[key];
}
function log(type, data = {}) {
  keepLog("events", { t: Date.now(), type, ...data });
  track(type, data);
}
// Live contests of brand B the player has joined (the 5-contest limit and Earn actions are per brand).
function activeJoins(u, B) {
  return Object.keys(u.joined).filter((id) => db.contests.find((c) => c.id === id && isLive(c) && c.brandId === B.id));
}
// Contest leaderboard (Build 5 rules):
// - Real players are ranked 1, 2, 3… by points. On equal points, whoever reached that score first ranks higher.
// - Demo players (seeded so a new contest isn't empty) are shown in points order but have no rank and never win:
//   prizes go to real players by their rank, so a demo player can never take a prize place from a real one.
// Worked out again only when something shown on that board changed (Dec 2026, scaling: before, every save threw away
// every board, and each page load re-ranked every player). touchBoard(c) is called where points, quiz plays,
// membership, names, prizes or the contest itself change; touchBrandBoards(B) where a brand's player boards change
// (streaks, prizes). A changed board is redone at most once a second (BOARD_REFRESH_MS): with many people playing a
// brand's boards change several times a second, and pages hear about changes at most once a second anyway (live
// updates); a player's own points and coins are always exact. Safety net: a board is also redone after 10 s, and with
// STORE_VERIFY=1 (tests) every cached board is compared with a fresh one and a stale one is counted (/api/health "staleBoards").
const boardVer = new Map(); // contestId or "brand:<id>" -> version
let boardEpoch = 0, staleBoards = 0; // boardEpoch: every board at once (names, reset, rows from another copy)
const BOARD_MAX_AGE = 10_000, BOARD_REFRESH_MS = Number(process.env.BOARD_REFRESH_MS ?? 1000);
// A cached board is used while nothing on it changed, or while it is less than BOARD_REFRESH_MS old; never past BOARD_MAX_AGE.
const boardFresh = (hit, key) => hit && Date.now() - hit.at < BOARD_MAX_AGE && (hit.v === boardKey(key) || Date.now() - hit.at < BOARD_REFRESH_MS);
function touchBoard(c) { if (!c) return; boardVer.set(c.id, (boardVer.get(c.id) || 0) + 1); touchBrandBoards({ id: c.brandId }); }
function touchBrandBoards(B) { const k = "brand:" + B.id; boardVer.set(k, (boardVer.get(k) || 0) + 1); }
const boardKey = (id) => `${boardEpoch}:${boardVer.get(id) || 0}`;
const boardCache = new Map(); // contestId -> { v, at, rows, rankOf, rowOf }
function standings(c) {
  const hit = boardCache.get(c.id);
  if (boardFresh(hit, c.id)) {
    if (STORE_VERIFY && hit.v === boardKey(c.id)) { const fresh = buildStandings(c); if (JSON.stringify(fresh.rows) !== JSON.stringify(hit.rows)) { staleBoards++; console.error(`[boards] stale board for contest ${c.id}`); boardCache.set(c.id, fresh); return fresh.rows; } }
    return hit.rows;
  }
  const b = buildStandings(c);
  boardCache.set(c.id, b);
  return b.rows;
}
function buildStandings(c) {
  const v = boardKey(c.id);
  const real = contestPlayers(c).filter((u) => !refusedHere(u, brandOf(c)))
    .map((u) => { const j = u.joined[c.id]; return { name: publicName(u), points: j.points, user: u.key, at: j.lastScoredAt ?? j.joinedAt ?? 0 }; })
    .sort((a, b) => b.points - a.points || a.at - b.at)
    // A rank (and a prize) needs at least 1 point (Dec 9 QA, G-01): joining and doing nothing wins nothing.
    .map(({ at, ...p }, i) => (p.points > 0 ? { ...p, rank: i + 1, prize: prizeFor(c, i + 1) } : { ...p, rank: null, prize: null }));
  const demo = c.seedPlayers.map((p) => ({ name: p.name, points: p.points, demo: true, rank: null, prize: null }));
  // Merge for display: by points, and a real player goes above a demo player on equal points.
  const rows = [];
  let d = [...demo].sort((a, b) => b.points - a.points), i = 0, k = 0;
  while (i < real.length || k < d.length) rows.push(k >= d.length || (i < real.length && real[i].points >= d[k].points) ? real[i++] : d[k++]);
  return { v, at: Date.now(), rows, players: real.length, rankOf: new Map(real.filter((p) => p.rank).map((p) => [p.user, p.rank])), rowOf: new Map(real.map((p) => [p.user, p])) };
}
const rankIn = (c, u) => { standings(c); return boardCache.get(c.id).rankOf.get(u.key) ?? null; };
const realPlayers = (c) => { standings(c); return boardCache.get(c.id).players; };
// What players see: the top 20 rows, plus your own row if you're further down. No player ids are sent.
const BOARD_TOP = 20;
function publicBoard(c, me) {
  const rows = standings(c);
  const view = (p) => ({ rank: p.rank, name: p.name, points: p.points, prize: p.prize, demo: Boolean(p.demo), you: Boolean(me && p.user === me.key) });
  const top = rows.slice(0, BOARD_TOP).map(view);
  const mine = me && !top.some((r) => r.you) ? boardCache.get(c.id).rowOf.get(me.key) : null;
  return mine ? [...top, { ...view(mine), gap: true }] : top;
}
function prizeFor(c, rank) {
  const p = c.prizes.find((x) => rank <= x.upTo);
  return p ? { coins: p.coins, note: p.note || "", ...(p.kind && p.note ? { kind: p.kind } : {}) } : null;
}
// kind: the Earn action type (review, rating, purchase, …), "quiz" or "streak"; counted per contest for admin Reports.
function credit(u, c, points, reason, kind) {
  markUser(u); touchBoard(c);
  u.joined[c.id].points += points;
  c.tally ??= {};
  const t = (c.tally[kind] ??= { count: 0, points: 0 });
  t.count++; t.points += points;
  u.joined[c.id].lastScoredAt = Date.now(); // tie-break: on equal points, who got there first ranks higher
  u.stats.pointsEarned += points;
  log("points", { user: u.key, contestId: c.id, points, reason });
}
// What the player did at one brand, for that brand's page. A brand's store can open a session for any shopper email
// (client API sign-in link), so the page must never show what the shopper did at other brands (Dec 11 review).
// u.stats (all brands) stays for staff totals. A player whose activity is all at this brand gets u.stats as before;
// otherwise each number comes from this brand's contests, products, coin history, store orders and ads. u.statsElsewhere:
// part of u.stats comes from a private demo that has been deleted.
function playerAtBrand(u, B) {
  const W = u.wallets?.[B.id] || { history: [] };
  const ids = new Set(B.products.map((p) => p.id));
  const done = Object.fromEntries(Object.entries(W.done || {}).filter(([k]) => ids.has(k.slice(k.indexOf(":") + 1))));
  const joined = Object.entries(u.joined).filter(([id]) => db.contests.find((c) => c.id === id)?.brandId === B.id).map(([, j]) => j);
  const onlyHere = Object.keys(u.wallets || {}).every((id) => id === B.id) && joined.length === Object.keys(u.joined).length
    && !u.unassignedActions && !u.statsElsewhere;
  if (onlyHere) return { stats: u.stats, done, since: isClientBrand(B) ? W.openedAt ?? u.createdAt : u.createdAt };
  const sum = (f) => joined.reduce((s, j) => s + (f(j) || 0), 0);
  const times = (type) => Object.entries(W.done || {}).filter(([k]) => k.startsWith(type + ":")).reduce((s, [, n]) => s + n, 0);
  const coins = W.history.map((h) => h.coins || 0);
  const stats = {
    quizPlays: sum((j) => j.plays), quizCorrect: sum((j) => j.correct ?? j.bestQuiz), // bestQuiz: plays from before j.correct was kept
    reviews: times("review"), ratings: times("rating"), referrals: times("referral"), purchases: times("purchase") + (W.orders?.length || 0),
    pointsEarned: sum((j) => j.points), contestsJoined: joined.length, adsWatched: W.adsWatched || 0,
    coinsEarned: coins.filter((n) => n > 0).reduce((s, n) => s + n, 0), coinsSpent: -coins.filter((n) => n < 0).reduce((s, n) => s + n, 0),
  };
  return { stats, done, since: W.openedAt ?? W.history.at(-1)?.t ?? null };
}
// Coins this wallet won as contest prizes: the history lines that start with "Prize" (game wins never do). The Rewards
// board and My Profile's "Coins won in prizes" both count this (B1-16: the profile counted every coin earned).
const prizeCoins = (W) => W.history.filter((h) => h.what.startsWith("Prize")).reduce((s, h) => s + (h.coins || 0), 0);
function publicUser(u, B) {
  if (!u) return null;
  const W = walletOf(u, B), here = playerAtBrand(u, B);
  const joined = Object.fromEntries(Object.entries(u.joined).flatMap(([id, j]) => {
    const c = db.contests.find((x) => x.id === id);
    return c && c.brandId === B.id ? [[id, { ...j, rank: rankIn(c, u), ...(u.quizzes?.[id] ? { openQuiz: true } : {}) }]] : [];
  }));
  // Only ever sent to the player themself (via their own session). Coins, coupons and streak are this brand's wallet.
  // The internal user key is never sent: the page uses the per-brand player id (pid), the same id the client API shows.
  const at = isClientBrand(B) ? u.checks?.[B.id] : null; // where they said they live, and when they can change it
  const choices = choicesOf(u, B);
  return { pid: playerId(B, u.key), ...(at?.country ? placeView(at) : {}), ...(choices ? { choices } : {}), email: u.email, isAdmin: isAdmin(u), name: publicName(u), createdAt: here.since, adsLeftToday: AD_DAILY_CAP - (W.ads?.day === dayIn(B.timeZone) ? W.ads.count : 0), coins: W.coins, joined, stats: { ...here.stats, prizeCoins: prizeCoins(W) }, streak: W.streak, coupons: W.coupons, hasVipPass: W.hasVipPass, done: here.done, doneBefore: Object.keys(u.unassignedActions || {}).filter((k) => u.unassignedActions[k].brands.includes(B.id)), history: W.history.slice(0, 50) };
}
function avg(a) { return a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0; }
function costOf(model, usage) {
  const p = PRICES[model];
  if (!p || !usage) return null;
  return (usage.input_tokens * p[0] + usage.output_tokens * p[1]) / 1e6;
}

// ---------- AI quiz generation (prompt and checks live in lib/quiz.js) ----------
const PROMPT_VERSION = PROMPT_VERSIONS.includes(process.env.QUIZ_PROMPT_VERSION) ? process.env.QUIZ_PROMPT_VERSION : "v2";
// Everything the model may use: brand profile + live catalog stats (so "best-seller" and "top-rated" questions match the shop).
// No live counts (purchases, reviews, ratings) in the brief: they change every day while question sets are kept, so
// "best-selling" answers went out of date (Dec 9 QA, L-14). Best-sellers come only from the brand's own facts.
function brandBrief(B) {
  const products = B.products.map((p) => ({ name: p.name, category: p.category, [`price_${B.currency.toLowerCase()}`]: p.price, details: p.details }));
  return { brand: B.name, industry: B.industry, market: B.market, currency: B.currency, facts: B.facts, products };
}

let client = null;
function claude() {
  if (!process.env.ANTHROPIC_API_KEY) fail(503, "AI quiz is not set up yet: add ANTHROPIC_API_KEY to the .env file and restart the server.");
  client ??= new Anthropic({ timeout: AI_TIMEOUT_MS, maxRetries: 1 }); // a call normally takes about 17 s; one that hangs must not keep players waiting (the SDK's own limit is 10 minutes, tried three times)
  return client;
}

// AI calls made today, failed ones included (the server's own day: UTC on Render). Calls the service refused (a dead key, no
// credit) cost nothing and are left out: they used up the day, so quizzes stayed down after the key was replaced.
let aiRunning = 0; // calls on their way: they are in the log only once they are answered, and must count before that
function aiLimitReached() {
  const dayStart = new Date().setHours(0, 0, 0, 0);
  return db.aiUsage.filter((a) => a.t >= dayStart && !a.refused).length + aiRunning >= AI_DAILY_LIMIT;
}

async function generateQuiz({ brand, topic, difficulty, count, avoid = [], contestId = null, purpose = "play" }) {
  if (brand.locked) fail(423, `${brand.name}'s League is locked. Unlock it in /super before writing questions.`);
  const anthropic = claude();
  if (aiLimitReached()) fail(429, "The quiz is very popular today; please try again tomorrow.");
  const { system, user: userMsg, quota } = buildQuizPrompt({ brief: brandBrief(brand), topic, difficulty, count, avoid, version: PROMPT_VERSION });

  const started = Date.now();
  const record = { t: started, model: MODEL, prompt: PROMPT_VERSION, purpose, brandId: brand.id, contestId, topic, difficulty, count, ok: false };
  aiRunning++;
  try {
    // create(), not parse(): parse() throws on a cut-off answer before its tokens and cost can be noted below.
    const format = zodOutputFormat(QuizSchema);
    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 16000, // the model's own reasoning counts too: at 8,000 some sets were cut off (live, Dec 27)
      system,
      messages: [{ role: "user", content: userMsg }],
      output_config: { format },
    });
    Object.assign(record, {
      ms: Date.now() - started,
      input_tokens: response.usage?.input_tokens ?? 0,
      output_tokens: response.usage?.output_tokens ?? 0,
      costUSD: costOf(MODEL, response.usage),
      stop_reason: response.stop_reason,
    });
    if (response.stop_reason === "refusal") fail(502, "The AI declined to write this quiz. Try a different topic.");
    if (response.stop_reason === "max_tokens") fail(502, "The AI response was cut off. Please try again.");
    let parsed = null;
    try { parsed = format.parse(response.content.find((x) => x.type === "text")?.text ?? ""); } catch { /* not the JSON we asked for */ }
    if (!parsed) fail(502, "The AI returned questions in an unexpected format. Please try again.");
    const questions = pickQuestions(parsed, { quota, count, avoid, version: PROMPT_VERSION, difficulty });
    if (questions.length < count) fail(502, "The AI returned too few valid questions. Please try again.");
    record.ok = true;
    return questions;
  } catch (err) {
    record.ms ??= Date.now() - started;
    // The AI answered, but with nothing usable (cut off, too few good questions): asking again usually works. A refused
    // key, no credit or an AI service that is down stays that way, so those are not worth another try.
    const badReply = !(err instanceof Anthropic.APIError);
    if (err instanceof HttpError) { record.error = err.message; err.badReply = badReply; throw err; }
    // Refused for a reason that lasts (key, credit, spend limit, model): someone has to fix it (needsAttention).
    const spendLimit = err?.errorCode === "enforced_spend_limit_reached";
    if (spendLimit || (err?.status >= 400 && err.status <= 404)) record.refused = true;
    let msg = "The AI service is unavailable right now. Please try again.";
    if (err instanceof Anthropic.AuthenticationError) msg = "The Anthropic API key was rejected. Check ANTHROPIC_API_KEY (in Render on the live site, in .env locally).";
    else if (err instanceof Anthropic.PermissionDeniedError) msg = "This API key can't use the selected model. Check ANTHROPIC_MODEL (in Render on the live site, in .env locally).";
    else if (err instanceof Anthropic.NotFoundError) msg = `Model "${MODEL}" was not found. Check ANTHROPIC_MODEL (in Render on the live site, in .env locally).`;
    else if (spendLimit || err?.status === 402 || (err instanceof Anthropic.BadRequestError && /credit|billing|usage limit/i.test(err.message)))
      msg = "The Anthropic account is out of API credit or has reached its spend limit. Check billing and limits in the Console.";
    else if (err instanceof Anthropic.RateLimitError) msg = "Too many quiz requests right now. Wait a moment and try again.";
    else if (err instanceof Anthropic.BadRequestError) msg = "The quiz request was rejected by the AI service.";
    else if (err instanceof Anthropic.APIConnectionError) msg = "Couldn't reach the AI service. Check your internet connection.";
    record.error = msg;
    console.error("[quiz] generation failed:", err?.status ?? "", err?.message ?? err);
    throw Object.assign(new HttpError(502, msg), { badReply });
  } finally {
    aiRunning--;
    keepLog("aiUsage", record);
    const t = db.aiTotals;
    t.calls++; if (record.ok) { t.ok++; t.costUSD += record.costUSD || 0; t.okMs += record.ms || 0; }
    save();
  }
}

// ---------- Question pools (faster quiz) ----------
// Each contest keeps a few ready-made quiz sets, so most plays start instantly with no AI wait.
// A set can be served to many players (cheaper per play), but never to a player who has seen any of its questions.
// Sets are written by the same generateQuiz() rules, kept server-side with their answer key, and refilled in the background.
const POOL_TARGET = 12; // ready sets per contest (enough for a class of 50 to start every play instantly)
const POOL_RETRIES = 2; // tries again after an unusable AI answer, in a row
const POOL_MAX_USES = 60; // retire a set after this many plays so questions stay fresh
const poolKey = (c) => `${c.quiz.topic}|${c.quiz.difficulty}|${c.quiz.questions}`;
function poolFor(c) {
  // Changing the contest's quiz settings starts a fresh pool.
  if (db.pools[c.id]?.key !== poolKey(c)) db.pools[c.id] = { key: poolKey(c), sets: [] };
  return db.pools[c.id];
}
// Same questions, new order of questions and options (and a matching answer key) for each player.
function reshuffle(questions) {
  return questions.map((q) => {
    const order = [0, 1, 2, 3].sort(() => Math.random() - 0.5);
    return { ...q, options: order.map((i) => q.options[i]), correct: order.indexOf(q.correct) };
  }).sort(() => Math.random() - 0.5);
}
function takeFromPool(c, seenQuestions) {
  const seen = new Set(seenQuestions.map(norm));
  const pool = poolFor(c);
  // Any unseen set, picked at random: handed out in order, a second account's next set was the one the first had just learned.
  const unseen = pool.sets.filter((s) => s.questions.every((q) => !seen.has(norm(q.question))));
  if (!unseen.length) return null;
  const set = unseen[crypto.randomInt(unseen.length)];
  set.uses++;
  if (set.uses >= POOL_MAX_USES) pool.sets.splice(pool.sets.indexOf(set), 1);
  return reshuffle(set.questions);
}
function addToPool(c, questions) {
  const pool = poolFor(c);
  // Up to one set per play: with 20 plays a player gets past 12 sets, and a set written for one player then serves the others.
  if (pool.sets.length < Math.max(POOL_TARGET, c.quiz.maxPlays)) pool.sets.push({ questions, uses: 1, t: Date.now() });
}
const refilling = new Map(); // contestId -> { pool, job }: the refill in progress (one AI call per pool at a time)
const poolSize = (c) => { const sets = db.pools[c.id]?.key === poolKey(c) ? db.pools[c.id].sets.length : 0; return { sets, target: Math.max(POOL_TARGET, sets) }; };
// The set being written for the contest's pool as it is now. One for a pool that a facts, catalog or quiz setting change has
// replaced doesn't count: it will be thrown away, so nobody should wait for it.
const refillOf = (c) => { const r = refilling.get(c.id); return r && r.pool === db.pools[c.id] && r.pool.key === poolKey(c) ? r.job : null; };
const writing = new Map(); // contestId -> the set being written for a player who found the pool empty (startQuiz)
// Adds sets in the background until the pool is full (never makes a player wait unless the pool is empty).
// Counts toward AI_DAILY_LIMIT and is logged in db.aiUsage. Returns the refill in progress, so callers can wait for it.
function refillPool(c, misses = 0) {
  if (c.status !== "live" || !c.quiz.enabled || brandOf(c).locked || !process.env.ANTHROPIC_API_KEY) return Promise.resolve();
  if (refillOf(c)) return refillOf(c);
  const pool = poolFor(c);
  if (pool.sets.length >= POOL_TARGET) return Promise.resolve();
  const job = (async () => {
    let ok = false, again = false;
    try {
      // Nothing any ready set asks. After a try that gave too few questions only the last 60: a brand with few facts may have no
      // other questions left, and a pool that never fills would cost three AI calls at every quiz start.
      const avoid = pool.sets.flatMap((s) => s.questions.map((q) => q.question)).slice(misses ? -60 : 0);
      const questions = await generateQuiz({ brand: brandOf(c), topic: c.quiz.topic, difficulty: c.quiz.difficulty, count: c.quiz.questions, avoid, contestId: c.id, purpose: "pool" });
      if (db.pools[c.id] === pool) { pool.sets.push({ questions, uses: 0, t: Date.now() }); save(); ok = true; }
    } catch (err) {
      again = err.badReply && misses < POOL_RETRIES;
      console.error(`[pool] refill for ${c.id} failed${again ? ", trying again" : ""}:`, err.message);
    } finally {
      if (refilling.get(c.id)?.pool === pool) refilling.delete(c.id); // not the newer pool's
    }
    // Keep going until full. One unusable answer is tried again (at most POOL_RETRIES in a row), so it can't leave a pool
    // half full; anything else stops the filling (a failing AI service must not loop).
    // The first set ends the wait of whoever asked (a player, the admin's button); a retry keeps them waiting for it.
    if (db.pools[c.id] !== pool || pool.sets.length >= POOL_TARGET) return;
    if (ok) refillPool(c);
    else if (again) await refillPool(c, misses + 1);
  })();
  refilling.set(c.id, { pool, job });
  return job;
}
// A brand's facts or catalog changed: its old questions may be wrong now, so start that brand's pools again.
// Other brands' pools are left alone.
// A store that sends the same catalog every hour, or a new colour, changes nothing the questions are written from: the ready
// sets stay (writing 12 new ones costs 12 AI calls). before = briefOf(B) from before the change.
const briefOf = (B) => JSON.stringify(brandBrief(B));
function clearPoolsIfChanged(B, before) { const changed = briefOf(B) !== before; if (changed) clearPools(B); return changed; }
function clearPools(B) { for (const c of brandContests(B)) delete db.pools[c.id]; }

// ---------- Needs attention (Dec 27) ----------
// What someone at Credexon should look at now: quizzes that can't be written, and changes that aren't being saved. It never
// calls the AI: it reads the log of real calls, so a dead key is noticed at the first call after it died. No ready sets is
// not a problem by itself (a new contest starts that way, and the first player's quiz is written on the spot).
const POOL_GRACE_MS = 10 * 60_000, SAVE_GRACE_MS = 2 * 60_000, OLD_FAILURE_MS = 24 * 60 * 60_000;
function needsAttention(now = Date.now()) {
  const list = [], add = (text, since = null) => list.push({ text, since });
  const { failingSince, setAside } = store.stats;
  if (failingSince && now - failingSince >= SAVE_GRACE_MS) add("Changes aren't being saved to the database. They are kept in memory and tried again, but a restart now would lose them. Check Neon and Render's log.", failingSince);
  if (setAside) add(`The database refused data ${setAside} time${setAside === 1 ? "" : "s"} since the server started (the same row can count twice). Find "[store] set aside" in Render's log and fix that row; a restart then clears this line.`);
  const quizzes = db.contests.filter((c) => isLive(c) && c.quiz?.enabled && !brandOf(c).paused);
  if (!quizzes.length) return list;
  if (!process.env.ANTHROPIC_API_KEY) { // staging and local copies have none on purpose; they keep their data in a file
    if (IS_PROD && store.kind === "postgres") add("No AI key is set, so no quiz questions can be written. Set ANTHROPIC_API_KEY in Render.");
    return list;
  }
  let refused = null;
  const failing = new Map(); // contestId -> its failed AI calls since the last good one: how many, the first and the last
  for (const a of db.aiUsage) {
    if (a.ok) { refused = null; failing.delete(a.contestId); continue; }
    if (a.refused) refused = { error: a.error, since: refused?.since ?? a.t };
    const f = failing.get(a.contestId);
    failing.set(a.contestId, { n: (f?.n || 0) + 1, first: f?.first ?? a.t, last: a.t });
  }
  if (refused) add(`The AI service refuses our calls: ${refused.error} This line goes once an AI call works: fill a question pool, or use "Preview a quiz" in admin.`, refused.since);
  const limitReached = aiLimitReached();
  for (const c of quizzes) {
    const B = brandOf(c), f = failing.get(c.id), ready = db.pools[c.id]?.key === poolKey(c) ? db.pools[c.id].sets.length : 0;
    // A player can use each set once, so with fewer sets than plays the next play needs the AI.
    if (ready >= Math.min(c.quiz.maxPlays, POOL_TARGET) || isPrivateDemo(B)) continue; // /super lists each private demo with its ready sets
    const few = ready ? `only ${ready} ready question set${ready === 1 ? "" : "s"}` : "no ready questions";
    if (f && f.n >= 2 && now - f.first >= POOL_GRACE_MS && now - f.last < OLD_FAILURE_MS) add(`${B.name}, "${c.name}": ${few}, and the last ${f.n} AI calls for it failed. Fill its question pool in admin → Contests.`, f.first);
    else if (limitReached) add(`${B.name}, "${c.name}": ${few}, and today's AI limit (${AI_DAILY_LIMIT} calls) is used up. It starts again at midnight UTC.`);
  }
  return list;
}
const alarm = () => (needsAttention().length ? fail(503, "Needs attention") : { ok: true });

// ---------- Contest end (manual or automatic) ----------
// Pays coin prizes to real players by rank (seeded demo players hold ranks but get nothing).
// A reward note without a leading "+" (the app adds " + " between coins and the reward; Dec 9 QA, L-07).
const prizeNote = (s) => String(s || "").replace(/^[\s+]+/, "");
function endContest(c, how = "manual") {
  const paid = [];
  // Ranked now, never from the cached board: that can be up to BOARD_REFRESH_MS old, so points scored in the last
  // second went unpaid and the old leader took the prize (B1-1). Kept as the cached board too.
  const board = buildStandings(c);
  boardCache.set(c.id, board);
  for (const p of board.rows) {
    if (!p.user || !(p.prize?.coins || p.prize?.note)) continue;
    const u = db.users[p.user], W = walletOf(u, brandOf(c));
    markUser(u);
    const coins = p.prize.coins || 0, note = prizeNote(p.prize.note), kind = prizeKind({ note, kind: p.prize.kind });
    // A reward prize (e.g. "20% off coupon", "Free AirPods") lands in My Coupons with a code to use at the brand's store.
    // With a code list on the prize it is one of the brand's own codes. Codes are kept for a live contest's prizes, so the
    // list shouldn't be empty here; if it is, the coupon says the code is coming and giveWaiting() fills it in.
    const own = note && c.prizes.find((x) => p.rank <= x.upTo)?.pool;
    const code = !note ? null : own ? takeCode(brandOf(c), own) : newCouponCode(brandOf(c), "WIN"), waiting = Boolean(own) && !code;
    if (note) W.coupons.unshift({ code, name: `${note} (#${p.rank} in ${c.name})`, prize: true, cost: 0, t: Date.now(), status: "issued", ...(waiting ? { waiting: c.id } : {}), ...(p.prize.kind === "goodie" ? { goodie: { status: "to_send", sentAt: null } } : {}) }); // only when the brand said so: a guess (demo brands, older prizes) stays a code for the store
    if (coins) moveCoins(u, brandOf(c), coins, "prize", `Prize: #${p.rank} in ${c.name}${note ? " " + note : ""}`, c.id);
    else W.history.unshift({ t: Date.now(), what: `Prize: #${p.rank} in ${c.name} ${note}`, coins: 0 });
    log("prize_paid", { user: u.key, contestId: c.id, rank: p.rank, coins, note, code, ...(kind ? { kind } : {}) });
    const at = u.checks?.[c.brandId]; // where they said they live, as it was when they won (client brands only)
    paid.push({ name: publicName(u), rank: p.rank, coins, note, user: u.key, code, ...(waiting ? { waiting: own } : {}), ...(kind ? { kind } : {}), ...(at?.country ? { place: { country: at.country, region: at.region } } : {}) });
  }
  c.winners = paid; // kept on the contest so admin always sees who won, however old the contest
  touchBoard(c);
  c.status = "ended";
  c.endedAt = Date.now();
  delete db.pools[c.id];
  log("contest_ended", { contestId: c.id, how, paid: paid.length });
  save();
  return paid;
}
// Contests whose end date has passed end themselves and pay out (checked at start-up and every minute).
async function autoEndContests() {
  expirePrivateDemos(); // first, so an expired demo's contests go with it instead of paying prizes
  const due = () => db.contests.filter((c) => c.status === "live" && c.endsAt && c.endsAt <= Date.now());
  // Another copy (a deploy) may have paid it already. When that can't be checked, the contest waits for the next minute: it is
  // closed to points anyway. After 5 minutes it is paid all the same, so a broken connection can't hold prizes back for ever.
  const sure = !due().length || await store.hear(true);
  for (const c of due()) if (sure || Date.now() - c.endsAt > 5 * 60_000) endContest(c, "auto");
}
// The start-up check runs just before listening (see server.listen below): ending a contest logs events through
// track(), whose TRACKED table is defined further down, so calling it here crashed start-up whenever a live contest
// had passed its end date while the server was down.
setInterval(() => autoEndContests().catch((err) => console.error("[contests] auto-end failed:", err)), 60_000).unref();

// ---------- Client API v1 (lib/brandapi.js; reference at /developers) ----------
// ---- Tracking: brand-facing events ----
// Activity log lines that a brand cares about become events in the "track" log (own table rows, not the state row).
// They hold the player's internal key, never an email; the API adds the player's email when a brand reads them.
const TRACKED = { wallet_opened: "player.registered", joined: "contest.joined", quiz_completed: "quiz.completed", points: "points.earned", action: "action.done",
  ad_completed: "ad.watched", checkin: "streak.checkin", redeemed: "coupon.issued", prize_paid: "prize.won", coupon_used: "coupon.used",
  api_purchase: "purchase.recorded", contest_ended: "contest.ended", game_played: "game.played", marketing_choice: "player.marketing" };
const EVENT_TYPES = [...Object.values(TRACKED)];
const DEFAULT_HOOK_EVENTS = ["player.registered", "player.marketing", "contest.joined", "prize.won", "coupon.issued", "coupon.used", "purchase.recorded", "contest.ended"];
// A player's id as one brand sees it: stable for that brand, different for every other brand, reveals nothing.
const playerId = (B, key) => "plr_" + crypto.createHash("sha256").update(`${B.id}:${key}`).digest("hex").slice(0, 16);
function track(type, d) {
  const name = TRACKED[type];
  if (!name) return;
  const brandId = d.brandId || db.contests.find((c) => c.id === d.contestId)?.brandId;
  if (!brandId || !db.brands[brandId] || !Array.isArray(db.track)) return;
  db.trackSeq = Math.max(db.trackSeq || 0, db.track.at(-1)?.seq || 0) + 1;
  const { user, brandId: _b, ...data } = d;
  // The shopper's client context at this brand, as it is now: later sign-ins don't change what an old event says.
  const ext = user && db.users[user]?.wallets?.[brandId]?.ext;
  const ev = { seq: db.trackSeq, t: Date.now(), type: name, brandId, user: user || null, data, ...(ext ? { ext: extView(ext) } : {}) };
  keepLog("track", ev);
  const B = db.brands[brandId];
  if (B.api?.webhookUrl && (B.api.webhookEvents || DEFAULT_HOOK_EVENTS).includes(name)) deliver(B, publicEvent(B, ev), 1, () => publicEvent(B, ev));
}
// A player as one brand sees them (events, webhooks, coupons, GET /brand/players): this brand's player id, email, the
// name other players see (publicName, never the raw stored name) and the brand's current context for them (W.ext:
// externalId, vendorId, adminId, metadata; null / {} when never sent). Other brands' context is never included.
// marketingConsent: whether the brand may send them marketing emails (always false at demo brands, which don't ask).
function publicPlayer(B, key) {
  const u = key && db.users[key];
  return u ? { id: playerId(B, u.key), email: u.email, name: publicName(u), marketingConsent: wantsMarketing(u, B), ...extView(u.wallets?.[B.id]?.ext || {}) } : null;
}
function publicEvent(B, ev) {
  const { note, code, via, ...rest } = ev.data; // via: for our own records only
  let data = { ...rest, ...(note !== undefined ? { reward: note } : {}), ...(code ? { code } : {}) };
  if (ev.type === "contest.ended") {
    const c = db.contests.find((x) => x.id === ev.data.contestId);
    data = { contestId: c?.id, name: c?.name, endedAt: c?.endedAt, how: ev.data.how,
      winners: (c?.winners || []).map((w) => ({ rank: w.rank, name: winnerName(w), coins: w.coins, reward: w.note || "", kind: prizeKind(w), code: w.code || null, player: publicPlayer(B, w.user) })) };
  }
  return { id: `evt_${ev.seq}`, seq: ev.seq, type: ev.type, created: ev.t, brandId: B.id, brandExternalId: B.externalId || null, player: publicPlayer(B, ev.user), context: ev.ext || null, data };
}
// ---- Client context (Batch 3): the brand's own ids for a shopper, sent with a store sign-in link ----
// externalId (the client's user id), vendorId, adminId and up to 10 metadata fields. Kept on the one-time login token
// (the player may not exist yet) and put on that brand's wallet only at sign-in (W.ext). Only that brand ever sees it:
// in its API answers, events and webhooks. Never on leaderboards, other players' pages, /super or other brands.
const EXT_ID = /^[A-Za-z0-9_.:@-]{1,80}$/, EXT_KEY = /^[A-Za-z0-9_.-]{1,40}$/;
function extId(v, name) {
  if (v === undefined || v === null || v === "") return undefined;
  if (Number.isSafeInteger(v) && v >= 0) v = String(v); // numeric user ids are common
  if (typeof v !== "string" || !EXT_ID.test(v)) fail(400, `${name} must be 1-80 characters: letters, numbers and _ . : @ - only`);
  return v;
}
// Returns { externalId?, vendorId?, adminId?, metadata? }, or null when the call sent none of them. Bad input is 400.
function cleanExt(b) {
  const out = {};
  for (const k of ["externalId", "vendorId", "adminId"]) { const v = extId(b[k], k); if (v !== undefined) out[k] = v; }
  if (b.metadata !== undefined && b.metadata !== null) {
    const m = b.metadata;
    if (typeof m !== "object" || Array.isArray(m)) fail(400, "metadata must be an object of up to 10 fields");
    const entries = Object.entries(m);
    if (entries.length > 10) fail(400, "metadata can have at most 10 fields");
    for (const [k, v] of entries) {
      if (!EXT_KEY.test(k) || k === "__proto__") fail(400, `metadata field names must be 1-40 characters: letters, numbers and _ . - only (${k.slice(0, 40)})`);
      if (typeof v === "string") { if (v.length > 200) fail(400, `metadata.${k}: text can be at most 200 characters`); }
      else if (!(typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)))) fail(400, `metadata.${k} must be text, a number or true/false`);
    }
    // {} is kept: it clears the stored metadata at the next sign-in. Text is cleaned so the database can store it (B3-1).
    out.metadata = Object.fromEntries(entries.map(([k, v]) => [k, typeof v === "string" ? cleanText(v) : v]));
  }
  return Object.keys(out).length ? out : null;
}
const extView = ({ externalId, vendorId, adminId, metadata }) => ({ externalId: externalId ?? null, vendorId: vendorId ?? null, adminId: adminId ?? null, metadata: metadata ?? {} });
// Sign-in from a store link that carried client context: each field it sent (externalId, vendorId, adminId, metadata)
// replaces that field on the brand's wallet (opened now if new); fields it didn't send keep their stored value, so a
// later sign-in with only a vendorId never erases the externalId that purchases are matched by. metadata is replaced
// as a whole ({} clears it). An externalId that another of this brand's players got in the meantime stays with them;
// this player keeps the id they had (the rest is still applied).
// Before the age and place check (client brands) the ids wait in u.heldExt: no wallet opens, and the brand isn't told.
function applyExt(u, B, ext) {
  ext = { ...ext };
  if (!u.wallets?.[B.id] && checkStatus(u, B)) {
    if (checkStatus(u, B) === "refused") return null;
    markUser(u);
    (u.heldExt ??= {})[B.id] = { ...u.heldExt[B.id], ...ext };
    return null;
  }
  if (!u.wallets?.[B.id] && u.heldExt?.[B.id]) { ext = { ...u.heldExt[B.id], ...ext }; markUser(u); delete u.heldExt[B.id]; }
  if (ext.externalId) { const other = userByExternalId(B, ext.externalId); if (other && other.key !== u.key) { delete ext.externalId; log("ext_conflict", { brandId: B.id }); } }
  if (!Object.keys(ext).length) return walletOf(u, B);
  const W = u.wallets?.[B.id];
  if (!W) return walletOf(u, B, { ...ext, updatedAt: Date.now() });
  markUser(u);
  W.ext = { ...W.ext, ...ext, updatedAt: Date.now() };
  indexUser(u);
  return W;
}

// ---- Webhooks: signed POST to the brand's URL, retried after 1, 5 and 30 minutes ----
// A slow or failing brand server never holds up the game. Retries live in memory: a restart drops pending ones,
// so brands should also read GET /api/v1/brand/events (the reliable record). Deliveries are listed in admin.
const RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000];
// again: makes the event anew for a later try, so it carries the player as they are then (above all marketingConsent).
async function deliver(B, event, attempt = 1, again = () => event) {
  const url = B.api?.webhookUrl;
  if (!url || !B.api.webhookSecret) return { sent: false, error: "No webhook URL" };
  const body = JSON.stringify(event), t0 = Date.now();
  let status = 0, error = null;
  // The address is checked again on every send (one saved before the B2-8 checks, or whose DNS changed since), and
  // postWebhook connects only to public addresses: nothing is ever sent to Credexon's own machine or network.
  const checked = brandApi.checkWebhookUrl(url, { allowLocalHttp: !IS_PROD });
  try {
    if (!checked) throw Object.assign(new Error("Not a public https address"), { code: "EPRIVATE" });
    status = await brandApi.postWebhook(checked, { body, local: checked.startsWith("http:"), // http: only to this machine, locally
      headers: { "Content-Type": "application/json", "User-Agent": "Credexon-Webhooks/1", "X-Credexon-Event": event.type, "X-Credexon-Delivery": `${event.id}-${attempt}`, "X-Credexon-Signature": brandApi.signWebhook(B.api.webhookSecret, body) } });
  } catch (e) { error = e.code === "EPRIVATE" ? "private address refused" : e.code || e.name; }
  const ok = status >= 200 && status < 300;
  B.api.deliveries = [{ id: event.id, type: event.type, attempt, status, ok, ms: Date.now() - t0, t: Date.now(), ...(error ? { error } : {}) }, ...(B.api.deliveries || [])].slice(0, 30);
  keepLog("events", { t: Date.now(), type: "webhook", brandId: B.id, event: event.type, status, attempt });
  if (!ok && attempt <= RETRY_MS.length && event.type !== "webhook.test") setTimeout(() => {
    const now = again();
    // They changed their mind meanwhile: the newer event says so, and an old yes arriving after it would undo a No.
    if (now.type === "player.marketing" && now.player?.marketingConsent !== now.data.marketingConsent) return;
    deliver(B, now, attempt + 1, again);
  }, RETRY_MS[attempt - 1]).unref();
  return { sent: ok, status, error };
}
// Same shape as publicEvent, so a client can check their parser with the admin's Test button.
async function sendWebhook(B, type, data) { return deliver(B, { id: "evt_test_" + crypto.randomBytes(4).toString("hex"), seq: null, type, created: Date.now(), brandId: B.id, brandExternalId: B.externalId || null, player: null, context: null, data }); }

// ---- Coupons: Rewards Shop (CRX-) and prize (WIN-) codes, checked and redeemed by the brand's checkout ----
// Every coupon at this brand with this code. Since Dec 24 a code is never given twice at a brand (newCouponCode), so
// more than one means an older code that two players both got by chance (B1-6).
function couponsWithCode(B, code) {
  const c = String(code || "").trim().toUpperCase(), found = [];
  if (!/^(CRX|WIN)-[0-9A-F]{6}$/.test(c)) return found;
  for (const u of brandPlayers(B)) for (const k of u.wallets[B.id].coupons) if (k.code === c) found.push({ u, k });
  return found;
}
// ---- The brand's own discount codes (B.codePools, added in admin → Rewards Shop) ----
// Given by a shop item, a contest prize or a game prize that names the list (pool). The store's own checkout checks them, so
// they aren't League codes: the client API and "Mark used" don't know them, and we can't see when one is used.
const isOwnCode = (code) => Boolean(code) && !LEAGUE_CODE.test(code);
// How a code is shown in admin: ours in full, the brand's own only by its ends (enough to find it in the store).
const shownCode = (code) => { if (!isOwnCode(code)) return code || null; const n = code.length > 8 ? 3 : 1; return `${code.slice(0, n)}…${code.slice(-n)}`; };
const poolOf = (B, id) => (Object.hasOwn(B.codePools || {}, String(id)) ? B.codePools[id] : null);
// Codes a contest's prizes need from a list: one for each rank that wins one. prizes are sorted by upTo.
const codesNeeded = (prizes, id) => prizes.reduce((n, p, i) => n + (p.pool === id ? p.upTo - (prizes[i - 1]?.upTo || 0) : 0), 0);
// Codes nobody has got and no live contest is keeping for its winners. Below 0: a contest is short of codes.
function freeCodes(B, id, except = null) {
  const p = poolOf(B, id);
  if (!p) return 0;
  return p.codes.length - p.given - brandContests(B).filter((c) => c.status === "live" && c !== except).reduce((n, c) => n + codesNeeded(c.prizes, id), 0);
}
function stockOf(B, item) { return item.pool ? Math.max(0, freeCodes(B, item.pool)) : item.stock; }
// The next code of a list, or null when it is empty. A code a player here already has is passed over: while two copies of the app
// run (a deploy), one can save an older count of what was given.
function takeCode(B, id) {
  const p = poolOf(B, id);
  while (p && p.given < p.codes.length) { const code = p.codes[p.given++]; if (!brandPlayers(B).some((u) => u.wallets[B.id].coupons.some((k) => k.code === code))) return code; }
  return null;
}
// One of the brand's own codes is shown to a player only once it is saved: after a crash the next player would otherwise get
// the same one. If it can't be saved, everything is put back (undo) and the player is told.
async function savedOrUndone(undo) {
  try { await save({ waitForWrite: true }); } catch { undo(); save(); fail(503, "We couldn't save this just now, so nothing was taken. Please try again in a few minutes."); }
}
// Takes back a coupon that couldn't be saved: the code goes to the end of its list, the coins (spent: their history line)
// return. The coin ledger keeps both lines.
function takeBack(u, B, { coupon, list, cost, spent, kind, what }) {
  const W = u.wallets[B.id], p = poolOf(B, list), i = p ? p.codes.indexOf(coupon.code) : -1;
  if (i >= 0 && i < p.given) { p.codes.push(...p.codes.splice(i, 1)); p.given--; }
  W.coupons = W.coupons.filter((k) => k !== coupon);
  if (cost) {
    moveCoins(u, B, cost, kind, what);
    u.stats.coinsEarned -= cost; u.stats.coinsSpent -= cost;
    W.history = W.history.slice(1).filter((h) => h !== spent);
  }
  markUser(u);
}
// Winners whose contest ended while the list was empty get theirs as soon as codes are added. Returns how many did.
function giveWaiting(B, id) {
  let n = 0;
  for (const c of brandContests(B)) for (const w of c.winners || []) {
    const u = w.waiting === id ? db.users[w.user] : null, k = u?.wallets?.[B.id]?.coupons.find((x) => x.waiting === c.id);
    if (!k) continue;
    const code = takeCode(B, id);
    if (!code) return n;
    k.code = w.code = code; delete k.waiting; delete w.waiting;
    markUser(u); n++;
  }
  return n;
}
// Counts only: the codes themselves never leave the server.
function codeLists(B) {
  return Object.entries(B.codePools || {}).map(([id, p]) => {
    const left = p.codes.length - p.given, free = freeCodes(B, id);
    return { id, name: p.name, total: p.codes.length, given: p.given, left, promised: left - free, free, inShop: B.shop.some((i) => i.pool === id),
      waiting: brandContests(B).flatMap((c) => c.winners || []).filter((w) => w.waiting === id).length };
  });
}
// A new Rewards Shop (CRX-) or prize (WIN-) code that no coupon at this brand has: the store's checkout knows only the
// code, so it must lead to one player's coupon (B1-6).
function newCouponCode(B, prefix) {
  let code;
  do code = `${prefix}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`; while (couponsWithCode(B, code).length);
  return code;
}
// The coupon a store's checkout means. For an older code two players share: the one already used on this order (a
// retry), else the one not used yet. Two unused ones can't be told apart, so that is refused, never a guess.
function findCoupon(B, code, orderId) {
  const all = couponsWithCode(B, code);
  if (all.length <= 1) return all[0] || null;
  const retry = orderId && all.find((x) => x.k.status === "used" && x.k.orderId === orderId);
  if (retry) return retry;
  const open = all.filter((x) => x.k.status !== "used");
  if (open.length > 1) fail(409, "This code belongs to more than one League coupon: don't apply it, and ask Credexon support");
  return open[0] || all[0];
}
const isCoupon = (k) => !k.goodie && !k.waiting; // a goodie is sent, not used at checkout: counted under Winners, not with the coupons; a waiting coupon has no code yet
// A goodie's code is only a reference for the brand and the winner: it is never valid at checkout.
const couponView = (B, { u, k }) => ({ code: k.code, valid: k.status !== "used" && !k.goodie, ...(k.goodie ? { kind: "goodie" } : {}), status: k.status || "issued", source: k.game ? "game" : k.prize ? "prize" : "shop", reward: k.name, coins: k.cost ?? 0,
  issuedAt: k.t, usedAt: k.usedAt || null, orderId: k.orderId || null, player: publicPlayer(B, u.key) });
// Orders and order lines the store sent without an amount: sales we can't see. Only for /super, so not in B.api.totals, which
// the brand's stats show whole.
const countNoAmount = (B, n = 1) => { B.api.noAmount = Math.max(0, (B.api.noAmount || 0) + n); };
const money = (x) => { if (x === undefined || x === null || x === "") return null; const n = Number(x); if (!(n >= 0 && n < 1e8)) fail(400, "amount must be a number"); return Math.round(n * 100) / 100; };
// Sales with League coupons, for /super and the brand's stats. An order is counted once, on the first coupon used in it (its
// other coupons are marked sameOrder and add nothing): from the order's total when the store sends that (POST
// /coupons/redeem), before or after its lines, else from all its lines that name a coupon (POST /purchases) (Dec 27).
// On that coupon: k.amount is what is counted so far, k.byLines says it was added up from lines, k.noAmount that the order is
// counted as one without an amount. A coupon marked used by hand has no k.orderId at all.
function addCouponSales(B, amount, orders = 0) {
  const T = (B.api.totals ??= { couponOrders: 0, couponSales: 0, purchases: 0, purchaseValue: 0 });
  T.couponSales = Math.max(0, Math.round((T.couponSales + amount) * 100) / 100);
  T.couponOrders = Math.max(0, T.couponOrders + orders);
}
function couponsOfOrder(B, orderId) {
  const found = [];
  if (orderId) for (const u of brandPlayers(B)) for (const k of u.wallets[B.id].coupons) if (k.orderId === orderId && k.status === "used") found.push({ u, k });
  return found;
}
function countSale(B, { u, k }, amount, line) {
  if (amount === null || (k.amount != null && !k.byLines)) return; // nothing to add, or the order's total is in already
  addCouponSales(B, line ? amount : amount - (k.amount || 0));
  Object.assign(k, { amount: line ? Math.round(((k.amount || 0) + amount) * 100) / 100 : amount, byLines: line });
  if (k.noAmount) { delete k.noAmount; countNoAmount(B, -1); }
  markUser(u); // the coupon's owner, who may not be the shopper of this order
}
// A coupon set back to "not used" by hand: its order was cancelled, or comes again. Its sale goes out of the totals, or over to
// another coupon of the same order.
function uncountSale(B, { u, k }) {
  const next = k.sameOrder ? null : couponsOfOrder(B, k.orderId).find((x) => x.k !== k);
  if (next) {
    delete next.k.sameOrder; Object.assign(next.k, { amount: k.amount ?? null, byLines: Boolean(k.byLines) });
    if (k.noAmount) next.k.noAmount = true;
    markUser(next.u);
  } else if (!k.sameOrder && k.orderId !== undefined) {
    addCouponSales(B, -(k.amount || 0), -1);
    if (k.noAmount) countNoAmount(B, -1);
  }
  for (const f of ["orderId", "amount", "byLines", "noAmount", "sameOrder"]) delete k[f];
  markUser(u);
}
// line: this is one line of an order, not its total.
function redeemCoupon(B, code, orderId, amount, test, line = false) {
  const found = findCoupon(B, code, orderId) || fail(404, "Coupon not found for this brand");
  const { u, k } = found, again = k.status === "used" && Boolean(orderId) && k.orderId === orderId;
  if (k.goodie) fail(409, "This code is for a goodie you send to the winner (Admin → Winners), not a coupon for checkout");
  if (k.status === "used" && !again) fail(409, `Coupon already used${k.orderId ? " on order " + k.orderId : ""}`);
  if (test) return again ? { ...couponView(B, found), duplicate: true } : { ...couponView(B, found), status: "used", valid: false, test: true };
  const counted = couponsOfOrder(B, orderId).find((x) => !x.k.sameOrder) || found; // the coupon this order is counted on
  if (!again) {
    Object.assign(k, { status: "used", usedAt: Date.now(), orderId: orderId || null, amount: null, byLines: false });
    if (counted.k !== k) k.sameOrder = true;
    else { addCouponSales(B, 0, 1); if (amount === null && !line) { k.noAmount = true; countNoAmount(B); } }
    markUser(u);
    log("coupon_used", { user: u.key, brandId: B.id, code: k.code, orderId: orderId || null, amount, by: "api" });
  }
  countSale(B, counted, amount, line);
  return { ...couponView(B, found), duplicate: again };
}

const apiView = (B) => ({ keys: (B.api?.keys || []).map(({ hash, ...k }) => k), webhookUrl: B.api?.webhookUrl || "", webhookSecret: B.api?.webhookSecret || "",
  webhookEvents: B.api?.webhookEvents || DEFAULT_HOOK_EVENTS, eventTypes: EVENT_TYPES, deliveries: B.api?.deliveries || [],
  totals: B.api?.totals || { couponOrders: 0, couponSales: 0, purchases: 0, purchaseValue: 0 }, currency: B.currency, embedOrigins: B.api?.embedOrigins || [], appUrl: APP_URL });
// One of this brand's players, named by the first of `order` the call sent (no fallback): playerId, externalId or email.
// u is null when none of this brand's players matches, so a key never learns whether someone plays at another brand.
// 400 when no identifier is sent or the one sent is malformed. email: the normalized email when that was the identifier.
function brandShopper(B, b, order = ["playerId", "externalId", "email"]) {
  const by = order.find((k) => b[k] !== undefined && b[k] !== null && b[k] !== "") || fail(400, "playerId, externalId or email is required");
  let u = null, email = null;
  if (by === "playerId") u = brandPlayers(B).find((x) => playerId(B, x.key) === String(b.playerId)) || null;
  else if (by === "externalId") u = userByExternalId(B, extId(b.externalId, "externalId"));
  else { email = auth.normalizeEmail(b.email) || fail(400, "email must be a valid email address"); u = userByEmail(email); }
  return { u: u?.wallets?.[B.id] ? u : null, by, email };
}
const apiContest = (c) => ({ id: c.id, name: c.name, status: c.status, startsAt: c.startsAt || null, endsAt: c.endsAt || null, players: realPlayers(c), prizes: prizesOf(c), scoring: scoringOf(c), winners: c.status === "ended" ? (c.winners || []).map((w) => ({ rank: w.rank, name: winnerName(w), coins: w.coins, reward: w.note, kind: prizeKind(w) })) : undefined });
const v1Routes = {
  // externalId: the client's own id for this brand (vendor id), set by Credexon staff in /super; null when not set.
  "GET /api/v1/brand": (q, b, ctx) => ({ ...brandView(ctx.brand), facts: ctx.brand.facts, externalId: ctx.brand.externalId || null, products: ctx.brand.products, contests: brandContests(ctx.brand).length }),

  // Replaces the whole catalog (up to 100 products). Keeps stats for ids that stay; the quiz pools start again.
  "PUT /api/v1/brand/catalog": async (q, b, ctx) => {
    const B = ctx.brand;
    if (!Array.isArray(b.products) || !b.products.length || b.products.length > 100) fail(400, "Send products: a list of 1 to 100 products");
    const seen = new Set();
    const products = b.products.map((x, i) => {
      // A too-long or odd id is refused, never cut: a cut id would make later purchases with the full SKU answer 404.
      if (!x || typeof x !== "object" || Array.isArray(x)) fail(400, `products[${i}] must be an object`);
      const id = String(x.id ?? "").trim(), what = `products[${i}]${x.name ? ` (${String(x.name).trim().slice(0, 60)})` : ""}`;
      if (!id) fail(400, `${what}: id is missing`);
      if (id.length > 40) fail(400, `${what}: id is ${id.length} characters; at most 40`);
      if (!/^[\w.-]+$/.test(id)) fail(400, `${what}: id may have letters, numbers and _ . - only`);
      if (id in {}) fail(400, `${what}: ${id} is a reserved word; use another id`); // e.g. constructor, __proto__ (B2-10)
      if (seen.has(id)) fail(400, `${what}: id ${id} is repeated`); seen.add(id);
      const name = cleanText(String(x.name || "").trim(), 60) || fail(400, `products[${i}].name is missing`);
      const price = Number(x.price);
      if (!(price >= 0 && price < 1e7)) fail(400, `products[${i}].price must be a number`);
      const url = x.url ? brandApi.checkWebhookUrl(x.url) || fail(400, `products[${i}].url must be a public https:// link`) : undefined;
      return { id, name, emoji: cleanText(x.emoji || "🛍️", 4), price: Math.round(price * 100) / 100, category: cleanText(String(x.category || "Products").trim(), 30), details: cleanText(String(x.details || "").trim(), 400), ...(url ? { url } : {}) };
    });
    if (ctx.apiTest) return { ok: true, products: products.length, test: true };
    const before = briefOf(B);
    B.products = products;
    B.productStats = Object.fromEntries(products.map((p) => [p.id, statsOf(B, p.id)]));
    clearPoolsIfChanged(B, before);
    log("catalog_synced", { brandId: B.id, products: products.length });
    await save({ waitForWrite: true }); // "ok" means it is stored
    return { ok: true, products: products.length };
  },

  // An order line from the brand's store. Credits purchase points to the shopper's joined live contests, once per orderId + productId.
  // amount (the line's value) and couponCode (a League coupon used on the order) feed the brand's tracked sales.
  "POST /api/v1/brand/purchases": (q, b, ctx) => {
    const B = ctx.brand;
    const orderId = cleanText(String(b.orderId || "").trim(), 80) || fail(400, "orderId is required");
    const p = B.products.find((x) => x.id === String(b.productId || "")) || fail(404, "productId isn't in your catalog");
    const amount = money(b.amount);
    let u = null;
    if (b.playerId) u = brandPlayers(B).find((x) => playerId(B, x.key) === String(b.playerId)) || null;
    else if (b.externalId !== undefined && b.externalId !== null && b.externalId !== "") u = userByExternalId(B, extId(b.externalId, "externalId")); // the client's own user id, this brand's players only
    else { // only this brand's players: an email that plays only at other brands is "no player" (never reveal other brands' shoppers)
      const email = auth.normalizeEmail(b.email) || fail(400, "email, playerId or externalId is required");
      u = userByEmail(email); if (!u?.wallets?.[B.id]) u = null;
    }
    if (b.couponCode && !couponsWithCode(B, b.couponCode).length) fail(404, "couponCode isn't a coupon of this brand");
    const line = `${orderId}:${p.id}`;
    B.api.orders ??= [];
    // Order lines are remembered per brand (last 5,000) and on the shopper's wallet (last 2,000 of theirs), so an old
    // order sent again never earns points twice, however many orders the brand has had since (Dec 9 QA, G-04).
    const W = u?.wallets?.[B.id];
    if (B.api.orders.includes(line) || B.api.orders.includes(orderId) || W?.orders?.includes(line)) return { ok: true, duplicate: true, player: Boolean(u), credited: [] };
    const credited = [];
    if (u && !B.paused && !checkStatus(u, B)) for (const id of activeJoins(u, B)) { const c = contestById(id), pts = scoringOf(c).purchase || 0; if (pts > 0) credited.push({ contestId: c.id, points: pts }); } // paused brand, or a player whose place closed: sales still tracked, no points
    if (ctx.apiTest) return { ok: true, duplicate: false, player: Boolean(u), credited, test: true };
    B.api.orders.unshift(line); B.api.orders.length = Math.min(B.api.orders.length, 5000);
    B.productStats[p.id].purchases++;
    B.api.totals.purchases++; B.api.totals.purchaseValue = Math.round((B.api.totals.purchaseValue + (amount || 0)) * 100) / 100;
    if (amount === null) countNoAmount(B);
    if (W) W.orders = [line, ...(W.orders || [])].slice(0, 2000);
    if (u) { markUser(u); u.stats.purchases++; for (const x of credited) credit(u, contestById(x.contestId), x.points, `${ACTIONS.purchase}: ${p.name}`, "purchase"); }
    let coupon = null;
    if (b.couponCode) { try { coupon = redeemCoupon(B, b.couponCode, orderId, amount, false, true); } catch (e) { coupon = { code: String(b.couponCode).toUpperCase(), error: e.message }; } }
    log("api_purchase", { user: u?.key, brandId: B.id, orderId, productId: p.id, amount, couponCode: coupon?.code || null, credited: credited.length });
    save();
    return { ok: true, duplicate: false, player: Boolean(u), credited, ...(coupon ? { coupon } : {}) };
  },

  // Check a League coupon at checkout (Rewards Shop CRX- codes and prize WIN- codes). Only this brand's coupons.
  "GET /api/v1/brand/coupons": (q, b, ctx) => couponView(ctx.brand, findCoupon(ctx.brand, q.code) || fail(404, "Coupon not found for this brand")),
  // Mark it used when the order is placed. Same orderId again = safe retry; another order = 409.
  "POST /api/v1/brand/coupons/redeem": (q, b, ctx) => {
    const orderId = cleanText(String(b.orderId || "").trim(), 80) || null;
    const out = redeemCoupon(ctx.brand, b.code, orderId, money(b.amount), ctx.apiTest);
    if (!ctx.apiTest) save(); // also a repeat: it can bring the order's total
    return out;
  },

  // Everything a brand tracks, in order: pull with ?after=<last seq you saved>. Webhooks push the same events.
  "GET /api/v1/brand/events": (q, b, ctx) => {
    const B = ctx.brand, after = Math.max(0, Number(q.after) || 0), lim = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
    const types = q.types ? new Set(String(q.types).split(",")) : null;
    const mine = db.track.filter((e) => e.brandId === B.id);
    const rows = mine.filter((e) => e.seq > after && (!types || types.has(e.type)));
    const page = rows.slice(0, lim);
    return { events: page.map((e) => publicEvent(B, e)), next: page.at(-1)?.seq ?? after, hasMore: rows.length > lim, oldestAvailable: mine[0]?.seq ?? null };
  },

  // Totals for dashboards and invoices.
  "GET /api/v1/brand/stats": (q, b, ctx) => {
    const B = ctx.brand, players = brandPlayers(B);
    const coupons = players.flatMap((u) => u.wallets[B.id].coupons).filter(isCoupon);
    return { currency: B.currency, players: players.length, contests: brandContests(B).length, liveContests: brandContests(B).filter((c) => c.status === "live").length,
      joins: players.reduce((n, u) => n + Object.keys(u.joined).filter((id) => db.contests.find((c) => c.id === id)?.brandId === B.id).length, 0),
      couponsIssued: coupons.length, couponsUsed: coupons.filter((k) => k.status === "used").length, couponsOwn: coupons.filter((k) => isOwnCode(k.code)).length, ...B.api.totals };
  },

  // Sign a shopper in from the brand's store: returns a one-time link (15 min) that opens the brand's League signed in.
  // Optional client context (externalId, vendorId, adminId, metadata) rides on the link and is put on this brand's
  // wallet when the shopper signs in. playerId comes back when the shopper already plays at this brand (else null).
  "POST /api/v1/brand/shoppers/token": (q, b, ctx) => {
    const B = ctx.brand;
    const email = auth.normalizeEmail(b.email) || fail(400, "email is required");
    if (ADMIN_EMAILS.has(email) || brandAdminOf(email)) fail(403, "Admin accounts can't be signed in through the API");
    const ext = cleanExt(b);
    const u = userByEmail(email), here = u?.wallets?.[B.id] ? u : null; // other brands' shoppers stay unknown
    if (ext?.externalId) { const other = userByExternalId(B, ext.externalId); if (other && other !== here) fail(409, "externalId already belongs to another of your players"); }
    const pid = here ? playerId(B, here.key) : null;
    if (ctx.apiTest) return { url: `${APP_URL}/b/${B.id}`, expiresAt: Date.now() + auth.LOGIN_TOKEN_TTL_MS, playerId: pid, test: true };
    const token = auth.newToken();
    db.loginTokens[auth.hashToken(token)] = { email, exp: Date.now() + auth.LOGIN_TOKEN_TTL_MS, brand: B.id, ...(ext ? { ext } : {}) };
    log("api_signin_link", { brandId: B.id });
    save();
    return { url: `${APP_URL}/auth/verify?token=${token}`, expiresAt: Date.now() + auth.LOGIN_TOKEN_TTL_MS, playerId: pid };
  },

  // Store sign-out: ends this shopper's League sessions that came from THIS brand's sign-in links, and cancels unused
  // links this brand made for them. Sessions from other brands' stores and the shopper's own sign-ins are left alone.
  // Someone who isn't one of this brand's players gets the same answer as a player with no sessions. Named by email,
  // the shopper is found even before their wallet here opens (they tapped "Sign me in" but the League page never
  // loaded): only sessions this brand's own links made are counted, so nothing about other brands shows.
  "POST /api/v1/brand/shoppers/signout": (q, b, ctx) => {
    const B = ctx.brand, { u: player, email } = brandShopper(B, b), u = player || (email ? userByEmail(email) : null);
    const sessions = u ? Object.entries(db.sessions).filter(([, s]) => s.user === u.key && s.brand === B.id).map(([h]) => h) : [];
    const mail = u?.email || email;
    const links = mail ? Object.entries(db.loginTokens).filter(([, t]) => t.brand === B.id && t.email === mail).map(([h]) => h) : [];
    if (ctx.apiTest) return { ok: true, sessionsEnded: sessions.length, linksCancelled: links.length, test: true };
    for (const h of sessions) dropSession(h);
    for (const h of links) delete db.loginTokens[h];
    if (sessions.length || links.length) { log("api_signout", { brandId: B.id, sessions: sessions.length, links: links.length }); save(); }
    return { ok: true, sessionsEnded: sessions.length, linksCancelled: links.length };
  },

  // Update the client context (externalId, vendorId, adminId, metadata) of one of this brand's players, outside a
  // sign-in. Same checks and per-field merge as /brand/shoppers/token. The player is named by playerId, else email, else
  // externalId (then externalId only names them and isn't changed). 404 for anyone who isn't this brand's player.
  "POST /api/v1/brand/shoppers/context": (q, b, ctx) => {
    const B = ctx.brand, ext = cleanExt(b);
    const { u, by } = brandShopper(B, b, ["playerId", "email", "externalId"]);
    if (!u) fail(404, `No player of your brand has that ${by}`);
    if (by === "externalId") delete ext.externalId; // it named the player
    if (!ext || !Object.keys(ext).length) fail(400, "Send at least one of externalId, vendorId, adminId or metadata to change");
    if (ext.externalId) { const other = userByExternalId(B, ext.externalId); if (other && other !== u) fail(409, "externalId already belongs to another of your players"); }
    if (ctx.apiTest) return { ok: true, player: { ...publicPlayer(B, u.key), ...extView({ ...u.wallets[B.id].ext, ...ext }) }, test: true };
    applyExt(u, B, ext);
    log("api_context_set", { brandId: B.id });
    save();
    return { ok: true, player: publicPlayer(B, u.key) };
  },

  // Look up one of this brand's players by ?playerId=, ?externalId= or ?email= (first one sent, no fallback): the same
  // player object events carry, with the brand's full context. 404 for anyone who isn't this brand's player.
  "GET /api/v1/brand/players": (q, b, ctx) => {
    const { u, by } = brandShopper(ctx.brand, q);
    if (!u) fail(404, `No player of your brand has that ${by}`);
    return publicPlayer(ctx.brand, u.key);
  },

  "GET /api/v1/brand/contests": (q, b, ctx) => ({ contests: brandContests(ctx.brand).map(apiContest) }),

  // Real players only (no demo players), names and points, no emails.
  "GET /api/v1/brand/leaderboard": (q, b, ctx) => {
    const c = brandContests(ctx.brand).find((x) => x.id === q.contestId) || fail(404, "contestId isn't one of your contests");
    const top = Math.min(Math.max(Number(q.limit) || 20, 1), 100);
    return { contest: apiContest(c), leaderboard: standings(c).filter((p) => p.user).slice(0, top).map(({ rank, name, points, prize }) => ({ rank, name, points, prize })) };
  },
};

// ---------- Player API ----------
const routes = {
  // failedSaves: saves the database refused since start (all tried again); rowsSetAside: rows or log lines it refused for
  // good (each is logged by kind and id). Both should stay 0: anything else needs a look at the log (B3-1).
  // Always 200 while the app runs: Render restarts the app by it. What needs a person goes to /api/health/alarm.
  "GET /api/health": () => ({ ok: true, storage: store.kind, failedSaves: store.stats.failed, rowsSetAside: store.stats.setAside,
    ...(STORE_VERIFY ? { unmarked: store.stats.unmarked, staleBoards } : {}) }),
  // For an outside monitor: 503 when someone should look, never saying what is wrong (anyone can open it; /super says).
  // HEAD: some monitors ask that way.
  "GET /api/health/alarm": alarm,
  "HEAD /api/health/alarm": alarm,

  // The countries and states the age and place check offers (lib/places.js).
  "GET /api/places": () => ({ countries: Object.entries(COUNTRIES).map(([code, c]) => ({ code, name: c.name, regions: c.regions })), other: OTHER }),

  "GET /api/state": (q, b, ctx) => {
    const B = ctx.brand, check = checkView(ctx.user, B), me = playerHere(ctx.user, B);
    closeOldQuizzes(me);
    return {
      brand: brandView(B),
      actions: actionsFor(B),
      topics: TOPICS,
      maxActiveContests: MAX_ACTIVE_CONTESTS,
      model: MODEL,
      contests: brandContests(B).map((c) => ({
        ...c, prizes: prizesOf(c), scoring: scoringOf(c), seedPlayers: undefined, tally: undefined, winners: c.winners?.map((w) => ({ name: winnerName(w), rank: w.rank, coins: w.coins, note: w.note })), players: realPlayers(c), demoPlayers: c.seedPlayers.length, leaderboard: publicBoard(c, me),
      })),
      products: B.products.map((p) => {
        const s = statsOf(B, p.id);
        return { ...p, reviews: s.reviews, avgRating: Math.round(avg(s.ratings) * 10) / 10, ratingCount: s.ratings.length, purchases: s.purchases };
      }),
      shop: shopFor(B),
      me: publicUser(me, B),
      check, // signed in, but the age and place check isn't passed (or their place has closed); null otherwise
      games: publicGames(B, me),
      general: generalLeaderboard(me, B),
    };
  },

  // Step 1 of sign-in: email a 4-digit code plus a one-time link. Same reply whether or not the email has an account.
  "POST /api/auth/request": async (_, b, ctx) => {
    // Classmates on one Wi-Fi share a public IP, so real sign-ins get a generous per-connection allowance,
    // while invalid/junk requests (bots, scripts) get a strict one. Each email is limited separately too.
    const email = auth.normalizeEmail(b.email);
    if (!email) { limit(`login:bad:${ctx.ip}`, 5, 15 * 60_000); fail(400, "Enter a valid email address"); }
    // Daily caps (B2-7): before, one connection could send 14,400 sign-in emails a day to any addresses. They count only
    // requests that get this far (each sends an email), so a refused click never uses up the day. The address cap is per
    // address *and* connection: someone else asking for your address can't use up your own allowance (B2-5).
    const daily = [[`login:day:ip:${ctx.ip}`, EMAILS_PER_CONNECTION_DAY, "from this connection"], [`login:day:email:${email}|${ctx.ip}`, EMAILS_PER_ADDRESS_DAY, "to this address"]];
    for (const [key, max, what] of daily) {
      const used = peek(key);
      if (used.count >= max) tooMany(`Too many sign-in emails ${what} today. Try again in ${Math.ceil(used.retryAfterSec / 3600)} h.`, used.retryAfterSec);
    }
    limit(`login:ip:${ctx.ip}`, 150, 15 * 60_000); // a class of 50 on one Wi-Fi, with room for resends
    limit(`login:email:${email}`, 3, 15 * 60_000);
    for (const [key, max] of daily) hit(key, max, DAY);
    // Housekeeping: forget expired links and sessions.
    for (const [k, v] of Object.entries(db.loginTokens)) if (v.exp < Date.now()) delete db.loginTokens[k];
    for (const [k, v] of Object.entries(db.loginCodes)) if (v.exp < Date.now()) delete db.loginCodes[k];
    for (const [k, v] of Object.entries(db.sessions)) if (v.exp < Date.now()) dropSession(k);
    const token = auth.newToken();
    db.loginTokens[auth.hashToken(token)] = { email, exp: Date.now() + auth.LOGIN_TOKEN_TTL_MS };
    const code = auth.newCode(); // a new request replaces the email's old code (and its wrong-try count)
    db.loginCodes[email] = { hash: auth.hashCode(email, code), exp: Date.now() + auth.LOGIN_CODE_TTL_MS, tries: 0 };
    save();
    // A client brand's shopper may open the link in another browser (a mail app): it must lead back to that brand's League,
    // never to our default demo. verify.html reads brand.
    const link = `${APP_URL}/auth/verify?token=${token}${isClientBrand(ctx.brand) ? `&brand=${ctx.brand.id}` : ""}`;
    let sent;
    // Always "Credexon League" in the email: a real company's name (e.g. Apple) from our sending address looks like
    // impersonation to spam filters, and the code might never arrive.
    try { ({ sent } = await auth.sendMagicLink({ to: email, link, code, brand: "Credexon" })); }
    catch {
      // Nobody got this code or link, so drop them: a code left waiting could still be guessed (B2-3).
      if (db.loginCodes[email]?.hash === auth.hashCode(email, code)) delete db.loginCodes[email];
      delete db.loginTokens[auth.hashToken(token)];
      save();
      fail(502, "We couldn't send the sign-in email right now. Please try again in a minute.");
    }
    // Local development only: hand the code and link back so you can test without an email service.
    return { ok: true, sent, ...(!sent && !IS_PROD ? { devLink: link, devCode: code } : {}) };
  },

  // Step 2 (code): the player types the 4-digit code from the email. 5 wrong tries and the code is void, and at most
  // CODE_WRONG_PER_DAY wrong codes per email per day across all its codes (B1-7): before, a fresh code every 5 minutes
  // allowed 1,440 guesses a day, about a 13% chance a day of getting into a chosen account (admins included). After that
  // the email's codes are refused, even the right one, for the rest of the day. The link in the same email still signs
  // in, and the message says so. The count is per email from anywhere, so a stranger can turn codes off for a chosen
  // email (R1-3): signing in with the emailed link proves the inbox is theirs and turns codes back on (POST /api/auth/verify).
  "POST /api/auth/code": (_, b, ctx) => {
    limit(`code:ip:${ctx.ip}`, 150, 15 * 60_000); // per-email: 3 codes per 15 min x 5 tries each still applies
    const email = auth.normalizeEmail(b.email);
    const code = String(b.code ?? "").trim();
    if (!email || !/^\d{4}$/.test(code)) fail(400, "Enter the 4-digit code from the email");
    const wrongKey = `code:wrong:${email}`, codesOff = "Too many wrong codes for this email today. To sign in, tap the link in the email we sent you.";
    const wrong = peek(wrongKey);
    if (wrong.count >= auth.CODE_WRONG_PER_DAY) tooMany(codesOff, wrong.retryAfterSec);
    const entry = db.loginCodes[email];
    if (!entry || entry.exp < Date.now()) { delete db.loginCodes[email]; save(); fail(400, "This code has expired. Request a new one."); }
    if (!auth.sameHash(entry.hash, auth.hashCode(email, code))) {
      entry.tries++;
      hit(wrongKey, auth.CODE_WRONG_PER_DAY, DAY);
      const left = auth.CODE_TRIES - entry.tries, dayOver = peek(wrongKey).count >= auth.CODE_WRONG_PER_DAY;
      if (left <= 0 || dayOver) delete db.loginCodes[email];
      log("signin_code_wrong", {});
      save();
      fail(400, dayOver ? `Wrong code. ${codesOff}` : left > 0 ? `Wrong code. ${left} ${left === 1 ? "try" : "tries"} left.` : "Too many wrong tries. Request a new code.");
    }
    delete db.loginCodes[email]; // one-time use
    for (const [k, v] of Object.entries(db.loginTokens)) if (v.email === email) delete db.loginTokens[k]; // the emailed link is used up too
    const u = userByEmail(email) || newUser(email);
    // A code typed on /admin by an admin signs in to the admin panel only (its own cookie), like an admin link.
    const toAdmin = Boolean(b.admin) && isAdmin(u), ttl = toAdmin ? ADMIN_SESSION_TTL_MS : auth.SESSION_TTL_MS;
    const session = auth.newToken();
    setSession(auth.hashToken(session), { user: u.key, exp: Date.now() + ttl });
    log("signed_in", { user: u.key, how: toAdmin ? "admin code" : "code" });
    save();
    ctx.setCookie(auth.sessionCookie(session, { secure: IS_PROD, maxAgeMs: ttl, ...(toAdmin ? { name: auth.ADMIN_COOKIE } : {}) }));
    return { ok: true };
  },

  // Admin sign-in with email + password (Build 4), so a brand admin can launch contests without waiting for an email.
  // Only emails in ADMIN_EMAILS can use it, the password is checked against ADMIN_PASSWORD_HASH (never stored in code),
  // tries are limited, and every failure gets the same message so it doesn't reveal which emails are admins.
  "POST /api/auth/admin-login": (_, b, ctx) => {
    limit(`adminlogin:ip:${ctx.ip}`, 5, 15 * 60_000);
    const email = auth.normalizeEmail(b.email);
    if (email) limit(`adminlogin:email:${email}`, 5, 15 * 60_000);
    // Staff use the shared ADMIN_PASSWORD_HASH; a brand admin uses the password they set (POST /api/admin/password).
    const ba = brandAdminOf(email);
    const hash = ADMIN_EMAILS.has(email) ? (process.env.ADMIN_PASSWORD_HASH || "").trim() : ba?.brands?.length ? ba.passwordHash || "" : "";
    const ok = Boolean(email && hash && auth.verifyPassword(String(b.password || ""), hash));
    if (!ok) { log("admin_login_failed", {}); save(); fail(401, "Wrong email or password"); }
    const u = userByEmail(email) || newUser(email);
    const session = auth.newToken();
    setSession(auth.hashToken(session), { user: u.key, exp: Date.now() + ADMIN_SESSION_TTL_MS });
    log("signed_in", { user: u.key, how: "password" });
    save();
    ctx.setCookie(auth.sessionCookie(session, { secure: IS_PROD, maxAgeMs: ADMIN_SESSION_TTL_MS, name: auth.ADMIN_COOKIE }));
    return { ok: true };
  },

  // Step 2: the link's page posts the token here; we swap it for a session cookie.
  "POST /api/auth/verify": (_, b, ctx) => {
    limit(`verify:ip:${ctx.ip}`, 150, 15 * 60_000); // same as codes: a class or a store launch shares one Wi-Fi; link tokens are 32 random bytes, so nothing to guess
    const h = auth.hashToken(b.token);
    const t = db.loginTokens[h];
    // Contest deep link (Batch 5d): the widget's Play passes the contest's id (never a URL). Only a live contest of
    // this token's brand is used, and only as a #contest= on the brand's own page; anything else is ignored.
    const storeNext = () => {
      const cid = typeof b.contest === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(b.contest) ? b.contest : "";
      const c = cid && db.contests.find((x) => x.id === cid && x.brandId === t.brand && x.status === "live");
      return `/b/${t.brand}${c ? `#contest=${c.id}` : ""}`;
    };
    // No tap when already signed in as that shopper ({auto: true}, sent by the page before it shows the button).
    // Used only when this browser's player session is already the link's own account, and that session is not locked
    // to another brand: then nobody can be switched into another account (no login CSRF), so nothing is lost by not
    // asking. The existing session is kept; the link is used up and its context applied. Anything else (no session,
    // another account, a store session of another brand, an admin link) answers {needsTap} and leaves the link unused.
    if (b.auto === true && t && t.exp >= Date.now()) {
      const same = ctx.user && ctx.sessionHash && b.next !== "/admin" && userByEmail(t.email)?.key === ctx.user.key
        && (!ctx.brandScope || ctx.brandScope === t.brand);
      if (!same) return { needsTap: true };
      delete db.loginTokens[h]; delete db.loginCodes[t.email];
      if (!t.brand) clearLimit(`code:wrong:${t.email}`); // the emailed link proves the inbox: codes work again (R1-3)
      if (t.brand && t.ext && db.brands[t.brand]) applyExt(ctx.user, db.brands[t.brand], t.ext);
      log("signed_in", { user: ctx.user.key, how: t.brand ? "brand store, already signed in" : "link, already signed in", ...signedInAt(ctx.user, t.brand) });
      save();
      return { ok: true, next: t.brand ? storeNext() : "/" };
    }
    delete db.loginTokens[h]; // one-time use
    if (t) delete db.loginCodes[t.email]; // the emailed code is used up too
    if (!t || t.exp < Date.now()) { save(); fail(400, "This sign-in link has expired or was already used. Request a new one."); }
    const u = userByEmail(t.email) || newUser(t.email);
    if (t.brand) { // made by a brand's store through the client API: a player session for that brand only
      if (t.ext && db.brands[t.brand]) applyExt(u, db.brands[t.brand], t.ext); // the client's ids, on this brand's wallet only
      const session = auth.newToken();
      setSession(auth.hashToken(session), { user: u.key, exp: Date.now() + auth.SESSION_TTL_MS, brand: t.brand });
      log("signed_in", { user: u.key, how: "brand store", ...signedInAt(u, t.brand) });
      save();
      ctx.setCookie(auth.sessionCookie(session, { secure: IS_PROD, maxAgeMs: auth.SESSION_TTL_MS }));
      return { ok: true, next: storeNext() };
    }
    // Only someone with the inbox opens the emailed link, so wrong codes typed by anyone else stop blocking this email's
    // codes on their other devices (R1-3). Store links (above) are made by the brand's server, so they don't count.
    clearLimit(`code:wrong:${t.email}`);
    // An admin's link opened from /admin signs in to the admin panel only (its own cookie), leaving any player account in this browser alone.
    const toAdmin = isAdmin(u) && b.next === "/admin";
    const ttl = toAdmin ? ADMIN_SESSION_TTL_MS : auth.SESSION_TTL_MS;
    const session = auth.newToken();
    setSession(auth.hashToken(session), { user: u.key, exp: Date.now() + ttl });
    log("signed_in", { user: u.key, ...(toAdmin ? { how: "admin link" } : {}) });
    save();
    ctx.setCookie(auth.sessionCookie(session, { secure: IS_PROD, maxAgeMs: ttl, name: toAdmin ? auth.ADMIN_COOKIE : auth.SESSION_COOKIE }));
    return { ok: true, next: toAdmin ? "/admin" : "/" };
  },

  // { admin: true } signs out of the admin panel only; otherwise out of the player app only.
  // An admin who signed in on the player app reaches /admin through that player session (B2-4). Sign out in /admin then
  // takes /admin away from that session too (adminOff), but leaves it signed in on the player app: Sign out in /admin
  // means "leave the admin panel", and the player app has its own Sign out.
  "POST /api/auth/logout": (_, b, ctx) => {
    const hash = b.admin ? ctx.admin.sessionHash : ctx.sessionHash;
    if (hash) { dropSession(hash); save(); }
    if (b.admin && db.sessions[ctx.sessionHash] && isAdmin(ctx.user) && !ctx.adminOff) { setSession(ctx.sessionHash, { ...db.sessions[ctx.sessionHash], adminOff: true }); save(); }
    ctx.setCookie(auth.sessionCookie("", { secure: IS_PROD, maxAgeMs: 0, name: b.admin ? auth.ADMIN_COOKIE : auth.SESSION_COOKIE }));
    return { ok: true };
  },

  // The age and place check (see checkStatus), and later a change of place. { birthDate: "YYYY-MM-DD", country, region }
  // for the check; { country, region } to change place. The birth date is read here and never stored or logged. A date
  // or place that isn't valid is a plain error and costs nothing; a real date that is too young is final.
  "POST /api/me/eligibility": (_, b, ctx) => {
    const u = requireUser(ctx), B = ctx.brand;
    limit(`eligibility:${u.key}`, 20, 60_000);
    if (!asksAge(B)) fail(400, "This League doesn't ask for that");
    const status = checkStatus(u, B);
    if (status === "refused") fail(403, CHECK_MESSAGES.refused);
    if (status === "paused") fail(423, CHECK_MESSAGES.paused); // the form was open when the League was locked: nothing is kept
    const place = readPlace(b.country, b.region) || fail(400, "Pick your country and state");
    const now = Date.now(), k = u.checks?.[B.id];
    if (k) {
      if (k.country !== place.country || k.region !== place.region) {
        if (now < k.placeAt + PLACE_CHANGE_MS) fail(400, `You can change where you live once every 30 days. Next change: ${dayIn(B.timeZone, k.placeAt + PLACE_CHANGE_MS)}`);
        Object.assign(k, place, { placeAt: now });
      }
    } else {
      // On the calendar of the country they live in: the brand's could still be a day behind on their birthday.
      const age = ageOn(b.birthDate, dayIn(placeZone(place.country))) ?? fail(400, "Enter your date of birth");
      if (age < 4) fail(400, "Check the year in your date of birth"); // a date picker left on this year, not an answer
      const ok = age >= minAge(place.country) && !u.tooYoung;
      if (!ok) {
        // Final. For the whole account only when they signed in themselves: a store opens sessions for any email, so an
        // answer given in one counts for that store alone (one brand must never shut a shopper out of another).
        if (!ctx.brandScope && !u.tooYoung) { u.tooYoung = now; for (const id of Object.keys(u.joined)) touchBoard(db.contests.find((c) => c.id === id)); for (const id of Object.keys(u.wallets || {})) touchBrandBoards({ id }); }
        if (u.tooYoung) delete u.heldExt; else if (u.heldExt) delete u.heldExt[B.id];
        // Brands they had said yes to elsewhere must stop emailing them; to those brands it reads like any other change.
        if (u.tooYoung) for (const [id, x] of Object.entries(u.checks || {})) if (x.marketing?.yes && hasBrand(id)) setChoice(u, id, "marketing", false, "age");
      }
      (u.checks ??= {})[B.id] = ok ? { ok, at: now, ...place, placeAt: now, under18: age < 18 } : { ok, at: now };
      log("age_checked", { ok }); // a count only: with a brand or a player, the brand's admins would see who was refused
    }
    save();
    const me = playerHere(u, B); // opens the wallet, now that the check is passed
    return { check: checkView(u, B), me: publicUser(me, B) };
  },

  // An answer to one of the two questions after the check, or a change of it in My Profile: { marketing: true|false } or
  // { analytics: true|false }, one at a time. Works while the brand is paused or the player's place is closed: a yes can
  // always be taken back.
  "POST /api/me/choices": (_, b, ctx) => {
    const u = requireUser(ctx), B = ctx.brand;
    // A store session has its own count: with one shared count a brand could use up the player's tries, or see from how
    // many are left whether they were asked about analytics (not asked = under 18 in India).
    limit(`choices:${u.key}:${ctx.brandScope || ""}`, 30, 60_000);
    if (!asksAge(B)) fail(400, "This League doesn't ask for that");
    refuseUnchecked(u, B, { walletOk: true });
    const sent = CHOICES.filter((c) => b[c] !== undefined);
    if (sent.length !== 1 || typeof b[sent[0]] !== "boolean") fail(400, "Answer yes or no");
    // Not from a store session, neither yes nor no: the brand could open one itself. The same words for both.
    if (sent[0] === "analytics" && (ctx.brandScope || (b.analytics && noTracking(u)))) fail(400, "Analytics is off here");
    setChoice(u, B.id, sent[0], b[sent[0]], ctx.brandScope ? "store" : "email");
    save();
    return { me: publicUser(u, B) };
  },

  "POST /api/profile": (_, b, ctx) => {
    const u = requireUser(ctx);
    refuseUnchecked(u, ctx.brand, { walletOk: true });
    limit(`profile:${u.key}`, 20, 10 * 60_000); // each new name makes every board be worked out again
    const name = cleanName(b.name, 200), keys = nameKeys(name), letters = nameLetters(name);
    if (letters > 24) fail(400, `Names can have at most 24 characters, spaces included (this has ${letters})`); // not cut: a name with its end missing isn't theirs
    if ([...name].length < 2 || !keys[0]) fail(400, "Pick a name of 2–24 letters or numbers");
    if (APP_NAME.test(keys[0])) fail(400, "Pick a name of your own"); // "Player 12345" names are given out by the app
    // No impersonation on leaderboards: a name already shown for another player (real or demo) is taken. Compared with
    // the names others see (publicName), never the stored ones: an older player's hidden email-based name must not
    // answer "taken", or anyone could test which email first parts play here (B1-8).
    if (name !== publicName(u) && nameTaken(name, u)) fail(409, "That name is taken. Pick another one.");
    u.name = name; u.nameChosen = true;
    indexUser(u);
    boardEpoch++; // the name shows on every board this player is on
    save();
    return publicUser(u, ctx.brand);
  },

  "POST /api/join": (_, b, ctx) => {
    const u = requireUser(ctx), c = playerContest(ctx, b.contestId), B = brandOf(c);
    refusePaused(B); // the contest's brand, whatever brand the page named
    refuseUnchecked(u, B);
    const W = walletOf(u, B);
    if (!isLive(c)) fail(400, "This contest has ended");
    if (u.joined[c.id]) return publicUser(u, B);
    if (isPilotSafe(B) && c.entry.type !== "free") fail(400, "This contest can't be joined: contests here are free to enter");
    if (activeJoins(u, B).length >= MAX_ACTIVE_CONTESTS) fail(400, `You can be in at most ${MAX_ACTIVE_CONTESTS} live contests at a time`);
    if (c.entry.type === "pass" && !W.hasVipPass) fail(400, "Needs a VIP Contest Entry Pass from the Rewards Shop");
    if (c.entry.type === "coins") {
      if (W.coins < c.entry.fee) fail(400, `Need ${c.entry.fee} coins to enter`);
      moveCoins(u, B, -c.entry.fee, "entry_fee", `Entry fee: ${c.name}`, c.id);
    }
    u.joined[c.id] = { points: 0, plays: 0, bestQuiz: null, joinedAt: Date.now() };
    indexUser(u); touchBoard(c);
    u.stats.contestsJoined++;
    // Check-in runs at sign-in, often before a new player has joined anything. If they already
    // checked in today on a bonus day, give this contest today's streak bonus too (once: a contest is joined once).
    let streakBonus = 0;
    const mult = W.streak?.last === dayIn(B.timeZone) ? STREAK_MULTIPLIER[W.streak.day] || 0 : 0;
    if (mult && (c.scoring.streak || 0) > 0) {
      streakBonus = c.scoring.streak * mult;
      credit(u, c, streakBonus, `Login streak: day ${W.streak.day}`, "streak");
    }
    log("joined", { user: u.key, contestId: c.id, fee: c.entry.type === "coins" ? c.entry.fee : 0, streakBonus });
    save();
    return { ...publicUser(u, B), streakBonus };
  },

  // Rewards Shop "Earn" actions: points go to every joined live contest that scores this action.
  "POST /api/action": async (_, b, ctx) => {
    const u = requireUser(ctx), B = ctx.brand;
    refuseUnchecked(u, B);
    limit(`action:${u.key}`, 30, 60_000);
    const type = b.type;
    if (!["review", "photo", "rating", "referral", "purchase"].includes(type)) fail(400, "Unknown action");
    if (isPilotSafe(B) && PILOT_OFF.includes(type)) fail(400, "This action doesn't earn points here");
    const p = B.products.find((x) => x.id === b.productId) || fail(404, "Product not found");
    const doneKey = `${type}:${p.id}`;
    // A brand whose store is connected (a live API key) sends real purchases with order ids, so tapping "I bought it"
    // or "a friend signed up" can't be proved there and earns nothing (Dec 9 QA, G-02). Demo brands keep the demo buttons.
    if ((type === "purchase" || type === "referral") && storeConnected(B))
      fail(400, type === "purchase" ? "Purchases at this store count automatically when you check out." : "Referrals aren't counted at this store yet.");
    // Every Earn action counts once per product per player (purchases and referrals too: repeating them used to farm
    // contest points). Real store purchases come in through POST /api/v1/brand/purchases, de-duplicated by order id.
    if (u.wallets?.[B.id]?.done?.[doneKey] || u.unassignedActions?.[doneKey]?.brands.includes(B.id)) fail(400, "Already done for this product");
    // The page showed points for this (expects), but the contest has closed since, maybe while a review was being written.
    // Refused before anything is saved, so the once-per-product action isn't used up for 0 points.
    if (b.expects === true && !activeJoins(u, B).some((id) => scoringOf(contestById(id))[type] > 0)) fail(400, "This would earn 0 points now: the contest has ended or changed. Nothing was sent, so you can still do it in another contest.");
    let reviewText;
    if (type === "review") {
      // Match the browser's maxlength, including whitespace before trimming.
      if (typeof b.text === "string" && b.text.length > 2000) fail(400, "Reviews must be 2,000 characters or fewer.");
      // JSONB rejects NUL and unpaired surrogates. Keep ordinary Unicode and line breaks intact.
      reviewText = typeof b.text === "string" ? b.text.trim().toWellFormed().replaceAll("\0", "\uFFFD") : "";
      const words = reviewText.split(/\s+/).filter(Boolean).length;
      if (words < 30) fail(400, `Reviews need 30+ words (you wrote ${words})`);
      // A shopper may have pasted their sign-in address into the review itself.
      if (u.email) {
        const address = u.email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const replacement = u.email.length >= "[email removed]".length ? "[email removed]" : "***";
        reviewText = reviewText.replace(new RegExp(address, "gi"), replacement);
      }
      B.productStats[p.id].reviews++; u.stats.reviews++;
    }
    if (type === "rating") {
      const stars = Number(b.stars);
      if (!(stars >= 1 && stars <= 5)) fail(400, "Pick 1–5 stars");
      B.productStats[p.id].ratings.push(stars); u.stats.ratings++;
    }
    if (type === "referral") u.stats.referrals++;
    if (type === "purchase") { B.productStats[p.id].purchases++; u.stats.purchases++; }
    const wallet = walletOf(u, B);
    (wallet.done ??= {})[doneKey] = 1;

    const credited = [];
    for (const id of activeJoins(u, B)) {
      const c = contestById(id);
      const pts = scoringOf(c)[type] || 0;
      if (pts > 0) { credit(u, c, pts, `${ACTIONS[type]}: ${p.name}`, type); credited.push({ contestId: c.id, contest: c.name, points: pts }); }
    }
    // One private review per submission even when several contests give points. Keep the product name at that time.
    if (type === "review") {
      const id = crypto.randomUUID();
      db.reviews[id] = { id, user: u.key, brandId: B.id, productId: p.id, productName: p.name,
        text: reviewText, createdAt: Date.now(), earnedPoints: credited.length > 0 };
      store.mark("review", id);
    }
    log("action", { user: u.key, brandId: B.id, action: type, productId: p.id, credited: credited.length });
    if (type === "review") {
      // Even a zero-point review changes the player. The normal end-of-request mark would come too late.
      markUser(u);
      await save({ waitForWrite: true });
    } else save();
    return { me: publicUser(u, B), credited };
  },

  "POST /api/quiz/start": async (_, b, ctx) => {
    const u = requireUser(ctx), c = playerContest(ctx, b.contestId);
    refuseUnchecked(u, brandOf(c), { walletOk: true }); // a started quiz can still be finished in a closed place, for 0 points
    closeOldQuizzes(u);
    // Already started (refresh, second tap, closed and opened again): the same quiz comes back, no play used.
    const key = `${u.key}:${c.id}`;
    // When that start fails, everyone who waited gets the same answer at once. If each then tried by itself, one player's
    // taps could use several plays (before Dec 27) or wait for each other for minutes.
    if (quizStarting.has(key)) await quizStarting.get(key).catch((err) => { throw err.status >= 500 ? new HttpError(err.status, "The quiz isn't ready right now. Please try again in a few minutes.") : err; });
    const open = u.quizzes?.[c.id];
    if (open) { if (showNextQuestion(open)) save(); return { ...quizView(u, c, open), resumed: true }; } // the page shows the next question now
    // A paused brand starts no new quiz (the contest's brand, whatever brand the page named). Resuming one above still
    // works, so a started quiz can be finished during a pause (B1-11); that's why this route isn't in PAUSED_BLOCKS.
    refusePaused(brandOf(c)); refuseUnchecked(u, brandOf(c));
    const job = startQuiz(u, c, ctx);
    quizStarting.set(key, job);
    try { return await job; }
    catch (err) {
      if (!(err.status >= 500)) throw err;
      // Players never see the AI service's own message (keys, credit); the reason stays in the log.
      console.error(`[quiz] ${c.id} couldn't start:`, err.message);
      fail(err.status, "The quiz isn't ready right now. Please try again in a few minutes.");
    } finally { quizStarting.delete(key); }
  },

  "POST /api/quiz/answer": (_, b, ctx) => {
    const u = requireUser(ctx);
    const qz = openQuiz(u, b.quizId) || fail(404, "Quiz not found or already finished");
    refuseUnchecked(u, brandOf(playerContest(ctx, qz.contestId)), { walletOk: true });
    const i = Number(b.index), choice = Number(b.choice);
    const q = qz.questions[i] || fail(400, "Bad question");
    if (!Number.isInteger(choice) || choice < -1 || choice >= q.options.length) fail(400, "Bad answer"); // -1 = time's up
    if (qz.answers[i] !== undefined) fail(400, "Already answered");
    if (i !== qz.answers.length) fail(400, "Answer the questions in order");
    // The server keeps the time: an answer after the question's deadline (plus a little for the network) is wrong.
    const timedOut = choice === -1 || Date.now() > quizDeadline(qz) + QUIZ_GRACE_MS;
    qz.answers[i] = timedOut ? -1 : choice;
    qz.answeredAt = Date.now(); // the next question's clock starts when the page shows it (POST /api/quiz/next)
    const correct = !timedOut && choice === q.correct;
    log("quiz_answer", { user: u.key, contestId: qz.contestId, correct, ...(timedOut ? { timedOut } : {}), q: q.question.slice(0, 200) }); // per-question stats in admin
    save();
    return { correct, timedOut, correctIndex: q.correct, explanation: q.explanation };
  },

  // The page shows the next question after an answer's result: that question's clock starts now, and the page gets the
  // question only now (B1-3).
  "POST /api/quiz/next": (_, b, ctx) => {
    const u = requireUser(ctx);
    const qz = openQuiz(u, b.quizId) || fail(404, "Quiz not found or already finished");
    refuseUnchecked(u, brandOf(playerContest(ctx, qz.contestId)), { walletOk: true });
    if (Number(b.index) !== qz.answers.length || !qz.questions[qz.answers.length]) fail(400, "Answer the questions in order");
    if (showNextQuestion(qz)) save();
    return { secondsLeft: quizSecondsLeft(qz), question: publicQuestion(qz.questions[qz.answers.length]) };
  },

  "POST /api/quiz/finish": (_, b, ctx) => {
    const u = requireUser(ctx);
    const qz = openQuiz(u, b.quizId) || fail(404, "Quiz not found or already finished");
    const c = playerContest(ctx, qz.contestId);
    refuseUnchecked(u, brandOf(c), { walletOk: true });
    // Only after the last answer (R1-2). A page loaded before questions came one at a time (B1-3) counts the questions
    // it was sent, so it would end the quiz after the first answer, scoring the unseen ones as wrong and using the play.
    // It gets this error instead, and a reload carries on with the same quiz. Past QUIZ_TTL_MS it is scored as it is.
    if (qz.answers.length < qz.questions.length && Date.now() - qz.startedAt <= QUIZ_TTL_MS) fail(400, "Reload the page to carry on with your quiz.");
    const out = scoreQuiz(u, qz);
    save();
    return { ...out, me: publicUser(u, brandOf(c)) };
  },

  // Daily check-in for the login streak. The player app calls it once when a signed-in player opens it.
  // Streak points go to every joined live contest that scores the streak (like Rewards Shop actions).
  "POST /api/checkin": (_, b, ctx) => {
    const u = requireUser(ctx), B = ctx.brand;
    refuseUnchecked(u, B);
    const W = walletOf(u, B), st = W.streak;
    if (!streakOn(B)) return { already: true, off: true, day: st.day, credited: [], me: publicUser(u, B) }; // already: a page from before this says nothing
    const today = dayIn(B.timeZone), yesterday = dayBefore(today);
    if (st.last === today) return { already: true, day: st.day, credited: [], me: publicUser(u, B) };
    st.day = st.last === yesterday ? (st.day % 7) + 1 : 1;
    st.last = today;
    st.best = Math.max(st.best || 0, st.day); touchBrandBoards(B);
    const mult = STREAK_MULTIPLIER[st.day] || 0;
    const credited = [];
    if (mult) for (const id of activeJoins(u, B)) {
      const c = contestById(id);
      const pts = (c.scoring.streak || 0) * mult;
      if (pts > 0) { credit(u, c, pts, `Login streak: day ${st.day}`, "streak"); credited.push({ contestId: c.id, contest: c.name, points: pts }); }
    }
    log("checkin", { user: u.key, brandId: B.id, day: st.day, credited: credited.length });
    save();
    return { already: false, day: st.day, credited, me: publicUser(u, B) };
  },

  // ----- Ads: serve → play → (click) → complete. Points only after the full length has passed since "play". -----
  "POST /api/ads/start": (_, b, ctx) => {
    const u = requireUser(ctx), B = ctx.brand;
    refuseUnchecked(u, B);
    const W = walletOf(u, B);
    limit(`ads:${u.key}`, 30, 60_000);
    const today = dayIn(B.timeZone);
    if (W.ads?.day === today && W.ads.count >= AD_DAILY_CAP) fail(400, `You've watched ${AD_DAILY_CAP} ads today. Come back tomorrow!`);
    const live = B.ads.filter((a) => a.status === "active" && adAllowed(B, a));
    if (!live.length) fail(404, "No ads right now. Check back later.");
    const ad = live[crypto.randomInt(live.length)];
    const viewId = crypto.randomBytes(12).toString("hex");
    for (const [id, v] of adViews) if (Date.now() - v.t > 30 * 60_000) adViews.delete(id); // forget stale views
    adViews.set(viewId, { user: u.key, brandId: B.id, adId: ad.id, t: Date.now(), playedAt: null, clicked: false, done: false });
    ad.stats.impressions++;
    log("ad_served", { user: u.key, brandId: B.id, adId: ad.id });
    save();
    const points = activeJoins(u, B).map((id) => contestById(id)).filter((c) => (c.scoring.ad || 0) > 0).map((c) => ({ contest: c.name, points: c.scoring.ad }));
    return { viewId, seconds: ad.seconds, points, ad: { name: ad.name, source: ad.source, network: ad.network || null, creative: ad.creative } };
  },
  "POST /api/ads/play": (_, b, ctx) => {
    const u = requireUser(ctx);
    const v = adViews.get(String(b.viewId)) || fail(404, "Ad expired. Start another one.");
    if (v.user !== u.key) fail(403, "This isn't your ad view");
    checkScope(ctx, v.brandId);
    if (!v.playedAt) { v.playedAt = Date.now(); const ad = brandById(v.brandId).ads.find((a) => a.id === v.adId); if (ad) { ad.stats.plays++; save(); } }
    return { ok: true };
  },
  "POST /api/ads/click": (_, b, ctx) => {
    const u = requireUser(ctx);
    const v = adViews.get(String(b.viewId)) || fail(404, "Ad expired");
    if (v.user !== u.key) fail(403, "This isn't your ad view");
    checkScope(ctx, v.brandId);
    const ad = brandById(v.brandId).ads.find((a) => a.id === v.adId) || fail(404, "Ad not found");
    if (!v.clicked) { v.clicked = true; ad.stats.clicks++; log("ad_clicked", { user: u.key, brandId: v.brandId, adId: ad.id }); save(); }
    return { url: ad.creative.url };
  },
  "POST /api/ads/complete": (_, b, ctx) => {
    const u = requireUser(ctx);
    const v = adViews.get(String(b.viewId)) || fail(404, "Ad expired. Start another one.");
    if (v.user !== u.key) fail(403, "This isn't your ad view");
    checkScope(ctx, v.brandId);
    if (v.done) fail(400, "Points for this ad were already added");
    const B = hasBrand(v.brandId) ? db.brands[v.brandId] : fail(404, "Ad expired. Start another one.");
    refuseUnchecked(u, B);
    const W = walletOf(u, B);
    refusePaused(B); // an ad started before the brand was paused earns nothing during the pause (B1-11)
    const ad = B.ads.find((a) => a.id === v.adId) || fail(404, "Ad not found");
    if (!adAllowed(B, ad)) fail(400, "This ad doesn't earn points here"); // pilot-safe mode came on while it played
    if (!v.playedAt || Date.now() - v.playedAt < ad.seconds * 1000 - 500) fail(400, "Watch the ad to the end to earn points");
    const today = dayIn(B.timeZone);
    if (W.ads?.day !== today) W.ads = { day: today, count: 0 };
    if (W.ads.count >= AD_DAILY_CAP) fail(400, `You've watched ${AD_DAILY_CAP} ads today. Come back tomorrow!`);
    v.done = true;
    W.ads.count++;
    u.stats.adsWatched = (u.stats.adsWatched || 0) + 1;
    W.adsWatched = (W.adsWatched || 0) + 1; // this brand's count (brand stats)
    ad.stats.completions++;
    const credited = [];
    for (const id of activeJoins(u, B)) {
      const c = contestById(id);
      const pts = c.scoring.ad || 0;
      if (pts > 0) { credit(u, c, pts, `Watched ad: ${ad.creative.headline}`, "ad"); credited.push({ contestId: c.id, contest: c.name, points: pts }); }
    }
    log("ad_completed", { user: u.key, brandId: B.id, adId: ad.id, credited: credited.length });
    save();
    return { credited, me: publicUser(u, B) };
  },

  // My Profile → game history: the player's own recent activity (points, joins, quiz, ads, coins), newest first.
  // The newest lines are still in memory (what the player did a moment ago is not in the database yet); older ones come
  // from the stored log. This brand's lines only: lines from before brands existed name none and are left out.
  "GET /api/me/history": async (_, b, ctx) => {
    const u = requireUser(ctx), B = ctx.brand;
    if (!playerHere(u, B)) return { items: [] }; // nothing before the age and place check: it would show an older account
    const cn = (id) => db.contests.find((c) => c.id === id)?.name || "a contest";
    limit(`history:${u.key}`, 60, 60_000); // each one asks the database
    const text = {
      points: (e) => ({ icon: "⭐", text: e.reason, points: e.points, contest: cn(e.contestId) }),
      joined: (e) => ({ icon: "🏅", text: `Joined ${cn(e.contestId)}`, coins: e.fee ? -e.fee : 0 }),
      quiz_completed: (e) => ({ icon: "🧠", text: `Finished a quiz: ${e.correct}/${e.total} correct`, contest: cn(e.contestId) }),
      redeemed: (e) => ({ icon: "🎁", text: "Redeemed a reward", coins: -e.coins }),
      prize_paid: (e) => ({ icon: "🏆", text: `Prize: #${e.rank} in ${cn(e.contestId)}`, coins: e.coins }),
      checkin: (e) => ({ icon: "🔥", text: `Day ${e.day} login streak` }),
      ad_completed: () => ({ icon: "📺", text: "Watched an ad to the end" }),
      wallet_opened: (e) => ({ icon: "👋", text: `Welcome to ${B.name} League${e.coins ? `: +${e.coins} welcome coins` : ""}`, coins: e.coins }),
    };
    const lines = brandEvents(B).filter((e) => e.user === u.key && text[e.type]).slice(-60).reverse();
    const before = db.events[0]?.t ?? Date.now(); // memory has every line since then
    // The database doesn't answer: show what is in memory. With nothing there, say so instead of "Nothing yet".
    const linesOf = (...q) => store.linesOf(...q).catch((err) => { console.error("[history]", err.message); return lines.length ? [] : fail(503, "Your history can't be loaded right now"); });
    if (lines.length < 60 && !(u.wallets?.[B.id]?.openedAt > before)) lines.push(...await linesOf(u.key, Object.keys(text), { brandId: B.id, contestIds: brandContests(B).map((c) => c.id), before }, 60 - lines.length));
    return { items: lines.map((e) => ({ t: e.t, type: e.type, ...text[e.type](e) })) };
  },

  "POST /api/redeem": async (_, b, ctx) => {
    const u = requireUser(ctx), B = ctx.brand;
    refuseUnchecked(u, B, { walletOk: true }); // coins already earned can still be spent when a place closes
    const W = walletOf(u, B);
    const item = B.shop.find((x) => x.id === b.itemId) || fail(404, "Item not found");
    // The page sends a new requestId with each tap. The same one again (a double tap, or a request the browser sent
    // twice) answers with the coupon it already bought and takes no coins (B1-5).
    const requestId = b.requestId ? cleanText(String(b.requestId), 40) : null;
    const bought = requestId && W.coupons.find((k) => k.requestId === requestId && k.itemId === item.id);
    if (bought) {
      if (isOwnCode(bought.code)) await save({ waitForWrite: true }).catch(() => {}); // the first request may still be saving it
      if (!u.wallets[B.id].coupons.includes(bought)) fail(503, "We couldn't save this just now, so nothing was taken. Please try again in a few minutes.");
      return { me: publicUser(u, B), code: bought.code, repeat: true };
    }
    if (isPilotSafe(B) && item.grantsPass) fail(400, "Contest passes aren't available here: every contest is free to enter");
    if (item.grantsPass && W.hasVipPass) fail(400, "You already have a VIP pass: it isn't used up, so one is enough"); // B1-5
    if (stockOf(B, item) <= 0) fail(400, "Out of stock");
    if (W.coins < item.cost) fail(400, `Need ${item.cost - W.coins} more coins`);
    // Nothing waits between the checks above and here, so the last code goes to one player and the next gets "Out of stock".
    const code = item.pool ? takeCode(B, item.pool) || fail(400, "Out of stock") : newCouponCode(B, "CRX");
    moveCoins(u, B, -item.cost, "redeem", `Redeemed: ${item.name}`, code);
    const spent = W.history[0], coupon = { code, name: item.name, itemId: item.id, cost: item.cost, t: Date.now(), status: "issued", ...(requestId ? { requestId } : {}) };
    if (!item.pool) item.stock--;
    W.coupons.unshift(coupon);
    if (item.grantsPass) W.hasVipPass = true;
    const list = item.pool; // the item may be edited while we wait
    if (list) await savedOrUndone(() => takeBack(u, B, { coupon, list, cost: item.cost, spent, kind: "redeem", what: `Returned: ${item.name}` }));
    log("redeemed", { user: u.key, brandId: B.id, itemId: item.id, item: item.name, coins: coupon.cost, code });
    save();
    return { me: publicUser(u, B), code };
  },
};

// Player boards for one brand (Dec 10: they used to add up every brand). Only players with a wallet at the brand,
// counting only that brand's contests and wallet. Each one also says where the signed-in player stands, even outside the top 5.
const joinedAt = (u, B) => Object.entries(u.joined).filter(([id]) => contestBrand.get(id) === B.id).map(([, j]) => j);
const PLAYER_BOARDS = {
  mostPoints: (u, B) => joinedAt(u, B).reduce((s, j) => s + (j.points || 0), 0),
  rewards: (u, B) => prizeCoins(u.wallets[B.id]), // coins won from contest prizes
  mostQuizPlays: (u, B) => joinedAt(u, B).reduce((s, j) => s + (j.plays || 0), 0),
  longestStreak: (u, B) => u.wallets[B.id].streak?.best || 0,
};
// Each brand's boards are worked out again only when that brand's boards changed (see touchBoard), like contest leaderboards.
const generalCache = new Map(); // brandId -> { v, at, boards: { name -> { list, rankOf } } }
let contestBrand = new Map();
function buildGeneral(B) {
  contestBrand = new Map(db.contests.map((c) => [c.id, c.brandId]));
  const users = brandPlayers(B).filter((u) => !refusedHere(u, B)), boards = {};
  for (const [k, fn] of Object.entries(PLAYER_BOARDS)) {
    const list = users.map((u) => ({ name: publicName(u), value: fn(u, B), user: u.key })).filter((x) => x.value > 0).sort((a, b) => b.value - a.value);
    boards[k] = { list, rankOf: new Map(list.map((r, i) => [r.user, i])) };
  }
  return { v: boardKey("brand:" + B.id), at: Date.now(), boards };
}
function generalLeaderboard(me = null, B) {
  let g = generalCache.get(B.id);
  if (!boardFresh(g, "brand:" + B.id)) generalCache.set(B.id, (g = buildGeneral(B)));
  else if (STORE_VERIFY && g.v === boardKey("brand:" + B.id)) {
    const fresh = buildGeneral(B), view = (x) => JSON.stringify(Object.values(x.boards).map((b) => b.list));
    if (view(fresh) !== view(g)) { staleBoards++; console.error(`[boards] stale player boards for brand ${B.id}`); generalCache.set(B.id, (g = fresh)); }
  }
  const name = (fn) => Object.keys(PLAYER_BOARDS).find((x) => PLAYER_BOARDS[x] === fn);
  const top = (fn, n = 5) => g.boards[name(fn)].list.slice(0, n).map(({ user, ...r }) => ({ ...r, you: Boolean(me && user === me.key) }));
  const mine = (fn) => {
    if (!me) return null;
    const { list, rankOf } = g.boards[name(fn)], i = rankOf.get(me.key);
    return i === undefined ? { rank: null, value: me.wallets?.[B.id] ? fn(me, B) : 0, of: list.length } : { rank: i + 1, value: list[i].value, of: list.length };
  };
  const prods = B.products.map((p) => ({ name: `${p.emoji} ${p.name}`, s: statsOf(B, p.id) }));
  return {
    ...Object.fromEntries(Object.entries(PLAYER_BOARDS).map(([k, fn]) => [k, top(fn)])),
    mine: me ? Object.fromEntries(Object.entries(PLAYER_BOARDS).map(([k, fn]) => [k, mine(fn)])) : null,
    mostReviewedProducts: prods.map((p) => ({ name: p.name, value: p.s.reviews })).sort((a, b) => b.value - a.value),
    topRatedProducts: prods.map((p) => ({ name: p.name, value: Math.round(avg(p.s.ratings) * 10) / 10, count: p.s.ratings.length })).sort((a, b) => b.value - a.value),
  };
}

// ---------- Super admin API (Credexon's view of all client brands; SUPER_ADMIN_EMAILS, enforced in the HTTP handler) ----------
const DAY = 86_400_000;
// One brand's lines among the newest 5,000 of all brands, for lists of recent activity. Numbers come from rows or `totals`.
function brandEvents(B) {
  const ids = new Set(brandContests(B).map((c) => c.id));
  return db.events.filter((e) => (e.contestId ? ids.has(e.contestId) : e.brandId === B.id));
}
// One contest's and one brand's all-time numbers, from the rows of its players and contests. Never from
// db.events: it holds only the newest 5,000 lines of all brands, so a quiet brand's numbers shrank while others were busy.
function contestSums(c) {
  const js = contestPlayers(c).map((u) => u.joined[c.id]);
  return { joins: js.length, quizPlays: js.reduce((s, j) => s + (j.plays || 0), 0),
    points: js.reduce((s, j) => s + (j.points || 0), 0), coinsPaid: (c.winners || []).reduce((s, w) => s + (w.coins || 0), 0) };
}
function brandSums(B) {
  const out = { joins: 0, quizPlays: 0, points: 0, coinsPaid: 0, coinsRedeemed: 0, reviews: 0 };
  for (const c of brandContests(B)) for (const [k, n] of Object.entries(contestSums(c))) out[k] += n;
  for (const u of brandPlayers(B)) {
    const W = u.wallets[B.id];
    for (const h of W.history || []) if (h.what.startsWith("Redeemed")) out.coinsRedeemed += Math.abs(h.coins);
    for (const [key, n] of Object.entries(W.done || {})) if (key.startsWith("review:")) out.reviews += n;
  }
  return out;
}
function brandSummary(B, now = Date.now()) {
  const contests = brandContests(B), T = brandTotals(totals, B.id), sums = brandSums(B);
  const players = brandPlayers(B).filter((u) => u.email);
  const coupons = players.flatMap((u) => u.wallets[B.id].coupons || []).filter(isCoupon);
  const t = B.api?.totals || {};
  return {
    id: B.id, name: B.name, externalId: B.externalId || null, currency: B.currency || "USD",
    contests: contests.length, liveContests: contests.filter((c) => c.status === "live").length,
    players: players.length,
    newPlayers7d: players.filter((u) => u.wallets[B.id].openedAt >= now - 7 * DAY).length,
    active7d: activeOn(T, lastDays(7, now)), activePrev7d: activeOn(T, lastDays(7, now - 7 * DAY)), // whole UTC days, today included
    joins: sums.joins, quizPlays: sums.quizPlays,
    avgQuizScore: avgScore(T), earnActions: T.earnActions,
    couponsIssued: coupons.length, couponsUsed: coupons.filter((k) => k.status === "used").length, couponsOwn: coupons.filter((k) => isOwnCode(k.code)).length, // own: the brand's codes, used only where its store can see it
    // Two numbers, never added up: an order with a League coupon can be in both. All of it is what the brand's store sent us.
    couponSales: t.couponSales || 0, couponOrders: t.couponOrders || 0, ordersValue: t.purchaseValue || 0, noAmount: B.api?.noAmount || 0,
    aiCalls: T.ai.calls, aiCostUSD: Math.round(T.ai.costUSD * 10000) / 10000,
    lastActivity: T.lastActivity,
    paused: B.paused || null, locked: B.locked ? { at: B.locked.at, reason: B.locked.reason } : null, contract: contractView(B, now), notice: B.notice || null,
    pilotSafe: isPilotSafe(B), health: healthOf(B.id, now), usage: usageOf(B, now),
    trend: lastDays(30, now).map((d) => ({ day: d, active: activeOn(T, [d]), quizPlays: sumOf(T, [d], "quizPlays"), joins: sumOf(T, [d], "joins") })),
  };
}
const contractView = (B, now) => (B.contract ? { endsOn: B.contract.endsOn, timeZone: B.contract.timeZone, paid: B.contract.paid, paidAt: B.contract.paidAt, note: B.contract.note,
  daysLeft: B.contract.endsOn ? daysBetween(dayIn(B.contract.timeZone, now), B.contract.endsOn) : null } : null);
// "Contracts to look at" in /super: [{ id, name, text }], the most pressing first. A reminder only: nothing is switched off by
// a date, except that no contest can be set to end after it (POST /api/admin/contest).
const CONTRACT_SOON_DAYS = 14;
function contractsToLookAt(now = Date.now()) {
  const rows = [], days = (n) => `${n} day${n === 1 ? "" : "s"}`;
  for (const B of Object.values(db.brands)) {
    if (isPrivateDemo(B)) continue;
    if (B.locked) { rows.push({ id: B.id, name: B.name, order: -1e6, text: `Locked for ${days(Math.floor((now - B.locked.at) / DAY))}` }); continue; }
    const k = contractView(B, now), left = k?.daysLeft ?? null, text = [];
    if (left !== null && left <= CONTRACT_SOON_DAYS) text.push(left > 0 ? `${days(left)} left, until ${dayName(k.endsOn)}` : left === 0 ? "Today is the last day" : `Ended ${days(-left)} ago, on ${dayName(k.endsOn)}`);
    if (k?.paid === false) text.push(`Not paid, marked ${days(Math.floor((now - k.paidAt) / DAY))} ago`);
    // Every new brand starts without a date, and without one nothing limits what it launches.
    if (left === null && isClientBrand(B) && (brandContests(B).some(isLive) || Object.values(db.brandAdmins).some((a) => a.brands.includes(B.id)))) text.push("No end date set");
    if (text.length) rows.push({ id: B.id, name: B.name, order: left ?? 1e6, text: text.join(" · ") });
  }
  return rows.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name)).map(({ order, ...r }) => r);
}
// Handed over at the store with its code before anyone filled it in (prizes from before Dec 26): nothing to send.
const goodieStatus = (B, w) => w.status || (w.code && db.users[w.user]?.wallets?.[B.id]?.coupons.find((k) => k.code === w.code)?.status === "used" ? "delivered" : "to_send");
// What a lock would leave hanging, shown before locking: a lock is meant to be lifted again, and players keep what they earned.
function lockFacts(B) {
  const players = brandPlayers(B), wins = brandContests(B).flatMap((c) => (c.status === "ended" ? c.winners || [] : []));
  return { live: brandContests(B).filter((c) => c.status === "live").map((c) => ({ name: c.name, endsAt: c.endsAt })),
    goodiesToSend: wins.filter((w) => prizeKind(w) === "goodie" && goodieStatus(B, w) === "to_send").length, waitingCodes: wins.filter((w) => w.waiting).length,
    coins: players.reduce((n, u) => n + u.wallets[B.id].coins, 0),
    // The same people can run another brand of theirs and rebuild this League there.
    alsoManage: [...new Set(Object.values(db.brandAdmins).filter((a) => a.brands.includes(B.id)).flatMap((a) => a.brands))].filter((id) => id !== B.id && hasBrand(id)).map((id) => db.brands[id].name) };
}
// The average of every finished quiz's score, in %.
function avgScore(T) { return T.quizzesDone ? Math.round((T.scores / T.quizzesDone) * 100) : null; }
// Health counts per brand per UTC day: server errors (500) and refused-for-rate-limit (429) API calls.
// Kept in memory only (they restart from zero when the server restarts or wakes); `healthSince` says from when.
const healthSince = Date.now();
const health = {}; // brandId -> { "YYYY-MM-DD": { errors, rateLimited } }
function countHealth(brandId, status) {
  if (status !== 500 && status !== 429) return;
  const d = ((health[brandId || "none"] ??= {})[utcDay(Date.now())] ??= { errors: 0, rateLimited: 0 });
  if (status === 500) d.errors++; else d.rateLimited++;
  for (const k of Object.keys(health[brandId || "none"])) if (k < utcDay(Date.now() - 30 * DAY)) delete health[brandId || "none"][k];
}
function healthOf(id, now = Date.now()) {
  const rows = Object.entries(health[id] || {}).filter(([d]) => d >= utcDay(now - 6 * DAY)).map(([, v]) => v);
  return { errors7d: rows.reduce((n, v) => n + v.errors, 0), rateLimited7d: rows.reduce((n, v) => n + v.rateLimited, 0) };
}
// Plan and this month's usage (UTC calendar month): ready for pricing; billing itself comes later.
const PLANS = { pilot: "Pilot (free)" };
function usageOf(B, now = Date.now()) {
  const T = brandTotals(totals, B.id), days = lastDays(new Date(now).getUTCDate(), now); // the 1st until today
  return {
    plan: B.plan || "pilot", planLabel: PLANS[B.plan || "pilot"] || B.plan, month: utcDay(now).slice(0, 7),
    activePlayers: activeOn(T, days), quizPlays: sumOf(T, days, "quizPlays"),
    aiCalls: sumOf(T, days, "aiCalls"), aiCostUSD: Math.round(sumOf(T, days, "aiCostUSD") * 10000) / 10000,
  };
}
// The client's own id for a brand (its vendor id in their marketplace, Batch 4): B.externalId. Same characters as a
// shopper's externalId, unique across brands, set only by Credexon super admins (never by brand admins or the API).
// Shown in /super, GET /api/v1/brand and as brandExternalId on that brand's events and webhooks; never in brandView.
// Returns the checked id, or undefined for "none". A clash with another brand is 409.
function brandExternalId(v, B) {
  const id = extId(v, "externalId");
  if (id !== undefined) { const other = Object.values(db.brands).find((x) => x !== B && x.externalId === id); if (other) fail(409, `externalId already belongs to the brand ${other.name}`); }
  return id;
}
// A new brand's checked fields, not added yet: shared by POST /api/super/brand/new and the CSV import so both follow
// the same rules. The id comes from the name; a clash is 409, never renamed. market, currency and timeZone are optional
// (default: the United States, USD, America/New_York); a currency or time zone we don't know is 400.
// ownId: a private demo's random id, used instead of one from the name.
function newBrandDraft(b, ownId) {
  const name = cleanText(String(b.name || "").trim(), 40) || fail(400, "Brand needs a name");
  const id = ownId || name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || fail(400, "Use letters or numbers in the name");
  if (id in {}) fail(400, `"${id}" can't be a brand's name here: add a word to it`); // a built-in name (B2-13)
  if (hasBrand(id)) fail(409, `A brand with this name already exists (id ${id})`);
  const externalId = brandExternalId(b.externalId, null);
  const currency = String(b.currency || "").trim().toUpperCase() || "USD";
  if (!Object.hasOwn(CURRENCIES, currency)) fail(400, `currency must be one of ${Object.keys(CURRENCIES).join(", ")}`);
  const timeZone = String(b.timeZone || "").trim() || "America/New_York";
  if (!validTz(timeZone)) fail(400, "timeZone must be a time zone name like Europe/London");
  return { id, slug: id, real: false, tagline: "", name, ...(externalId ? { externalId } : {}), industry: cleanText(String(b.industry || "").trim(), 100) || "Retail",
    market: cleanText(String(b.market || "").trim(), 40) || "the United States", currency, timeZone,
    theme: {}, facts: [`${name} is a brand running Credexon League contests.`], products: [{ id: "p1", name: "First product", emoji: "🛍️", price: 0, category: "Products", details: "" }],
    productStats: { p1: { reviews: 0, ratings: [], purchases: 0 } }, shop: [], ads: [],
    pilotSafe: { on: true, at: Date.now(), by: null, reason: "New brand" } };
}
const IMPORT_MAX = 200;
// Header cells are matched with case, spaces, _ and - ignored ("Time Zone", "time_zone", "External ID" all work); the
// client's "vendor id" is our externalId. Any other header is 400, so a misspelt column can't quietly fall back to a default.
const IMPORT_COLS = { name: "name", industry: "industry", market: "market", currency: "currency", timezone: "timeZone", externalid: "externalId", vendorid: "externalId" };
const importCol = (h) => String(h).trim().toLowerCase().replace(/[\s_-]+/g, "");
// CSV for the vendor import and private demos (lib/csv.js). An unclosed quote is 400.
const parseCsv = (text, sep) => { try { return readCsv(text, sep); } catch (e) { fail(400, e.message); } };
// Make an API key for brand B: stored only as a hash; the key itself is returned once, to show to the caller.
function addApiKey(B, { test = false, label = "" } = {}) {
  B.api ??= { keys: [] };
  const key = brandApi.newApiKey(test);
  const k = { id: "key_" + crypto.randomBytes(4).toString("hex"), hash: brandApi.hashKey(key), last4: key.slice(-4), label: cleanText(String(label || "").trim(), 40), test, createdAt: Date.now(), lastUsedAt: null };
  B.api.keys.push(k);
  return { key, k };
}
// ---------- Private demos (Dec 27; see isPrivateDemo) ----------
// Products pasted one per line: name, price, category, details (a header line is fine; tabs from a spreadsheet work too).
// Anything unclear is refused with its line number, never guessed: a prospect must not see a wrong price on the call.
const PRIVATE_DEMO_PRODUCTS = [8, 10];
const PRICE_MARKS = { "US$": "USD", $: "USD", USD: "USD", "£": "GBP", GBP: "GBP", "₹": "INR", RS: "INR", "RS.": "INR", INR: "INR", "/-": "INR" };
const PRICE = /^(US\$|[$£₹]|USD|GBP|INR|Rs\.?)?\s*(\d{1,3}(?:,\d{2,3})*,\d{3}|\d+)(\.\d{1,2})?\s*(USD|GBP|INR|\/-)?$/i; // 1,299.00 and 1,49,900 both read right
const plainLine = (s) => String(s || "").replace(/\*\*/g, "").replace(/^\s*(?:\d{1,2}[.)]|[•·*–-])\s+/, "").trim(); // no list marks
function pastedProducts(text, currency) {
  const src = String(text || "").replace(/[“”]/g, '"').trim(), tabs = src.includes("\t");
  const rows = parseCsv(src, tabs ? "\t" : ",").map((r) => r.map((c) => c.replace(/\s+/g, " ").trim())).filter((r) => r.some(Boolean));
  const titles = (rows[0] || []).filter((c) => /^(product|item|name|title|price|mrp|category|type|details?|description)\b/i.test(c));
  if (titles.length > 1 && !rows[0].some((c) => /\d/.test(c))) {
    const [, price, category] = rows.shift();
    if (!/price|mrp/i.test(price) || !/category|type/i.test(category || "")) fail(400, "Put the columns in this order: name, price, category, details");
  }
  const [min, max] = PRIVATE_DEMO_PRODUCTS;
  if (rows.length < min || rows.length > max) fail(400, `Paste ${min} to ${max} products, one per line (this has ${rows.length})`);
  const seen = new Set();
  return rows.map(([rawName, rawPrice = "", rawCategory = "", ...rest], i) => {
    const name = plainLine(rawName), category = plainLine(rawCategory), details = rest.filter(Boolean).join(", ");
    const no = (why) => fail(400, `Product ${i + 1}${name ? ` (${[...name].slice(0, 40).join("")})` : ""}: ${why}`);
    const fits = (what, value, most) => { if ([...value].length > most) no(`the ${what} is over ${most} characters. Shorten it`); return cleanText(value, most); };
    if (!name) no("needs a name first");
    const m = PRICE.exec(rawPrice) || no(rawPrice ? `"${rawPrice.slice(0, 40)}" isn't a price I can read. Use one number, like 49.99` : "the price comes second, like 49.99");
    for (const mark of [m[1], m[4]]) if (mark && PRICE_MARKS[mark.toUpperCase()] !== currency) no(`the price is in ${PRICE_MARKS[mark.toUpperCase()]}, but the currency chosen above is ${currency}`);
    const price = Number(m[2].replace(/,/g, "") + (m[3] || ""));
    if (!(price > 0)) no("the price must be more than 0");
    if (price >= 100_000_000) no("the price is too high");
    // "1,299 USD" without quotes splits at the comma: price 1, category "299 USD".
    if (/^[\d.,]+$|[$£€₹]/.test(category) || (!tabs && /^\d{1,3}$/.test(rawPrice.replace(/^\D+/, "")) && /^\d{2,3}(?!\d)/.test(category))) no(`"${category.slice(0, 40)}" can't be the category. If it is part of the price, leave the comma out, like 1299`);
    if (!category) no("the category comes third, like Shoes");
    if (seen.has(name.toLowerCase())) no("is there twice");
    seen.add(name.toLowerCase());
    return { id: `p${i + 1}`, name: fits("name", name, 60), emoji: "🛍️", price, category: fits("category", category, 30), details: fits("details text", details, 400) };
  });
}
// Facts, one per line. The quiz may use only these, so a long one is refused, not cut: half a number is a wrong fact.
function pastedFacts(text) {
  const lines = String(text || "").split("\n").map(plainLine).filter((l) => /\p{L}/u.test(l));
  lines.forEach((l, i) => { if ([...l].length > 240) fail(400, `Fact ${i + 1} is over 240 characters ("${[...l].slice(0, 40).join("")}…"). Split it in two`); });
  const facts = [...new Map(lines.map((l) => [l.toLowerCase().replace(/[.\s]+$/, ""), cleanText(l, 240)])).values()];
  if (facts.length < 3) fail(400, `Add at least 3 facts about the brand, one per line (this has ${facts.length})`);
  if (facts.length > 40) fail(400, `At most 40 facts (this has ${facts.length})`);
  return facts;
}
function newPrivateDemo(b, by) {
  const now = Date.now(), expiresAt = now + PRIVATE_DEMO_DAYS * DAY;
  if (!String(b.industry || "").trim()) fail(400, "Say what industry the brand is in: the quiz uses it");
  const [market, timeZone] = { INR: ["India", "Asia/Kolkata"], GBP: ["the United Kingdom", "Europe/London"] }[b.currency] || []; // else the United States
  const draft = newBrandDraft({ name: b.name, industry: b.industry, market: String(b.market || "").trim() || market, currency: b.currency, timeZone }, "pd-" + crypto.randomBytes(16).toString("hex"));
  const facts = pastedFacts(b.facts), products = pastedProducts(b.products, draft.currency);
  const B = { ...draft, facts, products, productStats: Object.fromEntries(products.map((p) => [p.id, { reviews: 0, ratings: [], purchases: 0 }])),
    shop: privateDemoShop(), pilotSafe: { on: true, at: now, by, reason: "Private demo" }, privateDemo: { at: now, by, expiresAt } };
  return { B, contests: privateDemoContests(B, expiresAt, PRIVATE_DEMO_DAYS).map((c) => ({ id: newContestId(c.name, B), ...c })) };
}
function privateDemoView(B, now = Date.now()) {
  const s = brandSummary(B, now), quiz = brandContests(B).find((c) => isLive(c) && c.quiz.enabled);
  return { id: B.id, name: B.name, url: `${APP_URL}/b/${B.id}`, createdAt: B.privateDemo.at, expiresAt: B.privateDemo.expiresAt, paused: Boolean(B.paused),
    players: s.players, quizPlays: s.quizPlays, aiCalls: s.aiCalls, aiCostUSD: s.aiCostUSD,
    quizSets: quiz ? { ready: db.pools[quiz.id]?.key === poolKey(quiz) ? db.pools[quiz.id].sets.length : 0, target: POOL_TARGET } : null };
}
// Deletes a private demo for good: the brand, its contests, question pools and reviews, and what players have from it
// (wallet, contest entries, open quizzes). Nothing else can be deleted this way, whoever asks. Players, their other brands
// and every log line stay: ledger lines of a wallet that is gone are never compared (checkLedger goes by wallet), and a
// random id is never used twice.
// During a deploy two copies of the app run, and the other one may save a row of the demo again just after it was deleted.
// So db.goneDemos[id] = { at, contests } is kept for an hour, and the every-minute check removes what came back.
function deletePrivateDemo(B, by) {
  if (!isPrivateDemo(B) || db.brands[B.id] !== B) fail(400, "Only a private demo can be deleted");
  (db.goneDemos ??= {})[B.id] = { at: Date.now(), contests: brandContests(B).map((c) => c.id) };
  forgetPrivateDemo(B.id);
  log("private_demo_deleted", { brandId: B.id, by });
}
// Removes everything saved under a deleted private demo's id. Returns whether there was anything.
function forgetPrivateDemo(id) {
  if (!PRIVATE_DEMO_ID.test(id)) return false;
  const contests = db.contests.filter((c) => c.brandId === id), cids = new Set([...(db.goneDemos[id]?.contests || []), ...contests.map((c) => c.id)]);
  let found = hasBrand(id) || contests.length > 0;
  const drop = (map, key) => { if (!map || !Object.hasOwn(map, key)) return false; delete map[key]; return found = true; };
  for (const u of Object.values(db.users)) {
    let had = false;
    for (const map of [u.wallets, u.checks, u.heldExt]) had = drop(map, id) || had;
    for (const map of [u.joined, u.seen, u.quizzes]) for (const cid of cids) had = drop(map, cid) || had;
    if (had) { u.statsElsewhere = true; markUser(u); }
  }
  for (const r of Object.values(db.reviews)) if (r.brandId === id) { dropReview(r.id); found = true; }
  for (const [view, v] of adViews) if (v.brandId === id) adViews.delete(view);
  for (const c of contests) { c.status = "ended"; db.contests.splice(db.contests.indexOf(c), 1); } // "ended" stops a quiz or question set still being written for it
  for (const cid of cids) { drop(db.pools, cid); boardCache.delete(cid); }
  delete db.brands[id];
  delete health[id]; generalCache.delete(id); if (totals) forgetBrand(totals, id, cids);
  if (found) idx = null; // player indexes are worked out again without it
  return found;
}
// Every minute and at start-up (autoEndContests): demos past their date, and anything of a deleted one that came back.
function expirePrivateDemos(now = Date.now()) {
  const due = Object.values(db.brands).filter((B) => isPrivateDemo(B) && !(B.privateDemo.expiresAt > now));
  for (const B of due) deletePrivateDemo(B, "expired");
  // A contest whose private demo is gone would count as the default brand's and pay there.
  const lost = db.contests.filter((c) => PRIVATE_DEMO_ID.test(c.brandId) && !hasBrand(c.brandId)).map((c) => c.brandId);
  let changed = due.length > 0;
  for (const id of lost) (db.goneDemos ??= {})[id] ??= { at: now, contests: [] };
  for (const [id, gone] of Object.entries(db.goneDemos || {})) {
    if (forgetPrivateDemo(id)) changed = true;
    if (now - gone.at > 60 * 60_000) { delete db.goneDemos[id]; changed = true; }
  }
  if (changed) save();
}
const superRoutes = {
  "POST /api/super/private-demo/new": (_, b, ctx) => {
    const { B, contests } = newPrivateDemo(b, ctx.user.key);
    db.brands[B.id] = B;
    db.contests.push(...contests);
    log("private_demo_added", { brandId: B.id, by: ctx.user.key });
    save();
    for (const c of contests) refillPool(c); // its questions start being written now, so nobody waits for them on the call
    return privateDemoView(B);
  },
  "POST /api/super/private-demo/delete": async (_, b, ctx) => {
    deletePrivateDemo(hasBrand(b.id) ? db.brands[b.id] : fail(404, "No such private demo"), ctx.user.key);
    await save({ waitForWrite: true }); // "deleted" is said only once it is
    return { ok: true };
  },
  // Add a brand (Credexon staff only, from /super). It starts with a placeholder product and no contests; the admin then edits its profile,
  // colors and catalog. Admin pages switch brand with the brand picker (X-Brand header).
  "POST /api/super/brand/new": (_, b) => {
    const B = newBrandDraft(b);
    db.brands[B.id] = B;
    log("brand_added", { brandId: B.id });
    save();
    return { ok: true, id: B.id, externalId: B.externalId || null };
  },
  // Bulk vendor import (Batch 7): paste a CSV (name,industry,market,currency,timeZone,externalId; name and industry
  // required), up to 200 rows. Each row is checked with the same rules as /api/super/brand/new (newBrandDraft); a brand
  // id (from the name) or externalId that clashes with an existing brand or another row is reported, never renamed.
  // dryRun: true changes nothing. A real run adds only the good rows and reports the rest. testKeys: true also makes one
  // test API key (crx_test_, changes nothing) per new brand, returned once. No admins are invited (invites send emails).
  "POST /api/super/brands/import": (_, b, ctx) => {
    const rows = parseCsv(b.csv);
    if (!rows.length) fail(400, "Paste a CSV with a header line: name,industry,market,currency,timeZone,externalId");
    const header = rows[0].map((h) => importCol(h) ? (IMPORT_COLS[importCol(h)] || fail(400, `Unknown column "${h.trim().slice(0, 40)}" in the header: use name, industry, market, currency, timeZone, externalId`)) : null);
    const twice = header.find((k, j) => k && header.indexOf(k) !== j);
    if (twice) fail(400, `The header has the ${twice} column twice`);
    if (!header.includes("name") || !header.includes("industry")) fail(400, "The header line needs at least name and industry");
    const data = rows.slice(1).map((cells) => ({ line: cells.line, cells })).filter((r) => r.cells.some((c) => c.trim()));
    if (!data.length) fail(400, "No vendor rows under the header");
    if (data.length > IMPORT_MAX) fail(400, `Up to ${IMPORT_MAX} vendors per import (this one has ${data.length})`);
    const results = data.map(({ line, cells }) => {
      const rec = {};
      header.forEach((k, j) => { if (k) rec[k] = String(cells[j] ?? "").trim(); });
      try {
        if (cells.some((c, j) => !header[j] && c.trim())) fail(400, "More values than header columns (check commas and quotes)");
        if (!rec.industry) fail(400, "industry is required");
        const B = newBrandDraft(rec);
        return { line, name: B.name, id: B.id, externalId: B.externalId || null, market: B.market, currency: B.currency, timeZone: B.timeZone, B };
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        return { line, name: rec.name || "", error: e.message };
      }
    });
    // The same brand id or externalId on two rows: both are refused, so neither vendor gets the other's id by accident.
    for (const [k, what] of [["id", "brand id (from the name)"], ["externalId", "externalId"]]) {
      const lines = new Map();
      for (const r of results) if (r[k]) lines.set(r[k], [...(lines.get(r[k]) || []), r.line]);
      for (const r of results) {
        const other = r[k] && lines.get(r[k]).filter((l) => l !== r.line);
        if (other?.length && !r.error) r.error = `Same ${what} as line ${other.join(", ")}`;
      }
    }
    const dryRun = b.dryRun !== false; // anything but an explicit false is a dry run
    const out = results.map(({ B, ...r }) => {
      if (r.error) return { ...r, status: "refused" };
      if (dryRun) return { ...r, status: "would_create" };
      db.brands[B.id] = B;
      const key = b.testKeys === true ? addApiKey(B, { test: true, label: "Import test key" }).key : undefined;
      return { ...r, status: "created", ...(key ? { testKey: key } : {}) };
    });
    const count = (st) => out.filter((r) => r.status === st).length;
    const summary = { rows: out.length, ok: count(dryRun ? "would_create" : "created"), refused: count("refused") };
    if (!dryRun) {
      log("brands_imported", { by: ctx.user.key, ...summary, testKeys: b.testKeys === true });
      save();
    }
    return { dryRun, ...summary, results: out };
  },
  // Set or change a brand's externalId (the client's vendor id); "" or null clears it. The field is required, so a call
  // that leaves it out (or misspells it) can't wipe the id that the client matches events and webhooks by.
  "POST /api/super/brand/external": (_, b, ctx) => {
    const B = Object.hasOwn(db.brands, String(b.brandId)) ? db.brands[b.brandId] : fail(404, "No such brand");
    refusePrivateDemo(B, "a vendor id");
    if (!Object.hasOwn(b, "externalId")) fail(400, 'externalId is required (send "" to clear it)');
    const externalId = brandExternalId(b.externalId, B);
    if (externalId) B.externalId = externalId; else delete B.externalId;
    log("brand_external_id_set", { brandId: B.id, by: ctx.user.key, cleared: !externalId });
    save();
    return { ok: true, externalId: B.externalId || null };
  },

  // Brand admins (Dec 10): a super admin invites a client's staff to manage only their brand. The invite sends the
  // normal sign-in email (code + link); they sign in at /admin. Removing the last brand removes their access.
  "GET /api/super/admins": () => ({
    staff: [...ADMIN_EMAILS].length, // Credexon staff (ADMIN_EMAILS) manage every brand; counted, not listed
    admins: Object.entries(db.brandAdmins).map(([email, a]) => ({ email, brands: a.brands, externalRef: a.externalRef || null, invitedAt: a.invitedAt, hasPassword: Boolean(a.passwordHash),
      signedIn: Boolean(userByEmail(email)) })).sort((a, x) => x.invitedAt - a.invitedAt),
  }),
  "POST /api/super/admins/invite": async (_, b, ctx) => {
    const email = auth.normalizeEmail(b.email) || fail(400, "Enter a valid email address");
    if (!Object.hasOwn(db.brands, String(b.brandId))) fail(404, "No such brand");
    refusePrivateDemo(db.brands[b.brandId], "brand admins");
    if (ADMIN_EMAILS.has(email)) fail(400, "This is a Credexon staff email; it already manages every brand");
    // externalRef: optional, the client's own id for this admin (same characters as externalId). Left out = unchanged; "" clears it.
    const externalRef = extId(b.externalRef, "externalRef");
    const a = (db.brandAdmins[email] ??= { brands: [], invitedAt: Date.now(), invitedBy: ctx.user.key });
    if (!a.brands.includes(b.brandId)) a.brands.push(b.brandId);
    if (externalRef) a.externalRef = externalRef; else if (b.externalRef === "" || b.externalRef === null) delete a.externalRef;
    log("brand_admin_invited", { brandId: b.brandId, by: ctx.user.key });
    keepStep(b.brandId, ctx, "/api/super/admins/invite", `Brand admin invited: ${email}`); // now: they have access even if the email below fails
    save();
    let sent = false;
    if (b.sendEmail !== false) {
      limit(`invite:${ctx.user.key}`, 30, 60 * 60_000);
      const token = auth.newToken();
      db.loginTokens[auth.hashToken(token)] = { email, exp: Date.now() + auth.LOGIN_TOKEN_TTL_MS };
      save();
      try { ({ sent } = await auth.sendMagicLink({ to: email, link: `${APP_URL}/auth/verify?token=${token}&next=/admin`, invite: { brand: db.brands[b.brandId].name, page: `${APP_URL}/admin` } })); }
      catch { fail(502, "Saved, but the invite email couldn't be sent. They can sign in at /admin with their email."); }
    }
    return { ok: true, sent, brands: a.brands, externalRef: a.externalRef || null };
  },
  "POST /api/super/admins/remove": (_, b, ctx) => {
    const email = auth.normalizeEmail(b.email) || fail(400, "Enter a valid email address");
    const a = db.brandAdmins[email] || fail(404, "Not a brand admin");
    a.brands = b.brandId ? a.brands.filter((id) => id !== b.brandId) : [];
    if (!a.brands.length) delete db.brandAdmins[email];
    // Takes effect on their next request: the /api/admin guard checks db.brandAdmins every time.
    log("brand_admin_removed", { brandId: b.brandId || null, by: ctx.user.key });
    save();
    return { ok: true, brands: db.brandAdmins[email]?.brands || [] };
  },
  // Pause or resume a brand's League. Paused: players can look but not join, play, earn, check in or redeem;
  // contests keep their end dates and still pay earned prizes; the store's purchases are still tracked (no points).
  "POST /api/super/brand/pause": (_, b, ctx) => {
    const B = Object.hasOwn(db.brands, String(b.id)) ? db.brands[b.id] : fail(404, "No such brand");
    if (B.locked) fail(400, "This League is locked, so it is paused too. Unlock it instead.");
    if (b.paused) B.paused = { at: Date.now(), reason: cleanText(String(b.reason || "").trim(), 200) };
    else delete B.paused;
    log(b.paused ? "brand_paused" : "brand_resumed", { brandId: B.id, by: ctx.user.key });
    save();
    return { ok: true, paused: B.paused || null };
  },
  // Lock or unlock a brand's League (see refuseLocked). Locking again only changes the reason. Unlocking brings back how it
  // was before (still paused if it was paused then) and takes down the message to the brand.
  "POST /api/super/brand/lock": async (_, b, ctx) => {
    const B = Object.hasOwn(db.brands, String(b.id)) ? db.brands[b.id] : fail(404, "No such brand");
    refusePrivateDemo(B, "a lock. Delete it instead");
    if (typeof b.locked !== "boolean") fail(400, "locked must be true or false");
    if (b.locked) {
      const reason = cleanText(String(b.reason || "").trim(), 200) || fail(400, "Give a reason: only Credexon sees it");
      B.locked = { at: B.locked?.at || Date.now(), by: ctx.user.key, reason };
      B.paused ??= { at: B.locked.at, reason: "", byLock: true };
    } else {
      if (!B.locked) fail(400, "This League isn't locked");
      delete B.locked; delete B.notice;
      if (B.paused?.byLock) delete B.paused;
    }
    await save({ waitForWrite: true }); // "locked" is said only once it is stored
    return { ok: true, locked: Boolean(B.locked), paused: Boolean(B.paused) };
  },
  // The contract: its last day (in the brand's time zone, kept with it), paid or not, and a note. A field left out stays.
  "POST /api/super/brand/contract": (_, b, ctx) => {
    const B = Object.hasOwn(db.brands, String(b.id)) ? db.brands[b.id] : fail(404, "No such brand");
    refusePrivateDemo(B, "a contract");
    const k = { endsOn: null, timeZone: B.timeZone, paid: null, paidAt: null, note: "", ...B.contract, at: Date.now(), by: ctx.user.key };
    if (b.endsOn !== undefined) { const day = b.endsOn ? realDay(b.endsOn) || fail(400, "The last day must be a real date") : null; if (day !== k.endsOn) Object.assign(k, { endsOn: day, timeZone: B.timeZone }); } // the page sends the same date again with every change
    if (b.paid !== undefined) {
      if (![true, false, null].includes(b.paid)) fail(400, "paid must be true, false or null");
      if (k.paid !== b.paid) { k.paid = b.paid; k.paidAt = b.paid === null ? null : k.at; }
    }
    if (b.note !== undefined) k.note = cleanText(String(b.note || "").trim(), 200);
    if (k.endsOn || k.paid !== null || k.note) B.contract = k; else delete B.contract;
    save();
    return { ok: true, contract: contractView(B, Date.now()) };
  },
  // A message at the top of every page of the brand's admin panel; "" takes it down. The brand reads this, unlike a reason.
  "POST /api/super/brand/notice": (_, b, ctx) => {
    const B = Object.hasOwn(db.brands, String(b.id)) ? db.brands[b.id] : fail(404, "No such brand");
    refusePrivateDemo(B, "a message");
    const text = cleanText(String(b.text || "").trim(), 500);
    if (text) B.notice = { text, at: Date.now(), by: ctx.user.key }; else delete B.notice;
    save();
    return { ok: true, notice: B.notice || null };
  },
  // Coins a new player of this brand starts with. Wallets already open don't change. Demo brands keep 500.
  "POST /api/super/brand/welcome-coins": (_, b) => {
    const B = Object.hasOwn(db.brands, String(b.id)) ? db.brands[b.id] : fail(404, "No such brand");
    if (!asksAge(B)) fail(400, `Demo Leagues always give ${WELCOME_COINS}`);
    if (!Number.isInteger(b.coins) || b.coins < 0 || b.coins > WELCOME_MAX) fail(400, `Welcome coins must be a whole number from 0 to ${WELCOME_MAX}`);
    B.welcomeCoins = b.coins;
    save();
    return { ok: true, welcomeCoins: b.coins };
  },
  // Who changed what at a brand, newest first. For Credexon only: it holds private reasons and brand admins' emails.
  "GET /api/super/steps": (q) => {
    if (!hasBrand(q.id)) fail(404, "No such brand");
    const all = db.steps.filter((s) => s.brandId === q.id);
    return { total: all.length, steps: all.slice(-5000).reverse().map(({ t, user, staff, step, what }) => ({ t, step, what, side: !user ? "Their API" : staff ? "Credexon" : "Brand", who: user ? db.users[user]?.email || "account deleted" : "" })) };
  },
  // Pilot-safe mode on or off (see isPilotSafe). Off needs a reason, kept on the brand and in the events log. On is
  // refused while a live contest has paid entry: players already spent coins on it, so end it or make it free first.
  "POST /api/super/brand/pilot-safe": (_, b, ctx) => {
    const B = Object.hasOwn(db.brands, String(b.id)) ? db.brands[b.id] : fail(404, "No such brand");
    if (typeof b.on !== "boolean") fail(400, "on must be true or false");
    if (!b.on) refusePrivateDemo(B, "pilot-safe mode switched off");
    const reason = cleanText(String(b.reason || "").trim(), 200);
    if (!b.on && !reason) fail(400, "Give a reason for switching pilot-safe mode off");
    if (b.on) {
      const paid = brandContests(B).filter((c) => c.status === "live" && c.entry.type !== "free").map((c) => c.name);
      if (paid.length) fail(400, `End these contests or make them free to enter first: ${paid.join(", ")}`);
    }
    B.pilotSafe = { on: b.on, at: Date.now(), by: ctx.user.key, reason };
    log(b.on ? "pilot_safe_on" : "pilot_safe_off", { brandId: B.id, by: ctx.user.key, reason });
    touchBrandBoards(B);
    save();
    return { ok: true, pilotSafe: isPilotSafe(B) };
  },
  // Places closed for every client brand at once (batch 2), e.g. a state the lawyer asks to leave out. Every change needs a
  // reason. Players there keep their coins, coupons and joined contests, but can't join or earn more.
  "GET /api/super/places": () => ({
    countries: Object.entries(COUNTRIES).map(([code, c]) => ({ code, name: c.name, minAge: c.minAge, regions: c.regions })),
    excluded: Object.entries(db.excludedPlaces).map(([code, x]) => ({ code, name: excludableName(code) || code, at: x.at, reason: x.reason })).sort((a, b) => a.name.localeCompare(b.name)),
  }),
  "POST /api/super/places": (_, b, ctx) => {
    const code = String(b.code || ""), name = excludableName(code) || fail(400, "Pick a country or state from the list");
    if (typeof b.excluded !== "boolean") fail(400, "excluded must be true or false");
    const reason = cleanText(String(b.reason || "").trim(), 200) || fail(400, "Give a reason: it is kept in the log");
    if (b.excluded) db.excludedPlaces[code] = { at: Date.now(), by: ctx.user.key, reason };
    else delete db.excludedPlaces[code];
    log(b.excluded ? "place_excluded" : "place_opened", { place: code, by: ctx.user.key, reason });
    save();
    return { ok: true, name, excluded: Object.hasOwn(db.excludedPlaces, code) };
  },
  "GET /api/super/overview": () => {
    const now = Date.now(), dayStart = new Date(now).setUTCHours(0, 0, 0, 0);
    return {
      generatedAt: now, storage: store.kind, model: MODEL,
      healthSince, unbranded: healthOf("none", now),
      ai: { callsToday: db.aiUsage.filter((a) => a.t >= dayStart).length, dailyLimit: AI_DAILY_LIMIT },
      ledger: checkLedger(), // coins in every wallet vs the coin ledger
      contracts: contractsToLookAt(now),
      alarm: needsAttention(now), // why GET /api/health/alarm answers 503: [{ text, since }]
      brands: Object.values(db.brands).filter((B) => !isPrivateDemo(B)).map((B) => brandSummary(B, now)),
      privateDemos: Object.values(db.brands).filter(isPrivateDemo).map((B) => privateDemoView(B, now)).sort((a, b) => a.expiresAt - b.expiresAt), // never in the client totals
    };
  },
  "GET /api/super/brand": (q) => {
    const B = Object.hasOwn(db.brands, String(q.id)) ? db.brands[q.id] : null;
    if (!B) fail(404, "No such brand");
    const now = Date.now(), T = brandTotals(totals, B.id), days30 = lastDays(30, now);
    return {
      ...brandSummary(B, now),
      contests: brandContests(B).map((c) => {
        const t = contestTotals(totals, c.id);
        const real = standings(c).filter((p) => p.user);
        return {
          id: c.id, name: c.name, status: c.status, endsAt: c.endsAt, players: real.length, quizEnabled: Boolean(c.quiz?.enabled),
          quizPlays: contestSums(c).quizPlays,
          pctRight: t.asked ? Math.round((t.right / t.asked) * 100) : null,
          pool: { ...poolSize(c) },
          top: real.slice(0, 5).map((p) => ({ rank: p.rank, name: p.name, points: p.points })), // names only, never emails
        };
      }),
      api: {
        liveKeys: (B.api?.keys || []).filter((k) => !k.test).length, testKeys: (B.api?.keys || []).filter((k) => k.test).length,
        keyLastUsed: Math.max(0, ...(B.api?.keys || []).map((k) => k.lastUsedAt || 0)) || null,
        webhook: Boolean(B.api?.webhookUrl), embedSites: (B.api?.embedOrigins || []).length,
        deliveries: (B.api?.deliveries || []).slice(0, 10).map(({ type, attempt, status, ok, t }) => ({ type, attempt, status, ok, t })),
        failed7d: sumOf(T, lastDays(7, now), "hooksFailed"), // not from deliveries: that list keeps only the newest tries
        totals: B.api?.totals || {},
      },
      ai: { calls30d: sumOf(T, days30, "aiCalls"), failed30d: sumOf(T, days30, "aiFailed") },
      games: { on: Object.entries(B.games || {}).filter(([, g]) => g.on).map(([id]) => id), added: Object.keys(B.games || {}), stats: B.gameStats || {} },
      onboarding: onboardingChecklist(B),
      welcomeCoins: asksAge(B) ? welcomeCoins(B) : null, // null: a demo, always the same
      under18: asksAge(B) ? under18Counts(B) : null, // counts only, never who
      lockFacts: lockFacts(B),
      pilotSafeInfo: B.pilotSafe ? { on: B.pilotSafe.on, at: B.pilotSafe.at, reason: B.pilotSafe.reason } : null,
    };
  },
};
// How many of this brand's players were under 18 when they gave their age, and how many of those live in India.
function under18Counts(B) {
  const ks = brandPlayers(B).filter((u) => !refusedHere(u, B)).map((u) => u.checks?.[B.id]).filter((k) => k?.ok && k.under18 !== false);
  return { total: ks.length, india: ks.filter((k) => k.country === "IN").length };
}
// What a new client brand still needs before its launch (shown in /super). Worked out from existing data only.
function onboardingChecklist(B) {
  const live = brandContests(B).filter((c) => c.status === "live"), quizLive = live.filter((c) => c.quiz?.enabled);
  const placeholder = B.products.length === 1 && B.products[0].name === "First product";
  return [
    { id: "pilotsafe", label: "Pilot-safe mode on (no purchase points, paid entry or chance games)", done: isPilotSafe(B), warn: "Off: this brand can run purchase points, paid entry and chance games" },
    { id: "facts", label: "At least 3 brand facts (the quiz's brand questions use only these)", done: (B.facts || []).filter(Boolean).length >= 3 },
    { id: "catalog", label: "Real product catalog (not the placeholder product)", done: B.products.length > 0 && !placeholder },
    { id: "embed", label: "Websites allowed to embed the League", done: (B.api?.embedOrigins || []).length > 0, warn: "Empty: any https site can frame this brand's League" },
    { id: "apikey", label: "Live API key issued (store tracking and sign-in)", done: (B.api?.keys || []).some((k) => !k.test) },
    { id: "admin", label: "Brand admin invited", done: Object.values(db.brandAdmins).some((a) => a.brands.includes(B.id)) },
    { id: "contest", label: "A live contest", done: live.length > 0 },
    { id: "pool", label: "Question pool filled for every live quiz contest (at least half full)", done: quizLive.length > 0 && quizLive.every((c) => (db.pools[c.id]?.key === poolKey(c) ? db.pools[c.id].sets.length : 0) >= POOL_TARGET / 2) },
  ];
}

// ---------- Instant games: Spin Wheel and Scratch Card (Dec 10; engine in lib/games.js) ----------
// They pay coins and coupons only, never contest points (owner, Dec 10). The server picks the prize before the page
// animates anything. A brand has a game only once a super admin adds it from the game library (/super); the brand's
// admin then sets it up and switches it on (admin → Games).
// Brand data: B.games[id] = settings (see lib/games.js), B.gameStats[id] = { plays, coinsIn, coinsOut, coupons },
// B.gameDay = { day, coins: { id: coins paid today } } (brand time zone), B.codePools[id] = { name, codes, given }.
// Player data: the wallet's W.games = { day, <game id>: plays today }.
function publicGames(B, u) {
  if (isPilotSafe(B)) return [];
  const W = u?.wallets?.[B.id], today = dayIn(B.timeZone);
  return Object.entries(B.games || {}).filter(([, g]) => g.on).map(([id, g]) => {
    const pct = odds(g);
    return { id, name: GAMES[id], cost: g.cost, daily: g.daily, playsLeft: g.daily - (W?.games?.day === today ? W.games[id] || 0 : 0),
      segments: g.segments.map((s, i) => ({ label: s.label, kind: s.kind, coins: s.coins, odds: pct[i] })) };
  });
}
function adminGames(B) {
  const today = dayIn(B.timeZone);
  return {
    games: Object.fromEntries(Object.entries(B.games || {}).map(([id, g]) => [id, { ...g, name: GAMES[id], avgPayout: Math.round(expectedPayout(g) * 100) / 100,
      couponChance: Math.round(couponChance(g) * 1000) / 10, odds: odds(g), paidToday: B.gameDay?.day === today ? B.gameDay.coins[id] || 0 : 0,
      stats: B.gameStats?.[id] || { plays: 0, coinsIn: 0, coinsOut: 0, coupons: 0 } }])),
    pools: codeLists(B),
  };
}
const slugOf = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30);
// A new contest's id: its name in Latin letters and digits ("contest" for a name with none, e.g. in Hindi) plus 10 random
// hex characters, never one any brand's contest already has. Before (B2-2) it was 4 hex characters with no check, so a
// relaunched contest name could get a used id: joins found the old ended contest and its players' points came back.
// A private demo's contests are never named in their id: ids stay in the logs after the demo is deleted.
function newContestId(name, B) {
  const base = (!isPrivateDemo(B) && slugOf(name)) || "contest";
  let id;
  do id = `${base}-${crypto.randomBytes(5).toString("hex")}`; while (db.contests.some((c) => c.id === id));
  return id;
}
const NO_GAMES = "Games of chance are off for this brand (pilot-safe mode)";
function superGames() {
  return {
    library: Object.entries(GAMES).map(([id, name]) => ({ id, name, ...GAME_INFO[id] })),
    brands: Object.values(db.brands).filter((B) => !isPrivateDemo(B)).map((B) => ({ id: B.id, name: B.name, paused: Boolean(B.paused), pilotSafe: isPilotSafe(B),
      games: Object.fromEntries(Object.entries(B.games || {}).map(([id, g]) => [id, g.on ? "on" : "off"])), stats: B.gameStats || {} })),
  };
}

Object.assign(routes, {
  "POST /api/games/play": async (_, b, ctx) => {
    const u = requireUser(ctx), B = ctx.brand, id = String(b.game || "");
    const g = Object.hasOwn(GAMES, id) ? B.games?.[id] : null;
    if (!g?.on || isPilotSafe(B)) fail(404, "This game isn't available here");
    refuseUnchecked(u, B);
    limit(`game:${u.key}`, 30, 60_000);
    const W = walletOf(u, B), today = dayIn(B.timeZone);
    if (W.games?.day !== today) W.games = { day: today };
    const played = W.games[id] || 0;
    if (played >= g.daily) fail(400, `No ${GAMES[id]} plays left today. Come back tomorrow!`);
    if (W.coins < g.cost) fail(400, `You need ${g.cost - W.coins} more coin${g.cost - W.coins === 1 ? "" : "s"} to play`);
    moveCoins(u, B, -g.cost, "game_cost", `${GAMES[id]} play`);
    const spent = g.cost ? W.history[0] : null;
    W.games[id] = played + 1;
    if (B.gameDay?.day !== today) B.gameDay = { day: today, coins: {} };
    const paidToday = B.gameDay.coins[id] || 0;
    // A prize that is out of stock, over today's coin budget or out of codes can't be won now: it becomes "try again".
    const canWin = (s) => s.kind === "none" || ((s.stock === null || s.stock > 0) &&
      (s.kind === "coins" ? paidToday + s.coins <= g.budget : !s.pool || freeCodes(B, s.pool) > 0));
    let index = pickSegment(g.segments);
    const own = g.segments[index].pool && canWin(g.segments[index]) ? takeCode(B, g.segments[index].pool) : null;
    if (g.segments[index].pool ? !own : !canWin(g.segments[index])) index = g.segments.findIndex((s) => s.kind === "none");
    const seg = g.segments[index];
    const st = ((B.gameStats ??= {})[id] ??= { plays: 0, coinsIn: 0, coinsOut: 0, coupons: 0 });
    st.plays++; st.coinsIn += g.cost;
    let code = null;
    if (seg.kind === "coins") {
      // History text must not start with "Prize": the Rewards board counts only contest prizes.
      moveCoins(u, B, seg.coins, "game_win", `Won ${seg.coins} coins on ${GAMES[id]}`);
      B.gameDay.coins[id] = paidToday + seg.coins; st.coinsOut += seg.coins;
    } else if (seg.kind === "coupon") {
      code = own || newCouponCode(B, "WIN");
      W.coupons.unshift({ code, name: seg.coupon, game: id, cost: 0, t: Date.now(), status: "issued" });
      st.coupons++;
    }
    if (seg.kind !== "none" && seg.stock !== null) seg.stock--;
    if (own) {
      const coupon = W.coupons[0], cost = g.cost, list = seg.pool;
      await savedOrUndone(() => {
        takeBack(u, B, { coupon, list, cost, spent, kind: "game_cost", what: `Returned: ${GAMES[id]} play` });
        if (W.games?.day === today) W.games[id]--;
        st.plays--; st.coinsIn -= cost; st.coupons--;
        if (seg.stock !== null) seg.stock++;
      });
    }
    log("game_played", { user: u.key, brandId: B.id, game: id, cost: g.cost, prize: seg.label, kind: seg.kind, coins: seg.coins || 0, ...(code ? { code, reward: seg.coupon } : {}) });
    save();
    return { index, prize: { label: seg.label, kind: seg.kind, coins: seg.coins || 0, ...(code ? { code, coupon: seg.coupon } : {}) }, me: publicUser(u, B), games: publicGames(B, u) };
  },

  // Brand admin → Games: settings for the games the brand has in its library.
  "GET /api/admin/games": (q, b, ctx) => adminGames(ctx.brand),
  "POST /api/admin/games": (_, b, ctx) => {
    const B = ctx.brand, id = String(b.game || "");
    if (!Object.hasOwn(GAMES, id) || !B.games?.[id]) fail(404, "This game isn't in your brand's game library yet. Ask Credexon to add it.");
    if (isPilotSafe(B)) fail(400, NO_GAMES);
    const { config, error } = validateGameConfig(b.config);
    if (error) fail(400, error);
    for (const s of config.segments) { refuseMoney(B, s.label, { bareNumbers: false }); if (s.kind === "coupon") refuseMoney(B, s.coupon); }
    for (const s of config.segments) if (s.pool && !Object.hasOwn(B.codePools || {}, s.pool)) fail(400, `There's no code pool "${s.pool}". Add its codes first.`);
    B.games[id] = config;
    log("game_settings", { brandId: B.id, game: id, on: config.on, by: ctx.user.key });
    save();
    return adminGames(B);
  },
  // The brand's own discount codes, pasted in one per line: for Rewards Shop items, contest prizes and game prizes. Up to 20
  // lists of 5,000 codes, 20,000 in all: they sit in the brand's row, which is written again with every redemption.
  // replace: the codes nobody has yet are swapped for the new ones (a wrong paste, or codes that ran out in the store), or
  // only taken out when none are sent and no live contest needs them.
  "POST /api/admin/codes": (_, b, ctx) => {
    const B = ctx.brand, name = cleanText(String(b.name || "").trim(), 40);
    refusePrivateDemo(B, "real discount codes: anyone with its link could take them");
    const id = slugOf(b.poolId || name) || fail(400, "Give the code list a name with English letters or numbers");
    const known = poolOf(B, id), others = Object.entries(B.codePools || {}).filter(([x]) => x !== id).flatMap(([, p]) => p.codes);
    if (!known && Object.keys(B.codePools || {}).length >= 20) fail(400, "A brand can have up to 20 code lists");
    if (known && !b.poolId && known.name !== name) fail(400, `That name is too close to "${known.name}". Pick a different one.`); // "$20 off" and "20% off" make the same id: never mix their codes
    const keep = known ? (b.replace ? known.codes.slice(0, known.given) : known.codes) : [];
    const { codes: add, repeats, error } = readCodes(b.codes, [...others, ...keep]);
    if (error) fail(400, error);
    const empty = Boolean(b.replace && known && !add.length && !repeats && known.given < known.codes.length);
    if (!add.length && !empty) {
      const there = repeats && Object.entries(B.codePools || {}).find(([x, p]) => x !== id && p.codes.some((k) => readCodes(b.codes, [k]).repeats))?.[1].name;
      fail(400, there ? `You have already added these codes, to the list "${there}". To move them, take them out there first: tick Replace and leave the box empty.` : repeats ? "You have already added all of these codes" : "No codes found. Paste one code per line.");
    }
    if (keep.length + add.length > 5000) fail(400, `A code list holds up to 5,000 codes; this one ${b.replace ? "would have" : "already has"} ${b.replace ? keep.length + add.length : keep.length}`);
    if (others.length + keep.length + add.length > 20_000) fail(400, `A brand can add up to 20,000 codes in all; you have ${others.length + keep.length}`);
    const promised = known ? known.codes.length - known.given - freeCodes(B, id) : 0;
    if (b.replace && add.length < promised) fail(400, `Your live contests need ${promised} codes from this list, one for each winning rank. Paste at least ${promised}.`);
    const removed = known ? known.codes.length - keep.length : 0;
    (B.codePools ??= {})[id] = { name: known?.name || name || id, codes: [...keep, ...add], given: known?.given || 0 };
    const sent = giveWaiting(B, id);
    log("codes_added", { brandId: B.id, pool: id, count: add.length, ...(removed ? { removed } : {}), ...(sent ? { sent } : {}), by: ctx.user.key });
    save();
    return { added: add.length, repeats, removed, sent, poolId: id, ...adminGames(B) };
  },

  // Super admin → Game library: which brand has which game. Adding a game gives the brand its default settings,
  // switched off; the brand's admin switches it on. Removing it hides it from players (its stats are kept).
  "GET /api/super/games": () => superGames(),
  "POST /api/super/games": (_, b, ctx) => {
    const B = Object.hasOwn(db.brands, String(b.brandId)) ? db.brands[b.brandId] : fail(404, "No such brand");
    const id = String(b.game || "");
    if (!Object.hasOwn(GAMES, id)) fail(404, "No such game");
    if (b.add && isPilotSafe(B)) fail(400, NO_GAMES);
    B.games ??= {};
    if (b.add) B.games[id] ??= defaultGames(false)[id];
    else delete B.games[id];
    log(b.add ? "game_added" : "game_removed", { brandId: B.id, game: id, by: ctx.user.key });
    save();
    return superGames();
  },
});

// ---------- Admin API (Credexon staff and brand admins; brand limits enforced in the HTTP handler) ----------
const failedCost = (rows) => rows.reduce((s, r) => s + r.ai.costUSD - r.ai.okCostUSD, 0);
// The AI panel: a brand admin's counts only their brand's calls, staff see the all-time platform totals (db.aiTotals).
// recent: the last calls still in memory. Why a call failed (our key, our credit) is not a brand's business.
// costUSD: the calls that worked; failedCostUSD: those that cost money and gave nothing (a cut-off answer).
const aiPanel = ({ calls, ok, costUSD, failedCostUSD, okMs }, recent, staff) => ({ calls, ok, failed: calls - ok, totalCostUSD: costUSD + failedCostUSD,
  avgCostUSD: ok ? costUSD / ok : null, avgMs: ok ? Math.round(okMs / ok) : null,
  recent: recent.slice(-10).reverse().map(({ refused, ...a }) => (a.error && !staff ? { ...a, error: "No usable questions this time" } : a)) });
// A name over `most` characters is refused, not cut: "over $100" cut short could read "over $10". A longer one saved before stays.
function nameUpTo(most, raw, what, was) {
  const name = cleanText(String(raw || "").trim()) || fail(400, `${what} needs a name`), n = [...name].length;
  if (n > most && name !== was) fail(400, `${what} name can have at most ${most} characters (this has ${n})`);
  return name;
}
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : d);
// Points, coins, ranks and stock: at most a million, so a slip of the keyboard can't pay a billion coins or break the sums.
const MOST = 1_000_000;
const amount = (v, d, what) => { const n = num(v, d); return n > MOST ? fail(400, `${what} can be at most ${MOST.toLocaleString("en-US")}`) : n; };

// The Reviews screen loads Overview too. Keep account keys in the server's standings,
// payout records and audit log, and return only the display fields to brand admins.
const adminStanding = (p) => p && ({ name: p.name, rank: p.rank, points: p.points, prize: p.prize, demo: p.demo });
// No money as a prize, shop item or game prize at a client brand (see isMoney in lib/prizes.js).
function refuseMoney(B, text, opts) { if (isClientBrand(B) && isMoney(text, opts)) fail(400, `"${text}" looks like money. Prizes and rewards can be coins, coupons or goodies, never cash.`); }
const adminWinner = (w) => ({ name: winnerName(w), rank: w.rank, coins: w.coins, note: w.note, kind: prizeKind(w), code: shownCode(w.code), ...(w.waiting ? { waiting: true } : {}) });
function adminEvent({ user, by, reason, via, ...event }) { // via (how a marketing answer was given) is for our own records
  if (user) event.user = db.users[user] ? publicName(db.users[user]) : "Player";
  if (event.code) event.code = shownCode(event.code);
  // Coupon events use a source label. Other events can carry a staff key in this field.
  if (by === "api" || by === "admin") event.by = by;
  if (!event.type.startsWith("pilot_safe") && reason !== undefined) event.reason = reason;
  return event;
}

Object.assign(routes, {
  // Admin pages show one brand: the X-Brand header (Step 2 adds a brand picker), else the default brand.
  "GET /api/admin/overview": (q, b, ctx) => {
    const B = ctx.brand, contests = brandContests(B), ids = new Set(contests.map((c) => c.id));
    const users = brandPlayers(B); // this brand's players only
    // This brand's activity only: its contests and events naming it (B2-15). Events with no brand (sign-ins, sign-ups)
    // say what a shared player did elsewhere, or that they are an admin of another brand, so they are left out.
    const ev = brandEvents(B), T = brandTotals(totals, B.id), sums = brandSums(B);
    const ai = db.aiUsage.filter((a) => a.brandId === B.id || (!a.brandId && ctx.staff)); // old unbranded calls: staff only
    return {
      model: MODEL,
      aiReady: Boolean(process.env.ANTHROPIC_API_KEY),
      totals: {
        users: users.length,
        liveContests: contests.filter((c) => c.status === "live").length,
        joins: sums.joins, quizPlays: sums.quizPlays,
        avgQuizScore: avgScore(T),
        pointsAwarded: sums.points, coinsPaidOut: sums.coinsPaid, coinsRedeemed: sums.coinsRedeemed, reviews: sums.reviews,
      },
      contests: contests.map((c) => {
        const sum = contestSums(c);
        const lb = standings(c);
        const firstReal = lb.find((p) => p.user);
        return {
          ...c, scoring: scoringOf(c), seedPlayers: undefined, winners: c.winners?.map(adminWinner),
          realPlayers: realPlayers(c), // as on the board and in /super: not those refused for their age
          quizPlays: sum.quizPlays, pointsAwarded: sum.points, coinsPaid: sum.coinsPaid,
          leader: adminStanding(lb[0]), bestRealPlayer: adminStanding(firstReal) || null,
          pool: { ...poolSize(c), fromPool: contestTotals(totals, c.id).fromPool },
        };
      }),
      // This brand's stats only: a brand admin never sees what the player did at other brands.
      users: users.map((u) => { const here = playerAtBrand(u, B), since = here.since ?? u.createdAt; return { name: u.name, email: u.email || "(demo, no sign-in)", coins: u.wallets?.[B.id]?.coins ?? 0, contests: Object.keys(u.joined).filter((id) => ids.has(id)).length, ...here.stats, joinedAt: since, lastSeen: T.seen.get(u.key) || since,
        ...(asksAge(B) ? { marketingSince: wantsMarketing(u, B) ? u.checks[B.id].marketing.at : null } : {}) }; }) // when they said yes to the brand's marketing emails
        .sort((a, b) => b.pointsEarned - a.pointsEarned),
      products: routes["GET /api/state"]({}, {}, { brand: B }).products,
      shop: B.shop.map((i) => (i.pool ? { ...i, free: stockOf(B, i) } : i)),
      codeLists: codeLists(B),
      // Ads: est. revenue only for network campaigns (completed views × eCPM ÷ 1,000; simulated network).
      ads: B.ads.map((a) => ({ ...a, estRevenueUSD: a.source === "network" ? (a.stats.completions * a.ecpm) / 1000 : 0,
        completionRate: a.stats.plays ? a.stats.completions / a.stats.plays : null, ctr: a.stats.impressions ? a.stats.clicks / a.stats.impressions : null })),
      adDailyCap: AD_DAILY_CAP,
      ai: aiPanel(ctx.staff ? { ...db.aiTotals, failedCostUSD: failedCost([...totals.brands.values()]) } : { ...T.ai, costUSD: T.ai.okCostUSD, failedCostUSD: failedCost([T]) }, ai, ctx.staff),
      recentEvents: (ev.length < T.recent.length ? T.recent : ev).slice(-25).reverse().map(adminEvent), // T.recent: busier brands pushed this one's lines out of memory
      topics: TOPICS, difficulties: DIFFICULTIES, actions: actionsFor(B), currencies: CURRENCIES, timeZones: TIME_ZONES, brand: { ...brandView(B), facts: B.facts },
      brands: adminBrands(ctx.user).map((id) => ({ id, name: db.brands[id].name + (isPrivateDemo(db.brands[id]) ? " (private demo)" : "") })),
      staff: Boolean(ctx.staff), // Credexon staff see every brand; brand admins only theirs
      canSetPassword: !ctx.staff,
      // Shown at the top of every admin page. Never the reason, and not in brandView(), which players get.
      control: { lockedSince: B.locked?.at || null, pausedSince: B.paused?.at || null, notice: B.notice?.text || "" },
    };
  },

  // Create or update a contest (brand launches contests here).
  "POST /api/admin/contest": (_, b, ctx) => {
    const isNew = !b.id;
    const c = isNew ? null : brandContest(b.id, ctx.brand);
    if (c && !isLive(c)) fail(400, "This contest has ended, so it can't be changed"); // a form left open while it ended, or in the minute before its prizes are paid
    const name = nameUpTo(60, b.name, "Contest", c?.name);
    for (const text of [name, b.desc]) refuseMoney(ctx.brand, text, { bareNumbers: false });
    const topic = Object.hasOwn(TOPICS, String(b.quiz?.topic)) ? b.quiz.topic : DEFAULT_TOPIC;
    const difficulty = DIFFICULTIES.includes(b.quiz?.difficulty) ? b.quiz.difficulty : "mixed";
    const entryType = ["free", "coins", "pass"].includes(b.entry?.type) ? b.entry.type : "free";
    if (isPilotSafe(ctx.brand) && entryType !== "free") fail(400, "Contests for this brand are free to enter (pilot-safe mode)");
    const prizes = (Array.isArray(b.prizes) ? b.prizes : []).filter((p) => p && typeof p === "object").map((p) => ({ upTo: amount(p.upTo, 1, "A prize's last rank") || 1, coins: amount(p.coins, 0, "A coin prize"), note: cleanText(prizeNote(p.note), 60),
      ...(p.note && Object.hasOwn(PRIZE_KINDS, String(p.kind)) ? { kind: p.kind } : {}), ...(p.pool ? { pool: String(p.pool) } : {}), sent: p.pool !== undefined }))
      // A page opened before a deploy doesn't know code lists and sends none: the prize keeps the one it has.
      .map(({ sent, ...p }) => { const was = !sent && c?.prizes.find((x) => x.pool && x.upTo === p.upTo && x.note === p.note); return was ? { ...p, pool: was.pool } : p; })
      .filter((p) => p.coins > 0 || p.note || p.pool).sort((a, x) => a.upTo - x.upTo);
    // A coupon prize that gives the brand's own codes. There must be a code for every rank that wins one: from here on they
    // are kept for this contest (freeCodes), so the shop can't use them up before it ends.
    for (const p of prizes) if (p.pool) {
      if (!p.note) fail(400, "Say what your codes give, e.g. 20% off your next order");
      if (p.kind === "goodie") fail(400, "Codes are for coupons: set that reward's type to Coupon");
      p.kind = "coupon";
    }
    for (const id of new Set(prizes.map((p) => p.pool).filter(Boolean))) {
      const list = poolOf(ctx.brand, id) || fail(400, "That code list isn't there. Add its codes first, in Rewards Shop.");
      const need = codesNeeded(prizes, id), free = Math.max(0, freeCodes(ctx.brand, id, c));
      if (need > free) fail(400, `These prizes need ${need} code${need === 1 ? "" : "s"} from "${list.name}" (one for each winning rank) and ${free} ${free === 1 ? "is" : "are"} free. Add ${need - free} more in Rewards Shop first.`);
    }
    // Client brands give coins, coupons or goodies, never money (owner, Dec 24), and say which a reward is.
    if (isClientBrand(ctx.brand)) for (const p of prizes) if (p.note) {
      refuseMoney(ctx.brand, p.note);
      if (!p.kind) fail(400, `Say whether "${p.note}" is a coupon or a goodie`);
    }
    const scoring = scoringFor(ctx.brand, Object.fromEntries(Object.keys(ACTIONS).map((k) => [k, amount(b.scoring?.[k], 0, "Points for an action")])));
    const days = contestDays(b.days);
    // No contest may end after the contract's last day. Checked only when an end date is being set, so a contest that already
    // runs longer can still be corrected.
    const K = ctx.brand.contract;
    if (K?.endsOn && (isNew || b.days) && dayIn(K.timeZone, Date.now() + days * DAY) > K.endsOn) {
      const longest = longestContest(K, dayIn, Date.now()), until = `This League is agreed until ${dayName(K.endsOn)}`;
      fail(400, `${longest ? `${until}, so a contest can last ${longest} day${longest === 1 ? "" : "s"} from now at most.` : `${until}, so no contest can be ${isNew ? "launched" : "given a new end date"} now.`} ${ctx.staff ? "Change the last day in /super first." : "To go on longer, contact Credexon."}`);
    }
    const fields = {
      name, desc: cleanText(b.desc || "", 200),
      entry: { type: entryType, fee: entryType === "coins" ? amount(b.entry?.fee, 50, "An entry fee") : 0 },
      prizes: prizes.length ? prizes : [{ upTo: 1, coins: 500 }],
      scoring,
      quiz: { enabled: Boolean(b.quiz?.enabled), topic, difficulty, questions: Math.min(10, Math.max(3, num(b.quiz?.questions, 5))), maxPlays: Math.min(20, Math.max(1, num(b.quiz?.maxPlays, 5))) },
    };
    // Edited with the duration left blank: the end date stays, so the rest of the label ("30 days") stays too.
    fields.tag = [entryType === "free" ? "FREE ENTRY" : entryType === "coins" ? `${fields.entry.fee}-COIN ENTRY` : "VIP PASS",
      ...(isNew || b.days ? [`${days} day${days === 1 ? "" : "s"}`] : String(c.tag || "").split(" · ").slice(1))].join(" · ");
    if (isNew) {
      const id = newContestId(name, ctx.brand);
      db.contests.push({ id, brandId: ctx.brand.id, status: "live", endsAt: Date.now() + days * 86400000, seedPlayers: [], ...fields });
      touchBrandBoards(ctx.brand);
      log("contest_launched", { contestId: id });
    } else {
      Object.assign(c, fields);
      if (b.days) c.endsAt = Date.now() + days * 86400000;
      log("contest_updated", { contestId: c.id });
    }
    save();
    return { ok: true };
  },

  // End a contest now and pay coin prizes (contests also end by themselves at their end date).
  "POST /api/admin/contest/end": (_, b, ctx) => {
    const c = brandContest(b.id, ctx.brand);
    if (c.status !== "live") fail(400, "Already ended");
    return { paid: endContest(c, "manual").map(adminWinner) };
  },

  // Demo players for a contest, so a brand-new board isn't empty in a live demo. They show with a "Demo" tag, have no rank
  // and never win prizes (see standings()). Points spread evenly from maxPoints down; count 0 removes them.
  "POST /api/admin/contest/demo-players": (_, b, ctx) => {
    const c = brandContest(b.id, ctx.brand);
    const names = ["Jordan P", "Emily R", "Chris T", "Maya L", "Tyler B", "Ava K", "Noah S", "Olivia M", "Ethan W", "Sophia G", "Liam H", "Zoe C", "Mason D", "Chloe F", "Lucas N"];
    const count = Math.min(names.length, Math.max(0, num(b.count, 10))), max = Math.max(10, num(b.maxPoints, 250));
    const taken = new Set(Object.values(db.users).map((u) => u.name.toLowerCase()));
    c.seedPlayers = names.filter((n) => !taken.has(n.toLowerCase())).slice(0, count)
      .map((name, i, all) => ({ name, points: Math.round((max - (i * (max - 30)) / Math.max(1, all.length - 1)) / 5) * 5, seeded: true }));
    log("contest_updated", { contestId: c.id });
    save();
    return { demoPlayers: c.seedPlayers };
  },

  // Quiz questions of one contest for the brand admin: every ready set in the pool (with the right answer) plus how
  // players did on each question so far (from the quiz_answer log). Admin only, so the answer key never reaches players.
  "GET /api/admin/questions": async (q, b, ctx) => {
    const c = brandContest(q.id, ctx.brand);
    await store.written().catch(() => {});
    const stats = new Map((await store.answersIn(c.id)).map(({ q, ...st }) => [q, st]));
    const sets = (db.pools[c.id]?.key === poolKey(c) ? db.pools[c.id].sets : []).map((set, i) => ({
      set: i + 1, uses: set.uses, maxUses: POOL_MAX_USES,
      questions: set.questions.map((x) => ({ question: x.question, category: x.category, difficulty: x.difficulty, answer: x.options[x.correct], ...(stats.get(x.question.slice(0, 200)) || { answered: 0, right: 0 }) })),
    }));
    const inPool = new Set(sets.flatMap((s) => s.questions.map((x) => x.question.slice(0, 200))));
    // Questions players answered that are no longer in the pool (retired sets, or an older quiz setting).
    const earlier = [...stats].filter(([text]) => !inPool.has(text)).map(([question, st]) => ({ question, ...st }));
    return { contest: c.name, topic: TOPICS[c.quiz.topic], difficulty: c.quiz.difficulty, sets, earlier };
  },

  // Fill a contest's question pool now (one AI call per set), so the first players don't wait.
  "POST /api/admin/pool/refill": async (_, b, ctx) => {
    limit(`pool:${ctx.user.key}`, 30, 60 * 60_000);
    const c = brandContest(b.id, ctx.brand);
    if (c.status !== "live" || !c.quiz.enabled) fail(400, "Only live contests with a quiz have a question pool");
    if (ctx.brand.locked) fail(423, "This League is locked. Unlock it in /super before writing questions.");
    await refillPool(c);
    return { sets: db.pools[c.id]?.key === poolKey(c) ? db.pools[c.id].sets.length : 0, more: Boolean(refillOf(c)) }; // not poolFor(): the contest may be gone by now
  },

  // Brand profile editor: the only brand facts the AI quiz may use.
  "POST /api/admin/brand": (_, b, ctx) => {
    const B = ctx.brand;
    const facts = (Array.isArray(b.facts) ? b.facts : String(b.facts || "").split("\n"))
      .map((f) => cleanText(String(f).trim(), 240)).filter(Boolean).slice(0, 40);
    if (facts.length < 3) fail(400, "Add at least 3 brand facts (one per line)");
    const before = briefOf(B);
    B.name = cleanText(String(b.name || "").trim(), 40) || B.name;
    B.industry = cleanText(String(b.industry || "").trim(), 100) || B.industry;
    if (Object.hasOwn(CURRENCIES, String(b.currency))) B.currency = b.currency;
    if (b.timeZone && validTz(b.timeZone)) B.timeZone = b.timeZone;
    B.market = cleanText(String(b.market || "").trim(), 40) || B.market;
    if (b.theme) B.theme = cleanTheme(b.theme);
    if (b.tagline !== undefined) B.tagline = cleanText(String(b.tagline || "").trim(), 80);
    B.facts = facts;
    const poolsCleared = clearPoolsIfChanged(B, before);
    log("brand_updated", { brandId: B.id, facts: facts.length });
    save();
    return { ok: true, poolsCleared };
  },

  // Product catalog editor: products players review/rate/buy, and the brand quiz's product facts.
  // Developers tab: API keys (shown once, stored hashed) and the winners webhook.
  "GET /api/admin/api": (_, b, ctx) => apiView(ctx.brand),
  "POST /api/admin/api/key/new": (_, b, ctx) => {
    const B = ctx.brand; refusePrivateDemo(B, "API keys"); B.api ??= { keys: [] };
    if (B.api.keys.length >= 5) fail(400, "Up to 5 keys per brand. Revoke one first.");
    const { key, k } = addApiKey(B, { test: Boolean(b.test), label: b.label });
    log("api_key_created", { brandId: B.id, keyId: k.id });
    save();
    return { key, ...apiView(B) };
  },
  "POST /api/admin/api/key/revoke": (_, b, ctx) => {
    const B = ctx.brand, before = B.api?.keys?.length || 0;
    if (B.api) B.api.keys = B.api.keys.filter((k) => k.id !== b.id);
    if ((B.api?.keys?.length || 0) === before) fail(404, "Key not found");
    log("api_key_revoked", { brandId: B.id, keyId: b.id });
    save();
    return apiView(B);
  },
  "POST /api/admin/api/webhook": (_, b, ctx) => {
    const B = ctx.brand; refusePrivateDemo(B, "webhooks"); B.api ??= { keys: [] };
    if (!String(b.url || "").trim()) { B.api.webhookUrl = ""; save(); return apiView(B); }
    B.api.webhookUrl = brandApi.checkWebhookUrl(b.url, { allowLocalHttp: !IS_PROD }) || fail(400, "Use an https:// address on the public internet");
    if (!B.api.webhookSecret || b.newSecret) B.api.webhookSecret = brandApi.newWebhookSecret();
    if (Array.isArray(b.events)) B.api.webhookEvents = b.events.filter((e) => EVENT_TYPES.includes(e));
    log("webhook_set", { brandId: B.id });
    save();
    return apiView(B);
  },
  // Websites allowed to show the embed widget, e.g. https://www.nike.com (exact origins only, up to 10). Anything else is
  // refused with a 400 saying why, never quietly cut or dropped, so the saved list is always what the admin typed.
  "POST /api/admin/api/embed": (_, b, ctx) => {
    const B = ctx.brand; B.api ??= { keys: [] };
    const list = [...new Set(String(b.origins || "").split(/[\s,]+/).filter(Boolean).map((o) => {
      if (o.length > 200) fail(400, `Not a web address: ${o.slice(0, 60)}…`);
      if (o.includes("*")) fail(400, `No wildcards: list each website on its own, like https://shop.example.com (${o})`);
      let u; try { u = new URL(o); } catch { fail(400, `Not a web address: ${o}`); }
      const local = ["localhost", "127.0.0.1"].includes(u.hostname);
      if (u.protocol !== "https:" && !(local && !IS_PROD)) fail(400, `Use https:// addresses (${o})`);
      if (u.pathname !== "/" || /[?#@]/.test(o)) fail(400, `Use the website's address only, with no path, query, # or user name: ${u.origin} instead of ${o}`);
      return u.origin;
    }))];
    if (list.length > 10) fail(400, `Up to 10 websites: you entered ${list.length}`);
    B.api.embedOrigins = list;
    log("embed_origins_set", { brandId: B.id, count: list.length });
    save();
    return apiView(B);
  },
  "POST /api/admin/api/webhook/test": async (_, b, ctx) => {
    const B = ctx.brand;
    if (!B.api?.webhookUrl) fail(400, "Save a webhook URL first");
    limit(`webhooktest:${B.id}`, 10, 10 * 60_000);
    return sendWebhook(B, "webhook.test", { message: "Test event from Credexon League" });
  },

  "POST /api/admin/product": (_, b, ctx) => {
    const B = ctx.brand;
    const name = cleanText(String(b.name || "").trim(), 60) || fail(400, "Product needs a name");
    const fields = {
      name, emoji: cleanText(b.emoji || "🛍️", 4), price: num(Number(b.price) * 100) / 100, // whole cents, like the client API's catalog (B2-11)
      category: cleanText(String(b.category || "Products").trim(), 30), details: cleanText(String(b.details || "").trim(), 400),
    };
    if (b.id) Object.assign(B.products.find((x) => x.id === b.id) || fail(404, "Product not found"), fields);
    else {
      const id = "p" + crypto.randomBytes(3).toString("hex");
      B.products.push({ id, ...fields });
      B.productStats[id] = { reviews: 0, ratings: [], purchases: 0 };
    }
    clearPools(B);
    log(b.id ? "product_updated" : "product_added", { brandId: B.id, item: name });
    save();
    return { ok: true };
  },

  "POST /api/admin/product/delete": async (_, b, ctx) => {
    const B = ctx.brand;
    const i = B.products.findIndex((x) => x.id === b.id);
    if (i < 0) fail(404, "Product not found");
    if (B.products.length <= 1) fail(400, "Keep at least one product");
    log("product_removed", { brandId: B.id, item: B.products[i].name });
    for (const review of Object.values(db.reviews)) {
      if (review.brandId === B.id && review.productId === b.id) dropReview(review.id);
    }
    delete B.productStats[B.products[i].id];
    B.products.splice(i, 1);
    clearPools(B);
    await save({ waitForWrite: true });
    return { ok: true };
  },

  "POST /api/admin/shop": (_, b, ctx) => {
    const B = ctx.brand;
    const was = b.id ? B.shop.find((x) => x.id === b.id) || fail(404, "Item not found") : null;
    const name = nameUpTo(60, b.name, "Item", was?.name);
    const fields = { name, category: cleanText(b.category || "Products", 20), emoji: cleanText(b.emoji || "🎁", 4), cost: amount(b.cost, 100, "The cost") || 1, stock: amount(b.stock, 10, "Stock"), grantsPass: Boolean(b.grantsPass) };
    if (isPilotSafe(B) && fields.grantsPass) fail(400, "Contest passes are off for this brand (pilot-safe mode)");
    fields.pool = (b.pool === undefined ? was?.pool : String(b.pool || "")) || undefined; // (not sent: a page opened before a deploy, which doesn't know code lists) gives the brand's own codes: its stock is then the free codes (stockOf)
    if (fields.pool) fields.stock = 0; // so an older release would say "Sold out", never hand out a CRX- code instead
    if (fields.pool && !poolOf(B, fields.pool)) fail(400, "That code list isn't there. Add its codes first.");
    if (fields.pool && fields.grantsPass) fail(400, "A contest pass doesn't come with a store code");
    refuseMoney(B, name);
    if (was) Object.assign(was, fields);
    else B.shop.push({ id: "s" + crypto.randomBytes(3).toString("hex"), ...fields });
    log(b.id ? "shop_item_updated" : "shop_item_added", { brandId: B.id, item: name });
    save();
    return { ok: true };
  },

  "POST /api/admin/shop/delete": (_, b, ctx) => {
    const B = ctx.brand;
    const i = B.shop.findIndex((x) => x.id === b.id);
    if (i < 0) fail(404, "Item not found");
    log("shop_item_removed", { brandId: B.id, item: B.shop[i].name });
    B.shop.splice(i, 1);
    save();
    return { ok: true };
  },

  // Mark a Rewards Shop coupon as used at the store's checkout (or back to issued if marked by mistake).
  "POST /api/admin/coupon": (_, b, ctx) => {
    const found = findCoupon(ctx.brand, b.code) || fail(404, "Coupon not found");
    if (found.k.goodie) fail(400, "This is a goodie, not a coupon: fill it in under Winners");
    const status = b.status === "issued" ? "issued" : "used";
    if (status === "issued") uncountSale(ctx.brand, found);
    found.k.status = status;
    markUser(found.u);
    found.k.usedAt = status === "used" ? Date.now() : null;
    log("coupon_" + status, { user: found.u.key, brandId: ctx.brand.id, code: found.k.code, by: "admin" });
    save();
    return { ok: true };
  },

  // Launch or edit an ad campaign. source "network": served by a partner ad network (simulated; eCPM = what the
  // network would pay per 1,000 completed views). source "own": the brand's own ad (a card built here, or an image
  // or video at an https link). Links must be https.
  "POST /api/admin/ad": (_, b, ctx) => {
    const B = ctx.brand;
    const https = (v, what) => { const x = String(v || "").trim(); if (!x) return ""; if (x.length > 2000) fail(400, `${what} can have at most 2,000 characters`); try { const u = new URL(x); if (u.protocol !== "https:") throw 0; return u.href; } catch { fail(400, `${what} must be an https:// link`); } };
    const name = cleanText(String(b.name || "").trim(), 60) || fail(400, "Campaign needs a name");
    const source = b.source === "network" ? "network" : "own";
    if (!adAllowed(B, { source })) fail(400, "Ad network campaigns are off for this brand (pilot-safe mode). Run your own ad instead.");
    const c = b.creative || {};
    const type = ["card", "image", "video"].includes(c.type) ? c.type : "card";
    const creative = {
      type, emoji: cleanText(c.emoji || "📣", 4), headline: cleanText(String(c.headline || name).trim(), 60), body: cleanText(String(c.body || "").trim(), 160),
      cta: cleanText(String(c.cta || "Learn more").trim(), 24), url: https(c.url, "The ad's link"), media: type === "card" ? "" : https(c.media, "The image or video link"),
      color: /^#[0-9a-f]{6}$/i.test(c.color || "") ? c.color : "#7c5cff",
    };
    if (type !== "card" && !creative.media) fail(400, "Add the https link of the image or video");
    const fields = { name, source, network: source === "network" ? "Demo Ad Network (simulated)" : null, seconds: Math.min(30, Math.max(5, num(b.seconds, 15))), ecpm: source === "network" ? Math.min(50, Number(b.ecpm) >= 0 ? Number(b.ecpm) : 8) : 0, creative };
    if (b.id) Object.assign(B.ads.find((a) => a.id === b.id) || fail(404, "Campaign not found"), fields);
    else B.ads.unshift({ id: "ad-" + crypto.randomBytes(4).toString("hex"), status: "active", stats: { impressions: 0, plays: 0, completions: 0, clicks: 0 }, createdAt: Date.now(), ...fields });
    log(b.id ? "ad_updated" : "ad_launched", { brandId: B.id, name });
    save();
    return { ok: true };
  },
  "POST /api/admin/ad/status": (_, b, ctx) => {
    const ad = ctx.brand.ads.find((a) => a.id === b.id) || fail(404, "Campaign not found");
    if (b.status !== "paused" && !adAllowed(ctx.brand, ad)) fail(400, "Ad network campaigns are off for this brand (pilot-safe mode)");
    ad.status = b.status === "paused" ? "paused" : "active";
    log("ad_" + ad.status, { brandId: ctx.brand.id, name: ad.name });
    save();
    return { ok: true };
  },

  "GET /api/admin/reviews": (_, b, ctx) => {
    const reviews = Object.values(db.reviews)
      .filter((r) => r.brandId === ctx.brand.id)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(({ id, productId, productName, text, createdAt, earnedPoints }) =>
        ({ id, productId, productName, text, createdAt, earnedPoints }));
    return { reviews };
  },

  "POST /api/admin/reviews/delete": async (_, b, ctx) => {
    const review = typeof b.id === "string" && Object.hasOwn(db.reviews, b.id) && db.reviews[b.id];
    if (!review || review.brandId !== ctx.brand.id) fail(404, "Review not found");
    // Removing the text never reverses points, counts or the once-per-product limit.
    dropReview(review.id);
    await save({ waitForWrite: true });
    return { ok: true };
  },

  // Every winner of this brand's ended contests, newest contest first, with what they won and how far it has got. Coins are
  // paid when the contest ends and a coupon shows whether it was used; goodies are filled in here by the brand. It lives on
  // the contest's saved winners, so contests that ended before this screen existed are listed too.
  "GET /api/admin/winners": (q, b, ctx) => {
    const B = ctx.brand;
    const winners = brandContests(B).filter((c) => c.status === "ended").sort((a, x) => (x.endedAt || 0) - (a.endedAt || 0)).flatMap((c) => (c.winners || []).map((w) => {
      const u = w.user ? db.users[w.user] : null, coupon = w.code && u?.wallets?.[B.id]?.coupons.find((k) => k.code === w.code);
      const kind = prizeKind(w);
      return { contestId: c.id, contest: c.name, endedAt: c.endedAt || null, rank: w.rank, name: winnerName(w), email: u?.email || "", place: placeName(w.place),
        coins: w.coins || 0, reward: w.note || "", kind, code: shownCode(w.code),
        status: kind === "goodie" ? goodieStatus(B, w) : kind === "coupon" ? (w.waiting ? "waiting" : coupon?.status === "used" ? "used" : "issued") : "paid",
        sentAt: kind === "goodie" ? w.sentAt || null : null, staffNote: w.staffNote || "" };
    }));
    return { winners, statuses: GOODIE_STATUSES, today: dayIn(B.timeZone) };
  },
  // Fill in a goodie's progress: { contestId, rank, status, sentAt: "YYYY-MM-DD" (optional), staffNote (optional) }. The
  // winner sees the status and date in My Coupons, never the note.
  "POST /api/admin/winners/update": (_, b, ctx) => {
    const B = ctx.brand, c = brandContest(String(b.contestId || ""), B);
    const w = (c.status === "ended" && c.winners?.find((x) => x.rank === Number(b.rank))) || fail(404, "Winner not found");
    if (prizeKind(w) !== "goodie") fail(400, "Coins and coupons fill in by themselves; only goodies are filled in here");
    const status = Object.hasOwn(GOODIE_STATUSES, String(b.status)) ? b.status : fail(400, "Pick a status from the list");
    const today = dayIn(B.timeZone), wasSent = status === "sent" || status === "delivered";
    let sentAt = b.sentAt ? String(b.sentAt) : wasSent ? w.sentAt || today : null;
    if (status === "to_send") {
      if (sentAt && sentAt !== w.sentAt) fail(400, "You filled in a date sent: set the status to Sent");
      sentAt = null;
    }
    if (sentAt && ageOn(sentAt, today) === null) fail(400, "The date sent must be a real date, today or earlier");
    Object.assign(w, { status, sentAt, staffNote: cleanText(String(b.staffNote ?? w.staffNote ?? "").trim(), 200), updatedAt: Date.now() });
    const u = w.user ? db.users[w.user] : null, coupon = w.code && u?.wallets?.[B.id]?.coupons.find((k) => k.code === w.code);
    if (coupon) { coupon.goodie = { status, sentAt }; markUser(u); }
    log("goodie_updated", { contestId: c.id, rank: w.rank, status });
    save();
    return { ok: true };
  },

  // Reports: the coins economy, every coupon with its status, and points given per Earn action per contest.
  // Worked out from what each player record keeps (wallet history, coupons) and per-contest tallies, so nothing
  // depends on how much of the activity log is in memory.
  "GET /api/admin/reports": (q, b, ctx) => {
    const B = ctx.brand, contests = brandContests(B), ids = new Set(contests.map((c) => c.id));
    const users = brandPlayers(B);
    const stats = users.map((u) => playerAtBrand(u, B).stats); // never u.stats: it counts every brand, private demos too
    const W = (u) => u.wallets[B.id];
    const kindOf = (h) => h.what === "Welcome bonus" ? "welcome" : h.what.startsWith("Prize") ? "prizes"
      : h.what.startsWith("Redeemed") ? "shop" : h.what.startsWith("Entry fee") ? "entryFees" : h.coins > 0 ? "otherIn" : "otherOut";
    const coins = { welcome: 0, prizes: 0, otherIn: 0, shop: 0, entryFees: 0, otherOut: 0, inWallets: 0 };
    const submissions = { review: 0, rating: 0, photo: 0 };
    const days = {};
    for (const u of users) {
      for (const [key, count] of Object.entries(W(u).done || {})) {
        const action = key.slice(0, key.indexOf(":"));
        if (Object.hasOwn(submissions, action)) submissions[action] += count;
      }
      coins.inWallets += W(u).coins;
      for (const h of W(u).history || []) {
        const k = kindOf(h);
        coins[k] += Math.abs(h.coins);
        const d = (days[dayIn(B.timeZone, h.t)] ??= { given: 0, spent: 0 });
        if (h.coins > 0) d.given += h.coins; else d.spent -= h.coins;
      }
    }
    const shopCost = Object.fromEntries(B.shop.map((x) => [x.name, x.cost]));
    const coupons = users.flatMap((u) => (W(u).coupons || []).filter(isCoupon).map((k) => ({
      code: shownCode(k.code), own: isOwnCode(k.code), item: k.name, cost: k.cost ?? shopCost[k.name] ?? null, t: k.t, status: k.status || "issued", usedAt: k.usedAt || null,
      player: u.name, email: u.email || "",
    }))).sort((a, b) => b.t - a.t);
    const kinds = ["quiz", "streak", ...Object.keys(ACTIONS).filter((k) => !["quiz_correct", "quiz_perfect", "streak"].includes(k))];
    const earn = contests.map((c) => ({ id: c.id, name: c.name, status: c.status, tally: c.tally || {} }));
    return {
      coins: { ...coins, given: coins.welcome + coins.prizes + coins.otherIn, spent: coins.shop + coins.entryFees + coins.otherOut },
      days: Object.entries(days).sort(([a], [b]) => (a < b ? 1 : -1)).slice(0, 14).map(([day, v]) => ({ day, ...v })),
      coupons,
      couponTotals: { issued: coupons.length, used: coupons.filter((k) => k.status === "used").length, own: coupons.filter((k) => k.own).length },
      kinds, earn,
      actions: {
        reviews: submissions.review,
        ratings: submissions.rating,
        photos: submissions.photo,
        ...Object.fromEntries(["referrals", "purchases", "quizPlays"].map((k) => [k, stats.reduce((s, x) => s + (x[k] || 0), 0)])),
        adsWatched: B.ads.reduce((s, a) => s + (a.stats?.completions || 0), 0), // the wallets' own count began only on Dec 10
        playersWithStreak: users.filter((u) => W(u).streak?.last).length,
      },
      winners: contests.filter((c) => c.status === "ended").map((c) => ({ name: c.name, endedAt: c.endedAt, winners: (c.winners || []).map(adminWinner) })),
    };
  },

  // Let the brand preview what the AI writes for a topic/difficulty before launching.
  "POST /api/admin/quiz-preview": async (_, b, ctx) => {
    limit(`preview:${ctx.user.key}`, 10, 60 * 60_000);
    const topic = Object.hasOwn(TOPICS, String(b.topic)) ? b.topic : DEFAULT_TOPIC;
    const difficulty = DIFFICULTIES.includes(b.difficulty) ? b.difficulty : "mixed";
    const questions = await generateQuiz({ brand: ctx.brand, topic, difficulty, count: Math.min(10, Math.max(3, num(b.questions, 5))), purpose: "admin_preview" })
      .catch((err) => { if (err.status >= 500 && !isStaff(ctx.user)) fail(502, "The quiz isn't ready right now. Please try again in a few minutes."); throw err; }); // our key and credit are not a brand's business
    return { questions };
  },

  // A brand admin sets their own password for the email + password sign-in (staff use the shared ADMIN_PASSWORD_HASH).
  // Only the scrypt hash is stored; the password is never logged.
  "POST /api/admin/password": (_, b, ctx) => {
    if (ctx.staff) fail(400, "Credexon staff use the shared admin password");
    const pw = String(b.password || "");
    if (pw.length < 10 || pw.length > 200) fail(400, "Use 10 to 200 characters");
    brandAdminOf(ctx.user.email).passwordHash = auth.hashPassword(pw);
    log("admin_password_set", { user: ctx.user.key });
    save();
    return { ok: true };
  },

  // Demo reset wipes everything, so it only works locally.
  "POST /api/admin/reset": async (_, b, ctx) => {
    if (IS_PROD) fail(403, "Reset is disabled on the live site");
    if (!ctx.staff) fail(403, "Only Credexon staff can reset demo data");
    await freshDb(); await countLogs(); idx = null; boardEpoch++; save(); store.checkAll(true); return { ok: true };
  },
});

const seenMax = (c) => Math.max(60, c.quiz.questions * c.quiz.maxPlays); // all of them, up to 10 x 20 (never the same question twice in a contest)
// Starts a new quiz (uses a play). Called by POST /api/quiz/start when the player has no open quiz in the contest.
// again: its first set was written from facts or settings that changed meanwhile, so it starts over, once.
async function startQuiz(u, c, ctx, again = false) {
  if (!again) limit(`quiz:user:${u.key}`, 10, 10 * 60_000);
  if (!again) limit(`quiz:ip:${ctx.ip}`, 400, 10 * 60_000); // shared Wi-Fi: per-player limit above + daily AI cap protect cost
  const j = u.joined[c.id] || fail(400, "Join this contest first");
  if (!isLive(c)) fail(400, "This contest has ended");
  if (!c.quiz.enabled) fail(400, "This contest has no quiz");
  if (j.plays >= c.quiz.maxPlays) fail(400, `No quiz plays left (max ${c.quiz.maxPlays})`);
  const avoid = (u.seen[c.id] || []).slice(-seenMax(c)); // every question this player saw in this contest
  // Fast path: a ready-made set this player hasn't seen. Otherwise write one now (and keep it for other players).
  let questions = takeFromPool(c, avoid);
  // Pool empty but a set is being written right now, for the pool or for another player: wait for it instead of starting
  // another AI call, so a crowd costs one call. If that call fails, everyone who waited for it hears so at once.
  // Waiting for questions can take a minute: meanwhile the contest may have ended, gone with its private demo, or its
  // brand may have been paused. Checked after each wait, before a play is used.
  const stillOpen = () => { if (!isLive(c) || !db.contests.includes(c)) fail(400, "This contest has ended"); refusePaused(brandOf(c)); };
  // Looked at again every few seconds, so one hanging call holds nobody up once the pool has a set. If the pool then has sets
  // but none new for this player (they have played before), one is written for them, below.
  for (let wait, waited = false; !questions && !(waited && poolFor(c).sets.length) && (wait = refillOf(c) || writing.get(c.id)); waited = true) {
    await Promise.race([wait, sleep(POOL_LOOK_MS)]);
    stillOpen();
    questions = takeFromPool(c, avoid);
  }
  const source = questions ? "pool" : "live";
  if (!questions) {
    // The pool this set is written for. If the brand's facts or catalog change while the AI writes (about 17 s), the
    // pool is cleared and a new one replaces it; a quiz setting change gives it a new key. Either way the set is from
    // old facts or settings and stays out of the new pool, as in refillPool (B3-3). This player still gets it.
    const pool = poolFor(c);
    const job = generateQuiz({ brand: brandOf(c), topic: c.quiz.topic, difficulty: c.quiz.difficulty, count: c.quiz.questions, avoid, contestId: c.id });
    writing.set(c.id, job);
    try { questions = await job; } finally { if (writing.get(c.id) === job) writing.delete(c.id); }
    const current = db.pools[c.id] === pool && pool.key === poolKey(c);
    if (isLive(c) && current) { addToPool(c, questions); save(); }
    stillOpen();
    if (!current) return again ? fail(503, "The brand's facts or the quiz settings changed twice while this quiz was being written") : startQuiz(u, c, ctx, true);
  }
  refillPool(c); // background top-up, not awaited
  // A play is used only once questions were generated successfully.
  j.plays++; u.stats.quizPlays++; touchBoard(c);
  u.seen[c.id] = [...(u.seen[c.id] || []), ...questions.map((q) => q.question)].slice(-seenMax(c));
  const qz = { id: crypto.randomUUID(), contestId: c.id, play: j.plays, questions, answers: [], startedAt: Date.now(), askedAt: Date.now() };
  (u.quizzes ??= {})[c.id] = qz;
  markUser(u);
  log("quiz_started", { user: u.key, contestId: c.id, play: j.plays, source });
  save();
  return quizView(u, c, qz);
}

// ---------- HTTP server ----------
const TYPES = { ".mp4": "video/mp4", ".json": "application/json", ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".mjs": "text/javascript; charset=utf-8", ".py": "text/x-python; charset=utf-8", ".ts": "application/typescript; charset=utf-8" };

// What a paused brand refuses (423). Reading, signing in, finishing a quiz already started and the store's coupons still work.
// Two more are refused inside their routes, by the brand they act on: a new quiz (POST /api/quiz/start, which also resumes
// an open quiz) and finishing an ad (POST /api/ads/complete, the ad's brand).
const PAUSED_BLOCKS = new Set(["POST /api/join", "POST /api/action", "POST /api/checkin", "POST /api/ads/start", "POST /api/redeem", "POST /api/games/play"]);

// Throws 429 when a key goes over its limit (see lib/ratelimit.js).
function limit(key, max, windowMs) {
  const r = hit(key, max, windowMs);
  if (!r.ok) tooMany(`Too many requests. Try again in ${r.retryAfterSec} s.`, r.retryAfterSec);
}
function tooMany(message, retryAfterSec) { const e = new HttpError(429, message); e.retryAfter = retryAfterSec; throw e; }

// Browser security headers on every response.
// frameAncestors: who may show this page in a frame. Only the embed widget (/embed/<brand>) is ever framed.
function securityHeaders(res, frameAncestors = "'none'") {
  res.setHeader("Content-Security-Policy", [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://us-assets.i.posthog.com", // inline handlers + PostHog
    "connect-src 'self' https://us.i.posthog.com https://us-assets.i.posthog.com",
    "img-src 'self' data: https:",
    "media-src 'self' https:", // brands' own video ads (https links only)
    "style-src 'self' 'unsafe-inline'",
    "worker-src 'self' blob:", // PostHog session replay
    `frame-ancestors ${frameAncestors}`, "base-uri 'self'", "form-action 'self'", "object-src 'none'",
  ].join("; "));
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (frameAncestors === "'none'") res.setHeader("X-Frame-Options", "DENY"); else res.removeHeader("X-Frame-Options");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (IS_PROD) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
}

// Build 5: compress bigger replies (pages, /api/state) when the browser accepts gzip: about 5× smaller downloads.
function send(req, res, status, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  if (buf.length > 1024 && /\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
    res.writeHead(status, { ...headers, "Content-Encoding": "gzip", Vary: "Accept-Encoding" });
    return res.end(zlib.gzipSync(buf, { level: 6 }));
  }
  res.writeHead(status, headers); res.end(buf);
}

function clientIp(req) {
  const hops = TRUST_PROXY ? String(req.headers["x-forwarded-for"] || "").split(",").map((x) => x.trim()).filter(Boolean) : [];
  return hops[Math.max(0, hops.length - TRUST_PROXY)] || req.socket.remoteAddress || "unknown"; // the entry our proxy added
}

// Who is calling: looks up the session cookie (hashed) and drops expired sessions.
function sessionUser(req, cookie = auth.SESSION_COOKIE) {
  const token = auth.parseCookies(req.headers.cookie)[cookie];
  if (!token) return {};
  const h = auth.hashToken(token);
  const s = db.sessions[h];
  if (!s || s.exp < Date.now() || !db.users[s.user]) { if (s) { dropSession(h); save(); } return {}; }
  return { user: db.users[s.user], sessionHash: h, brandScope: s.brand || null, adminOff: Boolean(s.adminOff) };
}

function readBody(req, max = 100_000) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8"); // A Hindi character or emoji can span multiple network chunks.
    let over = false;
    req.on("data", (ch) => { if (over) return; data += ch; if (data.length > max) { over = true; data = ""; reject(new HttpError(413, "Request too large")); } }); // the rest is dropped; the answer closes the connection
    req.on("end", () => {
      if (over) return;
      let b; try { b = data ? JSON.parse(data) : {}; } catch { return reject(new HttpError(400, "Invalid JSON")); }
      if (!b || typeof b !== "object" || Array.isArray(b)) return reject(new HttpError(400, "Send a JSON object, like {}")); // null made every route fail with a 500
      resolve(b);
    });
    req.on("error", () => reject(new HttpError(400, "The request was cut off"))); // the shopper's connection, not an error of ours
  });
}

// A request that can't be read (its address or Host header) is answered 400, like any other bad request.
const server = http.createServer((req, res) => handle(req, res).catch((err) => {
  const bad = err instanceof URIError || ["ERR_INVALID_URL", "ERR_INVALID_ARG_VALUE"].includes(err?.code);
  if (!bad) console.error(err);
  if (!res.headersSent) res.writeHead(bad ? 400 : 500, { "Content-Type": "text/plain" });
  res.end(bad ? "Bad request" : "Server error");
}));
let leaving = false; // Render is stopping this copy: from now on nothing may be confirmed that wouldn't be saved
async function handle(req, res) {
  securityHeaders(res);
  if (leaving && req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "2", Connection: "close" });
    return res.end(JSON.stringify({ error: "The League is restarting. Please try again in a few seconds." }));
  }
  const url = new URL(req.url, `http://${req.headers.host}`);
  // A private demo stays out of search engines, whichever address shows it (/b/, /embed/, ?brand=, API answers).
  const named = /^\/(?:b|embed)\/([a-z0-9-]+)/.exec(url.pathname)?.[1] || req.headers["x-brand"] || url.searchParams.get("brand");
  if (named && PRIVATE_DEMO_ID.test(String(named).trim())) res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  if (req.method === "GET" && url.pathname === "/api/live") {
    const ip = clientIp(req);
    try { limit(`api:ip:${ip}`, API_PER_IP_PER_MIN, 60_000); } catch { res.writeHead(429); return res.end(); }
    return openLive(req, res, ip);
  }
  if (url.pathname.startsWith("/api/")) {
    const handler = routes[`${req.method} ${url.pathname}`] || v1Routes[`${req.method} ${url.pathname}`] || superRoutes[`${req.method} ${url.pathname}`];
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    if (!handler) { res.writeHead(404); return res.end(JSON.stringify({ error: "Not found" })); }
    if (req.method !== "GET" && req.method !== "HEAD") await store.hear(); // what another copy saved, before this request changes anything
    const cookies = [];
    const ctx = { ip: clientIp(req), ...sessionUser(req), admin: sessionUser(req, auth.ADMIN_COOKIE), setCookie: (c) => cookies.push(c),
      brand: brandById(String(req.headers["x-brand"] || url.searchParams.get("brand") || "")) }; // which brand's League this page is
    // A shopper signed in from a brand's own store (client API) plays only that brand's League: on player routes the
    // store's brand always wins over X-Brand / ?brand, and contests of other brands are refused (playerContest).
    // Admin, super and client API routes choose their brand themselves (and a store session never counts as an admin).
    const playerRoute = !/^\/api\/(admin|super|v1)\//.test(url.pathname);
    if (ctx.brandScope && playerRoute) {
      if (!hasBrand(ctx.brandScope)) ctx.user = null; // the store's brand is gone: treat as signed out
      else ctx.brand = db.brands[ctx.brandScope];
    }
    try {
      limit(`api:ip:${ctx.ip}`, API_PER_IP_PER_MIN, 60_000); // general cap per connection (a class shares one)
      // A brand named in the page's link that doesn't exist: "League not found", never another brand's League (L-12).
      const asked = String(req.headers["x-brand"] || url.searchParams.get("brand") || "");
      if (asked && !hasBrand(asked) && !/^\/api\/(v1|super|auth|health)\b/.test(url.pathname)) fail(404, "League not found");
      if (req.method === "POST" || req.method === "PUT") {
        // CSRF defence: only accept JSON posted from our own pages.
        if (!String(req.headers["content-type"] || "").startsWith("application/json")) fail(415, "Send JSON");
        const origin = req.headers.origin;
        if (origin && !(URL.canParse(origin) && new URL(origin).host === req.headers.host)) fail(403, "Cross-site request blocked"); // "null" (a sandboxed frame) isn't an address
      }
      if (url.pathname.startsWith("/api/admin/")) {
        // The admin cookie wins; a player session of an admin email also works (sign-in link opened as a player),
        // until the admin clicks Sign out in /admin (adminOff, B2-4).
        if (ctx.admin.user && isAdmin(ctx.admin.user)) ctx.user = ctx.admin.user;
        else if (ctx.brandScope || ctx.adminOff) ctx.user = null; // a brand's store sign-in session never opens the admin panel
        if (!ctx.user) fail(401, "Sign in to use the admin panel");
        if (!isAdmin(ctx.user)) fail(403, "This account isn't a brand admin");
        // A brand admin works only on their own brands. Asking for another brand is refused; with no brand asked,
        // the page opens on their first brand.
        const mine = adminBrands(ctx.user);
        if (!mine.includes(ctx.brand.id)) {
          if (req.headers["x-brand"] || url.searchParams.get("brand") || !mine.length) fail(403, "You don't manage this brand");
          ctx.brand = db.brands[mine[0]];
        }
        ctx.staff = isStaff(ctx.user);
      }
      // Super admin: admin sign-in, and the email must also be in SUPER_ADMIN_EMAILS. Store-locked sessions never count.
      if (url.pathname.startsWith("/api/super/")) {
        const u = ctx.admin.user && isAdmin(ctx.admin.user) ? ctx.admin.user : ctx.brandScope || ctx.adminOff ? null : ctx.user;
        if (!u) fail(401, "Sign in at /admin first");
        if (!isSuperAdmin(u)) fail(403, "This account isn't a Credexon super admin");
        ctx.user = u;
      }
      // Client API (/api/v1/*): the brand's API key decides the brand; cookies are ignored.
      if (url.pathname.startsWith("/api/v1/")) {
        ctx.user = null; ctx.admin = {};
        const key = /^Bearer (crx_[\w-]{20,})$/.exec(String(req.headers.authorization || ""))?.[1];
        const hash = key && brandApi.hashKey(key);
        const B = hash && Object.values(db.brands).find((x) => x.api?.keys?.some((k) => auth.sameHash(k.hash, hash)));
        if (!B) fail(401, "Missing or wrong API key");
        limit(`v1:${B.id}`, 120, 60_000);
        const k = B.api.keys.find((x) => x.hash === hash);
        if (Date.now() - (k.lastUsedAt || 0) > 60_000) k.lastUsedAt = Date.now(); // saved with the next change
        ctx.brand = B; ctx.apiKey = k.id; ctx.apiTest = Boolean(k.test);
        B.api.totals ??= { couponOrders: 0, couponSales: 0, purchases: 0, purchaseValue: 0 };
      }
      const body = req.method === "POST" || req.method === "PUT" ? await readBody(req, url.pathname === "/api/admin/codes" ? 300_000 : undefined) : {}; // room for 5,000 codes of 40 characters
      if (leaving && req.method !== "GET" && req.method !== "HEAD") fail(503, "The League is restarting. Please try again in a few seconds."); // its body arrived after the last save began
      if (url.pathname.startsWith("/api/auth/")) for (const k of ["email", "token", "code", "password"]) if (body[k] && typeof body[k] === "object") fail(400, "Send text");
      if (!hasBrand(ctx.brand.id)) fail(404, "League not found"); // a private demo deleted while the request was arriving
      // After the body: a request can be held open for minutes, and one begun before a pause or a lock must not slip through.
      const route = `${req.method} ${url.pathname}`;
      if (PAUSED_BLOCKS.has(route)) refusePaused(ctx.brand);
      if (/^\/api\/(admin|v1)\//.test(url.pathname)) refuseLocked(route, ctx);
      const keepSteps = stepsFor(route, body, ctx);
      let out;
      try { out = await handler(Object.fromEntries(url.searchParams), body, ctx); } catch (err) {
        if (!err?.unsaved || !keepSteps) throw err;
        keepSteps(); // the change is made and will be stored by the next try, so it needs its line too
        console.error(err); fail(503, "This is changed, but the database hasn't confirmed it yet. We keep trying by ourselves: reload the page in a minute to check.");
      }
      keepSteps?.(out);
      if (cookies.length) res.setHeader("Set-Cookie", cookies);
      send(req, res, 200, JSON.stringify(out, hideFromStore(ctx)));
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      // Count against a brand only when the call named one (page, store sign-in or API key); otherwise "no brand".
      const named = req.headers["x-brand"] || url.searchParams.get("brand") || ctx.brandScope || url.pathname.startsWith("/api/v1/");
      countHealth(named ? ctx.brand?.id : null, status);
      if (err.retryAfter) res.setHeader("Retry-After", String(err.retryAfter));
      if (status === 413) res.setHeader("Connection", "close");
      if (cookies.length) res.setHeader("Set-Cookie", cookies);
      res.writeHead(status); res.end(JSON.stringify({ error: status === 500 ? "Server error" : err.message }));
    }
    // Routes change the signed-in caller freely (points, stats, wallet): their row is compared and saved if it changed.
    markUser(ctx.user); markUser(ctx.admin?.user);
    return;
  }
  // /b/<typo> or /embed/<typo>: a plain "League not found" page (never the default brand's League).
const NOT_FOUND_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>League not found · Credexon</title>
<body style="font-family:system-ui,sans-serif;background:#0d0f1e;color:#f1f2fb;display:grid;place-items:center;min-height:90vh;text-align:center">
<div><h1>League not found</h1><p style="color:#9599c2">There's no League at this address. Check the link, or ask the store for it.</p><p><a href="/" style="color:#ffc24b">Credexon</a></p></div>`;
// "/" is the Credexon website (Step 3b); the player app is at /play (default brand) and /b/<slug>.
// /auth/wait: the "Getting you signed in" tab the embed widget opens on Play (never framed; it holds no token).
  // Old player links with ?brand= still open the player app.
  const pages = { "/": url.searchParams.has("brand") ? "/index.html" : "/site.html", "/play": "/index.html", "/admin": "/admin.html", "/auth/verify": "/verify.html", "/auth/wait": "/wait.html", "/developers": "/developers.html", "/super": "/super.html", "/terms": "/legal.html", "/privacy": "/legal.html", "/rules": "/legal.html" };
  // Branded player pages (Step 3): /b/apple shows only Apple's League, in Apple's colors. The page reads the brand from its path.
  // Embed widget (/embed.js puts it in an iframe on the brand's site): framing allowed only for this page, by the
  // websites the brand listed in admin → Developers (any https site while the list is empty; it is read-only).
  const embed = /^\/embed\/([a-z0-9-]+)\/?$/.exec(url.pathname);
  const pageBrand = embed?.[1] || (/^\/b\/([a-z0-9-]+)\/?$/.exec(url.pathname) || [])[1];
  if (pageBrand && !hasBrand(pageBrand)) { res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" }); return res.end(NOT_FOUND_PAGE); }
  if (embed) {
    const origins = db.brands[embed[1]]?.api?.embedOrigins || [];
    securityHeaders(res, origins.length ? origins.join(" ") : IS_PROD ? "https:" : "https: http://localhost:* http://127.0.0.1:*");
  }
  const file = embed ? "/embed.html" : pages[url.pathname] || (/^\/b\/[a-z0-9-]+\/?$/.test(url.pathname) ? "/index.html" : url.pathname);
  const full = path.join(APP_DIR, path.normalize(decodeURIComponent(file)));
  if (!full.startsWith(APP_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  // Videos: answer Range requests (Safari won't play a video without them) and don't load the whole file into memory.
  if (path.extname(full) === ".mp4") {
    return fs.stat(full, (err, st) => {
      if (err) { res.writeHead(404); return res.end("Not found"); }
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
      const start = m && m[1] ? Number(m[1]) : 0, end = m && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
      if (m && (start > end || start >= st.size)) { res.writeHead(416, { "Content-Range": `bytes */${st.size}` }); return res.end(); }
      res.writeHead(m ? 206 : 200, { "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Content-Length": end - start + 1, "Cache-Control": "public, max-age=86400", ...(m ? { "Content-Range": `bytes ${start}-${end}/${st.size}` } : {}) });
      if (res.destroyed) return; // the visitor has left already
      const video = fs.createReadStream(full, { start, end });
      video.on("error", () => res.destroy());
      res.on("close", () => video.destroy()); // a visitor who leaves early: the file is closed too
      video.pipe(res);
    });
  }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    // embed.js runs on clients' sites on every page view: browsers may keep it 5 minutes (a fix still reaches everyone fast).
    const cache = url.pathname === "/embed.js" ? "public, max-age=300" : "no-cache";
    // Starter kit (/sdk/credexon.mjs, credexon.py and the TypeScript types credexon.d.ts, embed.d.ts): downloaded as files,
    // never run as a script on our pages. credexon.d.ts downloads as credexon.d.mts: for `import … from "./credexon.mjs"`
    // TypeScript looks only for credexon.d.mts (or .mts) next to it, never credexon.d.ts.
    const DOWNLOAD_AS = { "credexon.d.ts": "credexon.d.mts" };
    const download = url.pathname.startsWith("/sdk/") ? { "Content-Disposition": `attachment; filename="${DOWNLOAD_AS[path.basename(full)] || path.basename(full)}"` } : {};
    send(req, res, 200, data, { "Content-Type": TYPES[path.extname(full)] || "application/octet-stream", "Cache-Control": cache, ...download });
  });
}

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use: the app is probably already running. Open http://localhost:${PORT}\nTo run a second copy, use another port:  PORT=3001 npm start`);
    process.exit(1);
  }
  throw err;
});

// Take in the rows the other copy saved while this one started up (a deploy overlaps the two; the store has listened
// since load(), B3-4), then hear its changes from now on. Before the first auto-end and the first request.
await store.listen(takeInOtherCopy);
// Five minutes later that copy has stopped: take in the lines it wrote, for the totals and for the newest lines in memory
// (the coin ledger check, the brands' event feed, recent activity), which are kept in time order.
setTimeout(async () => {
  const more = new Set();
  await store.othersLines(LOG_KINDS, (kind, line, { counted, inMemory }) => {
    if (!counted && COUNTED.includes(kind)) addLine(totals, kind, line, brandOfLine(line));
    if (!inMemory) { db[kind].push(line); more.add(kind); }
  });
  for (const kind of more) { db[kind].sort((a, b) => a.t - b.t); db[kind].splice(0, db[kind].length - keepFor(kind)); }
}, OTHER_COPY_MS).unref();
await autoEndContests();
server.listen(PORT, HOST, () => {
  console.log(`Credexon League running (${IS_PROD ? "production" : "development"}, storage: ${store.kind}):\n  Player app:  ${APP_URL}\n  Brand admin: ${APP_URL}/admin`);
  console.log(`  Super admins: ${SUPER_ADMIN_EMAILS.size ? [...SUPER_ADMIN_EMAILS].filter((e) => ADMIN_EMAILS.has(e)).join(", ") || "none (each must also be in ADMIN_EMAILS)" : "none set (SUPER_ADMIN_EMAILS)"}`);
  console.log(`  Admins: ${ADMIN_EMAILS.size ? [...ADMIN_EMAILS].join(", ") : "none set (add ADMIN_EMAILS to .env)"} · email: ${process.env.BREVO_API_KEY ? "Brevo" : "links printed here (no BREVO_API_KEY)"}`);
  console.log(`  AI quiz model: ${MODEL} (${process.env.ANTHROPIC_API_KEY ? "API key loaded" : "NO API KEY — add ANTHROPIC_API_KEY to .env"})`);
});

// Save pending changes before Render stops or restarts the app.
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, async () => {
  if (leaving) return;
  leaving = true;
  await sleep(250); // requests already being answered finish first
  await store.close(); process.exit(0);
});
