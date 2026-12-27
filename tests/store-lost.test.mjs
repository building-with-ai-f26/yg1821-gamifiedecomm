// What the store does when its Postgres connection is lost, goes silent, or breaks just as a save is confirmed (Dec 27): the app
// keeps running, the save is tried again, and no log line (a coin movement, a quiz play) is ever written twice.
// Needs TEST_DATABASE_URL (a local throwaway Postgres); the connections go through a small relay that can misbehave.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { createStore } from "../lib/store.js";

const PG = process.env.TEST_DATABASE_URL || "";
if (PG && !/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(PG)) throw new Error("TEST_DATABASE_URL must be a local Postgres (localhost)");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, ok) => { for (let i = 0; i < 200; i++) { if (await ok()) return; await sleep(50); } assert.fail("never happened: " + what); };

test("a save survives a lost connection, also one lost while the save is confirmed, and writes each log line once", { skip: !PG && "needs TEST_DATABASE_URL" }, async (t) => {
  const { default: pg } = await import("pg"), db = new pg.Client({ connectionString: PG }), url = new URL(PG);
  await db.connect(); await db.query("drop table if exists app_row, app_log, app_state");
  // mode: "" passes everything on; "cut" drops the connection when a save begins; "confirm" lets the commit through, then drops
  // it before the answer comes back; "silent" swallows everything a save sends.
  let mode = "", hits = 0;
  const open = new Set();
  const relay = net.createServer((a) => {
    const b = net.connect(Number(url.port || 5432), url.hostname); let mute = false; open.add(a);
    for (const s of [a, b]) s.on("error", () => {}); a.on("close", () => b.destroy()); b.on("close", () => a.destroy());
    a.on("data", (d) => {
      const says = (w) => d.includes(w);
      if (mode === "cut" && says("insert into app_log")) { hits++; mode = ""; a.destroy(); return; }
      if (mode === "confirm" && says("commit")) { hits++; mode = ""; mute = true; b.write(d); setTimeout(() => a.destroy(), 200); return; }
      if (mode === "silent" && says("begin")) { hits++; mute = true; return; }
      if (!mute || says("commit")) b.write(d);
    });
    b.on("data", (d) => { if (!mute) a.write(d); });
  });
  await new Promise((r) => relay.listen(0, "127.0.0.1", r));
  const through = new URL(PG); through.hostname = "127.0.0.1"; through.port = relay.address().port;
  const s = await createStore({ databaseUrl: through.href });
  t.after(async () => { mode = ""; for (const a of open) a.destroy(); await s.close().catch(() => {}); relay.close(); await db.end(); });
  assert.equal(await s.load(), null);
  const state = { users: { u1: { key: "u1", coins: 0 } }, sessions: {}, reviews: {}, brands: {}, contests: [], pools: {}, version: 1 };
  s.attach(state);
  const spend = (n) => { state.users.u1.coins = n; s.mark("user", "u1"); s.append("ledger", { t: n, user: "u1", balance: n }); s.save(state); };
  const stored = async () => ({ lines: (await db.query("select (data->>'t')::int as t from app_log order by id")).rows.map((r) => r.t), coins: (await db.query("select data->'coins' as c from app_row where kind = 'user'")).rows[0]?.c });
  spend(1); await s.sync(); assert.deepEqual(await stored(), { lines: [1], coins: 1 });

  mode = "cut"; spend(2);
  await until("the save tried again", async () => (await stored()).coins === 2);
  assert.deepEqual([hits, s.stats.failed, (await stored()).lines, s.stats.failingSince], [1, 1, [1, 2], null]);

  mode = "confirm"; spend(3); await until("the commit's answer was lost", () => s.stats.failed === 2);
  spend(4); // a new line joins the retry of one that is already stored
  await until("saving works again", async () => (await stored()).coins === 4 && s.stats.failingSince === null);
  assert.deepEqual((await stored()).lines, [1, 2, 3, 4], "the line of the lost confirmation is there once");

  // A database that takes the save and never answers: the time since which nothing is stored is known at once (the alarm uses it).
  mode = "silent"; const from = Date.now(); spend(5);
  await until("the silent save is noticed", () => s.stats.failingSince !== null);
  assert.ok(s.stats.failingSince >= from - 1000); assert.equal(s.stats.failed, 2, "it hasn't failed yet: it is waiting");
});

// Neon's free plan closes idle connections, also the one a copy listens on. It isn't kept open by a timer (that would use up
// the plan's hours); it is opened again just before that copy changes something.
test("a copy whose listening connection was closed takes in what another copy saved before it changes anything", { skip: !PG && "needs TEST_DATABASE_URL" }, async (t) => {
  const { default: pg } = await import("pg"), db = new pg.Client({ connectionString: PG }); await db.connect(); await db.query("drop table if exists app_row, app_log, app_state");
  const fresh = () => ({ users: { u1: { key: "u1", coins: 1 } }, sessions: {}, reviews: {}, brands: { b: { id: "b", given: 0 } }, contests: [], pools: {}, version: 1 });
  const copy = async () => { const s = await createStore({ databaseUrl: PG }), state = (await s.load()) || fresh(); s.attach(state); return { s, state }; };
  const old = await copy(); let neu; t.after(async () => { await old.s.close(); await neu?.s.close(); await db.end(); });
  old.s.mark("user", "u1"); old.s.save(old.state); await old.s.sync();
  const heard = [];
  await old.s.listen((rows) => { for (const [k, id, d] of rows) { heard.push(`${k}:${id}`); if (k === "user") old.state.users[id] = d; if (k === "brand") Object.assign(old.state.brands[id], d); } });
  const listeners = async () => (await db.query("select pid from pg_stat_activity where datname = current_database() and query = 'listen crx_rows'")).rows;
  const [{ pid }] = await listeners(); await db.query("select pg_terminate_backend($1)", [pid]); await until("its connection closed", async () => !(await listeners()).length);
  neu = await copy(); neu.state.brands.b.given = 1; neu.s.save(neu.state); await neu.s.sync();
  await sleep(300); assert.deepEqual([old.state.brands.b.given, heard, (await listeners()).length], [0, [], 1], "quiet: only the other copy listens, nothing opens this one's again by itself");
  // Requests keep coming in while it catches up: whichever is let through, it already knows what the other copy saved.
  const knew = []; let busy = true; const more = (async () => { while (busy) { old.s.hear().then(() => knew.push(old.state.brands.b.given)); await new Promise(setImmediate); } })();
  await old.s.hear(); busy = false; await more; await sleep(50); assert.ok(knew.length > 3 && knew.every((n) => n === 1), `let through too early: ${knew.filter((n) => n !== 1).length} of ${knew.length}`);
  assert.deepEqual([old.state.brands.b.given, heard, (await listeners()).length], [1, ["brand:b"], 2], "only what differs is taken in");
  neu.state.users.u1.coins = 7; neu.s.mark("user", "u1"); neu.s.save(neu.state); await until("it hears the other copy again", () => old.state.users.u1.coins === 7);
});
