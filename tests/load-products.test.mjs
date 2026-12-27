// Tests for scripts/load-products.mjs and lib/csv.js. No server, no network: fetch is a stand-in for the client API.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCsv } from "../lib/csv.js";
import { readProducts, compare, run } from "../scripts/load-products.mjs";

const SAMPLE = [{ id: "p1", name: "First product", emoji: "🛍️", price: 0, category: "Products", details: "" }];
const brandOf = (products = SAMPLE, extra = {}) => ({ id: "acme", name: "Acme", currency: "USD", symbol: "$", products, ...extra });
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "credexon-load-"));
const KEY = "crx_" + "k".repeat(32);
const SHOPIFY = `Handle,Title,Body (HTML),Vendor,Type,Tags,Published,Option1 Name,Option1 Value,Variant SKU,Variant Price,Image Src,Status
argan-oil,Argan Oil,"<p>Cold-pressed &amp; organic.</p>
<ul><li>50 ml</li></ul>",Acme,Hair care,oil,true,Size,50 ml,AO-50,24.00,https://cdn.example.com/1.jpg,active
argan-oil,,,,,,,,100 ml,AO-100,24.00,https://cdn.example.com/2.jpg,
argan-oil,,,,,,,,,,,https://cdn.example.com/3.jpg,
old-soap,Old Soap,<p>Gone.</p>,Acme,Soap,,true,Title,Default Title,OS-1,5.00,,archived
the-extremely-long-and-descriptive-handle-of-a-hand-cream,Hand Cream,,Acme,,,true,Title,Default Title,,12,,active
`;

// The client API as the script sees it. saved: what the server holds.
function league(products = SAMPLE, { test: isTest = false } = {}) {
  const L = { saved: products, puts: 0 };
  L.fetch = async (url, { method, headers, body }) => {
    assert.equal(headers.Authorization, `Bearer ${KEY}`);
    if (method === "PUT") { L.puts++; const p = JSON.parse(body).products; if (!isTest) L.saved = p; return new Response(JSON.stringify({ ok: true, products: p.length, ...(isTest ? { test: true } : {}) })); }
    return new Response(JSON.stringify(brandOf(L.saved)));
  };
  return L;
}
async function load(L, csv, ...args) {
  const file = path.join(DIR, "p.csv"), out = []; fs.writeFileSync(file, csv);
  const code = await run([file, "--brand", "acme", ...args], { CREDEXON_API_KEY: KEY }, (s) => out.push(s), L.fetch);
  assert.ok(!out.join("\n").includes(KEY), "the key is never printed");
  return { code, out: out.join("\n") };
}

test("parseCsv: each row knows the line it starts on, also after line breaks inside quotes", () => {
  const rows = parseCsv('\uFEFFa,b\r\n"x\r\ny",1\r\n\r\nz,"say ""hi"""');
  assert.deepEqual(rows.map((r) => [r.line, ...r]), [[1, "a", "b"], [2, "x\r\ny", "1"], [4, ""], [5, "z", 'say "hi"']]);
  assert.throws(() => parseCsv('a,b\nc,"d\ne'), /never closed.*line 2/);
});

test("our CSV: every problem is listed with its line, not only the first", () => {
  const { problems } = readProducts('id,name,price\nab c,One,1\n,Two,2\nx1,,3\nx1,Four,"49,99"\nx2,Five,\nx3,Six,€20\nx4,Seven,0\nconstructor,Eight,8\nx5,Nine,9,extra', brandOf());
  assert.deepEqual(problems.map((p) => p.split(":")[0]).sort(), ["Line 10", "Line 2", "Line 3", "Line 4", "Line 5", "Line 5", "Line 6", "Line 7", "Line 8", "Line 9"]);
  assert.match(readProducts("sku,name,price\n1,A,1", brandOf()).problems.join(), /unknown column "sku"/);
  assert.match(readProducts("id,name\n1,A", brandOf()).problems.join(), /no price column/);
  const many = "id,name,price\n" + Array.from({ length: 101 }, (_, i) => `s${i},N${i},1`).join("\n");
  assert.match(readProducts(many, brandOf()).problems.join(), /101 products: a League takes up to 100/);
});

test("prices: the brand's own sign and thousands commas are read, in dollars and in rupees", () => {
  assert.equal(readProducts('id,name,price\na,A,"$1,299.50"', brandOf()).products[0].price, 1299.5);
  assert.equal(readProducts('id,name,price\na,A,"₹1,29,999"', brandOf(SAMPLE, { currency: "INR", symbol: "₹" })).products[0].price, 129999);
});

test("a column the file doesn't have keeps what the League has; one it has can clear it", () => {
  const now = [{ id: "a", name: "A", emoji: "🧴", price: 5, category: "Care", details: "Old", url: "https://acme.com/a" }];
  assert.deepEqual(readProducts("id,name,price\na,A,6", brandOf(now)).products[0], { ...now[0], price: 6 });
  assert.equal(readProducts("id,name,price,details\na,A,6,", brandOf(now)).products[0].details, "");
});

test("Shopify export: variants and photos are one product, hidden ones are left out, long handles get a steady id", () => {
  const { products, problems, notes } = readProducts(SHOPIFY, brandOf(), "https://www.acme.com");
  assert.deepEqual(problems, []);
  assert.deepEqual(products.map((p) => [p.name, p.price, p.category]), [["Argan Oil", 24, "Hair care"], ["Hand Cream", 12, "Products"]]);
  assert.equal(products[0].details, "Cold-pressed & organic. 50 ml");
  assert.equal(products[0].url, "https://www.acme.com/products/argan-oil");
  assert.match(products[1].id, /^the-extremely-long-and-descript-[0-9a-f]{8}$/); assert.equal(products[1].id.length, 40);
  assert.equal(readProducts(SHOPIFY, brandOf()).products[1].id, products[1].id, "same id every time");
  assert.match(notes.join("\n"), /Left out.*Old Soap/);
  // Different prices, or a free sample, are never guessed at: the lines are named.
  assert.match(readProducts(SHOPIFY.replace("AO-100,24.00", "AO-100,39.50"), brandOf()).problems.join(), /^Line 2: Argan Oil: it has prices from 24 to 39.5 \(lines 2, 4\)/);
  assert.match(readProducts(SHOPIFY.replace("AO-100,24.00", "AO-100,0.00"), brandOf()).problems.join(), /^Line 4: Argan Oil: "0.00" isn't a price.*option 100 ml/);
});

test("long details are cut after a whole word, never down to their first sentence; HTML codes are read", () => {
  const items = Array.from({ length: 60 }, (_, i) => `item${i}`), html = `Handle,Title,Variant Price,Body (HTML)\na,A,5,"Approx. it&#x27;s <ul>${items.map((x) => `<li>${x}</li>`).join("")}</ul>"`;
  const { products: [p], notes } = readProducts(html, brandOf());
  assert.ok(p.details.startsWith("Approx. it's item0 item1") && p.details.length > 380 && p.details.length <= 400, p.details); assert.match(p.details, / item\d+$/);
  assert.ok(items.includes(p.details.split(" ").at(-1))); assert.match(notes.join(), /shortened to 400/);
});

test("a file in an old encoding is refused; a new order alone is a change", async () => {
  const L = league([{ id: "a", name: "A", emoji: "🧴", price: 1, category: "Care", details: "" }, { id: "b", name: "B", emoji: "🧴", price: 2, category: "Care", details: "" }]);
  await assert.rejects(load(L, Buffer.from("id,name,price\na,Caf\xe9,1\n", "latin1"), "--save"), /isn't saved as UTF-8/); assert.equal(L.puts, 0);
  const r = await load(L, "id,name,price\nb,B,2\na,A,1\n", "--save");
  assert.match(r.out, /The order on the page changes/); assert.equal(L.puts, 1); assert.deepEqual(L.saved.map((p) => p.id), ["b", "a"]);
});

test("saves only with --save, reads it back, and sends nothing when nothing changed (that would clear the quiz sets)", async () => {
  const L = league();
  const check = await load(L, SHOPIFY);
  assert.equal(check.code, 0); assert.equal(L.puts, 0); assert.match(check.out, /2 added, 0 changed, 1 removed/);
  const saved = await load(L, SHOPIFY, "--save"); // the sample product may go without --remove
  assert.equal(saved.code, 0); assert.equal(L.puts, 1); assert.match(saved.out, /Saved, and read back: 2 products/);
  const again = await load(L, SHOPIFY, "--save");
  assert.equal(L.puts, 1); assert.match(again.out, /Nothing to save/);
});

test("removing products needs --remove; a new id for a product with the same name is pointed out", async () => {
  const L = league([{ id: "p3f9a1", name: "Argan Oil", emoji: "🧴", price: 24, category: "Hair care", details: "" }, { id: "b", name: "Balm", emoji: "🧴", price: 9, category: "Care", details: "" }]);
  const r = await load(L, "id,name,price\nargan-oil,Argan Oil,24\n", "--save");
  assert.equal(r.code, 1); assert.equal(L.puts, 0);
  assert.match(r.out, /Removed \(2\)/); assert.match(r.out, /"Argan Oil" is in the League with the id p3f9a1/);
  const played = readProducts("id,name,price\nargan-oil,Argan Oil,24\n", brandOf(L.saved, { contests: 1 }));
  assert.match(played.problems.join(), /keep the old id.*p3f9a1/, "once the brand has had a contest, a new id is a problem: players could earn on it twice");
  assert.equal((await load(L, "id,name,price\nargan-oil,Argan Oil,24\n", "--save", "--remove")).code, 0); assert.equal(L.puts, 1);
});

test("a key for another brand, a problem in the file or a test key saves nothing", async () => {
  const L = league(), file = path.join(DIR, "p.csv");
  await assert.rejects(run([file, "--brand", "other", "--save"], { CREDEXON_API_KEY: KEY }, () => {}, L.fetch), /key is for Acme \(acme\), not other/);
  await assert.rejects(run([file, "--brand", "acme"], {}, () => {}, L.fetch), /CREDEXON_API_KEY/);
  await assert.rejects(run([file, "--brand", "acme", "--site", "https://example.com"], { CREDEXON_API_KEY: KEY }, () => {}, () => { throw new Error("the key was sent"); }), /--site is local, staging or live/);
  assert.equal((await load(L, "id,name,price\na,A,free\n", "--save")).code, 1); assert.equal(L.puts, 0);
  const T = league(SAMPLE, { test: true });
  assert.match((await load(T, "id,name,price\na,A,5\n", "--save")).out, /test key/); assert.deepEqual(T.saved, SAMPLE);
});
