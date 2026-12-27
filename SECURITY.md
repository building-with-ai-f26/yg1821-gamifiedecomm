# Security audit: Credexon League (Build 3)

**Live app:** https://credexon-league.onrender.com · **Lane:** Beginner · **Audit date:** Nov 22–23, 2026
**How to re-run the tests:** `BASE_URL=https://credexon-league.onrender.com node tests/security-test.mjs --live` (live, safe checks) or the full local suite in [`tests/security-test.mjs`](tests/security-test.mjs).

## My kind of app

**People sign in, and it saves data.** Shoppers sign in with a **4-digit code emailed to them** (the same email has a backup sign-in link; no passwords). Each contest keeps a points leaderboard; coins pay out as prizes and are spent in the Rewards Shop. A brand admin panel (`/admin`) can launch contests and see player data. The app calls the Claude API to write quiz questions.

| Part | Where it runs | What it holds |
| --- | --- | --- |
| Node server (`server.js`) | Render, free web service | All rules: who you are, points, coins, admin checks, rate limits |
| Database | Neon Postgres for the live site (connection string only in Render); my laptop uses a local file, `data/db.json` | Players (email, name, points, coins), contests, shop, sessions, AI cost log |
| Sign-in emails | Brevo (transactional email API) | Sends the one-time link |
| AI | Anthropic Claude API (Haiku 5.5) | Writes quiz questions; the answer key stays on the server |
| Analytics | PostHog (public project token only) | Pageviews, clicks, session replay, quiz events. Client brands: only after a yes, no session replay. Private demos: off |

**Why not RLS (row-level security)?** The class slides recommend Supabase with RLS for apps whose *browser* talks to the database with a public key. In this app the browser **never** talks to the database: only the server does, with a secret connection string stored in Render. So the protection is the server's own checks below (identity from the session cookie, admin allowlist, ownership checks, rate limits), which the test suite proves.

## What I checked

The five checks from class, the two extra ones, and what fits this app:

1. **Data is locked per person (the "second account" test).** Signed in as player B, I tried to act as player A: joining as A by naming A in the request, answering A's quiz, reading the admin API, taking A's display name.
2. **Secret keys stay on the server.** I searched the live pages `/`, `/admin` and `/auth/verify` for `sk-ant-`, `sk-or-`, `sk-proj-`, `sk_live_`, `sb_secret_`, `service_role`, `xkeysib-` (Brevo) and `postgres://`. I also checked that `.env` was never committed (`git log --all -- .env` is empty) and searched the whole git history for real-looking keys.
3. **Private storage.** The app stores no uploaded files (photo reviews are simulated), so there's no bucket to leak.
4. **Production out of my agent's reach.** Destructive commands (deleting or resetting data, changing the production database) are on the "Ask me first" list in `AGENTS.md`, and I made a manual backup before submitting (see "What is left"). The production connection string should exist only in Render's dashboard; my laptop and my coding agent should use their own database. I checked where my local copy actually saves data (`/api/health` reports `storage`).
5. **Spending caps and rate limits.** Per-player and per-connection limits on sign-in, quizzes and actions; a daily cap on AI quiz generations; a hard monthly spend limit of **$25** at Anthropic (Claude Console → Spend limits, organization limit; set Nov 30, 2026), which stops all API calls for the month once reached.
6. **Dependencies.** `npm audit --omit=dev`.
7. **Agent attack review.** I asked my coding agent to attack the app: cross-site scripting in every `innerHTML` that shows player or AI text, cross-site request forgery, open redirects after sign-in, reused or leaked sign-in links, session theft, cheating at the quiz, name impersonation, abuse of the email sender, and anything written to logs. On day two I re-checked the new admin routes (brand facts, product catalog, question pools): all sit under `/api/admin/` behind the same guard, and the ready-made question sets with their answer key stay on the server.

## What I found

| # | Finding | Risk | How it was found |
| --- | --- | --- | --- |
| 1 | **Anyone could act as anyone (Build 2).** The server trusted a `user` name sent by the browser, so typing another player's name let you play as them, and `/admin` had no login at all. | High | Code review at the start of Build 3 |
| 2 | **Quiz answers could be submitted for someone else's quiz** if you knew its id. | Medium | Agent attack review |
| 3 | **The sign-in rate limit locked out real people on shared Wi-Fi.** My 30-call test from my laptop used up the allowance for everyone on the same connection, and I couldn't sign in. In a classroom, one shared NYU IP would block everyone after 5 sign-ins. | Medium (availability) | Happened to me on the live site |
| 4 | **The live server would have written sign-in links into its logs** if the email key were missing, letting anyone with log access sign in as a player. | Medium | Agent attack review |
| 5 | **Display-name impersonation.** A player could rename themselves to another player's name (e.g. the #1 player) on the leaderboard. | Low | Agent attack review |
| 6 | **Live configuration mistakes.** Render had a mistyped Brevo key ("Key not found") and the wrong `APP_URL`, so sign-in failed with "Server error". | Medium (availability) | Render logs after the first deploy |
| 7 | **Sign-in emails can land in spam.** They're sent "from" my NYU address through Brevo; NYU's email protection (DMARC) makes Gmail and others distrust them. | Low | Brevo delivery logs |
| 8 | **Dependencies:** 0 known vulnerabilities. | None | `npm audit` |
| 9 | **Secret search on the live site:** no keys found; `.env` never committed. | None | Search of live pages and git history |
| 10 | **My laptop was connected to the live database.** The local `.env` had the production Neon connection string, so my security tests created test players (`player.b.…`, 0 points) on the live leaderboard, and my coding agent could have changed live data. | High | Noticed test players on the live leaderboard (Nov 22) |

## What I fixed

| # | Fix | Proof (test) |
| --- | --- | --- |
| 1 | **Email magic-link sign-in.** The server decides who you are from a random session cookie (`HttpOnly`, `SameSite=Lax`, `Secure` on the live site), never from the request body. Sign-in links work once, expire after 15 minutes, and need a tap on a confirmation page so email scanners can't use them up. Only SHA-256 hashes of link and session tokens are stored. **4-digit codes (Build 5):** only 10,000 exist, so a code lasts 10 minutes, works once, is stored only as a hash tied to its email, and is void after 5 wrong tries; with 3 code emails per address per 15 minutes a guesser gets at most about 15 guesses (0.15%) per 15 minutes, and since Dec 24 at most 10 wrong codes per email per day (0.1% a day; it was 1,440 a day, about 13%): see "Sign-in and admin fixes" below. Using the code also uses up the link, and the other way round. | `npm test` "sign-in code…" · "B naming A in a request still only affects B" · "Sign-in link works only once" · "Signed-out session can't be reused" |
| 1a | **Super admin lock.** `/api/super/*` (all brands) needs an admin sign-in whose email is also in `SUPER_ADMIN_EMAILS`; brand admins, players and store-locked sessions get 403. Players by name only, never their emails. | `npm test`: "super admin: only Credexon super admins see all brands" · security test "Super admin API refused without sign-in (401)", "Non-admin player refused from super admin API (403)" |
| 1 | **Admin lock.** `/api/admin/*` needs a signed-in email listed in `ADMIN_EMAILS`: 401 when signed out, 403 for other players. "Reset demo data" is disabled on the live site. | "Admin API refused without sign-in (401)" · "Non-admin player refused (403)" · screenshot `docs/img/security-admin-refused.jpg` |
| 2 | **Quiz ownership check.** Only the player who started a quiz can answer or finish it; the answer key never reaches the browser. | "B can't answer A's quiz (403)" · "Quiz sent to browser without answer key" |
| 3 | **Separate limits for junk and real sign-ins.** Invalid requests: 5 per 15 min per connection. Real sign-ins: 150 per 15 min per connection (raised from 40 for Demo Day: a class of 50 shares one Wi-Fi IP) plus 3 per 15 min per email; code checks 150 per 15 min per connection, 5 wrong tries per code. Quizzes: 10 per 10 min per player, 400 per 10 min per connection, 300 AI generations per day in total. All API calls: 3,000 a minute per connection; live connections: 100 per connection. | "Rate limit refuses most of 30 rapid calls (429)": 5 allowed, 25 refused · "A real sign-in from the same connection still works after the junk burst" |
| 4 | The live server refuses to send (and never logs) sign-in links if the email key is missing. | Code: `lib/auth.js` |
| 5 | Display names already used by another real or leaderboard player are refused (409). | "B can't take A's display name" · "B can't copy a leaderboard player's name" |
| 6 | Corrected the Brevo key and `APP_URL` in Render; the code now trims stray spaces in pasted keys and shows "We couldn't send the sign-in email" instead of "Server error". | Live sign-in email delivered, opened and clicked (Brevo log, Nov 22, 10:31 PM) |
| 10 | Removed the production connection string from my laptop's `.env`; local runs (and my coding agent) now use `data/db.json`. `AGENTS.md` now says to check `/api/health` shows `"storage":"file"` before running tests locally. I left the 3 test players on the live leaderboard: they have 0 points and win nothing. | Local `/api/health` returns `"storage":"file"`; live returns `"storage":"postgres"` |
| — | **Cross-site request forgery:** POSTs must be JSON from our own site (other origins get 403, other content types 415). | "Cross-site POST blocked (403)" · "Non-JSON POST refused (415)" |
| — | **Browser security headers:** Content-Security-Policy, `X-Frame-Options: DENY`, `nosniff`, Referrer-Policy, Permissions-Policy, and HSTS on the live site. | "Content-Security-Policy header set" and the two header checks |
| — | **No emails in public data:** leaderboards show display names only; emails are visible only to the player themself and to admins. Default names are "Player 12345", never the part of the email before the @ (Dec 9 QA); older email-based names are shown the same way. | "Public state has no emails" · `npm test`: "new players get a 'Player 12345' name, never their email" |

**Test results:** full local suite **26 passed, 0 failed** (now also: "Non-admin can't edit the brand facts the quiz uses (403)" and "Second player's quiz comes from the pool"); live suite (safe checks, no sign-in) **11 passed, 0 failed**, including the rate limit answering 429 on 25 of 30 calls.

## Build 4 changes (Nov 29–30)

| Change | Security decision | Proof |
| --- | --- | --- |
| **Admin password sign-in** on `/admin`, so a brand admin can launch contests without waiting for an email | Only emails in `ADMIN_EMAILS`; the password is stored only as an **scrypt hash** in the `ADMIN_PASSWORD_HASH` environment variable (not in code or git); constant-time compare; **5 tries per 15 minutes** per connection and per email; the same "Wrong email or password" for every failure so it doesn't reveal which emails are admins; password sessions last 12 hours instead of 30 days; failed tries are logged. | `npm test`: "wrong password and non-admin email are refused", "admin password guessing is blocked after 5 tries (429)" |
| **Sign-in emails bounced** (finding 11, Medium availability): mail "from" `yg1821@nyu.edu` was rejected by company inboxes because of NYU's DMARC policy (`550 5.7.26`), seen in Brevo's log on Nov 29. | Move the sender to `yash@credexon.com` on the `credexon.com` domain, authenticated in Brevo with DKIM and DMARC records in Cloudflare. | `yash@credexon.com` verified as a Brevo sender; live test sign-in to a Gmail address: Brevo log **Sent → Delivered** (Nov 30), and the link and the admin password sign-in both worked for me. Until the domain's DKIM/DMARC records are added in Cloudflare, Brevo shows the sender as its own `yash@…brevosend.com` address. |
| **Login streak** (`POST /api/checkin`) | Signed-in only, identity from the session cookie, once per day per player, server decides the day. | `npm test` streak tests |
| **Credentials inventory** | [`TECHNICAL.md`](TECHNICAL.md) lists every third-party service, which environment variable holds its credential and where the real value lives (never the value). | — |

**Admin password risk:** a password is weaker than the email link if it is short or shared. Use a long, unique password and change it by running `node scripts/hash-password.js` and replacing `ADMIN_PASSWORD_HASH` in Render.

## Instant games (Dec 10)

| Change | Security decision | Proof |
| --- | --- | --- |
| **Spin Wheel and Scratch Card** (`POST /api/games/play`) | Signed-in only, identity from the session cookie; the server picks the prize with `crypto.randomInt` before the page animates, so the browser can't choose or replay a result; the cost and the prize both go through `moveCoins` (ledger line each); plays per day, 30 plays a minute per player, a daily coin budget per game and stock limits; refused (423) at a paused brand. Players see each prize's odds but never the weights, stock or budget | `npm test` instant-game tests (cost taken once, daily limit, budget, codes once each, other brand's wallet untouched, ledger check) |
| **Brand coupon codes** (`POST /api/admin/codes`) | Admin routes only, scoped to the admin's own brand; codes are never sent back (counts only); each code is given to one winner | `npm test` code-pool test |
| **Game library** (`/api/super/games`) | Super admins only; a brand admin edits only games in their own brand's library (403 for another brand, 404 for a game not added) | `npm test` game-library test |

## Pilot-safe mode (Dec 13)

| Change | Security decision | Proof |
| --- | --- | --- |
| **Pilot-safe brands** (`POST /api/super/brand/pilot-safe`) | Super admins only (a brand's own admin gets 403). The limits (no purchase, referral or photo points, free entry, no passes, games or network ads) are checked on the server in each route, so calling a route directly doesn't get round them. Switching it off needs a reason, kept in the events log; a brand's own admin sees that it changed but not the reason | `npm test` pilot-safe tests |

## Control of a brand (Dec 27)

| What | How it is protected | Check |
| --- | --- | --- |
| **Lock, contract, message and record of steps** (`/api/super/brand/lock`, `contract`, `notice`, `/api/super/steps`) | Super admins only (a brand's own admin and other Credexon staff get 403). While locked, the brand's admins and API key can read, but change only a short list (`lib/control.js`); the check runs after the request body is in, so a request held open from before the lock is refused too. The private reason, whether the contract is paid, and its note reach no answer the brand, its API or a shopper gets (the contract's last day is told to the brand's admin only when a contest would run past it), and aren't in the printed client report (the pause reason was, until now) | `npm test` control tests |
| **What the record holds** | Lines are built from named fields only: never codes, keys, passwords, webhook addresses beyond the host, staff notes, review text or anything about a player. It does hold brand admins' emails (who was given access), so it is for Credexon only | "record: who changed what…" |
| **Limits** | A brand can keep what it has already read: its players' emails, its catalog and what our pages look like. The lock stops our service, not a copy of public code | – |

## Client brands: age and place check, winner list (Dec 26)

| Change | Security decision | Proof |
| --- | --- | --- |
| **Age and place check** | Checked on the server in every route that opens a wallet, joins, earns, plays or spends, by the brand the action belongs to, not the one the page names. Before it passes there is no wallet, so the brand's API and events don't know the shopper either. A too-young answer is final for the account at every client brand, off its boards and prizes too. An answer given in a **store session** counts for that store alone: a brand can open a session for any email, so it must not be able to shut a shopper out of other brands. **Known limit:** a brand that answers for a shopper itself could learn that they were refused elsewhere; closing that would need an emailed code before the check | `tests/client-brand.test.mjs` calls each route directly |
| **Birth date** | Used once and dropped: not stored, logged, sent to analytics or returned. The form is marked `ph-no-capture` | The test searches every saved file for it |
| **Who was refused** | The brand isn't told: the log keeps only a count, and the store API answers as for any unknown shopper. Each brand asks again, so skipping the question never shows that a shopper plays at another brand | Same tests |
| **Place** | Self-declared, no location tracking. A brand sees it only for its own winners; other players, the brand API and the super admin pages never show it | Same tests |
| **Winner list** | Admin guard plus `brandContest()`; no internal player keys; the staff note never leaves the admin pages; the CSV quotes and defuses cells like the reviews export | Same tests |

Known limits: the answers aren't verified; someone who lies about their age or state gets in, and someone refused can use another email address. Waiting for the lawyer: minors and goodies, India's rules for under-18s' data, which states to close.

## Product reviews

- The server awards points under the existing contest rules and uses the actual credits to set the incentive disclosure. A client-supplied flag has no effect. Deleting a review never lets the shopper earn again for the same product.
- New review rows store the session user's internal key so staff can locate reviews for a deletion request. The admin API selects only display fields, and CSV exports contain no internal key or reviewer email. The server also redacts the shopper's sign-in email if it appears in the submitted text. Free text may still contain other personal details. Treat downloads as private brand data.
- The admin guard protects both routes. Listing and deletion use `ctx.brand` and reject cross-brand access. An ID belonging to another brand gets the same 404 as a missing ID. Shopper responses and activity logs omit review text.
- Product IDs can repeat across brands. The server scopes completion and review counts to the selected wallet. Ambiguous legacy counts stay private and cannot prevent a first review at a new brand.
- Tests split Hindi text and an emoji across HTTP chunks, force-stop the disposable server immediately after successful submissions and deletes, and check that a failed storage batch rejects waiting requests. The store retries failed writes, so a request that returned an error can still take effect.
- Opening Reviews also loads Overview. The server selects display fields for leaders and winners in Overview, Reports and contest payouts. Recent activity omits staff keys and uses a generic name when the player account is missing. The server retains the original keys for ranking, payment and event processing.
- Review drafts stay in memory in the current browser tab and clear on submission or account change. Points previews use the brand's effective scoring. The server checks eligibility again on submission.
- The admin page escapes review text and product names. CSV fields are quoted, embedded quotes doubled and potential spreadsheet formulas prefixed with an apostrophe. Review controls and text are marked for analytics masking.
- Tests in `tests/app.test.mjs` cover both points outcomes, persistence, brand isolation, deletion, escaped HTML and CSV output. Local file storage appends a deletion record. Older row versions can remain on disk until compaction.

## Found and fixed on 24 Dec (bug review of 7f10a9d)

Three reviewers checked the live release (7f10a9d); two more checked the fixes. Every fix has a test that failed before it (`npm test`). Not yet on staging or production.

| Found | Fixed |
| --- | --- |
| **B3-1:** one NUL or half an emoji in any stored text made every Postgres save fail, and anyone could cause it by asking for a sign-in email with a NUL in the address | Text is cleaned before it is stored (`cleanText`, `lib/text.js`); such emails are refused (400); the store cleans rows again and sets aside only a row Postgres still refuses (`/api/health` `failedSaves`, `rowsSetAside`) |
| **B2-10, B2-13:** a brand or product id like `constructor` or `__proto__` crashed pages and opened a junk wallet | Ids from requests are looked up with `Object.hasOwn`; such ids are refused (404 or 400) |
| **B2-14, B1-14:** a product emoji wasn't escaped, and a shop category could run script in its tab | Escaped; the category travels in `data-cat` |
| **B1-3:** the whole quiz went to the browser at the start, so later questions could be looked up while the first one's clock ran | The page gets each question when its clock starts (`POST /api/quiz/next`); a finish before the last answer is refused, so a page open from before the change can't end a quiz early (R1-2) |
| **B1-1, B1-2:** prizes could be paid from a leaderboard up to 1 s old, and points still counted up to a minute after a contest's end time | Prizes come from a board built at the end; joining, earning and new quizzes stop at `endsAt`, and a quiz finished after it adds 0 points |
| **B1-5, B1-6:** a double tap bought twice; coupon codes could repeat, so a store checkout could use another player's coupon | Redeem takes a `requestId`; codes are unique per brand, and a shared old code answers 409 instead of a guess |
| **B1-7, B2-3, B2-7, B2-6, B2-4, B2-8, B1-8, B1-9, B2-15:** code guessing, mass sign-in emails, forged IPs, admin sign-out, webhook addresses, names, other brands' activity | See the table below |
| **R1-3 (review of the fixes):** the new daily cap on wrong codes let a stranger turn codes off for a chosen email for a day | Signing in with the emailed link clears that email's wrong-code count. The lock-out itself remains (see What is left) |

### Sign-in and admin fixes (Dec 24 review)

| Finding | Fix | Proof (`npm test`) |
| --- | --- | --- |
| **B1-7, B2-3: 4-digit codes could be guessed** (a fresh code every 5 minutes: 1,440 guesses a day, about 13% a day and 64% a week for any chosen email, admins included) | At most 10 wrong codes per email per day across all its codes (`CODE_WRONG_PER_DAY`), on top of 5 per code. After that every code for that email is refused, even the right one, until the day is over or the owner signs in with the emailed link (which clears the count, R1-3). The link in the same email still signs in on the device that opens it, and the message says to use it. A code whose email couldn't be sent is dropped at once. Risk now: about 0.1% a day per targeted email | "sign-in code (B1-7, B2-3)…" · "sign-in code (R1-3)…" · "sign-in (B2-3): when the sign-in email can't be sent…" |
| **B2-7: anyone could make the app send thousands of sign-in emails** (150 per 15 minutes per connection, about 14,400 a day) | Daily caps: 500 emails a day per connection and 10 a day to one address from one connection, on top of the 15-minute limits. The address cap counts per address and connection, so someone else asking for your address can't use up your own allowance (B2-5); only requests that send an email count. Junk requests keep their own limit (5 per 15 minutes) | "sign-in emails (B2-7)…" |
| **B2-6: per-connection limits trusted the first `X-Forwarded-For` entry,** which the caller can make up | The visitor's IP is the entry Render's edge adds for the visitor: 3rd from the end, because two proxy entries follow it (`TRUST_PROXY` = 3 in production, measured on staging) | "per-connection limits (B2-6)…" |
| **B2-4: Sign out in /admin didn't sign out an admin who had signed in on the player app** (their player session kept /admin and /super open for up to 30 days) | Sign out in /admin also takes /admin and /super away from that player session (`adminOff`), but leaves the player app signed in: it means "leave the admin panel", and the player app has its own Sign out | "admin Sign out (B2-4)…" |
| **B2-8: the webhook address check let loopback and private addresses through** (127.0.0.2, `localhost.`, `[::ffff:a9fe:a9fe]`, `fd00::1`, 100.64.0.1, names that resolve to private IPs) | Loopback, private, link-local (incl. 169.254.169.254), carrier-grade NAT, unique-local and other special ranges, IPv4-mapped forms of those and local names are refused when saved and again on every send. Host names are resolved when sending and every address is checked; the connection goes only to a checked address (no DNS rebinding) | "webhooks (B2-8)…" |
| **B1-8: the name check revealed older players' email names** ("That name is taken" for a hidden `john.smith`) | New names are compared with the names others see (`publicName`), never the stored ones | "names (B1-8, B1-9)…" |
| **B1-9: a player who picked their own email's first part kept showing as "Player 12345"** | A picked name is marked `nameChosen` and always shown | "names (B1-8, B1-9)…" |
| **B2-15: brand admins saw their players' activity at other brands** (ads shown or clicked elsewhere, sign-ins, "admin password" sign-ins) | Ad events carry their brand, and the admin feed and "last active" use only this brand's events | "activity feed (B2-15)…" |

**`TRUST_PROXY` was checked on staging on 24 Dec, and the first guess (1) was wrong.** A temporary staging-only check (reverted) counted the `X-Forwarded-For` entries Render passes on, without recording any address: every request had **3** entries from Render's edge (the visitor's address as Cloudflare saw it, then two proxy addresses that change from request to request), and the visitor's address, the same as Cloudflare's `CF-Connecting-IP`, was always 3rd from the end, also when the caller added one or two made-up entries. Cloudflare refuses a request that sends its own `CF-Connecting-IP`. With `TRUST_PROXY` = 1 the limits were counted per proxy address: shared by strangers and spread over several addresses (12 of 30 rapid calls got through where 5 should). The default on Render is now 3.

To check it again (for example if Render changes its network):
1. Run the live-safe security tests against the site: `BASE_URL=<site> node tests/security-test.mjs --live`. "Rate limit refuses most of 30 rapid calls" must pass (5 allowed, 25 refused). More than 5 allowed means the app is counting a proxy or a made-up entry, not the visitor.
2. From one device, 6 admin sign-in tries with an email that is **not a valid email address** (so the per-email limit can't answer), each with a different made-up first entry:
   `for n in 1 2 3 4 5 6; do curl -s -o /dev/null -w "%{http_code}\n" -H "Content-Type: application/json" -H "X-Forwarded-For: 1.2.3.$n" -d '{"email":"not-an-email","password":"x"}' <site>/api/auth/admin-login; done`
   Right: `401` five times, then `429`.
3. Within 15 minutes, from a second device on another network (a phone on mobile data), one more try: `401` is right. `429` means visitors share one allowance.

Change `TRUST_PROXY` in Render only after such a check (an environment variable: ask the owner first), and never raise a limit to make a 429 go away; a wrong hop count is the likely cause.

### First-client batch (Dec 27)
- **Brand facts stay with the brand.** `/api/state` used to send every visitor the brand's full fact list, which holds the quiz answers. Now only the brand's admins and its own API key get it.
- **Look-alike names.** A name that only looks like another player's (letters of another alphabet, dots, double spaces, a small l for a capital I) counts as taken, and the app's own "Player 12345" names can't be copied.
- **Requests that can't be read** (address, headers, cookies, a body that isn't an object, a connection that drops) get a 400 and no line in the error log.
- **Numbers an admin types** stop at a million; a contest can't be edited once its end time has passed.
- **During a deploy** a copy that is being stopped refuses changes with a 503 instead of confirming something it can't save, and each copy takes in what the other saved before it changes anything.

## What is left

- **Sender address:** move sign-in emails from my NYU address to a sender Brevo can send as directly (Gmail now; `league@credexon.com` after verifying the domain) so they stop landing in spam.
- **Anthropic spending cap: done (Nov 30, 2026).** Hard monthly spend limit of **$25** on the organization that owns the live key (Claude Console → Spend limits; it was $200,000). Sizing: the app's own cap of 300 AI quizzes a day at about $0.002 each tops out near $18 a month, plus about $0.13 per eval run. If the limit is reached, quiz generation fails and players get ready-made pool questions or an error until the month resets.
- **Rate limits live in memory** on one server, so they reset when Render restarts. That's fine for one free instance; a shared store (e.g. Redis) is needed before running several.
- **Admin has no second factor:** anyone who controls an admin's inbox, or knows the admin password, can sign in as admin. Next step: allow admin sign-ins only from a verified company domain, or add a second factor.
- **4-digit codes still carry a small risk** (Dec 24): 10 wrong codes a day is about 0.1% a day for one targeted email, about 3% a month for an attacker who keeps at it. 6-digit codes, or link-only sign-in for admin emails, would close it; both change what people see, so they wait for an owner decision.
- **Anyone can turn codes off for a chosen email for a day** (R1-3, R2-2): the daily wrong-code cap counts per email from any connection, so a stranger who asks for your code twice and types 10 wrong codes makes your own right code answer 429 until the day is over. The emailed link still signs in, but only on the device that opens it (often the phone's mail app), so signing in on another device by code is shut for that day; admins still have the password. Signing in with the link clears the count (the stranger can run it up again). Counting the cap per email and connection with a looser per-email cap behind it, or 6-digit codes, would close this; both are owner decisions.
- **Sign-in emails can still be blocked for 15 minutes at a time** by someone asking for your address 3 times (B2-5): the links in those emails still work, so it is a nuisance, not a lock-out.
- **No automatic deploy from GitHub:** Render deploys from the public repo URL (I didn't change the class organization's GitHub permissions), so every deploy is a manual click.
- **Backups:** I made a manual backup on Nov 23: a Neon branch `backup-2026-11-23`, a full copy of production that never expires (restore with Neon's "Reset from parent" or by pointing Render at it). There's no automatic scheduled backup yet; Neon's free plan also keeps a short restore window.
- **Brands' own ads load images and videos from any https address** (Build 5: CSP `img-src`/`media-src https:`). Only signed-in admins can set those links, and the server accepts https links only; a stricter list of allowed hosts can come with a storage service for uploaded ad files.
- **Content-Security-Policy still allows inline scripts** (the pages use inline click handlers and the PostHog snippet). Moving them into files would allow a stricter policy.
- **A separate Neon `dev` branch:** local runs use a file today; a Neon `dev` branch would let me test Postgres-specific behaviour without touching production.
- **Question pools are shared:** one ready-made set can be served to up to 60 players (`POOL_MAX_USES`; this line said 25 before Dec 24), so friends could share answers. Each set is retired after 60 plays and no player ever sees a question twice; per-player sets would cost more. Since Dec 27 a player gets a random one of the sets they haven't seen, so a second email no longer shows the next set in advance; with few sets left it can still happen.
- **AI quiz content** isn't reviewed by a person before players see it; Build 4's accuracy eval and an admin review queue are planned (see `BACKLOG.md`).
