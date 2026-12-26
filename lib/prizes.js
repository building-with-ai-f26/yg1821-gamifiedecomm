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
const UNITS = "dollars?|bucks|rupees?|pounds?|euros?";
const AMOUNT = String.raw`(?:(?:us|rs|inr|usd|gbp|eur)\.?\s*)?[$£€₹]?\s*\d[\d,.]*\s*(?:(?:k|lakhs?|crores?|hundred|thousand)\s*)?(?:usd|inr|gbp|eur|${UNITS}|[$£€₹])?`;
const ONLY_AMOUNT = new RegExp(String.raw`^${AMOUNT}\s*(?:/[-=])?\s*(?:only|each|bonus|money)?$`, "i");
const WORD_AMOUNT = new RegExp(String.raw`^(?:[a-z]+[\s-]+){0,4}(?:hundred|thousand|lakhs?|crores?)\s+(?:${UNITS})(?:\s+only)?$`, "i");
const CURRENCY = new RegExp(String.raw`[$£€₹]|\b(?:rs|usd|inr|gbp|eur|${UNITS})\b`, "i");
const FILLER = /\b(?:win|wins|winner|get|gets|grand|first|top|prize|prizes|reward|rewards|of|up|to|worth|a|an|the|in|for|you)\b|[!:+*]/gi;
const MONEY = [
  /\bcash(?:[ -]?(?:back|prizes?))?\b/i, /\b(?:real|prize|free) money\b|\bmoney prizes?\b/i,
  /\b(?:bitcoin|btc|ethereum|eth|usdt|usdc|crypto(?:currency)?)\b/i,
  /\b(?:bank|wire|money) transfer\b|\bcheques?\b|\bdirect deposit\b|\bbank account\b|\b(?:neft|imps|rtgs)\b/i,
];
// Ways to pay: money as a prize ("₹500 by UPI"), but fine when they only say how a discount works ("₹100 off with Paytm").
const PAYMENT = [
  /\b(?:paypal|venmo|zelle|cash ?app|upi|paytm|phonepe|gpay|google pay|apple cash|amazon pay)\b/i,
  /\b(?:visa|master ?card|amex|american express|rupay|prepaid|debit)\b[\w\s$£€₹.,-]*\bcards?\b/i,
];
const DISCOUNT = new RegExp(String.raw`(?:%|${AMOUNT})\s*(?:off|discount)\b`, "i");
// Not a cash prize: "no cash value", "can't be exchanged for cash", "non-cash", "cash on delivery".
const NOT_CASH = /\bcash on delivery\b|\bnon-?\s?cash(?: prizes?)?\b|\b(?:no|without) cash(?: (?:value|alternative|prizes?))?\b|\b(?:not|cannot|can['’]?t|never)\b[\w\s]{0,30}\b(?:for|as|into|to) cash\b/gi;
// bareNumbers: whether a number alone ("500") counts. Yes for a reward; no for a name or a wheel label ("50" coins).
export function isMoney(text, { bareNumbers = true } = {}) {
  const t = String(text || "").normalize("NFKC").replace(NOT_CASH, " ");
  if (MONEY.some((re) => re.test(t)) || (!DISCOUNT.test(t) && PAYMENT.some((re) => re.test(t)))) return true;
  const rest = t.replace(FILLER, " ").replace(/\s+/g, " ").trim();
  return /^money$/i.test(rest) || WORD_AMOUNT.test(rest) || (ONLY_AMOUNT.test(rest) && (bareNumbers || CURRENCY.test(rest)));
}
