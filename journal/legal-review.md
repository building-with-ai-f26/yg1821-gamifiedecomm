# Credexon League · Pilot legal review

For each market, confirm which features can run and what disclosures players need. The brand runs the contest and fulfils rewards. Credexon provides the software.

## Current draft

[app/legal.html](../app/legal.html) contains the draft [terms](https://credexon-league.onrender.com/terms), [contest rules](https://credexon-league.onrender.com/rules) and [privacy notice](https://credexon-league.onrender.com/privacy). Purple notes flag questions for counsel. Both contact fields are placeholders.

## Pilot-safe mode

New brands start in this mode. The [server](../server.js) requires free entry without coins or VIP passes. Purchases, referrals and photo reviews earn no points. Store purchases remain recorded. Instant games and simulated network ads are off.

Quizzes, ratings, text reviews, check-ins and brand ads can still earn points. Prizes and existing balances remain. Only super admins can change the mode in `/super`. Switching off requires a logged reason. Switching on requires all live contests to have free entry.

## Questions for counsel

| Topic | Decision needed |
| --- | --- |
| Eligibility | Confirm draft ages of 13 generally and 16 in the EU and UK. Do cash-value prizes require 18+ or parental consent? |
| Entry and prizes | If purchases or referrals score points, is an equal free route required to say “no purchase necessary”? Should rules specify the one-point ranking minimum and prize claim deadlines? |
| Reviews and ads | How should brands disclose points for republished reviews and label sponsored actions? |
| Instant wins | Which sweepstakes rules apply? Does **See odds** explain how stock, code or budget limits can turn a win into “Try again”? |
| Data sharing | Who is controller or processor? The draft describes email sharing for prizes and store sign-in. The [Players tab](../app/admin.html) also shows player emails. Should access or the notice change? |
| Privacy | Confirm data locations, US transfers, EU and UK GDPR and Indian DPDP notices. Do analytics or masked recordings require consent? Specify retention, access, deletion and contact channels. |

Record approved wording, open decisions and review dates privately by market.
