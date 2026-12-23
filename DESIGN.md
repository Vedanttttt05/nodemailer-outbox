# Design

`nodemailer-outbox` saves each email in Postgres before sending it. When a crash or a lost connection leaves the result unclear, it looks for the email in the mailbox's Sent folder, and asks the owner if it still can't tell. It never resends an email with an unclear result on its own.

It does not guarantee exactly-once delivery. Nothing built on SMTP can.

## Tables

All tables live in their own Postgres schema, `nodemailer_outbox`, so tools that manage your app's schema (such as Prisma) don't see them as unknown tables to remove.

| Table | One row per | Holds |
|---|---|---|
| `emails` | email | `key` (unique), content, attachment paths with size and SHA-256, fixed `message_id`, `state`, current `attempt` number, lease, retry time, Sent-check progress, final result |
| `attempts` | time an email was handed to a worker | attempt number, start, finish, outcome, server reply, copies seen in Sent |
| `alerts` | event the app must hear about | kind, details, when to deliver next, when it was handled |
| `control` | (one row) | whether sending is paused, why, since when; the version of the tables; when a worker with a `sent` handler last ran |

All times come from the Postgres clock, so workers on machines with wrong clocks still agree.

## States

```
             claim                  accepted (250)
   queued ----------> sending ------------------------> sent
     ^  ^                | | |                            ^
     |  |  account       | | | result unclear, or         | found in Sent,
     |  +--problem-------+ | | the lease ran out          | owner says "sent",
     |     (pauses)        | +-----------> unknown -------+ or a late 250
     |                     |                  |
     |     not accepted    v                  | owner says "resend"
     +------------------ failed               |
     |  retry: automatic for temporary        |
     |  errors, or by the owner               |
     +----------------------------------------+

   queued, failed ---- owner cancels ----> cancelled
                       (not a resend after an unclear attempt)
```

- `sent` means the SMTP server accepted the email. It can still bounce later.
- `failed` means that certainly no attempt was accepted. With a retry time it will be retried by itself. Without one it waits for `outbox.retry(id)`.
- `unknown -> queued` happens only through `outbox.resolve(id, "resend")`.
- `cancelled` is final, and certainly no attempt was accepted. See [Cancelling](#cancelling).
- After an unclear attempt, a refused resend goes from `sending` back to `unknown`, never to `failed` or `queued`. See [Resending](#resending).

## One attempt

Before it, the worker asks `canSend`, if the app has set it and an email is due. Only `true` lets it go on. This comes before the claim, so a "no", an error or a function that hangs leaves the email `queued` and untouched. It also comes before the time limit of the attempt starts, so a slow answer doesn't shorten the time for sending. There is one place where emails are claimed, so it covers retries and resends without extra code.

1. In one transaction, claim a due email with `FOR UPDATE SKIP LOCKED`, set `sending`, add 1 to `attempt`, set the lease, and insert the `attempts` row. **Commit.** The commit waits for the disk even if the database has `synchronous_commit = off`, because losing it could cause a second send.
2. Read the attachments and compare them with the saved size and hash. The bytes that were checked are the bytes that are sent.
3. Build the whole message in memory, then connect, log in and send it.
4. Save the outcome.

Every update that ends an attempt names the attempt number. A slow worker from attempt 1 can't change an email that is already on attempt 2.

The worker gives up at `sendTimeoutMs`, which must be shorter than the lease. It checks the time once more right before the first byte of the body.

## Was it accepted?

Nodemailer reports the same error for a lost connection at every step (measured in phase 1). So the library feeds the message through its own stream and notes the moment Nodemailer first reads from it. That happens only after the server's `354` reply, just before the first byte is written.

| What happened | Accepted? | New state |
|---|---|---|
| `250` after the body | yes | `sent` |
| Connection lost or timed out before the body started | no | `failed`, retried |
| `4xx` reply at any step | no | `failed`, retried |
| `5xx` reply to the greeting, EHLO/HELO or STARTTLS | no | `queued`, and sending pauses |
| `5xx` reply about this email, such as to MAIL FROM or RCPT TO, or an invalid address | no | `failed`, final |
| Attachment missing or changed | no | `failed`, final |
| Account problem: login refused, daily limit, account blocked | no | `queued`, and sending pauses |
| Body started, then no clear `4xx` or `5xx` reply | **can't tell** | `unknown` |
| Lease ran out | **can't tell** | `unknown` |

This table is about one attempt. If an earlier attempt of the same email was unclear, every "no" leads to `unknown` instead, because that earlier attempt may have been accepted.

Retries wait 30s, 1min, 2min and so on up to 4h, with some randomness, for at most 12 attempts (about 12 hours). All of it is configurable.

An account problem would fail every email in the queue, so it pauses all workers until `outbox.resume()`. It is recognized by the login error, by reply codes that Google and Microsoft document (such as `5.4.5`, Gmail's daily limit), or by the words "daily ... limit". The pause is stored in the database and survives a restart. `454 Too many sign-in attempts` is temporary, so it is retried and does not pause.

A `5xx` reply before the login, such as `554 5.7.1 Service unavailable; client host blocked`, is about the connection. The server doesn't know the email yet, so every other email would get the same reply. It pauses with the reason `blocked`. If the server refuses EHLO, Nodemailer tries HELO. If the server hangs up then, the reply to EHLO counts. A `5xx` reply to MAIL FROM or RCPT TO fails only that email, unless it names an account problem, because one bad address must not stop the queue.

## What the failure was about

`failure_reason` and `reply_code` say in a structured way what `last_error` says in words. They only inform the app. Whether an email is retried is decided by the table above, and never by the reason.

The reason follows the SMTP command that was refused, not the text of the reply, because every server words it differently. `recipient` is used only for a refused RCPT TO. Two replies at that point are not about the recipient: `421`, which means that the server is hanging up (`connection`), and account problems (`other`). A MAIL FROM that is refused because of the announced size counts as `content`.

Attempts made by 0.1.0 have no reason. It is not guessed from the old text.

## Crash table

"Crash" means the process dies right after the step.

| Step | What is in the database | What was sent | What happens next |
|---|---|---|---|
| `send()`, before your transaction commits | nothing | nothing | Your data and the email are both gone, together |
| `send()` committed | `queued` | nothing | A worker sends it |
| Claim committed | `sending` | nothing | Lease runs out -> `unknown`. Never found in Sent, so the owner decides |
| Connecting, login, envelope | `sending` | nothing | Same |
| Body partly sent | `sending` | nothing (servers discard an unfinished message) | Same |
| Server accepted, reply not received | `sending` | **once** | Lease runs out -> `unknown` -> found in Sent -> `sent` |
| Reply received, not yet saved | `sending` | **once** | Same |
| `sent` committed | `sent` | once | Nothing to do |
| Attempt failed before the body, saved | `failed` | nothing | Retried on schedule |
| Resend refused, saved | `unknown` | nothing, or once by the unclear attempt | Sent is checked again, then the owner decides |
| During a Sent check | `unknown` | - | Another worker repeats the check |
| During your alert handler | unchanged | - | The handler runs again |
| `resolve(id, "resend")` before its commit | `unknown` | - | Still waiting for the owner |
| `resolve(id, "sent")` before its commit | `unknown` | - | Still waiting for the owner |
| `sent` committed, event not delivered yet | `sent` | - | A worker delivers the `sent` event |
| While `canSend` runs | `queued` | nothing | Another worker asks again |
| `cancel()` before its commit | `queued` or `failed` | nothing | The email goes out as if nobody had cancelled |
| `cancel()` committed | `cancelled` | nothing | Nothing to do |
| `migrate()` before its commit | the old tables, unchanged | - | The next `migrate()` starts again |

An email that was never sent can end up `unknown`. That is on purpose: the library can't tell this case from the others, and guessing is what causes duplicates.

## Looking in Sent

Each email carries three headers: a fixed `Message-ID`, `X-Outbox-Id` (random) and `X-Outbox-Attempt` (a number). Recipients can see them, so they never contain your `key` or any app data.

One check does this:

1. Find the Sent folder by its `\Sent` flag, or use `imap.sentFolder` if you set it. Never guess by name.
2. Search by `Message-ID`, then by `X-Outbox-Id`, with standard IMAP `SEARCH HEADER`. No Gmail-only search.
3. If nothing matched and the server hasn't shown that it can search `X-Outbox-Id` (the search was refused, or searching for *any* message with that header finds none), read the headers of the newest Sent messages and compare them directly.
4. Read the headers of every match and compare the values exactly. IMAP matches substrings. Header names are compared without regard to case, because Gmail delivered `X-Outbox-Id` as `X-Outbox-ID`.

Checks run 5s, 15s, 45s, 2min, 5min, 10min, 20min, 40min and 75min after the email became `unknown` (`sentChecks` changes this).

- **Found:** `sent`.
- **Not found:** still `unknown`. After the last check the owner gets the `unknown` event. "Not found" never means "not sent".
- **IMAP error:** not counted as a check. It is retried with growing pauses. If IMAP is still broken when the schedule is over, the owner is told that Sent *could not be checked*, which is different from *not found*.

## Resending

`resolve(id, "resend")`:

1. Refuses while the old attempt could still be running. If that worker never reported back, this lasts until its lease plus one more `sendTimeoutMs` has passed.
2. Checks Sent once more. If the email is there, it becomes `sent` and is not resent. If IMAP fails, it refuses; the owner can pass `{ skipSentCheck: true }`.
3. Sets `queued`. The next attempt has the same `Message-ID` and `X-Outbox-Id`, and a higher `X-Outbox-Attempt`.

If the next attempt is refused, that says nothing about the unclear one before it. So the email goes back to `unknown`, whether the refusal was temporary, permanent or an account problem (which also pauses sending). The Sent checks start from the beginning, and find the first copy if it appears late. If they find nothing, the owner gets a new `unknown` event. Nothing is retried automatically, and `retry()` refuses, because the email isn't `failed`.

After a resend that was accepted, the library keeps checking Sent on the same schedule. If more than one copy went out, the `duplicate` event says how many, and which attempts they came from.

**What can still go wrong:** the first copy may appear in Sent only after the final check, or a frozen worker may wake up at exactly the wrong moment. Both give the recipient two emails. The provider does not prevent this: in our test Gmail delivered both.

## Cancelling

`cancel()` promises that the email will not go out, so it works only when that is certain.

- It locks the row and then looks at the state. A worker that claims the same email has either committed before, and then the state is `sending` and `cancel()` refuses. Or it comes later, and `SKIP LOCKED` makes it take another email.
- `queued` alone is not enough: a resend is `queued` too, and its first copy may have gone out. So it also refuses if any attempt was unclear or never reported back. The email would otherwise say "cancelled" while the recipient has it.
- An email that is `queued` again after an account problem can be cancelled, because that attempt was certainly refused.
- The key stays taken. Otherwise a repeated `send()`, which should be harmless, would send the cancelled email.

## Alerts

`unknown`, `duplicate`, `paused`, `failed` and `sent` events are saved in the same transaction as the change they report. An alert counts as handled when your handler returns, or its promise resolves. Otherwise it is repeated, also after a restart. **So a handler can run twice for the same event.**

`failed` was not in the original plan. Without it, an email that is refused for good would be lost silently. It fires only when no automatic retry is left, and never for an email with an unclear attempt.

### The `sent` event

It is saved in the one place that sets `sent`, so it covers all three ways to get there: a `250`, a copy found in Sent, and the owner's answer.

There is one such event per email, so an app without a handler would collect rows that nobody ever handles. But the process that finds out may not be the one with the handler, for example when the owner answers in a web process. So a worker with a `sent` handler notes the time in `control`, about once an hour. The event is saved if this process has a handler, or if that note is less than 7 days old.

- An app that never uses `sent` gets no rows.
- An app that stops using it collects at most 7 more days of them.
- If all workers with a handler are down for more than 7 days while another process sends, those events are lost.

`sent` events have their own loop. Otherwise thousands of them, or one slow handler, could hold up an `unknown` or `paused` event.

## Reusing a key

`send()` with a known `key` returns the existing email. If the content differs, it throws and names the fields that differ. Attachments are compared by content, using the saved hash. If the file is gone by then, only its path is compared, because repeating a `send()` should not fail after the email went out and the file was cleaned up.

## Using it in a transaction

`tx` is any object with `query(sql, params)` that returns `{ rows }`. A `pg` client already is one. Prisma gets small adapters, `fromPrisma7(tx)` and `fromPrisma8(tx)`. They need no dependency on Prisma.

## Upgrading the tables

`control.schema_version` says which version the tables have. `migrate()` runs the missing steps, all in one transaction. An empty database goes through the same steps, so both end up with the same tables.

- **A crash in the middle changes nothing**, because Postgres rolls back the whole transaction.
- **If nothing is missing, it locks no table.** Every start of an app calls it, and a lock would have to wait for open transactions and hold up all emails behind it.
- **It doesn't deadlock with running workers.** They lock `emails` and `alerts` in both orders, so no order is safe for the upgrade. It asks for all tables at once, gives up after 0.2 seconds, and tries again.
- **Workers check the version before they do anything.** On old tables, a worker could send an email and then fail to save the result.
- 0.1.0 workers can keep running on the new tables. They ignore `cancelled` emails and save no `sent` events and no failure reasons.

Checked on 23 December 2026 with the published 0.1.0: two of its workers kept sending while the tables were upgraded, 25 times, with 100 emails each. Every email was accepted exactly once, without errors.

## What the experiment showed

Run on **23 December 2026** with `scripts/gmail-experiment.ts`.

| | |
|---|---|
| Sample | 22 emails from **one** Gmail account to **one** recipient, in one run on a good connection |
| `Message-ID` kept in Sent | 22 of 22 |
| `X-Outbox-Id` kept in Sent | 22 of 22 |
| Visible in Sent after | min 0.6s, median 1.6s, max 2.6s |
| Found by `Message-ID` search after | min 0.7s, median 1.8s, max 2.9s |
| `SEARCH HEADER Message-ID` | 22 of 22 correct, and nothing for an ID that was never sent |
| `SEARCH HEADER X-Outbox-Id` | 22 of 22 correct, and nothing for an ID that was never sent |
| Two emails with the same IDs | both accepted, both in Sent, both delivered |

**Limits:** this is one account at one moment. It says nothing certain about other Gmail accounts, Google Workspace, other providers, slow periods or large emails. Some developers report that Gmail replaced their Message-ID. That is why the library also searches by `X-Outbox-Id`, and keeps checking for over an hour instead of a few seconds.

## Known limits

- Needs a mailbox that saves sent mail and can be read over IMAP. Without that, every unclear result goes to the owner.
- A copy that is deleted from Sent before the check is not found.
- If Postgres fails over to a replica that missed the last commits, a `sending` or `sent` record can be lost and the email sent again. Use synchronous replication if that matters to you.
- Attachments must be readable, unchanged, at the same path on the machine that sends.
- One recipient per email, one new SMTP connection per email.
- A `4xx` or `5xx` reply after the body is trusted, as the SMTP standard requires. A server that accepts an email and then answers with an error would cause a duplicate.
