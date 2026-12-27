// Storage for the app's state (contests, players, points, coins, shop) and its logs (activity, AI calls, brand events, coin ledger).
//
// Rows (Dec 2026, "scaling"): the state is kept as one row per player, session, review, brand, contest and question pool, plus
// one "meta" row for everything else (settings, admins, sign-in codes, AI totals, contest order). A save writes only the
// rows that changed, so a quiz play writes one player and one pool, not every player in the app.
// - Production (DATABASE_URL set, e.g. Neon Postgres): table `app_row` (kind, id, data jsonb). Log lines go into `app_log`.
//   Before Dec 2026 the whole state was one row of `app_state`; on first start it is split into rows (app_state is left as it was).
// - Local development (no DATABASE_URL): data/db.json holds one line per row write (newest line wins, compacted on start);
//   log lines go to data/db.json.log.jsonl. An old one-object db.json is split into rows the same way.
//
// The server keeps the whole state in memory and is the only writer. How a save knows what changed:
// - players, sessions and reviews: the server marks them (store.mark("user", key)). Only marked rows are compared and written.
// - brands, contests, pools and meta: compared on every save (their number grows with brands, not with players).
// - "Compared" = a SHA-1 of the row's JSON against the last one written; an unchanged row is never sent.
// - A full check (store.checkAll()) compares every row: once after start-up, after a reset, every 10 minutes in production,
//   and on every save when STORE_VERIFY=1 (the tests). A changed player, session or review that was never marked is counted in
//   `unmarked`, logged and saved anyway.
// Saves are batched (at most every 250 ms) and run one after another, so a burst of actions makes one write.
// Text the database can't store (Dec 24, B3-1): Postgres refuses a NUL character and half of a 2-part character anywhere
// in a row, and one refused row used to make every save fail. The server cleans text as it comes in (lib/text.js); as a
// safety net, rowJson() cleans any such text that still reaches a row or log line, and if the database still refuses a
// row, the save is retried one row at a time and only the refused row is set aside (stats.setAside, /api/health).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { cleanText, isCleanText } from "./text.js";

// track: brand-facing events (client API events feed and webhooks), see server.js track().
// ledger (Dec 10): one line per coin change in a wallet, with the balance after it (see moveCoins in server.js).
// steps (Dec 27): who changed what at a brand, for /super only (see keepStep in server.js).
const LOG_KINDS = ["events", "aiUsage", "track", "ledger", "steps"];
// Row kinds kept as maps in the state: kind -> state key.
const MAPS = { user: "users", session: "sessions", review: "reviews", brand: "brands", pool: "pools" };
const MARKED = ["user", "session", "review"]; // only these need store.mark(), the rest are compared on every save
const KINDS = [...Object.keys(MAPS), "contest", "meta"];
const SKIP = new Set([...Object.values(MAPS), "contests", ...LOG_KINDS]);

const sha = (s) => crypto.createHash("sha1").update(s).digest("base64");
// A row's or log line's JSON, as the database will store it. JSON.stringify writes a NUL as \u0000 and half of a
// 2-part character as \ud8xx-\udfxx; only when one of those shows up (rare) is the JSON written again with every text,
// values and field names alike, cleaned. The server's own copy in memory isn't changed. Most JSON has no "\u" at all, so
// the check costs about 3% of JSON.stringify (JSON.stringify always writes these escapes in lower case).
const UNSAFE = /\\u(?:0000|d[89a-f][0-9a-f]{2})/;
const cleanJson = (key, v) => {
  if (typeof v === "string") return cleanText(v);
  if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).some((k) => !isCleanText(k)))
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [cleanText(k), x]));
  return v;
};
function rowJson(v) {
  const json = JSON.stringify(v);
  return json !== undefined && json.includes("\\u") && UNSAFE.test(json) ? JSON.stringify(v, cleanJson) : json;
}
// The database refused the data itself (Postgres error class 22, e.g. text it can't store), not "the database is down".
const isDataError = (err) => /^22/.test(String(err?.code || ""));

// ---- State <-> rows ----
function* rowsOf(db) {
  for (const [kind, key] of Object.entries(MAPS)) for (const [id, v] of Object.entries(db[key] || {})) yield [kind, id, v];
  for (const c of db.contests || []) yield ["contest", c.id, c];
  yield ["meta", "state", metaOf(db)];
}
function metaOf(db) {
  const state = {};
  for (const [k, v] of Object.entries(db)) if (!SKIP.has(k)) state[k] = v;
  return { state, contestOrder: (db.contests || []).map((c) => c.id) };
}
// rows: iterable of [kind, id, data]. Returns the state the server works with (logs are loaded separately).
function assemble(rows) {
  const db = Object.fromEntries(Object.values(MAPS).map((k) => [k, {}]));
  const contests = new Map();
  let meta = { state: {}, contestOrder: [] };
  for (const [kind, id, data] of rows) {
    if (kind === "meta") meta = data;
    else if (kind === "contest") contests.set(id, data);
    else if (MAPS[kind]) db[MAPS[kind]][id] = data;
  }
  const order = meta.contestOrder.filter((id) => contests.has(id));
  for (const id of contests.keys()) if (!order.includes(id)) order.push(id);
  return { ...meta.state, ...db, contests: order.map((id) => contests.get(id)) };
}
// What was last written, per kind: id -> SHA-1 of its JSON.
function hashesOf(db) {
  const written = Object.fromEntries(KINDS.map((k) => [k, new Map()]));
  for (const [kind, id, v] of rowsOf(db)) written[kind].set(id, sha(rowJson(v)));
  return written;
}

export async function createStore({ file, databaseUrl, verify = false }) {
  return databaseUrl ? pgStore(databaseUrl, verify) : fileStore(file, verify);
}

// Shared part: change tracking, batching and the comparison. `write(changes, lines)` stores them (one transaction in
// Postgres); changes = [[kind, id, json | null (deleted)], ...]. Exported for the tests only.
export function rowStore(write, verify) {
  let db = null, written = Object.fromEntries(KINDS.map((k) => [k, new Map()]));
  let marks = Object.fromEntries(MARKED.map((k) => [k, new Set()]));
  let stateDirty = false, full = false, lines = [], timer = null, writing = Promise.resolve();
  // Requests that must confirm persistence share the next batch instead of forcing a write per request.
  let receipt = null, writingMarks = null;
  // failed: saves that failed (all retried, except what was set aside); setAside: rows or log lines the database refused.
  // failingSince: since when changes are waiting to be stored (a save is on its way, or failed); null once all are.
  const stats = { saves: 0, rowsWritten: 0, bytesWritten: 0, lastMs: 0, maxMs: 0, unmarked: 0, failed: 0, setAside: 0, failingSince: null };

  // Works out the changed rows. Runs inside the save chain, so it always compares with what was really written.
  function collect() {
    const out = [], seen = Object.fromEntries(KINDS.map((k) => [k, new Set()]));
    const consider = (kind, id, v, marked) => {
      seen[kind].add(id);
      const was = written[kind].get(id);
      if (v === undefined) { if (was !== undefined) out.push([kind, id, null, null]); return; }
      const json = rowJson(v), h = sha(json);
      if (h === was) return;
      if (!marked && full !== "expected") { stats.unmarked++; if (stats.unmarked <= 20) console.error(`[store] unmarked change: ${kind} ${id} (saved anyway)`); }
      out.push([kind, id, json, h]);
    };
    const checkAll = full || verify;
    for (const kind of MARKED) {
      const m = db[MAPS[kind]] || {};
      for (const id of marks[kind]) consider(kind, id, m[id], true);
      if (checkAll) {
        for (const [id, v] of Object.entries(m)) if (!marks[kind].has(id)) consider(kind, id, v, false);
        for (const id of written[kind].keys()) if (!(id in m) && !marks[kind].has(id)) consider(kind, id, undefined, false);
      }
    }
    if (stateDirty || checkAll) {
      for (const kind of ["brand", "pool"]) {
        const m = db[MAPS[kind]] || {};
        for (const [id, v] of Object.entries(m)) consider(kind, id, v, true);
        for (const id of written[kind].keys()) if (!seen[kind].has(id)) consider(kind, id, undefined, true);
      }
      for (const c of db.contests || []) consider("contest", c.id, c, true);
      for (const id of written.contest.keys()) if (!seen.contest.has(id)) consider("contest", id, undefined, true);
      consider("meta", "state", metaOf(db), true);
    }
    const retry = { marks, stateDirty: stateDirty || full };
    marks = Object.fromEntries(MARKED.map((k) => [k, new Set()]));
    stateDirty = false; full = false;
    return { out, retry };
  }

  const rowNow = (kind, id) => kind === "meta" ? metaOf(db) : kind === "contest" ? db.contests.find((c) => c.id === id) : db[MAPS[kind]]?.[id];

  const flush = () => {
    timer = null;
    const batch = receipt;
    receipt = null;
    writing = writing.then(async () => {
      if (!db) return;
      const t0 = performance.now();
      const { out, retry } = collect();
      const rows = lines; lines = [];
      if (!out.length && !rows.length) { stats.failingSince = null; return; }
      writingMarks = retry.marks;
      stats.failingSince ??= Date.now(); // set before writing, so a database that never answers is noticed too
      let again = null; // what wasn't stored: { out, rows, err }, tried again with the next save
      try {
        await write(out.map(([k, id, json]) => [k, id, json]), rows);
      } catch (err) {
        stats.failed++;
        console.error("[store] save failed:", err.message);
        // Refused data: one row or log line must not hold back every other save, so write them one at a time.
        again = isDataError(err) ? await oneByOne(out, rows) : { out, rows, err };
      } finally {
        writingMarks = null;
      }
      stats.failingSince = again ? stats.failingSince ?? Date.now() : null;
      if (again) {
        // Put the rows and lines that weren't stored back, so the next save tries them again.
        for (const [kind, id] of again.out) { if (MARKED.includes(kind)) marks[kind].add(id); else stateDirty = true; }
        lines = [...again.rows, ...lines];
        later();
        if (again.out.length === out.length && again.rows.length === rows.length) return again.err; // nothing stored
      }
      const stored = again ? out.filter((c) => !again.out.includes(c)) : out;
      for (const [kind, id, json, h] of stored) { if (json === null) written[kind].delete(id); else written[kind].set(id, h); }
      const ms = performance.now() - t0;
      stats.saves++; stats.rowsWritten += stored.length; stats.lastMs = ms; stats.maxMs = Math.max(stats.maxMs, ms);
      stats.bytesWritten += stored.reduce((n, [, , json]) => n + (json?.length || 0), 0);
      if (process.env.STORE_LOG) console.log(`[store] saved ${stored.length} rows, ${rows.length} log lines in ${ms.toFixed(1)} ms`);
      return again?.err; // allow retries on the same write chain, but don't acknowledge a batch that wasn't all stored
    });
    if (batch) writing.then((err) => err ? batch.reject(err) : batch.resolve(), batch.reject);
    return writing;
  };
  function later() { timer ??= setTimeout(flush, verify ? 50 : 250); }
  // After the database refused a batch's data: each row and log line on its own. One the database refuses is set aside:
  // logged by kind and id (never its data), counted in stats.setAside, and not tried again until it changes (it counts
  // as written). If the database stops answering meanwhile, the rest is put back for the next save.
  // Returns what wasn't stored ({ out, rows, err }), or null.
  async function oneByOne(out, rows) {
    const again = { out: [], rows: [], err: null };
    const one = async (changes, logLines, what) => {
      if (again.err) return false;
      try { await write(changes, logLines); return true; } catch (err) {
        if (!isDataError(err)) { again.err = err; return false; }
        stats.setAside++;
        console.error(`[store] set aside ${what}: the database refused it (${err.message})`);
        return true;
      }
    };
    for (const c of out) if (!(await one([[c[0], c[1], c[2]]], [], `${c[0]} row ${JSON.stringify(c[1])}`))) again.out.push(c);
    for (const line of rows) if (!(await one([], [line], `one ${line[0]} log line`))) again.rows.push(line);
    return again.out.length || again.rows.length ? again : null;
  }

  return {
    stats,
    // The state the store saves from now on (the server's db object; replaced after a reset).
    attach(state, alreadyWritten) { db = state; if (alreadyWritten) written = alreadyWritten; },
    save(state, { waitForWrite = false } = {}) {
      if (state) db = state;
      stateDirty = true;
      later();
      if (waitForWrite) return (receipt ??= Promise.withResolvers()).promise;
    },
    mark(kind, id) { marks[kind].add(id); later(); },
    // expected = true after start-up migrations or a reset: changes there are expected, not counted as unmarked.
    checkAll(expected = false) { if (full !== true) full = expected ? "expected" : true; later(); },
    append(kind, row) { lines.push([kind, row]); later(); },
    // Another copy changed these rows (Postgres NOTIFY). A row this copy has changed and not saved yet keeps this copy's
    // version (it is written next); after the server has taken the others in, they count as written.
    pending(kind, id) {
      // collect() already moved these marks out of the queue while the transaction is in progress.
      if (MARKED.includes(kind) && !marks[kind].has(id) && !writingMarks?.[kind].has(id)) return false;
      const v = rowNow(kind, id);
      return (v === undefined ? undefined : sha(rowJson(v))) !== written[kind].get(id);
    },
    // The row as it is here, as it would be stored; and what was last written for it.
    now(kind, id) { const v = rowNow(kind, id); return v === undefined ? null : JSON.parse(rowJson(v)); },
    hash(kind, id) { return written[kind].get(id); },
    rehash(kind, id) {
      const v = rowNow(kind, id);
      if (v === undefined) written[kind].delete(id); else written[kind].set(id, sha(rowJson(v)));
    },
    // Save now and wait for it (used at start-up, before the server takes requests).
    async sync() { clearTimeout(timer); await flush(); },
    // Waits until everything so far is stored: the next batch if one is due (at most 250 ms), else the one being written.
    written() { return timer ? (receipt ??= Promise.withResolvers()).promise : writing; },
    async close() { clearTimeout(timer); await flush(); await writing; },
  };
}

// Log lines still inside an old one-object state are handed to the server, which moves them to the log (loadLogs).
function withLogs(db, old) {
  for (const k of LOG_KINDS) if (Array.isArray(old[k]) && old[k].length) db[k] = old[k];
  return db;
}

// ---------- Postgres ----------
async function pgStore(databaseUrl, verify) {
  const { default: pg } = await import("pg");
  // Time limits: a connection that goes silent is given up and the save tried again on a new one. Without them nothing
  // would be saved any more and nobody would be told.
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 3, keepAlive: true, connectionTimeoutMillis: 20_000, query_timeout: 30_000 });
  // Lookups made for a page (linesOf, answersIn) have their own connections, so a crowd opening their profile can't
  // hold up a save.
  const reads = new pg.Pool({ connectionString: databaseUrl, max: 2, keepAlive: true, connectionTimeoutMillis: 5000, query_timeout: 5000 });
  for (const p of [pool, reads]) p.on("error", (err) => console.error("[store] idle connection lost:", err.message)); // without this, one lost connection stops the app
  const startUp = (text, values) => pool.query({ text, values, query_timeout: 10 * 60_000 }); // reading everything or building an index may take long
  await pool.query("create table if not exists app_row (kind text not null, id text not null, data jsonb not null, updated_at timestamptz not null default now(), primary key (kind, id))");
  await pool.query("create table if not exists app_log (id bigserial primary key, kind text not null, data jsonb not null, created_at timestamptz not null default now())");
  await startUp("create index if not exists app_log_kind_id on app_log (kind, id)");
  // One player's own activity lines (linesOf) and one contest's quiz answers (answersIn), without reading the whole log.
  await startUp("create index if not exists app_log_user on app_log ((data->>'user'), id) where kind = 'events'");
  await startUp("create index if not exists app_log_answers on app_log ((data->>'contestId')) where kind = 'events' and data->>'type' = 'quiz_answer'");
  const instance = crypto.randomBytes(6).toString("hex");
  // eachLine() reads the log up to line `readTo`, loadLog() each kind up to `loadedTo[kind]`; ownLines = ids this copy has
  // written. othersLines() then knows which later lines another copy wrote (a deploy overlaps two), and stops collecting ids.
  let readTo = 0, ownLines = new Set();
  const loadedTo = {};
  const CHUNK = 500; // rows per statement (3 parameters each; Postgres allows 65,535)

  // A connection lost during "commit" leaves open whether the database stored that save. The next save asks first: rows
  // can be written twice, log lines (coins, plays) can't. unsure = { tx: its transaction id, lines }; done = lines
  // found to be stored after all, passed over until the save that brings them again succeeds.
  let unsure = null;
  const done = new Set();
  const core = rowStore(async (changes, lines) => {
    if (unsure) {
      const was = (await pool.query("select pg_xact_status($1::xid8) as status", [unsure.tx])).rows[0].status;
      if (was === "in progress") throw new Error("the last save is still being written");
      if (was === "committed") for (const l of unsure.lines) done.add(l);
      unsure = null;
    }
    const passed = lines.filter((l) => done.has(l));
    lines = lines.filter((l) => !done.has(l));
    const client = await pool.connect();
    let tx = null, committing = false, lost = null;
    const onLost = (err) => { lost = err; }; // without a listener, a connection lost during a save stops the app
    client.on("error", onLost);
    try {
      tx = (await client.query("begin; select pg_current_xact_id()::text as id"))[1].rows[0].id;
      for (let i = 0; i < lines.length; i += CHUNK) {
        const part = lines.slice(i, i + CHUNK);
        const values = part.map((_, j) => `($${j * 2 + 1}, $${j * 2 + 2}::jsonb)`).join(",");
        const added = await client.query(`insert into app_log (kind, data) values ${values} returning id`, part.flatMap(([k, r]) => [k, rowJson(r)]));
        if (ownLines) for (const x of added.rows) ownLines.add(x.id); // before the commit, so no line of ours is ever seen without it
      }
      const ups = changes.filter((c) => c[2] !== null), dels = changes.filter((c) => c[2] === null);
      for (let i = 0; i < ups.length; i += CHUNK) {
        const part = ups.slice(i, i + CHUNK);
        const values = part.map((_, j) => `($${j * 3 + 1}, $${j * 3 + 2}, $${j * 3 + 3}::jsonb, now())`).join(",");
        await client.query(`insert into app_row (kind, id, data, updated_at) values ${values} on conflict (kind, id) do update set data = excluded.data, updated_at = now()`, part.flat());
      }
      for (const kind of new Set(dels.map((d) => d[0])))
        await client.query("delete from app_row where kind = $1 and id = any($2::text[])", [kind, dels.filter((d) => d[0] === kind).map((d) => d[1])]);
      // Tell other running copies (a deploy overlaps old and new for a minute) which rows changed. Sent on commit.
      for (const msg of notices(instance, changes)) await client.query("select pg_notify('crx_rows', $1)", [msg]);
      committing = true;
      await client.query("commit");
      for (const l of passed) done.delete(l);
    } catch (err) {
      if (isDataError(err)) await client.query("rollback").catch((e) => { lost = e; });
      else {
        lost = err; // closed below, which also undoes whatever it had not committed
        if (committing) unsure = { tx, lines };
      }
      throw err;
    } finally {
      client.off("error", onLost);
      client.release(lost ?? undefined);
    }
  }, verify);

  // Other copies' changes (Postgres NOTIFY, see listen below). Listening starts before the first read of app_row
  // (Dec 24, B3-4): a row another copy saves while this copy starts up (reading every row, migrations, the first save)
  // is either in that read or announced afterwards. Notices that come before the server is ready wait in `early`.
  // The connection is closed whenever Neon goes to sleep (5 minutes without a query) or restarts. Not opened again on a timer:
  // that would keep Neon awake day and night and use up the free plan's hours. hear() opens it again just before this copy
  // changes something, which wakes the database anyway.
  let listener = null, onRows = null, early = [], deafSince = null, hearing = null, notBefore = 0;
  async function startListening() {
    if (listener || Date.now() < notBefore) return;
    const c = new pg.Client({ connectionString: databaseUrl.replace("-pooler.", "."), connectionTimeoutMillis: 5000, query_timeout: 5000, keepAlive: true, keepAliveInitialDelayMillis: 60_000 });
    const lost = (why) => { if (listener !== c) return; listener = null; deafSince ??= Date.now(); console.error("[store] listen connection lost:", why); };
    c.on("error", (err) => lost(err.message)); c.on("end", () => lost("closed"));
    try {
      // Time limits (Dec 26 test on a copy of the live data): start-up waits for this connection, so a direct host that
      // accepts but never answers must not stall the boot. After 5 s the copy goes on without other copies' changes,
      // as before B3-4.
      c.on("notification", (n) => {
        let msg; try { msg = JSON.parse(n.payload); } catch { return; }
        if (msg.from === instance || !msg.rows?.length) return;
        if (onRows) takeIn(msg.rows); else early.push(...msg.rows);
      });
      await c.connect();
      await c.query("listen crx_rows");
      listener = c;
    } catch (err) {
      deafSince ??= Date.now(); notBefore = Date.now() + 30_000; // a database that is down must not slow every request
      console.error("[store] couldn't listen for other copies' changes:", err.message);
      c.end().catch(() => {});
    }
  }
  // Listens again and takes in the rows saved since the connection was lost (3 minutes more, for one lost silently).
  async function hearAgain() {
    await startListening();
    if (!listener) return;
    const since = (deafSince ?? Date.now()) - 3 * 60_000;
    try {
      const r = await reads.query("select kind, id from app_row where updated_at > to_timestamp($1)", [since / 1000]); // reads: a slow database may hold a request for 5 s, not 20
      if (r.rows.length) await takeIn(r.rows.map((x) => [x.kind, x.id]), reads);
      if (listener) deafSince = null; // lost again meanwhile: the next try starts from the same moment
    } catch (err) { console.error("[store] couldn't read what other copies saved:", err.message); const c = listener; listener = null; notBefore = Date.now() + 30_000; c?.end().catch(() => {}); }
  }
  // Reads the announced rows and hands the server the ones this copy hasn't changed itself.
  async function takeIn(rows, from = pool) {
    try {
      if (process.env.STORE_LOG) console.log("[store] notice", JSON.stringify(rows), "pending:", JSON.stringify(rows.filter(([k, id]) => core.pending(k, id))));
      const was = new Map(rows.map(([k, id]) => [`${k}:${id}`, core.hash(k, id)])); // a row this copy saves meanwhile is newer than the one read here
      const r = await from.query("select kind, id, data from app_row where (kind, id) in (select * from unnest($1::text[], $2::text[]))", [rows.map((x) => x[0]), rows.map((x) => x[1])]);
      const found = new Map(r.rows.map((x) => [`${x.kind}:${x.id}`, x.data]));
      const fresh = rows.filter(([k, id]) => !core.pending(k, id) && core.hash(k, id) === was.get(`${k}:${id}`)).map(([k, id]) => [k, id, found.get(`${k}:${id}`) ?? null])
        .filter(([k, id, data]) => !isDeepStrictEqual(core.now(k, id), data)); // the same as here (this copy's own save, after hearAgain)
      if (!fresh.length) return;
      onRows(fresh);
      for (const [k, id] of fresh) core.rehash(k, id);
    } catch (err) {
      if (from === reads) throw err; // hearAgain tries again later
      console.error("[store] couldn't take in another copy's changes:", err.message);
    }
  }
  return {
    kind: "postgres",
    stats: core.stats,
    async load() {
      await startListening();
      const r = await startUp("select kind, id, data from app_row");
      if (r.rows.length) return finish(assemble(r.rows.map((x) => [x.kind, x.id, x.data])));
      // First start on rows: split the old one-row state (app_state) and write it as rows in one transaction.
      const old = await pool.query("select to_regclass('app_state') is not null as has").then((x) => x.rows[0].has
        ? pool.query("select data from app_state where id = 1").then((y) => y.rows[0]?.data ?? null) : null);
      if (!old) return null;
      const changes = [...rowsOf(old)].map(([k, id, v]) => [k, id, rowJson(v)]);
      const client = await pool.connect();
      try {
        await client.query("begin");
        for (let i = 0; i < changes.length; i += CHUNK) {
          const part = changes.slice(i, i + CHUNK);
          await client.query(`insert into app_row (kind, id, data) values ${part.map((_, j) => `($${j * 3 + 1}, $${j * 3 + 2}, $${j * 3 + 3}::jsonb)`).join(",")}`, part.flat());
        }
        await client.query("commit");
      } catch (err) { await client.query("rollback").catch(() => {}); throw err; } finally { client.release(); }
      console.log(`[store] moved the one-row state (app_state) into ${changes.length} rows of app_row; app_state is left as it was`);
      const r2 = await startUp("select kind, id, data from app_row");
      return finish(withLogs(assemble(r2.rows.map((x) => [x.kind, x.id, x.data])), old));
      function finish(db) { core.attach(db, hashesOf(db)); return db; }
    },
    // The newest `limit` lines of one log, oldest first.
    async loadLog(kind, limit) {
      loadedTo[kind] = (await pool.query("select coalesce(max(id), 0) as id from app_log")).rows[0].id;
      const r = await startUp("select data from (select id, data from app_log where kind = $1 and id <= $3 order by id desc limit $2) t order by id", [kind, limit, loadedTo[kind]]);
      return r.rows.map((x) => x.data);
    },
    // Every stored line of these logs, oldest first, except the types in `skip`: onLine(kind, line). Read 10,000 at a time.
    async eachLine(kinds, skip, onLine) {
      readTo = (await pool.query("select coalesce(max(id), 0) as id from app_log")).rows[0].id;
      for (const kind of kinds) for (let after = 0, more = true; more;) {
        const r = await startUp("select id, data from app_log where kind = $1 and id > $2 and id <= $3 and coalesce(data->>'type', '') <> all($4) order by id limit 10000", [kind, after, readTo, skip]);
        for (const x of r.rows) onLine(kind, x.data);
        more = r.rows.length === 10_000;
        after = r.rows.at(-1)?.id;
      }
    },
    // The lines another copy of the app wrote while this one started and until it stopped. Asked once, when it has stopped.
    // onLine(kind, line, { counted, inMemory }): whether eachLine() or loadLog() had already read that line.
    async othersLines(kinds, onLine) {
      try {
        const from = Math.min(Number(readTo), ...kinds.map((k) => Number(loadedTo[k] ?? 0)));
        const r = await pool.query("select id, kind, data from app_log where id > $1 and kind = any($2) order by id", [from, kinds]);
        for (const x of r.rows) if (!ownLines?.has(x.id)) onLine(x.kind, x.data, { counted: Number(x.id) <= Number(readTo), inMemory: Number(x.id) <= Number(loadedTo[x.kind] ?? 0) });
      } finally { ownLines = null; }
    },
    // One player's newest activity lines of these types at one brand, before a time, newest first: lines of its contests, or naming it.
    // A line that names neither is left out: it could tell one brand what the player did at another.
    async linesOf(user, types, { brandId, contestIds, before }, limit) {
      const r = await reads.query("select data from app_log where kind = 'events' and data->>'user' = $1 and data->>'type' = any($2) and (data->>'t')::bigint < $6 and case when coalesce(data->>'contestId', '') <> '' then data->>'contestId' = any($3) else data->>'brandId' = $4 end order by id desc limit $5", [user, types, contestIds, brandId, limit, before]);
      return r.rows.map((x) => x.data);
    },
    // How each quiz question of a contest was answered, in the order they were first asked: [{ q, answered, right }].
    async answersIn(contestId) {
      const r = await reads.query("select data->>'q' as q, count(*)::int as answered, count(*) filter (where data->>'correct' = 'true')::int as right from app_log where kind = 'events' and data->>'type' = 'quiz_answer' and data->>'contestId' = $1 and data->>'q' <> '' group by 1 order by min(id)", [contestId]);
      return r.rows;
    },
    attach: core.attach, save: core.save, mark: core.mark, checkAll: core.checkAll, append: core.append, sync: core.sync, written: core.written,
    // Rows another running copy changed: onChange([[kind, id, data | null], ...]) is called with the fresh rows.
    // Rows announced since load() are taken in first; await it before going live. Needs a direct connection: Neon's
    // pooled host ("-pooler") doesn't pass LISTEN on, so it is taken off here.
    async listen(onChange) {
      await startListening();
      onRows = onChange;
      const seen = new Set(), rows = early.filter(([k, id]) => !seen.has(`${k}:${id}`) && seen.add(`${k}:${id}`));
      early = [];
      if (rows.length) await takeIn(rows);
    },
    // Before anything that changes data: make sure this copy knows what another one saved. Nothing to do while it is listening.
    // Every request waits until the catch-up is finished, not only until the connection is back: one that went ahead in between
    // could end a contest a second time (review of Dec 27). now: also right after a failed try, for paying a contest that is due.
    // Answers whether this copy now knows what the others saved.
    async hear(now = false) { if (!onRows || (listener && !hearing)) return true; if (now) notBefore = 0; await (hearing ??= hearAgain().finally(() => { hearing = null; })); return Boolean(listener); },
    async close() { await core.close(); const c = listener; listener = null; await c?.end().catch(() => {}); await Promise.all([pool.end(), reads.end()]); },
  };
}
// pg_notify payloads must stay under 8,000 bytes: split the changed row ids into several messages.
function notices(instance, changes) {
  const out = [];
  let rows = [], size = 0;
  for (const [k, id] of changes) {
    const len = k.length + id.length + 8;
    if (size + len > 7000 && rows.length) { out.push(JSON.stringify({ from: instance, rows })); rows = []; size = 0; }
    rows.push([k, id]); size += len;
  }
  if (rows.length) out.push(JSON.stringify({ from: instance, rows }));
  return out;
}

// ---------- Local file ----------
// data/db.json: one line per row write, {"k": kind, "i": id, "d": data} (d: null = deleted). The newest line for a row wins.
// Compacted (one line per row) on start and when the file holds three times more lines than rows.
// Also reads the old format (one JSON object holding the whole state) so tests and older copies can hand one in.
export function readFileDb(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return null; }
  if (!text.trim()) return null;
  try { const whole = JSON.parse(text); if (whole && !("k" in whole)) return whole; } catch { /* row lines */ }
  return assemble(foldLines(text).values());
}
function foldLines(text) {
  const rows = new Map();
  for (const line of text.split("\n")) {
    if (!line) continue;
    let x; try { x = JSON.parse(line); } catch { continue; } // a half-written last line
    const key = x.k + ":" + x.i;
    if (x.d === null) rows.delete(key); else rows.set(key, [x.k, x.i, x.d]);
  }
  return rows;
}
function writeRowsFile(file, rows) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, [...rows].map(([k, i, d]) => JSON.stringify({ k, i, d }) + "\n").join(""));
  fs.renameSync(tmp, file);
}

function fileStore(file, verify) {
  const logFile = file + ".log.jsonl";
  let lineCount = 0, rowCount = 0;
  // Every line of the log file, read once when first asked for and then kept up to date by each write (a local copy is small).
  let all = null;
  const logLines = () => {
    if (all) return all;
    all = [];
    let text = "";
    try { text = fs.readFileSync(logFile, "utf8"); } catch { return all; }
    for (const line of text.split("\n")) if (line) try { all.push(JSON.parse(line)); } catch { /* skip a half-written line */ }
    return all;
  };
  const core = rowStore((changes, lines) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (lines.length) fs.appendFileSync(logFile, lines.map(([kind, data]) => rowJson({ kind, data }) + "\n").join(""));
    if (all) for (const [kind, data] of lines) all.push({ kind, data });
    if (changes.length) {
      fs.appendFileSync(file, changes.map(([k, i, json]) => `{"k":${JSON.stringify(k)},"i":${JSON.stringify(i)},"d":${json ?? "null"}}\n`).join(""));
      lineCount += changes.length;
      rowCount += changes.filter((c) => c[2] !== null).length; // rough: grows with new rows, corrected at compaction
      if (lineCount > Math.max(20_000, rowCount * 3)) compact();
    }
  }, verify);
  function compact() {
    const rows = foldLines(fs.readFileSync(file, "utf8"));
    writeRowsFile(file, rows.values());
    lineCount = rowCount = rows.size;
  }
  return {
    kind: "file",
    stats: core.stats,
    async load() {
      let text;
      try { text = fs.readFileSync(file, "utf8"); } catch { return null; }
      if (!text.trim()) return null;
      let db = null;
      try { const whole = JSON.parse(text); if (whole && !("k" in whole)) db = whole; } catch { /* row lines */ }
      if (db) {
        // Old format (one object): keep a copy, then store it as rows. Log arrays inside it move to the log file (server loadLogs).
        fs.copyFileSync(file, file + ".before-rows");
        writeRowsFile(file, [...rowsOf(db)]);
        text = fs.readFileSync(file, "utf8");
        console.log(`[store] split ${path.basename(file)} into rows (old copy kept as ${path.basename(file)}.before-rows)`);
      }
      const rows = foldLines(text);
      writeRowsFile(file, rows.values()); // compact on start
      lineCount = rowCount = rows.size;
      const old = db;
      db = assemble(rows.values());
      core.attach(db, hashesOf(db));
      return old ? withLogs(db, old) : db;
    },
    async loadLog(kind, limit) { return logLines().filter((x) => x.kind === kind).slice(-limit).map((x) => x.data); },
    // The same questions as in Postgres above, answered from the log file.
    async eachLine(kinds, skip, onLine) { for (const x of logLines()) if (kinds.includes(x.kind) && !skip.includes(x.data.type)) onLine(x.kind, x.data); },
    async othersLines() {}, // one local copy
    async linesOf(user, types, { brandId, contestIds, before }, limit) {
      return logLines().filter(({ kind, data: e }) => kind === "events" && e.user === user && types.includes(e.type) && e.t < before && (e.contestId ? contestIds.includes(e.contestId) : e.brandId === brandId))
        .slice(-limit).reverse().map((x) => x.data);
    },
    async answersIn(contestId) {
      const by = new Map();
      for (const { kind, data: e } of logLines()) {
        if (kind !== "events" || e.type !== "quiz_answer" || e.contestId !== contestId || !e.q) continue;
        const a = by.get(e.q) || { q: e.q, answered: 0, right: 0 };
        a.answered++; if (e.correct) a.right++;
        by.set(e.q, a);
      }
      return [...by.values()];
    },
    attach: core.attach, save: core.save, mark: core.mark, checkAll: core.checkAll, append: core.append, sync: core.sync, written: core.written,
    async listen() {}, async hear() { return true; }, // one local copy: nothing to listen for
    close: core.close,
  };
}

export { LOG_KINDS };
