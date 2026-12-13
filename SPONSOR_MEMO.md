# Sponsor Memo: I want to CONTINUE

**Product:** Credexon League ([live app](https://credexon-league.onrender.com) · [Product Page](https://building-with-ai-f26.github.io/yg1821-gamifiedecomm/)) · **Builder:** Yash · **Date:** Dec 13, 2026

**Why:** League adds a contest to a brand's online store: a short AI quiz about its products, a leaderboard, and coins for rewards. People who start the quiz finish it (27 of 33, or 82%) and play about 4.7 times each. But only 7 people have played, mostly classmates, and no brand has signed up. I still don't know whether it makes shoppers buy again. **By March 31** I want one US brand signed up, and **by June 30** the result of a 60-day pilot.

## 1. What do I realistically need?
**One real brand, more than more AI.** Scores, timers, leaderboards and prizes are ordinary code. I need AI for three jobs:
- **Writing quiz questions** from a brand's product facts: Claude Haiku 5.5.
- **Grading those questions** in my evals: Claude Sonnet 5.5, about $0.13 a run.
- **Helping me build:** Claude Pro. About 27 more working days, to make it safe for real shoppers, connect a store's orders and measure repeat purchases.

## 2. Fixed costs (the same for 1 user or 1,000)
| What | Per month | 3 months |
| :--- | :--- | :--- |
| Claude Pro subscription | $20 | $60 |
| Hosting (Render) and database (Neon) | $7 + about $20 | $81 |
| Domain (I already own credexon.com) | $0 | $0 |
| **Total** | **About $47** | **About $141** |

One-time: a lawyer's review of the contest rules. I have no quote yet, so I'm planning for up to $5,000. **Spent so far (to Dec 9):** $40.65 and 53 hours.

## 3. Variable costs (per quiz and per shopper)
| Model writing the quiz | Price per 1M tokens, in / out | Per completed quiz | Per shopper (4.7 quizzes) | 1,000 shoppers |
| :--- | :--- | :--- | :--- | :--- |
| **Haiku 5.5 (what I use)** | $0.10 / $0.50 | **$0.007** (measured) | **About 3 cents** | **About $33** |
| Sonnet 5.5 (if Haiku isn't enough) | $2 / $10 | $0.14 (estimate) | About 66 cents | About $660 |

- **How a quiz breaks down:** writing one took about 2,400 tokens in and 3,050 out in testing, about $0.002. A completed quiz costs more because I keep spares ready: 71 AI calls for 27 finished quizzes.
- **Other costs per shopper:** sign-in emails are free up to 300 a day, then $9 a month. The brand pays for prizes.
- **Is Haiku good enough? Only with a person checking.** It passed 89–90% of my eval checks, and its answers were right in 47 to 50 of 50 questions. But only about 30 of 50 passed every rule, mostly because "hard" questions were too easy. In the pilot, a person will approve every question. I haven't tested Sonnet as the writer yet; that's my next eval.

## 4. Do I need domain expertise?
**Yes, from two people:**
- **A US promotions lawyer:** which states can we run in, what must the rules say, and is it safe to give points for purchases?
- **Someone who has run customer retention at an online store:** is my test fair? 20% of shoppers never see League, and I compare repeat orders. I need about 3,600 shoppers to show a rise from 20% to 25%.

## 5. Do I need help getting a meeting?
**Yes: Travis Rule, founder and CEO of Bones Coffee**, or whoever runs its online store. Bones already has a flavor quiz, a raffle, referrals and rewards on its site, so I'd ask to try them as one season-long contest. My second choice is the head of e-commerce at Death Wish Coffee.

**When I'd stop:** I'll pause if no brand agrees by March 31, or if the pilot brand doesn't want to carry on after 60 days.
