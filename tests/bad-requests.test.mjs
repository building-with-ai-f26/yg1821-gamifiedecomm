// Requests that can't be read, or aren't what a route expects: each gets a clear answer.
// Own server on a spare port with a throwaway file database; no AI, no emails.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hashPassword } from "../lib/auth.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), ".."), DIR = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-bad-"));
const PORT = 4600 + Math.floor(Math.random() * 90), BASE = `http://127.0.0.1:${PORT}`, ADMIN = "admin@test.local", PW = "test-only-password-123";
let server, admin, errors = "";
before(async () => {
  server = spawn(process.execPath, ["server.js"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", DB_FILE: path.join(DIR, "db.json"), NODE_ENV: "test", APP_URL: BASE,
    DATABASE_URL: "", ANTHROPIC_API_KEY: "", BREVO_API_KEY: "", ADMIN_EMAILS: ADMIN, SUPER_ADMIN_EMAILS: ADMIN, ADMIN_PASSWORD_HASH: hashPassword(PW), STORE_VERIFY: "1" } });
  server.stderr.on("data", (d) => { errors += d; });
  await new Promise((ok, no) => { server.stdout.on("data", (d) => String(d).includes("running") && ok()); server.on("exit", (code) => no(new Error(`server exited (${code}) ${errors.slice(0, 600)}`))); });
  const r = await fetch(BASE + "/api/auth/admin-login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: ADMIN, password: PW }) });
  admin = r.headers.get("set-cookie").split(";")[0];
});
after(async () => { server.removeAllListeners("exit"); await new Promise((r) => { server.on("exit", r); server.kill("SIGTERM"); }); fs.rmSync(DIR, { recursive: true, force: true }); });
const post = (p, body, headers = {}, method = "POST") => fetch(BASE + p, { method, body, headers: { "Content-Type": "application/json", ...headers } });
const up = async (why) => assert.equal((await fetch(BASE + "/api/health")).status, 200, `no answer after ${why}`);

test("an address or header that can't be read is a 400", async () => {
  const raw = (text) => new Promise((done) => { const s = net.connect(PORT, "127.0.0.1", () => s.write(text)); let d = ""; s.on("data", (x) => { d += x; s.destroy(); }); s.on("error", () => {}); s.on("close", () => done(d.split("\r\n")[0])); });
  for (const t of ["GET /% HTTP/1.1\r\nHost: x", "POST /% HTTP/1.1\r\nHost: x\r\nContent-Length: 0", "GET // HTTP/1.1\r\nHost: x", "GET / HTTP/1.1\r\nHost: a b", "GET /b/%zz HTTP/1.1\r\nHost: x", "GET /%00 HTTP/1.1\r\nHost: x", "GET /tour/%.mp4 HTTP/1.1\r\nHost: x"]) {
    assert.match(await raw(t + "\r\n\r\n"), / 400 /, t); await up(t);
  }
  for (const Cookie of ["crx_session=%", "crx_admin=%zz", "=;;=%"]) { assert.equal((await fetch(BASE + "/api/state", { headers: { Cookie } })).status, 200, `${Cookie}: signed out, not an error`); await up(Cookie); }
  assert.equal(errors, "", "nothing in the error log: anyone could fill it");
});
test("a body that isn't an object is a 400 on every route; one that is too large gets its answer", async () => {
  const routes = [...fs.readFileSync(path.join(ROOT, "server.js"), "utf8").matchAll(/^  "(POST|PUT) (\/api\/(?!v1\/)[a-z0-9/-]+)": /gm)].map((m) => [m[1], m[2]]).filter(([, p]) => !/reset$|sign-?out$|logout$/.test(p));
  assert.ok(routes.length > 40);
  for (const [method, p] of routes) for (const body of ["null", "[]", "5", '"x"', "true"]) assert.equal((await post(p, body, { Cookie: admin }, method)).status, 400, `${method} ${p} ${body}`);
  const big = await post("/api/profile", JSON.stringify({ name: "x".repeat(200_000) }), { Cookie: admin });
  assert.equal(big.status, 413); assert.equal((await big.json()).error, "Request too large"); await up("a large body");
});
test("sign-in with something that isn't text is a 400, and a shopper whose connection drops isn't an error of ours", async () => {
  const odd = { toString: 1, valueOf: 1 };
  for (const p of ["request", "code", "verify", "admin-login"]) for (const k of ["email", "token", "code", "password"]) for (const v of [odd, [odd], {}]) {
    const r = await post(`/api/auth/${p}`, JSON.stringify({ email: "a@test.local", code: "1234", token: "x", password: "x", [k]: v })); assert.ok(r.status === 400 || r.status === 429, `${p} ${k} ${r.status}`);
  }
  await new Promise((done) => { const s = net.connect(PORT, "127.0.0.1", () => { s.write("POST /api/checkin HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{"); setTimeout(() => { s.destroy(); done(); }, 100); }); });
  await new Promise((r) => setTimeout(r, 100)); await up("a dropped connection"); assert.equal(errors, "", "nothing in the error log");
});
test("a page of another site, or a sandboxed frame, can't post", async () => {
  for (const Origin of ["https://evil.example", "null", "not an address"]) assert.equal((await post("/api/profile", "{}", { Cookie: admin, Origin })).status, 403, Origin);
});
test("visitors who leave the website video early, at any moment, leave the app running and no file open", async () => {
  const video = "/media/credexon-league-90s.mp4", size = fs.statSync(path.join(ROOT, "app", video)).size;
  const leave = (when) => new Promise((done) => { const s = net.connect(PORT, "127.0.0.1", () => { s.write(`GET ${video} HTTP/1.1\r\nHost: x\r\n\r\n`); if (when === "at once") s.destroy(); else if (when === "reset") s.resetAndDestroy(); }); s.on("data", () => s.destroy()); s.on("error", () => {}); s.on("close", done); });
  for (const when of ["at once", "reset", "after the first part"]) for (let i = 0; i < 10; i++) { await Promise.all(Array.from({ length: 30 }, () => leave(when))); await up(`visitors who left ${when}`); }
  const part = await fetch(BASE + video, { headers: { Range: "bytes=100-299" } }); assert.equal(part.status, 206); assert.equal((await part.arrayBuffer()).byteLength, 200);
  assert.equal((await (await fetch(BASE + video)).arrayBuffer()).byteLength, size, "and it still plays to the end");
  if (process.platform === "linux") assert.equal(fs.readdirSync(`/proc/${server.pid}/fd`).filter((f) => { try { return fs.readlinkSync(`/proc/${server.pid}/fd/${f}`).endsWith(".mp4"); } catch { return false; } }).length, 0);
  assert.equal(errors, "", "nothing in the error log");
});
