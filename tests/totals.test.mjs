// Tests for the admin totals (lib/totals.js) and reading the whole log (lib/store.js): every stored line counts, whatever
// other brands do. Run with the rest: npm test. No server, no AI, no emails; TEST_DATABASE_URL also tries them on Postgres.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStore } from "../lib/store.js";
import { COUNTED, NOT_COUNTED, newTotals, addLine, brandTotals, contestTotals, forgetBrand, activeOn, sumOf, lastDays } from "../lib/totals.js";

const PG = process.env.TEST_DATABASE_URL || "", DAY = 86_400_000;
if (PG && !/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(PG)) throw new Error("TEST_DATABASE_URL must be a local Postgres (localhost)");
const CONTESTS = { quietquiz: "quiet", busyquiz: "busy" };
const brandOf = (l) => (l.contestId ? CONTESTS[l.contestId] : ["quiet", "busy"].includes(l.brandId) ? l.brandId : null) || null;
const plain = (T) => [[...T.contests], [...T.brands].map(([id, B]) => [id, { ...B, days: [...B.days].map(([d, x]) => [d, { ...x, active: [...x.active] }]), seen: [...B.seen] }])]; // Maps and Sets as lists, to compare

test("totals: a line counts for its contest and brand, and for nobody when it names neither or a brand that is gone", () => {
  const T = newTotals(), now = Date.now(), add = (kind, l) => addLine(T, kind, { t: now, ...l }, brandOf(l));
  add("events", { type: "joined", user: "u1", contestId: "quietquiz", t: now - 8 * DAY });
  add("events", { type: "quiz_started", user: "u1", contestId: "quietquiz", source: "pool" });
  add("events", { type: "quiz_completed", user: "u1", contestId: "quietquiz", correct: 4, total: 5 });
  add("events", { type: "quiz_completed", user: "u1", contestId: "quietquiz", correct: 1, total: 2 });
  add("events", { type: "quiz_started", user: "u0", contestId: "quietquiz", t: now - 60 * DAY });
  add("events", { type: "action", action: "review", user: "u2", brandId: "quiet" });
  for (const status of [200, 500, 0]) add("events", { type: "webhook", brandId: "quiet", status });
  add("aiUsage", { brandId: "quiet", contestId: null, ok: true, ms: 100, costUSD: 0.01 });
  add("aiUsage", { brandId: "quiet", contestId: "quietquiz", ok: false, costUSD: 0.02 });
  add("events", { type: "joined", user: "u9", contestId: "gone" }); add("events", { type: "signed_in", user: "u9" });
  const B = brandTotals(T, "quiet"), C = contestTotals(T, "quietquiz"), week = lastDays(7, now), before = lastDays(7, now - 7 * DAY);
  assert.deepEqual([B.quizzesDone, Math.round((B.scores / B.quizzesDone) * 100), C.right, C.asked, C.fromPool, B.earnActions], [2, 65, 5, 7, 1, 1]);
  assert.deepEqual([activeOn(B, week), activeOn(B, before), sumOf(B, week, "quizPlays"), sumOf(B, before, "joins"), sumOf(B, week, "hooksFailed")], [2, 1, 1, 1, 2]);
  assert.deepEqual([B.ai.calls, B.ai.ok, B.ai.costUSD, B.ai.okCostUSD, sumOf(B, week, "aiFailed")], [2, 1, 0.03, 0.01, 1]);
  assert.equal(B.lastActivity, now); assert.equal(B.seen.get("u0"), now - 60 * DAY);
  assert.deepEqual(B.recent.map((l) => l.t), B.recent.map((l) => l.t).toSorted((a, b) => a - b), "a line read later still sits at its own time");
  assert.deepEqual([...T.brands.keys()], ["quiet"]);
  forgetBrand(T, "quiet", ["quietquiz"]);
  assert.equal(brandTotals(T, "quiet").quizzesDone, 0); assert.equal(T.contests.size, 0);
});

test("totals: a player seen once, 7 days ago in the evening, counts in only one of the two 7-day numbers", () => {
  const now = Date.UTC(2026, 11, 27, 10), week = lastDays(7, now), before = lastDays(7, now - 7 * DAY);
  assert.deepEqual([week[0], week.at(-1), before[0], before.at(-1)], ["2026-12-21", "2026-12-27", "2026-12-14", "2026-12-20"]);
  assert.equal(new Set([...week, ...before]).size, 14, "no day in both");
});

for (const [name, databaseUrl] of [["file", ""], ["Postgres", PG]]) test(`totals (${name}): the same after a restart, and other brands' lines never push a brand's out`, { skip: name === "Postgres" && !PG && "needs TEST_DATABASE_URL" }, async (test) => {
  const opened = new Set(); // closed whatever happens: an open database connection would keep a failed run from ending
  test.after(async () => { for (const s of opened) await s.close().catch(() => {}); });
  const close = async (s) => { opened.delete(s); await s.close(); };
  if (databaseUrl) { const { default: pg } = await import("pg"); const c = new pg.Client({ connectionString: PG }); await c.connect(); await c.query("drop table if exists app_row, app_log, app_state"); await c.end(); }
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "credexon-totals-")), "db.json");
  const open = async () => { const s = await createStore({ file, databaseUrl }); opened.add(s); if (!(await s.load())) s.save({ users: {}, sessions: {}, reviews: {}, brands: {}, pools: {}, contests: [] }); await s.sync(); return s; };
  const count = async (s) => { const T = newTotals(); await s.eachLine(COUNTED, NOT_COUNTED, (k, l) => addLine(T, k, l, brandOf(l))); return T; };
  let s = await open(); const live = await count(s), t = Date.now();
  const log = (l, T = live) => { addLine(T, "events", l, brandOf(l)); s.append("events", l); };
  log({ t, type: "quiz_started", user: "u1", contestId: "quietquiz", source: "pool" });
  for (const correct of [true, false]) log({ t, type: "quiz_answer", user: "u1", contestId: "quietquiz", q: "Q1?", correct });
  for (let i = 0; i < 12_000; i++) log({ t, type: "quiz_started", user: "b" + (i % 40), contestId: "busyquiz", source: "pool" }); // more than one page of 10,000
  // The same player elsewhere, and lines from before brands existed: never in this brand's history.
  for (const l of [{ type: "redeemed", brandId: "busy" }, { type: "redeemed" }, { type: "checkin", day: 3 }, { type: "registered" }, { type: "joined", contestId: "gone", brandId: "quiet" }]) log({ t, user: "u1", ...l });
  log({ t: t + 1, type: "checkin", user: "u1", brandId: "quiet", day: 1 });
  await s.written();
  const mine = await s.linesOf("u1", ["quiz_started", "redeemed", "checkin", "registered", "joined"], { brandId: "quiet", contestIds: ["quietquiz"], before: t + 2 }, 60);
  assert.deepEqual(mine.map((l) => [l.type, l.t]), [["checkin", t + 1], ["quiz_started", t]], "this brand's lines only, newest first");
  assert.equal((await s.linesOf("b1", ["quiz_started"], { brandId: "busy", contestIds: ["busyquiz"], before: t + 2 }, 60)).length, 60);
  assert.deepEqual((await s.linesOf("u1", ["quiz_started", "checkin"], { brandId: "quiet", contestIds: ["quietquiz"], before: t + 1 }, 60)).map((l) => l.type), ["quiz_started"], "only lines before the time asked for");
  assert.deepEqual(await s.answersIn("quietquiz"), [{ q: "Q1?", answered: 2, right: 1 }]);
  assert.equal((await s.loadLog("events", 5000)).filter((l) => l.contestId === "quietquiz" && l.type !== "joined").length, 0, "the newest 5,000 lines hold nothing of the quiet brand");
  await close(s); s = await open();
  const T = await count(s);
  assert.deepEqual([brandTotals(T, "quiet").fromPool, brandTotals(T, "busy").fromPool, activeOn(brandTotals(T, "busy"), lastDays(1, t))], [1, 12_000, 41]);
  assert.deepEqual(plain(T), plain(live));
  if (databaseUrl) {
    // A deploy: the old copy writes a line after the new one counted, and the new one writes one too. Each counts once.
    const old = await open(); old.append("events", { t, type: "quiz_started", user: "u2", contestId: "quietquiz", source: "pool" }); await old.sync();
    log({ t, type: "quiz_started", user: "u1", contestId: "quietquiz", source: "pool" }, T); await s.sync();
    await s.othersLines(COUNTED, (k, l, { counted }) => { if (!counted) addLine(T, k, l, brandOf(l)); });
    assert.equal(brandTotals(T, "quiet").fromPool, 3); assert.equal(activeOn(brandTotals(T, "quiet"), lastDays(1, t)), 2);
  }
});
