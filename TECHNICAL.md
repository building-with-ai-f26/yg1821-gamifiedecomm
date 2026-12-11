# Credexon League: technical documentation

How the app is built, which outside services it uses, where every credential lives, and how to run, test and ship it. Keep this file current whenever a service, key, route or rule changes. **This repo is public: never put a key, password, connection string or personal email address in this file.** It records *where* each secret lives, never the value.

Last updated: Nov 30, 2026 (Build 4).

## 1. Architecture

```
Browser (player app /, admin /admin, sign-in page /auth/verify)
   │  JSON over HTTPS, session cookies (crx_sid for players, crx_admin for the admin panel; HttpOnly)
   ▼
Node 22 server (server.js) on Render ── Anthropic API (quiz questions)
   │                                 └─ Brevo API (sign-in emails)
   ▼
Neon Postgres (state rows app_row + log table app_log)    PostHog (analytics, from the browser)
```

- **One server, no framework.** `server.js` serves the pages in `app/`, the JSON API, sign-in, the admin guard, rate limits, security headers, quiz generation, question pools, contest auto-end and all points/coins rules.
- **The browser never talks to the database or the AI.** Only the server holds secrets.
- **Storage (rows, Dec 2026):** with `DATABASE_URL` set, the app state is stored as rows of table `app_row (kind, id, data jsonb, updated_at)`: one row per player (`user`), session (`session`), brand (`brand`), contest (`contest`) and question pool (`pool`, by contest id), plus one `meta` row for everything else (version, default brand, brand admins, sign-in codes and links, AI totals, event counter, contest order). A save writes only the rows that changed, in one transaction with the new log lines (`lib/store.js`, batched every 250 ms, 500 rows per statement). How a save knows what changed: players and sessions are **marked** by the server (`markUser(u)`, `setSession`, `dropSession`; the signed-in caller is marked after every request), and brands, contests, pools and meta are compared on every save; "compared" means a SHA-1 of the row's JSON against the last one written. A full comparison of every row runs once after start-up, after a reset, every 10 minutes in production, and on every save with `STORE_VERIFY=1` (set by `npm test`, which fails if any changed player or session was never marked: `/api/health` then shows `unmarked`). **First start on rows:** when `app_row` is empty the old one-row state (`app_state`, used up to Dec 2026) is split into rows in one transaction and `app_state` is left untouched. **Rollback caveat:** an older commit reads only `app_state`, so after a rollback it would start from the state as it was at the first rows deploy; roll back only right after a deploy, or copy rows back first. **Deploy overlap:** after each save the server sends `NOTIFY crx_rows` with the changed row ids; every other running copy (Render starts the new one before stopping the old) reads those rows and takes them in, unless it has its own unsaved change to the same row. This needs a direct connection (the `-pooler` part of a Neon host is removed for it). It covers the minute of a deploy, not two copies taking traffic for good: that would need each request to run in a database transaction. **Player indexes** (in memory, `index()` in `server.js`): players per brand, per contest and by email, so leaderboards, sign-in, admin counts and coupon look-ups don't scan every player. Load test: `npm run load` (see `scripts/load-test.mjs`). The server keeps the newest 5,000 lines of each log in memory for the admin panel; all-time AI totals are kept in the state (`aiTotals`). **Coin ledger** (Dec 10, log kind `ledger`, newest 50,000 lines in memory): one line per coin change in a wallet `{t, user, brandId, amount, balance, kind, what, ref}`, written by `moveCoins()` (kinds welcome, prize, entry_fee, redeem, game_cost, game_win; `opening` lines record each wallet's balance when the ledger started). Ledger lines and the state are saved in the same transaction. `checkLedger()` compares each wallet with its newest line and checks each line follows from the one before; `/super` shows the result, and the server runs it daily and logs `ledger_mismatch`. Without `DATABASE_URL` (local), `data/db.json` holds the same rows as one line per row write (`{k, i, d}`, newest wins, compacted on start); an old one-object `db.json` is split into rows on start (copy kept as `db.json.before-rows`). Log lines are in `data/db.json.log.jsonl`. `readFileDb()` in `lib/store.js` reads either format.
- **Speed (Build 5):** contest and general leaderboards are cached until the next change; players get the top 20 rows plus their own; replies over 1 KB are gzipped. `npm run speed` measures it (results on the Product Page).

| File | What it does |
| --- | --- |
| `server.js` | HTTP server, routes, game rules, admin API, quiz generation and pools |
| `lib/brands.js` | Seed data for the demo brands (GlowCart, Apple) |
| `lib/games.js` | Instant-game engine (Spin Wheel, Scratch Card): weighted pick, average payout, settings checks, defaults, code-pool cleaning |
| `lib/quiz.js` | Quiz prompt (versions v1 and v2), output schema, category mix, question checks |
| `lib/auth.js` | Magic-link tokens, session cookies, Brevo email, admin password hashing (scrypt) |
| `lib/store.js` | Neon Postgres or local-file storage (state rows + log lines), change tracking |
| `scripts/speed-test.mjs` | Speed test with thousands of fake players (`npm run speed`) |
| `scripts/load-test.mjs` | Load test: many brands and players, many playing at once, live connections (`npm run load`) |
| `lib/ratelimit.js` | In-memory rate limiter |
| `app/index.html`, `app/admin.html`, `app/verify.html` | Player app, admin panel, sign-in confirmation page |
| `evals/` | Quiz quality eval: rubric, 10 test inputs, results ([evals/README.md](evals/README.md)) |
| `tests/app.test.mjs` | Automated game-rule tests (`npm test`) |
| `tests/games.test.mjs` | Unit tests for `lib/games.js` (`npm test` runs both files) |
| `tests/security-test.mjs` | Security test suite (local full, live safe-only) |
| `scripts/hash-password.js` | Makes the admin password hash |
| `scripts/usage-report.js` | AI calls, tokens, cost and latency report (`npm run usage`) |
| `render.yaml` | Render blueprint: build/start commands and required environment variables |

**Capacity (load test, Dec 9 2026, one MacBook, one Node process; `npm run load -- --brands 20 --players 5000 --vus 2000 --think 1500 --seconds 60 --sse 300`).** 20 brands × 5,000 players = 100,000 players (109 MB of state), 2,000 of them playing at once (a tap every ~1.5 s: page loads, Earn actions, quiz plays, joins, check-ins, sign-ins, redeems), 300 live-update connections:

| | Before (commit d053a4e: one-row state) | After (rows, indexes, board versions) |
| --- | --- | --- |
| Requests answered | 2% (98% reset or timed out) | 99.3–99.9% (the rest: one burst of reset connections when the server paused ~0.1 s; the laptop queues only 128 new connections) |
| Time per request | server frozen up to 9 s at a time | median 2 ms, p95 17–26 ms, p99 ~40–200 ms |
| Throughput | — | ~1,200 requests/s (file or local Postgres); ~3,450/s with no pauses between taps |
| Each save | the whole 109 MB state | ~155 changed rows: 13 ms (file), 47 ms median (local Postgres, waiting on the database) |
| Start-up | 1.4 s | 4 s (file), 9 s on Postgres the first time (splitting the old state into rows) |
| Memory | 0.6–1.2 GB | 0.4–1.5 GB (about 12 KB per player plus ~150 MB) |

Limits that remain: memory grows with players (Render's free plan has 512 MB, enough for roughly 25,000 players; 100,000 needs a 2 GB instance); one process uses one CPU core, and Render's CPUs are slower than this laptop; and only one copy of the app may take traffic (see Storage: deploy overlap). Going past that means moving players out of memory into per-request database reads and writes.

## 2. Third-party services and credentials

| Service | Used for | Credential / setting | Where the real value lives | Public? | How to rotate or change |
| --- | --- | --- | --- | --- | --- |
| **Anthropic (Claude API)** | Writing quiz questions (Claude Haiku 5.5); grading the eval (Claude Sonnet 5.5) | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `EVAL_JUDGE_MODEL` | Render → Environment (live); local `.env` (laptop) | No: secret | Claude Console → API keys: create new key, paste in Render and `.env`, delete the old one. Hard monthly spend limit **$25** (organization limit): Console → Spend limits |
| **Neon** | Postgres database for the live site | `DATABASE_URL` (connection string with password) | **Render only.** Never on the laptop (see AGENTS.md rule) | No: secret | Neon → project → Roles → reset password, then update Render. Backup branch: `backup-2026-11-23` |
| **Brevo** | Sending sign-in emails (4-digit code + backup link) | `BREVO_API_KEY`, `MAIL_FROM` | Render → Environment; leave `BREVO_API_KEY` empty locally (codes and links show on screen) | Key: secret. Sender address: not secret | Brevo → SMTP & API → API keys. Sender must be verified under Senders, Domains & IPs; domain `credexon.com` added there (needs DNS records in Cloudflare) |
| **Render** | Hosting the live app (free web service `credexon-league`, Virginia) | Dashboard login; environment variables | Render dashboard | — | Deploys are manual: Manual Deploy → Deploy latest commit |
| **PostHog** | Pageviews, clicks, session replay, quiz/streak events | Project token `phc_…` (in `app/*.html`) | In the page source | **Yes**: project tokens are meant to be public | PostHog → Project settings |
| **GitHub** | Code (`building-with-ai-f26/yg1821-gamifiedecomm`, public) and the Product Page (GitHub Pages from `/docs`) | Push access as `yg1821-droid` | `gh auth` on the laptop | — | Push only as `yg1821-droid`; the other account is read-only |
| **GitHub Actions** | Keep-awake ping: `.github/workflows/keep-awake.yml` calls `/api/health` every 10 min so Render's free plan doesn't put the app to sleep (cold start ~20 s). Tests: `.github/workflows/test.yml` runs `npm test` on every push and pull request on a throwaway local database | None (public URL only) | — | — | GitHub → repo → Actions → "Keep live app awake" / "Tests"; disable a workflow there to stop it |
| **Cloudflare** | DNS for `credexon.com` (Brevo sending records: brevo-code TXT, 2 DKIM CNAMEs, DMARC TXT) | Dashboard login | Cloudflare dashboard | — | DNS → Records. Keep the Google mail (MX) records untouched |
| **Google Workspace** | Mailboxes on `credexon.com` (receives Brevo's sender verification code) | Mailbox login | Google | — | — |

**App-only secrets and settings** (not tied to an outside service):

| Setting | What it is | Where it lives |
| --- | --- | --- |
| `ADMIN_EMAILS` | Comma-separated emails allowed into `/admin` | Render; `.env` |
| `SUPER_ADMIN_EMAILS` | Comma-separated Credexon staff emails allowed into `/super` (all client brands); each must also be in `ADMIN_EMAILS`. Empty = nobody | Render; `.env` |
| `ADMIN_PASSWORD_HASH` | scrypt hash of the admin password (never the password). Make it with `node scripts/hash-password.js` | Render; `.env` |
| `APP_URL` | Public address used in sign-in links (`https://credexon-league.onrender.com` live) | Render; `.env` |
| `AI_DAILY_LIMIT` | Max AI quiz generations per day (default 300) | Render (optional) |
| `QUIZ_PROMPT_VERSION` | `v2` (default) or `v1` to roll the quiz prompt back | Render (optional) |
| `NODE_ENV=production`, `TRUST_PROXY` | Production mode (secure cookies, HSTS, no dev sign-in links) | Render |

Rules: `.env` is git-ignored and must never be committed; `.env.example` lists every variable with placeholder values. Never paste keys in chat, issues or commits.

## 3. API reference

All POSTs must be JSON (`Content-Type: application/json`) from the app's own origin (CSRF check). Who you are always comes from the session cookie, never the request body.

**Public / player** (player routes need a signed-in session unless noted)

| Route | What it does |
| --- | --- |
| `GET /api/health` | `{ ok, storage }`: `file` locally, `postgres` live. No sign-in |
| `GET /api/live` | Live updates (Server-Sent Events): sends `change` after points or contests change, at most once a second, with no player data. 20 connections per IP, 500 in total. No sign-in |
| Pages `/` (Credexon website, `app/site.html`), `/developers` (client API reference), `/play`, `/b/<slug>` | `/` with `?brand=` still opens the player app; `/play` = default brand; `/b/<slug>` (e.g. `/b/nike`) shows only that brand's League in its colors An unknown brand (`/b/<typo>`, `/embed/<typo>`) is a 404 "League not found" page, and an API call naming one (`X-Brand`/`?brand=`) answers 404, never the default brand. |
| `GET/POST /api/admin/api`, `/api/admin/api/key/new`, `/api/admin/api/key/revoke`, `/api/admin/api/webhook`, `/api/admin/api/webhook/test` | Admin → Developers: API keys (shown once, sha256 hash kept in `db.brands[id].api.keys`) and the winners webhook URL + signing secret (`api.webhookSecret`, kept in the state row so it can sign) |
| Client API `/api/v1/*` (`lib/brandapi.js`, guide `/developers`, spec `/openapi.json` from `scripts/make-openapi.mjs`) | Server-to-server, `Authorization: Bearer crx_…` (live) or `crx_test_…` (test: checks, changes nothing); the key decides the brand; 120 calls/min per brand. `GET /brand` (includes `externalId`: the client's own vendor id for this brand, set only by Credexon super admins in `/super`, else null), `PUT /brand/catalog` (products may have an https `url`), `POST /brand/purchases` (orderId+productId once; playerId, externalId (the brand's own user id, found through a per-brand in-memory index `brandId -> externalId -> user`) or email, matched only among players with a wallet at this brand, so `player` is false for anyone who plays only at other brands; amount; couponCode), `GET /brand/coupons`, `POST /brand/coupons/redeem`, `POST /brand/shoppers/token` (one-time link, admin emails refused; answers `playerId` when the shopper already has a wallet at this brand, else null; optional client context `externalId`, `vendorId`, `adminId` (each up to 80 of `A-Z a-z 0-9 _ . : @ -`; whole numbers are taken as text) and `metadata` (up to 10 fields, names up to 40 of `A-Z a-z 0-9 _ . -`, values text up to 200, number or true/false); bad input is 400, an externalId another of this brand's players has is 409. The context rides on the login token and is put on that brand's wallet only at sign-in (`W.ext = { externalId, vendorId, adminId, metadata, updatedAt }`, each field a sign-in sends replaces that field and fields it doesn't send keep their value, so a later sign-in without `externalId` never erases it; `metadata` is replaced as a whole and `{}` clears it; an `externalId` another of this brand's players took between token and sign-in is dropped and the player keeps their old one); it is stamped on that brand's events when each is written (`context` on events and webhooks, so old events keep the vendor they had) and `player.externalId` shows the current id; never on leaderboards, player pages, the brand admin's lists, `/super` or other brands; the session is locked to the brand: on player routes `X-Brand` / `?brand` can't move it to another brand, any contest, open quiz or ad view of another brand answers 403 "This sign-in is for <brand> only", and it never opens `/api/admin/*` or `/api/super/*`. It is still the shopper's one account, so a rename shows on every brand's boards), `GET /brand/contests`, `GET /brand/leaderboard`, `GET /brand/events` (cursor feed), `GET /brand/stats`. Brand events are kept in the `track` log kind (newest 50,000 in memory; rows in `app_log`), hold player keys not emails, and get emails only when a brand reads them. Every event (feed and webhook, including the admin's `webhook.test`, which has the same fields with `player` and `context` null) also carries `brandExternalId` (the brand's current `externalId`, or null). Webhooks: chosen events, HMAC-SHA256 `X-Credexon-Signature`, retries after 1/5/30 min (in memory), last 30 deliveries in `api.deliveries`. Player ids `plr_` = sha256(brand:user) |
| Embed `/embed.js` → iframe `/embed/<brand>` (`app/embed.html`) | Read-only widget of live contests; the only page that may be framed (CSP `frame-ancestors` = the brand's `api.embedOrigins`, or any https site when empty); events to the host page via postMessage → `credexon:event` and GTM `dataLayer` |
| `POST /api/super/brand/new` | Add a brand (super admin only; Dec 10, was `/api/admin/brand/new`; optional `externalId`, the client's vendor id: up to 80 of `A-Z a-z 0-9 _ . : @ -`, unique across brands, 409 on a clash); then edit its profile, colors (`theme`: acc, bg, card as hex), tagline and catalog with `POST /api/admin/brand` and the product routes, using the `X-Brand` header |
| `GET /api/state` | Brand, contests with leaderboards, products, shop, general leaderboards; `me` and your own ranks when signed in (`me.pid` is the per-brand player id; the internal user key is never sent). `me.stats`, `me.done` and `me.createdAt` cover this brand only (worked out from its contests, products, wallet and store orders when the player also plays at other brands), so a brand's store session never learns what the shopper did elsewhere. No sign-in needed |
| `POST /api/auth/request` | Email a 4-digit sign-in code plus a backup sign-in link (3 per email and 40 per connection per 15 min; junk 5) |
| `POST /api/auth/code` | Swap the emailed 4-digit code for a player session cookie (code lasts 10 min, works once, void after 5 wrong tries; 30 tries per connection per 15 min) |
| `POST /api/auth/verify` | Swap a one-time link token for a session cookie (an admin link opened from /admin sets the admin cookie instead) |
| `POST /api/auth/admin-login` | Admin email + password → 12-hour admin session in its own cookie `crx_admin`, so the player account open in the same browser stays signed in (5 tries per 15 min). Staff (`ADMIN_EMAILS`) use the shared `ADMIN_PASSWORD_HASH`; a brand admin uses the password they set with `POST /api/admin/password` (scrypt hash in `db.brandAdmins`). `POST /api/auth/code` with `admin: true` gives an admin the same admin cookie from an email code |
| `POST /api/auth/logout` | End the player session; `{ admin: true }` ends the admin session only |
| `POST /api/profile` | Change display name (no copying other players' names; "Player 12345" names are the app's). New players start as "Player 12345", never a name from their email |
| `POST /api/join` | Join a contest (max 5 live); adds today's streak bonus if the player already checked in today on a bonus day |
| `POST /api/action` | Rewards Shop Earn action (review, photo, rating, referral, purchase), once per product. Purchase and referral answer 400 at a brand with a live API key (`brand.storeConnected` in `/api/state`): its store sends real purchases |
| `POST /api/checkin` | Daily login streak check-in |
| `POST /api/quiz/start`, `/api/quiz/answer`, `/api/quiz/next`, `/api/quiz/finish` | Play a quiz (answer key stays on the server). `start` returns the open quiz if there is one (`resumed: true`, `answered` so far, `secondsLeft`; no play used), else starts a new one. `answer {quizId, index, choice}`: in order; `choice` is one of the options (0–3) or `-1` = time's up (anything else: 400); after the question's deadline (`QUIZ_SECONDS`, default 20, from when it was shown; +2 s grace) it counts as wrong (`timedOut`). `next {quizId, index}`: the page shows the next question after an answer's result, and its clock starts then (at most `QUIZ_READ_MAX_SECONDS`, default 10, after the answer; a resume counts as showing it); returns `secondsLeft`. Open quizzes live on the player's row (`u.quizzes[contestId]`), so they survive a refresh and a restart; one left open 30 minutes is scored with the answers given. `/api/state` marks `me.joined[id].openQuiz` |
| `POST /api/redeem` | Spend coins in the Rewards Shop |
| `POST /api/games/play` | `{ game: "spin" \| "scratch" }`: play an instant game at this brand (30 a minute per player; the brand's plays-per-day limit). Takes the cost, picks the prize on the server, pays coins or a coupon (never points). Returns `{ index, prize, me, games }`. 404 if the brand hasn't switched the game on, 423 when paused. `GET /api/state` has `games`: each switched-on game's cost, plays per day, plays left today and prizes with their odds (never weights or stock) |
| `POST /api/ads/start`, `/api/ads/play`, `/api/ads/click`, `/api/ads/complete` | Watch a sponsored ad (simulated). Start serves an active campaign (impression); play starts the timer; click returns the ad's https link; complete gives points only after the ad's full length since play, once per view, max 5 a day per player per brand (the brand's time zone) |
| `GET /api/me/history` | My Profile game history: the player's own recent activity from the in-memory log (newest 60 lines) |

**Super admin** (`/super`, `app/super.html`; every `/api/super/*` route needs an admin sign-in whose email is also in `SUPER_ADMIN_EMAILS`: 401 signed out, 403 otherwise; sessions from a brand's store sign-in never count): `GET overview` (one row per brand: contests, players, new and active players, joins, quiz plays and average score, earn actions, coupons, tracked sales, AI calls and cost, last activity, 30-day daily trend; plus AI calls today vs `AI_DAILY_LIMIT`), `GET brand?id=` (that brand's contests with question-pool health, % right and top 5 players by name, API keys and webhook health, AI calls and failures, and `onboarding`: the launch checklist of facts, real catalog, embed websites, live API key, brand admin, live contest, filled question pools), `POST brand/pause` (`{id, paused, reason}`: pause or resume a brand's League), `POST brand/new` (add a brand, optional `externalId`), `POST brand/external` (`{brandId, externalId}`: set or change the brand's `externalId`, the client's own vendor id stored as `db.brands[id].externalId`; same characters as a shopper's externalId, unique across brands (409); `externalId` is required (left out is 400, so a call can't erase it by accident), `""` or null clears it; only here and on `brand/new`, never through `POST /api/admin/brand` or the client API; returned by `GET /api/v1/brand`, as `brandExternalId` on events and webhooks, and in `/super`, never in `brandView`), `GET admins` (brand admins, their brands and `externalRef`), `POST admins/invite` (`{email, brandId, externalRef?}`: adds the brand and emails the normal sign-in code and link; `externalRef` is the client's own id for that admin, same characters, left out = unchanged, empty clears it), `POST admins/remove` (`{email, brandId?}`: no brandId removes every brand; takes effect on their next request). Brand admins are never super admins. Each brand row also carries its plan and this month's usage (active players, quiz plays, AI calls and cost) and 7-day health counts (server errors and rate-limited calls, kept in memory since the last restart). Never returns emails. Activity counts come from the `events` log, which keeps the newest 5,000 events. **Paused brand** (`db.brands[id].paused`): `/api/state` says `brand.paused`; join, Earn actions, quiz start, check-in, ad start and redeem answer 423 (join and quiz start check the contest's own brand, whatever `X-Brand` the page sends); looking, signing in, finishing a started quiz and store coupons still work; contests keep their end dates and pay earned prizes; `POST /api/v1/brand/purchases` is still recorded but credits no points. The client report is the drill-down printed from the browser (Print → Save as PDF).

**Admin** (every `/api/admin/*` route needs a signed-in admin: 401 signed out, 403 otherwise. Two kinds (Dec 10): **Credexon staff**, emails in `ADMIN_EMAILS`, manage every brand; **brand admins**, invited from `/super` and stored in `db.brandAdmins[email] = { brands, passwordHash?, invitedAt, invitedBy, externalRef? }`, manage only their brands: asking for another brand answers 403, a contest id from another brand answers 404, and with no brand asked the page opens on their first brand. Overview counts, player list and activity cover only players with a wallet at that brand, and the player list shows only what each player did at that brand. Staff only: `POST reset` and adding brands): `GET overview`, `GET reports` (coins economy, coupons with status, points per Earn action per contest, winners), `POST coupon` (mark a coupon used/issued), `POST ad` (launch/edit an ad campaign: own or partner network, card/image/video, https links only), `POST ad/status` (pause/resume), `POST contest` (create/edit), `POST contest/end`, `POST contest/demo-players` (sample players tagged Demo: no rank, never paid), `POST pool/refill`, `GET questions?id=` (a contest's pool questions with answers and per-question play stats), `POST brand` (name, industry, market, currency USD/GBP/INR, facts), `POST product`, `POST product/delete`, `POST shop`, `POST shop/delete`, `POST quiz-preview`, `POST password` (brand admins: set their own sign-in password, 10–200 characters), `POST reset` (disabled live; staff only).

**Instant games admin and library (Dec 10)**

| Route | What it does |
| --- | --- |
| `GET /api/admin/games` | This brand's games: settings, average payout, coupon chance, odds, coins paid today, stats; code pools as counts only (never the codes) |
| `POST /api/admin/games` | `{ game, config }`: save a game's settings (checked by `validateGameConfig`); only games in the brand's library (404 otherwise) |
| `POST /api/admin/codes` | `{ name, poolId?, codes }`: add the brand's own coupon codes to a pool (one per line; deduplicated; 5,000 per pool, 20 pools) |
| `GET /api/super/games`, `POST /api/super/games` | Game library (super admin): which brand has which game; `{ brandId, game, add }` adds a game (default settings, switched off) or removes it (stats kept) |

## 4. Game rules in code

- **Points** belong to one contest; **coins** are the wallet. Earn actions credit every joined live contest whose `scoring[action] > 0`; quiz points go only to the contest played.
- **Max 5 live contests** per player (`MAX_ACTIVE_CONTESTS`).
- **Brands (data version 9):** `db.brands[id]` = profile (name, industry, market, currency, timeZone, facts, theme), `products`, `productStats`, `shop`, `ads`; `db.defaultBrand`; each contest has `brandId`; each player has `wallets[brandId]` (coins, coupons, hasVipPass, streak, ads, history). Every API call works on one brand: header `X-Brand: <id>` (or `?brand=`), else the default. The one-time v9 migration turns the old single brand into `brands.<its id>`, rebuilds GlowCart from seed, links contests and moves each player's coins into a wallet.
- **Login streak:** consecutive days in the brand's time zone, kept per brand wallet. Day 1 = the contest's `scoring.streak` value, Day 3 ×2, Day 5 ×3, Day 7 ×5 (5 → 5/10/15/25, as in the Credexon scoring sheet); a contest joined later the same day also gets that day's bonus; days 2/4/6 keep the streak; after day 7 it restarts.
- **Quiz:** 5 questions, mix = 3 brand + 1 industry + 1 general; brand questions only from the brand facts and catalog; answers shuffled on the server; ready-made sets in `db.pools` (6 per contest, retired after 25 plays, cleared when brand facts or catalog change).
- **Contest end:** `endContest()` pays coin prizes by rank to real players and saves them on the contest (`winners`); runs automatically when `endsAt` passes.
- **Reports:** `credit()` counts points per contest by kind (`tally`: quiz, streak and each Earn action); coins and coupons are read from each player's wallet history and coupons, so Reports don't depend on the in-memory activity log.
- **Ads (simulated):** campaigns live in `db.ads` with counters (impressions, plays, completions, clicks). A completed view credits every joined live contest with `scoring.ad > 0` (kind `ad`). Network campaigns show estimated revenue = completions × eCPM ÷ 1,000; no real ad network is connected. CSP allows https images (`img-src`) and videos (`media-src`) for brands' own ads.
- **Instant games (Dec 10):** `B.games[id]` = `{ on, cost, daily, budget, generous, segments: [{ label, kind: coins|coupon|none, coins, coupon, pool, weight, stock }] }`; `B.gameStats[id]` = `{ plays, coinsIn, coinsOut, coupons }`; `B.gameDay` = coins paid per game today (brand time zone); `B.codePools[id]` = `{ name, codes, given }`; player plays today in the wallet's `games`. Coins and coupons only, never contest points. Migration v16 gives Apple both games, switched on; every other brand has none until added from the `/super` game library. Event `game.played` in the brand events feed and webhooks.
- **AI cost:** every AI call is logged in `db.aiUsage` (tokens, cost, time, prompt version); `AI_DAILY_LIMIT` caps generations per day.

## 5. Run, test, ship

```bash
npm install
cp .env.example .env        # fill in; keep DATABASE_URL and BREVO_API_KEY empty locally
npm start                   # http://localhost:3000 and /admin
npm test                    # 20 game-rule tests on a throwaway database (no AI, no email)
npm run eval -- --prompt v2 # quiz eval, about $0.13 a run
curl localhost:3000/api/health   # must say "storage":"file" before any local testing
```

**Environments (Dec 10):** production `credexon-league` (branch `main`, Neon Postgres) and staging `credexon-league-staging` (branch `staging`, free plan, its own file database with no `DATABASE_URL`, `NODE_ENV=production`, same Brevo key and sender, no Anthropic key). Changes are tried on https://credexon-league-staging.onrender.com before production; see the table in [AGENTS.md](AGENTS.md#shipping).

Security suite and the shipping checklist (push as `yg1821-droid`, Manual Deploy on Render, cache-busted check, live security tests) are in [AGENTS.md](AGENTS.md). The security audit is in [SECURITY.md](SECURITY.md).
