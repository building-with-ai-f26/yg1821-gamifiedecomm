// Credexon League client API v1: single-file Node.js client (Node 18+, no dependencies).
// Download: https://credexon-league.onrender.com/sdk/credexon.mjs · Guide: https://credexon-league.onrender.com/developers
//
// SERVER-SIDE ONLY. An API key is your brand's full credential: keep it in an environment variable on your server and
// never send it to a browser, a mobile app or a shared workspace. Start with a test key (crx_test_…): it checks your
// requests and answers like a live key, but changes nothing.
//
//   import { CredexonClient, verifyWebhook } from "./credexon.mjs";
//   const credexon = new CredexonClient({ apiKey: process.env.CREDEXON_API_KEY });
//   const brand = await credexon.brand();
//   await credexon.reportPurchase({ orderId: "ORD-10045", productId: "echo-dot", externalId: "cust-8812", amount: 49.99 });
//
// Retries: 429 (rate limit), 502, 503 and 504 answers, timeouts and network errors are retried up to 3 times, waiting
// for the Retry-After header when the server sends one (otherwise 1 s, 2 s, 4 s). A purchase is safe to retry: it counts
// once per orderId + productId. A coupon redeem is safe to retry only WITH an orderId (the same orderId again answers
// duplicate: true); without one, redeemCoupon retries only a 429 (refused before anything changed), because after a lost
// answer a second try would get 409 "Coupon already used" for a redeem that worked.
// Any other error throws a CredexonError with .status (0 for network errors), .body and .retryAfter.
//
// ---------------------------------------------------------------------------------------------------------------------
// Example: the endpoint for the embed's data-play-url-endpoint (plain node:http, no framework). The widget POSTs JSON
// {brand, contestId} to it from YOUR page with the shopper's own cookies; answer {"url": "<one-time sign-in link>"}.
//
//   import http from "node:http";
//   // The widget gives up after 8 s, so this client must answer well before that: one 5 s try, no retries.
//   const credexon = new CredexonClient({ apiKey: process.env.CREDEXON_API_KEY, timeoutMs: 5000, maxRetries: 0 });
//   const SITE = "https://www.your-store.com";                     // your own origin: no open CORS
//   http.createServer(async (req, res) => {
//     if (req.method !== "POST" || req.url !== "/credexon/play-url") { res.writeHead(404); return res.end(); }
//     const origin = req.headers.origin;
//     if ((origin && origin !== SITE) || !String(req.headers["content-type"] || "").startsWith("application/json")) {
//       res.writeHead(403); return res.end();                     // only your own pages, only JSON
//     }
//     const shopper = await yourSignedInShopper(req);             // YOUR store's session (your cookie), never the body
//     if (!shopper || !shopper.emailVerified) { res.writeHead(401); return res.end(); }
//     try {
//       const { url } = await credexon.shopperLink({ email: shopper.email, externalId: shopper.id });
//       res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
//       res.end(JSON.stringify({ url }));                         // a fresh link per click: it works once, 15 minutes
//     } catch (e) {
//       res.writeHead(502); res.end();                            // the widget then sends the shopper to normal sign-in
//     }
//   }).listen(8080);
//
// Example: a webhook receiver. Verify the RAW body (the exact bytes received), not re-serialised JSON.
//
//   http.createServer((req, res) => {
//     const chunks = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => {
//       const raw = Buffer.concat(chunks);
//       if (!verifyWebhook(process.env.CREDEXON_WEBHOOK_SECRET, raw, req.headers["x-credexon-signature"])) {
//         res.writeHead(400); return res.end();
//       }
//       res.writeHead(200); res.end();                            // answer within 5 seconds, then do the work
//       const event = JSON.parse(raw);                            // events can repeat: skip an event.id you've handled
//     });
//   }).listen(8081);
// ---------------------------------------------------------------------------------------------------------------------
import crypto from "node:crypto";

export const VERSION = "1.0.0";
export const DEFAULT_BASE_URL = "https://credexon-league.onrender.com";
const RETRY_STATUS = new Set([429, 502, 503, 504]);

export class CredexonError extends Error {
  constructor(message, { status = 0, body = null, retryAfter = null, method = "", path = "" } = {}) {
    super(message);
    this.name = "CredexonError";
    this.status = status; this.body = body; this.retryAfter = retryAfter; this.method = method; this.path = path;
  }
}

// Retry-After is seconds ("30") or an HTTP date. Returns milliseconds, or null when absent or unreadable.
function retryAfterMs(value) {
  if (value == null || value === "") return null;
  if (/^\d+$/.test(String(value).trim())) return Number(value) * 1000;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : Math.max(0, t - Date.now());
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class CredexonClient {
  /**
   * @param {object} o
   * @param {string} o.apiKey       crx_… (live) or crx_test_… (test). Server-side only.
   * @param {string} [o.baseUrl]    the site, e.g. https://credexon-league.onrender.com (a trailing /api/v1 is fine)
   * @param {number} [o.timeoutMs]  per try (default 10 s)
   * @param {number} [o.maxRetries] retries after the first try (default 3)
   * @param {number} [o.maxWaitMs]  longest wait between tries (default 60 s); a longer Retry-After throws instead
   */
  constructor({ apiKey, baseUrl = DEFAULT_BASE_URL, timeoutMs = 10_000, maxRetries = 3, maxWaitMs = 60_000, fetch: fetchFn = globalThis.fetch } = {}) {
    if (typeof window !== "undefined" && typeof document !== "undefined") throw new Error("CredexonClient is server-side only: never put an API key in a web page");
    if (!/^crx_[\w-]{20,}$/.test(String(apiKey || ""))) throw new Error("apiKey must be a Credexon API key (crx_… or crx_test_…)");
    if (typeof fetchFn !== "function") throw new Error("fetch is missing: use Node 18 or newer");
    Object.defineProperty(this, "apiKey", { value: apiKey, enumerable: false }); // kept out of console.log / JSON
    this.baseUrl = String(baseUrl).replace(/\/+$/, "").replace(/\/api\/v1$/, "");
    this.timeoutMs = timeoutMs; this.maxRetries = Math.max(0, Math.min(Number(maxRetries) || 0, 3)); this.maxWaitMs = maxWaitMs;
    this.fetch = fetchFn;
  }

  /** Any /api/v1 call. path starts with "/brand". query: object (undefined/null values are left out).
   *  safeToRetry: false retries only a 429 (refused before anything changed), never a timeout, network error or 5xx. */
  async request(method, path, { query, body, safeToRetry = true } = {}) {
    const url = new URL(this.baseUrl + "/api/v1" + path);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    const headers = { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json", "User-Agent": `credexon-node/${VERSION}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    for (let attempt = 0; ; attempt++) {
      let res, data = null, text = "";
      try {
        res = await this.fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs) });
        text = await res.text();
      } catch (e) {
        const what = e?.name === "TimeoutError" || e?.name === "AbortError" ? `timed out after ${this.timeoutMs} ms` : `network error: ${e?.message || e}`;
        if (safeToRetry && attempt < this.maxRetries) { await sleep(1000 * 2 ** attempt); continue; }
        throw new CredexonError(`Credexon ${method} ${path} ${what}`, { method, path });
      }
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      if (res.ok) return data;
      const wait = retryAfterMs(res.headers.get("retry-after"));
      if (RETRY_STATUS.has(res.status) && (safeToRetry || res.status === 429) && attempt < this.maxRetries && (wait ?? 0) <= this.maxWaitMs) { await sleep(wait ?? 1000 * 2 ** attempt); continue; }
      const msg = data && typeof data.error === "string" ? data.error : text.slice(0, 200) || res.statusText;
      throw new CredexonError(`Credexon ${method} ${path} failed (${res.status}): ${msg}`, { status: res.status, body: data ?? text, retryAfter: wait == null ? null : Math.ceil(wait / 1000), method, path });
    }
  }

  /** GET /brand: your brand, look, currency and catalog. */
  brand() { return this.request("GET", "/brand"); }
  /** PUT /brand/catalog: replace the whole catalog (1–100 products: {id, name, price, category?, details?, emoji?, url?}). */
  syncCatalog(products) { return this.request("PUT", "/brand/catalog", { body: { products } }); }
  /** POST /brand/purchases: one order line {orderId, productId, and ONE of playerId, externalId or email, amount?, couponCode?}.
   *  Only the first identifier present is used (playerId, else externalId, else email), with no fallback. externalId matches
   *  only your players whose externalId you set, with a sign-in link or POST /brand/shoppers/context (shopperLink or
   *  updateShopperContext); otherwise send email. couponCode takes
   *  only League CRX-/WIN- codes: any other code makes the whole call 404 and the line isn't recorded. */
  reportPurchase(line) { return this.request("POST", "/brand/purchases", { body: line }); }
  /** GET /brand/coupons?code=: check a League coupon at checkout. */
  getCoupon(code) { return this.request("GET", "/brand/coupons", { query: { code } }); }
  /** POST /brand/coupons/redeem: {code, orderId?, amount?}. Same orderId again answers duplicate: true. Send an orderId:
   *  without one a lost answer can't be retried safely, so only a 429 is retried and a timeout throws (check with getCoupon). */
  redeemCoupon({ code, orderId, amount } = {}) { return this.request("POST", "/brand/coupons/redeem", { body: { code, orderId, amount }, safeToRetry: !!orderId }); }
  /** GET /brand/events: {after?, limit?, types? (array or comma-separated)}. Save `next` and pass it as `after` next time. */
  events({ after, limit, types } = {}) { return this.request("GET", "/brand/events", { query: { after, limit, types: Array.isArray(types) ? types.join(",") : types } }); }
  /** GET /brand/stats: totals for dashboards and invoices. */
  stats() { return this.request("GET", "/brand/stats"); }
  /** POST /brand/shoppers/token: one-time sign-in link {email, externalId?, vendorId?, adminId?, metadata?} → {url, expiresAt, playerId}. */
  shopperLink(shopper) { return this.request("POST", "/brand/shoppers/token", { body: typeof shopper === "string" ? { email: shopper } : shopper }); }
  /** POST /brand/shoppers/signout: call when the shopper signs out of your store. {playerId | externalId | email} (or an
   *  email string) → {ok, sessionsEnded, linksCancelled}. Ends only sessions your sign-in links started; 0 for strangers. */
  signOutShopper(shopper) { return this.request("POST", "/brand/shoppers/signout", { body: typeof shopper === "string" ? { email: shopper } : shopper }); }
  /** POST /brand/shoppers/context: change your ids for one of your players {playerId | email | externalId, externalId?,
   *  vendorId?, adminId?, metadata?} → {ok, player}. Named by playerId, else email, else externalId (sent alone, it only
   *  names the player). Fields left out are kept; metadata is replaced as a whole. 404 not your player, 409 id taken. */
  updateShopperContext(update) { return this.request("POST", "/brand/shoppers/context", { body: update }); }
  /** GET /brand/players: one of your players by {playerId | externalId | email} (first one given) → the player object
   *  events carry, with your full context. Throws CredexonError with status 404 when they aren't one of your players. */
  findPlayer({ playerId, externalId, email } = {}) { return this.request("GET", "/brand/players", { query: { playerId, externalId, email } }); }
  /** GET /brand/contests. */
  contests() { return this.request("GET", "/brand/contests"); }
  /** GET /brand/leaderboard: standings of real players (limit 1–100, default 20). */
  leaderboard(contestId, { limit } = {}) { return this.request("GET", "/brand/leaderboard", { query: { contestId, limit } }); }
}

// Webhook signatures, exactly as Credexon makes them: X-Credexon-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of
// "<t>.<raw body>" with your signing secret (whsec_…)>. rawBody: the exact bytes received (Buffer or string).
export function signWebhook(secret, rawBody, t = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac("sha256", String(secret)).update(Buffer.concat([Buffer.from(`${t}.`), Buffer.from(rawBody)])).digest("hex");
  return `t=${t},v1=${v1}`;
}
/** True when the signature is valid and its timestamp is within toleranceSec of now (rejects replays). Constant-time. */
export function verifyWebhook(secret, rawBody, signatureHeader, toleranceSec = 300) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(signatureHeader || ""));
  if (!secret || rawBody == null || !m || Math.abs(Date.now() / 1000 - Number(m[1])) > toleranceSec) return false;
  const want = signWebhook(secret, rawBody, Number(m[1])).split("v1=")[1];
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2]));
}
