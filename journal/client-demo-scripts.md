# Client demo scripts (Post-Demo Day Step 7)

Talk tracks for showing Credexon League to a prospective client, about 3 minutes each. Each brand's demo leans on a different contest type, so pick the brand closest to the client's business.

**The kit:**
- **Demo stores:** mock store pages with the live League embedded: https://building-with-ai-f26.github.io/yg1821-gamifiedecomm/demo/
- **One-pager:** `docs/demo/credexon-league-one-pager.pdf` (made from `docs/demo/one-pager.html` with `swift scripts/html-to-pdf.swift docs/demo/one-pager.html docs/demo/credexon-league-one-pager.pdf`)
- **Recorded tour:** `docs/demo/credexon-league-client-tour.mp4` (2:12, Amazon-style demo store, voice-over)
- **Developer guide:** https://credexon-league.onrender.com/developers

## Before every demo (5 minutes ahead)
1. Open https://credexon-league.onrender.com once. The free server sleeps when idle and takes up to a minute to wake. Then open the demo store, so the embed loads instantly.
2. In admin, check the brand's trivia contest shows ready sets in its question pool ("Fill pool" if not), so the quiz starts in under a second.
3. Use a fresh email for the player (for example a `+demo` address of your own), so the client sees a new player's first visit.
4. Say it early: these are demo pages for well-known brands, not affiliated with them. The client's own League would use its facts, catalog and look.

## The shared spine (all brands)
| Time | Show | Say |
|---|---|---|
| 0:00 | Demo store page | "This is a mock store. The League is the box at the bottom: one script tag on your site." |
| 0:20 | Embed | "Live contests and leaderboards in your look. Views and clicks go to your Google Tag Manager." |
| 0:35 | Play now → sign in with the email code → Join free | "No app, no password. A four-digit code and they're in." (On a real League they also give their date of birth and where they live, once.) |
| 0:55 | Trivia quiz, one or two questions | "Written by AI from your facts and catalog, plus some industry questions. Ready in under a second." |
| 1:20 | Results → leaderboard | "Points per contest. Top players win coins, coupons or goodies when it ends. Coins and coupons arrive by themselves; you send the goodies." |
| 1:40 | **Brand-specific part** (below) | |
| 2:20 | Admin → Developers | "Once your developers connect it: coupons checked and redeemed at checkout, orders reported by API, events and signed webhooks. Here are this brand's tracked sales." |
| 2:40 | Admin → Contests → Launch new contest | "Templates: in your pilot, trivia sprint and review league. Referral race and shopping league are demo only for now. One minute to launch." |
| 2:50 | Close | "We start with a free 60-day pilot: two contests on your page, set up with you, and a results review at day 60." |

## Brand-specific part (1:40 to 2:20)

**Amazon: Deal Hunter League (purchases and coupons).** For marketplaces and big catalogs.
- Rewards Shop → Redeem: spend coins on the free delivery coupon; show its `CRX-` code in My Coupons.
- "At checkout your store checks this code with our API and reports the order. In this demo the shopper gets 100 points; in your pilot, orders are tracked but add no points. You see coupon sales." Then go to Admin → Developers and show the coupon orders and sales boxes.

**Nike: Training Streak League (daily habit and ads).** For brands that want app-like daily visits.
- The streak bar on Contests: Day 1, 3, 5, 7 bonuses. "Opening the League every day is worth points."
- Rewards Shop → Earn → watch a training-tip video to the end. "Your own videos, up to 5 a day." (Partner ads here are simulated: no ad network is connected yet, so don't promise that revenue.)

**Bonobos: Fit Review League (reviews and photos).** For apparel and fit-sensitive products.
- Rewards Shop → Earn → write a review on the chinos (the photo button is a demo and is off for new brands: skip it). "30 points for an honest review, good or bad, on products you choose. We don't check that the reviewer bought it."
- Admin → Reviews: read, export or delete each one.

**Reformation: Referral Race (word of mouth).** For brands that grow by referral. (Demo only: off for new brands.)
- Rewards Shop → Earn → referral: "This is a demo of a referral race: the friend's sign-up is simulated. Referral points are off for new brands until sign-ups can be checked."
- Admin → Brand & products → Brand look: switch the heading font or corners live. "Your League looks like your site, with readability checks."

**Apple: Apple Fan Week (everything) and Trivia Live.** The Demo Day setup; best for a general audience.
- Contest details → Scoring tab: every way to earn in one contest (quiz, reviews, photos, ratings, referrals, purchases, ads, streak). Say that photos, referrals, purchases and partner ads are off for new brands, and so are the Spin Wheel and Scratch Card games.
- Leaderboard: "Demo players show sample scores but never win. Prizes go to real players by rank; ties go to whoever got there first."

## Questions clients ask
- **"Do we need developers?"** Not to start: the embed is one tag and the League page works on its own. Your own discount codes, pasted in, need no code. Checking our codes and tracking orders need a few API calls from your checkout; the guide has examples.
- **"Who owns the shopper data?"** You get every player's email and actions for your brand through the API and webhooks. Other brands never see them.
- **"Can the quiz say something wrong about us?"** Brand questions use only the facts and catalog you enter. Admin → Contests → Questions & stats shows every question served and how many players got it right. Correcting a fact clears the ready-made question sets, so no quiz uses the old fact. (Editing or removing a single question isn't built yet.)
- **"What does it cost?"** Free 60-day pilot; then revenue share (coupon sales or per active player; ad revenue once an ad network is connected) or a custom game, quoted for your traffic.
- **"Will it slow our site?"** The embed loads after your page, in its own frame, and is read-only.
