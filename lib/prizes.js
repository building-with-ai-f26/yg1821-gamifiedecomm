// What a prize may be (pilot batch 3, Dec 26). Owner's decision (Dec 24): "No real money, just brand coins or coupons or
// goodies". A prize is coins, a reward (its note, e.g. "20% off coupon" or "Tote bag"), or both. A reward is a coupon (a
// code used at the store) or a goodie (something the brand posts or hands over). No database or web code here.
export const PRIZE_KINDS = { coupon: "Coupon", goodie: "Goodie" };
// How far a goodie has got. Coins and coupons need no filling in: coins are paid when the contest ends, and a coupon's own
// status (used or not) already says it.
export const GOODIE_STATUSES = { to_send: "To send", sent: "Sent", delivered: "Delivered", problem: "Problem" };

// A reward's kind. Prizes set before Dec 26, and demo brands' prizes, don't say: then its words decide.
export function prizeKind({ note, kind } = {}) {
  if (!note) return null;
  if (Object.hasOwn(PRIZE_KINDS, String(kind))) return kind;
  return /\b(coupons?|vouchers?|promo|discount|gift ?cards?|codes?)\b|\d\s*% ?off|\boff\b/i.test(note) ? "coupon" : "goodie";
}

// Money, or as good as money: refused as a prize or shop item at a client brand. It catches honest mistakes ("$500",
// "Visa gift card"); it can't catch every wording, so brand admins are also told the rule next to the field.
const AMOUNT = String.raw`(?:(?:us|rs|inr|usd|gbp|eur)\.?\s*)?[$£€₹]?\s*\d[\d,.]*\s*(?:(?:k|lakhs?|crores?|hundred|thousand)\s*)?(?:usd|inr|gbp|eur|dollars?|bucks|rupees?|pounds?|euros?|[$£€₹])?`;
const ONLY_AMOUNT = new RegExp(`^${AMOUNT}$`, "i");
const FILLER = /\b(?:win|wins|winner|get|gets|grand|first|top|prize|prizes|reward|rewards|of|up|to|worth|a|an|the|in|for|you)\b|[!:+*]/gi;
const MONEY = [
  /\bcash(?:[ -]?(?:back|prizes?))?\b/i, /\b(?:real|prize) money\b|\bmoney prizes?\b/i,
  /\b(?:paypal|venmo|zelle|cash ?app|upi|paytm|phonepe|gpay|google pay|apple cash)\b/i,
  /\b(?:bitcoin|btc|ethereum|eth|usdt|usdc|crypto(?:currency)?)\b/i,
  /\b(?:bank|wire|money) transfer\b|\bcheques?\b/i,
  /\b(?:visa|master ?card|amex|american express|rupay|prepaid|debit)\b[\w\s-]*\bcards?\b/i,
];
export function isMoney(text) {
  // "No cash value" is the opposite of a cash prize, so it is taken out before looking.
  const t = String(text || "").normalize("NFKC").replace(/\b(?:no|not|without)\b[\w\s]{0,20}\bcash(?: value)?\b/gi, " ");
  return MONEY.some((re) => re.test(t)) || ONLY_AMOUNT.test(t.replace(FILLER, " ").replace(/\s+/g, " ").trim());
}
