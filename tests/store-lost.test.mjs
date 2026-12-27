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
