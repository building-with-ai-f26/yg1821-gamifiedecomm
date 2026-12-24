# AGENTS.md — Coding Agent Operating Manual

> Give this file to your coding agent and check that it is using these instructions. Keep the stack, commands, and ground rules current.

## 1. Project Overview
- **What this repo builds:** Credexon League, where brands run points contests for their shoppers. Players join up to 5 contests, earn **points** through product actions (reviews, ratings, referrals, purchases) and an **AI-generated quiz**, climb each contest's leaderboard, and win **coins** they spend in the Rewards Shop.
- **Primary user & core workflow:** a shopper joins a contest, plays the quiz (5 AI questions, up to 5 plays), and climbs the leaderboard. See the living PRD in `docs/index.html`.
- **Tech stack:** Node.js 22+ (no framework) · plain HTML/CSS/JS front end · Anthropic SDK (`@anthropic-ai/sdk`) with Claude Haiku 5.5 and structured outputs via `zod` · Neon Postgres via `pg` (local JSON file when `DATABASE_URL` is empty) · email sign-in (4-digit code + backup link) via Brevo · hosted on Render · PostHog analytics · GitHub Pages for the public Product Page.
- **Live app:** https://credexon-league.onrender.com · Security audit: [`SECURITY.md`](SECURITY.md) · Technical docs, third-party services and where every credential lives: [`TECHNICAL.md`](TECHNICAL.md)

## 2. Commands
- **Install dependencies:** `npm install`
- **Set up secrets:** `cp .env.example .env`, then fill it in (never commit `.env`). Locally, leave `BREVO_API_KEY` empty and sign-in codes and links appear on screen; leave `DATABASE_URL` empty so the app uses `data/db.json`. Never put the production connection string on this laptop (it lives only in Render).
- **Run locally:** `npm start` (or `npm run dev` to auto-restart on changes) → player app http://localhost:3000, brand admin http://localhost:3000/admin
- **AI cost and token report:** `npm run usage`
- **Reset demo data (local only):** stop the server and delete `data/db.json`, or use "Reset demo data" in the admin panel (disabled on the live site)
- **Run security tests:** start a local copy with `BREVO_API_KEY=` (so no real emails go out), then `BASE_URL=http://localhost:3000 ADMIN_EMAIL=<an ADMIN_EMAILS address> node tests/security-test.mjs` (add `--with-ai` for the quiz-ownership check; one AI call). Live site, safe checks only: `BASE_URL=https://credexon-league.onrender.com node tests/security-test.mjs --live`
- **Run game-rule tests:** `npm test` (66 game-rule tests on a throwaway database plus 6 game-engine unit tests; no AI calls, no emails; `TEST_DATABASE_URL=<local Postgres>` runs them on Postgres)
- **Run the load test:** `npm run load -- --brands 20 --players 5000 --vus 200 --seconds 60` (throwaway database, 100,000 players, 200 playing at once; `--pg <local url>` for a local Postgres, `--app <dir>` to compare another commit). Run it before and after changes to storage or anything every request touches
- **Run the speed test:** `npm run speed -- --players 5000` (throwaway database filled with fake players; prints save size, page-load and Earn-action times). Run it before and after changes to storage, leaderboards or `/api/state`
- **Run the quiz eval:** `npm run eval -- --prompt v2` (or `v1` for the Build 3 prompt); about $0.13 a run. Rubric and results: `evals/README.md`
- **Make the admin password hash:** `node scripts/hash-password.js`, then put `ADMIN_PASSWORD_HASH=…` in `.env` and in Render (never the password itself)

## Project structure
| Path | What it is |
| --- | --- |
| `server.js` | Server: serves `app/`, JSON API for players and admin, sign-in routes, admin guard, rate limits, security headers, AI quiz generation (Claude) and question pools, contest auto-end, points/coins rules, cost and token logging |
| `lib/store.js` | Storage: state as rows (one per player, session, review, brand, contest, pool, plus meta) in `app_row` and log lines in `app_log` in Neon Postgres when `DATABASE_URL` is set; `data/db.json` (row lines) + `data/db.json.log.jsonl` otherwise. A save writes only changed rows |
| `scripts/speed-test.mjs` | Speed test with many fake players (`npm run speed`) |
| `scripts/load-test.mjs` | Load test: many brands and players, many playing at once (`npm run load`) |
| `lib/auth.js` | Magic-link and session helpers (hashed tokens, cookie settings, Brevo email), admin password hashing (scrypt) |
| `lib/brands.js` | Seed data for the demo brands (GlowCart, Apple): profile, catalog, shop, ads, time zone |
| `lib/games.js` | Instant-game engine (Spin Wheel, Scratch Card): weighted prize pick, average payout, settings checks, default settings, code-pool cleaning, the game library list |
| `lib/quiz.js` | Quiz prompt versions (v1, v2), output schema, category mix, question checks; shared by the server and the eval |
| `evals/` | Quiz quality eval: rubric, 10 test inputs, saved before/after results |
| `tests/app.test.mjs` | Automated game-rule tests (`npm test`) |
| `tests/games.test.mjs` | Unit tests for `lib/games.js` (odds over 10,000 picks, payout maths, settings checks) |
| `scripts/hash-password.js` | Makes `ADMIN_PASSWORD_HASH` |
| `TECHNICAL.md` | Architecture, API reference, third-party services and credentials inventory |
| `lib/ratelimit.js` | In-memory fixed-window rate limiter |
| `app/verify.html` | Page the sign-in email links to ("Sign me in" button) |
| `app/legal.html` | Draft terms, official contest rules and privacy at `/terms`, `/rules`, `/privacy` (marked "pending legal review") |
| `.github/workflows/test.yml` | Runs `npm test` on every push and pull request (no secrets) |
| `render.yaml` | Render blueprint: build/start commands and which environment variables the live app needs |
| `tests/security-test.mjs` | Security test suite (second account, admin lock, CSRF, headers, rate limit) |
| `SECURITY.md` | Security audit: what was checked, found, fixed and left |
| `app/index.html` | Player app: contests, contest tabs, quiz player, Rewards Shop (Earn/Redeem), leaderboards, wallet |
| `app/super.html` | Super admin (Credexon staff, `SUPER_ADMIN_EMAILS`): every client brand's players, activity, coupons, tracked sales, AI cost, plan and monthly usage, error and rate-limit counts, 30-day trends, per-brand drill-down, pause/resume a brand, CSV export and a printable client report (PDF) |
| `app/admin.html` | Brand admin panel for staff and invited brand admins with analytics, Reviews (list, export and delete), Reports (coins, coupons, earn actions, winners), launch/edit/end contests, quiz settings and question pools, brand facts and product catalog editors, shop items, player list, AI cost |
| `data/db.json` | Local demo database, created on first run (git-ignored) |
| `scripts/usage-report.js` | Prints AI calls, tokens, cost per quiz and latency from the local log |
| `docs/demo/` | Client demo kit on GitHub Pages: mock store per demo brand with the live embed (`scripts/make-demo-stores.mjs`), one-pager PDF (`scripts/html-to-pdf.swift`), recorded tour; talk tracks in `journal/client-demo-scripts.md` |
| `docs/` | Public Product Page (`index.html`) and the Build 1 static prototype (`prototype.html`) on GitHub Pages |
| `BACKLOG.md` | Pending functionality for the next builds |
| `journal/` | Working build notes (costs, problems, time) |

## Key rules of the app (keep these true when changing code)
- **Contest ranking:** real players are ranked by points, and a rank (and so a prize) needs at least 1 point (Dec 9 QA: joining and doing nothing wins nothing); on equal points whoever reached the score first ranks higher (`lastScoredAt`). Demo (seeded) players are shown but have no rank and never win: prizes go to real players by rank. Players get the top 20 rows plus their own (`publicBoard()`), never player ids or emails.
- **Leaderboards are cached** and worked out again only after a save (`changes` counter in `save()`); every change must call `save()` or players will see stale ranks.
- **Storage is rows** (`lib/store.js`): a save writes only rows that changed. Brands, contests, pools and settings are compared automatically, but **a changed player must be marked**: the signed-in caller (`ctx.user`) is marked after every request; any other player you change (prizes, client API, admin routes) needs `markUser(u)`, and sessions change only through `setSession`/`dropSession`. `npm test` runs with `STORE_VERIFY=1` and fails on an unmarked change. Players are found through the indexes (`brandPlayers(B)`, `contestPlayers(c)`, `userByEmail`), not by scanning `db.users`; a new way of adding a wallet or a contest join must call `indexUser(u)`.
- **Text reviews** require at least 30 words and allow up to 2,000 characters. Keep the honest-review disclosure above the text box. Save one `db.reviews[id]` row after scoring, with `earnedPoints` based on actual credits. Call `store.mark("review", id)` when adding a row and use `dropReview` when deleting. Keep review rows in `store.listen`. Save the session's internal player key in the private review row for deletion requests. Omit the email and keep the key out of all admin responses and exports. Only the selected brand's admins can see or delete its reviews through `/api/admin/reviews` and `/api/admin/reviews/delete`. Escape text, protect CSV cells and show “Reviewer received contest points” only for credited reviews. Keep review text out of player responses and logs. Deletion preserves earned points and once-per-product limits.
- **Mark the player before awaiting `save({ waitForWrite: true })`** for a text review, including one that earns zero points. Wait for the write on review and product deletion too. Track product actions in `u.wallets[brandId].done` because product IDs can repeat across brands. Keep unassigned historical counts out of brand responses and reports.
- **Review points and admin privacy** — Reuse the contest editor from Reviews. Preview points only from joined live contests and clear unsent drafts when the account changes. Reviews also fetches Overview. Keep internal player and staff keys out of every brand admin response, including standings, activity, contest payouts and Reports. Preserve those keys in server-side records.
- **Live updates:** open pages hold one Server-Sent Events connection (`GET /api/live`); `save()` triggers a "change" message (at most once a second, no player data) and pages reload `/api/state`. The page never reloads mid-quiz or while a text field has focus.
- **Logs** (`db.events`, `db.aiUsage`, `db.track`, `db.ledger`) are written line by line with `keepLog()`; never put them back in the state row.
- **Coins change only through `moveCoins(u, B, amount, kind, what, ref)`**: it updates the wallet, history and stats and writes the ledger line. Never write `W.coins` directly; `/super`'s ledger check flags any wallet that doesn't match.
- **Prizes** are coins, a reward note (e.g. "Free AirPods"), or both; a reward lands in the winner's My Coupons with a `WIN-` code when the contest ends.
- **Brands side by side:** `db.brands[id]` holds each brand's profile, time zone, catalog + stats, shop and ads; every contest has a `brandId`. Pages say which brand with `?brand=<id>` (sent as the `X-Brand` header; none = `db.defaultBrand`). Players keep **one Credexon coins wallet per brand** (`u.wallets[brandId]`: coins, coupons, VIP pass, streak, ad count, history), opened with the welcome coins on first visit (`walletOf()`). The 5-contest limit and Earn actions count only that brand's contests. Changing a brand's facts or catalog clears only its own pools (`clearPools(B)`). Real brands (e.g. Apple) use accurate public facts only.
- **Points** belong to one contest; **coins** are the wallet currency, paid as contest prizes and spent in the Rewards Shop.
- A player can be in at most `MAX_ACTIVE_CONTESTS` (5) live contests. An Earn action credits every joined live contest whose `scoring[action] > 0`. A brand with a live API key (`storeConnected`) gets real purchases from its store, so the tap-to-claim purchase and referral actions are refused there.
- Quiz points go only to the contest the quiz was played in. A play is used only when questions were generated successfully.
- **Open quiz and timer (Dec 9 bug sheet, approved):** a started quiz stays open on the player's row (`u.quizzes`) until finished: Play again, a refresh or ✕ Close and come back brings back the same questions and answers so far with no play used; after 30 minutes it is scored with the answers given. Each question has a 20 s countdown (`QUIZ_SECONDS`) from when it is shown: the page calls `POST /api/quiz/next` after an answer's result, so reading time isn't taken from the next question (at most `QUIZ_READ_MAX_SECONDS`, 10 s, of reading); time's up or a late answer is wrong, and the server keeps the time (never trust the browser's clock). Answers go in order. Loading text never names the AI vendor ("Getting your questions ready…").
- The quiz answer key stays on the server; never send `correct` indexes to the browser before the player answers.
- **Quiz mix:** the default topic `mix` gives 3 brand + 1 industry + 1 general-knowledge question per 5 (`quotaFor()` in `lib/quiz.js`); admins can pick brand + industry (`brand_industry`: 3 brand + 2 industry, no general knowledge); difficulty `balanced` = 1 easy, 3 medium, 1 hard per 5, brand-only, industry-only or general-only. Each brand has a market and currency (USD, GBP or INR): catalog prices and quiz price questions use it; Indian (INR) brands get the Build 4 prompt word for word. **Brand** questions may only use facts in that contest's brand (`db.brands[c.brandId].facts`) and its catalog (`brandBrief(B)`); industry and general questions must be well-established facts. Each question carries a `category` shown to the player.
- **Question pools:** each contest keeps up to `POOL_TARGET` (12) ready-made quiz sets in `db.pools` (each served to up to 60 players who haven't seen any of its questions), refilled in the background until full. A live AI call takes about 17 s, so fill the pool (admin → the contest's pool button; one click fills it all) before a crowd plays; with an empty pool, players wait for the set being written instead of each starting an AI call. Changing a contest's quiz settings, brand facts or catalog clears the pool; keep it that way so no quiz uses outdated facts.
- **Contest end:** live contests end and pay prizes automatically when `endsAt` passes (`autoEndContests()`); manual "End & pay" uses the same `endContest()`, which saves the paid winners on the contest. While a contest is live its board says "Current standings"; prizes are paid only at the end.
- **Instant games (Dec 10): Spin Wheel and Scratch Card** pay **coins and coupons only, never contest points** (owner's decision). A play (`POST /api/games/play`) takes the cost with `moveCoins(…"game_cost")`, the server picks the prize (`pickSegment`, `crypto.randomInt`) before the page animates, and pays with `moveCoins(…"game_win")` or a coupon in `W.coupons` (`game: id`). Game win history text must never start with "Prize" (the Rewards board counts those). Plays per player per day in `W.games` (brand time zone); a prize out of stock, over the game's daily coin budget (`B.gameDay`) or out of codes becomes the "Try again" prize. Settings are checked by `validateGameConfig` (at least one "Try again", average payout ≤ cost unless "generous"). **Only Apple has games for now** (owner, Dec 10: try it on Apple first, then other demos): a brand gets a game only when a super admin adds it from the **game library** in `/super` (`POST /api/super/games`, added switched off); the brand admin sets prizes and switches it on (admin → Games). Brand coupon codes go in `B.codePools` and are never sent back to the admin page.
- **Ads (simulated):** players watch an ad to the end in Rewards Shop → Earn (max `AD_DAILY_CAP` = 5 a day); points go to joined live contests whose `scoring.ad > 0`. The server checks the full length passed since "play". Admins launch own or partner-network campaigns in the Ads tab; network revenue is an estimate (eCPM), no real ad network is connected. Connecting a real network or storage for uploaded ad files is an Ask-me-first item (new paid service).
- **Login streak:** `POST /api/checkin` once per day (the brand's time zone); Day 1 = contest's `scoring.streak`, Day 3 ×2, Day 5 ×3, Day 7 ×5; credited like Earn actions to every joined live contest that scores it. A contest joined later the same day also gets that day's bonus (check-in runs at sign-in, often before a new player has joined anything).
- **Quiz prompt changes go through the eval:** change `lib/quiz.js`, run `npm run eval` before and after, and record the scores in `evals/README.md`. Keep `v1` so the old prompt can be re-run.
- **Admin sign-in:** magic link or email + password (`/api/auth/admin-login`, only `ADMIN_EMAILS`, scrypt hash in `ADMIN_PASSWORD_HASH`, 5 tries per 15 min). Admin sessions use their own cookie (`crx_admin`), so signing in to /admin never replaces the player account in the same browser. Never store or log the password.
- Every AI call is logged in `db.aiUsage` with tokens, cost and time; keep that when changing the AI code.
- Model is set by `ANTHROPIC_MODEL` in `.env` (default `claude-haiku-5-5`); never hardcode keys.
- **Identity comes only from the session cookie** (`ctx.user`). Never read who the player is from the request body or query string.
- **Client API** (`/api/v1/*`, `lib/brandapi.js`): the API key decides the brand, never a header or body; keys are stored only as hashes; test keys (`crx_test_`) must never change data or send events; a store sign-in link makes a session locked to that brand and never for an `ADMIN_EMAILS` account. Brand events (`track` log) hold player keys, never emails; emails are added only in API/webhook responses to that brand. Only `/embed/<brand>` may be framed. When the API changes, update `/developers` and run `node scripts/make-openapi.mjs`.
- Every `/api/admin/*` route is guarded in the HTTP handler (signed in + an admin); new admin routes must keep the `/api/admin/` prefix. **Two kinds of admin:** Credexon staff (`ADMIN_EMAILS`) manage every brand; **brand admins** (`db.brandAdmins`, invited from `/super`) manage only their own brands. The guard refuses any other brand (403), so admin routes must work on `ctx.brand` only, look contests up with `brandContest(id, ctx.brand)` (never bare `contestById`), and count only players with a wallet at that brand. Brand creation and demo reset are staff only.
- **Super admin** (`/super`, `/api/super/*`): Credexon staff only: admin sign-in **and** email in `SUPER_ADMIN_EMAILS`; a brand's store sign-in session never counts. Read-only except switching pilot-safe mode and pausing a brand (`POST /api/super/brand/pause`), and it never returns player emails (names only). New cross-brand views go here, not in `/api/admin/`.
- **Pilot-safe brands (Dec 13, owner-approved):** `B.pilotSafe.on` is true for every new brand (`newBrandDraft`) and off for the 6 demo brands. It means: no points for purchases, referrals or photo reviews (`PILOT_OFF`); free entry only (no coin fee, no VIP pass); no instant games; no simulated ad network. Purchases from the store are still recorded, with `credited: []`. Only a super admin changes it (`POST /api/super/brand/pilot-safe`); off needs a reason. Read what a contest scores through `scoringOf(c)`, never `c.scoring`, when the action could be one of these, and check `isPilotSafe(B)` on the server in any new way to earn, enter or win.
- **Paused brand:** players can look but not join, earn, start a quiz, check in, start an ad, play a game or redeem (423, `PAUSED_BLOCKS` in `server.js`); contests still end and pay earned prizes; store purchases are still tracked without points. New player actions that earn or spend must be added to `PAUSED_BLOCKS`.
- **Names never come from the email (Dec 9 QA):** a new player is "Player 12345" (`defaultName()`) until they pick a name; older players whose stored name is still their email's first part are shown the same way by `publicName()`. Anything that shows a player's name to other players uses `publicName(u)`, never `u.name`, and anything that compares names (e.g. "That name is taken") compares `publicName`. A name the player picks is marked `u.nameChosen` and always shown, even if it is their own email's first part.
- Never send emails, sign-in links or session tokens to the browser, PostHog or logs (except the local-dev sign-in code and link when `BREVO_API_KEY` is empty).

## Shipping
The live app is on Render, deployed from the public GitHub repo URL (no auto-deploy).

**Two environments (Dec 10):** test every change on **staging** first, and ship it to **production** only after the owner has tried it there and said yes.
| | Production | Staging (testing copy) |
| --- | --- | --- |
| Render service | `credexon-league` | `credexon-league-staging` (free plan) |
| URL | https://credexon-league.onrender.com | https://credexon-league-staging.onrender.com |
| Git branch | `main` | `staging` |
| Data | Neon Postgres (`DATABASE_URL`, Render only) | Its own file database on the server: no `DATABASE_URL`, so it can never touch live data. Resets on each deploy or restart (the free instance sleeps after 15 idle minutes) |
| Email | Brevo, real sign-in emails | Same Brevo key and sender, so sign-in works the same way |
| AI quiz | `ANTHROPIC_API_KEY` set | No key ($0): quizzes don't generate there; everything else works |

Staging runs with `NODE_ENV=production` (never remove it: without it, sign-in codes appear on screen for any email). Its admins are set in its own `ADMIN_EMAILS` / `SUPER_ADMIN_EMAILS`.

**Flow:** push the change to `staging` (`git push origin <branch-or-main>:staging`), Render → `credexon-league-staging` → Manual Deploy → Deploy latest commit, send the owner the staging link, and only after their yes run the production steps below.
1. Run `npm test` and the security tests locally (see Commands) and click through the changed screens at http://localhost:3000.
2. Commit with a clear message and push to `main` (as GitHub user `yg1821-droid`; the other account is read-only).
3. In Render (dashboard.render.com → `credexon-league`), click **Manual Deploy → Deploy latest commit** and watch the log until **Live**.
4. Open https://credexon-league.onrender.com with a cache-busting query (`?v=<anything>`), check what changed, and run the live security tests.
5. If you changed environment variables, check Render's log line `Credexon League running (production, storage: postgres)` and the admin list it prints.
6. Report what is live, which commit, and what you checked. If something broke, roll back with **Manual Deploy → Deploy a specific commit**.

Keep [`TECHNICAL.md`](TECHNICAL.md) current: when a service, credential, environment variable or route is added or changed, update its tables in the same commit (names and locations only, never values).

## Ask me first
- Anything that changes, deletes or resets data in the **production** Neon branch, or points a local copy at it.
- Keys, secrets, environment variables in Render, `ADMIN_EMAILS`, and anyone's account permissions (including GitHub organization app access).
- Anything that costs money or raises a limit: paid plans, a new paid service, a higher `AI_DAILY_LIMIT`, switching the quiz to a more expensive model.
- Sending real emails to anyone other than me.
- Changing product rules: quiz topics and mix, points vs coins, contest limits, prizes.
- Adding a dependency.

## Rules from real mistakes
- **Check which database a local copy uses before testing.** My laptop's `.env` once pointed at the live database, and my security tests put test players on the live leaderboard. Before running tests, `curl localhost:3000/api/health` must show `"storage":"file"`.
- **Verify pages with a cache-busting URL.** I once checked a page right after changing it and nearly reported the old cached copy as the new one.
- **Don't narrow product scope beyond what was asked.** Asked for brand-relevant quiz questions, I made the quiz brand-only; the user wanted a mix of brand, industry and general knowledge. Ask before removing options.
- **Run load and rate-limit tests so they can't block real users.** My live 30-call test used up the sign-in allowance for everyone on the same Wi-Fi, including the user. Junk test traffic now has its own limit; keep test traffic separate from real traffic.
- **Send email only from a domain we control and have authenticated.** Sign-in emails were sent "from" an NYU address; company inboxes rejected them (DMARC, 550 5.7.26) and admins couldn't sign in. Senders must be on an authenticated domain in Brevo (DKIM + DMARC in Cloudflare), and a sign-in change isn't done until Brevo's log shows **Delivered**.
- **Read the host's logs before guessing.** The live "Server error" was a mistyped Brevo key and a wrong `APP_URL` in Render, which the Render log showed in one line.
- **Don't save permission changes you can't see the full effect of.** Render's GitHub page for the class organization showed only one of the repos it already had access to; saving could have removed classmates' access. Use the public repo URL instead.
- **Don't say a sign-in or email works until the provider's log shows it delivered.** Brevo's transactional log shows sent, delivered, opened and clicked per recipient.

## 3. Non-Negotiable Engineering Rules
1. **Plan before coding:** Before touching multiple files, propose a brief plan and wait for approval.
2. **Small batches:** Make small, focused changes that can be reviewed and explained by a human in a single Pull Request.
3. **Explainability:** Avoid unnecessary abstractions or dependencies. Help the human builder understand the main components, what changed, why it matters, what could break, and how it was checked.
4. **Verify changes:** Run relevant checks. For a reproducible logic bug, use a failing test to demonstrate the fix when practical. Record manual checks and known limitations; follow the selected Build 4 evaluation track.
5. **Zero secrets in code:** Never hardcode API keys, tokens, or credentials. Always read from environment variables (`.env`) and update `.env.example` when new variables are needed.
6. **Stop when looping:** If a fix fails twice in a row, stop, summarize what failed, and ask the human before trying a third approach.
