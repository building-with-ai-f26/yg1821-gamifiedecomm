// Keeping control of a brand's League (Dec 27): what a locked brand may still do, contract dates, and the words of the
// record of who did what. Rules only; server.js keeps the data (B.locked, B.contract, B.notice and the "steps" log).

// ---- Lock ----
// A locked brand's own admins can look at everything and download it. Of the calls that change something they keep what
// players and winners need (codes for prizes, goodies, coupons, deleting a review) and what repairs their store's
// connection: a leaked key must be replaceable, or coupons players earned stop working at checkout.
const LOCKED_OK = new Set(["winners/update", "coupon", "codes", "reviews/delete", "api/key/new", "api/key/revoke", "api/webhook", "api/webhook/test", "password"].map((r) => `POST /api/admin/${r}`)
  .concat(["purchases", "coupons/redeem", "shoppers/token", "shoppers/signout"].map((r) => `POST /api/v1/brand/${r}`)));
export const okWhileLocked = (route) => route.startsWith("GET ") || LOCKED_OK.has(route);

// ---- Contract ----
const DAY = 86_400_000;
export const realDay = (s) => { const d = /^20\d\d-\d\d-\d\d$/.test(String(s)) ? new Date(`${s}T00:00:00Z`) : null; return d && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null; };
export const dayName = (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
export const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);
// The most days a contest started now can last and still end by the contract's last day (0: not even one). dayIn(tz, t) is
// the calendar day there; the zone is the one saved with the contract, so a brand can't gain a day by changing its own.
export function longestContest({ endsOn, timeZone }, dayIn, now, most = 90) {
  for (let d = most; d > 0; d--) if (dayIn(timeZone, now + d * DAY) <= endsOn) return d;
  return 0;
}

// ---- Record of steps ----
// route -> (body, x) => the line kept about it, worked out before the route runs (a deleted product has no name left
// afterwards). It may also return a function of the route's answer. Only fields named here are ever read: never codes, keys,
// passwords, addresses, staff notes, review text or anything about a player. A route missing here is kept by its name.
const named = (list, id) => list?.find((i) => i.id === id)?.name || String(id);
const GAME = { spin: "Spin Wheel", scratch: "Scratch Card" };
const ADMIN = {
  "contest": (b, x) => (b.id ? `Contest edited: ${x.contest(b.id)}${b.days ? `, now ends ${x.contestDays(b.days)} days from this day` : ""}` : `Contest launched: ${b.name}, ${x.contestDays(b.days)} days`),
  "contest/end": (b, x) => `Contest ended by hand, prizes paid: ${x.contest(b.id)}`,
  "contest/demo-players": (b, x) => (r) => `Sample players in ${x.contest(b.id)}: ${r.demoPlayers.length}`,
  "pool/refill": (b, x) => (r) => `Quiz questions asked for ${x.contest(b.id)}: ${r.sets} sets ready`,
  "quiz-preview": () => "Quiz preview written",
  "brand": (b, x) => { const { name, timeZone, currency } = x.B; return () => `Brand profile saved${[["name", name, x.B.name], ["time zone", timeZone, x.B.timeZone], ["currency", currency, x.B.currency]].filter(([, was, is]) => was !== is).map(([k, was, is]) => `, ${k} ${was} → ${is}`).join("")}`; },
  "product": (b) => `Product ${b.id ? "edited" : "added"}: ${b.name}`,
  "product/delete": (b, x) => `Product removed: ${named(x.B.products, b.id)}`,
  "shop": (b) => `Shop item ${b.id ? "edited" : "added"}: ${b.name}`,
  "shop/delete": (b, x) => `Shop item removed: ${named(x.B.shop, b.id)}`,
  "ad": (b) => `Ad campaign ${b.id ? "edited" : "launched"}: ${b.name}`,
  "ad/status": (b, x) => `Ad campaign ${b.status === "paused" ? "paused" : "resumed"}: ${named(x.B.ads, b.id)}`,
  "games": (b) => `${GAME[b.game] || "Game"} settings saved`,
  "codes": (b, x) => (r) => `Discount codes, list "${x.B.codePools?.[r.poolId]?.name || r.poolId}": ${r.added} added${r.removed ? `, ${r.removed} unused ones removed` : ""}`,
  "coupon": (b) => `Coupon ending ${String(b.code || "").slice(-3)} marked ${b.status === "issued" ? "not used" : "used"}`,
  "winners/update": (b, x) => `Goodie of winner #${Number(b.rank)} in ${x.contest(b.contestId)}: ${{ to_send: "to send", sent: "sent", delivered: "delivered", problem: "problem" }[b.status]}`,
  "reviews/delete": () => "A review deleted",
  "api/key/new": (b) => `${b.test ? "Test" : "Live"} API key made`,
  "api/key/revoke": (b, x) => `API key ending ${x.B.api?.keys?.find((k) => k.id === b.id)?.last4} revoked`,
  "api/webhook": (b) => (String(b.url || "").trim() ? `Webhook set to ${new URL(b.url).host}` : "Webhook taken off"),
  "api/embed": () => "Websites allowed to show the League changed",
  "password": () => "Set their own admin password",
};
export function adminStep(route, b, x) {
  const name = route.replace(/^\w+ \/api\/admin\//, "");
  try { return ADMIN[name]?.(b, x) ?? name; } catch { return name; }
}
// Super admin routes name their brand each in their own way: route -> (body, x) => [[brandId, line], …], or a function of the
// answer giving that. A super route that isn't here must be in NO_STEP (tests check it), so none is forgotten.
const why = (b) => (String(b.reason || "").trim() ? `: ${b.reason}` : "");
const SUPER = {
  "brand/new": () => (r) => [[r.id, "Brand added"]],
  "brands/import": () => (r) => r.results.filter((v) => v.status === "created").map((v) => [v.id, `Brand added from a list${v.testKey ? ", with a test API key" : ""}`]),
  "brand/external": (b) => [[b.brandId, String(b.externalId ?? "").trim() ? `Vendor id set to ${b.externalId}` : "Vendor id removed"]],
  "admins/remove": (b, x) => (b.brandId ? [b.brandId] : x.brandsOf(b.email)).map((id) => [id, `Brand admin removed: ${b.email}`]),
  "brand/pause": (b) => [[b.id, b.paused ? `League paused${why(b)}` : "League resumed"]],
  "brand/pilot-safe": (b) => [[b.id, `Pilot-safe mode ${b.on ? "on" : "off"}${why(b)}`]],
  "brand/lock": (b) => [[b.id, b.locked ? `League locked${why(b)}` : "League unlocked"]],
  "brand/contract": (b, x) => { const was = x.contractText(b.id); return () => [[b.id, `Contract: ${was} → ${x.contractText(b.id)}`]]; },
  "brand/welcome-coins": (b) => [[b.id, `Welcome coins for new players: ${b.coins}`]],
  "brand/notice": (b) => [[b.id, String(b.text || "").trim() ? `Message to the brand: ${b.text}` : "Message to the brand taken down"]],
  "games": (b) => [[b.brandId, `${GAME[b.game] || "Game"} ${b.add ? "added" : "removed"}`]],
};
// admins/invite keeps its own line, because the access is given even when the invitation email then fails. The others change
// nothing (a test event), are about no single brand (places) or about a private demo, which leaves nothing behind, or start
// all data again (reset, on a local copy only).
export const NO_STEP = new Set(["admins/invite", "places", "private-demo/new", "private-demo/delete", "api/webhook/test", "reset"]);
export const STEP_NAMES = { admin: Object.keys(ADMIN), super: Object.keys(SUPER) }; // for the test that none is forgotten
export function superStep(route, b, x) {
  const name = route.replace(/^\w+ \/api\/super\//, "");
  try { return SUPER[name]?.(b, x) ?? []; } catch { return []; }
}
