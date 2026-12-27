// Writes docs/demo/<brand>.html: a mock store page per demo brand with the live League embed,
// for client sales demos on GitHub Pages (a different website from the League, so the embed runs for real).
// Run after changing a demo brand's catalog or look: node scripts/make-demo-stores.mjs
import fs from "node:fs";
import { BRAND_LOOKS, glowcartBrand, appleBrand, amazonBrand, nikeBrand, reformationBrand, bonobosBrand } from "../lib/brands.js";

const LEAGUE = "https://credexon-league.onrender.com";
const FONTS = { system: "-apple-system,BlinkMacSystemFont,'Helvetica Neue',sans-serif", arial: "Arial,Helvetica,sans-serif",
  helvetica: "'Helvetica Neue',Helvetica,Arial,sans-serif", serif: "Georgia,'Times New Roman',serif" };
const RADIUS = { sharp: 4, soft: 10, round: 18 }, BTN = { pill: "999px", square: "2px", rounded: "10px" };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const HERO = {
  glowcart: "Good skin. Good game.",
  apple: "Know your gear. Win rewards.", amazon: "Today's deals, plus a game.", nike: "Train. Play. Win.",
  reformation: "New season. New League.", bonobos: "Fit matters. So does winning.",
};
// GlowCart is our made-up brand, so its page is the one to share with people who don't know us. Its look is kept here;
// to make its League match, set the same colours in admin → Brand look (the seed data leaves it on the default look).
const LOOKS = { ...BRAND_LOOKS, glowcart: { mode: "light", bg: "#fff8f5", card: "#ffffff", side: "#ffffff", sideTxt: "#3b1726", txt: "#2f1a22",
  mut: "#76596a", line: "#f0dcd7", field: "#fff3ef", acc: "#a8325a", accTxt: "#ffffff", btn: "#a8325a", btnTxt: "#ffffff",
  font: "helvetica", head: "serif", hcase: "none", corners: "soft", btnShape: "pill" } };
const SYMBOL = { USD: "$", GBP: "£", INR: "₹" };
const price = (b, n) => SYMBOL[b.currency] + (b.currency === "INR" ? n.toLocaleString("en-IN") : n);
const brands = [glowcartBrand(), appleBrand(), amazonBrand(), nikeBrand(), reformationBrand(), bonobosBrand()];
// "node scripts/make-demo-stores.mjs glowcart" writes only that brand's page and leaves the rest (and index.html) alone.
const only = process.argv[2];
if (only && !brands.some((b) => b.id === only)) throw new Error(`Unknown demo brand: ${only}`);
const out = new URL("../docs/demo/", import.meta.url);
fs.mkdirSync(out, { recursive: true });

for (const b of brands.filter((b) => !only || b.id === only)) {
  const t = LOOKS[b.id], r = RADIUS[t.corners] ?? 10;
  const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(b.name)} demo store · Credexon League sales demo</title>
<style>
*{box-sizing:border-box}body{margin:0;background:${t.bg};color:${t.txt};font-family:${FONTS[t.font]};line-height:1.5}
h1,h2,h3{font-family:${FONTS[t.head]};text-transform:${t.hcase === "upper" ? "uppercase" : "none"};letter-spacing:${t.hcase === "upper" ? ".02em" : "normal"}}
.demo{background:#fff3cd;color:#5c4400;font:14px/1.4 -apple-system,Arial,sans-serif;padding:8px 16px;text-align:center;border-bottom:1px solid #e8d48a}
header{background:${t.side};color:${t.sideTxt};border-bottom:1px solid ${t.line}}
.bar{max-width:1120px;margin:0 auto;padding:14px 20px;display:flex;align-items:center;gap:22px}
.name{font-weight:800;font-size:22px;font-family:${FONTS[t.head]}}.name small{font-weight:600;font-size:12px;opacity:.7;margin-left:6px}
.bar nav{display:flex;gap:18px;font-size:15px;opacity:.9}.bar .cart{margin-left:auto;font-size:15px}
main{max-width:1120px;margin:0 auto;padding:24px 20px 60px}
.hero{background:${t.card};border:1px solid ${t.line};border-radius:${r * 1.5}px;padding:40px 32px;display:flex;justify-content:space-between;align-items:center;gap:24px;flex-wrap:wrap}
.hero h1{font-size:40px;margin:0 0 6px}.hero p{color:${t.mut};margin:0;font-size:18px}
.btn{display:inline-block;background:${t.btn};color:${t.btnTxt};border:0;border-radius:${BTN[t.btnShape]};padding:12px 22px;font-weight:700;font-size:15px;text-decoration:none;cursor:pointer;font-family:inherit}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(${b.products.length === 6 ? 160 : 200}px,1fr));gap:16px;margin:16px 0 40px}
.p{background:${t.card};border:1px solid ${t.line};border-radius:${r}px;padding:18px;display:flex;flex-direction:column;gap:6px}
.p .em{font-size:54px;text-align:center;padding:14px 0}.p b{font-size:16px}.p .cat{color:${t.mut};font-size:13px}.p .pr{font-size:18px;font-weight:700}
.p .btn{margin-top:auto;padding:9px 14px;font-size:14px;opacity:.95}
.tag{display:inline-block;background:${t.acc};color:${t.accTxt};border-radius:${BTN[t.btnShape]};padding:2px 10px;font-size:12px;font-weight:700}
.league{border-top:1px solid ${t.line};padding-top:8px}
.note{color:${t.mut};font-size:14px}
footer{border-top:1px solid ${t.line};color:${t.mut};font-size:13px;text-align:center;padding:24px}
footer a{color:inherit}
@media(max-width:640px){.bar nav{display:none}.name{white-space:nowrap}.hero{padding:26px 22px}.hero h1{font-size:34px}.grid{grid-template-columns:1fr 1fr;gap:12px}.p{padding:14px}}
</style></head><body>
<div class="demo">${b.real ? `Mock store made by Credexon for a sales demo. Not affiliated with or endorsed by ${esc(b.name)}.` : `<b>Demo store, not a customer.</b> ${esc(b.name)} is a made-up brand by Credexon.`} Nothing here is for sale. The contests below are the real, live Credexon League.</div>
<header><div class="bar"><span class="name">${esc(b.name)}<small>demo store</small></span>
<nav>${[...new Set(b.products.map((p) => p.category))].map((c) => `<span>${esc(c)}</span>`).join("")}</nav><span class="cart">🛒 Cart (0)</span></div></header>
<main>
<section class="hero"><div><span class="tag">New: ${esc(b.name)} League</span><h1>${esc(HERO[b.id])}</h1><p>${esc(b.tagline)} Play free, climb the leaderboard, win rewards.</p></div>
<a class="btn" href="#league">Play the League ↓</a></section>
<h2>Popular right now</h2>
<div class="grid">${b.products.map((p) => `<div class="p"><div class="em">${p.emoji}</div><span class="cat">${esc(p.category)}</span><b>${esc(p.name)}</b><span class="pr">${price(b, p.price)}</span>
<button class="btn" type="button" onclick="this.textContent='Demo only'">Add to cart</button></div>`).join("\n")}</div>
<section class="league" id="league"><h2>${esc(b.name)} League</h2>
<p class="note">This box is the Credexon embed: one script tag on the store's page. It shows the brand's live contests and leaderboards and refreshes every minute.</p>
<div id="credexon-league"></div>
<script src="${LEAGUE}/embed.js" data-brand="${b.id}"${b.real ? "" : ' data-mode="light"'} async></script>
</section>
</main>
<footer>Credexon League demo · <a href="${LEAGUE}/developers">How the embed works</a>${b.real ? ' · <a href="./">All demo stores</a>' : ""} · <a href="${LEAGUE}">credexon-league.onrender.com</a></footer>
</body></html>
`;
  fs.writeFileSync(new URL(`${b.id}.html`, out), html);
}

if (!only) fs.writeFileSync(new URL("index.html", out), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>Credexon League · client demo stores</title>
<style>body{margin:0;background:#0d0f1e;color:#f1f2fb;font-family:-apple-system,Inter,system-ui,sans-serif;line-height:1.6}main{max-width:760px;margin:0 auto;padding:48px 20px}
a{color:#ffc24b}.s{display:block;background:#181b38;border:1px solid #2b2f57;border-radius:12px;padding:14px 18px;margin:10px 0;text-decoration:none;color:#f1f2fb}.s span{color:#a3a7cf;display:block;font-size:14px}</style></head><body><main>
<h1>Client demo stores</h1>
<p>Mock store pages, one per demo brand, each with the live Credexon League embedded the way a client would add it. They're demos only: not affiliated with these brands, nothing is for sale, and prizes are examples.</p>
${brands.map((b) => `<a class="s" href="${b.id}.html"><b>${esc(b.name)} demo store</b><span>${esc(b.tagline)}</span></a>`).join("\n")}
<p><a href="credexon-league-client-tour.mp4">Recorded tour (2:12 video)</a> · <a href="credexon-league-one-pager.pdf">One-page overview (PDF)</a> · <a href="${LEAGUE}/developers">Developer guide</a> · <a href="${LEAGUE}">Credexon League</a></p>
</main></body></html>
`);
console.log("docs/demo written:", only || brands.map((b) => b.id).join(", "));
