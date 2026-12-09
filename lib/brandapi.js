// Client API v1 (Post-Demo Day Step 6): lets a brand plug Credexon League into its own store.
// Server-to-server only: every call carries the brand's API key (`Authorization: Bearer crx_...`), and the key decides
// the brand, so one brand's key can never read or change another brand. Reference: /developers (app/developers.html).
import crypto from "node:crypto";

export const KEY_PREFIX = "crx_";
// Test keys (crx_test_…) check requests and answer like live keys but change nothing.
export const newApiKey = (test = false) => KEY_PREFIX + (test ? "test_" : "") + crypto.randomBytes(24).toString("base64url");
export const hashKey = (k) => crypto.createHash("sha256").update(String(k)).digest("hex");
export const newWebhookSecret = () => "whsec_" + crypto.randomBytes(24).toString("base64url");

// Webhook signature: HMAC-SHA256 of "<timestamp>.<raw body>" with the brand's webhook secret.
// Header: X-Credexon-Signature: t=<unix seconds>,v1=<hex>. Receivers recompute it and reject old timestamps (replays).
export function signWebhook(secret, body, t = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${v1}`;
}
export function verifyWebhook(secret, body, header, toleranceSec = 300) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header || "");
  if (!m || Math.abs(Date.now() / 1000 - Number(m[1])) > toleranceSec) return false;
  const want = signWebhook(secret, body, Number(m[1])).split("v1=")[1];
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2]));
}

// Webhook URLs must be https (http only to this machine when testing locally), never private network addresses.
export function checkWebhookUrl(raw, { allowLocalHttp = false } = {}) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch { return null; }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol === "http:" && allowLocalHttp && local) return u.href;
  if (u.protocol !== "https:" || local) return null;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.)/.test(u.hostname) || u.hostname.endsWith(".internal")) return null;
  return u.href;
}
