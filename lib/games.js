// Instant games (Dec 10, Phase 1): Spin Wheel and Scratch Card share one engine.
// Pure functions only (no database, no requests), so the odds and the payout maths can be tested on their own.
//
// Rules (decided by the owner): instant games pay coins and coupons only, never contest points. The server picks the
// prize before any animation; the page only shows the result it was given.
//
// A game's settings (one per brand per game, in db.brands[id].games):
//   { on, cost, daily, budget, generous, segments: [{ label, kind: "coins" | "coupon" | "none", coins, coupon, pool, weight, stock }] }
//   cost      coins a play costs
//   daily     plays per player per day (brand time zone)
//   budget    coins this game may pay out per day across all players; a coin prize that would go over it becomes "try again"
//   generous  the brand accepts an average payout above the cost (otherwise refused)
//   segment.weight  relative chance (the odds shown to players are weight / total weight)
//   segment.stock   prizes left (null = unlimited); a prize that's out becomes "try again"
//   segment.pool    for coupons: id of a code pool with the brand's own codes; without one a WIN- code is made
import crypto from "node:crypto";
import { cleanText } from "./text.js";

export const GAMES = { spin: "Spin Wheel", scratch: "Scratch Card" };
export const KINDS = ["coins", "coupon", "none"];
// The game library (shown in /super): a super admin adds a game to a brand, then the brand's admin sets it up.
export const GAME_INFO = {
  spin: { icon: "🎡", desc: "Players spend a few coins to spin a prize wheel: coins, a coupon or try again." },
  scratch: { icon: "🎟️", desc: "Players spend a few coins on a scratch card and scratch it to see what they won." },
};

// Weighted pick. rand(n) returns a whole number 0..n-1 (crypto.randomInt by default; tests pass their own).
export function pickSegment(segments, rand = (n) => crypto.randomInt(n)) {
  const total = segments.reduce((s, x) => s + x.weight, 0);
  let r = rand(total);
  for (let i = 0; i < segments.length; i++) { if (r < segments[i].weight) return i; r -= segments[i].weight; }
  return segments.length - 1;
}

// Average coins paid back per play (coupons count as 0 coins here; their chance is shown separately).
export function expectedPayout(config) {
  const total = config.segments.reduce((s, x) => s + x.weight, 0);
  if (!total) return 0;
  return config.segments.reduce((s, x) => s + (x.kind === "coins" ? x.coins * x.weight : 0), 0) / total;
}
export const couponChance = (config) => {
  const total = config.segments.reduce((s, x) => s + x.weight, 0);
  return total ? config.segments.filter((x) => x.kind === "coupon").reduce((s, x) => s + x.weight, 0) / total : 0;
};
export const odds = (config) => {
  const total = config.segments.reduce((s, x) => s + x.weight, 0);
  return config.segments.map((x) => Math.round((x.weight / total) * 1000) / 10); // percent, one decimal
};

const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

// Checks and cleans an admin's settings. Returns { config } or { error } (a sentence the admin can act on).
export function validateGameConfig(c) {
  if (!c || typeof c !== "object") return { error: "Settings missing" };
  const cost = Number(c.cost), daily = Number(c.daily), budget = Number(c.budget);
  if (!int(cost, 1, 1000)) return { error: "Cost must be a whole number of coins from 1 to 1,000" };
  if (!int(daily, 1, 50)) return { error: "Plays per day must be from 1 to 50" };
  if (!int(budget, 0, 1_000_000)) return { error: "Daily coin budget must be from 0 to 1,000,000" };
  const raw = Array.isArray(c.segments) ? c.segments : [];
  if (raw.length < 2 || raw.length > 12) return { error: "A game needs 2 to 12 prizes" };
  const segments = [];
  for (const [i, s] of raw.entries()) {
    const n = `Prize ${i + 1}`;
    const label = cleanText(String(s?.label ?? "").trim()); // no NUL or half character: the database refuses them
    if (label.length < 1 || label.length > 24) return { error: `${n}: the label must be 1 to 24 characters` };
    if (!KINDS.includes(s.kind)) return { error: `${n}: pick coins, coupon or try again` };
    const weight = Number(s.weight);
    if (!int(weight, 1, 1000)) return { error: `${n}: the chance (weight) must be a whole number from 1 to 1,000` };
    const stock = s.stock === null || s.stock === undefined || s.stock === "" ? null : Number(s.stock);
    if (stock !== null && !int(stock, 0, 1_000_000)) return { error: `${n}: stock must be empty (unlimited) or a whole number` };
    const seg = { label, kind: s.kind, weight, stock };
    if (s.kind === "coins") {
      const coins = Number(s.coins);
      if (!int(coins, 1, 10_000)) return { error: `${n}: coins must be from 1 to 10,000` };
      seg.coins = coins;
    } else seg.coins = 0;
    if (s.kind === "coupon") {
      const coupon = cleanText(String(s.coupon ?? "").trim(), 60);
      if (!coupon) return { error: `${n}: say what the coupon gives (e.g. "10% off your next order")` };
      seg.coupon = coupon;
      if (s.pool) seg.pool = cleanText(s.pool, 40);
    }
    segments.push(seg);
  }
  if (!segments.some((s) => s.kind === "none")) return { error: "Add at least one \"Try again\" prize: it's what players get when a prize runs out" };
  const config = { on: Boolean(c.on), cost, daily, budget, generous: Boolean(c.generous), segments };
  const avg = expectedPayout(config);
  if (avg > cost && !config.generous) return { error: `On average a play would pay ${avg.toFixed(2)} coins back for a ${cost}-coin cost. Lower the prizes or their chances, or tick "allow generous odds".` };
  return { config };
}

// Starting settings. Demo brands get them switched on; a new brand starts with its games off.
export function defaultGames(on = false) {
  return {
    spin: {
      on, cost: 5, daily: 3, budget: 2000, generous: false,
      segments: [
        { label: "Try again", kind: "none", coins: 0, weight: 40, stock: null },
        { label: "2 coins", kind: "coins", coins: 2, weight: 25, stock: null },
        { label: "5 coins", kind: "coins", coins: 5, weight: 15, stock: null },
        { label: "10% off", kind: "coupon", coins: 0, coupon: "10% off your next order", weight: 8, stock: 200 },
        { label: "10 coins", kind: "coins", coins: 10, weight: 8, stock: null },
        { label: "25 coins", kind: "coins", coins: 25, weight: 2, stock: null },
        { label: "50 coins", kind: "coins", coins: 50, weight: 1, stock: null },
      ],
    },
    scratch: {
      on, cost: 2, daily: 3, budget: 1000, generous: false,
      segments: [
        { label: "Try again", kind: "none", coins: 0, weight: 50, stock: null },
        { label: "1 coin", kind: "coins", coins: 1, weight: 20, stock: null },
        { label: "3 coins", kind: "coins", coins: 3, weight: 15, stock: null },
        { label: "5 coins", kind: "coins", coins: 5, weight: 8, stock: null },
        { label: "Free shipping", kind: "coupon", coins: 0, coupon: "Free shipping on your next order", weight: 4, stock: 200 },
        { label: "10 coins", kind: "coins", coins: 10, weight: 3, stock: null },
      ],
    },
  };
}

// Discount codes an admin pastes in, one per line: 3-40 letters, digits, - or _, kept exactly as pasted because some stores tell
// capitals apart (codes that differ only in capitals count as one). A line with anything else on it is refused with its number, so
// a copied column title, status or date is never given to a shopper as a code. A code that looks like one of ours is refused too:
// it could be another player's League coupon. existing: every code the brand has added, in any list.
// Returns { codes, repeats } or { error }.
export const LEAGUE_CODE = /^(CRX|WIN)-[0-9A-F]{6}$/i;
export function readCodes(text, existing = []) {
  const have = new Set(existing.map((c) => c.toUpperCase())), codes = [];
  let repeats = 0, first = true;
  for (const [i, raw] of String(text ?? "").split(/\r\n|\r|\n/).entries()) {
    const code = raw.trim().replace(/^"(.*)"$/, "$1").replace(/,$/, "").trim();
    if (!code) continue;
    const title = first && /^((discount|coupon|promo|voucher|gift)[ _-]?)?codes?$|^(coupon|voucher|discount|promo|name|title)s?$/i.test(code); first = false;
    if (title) continue;
    const shown = code.length > 40 ? code.slice(0, 40) + "…" : code;
    if (/^\d{4}-\d{2}-\d{2}$|^(active|inactive|enabled|disabled|used|unused|expired|status|yes|no|true|false)$/i.test(code)) return { error: `Line ${i + 1}: "${shown}" doesn't look like a code. Paste only the column with the codes.` };
    if (!/^[A-Za-z0-9_-]{3,40}$/.test(code)) return { error: `Line ${i + 1}: "${shown}" isn't one code. Paste one code per line and nothing else on it (3 to 40 letters, digits, - or _).` };
    if (LEAGUE_CODE.test(code)) return { error: `Line ${i + 1}: "${shown}" looks like a League code (CRX- or WIN-). Use codes made in your own store.` };
    if (have.has(code.toUpperCase())) { repeats++; continue; }
    have.add(code.toUpperCase()); codes.push(code);
  }
  return { codes, repeats };
}
