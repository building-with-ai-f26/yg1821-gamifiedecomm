// Seed data for the demo brands (Post-Demo Day Step 1: brands side by side).
// Each brand keeps its own profile, catalog (with review/rating/purchase stats), Rewards Shop items and ad campaigns.
// Contests point at a brand with `brandId`; players keep one Credexon coins wallet per brand (see server.js).
//
// GlowCart is fictional. Apple is a real company used as a demo brand: its facts must be accurate public facts,
// and demo pages say they are not affiliated with Apple.

const now = () => Date.now();
const noStats = () => ({ reviews: 0, ratings: [], purchases: 0 });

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
    id: "glowcart", slug: "glowcart", theme: {}, ...glowcartProfile(),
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
    id: "apple", slug: "apple", theme: {},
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

export function seedBrands() {
  return { glowcart: glowcartBrand(), apple: appleBrand() };
}

// Time zones a brand admin can pick (streak days and the daily ad cap reset at midnight there).
export const TIME_ZONES = ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "Europe/London", "Asia/Kolkata"];
