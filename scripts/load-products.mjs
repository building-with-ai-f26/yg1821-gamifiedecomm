// Loads one brand's products (up to 100) into its League from a CSV file. It checks the file and shows what would be
// added, changed and removed; it saves only with --save.
//
//   read -rs CREDEXON_API_KEY && export CREDEXON_API_KEY               (paste the brand's key, press Return: it isn't shown)
//   node scripts/load-products.mjs products.csv --brand acme           check only
//   node scripts/load-products.mjs products.csv --brand acme --save    save
//
//   --brand    the brand's id, as in /b/<id>. The key decides the brand; this stops a file going into the wrong one.
//   --site     local (http://localhost:3000, the default), staging or live. Saving to live changes production data.
//   --remove   needed with --save when products now in the League are missing from the file: a load replaces the whole list.
//   --store    https://www.acme.com: makes the product links for a Shopify export, which has none.
//
// The header line says which kind of file it is:
//   ours      id,name,price,category,details,url,emoji. id, name and price are required. A column that isn't there keeps
//             what the League has now. The id (a SKU, for example) must stay the same in every load: players can review
//             and rate each id once, and its counts stay with it. So load the file before the brand's first contest.
//   Shopify's product export as downloaded: the id is the product's Handle, a product's variant and photo rows become one
//             product, and products that aren't active or published are left out.
//             A product with different prices is refused with its lines: keep the rows of one price.
// Keep client files outside the repo (it is public): Shopify's export can hold cost prices.
// It uses the client API (PUT /api/v1/brand/catalog), so the server checks everything again and saves all or nothing.
import crypto from "node:crypto";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { CredexonClient } from "../app/sdk/credexon.mjs";
import { checkWebhookUrl } from "../lib/brandapi.js";
import { parseCsv } from "../lib/csv.js";
import { cleanText } from "../lib/text.js";

const SITES = { local: "http://localhost:3000", staging: "https://credexon-league-staging.onrender.com", live: "https://credexon-league.onrender.com" }; // the key never goes anywhere else
const MAX = 100, MAX_BODY = 100_000; // the server's limits: products in a catalog, characters in one request
const FIELDS = ["name", "price", "category", "details", "url", "emoji"];
const OURS = new Map(["id", ...FIELDS].map((k) => [k, k]));
// Shopify's older and newer names for its columns. Every other Shopify column is ignored.
const SHOPIFY = new Map(Object.entries({ handle: "id", urlhandle: "id", title: "name", variantprice: "price", price: "price", type: "category",
  option1value: "option", "body(html)": "details", description: "details", status: "status", published: "published", publishedononlinestore: "published" }));
const colName = (h) => h.trim().toLowerCase().replace(/[\s_-]+/g, "");

const ENTITIES = { nbsp: " ", amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", ndash: "–", mdash: "—", deg: "°", reg: "®", trade: "™" };
const plainText = (html) => html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ").replace(/<[^>]*>/g, " ")
  .replace(/&(?:#(\d{1,6})|#x([\da-f]{1,5})|([a-z]+));/gi, (all, n, hex, name) => (name ? ENTITIES[name.toLowerCase()] ?? all : String.fromCodePoint(n ? Number(n) : parseInt(hex, 16)))).replace(/\s+/g, " ").trim();
// Too long: cut after the last whole word. (The server would cut mid-word.)
const fit = (text, max) => (Array.from(text).length <= max ? text : cleanText(cleanText(text, max + 1).replace(/\s+\S*$/, ""), max));
// An id has at most 40 plain characters and Shopify handles can be longer: those get a short code made from the whole
// handle, so the same product gets the same id every time and two long handles never share one.
function idOf(handle) {
  const plain = handle.replace(/[^\w.-]+/g, "-");
  return plain === handle && handle.length <= 40 ? handle : `${plain.slice(0, 31)}-${crypto.createHash("sha256").update(handle).digest("hex").slice(0, 8)}`;
}
// "49.99", "$1,299" or "1,29,999" in the brand's currency. Anything unclear ("49,99", "€20", "from 20") is NaN.
function readPrice(text, { symbol, currency }) {
  const t = text.replace(symbol, "").replace(new RegExp(currency, "i"), "").trim();
  return /^(\d+|\d{1,3}(,\d{2,3})*,\d{3})(\.\d{1,2})?$/.test(t) ? Number(t.replaceAll(",", "")) : NaN;
}

// The file's products, every problem with its line (any problem: nothing is saved), and notes to read before saving.
// brand: the answer of GET /api/v1/brand.
export function readProducts(text, brand, store = "") {
  const products = [], problems = [], notes = [], bad = (line, why) => problems.push(`Line ${line}: ${why}`);
  let rows; try { rows = parseCsv(text).filter((r) => r.some((c) => c.trim())); } catch (e) { return { products, problems: [e.message], notes }; }
  const [head = [], ...data] = rows, names = head.map(colName);
  const shopify = names.includes("title") && (names.includes("handle") || names.includes("urlhandle"));
  const cols = names.map((n) => (shopify ? SHOPIFY : OURS).get(n));
  if (!shopify) head.forEach((h, i) => { if (h.trim() && !cols[i]) bad(head.line, `unknown column "${h.trim().slice(0, 40)}"; use ${[...OURS.keys()].join(", ")}`); });
  for (const k of ["id", "name", "price"]) if (!cols.includes(k)) bad(head.line ?? 1, `the header has no ${k} column`);
  for (const k of new Set(cols)) if (k && cols.indexOf(k) !== cols.lastIndexOf(k)) bad(head.line, `the header has the ${k} column twice`);
  if (problems.length) return { products, problems, notes };

  const cell = (r, k) => (cols.includes(k) ? String(r[cols.indexOf(k)] ?? "").trim() : "");
  const groups = new Map(); // ours: one row a product; Shopify: a row for each variant and photo, with the same handle
  for (const r of data) {
    if (r.some((c, i) => c.trim() && !head[i]?.trim())) { bad(r.line, "a value has no column above it. Put text that has a comma in it in double quotes"); continue; }
    const key = (shopify && cell(r, "id")) || r;
    groups.set(key, [...(groups.get(key) || []), r]);
  }
  const now = new Map(brand.products.map((p) => [p.id, p])), seenId = new Map(), seenName = new Map(), hidden = [], cutDetails = [];
  for (const rs of groups.values()) {
    const line = rs[0].line, first = (k) => rs.map((r) => cell(r, k)).find(Boolean) || "";
    const title = first("name").replace(/\s+/g, " "), what = title ? `${title.slice(0, 40)}: ` : "";
    if (shopify && ((first("status") || "active").toLowerCase() !== "active" || first("published").toLowerCase() === "false")) { hidden.push(title || first("id")); continue; }
    const id = shopify ? first("id") && idOf(first("id")) : first("id");
    if (!id) bad(line, `${what}the id is missing`);
    else if (!/^[\w.-]{1,40}$/.test(id) || id in {}) bad(line, `${what}the id "${id.slice(0, 60)}" can't be used: up to 40 letters, numbers and _ . - (no spaces)`);
    else if (seenId.has(id)) bad(line, `${what}the id ${id} is also on line ${seenId.get(id)}`);
    else seenId.set(id, line);
    if (!title) bad(line, "the name is missing");
    const priced = rs.filter((r) => cell(r, "price")), prices = priced.map((r) => readPrice(cell(r, "price"), brand));
    if (!priced.length) bad(line, `${what}the price is missing`);
    prices.forEach((p, i) => { if (!(p > 0 && p < 1e7)) bad(priced[i].line, `${what}"${cell(priced[i], "price").slice(0, 20)}" isn't a price in ${brand.currency} above 0, like 49.99${cell(priced[i], "option") ? ` (option ${cell(priced[i], "option").slice(0, 40)}; delete the rows of options players shouldn't see)` : ""}`); });
    if (new Set(prices).size > 1 && prices.every((p) => p > 0)) bad(line, `${what}it has prices from ${Math.min(...prices)} to ${Math.max(...prices)} (lines ${priced.map((r) => r.line).join(", ")}). The League shows one price, so keep the rows of one`);
    const link = shopify ? store && `${store}/products/${encodeURIComponent(first("id"))}` : first("url");
    if (link && !checkWebhookUrl(link)) bad(line, `${what}the link must be a public https:// address`);

    const name = fit(title, 60), price = prices[0];
    if (name !== title) notes.push(`Line ${line}: name shortened to "${name}"`);
    if (seenName.has(name)) notes.push(`Line ${line}: "${name}" is also the name on line ${seenName.get(name)}: players and the quiz can't tell them apart`); else seenName.set(name, line);
    const about = shopify ? plainText(first("details")) : first("details").replace(/\s+/g, " "), details = fit(about, 400);
    if (details !== about) cutDetails.push(line);
    // A column the file doesn't have keeps what the League has now.
    const was = now.get(id) || {}, keep = (k, value, none) => (cols.includes(k) ? value : was[k]) || none;
    const url = shopify && store ? link : keep("url", link && checkWebhookUrl(link), undefined);
    products.push({ id, name, emoji: keep("emoji", cleanText(first("emoji"), 4), "🛍️"), price, category: keep("category", fit(first("category"), 30), "Products"), details: keep("details", details, ""), ...(url ? { url } : {}) });
  }
  if (!products.length && !problems.length) problems.push("The file has no products to load");
  if (products.length > MAX) problems.push(`${products.length} products: a League takes up to ${MAX}. Keep the ones you want players to see and delete the other rows`);
  else if (JSON.stringify({ products }).length > MAX_BODY) problems.push("The file is too long to send in one go: shorten the details or the links");
  if (hidden.length) notes.push(`Left out, not active or not published in Shopify: ${hidden.join(", ")}`);
  if (cutDetails.length) notes.push(`Details shortened to 400 characters on line ${cutDetails.join(", ")}`);
  for (const p of products) { // same product under a new id: its players could earn on it a second time
    const old = brand.products.find((x) => x.name.toLowerCase() === p.name.toLowerCase());
    if (old && old.id !== p.id && !now.has(p.id) && !products.some((x) => x.id === old.id)) (brand.contests ? problems : notes).push(`"${p.name}" is in the League with the id ${old.id}, and in the file with ${p.id}. With a new id its counts start at 0 and players can review and rate it again for points.${brand.contests ? ` The brand has had contests, so keep the old id: use our own file format (id,name,price) with ${old.id}` : ""}`);
  }
  return { products, problems, notes };
}

export function compare(now, next) {
  const old = new Map(now.map((p) => [p.id, p])), ids = new Set(next.map((p) => p.id));
  const order = (list, there) => list.map((p) => p.id).filter((id) => there.has(id)).join();
  return { moved: order(now, ids) !== order(next, old), // the list's order is the order on the page
    added: next.filter((p) => !old.has(p.id)), removed: now.filter((p) => !ids.has(p.id)),
    changed: next.flatMap((p) => { const was = old.get(p.id), fields = was ? FIELDS.filter((k) => (p[k] ?? "") !== (was[k] ?? "")) : []; return fields.length ? [{ p, was, fields }] : []; }) };
}

// say: where the lines go; fetch: for tests. Returns the exit code.
export async function run(argv, env, say = console.log, fetch = globalThis.fetch) {
  const { values: o, positionals: [file] } = parseArgs({ args: argv, allowPositionals: true, options: { brand: { type: "string" }, site: { type: "string", default: "local" }, store: { type: "string" }, save: { type: "boolean" }, remove: { type: "boolean" } } });
  if (!file || !o.brand) throw new Error("Use: node scripts/load-products.mjs products.csv --brand <brand id> [--site local|staging|live] [--save] [--remove] [--store https://www.their-store.com]");
  if (!env.CREDEXON_API_KEY) throw new Error("Put the brand's API key (Admin → Developers) in CREDEXON_API_KEY first; see the top of this file");
  const base = Object.hasOwn(SITES, o.site) ? SITES[o.site] : "";
  if (!base) throw new Error("--site is local, staging or live");
  const store = o.store ? new URL(o.store).origin : "";
  const client = new CredexonClient({ apiKey: env.CREDEXON_API_KEY, baseUrl: base, fetch });
  const brand = await client.brand();
  if (brand.id !== o.brand) throw new Error(`This key is for ${brand.name} (${brand.id}), not ${o.brand}. Nothing was saved`);
  say(`${brand.name} (${brand.id}) on ${o.site === "live" ? "the LIVE site" : o.site}, ${base}: ${brand.products.length} products now.`);
  say(`Prices are read as ${brand.currency} (${brand.symbol}). A file often has no currency in it: is the store's currency ${brand.currency}? If not, stop here.`);

  let text; try { text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file)); } catch (e) { if (e.code === "ENOENT") throw e; throw new Error(`${file} isn't saved as UTF-8, so letters like é would come out wrong. In Excel, save it as "CSV UTF-8"`); }
  const { products, problems, notes } = readProducts(text, brand, store);
  if (problems.length) { say(`\n${problems.length} to fix in ${file}:`); for (const p of problems) say(`  ${p}`); say("\nNothing was saved."); return 1; }
  const { added, removed, changed, moved } = compare(brand.products, products);
  const show = (p) => `${p.id} · ${p.name} · ${brand.symbol}${p.price} · ${p.category}`;
  const list = (title, lines) => { if (lines.length) say(`\n${title} (${lines.length})`); for (const l of lines) say(`  ${l}`); };
  list("Added", added.map((p) => `${show(p)}${p.details ? `\n      ${p.details}` : ""}`));
  list("Changed", changed.map(({ p, was, fields }) => `${p.id} · ${p.name}${fields.map((k) => `\n      ${k}: ${was[k] || "(empty)"} → ${p[k] || "(empty)"}`).join("")}`));
  list("Removed", removed.map(show));
  list("Read these first", notes);
  say(`\n${products.length} products in the file: ${added.length} added, ${changed.length} changed, ${removed.length} removed, ${products.length - added.length - changed.length} the same.${moved ? " The order on the page changes." : ""}`);
  if (!added.length && !changed.length && !removed.length && !moved) { say("The League already has exactly these. Nothing to save."); return 0; }
  if (!o.save) { say("Nothing was saved. The AI quiz treats names, prices and details as facts, so read them. If they are right, run it again with --save."); return 0; }
  const sample = brand.products.length === 1 && brand.products[0].name === "First product"; // what a new brand starts with
  if (removed.length && !sample && !o.remove) { say("Nothing was saved. This would remove the products listed above, with their review, rating and purchase counts. If that is right, run it again with --save --remove."); return 1; }
  if ((await client.syncCatalog(products)).test) { say("This is a test key: the server checked the file and accepts it, but nothing was saved. Use a live key to save."); return 0; }
  const after = compare((await client.brand()).products, products);
  if (after.added.length || after.changed.length || after.removed.length || after.moved) { say("Saved, but the League now shows something else. Run it again without --save to see the difference."); return 1; }
  say(`Saved, and read back: ${products.length} products. Now:
  1. Admin → Contests: use the pool button on each live quiz contest. The ready question sets were cleared.
  2. Admin → Developers: revoke this key. It can also look up players and use coupons.
  3. Here: unset CREDEXON_API_KEY`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try { process.exitCode = await run(process.argv.slice(2), process.env); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
