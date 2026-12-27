// Email magic-link sign-in helpers.
// How it works: a player enters their email -> we email a 4-digit code (valid 10 min) and a one-time link (valid 15 min) ->
// typing the code or opening the link creates a session -> an HttpOnly cookie identifies them on every request.
// Only SHA-256 hashes of link tokens and session tokens are stored, so a database leak can't be used to sign in.
import crypto from "node:crypto";

export const SESSION_COOKIE = "crx_sid";
// Brand admins get their own cookie, so signing in to /admin never swaps the player account open in the same browser.
export const ADMIN_COOKIE = "crx_admin";
export const LOGIN_TOKEN_TTL_MS = 15 * 60 * 1000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// 4-digit sign-in code, sent in the same email as the link so players can sign in without leaving the tab.
// Only 10,000 codes exist, so each code expires in 10 minutes and stops working after CODE_TRIES wrong guesses.
export const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
export const CODE_TRIES = 5;
// And at most this many wrong codes per email per day across all its codes (B1-7); then only the emailed link works.
export const CODE_WRONG_PER_DAY = 10;
export const newCode = () => String(crypto.randomInt(0, 10000)).padStart(4, "0");
// The code is hashed with the email, so a stored hash only matches that one email's code.
export const hashCode = (email, code) => crypto.createHash("sha256").update(`${email}:${String(code).trim()}`).digest("hex");
export const sameHash = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

export const newToken = () => crypto.randomBytes(32).toString("base64url");
export const hashToken = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");

export function normalizeEmail(raw) {
  const email = String(raw || "").trim().toLowerCase();
  // Simple, strict enough check: something@something.tld, no spaces, sensible length.
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return null;
  // No control characters or half of a 2-part character: one in a stored email stopped every save on Postgres (B3-1).
  if (/[\u0000-\u001f\u007f]/.test(email) || !email.isWellFormed()) return null;
  return email;
}

export function parseCookies(header = "") {
  const out = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* a damaged cookie counts as none */ }
  }
  return out;
}

export function sessionCookie(token, { secure, maxAgeMs, name = SESSION_COOKIE }) {
  return [
    `${name}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly", // page JavaScript can't read it (protects against stolen cookies via XSS)
    "SameSite=Lax", // not sent on cross-site POSTs (protects against CSRF)
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
    secure ? "Secure" : "", // HTTPS only in production
  ].filter(Boolean).join("; ");
}

// Sends the sign-in email with Brevo's API. Without BREVO_API_KEY (local dev) it prints the link instead.
// invite: { brand, page } = a new brand admin's invitation. It carries no code: the box to type one in opens only after
// "Email me a sign-in code" on /admin, which sends a new one.
export async function sendMagicLink({ to, link, code, brand = "Credexon", invite }) {
  const key = (process.env.BREVO_API_KEY || "").trim(); // trim: a pasted key often carries a stray space or newline
  if (!key) {
    // Never log sign-in links in production: anyone who can read the logs could use them to sign in.
    if (process.env.NODE_ENV === "production") throw new Error("BREVO_API_KEY is not set on the live server");
    console.log(`[auth] No BREVO_API_KEY set. ${code ? `Sign-in code for ${to}: ${code}` : `Invitation for ${to}`}\n  link: ${link}`);
    return { sent: false };
  }
  const from = (process.env.MAIL_FROM || "").trim();
  if (!from) throw new Error("MAIL_FROM is not set");
  brand = String(brand).replace(/[<>&"']/g, ""); // brand name is admin-editable: keep it out of the HTML markup
  const name = String(invite?.brand || ""), page = invite?.page, safe = name.replace(/[<>&"']/g, (x) => `&#${x.charCodeAt(0)};`);
  const mail = invite ? {
    subject: `You can now manage the ${name} League on Credexon`,
    textContent: `Credexon has set you up to manage the ${name} League: its contests, prizes, Rewards Shop and players.\n\nOpen this link within 15 minutes to sign in: ${link}\n\nLater, or on another device: go to ${page}, type this email address and choose "Email me a sign-in code".\n\nIf you didn't expect this, ignore this email.`,
    htmlContent: `<p>Credexon has set you up to manage the <b>${safe} League</b>: its contests, prizes, Rewards Shop and players.</p><p><a href="${link}">Sign in to your admin panel</a> (this link works once, for 15 minutes)</p><p>Later, or on another device: go to <a href="${page}">${page}</a>, type this email address and choose "Email me a sign-in code".</p><p style="color:#666;font-size:13px">If you didn't expect this, ignore this email.</p>`,
  } : null;
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": key, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: { email: from, name: `${brand} League` },
      to: [{ email: to }],
      subject: `${code} is your ${brand} League sign-in code`,
      textContent: `Your ${brand} League sign-in code is ${code}\n\nType it in the app. It works once and expires in 10 minutes.\n\nOr open this link to sign in: ${link}\n\nIf you didn't ask for it, ignore this email.`,
      htmlContent: `<p>Your <b>${brand} League</b> sign-in code:</p><p style="font-size:32px;font-weight:700;letter-spacing:8px;margin:8px 0">${code}</p><p>Type it in the app. It works once and expires in 10 minutes.</p><p style="color:#666;font-size:13px">Or <a href="${link}">tap here to sign in</a> on this device. If you didn't ask for it, ignore this email.</p>`,
      ...mail,
    }),
  });
  if (!res.ok) {
    console.error("[auth] Brevo send failed:", res.status, (await res.text()).slice(0, 200));
    throw new Error("Couldn't send the sign-in email");
  }
  return { sent: true };
}

// ----- Admin password sign-in (Build 4) -----
// The password itself is never stored or committed: only an scrypt hash, kept in the ADMIN_PASSWORD_HASH environment variable.
// Make a hash with:  node scripts/hash-password.js
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}
export function verifyPassword(password, stored) {
  const [kind, salt, hash] = String(stored || "").split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const got = crypto.scryptSync(String(password), salt, 64);
  const want = Buffer.from(hash, "hex");
  return want.length === got.length && crypto.timingSafeEqual(got, want); // constant-time compare
}
