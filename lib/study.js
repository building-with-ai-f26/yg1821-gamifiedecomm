// Repeat-order study on one input row per shopper. No customer identifiers appear in the report.
import { createHmac } from "node:crypto";

const DAY_MS = 86_400_000;
const Z95 = 1.959963984540054;

function checkInput(secret, id) {
  if (!(typeof secret === "string" || secret instanceof Uint8Array) || !secret.length)
    throw new TypeError("Supply a nonempty study secret");
  if (!(typeof id === "string" && id.length > 0) && !Number.isSafeInteger(id))
    throw new TypeError("Supply a customer ID as a nonempty string or a safe integer");
}

export function scrambleId(secret, id) {
  checkInput(secret, id);
  return createHmac("sha256", secret).update(String(id), "utf8").digest("hex");
}

export function groupOf(secret, id, heldBackShare) {
  if (!Number.isFinite(heldBackShare) || heldBackShare < 0 || heldBackShare > 1)
    throw new RangeError("heldBackShare must be a fraction from 0 to 1");
  checkInput(secret, id);
  // Its own HMAC with a "group:" label, so the stored scrambled id doesn't give away the group.
  // Thirteen hex digits give 52 bits that JavaScript can represent exactly.
  const draw = Number.parseInt(createHmac("sha256", secret).update(`group:${id}`, "utf8").digest("hex").slice(0, 13), 16) / 2 ** 52;
  return draw < heldBackShare ? "held_back" : "offered";
}

function timestamp(value) {
  if (Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === "string" && (/^\d{4}-\d{2}-\d{2}$/.test(value) || /(?:Z|[+-]\d\d:\d\d)$/i.test(value))) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
  }
  throw new TypeError("Expected a timestamp in milliseconds, a Date, or an ISO date with an explicit time zone");
}

// Wilson score limits for one observed proportion. Both limits are proportions in [0, 1].
function wilson({ eligible, repeaters, rate }) {
  const z2 = Z95 ** 2;
  const denominator = 1 + z2 / eligible;
  const centre = (rate + z2 / (2 * eligible)) / denominator;
  const margin = Z95 * Math.sqrt(rate * (1 - rate) / eligible + z2 / (4 * eligible ** 2)) / denominator;
  return [repeaters === 0 ? 0 : centre - margin, repeaters === eligible ? 1 : centre + margin];
}

/**
 * shoppers: [{ group: "offered" | "held_back", firstSeenAt, orders: [{ at, cancelled?: boolean }] }].
 * Times are Unix milliseconds, Date objects or ISO strings (date-only = UTC, date-time requires an offset).
 * A qualifying order is strictly before firstSeenAt. A repeat can fall on either end of the follow-up window.
 * Rates, the offered-minus-held_back estimate and its 95% range are fractions. 0.10 means 10 percentage points.
 */
export function studyReport(shoppers, { days = 30, now = Date.now() } = {}) {
  if (!Number.isSafeInteger(days) || days <= 0) throw new RangeError("days must be a positive whole number");
  const asOf = timestamp(now);
  const groups = {
    offered: { eligible: 0, repeaters: 0, rate: null },
    held_back: { eligible: 0, repeaters: 0, rate: null },
  };

  for (const { group, firstSeenAt, orders } of shoppers) {
    if (!Object.hasOwn(groups, group)) throw new RangeError("Unknown study group");
    const start = timestamp(firstSeenAt);
    const end = start + days * DAY_MS;
    if (end > asOf) continue;

    let pastCustomer = false;
    let orderedAgain = false;
    for (const order of orders) {
      if (order.cancelled) continue;
      const at = timestamp(order.at);
      if (at < start) pastCustomer = true;
      else if (at <= end) orderedAgain = true;
    }
    if (!pastCustomer) continue;
    groups[group].eligible++;
    if (orderedAgain) groups[group].repeaters++;
  }

  for (const arm of Object.values(groups)) {
    if (arm.eligible > 0) arm.rate = arm.repeaters / arm.eligible;
  }
  const report = { groups, range95: null, estimate: null, result: "No clear difference yet" };
  const { offered, held_back: heldBack } = groups;
  if (!offered.eligible || !heldBack.eligible) return report;

  // Newcombe's interval (method 10) combines independent Wilson intervals without pooling the groups.
  const [offLow, offHigh] = wilson(offered);
  const [heldLow, heldHigh] = wilson(heldBack);
  const difference = offered.rate - heldBack.rate;
  const low = difference - Math.hypot(offered.rate - offLow, heldHigh - heldBack.rate);
  const high = difference + Math.hypot(offHigh - offered.rate, heldBack.rate - heldLow);
  report.range95 = [low, high];
  if (low > 0 || high < 0) {
    report.estimate = difference;
    report.result = low > 0 ? "Higher repeat-order rate in offered group" : "Lower repeat-order rate in offered group";
  }
  return report;
}
