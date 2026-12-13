# Sponsor Memo: Invest, Maintain, or Sunset

**Product:** Credexon League ([live app](https://credexon-league.onrender.com) · [Product Page](https://building-with-ai-f26.github.io/yg1821-gamifiedecomm/)) · **Builder:** Yash · **Date:** Dec 9, 2026

## 1. Executive Call: `INVEST`
League (brand points contests with an AI quiz, live leaderboards and coin rewards) works end to end; since Build 6 any brand can plug it into its own website. Players who start the quiz finish it (82%) and replay it (about 4.7 plays each); an AI quiz costs under a cent. Demand from real shoppers is unproven (38 visitors, mostly classmates). I recommend 30 days, about $7/month of new spending, to run a pilot with one friendly brand.

## 2. Build 6 (Dec 7–9): from one demo to a platform a client can plug in
24 commits, about 4,700 lines, tests 25 → 47 (plus 25 security checks), all live ([build log](https://building-with-ai-f26.github.io/yg1821-gamifiedecomm/#log)):
- **Demo Day:** 30–50 players on one Wi-Fi, instant quizzes from ready-made pools, any market (USD/GBP/INR).
- **Multi-brand:** brands side by side (a coins wallet per brand), five brand demos with their own look, a Credexon website, contest templates.
- **Client integration:** an API with keys and test keys, purchase and coupon tracking, an events feed, signed webhooks with retries, an embed widget, a full `/developers` guide and OpenAPI spec, and a client demo kit.
- **Super admin** for Credexon: every brand's activity, 30-day trends, CSV, pause a brand, a client report as a PDF.

## 3. Real Usage & Evidence
- **Users & sessions (PostHog, live app, Nov 23 – Dec 9):**
  - 38 unique visitors (including my own testing), 206 pageviews (16 mobile, 25 desktop); 53 replays (61 active min).
  - Funnel: 9 started sign-in → 8 joined → 7 played; quiz **33 started → 27 completed (82%)**. What worked: the quiz loop, plus 22 reviews and ratings and 26 daily streak check-ins.
- **Where they got stuck:**
  - Biggest gap (replays): most visitors left the home page without signing in (33 opened it, 9 started).
  - Testers missed the "+points" pop-up and didn't know who the made-up brand was for (fixed with help pages); 2 rage clicks and 4 sessions with browser errors.

## 4. Total Cost of Ownership (TCO) & Unit Economics
| Cost Category | Actual Spend | Notes |
| :--- | :--- | :--- |
| **Coding Agent / Build Tokens** | $40 | Claude Pro $20/month × 2; Opus 5.5: 1.43M output, 557M cached input tokens |
| **Runtime Inference / API Calls** | $0.65 | Live $0.19 (71 Haiku calls) + evals $0.40 + tests $0.05; **$0.007 per completed quiz** |
| **Hosting & Infrastructure** | $0 | Render, Neon, Brevo, PostHog, GitHub Pages (free plans) |
| **Builder Hours** | 53 hrs | 69 commits over 12 working days |
| **Total Sprint Cost** | **$40.65 + 53 hrs** | AI capped at 300 quizzes a day and $25 a month |

## 5. What Broke (and How I Recovered)
1. **Live sign-in "Server error":** the Render log showed a mistyped Brevo key and a wrong `APP_URL`. I fixed both.
2. **Company inboxes rejected sign-in emails** (DMARC 550) because they came from my NYU address (Brevo's log). I switched to a verified credexon.com sender; the domain's DNS records are still pending.
3. **Test players appeared on the live leaderboard:** my laptop pointed at the production database. I removed that connection; tests now refuse to run unless local storage is in use.
4. **A rollback would have crashed Build 4** because of a new log format. I found it by reading the old code, made the formats compatible, tested on a throwaway database, then rolled back live in 15.5 s with no data lost.
5. **Tests:** the eval caught mislabeled "hard" questions (33/50, still open); Build 6 tests caught an admin page broken by a stray `</script>` and a super admin crash before they shipped.

## 6. Risks & Next 30 Days
**Operational:** free server sleeps (~50 s wake); one instance, manual deploys, one maintainer. **Security:** emails may hit spam until DNS is set; no admin second factor; clients need a privacy policy and DPA. **Cost:** AI is capped; free tiers limit us (Brevo 300 emails/day caps sign-ins at a launch).

**30-day plan:** Week 1: DNS, paid Render ($7/month), backups. Week 2: first pilot brand set-up. Week 3: a home-page "Play now" path, admin review of AI questions, per-brand quiz evals. Week 4: a pilot with one friendly brand via the embed widget and API.

**Success measures:** 70% of sign-ins finish a quiz, 80% quiz completion, 2+ plays per player, under $0.01 AI per completed quiz. If the pilot brand doesn't continue after 60 days, League stays a sales demo (maintain).
