# Sponsor Memo: Invest, Maintain, or Sunset

**Product:** Credexon League ([live app](https://credexon-league.onrender.com) · [Product Page](https://building-with-ai-f26.github.io/yg1821-gamifiedecomm/)) · **Builder:** Yash · **Date:** Dec 9, 2026

## 1. Executive Call: `INVEST`
League (brand-run points contests with an AI quiz, live leaderboards and coin rewards) works end to end. Players who start the quiz finish it (82%) and replay it (about 4.7 plays each), and an AI quiz costs under a cent. Demand from real shoppers is unproven (38 visitors, mostly classmates). I recommend 30 days, about $7/month of new spending, to run a pilot with one friendly brand and measure that demand.

## 2. Real Usage & Evidence
- **Users & sessions (PostHog, live app, Nov 23 – Dec 9):**
  - 38 unique visitors (including my own testing), 206 pageviews (16 mobile, 25 desktop); 53 session replays, 61 active minutes.
  - Funnel: 9 people started sign-in → 8 joined a contest → 7 played; quiz **33 started → 27 completed (82%)**.
- **What worked:** the quiz loop (sign-in code, quiz, replays), plus 22 reviews and ratings and 26 daily streak check-ins.
- **Where they got stuck:**
  - Biggest gap (replays): most visitors left the home page without signing in (33 opened it, 9 started).
  - Testers missed the "+points" pop-up and didn't know who the made-up brand was for (we added How to Play and About pages). There were also 2 rage clicks, and 4 sessions with browser errors.

## 3. Total Cost of Ownership (TCO) & Unit Economics
| Cost Category | Actual Spend | Notes |
| :--- | :--- | :--- |
| **Coding Agent / Build Tokens** | $40 | Claude Pro, $20/month for Nov–Dec. Claude Code (Opus 5.5): 1.43M output and 557M cached input tokens |
| **Runtime Inference / API Calls** | $0.65 | Live $0.19 (71 Haiku 5.5 calls) + evals $0.40 + tests about $0.05. **$0.007 per completed quiz** ($0.19 ÷ 27) |
| **Hosting & Infrastructure** | $0 | Render, Neon, Brevo, PostHog, GitHub Pages: free plans |
| **Builder Hours** | 53 hrs | 69 commits over 12 working days |
| **Total Sprint Cost** | **$40.65 + 53 hrs** | AI capped at 300 quizzes a day and $25 a month |

## 4. What Broke (and How I Recovered)
1. **Live sign-in "Server error":** the Render log showed a mistyped Brevo key and a wrong `APP_URL`. I fixed both and the error message.
2. **Company inboxes rejected sign-in emails** (DMARC 550) sent from my NYU address. Brevo's log showed why. I switched to a verified credexon.com sender; the domain's DNS records are still pending.
3. **Test players appeared on the live leaderboard:** my laptop pointed at the production database. I removed that connection; tests now refuse to run unless local storage is in use.
4. **A rollback would have crashed Build 4** because of a new log format. I found it by reading the old code, made the formats compatible, tested on a throwaway database, then rolled back live in 15.5 s with no data lost.
5. **Tests:** the eval caught mislabeled "hard" questions (33/50, still open); the 47 automated tests caught a super admin crash before it shipped.

## 5. Risks & Next 30 Days
- **Operational:** the free server sleeps (about 50 s to wake); one instance; manual deploys; one maintainer.
- **Security:** emails may hit spam until DNS is set; no second sign-in factor for admins; clients need a privacy policy and a data processing agreement.
- **Cost:** AI is capped; the free tiers are the limit (Brevo: 300 emails a day caps sign-ins at a launch; Neon: 0.5 GB).

**30-day plan:** Week 1: DNS, paid Render ($7/month), backups. Week 2: brand-only admin logins. Week 3: a home-page "Play now" path, admin review of AI questions, per-brand quiz evals. Week 4: a pilot with one friendly brand via the embed widget and API.

**Success measures:** 70% of sign-ins finish a quiz, 80% of quizzes completed, 2+ plays per player, under $0.01 of AI per completed quiz. If the pilot brand doesn't continue after 60 days, League stays a sales demo (maintain).
