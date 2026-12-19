import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { groupOf, scrambleId, studyReport } from "../lib/study.js";

const day = 86_400_000;
const firstSeenAt = Date.UTC(2025, 0, 1);
const now = firstSeenAt + 30 * day;

// Every shopper in this fixture has a previous order and a full observation window.
function cohort(group, eligible, repeaters) {
  return Array.from({ length: eligible }, (_, i) => ({
    group, firstSeenAt,
    orders: i < repeaters ? [{ at: firstSeenAt - day }, { at: firstSeenAt + day }] : [{ at: firstSeenAt - day }],
  }));
}

function closeTo(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 0.00001, `expected ${actual} to be within 0.00001 of ${expected}`);
}

test("scrambleId matches HMAC-SHA-256 and changes when the secret or customer ID changes", (t) => {
  const secret = createHash("sha256").update(t.name).digest("hex");
  const expected = createHmac("sha256", secret).update("42").digest("hex");
  assert.equal(scrambleId(secret, "42"), expected);
  assert.equal(scrambleId(secret, 42), expected);
  assert.notEqual(scrambleId(secret, "0042"), expected);
  assert.notEqual(scrambleId(secret + "x", "42"), expected);
});

test("10,000 synthetic customers get stable assignments close to an 80/20 split", (t) => {
  const secret = createHash("sha256").update(t.name).digest("hex");
  let heldBack = 0;
  for (let i = 0; i < 10_000; i++) {
    const id = `customer-${i}`;
    const group = groupOf(secret, id, 0.2);
    assert.ok(group === "offered" || group === "held_back");
    assert.equal(groupOf(secret, id, 0.2), group);
    if (group === "held_back") heldBack++;
  }
  assert.ok(heldBack >= 1800 && heldBack <= 2200, `held back ${heldBack} of 10,000`);
  assert.equal(groupOf(secret, 42, 0), "offered");
  assert.equal(groupOf(secret, 42, 1), "held_back");
});

test("the group can't be worked out from the scrambled id", (t) => {
  const secret = createHash("sha256").update(t.name).digest("hex");
  let same = 0;
  for (let i = 0; i < 10_000; i++) {
    const id = `customer-${i}`;
    const fromCode = Number.parseInt(scrambleId(secret, id).slice(0, 13), 16) / 2 ** 52 < 0.5 ? "held_back" : "offered";
    if (fromCode === groupOf(secret, id, 0.5)) same++;
  }
  assert.ok(same > 4_700 && same < 5_300, `the scrambled id predicted the group ${same} times in 10,000`);
});

test("a store with known rates gives the expected difference and 95% interval in either direction", () => {
  const shoppers = [...cohort("offered", 800, 240), ...cohort("held_back", 200, 40)];
  const result = studyReport(shoppers, { now });
  assert.deepEqual(result.groups.offered, { eligible: 800, repeaters: 240, rate: 0.3 });
  assert.deepEqual(result.groups.held_back, { eligible: 200, repeaters: 40, rate: 0.2 });
  assert.equal(result.result, "Higher repeat-order rate in offered group");
  closeTo(result.estimate, 0.1);
  closeTo(result.range95[0], 0.03182258);
  closeTo(result.range95[1], 0.15933783);

  const reversed = studyReport([...cohort("offered", 200, 40), ...cohort("held_back", 800, 240)], { now });
  assert.equal(reversed.result, "Lower repeat-order rate in offered group");
  closeTo(reversed.estimate, -0.1);
  closeTo(reversed.range95[0], -0.15933783);
  closeTo(reversed.range95[1], -0.03182258);
});

test("only prior customers with complete follow-up count, each at most once", () => {
  const previous = { at: firstSeenAt - 1 };
  const firstInstant = { at: firstSeenAt };
  const finalInstant = { at: new Date(now).toISOString() };
  const shopper = (orders, seen = firstSeenAt) => ({ group: "offered", firstSeenAt: seen, orders });
  const report = studyReport([
    shopper([finalInstant, firstInstant, previous]), // unsorted and two repeat orders
    shopper([previous, finalInstant]),                // the very last instant counts
    shopper([previous, firstInstant]),                // the first instant counts as a repeat
    shopper([previous, { ...firstInstant, cancelled: true }]),
    shopper([{ ...previous, cancelled: true }, finalInstant]),
    shopper([firstInstant, finalInstant]),             // neither predates firstSeenAt
    shopper([previous, finalInstant], firstSeenAt + 1), // one millisecond short of full follow-up
    shopper([previous, { at: firstSeenAt - 2 }], firstSeenAt - day), // only post-exposure orders
  ], { now: new Date(now).toISOString() });
  assert.deepEqual(report.groups.offered, { eligible: 4, repeaters: 3, rate: 0.75 });
});

test("orders after the requested follow-up window do not count even if already observed", () => {
  const [shopper] = cohort("offered", 1, 0);
  shopper.orders.push({ at: firstSeenAt + 7 * day + 1 });
  assert.equal(studyReport([shopper], { days: 7, now }).groups.offered.repeaters, 0);
  assert.equal(studyReport([shopper], { now }).groups.offered.repeaters, 1);
});

test("an interval spanning zero suppresses the estimate even with different observed rates", () => {
  const report = studyReport([...cohort("offered", 1, 1), ...cohort("held_back", 1, 0)], { now });
  assert.equal(report.groups.held_back.rate, 0);
  assert.ok(report.range95[0] < 0 && report.range95[1] > 0);
  assert.equal(report.result, "No clear difference yet");
  assert.equal(report.estimate, null);

  const tied = studyReport([...cohort("offered", 20, 0), ...cohort("held_back", 20, 0)], { now });
  assert.ok(tied.range95[0] < 0 && tied.range95[1] > 0);
  assert.equal(tied.result, "No clear difference yet");
  assert.equal(tied.estimate, null);
});

test("empty data or a missing group produces no numerical comparison", () => {
  for (const shoppers of [[], cohort("offered", 2, 1), cohort("held_back", 2, 1)]) {
    const report = studyReport(shoppers, { now });
    assert.equal(report.range95, null);
    assert.equal(report.estimate, null);
    assert.equal(report.result, "No clear difference yet");
    const empty = Object.values(report.groups).filter((group) => group.eligible === 0);
    assert.ok(empty.length >= 1);
    for (const group of empty) assert.deepEqual(group, { eligible: 0, repeaters: 0, rate: null });
  }
});

test("invalid shares, windows, groups and timezone-free date-times are rejected", (t) => {
  const secret = createHash("sha256").update(t.name).digest("hex");
  for (const badShare of [-0.01, 1.01, NaN]) assert.throws(() => groupOf(secret, 42, badShare), RangeError);
  for (const days of [0, 1.5]) assert.throws(() => studyReport([], { days, now }), RangeError);
  assert.throws(() => studyReport(cohort("unknown", 1, 0), { now }), RangeError);
  assert.throws(() => studyReport([], { now: "2025-01-01T12:00:00" }), TypeError);
});
