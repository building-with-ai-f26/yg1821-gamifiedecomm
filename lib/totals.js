// What the whole activity log and AI-call log add up to, per contest and per brand, for the admin and super admin pages
// (Dec 27). Only for numbers no player, contest or brand row holds: quiz scores, activity per day, last seen, AI cost.
// The server keeps only the newest 5,000 lines of all brands in memory, so counting those made a brand's numbers shrink
// whenever other brands were busy. Here each stored line is added once at start-up (countLogs in server.js) and each new
// line as it is written (keepLog). Nothing here is saved: the log stays the only record, and a restart counts it again.
// The caller says which brand a line belongs to; a line of no brand (or of a deleted private demo) is never added.
export const COUNTED = ["events", "aiUsage"];
// Many lines and nothing to add up: a quiz writes 5 to 10 answers, points are kept on the contest (c.tally), and a store
// may ask for a sign-in link on every page view. A player who answers past midnight UTC in a quiz started before it, and
// does nothing else, is therefore not "active" on the second day.
export const NOT_COUNTED = ["quiz_answer", "points", "api_signin_link"];
const DAY = 86_400_000, DAYS_KEPT = 32; // the 30-day chart and "this month" never look further back
const RECENT = 25; // the activity list on the admin's Overview
export const utcDay = (t) => new Date(t).toISOString().slice(0, 10);
// The n UTC days that end with the day of `t`, oldest first.
export const lastDays = (n, t) => Array.from({ length: n }, (_, i) => utcDay(t - (n - 1 - i) * DAY));

const contestRow = () => ({ fromPool: 0, quizzesDone: 0, scores: 0, right: 0, asked: 0 });
const dayRow = () => ({ active: new Set(), quizPlays: 0, joins: 0, aiCalls: 0, aiFailed: 0, aiCostUSD: 0, hooksFailed: 0 });
const brandRow = () => ({ ...contestRow(), earnActions: 0,
  ai: { calls: 0, ok: 0, okMs: 0, okCostUSD: 0, costUSD: 0 }, // costUSD: failed calls too, when they cost something
  days: new Map(), seen: new Map(), lastActivity: null, recent: [] }); // days: UTC day -> dayRow; seen: player key -> last time
export const newTotals = () => ({ brands: new Map(), contests: new Map() });
export const brandTotals = (T, id) => T.brands.get(id) || brandRow();
export const contestTotals = (T, id) => T.contests.get(id) || contestRow();
export function forgetBrand(T, id, contestIds) { T.brands.delete(id); for (const c of contestIds) T.contests.delete(c); }

function rowIn(map, id, make) { let r = map.get(id); if (!r) map.set(id, (r = make())); return r; }
function dayIn(days, t) {
  const day = utcDay(t), oldest = utcDay(Date.now() - (DAYS_KEPT - 1) * DAY);
  if (day < oldest) return dayRow(); // too old for any page: counted in the all-time numbers only
  if (!days.has(day)) for (const d of days.keys()) if (d < oldest) days.delete(d);
  return rowIn(days, day, dayRow);
}
export function addLine(T, kind, line, brandId) {
  if (!brandId || NOT_COUNTED.includes(line.type)) return;
  const B = rowIn(T.brands, brandId, brandRow), D = dayIn(B.days, line.t);
  if (kind === "aiUsage") {
    const cost = line.costUSD || 0;
    B.ai.calls++; B.ai.costUSD += cost; D.aiCalls++; D.aiCostUSD += cost;
    if (line.ok) { B.ai.ok++; B.ai.okMs += line.ms || 0; B.ai.okCostUSD += cost; } else D.aiFailed++;
    return;
  }
  if (line.user) {
    D.active.add(line.user);
    B.seen.set(line.user, Math.max(line.t, B.seen.get(line.user) || 0));
    B.lastActivity = Math.max(line.t, B.lastActivity || 0);
  }
  if (line.type === "joined") D.joins++;
  if (line.type === "quiz_started") D.quizPlays++;
  if (line.contestId) for (const r of [B, rowIn(T.contests, line.contestId, contestRow)]) {
    if (line.type === "quiz_started" && line.source === "pool") r.fromPool++;
    if (line.type === "quiz_completed") { r.quizzesDone++; r.scores += line.correct / line.total; r.right += line.correct; r.asked += line.total; }
  }
  if (line.type === "action" || line.type === "ad_completed") B.earnActions++;
  if (line.type === "webhook" && !(line.status >= 200 && line.status < 300)) D.hooksFailed++;
  B.recent.push(line);
  if (B.recent.length > 1 && B.recent.at(-2).t > line.t) B.recent.sort((a, b) => a.t - b.t); // another copy's line, read later
  if (B.recent.length > RECENT) B.recent.shift();
}
// How many different players were active on any of these days, and a day number added up over them.
export const activeOn = (B, days) => new Set(days.flatMap((d) => [...(B.days.get(d)?.active || [])])).size;
export const sumOf = (B, days, key) => days.reduce((n, d) => n + (B.days.get(d)?.[key] || 0), 0);
