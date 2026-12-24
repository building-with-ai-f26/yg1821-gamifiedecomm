// Unit tests for the instant-game engine (lib/games.js). No server, no database. Run with npm test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pickSegment, expectedPayout, couponChance, odds, validateGameConfig, defaultGames, cleanCodes } from "../lib/games.js";

const segs = [{ weight: 1 }, { weight: 3 }, { weight: 6 }];

test("pickSegment follows the weights exactly at every boundary", () => {
  const picks = Array.from({ length: 10 }, (_, r) => pickSegment(segs, () => r));
  assert.deepEqual(picks, [0, 1, 1, 1, 2, 2, 2, 2, 2, 2]);
});

test("pickSegment's odds hold over 10,000 random picks (crypto.randomInt)", () => {
  const n = [0, 0, 0];
  for (let i = 0; i < 10_000; i++) n[pickSegment(segs)]++;
  for (const [i, want] of [0.1, 0.3, 0.6].entries()) assert.ok(Math.abs(n[i] / 10_000 - want) < 0.025, `segment ${i}: ${n[i]}`);
});

test("default games are valid, pay back less than they cost, and have a try-again prize", () => {
  for (const [name, g] of Object.entries(defaultGames(true))) {
    const { config, error } = validateGameConfig(g);
    assert.equal(error, undefined, name);
    assert.ok(expectedPayout(config) < config.cost, `${name} pays back less than its cost`);
    assert.ok(config.segments.some((s) => s.kind === "none"));
    assert.equal(Math.round(odds(config).reduce((a, b) => a + b, 0)), 100);
  }
  const spin = defaultGames().spin;
  assert.equal(spin.on, false, "games start switched off unless asked");
  assert.equal(Math.round(expectedPayout(spin) * 100) / 100, 3.08); // (2·25 + 5·15 + 10·8 + 25·2 + 50·1) / 99
  assert.equal(Math.round(couponChance(spin) * 1000) / 1000, 0.081);
});

test("validateGameConfig refuses bad settings with a sentence the admin can act on", () => {
  const ok = defaultGames(true).spin;
  const bad = (change) => validateGameConfig({ ...structuredClone(ok), ...change(structuredClone(ok)) }).error;
  assert.match(bad(() => ({ cost: 0 })), /Cost/);
  assert.match(bad(() => ({ cost: 2.5 })), /Cost/);
  assert.match(bad(() => ({ daily: 51 })), /Plays per day/);
  assert.match(bad(() => ({ budget: -1 })), /budget/);
  assert.match(bad(() => ({ segments: [ok.segments[0]] })), /2 to 12/);
  assert.match(bad(() => ({ segments: Array(13).fill(ok.segments[0]) })), /2 to 12/);
  assert.match(bad((c) => ({ segments: c.segments.filter((s) => s.kind !== "none") })), /Try again/);
  assert.match(bad((c) => { c.segments[1].weight = 0; return { segments: c.segments }; }), /weight/);
  assert.match(bad((c) => { c.segments[1].label = ""; return { segments: c.segments }; }), /label/);
  assert.match(bad((c) => { c.segments[1].label = "x".repeat(25); return { segments: c.segments }; }), /label/);
  assert.match(bad((c) => { c.segments[1].kind = "points"; return { segments: c.segments }; }), /coins, coupon or try again/);
  assert.match(bad((c) => { c.segments[3].coupon = " "; return { segments: c.segments }; }), /coupon gives/);
  assert.match(bad((c) => { c.segments[1].coins = 20000; return { segments: c.segments }; }), /coins must be/);
  assert.match(bad((c) => { c.segments[1].stock = -3; return { segments: c.segments }; }), /stock/);
  // Too generous: average payout above the cost is refused, unless the brand ticks "generous".
  const rich = (c) => { c.segments[6].weight = 60; return { segments: c.segments }; };
  assert.match(bad(rich), /On average a play would pay/);
  assert.equal(bad((c) => ({ ...rich(c), generous: true })), undefined);
});

test("validateGameConfig cleans what it keeps", () => {
  const c = structuredClone(defaultGames(true).scratch);
  c.segments[0].label = "  Try again  "; c.segments[0].coins = 99; c.segments[1].stock = "";
  c.segments.push({ label: "Mug", kind: "coupon", coupon: "Free mug", weight: 1, stock: "5", pool: "mugs", extra: "dropped" });
  const { config } = validateGameConfig({ ...c, injected: true });
  assert.equal(config.segments[0].label, "Try again");
  assert.equal(config.segments[0].coins, 0, "a try-again prize pays nothing");
  assert.equal(config.segments[1].stock, null, "empty stock = unlimited");
  assert.deepEqual(config.segments.at(-1), { label: "Mug", kind: "coupon", weight: 1, stock: 5, coins: 0, coupon: "Free mug", pool: "mugs" });
  assert.equal(config.injected, undefined);
});

test("cleanCodes keeps valid codes once, upper-cased, and skips ones the pool already has", () => {
  assert.deepEqual(cleanCodes("save10, save10\nSAVE20 x  bad code! ab GOOD_1;GOOD-2", ["SAVE20"]), ["SAVE10", "BAD", "GOOD_1", "GOOD-2"]); // "x", "ab" (too short) and "code!" are skipped
});

test("validateGameConfig never keeps a NUL or half a character in prize text (the database refuses them)", () => {
  const c = structuredClone(defaultGames(true).scratch);
  c.segments[0].label = "Try\u0000 again";
  c.segments.push({ label: "Gift \ud83c", kind: "coupon", coupon: "a" + "🎁".repeat(60), weight: 1, stock: 5 });
  const { config, error } = validateGameConfig(c);
  assert.equal(error, undefined);
  assert.equal(config.segments[0].label, "Try again");
  const gift = config.segments.at(-1);
  assert.equal(gift.label, "Gift �");
  assert.equal(gift.coupon, "a" + "🎁".repeat(59), "cut at 60 whole characters, never half an emoji");
});
