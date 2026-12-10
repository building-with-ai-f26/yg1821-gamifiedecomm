// Writes app/openapi.json, the machine-readable client API v1 spec (served at /openapi.json).
// Run after changing the client API: node scripts/make-openapi.mjs
import fs from "node:fs";
const ref = (n) => ({ $ref: `#/components/schemas/${n}` });
const json = (schema, description = "OK") => ({ description, content: { "application/json": { schema } } });
const body = (schema) => ({ required: true, content: { "application/json": { schema } } });
const err = { 400: json(ref("Error"), "Bad request"), 401: json(ref("Error"), "Missing, wrong or revoked API key"), 404: json(ref("Error"), "Not found in your brand"), 429: json(ref("Error"), "Rate limit: 120 calls a minute per brand") };
const obj = (properties, required = []) => ({ type: "object", properties, ...(required.length ? { required } : {}) });
const S = { type: "string" }, N = { type: "number" }, I = { type: "integer" }, B = { type: "boolean" };
const spec = {
  openapi: "3.1.0",
  info: { title: "Credexon League client API", version: "1.0.0", description: "Plug Credexon League into a brand's store: catalog, purchases, coupons, shopper sign-in, contests, leaderboards, events and webhooks. Guide: https://credexon-league.onrender.com/developers" },
  servers: [{ url: "https://credexon-league.onrender.com/api/v1" }],
  security: [{ apiKey: [] }],
  paths: {
    "/brand": { get: { summary: "Your brand, look and catalog", responses: { 200: json(ref("Brand")), ...err } } },
    "/brand/catalog": { put: { summary: "Replace the catalog (1–100 products)", requestBody: body(obj({ products: { type: "array", minItems: 1, maxItems: 100, items: ref("Product") } }, ["products"])), responses: { 200: json(obj({ ok: B, products: I, test: B })), ...err } } },
    "/brand/purchases": { post: { summary: "Report an order line (once per orderId + productId)", requestBody: body(obj({ orderId: S, productId: S, email: S, playerId: S, amount: N, couponCode: S }, ["orderId", "productId"])),
      responses: { 200: json(obj({ ok: B, duplicate: B, player: B, credited: { type: "array", items: obj({ contestId: S, points: I }) }, coupon: ref("Coupon"), test: B })), ...err } } },
    "/brand/coupons": { get: { summary: "Check a League coupon code at checkout", parameters: [{ name: "code", in: "query", required: true, schema: S }], responses: { 200: json(ref("Coupon")), ...err } } },
    "/brand/coupons/redeem": { post: { summary: "Mark a coupon used (same orderId again is a safe retry)", requestBody: body(obj({ code: S, orderId: S, amount: N }, ["code"])), responses: { 200: json(ref("Coupon")), 409: json(ref("Error"), "Already used on another order"), ...err } } },
    "/brand/shoppers/token": { post: { summary: "One-time sign-in link for a shopper your store already signed in", requestBody: body(obj({ email: S }, ["email"])), responses: { 200: json(obj({ url: S, expiresAt: I, test: B })), 403: json(ref("Error"), "Admin accounts can't be signed in this way"), ...err } } },
    "/brand/contests": { get: { summary: "Your contests", responses: { 200: json(obj({ contests: { type: "array", items: ref("Contest") } })), ...err } } },
    "/brand/leaderboard": { get: { summary: "Standings of real players", parameters: [{ name: "contestId", in: "query", required: true, schema: S }, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } }],
      responses: { 200: json(obj({ contest: ref("Contest"), leaderboard: { type: "array", items: obj({ rank: I, name: S, points: I, prize: obj({ coins: I, note: S }) }) } })), ...err } } },
    "/brand/events": { get: { summary: "Events feed, oldest first, after a cursor", parameters: [{ name: "after", in: "query", schema: { type: "integer", default: 0 } }, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500, default: 100 } }, { name: "types", in: "query", description: "Comma-separated event types", schema: S }],
      responses: { 200: json(obj({ events: { type: "array", items: ref("Event") }, next: I, hasMore: B, oldestAvailable: { type: ["integer", "null"] } })), ...err } } },
    "/brand/stats": { get: { summary: "Totals for dashboards and invoices", responses: { 200: json(obj({ currency: S, players: I, contests: I, liveContests: I, joins: I, couponsIssued: I, couponsUsed: I, couponOrders: I, couponSales: N, purchases: I, purchaseValue: N })), ...err } } },
  },
  webhooks: {
    event: { post: { summary: "An event you subscribed to in admin → Developers", parameters: [{ name: "X-Credexon-Signature", in: "header", required: true, schema: S, description: "t=<unix seconds>,v1=<hex HMAC-SHA256 of t.body>" }, { name: "X-Credexon-Event", in: "header", schema: S }, { name: "X-Credexon-Delivery", in: "header", schema: S }],
      requestBody: body(ref("Event")), responses: { 200: { description: "Any 2xx within 5 seconds; otherwise retried after 1, 5 and 30 minutes" } } } },
  },
  components: {
    securitySchemes: { apiKey: { type: "http", scheme: "bearer", description: "crx_… (live) or crx_test_… (test: changes nothing)" } },
    schemas: {
      Error: obj({ error: S }, ["error"]),
      Product: obj({ id: { type: "string", pattern: "^[\\w.-]{1,40}$" }, name: { type: "string", maxLength: 60 }, price: N, category: S, details: { type: "string", maxLength: 400 }, emoji: S, url: { type: "string", format: "uri", description: "https link to the product in your store" } }, ["id", "name", "price"]),
      Brand: obj({ id: S, name: S, currency: S, timeZone: S, theme: { type: "object" }, products: { type: "array", items: ref("Product") }, contests: I }),
      Player: { type: ["object", "null"], properties: { id: { type: "string", description: "plr_…: stable for your brand only" }, email: S, name: S } },
      Coupon: obj({ code: S, valid: B, status: { enum: ["issued", "used"] }, source: { enum: ["shop", "prize", "game"] }, reward: S, coins: I, issuedAt: I, usedAt: { type: ["integer", "null"] }, orderId: { type: ["string", "null"] }, player: ref("Player"), duplicate: B, test: B }),
      Contest: obj({ id: S, name: S, status: { enum: ["live", "ended"] }, endsAt: { type: ["integer", "null"] }, players: I, prizes: { type: "array", items: obj({ upTo: I, coins: I, note: S }) }, scoring: { type: "object", additionalProperties: I }, winners: { type: "array", items: obj({ rank: I, name: S, coins: I, reward: S }) } }),
      Event: obj({ id: S, seq: I, type: { enum: ["player.registered", "contest.joined", "quiz.completed", "points.earned", "action.done", "ad.watched", "streak.checkin", "coupon.issued", "prize.won", "coupon.used", "purchase.recorded", "contest.ended", "game.played", "webhook.test"] }, created: I, brandId: S, player: ref("Player"), data: { type: "object" } }),
    },
  },
};
fs.writeFileSync(new URL("../app/openapi.json", import.meta.url), JSON.stringify(spec, null, 2) + "\n");
console.log("app/openapi.json written");
