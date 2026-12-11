// Writes app/openapi.json, the machine-readable client API v1 spec (served at /openapi.json), and app/postman.json, a
// Postman v2.1 collection made from the same spec (served at /postman.json), so the two never drift apart.
// Run after changing the client API: node scripts/make-openapi.mjs   (--check: only say whether the files are current)
import fs from "node:fs";
const ref = (n) => ({ $ref: `#/components/schemas/${n}` });
const json = (schema, description = "OK") => ({ description, content: { "application/json": { schema } } });
// example: the request body Postman fills in (and the guide shows).
const body = (schema, example) => ({ required: true, content: { "application/json": { schema, ...(example ? { example } : {}) } } });
const err = { 400: json(ref("Error"), "Bad request"), 401: json(ref("Error"), "Missing, wrong or revoked API key"), 404: json(ref("Error"), "Not found in your brand"), 429: json(ref("Error"), "Rate limit: 120 calls a minute per brand") };
const obj = (properties, required = []) => ({ type: "object", properties, ...(required.length ? { required } : {}) });
const S = { type: "string" }, N = { type: "number" }, I = { type: "integer" }, B = { type: "boolean" };
const Ext = { type: "string", maxLength: 80, pattern: "^[A-Za-z0-9_.:@-]{1,80}$" }; // the client's own ids (whole numbers are taken as text)
const spec = {
  openapi: "3.1.0",
  info: { title: "Credexon League client API", version: "1.0.0", description: "Plug Credexon League into a brand's store: catalog, purchases, coupons, shopper sign-in, contests, leaderboards, events and webhooks. Guide: https://credexon-league.onrender.com/developers" },
  servers: [{ url: "https://credexon-league.onrender.com/api/v1" }],
  security: [{ apiKey: [] }],
  paths: {
    "/brand": { get: { summary: "Your brand, look and catalog", responses: { 200: json(ref("Brand")), ...err } } },
    "/brand/catalog": { put: { summary: "Replace the catalog (1–100 products)", requestBody: body(obj({ products: { type: "array", minItems: 1, maxItems: 100, items: ref("Product") } }, ["products"]),
      { products: [{ id: "echo-dot", name: "Echo Dot", price: 49.99, category: "Devices", details: "Smart speaker with Alexa", url: "https://www.example.com/p/echo-dot" }] }), responses: { 200: json(obj({ ok: B, products: I, test: B })), ...err } } },
    "/brand/purchases": { post: { summary: "Report an order line (once per orderId + productId)", requestBody: body(obj({ orderId: S, productId: S, email: S, playerId: S, externalId: { type: "string", description: "Your own user id for the shopper (set at sign-in by /brand/shoppers/token)" }, amount: N, couponCode: S }, ["orderId", "productId"]),
        { orderId: "ORD-10045", productId: "echo-dot", externalId: "cust-8812", amount: 49.99 }),
      responses: { 200: json(obj({ ok: B, duplicate: B, player: B, credited: { type: "array", items: obj({ contestId: S, points: I }) }, coupon: ref("Coupon"), test: B })), ...err } } },
    "/brand/coupons": { get: { summary: "Check a League coupon code at checkout", parameters: [{ name: "code", in: "query", required: true, schema: S, example: "CRX-4A1F9C" }], responses: { 200: json(ref("Coupon")), ...err } } },
    "/brand/coupons/redeem": { post: { summary: "Mark a coupon used (same orderId again is a safe retry)", requestBody: body(obj({ code: S, orderId: S, amount: N }, ["code"]), { code: "CRX-4A1F9C", orderId: "ORD-10045", amount: 120.5 }), responses: { 200: json(ref("Coupon")), 409: json(ref("Error"), "Already used on another order"), ...err } } },
    "/brand/shoppers/token": { post: { summary: "One-time sign-in link for a shopper your store already signed in",
      requestBody: body(obj({ email: S, externalId: Ext, vendorId: Ext, adminId: Ext,
        metadata: { type: "object", maxProperties: 10, description: "Up to 10 fields: names up to 40 of A-Z a-z 0-9 _ . -; values text (up to 200), number or true/false. {} clears it", additionalProperties: { type: ["string", "number", "boolean"] } } }, ["email"]),
        { email: "maya@example.com", externalId: "cust-8812", vendorId: "vendor-17", adminId: "seller-204", metadata: { tier: "gold", region: "west" } }),
      responses: { 200: json(obj({ url: S, expiresAt: I, playerId: { type: ["string", "null"], description: "plr_… when the shopper already plays at your brand" }, test: B })), 403: json(ref("Error"), "Admin accounts can't be signed in this way"), 409: json(ref("Error"), "externalId already belongs to another of your players"), ...err } } },
    "/brand/contests": { get: { summary: "Your contests", responses: { 200: json(obj({ contests: { type: "array", items: ref("Contest") } })), ...err } } },
    "/brand/leaderboard": { get: { summary: "Standings of real players", parameters: [{ name: "contestId", in: "query", required: true, schema: S, example: "amazon-league" }, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 }, example: 20 }],
      responses: { 200: json(obj({ contest: ref("Contest"), leaderboard: { type: "array", items: obj({ rank: I, name: S, points: I, prize: obj({ coins: I, note: S }) }) } })), ...err } } },
    "/brand/events": { get: { summary: "Events feed, oldest first, after a cursor", parameters: [{ name: "after", in: "query", schema: { type: "integer", default: 0 }, example: 0 }, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500, default: 100 }, example: 100 }, { name: "types", in: "query", description: "Comma-separated event types", schema: S, example: "purchase.recorded,coupon.used" }],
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
      Brand: obj({ id: S, name: S, externalId: { type: ["string", "null"], description: "Your own id for this brand (vendor id), set by Credexon" }, currency: S, timeZone: S, theme: { type: "object" }, products: { type: "array", items: ref("Product") }, contests: I }),
      Player: { type: ["object", "null"], properties: { id: { type: "string", description: "plr_…: stable for your brand only" }, email: S, name: S, externalId: { type: "string", description: "Your own user id, when a sign-in sent one" } } },
      Context: { type: ["object", "null"], description: "Client context from the shopper's last store sign-in when the event happened", properties: { externalId: { type: ["string", "null"] }, vendorId: { type: ["string", "null"] }, adminId: { type: ["string", "null"] }, metadata: { type: "object" } } },
      Coupon: obj({ code: S, valid: B, status: { enum: ["issued", "used"] }, source: { enum: ["shop", "prize", "game"] }, reward: S, coins: I, issuedAt: I, usedAt: { type: ["integer", "null"] }, orderId: { type: ["string", "null"] }, player: ref("Player"), duplicate: B, test: B }),
      Contest: obj({ id: S, name: S, status: { enum: ["live", "ended"] }, endsAt: { type: ["integer", "null"] }, players: I, prizes: { type: "array", items: obj({ upTo: I, coins: I, note: S }) }, scoring: { type: "object", additionalProperties: I }, winners: { type: "array", items: obj({ rank: I, name: S, coins: I, reward: S }) } }),
      Event: obj({ id: S, seq: I, type: { enum: ["player.registered", "contest.joined", "quiz.completed", "points.earned", "action.done", "ad.watched", "streak.checkin", "coupon.issued", "prize.won", "coupon.used", "purchase.recorded", "contest.ended", "game.played", "webhook.test"] }, created: I, brandId: S, brandExternalId: { type: ["string", "null"] }, player: ref("Player"), context: ref("Context"), data: { type: "object" } }),
    },
  },
};
// Postman v2.1: one request per /api/v1 endpoint, Bearer {{apiKey}}, {{baseUrl}} = the site (paths start with /api/v1).
const site = spec.servers[0].url.replace(/\/api\/v1$/, "");
const postman = {
  info: { name: spec.info.title, description: `${spec.info.description}\n\nSet the collection variables: apiKey (start with a crx_test_ key: it changes nothing) and baseUrl. Keep keys out of shared workspaces.`, schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
  auth: { type: "bearer", bearer: [{ key: "token", value: "{{apiKey}}", type: "string" }] },
  variable: [{ key: "baseUrl", value: site, type: "string" }, { key: "apiKey", value: "crx_test_paste_your_key_here", type: "string" }],
  item: Object.entries(spec.paths).flatMap(([p, ops]) => Object.entries(ops).map(([method, op]) => {
    const query = (op.parameters || []).filter((x) => x.in === "query").map((x) => ({ key: x.name, value: String(x.example ?? x.schema.default ?? ""), ...(x.required ? {} : { disabled: true }), ...(x.description ? { description: x.description } : {}) }));
    const ex = op.requestBody?.content["application/json"].example;
    const on = query.filter((q) => !q.disabled), raw = `{{baseUrl}}/api/v1${p}` + (on.length ? "?" + on.map((q) => `${q.key}=${q.value}`).join("&") : "");
    return { name: op.summary, request: { method: method.toUpperCase(), description: `${method.toUpperCase()} /api/v1${p}. Guide: ${site}/developers`,
      header: op.requestBody ? [{ key: "Content-Type", value: "application/json" }] : [],
      url: { raw, host: ["{{baseUrl}}"], path: ["api", "v1", ...p.split("/").filter(Boolean)], ...(query.length ? { query } : {}) },
      ...(op.requestBody ? { body: { mode: "raw", raw: JSON.stringify(ex ?? {}, null, 2), options: { raw: { language: "json" } } } } : {}) } };
  })),
};
const out = { "../app/openapi.json": spec, "../app/postman.json": postman };
const check = process.argv.includes("--check");
let stale = 0;
for (const [file, data] of Object.entries(out)) {
  const url = new URL(file, import.meta.url), text = JSON.stringify(data, null, 2) + "\n";
  if (!check) { fs.writeFileSync(url, text); console.log(`${file.slice(3)} written`); continue; }
  const now = fs.existsSync(url) ? fs.readFileSync(url, "utf8") : "";
  if (now !== text) { stale++; console.log(`${file.slice(3)} is out of date: run node scripts/make-openapi.mjs`); }
}
if (check) { if (stale) process.exit(1); console.log("app/openapi.json and app/postman.json are current"); }
