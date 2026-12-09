# After Demo Day: multi-brand demos, branding, client API and client demo

Starts Dec 9, 2026 (after Demo Day on Dec 8). Each step is one small, reviewable change with its own tests, in the order below.

## Where we are (Dec 7)
- The app holds **one brand** (`db.brand` + `db.products`), and every contest, quiz and catalog belongs to it. For Demo Day the live brand was switched from GlowCart to **Apple (US market, USD)**: 2 live contests ("Apple Trivia Live", "Apple Fan Week"). The 6 GlowCart contests were ended, not deleted.
- Shipped Dec 7 (aea4f56): each brand has a **market and currency (USD, GBP, INR)**, used for catalog prices and quiz price questions. There's a **"Brand + industry" quiz mix** (no general knowledge), **reward prizes** (e.g. "Free AirPods Pro 2", "20% off coupon", "Free shipping") that land in the winner's My Coupons with a `WIN-` code, and an admin **"Questions & stats"** view (every pool question, its answer, and % of players who got it right).
- **Demo Day setup:** Apple Trivia Live uses Apple + consumer tech questions at mixed difficulty (1 easy, 3 medium, 1 hard per 5). Top 5 win: #1 Free AirPods Pro 2, #2–3 20% off Apple coupon, #4–5 free shipping coupon.
- GlowCart's facts and products are still in the code's seed data (`seedBrand()` and the seed products in `server.js`). Its 5 products' review, rating and purchase counts were removed with the products. They can come back from a Neon restore if wanted, which is a production data change and needs Yash's OK.
- Swapping brands like this is the problem the plan fixes. After step 1, brands live side by side and nothing is overwritten.

## Goal
**US first:** the demo brands, prices, quiz content and copy default to the US market (USD, US time zone for streaks and daily caps; today those follow India time). GBP and INR stay available for UK and Indian brands.

Four ready-to-show brand demos, plus the Apple one. Each demo has its own colors, catalog, quiz facts and contests. Each can be shown on its own (only its contests visible), and there are client-facing API docs so a brand can plug Credexon League into its store.

| Demo | Industry | Contest ideas |
| --- | --- | --- |
| Men's fashion | Apparel & grooming | Style trivia, "Rate the fit" photo reviews |
| Women's fashion | Apparel, beauty & accessories | Trend trivia, lookbook photo reviews, referral race |
| Electronics / apparel | Consumer tech & gear | Tech trivia (the Apple setup moves here), unboxing reviews |
| Retail marketplace (Amazon-style) | Multi-category e-commerce | Deal-hunter trivia, purchase league, review streaks |

## Step 1: Brands side by side (data model), about 1.5 days
- `db.brands[id] = { name, industry, facts, products, theme, slug }`; every contest gets a `brandId`. A one-time migration turns today's `db.brand` into `brands.apple`, restores `brands.glowcart` from the seed, and links each existing contest to its brand.
- `brandBrief(brandId)`, the question pools, the catalog editor and Earn actions all work per brand. Changing one brand clears only that brand's pools.
- Each brand keeps its own market, currency and time zone (today's single brand already has market and currency). Streak days and the daily ad cap follow the brand's time zone instead of India time.
- Players stay global (one account, one coin wallet). Contests, leaderboards and the shop's brand items are per brand.
- Tests: two brands' quizzes never mix facts; editing brand A leaves brand B's pool alone; the migration keeps every old contest and player.
- Run `npm run speed` before and after (storage shape changes).

## Step 2: Brand switcher, brand colors and currency in admin, about 1 day (done Dec 8: picker, add brand, colors with contrast check, tagline; brand-admin roles still to do)
- Admin header: pick the brand you're managing; the contest form, catalog, facts, shop and reports follow it.
- Brand page: primary, accent and background colors (color pickers with a contrast check), logo URL, short tagline, plus a live preview of a contest card and the quiz screen.
- Market, currency (USD / GBP / INR, already live) and time zone on the same page.
- Brand admin vs super admin roles: a brand admin sees only their brand (see Step 8 for the super admin view).

## Step 3: Branded player pages, about 1 day (done Dec 8: /b/<slug>, colors, real-brand note; logos not used)
- `/b/<slug>`, e.g. `/b/apple`, shows only that brand's contests, in its colors and with its logo. This is the demo link and QR for a given brand, so other brands never show up mid-demo.
- Colors are applied through the CSS variables that already exist (`--acc`, `--bg`, `--card` …), so no page rewrite is needed.
- The general leaderboard keeps all-time stats across brands; each contest board stays per contest (as now).

## Step 3b: The Credexon website, about 1.5 days (Yash, Dec 8) (done Dec 8: app/site.html at /, player app at /play, /developers preview)
The main website about Credexon's product, with the demos plugged in. Served by the League app for now (Render); moves to credexon.com later.
- **Where:** the site becomes the home page (`/`); the player app moves to `/play` (and `/b/<slug>` per brand from Step 3). Old links keep working: `/?brand=…` and QR codes that point at the home page get a big "Play the demo" button at the top. The admin stays at `/admin`.
- **Pages / sections:** Home (hero, one-liner, how it works in 3 steps, the 90 s video), **Why Credexon** (features: AI quiz, live leaderboards, contests, Rewards Shop, Earn actions, ads, admin analytics), **For brands** (repeat visits, reviews, first-party data, plug-in in a day; the load-test, speed and cost numbers), **Plans**, **Demos** (the 4 brand demos + Apple, each a card linking to its branded page), **About us** (team from the Application Fact Sheet: Yash, Mayank, Shalu, Vishal; DepX as development partner), **Contact** (email link; no form yet).
- **Plans (no prices yet, "Contact us"):** free **60-day pilot**; then a mix the brand chooses: **ad revenue share**, **% of sales made with Credexon coupons**, **per game click / active player**, and **custom game design** as a one-off project.
- **Look:** the video's style (navy arena, purple glow, gold for wins), plain HTML/CSS like the rest of the app, no new dependencies.
- **Docs link:** the API docs page (Step 6) gets a "Developers" link here once it exists.

## Step 4: Four contest templates, about 1 day (done Dec 8: picker in admin → Launch new contest; Trivia sprint 2 days, Review 7, Referral 14, Shopping 30; prizes 1000/500/200 coins for #1/#2–3/#4–10)
Presets in "Launch contest" that fill scoring, prizes, length and quiz settings in one click (all still editable):
1. **Trivia sprint**: quiz only, easy, 5 questions, 3 plays, 1–2 days. This is the Demo Day setup.
2. **Review & rate league**: reviews, photo reviews and ratings; 7 days.
3. **Referral race**: referrals and streaks; 14 days.
4. **Shopping league**: purchases with a brand coupon, plus ads and streaks; 30 days.

## Step 5: The four demo brands, about 1.5 days (seeded Dec 8: Bonobos, Reformation, Nike, Amazon with facts, catalogs, 2 contests each; catalog prices are approximate and need checking; quiz eval per brand still to run)
- For each: brand facts (15–20), catalog (5–8 products), colors and logo, one trivia sprint, one other template, and a few seeded demo players so boards don't look empty.
- **Use fictional brand names** for the client demos, with the industry style Yash wants (e.g. an Amazon-style marketplace with its own name). Real company names in a product we sell to brands can read as endorsement or impersonation, and sign-in emails must never carry them (already fixed: emails always say "Credexon League").
- Run the quiz eval per brand (`npm run eval`, about $0.13 each) and record the scores in `evals/README.md`.

## Step 6: Client API and its documentation, about 2 days (done Dec 8: v1 API, keys, webhook, admin Developers tab, /developers reference; embed tag, webhook retries and sandbox still to do)
- Versioned plug-in API under `/api/v1/brand/…`, with a per-brand **API key** (stored hashed, shown once, revocable in admin):
  - sync the catalog (products in, price and details);
  - report a purchase (order webhook → purchase points, coupon check);
  - map the store's signed-in shopper to a player (signed token, so the store vouches for the shopper and no second sign-in is needed);
  - read contests, leaderboards and winners;
  - webhook out: contest ended + winners, so the store can issue coupons.
- **Embed**: one `<script>` tag or iframe that shows a brand's contests inside its store, in its colors.
- **Docs**: an OpenAPI spec plus an `/api-docs` page (already in BACKLOG): every endpoint, example requests, error codes and rate limits; a quick-start ("add League to your store in 15 minutes"); and a security note (keys, webhooks signed with HMAC).
- Security: extend `tests/security-test.mjs` (wrong key, other brand's key, replayed webhook) and update `SECURITY.md` and `TECHNICAL.md`.

## Step 7: Client demo kit, about 1 day
> **Status (Dec 8):** done except the sandbox. Demo stores in `docs/demo/` (made by `scripts/make-demo-stores.mjs`), one-pager PDF, talk tracks in `journal/client-demo-scripts.md`, and a 2:12 recorded tour of the Amazon-style store. Sandbox postponed by Yash until a real client trial starts. Recording the tour caught two bugs, now fixed: the player's name was invisible in light looks with a dark sidebar, and the admin colour pickers showed as thin lines.

- A mock storefront page per demo brand (static HTML in `docs/demo/`) with the embed running live, so a client sees League inside "their" store.
- A sandbox: a second Render service with its own Neon branch for client demos, so demo traffic never touches the live board. Free tiers, if they still fit.
- A 3-minute client demo script and video per brand, plus a one-page PDF: what it is, how brands use it, pricing placeholder, API quick-start link.

## Step 8: Super admin dashboard (Credexon's view of all clients), about 2 days
> **Status (Dec 8):** first batch built (read-only): `/super` with the all-clients table, 30-day trends, per-brand drill-down (contests, pool health, top players by name, API and webhook health, AI) and CSV export. **Second batch (Dec 9):** pause/resume a brand, error and rate-limit counts (in memory, since the last restart), plan and this month's usage, printable client report (PDF). Live: `/super` for yash@credexon.com (added to `ADMIN_EMAILS` and `SUPER_ADMIN_EMAILS` in Render). Left for later: a read-only view of a brand's admin (only matters once brand-only admin logins exist; super admins are full admins today), billing, PostHog `brand` property.

For Yash as the platform owner: one place to see how every client brand is doing, separate from any single brand's admin.
- **Who:** a `SUPER_ADMIN_EMAILS` list (env variable, like `ADMIN_EMAILS`), behind its own `/super` page and `/api/super/*` routes with the same guard pattern. Brand admins can never open it.
- **All-clients overview:** a table with one row per brand. Columns: live contests, players (total, new this week, active in the last 7 days), contest joins, quiz plays and completion rate, average quiz score, Earn actions (reviews, ratings, referrals, purchases, ads), rewards and coupons issued vs used, and AI cost (from `db.aiUsage`, per brand).
- **Trends:** daily active players, quiz plays and joins per brand for the last 30 days (charts), plus week-over-week change, so a client that's slowing down stands out.
- **Per-client drill-down:** that brand's contests, top players (names only), question pool health (ready sets, % right per question, flagged questions), redemptions and estimated ad revenue.
- **Health and billing hooks:** last activity per brand, error and rate-limit counts, AI spend vs the daily cap. A plan or usage column ready for pricing, with billing itself left for later.
- **Actions:** impersonate-free "open this brand's admin" (read-only), pause a brand, export a client report (CSV/PDF) to send in a monthly check-in.
- Data: everything comes from the existing logs (`db.events`, `db.aiUsage`) once each event carries a `brandId` (step 1), so the dashboard needs no new tracking. PostHog dashboards get a `brand` property for deeper funnels.
- Tests: a brand admin gets 403 on `/api/super/*`; numbers on the overview match each brand's own admin page.

## Also before client demos
- **Email deliverability:** authenticate credexon.com in Brevo (4 DNS records; needs the Cloudflare login for credexon.com). Today the code reaches NYU inboxes in about 4 s, but other company inboxes may spam or reject it.
- **Hosting:** Render's free plan sleeps after 15 minutes (about 50 s to wake). A paid plan (about $7/month) avoids that before any client-facing demo.
- **Auto-deploy** from GitHub, once access is sorted.

## Decisions (Yash, Dec 8)
1. **Brand names: real brands** (Yash's call). The five demos: **Apple** (electronics), **Bonobos** (men's fashion), **Reformation** (women's fashion), **Nike** (apparel & gear), **Amazon** (marketplace). GlowCart stays in the data but isn't shown. Because these are real companies: brand facts must be accurate public facts only, no invented prices or claims, logos not copied (name in text only), each demo page carries a "Demo, not affiliated with <brand>" note, and sign-in emails keep saying "Credexon League".
2. **Wallet: one Credexon coins wallet per brand.** Each brand runs League on its own website, so a player's coins belong to that brand's League. There are no multi-brand games on one site; that is only for brand aggregators later. First target: direct brands.
3. **GlowCart: start fresh** from the seed data. No Neon restore.
4. **Time zone: per brand.** US brands default to America/New_York; streaks and the daily ad cap follow it.
5. Still open: sandbox and paid Render plan (step 7), and the super admin's first screen (step 8). Not needed until those steps.

## Step 1 in detail (done Dec 8, not deployed)
- `db.brands[id]` = name, slug, industry, facts, market, currency, timeZone, theme. Products, contests, shop items, ad campaigns and pools each carry a `brandId`.
- Migration (runs once on start): today's `db.brand` → `brands.apple`; GlowCart rebuilt from `seedBrand()` as `brands.glowcart` with fresh products; every existing contest gets the brand it was made for (GlowCart's ended contests → glowcart, the two Apple ones → apple). Nothing is deleted.
- Wallets: `user.wallets[brandId]` = coins, coupons, VIP pass, streak, ad count, history. Existing coins and coupons all move to the brand the app held at migration (Apple on the live site). The 500 welcome coins are given per brand on first visit.
- Per-brand: quiz brief and pools, catalog, Earn actions, streak and ad-cap day (brand time zone), shop, reports. Changing brand A's facts or catalog clears only A's pools.
- The player app picks the brand from `?brand=` (default: the first brand) until step 3 adds `/b/<slug>`; admin gets a brand picker in step 2 (step 1 keeps admin on the default brand).
- Tests: two brands' quizzes never mix facts; editing A leaves B's pool; wallets don't leak across brands; migration keeps every contest, player and coin. Run `npm run speed` before and after.
- Files: `server.js`, `lib/store.js` (migration hook if needed), `app/index.html` (brand from URL, wallet per brand), `tests/app.test.mjs`, `TECHNICAL.md`, `AGENTS.md` (key rules). One commit, tested locally, not deployed until you say.
Order from here: Step 2 (admin brand picker + colors) → Step 3 (branded pages) → Step 3b (website) → Steps 4–5 (templates, four demo brands) → Step 6 (API docs) → Steps 7–8.

Rough total: about 12.5 working days, in 9 reviewable changes (one PR each).
