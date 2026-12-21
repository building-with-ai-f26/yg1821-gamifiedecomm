# Neon point-in-time restore test

**Written procedure only. No test has been run.** The goal is to recover Credexon League data as of a chosen time into a new, disposable Neon branch and verify it without changing the source.

> Use **Branches → New branch → Past data**. Stop if the console offers to overwrite, reset or restore an existing branch. [Restore from history](https://neon.com/docs/postgres/backup-restore/branch-restore) replaces data on its target and interrupts connections.

## 1. Confirm scope and access

- [ ] Get the owner's approval for the source project, branch, database, operator, time, cost and cleanup. Prefer a populated test dataset. A copy of production data requires explicit approval and the same privacy controls as production. Render staging uses a file and cannot serve as the Neon source.
- [ ] Use the [Neon Console](https://console.neon.tech) only. Verify permission to read historical data and create and remove a temporary branch. Leave Render, local settings and connection strings alone. Never start the app or run its test suite against the copy. Startup can write data.
- [ ] Open the agreed project. Read **Settings → Postgres → History window** without changing it. Pick a recovery time **T** within that [window](https://neon.com/docs/postgres/backup-restore/history-window), after a known good save and before a later change. Record the UTC date and time to the second. Check the time zone displayed in every picker.

## 2. Establish what should come back

1. In **Postgres database → SQL Editor**, select the approved source branch and app database. Enable [Time Travel](https://neon.com/docs/postgres/backup-restore/time-travel-assist) using the clock icon and set it to **T**. Verify the historical timestamp before selecting **Run**.
2. Run the [read-only checks](#read-only-checks) individually. Keep the aggregate results in the private test record as the baseline. Never export rows, connection details or screenshots of the console.
3. Select a later time in Time Travel and repeat check A. Record the time and changed count separately. For example, one contest launch with no removals should increase the contest count by one. Use existing activity. If the history is unavailable, the expected change is missing or the baseline is inconsistent, stop and report the gap to the technical owner.

## 3. Create the disposable copy

1. Note the UTC start time. Open [Branches → New branch](https://neon.com/docs/manage/branches). Explicitly choose the approved **Parent branch** and a unique name such as `restore-drill-<date>-<time>`.
2. Choose **Past data** and re-enter **T**. Check the source, time zone and destination name again. Set automatic deletion within the approved period, allowing time for verification. If unavailable, set a reminder for manual cleanup. Choose **Create**. Leave the connection details in Neon.
3. Record the new branch ID privately. Confirm its parent, creation point and expiry. Open **SQL Editor**, select the **new branch** and same app database, and turn **Time Travel off**. This checks what the copy actually contains.
4. Repeat both checks. Compare with the source baseline at **T**. The known later change must be absent.

## Read-only checks

The current [storage code](../lib/store.js) uses `app_row` for state and `app_log` for activity. An old `app_state` table can still exist. Ignore it.

**A. Compare row counts and newest writes.** Expect exactly one `meta/state` row. Compare every returned kind, including brands, contests, players (`user`), reviews, pools, sessions and ledger entries. A kind with no rows is absent from both results.

```sql
SELECT 'app_row' AS source, kind, count(*) AS total, max(updated_at) AS newest
FROM app_row GROUP BY kind
UNION ALL
SELECT 'app_log', kind, count(*), max(created_at)
FROM app_log GROUP BY kind
UNION ALL
SELECT 'check', 'meta/state', count(*), max(updated_at)
FROM app_row WHERE kind = 'meta' AND id = 'state'
ORDER BY 1, 2;
```

**B. Compare wallets, coupons and ledger balances.** Each wallet should match its latest ledger balance for the same player and brand. This check returns totals only.

```sql
WITH latest AS (
  SELECT DISTINCT ON (data->>'user', data->>'brandId')
         data->>'user' AS player, data->>'brandId' AS brand,
         data->'balance' AS balance
  FROM app_log WHERE kind = 'ledger'
  ORDER BY data->>'user', data->>'brandId', id DESC
)
SELECT count(*) AS wallets,
       coalesce(sum(jsonb_array_length(w.value->'coupons')), 0) AS coupons,
       count(*) FILTER (WHERE l.player IS NULL) AS missing_ledger,
       count(*) FILTER (WHERE l.player IS NOT NULL
                        AND l.balance IS DISTINCT FROM w.value->'coins') AS mismatches
FROM app_row u
CROSS JOIN LATERAL jsonb_each(u.data->'wallets') AS w
LEFT JOIN latest l ON l.player = u.id AND l.brand = w.key
WHERE u.kind = 'user';
```

## 4. Decide and clean up

- **Pass** when the recovered counts and timestamps match **T**, the later change is absent, there are wallets to check, and missing ledger entries and mismatches are both zero. Record time to verification. This tests historical recovery only. It does not measure production downtime or verify every transaction.
- **Fail or incomplete** if a check differs, a query fails or evidence is missing. Record the failing check and sanitized error privately. Alert the technical owner. Do not repair rows, promote the copy or retry against production.
- **Clean up on either outcome.** In **Branches**, match the disposable name and ID to the test record. On its overview choose **⋮ → Delete** and confirm only that branch. If the identity is uncertain, stop and escalate. Refresh the list, verify the copy is gone and confirm the source is still present and unchanged by the exercise.
- **Close the record** with the UTC target, start and finish times, elapsed time, aggregate comparisons, result, cleanup confirmation and any follow-up owner. Escalate failed cleanup immediately. Keep the record outside this public repository.
