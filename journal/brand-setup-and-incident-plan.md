# Brand setup and incident plan

For Credexon staff launching a brand or responding to a problem. If players are already affected, go to [Respond to an incident](#respond-to-an-incident) or [Pause and resume one brand](#pause-and-resume-one-brand).

## Before setup

- [ ] Agree with the brand lead on the market, currency, time zone, public facts, catalog, store domains, contest dates, scoring, prizes and who will fulfil them. Confirm the intended brand admin privately.
- [ ] Rehearse on [staging](https://credexon-league-staging.onrender.com) first. Check the hostname and open `/api/health`. Expect `ok` to be true and storage to be `file`. Staging loses changes on restart, sends real email and cannot generate AI questions.
- [ ] Get owner approval before creating anything in production, granting access, sending invitations, issuing keys or spending money. After the owner accepts staging, repeat the approved setup on the [live site](https://credexon-league.onrender.com) where storage should be `postgres`. Stop if the environment is unexpected.
- [ ] Sign in at `/admin`, then open `/super` in the same browser. Only a Credexon super admin can perform the staff steps below. If access is denied, contact the product owner.

## Set up one brand

1. **Create the brand.** In `/super` check **Clients** for an existing entry. For a new client, choose **+ New brand** and enter the approved unique name with at least one Latin letter or digit. Confirm the **pilot-safe** badge. Find the generated ID in the **its admin** link after `?brand=`. If the store uses its own vendor ID, enter it under **Client's vendor id** and save.
2. **Set the profile.** Follow **its admin** to `/admin?brand=<id>`. Check **Brand you're managing** before saving. In **Brand & products → Edit brand facts**, set the name, industry, market, currency, time zone, tagline and colors. Replace the sample fact with 3–40 verified facts, one per line. Preview the colors and choose **Save brand profile**.
3. **Replace the sample catalog.** Under **Product catalog**, edit **First product**. Check name, price in the selected currency, category and quiz details, then **Save product**. Use **+ Add product** for the rest. For more than a few, load a file of up to 100 before the first contest instead: with the owner's approval make a **+ Live key** labelled "Product loader", run `node scripts/load-products.mjs products.csv --brand <id> --site live` (how to give it the key is at the top of that file), read everything it lists, run it again with `--save`, then revoke the key. It takes a Shopify product export as downloaded. Keep client files outside the repo. For shop rewards, use **Rewards Shop → + Add item** and confirm coin cost and fulfilment with the brand. Complete catalog edits before filling quiz pools.
4. **Limit embedding.** In **Developers → Embed on your website → Websites allowed to show it**, enter up to ten exact HTTPS origins separated by commas, without paths or wildcards. An empty list allows any HTTPS site. Choose **Save** and **Preview the widget**. Have the store team place the supplied embed on an approved page. For a Shopify store, `/shopify.html` is a guide for their theme person (not yet tested on a real store). Expect an empty contest list until launch.
5. **Connect the store if included.** In **Developers**, use **+ Test key** for a dry run following `/developers`. Have the store team check that `GET /api/v1/brand` returns the expected brand. Test calls make no changes. When approved, use **+ Live key** and transfer the once-shown value directly into the store server's secret manager. Keep it out of browser code, tickets and screenshots.
6. **Invite the approved admin.** Return to **/super → Clients → the brand → Brand admins**. Check the recipient and brand again before **Invite and email a sign-in code**. Access is saved before email delivery. If sending fails, check the admin list before retrying. Verify **Delivered** in Brevo's transactional log and have the recipient confirm their assigned brands at `/admin`.
7. **Launch at the agreed time.** In the brand admin, open **Contests → + Launch new contest**. On staging, use **Review & rate league** to try ratings without AI. Verify the name, description, duration, free entry, points per action, quiz settings and prizes by rank. Check [pilot-safe restrictions](legal-review.md#pilot-safe-mode). **Launch contest** starts the contest immediately. Verify **Ends** in the admin's **Contests** list using the browser's time zone.
8. **Prepare quizzes where enabled.** With AI spend approved, select **+ Fill pool** once per live quiz contest. Refresh **Contests** and check **Questions & stats** for accuracy. Aim for 12 ready sets before a crowd arrives. Profile, catalog or quiz-setting changes can clear the pool. Recheck it after edits.

## Verify before sharing the player link

- [ ] In **/super → Clients → the brand → Launch checklist**, check all eight rows. They cover pilot-safe mode, facts, catalog, embed sites, live key, admin, live contest and question pools. The pool check needs at least one live quiz contest and at least 6 of 12 sets in each. Record deferred checks privately, including staging's AI limitation. Never issue a live key just to get a green check.
- [ ] Open `/b/<slug>?v=<fresh-value>` using the slug shown in **Brand look** and a new query value each time. Check the correct brand, prices, contest, prizes and end date. On staging, use an approved test player to join a free contest and try an enabled action such as a rating. Confirm the points change in that contest's standings.
- [ ] For an embedded League, confirm **Play now** on the store page opens this brand's contest. Give the brand lead the player link, launch time, remaining checks and support route privately. Hold the launch announcement if an agreed feature fails.

## Respond to an incident

Record the first observed time in UTC, environment, affected brand, symptom, scope and next update time in a private incident thread. Use the team's private contact list. If ownership is unclear, escalate to the Credexon product owner. Keep player details, review text, codes, credentials and raw logs out of messages and public issues.

| Signal | Who to tell | First action |
| --- | --- | --- |
| Suspected exposure of data or access to another brand | Technical owner, product owner and privacy lead immediately | Stop the affected workflow. Preserve evidence privately. A pause still allows reading. |
| Site down or several brands affected | Technical owner and product owner immediately | Check `/api/health`, `/api/health/alarm`, the "Needs attention" box in `/super`, Render service status and logs around the incident time. Report the scope. |
| Incorrect points, coins, prizes or redemptions | Super admin, technical owner and affected brand lead immediately | Pause the affected brand if more harm is possible. Check **Coin ledger check**, contest end times and **Reports**. Flag imminent payouts urgently. |
| Sign-in, quiz or store failure | Technical owner and affected brand lead | Check Brevo delivery, quiz pool and AI daily cap, or recent webhook attempts as applicable. Check errors and rate limits in `/super`. |

The product owner coordinates client updates with the brand lead and any privacy response. Send a short update at the promised time, even if diagnosis is ongoing. For example, “Quiz starts failed for one brand from 14:10 UTC. New play is paused. Engineering is checking the pool. Next update at 14:40 UTC.”

## Pause and resume one brand

1. Sign in at `/admin` as a super admin. Open **/super → Clients**, select the affected brand and double-check its name, environment and ID in the **its admin** link. If the page is unavailable, escalate to the technical owner. Do not use **End & pay** or reset data.
2. Select **Pause League**. Enter a short reason safe for a client report, such as “Checking reward balances”, and confirm. Verify **paused since** and the pause banner at `/b/<slug>?v=<fresh-value>`. Check that an unaffected brand still shows its previous status.
3. New joins, Earn actions, check-ins, quiz and ad starts, instant games and shop redemptions are blocked (HTTP 423). Browsing, sign-in and store coupons still work. Players can finish a quiz or ad already in progress. Store purchases remain recorded without points. **Deadlines and automatic prize payouts continue.** Escalate any risk the pause leaves open.
4. Have the technical owner verify the fix on staging and review affected balances and payouts. Record the pause reason privately before resuming because resume clears it. With the owner's go-ahead, reopen the same brand, select **Resume League** and confirm.
5. Verify **active**, reload the player link with a fresh query value and check that the banner is gone. Confirm recovery of the affected workflow and watch for new errors. If the fault returns, pause again and escalate. Tell the same recipients the outcome and record the impact, duration, fix and any outstanding corrections privately.
