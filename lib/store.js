// Storage for the app's state (contests, players, points, coins, shop) and its two logs (activity events, AI calls).
// - Production (DATABASE_URL set, e.g. Neon Postgres): the state lives in one JSONB row of table `app_state`;
//   log lines go into their own table `app_log`, one row per line, so saving the state never re-sends the logs.
// - Local development (no DATABASE_URL): the state lives in data/db.json and log lines in data/db.json.log.jsonl.
// Saves are batched (at most every 250 ms) so a burst of actions makes one write.
// Build 5: before this, both logs were inside the state row, so every save re-sent up to 1.1 MB of old log lines.
import fs from "node:fs";
import path from "node:path";

// track: brand-facing events (client API events feed and webhooks), see server.js track().
// ledger (Dec 10): one line per coin change in a wallet, with the balance after it (see moveCoins in server.js).
const LOG_KINDS = ["events", "aiUsage", "track", "ledger"];

export async function createStore({ file, databaseUrl }) {
  return databaseUrl ? pgStore(databaseUrl) : fileStore(file);
}

// Shared batching: save() and append() only queue; flush() writes the latest state and the queued log lines.
function batcher(write) {
  let latest = null, lines = [], timer = null, writing = Promise.resolve();
  const flush = () => {
    timer = null;
    if (!latest && !lines.length) return writing;
    const state = latest, rows = lines;
    latest = null; lines = [];
    writing = writing.then(() => write(state, rows)).catch((err) => console.error("[store] save failed:", err.message));
    return writing;
  };
  const later = () => { timer ??= setTimeout(flush, 250); };
  return {
    save(state) { latest = state; later(); },
    append(kind, row) { lines.push([kind, row]); later(); },
    async close() { clearTimeout(timer); await flush(); },
  };
}
// Logs live in their own table/file. The state row keeps empty lists so an older version of the app
// (rollback to a Build 4 commit) still starts; lines it writes there are moved out again by the next version.
const withoutLogs = (state) => JSON.stringify({ ...state, ...Object.fromEntries(LOG_KINDS.map((k) => [k, []])) });

async function pgStore(databaseUrl) {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 3 });
  await pool.query("create table if not exists app_state (id int primary key, data jsonb not null, updated_at timestamptz not null default now())");
  await pool.query("create table if not exists app_log (id bigserial primary key, kind text not null, data jsonb not null, created_at timestamptz not null default now())");
  await pool.query("create index if not exists app_log_kind_id on app_log (kind, id)");

  // Log lines and the state are written in one transaction: both land or neither does.
  const b = batcher(async (state, rows) => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      if (rows.length) {
        // One multi-row insert for all queued lines: ($1,$2),($3,$4),...
        const values = rows.map((_, i) => `($${i * 2 + 1}, $${i * 2 + 2}::jsonb)`).join(",");
        await client.query(`insert into app_log (kind, data) values ${values}`, rows.flatMap(([k, r]) => [k, JSON.stringify(r)]));
      }
      if (state) {
        await client.query(
          "insert into app_state (id, data, updated_at) values (1, $1::jsonb, now()) on conflict (id) do update set data = excluded.data, updated_at = now()",
          [withoutLogs(state)]
        );
      }
      await client.query("commit");
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });

  return {
    kind: "postgres",
    async load() {
      const r = await pool.query("select data from app_state where id = 1");
      return r.rows[0]?.data ?? null;
    },
    // The newest `limit` lines of one log, oldest first.
    async loadLog(kind, limit) {
      const r = await pool.query("select data from (select id, data from app_log where kind = $1 order by id desc limit $2) t order by id", [kind, limit]);
      return r.rows.map((x) => x.data);
    },
    save: b.save, append: b.append,
    async close() { await b.close(); await pool.end(); },
  };
}

function fileStore(file) {
  const logFile = file + ".log.jsonl";
  const b = batcher((state, rows) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (rows.length) fs.appendFileSync(logFile, rows.map(([kind, data]) => JSON.stringify({ kind, data }) + "\n").join(""));
    if (state) fs.writeFileSync(file, withoutLogs(state));
  });
  return {
    kind: "file",
    async load() {
      try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
    },
    async loadLog(kind, limit) {
      let text = "";
      try { text = fs.readFileSync(logFile, "utf8"); } catch { return []; }
      const out = [];
      for (const line of text.split("\n")) {
        if (!line) continue;
        try { const x = JSON.parse(line); if (x.kind === kind) out.push(x.data); } catch { /* skip a half-written line */ }
      }
      return out.slice(-limit);
    },
    save: b.save, append: b.append, close: b.close,
  };
}

export { LOG_KINDS };
