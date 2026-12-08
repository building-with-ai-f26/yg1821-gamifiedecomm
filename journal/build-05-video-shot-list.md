# Build 5 demo video: shot list (2 minutes)

> **Superseded (Dec 8):** see `demo-video-plan.md` for the Apple version with parallax phone screens and voice-over.

The assignment asks for: the problem, a full live run, and analytics/test evidence. Record on the **live app** (https://credexon-league.onrender.com), not localhost.

## Before you hit record
- Open the live app once a minute before recording so it's warm (the keep-awake ping should already keep it warm).
- Use a fresh browser profile or incognito window so the "New here?" banner shows and you start as a new player. Sign in with an email inbox you can open on screen without showing other mail (or sign in before recording and cut that part).
- Have these tabs ready, in order:
  1. Product Page: https://building-with-ai-f26.github.io/yg1821-gamifiedecomm/?v=video
  2. Live app (signed out, incognito)
  3. A second window or your phone, signed in as another player, so you can show the leaderboard moving live
  4. PostHog: Activity / live events, or a session replay of a tester
  5. Terminal with `npm test` output (20 passed) and the Product Page "Speed" and "Deploy & rollback" sections
- Close anything showing personal emails or keys (Render's runtime log prints the admin email; don't show it).

## Shots

| Time | Screen | What to show | What to say (roughly) |
| --- | --- | --- | --- |
| 0:00–0:15 | Product Page header | The one-line pitch | "Brands struggle to bring shoppers back after one purchase, and points programs are boring. Credexon League lets a brand run points contests inside its own store: shoppers play an AI quiz about the brand, review and buy products, and climb a leaderboard for real rewards." |
| 0:15–0:30 | Live app, Contests + "New here?" → **How to Play** | Quick start steps, points vs coins, the scoring table | "First-time players get the rules in the app: points belong to one contest, coins are your wallet. This table comes straight from each contest's settings." |
| 0:30–0:40 | **Game modes** | Season League, Trivia Cup, Sprint, VIP Cup cards with time left and prizes | "Brands mix contest types: long free leagues, quiz-only cups, paid sprints, VIP invite-only." |
| 0:40–0:55 | Sign in → 500 welcome coins → **Join** GlowCart Winter League | Coins, the daily bonus toast, My Contests | "Sign-in is an email link, no password. I join a contest and get today's streak bonus." |
| 0:55–1:20 | **Play the quiz** | 2–3 questions with the Brand / Industry / General labels, the result screen with points | "Claude writes 5 questions per play: 3 about the brand from its own facts, 1 industry, 1 general knowledge. Answers are checked on the server." |
| 1:20–1:35 | **Leaderboard**, with the second window/phone earning points (e.g. Rewards Shop → Earn → write a review) | The other player's row moving up without a reload; your own row highlighted; "Demo" players greyed out | "Leaderboards are live: the server pushes a change signal and the page updates. Ties go to whoever got there first, and sample players never take a prize." |
| 1:35–1:45 | Rewards Shop (Redeem) or Wallet | Coins → coupon | "Prizes are coins, spent on the brand's products in the Rewards Shop." |
| 1:45–2:00 | Evidence: PostHog live events or a replay, then `npm test` (20 passed), then the Product Page Speed/Rollback table | Real users' events; tests; "4 KB instead of 1 MB at 5,000 players"; "rollback in 18 s" | "PostHog shows real testers using it, 20 automated tests cover the game rules, it stays fast at 5,000 players, and I can roll back a bad deploy in under 20 seconds." |

## After recording
- Upload (YouTube unlisted, Loom or Google Drive with link access) and send me the link: I'll put it in the "Demo video" section of the Product Page.
- The "unassisted run" still needs a real person: send them the live app link and nothing else, then find their session in PostHog (session replay + events `howto_viewed`, `contest_joined`, `quiz_started`, `quiz_completed`). Tell me when it's done and I'll add the PostHog evidence to the Product Page.
