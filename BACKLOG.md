# Backlog: pending functionality

What Build 2 deliberately left out, so the next builds stay small and reviewable. Move items to "Done" with the commit that shipped them.

## Build 3 (due Nov 23): brand admin panel, properly
- [x] **Admin login**: signed-in emails in `ADMIN_EMAILS` (Build 3). Roles done since: Credexon staff (`ADMIN_EMAILS`), brand admins invited from `/super` (one admin can manage several brands), and super admins (`SUPER_ADMIN_EMAILS`).
- [ ] **Full admin panel design**, following the Credexon platform dashboard: vendor management, industry config, game library, scoring system, fantasy contests, ad campaigns, revenue & billing, reports, user analytics, rewards ledger.
- [x] **Multi-brand (vendor) support**: each brand has its own catalog, contests, shop, coin wallets, admins, API keys, webhook and embed allow-list (demo brands GlowCart, Apple, Amazon, Nike and others). Marketplaces run one brand per vendor, with the client's vendor id as the brand's `externalId` and bulk vendor import in `/super` (Dec 11).
- [x] **Contest auto-end** with automatic prize payout at the end date (Build 3). Still to do: scheduled start dates.
- [x] **Brand product catalog editor**: add, edit or remove products and details used by the brand quiz (Build 3).
- [x] **Brand profile editor**: brand admins edit the facts the quiz uses (Build 3). Still to do: warn when a fact is out of date (e.g. a launch date has passed).
- [ ] **Admin quiz review**: approve, edit or ban AI questions before they go live; flag reported questions.
- [ ] **Analytics charts**: daily active players, quiz funnel, retention, per-contest trends (PostHog dashboards plus in-app charts).

## Security follow-ups (from SECURITY.md)
- [x] Send sign-in emails from a Credexon sender instead of the NYU address: `yash@credexon.com` is verified in Brevo and live (Build 4).
- [ ] Authenticate `credexon.com` in Brevo: add its 4 DNS records (brevo-code TXT, 2 DKIM CNAMEs, DMARC TXT, listed in Brevo → Domains) in the **Cloudflare account that runs credexon.com's DNS** (domain registered at GoDaddy; owner of the Cloudflare login still to be found). Until then Brevo shows the sender as `yash@…brevosend.com` and company inboxes may reject or spam the email.
- [ ] Quiz difficulty honesty: R3 33/50 in the Build 4 eval; try a second AI pass that re-rates difficulty, average 3 eval runs per prompt.
- [ ] Admin second factor, or admin sign-in only from a verified company domain.
- [ ] Move inline scripts and click handlers into files so the Content-Security-Policy can drop `'unsafe-inline'`.
- [ ] Shared rate-limit store (e.g. Redis) before running more than one server instance.
- [ ] Scheduled database backups beyond Neon's free restore window.
- [ ] A Neon `dev` branch for local Postgres testing (today local runs use `data/db.json`).
- [ ] Auto-deploy from GitHub once the class organization approves Render's access (today: Manual Deploy).

## Developer experience
- [x] **API documentation page**: the client guide at `/developers` (integration levels with each endpoint marked required or optional, shopper sign-in, embed reference, marketplaces, starter kit, caveats), `/openapi.json` and `/postman.json` from `scripts/make-openapi.mjs` (Dec 11). The player and admin JSON routes are listed in `TECHNICAL.md`.

## Client integrations: need the owner's OK before any work
From the client's 7 integration problems (Dec 11). Each one changes a product or security rule, adds a public account, or sends real email, so it waits for Yash.
- [ ] **Organization account and key** (6–8 days): one key acting on several vendor brands, chosen per call. Changes the rule "the API key decides the brand". Open: may an org webhook receive every vendor's shopper emails? May an org key sign shoppers in?
- [ ] **Signed shopper token with the client's own user id** (3–4 days, +2–3 for players without an email): identity from a brand-signed token instead of only our cookie, passed by POST, never in a URL.
- [ ] **Full game inside the client's page** (8–12 days): relaxes "only /embed/<brand> may be framed" and cookie-only identity. Only for brands with a filled allow-list, Origin check made mandatory, popup fallback where third-party cookies are blocked.
- [ ] **Headless player API** (10+ days): clients build their own game screens; reverses the cookie-only identity rule.
- [ ] **Batch order call and products outside the catalog** (3–5 days): should orders for products outside the catalog earn points or only count in sales? Needs indexes first (player-id lookup, coupon search, order history).
- [ ] **What is a vendor?** A reporting tag inside one brand (one shared League and wallet), or its own brand as today. Decides vendor tags on purchases and reports.
- [ ] **Store-made sessions and names**: should a session made by a brand's store be blocked from renaming the shopper, or should names be per brand? Today one vendor's store sign-in can rename a shared shopper on every brand's boards.
- [ ] **Official npm and PyPI packages** for the starter kit (a new public account to own and maintain), instead of downloads only.
- [ ] **Removable "Powered by Credexon League" footer** in the widget (for example a paid white-label option); the Rules link stays.
- [ ] **Bulk vendor invites and keys**: should bulk import also invite vendor admins (real emails) or issue live keys? Today it creates brands and optional test keys only.
- [ ] **Sandbox brand** for clients to test sign-in links and webhooks end to end (test keys can't).
- [ ] **Purchases: fall back to email when externalId matches no one?** Today only the first identifier sent is used (playerId, else externalId, else email), so a Level 1 store that sends externalId for shoppers who never signed in through a store link gets `player: false` even when the email would match. The guide now says to send email without Level 2.
- [ ] **Sign-in-only live key without losing tap-to-claim?** Any live key sets `storeConnected`, which switches off tap-to-claim purchases and referrals. A Level 2-only brand (live key just for `/brand/shoppers/token`) loses purchase and referral points. Option: a key flag, or `storeConnected` only once the brand has reported a purchase. Referrals have no API at all yet.
- [ ] **Admin check on store sign-in**: `/brand/shoppers/token` answers 403 for brand admins of any brand, so a brand's key can tell whether an email is an admin somewhere else, and a vendor's own admins can't play their own League through the store. Options: check only this brand's admins, or answer the same way for every admin email.

## Players and accounts
- [x] **Real sign-up and login**: email magic link via Brevo (Build 3).
- [x] **Player list** for admins with email and last activity (Build 3). Still to do: active sessions and devices, sign out a player.
- [ ] Profile and "complete profile" points from the scoring sheet (login streak rewards Day 1/3/5/7 done in Build 4).

## Games and earning
- [x] **Spin Wheel and Scratch Card** (Dec 10): instant-win games for coins and coupons, admin Games tab, brand code pools, game library in `/super`. On Apple only for now.
- [ ] Roll the instant games out to the other demo brands once the owner has tried them on Apple (add from the `/super` game library); give each demo its own game mix.
- [ ] More game types for the library (Cart Blitz, daily and weekly challenges), each with its own rules.
- [ ] Real referral tracking (unique links, friend sign-up and first-game attribution, 50/month cap).
- [ ] Real purchases via the store's order webhook with coupon `GLOWLEAGUE` (+10 points per ₹1,000, 100 cap).
- [ ] Photo upload for photo reviews (today: simulated).
- [ ] Review quality check with AI (the earlier "AI review checker" idea), to stop low-effort reviews farming points.
- [ ] Ad engagement scoring (rewarded video, banner, click-through) with daily caps.

## Quiz quality and cost (Build 4 evals)
- [ ] **Eval set**: 10 cases (5 normal, 3 messy, 2 adversarial) checking every question is factually right, has exactly one correct answer, matches the difficulty, and never repeats for a player.
- [ ] Compare Claude Haiku 5.5 (current) against Claude Opus 5.5 on that eval; switch with `ANTHROPIC_MODEL` in `.env`.
- [x] Pre-generated question pools per contest so players don't wait and cost per play goes down (Build 3). Still to do: per-player sets for prize contests, so friends can't share answers.
- [ ] Timer per question and anti-cheat (today: answers are checked server-side, no timer).

## Platform
- [x] Real database (Neon Postgres) and cloud deploy (Render) (Build 3).
- [ ] Rewards ledger with audit trail for coins issued and redeemed.
- [x] Automated tests for points crediting, the 5-contest limit, quiz scoring and prize payout (Build 4: `npm test`, 14 tests).

## From the Build 4 outside check (Mayank, Vishal, Shivam)
- [x] Daily bonus for new players (Shivam), fixed Nov 30: check-in runs at sign-in, before a new player has joined a contest, so the Day 1 bonus is lost. Credit today's streak bonus when they join a contest, and show which days pay (1/3/5/7).
- [ ] "Instant bonus" (Shivam expected one): decide with Credexon what it should be before building.
- [x] "How it works" for new players: How to Play, Game modes and About pages, and a "New here?" banner on first visit (Build 5).
- [ ] Make Earn-action points obvious: a bigger "+N points" confirmation and the contest scores updating in view (testers missed the toast after a review).
- [x] Show players the admin-set rules on each contest: how points are scored, who wins and what each rank gets, and how Rewards Shop coupons work (pod feedback: Trenton, Michaela, Sebastien and Piyush). Done in Build 5: How to Play builds its scoring table from each live contest's settings; Game modes lists entry, end date and prizes.
- [x] Explain the business model in the app: Credexon League is a plugin a brand adds to its own store (testers didn't know GlowCart and didn't see who it is for). Done in Build 5: the About page says so.

## Done
- [x] Build 2: points per contest, max 5 live contests, AI quiz (5 questions, 5 plays, no repeats), Rewards Shop Earn and Redeem tabs, general leaderboards, admin sketch, AI cost and token log.
