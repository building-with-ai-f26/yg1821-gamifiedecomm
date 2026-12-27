// Seed data for the demo brands (Post-Demo Day Step 1: brands side by side).
// Each brand keeps its own profile, catalog (with review/rating/purchase stats), Rewards Shop items and ad campaigns.
// Contests point at a brand with `brandId`; players keep one Credexon coins wallet per brand (see server.js).
//
// GlowCart is fictional. Apple is a real company used as a demo brand: its facts must be accurate public facts,
// and demo pages say they are not affiliated with Apple.

const now = () => Date.now();
const noStats = () => ({ reviews: 0, ratings: [], purchases: 0 });

// Each demo brand's page follows the feel of that brand's own website (colors, light/dark, type, corners, buttons),
// without copying its logo or page layouts. Admins can change all of it in Brand & products → Brand look.
export const BRAND_LOOKS = {
  apple: { mode: "light", bg: "#ffffff", card: "#f5f5f7", side: "#000000", sideTxt: "#f5f5f7", txt: "#1d1d1f", mut: "#6e6e73", line: "#d2d2d7", field: "#ffffff",
    acc: "#0071e3", accTxt: "#ffffff", btn: "#0071e3", btnTxt: "#ffffff", font: "system", head: "system", hcase: "none", corners: "round", btnShape: "pill" },
  amazon: { mode: "light", bg: "#eaeded", card: "#ffffff", side: "#131921", sideTxt: "#ffffff", txt: "#0f1111", mut: "#565959", line: "#d5d9d9", field: "#f7fafa",
    acc: "#ff9900", accTxt: "#0f1111", btn: "#ffd814", btnTxt: "#0f1111", font: "arial", head: "arial", hcase: "none", corners: "sharp", btnShape: "pill" },
  nike: { mode: "light", bg: "#ffffff", card: "#f5f5f5", side: "#ffffff", sideTxt: "#111111", txt: "#111111", mut: "#707072", line: "#e5e5e5", field: "#ffffff",
    acc: "#111111", accTxt: "#ffffff", btn: "#111111", btnTxt: "#ffffff", font: "helvetica", head: "helvetica", hcase: "upper", corners: "sharp", btnShape: "pill" },
  reformation: { mode: "light", bg: "#fbf8f3", card: "#ffffff", side: "#fbf8f3", sideTxt: "#000000", txt: "#000000", mut: "#6b6b6b", line: "#e6e1d8", field: "#ffffff",
    acc: "#000000", accTxt: "#ffffff", btn: "#000000", btnTxt: "#ffffff", font: "helvetica", head: "serif", hcase: "none", corners: "sharp", btnShape: "square" },
  bonobos: { mode: "light", bg: "#ffffff", card: "#f6f6f4", side: "#1b2a41", sideTxt: "#ffffff", txt: "#1b1b1b", mut: "#6b6b6b", line: "#e2e2e2", field: "#ffffff",
    acc: "#1b2a41", accTxt: "#ffffff", btn: "#1b2a41", btnTxt: "#ffffff", font: "helvetica", head: "system", hcase: "none", corners: "soft", btnShape: "square" },
};
export function seedAds() {
  return [
    { id: "ad-network-demo", name: "Partner network: beauty & lifestyle", source: "network", network: "Demo Ad Network (simulated)", status: "active", seconds: 15, ecpm: 8,
      creative: { type: "card", emoji: "💄", headline: "Sponsored: Dewdrop Lip Tint", body: "A partner brand's ad served by the ad network. Watch to the end to earn points.", cta: "Shop the tint", url: "https://example.com/", color: "#e2557a" },
      stats: { impressions: 0, plays: 0, completions: 0, clicks: 0 }, createdAt: now() },
    { id: "ad-own-serum", name: "Winter Glow Serum launch", source: "own", status: "active", seconds: 10, ecpm: 0,
      creative: { type: "card", emoji: "✨", headline: "New: Winter Glow Serum", body: "Vitamin C + niacinamide for dull winter skin. Members get 15% off this week.", cta: "See the serum", url: "https://example.com/", color: "#7c5cff" },
      stats: { impressions: 0, plays: 0, completions: 0, clicks: 0 }, createdAt: now() },
  ];
}

export function glowcartProfile() {
  return {
    name: "GlowCart",
    industry: "D2C beauty & lifestyle e-commerce (India)",
    market: "India",
    currency: "INR", // product prices and quiz price questions use this currency
    timeZone: "Asia/Kolkata", // login streak days and the daily ad cap follow the brand's time zone
    facts: [
      "GlowCart was founded in 2019 in Mumbai, India.",
      "Founders: Ananya Rao and Kabir Mehta.",
      "GlowCart started as an Instagram shop selling one product: the Rose Hand Balm.",
      "GlowCart launched its own website (D2C store) in 2020.",
      "Brand promise: clean, fragrance-light beauty made for Indian weather.",
      "Best-selling product of all time: Rose Hand Balm.",
      "Signature ingredient used across the range: rosehip oil.",
      "GlowCart passed 120,000 customers in 2026.",
      "First offline pop-up store: Bandra, Mumbai, opened in 2024.",
      "All GlowCart products are cruelty-free.",
      "Refill pouches for the Rose Hand Balm have been sold since 2022.",
      "Next collection: the Spring Bloom collection launches on 1 March 2027.",
      "Spring Bloom collection items: a peach-shade lip tint, an SPF 50 gel sunscreen and a linen tote bag.",
      "VIP Insiders Cup winners get the Spring Bloom collection before everyone else.",
      "Coming after Spring Bloom: a Monsoon Repair hair serum, planned for June 2027.",
      "Coupon code GLOWLEAGUE gives 10% off for GlowCart League players.",
      "Free shipping on orders above ₹999.",
      "Delivery across India takes 2–5 days.",
      "Returns: 15 days on unopened products.",
    ],
  };
}

export function glowcartBrand() {
  return {
    id: "glowcart", slug: "glowcart", real: false, tagline: "Glow up, level up.", theme: {}, ...glowcartProfile(),
    products: [
      { id: "p1", name: "Winter Glow Serum", emoji: "🧴", price: 1299, category: "Skincare", details: "30 ml vitamin C and hyaluronic acid serum for dull winter skin; use 2–3 drops every morning before moisturiser; suitable for all skin types; fragrance-free." },
      { id: "p2", name: "Velvet Lip Tint", emoji: "💄", price: 599, category: "Makeup", details: "Matte-finish lip tint in 6 shades; infused with shea butter; lasts up to 8 hours; vegan and cruelty-free." },
      { id: "p3", name: "Cashmere Scarf", emoji: "🧣", price: 2499, category: "Accessories", details: "100% cashmere, 180 × 30 cm; available in camel, charcoal and blush; hand-wash cold only." },
      { id: "p4", name: "Hydra Night Cream", emoji: "🌙", price: 899, category: "Skincare", details: "50 ml overnight cream with ceramides and niacinamide; apply as the last step of a night routine; non-comedogenic." },
      { id: "p5", name: "Glow Tote Bag", emoji: "👜", price: 1799, category: "Accessories", details: "Recycled-canvas tote with an inner zip pocket and a laptop sleeve that fits up to 14-inch laptops." },
      { id: "p6", name: "Rose Hand Balm", emoji: "🌹", price: 349, category: "Body care", details: "75 ml hand balm with rosehip oil and glycerin; non-greasy; travel-size tube." },
    ],
    productStats: {
      p1: { reviews: 14, ratings: [5, 5, 4, 5, 4, 5], purchases: 22 },
      p2: { reviews: 21, ratings: [4, 5, 4, 4, 3, 5, 4], purchases: 35 },
      p3: { reviews: 6, ratings: [5, 4, 5], purchases: 9 },
      p4: { reviews: 11, ratings: [4, 4, 5, 3], purchases: 17 },
      p5: { reviews: 8, ratings: [4, 5, 4], purchases: 12 },
      p6: { reviews: 17, ratings: [5, 5, 5, 4, 5], purchases: 41 },
    },
    shop: [
      { id: "s1", name: "₹250 GlowCart Voucher", category: "Coupons", emoji: "🎫", cost: 300, stock: 100 },
      { id: "s2", name: "15% off next order", category: "Coupons", emoji: "🏷️", cost: 150, stock: 200 },
      { id: "s3", name: "Free shipping for 3 months", category: "Coupons", emoji: "🚚", cost: 200, stock: 100 },
      { id: "s4", name: "Velvet Lip Tint", category: "Products", emoji: "💄", cost: 450, stock: 25 },
      { id: "s5", name: "Winter Skincare Kit", category: "Products", emoji: "🧴", cost: 900, stock: 10 },
      { id: "s6", name: "Glow Tote Bag", category: "Products", emoji: "👜", cost: 600, stock: 15 },
      { id: "s7", name: "VIP Contest Entry Pass", category: "Passes", emoji: "🏆", cost: 400, stock: 50, grantsPass: true },
    ],
    ads: seedAds(),
  };
}

// Apple (real company, demo only): US market, USD, public facts only.
export function appleBrand() {
  return {
    id: "apple", slug: "apple", real: true, tagline: "Play Apple trivia. Win Apple rewards.", theme: BRAND_LOOKS.apple,
    name: "Apple",
    industry: "Consumer tech: smartphones, computers, wearables, chips, AI and everyday tech terms",
    market: "the United States", currency: "USD", timeZone: "America/New_York",
    facts: [
      "Apple was founded on April 1, 1976, by Steve Jobs, Steve Wozniak and Ronald Wayne.",
      "Apple's first product was the Apple I computer, sold in 1976.",
      "Apple's headquarters is Apple Park in Cupertino, California, opened in 2017.",
      "The Macintosh launched in January 1984, introduced by the famous '1984' TV ad.",
      "Apple's 'Think Different' ad campaign started in 1997.",
      "The first iPod launched in 2001 with the promise of '1,000 songs in your pocket'.",
      "Apple opened its first retail stores in 2001, in Virginia and California.",
      "The iTunes Store opened in 2003.",
      "Steve Jobs unveiled the first iPhone in January 2007; it went on sale in June 2007.",
      "The company changed its name from Apple Computer, Inc. to Apple Inc. in 2007.",
      "The App Store opened in July 2008.",
      "The first iPad launched in 2010.",
      "Tim Cook became Apple's CEO in August 2011.",
      "Siri was introduced with the iPhone 4S in 2011.",
      "Apple Pay launched in 2014.",
      "Apple Watch was announced in 2014 and went on sale in 2015.",
      "AirPods launched in 2016.",
      "Face ID was introduced with the iPhone X in 2017.",
      "In August 2018 Apple became the first US company valued at $1 trillion.",
      "Apple's own M1 chip first appeared in Macs in November 2020.",
      "Apple Vision Pro went on sale in the US in February 2024.",
      "Apple's Fifth Avenue store in New York City opened in 2006, known for its glass cube entrance.",
    ],
    products: [
      { id: "ap1", name: "iPhone 16", emoji: "📱", price: 799, category: "iPhone", details: "Launched September 2024 at $799 in the US. Has the Camera Control button and the A18 chip." },
      { id: "ap2", name: "MacBook Air M3", emoji: "💻", price: 1099, category: "Mac", details: "13-inch laptop launched March 2024 at $1099 in the US, with Apple's M3 chip and a fanless design." },
      { id: "ap3", name: "AirPods Pro 2", emoji: "🎧", price: 249, category: "Audio", details: "Wireless earbuds with Active Noise Cancellation and Adaptive Audio; $249 in the US." },
      { id: "ap4", name: "Apple Watch Series 10", emoji: "⌚", price: 399, category: "Watch", details: "Launched September 2024 from $399 in the US; Apple's thinnest Apple Watch at launch." },
      { id: "ap5", name: "iPad Air M2", emoji: "📲", price: 599, category: "iPad", details: "Launched May 2024 from $599 in the US, the first iPad Air in two sizes (11-inch and 13-inch)." },
    ],
    productStats: { ap1: noStats(), ap2: noStats(), ap3: noStats(), ap4: noStats(), ap5: noStats() },
    shop: [
      { id: "as1", name: "20% off an accessory (demo coupon)", category: "Coupons", emoji: "🏷️", cost: 300, stock: 100 },
      { id: "as2", name: "Free shipping (demo coupon)", category: "Coupons", emoji: "🚚", cost: 150, stock: 200 },
    ],
    ads: [],
  };
}

// ---------- Four more demo brands (Yash, Dec 8): real US brands, public facts only ----------
// Catalog prices are approximate US list prices for the demo; check them on the brand's site before a client demo.
const stats = (ids) => Object.fromEntries(ids.map((id) => [id, noStats()]));
const demoBrand = (b) => ({ real: true, market: "the United States", currency: "USD", timeZone: "America/New_York", ads: [], ...b, productStats: stats(b.products.map((p) => p.id)) });

export function bonobosBrand() {
  return demoBrand({
    id: "bonobos", slug: "bonobos", name: "Bonobos", tagline: "Style trivia for guys who like pants that fit.",
    industry: "Men's fashion: menswear, fit, fabrics and online-first retail",
    theme: BRAND_LOOKS.bonobos,
    facts: [
      "Bonobos was founded in 2007 by Andy Dunn and Brian Spaly.",
      "Bonobos started in New York City.",
      "Bonobos began by selling one product online: men's pants with a better fit.",
      "Bonobos was one of the first big direct-to-consumer menswear brands that sold mainly online.",
      "Bonobos opened 'Guideshops': stores where you try on clothes and get them shipped, instead of taking them home that day.",
      "Walmart bought Bonobos in 2017.",
      "In 2023 Walmart sold Bonobos to WHP Global and Express.",
      "Bonobos is known for offering pants in many fits, such as slim, athletic and straight.",
      "Bonobos sells pants, shirts, suits, outerwear and swim shorts for men.",
      "Andy Dunn wrote a book about his life and building the company, called 'Burn Rate'.",
    ],
    products: [
      { id: "bo1", name: "Stretch Washed Chinos", emoji: "👖", price: 99, category: "Pants", details: "Bonobos' signature chinos in stretch cotton, in several fits and many colors. Approximate US price for the demo." },
      { id: "bo2", name: "Riviera Short Sleeve Shirt", emoji: "👕", price: 89, category: "Shirts", details: "Lightweight printed short-sleeve shirt for warm weather. Approximate US price for the demo." },
      { id: "bo3", name: "Jetsetter Stretch Wool Suit Jacket", emoji: "🧥", price: 450, category: "Suits", details: "Travel-friendly stretch wool suit jacket, part of the Jetsetter suit. Approximate US price for the demo." },
      { id: "bo4", name: "Banana Stand Swim Trunks", emoji: "🩳", price: 68, category: "Swim", details: "Quick-dry men's swim trunks with an elastic waist. Approximate US price for the demo." },
      { id: "bo5", name: "Premium Oxford Shirt", emoji: "👔", price: 98, category: "Shirts", details: "Classic button-down oxford shirt in soft cotton. Approximate US price for the demo." },
    ],
    shop: [
      { id: "bs1", name: "20% off a full-price order (demo coupon)", category: "Coupons", emoji: "🏷️", cost: 300, stock: 100 },
      { id: "bs2", name: "Free hemming (demo coupon)", category: "Coupons", emoji: "🧵", cost: 150, stock: 100 },
    ],
  });
}

export function reformationBrand() {
  return demoBrand({
    id: "reformation", slug: "reformation", name: "Reformation", tagline: "Trend trivia. Sustainable style. Real rewards.",
    industry: "Women's fashion: dresses, denim, sustainable materials and fashion trends",
    theme: BRAND_LOOKS.reformation,
    facts: [
      "Reformation was founded in 2009 by Yael Aflalo in Los Angeles.",
      "Reformation started by selling restyled vintage clothing.",
      "Reformation is known for dresses, denim and a focus on sustainable fashion.",
      "Reformation makes many of its clothes in its own factory in Los Angeles.",
      "Reformation's 'RefScale' tracks the environmental footprint of its clothes, such as water use and carbon emissions.",
      "Reformation shows how each item compares with conventional clothing on its product pages.",
      "Private equity firm Permira bought a majority stake in Reformation in 2019.",
      "Hali Borenstein became Reformation's CEO in 2020.",
      "Reformation sells clothing, shoes, bags and bridal dresses.",
      "Reformation's stores let shoppers pick items on a touchscreen, and the clothes appear in the fitting room.",
    ],
    products: [
      { id: "re1", name: "Linen Midi Dress", emoji: "👗", price: 248, category: "Dresses", details: "Midi-length dress in linen, a Reformation summer staple. Approximate US price for the demo." },
      { id: "re2", name: "Cynthia High Rise Straight Jeans", emoji: "👖", price: 128, category: "Denim", details: "High-rise, straight-leg jeans. Approximate US price for the demo." },
      { id: "re3", name: "Silk Slip Dress", emoji: "✨", price: 278, category: "Dresses", details: "Bias-cut slip dress in silk. Approximate US price for the demo." },
      { id: "re4", name: "Knit Cardigan", emoji: "🧶", price: 148, category: "Knitwear", details: "Soft knit cardigan for layering. Approximate US price for the demo." },
      { id: "re5", name: "Leather Ballet Flats", emoji: "🥿", price: 198, category: "Shoes", details: "Classic leather ballet flats. Approximate US price for the demo." },
    ],
    shop: [
      { id: "rs1", name: "15% off your next order (demo coupon)", category: "Coupons", emoji: "🏷️", cost: 300, stock: 100 },
      { id: "rs2", name: "Free shipping (demo coupon)", category: "Coupons", emoji: "🚚", cost: 150, stock: 200 },
    ],
  });
}

export function nikeBrand() {
  return demoBrand({
    id: "nike", slug: "nike", name: "Nike", tagline: "Sneaker trivia, training streaks, real gear.",
    industry: "Athletic apparel and gear: sneakers, sportswear, sports and sneaker culture",
    theme: BRAND_LOOKS.nike,
    facts: [
      "Nike was founded in January 1964 as Blue Ribbon Sports by Phil Knight and Bill Bowerman.",
      "Blue Ribbon Sports first sold running shoes made by Onitsuka Tiger, a Japanese brand.",
      "The company took the name Nike in 1971, after the Greek goddess of victory.",
      "The Swoosh logo was designed in 1971 by Carolyn Davidson, a graphic design student, for $35.",
      "Nike's world headquarters is in Beaverton, Oregon.",
      "Bill Bowerman was a track coach at the University of Oregon.",
      "Nike Air cushioning first appeared in the Nike Tailwind running shoe in 1978.",
      "The first Air Jordan shoe was released in 1985.",
      "Nike's 'Just Do It' slogan was introduced in 1988.",
      "The Air Max 1, with visible Air cushioning, launched in 1987.",
      "The Air Force 1 basketball shoe first came out in 1982.",
      "Elliott Hill became Nike's CEO in October 2024.",
    ],
    products: [
      { id: "nk1", name: "Air Force 1 '07", emoji: "👟", price: 115, category: "Sneakers", details: "The classic white leather basketball-style sneaker, first released in 1982. Approximate US price for the demo." },
      { id: "nk2", name: "Air Max 90", emoji: "👟", price: 130, category: "Sneakers", details: "Running-inspired sneaker with visible Max Air cushioning in the heel. Approximate US price for the demo." },
      { id: "nk3", name: "Pegasus 41", emoji: "🏃", price: 140, category: "Running", details: "Everyday running shoe from the long-running Pegasus line. Approximate US price for the demo." },
      { id: "nk4", name: "Tech Fleece Full-Zip Hoodie", emoji: "🧥", price: 135, category: "Apparel", details: "Lightweight, warm fleece hoodie. Approximate US price for the demo." },
      { id: "nk5", name: "Dri-FIT Training T-Shirt", emoji: "👕", price: 35, category: "Apparel", details: "Sweat-wicking training tee using Nike's Dri-FIT fabric. Approximate US price for the demo." },
    ],
    shop: [
      { id: "ns1", name: "$20 off sneakers (demo coupon)", category: "Coupons", emoji: "🏷️", cost: 300, stock: 100 },
      { id: "ns2", name: "Free shipping (demo coupon)", category: "Coupons", emoji: "🚚", cost: 150, stock: 200 },
    ],
  });
}

export function amazonBrand() {
  return demoBrand({
    id: "amazon", slug: "amazon", name: "Amazon", tagline: "Deal-hunter trivia and shopping leagues.",
    industry: "Online marketplace and retail: e-commerce, devices, delivery, cloud and shopping trends",
    theme: BRAND_LOOKS.amazon,
    facts: [
      "Amazon was founded by Jeff Bezos in July 1994 in Bellevue, Washington.",
      "Amazon started as an online bookstore; its website opened to the public in July 1995.",
      "Amazon's first name was Cadabra.",
      "Amazon became a public company in May 1997.",
      "Amazon Prime launched in 2005, first offering free two-day shipping.",
      "Amazon Web Services (AWS) launched in 2006.",
      "The first Kindle e-reader went on sale in November 2007.",
      "The Amazon Echo smart speaker with Alexa launched in 2014.",
      "Amazon bought Whole Foods Market in 2017.",
      "Andy Jassy became Amazon's CEO in July 2021.",
      "Amazon's headquarters is in Seattle, Washington.",
      "Prime Day, Amazon's yearly sale for Prime members, started in 2015.",
    ],
    products: [
      { id: "am1", name: "Echo Dot (5th Gen)", emoji: "🔊", price: 50, category: "Devices", details: "Compact smart speaker with Alexa. Approximate US price for the demo." },
      { id: "am2", name: "Kindle Paperwhite", emoji: "📖", price: 160, category: "Devices", details: "Waterproof e-reader with a glare-free display. Approximate US price for the demo." },
      { id: "am3", name: "Fire TV Stick 4K", emoji: "📺", price: 50, category: "Devices", details: "Streaming stick for 4K TVs, with an Alexa voice remote. Approximate US price for the demo." },
      { id: "am4", name: "Ring Battery Doorbell", emoji: "🔔", price: 100, category: "Smart home", details: "Video doorbell from Ring, an Amazon company. Approximate US price for the demo." },
      { id: "am5", name: "Prime membership (1 year)", emoji: "📦", price: 139, category: "Membership", details: "Yearly Prime membership with fast free shipping, Prime Video and more. Approximate US price for the demo." },
    ],
    shop: [
      { id: "zs1", name: "$10 gift card (demo coupon)", category: "Coupons", emoji: "🎫", cost: 400, stock: 100 },
      { id: "zs2", name: "Free one-day delivery (demo coupon)", category: "Coupons", emoji: "🚚", cost: 150, stock: 200 },
    ],
  });
}

// Demo contests for the four new brands: a quiz-only trivia sprint (the Demo Day setup) and one other kind of contest.
const DEMO_NAMES = ["Jordan P", "Emily R", "Chris T", "Maya L", "Tyler B", "Ava K", "Noah S", "Olivia M"];
const demoPlayers = (max) => DEMO_NAMES.map((name, i) => ({ name, points: Math.round((max - (i * (max - 30)) / (DEMO_NAMES.length - 1)) / 5) * 5, seeded: true }));
const NO_SCORE = { review: 0, photo: 0, rating: 0, referral: 0, purchase: 0, ad: 0, quiz_correct: 0, quiz_perfect: 0, streak: 0 };
export function demoContests(brand, days = 30) {
  const endsAt = Date.now() + days * 86_400_000;
  const trivia = {
    id: `${brand.id}-trivia`, brandId: brand.id, name: `${brand.name} Trivia Sprint`, tag: `FREE ENTRY · Quiz only · ${days} days`, status: "live", endsAt,
    desc: `5 quick questions about ${brand.name} and its industry. Top 5 win ${brand.name} rewards.`,
    entry: { type: "free", fee: 0 },
    prizes: [{ upTo: 1, coins: 0, note: `${brand.name} gift card (demo prize)` }, { upTo: 3, coins: 0, note: "20% off coupon (demo prize)" }, { upTo: 5, coins: 0, note: "Free shipping coupon (demo prize)" }],
    scoring: { ...NO_SCORE, quiz_correct: 20, quiz_perfect: 50 },
    quiz: { enabled: true, topic: "brand_industry", difficulty: "balanced", questions: 5, maxPlays: 3 },
    seedPlayers: demoPlayers(250), tally: {},
  };
  const other = {
    bonobos: { name: "Bonobos Fit Review League", desc: "Review and rate the pieces you own, add a photo of the fit, and climb the board.", scoring: { review: 30, photo: 40, rating: 10, streak: 5 } },
    reformation: { name: "Reformation Referral Race", desc: "Invite friends and keep your daily streak going. Most referrals wins.", scoring: { referral: 50, streak: 10, review: 20 } },
    nike: { name: "Nike Training Streak League", desc: "Open the app every day, watch training tips and review your gear.", scoring: { streak: 10, ad: 15, review: 20, purchase: 50 } },
    amazon: { name: "Amazon Deal Hunter League", desc: "Shop with your League coupon, review what you bought and catch the daily deal ad.", scoring: { purchase: 100, review: 30, ad: 15, streak: 5 } },
  }[brand.id];
  return other ? [trivia, {
    id: `${brand.id}-league`, brandId: brand.id, name: other.name, tag: `FREE ENTRY · ${days} days`, status: "live", endsAt, desc: other.desc,
    entry: { type: "free", fee: 0 }, prizes: trivia.prizes, scoring: { ...NO_SCORE, ...other.scoring },
    quiz: { enabled: false, topic: "brand_industry", difficulty: "balanced", questions: 5, maxPlays: 3 },
    seedPlayers: demoPlayers(400), tally: {},
  }] : [trivia];
}
// What a private demo starts with (made in /super for one booked call; see "Private demos" in server.js): a quiz and a
// review league that run until it expires, with example players and prizes, and two example coupons in the shop.
// Contest names leave the brand's name out: they are copied into the coin ledger, which is kept.
export function privateDemoContests(B, endsAt, days) {
  const base = () => ({ brandId: B.id, status: "live", endsAt, tag: `FREE ENTRY · ${days} days`, entry: { type: "free", fee: 0 }, tally: {},
    prizes: [{ upTo: 1, coins: 500, note: "25% off coupon (example)", kind: "coupon" }, { upTo: 3, coins: 250, note: "Free shipping coupon (example)", kind: "coupon" }, { upTo: 10, coins: 100, note: "" }] });
  return [
    { ...base(), name: "Trivia Sprint", desc: `5 quick questions about ${B.name} and its industry. Top 10 win example rewards.`,
      scoring: { ...NO_SCORE, quiz_correct: 20, quiz_perfect: 50 }, quiz: { enabled: true, topic: "brand_industry", difficulty: "balanced", questions: 5, maxPlays: 3 }, seedPlayers: demoPlayers(250) },
    { ...base(), name: "Review League", desc: "Review and rate the products you own, and come back every day to keep your streak.",
      scoring: { ...NO_SCORE, review: 30, rating: 10, streak: 5 }, quiz: { enabled: false, topic: "brand_industry", difficulty: "balanced", questions: 5, maxPlays: 3 }, seedPlayers: demoPlayers(400) },
  ];
}
export const privateDemoShop = () => [
  { id: "s1", name: "10% off your next order (example)", category: "Coupons", emoji: "🏷️", cost: 300, stock: 100, grantsPass: false },
  { id: "s2", name: "Free shipping (example)", category: "Coupons", emoji: "🚚", cost: 150, stock: 100, grantsPass: false },
];
export const NEW_DEMO_BRANDS = [bonobosBrand, reformationBrand, nikeBrand, amazonBrand];

export function seedBrands() {
  const all = [glowcartBrand(), appleBrand(), ...NEW_DEMO_BRANDS.map((f) => f())];
  return Object.fromEntries(all.map((b) => [b.id, b]));
}

// Time zones a brand admin can pick (streak days and the daily ad cap reset at midnight there).
export const TIME_ZONES = ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "Europe/London", "Asia/Kolkata"];
