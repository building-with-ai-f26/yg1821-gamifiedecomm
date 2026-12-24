// Client API v1 (Post-Demo Day Step 6): lets a brand plug Credexon League into its own store.
// Server-to-server only: every call carries the brand's API key (`Authorization: Bearer crx_...`), and the key decides
// the brand, so one brand's key can never read or change another brand. Reference: /developers (app/developers.html).
import crypto from "node:crypto";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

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

// ---- Webhook addresses (B2-8) ----
// The server POSTs to a brand's webhook URL and shows the brand admin the answer, so the URL must never reach Credexon's
// own machine or network: loopback, private, link-local (incl. the cloud metadata address 169.254.169.254), carrier-grade
// NAT, unique-local IPv6 and other special ranges are refused, in any spelling (the URL parser turns 0x7f000001,
// 2130706433 and 127.1 into 127.0.0.1; IPv4-mapped IPv6 like [::ffff:a9fe:a9fe] is checked as the IPv4 inside it).
const NOT_PUBLIC = new net.BlockList();
for (const [a, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4]]) NOT_PUBLIC.addSubnet(a, bits, "ipv4");
// ::/96 covers ::, ::1 and old IPv4-compatible addresses. (No ::ffff:0:0/96 rule: BlockList would match every IPv4 address.)
for (const [a, bits] of [["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 32], ["2001:db8::", 32], ["2002::", 16],
  ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]]) NOT_PUBLIC.addSubnet(a, bits, "ipv6");
export function isPublicAddress(ip) {
  ip = String(ip || "").replace(/^\[|\]$/g, "");
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(ip); // IPv4-mapped IPv6
  if (mapped) ip = mapped[1] || [parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255, parseInt(mapped[3], 16) >> 8, parseInt(mapped[3], 16) & 255].join(".");
  const v = net.isIP(ip);
  return v === 4 ? !NOT_PUBLIC.check(ip, "ipv4") : v === 6 ? !NOT_PUBLIC.check(ip, "ipv6") : false;
}
// Names that only mean something inside a network: localhost and *.localhost, mDNS (.local), cloud-internal names
// (metadata.google.internal), home networks, and one-word names that resolve through the server's own search domains.
const LOCAL_NAME = /^(localhost|.*\.(localhost|local|internal|intranet|lan|home\.arpa))$|^[^.]+$/i;

// Webhook URLs must be https to a public address (http only to this machine when testing locally). A host name is
// also checked at the addresses it resolves to, each time something is sent (safeLookup below), since DNS can change.
export function checkWebhookUrl(raw, { allowLocalHttp = false } = {}) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch { return null; }
  if (u.protocol === "http:" && allowLocalHttp && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return u.href;
  if (u.protocol !== "https:") return null;
  const host = u.hostname.replace(/\.$/, ""); // "localhost." is localhost
  if (net.isIP(host.replace(/^\[|\]$/g, ""))) return isPublicAddress(host) ? u.href : null;
  return LOCAL_NAME.test(host) ? null : u.href;
}

// A dns.lookup that refuses a host name if any address it resolves to is not public, so the connection is only ever
// made to an address that was checked (no DNS rebinding between the check and the connection). resolve: for tests.
export const makeSafeLookup = (resolve = dns.lookup) => (hostname, options, callback) => {
  if (typeof options === "function") [callback, options] = [options, {}];
  resolve(hostname, { ...options, all: true }, (err, list) => {
    if (err) return callback(err);
    if (!list.length || list.some((a) => !isPublicAddress(a.address)))
      return callback(Object.assign(new Error(`${hostname} points to a private network address`), { code: "EPRIVATE" }));
    if (options.all) callback(null, list);
    else callback(null, list[0].address, list[0].family);
  });
};
export const safeLookup = makeSafeLookup();

// POSTs a webhook with Node's own http(s) client (fetch can't check the address it connects to). Resolves with the
// HTTP status; redirects are not followed. local: a dev-only http://localhost address, resolved the usual way.
export function postWebhook(url, { body, headers, timeoutMs = 5000, local = false }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === "https:" ? https : http).request(u, { method: "POST", headers: { ...headers, "Content-Length": Buffer.byteLength(body) }, ...(local ? {} : { lookup: safeLookup }) }, (res) => {
      res.resume(); clearTimeout(timer); resolve(res.statusCode);
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error("No answer in time"), { name: "TimeoutError" })), timeoutMs);
    req.on("error", (e) => { clearTimeout(timer); reject(e); });
    req.end(body);
  });
}
