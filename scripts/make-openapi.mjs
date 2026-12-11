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
const Meta = { type: "object", maxProperties: 10, description: "Up to 10 fields: names up to 40 of A-Z a-z 0-9 _ . -; values text (up to 200), number or true/false. {} clears it", additionalProperties: { type: ["string", "number", "boolean"] } };
// Naming one of your players (shopper sign-out, context and lookup).
const Who = { playerId: { type: "string", description: "plr_… from an event, a coupon or the lookup" }, externalId: { ...Ext, description: "Your own user id for the shopper" }, email: { type: "string", description: "Matched only among your brand's players" } };
// Each operation's description says which integration level needs it (the guide's "Integration levels").
const D = {
  brand: "Optional at every level: a quick check that a key works, and your brand's look, currency, catalog and externalId (vendor id).",
  catalog: "Level 1, required for purchase points: send your products with YOUR product ids once, and again when they change. Products added in the admin get random ids, so purchases reported with your ids would 404 without this sync. At most 100 products, because every product goes into the AI quiz prompt. Ids are never shortened: an id over 40 characters, or with other characters than A-Z a-z 0-9 _ . -, answers 400 naming the product, and nothing is saved.",
  purchases: "Level 1, required for purchase points. One call per paid order line. The shopper is found by the first identifier present, with no fallback: playerId, else externalId, else email, only among your brand's players. externalId matches only shoppers who signed in through a /brand/shoppers/token link that carried it, so a store without Level 2 sign-in should send email. couponCode takes only League CRX-/WIN- codes of your brand: any other code (your own discount codes, game code-pool codes) answers 404 and the order line isn't recorded. Check and redeem League coupons first: one already used elsewhere still answers 200 here, with coupon.error. Your first live key (even one used only for sign-in) switches off tap-to-claim purchases and referrals in the League app.",
  couponCheck: "Level 1, required if you accept League coupons at checkout: check the code before applying the discount.",
  couponRedeem: "Level 1, required if you accept League coupons: claim the coupon with your orderId as the last step before confirming the order. 409 = used on another order, so don't apply the discount. Reporting the same couponCode and orderId to /brand/purchases afterwards is a safe duplicate.",
  token: "Level 2, required for shopper sign-in (SSO). Call it from your server when the shopper clicks Play (the embed's data-play-url-endpoint), never at page load: the link works once and lasts 15 minutes; the shopper taps \"Sign me in\" once the first time, and no tap is needed while this browser is already signed in to your League as that shopper. Optional client context externalId, vendorId, adminId (up to 80 of A-Z a-z 0-9 _ . : @ -; whole numbers are taken as text) and metadata is put on the shopper's wallet at your brand when they sign in: each field sent replaces the stored one, fields not sent are kept, metadata is replaced as a whole and {} clears it. It comes back as player.externalId and context on your events and webhooks, and nowhere else. playerId is returned when the shopper already plays at your brand. Credexon staff and brand admins of any brand get 403. Sign-in needs a live key, and the first live key switches off tap-to-claim purchases and referrals: without Level 1 purchase reports, purchases and referrals stop earning points.",
  signout: "Level 2, optional: call it when the shopper signs out of your store. Ends the shopper's League sessions that came from YOUR sign-in links and cancels your unused links for them; sessions from other brands' stores and the shopper's own email sign-ins are left alone. Name the shopper with playerId, externalId or email (the first one sent, no fallback). Someone who isn't one of your players gets the same answer as a player with nothing to end: sessionsEnded 0. Named by email, it also ends a session your link started before the shopper's League page first loaded. Test keys count and change nothing.",
  context: "Optional at every level: change your ids and metadata for one of your players outside a sign-in (for example a shopper who signed in with an email code, or a vendor change). Same checks and per-field merge as /brand/shoppers/token: each field sent replaces the stored one, fields not sent are kept, metadata is replaced as a whole and {} clears it; an externalId can be changed but not removed. Name the player with playerId, else email, else externalId (an externalId sent alone only names the player and isn't changed). 404 when they aren't one of your players; 409 when another of your players has the new externalId. Test keys answer what would be stored and change nothing.",
  players: "Optional at every level: find one of your players by playerId, externalId or email (the first one sent, no fallback). Answers the same player object events carry, with your full context for them. 404 when they aren't one of your players (other brands' shoppers are never revealed).",
  contests: "Level 3, optional reporting.",
  leaderboard: "Level 3, optional reporting: real players only, names and points, no emails.",
  events: "Level 2 (one of webhooks or this feed) and Level 3. Every event of your brand, oldest first, with brandExternalId (your vendor id), player (with externalId when known) and context (the shopper's externalId, vendorId, adminId and metadata as they were when the event happened). The feed keeps the newest 50,000 events across all brands: poll at least daily.",
  stats: "Level 3, optional reporting: the totals shown in the admin's Developers tab.",
  webhook: "Level 2 (one of webhooks or the events feed). Same body as the events feed, including brandExternalId and context. Verify X-Credexon-Signature on the raw body.",
};
const spec = {
  openapi: "3.1.0",
  info: { title: "Credexon League client API", version: "1.0.0", description: "Plug Credexon League into a brand's store: catalog, purchases, coupons, shopper sign-in, contests, leaderboards, events and webhooks. Guide: https://credexon-league.onrender.com/developers" },
  servers: [{ url: "https://credexon-league.onrender.com/api/v1" }],
  security: [{ apiKey: [] }],
  paths: {
    "/brand": { get: { summary: "Your brand, look and catalog", description: D.brand, responses: { 200: json(ref("Brand")), ...err } } },
    "/brand/catalog": { put: { summary: "Replace the catalog (1–100 products)", description: D.catalog, requestBody: body(obj({ products: { type: "array", minItems: 1, maxItems: 100, items: ref("Product") } }, ["products"]),
      { products: [{ id: "echo-dot", name: "Echo Dot", price: 49.99, category: "Devices", details: "Smart speaker with Alexa", url: "https://www.example.com/p/echo-dot" }] }), responses: { 200: json(obj({ ok: B, products: I, test: B })), ...err } } },
    "/brand/purchases": { post: { summary: "Report an order line (once per orderId + productId)", description: D.purchases, requestBody: body(obj({ orderId: S, productId: { type: "string", description: "An id from your synced catalog (404 otherwise)" }, email: { type: "string", description: "Matched only among your brand's players" }, playerId: { type: "string", description: "plr_… from an event, a coupon or a crx_pid link parameter (editable by the shopper: prefer email or externalId)" }, externalId: { ...Ext, description: "Your own user id for the shopper. Matches only shoppers who signed in through a /brand/shoppers/token link that carried it (and only among your brand's players); used instead of email when both are sent, with no fallback" }, amount: N, couponCode: { type: "string", description: "A League coupon of your brand (CRX- or WIN- code) used on this order. Only League codes: any other code (your own discount codes, game code-pool codes) makes the whole call 404 and the order line isn't recorded, so leave couponCode out for those. A League coupon already used on another order still answers 200, with coupon.error: check and redeem it at checkout first" } }, ["orderId", "productId"]),
        { orderId: "ORD-10045", productId: "echo-dot", externalId: "cust-8812", amount: 49.99 }),
      responses: { 200: json(obj({ ok: B, duplicate: B, player: { type: "boolean", description: "true when one of your brand's players matched" }, credited: { type: "array", items: obj({ contestId: S, points: I }) }, coupon: { ...ref("Coupon"), description: "Present when couponCode was sent; has error instead of the coupon fields when it couldn't be redeemed" }, test: B })), ...err } } },
    "/brand/coupons": { get: { summary: "Check a League coupon code at checkout", description: D.couponCheck, parameters: [{ name: "code", in: "query", required: true, schema: S, example: "CRX-4A1F9C" }], responses: { 200: json(ref("Coupon")), ...err } } },
    "/brand/coupons/redeem": { post: { summary: "Mark a coupon used (same orderId again is a safe retry)", description: D.couponRedeem, requestBody: body(obj({ code: S, orderId: S, amount: N }, ["code"]), { code: "CRX-4A1F9C", orderId: "ORD-10045", amount: 120.5 }), responses: { 200: json(ref("Coupon")), 409: json(ref("Error"), "Already used on another order"), ...err } } },
    "/brand/shoppers/token": { post: { summary: "One-time sign-in link for a shopper your store already signed in", description: D.token,
      requestBody: body(obj({ email: { type: "string", description: "The shopper's email, verified by your store" }, externalId: { ...Ext, description: "Your own user id for the shopper. Purchases can then be reported by externalId" }, vendorId: { ...Ext, description: "Your id for the vendor or store the shopper came from" }, adminId: { ...Ext, description: "Your id for the admin, seller or agent behind the shopper" },
        metadata: Meta }, ["email"]),
        { email: "maya@example.com", externalId: "cust-8812", vendorId: "vendor-17", adminId: "seller-204", metadata: { tier: "gold", region: "west" } }),
      responses: { 200: json(obj({ url: { type: "string", description: "Live key: a one-time /auth/verify link (15 minutes; one \"Sign me in\" tap the first time, no tap while this browser is already signed in to your League as that shopper). Test key: your brand's League page, not a sign-in link" }, expiresAt: I, playerId: { type: ["string", "null"], description: "plr_… when the shopper already plays at your brand" }, test: B })), 403: json(ref("Error"), "Credexon staff and brand admin accounts (of any brand) can't be signed in this way: test with a non-admin shopper email"), 409: json(ref("Error"), "externalId already belongs to another of your players"), ...err } } },
    "/brand/shoppers/signout": { post: { summary: "Sign a shopper out of the League sessions your store started", description: D.signout,
      requestBody: body(obj(Who), { externalId: "cust-8812" }),
      responses: { 200: json(obj({ ok: B, sessionsEnded: { type: "integer", description: "League sessions from your sign-in links that were ended" }, linksCancelled: { type: "integer", description: "Your unused sign-in links for the shopper that were cancelled" }, test: B })), ...err } } },
    "/brand/shoppers/context": { post: { summary: "Update your ids and metadata for one of your players", description: D.context,
      requestBody: body(obj({ playerId: Who.playerId, email: Who.email, externalId: { ...Ext, description: "The new externalId when playerId or email names the player; sent alone, it names the player and isn't changed" }, vendorId: { ...Ext, description: "Your id for the vendor or store" }, adminId: { ...Ext, description: "Your id for the admin, seller or agent (free text: not linked to League admin accounts)" }, metadata: Meta }),
        { email: "maya@example.com", vendorId: "vendor-18", metadata: { tier: "platinum" } }),
      responses: { 200: json(obj({ ok: B, player: ref("Player"), test: B })), 409: json(ref("Error"), "externalId already belongs to another of your players"), ...err } } },
    "/brand/players": { get: { summary: "Look up one of your players", description: D.players,
      parameters: [{ name: "externalId", in: "query", description: "Your own user id for the shopper", schema: S, example: "cust-8812" }, { name: "email", in: "query", description: "Matched only among your brand's players", schema: S, example: "maya@example.com" }, { name: "playerId", in: "query", description: "plr_… id", schema: S, example: "plr_3f9a1c2b7d4e5f60" }],
      responses: { 200: json(ref("Player")), ...err } } },
    "/brand/contests": { get: { summary: "Your contests", description: D.contests, responses: { 200: json(obj({ contests: { type: "array", items: ref("Contest") } })), ...err } } },
    "/brand/leaderboard": { get: { summary: "Standings of real players", description: D.leaderboard, parameters: [{ name: "contestId", in: "query", required: true, schema: S, example: "amazon-league" }, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 }, example: 20 }],
      responses: { 200: json(obj({ contest: ref("Contest"), leaderboard: { type: "array", items: obj({ rank: I, name: S, points: I, prize: obj({ coins: I, note: S }) }) } })), ...err } } },
    "/brand/events": { get: { summary: "Events feed, oldest first, after a cursor", description: D.events, parameters: [{ name: "after", in: "query", schema: { type: "integer", default: 0 }, example: 0 }, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500, default: 100 }, example: 100 }, { name: "types", in: "query", description: "Comma-separated event types", schema: S, example: "purchase.recorded,coupon.used" }],
      responses: { 200: json(obj({ events: { type: "array", items: ref("Event") }, next: I, hasMore: B, oldestAvailable: { type: ["integer", "null"] } })), ...err } } },
    "/brand/stats": { get: { summary: "Totals for dashboards and invoices", description: D.stats, responses: { 200: json(obj({ currency: S, players: I, contests: I, liveContests: I, joins: I, couponsIssued: I, couponsUsed: I, couponOrders: I, couponSales: N, purchases: I, purchaseValue: N })), ...err } } },
  },
  webhooks: {
    event: { post: { summary: "An event you subscribed to in admin → Developers", description: D.webhook, parameters: [{ name: "X-Credexon-Signature", in: "header", required: true, schema: S, description: "t=<unix seconds>,v1=<hex HMAC-SHA256 of t.body>" }, { name: "X-Credexon-Event", in: "header", schema: S }, { name: "X-Credexon-Delivery", in: "header", schema: S }],
      requestBody: body(ref("Event")), responses: { 200: { description: "Any 2xx within 5 seconds; otherwise retried after 1, 5 and 30 minutes" } } } },
  },
  components: {
    securitySchemes: { apiKey: { type: "http", scheme: "bearer", description: "crx_… (live) or crx_test_… (test: changes nothing)" } },
    schemas: {
      Error: obj({ error: S }, ["error"]),
      Product: obj({ id: { type: "string", pattern: "^[\\w.-]{1,40}$" }, name: { type: "string", maxLength: 60 }, price: N, category: S, details: { type: "string", maxLength: 400 }, emoji: S, url: { type: "string", format: "uri", description: "https link to the product in your store" } }, ["id", "name", "price"]),
      Brand: obj({ id: S, name: S, externalId: { type: ["string", "null"], description: "Your own id for this brand (vendor id), set by Credexon staff; also brandExternalId on every event and webhook" }, currency: S, symbol: S, market: S, timeZone: S, theme: { type: "object" }, storeConnected: { type: "boolean", description: "true once the brand has a live key: the League app then stops offering tap-to-claim purchases and referrals" }, paused: B, products: { type: "array", items: ref("Product") }, contests: I }),
      Player: { type: ["object", "null"], description: "One of your players as your brand sees them now, with your current context for them", properties: { id: { type: "string", description: "plr_…: stable for your brand only" }, email: S, name: { type: "string", description: "The name other players see (\"Player 12345\" until they pick one)" }, externalId: { type: ["string", "null"], description: "Your own user id, when a sign-in or context update sent one" }, vendorId: { type: ["string", "null"] }, adminId: { type: ["string", "null"] }, metadata: { type: "object" } } },
      Context: { type: ["object", "null"], description: "Client context from the shopper's last store sign-in when the event happened", properties: { externalId: { type: ["string", "null"] }, vendorId: { type: ["string", "null"] }, adminId: { type: ["string", "null"] }, metadata: { type: "object" } } },
      Coupon: obj({ code: S, valid: B, status: { enum: ["issued", "used"] }, source: { enum: ["shop", "prize", "game"] }, reward: S, coins: I, issuedAt: I, usedAt: { type: ["integer", "null"] }, orderId: { type: ["string", "null"] }, player: ref("Player"), duplicate: B, test: B }),
      Contest: obj({ id: S, name: S, status: { enum: ["live", "ended"] }, startsAt: { type: ["integer", "null"] }, endsAt: { type: ["integer", "null"] }, players: I, prizes: { type: "array", items: obj({ upTo: I, coins: I, note: S }) }, scoring: { type: "object", additionalProperties: I }, winners: { type: "array", items: obj({ rank: I, name: S, coins: I, reward: S }) } }),
      Event: obj({ id: S, seq: I, type: { enum: ["player.registered", "contest.joined", "quiz.completed", "points.earned", "action.done", "ad.watched", "streak.checkin", "coupon.issued", "prize.won", "coupon.used", "purchase.recorded", "contest.ended", "game.played", "webhook.test"] }, created: I, brandId: S, brandExternalId: { type: ["string", "null"], description: "Your vendor id for the brand (GET /brand → externalId), or null" }, player: ref("Player"), context: ref("Context"), data: { type: "object" } }),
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
    return { name: op.summary, request: { method: method.toUpperCase(), description: `${method.toUpperCase()} /api/v1${p}. ${op.description ? op.description + " " : ""}Guide: ${site}/developers`,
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
