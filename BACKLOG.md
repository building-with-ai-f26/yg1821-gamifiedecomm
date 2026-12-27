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
- [ ] Scheduled database backups beyond Neon's free restore window. The daily job is written and tested against a pretend Neon (`scripts/daily-backup.mjs`); it needs Credexon's own private repository and a Neon API key to run. It keeps copies inside Neon only: once the database is paid for, add a weekly copy kept somewhere else.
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

## Open after the Dec 24 bug review (branch fix/bugs-dec24)
Findings in the review of 7f10a9d that this branch did not fix, and the parts the fixes left out.
- [ ] **Check production for V1-1 (read-only):** during the 24 Dec deploy the old copy may have let players repeat product actions. Run `select id from app_row where kind='user' and data->'done' <> '{}'::jsonb;` in Neon; if rows come back, add a v19 upgrade that runs `migrateProductActions()` again.
- [ ] **Rollback safety (V1-3, B3-10):** docs now say never deploy older than 9971af7 and restore the Neon backup instead. Optional code fix: keep writing `u.done` beside `wallet.done` for a release so older code still sees actions.
- [x] **Check `TRUST_PROXY` on staging** (24 Dec): Render's edge adds 3 entries, so the default on Render is now 3 (SECURITY.md). Re-check on production after the deploy with the live security tests.
- [ ] **Code lock-out (R1-3, R2-2):** anyone can turn codes off for a chosen email for a day (the link still works). Owner decision: per-email-and-connection cap with a looser per-email cap, or 6-digit codes, or link-only sign-in for admin emails (B2-3 part).
- [ ] **Sign-in email abuse, rest of B2-7:** a per-address ceiling across all connections, a global hourly cap or alert, a bot check, a separate Brevo key for staging (new service or Render settings: ask first).
- [ ] **B2-4 rest:** limit /admin reached through a player-app sign-in to 12 hours (changes how long admins stay signed in).
- [ ] **B2-9:** one brand admin can use up the shared daily AI allowance (300) for every brand. Per-brand allowance and a per-brand "Fill pool" limit (a limit decision).
- [x] **B1-4:** pool sets are handed out in the same order, so a second account learns the next set's answers. Pick a random unseen set; per-player sets for prize contests. *(Done Dec 27, first-client batch: random unseen set; own sets per player for prize contests stays open (more AI cost).)*
- [x] **B1-10:** names can copy another player's with a double space or a look-alike letter; squeeze spaces, compare a folded form, keep it in an index. *(Done Dec 27, first-client batch.)*
- [ ] **B2-16:** `/api/super/admins`, the demo-players route and `POST /api/profile` scan every player; use `userByEmail` and a name index. *(Dec 27: names have an index and `/api/super/admins` uses `userByEmail`; the demo-players route is left.)*
- [ ] **B3-4 rest:** log lines (events, ledger, track) the old copy writes during a deploy overlap reach the new copy's memory only at its next restart (the admin totals add them after 5 minutes, Dec 27); each copy keeps its own `trackSeq`.
- [ ] **B2-2 rest:** no start-up check for contests already saved with the same id (repairing one changes production data).
- [x] **B1-2 rest (product):** a quiz started just before `endsAt` and finished after it scores 0; count answers given before the end, or warn the player when a quiz can't be finished in time. *(Done Dec 27, first-client batch: the player is warned before a play is used.)*
- [x] **B3-3 rest:** the player whose live AI call raced a facts change still gets that one quiz from the old facts (it stays out of the pool). *(Done Dec 27, first-client batch.)*
- [ ] **B1-16 rest:** My Profile doesn't show Spin Wheel and Scratch Card wins separately.

## From the Dec 26 test of batch 1 on a copy of the live data (none blocks the release; all but two were already live)
- [ ] **Winner names from emails (medium, privacy):** 8 saved winner rows on 6 ended Apple and GlowCart contests have no player key, so 2 real players' email first parts show as names to everyone. Fix: a v19 step that fills `w.user` from the matching `prize_paid` event (changes production data: owner's OK first), then `winnerName()` hides them. Also count names shown on other players' winner rows as taken in `POST /api/profile`.
- [x] **Reports tab counts every brand (medium):** `GET /api/admin/reports` sums `u.stats` (quiz plays, ads, purchases, referrals at all brands); use `playerAtBrand(u, B).stats`. *(Done Dec 27, first-client batch: was already fixed before Dec 27.)*
- [x] **Names in Hindi and Tamil are garbled (low, matters for India):** the name filter drops combining marks. Normalise to NFC and allow `\p{M}` (capped), squeeze spaces. *(Done Dec 27, first-client batch.)*
- [ ] **Brand dashboard totals from before 9 Dec (low):** since B2-15, events with no brand (before the brand split) no longer count, so Overview shows 0 reviews and redemptions for the demo brands while Reports still has them. Work out the brand at read time (product or shop item id) if wanted.
- [x] **Between `endsAt` and the auto-end (up to a minute):** the contest still shows as live and an Earn tap uses up the product's one-time action for no points. Show it as ended when `!isLive(c)`; don't mark the action done when nothing was credited. *(Done Dec 27, first-client batch.)*
- [ ] **Deploy overlap, two copies writing at once:** changes saved less than ~250 ms apart on the old and new copy overwrite each other (a redeem undone, ratings or stock lost, track numbers repeated), sign-in codes in the meta row can come back, an answer given during the final save after SIGTERM is lost, and an ad started on one copy can't finish on the other. Fix: one writer at a time (the old copy stops writing when the new one says hello), login codes in their own rows, `track()` numbers from the database, `server.close()` before the final save. Until then, deploy at a quiet time. *(Dec 27: each copy first takes in what the other saved, and a stopping copy refuses changes; two changes to the same row within a quarter of a second can still clash, also both copies ending the same contest in that quarter second (two prize lines); claiming the contest in Postgres first would close it. A copy that can't reach the database keeps a player's own changes and saves its older row when the database is back, over what the other copy paid that player meanwhile (seen with a prize: the ledger has it, the wallet doesn't; `/super`'s coin check shows it). A quiz start answered during the last save of a stopping copy can be lost; no play is used.)*
- [ ] **Small hardening:** a JSON body of `null` gives 500 on every POST route (`readBody` should answer 400); contest and shop item names have no length limit (60/40); shop item events carry no `brandId`; the daily wrong-code cap lives in memory and resets on restart; `clientIp()` falls back to a caller-sent entry when there are fewer than `TRUST_PROXY` entries (never on Render). *(Dec 27: bodies that aren't an object get a 400; contest and shop item names stop at 60 characters.)*
- [ ] **Security test fixtures:** `tests/security-test.mjs` joins the demo contest `winter` and copies "Vikram L"; on the live data those don't exist (23/25). Pick a live contest and a seeded name from `/api/state`.
- [ ] **Rollback runbook:** while 7f10a9d serves again, duplicate buys (B1-5), admin sign-out (B2-4) and chosen names (B1-9) reopen, and its start-up can lose changes made in that minute (B3-4) or pay a contest that ends then twice. Roll back only at a quiet time, away from any contest's `endsAt`. Open tabs of the old page can't finish a quiz on the new server until reloaded.
- [x] **V1-2:** an old action whose brand can't be worked out shows as "not done" but is refused with "Already done" (page and server should agree). *(Done Dec 27, first-client batch.)*
- [ ] **V1-4:** names and unmasked admin recordings sent to PostHog before PR 5 are still there; delete them in PostHog or say so on the privacy page.
- [x] **V1-5:** How to Play tells every brand's players about "the beauty and e-commerce industry"; use the brand's own industry. *(Done Dec 27, first-client batch.)*
- [ ] **Repeat-order study (V2-1 to V2-8, `lib/study.js`):** false "clear difference" results from checking often, verdicts from as few as 4 shoppers, group assignment not pinned by tests, one bad row breaks the report, date-only dates read as UTC, refunded orders counted, the same customer written two ways, one of the two hash codes unlabelled.
- [ ] **Ops plans (V2-9, V2-10):** the incident plan states no legal reporting deadlines (India's 6-hour rule), and the Neon restore test never checks the app runs on the copy (its suggested check is unsafe).

## From pilot batches 2 and 3 (Dec 26)
- [ ] **For the lawyer, before a real brand goes live:** can players aged 13 to 17 win goodies and is a parent's consent needed; India treats under-18s as children (DPDP Act); which US and Indian states to close; whether asking is enough proof; what to do with the email of someone who says they are under 13. Then set the closed places in `/super` and finish `/terms`, `/rules`, `/privacy`.
- [ ] **Delete the account of someone under 13:** today the account and email stay (only "refused" is saved). Belongs with the privacy requests task (GitHub issue 14).
- [ ] **Someone refused at one brand after passing at another** drops off the boards and gets no prize there, and can no longer open the coins and coupons they had. Decide with the lawyer whether they keep them.
- [ ] **A wrong birth date can't be undone.** The form reads the answers back before sending, but there is no staff action to clear a mistake. Decide if `/super` should have one (with a reason).
- [ ] **Store sign-ins and the check:** ask for an emailed code before the check in a store session? It would stop a brand from answering for a shopper, at the cost of one more step for everyone coming from a store.
- [x] **Database connection drops (`lib/store.js`):** when Postgres closes the listen connection (seen in Render's log on 26 Dec at 1:13 PM IST), the app doesn't reconnect it. Reconnect with a delay. (A lost pool connection is logged and replaced since Dec 27; before, it could stop the app.) *(Done Dec 27, first-client batch: opened again before the next change, never on a timer.)*
- [ ] **Try the Shopify guide on a real store** (a free Shopify development store is enough): `/shopify.html` step by step, then a real product export through `scripts/load-products.mjs`. Correct both, take away the "Not yet tested" box and the noindex line, and link the guide from `/developers#embed`.

## Quiz: found while testing the Dec 27 fix (all older than it)
- [x] **A crowd can go past the daily AI limit** (31 calls with a limit of 5 in the test): one call runs per contest, everyone waiting shares it, and calls count from when they start (Dec 27).
- [x] One player starting the same quiz from three tabs, when an answer fails, can use two plays. *(Done Dec 27, first-client batch.)*
- [x] A cut-off AI answer is logged without its tokens and cost. *(Done Dec 27, first-client batch.)*
- [x] Pressing the pool button right after a facts or catalog change does nothing while an older set is still being written; press it again a minute later. *(Done Dec 27, first-client batch.)*
- [x] An AI call that hangs keeps the pool from filling until it times out: now given up after 2 minutes (it was 10), and players who wait look in the pool again every 3 seconds (Dec 27).
- [ ] **Two copies, one code:** while a deploy runs, the old and new copy can each give out the same discount code within about a quarter of a second. Claim the code in the database itself. Until then, deploy at a quiet time.

## From the control batch (Dec 27)
- [ ] **Closing a League for good:** a lock is meant to be lifted again. To end one, let its contests end, leave it open for an announced time so players can spend their coins, then lock it. No button for this yet.
- [ ] **Own web address for the League** (for example league.credexon.com), so clients' links and embeds point at something we own and can move: needs the Cloudflare login for credexon.com.
- [ ] Contract reminders by email (now only a list in `/super`).
- [x] Editing a contest with the duration left blank rewrites its label to "7 days" (older than this batch). *(Done Dec 27, first-client batch.)*

## Done
- [x] Build 2: points per contest, max 5 live contests, AI quiz (5 questions, 5 plays, no repeats), Rewards Shop Earn and Redeem tabs, general leaderboards, admin sketch, AI cost and token log.
- [ ] **Welcome coins for a first client:** the number (500 today, `/super` can set 0 to 5,000 per brand) and the highest allowed are the owner's to decide. A shop item at or below that price can be taken without playing.
- [ ] **Launching a contest doesn't fill its question pool:** the admin is told to tap + Fill pool. Filling by itself costs up to 12 AI calls (about $0.04) per launch: owner's decision. Same for refusing a launch while the brand still has only its placeholder product or fewer than 3 facts.
- [ ] With 100,000 players who picked a name, rebuilding the player indexes takes about 0.4 s (0.1 s before the name check); it happens again after each batch of rows from the other copy during a deploy. Build the name map only when a name is checked.
- [ ] A copy that wasn't listening doesn't learn which rows the other copy deleted meanwhile (a sign-out, a deleted review); it only reads changed rows.
