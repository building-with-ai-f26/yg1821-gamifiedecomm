# Credexon League: developer handover (start here)

Written Dec 10, 2026 for Vishal, a developer joining to build in parallel with Yash. Read this first, then the documents it points to. Everything here is also in the Google Drive folder **Gamified Ecomm**.

## 1. What the product is

Credexon League lets a brand run points contests for its shoppers. A shopper joins up to 5 contests, earns **points** by reviewing, rating, referring, buying and playing a 5-question **AI quiz** (Claude Haiku 5.5), climbs each contest's leaderboard, and wins **coins** to spend in the brand's Rewards Shop. Brands manage everything in an admin panel and connect their store through a client API, webhooks and an embeddable widget. Credexon staff see every brand in a super admin.

| What | Where |
| --- | --- |
| Live app (Render) | https://credexon-league.onrender.com (player app at `/play`, brand admin at `/admin`, super admin at `/super`) |
| Client integration guide | https://credexon-league.onrender.com/developers (start at "Integration levels"), the OpenAPI spec at `/openapi.json`, the Postman collection at `/postman.json` and the starter clients at `/sdk/credexon.mjs` and `/sdk/credexon.py`, with TypeScript types at `/sdk/credexon.d.ts` (Node client) and `/sdk/embed.d.ts` (embed widget) |
| Product Page and living PRD | https://building-with-ai-f26.github.io/yg1821-gamifiedecomm/ |
| Code (public GitHub repo) | https://github.com/building-with-ai-f26/yg1821-gamifiedecomm |
| Client demo stores (embed in a mock store) | https://building-with-ai-f26.github.io/yg1821-gamifiedecomm/demo/ |

## 2. Read these, in this order

| # | Document | What it gives you |
| --- | --- | --- |
| 1 | **This handover** | Setup, rules, how we work in parallel |
| 2 | `AGENTS.md` (**coding conventions and rules**) | Commands, project structure, the key rules of the app that every change must keep true, what needs Yash's OK first, lessons from real mistakes |
| 3 | `TECHNICAL.md` | Architecture, storage, every third-party service and where each credential lives (names only), full API reference, game rules in code, capacity numbers |
| 4 | Client integration guide (`/developers`) | What brands and marketplaces integrate, by level (0 widget only, 1 purchases and coupons, 2 shopper sign-in and events, 3 reporting) with each endpoint marked required or optional; shopper sign-in (SSO), the embed reference, marketplaces and vendors, starter kit, go-live checklist, caveats. Generated files: `node scripts/make-openapi.mjs`; the TypeScript types in `app/sdk/*.d.ts` are hand-written, so update them with any client or embed change |
| 5 | `SECURITY.md` | Security audit: what was checked, fixed and left |
| 6 | Launch plan and the League vs Credexon 2.0 comparison (Drive, Internal technical docs) | Why we build on League, what is planned for the first 3–5 brands |
| 7 | Third-party services to buy (Drive, Internal technical docs) | Which services we pay for once clients sign, with prices |
| 8 | `BACKLOG.md`, `evals/README.md`, `tests/README.md` | Open ideas (partly out of date, see section 7), the quiz quality eval, what the tests cover |

## 3. Set up locally (about 10 minutes)

You need Node.js 22 or newer. No database server, no email account and no paid key is needed to start.

```
# 1. On GitHub, fork building-with-ai-f26/yg1821-gamifiedecomm to your own account
#    (or: gh repo fork building-with-ai-f26/yg1821-gamifiedecomm --clone)
git clone https://github.com/<your-github-user>/yg1821-gamifiedecomm.git
cd yg1821-gamifiedecomm
git remote add upstream https://github.com/building-with-ai-f26/yg1821-gamifiedecomm.git
npm install
cp .env.example .env
```

In `.env`:
- leave `DATABASE_URL` **empty**: the app stores data in `data/db.json` (created on first run);
- leave `BREVO_API_KEY` **empty**: sign-in codes and links show on screen instead of being emailed;
- set `ADMIN_EMAILS` and `SUPER_ADMIN_EMAILS` to your own email so you can open `/admin` and `/super`;
- `ANTHROPIC_API_KEY`: without it everything works except writing new quiz questions (the quiz says "not set up yet"). Ask Yash for a separate development key with its own small spend limit if you work on the quiz.

Then `npm start` (or `npm run dev` to restart on every change) and open http://localhost:3000/play. Check http://localhost:3000/api/health shows `"storage":"file"` before running any test.

## 4. How the code is laid out

Plain Node.js with no framework, and plain HTML/CSS/JS pages with no build step. Three dependencies only: `@anthropic-ai/sdk`, `pg`, `zod`.

| Path | What it is |
| --- | --- |
| `server.js` | The whole server: routes, rules, sign-in, admin, quiz, contests, coins (about 2,300 lines) |
| `lib/store.js` | Storage: one row per player, session, brand, contest and question pool (Postgres table `app_row`, or `data/db.json` locally); a save writes only changed rows |
| `lib/brandapi.js` | Client API `/api/v1/*`, webhooks |
| `lib/auth.js`, `lib/ratelimit.js` | Sign-in codes, sessions, admin passwords; rate limits |
| `lib/quiz.js`, `evals/` | Quiz prompt, question checks, quality eval |
| `lib/brands.js` | Demo brands (GlowCart, Apple, Amazon, Nike, Reformation, Bonobos) |
| `app/*.html` | Pages: `index.html` player app, `admin.html`, `super.html`, `developers.html`, `embed.html`, `site.html` (website), `legal.html` |
| `tests/app.test.mjs`, `tests/security-test.mjs` | Game-rule tests (`npm test`) and the security suite |
| `scripts/` | Load test, speed test, OpenAPI generator, demo-store generator, admin password hash, AI cost report |

## 5. Coding conventions (short version; `AGENTS.md` is the full list)

- **Small, focused changes**, each explainable in one pull request. Plan first if a change touches several files.
- **No new dependencies, paid services, keys or product-rule changes** without Yash's OK (quiz mix, points vs coins, contest limits, prizes).
- **Who the player is comes only from the session cookie** (`ctx.user`), never from the request body or URL.
- **Coins change only through `moveCoins()`**, which writes the ledger line. Never set `W.coins` directly.
- **Storage:** call `save()` after every change. A player you change other than the signed-in caller must be marked with `markUser(u)`. Sessions change only through `setSession` / `dropSession`. Find players through the indexes (`brandPlayers`, `contestPlayers`, `userByEmail`), never by scanning all users. Tests run with `STORE_VERIFY=1` and fail on an unmarked change.
- **Brands:** every admin route works on `ctx.brand` only and looks contests up with `brandContest(id, ctx.brand)`. New admin routes keep the `/api/admin/` prefix (the guard checks it). New player actions that earn or spend go in `PAUSED_BLOCKS`.
- **The quiz answer key stays on the server**; never send `correct` indexes to the page before the player answers.
- **Never put** emails, sign-in links, tokens or keys in the page, logs, analytics or commits. `.env` is never committed.
- **Tests:** add a test for every rule you change; a bug fix comes with a test that failed before it.
- **Docs:** when you add a route, service, credential or environment variable, update `TECHNICAL.md` in the same commit (names only, never values). Client API changes also update `/developers` and `node scripts/make-openapi.mjs`.

## 6. Checks before you ask for a merge

1. `npm test`: all tests pass (63 today; no AI calls, no emails, throwaway database).
2. Security suite on a local copy started with `BREVO_API_KEY=` empty: `BASE_URL=http://localhost:3000 ADMIN_EMAIL=<your admin email> node tests/security-test.mjs`.
3. If you touched storage, leaderboards or anything every request uses: `npm run load` and `npm run speed`, before and after.
4. Click through the screens you changed at localhost.
5. GitHub Actions runs `npm test` on every pull request. Pull requests from a fork may wait for Yash to click **Approve and run** before the tests start.

## 7. Working in parallel

- **Work from your fork.** Your access to the main repo is read and triage only, so you can't push to it; that keeps `main` safe. For each piece of work:
  1. `git fetch upstream` and `git switch -c vishal/<short-topic> upstream/main`;
  2. commit in small steps, then `git push origin vishal/<short-topic>` (your fork);
  3. open a pull request from your fork's branch into `building-with-ai-f26/yg1821-gamifiedecomm` `main` (`gh pr create --repo building-with-ai-f26/yg1821-gamifiedecomm`);
  4. Yash reviews and merges. Before asking for review, bring your branch up to date: `git fetch upstream && git rebase upstream/main`.
- Most changes touch `server.js`, so small, short-lived pull requests avoid painful conflicts. You can still comment on and label issues and pull requests in the main repo.
- **Deploys are done by Yash only** (Render, Manual Deploy). You don't need Render, Neon, Brevo or PostHog access to build.
- **Never** point a local copy at the production database, run tests against the live site except the read-only `--live` security checks, or send real emails to anyone.
- **What's built (Dec 10):** multi-brand with brand admins, contests and templates, AI quiz with question pools, a 20-second timer and resume after a refresh, Earn actions (once per product), login streak, simulated ads, Rewards Shop and coupons, coin ledger with a wallet check, client API with test keys, webhooks and embed, super admin with pause and client report, draft legal pages, row storage tested at 100,000 players. `BACKLOG.md` still lists some of these as open; trust the git log.
- **Being built now (Dec 10, by Yash):** **Spin Wheel and Scratch Card** (`lib/games.js`; pay coins and coupons only, never contest points; odds and stock set per brand; real coupon code pools). Don't start on these. Next after that: paid hosting and backups, then the launch plan's Phase 2 (challenges, tiers, industry actions). Agree with Yash which piece you take before starting, so two people never change the same part of `server.js` at once.

## 8. Who decides what

| Decision | Who |
| --- | --- |
| Product rules, prices, anything that costs money, new dependencies, keys | Yash |
| Merging to `main` and deploying | Yash |
| How to build an agreed piece, tests, refactors inside it | You, in the pull request |
