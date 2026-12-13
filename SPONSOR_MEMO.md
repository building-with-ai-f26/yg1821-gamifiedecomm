# Sponsor Memo: Continue, Pause, or Kill

**Product:** Credexon League ([live app](https://credexon-league.onrender.com) · [Product Page](https://building-with-ai-f26.github.io/yg1821-gamifiedecomm/)) · **Builder:** Yash · **Date:** Dec 13, 2026

## 1. My call: `CONTINUE`, in two steps
League adds a contest to a brand's online store: a short AI quiz about its products, a leaderboard, and coins for rewards. The product works. What I don't know is whether shoppers buy again because of it. **By March 31,** I want it safe for real shoppers and one US brand signed up. **By June 30,** I want the result of a 60-day pilot.

## 2. What I know so far (live app, Nov 23 – Dec 9)
- **People who start, finish:** 33 quizzes started, 27 completed (82%), about 4.7 plays per player. But only 7 people played, out of 38 visitors, mostly classmates and me.
- **Most people never start:** 33 opened the home page and 9 began signing in.
- **Spent so far:** $40.65 and 53 hours. No brand is paying or signed up for a pilot.

## 3. What I realistically need
**The AI, split into three jobs.** Scores, timers, leaderboards and prizes are ordinary code.

| AI job | Model | Cost | Good enough? |
| :--- | :--- | :--- | :--- |
| Write quiz questions | Claude Haiku 5.5 | $0.007 per completed quiz | Facts yes, difficulty no (below) |
| Grade my quiz tests | Claude Sonnet 5.5 | About $0.13 per test run | Yes, but its difficulty grades vary |
| Help me code | Claude Pro (Opus 5.5) | $20 a month | Yes |

**What my evals say about Haiku:** the live prompt passed 89–90% of checks. The answers were right in 47 to 50 of 50 questions. But only about 30 of 50 passed every rule, mostly because "hard" questions were too easy, and rewording the prompt didn't fix it. So in the pilot a person will approve every question and nothing is labelled "hard". I'll also run the same test on Sonnet before paying more.

| Fixed costs | 3 months | Notes |
| :--- | :--- | :--- |
| Claude Pro | $60 | $20 a month |
| Hosting and database | $81 | Render $7 + Neon about $20 a month; today's free server takes about 50 s to wake |
| Domain and sign-in email | $0 | I already own credexon.com; email is free up to 300 a day, then $9 a month |
| **Total** | **About $141** | About the same again for the pilot. Plus one contest-law review (no quote yet) and about 27 days of building, including a question-review screen |

**Variable cost:** at 4.7 quizzes each, a shopper costs **about 3 cents** in AI, so 1,000 shoppers cost about $33. Sharing ready-made quizzes between players should lower that. The brand pays for its own prizes.

## 4. Expertise I need
- **A US promotions lawyer**, to check the contest rules state by state. My own research says points for purchases, paid entry and chance games carry the most risk, so I plan to switch them off for real brands.
- **Someone who has run customer retention at an online brand**, to check that my test is fair: 20% of shoppers never see League, and I compare repeat orders.

## 5. The meeting I need help getting
**The head of retention or e-commerce at a US coffee or beauty brand**, such as Bones Coffee, Death Wish Coffee or Live Tinted. I need about 3,600 signed-in shoppers to show repeat orders rising from 20% to 25%. One introduction would help more than any new feature.

## 6. Risks, and when I'd stop
- **Already went wrong:** company inboxes blocked my sign-in emails, and my test players showed up on the live leaderboard. I fixed the cause of both, but credexon.com's email records still need finishing.
- **Still open:** one server, one main builder, and no tested backup. I'll fix hosting and test a restore before any real shopper joins.
- **I'll pause if** no brand agrees to a pilot by March 31, or if the pilot brand doesn't want to carry on after 60 days.
